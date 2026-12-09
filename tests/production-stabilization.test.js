/**
 * Production stabilization regression suite (public surface).
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');

const PUBLIC_COMMERCIAL = [
  'index.html',
  'boats-detailing.html',
  'rv-detailing.html',
  'powersports-detailing.html',
  'fleet-services.html',
  'new-jersey-hub.html',
  'ny-metro-hub.html',
  'connecticut-hub.html',
  'pennsylvania-hub.html',
  'bergen-county-hub.html',
  'essex-county-hub.html',
  'hudson-county-hub.html',
  'passaic-county-hub.html',
  'newark-mobile-detailing.html',
  'trenton-mobile-detailing.html',
  'westchester-mobile-detailing.html',
];

const SPECIALTY_PAGES = ['boats-detailing.html', 'rv-detailing.html', 'powersports-detailing.html'];

function extractSitemapUrls() {
  const xml = read('sitemap.xml');
  return [...xml.matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => m[1]);
}

function h1Count(html) {
  return (html.match(/<h1[\s>]/gi) || []).length;
}

test('homepage no longer markets a how-it-works step list', () => {
  const html = read('index.html');
  assert.doesNotMatch(html, /id="how"/);
  assert.doesNotMatch(html, /Book in a few quick steps/i);
  assert.doesNotMatch(html, /Book in five steps/i);
  assert.doesNotMatch(html, /five clear steps/);
  assert.doesNotMatch(html, /Book in six steps/i);
  assert.match(html, /BK_VISIBLE_STEPS\s*=\s*6/);
  assert.match(html, /id="bpt6"/);
  assert.match(html, /id="bpt5"/);
});

test('index updateBkFromPrices derives specialty mins from LENGTH_PRICING / PRICING', () => {
  const html = read('index.html');
  assert.match(html, /function updateBkFromPrices\(\)\{/);
  assert.doesNotMatch(html, /function updateBkFromPrices\(\)\{\s*\}/);
  assert.match(html, /LENGTH_PRICING\.boats\.packages\.maint\.min/);
  assert.match(html, /Price calculated from your vehicle details/);
  assert.match(html, /PRICING\.powersports\.tiers/);
  assert.match(html, /PRICING\.trucks\.tiers/);
  assert.doesNotMatch(html, /trucks:\s*\{\s*price:\s*325\s*\}/);
  assert.match(html, /updateBkFromPrices\(\);/);
});

test('booking category starting prices align with catalog minimums', () => {
  const html = read('index.html');
  assert.match(html, /boats:[\s\S]*?maint:\s*\{perFt:\s*11,\s*min:\s*175\}/);
  assert.match(html, /rvs:[\s\S]*?maint_light:\s*\{ base:\s*220, ratePerFoot:\s*14 \}/);
  assert.match(html, /rvs:[\s\S]*?maint:\s*\{ base:\s*135, ratePerFoot:\s*9 \}/);
  assert.match(html, /rvs:[\s\S]*?full_basic:\s*\{ base:\s*265, ratePerFoot:\s*22 \}/);
  assert.match(html, /motorcycle:\s*\{[\s\S]*?wash:105/);
  assert.match(html, /id="bkfrom-boats"[\s\S]*?From \$175/);
  assert.match(html, /id="bkfrom-rvs"[\s\S]*?Price calculated from your vehicle details/);
  assert.match(html, /id="bkfrom-powersports"[\s\S]*?From \$180/);
  assert.match(html, /id="home-from-interior">\$200/);
  assert.match(html, /getCategoryFromBases\(\)[\s\S]*?\.interior\)/);
});

test('specialty dedicated pages use logo header shell', () => {
  for (const page of SPECIALTY_PAGES) {
    const html = read(page);
    assert.match(html, /class="nav-brand-img"/, `${page} missing logo header`);
    assert.match(html, /cardetail1-logo\.webp/, `${page} missing logo image`);
    assert.match(html, /Call \/ Text/, `${page} missing call/text`);
    assert.doesNotMatch(html, />Cardetail1 Home</, `${page} still uses text-only home link`);
  }
});

test('customer portal has no public Admin tab', () => {
  const html = read('my-garage.html');
  assert.doesNotMatch(html, /id="ltab-admin"/);
  assert.doesNotMatch(html, /setLoginRole\('admin'\)/);
  assert.match(html, /My Detailing Portal/);
});

test('customer.html is a redirect handoff only', () => {
  const html = read('customer.html');
  assert.match(html, /my-garage\.html/);
  assert.doesNotMatch(html, /#s-app|#s-lookup/);
});

test('fleet-services.html is quote-only (no public unit pricing or fleet booking)', () => {
  const html = read('fleet-services.html');
  assert.doesNotMatch(html, /\$60\/unit/i);
  assert.doesNotMatch(html, /From \$60/i);
  assert.doesNotMatch(html, /Book Fleet Wash/i);
  assert.match(html, /Request a Fleet Quote/i);
  assert.match(html, /submit-inquiry/);
  assert.match(html, /id="fleet-quote-form"/);
});

test('sitemap lists canonical public routes and excludes admin/customer portals', () => {
  const urls = extractSitemapUrls();
  assert.equal(urls.length, 73); // 41 + 11 (registry wave 1) + 21 (wave 2) municipal pages
  assert.ok(urls.includes('https://cardetail1.com/'));
  for (const slug of [
    'boats-detailing',
    'rv-detailing',
    'powersports-detailing',
    'trucks-detailing',
    'fleet-services',
    'multi-vehicle-detailing',
    'ceramic-coating',
    'new-jersey-hub',
    'union-county-hub',
    'morris-county-hub',
    'rockland-county-hub',
    'fairfield-county-hub',
    'connecticut-hub',
    'pennsylvania-hub',
    'newark-mobile-detailing',
    'franklin-lakes-mobile-detailing',
    'mahwah-mobile-detailing',
    'tenafly-mobile-detailing',
    'privacy-policy',
    'blog',
    'detailing-vs-car-wash',
    'how-often-to-detail',
    'mobile-detailing-what-to-expect',
  ]) {
    assert.ok(urls.includes(`https://cardetail1.com/${slug}`), `missing sitemap url ${slug}`);
  }
  for (const bad of ['admin.html', 'customer.html', 'technician.html', 'admin-ops.html']) {
    assert.ok(!urls.some((u) => u.includes(bad)), `sitemap must not include ${bad}`);
  }
});

test('every sitemap HTML target exists on disk', () => {
  for (const url of extractSitemapUrls()) {
    const pathPart = url.replace('https://cardetail1.com/', '').replace(/\/$/, '');
    const resolved = !pathPart ? 'index.html' : (pathPart.endsWith('.html') ? pathPart : `${pathPart}.html`);
    assert.ok(fs.existsSync(path.join(root, resolved)), `missing file for ${url}`);
  }
});

test('public commercial pages have exactly one H1', () => {
  for (const page of PUBLIC_COMMERCIAL) {
    const count = h1Count(read(page));
    assert.equal(count, 1, `${page} has ${count} H1 elements`);
  }
});

test('netlify CSP allows same-origin booking iframe', () => {
  assert.match(read('netlify.toml'), /frame-src 'self'/);
});

test('index footer links to dedicated specialty pages', () => {
  const footer = read('index.html').slice(read('index.html').indexOf('<footer'));
  assert.match(footer, /href="\/boats-detailing"/);
  assert.match(footer, /href="\/rv-detailing"/);
  assert.match(footer, /href="\/powersports-detailing"/);
  assert.match(footer, /href="\/fleet-services"/);
  assert.match(footer, /Commercial &amp; Fleet/);
});
