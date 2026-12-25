'use strict';

const crypto = require('crypto');
const { CUSTOMER_SMS_BRAND } = require('./sms-program');
const { trustedSiteOrigin } = require('./trusted-site-origin');
const { normalizeUsPhoneE164 } = require('./phone-auth');
const { enabled } = require('./twilio-runtime-policy');
const { enqueueSms } = require('./sms-outbox');
const { TEMPLATE_KEYS } = require('./sms-templates');
const {
  inboundSmsTwiml,
  twimlResponse,
  escapeXml,
  EMPTY_TWIML,
} = require('./twilio-forwarding');

const STOP_WORDS = new Set([
  'STOP', 'STOPALL', 'UNSUBSCRIBE', 'CANCEL', 'END', 'QUIT', 'REVOKE', 'OPTOUT',
]);
const START_WORDS = new Set(['START', 'UNSTOP']);
const HELP_WORDS = new Set(['HELP', 'INFO']);

function exactKeyword(value) {
  return String(value || '').trim().toUpperCase();
}

function complianceKeyword(params = {}) {
  const advanced = exactKeyword(params.OptOutType);
  if (advanced === 'STOP' || STOP_WORDS.has(advanced)) return 'STOP';
  if (advanced === 'START' || START_WORDS.has(advanced)) return 'START';
  if (advanced === 'HELP' || HELP_WORDS.has(advanced)) return 'HELP';
  const body = exactKeyword(params.Body);
  if (STOP_WORDS.has(body)) return 'STOP';
  if (START_WORDS.has(body)) return 'START';
  if (HELP_WORDS.has(body)) return 'HELP';
  return '';
}

function inboundSiteHost(env = process.env) {
  const explicit = String(env.PUBLIC_SITE_URL || env.TRUSTED_PUBLIC_SITE_ORIGIN || '').trim();
  if (explicit) {
    try {
      return new URL(explicit).host.replace(/^www\./i, '');
    } catch {
      /* fall through */
    }
  }
  try {
    return new URL(trustedSiteOrigin()).host.replace(/^www\./i, '');
  } catch {
    return 'cardetail1.com';
  }
}

function buildInboundAutoReply(env = process.env) {
  const host = inboundSiteHost(env);
  return `${CUSTOMER_SMS_BRAND}: Thanks for your message! Book mobile detailing at ${host} or tell us your question here and we will follow up. Reply STOP to opt out.`;
}

function emptyTwiml() {
  return EMPTY_TWIML;
}

function twimlMessage(body) {
  return twimlResponse(`<Message>${escapeXml(body)}</Message>`);
}

function combineForwardAndReply(relayBody, autoReply) {
  const inner = String(relayBody || '')
    .replace(/^<\?xml[^>]*>\s*/i, '')
    .replace(/^<Response>/i, '')
    .replace(/<\/Response>\s*$/i, '');
  return twimlResponse(`${inner}<Message>${escapeXml(autoReply)}</Message>`);
}

function inboundAdminIdempotencyKey(params = {}) {
  const messageSid = String(params.MessageSid || params.SmsSid || '').trim();
  if (/^SM[a-zA-Z0-9]{8,}$/.test(messageSid)) {
    return `admin.inbound-sms:${messageSid}`;
  }
  const from = normalizeUsPhoneE164(params.From || '') || 'unknown';
  const body = String(params.Body || '').trim();
  const digest = crypto.createHash('sha256').update(`${from}|${body}`).digest('hex').slice(0, 40);
  return `admin.inbound-sms:${digest}`;
}

async function notifyAdminInboundSms(params = {}, opts = {}) {
  const env = opts.env || process.env;
  const from = normalizeUsPhoneE164(params.From || '');
  const body = String(params.Body || '').trim();
  if (!from || !body) return { ok: false, reason: 'missing_fields' };
  const queued = await enqueueSms({
    idempotencyKey: inboundAdminIdempotencyKey(params),
    audience: 'admin',
    consentGranted: enabled(env.ADMIN_SMS_CONSENT_GRANTED),
    toE164: env.ADMIN_SMS,
    templateKey: TEMPLATE_KEYS.ADMIN_INBOUND_SMS,
    templateData: {
      customerPhone: from,
      message: body,
      ...(opts.replyUrl ? { opsUrl: opts.replyUrl } : {}),
    },
  }, { env, prisma: opts.prisma });
  return queued;
}

async function applyConsentCommand(params, type, opts) {
  const {
    readInboundCommand,
    recordInboundCommand,
    suppressPhone,
    clearSuppression,
  } = require('./sms-suppression');
  const messageSid = params.MessageSid || params.SmsSid;
  const prior = await readInboundCommand(messageSid);
  if (!prior.ok) return { statusCode: 503, body: '', action: 'suppression_unavailable' };
  if (prior.duplicate) {
    return { statusCode: 200, twiml: emptyTwiml(), action: 'duplicate', priorAction: prior.action };
  }
  if (type === 'STOP') {
    const suppressed = await suppressPhone(params.From);
    if (!suppressed.ok && suppressed.error === 'suppression_unavailable') {
      return { statusCode: 503, body: '', action: 'suppression_unavailable' };
    }
    if (!suppressed.ok) return { statusCode: 200, twiml: emptyTwiml(), action: 'ignored' };
    const revoke = opts.revokeConsent
      || require('./sms-consent-service').revokeSmsConsentByPhone;
    const result = await revoke(params.From, opts);
    if (!result.ok && result.error === 'suppression_unavailable') {
      return { statusCode: 503, body: '', action: 'suppression_unavailable' };
    }
    if (!result.ok) return { statusCode: 503, body: '', action: 'suppression_unavailable' };
    const recorded = await recordInboundCommand(messageSid, 'stop');
    if (!recorded.ok) return { statusCode: 503, body: '', action: 'suppression_unavailable' };
    return { statusCode: 200, twiml: emptyTwiml(), action: 'stop' };
  }
  const cleared = await clearSuppression(params.From);
  if (!cleared.ok) return { statusCode: 503, body: '', action: 'suppression_unavailable' };
  const recorded = await recordInboundCommand(messageSid, 'start');
  if (!recorded.ok) return { statusCode: 503, body: '', action: 'suppression_unavailable' };
  return { statusCode: 200, twiml: emptyTwiml(), action: 'start' };
}

/**
 * CD1_SMS_OWNER_REPLY: an opt-in event whose text is an ordinary answer
 * ("Yes") from a number that is NOT opted out is a conversation reply, not a
 * re-subscription. Explicit START/UNSTOP stay opt-in commands, and STOP is
 * never reclassified. Returns { conversational } or a 503 result when the
 * suppression store cannot be read (fail closed, as for STOP).
 */
async function classifyOptInEvent(params, type) {
  if (type !== 'START') return { conversational: false };
  const { CONVERSATIONAL_OPT_IN_WORDS } = require('./twilio-forwarding');
  if (!CONVERSATIONAL_OPT_IN_WORDS.has(exactKeyword(params.Body))) return { conversational: false };
  const { readPhoneSuppression } = require('./sms-suppression');
  const suppression = await readPhoneSuppression(params.From);
  if (!suppression.ok) return { unavailable: true };
  return { conversational: !suppression.suppressed };
}

function replyOrigin(env = process.env) {
  return `https://${inboundSiteHost(env)}`;
}

/**
 * Store the text, mint its quick-reply link and decide whether the automatic
 * reply may go (once per quiet period, never during an active conversation).
 * Any failure falls back to today's behaviour: forward without a link and
 * send the automatic reply.
 */
async function recordConversation(params, opts, env) {
  const conversations = require('./sms-conversations');
  const prisma = opts.prisma || require('./prisma').tryGetPrisma();
  const now = opts.now ? new Date(opts.now) : new Date();
  try {
    const rec = await conversations.recordInbound(prisma, {
      from: params.From,
      body: params.Body,
      messageSid: params.MessageSid || params.SmsSid,
      now,
    }, env);
    if (!rec.ok) return { recorded: false, reason: rec.reason };
    if (rec.duplicate) return { recorded: true, duplicate: true };
    const link = await conversations.createReplyLink(prisma, {
      conversationId: rec.conversationId, messageId: rec.messageId, now,
    });
    const autoReply = await conversations.claimAutoReply(prisma, rec.conversationId, now);
    return {
      recorded: true,
      duplicate: false,
      replyUrl: conversations.replyLinkUrl(replyOrigin(env), link.token),
      autoReply,
    };
  } catch (err) {
    console.warn('[twilio-inbound]', { action: 'conversation_unavailable', error: String(err?.code || err?.name || 'error').slice(0, 32) });
    return { recorded: false, reason: 'conversation_unavailable' };
  }
}

async function handleInboundSms(params = {}, opts = {}) {
  const env = opts.env || process.env;
  const { ownerReplyEnabled } = require('./sms-conversations');
  const ownerReply = ownerReplyEnabled(env);
  let type = complianceKeyword(params);
  let conversationalReply = false;
  if (ownerReply && type === 'START') {
    const optIn = await classifyOptInEvent(params, type);
    if (optIn.unavailable) {
      console.warn('[twilio-inbound] suppression_unavailable');
      return { statusCode: 503, body: '', action: 'suppression_unavailable' };
    }
    if (optIn.conversational) {
      type = '';
      conversationalReply = true;
    }
  }
  if (type === 'STOP' || type === 'START') {
    return applyConsentCommand(params, type, opts);
  }
  // Advanced Opt-Out sends the configured STOP/HELP response. Returning empty
  // TwiML prevents a duplicate application-generated message. START/UNSTOP
  // clear only the application suppression and do not send a message.
  if (type === 'HELP') {
    return { statusCode: 200, twiml: emptyTwiml(), action: 'help' };
  }
  const { readPhoneSuppression } = require('./sms-suppression');
  const suppression = await readPhoneSuppression(params.From);
  if (!suppression.ok) {
    console.warn('[twilio-inbound] suppression_unavailable');
    return { statusCode: 503, twiml: emptyTwiml(), action: 'suppression_unavailable' };
  }
  if (suppression.suppressed) {
    return { statusCode: 200, twiml: emptyTwiml(), action: 'suppressed' };
  }

  const conversation = ownerReply ? await recordConversation(params, opts, env) : null;
  if (conversation?.duplicate) {
    // Twilio retried a delivery we already stored: never forward or reply twice.
    return { statusCode: 200, twiml: emptyTwiml(), action: 'duplicate_inbound' };
  }
  const replyUrl = conversation?.replyUrl || '';
  const sendAutoReply = !conversation?.recorded || conversation.autoReply !== false;

  const relay = inboundSmsTwiml(params, env, { conversationalReply, replyUrl });
  const autoReply = buildInboundAutoReply(env);
  let adminNotify = null;

  if (!relay.forwarded) {
    adminNotify = notifyAdminInboundSms(params, { ...opts, replyUrl }).catch((err) => {
      console.info('[twilio-inbound]', {
        action: 'admin_notify_failed',
        error: String(err?.message || err).slice(0, 48),
      });
      return { ok: false, reason: 'admin_notify_failed' };
    });
    if (opts.awaitAdminNotify === true) {
      await adminNotify;
    }
  }

  let twiml;
  let action;
  if (relay.forwarded) {
    twiml = sendAutoReply ? combineForwardAndReply(relay.body, autoReply) : relay.body;
    action = sendAutoReply ? 'forward_and_reply' : 'forward';
  } else {
    twiml = sendAutoReply ? twimlMessage(autoReply) : emptyTwiml();
    action = sendAutoReply ? 'auto_reply' : 'recorded';
  }

  return {
    statusCode: 200,
    twiml,
    action,
    forwarded: !!relay.forwarded,
    autoReply: sendAutoReply,
    conversationRecorded: !!conversation?.recorded,
    conversationalReply,
    adminNotify,
  };
}

module.exports = {
  STOP_WORDS,
  START_WORDS,
  HELP_WORDS,
  complianceKeyword,
  buildInboundAutoReply,
  emptyTwiml,
  twimlMessage,
  combineForwardAndReply,
  inboundAdminIdempotencyKey,
  notifyAdminInboundSms,
  handleInboundSms,
};
