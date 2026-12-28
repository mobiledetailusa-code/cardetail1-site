'use strict';

/**
 * F5: owner view of notification delivery (read-only list + manual resolution).
 *
 * States shown, never merged: queued, accepted_by_provider, delivered (SMS
 * only: Twilio reports delivery), failed, ambiguous, retry_scheduled (e-mail),
 * suppressed, resolved_manually. E-mail has no delivery signal in F5 minimum,
 * so an accepted e-mail is shown as accepted by the provider, never delivered.
 *
 * Resolution records what the owner did; it never sends anything and it is
 * written together with an AuditEvent in one transaction. No full phone
 * number, address or message body leaves this module.
 */

const state = require('./notification-delivery-state');

const RESOLUTIONS = Object.freeze({
  confirmed_received: 'Customer confirmed they received it',
  confirmed_not_received: 'Customer confirmed they did not receive it',
  contacted_customer: 'Owner contacted the customer another way',
  no_action_needed: 'No action needed',
});
const RESOLVABLE_SMS = ['failed']; // includes ambiguous (failed + ambiguousAt)
const RESOLVABLE_EMAIL = ['ambiguous', 'failed_permanent', 'failed_retryable'];
const MAX_ITEMS = 100;
const ID = /^[A-Za-z0-9_-]{8,64}$/;

class DeliveryAdminError extends Error {
  constructor(code, status = 400) {
    super(code);
    this.code = code;
    this.status = status;
  }
}

function last4(phone, purgedAt) {
  if (purgedAt) return null;
  const digits = String(phone || '').replace(/\D/g, '');
  return digits.length >= 4 ? digits.slice(-4) : null;
}

function iso(value) {
  return value ? new Date(value).toISOString() : null;
}

function smsItem(row) {
  return {
    channel: 'sms',
    id: row.id,
    audience: row.audience,
    templateKey: row.templateKey,
    bookingId: row.bookingId || null,
    recipientLast4: last4(row.toE164, row.purgedAt),
    state: state.smsDisplayState(row),
    status: row.status,
    providerStatus: row.providerStatus || null,
    errorCode: row.lastErrorCode || null,
    attempts: row.attemptCount,
    createdAt: iso(row.createdAt),
    ambiguousAt: iso(row.ambiguousAt),
    deliveredAt: iso(row.deliveredAt),
    resolvedAt: iso(row.resolvedAt),
    resolution: row.resolution || null,
  };
}

function emailItem(row) {
  return {
    channel: 'email',
    id: row.id,
    audience: row.audience,
    templateKey: row.templateKey,
    bookingId: row.bookingId || null,
    recipientLast4: null,
    state: state.emailDisplayState(row),
    status: row.status,
    providerStatus: null,
    errorCode: row.lastErrorCode || null,
    attempts: row.attemptCount,
    createdAt: iso(row.createdAt),
    ambiguousAt: iso(row.ambiguousAt),
    deliveredAt: null,
    acceptedAt: iso(row.acceptedAt),
    retryWindowEndsAt: row.firstSubmitAt
      ? new Date(new Date(row.firstSubmitAt).getTime() + state.SAFE_RETRY_WINDOW_MS).toISOString()
      : null,
    resolvedAt: iso(row.resolvedAt),
    resolution: row.resolution || null,
  };
}

/**
 * view 'attention': ambiguous or failed without an owner resolution.
 * view 'recent': everything from the last `days` days (max 30).
 */
async function listDeliveries(prisma, { view = 'attention', days = 7, now = new Date() } = {}) {
  const since = new Date(now.getTime() - Math.min(30, Math.max(1, Number(days) || 7)) * 86400000);
  const smsWhere = view === 'recent'
    ? { createdAt: { gte: since } }
    : { status: { in: RESOLVABLE_SMS }, resolvedAt: null, NOT: { lastErrorCode: { in: ['superseded', 'suppressed'] } } };
  const emailWhere = view === 'recent'
    ? { createdAt: { gte: since } }
    : { status: { in: RESOLVABLE_EMAIL }, resolvedAt: null };
  const [sms, email] = await Promise.all([
    prisma.smsOutbox.findMany({ where: smsWhere, orderBy: { createdAt: 'desc' }, take: MAX_ITEMS }),
    prisma.notificationDelivery
      ? prisma.notificationDelivery.findMany({ where: emailWhere, orderBy: { createdAt: 'desc' }, take: MAX_ITEMS })
      : [],
  ]);
  const items = [...sms.map(smsItem), ...email.map(emailItem)]
    .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))
    .slice(0, MAX_ITEMS);
  const counts = {};
  for (const item of items) counts[item.state] = (counts[item.state] || 0) + 1;
  return { view, items, counts, resolutions: RESOLUTIONS };
}

async function resolveDelivery(prisma, { channel, id, resolution, actor, now = new Date() }) {
  if (channel !== 'sms' && channel !== 'email') throw new DeliveryAdminError('invalid_channel');
  if (!ID.test(String(id || ''))) throw new DeliveryAdminError('invalid_id');
  if (!Object.prototype.hasOwnProperty.call(RESOLUTIONS, resolution)) throw new DeliveryAdminError('invalid_resolution');
  const by = `admin:${String(actor || 'admin').slice(0, 40)}`;
  return prisma.$transaction(async (tx) => {
    const model = channel === 'sms' ? tx.smsOutbox : tx.notificationDelivery;
    const statuses = channel === 'sms' ? RESOLVABLE_SMS : RESOLVABLE_EMAIL;
    const data = { resolvedAt: now, resolvedBy: by, resolution };
    if (channel === 'email') {
      const { Prisma } = require('@prisma/client');
      // A resolved e-mail is never retried: drop the stored request with it.
      Object.assign(data, { nextAttemptAt: null, requestPayload: Prisma.DbNull });
    }
    const updated = await model.updateMany({ where: { id, status: { in: statuses }, resolvedAt: null }, data });
    if (!updated || updated.count !== 1) throw new DeliveryAdminError('not_resolvable', 409);
    await tx.auditEvent.create({
      data: { actor: by, action: 'notification.delivery_resolved', detail: { channel, deliveryId: id, resolution } },
    });
    const row = await model.findUnique({ where: { id } });
    return channel === 'sms' ? smsItem(row) : emailItem(row);
  });
}

module.exports = {
  RESOLUTIONS,
  DeliveryAdminError,
  smsItem,
  emailItem,
  listDeliveries,
  resolveDelivery,
};
