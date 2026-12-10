// Owner CRM (Phase 1) — manual leads, follow-ups and read-only customer overview.
// Requires the existing admin session. No customer communications are sent
// from here; it only records what the owner did.

require('../lib/runtime-isolation').enforceRuntimeIsolation();
const { verifyAdminRequest } = require('../lib/admin-security');
const { jsonCors } = require('../lib/tech-security');
const crm = require('../lib/crm-leads');
const { buildCustomerOverview } = require('../lib/crm-customer-overview');

const HEADERS = { 'Cache-Control': 'no-store' };
const MAX_BODY_BYTES = 16 * 1024;

function reply(status, body) {
  return jsonCors(status, body, HEADERS);
}

async function findAccountsWithPrisma(query) {
  const { tryGetPrisma } = require('../lib/prisma');
  const prisma = tryGetPrisma();
  if (!prisma) throw new Error('identity_unavailable');
  const { findAccountsByContact } = require('../lib/customer-account-service');
  return findAccountsByContact(prisma, query);
}

let findAccountsImpl = findAccountsWithPrisma;
let overviewDepsImpl = null;

function __setCrmDependenciesForTests({ findAccounts, overviewDeps } = {}) {
  findAccountsImpl = findAccounts || findAccountsWithPrisma;
  overviewDepsImpl = overviewDeps || null;
}

function errorReply(e) {
  if (e instanceof crm.CrmError) {
    const body = { ok: false, error: e.code };
    if (e.existing) body.existing = e.existing;
    if (e.accounts) body.accounts = e.accounts;
    if (e.current) body.current = e.current;
    return reply(e.status || 400, body);
  }
  console.error('[admin-crm] failed', String(e && e.message || e).slice(0, 120));
  return reply(500, { ok: false, error: 'crm_unavailable' });
}

exports.handler = async (event) => {
  if (event.httpMethod === 'OPTIONS') return reply(204, {});
  if (event.httpMethod !== 'GET' && event.httpMethod !== 'POST') {
    return reply(405, { ok: false, error: 'method_not_allowed' });
  }

  const admin = await verifyAdminRequest(event.headers || {});
  if (!admin.ok) {
    const notConfigured = admin.error === 'missing_admin_config';
    return reply(notConfigured ? 503 : 401, { ok: false, error: notConfigured ? 'admin_not_configured' : 'unauthorized' });
  }

  try {
    if (event.httpMethod === 'GET') {
      const q = event.queryStringParameters || {};
      const view = String(q.view || 'dashboard').toLowerCase();

      if (view === 'dashboard') {
        const { leads, truncated } = await crm.listCrmLeads({ limit: 2000 });
        return reply(200, { ok: true, truncated, ...crm.buildDashboard(leads) });
      }
      if (view === 'lookup') {
        const result = await crm.lookupContact({ phone: q.phone, email: q.email }, { findAccounts: findAccountsImpl });
        return reply(200, { ok: true, ...result });
      }
      if (view === 'lead') {
        const lead = await crm.getLead(q.leadId);
        if (!lead) return reply(404, { ok: false, error: 'not_found' });
        return reply(200, { ok: true, lead: crm.projectLeadDetail(lead) });
      }
      if (view === 'customer') {
        let phone = null;
        if (q.phone) {
          const { normalizeUsPhoneDigits } = require('../lib/phone-auth');
          phone = normalizeUsPhoneDigits(q.phone);
          if (!phone) return reply(400, { ok: false, error: 'invalid_phone' });
        }
        const customerAccountId = q.customerAccountId ? String(q.customerAccountId).slice(0, 64) : null;
        if (!phone && !customerAccountId) return reply(400, { ok: false, error: 'customer_query_required' });
        const overview = await buildCustomerOverview({ customerAccountId, phone }, overviewDepsImpl || {});
        if (!overview.ok) return reply(overview.error === 'not_found' ? 404 : 503, overview);
        return reply(200, overview);
      }
      return reply(400, { ok: false, error: 'unknown_view' });
    }

    // JSON-only writes: a cross-site HTML form cannot send application/json
    // without a CORS preflight, so cookie-authenticated CSRF cannot reach here.
    const headers = event.headers || {};
    const ctype = String(headers['content-type'] || headers['Content-Type'] || '').toLowerCase();
    if (!ctype.startsWith('application/json')) return reply(415, { ok: false, error: 'json_required' });
    const raw = event.body || '';
    if (Buffer.byteLength(raw, 'utf8') > MAX_BODY_BYTES) return reply(413, { ok: false, error: 'body_too_large' });
    let body;
    try { body = JSON.parse(raw || '{}'); } catch { return reply(400, { ok: false, error: 'invalid_json' }); }
    const action = String(body.action || '');

    if (action === 'create_lead') {
      const result = await crm.createManualLead(body, { findAccounts: findAccountsImpl });
      return reply(result.replayed ? 200 : 201, { ok: true, replayed: result.replayed, lead: result.lead });
    }
    if (action === 'update_lead') {
      const patch = {};
      for (const k of ['status', 'lostReason', 'estimatedValueCents', 'nextFollowUpDate', 'customerAccountId', 'activity']) {
        if (body[k] !== undefined) patch[k] = body[k];
      }
      const result = await crm.updateLead(body.leadId, body.expectedVersion, patch, { findAccounts: findAccountsImpl });
      return reply(200, { ok: true, changed: result.changed, lead: result.lead });
    }
    return reply(400, { ok: false, error: 'unknown_action' });
  } catch (e) {
    return errorReply(e);
  }
};

exports.__setCrmDependenciesForTests = __setCrmDependenciesForTests;
