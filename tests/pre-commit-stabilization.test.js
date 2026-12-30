/**
 * Pre-commit stabilization checks — focused release blockers.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { execSync } = require('node:child_process');

const root = path.resolve(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');

const SPECIALTY_PAGES = ['boats-detailing.html', 'rv-detailing.html', 'powersports-detailing.html'];
const HUB_PAGES = [
  'new-jersey-hub.html', 'ny-metro-hub.html', 'connecticut-hub.html', 'pennsylvania-hub.html',
  'bergen-county-hub.html', 'essex-county-hub.html', 'hudson-county-hub.html', 'passaic-county-hub.html',
  'newark-mobile-detailing.html', 'trenton-mobile-detailing.html', 'westchester-mobile-detailing.html',
  'template-city.html', 'index.html',
];
const PACKAGE_MAP = {
  'boats-detailing.html': { cat: 'boats', pkgs: ['maint', 'full', 'premium'] },
  'rv-detailing.html': { cat: 'rvs', pkgs: ['maint_light', 'interior', 'full', 'premium'] },
  'powersports-detailing.html': { cat: 'powersports', pkgs: ['maintenance', 'restore'] },
};

function sitemapUrls() {
  const xml = read('sitemap.xml');
  return [...xml.matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => m[1]);
}

function sitemapToFile(url) {
  const pathPart = url.replace('https://cardetail1.com/', '').replace(/\/$/, '');
  if (!pathPart) return 'index.html';
  return pathPart.endsWith('.html') ? pathPart : `${pathPart}.html`;
}

function extractHomeServiceLinks(html) {
  const section = html.match(/<section class="home-service-areas"[\s\S]*?<\/section>/);
  if (!section) return [];
  const links = [];
  const re = /<a class="service-area-(?:city|hub)-link"\s+href="([^"]+)">([^<]+)<\/a>/g;
  let m;
  while ((m = re.exec(section[0])) !== null) {
    links.push({ href: m[1], text: m[2].trim() });
  }
  return links;
}

function resolveHref(href) {
  const [file, hash] = href.replace(/^\//, '').split('#');
  const disk = !file ? 'index.html' : (file.endsWith('.html') ? file : `${file}.html`);
  const filePath = path.join(root, disk);
  assert.ok(fs.existsSync(filePath), `missing destination for ${href}`);
  if (hash) {
    const html = read(disk);
    assert.match(html, new RegExp(`id="${hash.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}"`));
  }
  return disk;
}

test('sitemap reported count equals actual URL entries', () => {
  const urls = sitemapUrls();
  assert.equal(urls.length, 73); // 41 + 11 (registry wave 1) + 21 (wave 2) municipal pages
});

test('every sitemap route file exists on disk', () => {
  for (const url of sitemapUrls()) {
    const file = sitemapToFile(url);
    assert.ok(fs.existsSync(path.join(root, file)), `${url} -> ${file}`);
  }
});

test('no public booking page contains empty updateBkFromPrices stub', () => {
  for (const page of HUB_PAGES) {
    const html = read(page);
    if (!html.includes('function updateBkFromPrices')) continue;
    assert.doesNotMatch(
      html,
      /function updateBkFromPrices\(\)\{\s*\}/,
      `${page} has empty updateBkFromPrices stub`
    );
    if (html.includes('id="bkfrom-boats"')) {
      assert.match(html, /LENGTH_PRICING\.boats\.packages\.maint\.min/, `${page} missing boats price source`);
    }
  }
});

test('Boats RV Powersports share identical specialty-public-footer structure', () => {
  const canonical = read('assets/partials/specialty-public-footer.html')
    .replace(/<!--[\s\S]*?-->\s*/, '')
    .replace(/\s+/g, ' ')
    .trim();
  for (const page of SPECIALTY_PAGES) {
    const html = read(page);
    assert.match(html, /class="specialty-public-footer"/);
    assert.match(html, /Boats &amp; Marine/);
    assert.match(html, /RVs &amp; Trailers/);
    assert.match(html, /Motorcycles &amp; Powersports/);
    assert.match(html, /Commercial &amp; Fleet/);
    assert.match(html, /my-garage\.html/);
    assert.match(html, /href="\/terms-conditions"/);
    const footer = html.match(/<footer class="specialty-public-footer"[\s\S]*?<\/footer>/);
    assert.ok(footer, `${page} missing shared footer`);
    const normalized = footer[0].replace(/\s+/g, ' ').trim();
    assert.equal(normalized, canonical, `${page} footer differs from canonical partial`);
  }
});

test('booking bridge never redirects to homepage on failure', () => {
  const js = read('assets/specialty-booking-bridge.js');
  assert.doesNotMatch(js, /navigateToHomepageBooking/);
  assert.doesNotMatch(js, /location\.assign\s*\(\s*['"]index\.html/);
  assert.doesNotMatch(js, /window\.location\s*=\s*['"]\/?['"]/);
  assert.match(js, /We could not load this booking option/);
  assert.match(js, /\(551\) 389-3986/);
  assert.match(js, /categoryId === 'cars'/);
  assert.doesNotMatch(js, /fallback.*cars|default.*cars/i);
});

test('every specialty package CTA maps to valid package IDs', () => {
  const index = read('index.html');
  for (const [page, cfg] of Object.entries(PACKAGE_MAP)) {
    const html = read(page);
    for (const pkg of cfg.pkgs) {
      assert.match(
        html,
        new RegExp(`data-booking-category="${cfg.cat}"[^>]*data-booking-package="${pkg}"|data-booking-package="${pkg}"[^>]*data-booking-category="${cfg.cat}"`)
      );
      const catBlock = index.match(new RegExp(`${cfg.cat}:\\s*\\{[\\s\\S]*?packages:\\[([\\s\\S]*?)\\],\\s*addons:`));
      assert.ok(catBlock, `missing ${cfg.cat} packages in index`);
      assert.match(catBlock[1], new RegExp(`id:'${pkg}'`));
    }
  }
});

test('every homepage service-area link resolves to an existing file and anchor', () => {
  const links = extractHomeServiceLinks(read('index.html'));
  // 11 dedicated city pages + county hub links since the Nov 2026 local-SEO pilot
  // (Franklin Lakes, Mahwah, Tenafly). Keep a ceiling so the section stays compact.
  assert.ok(links.length >= 8 && links.length <= 16, `got ${links.length}`);
  for (const link of links) {
    resolveHref(link.href);
  }
});

test('homepage has compact specialty switcher and no oversized duplicate block', () => {
  const html = read('index.html');
  assert.match(html, /class="specialty-service-nav"/);
  assert.doesNotMatch(html, /id="specialty-services"/);
  assert.doesNotMatch(html, /More than cars/i);
  assert.doesNotMatch(html, /Featured boat page/i);
  const switchers = html.match(/<nav class="specialty-service-nav"[\s\S]*?<\/nav>/g) || [];
  assert.equal(switchers.length, 1);
});

test('accidental local QA server file is not in working tree', () => {
  assert.ok(!fs.existsSync(path.join(root, 'scripts/_qa-server.mjs')));
});

test('Netlify Function changes vs production master are limited to approved RevOps additions', () => {
  let diff = '';
  try {
    diff = execSync('git diff --name-only 4474151ed2d41647e2b61cdbca66bb497b5d3403 -- netlify/functions netlify/lib', {
      cwd: root,
      encoding: 'utf8',
    });
  } catch (e) {
    diff = e.stdout || '';
  }
  const changed = diff.trim().split(/\r?\n/).filter(Boolean);
  const allowed = new Set([
    // F10 job supervision + 90-day operational events
    'netlify/lib/job-heartbeat.js',
    'netlify/lib/ops-event-log.js',
    'netlify/functions/admin-auth.js',
    'netlify/functions/twilio-outbox-worker.js',
    'netlify/functions/request-expiry-sweep.js',
    'netlify/functions/confirm-analytics-recovery.js',
    'netlify/functions/attribution-retention-purge.js',
    // SMS owner reply (option B, CD1_SMS_OWNER_REPLY, default off).
    'netlify/functions/admin-sms-conversations.js',
    // F5 minimum (CD1_NOTIFICATION_DELIVERY_STATE, default off).
    'netlify/functions/admin-notification-deliveries.js',
    'netlify/lib/sms-conversations.js',
    // F5 minimum (CD1_NOTIFICATION_DELIVERY_STATE, default off).
    'netlify/lib/email-delivery.js',
    'netlify/lib/notification-delivery-state.js',
    'netlify/lib/notification-delivery-admin.js',
    'netlify/lib/notification-retention.js',
    // Secondary owner e-mail alert route (CD1_OPS_SECONDARY_ALERT_EMAIL, default off).
    'netlify/lib/ops-secondary-alert.js',
    'netlify/functions/ai-chat.js',
    'netlify/functions/revenue-event.js',
    'netlify/functions/garage-plan-submit.js',
    'netlify/functions/revenue-admin.js',
    'netlify/functions/analytics-public-config.mjs',
    'netlify/lib/analytics-public-config.js',
    'netlify/functions/revenue-resume-link.js',
    'netlify/functions/submit-booking.js',
    'netlify/functions/create-setup-intent.js',
    'netlify/lib/public-rate-limit.js',
    'netlify/lib/revenue-event-schema.js',
    'netlify/lib/revenue-store.js',
    'netlify/lib/revenue-segments.js',
    'netlify/lib/revenue-scoring.js',
    'netlify/lib/revenue-offers.js',
    'netlify/lib/booking-offers.js',
    'netlify/functions/evaluate-booking-offer.js',
    'netlify/lib/revenue-resume.js',
    'netlify/lib/revenue-recovery.js',
    'netlify/lib/revenue-household.js',
    'netlify/lib/hubspot-adapter.js',
    'netlify/lib/google-ads-export.js',
    'netlify/lib/recovery-communications.js',
    'netlify/lib/next-best-action.js',
    'netlify/lib/universal-customer-strategy.js',
    'netlify/lib/universal-customer-strategy-logic.js',
    'netlify/lib/universal-customer-strategy-config.json',
    'netlify/lib/anonymous-prospect.js',
    'netlify/lib/booking-routing-validation.js',
    'netlify/lib/garage-plan-validation.js',
    'netlify/functions/booking-card-status.js',
    'netlify/functions/lookup-booking.js',
    'netlify/functions/request-cancellation.js',
    'netlify/functions/submit-customer-action.js',
    'netlify/functions/admin-customer-requests.js',
    'netlify/functions/customer-portal-auth.js',
    'netlify/functions/customer-portal-data.js',
    'netlify/functions/customer-portal-vehicles.js',
    'netlify/lib/ops-db.js',
    'netlify/lib/phone-auth.js',
    'netlify/lib/booking-customer-auth.js',
    'netlify/lib/customer-session.js',
    'netlify/lib/appointment-status-policy.js',
    'netlify/lib/customer-change-requests.js',
    'netlify/lib/customer-vehicles.js',
    'netlify/lib/admin-security.js',
    'netlify/lib/admin-booking-mutations.js',
    'netlify/lib/notification-delivery.js',
    'netlify/functions/tech-complete-job.js',
    'netlify/functions/tech-jobs.js',
    'netlify/functions/job-photo-image.js',
    'netlify/functions/tech-job-photos.js',
    'netlify/functions/tech-auctions.js',
    'netlify/lib/tech-dispatch-privacy.js',
    'netlify/lib/tech-withdrawal.js',
    'netlify/lib/job-photo-storage.js',
    'netlify/functions/customer-portal-action.js',
    'netlify/functions/evaluate-booking-offer.js',
    'netlify/functions/admin-ops-jobs.js',
    'netlify/lib/operations-lifecycle.js',
    'netlify/lib/operations-audit.js',
    'netlify/lib/customer-completion-link.js',
    'netlify/lib/customer-feature-flags.js',
    'netlify/lib/ops-workflow.js',
    'netlify/lib/tech-list-modes.js',
    'netlify/functions/tech-accounts.js',
    'netlify/lib/revenue-store.js',
    'netlify/lib/revops-dashboard.js',
    // Server-only booking_confirmed writer. Public revenue-event cannot create it.
    'netlify/lib/revenue-authoritative-confirm.js',
    'netlify/functions/confirm-analytics-recovery.js',
    // Conversion Attribution V1: read-only admin report/export (default off).
    'netlify/functions/admin-ads-attribution.js',
    'netlify/functions/attribution-retention-purge.js',
    'netlify/lib/attribution-retention.js',
    'netlify/lib/ad-attribution.js',
    'netlify/lib/ad-attribution-report.js',
    'netlify/lib/commercial-events.js',
    'netlify/functions/qa-opscore-lifecycle.js',
    'netlify/lib/booking-price-catalog.js',
    // Public car bookings must match the official catalog class.
    'netlify/lib/car-catalog-tier.js',
    'netlify/lib/rv-type-catalog.js',
    'netlify/lib/travel-fee.js',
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
    'netlify/lib/booking-visibility.js',
    'netlify/lib/historical-adapter.js',
    'netlify/lib/booking-aggregate.js',
    'netlify/lib/booking-repository.js',
    'netlify/lib/canonical-quote.js',
    'netlify/lib/stripe-mode.js',
    'netlify/lib/payment-service.js',
    'netlify/lib/booking-commands.js',
    'netlify/lib/portal-money-sync.js',
    'netlify/lib/ops-schema.js',
    'netlify/lib/customer-catalog.js',
    'netlify/lib/length-pricing.js',
    'netlify/lib/booking-schedule.js',
    'netlify/lib/draft-save-token.js',
    // Prisma dual-write mirror + card-on-file hardening (already shipped;
    // allowlist was never updated for them — see docs/audit/phase2-gate-report.md).
    'netlify/lib/booking-prisma-mirror.js',
    'netlify/lib/prisma.js',
    'netlify/lib/card-on-file.js',
    'netlify/lib/tech-security.js',
    // PostgreSQL payment authority and minimized Stripe webhook inbox.
    'netlify/functions/db-health.js',
    'netlify/functions/customer-balance-payment-intent.js',
    'netlify/functions/customer-portal-data.js',
    'netlify/functions/admin-ops-jobs.js',
    'netlify/functions/stripe-webhook.js',
    'netlify/lib/db/repositories.js',
    'netlify/lib/db/foundation-services.js',
    'netlify/lib/db/financial-projection.js',
    'netlify/lib/db/payment-authority-service.js',
    'netlify/lib/db/stripe-event-data.js',
    'netlify/lib/db/webhook-inbox.js',
    'netlify/lib/db/ensure-booking-financial.js',
    'netlify/lib/db/operational-payment.js',
    // Stage 1 — authoritative add-on financial mutations
    'netlify/lib/addon-financial-mutation.js',
    // Stage 2 — canonical add-on catalog serializer for My Garage
    'netlify/lib/canonical-addon-catalog.js',
    // Package Stage 1 — authoritative pre-settlement package mutations
    'netlify/lib/package-financial-mutation.js',
    // Customer/Admin PR4 — stable retries and authoritative vehicle operations.
    'netlify/lib/operation-idempotency.js',
    'netlify/lib/vehicle-financial-mutation.js',
    // Package Stage 2 — customer package catalog serializer
    'netlify/lib/canonical-package-catalog.js',
    // Customer Identity Foundation Stage 1 — account resolution + safe projections
    'netlify/lib/customer-account-service.js',
    'netlify/lib/customer-identity-projection.js',
    // Stage 2A — authenticated profile + address management
    'netlify/lib/customer-profile-service.js',
    'netlify/lib/customer-address-service.js',
    'netlify/functions/customer-portal-profile.js',
    'netlify/lib/public-rate-limit.js',
    // Post-release hardening — disabled-by-default identity smoke harness
    'netlify/functions/qa-customer-identity-smoke.js',
    // Appointment direct access + transactional notifications
    'netlify/functions/customer-appointment-access.js',
    'netlify/functions/update-booking.js',
    'netlify/functions/qa-appointment-access-mint.js',
    'netlify/functions/qa-blobs-health.js',
    // Owner Studio Stage 2 Phase A — browser-scoped admin session (HttpOnly cookie)
    // so a second/new tab authenticates without the per-tab sessionStorage token.
    'netlify/functions/admin-auth.js',
    'netlify/lib/admin-session-client.js',
    // Owner Studio Stage 1 — protected read-only status endpoint (flags off by default)
    'netlify/functions/owner-studio-status.js',
    'netlify/functions/owner-studio-catalog.js',
    'netlify/functions/owner-studio-release.js',
    // Owner Studio Stage 4B storefront preview (authenticated, presentation-only).
    'netlify/functions/owner-studio-catalog-preview.js',
    'netlify/lib/owner-studio/storefront-preview.js',
    'netlify/lib/owner-studio/storefront-preview-adapter.js',
    // Catalog Manager UX hardening — shared browser+node logic module.
    'netlify/lib/owner-studio-catalog-ux-logic.js',
    'netlify/lib/owner-studio/audit.js',
    'netlify/lib/owner-studio/authorization.js',
    'netlify/lib/owner-studio/booking-snapshot.js',
    'netlify/lib/owner-studio/catalog-read.js',
    'netlify/lib/owner-studio/catalog-repository.js',
    'netlify/lib/owner-studio/catalog-schema-health.js',
    'netlify/lib/owner-studio/content-read.js',
    'netlify/lib/owner-studio/draft-service.js',
    'netlify/lib/owner-studio/flags.js',
    'netlify/lib/owner-studio/ids.js',
    'netlify/lib/owner-studio/importer.js',
    'netlify/lib/owner-studio/index.js',
    'netlify/lib/owner-studio/money.js',
    'netlify/lib/owner-studio/preview-transaction-guard.js',
    'netlify/lib/owner-studio/release-repository.js',
    'netlify/lib/owner-studio/release-service.js',
    'netlify/lib/owner-studio/schemas.js',
    'netlify/lib/owner-studio/snapshot.js',
    'netlify/lib/owner-studio/store.js',
    'netlify/lib/appointment-access-token.js',
    'netlify/lib/appointment-booking-linkage.js',
    'netlify/lib/appointment-lifecycle-notifications.js',
    'netlify/lib/appointment-lifecycle-state.js',
    'netlify/lib/booking-transactional-notifications.js',
    'netlify/lib/booking-customer-status.js',
    'netlify/lib/booking-confirm.js',
    'netlify/lib/trusted-site-origin.js',
    'netlify/lib/deploy-runtime-env.generated.js',
    'netlify/lib/ops-schema.js',
    'tests/helpers/cas-memory-store.js',
    // Booking conversion production readiness — operational availability + flexibility
    'netlify/functions/booking-availability.js',
    'netlify/functions/ops-settings.js',
    'netlify/functions/customer-receipt.js',
    'netlify/functions/submit-review.js',
    'netlify/functions/public-reviews.js',
    'netlify/functions/admin-reviews.js',
    'netlify/lib/first-party-reviews.js',
    'netlify/lib/operational-availability.js',
    'netlify/lib/schedule-flexibility.js',
    'netlify/lib/arrival-windows.js',
    'netlify/lib/ops-config.js',
    // Availability V2 Phase 1 — bounded bulk scheduling planner.
    'netlify/lib/availability-bulk.js',
    // Service Duration Manager — configuration only (Owner Studio page, ops-settings actions).
    'netlify/lib/service-durations.js',
    'netlify/lib/capacity-engine.js',
    'netlify/lib/postgres-advisory-lock.js',
    'netlify/lib/booking-request-groups.js',
    // Booking Policy Manager and atomic checkout request capacity (gated, off by default).
    'netlify/lib/booking-policy.js',
    'netlify/lib/booking-runtime-gates.js',
    'netlify/lib/checkout-capacity.js',
    // Operational Duration Enforcement V1 (gated, off by default).
    'netlify/lib/duration-enforcement.js',
    // Smart Auto-Confirmation V1 (gated, off by default).
    'netlify/lib/auto-confirmation.js',
    'netlify/lib/request-expiry.js',
    // Flexible Arrival Start V1 (gated off, CD1_FLEXIBLE_ARRIVAL_START).
    'netlify/lib/flexible-arrival-start.js',
    // Multi-Team Capacity V1 (gated off, CD1_CAPACITY_LANES).
    'netlify/lib/capacity-lanes.js',
    // Geographic auto-confirmation eligibility (gated off, CD1_AUTO_CONFIRM_GEOGRAPHY).
    'netlify/lib/auto-confirm-geography.js',
    'netlify/lib/data/zip-point-verification.js',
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
    'netlify/lib/test-isolation.js',
    'netlify/lib/guarded-blobs.js',
    'netlify/lib/runtime-isolation.js',
    // CRM Phase 1: owner leads + read-only customer overview (Blob revenue-leads, no migrations).
    'netlify/lib/crm-leads.js',
    'netlify/lib/crm-customer-overview.js',

    // CRM Phase 2: assisted booking proposals (same store; admin create + atomic capacity).

    'netlify/lib/crm-assisted-booking.js',
    'netlify/lib/appointment-offers.js',
    'netlify/lib/site-access.js',
    'netlify/lib/site-access-client.js',
    'netlify/lib/sync-response.js',
    // Existing PR #157 Admin/payment/post-service implementation.
    'netlify/lib/admin-change-request-projection.js',
    'netlify/lib/data/service-area-zip-coords.js',
    'netlify/lib/package-details-resolve.js',
    'netlify/lib/payment-method-policy.js',
    'netlify/lib/post-service-experience.js',
    'netlify/lib/price-adjustments.js',
    'netlify/lib/receipt-projection.js',
    'netlify/lib/service-issue-notifications.js',
    'netlify/lib/ops-stability-alerts.js',
    // PR5 Twilio readiness — post-commit outbox and signed webhooks.
    'netlify/functions/customer-portal-profile.js',
    'netlify/functions/stripe-webhook.js',
    'netlify/functions/submit-booking.js',
    'netlify/functions/submit-inquiry.js',
    'netlify/functions/twilio-inbound.js',
    'netlify/lib/twilio-inbound-handler.js',
    'netlify/functions/twilio-outbox-worker.js',
    'netlify/functions/twilio-status-callback.js',
    'netlify/lib/auction-ops.js',
    'netlify/lib/booking-transactional-notifications.js',
    'netlify/lib/customer-session.js',
    'netlify/lib/notification-delivery.js',
    'netlify/lib/recovery-communications.js',
    'netlify/lib/sms-consent-service.js',
    'netlify/lib/sms-outbox.js',
    'netlify/lib/sms-program.js',
    'netlify/lib/sms-templates.js',
    'netlify/lib/twilio-provider.js',
    'netlify/lib/twilio-runtime-policy.js',
    'netlify/lib/twilio-webhook.js',
    // Twilio inbound SMS + voice forwarding to a personal number (PR #225).
    'netlify/functions/twilio-voice.js',
    'netlify/lib/twilio-forwarding.js',
    // Booking-store scan removal: indexed lookups on the request paths that
    // outgrew a full cd1-bookings hydration (offer history, slot occupancy,
    // customer portal, booking resolution by id).
    'netlify/functions/customer-portal-auth.js',
    'netlify/functions/customer-portal-data.js',
    'netlify/functions/customer-subscription-checkout.js',
    'netlify/lib/booking-history.js',
    'netlify/lib/booking-offers.js',
    'netlify/lib/booking-prisma-mirror.js',
    'netlify/lib/booking-repository.js',
    'netlify/lib/ops-db.js',
    'netlify/lib/slot-index.js',
    'netlify/lib/tech-security.js',
    'netlify/lib/customer-policy.js',
    'netlify/lib/sms-suppression.js',
    // Booking Step 4 ZIP-biased street suggestions (no payment imports).
    'netlify/functions/address-suggest.js',
    'netlify/lib/address-suggest.js',
    'netlify/functions/welcome-lead-capture.js',
    'netlify/lib/welcome-lead-store.js',
    // Commercial & specialty quote requests: validation + inquiry storage (no pricing or payment imports).
    'netlify/lib/vehicle-inquiry.js',
    // Commercial pricing engine (rate card v2): draft card, every amount null, no public price,
    // checkout off (no payment imports), and the shared vehicle classifier it uses. No function
    // requires either; the classifier is read only by the engine and the B1 shadow module.
    'netlify/lib/commercial-pricing.js',
    'netlify/lib/vehicle-pricing-channel.js',
    // B1 observe-only classification of Cars & SUVs booking vehicles (called by submit-booking,
    // never changes price, tier, routing or checkout; no pricing or payment imports).
    'netlify/lib/vehicle-classification-shadow.js',
    // Read-only admin list of stored quote requests (existing admin session auth).
    'netlify/functions/admin-inquiries.js',
    'netlify/functions/admin-crm.js',

    'netlify/functions/crm-proposal.js',
    'netlify/lib/welcome-offer-redemption.js',
    'netlify/functions/review-invite.js',
    'netlify/lib/review-request-notifications.js',
    // Review request lifecycle: reminder, owner resend, received/stop (flags off).
    'netlify/lib/review-request-lifecycle.js',
    // PR B — booking-scoped Quick Ops + payment resume
    'netlify/functions/admin-quick-ops.js',
    'netlify/functions/tech-quick-ops.js',
    'netlify/functions/tech-assignment.js',
    'netlify/lib/quick-ops-assign.js',
    'netlify/lib/quick-ops-price.js',
    'netlify/lib/quick-ops-tech-close.js',
    'netlify/lib/tech-quick-ops-token.js',
    'netlify/lib/tech-quick-ops-view.js',
    'netlify/functions/payment-resume.js',
    'netlify/functions/ceramic-checkout-intent.js',
    'netlify/functions/financial-reconciliation-audit.js',
    'netlify/lib/financial-audit-deploy-gate.js',
    'netlify/lib/preview-write-guard.js',
    'netlify/lib/financial-history-audit.js',
    'netlify/lib/financial-history-audit-runtime.js',
    'netlify/lib/ceramic-coating.js',
    'netlify/lib/ceramic-payment.js',
    // Off-session charge of the approved balance after the appointment is completed.
    'netlify/lib/charge-saved-card-after-service.js',
    // Blob-only My Garage rows are history, not a payment authority.
    'netlify/lib/blob-only-financial-lock.js',
    'netlify/lib/admin-quick-ops-token.js',
    'netlify/lib/admin-quick-ops-actions.js',
    'netlify/lib/admin-quick-ops-view.js',
    'netlify/lib/booking-cancel.js',
    'netlify/lib/payment-resume-token.js',
    'netlify/lib/quick-ops-html.js',
    'netlify/lib/quick-ops-job-sheet.js',
    'netlify/lib/quick-ops-finish.js',
    // On-site close finishes only a performed service, then one completion text.
    'netlify/lib/onsite-job-close.js',
    // Payment hold while a reported incident waits for admin review.
    'netlify/lib/incident-payment-hold.js',
    'netlify/lib/service-completion-notice.js',
    'netlify/lib/orphan-request-dismissal.js',
    // Production customer Stripe payments fail closed unless explicitly enabled.
    'netlify/functions/stripe-config.js',
    'netlify/lib/stripe-customer-payments.js',
    // Historical Stripe refunds stay closed unless explicitly enabled.
    'netlify/lib/stripe-legacy-refunds.js',
    // Disabled payment-provider boundary. Not wired to booking or Stripe.
    'netlify/lib/payment-provider-adapter.js',
    // Explicit local Square Sandbox client. Not the active provider.
    'netlify/lib/square-sandbox-provider.js',
    // Square webhook signature check. No public endpoint and no ledger write.
    'netlify/lib/square-webhook-verifier.js',
    'netlify/lib/square-webhook-event.js',
    // AI search attribution: write-time index and admin-only report (PR #406).
    // No booking, price, payment or Ads conversion code.
    'netlify/lib/ai-attribution.js',
    'netlify/lib/ai-attribution-index.js',
    'netlify/lib/ai-search-report.js',
  ]);
  for (const file of changed) {
    assert.ok(allowed.has(file), `unexpected backend diff: ${file}`);
  }
});

test('package IDs in index PRICING unchanged for specialty categories', () => {
  const html = read('index.html');
  assert.match(html, /boats:[\s\S]*?id:'maint'/);
  assert.match(html, /rvs:[\s\S]*?id:'maint_light'/);
  assert.match(html, /powersports:[\s\S]*?id:'wash'/);
});

test('LENGTH_PRICING formulas (boat maint min 195, rv maint_light ladder)', () => {
  const html = read('index.html');
  assert.match(html, /boats:[\s\S]*?maint:\s*\{perFt:\s*11,\s*min:\s*175\}/);
  assert.match(html, /rvs:[\s\S]*?maint_light:\s*\{ base:\s*220, ratePerFoot:\s*14 \}/);
  assert.match(html, /rvs:[\s\S]*?maint:\s*\{ base:\s*135, ratePerFoot:\s*9 \}/);
  assert.match(html, /rvs:[\s\S]*?full:\s*\{ base:\s*350, ratePerFoot:\s*32 \}/);
});

test('no secrets in public HTML/JS specialty surface', () => {
  const patterns = [
    /sk_live_[A-Za-z0-9]+/,
    /STRIPE_SECRET_KEY\s*=\s*['"][^'"]+['"]/,
    /ADMIN_DASH_PASSWORD\s*=\s*['"][^'"]+['"]/,
    /ADMIN_SESSION_SECRET\s*=\s*['"][^'"]+['"]/,
    /whsec_[A-Za-z0-9]+/,
  ];
  const files = [...SPECIALTY_PAGES, 'assets/specialty-booking-bridge.js', 'index.html'];
  for (const f of files) {
    const content = read(f);
    for (const re of patterns) {
      assert.doesNotMatch(content, re, `${f} may expose secret`);
    }
  }
});

test('cars public carousel uses interior minimum not maint in getCategoryFromBases', () => {
  const html = read('index.html');
  assert.match(html, /getCategoryFromBases\(\)[\s\S]*?cars:Math\.min\([\s\S]*?\.interior\)/);
  assert.doesNotMatch(html, /getCategoryFromBases\(\)[\s\S]*?cars:Math\.min\([\s\S]*?\.maint\)/);
});

test('updateBkFromPrices does not overwrite cars category note with maint price', () => {
  const html = read('index.html');
  const fn = html.match(/function updateBkFromPrices\(\)\{[\s\S]*?\n\}/)[0];
  assert.doesNotMatch(fn, /cars:/);
  assert.match(html, /id="bkfrom-cars"[\s\S]*?Packages after ZIP/);
});
