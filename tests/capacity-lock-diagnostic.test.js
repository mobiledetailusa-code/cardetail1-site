'use strict';

/**
 * Temporary production lock diagnostic: refusal order, synthetic lock
 * isolation, redaction, limits, and the real PostgreSQL scenarios (disposable
 * database only; skipped without one).
 */

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');

const Diag = require('../netlify/lib/lock-diagnostic');
const fn = require('../netlify/functions/capacity-lock-diagnostic');
const Isolation = require('../netlify/lib/test-isolation');
const CE = require('../netlify/lib/capacity-engine');

const ACK = fn.ACKNOWLEDGEMENT;
const ORIGIN = 'https://cardetail1.com';
const openUntil = () => new Date(Date.now() + 30 * 60 * 1000).toISOString();

const saved = {};
function setEnv(vars) {
  for (const [k, v] of Object.entries(vars)) {
    if (!(k in saved)) saved[k] = process.env[k];
    if (v === undefined) delete process.env[k]; else process.env[k] = v;
  }
}
function restoreEnv() {
  for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  for (const k of Object.keys(saved)) delete saved[k];
}

function post(body, { origin = ORIGIN, method = 'POST', headers = {} } = {}) {
  return fn.handler({
    httpMethod: method,
    headers: { ...(origin ? { origin } : {}), 'x-admin-key': 'session', ...headers },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
}
const parse = (r) => JSON.parse(r.body);

/** deps that record whether PostgreSQL would have been touched. */
function spyDeps(overrides = {}) {
  const touched = { count: 0 };
  const client = {
    async $queryRawUnsafe() { touched.count += 1; return [{ ok: 1, got: true, n: 0 }]; },
    async $transaction(work) { touched.count += 1; return work(client); },
    async $disconnect() {},
  };
  return {
    touched,
    deps: () => ({
      prisma: client,
      createIsolatedClient: () => client,
      createLock: () => ({ withLock: async (keys, work) => { touched.count += 1; return work(); } }),
      lockPrefix: CE.LOCK_PREFIX,
      mechanism: () => 'direct_postgres',
      ...overrides,
    }),
  };
}

beforeEach(() => {
  Diag._resetLimitsForTests();
  setEnv({ CD1_LOCK_DIAGNOSTIC_UNTIL: openUntil() });
});
afterEach(() => {
  fn.setTestOverrides(null);
  restoreEnv();
});

describe('refuses before PostgreSQL', () => {
  it('gate unset, invalid, expired or longer than 2 h → 404 and the database is never touched', async () => {
    const spy = spyDeps();
    fn.setTestOverrides({ verifyAdminKey: async () => ({ ok: true }), deps: spy.deps });
    for (const value of [undefined, 'yes', 'true', new Date(Date.now() - 1000).toISOString(), new Date(Date.now() + 3 * 3600 * 1000).toISOString()]) {
      setEnv({ CD1_LOCK_DIAGNOSTIC_UNTIL: value });
      const r = await post({ operation: 'basic', acknowledge: ACK });
      assert.equal(r.statusCode, 404, String(value));
      assert.equal(parse(r).error, 'not_found');
    }
    assert.equal(spy.touched.count, 0);
  });

  it('gate math: open only while now < until ≤ now + 2 h', () => {
    const now = Date.parse('2026-12-01T10:00:00Z');
    assert.equal(Diag.diagnosticGate({ CD1_LOCK_DIAGNOSTIC_UNTIL: '2026-12-01T11:59:00Z' }, now).open, true);
    assert.equal(Diag.diagnosticGate({ CD1_LOCK_DIAGNOSTIC_UNTIL: '2026-12-01T12:00:01Z' }, now).reason, 'window_too_long');
    assert.equal(Diag.diagnosticGate({ CD1_LOCK_DIAGNOSTIC_UNTIL: '2026-12-01T09:59:59Z' }, now).reason, 'expired');
    assert.equal(Diag.diagnosticGate({}, now).reason, 'unset');
    // Expires by itself without a redeploy.
    assert.equal(Diag.diagnosticGate({ CD1_LOCK_DIAGNOSTIC_UNTIL: '2026-12-01T11:00:00Z' }, Date.parse('2026-12-01T11:00:00Z')).open, false);
  });

  it('non-POST methods → 405 (even with the gate open)', async () => {
    const spy = spyDeps();
    fn.setTestOverrides({ verifyAdminKey: async () => ({ ok: true }), deps: spy.deps });
    for (const method of ['GET', 'PUT', 'DELETE', 'OPTIONS', 'PATCH']) {
      assert.equal((await post({ operation: 'basic', acknowledge: ACK }, { method })).statusCode, 405, method);
    }
    assert.equal(spy.touched.count, 0);
  });

  it('missing or untrusted origin → 403', async () => {
    const spy = spyDeps();
    fn.setTestOverrides({ verifyAdminKey: async () => ({ ok: true }), deps: spy.deps });
    for (const origin of ['', 'https://evil.example', 'https://cardetail1.com.evil.example', 'http://cardetail1.com', 'https://x--cardetail1.netlify.app', 'null']) {
      assert.equal((await post({ operation: 'basic', acknowledge: ACK }, { origin })).statusCode, 403, origin);
    }
    assert.equal(spy.touched.count, 0);
  });

  it('missing and invalid admin authentication → 401 (real verifier)', async () => {
    setEnv({ ADMIN_DASH_PASSWORD: 'Test-Admin-99', ADMIN_SESSION_SECRET: 's'.repeat(40) });
    const spy = spyDeps();
    fn.setTestOverrides({ deps: spy.deps });
    const none = await fn.handler({ httpMethod: 'POST', headers: { origin: ORIGIN }, body: JSON.stringify({ operation: 'basic', acknowledge: ACK }) });
    assert.equal(none.statusCode, 401);
    const bogus = await post({ operation: 'basic', acknowledge: ACK }, { headers: { 'x-admin-key': 'not-a-session', authorization: 'Bearer forged' } });
    assert.equal(bogus.statusCode, 401);
    assert.equal(spy.touched.count, 0);
  });

  it('a valid admin session passes authentication (real verifier)', async () => {
    setEnv({ ADMIN_DASH_PASSWORD: 'Test-Admin-99', ADMIN_SESSION_SECRET: 's'.repeat(40) });
    const { createAdminSession } = require('../netlify/lib/admin-security');
    const session = await createAdminSession('admin');
    const spy = spyDeps();
    fn.setTestOverrides({ deps: spy.deps });
    const r = await post({ operation: 'hold', acknowledge: ACK }, { headers: { 'x-admin-key': session.token } });
    assert.equal(r.statusCode, 200, r.body);
  });

  it('acknowledgement, operation and body are fixed: anything else → 400', async () => {
    const spy = spyDeps();
    fn.setTestOverrides({ verifyAdminKey: async () => ({ ok: true }), deps: spy.deps });
    const cases = [
      [{ operation: 'basic' }, 'acknowledgement_required'],
      [{ operation: 'basic', acknowledge: 'yes' }, 'acknowledgement_required'],
      [{ operation: 'drop', acknowledge: ACK }, 'invalid_operation'],
      [{ operation: 'basic', acknowledge: ACK, sql: 'SELECT 1' }, 'unexpected_fields'],
      [{ operation: 'hold', acknowledge: ACK, lockKey: '2026-12-01' }, 'unexpected_fields'],
      ['not json', 'invalid_json'],
      [[1, 2], 'invalid_body'],
    ];
    for (const [body, error] of cases) {
      const r = await post(body);
      assert.equal(r.statusCode, 400, JSON.stringify(body));
      assert.equal(parse(r).error, error);
    }
    assert.equal(spy.touched.count, 0);
  });

  it('database unconfigured → 503 without running anything', async () => {
    fn.setTestOverrides({ verifyAdminKey: async () => ({ ok: true }), deps: () => ({ prisma: null }) });
    const r = await post({ operation: 'basic', acknowledge: ACK });
    assert.equal(r.statusCode, 503);
    assert.equal(parse(r).error, 'database_unconfigured');
  });
});

describe('limits', () => {
  it('one request in flight per instance: a concurrent request → 429 diagnostic_busy', async () => {
    let releaseHold;
    const gate = new Promise((r) => { releaseHold = r; });
    const spy = spyDeps({ createLock: () => ({ withLock: async (k, work) => { await gate; return work(); } }) });
    fn.setTestOverrides({ verifyAdminKey: async () => ({ ok: true }), deps: spy.deps });
    const first = post({ operation: 'hold', acknowledge: ACK });
    await new Promise((r) => setTimeout(r, 20));
    const second = await post({ operation: 'hold', acknowledge: ACK });
    assert.equal(second.statusCode, 429);
    assert.equal(parse(second).error, 'diagnostic_busy');
    releaseHold();
    assert.equal((await first).statusCode, 200);
  });

  it('at most 6 requests per minute per instance', async () => {
    const spy = spyDeps({ createLock: () => ({ withLock: async (k, work) => work() }) });
    fn.setTestOverrides({ verifyAdminKey: async () => ({ ok: true }), deps: spy.deps });
    const codes = [];
    for (let i = 0; i < 7; i += 1) codes.push((await post({ operation: 'hold', acknowledge: ACK })).statusCode);
    assert.deepEqual(codes, [200, 200, 200, 200, 200, 200, 429]);
  });

  it('each operation has a hard time budget below the function timeout', () => {
    assert.ok(Diag.LIMITS.budgetMs <= 7000);
    assert.ok(Diag.LIMITS.holdMs + Diag.LIMITS.timeoutHoldMs + Diag.LIMITS.probeRetryMs < Diag.LIMITS.budgetMs);
    assert.ok(Diag.LIMITS.crossHoldMs <= 2000);
    // Bounded-wait extension: no holding time above the original 2.5 s maximum,
    // and every holder exceeds the 1 s test budget by a clear margin.
    for (const k of ['holdMs', 'timeoutHoldMs', 'cumulativeFirstHoldMs', 'cumulativeSecondHoldMs', 'crossHoldMs']) assert.ok(Diag.LIMITS[k] <= 2500, k);
    assert.ok(Diag.LIMITS.timeoutHoldMs >= Diag.LIMITS.waiterTimeoutMs + Diag.LIMITS.boundedSlackMs + 500);
    assert.ok(Diag.LIMITS.cumulativeSecondHoldMs >= Diag.LIMITS.waiterTimeoutMs + Diag.LIMITS.boundedSlackMs);
    assert.ok(Diag.LIMITS.waiterTimeoutMs < CE.LOCK_ACQUIRE_BUDGET_MS);
    assert.deepEqual([...Diag.OPERATIONS], ['basic', 'contention', 'cumulative', 'hold']);
  });

  it('classifies which layer ended a wait: PostgreSQL lock_timeout vs Prisma transaction timeout', () => {
    const busy = Object.assign(new Error('capacity_lock_busy'), { code: 'capacity_lock_busy', lockWait: { reason: 'lock_timeout', sqlState: '55P03', acquired: 0, keys: 1, elapsedMs: 1003, budgetMs: 1000 } });
    assert.equal(Diag.classifyLockFailure(busy).source, 'postgres_lock_timeout');
    assert.equal(Diag.classifyLockFailure({ ...busy, code: 'capacity_lock_busy', lockWait: { reason: 'budget_exhausted' } }).source, 'acquisition_budget_exhausted');
    assert.equal(Diag.classifyLockFailure({ code: 'P2028' }).source, 'prisma_transaction_timeout');
    assert.equal(Diag.classifyLockFailure(null).source, 'none');
  });
});

describe('synthetic lock isolation', () => {
  it('every diagnostic key is fixed, namespaced and can never be a booking date', () => {
    assert.equal(Diag.ALL_KEYS.length, 9);
    assert.equal(Diag.OP_KEYS.length, 7);
    assert.equal(Diag.SLOT_KEYS.length, 2);
    for (const k of Diag.ALL_KEYS) {
      assert.ok(Diag.isSyntheticKey(k), k);
      assert.doesNotMatch(k, /^\d{4}-\d{2}-\d{2}$/);
      assert.ok(k.startsWith('~'), 'real keys start with a digit');
    }
    for (const k of ['2026-12-01', '2099-06-16', '', '~lock-diagnostic~other', 'cd1-capacity-day:2026-12-01']) assert.equal(Diag.isSyntheticKey(k), false, k);
  });

  it('the caller cannot choose a key: no operation reads one from the request', () => {
    const src = require('fs').readFileSync(require.resolve('../netlify/functions/capacity-lock-diagnostic.js'), 'utf8');
    assert.doesNotMatch(src, /body\.(key|lockKey|keys|sql|query)/);
    const lib = require('fs').readFileSync(require.resolve('../netlify/lib/lock-diagnostic.js'), 'utf8');
    assert.doesNotMatch(lib, /\$executeRaw|INSERT|UPDATE |DELETE |CREATE |DROP |ALTER |TRUNCATE/i);
  });
});

describe('redaction', () => {
  it('URLs, credentials, hosts and the configured DATABASE_URL never leave the function', async () => {
    setEnv({ DATABASE_URL: 'postgres://stub/stub' });
    const secretUrl = 'prisma+postgres://accelerate.prisma-data.net/?api_key=SECRET-KEY-123';
    const failing = {
      async $queryRawUnsafe() { const e = new Error(`connect failed ${secretUrl} password=hunter2 host db.prisma.io 10.1.2.3:5432 postgres://stub/stub`); e.code = 'P1001'; throw e; },
      async $transaction(work) { return work({ $queryRawUnsafe: async () => [{ got: true }] }); },
      async $disconnect() {},
    };
    fn.setTestOverrides({
      verifyAdminKey: async () => ({ ok: true }),
      deps: () => ({ prisma: failing, createIsolatedClient: () => failing, createLock: () => ({ withLock: async () => { throw new Error(`lock failed ${secretUrl}`); } }), lockPrefix: CE.LOCK_PREFIX, mechanism: () => 'prisma_accelerate' }),
    });
    const logs = [];
    const orig = console.log;
    console.log = (...a) => logs.push(a.join(' '));
    let r;
    try {
      r = await post({ operation: 'basic', acknowledge: ACK });
    } finally {
      console.log = orig;
    }
    const text = r.body + logs.join('\n');
    for (const secret of ['SECRET-KEY-123', 'hunter2', 'accelerate.prisma-data.net', 'db.prisma.io', '10.1.2.3', 'postgres://stub/stub']) {
      assert.ok(!text.includes(secret), `leaked ${secret}`);
    }
    const body = parse(r);
    assert.equal(body.result, 'fail');
    assert.equal(body.scenarios.find((s) => s.name === 'connectivity').error.code, 'P1001');
  });

  it('the response carries no booking, customer or connection fields', async () => {
    const spy = spyDeps();
    fn.setTestOverrides({ verifyAdminKey: async () => ({ ok: true }), deps: spy.deps });
    const r = await post({ operation: 'basic', acknowledge: ACK });
    assert.doesNotMatch(r.body, /DATABASE_URL|postgres:\/\/|booking|customer|email|phone/i);
    assert.equal(r.headers['Cache-Control'], 'no-store');
  });
});

describe('global slot and activation window', () => {
  it('slot acquisition failure (database unavailable) → 503 with a redacted reason, nothing else runs', async () => {
    const secret = 'prisma+postgres://accelerate.prisma-data.net/?api_key=SLOT-SECRET';
    let ran = 0;
    const dead = { async $transaction() { throw new Error('cannot connect ' + secret + ' token=abc'); }, async $queryRawUnsafe() { ran += 1; return []; }, async $disconnect() {} };
    fn.setTestOverrides({ verifyAdminKey: async () => ({ ok: true }), deps: () => ({ prisma: dead, createIsolatedClient: () => dead, createLock: () => ({ withLock: async () => { ran += 1; } }), lockPrefix: CE.LOCK_PREFIX, mechanism: () => 'prisma_accelerate' }) });
    const r = await post({ operation: 'basic', acknowledge: ACK });
    assert.equal(r.statusCode, 503);
    assert.equal(parse(r).error, 'database_unavailable');
    assert.ok(!r.body.includes('SLOT-SECRET') && !r.body.includes('token=abc') && !r.body.includes('accelerate.prisma-data.net'));
    assert.equal(ran, 0);
  });

  it('no free global slot → 429 diagnostic_capacity_reached without running the operation', async () => {
    let ran = 0;
    const busy = { async $transaction(work) { return work({ $queryRawUnsafe: async () => [{ got: false }] }); }, async $queryRawUnsafe() { ran += 1; return []; }, async $disconnect() {} };
    fn.setTestOverrides({ verifyAdminKey: async () => ({ ok: true }), deps: () => ({ prisma: busy, createIsolatedClient: () => busy, createLock: () => ({ withLock: async () => { ran += 1; } }), lockPrefix: CE.LOCK_PREFIX, mechanism: () => 'direct_postgres' }) });
    const r = await post({ operation: 'hold', acknowledge: ACK });
    assert.equal(r.statusCode, 429);
    assert.equal(parse(r).error, 'diagnostic_capacity_reached');
    assert.equal(ran, 0);
  });

  it('the activation window closing during a request stops further scenarios', async () => {
    const spy = spyDeps();
    let calls = 0;
    const deps = { ...spy.deps(), gateOpen: () => { calls += 1; return calls <= 2; } };
    const out = await Diag.runBasic(deps);
    const closed = out.scenarios.filter((s) => s.reason === 'activation_window_closed');
    assert.ok(closed.length >= 5, JSON.stringify(out.scenarios));
    assert.equal(out.result, 'inconclusive');
    const hold = await Diag.runHold({ ...spy.deps(), gateOpen: () => false });
    assert.equal(hold.reason, 'activation_window_closed');
  });
});

describe('cross-invocation evaluation', () => {
  const part = (id, req, acq, rel) => ({ participant: { instanceId: id, requestedAt: req, acquiredAt: acq, releasingAt: rel, waitMs: acq - req } });
  it('serialized + different instance ids → cross-instance pass', () => {
    const e = Diag.evaluateCrossInvocation(part('i1', 0, 10, 2010), part('i2', 5, 2015, 4015));
    assert.equal(e.crossInvocation, 'pass');
    assert.equal(e.crossInstance, 'pass');
  });
  it('serialized but same instance id → invocations proven, instances NOT claimed', () => {
    const e = Diag.evaluateCrossInvocation(part('i1', 0, 10, 2010), part('i1', 5, 2015, 4015));
    assert.equal(e.crossInvocation, 'pass');
    assert.equal(e.crossInstance, 'inconclusive');
  });
  it('overlapping lock intervals → fail; non-overlapping requests → inconclusive', () => {
    assert.equal(Diag.evaluateCrossInvocation(part('i1', 0, 10, 2010), part('i2', 5, 500, 2500)).crossInvocation, 'fail');
    assert.equal(Diag.evaluateCrossInvocation(part('i1', 0, 10, 2010), part('i2', 3000, 3001, 5001)).crossInvocation, 'inconclusive');
    assert.equal(Diag.evaluateCrossInvocation(part('i1', 0, 10, 2010), null).crossInvocation, 'inconclusive');
  });
});

describe('existing test-isolation safeguards still apply', () => {
  it('an independent client cannot be built for a production database inside tests', () => {
    setEnv({ DATABASE_URL: 'prisma+postgres://accelerate.prisma-data.net/?api_key=fake' });
    const prisma = require('../netlify/lib/prisma');
    assert.throws(() => prisma.createIsolatedPrismaClient(), /test_isolation_database_refused/);
    assert.equal(prisma.connectionMechanism(), 'prisma_accelerate');
  });
});

/* ---------------------------------------------------- real PostgreSQL */

const PG_URL = process.env.DATABASE_URL;
const PG_OK = Isolation.disposableDatabase(PG_URL).ok && !Isolation.disposableDatabase(PG_URL).stub;

describe('real PostgreSQL (verified disposable database)', { skip: !PG_OK && 'no verified disposable PostgreSQL configured' }, () => {
  const prismaLib = require('../netlify/lib/prisma');
  const realDeps = () => ({
    prisma: prismaLib.getPrisma(),
    createIsolatedClient: () => prismaLib.createIsolatedPrismaClient(),
    createLock: (opts) => CE.createPostgresLock(opts),
    lockPrefix: CE.LOCK_PREFIX,
    mechanism: () => prismaLib.connectionMechanism(),
  });

  it('no diagnostic key hash equals any booking-day key hash (every date 2000-01-01..2199-12-31)', async () => {
    const prisma = prismaLib.getPrisma();
    const rows = await prisma.$queryRawUnsafe(
      `WITH days AS (
         SELECT hashtextextended($1 || to_char(d, 'YYYY-MM-DD'), 0) AS h
           FROM generate_series('2000-01-01'::date, '2199-12-31'::date, interval '1 day') d),
       diag AS (SELECT hashtextextended($1 || k, 0) AS h FROM unnest($2::text[]) k)
       SELECT (SELECT count(*) FROM days)::int AS days,
              (SELECT count(*) FROM diag)::int AS diag,
              (SELECT count(*) FROM days JOIN diag USING (h))::int AS collisions`,
      CE.LOCK_PREFIX,
      Diag.ALL_KEYS,
    );
    assert.equal(rows[0].days, 73049);
    assert.equal(rows[0].diag, 9);
    assert.equal(rows[0].collisions, 0);
  });

  it('basic: connectivity, transaction, acquisition, commit, release, rollback-after-failure, reacquisition, no residue', async () => {
    const out = await Diag.runBasic(realDeps());
    assert.equal(out.result, 'pass', JSON.stringify(out.scenarios));
    assert.deepEqual(out.scenarios.map((s) => s.name), [
      'connectivity', 'connection_mechanism', 'transaction_initialization', 'lock_acquisition', 'transaction_commit',
      'lock_release_after_commit', 'rollback_releases_lock_after_failure', 'reacquisition_after_commit_and_rollback', 'no_residual_locks',
    ]);
    assert.equal(out.scenarios.find((s) => s.name === 'connection_mechanism').detail.mechanism, 'direct_postgres');
    for (const k of ['dbConnectMs', 'txInitMs', 'lockAcquireMs', 'totalMs']) assert.equal(typeof out.timings[k], 'number', k);
  });

  it('contention: independent clients serialize; no orphaned waiter; no residue', async () => {
    const out = await Diag.runContention(realDeps());
    const by = Object.fromEntries(out.scenarios.map((s) => [s.name, s]));
    assert.equal(by.serialization_between_independent_clients.status, 'pass', JSON.stringify(out.scenarios));
    assert.ok(by.serialization_between_independent_clients.detail.waitMs >= Diag.LIMITS.holdMs - 400);
    assert.equal(by.no_orphaned_waiter_after_timeout.status, 'pass');
    assert.equal(by.no_residual_locks.status, 'pass');
    assert.ok(out.timings.totalMs < Diag.LIMITS.budgetMs, String(out.timings.totalMs));
  });

  it('bounded wait: the engine lock ends the wait in PostgreSQL (55P03) before the holder releases; reacquisition works; no leak; whole op passes', async () => {
    // Before the fix (production 2026-11-30): a 1 s Prisma timeout waited
    // 2.5 s, until the holder released. Now the engine's transaction-local
    // lock_timeout bounds it inside PostgreSQL.
    const out = await Diag.runContention(realDeps());
    const by = Object.fromEntries(out.scenarios.map((s) => [s.name, s]));
    const to = by.bounded_lock_timeout;
    assert.equal(to.status, 'pass', JSON.stringify(out.scenarios));
    assert.equal(to.detail.source, 'postgres_lock_timeout');
    assert.equal(to.detail.sqlState, '55P03');
    assert.equal(to.detail.endedBeforeHolderReleased, true);
    assert.equal(to.detail.workRan, false);
    assert.ok(to.detail.elapsedMs <= Diag.LIMITS.waiterTimeoutMs + Diag.LIMITS.boundedSlackMs, String(to.detail.elapsedMs));
    assert.equal(by.reacquisition_after_timeout.status, 'pass');
    assert.equal(by.lock_timeout_not_leaked.status, 'pass', JSON.stringify(by.lock_timeout_not_leaked));
    assert.equal(out.result, 'pass', JSON.stringify(out.scenarios));
    assert.ok(out.timings.totalMs < Diag.LIMITS.budgetMs, String(out.timings.totalMs));
  });

  it('cumulative: one budget across dates; the lock already taken is released after the later timeout', async () => {
    const out = await Diag.runCumulative(realDeps());
    const by = Object.fromEntries(out.scenarios.map((s) => [s.name, s]));
    assert.equal(out.result, 'pass', JSON.stringify(out.scenarios));
    const c = by.cumulative_budget_across_dates.detail;
    assert.equal(c.acquired, 1);
    assert.equal(c.firstLockReleasedAfterFailure, true);
    assert.ok(c.elapsedMs < c.perKeyBudgetWouldFailNearMs, JSON.stringify(c));
    assert.ok(out.timings.totalMs < Diag.LIMITS.budgetMs);
  });

  it('two concurrent hold invocations serialize (same process → instance claim stays inconclusive)', async () => {
    const [a, b] = await Promise.all([Diag.runHold(realDeps()), new Promise((r) => setTimeout(r, 100)).then(() => Diag.runHold(realDeps()))]);
    const e = Diag.evaluateCrossInvocation(a, b);
    assert.equal(e.crossInvocation, 'pass', JSON.stringify(e));
    assert.equal(e.crossInstance, 'inconclusive');
    assert.ok(e.secondWaitMs >= Diag.LIMITS.crossHoldMs - 400);
  });

  it('database unavailable → connectivity fails fast inside the budget (no hang)', async () => {
    const { PrismaClient } = require('@prisma/client');
    const { PrismaPg } = require('@prisma/adapter-pg');
    const dead = new PrismaClient({ adapter: new PrismaPg({ connectionString: 'postgresql://cardetail1_ci@127.0.0.1:1/cardetail1_ci', connectionTimeoutMillis: 1500 }) });
    try {
      const t = Date.now();
      const out = await Diag.runBasic({ ...realDeps(), prisma: dead, createIsolatedClient: () => dead });
      assert.equal(out.result, 'fail');
      assert.equal(out.scenarios[0].status, 'fail');
      assert.ok(Date.now() - t < Diag.LIMITS.budgetMs + 3000);
    } finally {
      await dead.$disconnect().catch(() => null);
    }
  });

  it('global limit: three simultaneous operations → exactly two run, one refused at once; slots free afterwards', async () => {
    const deps = realDeps();
    const started = Date.now();
    const rs = await Promise.all([1, 2, 3].map(() => Diag.withGlobalSlot(deps, async () => { await new Promise((r) => setTimeout(r, 600)); return 'ran'; })));
    assert.equal(rs.filter((r) => r.ok).length, 2, JSON.stringify(rs));
    const refused = rs.find((r) => !r.ok);
    assert.equal(refused.error, 'diagnostic_capacity_reached');
    assert.ok(Date.now() - started < 3000, 'the refused request never waits');
    const again = await Diag.withGlobalSlot(deps, async () => 'ran');
    assert.equal(again.ok, true);
  });

  it('two SEPARATE OS processes run hold concurrently: real lock contention, distinct instance ids, not blocked by the limiter', async () => {
    setEnv({ ADMIN_DASH_PASSWORD: 'Test-Admin-99', ADMIN_SESSION_SECRET: 's'.repeat(40) });
    const { createAdminSession } = require('../netlify/lib/admin-security');
    const session = await createAdminSession('admin');
    const path = require('path');
    const { spawn } = require('child_process');
    const run = () => new Promise((resolve) => {
      const child = spawn(process.execPath, ['--require', path.join(__dirname, 'support', 'test-isolation.cjs'), path.join(__dirname, 'helpers', 'lock-diagnostic-child.js')], {
        env: { ...process.env, LOCK_DIAG_TEST_TOKEN: session.token, LOCK_DIAG_TEST_OP: 'hold', NODE_TEST_CONTEXT: '' },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let out = '';
      child.stdout.on('data', (d) => { out += d; });
      child.on('close', () => {
        const line = out.split(/\r?\n/).reverse().find((l) => l.startsWith('{"statusCode"'));
        try { resolve(JSON.parse(line)); } catch { resolve({ statusCode: 0, raw: out.slice(0, 200) }); }
      });
    });
    const [a, b] = await Promise.all([run(), run()]);
    assert.equal(a.statusCode, 200, JSON.stringify(a));
    assert.equal(b.statusCode, 200, JSON.stringify(b));
    assert.notEqual(a.body.instance.instanceId, b.body.instance.instanceId);
    assert.notEqual(a.body.globalSlot, b.body.globalSlot, 'each process holds its own global slot');
    const e = Diag.evaluateCrossInvocation(a.body, b.body);
    assert.equal(e.crossInvocation, 'pass', JSON.stringify(e));
    assert.equal(e.crossInstance, 'pass', JSON.stringify(e));
    assert.ok(e.secondWaitMs >= Diag.LIMITS.crossHoldMs - 400, JSON.stringify(e));
  });

  it('end to end through the handler with a real admin session', async () => {
    setEnv({ ADMIN_DASH_PASSWORD: 'Test-Admin-99', ADMIN_SESSION_SECRET: 's'.repeat(40) });
    const { createAdminSession } = require('../netlify/lib/admin-security');
    const session = await createAdminSession('admin');
    const r = await post({ operation: 'basic', acknowledge: ACK }, { headers: { 'x-admin-key': session.token } });
    const body = parse(r);
    assert.equal(r.statusCode, 200, r.body);
    assert.equal(body.result, 'pass', r.body);
    assert.equal(typeof body.instance.instanceId, 'string');
    assert.equal(typeof body.timings.handlerTotalMs, 'number');
  });
});
