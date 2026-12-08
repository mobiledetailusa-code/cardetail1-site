'use strict';

// Geographic eligibility for automatic confirmation (auto-confirm-geography.js).
// Coverage and fees come from travel-fee.js and must not move; this module only
// decides automatic vs manual confirmation.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const ROOT = path.join(__dirname, '..');
const Geo = require('../netlify/lib/auto-confirm-geography');
const Travel = require('../netlify/lib/travel-fee');

// Analysis-only territory (NOT an approved policy): used to exercise the radius logic.
const T15 = { id: 't15', autoConfirm: { maxRoadMiles: 15, crossHudson: false } };
const T15_NY = { id: 't15ny', autoConfirm: { maxRoadMiles: 15, crossHudson: true } };

const recon = fs.readFileSync(path.join(ROOT, 'docs/data/zip-census-reconciliation-2026-12-08.csv'), 'utf8')
  .split(/\r?\n/).slice(1).filter(Boolean).map((l) => l.split(','));

test('production territory has no approved radius: every location is manual', () => {
  assert.equal(Geo.TERRITORIES.length, 1);
  assert.equal(Geo.TERRITORIES[0].autoConfirm.maxRoadMiles, null);
  for (const z of ['07650', '07601', '07666', '07024']) {
    assert.deepEqual(Geo.classifyZip(z).reasons, ['geo_territory_not_approved'], z);
  }
});

test('representative local verified ZIPs are automatic inside a 15-mile analysis territory', () => {
  for (const z of ['07650', '07601', '07666', '07024', '07631', '07652']) {
    const c = Geo.classifyZip(z, { territory: T15 });
    assert.deepEqual(c.reasons, [], `${z} ${JSON.stringify(c)}`);
  }
});

test('Suffolk placeholders and Montauk are manual whatever the radius', () => {
  const huge = { id: 'huge', autoConfirm: { maxRoadMiles: 500, crossHudson: true } };
  for (const z of ['11954', '11772', '11930', '11968', '00501', '00544', '11707']) {
    const c = Geo.classifyZip(z, { territory: huge });
    assert.ok(c.reasons.includes('geo_point_shared'), `${z} ${c.reasons}`);
    assert.ok(c.reasons.includes('geo_point_unverified'), `${z} ${c.reasons}`);
  }
});

test('radius boundary is inclusive on the same estimated miles the fee uses', () => {
  const verified = [...Geo.verifiedZips()].filter((z) => !Travel.crossHudsonSurchargeForZip(z) && !Geo.sharedPointZips().has(z));
  const at = verified.find((z) => Travel.estimateMilesForZip(z) === 15);
  const over = verified.find((z) => Travel.estimateMilesForZip(z) === 16);
  assert.ok(at && over, 'fixtures exist');
  assert.deepEqual(Geo.classifyZip(at, { territory: T15 }).reasons, []);
  assert.deepEqual(Geo.classifyZip(over, { territory: T15 }).reasons, ['geo_outside_auto_territory']);
});

test('bridge/tunnel ZIPs need an explicit cross-Hudson approval', () => {
  const c = Geo.classifyZip('10001', { territory: T15 });
  assert.ok(c.reasons.includes('geo_cross_hudson_manual'), JSON.stringify(c));
  assert.ok(!Geo.classifyZip('10001', { territory: T15_NY }).reasons.includes('geo_cross_hudson_manual'));
});

test('unknown, missing, out-of-area and inconsistent ZIPs are manual', () => {
  assert.deepEqual(Geo.classifyZip('99999', { territory: T15 }).reasons, ['geo_zip_unknown']);
  assert.deepEqual(Geo.geographyReasons({}).reasons, ['geo_zip_missing']);
  assert.deepEqual(Geo.geographyReasons({ zipCode: '076' }).reasons, ['geo_zip_missing']);
  assert.ok(Geo.classifyZip('18702', { territory: T15 }).reasons.includes('geo_outside_service_area'));
  assert.deepEqual(Geo.geographyReasons({ zipCode: '07650', zip: '07601' }).reasons, ['geo_zip_inconsistent']);
  assert.deepEqual(Geo.geographyReasons({ zipCode: '07650', address: '5 Oak Ave, Montauk, NY 11954' }).reasons, ['geo_zip_inconsistent']);
  assert.deepEqual(Geo.geographyReasons({ zipCode: '07650', address: '5 Oak Ave, Palisades Park, NJ 07650-1234' }, { territory: T15 }).reasons, []);
  assert.deepEqual(Geo.geographyReasons({ zip: '07650', address: '5 Oak Ave' }, { territory: T15 }).reasons, []);
});

test('evaluation never throws: a failure is a manual reason', () => {
  const r = Geo.geographyReasons({ zipCode: '07650' }, { territory: { id: 'bad', get autoConfirm() { throw new Error('x'); } } });
  assert.deepEqual(r.reasons, ['geo_unreadable']);
});

test('verified points = reconciliation statuses corrected + already_matches_census, each on its Census point', () => {
  const verified = Geo.verifiedZips();
  const expected = recon.filter((r) => r[1] === 'corrected' || r[1] === 'already_matches_census');
  assert.equal(verified.size, expected.length);
  const idx = Travel.zipCoordIndex();
  const R = 3958.8;
  const rad = (d) => (d * Math.PI) / 180;
  for (const r of expected) {
    assert.ok(verified.has(r[0]), r[0]);
    const p = idx.get(r[0]);
    const c = { lat: Number(r[9]), lon: Number(r[10]) };
    const h = Math.sin(rad(c.lat - p.lat) / 2) ** 2 + Math.cos(rad(p.lat)) * Math.cos(rad(c.lat)) * Math.sin(rad(c.lon - p.lon) / 2) ** 2;
    assert.ok(2 * R * Math.asin(Math.sqrt(h)) <= 0.1, `${r[0]} point is not its Census point`);
    assert.ok(!Geo.sharedPointZips().has(r[0]), `${r[0]} shares a point`);
  }
  const out = execFileSync(process.execPath, [path.join(ROOT, 'scripts/build-zip-point-verification.mjs'), '--check'], { encoding: 'utf8' });
  assert.match(out, /^ok: \d+ verified ZIP points/);
});

test('coverage and fees are untouched: the module adds no ZIP and changes no fee', () => {
  const before = [...Travel.zipCoordIndex().keys()].map((z) => [z, JSON.stringify(Travel.resolveTravelForZip(z))]);
  for (const [z] of before) Geo.classifyZip(z, { territory: T15 });
  const after = [...Travel.zipCoordIndex().keys()].map((z) => [z, JSON.stringify(Travel.resolveTravelForZip(z))]);
  assert.deepEqual(after, before);
});
