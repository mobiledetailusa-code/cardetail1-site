'use strict';

/**
 * External supervision for Netlify scheduled functions (F10).
 *
 * Pings Healthchecks.io by slug: `/start` when a scheduled run begins, the
 * success ping only after the job returned a verified non-error result, and
 * `/fail` on an error result or exception. Missed, overdue and interrupted
 * runs (a start with no completion) are detected by Healthchecks itself.
 *
 * Inactive unless CD1_HC_PING_KEY is set (production context only). Manual
 * HTTP invocations (no scheduled `next_run` body) never ping, so they cannot
 * mask a missed scheduled run. Pings never throw and are bounded in time;
 * nothing but the outcome kind is sent (no payload, no PII).
 */

const PING_HOST = 'https://hc-ping.com';
const PING_TIMEOUT_MS = 2500;
const SLUG_PREFIX = 'cd1-job-';

function pingKey(env = process.env) {
  const key = String(env.CD1_HC_PING_KEY || '').trim();
  return /^[A-Za-z0-9_-]{16,64}$/.test(key) ? key : '';
}

function isScheduledInvocation(event) {
  try {
    const body = event && event.body ? JSON.parse(event.body) : null;
    return Boolean(body && typeof body.next_run === 'string' && body.next_run);
  } catch {
    return false;
  }
}

function pingUrl(job, kind, env = process.env) {
  const key = pingKey(env);
  if (!key || !/^[a-z0-9-]{1,48}$/.test(job)) return '';
  const suffix = kind === 'success' ? '' : `/${kind}`;
  return `${PING_HOST}/${key}/${SLUG_PREFIX}${job}${suffix}?create=0`;
}

async function ping(job, kind, { env = process.env, fetchImpl = globalThis.fetch } = {}) {
  const url = pingUrl(job, kind, env);
  if (!url || typeof fetchImpl !== 'function') return false;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), PING_TIMEOUT_MS);
  try {
    const res = await fetchImpl(url, { method: 'POST', body: '', signal: ctrl.signal });
    return Boolean(res && res.ok);
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * A run is verified complete only when the handler returned 2xx/3xx AND its JSON
 * body does not report `ok: false` or a non-empty `degraded` list (partial failure).
 */
function completedOk(result) {
  const code = Number(result && result.statusCode);
  if (!Number.isFinite(code) || code < 200 || code >= 400) return false;
  let body = null;
  try { body = result.body ? JSON.parse(result.body) : null; } catch { body = null; }
  if (body && body.ok === false) return false;
  if (body && Array.isArray(body.degraded) && body.degraded.length > 0) return false;
  return true;
}

/**
 * Wraps a scheduled-function handler. `onOutcome` (optional) receives
 * { job, outcome, statusCode, durationMs } for structured event logging.
 */
function superviseScheduledJob(job, handler, { env = process.env, fetchImpl, onOutcome, clock = Date.now } = {}) {
  return async function supervisedHandler(event, context) {
    const scheduled = isScheduledInvocation(event);
    const started = clock();
    const opts = { env, fetchImpl: fetchImpl || globalThis.fetch };
    if (scheduled) await ping(job, 'start', opts);
    let result;
    try {
      result = await handler(event, context);
    } catch (err) {
      if (scheduled) {
        await ping(job, 'fail', opts);
        const reason = failureReason(null, err);
        console.warn('[job-heartbeat]', job, 'outcome=exception', `reason=${reason}`);
        await safeOutcome(onOutcome, { job, outcome: 'exception', statusCode: 0, durationMs: clock() - started, reason });
      }
      throw err;
    }
    if (scheduled) {
      const ok = completedOk(result);
      await ping(job, ok ? 'success' : 'fail', opts);
      const outcome = ok ? 'success' : (completedStatus(result) ? 'degraded' : 'failed');
      const reason = ok ? undefined : failureReason(result);
      if (!ok) console.warn('[job-heartbeat]', job, `outcome=${outcome}`, `status=${Number(result && result.statusCode) || 0}`, `reason=${reason}`);
      await safeOutcome(onOutcome, { job, outcome, reason, statusCode: Number(result && result.statusCode) || 0, durationMs: clock() - started });
    }
    return result;
  };
}

/** Short allowlisted token describing why a run did not succeed (no payload data). */
// Lower-cased because the 90-day event log accepts only lower-case tokens: an upper-case code such as
// `P2028` used to be dropped silently, leaving events without a reason.
function failureReason(result, err) {
  return rawFailureReason(result, err).toLowerCase();
}

function rawFailureReason(result, err) {
  const tok = (v) => (typeof v === 'string' && /^[a-z0-9][a-z0-9_.:-]{0,63}$/i.test(v) ? v : '');
  // Driver adapter errors carry the database code (for example 08P01) on `cause`.
  if (err) return tok(err.cause && err.cause.originalCode) || tok(err.code) || tok(err.name) || 'exception';
  let body = null;
  try { body = result && result.body ? JSON.parse(result.body) : null; } catch { body = null; }
  if (body && Array.isArray(body.degraded) && body.degraded.length) return body.degraded.map(tok).filter(Boolean).join('+').slice(0, 64) || 'degraded';
  return (body && (tok(body.reason) || tok(body.error))) || (body && body.ok === false ? 'ok_false' : `status_${Number(result && result.statusCode) || 0}`);
}

function completedStatus(result) {
  const code = Number(result && result.statusCode);
  return Number.isFinite(code) && code >= 200 && code < 400;
}

async function safeOutcome(fn, detail) {
  if (typeof fn !== 'function') return;
  try { await fn(detail); } catch { /* monitoring must never break the job */ }
}

module.exports = { superviseScheduledJob, isScheduledInvocation, pingUrl, ping, completedOk, failureReason, SLUG_PREFIX };
