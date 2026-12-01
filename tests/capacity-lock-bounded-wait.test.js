'use strict';

/**
 * Bounded capacity-lock acquisition (capacity-engine.createPostgresLock).
 *
 * Production diagnostic 2026-11-30 (Prisma Accelerate): Prisma's
 * interactive-transaction timeout does not interrupt a session blocked in
 * pg_advisory_xact_lock. The engine now sets a transaction-local
 * `lock_timeout` from ONE cumulative acquisition budget before each date
 * lock; contention past it fails inside PostgreSQL (SQLSTATE 55P03) and
 * surfaces as a retryable 503 (`capacity_lock_busy`), never as a 409
 * capacity answer, never with a write, a notification or a fallback.
 *
 * Unit tests run everywhere; the real-PostgreSQL block needs a verified
 * disposable database (CI service / local :55432) and is skipped otherwise.
 * Timing tolerances: a 55P03 fires at the configured remaining budget; the
 * observed elapsed time adds transaction start and statement round trips
 * (a few ms locally, more in CI), so assertions allow budget-50 .. budget+600 ms.
 */

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');

const Revenue = require('../netlify/lib/revenue-authoritative-confirm');
const revenueCalls = [];
Revenue.settleAuthoritativeConfirmation = async (b) => { revenueCalls.push(b && b.id); };

const CE = require('../netlify/lib/capacity-engine');
const CC = require('../netlify/lib/checkout-capacity');
const SlotIndex = require('../netlify/lib/slot-index');
const BookingRepo = require('../netlify/lib/booking-repository');
const BookingConfirm = require('../netlify/lib/booking-confirm');
const Notifications = require('../netlify/lib/appointment-lifecycle-notifications');
const Isolation = require('../netlify/lib/test-isolation');
const { createAdminAppointment } = require('../netlify/lib/admin-booking-mutations');
const { createCasMemoryStore } = require('./helpers/cas-memory-store');

const DATE = '2099-06-16'; // Tuesday
const DATE2 = '2099-06-17';
const AVAIL = { version: 1, businessTimezone: 'America/New_York', weekendMode: 'legacy', supervisedEffectiveDate: null, dateOverrides: {} };
const config = { ...AVAIL, dateOverrides: { [DATE]: { enabled: true, capacity: 1, arrivalWindows: ['8:00 AM', '10:00 AM', '12:00 PM', '2:00 PM'] } } };
const NOW = Date.parse('2099-06-01T15:00:00.000Z');
const ON = { CD1_REQUEST_CAPACITY_MODE: 'atomic', CD1_CONFIRMED_CAPACITY_ENFORCEMENT: 'true', DATABASE_URL: 'postgres://ci/db' };
const ATOMIC_ONLY = { CD1_REQUEST_CAPACITY_MODE: 'atomic', DATABASE_URL: 'postgres://ci/db' };

const timing = (label, data) => console.log(`[bounded-wait-timing] ${label} ${JSON.stringify(data)}`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function memoryStore() {
  const data = new Map();
  return {
    data,
    writes: 0,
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
      this.writes += 1;
      if (opts.onlyIfNew && data.has(key)) return { modified: false };
      data.set(key, JSON.stringify(value));
      return { modified: true };
    },
    async set(key, value, opts = {}) {
      this.writes += 1;
      if (opts.onlyIfNew && data.has(key)) return { modified: false };
      data.set(key, typeof value === 'string' ? value : JSON.stringify(value));
      return { modified: true };
    },
    async delete(key) { data.delete(key); },
  };
}

const pending = (id, time = '10:00 AM', extra = {}) => ({
  id, preferredDate: DATE, preferredTime: time, isDraft: false, kind: 'booking',
  appointmentStatus: 'pending_review', jobStatus: 'not_started', status: 'Pending Review', bookingVersion: 1, ...extra,
});

async function withEnv(env, fn) {
  const keys = ['CD1_REQUEST_CAPACITY_MODE', 'CD1_CONFIRMED_CAPACITY_ENFORCEMENT'];
  const prev = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  for (const k of keys) { if (env[k] === undefined) delete process.env[k]; else process.env[k] = env[k]; }
  try { return await fn(); } finally {
    for (const k of keys) { if (prev[k] === undefined) delete process.env[k]; else process.env[k] = prev[k]; }
  }
}

/** A lock that always reports bounded-wait contention (what createPostgresLock throws). */
function busyLock(calls = { n: 0 }) {
  return {
    calls,
    async withLock() {
      calls.n += 1;
      const e = new Error(CE.LOCK_BUSY);
      e.code = CE.LOCK_BUSY;
      e.retryable = true;
      e.lockWait = { reason: 'lock_timeout', sqlState: '55P03', acquired: 0, keys: 1, elapsedMs: 4001, budgetMs: 4000 };
      throw e;
    },
  };
}

/** Fake interactive-transaction client recording every statement. */
function fakeClient({ failOnLockCall = null, clockSteps = [] } = {}) {
  const log = [];
  let lockCalls = 0;
  const tx = {
    async $queryRawUnsafe(sql, ...params) {
      log.push({ sql, params });
      if (/pg_advisory_xact_lock/.test(sql)) {
        lockCalls += 1;
        if (failOnLockCall && lockCalls === failOnLockCall.n) throw failOnLockCall.error;
      }
      if (/AS previous/.test(sql)) return [{ previous: '7s', applied: params[0] }];
      return [{}];
    },
  };
  return {
    log,
    client: { async $transaction(work, opts) { log.push({ tx: opts }); return work(tx); } },
    clock: (() => { let i = 0; return () => clockSteps[Math.min(i++, clockSteps.length - 1)]; })(),
  };
}

let index;
let bookings;
beforeEach(() => {
  index = memoryStore();
  bookings = createCasMemoryStore({});
  revenueCalls.length = 0;
  SlotIndex.setSlotIndexStoreOverride(index);
  BookingRepo.setBookingStoreOverride(bookings);
  CC.setCheckoutStrongStoreFactory(async () => index);
  CC.setAvailabilityLoaderOverride(async () => ({ ok: true, config }));
});
afterEach(() => {
  SlotIndex.setSlotIndexStoreOverride(null);
  BookingRepo.setBookingStoreOverride(null);
  CC.setCheckoutStrongStoreFactory(null);
  CC.setCheckoutLockFactory(null);
  CC.setAvailabilityLoaderOverride(null);
});
function seed(...list) {
  for (const b of list) bookings._data.set(b.id, { value: JSON.stringify(b), etag: `seed-${b.id}` });
}
const stored = (id) => bookings.get(id, { type: 'json' });

/* --------------------------------------------- SQLSTATE classification */

describe('55P03 recognition (Prisma, pg adapter, Accelerate shapes)', () => {
  it('recognizes every known representation of a PostgreSQL lock timeout', () => {
    const shapes = [
      { code: '55P03' },
      { code: 'P2010', meta: { code: '55P03', message: 'canceling statement due to lock timeout' } },
      { code: 'P2010', meta: { driverAdapterError: { cause: { originalCode: '55P03', kind: 'postgres' } } } },
      { name: 'DriverAdapterError', cause: { originalCode: '55P03', originalMessage: 'canceling statement due to lock timeout' } },
      { message: 'Raw query failed. Code: `55P03`. Message: `ERROR: canceling statement due to lock timeout`' },
      { message: 'Invalid `prisma.$queryRawUnsafe()` invocation: canceling statement due to lock timeout' },
    ];
    for (const s of shapes) assert.equal(CE.isLockTimeoutError(s), true, JSON.stringify(s));
  });

  it('does not misclassify other failures as lock contention', () => {
    for (const s of [null, {}, { code: 'P2028', message: 'Transaction already closed: timeout' }, { code: 'P1001' },
      { code: 'P2010', meta: { code: '40P01', message: 'deadlock detected' } }, { code: '57014', message: 'canceling statement due to statement timeout' },
      new Error('capacity_lock_unavailable')]) {
      assert.equal(CE.isLockTimeoutError(s), false, JSON.stringify(s));
    }
  });
});

/* ------------------------------------------- acquisition mechanics (fake) */

describe('bounded acquisition mechanics (no database)', () => {
  it('one cumulative budget: remaining time is recalculated before each date, in sorted order, parameterized and transaction-local', async () => {
    // clock reads: start=0, before key1=0, before key2=1500, before key3=3200, after=3300
    const f = fakeClient({ clockSteps: [0, 0, 1500, 3200, 3300, 3300] });
    const lock = CE.createPostgresLock({ prisma: f.client, clock: f.clock });
    let ran = false;
    await lock.withLock(['2099-06-18', '2099-06-16', '2099-06-17', '2099-06-16'], async () => { ran = true; });
    assert.equal(ran, true);
    const sets = f.log.filter((e) => e.sql && /set_config\('lock_timeout', \$1, true\)/.test(e.sql)).map((e) => e.params[0]);
    assert.deepEqual(sets, ['4000ms', '2500ms', '800ms', '7s'], 'never a fresh 4 s per date; previous value restored last');
    assert.match(f.log.find((e) => e.sql).sql, /WITH prev AS MATERIALIZED \(SELECT current_setting\('lock_timeout'\)/, 'previous value captured before the first override');
    const locks = f.log.filter((e) => e.sql && /pg_advisory_xact_lock/.test(e.sql)).map((e) => e.params[0]);
    assert.deepEqual(locks, ['cd1-capacity-day:2099-06-16', 'cd1-capacity-day:2099-06-17', 'cd1-capacity-day:2099-06-18']);
    const restore = f.log.findLastIndex((e) => e.sql && /set_config/.test(e.sql));
    assert.ok(restore > f.log.findLastIndex((e) => e.sql && /pg_advisory_xact_lock/.test(e.sql)), 'restored only after every lock');
    assert.equal(f.log.filter((e) => e.sql && /'0'/.test(e.sql)).length, 0, 'no blanket reset to 0');
    assert.deepEqual(f.log[0].tx, { maxWait: 5000, timeout: 14000 }, 'transaction and pool limits unchanged');
    for (const e of f.log) if (e.sql) assert.ok(!/\$\{|'\d+ms'/.test(e.sql), 'no interpolated values in SQL');
  });

  it('budget exhausted before the next date → capacity_lock_busy without issuing that lock, work never runs', async () => {
    const f = fakeClient({ clockSteps: [0, 0, 4000, 4000] });
    const lock = CE.createPostgresLock({ prisma: f.client, clock: f.clock });
    let ran = false;
    await assert.rejects(lock.withLock(['2099-06-16', '2099-06-17'], async () => { ran = true; }), (e) => {
      assert.equal(e.code, 'capacity_lock_busy');
      assert.equal(e.retryable, true);
      assert.equal(e.lockWait.reason, 'budget_exhausted');
      assert.equal(e.lockWait.acquired, 1);
      return true;
    });
    assert.equal(ran, false);
    assert.equal(f.log.filter((e) => e.sql && /pg_advisory_xact_lock/.test(e.sql)).length, 1);
  });

  it('55P03 on a later date → capacity_lock_busy (lock_timeout), counts the dates already held, work never runs', async () => {
    const raw = Object.assign(new Error('canceling statement due to lock timeout'), { code: 'P2010', meta: { code: '55P03' } });
    const f = fakeClient({ failOnLockCall: { n: 2, error: raw }, clockSteps: [0, 0, 100, 4000] });
    const lock = CE.createPostgresLock({ prisma: f.client, clock: f.clock });
    let ran = false;
    await assert.rejects(lock.withLock(['2099-06-16', '2099-06-17'], async () => { ran = true; }), (e) => {
      assert.equal(e.code, 'capacity_lock_busy');
      assert.equal(e.lockWait.reason, 'lock_timeout');
      assert.equal(e.lockWait.sqlState, '55P03');
      assert.equal(e.lockWait.acquired, 1);
      assert.equal(e.cause, raw);
      return true;
    });
    assert.equal(ran, false);
  });

  it('any other database error propagates unchanged (not reported as contention)', async () => {
    const raw = Object.assign(new Error('connection reset'), { code: 'P1017' });
    const f = fakeClient({ failOnLockCall: { n: 1, error: raw }, clockSteps: [0, 0, 0] });
    const lock = CE.createPostgresLock({ prisma: f.client, clock: f.clock });
    await assert.rejects(lock.withLock(['2099-06-16'], async () => null), (e) => e === raw);
  });

  it('the default budget is 4 s and is reported by the lock', () => {
    assert.equal(CE.LOCK_ACQUIRE_BUDGET_MS, 4000);
    assert.equal(CE.createPostgresLock({ prisma: {} }).acquireBudgetMs, 4000);
  });
});

/* ------------------------------------------------- entry points (fake lock) */

describe('every atomic entry point turns contention into a retryable 503 with no write', () => {
  let spyReserve;
  let reserveCalls;
  beforeEach(() => {
    reserveCalls = 0;
    spyReserve = SlotIndex.reserveBookedSpan;
    SlotIndex.reserveBookedSpan = async (...a) => { reserveCalls += 1; return spyReserve(...a); };
    CC.setCheckoutLockFactory(() => busyLock());
  });
  afterEach(() => { SlotIndex.reserveBookedSpan = spyReserve; });

  const isBusy = (r) => {
    assert.equal(r.ok, false);
    assert.equal(r.error, 'booking_verification_unavailable');
    assert.equal(r.statusCode, 503);
    assert.equal(r.reason, 'capacity_lock_busy');
    assert.equal(r.retryable, true);
    assert.equal(r.retryAfterSeconds, 2);
  };

  it('public checkout: draft hold and finalization', async () => {
    isBusy(await CC.holdDraft({ ...pending('CD1-D1'), isDraft: true, kind: 'draft' }, { config, env: ATOMIC_ONLY, nowMs: NOW }));
    isBusy(await CC.reserveFinal(pending('CD1-F1'), NOW, { config, env: ATOMIC_ONLY }));
    assert.equal(index.data.size, 0);
    assert.equal(reserveCalls, 0, 'no fallback to the unprotected reservation');
  });

  it('administrative creation: nothing written, booking not created', async () => {
    let wrote = 0;
    const r = await CC.createWithCapacity({ booking: pending('CD1-A1'), write: async () => { wrote += 1; return { ok: true }; }, config, env: ATOMIC_ONLY, nowMs: NOW });
    isBusy(r);
    assert.equal(wrote, 0);
    assert.equal(index.data.size, 0);
  });

  it('administrative creation through admin-booking-mutations keeps the 503 reason', async () => {
    const body = { firstName: 'T', phone: '2015550100', zipCode: '07601', vehicles: [{ cat: 'cars', pkgId: 'maint', tierKey: 'small', addons: [] }], preferredDate: DATE, preferredTime: '12:00 PM' };
    const r = await createAdminAppointment(bookings, body, { env: ATOMIC_ONLY });
    assert.equal(r.ok, false);
    assert.equal(r.statusCode, 503);
    assert.equal(r.reason, 'capacity_lock_busy');
    assert.equal(bookings._data.size, 0);
  });

  it('manual confirmation and Confirm & Assign path: run never called, booking stays pending, no revenue', async () => {
    seed(pending('CD1-C1'));
    let ran = 0;
    const r = await CC.protectConfirmation({ bookingId: 'CD1-C1', env: ON, run: async () => { ran += 1; return { ok: true }; }, config, nowMs: NOW });
    isBusy(r);
    assert.equal(ran, 0);
    const t = await withEnv(ON, () => BookingConfirm.confirmBookingTransition({ bookingId: 'CD1-C1' }));
    assert.equal(t.ok, false);
    assert.equal(t.statusCode, 503);
    assert.equal(t.reason, 'capacity_lock_busy');
    assert.equal((await stored('CD1-C1')).appointmentStatus, 'pending_review');
    assert.deepEqual(revenueCalls, []);
  });

  it('rescheduling (relocate): nothing moved', async () => {
    const prev = pending('CD1-R1');
    const next = pending('CD1-R1', '12:00 PM', { preferredDate: DATE2 });
    isBusy(await CC.relocate({ previous: prev, next, config, env: ATOMIC_ONLY, nowMs: NOW }));
    assert.equal(index.data.size, 0);
  });

  it('gates off: the lock is never used and behavior is the previous one', async () => {
    const calls = { n: 0 };
    CC.setCheckoutLockFactory(() => busyLock(calls));
    const r = await CC.reserveFinal(pending('CD1-OFF'), NOW, { config, env: {} });
    assert.equal(r.ok, true);
    seed(pending('CD1-OFF2'));
    let ran = 0;
    await CC.protectConfirmation({ bookingId: 'CD1-OFF2', env: {}, run: async () => { ran += 1; return { ok: true }; } });
    assert.equal(ran, 1);
    assert.equal(calls.n, 0);
  });
});

describe('HTTP responses for contention: 503 + Retry-After, no notification', () => {
  const updateBooking = require('../netlify/functions/update-booking');
  const { createAdminSession } = require('../netlify/lib/admin-security');
  let notifyCalls;
  let origNotify;
  let origTransition;
  let origFetch;
  let fetchCalls;
  const saved = {};
  beforeEach(() => {
    for (const k of ['ADMIN_DASH_PASSWORD', 'ADMIN_SESSION_SECRET', 'RESEND_API_KEY']) saved[k] = process.env[k];
    process.env.ADMIN_DASH_PASSWORD = 'Test-Admin-99';
    process.env.ADMIN_SESSION_SECRET = 's'.repeat(40);
    process.env.RESEND_API_KEY = 'test-key-not-real';
    notifyCalls = 0;
    origNotify = Notifications.notifyConfirmed;
    Notifications.notifyConfirmed = async (b) => { notifyCalls += 1; return b; };
    origTransition = BookingConfirm.confirmBookingTransition;
    origFetch = globalThis.fetch;
    fetchCalls = 0;
    globalThis.fetch = async () => { fetchCalls += 1; return { ok: true, json: async () => ({}) }; };
    updateBooking.setBookingStoreOverride(bookings);
  });
  afterEach(() => {
    Notifications.notifyConfirmed = origNotify;
    BookingConfirm.confirmBookingTransition = origTransition;
    globalThis.fetch = origFetch;
    updateBooking.setBookingStoreOverride(null);
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  });

  it('update-booking confirmation under contention → 503, Retry-After: 2, retry message, nothing sent or changed', async () => {
    seed(pending('CD1-UB', '10:00 AM', { email: 'customer@example.test' }));
    const before = await stored('CD1-UB');
    BookingConfirm.confirmBookingTransition = async () => ({ ok: false, error: 'booking_verification_unavailable', statusCode: 503, reason: 'capacity_lock_busy', retryable: true, retryAfterSeconds: 2 });
    const session = await createAdminSession('admin');
    const res = await updateBooking.handler({ httpMethod: 'POST', headers: { 'x-admin-key': session.token }, body: JSON.stringify({ bookingId: 'CD1-UB', updates: { appointmentStatus: 'confirmed' } }) });
    const body = JSON.parse(res.body);
    assert.equal(res.statusCode, 503);
    assert.equal(res.headers['Retry-After'], '2');
    assert.equal(body.reason, 'capacity_lock_busy');
    assert.equal(body.retryable, true);
    assert.match(body.userMessage, /try again/i);
    assert.equal(notifyCalls, 0);
    assert.equal(fetchCalls, 0);
    assert.deepEqual(await stored('CD1-UB'), before);
  });

  it('a genuine capacity conflict keeps its 409 (contention is not a capacity answer)', async () => {
    seed(pending('CD1-UB2'));
    BookingConfirm.confirmBookingTransition = async () => ({ ok: false, error: 'capacity_conflict', statusCode: 409 });
    const session = await createAdminSession('admin');
    const res = await updateBooking.handler({ httpMethod: 'POST', headers: { 'x-admin-key': session.token }, body: JSON.stringify({ bookingId: 'CD1-UB2', updates: { appointmentStatus: 'confirmed' } }) });
    assert.equal(res.statusCode, 409);
    assert.equal(res.headers['Retry-After'], undefined);
    assert.equal(JSON.parse(res.body).reason, undefined);
  });
});

/* ---------------------------------------------------- real PostgreSQL */

const PG_URL = process.env.DATABASE_URL;
const PG_OK = Isolation.disposableDatabase(PG_URL).ok && !Isolation.disposableDatabase(PG_URL).stub;

describe('real PostgreSQL bounded wait (verified disposable database)', { skip: !PG_OK && 'no verified disposable PostgreSQL configured' }, () => {
  const { PrismaClient } = require('@prisma/client');
  const { PrismaPg } = require('@prisma/adapter-pg');
  const clients = [];
  const client = (opts = {}) => {
    const c = new PrismaClient({ adapter: new PrismaPg({ connectionString: PG_URL, ...opts }) });
    clients.push(c);
    return c;
  };
  afterEach(async () => { while (clients.length) await clients.pop().$disconnect().catch(() => null); });

  const K = (s) => `~bounded-wait-test~${s}`; // never a date: cannot collide with real day keys
  const hold = (lock, keys, ms, ev = {}) => lock.withLock(keys, async () => { ev.acquired = Date.now(); await sleep(ms); ev.releasing = Date.now(); });
  // Transaction-scoped probe: released at the end of its own transaction (never a session lock on a pooled connection).
  const tryFree = async (c, key) => {
    const rows = await c.$transaction((tx) => tx.$queryRawUnsafe('SELECT pg_try_advisory_xact_lock(hashtextextended($1, 0)) AS got', `${CE.LOCK_PREFIX}${key}`));
    return rows[0].got === true;
  };
  const lockTimeoutInNewTx = (c) => c.$transaction((tx) => tx.$queryRawUnsafe("SELECT current_setting('lock_timeout') AS v")).then((r) => r[0].v);

  it('uncontended acquisition succeeds well inside the budget', async () => {
    let info;
    const lock = CE.createPostgresLock({ prisma: client(), onAcquired: (d) => { info = d; } });
    const t = Date.now();
    let ran = false;
    await lock.withLock([K('u1'), K('u2')], async () => { ran = true; });
    timing('uncontended', { totalMs: Date.now() - t, lockElapsedMs: info.elapsedMs, keys: info.keys });
    assert.equal(ran, true);
    assert.equal(info.acquired, 2);
    assert.ok(info.elapsedMs < 500, String(info.elapsedMs));
  });

  it('contention that clears within the budget: the waiter acquires after the holder', async () => {
    const holderEv = {};
    const h = hold(CE.createPostgresLock({ prisma: client() }), [K('c1')], 800, holderEv);
    await sleep(100);
    const t = Date.now();
    let got;
    await CE.createPostgresLock({ prisma: client() }).withLock([K('c1')], async () => { got = Date.now(); });
    await h;
    timing('contention_clears', { waitMs: got - t, holderMs: 800 });
    assert.ok(got >= holderEv.releasing - 25, 'serialized');
    assert.ok(got - t < 4000);
  });

  it('contention past the budget: PostgreSQL ends the wait (55P03) before the holder releases; reacquisition succeeds afterwards', async () => {
    const holderEv = {};
    // 2.5 s holder: the same maximum the production diagnostic uses.
    const h = hold(CE.createPostgresLock({ prisma: client() }), [K('t1')], 2500, holderEv);
    await sleep(100);
    const waiterClient = client();
    const waiter = CE.createPostgresLock({ prisma: waiterClient, acquireBudgetMs: 1000 });
    const t = Date.now();
    let err = null;
    let ran = false;
    try { await waiter.withLock([K('t1')], async () => { ran = true; }); } catch (e) { err = e; }
    const elapsed = Date.now() - t;
    const holderStillHolding = !holderEv.releasing;
    timing('timeout_past_budget', { elapsedMs: elapsed, budgetMs: 1000, holderMs: 2500, holderStillHolding, lockWait: err && err.lockWait, rawShape: err && err.cause && { name: err.cause.name, code: err.cause.code, metaCode: err.cause.meta && err.cause.meta.code, adapterCode: err.cause.meta && err.cause.meta.driverAdapterError && err.cause.meta.driverAdapterError.cause && err.cause.meta.driverAdapterError.cause.originalCode, message: String(err.cause.message).slice(0, 160) } });
    assert.ok(err, 'timed out');
    assert.equal(err.code, 'capacity_lock_busy');
    assert.equal(err.lockWait.reason, 'lock_timeout');
    assert.equal(CE.isLockTimeoutError(err.cause), true, 'real driver error is recognized as 55P03');
    assert.equal(ran, false);
    assert.ok(holderStillHolding, 'ended by PostgreSQL, not by the holder releasing');
    assert.ok(elapsed >= 950 && elapsed <= 1600, String(elapsed));
    await h;
    const r0 = Date.now();
    await waiter.withLock([K('t1')], async () => null);
    timing('reacquire_after_timeout', { ms: Date.now() - r0 });
    assert.ok(Date.now() - r0 < 500);
  });

  it('cumulative budget across dates: one budget for all, previously acquired locks are released on failure', async () => {
    const h1 = hold(CE.createPostgresLock({ prisma: client() }), [K('m1')], 600);
    const h2Ev = {};
    const h2 = hold(CE.createPostgresLock({ prisma: client() }), [K('m2')], 2500, h2Ev);
    await sleep(100);
    const probe = client();
    const t = Date.now();
    let err = null;
    try { await CE.createPostgresLock({ prisma: client(), acquireBudgetMs: 1000 }).withLock([K('m2'), K('m1')], async () => null); } catch (e) { err = e; }
    const elapsed = Date.now() - t;
    const m1Free = await tryFree(probe, K('m1'));
    const m2Held = !(await tryFree(probe, K('m2')));
    await Promise.all([h1, h2]);
    timing('cumulative', { elapsedMs: elapsed, budgetMs: 1000, perDateBudgetWouldFailNearMs: 500 + 1000, lockWait: err && err.lockWait });
    assert.ok(err);
    assert.equal(err.code, 'capacity_lock_busy');
    assert.equal(err.lockWait.acquired, 1, 'm1 was held when m2 timed out');
    assert.ok(elapsed <= 1600, `cumulative, not per date: ${elapsed}`);
    assert.ok(m1Free, 'the lock acquired before the failure was released by the rollback');
    assert.ok(m2Held, 'probe ran while the second holder still held');
  });

  it('transaction-local: lock_timeout never leaks into the next transaction on the same connection', async () => {
    const single = client({ max: 1 });
    const baseline = await lockTimeoutInNewTx(single);
    const h = hold(CE.createPostgresLock({ prisma: client() }), [K('l1')], 1500);
    await sleep(100);
    await assert.rejects(CE.createPostgresLock({ prisma: single, acquireBudgetMs: 300 }).withLock([K('l1')], async () => null));
    const afterTimeout = await lockTimeoutInNewTx(single);
    await h;
    let inside;
    await CE.createPostgresLock({ prisma: single }).withLock([K('l1')], async () => { inside = true; });
    const afterSuccess = await lockTimeoutInNewTx(single);
    timing('no_leak', { baseline, afterTimeout, afterSuccess });
    assert.equal(inside, true);
    assert.equal(afterTimeout, baseline);
    assert.equal(afterSuccess, baseline);
  });

  it('a pre-existing lock_timeout policy (role/session default) is restored for the work after acquisition and afterwards', async () => {
    const single = client({ max: 1 });
    await single.$executeRawUnsafe("SET lock_timeout = '7s'"); // session default on the only pooled connection
    try {
      let txRef = null;
      const proxied = { $transaction: (fn, opts) => single.$transaction((tx) => { txRef = tx; return fn(tx); }, opts) };
      let duringWork;
      await CE.createPostgresLock({ prisma: proxied }).withLock([K('p1'), K('p2')], async () => {
        duringWork = (await txRef.$queryRawUnsafe("SELECT current_setting('lock_timeout') AS v"))[0].v;
      });
      const after = await lockTimeoutInNewTx(single);
      timing('policy_restore', { sessionDefault: '7s', duringWork, after });
      assert.equal(duringWork, '7s', 'the work keeps the policy that was in force, not a blanket 0');
      assert.equal(after, '7s');
    } finally {
      await single.$executeRawUnsafe('RESET lock_timeout');
    }
  });

  it('a failed acquisition rolls back: earlier statements of the transaction leave nothing behind', async () => {
    const c = client();
    await c.$executeRawUnsafe('CREATE TABLE IF NOT EXISTS bounded_wait_probe (id text PRIMARY KEY)');
    await c.$executeRawUnsafe('DELETE FROM bounded_wait_probe');
    const h = hold(CE.createPostgresLock({ prisma: client() }), [K('r2')], 1500);
    await sleep(100);
    // Same transaction shape as the engine, with a write BEFORE the second lock:
    const waiter = client();
    await assert.rejects(waiter.$transaction(async (tx) => {
      await tx.$queryRawUnsafe("SELECT set_config('lock_timeout', $1, true)", '300ms');
      await tx.$queryRawUnsafe('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))::text', `${CE.LOCK_PREFIX}${K('r1')}`);
      await tx.$executeRawUnsafe("INSERT INTO bounded_wait_probe (id) VALUES ('should-roll-back')");
      await tx.$queryRawUnsafe('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))::text', `${CE.LOCK_PREFIX}${K('r2')}`);
    }), (e) => CE.isLockTimeoutError(e));
    const rows = await c.$queryRawUnsafe('SELECT count(*)::int AS n FROM bounded_wait_probe');
    assert.equal(rows[0].n, 0);
    assert.equal(await tryFree(c, K('r1')), true);
    await h;
    await c.$executeRawUnsafe('DROP TABLE IF EXISTS bounded_wait_probe');
  });

  it('independent clients: concurrent operations on one key all serialize without overlap', async () => {
    const evs = Array.from({ length: 4 }, () => ({}));
    await Promise.all(evs.map((ev) => hold(CE.createPostgresLock({ prisma: client() }), [K('i1')], 150, ev)));
    const sorted = [...evs].sort((a, b) => a.acquired - b.acquired);
    for (let i = 1; i < sorted.length; i += 1) assert.ok(sorted[i].acquired >= sorted[i - 1].releasing - 25, 'no overlapping holders');
    timing('independent_clients', { spanMs: sorted[3].releasing - sorted[0].acquired });
  });

  it('checkout + confirmation through the real lock: contention → 503 busy, no index write, no confirmation, no notification', async () => {
    const holderLock = CE.createPostgresLock({ prisma: client() });
    const h = holderLock.withLock([DATE], () => sleep(1500));
    await sleep(100);
    CC.setCheckoutLockFactory(() => CE.createPostgresLock({ prisma: client(), acquireBudgetMs: 400 }));
    seed(pending('CD1-PGB'));
    let notified = 0;
    const origNotify = Notifications.notifyConfirmed;
    Notifications.notifyConfirmed = async (b) => { notified += 1; return b; };
    try {
      const fin = await CC.reserveFinal(pending('CD1-PGF'), NOW, { config, env: ATOMIC_ONLY });
      const conf = await withEnv(ON, () => BookingConfirm.confirmAppointment({ bookingId: 'CD1-PGB', deps: { notifyConfirmed: async () => { notified += 1; } } }));
      assert.equal(fin.statusCode, 503);
      assert.equal(fin.reason, 'capacity_lock_busy');
      assert.equal(conf.ok, false);
      assert.equal(conf.statusCode, 503);
      assert.equal(index.writes, 0, 'no occupancy index mutation');
      assert.equal((await stored('CD1-PGB')).appointmentStatus, 'pending_review');
      assert.equal(notified, 0);
      assert.deepEqual(revenueCalls, []);
    } finally {
      Notifications.notifyConfirmed = origNotify;
      await h;
    }
  });
});
