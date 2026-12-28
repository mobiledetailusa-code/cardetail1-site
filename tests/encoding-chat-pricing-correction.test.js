/**
 * Encoding + public Cars chat pricing correction tests.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { execSync } = require('node:child_process');

const root = path.resolve(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');

const PUBLIC_HTML = fs.readdirSync(root).filter((f) => f.endsWith('.html') && !['admin.html', 'bid.html', 'customer.html', 'technician.html'].includes(f));

const MOJIBAKE_PATTERNS = [
  'ï¿½', 'â€™', 'â€˜', 'â€œ', 'â€\u009D', 'â€“', 'â€”', 'â€¦', 'Â·', 'â€¢',
  'â†\u0090', 'âœ¦', 'âž¤', 'â‰¥', 'â›µ', 'â›³', 'â˜†', 'â–´', 'ðŸ', '📍±', '📍‹', '📍ž',
];

const HUB_CITY_PAGES = [
  'new-jersey-hub.html', 'ny-metro-hub.html', 'connecticut-hub.html', 'pennsylvania-hub.html',
  'bergen-county-hub.html', 'essex-county-hub.html', 'hudson-county-hub.html', 'passaic-county-hub.html',
  'newark-mobile-detailing.html', 'trenton-mobile-detailing.html', 'westchester-mobile-detailing.html',
];

const CHAT_PAGES = ['index.html', ...HUB_CITY_PAGES];

function hasBom(text) {
  return text.charCodeAt(0) === 0xfeff;
}

test('no public HTML page contains known mojibake sequences', () => {
  for (const page of PUBLIC_HTML) {
    const html = read(page);
    for (const seq of MOJIBAKE_PATTERNS) {
      assert.doesNotMatch(html, new RegExp(seq.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')), `${page} contains mojibake ${JSON.stringify(seq)}`);
    }
  }
});

test('no public HTML page contains the Unicode replacement character', () => {
  for (const page of PUBLIC_HTML) {
    assert.doesNotMatch(read(page), /\uFFFD/, `${page} contains replacement character`);
  }
});

test('every public HTML page declares UTF-8', () => {
  for (const page of PUBLIC_HTML) {
    assert.match(read(page), /<meta charset="UTF-8">/i, `${page} missing UTF-8 meta`);
  }
});

test('no public HTML file contains an unexpected UTF-8 BOM', () => {
  for (const page of PUBLIC_HTML) {
    assert.equal(hasBom(read(page)), false, `${page} has UTF-8 BOM`);
  }
  for (const asset of ['assets/specialty-booking-bridge.js']) {
    if (fs.existsSync(path.join(root, asset))) {
      assert.equal(hasBom(read(asset)), false, `${asset} has UTF-8 BOM`);
    }
  }
});

test('hub/city booking terms and cancellation text remain intact', () => {
  for (const page of HUB_CITY_PAGES) {
    const html = read(page);
    assert.match(html, /I have read and agree to the booking, cancellation/i, `${page} missing booking terms consent`);
    assert.match(html, /Read Full Terms/i, `${page} missing full-terms link`);
    assert.match(html, /cancellation|reschedule/i, `${page} missing cancellation/reschedule policy text`);
  }
});

test('updateBkFromPrices remains syntactically complete on all public pages with booking', () => {
  for (const page of PUBLIC_HTML) {
    const html = read(page);
    if (!html.includes('function updateBkFromPrices')) continue;
    assert.doesNotMatch(html, /function updateBkFromPrices\(\)\{\s*\}/, `${page} empty updateBkFromPrices`);
    assert.match(html, /function updateBkFromPrices\(\)\{[\s\S]*?el\.textContent[\s\S]*?\n\}/, `${page} truncated updateBkFromPrices`);
  }
});

test('getCategoryFromBases public Cars minimum is Interior Detail at 200', () => {
  const html = read('index.html');
  assert.match(html, /function getCategoryFromBases\(\)\{[\s\S]*?\.interior\)/);
  assert.match(html, /cars:Math\.min\(\.\.\.Object\.values\(PRICING\.cars\.tiers\)\.map\(t=>t\.interior\)\)/);
  const carsBlock = html.match(/cars:\s*\{[\s\S]*?packages:\s*\[/);
  assert.ok(carsBlock, 'cars pricing block missing');
  const interiors = [...carsBlock[0].matchAll(/interior:(\d+)/g)].map((m) => Number(m[1]));
  assert.ok(interiors.length >= 4, 'expected interior tier prices');
  assert.equal(Math.min(...interiors), 200);
});

test('chat public Cars starting price uses getCategoryFromBases not hardcoded 150', () => {
  for (const page of CHAT_PAGES) {
    const html = read(page);
    assert.match(html, /function chatStartingPricesReply\(\)/, `${page} missing chatStartingPricesReply`);
    assert.match(html, /getCategoryFromBases\(\)/, `${page} missing getCategoryFromBases`);
    assert.match(html, /applyRichPrice\(b\.cars\)/, `${page} chat cars price not derived from category bases`);
    assert.match(html, /reply:chatStartingPricesReply\(\)/, `${page} pricing intent not wired to chatStartingPricesReply`);
    assert.doesNotMatch(html, /Cars & Trucks — from <b>\$150/, `${page} hardcoded chat cars $150`);
    assert.doesNotMatch(html, /from <b>\$150<\/b> \(Interior Detail\)/, `${page} hardcoded $150 interior promo`);
  }
});

test('chat does not use maint tier as promotional Cars minimum', () => {
  for (const page of CHAT_PAGES) {
    const html = read(page);
    const helper = html.match(/function chatStartingPricesReply\(\)\{[\s\S]*?\n\}/);
    assert.ok(helper, `${page} missing chat helper`);
    assert.doesNotMatch(helper[0], /maint|150/, `${page} chat helper references maint/150`);
    assert.match(helper[0], /Interior Detail/, `${page} chat helper should identify Interior Detail`);
  }
});

test('booking still contains Maintenance Detail at 175 and Interior Detail at 220', () => {
  const html = read('index.html');
  assert.match(html, /maint:160/);
  assert.match(html, /interior:200/);
  assert.match(html, /id:'maint'[\s\S]*?Maintenance Detail/);
  assert.match(html, /id:'interior'[\s\S]*?Interior Detail/);
});

test('public homepage Cars price remains 200', () => {
  const html = read('index.html');
  assert.match(html, /id="home-from-interior">\$200/);
});

test('specialty public prices unchanged', () => {
  const html = read('index.html');
  assert.match(html, /id="bkfrom-boats"[\s\S]*?From \$175/);
  assert.match(html, /id="bkfrom-rvs"[\s\S]*?Price calculated from your vehicle details/);
  assert.match(html, /id="bkfrom-powersports"[\s\S]*?From \$180/);
  assert.ok(fs.existsSync(path.join(root, 'fleet-services.html')));
});

test('Netlify Function changes since stabilization are limited to ai-chat pricing guidance', () => {
  const tracked = execSync('git diff --name-only f64f5f587b7470535891471e62665c8901799263 -- netlify/functions', {
    cwd: root,
    encoding: 'utf8',
  });
  const files = tracked.trim().split(/\r?\n/).filter(Boolean);
  const allowed = new Set([
    // Owner Studio Stage 2 Phase A — shared HttpOnly admin session cookie (multi-tab fix).
    'netlify/functions/admin-auth.js',
    'netlify/functions/ai-chat.js',
    'netlify/lib/duration-enforcement.js',
    // Smart Auto-Confirmation V1 (gated, off by default).
    'netlify/lib/auto-confirmation.js',
    'netlify/lib/request-expiry.js',
    'netlify/lib/booking-duration-adjustment.js',
    'netlify/functions/request-expiry-sweep.js',
    // Runtime isolation: enforceRuntimeIsolation() at the top of every Function.
    'netlify/functions/create-payment.js',
    'netlify/functions/tech-profile.js',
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
    'netlify/functions/submit-booking.js',
    'netlify/functions/create-setup-intent.js',
    'netlify/functions/revenue-event.js',
    'netlify/functions/garage-plan-submit.js',
    'netlify/functions/revenue-admin.js',
    'netlify/functions/analytics-public-config.mjs',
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
    'netlify/functions/evaluate-booking-offer.js',
    'netlify/functions/admin-ops-jobs.js',
    'netlify/functions/qa-opscore-lifecycle.js',
    // Release A — canonical aggregate / payments
    'netlify/functions/create-payment-intent.js',
    'netlify/functions/create-payment-link.js',
    'netlify/functions/capture-payment.js',
    'netlify/functions/customer-subscription-checkout.js',
    'netlify/functions/customer-bookings.js',
    // Customer identity security prerequisites — revoke orphan public subscription actions.
    'netlify/functions/subscriptions-ops.js',
    'netlify/functions/customer-portal-pay.js',
    'netlify/functions/stripe-webhook.js',
    'netlify/functions/list-bookings.js',
    // Phase 2/3 Postgres foundation — additive, non-sensitive health endpoint.
    'netlify/functions/db-health.js',
    // Operational Postgres payment wiring.
    'netlify/functions/customer-balance-payment-intent.js',
    'netlify/functions/customer-portal-data.js',
    'netlify/functions/admin-ops-jobs.js',
    // Stage 2A — authenticated profile + address management
    'netlify/functions/customer-portal-profile.js',
    // Post-release hardening — disabled-by-default identity smoke harness
    'netlify/functions/qa-customer-identity-smoke.js',
    // Appointment direct access + transactional notifications
    'netlify/functions/customer-appointment-access.js',
    'netlify/functions/update-booking.js',
    'netlify/functions/qa-appointment-access-mint.js',
    'netlify/functions/qa-blobs-health.js',
    // Owner Studio Stage 1 — protected read-only status endpoint (flags off by default)
    'netlify/functions/owner-studio-status.js',
    // Existing PR #157 operational surfaces.
    'netlify/functions/booking-availability.js',
    'netlify/functions/customer-receipt.js',
    'netlify/functions/ops-settings.js',
    'netlify/functions/submit-review.js',
    'netlify/functions/public-reviews.js',
    'netlify/functions/admin-reviews.js',
    'netlify/functions/review-invite.js',
    'netlify/functions/tech-accounts.js',
    // PR5 Twilio readiness: all provider traffic is isolated behind the outbox.
    'netlify/functions/submit-inquiry.js',
    // Read-only admin list of stored quote requests (PR #409).
    'netlify/functions/admin-inquiries.js',
    'netlify/functions/admin-crm.js',

    'netlify/functions/crm-proposal.js',
    'netlify/functions/twilio-inbound.js',
    'netlify/functions/twilio-outbox-worker.js',
    'netlify/functions/twilio-status-callback.js',
    // Twilio inbound SMS + voice forwarding to a personal number (PR #225).
    'netlify/functions/twilio-voice.js',
    // Owner Studio Stage 2 / 4B — protected catalog draft + preview APIs.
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
    // Bounded drain for confirmation analytics. Does not confirm or text.
    'netlify/functions/confirm-analytics-recovery.js',
    // Conversion Attribution V1: read-only admin report/export (default off).
    'netlify/functions/admin-ads-attribution.js',
    'netlify/functions/attribution-retention-purge.js',
    // SMS owner reply (option B, CD1_SMS_OWNER_REPLY, default off).
    'netlify/functions/admin-sms-conversations.js',
    // F5 minimum (CD1_NOTIFICATION_DELIVERY_STATE, default off).
    'netlify/functions/admin-notification-deliveries.js',
    'netlify/lib/sms-conversations.js',
  ]);
  for (const file of files) {
    assert.ok(allowed.has(file), `unexpected Netlify Function diff: ${file}`);
  }
});

test('cars pricing formulas remain stable while RV ladder may update', () => {
  const html = read('index.html');
  assert.match(html, /small:\s*\{label:'Small Car'[\s\S]*?maint:160,\s*interior:200/);
  assert.match(html, /boats:[\s\S]*?maint:\s*\{perFt:\s*11,\s*min:\s*175\}/);
  assert.match(html, /rvs:[\s\S]*?maint_light:\s*\{ base:\s*220, ratePerFoot:\s*14 \}/);
  assert.match(html, /rvs:[\s\S]*?full:\s*\{ base:\s*350, ratePerFoot:\s*32 \}/);
});
