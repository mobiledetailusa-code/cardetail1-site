// Daily retention job: removes advertising click IDs from bookings captured
// more than 120 days ago (Privacy Policy, section 7). Inert unless
// CD1_AD_ATTRIBUTION_CAPTURE=on or CD1_AD_ATTRIBUTION_RETENTION_PURGE=on: it
// then returns at once without reading anything. Preview deploys never write.
// Changes only booking.adAttribution; never confirms, charges or notifies.

'use strict';
require('../lib/runtime-isolation').enforceRuntimeIsolation();

const { sharedPreviewContext } = require('../lib/preview-write-guard');
const { retentionPurgeEnabled, runAttributionRetentionPurge } = require('../lib/attribution-retention');

let deps = null;
function setTestDeps(next) { deps = next || null; }

function json(statusCode, payload) {
  return {
    statusCode,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
    body: JSON.stringify(payload),
  };
}

const runJob = async () => {
  const env = (deps && deps.env) || process.env;
  if (!retentionPurgeEnabled(env)) return json(200, { ok: true, skipped: true, reason: 'disabled' });
  if (!(deps && deps.ignorePreview) && sharedPreviewContext()) {
    return json(200, { ok: true, skipped: true, reason: 'preview' });
  }
  try {
    const repo = require('../lib/booking-repository');
    const io = (deps && deps.io) || {
      listBookings: async () => (await repo.listSubmittedBookings({ includeArchivedTest: true })).bookings,
      getBookingRecord: (id) => repo.getBookingRecord(id),
      commitBooking: (args) => repo.commitBooking(args),
    };
    const result = await runAttributionRetentionPurge(io, { now: deps && deps.now, limit: 200 });
    console.log('[attribution-retention-purge]', { candidates: result.candidates, purged: result.purged, skipped: result.skipped.length });
    const failed = result.skipped.filter((s) => s.reason !== 'nothing_to_purge').length;
    return json(200, { ok: true, candidates: result.candidates, purged: result.purged, skipped: result.skipped.length, ...(failed ? { failed, degraded: ['commit_failed'] } : {}) });
  } catch (err) {
    console.warn('[attribution-retention-purge] failed', String(err && err.name || 'error'));
    return json(503, { ok: false, reason: 'purge_failed' });
  }
};

// F10: expire 90-day operational events daily (when CD1_OPS_EVENT_LOG is 1 or expire, whatever the attribution gate says).
async function runWithOpsRetention(event, context) {
  let opsOk = true;
  try {
    const r = await require('../lib/ops-event-log').purgeExpired();
    console.log('[ops-event-log] purge', { deleted: r.deleted });
  } catch (err) {
    opsOk = false;
    console.warn('[ops-event-log] purge failed', String(err && err.name || 'error'));
  }
  // SMS owner reply: 180-day conversation retention (inert unless CD1_SMS_OWNER_REPLY
  // or CD1_SMS_CONVERSATION_RETENTION_PURGE is true).
  const sms = await require('../lib/sms-conversations').runConversationRetention({
    env: (deps && deps.env) || process.env,
    prisma: deps && deps.prisma,
    now: deps && deps.now ? new Date(deps.now) : new Date(),
    ignorePreview: !!(deps && deps.ignorePreview),
  });
  // F5: 180-day notification retention (inert unless CD1_NOTIFICATION_DELIVERY_STATE is true).
  const notices = await require('../lib/notification-retention').runNotificationRetention({
    env: (deps && deps.env) || process.env,
    prisma: deps && deps.prisma,
    now: deps && deps.now ? new Date(deps.now) : new Date(),
    ignorePreview: !!(deps && deps.ignorePreview),
  });
  const res = await runJob(event, context);
  if (!opsOk && res && res.statusCode < 400) return json(503, { ok: false, reason: 'ops_event_purge_failed' });
  if (!sms.ok && res && res.statusCode < 400) return json(503, { ok: false, reason: 'sms_conversation_purge_failed' });
  if (!notices.ok && res && res.statusCode < 400) return json(503, { ok: false, reason: 'notification_retention_failed' });
  return res;
}

// F10: external heartbeat (start / verified success / fail) for scheduled runs only.
exports.handler = require('../lib/job-heartbeat').superviseScheduledJob('attribution-retention-purge', runWithOpsRetention, {
  onOutcome: (o) => require('../lib/ops-event-log').recordEvent('job.run', o),
});

exports.config = { schedule: '17 9 * * *' };
exports.__test = { setTestDeps };
