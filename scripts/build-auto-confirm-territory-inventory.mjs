/**
 * Writes the approved automatic-confirmation territory inventory:
 * docs/data/auto-confirm-territory-nj-bergen-base-2026-12-08.csv
 *
 *   node scripts/build-auto-confirm-territory-inventory.mjs          # write
 *   node scripts/build-auto-confirm-territory-inventory.mjs --check  # exit 1 if it differs
 *
 * One row per ZIP the approved territory confirms automatically (before the
 * same-day travel rule, which depends on the day's other jobs). Never fetches.
 */
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT = path.join(ROOT, 'docs/data/auto-confirm-territory-nj-bergen-base-2026-12-08.csv');
const Geo = require('../netlify/lib/auto-confirm-geography');
const Travel = require('../netlify/lib/travel-fee');

const t = Geo.TERRITORIES[0];
const pop = new Map(fs.readFileSync(path.join(ROOT, 'docs/data/zip-census-reconciliation-2026-12-08.csv'), 'utf8')
  .split(/\r?\n/).slice(1).filter(Boolean).map((l) => l.split(',')).map((r) => [r[0], r[4]]));
const rows = [];
for (const z of [...Travel.zipCoordIndex().keys()].sort()) {
  const c = Geo.classifyZip(z);
  if (c.reasons.length) continue;
  const p = Travel.zipCoordIndex().get(z);
  const per = t.autoConfirm.origins.map((o) => Geo.estimatedRoadMiles(o, p));
  rows.push([z, p.lat, p.lon, ...per, c.miles, Travel.resolveTravelForZip(z).fee, pop.get(z) || ''].join(','));
}
const header = ['zip', 'lat', 'lon', ...t.autoConfirm.origins.map((o) => `est_road_mi_from_${o.id}`), 'max_est_road_mi', 'fee_usd', 'census_pop2020'].join(',');
const text = `${header}\n${rows.join('\n')}\n`;
if (process.argv.includes('--check')) {
  const cur = fs.existsSync(OUT) ? fs.readFileSync(OUT, 'utf8').replace(/\r\n/g, '\n') : '';
  if (cur !== text) { console.error('territory inventory differs from the approved policy'); process.exit(1); }
  console.log(`ok: ${rows.length} ZIPs in the approved automatic territory`);
} else {
  fs.writeFileSync(OUT, text);
  console.log(`wrote ${rows.length} ZIPs`);
}
