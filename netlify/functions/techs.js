// netlify/functions/techs.js
// Stores the technician roster (name + phone) centrally in Netlify Blobs so the
// auction can SMS techs when a job is posted. Admin-protected save/list.
//
// Env: ADMIN_DASH_PASSWORD (to save/list).
//
//   POST {action:'save', techs:[{id,name,phone}]}  (x-admin-key)  → save roster
//   GET  ?action=list                              (x-admin-key)  → list roster

require('../lib/runtime-isolation').enforceRuntimeIsolation();
const json = (status, body) => ({
  statusCode: status,
  headers: {
    'Content-Type': 'application/json',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'Content-Type, x-admin-key',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Cache-Control': 'no-store',
  },
  body: JSON.stringify(body),
});

async function rosterStore() {
  const { getStore } = require('../lib/guarded-blobs');
  const siteID = process.env.NETLIFY_SITE_ID;
  const token = process.env.NETLIFY_AUTH_TOKEN;
  return (siteID && token) ? getStore({ name: 'cd1-techs', siteID, token }) : getStore('cd1-techs');
}

const { verifyAdminKey } = require('../lib/tech-security');

exports.handler = async (event) => {
  if (event.httpMethod === 'OPTIONS') return json(204, {});
  if (event.httpMethod !== 'GET' && event.httpMethod !== 'POST') return json(405, { ok: false, error: 'method_not_allowed' });

  const auth = await verifyAdminKey(event.headers || {});
  if (!auth.ok) {
    const status = auth.error === 'missing_admin_config' ? 503 : 401;
    return json(status, { ok: false, error: auth.error || 'unauthorized' });
  }

  try {
    const s = await rosterStore();
    if (event.httpMethod === 'POST') {
      const p = JSON.parse(event.body || '{}');
      const techs = (Array.isArray(p.techs) ? p.techs : [])
        .filter(t => t && t.phone)
        .map(t => ({ id: t.id || ('TECH-' + (t.phone || '').replace(/\D/g, '')), name: t.name || 'Technician', phone: String(t.phone) }));
      await s.setJSON('roster', techs);
      return json(200, { ok: true, count: techs.length });
    }
    const roster = (await s.get('roster', { type: 'json' })) || [];
    return json(200, { ok: true, techs: roster });
  } catch (e) {
    return json(500, { ok: false, error: e.message });
  }
};
