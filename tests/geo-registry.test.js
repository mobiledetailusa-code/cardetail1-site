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

const published = REG.municipalities.filter((m) => m.status === 'published');
const municipal = published.filter((m) => m.template === 'municipal');
const wave1 = municipal.filter((m) => m.wave === 1);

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

test('municipal pages: copy exists only for published entries; ZIPs verified, no fee, no surcharge', () => {
  assert.deepEqual(Object.keys(COPY).sort(), municipal.map((m) => m.key).sort());
  const verified = Geo.verifiedZips();
  for (const m of municipal) {
    const t = Travel.resolveTravelForZip(m.zip);
    assert.ok(verified.has(m.zip), `${m.key} ${m.zip} Census-verified`);
    assert.equal(t.fee, 0, `${m.key} no mileage fee`);
    assert.ok(!t.bridgeSurcharge, `${m.key} no bridge surcharge`);
    assert.equal(COPY[m.key].city, m.name);
    assert.equal(COPY[m.key].zip, m.zip);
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

test('wave-1 pages: canonical, one H1, county breadcrumb, Service + FAQPage schema, self-hosted fonts', () => {
  for (const m of wave1) {
    const html = read(`${m.path.slice(1)}.html`);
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

test('county hubs link to their wave-1 town pages', () => {
  for (const m of wave1) {
    const hub = read(`${REG.counties[m.county].hub.slice(1)}.html`);
    assert.ok(hub.includes(`href="${m.path}"`), `${REG.counties[m.county].hub} links ${m.path}`);
  }
});

test('generators and the inventory are in sync with the registry', () => {
  for (const s of ['scripts/generate-municipal-pages.mjs', 'scripts/apply-hub-local-content.mjs', 'scripts/geo-inventory.mjs']) {
    execFileSync(process.execPath, [path.join(root, s), '--check'], { cwd: root, stdio: 'pipe' });
  }
});
