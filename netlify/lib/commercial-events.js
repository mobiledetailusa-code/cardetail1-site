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
]);
const CANCEL_ACTIONS = new Set(['booking_cancelled', 'cancellation_approved']);
const EVENT_LOG_PAYMENT_ACTIONS = new Set(['cash_received', 'card_on_site_recorded']);
const EVENT_TYPES = Object.freeze([
  'booking_requested', 'booking_confirmed', 'service_completed',
  'payment_partial', 'service_paid', 'refund_partial', 'refund_full',
  'booking_cancelled',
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

/**
 * Merge the blob ledger (booking.ledger.entries, the live authority) with any
 * Postgres LedgerEntry rows. The same Stripe money can appear in both, so rows
 * are de-duplicated by provider identity first, then by entry id.
 */
function mergeLedgerEntries(booking, dbEntries = []) {
  const blob = Array.isArray(booking && booking.ledger && booking.ledger.entries) ? booking.ledger.entries : [];
  const out = [];
  const seen = new Set();
  const keyOf = (e) => {
    const kind = String(e.kind || '');
    const provider = e.providerEventId || e.providerObjectId || e.stripeEventId;
    if (provider) return `p:${kind}:${provider}`;
    const id = e.entryId || e.id;
    return id ? `i:${kind}:${id}` : null;
  };
  [...blob, ...(Array.isArray(dbEntries) ? dbEntries : [])].forEach((e) => {
    if (!e || typeof e !== 'object') return;
    const kind = String(e.kind || '');
    if (kind !== 'settlement' && kind !== 'refund') return;
    const amountCents = positiveCents(e.amountCents);
    const at = isoOrNull(e.occurredAt || e.recordedAt);
    if (!amountCents) return;
    const key = keyOf(e);
    if (key && seen.has(key)) return;
    if (key) seen.add(key);
    out.push({ kind, amountCents, at, method: e.method || null, source: 'ledger' });
  });
  return out;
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
  if (!booking || typeof booking !== 'object') return { events, money: emptyMoney(), warnings: ['no_booking'] };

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

  let money = mergeLedgerEntries(booking, opts.ledgerEntries);
  if (!money.length) money = eventLogMoney(booking);
  // Undated money still counts in totals but never becomes a dated event.
  if (money.some((m) => !m.at)) warnings.push('money_without_timestamp');
  const dated = money.filter((m) => m.at).sort((a, b) => a.at.localeCompare(b.at));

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

  events.sort((a, b) => a.at.localeCompare(b.at) || EVENT_TYPES.indexOf(a.type) - EVENT_TYPES.indexOf(b.type));
  const allSettled = money.filter((m) => m.kind === 'settlement').reduce((s, m) => s + m.amountCents, 0);
  const allRefunded = money.filter((m) => m.kind === 'refund').reduce((s, m) => s + m.amountCents, 0);
  return {
    events,
    money: {
      targetCents: target || null,
      grossSettledCents: allSettled,
      refundedCents: allRefunded,
      netRevenueCents: Math.max(0, allSettled - allRefunded),
      paidAt,
      source: money.length ? money[0].source : null,
    },
    warnings,
  };
}

function emptyMoney() {
  return { targetCents: null, grossSettledCents: 0, refundedCents: 0, netRevenueCents: 0, paidAt: null, source: null };
}

function firstEvent(timeline, type) {
  return (timeline && timeline.events || []).find((e) => e.type === type) || null;
}

module.exports = {
  EVENT_TYPES,
  deriveCommercialEvents,
  mergeLedgerEntries,
  firstEvent,
};
