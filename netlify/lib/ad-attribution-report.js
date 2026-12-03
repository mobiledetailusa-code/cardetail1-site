// Conversion Attribution V1 — admin report (pure computation, no I/O).
//
// Cohort: bookings whose request (finalizedAt) falls in [from, to). For each
// cohort booking the report follows the real event timeline from
// commercial-events.js. Spend is not stored anywhere in the site, so the admin
// supplies it for the same period (from the Google Ads UI); without it every
// cost metric is null instead of a guess.
//
// Attribution classes:
//   click_id         consented Google click ID on the booking
//   utm_paid_google  utm_source=google with a paid medium, no usable click ID
//   utm_other        other UTM-tagged traffic
//   unknown          no signal, or no attribution captured on the booking
// "Paid search" metrics use click_id + utm_paid_google.
//
// Output carries booking IDs, campaign tags, dates and amounts only. No names,
// e-mails, phones, addresses or click IDs.

'use strict';

const { classifyAttribution, hasClickId } = require('./ad-attribution');
const { deriveCommercialEvents, firstEvent } = require('./commercial-events');
const { hashEmail, hashPhone } = require('./google-ads-export');

const REPORT_CLASSES = Object.freeze(['click_id', 'utm_paid_google', 'utm_other', 'unknown']);
const PAID_MEDIUMS = new Set(['cpc', 'ppc', 'paid', 'paidsearch', 'paid_search', 'sem']);

function reportEnabled(env = process.env) {
  return String(env.CD1_AD_ATTRIBUTION_REPORT || '').trim().toLowerCase() === 'on';
}

function tagsOf(attribution) {
  const a = attribution || {};
  const t = a.lastTouch || {};
  const pick = (key) => a[key] || t[key] || (a.firstTouch && a.firstTouch[key]) || null;
  return {
    utmSource: pick('utm_source'),
    utmMedium: pick('utm_medium'),
    utmCampaign: pick('utm_campaign'),
  };
}

function reportClass(attribution) {
  if (!attribution || typeof attribution !== 'object') return 'unknown';
  const base = classifyAttribution(attribution);
  if (base === 'click_id') return 'click_id';
  if (base === 'utm') {
    const tags = tagsOf(attribution);
    const source = String(tags.utmSource || '').toLowerCase();
    const medium = String(tags.utmMedium || '').toLowerCase();
    return source === 'google' && PAID_MEDIUMS.has(medium) ? 'utm_paid_google' : 'utm_other';
  }
  return 'unknown';
}

function customerKey(booking) {
  // In-memory only, to count distinct paying customers. Never returned.
  return hashEmail(booking.email || booking.customerEmail)
    || hashPhone(booking.phone || booking.customerPhone)
    || `booking:${booking.id}`;
}

function emptyBucket() {
  return {
    requested: 0, confirmed: 0, completed: 0, paidBookings: 0, paidCustomers: 0,
    cancelled: 0, refunded: 0, attributedRevenueCents: 0,
  };
}

function inRange(iso, fromMs, toMs) {
  const ms = Date.parse(iso || '');
  if (!Number.isFinite(ms)) return false;
  if (fromMs != null && ms < fromMs) return false;
  if (toMs != null && ms >= toMs) return false;
  return true;
}

function ratio(numerator, denominator) {
  if (numerator == null || !denominator) return null;
  return Math.round((numerator / denominator) * 100) / 100;
}

/**
 * @param {object} input
 * @param {Array}  input.bookings          stored booking records
 * @param {object} [input.financial]       { [bookingId]: { ledgerEntries, approvedCents } }
 * @param {string} [input.from] ISO        cohort start (inclusive)
 * @param {string} [input.to]   ISO        cohort end (exclusive)
 * @param {number} [input.spendCents]      admin-entered ad spend for the period
 * @param {string} [input.campaign]        utm_campaign filter for paid search
 */
function buildAttributionReport(input = {}) {
  const fromMs = input.from ? Date.parse(input.from) : null;
  const toMs = input.to ? Date.parse(input.to) : null;
  const financial = input.financial || {};
  const campaign = input.campaign ? String(input.campaign).trim().toLowerCase() : null;
  const spendCents = Number.isFinite(Number(input.spendCents)) && Number(input.spendCents) >= 0 && input.spendCents !== null && input.spendCents !== ''
    ? Math.round(Number(input.spendCents)) : null;

  const buckets = {};
  REPORT_CLASSES.forEach((c) => { buckets[c] = emptyBucket(); });
  const paidSearch = emptyBucket();
  const paidCustomerSets = { all: {}, paidSearch: new Set() };
  REPORT_CLASSES.forEach((c) => { paidCustomerSets.all[c] = new Set(); });
  const rows = [];
  const warnings = {};
  let notCaptured = 0;

  (Array.isArray(input.bookings) ? input.bookings : []).forEach((booking) => {
    if (!booking || !booking.id || booking.isDraft === true) return;
    if (!inRange(booking.finalizedAt, fromMs, toMs)) return;
    const attribution = booking.adAttribution || null;
    if (!attribution) notCaptured += 1;
    const cls = reportClass(attribution);
    const tags = tagsOf(attribution);
    const fin = financial[booking.id] || {};
    const timeline = deriveCommercialEvents(booking, fin);
    timeline.warnings.forEach((w) => { warnings[w] = (warnings[w] || 0) + 1; });

    const confirmed = firstEvent(timeline, 'booking_confirmed');
    const completed = firstEvent(timeline, 'service_completed');
    const paid = firstEvent(timeline, 'service_paid');
    const cancelled = firstEvent(timeline, 'booking_cancelled');
    const refund = (timeline.events || []).find((e) => e.type === 'refund_partial' || e.type === 'refund_full');
    const inPaidSearch = (cls === 'click_id' || cls === 'utm_paid_google')
      && (!campaign || String(tags.utmCampaign || '').toLowerCase() === campaign);

    const targets = [buckets[cls]];
    if (inPaidSearch) targets.push(paidSearch);
    targets.forEach((b) => {
      b.requested += 1;
      if (confirmed) b.confirmed += 1;
      if (completed) b.completed += 1;
      if (paid) b.paidBookings += 1;
      if (cancelled) b.cancelled += 1;
      if (refund) b.refunded += 1;
      b.attributedRevenueCents += timeline.money.netRevenueCents;
    });
    if (paid) {
      const key = customerKey(booking);
      paidCustomerSets.all[cls].add(key);
      if (inPaidSearch) paidCustomerSets.paidSearch.add(key);
    }

    rows.push({
      bookingId: booking.id,
      attributionClass: cls,
      hasClickId: hasClickId(attribution),
      consentWithdrawn: !!(attribution && attribution.consent && attribution.consent.withdrawnAt),
      utmSource: tags.utmSource,
      utmMedium: tags.utmMedium,
      utmCampaign: tags.utmCampaign,
      landingPage: attribution ? (attribution.landingPage || null) : null,
      requestedAt: booking.finalizedAt || null,
      confirmedAt: confirmed ? confirmed.at : null,
      completedAt: completed ? completed.at : null,
      paidAt: paid ? paid.at : null,
      cancelledAt: cancelled ? cancelled.at : null,
      netRevenueCents: timeline.money.netRevenueCents,
      paidSearch: inPaidSearch,
      warnings: timeline.warnings,
    });
  });

  REPORT_CLASSES.forEach((c) => { buckets[c].paidCustomers = paidCustomerSets.all[c].size; });
  paidSearch.paidCustomers = paidCustomerSets.paidSearch.size;

  const metrics = {
    spendCents,
    confirmedBookingCpaCents: spendCents == null ? null : (paidSearch.confirmed ? Math.round(spendCents / paidSearch.confirmed) : null),
    paidCustomerCpaCents: spendCents == null ? null : (paidSearch.paidCustomers ? Math.round(spendCents / paidSearch.paidCustomers) : null),
    attributedRevenueCents: paidSearch.attributedRevenueCents,
    roas: spendCents ? ratio(paidSearch.attributedRevenueCents, spendCents) : null,
  };

  const notes = [];
  if (spendCents == null) notes.push('spend_not_provided: enter the Google Ads cost for the same period to compute CPA and ROAS');
  if (campaign) notes.push(`paid_search_filtered_by_utm_campaign=${campaign}`);
  if (notCaptured) notes.push(`${notCaptured} booking(s) have no captured attribution (before capture was enabled, or none sent)`);

  rows.sort((a, b) => String(b.requestedAt || '').localeCompare(String(a.requestedAt || '')));
  return {
    period: { from: input.from || null, to: input.to || null },
    classes: buckets,
    paidSearch,
    metrics,
    rows,
    warnings,
    notes,
  };
}

module.exports = {
  REPORT_CLASSES,
  reportEnabled,
  reportClass,
  buildAttributionReport,
};
