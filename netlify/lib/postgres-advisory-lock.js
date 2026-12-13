'use strict';

/** Shared bounded PostgreSQL advisory lock used by capacity and slot repair. */
const LOCK_PREFIX = 'cd1-capacity-day:';
const LOCK_ACQUIRE_BUDGET_MS = 4000;
const LOCK_TIMEOUT_MIN_MS = 1;
const LOCK_BUSY = 'capacity_lock_busy';
const monotonicMs = () => Number(process.hrtime.bigint()) / 1e6;

/** PostgreSQL lock_timeout (SQLSTATE 55P03) through Prisma/adapter error shapes. */
function isLockTimeoutError(err) {
  const seen = new Set();
  const visit = (e, depth) => {
    if (!e || typeof e !== 'object' || depth > 5 || seen.has(e)) return false;
    seen.add(e);
    for (const c of [e.code, e.sqlState, e.originalCode, e.meta && e.meta.code, e.meta && e.meta.sqlState]) {
      if (String(c || '').toUpperCase() === '55P03') return true;
    }
    const msg = String(e.message || '');
    if (/\b55P03\b/.test(msg) || /canceling statement due to lock timeout/i.test(msg)) return true;
    const adapter = e.meta && e.meta.driverAdapterError;
    return visit(e.cause, depth + 1) || visit(adapter, depth + 1) || visit(adapter && adapter.cause, depth + 1);
  };
  return visit(err, 0);
}

function lockBusyError(detail) {
  const err = new Error(LOCK_BUSY);
  err.code = LOCK_BUSY;
  err.retryable = true;
  err.lockWait = detail;
  return err;
}

/**
 * Cross-instance lock. PostgreSQL bounds one cumulative acquisition budget
 * for the sorted key set; work starts only after all keys are held.
 */
function createPostgresLock({ prisma = null, timeoutMs = 14000, maxWaitMs = 5000, acquireBudgetMs = LOCK_ACQUIRE_BUDGET_MS, clock = monotonicMs, onAcquired = null } = {}) {
  const budget = Math.max(LOCK_TIMEOUT_MIN_MS, Math.floor(Number(acquireBudgetMs) || LOCK_ACQUIRE_BUDGET_MS));
  return {
    kind: 'postgres',
    acquireBudgetMs: budget,
    async withLock(keys, work) {
      const client = prisma || require('./prisma').tryGetPrisma();
      if (!client) {
        const err = new Error('capacity_lock_unavailable');
        err.code = 'capacity_lock_unavailable';
        throw err;
      }
      const sorted = [...new Set(keys)].sort();
      return client.$transaction(async (tx) => {
        const started = clock();
        const detail = (reason, acquired) => ({ reason, acquired, keys: sorted.length, elapsedMs: Math.round(clock() - started), budgetMs: budget });
        let acquired = 0;
        let previous = null;
        for (const key of sorted) {
          const remaining = Math.floor(budget - (clock() - started));
          if (remaining < LOCK_TIMEOUT_MIN_MS) throw lockBusyError(detail('budget_exhausted', acquired));
          try {
            if (previous === null) {
              const rows = await tx.$queryRawUnsafe(
                "WITH prev AS MATERIALIZED (SELECT current_setting('lock_timeout') AS v) SELECT prev.v AS previous, set_config('lock_timeout', $1, true) AS applied FROM prev",
                `${remaining}ms`,
              );
              previous = String((rows && rows[0] && rows[0].previous) || '0');
            } else {
              await tx.$queryRawUnsafe("SELECT set_config('lock_timeout', $1, true) AS lock_timeout", `${remaining}ms`);
            }
            await tx.$queryRawUnsafe('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))::text AS lock_acquired', `${LOCK_PREFIX}${key}`);
          } catch (err) {
            if (isLockTimeoutError(err)) {
              const busy = lockBusyError({ ...detail('lock_timeout', acquired), sqlState: '55P03' });
              busy.cause = err;
              throw busy;
            }
            throw err;
          }
          acquired += 1;
        }
        if (previous !== null) await tx.$queryRawUnsafe("SELECT set_config('lock_timeout', $1, true) AS lock_timeout", previous);
        if (typeof onAcquired === 'function') onAcquired(detail('acquired', acquired));
        return work();
      }, { maxWait: maxWaitMs, timeout: timeoutMs });
    },
  };
}

module.exports = {
  createPostgresLock,
  isLockTimeoutError,
  LOCK_ACQUIRE_BUDGET_MS,
  LOCK_BUSY,
  LOCK_PREFIX,
};
