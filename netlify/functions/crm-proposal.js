// Customer side of a CRM assisted-booking proposal (CRM Phase 2).
//
// POST { action: 'view',   token }                                  → proposal summary
// POST { action: 'accept', token, agreeTerms, termsVersion, quoteHash } → booking request
//
// The token travels in the JSON body (the page reads it from the URL
// fragment), never in a query string, so it is not written to access logs or
// sent as a Referer. Same-origin only (no CORS headers). Gate
// CD1_CRM_ASSISTED_BOOKING off → 404 and nothing is read.
// Accepting creates an ordinary pending-review appointment through the
// existing administrative path and atomic capacity; nothing is sent to anyone.

'use strict';
require('../lib/runtime-isolation').enforceRuntimeIsolation();

const assisted = require('../lib/crm-assisted-booking');
const { CrmError } = require('../lib/crm-leads');

const MAX_BODY_BYTES = 4 * 1024;
const HEADERS = {
  'Content-Type': 'application/json',
  'Cache-Control': 'no-store',
  'Referrer-Policy': 'no-referrer',
  'X-Robots-Tag': 'noindex, nofollow',
  'X-Content-Type-Options': 'nosniff',
};

let depsOverride = null;
let rateLimitOverride = null;

function __setProposalDependenciesForTests({ deps, rateLimit } = {}) {
  depsOverride = deps || null;
  rateLimitOverride = rateLimit || null;
}

function reply(statusCode, body, extra = {}) {
  return { statusCode, headers: { ...HEADERS, ...extra }, body: JSON.stringify(body) };
}

// Public error codes only; anything else is a generic failure.
const PUBLIC_ERRORS = new Set([
  'invalid_link', 'link_unavailable', 'terms_not_accepted', 'terms_changed', 'quote_mismatch',
  'proposal_expired', 'proposal_cancelled', 'proposal_slot_unavailable', 'proposal_price_changed',
  'slot_unavailable', 'price_changed', 'acceptance_in_progress', 'booking_unavailable',
]);

async function rateLimited(event, action) {
  if (rateLimitOverride) return rateLimitOverride(event, action);
  const { enforcePublicRateLimit } = require('../lib/public-rate-limit');
  return enforcePublicRateLimit(event, { endpoint: 'crm-proposal', action, failClosed: action === 'accept' });
}

exports.handler = async (event) => {
  if (!assisted.assistedBookingEnabled(process.env)) return reply(404, { ok: false, error: 'not_found' });
  if (event.httpMethod !== 'POST') return reply(405, { ok: false, error: 'method_not_allowed' }, { Allow: 'POST' });
  const headers = event.headers || {};
  const ctype = String(headers['content-type'] || headers['Content-Type'] || '').toLowerCase();
  if (!ctype.startsWith('application/json')) return reply(415, { ok: false, error: 'json_required' });
  const raw = event.body || '';
  if (Buffer.byteLength(raw, 'utf8') > MAX_BODY_BYTES) return reply(413, { ok: false, error: 'body_too_large' });
  let body;
  try { body = JSON.parse(raw || '{}'); } catch { return reply(400, { ok: false, error: 'invalid_json' }); }
  const action = String(body.action || '');
  if (action !== 'view' && action !== 'accept') return reply(400, { ok: false, error: 'unknown_action' });

  const limited = await rateLimited(event, action);
  if (limited && limited.blocked) return limited.response || reply(429, { ok: false, error: 'rate_limited' });

  try {
    if (action === 'view') {
      const result = await assisted.viewProposal(body.token, depsOverride || undefined);
      return reply(200, { ok: true, ...result });
    }
    let ip = '';
    try { ip = require('../lib/public-rate-limit').normalizeClientIp(event) || ''; } catch { ip = ''; }
    const result = await assisted.acceptProposal(body.token, {
      agreeTerms: body.agreeTerms === true,
      termsVersion: body.termsVersion,
      quoteHash: body.quoteHash,
    }, { ip, userAgent: String(headers['user-agent'] || headers['User-Agent'] || '').slice(0, 300) }, depsOverride || undefined);
    return reply(200, { ok: true, ...result });
  } catch (e) {
    if (e instanceof CrmError) {
      const code = PUBLIC_ERRORS.has(e.code) ? e.code : (e.code === 'assisted_booking_disabled' ? 'not_found' : 'unavailable');
      const out = { ok: false, error: code };
      if (e.retryable) out.retryable = true;
      if (e.code === 'terms_changed') out.termsVersion = e.termsVersion;
      return reply(e.status || 400, out);
    }
    console.error('[crm-proposal] failed', String(e && e.message || e).slice(0, 120));
    return reply(500, { ok: false, error: 'unavailable' });
  }
};

exports.__setProposalDependenciesForTests = __setProposalDependenciesForTests;
