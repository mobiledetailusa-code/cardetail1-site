// Authoritative booking confirmation transition with CAS + single confirmedAt.
// Both admin-ops confirm_booking and update-booking must use this path so
// concurrent confirmations produce one state transition and one notification identity.

'use strict';

const { getBookingRecord, commitBooking, setBookingStoreOverride } = require('./booking-repository');
const { portalReleasePatch } = require('./booking-visibility');
const { settleAuthoritativeConfirmation } = require('./revenue-authoritative-confirm');

const MAX_CAS_ATTEMPTS = 4;

function isConfirmedBooking(booking) {
  if (!booking) return false;
  const appt = String(booking.appointmentStatus || '').toLowerCase();
  const js = String(booking.jobStatus || '').toLowerCase();
  const st = String(booking.status || '').toLowerCase();
  return appt === 'confirmed' || js === 'confirmed' || st === 'confirmed';
}

function explicitApprovedDollars(raw) {
  if (!raw || typeof raw !== 'object' || !Object.prototype.hasOwnProperty.call(raw, 'approvedFinalAmount')) {
    return null;
  }
  if (raw.approvedFinalAmount == null || raw.approvedFinalAmount === '') return null;
  const amount = Number(raw.approvedFinalAmount);
  if (!Number.isFinite(amount) || amount < 0) return null;
  return Math.round(amount * 100) / 100;
}

function confirmationMarker(booking, eventId, raw) {
  const existing = booking && booking.confirmationAnalytics;
  if (existing && existing.required === true && existing.eventId) return existing;
  // Capture the pre-normalize amount. Later reads of the stored aggregate can
  // derive approvedFinalAmount from totalPrice, and that derived number is not
  // an approved amount.
  return {
    required: true,
    eventId,
    storedApprovedDollars: explicitApprovedDollars(raw),
  };
}

async function settleConfirmationAnalytics(booking) {
  try {
    await settleAuthoritativeConfirmation(booking);
  } catch (err) {
    console.warn('[booking-confirm] analytics_emit_failed', String(err && err.message || err).slice(0, 120));
  }
}

function appendConfirmEvent(booking, now, by) {
  const eventLog = Array.isArray(booking.eventLog) ? booking.eventLog.slice() : [];
  const already = eventLog.some((e) => e && e.action === 'booking_confirmed');
  if (!already) {
    eventLog.push({ action: 'booking_confirmed', at: now, by: by || 'admin' });
  }
  return eventLog;
}

/**
 * Atomically transition a booking to confirmed.
 * Only one concurrent caller may own the transition (transitioned:true).
 * Already-confirmed bookings return idempotent success without a second transition.
 */
async function confirmBookingTransition({
  bookingId,
  now = new Date().toISOString(),
  by = 'admin',
  extraPatch = null,
  env = process.env,
  guard = null,
  deps = {},
} = {}) {
  const id = String(bookingId || '').trim();
  if (!id) return { ok: false, error: 'missing_booking_id' };

  // Confirmed-capacity enforcement (CD1_CONFIRMED_CAPACITY_ENFORCEMENT, off by
  // default): the transition runs inside the day lock after the booking's
  // cells are verified and held. Off: casConfirm() exactly as before.
  // Under duration enforcement the protector passes the approved span and its
  // duration snapshot, stored by this same CAS transition.
  await shadowConfirmation(id, env, deps);
  const protect = deps.protectConfirmation || require('./checkout-capacity').protectConfirmation;
  const result = await protect({
    bookingId: id,
    env,
    run: async (durationPatch) => {
      // Automatic confirmation passes a guard that re-checks, inside the day
      // lock and right before the CAS, the emergency switch and eligibility.
      // A refusal changes nothing (the protector restores this booking's keys).
      if (typeof guard === 'function') {
        let g;
        try { g = await guard(durationPatch || null); } catch { g = { ok: false, error: 'auto_confirm_guard_failed' }; }
        if (!g || g.ok !== true) return { ok: false, error: (g && g.error) || 'auto_confirm_declined', statusCode: 409, declined: true, reasons: (g && g.reasons) || [] };
      }
      return casConfirm({
        id,
        now,
        by,
        extraPatch: durationPatch ? { ...(extraPatch && typeof extraPatch === 'object' ? extraPatch : {}), ...durationPatch } : extraPatch,
      });
    },
  });
  if (result && result.ok && require('./slot-index').reconciliationIsOpen(result.booking)) {
    return { ok: false, error: 'confirmation_occupancy_unverified', statusCode: 503, committed: true, occupancyRepairNeeded: true };
  }
  // Revenue is emitted only for a booking that is confirmed (never on failure).
  if (result && result.ok && result.booking) await settleConfirmationAnalytics(result.booking);
  return result;
}

/** Shadow-mode duration comparison for a confirmation. Never writes, never throws. */
async function shadowConfirmation(id, env, deps) {
  try {
    const DE = require('./duration-enforcement');
    if (DE.durationMode(env) !== DE.MODES.SHADOW || deps.skipShadow) return;
    const current = await getBookingRecord(id);
    const booking = current && current.exists ? current.booking : null;
    if (!booking || isConfirmedBooking(booking)) return;
    const loaded = await require('./ops-config').loadOperationalAvailability();
    if (!loaded || !loaded.ok) return;
    const { spanWritesFor } = require('./slot-index');
    const live = spanWritesFor(booking).writes.filter((w) => w.slotDate === booking.preferredDate).map((w) => w.slotTime);
    await DE.shadowCompare({ label: 'confirm', booking, date: booking.preferredDate, startTime: booking.preferredTime, config: loaded.config, liveCells: live, env });
  } catch { /* shadow never affects confirmation */ }
}

/** #436 CAS transition. No side effects beyond the booking commit. */
async function casConfirm({ id, now, by, extraPatch }) {
  for (let attempt = 0; attempt < MAX_CAS_ATTEMPTS; attempt += 1) {
    const current = await getBookingRecord(id);
    if (!current.exists || !current.booking) {
      return { ok: false, error: 'not_found', statusCode: 404 };
    }

    const booking = current.booking;
    if (isConfirmedBooking(booking)) {
      return {
        ok: true,
        idempotent: true,
        transitioned: false,
        booking,
      };
    }
    // A request that expired (request-expiry.js) released its window; it is
    // never confirmed back silently. Other cancellations keep their behavior.
    if (String(booking.appointmentStatus || '').toLowerCase() === 'canceled' && booking.cancellationReason === 'request_expired') {
      return { ok: false, error: 'request_expired', statusCode: 409 };
    }

    // A request holding only its known minimum (unknown add-on minutes) is
    // never confirmed at that minimum: without a duration plan from the
    // capacity protector it becomes conservative (until the end of the day).
    const durationPlanned = !!(extraPatch && typeof extraPatch === 'object' && extraPatch.durationSnapshot);
    const conservative = durationPlanned ? null : require('./duration-enforcement').conservativeConfirmFields(booking, now);
    // confirmedAt is written exactly once by the winning transition.
    const confirmedAt = booking.confirmedAt || now;
    const confirmationEventId = booking.confirmationEventId || `confirmed:${id}:${confirmedAt}`;
    const expected = Math.max(0, Math.round(Number(booking.bookingVersion) || 0));
    const next = {
      ...booking,
      ...(extraPatch && typeof extraPatch === 'object' ? extraPatch : {}),
      ...(conservative || {}),
      ...portalReleasePatch(now),
      jobStatus: 'confirmed',
      appointmentStatus: 'confirmed',
      status: 'Confirmed',
      adminReviewed: true,
      adminReviewedAt: booking.adminReviewedAt || now,
      confirmedAt,
      // Stable confirmation identity for notification idempotency and for the
      // revenue event. The analytics write is not part of this CAS.
      confirmationEventId,
      confirmationAnalytics: confirmationMarker(booking, confirmationEventId, current.raw),
      finalizedAt: booking.finalizedAt || now,
      updatedAt: now,
      updatedByRole: 'admin',
      updatedBy: by,
      lastAction: 'confirm_booking',
      eventLog: appendConfirmEvent(booking, now, by),
    };

    const committed = await commitBooking({
      bookingId: id,
      expectedBookingVersion: expected,
      nextAggregate: next,
    });

    if (committed.ok) {
      return {
        ok: true,
        idempotent: false,
        transitioned: true,
        booking: committed.booking,
        bookingVersion: committed.bookingVersion,
      };
    }

    if (committed.error === 'version_conflict') {
      continue;
    }
    return {
      ok: false,
      error: committed.error || 'confirm_failed',
      statusCode: committed.statusCode || 500,
    };
  }

  const finalRec = await getBookingRecord(id);
  if (finalRec.exists && isConfirmedBooking(finalRec.booking)) {
    return {
      ok: true,
      idempotent: true,
      transitioned: false,
      booking: finalRec.booking,
    };
  }
  return { ok: false, error: 'version_conflict', statusCode: 409 };
}

const CUSTOMER_CHANNELS = ['customerEmail', 'customerSms'];

/**
 * Summarize the customer confirmation notice from the stored delivery record.
 * The booking state never depends on this; it is reporting only.
 *   queued         the outbox or provider accepted it; delivery is not proven
 *   sent           a provider reported it sent
 *   delivered      a provider reported delivery
 *   failed         a channel failed (retryable through the existing outbox)
 *   suppressed     no channel was allowed (consent, configuration)
 *   not_attempted  this call did not own the transition, so it sent nothing
 */
function confirmationNoticeStatus(booking, attempted) {
  if (!attempted) return { status: 'not_attempted', channels: {} };
  const delivery = booking && booking.notificationDelivery;
  const channels = {};
  for (const name of CUSTOMER_CHANNELS) {
    const row = delivery && delivery[name];
    const raw = String(row && row.status || '').toLowerCase();
    channels[name] = raw === 'accepted' ? 'queued' : (raw || 'unknown');
  }
  const values = Object.values(channels);
  let status = 'unknown';
  if (values.includes('failed')) status = 'failed';
  else if (values.includes('delivered')) status = 'delivered';
  else if (values.includes('sent')) status = 'sent';
  else if (values.includes('queued')) status = 'queued';
  else if (values.every((v) => v === 'suppressed')) status = 'suppressed';
  return { status, channels };
}

/**
 * The single confirmation entry point for staff actions (Jobs Board, QuickOps,
 * Confirm & Assign). A future automatic-confirm engine reuses it as its step.
 *
 * 1. confirmBookingTransition owns the state change (CAS, one confirmedAt,
 *    one confirmationEventId, portal release, revenue settle).
 * 2. Only the caller that won the transition sends the customer notice, so a
 *    double click or a concurrent request never sends a second one. The Jobs
 *    Board already re-ran the notice on idempotent retries (a delivery retry);
 *    it keeps that with notifyOnIdempotent, and the notification ledger
 *    dedupes it.
 * 3. A notice failure is reported and never undoes the confirmation.
 *
 * This function never reads the autoConfirmAppointments setting.
 */
async function confirmAppointment({
  bookingId,
  by = 'admin',
  source = 'lifecycle_mutation',
  now = new Date().toISOString(),
  event = null,
  store = null,
  prisma,
  env,
  notifyOnIdempotent = false,
  extraPatch = null,
  guard = null,
  notifyAdmin = false,
  transitionEnv = null,
  deps = {},
} = {}) {
  const transition = await (deps.transition || confirmBookingTransition)({
    bookingId,
    now,
    by,
    ...(extraPatch ? { extraPatch } : {}),
    ...(guard ? { guard } : {}),
    // Only the automatic path names the gate environment explicitly; staff
    // confirmations keep resolving gates from the deployment as before.
    ...(transitionEnv ? { env: transitionEnv } : {}),
  });
  if (!transition.ok) {
    return {
      ok: false,
      confirmed: false,
      error: transition.error || 'confirm_failed',
      statusCode: transition.statusCode || 409,
      ...(transition.occupancyRepairNeeded ? { occupancyRepairNeeded: true } : {}),
      ...(Object.prototype.hasOwnProperty.call(transition, 'committed') ? { committed: transition.committed } : {}),
      ...(Object.prototype.hasOwnProperty.call(transition, 'incidentRecorded') ? { incidentRecorded: transition.incidentRecorded } : {}),
      ...(transition.userMessage ? { userMessage: transition.userMessage } : {}),
    };
  }
  let booking = transition.booking;
  const attempt = !!transition.transitioned || !!transition.reconciled || !!booking?.occupancyRecoveredByWorker || notifyOnIdempotent === true;
  let noticeError = null;
  if (attempt) {
    try {
      const notify = deps.notifyConfirmed
        || require('./appointment-lifecycle-notifications').notifyConfirmed;
      let bookingStore = store;
      if (!bookingStore) {
        try {
          bookingStore = await require('./booking-repository').getStore();
        } catch {
          bookingStore = null;
        }
      }
      booking = await notify(booking, {
        event,
        store: bookingStore,
        source,
        prisma,
        env,
        ...(notifyAdmin === true ? { notifyAdmin: true } : {}),
      }) || booking;
    } catch (err) {
      noticeError = String(err && err.message || err).slice(0, 80);
      console.warn('[booking-confirm] confirm notify failed', noticeError);
    }
  }
  const notification = noticeError
    ? { status: 'failed', channels: {}, reason: 'notify_error' }
    : confirmationNoticeStatus(booking, attempt);
  return {
    ok: true,
    confirmed: true,
    transitioned: !!transition.transitioned,
    idempotent: !!transition.idempotent,
    booking,
    bookingVersion: booking && booking.bookingVersion,
    notification,
    ...(transition.occupancyVerified ? { occupancyVerified: true } : {}),
    ...(transition.incidentCleanupPending ? { incidentCleanupPending: true } : {}),
  };
}

module.exports = {
  isConfirmedBooking,
  confirmBookingTransition,
  confirmAppointment,
  confirmationNoticeStatus,
  // test seam
  setBookingStoreOverride,
};
