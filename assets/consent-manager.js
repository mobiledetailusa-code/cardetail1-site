/** Cookie/consent manager — Necessary, Analytics, Marketing categories. */
(function (global) {
  'use strict';

  var STORAGE_KEY = 'cd1_consent_v1';
  // Privacy & Consent V2 (2026-12): "Marketing" now also covers saving the ad
  // click ID with a booking and reporting booking outcomes to Google Ads
  // (offline conversions). Earlier Marketing acceptances do not cover that, so
  // they must be renewed. Analytics scope is unchanged.
  //
  // V3: same categories and banner, but the Privacy Policy says click IDs ARE
  // saved with bookings (V2 said "not in use yet"). V3 exists only while the
  // server saves click IDs: scripts/build-public-dist.js flips the line below
  // from CD1_AD_ATTRIBUTION_CLICK_IDS (scripts/lib/click-id-build-state.js).
  // Never edit it by hand.
  //  - On: V2 Marketing acceptances are asked again; V2 refusals and
  //    "Analytics only" stay decided, with no banner.
  //  - Off (default, or after turning it off again): V3 choices are honoured
  //    as they are, so a rollback never asks everybody again.
  var CLICK_ID_CAPTURE = false; // cd1-build:click-id-capture
  var V1 = '2026-07-revops-v1';
  var V2 = '2026-12-privacy-v2';
  var V3 = '2026-12-privacy-v3';
  var VERSION = CLICK_ID_CAPTURE ? V3 : V2;
  // Older versions: Analytics is kept, Marketing must be chosen again.
  var PREVIOUS_VERSIONS = CLICK_ID_CAPTURE ? [V1, V2] : [V1];
  // Newer versions read by an older state (after turning click IDs off):
  // the choice is kept as it is.
  var NEWER_VERSIONS = CLICK_ID_CAPTURE ? [] : [V3];
  // A choice is asked again after 12 months.
  var CONSENT_MAX_AGE_MS = 365 * 24 * 60 * 60 * 1000;
  var POLICY_URL = '/privacy-policy';
  var CHOICES_HASH = '#privacy-choices';
  var layoutBound = false;

  function readState() {
    try {
      var raw = localStorage.getItem(STORAGE_KEY);
      if (!raw) return null;
      var parsed = JSON.parse(raw);
      return parsed && typeof parsed === 'object' ? parsed : null;
    } catch (e) { return null; }
  }

  function defaultState() {
    return {
      version: VERSION,
      necessary: true,
      analytics: false,
      marketing: false,
      decided: false,
      updatedAt: null,
    };
  }

  function nowMs() { return Date.now(); }

  /**
   * The effective consent. Never trusts an outdated record for a purpose it did
   * not cover:
   * - unknown or malformed record: default (nothing optional, banner shown);
   * - older than 12 months: expired, optional categories off, banner shown;
   * - previous version: Analytics kept; Marketing off until renewed. A record
   *   that had Marketing on is shown the banner again (needsRenewal). A record
   *   without Marketing stays decided: its choices are still valid.
   */
  function gpcActive() {
    try { return !!(global.navigator && global.navigator.globalPrivacyControl === true); }
    catch (e) { return false; }
  }

  /**
   * Global Privacy Control is an opt-out of advertising: while the browser
   * sends it, Marketing is off whatever was chosen. The stored choice is kept,
   * so it applies again if the signal is turned off.
   */
  function getConsent() {
    var c = storedConsent();
    if (gpcActive()) {
      c.gpc = true;
      if (c.marketing) c.marketingBlockedByGpc = true;
      c.marketing = false;
    }
    return c;
  }

  function storedConsent() {
    var s = readState();
    if (!s) return defaultState();
    var updated = Date.parse(s.updatedAt || '');
    if (s.decided && (!isFinite(updated) || nowMs() - updated > CONSENT_MAX_AGE_MS)) {
      var expired = defaultState();
      expired.expired = true;
      return expired;
    }
    if (s.version === VERSION || NEWER_VERSIONS.indexOf(s.version) >= 0) {
      return {
        version: VERSION,
        necessary: true,
        analytics: s.analytics === true,
        marketing: s.marketing === true,
        decided: s.decided === true,
        updatedAt: s.updatedAt || null,
      };
    }
    if (PREVIOUS_VERSIONS.indexOf(s.version) >= 0 && s.decided === true) {
      var hadMarketing = s.marketing === true;
      return {
        version: VERSION,
        necessary: true,
        analytics: s.analytics === true,
        marketing: false,
        decided: !hadMarketing,
        needsRenewal: hadMarketing,
        migratedFrom: s.version,
        updatedAt: s.updatedAt || null,
      };
    }
    return defaultState();
  }

  function saveConsent(partial) {
    var prev = getConsent();
    var next = {
      version: VERSION,
      necessary: true,
      analytics: partial && typeof partial.analytics === 'boolean' ? partial.analytics : prev.analytics === true,
      marketing: partial && typeof partial.marketing === 'boolean' ? partial.marketing : prev.marketing === true,
      decided: true,
      updatedAt: new Date().toISOString(),
    };
    try { localStorage.setItem(STORAGE_KEY, JSON.stringify(next)); } catch (e) { /* private mode */ }
    // Effects and listeners always get the effective state (GPC applied).
    var effective = getConsent();
    if (!effective.decided) effective = Object.assign({}, next, { marketing: next.marketing && !gpcActive(), gpc: gpcActive() });
    applyConsentEffects(effective);
    document.dispatchEvent(new CustomEvent('cd1:consent-changed', { detail: effective }));
    return effective;
  }

  function canAnalytics() { return !!getConsent().analytics; }
  function canMarketing() { return !!getConsent().marketing; }

  // ── Withdrawal: remove identifiers this site's tags may have stored ─────────
  // Google Ads (conversion linker) and Google Analytics write first-party
  // cookies; Clarity too when configured. Consent Mode stops new writes, but
  // cookies written earlier stay until removed, so they are removed here
  // whenever the matching consent is not granted.
  var ADS_COOKIE_RE = /^(_gcl_|_gac_|FPGCL)/;
  var ANALYTICS_COOKIE_RE = /^(_ga$|_ga_|_gid$|_gat|_clck$|_clsk$)/;

  function cookieDomains() {
    var host = String((global.location && global.location.hostname) || '').toLowerCase();
    var out = [''];
    if (host && host.indexOf('.') > 0 && !/^\d+\.\d+\.\d+\.\d+$/.test(host)) {
      var parts = host.split('.');
      for (var i = 0; i < parts.length - 1; i++) {
        var d = parts.slice(i).join('.');
        out.push(d, '.' + d);
      }
    }
    return out;
  }

  function deleteCookie(name) {
    cookieDomains().forEach(function (domain) {
      var c = name + '=; Max-Age=0; expires=Thu, 01 Jan 1970 00:00:00 GMT; path=/' + (domain ? '; domain=' + domain : '');
      try { document.cookie = c; } catch (e) { /* ignore */ }
    });
  }

  function cookieNames() {
    var raw = '';
    try { raw = String(document.cookie || ''); } catch (e) { raw = ''; }
    return raw.split(';').map(function (p) { return p.split('=')[0].trim(); }).filter(Boolean);
  }

  function applyConsentEffects(state) {
    var s = state || getConsent();
    var removed = [];
    cookieNames().forEach(function (name) {
      if ((!s.marketing && ADS_COOKIE_RE.test(name)) || (!s.analytics && ANALYTICS_COOKIE_RE.test(name))) {
        deleteCookie(name);
        removed.push(name);
      }
    });
    if (typeof global.clarity === 'function') {
      try {
        global.clarity('consentv2', {
          ad_Storage: s.marketing ? 'granted' : 'denied',
          analytics_Storage: s.analytics ? 'granted' : 'denied',
        });
        // Documented Clarity call that erases its cookies and ends the session.
        if (!s.analytics) global.clarity('consent', false);
      } catch (e2) { /* ignore */ }
    }
    return removed;
  }

  function ensureLayoutStyles() {
    if (document.getElementById('cd1-consent-layout')) return;
    var style = document.createElement('style');
    style.id = 'cd1-consent-layout';
    style.textContent = [
      '#cd1-consent-banner{position:fixed;left:0;right:0;bottom:var(--cd1-consent-keyboard,0px);z-index:9999;box-sizing:border-box;background:#0a1628;border-top:1px solid rgba(77,163,255,.35);padding:14px 16px calc(14px + env(safe-area-inset-bottom,0px));font:13px/1.45 system-ui,sans-serif;color:#e8eef5}',
      'html.cd1-consent-keyboard #cd1-consent-banner{padding-bottom:14px}',
      '#cd1-consent-banner .cd1-consent-inner{max-width:960px;margin:0 auto}',
      '#cd1-consent-banner .cd1-consent-actions{display:flex;gap:8px;flex-wrap:wrap;margin-top:10px}',
      '#cd1-consent-banner button{min-height:44px;padding:8px 14px;border-radius:8px;border:1px solid rgba(77,163,255,.4);background:transparent;color:#4da3ff;cursor:pointer;font-weight:600}',
      '#cd1-consent-banner button:focus-visible{outline:2px solid #4da3ff;outline-offset:2px}',
      '#cd1-consent-banner button[aria-pressed="true"]{background:rgba(77,163,255,.18);color:#e8eef5}',
      'html.cd1-consent-open .booking-modal-ov{bottom:var(--cd1-consent-offset,0px)}',
      'html.cd1-consent-open .booking-modal{max-height:calc(95svh - var(--cd1-consent-offset,0px));scroll-padding-bottom:16px}',
      'html.cd1-consent-open .mobile-sticky-cta,html.cd1-consent-open .cd1-ceramic-sticky.is-on{bottom:var(--cd1-consent-offset,0px)}',
      'html.cd1-consent-open #cd-chat{bottom:calc(20px + var(--cd1-consent-offset,0px))}',
      '@media(max-width:640px){html.cd1-consent-open body{padding-bottom:calc(68px + var(--cd1-consent-offset,0px))}}',
      '@media(max-height:500px) and (max-width:900px){html.cd1-consent-open .booking-modal{max-height:calc(100svh - var(--cd1-consent-offset,0px))}}',
      // Phones: the three choices wrapped to two rows and, with the sticky CTA,
      // covered the hero ZIP button on 320-375px screens. One row of equal
      // columns keeps every choice equally visible at roughly 2/3 the height.
      '@media(max-width:640px){#cd1-consent-banner{padding:10px 12px calc(10px + env(safe-area-inset-bottom,0px));font-size:12.5px;line-height:1.4}#cd1-consent-banner p{margin:0}#cd1-consent-banner .cd1-consent-actions{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:6px;margin-top:8px}#cd1-consent-banner button{padding:6px 4px;font-size:13px;line-height:1.2;white-space:normal}}',
      // public-surface-contrast.css pins chat 81px up with !important, so while the
      // banner is open the launcher used to sit fully behind the taller banner. The
      // compact banner would expose it over the sticky Call button (or, raised, over
      // the hero ZIP button). Keep the old effective state: no launcher until a
      // consent choice is made; it returns in place as soon as the banner closes.
      '@media(max-width:640px){html.cd1-consent-open body:has(.mobile-sticky-cta) #cd-chat{visibility:hidden}}'
    ].join('');
    document.head.appendChild(style);
  }

  function keyboardInset() {
    var vv = global.visualViewport;
    if (!vv || !global.innerHeight) return 0;
    var overlap = global.innerHeight - vv.height - (vv.offsetTop || 0);
    if (overlap < 80) return 0;
    return Math.round(overlap);
  }

  function releaseOffset() {
    var root = document.documentElement;
    root.classList.remove('cd1-consent-open');
    root.classList.remove('cd1-consent-keyboard');
    root.style.removeProperty('--cd1-consent-offset');
    root.style.removeProperty('--cd1-consent-keyboard');
  }

  function syncOffset(el) {
    if (!el || !el.isConnected) {
      releaseOffset();
      return;
    }
    var root = document.documentElement;
    var keyboard = keyboardInset();
    root.classList.add('cd1-consent-open');
    root.classList.toggle('cd1-consent-keyboard', keyboard > 0);
    root.style.setProperty('--cd1-consent-keyboard', keyboard + 'px');
    var height = Math.ceil(el.getBoundingClientRect().height);
    root.style.setProperty('--cd1-consent-offset', (height + keyboard) + 'px');
  }

  function keepFocusedVisible(banner) {
    var active = document.activeElement;
    if (!active || active === document.body || active === document.documentElement) return;
    if (banner.contains(active)) return;
    var tag = active.tagName;
    if (tag !== 'INPUT' && tag !== 'TEXTAREA' && tag !== 'SELECT') return;
    var rect = active.getBoundingClientRect();
    var limit = banner.getBoundingClientRect().top - 8;
    if (rect.bottom > limit || rect.top < 8) {
      try { active.scrollIntoView({ block: 'center', inline: 'nearest' }); } catch (e) {}
    }
  }

  function bindLayout(el) {
    if (layoutBound) return;
    layoutBound = true;
    var onChange = function () {
      syncOffset(el);
      if (el.isConnected) keepFocusedVisible(el);
    };
    global.addEventListener('resize', onChange);
    document.addEventListener('focusin', onChange);
    if (global.visualViewport) {
      global.visualViewport.addEventListener('resize', onChange);
      global.visualViewport.addEventListener('scroll', onChange);
    }
    var observer = null;
    if (typeof global.ResizeObserver === 'function') {
      observer = new global.ResizeObserver(onChange);
      observer.observe(el);
    }
    el._cd1ReleaseLayout = function () {
      global.removeEventListener('resize', onChange);
      document.removeEventListener('focusin', onChange);
      if (global.visualViewport) {
        global.visualViewport.removeEventListener('resize', onChange);
        global.visualViewport.removeEventListener('scroll', onChange);
      }
      if (observer) observer.disconnect();
      layoutBound = false;
      releaseOffset();
    };
  }

  function dismissBanner(el) {
    if (el && typeof el._cd1ReleaseLayout === 'function') el._cd1ReleaseLayout();
    else releaseOffset();
    if (el && el.parentNode) el.remove();
  }

  function bannerText(state, forced) {
    var lead = state && state.needsRenewal
      ? '<strong>We updated our privacy choices.</strong> Please choose again. '
      : (forced ? '<strong>Privacy choices.</strong> You can change your choice at any time. '
        : '<strong>Privacy choices.</strong> ');
    return lead +
      'Necessary storage runs booking and security. ' +
      'Analytics (Google Analytics and our own usage statistics) helps us improve the site. ' +
      'Marketing lets Google Ads measure which ads lead to bookings, including saving the ad click ID with your booking. ' +
      'Both are optional. ' +
      (state && state.gpc ? 'Your browser sends a Global Privacy Control signal, so Marketing stays off. ' : '') +
      '<a href="' + POLICY_URL + '" style="color:#4da3ff">Privacy Policy</a>';
  }

  function currentMode(state) {
    if (!state || !state.decided) return null;
    if (state.analytics && state.marketing) return 'accept';
    if (state.analytics) return 'analytics';
    return 'decline';
  }

  /**
   * Show the choices. Without options it appears only while no valid choice
   * exists (first visit, expired, or renewal needed). openPreferences() shows it
   * on demand so a choice can always be changed or withdrawn.
   */
  function renderBanner(options) {
    var forced = !!(options && options.force);
    var state = getConsent();
    if (state.decided && !forced) return;
    if (document.getElementById('cd1-consent-banner')) return;
    ensureLayoutStyles();
    var el = document.createElement('div');
    el.id = 'cd1-consent-banner';
    el.setAttribute('role', 'dialog');
    el.setAttribute('aria-label', 'Cookie preferences');
    el.innerHTML =
      '<div class="cd1-consent-inner">' +
      '<p>' + bannerText(state, forced) + '</p>' +
      '<div class="cd1-consent-actions">' +
      '<button type="button" data-consent="decline">Decline optional</button>' +
      '<button type="button" data-consent="analytics">Analytics only</button>' +
      '<button type="button" data-consent="accept">Accept all</button>' +
      '</div></div>';
    var active = currentMode(state);
    el.querySelectorAll('button').forEach(function (btn) {
      var mode = btn.getAttribute('data-consent');
      btn.setAttribute('aria-pressed', active === mode ? 'true' : 'false');
      btn.onclick = function () {
        if (mode === 'accept') saveConsent({ analytics: true, marketing: true });
        else if (mode === 'analytics') saveConsent({ analytics: true, marketing: false });
        else saveConsent({ analytics: false, marketing: false });
        dismissBanner(el);
        if (global.Cardetail1Revenue && global.Cardetail1Revenue.initAdapters) {
          global.Cardetail1Revenue.initAdapters();
        }
      };
    });
    document.body.appendChild(el);
    bindLayout(el);
    syncOffset(el);
  }

  function openPreferences() {
    var existing = document.getElementById('cd1-consent-banner');
    if (existing) dismissBanner(existing);
    renderBanner({ force: true });
    var first = document.querySelector('#cd1-consent-banner button[aria-pressed="true"]')
      || document.querySelector('#cd1-consent-banner button');
    if (first && typeof first.focus === 'function') { try { first.focus(); } catch (e) { /* ignore */ } }
  }

  // ── Permanent "Privacy choices" entry point ──────────────────────────────
  // Every page that loads this file gets one "Privacy choices" control in its
  // footer (or at the end of the page when there is no footer). Any link to
  // #privacy-choices also opens the choices, including from the policy page.
  function ensurePrivacyChoicesLink() {
    if (!document.body || document.querySelector('[data-cd1-privacy-choices],[data-cd1-open-privacy-choices]')) return;
    var btn = document.createElement('button');
    btn.type = 'button';
    btn.setAttribute('data-cd1-privacy-choices', 'true');
    btn.className = 'cd1-privacy-choices';
    btn.textContent = 'Privacy choices';
    btn.setAttribute('style', 'background:none;border:0;padding:8px 0;margin:0;color:inherit;font:inherit;font-size:13px;text-decoration:underline;cursor:pointer;opacity:.85');
    btn.onclick = function () { openPreferences(); };
    var footers = document.getElementsByTagName('footer');
    var host = footers.length ? footers[footers.length - 1] : null;
    if (host) {
      var wrap = document.createElement('div');
      wrap.setAttribute('style', 'text-align:center;margin-top:12px');
      wrap.appendChild(btn);
      host.appendChild(wrap);
    } else {
      var wrap2 = document.createElement('div');
      wrap2.setAttribute('style', 'text-align:center;padding:12px 16px 24px');
      wrap2.appendChild(btn);
      document.body.appendChild(wrap2);
    }
  }

  function bindChoicesLinks() {
    if (global.__cd1PrivacyChoicesBound) return;
    global.__cd1PrivacyChoicesBound = true;
    document.addEventListener('click', function (ev) {
      var t = ev && ev.target;
      var link = t && typeof t.closest === 'function' ? t.closest('a[href$="' + CHOICES_HASH + '"],[data-cd1-open-privacy-choices]') : null;
      if (!link) return;
      if (typeof ev.preventDefault === 'function') ev.preventDefault();
      openPreferences();
    });
    if (typeof global.addEventListener === 'function') {
      global.addEventListener('hashchange', function () {
        if (global.location && global.location.hash === CHOICES_HASH) openPreferences();
      });
    }
  }

  function init() {
    // Enforce the current state on every page load: identifiers from a
    // withdrawn, expired or not-yet-renewed consent are removed.
    applyConsentEffects(getConsent());
    bindChoicesLinks();
    var run = function () {
      ensurePrivacyChoicesLink();
      if (global.location && global.location.hash === CHOICES_HASH) openPreferences();
    };
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', run);
    else run();
  }

  global.Cardetail1Consent = {
    VERSION: VERSION,
    PREVIOUS_VERSIONS: PREVIOUS_VERSIONS.slice(),
    NEWER_VERSIONS: NEWER_VERSIONS.slice(),
    CLICK_ID_CAPTURE: CLICK_ID_CAPTURE,
    getConsent: getConsent,
    saveConsent: saveConsent,
    canAnalytics: canAnalytics,
    canMarketing: canMarketing,
    renderBanner: renderBanner,
    openPreferences: openPreferences,
    applyConsentEffects: applyConsentEffects,
  };

  if (typeof document !== 'undefined' && document && typeof document.addEventListener === 'function') {
    try { init(); } catch (e) { /* never break the page */ }
  }
})(typeof window !== 'undefined' ? window : globalThis);
