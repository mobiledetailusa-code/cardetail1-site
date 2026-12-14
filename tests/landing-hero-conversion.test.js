'use strict';

// P0 landing conversion (Dec 2026): the Hudson and Bergen ad hubs and the homepage
// show verified starting prices, a ZIP entry, call/text, the verified Google rating
// and honest confirmation/payment copy above the fold. This pins what the hero may
// claim so later edits cannot drift into unverified numbers or promises.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const read = (f) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
const PHONE = '+15513893986';
const GOOGLE_LISTING = 'https://www.google.com/maps?cid=9369648502260133938';

// Hero = everything from the first <h1> to the end of the first hero section.
const heroOf = (html, file) => {
  const start = html.indexOf('<h1');
  assert.ok(start > 0, `${file}: no <h1>`);
  const end = html.indexOf('</section>', start);
  assert.ok(end > start, `${file}: hero section not closed`);
  return html.slice(start, end);
};

const PAGES = [
  { file: 'hudson-county-hub.html', hub: true, county: 'Hudson' },
  { file: 'bergen-county-hub.html', hub: true, county: 'Bergen' },
  { file: 'index.html', hub: false },
];

for (const { file, hub, county } of PAGES) {
  // The homepage hero dropped its price line in the Dec 2026 cleanup (prices stay in #services).
  if (hub) test(`${file}: hero shows the verified starting prices`, () => {
    const hero = heroOf(read(file), file);
    assert.match(hero, /class="hero-price-line"/);
    assert.match(hero, /Interior Detail from <b>\$200<\/b>/);
    assert.match(hero, /Premium Full Detail from <b>\$250<\/b>/);
  });

  test(`${file}: hero links the verified Google rating, outside the trust chips`, () => {
    const html = read(file);
    const hero = heroOf(html, file);
    const a = /<a class="hero-rating" href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/.exec(hero);
    assert.ok(a, 'rating link missing from hero');
    assert.equal(a[1], GOOGLE_LISTING);
    assert.match(a[0], /rel="noopener noreferrer"/);
    // Hubs show the review count; the homepage hero shows the verified rating only.
    if (hub) assert.match(a[2], /5\.0 on Google · 13 reviews/);
    else assert.match(a[2], /<u>Verified 5\.0 Google Rating<\/u>/);
    assert.match(hero, /Google rating verified on Google Maps 2026-12-07/, 'verification note missing');
    const trust = /<ul class="hero-trust-line"[\s\S]*?<\/ul>/.exec(html);
    if (trust) assert.doesNotMatch(trust[0], /5\.0 Google|reviews/);
  });

  test(`${file}: hero offers ZIP entry plus call and text`, () => {
    const hero = heroOf(read(file), file);
    assert.match(hero, /id="hero-zip"/);
    assert.match(hero, new RegExp(`href="tel:\\${PHONE}"`));
    if (hub) assert.match(hero, new RegExp(`href="sms:\\${PHONE}"`));
  });

  test(`${file}: hero states review-first confirmation and promises no extra offers`, () => {
    const hero = heroOf(read(file), file);
    if (hub) {
      assert.match(hero, /class="hero-confirm-note"/);
      assert.match(hero, /We'll review the request, check location and access, and contact you to confirm the appointment\./);
    }
    assert.doesNotMatch(hero, /guaranteed|instant(ly)? confirm/i);
    // The first-booking offer is off in production (FIRST_BOOKING_OFFER_ENABLED unset);
    // the hero must not advertise it until the owner turns it on.
    assert.doesNotMatch(hero, /first[- ]booking|welcome (offer|discount)|\d+% off|\$\d+ off/i);
    assert.doesNotMatch(hero, /Same-day available/);
    // Terms: displayed prices are starting estimates; the final price can change.
    assert.doesNotMatch(hero, /exact price|guaranteed price|final price is/i);
    if (hub) assert.match(hero, /Online estimate for your vehicle|online estimate for your vehicle/);
    if (hub) assert.match(hero, /final price can change with vehicle condition \(see <a href="\/terms-conditions">Terms<\/a>\)/);
  });

  if (hub) {
    test(`${file}: ZIP gate lives in the hero and keeps the booking entry`, () => {
      const html = read(file);
      const hero = heroOf(html, file);
      assert.match(hero, /<div id="zip-section"/);
      assert.equal((html.match(/id="zip-section"/g) || []).length, 1, 'duplicate zip-section');
      assert.match(hero, /id="hero-zip-btn"[^>]*onclick="onHeroZipSubmit\(\)"/);
      assert.match(hero, /No payment today/);
      assert.match(hero, new RegExp(`<h1>Mobile Car Detailing in ${county} County</h1>`));
      assert.match(hero, new RegExp(`Serving ${county} County and nearby areas\\.`));
    });
  }
}

test('index.html: the hero is pared down to entry, rating and contact (Dec 2026 cleanup)', () => {
  const html = read('index.html');
  const hero = heroOf(html, 'index.html');
  // Removed from the homepage hero; prices, confirmation and payment detail live below and in booking.
  for (const gone of [/hero-price-line/, /Interior Detail from/, /Premium Full Detail from/, /Owner-Operated/,
    /The person you book is the person who shows up/, /hero-confirm-note/, /hero-owner-line/,
    /Online estimate for your vehicle/, /\d+ reviews/, /5\+ Years Experience/]) {
    assert.doesNotMatch(hero, gone, `homepage hero still shows ${gone}`);
  }
  // Kept.
  assert.match(hero, new RegExp(`<a class="hero-rating" href="${GOOGLE_LISTING.replace(/[.?]/g, '\\$&')}"`));
  assert.match(hero, /hero-trust-chip">Mobile Detailing</);
  assert.match(hero, /hero-trust-chip--accent">Same-day if a slot is open</);
  assert.match(hero, /id="hero-zip"/);
  assert.match(hero, /id="hero-zip-btn"[^>]*onclick="onHeroZipSubmit\(\)"[\s\S]*?Check Price &amp; Availability/);
  assert.match(hero, new RegExp(`href="tel:\\${PHONE}"`));
  assert.match(hero, new RegExp(`href="sms:\\${PHONE}"`));
  assert.match(hero, /class="hero-packages-link" href="#services"/);
  // One discreet line; the booking-copy contract (hero-zero-charge-promise) pairs the value with its label.
  assert.match(hero, /<p class="hero-assure"><span class="hero-assure-val">No payment today<\/span><span class="hero-assure-sep" aria-hidden="true">·<\/span><span class="hero-assure-lbl">Request first, pay later<\/span><\/p>/);
  // Prices, the full reviews and the booking disclosures stay on the page below the hero.
  const below = html.slice(html.indexOf('</section>', html.indexOf('<h1')));
  assert.match(below, /id="services"/);
  assert.match(below, /\$200/);
  assert.match(below, /id="reviews"/);
  assert.match(html, /A request is not an appointment until it is confirmed\./);
  assert.match(html, /Request first, pay later/);
});

test('index.html: same-day copy is qualified everywhere it is a headline claim', () => {
  const html = read('index.html');
  assert.doesNotMatch(html, /Same-day available/);
  assert.match(html, /hero-trust-chip--accent">Same-day if a slot is open</);
});
