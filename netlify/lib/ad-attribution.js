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
// revenue-events.js maps to ad_user_data / ad_personalization = granted. UTMs,
// landing page and timestamps are first-party analytics fields, which the site
// already stores in revenue events. A later consent withdrawal is recorded with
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
const MAX_TEXT = 150;
const MAX_PATH = 200;
const MAX_FUTURE_SKEW_MS = 10 * 60 * 1000;
const MAX_AGE_MS = 400 * 24 * 60 * 60 * 1000;

function captureEnabled(env = process.env) {
  return String(env.CD1_AD_ATTRIBUTION_CAPTURE || '').trim().toLowerCase() === 'on';
}

function cleanText(value, max = MAX_TEXT) {
  if (typeof value !== 'string') return null;
  // Strip control characters and collapse whitespace.
  const out = value.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();
  if (!out) return null;
  return out.slice(0, max);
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
  if (!/^\/[A-Za-z0-9/_.~%-]*$/.test(path)) return null;
  return path.slice(0, MAX_PATH);
}

function cleanHost(value) {
  if (typeof value !== 'string') return null;
  const h = value.trim().toLowerCase().replace(/\.$/, '');
  return HOST_RE.test(h) ? h : null;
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
  UTM_KEYS.forEach((key) => { touch[key] = cleanText(raw[key]); });
  touch.landing_page = cleanPath(raw.landing_page);
  touch.referrer_domain = cleanHost(raw.referrer_domain);
  touch.seen_at = cleanTimestamp(raw.seen_at || raw.first_seen_at, nowMs);
  CLICK_ID_KEYS.forEach((key) => { touch[key] = allowClickIds ? cleanClickId(raw[key]) : null; });
  const hasAny = Object.keys(touch).some((key) => touch[key] != null);
  return hasAny ? touch : null;
}

function consentFrom(raw) {
  const c = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const marketing = c.marketing === true;
  return {
    marketing,
    analytics: c.analytics === true,
    adUserData: marketing ? 'granted' : 'denied',
    adPersonalization: marketing ? 'granted' : 'denied',
  };
}

/**
 * Build the stored attribution record from the untrusted browser object.
 * Returns null when there is nothing usable or the input is malformed.
 */
function sanitizeBookingAttribution(raw, { now = new Date() } = {}) {
  try {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    let size = 0;
    try { size = JSON.stringify(raw).length; } catch { return null; }
    if (size > MAX_INPUT_BYTES) return null;
    const nowMs = now instanceof Date ? now.getTime() : Date.parse(now);
    if (!Number.isFinite(nowMs)) return null;

    const consent = consentFrom(raw.consent);
    const allowClickIds = consent.marketing;
    const record = {
      schemaVersion: SCHEMA_VERSION,
      source: 'checkout_finalize',
      capturedAt: new Date(nowMs).toISOString(),
      consent: { ...consent, recordedAt: new Date(nowMs).toISOString(), withdrawnAt: null },
      firstSeenAt: cleanTimestamp(raw.first_seen_at, nowMs),
      lastSeenAt: cleanTimestamp(raw.last_seen_at, nowMs),
      landingPage: cleanPath(raw.landing_page),
      referrerDomain: cleanHost(raw.referrer_domain),
      firstTouch: cleanTouch(raw.first_touch, nowMs, allowClickIds),
      lastTouch: cleanTouch(raw.last_touch, nowMs, allowClickIds),
    };
    UTM_KEYS.forEach((key) => { record[key] = cleanText(raw[key]); });
    CLICK_ID_KEYS.forEach((key) => { record[key] = allowClickIds ? cleanClickId(raw[key]) : null; });
    // The click time Google measures the import window from. The stored touch
    // that carried a click ID is the best first-party approximation.
    const clickTouch = [record.lastTouch, record.firstTouch]
      .find((t) => t && CLICK_ID_KEYS.some((key) => t[key]));
    record.clickSeenAt = (clickTouch && clickTouch.seen_at) || (hasClickId(record) ? (record.lastSeenAt || record.capturedAt) : null);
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

/**
 * click_id: a consented Google click ID; utm: campaign tags without a usable
 * click ID; unknown: neither. Withdrawn consent downgrades click_id.
 */
function classifyAttribution(record) {
  if (!record || typeof record !== 'object') return 'unknown';
  if (hasClickId(record) && consentAllowsClickIds(record)) return 'click_id';
  const touches = [record, record.lastTouch, record.firstTouch].filter(Boolean);
  if (touches.some((t) => t.utm_source || t.utm_medium || t.utm_campaign)) return 'utm';
  return 'unknown';
}

/** The single click ID Google expects per row: gclid, else gbraid, else wbraid. */
function exportableClickId(record) {
  if (!record || !consentAllowsClickIds(record)) return null;
  for (const key of CLICK_ID_KEYS) {
    const v = cleanClickId(record[key]);
    if (v) return { type: key, value: v };
  }
  return null;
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
 * submit-booking hook. Reads and removes the client field, then returns the
 * value to persist (null when off or unusable). Never throws.
 */
function takeBookingAttribution(body, { env = process.env, now = new Date() } = {}) {
  let raw = null;
  try {
    if (body && typeof body === 'object') {
      raw = body.adAttribution;
      delete body.adAttribution;
    }
  } catch { return null; }
  if (!captureEnabled(env)) return null;
  return sanitizeBookingAttribution(raw, { now });
}

module.exports = {
  SCHEMA_VERSION,
  CLICK_ID_KEYS,
  UTM_KEYS,
  ATTRIBUTION_CLASSES,
  captureEnabled,
  sanitizeBookingAttribution,
  takeBookingAttribution,
  classifyAttribution,
  consentAllowsClickIds,
  exportableClickId,
  recordConsentWithdrawal,
  hasClickId,
};
