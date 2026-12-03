'use strict';

/**
 * Flexible Arrival Start V1 (CD1_FLEXIBLE_ARRIVAL_START, default off).
 *
 * Unit: gate dependencies, earliest-start selection, working-hour and
 * arrival-window boundaries, disabled-mode plans identical to today.
 * Integration (in-memory index + CAS booking store + memory day lock): four
 * Wash Small in one day, mixed schedules, revenue against the catalog,
 * concurrency, existing confirmed / legacy appointments, unknown add-ons,
 * adjustment before confirmation, cancellation, expiry, rescheduling, gate
 * rollback and legacy (cell-counting) readers.
 * Real PostgreSQL (disposable database only): cross-client concurrency.
 *
 * Durations are the owner's draft revision 3 (Wash 60/75/90, Maintenance
 * 90/120/150, Interior 120/150/180, Premium Detail 180/210/240, Refresh
 * 240/270/300; setup + cleanup 30, travel 45; 08:00–17:00; one team). They are
 * test data only: nothing here reads or changes the stored draft.
 */

require('./helpers/availability-store').useDefaultAvailabilityStore();

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');

const Revenue = require('../netlify/lib/revenue-authoritative-confirm');
Revenue.settleAuthoritativeConfirmation = async () => {};

const Gates = require('../netlify/lib/booking-runtime-gates');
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
const { PRICING } = require('../netlify/lib/booking-price-catalog');
const { createAdminAppointment } = require('../netlify/lib/admin-booking-mutations');
const { createCasMemoryStore } = require('./helpers/cas-memory-store');

const DATE = '2099-06-16'; // Tuesday: 8:00, 10:00, 12:00, 2:00
const DATE2 = '2099-06-17'; // Wednesday
const NOW = Date.parse('2099-06-01T15:00:00.000Z');
const AVAIL = { version: 1, businessTimezone: 'America/New_York', weekendMode: 'legacy', supervisedEffectiveDate: null, dateOverrides: {} };
const ENF = { CD1_REQUEST_CAPACITY_MODE: 'atomic', CD1_CONFIRMED_CAPACITY_ENFORCEMENT: 'true', CD1_DURATION_ENFORCEMENT: 'enforce', DATABASE_URL: 'postgres://ci/db' };
const FLEX = { ...ENF, CD1_FLEXIBLE_ARRIVAL_START: 'enforce' };
const FLEX_EXP = { ...FLEX, CD1_REQUEST_EXPIRY: 'enforce' };

const REV3 = {
  wash: { small: 60, suv2: 75, suv3: 90 },
  maint: { small: 90, suv2: 120, suv3: 150 },
  interior: { small: 120, suv2: 150, suv3: 180 },
  full: { small: 180, suv2: 210, suv3: 240 },
  refresh: { small: 240, suv2: 270, suv3: 300 },
};

function rev3Doc(capacity = {}) {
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
        ...capacity,
      },
    },
  };
}

const car = (pkgId = 'wash', tierKey = 'small', addons = []) => ({ cat: 'cars', pkgId, tierKey, addons });
const ctxOf = (doc) => ({ ok: true, doc, ...DE.assessConfiguration(doc) });
const H = (label) => { const m = /^(\d+):(\d+) (AM|PM)$/.exec(label); let h = Number(m[1]) % 12; if (m[3] === 'PM') h += 12; return h * 60 + Number(m[2]); };
const hm = (min) => Flex.minutesLabel(min);
const price = (pkg, tier) => PRICING.cars.tiers[tier][pkg];

async function withEnv(vars, fn) {
  const keys = [...new Set([...Object.keys(FLEX_EXP), ...Object.keys(vars)])];
  const saved = {};
  for (const k of keys) { saved[k] = process.env[k]; delete process.env[k]; }
  Object.assign(process.env, vars);
  try { return await fn(); } finally {
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  }
}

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

const cellsOf = (store, id, date = DATE) => [...store.data.keys()].map(SlotIndex.parseSlotIndexKey)
  .filter((e) => e && String(e.bookingId) === id && e.state === 'booked' && e.slotDate === date)
  .map((e) => e.slotTime)
  .sort((a, b) => H(a) - H(b));

/** Every pair of exact intervals is disjoint. */
function assertNoOverlap(intervals, label = '') {
  const sorted = intervals.slice().sort((a, b) => a.start - b.start);
  for (let i = 1; i < sorted.length; i += 1) {
    assert.ok(sorted[i].start >= sorted[i - 1].end, `${label} overlap: ${JSON.stringify(sorted.map((x) => [hm(x.start), hm(x.end)]))}`);
  }
}

/* ------------------------------------------------------------------ gate */

describe('gate: default off; enforce only with duration enforcement', () => {
  it('unset → off; unknown values → off; no shadow', () => {
    assert.equal(Gates.resolveRuntimeGates({}).flexibleArrivalStart.effective, 'off');
    assert.equal(Flex.flexMode({}), 'off');
    const odd = Gates.resolveRuntimeGates({ CD1_FLEXIBLE_ARRIVAL_START: 'on' }).flexibleArrivalStart;
    assert.equal(odd.effective, 'off');
    assert.deepEqual(odd.blockers, ['unrecognized_mode']);
    assert.equal(Flex.flexMode({ CD1_FLEXIBLE_ARRIVAL_START: 'shadow' }), 'off');
  });

  it('enforce without effective duration enforcement resolves to off, with the blocker', () => {
    for (const env of [
      { CD1_FLEXIBLE_ARRIVAL_START: 'enforce' },
      { ...ENF, CD1_DURATION_ENFORCEMENT: 'shadow', CD1_FLEXIBLE_ARRIVAL_START: 'enforce' },
      { ...FLEX, CD1_CONFIRMED_CAPACITY_ENFORCEMENT: '' },
      { ...FLEX, DATABASE_URL: '' },
    ]) {
      const g = Gates.resolveRuntimeGates(env).flexibleArrivalStart;
      assert.equal(g.effective, 'off', JSON.stringify(env));
      assert.ok(g.blockers.includes('requires_duration_enforcement'));
    }
    assert.equal(Flex.flexMode(FLEX), 'enforce');
    assert.equal(Gates.ENV.flexibleArrivalStart, 'CD1_FLEXIBLE_ARRIVAL_START');
  });

  it('multi-team dates are unsupported', () => {
    const cap = rev3Doc().approved.capacity;
    assert.equal(Flex.dateSupportsFlex(cap, DATE, AVAIL), true);
    assert.equal(Flex.dateSupportsFlex({ ...cap, simultaneousTeams: 2 }, DATE, AVAIL), false);
    assert.equal(Flex.dateSupportsFlex({ ...cap, teamsByWeekday: { 2: 2 } }, DATE, AVAIL), false, 'Tuesday override');
    assert.equal(Flex.dateSupportsFlex(cap, DATE, { ...AVAIL, dateOverrides: { [DATE]: { enabled: true, capacity: 2 } } }), false);
  });
});

/* -------------------------------------------------------- start selection */

describe('earliest safe start (pure)', () => {
  const workday = { startMinutes: 480, endMinutes: 1020 };
  const cellsAt = (label) => (end) => ['8:00 AM', '10:00 AM', '12:00 PM', '2:00 PM', '4:00 PM'].filter((c) => H(c) >= label && H(c) < end);
  const holder = (id, start, end, cells) => ({ bookingId: id, cells: new Set(cells), booked: true, hasRecord: true, commitment: 'confirmed', exact: { start, end }, flex: true });
  const wash = { serviceMinutes: 60, prepCleanupMinutes: 30, travelBufferMinutes: 45 };

  it('takes the slot when free, otherwise the end of the previous job (5-minute grid)', () => {
    assert.deepEqual(Flex.chooseStart({ labelMinutes: 600, ...wash, workday, cellsAt: cellsAt(600), holders: [] }), { startMinutes: 600, delayMinutes: 0 });
    const prev = holder('A', 480, 615, ['8:00 AM', '10:00 AM']);
    assert.deepEqual(Flex.chooseStart({ labelMinutes: 600, ...wash, workday, cellsAt: cellsAt(600), holders: [prev] }), { startMinutes: 615, delayMinutes: 15 });
    const odd = holder('A', 480, 612, ['8:00 AM', '10:00 AM']);
    assert.equal(Flex.chooseStart({ labelMinutes: 600, ...wash, workday, cellsAt: cellsAt(600), holders: [odd] }).startMinutes, 615);
  });

  it('never more than 60 minutes after the slot', () => {
    const at60 = holder('A', 480, 660, ['8:00 AM', '10:00 AM']);
    assert.equal(Flex.chooseStart({ labelMinutes: 600, ...wash, workday, cellsAt: cellsAt(600), holders: [at60] }).delayMinutes, 60);
    const at65 = holder('A', 480, 665, ['8:00 AM', '10:00 AM']);
    assert.equal(Flex.chooseStart({ labelMinutes: 600, ...wash, workday, cellsAt: cellsAt(600), holders: [at65] }), null);
  });

  it('never after the end of the customer arrival window', () => {
    const prev = holder('A', 480, 645, ['8:00 AM', '10:00 AM']);
    assert.equal(Flex.chooseStart({ labelMinutes: 600, ...wash, workday, windowEndMinutes: 640, cellsAt: cellsAt(600), holders: [prev] }), null);
    assert.equal(Flex.chooseStart({ labelMinutes: 600, ...wash, workday, windowEndMinutes: 660, cellsAt: cellsAt(600), holders: [prev] }).startMinutes, 645);
    assert.equal(Flex.windowEndFor('10:00-13:00'), 780);
    assert.equal(Flex.windowEndFor('anytime'), null);
  });

  it('the service must finish by the end of the workday (travel may run past it)', () => {
    const interior = { serviceMinutes: 120, prepCleanupMinutes: 30, travelBufferMinutes: 45 };
    const ends1430 = holder('A', 720, 870, ['12:00 PM', '2:00 PM']);
    assert.equal(Flex.chooseStart({ labelMinutes: 840, ...interior, workday, cellsAt: cellsAt(840), holders: [ends1430] }).startMinutes, 870, '14:30 + 150 = 17:00 exactly');
    const ends1435 = holder('A', 720, 875, ['12:00 PM', '2:00 PM']);
    assert.equal(Flex.chooseStart({ labelMinutes: 840, ...interior, workday, cellsAt: cellsAt(840), holders: [ends1435] }), null);
  });

  it('a holder without a trusted exact interval blocks every cell it holds', () => {
    const legacy = { bookingId: 'L', cells: new Set(['10:00 AM']), booked: true, hasRecord: true, commitment: 'confirmed', exact: null, flex: false };
    assert.equal(Flex.chooseStart({ labelMinutes: 600, ...wash, workday, cellsAt: cellsAt(600), holders: [legacy] }), null);
    assert.equal(Flex.chooseStart({ labelMinutes: 480, ...wash, workday, cellsAt: cellsAt(480), holders: [legacy] }), null, '8:00 Wash reaches the 10:00 cell');
  });

  it('confirmation counts only confirmed holders', () => {
    const pending = { ...holder('P', 480, 615, ['8:00 AM', '10:00 AM']), commitment: 'requested' };
    assert.equal(Flex.chooseStart({ labelMinutes: 600, ...wash, workday, cellsAt: cellsAt(600), holders: [pending], counts: Flex.COUNTS.confirmed }).startMinutes, 600);
    assert.equal(Flex.chooseStart({ labelMinutes: 600, ...wash, workday, cellsAt: cellsAt(600), holders: [pending], counts: Flex.COUNTS.all }).startMinutes, 615);
  });
});

/* --------------------------------------------------------- disabled mode */

describe('disabled mode: plans are exactly the existing ones', () => {
  it('no flex context → slot start, no marker, cells from the slot', () => {
    const doc = rev3Doc();
    for (const [pkg, tier] of [['wash', 'small'], ['full', 'suv2'], ['interior', 'suv3'], ['refresh', 'small']]) {
      for (const t of ['8:00 AM', '10:00 AM', '12:00 PM']) {
        const p = DE.planEnforcedOccupancy({ booking: { id: 'X', vehicles: [car(pkg, tier)] }, date: DATE, startTime: t, config: AVAIL, ctx: ctxOf(doc), reason: 'checkout', nowIso: '2099-06-01T15:00:00.000Z' });
        if (!p.ok) { assert.equal(p.error, 'outside_working_hours'); continue; }
        assert.equal(p.durationSnapshot.interval.startMinutes, H(t));
        assert.equal('flex' in p.durationSnapshot.interval, false);
        const end = H(t) + REV3[pkg][tier] + 75;
        assert.deepEqual(p.cells, ['8:00 AM', '10:00 AM', '12:00 PM', '2:00 PM', '4:00 PM'].filter((c) => H(c) >= H(t) && H(c) < end));
      }
    }
  });

  it('the flexible context is null unless the gate is effective', async () => {
    const ctx = ctxOf(rev3Doc());
    assert.equal(await DE.flexContextFor({ booking: { id: 'X' }, date: DATE, ctx, config: AVAIL, reason: 'checkout', env: ENF, store: memoryStore() }), null);
    assert.equal(await DE.flexContextFor({ booking: { id: 'X' }, date: DATE, ctx, config: AVAIL, reason: 'checkout', env: { CD1_FLEXIBLE_ARRIVAL_START: 'enforce' }, store: memoryStore() }), null);
    const on = await DE.flexContextFor({ booking: { id: 'X' }, date: DATE, ctx, config: AVAIL, reason: 'checkout', env: FLEX, store: memoryStore() });
    assert.deepEqual(on.holders, []);
  });
});

/* ------------------------------------------------------------ integration */

describe('integration: flexible start through every capacity writer', () => {
  let index;
  let bookings;
  let doc;
  const capacityDeps = () => ({ loadAvailability: async () => ({ ok: true, config: AVAIL }) });
  const create = (time, vehicles = [car()], env = FLEX, extra = {}) => createAdminAppointment(bookings, { firstName: 'Flex', phone: '2015550100', zipCode: '07601', vehicles, preferredDate: DATE, preferredTime: time, ...extra }, { env, capacityDeps: capacityDeps() });
  const confirm = (id, env = FLEX) => BookingConfirm.confirmBookingTransition({ bookingId: id, env });
  const stored = (id) => bookings.get(id, { type: 'json' });
  const ivOf = async (id) => { const r = await stored(id); const iv = r.durationSnapshot.interval; return { start: iv.startMinutes, end: iv.occupiedEndMinutes, iv, rec: r }; };
  const seed = (b) => bookings._data.set(b.id, { value: JSON.stringify(b), etag: `seed-${b.id}` });

  /** A pending request planned and reserved the way checkout does it (reason checkout). */
  async function request(id, time, vehicles, env = FLEX, extra = {}) {
    const base = { id, preferredDate: DATE, preferredTime: time, isDraft: false, kind: 'booking', vehicles, appointmentStatus: 'pending_review', jobStatus: 'pending_review', status: 'Pending Review', bookingVersion: 1, ...extra };
    const ctx = ctxOf(doc);
    const flex = await DE.flexContextFor({ booking: base, date: DATE, ctx, config: AVAIL, reason: 'checkout', env });
    const plan = DE.planEnforcedOccupancy({ booking: base, date: DATE, startTime: time, config: AVAIL, ctx, reason: 'checkout', flex });
    if (!plan.ok) return plan;
    const rec = { ...base, ...DE.planFields(plan) };
    const r = await CC.reserveFinal(rec, NOW, { env, config: DE.capacityConfig(AVAIL) });
    if (r.ok) seed(rec);
    return { ...r, rec };
  }

  beforeEach(() => {
    index = memoryStore();
    bookings = createCasMemoryStore({});
    doc = rev3Doc();
    SlotIndex.setSlotIndexStoreOverride(index);
    BookingRepo.setBookingStoreOverride(bookings);
    CC.setCheckoutStrongStoreFactory(async () => index);
    const lock = CE.createMemoryLock();
    CC.setCheckoutLockFactory(() => lock);
    CC.setAvailabilityLoaderOverride(async () => ({ ok: true, config: AVAIL }));
    require('../netlify/lib/ops-config').setAvailabilityStoreOverride(createCasMemoryStore({}));
    DE.setDurationDocumentLoader(async () => ({ ok: true, doc }));
    CE.setCapacityStoreOverride(index);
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
  });

  async function bookAndConfirm(list, env = FLEX) {
    const out = [];
    for (const [time, vehicles] of list) {
      const r = await create(time, vehicles, env);
      if (!r.ok) { out.push({ ok: false, time, error: r.error, statusCode: r.statusCode }); continue; }
      const c = await confirm(r.bookingId, env);
      out.push({ ok: !!c.ok, time, id: r.bookingId, error: c.ok ? null : c.error });
    }
    return out;
  }

  it('four Wash Small in one day: 8:00, 10:15, 12:30, 2:45 (today: two)', async () => {
    const rs = await bookAndConfirm(['8:00 AM', '10:00 AM', '12:00 PM', '2:00 PM'].map((t) => [t, [car('wash', 'small')]]));
    assert.deepEqual(rs.map((r) => r.ok), [true, true, true, true], JSON.stringify(rs));
    const ivs = await Promise.all(rs.map((r) => ivOf(r.id)));
    assert.deepEqual(ivs.map((x) => hm(x.start)), ['8:00 AM', '10:15 AM', '12:30 PM', '2:45 PM']);
    assert.deepEqual(ivs.map((x) => x.iv.flex.delayMinutes), [0, 15, 30, 45]);
    assert.deepEqual(ivs.map((x) => x.iv.startTime), ['8:00 AM', '10:00 AM', '12:00 PM', '2:00 PM'], 'the operational slot is unchanged');
    assert.equal(ivs[3].iv.completionMinutes, H('4:15 PM'));
    assertNoOverlap(ivs);
    for (const x of ivs) assert.equal(x.rec.appointmentStatus, 'confirmed');
    // Cells stay conservative: from the slot to the end of the exact interval.
    assert.deepEqual(cellsOf(index, rs[1].id), ['10:00 AM', '12:00 PM']);
    // Revenue from the authoritative catalog.
    assert.equal(4 * price('wash', 'small'), 500);

    // Same day without the flexible gate: two.
    index.data.clear(); bookings._data.clear();
    const off = await bookAndConfirm(['8:00 AM', '10:00 AM', '12:00 PM', '2:00 PM'].map((t) => [t, [car('wash', 'small')]]), ENF);
    assert.deepEqual(off.map((r) => r.ok), [true, false, true, false]);
  });

  it('mixed schedules (Premium, Interior, Maintenance, Wash) and catalog revenue', async () => {
    const cases = [
      { name: '3 Wash Small + Maintenance Small', list: [['8:00 AM', 'wash', 'small'], ['10:00 AM', 'wash', 'small'], ['12:00 PM', 'wash', 'small'], ['2:00 PM', 'maint', 'small']], jobs: 4, revenue: 535, offJobs: 2 },
      { name: 'Premium SUV 2 + 2 Wash Small', list: [['8:00 AM', 'full', 'suv2'], ['12:00 PM', 'wash', 'small'], ['2:00 PM', 'wash', 'small']], jobs: 3, revenue: 535, offJobs: 2 },
      { name: 'Premium SUV 2 + Interior SUV 2', list: [['8:00 AM', 'full', 'suv2'], ['12:00 PM', 'interior', 'suv2']], jobs: 2, revenue: 510, offJobs: 1 },
      { name: 'Interior Small + Premium Small', list: [['8:00 AM', 'interior', 'small'], ['12:00 PM', 'full', 'small']], jobs: 2, revenue: 450, offJobs: 2 },
      { name: 'Maintenance Small + Maintenance SUV 2 + Wash SUV 2', list: [['8:00 AM', 'maint', 'small'], ['10:00 AM', 'maint', 'suv2'], ['2:00 PM', 'wash', 'suv2']], jobs: 3, revenue: 500, offJobs: 2 },
    ];
    const report = [];
    for (const c of cases) {
      for (const [env, key] of [[FLEX, 'on'], [ENF, 'off']]) {
        index.data.clear(); bookings._data.clear();
        const rs = await bookAndConfirm(c.list.map(([t, p, k]) => [t, [car(p, k)]]), env);
        const okIdx = rs.map((r, i) => (r.ok ? i : -1)).filter((i) => i >= 0);
        const revenue = okIdx.reduce((n, i) => n + price(c.list[i][1], c.list[i][2]), 0);
        const ivs = await Promise.all(rs.filter((r) => r.ok).map((r) => ivOf(r.id)));
        assertNoOverlap(ivs, c.name);
        report.push({ name: c.name, gate: key, jobs: okIdx.length, revenue, starts: ivs.map((x) => hm(x.start)) });
        if (key === 'on') {
          assert.equal(okIdx.length, c.jobs, `${c.name}: ${JSON.stringify(rs)}`);
          assert.equal(revenue, c.revenue, c.name);
        } else {
          assert.equal(okIdx.length, c.offJobs, `${c.name} (gate off): ${JSON.stringify(rs)}`);
        }
      }
    }
    console.log('[flexible-arrival-start] mixed schedules', JSON.stringify(report));
  });

  it('concurrent creations: never two overlapping intervals, at most four jobs', async () => {
    const times = ['8:00 AM', '10:00 AM', '12:00 PM', '2:00 PM', '8:00 AM', '10:00 AM', '12:00 PM', '2:00 PM'];
    const rs = await Promise.all(times.map((t) => create(t, [car('wash', 'small')])));
    const ok = rs.filter((r) => r.ok);
    assert.ok(ok.length >= 1 && ok.length <= 4, JSON.stringify(rs.map((r) => r.error || 'ok')));
    const ivs = await Promise.all(ok.map((r) => ivOf(r.bookingId)));
    assertNoOverlap(ivs, 'concurrent');
    const holders = new Set([...index.data.keys()].map(SlotIndex.parseSlotIndexKey).filter(Boolean).map((e) => e.bookingId));
    assert.equal(holders.size, ok.length, 'no orphan keys from the losers');
    // Concurrent confirmations of all of them: still disjoint.
    const cs = await Promise.all(ok.map((r) => confirm(r.bookingId)));
    const confirmedIvs = await Promise.all(ok.filter((_, i) => cs[i].ok).map((r) => ivOf(r.bookingId)));
    assertNoOverlap(confirmedIvs, 'concurrent confirmations');
  });

  it('an existing legacy confirmed appointment stays conservatively protected', async () => {
    const legacy = { id: 'CD1-LEG', preferredDate: DATE, preferredTime: '8:00 AM', isDraft: false, kind: 'booking', vehicles: [car('wash', 'small')], appointmentDurationMinutes: 240, appointmentStatus: 'confirmed', jobStatus: 'confirmed', status: 'Confirmed', bookingVersion: 1, appointmentSchedule: { multiDay: false, extendedAppointment: true, days: [{ date: DATE, slots: ['8:00 AM', '10:00 AM'] }] } };
    seed(legacy);
    await SlotIndex.reserveBookedSpan(legacy, NOW, { config: AVAIL });
    const r = await create('10:00 AM', [car('wash', 'small')]);
    assert.equal(r.ok, false, 'its cells count in full: no flexible start next to an unknown interval');
    assert.equal(r.statusCode, 409);
    const next = await create('12:00 PM', [car('wash', 'small')]);
    assert.equal(next.ok, true);
    assert.equal((await ivOf(next.bookingId)).iv.flex.delayMinutes, 0);
    assert.deepEqual(cellsOf(index, legacy.id), ['8:00 AM', '10:00 AM'], 'never touched');
  });

  it('a confirmed appointment reserved before the gate (no stamp) is never shared or moved', async () => {
    const a = await create('8:00 AM', [car('wash', 'small')], ENF);
    assert.equal((await confirm(a.bookingId, ENF)).ok, true);
    const before = await stored(a.bookingId);
    assert.equal('flex' in before.durationSnapshot.interval, false);
    const r = await create('10:00 AM', [car('wash', 'small')]);
    assert.equal(r.statusCode, 409, 'conservative: its exact interval was never stamped under the lock');
    assert.deepEqual(await stored(a.bookingId), before, 'the existing appointment is unchanged');
  });

  it('existing confirmed flexible appointments are never moved (cancellation of an earlier job)', async () => {
    const rs = await bookAndConfirm([['8:00 AM', [car('wash', 'small')]], ['10:00 AM', [car('wash', 'small')]], ['12:00 PM', [car('wash', 'small')]]]);
    assert.ok(rs.every((r) => r.ok));
    const second = await stored(rs[1].id);
    const third = await stored(rs[2].id);
    const first = await BookingRepo.getBookingRecord(rs[0].id);
    const c = await BookingRepo.commitBooking({ bookingId: rs[0].id, expectedBookingVersion: first.booking.bookingVersion, nextAggregate: { ...first.booking, appointmentStatus: 'cancelled', status: 'Cancelled', jobStatus: 'cancelled' } });
    assert.equal(c.ok, true);
    assert.deepEqual(cellsOf(index, rs[0].id), [], 'cancellation releases the cancelled job only');
    assert.deepEqual(await stored(rs[1].id), second, 'the 10:15 job keeps its planned start');
    assert.deepEqual(await stored(rs[2].id), third);
    // The freed 8:00 slot can be booked again.
    const again = await create('8:00 AM', [car('wash', 'small')]);
    assert.equal(again.ok, true, JSON.stringify(again));
  });

  it('unknown-duration add-on: the pending request holds its known minimum from a flexible start; confirmation keeps it until the end of the day', async () => {
    const a = await bookAndConfirm([['8:00 AM', [car('wash', 'small')]]]);
    const req = await request('CD1-UNK', '10:00 AM', [car('interior', 'small', [{ id: 'pethair' }])]);
    assert.equal(req.ok, true, JSON.stringify(req));
    let x = await ivOf('CD1-UNK');
    assert.equal(x.rec.durationSnapshot.source, 'owner_approved_minimum');
    assert.equal(hm(x.start), '10:15 AM');
    assert.equal(x.end, H('10:15 AM') + 120 + 75);
    const c = await confirm('CD1-UNK');
    assert.equal(c.ok, true, JSON.stringify(c));
    x = await ivOf('CD1-UNK');
    assert.equal(x.rec.durationSnapshot.source, 'unknown_until_day_end');
    assert.equal(hm(x.start), '10:15 AM', 'starts after the previous job, not inside its travel');
    assert.equal(x.end, H('5:00 PM'));
    assert.equal(x.rec.durationSnapshot.autoConfirmEligible, false);
    assert.equal((await create('2:00 PM', [car('wash', 'small')])).statusCode, 409, 'the rest of the day stays protected');
    assertNoOverlap([await ivOf(a[0].id), x]);
  });

  it('manual duration adjustment before confirmation keeps the planned start; confirmation keeps the owner duration', async () => {
    await bookAndConfirm([['8:00 AM', [car('wash', 'small')]]]);
    const req = await request('CD1-ADJ', '10:00 AM', [car('interior', 'small', [{ id: 'pethair' }])]);
    assert.equal(req.ok, true);
    const adj = await ADJ.adjustBookingDuration({ bookingId: 'CD1-ADJ', serviceMinutes: 150, apply: true, actor: 'owner', env: FLEX, nowMs: NOW, deps: capacityDeps() });
    assert.equal(adj.ok, true, JSON.stringify(adj));
    let x = await ivOf('CD1-ADJ');
    assert.equal(x.rec.durationSnapshot.source, 'owner_adjusted');
    assert.equal(hm(x.start), '10:15 AM');
    assert.equal(x.end, H('10:15 AM') + 150 + 75);
    assert.equal((await confirm('CD1-ADJ')).ok, true);
    x = await ivOf('CD1-ADJ');
    assert.equal(x.rec.durationSnapshot.source, 'owner_adjusted');
    assert.equal(hm(x.start), '10:15 AM');
    assert.deepEqual(cellsOf(index, 'CD1-ADJ'), ['10:00 AM', '12:00 PM'], 'ends 1:45 PM + travel = 2:30 PM? no: 10:15 + 225 = 2:00 PM');
    const after = await create('2:00 PM', [car('wash', 'small')]);
    assert.equal(after.ok, true, 'the next job follows the adjusted interval');
    assert.equal(hm((await ivOf(after.bookingId)).start), '2:00 PM');
  });

  it('adjustment that would overlap the next job is refused; nothing changes', async () => {
    const rs = await bookAndConfirm([['8:00 AM', [car('wash', 'small')]], ['10:00 AM', [car('wash', 'small')]]]);
    const before = await stored(rs[0].id);
    const adj = await ADJ.adjustBookingDuration({ bookingId: rs[0].id, serviceMinutes: 90, apply: true, actor: 'owner', env: FLEX, nowMs: NOW, deps: capacityDeps() });
    assert.equal(adj.ok, false);
    assert.equal(adj.error, 'capacity_conflict');
    assert.deepEqual(await stored(rs[0].id), before);
  });

  it('working-hour and arrival-window boundaries', async () => {
    // 12:00 Wash ends 2:15 PM: Interior Small at 2:00 PM starts 2:15, ends 4:45.
    await bookAndConfirm([['12:00 PM', [car('wash', 'small')]]]);
    const ok = await create('2:00 PM', [car('interior', 'small')]);
    assert.equal(ok.ok, true);
    assert.equal(hm((await ivOf(ok.bookingId)).iv.completionMinutes), '4:45 PM');
    index.data.clear(); bookings._data.clear();
    // Premium Small from 2:00 PM never fits (5:30 PM).
    const late = await create('2:00 PM', [car('full', 'small')]);
    assert.equal(late.ok, false);
    assert.equal(late.error, 'outside_working_hours');
    // More than 60 minutes after the slot: refused (Refresh Small 8:00 ends 11:15).
    index.data.clear(); bookings._data.clear();
    await bookAndConfirm([['8:00 AM', [car('refresh', 'small')]]]);
    const r = await create('10:00 AM', [car('wash', 'small')]);
    assert.equal(r.statusCode, 409);
    // Arrival window: a 10:00–1:00 window keeps the start inside 1:00 PM; 8:00–11:00 inside 11:00.
    const p = DE.planEnforcedOccupancy({
      booking: { id: 'W', vehicles: [car('wash', 'small')], preferredArrivalWindow: '08:00-11:00' },
      date: DATE, startTime: '10:00 AM', config: AVAIL, ctx: ctxOf(doc), reason: 'checkout',
      flex: { holders: [{ bookingId: 'A', cells: new Set(['8:00 AM', '10:00 AM']), booked: true, hasRecord: true, commitment: 'confirmed', exact: { start: 480, end: 650 }, flex: true }] },
    });
    assert.equal(p.durationSnapshot.interval.startMinutes, 650);
    assert.equal(p.durationSnapshot.interval.flex.arrivalWindow, '08:00-11:00');
    const p2 = DE.planEnforcedOccupancy({
      booking: { id: 'W', vehicles: [car('wash', 'small')], preferredArrivalWindow: '08:00-11:00' },
      date: DATE, startTime: '10:00 AM', config: AVAIL, ctx: ctxOf(doc), reason: 'checkout',
      flex: { holders: [{ bookingId: 'A', cells: new Set(['8:00 AM', '10:00 AM']), booked: true, hasRecord: true, commitment: 'confirmed', exact: { start: 480, end: 665 }, flex: true }] },
    });
    assert.equal(p2.durationSnapshot.interval.startMinutes, 600, 'no start after 11:00: the slot start stays and the capacity check refuses it');
  });

  it('expiry releases only the expired request; flexible neighbours are unchanged', async () => {
    await withEnv(FLEX_EXP, async () => {
      const rs = await bookAndConfirm([['8:00 AM', [car('wash', 'small')]]], FLEX_EXP);
      const req = await request('CD1-EXP', '10:00 AM', [car('wash', 'small')], FLEX_EXP, { requestExpiresAt: new Date(NOW - 1000).toISOString() });
      assert.equal(req.ok, true);
      const confirmedBefore = await stored(rs[0].id);
      const out = await RE.expireRequest({ bookingId: 'CD1-EXP', nowMs: NOW, env: FLEX_EXP });
      assert.equal(out.expired, true, JSON.stringify(out));
      assert.deepEqual(cellsOf(index, 'CD1-EXP'), []);
      assert.deepEqual(await stored(rs[0].id), confirmedBefore);
      const next = await create('10:00 AM', [car('wash', 'small')], FLEX_EXP);
      assert.equal(next.ok, true);
      assert.equal(hm((await ivOf(next.bookingId)).start), '10:15 AM');
    });
  });

  it('rescheduling: a new slot gets a new planned start; the old cells are released', async () => {
    await withEnv(FLEX, async () => {
      const rs = await bookAndConfirm([['8:00 AM', [car('wash', 'small')]], ['10:00 AM', [car('wash', 'small')]]]);
      const BC = require('../netlify/lib/booking-commands');
      const rec = await stored(rs[1].id);
      const moved = await BC.applyAuthoritativeReschedule({ booking: rec, requestedDate: DATE, requestedTime: '2:00 PM' });
      assert.equal(moved.ok, true, JSON.stringify(moved).slice(0, 400));
      const x = await ivOf(rs[1].id);
      assert.equal(x.iv.startTime, '2:00 PM');
      assert.equal(hm(x.start), '2:00 PM', 'nothing before it at 2:00');
      assert.deepEqual(cellsOf(index, rs[1].id), ['2:00 PM', '4:00 PM']);
      assert.equal(x.rec.appointmentStatus === 'confirmed' || x.rec.status === 'Rescheduled', true);
      const back = await create('10:00 AM', [car('wash', 'small')]);
      assert.equal(back.ok, true, 'the old slot is free again (starts 10:15 after the 8:00 job)');
    });
  });

  it('rollback: gate off keeps every flexible reservation, its start and its full occupancy', async () => {
    const rs = await bookAndConfirm(['8:00 AM', '10:00 AM'].map((t) => [t, [car('wash', 'small')]]));
    assert.ok(rs.every((r) => r.ok));
    const pending = await request('CD1-RB', '12:00 PM', [car('wash', 'small')]);
    assert.equal(pending.ok, true);
    assert.equal(hm((await ivOf('CD1-RB')).start), '12:30 PM');
    const snapshot = async () => Promise.all([rs[0].id, rs[1].id].map(stored));
    const before = await snapshot();

    // Gate off (duration enforcement still on): no new flexible plan.
    const blocked = await create('12:00 PM', [car('wash', 'small')], ENF);
    assert.equal(blocked.statusCode, 409, 'the 12:00 cell is held by the 10:15 job tail and the pending request');
    // The pending flexible request is confirmed at its planned start.
    const c = await confirm('CD1-RB', ENF);
    assert.equal(c.ok, true, JSON.stringify(c));
    assert.equal(hm((await ivOf('CD1-RB')).start), '12:30 PM');
    // An adjustment keeps the planned start too.
    const adj = await ADJ.adjustBookingDuration({ bookingId: rs[1].id, serviceMinutes: 45, apply: true, actor: 'owner', env: ENF, nowMs: NOW, deps: capacityDeps() });
    assert.equal(adj.ok, true, JSON.stringify(adj));
    assert.equal(hm((await ivOf(rs[1].id)).start), '10:15 AM');
    assert.deepEqual((await snapshot())[0], before[0]);

    // Duration enforcement off as well (full rollback): the cells alone keep
    // every flexible interval protected for cell-counting code.
    const legacy = await create('2:00 PM', [car('wash', 'small')], { CD1_REQUEST_CAPACITY_MODE: 'atomic', CD1_CONFIRMED_CAPACITY_ENFORCEMENT: 'true', DATABASE_URL: 'postgres://ci/db' });
    assert.equal(legacy.ok, false, 'the 2:00 cell is held by the 12:30 job (ends 2:45 PM)');
  });

  it('legacy readers: any slot start overlapping a flexible interval finds a held cell', async () => {
    const rs = await bookAndConfirm(['8:00 AM', '10:00 AM', '12:00 PM', '2:00 PM'].map((t, i) => [t, [car(i === 3 ? 'maint' : 'wash', 'small')]]));
    assert.ok(rs.every((r) => r.ok));
    const ivs = await Promise.all(rs.map((r) => ivOf(r.id)));
    const held = new Set([...index.data.keys()].map(SlotIndex.parseSlotIndexKey).filter((e) => e && e.state === 'booked').map((e) => e.slotTime));
    for (const slot of ['8:00 AM', '10:00 AM', '12:00 PM', '2:00 PM', '4:00 PM']) {
      for (const minutes of [60, 90, 135, 180, 300]) {
        const legacy = { start: H(slot), end: H(slot) + minutes };
        const overlapsAny = ivs.some((x) => x.start < legacy.end && legacy.start < x.end);
        if (overlapsAny) assert.ok(held.has(slot), `${slot} overlaps a flexible job but its cell is free`);
      }
    }
    // The engine reader reports the exact planned starts.
    CE.setCapacityBookingReaderOverride(async (ids) => new Map(await Promise.all(ids.map(async (id) => [id, await stored(id)]))));
    const occ = await CE.readDayOccupancy(DATE, { nowMs: NOW, store: index, capacity: doc.approved.capacity });
    assert.equal(occ.ok, true);
    assert.deepEqual(occ.occupants.map((o) => hm(o.startMinutes)), ['8:00 AM', '10:15 AM', '12:30 PM', '2:45 PM']);
  });

  it('admin list projection shows the planned operational start only when it trails the slot', async () => {
    const rs = await bookAndConfirm(['8:00 AM', '10:00 AM'].map((t) => [t, [car('wash', 'small')]]));
    const { projectJobForAdminList } = require('../netlify/lib/ops-workflow');
    assert.equal(projectJobForAdminList(await stored(rs[0].id)).plannedOperationalStart, '');
    assert.equal(projectJobForAdminList(await stored(rs[1].id)).plannedOperationalStart, '10:15 AM');
    assert.equal(Flex.plannedStartSummary(await stored(rs[1].id)).delayMinutes, 15);
  });

  it('multi-team date: no flexible start', async () => {
    doc = rev3Doc({ simultaneousTeams: 2 });
    DE.resetDurationContextCache();
    const rs = await bookAndConfirm(['8:00 AM', '10:00 AM'].map((t) => [t, [car('wash', 'small')]]));
    assert.equal('flex' in (await ivOf(rs[0].id)).iv, false);
    assert.equal(rs[1].ok, false);
  });
});

/* ----------------------------------------------------------- handlers */

describe('real handlers: checkout and public availability with the gate on', () => {
  const SUBMIT_PATH = require.resolve('../netlify/functions/submit-booking');
  const AVAIL_PATH = require.resolve('../netlify/functions/booking-availability');
  const { setOpsStoreOverride } = require('../netlify/lib/ops-db');
  const KEYS = ['DRAFT_TOKEN_SECRET', 'ADMIN_EMAIL', 'RESEND_API_KEY', 'TWILIO_SEND_ENABLED', 'CONTEXT', 'NETLIFY_DEV', 'STRIPE_SECRET_KEY', 'SLOT_INDEX_READS', ...Object.keys(FLEX_EXP)];
  const saved = {};
  const originalFetch = globalThis.fetch;
  let submit;
  let avail;
  let index;
  let bookings;
  let doc;
  const HDATE = '2099-09-15'; // Tuesday (availability-only tests)
  // Checkout tests: an open Tuesday chosen per run. The checkout duplicate
  // lookup reads the shared Postgres mirror, which keeps earlier runs'
  // bookings when a local database is reused.
  const CDATE = (() => {
    const { slotsForDate } = require('../netlify/lib/operational-availability');
    for (;;) {
      const d = new Date(Date.UTC(2099, 8, 15) + 7 * 86400000 * Math.floor(Math.random() * 400)).toISOString().slice(0, 10);
      if (slotsForDate(d, AVAIL).length === 4) return d;
    }
  })();

  function bookingStore() {
    const data = new Map();
    return {
      data,
      async get(key) { return data.has(key) ? JSON.parse(JSON.stringify(data.get(key))) : null; },
      async getWithMetadata(key) { return data.has(key) ? { data: JSON.parse(JSON.stringify(data.get(key))), etag: 'e' } : null; },
      async setJSON(key, value) { data.set(key, JSON.parse(JSON.stringify(value))); return { modified: true }; },
      async list() { return { blobs: [...data.keys()].map((key) => ({ key })) }; },
    };
  }
  const payload = (phone, email, time, window, overrides = {}) => ({
    firstName: 'Flex', lastName: 'Customer', phone, email,
    address: '1 Main St, Newark, NJ', zipCode: '07102',
    preferredDate: CDATE, preferredTime: time, preferredArrivalWindow: window, scheduleFlexibility: 'exact',
    vehicle: '2024 Honda Civic', vehicleCategory: 'cars', vehicleTier: 'Small Car', package: 'Wash', packageId: 'wash',
    vehicles: [{ vehicleId: 'vehicle-1', cat: 'cars', pkgId: 'wash', pkgName: 'Wash', tierKey: 'small', tierLabel: 'Small Car', vehicleLabel: '2024 Honda Civic', addons: [], addonTotal: 0, basePrice: 125, subtotal: 125 }],
    totalPrice: 125, travelFeeAmount: 0, zoneSurcharge: 0, paymentMethod: '', paymentMethodPreference: 'card_onsite',
    cardOnFileRequired: false, acceptedCardOnFilePolicy: false, acceptedBookingPolicy: true, policyVersion: '2026-08-booking-request',
    ...overrides,
  });
  async function post(body) {
    const response = await submit.handler({ httpMethod: 'POST', headers: { 'x-nf-client-connection-ip': '203.0.113.93' }, body: JSON.stringify(body) });
    return { status: response.statusCode, body: JSON.parse(response.body) };
  }
  async function get(q) {
    const response = await avail.handler({ httpMethod: 'GET', headers: { 'x-nf-client-connection-ip': '203.0.113.94' }, queryStringParameters: q });
    return { status: response.statusCode, body: JSON.parse(response.body) };
  }
  const services = JSON.stringify([{ cat: 'cars', pkgId: 'wash', tierKey: 'small', addons: [] }]);

  beforeEach(() => {
    for (const k of KEYS) saved[k] = process.env[k];
    for (const k of Object.keys(FLEX_EXP)) delete process.env[k];
    Object.assign(process.env, FLEX);
    process.env.DRAFT_TOKEN_SECRET = 'c'.repeat(40);
    process.env.ADMIN_EMAIL = '';
    process.env.RESEND_API_KEY = '';
    process.env.TWILIO_SEND_ENABLED = 'false';
    process.env.CONTEXT = 'deploy-preview';
    delete process.env.NETLIFY_DEV;
    delete process.env.STRIPE_SECRET_KEY;
    delete process.env.SLOT_INDEX_READS;
    delete require.cache[SUBMIT_PATH];
    delete require.cache[AVAIL_PATH];
    submit = require('../netlify/functions/submit-booking');
    avail = require('../netlify/functions/booking-availability');
    globalThis.fetch = async () => { throw new Error('unexpected_external_call'); };
    bookings = bookingStore();
    index = memoryStore();
    doc = rev3Doc();
    submit.__test.setBlobsStoreOverride(async () => bookings);
    const ops = { get: (k) => bookings.get(k), getWithMetadata: (k) => bookings.getWithMetadata(k), setJSON: (k, v) => bookings.setJSON(k, v), list: () => bookings.list() };
    setOpsStoreOverride(ops);
    BookingRepo.setBookingStoreOverride(ops);
    SlotIndex.setSlotIndexStoreOverride(index);
    CC.setCheckoutStrongStoreFactory(async () => index);
    CE.setCapacityStoreOverride(index);
    const lock = CE.createMemoryLock();
    CC.setCheckoutLockFactory(() => lock);
    DE.setDurationDocumentLoader(async () => ({ ok: true, doc }));
    DE.resetDurationContextCache();
  });
  afterEach(() => {
    globalThis.fetch = originalFetch;
    submit.__test.setBlobsStoreOverride(null);
    setOpsStoreOverride(null);
    BookingRepo.setBookingStoreOverride(null);
    SlotIndex.setSlotIndexStoreOverride(null);
    CC.setCheckoutStrongStoreFactory(null);
    CE.setCapacityStoreOverride(null);
    CC.setCheckoutLockFactory(null);
    DE.setDurationDocumentLoader(null);
    for (const k of KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
  });

  it('four Wash Small requests through checkout (draft + finalize) in four arrival windows', async () => {
    const windows = [['8:00 AM', '08:00-11:00'], ['10:00 AM', '10:00-13:00'], ['12:00 PM', '12:00-15:00'], ['2:00 PM', '14:00-17:00']];
    const ids = [];
    for (const [i, [time, window]] of windows.entries()) {
      const phone = `201555070${i}`;
      const email = `flex${i}@example.com`;
      const d = await post(payload(phone, email, time, window, { isDraft: true }));
      assert.equal(d.status, 200, JSON.stringify(d.body));
      const f = await post(payload(phone, email, time, window, { draftBookingId: d.body.id, draftSaveToken: d.body.draftSaveToken }));
      assert.equal(f.status, 200, JSON.stringify(f.body));
      ids.push(d.body.id);
    }
    const recs = ids.map((id) => [...bookings.data.values()].find((b) => b && b.id === id && b.isDraft === false));
    assert.deepEqual(recs.map((r) => r.preferredTime), ['8:00 AM', '10:00 AM', '12:00 PM', '2:00 PM']);
    assert.deepEqual(recs.map((r) => r.preferredArrivalWindow), windows.map((w) => w[1]), 'customer windows unchanged');
    assert.deepEqual(recs.map((r) => hm(r.durationSnapshot.interval.startMinutes)), ['8:00 AM', '10:15 AM', '12:30 PM', '2:45 PM']);
    assertNoOverlap(recs.map((r) => ({ start: r.durationSnapshot.interval.startMinutes, end: r.durationSnapshot.interval.occupiedEndMinutes })));
  });

  it('public availability offers the 10:00 window after an 8:00 Wash only with the gate on', async () => {
    const d = await post(payload('2015550710', 'flexa@example.com', '8:00 AM', '08:00-11:00', { isDraft: true }));
    const f = await post(payload('2015550710', 'flexa@example.com', '8:00 AM', '08:00-11:00', { draftBookingId: d.body.id, draftSaveToken: d.body.draftSaveToken }));
    assert.equal(f.status, 200, JSON.stringify(f.body));
    const sel = await get({ action: 'selection', preferredDate: CDATE, preferredArrivalWindow: '10:00-13:00', services });
    assert.equal(sel.status, 200);
    assert.equal(sel.body.available, true, JSON.stringify(sel.body));
    assert.equal(sel.body.preferredTime, '10:00 AM');
    const chk = await get({ action: 'check_slot', preferredDate: CDATE, preferredTime: '10:00 AM', services });
    assert.equal(chk.body.available, true, JSON.stringify(chk.body));
    const near = await get({ action: 'nearby', fromDate: CDATE, services, limit: '8' });
    assert.ok(near.body.openings.some((o) => o.preferredDate === CDATE && o.preferredTime === '10:00 AM'), JSON.stringify(near.body));

    process.env.CD1_FLEXIBLE_ARRIVAL_START = 'off';
    const off = await get({ action: 'check_slot', preferredDate: CDATE, preferredTime: '10:00 AM', services });
    assert.equal(off.body.available, false, 'gate off: unchanged calendar');
  });

  /* ---- nearby availability under representative occupancy and latency ---- */

  const weekdaysFrom = (iso, n) => {
    const out = [];
    const d = new Date(`${iso}T12:00:00Z`);
    while (out.length < n) {
      const dow = d.getUTCDay();
      if (dow !== 0 && dow !== 6) out.push(d.toISOString().slice(0, 10));
      d.setUTCDate(d.getUTCDate() + 1);
    }
    return out;
  };

  /** A confirmed 8:00 Wash Small with a flexible plan, its cells and its stamp. */
  async function seedFlexWash(date, id) {
    const base = { id, preferredDate: date, preferredTime: '8:00 AM', isDraft: false, kind: 'booking', vehicles: [car('wash', 'small')], appointmentStatus: 'confirmed', jobStatus: 'confirmed', status: 'Confirmed', bookingVersion: 1 };
    const plan = DE.planEnforcedOccupancy({ booking: base, date, startTime: '8:00 AM', config: AVAIL, ctx: ctxOf(doc), reason: 'admin_create', flex: { holders: [] } });
    const rec = { ...base, ...DE.planFields(plan) };
    bookings.data.set(id, rec);
    await SlotIndex.reserveBookedSpan(rec, NOW, { config: AVAIL });
    await index.setJSON(Flex.stampKey(date, id), { start: rec.durationSnapshot.interval.startMinutes, end: rec.durationSnapshot.interval.occupiedEndMinutes });
    return rec;
  }

  /** Adds latency to every index / booking read and records concurrency. */
  function instrument({ latencyMs = 15, failIds = new Set() } = {}) {
    const stats = { inFlight: 0, maxInFlight: 0, recordReads: [], indexGets: 0 };
    const wrap = (fn) => async (...args) => {
      stats.inFlight += 1;
      stats.maxInFlight = Math.max(stats.maxInFlight, stats.inFlight);
      try { await new Promise((r) => setTimeout(r, latencyMs)); return await fn(...args); } finally { stats.inFlight -= 1; }
    };
    const idxGet = index.get.bind(index);
    index.get = wrap(async (key, opts) => { stats.indexGets += 1; return idxGet(key, opts); });
    const recGet = bookings.getWithMetadata.bind(bookings);
    bookings.getWithMetadata = wrap(async (key) => {
      stats.recordReads.push(String(key));
      if (failIds.has(String(key))) throw new Error('simulated_read_failure');
      return recGet(key);
    });
    const recGet2 = bookings.get.bind(bookings);
    bookings.get = wrap(async (key) => {
      stats.recordReads.push(String(key));
      if (failIds.has(String(key))) throw new Error('simulated_read_failure');
      return recGet2(key);
    });
    return stats;
  }

  it('nearby: bounded concurrent reads, early stop, deterministic openings', async () => {
    const days = weekdaysFrom(HDATE, 20);
    for (const [i, date] of days.entries()) await seedFlexWash(date, `CD1-FXN${i}`);
    const stats = instrument();
    const started = Date.now();
    const r1 = await get({ action: 'nearby', fromDate: HDATE, services, limit: '6', horizonDays: '28' });
    const ms = Date.now() - started;
    assert.equal(r1.status, 200, JSON.stringify(r1.body));
    const got = r1.body.openings.map((o) => `${o.preferredDate} ${o.preferredTime}`);
    assert.deepEqual(got, [
      `${days[0]} 10:00 AM`, `${days[0]} 12:00 PM`, `${days[0]} 2:00 PM`,
      `${days[1]} 10:00 AM`, `${days[1]} 12:00 PM`, `${days[1]} 2:00 PM`,
    ]);
    const datesRead = new Set(stats.recordReads.map((k) => Number(/FXN(\d+)/.exec(k)?.[1])).filter(Number.isFinite));
    assert.ok(datesRead.size <= Flex.DAY_READ_CONCURRENCY, `read holders of ${datesRead.size} busy days; one chunk is enough`);
    assert.ok(stats.maxInFlight > 1, 'reads overlap (not sequential)');
    assert.ok(stats.maxInFlight <= Flex.DAY_READ_CONCURRENCY * Flex.READ_CONCURRENCY, `in flight ${stats.maxInFlight}`);
    // Same answer again (deterministic).
    const r2 = await get({ action: 'nearby', fromDate: HDATE, services, limit: '6', horizonDays: '28' });
    assert.deepEqual(r2.body.openings, r1.body.openings);
    console.log('[flexible-arrival-start] nearby latency', JSON.stringify({ busyDays: days.length, daysRead: datesRead.size, maxInFlight: stats.maxInFlight, recordReads: stats.recordReads.length, indexGets: stats.indexGets, ms }));
  });

  it('nearby: a long fully booked horizon reads at most the per-request cap of busy days', async () => {
    const days = weekdaysFrom(HDATE, 20);
    // Every slot of every day is taken (Refresh Small from 8:00 holds 8, 10 and 12; a legacy hold at 2:00).
    for (const [i, date] of days.entries()) {
      const base = { id: `CD1-FXF${i}`, preferredDate: date, preferredTime: '8:00 AM', isDraft: false, kind: 'booking', vehicles: [car('refresh', 'small')], appointmentStatus: 'confirmed', jobStatus: 'confirmed', status: 'Confirmed', bookingVersion: 1 };
      const plan = DE.planEnforcedOccupancy({ booking: base, date, startTime: '8:00 AM', config: AVAIL, ctx: ctxOf(doc), reason: 'admin_create', flex: { holders: [] } });
      const rec = { ...base, ...DE.planFields(plan) };
      bookings.data.set(rec.id, rec);
      await SlotIndex.reserveBookedSpan(rec, NOW, { config: AVAIL });
      const legacy = { id: `CD1-FXL${i}`, preferredDate: date, preferredTime: '2:00 PM', isDraft: false, kind: 'booking', vehicles: [car('wash', 'small')], appointmentStatus: 'confirmed', jobStatus: 'confirmed', status: 'Confirmed', bookingVersion: 1 };
      bookings.data.set(legacy.id, legacy);
      await SlotIndex.reserveBookedSpan(legacy, NOW, { config: AVAIL });
    }
    const stats = instrument({ latencyMs: 5 });
    const r = await get({ action: 'nearby', fromDate: HDATE, services, limit: '6', horizonDays: '28' });
    assert.equal(r.status, 200);
    assert.ok(r.body.openings.every((o) => !days.includes(o.preferredDate)), 'no false opening on a full day');
    const datesRead = new Set(stats.recordReads.map((k) => Number(/FX[FL](\d+)/.exec(k)?.[1])).filter(Number.isFinite));
    assert.ok(datesRead.size <= Flex.MAX_FLEX_DAYS_PER_REQUEST, `read ${datesRead.size} busy days`);
    assert.ok(stats.maxInFlight <= Flex.DAY_READ_CONCURRENCY * Flex.READ_CONCURRENCY);
  });

  it('nearby: a day whose holders cannot be read stays cell-only (never a false opening)', async () => {
    const days = weekdaysFrom(HDATE, 3);
    for (const [i, date] of days.entries()) await seedFlexWash(date, `CD1-FXE${i}`);
    instrument({ latencyMs: 2, failIds: new Set(['CD1-FXE1']) });
    const r = await get({ action: 'nearby', fromDate: HDATE, services, limit: '6', horizonDays: '28' });
    assert.equal(r.status, 200);
    const got = r.body.openings.map((o) => `${o.preferredDate} ${o.preferredTime}`);
    assert.deepEqual(got, [
      `${days[0]} 10:00 AM`, `${days[0]} 12:00 PM`, `${days[0]} 2:00 PM`,
      `${days[1]} 12:00 PM`, `${days[1]} 2:00 PM`,
      `${days[2]} 10:00 AM`,
    ], 'the unreadable day loses only its flexible 10:00 start');
  });

  /* ---- concurrent adjacent-window checkout ---- */

  it('a draft planned before the lock is re-planned inside it (adjacent window taken meanwhile)', async () => {
    // Planned from a read that did not see the 8:00 job: start 10:00.
    const stale = { id: 'CD1-FXDRAFT', preferredDate: HDATE, preferredTime: '10:00 AM', preferredArrivalWindow: '10:00-13:00', isDraft: true, kind: 'draft', updatedAt: new Date().toISOString(), createdAt: new Date().toISOString(), vehicles: [car('wash', 'small')] };
    const plan = DE.planEnforcedOccupancy({ booking: stale, date: HDATE, startTime: '10:00 AM', config: AVAIL, ctx: ctxOf(doc), reason: 'checkout', flex: { holders: [] } });
    Object.assign(stale, DE.planFields(plan));
    assert.equal(stale.durationSnapshot.interval.startMinutes, 600);
    // Meanwhile another customer's 8:00 Wash was committed (ends 10:15).
    await seedFlexWash(HDATE, 'CD1-FXFIRST');
    const held = await CC.holdDraft(stale, { config: AVAIL, env: FLEX, nowMs: Date.now() });
    assert.equal(held.ok, true, JSON.stringify(held));
    assert.equal(stale.durationSnapshot.interval.startMinutes, H('10:15 AM'), 'the draft object the caller persists carries the re-planned start');
    assert.deepEqual(cellsOf(index, 'CD1-FXDRAFT', HDATE), [], 'draft keys are drafts, not booked');
    const keys = [...index.data.keys()].map(SlotIndex.parseSlotIndexKey).filter((e) => e && e.bookingId === 'CD1-FXDRAFT').map((e) => e.slotTime).sort();
    assert.deepEqual(keys, ['10:00 AM', '12:00 PM']);
    // Gate off: no re-plan (the stale start is then refused by the cell check).
    const stale2 = { ...stale, id: 'CD1-FXDRAFT2', durationSnapshot: { ...plan.durationSnapshot }, appointmentSchedule: plan.appointmentSchedule };
    const off = await CC.holdDraft(stale2, { config: AVAIL, env: ENF, nowMs: Date.now() });
    assert.equal(off.ok, false);
    assert.equal(stale2.durationSnapshot.interval.startMinutes, 600);
  });
});

/* ------------------------------------------------------- real PostgreSQL */

const PG_URL = process.env.DATABASE_URL;
const PG_OK = Isolation.disposableDatabase(PG_URL).ok && !Isolation.disposableDatabase(PG_URL).stub;

describe('real PostgreSQL: flexible starts under the cross-client day lock', { skip: !PG_OK && 'no verified disposable PostgreSQL configured' }, () => {
  const { PrismaClient } = require('@prisma/client');
  const { PrismaPg } = require('@prisma/adapter-pg');
  const clients = [];
  const client = () => {
    const c = new PrismaClient({ adapter: new PrismaPg({ connectionString: PG_URL }) });
    clients.push(c);
    return c;
  };
  const PGF = { ...FLEX, DATABASE_URL: PG_URL };
  let index;
  let bookings;
  const create = (time, vehicles = [car()]) => createAdminAppointment(bookings, { firstName: 'Flex', phone: '2015550100', zipCode: '07601', vehicles, preferredDate: DATE, preferredTime: time }, { env: PGF, capacityDeps: { loadAvailability: async () => ({ ok: true, config: AVAIL }) } });
  const ivOf = async (id) => { const r = await bookings.get(id, { type: 'json' }); return { start: r.durationSnapshot.interval.startMinutes, end: r.durationSnapshot.interval.occupiedEndMinutes }; };

  beforeEach(() => {
    index = memoryStore();
    bookings = createCasMemoryStore({});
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
    SlotIndex.setSlotIndexStoreOverride(null);
    BookingRepo.setBookingStoreOverride(null);
    CC.setCheckoutStrongStoreFactory(null);
    CE.setCapacityStoreOverride(null);
    CC.setCheckoutLockFactory(null);
    CC.setAvailabilityLoaderOverride(null);
    DE.setDurationDocumentLoader(null);
    while (clients.length) await clients.pop().$disconnect().catch(() => null);
  });

  it('12 concurrent Wash Small creations across all slots → disjoint exact intervals, at most four', async () => {
    const times = ['8:00 AM', '10:00 AM', '12:00 PM', '2:00 PM'];
    const rs = await Promise.all(Array.from({ length: 12 }, (_, i) => create(times[i % 4], [car('wash', 'small')])));
    const ok = rs.filter((r) => r.ok);
    assert.ok(ok.length >= 1 && ok.length <= 4, JSON.stringify(rs.map((r) => r.error || 'ok')));
    const pgIvs = await Promise.all(ok.map((r) => ivOf(r.bookingId)));
    assertNoOverlap(pgIvs, 'postgres');
    console.log('[flexible-arrival-start] postgres concurrency', JSON.stringify({ attempts: rs.length, accepted: ok.length, starts: pgIvs.map((x) => hm(x.start)).sort() }));
    const holders = new Set([...index.data.keys()].map(SlotIndex.parseSlotIndexKey).filter(Boolean).map((e) => e.bookingId));
    assert.equal(holders.size, ok.length, 'no orphan keys from the losers');
  });

  it('concurrent confirmations and a duration increase racing a new booking → never an overlap', async () => {
    const a = await create('8:00 AM', [car('wash', 'small')]);
    const b = await create('10:00 AM', [car('wash', 'small')]);
    assert.equal(a.ok && b.ok, true);
    const [ca, cb] = await Promise.all([a, b].map((r) => BookingConfirm.confirmBookingTransition({ bookingId: r.bookingId, env: PGF })));
    assert.equal(ca.ok && cb.ok, true, JSON.stringify([ca.error, cb.error]));
    const [adj, c] = await Promise.all([
      ADJ.adjustBookingDuration({ bookingId: b.bookingId, serviceMinutes: 120, apply: true, actor: 'owner', env: PGF, nowMs: NOW, deps: { loadAvailability: async () => ({ ok: true, config: AVAIL }) } }),
      create('12:00 PM', [car('wash', 'small')]),
    ]);
    const live = [a.bookingId, b.bookingId, ...(c.ok ? [c.bookingId] : [])];
    assertNoOverlap(await Promise.all(live.map(ivOf)), `adjust ${adj.ok} / create ${c.ok}`);
    console.log('[flexible-arrival-start] postgres race', JSON.stringify({ adjustment: adj.ok ? 'applied' : adj.error, creation: c.ok ? 'accepted' : c.error }));
  });
});
