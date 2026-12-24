// Commercial event timeline for one booking (Conversion Attribution V1).
//
// Read-only and pure. It rebuilds what happened to a booking, and when, from
// records the booking system already writes:
//   - booking_requested   finalizedAt (stamped by submit-booking at finalize)
//   - booking_confirmed   eventLog 'booking_confirmed' (booking-confirm.js)
//   - service_completed   eventLog completion actions, else the completedAt stamp
//   - payment_partial / service_paid   ledger settlement entries (occurredAt)
//   - refund_partial / refund_full     ledger refund entries (occurredAt)
//   - booking_cancelled   eventLog cancel actions, else the canceledAt stamp
//
// Dates come only from those historical stamps. Current status fields
// (jobStatus, paymentStatus, status) are never used to invent a date: a
// transition with no recorded time is reported with at=null and is never
// exported. Money comes only from server records (ledger, confirmation stamp).

'use strict';

const COMPLETION_ACTIONS = new Set([
  'complete_service', 'admin_tech_complete_service', 'approve_completion',
  // Technician portal completion (tech-complete-job): the first one dates the service.
  'job_completion_submitted',
]);
const CANCEL_ACTIONS = new Set(['booking_cancelled', 'cancellation_approved']);
const EVENT_LOG_PAYMENT_ACTIONS = new Set(['cash_received', 'card_on_site_recorded']);
const EVENT_TYPES = Object.freeze([
  'booking_requested', 'booking_confirmed', 'service_completed',
  'payment_partial', 'service_paid', 'refund_partial', 'refund_full',
  'booking_cancelled',
]);
// Any of these means the money picture for the booking is not trustworthy
// enough to report a paid conversion to Google.
const FINANCIAL_DISCREPANCY_WARNINGS = Object.freeze([
  'postgres_settlement_missing_from_blob',
  'cash_card_count_mismatch',
  'settlement_from_import_seed_undated',
  'ledger_entry_without_stable_id',
  'money_without_timestamp',
  'approved_amount_unknown',
  'event_log_refund_ignored_ledger_authoritative',
  'financial_source_unavailable',
]);

function isoOrNull(value) {
  if (value == null || value === '') return null;
  const ms = value instanceof Date ? value.getTime() : Date.parse(String(value));
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

function centsFromDollars(value) {
  if (value == null || value === '') return null;
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) return null;
  return Math.round(n * 100);
}

function positiveCents(value) {
  const n = Math.round(Number(value));
  return Number.isFinite(n) && n > 0 ? n : 0;
}

function eventLogOf(booking) {
  return Array.isArray(booking && booking.eventLog) ? booking.eventLog.filter((e) => e && typeof e === 'object') : [];
}

function firstLogAt(booking, actions) {
  const hits = eventLogOf(booking)
    .filter((e) => actions.has(String(e.action || '')))
    .map((e) => isoOrNull(e.at))
    .filter(Boolean)
    .sort();
  return hits[0] || null;
}

// Stripe object ids. The blob ledger stores a payment as providerEventId=pi_x;
// Postgres stores the same payment as providerEventId=settlement_pi_x and a
// refund as refund_re_x. Stripping those prefixes gives one stable identity.
const STRIPE_ID_RE = /^(pi|ch|py|re|pyr)_[A-Za-z0-9]+$/;
const SEED_ACTOR = 'blob_import_seed';

function stripeIdsOf(e) {
  const ids = new Set();
  [e.providerObjectId, e.providerEventId].forEach((v) => {
    if (v == null) return;
    const s = String(v).trim().replace(/^(settlement|refund)_/, '');
    if (STRIPE_ID_RE.test(s)) ids.add(s);
  });
  return ids;
}

/**
 * Normalize one source's rows and de-duplicate within that source using stable
 * identifiers only: Stripe id first, then the row's own entry id. Rows are
 * never merged because their amount or timestamp match: two real payments of
 * the same amount at the same second both count.
 */
function normalizeSource(rows, kind, source) {
  const out = [];
  const seenStripe = new Set();
  const seenIds = new Set();
  (Array.isArray(rows) ? rows : []).forEach((e) => {
    if (!e || typeof e !== 'object' || String(e.kind || '') !== kind) return;
    const amountCents = positiveCents(e.amountCents);
    if (!amountCents) return;
    const stripeIds = stripeIdsOf(e);
    if ([...stripeIds].some((id) => seenStripe.has(id))) return;
    const rowId = e.entryId || e.id || null;
    if (!stripeIds.size && rowId && seenIds.has(String(rowId))) return;
    stripeIds.forEach((id) => seenStripe.add(id));
    if (rowId) seenIds.add(String(rowId));
    out.push({
      kind,
      amountCents,
      at: isoOrNull(e.occurredAt),
      stripeIds,
      rowId: rowId ? String(rowId) : null,
      seed: e.actor === SEED_ACTOR,
      source,
    });
  });
  return out;
}

/**
 * Reconcile blob and Postgres money without double counting.
 *
 * Settlements: the blob ledger is the live authority. Postgres rows are added
 * only when they carry a Stripe id the blob does not have (a distinct, provably
 * different payment). Postgres cash/card rows have no stable shared id with the
 * blob (providerObjectId is just "cash"), so they are never added on top of a
 * blob ledger; a count mismatch is reported instead. The Postgres blob-import
 * seed is a SUM of blob money stamped with the import time: it is used only
 * when nothing else exists, and then it is undated.
 *
 * Refunds: Postgres is the authority (the blob ledger holds none). The legacy
 * eventLog refund_recorded entry is used only when no ledger refund exists,
 * because it can describe the same refund.
 */
function resolveMoney(booking, dbEntries = []) {
  const warnings = [];
  const blobEntries = booking && booking.ledger && Array.isArray(booking.ledger.entries) ? booking.ledger.entries : [];
  const db = Array.isArray(dbEntries) ? dbEntries : [];

  const blobS = normalizeSource(blobEntries, 'settlement', 'blob_ledger');
  const dbAllS = normalizeSource(db, 'settlement', 'postgres_ledger');
  const dbS = dbAllS.filter((r) => !r.seed);
  const dbSeeds = dbAllS.filter((r) => r.seed);
  let settlements;
  if (blobS.length) {
    const blobStripe = new Set();
    blobS.forEach((r) => r.stripeIds.forEach((id) => blobStripe.add(id)));
    const extra = dbS.filter((r) => r.stripeIds.size && ![...r.stripeIds].some((id) => blobStripe.has(id)));
    if (extra.length) warnings.push('postgres_settlement_missing_from_blob');
    const blobPlain = blobS.filter((r) => !r.stripeIds.size).length;
    const dbPlain = dbS.filter((r) => !r.stripeIds.size).length;
    if (dbPlain && dbPlain !== blobPlain) warnings.push('cash_card_count_mismatch');
    settlements = [...blobS, ...extra];
  } else if (dbS.length) {
    settlements = dbS;
  } else if (dbSeeds.length) {
    settlements = dbSeeds.map((r) => ({ ...r, at: null }));
    warnings.push('settlement_from_import_seed_undated');
  } else {
    settlements = eventLogMoney(booking).filter((m) => m.kind === 'settlement');
  }

  const ledgerRefunds = normalizeSource([...db, ...blobEntries], 'refund', 'postgres_ledger');
  let refunds = ledgerRefunds;
  const logRefunds = eventLogMoney(booking).filter((m) => m.kind === 'refund');
  if (!ledgerRefunds.length) refunds = logRefunds;
  else if (logRefunds.length) warnings.push('event_log_refund_ignored_ledger_authoritative');

  if ([...settlements, ...refunds].some((m) => m.rowId == null && !(m.stripeIds && m.stripeIds.size) && m.source !== 'event_log')) {
    warnings.push('ledger_entry_without_stable_id');
  }
  return { rows: [...settlements, ...refunds], warnings };
}

/** Back-compat name used by earlier callers/tests. */
function mergeLedgerEntries(booking, dbEntries = []) {
  return resolveMoney(booking, dbEntries).rows;
}

/** Older bookings closed by admin money actions before ledger entries existed. */
function eventLogMoney(booking) {
  const rows = [];
  eventLogOf(booking).forEach((e) => {
    const action = String(e.action || '');
    const cents = centsFromDollars(e.amount);
    if (!cents) return;
    if (EVENT_LOG_PAYMENT_ACTIONS.has(action)) rows.push({ kind: 'settlement', amountCents: cents, at: isoOrNull(e.at), source: 'event_log' });
    if (action === 'refund_recorded') rows.push({ kind: 'refund', amountCents: cents, at: isoOrNull(e.at), source: 'event_log' });
  });
  return rows;
}

function targetCents(booking, opts) {
  const fromQuote = opts && opts.approvedCents != null ? positiveCents(opts.approvedCents) : 0;
  if (fromQuote) return fromQuote;
  const ledgerApproved = positiveCents(booking && booking.ledger && booking.ledger.approvedCents);
  if (ledgerApproved) return ledgerApproved;
  return centsFromDollars(booking && booking.approvedFinalAmount) || 0;
}

/**
 * @param {object} booking  stored booking record
 * @param {object} [opts]
 * @param {Array}  [opts.ledgerEntries]  Postgres LedgerEntry rows for this booking
 * @param {number} [opts.approvedCents]  latest Quote.approvedCents, when known
 * @returns {{ events: Array, money: object, warnings: string[] }}
 */
function deriveCommercialEvents(booking, opts = {}) {
  const events = [];
  const warnings = [];
  if (!booking || typeof booking !== 'object') return { events, cancellationStanding: false, pendingRefund: false, financialDiscrepancies: [], money: emptyMoney(), warnings: ['no_booking'] };

  const requestedAt = isoOrNull(booking.finalizedAt);
  if (requestedAt) {
    events.push({ type: 'booking_requested', at: requestedAt, valueCents: null, source: 'finalizedAt' });
  }

  const confirmedAt = firstLogAt(booking, new Set(['booking_confirmed']));
  if (confirmedAt) {
    const stored = booking.confirmationAnalytics && booking.confirmationAnalytics.storedApprovedDollars;
    events.push({ type: 'booking_confirmed', at: confirmedAt, valueCents: centsFromDollars(stored), source: 'event_log' });
  }

  let completedAt = firstLogAt(booking, COMPLETION_ACTIONS);
  let completionSource = 'event_log';
  if (!completedAt) {
    completedAt = isoOrNull(booking.completedAt || booking.jobCompletedAt || booking.techCompletedAt);
    completionSource = 'completion_stamp';
  }
  if (completedAt) events.push({ type: 'service_completed', at: completedAt, valueCents: null, source: completionSource });

  const resolved = resolveMoney(booking, opts.ledgerEntries);
  const money = resolved.rows;
  warnings.push(...resolved.warnings);
  // Undated money still counts in totals but never becomes a dated event.
  if (money.some((m) => !m.at)) warnings.push('money_without_timestamp');
  // Equal timestamps: payments before refunds, so a same-second refund can
  // never make an earlier payment look unpaid or vice versa.
  const dated = money.filter((m) => m.at).sort((a, b) => a.at.localeCompare(b.at)
    || (a.kind === b.kind ? 0 : (a.kind === 'settlement' ? -1 : 1)));

  const target = targetCents(booking, opts);
  let gross = 0;
  let refunded = 0;
  let paidAt = null;
  dated.forEach((m) => {
    if (m.kind === 'settlement') {
      gross += m.amountCents;
      const net = gross - refunded;
      if (!paidAt && target > 0 && net >= target) {
        paidAt = m.at;
        events.push({ type: 'service_paid', at: m.at, valueCents: net, source: m.source });
      } else if (!paidAt) {
        events.push({ type: 'payment_partial', at: m.at, valueCents: m.amountCents, source: m.source });
      }
    } else {
      refunded += m.amountCents;
      const full = refunded >= gross && gross > 0;
      events.push({
        type: full ? 'refund_full' : 'refund_partial',
        at: m.at,
        valueCents: m.amountCents,
        netAfterCents: Math.max(0, gross - refunded),
        source: m.source,
      });
    }
  });
  if (!target && gross > 0) warnings.push('approved_amount_unknown');

  let cancelledAt = firstLogAt(booking, CANCEL_ACTIONS);
  if (!cancelledAt) cancelledAt = isoOrNull(booking.canceledAt || booking.cancelledAt);
  if (cancelledAt) events.push({ type: 'booking_cancelled', at: cancelledAt, valueCents: null, source: 'event_log' });

  // A status that says a transition happened, with no stamp for it, is
  // reported but never dated from the current time.
  const js = String(booking.jobStatus || '').toLowerCase();
  if (!confirmedAt && /confirmed|scheduled|assigned/.test(String(booking.appointmentStatus || '').toLowerCase())) {
    warnings.push('confirmed_without_timestamp');
  }
  if (!cancelledAt && (js === 'cancelled' || /cancel/.test(String(booking.status || '').toLowerCase()))) {
    warnings.push('cancelled_without_timestamp');
  }

  // A cancellation stands only if nothing re-confirmed the booking afterwards
  // and the record is still cancelled now. Used to avoid exporting, never to
  // date anything.
  const lastConfirmAt = eventLogOf(booking)
    .filter((e) => e.action === 'booking_confirmed').map((e) => isoOrNull(e.at)).filter(Boolean).sort().pop() || null;
  const stillCancelled = String(booking.jobStatus || '').toLowerCase() === 'cancelled'
    || /cancel/.test(String(booking.status || '').toLowerCase())
    || /cancel/.test(String(booking.appointmentStatus || '').toLowerCase());
  const cancellationStanding = !!(cancelledAt && stillCancelled && (!lastConfirmAt || lastConfirmAt <= cancelledAt));

  events.sort((a, b) => a.at.localeCompare(b.at) || EVENT_TYPES.indexOf(a.type) - EVENT_TYPES.indexOf(b.type));
  const allSettled = money.filter((m) => m.kind === 'settlement').reduce((s, m) => s + m.amountCents, 0);
  const allRefunded = money.filter((m) => m.kind === 'refund').reduce((s, m) => s + m.amountCents, 0);
  // Postgres could not be read: refunds and Stripe payments may be missing.
  if (opts.financialUnavailable === true) warnings.push('financial_source_unavailable');
  const uniqueWarnings = [...new Set(warnings)];
  return {
    events,
    cancellationStanding,
    pendingRefund: opts.pendingRefund === true,
    financialDiscrepancies: uniqueWarnings.filter((w) => FINANCIAL_DISCREPANCY_WARNINGS.includes(w)),
    money: {
      targetCents: target || null,
      grossSettledCents: allSettled,
      refundedCents: allRefunded,
      netRevenueCents: Math.max(0, allSettled - allRefunded),
      paidAt,
      sources: [...new Set(money.map((m) => m.source))],
    },
    warnings: uniqueWarnings,
  };
}

function emptyMoney() {
  return { targetCents: null, grossSettledCents: 0, refundedCents: 0, netRevenueCents: 0, paidAt: null, sources: [] };
}

function firstEvent(timeline, type) {
  return (timeline && timeline.events || []).find((e) => e.type === type) || null;
}

module.exports = {
  EVENT_TYPES,
  FINANCIAL_DISCREPANCY_WARNINGS,
  deriveCommercialEvents,
  mergeLedgerEntries,
  resolveMoney,
  firstEvent,
};
