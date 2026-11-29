'use strict';

/**
 * Checkout request capacity adapter: default path identical to today,
 * atomic path (Postgres day lock + strongly consistent reads) closes the
 * stale-read defect, policy-mode request places (activation phase).
 */

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');

const CC = require('../netlify/lib/checkout-capacity');
const CE = require('../netlify/lib/capacity-engine');
const SlotIndex = require('../netlify/lib/slot-index');

const DATE = '2099-06-16'; // Tuesday
const AVAIL = { version: 1, businessTimezone: 'America/New_York', weekendMode: 'legacy', supervisedEffectiveDate: null, dateOverrides: {} };
const AVAIL3 = { ...AVAIL, dateOverrides: { [DATE]: { enabled: true, capacity: 3, arrivalWindows: ['8:00 AM', '10:00 AM', '12:00 PM', '2:00 PM'] } } };
const NOW = Date.parse('2099-06-01T15:00:00.000Z');
const ATOMIC = { CD1_REQUEST_CAPACITY_MODE: 'atomic', DATABASE_URL: 'postgres://ci/db' };
const OFF = {};

/** Blob-like store: list (paginated), get, setJSON, set(onlyIfNew), delete. */
function memoryStore() {
  const data = new Map();
  return {
    data,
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
    async set(key, value, opts = {}) {
      if (opts.onlyIfNew && data.has(key)) return { modified: false };
      data.set(key, typeof value === 'string' ? value : JSON.stringify(value));
      return { modified: true };
    },
    async delete(key) { data.delete(key); },
  };
}

/** An eventually consistent VIEW of `live`: listings miss keys written after `freeze()`. */
function staleView(live) {
  let frozen = null;
  return {
    freeze() { frozen = new Set(live.data.keys()); },
    list(opts = {}) {
      const keep = (b) => !frozen || frozen.has(b.key);
      const out = live.list({ ...opts, paginate: false });
      return opts.paginate
        ? (async function* pages() { const r = await out; yield { blobs: r.blobs.filter(keep) }; })()
        : out.then((r) => ({ blobs: r.blobs.filter(keep) }));
    },
    get: (...a) => live.get(...a),
    setJSON: (...a) => live.setJSON(...a),
    set: (...a) => live.set(...a),
    delete: (...a) => live.delete(...a),
  };
}

const booking = (id, time = '10:00 AM', extra = {}) => ({ id, preferredDate: DATE, preferredTime: time, isDraft: false, kind: 'booking', appointmentStatus: 'pending_review', ...extra });
const draftOf = (id, time = '10:00 AM') => ({ id, preferredDate: DATE, preferredTime: time, isDraft: true, kind: 'draft', updatedAt: new Date(NOW).toISOString() });
const ownKeys = (store, id) => [...store.data.keys()].filter((k) => k.endsWith(`/${id}`));

let live;
beforeEach(() => {
  live = memoryStore();
  SlotIndex.setSlotIndexStoreOverride(live);
  CC.setCheckoutStrongStoreFactory(async () => live);
  const lock = CE.createMemoryLock();
  CC.setCheckoutLockFactory(() => lock);
});
afterEach(() => {
  SlotIndex.setSlotIndexStoreOverride(null);
  CC.setCheckoutStrongStoreFactory(null);
  CC.setCheckoutLockFactory(null);
  CE.setCapacityStoreOverride(null);
  CE.setCapacityBookingReaderOverride(null);
});

describe('default (gate off): unchanged behavior', () => {
  it('resolves to off and makes exactly the previous slot-index calls', async () => {
    assert.equal(CC.mode(OFF), 'off');
    const calls = [];
    const orig = { sync: SlotIndex.syncSlotIndex, reserve: SlotIndex.reserveBookedSpan, ready: SlotIndex.bookedSpanReady, relocate: SlotIndex.relocateBookedSpan };
    SlotIndex.syncSlotIndex = async (...a) => { calls.push(['sync', a.length]); return { ok: true }; };
    SlotIndex.reserveBookedSpan = async (...a) => { calls.push(['reserve', a.length]); return { ok: true }; };
    SlotIndex.bookedSpanReady = async (...a) => { calls.push(['ready', a.length]); return { ok: true, complete: true }; };
    SlotIndex.relocateBookedSpan = async (...a) => { calls.push(['relocate', a.length]); return { ok: true }; };
    let lockUsed = false;
    CC.setCheckoutLockFactory(() => { lockUsed = true; return CE.createMemoryLock(); });
    try {
      await CC.holdDraft(draftOf('CD1-D'), { previous: null, env: OFF });
      await CC.reserveFinal(booking('CD1-B'));
      await CC.reserveFinal(booking('CD1-B'), NOW, { config: AVAIL });
      await CC.finalReady(booking('CD1-B'), OFF);
      await CC.relocate({ previous: booking('CD1-B'), next: booking('CD1-B', '2:00 PM'), env: OFF });
    } finally {
      Object.assign(SlotIndex, { syncSlotIndex: orig.sync, reserveBookedSpan: orig.reserve, bookedSpanReady: orig.ready, relocateBookedSpan: orig.relocate });
    }
    assert.deepEqual(calls, [['sync', 2], ['reserve', 2], ['reserve', 3], ['ready', 1], ['relocate', 1]]);
    assert.equal(lockUsed, false, 'no lock on the default path');
  });
});

describe('atomic mode: closes the stale-read defect', () => {
  it('the legacy path double-books under a stale listing; the atomic path does not', async () => {
    const stale = staleView(live);
    SlotIndex.setSlotIndexStoreOverride(stale); // what the default (eventual) store sees
    stale.freeze();
    // Instance A commits a booking; instance B lists from the stale view.
    assert.equal((await CC.reserveFinal(booking('CD1-A'), NOW, { config: AVAIL, env: OFF })).ok, true);
    const legacyB = await CC.reserveFinal(booking('CD1-B'), NOW, { config: AVAIL, env: OFF });
    assert.equal(legacyB.ok, true, 'defect reproduced on the default path');
    await SlotIndex.withSlotIndexStore(live, () => SlotIndex.releaseBookedSlots('CD1-B', [{ slotDate: DATE, slotTime: '10:00 AM' }]));
    const atomicC = await CC.reserveFinal(booking('CD1-C'), NOW, { config: AVAIL, env: ATOMIC });
    assert.equal(atomicC.ok, false);
    assert.equal(atomicC.error, 'booking_slot_unavailable', 'strong read inside the lock sees A');
  });

  it('serializes concurrent finalizations: exactly one wins at capacity 1, exactly three at capacity 3', async () => {
    const one = await Promise.all(Array.from({ length: 8 }, (_, i) => CC.reserveFinal(booking(`CD1-F${i}`), NOW, { config: AVAIL, env: ATOMIC })));
    assert.equal(one.filter((r) => r.ok).length, 1);
    const three = await Promise.all(Array.from({ length: 8 }, (_, i) => CC.reserveFinal(booking(`CD1-G${i}`, '2:00 PM'), NOW, { config: AVAIL3, env: ATOMIC })));
    assert.equal(three.filter((r) => r.ok).length, 3, 'the date exception capacity keeps its current meaning');
  });

  it('re-checks draft holds inside the lock: two concurrent drafts, one hold', async () => {
    const r = await Promise.all([CC.holdDraft(draftOf('CD1-DA'), { config: AVAIL, env: ATOMIC, nowMs: NOW }), CC.holdDraft(draftOf('CD1-DB'), { config: AVAIL, env: ATOMIC, nowMs: NOW })]);
    assert.equal(r.filter((x) => x.ok).length, 1);
    assert.equal(r.find((x) => !x.ok).error, 'booking_slot_unavailable');
    assert.equal(ownKeys(live, 'CD1-DA').length + ownKeys(live, 'CD1-DB').length, 1, 'no orphan hold for the loser');
  });

  it('keeps finalization of the draft owner and idempotent retries', async () => {
    assert.equal((await CC.holdDraft(draftOf('CD1-OWN'), { config: AVAIL, env: ATOMIC, nowMs: NOW })).ok, true);
    const fin = await CC.reserveFinal(booking('CD1-OWN'), NOW, { config: AVAIL, env: ATOMIC });
    assert.equal(fin.ok, true, 'a draft does not block its own finalization');
    assert.ok(ownKeys(live, 'CD1-OWN').every((k) => k.includes('/booked/')), 'draft hold converted');
    assert.equal((await CC.reserveFinal(booking('CD1-OWN'), NOW, { config: AVAIL, env: ATOMIC })).ok, true, 'retry is idempotent');
    assert.equal(ownKeys(live, 'CD1-OWN').length, 1);
    assert.deepEqual(await CC.finalReady(booking('CD1-OWN'), ATOMIC), { ok: true, complete: true, wroteCount: 1 });
  });

  it('an expired draft hold no longer blocks', async () => {
    await CC.holdDraft({ ...draftOf('CD1-OLD'), updatedAt: new Date(NOW - 3 * 3600000).toISOString() }, { config: AVAIL, env: ATOMIC, nowMs: NOW - 3 * 3600000 });
    assert.equal((await CC.holdDraft(draftOf('CD1-NEW'), { config: AVAIL, env: ATOMIC, nowMs: NOW })).ok, true);
  });

  it('fails closed when the lock or the strong store is unavailable', async () => {
    CC.setCheckoutLockFactory(() => ({ withLock: async () => { const e = new Error('no db'); e.code = 'capacity_lock_unavailable'; throw e; } }));
    assert.deepEqual(await CC.reserveFinal(booking('CD1-L'), NOW, { config: AVAIL, env: ATOMIC }), { ok: false, error: 'booking_verification_unavailable' });
    assert.deepEqual(await CC.holdDraft(draftOf('CD1-L2'), { config: AVAIL, env: ATOMIC }), { ok: false, error: 'booking_verification_unavailable' });
    assert.equal(live.data.size, 0, 'nothing reserved');
    CC.setCheckoutLockFactory(() => CE.createMemoryLock());
    CC.setCheckoutStrongStoreFactory(async () => { throw new Error('blobs down'); });
    assert.deepEqual(await CC.reserveFinal(booking('CD1-S'), NOW, { config: AVAIL, env: ATOMIC }), { ok: false, error: 'booking_verification_unavailable' });
    assert.equal((await CC.finalReady(booking('CD1-S'), ATOMIC)).complete, false);
  });

  it('relocates under the lock of both dates and keeps the old span on conflict', async () => {
    await CC.reserveFinal(booking('CD1-R'), NOW, { config: AVAIL, env: ATOMIC });
    await CC.reserveFinal(booking('CD1-X', '2:00 PM'), NOW, { config: AVAIL, env: ATOMIC });
    const blocked = await CC.relocate({ previous: booking('CD1-R'), next: booking('CD1-R', '2:00 PM'), config: AVAIL, env: { ...ATOMIC, SLOT_INDEX_READS: '1' } });
    assert.equal(blocked.ok, false);
    assert.ok(ownKeys(live, 'CD1-R').some((k) => k.includes('/10:00 AM/')), 'old occupancy kept');
    const moved = await CC.relocate({ previous: booking('CD1-R'), next: booking('CD1-R', '12:00 PM'), config: AVAIL, env: ATOMIC });
    assert.equal(moved.ok, true);
  });
});

describe('policy-mode request places (activation phase; not wired while blocked)', () => {
  const policy = CE.policyFromDecisions();
  const deps = () => ({ store: live, availabilityConfig: AVAIL, lock: CE.createMemoryLock() });
  let lock;
  beforeEach(() => { CE.setCapacityStoreOverride(live); CE.setCapacityBookingReaderOverride(async () => new Map()); lock = CE.createMemoryLock(); });
  const d = () => ({ store: live, availabilityConfig: AVAIL, lock });

  it('five competing requests accepted, the sixth refused, eight concurrent → five', async () => {
    for (let i = 1; i <= 5; i += 1) assert.equal((await CC.submitRequestPlace(booking(`CD1-P${i}`), { policy, nowMs: NOW, deps: d() })).ok, true);
    assert.equal((await CC.submitRequestPlace(booking('CD1-P6'), { policy, nowMs: NOW, deps: d() })).error, 'request_limit_reached');
    const burst = await Promise.all(Array.from({ length: 8 }, (_, i) => CC.submitRequestPlace(booking(`CD1-Q${i}`, '2:00 PM'), { policy, nowMs: NOW, deps: d() })));
    assert.equal(burst.filter((r) => r.ok).length, 5);
  });

  it('a checkout hold converts to a request once; duplicates use no extra place', async () => {
    assert.equal((await CC.holdRequestPlace(booking('CD1-H'), { policy, nowMs: NOW, deps: d() })).ok, true);
    assert.equal((await CC.submitRequestPlace(booking('CD1-H'), { policy, nowMs: NOW, deps: d() })).ok, true);
    assert.equal((await CC.submitRequestPlace(booking('CD1-H'), { policy, nowMs: NOW, deps: d() })).idempotent, true);
    assert.equal([...live.data.keys()].filter((k) => k.startsWith(CE.REQUEST_PREFIX) && k.endsWith('/CD1-H')).length, 1);
    const key = [...live.data.keys()].find((k) => k.startsWith(CE.REQUEST_PREFIX) && k.endsWith('/CD1-H'));
    assert.match(key, /\/requested\/(\d+)\//);
    assert.equal(Number(key.split('/')[4]), NOW + 24 * 3600000, 'request valid 24 h');
  });

  it('expired holds and requests free their place; cancellation releases it', async () => {
    await CC.holdRequestPlace(booking('CD1-E'), { policy: { ...policy, maxRequestsPerWindow: 1 }, nowMs: NOW, holdMs: 1000, deps: d() });
    assert.equal((await CC.submitRequestPlace(booking('CD1-E2'), { policy: { ...policy, maxRequestsPerWindow: 1 }, nowMs: NOW + 2000, deps: d() })).ok, true, 'expired hold lapsed');
    assert.equal((await CC.releaseRequestPlace(booking('CD1-E2'), { deps: d() })).ok, true);
    assert.equal((await CC.submitRequestPlace(booking('CD1-E3'), { policy: { ...policy, maxRequestsPerWindow: 1 }, nowMs: NOW + 3000, deps: d() })).ok, true);
  });

  it('a limit lowered during checkout applies at finalization', async () => {
    for (let i = 1; i <= 3; i += 1) await CC.submitRequestPlace(booking(`CD1-C${i}`), { policy, nowMs: NOW, deps: d() });
    await CC.holdRequestPlace(booking('CD1-CH'), { policy, nowMs: NOW, deps: d() });
    const fin = await CC.submitRequestPlace(booking('CD1-CH'), { policy: { ...policy, maxRequestsPerWindow: 3 }, nowMs: NOW, deps: d() });
    assert.equal(fin.error, 'request_limit_reached', 'never admits beyond the limit in force');
  });

  it('pending requests use no confirmed capacity', async () => {
    for (let i = 1; i <= 5; i += 1) await CC.submitRequestPlace(booking(`CD1-K${i}`), { policy, nowMs: NOW, deps: d() });
    const occ = await CE.readDayOccupancy(DATE, { nowMs: NOW, availabilityConfig: AVAIL, store: live });
    assert.equal(occ.occupants.filter((o) => o.startMinutes !== null).length, 0, 'no operational intervals');
  });
});

/* ------------------------------------------------------- real PostgreSQL */

const DB_URL = String(process.env.DATABASE_URL || '').trim();
const LOCAL_DB = /^(postgres(ql)?:\/\/)[^@]*@(127\.0\.0\.1|localhost)(:\d+)?\//.test(DB_URL);

describe('real PostgreSQL day lock', { skip: !LOCAL_DB && 'DATABASE_URL is not a local/CI PostgreSQL database' }, () => {
  let prisma;
  beforeEach(() => {
    prisma = require('../netlify/lib/prisma').getPrisma();
    CC.setCheckoutLockFactory(() => CE.createPostgresLock({ prisma }));
  });

  it('atomic checkout: 8 concurrent finalizations of one window → exactly 1 (capacity 1)', async () => {
    const r = await Promise.all(Array.from({ length: 8 }, (_, i) => CC.reserveFinal(booking(`CD1-PGF${i}`, '8:00 AM'), NOW, { config: AVAIL, env: ATOMIC })));
    assert.equal(r.filter((x) => x.ok).length, 1, JSON.stringify(r));
  });

  it('atomic checkout: 8 concurrent drafts of one window → exactly 1 hold', async () => {
    const r = await Promise.all(Array.from({ length: 8 }, (_, i) => CC.holdDraft(draftOf(`CD1-PGD${i}`, '12:00 PM'), { config: AVAIL, env: ATOMIC, nowMs: NOW })));
    assert.equal(r.filter((x) => x.ok).length, 1, JSON.stringify(r));
  });

  it('approved policy: 5 sequential accepted, 6th refused, 8 concurrent → 5', async () => {
    CE.setCapacityStoreOverride(live);
    CE.setCapacityBookingReaderOverride(async () => new Map());
    const policy = CE.policyFromDecisions();
    const lock = CE.createPostgresLock({ prisma });
    const d = { store: live, availabilityConfig: AVAIL, lock };
    for (let i = 1; i <= 5; i += 1) assert.equal((await CC.submitRequestPlace(booking(`CD1-PGS${i}`, '8:00 AM'), { policy, nowMs: NOW, deps: d })).ok, true);
    assert.equal((await CC.submitRequestPlace(booking('CD1-PGS6', '8:00 AM'), { policy, nowMs: NOW, deps: d })).error, 'request_limit_reached');
    const burst = await Promise.all(Array.from({ length: 8 }, (_, i) => CC.submitRequestPlace(booking(`CD1-PGB${i}`, '2:00 PM'), { policy, nowMs: NOW, deps: d })));
    assert.equal(burst.filter((x) => x.ok).length, 5);
  });
});
