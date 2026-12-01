/**
 * Canonical command boundary for Release A booking mutations.
 */

const crypto = require('crypto');
const { getBookingRecord, commitBooking } = require('./booking-repository');
const {
  normalizeAggregate,
  buildNextAggregate,
  materialProjection,
  remainingCents,
  ensureVehicleIds,
  newVehicleId,
} = require('./booking-aggregate');
const { quoteService, applyServiceDelta } = require('./canonical-quote');
const { dollarsToCents, asArray } = require('./historical-adapter');
const { blobsStore } = require('./tech-security');
const { REQUEST_STORE } = require('./customer-change-requests');
const { supersedeOpenAttempts, expireSupersededAttempts } = require('./payment-service');
const {
  normalizeIdempotencyKey,
  mutationFingerprint,
  requestIdFromKey,
} = require('./operation-idempotency');
const { buildRescheduleEventId } = require('./appointment-lifecycle-state');

function requestId() {
  return `cr_${crypto.randomBytes(10).toString('base64url')}`;
}

async function rebuildRequestIndex(changeRequest) {
  try {
    const store = await blobsStore(REQUEST_STORE);
    await store.setJSON(changeRequest.id || changeRequest.requestId, {
      ...changeRequest,
      id: changeRequest.id || changeRequest.requestId,
      rebuildable: true,
      updatedAt: new Date().toISOString(),
    });
    return { ok: true };
  } catch (err) {
    const result = { ok: false, error: err.message || 'index_write_failed' };
    try {
      const { reportOpsStabilityAlert, ALERT_KINDS } = require('./ops-stability-alerts');
      await reportOpsStabilityAlert({
        kind: ALERT_KINDS.CHANGE_REQUEST_INDEX_LAG,
        bookingId: changeRequest && (changeRequest.bookingId || changeRequest.booking_id),
        detail: result.error,
        meta: {
          requestId: changeRequest && (changeRequest.id || changeRequest.requestId),
          status: changeRequest && changeRequest.status,
        },
      });
    } catch { /* never block command path */ }
    return result;
  }
}

/**
 * Submit a customer change request — embeds on aggregate, rebuilds index after commit.
 */
async function submitChangeRequestCommand({
  bookingId,
  expectedBookingVersion,
  requestType,
  target,
  delta,
  authorizedRef,
  extraPatches = {},
  idempotencyKey = '',
}) {
  const current = await getBookingRecord(bookingId);
  if (!current.exists) return { ok: false, error: 'not_found', statusCode: 404 };

  const { ok, aggregate } = normalizeAggregate(current.booking);
  if (!ok) return { ok: false, error: 'invalid_aggregate' };

  const operationKey = normalizeIdempotencyKey(idempotencyKey);
  const fingerprint = mutationFingerprint({ bookingId, requestType, target: target || {}, delta: delta || {} });
  if (idempotencyKey && !operationKey) {
    return { ok: false, error: 'invalid_idempotency_key', statusCode: 400 };
  }
  if (operationKey) {
    const replay = asArray(aggregate.changeRequests).find((row) => row?.idempotencyKey === operationKey);
    if (replay) {
      if (replay.requestFingerprint !== fingerprint) {
        return { ok: false, error: 'idempotency_conflict', statusCode: 409 };
      }
      return {
        ok: true,
        idempotent: true,
        booking: aggregate,
        changeRequest: replay,
        projection: materialProjection(aggregate),
      };
    }
  }

  const actualVersion = Math.round(Number(aggregate.bookingVersion) || 0);
  const expected = expectedBookingVersion != null
    ? Math.round(Number(expectedBookingVersion))
    : actualVersion;
  if (actualVersion !== expected) {
    return { ok: false, error: 'version_conflict', statusCode: 409, actualBookingVersion: actualVersion };
  }

  let service = aggregate.service;
  let quote = aggregate.quote;
  let schedulePatch = {};
  let proposedApprovedCents = null;
  let proposedQuoteVersion = null;

  const moneyTypes = new Set(['package_change_request', 'addon_request', 'addon_remove_request']);
  if (moneyTypes.has(requestType)) {
    // Proposal only — compute quote from a tentative service delta, but do NOT mutate
    // live service/quote until Admin approve. Premature apply caused approve noop → version_conflict.
    const applied = applyServiceDelta(service, target, delta);
    if (!applied.ok) return { ok: false, error: applied.error, statusCode: 400 };
    if (applied.noop) {
      return {
        ok: true,
        noop: true,
        reason: applied.reason || 'duplicate_addon',
        booking: aggregate,
        projection: materialProjection(aggregate),
      };
    }
    const travelCents = dollarsToCents(aggregate.travelFeeAmount || aggregate.zoneSurcharge || 0);
    const quoted = quoteService(applied.service, {
      basedOnBookingVersion: actualVersion,
      previousQuoteVersion: aggregate.quoteVersion || aggregate.quote?.quoteVersion || 0,
      travelCents,
      bookingBase: aggregate,
    });
    if (!quoted.ok) return { ok: false, error: quoted.error || 'invalid_pricing', statusCode: 400 };
    proposedApprovedCents = quoted.quote.approvedCents;
    proposedQuoteVersion = quoted.quote.quoteVersion;
    // Keep live service + quote unchanged until decide(approve)
    service = aggregate.service;
    quote = aggregate.quote;
  } else if (requestType === 'vehicle_remove_request') {
    const vehicles = ensureVehicleIds(service.vehicles || []);
    let vehicleId = String(target?.vehicleId || '').trim();
    if (!vehicleId && vehicles.length === 1) vehicleId = vehicles[0].vehicleId;
    if (!vehicleId) {
      return { ok: false, error: 'vehicle_target_required', statusCode: 400 };
    }
    const idx = vehicles.findIndex((v) => String(v.vehicleId) === vehicleId);
    if (idx < 0) {
      return { ok: false, error: 'vehicle_not_found', statusCode: 400 };
    }
    if (vehicles.length <= 1) {
      return {
        ok: false,
        error: 'last_vehicle_denied',
        statusCode: 409,
        message: 'To remove the final vehicle, cancel the appointment or contact us.',
      };
    }
    const openDup = asArray(aggregate.changeRequests).some((r) => {
      const st = String(r.status || '').toLowerCase();
      if (!['pending', 'pending_approval', 'needs_clarification', 'awaiting_admin'].includes(st)) {
        return false;
      }
      const rt = r.type || r.requestType;
      if (rt !== 'vehicle_remove_request') return false;
      return String(r.target?.vehicleId || '') === vehicleId;
    });
    if (openDup) {
      return {
        ok: false,
        error: 'duplicate_pending_request',
        statusCode: 409,
        message: 'A removal request for this vehicle is already pending review.',
      };
    }
    const removed = vehicles[idx];
    const remaining = vehicles.filter((_, i) => i !== idx);
    const travelCents = dollarsToCents(aggregate.travelFeeAmount || aggregate.zoneSurcharge || 0);
    const quoted = quoteService({ ...service, vehicles: remaining }, {
      basedOnBookingVersion: actualVersion,
      previousQuoteVersion: aggregate.quoteVersion || aggregate.quote?.quoteVersion || 0,
      travelCents,
      bookingBase: aggregate,
    });
    if (!quoted.ok) return { ok: false, error: quoted.error || 'invalid_pricing', statusCode: 400 };
    proposedApprovedCents = quoted.quote.approvedCents;
    proposedQuoteVersion = quoted.quote.quoteVersion;
    // Attach proposal snapshot onto delta for admin / customer UI (live booking unchanged)
    delta = {
      ...(delta && typeof delta === 'object' ? delta : {}),
      operation: 'vehicle_remove',
      vehicleSnapshot: {
        vehicleId,
        year: removed.year || '',
        make: removed.make || '',
        model: removed.model || '',
        vehicleLabel: removed.vehicleLabel || removed.label
          || [removed.year, removed.make, removed.model].filter(Boolean).join(' '),
        packageId: removed.packageId || removed.pkgId || '',
        packageName: removed.pkgName || removed.packageName || '',
        addons: Array.isArray(removed.addons) ? removed.addons : [],
        basePrice: removed.basePrice != null ? removed.basePrice : removed.packagePrice,
        subtotal: removed.subtotal,
      },
      currentApprovedCents: Math.round(Number(aggregate.ledger?.approvedCents)
        || dollarsToCents(aggregate.approvedFinalAmount || aggregate.totalPrice || 0) || 0),
      proposedApprovedCents,
    };
    target = { vehicleId };
    service = aggregate.service;
    quote = aggregate.quote;
    schedulePatch = { customerChangePending: true };
  } else if (requestType === 'vehicle_add_request' || requestType === 'vehicle_replace_request') {
    const { applyVehicleOperation } = require('./vehicle-financial-mutation');
    const op = requestType === 'vehicle_add_request' ? 'add' : 'replace';
    const applied = applyVehicleOperation(service, {
      op,
      target: target || {},
      vehicle: delta || {},
    });
    if (!applied.ok) return applied;
    const travelCents = dollarsToCents(aggregate.travelFeeAmount || aggregate.zoneSurcharge || 0);
    const quoted = quoteService(applied.service, {
      basedOnBookingVersion: actualVersion,
      previousQuoteVersion: aggregate.quoteVersion || aggregate.quote?.quoteVersion || 0,
      travelCents,
      bookingBase: aggregate,
    });
    if (!quoted.ok) return { ok: false, error: quoted.error || 'invalid_pricing', statusCode: 400 };
    proposedApprovedCents = quoted.quote.approvedCents;
    proposedQuoteVersion = quoted.quote.quoteVersion;
    delta = {
      ...(delta && typeof delta === 'object' ? delta : {}),
      operation: op === 'add' ? 'vehicle_add' : 'vehicle_replace',
      currentApprovedCents: Math.round(Number(aggregate.ledger?.approvedCents)
        || dollarsToCents(aggregate.approvedFinalAmount || aggregate.totalPrice || 0) || 0),
      proposedApprovedCents,
    };
    service = aggregate.service;
    quote = aggregate.quote;
    schedulePatch = { customerChangePending: true };
  } else if (requestType === 'reschedule_request') {
    schedulePatch = {
      rescheduledByClient: true,
      rescheduleRequestedDate: delta?.requestedDate || '',
      rescheduleRequestedTime: delta?.requestedTime || '',
      customerChangePending: true,
    };
  } else if (requestType === 'address_update') {
    // Jobber-style: request only until admin approve — do not mutate live address on submit.
    schedulePatch = {
      addressChangedByClient: true,
      requestedAddress: delta?.serviceAddress || delta?.address || '',
      customerChangePending: true,
    };
  } else {
    schedulePatch = { customerChangePending: true };
  }

  const reqVersion = asArray(aggregate.changeRequests).length + 1;
  const changeRequest = {
    requestId: requestIdFromKey(bookingId, operationKey) || requestId(),
    id: null, // set below
    requestVersion: reqVersion,
    // Service/quote basis (before this write)
    baseBookingVersion: actualVersion,
    // Version after embedding this request — decide uses this to detect true drift
    embeddedBookingVersion: actualVersion + 1,
    quoteVersion: quote?.quoteVersion || aggregate.quoteVersion || 0,
    type: requestType,
    requestType,
    target: target || {},
    delta: delta || {},
    status: 'pending',
    submittedBy: authorizedRef || 'customer',
    submittedAt: new Date().toISOString(),
    idempotencyKey: operationKey || undefined,
    requestFingerprint: operationKey ? fingerprint : undefined,
    proposedApprovedCents: proposedApprovedCents != null
      ? proposedApprovedCents
      : (quote?.approvedCents ?? null),
    proposedQuoteVersion: proposedQuoteVersion,
  };
  changeRequest.id = changeRequest.requestId;

  const nextRequests = [...asArray(aggregate.changeRequests), changeRequest];
  const patches = {
    service,
    quote,
    quoteVersion: quote?.quoteVersion || aggregate.quoteVersion,
    changeRequests: nextRequests,
    customerChangePending: true,
    ...schedulePatch,
    ...(extraPatches && typeof extraPatches === 'object' ? extraPatches : {}),
    eventLog: [
      ...asArray(aggregate.eventLog),
      {
        action: 'customer_change_requested',
        requestType,
        requestId: changeRequest.requestId,
        at: changeRequest.submittedAt,
        by: 'customer',
        bookingVersion: actualVersion,
      },
    ],
  };

  if ((moneyTypes.has(requestType)
      || ['vehicle_add_request', 'vehicle_replace_request', 'vehicle_remove_request'].includes(requestType))
    && proposedApprovedCents != null) {
    // Proposal only — do not change ledger until Admin applies
    patches.proposedTotal = (proposedApprovedCents || 0) / 100;
  }

  const next = buildNextAggregate(aggregate, patches);
  const committed = await commitBooking({
    bookingId,
    expectedBookingVersion: expected,
    nextAggregate: next,
  });
  if (!committed.ok) {
    if (operationKey && committed.error === 'version_conflict') {
      const refreshed = await getBookingRecord(bookingId);
      if (refreshed.exists) {
        const normalized = normalizeAggregate(refreshed.booking);
        const replay = normalized.ok
          ? asArray(normalized.aggregate.changeRequests).find((row) => row?.idempotencyKey === operationKey)
          : null;
        if (replay && replay.requestFingerprint === fingerprint) {
          return {
            ok: true,
            idempotent: true,
            booking: normalized.aggregate,
            changeRequest: replay,
            projection: materialProjection(normalized.aggregate),
          };
        }
      }
    }
    return committed;
  }

  const indexResult = await rebuildRequestIndex({
    ...changeRequest,
    bookingId,
    previousState: requestType === 'vehicle_remove_request'
      ? {
        bookingVersion: actualVersion,
        vehicle: (delta && delta.vehicleSnapshot) || {},
        vehicleSubtotal: delta?.vehicleSnapshot?.subtotal,
        packageName: delta?.vehicleSnapshot?.packageName,
        addons: delta?.vehicleSnapshot?.addons || [],
        approvedFinalAmount: (delta?.currentApprovedCents != null
          ? delta.currentApprovedCents / 100
          : undefined),
        paidAmount: Math.max(0, Math.round(Number(aggregate.ledger?.settledCents) || 0)) / 100,
        remainingBalance: Math.max(
          0,
          Math.round(Number(aggregate.ledger?.approvedCents) || 0)
            - Math.round(Number(aggregate.ledger?.settledCents) || 0)
            - Math.round(Number(aggregate.ledger?.creditedCents) || 0)
        ) / 100,
        vehicleCount: ensureVehicleIds(aggregate.service?.vehicles || []).length,
      }
      : { bookingVersion: actualVersion },
    requestedState: {
      ...delta,
      target,
      proposedTotal: changeRequest.proposedApprovedCents != null
        ? changeRequest.proposedApprovedCents / 100
        : undefined,
      quoteVersion: changeRequest.quoteVersion,
      baseBookingVersion: changeRequest.baseBookingVersion,
      priceDifference: changeRequest.proposedApprovedCents != null
        && delta?.currentApprovedCents != null
        ? (changeRequest.proposedApprovedCents - delta.currentApprovedCents) / 100
        : undefined,
    },
    status: 'pending',
    authorizedRef,
  });

  return {
    ok: true,
    booking: committed.booking,
    changeRequest,
    indexOk: indexResult.ok,
    projection: materialProjection(committed.booking),
  };
}

/**
 * Admin decide — apply or reject; stale versions → 409 or requote.
 * Applied status and next booking version commit atomically.
 */
const RESCHEDULE_CONFLICTS = new Set([
  'booking_slot_unavailable',
  'booking_date_unavailable',
  'booking_time_unavailable',
  'ceramic_duration_exceeds_day',
  'missing_span',
]);

function isRescheduleRequest(cr) {
  return String((cr && (cr.type || cr.requestType)) || '') === 'reschedule_request';
}

function rescheduleIndexFailure(result) {
  const error = result && result.error ? result.error : 'booking_verification_unavailable';
  if (RESCHEDULE_CONFLICTS.has(error)) {
    return { ok: false, error, statusCode: 409 };
  }
  if (error === 'partial_reservation_rejected' || error === 'occupancy_incomplete') {
    return { ok: false, error: 'occupancy_incomplete', statusCode: 503 };
  }
  if (result && result.reason === 'capacity_lock_busy') {
    // Bounded capacity-lock timeout: nothing moved; retryable, never a conflict.
    return { ok: false, error: 'booking_verification_unavailable', statusCode: 503, reason: 'capacity_lock_busy', retryable: true, retryAfterSeconds: result.retryAfterSeconds || 2 };
  }
  return { ok: false, error: 'booking_verification_unavailable', statusCode: 503 };
}

function spanReadyForReschedule(ready) {
  return !!(ready && ready.ok && !ready.skipped && ready.complete);
}

/**
 * Active job states an admin may move. Built from JOB_STATUSES minus every
 * status that means the service already ran or the assignment already ended,
 * plus the not_started/open aliases normalizeJobStatus already accepts.
 * paused is a technician field state (TECH_STATUS_UPDATES), still an open job.
 * Unknown tokens are absent on purpose and fail closed.
 */
const RESCHEDULABLE_JOB_STATUSES = new Set([
  'pending_review',
  'confirmed',
  'assigned',
  'accepted',
  'en_route',
  'arrived',
  'in_progress',
  'paused',
  'issue_reported',
  'reopened',
  'not_started',
  'open',
]);

/**
 * Tokens that already mean a finished or ended booking somewhere in this
 * repository: JOB_STATUSES terminals, LEGACY_STATUS_TO_JOB terminals,
 * update-booking's legacy job words, paymentWorkflowStatus refunded,
 * and appointmentStatus values slot occupancy already treats as inactive.
 */
const TERMINAL_BOOKING_TOKENS = new Set([
  'completed',
  'completed_paid',
  'completed_pending_payment',
  'completed_pending_admin_review',
  'cancelled',
  'canceled',
  'rejected',
  'revoked',
  'refunded',
  'closed',
  'paid',
  'no-show',
  'no_show',
  'archived',
  'archived_test',
]);

const RESCHEDULE_BLOCKED_MESSAGE = 'This appointment can no longer be rescheduled.';

/** Fields a reschedule commit may change. Everything else stays on the raw record. */
const RESCHEDULE_MUTABLE_FIELDS = new Set([
  'preferredDate',
  'preferredTime',
  'confirmedDate',
  'confirmedTime',
  'confirmedTimeWindow',
  'appointmentSchedule',
  'appointmentDurationMinutes',
  'durationSnapshot',
  'companionInterior',
  'slotReleasePending',
  'rescheduleEventId',
  'previousConfirmedDate',
  'rescheduledByClient',
  'rescheduledByAdmin',
  'rescheduledByAdminAt',
  'rescheduleRequestAppliedAt',
  'status',
  'appointmentStatus',
  'jobStatus',
  'updatedAt',
  'eventLog',
  'changeRequests',
  'customerChangePending',
]);

function bookingStateToken(value) {
  return String(value || '').trim().toLowerCase().replace(/\s+/g, ' ');
}

function rescheduleBlocked() {
  return {
    ok: false,
    error: 'booking_not_reschedulable',
    statusCode: 409,
    message: RESCHEDULE_BLOCKED_MESSAGE,
  };
}

/**
 * Fail closed on the raw record before any slot is calculated or claimed.
 * Does not call normalizeJobStatus: its default maps unknown values to
 * pending_review, which would reopen a state this command must refuse.
 */
function assertBookingReschedulable(raw) {
  if (!raw || typeof raw !== 'object') return rescheduleBlocked();
  if (raw.archived || raw.isTest || raw._historicalPaidClosed) return rescheduleBlocked();

  const appointment = bookingStateToken(raw.appointmentStatus);
  const workflow = bookingStateToken(raw.paymentWorkflowStatus);
  const payment = bookingStateToken(raw.paymentStatus);
  const cancelRequest = bookingStateToken(raw.cancellationRequestStatus);
  if (TERMINAL_BOOKING_TOKENS.has(appointment)) return rescheduleBlocked();
  if (workflow === 'refunded' || payment === 'refunded') return rescheduleBlocked();
  if (cancelRequest === 'resolved_approved' || cancelRequest === 'approved') return rescheduleBlocked();

  const job = bookingStateToken(raw.jobStatus);
  const legacy = bookingStateToken(raw.status);
  if (job && TERMINAL_BOOKING_TOKENS.has(job)) return rescheduleBlocked();
  if (legacy && TERMINAL_BOOKING_TOKENS.has(legacy)) return rescheduleBlocked();

  const { LEGACY_STATUS_TO_JOB } = require('./ops-schema');
  const legacyMapped = LEGACY_STATUS_TO_JOB[String(raw.status || '').trim()] || '';
  if (legacyMapped && !RESCHEDULABLE_JOB_STATUSES.has(legacyMapped)) return rescheduleBlocked();

  let effective = '';
  if (job === 'not_started' || job === 'open') effective = 'pending_review';
  else if (RESCHEDULABLE_JOB_STATUSES.has(job)) effective = job;
  else if (job) return rescheduleBlocked();
  else if (legacyMapped && RESCHEDULABLE_JOB_STATUSES.has(legacyMapped)) effective = legacyMapped;
  else return rescheduleBlocked();

  return { ok: true, jobStatus: effective };
}

/**
 * One deterministic id for a reschedule decision: booking, ISO date, and the
 * normalized catalog slot. Presentation text such as a window label is not
 * part of the id, so a retry of the same slot matches a stored decision.
 */
function canonicalRescheduleEventId(bookingId, isoDate, slot) {
  return buildRescheduleEventId(bookingId, isoDate, slot);
}

function patchRescheduleRecord(raw, patches) {
  const next = { ...(raw && typeof raw === 'object' ? raw : {}) };
  const source = patches && typeof patches === 'object' ? patches : {};
  for (const key of RESCHEDULE_MUTABLE_FIELDS) {
    if (Object.prototype.hasOwnProperty.call(source, key)) next[key] = source[key];
  }
  return next;
}

function rescheduleTargetFromPatches(fieldPatches, bookingId) {
  const patches = fieldPatches || {};
  return {
    isoDate: patches.preferredDate,
    slot: patches.preferredTime,
    eventId: patches.rescheduleEventId || canonicalRescheduleEventId(
      bookingId,
      patches.preferredDate,
      patches.preferredTime
    ),
  };
}

async function clearSlotReleasePending(aggregate) {
  const bookingId = aggregate.id || aggregate.bookingId;
  const current = await getBookingRecord(bookingId);
  if (!current.exists) return { ok: false, error: 'not_found', statusCode: 404 };
  const fresh = current.raw || current.booking;
  const pending = Array.isArray(fresh.slotReleasePending) ? fresh.slotReleasePending : [];
  const { releaseBookedSlots } = require('./slot-index');
  const { finalReady: bookedSpanReady } = require('./checkout-capacity');
  if (!pending.length) {
    const ready = await bookedSpanReady(fresh);
    if (!spanReadyForReschedule(ready)) {
      return { ok: false, error: 'occupancy_incomplete', statusCode: 503 };
    }
    return { ok: true, booking: fresh };
  }
  const released = await releaseBookedSlots(bookingId, pending);
  if (!released.ok) return { ok: false, error: 'occupancy_incomplete', statusCode: 503 };
  const next = patchRescheduleRecord(fresh, {
    slotReleasePending: [],
    updatedAt: new Date().toISOString(),
  });
  const committed = await commitBooking({
    bookingId,
    expectedBookingVersion: Math.round(Number(fresh.bookingVersion) || 0),
    nextAggregate: next,
    syncSlots: false,
  });
  if (!committed.ok) {
    const again = await getBookingRecord(bookingId);
    const againRaw = (again && again.raw) || (again && again.booking) || null;
    const still = Array.isArray(againRaw && againRaw.slotReleasePending)
      ? againRaw.slotReleasePending
      : [];
    if (!still.length && againRaw) {
      const ready = await bookedSpanReady(againRaw);
      if (spanReadyForReschedule(ready)) return { ok: true, booking: againRaw };
    }
    return { ok: false, error: 'occupancy_incomplete', statusCode: 503 };
  }
  const ready = await bookedSpanReady(committed.booking);
  if (!spanReadyForReschedule(ready)) {
    return { ok: false, error: 'occupancy_incomplete', statusCode: 503 };
  }
  return { ok: true, booking: committed.booking };
}

async function settleStoredReschedule(aggregate) {
  const { slotIndexReadsEnabled } = require('./slot-index');
  // Readiness and relocation go through the checkout capacity adapter
  // (identical calls by default; locked + strongly consistent in atomic mode).
  const { finalReady: bookedSpanReady } = require('./checkout-capacity');
  if (!slotIndexReadsEnabled()) {
    return { ok: false, error: 'booking_verification_unavailable', statusCode: 503 };
  }
  let ready = await bookedSpanReady(aggregate);
  if (!ready.ok || ready.skipped) {
    return { ok: false, error: 'booking_verification_unavailable', statusCode: 503 };
  }
  if (!ready.complete) {
    const relocated = await require('./checkout-capacity').relocate({ previous: aggregate, next: aggregate });
    // The record already names this span. A conflict here is an unfinished
    // move, not a clean rejection of the original reservation.
    if (!relocated.ok) return { ok: false, error: 'occupancy_incomplete', statusCode: 503 };
    ready = await bookedSpanReady(aggregate);
    if (!spanReadyForReschedule(ready)) {
      return { ok: false, error: 'occupancy_incomplete', statusCode: 503 };
    }
  }
  const pending = Array.isArray(aggregate.slotReleasePending) ? aggregate.slotReleasePending : [];
  if (!pending.length) return { ok: true, booking: aggregate, completedWork: false };
  const cleared = await clearSlotReleasePending(aggregate);
  if (!cleared.ok) return cleared;
  return { ok: true, booking: cleared.booking, completedWork: true };
}

async function prepareRescheduleMove(aggregate, cr) {
  const gate = assertBookingReschedulable(aggregate);
  if (!gate.ok) return gate;

  const requestedDate = cr.delta?.requestedDate || cr.delta?.preferredDate || aggregate.preferredDate;
  const requestedTime = cr.delta?.requestedTime || cr.delta?.preferredTime || aggregate.preferredTime;
  const { loadOperationalAvailability } = require('./ops-config');
  const { validateBookingSchedule, normalizePreferredTime } = require('./operational-availability');
  const { planCheckoutOccupancy } = require('./booking-schedule');
  const { slotIndexReadsEnabled } = require('./slot-index');

  const loadedAvailability = await loadOperationalAvailability();
  if (!loadedAvailability.ok) {
    return { ok: false, error: 'availability_unavailable', statusCode: 503 };
  }
  const config = loadedAvailability.config;
  const schedule = validateBookingSchedule(requestedDate, requestedTime, { config });
  if (!schedule.ok) {
    return { ok: false, error: schedule.error || 'booking_date_unavailable', statusCode: 409 };
  }
  if (!slotIndexReadsEnabled()) {
    return { ok: false, error: 'booking_verification_unavailable', statusCode: 503 };
  }

  // Duration enforcement: the moved booking keeps its approved duration (the
  // longer of its snapshot and the current approval) and the new span is
  // revalidated under the lock of both dates before the old one is released.
  // A booking reserved during enforcement keeps its snapshot duration even
  // after the gate is turned off (safe rollback). Otherwise: unchanged.
  const DE = require('./duration-enforcement');
  const resolved = await DE.resolvePlan({
    booking: aggregate,
    date: schedule.preferredDate,
    startTime: schedule.preferredTime,
    config,
    reason: 'reschedule',
    preserveSnapshot: true,
  });
  if (!resolved.ok) return { ok: false, error: 'booking_verification_unavailable', statusCode: 503 };
  let plan;
  let capacityConfig = config;
  if (resolved.plan) {
    if (!resolved.plan.ok) {
      return { ok: false, error: resolved.plan.error || 'booking_date_unavailable', statusCode: resolved.plan.statusCode || 409, ...(resolved.plan.userMessage ? { userMessage: resolved.plan.userMessage } : {}) };
    }
    plan = resolved.plan;
    if (resolved.mode === DE.MODES.ENFORCE) capacityConfig = DE.capacityConfig(config);
  } else {
    plan = planCheckoutOccupancy(
      aggregate,
      schedule.preferredDate,
      schedule.preferredTime,
      config
    );
    if (!plan.ok) {
      return { ok: false, error: plan.error || 'booking_date_unavailable', statusCode: 409 };
    }
    if (resolved.mode === DE.MODES.SHADOW) {
      await DE.shadowCompare({ label: 'reschedule', booking: aggregate, date: schedule.preferredDate, startTime: schedule.preferredTime, config, liveCells: (plan.span && plan.span.slots) || [] });
    }
  }
  const durationSnapshotPatch = plan.durationSnapshot
    ? { durationSnapshot: plan.durationSnapshot }
    : (aggregate.durationSnapshot ? { durationSnapshot: null } : {});

  const bookingId = aggregate.id || aggregate.bookingId;
  const slot = normalizePreferredTime(schedule.preferredTime) || schedule.preferredTime;
  const nextBooking = {
    ...aggregate,
    id: bookingId,
    preferredDate: schedule.preferredDate,
    preferredTime: slot,
    appointmentDurationMinutes: plan.minutes,
    companionInterior: !!plan.companionInterior,
    appointmentSchedule: plan.appointmentSchedule,
    ...durationSnapshotPatch,
    isDraft: false,
    kind: 'booking',
  };
  const moved = await require('./checkout-capacity').relocate({ previous: aggregate, next: nextBooking, config: capacityConfig });
  if (!moved.ok) return rescheduleIndexFailure(moved);

  const fieldPatches = {
    preferredDate: schedule.preferredDate,
    preferredTime: slot,
    confirmedDate: schedule.preferredDate,
    confirmedTime: slot,
    status: 'Rescheduled',
    rescheduledByClient: false,
    previousConfirmedDate: aggregate.confirmedDate || aggregate.preferredDate || '',
    rescheduleEventId: canonicalRescheduleEventId(bookingId, schedule.preferredDate, slot),
    appointmentSchedule: plan.appointmentSchedule,
    appointmentDurationMinutes: plan.minutes,
    ...durationSnapshotPatch,
    companionInterior: !!plan.companionInterior,
    slotReleasePending: moved.obsolete,
  };
  if (!String(aggregate.jobStatus || '').trim()) fieldPatches.jobStatus = gate.jobStatus;
  return { ok: true, fieldPatches, added: moved.added || [] };
}

/**
 * Map an admin window or catalog slot onto one known arrival slot.
 * A window contributes only its start when that start is itself a catalog
 * slot. Unknown text is not snapped to a nearby slot.
 */
function capacitySlotFromAdminTime(raw) {
  const { normalizePreferredTime } = require('./operational-availability');
  const direct = normalizePreferredTime(raw);
  if (direct) return direct;
  const text = String(raw || '').trim().replace(/\s+/g, ' ');
  if (!text) return null;
  const windowMatch = /^(\d{1,2}:\d{2})\s*[–—-]\s*\d{1,2}:\d{2}\s*(AM|PM)$/i.exec(text);
  if (!windowMatch) return null;
  return normalizePreferredTime(`${windowMatch[1]} ${String(windowMatch[2]).toUpperCase()}`);
}

function resolveAdminCapacitySlot(booking, requestedTime, timeWindow) {
  const supplied = [requestedTime, timeWindow]
    .map((value) => String(value || '').trim())
    .filter(Boolean);
  if (supplied.length) {
    for (const raw of [requestedTime, timeWindow]) {
      if (!String(raw || '').trim()) continue;
      const slot = capacitySlotFromAdminTime(raw);
      if (slot) return slot;
    }
    return null;
  }
  return capacitySlotFromAdminTime(booking && booking.preferredTime)
    || capacitySlotFromAdminTime(booking && booking.confirmedTime)
    || capacitySlotFromAdminTime(booking && booking.confirmedTimeWindow);
}

function adminRescheduleAlreadyApplied(booking, target) {
  const { normalizePreferredTime } = require('./operational-availability');
  if (!booking || !target) return false;
  if (String(booking.preferredDate || '') !== target.isoDate) return false;
  if (String(booking.confirmedDate || '') !== target.isoDate) return false;
  if (normalizePreferredTime(booking.preferredTime) !== target.slot) return false;
  return String(booking.rescheduleEventId || '') === target.eventId;
}

/**
 * The new span is already claimed. If this attempt did not become the stored
 * record, drop only the keys it added. A record that already names this
 * exact move is settled instead of moved again.
 */
async function recoverRescheduleAttempt(bookingId, prepared, target) {
  const again = await getBookingRecord(bookingId);
  const stored = (again && again.raw) || (again && again.booking) || null;
  const { dropSpanKeysUnlessNeeded } = require('./slot-index');
  const dropped = await dropSpanKeysUnlessNeeded(prepared.added, stored);
  if (!dropped.ok) return { ok: false, error: 'occupancy_incomplete', statusCode: 503 };
  if (!stored || !adminRescheduleAlreadyApplied(stored, target)) return null;
  const settled = await settleStoredReschedule(stored);
  if (!settled.ok) return settled;
  return {
    ok: true,
    idempotent: true,
    booking: settled.booking,
    bookingVersion: settled.booking.bookingVersion,
  };
}

/**
 * Admin drawer and customer-request approval share the canonical reschedule
 * authority. Capacity is rechecked immediately before the record changes.
 * The previous span stays until the new record is stored, then settle
 * releases it. A repeated decision for the same date, slot, and event id
 * only finishes an incomplete release.
 */
async function applyAuthoritativeReschedule({
  booking,
  requestedDate,
  requestedTime = '',
  timeWindow = '',
  mode = 'admin',
  now = '',
}) {
  const bookingId = booking && (booking.id || booking.bookingId);
  if (!bookingId) return { ok: false, error: 'not_found', statusCode: 404 };

  const current = await getBookingRecord(bookingId);
  if (!current.exists || !current.raw) return { ok: false, error: 'not_found', statusCode: 404 };
  const gate = assertBookingReschedulable(current.raw);
  if (!gate.ok) return gate;
  const expected = Math.round(Number(current.raw.bookingVersion) || 0);

  const { isoDateParts } = require('./operational-availability');
  const dateParts = isoDateParts(requestedDate);
  if (!dateParts) {
    const missing = !String(requestedDate || '').trim();
    if (missing) {
      return {
        ok: false,
        error: mode === 'apply' ? 'no_reschedule_request' : 'date_required',
        statusCode: 400,
      };
    }
    return { ok: false, error: 'booking_date_unavailable', statusCode: 409 };
  }
  const isoDate = dateParts.iso;
  const slot = resolveAdminCapacitySlot(current.raw, requestedTime, timeWindow);
  if (!slot) return { ok: false, error: 'booking_time_unavailable', statusCode: 409 };

  const eventId = canonicalRescheduleEventId(bookingId, isoDate, slot);
  const target = { isoDate, slot, eventId };

  if (adminRescheduleAlreadyApplied(current.raw, target)) {
    const settled = await settleStoredReschedule(current.raw);
    if (!settled.ok) return settled;
    return {
      ok: true,
      idempotent: true,
      booking: settled.booking,
      bookingVersion: settled.booking.bookingVersion,
    };
  }

  const prepared = await prepareRescheduleMove(current.raw, {
    type: 'reschedule_request',
    requestType: 'reschedule_request',
    delta: { requestedDate: isoDate, requestedTime: slot },
  });
  if (!prepared.ok) return prepared;
  target.eventId = prepared.fieldPatches.rescheduleEventId;

  const latest = await getBookingRecord(bookingId);
  const latestRaw = latest && latest.raw;
  const latestVersion = Math.round(Number(latestRaw && latestRaw.bookingVersion) || 0);
  if (!latestRaw || latestVersion !== expected) {
    const recovered = await recoverRescheduleAttempt(bookingId, prepared, target);
    if (recovered) return recovered;
    return {
      ok: false,
      error: 'version_conflict',
      statusCode: 409,
      actualBookingVersion: latestVersion,
      expectedBookingVersion: expected,
    };
  }
  const still = assertBookingReschedulable(latestRaw);
  if (!still.ok) {
    await recoverRescheduleAttempt(bookingId, prepared, target);
    return still;
  }

  const stamp = now || new Date().toISOString();
  const { appendEventLog } = require('./ops-workflow');
  const rawTime = String(requestedTime || '').trim();
  const rawWindow = String(timeWindow || '').trim();
  const windowLabel = rawWindow || (rawTime && rawTime !== slot ? rawTime : '') || slot;
  const modePatches = mode === 'apply'
    ? {
      rescheduledByClient: false,
      rescheduleRequestAppliedAt: stamp,
      confirmedTimeWindow: windowLabel,
    }
    : {
      rescheduledByAdmin: true,
      rescheduledByAdminAt: stamp,
      rescheduledByClient: false,
      confirmedTimeWindow: windowLabel,
    };
  const next = patchRescheduleRecord(latestRaw, {
    ...prepared.fieldPatches,
    ...modePatches,
    updatedAt: stamp,
    eventLog: appendEventLog(latestRaw, mode === 'apply'
      ? { action: 'customer_reschedule_applied', by: 'admin', at: stamp }
      : {
        action: 'admin_reschedule',
        by: 'admin',
        confirmedDate: isoDate,
        confirmedTime: slot,
        confirmedTimeWindow: windowLabel,
        at: stamp,
      }),
  });

  let committed;
  try {
    committed = await commitBooking({
      bookingId,
      expectedBookingVersion: expected,
      nextAggregate: next,
      syncSlots: false,
    });
  } catch {
    const recovered = await recoverRescheduleAttempt(bookingId, prepared, target);
    if (recovered) return recovered;
    return { ok: false, error: 'occupancy_incomplete', statusCode: 503 };
  }
  if (!committed.ok) {
    const recovered = await recoverRescheduleAttempt(bookingId, prepared, target);
    if (recovered) return recovered;
    return committed;
  }

  const settled = await settleStoredReschedule(committed.booking);
  if (!settled.ok) return settled;
  return {
    ok: true,
    idempotent: false,
    booking: settled.booking,
    bookingVersion: settled.booking.bookingVersion,
  };
}

function rescheduleLanded(booking, fieldPatches, requestId) {
  if (!booking || !fieldPatches) return false;
  const { normalizePreferredTime } = require('./operational-availability');
  if (booking.preferredDate !== fieldPatches.preferredDate) return false;
  if (normalizePreferredTime(booking.preferredTime) !== fieldPatches.preferredTime) return false;
  return asArray(booking.changeRequests).some((row) => {
    const id = row.requestId || row.id;
    const status = String(row.status || '').toLowerCase();
    return id === requestId && (status === 'applied' || status === 'approved');
  });
}

async function publishRescheduleDecision(cr, bookingId, adminNote, appliedBookingVersion, paymentAttempts) {
  await rebuildRequestIndex({
    ...cr,
    id: cr.requestId || cr.id,
    bookingId,
    status: 'applied',
    adminDecision: 'approve',
    adminNote,
    decidedAt: new Date().toISOString(),
    appliedBookingVersion,
    appliedAutomatically: true,
    customerVisibleResult: 'Approved — your appointment details and totals were updated.',
  });
  const expiredAttemptIds = asArray(paymentAttempts)
    .filter((attempt) => attempt.status === 'superseded')
    .map((attempt) => attempt.providerObjectId)
    .filter(Boolean);
  const expireResult = await expireSupersededAttempts(paymentAttempts, process.env);
  return { expiredAttemptIds, expireResult };
}

async function finishRescheduleApproval({
  bookingId,
  expected,
  next,
  prepared,
  cr,
  adminNote,
  paymentAttempts,
  appliedBookingVersion,
}) {
  const committed = await commitBooking({
    bookingId,
    expectedBookingVersion: expected,
    nextAggregate: next,
    syncSlots: false,
  });
  if (!committed.ok) {
    const fresh = await getBookingRecord(bookingId);
    const stored = (fresh && fresh.raw) || (fresh && fresh.booking) || null;
    const { dropSpanKeysUnlessNeeded } = require('./slot-index');
    const dropped = await dropSpanKeysUnlessNeeded(prepared.added, stored);
    if (!dropped.ok) return { ok: false, error: 'occupancy_incomplete', statusCode: 503 };
    if (stored && rescheduleLanded(stored, prepared.fieldPatches, cr.requestId || cr.id)) {
      const settled = await settleStoredReschedule(stored);
      if (!settled.ok) return settled;
      const published = await publishRescheduleDecision(
        cr,
        bookingId,
        adminNote,
        appliedBookingVersion,
        (stored && stored.paymentAttempts) || paymentAttempts
      );
      return {
        ok: true,
        idempotent: true,
        booking: settled.booking,
        projection: materialProjection(settled.booking),
        expiredAttemptIds: published.expiredAttemptIds,
        providerExpire: published.expireResult,
      };
    }
    return committed;
  }

  const settled = await settleStoredReschedule(committed.booking);
  if (!settled.ok) return settled;
  const published = await publishRescheduleDecision(
    cr,
    bookingId,
    adminNote,
    appliedBookingVersion,
    paymentAttempts
  );
  return {
    ok: true,
    booking: settled.booking,
    projection: materialProjection(settled.booking),
    expiredAttemptIds: published.expiredAttemptIds,
    providerExpire: published.expireResult,
  };
}

/**
 * Approve a reschedule by copying the latest raw record and writing schedule
 * fields plus the change-request decision. Quote, ledger, and payment rows
 * stay as stored.
 */
async function approveRescheduleOnRawRecord({
  bookingId,
  current,
  cr,
  requests,
  expected,
  adminNote,
}) {
  const raw = current && current.raw;
  if (!raw) return { ok: false, error: 'not_found', statusCode: 404 };
  const gate = assertBookingReschedulable(raw);
  if (!gate.ok) return gate;
  const rawVersion = Math.round(Number(raw.bookingVersion) || 0);
  if (rawVersion !== expected) {
    return {
      ok: false,
      error: 'version_conflict',
      statusCode: 409,
      actualBookingVersion: rawVersion,
      expectedBookingVersion: expected,
    };
  }

  const prepared = await prepareRescheduleMove(raw, cr);
  if (!prepared.ok) return prepared;
  const target = rescheduleTargetFromPatches(prepared.fieldPatches, bookingId);

  const latest = await getBookingRecord(bookingId);
  const latestRaw = latest && latest.raw;
  const latestVersion = Math.round(Number(latestRaw && latestRaw.bookingVersion) || 0);
  if (!latestRaw || latestVersion !== expected) {
    const recovered = await recoverRescheduleAttempt(bookingId, prepared, target);
    if (recovered) return recovered;
    return {
      ok: false,
      error: 'version_conflict',
      statusCode: 409,
      actualBookingVersion: latestVersion,
      expectedBookingVersion: expected,
    };
  }
  const still = assertBookingReschedulable(latestRaw);
  if (!still.ok) {
    await recoverRescheduleAttempt(bookingId, prepared, target);
    return still;
  }

  const appliedBookingVersion = expected + 1;
  const source = Array.isArray(latestRaw.changeRequests) && latestRaw.changeRequests.length
    ? latestRaw.changeRequests
    : requests;
  const decidedAt = new Date().toISOString();
  const nextRequests = (source.length ? source : [cr]).map((row) => {
    if ((row.requestId || row.id) !== (cr.requestId || cr.id)) return row;
    return {
      ...row,
      ...cr,
      status: 'applied',
      decision: 'approve',
      adminNote,
      decidedAt,
      appliedBookingVersion,
    };
  });
  const customerChangePending = nextRequests.some((row) => {
    const status = String(row.status || '').toLowerCase();
    return status === 'pending' || status === 'pending_approval';
  });
  const { appendEventLog } = require('./ops-workflow');
  const next = patchRescheduleRecord(latestRaw, {
    ...prepared.fieldPatches,
    changeRequests: nextRequests,
    customerChangePending,
    updatedAt: decidedAt,
    eventLog: appendEventLog(latestRaw, {
      action: 'reschedule_request_approved',
      by: 'admin',
      at: decidedAt,
    }),
  });

  return finishRescheduleApproval({
    bookingId,
    expected,
    next,
    prepared,
    cr,
    adminNote,
    paymentAttempts: latestRaw.paymentAttempts,
    appliedBookingVersion,
  });
}

async function decideChangeRequestCommand({
  bookingId,
  requestId: reqId,
  decision,
  expectedBookingVersion,
  expectedQuoteVersion,
  adminNote,
  acceptRequote = false,
  idempotencyKey = '',
}) {
  const current = await getBookingRecord(bookingId);
  if (!current.exists) return { ok: false, error: 'not_found', statusCode: 404 };

  const { ok, aggregate } = normalizeAggregate(current.booking);
  if (!ok) return { ok: false, error: 'invalid_aggregate' };

  const actualVersion = Math.round(Number(aggregate.bookingVersion) || 0);
  const expected = expectedBookingVersion != null
    ? Math.round(Number(expectedBookingVersion))
    : actualVersion;

  const requests = asArray(aggregate.changeRequests);
  let cr = requests.find((r) => (r.requestId || r.id) === reqId);
  // Fallback: load from index for legacy requests not yet embedded
  if (!cr) {
    try {
      const store = await blobsStore(REQUEST_STORE);
      const indexed = await store.get(reqId, { type: 'json' });
      if (indexed && indexed.bookingId === bookingId) {
        cr = {
          requestId: indexed.id,
          id: indexed.id,
          requestVersion: indexed.requestVersion || 1,
          baseBookingVersion: indexed.requestedState?.baseBookingVersion
            ?? indexed.baseBookingVersion
            ?? actualVersion,
          quoteVersion: indexed.requestedState?.quoteVersion ?? indexed.quoteVersion ?? 0,
          type: indexed.requestType,
          requestType: indexed.requestType,
          target: indexed.requestedState?.target || {},
          delta: indexed.requestedState || {},
          status: indexed.status,
          proposedApprovedCents: indexed.requestedState?.proposedTotal != null
            ? dollarsToCents(indexed.requestedState.proposedTotal)
            : null,
        };
      }
    } catch { /* ignore */ }
  }
  if (!cr) return { ok: false, error: 'request_not_found', statusCode: 404 };

  const decisionKey = normalizeIdempotencyKey(idempotencyKey);
  if (idempotencyKey && !decisionKey) {
    return { ok: false, error: 'invalid_idempotency_key', statusCode: 400 };
  }
  const decisionFingerprint = mutationFingerprint({
    bookingId,
    requestId: reqId,
    decision,
    adminNote: String(adminNote || ''),
    acceptRequote: !!acceptRequote,
  });
  if (decisionKey && cr.decisionIdempotencyKey === decisionKey) {
    if (cr.decisionFingerprint !== decisionFingerprint) {
      return { ok: false, error: 'idempotency_conflict', statusCode: 409 };
    }
    if (decision === 'approve' && isRescheduleRequest(cr)) {
      const settled = await settleStoredReschedule(aggregate);
      if (!settled.ok) return settled;
      if (settled.completedWork) {
        await publishRescheduleDecision(
          cr,
          bookingId,
          adminNote,
          cr.appliedBookingVersion,
          aggregate.paymentAttempts
        );
      }
      return {
        ok: true,
        idempotent: true,
        booking: settled.booking,
        projection: materialProjection(settled.booking),
      };
    }
    return {
      ok: true,
      idempotent: true,
      booking: aggregate,
      projection: materialProjection(aggregate),
    };
  }

  const terminalStatus = String(cr.status || '').toLowerCase();
  if (['applied', 'approved', 'rejected', 'declined'].includes(terminalStatus)) {
    const sameDecision = (decision === 'approve' && ['applied', 'approved'].includes(terminalStatus))
      || (decision === 'reject' && ['rejected', 'declined'].includes(terminalStatus));
    if (sameDecision) {
      if (decision === 'approve' && isRescheduleRequest(cr)) {
        const settled = await settleStoredReschedule(aggregate);
        if (!settled.ok) return settled;
        if (settled.completedWork) {
          await publishRescheduleDecision(
            cr,
            bookingId,
            adminNote,
            cr.appliedBookingVersion,
            aggregate.paymentAttempts
          );
        }
        return {
          ok: true,
          idempotent: true,
          booking: settled.booking,
          projection: materialProjection(settled.booking),
        };
      }
      return { ok: true, idempotent: true, booking: aggregate, projection: materialProjection(aggregate) };
    }
    return { ok: false, error: 'request_already_decided', statusCode: 409 };
  }

  cr = {
    ...cr,
    decisionIdempotencyKey: decisionKey || undefined,
    decisionFingerprint: decisionKey ? decisionFingerprint : undefined,
  };

  if (decision === 'reject' || decision === 'clarify') {
    const status = decision === 'reject' ? 'rejected' : 'needs_clarification';
    const nextRequests = requests.length
      ? requests.map((r) => ((r.requestId || r.id) === reqId
        ? { ...r, ...cr, status, decision, adminNote, decidedAt: new Date().toISOString() }
        : r))
      : [{ ...cr, status, decision, adminNote, decidedAt: new Date().toISOString() }];
    const next = buildNextAggregate(aggregate, {
      changeRequests: nextRequests,
      customerChangePending: nextRequests.some((r) => r.status === 'pending'),
    });
    // Allow reject even if version drifted slightly when expected omitted — still CAS
    const committed = await commitBooking({
      bookingId,
      expectedBookingVersion: expected,
      nextAggregate: next,
    });
    if (!committed.ok) return committed;
    await rebuildRequestIndex({
      ...cr,
      id: cr.requestId || cr.id,
      bookingId,
      status,
      adminDecision: decision,
      adminNote,
      decidedAt: new Date().toISOString(),
    });
    return { ok: true, booking: committed.booking, projection: materialProjection(committed.booking) };
  }

  if (decision !== 'approve') return { ok: false, error: 'invalid_decision', statusCode: 400 };

  if (actualVersion !== expected) {
    return { ok: false, error: 'version_conflict', statusCode: 409, actualBookingVersion: actualVersion };
  }

  if (isRescheduleRequest(cr)) {
    return approveRescheduleOnRawRecord({
      bookingId,
      current,
      cr,
      requests,
      expected,
      adminNote,
    });
  }

  // Stage 1: addon add/remove money goes through authoritative Postgres adjustment.
  {
    const rtAddon = cr.type || cr.requestType;
    if (rtAddon === 'addon_request' || rtAddon === 'addon_remove_request') {
      const { applyAddonFinancialMutation } = require('./addon-financial-mutation');
      const addOnIdsToAdd = rtAddon === 'addon_request'
        ? (cr.delta?.addOnIdsToAdd || cr.delta?.addonIds || asArray(cr.delta?.addons).map((a) => a.id))
        : [];
      const addOnIdsToRemove = rtAddon === 'addon_remove_request'
        ? (cr.delta?.addOnIdsToRemove || cr.delta?.addonIds || asArray(cr.delta?.addons).map((a) => a.id))
        : asArray(cr.delta?.addOnIdsToRemove);
      const addonResult = await applyAddonFinancialMutation({
        bookingId,
        expectedBookingVersion: expected,
        target: cr.target || {},
        addOnIdsToAdd,
        addOnIdsToRemove,
        changeRequest: cr,
        adminNote,
        idempotencyKey: cr.idempotencyKey || '',
        actor: 'customer_request_approved',
      });
      if (!addonResult.ok) return addonResult;
      await rebuildRequestIndex({
        ...cr,
        id: cr.requestId || cr.id,
        bookingId,
        status: 'applied',
        adminDecision: 'approve',
        adminNote,
        decidedAt: new Date().toISOString(),
        appliedAutomatically: true,
        noop: !!addonResult.noop,
        reason: addonResult.reason || null,
        customerVisibleResult: addonResult.noop
          ? 'Already on booking — no price change.'
          : 'Approved — your appointment details and totals were updated.',
      });
      return {
        ok: true,
        noop: !!addonResult.noop,
        idempotent: !!addonResult.idempotent,
        reason: addonResult.reason || undefined,
        booking: addonResult.booking,
        projection: addonResult.projection,
        financialProjection: addonResult.financialProjection,
        postgresProjection: addonResult.postgresProjection,
        quoteVersion: addonResult.quoteVersion,
        outstandingCreditCents: addonResult.outstandingCreditCents || 0,
      };
    }
  }

  // Stage 1: package change money goes through authoritative Postgres adjustment
  // — parallel to the addon branch above; the addon branch is untouched.
  {
    const rtPkg = cr.type || cr.requestType;
    if (rtPkg === 'package_change_request') {
      const { applyPackageFinancialMutation } = require('./package-financial-mutation');
      const packageId = cr.delta?.packageId || cr.delta?.newPackId || cr.delta?.pkgId;
      const pkgResult = await applyPackageFinancialMutation({
        bookingId,
        expectedBookingVersion: expected,
        target: cr.target || {},
        packageId,
        changeRequest: cr,
        adminNote,
        idempotencyKey: cr.idempotencyKey || '',
        actor: 'customer_request_approved',
      });
      if (!pkgResult.ok) return pkgResult;
      await rebuildRequestIndex({
        ...cr,
        id: cr.requestId || cr.id,
        bookingId,
        status: 'applied',
        adminDecision: 'approve',
        adminNote,
        decidedAt: new Date().toISOString(),
        appliedAutomatically: true,
        noop: !!pkgResult.noop,
        reason: pkgResult.reason || null,
        customerVisibleResult: pkgResult.noop
          ? 'Already on booking — no price change.'
          : 'Approved — your appointment details and totals were updated.',
      });
      return {
        ok: true,
        noop: !!pkgResult.noop,
        idempotent: !!pkgResult.idempotent,
        reason: pkgResult.reason || undefined,
        booking: pkgResult.booking,
        projection: pkgResult.projection,
        financialProjection: pkgResult.financialProjection,
        postgresProjection: pkgResult.postgresProjection,
        quoteVersion: pkgResult.quoteVersion,
        outstandingCreditCents: pkgResult.outstandingCreditCents || 0,
      };
    }
  }

  // Vehicle add/edit/remove uses the same immutable quote/delta/credit authority.
  {
    const rtVehicle = cr.type || cr.requestType;
    const opByType = {
      vehicle_add_request: 'add',
      vehicle_replace_request: 'replace',
      vehicle_remove_request: 'remove',
    };
    const vehicleOp = opByType[rtVehicle];
    if (vehicleOp) {
      const { applyVehicleFinancialMutation } = require('./vehicle-financial-mutation');
      const vehicleResult = await applyVehicleFinancialMutation({
        bookingId,
        expectedBookingVersion: expected,
        op: vehicleOp,
        target: cr.target || {},
        vehicle: cr.delta || {},
        changeRequest: cr,
        adminNote,
        idempotencyKey: cr.idempotencyKey || '',
        actor: 'customer_request_approved',
      });
      if (!vehicleResult.ok) return vehicleResult;
      await rebuildRequestIndex({
        ...cr,
        id: cr.requestId || cr.id,
        bookingId,
        status: 'applied',
        adminDecision: 'approve',
        adminNote,
        decidedAt: new Date().toISOString(),
        appliedAutomatically: true,
        noop: !!vehicleResult.noop,
        reason: vehicleResult.reason || null,
        customerVisibleResult: vehicleResult.noop
          ? 'Already applied — no duplicate change.'
          : 'Approved — your vehicle, appointment details, and totals were updated.',
      });
      return {
        ok: true,
        noop: !!vehicleResult.noop,
        idempotent: !!vehicleResult.idempotent,
        reason: vehicleResult.reason || undefined,
        booking: vehicleResult.booking,
        projection: vehicleResult.projection,
        financialProjection: vehicleResult.financialProjection,
        postgresProjection: vehicleResult.postgresProjection,
        quoteVersion: vehicleResult.quoteVersion,
        outstandingCreditCents: vehicleResult.outstandingCreditCents || 0,
      };
    }
  }

  // True drift: booking moved past the version that embedded this pending request.
  // Legacy index rows without embeddedBookingVersion skip this check; CAS still applies.
  const moneyDelta = {
    packageId: cr.delta?.packageId || cr.delta?.newPackId,
    addOnIdsToAdd: cr.delta?.addOnIdsToAdd || cr.delta?.addonIds || asArray(cr.delta?.addons).map((a) => a.id),
    addOnIdsToRemove: cr.delta?.addOnIdsToRemove,
    packageName: cr.delta?.packageName,
    vehicleCategory: cr.delta?.vehicleCategory || cr.delta?.category,
    tierKey: cr.delta?.tierKey || cr.delta?.tier,
    tierLabel: cr.delta?.tierLabel,
    lengthFt: cr.delta?.lengthFt,
  };
  const embeddedAt = cr.embeddedBookingVersion != null
    ? Math.round(Number(cr.embeddedBookingVersion) || 0)
    : actualVersion;
  let alreadyOnBooking = false;
  if (actualVersion !== embeddedAt) {
    const probe = applyServiceDelta(aggregate.service, cr.target || {}, moneyDelta);
    if (!probe.ok) {
      return { ok: false, error: 'version_conflict', statusCode: 409, reason: 'stale_base' };
    }
    if (probe.noop) {
      // Requested delta already present (common after older submit-applied-live bug).
      alreadyOnBooking = true;
    } else if (!acceptRequote) {
      const travelCents = dollarsToCents(aggregate.travelFeeAmount || aggregate.zoneSurcharge || 0);
      const requoted = quoteService(probe.service, {
        basedOnBookingVersion: actualVersion,
        previousQuoteVersion: aggregate.quoteVersion || 0,
        travelCents,
        bookingBase: aggregate,
      });
      return {
        ok: false,
        error: 'version_conflict',
        statusCode: 409,
        requoteRequired: true,
        quote: requoted.ok ? requoted.quote : null,
        message: 'Booking changed since this request. Confirm to approve with the updated quote.',
      };
    } else {
      const travelCents = dollarsToCents(aggregate.travelFeeAmount || aggregate.zoneSurcharge || 0);
      const requoted = quoteService(probe.service, {
        basedOnBookingVersion: actualVersion,
        previousQuoteVersion: aggregate.quoteVersion || 0,
        travelCents,
        bookingBase: aggregate,
      });
      if (!requoted.ok) return { ok: false, error: requoted.error || 'invalid_pricing', statusCode: 400 };
      cr = {
        ...cr,
        baseBookingVersion: actualVersion,
        embeddedBookingVersion: actualVersion,
        quoteVersion: requoted.quote.quoteVersion,
        delta: cr.delta,
        proposedApprovedCents: requoted.quote.approvedCents,
      };
    }
  }

  const moneyTypes = new Set(['package_change_request', 'addon_request']);
  const vehicleTypes = new Set(['vehicle_replace_request', 'vehicle_add_request', 'vehicle_remove_request']);
  let service = aggregate.service;
  let quote = aggregate.quote;
  let ledger = aggregate.ledger;
  const rtDecide = cr.type || cr.requestType;

  if (moneyTypes.has(rtDecide) && !alreadyOnBooking) {
    const applied = applyServiceDelta(service, cr.target || {}, moneyDelta);
    if (!applied.ok) return { ok: false, error: applied.error, statusCode: 400 };
    if (applied.noop) {
      // Idempotent approve — mark applied below without requoting.
      alreadyOnBooking = true;
    } else {
      service = applied.service;
      const travelCents = dollarsToCents(aggregate.travelFeeAmount || aggregate.zoneSurcharge || 0);
      const quoted = quoteService(service, {
        basedOnBookingVersion: actualVersion,
        previousQuoteVersion: aggregate.quoteVersion || aggregate.quote?.quoteVersion || 0,
        travelCents,
        bookingBase: aggregate,
      });
      if (!quoted.ok) return { ok: false, error: quoted.error, statusCode: 400 };
      quote = quoted.quote;
      service = quoted.service;

      if (expectedQuoteVersion != null
        && Math.round(Number(expectedQuoteVersion)) !== Math.round(Number(cr.quoteVersion) || 0)
        && Math.round(Number(expectedQuoteVersion)) !== quote.quoteVersion) {
        return { ok: false, error: 'quote_version_conflict', statusCode: 409 };
      }

      // Never trust proposedTotal from client/index — use canonical quote
      ledger = {
        ...ledger,
        approvedCents: quote.approvedCents,
      };
    }
  } else if (rtDecide === 'vehicle_remove_request') {
    const vehicles = ensureVehicleIds(service.vehicles || []);
    let vehicleId = String(cr.target?.vehicleId || '').trim();
    if (!vehicleId && vehicles.length === 1) vehicleId = vehicles[0].vehicleId;
    if (!vehicleId) return { ok: false, error: 'vehicle_target_required', statusCode: 400 };
    const idx = vehicles.findIndex((v) => String(v.vehicleId) === vehicleId);
    if (idx < 0) return { ok: false, error: 'vehicle_not_found', statusCode: 400 };
    if (vehicles.length <= 1) {
      return {
        ok: false,
        error: 'last_vehicle_denied',
        statusCode: 409,
        message: 'To remove the final vehicle, cancel the appointment or contact us.',
      };
    }
    const remaining = vehicles.filter((_, i) => i !== idx);
    service = { ...service, vehicles: remaining };
    const travelCents = dollarsToCents(aggregate.travelFeeAmount || aggregate.zoneSurcharge || 0);
    const quoted = quoteService(service, {
      basedOnBookingVersion: actualVersion,
      previousQuoteVersion: aggregate.quoteVersion || aggregate.quote?.quoteVersion || 0,
      travelCents,
      bookingBase: aggregate,
    });
    if (!quoted.ok) {
      return {
        ok: false,
        error: quoted.error || 'invalid_pricing',
        statusCode: 400,
        message: 'Could not reprice booking after vehicle removal.',
      };
    }
    quote = quoted.quote;
    service = quoted.service;
    ledger = {
      ...ledger,
      approvedCents: quote.approvedCents,
    };
  } else if (vehicleTypes.has(rtDecide)) {
    const { normalizeLengthCategory } = require('./length-pricing');
    const { coerceVehicleForCategory } = require('./booking-price-catalog');
    const d = cr.delta || {};
    const category = normalizeLengthCategory(d.category || d.vehicleCategory || 'cars');
    const label = d.vehicleLabel || d.label
      || [d.year, d.make, d.model].filter(Boolean).join(' ').trim();
    const packageName = d.packageName || d.pkgName || '';
    if (rtDecide === 'vehicle_replace_request') {
      const vehicles = ensureVehicleIds(service.vehicles || []);
      let vehicleId = cr.target?.vehicleId;
      if (!vehicleId && vehicles.length === 1) vehicleId = vehicles[0].vehicleId;
      const idx = vehicles.findIndex((v) => v.vehicleId === vehicleId);
      if (idx < 0) return { ok: false, error: 'vehicle_not_found', statusCode: 400 };
      const coerced = coerceVehicleForCategory(vehicles[idx], category, {
        packageId: d.packageId || d.newPackId || d.pkgId,
        packageName,
        tierKey: d.tierKey || d.tier,
        tierLabel: d.tierLabel,
        lengthFt: d.lengthFt,
        vehicleLabel: label,
      });
      const nextVehicles = vehicles.slice();
      nextVehicles[idx] = {
        ...coerced,
        year: d.year != null ? String(d.year) : coerced.year,
        make: d.make != null ? String(d.make) : coerced.make,
        model: d.model != null ? String(d.model) : coerced.model,
        vehicleLabel: label || coerced.vehicleLabel,
        label: label || coerced.label,
      };
      service = { ...service, vehicles: nextVehicles };
    } else {
      // vehicle_add_request — append a new priced vehicle
      const vehicles = ensureVehicleIds(service.vehicles || []);
      const primary = vehicles[0] || {};
      const coerced = coerceVehicleForCategory({
        category,
        year: d.year || '',
        make: d.make || '',
        model: d.model || '',
        vehicleLabel: label,
        packageId: d.packageId || d.newPackId || primary.packageId || primary.pkgId || '',
        packageName: packageName || primary.pkgName || primary.packageName || '',
        tierKey: d.tierKey || d.tier || primary.tierKey || '',
        lengthFt: d.lengthFt,
        addOnIds: [],
        addons: [],
      }, category, {
        packageId: d.packageId || d.newPackId || primary.packageId || primary.pkgId,
        packageName: packageName || primary.pkgName || primary.packageName,
        tierKey: d.tierKey || d.tier || primary.tierKey,
        lengthFt: d.lengthFt,
        vehicleLabel: label,
      });
      vehicles.push({
        ...coerced,
        vehicleId: newVehicleId(),
      });
      service = { ...service, vehicles };
    }
    const travelCents = dollarsToCents(aggregate.travelFeeAmount || aggregate.zoneSurcharge || 0);
    const quoted = quoteService(service, {
      basedOnBookingVersion: actualVersion,
      previousQuoteVersion: aggregate.quoteVersion || aggregate.quote?.quoteVersion || 0,
      travelCents,
      bookingBase: {
        ...aggregate,
        vehicleCategory: category,
        // Avoid stale RV length/tier on bookingBase during car requote
        lengthFt: category === 'cars' ? 0 : (d.lengthFt || aggregate.lengthFt || 0),
      },
    });
    if (!quoted.ok) {
      return {
        ok: false,
        error: quoted.error || 'invalid_pricing',
        statusCode: 400,
        message: 'Could not price this vehicle change. Pick a car package and size (SUV/truck), then try again.',
      };
    }
    quote = quoted.quote;
    service = quoted.service;
    ledger = {
      ...ledger,
      approvedCents: quote.approvedCents,
    };
  }

  const appliedBookingVersion = actualVersion + 1;
  const nextRequests = (requests.length ? requests : [cr]).map((r) => {
    if ((r.requestId || r.id) !== (cr.requestId || cr.id)) return r;
    return {
      ...r,
      ...cr,
      status: 'applied',
      decision: 'approve',
      adminNote,
      decidedAt: new Date().toISOString(),
      appliedBookingVersion,
    };
  });

  let paymentAttempts = supersedeOpenAttempts(aggregate.paymentAttempts, {
    quoteVersion: quote?.quoteVersion || aggregate.quoteVersion,
  });

  const fieldPatches = {};
  const rt = rtDecide;
  if (rt === 'address_update') {
    const newAddr = String(cr.delta?.serviceAddress || cr.delta?.address || aggregate.address || '').trim();
    fieldPatches.address = newAddr;
    fieldPatches.requestedAddress = '';
    fieldPatches.addressChangedByClient = false;
    // Keep nested service in sync — normalizeAggregate must not revive the old address.
    service = {
      ...(service && typeof service === 'object' ? service : {}),
      serviceAddress: newAddr,
      vehicles: ensureVehicleIds(
        (service && Array.isArray(service.vehicles) ? service.vehicles : aggregate.service?.vehicles) || []
      ),
    };
  }
  if (rt === 'cancellation' || rt === 'cancellation_request') {
    const canceledAt = aggregate.canceledAt || new Date().toISOString();
    fieldPatches.status = 'Cancelled';
    fieldPatches.jobStatus = 'cancelled';
    fieldPatches.appointmentStatus = 'canceled';
    fieldPatches.cancellationRequestStatus = 'approved';
    fieldPatches.canceledAt = canceledAt;
    fieldPatches.cancellationActor = aggregate.cancellationActor || 'customer';
    fieldPatches.cancellationEventId = aggregate.cancellationEventId
      || `cancelled:${aggregate.id || aggregate.bookingId}:${canceledAt}`;
  }
  if (vehicleTypes.has(rt)) {
    fieldPatches.vehicleChangeRequested = false;
    fieldPatches.requestedVehicleLabel = '';
    fieldPatches.requestedVehicleCategory = '';
    fieldPatches.requestedVehicleYear = '';
    fieldPatches.requestedVehicleMake = '';
    fieldPatches.requestedVehicleModel = '';
    fieldPatches.requestedVehicleLengthFt = 0;
    fieldPatches.requestedVehicleAction = '';
  }

  const next = buildNextAggregate(aggregate, {
    service,
    quote,
    quoteVersion: quote?.quoteVersion,
    ledger,
    changeRequests: nextRequests,
    paymentAttempts,
    customerChangePending: false,
    packageChangeRequested: false,
    addonsRequested: false,
    // Clear local pay link projections; provider expire is caller's job
    payLink: '',
    stripeCheckoutSessionId: '',
    payLinkAmount: null,
    ...fieldPatches,
  });

  const committed = await commitBooking({
    bookingId,
    expectedBookingVersion: expected,
    nextAggregate: next,
  });
  if (!committed.ok) return committed;

  await rebuildRequestIndex({
    ...cr,
    id: cr.requestId || cr.id,
    bookingId,
    status: 'applied',
    adminDecision: 'approve',
    adminNote,
    decidedAt: new Date().toISOString(),
    appliedBookingVersion,
    appliedAutomatically: true,
    customerVisibleResult: 'Approved — your appointment details and totals were updated.',
  });

  const expiredAttemptIds = asArray(paymentAttempts)
    .filter((a) => a.status === 'superseded')
    .map((a) => a.providerObjectId)
    .filter(Boolean);
  // Provider-side expire — local supersede alone is insufficient
  const expireResult = await expireSupersededAttempts(paymentAttempts, process.env);

  return {
    ok: true,
    booking: committed.booking,
    projection: materialProjection(committed.booking),
    expiredAttemptIds,
    providerExpire: expireResult,
  };
}

/**
 * Apply approved money via canonical quote (Admin adjustment path).
 */
async function setApprovedQuoteCommand({
  bookingId,
  expectedBookingVersion,
  service,
  travelCents = 0,
  adjustmentCents = 0,
  offerCents = 0,
}) {
  const current = await getBookingRecord(bookingId);
  if (!current.exists) return { ok: false, error: 'not_found' };
  const { ok, aggregate } = normalizeAggregate(current.booking);
  if (!ok) return { ok: false, error: 'invalid_aggregate' };

  const expected = Math.round(Number(expectedBookingVersion ?? aggregate.bookingVersion) || 0);
  const svc = service || aggregate.service;
  const quoted = quoteService(svc, {
    basedOnBookingVersion: expected,
    previousQuoteVersion: aggregate.quoteVersion || 0,
    travelCents,
    adjustmentCents,
    offerCents,
    bookingBase: aggregate,
  });
  if (!quoted.ok) return quoted;

  const ledger = {
    ...aggregate.ledger,
    approvedCents: quoted.quote.approvedCents,
  };
  const paymentAttempts = supersedeOpenAttempts(aggregate.paymentAttempts, {
    quoteVersion: quoted.quote.quoteVersion,
  });

  const next = buildNextAggregate(aggregate, {
    service: quoted.service,
    quote: quoted.quote,
    quoteVersion: quoted.quote.quoteVersion,
    ledger,
    paymentAttempts,
    payLink: '',
    stripeCheckoutSessionId: '',
    payLinkAmount: null,
  });

  const committed = await commitBooking({
    bookingId,
    expectedBookingVersion: expected,
    nextAggregate: next,
  });
  if (!committed.ok) return committed;

  const expireResult = await expireSupersededAttempts(paymentAttempts, process.env);
  return {
    ...committed,
    expiredAttemptIds: asArray(paymentAttempts)
      .filter((a) => a.status === 'superseded')
      .map((a) => a.providerObjectId)
      .filter(Boolean),
    providerExpire: expireResult,
  };
}

module.exports = {
  submitChangeRequestCommand,
  decideChangeRequestCommand,
  setApprovedQuoteCommand,
  applyAuthoritativeReschedule,
  assertBookingReschedulable,
  RESCHEDULABLE_JOB_STATUSES,
  RESCHEDULE_MUTABLE_FIELDS,
  canonicalRescheduleEventId,
  rebuildRequestIndex,
  materialProjection,
  remainingCents,
};

// Re-export Stage 1 addon financial API for callers/tests.
module.exports.applyAddonFinancialMutation = (...args) => {
  const { applyAddonFinancialMutation } = require('./addon-financial-mutation');
  return applyAddonFinancialMutation(...args);
};
module.exports.canApplyAdditiveAddonAdjustment = (...args) => {
  const { canApplyAdditiveAddonAdjustment } = require('./addon-financial-mutation');
  return canApplyAdditiveAddonAdjustment(...args);
};
