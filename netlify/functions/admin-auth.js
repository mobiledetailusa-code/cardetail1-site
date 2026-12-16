// Admin sign-in — username + password → opaque session token (never expose password to other APIs).
//
// POST { action:'login', username, password }  → { ok, token, expiresAt }
// POST { action:'validate', token }            → { ok, username, expiresAt }
// POST { action:'logout', token }              → { ok }
//
// Env: ADMIN_USERNAME (default: admin), ADMIN_DASH_PASSWORD, ADMIN_SESSION_SECRET (required in production)

require('../lib/runtime-isolation').enforceRuntimeIsolation();
const { jsonCors } = require('../lib/tech-security');
const {
  getAdminConfig,
  verifyAdminCredentials,
  createAdminSession,
  validateAdminToken,
  destroyAdminSession,
  checkLoginRateLimit,
  recordLoginFailure,
  clearLoginFailures,
  clientIp,
  getSessionSecretStatus,
  adminSessionCookieHeader,
  clearAdminSessionCookieHeader,
  parseAdminCookies,
} = require('../lib/admin-security');

exports.handler = async (event) => {
  if (event.httpMethod === 'OPTIONS') return jsonCors(204, {});
  if (event.httpMethod !== 'POST') return jsonCors(405, { ok: false, error: 'method_not_allowed' });

  let body;
  try { body = JSON.parse(event.body || '{}'); }
  catch { return jsonCors(400, { ok: false, error: 'invalid_request' }); }

  const action = String(body.action || 'login').toLowerCase();
  const hdrToken = ((event.headers && (event.headers['x-admin-key'] || event.headers['X-Admin-Key'])) || '').trim();
  const cookieToken = String(parseAdminCookies(event.headers)[require('../lib/admin-security').ADMIN_COOKIE_NAME] || '').trim();

  if (action === 'validate') {
    const token = String(body.token || hdrToken || cookieToken || '').trim();
    const session = await validateAdminToken(token);
    if (!session) return jsonCors(401, { ok: false, error: 'invalid_session' });
    return jsonCors(200, { ok: true, username: session.username, expiresAt: session.expiresAt });
  }

  if (action === 'logout') {
    const token = String(body.token || hdrToken || cookieToken || '').trim();
    await destroyAdminSession(token);
    // Clear the shared HttpOnly session cookie so every tab of this browser loses auth
    // on its next request. (Stateless v1 tokens still expire at their TTL.)
    return jsonCors(200, { ok: true }, { 'Set-Cookie': clearAdminSessionCookieHeader() });
  }

  const cfg = getAdminConfig();
  if (!cfg.configured) return jsonCors(503, { ok: false, error: 'missing_admin_config' });

  const secretStatus = getSessionSecretStatus();
  if (!secretStatus.ok) {
    return jsonCors(503, { ok: false, error: secretStatus.error || 'missing_admin_session_secret' });
  }

  const ip = clientIp(event);
  const rate = await checkLoginRateLimit(ip);
  if (!rate.ok) {
    await require('../lib/ops-event-log').recordEvent('security.admin_login_rate_limited');
    return jsonCors(429, { ok: false, error: 'too_many_attempts', retryAfterMs: rate.retryAfterMs });
  }

  const username = String(body.username || '').trim();
  const password = String(body.password || '').trim();
  if (!username || !password) {
    await require('../lib/ops-event-log').recordEvent('security.admin_login_failed', { reason: 'missing_credentials' });
    return jsonCors(401, { ok: false, error: 'invalid_credentials' });
  }

  if (!verifyAdminCredentials(username, password)) {
    await recordLoginFailure(ip);
    await require('../lib/ops-event-log').recordEvent('security.admin_login_failed', { reason: 'invalid_credentials' });
    return jsonCors(401, { ok: false, error: 'invalid_credentials' });
  }

  await clearLoginFailures(ip);
  await require('../lib/ops-event-log').recordEvent('security.admin_login_succeeded');
  let sess;
  try {
    sess = await createAdminSession(username);
  } catch {
    return jsonCors(503, { ok: false, error: 'missing_admin_session_secret' });
  }
  // Set an HttpOnly, Secure, SameSite=Lax session cookie in addition to returning the
  // token. The cookie is shared across all same-origin tabs, so a newly opened Admin /
  // Owner Studio tab authenticates automatically without copying the sessionStorage token.
  const maxAgeSec = Math.floor((sess.expiresAt - Date.now()) / 1000);
  return jsonCors(200, {
    ok: true,
    token: sess.token,
    expiresAt: sess.expiresAt,
    username: cfg.username,
  }, { 'Set-Cookie': adminSessionCookieHeader(sess.token, { maxAgeSec }) });
};
