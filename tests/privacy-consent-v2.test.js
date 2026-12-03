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
const DAY = 24 * 60 * 60 * 1000;
const GCLID = 'Cj0KCQiA_privacy-test_0123456789';

function boot({ consent, attrRecord, cookies = [], html, url = 'https://cardetail1.com/hudson-county-hub', withRevenue = true } = {}) {
  const dom = new JSDOM(html || '<!doctype html><html><body><main>page</main><footer id="f">footer</footer></body></html>', {
    url,
    runScripts: 'outside-only',
    pretendToBeVisual: true,
  });
  const w = dom.window;
  w.fetch = () => Promise.resolve({ ok: true, status: 200, headers: { get() { return null; } }, json: async () => ({ ok: true }) });
  cookies.forEach((c) => { w.document.cookie = `${c}; path=/`; });
  if (consent) w.localStorage.setItem('cd1_consent_v1', JSON.stringify(consent));
  if (attrRecord) w.localStorage.setItem('cd1_rev_attr', JSON.stringify(attrRecord));
  const events = [];
  w.document.addEventListener('cd1:consent-changed', (e) => events.push(e.detail));
  w.eval(read('assets/consent-manager.js'));
  if (withRevenue) w.eval(read('assets/revenue-events.js'));
  if (w.document.readyState === 'loading') w.document.dispatchEvent(new w.Event('DOMContentLoaded'));
  return { w, events, cookieNames: () => w.document.cookie.split(';').map((p) => p.split('=')[0].trim()).filter(Boolean) };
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
    assert.equal(attr.sanitizeBookingAttribution(raw({ marketing: true, version: V2 }), { now: NOW }).gclid, GCLID);
    for (const c of [{ marketing: true, version: V1 }, { marketing: true }, { marketing: true, version: 123 }, { marketing: false, version: V2 }]) {
      const r = attr.sanitizeBookingAttribution(raw(c), { now: NOW });
      assert.equal(r.gclid, null, JSON.stringify(c));
      assert.equal(r.lastTouch.gclid, null);
      assert.equal(r.consent.adUserData, 'denied');
    }
  });

  it('never exports booking click IDs older than 120 days and can purge them', () => {
    const rec = attr.sanitizeBookingAttribution(raw({ marketing: true, version: V2 }), { now: new Date('2026-07-01T00:00:00Z') });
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
    gclid: GCLID, last_touch: { gclid: GCLID, utm_source: 'google', seen_at: '2026-07-01T00:00:00Z' }, consent: { marketing: true, version: V2 },
  }, { now: new Date('2026-07-01T00:00:00Z') });
  const freshRec = attr.sanitizeBookingAttribution({
    gclid: GCLID, last_touch: { gclid: GCLID, utm_source: 'google', seen_at: '2026-11-20T00:00:00Z' }, consent: { marketing: true, version: V2 },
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
      /offline conversion import/, /enhanced conversions/,
      /up to 90 days after the ad click/, /up to 120 days after the booking request/, /12 months/,
      /We do not sell personal information/, /data-cd1-open-privacy-choices/,
      /Necessary\.<\/strong>[^<]*booking measurement/,
    ]) assert.match(html, re);
  });

  it('keeps the SMS disclosures and loads no tracking tags', () => {
    assert.match(html, /Mobile information and SMS opt-in data or consent are not shared with third parties or affiliates for their own marketing or promotional purposes/);
    assert.match(html, /<script src="assets\/consent-manager\.js"><\/script>/);
    assert.doesNotMatch(html, /revenue-events\.js|googletagmanager|clarity\.ms|gtag\(/);
  });
});
