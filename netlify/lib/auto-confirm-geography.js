'use strict';

/**
 * Geographic eligibility for AUTOMATIC confirmation only.
 *
 * Service coverage (can a customer request and be priced?) stays exactly where
 * it is: travel-fee.js. This module never changes a fee, a coverage answer, an
 * origin, a duration or a stored booking. It only answers "may this request be
 * confirmed without a person looking at it?". Any doubt → manual review; the
 * request itself is always kept.
 *
 * Gate: CD1_AUTO_CONFIRM_GEOGRAPHY = off (default) | shadow | enforce
 *   (booking-runtime-gates.autoConfirmGeography)
 *   off      not evaluated.
 *   shadow   evaluated and logged with the auto-confirmation decision; never
 *            blocks.
 *   enforce  every reason below blocks automatic confirmation, before the
 *            attempt and again inside the day lock right before the CAS.
 *
 * Reasons (short codes, never PII):
 *   geo_zip_missing            no 5-digit ZIP on the request
 *   geo_zip_inconsistent       zipCode / zip / the ZIP at the end of the address disagree
 *   geo_zip_unknown            ZIP not in the travel table
 *   geo_outside_service_area   the travel table prices it as out of area
 *   geo_point_unverified       the table point is not a verified Census location
 *                              (no ZCTA, uncorrected, rounding exclusion)
 *   geo_point_shared           several ZIPs share the same point (placeholder)
 *   geo_territory_not_approved the territory has no owner-approved automatic radius
 *   geo_outside_auto_territory beyond the approved automatic radius
 *   geo_cross_hudson_manual    bridge/tunnel ZIP and the territory does not allow it
 *   geo_unreadable             anything above could not be evaluated (fail closed)
 *
 * Territories: one per (future) regional operator. Today there is one, around
 * the current operational base (travel-fee COORD_BASE), with NO approved radius:
 * in enforce mode nothing is confirmed automatically until the owner approves
 * `maxRoadMiles`. Adding a territory adds no capacity: team capacity stays in
 * capacity-lanes.js and its own gate.
 */

const Travel = require('./travel-fee');
const Verification = require('./data/zip-point-verification');

const TERRITORIES = Object.freeze([
  Object.freeze({
    id: 'nj-bergen-base',
    operatorId: 'cardetail1',
    marketId: null, // capacity-lanes default market
    origin: 'travel-fee.COORD_BASE',
    autoConfirm: Object.freeze({
      maxRoadMiles: null, // owner decision; null = not approved → manual
      crossHudson: null, // owner decision; anything but true → manual
      approvalRef: null,
    }),
  }),
]);

let verifiedSet = null;
function verifiedZips() {
  if (!verifiedSet) verifiedSet = new Set(String(Verification.verified || '').split(';').filter(Boolean));
  return verifiedSet;
}

let sharedPoints = null;
/** Points used by more than one ZIP in the travel table (e.g. the Holtsville placeholder). */
function sharedPointZips() {
  if (sharedPoints) return sharedPoints;
  const byPoint = new Map();
  for (const [zip, p] of Travel.zipCoordIndex()) {
    const k = `${p.lat},${p.lon}`;
    if (!byPoint.has(k)) byPoint.set(k, []);
    byPoint.get(k).push(zip);
  }
  sharedPoints = new Set();
  for (const zips of byPoint.values()) if (zips.length > 1) for (const z of zips) sharedPoints.add(z);
  return sharedPoints;
}

function zip5(v) {
  const d = String(v == null ? '' : v).replace(/\D/g, '');
  return d.length >= 5 ? d.slice(0, 5) : '';
}

/** ZIP at the end of a free-text address ("..., NJ 07650" / "07650-1234"). */
function addressZip(address) {
  const m = String(address || '').trim().match(/(?:^|[^\d])(\d{5})(?:-\d{4})?\s*$/);
  return m ? m[1] : '';
}

/** The request's ZIP, or a reason. Every ZIP the request carries must agree. */
function requestZip(booking) {
  const b = booking || {};
  const seen = [b.zipCode, b.zip].map((v) => (v == null || String(v).trim() === '' ? null : zip5(v)));
  if (seen.some((z) => z === '')) return { reason: 'geo_zip_missing' };
  const fromAddr = addressZip(b.address);
  const all = [...seen.filter(Boolean), ...(fromAddr ? [fromAddr] : [])];
  if (!seen.some(Boolean)) return { reason: 'geo_zip_missing' };
  if (new Set(all).size > 1) return { reason: 'geo_zip_inconsistent' };
  return { zip: all[0] };
}

function territoryForZip(/* zip */) {
  // Single operator today. Future: resolve by capacity-lanes market ZIP prefixes.
  return TERRITORIES[0];
}

/**
 * Pure classification of one ZIP. `territory` may be overridden (analysis and
 * tests only); production uses the approved territory, which has no radius yet.
 */
function classifyZip(zip, { territory = null } = {}) {
  const z = zip5(zip);
  if (!z) return { reasons: ['geo_zip_missing'], zip: null, miles: null };
  const reasons = [];
  const t = territory || territoryForZip(z);
  if (!Travel.zipCoordIndex().has(z)) return { reasons: ['geo_zip_unknown'], zip: z, miles: null, territoryId: t.id };
  const travel = Travel.resolveTravelForZip(z);
  const miles = Travel.estimateMilesForZip(z);
  if (!travel) reasons.push('geo_outside_service_area');
  if (!verifiedZips().has(z)) reasons.push('geo_point_unverified');
  if (sharedPointZips().has(z)) reasons.push('geo_point_shared');
  const ac = (t && t.autoConfirm) || {};
  const max = Number.isFinite(ac.maxRoadMiles) && ac.maxRoadMiles > 0 ? ac.maxRoadMiles : null;
  if (max == null) reasons.push('geo_territory_not_approved');
  else if (!(Number.isFinite(miles) && miles <= max)) reasons.push('geo_outside_auto_territory');
  if (Travel.crossHudsonSurchargeForZip(z) && ac.crossHudson !== true) reasons.push('geo_cross_hudson_manual');
  return { reasons: [...new Set(reasons)], zip: z, miles, territoryId: t.id };
}

/** Reasons for a booking. Never throws: an evaluation failure is a reason. */
function geographyReasons(booking, opts = {}) {
  try {
    const r = requestZip(booking);
    if (r.reason) return { reasons: [r.reason], territoryId: null, miles: null };
    const c = classifyZip(r.zip, opts);
    return { reasons: c.reasons, territoryId: c.territoryId || null, miles: c.miles };
  } catch {
    return { reasons: ['geo_unreadable'], territoryId: null, miles: null };
  }
}

module.exports = {
  TERRITORIES,
  classifyZip,
  geographyReasons,
  requestZip,
  addressZip,
  territoryForZip,
  verifiedZips,
  sharedPointZips,
};
