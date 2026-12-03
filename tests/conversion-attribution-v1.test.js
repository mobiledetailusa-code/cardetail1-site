'use strict';

/**
 * Conversion Attribution V1 — capture, commercial events, Data Manager export,
 * admin report. Pure modules plus the admin function with injected deps; no
 * network, Blobs or Postgres access.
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

function rawAttribution(overrides = {}) {
  return {
    utm_source: 'google', utm_medium: 'cpc', utm_campaign: 'cd1-p1-hudson',
    utm_content: 'e', utm_term: 'car detailing jersey city',
    landing_page: '/hudson-county-hub', referrer_domain: 'www.google.com',
    first_seen_at: '2026-11-20T10:00:00.000Z', last_seen_at: '2026-11-20T10:05:00.000Z',
    gclid: GCLID, gbraid: null, wbraid: null,
    first_touch: { utm_source: 'google', utm_medium: 'cpc', landing_page: '/hudson-county-hub', gclid: GCLID, first_seen_at: '2026-11-20T10:00:00.000Z' },
    last_touch: { utm_source: 'google', utm_medium: 'cpc', utm_campaign: 'cd1-p1-hudson', landing_page: '/hudson-county-hub', gclid: GCLID, seen_at: '2026-11-20T10:00:00.000Z' },
    consent: { analytics: true, marketing: true },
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
    finalizedAt: '2026-11-20T10:30:00.000Z',
    approvedFinalAmount: 250,
    email: 'Jane.Doe@gmail.com',
    phone: '(551) 389-0000',
    adAttribution: stored(),
    eventLog: [],
    ...overrides,
  };
}

describe('ad-attribution capture (server sanitizer)', () => {
  it('stores sanitized UTMs, landing page, timestamps, consent and click IDs', () => {
    const r = stored();
    assert.equal(r.schemaVersion, 1);
    assert.equal(r.gclid, GCLID);
    assert.equal(r.utm_campaign, 'cd1-p1-hudson');
    assert.equal(r.landingPage, '/hudson-county-hub');
    assert.equal(r.referrerDomain, 'www.google.com');
    assert.equal(r.capturedAt, NOW.toISOString());
    assert.equal(r.clickSeenAt, '2026-11-20T10:00:00.000Z');
    assert.deepEqual(
      { marketing: r.consent.marketing, adUserData: r.consent.adUserData, withdrawnAt: r.consent.withdrawnAt },
      { marketing: true, adUserData: 'granted', withdrawnAt: null },
    );
    assert.equal(r.attributionClass, 'click_id');
  });

  it('drops click IDs when Marketing consent is denied but keeps UTMs', () => {
    const r = stored({ consent: { analytics: true, marketing: false } });
    assert.equal(r.gclid, null);
    assert.equal(r.lastTouch.gclid, null);
    assert.equal(r.firstTouch.gclid, null);
    assert.equal(r.consent.adUserData, 'denied');
    assert.equal(r.attributionClass, 'utm');
    assert.equal(r.clickSeenAt, null);
  });

  it('treats a missing consent object as denied', () => {
    const r = stored({ consent: undefined });
    assert.equal(r.gclid, null);
    assert.equal(r.consent.marketing, false);
  });

  it('rejects malformed values field by field', () => {
    const r = stored({
      gclid: 'abc def<script>',
      utm_source: 'x'.repeat(500),
      landing_page: '/hub?email=a@b.com#x',
      referrer_domain: 'bad host!',
      first_seen_at: '2099-01-01T00:00:00Z',
      last_seen_at: 'not a date',
      last_touch: { gclid: 'short', seen_at: '2026-11-20T10:00:00Z' },
      first_touch: 'nope',
    });
    assert.equal(r.gclid, null);
    assert.equal(r.utm_source.length, 150);
    assert.equal(r.landingPage, '/hub');
    assert.equal(r.referrerDomain, null);
    assert.equal(r.firstSeenAt, null);
    assert.equal(r.lastSeenAt, null);
    assert.equal(r.lastTouch.gclid, null);
    assert.equal(r.firstTouch, null);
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

  it('stores only when CD1_AD_ATTRIBUTION_CAPTURE=on', () => {
    const body = { adAttribution: rawAttribution() };
    const r = attr.takeBookingAttribution(body, { env: { CD1_AD_ATTRIBUTION_CAPTURE: 'on' }, now: NOW });
    assert.equal(r.gclid, GCLID);
    assert.equal('adAttribution' in body, false);
  });

  it('never throws on hostile request bodies', () => {
    const body = {};
    Object.defineProperty(body, 'adAttribution', { get() { throw new Error('boom'); }, configurable: false });
    assert.equal(attr.takeBookingAttribution(body, { env: { CD1_AD_ATTRIBUTION_CAPTURE: 'on' } }), null);
    assert.equal(attr.takeBookingAttribution(null, { env: { CD1_AD_ATTRIBUTION_CAPTURE: 'on' } }), null);
  });

  it('consent withdrawal erases click IDs and downgrades the class', () => {
    const r = attr.recordConsentWithdrawal(stored(), { now: NOW });
    assert.equal(r.gclid, null);
    assert.equal(r.lastTouch.gclid, null);
    assert.equal(r.consent.withdrawnAt, NOW.toISOString());
    assert.equal(r.attributionClass, 'utm');
    assert.equal(attr.exportableClickId(r), null);
  });

  it('a withdrawal flag alone blocks export even if a click ID is still present', () => {
    const r = stored();
    r.consent.withdrawnAt = NOW.toISOString();
    assert.equal(attr.exportableClickId(r), null);
    assert.equal(attr.classifyAttribution(r), 'utm');
  });
});

describe('submit-booking wiring', () => {
  const src = read('netlify/functions/submit-booking.js');
  it('takes the attribution before the client strip and stores only the sanitized value at finalize', () => {
    const take = src.indexOf('const adAttribution = takeBookingAttribution(b);');
    const strip = src.indexOf('for (const f of CLIENT_BLOCKED_FIELDS) delete b[f];');
    assert.ok(take > 0 && strip > take, 'attribution is taken before the strip');
    assert.match(src, /\.\.\.\(adAttribution \? \{ adAttribution \} : \{\}\),/);
    assert.equal((src.match(/adAttribution/g) || []).length, 3);
  });
});

describe('browser snapshot and request attach', () => {
  function harness(consent, storedAttr) {
    const local = Object.create(null);
    if (storedAttr) local.cd1_rev_attr = JSON.stringify(storedAttr);
    const ctx = {
      console: { log() {}, warn() {}, info() {}, error() {} },
      Date, Math, JSON, Number, Object, Array, String, Boolean, Error,
      setTimeout() { return 0; }, clearTimeout() {},
      fetch: () => Promise.resolve({ ok: true, status: 200, headers: { get() { return null; } }, json: async () => ({}) }),
      document: { readyState: 'complete', head: { appendChild() {} }, getElementById() { return null; }, createElement() { return { setAttribute() {} }; }, addEventListener() {} },
      location: { pathname: '/', search: '', href: 'https://cardetail1.com/' },
      sessionStorage: { getItem() { return null; }, setItem() {}, removeItem() {} },
      localStorage: {
        getItem(k) { return Object.prototype.hasOwnProperty.call(local, k) ? local[k] : null; },
        setItem(k, v) { local[k] = String(v); },
        removeItem(k) { delete local[k]; },
      },
      dataLayer: [],
      Cardetail1Consent: { getConsent() { return consent; }, onChange() {} },
      innerWidth: 1024,
    };
    ctx.window = ctx;
    ctx.globalThis = ctx;
    vm.createContext(ctx);
    vm.runInContext(read('assets/revenue-events.js'), ctx);
    return ctx;
  }

  it('re-checks Marketing consent at submit time (withdrawal before submit)', () => {
    const ctx = harness({ analytics: true, marketing: false }, rawAttribution());
    const snap = ctx.Cardetail1Revenue.getBookingAttribution();
    assert.equal(snap.gclid, null);
    assert.equal(snap.last_touch.gclid, null);
    assert.equal(snap.utm_campaign, 'cd1-p1-hudson');
    assert.deepEqual({ ...snap.consent }, { analytics: true, marketing: false });
  });

  it('returns click IDs with consent and null with no stored attribution', () => {
    assert.equal(harness({ analytics: true, marketing: true }, rawAttribution()).Cardetail1Revenue.getBookingAttribution().gclid, GCLID);
    assert.equal(harness({ analytics: true, marketing: true }, null).Cardetail1Revenue.getBookingAttribution(), null);
  });

  afterEach(() => { delete globalThis.Cardetail1Revenue; });

  it('adds attribution to the request copy only and never throws', () => {
    const body = { id: 'x' };
    globalThis.Cardetail1Revenue = { getBookingAttribution: () => ({ utm_source: 'google' }) };
    const out = Review.withAdAttribution(body);
    assert.deepEqual(out.adAttribution, { utm_source: 'google' });
    assert.equal('adAttribution' in body, false);
    globalThis.Cardetail1Revenue = { getBookingAttribution: () => { throw new Error('boom'); } };
    assert.equal(Review.withAdAttribution(body), body);
    delete globalThis.Cardetail1Revenue;
    assert.equal(Review.withAdAttribution(body), body);
  });
});

describe('commercial events (historical timeline)', () => {
  it('dates transitions from the event log and ledger, never from current status', () => {
    const t = ce.deriveCommercialEvents(booking({
      jobStatus: 'cancelled',
      status: 'Cancelled',
      appointmentStatus: 'confirmed',
      eventLog: [],
    }));
    assert.deepEqual(t.events.map((e) => e.type), ['booking_requested']);
    assert.ok(t.warnings.includes('confirmed_without_timestamp'));
    assert.ok(t.warnings.includes('cancelled_without_timestamp'));
  });

  it('builds confirmed, completed, partial and full payment with real timestamps', () => {
    const t = ce.deriveCommercialEvents(booking({
      confirmationAnalytics: { storedApprovedDollars: 250 },
      eventLog: [
        { action: 'booking_confirmed', at: '2026-11-21T09:00:00.000Z' },
        { action: 'booking_confirmed', at: '2026-11-22T09:00:00.000Z' },
        { action: 'complete_service', at: '2026-11-24T16:00:00.000Z' },
      ],
      ledger: {
        approvedCents: 25000,
        entries: [
          { entryId: 'a', kind: 'settlement', amountCents: 10000, occurredAt: '2026-11-24T16:05:00.000Z' },
          { entryId: 'b', kind: 'settlement', amountCents: 15000, occurredAt: '2026-11-25T08:00:00.000Z' },
        ],
      },
    }));
    assert.deepEqual(t.events.map((e) => [e.type, e.at]), [
      ['booking_requested', '2026-11-20T10:30:00.000Z'],
      ['booking_confirmed', '2026-11-21T09:00:00.000Z'],
      ['service_completed', '2026-11-24T16:00:00.000Z'],
      ['payment_partial', '2026-11-24T16:05:00.000Z'],
      ['service_paid', '2026-11-25T08:00:00.000Z'],
    ]);
    assert.equal(ce.firstEvent(t, 'booking_confirmed').valueCents, 25000);
    assert.equal(ce.firstEvent(t, 'service_paid').valueCents, 25000);
    assert.equal(t.money.netRevenueCents, 25000);
  });

  it('de-duplicates the same money seen in the blob ledger and Postgres (retries)', () => {
    const t = ce.deriveCommercialEvents(booking({
      ledger: { approvedCents: 25000, entries: [{ entryId: 'le_legacy_pi_1', kind: 'settlement', amountCents: 25000, providerEventId: 'pi_1', occurredAt: '2026-11-25T08:00:00.000Z' }] },
    }), {
      ledgerEntries: [
        { id: 'db1', kind: 'settlement', amountCents: 25000, providerEventId: 'pi_1', occurredAt: new Date('2026-11-25T08:00:01.000Z') },
        { id: 'db1', kind: 'settlement', amountCents: 25000, providerEventId: 'pi_1', occurredAt: new Date('2026-11-25T08:00:01.000Z') },
      ],
    });
    assert.equal(t.money.grossSettledCents, 25000);
    assert.equal(t.events.filter((e) => e.type === 'service_paid').length, 1);
  });

  it('records partial and full refunds and cancellation', () => {
    const t = ce.deriveCommercialEvents(booking({
      eventLog: [{ action: 'booking_cancelled', at: '2026-11-28T10:00:00.000Z' }],
      ledger: {
        approvedCents: 25000,
        entries: [
          { entryId: 's', kind: 'settlement', amountCents: 25000, occurredAt: '2026-11-25T08:00:00.000Z' },
          { entryId: 'r1', kind: 'refund', amountCents: 5000, occurredAt: '2026-11-26T08:00:00.000Z' },
          { entryId: 'r2', kind: 'refund', amountCents: 20000, occurredAt: '2026-11-27T08:00:00.000Z' },
        ],
      },
    }));
    const refunds = t.events.filter((e) => e.type.startsWith('refund'));
    assert.deepEqual(refunds.map((e) => [e.type, e.netAfterCents]), [['refund_partial', 20000], ['refund_full', 0]]);
    assert.equal(ce.firstEvent(t, 'booking_cancelled').at, '2026-11-28T10:00:00.000Z');
    assert.equal(t.money.netRevenueCents, 0);
  });

  it('falls back to admin money actions in the event log when no ledger exists', () => {
    const t = ce.deriveCommercialEvents(booking({
      eventLog: [{ action: 'cash_received', amount: 250, at: '2026-11-25T08:00:00.000Z' }],
    }));
    const paid = ce.firstEvent(t, 'service_paid');
    assert.equal(paid.source, 'event_log');
    assert.equal(paid.at, '2026-11-25T08:00:00.000Z');
  });

  it('undated money is counted but never dated', () => {
    const t = ce.deriveCommercialEvents(booking({
      ledger: { approvedCents: 25000, entries: [{ entryId: 'x', kind: 'settlement', amountCents: 25000 }] },
    }));
    assert.equal(ce.firstEvent(t, 'service_paid'), null);
    assert.equal(t.money.grossSettledCents, 25000);
    assert.ok(t.warnings.includes('money_without_timestamp'));
  });
});

describe('google-ads-export normalization', () => {
  it('normalizes phones to E.164 before hashing', () => {
    assert.equal(gx.normalizePhoneE164('(551) 389-3986'), '+15513893986');
    assert.equal(gx.normalizePhoneE164('1-551-389-3986'), '+15513893986');
    assert.equal(gx.normalizePhoneE164('+44 20 7946 0958'), '+442079460958');
    assert.equal(gx.normalizePhoneE164('389-3986'), null);
    assert.equal(gx.normalizePhoneE164(''), null);
    assert.equal(gx.hashPhone('551.389.3986'), sha('+15513893986'));
    const rec = gx.buildConversionRecord({ phone: '(551) 389-3986', email: ' J.Doe@Gmail.com ' });
    assert.equal(rec.hashedPhone, sha('+15513893986'));
    assert.equal(rec.hashedEmail, sha('jdoe@gmail.com'));
  });

  it('keeps the legacy adapter disabled', async () => {
    delete process.env.GOOGLE_ADS_EXPORT_ENABLED;
    assert.equal(gx.googleAdsExportEnabled(), false);
    assert.deepEqual(await gx.queueConversionExport({ gclid: GCLID }), { ok: false, error: 'google_ads_export_disabled' });
  });
});

describe('Data Manager export', () => {
  function item(overrides = {}, timelineBooking = {}) {
    const b = booking(timelineBooking);
    return { bookingId: b.id, attribution: b.adAttribution, timeline: ce.deriveCommercialEvents(b), ...overrides };
  }
  const confirmedPaid = {
    confirmationAnalytics: { storedApprovedDollars: 250 },
    eventLog: [{ action: 'booking_confirmed', at: '2026-11-21T09:00:00.000Z' }],
    ledger: { approvedCents: 25000, entries: [{ entryId: 's', kind: 'settlement', amountCents: 25000, occurredAt: '2026-11-25T08:00:00.000Z' }] },
  };

  it('emits the verified Data Manager columns with stable order IDs and no PII', () => {
    const out = gx.buildDataManagerExport([item({}, confirmedPaid)], { now: NOW });
    const lines = out.conversions.csv.trim().split('\r\n');
    assert.equal(lines[0], 'GCLID,GBRAID,WBRAID,Conversion action,Conversion date and time,Conversion value,Order ID,Event source');
    assert.equal(lines[1], `${GCLID},,,Booking confirmed,2026-11-21T09:00:00Z,250.00,cd1-bk_test_001-confirmed,OTHER`);
    assert.equal(lines[2], `${GCLID},,,Service paid,2026-11-25T08:00:00Z,250.00,cd1-bk_test_001-paid,OTHER`);
    const all = JSON.stringify(out);
    assert.doesNotMatch(all, /gmail|389-0000|Jane/i);
    assert.equal(out.adjustments.formatStatus, 'unverified_template_header');
  });

  it('is idempotent: duplicate items and re-runs keep one row per order ID', () => {
    const a = gx.buildDataManagerExport([item({}, confirmedPaid), item({}, confirmedPaid)], { now: NOW });
    assert.equal(a.conversions.rowCount, 2);
    assert.ok(a.excluded.some((e) => e.reason === 'duplicate_order_id'));
    const b = gx.buildDataManagerExport([item({}, confirmedPaid)], { now: NOW });
    assert.equal(a.conversions.csv, b.conversions.csv);
  });

  it('excludes consent denial, withdrawal and missing click IDs', () => {
    const denied = booking({ adAttribution: stored({ consent: { analytics: true, marketing: false } }), ...confirmedPaid });
    const withdrawn = booking({ adAttribution: attr.recordConsentWithdrawal(stored(), { now: NOW }), ...confirmedPaid });
    const none = booking({ adAttribution: null, ...confirmedPaid });
    const out = gx.buildDataManagerExport([denied, withdrawn, none].map((b, i) => ({
      bookingId: `bk_${i}`, attribution: b.adAttribution, timeline: ce.deriveCommercialEvents(b),
    })), { now: NOW });
    assert.equal(out.conversions.rowCount, 0);
    assert.deepEqual(out.excluded.map((e) => e.reason).sort(), ['consent_denied', 'consent_withdrawn', 'no_attribution']);
  });

  it('respects the 90-day click window', () => {
    const late = { ...confirmedPaid, eventLog: [{ action: 'booking_confirmed', at: '2027-03-01T09:00:00.000Z' }], ledger: undefined };
    const out = gx.buildDataManagerExport([item({}, late)], { now: new Date('2027-03-02T00:00:00Z') });
    assert.equal(out.conversions.rowCount, 0);
    assert.ok(out.excluded.some((e) => e.reason === 'outside_click_window'));
  });

  it('retracts a confirmed conversion when the booking is cancelled before payment', () => {
    const cancelled = {
      confirmationAnalytics: { storedApprovedDollars: 250 },
      eventLog: [
        { action: 'booking_confirmed', at: '2026-11-21T09:00:00.000Z' },
        { action: 'booking_cancelled', at: '2026-11-23T09:00:00.000Z' },
      ],
    };
    const out = gx.buildDataManagerExport([item({}, cancelled)], { now: NOW });
    const lines = out.adjustments.csv.trim().split('\r\n');
    assert.equal(lines[0], 'Order ID,Conversion Name,Adjustment Time,Adjustment Type,Adjusted Value,Adjusted Value Currency');
    assert.equal(lines[1], 'cd1-bk_test_001-confirmed,Booking confirmed,2026-11-23 09:00:00+0000,RETRACT,,');
  });

  it('restates a partial refund, then retracts on full refund and stops', () => {
    const refunded = {
      ...confirmedPaid,
      ledger: {
        approvedCents: 25000,
        entries: [
          { entryId: 's', kind: 'settlement', amountCents: 25000, occurredAt: '2026-11-25T08:00:00.000Z' },
          { entryId: 'r1', kind: 'refund', amountCents: 5000, occurredAt: '2026-11-26T08:00:00.000Z' },
          { entryId: 'r2', kind: 'refund', amountCents: 20000, occurredAt: '2026-11-27T08:00:00.000Z' },
        ],
      },
    };
    const out = gx.buildDataManagerExport([item({}, refunded)], { now: NOW });
    const rows = out.adjustments.csv.trim().split('\r\n').slice(1);
    assert.deepEqual(rows, [
      'cd1-bk_test_001-paid,Service paid,2026-11-26 08:00:00+0000,RESTATE,200.00,USD',
      'cd1-bk_test_001-paid,Service paid,2026-11-27 08:00:00+0000,RETRACT,,',
    ]);
  });

  it('holds adjustments inside 24h and drops them after 54 days', () => {
    const quick = {
      eventLog: [
        { action: 'booking_confirmed', at: '2026-12-03T10:00:00.000Z' },
        { action: 'booking_cancelled', at: '2026-12-03T12:00:00.000Z' },
      ],
    };
    const held = gx.buildDataManagerExport([item({}, quick)], { now: NOW });
    assert.equal(held.adjustments.rowCount, 0);
    assert.ok(held.excluded.some((e) => e.reason === 'adjustment_wait_24h'));

    const old = {
      eventLog: [
        { action: 'booking_confirmed', at: '2026-11-21T09:00:00.000Z' },
        { action: 'booking_cancelled', at: '2027-01-20T09:00:00.000Z' },
      ],
    };
    const expired = gx.buildDataManagerExport([item({}, old)], { now: new Date('2027-01-21T00:00:00Z') });
    assert.ok(expired.excluded.some((e) => e.reason === 'adjustment_window_expired'));
    assert.equal(expired.adjustments.rowCount, 0);
  });

  it('guards CSV cells against formula injection', () => {
    const csv = gx.toCsv(['a', 'b'], [{ a: '=HYPERLINK("x")', b: 'x,y' }]);
    assert.equal(csv.split('\r\n')[1], `"'=HYPERLINK(""x"")","x,y"`);
  });
});

describe('admin attribution report', () => {
  const bookings = [
    booking({
      id: 'bk_click', ...{
        confirmationAnalytics: { storedApprovedDollars: 250 },
        eventLog: [{ action: 'booking_confirmed', at: '2026-11-21T09:00:00.000Z' }],
        ledger: { approvedCents: 25000, entries: [{ entryId: 's', kind: 'settlement', amountCents: 25000, occurredAt: '2026-11-25T08:00:00.000Z' }] },
      },
    }),
    booking({
      id: 'bk_utm', email: 'jane.doe@gmail.com',
      adAttribution: stored({ consent: { analytics: true, marketing: false } }),
      eventLog: [{ action: 'booking_confirmed', at: '2026-11-22T09:00:00.000Z' }],
      ledger: { approvedCents: 20000, entries: [{ entryId: 't', kind: 'settlement', amountCents: 20000, occurredAt: '2026-11-26T08:00:00.000Z' }] },
    }),
    booking({ id: 'bk_unknown', adAttribution: null, email: 'other@example.com', phone: null }),
    booking({ id: 'bk_old', finalizedAt: '2026-10-01T00:00:00.000Z' }),
  ];

  it('separates click-ID, UTM and unknown attribution and computes CPA and ROAS', () => {
    const r = rep.buildAttributionReport({
      bookings, from: '2026-11-01T00:00:00.000Z', to: '2026-12-01T00:00:00.000Z', spendCents: 10000,
    });
    assert.equal(r.classes.click_id.requested, 1);
    assert.equal(r.classes.utm_paid_google.requested, 1);
    assert.equal(r.classes.unknown.requested, 1);
    assert.equal(r.paidSearch.confirmed, 2);
    assert.equal(r.paidSearch.paidBookings, 2);
    // Same Gmail address (dots ignored) = one paying customer.
    assert.equal(r.paidSearch.paidCustomers, 1);
    assert.equal(r.metrics.confirmedBookingCpaCents, 5000);
    assert.equal(r.metrics.paidCustomerCpaCents, 10000);
    assert.equal(r.metrics.attributedRevenueCents, 45000);
    assert.equal(r.metrics.roas, 4.5);
    const body = JSON.stringify(r);
    assert.doesNotMatch(body, /gmail|example\.com|389-0000|Cj0KCQ/i);
  });

  it('returns null cost metrics without spend and filters by campaign', () => {
    const r = rep.buildAttributionReport({ bookings, from: '2026-11-01T00:00:00Z', to: '2026-12-01T00:00:00Z', campaign: 'other' });
    assert.equal(r.metrics.spendCents, null);
    assert.equal(r.metrics.confirmedBookingCpaCents, null);
    assert.equal(r.metrics.roas, null);
    assert.equal(r.paidSearch.requested, 0);
  });
});

describe('admin-ads-attribution function', () => {
  const prev = process.env.CD1_AD_ATTRIBUTION_REPORT;
  afterEach(() => {
    admin.__test.setTestDeps(null);
    if (prev === undefined) delete process.env.CD1_AD_ATTRIBUTION_REPORT;
    else process.env.CD1_AD_ATTRIBUTION_REPORT = prev;
  });
  const deps = (ok = true) => ({
    verifyAdmin: async () => ({ ok }),
    listBookings: async () => [booking({
      confirmationAnalytics: { storedApprovedDollars: 250 },
      eventLog: [{ action: 'booking_confirmed', at: '2026-11-21T09:00:00.000Z' }],
    })],
    loadFinancial: async () => ({ byBooking: {}, source: 'test', warning: null }),
    now: NOW,
  });
  const get = (q) => admin.handler({ httpMethod: 'GET', headers: {}, queryStringParameters: q });

  it('is disabled by default', async () => {
    delete process.env.CD1_AD_ATTRIBUTION_REPORT;
    admin.__test.setTestDeps(deps());
    assert.equal((await get({})).statusCode, 404);
  });

  it('requires an admin session and GET', async () => {
    process.env.CD1_AD_ATTRIBUTION_REPORT = 'on';
    admin.__test.setTestDeps(deps(false));
    assert.equal((await get({})).statusCode, 401);
    admin.__test.setTestDeps(deps());
    assert.equal((await admin.handler({ httpMethod: 'POST', headers: {} })).statusCode, 405);
  });

  it('validates input and serves report and export without PII', async () => {
    process.env.CD1_AD_ATTRIBUTION_REPORT = 'on';
    admin.__test.setTestDeps(deps());
    assert.equal((await get({ spend: '12,5' })).statusCode, 400);
    assert.equal((await get({ from: '2026/11/01' })).statusCode, 400);
    const report = await get({ from: '2026-11-01', to: '2026-11-30', spend: '100' });
    assert.equal(report.statusCode, 200);
    const r = JSON.parse(report.body);
    assert.equal(r.paidSearch.confirmed, 1);
    assert.equal(r.metrics.confirmedBookingCpaCents, 10000);
    assert.equal(report.headers['Cache-Control'], 'no-store');
    const exp = JSON.parse((await get({ view: 'export' })).body);
    assert.equal(exp.conversions.rowCount, 1);
    assert.doesNotMatch(JSON.stringify(r) + JSON.stringify(exp.excluded), /gmail|389-0000/i);
  });
});
