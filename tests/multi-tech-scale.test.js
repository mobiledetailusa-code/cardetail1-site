'use strict';

/**
 * Multi-technician readiness (docs/engineering/features/multi-tech-operations.md).
 *
 * Synthetic data only; nothing leaves the process (SMS skipped, in-memory Blobs).
 * Part 1: the EXISTING path (createAdminAppointment → confirm → assignQuickOpsTech)
 *   with 1, 3, 5 and 10 technicians and growing daily volume, CD1_CAPACITY_LANES on.
 * Part 2: simultaneous assignments.
 * Part 3: "gap:" tests pin today's behaviour that blocks contractors. When a gap
 *   is fixed its test must fail and be rewritten with the new rule.
 * Part 4: the same volumes on a disposable PostgreSQL, one client per request.
 */

require('./helpers/availability-store').useDefaultAvailabilityStore();

const { describe, it, before, beforeEach, after, afterEach } = require('node:test');
const assert = require('node:assert/strict');

require('../netlify/lib/revenue-authoritative-confirm').settleAuthoritativeConfirmation = async () => {};

const Lanes = require('../netlify/lib/capacity-lanes');
const DE = require('../netlify/lib/duration-enforcement');
const CC = require('../netlify/lib/checkout-capacity');
const CE = require('../netlify/lib/capacity-engine');
const SlotIndex = require('../netlify/lib/slot-index');
const BookingRepo = require('../netlify/lib/booking-repository');
const BookingConfirm = require('../netlify/lib/booking-confirm');
const Isolation = require('../netlify/lib/test-isolation');
const { createAdminAppointment } = require('../netlify/lib/admin-booking-mutations');
const { createCasMemoryStore } = require('./helpers/cas-memory-store');
const QA = require('../netlify/lib/quick-ops-assign');
const TechToken = require('../netlify/lib/tech-quick-ops-token');

const DATE = '2099-06-16'; // Tuesday
const DATE2 = '2099-06-17';
const TIMES = ['8:00 AM', '10:00 AM', '12:00 PM', '2:00 PM'];
const PACKAGES = ['wash', 'full', 'maint', 'interior'];
const TEAMS = [1, 3, 5, 10];
const VOLUMES = [5, 15, 40];
const AVAIL = { version: 1, businessTimezone: 'America/New_York', weekendMode: 'legacy', supervisedEffectiveDate: null, dateOverrides: {} };
const LANES = {
  CD1_REQUEST_CAPACITY_MODE: 'atomic', CD1_CONFIRMED_CAPACITY_ENFORCEMENT: 'true', CD1_DURATION_ENFORCEMENT: 'enforce',
  DATABASE_URL: 'postgres://ci/db', CD1_CAPACITY_LANES: 'enforce',
};
// Synthetic durations (the owner's stored draft is never read).
const DURATIONS = {
  version: 1,
  approved: {
    approvalVersion: 1,
    packages: {
      wash: { small: 60, suv2: 75, suv3: 90 }, maint: { small: 90, suv2: 120, suv3: 150 },
      interior: { small: 120, suv2: 150, suv3: 180 }, full: { small: 180, suv2: 210, suv3: 240 },
    },
    addons: {},
    capacity: {
      simultaneousTeams: 1, teamsByWeekday: {}, workdayStart: '08:00', workdayEnd: '17:00', prepCleanupMinutes: 30, travelBufferMinutes: 45,
      multiVehicle: 'sequential', parallelAddons: 'never', maxDailyJobs: null, maxDailyServiceMinutes: null,
      bookingAdjustmentAllowed: true, bookingAdjustmentMaxIncreaseMinutes: 180, bookingAdjustmentMaxDecreaseMinutes: 30,
    },
  },
};

// Optional: MULTI_TECH_LATENCY_MS adds that delay to every Blob call (lock contention measurement).
const LATENCY = Number(process.env.MULTI_TECH_LATENCY_MS) || 0;
function slow(store) {
  if (!LATENCY) return store;
  for (const k of ['get', 'getWithMetadata', 'set', 'setJSON', 'delete']) {
    if (typeof store[k] !== 'function') continue;
    const fn = store[k].bind(store);
    store[k] = async (...a) => { await new Promise((r) => setTimeout(r, LATENCY)); return fn(...a); };
  }
  return store;
}

const car = (pkgId) => ({ cat: 'cars', pkgId, tierKey: 'small', addons: [] });
const roster = (n) => Array.from({ length: n }, (_, i) => ({
  techId: `TECH-T${i}`, fullName: `Tech ${i}`, active: true, phone: `20155501${String(i).padStart(2, '0')}`,
  capabilities: ['wash'], serviceArea: '07601',
}));

function indexStore() {
  const data = new Map();
  const put = (key, value, opts = {}) => {
    if (opts.onlyIfNew && data.has(key)) return { modified: false };
    data.set(key, typeof value === 'string' ? value : JSON.stringify(value));
    return { modified: true };
  };
  return {
    data,
    list({ prefix = '', paginate } = {}) {
      const blobs = [...data.keys()].filter((k) => k.startsWith(prefix)).sort().map((key) => ({ key }));
      return paginate ? (async function* pages() { yield { blobs }; })() : Promise.resolve({ blobs });
    },
    async get(key, opts = {}) { if (!data.has(key)) return null; return opts.type === 'json' ? JSON.parse(data.get(key)) : data.get(key); },
    async setJSON(key, value, opts) { return put(key, value, opts); },
    async set(key, value, opts) { return put(key, value, opts); },
    async delete(key) { data.delete(key); },
  };
}

let bookings;
let savedSecret;

const stored = (id) => bookings.get(id, { type: 'json' });
const create = (time, pkg, env = LANES, date = DATE) => createAdminAppointment(
  bookings,
  { firstName: 'Synthetic', phone: '2015550100', zipCode: '07601', vehicles: [car(pkg)], preferredDate: date, preferredTime: time },
  { env, capacityDeps: { loadAvailability: async () => ({ ok: true, config: AVAIL }) } },
);
const confirm = (id, env = LANES) => BookingConfirm.confirmBookingTransition({ bookingId: id, env });
const assign = async (id, techId, env = LANES) => QA.assignQuickOpsTech(await stored(id), { techId, skipSms: true, env });
const spanOf = async (id) => {
  const b = await stored(id);
  const iv = b.durationSnapshot.interval;
  return { id, start: iv.startMinutes, end: iv.occupiedEndMinutes, tech: b.assignedTechId || null };
};

function setTeams(n) {
  const doc = {
    version: 1, revision: 1, updatedAt: null, updatedBy: 'owner', draft: null, history: [],
    approved: { approvalVersion: 1, approvedAt: null, approvedBy: 'owner', policy: { defaultMarket: 'nj-north', markets: { 'nj-north': { label: 'NJ', zipPrefixes: [], defaultLanes: n, weekly: {}, dates: {}, windows: [] } } } },
  };
  Lanes.setCapacityLanesStoreOverride(createCasMemoryStore({ 'capacity-lanes': doc }));
  QA.setQuickOpsTechRoster(async () => roster(n));
}

function setup(lockFactory) {
  const index = slow(indexStore());
  bookings = slow(createCasMemoryStore({}));
  SlotIndex.setSlotIndexStoreOverride(index);
  BookingRepo.setBookingStoreOverride(bookings);
  CC.setCheckoutStrongStoreFactory(async () => index);
  CE.setCapacityStoreOverride(index);
  CE.setCapacityBookingReaderOverride(async (ids) => new Map(await Promise.all(ids.map(async (id) => [id, await stored(id)]))));
  CC.setCheckoutLockFactory(lockFactory);
  CC.setAvailabilityLoaderOverride(async () => ({ ok: true, config: AVAIL }));
  require('../netlify/lib/ops-config').setAvailabilityStoreOverride(createCasMemoryStore({}));
  DE.setDurationDocumentLoader(async () => ({ ok: true, doc: DURATIONS }));
  DE.resetDurationContextCache();
  const tokens = createCasMemoryStore();
  TechToken.setTechQuickOpsStoreFactories({ tokenStore: () => tokens, sessionStore: () => createCasMemoryStore() });
  savedSecret = process.env.TECH_QUICK_OPS_SECRET;
  process.env.TECH_QUICK_OPS_SECRET = 'test-tech-quick-ops-secret-32chars-min';
}

function teardown() {
  SlotIndex.setSlotIndexStoreOverride(null);
  BookingRepo.setBookingStoreOverride(null);
  CC.setCheckoutStrongStoreFactory(null);
  CC.setCheckoutLockFactory(null);
  CC.setAvailabilityLoaderOverride(null);
  DE.setDurationDocumentLoader(null);
  CE.setCapacityStoreOverride(null);
  CE.setCapacityBookingReaderOverride(null);
  Lanes.setCapacityLanesStoreOverride(null);
  TechToken.resetTechQuickOpsStoreFactories();
  QA.resetQuickOpsTechRoster();
  if (savedSecret === undefined) delete process.env.TECH_QUICK_OPS_SECRET; else process.env.TECH_QUICK_OPS_SECRET = savedSecret;
}

const memoryLock = () => { const lock = CE.createMemoryLock(); return () => lock; };

function assertNoTechOverlap(rows, label) {
  for (const a of rows) {
    for (const b of rows) {
      if (a.id < b.id && a.tech === b.tech) assert.ok(a.end <= b.start || b.end <= a.start, `${label}: ${a.tech} has overlapping jobs`);
    }
  }
}

/** `volume` simultaneous requests for one day, then first-free dispatch in start order. */
async function runDay(teams, volume, env) {
  const t0 = Date.now();
  const created = await Promise.all(Array.from({ length: volume }, (_, i) => create(TIMES[i % 4], PACKAGES[Math.floor(i / 4) % 4], env)));
  const createMs = Date.now() - t0;
  const ok = created.filter((r) => r.ok);
  const confirmed = await Promise.all(ok.map((r) => confirm(r.bookingId, env)));
  // With simulated Blob latency the day lock (4 s budget) can turn a burst away: nothing is written and a retry works.
  const busy = {};
  for (const [i, c] of confirmed.entries()) {
    if (c.ok) continue;
    assert.ok(LATENCY, `every accepted request can be confirmed: ${c.error}`);
    busy[c.error] = (busy[c.error] || 0) + 1;
    const retry = await confirm(ok[i].bookingId, env);
    assert.ok(retry.ok, `confirmation retry: ${retry.error}`);
  }
  const spans = (await Promise.all(ok.map((r) => spanOf(r.bookingId)))).sort((a, b) => a.start - b.start || a.end - b.end);
  let refusals = 0;
  for (const s of spans) {
    let placed = false;
    for (let t = 0; t < teams && !placed; t += 1) {
      const r = await assign(s.id, `TECH-T${t}`, env);
      if (r.ok) placed = true;
      else { assert.equal(r.error, 'technician_schedule_conflict'); refusals += 1; }
    }
    assert.ok(placed, `${teams} teams / ${volume}: job at ${s.start} has no free technician`);
  }
  const rows = await Promise.all(ok.map((r) => spanOf(r.bookingId)));
  assertNoTechOverlap(rows, `${teams} teams / ${volume}`);
  for (const r of rows) {
    assert.ok(rows.filter((o) => o.start <= r.start && r.start < o.end).length <= teams, 'never more simultaneous jobs than teams');
  }
  const errors = {};
  for (const r of created) if (!r.ok) errors[r.error] = (errors[r.error] || 0) + 1;
  console.log('[multi-tech]', JSON.stringify({ teams, volume, accepted: ok.length, techsUsed: new Set(rows.map((r) => r.tech)).size, conflictsRefused: refusals, createMs, errors, ...(LATENCY ? { latencyMs: LATENCY, confirmBurstRefused: busy } : {}) }));
  return { accepted: ok.length, errors };
}

describe('volume: 1, 3, 5 and 10 technicians', () => {
  beforeEach(() => setup(memoryLock()));
  afterEach(teardown);

  for (const teams of TEAMS) {
    for (const volume of VOLUMES) {
      it(`${teams} technician(s), ${volume} simultaneous requests for one day`, async () => {
        setTeams(teams);
        const { accepted } = await runDay(teams, volume, LANES);
        assert.ok(accepted >= Math.min(teams, volume));
      });
    }
  }
});

describe('simultaneous assignment', () => {
  beforeEach(() => setup(memoryLock()));
  afterEach(teardown);

  for (const teams of [3, 5, 10]) {
    it(`one technician raced onto ${teams} overlapping jobs → exactly one`, async () => {
      setTeams(teams);
      const made = await Promise.all(Array.from({ length: teams }, () => create('8:00 AM', 'full')));
      assert.ok(made.every((r) => r.ok));
      await Promise.all(made.map((r) => confirm(r.bookingId)));
      const rs = await Promise.all(made.map((r) => assign(r.bookingId, 'TECH-T0')));
      assert.equal(rs.filter((r) => r.ok).length, 1);
      assert.ok(rs.filter((r) => !r.ok).every((r) => r.error === 'technician_schedule_conflict'));
    });

    it(`one job raced to ${teams} technicians → one owner, the rest get a version conflict`, async () => {
      setTeams(teams);
      const made = await create('8:00 AM', 'full');
      await confirm(made.bookingId);
      const seen = await stored(made.bookingId);
      const rs = await Promise.all(Array.from({ length: teams }, (_, t) => QA.assignQuickOpsTech(seen, { techId: `TECH-T${t}`, skipSms: true, env: LANES })));
      const winners = rs.filter((r) => r.ok);
      assert.equal(winners.length, 1);
      assert.ok(rs.filter((r) => !r.ok).every((r) => r.error === 'version_conflict'), JSON.stringify(rs.map((r) => r.error)));
      assert.equal((await stored(made.bookingId)).assignedTechId, winners[0].assignedTechId);
    });
  }

  /** Five assigned 8:00 jobs, and a mover to the next day through the admin reschedule path. */
  async function weatherDay(fn) {
    setTeams(5);
    const made = await Promise.all(Array.from({ length: 5 }, () => create('8:00 AM', 'full')));
    for (const [i, r] of made.entries()) { await confirm(r.bookingId); assert.ok((await assign(r.bookingId, `TECH-T${i}`)).ok); }
    const prev = {};
    for (const k of Object.keys(LANES)) { prev[k] = process.env[k]; process.env[k] = LANES[k]; }
    try {
      const BC = require('../netlify/lib/booking-commands');
      await fn(made.map((r) => r.bookingId), async (id) => BC.applyAuthoritativeReschedule({ booking: await stored(id), requestedDate: DATE2, requestedTime: '8:00 AM' }));
    } finally {
      for (const [k, v] of Object.entries(prev)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    }
    const rows = await Promise.all(made.map((r) => stored(r.bookingId)));
    assert.ok(rows.every((b) => b.preferredDate === DATE2));
    assert.equal(new Set(rows.map((b) => b.assignedTechId)).size, 5, 'everyone keeps their technician');
  }

  it('weather day: five assigned jobs moved one after another all land on the next day', async () => {
    await weatherDay(async (ids, move) => { for (const id of ids) { const r = await move(id); assert.ok(r.ok, r.error); } });
  });

  it('gap: moved at the same moment, most are refused although five teams are free (team chosen before the lock)', async () => {
    await weatherDay(async (ids, move) => {
      const rs = await Promise.all(ids.map(move));
      const refused = ids.filter((_, i) => !rs[i].ok);
      assert.ok(refused.length > 0 && refused.length < 5);
      assert.ok(rs.filter((r) => !r.ok).every((r) => r.error === 'booking_slot_unavailable'));
      for (const id of refused) assert.equal((await stored(id)).preferredDate, DATE, 'a refused move changes nothing');
      for (const id of refused) assert.ok((await move(id)).ok, 'a retry succeeds');
    });
  });
});

describe('gap: behaviour that blocks contractors today', () => {
  beforeEach(() => setup(memoryLock()));
  afterEach(teardown);

  it('gap: capacity off (production today) sells one job at a time whatever the roster size', async () => {
    setTeams(5);
    const off = { ...LANES, CD1_CAPACITY_LANES: 'off' };
    const rs = await Promise.all(Array.from({ length: 5 }, () => create('8:00 AM', 'full', off)));
    assert.equal(rs.filter((r) => r.ok).length, 1);
  });

  it('gap: team count is not tied to available technicians, so confirmed jobs can have nobody', async () => {
    setTeams(3);
    QA.setQuickOpsTechRoster(async () => roster(1));
    const rs = await Promise.all(Array.from({ length: 3 }, () => create('8:00 AM', 'full')));
    assert.ok(rs.every((r) => r.ok));
    for (const r of rs) assert.ok((await confirm(r.bookingId)).ok);
    const got = [];
    for (const r of rs) got.push((await assign(r.bookingId, 'TECH-T0')).ok);
    assert.deepEqual(got, [true, false, false], 'two confirmed customers without a technician');
  });

  it('gap: capabilities and service area are stored but never checked at assignment', async () => {
    setTeams(1);
    QA.setQuickOpsTechRoster(async () => [{ ...roster(1)[0], capabilities: ['wash'], serviceArea: '99999' }]);
    const r = await create('8:00 AM', 'full');
    await confirm(r.bookingId);
    assert.equal((await assign(r.bookingId, 'TECH-T0')).ok, true);
  });
});

describe('gap: auction bids', () => {
  const GB = require('../netlify/lib/guarded-blobs');
  const original = GB.getStore;
  after(() => { GB.getStore = original; });

  it('gap: two technicians bidding at the same moment lose one bid (no conditional write)', async () => {
    const token = (i) => String(i).repeat(64);
    const techs = [1, 2].map((i) => ({ techId: `TECH-B${i}`, fullName: `Bidder ${i}`, active: true, onboarding: { completed: true } }));
    const auctions = createCasMemoryStore({ 'CD1-A1': { jobId: 'CD1-A1', status: 'open', bidMax: 200, bids: [], job: { package: 'wash' }, closesAt: '2099-01-01T00:00:00Z' } });
    const stores = {
      'cd1-auctions': auctions,
      'cd1-tech-accounts': createCasMemoryStore(Object.fromEntries(techs.map((t) => [`tech-${t.techId}`, t]))),
      'cd1-tech-sessions': createCasMemoryStore(Object.fromEntries(techs.map((t, i) => [`tsess-${token(i + 1).slice(0, 16)}`, { token: token(i + 1), techId: t.techId, techName: t.fullName, expiresAt: Date.now() + 60000 }]))),
    };
    let waiting = [];
    const get = auctions.get.bind(auctions);
    auctions.get = async (...a) => { const v = await get(...a); await new Promise((go) => { waiting.push(go); if (waiting.length === 2) { waiting.forEach((f) => f()); waiting = []; } }); return v; };
    GB.getStore = (n) => stores[typeof n === 'string' ? n : n.name] || createCasMemoryStore();
    const { handler } = require('../netlify/functions/tech-auctions');
    const bid = (i) => handler({ httpMethod: 'POST', headers: { 'x-tech-token': token(i) }, body: JSON.stringify({ action: 'bid', jobId: 'CD1-A1', amount: 100 + i }) });
    const rs = await Promise.all([bid(1), bid(2)]);
    assert.deepEqual(rs.map((r) => r.statusCode), [200, 200], 'both technicians are told the bid was accepted');
    assert.equal((await get('CD1-A1', { type: 'json' })).bids.length, 1, 'only one bid survived');
  });
});

const PG_URL = process.env.DATABASE_URL;
const PG = Isolation.disposableDatabase(PG_URL);

describe('real PostgreSQL: volume with one client per request', { skip: !(PG.ok && !PG.stub) && 'no verified disposable PostgreSQL configured' }, () => {
  let clients = [];
  let Client;
  let Adapter;
  before(() => { ({ PrismaClient: Client } = require('@prisma/client')); ({ PrismaPg: Adapter } = require('@prisma/adapter-pg')); });
  beforeEach(() => setup(() => {
    const c = new Client({ adapter: new Adapter({ connectionString: PG_URL }) });
    clients.push(c);
    return CE.createPostgresLock({ prisma: c });
  }));
  afterEach(async () => { teardown(); await Promise.all(clients.map((c) => c.$disconnect().catch(() => null))); clients = []; });

  for (const teams of TEAMS) {
    for (const volume of [3, 5, 15]) {
      it(`${teams} technician(s), ${volume} simultaneous requests across database clients`, async () => {
        setTeams(teams);
        const { accepted } = await runDay(teams, volume, { ...LANES, DATABASE_URL: PG_URL });
        assert.ok(accepted >= 1);
        if (!LATENCY) assert.ok(accepted >= Math.min(teams, volume));
      });
    }
  }
});
