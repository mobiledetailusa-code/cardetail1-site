'use strict';

/**
 * F5: 180-day retention of notification recipient and content data.
 *
 * Runs inside the supervised daily attribution-retention-purge job (no extra
 * scheduled function), only with CD1_NOTIFICATION_DELIVERY_STATE=true, never
 * from a shared preview, and never sends anything.
 *
 * What it removes, after 180 days:
 *   SmsOutbox: the phone number and template data of rows whose outcome is
 *   settled (delivered; failed for a system reason; or resolved by the owner).
 * What it keeps:
 *   rows still queued, accepted by the provider without a final status,
 *   ambiguous or failed without an owner resolution; the idempotency key,
 *   status, timestamps and provider SID of every row (so a key is never
 *   reused); STOP suppressions (Blob store, untouched); financial records and
 *   AuditEvent (untouched); NotificationDelivery rows (they hold no address;
 *   their stored request is cleared here as a backstop).
 */

const state = require('./notification-delivery-state');

/** Failures the system itself closed: nothing for the owner to resolve. */
const SYSTEM_CLOSED_ERROR_CODES = ['superseded', 'suppressed', 'sms_suppressed'];
// Satisfies the E.164 check constraint; area code 000 is never assigned in NANP.
const PURGED_PHONE = '+10000000000';

function cutoffFor(now) {
  return new Date(now.getTime() - state.RETENTION_DAYS * 24 * 60 * 60 * 1000);
}

function settledSmsWhere(cutoff) {
  return {
    createdAt: { lt: cutoff },
    purgedAt: null,
    OR: [
      { status: 'delivered' },
      { status: 'failed', resolvedAt: { not: null } },
      { status: 'failed', lastErrorCode: { in: SYSTEM_CLOSED_ERROR_CODES } },
      { status: 'ambiguous', resolvedAt: { not: null } },
    ],
  };
}

async function purgeExpiredNotificationData(prisma, { now = new Date() } = {}) {
  const cutoff = cutoffFor(now);
  const sms = await prisma.smsOutbox.updateMany({
    where: settledSmsWhere(cutoff),
    data: { toE164: PURGED_PHONE, templateData: { purged: true }, purgedAt: now },
  });
  let emailPayloads = { count: 0 };
  if (prisma.notificationDelivery) {
    const { Prisma } = require('@prisma/client');
    emailPayloads = await prisma.notificationDelivery.updateMany({
      where: { createdAt: { lt: cutoff }, requestPayload: { not: Prisma.DbNull } },
      data: { requestPayload: Prisma.DbNull },
    });
  }
  return { cutoff: cutoff.toISOString(), smsPurged: sms.count, emailPayloadsCleared: emailPayloads.count };
}

async function runNotificationRetention({ env = process.env, prisma, now = new Date(), ignorePreview = false } = {}) {
  if (!state.deliveryStateEnabled(env)) return { ok: true, skipped: true, reason: 'disabled' };
  if (!ignorePreview && require('./preview-write-guard').sharedPreviewContext()) {
    return { ok: true, skipped: true, reason: 'preview' };
  }
  const client = prisma || require('./prisma').tryGetPrisma();
  if (!client || !client.smsOutbox) return { ok: false, reason: 'database_unavailable' };
  try {
    const result = await purgeExpiredNotificationData(client, { now });
    console.log('[notification-retention]', result);
    return { ok: true, ...result };
  } catch (err) {
    console.warn('[notification-retention] failed', String((err && (err.code || err.name)) || 'error').slice(0, 32));
    return { ok: false, reason: 'purge_failed' };
  }
}

module.exports = {
  SYSTEM_CLOSED_ERROR_CODES,
  PURGED_PHONE,
  cutoffFor,
  settledSmsWhere,
  purgeExpiredNotificationData,
  runNotificationRetention,
};
