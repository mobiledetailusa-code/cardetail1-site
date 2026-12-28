'use strict';

/**
 * Secondary owner e-mail route for scheduled-job attention alerts (F2
 * reconciliation; the same route is an F4 activation prerequisite).
 *
 * Independent of Healthchecks: it does not read CD1_HC_PING_KEY and never
 * changes the caller's status or heartbeat. Inactive unless
 * CD1_OPS_SECONDARY_ALERT_EMAIL=true AND the runtime may touch production data.
 * The e-mail goes to ADMIN_EMAIL only (no customer address, no SMS).
 *
 * Throttle: at most one alert e-mail per kind per 6 h, and one recovery e-mail
 * on the first healthy run after an alert. State is a CAS marker in the ops
 * events store, under a prefix the event purge never lists. A failed marker
 * write suppresses the e-mail rather than risk repeating it. Never throws.
 */

const FLAG = 'CD1_OPS_SECONDARY_ALERT_EMAIL';
const THROTTLE_MS = 6 * 60 * 60 * 1000;
const STORE = 'cd1-ops-events';
const KEY_PREFIX = 'alert-state/v1/';

function safeKind(kind) {
  return String(kind || '').replace(/[^a-z0-9_]/g, '').slice(0, 48);
}

function secondaryAlertEnabled(env = process.env, opts = {}) {
  if (env[FLAG] !== 'true') return false;
  if (typeof opts.productionAllowed === 'boolean') return opts.productionAllowed;
  try {
    return require('./runtime-isolation').productionDataAllowed(env);
  } catch {
    return false;
  }
}

async function markerStore(opts) {
  return opts.store || require('./tech-security').blobsStore(STORE);
}

async function writeMarker(store, key, current, next) {
  try {
    const res = await store.setJSON(key, next, current ? { onlyIfMatch: current.etag } : { onlyIfNew: true });
    return Boolean(res && res.modified !== false);
  } catch {
    return false;
  }
}

/**
 * Report the current health of one alert kind on the secondary route.
 * `attention: true` = the caller is raising an alert this run.
 */
async function notifySecondaryAlert({ kind, attention, detail = '', meta = null } = {}, opts = {}) {
  const env = opts.env || process.env;
  const alertKind = safeKind(kind);
  if (!alertKind) return { sent: false, reason: 'invalid_kind' };
  if (!secondaryAlertEnabled(env, opts)) return { sent: false, skipped: true, reason: 'off' };
  try {
    const now = typeof opts.now === 'function' ? opts.now() : Date.now();
    const store = await markerStore(opts);
    const key = KEY_PREFIX + alertKind;
    const current = await store.getWithMetadata(key, { type: 'json', consistency: 'strong' });
    const state = current && current.data && typeof current.data === 'object' ? current.data : null;
    const alerting = state && state.status === 'alert';
    const { sendAdminEmail } = require('./ops-stability-alerts');

    if (attention) {
      const last = Date.parse(state && state.lastSentAt);
      if (alerting && Number.isFinite(last) && now - last < THROTTLE_MS) return { sent: false, reason: 'throttled' };
      const next = { status: 'alert', since: (alerting && state.since) || new Date(now).toISOString(), lastSentAt: new Date(now).toISOString() };
      if (!(await writeMarker(store, key, current, next))) return { sent: false, reason: 'marker_write_failed' };
      return { ...(await sendAdminEmail(alertKind, '', detail, meta, { env, fetchImpl: opts.fetchImpl })), kind: alertKind };
    }

    if (!alerting) return { sent: false, reason: 'healthy' };
    const next = { status: 'ok', since: state.since || null, recoveredAt: new Date(now).toISOString() };
    if (!(await writeMarker(store, key, current, next))) return { sent: false, reason: 'marker_write_failed' };
    const recovered = `${alertKind}_recovered`;
    return {
      ...(await sendAdminEmail(recovered, '', 'First healthy run after an alert', { since: state.since || 'unknown' }, { env, fetchImpl: opts.fetchImpl })),
      kind: recovered,
    };
  } catch {
    return { sent: false, reason: 'error' };
  }
}

/**
 * Controlled drill of this route, with no endpoint and no business data.
 *
 * The operator writes DRILL_KEY in the ops events store (CLI `blobs:set`):
 * {"drill":true,"startedAt":"<ISO>","expiresAt":"<ISO>"}, at most 2 h long.
 * While the drill is active, each sweep run raises DRILL_KIND. The usual
 * throttle allows one e-mail. When it expires or the record is deleted,
 * the next run sends one recovery e-mail. DRILL_KIND has its own marker, so
 * the drill never shares or resets the state of a real alert kind. It does
 * not touch bookings, customers, the caller's status, `degraded` or the
 * Healthchecks heartbeat. A malformed or over-long record is ignored.
 */
const DRILL_KEY = 'alert-drill/v1';
const DRILL_KIND = 'ops_secondary_alert_drill';
const DRILL_MAX_MS = 2 * 60 * 60 * 1000;

function activeDrill(record, now) {
  if (!record || typeof record !== 'object' || record.drill !== true) return false;
  const start = Date.parse(record.startedAt);
  const end = Date.parse(record.expiresAt);
  if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start || end - start > DRILL_MAX_MS) return false;
  return now >= start && now < end;
}

async function runSecondaryAlertDrill(opts = {}) {
  const env = opts.env || process.env;
  if (!secondaryAlertEnabled(env, opts)) return { sent: false, skipped: true, reason: 'off' };
  try {
    const now = typeof opts.now === 'function' ? opts.now() : Date.now();
    const store = await markerStore(opts);
    let record = null;
    try { record = await store.get(DRILL_KEY, { type: 'json', consistency: 'strong' }); } catch { record = null; }
    return await notifySecondaryAlert({
      kind: DRILL_KIND,
      attention: activeDrill(record, now),
      detail: 'Synthetic drill of the secondary e-mail route. No booking, customer or business data is involved',
      meta: { drill: true, expiresAt: record && record.expiresAt },
    }, { ...opts, store, now: () => now });
  } catch {
    return { sent: false, reason: 'error' };
  }
}

module.exports = {
  FLAG, THROTTLE_MS, STORE, KEY_PREFIX, DRILL_KEY, DRILL_KIND, DRILL_MAX_MS,
  secondaryAlertEnabled, notifySecondaryAlert, activeDrill, runSecondaryAlertDrill,
};
