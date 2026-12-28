const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { execSync } = require('node:child_process');

const root = path.resolve(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');

const index = read('index.html');

function extractHomeServiceAreasSection(html) {
  const match = html.match(/<section class="home-service-areas"[\s\S]*?<\/section>/);
  assert.ok(match, 'home-service-areas section missing');
  return match[0];
}

function extractCityLinks(section) {
  const links = [];
  const re = /<a class="service-area-city-link"\s+href="([^"]+)">([^<]+)<\/a>/g;
  let m;
  while ((m = re.exec(section)) !== null) {
    links.push({ href: m[1], text: m[2].trim() });
  }
  return links;
}

function extractHubLinks(section) {
  const links = [];
  const re = /<a class="service-area-hub-link"\s+href="([^"]+)">([^<]+)<\/a>/g;
  let m;
  while ((m = re.exec(section)) !== null) {
    links.push({ href: m[1], text: m[2].trim() });
  }
  return links;
}

function hrefExists(href) {
  const [file, hash] = href.replace(/^\//, '').split('#');
  const disk = !file ? 'index.html' : (file.endsWith('.html') ? file : `${file}.html`);
  const filePath = path.join(root, disk);
  assert.ok(fs.existsSync(filePath), `missing file for href ${href}`);
  if (hash) {
    const html = read(disk);
    assert.match(html, new RegExp(`id="${hash}"`));
  }
}

const section = extractHomeServiceAreasSection(index);
const cityLinks = extractCityLinks(section);
const hubLinks = extractHubLinks(section);

const expectedCityHrefs = [
  '/palisades-park-mobile-detailing',
  '/fort-lee-mobile-detailing',
  '/paramus-mobile-detailing',
  '/hackensack-mobile-detailing',
  '/englewood-mobile-detailing',
  '/teaneck-mobile-detailing',
  '/ridgewood-mobile-detailing',
  '/edgewater-mobile-detailing',
  '/franklin-lakes-mobile-detailing',
  '/mahwah-mobile-detailing',
  '/tenafly-mobile-detailing',
  '/bergen-county-hub',
];

test('homepage contains the Mobile Detailing Near You section', () => {
  assert.match(section, /aria-labelledby="home-service-areas-title"/);
  assert.match(section, /<h2 id="home-service-areas-title" class="sec-title">Mobile Detailing Near You<\/h2>/);
  assert.match(section, /SERVICE AREAS/);
  assert.match(section, /Based in Bergen County, Cardetail1 provides/);
});

test('section is placed after reviews and before final CTA', () => {
  const reviewsIdx = index.indexOf('<div id="reviews"');
  const areasIdx = index.indexOf('<section class="home-service-areas"');
  const ctaIdx = index.indexOf('<!-- CTA SECTION -->');
  assert.ok(reviewsIdx > -1 && areasIdx > reviewsIdx, 'areas should follow reviews');
  assert.ok(ctaIdx > areasIdx, 'areas should precede final CTA');
});

test('section contains 8 to 12 city links', () => {
  assert.ok(cityLinks.length >= 8 && cityLinks.length <= 12, `got ${cityLinks.length}`);
  assert.equal(cityLinks.length, expectedCityHrefs.length);
});

test('every city link is an anchor with a valid href in raw HTML', () => {
  for (const link of cityLinks) {
    assert.match(link.href, /^\/[a-z0-9-]+(#.+)?$/i);
    assert.doesNotMatch(link.href, /\.html/);
    assert.ok(link.text.length > 0);
    hrefExists(link.href);
  }
});

test('city links do not use onclick-only navigation', () => {
  assert.doesNotMatch(section, /<a class="service-area-city-link"[^>]*onclick=/);
  for (const link of cityLinks) {
    assert.doesNotMatch(link.href, /^javascript:/i);
    assert.notEqual(link.href, '');
  }
});

test('no duplicate city links exist', () => {
  const hrefs = cityLinks.map((l) => l.href);
  assert.equal(new Set(hrefs).size, hrefs.length);
  const texts = cityLinks.map((l) => l.text.toLowerCase());
  assert.equal(new Set(texts).size, texts.length);
});

test('homepage uses confirmed existing city and county URLs only', () => {
  assert.deepEqual(cityLinks.map((l) => l.href), expectedCityHrefs);
});

test('state hub links for NJ, NY and CT exist', () => {
  const hrefs = hubLinks.map((l) => l.href);
  assert.ok(hrefs.includes('/new-jersey-hub'));
  assert.ok(hrefs.includes('/ny-metro-hub'));
  assert.ok(hrefs.includes('/connecticut-hub'));
  assert.equal(hubLinks.length, 3);
});

test('nearby counties each link to their own hub', () => {
  const links = [];
  const re = /<a class="service-area-county-link"\s+href="([^"]+)">([^<]+)<\/a>/g;
  let m;
  while ((m = re.exec(section)) !== null) {
    links.push({ href: m[1], text: m[2].trim() });
  }
  assert.deepEqual(links.map((l) => l.href), [
    '/bergen-county-hub',
    '/hudson-county-hub',
    '/essex-county-hub',
    '/passaic-county-hub',
    '/union-county-hub',
    '/morris-county-hub',
    '/rockland-county-hub',
    '/westchester-mobile-detailing',
    '/fairfield-county-hub',
  ]);
  for (const link of links) {
    assert.match(link.text, /County/);
    hrefExists(link.href);
  }
  assert.match(section, /Each nearby county has its own page/);
});

test('Pennsylvania is not promoted in the homepage service areas section', () => {
  assert.doesNotMatch(section, /Pennsylvania/i);
  assert.doesNotMatch(section, /pennsylvania-hub\.html/);
});

test('section does not list ZIP codes', () => {
  assert.doesNotMatch(section, /\b\d{5}\b/);
  assert.doesNotMatch(section, /ZIP/i);
});

test('city links are present in initial HTML without accordion or JS dependency', () => {
  assert.match(index, /class="service-area-city-grid"/);
  assert.doesNotMatch(section, /<details/);
  assert.doesNotMatch(section, /service-area-accordion/);
});

test('mobile layout guards against horizontal overflow in service areas CSS', () => {
  const css = read('assets/luxury-theme.css');
  assert.match(css, /\.home-service-areas[\s\S]*overflow-x:\s*hidden/);
  assert.match(css, /overflow-wrap:\s*anywhere/);
});

test('booking flow remains available and Fleet stays excluded from public booking', () => {
  assert.match(index, /id="bk-ov"/);
  assert.match(index, /function openBooking/);
  assert.doesNotMatch(index, /openBooking\('fleet'\)/);
});

test('no Netlify Function files changed in this scope', () => {
  const diff = execSync('git diff --name-only HEAD', { cwd: root, encoding: 'utf8' });
  const changed = diff.split('\n').filter(Boolean);
  const functionChanges = changed.filter((file) => /^netlify\/functions\//.test(file));
  const allowed = new Set([
    'netlify/functions/ai-chat.js',
    'netlify/lib/duration-enforcement.js',
    // Smart Auto-Confirmation V1 (gated, off by default).
    'netlify/lib/auto-confirmation.js',
    'netlify/lib/request-expiry.js',
    'netlify/lib/booking-duration-adjustment.js',
    'netlify/functions/request-expiry-sweep.js',
    // Runtime isolation: enforceRuntimeIsolation() at the top of every Function.
    'netlify/functions/admin-inquiries.js',
    'netlify/functions/admin-crm.js',

    'netlify/functions/crm-proposal.js',
    'netlify/functions/booking-availability.js',
    'netlify/functions/confirm-analytics-recovery.js',
    'netlify/functions/create-payment.js',
    'netlify/functions/db-health.js',
    'netlify/functions/qa-customer-identity-smoke.js',
    'netlify/functions/tech-profile.js',
    'netlify/functions/twilio-voice.js',
    // Preview storage isolation: Blob imports routed through netlify/lib/guarded-blobs.js.
    'netlify/functions/auction.js',
    'netlify/functions/recent-work-admin.js',
    'netlify/functions/recent-work-image.js',
    'netlify/functions/recent-work-upload.js',
    'netlify/functions/recent-work.js',
    'netlify/functions/submit-authorization.js',
    'netlify/functions/tag-booking.js',
    'netlify/functions/tech-auth.js',
    'netlify/functions/techs.js',
    'netlify/functions/ops-settings.js',
    'netlify/functions/submit-booking.js',
    'netlify/functions/create-setup-intent.js',
    'netlify/functions/revenue-event.js',
    'netlify/functions/garage-plan-submit.js',
    'netlify/functions/revenue-admin.js',
    'netlify/functions/admin-ads-attribution.js',
    'netlify/functions/attribution-retention-purge.js',
    // SMS owner reply (option B, CD1_SMS_OWNER_REPLY, default off).
    'netlify/functions/admin-sms-conversations.js',
    // F5 minimum (CD1_NOTIFICATION_DELIVERY_STATE, default off).
    'netlify/functions/admin-notification-deliveries.js',
    'netlify/lib/sms-conversations.js',
    'netlify/lib/attribution-retention.js',
    'netlify/lib/ad-attribution.js',
    'netlify/lib/ad-attribution-report.js',
    'netlify/lib/commercial-events.js',
    'netlify/functions/revenue-resume-link.js',
    'netlify/functions/booking-card-status.js',
    'netlify/functions/lookup-booking.js',
    'netlify/functions/request-cancellation.js',
    'netlify/functions/submit-customer-action.js',
    'netlify/functions/admin-customer-requests.js',
    'netlify/functions/customer-portal-auth.js',
    'netlify/functions/customer-portal-data.js',
    'netlify/functions/customer-portal-vehicles.js',
    'netlify/functions/tech-complete-job.js',
    'netlify/functions/tech-jobs.js',
    'netlify/functions/job-photo-image.js',
    'netlify/functions/tech-job-photos.js',
    'netlify/functions/tech-auctions.js',
    'netlify/functions/customer-portal-action.js',
    // Release B — post-service review / 48h service-issue window
    'netlify/functions/submit-review.js',
    'netlify/functions/public-reviews.js',
    'netlify/functions/admin-reviews.js',
    'netlify/functions/review-invite.js',
    'netlify/functions/evaluate-booking-offer.js',
    'netlify/functions/admin-ops-jobs.js',
    'netlify/functions/qa-opscore-lifecycle.js',
    'netlify/functions/qa-revops-lifecycle.js',
    // Release A — canonical aggregate / payments
    'netlify/functions/create-payment-intent.js',
    'netlify/functions/create-payment-link.js',
    'netlify/functions/capture-payment.js',
    'netlify/functions/customer-subscription-checkout.js',
    'netlify/functions/customer-bookings.js',
    // Customer identity security prerequisites — revoke orphan public subscription actions.
    'netlify/functions/subscriptions-ops.js',
    'netlify/functions/customer-portal-pay.js',
    'netlify/functions/customer-balance-payment-intent.js',
    'netlify/functions/stripe-webhook.js',
    'netlify/functions/customer-receipt.js',
    'netlify/functions/list-bookings.js',
    // Stage 2A — authenticated profile + address management
    'netlify/functions/customer-portal-profile.js',
    // Appointment direct access + transactional notifications
    'netlify/functions/customer-appointment-access.js',
    'netlify/functions/update-booking.js',
    'netlify/functions/qa-appointment-access-mint.js',
    'netlify/functions/qa-blobs-health.js',
    // Admin technicians lazy-load — lightweight list mode + skip booking scan
    'netlify/functions/tech-accounts.js',
    // PR5 Twilio readiness: all provider traffic is isolated behind the outbox.
    'netlify/functions/submit-inquiry.js',
    'netlify/functions/twilio-inbound.js',
    'netlify/functions/twilio-outbox-worker.js',
    'netlify/functions/twilio-status-callback.js',
    // Owner Studio — protected status + catalog draft APIs (flags off by default).
    'netlify/functions/owner-studio-status.js',
    'netlify/functions/owner-studio-catalog.js',
    'netlify/functions/owner-studio-release.js',
    'netlify/functions/owner-studio-catalog-preview.js',
    'netlify/functions/admin-auth.js',
    // Booking Step 4 ZIP-biased street suggestions (no payment imports).
    'netlify/functions/address-suggest.js',
    'netlify/functions/welcome-lead-capture.js',
    // PR B — booking-scoped Quick Ops + payment resume
    'netlify/functions/admin-quick-ops.js',
    'netlify/functions/tech-quick-ops.js',
    'netlify/functions/tech-assignment.js',
    'netlify/functions/payment-resume.js',
    // Ceramic coating checkout prices the deposit on the server.
    'netlify/functions/ceramic-checkout-intent.js',
    // Read-only historical payment audit (dry-run, production only).
    'netlify/functions/financial-reconciliation-audit.js',
    // Production customer Stripe payments fail closed unless explicitly enabled.
    'netlify/functions/stripe-config.js',
  ]);
  for (const file of functionChanges) {
    assert.ok(allowed.has(file), `unexpected function change: ${file}`);
  }
});

test('state-hub accordions remain intact', () => {
  for (const hub of [
    'new-jersey-hub.html',
    'ny-metro-hub.html',
    'connecticut-hub.html',
    'pennsylvania-hub.html',
  ]) {
    const html = fs.readFileSync(path.join(root, hub), 'utf8');
    assert.match(html, /class="service-area-accordion"/, `${hub} missing accordion`);
    assert.match(html, /data-single-open/, `${hub} missing single-open accordion group`);
    assert.match(html, /id="service-areas"/, `${hub} missing service-areas section`);
  }
});

test('home links every published Hudson County town page and the Hudson hub', () => {
  const section = extractHomeServiceAreasSection(index);
  const re = /<a class="service-area-city-link service-area-town-link"\s+href="([^"]+)">([^<]+)<\/a>/g;
  const hrefs = [];
  let m;
  while ((m = re.exec(section))) hrefs.push(m[1]);
  const expected = ['jersey-city', 'hoboken', 'bayonne', 'union-city', 'secaucus', 'weehawken', 'north-bergen', 'west-new-york', 'kearny']
    .map((s) => `/${s}-mobile-detailing`).concat('/hudson-county-hub');
  assert.deepEqual(hrefs, expected);
  for (const href of hrefs) hrefExists(href);
  assert.match(section, /<h3 class="home-county-heading">Hudson County towns<\/h3>/);
});

test('home title and description name the approved North Jersey counties, not Bergen only', () => {
  assert.match(index, /<title>Mobile Car Detailing in North Jersey \| Cardetail1<\/title>/);
  const desc = (index.match(/<meta name="description" content="([^"]*)"/) || [])[1] || '';
  for (const c of ['Bergen', 'Hudson', 'Essex', 'Passaic']) assert.match(desc, new RegExp(c));
  assert.ok(desc.length <= 160, `description ${desc.length} chars`);
});
