'use strict';

const crypto = require('crypto');
const { tryGetPrisma } = require('./prisma');
const { normalizeUsPhoneE164 } = require('./phone-auth');
const { smsOutboxPolicy, outboundTwilioPolicy } = require('./twilio-runtime-policy');
const { renderSmsTemplate } = require('./sms-templates');
const { assertCustomerSmsConsent } = require('./sms-consent-service');
const { createTwilioProvider } = require('./twilio-provider');
const deliveryState = require('./notification-delivery-state');

// F5: 'ambiguous' ranks with 'accepted'; a status callback bound to the attempt
// moves it to sent, delivered or failed.
const STATUS_RANK = Object.freeze({ accepted: 0, sent: 1, delivered: 2, failed: 2 });
const ATTEMPT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const OUTBOX_ID = /^[A-Za-z0-9_-]{8,64}$/;

function prismaClient(override) {
  return override || tryGetPrisma();
}

function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (!value || typeof value !== 'object') return value;
  return Object.keys(value).sort().reduce((out, key) => {
    if (value[key] !== undefined) out[key] = canonical(value[key]);
    return out;
  }, {});
}

function payloadHash(value) {
  return crypto.createHash('sha256').update(JSON.stringify(canonical(value))).digest('hex');
}

function smsSafeIdempotencyKey(value) {
  const key = String(value || '')
    .trim()
    .replace(/[^A-Za-z0-9_.:-]+/g, '-')
    .replace(/-+/g, '-');
  if (key.length < 8) return '';
  return key.slice(0, 120);
}

function normalizeIdempotencyKey(value) {
  const key = smsSafeIdempotencyKey(value);
  return /^[A-Za-z0-9_.:-]{8,120}$/.test(key) ? key : '';
}

function safeOutboxLog(action, row, extra = {}) {
  console.info('[sms-outbox]', {
    action,
    outboxId: String(row?.id || '').slice(0, 16) || null,
    templateKey: String(row?.templateKey || '').slice(0, 64) || null,
    status: String(row?.status || extra.status || '').slice(0, 24) || null,
    errorCode: String(extra.errorCode || '').slice(0, 48) || null,
  });
}

function safeProviderErrorCode(err) {
  const raw = String(err?.code || err?.status || err?.statusCode || 'provider_error');
  return /^[A-Za-z0-9_.:-]{1,48}$/.test(raw) ? raw : 'provider_error';
}

async function enqueueSms(input = {}, opts = {}) {
  const env = opts.env || process.env;
  const policy = smsOutboxPolicy(env);
  if (!policy.ok) return { ok: true, queued: false, skipped: true, reason: policy.reason };
  const prisma = prismaClient(opts.prisma);
  if (!prisma?.smsOutbox) return { ok: false, error: 'sms_outbox_unavailable' };
  const idempotencyKey = normalizeIdempotencyKey(input.idempotencyKey);
  if (!idempotencyKey) return { ok: false, error: 'invalid_idempotency_key' };
  const toE164 = normalizeUsPhoneE164(input.toE164 || input.to || '');
  if (!toE164) return { ok: false, error: 'invalid_sms_recipient' };
  const rendered = renderSmsTemplate(input.templateKey, input.templateData || {});
  if (!rendered.ok) return rendered;
  const audience = String(input.audience || 'customer').trim().toLowerCase();
  if (audience === 'customer') {
    const consent = await assertCustomerSmsConsent({
      customerAccountId: input.customerAccountId,
      toE164,
      booking: input.booking || null,
    }, { prisma, env });
    if (!consent.ok) {
      return { ok: true, queued: false, skipped: true, reason: consent.reason };
    }
  } else if (input.consentGranted !== true) {
    return { ok: true, queued: false, skipped: true, reason: 'sms_consent_required' };
  }
  const fingerprint = payloadHash({
    audience,
    bookingId: input.bookingId || null,
    customerAccountId: input.customerAccountId || null,
    toE164,
    templateKey: rendered.templateKey,
    templateVersion: rendered.templateVersion,
    templateData: input.templateData || {},
  });
  const existing = await prisma.smsOutbox.findUnique({ where: { idempotencyKey } });
  if (existing) {
    if (existing.payloadHash !== fingerprint) {
      return { ok: false, error: 'sms_idempotency_conflict', statusCode: 409 };
    }
    return { ok: true, queued: true, idempotent: true, outbox: existing };
  }
  try {
    const outbox = await prisma.smsOutbox.create({
      data: {
        idempotencyKey,
        payloadHash: fingerprint,
        audience,
        bookingId: input.bookingId || null,
        customerAccountId: input.customerAccountId || null,
        toE164,
        templateKey: rendered.templateKey,
        templateVersion: rendered.templateVersion,
        templateData: canonical(input.templateData || {}),
        status: 'accepted',
        maxAttempts: Math.min(10, Math.max(1, Number(input.maxAttempts) || 5)),
        ...scheduledAvailableAt(input.availableAt),
      },
    });
    safeOutboxLog('accepted', outbox);
    return { ok: true, queued: true, outbox };
  } catch (err) {
    if (err?.code === 'P2002') {
      const raced = await prisma.smsOutbox.findUnique({ where: { idempotencyKey } });
      if (raced?.payloadHash === fingerprint) {
        return { ok: true, queued: true, idempotent: true, outbox: raced };
      }
      return { ok: false, error: 'sms_idempotency_conflict', statusCode: 409 };
    }
    return { ok: false, error: 'sms_outbox_write_failed' };
  }
}

// A deferred first send (review reminder). Only a future instant within 15 days
// is honoured; anything else keeps the column default (send now).
const MAX_SCHEDULE_AHEAD_MS = 15 * 24 * 60 * 60 * 1000;
function scheduledAvailableAt(value) {
  if (value == null) return {};
  const at = value instanceof Date ? value.getTime() : Date.parse(value);
  const now = Date.now();
  if (!Number.isFinite(at) || at <= now || at - now > MAX_SCHEDULE_AHEAD_MS) return {};
  return { availableAt: new Date(at) };
}

function retryDelayMs(attemptCount) {
  const attempt = Math.max(1, Number(attemptCount) || 1);
  return Math.min(30 * 60_000, 30_000 * (2 ** (attempt - 1)));
}

function retryableProviderError(err) {
  const status = Number(err?.status || err?.statusCode || 0);
  return [429, 500, 502, 503, 504].includes(status);
}

// Claim transaction start budget. Production evidence (2026-12-16/18): on pooled TCP the pg pool
// drops idle connections after 10 s, so every 2-minute worker tick opens a fresh connection to the
// pooler. Prisma's default interactive maxWait (2 s) is shorter than the pool's connect timeout
// (5 s, prisma.js poolOptions), so a slow pooler login surfaced as P2028 before any row was claimed.
// Match the pool connect timeout here only; the global defaults stay unchanged.
const CLAIM_TX_MAX_WAIT_MS = 5_000;
const CLAIM_TX_TIMEOUT_MS = 5_000;
// Stop claiming new rows once this much of the run has elapsed (scheduled functions stop at 30 s;
// one more claim + send must still fit).
const OUTBOX_RUN_BUDGET_MS = 15_000;

// Connection-level failures that a later tick can recover from. Nothing was claimed when these
// come out of claimNextSms: the claim transaction either never started or rolled back.
const TRANSIENT_DB_CODES = new Set([
  'P1001', 'P1002', 'P1008', 'P1017', 'P2024', 'P2028',
  '57P01', '57P02', '57P03', '53300',
  'ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT', 'EPIPE',
  'CONN_TERMINATED', 'CONNECT_TIMEOUT',
]);

// pg / pg-pool raise these without a code when the server or pooler drops or never completes the
// connection. Exact messages only (fixed library strings, no data): mapped to a stable token.
const PG_CONNECTION_MESSAGES = new Map([
  ['Connection terminated unexpectedly', 'CONN_TERMINATED'],
  ['Connection terminated due to connection timeout', 'CONNECT_TIMEOUT'],
  ['timeout exceeded when trying to connect', 'CONNECT_TIMEOUT'],
]);

/** Sanitized, lower-case error code (no message text): driver cause first, then the error itself. */
function dbErrorCode(err) {
  const pick = (v) => (typeof v === 'string' && /^[A-Za-z0-9_]{2,32}$/.test(v) ? v : '');
  const known = (e) => (e && typeof e.message === 'string' ? PG_CONNECTION_MESSAGES.get(e.message) || '' : '');
  const code = pick(err?.cause?.originalCode) || pick(err?.cause?.code) || pick(err?.code)
    || known(err?.cause) || known(err);
  return code ? code.toLowerCase() : '';
}

function isTransientDbError(err) {
  const code = dbErrorCode(err).toUpperCase();
  if (!code) return false;
  return TRANSIENT_DB_CODES.has(code) || code.startsWith('08'); // SQLSTATE class 08: connection exception
}

async function claimNextSms(prisma, now = new Date()) {
  const leaseToken = crypto.randomUUID();
  const leaseExpiresAt = new Date(now.getTime() + 60_000);
  return prisma.$transaction(async (tx) => {
    const candidates = await tx.smsOutbox.findMany({
      where: {
        status: 'accepted',
        providerMessageSid: null,
        // F5 (with the gate on or off): a started attempt is never claimed again.
        submitStartedAt: null,
        availableAt: { lte: now },
        OR: [{ leaseExpiresAt: null }, { leaseExpiresAt: { lt: now } }],
      },
      orderBy: [{ availableAt: 'asc' }, { createdAt: 'asc' }],
      take: 5,
    });
    for (const candidate of candidates) {
      const claimed = await tx.smsOutbox.updateMany({
        where: {
          id: candidate.id,
          status: 'accepted',
          providerMessageSid: null,
          submitStartedAt: null,
          OR: [{ leaseExpiresAt: null }, { leaseExpiresAt: { lt: now } }],
        },
        data: {
          leaseToken,
          leaseExpiresAt,
          attemptCount: { increment: 1 },
        },
      });
      if (claimed?.count === 1) {
        return tx.smsOutbox.findUnique({ where: { id: candidate.id } });
      }
    }
    return null;
  }, { maxWait: CLAIM_TX_MAX_WAIT_MS, timeout: CLAIM_TX_TIMEOUT_MS });
}

function normalizeProviderStatus(value) {
  const status = String(value || '').trim().toLowerCase();
  if (['sent', 'sending'].includes(status)) return 'sent';
  if (['delivered', 'read'].includes(status)) return 'delivered';
  if (['failed', 'undelivered', 'canceled'].includes(status)) return 'failed';
  return 'accepted';
}

/**
 * Review solicitations are re-checked under the booking's review lock right
 * before dispatch (consent and campaign, STOP, received/stopped, caps,
 * cooldown, send window, expiry, another ask in flight). Returns
 * { done: result } to short-circuit, or { row } to continue with the send,
 * possibly with the completion text's review link removed.
 */
async function applyReviewDispatchGate(prisma, row, opts = {}) {
  const lifecycle = require('./review-request-lifecycle');
  if (!lifecycle.REVIEW_GATED_TEMPLATE_KEYS.has(String(row.templateKey || ''))) return { row };
  const now = opts.now ? new Date(opts.now) : new Date();
  let outcome;
  try {
    outcome = await lifecycle.applyDispatchDecision(row, {
      prisma,
      env: opts.env || process.env,
      now,
      loadBooking: opts.reviewBookingLoader,
    });
  } catch {
    // Lock or ledger failure: never send a review ask on an unverified view.
    // The receipt still goes, without its review link.
    if (row.templateKey === 'booking.service_completed') {
      return { row: { ...row, templateData: { ...(row.templateData || {}), reviewUrl: '' } } };
    }
    const outbox = await prisma.smsOutbox.update({
      where: { id: row.id },
      data: {
        status: 'accepted',
        availableAt: new Date(now.getTime() + 10 * 60 * 1000),
        leaseToken: null,
        leaseExpiresAt: null,
        lastErrorCode: 'review_gate_unavailable',
      },
    });
    safeOutboxLog('retry_scheduled', outbox, { errorCode: 'review_gate_unavailable' });
    return { done: { ok: false, retryable: true, reason: 'review_gate_unavailable', outbox } };
  }
  const { decision } = outcome;
  if (decision.action === 'send' || decision.action === 'strip_review_link') return { row: outcome.row };
  if (decision.action === 'cancel') {
    safeOutboxLog('failed', outcome.outbox, { errorCode: decision.code });
    return { done: { ok: true, skipped: true, reason: decision.code, outbox: outcome.outbox } };
  }
  safeOutboxLog('deferred', outcome.outbox, { errorCode: decision.code });
  return { done: { ok: true, skipped: true, deferred: true, reason: decision.code, outbox: outcome.outbox } };
}

async function processClaimedSms(claimedRow, opts = {}) {
  const prisma = prismaClient(opts.prisma);
  const gate = await applyReviewDispatchGate(prisma, claimedRow, opts);
  if (gate.done) return gate.done;
  const row = gate.row;
  const rendered = renderSmsTemplate(row.templateKey, row.templateData || {});
  if (!rendered.ok) {
    const failed = await prisma.smsOutbox.update({
      where: { id: row.id },
      data: {
        status: 'failed',
        lastErrorCode: rendered.error,
        failedAt: new Date(),
        leaseToken: null,
        leaseExpiresAt: null,
      },
    });
    safeOutboxLog('failed', failed, { errorCode: rendered.error });
    return { ok: false, failed: true, outbox: failed };
  }
  try {
    const { shouldSuppressStaleLifecycleSms } = require('./appointment-lifecycle-state');
    if (await shouldSuppressStaleLifecycleSms(row)) {
      const superseded = await prisma.smsOutbox.update({
        where: { id: row.id },
        data: {
          status: 'failed',
          lastErrorCode: 'superseded',
          failedAt: new Date(),
          leaseToken: null,
          leaseExpiresAt: null,
        },
      });
      safeOutboxLog('failed', superseded, { errorCode: 'superseded' });
      return { ok: true, skipped: true, reason: 'superseded', outbox: superseded };
    }
  } catch {
    // Lookup failure must not block a timely send.
  }
  const { readPhoneSuppression } = require('./sms-suppression');
  const suppression = await readPhoneSuppression(row.toE164);
  if (!suppression.ok) {
    const now = new Date();
    const retryable = row.attemptCount < row.maxAttempts;
    const errorCode = 'suppression_unavailable';
    const outbox = await prisma.smsOutbox.update({
      where: { id: row.id },
      data: retryable
        ? {
          status: 'accepted',
          availableAt: new Date(now.getTime() + retryDelayMs(row.attemptCount)),
          leaseToken: null,
          leaseExpiresAt: null,
          lastErrorCode: errorCode,
        }
        : {
          status: 'failed',
          failedAt: now,
          leaseToken: null,
          leaseExpiresAt: null,
          lastErrorCode: errorCode,
        },
    });
    safeOutboxLog(retryable ? 'retry_scheduled' : 'failed', outbox, { errorCode });
    return { ok: false, retryable, reason: errorCode, outbox };
  }
  if (suppression.suppressed) {
    const suppressed = await prisma.smsOutbox.update({
      where: { id: row.id },
      data: {
        status: 'failed',
        lastErrorCode: 'suppressed',
        failedAt: new Date(),
        leaseToken: null,
        leaseExpiresAt: null,
      },
    });
    safeOutboxLog('failed', suppressed, { errorCode: 'suppressed' });
    return { ok: true, skipped: true, reason: 'suppressed', outbox: suppressed };
  }
  const provider = opts.provider || createTwilioProvider(opts.env || process.env, opts.providerOptions);
  if (!provider.ok) return { ok: false, disabled: true, reason: provider.reason };
  if (deliveryState.deliveryStateEnabled(opts.env || process.env)) {
    return sendWithSubmitIdentity(prisma, row, rendered, provider);
  }
  try {
    const result = await provider.send({ to: row.toE164, body: rendered.body });
    if (!/^SM[a-zA-Z0-9]{32}$/.test(String(result.sid || ''))) {
      const error = new Error('provider_sid_missing');
      throw error;
    }
    const status = normalizeProviderStatus(result.status);
    const now = new Date();
    const outbox = await prisma.smsOutbox.update({
      where: { id: row.id },
      data: {
        providerMessageSid: result.sid,
        providerStatus: String(result.status || 'accepted').slice(0, 32),
        status,
        sentAt: ['sent', 'delivered'].includes(status) ? now : null,
        deliveredAt: status === 'delivered' ? now : null,
        failedAt: status === 'failed' ? now : null,
        leaseToken: null,
        leaseExpiresAt: null,
        lastErrorCode: status === 'failed' ? 'provider_failed' : null,
      },
    });
    safeOutboxLog(status, outbox);
    return { ok: true, outbox };
  } catch (err) {
    const { isCarrierOptOutCode, suppressPhone } = require('./sms-suppression');
    const errorCode = safeProviderErrorCode(err);
    if (isCarrierOptOutCode(err?.code) || isCarrierOptOutCode(errorCode)) {
      let recorded = false;
      try {
        const suppressed = await suppressPhone(row.toE164);
        recorded = !!suppressed.ok;
      } catch {
        recorded = false;
      }
      const now = new Date();
      const terminalCode = recorded ? 'suppressed' : errorCode;
      const outbox = await prisma.smsOutbox.update({
        where: { id: row.id },
        data: {
          status: 'failed',
          failedAt: now,
          leaseToken: null,
          leaseExpiresAt: null,
          lastErrorCode: terminalCode,
        },
      });
      safeOutboxLog('failed', outbox, { errorCode: terminalCode });
      return { ok: true, skipped: true, reason: 'suppressed', outbox };
    }
    const retryable = retryableProviderError(err) && row.attemptCount < row.maxAttempts;
    const now = new Date();
    const outbox = await prisma.smsOutbox.update({
      where: { id: row.id },
      data: retryable
        ? {
          status: 'accepted',
          availableAt: new Date(now.getTime() + retryDelayMs(row.attemptCount)),
          leaseToken: null,
          leaseExpiresAt: null,
          lastErrorCode: errorCode,
        }
        : {
          status: 'failed',
          failedAt: now,
          leaseToken: null,
          leaseExpiresAt: null,
          lastErrorCode: errorCode,
        },
    });
    safeOutboxLog(retryable ? 'retry_scheduled' : 'failed', outbox, { errorCode });
    return { ok: false, retryable, outbox };
  }
}

function clearedLease() {
  return { leaseToken: null, leaseExpiresAt: null };
}

/**
 * F5: write the attempt identity before the provider call. Compare-and-set on
 * the caller's lease, so a sender that lost its lease never calls Twilio.
 */
async function persistSmsSubmitIdentity(prisma, row, body, now = new Date()) {
  const attemptId = crypto.randomUUID();
  const recorded = await prisma.smsOutbox.updateMany({
    where: {
      id: row.id,
      status: 'accepted',
      providerMessageSid: null,
      submitStartedAt: null,
      leaseToken: row.leaseToken || '__no_lease__',
    },
    data: {
      submitAttemptId: attemptId,
      submitStartedAt: now,
      submitBodyHash: deliveryState.sha256(body),
    },
  });
  return recorded && recorded.count === 1 ? { attemptId, startedAt: now } : null;
}

async function markSmsAmbiguous(prisma, rowId, attemptId, errorCode, now = new Date()) {
  await prisma.smsOutbox.updateMany({
    where: { id: rowId, submitAttemptId: attemptId, providerMessageSid: null, status: 'accepted' },
    data: { status: 'failed', ambiguousAt: now, failedAt: now, lastErrorCode: errorCode, ...clearedLease() },
  });
  const outbox = await prisma.smsOutbox.findUnique({ where: { id: rowId } });
  safeOutboxLog('ambiguous', outbox, { errorCode });
  return { ok: false, ambiguous: true, retryable: false, reason: errorCode, outbox };
}

async function sendWithSubmitIdentity(prisma, row, rendered, provider) {
  const attempt = await persistSmsSubmitIdentity(prisma, row, rendered.body);
  if (!attempt) {
    safeOutboxLog('lease_lost', row, { errorCode: 'submit_identity_not_recorded' });
    return { ok: false, skipped: true, reason: 'submit_identity_not_recorded' };
  }
  let result;
  try {
    result = await provider.send({
      to: row.toE164,
      body: rendered.body,
      callbackParams: { o: row.id, a: attempt.attemptId },
    });
  } catch (err) {
    return handleSubmitError(prisma, row, attempt, err);
  }
  const sid = String((result && result.sid) || '');
  if (!/^SM[a-zA-Z0-9]{32}$/.test(sid)) {
    return markSmsAmbiguous(prisma, row.id, attempt.attemptId, 'provider_sid_missing');
  }
  const status = normalizeProviderStatus(result.status);
  const now = new Date();
  // A failure here leaves the attempt started and unbound: the stale sweep
  // classifies it ambiguous and the status callback (which names the attempt)
  // binds the SID. It is never sent again.
  const outbox = await prisma.smsOutbox.update({
    where: { id: row.id },
    data: {
      providerMessageSid: sid,
      providerStatus: String(result.status || 'accepted').slice(0, 32),
      status,
      sentAt: ['sent', 'delivered'].includes(status) ? now : null,
      deliveredAt: status === 'delivered' ? now : null,
      failedAt: status === 'failed' ? now : null,
      ...clearedLease(),
      lastErrorCode: status === 'failed' ? 'provider_failed' : null,
    },
  });
  safeOutboxLog(status, outbox);
  return { ok: true, outbox };
}

async function handleSubmitError(prisma, row, attempt, err) {
  const { isCarrierOptOutCode, suppressPhone } = require('./sms-suppression');
  const errorCode = safeProviderErrorCode(err);
  const kind = deliveryState.classifySubmitError(err);
  const now = new Date();
  if (kind === 'uncertain') return markSmsAmbiguous(prisma, row.id, attempt.attemptId, errorCode, now);
  if (isCarrierOptOutCode(err?.code) || isCarrierOptOutCode(errorCode)) {
    let recorded = false;
    try {
      recorded = !!(await suppressPhone(row.toE164)).ok;
    } catch {
      recorded = false;
    }
    const terminalCode = recorded ? 'suppressed' : errorCode;
    const outbox = await prisma.smsOutbox.update({
      where: { id: row.id },
      data: { status: 'failed', failedAt: now, ...clearedLease(), lastErrorCode: terminalCode },
    });
    safeOutboxLog('failed', outbox, { errorCode: terminalCode });
    return { ok: true, skipped: true, reason: 'suppressed', outbox };
  }
  // Nothing was created at Twilio. Only a definite refusal may be tried again,
  // and the attempt identity is released so a later claim records a new one.
  const retryable = (kind === 'rejected_retryable'
    || (kind === 'not_submitted' && errorCode === 'suppression_unavailable'))
    && row.attemptCount < row.maxAttempts;
  const outbox = await prisma.smsOutbox.update({
    where: { id: row.id },
    data: retryable
      ? {
        status: 'accepted',
        availableAt: new Date(now.getTime() + retryDelayMs(row.attemptCount)),
        submitAttemptId: null,
        submitStartedAt: null,
        submitBodyHash: null,
        ...clearedLease(),
        lastErrorCode: errorCode,
      }
      : { status: 'failed', failedAt: now, ...clearedLease(), lastErrorCode: errorCode },
  });
  safeOutboxLog(retryable ? 'retry_scheduled' : 'failed', outbox, { errorCode });
  return { ok: false, retryable, outbox };
}

/**
 * F5 (gate on or off): an attempt that started and never recorded an outcome
 * (the function stopped mid-send) is ambiguous. It is not claimed again.
 */
async function markInterruptedSubmissionsAmbiguous(prisma, now = new Date()) {
  if (!prisma || !prisma.smsOutbox || typeof prisma.smsOutbox.updateMany !== 'function') return 0;
  const result = await prisma.smsOutbox.updateMany({
    where: {
      status: 'accepted',
      providerMessageSid: null,
      submitStartedAt: { not: null },
      OR: [{ leaseExpiresAt: null }, { leaseExpiresAt: { lt: now } }],
    },
    data: { status: 'failed', ambiguousAt: now, failedAt: now, lastErrorCode: 'submit_interrupted', ...clearedLease() },
  });
  if (result && result.count) console.info('[sms-outbox]', { action: 'interrupted_ambiguous', count: result.count });
  return (result && result.count) || 0;
}

async function claimSmsById(prisma, id, now = new Date()) {
  const outboxId = String(id || '').trim();
  if (!outboxId || !prisma?.smsOutbox) return null;
  const leaseToken = crypto.randomUUID();
  const leaseExpiresAt = new Date(now.getTime() + 60_000);
  const claimed = await prisma.smsOutbox.updateMany({
    where: {
      id: outboxId,
      status: 'accepted',
      providerMessageSid: null,
      submitStartedAt: null,
      availableAt: { lte: now },
      OR: [{ leaseExpiresAt: null }, { leaseExpiresAt: { lt: now } }],
    },
    data: {
      leaseToken,
      leaseExpiresAt,
      attemptCount: { increment: 1 },
    },
  });
  if (!claimed || claimed.count !== 1) return null;
  return prisma.smsOutbox.findUnique({ where: { id: outboxId } });
}

/**
 * Stop a queued text whose content is obsolete (a replaced job link). Only an
 * unsent row that no sender holds is closed; a sent row is left as it is.
 */
async function cancelUnsentSms(idempotencyKey, opts = {}) {
  const prisma = prismaClient(opts.prisma);
  const key = normalizeIdempotencyKey(idempotencyKey);
  if (!key || !prisma?.smsOutbox) return { ok: true, cancelled: false };
  const row = await prisma.smsOutbox.findUnique({ where: { idempotencyKey: key } });
  if (!row) return { ok: true, cancelled: false };
  const now = new Date();
  const updated = await prisma.smsOutbox.updateMany({
    where: {
      id: row.id,
      status: 'accepted',
      providerMessageSid: null,
      // A started attempt may already be on the customer's phone: never call it superseded.
      submitStartedAt: null,
      OR: [{ leaseExpiresAt: null }, { leaseExpiresAt: { lt: now } }],
    },
    data: { status: 'failed', lastErrorCode: 'superseded', failedAt: now, leaseToken: null, leaseExpiresAt: null },
  });
  return { ok: true, cancelled: !!updated && updated.count === 1 };
}

/**
 * Best-effort drain of specific outbox rows in the same request that enqueued
 * them. Fail-open: booking success never depends on Twilio. The scheduled
 * worker remains the retry authority if this kick is skipped or fails.
 */
async function kickSmsOutboxByIds(ids, opts = {}) {
  const env = opts.env || process.env;
  const policy = outboundTwilioPolicy(env);
  if (!policy.ok) return { ok: true, skipped: true, reason: policy.reason, processed: 0 };
  const prisma = prismaClient(opts.prisma);
  if (!prisma?.smsOutbox) {
    return { ok: true, skipped: true, reason: 'sms_outbox_unavailable', processed: 0 };
  }
  const unique = [...new Set((ids || []).map((id) => String(id || '').trim()).filter(Boolean))];
  let processed = 0;
  const results = [];
  const now = opts.now ? new Date(opts.now) : new Date();
  for (const id of unique) {
    try {
      const row = await claimSmsById(prisma, id, now);
      if (!row) continue;
      results.push(await processClaimedSms(row, { ...opts, prisma, env }));
      processed += 1;
    } catch (err) {
      results.push({ ok: false, error: 'kick_failed', detail: String(err && err.message || err).slice(0, 80) });
    }
  }
  return { ok: true, processed, results };
}

async function processSmsOutbox(opts = {}) {
  const env = opts.env || process.env;
  const policy = outboundTwilioPolicy(env);
  if (!policy.ok) return { ok: true, disabled: true, reason: policy.reason, processed: 0 };
  const prisma = prismaClient(opts.prisma);
  if (!prisma?.smsOutbox || typeof prisma.$transaction !== 'function') {
    return { ok: false, error: 'sms_outbox_unavailable', processed: 0 };
  }
  const limit = Math.min(20, Math.max(1, Number(opts.limit) || 10));
  const clock = typeof opts.clock === 'function' ? opts.clock : Date.now;
  const budgetMs = Number.isFinite(Number(opts.budgetMs)) ? Number(opts.budgetMs) : OUTBOX_RUN_BUDGET_MS;
  const started = clock();
  let processed = 0;
  const results = [];
  while (processed < limit) {
    if (clock() - started >= budgetMs) return { ok: true, processed, results, budgetExhausted: true };
    let row;
    try {
      row = await claimNextSms(prisma, opts.now ? new Date(opts.now) : new Date());
    } catch (err) {
      // A transient connection failure before a claim leaves every row untouched: report it as a
      // non-ok run (sanitized code only) instead of throwing, so the platform does not replay the
      // invocation; the next scheduled tick retries. Anything else still throws.
      if (!isTransientDbError(err)) throw err;
      return { ok: false, error: 'db_unavailable', reason: dbErrorCode(err), processed, results };
    }
    if (!row) break;
    results.push(await processClaimedSms(row, { ...opts, prisma, env }));
    processed += 1;
  }
  await classifyInterruptedAfterRun(prisma, opts);
  return { ok: true, processed, results };
}

// After the drain (never before: it must not delay sends). Classification only:
// such rows are already excluded from every claim, so a skipped run is harmless.
async function classifyInterruptedAfterRun(prisma, opts) {
  try {
    await markInterruptedSubmissionsAmbiguous(prisma, opts.now ? new Date(opts.now) : new Date());
  } catch (err) {
    if (!isTransientDbError(err)) throw err;
  }
}

/**
 * F5: bind a provider SID to the attempt the signed callback URL names. Only an
 * unbound row whose current attempt matches is bound; this is how an ambiguous
 * row learns, from Twilio itself, that its message exists.
 */
async function bindAttemptSid(prisma, { providerMessageSid, outboxId, attemptId }) {
  if (!OUTBOX_ID.test(String(outboxId || '')) || !ATTEMPT_ID.test(String(attemptId || ''))) return false;
  const bound = await prisma.smsOutbox.updateMany({
    where: { id: outboxId, submitAttemptId: attemptId, providerMessageSid: null },
    data: { providerMessageSid, ...clearedLease() },
  });
  if (bound && bound.count === 1) {
    console.info('[sms-outbox]', { action: 'attempt_bound', outboxId: String(outboxId).slice(0, 16) });
    return true;
  }
  return false;
}

async function applyStatusCallback({ providerMessageSid, providerStatus, errorCode, outboxId, attemptId }, opts = {}) {
  const prisma = prismaClient(opts.prisma);
  if (!prisma?.smsOutbox) return { ok: false, error: 'sms_outbox_unavailable' };
  if (!/^SM[a-zA-Z0-9]{32}$/.test(String(providerMessageSid || ''))) {
    return { ok: false, error: 'invalid_message_sid', statusCode: 400 };
  }
  if (attemptId) {
    const known = await prisma.smsOutbox.findUnique({ where: { providerMessageSid } });
    if (!known) await bindAttemptSid(prisma, { providerMessageSid, outboxId, attemptId });
  }
  const nextStatus = normalizeProviderStatus(providerStatus);
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const row = await prisma.smsOutbox.findUnique({ where: { providerMessageSid } });
    if (!row) return { ok: false, error: 'message_not_found', statusCode: 404 };
    const { isCarrierOptOutCode, suppressPhone } = require('./sms-suppression');
    if (isCarrierOptOutCode(errorCode)) {
      try { await suppressPhone(row.toE164); } catch { /* status update still records the failure */ }
    }
    const currentStatus = row.status;
    // F5: an ambiguous row (failed + ambiguousAt) that Twilio has not reported on
    // ranks as accepted: Twilio reporting on the attempt is what settles it, even
    // a late report after an owner resolution (which is kept).
    const ambiguousRow = currentStatus === 'failed' && !!row.ambiguousAt
      && row.resolution !== deliveryState.PROVIDER_RESOLUTION;
    const currentRank = ambiguousRow ? STATUS_RANK.accepted : STATUS_RANK[currentStatus];
    const currentTerminal = !ambiguousRow && ['delivered', 'failed'].includes(currentStatus);
    if (currentTerminal || STATUS_RANK[nextStatus] < currentRank || (ambiguousRow && nextStatus === 'accepted')) {
      return { ok: true, unchanged: true, outbox: row };
    }
    const now = new Date();
    const settlesOpen = ambiguousRow && !row.resolvedAt;
    const updated = await prisma.smsOutbox.updateMany({
      where: { id: row.id, status: currentStatus, ...(ambiguousRow ? { resolution: row.resolution || null } : {}) },
      data: {
        ...(settlesOpen ? { resolvedAt: now, resolvedBy: 'twilio', resolution: deliveryState.PROVIDER_RESOLUTION } : {}),
        status: nextStatus,
        providerStatus: String(providerStatus || '').slice(0, 32),
        lastErrorCode: errorCode ? safeProviderErrorCode({ code: errorCode }) : row.lastErrorCode,
        sentAt: ['sent', 'delivered'].includes(nextStatus) ? (row.sentAt || now) : row.sentAt,
        deliveredAt: nextStatus === 'delivered' ? now : row.deliveredAt,
        failedAt: nextStatus === 'failed' ? now : row.failedAt,
      },
    });
    if (updated.count === 1) {
      const outbox = await prisma.smsOutbox.findUnique({ where: { id: row.id } });
      safeOutboxLog('status_callback', outbox, { status: nextStatus, errorCode });
      return { ok: true, outbox };
    }
  }
  return { ok: false, error: 'status_update_conflict', statusCode: 503 };
}

module.exports = {
  STATUS_RANK,
  payloadHash,
  persistSmsSubmitIdentity,
  markInterruptedSubmissionsAmbiguous,
  bindAttemptSid,
  smsSafeIdempotencyKey,
  normalizeIdempotencyKey,
  retryDelayMs,
  retryableProviderError,
  safeProviderErrorCode,
  normalizeProviderStatus,
  enqueueSms,
  claimNextSms,
  dbErrorCode,
  isTransientDbError,
  CLAIM_TX_MAX_WAIT_MS,
  OUTBOX_RUN_BUDGET_MS,
  claimSmsById,
  cancelUnsentSms,
  processClaimedSms,
  processSmsOutbox,
  kickSmsOutboxByIds,
  applyStatusCallback,
};
