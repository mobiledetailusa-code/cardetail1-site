// Transactional booking notifications — request_received / confirmed / action_required.
// Delivery is decoupled from booking persistence and idempotent per channel.

'use strict';

const crypto = require('crypto');
// Shared with the booking pages so Review, confirmation and email itemize
// a multi-vehicle booking identically.
const lineItems = require('../../assets/booking-line-items.js');
const {
  createAppointmentAccessToken,
  ensureAppointmentPublicRef,
  buildAccessUrl,
  ACCESS_TOKEN_TTL_MS,
} = require('./appointment-access-token');
const {
  customerFacingStatusLabel,
  isActionRequiredState,
  actionRequiredStateKey,
} = require('./booking-customer-status');
const { normalizeUsPhoneDigits, normalizeUsPhoneE164 } = require('./phone-auth');
const { smsOutboxPolicy, enabled } = require('./twilio-runtime-policy');
const { enqueueSms, smsSafeIdempotencyKey } = require('./sms-outbox');
const { smsSafeEventPart, isAppointmentCancelled } = require('./appointment-lifecycle-state');
const { bookingSmsConsentGranted, verbalSmsConsentGranted } = require('./sms-program');
const { renderSmsTemplate, bookingTemplateData, TEMPLATE_KEYS } = require('./sms-templates');
const { loadAccountVerifiedPhoneE164 } = require('./sms-consent-service');

const EVENT_REQUEST_RECEIVED = 'booking.request_received';
const EVENT_CONFIRMED = 'booking.confirmed';
const EVENT_ACTION_REQUIRED = 'booking.customer_action_required';
const EVENT_PAYMENT_RECEIVED = 'booking.payment_received';
const EVENT_DETAILS_UPDATED = 'booking.details_updated';
const EVENT_CHANGE_REQUESTED = 'booking.change_requested';
const EVENT_CHANGE_APPROVED = 'booking.change_approved';
const EVENT_CHANGE_REJECTED = 'booking.change_rejected';
const EVENT_CANCELLATION_REQUESTED = 'booking.cancellation_requested';
const EVENT_RESCHEDULED = 'booking.rescheduled';
const EVENT_CANCELLED = 'booking.cancelled';
const EVENT_CANCELLED_CUSTOMER = 'booking.cancelled.customer';
const EVENT_CANCELLED_ADMIN = 'booking.cancelled.admin';

const LIFECYCLE_EVENTS = new Set([
  EVENT_REQUEST_RECEIVED,
  EVENT_CONFIRMED,
  EVENT_ACTION_REQUIRED,
  EVENT_PAYMENT_RECEIVED,
  EVENT_DETAILS_UPDATED,
  EVENT_CHANGE_REQUESTED,
  EVENT_CHANGE_APPROVED,
  EVENT_CHANGE_REJECTED,
  EVENT_CANCELLATION_REQUESTED,
  EVENT_RESCHEDULED,
  EVENT_CANCELLED,
  EVENT_CANCELLED_CUSTOMER,
  EVENT_CANCELLED_ADMIN,
]);

const CHANNELS = ['email', 'sms'];
const CLAIM_STORE = 'cd1-notification-claims';

let claimStoreFactoryOverride = null;

function setNotificationClaimStoreFactory(factory) {
  claimStoreFactoryOverride = typeof factory === 'function' ? factory : null;
}

function resetNotificationClaimStoreFactory() {
  claimStoreFactoryOverride = null;
}

async function resolveClaimStore() {
  if (typeof claimStoreFactoryOverride === 'function') {
    return claimStoreFactoryOverride(CLAIM_STORE);
  }
  const { blobsStore } = require('./tech-security');
  return blobsStore(CLAIM_STORE);
}

function claimKeyFor(idempotencyKeyValue) {
  return `claim_${crypto.createHash('sha256').update(String(idempotencyKeyValue)).digest('hex').slice(0, 32)}`;
}

function writeWasApplied(result) {
  if (result == null) return true;
  return result.modified !== false;
}

/**
 * Atomically claim a notification channel send (Blob onlyIfNew / CAS).
 * Prevents duplicate provider calls when concurrent emitters share a stateKey.
 */
async function claimChannelSend(idempotencyKeyValue) {
  const store = await resolveClaimStore();
  const claimKey = claimKeyFor(idempotencyKeyValue);
  const now = new Date().toISOString();

  let existing = null;
  let etag = null;
  if (typeof store.getWithMetadata === 'function') {
    const read = await store.getWithMetadata(claimKey, {
      type: 'json',
      consistency: 'strong',
    }).catch(() => null);
    if (read && read.data) {
      existing = read.data;
      etag = read.etag || null;
    }
  } else {
    existing = await store.get(claimKey, { type: 'json' }).catch(() => null);
    etag = existing?.__etag || null;
  }

  // F5: an ambiguous send is terminal here with the gate on or off.
  if (existing && (existing.status === 'sent' || existing.status === 'suppressed' || existing.status === 'ambiguous')) {
    return { claimed: false, reason: existing.status, claimKey };
  }

  if (existing && existing.status === 'pending') {
    const ageMs = Date.now() - new Date(existing.at || 0).getTime();
    // Fresh in-flight claim — another worker owns the send.
    if (Number.isFinite(ageMs) && ageMs >= 0 && ageMs < 60_000) {
      return { claimed: false, reason: 'pending', claimKey };
    }
    // Stale pending (crashed worker) — reclaim via CAS when etag available.
    if (etag) {
      const next = { key: idempotencyKeyValue, status: 'pending', at: now, retry: true };
      const writeResult = await store.setJSON(claimKey, next, { onlyIfMatch: etag });
      return { claimed: writeWasApplied(writeResult), reason: 'stale_pending_reclaim', claimKey };
    }
    return { claimed: false, reason: 'pending', claimKey };
  }

  if (existing && existing.status === 'failed' && etag) {
    const next = { key: idempotencyKeyValue, status: 'pending', at: now, retry: true };
    const writeResult = await store.setJSON(claimKey, next, { onlyIfMatch: etag });
    return { claimed: writeWasApplied(writeResult), reason: 'retry_claim', claimKey };
  }

  const writeResult = await store.setJSON(claimKey, {
    key: idempotencyKeyValue,
    status: 'pending',
    at: now,
  }, { onlyIfNew: true });
  return { claimed: writeWasApplied(writeResult), reason: 'new_claim', claimKey };
}

async function completeChannelClaim(claimKey, status) {
  if (!claimKey) return;
  try {
    const store = await resolveClaimStore();
    await store.setJSON(claimKey, {
      status,
      at: new Date().toISOString(),
    });
  } catch {
    // Claim completion is best-effort; ledger remains authoritative for retries.
  }
}

function escapeHtml(value) {
  return String(value == null ? '' : value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function brandName() {
  return 'Detailing Zone';
}

function customerFacingBrand() {
  return 'Cardetail1';
}

function siteUrl(_event) {
  const { trustedSiteOrigin } = require('./trusted-site-origin');
  return trustedSiteOrigin();
}

function vehicleDescription(booking) {
  const vehicles = Array.isArray(booking.vehicles) ? booking.vehicles : [];
  if (vehicles.length) {
    return vehicles.map((v) => {
      const label = [v.year, v.make || v.vehicleMake, v.model || v.vehicleModel]
        .filter(Boolean).join(' ').trim();
      return label || v.vehicleLabel || v.label || '';
    }).filter(Boolean).join('; ') || 'Vehicle on file';
  }
  return booking.vehicleLabel || booking.vehicle || booking.vehicleCategory || 'Vehicle on file';
}

function serviceDescription(booking) {
  return booking.package || booking.service || booking.serviceLabel || 'Detailing service';
}

/**
 * Per-vehicle itemization for multi-vehicle bookings, from the same shared
 * projection the Review & Submit and confirmation screens use — so a booking
 * never reaches the customer showing one vehicle and a combined package price.
 *
 * Returns null for single-vehicle bookings, which keep their existing copy.
 */
function ceramicNotice(booking) {
  if (!booking || booking.serviceFamily !== 'ceramic_coating' || !booking.ceramic) return null;
  const c = booking.ceramic;
  const lines = (Array.isArray(c.serviceLineItems) ? c.serviceLineItems : [])
    .map((line) => `${line.name}: $${Number(line.price || 0).toFixed(2)}`);
  const money = [
    ...(lines.length ? lines : [`Package: ${c.packageName || 'Ceramic Coating'}`]),
    (c.expectedDurability || c.durationMonths)
      ? `Expected durability: ${c.expectedDurability || `up to ${c.durationMonths} months`}`
      : '',
    booking.appointmentDurationMinutes ? `Appointment duration: ${booking.appointmentDurationMinutes} minutes` : '',
    booking.approvedFinalAmount != null ? `Approved total: $${Number(booking.approvedFinalAmount).toFixed(2)}` : '',
    booking.amountPaid != null ? `Amount paid: $${Number(booking.amountPaid).toFixed(2)}` : '',
    booking.depositAmount != null && booking.ceramicPaymentPlan === 'deposit'
      ? `Deposit: $${Number(booking.depositAmount).toFixed(2)}`
      : '',
    !booking.ceramicPaymentPlan
      ? (String(booking.paymentMethodPreference || '') === 'online_after_service'
        ? 'Payment: card saved now. The approved balance is charged after the service is completed. Nothing is charged to reserve.'
        : 'Payment: collected at the appointment. Nothing is charged to reserve.')
      : '',
    booking.balanceDue != null ? `Remaining balance: $${Number(booking.balanceDue).toFixed(2)}` : '',
    booking.paymentStatus ? `Payment status: ${booking.paymentStatus}` : '',
  ].filter(Boolean);
  const curing = (c.curingInstructions || []).map((line) => `- ${line}`);
  const text = ['Ceramic Coating', ...money, '', 'Curing:', ...curing];
  const html = `<p><strong>Ceramic Coating</strong></p><ul>${money.map((line) => `<li>${escapeHtml(line)}</li>`).join('')}</ul><p><strong>Curing</strong></p><ul>${(c.curingInstructions || []).map((line) => `<li>${escapeHtml(line)}</li>`).join('')}</ul>`;
  return { text, html };
}

function serviceItemization(booking) {
  const { items } = lineItems.projectBooking(booking);
  if (items.length <= 1) return null;
  return {
    items,
    text: [
      `Vehicles on this booking: ${items.length}`,
      '',
      ...lineItems.summaryTextLines(items),
    ],
    html: `<p><strong>Vehicles on this booking: ${items.length}</strong></p>\n${lineItems.summaryEmailHtml(items)}`,
  };
}

function approvedTotalLabel(booking) {
  const cents = booking.approvedCents != null
    ? Number(booking.approvedCents)
    : Math.round(Number(booking.approvedFinalAmount != null
      ? booking.approvedFinalAmount
      : (booking.totalPrice || 0)) * 100);
  if (!Number.isFinite(cents) || cents <= 0) return null;
  return `$${(cents / 100).toFixed(2)}`;
}

function arrivalWindow(booking) {
  return booking.confirmedTimeWindow
    || booking.confirmedWindow
    || booking.confirmedTime
    || booking.preferredTime
    || '';
}

/** Fields reserved for future Twilio / scheduling messages (not always SMS-emitted). */
function schedulingMessageFields(booking) {
  const b = booking || {};
  let site = null;
  try {
    site = require('./site-access').siteAccessForMessaging(b);
  } catch (_) {
    site = null;
  }
  let flexLabel = 'Exact date only';
  try {
    flexLabel = require('./schedule-flexibility').scheduleFlexibilityLabel(b.scheduleFlexibility);
  } catch (_) { /* */ }
  let preferredArrivalWindowLabel = '';
  let alternateArrivalWindowLabel = '';
  let confirmedTimeWindowLabel = '';
  try {
    const { arrivalWindowLabel } = require('./arrival-windows');
    preferredArrivalWindowLabel = arrivalWindowLabel(b.preferredArrivalWindow);
    alternateArrivalWindowLabel = arrivalWindowLabel(b.alternateArrivalWindow);
  } catch (_) { /* */ }
  confirmedTimeWindowLabel = arrivalWindow(b);
  return {
    preferredDate: b.preferredDate || '',
    preferredTime: b.preferredTime || '',
    preferredArrivalWindow: b.preferredArrivalWindow || '',
    preferredArrivalWindowLabel,
    alternatePreferredDate: b.alternatePreferredDate || null,
    alternateArrivalWindow: b.alternateArrivalWindow || null,
    alternateArrivalWindowLabel,
    confirmedDate: b.confirmedDate || '',
    confirmedTimeWindowLabel,
    arrivalWindow: arrivalWindow(b),
    scheduleFlexibility: b.scheduleFlexibility || 'exact',
    scheduleFlexibilityLabel: flexLabel,
    notes: b.notes || b.customerNote || '',
    siteAccess: site,
  };
}

function eventStateKey(eventType, booking) {
  if (eventType === EVENT_REQUEST_RECEIVED) {
    // Stable for the finalize transition — not a request-time timestamp.
    return `received:${booking.finalizedAt || booking.createdAt || '1'}`;
  }
  if (eventType === EVENT_CONFIRMED) {
    // Prefer the CAS-authored confirmationEventId / confirmedAt written once
    // by the winning confirmBookingTransition. Never invent a new timestamp here.
    if (booking.confirmationEventId) {
      return String(booking.confirmationEventId);
    }
    if (booking.confirmedAt) {
      return `confirmed:${booking.id || booking.bookingId}:${booking.confirmedAt}`;
    }
    return 'confirmed:missing_identity';
  }
  if (eventType === EVENT_ACTION_REQUIRED) {
    return actionRequiredStateKey(booking) || `action:v${booking.bookingVersion || 1}`;
  }
  if (eventType === EVENT_PAYMENT_RECEIVED) {
    // Keyed to the settlement itself, so a retried Admin click, a webhook replay
    // and a Blob/Postgres double-write all resolve to one email — while a second,
    // genuinely different payment still gets its own.
    const p = booking.__paymentEvent || {};
    const settlementRef = String(p.settlementId || p.entryId || p.providerEventId || '').trim();
    if (settlementRef) return `payment:${settlementRef}`;
    return `payment:${p.method || 'unknown'}:${p.amountCents || 0}:${p.settledCentsAfter || 0}`;
  }
  if (eventType === EVENT_DETAILS_UPDATED) {
    return `details:q${booking.quoteVersion || 0}:v${booking.bookingVersion || 0}`;
  }
  if (eventType === EVENT_CHANGE_APPROVED || eventType === EVENT_CHANGE_REJECTED) {
    // One logical decision notification per customer request id.
    const requestId = String(booking.changeRequestId || booking.__changeRequestId || '').trim();
    const decision = eventType === EVENT_CHANGE_APPROVED ? 'approved' : 'rejected';
    if (requestId) return `crdec:${requestId}:${decision}`;
    return `crdec:q${booking.quoteVersion || 0}:v${booking.bookingVersion || 0}:${decision}`;
  }
  if (eventType === EVENT_CHANGE_REQUESTED) {
    const requestId = String(booking.changeRequestId || booking.__changeRequestId || '').trim();
    if (requestId) return `change:${requestId}`;
    return `change:${booking.rescheduleRequestedAt || booking.updatedAt || booking.bookingVersion || 1}`;
  }
  if (eventType === EVENT_CANCELLATION_REQUESTED) {
    return `cancel_req:${booking.cancellationRequestedAt || booking.updatedAt || 1}`;
  }
  if (eventType === EVENT_RESCHEDULED) {
    const raw = booking.rescheduleEventId
      ? String(booking.rescheduleEventId)
      : `rescheduled:${booking.id || booking.bookingId}:${booking.confirmedDate || ''}:${arrivalWindow(booking)}`;
    // Outbox keys are [A-Za-z0-9_.:-] only. Arrival windows use an en-dash.
    return smsSafeEventPart(raw) || 'rescheduled:missing';
  }
  if (
    eventType === EVENT_CANCELLED
    || eventType === EVENT_CANCELLED_CUSTOMER
    || eventType === EVENT_CANCELLED_ADMIN
  ) {
    if (booking.cancellationEventId) return String(booking.cancellationEventId);
    return `cancelled:${booking.id || booking.bookingId}:${booking.canceledAt || booking.cancelledAt || 'missing'}`;
  }
  return `v${booking.bookingVersion || 1}`;
}

function idempotencyKey(bookingId, eventType, stateKey, channel) {
  return `${bookingId}:${eventType}:${stateKey}:${channel}`;
}

/**
 * Resend is a distinct logical event from the original booking notification.
 * The generation is server-authoritative so a terminal request_received ledger
 * entry can never suppress a legitimate resend.
 */
function resendIdempotencyKey(bookingId, resendGeneration, channel) {
  return `appointment_access.resend:${bookingId}:${resendGeneration}:${channel}`;
}

function normalizeResendGeneration(value) {
  const n = Math.floor(Number(value));
  return Number.isFinite(n) && n > 0 ? n : null;
}

function getNotificationLedger(booking) {
  const ledger = booking?.transactionalNotifications;
  return ledger && typeof ledger === 'object' ? { ...ledger } : {};
}

function channelAlreadySent(ledger, key) {
  const entry = ledger[key];
  return entry && (entry.status === 'accepted' || entry.status === 'sent' || entry.status === 'delivered');
}

function channelTerminal(ledger, key) {
  const entry = ledger[key];
  // accepted/sent/delivered/suppressed are terminal for enqueue idempotency.
  // F5: ambiguous is terminal too (gate on or off): never re-sent from here.
  // failed remains retryable.
  return entry && (
    entry.status === 'accepted'
    || entry.status === 'sent'
    || entry.status === 'delivered'
    || entry.status === 'suppressed'
    || entry.status === 'ambiguous'
  );
}

function channelAmbiguous(ledger, key) {
  const entry = ledger[key];
  return !!(entry && (entry.status === 'ambiguous' || entry.ambiguous === true));
}

function markChannelResult(ledger, key, result) {
  const now = new Date().toISOString();
  const next = { ...ledger };
  if (result && (result.accepted === true || result.queued === true)) {
    next[key] = { status: 'accepted', at: now, reason: null, outboxId: result.outboxId || null };
  } else if (result && result.sent === true) {
    next[key] = { status: 'sent', at: now, reason: null, providerId: result.providerId || null };
  } else if (result && result.ambiguous) {
    // F5: stored as 'suppressed' (final for every release, also the one before
    // F5) with ambiguous: true, so no release re-sends it; shown as ambiguous.
    next[key] = { status: 'suppressed', ambiguous: true, at: now, reason: result.reason || 'delivery_unknown', deliveryId: result.deliveryId || null };
  } else if (result && result.pending) {
    next[key] = { status: 'pending', at: now, reason: result.reason || 'in_flight' };
  } else if (result && result.permanent) {
    next[key] = { status: 'failed', at: now, reason: result.reason || 'send_failed', retryable: false };
  } else if (result && result.skipped) {
    next[key] = { status: 'suppressed', at: now, reason: result.reason || 'skipped' };
  } else {
    next[key] = {
      status: 'failed',
      at: now,
      reason: (result && result.reason) || 'send_failed',
      retryable: true,
    };
  }
  return next;
}

function customerTransactionalSmsEnabled(env = process.env) {
  return enabled(env.CUSTOMER_TRANSACTIONAL_SMS_ENABLED)
    && smsOutboxPolicy(env).ok;
}

function resendEmailConfigured() {
  return !!String(process.env.RESEND_API_KEY || '').trim();
}

function buildEmailContent(eventType, booking, accessUrl) {
  const name = [booking.firstName, booking.lastName].filter(Boolean).join(' ').trim() || 'there';
  const first = escapeHtml(name.split(/\s+/)[0] || 'there');
  const safeName = escapeHtml(name);
  const service = escapeHtml(serviceDescription(booking));
  const vehicle = escapeHtml(vehicleDescription(booking));
  const date = escapeHtml(booking.confirmedDate || booking.preferredDate || '—');
  const window = escapeHtml(arrivalWindow(booking) || '—');
  const total = approvedTotalLabel(booking);
  const status = escapeHtml(customerFacingStatusLabel(booking));
  const link = escapeHtml(accessUrl);
  const brand = escapeHtml(brandName());
  const itemization = serviceItemization(booking);

  if (eventType === EVENT_REQUEST_RECEIVED) {
    const subject = 'We received your detailing request';
    const cta = 'View Booking Status';
    const text = [
      `Hi ${name.split(/\s+/)[0] || 'there'},`,
      '',
      `We received your booking request. It is currently under review.`,
      'This is not yet a confirmed appointment.',
      '',
      ...(itemization ? itemization.text : [
        `Requested service: ${serviceDescription(booking)}`,
        `Vehicle: ${vehicleDescription(booking)}`,
      ]),
      '',
      `Preferred date: ${booking.preferredDate || '—'}`,
      '',
      ...(ceramicNotice(booking) ? ceramicNotice(booking).text : []),
      '',
      `${cta}:`,
      accessUrl,
      '',
      'This secure link opens your Customer Portal appointment.',
      '',
      brandName(),
      siteUrl(),
    ].join('\n');
    const html = `<!doctype html><html><body style="font-family:Arial,sans-serif;line-height:1.5;color:#111;max-width:560px;margin:0 auto;padding:20px">
<p>Hi ${first},</p>
<p>We received your booking request. It is currently under review.</p>
<p><strong>This is not yet a confirmed appointment.</strong></p>
${itemization ? itemization.html : ''}
${ceramicNotice(booking) ? ceramicNotice(booking).html : ''}
<ul>
${itemization ? '' : `<li>Service: ${service}</li>
<li>Vehicle: ${vehicle}</li>
`}<li>Preferred date: ${escapeHtml(booking.preferredDate || '—')}</li>
<li>Status: ${status}</li>
</ul>
<p><a href="${link}" style="display:inline-block;background:#0b3d2e;color:#fff;text-decoration:none;padding:12px 18px;border-radius:6px">${escapeHtml(cta)}</a></p>
<p style="font-size:13px;color:#555">If the button does not work, open:<br>${link}</p>
<p>${brand}</p>
</body></html>`;
    return { subject, text, html, cta };
  }

  if (eventType === EVENT_CONFIRMED) {
    const subject = 'Your detailing appointment is confirmed';
    const cta = 'View Confirmed Appointment';
    const textLines = [
      `Hi ${name.split(/\s+/)[0] || 'there'},`,
      '',
      'Your appointment is confirmed.',
      '',
      `Date: ${booking.confirmedDate || booking.preferredDate || '—'}`,
      `Arrival window: ${arrivalWindow(booking) || '—'}`,
      ...(itemization ? ['', ...itemization.text, ''] : [
        `Vehicle: ${vehicleDescription(booking)}`,
        `Service: ${serviceDescription(booking)}`,
      ]),
    ];
    if (total) textLines.push(`Approved total: ${total}`);
    if (ceramicNotice(booking)) textLines.push('', ...ceramicNotice(booking).text);
    textLines.push('', `${cta}:`, accessUrl, '', brandName(), siteUrl());
    const text = textLines.join('\n');
    const html = `<!doctype html><html><body style="font-family:Arial,sans-serif;line-height:1.5;color:#111;max-width:560px;margin:0 auto;padding:20px">
<p>Hi ${first},</p>
<p><strong>Your appointment is confirmed.</strong></p>
<ul>
<li>Date: ${date}</li>
<li>Arrival window: ${window}</li>
${itemization ? '' : `<li>Vehicle: ${vehicle}</li>
<li>Service: ${service}</li>
`}${total ? `<li>Approved total: ${escapeHtml(total)}</li>` : ''}
</ul>
${itemization ? itemization.html : ''}
${ceramicNotice(booking) ? ceramicNotice(booking).html : ''}
<p><a href="${link}" style="display:inline-block;background:#0b3d2e;color:#fff;text-decoration:none;padding:12px 18px;border-radius:6px">${escapeHtml(cta)}</a></p>
<p style="font-size:13px;color:#555">If the button does not work, open:<br>${link}</p>
<p>${brand}</p>
</body></html>`;
    return { subject, text, html, cta };
  }

  if (eventType === EVENT_CHANGE_REQUESTED) {
    const requestedDate = escapeHtml(booking.rescheduleRequestedDate || booking.preferredDate || '—');
    const requestedTime = escapeHtml(booking.rescheduleRequestedTime || booking.preferredTime || '');
    const subject = 'We received your appointment change request';
    const cta = 'View Appointment';
    const text = [
      `Hi ${name.split(/\s+/)[0] || 'there'},`,
      '',
      'We received your request to change your appointment.',
      'Your current appointment remains unchanged until the new time is confirmed.',
      '',
      `Current date: ${booking.confirmedDate || booking.preferredDate || '—'}`,
      `Current arrival window: ${arrivalWindow(booking) || '—'}`,
      `Requested date: ${booking.rescheduleRequestedDate || '—'}`,
      booking.rescheduleRequestedTime ? `Requested time: ${booking.rescheduleRequestedTime}` : '',
      '',
      customerFacingBrand(),
      siteUrl(),
    ].filter((line, idx, arr) => line !== '' || arr[idx - 1] !== '').join('\n');
    const html = `<!doctype html><html><body style="font-family:Arial,sans-serif;line-height:1.5;color:#111;max-width:560px;margin:0 auto;padding:20px">
<p>Hi ${first},</p>
<p>We received your request to change your appointment.</p>
<p><strong>Your current appointment remains unchanged until the new time is confirmed.</strong></p>
<ul>
<li>Current date: ${date}</li>
<li>Current arrival window: ${window}</li>
<li>Requested date: ${requestedDate}</li>
${requestedTime ? `<li>Requested time: ${requestedTime}</li>` : ''}
</ul>
${link ? `<p><a href="${link}" style="display:inline-block;background:#0b3d2e;color:#fff;text-decoration:none;padding:12px 18px;border-radius:6px">${escapeHtml(cta)}</a></p>` : ''}
<p>${escapeHtml(customerFacingBrand())}</p>
</body></html>`;
    return { subject, text, html, cta };
  }

  if (eventType === EVENT_CANCELLATION_REQUESTED) {
    const subject = 'We received your cancellation request';
    const cta = 'View Appointment';
    const text = [
      `Hi ${name.split(/\s+/)[0] || 'there'},`,
      '',
      'We received your cancellation request.',
      'Your appointment remains scheduled until it is confirmed canceled.',
      '',
      `Current date: ${booking.confirmedDate || booking.preferredDate || '—'}`,
      `Arrival window: ${arrivalWindow(booking) || '—'}`,
      '',
      customerFacingBrand(),
      siteUrl(),
    ].join('\n');
    const html = `<!doctype html><html><body style="font-family:Arial,sans-serif;line-height:1.5;color:#111;max-width:560px;margin:0 auto;padding:20px">
<p>Hi ${first},</p>
<p>We received your cancellation request.</p>
<p><strong>Your appointment remains scheduled until it is confirmed canceled.</strong></p>
<ul>
<li>Current date: ${date}</li>
<li>Arrival window: ${window}</li>
</ul>
${link ? `<p><a href="${link}" style="display:inline-block;background:#0b3d2e;color:#fff;text-decoration:none;padding:12px 18px;border-radius:6px">${escapeHtml(cta)}</a></p>` : ''}
<p>${escapeHtml(customerFacingBrand())}</p>
</body></html>`;
    return { subject, text, html, cta };
  }

  if (eventType === EVENT_RESCHEDULED) {
    const previous = escapeHtml(booking.previousConfirmedDate || '');
    const subject = 'Your appointment has been rescheduled';
    const cta = 'View Appointment';
    const textLines = [
      `Hi ${name.split(/\s+/)[0] || 'there'},`,
      '',
      'Your appointment has been rescheduled.',
      '',
      `New date: ${booking.confirmedDate || booking.preferredDate || '—'}`,
      `New arrival window: ${arrivalWindow(booking) || '—'}`,
    ];
    if (booking.previousConfirmedDate) {
      textLines.push(`Previous date: ${booking.previousConfirmedDate}`);
    }
    textLines.push('', customerFacingBrand(), siteUrl());
    const html = `<!doctype html><html><body style="font-family:Arial,sans-serif;line-height:1.5;color:#111;max-width:560px;margin:0 auto;padding:20px">
<p>Hi ${first},</p>
<p><strong>Your appointment has been rescheduled.</strong></p>
<ul>
<li>New date: ${date}</li>
<li>New arrival window: ${window}</li>
${previous ? `<li>Previous date: ${previous}</li>` : ''}
</ul>
${link ? `<p><a href="${link}" style="display:inline-block;background:#0b3d2e;color:#fff;text-decoration:none;padding:12px 18px;border-radius:6px">${escapeHtml(cta)}</a></p>` : ''}
<p>${escapeHtml(customerFacingBrand())}</p>
</body></html>`;
    return { subject, text: textLines.join('\n'), html, cta };
  }

  if (
    eventType === EVENT_CANCELLED
    || eventType === EVENT_CANCELLED_CUSTOMER
    || eventType === EVENT_CANCELLED_ADMIN
  ) {
    const subject = 'Your appointment has been canceled';
    const cta = 'View Appointment';
    const text = [
      `Hi ${name.split(/\s+/)[0] || 'there'},`,
      '',
      `Your appointment for ${booking.confirmedDate || booking.preferredDate || 'the scheduled date'} has been canceled.`,
      '',
      customerFacingBrand(),
      siteUrl(),
    ].join('\n');
    const html = `<!doctype html><html><body style="font-family:Arial,sans-serif;line-height:1.5;color:#111;max-width:560px;margin:0 auto;padding:20px">
<p>Hi ${first},</p>
<p><strong>Your appointment for ${date} has been canceled.</strong></p>
${link ? `<p><a href="${link}" style="display:inline-block;background:#0b3d2e;color:#fff;text-decoration:none;padding:12px 18px;border-radius:6px">${escapeHtml(cta)}</a></p>` : ''}
<p>${escapeHtml(customerFacingBrand())}</p>
</body></html>`;
    return { subject, text, html, cta };
  }

  if (eventType === EVENT_PAYMENT_RECEIVED) {
    return buildPaymentReceivedEmail(booking, accessUrl);
  }

  if (eventType === EVENT_DETAILS_UPDATED) {
    const subject = 'Your appointment details were updated';
    const cta = 'View Appointment';
    const text = [
      `Hi ${name.split(/\s+/)[0] || 'there'},`,
      '',
      'Your appointment details were updated (package, vehicle, or add-ons).',
      `Date: ${booking.confirmedDate || booking.preferredDate || '—'}`,
      `Arrival window: ${arrivalWindow(booking) || '—'}`,
      total ? `Updated total: ${total}` : '',
      '',
      `${cta}:`,
      accessUrl,
      '',
      brandName(),
      siteUrl(),
    ].filter((line, idx, arr) => line !== '' || arr[idx - 1] !== '').join('\n');
    const html = `<!doctype html><html><body style="font-family:Arial,sans-serif;line-height:1.5;color:#111;max-width:560px;margin:0 auto;padding:20px">
<p>Hi ${first},</p>
<p><strong>Your appointment details were updated.</strong></p>
<p>Package, vehicle, or add-on changes are on your appointment. Open the link for the current services.</p>
<ul>
<li>Date: ${date}</li>
<li>Arrival window: ${window}</li>
${total ? `<li>Updated total: ${escapeHtml(total)}</li>` : ''}
</ul>
${link ? `<p><a href="${link}" style="display:inline-block;background:#0b3d2e;color:#fff;text-decoration:none;padding:12px 18px;border-radius:6px">${escapeHtml(cta)}</a></p>
<p style="font-size:13px;color:#555">If the button does not work, open:<br>${link}</p>` : ''}
<p>${brand}</p>
</body></html>`;
    return { subject, text, html, cta };
  }

  if (eventType === EVENT_CHANGE_APPROVED) {
    const pkg = String(
      booking.__approvedPackageName
      || booking.package
      || booking.service
      || serviceDescription(booking)
      || ''
    ).trim();
    const addon = String(booking.__approvedAddOnLabel || '').trim();
    const subject = 'Your Cardetail1 change was approved';
    const cta = 'Open My Garage';
    const textLines = [
      `Hi ${name.split(/\s+/)[0] || 'there'},`,
      '',
      'Your Cardetail1 change was approved.',
      '',
    ];
    if (addon) textLines.push(`Add-on: ${addon}`);
    if (pkg) textLines.push(`Package: ${pkg}`);
    if (total) textLines.push(`Updated total: ${total}`);
    textLines.push(
      '',
      'Your appointment remains scheduled as planned.',
      '',
      `${cta}:`,
      accessUrl,
      '',
      brandName(),
      siteUrl(),
    );
    const html = `<!doctype html><html><body style="font-family:Arial,sans-serif;line-height:1.5;color:#111;max-width:560px;margin:0 auto;padding:20px">
<p>Hi ${first},</p>
<p><strong>Your Cardetail1 change was approved.</strong></p>
<ul>
${addon ? `<li>Add-on: ${escapeHtml(addon)}</li>` : ''}
${pkg ? `<li>Package: ${escapeHtml(pkg)}</li>` : ''}
${total ? `<li>Updated total: ${escapeHtml(total)}</li>` : ''}
</ul>
<p>Your appointment remains scheduled as planned.</p>
${link ? `<p><a href="${link}" style="display:inline-block;background:#0b3d2e;color:#fff;text-decoration:none;padding:12px 18px;border-radius:6px">${escapeHtml(cta)}</a></p>
<p style="font-size:13px;color:#555">If the button does not work, open:<br>${link}</p>` : ''}
<p>${brand}</p>
</body></html>`;
    return { subject, text: textLines.join('\n'), html, cta };
  }

  if (eventType === EVENT_CHANGE_REJECTED) {
    const pkg = String(
      booking.__currentPackageName
      || booking.package
      || booking.service
      || serviceDescription(booking)
      || ''
    ).trim();
    const subject = 'Your requested change was not approved';
    const cta = 'Open My Garage';
    const textLines = [
      `Hi ${name.split(/\s+/)[0] || 'there'},`,
      '',
      "Your requested change wasn't approved.",
      'Your current booking remains unchanged.',
      '',
    ];
    if (pkg) textLines.push(`Current package: ${pkg}`);
    if (total) textLines.push(`Current total: ${total}`);
    textLines.push('', `${cta}:`, accessUrl, '', brandName(), siteUrl());
    const html = `<!doctype html><html><body style="font-family:Arial,sans-serif;line-height:1.5;color:#111;max-width:560px;margin:0 auto;padding:20px">
<p>Hi ${first},</p>
<p><strong>Your requested change wasn't approved.</strong></p>
<p>Your current booking remains unchanged.</p>
<ul>
${pkg ? `<li>Current package: ${escapeHtml(pkg)}</li>` : ''}
${total ? `<li>Current total: ${escapeHtml(total)}</li>` : ''}
</ul>
${link ? `<p><a href="${link}" style="display:inline-block;background:#0b3d2e;color:#fff;text-decoration:none;padding:12px 18px;border-radius:6px">${escapeHtml(cta)}</a></p>
<p style="font-size:13px;color:#555">If the button does not work, open:<br>${link}</p>` : ''}
<p>${brand}</p>
</body></html>`;
    return { subject, text: textLines.join('\n'), html, cta };
  }

  // customer_action_required
  const subject = 'Action needed for your detailing appointment';
  const cta = 'Review Appointment';
  const text = [
    `Hi ${name.split(/\s+/)[0] || 'there'},`,
    '',
    'Action is needed for your detailing appointment.',
    `Current status: ${customerFacingStatusLabel(booking)}`,
    '',
    `${cta}:`,
    accessUrl,
    '',
    brandName(),
    siteUrl(),
  ].join('\n');
  const html = `<!doctype html><html><body style="font-family:Arial,sans-serif;line-height:1.5;color:#111;max-width:560px;margin:0 auto;padding:20px">
<p>Hi ${first},</p>
<p>Action is needed for your detailing appointment.</p>
<p>Current status: <strong>${status}</strong></p>
<p>Hi ${safeName}, please review your appointment for any required payment, schedule confirmation, or missing information.</p>
<p><a href="${link}" style="display:inline-block;background:#0b3d2e;color:#fff;text-decoration:none;padding:12px 18px;border-radius:6px">${escapeHtml(cta)}</a></p>
<p style="font-size:13px;color:#555">If the button does not work, open:<br>${link}</p>
<p>${brand}</p>
</body></html>`;
  return { subject, text, html, cta };
}

const PAYMENT_METHOD_LABELS = Object.freeze({
  cash: 'Cash',
  card: 'Card',
  card_on_site: 'Card',
  online: 'Card',
  stripe: 'Card',
});

function money(cents) {
  return `$${(Math.max(0, Math.round(Number(cents) || 0)) / 100).toFixed(2)}`;
}

/**
 * Payment confirmation. Strictly transactional: what was received, against what
 * total, what is left, and where the receipt is. No offers, no upsell, no
 * "while you're here" — a receipt email that sells is not a receipt.
 */
function buildPaymentReceivedEmail(booking, accessUrl) {
  const p = (booking && booking.__paymentEvent) || {};
  const name = [booking.firstName, booking.lastName].filter(Boolean).join(' ').trim() || 'there';
  const first = name.split(/\s+/)[0] || 'there';
  const reference = String(booking.id || booking.bookingId || '');
  const methodKey = String(p.method || '').toLowerCase();
  const methodLabel = PAYMENT_METHOD_LABELS[methodKey] || 'Card';
  const amount = money(p.amountCents);
  const total = money(p.approvedCents);
  const remaining = money(p.remainingCents);
  const recordedAt = String(p.recordedAt || new Date().toISOString()).slice(0, 10);
  const receiptUrl = String(p.receiptUrl || '').trim();
  const fullyPaid = Math.max(0, Math.round(Number(p.remainingCents) || 0)) === 0;
  const thanks = 'Cardetail1 is a registered DBA of Detailing Zone L.L.C.';

  const subject = 'Payment received for your Cardetail1 appointment';
  const cta = 'View your appointment';

  const textLines = [
    `Hi ${first},`,
    '',
    `We have recorded your payment for booking ${reference}.`,
    '',
    `Booking reference: ${reference}`,
    `Amount received: ${amount}`,
    `Payment method: ${methodLabel}`,
    `Total: ${total}`,
    `Remaining balance: ${remaining}`,
    `Date recorded: ${recordedAt}`,
  ];
  if (!fullyPaid) {
    textLines.push('', `A balance of ${remaining} is still outstanding on this appointment.`);
  }
  if (receiptUrl) textLines.push('', `Receipt: ${receiptUrl}`);
  if (accessUrl) textLines.push('', `${cta}:`, accessUrl);
  textLines.push('', thanks, customerFacingBrand(), siteUrl());

  const link = escapeHtml(accessUrl || '');
  const html = `<!doctype html><html><body style="font-family:Arial,sans-serif;line-height:1.5;color:#111;max-width:560px;margin:0 auto;padding:20px">
<p>Hi ${escapeHtml(first)},</p>
<p><strong>We have recorded your payment.</strong></p>
<ul>
<li>Booking reference: ${escapeHtml(reference)}</li>
<li>Amount received: ${escapeHtml(amount)}</li>
<li>Payment method: ${escapeHtml(methodLabel)}</li>
<li>Total: ${escapeHtml(total)}</li>
<li>Remaining balance: ${escapeHtml(remaining)}</li>
<li>Date recorded: ${escapeHtml(recordedAt)}</li>
</ul>
${fullyPaid ? '' : `<p>A balance of ${escapeHtml(remaining)} is still outstanding on this appointment.</p>`}
${receiptUrl ? `<p><a href="${escapeHtml(receiptUrl)}">View your receipt</a></p>` : ''}
${accessUrl ? `<p><a href="${link}" style="display:inline-block;background:#0b3d2e;color:#fff;text-decoration:none;padding:12px 18px;border-radius:6px">${escapeHtml(cta)}</a></p>
<p style="font-size:13px;color:#555">If the button does not work, open:<br>${link}</p>` : ''}
<p>${escapeHtml(thanks)}</p>
<p>${escapeHtml(customerFacingBrand())}</p>
</body></html>`;

  return { subject, text: textLines.join('\n'), html, cta };
}

function buildSmsBody(eventType, booking, accessUrl) {
  const key = (
    eventType === 'booking.cancelled.customer'
    || eventType === 'booking.cancelled.admin'
    || eventType === 'booking.cancelled'
  ) ? 'booking.cancelled' : eventType;
  const rendered = renderSmsTemplate(key, bookingTemplateData(key, booking, accessUrl));
  if (!rendered.ok) return '';
  const ceramic = ceramicNotice(booking);
  if (!ceramic) return rendered.body;
  const extra = [
    booking.ceramic?.packageName,
    !booking.ceramicPaymentPlan
      ? (String(booking.paymentMethodPreference || '') === 'online_after_service'
        ? 'Card charged after service.'
        : 'Pay at the appointment.')
      : '',
    booking.balanceDue != null ? `Balance due $${Number(booking.balanceDue).toFixed(2)}` : '',
    'Keep dry 12h. No wash for 7 days. Coating does not repair paint.',
  ].filter(Boolean).join(' ');
  return `${rendered.body} ${extra}`.trim();
}

/**
 * F5: transactional e-mail dispatcher. With CD1_NOTIFICATION_DELIVERY_STATE on,
 * the send is tracked in NotificationDelivery with Resend's Idempotency-Key
 * (msg.idempotencyKey required); off, the legacy untracked call is used.
 */
async function sendTransactionalEmail(msg = {}, opts = {}) {
  const env = opts.env || process.env;
  if (require('./notification-delivery-state').deliveryStateEnabled(env)) {
    return require('./email-delivery').sendTrackedEmail(msg, { prisma: opts.prisma, env });
  }
  return sendResendEmail(msg);
}

function claimStatusFor(result) {
  if (!result) return 'failed';
  if (result.sent) return 'sent';
  if (result.ambiguous) return 'suppressed'; // final for every release; see markChannelResult
  if (result.skipped) return 'suppressed';
  return 'failed';
}

async function sendResendEmail({ to, subject, text, html }) {
  const { RESEND_API_KEY, RESEND_FROM, ADMIN_EMAIL } = process.env;
  if (!RESEND_API_KEY) return { sent: false, skipped: true, reason: 'email_not_configured' };
  if (!to) return { sent: false, skipped: true, reason: 'no_customer_email' };
  try {
    const res = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${RESEND_API_KEY}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        from: RESEND_FROM || 'Cardetail1 <onboarding@resend.dev>',
        to: [to],
        subject,
        text,
        html,
        reply_to: ADMIN_EMAIL || undefined,
      }),
    });
    if (!res.ok) {
      const err = await res.text().catch(() => '');
      return { sent: false, reason: `resend_${res.status}`, detail: String(err).slice(0, 120) };
    }
    const body = await res.json().catch(() => ({}));
    return { sent: true, providerId: body.id || null };
  } catch (e) {
    return { sent: false, reason: 'email_send_error', detail: e.message };
  }
}

/**
 * Separate SMS consent authority from private /a?t= access authority.
 * - consent false → no customer SMS
 * - consent true + dest matches account verified phone → access SMS (with /a?t=)
 * - consent true + dest mismatch → safe confirmation SMS (no private link)
 * Never mutates account verified phone.
 */
function resolveCustomerBookingSmsPlan({
  booking,
  toE164,
  verifiedPhoneE164,
  eventType,
  accessUrl = '',
} = {}) {
  if (!bookingSmsConsentGranted(booking)) {
    return { send: false, reason: 'booking_sms_consent_required' };
  }
  return planForConsentedBooking({ booking, toE164, verifiedPhoneE164, eventType, accessUrl });
}

/**
 * Owner-recorded verbal consent (CRM bookings, gated off by default). Same
 * private-link rule as the checkbox: /a?t= only when the account's verified
 * phone is the destination; otherwise a summary without the link. Verbal
 * consent never counts as phone verification.
 */
function resolveVerbalConsentSmsPlan({ booking, toE164, verifiedPhoneE164, eventType, accessUrl = '', env } = {}) {
  if (!verbalSmsConsentGranted(booking, env || process.env)) {
    return { send: false, reason: 'booking_sms_consent_required' };
  }
  return planForConsentedBooking({ booking, toE164, verifiedPhoneE164, eventType, accessUrl });
}

function planForConsentedBooking({ booking, toE164, verifiedPhoneE164, eventType, accessUrl = '' }) {
  const dest = normalizeUsPhoneE164(toE164 || booking.phone || booking.customerPhone || '');
  if (!dest) {
    return { send: false, reason: 'invalid_sms_recipient' };
  }
  const bookingPhone = normalizeUsPhoneE164(booking.phone || booking.customerPhone || '');
  if (!bookingPhone || bookingPhone !== dest) {
    return { send: false, reason: 'consent_phone_mismatch' };
  }
  const verified = normalizeUsPhoneE164(verifiedPhoneE164 || '');
  const accessAuthorized = !!(verified && verified === dest);
  const templateKey = smsTemplateKeyForEvent(eventType);
  const includeAccessUrl = accessAuthorized
    && !isAppointmentCancelled(booking)
    && eventType !== EVENT_CANCELLED
    && eventType !== EVENT_CANCELLED_CUSTOMER
    && eventType !== EVENT_CANCELLED_ADMIN;
  // Safe-confirmation (useful summary, no private link) is only for the
  // initial booking-created event when /a?t= is not authorized.
  if (!accessAuthorized && eventType === EVENT_REQUEST_RECEIVED) {
    return {
      send: true,
      mode: 'safe_confirmation',
      includeAccessUrl: false,
      accessAuthorized: false,
      templateKey: TEMPLATE_KEYS.SAFE_CONFIRMATION,
      templateData: bookingTemplateData(TEMPLATE_KEYS.SAFE_CONFIRMATION, booking, ''),
      toE164: dest,
    };
  }
  return {
    send: true,
    mode: includeAccessUrl ? 'with_access' : 'lifecycle_no_link',
    includeAccessUrl,
    accessAuthorized,
    templateKey,
    templateData: bookingTemplateData(templateKey, booking, includeAccessUrl ? (accessUrl || '') : ''),
    toE164: dest,
  };
}

const ASSISTED_BOOKING_CHANNELS = new Set(['crm_assisted', 'crm_assisted_direct']);

/** Owner-entered (CRM) booking linked to a CustomerAccount. */
function assistedAccountConsentEligible(booking, customerAccountId) {
  return !!(booking
    && ASSISTED_BOOKING_CHANNELS.has(String(booking.bookingChannel || ''))
    && (customerAccountId || booking.customerAccountId));
}

/**
 * Account-consent SMS plan (CRM-assisted bookings only). The destination must
 * be the account's verified phone and the booking phone; the private link is
 * included only then (it always is here, unless cancelled). Consent itself is
 * decided by enqueueSms → assertCustomerSmsConsent.
 */
function resolveAccountConsentSmsPlan({ booking, toE164, verifiedPhoneE164, eventType, accessUrl = '' } = {}) {
  const dest = normalizeUsPhoneE164(toE164 || booking.phone || booking.customerPhone || '');
  if (!dest) return { send: false, reason: 'invalid_sms_recipient' };
  const bookingPhone = normalizeUsPhoneE164(booking.phone || booking.customerPhone || '');
  if (!bookingPhone || bookingPhone !== dest) return { send: false, reason: 'consent_phone_mismatch' };
  const verified = normalizeUsPhoneE164(verifiedPhoneE164 || '');
  if (!verified || verified !== dest) return { send: false, reason: 'verified_phone_mismatch' };
  const templateKey = smsTemplateKeyForEvent(eventType);
  const includeAccessUrl = !isAppointmentCancelled(booking)
    && eventType !== EVENT_CANCELLED
    && eventType !== EVENT_CANCELLED_CUSTOMER
    && eventType !== EVENT_CANCELLED_ADMIN;
  return {
    send: true,
    mode: includeAccessUrl ? 'with_access' : 'lifecycle_no_link',
    includeAccessUrl,
    accessAuthorized: true,
    templateKey,
    templateData: bookingTemplateData(templateKey, booking, includeAccessUrl ? (accessUrl || '') : ''),
    toE164: dest,
  };
}

function smsTemplateKeyForEvent(eventType) {
  if (
    eventType === EVENT_CANCELLED
    || eventType === EVENT_CANCELLED_CUSTOMER
    || eventType === EVENT_CANCELLED_ADMIN
  ) {
    return TEMPLATE_KEYS.CANCELLED;
  }
  return eventType;
}

async function sendCustomerSms(toE164, _body, metadata = {}) {
  if (!customerTransactionalSmsEnabled(metadata.env || process.env)) {
    return { sent: false, skipped: true, reason: 'customer_sms_not_enabled' };
  }
  if (!toE164) return { sent: false, skipped: true, reason: 'no_customer_phone' };
  const bookingConsent = bookingSmsConsentGranted(metadata.booking);
  const verbalConsent = !bookingConsent && verbalSmsConsentGranted(metadata.booking, metadata.env || process.env);
  // CRM-assisted bookings have no checkout checkbox (the owner entered them):
  // they never get booking-checkbox consent. They may use the customer's own
  // existing account-level consent instead, which enqueueSms re-checks
  // (account active, verified phone = destination, consent granted, no STOP).
  const accountConsentPath = !bookingConsent && !verbalConsent && assistedAccountConsentEligible(metadata.booking, metadata.customerAccountId);
  if (!bookingConsent && !verbalConsent && !accountConsentPath) {
    return { sent: false, skipped: true, reason: 'booking_sms_consent_required' };
  }
  const verifiedPhoneE164 = metadata.verifiedPhoneE164 !== undefined
    ? metadata.verifiedPhoneE164
    : await loadAccountVerifiedPhoneE164(metadata.customerAccountId, { prisma: metadata.prisma });
  const plan = verbalConsent
    ? resolveVerbalConsentSmsPlan({
      booking: metadata.booking,
      toE164,
      verifiedPhoneE164,
      eventType: metadata.eventType,
      accessUrl: metadata.accessUrl || '',
      env: metadata.env,
    })
    : accountConsentPath
    ? resolveAccountConsentSmsPlan({
      booking: metadata.booking,
      toE164,
      verifiedPhoneE164,
      eventType: metadata.eventType,
      accessUrl: metadata.accessUrl || '',
    })
    : resolveCustomerBookingSmsPlan({
      booking: metadata.booking,
      toE164,
      verifiedPhoneE164,
      eventType: metadata.eventType,
      accessUrl: metadata.accessUrl || '',
    });
  if (!plan.send) {
    return { sent: false, skipped: true, reason: plan.reason };
  }
  const queued = await enqueueSms({
    idempotencyKey: smsSafeIdempotencyKey(metadata.idempotencyKey),
    audience: 'customer',
    customerAccountId: metadata.customerAccountId || null,
    bookingId: metadata.bookingId,
    booking: metadata.booking || null,
    toE164: plan.toE164,
    templateKey: plan.templateKey,
    templateData: plan.templateData,
  }, { prisma: metadata.prisma, env: metadata.env });
  if (!queued.ok) return { sent: false, reason: queued.error || 'sms_outbox_failed' };
  if (!queued.queued) return { sent: false, skipped: true, reason: queued.reason || 'sms_not_queued' };
  return {
    sent: false,
    accepted: true,
    queued: true,
    idempotent: !!queued.idempotent,
    outboxId: queued.outbox?.id || null,
    smsMode: plan.mode,
    accessLinkIncluded: plan.includeAccessUrl === true,
    templateKey: plan.templateKey,
  };
}

async function resolveCustomerAccountForBooking(booking, opts = {}) {
  const secureIdentity = require('./appointment-booking-linkage').identityLinkEnabled();
  try {
    const { resolveOrCreateCustomerAccount, linkBookingToAccount } = require('./customer-account-service');
    const resolution = await resolveOrCreateCustomerAccount({
      verifiedEmail: booking.email,
      email: booking.email,
      verifiedPhone: booking.phone || booking.customerPhone,
      phone: booking.phone || booking.customerPhone,
      bookingIds: [booking.id || booking.bookingId].filter(Boolean),
      stripeCustomerId: booking.stripeCustomerId || null,
    }, {
      allowPhoneOnly: false,
      createIfMissing: true,
      trustSessionAccountId: false,
      acceptBrowserAccountId: false,
      allowNonTransactional: opts.allowNonTransactional === true,
      prisma: opts.prisma,
    });
    if (!resolution.ok || !resolution.customerAccountId) {
      return { customerAccountId: secureIdentity ? null : booking.customerAccountId || null, resolution };
    }
    if (!secureIdentity) {
      // Same two-factor contact rule as the conflict-safe link.
      const { tryGetPrisma } = require('./prisma');
      const checkPrisma = opts.prisma || tryGetPrisma();
      const owns = checkPrisma
        && await require('./appointment-booking-linkage')
          .contactBelongsToAccount(checkPrisma, booking, resolution.customerAccountId)
          .catch(() => false);
      if (!owns) return { customerAccountId: null, resolution };
    }
    const bookingId = booking.id || booking.bookingId;
    if (bookingId) {
      const { tryGetPrisma } = require('./prisma');
      const prisma = opts.prisma || tryGetPrisma();
      if (prisma) {
        const linked = await linkBookingToAccount(prisma, {
          bookingId,
          customerAccountId: resolution.customerAccountId,
        }).catch(() => null);
        if (secureIdentity && !linked?.ok) return { customerAccountId: null, resolution };
      }
    }
    return { customerAccountId: resolution.customerAccountId, resolution };
  } catch {
    return { customerAccountId: booking.customerAccountId || null, resolution: null };
  }
}

/**
 * Emit a transactional notification event. Never throws into the booking write path.
 * Returns { booking, delivery, skipped, accessToken } — caller should persist booking patch.
 */
async function emitBookingNotification(booking, eventType, opts = {}) {
  const correlationId = `ntf_${crypto.randomBytes(6).toString('hex')}`;
  try {
    const { sharedPreviewContext } = require('./preview-write-guard');
    if (sharedPreviewContext()) {
      return {
        ok: false,
        skipped: true,
        error: 'preview_writes_disabled',
        sent: false,
        correlationId,
        booking,
      };
    }
    if (!booking || !(booking.id || booking.bookingId)) {
      return { ok: false, error: 'booking_required', correlationId };
    }
    if (!LIFECYCLE_EVENTS.has(eventType)) {
      return { ok: false, error: 'unknown_event', correlationId };
    }

    const resendGenerationEarly = normalizeResendGeneration(opts.resendGeneration);
    const portalSources = new Set(['portal_access', 'appointment_access', 'my_garage']);
    if (portalSources.has(String(opts.source || '')) && !resendGenerationEarly) {
      return {
        ok: true,
        skipped: true,
        reason: 'portal_access_not_a_trigger',
        correlationId,
        booking,
      };
    }

    // Nothing asks the customer to pay while a reported incident waits for
    // admin review (e-mail and SMS both go through here).
    if (eventType === EVENT_ACTION_REQUIRED) {
      const { incidentPaymentHold } = require('./incident-payment-hold');
      if (incidentPaymentHold(booking)) {
        return { ok: true, skipped: true, reason: 'incident_pending_review', sent: false, correlationId, booking };
      }
    }

    if (eventType === EVENT_ACTION_REQUIRED && !isActionRequiredState(booking)) {
      return { ok: true, skipped: true, reason: 'not_actionable', correlationId, booking };
    }

    // Guard: never describe pending review as confirmed.
    if (eventType === EVENT_CONFIRMED) {
      const appt = String(booking.appointmentStatus || '').toLowerCase();
      const js = String(booking.jobStatus || '').toLowerCase();
      const st = String(booking.status || '').toLowerCase();
      if (!(appt === 'confirmed' || js === 'confirmed' || st === 'confirmed')) {
        return { ok: false, error: 'not_confirmed', correlationId, booking };
      }
    }
    if (eventType === EVENT_RESCHEDULED) {
      const { isAppointmentCancelled } = require('./appointment-lifecycle-state');
      if (isAppointmentCancelled(booking)) {
        return { ok: true, skipped: true, reason: 'appointment_cancelled', correlationId, booking };
      }
    }
    if (
      eventType === EVENT_CANCELLED
      || eventType === EVENT_CANCELLED_CUSTOMER
      || eventType === EVENT_CANCELLED_ADMIN
    ) {
      const { isAppointmentCancelled } = require('./appointment-lifecycle-state');
      if (!isAppointmentCancelled(booking)) {
        return { ok: false, error: 'not_cancelled', correlationId, booking };
      }
    }

    let working = { ...booking };
    const refResult = await ensureAppointmentPublicRef(working);
    working = refResult.booking;

    const account = await resolveCustomerAccountForBooking(working, opts);
    if (account.customerAccountId || require('./appointment-booking-linkage').identityLinkEnabled()) {
      working = { ...working, customerAccountId: account.customerAccountId };
    }
    if (
      eventType === EVENT_REQUEST_RECEIVED
      && account.customerAccountId
      && bookingSmsConsentGranted(working)
    ) {
      const { grantBookingSmsConsent } = require('./sms-consent-service');
      await grantBookingSmsConsent({
        customerAccountId: account.customerAccountId,
        toE164: working.phone || working.customerPhone,
        booking: working,
      }, opts);
    }

    const resendGeneration = normalizeResendGeneration(opts.resendGeneration);
    const stateKey = resendGeneration
      ? `resend:${resendGeneration}`
      : eventStateKey(eventType, working);
    const bookingId = working.id || working.bookingId;
    let ledger = getNotificationLedger(working);

    const emailKey = resendGeneration
      ? resendIdempotencyKey(bookingId, resendGeneration, 'email')
      : idempotencyKey(bookingId, eventType, stateKey, 'email');
    const smsKey = smsSafeIdempotencyKey(
      resendGeneration
        ? resendIdempotencyKey(bookingId, resendGeneration, 'sms')
        : idempotencyKey(bookingId, eventType, stateKey, 'sms')
    );
    const emailDone = channelAlreadySent(ledger, emailKey);
    const smsDone = channelAlreadySent(ledger, smsKey);
    const emailTerminal = channelTerminal(ledger, emailKey);
    const smsTerminal = channelTerminal(ledger, smsKey);

    if (emailTerminal && smsTerminal) {
      return {
        ok: true,
        skipped: true,
        reason: 'already_sent',
        correlationId,
        booking: { ...working, transactionalNotifications: ledger },
        delivery: { email: ledger[emailKey], sms: ledger[smsKey] },
      };
    }

    const phoneDigits = normalizeUsPhoneDigits(working.phone || working.customerPhone || '');
    // Do not revoke an already-emailed link when only retrying a failed SMS channel.
    // F5: an ambiguous e-mail may hold the current link; do not revoke it either.
    const supersede = !(emailDone || smsDone || channelAmbiguous(ledger, emailKey));
    let access = { token: null, accessUrl: '', expiresAt: null };
    try {
      access = await createAppointmentAccessToken({
        bookingId,
        customerAccountId: working.customerAccountId || null,
        email: working.email,
        phoneDigits: phoneDigits || null,
        eventType,
        ttlMs: ACCESS_TOKEN_TTL_MS,
        supersede,
        event: opts.event || null,
      });
    } catch (tokenErr) {
      // Access-link minting must not delay or suppress the booking-time SMS
      // decision. Email/SMS continue with an empty URL (safe confirmation
      // template when the plan does not authorize /a?t=).
      console.warn('[txn-notify] access_token_unavailable', {
        correlationId,
        error: String(tokenErr && tokenErr.message || tokenErr).slice(0, 80),
      });
    }

    const accessUrl = access.accessUrl || (access.token ? buildAccessUrl(access.token, opts.event) : '');
    const emailContent = buildEmailContent(eventType, working, accessUrl);
    const smsBody = buildSmsBody(eventType, working, accessUrl);

    const delivery = { email: null, sms: null, accessTokenExpiresAt: access.expiresAt };

    if (!emailTerminal) {
      const emailClaim = await claimChannelSend(emailKey);
      if (!emailClaim.claimed) {
        delivery.email = { sent: true, skipped: true, reason: 'claim_' + (emailClaim.reason || 'held') };
        // Do not overwrite a terminal ledger entry from a losing racer.
        if (!channelTerminal(ledger, emailKey)) {
          ledger = markChannelResult(ledger, emailKey, { skipped: true, reason: 'claim_held' });
        }
      } else if (!resendEmailConfigured()) {
        delivery.email = { sent: false, skipped: true, reason: 'email_not_configured' };
        ledger = markChannelResult(ledger, emailKey, delivery.email);
        await completeChannelClaim(emailClaim.claimKey, 'suppressed');
      } else {
        delivery.email = await sendTransactionalEmail({
          to: working.email,
          subject: emailContent.subject,
          text: emailContent.text,
          html: emailContent.html,
          idempotencyKey: emailKey,
          bookingId,
          templateKey: eventType,
          audience: 'customer',
        }, { prisma: opts.prisma, env: opts.env });
        ledger = markChannelResult(ledger, emailKey, delivery.email);
        await completeChannelClaim(emailClaim.claimKey, claimStatusFor(delivery.email));
      }
    } else {
      delivery.email = emailDone
        ? { sent: true, skipped: true, reason: 'already_sent' }
        : (channelAmbiguous(ledger, emailKey)
          ? { sent: false, skipped: true, ambiguous: true, reason: 'delivery_unknown' }
          : { sent: false, skipped: true, reason: ledger[emailKey]?.reason || 'suppressed' });
    }

    if (!smsTerminal) {
      const e164 = normalizeUsPhoneE164(working.phone || working.customerPhone || '');
      delivery.sms = await sendCustomerSms(e164, smsBody, {
        idempotencyKey: smsKey,
        customerAccountId: working.customerAccountId || null,
        bookingId,
        eventType,
        booking: working,
        accessUrl,
        prisma: opts.prisma,
        env: opts.env,
        verifiedPhoneE164: opts.verifiedPhoneE164,
      });
      ledger = markChannelResult(ledger, smsKey, delivery.sms);
    } else {
      delivery.sms = smsDone
        ? { sent: true, skipped: true, reason: 'already_sent' }
        : { sent: false, skipped: true, reason: ledger[smsKey]?.reason || 'suppressed' };
    }

    // Never log raw tokens, emails, or phones.
    console.log('[txn-notify]', {
      eventType,
      bookingIdPrefix: String(bookingId).slice(0, 12),
      correlationId,
      resendGeneration: resendGeneration || null,
      emailStatus: ledger[emailKey]?.status || null,
      smsStatus: ledger[smsKey]?.status || null,
    });

    const nextBooking = {
      ...working,
      transactionalNotifications: ledger,
      lastTransactionalNotificationAt: new Date().toISOString(),
      lastTransactionalNotificationEvent: eventType,
    };
    // Per-emit context is an argument, not booking state — never persist it.
    delete nextBooking.__paymentEvent;
    delete nextBooking.__changeRequestId;

    return {
      ok: true,
      correlationId,
      eventType,
      stateKey,
      resendGeneration: resendGeneration || null,
      accessToken: access.token,
      accessUrl,
      focusRef: working.appointmentPublicRef || null,
      delivery,
      booking: nextBooking,
    };
  } catch (e) {
    console.warn('[txn-notify] unexpected', { correlationId, error: e.message });
    return { ok: false, error: 'notify_failed', correlationId, booking };
  }
}

async function emitRequestReceived(booking, opts) {
  return emitBookingNotification(booking, EVENT_REQUEST_RECEIVED, opts);
}

async function emitConfirmed(booking, opts) {
  return emitBookingNotification(booking, EVENT_CONFIRMED, opts);
}

async function emitChangeRequested(booking, opts) {
  return emitBookingNotification(booking, EVENT_CHANGE_REQUESTED, opts);
}

async function emitCancellationRequested(booking, opts) {
  return emitBookingNotification(booking, EVENT_CANCELLATION_REQUESTED, opts);
}

async function emitRescheduled(booking, opts) {
  return emitBookingNotification(booking, EVENT_RESCHEDULED, opts);
}

async function emitCancelled(booking, opts = {}) {
  const actor = String(opts.actor || booking.cancellationActor || 'admin').toLowerCase();
  const eventType = actor === 'customer' ? EVENT_CANCELLED_CUSTOMER : EVENT_CANCELLED_ADMIN;
  return emitBookingNotification(booking, eventType, opts);
}

async function emitCustomerActionRequired(booking, opts) {
  return emitBookingNotification(booking, EVENT_ACTION_REQUIRED, opts);
}

/**
 * Payment confirmation for a recorded settlement.
 *
 * `payment` describes the settlement that just happened — it is passed through
 * as emit context and is never written to the booking. Delivery failure is
 * reported, not thrown: the money is already recorded and must not be unwound
 * because an email bounced.
 */
async function emitPaymentReceived(booking, payment = {}, opts = {}) {
  const result = await emitBookingNotification(
    { ...booking, __paymentEvent: payment },
    EVENT_PAYMENT_RECEIVED,
    opts
  );
  // Strip on every path, including the early returns and the failure path — the
  // caller persists this booking, and emit context is not booking state.
  if (result && result.booking && result.booking.__paymentEvent) {
    const { __paymentEvent, ...clean } = result.booking;
    return { ...result, booking: clean };
  }
  return result;
}

async function emitDetailsUpdated(booking, opts) {
  return emitBookingNotification(booking, EVENT_DETAILS_UPDATED, opts);
}

async function emitChangeApproved(booking, opts) {
  return emitBookingNotification(booking, EVENT_CHANGE_APPROVED, opts);
}

async function emitChangeRejected(booking, opts) {
  return emitBookingNotification(booking, EVENT_CHANGE_REJECTED, opts);
}

module.exports = {
  EVENT_REQUEST_RECEIVED,
  EVENT_CONFIRMED,
  EVENT_ACTION_REQUIRED,
  EVENT_PAYMENT_RECEIVED,
  EVENT_DETAILS_UPDATED,
  EVENT_CHANGE_REQUESTED,
  EVENT_CHANGE_APPROVED,
  EVENT_CHANGE_REJECTED,
  EVENT_CANCELLATION_REQUESTED,
  EVENT_RESCHEDULED,
  EVENT_CANCELLED,
  EVENT_CANCELLED_CUSTOMER,
  EVENT_CANCELLED_ADMIN,
  CHANNELS,
  CLAIM_STORE,
  escapeHtml,
  brandName,
  customerFacingBrand,
  vehicleDescription,
  serviceDescription,
  serviceItemization,
  arrivalWindow,
  schedulingMessageFields,
  eventStateKey,
  idempotencyKey,
  resendIdempotencyKey,
  getNotificationLedger,
  channelAlreadySent,
  channelTerminal,
  markChannelResult,
  buildEmailContent,
  buildPaymentReceivedEmail,
  buildSmsBody,
  customerTransactionalSmsEnabled,
  resolveCustomerBookingSmsPlan,
  resolveAccountConsentSmsPlan,
  resolveVerbalConsentSmsPlan,
  assistedAccountConsentEligible,
  sendCustomerSms,
  sendResendEmail,
  sendTransactionalEmail,
  claimStatusFor,
  resendEmailConfigured,
  emitBookingNotification,
  emitRequestReceived,
  emitConfirmed,
  emitChangeRequested,
  emitChangeApproved,
  emitChangeRejected,
  emitCancellationRequested,
  emitRescheduled,
  emitCancelled,
  emitCustomerActionRequired,
  emitPaymentReceived,
  emitDetailsUpdated,
  resolveCustomerAccountForBooking,
  setNotificationClaimStoreFactory,
  resetNotificationClaimStoreFactory,
  claimChannelSend,
  completeChannelClaim,
};
