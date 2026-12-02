'use strict';

/**
 * Operational Duration Enforcement V1 (CD1_DURATION_ENFORCEMENT).
 *
 * Unit: gate, configuration readiness, interval planning (sizes, add-ons,
 * multi-vehicle, buffers once, working hours, unknown / unsupported / ceramic,
 * legacy union, snapshot reuse and history).
 * Integration (in-memory index + CAS booking store + memory lock): admin
 * creation, overlap, concurrency, manual confirmation, cancellation, service
 * change revalidation, partial persistence failure, shadow non-mutation,
 * configuration failures, gate rollback.
 * Real PostgreSQL (disposable database only): cross-client concurrency.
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
const SlotIndex = require('../netlify/lib/slot-index');
const BookingRepo = require('../netlify/lib/booking-repository');
const BookingConfirm = require('../netlify/lib/booking-confirm');
const Isolation = require('../netlify/lib/test-isolation');
const { createAdminAppointment } = require('../netlify/lib/admin-booking-mutations');
const { createCasMemoryStore } = require('./helpers/cas-memory-store');

const DATE = '2099-06-16'; // Tuesday: 8:00, 10:00, 12:00, 2:00
const NOW = Date.parse('2099-06-01T15:00:00.000Z');
const AVAIL = { version: 1, businessTimezone: 'America/New_York', weekendMode: 'legacy', supervisedEffectiveDate: null, dateOverrides: {} };
const ENF = { CD1_REQUEST_CAPACITY_MODE: 'atomic', CD1_CONFIRMED_CAPACITY_ENFORCEMENT: 'true', CD1_DURATION_ENFORCEMENT: 'enforce', DATABASE_URL: 'postgres://ci/db' };
const SHADOW = { ...ENF, CD1_DURATION_ENFORCEMENT: 'shadow' };
const PROTECTED_ONLY = { CD1_REQUEST_CAPACITY_MODE: 'atomic', CD1_CONFIRMED_CAPACITY_ENFORCEMENT: 'true', DATABASE_URL: 'postgres://ci/db' };

function approvedDoc({ fullSmall = 150, prep = 15, travel = 30, start = '08:00', end = '17:00', version = 3, capacity = {} } = {}) {
  return {
    version: 1,
    approved: {
      approvalVersion: version,
      packages: { full: { small: fullSmall, suv2: 180 }, wash: { small: 60 } },
      addons: { pethair: { mode: 'flat', minutes: 30, parallel: false } },
      capacity: {
        simultaneousTeams: 1,
        teamsByWeekday: {},
        workdayStart: start,
        workdayEnd: end,
        prepCleanupMinutes: prep,
        travelBufferMinutes: travel,
        multiVehicle: 'sequential',
        parallelAddons: 'never',
        maxDailyJobs: null,
        maxDailyServiceMinutes: null,
        ...capacity,
      },
    },
  };
}

const car = (pkgId = 'full', tierKey = 'small', addons = []) => ({ cat: 'cars', pkgId, tierKey, addons });

function ctxOf(doc) {
  return { ok: true, doc, ...DE.assessConfiguration(doc) };
}

function plan(vehicles, time = '8:00 AM', doc = approvedDoc(), extra = {}) {
  return DE.planEnforcedOccupancy({ booking: { id: 'CD1-P', vehicles, ...extra }, date: DATE, startTime: time, config: AVAIL, ctx: ctxOf(doc), reason: 'test', nowIso: '2099-06-01T15:00:00.000Z' });
}

/* ------------------------------------------------------------------ gate */

describe('gate: off by default, enforce needs the atomic protection', () => {
  it('unset → off; shadow is always available; unknown values are off', () => {
    assert.equal(Gates.resolveRuntimeGates({}).durationEnforcement.effective, 'off');
    assert.equal(DE.durationMode({}), 'off');
    assert.equal(DE.durationMode({ CD1_DURATION_ENFORCEMENT: 'shadow' }), 'shadow');
    const odd = Gates.resolveRuntimeGates({ CD1_DURATION_ENFORCEMENT: 'yes' }).durationEnforcement;
    assert.equal(odd.effective, 'off');
    assert.deepEqual(odd.blockers, ['unrecognized_mode']);
  });

  it('enforce without atomic request capacity, confirmed capacity or Postgres falls back to shadow', () => {
    const g = Gates.resolveRuntimeGates({ CD1_DURATION_ENFORCEMENT: 'enforce' }).durationEnforcement;
    assert.equal(g.effective, 'shadow');
    assert.deepEqual(g.blockers, ['requires_atomic_request_capacity', 'requires_confirmed_capacity_enforcement', 'postgres_not_configured']);
    const noConfirm = Gates.resolveRuntimeGates({ ...ENF, CD1_CONFIRMED_CAPACITY_ENFORCEMENT: '' }).durationEnforcement;
    assert.equal(noConfirm.effective, 'shadow');
    assert.ok(noConfirm.blockers.includes('requires_confirmed_capacity_enforcement'));
    assert.equal(DE.durationMode(ENF), 'enforce');
  });

  it('configuration can never activate it (Service Duration Manager stays hard-off)', () => {
    const SD = require('../netlify/lib/service-durations');
    assert.equal(SD.isDurationEnforcementActive(), false);
    assert.equal(Gates.resolveRuntimeGates({}).adminActivationAvailable, false);
  });
});

/* -------------------------------------------------------- configuration */

describe('minimum owner-approved configuration', () => {
  it('nothing approved blocks enforcement', () => {
    assert.deepEqual(DE.assessConfiguration({ approved: null }).blockers, ['no_approved_service_durations']);
  });

  it('a complete capacity contract with at least one approved package is ready', () => {
    const a = DE.assessConfiguration(approvedDoc());
    assert.equal(a.ready, true, JSON.stringify(a.blockers));
  });

  it('every capacity value the interval needs is required; daily limits are refused (not enforced in V1)', () => {
    const doc = approvedDoc({ capacity: { workdayStart: null, prepCleanupMinutes: null, travelBufferMinutes: null, multiVehicle: null, parallelAddons: null, simultaneousTeams: null, maxDailyJobs: 4, maxDailyServiceMinutes: 600 } });
    doc.approved.packages = { full: {} };
    assert.deepEqual(DE.assessConfiguration(doc).blockers.sort(), [
      'max_daily_jobs_not_supported_in_v1', 'max_daily_service_minutes_not_supported_in_v1', 'multi_vehicle_policy_not_approved',
      // parallelAddons left undecided is not a blocker (Smart Auto-Confirmation V1): add-ons are counted in full.
      'no_approved_package_duration', 'prep_cleanup_buffer_not_approved',
      'teams_not_approved', 'travel_buffer_not_approved', 'working_hours_not_approved',
    ].sort());
  });

  it('an explicit 0 buffer is valid', () => {
    assert.equal(DE.assessConfiguration(approvedDoc({ prep: 0, travel: 0 })).ready, true);
  });
});

/* ------------------------------------------------------------- planning */

describe('approved interval → occupancy cells', () => {
  it('service + prep/cleanup + travel from the start; the cells it touches', () => {
    const p = plan([car()]);
    assert.equal(p.ok, true);
    const s = p.durationSnapshot;
    assert.equal(s.source, 'owner_approved');
    assert.equal(s.serviceMinutes, 150);
    assert.equal(s.occupiedMinutes, 195);
    assert.deepEqual(s.interval, { date: DATE, startTime: '8:00 AM', startMinutes: 480, completionMinutes: 645, occupiedEndMinutes: 675 });
    assert.deepEqual(p.cells, ['8:00 AM', '10:00 AM']);
    assert.deepEqual(p.appointmentSchedule, { multiDay: false, extendedAppointment: false, durationEnforced: true, days: [{ date: DATE, slots: ['8:00 AM', '10:00 AM'] }], message: null });
    assert.equal(s.approvalVersion, 3);
    assert.equal(s.autoConfirmEligible, true);
  });

  it('vehicle size and add-ons change the duration', () => {
    assert.equal(plan([car('full', 'suv2')]).durationSnapshot.serviceMinutes, 180);
    const withAddon = plan([car('full', 'small', [{ id: 'pethair', qty: 1 }])]);
    assert.equal(withAddon.durationSnapshot.serviceMinutes, 180);
    assert.deepEqual(withAddon.durationSnapshot.vehicles[0].lines.map((l) => [l.kind, l.id, l.minutes]), [['package', 'full', 150], ['addon', 'pethair', 30]]);
  });

  it('multi-vehicle: services in sequence, buffers counted ONCE per booking', () => {
    const p = plan([car('full', 'small'), car('wash', 'small')]);
    assert.equal(p.durationSnapshot.serviceMinutes, 210);
    assert.equal(p.durationSnapshot.occupiedMinutes, 210 + 15 + 30, 'not 210 + 2×(15+30)');
    assert.deepEqual(p.cells, ['8:00 AM', '10:00 AM', '12:00 PM']);
  });

  it('a job ending exactly on a grid start leaves that start free', () => {
    const p = plan([car()], '8:00 AM', approvedDoc({ fullSmall: 75, prep: 15, travel: 30 })); // ends 10:00
    assert.deepEqual(p.cells, ['8:00 AM']);
  });

  it('working hours: completion must fit the approved workday; travel may run past it', () => {
    assert.equal(plan([car()], '2:00 PM').ok, true); // 2:00 + 165 = 4:45 PM ≤ 5:00 PM
    const late = plan([car()], '2:00 PM', approvedDoc({ end: '16:00' }));
    assert.equal(late.ok, false);
    assert.equal(late.error, 'outside_working_hours');
    assert.equal(late.statusCode, 409);
    const early = plan([car()], '8:00 AM', approvedDoc({ start: '09:00' }));
    assert.equal(early.error, 'outside_working_hours');
  });

  it('unknown or unapproved car duration occupies until the end of the day (never a false opening)', () => {
    const p = plan([car('interior', 'small')], '10:00 AM');
    assert.equal(p.durationSnapshot.source, 'unknown_until_day_end');
    assert.equal(p.durationSnapshot.manualReview, 'duration_not_approved');
    assert.deepEqual(p.cells, ['10:00 AM', '12:00 PM', '2:00 PM', '4:00 PM']);
    assert.equal(p.durationSnapshot.autoConfirmEligible, false);
  });

  it('unsupported categories and commercial vehicles are manual and conservative', () => {
    const boat = plan([{ cat: 'boats', pkgId: 'wash', tierKey: 'b20' }], '12:00 PM');
    assert.equal(boat.durationSnapshot.manualReview, 'unsupported_category');
    assert.deepEqual(boat.cells, ['12:00 PM', '2:00 PM', '4:00 PM']);
    const fleet = plan([{ cat: 'fleet', pkgId: 'wash', tierKey: 'cv_box' }], '8:00 AM');
    assert.equal(fleet.durationSnapshot.manualReview, 'commercial_vehicle');
    assert.equal(fleet.cells.length, 5, 'every inventory start from 8:00, including the optional 4:00 PM');
  });

  it('ceramic keeps the existing ceramic policy and cells (manual review, not enforced)', () => {
    const p = plan([car('ceramic_1yr', 'small')], '8:00 AM');
    assert.equal(p.ok, true);
    assert.equal(p.enforced, false);
    assert.equal(p.durationSnapshot.source, 'existing_ceramic_policy');
    assert.equal(p.durationSnapshot.manualReview, 'ceramic_coating');
    assert.deepEqual(p.cells, p.legacyCells);
    assert.equal(p.durationSnapshot.autoConfirmEligible, false);
  });

  it('never less protection than today: enforced cells include the legacy cells', () => {
    const p = plan([car()], '8:00 AM', approvedDoc(), { appointmentDurationMinutes: 300 });
    assert.deepEqual(p.legacyCells, ['8:00 AM', '10:00 AM', '12:00 PM']);
    assert.deepEqual(p.cells, ['8:00 AM', '10:00 AM', '12:00 PM']);
  });

  it('no vehicles at all is treated as unknown (until the end of the day)', () => {
    const p = DE.planEnforcedOccupancy({ booking: { id: 'X' }, date: DATE, startTime: '12:00 PM', config: AVAIL, ctx: ctxOf(approvedDoc()), reason: 'test' });
    assert.equal(p.durationSnapshot.source, 'unknown_until_day_end');
    assert.deepEqual(p.cells, ['12:00 PM', '2:00 PM', '4:00 PM']);
  });

  it('cells come from the full slot inventory: a window opened later inside the interval is already held', () => {
    const twoWindows = { ...AVAIL, dateOverrides: { [DATE]: { enabled: true, capacity: 1, arrivalWindows: ['8:00 AM', '2:00 PM'] } } };
    const p = DE.planEnforcedOccupancy({ booking: { id: 'X', vehicles: [car()] }, date: DATE, startTime: '8:00 AM', config: twoWindows, ctx: ctxOf(approvedDoc({ fullSmall: 240 })), reason: 't' });
    assert.deepEqual(p.cells, ['8:00 AM', '10:00 AM', '12:00 PM'], 'job until 12:45 holds 10:00 and 12:00 although they are not offered today');
    const late = plan([car()], '2:00 PM');
    assert.deepEqual(late.cells, ['2:00 PM', '4:00 PM'], 'team busy until 5:15 PM also holds the optional 4:00 PM start');
  });

  it('a closed date or an offered-nowhere start is refused', () => {
    const closed = DE.planEnforcedOccupancy({ booking: { vehicles: [car()] }, date: DATE, startTime: '8:00 AM', config: { ...AVAIL, dateOverrides: { [DATE]: { enabled: false } } }, ctx: ctxOf(approvedDoc()), reason: 't' });
    assert.equal(closed.ok, false);
    assert.equal(plan([car()], '9:00 AM').ok, false);
  });
});

describe('versioned snapshots: configuration changes never silently shorten a reservation', () => {
  const first = () => plan([car()]).durationSnapshot;

  it('an unchanged service keeps its snapshot when the approval gets shorter', () => {
    const p = plan([car()], '8:00 AM', approvedDoc({ fullSmall: 60, version: 4 }), { durationSnapshot: first() });
    assert.equal(p.durationSnapshot.occupiedMinutes, 195);
    assert.equal(p.durationSnapshot.keptPreviousSnapshot, true);
    assert.equal(p.durationSnapshot.approvalVersion, 3);
    assert.equal(p.durationSnapshot.autoConfirmEligible, false, 'a kept snapshot is not a current approval');
    assert.deepEqual(p.cells, ['8:00 AM', '10:00 AM']);
  });

  it('an unchanged service takes a longer new approval', () => {
    const p = plan([car()], '8:00 AM', approvedDoc({ fullSmall: 200, version: 5 }), { durationSnapshot: first() });
    assert.equal(p.durationSnapshot.occupiedMinutes, 245);
    assert.equal(p.durationSnapshot.approvalVersion, 5);
    assert.deepEqual(p.cells, ['8:00 AM', '10:00 AM', '12:00 PM']);
  });

  it('a snapshot survives the approval becoming incomplete', () => {
    const doc = approvedDoc({ version: 6 });
    doc.approved.packages.full = {};
    const p = plan([car()], '8:00 AM', doc, { durationSnapshot: first() });
    assert.equal(p.durationSnapshot.source, 'owner_approved');
    assert.equal(p.durationSnapshot.occupiedMinutes, 195);
  });

  it('a service change re-resolves and records the replaced snapshot in history', () => {
    const p = DE.planEnforcedOccupancy({ booking: { id: 'CD1-P', vehicles: [car('full', 'small', [{ id: 'pethair' }])], durationSnapshot: first() }, date: DATE, startTime: '8:00 AM', config: AVAIL, ctx: ctxOf(approvedDoc({ fullSmall: 60, version: 4 })), reason: 'service_change' });
    assert.equal(p.durationSnapshot.serviceMinutes, 90);
    assert.equal(p.durationSnapshot.history.length, 1);
    assert.equal(p.durationSnapshot.history[0].replacedFor, 'service_change');
    assert.equal(p.durationSnapshot.history[0].occupiedMinutes, 195);
  });

  it('a move records the previous date and start', () => {
    const p = DE.planEnforcedOccupancy({ booking: { id: 'X', vehicles: [car()], durationSnapshot: first() }, date: DATE, startTime: '12:00 PM', config: AVAIL, ctx: ctxOf(approvedDoc()), reason: 'reschedule' });
    assert.equal(p.durationSnapshot.history.length, 1);
    assert.equal(p.durationSnapshot.history[0].startTime, '8:00 AM');
    assert.equal(p.durationSnapshot.history[0].replacedFor, 'reschedule');
  });

  it('the snapshot alone can plan a move after a gate rollback', () => {
    const p = DE.planFromSnapshotOnly({ booking: { id: 'X', vehicles: [car()], durationSnapshot: first() }, date: DATE, startTime: '10:00 AM', config: AVAIL, reason: 'reschedule' });
    assert.deepEqual(p.cells, ['10:00 AM', '12:00 PM']);
    const changed = DE.planFromSnapshotOnly({ booking: { id: 'X', vehicles: [car('wash')], durationSnapshot: first() }, date: DATE, startTime: '10:00 AM', config: AVAIL, reason: 'reschedule' });
    assert.deepEqual(changed.cells, ['10:00 AM', '12:00 PM'], 'a service changed while the gate was off still keeps the snapshot as a floor');
    assert.equal(changed.durationSnapshot.occupiedMinutes, 195);
  });

  it('confirmation and moves keep the snapshot floor even when the service changed; only a service change re-resolves', () => {
    const shorter = [car('wash', 'small')];
    const confirm = DE.planEnforcedOccupancy({ booking: { id: 'X', vehicles: shorter, durationSnapshot: first() }, date: DATE, startTime: '8:00 AM', config: AVAIL, ctx: ctxOf(approvedDoc()), reason: 'confirm' });
    assert.equal(confirm.durationSnapshot.occupiedMinutes, 195);
    const change = DE.planEnforcedOccupancy({ booking: { id: 'X', vehicles: shorter, durationSnapshot: first() }, date: DATE, startTime: '8:00 AM', config: AVAIL, ctx: ctxOf(approvedDoc()), reason: 'service_change' });
    assert.equal(change.durationSnapshot.occupiedMinutes, 105);
    assert.equal(change.durationSnapshot.history.at(-1).replacedFor, 'service_change');
  });

  it('a raw record and its normalized aggregate have the same service fingerprint', () => {
    const { normalizeAggregate } = require('../netlify/lib/booking-aggregate');
    const raw = { id: 'CD1-F', preferredDate: DATE, preferredTime: '8:00 AM', vehicles: [car('full', 'small', [{ id: 'pethair', price: 40, qty: 1 }])] };
    const norm = normalizeAggregate(raw, { allowDraft: true }).aggregate;
    assert.equal(DE.inputsFingerprint(raw), DE.inputsFingerprint(norm));
    assert.equal(DE.serviceChangeNeedsRevalidation(raw, norm), false);
    assert.equal(DE.serviceChangeNeedsRevalidation(raw, { ...norm, vehicles: [car('wash')], service: { ...norm.service, vehicles: [car('wash')] } }), true);
  });
});

describe('engine occupancy reads the snapshot exactly (buffers never added twice)', () => {
  it('a duration_snapshot occupant spans exactly [start, occupiedEnd)', async () => {
    const store = memoryStore();
    const snap = plan([car()]).durationSnapshot;
    await store.setJSON(SlotIndex.slotIndexKey({ slotDate: DATE, slotTime: '8:00 AM', state: 'booked', expiresAtMs: 0, bookingId: 'CD1-S' }), 1);
    await store.setJSON(SlotIndex.slotIndexKey({ slotDate: DATE, slotTime: '10:00 AM', state: 'booked', expiresAtMs: 0, bookingId: 'CD1-S' }), 1);
    CE.setCapacityBookingReaderOverride(async () => new Map([['CD1-S', { id: 'CD1-S', preferredDate: DATE, preferredTime: '8:00 AM', appointmentStatus: 'confirmed', appointmentDurationMinutes: 150, durationSnapshot: snap }]]));
    try {
      const occ = await CE.readDayOccupancy(DATE, { store, availabilityConfig: AVAIL, capacity: approvedDoc().approved.capacity, nowMs: NOW });
      assert.equal(occ.ok, true);
      const o = occ.occupants[0];
      assert.equal(o.source, 'duration_snapshot');
      assert.equal(o.startMinutes, 480);
      assert.equal(o.endMinutes, 675, 'not 150 + 15 + 30 added again on top of the snapshot');
      assert.equal(DE.dayAutoConfirmEligibility(occ).eligible, true);
    } finally {
      CE.setCapacityBookingReaderOverride(null);
    }
  });

  it('a day with legacy occupancy stays ineligible for automatic confirmation', () => {
    const occ = { ok: true, occupants: [{ commitment: 'confirmed', source: 'recorded_duration' }, { commitment: 'confirmed', source: 'duration_snapshot', durationSource: 'owner_approved' }] };
    assert.deepEqual(DE.dayAutoConfirmEligibility(occ), { eligible: false, reason: 'unresolved_legacy_occupancy', unresolved: 1 });
    assert.equal(DE.dayAutoConfirmEligibility({ ok: false }).eligible, false);
    assert.equal(DE.dayAutoConfirmEligibility({ ok: true, occupants: [{ commitment: 'requested', source: 'request' }] }).eligible, true);
  });
});

describe('single team: date capacity above 1 never lets intervals overlap', () => {
  it('capacityConfig clamps every date override to 1 and keeps windows and closures', () => {
    const cfg = { ...AVAIL, dateOverrides: { [DATE]: { enabled: true, capacity: 3, arrivalWindows: ['8:00 AM'] }, '2099-06-17': { enabled: false, capacity: 1 } } };
    const out = DE.capacityConfig(cfg);
    assert.equal(out.dateOverrides[DATE].capacity, 1);
    assert.deepEqual(out.dateOverrides[DATE].arrivalWindows, ['8:00 AM']);
    assert.equal(out.dateOverrides['2099-06-17'].enabled, false);
    assert.equal(cfg.dateOverrides[DATE].capacity, 3, 'input not mutated');
  });
});

/* ----------------------------------------------------------- integration */

function memoryStore() {
  const data = new Map();
  return {
    data,
    failWrites: false,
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
      if (this.failWrites) throw new Error('index_write_failed');
      if (opts.onlyIfNew && data.has(key)) return { modified: false };
      data.set(key, JSON.stringify(value));
      return { modified: true };
    },
    async set(key, value, opts = {}) {
      if (opts.onlyIfNew && data.has(key)) return { modified: false };
      data.set(key, typeof value === 'string' ? value : JSON.stringify(value));
      return { modified: true };
    },
    async delete(key) { data.delete(key); },
  };
}

const cellsOf = (store, id) => [...store.data.keys()].map(SlotIndex.parseSlotIndexKey)
  .filter((e) => e && String(e.bookingId) === id && e.state === 'booked')
  .map((e) => e.slotTime)
  .sort((a, b) => toMin(a) - toMin(b));
function toMin(t) { const m = /^(\d+):(\d+) (AM|PM)$/.exec(t); let h = Number(m[1]) % 12; if (m[3] === 'PM') h += 12; return h * 60 + Number(m[2]); }

async function withEnv(vars, fn) {
  const saved = {};
  for (const k of Object.keys({ ...ENF, ...vars })) { saved[k] = process.env[k]; }
  for (const k of Object.keys(saved)) delete process.env[k];
  Object.assign(process.env, vars);
  try { return await fn(); } finally {
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  }
}

const adminBody = (time = '8:00 AM', vehicles = [car('full', 'small')], extra = {}) => ({ firstName: 'Duration', phone: '2015550100', zipCode: '07601', vehicles, preferredDate: DATE, preferredTime: time, ...extra });

describe('integration: every capacity writer uses the approved interval', () => {
  let index;
  let bookings;
  let config;
  let doc;
  let docReads;
  const deps = () => ({ loadAvailability: async () => ({ ok: true, config }) });
  const create = (body, env = ENF) => createAdminAppointment(bookings, body, { env, capacityDeps: deps() });
  const stored = (id) => bookings.get(id, { type: 'json' });
  const seed = (b) => bookings._data.set(b.id, { value: JSON.stringify(b), etag: `seed-${b.id}` });
  const pendingLegacy = (id, time = '8:00 AM', extra = {}) => ({
    id, preferredDate: DATE, preferredTime: time, isDraft: false, kind: 'booking', vehicles: [car()],
    appointmentStatus: 'pending_review', jobStatus: 'pending_review', status: 'Pending Review', bookingVersion: 1, ...extra,
  });
  const confirmedLegacy = (id, time, extra = {}) => pendingLegacy(id, time, { appointmentStatus: 'confirmed', jobStatus: 'confirmed', status: 'Confirmed', ...extra });

  beforeEach(() => {
    index = memoryStore();
    bookings = createCasMemoryStore({});
    config = AVAIL;
    doc = approvedDoc();
    docReads = 0;
    SlotIndex.setSlotIndexStoreOverride(index);
    BookingRepo.setBookingStoreOverride(bookings);
    CC.setCheckoutStrongStoreFactory(async () => index);
    const lock = CE.createMemoryLock();
    CC.setCheckoutLockFactory(() => lock);
    CC.setAvailabilityLoaderOverride(async () => ({ ok: true, config }));
    require('../netlify/lib/ops-config').setAvailabilityStoreOverride(createCasMemoryStore({}));
    DE.setDurationDocumentLoader(async () => { docReads += 1; return doc ? { ok: true, doc } : { ok: false, error: 'service_durations_unavailable' }; });
  });
  afterEach(() => {
    SlotIndex.setSlotIndexStoreOverride(null);
    BookingRepo.setBookingStoreOverride(null);
    CC.setCheckoutStrongStoreFactory(null);
    CC.setCheckoutLockFactory(null);
    CC.setAvailabilityLoaderOverride(null);
    DE.setDurationDocumentLoader(null);
  });

  it('admin creation reserves every cell of the interval and stores the snapshot with the record', async () => {
    const r = await create(adminBody('8:00 AM'));
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.deepEqual(cellsOf(index, r.bookingId), ['8:00 AM', '10:00 AM']);
    const rec = await stored(r.bookingId);
    assert.equal(rec.appointmentSchedule.durationEnforced, true);
    assert.deepEqual(rec.appointmentSchedule.days, [{ date: DATE, slots: ['8:00 AM', '10:00 AM'] }]);
    assert.equal(rec.durationSnapshot.occupiedMinutes, 195);
    assert.equal(rec.durationSnapshot.computedFor, 'admin_create');
  });

  it('overlapping appointments are refused; the next free interval is accepted', async () => {
    const a = await create(adminBody('8:00 AM'));
    assert.equal(a.ok, true);
    const overlap = await create(adminBody('10:00 AM'));
    assert.equal(overlap.ok, false);
    assert.equal(overlap.statusCode, 409);
    const next = await create(adminBody('12:00 PM'));
    assert.equal(next.ok, true, JSON.stringify(next));
    assert.deepEqual(cellsOf(index, next.bookingId), ['12:00 PM', '2:00 PM']);
  });

  it('a later start whose interval would reach an existing job is refused (earlier overlap)', async () => {
    seed(confirmedLegacy('CD1-LATE', '12:00 PM'));
    await SlotIndex.reserveBookedSpan(confirmedLegacy('CD1-LATE', '12:00 PM'), NOW, { config });
    const r = await create(adminBody('10:00 AM')); // 10:00 + 195 → reaches the 12:00 job
    assert.equal(r.statusCode, 409);
  });

  it('a date capacity of 2 is single-team under enforcement', async () => {
    config = { ...AVAIL, dateOverrides: { [DATE]: { enabled: true, capacity: 2, arrivalWindows: ['8:00 AM', '10:00 AM', '12:00 PM', '2:00 PM'] } } };
    assert.equal((await create(adminBody('8:00 AM'))).ok, true);
    assert.equal((await create(adminBody('10:00 AM'))).statusCode, 409);
    assert.equal((await create(adminBody('10:00 AM'), PROTECTED_ONLY)).ok, true, 'without duration enforcement the date capacity still applies');
  });

  it('concurrent admin creations with overlapping intervals → exactly one', async () => {
    const rs = await Promise.all(['8:00 AM', '10:00 AM', '8:00 AM', '10:00 AM'].map((t) => create(adminBody(t))));
    assert.equal(rs.filter((r) => r.ok).length, 1, JSON.stringify(rs.map((r) => r.error || 'ok')));
  });

  it('outside working hours is refused before anything is written', async () => {
    doc = approvedDoc({ end: '16:00' });
    DE.resetDurationContextCache();
    const r = await create(adminBody('2:00 PM'));
    assert.equal(r.ok, false);
    assert.equal(r.error, 'outside_working_hours');
    assert.equal(index.data.size, 0);
    assert.equal(bookings._data.size, 0);
  });

  it('configuration read failure under enforcement fails closed (503), nothing written', async () => {
    doc = null;
    DE.resetDurationContextCache();
    const r = await create(adminBody('8:00 AM'));
    assert.equal(r.statusCode, 503);
    assert.equal(index.data.size, 0);
    assert.equal(bookings._data.size, 0);
  });

  it('an unapproved configuration keeps the existing behavior (one cell, no snapshot)', async () => {
    doc = { approved: null };
    DE.resetDurationContextCache();
    const r = await create(adminBody('8:00 AM'));
    assert.equal(r.ok, true);
    assert.deepEqual(cellsOf(index, r.bookingId), ['8:00 AM']);
    assert.equal((await stored(r.bookingId)).durationSnapshot, undefined);
  });

  it('manual confirmation of a legacy pending booking reserves its full interval and stores the snapshot', async () => {
    seed(pendingLegacy('CD1-C1'));
    await SlotIndex.reserveBookedSpan(pendingLegacy('CD1-C1'), NOW, { config });
    assert.deepEqual(cellsOf(index, 'CD1-C1'), ['8:00 AM']);
    const r = await BookingConfirm.confirmBookingTransition({ bookingId: 'CD1-C1', env: ENF });
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.deepEqual(cellsOf(index, 'CD1-C1'), ['8:00 AM', '10:00 AM']);
    const rec = await stored('CD1-C1');
    assert.equal(rec.appointmentStatus, 'confirmed');
    assert.equal(rec.durationSnapshot.computedFor, 'confirm');
    assert.equal(rec.appointmentSchedule.durationEnforced, true);
  });

  it('a confirmation whose interval overlaps another booking stays pending; its keys are restored', async () => {
    seed(pendingLegacy('CD1-C2'));
    await SlotIndex.reserveBookedSpan(pendingLegacy('CD1-C2'), NOW, { config });
    seed(confirmedLegacy('CD1-BLOCK', '10:00 AM'));
    await SlotIndex.reserveBookedSpan(confirmedLegacy('CD1-BLOCK', '10:00 AM'), NOW, { config });
    const r = await BookingConfirm.confirmBookingTransition({ bookingId: 'CD1-C2', env: ENF });
    assert.equal(r.ok, false);
    assert.equal(r.error, 'capacity_conflict');
    assert.equal((await stored('CD1-C2')).appointmentStatus, 'pending_review');
    assert.equal((await stored('CD1-C2')).durationSnapshot, undefined);
    assert.deepEqual(cellsOf(index, 'CD1-C2'), ['8:00 AM']);
  });

  it('confirmation outside the approved workday is refused as a capacity answer (409)', async () => {
    doc = approvedDoc({ end: '16:00' });
    DE.resetDurationContextCache();
    seed(pendingLegacy('CD1-C3', '2:00 PM'));
    const r = await BookingConfirm.confirmBookingTransition({ bookingId: 'CD1-C3', env: ENF });
    assert.equal(r.ok, false);
    assert.equal(r.statusCode, 409);
    assert.equal(r.error, 'capacity_outside_working_hours');
  });

  it('cancellation releases every cell of the interval', async () => {
    const r = await create(adminBody('8:00 AM'));
    const rec = await BookingRepo.getBookingRecord(r.bookingId);
    const c = await BookingRepo.commitBooking({ bookingId: r.bookingId, expectedBookingVersion: rec.booking.bookingVersion, nextAggregate: { ...rec.booking, appointmentStatus: 'cancelled', status: 'Cancelled', jobStatus: 'cancelled' } });
    assert.equal(c.ok, true);
    assert.deepEqual(cellsOf(index, r.bookingId), []);
  });

  it('service change: re-resolved and reserved before the record is replaced', async () => {
    const r = await create(adminBody('8:00 AM'));
    const rec = await BookingRepo.getBookingRecord(r.bookingId);
    const vehicles = [car('full', 'small', [{ id: 'pethair' }]), car('wash', 'small')]; // 240 + 45 → 8, 10, 12
    const next = { ...rec.booking, vehicles, service: { ...rec.booking.service, vehicles } };
    const c = await withEnv(ENF, () => BookingRepo.commitBooking({ bookingId: r.bookingId, expectedBookingVersion: rec.booking.bookingVersion, nextAggregate: next }));
    assert.equal(c.ok, true, JSON.stringify(c));
    assert.deepEqual(cellsOf(index, r.bookingId), ['8:00 AM', '10:00 AM', '12:00 PM']);
    const after = await stored(r.bookingId);
    assert.equal(after.durationSnapshot.serviceMinutes, 240);
    assert.equal(after.durationSnapshot.history.at(-1).replacedFor, 'service_change');
  });

  it('service change that no longer fits keeps the old record and reservation (409)', async () => {
    const r = await create(adminBody('8:00 AM'));
    const blocker = await create(adminBody('12:00 PM'));
    assert.equal(blocker.ok, true);
    const rec = await BookingRepo.getBookingRecord(r.bookingId);
    const vehicles = [car('full', 'small'), car('wash', 'small')];
    const c = await withEnv(ENF, () => BookingRepo.commitBooking({ bookingId: r.bookingId, expectedBookingVersion: rec.booking.bookingVersion, nextAggregate: { ...rec.booking, vehicles, service: { ...rec.booking.service, vehicles } } }));
    assert.equal(c.ok, false);
    assert.equal(c.statusCode, 409);
    assert.equal(c.error, 'capacity_conflict');
    assert.deepEqual(cellsOf(index, r.bookingId), ['8:00 AM', '10:00 AM']);
    assert.equal((await stored(r.bookingId)).bookingVersion, rec.booking.bookingVersion, 'record untouched');
  });

  it('partial persistence failure: the record write loses its CAS → the new keys are compensated', async () => {
    const r = await create(adminBody('8:00 AM'));
    const rec = await BookingRepo.getBookingRecord(r.bookingId);
    const vehicles = [car('full', 'small'), car('wash', 'small')];
    // Another writer bumps the version between the read and this commit.
    const raced = { ...JSON.parse(bookings._data.get(r.bookingId).value), bookingVersion: rec.booking.bookingVersion + 1 };
    bookings._data.set(r.bookingId, { value: JSON.stringify(raced), etag: 'raced' });
    const c = await withEnv(ENF, () => BookingRepo.commitBooking({ bookingId: r.bookingId, expectedBookingVersion: rec.booking.bookingVersion + 1, nextAggregate: { ...rec.booking, bookingVersion: rec.booking.bookingVersion + 1, vehicles, service: { ...rec.booking.service, vehicles } }, storeOverride: casFailingStore(bookings) }));
    assert.equal(c.ok, false);
    assert.equal(c.error, 'version_conflict');
    assert.deepEqual(cellsOf(index, r.bookingId), ['8:00 AM', '10:00 AM'], 'the 12:00 key reserved for the change was released');
  });

  it('a service change on a started job never re-plans capacity', async () => {
    const r = await create(adminBody('8:00 AM'));
    const rec = await BookingRepo.getBookingRecord(r.bookingId);
    const vehicles = [car('full', 'small'), car('wash', 'small')];
    const started = { ...rec.booking, jobStatus: 'in_progress' };
    assert.equal(DE.serviceChangeNeedsRevalidation(started, { ...started, vehicles, service: { ...started.service, vehicles } }), false);
  });

  it('shadow mode never mutates: same keys and record as off, no snapshot', async () => {
    const off = await create(adminBody('8:00 AM'), PROTECTED_ONLY);
    const offRec = await stored(off.bookingId);
    const logs = [];
    const orig = console.log;
    console.log = (...a) => { logs.push(a); };
    let sh;
    try { sh = await create(adminBody('12:00 PM'), SHADOW); } finally { console.log = orig; }
    assert.equal(sh.ok, true);
    assert.deepEqual(cellsOf(index, off.bookingId), ['8:00 AM']);
    assert.deepEqual(cellsOf(index, sh.bookingId), ['12:00 PM']);
    const shRec = await stored(sh.bookingId);
    assert.equal(shRec.durationSnapshot, undefined);
    assert.equal(shRec.appointmentSchedule ?? null, offRec.appointmentSchedule ?? null);
    const line = logs.find((a) => a[0] === '[duration-enforcement] shadow');
    assert.ok(line, 'shadow comparison logged');
    assert.equal(line[1].label, 'admin_create');
    assert.equal(line[1].enforcedCells, 2);
    assert.equal(line[1].extraCells, 1);
    assert.doesNotMatch(JSON.stringify(line[1]), /2015550100|Duration|07601/, 'no PII');
  });

  it('gates off: the duration configuration is never read and nothing changes', async () => {
    const r = await create(adminBody('8:00 AM'), {});
    assert.equal(r.ok, true);
    assert.equal(docReads, 0);
    assert.equal(index.data.size, 0, 'legacy admin creation writes no index keys');
    assert.equal((await stored(r.bookingId)).durationSnapshot, undefined);
  });

  it('rollback: turning the gate off keeps every enforced reservation, including a re-sync', async () => {
    const r = await create(adminBody('8:00 AM'));
    const rec = await BookingRepo.getBookingRecord(r.bookingId);
    const c = await withEnv({}, () => BookingRepo.commitBooking({ bookingId: r.bookingId, expectedBookingVersion: rec.booking.bookingVersion, nextAggregate: { ...rec.booking, adminNotes: 'gate off now' } }));
    assert.equal(c.ok, true);
    assert.deepEqual(cellsOf(index, r.bookingId), ['8:00 AM', '10:00 AM'], 'syncSlotIndex honors the explicit span');
    const legacy = await create(adminBody('10:00 AM'), PROTECTED_ONLY);
    assert.equal(legacy.statusCode, 409, 'a legacy booking still respects the enforced cells');
    const resolved = await DE.resolvePlan({ booking: (await BookingRepo.getBookingRecord(r.bookingId)).raw, date: DATE, startTime: '12:00 PM', config: AVAIL, reason: 'reschedule', env: {}, preserveSnapshot: true });
    assert.equal(resolved.preserved, true);
    assert.deepEqual(resolved.plan.cells, ['12:00 PM', '2:00 PM'], 'a move after rollback keeps the snapshot duration');
  });
});

/** CAS store wrapper whose conditional writes always lose (another writer won). */
function casFailingStore(inner) {
  return {
    ...inner,
    get: inner.get.bind(inner),
    getWithMetadata: inner.getWithMetadata ? inner.getWithMetadata.bind(inner) : undefined,
    list: inner.list ? inner.list.bind(inner) : undefined,
    async setJSON() { return { modified: false }; },
  };
}

/* ---------------------------------------------------- public availability */

describe('public availability under enforcement', () => {
  const ctx = ctxOf(approvedDoc());
  it('a start fits only when every enforced cell is free', () => {
    const occ = { [`${DATE}|10:00 AM`]: 1 };
    assert.equal(DE.enforcedStartFits({ vehicles: [car()], date: DATE, slot: '8:00 AM', occupancy: occ, config: AVAIL, ctx }).ok, false);
    assert.equal(DE.enforcedStartFits({ vehicles: [car()], date: DATE, slot: '12:00 PM', occupancy: occ, config: AVAIL, ctx }).ok, true);
  });

  it('a missing cart is planned until the end of the day', () => {
    const occ = { [`${DATE}|2:00 PM`]: 1 };
    assert.equal(DE.enforcedStartFits({ vehicles: null, date: DATE, slot: '8:00 AM', occupancy: occ, config: AVAIL, ctx }).ok, false);
    assert.equal(DE.enforcedStartFits({ vehicles: [car()], date: DATE, slot: '8:00 AM', occupancy: occ, config: AVAIL, ctx }).ok, true);
  });

  it('services parameter: bounded, sanitized, anything unreadable is null', () => {
    assert.deepEqual(DE.parseServicesParam(JSON.stringify([{ cat: 'cars', pkgId: 'full', tierKey: 'small', addons: [{ id: 'pethair', qty: 99 }, 'odor'] }])), [{ cat: 'cars', pkgId: 'full', tierKey: 'small', addons: [{ id: 'pethair', qty: 20 }, { id: 'odor', qty: 1 }] }]);
    assert.equal(DE.parseServicesParam('not json'), null);
    assert.equal(DE.parseServicesParam(JSON.stringify(new Array(7).fill({ cat: 'cars' }))), null);
    assert.equal(DE.parseServicesParam('x'.repeat(5000)), null);
    assert.equal(DE.parseServicesParam(JSON.stringify([{ cat: '<script>', pkgId: 'a"b' }]))[0].cat, 'script');
  });
});

/* ------------------------------------------------------- real PostgreSQL */

const PG_URL = process.env.DATABASE_URL;
const PG_OK = Isolation.disposableDatabase(PG_URL).ok && !Isolation.disposableDatabase(PG_URL).stub;

describe('real PostgreSQL: approved intervals under the cross-client day lock', { skip: !PG_OK && 'no verified disposable PostgreSQL configured' }, () => {
  const { PrismaClient } = require('@prisma/client');
  const { PrismaPg } = require('@prisma/adapter-pg');
  const clients = [];
  const client = () => {
    const c = new PrismaClient({ adapter: new PrismaPg({ connectionString: PG_URL }) });
    clients.push(c);
    return c;
  };
  let index;
  let bookings;
  beforeEach(() => {
    index = memoryStore();
    bookings = createCasMemoryStore({});
    SlotIndex.setSlotIndexStoreOverride(index);
    BookingRepo.setBookingStoreOverride(bookings);
    CC.setCheckoutStrongStoreFactory(async () => index);
    // Every call gets its own Prisma client: independent connections, like separate function instances.
    CC.setCheckoutLockFactory(() => CE.createPostgresLock({ prisma: client() }));
    CC.setAvailabilityLoaderOverride(async () => ({ ok: true, config: AVAIL }));
    DE.setDurationDocumentLoader(async () => ({ ok: true, doc: approvedDoc() }));
  });
  afterEach(async () => {
    SlotIndex.setSlotIndexStoreOverride(null);
    BookingRepo.setBookingStoreOverride(null);
    CC.setCheckoutStrongStoreFactory(null);
    CC.setCheckoutLockFactory(null);
    CC.setAvailabilityLoaderOverride(null);
    DE.setDurationDocumentLoader(null);
    while (clients.length) await clients.pop().$disconnect().catch(() => null);
  });

  it('8 concurrent admin creations at overlapping starts → exactly one interval', async () => {
    const times = ['8:00 AM', '10:00 AM', '8:00 AM', '10:00 AM', '8:00 AM', '10:00 AM', '8:00 AM', '10:00 AM'];
    const rs = await Promise.all(times.map((t) => createAdminAppointment(bookings, adminBody(t), { env: ENF })));
    assert.equal(rs.filter((r) => r.ok).length, 1, JSON.stringify(rs.map((r) => r.error || 'ok')));
    const holders = new Set([...index.data.keys()].map(SlotIndex.parseSlotIndexKey).filter(Boolean).map((e) => e.bookingId));
    assert.equal(holders.size, 1, 'no orphan keys from the losers');
  });

  it('confirmation vs admin creation on overlapping intervals → never two', async () => {
    const pending = { id: 'CD1-PGDE', preferredDate: DATE, preferredTime: '8:00 AM', isDraft: false, kind: 'booking', vehicles: [car()], appointmentStatus: 'pending_review', jobStatus: 'pending_review', status: 'Pending Review', bookingVersion: 1 };
    bookings._data.set(pending.id, { value: JSON.stringify(pending), etag: 'seed' });
    await SlotIndex.reserveBookedSpan(pending, NOW, { config: AVAIL });
    const [conf, adm] = await Promise.all([
      BookingConfirm.confirmBookingTransition({ bookingId: pending.id, env: ENF }),
      createAdminAppointment(bookings, adminBody('10:00 AM'), { env: ENF }),
    ]);
    assert.equal([conf.ok, adm.ok].filter(Boolean).length, 1, JSON.stringify([conf.error, adm.error]));
    const at10 = [...index.data.keys()].map(SlotIndex.parseSlotIndexKey).filter((e) => e && e.slotTime === '10:00 AM' && e.state === 'booked');
    assert.equal(at10.length, 1);
  });

  it('service change racing an admin creation for the same cell → exactly one holds it', async () => {
    const a = await createAdminAppointment(bookings, adminBody('8:00 AM'), { env: ENF });
    assert.equal(a.ok, true);
    const rec = await BookingRepo.getBookingRecord(a.bookingId);
    const vehicles = [car('full', 'small'), car('wash', 'small')];
    const [chg, adm] = await withEnv(ENF, () => Promise.all([
      BookingRepo.commitBooking({ bookingId: a.bookingId, expectedBookingVersion: rec.booking.bookingVersion, nextAggregate: { ...rec.booking, vehicles, service: { ...rec.booking.service, vehicles } } }),
      createAdminAppointment(bookings, adminBody('12:00 PM'), { env: ENF }),
    ]));
    assert.equal([chg.ok, adm.ok].filter(Boolean).length, 1, JSON.stringify([chg.error, adm.error]));
    const at12 = [...index.data.keys()].map(SlotIndex.parseSlotIndexKey).filter((e) => e && e.slotTime === '12:00 PM' && e.state === 'booked');
    assert.equal(at12.length, 1);
  });
});
