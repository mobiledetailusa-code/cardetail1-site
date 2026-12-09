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
 *   geo_zip_missing                 no 5-digit ZIP on the request
 *   geo_zip_inconsistent            zipCode / zip / the ZIP at the end of the address disagree
 *   geo_address_zip_missing         the service address does not end with a 5-digit ZIP, so
 *                                   nothing independent confirms the booking ZIP (which can
 *                                   be a stale value the browser remembered); a person
 *                                   checks the location
 *   geo_zip_unknown                 ZIP not in the travel table
 *   geo_outside_service_area        the travel table prices it as out of area
 *   geo_point_unverified            the table point is not a verified Census location
 *                                   (no ZCTA, uncorrected, rounding exclusion)
 *   geo_point_shared                several ZIPs share the same point (placeholder)
 *   geo_territory_not_approved      the territory policy is not owner-approved
 *   geo_state_not_automatic         the ZIP's state is not in the approved automatic states
 *   geo_outside_auto_territory      beyond the approved radius from ANY reference origin
 *   geo_cross_hudson_manual         bridge/tunnel ZIP and the territory does not allow it
 *   geo_same_day_travel_unverified  another appointment already holds the team that day
 *                                   and the drive between them cannot be established
 *                                   without paid routing (only an identical verified ZIP
 *                                   counts as established)
 *   geo_unreadable                  anything above could not be evaluated (fail closed)
 *
 * Distance basis: "estimated road miles" = straight-line (haversine) miles × 1.25
 * (travel-fee ROAD_FACTOR) from each reference origin to the ZIP's verified Census
 * point, rounded like the fee. A radius of R estimated road miles is R / 1.25
 * straight-line miles. Because the fee origin (COORD_BASE, labelled 07601) sits
 * 2.84 mi from the Census 07601 point and 4.6 mi from Palisades Park, the radius
 * must hold from EVERY reference origin (the most conservative reading).
 *
 * Territories: one per (future) regional operator. Adding a territory adds no
 * capacity: team capacity stays in capacity-lanes.js and its own gate.
 */

const Travel = require('./travel-fee');
const Verification = require('./data/zip-point-verification');
const { base: COORD_BASE } = require('./data/service-area-zip-coords');

const REFERENCE_ORIGINS = Object.freeze([
  Object.freeze({ id: 'coord_base', lat: COORD_BASE.lat, lon: COORD_BASE.lon, note: 'travel-fee origin (labelled 07601)' }),
  Object.freeze({ id: 'census_07601_hackensack', lat: 40.8894, lon: -74.0457, note: '2020 Census ZCTA 07601 interior point' }),
  Object.freeze({ id: 'census_07650_palisades_park', lat: 40.8470173, lon: -73.9970615, note: '2020 Census ZCTA 07650 interior point' }),
]);

/**
 * Owner-approved initial policy (2026-12-08, PR #459): automatic confirmation
 * only for verified New Jersey ZIPs within 15 estimated road miles of every
 * reference origin, no cross-Hudson ZIPs, and no other job at a different ZIP
 * holding the team that day. Expected territory: the 83 ZIPs listed in
 * docs/data/auto-confirm-territory-nj-bergen-base-2026-12-08.csv (tests pin it).
 * Everything else that is serviceable stays requestable and is confirmed by a
 * person. Setting approved: false sends every request to manual review.
 */
const TERRITORIES = Object.freeze([
  Object.freeze({
    id: 'nj-bergen-base',
    operatorId: 'cardetail1',
    marketId: null, // capacity-lanes default market
    autoConfirm: Object.freeze({
      approved: true,
      approvalRef: 'owner-approval-2026-12-08-pr-459',
      approvedAt: '2026-12-08',
      distanceBasis: 'estimated_road_miles',
      maxRoadMiles: 15,
      origins: REFERENCE_ORIGINS,
      states: Object.freeze(['NJ']),
      crossHudson: false,
      sameDayTravel: 'identical_verified_zip_only',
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

/** USPS ZIP3 → state for the states the region touches; anything else is null. */
function stateForZip(zip) {
  const p = Number(String(zip).slice(0, 3));
  if (!Number.isFinite(p)) return null;
  if (p >= 70 && p <= 89) return 'NJ';
  if ((p >= 100 && p <= 149) || p === 5) return 'NY';
  if (p >= 60 && p <= 69) return 'CT';
  if (p >= 150 && p <= 196) return 'PA';
  return null;
}

/** ZIP at the end of a free-text address ("..., NJ 07650" / "07650-1234" / "..., NJ 07650, USA"). */
function addressZip(address) {
  const text = String(address || '').trim().replace(/[\s,]*\b(?:USA|US|United States)\.?$/i, '');
  const m = text.match(/(?:^|[^\d])(\d{5})(?:-\d{4})?\s*$/);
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

let _territoryOverride = null;
/** Tests only: replace the territory every evaluation uses (null restores). */
function setTerritoryOverride(t) { _territoryOverride = t || null; }

function territoryForZip(/* zip */) {
  // Single operator today. Future: resolve by capacity-lanes market ZIP prefixes.
  return _territoryOverride || TERRITORIES[0];
}

const R_MI = 3958.8;
const rad = (d) => (d * Math.PI) / 180;
function estimatedRoadMiles(a, b) {
  const h = Math.sin(rad(b.lat - a.lat) / 2) ** 2
    + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(rad(b.lon - a.lon) / 2) ** 2;
  return Math.round(2 * R_MI * Math.asin(Math.sqrt(h)) * Travel.ROAD_FACTOR);
}

/**
 * Pure classification of one ZIP. `territory` may be overridden (analysis and
 * tests only); production uses TERRITORIES, whose policy is not approved yet.
 * `miles` is the largest estimated road distance over the reference origins.
 */
function classifyZip(zip, { territory = null } = {}) {
  const z = zip5(zip);
  if (!z) return { reasons: ['geo_zip_missing'], zip: null, miles: null };
  const reasons = [];
  const t = territory || territoryForZip(z);
  if (!Travel.zipCoordIndex().has(z)) return { reasons: ['geo_zip_unknown'], zip: z, miles: null, territoryId: t.id };
  const ac = (t && t.autoConfirm) || {};
  const point = Travel.zipCoordIndex().get(z);
  const origins = Array.isArray(ac.origins) && ac.origins.length ? ac.origins : [COORD_BASE];
  const miles = Math.max(...origins.map((o) => estimatedRoadMiles(o, point)));
  if (!Travel.resolveTravelForZip(z)) reasons.push('geo_outside_service_area');
  if (!verifiedZips().has(z)) reasons.push('geo_point_unverified');
  if (sharedPointZips().has(z)) reasons.push('geo_point_shared');
  if (ac.approved !== true) reasons.push('geo_territory_not_approved');
  if (!Array.isArray(ac.states) || !ac.states.includes(stateForZip(z))) reasons.push('geo_state_not_automatic');
  const max = Number.isFinite(ac.maxRoadMiles) && ac.maxRoadMiles > 0 ? ac.maxRoadMiles : null;
  if (max == null || !(Number.isFinite(miles) && miles <= max)) reasons.push('geo_outside_auto_territory');
  if (Travel.crossHudsonSurchargeForZip(z) && ac.crossHudson !== true) reasons.push('geo_cross_hudson_manual');
  return { reasons: [...new Set(reasons)], zip: z, miles, territoryId: t.id };
}

/** Reasons for a booking. Never throws: an evaluation failure is a reason. */
function geographyReasons(booking, opts = {}) {
  try {
    const r = requestZip(booking);
    if (r.reason) return { reasons: [r.reason], territoryId: null, miles: null };
    const c = classifyZip(r.zip, opts);
    // Fail closed: with no ZIP in the address, only the booking ZIP speaks for the location.
    const reasons = addressZip((booking || {}).address) ? c.reasons : [...c.reasons, 'geo_address_zip_missing'];
    return { reasons, territoryId: c.territoryId || null, miles: c.miles };
  } catch {
    return { reasons: ['geo_unreadable'], territoryId: null, miles: null };
  }
}

const TEAM_COMMITMENTS = new Set(['confirmed', 'offer_hold', 'unknown']);

/**
 * Same-day travel feasibility. The fixed travel buffer cannot prove that the
 * team can drive between two jobs, and no paid routing is used, so any other
 * appointment holding the team that day sends this request to a person, unless
 * both are at the same verified (non-shared) ZIP. Unreadable occupancy, an
 * unreadable neighbour or a neighbour without a usable ZIP → manual.
 * `occupancy` is the day occupancy read by auto-confirmation (readDayOccupancy). Never throws.
 */
function sameDayTravelReasons(booking, occupancy) {
  try {
    if (!occupancy || occupancy.ok !== true) return ['geo_same_day_travel_unverified'];
    const self = String((booking && (booking.id || booking.bookingId)) || '');
    const others = (occupancy.occupants || []).filter((o) => TEAM_COMMITMENTS.has(o.commitment) && String(o.bookingId) !== self);
    if (!others.length) return [];
    const mine = requestZip(booking);
    const ok = (z) => z && verifiedZips().has(z) && !sharedPointZips().has(z);
    if (!mine.zip || !ok(mine.zip)) return ['geo_same_day_travel_unverified'];
    const books = occupancy.bookings instanceof Map ? occupancy.bookings : new Map();
    for (const o of others) {
      const key = String(o.bookingId);
      const b = books.get(key) || books.get(key.trim().toUpperCase().replace(/[^A-Z0-9-]/g, '').slice(0, 48)) || null;
      const theirs = b ? requestZip(b) : {};
      if (theirs.zip !== mine.zip) return ['geo_same_day_travel_unverified'];
    }
    return [];
  } catch {
    return ['geo_same_day_travel_unverified'];
  }
}

module.exports = {
  TERRITORIES,
  REFERENCE_ORIGINS,
  classifyZip,
  geographyReasons,
  sameDayTravelReasons,
  requestZip,
  addressZip,
  stateForZip,
  territoryForZip,
  setTerritoryOverride,
  verifiedZips,
  sharedPointZips,
  estimatedRoadMiles,
};
