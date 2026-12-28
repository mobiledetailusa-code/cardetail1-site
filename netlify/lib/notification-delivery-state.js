'use strict';

/**
 * F5 minimum: notification delivery state (gate and shared rules).
 *
 * CD1_NOTIFICATION_DELIVERY_STATE=true turns on:
 *   - SMS: the attempt identity is written before the Twilio call; a call
 *     whose outcome is unknown becomes `ambiguous` and is never sent again.
 *   - E-mail: transactional e-mails are tracked in NotificationDelivery and
 *     sent with Resend's Idempotency-Key; a retry happens only inside the
 *     documented 24-hour idempotency window, with the exact stored request.
 *   - The 180-day SmsOutbox retention step.
 *
 * Guards that hold with the gate OFF too (so turning it off never re-sends a
 * row already classified as ambiguous): no claim takes a row whose attempt
 * was started, an interrupted attempt is classified ambiguous, `ambiguous`
 * ledger and claim entries are terminal, and a status callback can bind a
 * provider id to the attempt it names.
 */

const crypto = require('crypto');

const FLAG_ENV = 'CD1_NOTIFICATION_DELIVERY_STATE';

/** Resend keeps idempotency keys for 24 hours (resend.com/docs, idempotency keys). */
const PROVIDER_IDEMPOTENCY_WINDOW_MS = 24 * 60 * 60 * 1000;
/** Automatic e-mail retries stop one hour before the provider window closes. */
const SAFE_RETRY_WINDOW_MS = 23 * 60 * 60 * 1000;
/** 180-day retention of SMS recipient and template data. */
const RETENTION_DAYS = 180;

/** Error codes the application raises before any provider request is made. */
const PRE_SUBMIT_ERROR_CODES = new Set([
  'sms_suppressed',
  'suppression_unavailable',
  'non_production_runtime_blocked',
  'twilio_sdk_unavailable',
]);

function deliveryStateEnabled(env = process.env) {
  return String((env && env[FLAG_ENV]) || '').trim().toLowerCase() === 'true';
}

function sha256(value) {
  return crypto.createHash('sha256').update(String(value)).digest('hex');
}

/**
 * Outcome of a provider call that threw.
 *   not_submitted       the application stopped before the request
 *   rejected_retryable  the provider refused it (429): nothing was created
 *   rejected            the provider refused it (other 4xx): nothing was created
 *   uncertain           5xx, timeout, network error, missing id: may exist
 */
function classifySubmitError(err) {
  const code = String((err && err.code) || '');
  if (PRE_SUBMIT_ERROR_CODES.has(code)) return 'not_submitted';
  const status = Number((err && (err.status || err.statusCode)) || 0);
  if (status === 429) return 'rejected_retryable';
  if (status >= 400 && status < 500) return 'rejected';
  return 'uncertain';
}

function backoffMs(attemptCount) {
  const attempt = Math.max(1, Number(attemptCount) || 1);
  return Math.min(60 * 60_000, 60_000 * (2 ** (attempt - 1)));
}

/**
 * Admin-facing state. Provider acceptance is never shown as delivery:
 * e-mail has no delivery signal in F5 minimum (no Resend webhook).
 */
/** Resolution written when Twilio itself reports on an ambiguous attempt. */
const PROVIDER_RESOLUTION = 'provider_reported';

/**
 * An ambiguous SMS is stored as status 'failed' + ambiguousAt (rollback
 * compatible). It stays ambiguous until Twilio reports on the attempt or the
 * owner records a resolution.
 */
function smsAmbiguousOpen(row) {
  return !!(row && row.status === 'failed' && row.ambiguousAt && !row.resolvedAt);
}

/**
 * Whether an owner action may send this SMS row again. A row that was never
 * ambiguous keeps the existing rules. An ambiguous one only after Twilio
 * reported a failure or the owner confirmed it was not received.
 */
function smsResendAllowed(row) {
  if (!row) return false;
  if (row.status === 'accepted' && row.submitStartedAt && !row.providerMessageSid) return false;
  if (!row.ambiguousAt) return true;
  if (!row.resolvedAt) return false;
  if (row.resolution === 'confirmed_not_received') return true;
  return row.resolution === PROVIDER_RESOLUTION && row.status === 'failed';
}

function smsDisplayState(row) {
  if (!row) return 'unknown';
  if (row.status === 'delivered') return 'delivered';
  if (row.resolvedAt && row.resolution !== PROVIDER_RESOLUTION) return 'resolved_manually';
  if (smsAmbiguousOpen(row)) return 'ambiguous';
  if (row.status === 'failed') return 'failed';
  if (row.status === 'sent' || row.providerMessageSid) return 'accepted_by_provider';
  return 'queued';
}

function emailDisplayState(row) {
  if (!row) return 'unknown';
  if (row.resolvedAt) return 'resolved_manually';
  if (row.status === 'accepted') return 'accepted_by_provider';
  if (row.status === 'ambiguous') return 'ambiguous';
  if (row.status === 'failed_permanent') return 'failed';
  if (row.status === 'failed_retryable') return 'retry_scheduled';
  if (row.status === 'suppressed') return 'suppressed';
  return 'queued';
}

module.exports = {
  FLAG_ENV,
  PROVIDER_IDEMPOTENCY_WINDOW_MS,
  SAFE_RETRY_WINDOW_MS,
  RETENTION_DAYS,
  PRE_SUBMIT_ERROR_CODES,
  deliveryStateEnabled,
  sha256,
  classifySubmitError,
  backoffMs,
  PROVIDER_RESOLUTION,
  smsAmbiguousOpen,
  smsResendAllowed,
  smsDisplayState,
  emailDisplayState,
};
