'use strict';

/**
 * Pending-request expiry (Smart Auto-Confirmation V1).
 *
 * Gate (deployment environment only, see booking-runtime-gates):
 *   CD1_REQUEST_EXPIRY = off (default) | shadow | enforce
 *     off      nothing here runs; no field is stamped, nothing is read.
 *     shadow   the sweep lists what WOULD expire and logs PII-free counts.
 *              No record, index key or notification changes.
 *     enforce  needs atomic request capacity + confirmed capacity enforcement
 *              + Postgres (otherwise shadow). A new request is stamped with
 *              requestExpiresAt = submitted + approved validity (24 h, the
 *              owner decision of 2026-11-29; an approved Booking Policy value
 *              wins). The sweep expires due requests.
 *
 * What expiring does, per request, under the day lock of its dates:
 *   1. strong re-read; the request must still be pending, stamped, due, and
 *      free of payment activity (a confirmed appointment never expires, a
 *      request that was confirmed or cancelled meanwhile is left alone);
 *   2. one CAS commit to the existing terminal cancellation state with
 *      cancellationReason 'request_expired' (no new status for every reader
 *      to learn; old code treats it as cancelled too);
 *   3. only THEN its own index keys are deleted (never another booking's).
 * No customer or owner notification is sent by V1 (owner decision pending).
 *
 * Races: confirmation, cancellation and expiry all serialize on the same day
 * lock and the booking's CAS version. Whichever commits first wins; the
 * others re-read and stop. Confirming an expired request is refused
 * (booking-confirm, 'request_expired').
 *
 * Partial failures: the record is the authority. If the commit lands and the
 * key deletion does not, the keys keep over-protecting until the next sweep
 * removes them (residual pass). If the commit does not land, nothing changed.
 * A delayed sweep only means a request holds its window longer — never less.
 *
 * Requests submitted before enforcement (not stamped) never expire here.
 * Abandoned checkout drafts are separate: their holds already expire after
 * 2 h by key; the sweep only deletes their dead keys (records untouched).
 */

const Gates = require('./booking-runtime-gates');

const MODES = Object.freeze({ OFF: 'off', SHADOW: 'shadow', ENFORCE: 'enforce' });
const EXPIRED_REASON = 'request_expired';
const DEFAULT_VALIDITY_HOURS = 24;
const DRAFT_KEY_GRACE_MS = 30 * 60 * 1000;
const MAX_EXPIRIES_PER_RUN = 40;
const MAX_KEY_CLEANUPS_PER_RUN = 200;

function expiryMode(env = process.env) {
  return Gates.resolveRuntimeGates(env).requestExpiry.effective;
}

/** Approved validity in ms: approved Booking Policy, else the approved decision (24 h). */
async function loadValidity(deps = {}) {
  try {
    const loaded = await (deps.loadBookingPolicy || require('./booking-policy').loadBookingPolicy)();
    const hours = loaded && loaded.ok && loaded.doc && loaded.doc.approved ? loaded.doc.approved.requestValidityHours : null;
    if (Number.isInteger(hours) && hours >= 1 && hours <= 168) return { hours, source: 'approved_booking_policy' };
  } catch { /* fall back to the approved decision */ }
  let hours = DEFAULT_VALIDITY_HOURS;
  try {
    const d = require('./capacity-engine').APPROVED_POLICY_DECISIONS;
    if (d && Number.isInteger(d.requestValidityHours)) hours = d.requestValidityHours;
  } catch { /* keep 24 */ }
  return { hours, source: 'approved_decision_2026_11_29' };
}

/** Fields a new request stores at submission. Enforce only; {} otherwise. */
async function stampFields({ nowMs = Date.now(), env = process.env, deps = {} } = {}) {
  if (expiryMode(env) !== MODES.ENFORCE) return {};
  const v = await loadValidity(deps);
  return {
    requestExpiresAt: new Date(nowMs + v.hours * 3600 * 1000).toISOString(),
    requestValidity: { hours: v.hours, source: v.source, stampedAt: new Date(nowMs).toISOString() },
  };
}

function lower(v) { return String(v || '').toLowerCase(); }

function isExpiredRequestRecord(booking) {
  return !!booking && lower(booking.appointmentStatus) === 'canceled' && booking.cancellationReason === EXPIRED_REASON;
}

/**
 * Whether this record may be expired now. Pure. Anything doubtful is NOT
 * expirable (the request keeps its window and stays for a person).
 */
function expiryState(booking, nowMs = Date.now()) {
  if (!booking || typeof booking !== 'object') return { expirable: false, reason: 'missing' };
  if (booking.isDraft === true || lower(booking.kind) === 'draft') return { expirable: false, reason: 'draft' };
  if (booking.archived || booking.isTest) return { expirable: false, reason: 'archived_or_test' };
  let commitment;
  try { commitment = require('./capacity-engine').commitmentOfBooking(booking); } catch { commitment = 'unknown'; }
  if (commitment !== 'requested') return { expirable: false, reason: commitment === 'confirmed' ? 'confirmed' : 'not_pending' };
  if (lower(booking.appointmentStatus) !== 'pending_review') return { expirable: false, reason: 'not_pending_review' };
  const due = Date.parse(booking.requestExpiresAt || '');
  if (!Number.isFinite(due)) return { expirable: false, reason: 'not_stamped' };
  if (due > nowMs) return { expirable: false, reason: 'not_due', dueAtMs: due };
  const pay = lower(booking.paymentStatus);
  if (['paid', 'partially_paid', 'processing', 'authorized', 'requires_capture'].includes(pay) || Number(booking.amountPaid) > 0) {
    return { expirable: false, reason: 'payment_activity' };
  }
  return { expirable: true, reason: null, dueAtMs: due };
}

function expiredPatch(booking, nowIso) {
  const id = booking.id || booking.bookingId;
  const eventLog = Array.isArray(booking.eventLog) ? booking.eventLog.slice() : [];
  if (!eventLog.some((e) => e && e.action === EXPIRED_REASON)) eventLog.push({ action: EXPIRED_REASON, at: nowIso, by: 'system' });
  return {
    ...booking,
    status: 'Cancelled',
    jobStatus: 'cancelled',
    appointmentStatus: 'canceled',
    canceledAt: booking.canceledAt || nowIso,
    cancellationActor: 'system',
    cancellationReason: EXPIRED_REASON,
    cancellationEventId: booking.cancellationEventId || `${EXPIRED_REASON}:${id}:${booking.requestExpiresAt}`,
    requestExpiredAt: nowIso,
    updatedAt: nowIso,
    updatedByRole: 'system',
    updatedBy: 'request_expiry',
    lastAction: EXPIRED_REASON,
    eventLog,
  };
}

async function readStrong(id, deps) {
  if (deps.readBooking) return deps.readBooking(id);
  const rec = await require('./booking-repository').getBookingRecord(id, { requireStrong: true });
  return rec && rec.exists ? rec.booking : null;
}

/**
 * Expire one request if it is due. Idempotent: an already expired, confirmed
 * or cancelled booking is left alone ({ expired: false }).
 */
async function expireRequest({ bookingId, nowMs = Date.now(), env = process.env, deps = {} } = {}) {
  if (expiryMode(env) !== MODES.ENFORCE) return { ok: true, expired: false, reason: 'gate_not_enforcing' };
  const id = String(bookingId || '').trim();
  if (!id) return { ok: false, error: 'missing_booking_id' };
  const CC = deps.checkoutCapacity || require('./checkout-capacity');
  let first;
  try { first = await readStrong(id, deps); } catch { return { ok: false, error: 'booking_verification_unavailable' }; }
  if (!first) return { ok: true, expired: false, reason: 'missing' };
  const pre = expiryState(first, nowMs);
  if (!pre.expirable) return { ok: true, expired: false, reason: pre.reason };
  const dates = CC.bookingDates(first);
  return CC.withCapacityLock(dates, async () => {
    let fresh;
    try { fresh = await readStrong(id, deps); } catch { return { ok: false, error: 'booking_verification_unavailable' }; }
    const st = expiryState(fresh, nowMs);
    if (!st.expirable) return { ok: true, expired: false, reason: st.reason };
    // Moved to a date this lock does not hold (rescheduled meanwhile): leave
    // it for the next sweep, which locks the dates it occupies now.
    if (!CC.bookingDates(fresh).every((d) => dates.includes(d))) return { ok: true, expired: false, reason: 'moved' };
    const nowIso = new Date(nowMs).toISOString();
    const commit = await (deps.commitBooking || require('./booking-repository').commitBooking)({
      bookingId: id,
      expectedBookingVersion: Math.max(0, Math.round(Number(fresh.bookingVersion) || 0)),
      nextAggregate: expiredPatch(fresh, nowIso),
      // The index is changed here, under the lock, after the record: never by
      // the fail-open sync inside the commit.
      syncSlots: false,
    });
    if (!commit || !commit.ok) {
      // Someone confirmed / cancelled / edited it first: nothing changed.
      return { ok: true, expired: false, reason: (commit && commit.error) || 'commit_failed' };
    }
    let released = null;
    try {
      released = await CC.releaseOwnKeys(id, CC.bookingDates(first, fresh));
    } catch (err) {
      // Record is expired; its keys over-protect until the residual pass.
      console.warn('[request-expiry] release_deferred', { bookingRef: ref(id) });
      released = { ok: false, deferred: true };
    }
    return { ok: true, expired: true, released };
  });
}

function ref(id) {
  const s = String(id || '');
  return s.length > 6 ? `…${s.slice(-6)}` : s;
}

/**
 * One sweep over the occupancy index (small: one key per held window).
 *   due        pending, stamped, past requestExpiresAt → expireRequest
 *   residual   already expired record that still owns keys → release them
 *   draftKeys  abandoned-draft hold keys expired for more than 30 min → delete
 * Shadow: counts only. Off: returns immediately without reading anything.
 */
async function sweep({ nowMs = Date.now(), env = process.env, deps = {} } = {}) {
  const mode = expiryMode(env);
  if (mode === MODES.OFF) return { ok: true, skipped: 'off' };
  const SlotIndex = require('./slot-index');
  const CC = deps.checkoutCapacity || require('./checkout-capacity');
  let keys;
  try {
    const store = deps.indexStore || await SlotIndex.slotIndexStore();
    keys = [];
    const paged = store.list({ paginate: true });
    const iterable = paged && typeof paged.then === 'function' ? await paged : paged;
    const pages = iterable && typeof iterable[Symbol.asyncIterator] === 'function' ? iterable : [iterable];
    for await (const page of pages) for (const b of (page && page.blobs) || []) keys.push(b.key);
  } catch {
    return { ok: false, error: 'index_unreadable' };
  }
  const entries = keys.map(SlotIndex.parseSlotIndexKey).filter(Boolean);
  const bookedIds = [...new Set(entries.filter((e) => e.state === SlotIndex.STATE_BOOKED).map((e) => String(e.bookingId)))];
  const deadDraftKeys = entries.filter((e) => e.state === SlotIndex.STATE_DRAFT && e.expiresAtMs > 0 && e.expiresAtMs + DRAFT_KEY_GRACE_MS < nowMs);

  const due = [];
  const residual = [];
  let unreadable = 0;
  for (const id of bookedIds) {
    let b;
    try { b = await readStrong(id, deps); } catch { unreadable += 1; continue; }
    if (!b) continue; // orphan keys: not this sweep's to judge
    if (isExpiredRequestRecord(b)) residual.push(b);
    else if (expiryState(b, nowMs).expirable) due.push(b);
  }
  const summary = { mode, due: due.length, residual: residual.length, abandonedDraftKeys: deadDraftKeys.length, unreadable };
  if (mode !== MODES.ENFORCE) {
    console.log('[request-expiry] shadow', summary);
    return { ok: true, shadow: true, ...summary };
  }

  let expired = 0;
  let released = 0;
  let deferred = 0;
  for (const b of due.slice(0, MAX_EXPIRIES_PER_RUN)) {
    const r = await expireRequest({ bookingId: b.id || b.bookingId, nowMs, env, deps });
    if (r && r.expired) expired += 1;
    if (r && r.released && r.released.deferred) deferred += 1;
  }
  for (const b of residual.slice(0, MAX_EXPIRIES_PER_RUN)) {
    const id = String(b.id || b.bookingId);
    const r = await CC.withCapacityLock(CC.bookingDates(b), async () => {
      const fresh = await readStrong(id, deps).catch(() => null);
      if (!isExpiredRequestRecord(fresh)) return { ok: true, released: 0 };
      return CC.releaseOwnKeys(id, CC.bookingDates(b, fresh));
    }).catch(() => ({ ok: false }));
    if (r && r.ok) released += r.released || 0;
  }
  let draftKeysDeleted = 0;
  const byDate = new Map();
  for (const e of deadDraftKeys.slice(0, MAX_KEY_CLEANUPS_PER_RUN)) {
    if (!byDate.has(e.slotDate)) byDate.set(e.slotDate, []);
    byDate.get(e.slotDate).push(e);
  }
  for (const [date, list] of byDate) {
    const r = await CC.withCapacityLock([date], async () => {
      const store = await SlotIndex.slotIndexStore();
      let n = 0;
      for (const e of list) {
        // The key itself says it expired: deleting it changes no occupancy.
        await store.delete(e.key);
        n += 1;
      }
      return { ok: true, n };
    }).catch(() => ({ ok: false }));
    if (r && r.ok) draftKeysDeleted += r.n;
  }
  const out = { ...summary, expired, deferred, residualKeysReleased: released, draftKeysDeleted };
  console.log('[request-expiry] sweep', out);
  return { ok: true, ...out };
}

module.exports = {
  MODES,
  EXPIRED_REASON,
  expiryMode,
  loadValidity,
  stampFields,
  expiryState,
  isExpiredRequestRecord,
  expireRequest,
  sweep,
};
