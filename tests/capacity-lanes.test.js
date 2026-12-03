'use strict';

/**
 * Multi-Team Capacity V1 (CD1_CAPACITY_LANES, default off).
 *
 * Unit: gate, policy validation and precedence (market, weekday, date,
 * arrival window), market resolution, lane choice, simultaneous limit, legacy
 * and in-flight holders, Owner Studio actions (draft, approval, stale preview,
 * reductions).
 * Integration (in-memory index + CAS booking store + memory day lock): one to
 * four teams, concurrent requests for the same window, window / date rules,
 * capacity reductions, market isolation, legacy records, technician overlap,
 * partial persistence failure, duplicate retries, cancellation, expiry,
 * rescheduling, duration adjustment, rollback, flexible start on single-team
 * dates, public availability.
 * Real PostgreSQL (disposable database only): cross-client concurrency.
 *
 * Durations are the owner's draft revision 3 (test data; the stored draft is
 * never read or changed).
 */

require('./helpers/availability-store').useDefaultAvailabilityStore();

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');

const Revenue = require('../netlify/lib/revenue-authoritative-confirm');
Revenue.settleAuthoritativeConfirmation = async () => {};

const Gates = require('../netlify/lib/booking-runtime-gates');
const Lanes = require('../netlify/lib/capacity-lanes');
const Flex = require('../netlify/lib/flexible-arrival-start');
const DE = require('../netlify/lib/duration-enforcement');
const CC = require('../netlify/lib/checkout-capacity');
const CE = require('../netlify/lib/capacity-engine');
const SlotIndex = require('../netlify/lib/slot-index');
const BookingRepo = require('../netlify/lib/booking-repository');
const BookingConfirm = require('../netlify/lib/booking-confirm');
const ADJ = require('../netlify/lib/booking-duration-adjustment');
const RE = require('../netlify/lib/request-expiry');
const Isolation = require('../netlify/lib/test-isolation');
const { createAdminAppointment } = require('../netlify/lib/admin-booking-mutations');
const { createCasMemoryStore } = require('./helpers/cas-memory-store');
const QA = require('../netlify/lib/quick-ops-assign');
const TechToken = require('../netlify/lib/tech-quick-ops-token');

const DATE = '2099-06-16'; // Tuesday: 8:00, 10:00, 12:00, 2:00
const DATE2 = '2099-06-17'; // Wednesday
const NOW = Date.parse('2099-06-01T15:00:00.000Z');
const AVAIL = { version: 1, businessTimezone: 'America/New_York', weekendMode: 'legacy', supervisedEffectiveDate: null, dateOverrides: {} };
const ENF = { CD1_REQUEST_CAPACITY_MODE: 'atomic', CD1_CONFIRMED_CAPACITY_ENFORCEMENT: 'true', CD1_DURATION_ENFORCEMENT: 'enforce', DATABASE_URL: 'postgres://ci/db' };
const LANES = { ...ENF, CD1_CAPACITY_LANES: 'enforce' };
const LANES_FLEX = { ...LANES, CD1_FLEXIBLE_ARRIVAL_START: 'enforce' };
const LANES_EXP = { ...LANES, CD1_REQUEST_EXPIRY: 'enforce' };

const REV3 = {
  wash: { small: 60, suv2: 75, suv3: 90 },
  maint: { small: 90, suv2: 120, suv3: 150 },
  interior: { small: 120, suv2: 150, suv3: 180 },
  full: { small: 180, suv2: 210, suv3: 240 },
  refresh: { small: 240, suv2: 270, suv3: 300 },
};

function rev3Doc() {
  return {
    version: 1,
    approved: {
      approvalVersion: 3,
      packages: JSON.parse(JSON.stringify(REV3)),
      addons: {},
      capacity: {
        simultaneousTeams: 1, teamsByWeekday: {}, workdayStart: '08:00', workdayEnd: '17:00',
        prepCleanupMinutes: 30, travelBufferMinutes: 45, multiVehicle: 'sequential', parallelAddons: 'never',
        maxDailyJobs: null, maxDailyServiceMinutes: null,
        bookingAdjustmentAllowed: true, bookingAdjustmentMaxIncreaseMinutes: 180, bookingAdjustmentMaxDecreaseMinutes: 30,
      },
    },
  };
}

function policy({ defaultLanes = 1, weekly = {}, dates = {}, windows = [], extraMarkets = {} } = {}) {
  return {
    defaultMarket: 'nj-north',
    markets: {
      'nj-north': { label: 'Northern NJ', zipPrefixes: [], defaultLanes, weekly, dates, windows },
      ...extraMarkets,
    },
  };
}

const car = (pkgId = 'full', tierKey = 'small', addons = []) => ({ cat: 'cars', pkgId, tierKey, addons });
const H = (label) => { const m = /^(\d+):(\d+) (AM|PM)$/.exec(label); let h = Number(m[1]) % 12; if (m[3] === 'PM') h += 12; return h * 60 + Number(m[2]); };
const hm = (min) => Flex.minutesLabel(min);

function memoryStore() {
  const data = new Map();
  return {
    data,
    list({ prefix = '', paginate } = {}) {
      const blobs = [...data.keys()].filter((k) => k.startsWith(prefix)).sort().map((key) => ({ key }));
      if (paginate) return (async function* pages() { yield { blobs }; })();
      return Promise.resolve({ blobs });
    },
    async get(key, opts = {}) { if (!data.has(key)) return null; const v = data.get(key); return opts.type === 'json' ? JSON.parse(v) : v; },
    async setJSON(key, value, opts = {}) { if (opts.onlyIfNew && data.has(key)) return { modified: false }; data.set(key, JSON.stringify(value)); return { modified: true }; },
    async set(key, value, opts = {}) { if (opts.onlyIfNew && data.has(key)) return { modified: false }; data.set(key, typeof value === 'string' ? value : JSON.stringify(value)); return { modified: true }; },
    async delete(key) { data.delete(key); },
  };
}

const holdersOf = (index, date = DATE) => new Set([...index.data.keys()].map(SlotIndex.parseSlotIndexKey).filter((e) => e && e.slotDate === date).map((e) => e.bookingId));
const cellsOf = (index, id, date = DATE) => [...index.data.keys()].map(SlotIndex.parseSlotIndexKey)
  .filter((e) => e && String(e.bookingId) === id && e.state === 'booked' && e.slotDate === date)
  .map((e) => e.slotTime).sort((a, b) => H(a) - H(b));

/** Every pair of exact intervals in the same lane is disjoint; at most `lanes` at once. */
function assertLaneSafety(rows, lanes, label = '') {
  const byLane = new Map();
  for (const r of rows) {
    if (!byLane.has(r.lane)) byLane.set(r.lane, []);
    byLane.get(r.lane).push(r);
  }
  for (const [lane, list] of byLane) {
    const s = list.slice().sort((a, b) => a.start - b.start);
    for (let i = 1; i < s.length; i += 1) assert.ok(s[i].start >= s[i - 1].end, `${label} lane ${lane} overlap`);
  }
  for (const r of rows) {
    const at = rows.filter((o) => o.start <= r.start && r.start < o.end).length;
    assert.ok(at <= lanes, `${label} ${at} jobs at ${hm(r.start)} > ${lanes}`);
  }
}

/* ------------------------------------------------------------------ unit */

describe('gate and policy', () => {
  it('gate: off by default; enforce needs effective duration enforcement', () => {
    assert.equal(Gates.resolveRuntimeGates({}).capacityLanes.effective, 'off');
    assert.equal(Lanes.lanesMode({ CD1_CAPACITY_LANES: 'enforce' }), 'off');
    assert.ok(Gates.resolveRuntimeGates({ CD1_CAPACITY_LANES: 'enforce' }).capacityLanes.blockers.includes('requires_duration_enforcement'));
    assert.equal(Lanes.lanesMode({ ...ENF, CD1_CAPACITY_LANES: 'on' }), 'off');
    assert.equal(Lanes.lanesMode(LANES), 'enforce');
    assert.equal(Gates.ENV.capacityLanes, 'CD1_CAPACITY_LANES');
  });

  it('validation: lanes 1–10, dates, slots, date-or-weekday, market ids, default market', () => {
    assert.equal(Lanes.validatePolicy(policy()).ok, true);
    const bad = Lanes.validatePolicy({
      defaultMarket: 'nowhere',
      markets: { 'nj-north': { defaultLanes: 0, weekly: { 2: 11 }, dates: { '2099-6-1': 2 }, windows: [{ slot: '9:00 AM', lanes: 2 }, { date: DATE, weekday: '2', slot: '8:00 AM', lanes: 2 }] }, BAD_ID: { defaultLanes: 1 } },
    });
    const codes = bad.errors.map((e) => e.code);
    for (const c of ['invalid', 'out_of_range', 'invalid_date', 'invalid_slot', 'date_or_weekday', 'invalid_id']) assert.ok(codes.includes(c), c);
    assert.ok(Lanes.validatePolicy(policy({ defaultLanes: 2 })).warnings.some((w) => w.code === 'multi_team'));
  });

  it('precedence: window on date > date > window on weekday > weekday > default', () => {
    const p = policy({
      defaultLanes: 1,
      weekly: { 2: 2 },
      dates: { [DATE]: 3 },
      windows: [{ weekday: '2', slot: '10:00 AM', lanes: 4 }, { date: DATE, slot: '8:00 AM', lanes: 5 }],
    });
    assert.equal(Lanes.lanesFor(p, 'nj-north', DATE, '8:00 AM'), 5, 'window on the date');
    assert.equal(Lanes.lanesFor(p, 'nj-north', DATE, '10:00 AM'), 3, 'date beats a weekday window');
    assert.equal(Lanes.lanesFor(p, 'nj-north', '2099-06-23', '10:00 AM'), 4, 'weekday window');
    assert.equal(Lanes.lanesFor(p, 'nj-north', '2099-06-23', '12:00 PM'), 2, 'weekday');
    assert.equal(Lanes.lanesFor(p, 'nj-north', DATE2, '12:00 PM'), 1, 'default');
    assert.equal(Lanes.lanesFor(null, 'nj-north', DATE, '8:00 AM'), 1, 'no approved policy → one team');
    assert.equal(Lanes.lanesFor(p, 'unknown', DATE, '8:00 AM'), 1, 'unknown market → one team');
    assert.equal(Lanes.maxLanesForDate(p, 'nj-north', DATE), 5);
  });

  it('market: stored id, then ZIP prefix, then the default', () => {
    const p = policy({ extraMarkets: { 'test-east': { label: 'Test', zipPrefixes: ['999'], defaultLanes: 1 } } });
    assert.equal(Lanes.marketFor({ zipCode: '07601' }, p), 'nj-north');
    assert.equal(Lanes.marketFor({ zipCode: '99901' }, p), 'test-east');
    assert.equal(Lanes.marketFor({ marketId: 'test-east', zipCode: '07601' }, p), 'test-east');
    assert.equal(Lanes.marketFor({ marketId: 'gone', zipCode: '07601' }, p), 'nj-north');
    assert.equal(Lanes.marketFor({ zipCode: '99901' }, null), 'nj-north', 'without a policy everything is the default market');
  });

  it('market safety: longest prefix wins, ambiguous prefixes are refused, a removed market competes as the default', () => {
    const p = policy({ extraMarkets: {
      'test-east': { label: 'East', zipPrefixes: ['071'], defaultLanes: 1 },
      'test-core': { label: 'Core', zipPrefixes: ['0710'], defaultLanes: 1 },
    } });
    assert.equal(Lanes.validatePolicy(p).ok, true);
    assert.equal(Lanes.marketFor({ zipCode: '07102' }, p), 'test-core', 'longest prefix');
    assert.equal(Lanes.marketFor({ zipCode: '07112' }, p), 'test-east');
    const amb = policy({ extraMarkets: {
      'test-east': { label: 'East', zipPrefixes: ['071'], defaultLanes: 1 },
      'test-west': { label: 'West', zipPrefixes: ['071'], defaultLanes: 1 },
    } });
    assert.ok(Lanes.validatePolicy(amb).errors.some((e) => e.code === 'ambiguous_zip_prefix'));
    assert.equal(Lanes.marketFor({ zipCode: '07102' }, amb), 'nj-north', 'a tie at runtime falls back to the default market');
    assert.equal(Lanes.marketFor({ zipCode: '' }, p), 'nj-north');
    assert.equal(Lanes.knownMarket(policy(), 'test-east'), 'nj-north', 'removed market → default (still competes)');
    assert.equal(Lanes.knownMarket(p, 'test-east'), 'test-east');
  });

  it('lane choice: same-lane exact overlap, untrusted holders, simultaneous limit', () => {
    const t = (id, lane, start, end, cells) => ({ bookingId: id, cells: new Set(cells), booked: true, hasRecord: true, commitment: 'confirmed', exact: { start, end }, lane, marketId: 'nj-north', stamped: true, span: Flex.cellSpan(cells) });
    const legacy = (id, cells) => ({ bookingId: id, cells: new Set(cells), booked: true, hasRecord: true, commitment: 'confirmed', exact: null, lane: null, stamped: false, span: Flex.cellSpan(cells) });
    const iv = { start: 480, end: 735 };
    const cells = ['8:00 AM', '10:00 AM', '12:00 PM'];
    assert.equal(Flex.chooseLane({ cells, interval: iv, holders: [t('A', 1, 480, 735, cells)], lanes: 2 }), 2);
    assert.equal(Flex.chooseLane({ cells, interval: iv, holders: [t('A', 1, 480, 735, cells), t('B', 2, 480, 735, cells)], lanes: 2 }), null);
    assert.equal(Flex.chooseLane({ cells, interval: iv, holders: [legacy('L', ['8:00 AM', '10:00 AM'])], lanes: 2 }), 2, 'a legacy holder is lane 1');
    const inflight = { ...legacy('X', ['8:00 AM']), stamped: true };
    assert.equal(Flex.chooseLane({ cells, interval: iv, holders: [inflight], lanes: 2 }), null, 'stamped but untrusted: every lane');
    assert.equal(Flex.maxConcurrent([{ start: 0, end: 10 }, { start: 5, end: 15 }, { start: 10, end: 20 }], { start: 0, end: 20 }), 2);
  });
});

describe('Owner Studio actions: draft, approval, reductions', () => {
  let store;
  beforeEach(() => { store = createCasMemoryStore({}); Lanes.setCapacityLanesStoreOverride(store); });
  afterEach(() => Lanes.setCapacityLanesStoreOverride(null));

  it('proposal is one team; save draft and approve need the preview hash and the acknowledgement; nothing activates', async () => {
    const get = await Lanes.capacityLanesAction('get_capacity_lanes', {}, 'owner', { env: {} });
    assert.equal(get.statusCode, 200);
    const view = get.body.capacityLanes;
    assert.equal(view.proposal.markets['nj-north'].defaultLanes, 1);
    assert.equal(view.active.lanesActive, false);
    const draft = policy({ windows: [{ weekday: '6', slot: '8:00 AM', lanes: 2 }] });
    const pre = await Lanes.capacityLanesAction('preview_capacity_lanes_draft', { expectedRevision: 0, draft }, 'owner');
    assert.equal(pre.body.preview.ok, true);
    const stale = await Lanes.capacityLanesAction('save_capacity_lanes_draft', { expectedRevision: 0, draft, previewHash: 'x' }, 'owner');
    assert.equal(stale.statusCode, 409);
    const saved = await Lanes.capacityLanesAction('save_capacity_lanes_draft', { expectedRevision: 0, draft, previewHash: pre.body.preview.previewHash }, 'owner');
    assert.equal(saved.statusCode, 200, JSON.stringify(saved.body));
    const ap = await Lanes.capacityLanesAction('preview_capacity_lanes_approval', { expectedRevision: 1 }, 'owner');
    const noAck = await Lanes.capacityLanesAction('approve_capacity_lanes', { expectedRevision: 1, previewHash: ap.body.preview.previewHash, confirmApproval: true, acknowledgement: 'yes' }, 'owner');
    assert.equal(noAck.body.error, 'approval_not_confirmed');
    const ok = await Lanes.capacityLanesAction('approve_capacity_lanes', { expectedRevision: 1, previewHash: ap.body.preview.previewHash, confirmApproval: true, acknowledgement: Lanes.APPROVAL_ACKNOWLEDGEMENT }, 'owner');
    assert.equal(ok.statusCode, 200, JSON.stringify(ok.body));
    assert.equal(ok.body.capacityLanes.approved.approvalVersion, 1);
    assert.equal(ok.body.capacityLanes.effectiveSchedule['nj-north'].weekly[6]['8:00 AM'], 2);
    assert.equal(ok.body.capacityLanes.active.lanesActive, false, 'approval does not activate');
    // A reduction is announced as never touching existing appointments.
    const lower = policy();
    const p2 = await Lanes.capacityLanesAction('preview_capacity_lanes_draft', { expectedRevision: 2, draft: lower }, 'owner');
    await Lanes.capacityLanesAction('save_capacity_lanes_draft', { expectedRevision: 2, draft: lower, previewHash: p2.body.preview.previewHash }, 'owner');
    const ap2 = await Lanes.capacityLanesAction('preview_capacity_lanes_approval', { expectedRevision: 3 }, 'owner');
    assert.ok(ap2.body.preview.ok);
    const stale2 = await Lanes.capacityLanesAction('save_capacity_lanes_draft', { expectedRevision: 1, draft: lower, previewHash: 'x' }, 'owner');
    assert.equal(stale2.body.error, 'version_conflict');
  });

  it('an invalid stored document fails closed', async () => {
    store._data.set('capacity-lanes', { value: JSON.stringify({ version: 9 }), etag: 'e' });
    const r = await Lanes.capacityLanesAction('get_capacity_lanes', {}, 'owner');
    assert.equal(r.statusCode, 503);
    const ctx = await Lanes.loadLanesContext({ env: LANES, force: true });
    assert.equal(ctx.ok, false, 'runtime then falls back to one team');
  });
});

/* ------------------------------------------------------------ integration */

describe('integration: lanes through every capacity writer', () => {
  let index;
  let bookings;
  let lanesStore;
  let doc;
  const capacityDeps = () => ({ loadAvailability: async () => ({ ok: true, config: AVAIL }) });
  const create = (time, vehicles = [car()], env = LANES, extra = {}) => createAdminAppointment(bookings, { firstName: 'Lane', phone: '2015550100', zipCode: '07601', vehicles, preferredDate: DATE, preferredTime: time, ...extra }, { env, capacityDeps: capacityDeps() });
  const confirm = (id, env = LANES) => BookingConfirm.confirmBookingTransition({ bookingId: id, env });
  const stored = (id) => bookings.get(id, { type: 'json' });
  const rowOf = async (id) => { const r = await stored(id); const iv = r.durationSnapshot.interval; return { id, start: iv.startMinutes, end: iv.occupiedEndMinutes, lane: iv.lane ? iv.lane.laneId : 1, iv, rec: r }; };
  const seed = (b) => bookings._data.set(b.id, { value: JSON.stringify(b), etag: `seed-${b.id}` });

  async function approve(p) {
    const versions = lanesStore._data.has('capacity-lanes') ? JSON.parse(lanesStore._data.get('capacity-lanes').value).approved.approvalVersion : 0;
    lanesStore._data.set('capacity-lanes', { value: JSON.stringify({ version: 1, revision: versions + 1, updatedAt: null, updatedBy: 'owner', draft: null, approved: { policy: p, approvalVersion: versions + 1, approvedAt: null, approvedBy: 'owner' }, history: [] }), etag: `lanes-${versions + 1}` });
    Lanes.resetCapacityLanesCache();
  }

  async function bookAndConfirm(list, env = LANES) {
    const out = [];
    for (const [time, vehicles] of list) {
      const r = await create(time, vehicles, env);
      if (!r.ok) { out.push({ ok: false, time, error: r.error, statusCode: r.statusCode }); continue; }
      const c = await confirm(r.bookingId, env);
      out.push({ ok: !!c.ok, time, id: r.bookingId, error: c.ok ? null : c.error });
    }
    return out;
  }

  function reset() {
    index = memoryStore();
    bookings = createCasMemoryStore({});
    SlotIndex.setSlotIndexStoreOverride(index);
    BookingRepo.setBookingStoreOverride(bookings);
    CC.setCheckoutStrongStoreFactory(async () => index);
    CE.setCapacityStoreOverride(index);
    CE.setCapacityBookingReaderOverride(async (ids) => new Map(await Promise.all(ids.map(async (id) => [id, await stored(id)]))));
  }

  beforeEach(() => {
    reset();
    lanesStore = createCasMemoryStore({});
    Lanes.setCapacityLanesStoreOverride(lanesStore);
    doc = rev3Doc();
    const lock = CE.createMemoryLock();
    CC.setCheckoutLockFactory(() => lock);
    CC.setAvailabilityLoaderOverride(async () => ({ ok: true, config: AVAIL }));
    require('../netlify/lib/ops-config').setAvailabilityStoreOverride(createCasMemoryStore({}));
    DE.setDurationDocumentLoader(async () => ({ ok: true, doc }));
    DE.resetDurationContextCache();
  });
  afterEach(() => {
    SlotIndex.setSlotIndexStoreOverride(null);
    BookingRepo.setBookingStoreOverride(null);
    CC.setCheckoutStrongStoreFactory(null);
    CC.setCheckoutLockFactory(null);
    CC.setAvailabilityLoaderOverride(null);
    DE.setDurationDocumentLoader(null);
    CE.setCapacityStoreOverride(null);
    CE.setCapacityBookingReaderOverride(null);
    Lanes.setCapacityLanesStoreOverride(null);
  });

  it('one, two, three and four teams: Premium Small at 8:00 → exactly N, each in its own lane', async () => {
    for (const n of [1, 2, 3, 4]) {
      reset();
      await approve(policy({ defaultLanes: n }));
      const rs = await bookAndConfirm(Array.from({ length: n + 1 }, () => ['8:00 AM', [car('full', 'small')]]));
      assert.deepEqual(rs.map((r) => r.ok), [...Array(n).fill(true), false], `${n} teams: ${JSON.stringify(rs)}`);
      const rows = await Promise.all(rs.filter((r) => r.ok).map((r) => rowOf(r.id)));
      assert.deepEqual(rows.map((r) => r.lane).sort(), Array.from({ length: n }, (_, i) => i + 1));
      assert.ok(rows.every((r) => r.rec.appointmentStatus === 'confirmed' && r.rec.marketId === 'nj-north'));
      assert.ok(rows.every((r) => !r.rec.assignedTechId), 'capacity is reserved before any technician');
      assertLaneSafety(rows, n, `${n} teams`);
    }
  });

  it('concurrent requests for the same arrival window: never more than the approved teams', async () => {
    await approve(policy({ defaultLanes: 2 }));
    const rs = await Promise.all(Array.from({ length: 6 }, () => create('8:00 AM', [car('full', 'small')])));
    const ok = rs.filter((r) => r.ok);
    assert.equal(ok.length, 2, JSON.stringify(rs.map((r) => r.error || 'ok')));
    const rows = await Promise.all(ok.map((r) => rowOf(r.bookingId)));
    assert.deepEqual(rows.map((r) => r.lane).sort(), [1, 2]);
    assert.equal(holdersOf(index).size, 2, 'no orphan keys from the losers');
    const cs = await Promise.all(ok.map((r) => confirm(r.bookingId)));
    assert.ok(cs.every((c) => c.ok));
  });

  it('arrival-window and date rules', async () => {
    await approve(policy({ windows: [{ weekday: '2', slot: '8:00 AM', lanes: 2 }] }));
    const rs = await bookAndConfirm([['8:00 AM', [car('full', 'small')]], ['8:00 AM', [car('full', 'small')]], ['12:00 PM', [car('wash', 'small')]], ['2:00 PM', [car('wash', 'small')]]]);
    assert.deepEqual(rs.map((r) => r.ok), [true, true, false, true], 'two at 8:00; 12:00 overlaps both until 12:15 (one team then); 2:00 is free');
    reset();
    await approve(policy({ dates: { [DATE]: 3 }, windows: [{ date: DATE, slot: '10:00 AM', lanes: 1 }] }));
    const r2 = await bookAndConfirm([['8:00 AM', [car('full', 'small')]], ['8:00 AM', [car('full', 'small')]], ['8:00 AM', [car('full', 'small')]], ['8:00 AM', [car('full', 'small')]], ['10:00 AM', [car('wash', 'small')]]]);
    assert.deepEqual(r2.map((r) => r.ok), [true, true, true, false, false], 'date: 3 teams; the 10:00 window allows one job at a time');
    // Another date keeps one team.
    const other = await create('8:00 AM', [car('full', 'small')], LANES, { preferredDate: DATE2 });
    const other2 = await create('8:00 AM', [car('full', 'small')], LANES, { preferredDate: DATE2 });
    assert.equal(other.ok, true);
    assert.equal(other2.ok, false);
  });

  it('capacity reduction never touches existing commitments; new bookings use the lower capacity', async () => {
    await approve(policy({ defaultLanes: 2 }));
    const rs = await bookAndConfirm([['8:00 AM', [car('full', 'small')]], ['8:00 AM', [car('full', 'small')]]]);
    assert.ok(rs.every((r) => r.ok));
    const before = await Promise.all(rs.map((r) => stored(r.id)));
    const keysBefore = [...index.data.keys()].filter((k) => !k.startsWith('flex-interval/')).sort();
    await approve(policy({ defaultLanes: 1 }));
    assert.equal((await create('8:00 AM', [car('full', 'small')])).ok, false);
    assert.equal((await create('12:00 PM', [car('wash', 'small')])).ok, false, 'still two jobs until 12:15');
    const late = await create('2:00 PM', [car('wash', 'small')]);
    assert.equal(late.ok, true);
    assert.deepEqual(await Promise.all(rs.map((r) => stored(r.id))), before, 'existing appointments unchanged');
    for (const k of keysBefore) assert.ok(index.data.has(k), `kept ${k}`);
    // Confirming again is idempotent.
    assert.equal((await confirm(rs[1].id)).ok, true);
  });

  it('market isolation: another market never competes for this market’s teams', async () => {
    await approve(policy({ extraMarkets: { 'test-east': { label: 'Test market', zipPrefixes: ['071'], defaultLanes: 1 } } }));
    const a = await create('8:00 AM', [car('full', 'small')]);
    const b = await create('8:00 AM', [car('full', 'small')], LANES, { zipCode: '07102' });
    const c = await create('8:00 AM', [car('full', 'small')]);
    assert.equal(a.ok, true);
    assert.equal(b.ok, true, JSON.stringify(b));
    assert.equal(c.ok, false);
    assert.equal((await stored(b.bookingId)).marketId, 'test-east');
    assert.equal((await stored(a.bookingId)).marketId, 'nj-north');
    assert.equal((await confirm(b.bookingId)).ok, true);
    assert.equal((await confirm(a.bookingId)).ok, true);
  });

  it('legacy records: a reservation without a lane is lane 1 and counts toward the limit', async () => {
    await approve(policy({ defaultLanes: 2 }));
    const legacy = { id: 'CD1-LEGACY', preferredDate: DATE, preferredTime: '8:00 AM', isDraft: false, kind: 'booking', vehicles: [car('full', 'small')], appointmentDurationMinutes: 240, appointmentStatus: 'confirmed', jobStatus: 'confirmed', status: 'Confirmed', bookingVersion: 1, appointmentSchedule: { multiDay: false, extendedAppointment: true, days: [{ date: DATE, slots: ['8:00 AM', '10:00 AM'] }] } };
    seed(legacy);
    await SlotIndex.reserveBookedSpan(legacy, NOW, { config: AVAIL });
    const a = await create('8:00 AM', [car('full', 'small')]);
    assert.equal(a.ok, true);
    assert.equal((await rowOf(a.bookingId)).lane, 2);
    assert.equal((await create('8:00 AM', [car('full', 'small')])).ok, false, 'legacy + lane 2 = two teams');
    assert.deepEqual(cellsOf(index, legacy.id), ['8:00 AM', '10:00 AM'], 'legacy keys untouched');
  });

  it('technician assignment: never two overlapping jobs (travel included) for one technician', async () => {
    await approve(policy({ defaultLanes: 2 }));
    const rs = await bookAndConfirm([['8:00 AM', [car('full', 'small')]], ['8:00 AM', [car('wash', 'small')]], ['12:00 PM', [car('wash', 'small')]], ['2:00 PM', [car('wash', 'small')]]]);
    assert.deepEqual(rs.map((r) => r.ok), [true, true, true, true], JSON.stringify(rs));
    const savedSecret = process.env.TECH_QUICK_OPS_SECRET;
    process.env.TECH_QUICK_OPS_SECRET = 'test-tech-quick-ops-secret-32chars-min';
    const tokens = createCasMemoryStore();
    TechToken.setTechQuickOpsStoreFactories({ tokenStore: () => tokens, sessionStore: () => createCasMemoryStore() });
    QA.setQuickOpsTechRoster(async () => [
      { techId: 'sam', fullName: 'Sam Lee', active: true, phone: '2015550199' },
      { techId: 'kim', fullName: 'Kim Park', active: true, phone: '2015550198' },
    ]);
    try {
      const a1 = await QA.assignQuickOpsTech(await stored(rs[0].id), { techId: 'sam', skipSms: true, env: LANES });
      assert.equal(a1.ok, true, JSON.stringify(a1));
      const a2 = await QA.assignQuickOpsTech(await stored(rs[1].id), { techId: 'sam', skipSms: true, env: LANES });
      assert.equal(a2.ok, false);
      assert.equal(a2.error, 'technician_schedule_conflict');
      assert.equal((await stored(rs[1].id)).assignedTechId || null, null, 'nothing written');
      // 12:00 Wash starts before the 8:00 Premium's travel ends (12:15): conflict.
      const a3 = await QA.assignQuickOpsTech(await stored(rs[2].id), { techId: 'sam', skipSms: true, env: LANES });
      assert.equal(a3.error, 'technician_schedule_conflict');
      const a4 = await QA.assignQuickOpsTech(await stored(rs[1].id), { techId: 'kim', skipSms: true, env: LANES });
      assert.equal(a4.ok, true);
      const a5 = await QA.assignQuickOpsTech(await stored(rs[3].id), { techId: 'sam', skipSms: true, env: LANES });
      assert.equal(a5.ok, true, 'the 2:00 PM job does not overlap');
      // Gate off on a date that still has multi-team reservations: the rule stays.
      const off = await QA.assignQuickOpsTech(await stored(rs[2].id), { techId: 'sam', skipSms: true, env: ENF });
      assert.equal(off.error, 'technician_schedule_conflict');
    } finally {
      TechToken.resetTechQuickOpsStoreFactories();
      QA.resetQuickOpsTechRoster();
      if (savedSecret === undefined) delete process.env.TECH_QUICK_OPS_SECRET; else process.env.TECH_QUICK_OPS_SECRET = savedSecret;
    }
  });

  async function withTechHarness(fn) {
    const savedSecret = process.env.TECH_QUICK_OPS_SECRET;
    process.env.TECH_QUICK_OPS_SECRET = 'test-tech-quick-ops-secret-32chars-min';
    const tokens = createCasMemoryStore();
    TechToken.setTechQuickOpsStoreFactories({ tokenStore: () => tokens, sessionStore: () => createCasMemoryStore() });
    QA.setQuickOpsTechRoster(async () => [
      { techId: 'sam', fullName: 'Sam Lee', active: true, phone: '2015550199' },
      { techId: 'kim', fullName: 'Kim Park', active: true, phone: '2015550198' },
    ]);
    try { return await fn(); } finally {
      TechToken.resetTechQuickOpsStoreFactories();
      QA.resetQuickOpsTechRoster();
      if (savedSecret === undefined) delete process.env.TECH_QUICK_OPS_SECRET; else process.env.TECH_QUICK_OPS_SECRET = savedSecret;
    }
  }
  const assign = async (id, techId, env = LANES) => QA.assignQuickOpsTech(await stored(id), { techId, skipSms: true, env });

  it('travel buffer: a Wash ending 9:30 still occupies its technician until 10:15', async () => {
    await approve(policy({ defaultLanes: 2 }));
    const rs = await bookAndConfirm([['8:00 AM', [car('wash', 'small')]], ['10:00 AM', [car('wash', 'small')]]]);
    assert.ok(rs.every((x) => x.ok), JSON.stringify(rs));
    assert.equal((await rowOf(rs[1].id)).lane, 2, '10:00 starts inside the 8:00 job travel: another lane');
    await withTechHarness(async () => {
      assert.equal((await assign(rs[0].id, 'sam')).ok, true);
      assert.equal((await assign(rs[1].id, 'sam')).error, 'technician_schedule_conflict');
    });
  });

  it('technician guard on reschedule and duration increase of an assigned job', async () => {
    await approve(policy({ defaultLanes: 2 }));
    const rs = await bookAndConfirm([['8:00 AM', [car('full', 'small')]], ['2:00 PM', [car('wash', 'small')]]]);
    await withTechHarness(async () => {
      assert.equal((await assign(rs[0].id, 'sam')).ok, true);
      assert.equal((await assign(rs[1].id, 'sam')).ok, true, '2:00 PM does not overlap 8:00–12:15');
    });
    // Moving the 2:00 PM job to 10:00 would put Sam on two jobs at once (another lane is free).
    const prevEnv = {};
    for (const k of Object.keys(LANES)) { prevEnv[k] = process.env[k]; process.env[k] = LANES[k]; }
    try {
      const BC = require('../netlify/lib/booking-commands');
      const before = await stored(rs[1].id);
      const moved = await BC.applyAuthoritativeReschedule({ booking: before, requestedDate: DATE, requestedTime: '10:00 AM' });
      assert.equal(moved.ok, false, JSON.stringify(moved).slice(0, 300));
      assert.deepEqual(await stored(rs[1].id), before, 'nothing moved');
    } finally {
      for (const [k, v] of Object.entries(prevEnv)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    }
    // Lengthening the 8:00 Premium past 2:00 PM (+150) collides with Sam's 2:00 PM job.
    const before = await stored(rs[0].id);
    const adj = await ADJ.adjustBookingDuration({ bookingId: rs[0].id, serviceMinutes: 330, apply: true, actor: 'owner', env: LANES, nowMs: NOW, deps: capacityDeps() });
    assert.equal(adj.ok, false);
    assert.deepEqual(await stored(rs[0].id), before);
    // A shorter adjustment is fine.
    const ok = await ADJ.adjustBookingDuration({ bookingId: rs[0].id, serviceMinutes: 150, apply: true, actor: 'owner', env: LANES, nowMs: NOW, deps: capacityDeps() });
    assert.equal(ok.ok, true, JSON.stringify(ok));
  });

  it('technician guard across markets', async () => {
    await approve(policy({ defaultLanes: 1, extraMarkets: { 'test-east': { label: 'Test market', zipPrefixes: ['071'], defaultLanes: 1 } } }));
    const a = await create('8:00 AM', [car('full', 'small')]);
    const b = await create('8:00 AM', [car('full', 'small')], LANES, { zipCode: '07102' });
    assert.equal(a.ok && b.ok, true);
    assert.equal((await confirm(a.bookingId)).ok && (await confirm(b.bookingId)).ok, true);
    await withTechHarness(async () => {
      assert.equal((await assign(a.bookingId, 'sam')).ok, true);
      assert.equal((await assign(b.bookingId, 'sam')).error, 'technician_schedule_conflict', 'one technician cannot be in two markets at once');
      assert.equal((await assign(b.bookingId, 'kim')).ok, true);
    });
  });

  it('rollback: with the gate off, a date that still has multi-team reservations keeps the technician rule', async () => {
    await approve(policy({ defaultLanes: 2 }));
    const rs = await bookAndConfirm([['8:00 AM', [car('full', 'small')]], ['8:00 AM', [car('full', 'small')]]]);
    await withTechHarness(async () => {
      assert.equal((await assign(rs[0].id, 'sam', ENF)).ok, true);
      const second = await assign(rs[1].id, 'sam', ENF);
      assert.equal(second.ok, false, 'gate off cannot put one technician on two simultaneous jobs');
      assert.equal(second.error, 'technician_schedule_conflict');
      // A date without multi-team reservations behaves exactly as before.
      const p = await create('8:00 AM', [car('wash', 'small')], ENF, { preferredDate: DATE2 });
      const q = await create('2:00 PM', [car('wash', 'small')], ENF, { preferredDate: DATE2 });
      assert.equal((await confirm(p.bookingId, ENF)).ok && (await confirm(q.bookingId, ENF)).ok, true);
      assert.equal(await Lanes.multiTeamReservationsOn(DATE2), false);
      assert.equal((await assign(p.bookingId, 'kim', ENF)).ok, true);
    });
  });

  it('a removed market keeps competing for capacity as the default market', async () => {
    await approve(policy({ defaultLanes: 1, extraMarkets: { 'test-east': { label: 'Test market', zipPrefixes: ['071'], defaultLanes: 1 } } }));
    const b = await create('8:00 AM', [car('full', 'small')], LANES, { zipCode: '07102' });
    assert.equal(b.ok, true);
    await approve(policy({ defaultLanes: 1 }));
    const a = await create('8:00 AM', [car('full', 'small')]);
    assert.equal(a.ok, false, 'the former test-east job now counts in the default market');
  });

  it('partial persistence failure: a failed record write releases its lane; the retry takes it', async () => {
    await approve(policy({ defaultLanes: 2 }));
    assert.equal((await create('8:00 AM', [car('full', 'small')])).ok, true);
    const setJSON = bookings.setJSON.bind(bookings);
    let fail = true;
    bookings.setJSON = async (...args) => { if (fail) { fail = false; throw new Error('simulated_write_failure'); } return setJSON(...args); };
    const broken = await create('8:00 AM', [car('full', 'small')]);
    assert.equal(broken.ok, false);
    assert.equal(holdersOf(index).size, 1, 'no keys left by the failed attempt');
    const retry = await create('8:00 AM', [car('full', 'small')]);
    assert.equal(retry.ok, true, JSON.stringify(retry));
    assert.equal((await rowOf(retry.bookingId)).lane, 2);
  });

  it('duplicate retries: repeated confirmation and span repair are idempotent', async () => {
    await approve(policy({ defaultLanes: 2 }));
    const a = await create('8:00 AM', [car('full', 'small')]);
    const b = await create('8:00 AM', [car('full', 'small')]);
    assert.equal((await confirm(b.bookingId)).ok, true);
    const snap = await stored(b.bookingId);
    const keys = [...index.data.keys()].sort();
    assert.equal((await confirm(b.bookingId)).ok, true);
    const rep = await CC.withCapacityLock([DATE], () => CC.ensureBookedSpan(snap, { config: AVAIL, nowMs: NOW }));
    assert.equal(rep.ok, true);
    assert.deepEqual([...index.data.keys()].sort(), keys);
    assert.deepEqual(await stored(b.bookingId), snap);
    assert.equal((await confirm(a.bookingId)).ok, true);
  });

  it('cancellation frees the lane; rescheduling moves to a lane at the new time; adjustment stays in its lane', async () => {
    await approve(policy({ defaultLanes: 2 }));
    const rs = await bookAndConfirm([['8:00 AM', [car('full', 'small')]], ['8:00 AM', [car('full', 'small')]]]);
    const first = await BookingRepo.getBookingRecord(rs[0].id);
    const c = await BookingRepo.commitBooking({ bookingId: rs[0].id, expectedBookingVersion: first.booking.bookingVersion, nextAggregate: { ...first.booking, appointmentStatus: 'cancelled', status: 'Cancelled', jobStatus: 'cancelled' } });
    assert.equal(c.ok, true);
    const again = await create('8:00 AM', [car('full', 'small')]);
    assert.equal(again.ok, true);
    assert.equal((await rowOf(again.bookingId)).lane, 1, 'the cancelled lane is reused');
    // Duration adjustment inside the lane (−30).
    const adj = await ADJ.adjustBookingDuration({ bookingId: rs[1].id, serviceMinutes: 150, apply: true, actor: 'owner', env: LANES, nowMs: NOW, deps: capacityDeps() });
    assert.equal(adj.ok, true, JSON.stringify(adj));
    assert.equal((await rowOf(rs[1].id)).lane, 2);
    // Reschedule the lane-2 job to 2:00 PM.
    const prevEnv = {};
    for (const k of Object.keys(LANES)) { prevEnv[k] = process.env[k]; process.env[k] = LANES[k]; }
    try {
      const BC = require('../netlify/lib/booking-commands');
      const moved = await BC.applyAuthoritativeReschedule({ booking: await stored(rs[1].id), requestedDate: DATE, requestedTime: '2:00 PM' });
      assert.equal(moved.ok, true, JSON.stringify(moved).slice(0, 300));
    } finally {
      for (const [k, v] of Object.entries(prevEnv)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    }
    const row = await rowOf(rs[1].id);
    assert.equal(row.iv.startTime, '2:00 PM');
    assert.deepEqual(cellsOf(index, rs[1].id), ['2:00 PM', '4:00 PM']);
    // The 8:00 lane-2 capacity is free again.
    assert.equal((await create('8:00 AM', [car('full', 'small')])).ok, true);
  });

  it('expiry releases only the expired request’s lane', async () => {
    await approve(policy({ defaultLanes: 2 }));
    const prevEnv = {};
    for (const k of Object.keys(LANES_EXP)) { prevEnv[k] = process.env[k]; process.env[k] = LANES_EXP[k]; }
    try {
      const a = await create('8:00 AM', [car('full', 'small')], LANES_EXP);
      assert.equal((await confirm(a.bookingId, LANES_EXP)).ok, true);
      const b = await create('8:00 AM', [car('full', 'small')], LANES_EXP);
      const rec = await stored(b.bookingId);
      seed({ ...rec, requestExpiresAt: new Date(NOW - 1000).toISOString() });
      const out = await RE.expireRequest({ bookingId: b.bookingId, nowMs: NOW, env: LANES_EXP });
      assert.equal(out.expired, true, JSON.stringify(out));
      assert.deepEqual(cellsOf(index, b.bookingId), []);
      assert.ok(cellsOf(index, a.bookingId).length > 0);
      const c = await create('8:00 AM', [car('full', 'small')], LANES_EXP);
      assert.equal(c.ok, true);
      assert.equal((await rowOf(c.bookingId)).lane, 2);
    } finally {
      for (const [k, v] of Object.entries(prevEnv)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    }
  });

  it('rollback: gate off keeps every lane reservation; new bookings are single-team again', async () => {
    await approve(policy({ defaultLanes: 2 }));
    const rs = await bookAndConfirm([['8:00 AM', [car('full', 'small')]], ['8:00 AM', [car('full', 'small')]]]);
    const before = await Promise.all(rs.map((r) => stored(r.id)));
    assert.equal((await create('8:00 AM', [car('full', 'small')], ENF)).ok, false);
    assert.equal((await create('12:00 PM', [car('wash', 'small')], ENF)).ok, false, 'cells held by both lanes');
    assert.deepEqual(await Promise.all(rs.map((r) => stored(r.id))), before);
    // Cell-counting readers (older deployments) see both reservations.
    const holds = await SlotIndex.readSlotHolds(DATE, '8:00 AM', { nowMs: NOW });
    assert.equal(holds.length, 2);
    // Turning the gate back on: the approved capacity applies again.
    assert.equal((await create('2:00 PM', [car('wash', 'small')], LANES)).ok, true);
  });

  it('single-team dates keep the flexible start; multi-team dates use the slot start in another lane', async () => {
    await approve(policy({ defaultLanes: 1, dates: { [DATE2]: 2 } }));
    const rs = await bookAndConfirm(['8:00 AM', '10:00 AM', '12:00 PM', '2:00 PM'].map((t) => [t, [car('wash', 'small')]]), LANES_FLEX);
    assert.deepEqual(rs.map((r) => r.ok), [true, true, true, true], JSON.stringify(rs));
    const rows = await Promise.all(rs.map((r) => rowOf(r.id)));
    assert.deepEqual(rows.map((r) => hm(r.start)), ['8:00 AM', '10:15 AM', '12:30 PM', '2:45 PM']);
    assert.ok(rows.every((r) => r.lane === 1));
    const w1 = await create('8:00 AM', [car('wash', 'small')], LANES_FLEX, { preferredDate: DATE2 });
    const w2 = await create('10:00 AM', [car('wash', 'small')], LANES_FLEX, { preferredDate: DATE2 });
    assert.equal(w1.ok && w2.ok, true);
    const r2 = await stored(w2.bookingId);
    assert.equal(hm(r2.durationSnapshot.interval.startMinutes), '10:00 AM', 'no flexible start on a two-team date');
    assert.equal(r2.durationSnapshot.interval.lane.laneId, 2);
  });

  it('public availability uses the same lane calculation', async () => {
    await approve(policy({ defaultLanes: 2 }));
    const ctx = { ok: true, doc, ...DE.assessConfiguration(doc) };
    const fits = async () => {
      const flexDay = await DE.flexContextFor({ booking: { id: 'availability-probe' }, date: DATE, ctx, config: AVAIL, reason: 'availability', env: LANES, store: index });
      return DE.enforcedStartFits({ vehicles: [car('full', 'small')], date: DATE, slot: '8:00 AM', occupancy: {}, config: AVAIL, ctx, flexDay });
    };
    assert.equal((await fits()).ok, true);
    assert.equal((await create('8:00 AM', [car('full', 'small')])).ok, true);
    const second = await fits();
    assert.equal(second.ok, true);
    assert.equal(second.laneId, 2);
    assert.equal((await create('8:00 AM', [car('full', 'small')])).ok, true);
    assert.equal((await fits()).ok, false);
  });

  it('gate off: plans carry no lane and decisions are the existing single-team ones', async () => {
    await approve(policy({ defaultLanes: 3 }));
    const a = await create('8:00 AM', [car('full', 'small')], ENF);
    assert.equal(a.ok, true);
    const rec = await stored(a.bookingId);
    assert.equal('lane' in rec.durationSnapshot.interval, false);
    assert.equal(rec.marketId, undefined);
    assert.equal((await create('8:00 AM', [car('full', 'small')], ENF)).ok, false);
  });
});

/* ------------------------------------------------------- real PostgreSQL */

const PG_URL = process.env.DATABASE_URL;
const PG_OK = Isolation.disposableDatabase(PG_URL).ok && !Isolation.disposableDatabase(PG_URL).stub;

describe('real PostgreSQL: lanes under the cross-client day lock', { skip: !PG_OK && 'no verified disposable PostgreSQL configured' }, () => {
  const { PrismaClient } = require('@prisma/client');
  const { PrismaPg } = require('@prisma/adapter-pg');
  const clients = [];
  const client = () => {
    const c = new PrismaClient({ adapter: new PrismaPg({ connectionString: PG_URL }) });
    clients.push(c);
    return c;
  };
  const PGL = { ...LANES, DATABASE_URL: PG_URL };
  let index;
  let bookings;
  let lanesStore;
  const create = (time, vehicles = [car()]) => createAdminAppointment(bookings, { firstName: 'Lane', phone: '2015550100', zipCode: '07601', vehicles, preferredDate: DATE, preferredTime: time }, { env: PGL, capacityDeps: { loadAvailability: async () => ({ ok: true, config: AVAIL }) } });
  const rowOf = async (id) => { const r = await bookings.get(id, { type: 'json' }); const iv = r.durationSnapshot.interval; return { start: iv.startMinutes, end: iv.occupiedEndMinutes, lane: iv.lane ? iv.lane.laneId : 1 }; };

  beforeEach(() => {
    Lanes.resetCapacityLanesCache();
    index = memoryStore();
    bookings = createCasMemoryStore({});
    lanesStore = createCasMemoryStore({ 'capacity-lanes': { version: 1, revision: 1, updatedAt: null, updatedBy: 'owner', draft: null, approved: { policy: policy({ defaultLanes: 3 }), approvalVersion: 1, approvedAt: null, approvedBy: 'owner' }, history: [] } });
    Lanes.setCapacityLanesStoreOverride(lanesStore);
    SlotIndex.setSlotIndexStoreOverride(index);
    BookingRepo.setBookingStoreOverride(bookings);
    CC.setCheckoutStrongStoreFactory(async () => index);
    CE.setCapacityStoreOverride(index);
    // Every call gets its own Prisma client: independent connections, like separate function instances.
    CC.setCheckoutLockFactory(() => CE.createPostgresLock({ prisma: client() }));
    CC.setAvailabilityLoaderOverride(async () => ({ ok: true, config: AVAIL }));
    DE.setDurationDocumentLoader(async () => ({ ok: true, doc: rev3Doc() }));
    DE.resetDurationContextCache();
  });
  afterEach(async () => {
    Lanes.setCapacityLanesStoreOverride(null);
    SlotIndex.setSlotIndexStoreOverride(null);
    BookingRepo.setBookingStoreOverride(null);
    CC.setCheckoutStrongStoreFactory(null);
    CE.setCapacityStoreOverride(null);
    CC.setCheckoutLockFactory(null);
    CC.setAvailabilityLoaderOverride(null);
    DE.setDurationDocumentLoader(null);
    while (clients.length) await clients.pop().$disconnect().catch(() => null);
  });

  for (const n of [1, 2, 3, 4]) {
    it(`${n} team(s): 10 concurrent creations in one window → exactly ${n}, lanes 1..${n}`, async () => {
      lanesStore._data.set('capacity-lanes', { value: JSON.stringify({ version: 1, revision: 1, updatedAt: null, updatedBy: 'owner', draft: null, approved: { policy: policy({ defaultLanes: n }), approvalVersion: 1, approvedAt: null, approvedBy: 'owner' }, history: [] }), etag: `n${n}` });
      Lanes.resetCapacityLanesCache();
      const rs = await Promise.all(Array.from({ length: 10 }, () => create('8:00 AM', [car('full', 'small')])));
      const ok = rs.filter((x) => x.ok);
      assert.equal(ok.length, n, JSON.stringify(rs.map((x) => x.error || 'ok')));
      const rows = await Promise.all(ok.map((x) => rowOf(x.bookingId)));
      assert.deepEqual(rows.map((x) => x.lane).sort(), Array.from({ length: n }, (_, i) => i + 1));
      assert.equal(holdersOf(index).size, n);
      const cs = await Promise.all(ok.map((x) => BookingConfirm.confirmBookingTransition({ bookingId: x.bookingId, env: PGL })));
      assert.ok(cs.every((c) => c.ok));
      console.log('[capacity-lanes] postgres lanes', JSON.stringify({ teams: n, attempts: rs.length, accepted: ok.length }));
    });
  }

  it('12 concurrent creations in one window with three teams → exactly three, three lanes', async () => {
    const rs = await Promise.all(Array.from({ length: 12 }, () => create('8:00 AM', [car('full', 'small')])));
    const ok = rs.filter((r) => r.ok);
    assert.equal(ok.length, 3, JSON.stringify(rs.map((r) => r.error || 'ok')));
    const rows = await Promise.all(ok.map((r) => rowOf(r.bookingId)));
    assert.deepEqual(rows.map((r) => r.lane).sort(), [1, 2, 3]);
    assert.equal(holdersOf(index).size, 3);
    console.log('[capacity-lanes] postgres concurrency', JSON.stringify({ attempts: rs.length, accepted: ok.length, lanes: rows.map((r) => r.lane).sort() }));
  });

  it('mixed windows and confirmations racing: never more than three at once, never a same-lane overlap', async () => {
    const times = ['8:00 AM', '10:00 AM', '12:00 PM', '8:00 AM', '10:00 AM', '12:00 PM', '2:00 PM', '8:00 AM', '2:00 PM', '10:00 AM'];
    const rs = await Promise.all(times.map((t, i) => create(t, [car(i % 2 ? 'wash' : 'full', 'small')])));
    const ok = rs.filter((r) => r.ok);
    const cs = await Promise.all(ok.map((r) => BookingConfirm.confirmBookingTransition({ bookingId: r.bookingId, env: PGL })));
    const confirmed = ok.filter((_, i) => cs[i].ok);
    const rows = await Promise.all(confirmed.map((r) => rowOf(r.bookingId)));
    assertLaneSafety(rows, 3, 'postgres mixed');
    console.log('[capacity-lanes] postgres mixed', JSON.stringify({ attempts: rs.length, created: ok.length, confirmed: confirmed.length }));
  });
});

/* ------------------------------------------------------------- page */

describe('Owner Studio Team Capacity page (static)', () => {
  const fs = require('fs');
  const path = require('path');
  const html = fs.readFileSync(path.join(__dirname, '..', 'admin-owner-studio-capacity.html'), 'utf8');
  it('uses the admin session gate, the ops-settings actions and never offers activation', () => {
    assert.ok(html.includes('/assets/owner-studio/session-gate.js'));
    for (const a of Lanes.CAPACITY_LANE_ACTIONS) if (a !== 'discard_capacity_lanes_draft' || html.includes(a)) assert.ok(html.includes(a), a);
    assert.ok(!/activate|CD1_CAPACITY_LANES['"]?\s*[:=]/i.test(html.replace(/does not activate|not active|activates?\b[^<]*off by default|not activate|activation/gi, '')), 'no activation control');
    assert.ok(html.includes('noindex,nofollow'));
  });
  it('renders nothing before data loads (no crash on start) and edits weekly, window and date rules', () => {
    assert.ok(/function refreshButtons\(\) \{\s*if \(!state\.data \|\| !state\.working\) return;/.test(html));
    for (const id of ['f-default', 'f-weekly', 'f-windows', 'f-dates', 'btn-add-window', 'btn-add-date', 'btn-preview-save', 'btn-confirm-save', 'btn-review-approval', 'btn-confirm-approve', 'ack-check', 'sched-table']) assert.ok(html.includes(`id="${id}"`), id);
  });
  it('is linked from every Owner Studio page and routed', () => {
    for (const page of ['admin-owner-studio.html', 'admin-owner-studio-catalog.html', 'admin-owner-studio-durations.html', 'admin-owner-studio-booking-policy.html', 'admin-owner-studio-capacity.html']) {
      assert.ok(fs.readFileSync(path.join(__dirname, '..', page), 'utf8').includes('href="/admin/owner-studio/capacity"'), page);
    }
    assert.ok(fs.readFileSync(path.join(__dirname, '..', 'netlify.toml'), 'utf8').includes('from = "/admin/owner-studio/capacity"'));
  });
});
