'use strict';

// County hubs: own search intent, local copy backed by site data, FAQ schema that
// matches the visible FAQ (Dec 2026 organic SEO pass).
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const root = path.join(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');
const Travel = require('../netlify/lib/travel-fee.js');
const HUBS = ['bergen-county-hub.html', 'hudson-county-hub.html', 'essex-county-hub.html', 'passaic-county-hub.html'];
const ALL = [...HUBS, 'morris-county-hub.html'];
const decode = (s) => s.replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;/g, "'");
const titleOf = (h) => decode(h.match(/<title>([^<]+)<\/title>/)[1]);
const descOf = (h) => decode(h.match(/<meta name="description" content="([^"]+)">/)[1]);
const guideOf = (h) => {
  const m = h.match(/<!-- HUB LOCAL GUIDE START[^>]*-->([\s\S]*?)<!-- HUB LOCAL GUIDE END -->/);
  assert.ok(m, 'local guide block present');
  return m[1];
};
const ldGraph = (h) => {
  const m = h.match(/<!-- HUB LOCAL SCHEMA START -->\s*<script type="application\/ld\+json">([\s\S]*?)<\/script>/);
  assert.ok(m, 'local schema block present');
  return JSON.parse(m[1])['@graph'];
};

test('hub content is reproducible by the script (no hand edits drift)', () => {
  const run = spawnSync(process.execPath, ['scripts/apply-hub-local-content.mjs', '--check'], { cwd: root, encoding: 'utf8' });
  assert.equal(run.status, 0, run.stdout + run.stderr);
});

test('titles and descriptions are unique, sized for the SERP, and match OG/Twitter', () => {
  const titles = [read('index.html'), ...ALL.map(read)].map(titleOf);
  assert.equal(new Set(titles).size, titles.length);
  for (const f of ALL) {
    const h = read(f);
    assert.ok(titleOf(h).length <= 65, `${f}: title ${titleOf(h).length} chars`);
    assert.ok(descOf(h).length >= 120 && descOf(h).length <= 160, `${f}: description ${descOf(h).length} chars`);
    const og = h.match(/<meta property="og:title" content="([^"]+)">/);
    if (og) assert.equal(decode(og[1]), titleOf(h), `${f}: og:title`);
  }
});

test('Bergen hub stays the commercial county landing page (Ads final URL) with its town directory', () => {
  const hub = read('bergen-county-hub.html');
  const home = read('index.html');
  assert.match(titleOf(hub), /^Mobile Car Detailing in Bergen County, NJ/);
  // The home now targets North Jersey, so the Bergen query belongs to the hub alone.
  assert.notEqual(titleOf(hub), titleOf(home));
  assert.match(descOf(hub), /Interior from \$200, full detail from \$250/);
  assert.match(hub, /<h1>Mobile Car Detailing in Bergen County<\/h1>/);
  assert.equal((hub.match(/<h1\b/g) || []).length, 1);
  // Booking entry and the municipal directory stay on the page.
  assert.match(hub, /id="hero-zip"/);
  assert.match(hub, /id="bergen-cities"/);
  for (const town of ['fort-lee', 'hackensack', 'paramus', 'ridgewood', 'mahwah']) {
    assert.match(hub, new RegExp(`href="/${town}-mobile-detailing"`), town);
  }
  // The homepage keeps its own Bergen link and title; nothing is de-targeted.
  assert.match(home, /href="\/bergen-county-hub">Mobile detailing in Bergen County</);
});

test('visible FAQ and FAQPage JSON-LD say the same thing; breadcrumb ends at the hub', () => {
  for (const f of HUBS) {
    const h = read(f);
    const graph = ldGraph(h);
    const faq = graph.find((n) => n['@type'] === 'FAQPage');
    const crumbs = graph.find((n) => n['@type'] === 'BreadcrumbList');
    assert.ok(faq.mainEntity.length >= 3, f);
    const guideText = decode(guideOf(h).replace(/<[^>]+>/g, ''));
    for (const q of faq.mainEntity) {
      assert.ok(guideText.includes(q.name), `${f}: question visible: ${q.name}`);
      assert.ok(guideText.replace(/\s+/g, ' ').includes(q.acceptedAnswer.text), `${f}: answer visible: ${q.name}`);
    }
    if (f === 'bergen-county-hub.html') {
      // tests/city-self-review-schema.test.js pins the Bergen local template without breadcrumbs.
      assert.equal(crumbs, undefined);
    } else {
      const last = crumbs.itemListElement.at(-1);
      assert.equal(last.item, `https://cardetail1.com/${f.replace('.html', '')}`);
    }
    assert.doesNotMatch(JSON.stringify(graph), /"Review"|"AggregateRating"/, `${f}: no self-serving review markup`);
  }
});

test('local copy uses the real price list, hours and fee-free ZIPs only', () => {
  for (const f of HUBS) {
    const g = guideOf(read(f));
    for (const price of g.match(/\$\d+/g) || []) assert.ok(['$200', '$250'].includes(price), `${f}: unexpected price ${price}`);
    if (/Hours|Appointment/.test(g)) assert.match(g, /Monday–Saturday · By Appointment Only/);
    assert.doesNotMatch(g, /\b(\d+\+? (jobs|customers|cars detailed)|#1|best in|award)/i, `${f}: unsupported claim`);
  }
  // Every ZIP the script lists as "no mileage fee" is $0 in the real estimator.
  const src = read('scripts/apply-hub-local-content.mjs');
  const zips = [...new Set([...src.matchAll(/town\('[^']*', '(\d{5})'\)/g)].map((m) => m[1]))];
  assert.ok(zips.length >= 30);
  for (const z of zips) {
    const r = Travel.resolveTravelForZip(z);
    assert.equal(r.fee, 0, `ZIP ${z}`);
    assert.equal(r.inRange, true, `ZIP ${z}`);
  }
});

test('Passaic copy no longer lists Franklin Lakes (a Bergen town) as Passaic', () => {
  const h = read('passaic-county-hub.html');
  assert.doesNotMatch(descOf(h), /Franklin Lakes/);
  assert.match(guideOf(h), /Franklin Lakes is a Bergen County town/);
});

test('internal links: hubs link to neighbours and towns; Newark links up to Essex', () => {
  const exists = (href) => fs.existsSync(path.join(root, `${href.replace(/^\//, '')}.html`));
  for (const f of HUBS) {
    const hrefs = [...guideOf(read(f)).matchAll(/href="(\/[a-z0-9-]+)"/g)].map((m) => m[1]);
    for (const href of hrefs) assert.ok(exists(href), `${f}: broken link ${href}`);
  }
  assert.match(guideOf(read('essex-county-hub.html')), /href="\/newark-mobile-detailing"/);
  assert.match(read('newark-mobile-detailing.html'), /href="\/essex-county-hub"/);
});

test('municipal expansion plan CSV is reproducible and creates no pages', () => {
  const run = spawnSync(process.execPath, ['scripts/plan-municipal-expansion.mjs', '--check'], { cwd: root, encoding: 'utf8' });
  assert.equal(run.status, 0, run.stdout + run.stderr);
  const csv = read('docs/seo/municipal-expansion-plan-2026-12-08.csv').trim().split(/\r?\n/);
  const rings = new Set(csv.slice(1).map((l) => l.split(',')[5]));
  for (const r of ['0-25', '25-50', '50-75']) assert.ok(rings.has(r), `ring ${r}`);
  // Organic pages are not gated on booking history, reviews or auto-confirm eligibility.
  assert.doesNotMatch(csv[0], /autoConfirm/);
  assert.doesNotMatch(csv.join('\n'), /evidence gate|completed jobs|review/i);
  assert.ok(csv[0].split(',').includes('pricingNote'));
});
