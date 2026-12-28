'use strict';

/**
 * F5 minimum: tracked transactional e-mail (Resend).
 *
 * One NotificationDelivery row per idempotency key. The row (with the exact
 * provider request) is written before the provider call, and every call
 * carries the same Resend Idempotency-Key. Resend keeps that key for 24 hours
 * and answers a repeat with the original result instead of sending again, so
 * a retry is automatic only inside that window (with a one-hour margin) and
 * only with the stored request, byte for byte.
 *
 * Outcomes:
 *   accepted          Resend returned an id. This is provider acceptance, not
 *                     delivery: F5 minimum has no delivery signal for e-mail.
 *   failed_retryable  Resend refused the request (429): nothing was sent.
 *   failed_permanent  Resend refused the request (other 4xx), or a refused
 *                     request could not be retried inside the window.
 *   ambiguous         5xx, timeout, network error, interrupted call or an
 *                     idempotency conflict: the e-mail may exist. Retried only
 *                     inside the window; afterwards it waits for the owner.
 *
 * A missing record at the provider is never treated as proof that nothing was
 * sent. The recipient is stored only as a hash; the stored request is removed
 * on any terminal outcome and when the window closes.
 */

const crypto = require('crypto');
const state = require('./notification-delivery-state');

const RESEND_URL = 'https://api.resend.com/emails';
const LEASE_MS = 60_000;
const REQUEST_TIMEOUT_MS = 10_000;
const MAX_ATTEMPTS = 5;
const RETRYABLE_STATUSES = ['claimed', 'failed_retryable', 'ambiguous'];

function prismaClient(override) {
  if (override) return override;
  return require('./prisma').tryGetPrisma();
}

function dbNull() {
  try {
    return require('@prisma/client').Prisma.DbNull;
  } catch {
    return null;
  }
}

function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (!value || typeof value !== 'object') return value;
  return Object.keys(value).sort().reduce((out, key) => {
    if (value[key] !== undefined && value[key] !== null) out[key] = canonical(value[key]);
    return out;
  }, {});
}

function providerKeyFor(idempotencyKey) {
  return `cd1-${state.sha256(`email:${idempotencyKey}`).slice(0, 48)}`;
}

function recipientHash(to) {
  return state.sha256(`cd1-recipient:${String(to || '').trim().toLowerCase()}`);
}

function buildRequest({ to, subject, text, html }, env = process.env) {
  return canonical({
    from: env.RESEND_FROM || 'Cardetail1 <onboarding@resend.dev>',
    to: [to],
    subject,
    text,
    html,
    reply_to: env.ADMIN_EMAIL || undefined,
  });
}

function safeKey(value) {
  const key = String(value || '').trim();
  return key.length >= 8 && key.length <= 240 ? key : '';
}

function log(action, row, extra = {}) {
  console.info('[email-delivery]', {
    action,
    deliveryId: String((row && row.id) || '').slice(0, 16) || null,
    templateKey: String((row && row.templateKey) || '').slice(0, 48) || null,
    status: String((row && row.status) || extra.status || '').slice(0, 24) || null,
    errorCode: extra.errorCode ? String(extra.errorCode).slice(0, 48) : null,
  });
}

/** Classify one Resend response or transport failure. */
function classifyResendOutcome({ status, errorName, id, transportError }) {
  if (transportError) return 'uncertain';
  if (status >= 200 && status < 300) return id ? 'accepted' : 'uncertain';
  if (status === 429) return 'rejected_retryable';
  if (status === 409) {
    // Another request with this key is in progress, or the key was already
    // used with a different body: either way an e-mail may exist.
    return errorName === 'invalid_idempotent_request' ? 'conflict' : 'uncertain';
  }
  if (status >= 400 && status < 500) return 'rejected';
  return 'uncertain';
}

function windowOpen(row, now) {
  if (!row.firstSubmitAt) return true;
  return now.getTime() < new Date(row.firstSubmitAt).getTime() + state.SAFE_RETRY_WINDOW_MS;
}

function retryAllowed(row, now) {
  return row.attemptCount < row.maxAttempts && windowOpen(row, now) && row.requestPayload != null && !row.resolvedAt;
}

function resultFor(row) {
  if (!row) return { sent: false, reason: 'delivery_state_unavailable' };
  switch (row.status) {
    case 'accepted':
      return { sent: true, providerId: row.providerMessageId || null, deliveryId: row.id };
    case 'suppressed':
      return { sent: false, skipped: true, reason: row.lastErrorCode || 'suppressed' };
    case 'failed_permanent':
      return { sent: false, permanent: true, reason: row.lastErrorCode || 'send_failed', deliveryId: row.id };
    case 'ambiguous':
      return { sent: false, ambiguous: true, reason: row.lastErrorCode || 'delivery_unknown', deliveryId: row.id };
    case 'failed_retryable':
      return { sent: false, retryable: true, reason: row.lastErrorCode || 'send_failed', deliveryId: row.id };
    default:
      return { sent: false, pending: true, reason: 'in_flight', deliveryId: row.id };
  }
}

/** Close a row whose retry is no longer allowed (window, attempts or resolution). */
async function closeRow(prisma, row, now) {
  const toAmbiguous = row.status === 'ambiguous' || row.uncertainAttempts > 0;
  const data = toAmbiguous
    ? { status: 'ambiguous', ambiguousAt: row.ambiguousAt || now, nextAttemptAt: null, requestPayload: dbNull() }
    : { status: 'failed_permanent', failedAt: now, nextAttemptAt: null, requestPayload: dbNull(),
      lastErrorCode: row.lastErrorCode || 'retry_window_closed' };
  await prisma.notificationDelivery.updateMany({ where: { id: row.id, status: row.status }, data });
  return prisma.notificationDelivery.findUnique({ where: { id: row.id } });
}

/** An attempt that started and recorded no outcome is ambiguous. */
async function classifyInterrupted(prisma, row, now) {
  const r = await prisma.notificationDelivery.updateMany({
    where: { id: row.id, status: 'submitting', leaseExpiresAt: { lt: now } },
    data: {
      status: 'ambiguous',
      ambiguousAt: now,
      uncertainAttempts: { increment: 1 },
      lastErrorCode: 'submit_interrupted',
      leaseToken: null,
      leaseExpiresAt: null,
      nextAttemptAt: now,
    },
  });
  if (r && r.count) log('interrupted_ambiguous', row);
  return prisma.notificationDelivery.findUnique({ where: { id: row.id } });
}

async function postToResend(payload, providerKey, env, fetchImpl) {
  let response;
  try {
    response = await fetchImpl(RESEND_URL, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${env.RESEND_API_KEY}`,
        'Content-Type': 'application/json',
        'Idempotency-Key': providerKey,
      },
      body: JSON.stringify(payload),
      signal: typeof AbortSignal !== 'undefined' && AbortSignal.timeout
        ? AbortSignal.timeout(REQUEST_TIMEOUT_MS)
        : undefined,
    });
  } catch (err) {
    return { transportError: true, errorCode: String((err && (err.name || err.code)) || 'network_error').slice(0, 40) };
  }
  let body = {};
  try {
    body = await response.json();
  } catch {
    body = {};
  }
  return {
    status: Number(response.status) || 0,
    id: body && typeof body.id === 'string' ? body.id : null,
    errorName: body && typeof body.name === 'string' ? body.name : null,
  };
}

/**
 * Submit the stored request once, under a lease. The lease, attempt count and
 * submit time are written before the provider call.
 */
async function submitRow(prisma, row, { env, fetchImpl, now }) {
  const leaseToken = crypto.randomUUID();
  const claimed = await prisma.notificationDelivery.updateMany({
    where: {
      id: row.id,
      status: row.status,
      resolvedAt: null,
      OR: [{ leaseExpiresAt: null }, { leaseExpiresAt: { lt: now } }],
    },
    data: {
      status: 'submitting',
      leaseToken,
      leaseExpiresAt: new Date(now.getTime() + LEASE_MS),
      submitStartedAt: now,
      firstSubmitAt: row.firstSubmitAt || now,
      attemptCount: { increment: 1 },
    },
  });
  if (!claimed || claimed.count !== 1) return { sent: false, pending: true, reason: 'in_flight', deliveryId: row.id };

  const outcome = await postToResend(row.requestPayload, row.providerIdempotencyKey, env, fetchImpl);
  const kind = classifyResendOutcome(outcome);
  const errorCode = outcome.transportError
    ? `resend_${outcome.errorCode}`
    : (kind === 'accepted' ? null : `resend_${outcome.status}${outcome.errorName ? `_${outcome.errorName}` : ''}`.slice(0, 48));
  const attemptCount = row.attemptCount + 1;
  const afterAttempt = { ...row, attemptCount, firstSubmitAt: row.firstSubmitAt || now };
  const release = { leaseToken: null, leaseExpiresAt: null };
  let data;
  if (kind === 'accepted') {
    data = { status: 'accepted', providerMessageId: outcome.id, acceptedAt: now, lastErrorCode: null,
      nextAttemptAt: null, requestPayload: dbNull(), ...release };
  } else if (kind === 'rejected') {
    data = { status: 'failed_permanent', failedAt: now, lastErrorCode: errorCode, nextAttemptAt: null,
      requestPayload: dbNull(), ...release };
  } else if (kind === 'rejected_retryable') {
    const again = retryAllowed(afterAttempt, now);
    data = again
      ? { status: 'failed_retryable', lastErrorCode: errorCode,
        nextAttemptAt: new Date(now.getTime() + state.backoffMs(attemptCount)), ...release }
      : (row.uncertainAttempts > 0
        ? { status: 'ambiguous', ambiguousAt: row.ambiguousAt || now, lastErrorCode: errorCode,
          nextAttemptAt: null, requestPayload: dbNull(), ...release }
        : { status: 'failed_permanent', failedAt: now, lastErrorCode: errorCode, nextAttemptAt: null,
          requestPayload: dbNull(), ...release });
  } else if (kind === 'conflict') {
    // The key is already bound to a different body: no automatic retry.
    data = { status: 'ambiguous', ambiguousAt: now, uncertainAttempts: { increment: 1 }, lastErrorCode: errorCode,
      nextAttemptAt: null, requestPayload: dbNull(), ...release };
  } else {
    const again = retryAllowed(afterAttempt, now);
    data = { status: 'ambiguous', ambiguousAt: row.ambiguousAt || now, uncertainAttempts: { increment: 1 },
      lastErrorCode: errorCode,
      nextAttemptAt: again ? new Date(now.getTime() + state.backoffMs(attemptCount)) : null,
      ...(again ? {} : { requestPayload: dbNull() }), ...release };
  }
  await prisma.notificationDelivery.updateMany({ where: { id: row.id, leaseToken }, data });
  const saved = await prisma.notificationDelivery.findUnique({ where: { id: row.id } });
  log(saved && saved.status, saved, { errorCode });
  return resultFor(saved);
}

/**
 * Decide and, when allowed, submit. `inline` callers (the request that emits
 * the notification, a repair or a manual retry) send a new row at once and
 * never pre-empt a scheduled retry; the worker drives scheduled retries.
 */
async function attemptRow(prisma, row, ctx) {
  const now = ctx.now;
  if (row.status === 'submitting') {
    const expired = !row.leaseExpiresAt || new Date(row.leaseExpiresAt).getTime() < now.getTime();
    if (!expired) return resultFor(row);
    row = await classifyInterrupted(prisma, row, now);
    if (!row) return resultFor(null);
  }
  if (!RETRYABLE_STATUSES.includes(row.status)) return resultFor(row);
  if (row.resolvedAt) return resultFor(row);
  if (!retryAllowed(row, now)) return resultFor(await closeRow(prisma, row, now));
  if (ctx.inline && row.status !== 'claimed') return resultFor(row);
  if (row.nextAttemptAt && new Date(row.nextAttemptAt).getTime() > now.getTime()) return resultFor(row);
  return submitRow(prisma, row, ctx);
}

/**
 * Send (or report) one transactional e-mail. Returns the same shape as the
 * legacy sender ({sent, providerId, skipped, reason}) plus `ambiguous`,
 * `retryable`, `permanent` and `pending`.
 */
async function sendTrackedEmail(input = {}, opts = {}) {
  const env = opts.env || process.env;
  if (!String(env.RESEND_API_KEY || '').trim()) return { sent: false, skipped: true, reason: 'email_not_configured' };
  if (!input.to) return { sent: false, skipped: true, reason: 'no_customer_email' };
  const idempotencyKey = safeKey(input.idempotencyKey);
  if (!idempotencyKey) return { sent: false, reason: 'invalid_idempotency_key' };
  const prisma = prismaClient(opts.prisma);
  // Without the ledger there is no identity to write first: do not send.
  if (!prisma || !prisma.notificationDelivery) return { sent: false, retryable: true, reason: 'delivery_state_unavailable' };
  const now = opts.now ? new Date(opts.now) : new Date();
  const fetchImpl = opts.fetch || fetch;
  const request = buildRequest(input, env);
  let row;
  try {
    row = await prisma.notificationDelivery.findUnique({ where: { idempotencyKey } });
    if (!row) {
      try {
        row = await prisma.notificationDelivery.create({
          data: {
            idempotencyKey,
            providerIdempotencyKey: providerKeyFor(idempotencyKey),
            channel: 'email',
            audience: String(input.audience || 'customer').slice(0, 24),
            bookingId: input.bookingId ? String(input.bookingId).slice(0, 80) : null,
            templateKey: String(input.templateKey || 'transactional').slice(0, 64),
            recipientHash: recipientHash(input.to),
            payloadHash: state.sha256(JSON.stringify(request)),
            requestPayload: request,
            status: 'claimed',
            maxAttempts: MAX_ATTEMPTS,
          },
        });
        log('claimed', row);
      } catch (err) {
        if (!err || err.code !== 'P2002') throw err;
        row = await prisma.notificationDelivery.findUnique({ where: { idempotencyKey } });
      }
    }
    if (!row) return { sent: false, retryable: true, reason: 'delivery_state_unavailable' };
    return await attemptRow(prisma, row, { env, fetchImpl, now, inline: true });
  } catch (err) {
    console.warn('[email-delivery] unavailable', String((err && (err.code || err.name)) || 'error').slice(0, 32));
    return { sent: false, retryable: true, reason: 'delivery_state_unavailable' };
  }
}

/**
 * Scheduled step (runs in the outbox worker while the gate is on): classify
 * interrupted attempts, close rows whose window ended, then retry due rows
 * inside the window. Never sends a row resolved by the owner.
 */
/**
 * Settle without sending (gate on or off): an interrupted call becomes
 * ambiguous; a row past the safe window, or resolved, is closed and its stored
 * request cleared. Never calls the provider.
 */
async function settleEmailDeliveries(prisma, now) {
  const interrupted = await prisma.notificationDelivery.findMany({
    where: { status: 'submitting', leaseExpiresAt: { lt: now } },
    take: 50,
  });
  for (const row of interrupted) await classifyInterrupted(prisma, row, now);
  const windowStart = new Date(now.getTime() - state.SAFE_RETRY_WINDOW_MS);
  const closing = await prisma.notificationDelivery.findMany({
    where: {
      status: { in: ['ambiguous', 'failed_retryable', 'claimed'] },
      requestPayload: { not: dbNull() },
      OR: [
        { firstSubmitAt: { lte: windowStart } },
        { firstSubmitAt: null, createdAt: { lte: windowStart } },
        { resolvedAt: { not: null } },
      ],
    },
    take: 100,
  });
  for (const row of closing) await closeRow(prisma, row, now);
  return { interrupted: interrupted.length, closed: closing.length, windowStart };
}

async function processEmailDeliveries(opts = {}) {
  const env = opts.env || process.env;
  const now = opts.now ? new Date(opts.now) : new Date();
  if (!state.deliveryStateEnabled(env)) {
    // Gate off (rollback): records left by an earlier activation are settled,
    // never sent. Before any activation the table is empty.
    const prismaOff = prismaClient(opts.prisma);
    if (!prismaOff || !prismaOff.notificationDelivery) return { ok: true, skipped: true, reason: 'disabled', processed: 0 };
    try {
      const settled = await settleEmailDeliveries(prismaOff, now);
      return { ok: true, skipped: true, reason: 'disabled', processed: 0, interrupted: settled.interrupted, closed: settled.closed };
    } catch (err) {
      console.warn('[email-delivery] settle failed', String((err && (err.code || err.name)) || 'error').slice(0, 32));
      return { ok: true, skipped: true, reason: 'disabled', processed: 0 };
    }
  }
  if (!String(env.RESEND_API_KEY || '').trim()) return { ok: true, skipped: true, reason: 'email_not_configured', processed: 0 };
  const prisma = prismaClient(opts.prisma);
  if (!prisma || !prisma.notificationDelivery) return { ok: false, error: 'delivery_state_unavailable', processed: 0 };
  const fetchImpl = opts.fetch || fetch;
  const limit = Math.min(20, Math.max(1, Number(opts.limit) || 10));
  const settled = await settleEmailDeliveries(prisma, now);
  const windowStart = settled.windowStart;
  const due = await prisma.notificationDelivery.findMany({
    where: {
      status: { in: ['ambiguous', 'failed_retryable'] },
      resolvedAt: null,
      requestPayload: { not: dbNull() },
      nextAttemptAt: { lte: now },
      firstSubmitAt: { gt: windowStart },
    },
    orderBy: [{ nextAttemptAt: 'asc' }],
    take: limit,
  });
  const results = [];
  for (const row of due) {
    results.push(await attemptRow(prisma, row, { env, fetchImpl, now, inline: false }));
  }
  return { ok: true, processed: due.length, interrupted: settled.interrupted, closed: settled.closed, results };
}

module.exports = {
  RESEND_URL,
  LEASE_MS,
  MAX_ATTEMPTS,
  providerKeyFor,
  recipientHash,
  buildRequest,
  classifyResendOutcome,
  retryAllowed,
  resultFor,
  sendTrackedEmail,
  settleEmailDeliveries,
  processEmailDeliveries,
};
