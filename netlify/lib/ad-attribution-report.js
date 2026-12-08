// Conversion Attribution V1 — admin report (pure computation, no I/O).
//
// Cohort: bookings whose request (finalizedAt) falls in [from, to). Each
// cohort booking is followed through its real event timeline
// (commercial-events.js), including confirmations, payments and refunds that
// happen after the period. Spend is not stored in the site, so the admin enters
// the cost of ONE campaign for the same period; cost metrics are computed only
// for that campaign's bookings and are null without a campaign, so unrelated
// campaigns' spend and revenue are never mixed.
//
// Attribution classes:
//   click_id         consented Google click ID on the booking
//   utm_paid_google  utm_source=google with a paid medium, no usable click ID
//   utm_other        other UTM-tagged traffic, no usable click ID
//   unattributed     no signal, or nothing captured on the booking
// Campaign membership uses one coherent touch (the last tagged touch), never a
// mix of first-touch and last-touch fields.
//
// Output carries booking IDs, campaign tags, dates and amounts only. No names,
// e-mails, phones, addresses, click IDs or hashes.

'use strict';

const { classifyAttribution, attributionTouch, exportableClickId } = require('./ad-attribution');
const { deriveCommercialEvents, firstEvent } = require('./commercial-events');
const { hashEmail, hashPhone } = require('./google-ads-export');

const REPORT_CLASSES = Object.freeze(['click_id', 'utm_paid_google', 'utm_other', 'unattributed']);
const PAID_MEDIUMS = new Set(['cpc', 'ppc', 'paid', 'paidsearch', 'paid_search', 'sem']);

function reportEnabled(env = process.env) {
  return String(env.CD1_AD_ATTRIBUTION_REPORT || '').trim().toLowerCase() === 'on';
}

/** Tags of the single attribution touch, the same touch the click ID comes from. */
function tagsOf(attribution) {
  const touch = attributionTouch(attribution) || {};
  return {
    utmSource: touch.utm_source || null,
    utmMedium: touch.utm_medium || null,
    utmCampaign: touch.utm_campaign || null,
  };
}

function reportClass(attribution) {
  if (!attribution || typeof attribution !== 'object') return 'unattributed';
  const base = classifyAttribution(attribution);
  if (base === 'click_id') return 'click_id';
  if (base === 'utm') {
    const tags = tagsOf(attribution);
    const source = String(tags.utmSource || '').toLowerCase();
    const medium = String(tags.utmMedium || '').toLowerCase();
    return source === 'google' && PAID_MEDIUMS.has(medium) ? 'utm_paid_google' : 'utm_other';
  }
  return 'unattributed';
}

/**
 * Distinct paying customers: bookings sharing a normalized e-mail OR an E.164
 * phone are one customer (union-find). Hashes stay in memory only.
 */
function countDistinctCustomers(bookings) {
  const parent = new Map();
  const find = (x) => {
    while (parent.get(x) !== x) { parent.set(x, parent.get(parent.get(x))); x = parent.get(x); }
    return x;
  };
  const add = (x) => { if (!parent.has(x)) parent.set(x, x); };
  const union = (a, b) => { const ra = find(a); const rb = find(b); if (ra !== rb) parent.set(ra, rb); };
  bookings.forEach((b) => {
    const node = `b:${b.id}`;
    add(node);
    [hashEmail(b.email || b.customerEmail), hashPhone(b.phone || b.customerPhone)]
      .filter(Boolean)
      .forEach((h) => { const k = `h:${h}`; add(k); union(node, k); });
  });
  return new Set(bookings.map((b) => find(`b:${b.id}`))).size;
}

function identityKeys(b) {
  return [hashEmail(b.email || b.customerEmail), hashPhone(b.phone || b.customerPhone)].filter(Boolean);
}

/**
 * Earliest booking request (finalizedAt) on record per e-mail/phone hash, over
 * every non-draft booking passed in. Hashes stay in memory only.
 */
function earliestRequestByIdentity(bookings) {
  const earliest = new Map();
  bookings.forEach((b) => {
    if (!b || b.isDraft === true) return;
    const ms = Date.parse(b.finalizedAt || '');
    if (!Number.isFinite(ms)) return;
    identityKeys(b).forEach((k) => { if (!earliest.has(k) || ms < earliest.get(k)) earliest.set(k, ms); });
  });
  return earliest;
}

function emptyBucket() {
  return {
    requested: 0, confirmed: 0, completed: 0, paidBookings: 0, paidCustomers: 0,
    cancelled: 0, refunded: 0, pendingRefund: 0, netCollectedCents: 0,
  };
}

function inRange(iso, fromMs, toMs) {
  const ms = Date.parse(iso || '');
  if (!Number.isFinite(ms)) return false;
  if (fromMs != null && ms < fromMs) return false;
  if (toMs != null && ms >= toMs) return false;
  return true;
}

/**
 * @param {object} input
 * @param {Array}  input.bookings          stored booking records
 * @param {object} [input.financial]       { [bookingId]: { ledgerEntries, approvedCents, pendingRefund } }
 * @param {string} [input.from] ISO        cohort start (inclusive)
 * @param {string} [input.to]   ISO        cohort end (exclusive)
 * @param {string} [input.campaign]        utm_campaign whose spend is entered
 * @param {number} [input.spendCents]      that campaign's cost for the period
 */
function buildAttributionReport(input = {}) {
  const fromMs = input.from ? Date.parse(input.from) : null;
  const toMs = input.to ? Date.parse(input.to) : null;
  const financial = input.financial || {};
  const campaign = input.campaign ? String(input.campaign).trim().toLowerCase() : null;
  const rawSpend = input.spendCents;
  const spendCents = rawSpend != null && rawSpend !== '' && Number.isFinite(Number(rawSpend)) && Number(rawSpend) >= 0
    ? Math.round(Number(rawSpend)) : null;

  const buckets = {};
  REPORT_CLASSES.forEach((c) => { buckets[c] = emptyBucket(); });
  // Every cohort booking, attributed or not: requests, confirmations, payments
  // and refunds are complete here even when visitors declined consent.
  const totals = emptyBucket();
  const paidAll = [];
  const campaignScope = emptyBucket();
  const paidByClass = {};
  REPORT_CLASSES.forEach((c) => { paidByClass[c] = []; });
  const paidInCampaign = [];
  const rows = [];
  const warnings = {};
  let notCaptured = 0;
  let clickIdWithoutCampaign = 0;
  let financialDiscrepancyBookings = 0;

  (Array.isArray(input.bookings) ? input.bookings : []).forEach((booking) => {
    if (!booking || !booking.id || booking.isDraft === true) return;
    if (!inRange(booking.finalizedAt, fromMs, toMs)) return;
    const attribution = booking.adAttribution || null;
    if (!attribution) notCaptured += 1;
    const cls = reportClass(attribution);
    const tags = tagsOf(attribution);
    if (cls === 'click_id' && !tags.utmCampaign) clickIdWithoutCampaign += 1;
    const timeline = deriveCommercialEvents(booking, { ...(financial[booking.id] || {}), financialUnavailable: input.financialUnavailable === true });
    if (timeline.financialDiscrepancies.length) financialDiscrepancyBookings += 1;
    timeline.warnings.forEach((w) => { warnings[w] = (warnings[w] || 0) + 1; });

    const confirmed = firstEvent(timeline, 'booking_confirmed');
    const completed = firstEvent(timeline, 'service_completed');
    const paid = firstEvent(timeline, 'service_paid');
    const cancelled = firstEvent(timeline, 'booking_cancelled');
    const refund = (timeline.events || []).find((e) => e.type === 'refund_partial' || e.type === 'refund_full');
    const inCampaign = !!campaign
      && (cls === 'click_id' || cls === 'utm_paid_google')
      && String(tags.utmCampaign || '').toLowerCase() === campaign;

    const targets = [buckets[cls], totals];
    if (inCampaign) targets.push(campaignScope);
    targets.forEach((b) => {
      b.requested += 1;
      if (confirmed) b.confirmed += 1;
      if (completed) b.completed += 1;
      if (paid) b.paidBookings += 1;
      if (cancelled) b.cancelled += 1;
      if (refund) b.refunded += 1;
      if (timeline.pendingRefund) b.pendingRefund += 1;
      b.netCollectedCents += timeline.money.netRevenueCents;
    });
    if (paid) {
      paidAll.push(booking);
      paidByClass[cls].push(booking);
      if (inCampaign) paidInCampaign.push(booking);
    }

    rows.push({
      bookingId: booking.id,
      attributionClass: cls,
      hasClickId: !!exportableClickId(attribution),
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
      netCollectedCents: timeline.money.netRevenueCents,
      inCampaign,
      warnings: timeline.warnings,
      financialDiscrepancies: timeline.financialDiscrepancies,
    });
  });

  REPORT_CLASSES.forEach((c) => { buckets[c].paidCustomers = countDistinctCustomers(paidByClass[c]); });
  totals.paidCustomers = countDistinctCustomers(paidAll);
  campaignScope.paidCustomers = countDistinctCustomers(paidInCampaign);
  // New customer: a paying campaign customer with no booking request on record
  // before the period (same e-mail or phone). Needs the booking history before
  // the period; without it new customers are unknown.
  const history = Array.isArray(input.priorBookings) ? input.priorBookings : null;
  let newPaidCustomers = null;
  let newCustomerUnidentified = 0;
  if (history) {
    const cohortAll = (Array.isArray(input.bookings) ? input.bookings : []);
    const earliest = earliestRequestByIdentity(history.concat(cohortAll));
    const firstTimers = paidInCampaign.filter((b) => {
      const keys = identityKeys(b);
      if (!keys.length) { newCustomerUnidentified += 1; return false; }
      return keys.every((k) => fromMs == null || earliest.get(k) >= fromMs);
    });
    newPaidCustomers = countDistinctCustomers(firstTimers);
  }
  campaignScope.newPaidCustomers = newPaidCustomers;
  const attributed = totals.requested - notCaptured;
  const coverage = {
    cohortBookings: totals.requested,
    withAttribution: attributed,
    withoutAttribution: notCaptured,
    attributedShare: totals.requested ? Math.round((attributed / totals.requested) * 1000) / 1000 : null,
    // Bookings from visitors who declined Analytics and Marketing carry no
    // attribution by design, so campaign counts miss some of the campaign's
    // bookings. Attribution is last tagged touch, which can also credit a
    // booking the campaign did not cause. Campaign metrics are estimates, not
    // bounds. Totals above include every booking.
    campaignMetricsAre: 'estimates_last_tagged_touch_consented_only',
  };

  const costable = campaign != null && spendCents != null;
  const metrics = {
    campaign,
    spendCents: costable ? spendCents : null,
    confirmedBookingCpaCents: costable && campaignScope.confirmed ? Math.round(spendCents / campaignScope.confirmed) : null,
    // Spend per distinct paying customer (new and returning).
    costPerPayingCustomerCents: costable && campaignScope.paidCustomers ? Math.round(spendCents / campaignScope.paidCustomers) : null,
    // New-customer CAC: spend per distinct paying campaign customer with no
    // booking request before the period. Null without booking history.
    newCustomerCacCents: costable && newPaidCustomers ? Math.round(spendCents / newPaidCustomers) : null,
    attributedNetCollectedCents: campaign ? campaignScope.netCollectedCents : null,
    roas: costable && spendCents > 0 ? Math.round((campaignScope.netCollectedCents / spendCents) * 100) / 100 : null,
  };

  const notes = ['cohort_by_request_date: outcomes after the period are included for bookings requested in it'];
  if (!campaign) notes.push('campaign_not_selected: cost metrics need one campaign and its spend for the same period');
  else if (spendCents == null) notes.push('spend_not_provided: enter this campaign cost for the same period');
  if (notCaptured) {
    notes.push(`${notCaptured} booking(s) have no captured attribution (requested before capture was enabled, the visitor did not give Analytics or Marketing consent, or the link had no campaign tags); they are counted in totals and as unattributed`);
    if (campaign) notes.push('consent_gap: campaign results count only bookings from visitors who gave Analytics or Marketing consent and arrived with this campaign tag; declined-consent bookings of this campaign are missing, so CPA and cost per customer tend to be overstated and ROAS understated, but this is not guaranteed');
  }
  if (campaign) notes.push('last_touch_estimate: a booking is credited to the last tagged visit before it; a customer who would have booked anyway, or who reused a tagged link, is still credited, so campaign figures are estimates, not bounds');
  if (campaign && history == null) notes.push('new_customers_unknown: booking history before the period was not provided, so new-customer CAC is not computed');
  if (newCustomerUnidentified) notes.push(`${newCustomerUnidentified} paid campaign booking(s) have no usable e-mail or phone and are not counted as new customers`);
  notes.push('refund_timing: net collected reflects payments and refunds recorded up to now; a later refund lowers it, so re-run the report for past periods');
  if (totals.pendingRefund) notes.push(`${totals.pendingRefund} booking(s) have a refund in progress that is not yet subtracted`);
  if (financialDiscrepancyBookings) notes.push(`${financialDiscrepancyBookings} booking(s) have financial discrepancies: their paid conversions are not exported and their revenue needs review`);
  if (clickIdWithoutCampaign) notes.push(`${clickIdWithoutCampaign} click-ID booking(s) carry no utm_campaign and cannot be assigned to a campaign`);

  rows.sort((a, b) => String(b.requestedAt || '').localeCompare(String(a.requestedAt || '')));
  return {
    period: { from: input.from || null, to: input.to || null },
    totals,
    coverage,
    classes: buckets,
    campaignScope,
    financialDiscrepancyBookings,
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
  countDistinctCustomers,
  buildAttributionReport,
};
