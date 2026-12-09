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

const PROPOSED = Geo.TERRITORIES[0].autoConfirm;
// The proposed policy as it would read once approved (analysis/tests only).
const APPROVED = { id: 'approved-proposal', autoConfirm: { ...PROPOSED, approved: true, approvalRef: 'test' } };

const recon = fs.readFileSync(path.join(ROOT, 'docs/data/zip-census-reconciliation-2026-12-08.csv'), 'utf8')
  .split(/\r?\n/).slice(1).filter(Boolean).map((l) => l.split(','));

test('approved policy: 15 estimated road miles, NJ only, no cross-Hudson, three origins', () => {
  assert.equal(Geo.TERRITORIES.length, 1);
  assert.equal(PROPOSED.approved, true);
  assert.equal(PROPOSED.approvalRef, 'owner-approval-2026-12-08-pr-459');
  assert.equal(PROPOSED.maxRoadMiles, 15);
  assert.equal(PROPOSED.distanceBasis, 'estimated_road_miles');
  assert.deepEqual([...PROPOSED.states], ['NJ']);
  assert.equal(PROPOSED.crossHudson, false);
  assert.deepEqual(PROPOSED.origins.map((o) => o.id), ['coord_base', 'census_07601_hackensack', 'census_07650_palisades_park']);
  for (const z of ['07650', '07601', '07666', '07024']) assert.deepEqual(Geo.classifyZip(z).reasons, [], z);
});

test('approved territory inventory: exactly the 83 committed ZIPs, all verified NJ, all fee 0', () => {
  const rows = fs.readFileSync(path.join(ROOT, 'docs/data/auto-confirm-territory-nj-bergen-base-2026-12-08.csv'), 'utf8')
    .split(/\r?\n/).slice(1).filter(Boolean).map((l) => l.split(','));
  assert.equal(rows.length, 83);
  const automatic = [...Travel.zipCoordIndex().keys()].filter((z) => Geo.classifyZip(z).reasons.length === 0).sort();
  assert.deepEqual(automatic, rows.map((r) => r[0]));
  for (const [z] of rows) {
    assert.equal(Geo.stateForZip(z), 'NJ', z);
    assert.ok(Geo.verifiedZips().has(z) && !Geo.sharedPointZips().has(z), z);
    assert.equal(Travel.resolveTravelForZip(z).fee, 0, z);
    assert.ok(Geo.classifyZip(z).miles <= 15, z);
  }
  const out = execFileSync(process.execPath, [path.join(ROOT, 'scripts/build-auto-confirm-territory-inventory.mjs'), '--check'], { encoding: 'utf8' });
  assert.match(out, /^ok: 83 ZIPs/);
});

test('approval switch: approved=false sends every location to manual', () => {
  const off = { id: 'off', autoConfirm: { ...PROPOSED, approved: false } };
  for (const z of ['07650', '07601']) assert.deepEqual(Geo.classifyZip(z, { territory: off }).reasons, ['geo_territory_not_approved'], z);
});

test('approved proposal: representative local verified NJ ZIPs are automatic', () => {
  for (const z of ['07650', '07601', '07666', '07024', '07631', '07652', '07621']) {
    const c = Geo.classifyZip(z, { territory: APPROVED });
    assert.deepEqual(c.reasons, [], `${z} ${JSON.stringify(c)}`);
  }
});

test('approved proposal: NY, CT and PA stay manual even when close (Yonkers, Riverdale)', () => {
  assert.ok(Geo.classifyZip('10701', { territory: APPROVED }).reasons.includes('geo_state_not_automatic'));
  const bronx = Geo.classifyZip('10463', { territory: APPROVED }).reasons;
  assert.ok(bronx.includes('geo_state_not_automatic') && bronx.includes('geo_cross_hudson_manual'), bronx.join());
  assert.ok(Geo.classifyZip('06830', { territory: APPROVED }).reasons.includes('geo_state_not_automatic'));
});

test('Suffolk placeholders and Montauk are manual whatever the radius or state list', () => {
  const huge = { id: 'huge', autoConfirm: { ...APPROVED.autoConfirm, maxRoadMiles: 500, states: ['NJ', 'NY', 'CT', 'PA'], crossHudson: true } };
  for (const z of ['11954', '11772', '11930', '11968', '00501', '00544', '11707']) {
    const c = Geo.classifyZip(z, { territory: huge });
    assert.ok(c.reasons.includes('geo_point_shared'), `${z} ${c.reasons}`);
    assert.ok(c.reasons.includes('geo_point_unverified'), `${z} ${c.reasons}`);
  }
});

test('radius holds from every reference origin, on estimated road miles (straight line x 1.25)', () => {
  const p = Travel.zipCoordIndex().get('07650');
  const each = PROPOSED.origins.map((o) => Geo.estimatedRoadMiles(o, p));
  assert.equal(Geo.classifyZip('07650', { territory: APPROVED }).miles, Math.max(...each));
  // Inside 15 from the fee origin but beyond 15 from another reference origin → manual.
  const nj = [...Geo.verifiedZips()].filter((z) => Geo.stateForZip(z) === 'NJ' && !Geo.sharedPointZips().has(z) && Travel.resolveTravelForZip(z));
  const split = nj.find((z) => Geo.estimatedRoadMiles(PROPOSED.origins[0], Travel.zipCoordIndex().get(z)) <= 15
    && Geo.classifyZip(z, { territory: APPROVED }).miles > 15);
  assert.ok(split, 'a ZIP near the fee origin but far from another origin exists');
  assert.deepEqual(Geo.classifyZip(split, { territory: APPROVED }).reasons, ['geo_outside_auto_territory']);
  const at = nj.find((z) => Geo.classifyZip(z, { territory: APPROVED }).miles === 15);
  const over = nj.find((z) => Geo.classifyZip(z, { territory: APPROVED }).miles === 16);
  assert.deepEqual(Geo.classifyZip(at, { territory: APPROVED }).reasons, [], `boundary ${at} inclusive`);
  assert.deepEqual(Geo.classifyZip(over, { territory: APPROVED }).reasons, ['geo_outside_auto_territory']);
});

test('unknown, missing, out-of-area and inconsistent ZIPs are manual', () => {
  assert.deepEqual(Geo.classifyZip('99999', { territory: APPROVED }).reasons, ['geo_zip_unknown']);
  assert.deepEqual(Geo.geographyReasons({}).reasons, ['geo_zip_missing']);
  assert.deepEqual(Geo.geographyReasons({ zipCode: '076' }).reasons, ['geo_zip_missing']);
  assert.ok(Geo.classifyZip('18702', { territory: APPROVED }).reasons.includes('geo_outside_service_area'));
  assert.deepEqual(Geo.geographyReasons({ zipCode: '07650', zip: '07601' }).reasons, ['geo_zip_inconsistent']);
  assert.deepEqual(Geo.geographyReasons({ zipCode: '07650', address: '5 Oak Ave, Montauk, NY 11954' }).reasons, ['geo_zip_inconsistent']);
  assert.deepEqual(Geo.geographyReasons({ zipCode: '07650', address: '5 Oak Ave, Palisades Park, NJ 07650-1234' }, { territory: APPROVED }).reasons, []);
  assert.deepEqual(Geo.geographyReasons({ zip: '07650', address: '5 Oak Ave, Palisades Park, NJ 07650, USA' }, { territory: APPROVED }).reasons, []);
});

test('an address without its own ZIP cannot confirm automatically (stale booking ZIP guard)', () => {
  // The booking ZIP alone may be a value the browser remembered from an earlier visit.
  assert.deepEqual(Geo.geographyReasons({ zip: '07650', address: '5 Oak Ave' }, { territory: APPROVED }).reasons, ['geo_address_zip_missing']);
  assert.deepEqual(Geo.geographyReasons({ zipCode: '07650', address: '' }, { territory: APPROVED }).reasons, ['geo_address_zip_missing']);
  assert.deepEqual(Geo.geographyReasons({ zipCode: '07650' }, { territory: APPROVED }).reasons, ['geo_address_zip_missing']);
  // Stale NJ ZIP 07650 + a Manhattan address (10023): inconsistent, never automatic.
  assert.deepEqual(Geo.geographyReasons({ zipCode: '07650', zip: '07650', address: '1 W 72nd St, New York, NY 10023' }, { territory: APPROVED }).reasons, ['geo_zip_inconsistent']);
  // A house number is not an address ZIP.
  assert.equal(Geo.addressZip('10023 Main St'), '');
  assert.equal(Geo.addressZip('5 Oak Ave, Palisades Park, NJ 07650, USA'), '07650');
  // Other reasons are still reported alongside.
  assert.ok(Geo.geographyReasons({ zipCode: '10701', address: '5 Oak Ave' }, { territory: APPROVED }).reasons.includes('geo_state_not_automatic'));
});

test('evaluation never throws: a failure is a manual reason', () => {
  const r = Geo.geographyReasons({ zipCode: '07650' }, { territory: { id: 'bad', get autoConfirm() { throw new Error('x'); } } });
  assert.deepEqual(r.reasons, ['geo_unreadable']);
});

test('same-day travel: only an empty day or an identical verified ZIP is established', () => {
  const me = { id: 'A', zipCode: '07650' };
  const occ = (others, books) => ({ ok: true, occupants: [{ bookingId: 'A', commitment: 'requested' }, ...others], bookings: new Map(books) });
  assert.deepEqual(Geo.sameDayTravelReasons(me, occ([], [])), [], 'nothing else that day');
  assert.deepEqual(Geo.sameDayTravelReasons(me, occ([{ bookingId: 'B', commitment: 'requested' }], [['B', { zipCode: '07601' }]])), [], 'pending requests do not hold the team');
  assert.deepEqual(Geo.sameDayTravelReasons(me, occ([{ bookingId: 'B', commitment: 'confirmed' }], [['B', { zipCode: '07650' }]])), [], 'same verified ZIP');
  assert.deepEqual(Geo.sameDayTravelReasons(me, occ([{ bookingId: 'B', commitment: 'confirmed' }], [['B', { zipCode: '07601' }]])), ['geo_same_day_travel_unverified']);
  assert.deepEqual(Geo.sameDayTravelReasons(me, occ([{ bookingId: 'B', commitment: 'offer_hold' }], [['B', { zipCode: '07601' }]])), ['geo_same_day_travel_unverified']);
  assert.deepEqual(Geo.sameDayTravelReasons(me, occ([{ bookingId: 'B', commitment: 'unknown' }], [])), ['geo_same_day_travel_unverified'], 'unreadable neighbour');
  assert.deepEqual(Geo.sameDayTravelReasons(me, { ok: false }), ['geo_same_day_travel_unverified'], 'unreadable day');
  assert.deepEqual(Geo.sameDayTravelReasons({ id: 'A', zipCode: '11954' }, occ([{ bookingId: 'B', commitment: 'confirmed' }], [['B', { zipCode: '11954' }]])), ['geo_same_day_travel_unverified'], 'shared placeholder ZIP is not established');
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
  for (const [z] of before) Geo.classifyZip(z, { territory: APPROVED });
  const after = [...Travel.zipCoordIndex().keys()].map((z) => [z, JSON.stringify(Travel.resolveTravelForZip(z))]);
  assert.deepEqual(after, before);
});
