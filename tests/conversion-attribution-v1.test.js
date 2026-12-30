'use strict';

/**
 * Conversion Attribution V1 — capture, consent withdrawal, commercial events,
 * financial reconciliation, Data Manager export, admin report and function.
 * Pure modules plus the admin function with injected deps; no network, Blobs
 * or Postgres access.
 */
const { describe, it, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

const attr = require('../netlify/lib/ad-attribution');
const ce = require('../netlify/lib/commercial-events');
const gx = require('../netlify/lib/google-ads-export');
const rep = require('../netlify/lib/ad-attribution-report');
const admin = require('../netlify/functions/admin-ads-attribution');
const Review = require('../assets/booking-review-runtime.js');

const NOW = new Date('2026-12-03T15:00:00.000Z');
const GCLID = 'Cj0KCQiA_test-GCLID_0123456789';
const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');
const types = (t) => t.events.map((e) => e.type);

function rawAttribution(overrides = {}) {
  return {
    utm_source: 'google', utm_medium: 'cpc', utm_campaign: 'cd1-p1-hudson',
    utm_content: 'e', utm_term: 'car detailing jersey city',
    landing_page: '/hudson-county-hub', referrer_domain: 'www.google.com',
    first_seen_at: '2026-11-20T10:00:00.000Z', last_seen_at: '2026-11-20T10:05:00.000Z',
    gclid: GCLID, gbraid: null, wbraid: null,
    first_touch: { utm_source: 'bing', utm_medium: 'cpc', utm_campaign: 'other-camp', landing_page: '/hudson-county-hub', first_seen_at: '2026-11-01T10:00:00.000Z' },
    last_touch: { utm_source: 'google', utm_medium: 'cpc', utm_campaign: 'cd1-p1-hudson', landing_page: '/hudson-county-hub', gclid: GCLID, seen_at: '2026-11-20T10:00:00.000Z' },
    consent: { analytics: true, marketing: true, version: '2026-12-privacy-v3' },
    ...overrides,
  };
}

function stored(overrides = {}) {
  return attr.sanitizeBookingAttribution(rawAttribution(overrides), { now: NOW });
}

function booking(overrides = {}) {
  return {
    id: 'bk_test_001',
    isDraft: false,
    bookingVersion: 3,
    finalizedAt: '2026-11-20T10:30:00.000Z',
    approvedFinalAmount: 250,
    email: 'Jane.Doe@gmail.com',
    phone: '(551) 389-0000',
    adAttribution: stored(),
    eventLog: [],
    ...overrides,
  };
}

const settle = (id, cents, at, extra = {}) => ({ entryId: id, kind: 'settlement', amountCents: cents, occurredAt: at, ...extra });

// Confirmed, completed and fully paid well before NOW (past the 48h hold).
const DONE = {
  confirmationAnalytics: { storedApprovedDollars: 250 },
  eventLog: [
    { action: 'booking_confirmed', at: '2026-11-21T09:00:00.000Z' },
    { action: 'complete_service', at: '2026-11-24T16:00:00.000Z' },
  ],
  ledger: { approvedCents: 25000, entries: [settle('s1', 25000, '2026-11-24T16:05:00.000Z')] },
};

// ── Capture ────────────────────────────────────────────────────────────────

describe('capture: server sanitizer and consent at capture', () => {
  it('stores sanitized UTMs, landing page, timestamps, consent and click IDs', () => {
    const r = stored();
    assert.equal(r.schemaVersion, 1);
    assert.equal(r.gclid, GCLID);
    assert.equal(r.utm_campaign, 'cd1-p1-hudson');
    assert.equal(r.landingPage, '/hudson-county-hub');
    assert.equal(r.capturedAt, NOW.toISOString());
    assert.equal(r.clickSeenAt, '2026-11-20T10:00:00.000Z');
    assert.equal(r.consent.adUserData, 'granted');
    assert.equal(r.consent.withdrawnAt, null);
    assert.equal(r.attributionClass, 'click_id');
  });

  it('drops every click ID without Marketing, and stores nothing without any consent', () => {
    const r = stored({ consent: { analytics: true, marketing: false, version: '2026-12-privacy-v3' } });
    assert.equal(r.gclid, null);
    assert.equal(r.lastTouch.gclid, null);
    assert.equal(r.consent.adUserData, 'denied');
    assert.equal(r.attributionClass, 'utm');
    for (const consent of [undefined, { marketing: 'true' }, { analytics: true }, { analytics: false, marketing: false, version: '2026-12-privacy-v3' }]) {
      assert.equal(stored({ consent }), null, JSON.stringify(consent));
    }
  });

  it('rejects malformed values field by field', () => {
    const r = stored({
      gclid: 'abc def<script>',
      utm_source: 'x'.repeat(500),
      landing_page: '/hudson-county-hub?email=a@b.com#x',
      referrer_domain: 'bad host!',
      first_seen_at: '2099-01-01T00:00:00Z',
      last_seen_at: 'not a date',
      last_touch: { gclid: 'short', seen_at: '2026-11-20T10:00:00Z' },
      first_touch: 'nope',
    });
    assert.equal(r.gclid, null);
    assert.equal(r.utm_source, 'other', 'free text never stored');
    assert.equal(r.landingPage, '/hudson-county-hub', 'path only, no query string');
    assert.equal(r.referrerDomain, null);
    assert.equal(r.firstSeenAt, null);
    assert.equal(r.lastSeenAt, null);
    assert.equal(r.lastTouch.gclid, null);
    assert.equal(r.firstTouch, null);
  });

  it('stores only allowlisted UTM, landing and referrer values, never free text from a link', () => {
    const consent = { analytics: true, marketing: true, version: '2026-12-privacy-v3' };
    const hostile = {
      utm_source: 'Google', utm_medium: 'CPC', utm_campaign: 'jane.doe@gmail.com',
      utm_content: GCLID, utm_term: '(551) 389-0000 jane doe',
      landing_page: '/hudson-county-hub/5513890000', referrer_domain: 'jane-doe.mail.example',
      last_touch: {
        utm_source: 'google', utm_medium: 'cpc', utm_campaign: '5513890000', utm_content: 'e', utm_term: 'mobile detailing',
        landing_page: '/book/jane-doe', referrer_domain: 'www.google.co.uk', seen_at: '2026-11-20T10:00:00Z', gclid: GCLID,
      },
      consent,
    };
    for (const env of [{ CD1_AD_ATTRIBUTION_CAPTURE: 'on' }, { CD1_AD_ATTRIBUTION_CAPTURE: 'on', CD1_AD_ATTRIBUTION_CLICK_IDS: 'on' }]) {
      const r = attr.takeBookingAttribution({ adAttribution: JSON.parse(JSON.stringify(hostile)) }, { env, now: NOW });
      const body = JSON.stringify([r.utm_source, r.utm_medium, r.utm_campaign, r.utm_content, r.utm_term, r.landingPage, r.referrerDomain,
        ...['utm_source', 'utm_medium', 'utm_campaign', 'utm_content', 'utm_term', 'landing_page', 'referrer_domain'].map((k) => r.lastTouch[k])]);
      assert.doesNotMatch(body, /jane|gmail|551|389|Cj0K|mobile detailing|example/i, 'no personal data or click ID outside the click-ID fields');
      assert.deepEqual([r.utm_source, r.utm_medium, r.utm_campaign, r.utm_content, r.utm_term], ['google', 'cpc', 'other', 'other', null]);
      assert.equal(r.landingPage, 'other');
      assert.equal(r.referrerDomain, 'other');
      assert.deepEqual([r.lastTouch.utm_campaign, r.lastTouch.utm_content, r.lastTouch.utm_term, r.lastTouch.landing_page, r.lastTouch.referrer_domain],
        ['other', 'e', null, 'other', 'other']);
    }
    // The real campaign suffixes and landing pages pass through unchanged.
    const real = attr.sanitizeBookingAttribution({
      consent, last_touch: { utm_source: 'google', utm_medium: 'cpc', utm_campaign: 'cd1-p2-bergen', utm_content: 'p', utm_term: 'car detailing',
        landing_page: '/bergen-county-hub', referrer_domain: 'www.google.com', seen_at: '2026-11-20T10:00:00Z' },
    }, { now: NOW, storeClickIds: false });
    assert.deepEqual([real.lastTouch.utm_campaign, real.lastTouch.utm_content, real.lastTouch.utm_term, real.lastTouch.landing_page, real.lastTouch.referrer_domain],
      ['cd1-p2-bergen', 'p', null, '/bergen-county-hub', 'google.com']);
    assert.equal(rep.reportClass(real), 'utm_paid_google');
  });

  it('the landing-page allowlist covers every sitemap page', () => {
    const locs = [...read('sitemap.xml').matchAll(/<loc>https?:\/\/[^/<]+(\/[^<]*)<\/loc>/g)].map((m) => m[1].replace(/\/$/, '') || '/');
    assert.ok(locs.length > 30);
    locs.forEach((p) => assert.ok(attr.LANDING_PATHS.has(p), p));
    assert.equal(attr.sanitizeBookingAttribution({ consent: { analytics: true, version: '2026-12-privacy-v3' }, landing_page: '/index.html' }, { now: NOW }).landingPage, '/');
  });

  it('returns null for unusable input and never throws', () => {
    assert.equal(attr.sanitizeBookingAttribution(null), null);
    assert.equal(attr.sanitizeBookingAttribution('gclid=x'), null);
    assert.equal(attr.sanitizeBookingAttribution([1, 2]), null);
    assert.equal(attr.sanitizeBookingAttribution({ junk: true }, { now: NOW }), null);
    assert.equal(attr.sanitizeBookingAttribution({ utm_source: 'x'.repeat(5000) }, { now: NOW }), null);
    const cyclic = { utm_source: 'google' };
    cyclic.self = cyclic;
    assert.equal(attr.sanitizeBookingAttribution(cyclic, { now: NOW }), null);
    const hostile = {};
    Object.defineProperty(hostile, 'utm_source', { enumerable: true, get() { throw new Error('boom'); } });
    assert.equal(attr.sanitizeBookingAttribution(hostile, { now: NOW }), null);
  });

  it('is OFF by default: the field is removed and nothing is stored', () => {
    const body = { name: 'x', adAttribution: rawAttribution() };
    assert.equal(attr.takeBookingAttribution(body, { env: {}, now: NOW }), null);
    assert.equal('adAttribution' in body, false);
  });

  it('stores only when CD1_AD_ATTRIBUTION_CAPTURE=on and never throws', () => {
    const body = { adAttribution: rawAttribution() };
    const env = { CD1_AD_ATTRIBUTION_CAPTURE: 'on', CD1_AD_ATTRIBUTION_CLICK_IDS: 'on' };
    assert.equal(attr.takeBookingAttribution(body, { env, now: NOW }).gclid, GCLID);
    const hostile = {};
    Object.defineProperty(hostile, 'adAttribution', { get() { throw new Error('boom'); }, configurable: false });
    assert.equal(attr.takeBookingAttribution(hostile, { env: { CD1_AD_ATTRIBUTION_CAPTURE: 'on' } }), null);
    assert.equal(attr.takeBookingAttribution(null, { env: { CD1_AD_ATTRIBUTION_CAPTURE: 'on' } }), null);
  });

  it('internal capture (CAPTURE=on alone) keeps campaign tags but never stores click IDs', () => {
    const r = attr.takeBookingAttribution({ adAttribution: rawAttribution() }, { env: { CD1_AD_ATTRIBUTION_CAPTURE: 'on' }, now: NOW });
    assert.ok(r, 'campaign attribution is stored');
    assert.equal(r.clickIdStorage, 'off');
    assert.equal(r.lastTouch.utm_campaign, 'cd1-p1-hudson');
    assert.equal(r.lastTouch.utm_source, 'google');
    assert.equal(r.lastTouch.utm_medium, 'cpc');
    assert.equal(attr.anyStoredClickId(r), false, 'no gclid/gbraid/wbraid anywhere');
    assert.equal(r.clickSeenAt, null);
    assert.equal(r.attributionClass, 'utm');
    assert.equal(r.consent.marketing, true, 'the consent itself is still recorded');
    // The second gate alone does nothing.
    assert.equal(attr.takeBookingAttribution({ adAttribution: rawAttribution() }, { env: { CD1_AD_ATTRIBUTION_CLICK_IDS: 'on' }, now: NOW }), null);
    // GPC still blocks click IDs even with both gates on.
    const gpc = rawAttribution();
    gpc.consent = { ...gpc.consent, gpc: true };
    const g = attr.takeBookingAttribution({ adAttribution: gpc }, { env: { CD1_AD_ATTRIBUTION_CAPTURE: 'on', CD1_AD_ATTRIBUTION_CLICK_IDS: 'on' }, now: NOW });
    assert.equal(attr.anyStoredClickId(g), false);
  });

  it('an internally captured Hudson booking still counts in its campaign without a click ID', () => {
    const rec = attr.takeBookingAttribution({ adAttribution: rawAttribution() }, { env: { CD1_AD_ATTRIBUTION_CAPTURE: 'on' }, now: NOW });
    const r = rep.buildAttributionReport({
      bookings: [booking({ id: 'bk_internal', adAttribution: rec })],
      campaign: 'cd1-p1-hudson', spendCents: 10000,
    });
    assert.equal(r.rows[0].attributionClass, 'utm_paid_google');
    assert.equal(r.rows[0].inCampaign, true);
    assert.equal(r.rows[0].hasClickId, false);
    assert.equal(r.campaignScope.requested, 1);
  });

  it('submit-booking takes attribution before the client strip and persists only the sanitized value', () => {
    const src = read('netlify/functions/submit-booking.js');
    const take = src.indexOf('const adAttribution = takeBookingAttribution(b, { headers: event.headers });');
    const strip = src.indexOf('for (const f of CLIENT_BLOCKED_FIELDS) delete b[f];');
    assert.ok(take > 0 && strip > take);
    assert.match(src, /\.\.\.\(adAttribution \? \{ adAttribution \} : \{\}\),/);
    assert.equal((src.match(/adAttribution/g) || []).length, 3);
  });
});

// ── Browser and withdrawal ─────────────────────────────────────────────────

function browser(consent, storedAttr) {
  const local = Object.create(null);
  if (storedAttr) local.cd1_rev_attr = JSON.stringify(storedAttr);
  const listeners = {};
  const state = { consent };
  const ctx = {
    console: { log() {}, warn() {}, info() {}, error() {} },
    Date, Math, JSON, Number, Object, Array, String, Boolean, Error, URLSearchParams, URL,
    setTimeout() { return 0; }, clearTimeout() {},
    fetch: () => Promise.resolve({ ok: true, status: 200, headers: { get() { return null; } }, json: async () => ({}) }),
    document: {
      readyState: 'complete', referrer: '', head: { appendChild() {} }, getElementById() { return null; },
      createElement() { return { setAttribute() {} }; },
      addEventListener(type, fn) { (listeners[type] = listeners[type] || []).push(fn); },
    },
    location: { pathname: '/', search: '', href: 'https://cardetail1.com/', hostname: 'cardetail1.com' },
    sessionStorage: { getItem() { return null; }, setItem() {}, removeItem() {} },
    localStorage: {
      getItem(k) { return Object.prototype.hasOwnProperty.call(local, k) ? local[k] : null; },
      setItem(k, v) { local[k] = String(v); },
      removeItem(k) { delete local[k]; },
    },
    dataLayer: [],
    Cardetail1Consent: { getConsent() { return state.consent; }, onChange() {} },
    innerWidth: 1024,
  };
  ctx.window = ctx;
  ctx.globalThis = ctx;
  vm.createContext(ctx);
  vm.runInContext(read('assets/revenue-events.js'), ctx);
  return { ctx, local, state, fire(type, detail) { (listeners[type] || []).forEach((fn) => fn({ detail })); } };
}

describe('consent at submit and withdrawal in the browser', () => {
  it('re-checks Marketing consent at submit time', () => {
    const b = browser({ analytics: true, marketing: false }, rawAttribution());
    const snap = b.ctx.Cardetail1Revenue.getBookingAttribution();
    assert.equal(snap.gclid, null);
    assert.equal(snap.last_touch.gclid, null);
    assert.equal(snap.utm_campaign, 'cd1-p1-hudson');
  });

  it('erases stored click IDs as soon as Marketing consent is withdrawn', () => {
    const b = browser({ analytics: true, marketing: true }, rawAttribution());
    assert.match(b.local.cd1_rev_attr, /Cj0KCQiA_test/);
    b.state.consent = { analytics: true, marketing: false };
    b.fire('cd1:consent-changed', { analytics: true, marketing: false });
    assert.doesNotMatch(b.local.cd1_rev_attr, /Cj0KCQiA_test/);
  });

  afterEach(() => { delete globalThis.Cardetail1Revenue; });

  it('adds attribution to the request copy only and never throws', () => {
    const body = { id: 'x' };
    globalThis.Cardetail1Revenue = { getBookingAttribution: () => ({ utm_source: 'google' }) };
    assert.deepEqual(Review.withAdAttribution(body).adAttribution, { utm_source: 'google' });
    assert.equal('adAttribution' in body, false);
    globalThis.Cardetail1Revenue = { getBookingAttribution: () => { throw new Error('boom'); } };
    assert.equal(Review.withAdAttribution(body), body);
    delete globalThis.Cardetail1Revenue;
    assert.equal(Review.withAdAttribution(body), body);
  });

  it('server-side withdrawal erases click IDs and blocks export', () => {
    const r = attr.recordConsentWithdrawal(stored(), { now: NOW });
    assert.equal(r.gclid, null);
    assert.equal(r.lastTouch.gclid, null);
    assert.equal(r.consent.withdrawnAt, NOW.toISOString());
    assert.equal(attr.exportableClickId(r), null);
    const flagged = stored();
    flagged.consent.withdrawnAt = NOW.toISOString();
    assert.equal(attr.exportableClickId(flagged), null, 'withdrawal flag alone blocks export');
  });
});

// ── Financial integrity ────────────────────────────────────────────────────

describe('financial reconciliation (blob ledger vs Postgres)', () => {
  it('counts one Stripe payment once when mirrored as pi_x (blob) and settlement_pi_x (Postgres)', () => {
    const t = ce.deriveCommercialEvents(booking({
      ledger: { approvedCents: 25000, entries: [settle('le_legacy_pi_1', 25000, '2026-11-25T08:00:00.000Z', { providerEventId: 'pi_1', providerObjectId: 'pi_1' })] },
    }), {
      ledgerEntries: [
        { id: 'db1', kind: 'settlement', amountCents: 25000, providerEventId: 'settlement_pi_1', providerObjectId: 'pi_1', occurredAt: new Date('2026-11-25T08:00:03Z'), actor: 'stripe_webhook' },
        { id: 'db1', kind: 'settlement', amountCents: 25000, providerEventId: 'settlement_pi_1', providerObjectId: 'pi_1', occurredAt: new Date('2026-11-25T08:00:03Z'), actor: 'stripe_webhook' },
      ],
    });
    assert.equal(t.money.grossSettledCents, 25000);
    assert.equal(types(t).filter((x) => x === 'service_paid').length, 1);
  });

  it('never adds Postgres cash on top of the blob cash entry (no shared stable id)', () => {
    const t = ce.deriveCommercialEvents(booking({
      ledger: { approvedCents: 25000, entries: [settle('le_admin_mark_cash_received_1', 25000, '2026-11-25T08:00:00.000Z', { method: 'cash' })] },
    }), {
      ledgerEntries: [{ id: 'db2', kind: 'settlement', amountCents: 25000, providerObjectId: 'cash', providerEventId: 'cash:bk_test_001:v3', occurredAt: new Date('2026-11-25T08:00:01Z'), actor: 'admin_mark_cash_received' }],
    });
    assert.equal(t.money.grossSettledCents, 25000);
    assert.ok(!t.warnings.includes('cash_card_count_mismatch'));
  });

  it('adds a Postgres Stripe payment the blob does not have, with a warning', () => {
    const t = ce.deriveCommercialEvents(booking({
      ledger: { approvedCents: 25000, entries: [settle('cash1', 10000, '2026-11-24T08:00:00.000Z')] },
    }), {
      ledgerEntries: [{ id: 'db3', kind: 'settlement', amountCents: 15000, providerEventId: 'settlement_pi_9', providerObjectId: 'pi_9', occurredAt: new Date('2026-11-25T08:00:00Z') }],
    });
    assert.equal(t.money.grossSettledCents, 25000);
    assert.ok(t.warnings.includes('postgres_settlement_missing_from_blob'));
    assert.deepEqual(types(t), ['booking_requested', 'payment_partial', 'service_paid']);
  });

  it('counts two distinct payments with the same amount and timestamp (no timestamp dedupe)', () => {
    const at = '2026-11-25T08:00:00.000Z';
    const t = ce.deriveCommercialEvents(booking({
      ledger: { approvedCents: 20000, entries: [settle('a', 10000, at), settle('b', 10000, at)] },
    }));
    assert.equal(t.money.grossSettledCents, 20000);
    assert.deepEqual(types(t), ['booking_requested', 'payment_partial', 'service_paid']);
  });

  it('de-duplicates a repeated blob entry by its stable entry id', () => {
    const t = ce.deriveCommercialEvents(booking({
      ledger: { approvedCents: 25000, entries: [settle('same', 10000, '2026-11-24T08:00:00Z'), settle('same', 10000, '2026-11-24T08:00:00Z')] },
    }));
    assert.equal(t.money.grossSettledCents, 10000);
    assert.equal(ce.firstEvent(t, 'service_paid'), null, 'a duplicate row must not complete payment early');
  });

  it('treats the Postgres blob-import seed as undated and never as a second payment', () => {
    const t = ce.deriveCommercialEvents(booking({ ledger: { approvedCents: 25000, entries: [] } }), {
      ledgerEntries: [{ id: 'seed', kind: 'settlement', amountCents: 25000, providerEventId: 'blob_seed_bk_test_001_25000', occurredAt: new Date(NOW), actor: 'blob_import_seed' }],
    });
    assert.equal(t.money.grossSettledCents, 25000);
    assert.equal(ce.firstEvent(t, 'service_paid'), null);
    assert.ok(t.warnings.includes('settlement_from_import_seed_undated'));
  });

  it('uses Postgres refunds and ignores the legacy eventLog refund for the same money', () => {
    const t = ce.deriveCommercialEvents(booking({
      eventLog: [{ action: 'refund_recorded', amount: 50, at: '2026-11-26T08:00:05Z' }],
      ledger: { approvedCents: 25000, entries: [settle('s', 25000, '2026-11-25T08:00:00Z')] },
    }), {
      ledgerEntries: [
        { id: 'r1', kind: 'refund', amountCents: 5000, providerEventId: 'refund_re_1', providerObjectId: 're_1', occurredAt: new Date('2026-11-26T08:00:00Z') },
        { id: 'r1b', kind: 'refund', amountCents: 5000, providerEventId: 'refund_re_1', providerObjectId: 're_1', occurredAt: new Date('2026-11-26T08:00:00Z') },
      ],
    });
    assert.equal(t.money.refundedCents, 5000);
    assert.equal(t.money.netRevenueCents, 20000);
    assert.ok(t.warnings.includes('event_log_refund_ignored_ledger_authoritative'));
  });

  it('records partial and full refunds with historical times', () => {
    const t = ce.deriveCommercialEvents(booking({
      ledger: { approvedCents: 25000, entries: [settle('s', 25000, '2026-11-25T08:00:00Z')] },
    }), {
      ledgerEntries: [
        { id: 'r1', kind: 'refund', amountCents: 5000, providerObjectId: 're_1', occurredAt: new Date('2026-11-26T08:00:00Z') },
        { id: 'r2', kind: 'refund', amountCents: 20000, providerObjectId: 're_2', occurredAt: new Date('2026-11-27T08:00:00Z') },
      ],
    });
    const refunds = t.events.filter((e) => e.type.startsWith('refund'));
    assert.deepEqual(refunds.map((e) => [e.type, e.at, e.netAfterCents]), [
      ['refund_partial', '2026-11-26T08:00:00.000Z', 20000],
      ['refund_full', '2026-11-27T08:00:00.000Z', 0],
    ]);
  });

  it('dates transitions only from stamps, never from current status', () => {
    const t = ce.deriveCommercialEvents(booking({ jobStatus: 'cancelled', status: 'Cancelled', appointmentStatus: 'confirmed' }));
    assert.deepEqual(types(t), ['booking_requested']);
    assert.ok(t.warnings.includes('confirmed_without_timestamp'));
    assert.ok(t.warnings.includes('cancelled_without_timestamp'));
  });

  it('a cancellation stands only if not re-confirmed afterwards and still cancelled', () => {
    const base = { eventLog: [{ action: 'booking_confirmed', at: '2026-11-21T09:00:00Z' }, { action: 'booking_cancelled', at: '2026-11-22T09:00:00Z' }] };
    assert.equal(ce.deriveCommercialEvents(booking({ ...base, jobStatus: 'cancelled' })).cancellationStanding, true);
    assert.equal(ce.deriveCommercialEvents(booking({ ...base, jobStatus: 'scheduled' })).cancellationStanding, false);
    const reconfirmed = { eventLog: [...base.eventLog, { action: 'booking_confirmed', at: '2026-11-23T09:00:00Z' }], jobStatus: 'cancelled' };
    assert.equal(ce.deriveCommercialEvents(booking(reconfirmed)).cancellationStanding, false);
  });
});

// ── Export ─────────────────────────────────────────────────────────────────

function item(overrides = {}, opts = {}) {
  const b = booking(overrides);
  return { bookingId: b.id, attribution: b.adAttribution, timeline: ce.deriveCommercialEvents(b, opts) };
}
const WINDOW = { since: '2026-11-01T00:00:00Z', until: '2026-12-03T00:00:00Z' };

describe('normalization and hashing', () => {
  it('normalizes phones to E.164 before hashing and Gmail addresses per Google', () => {
    assert.equal(gx.normalizePhoneE164('(551) 389-3986'), '+15513893986');
    assert.equal(gx.normalizePhoneE164('1-551-389-3986'), '+15513893986');
    assert.equal(gx.normalizePhoneE164('+44 20 7946 0958'), '+442079460958');
    assert.equal(gx.normalizePhoneE164('389-3986'), null);
    assert.equal(gx.hashPhone('551.389.3986'), sha('+15513893986'));
    const rec = gx.buildConversionRecord({ phone: '(551) 389-3986', email: ' J.Doe@Gmail.com ' });
    assert.equal(rec.hashedPhone, null, 'phone numbers are never exported for advertising');
    assert.equal(rec.hashedEmail, sha('jdoe@gmail.com'));
  });

  it('keeps the legacy upload adapter disabled', async () => {
    delete process.env.GOOGLE_ADS_EXPORT_ENABLED;
    assert.equal(gx.googleAdsExportEnabled(), false);
    assert.deepEqual(await gx.queueConversionExport({ gclid: GCLID }), { ok: false, error: 'google_ads_export_disabled' });
  });

  it('distinguishes the 90-day click import from the 63-day enhanced-leads window', () => {
    assert.equal(gx.CLICK_IMPORT_WINDOW_DAYS, 90);
    assert.equal(gx.ENHANCED_LEADS_WINDOW_DAYS, 63);
    assert.equal(gx.DEFAULT_EXPORT_CONFIG.clickWindowDays, 90);
  });
});

describe('Data Manager export safety', () => {
  it('emits the verified columns, stable order IDs, fixed values and no PII', () => {
    const out = gx.buildDataManagerExport([item(DONE)], { now: NOW, ...WINDOW });
    const lines = out.conversions.csv.trim().split('\r\n');
    assert.equal(lines[0], 'GCLID,GBRAID,WBRAID,Conversion action,Conversion date and time,Conversion value,Order ID,Event source');
    assert.equal(lines[1], `${GCLID},,,Booking confirmed,2026-11-21T09:00:00Z,250.00,cd1-bk_test_001-confirmed,OTHER`);
    assert.equal(lines[2], `${GCLID},,,Service paid,2026-11-24T16:05:00Z,250.00,cd1-bk_test_001-paid,OTHER`);
    assert.doesNotMatch(JSON.stringify(out), /gmail|389-0000|Jane/i);
  });

  it('repeated and overlapping exports cannot add rows or value', () => {
    const a = gx.buildDataManagerExport([item(DONE), item(DONE)], { now: NOW, ...WINDOW });
    const b = gx.buildDataManagerExport([item(DONE)], { now: NOW, ...WINDOW });
    assert.equal(a.conversions.rowCount, 2);
    assert.ok(a.excluded.some((e) => e.reason === 'duplicate_booking'));
    assert.equal(a.conversions.csv, b.conversions.csv);
    const first = gx.buildDataManagerExport([item(DONE)], { now: NOW, since: '2026-11-01T00:00:00Z', until: '2026-11-22T00:00:00Z' });
    const second = gx.buildDataManagerExport([item(DONE)], { now: NOW, since: '2026-11-22T00:00:00Z', until: '2026-12-03T00:00:00Z' });
    assert.equal(first.conversions.rowCount + second.conversions.rowCount, 2, 'consecutive windows are disjoint');
  });

  it('holds "Service paid" until completion, the 48h hold, and no pending or full refund', () => {
    const noCompletion = { ...DONE, eventLog: [DONE.eventLog[0]] };
    const reason = (out) => out.excluded.filter((e) => e.stage === 'paid').map((e) => e.reason);
    assert.deepEqual(reason(gx.buildDataManagerExport([item(noCompletion)], { now: NOW, ...WINDOW })), ['paid_before_service_completed']);
    assert.deepEqual(reason(gx.buildDataManagerExport([item(DONE, { pendingRefund: true })], { now: NOW, ...WINDOW })), ['refund_pending']);
    const fresh = { ...DONE, ledger: { approvedCents: 25000, entries: [settle('s1', 25000, '2026-12-02T16:00:00.000Z')] } };
    assert.deepEqual(reason(gx.buildDataManagerExport([item(fresh)], { now: NOW, ...WINDOW })), ['paid_hold_period']);
    const refunded = gx.buildDataManagerExport([item(DONE, { ledgerEntries: [{ id: 'r', kind: 'refund', amountCents: 25000, providerObjectId: 're_1', occurredAt: new Date('2026-11-26T00:00:00Z') }] })], { now: NOW, ...WINDOW });
    assert.deepEqual(reason(refunded), ['fully_refunded']);
  });

  it('never exports a partial payment as paid', () => {
    const partial = { ...DONE, ledger: { approvedCents: 25000, entries: [settle('s1', 10000, '2026-11-24T16:05:00.000Z')] } };
    const out = gx.buildDataManagerExport([item(partial)], { now: NOW, ...WINDOW });
    assert.doesNotMatch(out.conversions.csv, /Service paid/);
  });

  it('excludes consent denial, withdrawal and missing attribution', () => {
    const denied = item({ ...DONE, id: 'bk_1', adAttribution: stored({ consent: { analytics: true, marketing: false, version: '2026-12-privacy-v3' } }) });
    const withdrawn = item({ ...DONE, id: 'bk_2', adAttribution: attr.recordConsentWithdrawal(stored(), { now: NOW }) });
    const none = item({ ...DONE, id: 'bk_3', adAttribution: null });
    const out = gx.buildDataManagerExport([denied, withdrawn, none], { now: NOW, ...WINDOW });
    assert.equal(out.conversions.rowCount, 0);
    assert.deepEqual(out.excluded.map((e) => e.reason).sort(), ['consent_denied', 'consent_withdrawn', 'no_attribution']);
  });

  it('respects the 90-day click window', () => {
    const late = { eventLog: [{ action: 'booking_confirmed', at: '2027-03-01T09:00:00.000Z' }] };
    const out = gx.buildDataManagerExport([item(late)], { now: new Date('2027-03-02T00:00:00Z') });
    assert.equal(out.conversions.rowCount, 0);
    assert.ok(out.excluded.some((e) => e.reason === 'outside_click_window'));
  });

  it('does not export a confirmation whose cancellation stands; the retraction is review-only', () => {
    const cancelled = {
      confirmationAnalytics: { storedApprovedDollars: 250 },
      jobStatus: 'cancelled',
      eventLog: [{ action: 'booking_confirmed', at: '2026-11-21T09:00:00.000Z' }, { action: 'booking_cancelled', at: '2026-11-23T09:00:00.000Z' }],
    };
    const out = gx.buildDataManagerExport([item(cancelled)], { now: NOW, ...WINDOW });
    assert.equal(out.conversions.rowCount, 0);
    assert.ok(out.excluded.some((e) => e.reason === 'cancelled_before_export'));
    assert.equal(out.adjustments.operationalUse, false);
    assert.equal(out.adjustments.csv, null, 'no downloadable adjustment file while unverified');
    assert.deepEqual(out.adjustments.preview.map((r) => [r['Order ID'], r['Adjustment Type']]), [['cd1-bk_test_001-confirmed', 'RETRACT']]);
  });

  it('previews RESTATE then a final RETRACT for refunds, honouring 24h and 54 days', () => {
    // Paid 11-24 16:05 → exportable from 11-26 16:05 (48h hold).
    const paidThenRefunded = item(DONE, { ledgerEntries: [
      { id: 'r1', kind: 'refund', amountCents: 5000, providerObjectId: 're_1', occurredAt: new Date('2026-11-27T08:00:00Z') },
      { id: 'r2', kind: 'refund', amountCents: 20000, providerObjectId: 're_2', occurredAt: new Date('2026-11-28T08:00:00Z') },
    ] });
    const out = gx.buildDataManagerExport([paidThenRefunded], { now: NOW, ...WINDOW });
    assert.deepEqual(out.adjustments.preview.map((r) => [r['Adjustment Type'], r['Adjusted Value'], r['Adjustment Time']]), [
      ['RESTATE', '200.00', '2026-11-27 08:00:00+0000'],
      ['RETRACT', '', '2026-11-28 08:00:00+0000'],
    ]);
    const old = { jobStatus: 'cancelled', eventLog: [{ action: 'booking_confirmed', at: '2026-11-21T09:00:00.000Z' }, { action: 'booking_cancelled', at: '2027-01-20T09:00:00.000Z' }] };
    const expired = gx.buildDataManagerExport([item(old)], { now: new Date('2027-01-21T00:00:00Z') });
    assert.ok(expired.excluded.some((e) => e.reason === 'adjustment_window_expired'));
  });

  it('identifies adjustment candidates only for conversions that could already have been exported', () => {
    // Refund inside the 48h hold: "Service paid" could never have been uploaded.
    const early = gx.buildDataManagerExport([item(DONE, { ledgerEntries: [
      { id: 'r1', kind: 'refund', amountCents: 25000, providerObjectId: 're_1', occurredAt: new Date('2026-11-25T08:00:00Z') },
    ] })], { now: NOW, ...WINDOW });
    assert.equal(early.adjustments.preview.length, 0);
    // Refund after eligibility: identifiable by its stable Order ID and times.
    const late = gx.buildDataManagerExport([item(DONE, { ledgerEntries: [
      { id: 'r1', kind: 'refund', amountCents: 25000, providerObjectId: 're_1', occurredAt: new Date('2026-11-29T08:00:00Z') },
    ] })], { now: NOW, ...WINDOW });
    assert.equal(late.adjustments.preview.length, 1);
    const c = late.adjustments.preview[0];
    assert.deepEqual(
      [c['Order ID'], c['Conversion Name'], c['Adjustment Type'], c.conversionTime, c.eligibleSince, c.bookingId],
      ['cd1-bk_test_001-paid', 'Service paid', 'RETRACT', '2026-11-24T16:05:00Z', '2026-11-26T16:05:00.000Z', 'bk_test_001'],
    );
    assert.equal(late.adjustments.csv, null);
    // Order IDs are a stable contract: a code change must not rename them.
    assert.equal(gx.orderIdFor('CD1-ABC-123', 'paid'), 'cd1-CD1-ABC-123-paid');
  });

  it('holds "Service paid" on any financial discrepancy but keeps the confirmation', () => {
    const mismatch = item({
      ...DONE,
      ledger: { approvedCents: 25000, entries: [settle('c1', 25000, '2026-11-24T16:05:00.000Z')] },
    }, { ledgerEntries: [
      { id: 'p1', kind: 'settlement', amountCents: 12500, providerObjectId: 'cash', providerEventId: 'x1', occurredAt: new Date('2026-11-24T16:05:00Z') },
      { id: 'p2', kind: 'settlement', amountCents: 12500, providerObjectId: 'cash', providerEventId: 'x2', occurredAt: new Date('2026-11-24T16:05:00Z') },
    ] });
    const out = gx.buildDataManagerExport([mismatch], { now: NOW, ...WINDOW });
    const paid = out.excluded.find((e) => e.stage === 'paid');
    assert.equal(paid.reason, 'financial_discrepancy');
    assert.deepEqual(paid.discrepancies, ['cash_card_count_mismatch']);
    assert.match(out.conversions.csv, /Booking confirmed/);
    assert.doesNotMatch(out.conversions.csv, /Service paid/);

    const unavailable = gx.buildDataManagerExport([item(DONE, { financialUnavailable: true })], { now: NOW, ...WINDOW });
    assert.equal(unavailable.excluded.find((e) => e.stage === 'paid').reason, 'financial_discrepancy');
    const undated = gx.buildDataManagerExport([item({ ...DONE, ledger: { approvedCents: 25000, entries: [settle('a', 25000, '2026-11-24T16:05:00Z'), settle('b', 100)] } })], { now: NOW, ...WINDOW });
    assert.equal(undated.excluded.find((e) => e.stage === 'paid').reason, 'financial_discrepancy');
  });

  it('exports only the click ID of the same touch that carries the campaign UTMs', () => {
    const OLD = 'Cj0OLDCLICK_from_earlier_visit_1';
    // Later email visit became the last touch: no click ID on it.
    const emailLast = stored({
      gclid: OLD,
      last_touch: { utm_source: 'newsletter', utm_medium: 'email', utm_campaign: 'dec', seen_at: '2026-11-20T10:00:00Z' },
    });
    assert.equal(attr.classifyAttribution(emailLast), 'utm');
    assert.equal(attr.exportableClickId(emailLast), null);
    assert.equal(rep.reportClass(emailLast), 'utm_other');
    const out = gx.buildDataManagerExport([item({ ...DONE, adAttribution: emailLast })], { now: NOW, ...WINDOW });
    assert.equal(out.conversions.rowCount, 0);
    // Top-level (merged) gclid differs from the last touch: the touch wins.
    const mixed = stored({ gclid: OLD });
    assert.equal(attr.exportableClickId(mixed).value, GCLID);
    const r = rep.buildAttributionReport({ bookings: [booking({ id: 'm', ...DONE, adAttribution: mixed })], from: '2026-11-01T00:00:00Z', to: '2026-12-01T00:00:00Z', campaign: 'cd1-p1-hudson', spendCents: 100 });
    assert.equal(r.campaignScope.requested, 1);
    // No last touch captured: top-level UTMs classify, but click IDs never export.
    const noTouch = stored({ last_touch: null, first_touch: null });
    assert.equal(attr.exportableClickId(noTouch), null);
    assert.equal(attr.classifyAttribution(noTouch), 'utm');
  });

  it('guards CSV cells against formula injection', () => {
    const csv = gx.toCsv(['a', 'b'], [{ a: '=HYPERLINK("x")', b: 'x,y' }]);
    assert.equal(csv.split('\r\n')[1], `"'=HYPERLINK(""x"")","x,y"`);
    assert.equal(gx.ADJUSTMENT_EXPORT_VERIFIED, false);
  });
});

// ── Report ─────────────────────────────────────────────────────────────────

describe('admin attribution report', () => {
  const RANGE = { from: '2026-11-01T00:00:00.000Z', to: '2026-12-01T00:00:00.000Z' };
  const bookings = [
    booking({ id: 'bk_click', ...DONE }),
    // Same person (phone matches bk_click), paid through a UTM-only visit.
    booking({
      id: 'bk_utm', email: 'different@example.com',
      adAttribution: stored({ consent: { analytics: true, marketing: false, version: '2026-12-privacy-v3' } }),
      eventLog: [{ action: 'booking_confirmed', at: '2026-11-22T09:00:00.000Z' }],
      ledger: { approvedCents: 20000, entries: [settle('t', 20000, '2026-11-26T08:00:00.000Z')] },
    }),
    booking({ id: 'bk_other_campaign', adAttribution: stored({ last_touch: { utm_source: 'google', utm_medium: 'cpc', utm_campaign: 'winter', gclid: GCLID, seen_at: '2026-11-20T10:00:00Z' } }), ...DONE }),
    booking({ id: 'bk_unattributed', adAttribution: null, email: 'other@example.com', phone: null }),
    booking({ id: 'bk_old', finalizedAt: '2026-10-01T00:00:00.000Z' }),
  ];

  it('separates click-ID, UTM-only and unattributed bookings', () => {
    const r = rep.buildAttributionReport({ bookings, ...RANGE });
    assert.equal(r.classes.click_id.requested, 2);
    assert.equal(r.classes.utm_paid_google.requested, 1);
    assert.equal(r.classes.unattributed.requested, 1);
    assert.equal(r.metrics.confirmedBookingCpaCents, null);
    assert.ok(r.notes.some((n) => n.startsWith('campaign_not_selected')));
  });

  it('computes CPA, distinct paying customers, net collected revenue and ROAS for one campaign only', () => {
    const r = rep.buildAttributionReport({ bookings, ...RANGE, campaign: 'cd1-p1-hudson', spendCents: 10000 });
    assert.equal(r.campaignScope.requested, 2, 'other campaigns are excluded');
    assert.equal(r.campaignScope.confirmed, 2);
    assert.equal(r.campaignScope.paidBookings, 2);
    assert.equal(r.campaignScope.paidCustomers, 1, 'same phone = same customer');
    assert.equal(r.metrics.confirmedBookingCpaCents, 5000);
    assert.equal(r.metrics.costPerPayingCustomerCents, 10000);
    assert.equal(r.metrics.attributedNetCollectedCents, 45000);
    assert.equal(r.metrics.roas, 4.5);
  });

  it('uses the last tagged touch for the campaign, never the first touch', () => {
    const r = rep.buildAttributionReport({ bookings: [booking({ id: 'x', ...DONE })], ...RANGE, campaign: 'other-camp', spendCents: 100 });
    assert.equal(r.campaignScope.requested, 0);
  });

  it('nets refunds out of collected revenue', () => {
    const r = rep.buildAttributionReport({
      bookings: [booking({ id: 'bk_click', ...DONE })],
      financial: { bk_click: { ledgerEntries: [{ id: 'r', kind: 'refund', amountCents: 5000, providerObjectId: 're_1', occurredAt: new Date('2026-11-26T00:00:00Z') }] } },
      ...RANGE, campaign: 'cd1-p1-hudson', spendCents: 10000,
    });
    assert.equal(r.metrics.attributedNetCollectedCents, 20000);
    assert.equal(r.metrics.roas, 2);
  });

  it('returns no personal data, hashes or click IDs', () => {
    const body = JSON.stringify(rep.buildAttributionReport({ bookings, ...RANGE, campaign: 'cd1-p1-hudson', spendCents: 1 }));
    assert.doesNotMatch(body, /gmail|example\.com|389-0000|Cj0KCQ|[0-9a-f]{64}/i);
  });
});

// ── Admin function ─────────────────────────────────────────────────────────

describe('admin-ads-attribution function', () => {
  const prev = process.env.CD1_AD_ATTRIBUTION_REPORT;
  const prevExport = process.env.CD1_AD_ATTRIBUTION_EXPORT;
  afterEach(() => {
    admin.__test.setTestDeps(null);
    if (prev === undefined) delete process.env.CD1_AD_ATTRIBUTION_REPORT;
    else process.env.CD1_AD_ATTRIBUTION_REPORT = prev;
    if (prevExport === undefined) delete process.env.CD1_AD_ATTRIBUTION_EXPORT;
    else process.env.CD1_AD_ATTRIBUTION_EXPORT = prevExport;
  });
  const store = { rec: null, commits: [] };
  const deps = (ok = true) => ({
    verifyAdmin: async () => ({ ok }),
    listBookings: async () => [booking(DONE)],
    loadFinancial: async () => ({ byBooking: {}, source: 'test', warning: null }),
    // Like booking-repository: `booking` is a normalized view, `raw` the stored record.
    getBookingRecord: async () => (store.rec
      ? { exists: true, booking: { ...store.rec, vehicles: [{ normalized: true }], _view: 'normalized' }, raw: JSON.parse(JSON.stringify(store.rec)) }
      : { exists: false }),
    commitBooking: async (args) => {
      store.commits.push(args);
      if (store.beforeCommit) { store.beforeCommit(); store.beforeCommit = null; }
      if (args.expectedBookingVersion !== store.rec.bookingVersion) return { ok: false, error: 'version_conflict', statusCode: 409 };
      store.rec = { ...args.nextAggregate, bookingVersion: store.rec.bookingVersion + 1 };
      return { ok: true, bookingVersion: store.rec.bookingVersion };
    },
    now: NOW,
  });
  const get = (q) => admin.handler({ httpMethod: 'GET', headers: {}, queryStringParameters: q });
  const post = (body) => admin.handler({ httpMethod: 'POST', headers: {}, body: JSON.stringify(body) });

  it('GET is disabled by default and requires an admin session', async () => {
    delete process.env.CD1_AD_ATTRIBUTION_REPORT;
    admin.__test.setTestDeps(deps());
    assert.equal((await get({})).statusCode, 404);
    process.env.CD1_AD_ATTRIBUTION_REPORT = 'on';
    admin.__test.setTestDeps(deps(false));
    assert.equal((await get({})).statusCode, 401);
    assert.equal((await post({ action: 'withdraw_consent' })).statusCode, 401);
  });

  it('serves no-store responses and validates spend, campaign, dates and windows', async () => {
    process.env.CD1_AD_ATTRIBUTION_REPORT = 'on';
    admin.__test.setTestDeps(deps());
    assert.equal((await get({ spend: '12,5', campaign: 'c' })).statusCode, 400);
    assert.equal(JSON.parse((await get({ spend: '100' })).body).error, 'campaign_required_with_spend');
    assert.equal((await get({ from: '2026/11/01' })).statusCode, 400);
    assert.equal((await get({ from: '2026-02-30' })).statusCode, 400);
    assert.equal((await get({ tz: 'Mars/Base' })).statusCode, 400);
    process.env.CD1_AD_ATTRIBUTION_EXPORT = 'on';
    assert.equal(JSON.parse((await get({ view: 'export' })).body).error, 'since_and_until_required');
    const res = await get({ from: '2026-11-01', to: '2026-11-30', campaign: 'cd1-p1-hudson', spend: '100' });
    assert.equal(res.statusCode, 200);
    assert.equal(res.headers['Cache-Control'], 'no-store');
    assert.equal(res.headers.Pragma, 'no-cache');
    const r = JSON.parse(res.body);
    assert.equal(r.timeZone, 'America/Los_Angeles');
    assert.equal(r.campaignScope.confirmed, 1);
    assert.equal(r.metrics.confirmedBookingCpaCents, 10000);
    const exp = JSON.parse((await get({ view: 'export', since: '2026-11-01', until: '2026-12-02' })).body);
    assert.equal(exp.conversions.rowCount, 2);
    assert.equal(exp.adjustments.csv, null);
  });

  it('the Google export has its own gate: the internal report alone never serves it', async () => {
    process.env.CD1_AD_ATTRIBUTION_REPORT = 'on';
    delete process.env.CD1_AD_ATTRIBUTION_EXPORT;
    let listed = 0;
    admin.__test.setTestDeps({ ...deps(), listBookings: async () => { listed += 1; return [booking(DONE)]; } });
    const exp = await get({ view: 'export', since: '2026-11-01', until: '2026-12-02' });
    assert.equal(exp.statusCode, 404);
    assert.equal(JSON.parse(exp.body).error, 'ad_attribution_export_disabled');
    assert.equal(listed, 0, 'no booking was read for a disabled export');
    // The internal report still works with only REPORT on.
    const rep200 = await get({ from: '2026-11-01', to: '2026-11-30' });
    assert.equal(rep200.statusCode, 200);
    // The export gate alone (report off) serves nothing either.
    delete process.env.CD1_AD_ATTRIBUTION_REPORT;
    process.env.CD1_AD_ATTRIBUTION_EXPORT = 'on';
    assert.equal((await get({ view: 'export', since: '2026-11-01', until: '2026-12-02' })).statusCode, 404);
  });

  it('report totals count every booking and present campaign metrics as estimates', async () => {
    const consented = booking({ id: 'bk_consented', ...DONE });
    const declined = booking({ id: 'bk_declined', ...DONE, adAttribution: undefined, email: 'other@example.com', phone: '(201) 555-0100' });
    const r = rep.buildAttributionReport({ bookings: [consented, declined], campaign: 'cd1-p1-hudson', spendCents: 10000 });
    assert.equal(r.totals.requested, 2, 'the declined booking is still a request');
    assert.equal(r.totals.confirmed, 2);
    assert.equal(r.totals.paidBookings, 2);
    assert.equal(r.totals.netCollectedCents, r.classes.click_id.netCollectedCents + r.classes.unattributed.netCollectedCents);
    assert.equal(r.classes.unattributed.requested, 1);
    assert.equal(r.campaignScope.requested, 1, 'only the consented booking is in the campaign');
    assert.deepEqual(
      [r.coverage.cohortBookings, r.coverage.withAttribution, r.coverage.withoutAttribution, r.coverage.attributedShare],
      [2, 1, 1, 0.5],
    );
    assert.equal(r.coverage.campaignMetricsAre, 'estimates_last_tagged_touch_consented_only');
    assert.ok(r.notes.some((n) => /^consent_gap:.*not guaranteed/.test(n)));
    assert.ok(r.notes.some((n) => /^last_touch_estimate:.*estimates, not bounds/.test(n)));
    assert.ok(r.notes.some((n) => /^refund_timing:/.test(n)));
    assert.ok(!r.notes.some((n) => /upper bound|lower bound/.test(n)), 'no unconditional bound claims');
    assert.ok(r.notes.some((n) => /did not give Analytics or Marketing consent/.test(n)));
    const body = JSON.stringify(r);
    assert.doesNotMatch(body, /example\.com|555-0100|gmail/i, 'no contact data in the report');
  });

  it('separates new-customer CAC from cost per distinct paying customer', () => {
    const RANGE2 = { from: '2026-11-01T00:00:00.000Z', to: '2026-12-01T00:00:00.000Z' };
    const fresh = booking({ id: 'bk_new', ...DONE, email: 'new@example.com', phone: '(201) 555-0101' });
    const returning = booking({ id: 'bk_ret', ...DONE });
    // The returning customer booked before the period (same phone, other e-mail).
    const prior = [booking({ id: 'bk_prior', finalizedAt: '2026-08-02T10:00:00.000Z', email: 'old@example.com', adAttribution: null })];
    const r = rep.buildAttributionReport({ bookings: [fresh, returning], priorBookings: prior, ...RANGE2, campaign: 'cd1-p1-hudson', spendCents: 10000 });
    assert.equal(r.campaignScope.paidCustomers, 2);
    assert.equal(r.campaignScope.newPaidCustomers, 1);
    assert.equal(r.metrics.costPerPayingCustomerCents, 5000);
    assert.equal(r.metrics.newCustomerCacCents, 10000);
    // A second paid booking of a new customer inside the period keeps them new.
    const again = booking({ id: 'bk_new2', ...DONE, finalizedAt: '2026-11-25T10:00:00.000Z', email: 'new@example.com', phone: '(201) 555-0101' });
    assert.equal(rep.buildAttributionReport({ bookings: [fresh, again], priorBookings: [], ...RANGE2, campaign: 'cd1-p1-hudson', spendCents: 10000 }).campaignScope.newPaidCustomers, 1);
    // Without history the new-customer CAC is not guessed.
    const noHist = rep.buildAttributionReport({ bookings: [fresh], ...RANGE2, campaign: 'cd1-p1-hudson', spendCents: 10000 });
    assert.equal(noHist.metrics.newCustomerCacCents, null);
    assert.ok(noHist.notes.some((n) => /^new_customers_unknown:/.test(n)));
    assert.doesNotMatch(JSON.stringify(r), /example.com|555-01/);
  });

  it('counts refunds in progress separately and never subtracts them early', () => {
    const r = rep.buildAttributionReport({
      bookings: [booking({ id: 'bk_pr', ...DONE })],
      financial: { bk_pr: { pendingRefund: true } },
      campaign: 'cd1-p1-hudson', spendCents: 10000,
    });
    assert.equal(r.totals.pendingRefund, 1);
    assert.ok(r.notes.some((n) => /refund in progress that is not yet subtracted/.test(n)));
  });

  it('the report endpoint passes earlier bookings so new customers are known', async () => {
    process.env.CD1_AD_ATTRIBUTION_REPORT = 'on';
    const prior = booking({ id: 'bk_prior_x', finalizedAt: '2026-08-02T10:00:00.000Z', adAttribution: null });
    admin.__test.setTestDeps({ ...deps(), listBookings: async () => [prior, booking({ id: 'bk_in', ...DONE })] });
    const res = await get({ from: '2026-11-01', to: '2026-11-30', campaign: 'cd1-p1-hudson', spend: '100' });
    assert.equal(res.statusCode, 200);
    const body = JSON.parse(res.body);
    assert.equal(body.totals.requested, 1, 'earlier bookings are not in the cohort');
    assert.equal(body.campaignScope.paidCustomers, 1);
    assert.equal(body.campaignScope.newPaidCustomers, 0, 'same customer booked before the period');
    assert.equal(body.metrics.newCustomerCacCents, null);
    assert.ok(!body.rows.some((row) => row.bookingId === 'bk_prior_x'));
  });

  it('uses Google Ads account-time-zone day boundaries (DST-safe)', () => {
    const d = admin.__test.parseDay('2026-12-01', 'America/Los_Angeles');
    assert.equal(new Date(d.start).toISOString(), '2026-12-01T08:00:00.000Z');
    const s = admin.__test.parseDay('2026-07-01', 'America/Los_Angeles');
    assert.equal(new Date(s.start).toISOString(), '2026-07-01T07:00:00.000Z');
    const dst = admin.__test.parseDay('2026-03-08', 'America/Los_Angeles');
    assert.equal(dst.nextStart - dst.start, 23 * 3600 * 1000);
  });

  it('withdraws consent on a booking even with the report off, idempotently and version-checked', async () => {
    delete process.env.CD1_AD_ATTRIBUTION_REPORT;
    store.rec = booking(DONE);
    store.commits = [];
    admin.__test.setTestDeps(deps());
    assert.equal((await post({ action: 'withdraw_consent', bookingId: 'bk_test_001' })).statusCode, 400);
    const conflict = await post({ action: 'withdraw_consent', bookingId: 'bk_test_001', expectedBookingVersion: 1 });
    assert.equal(conflict.statusCode, 409);
    const ok = JSON.parse((await post({ action: 'withdraw_consent', bookingId: 'bk_test_001', expectedBookingVersion: 3 })).body);
    assert.equal(ok.changed, true);
    assert.equal(store.rec.adAttribution.gclid, null);
    assert.equal(store.rec.adAttribution.consent.withdrawnAt, NOW.toISOString());
    assert.equal(store.commits.at(-1).syncSlots, false, 'attribution-only write');
    const again = JSON.parse((await post({ action: 'withdraw_consent', bookingId: 'bk_test_001', expectedBookingVersion: 4 })).body);
    assert.equal(again.changed, false);
    const out = gx.buildDataManagerExport([{ bookingId: store.rec.id, attribution: store.rec.adAttribution, timeline: ce.deriveCommercialEvents(store.rec) }], { now: NOW, ...WINDOW });
    assert.equal(out.conversions.rowCount, 0);
  });

  it('withdrawal changes only attribution and never overwrites a concurrent booking change', async () => {
    delete process.env.CD1_AD_ATTRIBUTION_REPORT;
    store.rec = booking({ ...DONE, assignedTech: 'tech_a', adminNotes: 'gate code 12', customField: { keep: true } });
    store.commits = [];
    admin.__test.setTestDeps(deps());
    const before = JSON.parse(JSON.stringify(store.rec));
    const ok = await post({ action: 'withdraw_consent', bookingId: 'bk_test_001', expectedBookingVersion: 3 });
    assert.equal(ok.statusCode, 200);
    const written = store.commits.at(-1).nextAggregate;
    assert.equal(written._view, undefined, 'the stored record is written, not the normalized view');
    assert.equal(written.vehicles, undefined);
    const strip = (r) => { const c = { ...r }; delete c.adAttribution; delete c.bookingVersion; return c; };
    assert.deepEqual(strip(written), strip(before), 'every non-attribution field is unchanged');
    assert.equal(written.updatedAt, before.updatedAt);

    // A concurrent edit lands between our read and the compare-and-swap.
    store.rec = booking({ ...DONE, bookingVersion: 7 });
    store.commits = [];
    store.beforeCommit = () => { store.rec = { ...store.rec, bookingVersion: 8, assignedTech: 'tech_b' }; };
    const raced = await post({ action: 'withdraw_consent', bookingId: 'bk_test_001', expectedBookingVersion: 7 });
    assert.equal(raced.statusCode, 409);
    assert.equal(store.rec.assignedTech, 'tech_b', 'the concurrent change survives');
    assert.equal(store.rec.adAttribution.gclid, GCLID, 'nothing was written');
  });
});
