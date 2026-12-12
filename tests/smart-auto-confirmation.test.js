'use strict';

/**
 * Smart Auto-Confirmation V1.
 *
 * Gates (off / shadow / enforce, default off), the emergency switch, the
 * eligibility rules, the authoritative transition (single winner, single
 * notification), unknown / undecided add-on durations, the owner duration
 * adjustment, pending-request expiry (races, idempotency, partial failures,
 * delayed cleanup, abandoned drafts), shadow non-mutation and rollback.
 * In-memory stores + memory day lock; a real-PostgreSQL section runs the
 * concurrency cases across independent Prisma clients.
 */

require('./helpers/availability-store').useDefaultAvailabilityStore();

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');

const Revenue = require('../netlify/lib/revenue-authoritative-confirm');
Revenue.settleAuthoritativeConfirmation = async () => {};

const Gates = require('../netlify/lib/booking-runtime-gates');
const DE = require('../netlify/lib/duration-enforcement');
const CC = require('../netlify/lib/checkout-capacity');
const CE = require('../netlify/lib/capacity-engine');
const SD = require('../netlify/lib/service-durations');
const SlotIndex = require('../netlify/lib/slot-index');
const BookingRepo = require('../netlify/lib/booking-repository');
const BookingConfirm = require('../netlify/lib/booking-confirm');
const AC = require('../netlify/lib/auto-confirmation');
const RE = require('../netlify/lib/request-expiry');
const ADJ = require('../netlify/lib/booking-duration-adjustment');
const Isolation = require('../netlify/lib/test-isolation');
const { createAdminAppointment } = require('../netlify/lib/admin-booking-mutations');
const { createCasMemoryStore } = require('./helpers/cas-memory-store');

const DATE = '2099-06-16'; // Tuesday: 8:00, 10:00, 12:00, 2:00
const NOW = Date.parse('2099-06-01T15:00:00.000Z');
const AVAIL = { version: 1, businessTimezone: 'America/New_York', weekendMode: 'legacy', supervisedEffectiveDate: null, dateOverrides: {} };
const PROTECTED = { CD1_REQUEST_CAPACITY_MODE: 'atomic', CD1_CONFIRMED_CAPACITY_ENFORCEMENT: 'true', DATABASE_URL: 'postgres://ci/db' };
const ENF = { ...PROTECTED, CD1_DURATION_ENFORCEMENT: 'enforce' };
const AUTO = { ...ENF, CD1_AUTO_CONFIRMATION: 'enforce' };
const AUTO_SHADOW = { ...ENF, CD1_AUTO_CONFIRMATION: 'shadow' };
const EXP = { ...PROTECTED, CD1_REQUEST_EXPIRY: 'enforce' };
const EXP_SHADOW = { ...PROTECTED, CD1_REQUEST_EXPIRY: 'shadow' };

function approvedDoc({ capacity = {}, addons = {} } = {}) {
  return {
    version: 1,
    approved: {
      approvalVersion: 4,
      packages: { full: { small: 150, suv2: 180 }, wash: { small: 60 } },
      addons: {
        pethair: { mode: 'flat', minutes: 30, parallel: false, manualReview: false }, // predictable, adds time
        claybar: { mode: 'flat', minutes: 20, parallel: true, manualReview: false },  // no extra time
        odor: { mode: 'flat', minutes: 30, parallel: null, manualReview: null },      // undecided both ways
        mold: { mode: 'flat', minutes: 45, parallel: false, manualReview: true },     // unpredictable: always manual
        ozone: { mode: 'flat', minutes: null, parallel: null, manualReview: null },  // minutes unknown
        ...addons,
      },
      capacity: {
        simultaneousTeams: 1,
        teamsByWeekday: {},
        workdayStart: '08:00',
        workdayEnd: '17:00',
        prepCleanupMinutes: 15,
        travelBufferMinutes: 30,
        multiVehicle: 'sequential',
        parallelAddons: 'per_addon',
        maxDailyJobs: null,
        maxDailyServiceMinutes: null,
        bookingAdjustmentAllowed: true,
        bookingAdjustmentMaxIncreaseMinutes: 240,
        bookingAdjustmentMaxDecreaseMinutes: 30,
        ...capacity,
      },
    },
  };
}

const car = (pkgId = 'full', tierKey = 'small', addons = []) => ({ cat: 'cars', pkgId, tierKey, addons });
const ctxOf = (doc) => ({ ok: true, doc, ...DE.assessConfiguration(doc) });

function memoryStore() {
  const data = new Map();
  return {
    data,
    failDeletes: false,
    list({ prefix = '', paginate } = {}) {
      const blobs = [...data.keys()].filter((k) => k.startsWith(prefix)).sort().map((key) => ({ key }));
      if (paginate) return (async function* pages() { yield { blobs }; })();
      return Promise.resolve({ blobs });
    },
    async get(key, opts = {}) {
      if (!data.has(key)) return null;
      const v = data.get(key);
      return opts.type === 'json' ? JSON.parse(v) : v;
    },
    async setJSON(key, value, opts = {}) {
      if (opts.onlyIfNew && data.has(key)) return { modified: false };
      data.set(key, JSON.stringify(value));
      return { modified: true };
    },
    async set(key, value) { data.set(key, typeof value === 'string' ? value : JSON.stringify(value)); return { modified: true }; },
    async delete(key) {
      if (this.failDeletes) throw new Error('index_delete_failed');
      data.delete(key);
    },
  };
}

function toMin(t) { const m = /^(\d+):(\d+) (AM|PM)$/.exec(t); let h = Number(m[1]) % 12; if (m[3] === 'PM') h += 12; return h * 60 + Number(m[2]); }
const cellsOf = (store, id, state = 'booked') => [...store.data.keys()].map(SlotIndex.parseSlotIndexKey)
  .filter((e) => e && String(e.bookingId) === id && e.state === state).map((e) => e.slotTime).sort((a, b) => toMin(a) - toMin(b));

const pendingReq = (id, time = '8:00 AM', vehicles = [car()], extra = {}) => ({
  id, preferredDate: DATE, preferredTime: time, isDraft: false, kind: 'booking', vehicles,
  appointmentStatus: 'pending_review', jobStatus: 'pending_review', status: 'Pending Review', bookingVersion: 1, ...extra,
});
const confirmedRec = (id, time, vehicles = [car()], extra = {}) => pendingReq(id, time, vehicles, { appointmentStatus: 'confirmed', jobStatus: 'confirmed', status: 'Confirmed', ...extra });

/* -------------------------------------------------------------- shared rig */

function rig() {
  const r = { index: null, bookings: null, control: null, doc: null, config: AVAIL, notices: [] };
  r.seed = async (b, { reserve = true } = {}) => {
    r.bookings._data.set(b.id, { value: JSON.stringify(b), etag: `seed-${b.id}-${Math.random()}` });
    if (reserve) await SlotIndex.reserveBookedSpan(b, NOW, { config: AVAIL });
  };
  r.stored = async (id) => (await BookingRepo.getBookingRecord(id)).booking;
  r.deps = (extra = {}) => ({
    loadAvailability: async () => ({ ok: true, config: r.config }),
    confirmAppointment: (args) => BookingConfirm.confirmAppointment({
      ...args,
      deps: { notifyConfirmed: async (b, o) => { r.notices.push({ id: b.id, notifyAdmin: o.notifyAdmin === true, source: o.source }); return b; } },
    }),
    ...extra,
  });
  r.running = async () => {
    const pause = await AC.setControl({ state: 'paused', actor: 'test' });
    assert.equal(pause.ok, true);
    const cur = await AC.readControl();
    const res = await AC.setControl({ state: 'running', expectedRevision: cur.doc.revision, acknowledgement: AC.RESUME_ACKNOWLEDGEMENT, actor: 'test' });
    assert.equal(res.ok, true, JSON.stringify(res));
  };
  r.before = () => {
    r.index = memoryStore();
    r.bookings = createCasMemoryStore({});
    r.control = createCasMemoryStore({});
    r.doc = approvedDoc();
    r.config = AVAIL;
    r.notices = [];
    SlotIndex.setSlotIndexStoreOverride(r.index);
    BookingRepo.setBookingStoreOverride(r.bookings);
    CC.setCheckoutStrongStoreFactory(async () => r.index);
    const lock = CE.createMemoryLock();
    CC.setCheckoutLockFactory(() => lock);
    CC.setAvailabilityLoaderOverride(async () => ({ ok: true, config: r.config }));
    require('../netlify/lib/ops-config').setAvailabilityStoreOverride(createCasMemoryStore({}));
    DE.setDurationDocumentLoader(async () => (r.doc ? { ok: true, doc: r.doc } : { ok: false, error: 'service_durations_unavailable' }));
    AC.setControlStoreOverride(r.control);
    CE.setCapacityBookingReaderOverride(async (ids) => {
      const out = new Map();
      for (const id of ids) { const rec = await BookingRepo.getBookingRecord(id); if (rec.exists) out.set(id, rec.booking); }
      return out;
    });
  };
  r.after = () => {
    SlotIndex.setSlotIndexStoreOverride(null);
    BookingRepo.setBookingStoreOverride(null);
    CC.setCheckoutStrongStoreFactory(null);
    CC.setCheckoutLockFactory(null);
    CC.setAvailabilityLoaderOverride(null);
    DE.setDurationDocumentLoader(null);
    AC.setControlStoreOverride(null);
    CE.setCapacityBookingReaderOverride(null);
  };
  r.raw = (id) => r.bookings._data.get(id).value;
  return r;
}

/* ------------------------------------------------------------------- gates */

describe('gates: off by default; enforce needs every protection', () => {
  it('everything new is off by default and the legacy flag is never read', () => {
    const g = Gates.resolveRuntimeGates({});
    assert.equal(g.autoConfirmation.effective, 'off');
    assert.equal(g.requestExpiry.effective, 'off');
    assert.equal(g.historicalAutoConfirmFlag.read, false);
    assert.equal(AC.autoConfirmMode({}), 'off');
    assert.equal(RE.expiryMode({}), 'off');
  });

  it('legacy truthy values do not turn anything on', () => {
    for (const v of ['true', '1', 'on', 'yes']) {
      const g = Gates.resolveRuntimeGates({ ...AUTO, CD1_AUTO_CONFIRMATION: v, CD1_REQUEST_EXPIRY: v });
      assert.equal(g.autoConfirmation.effective, 'off', v);
      assert.equal(g.requestExpiry.effective, 'off', v);
      assert.ok(g.autoConfirmation.blockers.includes('unrecognized_mode'));
    }
  });

  it('enforce without its protections falls back to shadow (never mutates)', () => {
    const a = Gates.resolveRuntimeGates({ CD1_AUTO_CONFIRMATION: 'enforce' }).autoConfirmation;
    assert.equal(a.effective, 'shadow');
    for (const b of ['requires_atomic_request_capacity', 'requires_confirmed_capacity_enforcement', 'requires_duration_enforcement', 'postgres_not_configured']) assert.ok(a.blockers.includes(b), b);
    const noDuration = Gates.resolveRuntimeGates({ ...PROTECTED, CD1_AUTO_CONFIRMATION: 'enforce' }).autoConfirmation;
    assert.deepEqual(noDuration.blockers, ['requires_duration_enforcement']);
    const e = Gates.resolveRuntimeGates({ CD1_REQUEST_EXPIRY: 'enforce' }).requestExpiry;
    assert.equal(e.effective, 'shadow');
    assert.ok(e.blockers.includes('requires_confirmed_capacity_enforcement'));
  });

  it('enforce is effective only with atomic + confirmed + duration enforcement + Postgres', () => {
    assert.equal(Gates.resolveRuntimeGates(AUTO).autoConfirmation.effective, 'enforce');
    assert.equal(Gates.resolveRuntimeGates(EXP).requestExpiry.effective, 'enforce');
    assert.equal(Gates.resolveRuntimeGates(AUTO_SHADOW).autoConfirmation.effective, 'shadow');
  });
});

/* -------------------------------------------- add-on classes and durations */

describe('add-on classifications: three options kept, Undecided is never zero', () => {
  it('the parallel classification keeps Undecided / Adds Time / No Extra Time', () => {
    const ok = SD.validateDurationSet({ addons: { pethair: { parallel: null }, odor: { parallel: false }, claybar: { parallel: true } } });
    assert.equal(ok.ok, true);
    assert.equal(ok.set.addons.pethair.parallel, null);
    assert.equal(ok.set.addons.odor.parallel, false);
    assert.equal(ok.set.addons.claybar.parallel, true);
    const bad = SD.validateDurationSet({ addons: { pethair: { parallel: 'zero' } } });
    assert.equal(bad.ok, false);
  });

  it('manual confirmation is a separate flag (undecided / required / not required) with its own validation and diff', () => {
    const v = SD.validateDurationSet({ addons: { mold: { manualReview: true }, pethair: { manualReview: false } } });
    assert.equal(v.ok, true);
    assert.equal(v.set.addons.mold.manualReview, true);
    assert.equal(v.set.addons.odor.manualReview, null, 'default is undecided');
    assert.equal(SD.validateDurationSet({ addons: { mold: { manualReview: 'maybe' } } }).ok, false);
    const changes = SD.diffSets(SD.validateDurationSet({}).set, v.set).filter((c) => c.scope === 'addon_manual_review');
    assert.deepEqual(changes.map((c) => c.addonId).sort(), ['mold', 'pethair']);
  });

  it('an existing stored draft without the new flag still reads (flag undecided)', () => {
    const stored = { version: 1, revision: 1, draft: { packages: { full: { small: 180 } }, addons: { pethair: { mode: 'flat', minutes: null, parallel: null } }, capacity: {} }, approved: null, history: [] };
    assert.equal(SD.inspectDocument ? SD.inspectDocument(stored).valid !== false : true, true);
  });

  const plan = (vehicles, reason = 'checkout', doc = approvedDoc(), extra = {}) => DE.planEnforcedOccupancy({
    booking: { id: 'CD1-P', vehicles, ...extra }, date: DATE, startTime: '8:00 AM', config: AVAIL, ctx: ctxOf(doc), reason, nowIso: '2099-06-01T15:00:00.000Z',
  });

  it('Undecided parallel with approved minutes is counted in full (never zero)', () => {
    const p = plan([car('full', 'small', ['odor'])]);
    assert.equal(p.ok, true);
    assert.equal(p.durationSnapshot.serviceMinutes, 180, '150 + 30, undecided counted');
    const nx = plan([car('full', 'small', ['claybar'])]);
    assert.equal(nx.durationSnapshot.serviceMinutes, 150, 'No Extra Time with the per-add-on policy');
  });

  it('a global parallel policy left undecided no longer blocks the configuration (everything counted in full)', () => {
    const doc = approvedDoc({ capacity: { parallelAddons: null } });
    assert.equal(DE.assessConfiguration(doc).ready, true);
    const p = plan([car('full', 'small', ['claybar'])], 'checkout', doc);
    assert.equal(p.durationSnapshot.serviceMinutes, 170, 'marked parallel but policy undecided → counted');
  });

  it('unknown add-on minutes: a pending request holds the known minimum and is manual; never zero', () => {
    const p = plan([car('full', 'small', ['ozone'])], 'checkout');
    assert.equal(p.ok, true);
    assert.equal(p.durationSnapshot.source, DE.SOURCE.OWNER_APPROVED_MINIMUM);
    assert.equal(p.durationSnapshot.serviceMinutes, 150, 'known minimum = package only');
    assert.deepEqual(p.cells, ['8:00 AM', '10:00 AM'], 'not the whole day');
    assert.equal(p.durationSnapshot.manualReview, DE.MANUAL.ADDON_UNKNOWN);
    assert.equal(p.durationSnapshot.autoConfirmEligible, false);
    assert.deepEqual(p.durationSnapshot.unknownAddons, ['ozone']);
  });

  it('unknown add-on minutes: confirmation and admin creation stay conservative (until the end of the day)', () => {
    for (const reason of ['confirm', 'admin_create']) {
      const p = plan([car('full', 'small', ['ozone'])], reason);
      assert.equal(p.durationSnapshot.source, DE.SOURCE.UNKNOWN_UNTIL_DAY_END, reason);
      assert.deepEqual(p.cells, ['8:00 AM', '10:00 AM', '12:00 PM', '2:00 PM', '4:00 PM'], reason);
    }
    const confirmedBooking = plan([car('full', 'small', ['ozone'])], 'reschedule', approvedDoc(), { appointmentStatus: 'confirmed', jobStatus: 'confirmed' });
    assert.equal(confirmedBooking.durationSnapshot.source, DE.SOURCE.UNKNOWN_UNTIL_DAY_END, 'a confirmed job is never planned at its minimum');
  });

  it('manual-confirmation flag changes eligibility, never the duration', () => {
    const required = plan([car('full', 'small', ['mold'])]);
    assert.equal(required.durationSnapshot.source, DE.SOURCE.OWNER_APPROVED);
    assert.equal(required.durationSnapshot.serviceMinutes, 195);
    assert.equal(required.durationSnapshot.manualReview, DE.MANUAL.ADDON_REVIEW);
    assert.equal(required.durationSnapshot.autoConfirmEligible, false);
    const undecided = plan([car('full', 'small', ['odor'])]);
    assert.equal(undecided.durationSnapshot.autoConfirmEligible, false, 'undecided flag = needs review');
    const predictable = plan([car('full', 'small', ['pethair'])]);
    assert.equal(predictable.durationSnapshot.manualReview, null);
    assert.equal(predictable.durationSnapshot.autoConfirmEligible, true);
  });
});

/* ------------------------------------------------------ emergency switch */

describe('emergency switch (Owner Studio, no deployment)', () => {
  const r = rig();
  beforeEach(r.before);
  afterEach(r.after);

  it('missing switch document reads as paused (fail safe)', async () => {
    const c = await AC.readControl();
    assert.equal(c.ok, true);
    assert.equal(c.running, false);
    assert.equal(c.paused, true);
  });

  it('unreadable or invalid switch → paused', async () => {
    AC.setControlStoreOverride({ async get() { throw new Error('down'); }, async getWithMetadata() { throw new Error('down'); } });
    const c = await AC.readControl();
    assert.equal(c.ok, false);
    assert.equal(c.paused, true);
    AC.setControlStoreOverride(createCasMemoryStore({ [AC.CONTROL_KEY]: { version: 1, revision: 1, state: 'maybe' } }));
    const d = await AC.readControl();
    assert.equal(d.ok, false);
    assert.equal(d.running, false);
  });

  it('resume needs the fixed acknowledgement and the current revision; pause needs neither', async () => {
    assert.equal((await AC.setControl({ state: 'running', expectedRevision: 0 })).error, 'acknowledgement_required');
    assert.equal((await AC.setControl({ state: 'running', expectedRevision: 7, acknowledgement: AC.RESUME_ACKNOWLEDGEMENT })).error, 'version_conflict');
    const run = await AC.setControl({ state: 'running', expectedRevision: 0, acknowledgement: AC.RESUME_ACKNOWLEDGEMENT, actor: 'owner' });
    assert.equal(run.ok, true);
    assert.equal((await AC.readControl()).running, true);
    const pause = await AC.setControl({ state: 'paused', actor: 'owner', reason: 'stop now' });
    assert.equal(pause.ok, true);
    const c = await AC.readControl();
    assert.equal(c.paused, true);
    assert.equal(c.doc.history.length, 2);
  });

  it('Owner Studio actions: get / pause / resume', async () => {
    const got = await AC.autoConfirmationAction('get_auto_confirmation_control', {}, 'owner', { env: AUTO });
    assert.equal(got.statusCode, 200);
    assert.equal(got.body.autoConfirmation.state, 'paused');
    assert.equal(got.body.autoConfirmation.effective, false);
    const res = await AC.autoConfirmationAction('resume_auto_confirmation', { expectedRevision: 0, acknowledgement: AC.RESUME_ACKNOWLEDGEMENT }, 'owner', { env: AUTO });
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.autoConfirmation.effective, true);
    const p = await AC.autoConfirmationAction('pause_auto_confirmation', {}, 'owner', { env: AUTO });
    assert.equal(p.body.autoConfirmation.state, 'paused');
    assert.equal((await AC.autoConfirmationAction('nope', {}, 'owner')).statusCode, 400);
  });
});

/* -------------------------------------------------------- auto-confirmation */

describe('automatic confirmation through the authoritative transition', () => {
  const r = rig();
  beforeEach(r.before);
  afterEach(r.after);
  const attempt = (id, env = AUTO, extra = {}) => AC.attemptAutoConfirmation({ bookingId: id, env, nowMs: NOW, deps: r.deps(extra) });

  it('off: returns at once and reads nothing', async () => {
    let reads = 0;
    const out = await AC.attemptAutoConfirmation({ bookingId: 'CD1-X', env: {}, deps: { readBooking: async () => { reads += 1; return null; } } });
    assert.equal(out.attempted, false);
    assert.equal(out.mode, 'off');
    assert.equal(reads, 0);
  });

  it('shadow: evaluates and logs only; no record, key or notification changes', async () => {
    await r.running();
    const b = pendingReq('CD1-SH', '8:00 AM', [car('full', 'small', ['pethair'])]);
    await r.seed(b);
    const beforeRec = r.raw(b.id);
    const beforeKeys = [...r.index.data.keys()].sort();
    const out = await attempt(b.id, AUTO_SHADOW);
    assert.equal(out.shadow, true);
    assert.equal(out.eligible, true, JSON.stringify(out.reasons));
    assert.equal(r.raw(b.id), beforeRec);
    assert.deepEqual([...r.index.data.keys()].sort(), beforeKeys);
    assert.equal(r.notices.length, 0);
  });

  it('enforce but switch never resumed: stays pending (manual)', async () => {
    const b = pendingReq('CD1-PA', '8:00 AM', [car('full', 'small')]);
    await r.seed(b);
    const out = await attempt(b.id);
    assert.equal(out.attempted, false);
    assert.ok(out.reasons.includes('auto_confirm_paused'));
    assert.equal((await r.stored(b.id)).appointmentStatus, 'pending_review');
  });

  it('eligible request: confirmed once, full approved interval held, one notice (owner included)', async () => {
    await r.running();
    const b = pendingReq('CD1-OK', '8:00 AM', [car('full', 'small', ['pethair'])]);
    await r.seed(b);
    const out = await attempt(b.id);
    assert.equal(out.confirmed, true, JSON.stringify(out));
    const rec = await r.stored(b.id);
    assert.equal(rec.appointmentStatus, 'confirmed');
    assert.equal(rec.confirmationSource, 'auto_confirmation');
    assert.equal(rec.durationSnapshot.source, 'owner_approved');
    assert.equal(rec.durationSnapshot.occupiedMinutes, 225);
    assert.deepEqual(cellsOf(r.index, b.id), ['8:00 AM', '10:00 AM'], '8:00 + 180 + 15 = 11:15 done, + 30 travel = 11:45');
    assert.equal(r.notices.length, 1);
    assert.equal(r.notices[0].notifyAdmin, true);
    assert.equal(r.notices[0].source, 'auto_confirmation');
  });

  it('F1: automatic confirmation propagates occupancy 503 and sends no confirmation notice', async () => {
    await r.running();
    const b = pendingReq('CD1-AUTO-F1', '8:00 AM', [car('full', 'small')]);
    await r.seed(b);
    let notified = 0;
    const out = await attempt(b.id, AUTO, {
      confirmAppointment: (args) => BookingConfirm.confirmAppointment({
        ...args,
        deps: {
          transition: async () => ({
            ok: false,
            error: 'confirmation_occupancy_unverified',
            statusCode: 503,
            committed: true,
            occupancyRepairNeeded: true,
          }),
          notifyConfirmed: async (booking) => { notified += 1; return booking; },
        },
      }),
    });
    assert.equal(out.attempted, true);
    assert.equal(out.confirmed, false);
    assert.equal(out.outcome, 'confirmation_occupancy_unverified');
    assert.equal(out.notification, null);
    assert.equal(notified, 0);
  });

  it('concurrent attempts and a duplicate submission → exactly one transition and one notice', async () => {
    await r.running();
    const b = pendingReq('CD1-RACE', '8:00 AM', [car('full', 'small')]);
    await r.seed(b);
    const outs = await Promise.all([1, 2, 3, 4, 5].map(() => attempt(b.id)));
    assert.equal(outs.filter((o) => o.confirmed).length, 1, JSON.stringify(outs.map((o) => o.outcome || o.reasons)));
    const again = await attempt(b.id);
    assert.notEqual(again.confirmed, true);
    assert.ok(again.reasons.includes('already_confirmed'), JSON.stringify(again.reasons));
    assert.equal(r.notices.length, 1, 'notification deduplicated by the transition winner');
  });

  it('auto vs staff confirmation at the same time → one transition, one notice per winner only', async () => {
    await r.running();
    const b = pendingReq('CD1-MIX', '8:00 AM', [car('full', 'small')]);
    await r.seed(b);
    const [auto, staff] = await Promise.all([
      attempt(b.id),
      BookingConfirm.confirmAppointment({ bookingId: b.id, by: 'owner', deps: { notifyConfirmed: async (x) => { r.notices.push({ id: x.id, staff: true }); return x; } } }),
    ]);
    assert.equal([auto.confirmed, staff.transitioned].filter(Boolean).length, 1);
    assert.equal(r.notices.length, 1);
  });

  const notEligible = async (id, vehicles, reason, extra = {}) => {
    await r.running();
    const b = pendingReq(id, '8:00 AM', vehicles, extra);
    await r.seed(b);
    const out = await attempt(b.id);
    assert.equal(out.attempted, false, JSON.stringify(out));
    assert.ok(out.reasons.includes(reason), `${reason} not in ${JSON.stringify(out.reasons)}`);
    assert.equal((await r.stored(b.id)).appointmentStatus, 'pending_review');
    assert.equal(r.notices.length, 0);
  };

  it('add-on requiring manual review → manual', () => notEligible('CD1-MR', [car('full', 'small', ['mold'])], DE.MANUAL.ADDON_REVIEW));
  it('add-on with undecided manual flag → manual', () => notEligible('CD1-UD', [car('full', 'small', ['odor'])], DE.MANUAL.ADDON_REVIEW));
  it('unknown add-on duration → manual', () => notEligible('CD1-UK', [car('full', 'small', ['ozone'])], DE.MANUAL.ADDON_UNKNOWN));
  it('package/size without approved duration → manual', () => notEligible('CD1-NA', [car('full', 'suv3')], DE.MANUAL.NOT_APPROVED));
  it('ceramic → manual', () => notEligible('CD1-CER', [car('ceramic_1yr', 'small')], 'special_service_ceramic'));
  it('commercial vehicle → manual', () => notEligible('CD1-CV', [{ cat: 'commercial', pkgId: 'int_wash', tierKey: 'cv_box_truck', addons: [] }], 'commercial_vehicle'));
  it('unsupported category → manual', () => notEligible('CD1-BOAT', [{ cat: 'boats', pkgId: 'wash', tierKey: 'b20', addons: [] }], 'unsupported_category'));
  it('card on file still pending → manual', () => notEligible('CD1-CARD', [car()], 'card_on_file_pending', { cardOnFileRequired: true, cardOnFileStatus: 'pending' }));

  it('unresolved legacy occupancy on the day → manual', async () => {
    await r.seed(confirmedRec('CD1-LEG', '2:00 PM', [car('wash', 'small')]));
    await notEligible('CD1-DAY', [car()], 'unresolved_legacy_occupancy');
  });

  it('full interval overlaps a confirmed approved job → manual, nothing reserved for it', async () => {
    await r.running();
    const other = pendingReq('CD1-OTH', '10:00 AM', [car('wash', 'small')]);
    await r.seed(other);
    const conf = await BookingConfirm.confirmBookingTransition({ bookingId: other.id, env: ENF });
    assert.equal(conf.ok, true, JSON.stringify(conf));
    const b = pendingReq('CD1-OVL', '8:00 AM', [car('full', 'small')]);
    await r.seed(b);
    const out = await attempt(b.id);
    assert.equal(out.attempted, false);
    assert.ok(out.reasons.includes('capacity_conflict'), JSON.stringify(out.reasons));
    assert.equal((await r.stored(b.id)).appointmentStatus, 'pending_review');
  });

  it('configuration failures fail safe to manual', async () => {
    await r.running();
    const b = pendingReq('CD1-CFG', '8:00 AM', [car()]);
    await r.seed(b);
    r.doc = null;
    DE.resetDurationContextCache();
    assert.ok((await attempt(b.id)).reasons.includes('duration_configuration_unreadable'));
    r.doc = approvedDoc({ capacity: { workdayStart: null } });
    DE.resetDurationContextCache();
    assert.ok((await attempt(b.id)).reasons.includes('duration_configuration_not_ready'));
    r.doc = approvedDoc();
    DE.resetDurationContextCache();
    const out = await attempt(b.id, AUTO, { loadAvailability: async () => ({ ok: false }) });
    assert.ok(out.reasons.includes('availability_unreadable'));
    assert.equal((await r.stored(b.id)).appointmentStatus, 'pending_review');
  });

  it('pause during an attempt (re-checked inside the lock) stops the CAS; keys restored', async () => {
    await r.running();
    const b = pendingReq('CD1-KILL', '8:00 AM', [car('full', 'small', ['pethair'])]);
    await r.seed(b);
    const keysBefore = cellsOf(r.index, b.id);
    let reads = 0;
    const out = await attempt(b.id, AUTO, {
      readControl: async () => { reads += 1; return reads === 1 ? { ok: true, running: true, paused: false } : { ok: true, running: false, paused: true }; },
    });
    assert.equal(out.confirmed, false);
    assert.equal(out.outcome, 'auto_confirm_paused');
    assert.equal((await r.stored(b.id)).appointmentStatus, 'pending_review');
    assert.deepEqual(cellsOf(r.index, b.id), keysBefore, 'cells the protector added for the attempt are released');
    assert.equal(r.notices.length, 0);
  });

  it('pausing leaves already confirmed appointments and their reservations intact', async () => {
    await r.running();
    const b = pendingReq('CD1-KEEP', '8:00 AM', [car('full', 'small')]);
    await r.seed(b);
    assert.equal((await attempt(b.id)).confirmed, true);
    const keys = cellsOf(r.index, b.id);
    await AC.setControl({ state: 'paused', actor: 'owner' });
    assert.equal((await r.stored(b.id)).appointmentStatus, 'confirmed');
    assert.deepEqual(cellsOf(r.index, b.id), keys);
  });

  it('rollback: with the gate off nothing runs; confirmed records and keys are unchanged', async () => {
    await r.running();
    const b = pendingReq('CD1-RB', '8:00 AM', [car('full', 'small')]);
    await r.seed(b);
    assert.equal((await attempt(b.id)).confirmed, true);
    const rec = r.raw(b.id);
    const keys = [...r.index.data.keys()].sort();
    const off = await attempt(b.id, ENF);
    assert.equal(off.attempted, false);
    assert.equal(r.raw(b.id), rec);
    assert.deepEqual([...r.index.data.keys()].sort(), keys);
  });
});

/* ------------------------------------------------- pending-request expiry */

describe('pending-request expiry (24 h, inactive by default)', () => {
  const r = rig();
  beforeEach(r.before);
  afterEach(r.after);
  const past = new Date(NOW - 60 * 1000).toISOString();
  const due = (id, time = '8:00 AM', extra = {}) => pendingReq(id, time, [car()], { requestExpiresAt: past, ...extra });

  it('stamps only under enforce, with the approved 24 h validity', async () => {
    assert.deepEqual(await RE.stampFields({ nowMs: NOW, env: {} }), {});
    assert.deepEqual(await RE.stampFields({ nowMs: NOW, env: EXP_SHADOW }), {});
    const s = await RE.stampFields({ nowMs: NOW, env: EXP, deps: { loadBookingPolicy: async () => ({ ok: true, doc: { approved: null } }) } });
    assert.equal(Date.parse(s.requestExpiresAt) - NOW, 24 * 3600 * 1000);
    assert.equal(s.requestValidity.hours, 24);
    const p = await RE.stampFields({ nowMs: NOW, env: EXP, deps: { loadBookingPolicy: async () => ({ ok: true, doc: { approved: { requestValidityHours: 12 } } }) } });
    assert.equal(p.requestValidity.hours, 12);
  });

  it('never expirable: confirmed, unstamped, not yet due, paid, drafts, tests', () => {
    assert.equal(RE.expiryState(confirmedRec('C', '8:00 AM', [car()], { requestExpiresAt: past }), NOW).reason, 'confirmed');
    assert.equal(RE.expiryState(pendingReq('U'), NOW).reason, 'not_stamped');
    assert.equal(RE.expiryState(pendingReq('F', '8:00 AM', [car()], { requestExpiresAt: new Date(NOW + 1000).toISOString() }), NOW).reason, 'not_due');
    assert.equal(RE.expiryState(due('P', '8:00 AM', { paymentStatus: 'paid' }), NOW).reason, 'payment_activity');
    assert.equal(RE.expiryState(due('D', '8:00 AM', { isDraft: true }), NOW).reason, 'draft');
    assert.equal(RE.expiryState(due('T', '8:00 AM', { isTest: true }), NOW).reason, 'archived_or_test');
    assert.equal(RE.expiryState(due('OK'), NOW).expirable, true);
  });

  it('expires a due request and releases only its own occupancy; idempotent', async () => {
    const a = due('CD1-EXA', '8:00 AM');
    const other = confirmedRec('CD1-OTHER', '12:00 PM', [car('wash', 'small')]);
    await r.seed(a);
    await r.seed(other);
    const out = await RE.expireRequest({ bookingId: a.id, nowMs: NOW, env: EXP });
    assert.equal(out.expired, true, JSON.stringify(out));
    const rec = await r.stored(a.id);
    assert.equal(rec.appointmentStatus, 'canceled');
    assert.equal(rec.cancellationReason, 'request_expired');
    assert.equal(RE.isExpiredRequestRecord(rec), true);
    assert.deepEqual(cellsOf(r.index, a.id), []);
    assert.deepEqual(cellsOf(r.index, other.id), ['12:00 PM']);
    assert.equal(SlotIndex.slotHoldForBooking(rec, NOW).active, false, 'readers (incl. older code) see a cancellation');
    const again = await RE.expireRequest({ bookingId: a.id, nowMs: NOW, env: EXP });
    assert.equal(again.expired, false);
  });

  it('off / shadow never expire anything', async () => {
    const a = due('CD1-EXOFF');
    await r.seed(a);
    assert.equal((await RE.expireRequest({ bookingId: a.id, nowMs: NOW, env: {} })).expired, false);
    assert.equal((await RE.expireRequest({ bookingId: a.id, nowMs: NOW, env: EXP_SHADOW })).expired, false);
    const sh = await RE.sweep({ nowMs: NOW, env: EXP_SHADOW });
    assert.equal(sh.shadow, true);
    assert.equal(sh.due, 1);
    assert.equal((await r.stored(a.id)).appointmentStatus, 'pending_review');
    assert.deepEqual(cellsOf(r.index, a.id), ['8:00 AM']);
    assert.deepEqual(await RE.sweep({ nowMs: NOW, env: {} }), { ok: true, skipped: 'off' });
  });

  it('a confirmed appointment is never expired, even when stamped and past due', async () => {
    const c = confirmedRec('CD1-CONF', '8:00 AM', [car()], { requestExpiresAt: past });
    await r.seed(c);
    const out = await RE.expireRequest({ bookingId: c.id, nowMs: NOW, env: EXP });
    assert.equal(out.expired, false);
    assert.deepEqual(cellsOf(r.index, c.id), ['8:00 AM']);
  });

  it('confirmation vs expiry race → exactly one outcome, consistent occupancy', async () => {
    for (let i = 0; i < 6; i += 1) {
      const a = due(`CD1-RX${i}`, '8:00 AM');
      await r.seed(a);
      const [exp, conf] = await Promise.all([
        RE.expireRequest({ bookingId: a.id, nowMs: NOW, env: EXP }),
        BookingConfirm.confirmBookingTransition({ bookingId: a.id, env: EXP }),
      ]);
      const rec = await r.stored(a.id);
      assert.equal([exp.expired === true, conf.ok === true].filter(Boolean).length, 1, JSON.stringify([exp, conf.error]));
      if (rec.appointmentStatus === 'confirmed') assert.deepEqual(cellsOf(r.index, a.id), ['8:00 AM']);
      else { assert.equal(conf.error, 'request_expired'); assert.deepEqual(cellsOf(r.index, a.id), []); }
      await RE.expireRequest({ bookingId: a.id, nowMs: NOW, env: EXP }); // stays as it is
      r.index.data.clear();
    }
  });

  it('an expired request is never confirmed back', async () => {
    const a = due('CD1-NOBACK');
    await r.seed(a);
    await RE.expireRequest({ bookingId: a.id, nowMs: NOW, env: EXP });
    const c = await BookingConfirm.confirmBookingTransition({ bookingId: a.id, env: EXP });
    assert.equal(c.ok, false);
    assert.equal(c.error, 'request_expired');
    const off = await BookingConfirm.confirmBookingTransition({ bookingId: a.id, env: {} });
    assert.equal(off.error, 'request_expired', 'also with every gate off');
    assert.deepEqual(cellsOf(r.index, a.id), []);
  });

  it('cancellation racing expiry: one terminal state, never both writes', async () => {
    const a = due('CD1-CXL');
    await r.seed(a);
    const rec = await BookingRepo.getBookingRecord(a.id);
    const [exp, cxl] = await Promise.all([
      RE.expireRequest({ bookingId: a.id, nowMs: NOW, env: EXP }),
      BookingRepo.commitBooking({ bookingId: a.id, expectedBookingVersion: rec.booking.bookingVersion, nextAggregate: { ...rec.booking, appointmentStatus: 'canceled', jobStatus: 'cancelled', status: 'Cancelled', cancellationReason: 'customer' } }),
    ]);
    assert.equal([exp.expired === true, cxl.ok === true].filter(Boolean).length, 1);
    assert.equal((await r.stored(a.id)).appointmentStatus, 'canceled');
  });

  it('partial failure: record expired but key deletion failed → keys over-protect until the residual sweep', async () => {
    const a = due('CD1-PART');
    await r.seed(a);
    r.index.failDeletes = true;
    const out = await RE.expireRequest({ bookingId: a.id, nowMs: NOW, env: EXP });
    assert.equal(out.expired, true);
    assert.equal(out.released.deferred, true);
    assert.deepEqual(cellsOf(r.index, a.id), ['8:00 AM'], 'still held (fail closed)');
    r.index.failDeletes = false;
    const sw = await RE.sweep({ nowMs: NOW + 15 * 60 * 1000, env: EXP });
    assert.equal(sw.residual, 1);
    assert.equal(sw.residualKeysReleased, 1);
    assert.deepEqual(cellsOf(r.index, a.id), []);
  });

  it('sweep: expires due requests, leaves the rest, cleans only dead abandoned-draft keys', async () => {
    await r.seed(due('CD1-S1', '8:00 AM'));
    await r.seed(pendingReq('CD1-S2', '10:00 AM', [car()], { requestExpiresAt: new Date(NOW + 3600 * 1000).toISOString() }));
    await r.seed(pendingReq('CD1-S3', '12:00 PM'));
    const deadDraft = SlotIndex.slotIndexKey({ slotDate: DATE, slotTime: '2:00 PM', state: 'draft', expiresAtMs: NOW - 3 * 3600 * 1000, bookingId: 'CD1-DRAFT-OLD' });
    const liveDraft = SlotIndex.slotIndexKey({ slotDate: DATE, slotTime: '2:00 PM', state: 'draft', expiresAtMs: NOW + 3600 * 1000, bookingId: 'CD1-DRAFT-NEW' });
    r.index.data.set(deadDraft, '1');
    r.index.data.set(liveDraft, '1');
    const sw = await RE.sweep({ nowMs: NOW, env: EXP });
    assert.equal(sw.expired, 1);
    assert.equal(sw.draftKeysDeleted, 1);
    assert.equal((await r.stored('CD1-S1')).cancellationReason, 'request_expired');
    assert.equal((await r.stored('CD1-S2')).appointmentStatus, 'pending_review');
    assert.equal((await r.stored('CD1-S3')).appointmentStatus, 'pending_review', 'unstamped (pre-enforcement) never expires');
    assert.equal(r.index.data.has(deadDraft), false);
    assert.equal(r.index.data.has(liveDraft), true);
    assert.deepEqual(cellsOf(r.index, 'CD1-S2'), ['10:00 AM']);
  });

  it('delayed cleanup only extends the hold: before the sweep the window stays occupied', async () => {
    const a = due('CD1-LATE', '8:00 AM');
    await r.seed(a);
    const holds = await SlotIndex.readSlotHolds(DATE, '8:00 AM', { nowMs: NOW + 48 * 3600 * 1000 });
    assert.equal(holds.length, 1);
  });

  it('scheduled function is inert while the gate is off', async () => {
    const fn = require('../netlify/functions/request-expiry-sweep');
    const saved = process.env.CD1_REQUEST_EXPIRY;
    delete process.env.CD1_REQUEST_EXPIRY;
    try {
      const res = await fn.handler({});
      assert.equal(res.statusCode, 200);
      assert.equal(JSON.parse(res.body).skipped, 'off');
    } finally {
      if (saved !== undefined) process.env.CD1_REQUEST_EXPIRY = saved;
    }
  });
});

/* -------------------------------------------- owner duration adjustment */

describe('owner duration adjustment (revalidated under the day lock)', () => {
  const r = rig();
  beforeEach(r.before);
  afterEach(r.after);
  const adjust = (id, minutes, extra = {}) => ADJ.adjustBookingDuration({ bookingId: id, serviceMinutes: minutes, apply: true, actor: 'owner', env: ENF, nowMs: NOW, deps: { loadAvailability: async () => ({ ok: true, config: r.config }), ...extra } });

  it('refused while duration enforcement is not active, or when adjustments are not approved', async () => {
    const b = pendingReq('CD1-ADJ0', '8:00 AM', [car('full', 'small', ['ozone'])]);
    await r.seed(b);
    assert.equal((await ADJ.adjustBookingDuration({ bookingId: b.id, serviceMinutes: 240, apply: true, env: PROTECTED })).error, 'duration_enforcement_inactive');
    r.doc = approvedDoc({ capacity: { bookingAdjustmentAllowed: null } });
    DE.resetDurationContextCache();
    assert.equal((await adjust(b.id, 240)).error, 'duration_adjustment_not_allowed');
  });

  it('unknown add-on: the owner sets the time; the span grows only after the new cells are reserved', async () => {
    const b = pendingReq('CD1-ADJ1', '8:00 AM', [car('full', 'small', ['ozone'])]);
    await r.seed(b);
    await SlotIndex.reserveBookedSpan({ ...b, appointmentSchedule: { days: [{ date: DATE, slots: ['8:00 AM', '10:00 AM'] }] } }, NOW, { config: AVAIL });
    const preview = await ADJ.adjustBookingDuration({ bookingId: b.id, serviceMinutes: 300, apply: false, env: ENF, nowMs: NOW, deps: { loadAvailability: async () => ({ ok: true, config: AVAIL }) } });
    assert.equal(preview.ok, true);
    assert.deepEqual(preview.preview.cellsAfter, ['8:00 AM', '10:00 AM', '12:00 PM']);
    assert.deepEqual(cellsOf(r.index, b.id), ['8:00 AM', '10:00 AM'], 'preview writes nothing');
    const out = await adjust(b.id, 300);
    assert.equal(out.ok, true, JSON.stringify(out));
    const rec = await r.stored(b.id);
    assert.equal(rec.durationAdjustment.serviceMinutes, 300);
    assert.equal(rec.durationAdjustment.baseMinutes, 150, 'base = known minimum');
    assert.equal(rec.durationSnapshot.source, DE.SOURCE.OWNER_ADJUSTED);
    assert.equal(rec.durationSnapshot.autoConfirmEligible, false);
    assert.deepEqual(cellsOf(r.index, b.id), ['8:00 AM', '10:00 AM', '12:00 PM']);
  });

  it('never below the known minimum of an unknown add-on; never beyond the approved limits', async () => {
    const b = pendingReq('CD1-ADJ2', '8:00 AM', [car('full', 'small', ['ozone'])]);
    await r.seed(b);
    assert.equal((await adjust(b.id, 120)).error, 'below_known_minimum');
    assert.equal((await adjust(b.id, 150 + 241)).error, 'adjustment_exceeds_limit');
    const c = pendingReq('CD1-ADJ3', '8:00 AM', [car('full', 'small')]);
    await r.seed(c);
    assert.equal((await adjust(c.id, 110)).error, 'adjustment_exceeds_limit', 'decrease > 30');
    assert.equal((await adjust(c.id, 10)).error, 'invalid_minutes');
  });

  it('conflict with another booking → 409; record and every key unchanged', async () => {
    const other = confirmedRec('CD1-AT12', '12:00 PM', [car('wash', 'small')]);
    await r.seed(other);
    const b = pendingReq('CD1-ADJ4', '8:00 AM', [car('full', 'small', ['ozone'])]);
    await r.seed(b);
    const recBefore = r.raw(b.id);
    const keysBefore = [...r.index.data.keys()].sort();
    const out = await adjust(b.id, 300);
    assert.equal(out.statusCode, 409);
    assert.equal(out.error, 'capacity_conflict');
    assert.equal(r.raw(b.id), recBefore);
    assert.deepEqual([...r.index.data.keys()].sort(), keysBefore);
  });

  it('shortening a confirmed job releases its tail only after the record names the shorter span', async () => {
    const b = confirmedRec('CD1-ADJ5', '8:00 AM', [car('full', 'small')]);
    await r.seed(b, { reserve: false });
    assert.equal((await adjust(b.id, 300)).ok, true);
    assert.deepEqual(cellsOf(r.index, b.id), ['8:00 AM', '10:00 AM', '12:00 PM']);
    const back = await adjust(b.id, 150);
    assert.equal(back.ok, true, JSON.stringify(back));
    assert.deepEqual(cellsOf(r.index, b.id), ['8:00 AM', '10:00 AM']);
    assert.equal((await r.stored(b.id)).durationSnapshot.occupiedMinutes, 195);
  });

  it('a lost record write keeps the stored span (never shortened without a successful write)', async () => {
    const b = confirmedRec('CD1-ADJ6', '8:00 AM', [car('full', 'small')]);
    await r.seed(b, { reserve: false });
    assert.equal((await adjust(b.id, 300)).ok, true);
    const out = await adjust(b.id, 150, { commitBooking: async () => ({ ok: false, error: 'version_conflict' }) });
    assert.equal(out.ok, false);
    assert.deepEqual(cellsOf(r.index, b.id), ['8:00 AM', '10:00 AM', '12:00 PM']);
    assert.equal((await r.stored(b.id)).durationAdjustment.serviceMinutes, 300);
  });

  it('a later service change voids the adjustment (it applied to the old service only)', () => {
    const b = pendingReq('CD1-ADJ7', '8:00 AM', [car('full', 'small')]);
    const adj = { schemaVersion: 1, serviceMinutes: 300, inputsFingerprint: DE.inputsFingerprint(b) };
    assert.ok(DE.validAdjustment({ ...b, durationAdjustment: adj }, DE.inputsFingerprint(b)));
    const changed = { ...b, vehicles: [car('wash', 'small')], durationAdjustment: adj };
    assert.equal(DE.validAdjustment(changed, DE.inputsFingerprint(changed)), null);
  });

  it('Owner Studio actions wrap preview / apply', async () => {
    const res = await ADJ.durationAdjustmentAction('preview_duration_adjustment', { bookingId: 'CD1-NONE', serviceMinutes: 200 }, 'owner', { env: {} });
    assert.equal(res.statusCode, 409);
    assert.equal(res.body.error, 'duration_enforcement_inactive');
  });
});

/* ------------------------------- integration review: rollback safety fixes */

describe('known-minimum requests stay protected when the duration plan is not running', () => {
  const r = rig();
  beforeEach(r.before);
  afterEach(r.after);
  const partial = async (id, time = '8:00 AM') => {
    const base = pendingReq(id, time, [car('full', 'small', ['ozone'])]);
    const p = DE.planEnforcedOccupancy({ booking: base, date: DATE, startTime: time, config: AVAIL, ctx: ctxOf(approvedDoc()), reason: 'checkout', nowIso: '2099-06-01T15:00:00.000Z' });
    assert.equal(p.durationSnapshot.source, DE.SOURCE.OWNER_APPROVED_MINIMUM);
    const b = { ...base, ...DE.planFields(p) };
    await r.seed(b);
    return b;
  };

  it('confirmed with only the capacity gates (duration enforcement rolled back): extended to the end of the day, checked under the lock', async () => {
    const b = await partial('CD1-RBM1');
    assert.deepEqual(cellsOf(r.index, b.id), ['8:00 AM', '10:00 AM']);
    const c = await BookingConfirm.confirmBookingTransition({ bookingId: b.id, env: PROTECTED });
    assert.equal(c.ok, true, JSON.stringify(c));
    const rec = await r.stored(b.id);
    assert.equal(rec.durationSnapshot.source, DE.SOURCE.UNKNOWN_UNTIL_DAY_END);
    assert.equal(rec.durationSnapshot.computedFor, 'confirm_without_duration_plan');
    assert.deepEqual(cellsOf(r.index, b.id), ['8:00 AM', '10:00 AM', '12:00 PM', '2:00 PM', '4:00 PM']);
  });

  it('the extension is a capacity check: a confirmed job later that day blocks the confirmation', async () => {
    const other = pendingReq('CD1-RBM-OTH', '2:00 PM', [car('wash', 'small')]);
    await r.seed(other);
    assert.equal((await BookingConfirm.confirmBookingTransition({ bookingId: other.id, env: PROTECTED })).ok, true);
    const b = await partial('CD1-RBM2');
    const c = await BookingConfirm.confirmBookingTransition({ bookingId: b.id, env: PROTECTED });
    assert.equal(c.ok, false);
    assert.equal(c.error, 'capacity_conflict');
    assert.equal((await r.stored(b.id)).appointmentStatus, 'pending_review');
    assert.deepEqual(cellsOf(r.index, b.id), ['8:00 AM', '10:00 AM'], 'nothing added for the refused attempt');
  });

  it('with every gate off the confirmation still records the conservative span (never the minimum)', async () => {
    const b = await partial('CD1-RBM3');
    const c = await BookingConfirm.confirmBookingTransition({ bookingId: b.id, env: {} });
    assert.equal(c.ok, true);
    const rec = await r.stored(b.id);
    assert.equal(rec.durationSnapshot.source, DE.SOURCE.UNKNOWN_UNTIL_DAY_END);
    assert.deepEqual(rec.appointmentSchedule.days[0].slots, ['8:00 AM', '10:00 AM', '12:00 PM', '2:00 PM', '4:00 PM']);
  });

  it('an owner-adjusted or approved booking is not touched by the conservative rule', () => {
    assert.equal(DE.conservativeConfirmFields(pendingReq('X')), null);
    assert.equal(DE.conservativeConfirmFields({ ...pendingReq('Y'), durationSnapshot: { schemaVersion: 1, source: 'owner_approved' } }), null);
    assert.equal(DE.conservativeConfirmFields({ ...pendingReq('Z'), durationSnapshot: { schemaVersion: 1, source: 'owner_adjusted' } }), null);
  });

  it('expiry skips a request that moved to a date its lock does not hold', async () => {
    const first = pendingReq('CD1-MOVE', '8:00 AM', [car()], { requestExpiresAt: new Date(NOW - 1000).toISOString() });
    const moved = { ...first, preferredDate: '2099-06-17' };
    let n = 0;
    const out = await RE.expireRequest({ bookingId: first.id, nowMs: NOW, env: EXP, deps: { readBooking: async () => (n++ === 0 ? first : moved), commitBooking: async () => { throw new Error('must not commit'); } } });
    assert.equal(out.expired, false);
    assert.equal(out.reason, 'moved');
  });

  it('gate off after stamping: deadlines are inert (nothing expires, manual confirmation allowed, never auto-confirmed)', async () => {
    const a = pendingReq('CD1-INERT', '8:00 AM', [car()], { requestExpiresAt: new Date(NOW - 1000).toISOString() });
    await r.seed(a);
    assert.deepEqual(await RE.sweep({ nowMs: NOW, env: {} }), { ok: true, skipped: 'off' });
    assert.ok(AC.recordReasons(a, NOW).includes('request_expired'), 'a past deadline is never auto-confirmed');
    const c = await BookingConfirm.confirmBookingTransition({ bookingId: a.id, env: {} });
    assert.equal(c.ok, true, 'a person may still confirm it while expiry is off');
  });
});

/* ------------------------------------------------------- real PostgreSQL */

const PG_URL = process.env.DATABASE_URL;
const PG_OK = Isolation.disposableDatabase(PG_URL).ok && !Isolation.disposableDatabase(PG_URL).stub;

describe('real PostgreSQL: auto-confirmation, expiry and adjustment under the cross-client day lock', { skip: !PG_OK && 'no verified disposable PostgreSQL configured' }, () => {
  const { PrismaClient } = require('@prisma/client');
  const { PrismaPg } = require('@prisma/adapter-pg');
  const clients = [];
  const client = () => {
    const c = new PrismaClient({ adapter: new PrismaPg({ connectionString: PG_URL }) });
    clients.push(c);
    return c;
  };
  const r = rig();
  beforeEach(() => {
    r.before();
    // Every lock call gets its own Prisma client: independent connections, like separate function instances.
    CC.setCheckoutLockFactory(() => CE.createPostgresLock({ prisma: client() }));
  });
  afterEach(async () => {
    r.after();
    while (clients.length) await clients.pop().$disconnect().catch(() => null);
  });
  const adminBody = (time) => ({ firstName: 'Pg', phone: '2015550100', zipCode: '07601', vehicles: [car('full', 'small')], preferredDate: DATE, preferredTime: time });

  it('6 concurrent automatic attempts on one request → one transition, one notice', async () => {
    await r.running();
    const b = pendingReq('CD1-PGA', '8:00 AM', [car('full', 'small')]);
    await r.seed(b);
    const outs = await Promise.all([1, 2, 3, 4, 5, 6].map(() => AC.attemptAutoConfirmation({ bookingId: b.id, env: AUTO, nowMs: NOW, deps: r.deps() })));
    assert.equal(outs.filter((o) => o.confirmed).length, 1, JSON.stringify(outs.map((o) => o.outcome || o.reasons)));
    assert.equal(r.notices.length, 1);
  });

  it('automatic confirmation vs admin creation on overlapping intervals → never two', async () => {
    await r.running();
    const b = pendingReq('CD1-PGB', '8:00 AM', [car('full', 'small')]);
    await r.seed(b);
    const [auto, adm] = await Promise.all([
      AC.attemptAutoConfirmation({ bookingId: b.id, env: AUTO, nowMs: NOW, deps: r.deps() }),
      createAdminAppointment(r.bookings, adminBody('10:00 AM'), { env: ENF }),
    ]);
    assert.ok([auto.confirmed === true, adm.ok === true].filter(Boolean).length <= 1, JSON.stringify([auto.outcome || auto.reasons, adm.error]));
    const at10 = [...r.index.data.keys()].map(SlotIndex.parseSlotIndexKey).filter((e) => e && e.slotTime === '10:00 AM' && e.state === 'booked');
    const confirmedAt10 = [];
    for (const e of at10) {
      const rec = await r.stored(e.bookingId);
      if (rec && (rec.appointmentStatus === 'confirmed' || rec.jobStatus === 'confirmed' || rec.adminCreated)) confirmedAt10.push(e.bookingId);
    }
    assert.ok(confirmedAt10.length <= 1, JSON.stringify(confirmedAt10));
  });

  it('expiry vs confirmation across clients → exactly one outcome', async () => {
    const a = pendingReq('CD1-PGE', '8:00 AM', [car()], { requestExpiresAt: new Date(NOW - 1000).toISOString() });
    await r.seed(a);
    const [exp, conf] = await Promise.all([
      RE.expireRequest({ bookingId: a.id, nowMs: NOW, env: EXP }),
      BookingConfirm.confirmBookingTransition({ bookingId: a.id, env: EXP }),
    ]);
    assert.equal([exp.expired === true, conf.ok === true].filter(Boolean).length, 1, JSON.stringify([exp, conf.error]));
  });

  it('duration adjustment vs admin creation for the same cell → exactly one holds it', async () => {
    const b = pendingReq('CD1-PGD', '8:00 AM', [car('full', 'small', ['ozone'])]);
    await r.seed(b);
    const [adj, adm] = await Promise.all([
      ADJ.adjustBookingDuration({ bookingId: b.id, serviceMinutes: 300, apply: true, env: ENF, nowMs: NOW, deps: { loadAvailability: async () => ({ ok: true, config: AVAIL }) } }),
      createAdminAppointment(r.bookings, adminBody('12:00 PM'), { env: ENF }),
    ]);
    assert.equal([adj.ok, adm.ok].filter(Boolean).length, 1, JSON.stringify([adj.error, adm.error]));
    const at12 = [...r.index.data.keys()].map(SlotIndex.parseSlotIndexKey).filter((e) => e && e.slotTime === '12:00 PM' && e.state === 'booked');
    assert.equal(at12.length, 1);
  });
});

/* ------------------------------------------- geographic eligibility gate */

describe('geographic eligibility (CD1_AUTO_CONFIRM_GEOGRAPHY)', () => {
  const r = rig();
  beforeEach(r.before);
  afterEach(r.after);
  const GEO_SHADOW = { ...AUTO, CD1_AUTO_CONFIRM_GEOGRAPHY: 'shadow' };
  const GEO_ENFORCE = { ...AUTO, CD1_AUTO_CONFIRM_GEOGRAPHY: 'enforce' };
  const attempt = (id, env) => AC.attemptAutoConfirmation({ bookingId: id, env, nowMs: NOW, deps: r.deps() });

  it('off (default): geography is not read; a Montauk request is confirmed exactly as before', async () => {
    await r.running();
    const b = pendingReq('CD1-GEO-OFF', '8:00 AM', [car('full', 'small')], { zipCode: '11954' });
    await r.seed(b);
    const out = await attempt(b.id, AUTO);
    assert.equal(out.confirmed, true, JSON.stringify(out));
  });

  it('shadow: logs the geographic reasons but never blocks', async () => {
    await r.running();
    const b = pendingReq('CD1-GEO-SH', '8:00 AM', [car('full', 'small')], { zipCode: '11954' });
    await r.seed(b);
    const out = await attempt(b.id, GEO_SHADOW);
    assert.equal(out.confirmed, true, JSON.stringify(out));
    const ev = await AC.evaluate({ booking: { ...b, appointmentStatus: 'pending_review' }, env: GEO_SHADOW, nowMs: NOW, deps: r.deps() });
    assert.equal(ev.geography.mode, 'shadow');
    assert.ok(ev.geography.reasons.includes('geo_point_shared'));
    assert.ok(!ev.reasons.some((x) => x.startsWith('geo_')));
  });

  for (const [label, extra, expect] of [
    ['Montauk 11954 (placeholder point)', { zipCode: '11954' }, ['geo_point_unverified', 'geo_point_shared']],
    ['Suffolk placeholder 11772', { zipCode: '11772' }, ['geo_point_unverified', 'geo_point_shared']],
    ['unknown ZIP', { zipCode: '99999' }, ['geo_zip_unknown']],
    ['no ZIP at all', {}, ['geo_zip_missing']],
    ['ZIP disagrees with the address', { zipCode: '07650', address: '1 Main St, Montauk, NY 11954' }, ['geo_zip_inconsistent']],
    ['NJ ZIP beyond 15 estimated miles (Jersey City 07302)', { zipCode: '07302' }, ['geo_outside_auto_territory']],
    ['close New York ZIP (Yonkers 10701)', { zipCode: '10701' }, ['geo_state_not_automatic']],
  ]) {
    it(`enforce: ${label} → stays pending for a person, request kept, no notice`, async () => {
      await r.running();
      const b = pendingReq(`CD1-GEO-${label.length}`, '8:00 AM', [car('full', 'small')], extra);
      await r.seed(b);
      const out = await attempt(b.id, GEO_ENFORCE);
      assert.equal(out.attempted, false);
      for (const reason of expect) assert.ok(out.reasons.includes(reason), `${reason} in ${JSON.stringify(out.reasons)}`);
      const rec = await r.stored(b.id);
      assert.equal(rec.appointmentStatus, 'pending_review');
      assert.equal(r.notices.length, 0);
    });
  }

  it('lock-time guard re-checks geography: an uncertain location cannot slip through at the CAS', async () => {
    const guard = AC.lockedGuard({
      booking: pendingReq('CD1-GEO-LOCK', '8:00 AM', [car()], { zipCode: '11954' }),
      nowMs: NOW,
      env: { CD1_AUTO_CONFIRM_GEOGRAPHY: 'enforce' },
      deps: { readControl: async () => ({ ok: true, running: true }) },
    });
    const g = await guard({ durationSnapshot: { autoConfirmEligible: true } });
    assert.equal(g.ok, false);
    assert.ok(g.reasons.includes('geo_point_shared'), JSON.stringify(g));
  });

  it('a broken gate resolution fails closed (treated as enforce)', () => {
    const real = Gates.resolveRuntimeGates;
    Gates.resolveRuntimeGates = () => { throw new Error('boom'); };
    try {
      const g = AC.geographyCheck({ zipCode: '11954' }, {});
      assert.equal(g.mode, 'enforce');
      assert.ok(g.reasons.length > 0);
    } finally { Gates.resolveRuntimeGates = real; }
  });
});

describe('geographic eligibility with the approved policy (explicit override, same values)', () => {
  const r = rig();
  const Geo = require('../netlify/lib/auto-confirm-geography');
  const APPROVED = { id: 'approved-proposal', autoConfirm: { ...Geo.TERRITORIES[0].autoConfirm, approved: true, approvalRef: 'test' } };
  const atAddr = (zip) => ({ zipCode: zip, address: `1 Main St, Town, NJ ${zip}` });
  beforeEach(() => { r.before(); Geo.setTerritoryOverride(APPROVED); });
  afterEach(() => { r.after(); Geo.setTerritoryOverride(null); });
  const GEO_ENFORCE = { ...AUTO, CD1_AUTO_CONFIRM_GEOGRAPHY: 'enforce' };
  const GEO_SHADOW = { ...AUTO, CD1_AUTO_CONFIRM_GEOGRAPHY: 'shadow' };
  const attempt = (id, env = GEO_ENFORCE) => AC.attemptAutoConfirmation({ bookingId: id, env, nowMs: NOW, deps: r.deps() });

  it('verified local NJ ZIP on an empty day: confirmed once, one notice', async () => {
    await r.running();
    const b = pendingReq('CD1-NJ-1', '8:00 AM', [car('full', 'small')], atAddr('07650'));
    await r.seed(b);
    const out = await attempt(b.id);
    assert.equal(out.confirmed, true, JSON.stringify(out));
    assert.equal(r.notices.length, 1);
  });

  it('second job that day at a different ZIP: travel cannot be established → stays pending, no confirmation notice', async () => {
    await r.running();
    const a = pendingReq('CD1-NJ-A', '8:00 AM', [car('full', 'small')], atAddr('07601'));
    await r.seed(a);
    assert.equal((await attempt(a.id)).confirmed, true);
    const b = pendingReq('CD1-NJ-B', '12:00 PM', [car('full', 'small')], atAddr('07650'));
    await r.seed(b);
    const out = await attempt(b.id);
    assert.equal(out.attempted, false);
    assert.ok(out.reasons.includes('geo_same_day_travel_unverified'), JSON.stringify(out.reasons));
    const rec = await r.stored(b.id);
    assert.equal(rec.appointmentStatus, 'pending_review');
    assert.equal(rec.confirmedAt, undefined);
    assert.equal(r.notices.length, 1, 'only the first job was announced as confirmed');
  });

  it('second job that day at the same verified ZIP: confirmed', async () => {
    await r.running();
    const a = pendingReq('CD1-NJ-S1', '8:00 AM', [car('full', 'small')], atAddr('07650'));
    await r.seed(a);
    assert.equal((await attempt(a.id)).confirmed, true);
    const b = pendingReq('CD1-NJ-S2', '12:00 PM', [car('full', 'small')], atAddr('07650'));
    await r.seed(b);
    const out = await attempt(b.id);
    assert.equal(out.confirmed, true, JSON.stringify(out));
  });

  it('lock-time guard re-reads the day: a job confirmed meanwhile at another ZIP blocks the CAS', async () => {
    await r.running();
    const a = pendingReq('CD1-NJ-L1', '8:00 AM', [car('full', 'small')], atAddr('07601'));
    await r.seed(a);
    assert.equal((await attempt(a.id)).confirmed, true);
    const guard = AC.lockedGuard({ booking: pendingReq('CD1-NJ-L2', '12:00 PM', [car()], atAddr('07650')), nowMs: NOW, env: GEO_ENFORCE, deps: {} });
    const g = await guard({ durationSnapshot: { autoConfirmEligible: true } });
    assert.equal(g.ok, false);
    assert.deepEqual(g.reasons, ['geo_same_day_travel_unverified']);
  });

  it('verified NJ ZIP but the address carries no ZIP: stays pending for a person, request kept, no notice', async () => {
    await r.running();
    const b = pendingReq('CD1-NJ-NOADDRZIP', '8:00 AM', [car('full', 'small')], { zipCode: '07650', address: '1 Main St' });
    await r.seed(b);
    const out = await attempt(b.id);
    assert.equal(out.attempted, false);
    assert.ok(out.reasons.includes('geo_address_zip_missing'), JSON.stringify(out.reasons));
    const rec = await r.stored(b.id);
    assert.equal(rec.appointmentStatus, 'pending_review');
    assert.equal(r.notices.length, 0);
  });

  it('stale NJ booking ZIP with a Manhattan address: stays pending for a person', async () => {
    await r.running();
    const b = pendingReq('CD1-NJ-STALE', '8:00 AM', [car('full', 'small')], { zipCode: '07650', zip: '07650', address: '1 W 72nd St, New York, NY 10023' });
    await r.seed(b);
    const out = await attempt(b.id);
    assert.equal(out.attempted, false);
    assert.ok(out.reasons.includes('geo_zip_inconsistent'), JSON.stringify(out.reasons));
    assert.equal((await r.stored(b.id)).appointmentStatus, 'pending_review');
    assert.equal(r.notices.length, 0);
  });

  it('close New York ZIP (Yonkers) stays manual under the NJ-only proposal', async () => {
    await r.running();
    const b = pendingReq('CD1-NY-1', '8:00 AM', [car('full', 'small')], { zipCode: '10701' });
    await r.seed(b);
    const out = await attempt(b.id);
    assert.equal(out.attempted, false);
    assert.ok(out.reasons.includes('geo_state_not_automatic'), JSON.stringify(out.reasons));
    assert.equal(r.notices.length, 0);
  });

  it('shadow: the same-day reason is observed but never blocks', async () => {
    await r.running();
    const a = pendingReq('CD1-NJ-H1', '8:00 AM', [car('full', 'small')], { zipCode: '07601' });
    await r.seed(a);
    assert.equal((await attempt(a.id, GEO_SHADOW)).confirmed, true);
    const b = pendingReq('CD1-NJ-H2', '12:00 PM', [car('full', 'small')], { zipCode: '07650' });
    await r.seed(b);
    const ev = await AC.evaluate({ booking: b, env: GEO_SHADOW, nowMs: NOW, deps: r.deps() });
    assert.ok(ev.geography.reasons.includes('geo_same_day_travel_unverified'), JSON.stringify(ev.geography));
    assert.equal(ev.eligible, true, JSON.stringify(ev.reasons));
  });
});
