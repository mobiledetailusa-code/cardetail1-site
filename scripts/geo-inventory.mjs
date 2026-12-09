#!/usr/bin/env node
/**
 * Full municipal inventory inside 75 straight-line miles of Palisades Park
 * (analysis only; creates no pages).
 *
 * One row per municipality name the booking form knows (index.html ZIP_CITIES,
 * plus the few large towns that table lacks, listed in EXTRA_LABELS), with:
 *   - straight-line miles from the Palisades Park Census point (nearest ZIP), ring
 *     0-25 / 25-50 / 50-75; the 50-mile ring is the objective, 50-75 the optional extension;
 *   - ZIP status from docs/data/zip-census-reconciliation-2026-12-08.csv: a ZIP whose
 *     table point was not corrected because the fee would change
 *     (excluded_commercial_decision) or that cannot be verified is "unresolved";
 *   - travel fee and cross-Hudson surcharge from netlify/lib/travel-fee.js;
 *   - the publishing decision from data/geo/municipal-registry.json.
 *
 *   node scripts/geo-inventory.mjs           # writes docs/seo/geo-inventory-2026-12-09.csv
 *   node scripts/geo-inventory.mjs --check   # exit 1 if the CSV is stale
 */
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const root = path.resolve(import.meta.dirname, '..');
const require = createRequire(import.meta.url);
const Travel = require(path.join(root, 'netlify/lib/travel-fee.js'));
const Geo = require(path.join(root, 'netlify/lib/auto-confirm-geography.js'));
const OUT = 'docs/seo/geo-inventory-2026-12-09.csv';
const MAX_MI = 75;

const REGISTRY = JSON.parse(fs.readFileSync(path.join(root, 'data/geo/municipal-registry.json'), 'utf8'));
const ORIGIN = Geo.REFERENCE_ORIGINS.find((o) => o.id === REGISTRY.origin);

// ZIP -> "Town, ST" from the booking form.
const src = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
const a = src.indexOf('const ZIP_CITIES = {');
const b = src.indexOf('};', a);
const LABEL = new Map([...src.slice(a, b).matchAll(/'(\d{5})':'([^']+)'/g)].map((m) => [m[1], m[2]]));
// Large towns missing from ZIP_CITIES (residential ZIPs only).
const EXTRA_LABELS = {
  'Jersey City, NJ': ['07302', '07304', '07305', '07306', '07307', '07310', '07311'],
  'Bayonne, NJ': ['07002'], 'Bloomfield, NJ': ['07003'], 'Nutley, NJ': ['07110'], 'Livingston, NJ': ['07039'],
  'Trenton, NJ': ['08608', '08609', '08611', '08618', '08629', '08638'],
  'Newark, NJ': ['07102', '07103', '07104', '07105', '07106', '07107', '07108', '07112', '07114'],
};
for (const [label, zips] of Object.entries(EXTRA_LABELS)) for (const z of zips) if (!LABEL.has(z)) LABEL.set(z, label);

const STATUS = new Map();
{
  const lines = fs.readFileSync(path.join(root, 'docs/data/zip-census-reconciliation-2026-12-08.csv'), 'utf8').trim().split(/\r?\n/);
  for (const l of lines.slice(1)) { const c = l.split(','); STATUS.set(c[0], c[1]); }
}
const VERIFIED = Geo.verifiedZips();
const COORDS = Travel.zipCoordIndex();

function hav(p, q) {
  const R = 3958.8; const r = (d) => (d * Math.PI) / 180;
  const h = Math.sin(r(q.lat - p.lat) / 2) ** 2 + Math.cos(r(p.lat)) * Math.cos(r(q.lat)) * Math.sin(r(q.lon - p.lon) / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}

const towns = new Map();
let unlabelled = { '0-25': 0, '25-50': 0, '50-75': 0 };
const ringOf = (mi) => (mi <= 25 ? '0-25' : mi <= 50 ? '25-50' : '50-75');
for (const [zip, pt] of COORDS) {
  const mi = hav(ORIGIN, pt);
  if (mi > MAX_MI) continue;
  const label = LABEL.get(zip);
  if (!label) { unlabelled[ringOf(mi)]++; continue; }
  if (!towns.has(label)) towns.set(label, []);
  towns.get(label).push({ zip, mi });
}

const regByName = new Map(REGISTRY.municipalities.map((m) => [`${m.name}, ${m.state}`, m]));
// Registry entries whose display name differs from the booking label (e.g. Manhattan) match by ZIP; regions never do.
const regByZip = new Map(REGISTRY.municipalities.filter((m) => m.kind !== 'region').map((m) => [m.zip, m]));
const rows = [...towns].map(([label, zs]) => {
  zs.sort((x, y) => x.mi - y.mi || x.zip.localeCompare(y.zip));
  // "Town, ST" or "Town, ST (Neighborhood)".
  const lm = label.match(/^(.*), ([A-Z]{2})(?: \((.*)\))?$/);
  if (!lm) throw new Error(`unexpected ZIP_CITIES label: ${label}`);
  const name = lm[3] ? `${lm[1]} (${lm[3]})` : lm[1];
  const state = lm[2];
  const reg = regByName.get(label) || zs.map((z) => regByZip.get(z.zip)).find(Boolean);
  // PO-box ZIPs (non_zcta_unverifiable) have no homes to price and are ignored.
  const unresolved = zs.filter((z) => STATUS.get(z.zip) === 'excluded_commercial_decision' || (!VERIFIED.has(z.zip) && STATUS.get(z.zip) !== 'non_zcta_unverifiable'));
  const verifiedZips = zs.filter((z) => VERIFIED.has(z.zip));
  const travel = zs.map((z) => Travel.resolveTravelForZip(z.zip));
  const fees = travel.map((t) => t.fee);
  const bridge = Math.max(...travel.map((t) => t.bridgeSurcharge || 0));
  const inRange = travel.every((t) => t.inRange);
  const mi = Math.round(zs[0].mi * 10) / 10;
  let decision;
  if (reg && reg.status === 'published') decision = `published (${reg.template === 'municipal' ? `wave ${reg.wave}` : 'legacy page'})`;
  else if (reg && reg.status === 'deferred') decision = `deferred: ${reg.reason}`;
  else if (unresolved.length) decision = `excluded: unresolved ZIP point/pricing (${unresolved.map((z) => `${z.zip} ${STATUS.get(z.zip) || 'no status'}`).join('; ')})`;
  else if (!verifiedZips.length) decision = 'excluded: no Census-verified ZIP point';
  else if (!inRange) decision = 'excluded: outside the booking range';
  else if (reg && reg.status === 'candidate') decision = `candidate (wave ${reg.wave})`;
  else decision = 'inventory only (no page planned)';
  return {
    municipality: name, state, county: reg ? REGISTRY.counties[reg.county].name : '',
    zips: zs.map((z) => z.zip).join(' '), straightMi: mi, ring: ringOf(mi),
    verifiedZips: verifiedZips.length, unresolvedZips: unresolved.length,
    travelFeeMin: Math.min(...fees), travelFeeMax: Math.max(...fees), bridgeSurcharge: bridge,
    page: reg && reg.status === 'published' ? reg.path : '', decision,
  };
});
rows.sort((x, y) => x.straightMi - y.straightMi || x.municipality.localeCompare(y.municipality));

const cols = ['municipality', 'state', 'county', 'zips', 'straightMi', 'ring', 'verifiedZips', 'unresolvedZips', 'travelFeeMin', 'travelFeeMax', 'bridgeSurcharge', 'page', 'decision'];
const cell = (v) => (/[,"]/.test(String(v)) ? `"${String(v).replace(/"/g, '""')}"` : String(v));
const csv = [cols.join(','), ...rows.map((r) => cols.map((c) => cell(r[c])).join(',')),
  `# unlabelled ZIPs within ${MAX_MI} mi (no municipality name in the booking table): 0-25 ${unlabelled['0-25']}; 25-50 ${unlabelled['25-50']}; 50-75 ${unlabelled['50-75']}`].join('\n') + '\n';

const outPath = path.join(root, OUT);
if (process.argv.includes('--check')) {
  const cur = fs.existsSync(outPath) ? fs.readFileSync(outPath, 'utf8').replace(/\r\n/g, '\n') : '';
  if (cur !== csv) { console.error(`${OUT} is stale; run node scripts/geo-inventory.mjs`); process.exit(1); }
  console.log(`${OUT}: up to date (${rows.length} municipalities)`);
} else {
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, csv);
  const count = (f) => rows.reduce((m, r) => { const k = f(r); m[k] = (m[k] || 0) + 1; return m; }, {});
  console.log(`${OUT}: ${rows.length} municipalities`, count((r) => r.ring), count((r) => r.decision.replace(/[:(].*/, '').trim()), 'unlabelled', unlabelled);
}
