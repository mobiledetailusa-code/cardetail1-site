'use strict';

/**
 * Build-time click-ID disclosure state.
 *
 * The Privacy Policy and the consent version must say that click IDs are saved
 * with bookings only while the server actually saves them. Both follow the
 * same switch as the server: CD1_AD_ATTRIBUTION_CLICK_IDS. The repository
 * sources hold the "off" state (the text published today); scripts/
 * build-public-dist.js renders the "on" state only when the build env has the
 * switch on. Turning click IDs on or off is therefore one env-only republish
 * that changes the server gate, the policy text and the consent version in the
 * same deploy, with no code change.
 *
 * Fails closed: a malformed source or a missing/invalid effective date throws,
 * so the build (and the deploy) fails instead of publishing a mixed state.
 */

const { clickIdStorageEnabled } = require('../../netlify/lib/ad-attribution');

const CONSENT_SWITCH_LINE = 'var CLICK_ID_CAPTURE = false; // cd1-build:click-id-capture';
const OFF_OPEN = '<!-- cd1-build:click-ids-off -->';
const OFF_CLOSE = '<!-- /cd1-build:click-ids-off -->';
const ON_OPEN = '<template data-cd1-build="click-ids-on">';
const ON_CLOSE = '</template>';
const DATE_TOKEN = '{{CLICK_IDS_EFFECTIVE_DATE}}';
const DATE_ENV = 'CD1_PRIVACY_CLICK_IDS_EFFECTIVE_DATE';
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July',
  'August', 'September', 'October', 'November', 'December'];

function count(haystack, needle) {
  return haystack.split(needle).length - 1;
}

/** "on" only when the server would store click IDs with the same env. */
function clickIdDisclosureOn(env = process.env) {
  return clickIdStorageEnabled(env);
}

/**
 * The date the "on" policy takes effect, from CD1_PRIVACY_CLICK_IDS_EFFECTIVE_DATE
 * (YYYY-MM-DD). Required when the switch is on; never later than the build day.
 */
function effectiveDate(env = process.env, { now = new Date() } = {}) {
  const raw = String(env[DATE_ENV] || '').trim();
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(raw);
  if (!m) throw new Error(`${DATE_ENV} must be set as YYYY-MM-DD when CD1_AD_ATTRIBUTION_CLICK_IDS=on`);
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const date = new Date(Date.UTC(y, mo - 1, d));
  if (date.getUTCFullYear() !== y || date.getUTCMonth() !== mo - 1 || date.getUTCDate() !== d) {
    throw new Error(`${DATE_ENV} is not a real date`);
  }
  // One day of slack for the US/UTC date line.
  if (date.getTime() > now.getTime() + 24 * 60 * 60 * 1000) throw new Error(`${DATE_ENV} is in the future`);
  if (y < 2026) throw new Error(`${DATE_ENV} is too old`);
  return `${MONTHS[mo - 1]} ${d}, ${y}`;
}

function renderConsentManager(src, on) {
  if (count(src, CONSENT_SWITCH_LINE) !== 1) {
    throw new Error('consent-manager.js: click-ID build switch line missing or duplicated');
  }
  return on ? src.replace(CONSENT_SWITCH_LINE, CONSENT_SWITCH_LINE.replace('false', 'true')) : src;
}

function renderPrivacyPolicy(html, on, dateLabel) {
  const n = count(html, OFF_OPEN);
  if (n < 1 || count(html, OFF_CLOSE) !== n || count(html, ON_OPEN) !== n) {
    throw new Error('privacy-policy.html: click-ID build blocks are missing or unbalanced');
  }
  const offRe = /<!-- cd1-build:click-ids-off -->([\s\S]*?)<!-- \/cd1-build:click-ids-off -->/g;
  const onRe = /<template data-cd1-build="click-ids-on">([\s\S]*?)<\/template>/g;
  let out = html
    .replace(offRe, (_, body) => (on ? '' : body))
    .replace(onRe, (_, body) => (on ? body : ''));
  if (on) {
    if (!dateLabel) throw new Error('privacy-policy.html: effective date required');
    out = out.split(DATE_TOKEN).join(dateLabel);
  }
  if (out.includes('cd1-build') || out.includes(DATE_TOKEN)) {
    throw new Error('privacy-policy.html: unrendered click-ID build marker left');
  }
  return out;
}

/** Rewrite the two state-dependent public files inside an already-built dist/. */
function applyToDist(fs, path, outDir, env = process.env, { now = new Date() } = {}) {
  const on = clickIdDisclosureOn(env);
  const dateLabel = on ? effectiveDate(env, { now }) : null;
  const cm = path.join(outDir, 'assets', 'consent-manager.js');
  const pp = path.join(outDir, 'privacy-policy.html');
  fs.writeFileSync(cm, renderConsentManager(fs.readFileSync(cm, 'utf8'), on));
  fs.writeFileSync(pp, renderPrivacyPolicy(fs.readFileSync(pp, 'utf8'), on, dateLabel));
  return { clickIds: on ? 'on' : 'off', effectiveDate: dateLabel };
}

module.exports = {
  CONSENT_SWITCH_LINE,
  DATE_ENV,
  clickIdDisclosureOn,
  effectiveDate,
  renderConsentManager,
  renderPrivacyPolicy,
  applyToDist,
};
