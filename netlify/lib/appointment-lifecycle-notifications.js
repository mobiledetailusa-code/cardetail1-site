'use strict';

/**
 * Actor-aware appointment lifecycle notifications.
 *
 * Customer email/SMS go through emit* (durable intent → outbox).
 * Admin operational SMS is independent of customer consent.
 * Provider failure never rolls back the appointment mutation.
 */

const { enabled } = require('./twilio-runtime-policy');
const { enqueueSms, kickSmsOutboxByIds, smsSafeIdempotencyKey } = require('./sms-outbox');
const { TEMPLATE_KEYS, smsVehicleLabel, formatSmsWhen } = require('./sms-templates');
const { normalizeUsPhoneE164 } = require('./phone-auth');
const {
  emitChangeRequested,
  emitCancellationRequested,
  emitRescheduled,
  emitCancelled,
  emitConfirmed,
  emitDetailsUpdated,
  emitChangeApproved,
  emitChangeRejected,
  arrivalWindow,
  eventStateKey,
  EVENT_CHANGE_REQUESTED,
  EVENT_CANCELLATION_REQUESTED,
  EVENT_CANCELLED_CUSTOMER,
} = require('./booking-transactional-notifications');
const {
  isAppointmentCancelled,
  isAppointmentCompleted,
  appointmentReminderEligible,
} = require('./appointment-lifecycle-state');
const { getBookingRecord, commitBooking } = require('./booking-repository');
const { initNotificationDelivery, applyDeliveryUpdate } = require('./notification-delivery');

const MAX_NOTIFY_CAS_ATTEMPTS = 4;

function safeBookingRef(bookingId) {
  return String(bookingId || '').replace(/[^A-Za-z0-9._-]/g, '').slice(0, 24);
}

function scheduleDate(booking) {
  return String(booking?.confirmedDate || booking?.preferredDate || '').slice(0, 40);
}

function scheduleWindow(booking) {
  return String(arrivalWindow(booking) || '').slice(0, 40);
}

async function enqueueAdminOpsSms({
  idempotencyKey,
  bookingId,
  templateKey,
  templateData,
}, opts = {}) {
  if (!enabled(opts.env?.ADMIN_SMS_CONSENT_GRANTED || process.env.ADMIN_SMS_CONSENT_GRANTED)) {
    return { ok: true, queued: false, skipped: true, reason: 'admin_sms_consent_required' };
  }
  const toE164 = normalizeUsPhoneE164(opts.env?.ADMIN_SMS || process.env.ADMIN_SMS || '');
  if (!toE164) {
    return { ok: true, queued: false, skipped: true, reason: 'admin_sms_destination_missing' };
  }
  const data = { ...(templateData || {}) };
  if (bookingId && !data.opsUrl) {
    try {
      const { mintQuickOpsUrl } = require('./admin-quick-ops-token');
      const opsUrl = await mintQuickOpsUrl(bookingId);
      if (opsUrl) data.opsUrl = opsUrl;
    } catch { /* SMS still sends without the ops link */ }
  }
  return enqueueSms({
    idempotencyKey,
    audience: 'admin',
    consentGranted: true,
    toE164,
    bookingId: bookingId || null,
    templateKey,
    templateData: data,
  }, { prisma: opts.prisma, env: opts.env });
}

async function kickLifecycleOutbox(ids, opts = {}) {
  const unique = [...new Set((ids || []).map((id) => String(id || '').trim()).filter(Boolean))];
  if (!unique.length) return { ok: true, processed: 0, skipped: true };
  try {
    return await kickSmsOutboxByIds(unique, {
      prisma: opts.prisma,
      env: opts.env,
    });
  } catch (err) {
    console.warn('[lifecycle-notify] kick_failed', String(err && err.message || err).slice(0, 80));
    return { ok: true, processed: 0, error: 'kick_failed' };
  }
}

function isEmitChannelResult(result) {
  if (!result || typeof result !== 'object') return false;
  return result.accepted === true
    || result.queued === true
    || result.sent === true
    || result.skipped === true
    || result.sent === false;
}

function applyEventNotificationDelivery(latest, delivery) {
  if (!delivery || typeof delivery !== 'object') {
    return latest.notificationDelivery || null;
  }
  let next = initNotificationDelivery(latest);
  if (isEmitChannelResult(delivery.email)) {
    next = applyDeliveryUpdate(next, 'customerEmail', delivery.email);
  }
  if (isEmitChannelResult(delivery.sms)) {
    next = applyDeliveryUpdate(next, 'customerSms', delivery.sms);
  }
  return next;
}

function mergeLifecycleNotifyFields(latest, notified, delivery) {
  const merged = {
    ...latest,
    transactionalNotifications: notified.transactionalNotifications || latest.transactionalNotifications,
    lastTransactionalNotificationAt:
      notified.lastTransactionalNotificationAt || latest.lastTransactionalNotificationAt,
    lastTransactionalNotificationEvent:
      notified.lastTransactionalNotificationEvent || latest.lastTransactionalNotificationEvent,
    customerAccountId: latest.customerAccountId || notified.customerAccountId || null,
    appointmentPublicRef: latest.appointmentPublicRef || notified.appointmentPublicRef,
    appointmentPublicRefAt: latest.appointmentPublicRefAt || notified.appointmentPublicRefAt,
    quoteVersion: latest.quoteVersion,
  };
  // Restore consent evidence from the in-memory emit copy if the stored
  // aggregate lost it. Never overwrite a present stored consent record.
  if (!latest.transactionalSmsConsent && notified.transactionalSmsConsent) {
    merged.transactionalSmsConsent = notified.transactionalSmsConsent;
  }
  if (
    latest.transactionalSmsConsentAccepted == null
    && notified.transactionalSmsConsentAccepted != null
  ) {
    merged.transactionalSmsConsentAccepted = notified.transactionalSmsConsentAccepted;
  }
  const nextDelivery = applyEventNotificationDelivery(merged, delivery);
  if (nextDelivery) merged.notificationDelivery = nextDelivery;
  delete merged.__paymentEvent;
  delete merged.__changeRequestId;
  delete merged.__approvedPackageName;
  delete merged.__approvedAddOnLabel;
  delete merged.__currentPackageName;
  delete merged.__changeDecision;
  delete merged.__changeKind;
  return merged;
}

/**
 * Persist lifecycle notification fields via the canonical booking CAS path.
 * Spreads the strong-read aggregate so unrelated fields (consent, money,
 * schedule, event history) are never reconstructed from a partial projection.
 */
async function persistLifecycleNotify(store, bookingId, notified, delivery = null) {
  if (!store || !bookingId || !notified) return notified;
  for (let attempt = 0; attempt < MAX_NOTIFY_CAS_ATTEMPTS; attempt += 1) {
    try {
      const current = await getBookingRecord(bookingId, { storeOverride: store });
      if (!current.exists || !(current.raw || current.booking)) return notified;
      const latest = current.raw || current.booking;
      const merged = mergeLifecycleNotifyFields(latest, notified, delivery);
      const committed = await commitBooking({
        bookingId,
        expectedBookingVersion: Math.round(Number(latest.bookingVersion) || 0),
        nextAggregate: merged,
        storeOverride: store,
      });
      if (committed.ok) return committed.booking;
      if (committed.error === 'version_conflict') continue;
      return notified;
    } catch {
      return notified;
    }
  }
  return notified;
}

function outboxIdFrom(result) {
  return result?.delivery?.sms?.outboxId || result?.outbox?.id || null;
}

async function notifyConfirmed(booking, opts = {}) {
  if (require('./slot-index').reconciliationIsOpen(booking)) return booking;
  const txn = await emitConfirmed(booking, {
    event: opts.event,
    source: opts.source || 'lifecycle_mutation',
    prisma: opts.prisma,
    env: opts.env,
  });
  // Admin-performed confirmation must not self-SMS. Reserved hook:
  // opts.notifyAdmin === true is for a future automatic-confirm path only.
  let admin = { queued: false, skipped: true, reason: 'admin_self_action' };
  if (opts.notifyAdmin === true) {
    const bookingId = booking.id || booking.bookingId;
    admin = await enqueueAdminOpsSms({
      idempotencyKey: smsSafeIdempotencyKey(`admin.confirmed:${bookingId}:${eventStateKey('booking.confirmed', booking)}`),
      bookingId,
      templateKey: TEMPLATE_KEYS.ADMIN_BOOKING,
      templateData: {
        bookingRef: safeBookingRef(bookingId),
        customerName: String(opts.customerName
          || [booking.firstName, booking.lastName].filter(Boolean).join(' ').trim()
          || booking.customerName
          || '').slice(0, 80),
        vehicle: smsVehicleLabel(booking),
        service: packageLabelFromBooking(booking),
        date: scheduleDate(booking),
        window: scheduleWindow(booking),
      },
    }, opts);
  }
  await kickLifecycleOutbox([outboxIdFrom(txn), admin.outbox?.id], opts);
  if (opts.store && txn?.booking) {
    const delivery = txn.skipped ? null : txn.delivery;
    const persisted = await persistLifecycleNotify(
      opts.store,
      booking.id || booking.bookingId,
      txn.booking,
      delivery
    );
    return persisted;
  }
  return txn?.booking || booking;
}

function isRescheduleChangeRequest(opts = {}) {
  const type = String(opts.requestType || opts.requestTypeLabel || '').toLowerCase();
  if (type.includes('reschedule')) return true;
  return !!(opts.requestedDate || opts.requestedTime);
}

async function notifyChangeRequested(booking, opts = {}) {
  const bookingId = booking.id || booking.bookingId;
  const changeRequestId = opts.changeRequestId || booking.changeRequestId || '';
  const changeKind = isRescheduleChangeRequest(opts) ? 'reschedule' : 'change';
  const working = {
    ...booking,
    __changeRequestId: changeRequestId,
    __changeKind: changeKind,
    rescheduleRequestedDate: opts.requestedDate || booking.rescheduleRequestedDate,
    rescheduleRequestedTime: opts.requestedTime || booking.rescheduleRequestedTime,
  };
  let txn = { skipped: true, reason: 'customer_notify_skipped' };
  if (opts.skipCustomer !== true) {
    txn = await emitChangeRequested(working, {
      event: opts.event,
      source: opts.source || 'lifecycle_mutation',
      prisma: opts.prisma,
      env: opts.env,
    });
  }
  const stateKey = eventStateKey(EVENT_CHANGE_REQUESTED, working);
  const customerName = String(opts.customerName
    || [booking.firstName, booking.lastName].filter(Boolean).join(' ').trim()
    || booking.customerName
    || '').slice(0, 80);
  const changeSummary = String(opts.changeSummary || '').slice(0, 120);
  const requestTypeLabel = String(opts.requestTypeLabel || '').slice(0, 40);
  const admin = await enqueueAdminOpsSms({
    idempotencyKey: smsSafeIdempotencyKey(`admin.change_requested:${bookingId}:${stateKey}`),
    bookingId,
    templateKey: TEMPLATE_KEYS.ADMIN_CHANGE_REQUEST,
    templateData: {
      bookingRef: safeBookingRef(bookingId),
      date: String(opts.requestedDate || scheduleDate(booking) || '').slice(0, 40),
      customerName,
      changeSummary,
      requestTypeLabel,
      requestType: String(opts.requestType || '').slice(0, 40),
      changeKind,
      vehicle: smsVehicleLabel(booking),
      currentWhen: formatSmsWhen(scheduleDate(booking), scheduleWindow(booking)),
      requestedWhen: formatSmsWhen(opts.requestedDate, opts.requestedTime),
    },
  }, opts);
  await kickLifecycleOutbox([outboxIdFrom(txn), admin.outbox?.id], opts);
  let next = txn?.booking || booking;
  if (opts.store && txn && !txn.skipped) {
    next = await persistLifecycleNotify(
      opts.store,
      bookingId,
      next,
      txn.delivery || null
    );
  }
  return {
    ok: true,
    booking: next,
    customer: txn,
    adminSms: admin,
  };
}

function packageLabelFromBooking(booking) {
  const vehicles = Array.isArray(booking?.vehicles) ? booking.vehicles
    : Array.isArray(booking?.service?.vehicles) ? booking.service.vehicles
      : [];
  const first = vehicles[0] || {};
  return String(
    booking?.package
    || booking?.packageName
    || booking?.service
    || first.packageName
    || first.pkgName
    || first.package
    || ''
  ).trim();
}

function changeSummaryFromRequest(requestType, requestRecord = {}, booking = {}) {
  const delta = requestRecord.delta || requestRecord.requestedState || {};
  const prev = requestRecord.previousState || {};
  if (requestType === 'package_change_request') {
    const from = String(
      prev.package
      || prev.packageName
      || packageLabelFromBooking(booking)
      || ''
    ).trim();
    const to = String(
      delta.packageName
      || delta.newPackName
      || delta.packageId
      || delta.newPackId
      || ''
    ).trim();
    if (from && to) return `${from} -> ${to}`;
    if (to) return `Package -> ${to}`;
    return 'Package change';
  }
  if (requestType === 'addon_request') {
    const names = []
      .concat(delta.addOnNames || [])
      .concat(delta.addonNames || [])
      .concat(Array.isArray(delta.addons) ? delta.addons.map((a) => a.name || a.label || a.id) : [])
      .concat(delta.addOnIdsToAdd || delta.addonIds || [])
      .map((v) => String(v || '').trim())
      .filter(Boolean);
    if (names.length) return `Add-on: ${names.slice(0, 2).join(', ')}`;
    return 'Add-on request';
  }
  if (requestType === 'addon_remove_request') {
    return 'Add-on removal';
  }
  return requestType ? String(requestType).replace(/_/g, ' ') : 'Change request';
}

function approvedAddOnLabel(requestRecord = {}) {
  const delta = requestRecord.delta || requestRecord.requestedState || {};
  const names = []
    .concat(delta.addOnNames || [])
    .concat(delta.addonNames || [])
    .concat(Array.isArray(delta.addons) ? delta.addons.map((a) => a.name || a.label || a.id) : [])
    .map((v) => String(v || '').trim())
    .filter(Boolean);
  return names[0] || '';
}

async function notifyChangeApproved(booking, opts = {}) {
  const bookingId = booking.id || booking.bookingId;
  const changeRequestId = opts.changeRequestId || booking.changeRequestId || '';
  const requestRecord = opts.requestRecord || {};
  const requestType = opts.requestType || requestRecord.requestType || requestRecord.type || '';
  const working = {
    ...booking,
    __changeRequestId: changeRequestId,
    __changeDecision: 'approved',
    __approvedPackageName: packageLabelFromBooking(booking),
    __approvedAddOnLabel: requestType === 'addon_request' || requestType === 'addon_remove_request'
      ? approvedAddOnLabel(requestRecord)
      : '',
  };
  // Customer channels only — Admin approval must not SMS Admin again.
  const txn = await emitChangeApproved(working, {
    event: opts.event,
    source: opts.source || 'lifecycle_mutation',
    prisma: opts.prisma,
    env: opts.env,
  });
  await kickLifecycleOutbox([outboxIdFrom(txn)], opts);
  let next = txn?.booking || booking;
  if (opts.store) {
    next = await persistLifecycleNotify(
      opts.store,
      bookingId,
      next,
      txn.skipped ? null : txn.delivery
    );
  }
  return { ok: true, booking: next, customer: txn, adminSms: { queued: false, skipped: true, reason: 'admin_self_action' } };
}

async function notifyChangeRejected(booking, opts = {}) {
  const bookingId = booking.id || booking.bookingId;
  const changeRequestId = opts.changeRequestId || booking.changeRequestId || '';
  const requestRecord = opts.requestRecord || {};
  const working = {
    ...booking,
    __changeRequestId: changeRequestId,
    __changeDecision: 'rejected',
    __currentPackageName: String(
      requestRecord.previousState?.package
      || requestRecord.previousState?.packageName
      || packageLabelFromBooking(booking)
      || ''
    ).trim(),
  };
  const txn = await emitChangeRejected(working, {
    event: opts.event,
    source: opts.source || 'lifecycle_mutation',
    prisma: opts.prisma,
    env: opts.env,
  });
  await kickLifecycleOutbox([outboxIdFrom(txn)], opts);
  let next = txn?.booking || booking;
  if (opts.store) {
    next = await persistLifecycleNotify(
      opts.store,
      bookingId,
      next,
      txn.skipped ? null : txn.delivery
    );
  }
  return { ok: true, booking: next, customer: txn, adminSms: { queued: false, skipped: true, reason: 'admin_self_action' } };
}

async function notifyCancellationRequested(booking, opts = {}) {
  const bookingId = booking.id || booking.bookingId;
  const txn = await emitCancellationRequested(booking, {
    event: opts.event,
    source: opts.source || 'lifecycle_mutation',
    prisma: opts.prisma,
    env: opts.env,
  });
  const stateKey = eventStateKey(EVENT_CANCELLATION_REQUESTED, booking);
  const customerName = String(opts.customerName
    || [booking.firstName, booking.lastName].filter(Boolean).join(' ').trim()
    || booking.customerName
    || '').slice(0, 80);
  const admin = await enqueueAdminOpsSms({
    idempotencyKey: smsSafeIdempotencyKey(`admin.cancellation_requested:${bookingId}:${stateKey}`),
    bookingId,
    templateKey: TEMPLATE_KEYS.ADMIN_CANCELLATION_REQUESTED,
    templateData: {
      bookingRef: safeBookingRef(bookingId),
      date: scheduleDate(booking),
      window: scheduleWindow(booking),
      customerName,
      vehicle: smsVehicleLabel(booking),
    },
  }, opts);
  await kickLifecycleOutbox([outboxIdFrom(txn), admin.outbox?.id], opts);
  let next = txn?.booking || booking;
  if (opts.store) {
    next = await persistLifecycleNotify(
      opts.store,
      bookingId,
      next,
      txn.skipped ? null : txn.delivery
    );
  }
  return { ok: true, booking: next, customer: txn, adminSms: admin };
}

async function notifyRescheduled(booking, opts = {}) {
  const txn = await emitRescheduled(booking, {
    event: opts.event,
    source: opts.source || 'lifecycle_mutation',
    prisma: opts.prisma,
    env: opts.env,
  });
  await kickLifecycleOutbox([outboxIdFrom(txn)], opts);
  const bookingId = booking.id || booking.bookingId;
  let next = txn?.booking || booking;
  if (opts.store) {
    next = await persistLifecycleNotify(
      opts.store,
      bookingId,
      next,
      txn.skipped ? null : txn.delivery
    );
  }
  return { ok: true, booking: next, customer: txn };
}

async function notifyCancelled(booking, opts = {}) {
  const actor = String(opts.actor || booking.cancellationActor || 'admin').toLowerCase() === 'customer'
    ? 'customer'
    : 'admin';
  const bookingId = booking.id || booking.bookingId;
  const txn = await emitCancelled(booking, {
    actor,
    event: opts.event,
    source: opts.source || 'lifecycle_mutation',
    prisma: opts.prisma,
    env: opts.env,
  });
  let admin = { queued: false, skipped: true, reason: 'admin_self_action' };
  if (actor === 'customer') {
    const stateKey = eventStateKey(EVENT_CANCELLED_CUSTOMER, booking);
    admin = await enqueueAdminOpsSms({
      idempotencyKey: smsSafeIdempotencyKey(`admin.cancelled.customer:${bookingId}:${stateKey}`),
      bookingId,
      templateKey: TEMPLATE_KEYS.ADMIN_CUSTOMER_CANCEL,
      templateData: {
        bookingRef: safeBookingRef(bookingId),
        date: scheduleDate(booking),
        window: scheduleWindow(booking),
      },
    }, opts);
  }
  await kickLifecycleOutbox([outboxIdFrom(txn), admin.outbox?.id], opts);
  let next = txn?.booking || booking;
  if (opts.store) {
    next = await persistLifecycleNotify(
      opts.store,
      bookingId,
      next,
      txn.skipped ? null : txn.delivery
    );
  }
  return { ok: true, booking: next, customer: txn, adminSms: admin, actor };
}

async function notifyDetailsUpdated(booking, opts = {}) {
  const txn = await emitDetailsUpdated(booking, {
    event: opts.event,
    source: opts.source || 'lifecycle_mutation',
    prisma: opts.prisma,
    env: opts.env,
  });
  await kickLifecycleOutbox([outboxIdFrom(txn)], opts);
  const bookingId = booking.id || booking.bookingId;
  let next = txn?.booking || booking;
  if (opts.store) {
    next = await persistLifecycleNotify(
      opts.store,
      bookingId,
      next,
      txn.skipped ? null : txn.delivery
    );
  }
  return { ok: true, booking: next, customer: txn };
}

module.exports = {
  safeBookingRef,
  enqueueAdminOpsSms,
  kickLifecycleOutbox,
  persistLifecycleNotify,
  notifyConfirmed,
  notifyChangeRequested,
  notifyChangeApproved,
  notifyChangeRejected,
  notifyCancellationRequested,
  notifyRescheduled,
  notifyCancelled,
  notifyDetailsUpdated,
  changeSummaryFromRequest,
  isAppointmentCancelled,
  isAppointmentCompleted,
  appointmentReminderEligible,
};
