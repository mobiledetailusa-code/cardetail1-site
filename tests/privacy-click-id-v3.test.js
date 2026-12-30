'use strict';

/**
 * Click-ID capture disclosure (consent V3), PR #525.
 *
 *  - The Privacy Policy and the consent version follow CD1_AD_ATTRIBUTION_CLICK_IDS
 *    at build time: with the switch off the published policy is byte-for-byte the
 *    one published today (it never says click IDs are saved); with it on, the
 *    policy says so and the consent version is V3.
 *  - V3 renews only Marketing: V2 refusals and "Analytics only" stay decided.
 *  - Turning the switch off again keeps V3 choices (no mass re-ask).
 *  - The server saves click IDs only under V3 Marketing, never with GPC
 *    (browser report or the Sec-GPC header).
 *  - Restoring a backup never brings click IDs back.
 *  - Non-admin projections never expose a click ID.
 */
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { JSDOM } = require('jsdom');

const ROOT = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const lf = (s) => s.replace(/\r\n/g, '\n');

const B = require('../scripts/lib/click-id-build-state');
const attr = require('../netlify/lib/ad-attribution');
const Scrub = require('../scripts/lib/restore-click-id-scrub');
const Core = require('../scripts/lib/blob-backup-core');

const V1 = '2026-07-revops-v1';
const V2 = '2026-12-privacy-v2';
const V3 = '2026-12-privacy-v3';
const GCLID = 'Cj0KCQiA_v3-click-id-test_0123456789';
const NOW = new Date('2027-01-15T15:00:00Z');
const ON_ENV = { CD1_AD_ATTRIBUTION_CLICK_IDS: 'on', CD1_PRIVACY_CLICK_IDS_EFFECTIVE_DATE: '2027-01-15' };

// sha256 (LF line endings) of privacy-policy.html as published on master
// 4a5b7605 (policy v2, December 4, 2026). With the switch off the build must
// publish exactly this text.
const PUBLISHED_V2_POLICY_SHA256 = 'f4f6d5e4801d9f838cd408d81d765a87ec4b704138e02b9b926e3b855e2ddb24';

const policySrc = read('privacy-policy.html');
const cmSrc = read('assets/consent-manager.js');
const policyOff = B.renderPrivacyPolicy(policySrc, false, null);
const policyOn = B.renderPrivacyPolicy(policySrc, true, 'January 15, 2027');

describe('build: policy and consent version follow the click-ID switch', () => {
  it('switch off: the published policy is exactly the one published today', () => {
    const sha = crypto.createHash('sha256').update(lf(policyOff)).digest('hex');
    assert.equal(sha, PUBLISHED_V2_POLICY_SHA256);
    assert.match(policyOff, /Policy version: 2026-12-privacy-v2 · Last updated: December 4, 2026/);
    assert.match(policyOff, /<em>Not in use yet:<\/em> we do not currently save click identifiers with bookings or send these reports/);
    assert.doesNotMatch(policyOff, /We keep the click identifier with the booking for up to 120 days/);
    assert.doesNotMatch(policyOff, /privacy-v3|cd1-build|<template/);
  });

  it('switch on: the policy says click IDs are saved; reporting to Google stays "not in use yet"', () => {
    assert.match(policyOn, /Policy version: 2026-12-privacy-v3 · Last updated: January 15, 2027/);
    assert.match(policyOn, /We keep the click identifier with the booking for up to 120 days and use it only for this measurement/);
    assert.match(policyOn, /<em>Not in use yet:<\/em> we do not currently send these reports to Google Ads/);
    assert.doesNotMatch(policyOn, /we do not currently save click identifiers with bookings/);
    assert.doesNotMatch(policyOn, /privacy-v2 ·|December 4, 2026|cd1-build|<template|\{\{/);
  });

  it('switch on: live retention and backup retention are stated separately', () => {
    assert.match(policyOn, /up to 120 days after the booking request in our live booking records/);
    assert.match(policyOn, /Each backup copy is deleted at most 70 days after that copy was made: the 70 days are counted from the date of each copy, not from the date the click identifier was first collected/);
    assert.match(policyOn, /can therefore remain inside older encrypted copies for up to 70 more days/);
    assert.match(policyOn, /when we restore one, click identifiers are removed from the restored bookings/);
  });

  it('switch on: withdrawal explains what happens to bookings already made', () => {
    assert.match(policyOn, /A choice made in your browser cannot reach bookings you already made/);
    assert.match(policyOn, /unless you ask us to remove it \(see Contact\)/);
  });

  it('the repository source shows the "off" text in a browser (on text is an inert template)', () => {
    const dom = new JSDOM(policySrc);
    const text = dom.window.document.body.textContent;
    assert.match(text, /we do not currently save click identifiers with bookings/);
    assert.doesNotMatch(text, /We keep the click identifier with the booking for up to 120 days/);
  });

  it('the build switch follows exactly the server gate', () => {
    for (const v of ['on', 'ON', ' on ']) assert.equal(B.clickIdDisclosureOn({ CD1_AD_ATTRIBUTION_CLICK_IDS: v }), true);
    for (const v of [undefined, '', 'off', 'true', '1', 'yes']) {
      const env = v === undefined ? {} : { CD1_AD_ATTRIBUTION_CLICK_IDS: v };
      assert.equal(B.clickIdDisclosureOn(env), false, String(v));
      assert.equal(B.clickIdDisclosureOn(env), attr.clickIdStorageEnabled(env));
    }
  });

  it('switch on needs a valid, non-future effective date', () => {
    assert.equal(B.effectiveDate(ON_ENV, { now: NOW }), 'January 15, 2027');
    assert.throws(() => B.effectiveDate({ CD1_AD_ATTRIBUTION_CLICK_IDS: 'on' }, { now: NOW }), /must be set/);
    assert.throws(() => B.effectiveDate({ ...ON_ENV, CD1_PRIVACY_CLICK_IDS_EFFECTIVE_DATE: '15/01/2027' }, { now: NOW }), /must be set/);
    assert.throws(() => B.effectiveDate({ ...ON_ENV, CD1_PRIVACY_CLICK_IDS_EFFECTIVE_DATE: '2027-02-30' }, { now: NOW }), /real date/);
    assert.throws(() => B.effectiveDate({ ...ON_ENV, CD1_PRIVACY_CLICK_IDS_EFFECTIVE_DATE: '2027-03-01' }, { now: NOW }), /future/);
  });

  it('malformed sources fail the build instead of publishing a mixed state', () => {
    assert.throws(() => B.renderPrivacyPolicy(policySrc.replace('<!-- /cd1-build:click-ids-off -->', ''), false), /unbalanced/);
    assert.throws(() => B.renderPrivacyPolicy('<p>no markers</p>', true, 'x'), /missing/);
    assert.throws(() => B.renderPrivacyPolicy(policySrc, true, null), /effective date/);
    assert.throws(() => B.renderConsentManager(cmSrc.replace(B.CONSENT_SWITCH_LINE, ''), true), /switch line/);
    assert.throws(() => B.renderConsentManager(cmSrc + '\n' + B.CONSENT_SWITCH_LINE, false), /switch line/);
  });

  it('buildPublicDist writes the off state by default and the on state only with the switch', () => {
    const { buildPublicDist } = require('../scripts/build-public-dist');
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'cd1-v3-dist-'));
    try {
      const off = buildPublicDist(path.join(base, 'off'), { env: {}, now: NOW });
      assert.deepEqual(off.clickIdDisclosure, { clickIds: 'off', effectiveDate: null });
      const offCm = fs.readFileSync(path.join(base, 'off', 'assets', 'consent-manager.js'), 'utf8');
      assert.equal(offCm, cmSrc);
      const offPp = fs.readFileSync(path.join(base, 'off', 'privacy-policy.html'), 'utf8');
      assert.equal(crypto.createHash('sha256').update(lf(offPp)).digest('hex'), PUBLISHED_V2_POLICY_SHA256);

      const on = buildPublicDist(path.join(base, 'on'), { env: ON_ENV, now: NOW });
      assert.deepEqual(on.clickIdDisclosure, { clickIds: 'on', effectiveDate: 'January 15, 2027' });
      const onCm = fs.readFileSync(path.join(base, 'on', 'assets', 'consent-manager.js'), 'utf8');
      assert.ok(onCm.includes('var CLICK_ID_CAPTURE = true; // cd1-build:click-id-capture'));
      assert.match(fs.readFileSync(path.join(base, 'on', 'privacy-policy.html'), 'utf8'), /2026-12-privacy-v3/);

      assert.throws(() => buildPublicDist(path.join(base, 'bad'), { env: { CD1_AD_ATTRIBUTION_CLICK_IDS: 'on' }, now: NOW }), /must be set/);
    } finally {
      fs.rmSync(base, { recursive: true, force: true });
    }
  });
});

// ── Browser: consent versions ────────────────────────────────────────────────
function boot({ on, consent, gpc = false }) {
  const dom = new JSDOM('<!doctype html><html><body><main>x</main></body></html>', {
    url: 'https://cardetail1.com/', runScripts: 'outside-only', pretendToBeVisual: true,
  });
  const w = dom.window;
  if (gpc) Object.defineProperty(w.navigator, 'globalPrivacyControl', { value: true, configurable: true });
  if (consent) w.localStorage.setItem('cd1_consent_v1', JSON.stringify(consent));
  w.eval(B.renderConsentManager(cmSrc, on));
  return w;
}
const decided = (over) => ({ necessary: true, analytics: false, marketing: false, decided: true, updatedAt: '2026-12-20T12:00:00.000Z', ...over });
const pick = (c) => ({ version: c.version, analytics: c.analytics, marketing: c.marketing, decided: c.decided, needsRenewal: c.needsRenewal === true });

describe('consent V3: renew only Marketing', () => {
  it('switch on: the browser version is V3; V1 and V2 are previous', () => {
    const w = boot({ on: true });
    assert.equal(w.Cardetail1Consent.VERSION, V3);
    assert.deepEqual([...w.Cardetail1Consent.PREVIOUS_VERSIONS], [V1, V2]);
    assert.equal(w.Cardetail1Consent.CLICK_ID_CAPTURE, true);
  });

  it('V2 "Accept all": Analytics kept, Marketing off until chosen again, banner asks again', () => {
    const c = boot({ on: true, consent: decided({ version: V2, analytics: true, marketing: true }) }).Cardetail1Consent.getConsent();
    assert.deepEqual(pick(c), { version: V3, analytics: true, marketing: false, decided: false, needsRenewal: true });
  });

  it('V2 Marketing without Analytics: still asked again, nothing turned on', () => {
    const c = boot({ on: true, consent: decided({ version: V2, marketing: true }) }).Cardetail1Consent.getConsent();
    assert.deepEqual(pick(c), { version: V3, analytics: false, marketing: false, decided: false, needsRenewal: true });
  });

  it('V2 refusal stays decided: no banner, nothing turned on', () => {
    const c = boot({ on: true, consent: decided({ version: V2 }) }).Cardetail1Consent.getConsent();
    assert.deepEqual(pick(c), { version: V3, analytics: false, marketing: false, decided: true, needsRenewal: false });
  });

  it('V2 "Analytics only" stays decided with Analytics on', () => {
    const c = boot({ on: true, consent: decided({ version: V2, analytics: true }) }).Cardetail1Consent.getConsent();
    assert.deepEqual(pick(c), { version: V3, analytics: true, marketing: false, decided: true, needsRenewal: false });
  });

  it('renewal keeps the original 12-month clock', () => {
    const c = boot({ on: true, consent: decided({ version: V2, analytics: true }) }).Cardetail1Consent.getConsent();
    assert.equal(c.updatedAt, '2026-12-20T12:00:00.000Z');
  });

  it('a V3 choice is used as stored', () => {
    const c = boot({ on: true, consent: decided({ version: V3, analytics: true, marketing: true }) }).Cardetail1Consent.getConsent();
    assert.deepEqual(pick(c), { version: V3, analytics: true, marketing: true, decided: true, needsRenewal: false });
  });

  it('a new V3 choice is saved as V3', () => {
    const w = boot({ on: true, consent: decided({ version: V2, analytics: true, marketing: true }) });
    w.Cardetail1Consent.saveConsent({ analytics: true, marketing: true });
    assert.equal(JSON.parse(w.localStorage.getItem('cd1_consent_v1')).version, V3);
    assert.equal(w.Cardetail1Consent.getConsent().marketing, true);
  });

  it('GPC keeps Marketing off under V3', () => {
    const c = boot({ on: true, gpc: true, consent: decided({ version: V3, analytics: true, marketing: true }) }).Cardetail1Consent.getConsent();
    assert.equal(c.marketing, false);
    assert.equal(c.analytics, true);
  });
});

describe('consent V3: rollback (switch turned off again)', () => {
  it('switch off: the browser stays on V2 exactly as published today', () => {
    const w = boot({ on: false });
    assert.equal(w.Cardetail1Consent.VERSION, V2);
    assert.deepEqual([...w.Cardetail1Consent.PREVIOUS_VERSIONS], [V1]);
    assert.deepEqual([...w.Cardetail1Consent.NEWER_VERSIONS], [V3]);
  });

  it('a V3 choice is kept after rollback: no banner for everybody, refusals stay refusals', () => {
    for (const choice of [
      { analytics: true, marketing: true },
      { analytics: true, marketing: false },
      { analytics: false, marketing: false },
    ]) {
      const c = boot({ on: false, consent: decided({ version: V3, ...choice }) }).Cardetail1Consent.getConsent();
      assert.deepEqual(pick(c), { version: V2, ...choice, decided: true, needsRenewal: false }, JSON.stringify(choice));
    }
  });

  it('V2 choices behave as today with the switch off', () => {
    const c = boot({ on: false, consent: decided({ version: V2, analytics: true, marketing: true }) }).Cardetail1Consent.getConsent();
    assert.deepEqual(pick(c), { version: V2, analytics: true, marketing: true, decided: true, needsRenewal: false });
  });

  it('a choice saved during rollback (V2) is asked again when the switch comes back on', () => {
    const c = boot({ on: true, consent: decided({ version: V2, analytics: true, marketing: true }) }).Cardetail1Consent.getConsent();
    assert.equal(c.needsRenewal, true);
  });

  it('an unknown future version is not trusted', () => {
    const c = boot({ on: false, consent: decided({ version: '2027-09-privacy-v9', marketing: true }) }).Cardetail1Consent.getConsent();
    assert.deepEqual([c.decided, c.marketing], [false, false]);
  });
});

// ── Server: consent version and GPC ──────────────────────────────────────────
const rawAttr = (consent, over = {}) => ({
  consent,
  utm_source: 'google', utm_medium: 'cpc', utm_campaign: 'cd1-p1-hudson',
  gclid: GCLID,
  first_seen_at: '2027-01-15T14:00:00Z', last_seen_at: '2027-01-15T14:30:00Z',
  landing_page: '/hudson-county-hub',
  last_touch: { utm_source: 'google', utm_medium: 'cpc', utm_campaign: 'cd1-p1-hudson', gclid: GCLID, landing_page: '/hudson-county-hub', seen_at: '2027-01-15T14:30:00Z' },
  ...over,
});

describe('server: click IDs only under V3 Marketing, never with GPC', () => {
  it('V3 Marketing with the switch on: click ID saved', () => {
    const r = attr.sanitizeBookingAttribution(rawAttr({ analytics: true, marketing: true, version: V3 }), { now: NOW });
    assert.equal(r.gclid, GCLID);
    assert.equal(r.lastTouch.gclid, GCLID);
  });

  it('V2 Marketing: campaign tags kept, no click ID (must renew first)', () => {
    const r = attr.sanitizeBookingAttribution(rawAttr({ analytics: true, marketing: true, version: V2 }), { now: NOW });
    assert.equal(r.gclid, null);
    assert.equal(r.lastTouch.gclid, null);
    assert.equal(r.utm_campaign, 'cd1-p1-hudson');
    assert.equal(r.consent.version, V2);
  });

  it('V3 with the switch off: no click ID', () => {
    const r = attr.sanitizeBookingAttribution(rawAttr({ analytics: true, marketing: true, version: V3 }), { now: NOW, storeClickIds: false });
    assert.equal(r.gclid, null);
  });

  it('V3 Analytics after rollback is still accepted for campaign tags', () => {
    const r = attr.sanitizeBookingAttribution(rawAttr({ analytics: true, marketing: false, version: V3 }), { now: NOW, storeClickIds: false });
    assert.equal(r.utm_campaign, 'cd1-p1-hudson');
    assert.equal(r.gclid, null);
  });

  it('GPC reported by the browser: no click ID', () => {
    const r = attr.sanitizeBookingAttribution(rawAttr({ analytics: true, marketing: true, version: V3, gpc: true }), { now: NOW });
    assert.equal(r.gclid, null);
    assert.equal(r.consent.gpc, true);
  });

  it('Sec-GPC header: no click ID even when the browser says Marketing', () => {
    const env = { CD1_AD_ATTRIBUTION_CAPTURE: 'on', CD1_AD_ATTRIBUTION_CLICK_IDS: 'on' };
    for (const headers of [{ 'sec-gpc': '1' }, { 'Sec-GPC': '1' }, { 'SEC-GPC': ' 1 ' }]) {
      const r = attr.takeBookingAttribution({ adAttribution: rawAttr({ analytics: true, marketing: true, version: V3 }) }, { env, now: NOW, headers });
      assert.equal(r.gclid, null, JSON.stringify(headers));
      assert.equal(r.lastTouch.gclid, null);
      assert.equal(r.consent.gpc, true);
      assert.equal(r.consent.marketing, false);
      assert.equal(r.consent.adUserData, 'denied');
    }
  });

  it('no or other Sec-GPC value: click ID saved', () => {
    const env = { CD1_AD_ATTRIBUTION_CAPTURE: 'on', CD1_AD_ATTRIBUTION_CLICK_IDS: 'on' };
    for (const headers of [null, {}, { 'sec-gpc': '0' }, { 'x-other': '1' }]) {
      const r = attr.takeBookingAttribution({ adAttribution: rawAttr({ analytics: true, marketing: true, version: V3 }) }, { env, now: NOW, headers });
      assert.equal(r.gclid, GCLID, JSON.stringify(headers));
    }
  });

  it('submit-booking passes the request headers to the attribution hook', () => {
    const src = read('netlify/functions/submit-booking.js');
    assert.ok(src.includes('takeBookingAttribution(b, { headers: event.headers })'));
  });
});

// ── Restore guard ────────────────────────────────────────────────────────────
function bookingWithClickIds(over = {}) {
  const adAttribution = attr.sanitizeBookingAttribution(rawAttr({ analytics: true, marketing: true, version: V3 }), { now: NOW });
  return { id: 'bk_restore_1', status: 'Confirmed', customerName: 'Test', adAttribution: { ...adAttribution, ...over } };
}

describe('restore never brings click IDs back', () => {
  it('scrubValue removes every click ID and keeps campaign tags', () => {
    const doc = bookingWithClickIds();
    const out = Scrub.scrubValue(Buffer.from(JSON.stringify(doc)), { now: NOW });
    const parsed = JSON.parse(out.toString('utf8'));
    assert.ok(!out.toString('utf8').includes(GCLID));
    assert.equal(parsed.adAttribution.utm_campaign, 'cd1-p1-hudson');
    assert.equal(parsed.adAttribution.clickIdsPurgeReason, 'restored_from_backup');
    assert.equal(parsed.adAttribution.clickIdsPurgedAt, NOW.toISOString());
    assert.equal(parsed.status, 'Confirmed');
    assert.equal(parsed.customerName, 'Test');
  });

  it('values without click IDs, and non-JSON values, are left untouched', () => {
    assert.equal(Scrub.scrubValue(Buffer.from(JSON.stringify({ id: 'x', adAttribution: { utm_source: 'google' } }))), null);
    assert.equal(Scrub.scrubValue(Buffer.from(JSON.stringify({ id: 'x' }))), null);
    assert.equal(Scrub.scrubValue(Buffer.from('not json')), null);
    assert.equal(Scrub.scrubValue(Buffer.from('{broken')), null);
    assert.equal(Scrub.scrubValue(Buffer.from([0x00, 0x01, 0x02])), null);
  });

  it('matches the server rules (click ID keys and resulting class)', () => {
    assert.deepEqual([...Scrub.CLICK_ID_KEYS], [...attr.CLICK_ID_KEYS]);
    const cases = [
      bookingWithClickIds().adAttribution,
      { ...bookingWithClickIds().adAttribution, lastTouch: { gclid: GCLID } },
      { ...bookingWithClickIds().adAttribution, lastTouch: null, utm_source: null, utm_medium: null, utm_campaign: null },
    ];
    for (const a of cases) {
      const viaScrub = JSON.parse(Scrub.scrubValue(Buffer.from(JSON.stringify({ adAttribution: a })), { now: NOW }).toString()).adAttribution;
      const viaServer = attr.stripClickIdsForRestore(a, { now: NOW });
      assert.equal(viaScrub.attributionClass, viaServer.attributionClass);
      assert.equal(attr.anyStoredClickId(viaScrub), false);
    }
  });

  it('Core.restore applies the guard in dry runs and real writes', async () => {
    const rows = [
      { k: 'bk_restore_1', m: {}, d: Buffer.from(JSON.stringify(bookingWithClickIds())).toString('base64') },
      { k: 'bk_plain', m: {}, d: Buffer.from(JSON.stringify({ id: 'bk_plain' })).toString('base64') },
    ];
    const written = new Map();
    const storeFor = () => ({
      async getMetadata() { return null; },
      async set(k, ab) { written.set(k, Buffer.from(ab).toString('utf8')); return { modified: true }; },
    });
    const transform = (_s, _k, buf) => Scrub.scrubValue(buf, { now: NOW });
    const dry = await Core.restore({ entries: { 'cd1-bookings': rows }, storeFor, transform });
    assert.equal(dry['cd1-bookings'].transformed, 1);
    assert.equal(written.size, 0);
    const real = await Core.restore({ entries: { 'cd1-bookings': rows }, storeFor, dryRun: false, transform });
    assert.equal(real['cd1-bookings'].transformed, 1);
    assert.ok(!written.get('bk_restore_1').includes(GCLID));
    assert.equal(written.get('bk_plain'), JSON.stringify({ id: 'bk_plain' }));
  });

  it('the restore command always passes the guard', () => {
    const src = read('scripts/blob-backup.js');
    assert.ok(src.includes("require('./lib/restore-click-id-scrub')"));
    assert.ok(src.includes('transform: (_store, _key, buf) => scrubValue(buf, { now })'));
  });
});

// ── Non-admin exposure ───────────────────────────────────────────────────────
function syntheticBooking() {
  const a = bookingWithClickIds().adAttribution;
  return {
    id: 'bk_expose_1', bookingId: 'bk_expose_1', status: 'Confirmed', bookingVersion: 3,
    customerName: 'Synthetic Customer', customerFirstName: 'Synthetic', phone: '5550000000', email: 'synthetic@example.test',
    address: '1 Test St', city: 'Hoboken', state: 'NJ', zip: '07030',
    date: '2027-01-20', startTime: '10:00', time: '10:00 AM', service: 'Full Detail', vehicleType: 'sedan',
    amount: 199, totalAmount: 199, assignedTechId: 'tech_1', techId: 'tech_1',
    vehicles: [{ id: 'v1', type: 'sedan', make: 'Test', model: 'Car' }],
    adAttribution: a,
    gclid: GCLID,
    utm_source: 'google',
  };
}
const leaks = (value) => {
  const s = JSON.stringify(value === undefined ? null : value);
  return s.includes(GCLID) || /"(gclid|gbraid|wbraid|adAttribution)"/.test(s);
};

describe('non-admin interfaces never expose click IDs', () => {
  const probes = [
    ['customer portal', () => require('../netlify/lib/ops-schema').projectBookingForCustomer(syntheticBooking())],
    ['technician job', () => require('../netlify/lib/ops-workflow').projectJobForTech(syntheticBooking())],
    ['technician job (redacted)', () => require('../netlify/lib/tech-dispatch-privacy').redactTechJob(
      require('../netlify/lib/ops-workflow').projectJobForTech(syntheticBooking()), { level: 'full' })],
    ['quick ops booking', () => require('../netlify/lib/tech-quick-ops-view').projectTechQuickOpsBooking(syntheticBooking(), null, { nowMs: NOW.getTime() })],
    ['quick ops job sheet', () => require('../netlify/lib/quick-ops-job-sheet').projectJobSheet(syntheticBooking())],
    ['customer request item', () => require('../netlify/lib/booking-request-groups').projectRequestItem(syntheticBooking(), { nowMs: NOW.getTime() })],
    ['customer offer', () => require('../netlify/lib/appointment-offers').projectOfferForCustomer(
      { id: 'off_1', bookingId: 'bk_expose_1', status: 'awaiting', terms: { priceCents: 19900 }, original: { date: '2027-01-20', startTime: '10:00' }, proposed: { date: '2027-01-21', startTime: '11:00' }, expiresAt: '2027-01-16T00:00:00Z' }, syntheticBooking(), NOW.getTime())],
  ];
  for (const [label, run] of probes) {
    it(label, () => {
      const out = run(); // a probe that throws fails: it must really project the booking
      assert.ok(out && typeof out === 'object' && Object.keys(out).length > 3, `${label}: empty projection`);
      assert.equal(leaks(out), false, `${label} exposes a click ID`);
    });
  }

  it('booking checkout responses use an explicit field list (no booking spread)', () => {
    const src = read('netlify/functions/submit-booking.js');
    const start = src.indexOf('function confirmedBookingResponse');
    assert.ok(start > 0);
    const body = src.slice(start, src.indexOf('\nasync function respondIfSpanConfirmed', start));
    assert.doesNotMatch(body, /\.\.\.(booking|b|existing|current|prior)\b/);
    assert.doesNotMatch(body, /adAttribution|gclid/);
  });

  it('only allowlisted non-admin functions touch stored attribution', () => {
    const allowed = new Set(['submit-booking.js', 'attribution-retention-purge.js']);
    const dir = path.join(ROOT, 'netlify', 'functions');
    const offenders = fs.readdirSync(dir)
      .filter((f) => f.endsWith('.js') && !f.startsWith('admin') && !allowed.has(f))
      .filter((f) => /adAttribution|\bgclid\b|\bgbraid\b|\bwbraid\b/.test(fs.readFileSync(path.join(dir, f), 'utf8')));
    assert.deepEqual(offenders, []);
  });

  it('click IDs are never written to logs by the attribution code', () => {
    for (const rel of ['netlify/lib/ad-attribution.js', 'netlify/lib/attribution-retention.js',
      'netlify/functions/attribution-retention-purge.js', 'scripts/lib/restore-click-id-scrub.js']) {
      const src = read(rel);
      const logs = src.match(/console\.(log|info|warn|error)\([^;]*;/g) || [];
      for (const line of logs) assert.doesNotMatch(line, /gclid|gbraid|wbraid|adAttribution\b(?!\.)|raw\b/, `${rel}: ${line}`);
    }
  });

  it('first-party analytics events drop click IDs', () => {
    const schema = require('../netlify/lib/revenue-event-schema');
    for (const k of ['gclid', 'gbraid', 'wbraid']) assert.ok(schema.PII_PROPERTY_KEYS.includes(k), k);
  });
});
