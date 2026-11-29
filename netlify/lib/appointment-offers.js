'use strict';

/**
 * Alternative Appointment Negotiation — capacity, state and integration
 * contracts (PR #438). NOT ACTIVE: no endpoint, page, notification or
 * production store write uses this module yet. The QuickOps negotiation
 * workflow is implemented in the confirmation and alternative-offer phase.
 *
 * Offer lifecycle (one active offer per booking):
 *
 *   offered ──send──► awaiting_customer ──accept──► accepted ──confirmed──► confirmed
 *      │                    │  │  │                    └──(capacity/terms lost)──► acceptance_failed
 *      │                    │  │  └─decline / request_another_time──► declined
 *      │                    │  └─expire (hold ≤ 4 h)──► expired
 *      ├─withdraw / replace─┴──► withdrawn / replaced
 *      └─expire──► expired
 *
 * Capacity: the offered operational interval is held as an `offer_hold`
 * (capacity-engine.reserveConfirmedInterval) for at most four hours and never
 * overrides confirmed occupancy. Acceptance converts it atomically to
 * `confirmed` under the day lock, then confirms through the single #436 path
 * (booking-confirm.confirmAppointment). Decline / expiry / withdrawal release
 * only the hold (releaseOfferHold); the original request place stays until
 * the request itself is decided.
 */

const crypto = require('crypto');
const CE = require('./capacity-engine');
const availability = require('./operational-availability');
const Schedule = require('./booking-schedule');
const { SLOT_TO_ARRIVAL_WINDOW, ARRIVAL_WINDOW_LABELS } = require('./arrival-windows');
const { bookingRef } = require('./tech-security');

const CONTRACT_VERSION = 1;
const OFFER_STORE = 'cd1-appointment-offers';
const OFFER_HOLD_MAX_MS = 4 * 60 * 60 * 1000;
const TOKEN_PREFIX = 'aof_';
const TOKEN_PURPOSE = 'appointment_offer';
const MAX_HISTORY = 100;

const OFFER_STATUS = Object.freeze({
  OFFERED: 'offered',
  AWAITING: 'awaiting_customer',
  ACCEPTED: 'accepted',
  CONFIRMED: 'confirmed',
  ACCEPTANCE_FAILED: 'acceptance_failed',
  DECLINED: 'declined',
  EXPIRED: 'expired',
  WITHDRAWN: 'withdrawn',
  REPLACED: 'replaced',
});
const ACTIVE = new Set([OFFER_STATUS.OFFERED, OFFER_STATUS.AWAITING, OFFER_STATUS.ACCEPTED]);
const HOLDING = new Set([OFFER_STATUS.OFFERED, OFFER_STATUS.AWAITING, OFFER_STATUS.ACCEPTED]);
const TERMINAL = new Set([OFFER_STATUS.CONFIRMED, OFFER_STATUS.ACCEPTANCE_FAILED, OFFER_STATUS.DECLINED, OFFER_STATUS.EXPIRED, OFFER_STATUS.WITHDRAWN, OFFER_STATUS.REPLACED]);

/** event → { from: [...], to } */
const TRANSITIONS = Object.freeze({
  send: { from: [OFFER_STATUS.OFFERED], to: OFFER_STATUS.AWAITING },
  accept: { from: [OFFER_STATUS.AWAITING], to: OFFER_STATUS.ACCEPTED },
  confirm_done: { from: [OFFER_STATUS.ACCEPTED], to: OFFER_STATUS.CONFIRMED },
  acceptance_failed: { from: [OFFER_STATUS.ACCEPTED], to: OFFER_STATUS.ACCEPTANCE_FAILED },
  decline: { from: [OFFER_STATUS.AWAITING], to: OFFER_STATUS.DECLINED },
  request_another_time: { from: [OFFER_STATUS.AWAITING], to: OFFER_STATUS.DECLINED },
  expire: { from: [OFFER_STATUS.OFFERED, OFFER_STATUS.AWAITING], to: OFFER_STATUS.EXPIRED },
  withdraw: { from: [OFFER_STATUS.OFFERED, OFFER_STATUS.AWAITING], to: OFFER_STATUS.WITHDRAWN },
  replace: { from: [OFFER_STATUS.OFFERED, OFFER_STATUS.AWAITING], to: OFFER_STATUS.REPLACED },
});

/** QuickOps labels (booking-level negotiation status). */
const QUICKOPS_LABEL = Object.freeze({
  pending_review: 'Pending Review',
  offered: 'Alternative Offered',
  awaiting_customer: 'Awaiting Customer Acceptance',
  accepted: 'Alternative Accepted',
  declined: 'Offer Declined',
  expired: 'Offer Expired',
  withdrawn: 'Offer Withdrawn',
  replaced: 'Alternative Offered',
  acceptance_failed: 'Pending Review',
  confirmed: 'Confirmed',
});

/* --------------------------------------------------------------- helpers */

function slotOf(input) {
  const parts = availability.isoDateParts(input && input.date);
  const time = Schedule.normalizePreferredTime(input && input.startTime);
  if (!parts || !time) return null;
  const win = input.arrivalWindow && ARRIVAL_WINDOW_LABELS[input.arrivalWindow] ? input.arrivalWindow : (SLOT_TO_ARRIVAL_WINDOW[time] || null);
  return { date: parts.iso, startTime: time, arrivalWindow: win };
}

function vehiclesOf(booking) {
  const nested = booking && booking.service && Array.isArray(booking.service.vehicles) ? booking.service.vehicles : null;
  if (nested && nested.length) return nested;
  return Array.isArray(booking && booking.vehicles) ? booking.vehicles : [];
}

/** Fingerprint of the agreed service: packages, classes, add-ons and quantities. */
function serviceFingerprint(booking) {
  const body = vehiclesOf(booking).map((v) => ({
    p: String(v.pkgId || v.packageId || ''),
    c: String(v.tierKey || v.tier || ''),
    a: (Array.isArray(v.addons) ? v.addons : []).map((a) => (typeof a === 'string' ? `${a}:1` : `${a && a.id}:${Number(a && a.qty) || 1}`)).sort(),
  }));
  return crypto.createHash('sha256').update(JSON.stringify(body)).digest('hex').slice(0, 24);
}

function priceTerms(booking) {
  let cents = 0;
  try {
    cents = require('./admin-quick-ops-view').moneyFromBooking(booking).approvedCents;
  } catch {
    cents = Math.round(Number(booking && booking.totalPrice || 0) * 100);
  }
  return { priceCents: Math.max(0, Math.round(Number(cents) || 0)), quoteVersion: Math.max(0, Math.round(Number(booking && booking.quoteVersion) || 0)) };
}

function termsOf(booking) {
  return { ...priceTerms(booking), serviceFingerprint: serviceFingerprint(booking) };
}

function originalRequestOf(booking) {
  const o = booking && booking.originalRequest;
  if (o && o.date) return { date: o.date, startTime: o.startTime || null, arrivalWindow: o.arrivalWindow || null };
  return slotOf({ date: booking && booking.preferredDate, startTime: booking && booking.preferredTime, arrivalWindow: booking && booking.preferredArrivalWindow });
}

/* ----------------------------------------------------------------- tokens */

let _secretOverride = null;
function setOfferTokenSecretOverride(secret) { _secretOverride = secret || null; }

function tokenSecret() {
  const secret = String(_secretOverride || process.env.CUSTOMER_SESSION_SECRET || process.env.DRAFT_TOKEN_SECRET || process.env.ADMIN_SESSION_SECRET || '').trim();
  if (!secret || secret.length < 16) throw new Error('missing_token_secret');
  return secret;
}

function hashOfferToken(token) {
  return crypto.createHmac('sha256', tokenSecret()).update(`${TOKEN_PURPOSE}:${String(token)}`).digest('hex');
}

/** Opaque, random, purpose-bound. Only the HMAC is ever stored. */
function mintOfferToken() {
  const token = TOKEN_PREFIX + crypto.randomBytes(32).toString('base64url');
  return { token, tokenHash: hashOfferToken(token) };
}

/**
 * Single-use, expiring authorization. Viewing does not consume; a decision
 * (accept / decline / request another time) consumes it.
 */
/** Constant-time match of a presented token against the stored HMAC. */
function tokenMatches(offer, presented) {
  if (!offer || !offer.token || offer.token.purpose !== TOKEN_PURPOSE || !presented || !String(presented).startsWith(TOKEN_PREFIX)) return false;
  let hash;
  try { hash = hashOfferToken(presented); } catch { return false; }
  const a = Buffer.from(hash, 'hex');
  const b = Buffer.from(String(offer.token.hash || ''), 'hex');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function verifyOfferToken(offer, presented, nowMs = Date.now()) {
  try { tokenSecret(); } catch { return { ok: false, error: 'token_unavailable' }; }
  if (!tokenMatches(offer, presented)) return { ok: false, error: 'invalid_token' };
  if (offer.token.consumedAt) return { ok: false, error: 'token_used', decision: offer.token.consumedBy || null };
  if (!(Date.parse(offer.expiresAt) > nowMs)) return { ok: false, error: 'offer_expired' };
  return { ok: true };
}

/* ---------------------------------------------------------- state machine */

function historyEntry(event, by, atIso, extra = {}) {
  return { at: atIso, event, by: by || 'system', ...extra };
}

/**
 * Pure transition. Same event on an offer already in its target state is an
 * idempotent no-op (a retried accept never confirms or notifies twice).
 */
function transitionOffer(offer, event, { by = 'system', now = new Date(), extra = {} } = {}) {
  const t = TRANSITIONS[event];
  if (!t) return { ok: false, error: 'unknown_event' };
  if (!offer) return { ok: false, error: 'offer_not_found' };
  if (offer.status === t.to && (event !== 'request_another_time' || offer.decision === 'another_time_requested')) {
    return { ok: true, idempotent: true, offer };
  }
  if (!t.from.includes(offer.status)) return { ok: false, error: 'invalid_transition', from: offer.status, event };
  const nowMs = now.getTime();
  if ((event === 'accept' || event === 'send') && !(Date.parse(offer.expiresAt) > nowMs)) return { ok: false, error: 'offer_expired' };
  const atIso = now.toISOString();
  const next = {
    ...offer,
    status: t.to,
    version: (offer.version || 0) + 1,
    updatedAt: atIso,
    history: [...(offer.history || []), historyEntry(event, by, atIso, extra)].slice(-MAX_HISTORY),
  };
  if (event === 'send') next.sentAt = atIso;
  if (event === 'accept' || event === 'decline' || event === 'request_another_time') {
    next.decidedAt = atIso;
    next.decision = event === 'accept' ? 'accepted' : event === 'decline' ? 'declined' : 'another_time_requested';
    next.token = { ...next.token, consumedAt: atIso, consumedBy: next.decision };
  }
  if (TERMINAL.has(t.to) && t.to !== OFFER_STATUS.CONFIRMED && next.token && !next.token.consumedAt) {
    next.token = { ...next.token, consumedAt: atIso, consumedBy: t.to };
  }
  if (event === 'replace' && extra.replacedBy) next.replacedBy = extra.replacedBy;
  return { ok: true, idempotent: false, offer: next };
}

/**
 * Create an offer for a PENDING request. Confirmed appointments are never
 * moved by an offer (they need the customer-consented reschedule flow).
 * Terms (price, quote version, service fingerprint) are frozen in the offer:
 * acceptance changes the time only.
 */
function createOffer({ booking, proposed, holdMs = OFFER_HOLD_MAX_MS, by = 'owner', now = new Date(), existingOffers = [], configFingerprint = null, approvalVersion = null }) {
  const commitment = CE.commitmentOfBooking(booking);
  if (commitment === 'confirmed') return { ok: false, error: 'confirmed_booking_requires_customer_reschedule' };
  if (commitment !== 'requested') return { ok: false, error: 'booking_not_pending' };
  const slot = slotOf(proposed);
  if (!slot) return { ok: false, error: 'invalid_proposed_time' };
  const original = originalRequestOf(booking);
  if (original && original.date === slot.date && original.startTime === slot.startTime) return { ok: false, error: 'same_as_requested' };
  const active = (existingOffers || []).filter((o) => o && ACTIVE.has(o.status));
  if (active.length) return { ok: false, error: 'active_offer_exists', activeOfferId: active[0].offerId };
  const ms = Math.max(15 * 60 * 1000, Math.min(OFFER_HOLD_MAX_MS, Number(holdMs) || OFFER_HOLD_MAX_MS));
  const { token, tokenHash } = mintOfferToken();
  const atIso = now.toISOString();
  const bookingId = String(booking.id || booking.bookingId);
  const offer = {
    contractVersion: CONTRACT_VERSION,
    offerId: `ofr_${crypto.randomBytes(9).toString('base64url')}`,
    bookingId,
    bookingRef: bookingRef(bookingId),
    status: OFFER_STATUS.OFFERED,
    version: 1,
    original,
    proposed: slot,
    terms: termsOf(booking),
    capacity: { configFingerprint, approvalVersion },
    holdExpiresAt: new Date(now.getTime() + ms).toISOString(),
    expiresAt: new Date(now.getTime() + ms).toISOString(),
    createdAt: atIso,
    createdBy: by,
    updatedAt: atIso,
    token: { hash: tokenHash, purpose: TOKEN_PURPOSE, consumedAt: null, consumedBy: null },
    history: [historyEntry('create', by, atIso, { proposed: slot })],
  };
  return { ok: true, offer, token };
}

/** Booking-level QuickOps status from the booking and its latest offer. */
function negotiationStatus(booking, latestOffer, nowMs = Date.now()) {
  const commitment = CE.commitmentOfBooking(booking);
  if (commitment === 'confirmed') return { key: 'confirmed', label: QUICKOPS_LABEL.confirmed };
  if (!latestOffer) return { key: 'pending_review', label: QUICKOPS_LABEL.pending_review };
  let status = latestOffer.status;
  if ((status === OFFER_STATUS.OFFERED || status === OFFER_STATUS.AWAITING) && !(Date.parse(latestOffer.expiresAt) > nowMs)) status = OFFER_STATUS.EXPIRED;
  const anotherTime = status === OFFER_STATUS.DECLINED && latestOffer.decision === 'another_time_requested';
  return { key: status, label: QUICKOPS_LABEL[status] + (anotherTime ? ' — another time requested' : ''), offerId: latestOffer.offerId };
}

/* --------------------------------------------- notification plan (no sends) */

/**
 * Intended notifications per transition, each with an idempotency key.
 * The sender (phase 2) must claim the key before sending; a retried
 * transition yields the same keys, so nothing is sent twice.
 */
function notificationPlan(offer, event) {
  const k = (kind) => `offer:${offer.offerId}:v${offer.version}:${kind}`;
  switch (event) {
    case 'send':
      return [
        { audience: 'customer', channel: 'email', template: 'appointment_offer', idempotencyKey: `offer:${offer.offerId}:proposed:email` },
        { audience: 'customer', channel: 'sms', template: 'appointment_offer', requires: 'transactional_sms_consent', idempotencyKey: `offer:${offer.offerId}:proposed:sms` },
      ];
    case 'confirm_done':
      return [
        { audience: 'customer', channel: 'confirmation', template: 'booking_confirmed', via: 'booking-confirm.confirmAppointment', idempotencyKey: `offer:${offer.offerId}:confirmed` },
        { audience: 'owner', channel: 'owner_alert', template: 'offer_accepted', idempotencyKey: `offer:${offer.offerId}:owner:accepted` },
      ];
    case 'decline':
    case 'request_another_time':
      return [{ audience: 'owner', channel: 'owner_alert', template: event === 'decline' ? 'offer_declined' : 'offer_another_time_requested', idempotencyKey: `offer:${offer.offerId}:owner:${event}` }];
    case 'expire':
      return [{ audience: 'owner', channel: 'owner_alert', template: 'offer_expired', idempotencyKey: `offer:${offer.offerId}:owner:expired` }];
    case 'acceptance_failed':
      return [{ audience: 'owner', channel: 'owner_alert', template: 'offer_acceptance_failed', idempotencyKey: k('owner:acceptance_failed') }];
    default:
      return [];
  }
}

/* ------------------------------------------------------- customer page view */

/**
 * What the token-protected offer page shows (phase 2). First name only; the
 * service and price are the frozen terms and are marked unchanged.
 */
function projectOfferForCustomer(offer, booking, nowMs = Date.now()) {
  const expired = !(Date.parse(offer.expiresAt) > nowMs);
  const open = offer.status === OFFER_STATUS.AWAITING && !expired;
  const label = (s) => (s ? { date: s.date, startTime: s.startTime, arrivalWindow: s.arrivalWindow, windowLabel: s.arrivalWindow ? ARRIVAL_WINDOW_LABELS[s.arrivalWindow] : s.startTime } : null);
  return {
    contractVersion: CONTRACT_VERSION,
    firstName: String(booking && booking.firstName || '').trim() || null,
    status: expired && (offer.status === OFFER_STATUS.AWAITING || offer.status === OFFER_STATUS.OFFERED) ? OFFER_STATUS.EXPIRED : offer.status,
    originalRequest: label(offer.original),
    proposed: label(offer.proposed),
    service: vehiclesOf(booking).map((v) => ({ packageId: v.pkgId || v.packageId || null, vehicleClassId: v.tierKey || v.tier || null, addons: (Array.isArray(v.addons) ? v.addons : []).map((a) => (typeof a === 'string' ? a : a && a.id)).filter(Boolean) })),
    priceCents: offer.terms.priceCents,
    termsUnchanged: true,
    expiresAt: offer.expiresAt,
    actions: { accept: open, decline: open, requestAnotherTime: open },
    requiresLogin: false,
  };
}

/* ------------------------------------------------- capacity integration */

/** Hold the offered interval (≤ 4 h). Never overrides confirmed occupancy. */
async function holdOfferInterval({ booking, offer, lock, deps = {}, nowMs = Date.now() }) {
  return CE.reserveConfirmedInterval({
    booking,
    input: { date: offer.proposed.date, startTime: offer.proposed.startTime, arrivalWindow: offer.proposed.arrivalWindow, vehicles: vehiclesOf(booking) },
    commitment: 'offer_hold',
    expiresAtMs: Math.min(Date.parse(offer.holdExpiresAt), nowMs + OFFER_HOLD_MAX_MS),
    expected: offer.capacity && offer.capacity.configFingerprint ? { approvalVersion: offer.capacity.approvalVersion, configFingerprint: offer.capacity.configFingerprint } : null,
    nowMs,
    lock,
    deps,
  });
}

/** Withdraw / decline / expire / replace: release only the offered interval. */
async function releaseOfferInterval({ offer, lock, deps = {} }) {
  return CE.releaseOfferHold({ bookingId: offer.bookingId, date: offer.proposed.date, lock, deps });
}

/**
 * Customer acceptance, end to end (phase 2 endpoint calls this). Order:
 *   1. token: valid, unexpired, unconsumed; offer awaiting the customer
 *   2. terms: price, quote version and service unchanged since the offer
 *   3. offer → accepted + token consumed, via CAS (the single-use point;
 *      a concurrent second accept loses here and returns idempotently)
 *   4. capacity: offer_hold → confirmed under the day lock (relocate frees
 *      the original request place, even on another date)
 *   5. booking: requested date / time / window move to the offer, the
 *      original request is preserved
 *   6. confirm through the single #436 path (booking-confirm.confirmAppointment)
 *   7. offer → confirmed; owner + customer notifications via idempotency keys
 * A failure after step 3 marks the offer acceptance_failed, releases the
 * hold, keeps the request pending and alerts the owner. Nothing confirms twice.
 */
async function acceptOffer({ offerId, presentedToken, now = new Date(), lock, deps }) {
  const d = deps || {};
  const nowMs = now.getTime();
  const loaded = await d.loadOffer(offerId);
  if (!loaded || !loaded.offer) return { ok: false, error: 'offer_not_found' };
  const offer = loaded.offer;
  // A retried acceptance with the same link: report the outcome, do nothing again.
  if (offer.decision === 'accepted' && tokenMatches(offer, presentedToken)) return { ok: true, idempotent: true, status: offer.status };
  const tok = verifyOfferToken(offer, presentedToken, nowMs);
  if (!tok.ok) return tok;
  const booking = await d.loadBooking(offer.bookingId);
  if (!booking) return { ok: false, error: 'booking_not_found' };
  const terms = termsOf(booking);
  if (terms.priceCents !== offer.terms.priceCents || terms.quoteVersion !== offer.terms.quoteVersion || terms.serviceFingerprint !== offer.terms.serviceFingerprint) {
    return { ok: false, error: 'offer_terms_changed' };
  }
  const accepted = transitionOffer(offer, 'accept', { by: 'customer', now });
  if (!accepted.ok) return accepted;
  const saved = await d.saveOffer(accepted.offer, { expectedVersion: offer.version });
  if (!saved || !saved.ok) {
    const fresh = await d.loadOffer(offerId);
    if (fresh && fresh.offer && fresh.offer.decision === 'accepted') return { ok: true, idempotent: true, status: fresh.offer.status };
    return { ok: false, error: 'offer_conflict' };
  }
  let current = accepted.offer;
  const fail = async (error) => {
    const f = transitionOffer(current, 'acceptance_failed', { by: 'system', now, extra: { error } });
    if (f.ok) { current = f.offer; await d.saveOffer(current, { expectedVersion: f.offer.version - 1 }); }
    await releaseOfferInterval({ offer: current, lock, deps: d.capacityDeps || {} });
    return { ok: false, error, notifications: notificationPlan(current, 'acceptance_failed') };
  };
  const original = offer.original || originalRequestOf(booking);
  const moved = await CE.relocateCapacityInterval({
    booking,
    previousDate: original.date,
    input: { date: offer.proposed.date, startTime: offer.proposed.startTime, arrivalWindow: offer.proposed.arrivalWindow, vehicles: vehiclesOf(booking) },
    expected: offer.capacity && offer.capacity.configFingerprint ? { approvalVersion: offer.capacity.approvalVersion, configFingerprint: offer.capacity.configFingerprint } : null,
    nowMs,
    lock,
    deps: d.capacityDeps || {},
  });
  if (!moved.ok) return fail(moved.error || 'capacity_unavailable');
  const applied = await d.applyAcceptedTime({ bookingId: offer.bookingId, original, proposed: offer.proposed, offerId: offer.offerId });
  if (!applied || !applied.ok) return fail('booking_update_failed');
  const confirmed = await d.confirmAppointment({ bookingId: offer.bookingId, by: 'customer_offer_acceptance', source: 'alternative_offer' });
  if (!confirmed || !confirmed.ok) return fail(confirmed && confirmed.error ? confirmed.error : 'confirm_failed');
  const done = transitionOffer(current, 'confirm_done', { by: 'system', now });
  current = done.offer;
  await d.saveOffer(current, { expectedVersion: current.version - 1 });
  return { ok: true, idempotent: false, status: current.status, notifications: notificationPlan(current, 'confirm_done'), confirmedNotice: confirmed.noticeStatus || null };
}

/* ------------------------------------------------ compatible alternatives */

/**
 * Operationally compatible alternative starts for a pending request: every
 * open start in the range whose approved-duration interval fits confirmed
 * occupancy (requests are not commitments) inside working hours and limits.
 * Read-only.
 */
async function findCompatibleAlternatives({ booking, from, days = 3 }, deps = {}) {
  const parts = availability.isoDateParts(from);
  if (!parts || !booking) return { ok: false, error: 'invalid_input' };
  const n = Math.max(1, Math.min(7, Math.floor(Number(days)) || 1));
  const out = [];
  let cursor = new Date(parts.y, parts.mo - 1, parts.d);
  const original = originalRequestOf(booking);
  for (let i = 0; i < n; i += 1) {
    const date = availability.toIsoLocal(cursor);
    cursor = availability.addLocalDays(cursor, 1);
    const grid = Schedule.slotsForDate(date, deps.availabilityConfig || null, deps.now || undefined);
    for (const startTime of grid) {
      if (original && original.date === date && original.startTime === startTime) continue;
      const plan = await CE.planBookingCapacity({ bookingId: booking.id || booking.bookingId, date, startTime, vehicles: vehiclesOf(booking) }, deps);
      if (!plan.ok) return { ok: false, error: plan.error };
      if (plan.occupancy && plan.occupancy.ok === false) return { ok: false, error: 'occupancy_read_failed' };
      if (plan.decision !== 'fits') continue;
      out.push({
        date,
        startTime,
        arrivalWindow: SLOT_TO_ARRIVAL_WINDOW[startTime] || null,
        windowLabel: ARRIVAL_WINDOW_LABELS[SLOT_TO_ARRIVAL_WINDOW[startTime]] || startTime,
        completion: plan.interval.completion,
        occupiedEnd: plan.interval.occupiedEnd,
        requestsInWindow: plan.request.activeRequests,
      });
    }
  }
  return { ok: true, alternatives: out };
}

module.exports = {
  CONTRACT_VERSION,
  OFFER_STORE,
  OFFER_HOLD_MAX_MS,
  TOKEN_PREFIX,
  TOKEN_PURPOSE,
  OFFER_STATUS,
  TRANSITIONS,
  QUICKOPS_LABEL,
  serviceFingerprint,
  termsOf,
  setOfferTokenSecretOverride,
  mintOfferToken,
  verifyOfferToken,
  tokenMatches,
  transitionOffer,
  createOffer,
  negotiationStatus,
  notificationPlan,
  projectOfferForCustomer,
  holdOfferInterval,
  releaseOfferInterval,
  acceptOffer,
  findCompatibleAlternatives,
};
