'use strict';

// Postal-only ZIPs (registry postalOnlyZips: PO-box / unique ZIPs with no Census
// ZCTA) are never a physical service location. A published town page may name one
// only in the PO-box disclosure that tells the customer to enter the ZIP where the
// car will be parked: never in copy, structured data, booking prefills or as the
// page ZIP. Regression: Paramus copy once said "Enter ZIP 07652 or 07653 so the
// quote matches the house" while 07653 is a PO-box ZIP.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');
const REG = JSON.parse(read('data/geo/municipal-registry.json'));
const COPY = JSON.parse(read('data/geo/municipal-pages.json')).pages;
const Geo = require('../netlify/lib/auto-confirm-geography');

const WITH_POSTAL = REG.municipalities.filter(
  (m) => m.status === 'published' && Array.isArray(m.postalOnlyZips) && m.postalOnlyZips.length,
);
const VERIFIED = Geo.verifiedZips();
const PO_BOX_SENTENCE = /PO-box ZIPs?: enter the ZIP where the car will be parked/;

test('registry declares postal-only ZIPs on published pages (fixture is not empty)', () => {
  assert.ok(WITH_POSTAL.length >= 1);
  assert.ok(WITH_POSTAL.some((m) => m.key === 'paramus' && m.postalOnlyZips.includes('07653')));
});

for (const m of WITH_POSTAL) {
  const file = `${m.path.slice(1)}.html`;
  const html = read(file);
  const zips = m.zips && m.zips.length ? m.zips : [m.zip];

  test(`${m.key}: postal-only ZIPs are not the page ZIP, a residential ZIP or auto-confirm verified`, () => {
    for (const z of m.postalOnlyZips) {
      assert.notEqual(m.zip, z);
      assert.ok(!zips.includes(z), `${z} listed as residential`);
      assert.ok(!VERIFIED.has(z), `${z} is a verified physical point`);
    }
  });

  if (COPY[m.key]) {
    test(`${m.key}: reviewed copy never names a postal-only ZIP`, () => {
      const text = JSON.stringify(COPY[m.key]);
      for (const z of m.postalOnlyZips) assert.ok(!text.includes(z), `${m.key} copy names postal-only ${z}`);
    });
  }

  test(`${m.key}: page names postal-only ZIPs only in the PO-box disclosure`, () => {
    const ld = [...html.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)].map((x) => x[1]).join('\n');
    for (const z of m.postalOnlyZips) {
      assert.ok(!ld.includes(z), `${z} appears in JSON-LD`);
      assert.ok(!new RegExp(`[?&]zip=${z}|data-zip="${z}"|value="${z}"`).test(html), `${z} used as a booking ZIP`);
      // Page content only: inline scripts carry the ZIP_CITIES display-label map, not a location.
      const content = html.replace(/<script(?![^>]*application\/ld\+json)[^>]*>[\s\S]*?<\/script>/g, '');
      const lines = content.split(/\r?\n/).filter((l) => l.includes(z));
      // Generated pages carry the disclosure; legacy-clone pages may simply not name the ZIP.
      if (m.template === 'municipal') assert.ok(lines.length >= 1, `${z} PO-box disclosure missing`);
      for (const l of lines) {
        assert.match(l, /class="sp-sec-copy city-travel"/, `${z} outside the travel disclosure: ${l.trim().slice(0, 120)}`);
        const sentence = l.slice(l.indexOf(z)).split('.')[0];
        assert.match(`${sentence}.`, PO_BOX_SENTENCE, `${z} not presented as a PO-box ZIP: ${sentence}`);
      }
    }
  });
}
