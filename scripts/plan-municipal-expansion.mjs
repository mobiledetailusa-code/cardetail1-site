#!/usr/bin/env node
/**
 * Municipal-page expansion plan (analysis only; creates no pages).
 *
 * For each candidate municipality, from data already in the repo:
 *   - estimated road miles from Palisades Park (Census ZCTA 07650 point x 1.25),
 *     grouped into rings 0-25, 25-50 and 50-75 miles;
 *   - travel fee and cross-Hudson surcharge from netlify/lib/travel-fee.js;
 *   - 2020 Census population of the primary ZIP (ZCTA), from the reconciliation CSV;
 *   - whether a page already exists, and Search Console impressions for queries
 *     naming the town (7 Sep-6 Dec 2026, read 8 Dec, passed in below).
 *
 *   node scripts/plan-municipal-expansion.mjs            # writes docs/seo/municipal-expansion-plan-2026-12-08.csv
 *   node scripts/plan-municipal-expansion.mjs --check    # exit 1 if the CSV is stale
 */
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const root = path.resolve(import.meta.dirname, '..');
const require = createRequire(import.meta.url);
const Travel = require(path.join(root, 'netlify/lib/travel-fee.js'));
const Geo = require(path.join(root, 'netlify/lib/auto-confirm-geography.js'));
const OUT = 'docs/seo/municipal-expansion-plan-2026-12-08.csv';

// GSC impressions for queries containing the town name (838 listed queries, 90 days).
const GSC = {
  Hackensack: 99, Newark: 90, Paramus: 62, Alpine: 51, Wayne: 13, 'Jersey City': 11, Teaneck: 9,
  'Palisades Park': 8, Hoboken: 7, 'Franklin Lakes': 7, Trenton: 5, Clifton: 5, 'Fort Lee': 5,
};

// [name, county, state, primary ZIP]
const TOWNS = [
  ['Palisades Park', 'Bergen', 'NJ', '07650'], ['Fort Lee', 'Bergen', 'NJ', '07024'], ['Edgewater', 'Bergen', 'NJ', '07020'],
  ['Cliffside Park', 'Bergen', 'NJ', '07010'], ['Ridgefield', 'Bergen', 'NJ', '07657'], ['Leonia', 'Bergen', 'NJ', '07605'],
  ['Englewood', 'Bergen', 'NJ', '07631'], ['Englewood Cliffs', 'Bergen', 'NJ', '07632'], ['Teaneck', 'Bergen', 'NJ', '07666'],
  ['Hackensack', 'Bergen', 'NJ', '07601'], ['Bergenfield', 'Bergen', 'NJ', '07621'], ['Tenafly', 'Bergen', 'NJ', '07670'],
  ['Cresskill', 'Bergen', 'NJ', '07626'], ['Alpine', 'Bergen', 'NJ', '07620'], ['Closter', 'Bergen', 'NJ', '07624'],
  ['Paramus', 'Bergen', 'NJ', '07652'], ['River Edge', 'Bergen', 'NJ', '07661'], ['Oradell', 'Bergen', 'NJ', '07649'],
  ['Fair Lawn', 'Bergen', 'NJ', '07410'], ['Ridgewood', 'Bergen', 'NJ', '07450'], ['Glen Rock', 'Bergen', 'NJ', '07452'],
  ['Lyndhurst', 'Bergen', 'NJ', '07071'], ['Rutherford', 'Bergen', 'NJ', '07070'], ['Lodi', 'Bergen', 'NJ', '07644'],
  ['Westwood', 'Bergen', 'NJ', '07675'], ['Wyckoff', 'Bergen', 'NJ', '07481'], ['Franklin Lakes', 'Bergen', 'NJ', '07417'],
  ['Ramsey', 'Bergen', 'NJ', '07446'], ['Mahwah', 'Bergen', 'NJ', '07430'],
  ['North Bergen', 'Hudson', 'NJ', '07047'], ['West New York', 'Hudson', 'NJ', '07093'], ['Union City', 'Hudson', 'NJ', '07087'],
  ['Weehawken', 'Hudson', 'NJ', '07086'], ['Secaucus', 'Hudson', 'NJ', '07094'], ['Hoboken', 'Hudson', 'NJ', '07030'],
  ['Jersey City', 'Hudson', 'NJ', '07306'], ['Kearny', 'Hudson', 'NJ', '07032'], ['Bayonne', 'Hudson', 'NJ', '07002'],
  ['Clifton', 'Passaic', 'NJ', '07011'], ['Passaic', 'Passaic', 'NJ', '07055'], ['Paterson', 'Passaic', 'NJ', '07501'],
  ['Wayne', 'Passaic', 'NJ', '07470'], ['Little Falls', 'Passaic', 'NJ', '07424'], ['West Milford', 'Passaic', 'NJ', '07480'],
  ['Nutley', 'Essex', 'NJ', '07110'], ['Bloomfield', 'Essex', 'NJ', '07003'], ['Montclair', 'Essex', 'NJ', '07042'],
  ['Newark', 'Essex', 'NJ', '07102'], ['West Orange', 'Essex', 'NJ', '07052'], ['Livingston', 'Essex', 'NJ', '07039'],
  ['Millburn / Short Hills', 'Essex', 'NJ', '07078'],
  ['Parsippany', 'Morris', 'NJ', '07054'], ['Morristown', 'Morris', 'NJ', '07960'], ['Madison', 'Morris', 'NJ', '07940'],
  ['Randolph', 'Morris', 'NJ', '07869'], ['Elizabeth', 'Union', 'NJ', '07201'], ['Summit', 'Union', 'NJ', '07901'],
  ['Westfield', 'Union', 'NJ', '07090'], ['Edison', 'Middlesex', 'NJ', '08817'], ['Woodbridge', 'Middlesex', 'NJ', '07095'],
  ['New Brunswick', 'Middlesex', 'NJ', '08901'], ['Bridgewater', 'Somerset', 'NJ', '08807'],
  ['Princeton', 'Mercer', 'NJ', '08540'], ['Trenton', 'Mercer', 'NJ', '08608'], ['Red Bank', 'Monmouth', 'NJ', '07701'],
  ['Freehold', 'Monmouth', 'NJ', '07728'], ['Toms River', 'Ocean', 'NJ', '08753'], ['Flemington', 'Hunterdon', 'NJ', '08822'],
  ['Newton', 'Sussex', 'NJ', '07860'], ['Asbury Park', 'Monmouth', 'NJ', '07712'], ['Hamilton', 'Mercer', 'NJ', '08619'],
  ['Hackettstown', 'Warren', 'NJ', '07840'], ['Somerville', 'Somerset', 'NJ', '08876'],
  ['Nyack', 'Rockland', 'NY', '10960'], ['New City', 'Rockland', 'NY', '10956'], ['Yonkers', 'Westchester', 'NY', '10701'],
  ['White Plains', 'Westchester', 'NY', '10601'], ['Manhattan (Upper West Side)', 'New York', 'NY', '10024'],
  ['Riverdale (Bronx)', 'Bronx', 'NY', '10471'], ['Stamford', 'Fairfield', 'CT', '06901'], ['Greenwich', 'Fairfield', 'CT', '06830'],
  ['Danbury', 'Fairfield', 'CT', '06810'], ['Middletown', 'Orange', 'NY', '10940'], ['Hempstead', 'Nassau', 'NY', '11550'],
];

const PAGES = new Set(fs.readdirSync(root).filter((f) => f.endsWith('-mobile-detailing.html')).map((f) => f.replace('-mobile-detailing.html', '')));
const slug = (n) => n.toLowerCase().replace(/\s*\(.*\)/, '').replace(/[^a-z]+/g, '-').replace(/^-|-$/g, '');

const pop = new Map();
{
  const lines = fs.readFileSync(path.join(root, 'docs/data/zip-census-reconciliation-2026-12-08.csv'), 'utf8').trim().split(/\r?\n/);
  const head = lines[0].split(',');
  const zi = head.indexOf('zip'); const pi = head.indexOf('census_pop2020');
  for (const l of lines.slice(1)) { const c = l.split(','); if (c[pi]) pop.set(c[zi], Number(c[pi])); }
}

const PP = Geo.REFERENCE_ORIGINS.find((o) => o.id === 'census_07650_palisades_park');
function hav(a, b) {
  const R = 3958.8; const r = (d) => (d * Math.PI) / 180;
  const h = Math.sin(r(b.lat - a.lat) / 2) ** 2 + Math.cos(r(a.lat)) * Math.cos(r(b.lat)) * Math.sin(r(b.lon - a.lon) / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}

/**
 * Phase = which part of the coverage objective a town belongs to (50 miles, with an
 * optional 75-mile extension); not a promise to build a page. Booking history,
 * review counts and auto-confirm eligibility are deliberately NOT inputs: organic
 * pages follow verified coverage, demand and useful local content. A page is only
 * planned where the ZIP point is Census-verified, so distance and fee copy is true.
 */
function phase(r) {
  if (r.hasPage) return 'existing page: improve';
  if (!r.verifiedPoint) return 'verify ZIP point first';
  if (r.ring === '0-25') return 'Phase 1 (0-25 mi)';
  if (r.ring === '25-50') return 'Phase 2 (25-50 mi)';
  if (r.ring === '50-75') return 'Optional extension (50-75 mi)';
  return 'out of scope (75+ mi)';
}

const rows = TOWNS.map(([name, county, state, zip]) => {
  const pt = Travel.zipCoordIndex().get(zip);
  if (!pt) throw new Error(`${name} ${zip}: no coordinate`);
  const mi = Math.round(hav(PP, pt) * Travel.ROAD_FACTOR);
  const t = Travel.resolveTravelForZip(zip);
  const r = {
    name, county, state, zip,
    roadMi: mi, ring: mi <= 25 ? '0-25' : mi <= 50 ? '25-50' : mi <= 75 ? '50-75' : '75+',
    verifiedPoint: Geo.verifiedZips().has(zip),
    travelFee: t.fee, bridgeSurcharge: t.bridgeSurcharge || 0,
    zctaPop2020: pop.get(zip) ?? '',
    gscImpr: GSC[name] || 0,
    hasPage: PAGES.has(slug(name)),
  };
  r.phase = phase(r);
  // P1: real search demand already, or a large town (ZCTA >= 50k). Order inside a phase.
  r.priority = /^(Phase|Optional)/.test(r.phase) ? (r.gscImpr > 0 || Number(r.zctaPop2020) >= 50000 ? 'P1' : 'P2') : '';
  // What the page copy must state so it stays commercially accurate.
  r.pricingNote = r.bridgeSurcharge ? `bridge surcharge ${r.bridgeSurcharge}` : r.travelFee ? `travel fee about ${r.travelFee}` : 'no mileage fee';
  return r;
});
rows.sort((a, b) => a.roadMi - b.roadMi || a.name.localeCompare(b.name));

const cols = ['name', 'county', 'state', 'zip', 'roadMi', 'ring', 'verifiedPoint', 'travelFee', 'bridgeSurcharge', 'pricingNote', 'zctaPop2020', 'gscImpr', 'hasPage', 'phase', 'priority'];
const csv = [cols.join(','), ...rows.map((r) => cols.map((c) => /[,"]/.test(String(r[c])) ? `"${String(r[c]).replace(/"/g, '""')}"` : r[c]).join(','))].join('\n') + '\n';

const outPath = path.join(root, OUT);
if (process.argv.includes('--check')) {
  const cur = fs.existsSync(outPath) ? fs.readFileSync(outPath, 'utf8').replace(/\r\n/g, '\n') : '';
  if (cur !== csv) { console.error(`${OUT} is stale; run node scripts/plan-municipal-expansion.mjs`); process.exit(1); }
  console.log(`${OUT}: up to date (${rows.length} municipalities)`);
} else {
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, csv);
  const by = (k) => rows.reduce((m, r) => ((m[r[k]] = (m[r[k]] || 0) + 1), m), {});
  console.log(`${OUT}: ${rows.length} municipalities`, by('ring'), by('phase'));
}
