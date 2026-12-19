'use strict';
/**
 * F2 pre-activation check (READ-ONLY, docs/engineering/features/f2-reconciliation-budget.md).
 * - ETags: every listed key has one, stable across two strong listings, equal to get() and to MD5(body).
 * - Preservation: mirror-only PostgreSQL rows that My Garage could show with F2 OFF but not ON,
 *   shaped like My Garage; must all be synthetic. Prints counts only (no PII).
 * Env: NETLIFY_AUTH_TOKEN, CD1_PG_RO_URL; run with PGOPTIONS='-c default_transaction_read_only=on'.
 * Usage: node scripts/f2-preactivation-check.js
 */
const path = require('path');
const repo = path.join(__dirname, '..');
const crypto = require('crypto');
if (!process.env.NETLIFY_AUTH_TOKEN || !process.env.CD1_PG_RO_URL) { console.error('set NETLIFY_AUTH_TOKEN and CD1_PG_RO_URL'); process.exit(2); }
const { getStore } = require(path.join(repo, 'netlify/lib/guarded-blobs'));
const vis = require(path.join(repo, 'netlify/lib/booking-visibility'));
const { adaptHistoricalBooking } = require(path.join(repo, 'netlify/lib/historical-adapter'));
const { identityKeys } = require(path.join(repo, 'netlify/lib/booking-history'));
const { Client } = require('pg');
const store = getStore({ name: 'cd1-bookings', siteID: 'd7e5f77c-1f0b-4209-a9df-3d6aae380dd0', token: process.env.NETLIFY_AUTH_TOKEN, consistency: 'strong' });
const SYN = /^(TESTDB-|TESTMIRROR-|CD1-TOK|CD1-IDX|CD1-BENCH|CASH-FB-|PR4-|CD1-(ADD|ADDON|VADD|LEGACY|CAS|CONF|DECIDE|B1|PR4|TRAILER|LIFECYCLE)\b)/i;
const shape = (raw) => { const a = adaptHistoricalBooking(raw); if (!a.ok || !a.booking) return null; return vis.isVisibleSubmittedBooking(a.booking, { includeArchivedTest: true }) ? a.booking : null; };
(async () => {
  const etags = async () => { const m = new Map(); for await (const p of store.list({ paginate: true })) for (const b of p.blobs) m.set(b.key, b.etag || null); return m; };
  const l1 = await etags(); const l2 = await etags();
  const et = { keys: l1.size, missing: 0, unstable: 0, getMismatch: 0, md5Mismatch: 0 };
  for (const [k, e] of l1) { if (!e) et.missing++; if (l2.get(k) !== e) et.unstable++; }
  const keys = new Set();
  const blobIdent = { phone: new Set(), email: new Set() };
  const keyList = [];
  for await (const page of store.list({ paginate: true })) for (const b of page.blobs) { keys.add(b.key.toUpperCase()); if (!vis.isInternalBookingStoreKey(b.key)) keyList.push(b.key); }
  let blobShaped = 0, blobShapedCommercial = 0;
  await Promise.all(Array.from({ length: 10 }, async () => { while (keyList.length) { const k = keyList.shift(); const g = await store.getWithMetadata(k, { type: 'text', consistency: 'strong' }).catch(() => null); if (!g) continue; if (g.etag !== l1.get(k)) et.getMismatch++; if (String(g.etag || '').replace(/"/g, '') !== crypto.createHash('md5').update(g.data).digest('hex')) et.md5Mismatch++; let raw = null; try { raw = JSON.parse(g.data); } catch {} const s = raw && shape(raw); if (!s) continue; blobShaped++; if (!SYN.test(String(s.id || k)) && !vis.isArchivedOrTest(s)) blobShapedCommercial++; const id = identityKeys(s); if (id.phone) blobIdent.phone.add(id.phone); if (id.email) blobIdent.email.add(id.email); } }));
  const c = new Client({ connectionString: process.env.CD1_PG_RO_URL });
  await c.connect(); await c.query('BEGIN READ ONLY');
  const { rows } = await c.query('SELECT id, payload FROM "BookingRecord"');
  await c.query('ROLLBACK'); await c.end();
  const r = { etags: et, blobShaped, blobShapedCommercial, mirrorOnly: 0, moShaped: 0, moWithIdentity: 0, moWithIdentitySynthetic: 0, moWithIdentityNonSyntheticPrefix: 0, moNonSynArchivedTest: 0, moNonSynSharesBlobIdentity: 0, nonSynSamples: [] };
  for (const row of rows) {
    if (keys.has(String(row.id).toUpperCase())) continue;
    r.mirrorOnly++;
    const s = shape({ ...(row.payload || {}), id: (row.payload && row.payload.id) || row.id });
    if (!s) continue; r.moShaped++;
    const id = identityKeys(s);
    if (!id.phone && !id.email) continue;
    r.moWithIdentity++;
    if (SYN.test(String(row.id))) { r.moWithIdentitySynthetic++; continue; }
    r.moWithIdentityNonSyntheticPrefix++;
    if (vis.isArchivedOrTest(s)) r.moNonSynArchivedTest++;
    if ((id.phone && blobIdent.phone.has(id.phone)) || (id.email && blobIdent.email.has(id.email))) r.moNonSynSharesBlobIdentity++;
    if (r.nonSynSamples.length < 15) r.nonSynSamples.push({ id: String(row.id).slice(0, 10), st: s.status || null, js: s.jobStatus || null, created: String(s.createdAt || '').slice(0, 10), test: /555/.test(id.phone.slice(3, 6)) || /example|test/i.test(id.email) });
  }
  r.pass = et.missing === 0 && et.unstable === 0 && et.getMismatch === 0 && et.md5Mismatch === 0 && r.moWithIdentityNonSyntheticPrefix === 0;
  console.log(JSON.stringify(r));
  process.exit(r.pass ? 0 : 1);
})().catch((e) => { console.error('ERR', e.message); process.exit(1); });
