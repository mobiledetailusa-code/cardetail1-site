// Owner quick reply to customer texts from the business number (option B).
// Gate: CD1_SMS_OWNER_REPLY=true (absent = off: every call returns 404).
// Requires the existing admin session; writes are JSON-only (no CSRF from a
// cross-site form). A reply link token only names a conversation.
//
//   POST {action:'resolve', token}                         → {conversationId}
//   GET  ?view=thread&conversationId=…                     → thread, booking, limits
//   POST {action:'measure', text}                          → segments, estimated cost
//   POST {action:'reply', conversationId, text,
//         clientRequestId, expectedRecipientLast4}         → queued/sent status
//
// No message body or full phone number is ever logged.

'use strict';
require('../lib/runtime-isolation').enforceRuntimeIsolation();

const { verifyAdminRequest } = require('../lib/admin-security');
const { jsonCors } = require('../lib/tech-security');
const conversations = require('../lib/sms-conversations');

const HEADERS = { 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex' };
const MAX_BODY_BYTES = 8 * 1024;

let deps = null;
function __setDependenciesForTests(next) { deps = next || null; }

function reply(status, body) {
  return jsonCors(status, body, HEADERS);
}

function prismaClient() {
  if (deps && deps.prisma) return deps.prisma;
  return require('../lib/prisma').tryGetPrisma();
}

function errorReply(err) {
  if (err instanceof conversations.ConversationError) {
    const body = { ok: false, error: err.code };
    for (const key of ['usage', 'segments', 'maxSegments', 'maxChars']) {
      if (err[key] !== undefined) body[key] = err[key];
    }
    return reply(err.status || 400, body);
  }
  console.error('[admin-sms-conversations] failed', String(err?.code || err?.name || 'error').slice(0, 40));
  return reply(500, { ok: false, error: 'conversations_unavailable' });
}

exports.handler = async (event = {}) => {
  const env = (deps && deps.env) || process.env;
  if (event.httpMethod === 'OPTIONS') return reply(204, {});
  if (event.httpMethod !== 'GET' && event.httpMethod !== 'POST') {
    return reply(405, { ok: false, error: 'method_not_allowed' });
  }
  if (!conversations.ownerReplyEnabled(env)) return reply(404, { ok: false, error: 'not_enabled' });

  const verify = (deps && deps.verifyAdminRequest) || verifyAdminRequest;
  const admin = await verify(event.headers || {});
  if (!admin.ok) {
    const notConfigured = admin.error === 'missing_admin_config';
    return reply(notConfigured ? 503 : 401, { ok: false, error: notConfigured ? 'admin_not_configured' : 'unauthorized' });
  }

  const prisma = prismaClient();
  if (!prisma || !prisma.smsConversation) return reply(503, { ok: false, error: 'conversations_unavailable' });
  const now = deps && deps.now ? new Date(deps.now) : new Date();

  try {
    if (event.httpMethod === 'GET') {
      const q = event.queryStringParameters || {};
      if (String(q.view || '') !== 'thread') return reply(400, { ok: false, error: 'unknown_view' });
      const thread = await conversations.loadThread(prisma, q.conversationId, { now, env });
      return reply(200, { ok: true, ...thread });
    }

    const headers = event.headers || {};
    const ctype = String(headers['content-type'] || headers['Content-Type'] || '').toLowerCase();
    if (!ctype.startsWith('application/json')) return reply(415, { ok: false, error: 'json_required' });
    const raw = event.isBase64Encoded ? Buffer.from(String(event.body || ''), 'base64').toString('utf8') : String(event.body || '');
    if (Buffer.byteLength(raw, 'utf8') > MAX_BODY_BYTES) return reply(413, { ok: false, error: 'body_too_large' });
    let body;
    try { body = JSON.parse(raw || '{}'); } catch { return reply(400, { ok: false, error: 'invalid_json' }); }
    const action = String(body.action || '');

    if (action === 'resolve') {
      const link = await conversations.resolveReplyLink(prisma, body.token, now);
      await conversations.auditAccess(prisma, admin.username, 'sms.reply_link_opened', { conversationId: link.conversationId });
      return reply(200, { ok: true, conversationId: link.conversationId, expiresAt: link.expiresAt.toISOString() });
    }
    if (action === 'measure') {
      const m = conversations.measureOwnerReply(body.text);
      return reply(200, {
        ok: true,
        valid: m.ok,
        error: m.ok ? undefined : m.error,
        segments: m.segments || 0,
        maxSegments: conversations.MAX_SEGMENTS,
        encoding: m.encoding || null,
        characters: m.characters || 0,
        estimatedCostMicros: m.estimatedCostMicros || 0,
      });
    }
    if (action === 'reply') {
      if (body.to !== undefined || body.toE164 !== undefined || body.phone !== undefined) {
        // The recipient always comes from the conversation, never the client.
        return reply(400, { ok: false, error: 'recipient_not_accepted' });
      }
      const result = await conversations.sendOwnerReply(prisma, {
        conversationId: body.conversationId,
        text: body.text,
        clientRequestId: body.clientRequestId,
        expectedRecipientLast4: body.expectedRecipientLast4,
      }, {
        env,
        now,
        actor: admin.username,
        provider: deps && deps.provider,
        kick: !(deps && deps.kick === false),
      });
      if (!result.ok) return reply(503, result);
      return reply(result.replayed ? 200 : 201, result);
    }
    return reply(400, { ok: false, error: 'unknown_action' });
  } catch (err) {
    return errorReply(err);
  }
};

exports.__setDependenciesForTests = __setDependenciesForTests;
