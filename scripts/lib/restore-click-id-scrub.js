'use strict';

/**
 * Restore guard: a Blob backup can predate the 120-day click-ID purge or a
 * consent withdrawal, so restoring it must never bring advertising click IDs
 * back. Every restored JSON value that carries an `adAttribution` with a click
 * ID gets them removed (campaign tags stay), the same shape the daily purge
 * writes, marked clickIdsPurgeReason "restored_from_backup".
 *
 * No dependencies on purpose: the cloud backup image copies scripts/lib but not
 * netlify/lib. tests/privacy-click-id-v3.test.js keeps CLICK_ID_KEYS in step
 * with netlify/lib/ad-attribution.js.
 */

const CLICK_ID_KEYS = Object.freeze(['gclid', 'gbraid', 'wbraid']);
const TOUCH_KEYS = Object.freeze(['firstTouch', 'lastTouch']);

function hasClickId(attr) {
  return [attr, attr.firstTouch, attr.lastTouch]
    .some((t) => t && typeof t === 'object' && CLICK_ID_KEYS.some((k) => typeof t[k] === 'string' && t[k]));
}

const UTM_KEYS = Object.freeze(['utm_source', 'utm_medium', 'utm_campaign', 'utm_content', 'utm_term']);

// classifyAttribution() of netlify/lib/ad-attribution.js for a record that has
// no click ID left: the attribution touch is lastTouch when it carries anything,
// else the top-level campaign tags. Parity is tested.
function classWithoutClickIds(rec) {
  const lt = rec.lastTouch;
  let touch = null;
  if (lt && typeof lt === 'object' && (UTM_KEYS.some((k) => lt[k]) || lt.landing_page || lt.referrer_domain)) touch = lt;
  else if (UTM_KEYS.some((k) => rec[k])) touch = rec;
  return touch && (touch.utm_source || touch.utm_medium || touch.utm_campaign) ? 'utm' : 'unknown';
}

function scrubAttribution(attr, at) {
  const next = { ...attr, clickIdsPurgedAt: at, clickIdsPurgeReason: 'restored_from_backup', clickSeenAt: null };
  CLICK_ID_KEYS.forEach((k) => { next[k] = null; });
  TOUCH_KEYS.forEach((t) => {
    if (next[t] && typeof next[t] === 'object') {
      next[t] = { ...next[t] };
      CLICK_ID_KEYS.forEach((k) => { next[t][k] = null; });
    }
  });
  next.attributionClass = classWithoutClickIds(next);
  return next;
}

/**
 * Returns a new Buffer when the value changed, or null when it is not JSON or
 * has no click ID. Never throws.
 */
function scrubValue(buf, { now = new Date() } = {}) {
  try {
    if (!buf || buf.length < 2 || buf[0] !== 0x7b /* { */) return null;
    const doc = JSON.parse(buf.toString('utf8'));
    if (!doc || typeof doc !== 'object' || Array.isArray(doc)) return null;
    const attr = doc.adAttribution;
    if (!attr || typeof attr !== 'object' || Array.isArray(attr) || !hasClickId(attr)) return null;
    const at = (now instanceof Date ? now : new Date(now)).toISOString();
    return Buffer.from(JSON.stringify({ ...doc, adAttribution: scrubAttribution(attr, at) }), 'utf8');
  } catch {
    return null;
  }
}

module.exports = { CLICK_ID_KEYS, scrubValue };
