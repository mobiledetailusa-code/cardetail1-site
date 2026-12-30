'use strict';

/**
 * Privacy & Consent V2 — consent version and migration, expiry, Privacy
 * choices, Consent Mode v2 signals, withdrawal and identifier removal, browser
 * click-ID expiry (90 days), booking click-ID retention (120 days), server
 * consent-version gate, and Privacy Policy disclosures.
 */
const { describe, it, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { JSDOM } = require('jsdom');

const ROOT = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

const attr = require('../netlify/lib/ad-attribution');
const gx = require('../netlify/lib/google-ads-export');
const ce = require('../netlify/lib/commercial-events');
const admin = require('../netlify/functions/admin-ads-attribution');

const V2 = '2026-12-privacy-v2';
const V1 = '2026-07-revops-v1';
// V3: the consent version published while click IDs are saved (tests/privacy-click-id-v3.test.js).
const V3 = '2026-12-privacy-v3';
const DAY = 24 * 60 * 60 * 1000;
const GCLID = 'Cj0KCQiA_privacy-test_0123456789';

function boot({ consent, attrRecord, cookies = [], html, url = 'https://cardetail1.com/hudson-county-hub', withRevenue = true, gpc = false, carry = null, fetches = null } = {}) {
  const dom = new JSDOM(html || '<!doctype html><html><body><main>page</main><footer id="f">footer</footer></body></html>', {
    url,
    runScripts: 'outside-only',
    pretendToBeVisual: true,
  });
  const w = dom.window;
  if (gpc) Object.defineProperty(w.navigator, 'globalPrivacyControl', { value: true, configurable: true });
  w.fetch = (u, o) => {
    if (fetches) fetches.push({ url: String(u), body: o && o.body ? JSON.parse(o.body) : null });
    return Promise.resolve({ ok: true, status: 200, headers: { get() { return null; } }, json: async () => ({ ok: true }) });
  };
  if (carry) {
    Object.keys(carry.local).forEach((k) => w.localStorage.setItem(k, carry.local[k]));
    carry.cookies.forEach((c) => { w.document.cookie = `${c}; path=/`; });
  }
  cookies.forEach((c) => { w.document.cookie = `${c}; path=/`; });
  if (consent) w.localStorage.setItem('cd1_consent_v1', JSON.stringify(consent));
  if (attrRecord) w.localStorage.setItem('cd1_rev_attr', JSON.stringify(attrRecord));
  const events = [];
  w.document.addEventListener('cd1:consent-changed', (e) => events.push(e.detail));
  w.eval(read('assets/consent-manager.js'));
  if (withRevenue) w.eval(read('assets/revenue-events.js'));
  if (w.document.readyState === 'loading') w.document.dispatchEvent(new w.Event('DOMContentLoaded'));
  const cookieNames = () => w.document.cookie.split(';').map((p) => p.split('=')[0].trim()).filter(Boolean);
  // Browser state to carry into a new page (simulated reload).
  const persist = () => ({
    local: Object.fromEntries(Object.keys(w.localStorage).map((k) => [k, w.localStorage.getItem(k)])),
    cookies: w.document.cookie.split(';').map((p) => p.trim()).filter(Boolean),
  });
  return { w, events, cookieNames, persist };
}

const record = (over = {}) => ({ version: V2, necessary: true, analytics: false, marketing: false, decided: true, updatedAt: new Date().toISOString(), ...over });
const consentCalls = (w) => (w.dataLayer || []).filter((x) => x && x[0] === 'consent').map((x) => [x[1], { ...x[2] }]);

describe('consent record: version, migration and expiry', () => {
  it('first visit: nothing optional, banner shown with a policy link', () => {
    const { w } = boot();
    const c = w.Cardetail1Consent.getConsent();
    assert.deepEqual([c.version, c.analytics, c.marketing, c.decided], [V2, false, false, false]);
    w.Cardetail1Consent.renderBanner();
    const banner = w.document.getElementById('cd1-consent-banner');
    assert.ok(banner);
    assert.ok(banner.querySelector('a[href="/privacy-policy"]'));
    assert.match(banner.textContent, /saving the ad click ID with your booking/);
    assert.equal(banner.querySelectorAll('button[aria-pressed="true"]').length, 0, 'nothing preselected');
  });

  it('v1 with Marketing accepted: Marketing off until renewed, banner asks again', () => {
    const { w } = boot({ consent: record({ version: V1, analytics: true, marketing: true }) });
    const c = w.Cardetail1Consent.getConsent();
    assert.deepEqual([c.analytics, c.marketing, c.decided, c.needsRenewal], [true, false, false, true]);
    w.Cardetail1Consent.renderBanner();
    assert.match(w.document.getElementById('cd1-consent-banner').textContent, /We updated our privacy choices/);
  });

  it('v1 decline and v1 analytics-only stay valid without a new banner', () => {
    for (const old of [record({ version: V1 }), record({ version: V1, analytics: true })]) {
      const { w } = boot({ consent: old });
      const c = w.Cardetail1Consent.getConsent();
      assert.equal(c.decided, true);
      assert.equal(c.marketing, false);
      assert.equal(c.analytics, old.analytics);
      w.Cardetail1Consent.renderBanner();
      assert.equal(w.document.getElementById('cd1-consent-banner'), null);
    }
  });

  it('a choice older than 12 months expires; unknown versions and junk are ignored', () => {
    const expired = boot({ consent: record({ analytics: true, marketing: true, updatedAt: new Date(Date.now() - 366 * DAY).toISOString() }) }).w;
    const c = expired.Cardetail1Consent.getConsent();
    assert.deepEqual([c.analytics, c.marketing, c.decided, c.expired], [false, false, false, true]);
    const unknown = boot({ consent: record({ version: '2099-x', marketing: true }) }).w.Cardetail1Consent.getConsent();
    assert.deepEqual([unknown.marketing, unknown.decided], [false, false]);
    const { w } = boot();
    w.localStorage.setItem('cd1_consent_v1', '{not json');
    assert.equal(w.Cardetail1Consent.getConsent().decided, false);
  });

  it('accept saves the current version and booleans only', () => {
    const { w, events } = boot();
    w.Cardetail1Consent.renderBanner();
    w.document.querySelector('#cd1-consent-banner [data-consent="accept"]').click();
    const saved = JSON.parse(w.localStorage.getItem('cd1_consent_v1'));
    assert.deepEqual([saved.version, saved.analytics, saved.marketing, saved.decided], [V2, true, true, true]);
    assert.equal(events.at(-1).marketing, true);
    assert.equal(w.document.getElementById('cd1-consent-banner'), null);
  });
});

describe('Privacy choices entry point', () => {
  it('adds one permanent control to the footer and reopens the choices with the current state', () => {
    const { w } = boot({ consent: record({ analytics: true }) });
    const ctl = w.document.querySelectorAll('[data-cd1-privacy-choices]');
    assert.equal(ctl.length, 1);
    assert.equal(ctl[0].closest('footer').id, 'f');
    ctl[0].click();
    const banner = w.document.getElementById('cd1-consent-banner');
    assert.ok(banner, 'opens even though a choice exists');
    assert.equal(banner.querySelector('[aria-pressed="true"]').getAttribute('data-consent'), 'analytics');
    w.eval(read('assets/consent-manager.js'));
    assert.equal(w.document.querySelectorAll('[data-cd1-privacy-choices]').length, 1, 'never duplicated');
  });

  it('opens from #privacy-choices links and on the policy page hash', () => {
    const { w } = boot({ consent: record(), html: '<!doctype html><html><body><a id="l" href="/privacy-policy#privacy-choices">x</a></body></html>' });
    w.document.getElementById('l').click();
    assert.ok(w.document.getElementById('cd1-consent-banner'));
    const policy = boot({ consent: record(), html: read('privacy-policy.html'), url: 'https://cardetail1.com/privacy-policy#privacy-choices', withRevenue: false }).w;
    assert.ok(policy.document.getElementById('cd1-consent-banner'), 'hash opens the choices');
    assert.equal(policy.document.querySelectorAll('[data-cd1-privacy-choices]').length, 0, 'policy page uses its own button');
  });
});

describe('Consent Mode v2 signals', () => {
  it('defaults everything to denied, then follows Analytics and Marketing separately', () => {
    const { w } = boot();
    w.Cardetail1Revenue.initAdapters();
    let calls = consentCalls(w);
    assert.deepEqual(calls[0], ['default', { ad_storage: 'denied', ad_user_data: 'denied', ad_personalization: 'denied', analytics_storage: 'denied', wait_for_update: 500 }]);
    assert.deepEqual(calls.at(-1)[1], { ad_storage: 'denied', ad_user_data: 'denied', ad_personalization: 'denied', analytics_storage: 'denied' });
    w.Cardetail1Consent.saveConsent({ analytics: true, marketing: false });
    calls = consentCalls(w);
    assert.deepEqual(calls.at(-1)[1], { ad_storage: 'denied', ad_user_data: 'denied', ad_personalization: 'denied', analytics_storage: 'granted' });
    w.Cardetail1Consent.saveConsent({ analytics: true, marketing: true });
    assert.deepEqual(consentCalls(w).at(-1)[1], { ad_storage: 'granted', ad_user_data: 'granted', ad_personalization: 'granted', analytics_storage: 'granted' });
    w.Cardetail1Consent.saveConsent({ analytics: false, marketing: false });
    assert.deepEqual(consentCalls(w).at(-1)[1], { ad_storage: 'denied', ad_user_data: 'denied', ad_personalization: 'denied', analytics_storage: 'denied' });
  });

  it('migrated v1 Marketing is reported to Google as denied', () => {
    const { w } = boot({ consent: record({ version: V1, analytics: true, marketing: true }) });
    w.Cardetail1Revenue.initAdapters();
    assert.deepEqual(consentCalls(w).at(-1)[1], { ad_storage: 'denied', ad_user_data: 'denied', ad_personalization: 'denied', analytics_storage: 'granted' });
  });

  it('does not load GA4, GTM or Clarity without Analytics consent', () => {
    const { w } = boot();
    w.CD1_GA4_MEASUREMENT_ID = 'G-TEST12345';
    w.CD1_GTM_CONTAINER_ID = 'GTM-TEST';
    w.CD1_CLARITY_PROJECT_ID = 'clarity1';
    w.Cardetail1Revenue.initAdapters();
    const srcs = [...w.document.querySelectorAll('script[src]')].map((s) => s.src);
    assert.ok(!srcs.some((s) => /gtm\.js|clarity\.ms|id=G-/.test(s)), srcs.join(' '));
  });
});

describe('withdrawal removes identifiers', () => {
  const COOKIES = ['_gcl_au=1.1.1', '_gcl_aw=GCL.1.x', '_ga=GA1.1.2', '_ga_FBJ6NLD5GJ=GS1', '_clck=abc', 'cd1_keep=1'];

  it('withdrawing Marketing deletes Ads cookies and stored click IDs, keeps Analytics cookies', () => {
    const { w, cookieNames } = boot({
      consent: record({ analytics: true, marketing: true }),
      cookies: COOKIES,
      attrRecord: { gclid: GCLID, click_ids_at: new Date().toISOString(), last_touch: { gclid: GCLID, seen_at: new Date().toISOString(), utm_source: 'google' }, first_touch: { gclid: GCLID } },
    });
    assert.ok(cookieNames().includes('_gcl_au'));
    w.Cardetail1Consent.saveConsent({ analytics: true, marketing: false });
    const names = cookieNames();
    assert.ok(!names.some((n) => n.startsWith('_gcl_')), names.join(','));
    assert.ok(names.includes('_ga') && names.includes('cd1_keep'));
    assert.doesNotMatch(w.localStorage.getItem('cd1_rev_attr'), /Cj0KCQiA_privacy/);
  });

  it('withdrawing Analytics deletes GA4 and Clarity cookies and tells Clarity', () => {
    const { w, cookieNames } = boot({ consent: record({ analytics: true, marketing: true }), cookies: COOKIES });
    const clarityCalls = [];
    w.clarity = (...args) => clarityCalls.push(args);
    w.Cardetail1Consent.saveConsent({ analytics: false, marketing: true });
    const names = cookieNames();
    assert.ok(!names.some((n) => /^(_ga|_clck)/.test(n)), names.join(','));
    assert.ok(names.includes('_gcl_au'));
    assert.equal(JSON.stringify(clarityCalls), JSON.stringify([['consentv2', { ad_Storage: 'granted', analytics_Storage: 'denied' }], ['consent', false]]));
  });

  it('enforces on page load: expired or not-renewed consent leaves no ad identifiers', () => {
    const { cookieNames } = boot({ consent: record({ version: V1, analytics: true, marketing: true }), cookies: COOKIES });
    const names = cookieNames();
    assert.ok(!names.some((n) => n.startsWith('_gcl_')));
    assert.ok(names.includes('_ga'), 'v1 Analytics stays valid');
  });
});

describe('browser click-ID expiry (90 days) and booking snapshot', () => {
  const at = (daysAgo) => new Date(Date.now() - daysAgo * DAY).toISOString();
  const withClick = (daysAgo, extra = {}) => ({
    utm_source: 'google', utm_medium: 'cpc', utm_campaign: 'cd1-p1-hudson', gclid: GCLID,
    first_seen_at: at(daysAgo), last_seen_at: at(1),
    last_touch: { utm_source: 'google', utm_medium: 'cpc', utm_campaign: 'cd1-p1-hudson', gclid: GCLID, seen_at: at(daysAgo) },
    first_touch: { gclid: GCLID, first_seen_at: at(daysAgo) },
    ...extra,
  });

  it('keeps click IDs inside 90 days and sends the consent version', () => {
    const { w } = boot({ consent: record({ marketing: true }), attrRecord: withClick(30, { click_ids_at: at(30) }) });
    const snap = w.Cardetail1Revenue.getBookingAttribution();
    assert.equal(snap.gclid, GCLID);
    assert.equal(snap.consent.version, V2);
    assert.equal(snap.consent.marketing, true);
  });

  it('removes click IDs older than 90 days, also for records written before click_ids_at existed', () => {
    for (const rec of [withClick(95, { click_ids_at: at(95) }), withClick(95)]) {
      const { w } = boot({ consent: record({ marketing: true }), attrRecord: rec });
      const snap = w.Cardetail1Revenue.getBookingAttribution();
      assert.equal(snap.gclid, null);
      assert.equal(snap.last_touch.gclid, null);
      assert.equal(snap.utm_campaign, 'cd1-p1-hudson', 'campaign tags stay');
      assert.doesNotMatch(w.localStorage.getItem('cd1_rev_attr'), /Cj0KCQiA_privacy/, 'storage scrubbed too');
    }
  });

  it('a new ad click restarts the 90-day clock', () => {
    const { w } = boot({
      consent: record({ marketing: true }),
      attrRecord: withClick(95, { click_ids_at: at(95) }),
      url: `https://cardetail1.com/hudson-county-hub?gclid=${GCLID}NEW&utm_source=google&utm_medium=cpc&utm_campaign=cd1-p1-hudson`,
    });
    w.Cardetail1Revenue.captureAttribution();
    const stored = JSON.parse(w.localStorage.getItem('cd1_rev_attr'));
    assert.equal(stored.gclid, `${GCLID}NEW`);
    assert.ok(Date.now() - Date.parse(stored.click_ids_at) < 60 * 1000);
  });
});

describe('server: consent version gate and 120-day booking retention', () => {
  const NOW = new Date('2026-12-03T15:00:00.000Z');
  const raw = (consent) => ({
    utm_source: 'google', utm_medium: 'cpc', utm_campaign: 'cd1-p1-hudson', gclid: GCLID,
    last_touch: { utm_source: 'google', utm_medium: 'cpc', utm_campaign: 'cd1-p1-hudson', gclid: GCLID, seen_at: '2026-11-20T10:00:00Z' },
    consent,
  });

  it('accepts click IDs only with Marketing under the disclosed consent version', () => {
    assert.equal(attr.sanitizeBookingAttribution(raw({ marketing: true, version: V3 }), { now: NOW }).gclid, GCLID);
    // V2 Marketing was given while saving was "not in use yet": campaign tags only.
    const v2 = attr.sanitizeBookingAttribution(raw({ marketing: true, version: V2 }), { now: NOW });
    assert.equal(v2.gclid, null);
    assert.equal(v2.utm_campaign, 'cd1-p1-hudson');
    for (const c of [{ marketing: true, version: V1 }, { marketing: true }, { marketing: true, version: 123 }, { marketing: false, version: V2 }, { analytics: true, marketing: true, version: V1 }]) {
      assert.equal(attr.sanitizeBookingAttribution(raw(c), { now: NOW }), null, JSON.stringify(c));
    }
    const analyticsOnly = attr.sanitizeBookingAttribution(raw({ analytics: true, marketing: false, version: V2 }), { now: NOW });
    assert.equal(analyticsOnly.gclid, null);
    assert.equal(analyticsOnly.utm_campaign, 'cd1-p1-hudson');
    const gpc = attr.sanitizeBookingAttribution(raw({ analytics: true, marketing: true, version: V3, gpc: true }), { now: NOW });
    assert.equal(gpc.gclid, null, 'GPC drops click IDs server-side');
    assert.equal(gpc.consent.adUserData, 'denied');
  });

  it('never exports booking click IDs older than 120 days and can purge them', () => {
    const rec = attr.sanitizeBookingAttribution(raw({ marketing: true, version: V3 }), { now: new Date('2026-07-01T00:00:00Z') });
    const later = new Date('2026-11-01T00:00:00Z'); // 123 days after capture
    assert.equal(attr.clickIdsExpired(rec, { now: later }), true);
    assert.equal(attr.exportableClickId(rec, { now: later }), null);
    const b = { id: 'bk_old', finalizedAt: '2026-07-01T00:00:00Z', adAttribution: rec, eventLog: [{ action: 'booking_confirmed', at: '2026-07-02T00:00:00Z' }] };
    const out = gx.buildDataManagerExport([{ bookingId: b.id, attribution: rec, timeline: ce.deriveCommercialEvents(b) }], { now: later });
    assert.equal(out.conversions.rowCount, 0);
    assert.deepEqual(out.excluded.map((e) => e.reason), ['click_id_retention_expired']);
    const purged = attr.purgeExpiredClickIds(rec, { now: later });
    assert.equal(purged.gclid, null);
    assert.equal(purged.lastTouch.gclid, null);
    assert.equal(purged.utm_campaign, 'cd1-p1-hudson');
    assert.equal(purged.clickIdsPurgedAt, later.toISOString());
    assert.equal(attr.purgeExpiredClickIds(rec, { now: new Date('2026-08-01T00:00:00Z') }), null, 'not yet expired');
  });
});

describe('admin purge_expired_click_ids', () => {
  afterEach(() => admin.__test.setTestDeps(null));
  const NOW = new Date('2026-12-03T15:00:00.000Z');
  const oldRec = attr.sanitizeBookingAttribution({
    gclid: GCLID, last_touch: { gclid: GCLID, utm_source: 'google', seen_at: '2026-07-01T00:00:00Z' }, consent: { marketing: true, version: V3 },
  }, { now: new Date('2026-07-01T00:00:00Z') });
  const freshRec = attr.sanitizeBookingAttribution({
    gclid: GCLID, last_touch: { gclid: GCLID, utm_source: 'google', seen_at: '2026-11-20T00:00:00Z' }, consent: { marketing: true, version: V3 },
  }, { now: new Date('2026-11-20T00:00:00Z') });

  function deps(store, conflictIds = []) {
    return {
      verifyAdmin: async () => ({ ok: true }),
      now: NOW,
      listBookings: async () => Object.values(store),
      getBookingRecord: async (id) => ({ exists: true, booking: { ...store[id], _view: 'normalized' }, raw: JSON.parse(JSON.stringify(store[id])) }),
      commitBooking: async ({ bookingId, expectedBookingVersion, nextAggregate, syncSlots }) => {
        assert.equal(syncSlots, false);
        if (conflictIds.includes(bookingId) || store[bookingId].bookingVersion !== expectedBookingVersion) return { ok: false, error: 'version_conflict', statusCode: 409 };
        store[bookingId] = { ...nextAggregate, bookingVersion: expectedBookingVersion + 1 };
        return { ok: true, bookingVersion: expectedBookingVersion + 1 };
      },
    };
  }
  const post = (body) => admin.handler({ httpMethod: 'POST', headers: {}, body: JSON.stringify(body) });

  it('dry run lists only expired bookings and writes nothing', async () => {
    const store = { a: { id: 'a', bookingVersion: 2, adAttribution: oldRec }, b: { id: 'b', bookingVersion: 1, adAttribution: freshRec } };
    admin.__test.setTestDeps(deps(store));
    const r = JSON.parse((await post({ action: 'purge_expired_click_ids' })).body);
    assert.deepEqual([r.dryRun, r.candidates, r.bookingIds], [true, 1, ['a']]);
    assert.equal(store.a.adAttribution.gclid, GCLID);
  });

  it('purges with version-checked writes, changes only attribution, skips conflicts', async () => {
    const store = {
      a: { id: 'a', bookingVersion: 2, assignedTech: 't1', adAttribution: oldRec },
      c: { id: 'c', bookingVersion: 5, adAttribution: oldRec },
    };
    admin.__test.setTestDeps(deps(store, ['c']));
    const r = JSON.parse((await post({ action: 'purge_expired_click_ids', dryRun: false })).body);
    assert.equal(r.purged, 1);
    assert.deepEqual(r.skipped, [{ bookingId: 'c', reason: 'version_conflict' }]);
    assert.equal(store.a.adAttribution.gclid, null);
    assert.equal(store.a.assignedTech, 't1');
    assert.equal(store.a._view, undefined, 'raw record written');
    assert.equal(store.c.adAttribution.gclid, GCLID);
  });
});

describe('Privacy Policy disclosures', () => {
  const html = read('privacy-policy.html');
  it('discloses the tools, purposes, identifiers and retention actually used', () => {
    for (const re of [
      /Policy version: 2026-12-privacy-v2/,
      /Google Analytics 4/, /Google Ads tag with Google Consent Mode/, /Microsoft Clarity/,
      /advertising click identifier/, /gclid, gbraid or wbraid/,
      /offline conversion import/, /enhanced conversions/i,
      /Enhanced conversions \(email only\)/,/never send your phone number, address or other customer details/, /automatic detection of customer data on our pages is turned off/,
      /up to 90 days after the ad click/, /up to 120 days after the booking request/, /12 months/,
      /We do not sell personal information/, /data-cd1-open-privacy-choices/,
      /cookieless measurement pings/, /IP address, browser type, the page address and the time/, /Global Privacy Control/,
      /Providers in use today:<\/strong> Google Analytics 4/, /Not in use today:<\/strong> Google Tag Manager and Microsoft Clarity/,
      /<em>Not in use yet:<\/em>/, /An automated process runs every day and deletes them/,
      /Necessary \(always on\)\.<\/strong>[^<]*essential service events[^<]*do not include campaign or referral information/,
    ]) assert.match(html, re);
  });

  it('keeps the SMS disclosures and loads no tracking tags', () => {
    assert.match(html, /No mobile information will be shared with third parties or affiliates for marketing, promotional or advertising purposes, including advertising measurement/);
    assert.match(html, /Text messaging originator opt-in data and consent will not be shared with any third parties/);
    assert.match(html, /mailto:admin@cardetail1\.com/);
    assert.match(html, /access to, correction of, or deletion of your personal information/);
    assert.match(html, /deletes them within about 24 hours after the 120 days end/);
    assert.match(html, /advertising click identifier in the page address or referring address is removed \(redacted\)/);
    assert.doesNotMatch(html, /no click identifier, but/);
    assert.match(html, /<script src="assets\/consent-manager\.js"><\/script>/);
    assert.doesNotMatch(html, /revenue-events\.js|googletagmanager|clarity\.ms|gtag\(/);
  });
});

// ── Final review (PR #448): purposes, GPC, reloads, checkout after rejection ──

const sentEvents = (fetches) => fetches
  .filter((f) => /revenue-event/.test(f.url) && f.body)
  .map((f) => f.body);

describe('first-party telemetry by purpose', () => {
  it('without Analytics: no behavioral events, essential events with operational data only', () => {
    const fetches = [];
    const { w } = boot({ consent: record(), fetches, url: 'https://cardetail1.com/hudson-county-hub?utm_source=google&utm_medium=cpc&utm_campaign=x&gclid=' + GCLID });
    assert.equal(w.Cardetail1Revenue.track('page_view', { page_type: 'hub' }), null);
    assert.equal(w.Cardetail1Revenue.track('booking_step_viewed', { booking_step: 'vehicle' }), null);
    const id = w.Cardetail1Revenue.track('booking_submitted', { booking_reference: 'CD1-ABC', booking_step: 'review', utm_source: 'google', household_segment: 'x' });
    assert.equal(typeof id, 'string');
    const sent = sentEvents(fetches);
    assert.deepEqual(sent.map((e) => e.event), ['booking_submitted']);
    const props = sent[0].properties;
    assert.deepEqual(Object.keys(props).sort(), ['anonymous_session_id', 'booking_reference', 'booking_step', 'event_id', 'source_page', 'timestamp']);
    assert.match(sent[0].anonymous_session_id, /^sess_ess_/);
    assert.equal(w.sessionStorage.getItem('cd1_rev_session'), null, 'no stored visit id');
    assert.equal(w.localStorage.getItem('cd1_rev_attr'), null, 'no campaign data stored');
  });

  it('with Analytics: behavioral events with campaign data and the per-tab visit id', () => {
    const fetches = [];
    const { w } = boot({ consent: record({ analytics: true }), fetches, url: 'https://cardetail1.com/hudson-county-hub?utm_source=google&utm_medium=cpc&utm_campaign=x' });
    w.Cardetail1Revenue.track('page_view', { page_type: 'hub' });
    const sent = sentEvents(fetches);
    assert.equal(sent[0].event, 'page_view');
    assert.equal(sent[0].properties.utm_campaign, 'x');
    assert.equal(sent[0].anonymous_session_id, w.sessionStorage.getItem('cd1_rev_session'));
  });

  it('withdrawing Analytics drops queued behavioral events but keeps essential ones', () => {
    const { w } = boot({ consent: record({ analytics: true }) });
    w.fetch = () => new Promise(() => {}); // keep everything pending
    w.Cardetail1Revenue.track('page_view', { page_type: 'hub' });
    w.Cardetail1Revenue.track('booking_submitted', { booking_reference: 'CD1-1' });
    w.Cardetail1Consent.saveConsent({ analytics: false, marketing: false });
    const queued = Object.values(JSON.parse(w.sessionStorage.getItem('cd1_rev_delivery_v2') || w.localStorage.getItem('cd1_rev_delivery_v2')).events).map((e) => e.eventName);
    assert.deepEqual(queued, ['booking_submitted']);
  });
});

describe('Global Privacy Control', () => {
  it('keeps Marketing off, says so, and the stored choice comes back without the signal', () => {
    const on = boot({ consent: record({ analytics: true, marketing: true }), gpc: true });
    const c = on.w.Cardetail1Consent.getConsent();
    assert.deepEqual([c.analytics, c.marketing, c.gpc, c.marketingBlockedByGpc], [true, false, true, true]);
    on.w.Cardetail1Consent.openPreferences();
    assert.match(on.w.document.getElementById('cd1-consent-banner').textContent, /Global Privacy Control signal, so Marketing stays off/);
    const off = boot({ consent: record({ analytics: true, marketing: true }) });
    assert.equal(off.w.Cardetail1Consent.getConsent().marketing, true);
  });

  it('loads no Google Ads tag and sends no Ads pings, and no click IDs reach the booking', () => {
    const { w } = boot({ consent: record({ analytics: true, marketing: true }), gpc: true, url: `https://cardetail1.com/hudson-county-hub?gclid=${GCLID}&utm_source=google` });
    w.Cardetail1Revenue.initAdapters();
    const srcs = [...w.document.querySelectorAll('script[src]')].map((s) => s.src);
    assert.ok(!srcs.some((s) => /gtag\/js\?id=AW-/.test(s)), srcs.join(' '));
    assert.equal(w.Cardetail1Revenue.trackGoogleAdsBookingConversion({ ok: true, bookingCreated: true, transaction_id: 'bk_gpc', approvedFinalAmount: 250 }), false);
    assert.equal((w.dataLayer || []).filter((x) => x && x[0] === 'event' && x[1] === 'conversion').length, 0);
    w.Cardetail1Revenue.captureAttribution();
    const snap = w.Cardetail1Revenue.getBookingAttribution();
    assert.equal(snap.gclid, null);
    assert.equal(snap.consent.gpc, true);
    assert.equal(snap.consent.marketing, false);
    assert.equal(attr.sanitizeBookingAttribution(snap, { now: new Date() }).gclid, null);
  });
});

describe('withdrawal and expiry survive reloads', () => {
  const COOKIES = ['_gcl_au=1.1.1', '_ga=GA1.1.2'];

  it('after withdrawal, a reloaded page keeps identifiers gone and the choice respected', () => {
    const first = boot({ consent: record({ analytics: true, marketing: true }), cookies: COOKIES });
    first.w.Cardetail1Consent.saveConsent({ analytics: false, marketing: false });
    const state = first.persist();
    // Third-party scripts could rewrite cookies before the next load.
    state.cookies.push('_gcl_au=rewritten', '_ga=rewritten');
    const second = boot({ carry: state });
    const names = second.cookieNames();
    assert.ok(!names.some((n) => /^(_gcl_|_ga)/.test(n)), names.join(','));
    const c = second.w.Cardetail1Consent.getConsent();
    assert.deepEqual([c.decided, c.analytics, c.marketing], [true, false, false]);
    second.w.Cardetail1Consent.renderBanner();
    assert.equal(second.w.document.getElementById('cd1-consent-banner'), null, 'no re-prompt after a valid choice');
  });

  it('an expired choice is enforced on reload: identifiers removed and the question asked again', () => {
    const old = record({ analytics: true, marketing: true, updatedAt: new Date(Date.now() - 400 * DAY).toISOString() });
    const { w, cookieNames } = boot({ consent: old, cookies: COOKIES });
    assert.ok(!cookieNames().some((n) => /^(_gcl_|_ga)/.test(n)));
    w.Cardetail1Consent.renderBanner();
    assert.ok(w.document.getElementById('cd1-consent-banner'));
  });
});

describe('checkout after rejecting optional tracking', () => {
  afterEach(() => { delete globalThis.Cardetail1Revenue; });
  const Review = require('../assets/booking-review-runtime.js');

  it('the booking request is sent unchanged, essential events and the cookieless conversion still work', () => {
    const fetches = [];
    const { w } = boot({ consent: record(), fetches, url: `https://cardetail1.com/hudson-county-hub?gclid=${GCLID}&utm_source=google` });
    assert.equal(w.Cardetail1Revenue.getBookingAttribution(), null);
    globalThis.Cardetail1Revenue = w.Cardetail1Revenue;
    const body = { id: 'draft', name: 'x' };
    assert.equal(Review.withAdAttribution(body), body, 'no attribution added');
    assert.equal(typeof w.Cardetail1Revenue.track('booking_submitted', { booking_reference: 'CD1-OK' }), 'string');
    assert.equal(w.Cardetail1Revenue.trackGoogleAdsBookingConversion({ ok: true, bookingCreated: true, transaction_id: 'bk_ok', approvedFinalAmount: 250 }), true);
    assert.ok(sentEvents(fetches).some((e) => e.event === 'booking_submitted'));
  });
});

describe('automatic retention purge', () => {
  const fn = require('../netlify/functions/attribution-retention-purge');
  afterEach(() => fn.__test.setTestDeps(null));
  const NOW = new Date('2026-12-03T15:00:00.000Z');
  const oldRec = attr.sanitizeBookingAttribution({
    gclid: GCLID, last_touch: { gclid: GCLID, utm_source: 'google', seen_at: '2026-07-01T00:00:00Z' }, consent: { marketing: true, version: V3 },
  }, { now: new Date('2026-07-01T00:00:00Z') });

  it('is inert unless capture or the retention gate is on', async () => {
    let listed = 0;
    fn.__test.setTestDeps({ env: {}, ignorePreview: true, io: { listBookings: async () => { listed += 1; return []; } } });
    const r = JSON.parse((await fn.handler()).body);
    assert.deepEqual([r.skipped, r.reason, listed], [true, 'disabled', 0]);
  });

  it('deletes expired click IDs daily when capture is on, attribution only', async () => {
    const store = { a: { id: 'a', bookingVersion: 4, adminNotes: 'keep', adAttribution: oldRec } };
    fn.__test.setTestDeps({
      env: { CD1_AD_ATTRIBUTION_CAPTURE: 'on' },
      ignorePreview: true,
      now: NOW,
      io: {
        listBookings: async () => Object.values(store),
        getBookingRecord: async (id) => ({ exists: true, raw: JSON.parse(JSON.stringify(store[id])) }),
        commitBooking: async ({ bookingId, expectedBookingVersion, nextAggregate, syncSlots }) => {
          assert.equal(syncSlots, false);
          if (store[bookingId].bookingVersion !== expectedBookingVersion) return { ok: false, error: 'version_conflict' };
          store[bookingId] = { ...nextAggregate, bookingVersion: expectedBookingVersion + 1 };
          return { ok: true };
        },
      },
    });
    const r = JSON.parse((await fn.handler()).body);
    assert.equal(r.purged, 1);
    assert.equal(store.a.adAttribution.gclid, null);
    assert.equal(store.a.adminNotes, 'keep');
    const toml = read('netlify.toml');
    assert.match(toml, /\[functions\."attribution-retention-purge"\]\s+schedule = "17 9 \* \* \*"/);
  });
});

describe('visit id without Analytics', () => {
  it('removes a stored visit id on load and never stores a new one', () => {
    const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'https://cardetail1.com/', runScripts: 'outside-only' });
    const w = dom.window;
    w.fetch = () => Promise.resolve({ ok: true, status: 200, headers: { get() { return null; } }, json: async () => ({}) });
    w.sessionStorage.setItem('cd1_rev_session', 'sess_old');
    w.localStorage.setItem('cd1_rev_attr', JSON.stringify({ utm_source: 'google' }));
    w.localStorage.setItem('cd1_consent_v1', JSON.stringify(record()));
    w.eval(read('assets/consent-manager.js'));
    w.eval(read('assets/revenue-events.js'));
    assert.equal(w.sessionStorage.getItem('cd1_rev_session'), null);
    assert.equal(w.localStorage.getItem('cd1_rev_attr'), null);
    const id = w.Cardetail1Revenue.getSessionId();
    assert.match(id, /^sess_ess_/);
    assert.equal(w.sessionStorage.getItem('cd1_rev_session'), null);
  });
});

describe('ads_data_redaction (PR #450)', () => {
  const calls = (w) => (w.dataLayer || []).map((x) => Array.from(x));
  const redactIdx = (c) => c.map((x, i) => (x[0] === 'set' && x[1] === 'ads_data_redaction' && x[2] === true ? i : -1)).filter((i) => i >= 0);
  const firstConfig = (c) => c.findIndex((x) => x[0] === 'config');

  it('is set before the Google tag config on initial denial', () => {
    const { w } = boot({ url: `https://cardetail1.com/hudson-county-hub?gclid=${GCLID}` });
    w.Cardetail1Revenue.initAdapters();
    const c = calls(w);
    const r = redactIdx(c);
    assert.ok(r.length >= 1, 'redaction set');
    assert.ok(firstConfig(c) > r[0], 'redaction precedes config');
    assert.ok(c.findIndex((x) => x[0] === 'consent' && x[1] === 'default') < r[0], 'after the denied default');
  });

  it('is re-asserted on acceptance, withdrawal and after a reload', () => {
    const first = boot();
    first.w.Cardetail1Revenue.initAdapters();
    const before = redactIdx(calls(first.w)).length;
    first.w.Cardetail1Consent.saveConsent({ analytics: true, marketing: true });
    first.w.Cardetail1Consent.saveConsent({ analytics: false, marketing: false });
    assert.ok(redactIdx(calls(first.w)).length >= before + 2, 'set again on each consent change');
    const second = boot({ carry: first.persist() });
    second.w.Cardetail1Revenue.initAdapters();
    const c = calls(second.w);
    assert.ok(redactIdx(c).length >= 1 && firstConfig(c) > redactIdx(c)[0], 'reload: redaction precedes config');
  });

  it('with GPC the Ads tag is not loaded and redaction still applies to any gtag use', () => {
    const { w } = boot({ consent: record({ analytics: true, marketing: true }), gpc: true });
    w.Cardetail1Revenue.initAdapters();
    const srcs = [...w.document.querySelectorAll('script[src]')].map((s) => s.src);
    assert.ok(!srcs.some((s) => /id=AW-/.test(s)));
    const c = calls(w);
    if (c.some((x) => x[0] === 'config')) assert.ok(redactIdx(c).length >= 1 && firstConfig(c) > redactIdx(c)[0]);
  });
});
