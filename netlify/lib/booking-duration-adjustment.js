'use strict';

/**
 * Owner duration adjustment for one booking (Smart Auto-Confirmation V1).
 *
 * Used when a request carries an add-on whose time cannot be predicted (its
 * minutes are not approved), or when the owner knows a job needs more or less
 * time than the approved duration. Works only while duration enforcement is
 * effective (CD1_DURATION_ENFORCEMENT=enforce) and the approved configuration
 * allows adjustments (capacity.bookingAdjustmentAllowed = true).
 *
 * Bounds (approved capacity contract):
 *   increase  ≤ bookingAdjustmentMaxIncreaseMinutes (when set; otherwise only
 *             the working day bounds it)
 *   decrease  only when bookingAdjustmentMaxDecreaseMinutes is set, and never
 *             below the known approved minimum of the service
 * The base is the approved duration of the current service (or, with unknown
 * add-on minutes, the known minimum: approved package + approved add-ons).
 *
 * Order (never shortens or moves occupancy without a successful revalidation):
 *   1. under the day lock, the new span is checked against every other hold
 *      and reserved (checkout-capacity.reserveServiceChange);
 *   2. the record is written with CAS, naming the new span + snapshot;
 *   3. only then, under the lock, this booking's keys outside the new span
 *      are released (a shorter job frees its tail last).
 * A conflict keeps the old record and reservation. A lost CAS compensates
 * and then re-asserts the stored record's span (never fewer keys than the
 * stored record needs).
 *
 * The adjustment is recorded on the booking (durationAdjustment) and in its
 * duration snapshot (source owner_adjusted). It applies only to the unchanged
 * service: a later package / vehicle / add-on change voids it. An adjusted
 * booking is never confirmed automatically.
 */

const DE = require('./duration-enforcement');

function fail(error, statusCode, userMessage = null, extra = {}) {
  return { ok: false, error, statusCode, ...(userMessage ? { userMessage } : {}), ...extra };
}

const STARTED = new Set([
  'en_route', 'en route', 'arrived', 'on site', 'on-site', 'in_progress', 'in progress', 'in-progress', 'started', 'paused',
  'issue_reported', 'completed', 'completed_pending_payment', 'completed_pending_admin_review', 'completed_paid', 'closed',
]);

function nonNull(v) { return v !== null && v !== undefined; }

/**
 * Validate and plan an adjustment. Pure apart from the reads passed in.
 * Returns { ok, base, minutes, next, plan } or a failure.
 */
function planAdjustment({ booking, serviceMinutes, note, actor, ctx, config, nowIso }) {
  const minutes = Number(serviceMinutes);
  if (!Number.isInteger(minutes) || minutes < 15 || minutes > 1440) return fail('invalid_minutes', 400, 'Enter whole minutes between 15 and 1440.');
  const cap = ctx.capacity || {};
  if (cap.bookingAdjustmentAllowed !== true) return fail('duration_adjustment_not_allowed', 409, 'Per-booking duration adjustments are not approved in Service Durations.');
  const vehicles = booking.service && Array.isArray(booking.service.vehicles) && booking.service.vehicles.length ? booking.service.vehicles : (booking.vehicles || []);
  const resolution = require('./capacity-engine').resolveOperationalDuration(ctx.doc, { vehicles, date: booking.preferredDate });
  let base = null;
  if (resolution && resolution.status === 'complete' && resolution.autoConfirmEligible === true) base = resolution.serviceMinutes;
  else if (resolution && resolution.partial === true && Number.isFinite(resolution.knownServiceMinutes)) base = resolution.knownServiceMinutes;
  if (!Number.isFinite(base)) return fail('duration_adjustment_unsupported', 409, 'This service has no approved duration to adjust (package not approved, special service or unsupported category).');
  const delta = minutes - base;
  if (delta > 0 && nonNull(cap.bookingAdjustmentMaxIncreaseMinutes) && delta > cap.bookingAdjustmentMaxIncreaseMinutes) {
    return fail('adjustment_exceeds_limit', 409, `The approved maximum increase is ${cap.bookingAdjustmentMaxIncreaseMinutes} min.`);
  }
  if (delta < 0) {
    if (resolution.partial === true) return fail('below_known_minimum', 409, `The known minimum for this service is ${base} min.`);
    if (!nonNull(cap.bookingAdjustmentMaxDecreaseMinutes) || -delta > cap.bookingAdjustmentMaxDecreaseMinutes) {
      return fail('adjustment_exceeds_limit', 409, nonNull(cap.bookingAdjustmentMaxDecreaseMinutes)
        ? `The approved maximum decrease is ${cap.bookingAdjustmentMaxDecreaseMinutes} min.`
        : 'Decreases are not approved in Service Durations.');
    }
  }
  const adjustment = {
    schemaVersion: DE.ADJUSTMENT_SCHEMA_VERSION,
    serviceMinutes: minutes,
    baseMinutes: base,
    inputsFingerprint: DE.inputsFingerprint(booking),
    approvalVersion: ctx.approved ? ctx.approved.approvalVersion ?? null : null,
    by: actor,
    at: nowIso,
    note: note ? String(note).slice(0, 200) : null,
  };
  const candidate = { ...booking, durationAdjustment: adjustment };
  const plan = DE.planEnforcedOccupancy({ booking: candidate, date: booking.preferredDate, startTime: booking.preferredTime, config, ctx, reason: 'duration_adjustment', nowIso });
  if (!plan.ok) return { ...plan, statusCode: plan.statusCode || 409 };
  const eventLog = Array.isArray(booking.eventLog) ? booking.eventLog.slice() : [];
  eventLog.push({ action: 'duration_adjusted', at: nowIso, by: actor, minutes, baseMinutes: base });
  const next = {
    ...candidate,
    ...DE.planFields(plan),
    updatedAt: nowIso,
    updatedByRole: 'admin',
    updatedBy: actor,
    lastAction: 'duration_adjusted',
    eventLog,
  };
  return { ok: true, base, minutes, plan, next };
}

async function readStrong(id, deps) {
  if (deps.readBooking) return deps.readBooking(id);
  const rec = await require('./booking-repository').getBookingRecord(id, { requireStrong: true });
  return rec && rec.exists ? rec.booking : null;
}

/**
 * Preview (apply=false) or apply an adjustment. Preview writes nothing.
 */
async function adjustBookingDuration({ bookingId, serviceMinutes, note = null, actor = 'admin', apply = false, env = process.env, nowMs = Date.now(), deps = {} } = {}) {
  if (DE.durationMode(env) !== DE.MODES.ENFORCE) {
    return fail('duration_enforcement_inactive', 409, 'Duration adjustments apply only while duration enforcement is active. Nothing was changed.');
  }
  const id = String(bookingId || '').trim();
  if (!id) return fail('missing_booking_id', 400);
  const ctx = await (deps.loadDurationContext || DE.loadDurationContext)();
  if (!ctx || !ctx.ok) return fail('booking_verification_unavailable', 503);
  if (!ctx.ready) return fail('duration_configuration_not_ready', 409, 'The approved service durations are incomplete.');
  let config;
  try {
    const loaded = await (deps.loadAvailability || require('./ops-config').loadOperationalAvailability)();
    if (!loaded || !loaded.ok) return fail('booking_verification_unavailable', 503);
    config = loaded.config;
  } catch {
    return fail('booking_verification_unavailable', 503);
  }
  let booking;
  try { booking = await readStrong(id, deps); } catch { return fail('booking_verification_unavailable', 503); }
  if (!booking) return fail('not_found', 404);
  const hold = require('./slot-index').slotHoldForBooking(booking, nowMs);
  if (!hold.active || booking.isDraft === true) return fail('booking_not_active', 409, 'Only an active, scheduled booking can be adjusted.');
  if (STARTED.has(String(booking.jobStatus || '').toLowerCase())) return fail('job_started', 409, 'The job has started; its duration is no longer adjusted here.');
  const nowIso = new Date(nowMs).toISOString();
  const planned = planAdjustment({ booking, serviceMinutes, note, actor, ctx, config, nowIso });
  if (!planned.ok) return planned;
  const preview = {
    baseMinutes: planned.base,
    serviceMinutes: planned.minutes,
    occupiedMinutes: planned.plan.durationSnapshot.occupiedMinutes,
    cellsBefore: (booking.durationSnapshot && booking.durationSnapshot.cells) || require('./slot-index').spanWritesFor(booking).writes.map((w) => w.slotTime),
    cellsAfter: planned.plan.cells,
    date: booking.preferredDate,
  };
  if (!apply) return { ok: true, applied: false, preview };

  const CC = deps.checkoutCapacity || require('./checkout-capacity');
  const commitBooking = deps.commitBooking || require('./booking-repository').commitBooking;
  const reserved = await CC.reserveServiceChange({ previous: booking, next: planned.next, config: DE.capacityConfig(config), env });
  if (!reserved || !reserved.ok) {
    return reserved && reserved.error === 'capacity_conflict'
      ? fail('capacity_conflict', 409, 'That duration does not fit: it would overlap another booking. Nothing was changed.', { cell: reserved.cell || null })
      : (reserved || fail('booking_verification_unavailable', 503));
  }
  const commit = await commitBooking({
    bookingId: id,
    expectedBookingVersion: Math.max(0, Math.round(Number(booking.bookingVersion) || 0)),
    nextAggregate: planned.next,
    syncSlots: false,
  }).catch(() => ({ ok: false, error: 'booking_store_failed' }));
  const dates = CC.bookingDates(booking, planned.next);
  if (!commit || !commit.ok) {
    if (reserved.compensate) await reserved.compensate().catch(() => null);
    // Never leave the stored record's span short after a compensation that
    // raced another writer.
    try {
      const stored = await readStrong(id, deps);
      if (stored) await CC.withCapacityLock(CC.bookingDates(stored), () => CC.ensureBookedSpan(stored, { config: DE.capacityConfig(config), nowMs }));
    } catch { /* extra keys only over-protect */ }
    return fail(commit && commit.error === 'version_conflict' ? 'version_conflict' : 'booking_store_failed', 409, 'The booking changed meanwhile. Reload and try again. Nothing was changed.');
  }
  let released = null;
  try {
    released = await CC.withCapacityLock(dates, () => CC.releaseOwnKeysOutside(commit.booking, dates));
  } catch {
    released = { ok: false, deferred: true };
  }
  console.log('[duration-adjustment] applied', { bookingRef: id.length > 6 ? `…${id.slice(-6)}` : id, baseMinutes: planned.base, serviceMinutes: planned.minutes, released: released && released.released });
  return { ok: true, applied: true, preview, booking: commit.booking, released };
}

const DURATION_ADJUSTMENT_ACTIONS = Object.freeze(['preview_duration_adjustment', 'apply_duration_adjustment']);

async function durationAdjustmentAction(action, body = {}, actor = 'admin', meta = {}) {
  if (!DURATION_ADJUSTMENT_ACTIONS.includes(action)) return { statusCode: 400, body: { ok: false, error: 'unknown_action' } };
  const r = await adjustBookingDuration({
    bookingId: body.bookingId,
    serviceMinutes: body.serviceMinutes,
    note: body.note,
    actor,
    apply: action === 'apply_duration_adjustment',
    env: meta.env || process.env,
    deps: meta.deps || {},
  });
  if (!r.ok) return { statusCode: r.statusCode || 409, body: { ok: false, error: r.error, userMessage: r.userMessage || null } };
  return { statusCode: 200, body: { ok: true, applied: r.applied, preview: r.preview } };
}

module.exports = {
  DURATION_ADJUSTMENT_ACTIONS,
  planAdjustment,
  adjustBookingDuration,
  durationAdjustmentAction,
};
