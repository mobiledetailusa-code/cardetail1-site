const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const root = path.resolve(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');
const { PRICING } = require('../netlify/lib/booking-price-catalog.js');

const html = read('trucks-detailing.html');
const tiers = PRICING.trucks.tiers;

test('title, H1 and description cover truck, semi-truck, day cab and sleeper cab', () => {
  const title = html.match(/<title>([^<]+)<\/title>/)[1];
  const desc = html.match(/<meta name="description" content="([^"]+)"/)[1];
  const h1 = html.match(/<h1>([^<]+)<\/h1>/)[1];
  assert.match(title, /Truck Detailing/);
  assert.match(title, /North Jersey/);
  assert.match(desc, /based in Bergen County, NJ/);
  assert.ok(title.length <= 60, `title ${title.length}`);
  assert.match(h1, /Truck Detailing for Semi Trucks/);
  assert.match(desc, /day cab/i);
  assert.match(desc, /sleeper cab/i);
  assert.ok(desc.length <= 160, `description ${desc.length}`);
  assert.match(html, /semi-truck detailing/i);
});

test('package cards show day cab and sleeper cab prices from the catalog', () => {
  for (const id of ['interior', 'int_wash', 'int_wash_wax']) {
    const d = tiers.day_cab[id];
    const s = tiers.sleeper_cab[id];
    assert.match(html, new RegExp(`From \\$${d}</div>\\s*<div class="sp-pkg-basis">Day cab \\$${d} · Sleeper cab \\$${s}</div>`), id);
  }
  const diffs = ['interior', 'int_wash', 'int_wash_wax'].map((id) => tiers.sleeper_cab[id] - tiers.day_cab[id]);
  assert.match(html, new RegExp(`\\$${Math.min(...diffs)}–\\$${Math.max(...diffs)} more than day cabs`));
  const faq = `${tiers.sleeper_cab.interior} / $${tiers.sleeper_cab.int_wash} / $${tiers.sleeper_cab.int_wash_wax}`;
  assert.ok(html.includes(faq), 'FAQ sleeper prices match catalog');
});

test('canonical, schema identity and booking entry points are preserved', () => {
  assert.match(html, /<link rel="canonical" href="https:\/\/cardetail1\.com\/trucks-detailing">/);
  assert.match(html, /"@id": "https:\/\/cardetail1\.com\/trucks-detailing#service"/);
  assert.match(html, /href="\/\?book=trucks" data-booking-category="trucks"/);
  for (const pkg of ['interior', 'int_wash', 'int_wash_wax']) {
    assert.match(html, new RegExp(`data-booking-package="${pkg}"`));
  }
});

test('case study slot is an empty comment until a real, authorized job exists', () => {
  const m = html.match(/<!-- TRUCK CASE STUDY SLOT:[\s\S]*?-->\s*<section class="sp-cta"/);
  assert.ok(m, 'slot comment sits right before the final CTA');
  assert.doesNotMatch(html, /class="[^"]*case-study/);
});

test('regional hubs and fleet page link to the truck page with descriptive anchors', () => {
  for (const f of ['bergen-county-hub.html', 'hudson-county-hub.html', 'essex-county-hub.html', 'passaic-county-hub.html']) {
    assert.match(read(f), /<a href="\/trucks-detailing">semi-truck detailing<\/a> for day cab and sleeper cab tractors/, f);
  }
  assert.match(read('fleet-services.html'), /<a href="\/trucks-detailing">semi-truck detailing<\/a> page/);
});
