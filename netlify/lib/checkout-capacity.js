'use strict';

/**
 * Checkout request capacity — the single adapter every checkout and
 * reschedule reservation goes through.
 *
 *   off (default)  exactly the current behavior: the same slot-index calls,
 *                  same arguments, same results.
 *   atomic         the same reservation semantics and the same per-window
 *                  capacity, but every check-and-write runs inside the
 *                  Postgres day lock (capacity-engine.createPostgresLock)
 *                  against a strongly consistent slot-index store. This is
 *                  the correction for the stale-read defect: a second
 *                  instance can no longer act on an edge-cached listing that
 *                  misses a reservation committed by the first.
 *   policy         approved request limit through the request ledger. Not
 *                  reachable in this release: booking-runtime-gates resolves
 *                  it to `atomic` until confirmed-capacity enforcement exists.
 *
 * Failure in atomic mode is fail-closed: lock or read unavailable →
 * `booking_verification_unavailable` (the booking is not taken).
 */

const SlotIndex = require('./slot-index');
const Gates = require('./booking-runtime-gates');
const availability = require('./operational-availability');
const { capacityForSlot } = require('./booking-schedule');

let _lockFactory = null;
let _strongStoreFactory = null;

/** Test seams. */
function setCheckoutLockFactory(fn) { _lockFactory = typeof fn === 'function' ? fn : null; }
function setCheckoutStrongStoreFactory(fn) { _strongStoreFactory = typeof fn === 'function' ? fn : null; }

function mode(env = process.env) {
  return Gates.requestCapacityMode(env);
}

function lock() {
  if (_lockFactory) return _lockFactory();
  return require('./capacity-engine').createPostgresLock();
}

async function strongStore() {
  if (_strongStoreFactory) return _strongStoreFactory();
  return require('./capacity-engine').strongIndexStore();
}

function datesOf(...bookings) {
  const dates = new Set();
  for (const b of bookings) {
    if (!b) continue;
    const p = availability.isoDateParts(b.preferredDate);
    if (p) dates.add(p.iso);
    for (const day of (b.appointmentSchedule && Array.isArray(b.appointmentSchedule.days) ? b.appointmentSchedule.days : [])) {
      const d = availability.isoDateParts(day && day.date);
      if (d) dates.add(d.iso);
    }
  }
  return [...dates];
}

/** Run `work` inside the day lock against the strong store. Fail closed. */
async function atomically(dates, work) {
  if (!dates.length) return work();
  let store;
  try {
    store = await strongStore();
  } catch (err) {
    console.warn('[checkout-capacity] strong_store_unavailable', err && err.message);
    return { ok: false, error: 'booking_verification_unavailable' };
  }
  try {
    return await lock().withLock(dates, () => SlotIndex.withSlotIndexStore(store, work));
  } catch (err) {
    console.warn('[checkout-capacity] lock_unavailable', err && (err.code || err.message));
    return { ok: false, error: 'booking_verification_unavailable' };
  }
}

/**
 * Draft pre-registration hold (index-first, before the draft record).
 * atomic: re-checks the draft's whole span under the lock (drafts + booked
 * holds, excluding itself) before writing, so two drafts can no longer both
 * pass a stale check.
 */
async function holdDraft(draft, { previous = null, config = null, env = process.env, nowMs = Date.now() } = {}) {
  if (mode(env) === 'off') return SlotIndex.syncSlotIndex(draft, { previous });
  const id = String(draft && (draft.id || draft.bookingId) || '');
  return atomically(datesOf(draft, previous), async () => {
    const { writes } = SlotIndex.spanWritesFor(draft);
    try {
      for (const slot of writes) {
        const holds = await SlotIndex.readSlotHolds(slot.slotDate, slot.slotTime, { excludeId: id, nowMs });
        if (holds.length >= capacityForSlot(slot.slotDate, slot.slotTime, config, new Date(nowMs))) {
          return { ok: false, error: 'booking_slot_unavailable' };
        }
      }
    } catch (err) {
      return { ok: false, error: 'booking_verification_unavailable' };
    }
    return SlotIndex.syncSlotIndex(draft, { previous });
  });
}

/** Finalization (and its idempotent repair): write the booked span. */
async function reserveFinal(booking, nowMs = Date.now(), opts = {}) {
  const env = opts.env || process.env;
  if (mode(env) === 'off') {
    return Object.keys(opts).length ? SlotIndex.reserveBookedSpan(booking, nowMs, stripEnv(opts)) : SlotIndex.reserveBookedSpan(booking, nowMs);
  }
  return atomically(datesOf(booking), () => SlotIndex.reserveBookedSpan(booking, nowMs, stripEnv(opts)));
}

/** Span readiness check: strongly consistent in atomic mode (no lock needed). */
async function finalReady(booking, env = process.env) {
  if (mode(env) === 'off') return SlotIndex.bookedSpanReady(booking);
  let store;
  try { store = await strongStore(); } catch { return { ok: false, reason: 'read_failed', complete: false }; }
  return SlotIndex.withSlotIndexStore(store, () => SlotIndex.bookedSpanReady(booking));
}

/** Reschedule: move the booked span under the lock of both dates. */
async function relocate({ previous, next, config = null, nowMs, env = process.env } = {}) {
  const args = { previous, next, ...(config ? { config } : {}), ...(nowMs ? { nowMs } : {}) };
  if (mode(env) === 'off') return SlotIndex.relocateBookedSpan(args);
  return atomically(datesOf(previous, next), () => SlotIndex.relocateBookedSpan(args));
}

function stripEnv(opts) {
  const { env, ...rest } = opts || {};
  return rest;
}

/* ------------------------------------------------------------------------
 * Policy-mode request places (engine request ledger). Implemented and tested
 * here for the activation phase; the checkout does not call these while the
 * policy gate is blocked (see booking-runtime-gates).
 * ------------------------------------------------------------------------ */

async function holdRequestPlace(booking, { policy, nowMs = Date.now(), holdMs, deps = {} } = {}) {
  const CE = require('./capacity-engine');
  return CE.reserveRequestSlot({
    booking,
    input: { date: booking.preferredDate, startTime: booking.preferredTime },
    policy,
    state: 'checkout_hold',
    expiresAtMs: nowMs + (holdMs || require('./booking-schedule').DRAFT_SLOT_HOLD_MS),
    nowMs,
    lock: deps.lock || lock(),
    deps,
  });
}

async function submitRequestPlace(booking, { policy, nowMs = Date.now(), deps = {} } = {}) {
  const CE = require('./capacity-engine');
  const validity = policy && policy.requestValidityMs ? policy.requestValidityMs : 24 * 3600000;
  return CE.reserveRequestSlot({
    booking,
    input: { date: booking.preferredDate, startTime: booking.preferredTime },
    policy,
    state: 'requested',
    expiresAtMs: nowMs + validity,
    nowMs,
    lock: deps.lock || lock(),
    deps,
  });
}

async function releaseRequestPlace(booking, { deps = {} } = {}) {
  const CE = require('./capacity-engine');
  return CE.releaseRequestSlot({ bookingId: booking.id || booking.bookingId, dates: datesOf(booking), lock: deps.lock || lock(), deps });
}

module.exports = {
  mode,
  holdDraft,
  reserveFinal,
  finalReady,
  relocate,
  holdRequestPlace,
  submitRequestPlace,
  releaseRequestPlace,
  setCheckoutLockFactory,
  setCheckoutStrongStoreFactory,
};
