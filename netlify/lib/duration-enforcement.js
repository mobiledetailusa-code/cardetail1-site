'use strict';

/**
 * Operational Duration Enforcement V1 — single team.
 *
 * Connects the owner-APPROVED Service Duration Manager configuration and the
 * capacity engine's interval model to every operation that consumes
 * capacity: public availability, checkout draft + finalization, admin
 * creation, manual confirmation / Confirm & Assign, rescheduling, service
 * changes and cancellation.
 *
 * Gate (deployment environment only, see booking-runtime-gates):
 *   CD1_DURATION_ENFORCEMENT = off (default) | shadow | enforce
 *     off      existing production behavior, byte-for-byte.
 *     shadow   computes the approved interval next to the live decision and
 *              logs a PII-free comparison. Never changes a decision, a
 *              booking record or the occupancy index.
 *     enforce  the booking's occupancy is its approved occupied interval.
 *              Effective only with atomic request capacity AND confirmed
 *              capacity enforcement (the bounded Postgres day lock), and only
 *              while the approved configuration is valid. Otherwise it
 *              resolves to `shadow` (gate blockers) or to the existing
 *              behavior for that request (configuration blockers).
 *
 * How occupancy is represented — the existing occupancy index, unchanged:
 *   The approved interval [start, start + service + prep/cleanup + travel)
 *   is turned into the 2-hour grid cells it touches (capacity-engine
 *   planOccupiedInterval). Those cells are stored on the booking as an
 *   explicit `appointmentSchedule.days` entry (`durationEnforced: true`).
 *   Every existing reader and writer of the slot index (syncSlotIndex,
 *   spanWritesFor, reserveBookedSpan, bookedSpanReady, buildOccupancyMap,
 *   cancellation) already honors explicit schedule days. So:
 *     - no second storage system is introduced for occupancy;
 *     - turning the gate off keeps every reservation made during
 *       enforcement exactly as reserved (also after a code rollback: the
 *       explicit days predate this module);
 *     - a legacy booking keeps its current cells: enforced cells are always
 *       the UNION of the approved cells and the legacy cells.
 *
 * Duration snapshot (`booking.durationSnapshot`, schemaVersion 1) records the
 * minutes, buffers, approval version, configuration fingerprint, the service
 * inputs fingerprint and the cells. Later configuration changes never shorten
 * it: an unchanged service keeps the longer of its snapshot and the current
 * approved duration. A service change re-resolves and records the replaced
 * snapshot in `history` (never silently).
 *
 * Buffers are counted once per booking (never per vehicle) and never added
 * on top of a stored duration that already contains them.
 *
 * Unknown or unapproved car durations and unsupported categories occupy from
 * their start to the end of the day (never a false opening). Ceramic and RV
 * keep their existing duration policy and cells, and are marked for manual
 * review. No duration is invented and drafts are never read.
 *
 * Smart Auto-Confirmation V1 additions:
 *   - Add-on whose minutes are not approved (duration unknown) on an otherwise
 *     approved car: a PENDING request holds the known minimum (approved
 *     package + approved add-ons + buffers) instead of the whole day, and is
 *     reviewed manually (addon_duration_unknown). Its confirmation, an admin
 *     creation, and any confirmed booking stay conservative: until the end of
 *     the day, unless the owner set a duration (adjustment below). The unknown
 *     add-on is never counted as zero: the booking is never auto-confirmed.
 *   - Owner duration adjustment (booking.durationAdjustment): replaces the
 *     service minutes for that booking's unchanged service. Applied only
 *     through booking-duration-adjustment.js, which revalidates capacity under
 *     the day lock first. Source owner_adjusted; never auto-confirmed.
 *   - The manual-confirmation flag of an add-on (manualReview) changes
 *     eligibility only, never the duration.
 */

const crypto = require('crypto');
const Gates = require('./booking-runtime-gates');
const Schedule = require('./booking-schedule');
const availability = require('./operational-availability');
const { SLOT_MINUTES } = require('./arrival-windows');

const MODES = Object.freeze({ OFF: 'off', SHADOW: 'shadow', ENFORCE: 'enforce' });
const SNAPSHOT_SCHEMA_VERSION = 1;
const MAX_HISTORY = 10;
const CONTEXT_TTL_MS = 10 * 1000;
const SHADOW_BUDGET_MS = 1500;

const SOURCE = Object.freeze({
  OWNER_APPROVED: 'owner_approved',
  OWNER_APPROVED_MINIMUM: 'owner_approved_minimum',
  OWNER_ADJUSTED: 'owner_adjusted',
  EXISTING_CERAMIC: 'existing_ceramic_policy',
  EXISTING_RV: 'existing_rv_estimate',
  UNKNOWN_UNTIL_DAY_END: 'unknown_until_day_end',
});

const MANUAL = Object.freeze({
  CERAMIC: 'ceramic_coating',
  RV: 'rv',
  UNSUPPORTED: 'unsupported_category',
  NOT_APPROVED: 'duration_not_approved',
  COMMERCIAL: 'commercial_vehicle',
  ADDON_UNKNOWN: 'addon_duration_unknown',
  ADDON_REVIEW: 'addon_manual_review',
  ADJUSTED: 'owner_adjusted',
});

const ADJUSTMENT_SCHEMA_VERSION = 1;

/* ------------------------------------------------------------------ gate */

/** Effective mode for this deployment: 'off' | 'shadow' | 'enforce'. */
function durationMode(env = process.env) {
  return Gates.resolveRuntimeGates(env).durationEnforcement.effective;
}

/* --------------------------------------------------------------- helpers */

const nonNull = (v) => v !== null && v !== undefined;

function slotMinutes(time) {
  const t = Schedule.normalizePreferredTime(time);
  return t && Object.prototype.hasOwnProperty.call(SLOT_MINUTES, t) ? SLOT_MINUTES[t] : null;
}

function timeToMinutes(v) {
  const m = String(v || '').match(/^([01]\d|2[0-3]):([0-5]\d)$/);
  return m ? Number(m[1]) * 60 + Number(m[2]) : null;
}

function sortCells(cells) {
  return [...new Set(cells)].sort((a, b) => (slotMinutes(a) ?? 9999) - (slotMinutes(b) ?? 9999));
}

/** Vehicles as the engine reads them (service.vehicles, then vehicles). */
function bookingVehicles(booking) {
  const nested = booking && booking.service && Array.isArray(booking.service.vehicles) ? booking.service.vehicles : null;
  if (nested && nested.length) return nested;
  return Array.isArray(booking && booking.vehicles) ? booking.vehicles : [];
}

function vehicleCategory(v) {
  return String((v && (v.cat || v.category)) || '').trim().toLowerCase() || 'cars';
}

/**
 * Fingerprint of everything that decides a duration: category, package,
 * class and add-ons with quantity, per vehicle, in order. Prices, labels and
 * notes do not change it.
 */
function inputsFingerprint(booking) {
  const rows = bookingVehicles(booking).map((v) => ({
    c: vehicleCategory(v),
    p: String((v && (v.pkgId || v.packageId)) || ''),
    k: String((v && (v.tierKey || v.tier || v.classId)) || ''),
    l: String((v && (v.lengthFt || '')) || ''),
    a: (Array.isArray(v && v.addons) ? v.addons : [])
      .map((a) => (typeof a === 'string' ? { id: a } : a))
      .filter((a) => a && a.id)
      .map((a) => `${a.id}:${Math.max(1, Math.floor(Number(a.qty)) || 1)}`)
      .sort(),
  }));
  return crypto.createHash('sha256').update(JSON.stringify(rows)).digest('hex').slice(0, 20);
}

/**
 * Single team: every date's per-window capacity is 1 for capacity decisions
 * under enforcement. A date exception with a higher capacity never lets two
 * operational intervals overlap (conservative). Windows and closures are
 * unchanged.
 */
function capacityConfig(config) {
  if (!config || typeof config !== 'object' || !config.dateOverrides || typeof config.dateOverrides !== 'object') return config;
  const dateOverrides = {};
  for (const [iso, ov] of Object.entries(config.dateOverrides)) {
    dateOverrides[iso] = ov && typeof ov === 'object' ? { ...ov, capacity: 1 } : ov;
  }
  return { ...config, dateOverrides };
}

/* ---------------------------------------------------------- configuration */

let _docLoader = null;
let _cache = null;
function setDurationDocumentLoader(fn) { _docLoader = typeof fn === 'function' ? fn : null; _cache = null; }
function resetDurationContextCache() { _cache = null; }

/**
 * Minimum owner-approved configuration for enforcement. Package / add-on
 * cells may stay missing (those bookings are protected until the end of the
 * day); the capacity contract may not.
 */
function assessConfiguration(doc) {
  const approved = doc && doc.approved ? doc.approved : null;
  const blockers = [];
  if (!approved) {
    blockers.push('no_approved_service_durations');
    return { ready: false, blockers, approved: null, capacity: null };
  }
  const c = approved.capacity || {};
  if (!nonNull(approved.approvalVersion)) blockers.push('approval_version_missing');
  if (timeToMinutes(c.workdayStart) === null || timeToMinutes(c.workdayEnd) === null) blockers.push('working_hours_not_approved');
  else if (timeToMinutes(c.workdayEnd) <= timeToMinutes(c.workdayStart)) blockers.push('working_hours_invalid');
  if (!nonNull(c.prepCleanupMinutes)) blockers.push('prep_cleanup_buffer_not_approved');
  if (!nonNull(c.travelBufferMinutes)) blockers.push('travel_buffer_not_approved');
  if (!nonNull(c.simultaneousTeams)) blockers.push('teams_not_approved');
  if (!nonNull(c.multiVehicle)) blockers.push('multi_vehicle_policy_not_approved');
  // parallelAddons left undecided is not a blocker: every add-on is then
  // counted in full (never zero), which is the conservative duration.
  // Daily limits are not enforced by V1. A configured limit that would be
  // silently ignored blocks enforcement instead.
  if (nonNull(c.maxDailyJobs)) blockers.push('max_daily_jobs_not_supported_in_v1');
  if (nonNull(c.maxDailyServiceMinutes)) blockers.push('max_daily_service_minutes_not_supported_in_v1');
  const packages = approved.packages || {};
  const anyCell = Object.values(packages).some((row) => row && Object.values(row).some((v) => Number.isInteger(v) && v > 0));
  if (!anyCell) blockers.push('no_approved_package_duration');
  return { ready: blockers.length === 0, blockers, approved, capacity: c };
}

/**
 * The approved configuration for this request. A read failure is
 * `{ ok: false }` (callers fail closed when enforcing). A readable but
 * unapproved / incomplete configuration is `{ ok: true, ready: false }`.
 */
async function loadDurationContext({ force = false } = {}) {
  const now = Date.now();
  if (!force && _cache && now - _cache.at < CONTEXT_TTL_MS) return _cache.value;
  let value;
  try {
    const loaded = _docLoader ? await _docLoader() : await require('./service-durations').loadServiceDurations();
    if (!loaded || !loaded.ok) {
      value = { ok: false, error: 'configuration_read_failed' };
    } else {
      const assessed = assessConfiguration(loaded.doc);
      value = { ok: true, doc: loaded.doc, ...assessed };
    }
  } catch (err) {
    value = { ok: false, error: 'configuration_read_failed' };
  }
  if (value.ok) _cache = { at: now, value };
  return value;
}

/* ------------------------------------------------------------- planning */

function engine() {
  return require('./capacity-engine');
}

function classify(resolution) {
  const rows = Array.isArray(resolution && resolution.vehicles) ? resolution.vehicles : [];
  if (rows.some((r) => r.source === SOURCE.EXISTING_CERAMIC)) return { kind: 'manual_existing', manual: MANUAL.CERAMIC };
  if (rows.some((r) => r.source === SOURCE.EXISTING_RV)) return { kind: 'manual_existing', manual: MANUAL.RV };
  if (resolution && resolution.status === 'complete' && resolution.autoConfirmEligible === true) return { kind: 'approved', manual: null };
  if (resolution && resolution.partial === true && Number.isFinite(resolution.knownServiceMinutes)) return { kind: 'partial', manual: MANUAL.ADDON_UNKNOWN };
  const commercial = rows.some((r) => ['commercial', 'fleet'].includes(String(r.category || '')) || String(r.classId || '').startsWith('cv_'));
  const unsupported = rows.some((r) => r.source === 'unsupported');
  return {
    kind: 'until_day_end',
    manual: commercial ? MANUAL.COMMERCIAL : (unsupported ? MANUAL.UNSUPPORTED : MANUAL.NOT_APPROVED),
  };
}

function snapshotDurations(snap) {
  if (!snap || (snap.source !== SOURCE.OWNER_APPROVED && snap.source !== SOURCE.OWNER_ADJUSTED)) return null;
  const s = Number(snap.serviceMinutes);
  const p = Number(snap.prepCleanupMinutes);
  const t = Number(snap.travelBufferMinutes);
  if (![s, p, t].every((n) => Number.isFinite(n) && n >= 0) || s <= 0) return null;
  return { serviceMinutes: s, prepCleanupMinutes: p, travelBufferMinutes: t, approvalVersion: snap.approvalVersion ?? null, configFingerprint: snap.configFingerprint || null, vehicles: snap.vehicles || [], source: snap.source };
}

/**
 * The owner's duration adjustment for this booking, when it still applies:
 * same schema, whole minutes in range, and recorded for the CURRENT service
 * inputs (a later package / vehicle / add-on change voids it).
 */
function validAdjustment(booking, fingerprint) {
  const adj = booking && booking.durationAdjustment;
  if (!adj || typeof adj !== 'object' || adj.schemaVersion !== ADJUSTMENT_SCHEMA_VERSION) return null;
  const m = adj.serviceMinutes;
  if (!Number.isInteger(m) || m < 15 || m > 1440) return null;
  if (adj.inputsFingerprint !== fingerprint) return null;
  return adj;
}

/** A booking that is (or is becoming) a confirmed appointment. */
function confirmedLike(booking) {
  try {
    return engine().commitmentOfBooking(booking) === 'confirmed';
  } catch {
    return false;
  }
}

/** Reasons that plan a confirmed occupancy: an unknown add-on stays conservative there. */
const CONSERVATIVE_REASONS = new Set(['confirm', 'admin_create']);

function legacyCellsOf(legacy, date) {
  if (!legacy || !legacy.ok) return [];
  const span = legacy.span || {};
  if (Array.isArray(span.days) && span.days.length) {
    const day = span.days.find((d) => d && d.date === date);
    return day ? (day.slots || []).slice() : [];
  }
  return (span.slots || []).slice();
}

function failure(error, statusCode, userMessage = null) {
  return { ok: false, error, statusCode, ...(userMessage ? { userMessage } : {}) };
}

const OUTSIDE_HOURS_MESSAGE = 'This service does not fit in the working day from that arrival time. Please choose an earlier time or another day.';
const NOT_SCHEDULABLE_MESSAGE = 'That time cannot hold this service. Please choose another time.';

/**
 * The enforced occupancy for `booking` starting at (date, startTime). Pure.
 *
 * @param {object} args
 * @param {object} args.booking            vehicles + current fields (durationSnapshot for reuse)
 * @param {string} args.date               ISO date
 * @param {string} args.startTime          internal operational slot
 * @param {object} args.config             operational availability config
 * @param {object|null} args.ctx           loadDurationContext() result (ready) or null
 * @param {string} args.reason             checkout | admin_create | confirm | reschedule | service_change | availability
 * @param {boolean} [args.reuseSnapshot]   keep the booking's snapshot when its inputs are unchanged (default true)
 * @param {string} [args.nowIso]
 * @param {object|null} [args.flex]        Flexible Arrival Start context ({ holders, counts, selfId }),
 *                                         only when that gate is effective for this date. null: the
 *                                         operational start is the slot (or a stored planned start is kept).
 * @returns {{ ok: true, enforced: boolean, minutes, companionInterior, span, appointmentSchedule, durationSnapshot, legacyCells, cells } | { ok: false, error, statusCode }}
 */
function planEnforcedOccupancy({ booking, date, startTime, config, ctx, reason, reuseSnapshot = true, nowIso = new Date().toISOString(), flex = null }) {
  const parts = availability.isoDateParts(date);
  const time = Schedule.normalizePreferredTime(startTime);
  if (!parts || !time) return failure('booking_time_unavailable', 409, NOT_SCHEDULABLE_MESSAGE);
  const legacy = Schedule.planCheckoutOccupancy(booking, parts.iso, time, config);
  if (!legacy.ok) {
    return { ok: false, error: legacy.error || 'booking_time_unavailable', statusCode: 409, userMessage: legacy.message || null, nextValidStart: legacy.nextValidStart || null };
  }
  const legacyCells = legacyCellsOf(legacy, parts.iso);
  // Cells come from the full slot inventory, not only the windows offered on
  // this date: a window the owner opens later inside the interval is already
  // held (no false opening after a calendar change). Holding a start nobody
  // can book costs nothing.
  const inventory = availability.KNOWN_OPERATIONAL_SLOTS;
  const start = slotMinutes(time);
  const fingerprint = canonicalInputsFingerprint(booking);
  const prior = booking && booking.durationSnapshot && booking.durationSnapshot.schemaVersion === SNAPSHOT_SCHEMA_VERSION
    ? booking.durationSnapshot : null;
  const priorSameInputs = !!(prior && reuseSnapshot && prior.inputsFingerprint === fingerprint);
  const CE = engine();
  const resolution = ctx && ctx.doc
    ? CE.resolveOperationalDuration(ctx.doc, { vehicles: bookingVehicles(booking), date: parts.iso })
    : { status: 'incomplete', vehicles: [], missing: [{ path: 'approved', reason: 'no_configuration' }], autoConfirmEligible: false };
  let klass = classify(resolution);
  const adjustment = klass.kind === 'manual_existing' ? null : validAdjustment(booking, fingerprint);
  const conservative = CONSERVATIVE_REASONS.has(String(reason || '')) || confirmedLike(booking);
  const capacity = ctx && ctx.capacity ? ctx.capacity : null;
  const workday = capacity
    ? { startMinutes: timeToMinutes(capacity.workdayStart), endMinutes: timeToMinutes(capacity.workdayEnd) }
    : (prior && prior.workday) || { startMinutes: null, endMinutes: null };

  // Durations: current approval, or the unchanged service's snapshot, whichever is longer.
  let chosen = null;
  const buffers = (resolution && resolution.buffers && nonNull(resolution.buffers.prepCleanupMinutes) && nonNull(resolution.buffers.travelBufferMinutes))
    ? resolution.buffers
    : (prior && nonNull(prior.prepCleanupMinutes) && nonNull(prior.travelBufferMinutes)
      ? { prepCleanupMinutes: prior.prepCleanupMinutes, travelBufferMinutes: prior.travelBufferMinutes } : null);
  const fromResolution = (serviceMinutes) => ({
    serviceMinutes,
    prepCleanupMinutes: buffers.prepCleanupMinutes,
    travelBufferMinutes: buffers.travelBufferMinutes,
    approvalVersion: resolution.approvalVersion ?? (prior ? prior.approvalVersion ?? null : null),
    configFingerprint: resolution.configFingerprint || (prior ? prior.configFingerprint || null : null),
    vehicles: resolution.vehicles || [],
  });
  let adjustmentUsed = false;
  if (adjustment && buffers) {
    // The owner set this booking's service minutes (revalidated when set).
    chosen = fromResolution(adjustment.serviceMinutes);
    klass = { kind: 'adjusted', manual: MANUAL.ADJUSTED };
    adjustmentUsed = true;
  } else if (klass.kind === 'approved') {
    chosen = fromResolution(resolution.serviceMinutes);
  } else if (klass.kind === 'partial') {
    if (conservative || !buffers) {
      // A confirmed job whose add-on time is unknown: never a false opening.
      klass = { kind: 'until_day_end', manual: MANUAL.ADDON_UNKNOWN };
    } else {
      chosen = fromResolution(resolution.knownServiceMinutes);
    }
  }
  // The stored snapshot is a floor for every operation except an explicit,
  // revalidated service change (which records the replaced snapshot) and an
  // owner duration adjustment (revalidated under the lock before it is
  // stored): a confirmation or a move never shortens a reservation, even when
  // the service inputs changed while enforcement was off.
  const kept = prior && reuseSnapshot && reason !== 'duration_adjustment' && (priorSameInputs || reason !== 'service_change') ? snapshotDurations(prior) : null;
  let keptSnapshot = false;
  if (kept && klass.kind !== 'manual_existing') {
    const occ = (d) => d.serviceMinutes + d.prepCleanupMinutes + d.travelBufferMinutes;
    if (!chosen || occ(kept) > occ(chosen)) {
      chosen = kept;
      keptSnapshot = true;
      klass = kept.source === SOURCE.OWNER_ADJUSTED ? { kind: 'adjusted', manual: MANUAL.ADJUSTED } : { kind: 'approved', manual: null };
    }
  }

  let source;
  let cells;
  let interval = { date: parts.iso, startTime: time, startMinutes: start, completionMinutes: null, occupiedEndMinutes: null };
  let appointmentSchedule;
  let enforced = true;
  if (klass.kind === 'manual_existing') {
    // Ceramic / RV: the existing duration policy and cells, unchanged. Manual review.
    source = klass.manual === MANUAL.CERAMIC ? SOURCE.EXISTING_CERAMIC : SOURCE.EXISTING_RV;
    cells = legacyCells.slice();
    appointmentSchedule = legacy.appointmentSchedule;
    enforced = false;
  } else if (klass.kind === 'approved' || klass.kind === 'adjusted' || klass.kind === 'partial') {
    source = klass.kind === 'adjusted' ? SOURCE.OWNER_ADJUSTED
      : (klass.kind === 'partial' ? SOURCE.OWNER_APPROVED_MINIMUM : SOURCE.OWNER_APPROVED);
    if (workday.startMinutes === null || workday.endMinutes === null) return failure('duration_configuration_incomplete', 503);
    // Flexible Arrival Start: the planned operational start may trail the
    // slot (`start`, the label). Cells always run from the label to the end
    // of the exact interval (conservative for every cell-counting reader).
    const planned = plannedStartFor({ booking, prior, date: parts.iso, time, label: start, chosen, workday, legacy, legacyCells, inventory, reason, flex });
    const completion = planned.startMinutes + chosen.serviceMinutes + chosen.prepCleanupMinutes;
    const end = completion + chosen.travelBufferMinutes;
    if (start < workday.startMinutes || completion > workday.endMinutes) {
      return failure('outside_working_hours', 409, OUTSIDE_HOURS_MESSAGE);
    }
    interval = { ...interval, startMinutes: planned.startMinutes, completionMinutes: completion, occupiedEndMinutes: end, ...(planned.marker ? { flex: planned.marker } : {}) };
    const approvedCells = inventory.filter((c) => { const m = slotMinutes(c); return m !== null && m >= start && m < end; });
    cells = sortCells([...approvedCells, ...legacyCells]);
    const laneMk = laneMarkerFor({ booking, prior, date: parts.iso, time, span: { start: planned.startMinutes, end }, cells, legacy, reason, flex });
    if (laneMk) interval = { ...interval, lane: laneMk };
  } else {
    // Unknown / unapproved / unsupported: never a false opening.
    source = SOURCE.UNKNOWN_UNTIL_DAY_END;
    const dayCells = inventory.filter((c) => { const m = slotMinutes(c); return m !== null && m >= start; });
    cells = sortCells([...dayCells, ...legacyCells]);
    const dayEnd = workday.endMinutes !== null ? Math.max(workday.endMinutes, start) : null;
    // A flexible request keeps its planned start when it becomes conservative
    // (it never starts at the slot inside the previous job's tail).
    const plannedU = dayEnd !== null
      ? plannedStartFor({ booking, prior, date: parts.iso, time, label: start, chosen: null, fixedEndMinutes: dayEnd, workday, legacy, legacyCells, inventory, reason, flex })
      : { startMinutes: start, marker: null };
    interval = { ...interval, startMinutes: plannedU.startMinutes, occupiedEndMinutes: dayEnd, ...(plannedU.marker ? { flex: plannedU.marker } : {}) };
    const laneMk = dayEnd !== null ? laneMarkerFor({ booking, prior, date: parts.iso, time, span: { start: plannedU.startMinutes, end: dayEnd }, cells, legacy, reason, flex }) : null;
    if (laneMk) interval = { ...interval, lane: laneMk };
  }
  if (enforced) {
    if (!cells.length || !cells.includes(time)) return failure('booking_time_unavailable', 409, NOT_SCHEDULABLE_MESSAGE);
    appointmentSchedule = (legacy.appointmentSchedule && legacy.appointmentSchedule.multiDay)
      ? legacy.appointmentSchedule
      : { multiDay: false, extendedAppointment: false, durationEnforced: true, days: [{ date: parts.iso, slots: cells }], message: null };
  }

  const vehiclesSummary = (chosen && Array.isArray(chosen.vehicles) ? chosen.vehicles : (resolution.vehicles || [])).map((r) => ({
    index: r.index,
    category: r.category,
    packageId: r.packageId,
    classId: r.classId,
    source: r.source,
    serviceMinutes: Number.isFinite(r.serviceMinutes) ? r.serviceMinutes : null,
    lines: Array.isArray(r.lines) ? r.lines.map((l) => ({ kind: l.kind, id: l.id, qty: l.qty || 1, minutes: l.minutes, counted: l.counted !== false })) : [],
  }));
  const serviceMinutes = chosen ? chosen.serviceMinutes : (Number.isFinite(resolution.serviceMinutes) ? resolution.serviceMinutes : null);
  const snapshot = {
    schemaVersion: SNAPSHOT_SCHEMA_VERSION,
    engineVersion: CE.ENGINE_VERSION,
    enforced,
    source,
    approvalVersion: chosen ? chosen.approvalVersion : (resolution.approvalVersion ?? null),
    configFingerprint: chosen ? chosen.configFingerprint : (resolution.configFingerprint || null),
    inputsFingerprint: fingerprint,
    serviceMinutes,
    prepCleanupMinutes: chosen ? chosen.prepCleanupMinutes : null,
    travelBufferMinutes: chosen ? chosen.travelBufferMinutes : null,
    occupiedMinutes: chosen ? chosen.serviceMinutes + chosen.prepCleanupMinutes + chosen.travelBufferMinutes : null,
    vehicles: vehiclesSummary,
    interval,
    workday,
    cells,
    legacyCells,
    manualReview: klass.manual || (source === SOURCE.OWNER_APPROVED && resolution.manualReviewRequired ? MANUAL.ADDON_REVIEW : null),
    // Duration prerequisite for automatic confirmation: an exact, current,
    // owner-approved interval with no add-on needing review. Never for a kept
    // snapshot, a known minimum, an adjustment or an unknown duration.
    autoConfirmEligible: source === SOURCE.OWNER_APPROVED && !keptSnapshot && !adjustmentUsed
      && resolution.autoConfirmEligible === true && !resolution.manualReviewRequired,
    unknownAddons: Array.isArray(resolution.unknownAddons) ? resolution.unknownAddons.slice(0, 40) : [],
    manualReviewAddons: Array.isArray(resolution.manualReviewAddons) ? resolution.manualReviewAddons.slice(0, 40) : [],
    adjustment: adjustmentUsed ? { serviceMinutes: adjustment.serviceMinutes, baseMinutes: adjustment.baseMinutes ?? null, by: adjustment.by || null, at: adjustment.at || null } : null,
    keptPreviousSnapshot: keptSnapshot,
    missing: Array.isArray(resolution.missing) ? resolution.missing.slice(0, 20).map((m) => ({ path: m.path, reason: m.reason })) : [],
    computedAt: nowIso,
    computedFor: reason || 'unknown',
    history: historyWith(prior, cells, interval, nowIso, reason, priorSameInputs),
  };
  return {
    ok: true,
    enforced,
    minutes: legacy.minutes,
    companionInterior: !!legacy.companionInterior,
    span: { ok: true, slots: cells, ...(appointmentSchedule && appointmentSchedule.multiDay ? { multiDay: true, days: appointmentSchedule.days } : {}) },
    appointmentSchedule,
    durationSnapshot: snapshot,
    legacyCells,
    cells,
  };
}

/**
 * Reasons that may choose a new planned start when the flexible gate is on:
 * a new request, a draft being re-planned, a pending request being confirmed,
 * an admin creation and the public calendar. Every other operation on a
 * booking that already has a planned start at the same date and slot keeps
 * it (a confirmed appointment is never moved automatically).
 */
const FLEX_REPLAN_REASONS = new Set(['checkout', 'confirm', 'admin_create', 'availability']);

/** { startMinutes, marker } for an exact-duration plan. Pure. */
function plannedStartFor({ booking, prior, date, time, label, chosen, fixedEndMinutes = null, workday, legacy, legacyCells, inventory, reason, flex }) {
  const Flex = require('./flexible-arrival-start');
  const multiDay = !!(legacy && legacy.appointmentSchedule && legacy.appointmentSchedule.multiDay);
  if (multiDay) return { startMinutes: label, marker: null };
  const window = (booking && booking.preferredArrivalWindow) || null;
  const priorInterval = prior && prior.interval && prior.interval.date === date && prior.interval.startTime === time ? prior.interval : null;
  const priorFlex = priorInterval ? Flex.flexMarkerOf(priorInterval) : null;
  // Several teams on this date: no flexible start (the slot start is used).
  const fctx = flex && flex.flexEnabled !== false ? flex : null;
  const replan = !!fctx && FLEX_REPLAN_REASONS.has(String(reason || ''));
  if (priorFlex && !replan && Number.isFinite(priorInterval.startMinutes) && priorInterval.startMinutes >= label) {
    return {
      startMinutes: priorInterval.startMinutes,
      marker: Flex.buildMarker({ labelMinutes: label, plannedStartMinutes: priorInterval.startMinutes, arrivalWindow: priorFlex.arrivalWindow || window }),
    };
  }
  if (!fctx) return { startMinutes: label, marker: null };
  // A new start is chosen only for a new or pending plan, or an explicit move
  // to another date / slot. A booking already at this slot without a planned
  // start keeps the slot start (it is never moved automatically).
  const mayChoose = replan || (reason === 'reschedule' && !priorInterval);
  if (!mayChoose) return { startMinutes: label, marker: null };
  const cellsAt = (end) => sortCells([
    ...inventory.filter((c) => { const m = slotMinutes(c); return m !== null && m >= label && m < end; }),
    ...legacyCells,
  ]);
  const picked = Flex.chooseStart({
    labelMinutes: label,
    serviceMinutes: chosen ? chosen.serviceMinutes : 0,
    prepCleanupMinutes: chosen ? chosen.prepCleanupMinutes : 0,
    travelBufferMinutes: chosen ? chosen.travelBufferMinutes : 0,
    fixedEndMinutes,
    workday,
    windowEndMinutes: Flex.windowEndFor(window),
    cellsAt,
    holders: fctx.holders || [],
    selfId: fctx.selfId || (booking && (booking.id || booking.bookingId)) || null,
    counts: fctx.counts || Flex.COUNTS.all,
    preferStartMinutes: priorFlex && Number.isFinite(priorInterval.startMinutes) ? priorInterval.startMinutes : null,
  });
  const startMinutes = picked ? picked.startMinutes : label;
  return { startMinutes, marker: Flex.buildMarker({ labelMinutes: label, plannedStartMinutes: startMinutes, arrivalWindow: window }) };
}

/**
 * Multi-Team Capacity V1: the lane this plan occupies, or null (single-team
 * behavior, no marker). A booking that already has a lane at this date and
 * slot keeps it (also after the gate is turned off) unless it is a new or
 * pending plan; a new lane is the first one where it fits (exact intervals in
 * the lane + simultaneous limit). No fitting lane → lane 1, and the capacity
 * checks that follow refuse it. Pure.
 */
function laneMarkerFor({ booking, prior, date, time, span, cells, legacy, reason, flex }) {
  const Flex = require('./flexible-arrival-start');
  if (legacy && legacy.appointmentSchedule && legacy.appointmentSchedule.multiDay) return null;
  if (!span || !Number.isFinite(span.start) || !Number.isFinite(span.end)) return null;
  const priorInterval = prior && prior.interval && prior.interval.date === date && prior.interval.startTime === time ? prior.interval : null;
  const priorLane = priorInterval ? Flex.laneMarkerOf(priorInterval) : null;
  if (!flex || !flex.lanesActive) return priorLane || null;
  const lanes = Math.max(1, Number(flex.lanesFor ? flex.lanesFor(time) : 1) || 1);
  const marketId = (priorLane && priorLane.marketId) || flex.marketId || Flex.DEFAULT_MARKET;
  const replan = FLEX_REPLAN_REASONS.has(String(reason || ''));
  if (priorLane && !replan) return Flex.buildLaneMarker({ laneId: priorLane.laneId, lanes, marketId });
  let laneId = 1;
  if (lanes > 1) {
    laneId = Flex.chooseLane({
      cells,
      interval: span,
      holders: flex.holders || [],
      selfId: flex.selfId || (booking && (booking.id || booking.bookingId)) || null,
      counts: flex.counts || Flex.COUNTS.all,
      lanes,
      marketId,
      preferLane: priorLane ? priorLane.laneId : null,
    }) || 1;
  }
  return Flex.buildLaneMarker({ laneId, lanes, marketId });
}

/**
 * Flexible Arrival Start context for planning `booking` on `date`, or null
 * when the gate is not effective, the date is not single-team, or the holders
 * cannot be read (then the slot start is used and the ordinary capacity
 * checks decide, exactly as without the gate).
 */
async function flexContextFor({ booking, date, ctx, config, reason, env = process.env, store = null, readBookings = null }) {
  const Flex = require('./flexible-arrival-start');
  const Lanes = require('./capacity-lanes');
  const flexOn = Flex.flexActive(env);
  const lanesOn = Lanes.lanesActive(env);
  if (!flexOn && !lanesOn) return null;
  const parts = availability.isoDateParts(date);
  if (!parts || !ctx) return null;
  // Multi-Team Capacity V1: approved lanes (read failure → one team).
  let lanesCtx = null;
  if (lanesOn) lanesCtx = await Lanes.loadLanesContext({ env });
  const policy = lanesCtx && lanesCtx.ok ? lanesCtx.policy : null;
  const marketId = Lanes.marketFor(booking, policy);
  const lanesFor = (slot) => (lanesCtx && lanesCtx.ok ? Lanes.lanesFor(policy, marketId, parts.iso, slot) : 1);
  const maxLanes = lanesCtx && lanesCtx.ok ? Lanes.maxLanesForDate(policy, marketId, parts.iso) : 1;
  const flexEnabled = flexOn && maxLanes === 1 && Flex.dateSupportsFlex(ctx.capacity, parts.iso, config);
  if (!flexEnabled && !lanesOn) return null;
  let s = store;
  try {
    s = s || require('./slot-index').scopedSlotIndexStore() || await engine().strongIndexStore();
  } catch {
    return null;
  }
  const day = await Flex.loadDayHolders(parts.iso, { store: s, readBookings });
  if (!day.ok) return null;
  const holders = policy ? day.holders.map((h) => (h.marketId ? { ...h, marketId: Lanes.knownMarket(policy, h.marketId) } : h)) : day.holders;
  return {
    holders,
    counts: reason === 'confirm' ? Flex.COUNTS.confirmed : Flex.COUNTS.all,
    selfId: booking ? (booking.id || booking.bookingId || null) : null,
    flexEnabled,
    lanesActive: lanesOn,
    lanesFor,
    maxLanes,
    marketId,
  };
}

/** Previous snapshots, newest last (bounded). A replaced snapshot is never silent. */
function historyWith(prior, cells, interval, nowIso, reason, sameInputs) {
  const history = prior && Array.isArray(prior.history) ? prior.history.slice() : [];
  if (prior) {
    const moved = !!(prior.interval && (prior.interval.date !== interval.date || prior.interval.startTime !== interval.startTime
      || (Number.isFinite(prior.interval.startMinutes) && Number.isFinite(interval.startMinutes) && prior.interval.startMinutes !== interval.startMinutes)));
    const changed = !sameInputs || moved || JSON.stringify(prior.cells || []) !== JSON.stringify(cells);
    if (changed) {
      history.push({
        source: prior.source,
        approvalVersion: prior.approvalVersion ?? null,
        occupiedMinutes: prior.occupiedMinutes ?? null,
        inputsFingerprint: prior.inputsFingerprint || null,
        date: prior.interval ? prior.interval.date : null,
        startTime: prior.interval ? prior.interval.startTime : null,
        cells: Array.isArray(prior.cells) ? prior.cells.slice() : [],
        computedAt: prior.computedAt || null,
        replacedAt: nowIso,
        replacedFor: sameInputs ? (reason || 'unknown') : 'service_change',
      });
    }
  }
  return history.slice(-MAX_HISTORY);
}

/**
 * Plan with the snapshot alone (no configuration read): used after a gate
 * rollback so a reservation made during enforcement keeps its duration when
 * it is moved. Returns null when the booking has no reusable snapshot.
 */
function planFromSnapshotOnly({ booking, date, startTime, config, reason, nowIso }) {
  const snap = booking && booking.durationSnapshot;
  if (!snap || snap.enforced !== true || !snapshotDurations(snap)) return null;
  return planEnforcedOccupancy({ booking, date, startTime, config, ctx: null, reason, reuseSnapshot: true, nowIso });
}

/* --------------------------------------------------------------- facade */

/**
 * The plan a booking operation uses for (date, startTime).
 *   mode off      → { mode: 'off' }: caller keeps its existing plan
 *                   (except a snapshot-bearing booking being moved, see opts.preserveSnapshot)
 *   mode shadow   → { mode: 'shadow' }: caller keeps its plan; call shadowCompare
 *   mode enforce  → { mode: 'enforce', plan } | { mode: 'enforce', plan: null, blocked } (config blockers:
 *                   existing behavior) | { ok: false } (configuration read failed: fail closed)
 */
async function resolvePlan({ booking, date, startTime, config, reason, env = process.env, preserveSnapshot = false }) {
  const mode = durationMode(env);
  if (mode !== MODES.ENFORCE) {
    if (preserveSnapshot && booking && booking.durationSnapshot) {
      const plan = planFromSnapshotOnly({ booking, date, startTime, config, reason, nowIso: new Date().toISOString() });
      if (plan) return { ok: true, mode, plan, preserved: true };
    }
    return { ok: true, mode, plan: null };
  }
  const ctx = await loadDurationContext();
  if (!ctx.ok) return { ok: false, mode, error: 'booking_verification_unavailable', statusCode: 503 };
  if (!ctx.ready) {
    logBlocked(ctx.blockers);
    if (preserveSnapshot && booking && booking.durationSnapshot) {
      const plan = planFromSnapshotOnly({ booking, date, startTime, config, reason, nowIso: new Date().toISOString() });
      if (plan) return { ok: true, mode, plan, preserved: true };
    }
    return { ok: true, mode, plan: null, blocked: ctx.blockers };
  }
  const flex = await flexContextFor({ booking, date, ctx, config, reason, env });
  const plan = planEnforcedOccupancy({ booking, date, startTime, config, ctx, reason, flex });
  return { ok: true, mode, plan };
}

let _lastBlockedLog = 0;
function logBlocked(blockers) {
  const now = Date.now();
  if (now - _lastBlockedLog < 60 * 1000) return;
  _lastBlockedLog = now;
  console.warn('[duration-enforcement] enforce_blocked_by_configuration', { blockers });
}

/** Fields a booking stores from a plan. */
function planFields(plan) {
  if (!plan || !plan.ok) return {};
  const lane = plan.durationSnapshot && plan.durationSnapshot.interval ? plan.durationSnapshot.interval.lane : null;
  return {
    appointmentSchedule: plan.appointmentSchedule || null,
    durationSnapshot: plan.durationSnapshot,
    ...(lane && lane.marketId ? { marketId: lane.marketId } : {}),
  };
}

/**
 * Shadow comparison: the approved plan next to the live cells. PII-free log,
 * time-boxed, never throws, never writes.
 */
async function shadowCompare({ label, booking, date, startTime, config, liveCells = null, env = process.env }) {
  if (durationMode(env) !== MODES.SHADOW) return { compared: false };
  const work = (async () => {
    const ctx = await loadDurationContext();
    if (!ctx.ok) return { compared: false, error: ctx.error };
    const plan = planEnforcedOccupancy({ booking, date, startTime, config, ctx: ctx.ready ? ctx : (ctx.doc ? { ...ctx, capacity: ctx.capacity } : null), reason: `shadow_${label}` });
    const live = Array.isArray(liveCells) ? liveCells : (plan.ok ? plan.legacyCells : []);
    const summary = {
      label,
      configReady: !!ctx.ready,
      blockers: ctx.ready ? [] : ctx.blockers,
      decision: plan.ok ? 'plannable' : plan.error,
      source: plan.ok ? plan.durationSnapshot.source : null,
      manualReview: plan.ok ? plan.durationSnapshot.manualReview : null,
      occupiedMinutes: plan.ok ? plan.durationSnapshot.occupiedMinutes : null,
      liveCells: live.length,
      enforcedCells: plan.ok ? plan.cells.length : null,
      extraCells: plan.ok ? plan.cells.filter((c) => !live.includes(c)).length : null,
    };
    console.log('[duration-enforcement] shadow', summary);
    return { compared: true, summary };
  })();
  try {
    const timeout = new Promise((resolve) => {
      const t = setTimeout(() => resolve({ compared: false, error: 'shadow_timeout' }), SHADOW_BUDGET_MS);
      if (t && typeof t.unref === 'function') t.unref();
    });
    return await Promise.race([work, timeout]);
  } catch (err) {
    return { compared: false, error: 'shadow_failed' };
  }
}

/* ----------------------------------------------------------- availability */

const MAX_SERVICE_VEHICLES = 6;
const MAX_SERVICE_ADDONS = 40;
const MAX_SERVICES_PARAM = 4000;

/**
 * Public calendar cart (`services` query parameter): compact vehicles
 * [{ cat, pkgId, tierKey, lengthFt?, addons: [{ id, qty }] }]. Anything
 * unreadable is null — the caller then plans conservatively.
 */
function parseServicesParam(raw) {
  const text = String(raw || '');
  if (!text || text.length > MAX_SERVICES_PARAM) return null;
  let parsed;
  try { parsed = JSON.parse(text); } catch { return null; }
  if (!Array.isArray(parsed) || !parsed.length || parsed.length > MAX_SERVICE_VEHICLES) return null;
  const clean = (v, n) => String(v == null ? '' : v).replace(/[^\w.-]/g, '').slice(0, n);
  return parsed.map((v) => ({
    cat: clean(v && v.cat, 32) || 'cars',
    pkgId: clean(v && v.pkgId, 48),
    tierKey: clean(v && v.tierKey, 48),
    ...(v && v.lengthFt ? { lengthFt: clean(v.lengthFt, 6) } : {}),
    addons: (Array.isArray(v && v.addons) ? v.addons : []).slice(0, MAX_SERVICE_ADDONS)
      .map((a) => (typeof a === 'string' ? { id: a } : a))
      .filter((a) => a && a.id)
      .map((a) => ({ id: clean(a.id, 64), qty: Math.max(1, Math.min(20, Math.floor(Number(a.qty)) || 1)) })),
  }));
}

/**
 * Whether a prospective cart can start at (date, slot) given an occupancy
 * map (`date|slot` → holds). Single team: every enforced cell must be free.
 */
function enforcedStartFits({ vehicles, durationMinutes = 0, companionInterior = false, date, slot, occupancy, config, ctx, flexDay = null, arrivalWindow = null, excludeId = null }) {
  const virtual = {
    id: 'availability-probe',
    vehicles: Array.isArray(vehicles) && vehicles.length ? vehicles : [{ cat: 'unknown' }],
    appointmentDurationMinutes: Number(durationMinutes) > 0 ? Number(durationMinutes) : null,
    companionInterior: !!companionInterior,
    ...(arrivalWindow ? { preferredArrivalWindow: arrivalWindow } : {}),
  };
  const selfId = excludeId ? String(excludeId) : virtual.id;
  const flex = flexDay && Array.isArray(flexDay.holders) ? { ...flexDay, selfId } : null;
  const plan = planEnforcedOccupancy({ booking: virtual, date, startTime: slot, config, ctx, reason: 'availability', reuseSnapshot: false, flex });
  if (!plan.ok) return { ok: false, error: plan.error, userMessage: plan.userMessage || null };
  const iv = plan.durationSnapshot && plan.durationSnapshot.interval;
  if (flex && iv && (iv.flex || iv.lane) && !(plan.appointmentSchedule && plan.appointmentSchedule.multiDay)) {
    // Flexible start / team lanes: exact intervals decide; cells of holders
    // whose exact interval is unknown still count.
    for (const cell of plan.cells) {
      if (Math.min(1, availability.capacityForSlot(date, cell, config)) < 1) return { ok: false, error: 'booking_slot_unavailable' };
    }
    const Flex = require('./flexible-arrival-start');
    const lane = iv.lane || null;
    const b = Flex.blockedBy({ cells: plan.cells, interval: { start: iv.startMinutes, end: iv.occupiedEndMinutes }, holders: flexDay.holders, selfId, laneId: lane ? lane.laneId : null, lanes: lane ? lane.lanes : 1, marketId: lane ? lane.marketId : null });
    if (b.blocked) return { ok: false, error: 'booking_slot_unavailable' };
    return { ok: true, cells: plan.cells, source: plan.durationSnapshot.source, plannedStart: iv.flex ? iv.flex.plannedStart : null, delayMinutes: iv.flex ? iv.flex.delayMinutes : 0, laneId: lane ? lane.laneId : null, lanes: lane ? lane.lanes : 1 };
  }
  const days = plan.appointmentSchedule && plan.appointmentSchedule.multiDay
    ? plan.appointmentSchedule.days
    : [{ date, slots: plan.cells }];
  for (const day of days) {
    for (const cell of day.slots || []) {
      const held = Number(occupancy && occupancy[`${day.date}|${cell}`]) || 0;
      const cap = Math.min(1, availability.capacityForSlot(day.date, cell, config));
      if (held >= cap) return { ok: false, error: 'booking_slot_unavailable' };
    }
  }
  return { ok: true, cells: plan.cells, source: plan.durationSnapshot.source };
}

/* ------------------------------------------------------- service changes */

const STARTED_JOB_STATUSES = new Set([
  'en_route', 'en route', 'arrived', 'on site', 'on-site', 'in_progress', 'in progress', 'in-progress', 'started', 'paused',
  'issue_reported', 'completed', 'completed_pending_payment', 'completed_pending_admin_review', 'completed_paid', 'closed',
]);

/** Fingerprint on the canonical aggregate, so a raw record and its normalized form agree. */
function canonicalInputsFingerprint(booking) {
  try {
    const norm = require('./booking-aggregate').normalizeAggregate(booking, { allowDraft: true });
    return inputsFingerprint(norm && norm.ok ? norm.aggregate : booking);
  } catch {
    return inputsFingerprint(booking);
  }
}

function serviceChangeNeedsRevalidation(current, next) {
  if (!current || !next) return false;
  if (canonicalInputsFingerprint(current) === canonicalInputsFingerprint(next)) return false;
  const hold = require('./slot-index').slotHoldForBooking(next);
  if (!hold.active || !hold.slotDate || !hold.slotTime) return false;
  const job = String(next.jobStatus || '').toLowerCase();
  if (STARTED_JOB_STATUSES.has(job)) return false;
  return true;
}

/**
 * A service change (package, vehicle, add-on) on a scheduled booking that has
 * not started: re-resolve its duration and reserve the new span under the day
 * lock BEFORE the record is replaced. Returns the record to write (with the
 * new snapshot and schedule) plus a compensation to run if that write fails.
 * The old reservation stays in place when the new span does not fit.
 */
async function revalidateServiceChange({ current, next, env = process.env, deps = {} }) {
  if (durationMode(env) !== MODES.ENFORCE) return { ok: true, booking: next, compensate: null };
  if (!serviceChangeNeedsRevalidation(current, next)) return { ok: true, booking: next, compensate: null };
  const CC = deps.checkoutCapacity || require('./checkout-capacity');
  let cfg;
  try {
    const loaded = await (deps.loadAvailability || require('./ops-config').loadOperationalAvailability)();
    if (!loaded || !loaded.ok) return failure('booking_verification_unavailable', 503);
    cfg = loaded.config;
  } catch {
    return failure('booking_verification_unavailable', 503);
  }
  const resolved = await resolvePlan({ booking: next, date: next.preferredDate, startTime: next.preferredTime, config: cfg, reason: 'service_change', env });
  if (!resolved.ok) return failure(resolved.error, resolved.statusCode);
  if (!resolved.plan) return { ok: true, booking: next, compensate: null };
  if (!resolved.plan.ok) return resolved.plan;
  const updated = { ...next, ...planFields(resolved.plan) };
  const reserved = await CC.reserveServiceChange({ previous: current, next: updated, config: capacityConfig(cfg), env });
  if (!reserved.ok) return reserved;
  return { ok: true, booking: updated, compensate: reserved.compensate || null };
}

/**
 * A pending request with unknown add-on minutes holds only its known minimum
 * (owner_approved_minimum). If it is confirmed while duration enforcement is
 * NOT re-planning the confirmation (gate rolled back to shadow / off), it must
 * still become conservative: from its start to the end of the day, like an
 * enforced confirmation. Returns the fields to store (schedule + snapshot), or
 * null when the booking does not carry a known-minimum snapshot. Pure.
 */
function conservativeConfirmFields(booking, nowIso = new Date().toISOString()) {
  const snap = booking && booking.durationSnapshot;
  if (!snap || snap.schemaVersion !== SNAPSHOT_SCHEMA_VERSION || snap.source !== SOURCE.OWNER_APPROVED_MINIMUM) return null;
  const parts = availability.isoDateParts(booking.preferredDate);
  const time = Schedule.normalizePreferredTime(booking.preferredTime);
  const start = slotMinutes(time);
  if (!parts || !time || start === null) return null;
  const existing = (booking.appointmentSchedule && Array.isArray(booking.appointmentSchedule.days) ? booking.appointmentSchedule.days : [])
    .filter((d) => d && d.date === parts.iso).flatMap((d) => d.slots || []);
  const dayCells = availability.KNOWN_OPERATIONAL_SLOTS.filter((c) => { const m = slotMinutes(c); return m !== null && m >= start; });
  const cells = sortCells([...dayCells, ...existing]);
  const history = (Array.isArray(snap.history) ? snap.history.slice() : []).concat([{
    source: snap.source,
    approvalVersion: snap.approvalVersion ?? null,
    occupiedMinutes: snap.occupiedMinutes ?? null,
    inputsFingerprint: snap.inputsFingerprint || null,
    date: snap.interval ? snap.interval.date : null,
    startTime: snap.interval ? snap.interval.startTime : null,
    cells: Array.isArray(snap.cells) ? snap.cells.slice() : [],
    computedAt: snap.computedAt || null,
    replacedAt: nowIso,
    replacedFor: 'confirm',
  }]).slice(-MAX_HISTORY);
  const dayEnd = snap.workday && Number.isFinite(snap.workday.endMinutes) ? Math.max(snap.workday.endMinutes, start) : null;
  const flex = require('./flexible-arrival-start').flexMarkerOf(snap.interval);
  const plannedStart = flex && snap.interval.date === parts.iso && snap.interval.startTime === time && Number.isFinite(snap.interval.startMinutes) && snap.interval.startMinutes >= start
    ? snap.interval.startMinutes : start;
  return {
    appointmentSchedule: { multiDay: false, extendedAppointment: false, durationEnforced: true, days: [{ date: parts.iso, slots: cells }], message: null },
    durationSnapshot: {
      ...snap,
      enforced: true,
      source: SOURCE.UNKNOWN_UNTIL_DAY_END,
      cells,
      interval: { ...(snap.interval || {}), date: parts.iso, startTime: time, startMinutes: plannedStart, completionMinutes: null, occupiedEndMinutes: dayEnd },
      manualReview: snap.manualReview || MANUAL.ADDON_UNKNOWN,
      autoConfirmEligible: false,
      keptPreviousSnapshot: false,
      computedAt: nowIso,
      computedFor: 'confirm_without_duration_plan',
      history,
    },
  };
}

/* ----------------------------------------------------- auto-confirmation */

/**
 * Day-level prerequisite for Smart Auto-Confirmation: a day with any
 * operational occupant whose duration is not an exact, owner-decided interval
 * (legacy recorded duration, unknown duration, orphan hold, ceramic / RV
 * policy) is never eligible. An owner adjustment is an exact owner decision.
 */
function dayAutoConfirmEligibility(occupancy, { excludeId = null } = {}) {
  if (!occupancy || occupancy.ok !== true) return { eligible: false, reason: 'occupancy_unreadable' };
  const ops = (occupancy.occupants || []).filter((o) => ['confirmed', 'offer_hold', 'unknown'].includes(o.commitment)
    && !(excludeId && String(o.bookingId || o.id || '') === String(excludeId)));
  const exact = (o) => o.source === 'engine_record'
    || (o.source === 'duration_snapshot' && (o.durationSource === SOURCE.OWNER_APPROVED || o.durationSource === SOURCE.OWNER_ADJUSTED));
  const unresolved = ops.filter((o) => !exact(o));
  if (unresolved.length) return { eligible: false, reason: 'unresolved_legacy_occupancy', unresolved: unresolved.length };
  return { eligible: true, reason: null };
}

module.exports = {
  MODES,
  SOURCE,
  MANUAL,
  SNAPSHOT_SCHEMA_VERSION,
  ADJUSTMENT_SCHEMA_VERSION,
  validAdjustment,
  conservativeConfirmFields,
  durationMode,
  inputsFingerprint: canonicalInputsFingerprint,
  rawInputsFingerprint: inputsFingerprint,
  capacityConfig,
  assessConfiguration,
  loadDurationContext,
  planEnforcedOccupancy,
  flexContextFor,
  FLEX_REPLAN_REASONS,
  planFromSnapshotOnly,
  resolvePlan,
  planFields,
  shadowCompare,
  parseServicesParam,
  enforcedStartFits,
  serviceChangeNeedsRevalidation,
  revalidateServiceChange,
  dayAutoConfirmEligibility,
  noteConfigurationBlocked: logBlocked,
  setDurationDocumentLoader,
  resetDurationContextCache,
};
