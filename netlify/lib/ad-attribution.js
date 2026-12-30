// Booking ad attribution (Conversion Attribution V1) — server-side sanitizer.
//
// The browser sends one optional `adAttribution` object with the finalize
// request. It comes from the attribution revenue-events.js already keeps in
// localStorage (cd1_rev_attr). This module decides what may be stored on the
// booking. It is pure: no I/O, no logging of values, and it never throws.
//
// Default OFF. Nothing is stored unless CD1_AD_ATTRIBUTION_CAPTURE=on.
// Attribution must never block checkout: every failure returns null.
//
// Consent: advertising click IDs (gclid, gbraid, wbraid) are kept only when the
// browser reported Marketing consent at submit time. Marketing consent is what
// revenue-events.js maps to ad_user_data / ad_personalization = granted, and
// they are stored only with CD1_AD_ATTRIBUTION_CLICK_IDS=on. UTMs, landing page
// and referrer need Analytics or Marketing and are reduced to server-side
// allowlists (unknown values become "other", utm_term is dropped), so no free
// text from a link reaches the booking. A later consent withdrawal is recorded with
// recordConsentWithdrawal() and removes the click IDs for export.

'use strict';

const SCHEMA_VERSION = 1;
const MAX_INPUT_BYTES = 4096;
const CLICK_ID_KEYS = Object.freeze(['gclid', 'gbraid', 'wbraid']);
const UTM_KEYS = Object.freeze(['utm_source', 'utm_medium', 'utm_campaign', 'utm_content', 'utm_term']);
const ATTRIBUTION_CLASSES = Object.freeze(['click_id', 'utm', 'unknown']);
// Google click IDs are URL-safe tokens. Anything else (spaces, quotes, markup,
// e-mail addresses) is malformed and dropped.
const CLICK_ID_RE = /^[A-Za-z0-9_-]{8,256}$/;
const HOST_RE = /^[a-z0-9.-]{1,253}$/;
const MAX_PATH = 200;
const MAX_FUTURE_SKEW_MS = 10 * 60 * 1000;
const MAX_AGE_MS = 400 * 24 * 60 * 60 * 1000;
// Privacy & Consent V2: campaign attribution is accepted only under a consent
// version whose banner and Privacy Policy disclose offline ad attribution.
// V3 is published only while CD1_AD_ATTRIBUTION_CLICK_IDS=on (the policy then
// says click IDs are saved with bookings; see scripts/lib/click-id-build-state.js).
// A V3 choice stays valid after the switch is turned off again.
const CONSENT_VERSION_V2 = '2026-12-privacy-v2';
const CONSENT_VERSION_V3 = '2026-12-privacy-v3';
const ACCEPTED_CONSENT_VERSIONS = Object.freeze([CONSENT_VERSION_V2, CONSENT_VERSION_V3]);
// Click IDs are saved only under V3: a V2 Marketing choice was made while the
// policy said saving was "not in use yet", so it must be renewed first.
const CLICK_ID_CONSENT_VERSIONS = Object.freeze([CONSENT_VERSION_V3]);
// Retention: click IDs stored on a booking are kept at most 120 days after
// capture. After that they are never used and can be purged.
const BOOKING_CLICK_ID_RETENTION_DAYS = 120;
const BOOKING_CLICK_ID_RETENTION_MS = BOOKING_CLICK_ID_RETENTION_DAYS * 24 * 60 * 60 * 1000;

function captureEnabled(env = process.env) {
  return String(env.CD1_AD_ATTRIBUTION_CAPTURE || '').trim().toLowerCase() === 'on';
}

// Internal attribution (campaign tags, landing page, timestamps) and Google
// click IDs are separate decisions. CD1_AD_ATTRIBUTION_CAPTURE=on alone stores
// campaign tags only. Click IDs are stored only when this second gate is also
// on (and the visitor gave V3 Marketing consent, without GPC). The published
// Privacy Policy and consent version follow this same switch at build time
// (scripts/lib/click-id-build-state.js), so they change in the same deploy.
function clickIdStorageEnabled(env = process.env) {
  return String(env.CD1_AD_ATTRIBUTION_CLICK_IDS || '').trim().toLowerCase() === 'on';
}

// Server-side allowlists (internal attribution). Only known values are stored;
// anything else becomes OTHER, so free text from a link (an e-mail, a phone, a
// click ID pasted into a UTM, a name in a path) can never reach a booking.
// utm_term is never stored: the report does not need the keyword.
const OTHER = 'other';
const UTM_ALLOWLIST = Object.freeze({
  utm_source: Object.freeze(['google', 'bing', 'microsoft', 'facebook', 'instagram', 'meta', 'yelp', 'thumbtack', 'nextdoor', 'chatgpt.com', 'newsletter', 'email', 'sms']),
  utm_medium: Object.freeze(['cpc', 'ppc', 'paid', 'paidsearch', 'paid_search', 'sem', 'display', 'video', 'organic', 'referral', 'social', 'paid_social', 'email', 'sms', 'local']),
  // Campaign slugs the business uses (Google Ads final URL suffixes and GBP links).
  utm_campaign: Object.freeze(['cd1-p1-hudson', 'cd1-p2-bergen', 'cardetail1-winter', 'gbp_website', 'gbp_booking']),
  // Google Ads {matchtype}: exact, phrase, broad.
  utm_content: Object.freeze(['e', 'p', 'b']),
  utm_term: Object.freeze([]),
});
// Public landing pages (sitemap.xml; tests keep this in sync). Other paths are OTHER.
const LANDING_PATHS = Object.freeze(new Set([
  '/', '/boats-detailing', '/rv-detailing', '/powersports-detailing', '/fleet-services', '/trucks-detailing',
  '/multi-vehicle-detailing', '/ceramic-coating', '/new-jersey-hub', '/ny-metro-hub', '/connecticut-hub',
  '/pennsylvania-hub', '/bergen-county-hub', '/essex-county-hub', '/hudson-county-hub', '/passaic-county-hub',
  '/union-county-hub', '/morris-county-hub', '/rockland-county-hub', '/fairfield-county-hub',
  '/palisades-park-mobile-detailing', '/fort-lee-mobile-detailing', '/paramus-mobile-detailing',
  '/hackensack-mobile-detailing', '/englewood-mobile-detailing', '/teaneck-mobile-detailing',
  '/ridgewood-mobile-detailing', '/edgewater-mobile-detailing', '/franklin-lakes-mobile-detailing',
  '/mahwah-mobile-detailing', '/tenafly-mobile-detailing',
  '/north-bergen-mobile-detailing', '/west-new-york-mobile-detailing', '/union-city-mobile-detailing',
  '/hoboken-mobile-detailing', '/jersey-city-mobile-detailing', '/bayonne-mobile-detailing',
  '/passaic-mobile-detailing', '/clifton-mobile-detailing', '/wayne-mobile-detailing',
  '/bloomfield-mobile-detailing', '/alpine-mobile-detailing',
  '/cliffside-park-mobile-detailing', '/ridgefield-mobile-detailing', '/lodi-mobile-detailing',
  '/bergenfield-mobile-detailing', '/river-edge-mobile-detailing', '/rutherford-mobile-detailing',
  '/lyndhurst-mobile-detailing', '/fair-lawn-mobile-detailing', '/glen-rock-mobile-detailing',
  '/westwood-mobile-detailing', '/wyckoff-mobile-detailing', '/ramsey-mobile-detailing',
  '/secaucus-mobile-detailing', '/weehawken-mobile-detailing', '/kearny-mobile-detailing',
  '/paterson-mobile-detailing', '/little-falls-mobile-detailing', '/nutley-mobile-detailing',
  '/montclair-mobile-detailing', '/west-orange-mobile-detailing', '/livingston-mobile-detailing',
  '/newark-mobile-detailing', '/trenton-mobile-detailing',
  '/westchester-mobile-detailing', '/blog', '/detailing-vs-car-wash', '/how-often-to-detail',
  '/mobile-detailing-what-to-expect', '/reviews', '/terms-conditions', '/privacy-policy',
]));
// Referrer sites, matched on the domain or a subdomain of it. Others are OTHER.
const REFERRER_DOMAINS = Object.freeze([
  'google.com', 'bing.com', 'duckduckgo.com', 'yahoo.com', 'facebook.com', 'instagram.com', 'yelp.com',
  'thumbtack.com', 'nextdoor.com', 'chatgpt.com', 'cardetail1.com', 'com.google.android.gm',
]);

function allowUtm(key, value) {
  if (typeof value !== 'string') return null;
  const v = value.trim().toLowerCase();
  if (!v) return null;
  const list = UTM_ALLOWLIST[key];
  if (!list) return null;
  if (key === 'utm_term') return null;
  return list.includes(v) ? v : OTHER;
}

function cleanClickId(value) {
  if (typeof value !== 'string') return null;
  const v = value.trim();
  return CLICK_ID_RE.test(v) ? v : null;
}

function cleanPath(value) {
  if (typeof value !== 'string') return null;
  const raw = value.trim();
  if (!raw.startsWith('/') || raw.startsWith('//')) return null;
  // Path only: a query string could carry PII or tokens.
  const path = raw.split(/[?#]/)[0];
  if (!/^\/[A-Za-z0-9/_.~%-]*$/.test(path) || path.length > MAX_PATH) return OTHER;
  // Only known public pages are stored; any other path could carry a name,
  // phone or token in its segments.
  let p = path.toLowerCase().replace(/\/index\.html$/, '/').replace(/\.html$/, '');
  if (p.length > 1) p = p.replace(/\/+$/, '');
  return LANDING_PATHS.has(p) ? p : OTHER;
}

function cleanHost(value) {
  if (typeof value !== 'string') return null;
  const h = value.trim().toLowerCase().replace(/\.$/, '');
  if (!h || !HOST_RE.test(h)) return null;
  const known = REFERRER_DOMAINS.find((d) => h === d || h.endsWith(`.${d}`));
  return known || OTHER;
}

function cleanTimestamp(value, nowMs) {
  if (typeof value !== 'string' || value.length > 40) return null;
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) return null;
  if (ms > nowMs + MAX_FUTURE_SKEW_MS) return null;
  if (ms < nowMs - MAX_AGE_MS) return null;
  return new Date(ms).toISOString();
}

function cleanTouch(raw, nowMs, allowClickIds) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const touch = {};
  UTM_KEYS.forEach((key) => { touch[key] = allowUtm(key, raw[key]); });
  touch.landing_page = cleanPath(raw.landing_page);
  touch.referrer_domain = cleanHost(raw.referrer_domain);
  touch.seen_at = cleanTimestamp(raw.seen_at || raw.first_seen_at, nowMs);
  CLICK_ID_KEYS.forEach((key) => { touch[key] = allowClickIds ? cleanClickId(raw[key]) : null; });
  const hasAny = Object.keys(touch).some((key) => touch[key] != null);
  return hasAny ? touch : null;
}

/**
 * True when the request carries the Global Privacy Control header (Sec-GPC: 1).
 * Header names are matched case-insensitively.
 */
function gpcHeaderPresent(headers) {
  if (!headers || typeof headers !== 'object') return false;
  for (const key of Object.keys(headers)) {
    if (String(key).toLowerCase() === 'sec-gpc') return String(headers[key]).trim() === '1';
  }
  return false;
}

function consentFrom(raw, { gpcSignal = false } = {}) {
  const c = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const version = typeof c.version === 'string' && c.version.length <= 40 ? c.version : null;
  // Marketing given under an older banner did not cover offline attribution.
  // Global Privacy Control is an advertising opt-out: no click IDs. Either the
  // browser's own report or the request header is enough.
  const gpc = c.gpc === true || gpcSignal === true;
  const marketing = c.marketing === true && !gpc && ACCEPTED_CONSENT_VERSIONS.includes(version);
  return {
    marketing,
    analytics: c.analytics === true && ACCEPTED_CONSENT_VERSIONS.includes(version),
    version,
    gpc,
    adUserData: marketing ? 'granted' : 'denied',
    adPersonalization: marketing ? 'granted' : 'denied',
  };
}

/**
 * Build the stored attribution record from the untrusted browser object.
 * Returns null when there is nothing usable or the input is malformed.
 */
function sanitizeBookingAttribution(raw, { now = new Date(), storeClickIds = true, gpcSignal = false } = {}) {
  try {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    let size = 0;
    try { size = JSON.stringify(raw).length; } catch { return null; }
    if (size > MAX_INPUT_BYTES) return null;
    const nowMs = now instanceof Date ? now.getTime() : Date.parse(now);
    if (!Number.isFinite(nowMs)) return null;

    const consent = consentFrom(raw.consent, { gpcSignal });
    // Campaign attribution needs Analytics or Marketing under an accepted
    // consent version; click IDs need Marketing under V3.
    if (!consent.analytics && !consent.marketing) return null;
    const allowClickIds = consent.marketing && CLICK_ID_CONSENT_VERSIONS.includes(consent.version)
      && storeClickIds === true;
    const record = {
      schemaVersion: SCHEMA_VERSION,
      source: 'checkout_finalize',
      capturedAt: new Date(nowMs).toISOString(),
      clickIdStorage: storeClickIds === true ? 'on' : 'off',
      consent: { ...consent, recordedAt: new Date(nowMs).toISOString(), withdrawnAt: null },
      firstSeenAt: cleanTimestamp(raw.first_seen_at, nowMs),
      lastSeenAt: cleanTimestamp(raw.last_seen_at, nowMs),
      landingPage: cleanPath(raw.landing_page),
      referrerDomain: cleanHost(raw.referrer_domain),
      firstTouch: cleanTouch(raw.first_touch, nowMs, allowClickIds),
      lastTouch: cleanTouch(raw.last_touch, nowMs, allowClickIds),
    };
    UTM_KEYS.forEach((key) => { record[key] = allowUtm(key, raw[key]); });
    CLICK_ID_KEYS.forEach((key) => { record[key] = allowClickIds ? cleanClickId(raw[key]) : null; });
    // The click time Google measures the import window from: the attribution
    // touch's own time. Only a click ID on that same touch is ever used.
    const touch = attributionTouch(record);
    record.clickSeenAt = touch && touchClickId(touch) ? (touch.seen_at || null) : null;
    // A record with no attribution signal at all is not worth storing.
    const signal = hasClickId(record)
      || UTM_KEYS.some((key) => record[key])
      || record.landingPage || record.referrerDomain || record.firstTouch || record.lastTouch;
    if (!signal) return null;
    record.attributionClass = classifyAttribution(record);
    return record;
  } catch {
    return null;
  }
}

function hasClickId(record) {
  return !!(record && CLICK_ID_KEYS.some((key) => typeof record[key] === 'string' && record[key]));
}

/** Click IDs only count while consent stands and was never withdrawn. */
function consentAllowsClickIds(record) {
  const consent = record && record.consent;
  return !!(consent && consent.marketing === true && consent.adUserData === 'granted' && !consent.withdrawnAt);
}

function touchClickId(touch) {
  if (!touch || typeof touch !== 'object') return null;
  for (const key of CLICK_ID_KEYS) {
    const v = cleanClickId(touch[key]);
    if (v) return { type: key, value: v };
  }
  return null;
}

/**
 * The single attribution touch (last-touch model). revenue-events.js writes
 * last_touch as one object from one landing URL: its UTMs and its click ID
 * arrived together. The top-level fields are merged field by field across
 * visits and can mix touches, so they are used only when no last touch was
 * captured, and never for click IDs.
 */
function attributionTouch(record) {
  if (!record || typeof record !== 'object') return null;
  const lt = record.lastTouch;
  if (lt && typeof lt === 'object'
    && (UTM_KEYS.some((k) => lt[k]) || CLICK_ID_KEYS.some((k) => lt[k]) || lt.landing_page || lt.referrer_domain)) {
    return { ...lt, fromLastTouch: true };
  }
  const top = {};
  UTM_KEYS.forEach((k) => { top[k] = record[k] || null; });
  CLICK_ID_KEYS.forEach((k) => { top[k] = null; });
  top.landing_page = record.landingPage || null;
  top.seen_at = null;
  top.fromLastTouch = false;
  return UTM_KEYS.some((k) => top[k]) ? top : null;
}

/**
 * click_id: a consented Google click ID on the attribution touch; utm: campaign
 * tags on that touch without a usable click ID; unknown: neither. Withdrawn
 * consent downgrades click_id.
 */
function classifyAttribution(record) {
  if (!record || typeof record !== 'object') return 'unknown';
  const touch = attributionTouch(record);
  if (touch && touchClickId(touch) && consentAllowsClickIds(record)) return 'click_id';
  if (touch && (touch.utm_source || touch.utm_medium || touch.utm_campaign)) return 'utm';
  return 'unknown';
}

/**
 * The click ID Google expects per row (gclid, else gbraid, else wbraid), taken
 * only from the attribution touch, so it always matches that touch's campaign.
 */
function exportableClickId(record, { now = new Date() } = {}) {
  if (!record || !consentAllowsClickIds(record)) return null;
  if (clickIdsExpired(record, { now })) return null;
  return touchClickId(attributionTouch(record));
}

/** True when the booking's click IDs are past the 120-day retention limit. */
function clickIdsExpired(record, { now = new Date() } = {}) {
  if (!record || typeof record !== 'object') return false;
  const captured = Date.parse(record.capturedAt || '');
  const nowMs = now instanceof Date ? now.getTime() : Date.parse(now);
  if (!Number.isFinite(captured)) return true;
  return nowMs - captured > BOOKING_CLICK_ID_RETENTION_MS;
}

function anyStoredClickId(record) {
  if (!record || typeof record !== 'object') return false;
  return [record, record.firstTouch, record.lastTouch]
    .some((t) => t && CLICK_ID_KEYS.some((k) => typeof t[k] === 'string' && t[k]));
}

/**
 * Remove click IDs from a stored attribution past the retention limit. UTMs,
 * landing page and timestamps stay (they identify a campaign, not a person).
 * Returns null when nothing needs to change.
 */
function purgeExpiredClickIds(record, { now = new Date() } = {}) {
  if (!record || typeof record !== 'object' || !anyStoredClickId(record)) return null;
  if (!clickIdsExpired(record, { now })) return null;
  const at = (now instanceof Date ? now : new Date(now)).toISOString();
  const next = { ...record, clickIdsPurgedAt: at, clickSeenAt: null };
  CLICK_ID_KEYS.forEach((key) => { next[key] = null; });
  ['firstTouch', 'lastTouch'].forEach((touchKey) => {
    if (next[touchKey]) {
      next[touchKey] = { ...next[touchKey] };
      CLICK_ID_KEYS.forEach((key) => { next[touchKey][key] = null; });
    }
  });
  next.attributionClass = classifyAttribution(next);
  return next;
}

/**
 * Record a Marketing-consent withdrawal on a stored attribution object.
 * Click IDs are erased; the withdrawal time is kept so exports and reports
 * never use them again. Returns a new object; the input is not mutated.
 */
function recordConsentWithdrawal(record, { now = new Date() } = {}) {
  if (!record || typeof record !== 'object') return record;
  const at = (now instanceof Date ? now : new Date(now)).toISOString();
  const next = {
    ...record,
    consent: {
      ...(record.consent || {}),
      marketing: false,
      adUserData: 'denied',
      adPersonalization: 'denied',
      withdrawnAt: (record.consent && record.consent.withdrawnAt) || at,
    },
  };
  CLICK_ID_KEYS.forEach((key) => { next[key] = null; });
  ['firstTouch', 'lastTouch'].forEach((touchKey) => {
    if (next[touchKey]) {
      next[touchKey] = { ...next[touchKey] };
      CLICK_ID_KEYS.forEach((key) => { next[touchKey][key] = null; });
    }
  });
  next.attributionClass = classifyAttribution(next);
  return next;
}

/**
 * Restoring a backup must never bring back click IDs: the backup may predate
 * the 120-day purge or a consent withdrawal. Removes every click ID from a
 * stored attribution (UTMs stay). Returns null when there is none.
 */
function stripClickIdsForRestore(record, { now = new Date() } = {}) {
  if (!record || typeof record !== 'object' || !anyStoredClickId(record)) return null;
  const at = (now instanceof Date ? now : new Date(now)).toISOString();
  const next = { ...record, clickIdsPurgedAt: at, clickIdsPurgeReason: 'restored_from_backup', clickSeenAt: null };
  CLICK_ID_KEYS.forEach((key) => { next[key] = null; });
  ['firstTouch', 'lastTouch'].forEach((touchKey) => {
    if (next[touchKey]) {
      next[touchKey] = { ...next[touchKey] };
      CLICK_ID_KEYS.forEach((key) => { next[touchKey][key] = null; });
    }
  });
  next.attributionClass = classifyAttribution(next);
  return next;
}

/**
 * submit-booking hook. Reads and removes the client field, then returns the
 * value to persist (null when off or unusable). Never throws. headers: the
 * request headers, for Sec-GPC.
 */
function takeBookingAttribution(body, { env = process.env, now = new Date(), headers = null } = {}) {
  let raw = null;
  try {
    if (body && typeof body === 'object') {
      raw = body.adAttribution;
      delete body.adAttribution;
    }
  } catch { return null; }
  if (!captureEnabled(env)) return null;
  let gpcSignal = false;
  try { gpcSignal = gpcHeaderPresent(headers); } catch { gpcSignal = true; }
  return sanitizeBookingAttribution(raw, { now, storeClickIds: clickIdStorageEnabled(env), gpcSignal });
}

module.exports = {
  SCHEMA_VERSION,
  CLICK_ID_KEYS,
  UTM_KEYS,
  ATTRIBUTION_CLASSES,
  UTM_ALLOWLIST,
  LANDING_PATHS,
  REFERRER_DOMAINS,
  OTHER,
  allowUtm,
  captureEnabled,
  clickIdStorageEnabled,
  sanitizeBookingAttribution,
  takeBookingAttribution,
  classifyAttribution,
  consentAllowsClickIds,
  exportableClickId,
  recordConsentWithdrawal,
  hasClickId,
  clickIdsExpired,
  purgeExpiredClickIds,
  anyStoredClickId,
  ACCEPTED_CONSENT_VERSIONS,
  CLICK_ID_CONSENT_VERSIONS,
  CONSENT_VERSION_V2,
  CONSENT_VERSION_V3,
  gpcHeaderPresent,
  stripClickIdsForRestore,
  BOOKING_CLICK_ID_RETENTION_DAYS,
  attributionTouch,
  touchClickId,
};
