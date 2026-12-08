/**
 * Applies the verified Census ZCTA coordinate corrections to the travel ZIP table.
 *
 *   node scripts/apply-census-zip-coords.mjs          # patch both tables
 *   node scripts/apply-census-zip-coords.mjs --check  # exit 1 if a table is not patched
 *
 * Source of every new coordinate: the 2020 Census ZIP Code Tabulation Area interior
 * point (INTPTLAT / INTPTLON), read on 2026-12-08 from the TIGERweb service
 * PUMA_TAD_TAZ_UGA_ZCTA/MapServer/7. The values live in
 * docs/data/zip-census-coord-corrections-2026-12-08.csv; this script never fetches.
 *
 * The manifest only holds ZIPs whose travel fee, in/out-of-area result and zone band
 * stay exactly the same after the correction. This script re-checks that rule against
 * the real fee formula and refuses to write if any ZIP would change. Corrections that
 * move a fee or the service-area boundary are a commercial decision and are not here.
 *
 * Server and browser tables are written together: a mismatch causes price_mismatch.
 */
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);
const SERVER = path.join(ROOT, 'netlify/lib/data/service-area-zip-coords.js');
const CLIENT = path.join(ROOT, 'assets/travel-fee-client.js');
const MANIFEST = path.join(ROOT, 'docs/data/zip-census-coord-corrections-2026-12-08.csv');
const check = process.argv.includes('--check');

const { base, packed } = require(SERVER);
const { travelFeeFromMiles, crossHudsonSurchargeForZip, ROAD_FACTOR } = require('../netlify/lib/travel-fee');

const R = 3958.8;
const rad = (d) => (d * Math.PI) / 180;
const miles = (p) => {
  const h = Math.sin(rad(p.lat - base.lat) / 2) ** 2
    + Math.cos(rad(base.lat)) * Math.cos(rad(p.lat)) * Math.sin(rad(p.lon - base.lon) / 2) ** 2;
  return Math.round(2 * R * Math.asin(Math.sqrt(h)) * ROAD_FACTOR);
};
const band = (m) => (m <= 50 ? 'included' : m <= 75 ? 'extended' : m <= 100 ? 'long' : 'max');
const outcome = (zip, p) => {
  const m = miles(p);
  const f = travelFeeFromMiles(m);
  return f == null ? 'out' : `${f + crossHudsonSurchargeForZip(zip)}|${band(m)}`;
};

const fixes = new Map();
for (const line of fs.readFileSync(MANIFEST, 'utf8').split(/\r?\n/).slice(1)) {
  if (!line.trim()) continue;
  const [zip, , , lat, lon] = line.split(',');
  fixes.set(zip, `${Number(lat)},${Number(lon)}`);
}

const entries = packed.split(';').filter(Boolean);
let changed = 0;
const problems = [];
const next = entries.map((entry) => {
  const [zip, ll] = entry.split(':');
  const fix = fixes.get(zip);
  if (!fix) return entry;
  if (fix === ll) return entry;
  const [a, b] = ll.split(',').map(Number);
  const [c, d] = fix.split(',').map(Number);
  if (outcome(zip, { lat: a, lon: b }) !== outcome(zip, { lat: c, lon: d })) problems.push(zip);
  changed++;
  return `${zip}:${fix}`;
}).join(';');

const missing = [...fixes.keys()].filter((z) => !entries.some((e) => e.startsWith(`${z}:`)));
if (missing.length) problems.push(...missing.map((z) => `${z}(absent)`));
if (problems.length) {
  console.error(`refusing: ${problems.length} ZIP(s) would change fee/eligibility or are absent: ${problems.slice(0, 20).join(' ')}`);
  process.exit(1);
}

const serverText = fs.readFileSync(SERVER, 'utf8');
const clientText = fs.readFileSync(CLIENT, 'utf8');
if (!serverText.includes(packed) || !clientText.includes(`var PACKED = "${packed}"`)) {
  console.error('server and browser tables differ; regenerate them together first');
  process.exit(1);
}
if (check) {
  if (changed) {
    console.error(`${changed} ZIP(s) still carry the pre-correction coordinates`);
    process.exit(1);
  }
  console.log(`ok: ${fixes.size} Census corrections present in both tables`);
  process.exit(0);
}
fs.writeFileSync(SERVER, serverText.replace(packed, next));
fs.writeFileSync(CLIENT, clientText.replace(`var PACKED = "${packed}"`, `var PACKED = "${next}"`));
console.log(`patched ${changed} ZIP(s); fee, eligibility and zone band unchanged for all`);
