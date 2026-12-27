'use strict';
/**
 * F2 pre-activation check (READ-ONLY, docs/engineering/features/f2-reconciliation-budget.md).
 * - ETags: every listed key has one, stable across two strong listings, equal to get() and to MD5(body).
 * - Preservation: mirror-only PostgreSQL rows that My Garage could show with F2 OFF but not ON,
 *   shaped like My Garage; must all be synthetic. Prints counts only (no PII).
 * Env: NETLIFY_AUTH_TOKEN, CD1_PG_RO_URL; run with PGOPTIONS='-c default_transaction_read_only=on'.
 * Usage: node scripts/f2-preactivation-check.js [--inventory <out.json>] [--compare <before.json>]
 *   --inventory writes the shaped Blob bookings (key, version, ETag, commercial flag, hashed identity; no PII)
 *     to a PRIVATE path (never the repo). --compare checks a later run against it: every key still present
 *     and shaped, version never lower, commercial count not lower; also reports Blob/PostgreSQL version sync.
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
const arg = (n) => { const i = process.argv.indexOf(n); return i > 0 ? process.argv[i + 1] : null; };
const inv = [];
const hid = (id) => crypto.createHash('sha256').update((id.phone || '') + '|' + (id.email || '')).digest('hex').slice(0, 12);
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
  await Promise.all(Array.from({ length: 10 }, async () => { while (keyList.length) { const k = keyList.shift(); const g = await store.getWithMetadata(k, { type: 'text', consistency: 'strong' }).catch(() => null); if (!g) continue; if (g.etag !== l1.get(k)) et.getMismatch++; if (String(g.etag || '').replace(/"/g, '') !== crypto.createHash('md5').update(g.data).digest('hex')) et.md5Mismatch++; let raw = null; try { raw = JSON.parse(g.data); } catch {} const s = raw && shape(raw); if (!s) continue; blobShaped++; const commercial = !SYN.test(String(s.id || k)) && !vis.isArchivedOrTest(s); if (commercial) blobShapedCommercial++; const id = identityKeys(s); inv.push({ key: k, id: String(s.id || k), v: Number(raw.bookingVersion || 0), etag: g.etag || null, commercial, marker: raw.mirrorReconciliation ? raw.mirrorReconciliation.status || 'pending' : null, idh: hid(id) }); if (id.phone) blobIdent.phone.add(id.phone); if (id.email) blobIdent.email.add(id.email); } }));
  const c = new Client({ connectionString: process.env.CD1_PG_RO_URL });
  await c.connect(); await c.query('BEGIN READ ONLY');
  const { rows } = await c.query('SELECT id, "bookingVersion", payload FROM "BookingRecord"');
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
  const pgV = new Map(rows.map((x) => [String(x.id).toUpperCase(), Number(x.bookingVersion || 0)]));
  r.sync = { shaped: inv.length, pgSameVersion: 0, pgMissing: 0, pgBehind: 0, markers: {} };
  for (const b of inv) { const v = pgV.get(b.id.toUpperCase()); if (v === undefined) r.sync.pgMissing++; else if (v >= b.v) r.sync.pgSameVersion++; else r.sync.pgBehind++; if (b.marker) r.sync.markers[b.marker] = (r.sync.markers[b.marker] || 0) + 1; }
  let cmpOk = true;
  if (arg('--compare')) {
    const before = JSON.parse(require('fs').readFileSync(arg('--compare'), 'utf8')).bookings;
    const now = new Map(inv.map((b) => [b.key, b]));
    const cmp = { before: before.length, missing: 0, versionLower: 0, commercialBefore: before.filter((b) => b.commercial).length, commercialNow: inv.filter((b) => b.commercial).length };
    for (const b of before) { const n = now.get(b.key); if (!n) cmp.missing++; else if (n.v < b.v) cmp.versionLower++; }
    cmpOk = cmp.missing === 0 && cmp.versionLower === 0 && cmp.commercialNow >= cmp.commercialBefore;
    r.compare = cmp;
  }
  if (arg('--inventory')) require('fs').writeFileSync(arg('--inventory'), JSON.stringify({ at: new Date().toISOString(), counts: { shaped: inv.length, commercial: blobShapedCommercial }, bookings: inv.sort((a, b) => a.key.localeCompare(b.key)) }));
  r.pass = cmpOk && et.missing === 0 && et.unstable === 0 && et.getMismatch === 0 && et.md5Mismatch === 0 && r.moWithIdentityNonSyntheticPrefix === 0;
  console.log(JSON.stringify(r));
  process.exit(r.pass ? 0 : 1);
})().catch((e) => { console.error('ERR', e.message); process.exit(1); });
