'use strict';

/**
 * 90-day structured operational and security event log (F10).
 *
 * Events are small allowlisted records (no free text, no credentials, no
 * customer PII, no message contents, no request payloads, no IP addresses).
 * One Blob per event under `v1/YYYY-MM-DD/`, so expiry deletes whole days.
 * Store access is limited to production functions (guarded-blobs) and the
 * site token. Inactive unless CD1_OPS_EVENT_LOG is "1".
 */

const crypto = require('crypto');

const STORE = 'cd1-ops-events';
const RETENTION_DAYS = 90;
const PURGE_LOOKBACK_DAYS = 30; // days beyond retention checked each daily run
const TYPES = new Set([
  'job.run',
  'security.admin_login_succeeded',
  'security.admin_login_failed',
  'security.admin_login_rate_limited',
]);
// "+" joins several degraded reasons (job-heartbeat failureReason), e.g. occupancy+reconciliation.
const TOKEN = /^[a-z0-9][a-z0-9_.:+-]{0,63}$/;
const NUMERIC = new Set(['statusCode', 'durationMs', 'processed', 'count']);
const STRING = new Set(['job', 'outcome', 'reason', 'error']);

function enabled(env = process.env) {
  return String(env.CD1_OPS_EVENT_LOG || '').trim() === '1';
}

/** Expiry runs when logging is on, and in `expire` mode (logging stopped, old events still aging out). */
function expiryEnabled(env = process.env) {
  return enabled(env) || String(env.CD1_OPS_EVENT_LOG || '').trim() === 'expire';
}

/** Returns a sanitized event or null. Unknown keys and non-token strings are dropped. */
function sanitize(type, fields = {}, now = new Date()) {
  if (!TYPES.has(type)) return null;
  const out = { v: 1, type, at: now.toISOString() };
  for (const [k, v] of Object.entries(fields || {})) {
    if (NUMERIC.has(k) && Number.isFinite(Number(v))) out[k] = Math.max(0, Math.round(Number(v)));
    else if (STRING.has(k) && typeof v === 'string' && TOKEN.test(v)) out[k] = v;
  }
  return out;
}

function dayKey(date) {
  return date.toISOString().slice(0, 10);
}

function eventKey(now = new Date()) {
  const t = now.toISOString().slice(11, 23).replace(/[:.]/g, '');
  return `v1/${dayKey(now)}/${t}-${crypto.randomBytes(4).toString('hex')}.json`;
}

// Scheduled functions have no Blobs runtime context: use the shared helper that
// falls back to the site credentials (same path as every other production store).
async function store(opts = {}) {
  return opts.store || require('./tech-security').blobsStore(STORE);
}

async function recordEvent(type, fields = {}, opts = {}) {
  const env = opts.env || process.env;
  if (!enabled(env)) return false;
  const now = opts.now || new Date();
  const event = sanitize(type, fields, now);
  if (!event) return false;
  try {
    await (await store(opts)).setJSON(eventKey(now), event);
    return true;
  } catch {
    return false; // logging must never break the caller
  }
}

/** Deletes every event older than RETENTION_DAYS (checks a bounded window of expired days). */
async function purgeExpired(opts = {}) {
  const env = opts.env || process.env;
  if (!expiryEnabled(env) && !opts.force) return { ok: true, skipped: true, deleted: 0 };
  const now = opts.now || new Date();
  const s = await store(opts);
  let deleted = 0;
  for (let d = RETENTION_DAYS + 1; d <= RETENTION_DAYS + PURGE_LOOKBACK_DAYS; d += 1) {
    const day = dayKey(new Date(now.getTime() - d * 86400000));
    const { blobs = [] } = await s.list({ prefix: `v1/${day}/` });
    for (const b of blobs) {
      await s.delete(b.key);
      deleted += 1;
    }
  }
  return { ok: true, skipped: false, deleted };
}

module.exports = { STORE, RETENTION_DAYS, TYPES, enabled, expiryEnabled, sanitize, eventKey, recordEvent, purgeExpired };
