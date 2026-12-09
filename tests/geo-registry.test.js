'use strict';

// Geographic publishing registry (data/geo/municipal-registry.json): one entry per
// municipal URL, kept in sync with the files, sitemap, redirects, llms.txt, the
// attribution landing-path allowlist, the county hubs and the generator output.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const root = path.join(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');
const REG = JSON.parse(read('data/geo/municipal-registry.json'));
const COPY = JSON.parse(read('data/geo/municipal-pages.json')).pages;
const Travel = require('../netlify/lib/travel-fee');
const Geo = require('../netlify/lib/auto-confirm-geography');
const { LANDING_PATHS } = require('../netlify/lib/ad-attribution')._internals || {};
const Coverage = require('../scripts/lib/municipal-coverage.cjs');
const STATUS = Coverage.loadReconciliationStatus(fs, path.join(root, 'docs/data/zip-census-reconciliation-2026-12-08.csv'));
const DEPS = { resolveTravelForZip: Travel.resolveTravelForZip, verified: Geo.verifiedZips(), status: STATUS };

/** ZIP_CITIES from one page, as zip -> label. */
function zipCities(file) {
  const src = read(file);
  const a = src.indexOf('const ZIP_CITIES = {');
  return new Map([...src.slice(a, src.indexOf('};', a)).matchAll(/'(\d{5})':'([^']+)'/g)].map((m) => [m[1], m[2]]));
}
const ZIP_TABLE_PAGES = ['index.html', 'bergen-county-hub.html', 'connecticut-hub.html', 'essex-county-hub.html',
  'hudson-county-hub.html', 'new-jersey-hub.html', 'newark-mobile-detailing.html', 'ny-metro-hub.html',
  'passaic-county-hub.html', 'pennsylvania-hub.html'];

const published = REG.municipalities.filter((m) => m.status === 'published');
const municipal = published.filter((m) => m.template === 'municipal');
const wave1 = municipal.filter((m) => m.wave === 1);
const wave2 = municipal.filter((m) => m.wave === 2);

test('registry: unique keys, paths and published ZIPs; known statuses and counties', () => {
  const uniq = (xs, label) => assert.equal(new Set(xs).size, xs.length, `duplicate ${label}`);
  uniq(REG.municipalities.map((m) => m.key), 'key');
  uniq(REG.municipalities.filter((m) => m.path).map((m) => m.path), 'path');
  uniq(published.map((m) => m.zip), 'published ZIP');
  for (const m of REG.municipalities) {
    assert.ok(['published', 'candidate', 'deferred'].includes(m.status), `${m.key} status`);
    assert.ok(REG.counties[m.county], `${m.key} county`);
    assert.match(m.zip, /^\d{5}$/, `${m.key} zip`);
    if (m.status === 'deferred') assert.ok(m.reason && m.reason.length > 20, `${m.key} needs a deferral reason`);
  }
  assert.equal(wave1.length, 11);
  assert.equal(wave2.length, 21);
});

test('registry kinds: municipalities, regions, counties and postal-only ZIPs are distinct', () => {
  for (const k of ['municipality', 'region', 'county', 'postalOnly']) assert.ok(REG.kinds[k], `kind ${k} documented`);
  for (const c of Object.values(REG.counties)) assert.equal(c.kind, 'county');
  for (const m of REG.municipalities) {
    assert.ok(['municipality', 'region'].includes(m.kind), `${m.key} kind ${m.kind}`);
    if (m.template === 'municipal') assert.equal(m.kind, 'municipality', `${m.key}: the municipal template is for municipalities only`);
    if (m.kind === 'region') assert.ok(!m.zips, `${m.key}: a region lists no town ZIPs`);
    if (m.kind !== 'municipality' || m.status === 'deferred') continue;
    assert.ok(Array.isArray(m.zips) && m.zips.includes(m.zip), `${m.key}: zips include the page ZIP`);
    for (const z of m.zips) {
      assert.notEqual(STATUS.get(z), 'non_zcta_unverifiable', `${m.key} ${z} is postal-only, not residential`);
      assert.ok(DEPS.verified.has(z), `${m.key} ${z} Census-verified`);
    }
    for (const z of m.postalOnlyZips || []) {
      assert.equal(STATUS.get(z), 'non_zcta_unverifiable', `${m.key} ${z} postal-only`);
      assert.ok(!m.zips.includes(z), `${m.key} ${z} listed twice`);
    }
  }
  const allZips = REG.municipalities.flatMap((m) => [...(m.zips || []), ...(m.postalOnlyZips || [])]);
  assert.equal(new Set(allZips).size, allZips.length, 'a ZIP belongs to one municipality entry');
});

test('registry ZIP lists match the booking form labels for every published town', () => {
  const labels = zipCities('index.html');
  for (const m of published.filter((x) => x.kind === 'municipality')) {
    const labelled = [...labels].filter(([, l]) => l === `${m.name}, ${m.state}`).map(([z]) => z).sort();
    assert.deepEqual([...m.zips, ...(m.postalOnlyZips || [])].sort(), labelled, `${m.key}: registry ZIPs vs ZIP_CITIES`);
  }
});

test('ZIP_CITIES: verified labels for Jersey City, Bayonne, Bloomfield, Nutley, Newark; identical in every copy', () => {
  const expected = {
    '07302': 'Jersey City, NJ', '07303': 'Jersey City, NJ', '07304': 'Jersey City, NJ', '07305': 'Jersey City, NJ',
    '07306': 'Jersey City, NJ', '07307': 'Jersey City, NJ', '07308': 'Jersey City, NJ', '07310': 'Jersey City, NJ',
    '07311': 'Jersey City, NJ', '07002': 'Bayonne, NJ', '07003': 'Bloomfield, NJ', '07110': 'Nutley, NJ',
    '07039': 'Livingston, NJ', '07101': 'Newark, NJ', '07102': 'Newark, NJ', '07114': 'Newark, NJ', '08608': 'Trenton, NJ',
  };
  const base = zipCities('index.html');
  for (const [z, l] of Object.entries(expected)) assert.equal(base.get(z), l, `index.html ${z}`);
  assert.equal(base.get('07109'), undefined, '07109 is Belleville, not Newark');
  for (const f of ZIP_TABLE_PAGES) assert.deepEqual([...zipCities(f)], [...base], `${f} ZIP_CITIES matches index.html`);
});

test('every *-mobile-detailing page on disk is in the registry, and every published page exists', () => {
  const files = fs.readdirSync(root).filter((f) => f.endsWith('-mobile-detailing.html')).map((f) => `/${f.replace('.html', '')}`);
  const paths = new Set(published.map((m) => m.path));
  for (const f of files) assert.ok(paths.has(f), `${f} exists but is not a published registry entry (duplicate or orphan page)`);
  for (const p of paths) assert.ok(files.includes(p), `${p} is published but has no file`);
  for (const m of REG.municipalities.filter((x) => x.status !== 'published')) {
    assert.ok(!fs.existsSync(path.join(root, `${m.key}-mobile-detailing.html`)), `${m.key} is ${m.status} but a page exists`);
  }
});

test('municipal pages: copy only for published entries; every ZIP resolved; travel terms disclosed from the server', () => {
  assert.deepEqual(Object.keys(COPY).sort(), municipal.map((m) => m.key).sort());
  for (const m of municipal) {
    const cov = Coverage.townCoverage(m, DEPS);
    assert.equal(COPY[m.key].city, m.name);
    assert.equal(COPY[m.key].zip, m.zip);
    const html = read(`${m.path.slice(1)}.html`);
    const esc = (t) => t.replace(/&/g, '&amp;');
    assert.ok(html.includes(`<p class="sp-sec-copy city-travel">${esc(Coverage.feeDisclosure(cov, m.name))}</p>`), `${m.key} per-ZIP travel disclosure`);
    assert.ok(html.includes(` · ${Coverage.primaryFeeLabel(cov, m.zip)}</span>`), `${m.key} trust-strip fee label`);
    for (const z of cov.postalOnly) assert.ok(html.includes(z), `${m.key} names PO-box ZIP ${z}`);
  }
});

test('coverage rules: verified fees are disclosed, held pricing and false "no fee" copy abort', () => {
  const travel = { '07001': { inRange: true, fee: 0 }, '08540': { inRange: true, fee: 15 }, '10023': { inRange: true, fee: 35, bridgeSurcharge: 35 }, '11550': { inRange: true, fee: 0 }, '99999': { inRange: false } };
  const deps = {
    resolveTravelForZip: (z) => travel[z],
    verified: new Set(['07001', '08540', '10023', '11550']),
    status: new Map([['07001', 'corrected'], ['08540', 'corrected'], ['10023', 'corrected'], ['11550', 'excluded_commercial_decision'], ['09999', 'non_zcta_unverifiable']]),
  };
  const cov = Coverage.townCoverage({ key: 't', zip: '08540', zips: ['07001', '08540', '10023'], postalOnlyZips: ['09999'] }, deps);
  const text = Coverage.feeDisclosure(cov, 'Testville');
  assert.match(text, /ZIP 07001 has no travel fee/);
  assert.match(text, /ZIP 08540 has a \$15 travel fee/);
  assert.match(text, /ZIP 10023 has a \$35 travel charge \(\$35 bridge\/toll surcharge\)/);
  assert.match(text, /adds the charge for your ZIP to the total before you send the request/);
  assert.match(text, /09999 is a PO-box ZIP/);
  assert.equal(Coverage.primaryFeeLabel(cov, '08540'), '$15 travel fee');
  assert.throws(() => Coverage.assertCopyMatchesFees('t', ['No mileage fee here.'], cov), /claims no travel fee/);
  assert.throws(() => Coverage.townCoverage({ key: 'h', zip: '11550', zips: ['11550'] }, deps), /owner decision/);
  assert.throws(() => Coverage.townCoverage({ key: 'o', zip: '99999', zips: ['99999'] }, deps), /outside the travel route/);
  assert.throws(() => Coverage.townCoverage({ key: 'p', zip: '07001', zips: ['07001'], postalOnlyZips: ['08540'] }, deps), /has a Census ZCTA/);
});

test('copy never credits Premium Full Detail with sealant (its finish is hand-applied paste wax)', () => {
  for (const [key, c] of Object.entries(COPY)) {
    const text = [c.description, ...c.paragraphs, ...c.faqs.flatMap((x) => [x.q, x.a])].join(' ');
    for (const sentence of text.split(/(?<=[.?!])\s+/)) {
      if (/Premium Full Detail|\{\{name\.full\}\}/.test(sentence) && !/\{\{name\.refresh\}\}|Exterior Refresh/.test(sentence)) {
        assert.doesNotMatch(sentence, /sealant/i, `${key}: "${sentence}"`);
      }
    }
  }
});

test('sitemap, .html redirects, llms.txt and attribution allowlist list every published page', () => {
  const sitemap = read('sitemap.xml');
  const toml = read('netlify.toml').replace(/\r\n/g, '\n');
  const llms = read('llms.txt');
  const attr = read('netlify/lib/ad-attribution.js');
  for (const m of published) {
    assert.ok(sitemap.includes(`<loc>https://cardetail1.com${m.path}</loc>`), `sitemap ${m.path}`);
    assert.ok(toml.includes(`from = "${m.path}.html"\n  to = "${m.path}"\n  status = 301`), `redirect ${m.path}.html`);
    if (m.template === 'municipal') assert.ok(llms.includes(`(https://cardetail1.com${m.path})`), `llms.txt ${m.path}`);
    assert.ok(attr.includes(`'${m.path}'`), `attribution landing path ${m.path}`);
    if (LANDING_PATHS) assert.ok(LANDING_PATHS.has(m.path));
  }
});

test('generated town pages: canonical, one H1, county breadcrumb, Service + FAQPage schema, self-hosted fonts', () => {
  for (const m of municipal) {
    const html = read(`${m.path.slice(1)}.html`).replace(/\r\n/g, '\n');
    const county = REG.counties[m.county];
    assert.ok(html.includes(`<link rel="canonical" href="https://cardetail1.com${m.path}">`), `${m.key} canonical`);
    assert.equal((html.match(/<h1[\s>]/g) || []).length, 1, `${m.key} one H1`);
    assert.ok(html.includes(`<a href="${county.hub}">${county.name} County</a> · ${m.name}`), `${m.key} breadcrumb`);
    assert.doesNotMatch(html, /fonts\.googleapis\.com/, `${m.key} self-hosted fonts`);
    assert.doesNotMatch(html, /\{\{|\}\}/, `${m.key} unresolved token`);
    const ld = JSON.parse(html.match(/<script type="application\/ld\+json">\n([\s\S]*?)\n<\/script>/)[1]);
    const types = ld['@graph'].map((n) => n['@type']);
    for (const t of ['Service', 'FAQPage', 'BreadcrumbList']) assert.ok(types.includes(t), `${m.key} ${t}`);
    const service = ld['@graph'].find((n) => n['@type'] === 'Service');
    assert.equal(service.areaServed.containedInPlace.name, `${county.name} County, NJ`);
    assert.ok(html.includes(`href="/?book=cars&amp;zip=${m.zip}"`), `${m.key} booking entry with its ZIP`);
  }
});

test('county hubs link to every generated town page in their county', () => {
  for (const m of municipal) {
    const hub = read(`${REG.counties[m.county].hub.slice(1)}.html`);
    assert.ok(hub.includes(`href="${m.path}"`), `${REG.counties[m.county].hub} links ${m.path}`);
  }
});

test('generators and the inventory are in sync with the registry', () => {
  for (const s of ['scripts/generate-municipal-pages.mjs', 'scripts/apply-hub-local-content.mjs', 'scripts/geo-inventory.mjs', 'scripts/plan-municipal-expansion.mjs']) {
    execFileSync(process.execPath, [path.join(root, s), '--check'], { cwd: root, stdio: 'pipe' });
  }
});
