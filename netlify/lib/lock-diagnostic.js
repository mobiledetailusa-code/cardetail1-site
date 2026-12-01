'use strict';

/**
 * TEMPORARY production PostgreSQL lock diagnostic (remove after use).
 *
 * Proves, through the exact client and lock implementation the capacity
 * engine uses (prisma.tryGetPrisma + capacity-engine.createPostgresLock), that
 * transaction-scoped advisory locks acquire, serialize, time out and release
 * on the production connection. It never touches an application table, never
 * accepts SQL or lock identifiers from the caller and never returns
 * connection details.
 *
 * Lock isolation: every key goes through createPostgresLock, which prefixes
 * LOCK_PREFIX ('cd1-capacity-day:'). Real booking-day keys are ISO dates
 * (YYYY-MM-DD). Diagnostic keys are fixed strings that start with '~', so the
 * locked text can never equal a real one; hashtextextended collisions are
 * checked by a test over every date 2000-01-01..2199-12-31.
 */

const crypto = require('crypto');

const KEY_NAMESPACE = '~lock-diagnostic~';
const SYNTHETIC_KEYS = Object.freeze({
  basicA: `${KEY_NAMESPACE}basic-a`,
  basicB: `${KEY_NAMESPACE}basic-b`,
  contentionC: `${KEY_NAMESPACE}contention-c`,
  timeoutD: `${KEY_NAMESPACE}timeout-d`,
  crossX: `${KEY_NAMESPACE}cross-invocation-x`,
  cumulativeE1: `${KEY_NAMESPACE}cumulative-e1`,
  cumulativeE2: `${KEY_NAMESPACE}cumulative-e2`,
});
/** Global concurrency slots: at most SLOT_KEYS.length diagnostic operations run at once, across all instances. */
const SLOT_KEYS = Object.freeze([`${KEY_NAMESPACE}slot-1`, `${KEY_NAMESPACE}slot-2`]);
const OP_KEYS = Object.freeze(Object.values(SYNTHETIC_KEYS));
const ALL_KEYS = Object.freeze([...OP_KEYS, ...SLOT_KEYS]);
const OPERATIONS = Object.freeze(['basic', 'contention', 'cumulative', 'hold']);

/*
 * Holding durations stay at or below the original maximum (2.5 s). The
 * engine's real acquisition budget is 4 s; the diagnostic exercises the SAME
 * code path (createPostgresLock) with a 1 s budget (`waiterBudgetMs`) so a
 * holder of at most 2.5 s clearly exceeds it. No holding time was raised.
 */
const LIMITS = Object.freeze({
  budgetMs: 7000, // whole operation; stays below the default synchronous function timeout
  holdMs: 1200,
  timeoutHoldMs: 2500,
  waiterTimeoutMs: 1000, // acquisition budget given to the waiter in timeout scenarios
  boundedSlackMs: 700, // network + statement overhead allowed above the budget
  cumulativeFirstHoldMs: 600,
  cumulativeSecondHoldMs: 1800,
  crossHoldMs: 2000,
  probeRetryMs: 600,
  maxWindowMs: 2 * 60 * 60 * 1000, // the gate can never be open longer than 2 h
});

/** Which layer ended a lock wait: PostgreSQL lock_timeout, the Prisma transaction timeout, or something else. */
function classifyLockFailure(err) {
  if (!err) return { source: 'none' };
  if (err.code === 'capacity_lock_busy') {
    const w = err.lockWait || {};
    return { source: w.reason === 'lock_timeout' ? 'postgres_lock_timeout' : 'acquisition_budget_exhausted', sqlState: w.sqlState || null, acquired: w.acquired, keys: w.keys, lockElapsedMs: w.elapsedMs, budgetMs: w.budgetMs };
  }
  const code = String((err && (err.code || err.errorCode)) || '');
  if (code === 'P2028') return { source: 'prisma_transaction_timeout', code };
  return { source: 'other', code: code.slice(0, 40) };
}

const INSTANCE_ID = crypto.randomUUID();
const MODULE_LOADED_AT = Date.now();
let servedRequests = 0;

function isSyntheticKey(key) {
  const k = String(key || '');
  return k.startsWith(KEY_NAMESPACE) && !/^\d{4}-\d{2}-\d{2}$/.test(k) && ALL_KEYS.includes(k);
}

/** Gate: CD1_LOCK_DIAGNOSTIC_UNTIL=<ISO time>, at most 2 h ahead, expires by itself. */
function diagnosticGate(env = process.env, nowMs = Date.now()) {
  const raw = String((env && env.CD1_LOCK_DIAGNOSTIC_UNTIL) || '').trim();
  if (!raw) return { open: false, reason: 'unset' };
  const until = Date.parse(raw);
  if (!Number.isFinite(until)) return { open: false, reason: 'invalid' };
  if (nowMs >= until) return { open: false, reason: 'expired' };
  if (until - nowMs > LIMITS.maxWindowMs) return { open: false, reason: 'window_too_long' };
  return { open: true, untilMs: until };
}

/** Error text without URLs, keys, hosts or credentials. */
function redact(err) {
  const code = err && (err.code || err.errorCode) ? String(err.code || err.errorCode).slice(0, 40) : '';
  let msg = String((err && err.message) || err || '').split('\n')[0];
  const url = String(process.env.DATABASE_URL || '');
  if (url) msg = msg.split(url).join('<redacted>');
  msg = msg
    .replace(/[a-z][a-z0-9+.-]*:\/\/\S+/gi, '<url>')
    .replace(/(api_key|apikey|password|pwd|token|secret)=\S+/gi, '$1=<redacted>')
    .replace(/\b[\w.-]+\.(prisma\.io|prisma-data\.net|neon\.tech|supabase\.co|amazonaws\.com)\b/gi, '<host>')
    .replace(/\b\d{1,3}(\.\d{1,3}){3}(:\d+)?\b/g, '<ip>');
  return { code, message: msg.slice(0, 140) };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function lockText(prefix, key) {
  return `${prefix}${key}`;
}

async function tryProbe(client, prefix, key) {
  const rows = await client.$queryRawUnsafe(
    'SELECT pg_try_advisory_xact_lock(hashtextextended($1, 0)) AS got',
    lockText(prefix, key),
  );
  return !!(rows && rows[0] && rows[0].got === true);
}

/** true = released; retries briefly so a just-committed holder is not misread. */
async function probeReleased(client, prefix, key, retryMs = LIMITS.probeRetryMs) {
  const end = Date.now() + retryMs;
  for (;;) {
    if (await tryProbe(client, prefix, key)) return true;
    if (Date.now() >= end) return false;
    await sleep(100);
  }
}

async function residualLocks(client, prefix) {
  let n = 0;
  for (const key of OP_KEYS) {
    const rows = await client.$queryRawUnsafe(
      `SELECT count(*)::int AS n FROM pg_locks l
         CROSS JOIN (SELECT hashtextextended($1, 0) AS h) k
        WHERE l.locktype = 'advisory' AND l.objsubid = 1
          AND l.classid = ((k.h >> 32) & 4294967295)::oid
          AND l.objid = (k.h & 4294967295)::oid`,
      lockText(prefix, key),
    );
    n += Number(rows && rows[0] && rows[0].n) || 0;
  }
  return n;
}

function makeRun(budgetMs, gateOpen = () => true) {
  const started = Date.now();
  const scenarios = [];
  return {
    started,
    scenarios,
    left: () => budgetMs - (Date.now() - started),
    async step(name, fn) {
      if (budgetMs - (Date.now() - started) < 300) {
        scenarios.push({ name, status: 'inconclusive', reason: 'time_budget_exhausted' });
        return null;
      }
      // The activation window can close during a request: stop starting new scenarios.
      if (!gateOpen()) {
        scenarios.push({ name, status: 'inconclusive', reason: 'activation_window_closed' });
        return null;
      }
      const t0 = Date.now();
      try {
        const out = (await fn()) || {};
        scenarios.push({ name, status: out.status || 'pass', ms: Date.now() - t0, ...(out.detail ? { detail: out.detail } : {}) });
        return out;
      } catch (err) {
        scenarios.push({ name, status: 'fail', ms: Date.now() - t0, error: redact(err) });
        return null;
      }
    },
  };
}

class DiagnosticFailure extends Error {
  constructor() { super('simulated_operation_failure'); this.code = 'simulated_operation_failure'; }
}

function overall(scenarios) {
  if (scenarios.some((s) => s.status === 'fail')) return 'fail';
  if (scenarios.some((s) => s.status === 'inconclusive')) return 'inconclusive';
  return 'pass';
}

/**
 * deps: { prisma, createIsolatedClient, createLock, lockPrefix, mechanism }
 * — production wiring uses prisma.tryGetPrisma / createIsolatedPrismaClient /
 *   capacity-engine.createPostgresLock / LOCK_PREFIX / connectionMechanism.
 */
async function runBasic(deps) {
  const run = makeRun(LIMITS.budgetMs, deps.gateOpen);
  const { prisma, lockPrefix: P } = deps;
  const lock = deps.createLock({ prisma });
  let probe = null;
  const timings = {};
  try {
    await run.step('connectivity', async () => {
      const t = Date.now();
      await prisma.$queryRawUnsafe('SELECT 1 AS ok');
      timings.dbConnectMs = Date.now() - t;
    });
    await run.step('connection_mechanism', async () => {
      const m = deps.mechanism();
      return { status: m === 'prisma_accelerate' || m === 'direct_postgres' ? 'pass' : 'fail', detail: { mechanism: m } };
    });
    await run.step('transaction_initialization', async () => {
      const t = Date.now();
      await prisma.$transaction(async (tx) => tx.$queryRawUnsafe('SELECT 1 AS ok'), { maxWait: 5000, timeout: 14000 });
      timings.txInitMs = Date.now() - t;
    });
    probe = deps.createIsolatedClient();
    let committed = null;
    await run.step('lock_acquisition', async () => {
      const t = Date.now();
      committed = await lock.withLock([SYNTHETIC_KEYS.basicA], async () => {
        timings.lockAcquireMs = Date.now() - t;
        const heldElsewhere = !(await tryProbe(probe, P, SYNTHETIC_KEYS.basicA));
        return { heldElsewhere, marker: 'committed' };
      });
      return { status: committed && committed.heldElsewhere ? 'pass' : 'fail', detail: { visibleToOtherClient: !!(committed && committed.heldElsewhere) } };
    });
    await run.step('transaction_commit', async () => ({ status: committed && committed.marker === 'committed' ? 'pass' : 'fail' }));
    await run.step('lock_release_after_commit', async () => ({ status: (await probeReleased(probe, P, SYNTHETIC_KEYS.basicA)) ? 'pass' : 'fail' }));
    await run.step('rollback_releases_lock_after_failure', async () => {
      let heldInside = false;
      let rolledBack = false;
      try {
        await lock.withLock([SYNTHETIC_KEYS.basicB], async () => {
          heldInside = !(await tryProbe(probe, P, SYNTHETIC_KEYS.basicB));
          throw new DiagnosticFailure();
        });
      } catch (err) {
        rolledBack = err instanceof DiagnosticFailure || (err && err.code === 'simulated_operation_failure');
      }
      const released = await probeReleased(probe, P, SYNTHETIC_KEYS.basicB);
      return { status: heldInside && rolledBack && released ? 'pass' : 'fail', detail: { heldInside, rolledBack, released } };
    });
    await run.step('reacquisition_after_commit_and_rollback', async () => {
      const ok = await lock.withLock([SYNTHETIC_KEYS.basicA, SYNTHETIC_KEYS.basicB], async () => true);
      return { status: ok === true ? 'pass' : 'fail' };
    });
    await run.step('no_residual_locks', async () => {
      try {
        const n = await residualLocks(probe, P);
        return { status: n === 0 ? 'pass' : 'fail', detail: { residual: n } };
      } catch (err) {
        return { status: 'inconclusive', detail: { reason: 'pg_locks_unreadable', error: redact(err) } };
      }
    });
  } finally {
    if (probe) await probe.$disconnect().catch(() => null);
  }
  timings.totalMs = Date.now() - run.started;
  return { op: 'basic', result: overall(run.scenarios), scenarios: run.scenarios, timings };
}

async function runContention(deps) {
  const run = makeRun(LIMITS.budgetMs, deps.gateOpen);
  const { prisma, lockPrefix: P } = deps;
  const other = deps.createIsolatedClient();
  const timings = {};
  try {
    await run.step('serialization_between_independent_clients', async () => {
      const lockA = deps.createLock({ prisma });
      const lockB = deps.createLock({ prisma: other });
      const ev = {};
      const holder = lockA.withLock([SYNTHETIC_KEYS.contentionC], async () => {
        ev.holderAcquired = Date.now();
        await sleep(LIMITS.holdMs);
        ev.holderReleasing = Date.now();
      });
      await sleep(150);
      ev.waiterRequested = Date.now();
      const waiter = lockB.withLock([SYNTHETIC_KEYS.contentionC], async () => { ev.waiterAcquired = Date.now(); });
      await Promise.all([holder, waiter]);
      const waitMs = ev.waiterAcquired - ev.waiterRequested;
      timings.contentionWaitMs = waitMs;
      const serialized = ev.waiterAcquired >= ev.holderReleasing - 25;
      return { status: serialized && waitMs >= LIMITS.holdMs - 400 ? 'pass' : 'fail', detail: { waitMs, serialized } };
    });
    let baselineTimeout = null;
    await run.step('bounded_lock_timeout', async () => {
      baselineTimeout = await readLockTimeout(other);
      const lockA = deps.createLock({ prisma });
      // The engine's bounded acquisition with a 1 s budget; the Prisma
      // transaction timeout stays at the engine default, so only PostgreSQL
      // can end this wait early.
      const lockB = deps.createLock({ prisma: other, acquireBudgetMs: LIMITS.waiterTimeoutMs });
      let holderDone = null;
      const holder = lockA.withLock([SYNTHETIC_KEYS.timeoutD], async () => {
        await sleep(LIMITS.timeoutHoldMs);
        holderDone = Date.now();
      });
      await sleep(150);
      const t = Date.now();
      let failure = null;
      let workRan = false;
      try {
        await lockB.withLock([SYNTHETIC_KEYS.timeoutD], async () => { workRan = true; });
      } catch (err) {
        failure = err;
      }
      const elapsed = Date.now() - t;
      const holderStillHolding = !holderDone;
      await holder;
      timings.timeoutObservedMs = elapsed;
      const cls = classifyLockFailure(failure);
      const bounded = !!failure && elapsed <= LIMITS.waiterTimeoutMs + LIMITS.boundedSlackMs && holderStillHolding;
      const ok = bounded && cls.source === 'postgres_lock_timeout' && !workRan;
      return {
        status: ok ? 'pass' : 'fail',
        detail: {
          timedOut: !!failure,
          elapsedMs: elapsed,
          configuredBudgetMs: LIMITS.waiterTimeoutMs,
          holderHoldMs: LIMITS.timeoutHoldMs,
          endedBeforeHolderReleased: holderStillHolding,
          ...cls,
          workRan,
          ...(ok ? {} : { reason: !failure ? 'no_timeout' : (!holderStillHolding ? 'timeout_not_enforced_while_blocked' : (cls.source !== 'postgres_lock_timeout' ? 'not_a_postgres_lock_timeout' : 'timeout_late')) }),
        },
      };
    });
    await run.step('reacquisition_after_timeout', async () => {
      const lockB = deps.createLock({ prisma: other, acquireBudgetMs: LIMITS.waiterTimeoutMs });
      const t = Date.now();
      let got = false;
      await lockB.withLock([SYNTHETIC_KEYS.timeoutD], async () => { got = true; });
      timings.reacquireMs = Date.now() - t;
      return { status: got ? 'pass' : 'fail', detail: { reacquired: got, ms: timings.reacquireMs } };
    });
    await run.step('lock_timeout_not_leaked', async () => {
      // Several fresh transactions on the same client (pooled connections are reused).
      const seen = [];
      for (let i = 0; i < 3; i += 1) seen.push(await readLockTimeout(other));
      const leaked = seen.some((v) => v !== baselineTimeout);
      return { status: baselineTimeout !== null && !leaked ? 'pass' : 'fail', detail: { baseline: baselineTimeout, after: seen } };
    });
    await run.step('no_orphaned_waiter_after_timeout', async () => {
      const released = await probeReleased(other, P, SYNTHETIC_KEYS.timeoutD);
      return { status: released ? 'pass' : 'fail', detail: { lockFreeAfterHolder: released } };
    });
    await run.step('no_residual_locks', async () => {
      try {
        const n = await residualLocks(other, P);
        return { status: n === 0 ? 'pass' : 'fail', detail: { residual: n } };
      } catch (err) {
        return { status: 'inconclusive', detail: { reason: 'pg_locks_unreadable', error: redact(err) } };
      }
    });
  } finally {
    await other.$disconnect().catch(() => null);
  }
  timings.totalMs = Date.now() - run.started;
  return { op: 'contention', result: overall(run.scenarios), scenarios: run.scenarios, timings };
}

/** lock_timeout as a NEW transaction sees it (validated shape; never caller input). */
async function readLockTimeout(client) {
  const rows = await client.$transaction((tx) => tx.$queryRawUnsafe("SELECT current_setting('lock_timeout') AS v"));
  const v = String((rows && rows[0] && rows[0].v) || '');
  return /^[0-9]+(ms|s|min)?$/.test(v) ? v : 'unreadable';
}

/**
 * Cumulative budget across dates: the waiter needs e1 then e2 (sorted order).
 * e1 is held ~0.6 s, e2 ~1.8 s. With ONE 1 s budget the waiter must fail at
 * about 1 s in total; a fresh budget per key would fail only at ~1.6 s.
 * e1, acquired by the waiter before e2 timed out, must be free right after.
 */
async function runCumulative(deps) {
  const run = makeRun(LIMITS.budgetMs, deps.gateOpen);
  const { prisma, lockPrefix: P } = deps;
  const other = deps.createIsolatedClient();
  const third = deps.createIsolatedClient();
  const timings = {};
  try {
    await run.step('cumulative_budget_across_dates', async () => {
      const h1 = deps.createLock({ prisma });
      const h2 = deps.createLock({ prisma: third });
      const waiter = deps.createLock({ prisma: other, acquireBudgetMs: LIMITS.waiterTimeoutMs });
      const holds = [
        h1.withLock([SYNTHETIC_KEYS.cumulativeE1], () => sleep(LIMITS.cumulativeFirstHoldMs)),
        h2.withLock([SYNTHETIC_KEYS.cumulativeE2], () => sleep(LIMITS.cumulativeSecondHoldMs)),
      ];
      await sleep(150);
      const t = Date.now();
      let failure = null;
      let workRan = false;
      try {
        await waiter.withLock([SYNTHETIC_KEYS.cumulativeE2, SYNTHETIC_KEYS.cumulativeE1], async () => { workRan = true; });
      } catch (err) {
        failure = err;
      }
      const elapsed = Date.now() - t;
      timings.cumulativeObservedMs = elapsed;
      // Right after the failure, while e2's holder still holds: e1 must be free.
      const e1Free = await probeReleased(other, P, SYNTHETIC_KEYS.cumulativeE1, 0).catch(() => false);
      await Promise.all(holds);
      const cls = classifyLockFailure(failure);
      const perKeyBudgetWouldBe = LIMITS.cumulativeFirstHoldMs - 150 + LIMITS.waiterTimeoutMs;
      const cumulative = !!failure && elapsed <= LIMITS.waiterTimeoutMs + LIMITS.boundedSlackMs;
      const ok = cumulative && !workRan && (cls.source === 'postgres_lock_timeout' || cls.source === 'acquisition_budget_exhausted') && cls.acquired === 1;
      return {
        status: ok ? 'pass' : 'fail',
        detail: { elapsedMs: elapsed, configuredBudgetMs: LIMITS.waiterTimeoutMs, perKeyBudgetWouldFailNearMs: perKeyBudgetWouldBe, ...cls, workRan, firstLockReleasedAfterFailure: e1Free },
      };
    });
    await run.step('previously_acquired_lock_released', async () => {
      const free = await probeReleased(other, P, SYNTHETIC_KEYS.cumulativeE1);
      return { status: free ? 'pass' : 'fail', detail: { released: free } };
    });
    await run.step('no_residual_locks', async () => {
      try {
        const n = await residualLocks(other, P);
        return { status: n === 0 ? 'pass' : 'fail', detail: { residual: n } };
      } catch (err) {
        return { status: 'inconclusive', detail: { reason: 'pg_locks_unreadable', error: redact(err) } };
      }
    });
  } finally {
    await other.$disconnect().catch(() => null);
    await third.$disconnect().catch(() => null);
  }
  timings.totalMs = Date.now() - run.started;
  return { op: 'cumulative', result: overall(run.scenarios), scenarios: run.scenarios, timings };
}

/** One participant of the cross-invocation test (two concurrent POSTs). */
async function runHold(deps) {
  if (deps.gateOpen && !deps.gateOpen()) return { op: 'hold', result: 'inconclusive', reason: 'activation_window_closed' };
  const lock = deps.createLock({ prisma: deps.prisma });
  const requestedAt = Date.now();
  const ev = {};
  await lock.withLock([SYNTHETIC_KEYS.crossX], async () => {
    ev.acquiredAt = Date.now();
    await sleep(LIMITS.crossHoldMs);
    ev.releasingAt = Date.now();
  });
  return {
    op: 'hold',
    result: 'pass',
    participant: { instanceId: INSTANCE_ID, requestedAt, acquiredAt: ev.acquiredAt, releasingAt: ev.releasingAt, waitMs: ev.acquiredAt - requestedAt },
  };
}

/**
 * Evaluate two `hold` responses. Cross-invocation serialization is proven when
 * the requests overlapped in time and the lock intervals did not. Cross-INSTANCE
 * serialization is claimed only when the two instance ids differ.
 */
function evaluateCrossInvocation(a, b) {
  const p = [a, b].map((r) => r && r.participant).filter(Boolean);
  if (p.length !== 2) return { crossInvocation: 'inconclusive', crossInstance: 'inconclusive', reason: 'missing_participant' };
  const [first, second] = p.sort((x, y) => x.acquiredAt - y.acquiredAt);
  const contended = second.requestedAt < first.releasingAt;
  const serialized = second.acquiredAt >= first.releasingAt - 25;
  const distinct = first.instanceId !== second.instanceId;
  if (!contended) return { crossInvocation: 'inconclusive', crossInstance: 'inconclusive', reason: 'requests_did_not_overlap' };
  if (!serialized) return { crossInvocation: 'fail', crossInstance: distinct ? 'fail' : 'inconclusive', reason: 'lock_intervals_overlapped' };
  return {
    crossInvocation: 'pass',
    crossInstance: distinct ? 'pass' : 'inconclusive',
    reason: distinct ? 'separate_instances_serialized' : 'same_instance_reported',
    secondWaitMs: second.waitMs,
  };
}

/**
 * GLOBAL limit (all instances): the operation runs inside a short transaction
 * that holds one of two synthetic slot locks, taken with the NON-blocking
 * pg_try_advisory_xact_lock. No free slot -> refused at once (never waits).
 * The slot is released by commit/rollback, or server-side when the
 * transaction's connection ends. Two slots = exactly what the two-participant
 * cross-invocation test needs.
 */
async function withGlobalSlot(deps, work) {
  const prefix = deps.lockPrefix;
  return deps.prisma.$transaction(async (tx) => {
    for (const key of SLOT_KEYS) {
      const rows = await tx.$queryRawUnsafe('SELECT pg_try_advisory_xact_lock(hashtextextended($1, 0)) AS got', lockText(prefix, key));
      if (rows && rows[0] && rows[0].got === true) return { ok: true, slot: key.slice(KEY_NAMESPACE.length), value: await work() };
    }
    return { ok: false, error: 'diagnostic_capacity_reached' };
  }, { maxWait: 5000, timeout: 12000 });
}

/** Per-instance limits: one request at a time, at most 6 per minute. */
const recent = [];
let inFlight = false;
function admit(nowMs = Date.now()) {
  while (recent.length && nowMs - recent[0] > 60000) recent.shift();
  if (inFlight) return { ok: false, error: 'diagnostic_busy' };
  if (recent.length >= 6) return { ok: false, error: 'rate_limited' };
  recent.push(nowMs);
  inFlight = true;
  return { ok: true };
}
function release() { inFlight = false; }
function _resetLimitsForTests() { recent.length = 0; inFlight = false; servedRequests = 0; }

function instanceInfo(handlerStartMs) {
  servedRequests += 1;
  return {
    instanceId: INSTANCE_ID,
    coldStart: servedRequests === 1,
    functionInitMs: servedRequests === 1 ? handlerStartMs - MODULE_LOADED_AT : 0,
  };
}

module.exports = {
  KEY_NAMESPACE,
  SYNTHETIC_KEYS,
  SLOT_KEYS,
  OP_KEYS,
  ALL_KEYS,
  OPERATIONS,
  LIMITS,
  isSyntheticKey,
  diagnosticGate,
  redact,
  runBasic,
  runContention,
  runCumulative,
  runHold,
  classifyLockFailure,
  evaluateCrossInvocation,
  withGlobalSlot,
  admit,
  release,
  instanceInfo,
  _resetLimitsForTests,
};
