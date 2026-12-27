'use strict';

/**
 * Owner ↔ customer SMS conversations on the business number (option B,
 * "authenticated quick-reply link"). Gate: CD1_SMS_OWNER_REPLY=true; absent
 * or anything else means off, and then nothing here is called by a webhook or
 * endpoint.
 *
 * What it adds on top of the existing SMS stack:
 * - a history of inbound customer texts and outbound owner replies
 *   (SmsConversation / SmsConversationMessage), ready for the CRM and the
 *   Operations App to read;
 * - a quick-reply link per forwarded text (SmsReplyLink). The link only names
 *   a conversation; the admin session is always required;
 * - owner replies that go through the existing SmsOutbox (idempotency key,
 *   STOP re-check before the provider call, status callbacks). Delivery status
 *   is read from SmsOutbox, never copied.
 *
 * Safeguards: STOP suppression wins at every step; the recipient is the
 * conversation's phone, never typed by the client, and the client must echo
 * its last four digits; 10 replies per conversation and 40 manual replies in
 * any rolling 24 hours, enforced under one PostgreSQL advisory lock; at most
 * 3 segments per reply; free-form replies only when the customer's most recent
 * website booking carries the SMS consent checkbox bound to that same phone
 * (verifiable consent; a text alone, CRM-assisted or legacy consent without a
 * recorded phone is not enough). Replies may not contain phone numbers, links
 * to other sites or promotional wording (campaign registered as
 * "Messages contain phone numbers: No", customer care only).
 * Logs never contain message bodies or full phone numbers.
 */

const crypto = require('crypto');
const { normalizeUsPhoneE164 } = require('./phone-auth');
const { renderSmsTemplate, measureSms, TEMPLATE_KEYS, OWNER_REPLY_MAX_CHARS } = require('./sms-templates');

const FLAG_ENV = 'CD1_SMS_OWNER_REPLY';
const RETENTION_FLAG_ENV = 'CD1_SMS_CONVERSATION_RETENTION_PURGE';

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const LINK_TTL_MS = 72 * HOUR_MS;
const AUTO_REPLY_QUIET_MS = 24 * HOUR_MS;
const LIMIT_WINDOW_MS = DAY_MS;
const PER_CONVERSATION_DAILY_LIMIT = 10;
const GLOBAL_DAILY_LIMIT = 40;
const MAX_SEGMENTS = 3;
const RETENTION_DAYS = 180;
const MAX_INBOUND_BODY = 1600;
const THREAD_LIMIT = 100;

// Estimates only (public US list prices, 2026): base rate per segment plus an
// average outbound 10DLC carrier fee. The owner's Twilio invoice is the truth.
const INBOUND_SEGMENT_MICROS = 8300;
const OUTBOUND_SEGMENT_MICROS = 8300 + 4500;

const LOCK_KEY = 'cd1:sms-owner-reply';
const KIND_INBOUND = 'customer';
const KIND_OWNER_REPLY = 'owner_reply';

class ConversationError extends Error {
  constructor(code, status = 400, extra = {}) {
    super(code);
    this.code = code;
    this.status = status;
    Object.assign(this, extra);
  }
}

function flagOn(value) {
  return String(value == null ? '' : value).trim().toLowerCase() === 'true';
}

function ownerReplyEnabled(env = process.env) {
  return flagOn(env[FLAG_ENV]);
}

function retentionPurgeEnabled(env = process.env) {
  return ownerReplyEnabled(env) || flagOn(env[RETENTION_FLAG_ENV]);
}

/** Numbers that must never be a reply recipient nor a customer thread. */
function protectedNumbers(env = process.env) {
  const keys = [
    'TWILIO_FORWARD_SMS_TO', 'TWILIO_FORWARD_CALLS_TO', 'TWILIO_PERSONAL_NUMBER',
    'ADMIN_SMS', 'TWILIO_BUSINESS_NUMBER', 'TWILIO_PHONE_NUMBER',
  ];
  const out = new Set();
  for (const key of keys) {
    const e164 = normalizeUsPhoneE164(env[key] || '');
    if (e164) out.add(e164);
  }
  return out;
}

function last4(phoneE164) {
  return String(phoneE164 || '').replace(/\D/g, '').slice(-4);
}

function maskPhone(phoneE164) {
  const tail = last4(phoneE164);
  return tail ? `···· ${tail}` : '····';
}

function hashToken(token) {
  return crypto.createHash('sha256').update(String(token || '')).digest('hex');
}

function cleanReplyText(value) {
  return String(value == null ? '' : value)
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function costMicros(segments, direction) {
  const n = Math.max(0, Number(segments) || 0);
  return n * (direction === 'inbound' ? INBOUND_SEGMENT_MICROS : OUTBOUND_SEGMENT_MICROS);
}

/**
 * Render exactly what the customer would receive and measure it. The client
 * shows the same numbers; this server result is the authority.
 */
// Owner replies are customer care only. The A2P campaign is registered with
// "Messages contain phone numbers: No" and no marketing, so the server refuses
// text that would contradict it. The owner rephrases; nothing is rewritten.
const PHONE_PATTERN = /(?:\+?1[\s.()-]*)?\(?\d{3}\)?[\s.-]*\d{3}[\s.-]*\d{4}\b|\b\d{3}[\s.-]\d{4}\b/;
const LINK_PATTERN = /\b(?:https?:\/\/|www\.)\S+|\b[a-z0-9-]+\.(?:com|net|org|io|co|us|info|biz|app|ly|me)\b\S*/gi;
const ALLOWED_LINK = /^(?:https?:\/\/)?(?:www\.)?cardetail1\.com(?:[/?#]\S*)?$/i;
const MARKETING_PATTERN = /\b(?:promo(?:tion|tions|s)?|promo\s*code|coupons?|discounts?|sale|special\s+offer|limited[\s-]+time|gift\s*cards?|referral|subscribe)\b|\d+\s*%\s*off\b|\$\s*\d+\s*off\b/i;

function replyContentViolation(textValue) {
  if (PHONE_PATTERN.test(textValue)) return 'reply_contains_phone';
  const links = textValue.match(LINK_PATTERN) || [];
  if (links.some((l) => !ALLOWED_LINK.test(l.replace(/[.,;:!?)]+$/, '')))) return 'reply_contains_link';
  if (MARKETING_PATTERN.test(textValue)) return 'reply_marketing';
  return null;
}

function measureOwnerReply(rawText) {
  const textValue = cleanReplyText(rawText);
  if (!textValue) return { ok: false, error: 'reply_empty' };
  const violation = replyContentViolation(textValue);
  if (violation) return { ok: false, error: violation };
  if (textValue.length > OWNER_REPLY_MAX_CHARS) {
    return { ok: false, error: 'reply_too_long', maxChars: OWNER_REPLY_MAX_CHARS };
  }
  const rendered = renderSmsTemplate(TEMPLATE_KEYS.OWNER_REPLY, { message: textValue });
  if (!rendered.ok) return { ok: false, error: rendered.error };
  const segments = rendered.segmentCount;
  const result = {
    ok: segments <= MAX_SEGMENTS,
    text: textValue,
    body: rendered.body,
    encoding: rendered.encoding,
    characters: rendered.characterCount,
    segments,
    maxSegments: MAX_SEGMENTS,
    estimatedCostMicros: costMicros(segments, 'outbound'),
  };
  if (!result.ok) result.error = 'reply_too_many_segments';
  return result;
}

function prismaOrThrow(prisma) {
  if (!prisma || !prisma.smsConversation) throw new ConversationError('conversations_unavailable', 503);
  return prisma;
}

// ── inbound ──────────────────────────────────────────────────────────────────

/**
 * Store one inbound customer text. Idempotent on the Twilio MessageSid: a
 * webhook retry returns { duplicate: true } and writes nothing new.
 */
async function recordInbound(prisma, { from, body, messageSid, now = new Date() } = {}, env = process.env) {
  prismaOrThrow(prisma);
  const phoneE164 = normalizeUsPhoneE164(from || '');
  if (!phoneE164) return { ok: false, reason: 'invalid_sender' };
  if (protectedNumbers(env).has(phoneE164)) return { ok: false, reason: 'protected_sender' };
  const sid = String(messageSid || '').trim();
  if (!/^(SM|MM)[A-Za-z0-9]{32}$/.test(sid)) return { ok: false, reason: 'invalid_message_sid' };

  const existing = await prisma.smsConversationMessage.findUnique({ where: { providerMessageSid: sid } });
  if (existing) {
    return { ok: true, duplicate: true, conversationId: existing.conversationId, messageId: existing.id };
  }
  const text = String(body == null ? '' : body).slice(0, MAX_INBOUND_BODY);
  const measure = measureSms(text || ' ');
  let conversation;
  try {
    conversation = await prisma.smsConversation.upsert({
      where: { phoneE164 },
      create: { phoneE164, lastInboundAt: now },
      update: { lastInboundAt: now },
    });
  } catch (err) {
    if (err?.code !== 'P2002') throw err;
    conversation = await prisma.smsConversation.update({ where: { phoneE164 }, data: { lastInboundAt: now } });
  }
  try {
    const message = await prisma.smsConversationMessage.create({
      data: {
        conversationId: conversation.id,
        direction: 'inbound',
        kind: KIND_INBOUND,
        providerMessageSid: sid,
        body: text,
        segmentCount: measure.segmentCount,
        encoding: measure.encoding,
        estimatedCostMicros: costMicros(measure.segmentCount, 'inbound'),
        createdAt: now,
      },
    });
    return { ok: true, duplicate: false, conversationId: conversation.id, messageId: message.id };
  } catch (err) {
    if (err?.code === 'P2002') {
      const raced = await prisma.smsConversationMessage.findUnique({ where: { providerMessageSid: sid } });
      if (raced) return { ok: true, duplicate: true, conversationId: raced.conversationId, messageId: raced.id };
    }
    throw err;
  }
}

/**
 * Claim the conversation's automatic reply. True at most once per quiet
 * period, and never while the owner replied in that period. Compare-and-set,
 * so two webhook deliveries at once cannot both win.
 */
async function claimAutoReply(prisma, conversationId, now = new Date()) {
  prismaOrThrow(prisma);
  const cutoff = new Date(now.getTime() - AUTO_REPLY_QUIET_MS);
  const claimed = await prisma.smsConversation.updateMany({
    where: {
      id: conversationId,
      AND: [
        { OR: [{ lastAutoReplyAt: null }, { lastAutoReplyAt: { lt: cutoff } }] },
        { OR: [{ lastOwnerReplyAt: null }, { lastOwnerReplyAt: { lt: cutoff } }] },
      ],
    },
    data: { lastAutoReplyAt: now },
  });
  return claimed.count === 1;
}

async function createReplyLink(prisma, { conversationId, messageId = null, now = new Date() } = {}) {
  prismaOrThrow(prisma);
  const token = crypto.randomBytes(16).toString('base64url');
  await prisma.smsReplyLink.create({
    data: {
      tokenHash: hashToken(token),
      conversationId,
      messageId,
      expiresAt: new Date(now.getTime() + LINK_TTL_MS),
      createdAt: now,
    },
  });
  return { token, expiresAt: new Date(now.getTime() + LINK_TTL_MS) };
}

function replyLinkUrl(origin, token) {
  const base = String(origin || 'https://cardetail1.com').replace(/\/+$/, '');
  return `${base}/admin-sms-reply.html#${token}`;
}

async function resolveReplyLink(prisma, token, now = new Date()) {
  prismaOrThrow(prisma);
  const value = String(token || '').trim();
  if (!/^[A-Za-z0-9_-]{20,64}$/.test(value)) throw new ConversationError('link_invalid', 404);
  const link = await prisma.smsReplyLink.findUnique({ where: { tokenHash: hashToken(value) } });
  if (!link) throw new ConversationError('link_invalid', 404);
  if (link.expiresAt.getTime() <= now.getTime()) throw new ConversationError('link_expired', 410);
  return { conversationId: link.conversationId, messageId: link.messageId, expiresAt: link.expiresAt };
}

// ── related booking and eligibility ──────────────────────────────────────────

function bookingDate(payload) {
  return String(payload.confirmedDate || payload.preferredDate || '').slice(0, 10) || null;
}

function customerLabel(payload) {
  const first = String(payload.firstName || '').trim().slice(0, 24);
  const lastInitial = String(payload.lastName || '').trim().slice(0, 1);
  return first ? `${first}${lastInitial ? ` ${lastInitial}.` : ''}` : null;
}

/**
 * Most recent real booking whose phone normalizes to the conversation phone.
 * Read-only, best effort (the booking mirror); synthetic and archived/test
 * rows are ignored. Returns null when there is none or the mirror is down.
 */
async function findRelatedBooking(prisma, phoneE164) {
  if (!prisma?.bookingRecord) return null;
  const tail = last4(phoneE164);
  if (!tail) return null;
  let rows;
  try {
    rows = await prisma.bookingRecord.findMany({
      where: { phone: { contains: tail } },
      orderBy: { updatedAt: 'desc' },
      take: 50,
      select: { id: true, phone: true, payload: true, jobStatus: true, preferredDate: true, updatedAt: true },
    });
  } catch {
    return null;
  }
  const { isArchivedOrTest } = require('./booking-visibility');
  const matches = rows.filter((row) => {
    if (/^TESTDB-/i.test(row.id)) return false;
    if (normalizeUsPhoneE164(row.phone || '') !== phoneE164) return false;
    const payload = row.payload && typeof row.payload === 'object' ? row.payload : {};
    return !isArchivedOrTest(payload);
  });
  if (!matches.length) return null;
  const row = matches[0];
  const payload = row.payload && typeof row.payload === 'object' ? row.payload : {};
  const { smsServiceLabel } = require('./sms-templates');
  return {
    bookingId: row.id,
    customerLabel: customerLabel(payload),
    service: smsServiceLabel(payload) || null,
    date: bookingDate(payload) || row.preferredDate || null,
    status: String(payload.jobStatus || row.jobStatus || payload.status || '').slice(0, 32) || null,
    otherBookings: matches.length - 1,
    payload,
  };
}

/**
 * Website checkbox consent that can be verified for this phone: the booking
 * came from the public site (not CRM-assisted), the canonical consent record
 * is valid, and it carries phoneE164 equal to both the booking phone and the
 * conversation phone. Legacy records without a phone do not qualify.
 */
function verifiedWebsiteConsent(payload, phoneE164) {
  if (!payload || typeof payload !== 'object' || !phoneE164) return false;
  if (/^crm_/i.test(String(payload.bookingChannel || ''))) return false;
  const { bookingSmsConsentGranted } = require('./sms-program');
  if (!bookingSmsConsentGranted(payload)) return false;
  const recorded = normalizeUsPhoneE164(payload.transactionalSmsConsent?.phoneE164 || '');
  const bookingPhone = normalizeUsPhoneE164(payload.phone || payload.customerPhone || '');
  return !!recorded && recorded === phoneE164 && bookingPhone === phoneE164;
}

/**
 * May the owner send a free-form reply to this conversation right now?
 * STOP and unreadable suppression always block.
 */
async function replyEligibility(conversation, { now = new Date(), env = process.env, relatedBooking } = {}) {
  const { readPhoneSuppression } = require('./sms-suppression');
  const phone = conversation.phoneE164;
  if (protectedNumbers(env).has(phone)) return { eligible: false, reason: 'protected_recipient' };
  const suppression = await readPhoneSuppression(phone);
  if (!suppression.ok) return { eligible: false, reason: 'suppression_unavailable' };
  if (suppression.suppressed) return { eligible: false, reason: 'sms_suppressed' };
  // Initial scope (owner decision 2026-12-27): only customers whose most recent
  // booking was made on the website with the SMS checkbox, and whose consent
  // record names this exact phone. A recent text alone does not qualify; those
  // messages keep today's forwarding to the owner's phone.
  if (verifiedWebsiteConsent(relatedBooking?.payload, phone)) {
    return { eligible: true, reason: 'booking_consent' };
  }
  return { eligible: false, reason: 'no_verified_consent' };
}

// ── thread view ──────────────────────────────────────────────────────────────

function outboundStatus(message, outbox) {
  if (!outbox) return { status: message.outboxId ? 'unknown' : 'not_queued' };
  return {
    status: outbox.status,
    providerStatus: outbox.providerStatus || null,
    errorCode: outbox.lastErrorCode || null,
    sentAt: outbox.sentAt ? outbox.sentAt.toISOString() : null,
    deliveredAt: outbox.deliveredAt ? outbox.deliveredAt.toISOString() : null,
    failedAt: outbox.failedAt ? outbox.failedAt.toISOString() : null,
  };
}

async function usage(prisma, conversationId, now = new Date()) {
  const since = new Date(now.getTime() - LIMIT_WINDOW_MS);
  const [conversationCount, globalCount] = await Promise.all([
    prisma.smsConversationMessage.count({ where: { conversationId, kind: KIND_OWNER_REPLY, createdAt: { gt: since } } }),
    prisma.smsConversationMessage.count({ where: { kind: KIND_OWNER_REPLY, createdAt: { gt: since } } }),
  ]);
  return {
    conversation: { used: conversationCount, limit: PER_CONVERSATION_DAILY_LIMIT },
    daily: { used: globalCount, limit: GLOBAL_DAILY_LIMIT },
    windowHours: LIMIT_WINDOW_MS / HOUR_MS,
  };
}

async function loadThread(prisma, conversationId, { now = new Date(), env = process.env } = {}) {
  prismaOrThrow(prisma);
  const conversation = await prisma.smsConversation.findUnique({ where: { id: String(conversationId || '') } });
  if (!conversation) throw new ConversationError('conversation_not_found', 404);
  const rows = await prisma.smsConversationMessage.findMany({
    where: { conversationId: conversation.id },
    orderBy: { createdAt: 'desc' },
    take: THREAD_LIMIT,
  });
  rows.reverse();
  const outboxIds = rows.map((r) => r.outboxId).filter(Boolean);
  const outboxRows = outboxIds.length
    ? await prisma.smsOutbox.findMany({
      where: { id: { in: outboxIds } },
      select: {
        id: true, status: true, providerStatus: true, lastErrorCode: true, sentAt: true, deliveredAt: true, failedAt: true,
      },
    })
    : [];
  const byId = new Map(outboxRows.map((r) => [r.id, r]));
  const related = await findRelatedBooking(prisma, conversation.phoneE164);
  const eligibility = await replyEligibility(conversation, { now, env, relatedBooking: related });
  const messages = rows.map((m) => ({
    id: m.id,
    direction: m.direction,
    kind: m.kind,
    body: m.body,
    createdAt: m.createdAt.toISOString(),
    segments: m.segmentCount,
    encoding: m.encoding,
    estimatedCostMicros: m.estimatedCostMicros,
    ...(m.direction === 'outbound' ? outboundStatus(m, byId.get(m.outboxId)) : { status: 'received' }),
  }));
  const { payload, ...booking } = related || {};
  return {
    conversation: {
      id: conversation.id,
      recipient: maskPhone(conversation.phoneE164),
      recipientLast4: last4(conversation.phoneE164),
      lastInboundAt: conversation.lastInboundAt ? conversation.lastInboundAt.toISOString() : null,
      lastOwnerReplyAt: conversation.lastOwnerReplyAt ? conversation.lastOwnerReplyAt.toISOString() : null,
    },
    relatedBooking: related ? booking : null,
    eligibility,
    usage: await usage(prisma, conversation.id, now),
    limits: { maxSegments: MAX_SEGMENTS, maxChars: OWNER_REPLY_MAX_CHARS },
    costModel: { inboundSegmentMicros: INBOUND_SEGMENT_MICROS, outboundSegmentMicros: OUTBOUND_SEGMENT_MICROS, estimate: true },
    messages,
    truncated: rows.length === THREAD_LIMIT,
  };
}

// ── owner reply ──────────────────────────────────────────────────────────────

async function withReplyLock(prisma, fn) {
  if (typeof prisma.$transaction !== 'function' || typeof prisma.$executeRawUnsafe !== 'function') {
    throw new ConversationError('conversations_unavailable', 503);
  }
  return prisma.$transaction(async (tx) => {
    await tx.$executeRawUnsafe(
      'SELECT 1 FROM (SELECT pg_advisory_xact_lock(hashtextextended($1, 0))) AS lock_taken',
      LOCK_KEY,
    );
    return fn(tx);
  }, { timeout: 15_000, maxWait: 10_000 });
}

async function audit(prisma, actor, action, detail) {
  try {
    await prisma.auditEvent.create({ data: { actor: `admin:${String(actor || 'admin').slice(0, 40)}`, action, detail } });
  } catch (err) {
    console.warn('[sms-conversations] audit_failed', String(err?.code || err?.name || 'error').slice(0, 32));
  }
}

async function enqueueReply(prisma, message, conversation, text, opts) {
  const { enqueueSms, smsSafeIdempotencyKey } = require('./sms-outbox');
  const queued = await enqueueSms({
    idempotencyKey: smsSafeIdempotencyKey(`owner.reply:${message.clientRequestId}`),
    // Eligibility (STOP, verified website booking consent for this phone) was
    // checked under the reply lock just before this call.
    audience: 'conversation',
    consentGranted: true,
    toE164: conversation.phoneE164,
    templateKey: TEMPLATE_KEYS.OWNER_REPLY,
    templateData: { message: text },
  }, { env: opts.env, prisma });
  if (queued.ok && queued.queued && queued.outbox?.id && message.outboxId !== queued.outbox.id) {
    await prisma.smsConversationMessage.update({ where: { id: message.id }, data: { outboxId: queued.outbox.id } });
  }
  return queued;
}

/**
 * Send one owner reply. Idempotent on clientRequestId (generated once per
 * composed message on the phone): a retry or double tap returns the first
 * result and never sends twice.
 */
async function sendOwnerReply(prisma, input = {}, opts = {}) {
  prismaOrThrow(prisma);
  const env = opts.env || process.env;
  const now = opts.now ? new Date(opts.now) : new Date();
  const actor = String(opts.actor || 'admin');
  const conversationId = String(input.conversationId || '').trim();
  const clientRequestId = String(input.clientRequestId || '').trim();
  if (!conversationId) throw new ConversationError('conversation_required', 400);
  if (!/^[A-Za-z0-9_-]{16,64}$/.test(clientRequestId)) throw new ConversationError('client_request_id_invalid', 400);
  const measure = measureOwnerReply(input.text);
  if (!measure.ok) {
    throw new ConversationError(measure.error, 400, {
      segments: measure.segments, maxSegments: MAX_SEGMENTS, maxChars: OWNER_REPLY_MAX_CHARS,
    });
  }
  const expected = String(input.expectedRecipientLast4 || '').trim();

  const prior = await prisma.smsConversationMessage.findUnique({ where: { clientRequestId } });
  let message;
  let conversation;
  if (prior) {
    if (prior.conversationId !== conversationId || prior.kind !== KIND_OWNER_REPLY || prior.body !== measure.text) {
      throw new ConversationError('client_request_conflict', 409);
    }
    message = prior;
    conversation = await prisma.smsConversation.findUnique({ where: { id: conversationId } });
  } else {
    const result = await withReplyLock(prisma, async (tx) => {
      const conv = await tx.smsConversation.findUnique({ where: { id: conversationId } });
      if (!conv) throw new ConversationError('conversation_not_found', 404);
      if (!/^\d{4}$/.test(expected) || expected !== last4(conv.phoneE164)) {
        throw new ConversationError('recipient_mismatch', 409);
      }
      const dup = await tx.smsConversationMessage.findUnique({ where: { clientRequestId } });
      if (dup) return { conv, msg: dup, replay: true };
      const related = await findRelatedBooking(tx, conv.phoneE164);
      const eligibility = await replyEligibility(conv, { now, env, relatedBooking: related });
      if (!eligibility.eligible) {
        throw new ConversationError(eligibility.reason, eligibility.reason === 'suppression_unavailable' ? 503 : 403);
      }
      const used = await usage(tx, conv.id, now);
      if (used.conversation.used >= PER_CONVERSATION_DAILY_LIMIT) {
        throw new ConversationError('conversation_daily_limit', 429, { usage: used });
      }
      if (used.daily.used >= GLOBAL_DAILY_LIMIT) {
        throw new ConversationError('daily_reply_limit', 429, { usage: used });
      }
      const msg = await tx.smsConversationMessage.create({
        data: {
          conversationId: conv.id,
          direction: 'outbound',
          kind: KIND_OWNER_REPLY,
          clientRequestId,
          body: measure.text,
          segmentCount: measure.segments,
          encoding: measure.encoding,
          estimatedCostMicros: measure.estimatedCostMicros,
          actor: `admin:${actor.slice(0, 40)}`,
          createdAt: now,
        },
      });
      await tx.smsConversation.update({ where: { id: conv.id }, data: { lastOwnerReplyAt: now } });
      return { conv, msg, replay: false };
    });
    if (result.replay && (result.msg.conversationId !== conversationId || result.msg.body !== measure.text)) {
      throw new ConversationError('client_request_conflict', 409);
    }
    message = result.msg;
    conversation = result.conv;
    if (!result.replay) {
      await audit(prisma, actor, 'sms.owner_reply', {
        conversationId: conversation.id, messageId: message.id, segments: measure.segments,
      });
    }
  }

  // Outbox enqueue happens after the reservation commits; a failure leaves the
  // row "not_queued" and the same clientRequestId retries only this step.
  let queued = { ok: true, queued: !!message.outboxId };
  if (!message.outboxId) {
    queued = await enqueueReply(prisma, message, conversation, measure.text, { env });
    if (!queued.ok || !queued.queued) {
      return {
        ok: false,
        error: queued.error || queued.reason || 'outbox_not_queued',
        messageId: message.id,
        retryable: true,
      };
    }
    message = { ...message, outboxId: queued.outbox.id };
  }
  if (opts.kick !== false) {
    try {
      const { kickSmsOutboxByIds } = require('./sms-outbox');
      await kickSmsOutboxByIds([message.outboxId], { env, prisma, provider: opts.provider });
    } catch {
      // The scheduled worker remains the delivery authority.
    }
  }
  const outbox = await prisma.smsOutbox.findUnique({ where: { id: message.outboxId } });
  return {
    ok: true,
    replayed: !!prior,
    messageId: message.id,
    outboxId: message.outboxId,
    segments: measure.segments,
    estimatedCostMicros: measure.estimatedCostMicros,
    ...outboundStatus(message, outbox),
  };
}

// ── retention ────────────────────────────────────────────────────────────────

const RETAINED_OUTBOX_TEMPLATES = [TEMPLATE_KEYS.OWNER_REPLY, TEMPLATE_KEYS.ADMIN_INBOUND_SMS];

/**
 * Delete conversation content older than 180 days: messages, expired reply
 * links, empty conversations, and the free text kept in SmsOutbox.templateData
 * for owner replies and inbound alerts (delivery rows themselves are kept).
 */
async function purgeExpiredConversations(prisma, { now = new Date() } = {}) {
  prismaOrThrow(prisma);
  const cutoff = new Date(now.getTime() - RETENTION_DAYS * DAY_MS);
  const messages = await prisma.smsConversationMessage.deleteMany({ where: { createdAt: { lt: cutoff } } });
  const links = await prisma.smsReplyLink.deleteMany({ where: { OR: [{ expiresAt: { lt: now } }, { createdAt: { lt: cutoff } }] } });
  const conversations = await prisma.smsConversation.deleteMany({
    where: {
      messages: { none: {} },
      updatedAt: { lt: cutoff },
    },
  });
  const outbox = await prisma.smsOutbox.updateMany({
    where: {
      templateKey: { in: RETAINED_OUTBOX_TEMPLATES },
      createdAt: { lt: cutoff },
      NOT: { templateData: { equals: { purged: true } } },
    },
    data: { templateData: { purged: true } },
  });
  return {
    cutoff: cutoff.toISOString(),
    messages: messages.count,
    replyLinks: links.count,
    conversations: conversations.count,
    outboxBodies: outbox.count,
  };
}

/**
 * Daily 180-day retention step, run by the supervised attribution-retention-purge
 * job (no extra scheduled function). Inert unless the feature or the retention
 * flag is on; never writes from a preview deploy; never sends a message.
 */
async function runConversationRetention({ env = process.env, prisma, now = new Date(), ignorePreview = false } = {}) {
  if (!retentionPurgeEnabled(env)) return { ok: true, skipped: true, reason: 'disabled' };
  if (!ignorePreview && require('./preview-write-guard').sharedPreviewContext()) {
    return { ok: true, skipped: true, reason: 'preview' };
  }
  const client = prisma || require('./prisma').tryGetPrisma();
  if (!client || !client.smsConversation) return { ok: false, reason: 'database_unavailable' };
  try {
    const result = await purgeExpiredConversations(client, { now });
    console.log('[sms-conversation-retention]', result);
    return { ok: true, ...result };
  } catch (err) {
    console.warn('[sms-conversation-retention] failed', String(err && (err.code || err.name) || 'error').slice(0, 32));
    return { ok: false, reason: 'purge_failed' };
  }
}

module.exports = {
  runConversationRetention,
  FLAG_ENV,
  RETENTION_FLAG_ENV,
  LINK_TTL_MS,
  AUTO_REPLY_QUIET_MS,
  PER_CONVERSATION_DAILY_LIMIT,
  GLOBAL_DAILY_LIMIT,
  MAX_SEGMENTS,
  RETENTION_DAYS,
  INBOUND_SEGMENT_MICROS,
  OUTBOUND_SEGMENT_MICROS,
  KIND_OWNER_REPLY,
  ConversationError,
  ownerReplyEnabled,
  retentionPurgeEnabled,
  protectedNumbers,
  maskPhone,
  hashToken,
  measureOwnerReply,
  replyContentViolation,
  verifiedWebsiteConsent,
  recordInbound,
  claimAutoReply,
  createReplyLink,
  replyLinkUrl,
  resolveReplyLink,
  findRelatedBooking,
  replyEligibility,
  loadThread,
  sendOwnerReply,
  purgeExpiredConversations,
  auditAccess: audit,
};
