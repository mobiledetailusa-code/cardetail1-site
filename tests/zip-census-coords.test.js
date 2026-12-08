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
