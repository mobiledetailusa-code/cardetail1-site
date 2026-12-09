'use strict';

/**
 * Booking ZIP integrity: a ZIP the customer gives explicitly must win over a ZIP
 * the browser remembered from an earlier visit, on every entry point that opens
 * the canonical booking (hubs, city pages, specialty pages, the homepage itself).
 *
 * Regression for the 2026-12-08 production finding: stored 07650 + typed 07011 on
 * /passaic-county-hub opened the booking iframe with zip=07650 (and typed 10023
 * on /hudson-county-hub lost the $35 cross-Hudson surcharge).
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { JSDOM } = require('jsdom');

const root = path.resolve(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');
const hubBridge = read('assets/hub-booking-bridge.js');
const specialtyBridge = read('assets/specialty-booking-bridge.js');

/** A hub/city page with a hero ZIP field; storage is real (per JSDOM instance = per tab). */
function hubTab(pathname, { stored = {}, session = {}, hero = '', search = '' } = {}) {
  const dom = new JSDOM(
    `<!doctype html><html><head></head><body><input id="hero-zip" value="${hero}"></body></html>`,
    { url: `https://cardetail1.com${pathname}${search}`, runScripts: 'outside-only', pretendToBeVisual: true },
  );
  const w = dom.window;
  for (const [k, v] of Object.entries(stored)) w.localStorage.setItem(k, v);
  for (const [k, v] of Object.entries(session)) w.sessionStorage.setItem(k, v);
  w.eval(hubBridge);
  return w;
}

function openHub(w) {
  w.CD1HubBookingBridge.openDelegatedBooking(null, '');
  const frame = w.document.querySelector('#hub-booking-overlay iframe');
  assert.ok(frame, 'booking iframe attached');
  return new URL(frame.getAttribute('src'), 'https://cardetail1.com').searchParams.get('zip');
}

function typeHero(w, zip) {
  w.document.getElementById('hero-zip').value = zip;
  // Hub hero submit stores the ZIP for this tab only (unchanged page code).
  w.sessionStorage.setItem('cd1_zip', zip);
}

test('stored 07650, typed 07011 on a county hub → booking opens with 07011', () => {
  const w = hubTab('/passaic-county-hub', { stored: { cd1_zip: '07650' } });
  typeHero(w, '07011');
  assert.equal(openHub(w), '07011');
  assert.equal(w.localStorage.getItem('cd1_zip'), '07011', 'the explicit ZIP replaces the remembered one');
  assert.equal(w.sessionStorage.getItem('cd1_zip'), '07011');
});

test('stored 07650, typed 10023 (cross-Hudson) → booking opens with 10023, so the server prices the surcharge', () => {
  const w = hubTab('/hudson-county-hub', { stored: { cd1_zip: '07650' } });
  typeHero(w, '10023');
  assert.equal(openHub(w), '10023');
  const Travel = require('../netlify/lib/travel-fee');
  assert.equal(Travel.crossHudsonSurchargeForZip('10023'), Travel.CROSS_HUDSON_SURCHARGE);
  assert.equal(Travel.crossHudsonSurchargeForZip('07650'), 0);
});

test('reverse direction: stored 10023, typed 07650 → 07650 (no surcharge carried over)', () => {
  const w = hubTab('/hudson-county-hub', { stored: { cd1_zip: '10023' }, session: { cd1_zip: '10023' } });
  typeHero(w, '07650');
  assert.equal(openHub(w), '07650');
  assert.equal(w.localStorage.getItem('cd1_zip'), '07650');
});

test('city page hero (validates only, stores nothing) still wins over a stored ZIP', () => {
  const w = hubTab('/newark-mobile-detailing', { stored: { cd1_zip: '07650' } });
  w.document.getElementById('hero-zip').value = '07102';
  assert.equal(openHub(w), '07102');
});

test('fresh visitor: no ZIP anywhere → booking opens without a ZIP (customer enters it there)', () => {
  const w = hubTab('/bergen-county-hub');
  assert.equal(openHub(w), null);
});

test('returning visitor who types nothing → the remembered ZIP is offered', () => {
  const w = hubTab('/bergen-county-hub', { stored: { cd1_zip: '07601' } });
  assert.equal(openHub(w), '07601');
});

test('URL ?zip= (ads / links) wins over storage when the customer has not typed anything', () => {
  // The page fills its ZIP field from ?zip= on load; here the field is still empty.
  const w = hubTab('/bergen-county-hub', { stored: { cd1_zip: '07650' }, session: { cd1_zip: '07601' }, search: '?zip=07450' });
  assert.equal(openHub(w), '07450');
});

test('a ZIP typed after arriving from a ?zip= link overrides the link and storage', () => {
  // Page loaded with ?zip=07450 (field prefilled 07450), customer then types 07011.
  const w = hubTab('/bergen-county-hub', { stored: { cd1_zip: '07650' }, hero: '07450', search: '?zip=07450' });
  typeHero(w, '07011');
  assert.equal(openHub(w), '07011');
  assert.equal(w.localStorage.getItem('cd1_zip'), '07011');
  // City page (hero not stored on submit): same result.
  const c = hubTab('/newark-mobile-detailing', { stored: { cd1_zip: '07650' }, hero: '07450', search: '?zip=07450' });
  c.document.getElementById('hero-zip').value = '07102';
  assert.equal(openHub(c), '07102');
});

test('a ZIP changed inside the booking also overrides an earlier ?zip= link on reopen', () => {
  const w = hubTab('/hudson-county-hub', { hero: '07030', search: '?zip=07030' });
  assert.equal(openHub(w), '07030');
  w.sessionStorage.setItem('cd1_zip', '10023');
  w.localStorage.setItem('cd1_zip', '10023');
  w.CD1HubBookingBridge.closeHubBooking();
  assert.equal(openHub(w), '10023');
});

test('multiple tabs: each tab keeps the ZIP it was given; a new tab gets the latest explicit ZIP', () => {
  // Tab A: customer types 07011. Shared localStorage now says 07011.
  const a = hubTab('/passaic-county-hub', { stored: { cd1_zip: '07650' } });
  typeHero(a, '07011');
  assert.equal(openHub(a), '07011');
  const shared = a.localStorage.getItem('cd1_zip');
  // Tab B was opened earlier with 07650 and still shows it; it must not jump to A's ZIP.
  const b = hubTab('/hudson-county-hub', { stored: { cd1_zip: shared }, session: { cd1_zip: '07650' }, hero: '07650' });
  assert.equal(openHub(b), '07650');
  // Tab C is brand new: it starts from the latest explicit ZIP.
  const c = hubTab('/essex-county-hub', { stored: { cd1_zip: shared } });
  assert.equal(openHub(c), '07011');
});

test('partial hero input (fewer than 5 digits) is not treated as an explicit ZIP', () => {
  const w = hubTab('/passaic-county-hub', { stored: { cd1_zip: '07650' }, hero: '070' });
  assert.equal(openHub(w), '07650');
});

test('specialty entry points use the same precedence (explicit zip option, then this tab, then earlier visit)', () => {
  const dom = new JSDOM('<!doctype html><html><head></head><body></body></html>', {
    url: 'https://cardetail1.com/boats-detailing', runScripts: 'outside-only', pretendToBeVisual: true,
  });
  const w = dom.window;
  w.localStorage.setItem('cd1_zip', '07650');
  w.sessionStorage.setItem('cd1_zip', '07011');
  w.eval(specialtyBridge);
  const src = /function resolveZip\(\) \{[\s\S]*?\n  \}/.exec(specialtyBridge)[0];
  assert.match(src, /zip5\(heroEl && heroEl\.value\) \|\| zip5\(urlZip\) \|\| zip5\(tabZip\) \|\| zip5\(visitZip\)/);
  // An explicit zip option is stored for both scopes before the booking opens.
  assert.match(specialtyBridge, /if \(opts\.zip\) \{[\s\S]*?localStorage\.setItem\('cd1_zip', z\);[\s\S]*?sessionStorage\.setItem\('cd1_zip', z\);/);
});

test('inside the booking: a served ZIP typed in the booking becomes the remembered ZIP (iframe + homepage)', () => {
  const html = read('index.html');
  const fn = /function onBkZipInput\(val\)\{[\s\S]*?\n\}/.exec(html)[0];
  const served = fn.slice(fn.indexOf('if(svc){'), fn.indexOf('} else {'));
  assert.match(served, /sessionStorage\.setItem\('cd1_zip', zip5\); localStorage\.setItem\('cd1_zip', zip5\);/);
  // Fee, prices and total are recomputed from the new ZIP in the same handler.
  assert.match(fn, /applyTravelForZip\(zip5\)/);
  assert.match(fn, /updateBkTravelDisplay\(svc\)/);
  assert.match(fn, /updateTotal\(\)/);
  // An out-of-area ZIP is not remembered.
  const outside = fn.slice(fn.indexOf('} else {'));
  assert.doesNotMatch(outside, /setItem\('cd1_zip'/);
});

test('the address step re-checks the address against the ZIP whenever the ZIP changes', () => {
  const js = read('assets/booking-address-suggest.js');
  assert.match(js, /zip\.addEventListener\('input', \(\) => \{ syncZipChip\(\); updateHint\(\); \}\)/);
  assert.match(js, /if \(Number\(n\) === 4\) \{ syncZipChip\(\); updateHint\(\); \}/);
});

test('server pricing is authoritative: a total priced on a stale NJ ZIP is refused for a NY ZIP, and vice versa', () => {
  const { applyServerTravelAndTotal } = require('../netlify/lib/travel-fee');
  const vehicles = () => [{ cat: 'cars', pkgId: 'interior', tierKey: 'small', addons: [{ id: 'headlight' }] }];
  // The browser priced 07650 (no surcharge) but the request carries 10023.
  const ny = applyServerTravelAndTotal({ zipCode: '10023', totalPrice: 290, vehicles: vehicles() });
  assert.equal(ny.ok, false);
  assert.equal(ny.error, 'price_mismatch');
  assert.equal(ny.serverTotal, 290 + 35);
  // Priced correctly for 10023: accepted with the $35 surcharge.
  const nyOk = { zipCode: '10023', totalPrice: 325, vehicles: vehicles() };
  assert.equal(applyServerTravelAndTotal(nyOk).ok, true);
  assert.equal(nyOk.travelFeeAmount, 35);
  // Reverse: a total that still carries the surcharge is refused for 07650.
  const nj = applyServerTravelAndTotal({ zipCode: '07650', totalPrice: 325, vehicles: vehicles() });
  assert.equal(nj.ok, false);
  assert.equal(nj.error, 'price_mismatch');
  assert.equal(nj.serverTotal, 290);
});

test('ZIP changed inside the booking survives close and reopen on the same page', () => {
  const w = hubTab('/hudson-county-hub', { stored: { cd1_zip: '07650' } });
  typeHero(w, '07650');
  assert.equal(openHub(w), '07650');
  // The booking (same-origin iframe) stores the new ZIP when the customer changes it there.
  w.sessionStorage.setItem('cd1_zip', '10023');
  w.localStorage.setItem('cd1_zip', '10023');
  w.CD1HubBookingBridge.closeHubBooking();
  assert.equal(w.document.getElementById('hero-zip').value, '10023', 'page ZIP field follows the booking');
  assert.equal(openHub(w), '10023');
});
