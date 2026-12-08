/**
 * Analysis only: which ZIPs WOULD be confirmed automatically under a candidate
 * territory. Changes nothing and approves nothing; the production territory in
 * netlify/lib/auto-confirm-geography.js stays `approved: false` (every request
 * manual) until the owner approves the proposal in a reviewed change.
 *
 *   node scripts/report-auto-confirm-territory.mjs                 # the proposed policy, as if approved
 *   node scripts/report-auto-confirm-territory.mjs --max-miles 25 --states NJ,NY --cross-hudson --origins coord [--json]
 *
 * Defaults come from the proposed (unapproved) policy in auto-confirm-geography.js.
 *
 * Counts every ZIP in the travel table (served or not) by outcome, with 2020
 * Census population where the ZIP is a ZCTA, plus a fixed list of sample places.
 */
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const Geo = require('../netlify/lib/auto-confirm-geography');
const Travel = require('../netlify/lib/travel-fee');

const arg = (name) => { const i = process.argv.indexOf(name); return i > 0 ? process.argv[i + 1] : null; };
const P = Geo.TERRITORIES[0].autoConfirm;
const maxRoadMiles = arg('--max-miles') == null ? P.maxRoadMiles : Number(arg('--max-miles'));
const crossHudson = process.argv.includes('--cross-hudson') ? true : P.crossHudson;
const states = arg('--states') ? arg('--states').split(',') : [...P.states];
const origins = arg('--origins') === 'coord' ? P.origins.slice(0, 1) : P.origins;
const territory = { id: 'analysis', autoConfirm: { ...P, approved: true, maxRoadMiles, crossHudson, states, origins } };

const pop = new Map(fs.readFileSync(path.join(ROOT, 'docs/data/zip-census-reconciliation-2026-12-08.csv'), 'utf8')
  .split(/\r?\n/).slice(1).filter(Boolean).map((l) => l.split(',')).map((r) => [r[0], Number(r[4]) || 0]));

const SAMPLES = [
  ['07650', 'Palisades Park NJ'], ['07601', 'Hackensack NJ'], ['07666', 'Teaneck NJ'], ['07024', 'Fort Lee NJ'],
  ['07652', 'Paramus NJ'], ['07450', 'Ridgewood NJ'], ['07030', 'Hoboken NJ'], ['07302', 'Jersey City NJ'],
  ['07102', 'Newark NJ'], ['07470', 'Wayne NJ'], ['07960', 'Morristown NJ'], ['08701', 'Lakewood NJ'],
  ['10463', 'Bronx (Riverdale) NY'], ['10001', 'Manhattan NY'], ['10701', 'Yonkers NY'], ['11201', 'Brooklyn NY'],
  ['10314', 'Staten Island NY'], ['10960', 'Nyack NY'], ['06830', 'Greenwich CT'], ['11772', 'Patchogue NY (Suffolk)'],
  ['11954', 'Montauk NY'], ['11968', 'Southampton NY'], ['00501', 'Holtsville IRS (PO)'], ['18702', 'Wilkes-Barre PA'],
  ['99999', 'unknown ZIP'],
];

const outcome = (reasons) => (reasons.length === 0 ? 'automatic' : 'manual');
const counts = {};
for (const z of Travel.zipCoordIndex().keys()) {
  const c = Geo.classifyZip(z, { territory });
  const served = !c.reasons.includes('geo_outside_service_area');
  const key = !served ? 'not_served' : outcome(c.reasons);
  counts[key] = counts[key] || { zips: 0, pop: 0 };
  counts[key].zips += 1;
  counts[key].pop += pop.get(z) || 0;
  if (served && key === 'manual') {
    const main = c.reasons[0];
    const k2 = `manual:${main}`;
    counts[k2] = counts[k2] || { zips: 0, pop: 0 };
    counts[k2].zips += 1;
    counts[k2].pop += pop.get(z) || 0;
  }
}
const samples = SAMPLES.map(([z, name]) => {
  const c = Geo.classifyZip(z, { territory });
  return { zip: z, name, miles: c.miles, fee: (Travel.resolveTravelForZip(z) || {}).fee ?? null, outcome: outcome(c.reasons), reasons: c.reasons };
});
const result = { territory: { maxRoadMiles, crossHudson, states, origins: origins.map((o) => o.id) }, counts, samples };
if (process.argv.includes('--json')) console.log(JSON.stringify(result));
else {
  console.log(`candidate maxRoadMiles=${maxRoadMiles} states=${states} crossHudson=${crossHudson} origins=${origins.map((o) => o.id)} (analysis only)`);
  for (const [k, v] of Object.entries(counts)) console.log(`${k.padEnd(40)} ${String(v.zips).padStart(5)} ZIPs  pop ${v.pop}`);
  for (const s of samples) console.log(`${s.zip} ${s.name.padEnd(24)} ${String(s.miles).padStart(4)} mi fee ${String(s.fee).padStart(4)}  ${s.outcome.padEnd(9)} ${s.reasons.join(',')}`);
}
