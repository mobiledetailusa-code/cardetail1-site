// F5: owner view of notification delivery state.
// Gate: CD1_NOTIFICATION_DELIVERY_STATE=true (absent = off: every call returns 404).
// Requires the existing admin session; writes are JSON-only.
//
//   GET  ?view=attention|recent[&days=1..30]           → items, counts
//   POST {action:'resolve', channel:'sms'|'email', id,
//         resolution}                                   → resolved item
//
// Resolution never sends a message. No full phone number, address or message
// body is returned or logged.

'use strict';
require('../lib/runtime-isolation').enforceRuntimeIsolation();

const { verifyAdminRequest } = require('../lib/admin-security');
const { jsonCors } = require('../lib/tech-security');
const { deliveryStateEnabled } = require('../lib/notification-delivery-state');
const admin = require('../lib/notification-delivery-admin');

const HEADERS = { 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex' };
const MAX_BODY_BYTES = 4 * 1024;

let deps = null;
function __setDependenciesForTests(next) { deps = next || null; }

function reply(status, body) {
  return jsonCors(status, body, HEADERS);
}

function prismaClient() {
  if (deps && deps.prisma) return deps.prisma;
  return require('../lib/prisma').tryGetPrisma();
}

exports.handler = async (event = {}) => {
  const env = (deps && deps.env) || process.env;
  if (event.httpMethod === 'OPTIONS') return reply(204, {});
  if (event.httpMethod !== 'GET' && event.httpMethod !== 'POST') {
    return reply(405, { ok: false, error: 'method_not_allowed' });
  }
  if (!deliveryStateEnabled(env)) return reply(404, { ok: false, error: 'not_enabled' });

  const verify = (deps && deps.verifyAdminRequest) || verifyAdminRequest;
  const session = await verify(event.headers || {});
  if (!session.ok) {
    const notConfigured = session.error === 'missing_admin_config';
    return reply(notConfigured ? 503 : 401, { ok: false, error: notConfigured ? 'admin_not_configured' : 'unauthorized' });
  }

  const prisma = prismaClient();
  if (!prisma || !prisma.smsOutbox) return reply(503, { ok: false, error: 'deliveries_unavailable' });
  const now = deps && deps.now ? new Date(deps.now) : new Date();

  try {
    if (event.httpMethod === 'GET') {
      const q = event.queryStringParameters || {};
      const view = String(q.view || 'attention');
      if (view !== 'attention' && view !== 'recent') return reply(400, { ok: false, error: 'unknown_view' });
      const result = await admin.listDeliveries(prisma, { view, days: q.days, now });
      return reply(200, { ok: true, ...result });
    }

    const headers = event.headers || {};
    const ctype = String(headers['content-type'] || headers['Content-Type'] || '').toLowerCase();
    if (!ctype.startsWith('application/json')) return reply(415, { ok: false, error: 'json_required' });
    const raw = event.isBase64Encoded ? Buffer.from(String(event.body || ''), 'base64').toString('utf8') : String(event.body || '');
    if (Buffer.byteLength(raw, 'utf8') > MAX_BODY_BYTES) return reply(413, { ok: false, error: 'body_too_large' });
    let body;
    try { body = JSON.parse(raw || '{}'); } catch { return reply(400, { ok: false, error: 'invalid_json' }); }
    if (String(body.action || '') !== 'resolve') return reply(400, { ok: false, error: 'unknown_action' });
    const item = await admin.resolveDelivery(prisma, {
      channel: String(body.channel || ''),
      id: String(body.id || ''),
      resolution: String(body.resolution || ''),
      actor: session.username,
      now,
    });
    return reply(200, { ok: true, item });
  } catch (err) {
    if (err instanceof admin.DeliveryAdminError) return reply(err.status, { ok: false, error: err.code });
    console.error('[admin-notification-deliveries] failed', String((err && (err.code || err.name)) || 'error').slice(0, 40));
    return reply(500, { ok: false, error: 'deliveries_unavailable' });
  }
};

exports.__setDependenciesForTests = __setDependenciesForTests;
