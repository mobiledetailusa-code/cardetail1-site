'use strict';

// Guards the 2026-12-08 Census ZCTA coordinate corrections (see
// docs/data/zip-census-coord-corrections-2026-12-08.csv). The corrections fix where a
// ZIP sits on the map without moving any fee or the service-area boundary.

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const { execFileSync } = require('node:child_process');

const ROOT = path.join(__dirname, '..');
const { zipCoordIndex, resolveTravelForZip } = require('../netlify/lib/travel-fee');

const R = 3958.8;
const rad = (d) => (d * Math.PI) / 180;
function miles(a, b) {
  const h = Math.sin(rad(b.lat - a.lat) / 2) ** 2
    + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(rad(b.lon - a.lon) / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}

test('both travel tables carry every Census correction', () => {
  const out = execFileSync(process.execPath, [path.join(ROOT, 'scripts/apply-census-zip-coords.mjs'), '--check'], { encoding: 'utf8' });
  assert.match(out, /^ok: \d+ Census corrections present in both tables/);
});

test('Palisades Park 07650 sits on its Census interior point, not ~6 mi north', () => {
  const p = zipCoordIndex().get('07650');
  assert.ok(miles(p, { lat: 40.8470173, lon: -73.9970615 }) < 0.05);
  assert.equal(resolveTravelForZip('07650').fee, 0);
});

test('manifest rows never change a fee: every listed ZIP keeps its recorded fee', () => {
  const rows = fs.readFileSync(path.join(ROOT, 'docs/data/zip-census-coord-corrections-2026-12-08.csv'), 'utf8')
    .split(/\r?\n/).slice(1).filter(Boolean);
  assert.ok(rows.length > 1000);
  for (const line of rows) {
    const [zip, , , , , , , , fee] = line.split(',');
    const r = resolveTravelForZip(zip);
    if (fee === 'out') assert.equal(r, null, `${zip} must stay out of area`);
    else assert.equal(r && r.fee, Number(fee), `${zip} fee must stay ${fee}`);
  }
});

test('a rebuild from the pre-correction source cannot revert the Census corrections', async () => {
  const { loadCensusCorrections, overlayCensusCorrections } = await import('../scripts/lib/zip-census-corrections.mjs');
  const { packed } = require('../netlify/lib/data/service-area-zip-coords');
  const rows = fs.readFileSync(path.join(ROOT, 'docs/data/zip-census-coord-corrections-2026-12-08.csv'), 'utf8')
    .split(/\r?\n/).slice(1).filter(Boolean).map((l) => l.split(','));
  // Rebuild the pre-correction table the upstream CSV would produce for these ZIPs.
  const kept = new Map(packed.split(';').filter(Boolean).map((e) => {
    const [zip, ll] = e.split(':');
    return [zip, ll.split(',').map(Number)];
  }));
  for (const [zip, oldLat, oldLon] of rows) kept.set(zip, [Number(oldLat), Number(oldLon)]);
  const sizeBefore = kept.size;
  const applied = overlayCensusCorrections(kept, loadCensusCorrections());
  assert.equal(applied, rows.length);
  assert.equal(kept.size, sizeBefore, 'a correction must never add a ZIP');
  const rebuilt = [...kept.keys()].sort().map((z) => `${z}:${kept.get(z)[0]},${kept.get(z)[1]}`).join(';');
  assert.equal(rebuilt, packed);
});

test('build-zip-coords overlays the corrections and pins its upstream source', () => {
  const src = fs.readFileSync(path.join(ROOT, 'scripts/build-zip-coords.mjs'), 'utf8');
  assert.match(src, /import \{ overlayCensusCorrections \} from '\.\/lib\/zip-census-corrections\.mjs';/);
  const overlay = src.indexOf('overlayCensusCorrections(kept)');
  assert.ok(overlay > 0 && overlay < src.indexOf('const packed ='), 'overlay must run before packing');
  assert.match(src, /free_zipcode_data\/[0-9a-f]{40}\/all_us_zipcodes\.csv/, 'primary CSV must be pinned to a commit');
  assert.doesNotMatch(src, /free_zipcode_data\/master\//);
});

test('reconciliation accounts for every ZIP in the table exactly once', () => {
  const { packed } = require('../netlify/lib/data/service-area-zip-coords');
  const tableZips = packed.split(';').filter(Boolean).map((e) => e.split(':')[0]);
  const recon = fs.readFileSync(path.join(ROOT, 'docs/data/zip-census-reconciliation-2026-12-08.csv'), 'utf8')
    .split(/\r?\n/).slice(1).filter(Boolean).map((l) => l.split(','));
  const manifest = new Set(fs.readFileSync(path.join(ROOT, 'docs/data/zip-census-coord-corrections-2026-12-08.csv'), 'utf8')
    .split(/\r?\n/).slice(1).filter(Boolean).map((l) => l.split(',')[0]));
  assert.deepEqual(recon.map((r) => r[0]), [...tableZips].sort());
  const allowed = new Set(['corrected', 'already_matches_census', 'excluded_commercial_decision', 'excluded_rounding_flip', 'non_zcta_unverifiable']);
  for (const r of recon) {
    assert.ok(allowed.has(r[1]), `${r[0]} has unknown status ${r[1]}`);
    assert.equal(r[1] === 'corrected', manifest.has(r[0]), `${r[0]} status disagrees with the manifest`);
    assert.equal(r[14], r[15], `${r[0]} fee must be identical before and after`);
  }
});
