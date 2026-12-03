'use strict';

/**
 * Service Duration & Capacity Engine V1 — single team, one service at a time.
 *
 * What it does:
 *   - resolveOperationalDuration: minutes for a prospective booking, from the
 *     owner-APPROVED Service Duration Manager configuration only.
 *   - planOccupiedInterval: the operational interval that booking occupies on
 *     the day, and the 2-hour grid cells it touches.
 *   - readDayOccupancy: what already occupies the day (strongly consistent).
 *   - evaluateCapacity: overlap, working hours, daily limits, remaining capacity.
 *   - reserve / release / relocate: atomic interval reservation for the
 *     activation release. Postgres advisory lock + strongly consistent reads.
 *
 * What it does NOT do in this release:
 *   - Bookings are never blocked or confirmed by it. Enforcement is
 *     unavailable in code (ENFORCEMENT_AVAILABLE = false). No env value, stored
 *     setting or duration approval can turn it on.
 *   - It never reads the historical autoConfirmAppointments flag.
 *   - It never estimates a missing duration, and never uses draft values.
 *
 * Interval model (single team):
 *   occupied = [operationalStart, operationalStart + service + prep/cleanup + travel)
 *   Every buffer trails the start: prep/cleanup is on site, travel is the
 *   drive to the next job. Starts are grid-aligned (8:00, 10:00, 12:00, 2:00,
 *   4:00), so reserving every grid cell the interval touches is exactly
 *   equivalent to minute-level overlap for one team. Cells beyond the last
 *   grid start do not exist, so no other job can start there.
 *
 * Arrival windows (customer-facing, 3 hours) are a promise about when the tech
 * may arrive. They are never capacity: overlapping windows share the one team.
 * The operational start is the internal slot (`preferredTime`).
 */

const SD = require('./service-durations');
const Schedule = require('./booking-schedule');
const availability = require('./operational-availability');
const SlotIndex = require('./slot-index');
const Ceramic = require('./ceramic-coating');
const { SLOT_MINUTES, WINDOW_BOUNDS_MINUTES } = require('./arrival-windows');
const { bookingRef } = require('./tech-security');

const ENGINE_VERSION = 1;
const MODE_ENV = 'CD1_CAPACITY_ENGINE_MODE';
const MODES = Object.freeze({ OFF: 'off', EVALUATE: 'evaluate' });
/** Enforcement is not available in this release, whatever the environment says. */
const ENFORCEMENT_AVAILABLE = false;
const RECORD_PREFIX = 'capacity-interval/';
const LOCK_PREFIX = 'cd1-capacity-day:';
const DAY_END_FALLBACK_MINUTES = 24 * 60;

/* ------------------------------------------------------------------ gate */

/**
 * Runtime gate. `off` (default): no booking path consults the engine.
 * `evaluate`: booking paths may compute a shadow decision and log it; booking
 * behavior never changes. `enforce` is refused in this release.
 */
function capacityEngineMode(env = process.env) {
  const raw = String((env && env[MODE_ENV]) || '').trim().toLowerCase();
  if (raw === MODES.EVALUATE) return { mode: MODES.EVALUATE, enforcement: false, reason: null };
  if (raw === 'enforce' || raw === 'on' || raw === 'true' || raw === '1') {
    return { mode: MODES.OFF, enforcement: false, reason: 'enforcement_not_available_in_this_release' };
  }
  return { mode: MODES.OFF, enforcement: false, reason: raw ? 'unrecognized_mode' : null };
}

/**
 * Owner decisions approved 2026-11-29 for IMPLEMENTATION (not activation).
 * The Booking Policy Manager (next phase) stores the live, editable policy;
 * these values are its proposed defaults. Nothing reads them at runtime yet,
 * and the request limit is always passed in as configuration, never fixed.
 */
const APPROVED_POLICY_DECISIONS = Object.freeze({
  maxRequestsPerWindow: 5,
  fulfillmentTeams: 1,
  requestValidityHours: 24,
  offerValidityHours: 4,
  offerCapacityHold: true,
  confirmationMode: 'hybrid',
  active: false,
});

/** Policy object for the engine from a decisions record (defaults to the approved one). */
function policyFromDecisions(decisions = APPROVED_POLICY_DECISIONS) {
  const n = Number(decisions && decisions.maxRequestsPerWindow);
  return {
    maxRequestsPerWindow: Number.isInteger(n) && n >= 1 && n <= 50 ? n : null,
    requestValidityMs: Math.max(1, Number(decisions && decisions.requestValidityHours) || 24) * 3600 * 1000,
    offerValidityMs: Math.min(4, Math.max(0.25, Number(decisions && decisions.offerValidityHours) || 4)) * 3600 * 1000,
    offerCapacityHold: !!(decisions && decisions.offerCapacityHold),
    confirmationMode: ['manual', 'instant', 'hybrid'].includes(decisions && decisions.confirmationMode) ? decisions.confirmationMode : 'manual',
    active: false,
  };
}

function isCapacityEnforcementActive() {
  return false;
}

/* ------------------------------------------------------------- helpers */

const isInt = (v) => Number.isInteger(v);
const nonNull = (v) => v !== null && v !== undefined;

function timeToMinutes(v) {
  const m = String(v || '').match(/^([01]\d|2[0-3]):([0-5]\d)$/);
  return m ? Number(m[1]) * 60 + Number(m[2]) : null;
}

function minutesToLabel(total) {
  if (!Number.isFinite(total)) return null;
  const day = Math.floor(total / 1440);
  const t = ((total % 1440) + 1440) % 1440;
  const h = Math.floor(t / 60);
  const m = t % 60;
  const ampm = h >= 12 ? 'PM' : 'AM';
  const h12 = ((h + 11) % 12) + 1;
  return `${h12}:${String(m).padStart(2, '0')} ${ampm}${day ? ` (+${day}d)` : ''}`;
}

function slotMinutes(time) {
  const t = Schedule.normalizePreferredTime(time);
  return t && Object.prototype.hasOwnProperty.call(SLOT_MINUTES, t) ? SLOT_MINUTES[t] : null;
}

function addonRowMinutes(row, classId) {
  if (!row) return null;
  return row.mode === 'by_class' ? (row.byClass ? row.byClass[classId] : null) : row.minutes;
}

function approvedSet(doc) {
  return doc && doc.approved ? doc.approved : null;
}

/** Fingerprint of everything in the approved set that changes a decision. */
function configFingerprint(approved) {
  if (!approved) return 'none';
  const crypto = require('crypto');
  const body = JSON.stringify({ v: approved.approvalVersion, p: approved.packages, a: approved.addons, c: approved.capacity });
  return crypto.createHash('sha256').update(body).digest('hex').slice(0, 24);
}

function teamsForDate(capacity, dateIso) {
  if (!capacity) return null;
  const parts = availability.isoDateParts(dateIso);
  if (parts && capacity.teamsByWeekday) {
    const dow = String(new Date(parts.y, parts.mo - 1, parts.d).getDay());
    const v = capacity.teamsByWeekday[dow];
    if (nonNull(v)) return v;
  }
  return nonNull(capacity.simultaneousTeams) ? capacity.simultaneousTeams : null;
}

/* ------------------------------------------------------ duration resolver */

function vehicleCategory(vehicle) {
  return String((vehicle && (vehicle.cat || vehicle.category)) || '').trim().toLowerCase();
}

function vehicleClass(vehicle) {
  return String((vehicle && (vehicle.tierKey || vehicle.tier || vehicle.classId)) || '').trim();
}

function vehiclePackage(vehicle) {
  return String((vehicle && (vehicle.pkgId || vehicle.packageId)) || '').trim();
}

function vehicleAddons(vehicle) {
  return (Array.isArray(vehicle && vehicle.addons) ? vehicle.addons : [])
    .map((a) => (typeof a === 'string' ? { id: a } : a))
    .filter((a) => a && a.id);
}

/**
 * Duration of one vehicle. Sources:
 *   owner_approved           — approved Service Duration Manager values (eligible)
 *   existing_ceramic_policy  — unchanged ceramic module minutes (not owner-approved)
 *   existing_rv_estimate     — unchanged RV exterior-wash estimate (not owner-approved)
 *   unsupported              — no operational duration exists
 */
function resolveVehicle(approved, vehicle, index) {
  const cat = SD.durationCatalog();
  const category = vehicleCategory(vehicle) || 'cars';
  const packageId = vehiclePackage(vehicle);
  const classId = vehicleClass(vehicle);
  const out = {
    index,
    category,
    packageId,
    classId,
    source: 'unsupported',
    serviceMinutes: null,
    lines: [],
    missing: [],
    parallelExcluded: [],
    // Add-ons whose minutes are not approved (duration unknown), and add-ons
    // the owner marked (or left undecided) for manual confirmation. The two
    // are separate: one decides the duration, the other only eligibility.
    unknownAddons: [],
    manualReviewAddons: [],
    knownMinutes: null,
    notes: [],
  };

  if (category === 'rvs' || category === 'rv') {
    const minutes = Number(vehicle && vehicle.appointmentDurationMinutes);
    out.source = 'existing_rv_estimate';
    out.serviceMinutes = Number.isFinite(minutes) && minutes > 0 ? minutes : null;
    if (out.serviceMinutes === null) out.missing.push({ path: `vehicles[${index}]`, reason: 'rv_estimate_unavailable' });
    out.notes.push('RV duration keeps the existing exterior-wash estimate; it is not owner-approved.');
    return out;
  }
  if (category !== 'cars') {
    out.missing.push({ path: `vehicles[${index}]`, reason: 'category_not_configured' });
    out.notes.push(`No operational durations are configured for ${category}.`);
    return out;
  }
  if (Ceramic.isCeramicPackage(packageId)) {
    if (classId && cat.classIds.includes(classId) && !SD.isApplicable(packageId, classId)) {
      out.missing.push({ path: `vehicles[${index}]`, reason: 'not_applicable' });
      return out;
    }
    const d = Ceramic.durationForVehicle(vehicle);
    out.source = 'existing_ceramic_policy';
    out.serviceMinutes = d && Number(d.minutes) > 0 ? Number(d.minutes) : null;
    if (d && d.companionInterior) out.notes.push('Ceramic with companion interior may span more than one day (existing policy).');
    out.notes.push('Ceramic duration keeps the existing ceramic module values; it is not owner-approved.');
    if (out.serviceMinutes === null) out.missing.push({ path: `vehicles[${index}]`, reason: 'ceramic_duration_unavailable' });
    return out;
  }
  if (!cat.packageIds.includes(packageId)) {
    out.missing.push({ path: `vehicles[${index}].package`, reason: 'unknown_package' });
    return out;
  }
  if (!cat.classIds.includes(classId)) {
    out.missing.push({ path: `vehicles[${index}].class`, reason: 'unknown_class' });
    return out;
  }
  if (!SD.isApplicable(packageId, classId)) {
    out.missing.push({ path: `vehicles[${index}]`, reason: 'not_applicable' });
    return out;
  }

  out.source = 'owner_approved';
  if (!approved) {
    out.missing.push({ path: 'approved', reason: 'no_approved_configuration' });
    return out;
  }
  const base = approved.packages && approved.packages[packageId] ? approved.packages[packageId][classId] : null;
  if (!nonNull(base)) out.missing.push({ path: `packages.${packageId}.${classId}`, reason: 'not_approved' });
  else out.lines.push({ kind: 'package', id: packageId, minutes: base });

  const policy = approved.capacity ? approved.capacity.parallelAddons : null;
  for (const item of vehicleAddons(vehicle)) {
    const id = String(item.id);
    const meta = cat.addons.find((a) => a.id === id);
    if (!meta) {
      out.missing.push({ path: `addons.${id}`, reason: 'unknown_addon' });
      continue;
    }
    const qty = meta.perUnit ? Math.max(1, Math.min(20, Math.floor(Number(item.qty)) || 1)) : 1;
    const row = approved.addons ? approved.addons[id] : null;
    if (!row || row.manualReview !== false) out.manualReviewAddons.push(id);
    const per = addonRowMinutes(row, classId);
    if (!nonNull(per)) {
      out.missing.push({ path: `addons.${id}`, reason: 'not_approved' });
      out.unknownAddons.push(id);
      continue;
    }
    const minutes = per * qty;
    // A reduction needs BOTH an approved per-add-on parallel=true AND an
    // approved per_addon policy. Undefined either way: counted in full.
    const parallel = row ? row.parallel : null;
    const excluded = parallel === true && policy === 'per_addon';
    if (parallel === true && policy !== 'per_addon') {
      out.notes.push(`${id}: marked parallel, but the parallel add-on policy is ${policy || 'undecided'}; counted in full.`);
    }
    if (parallel !== true && parallel !== false) out.notes.push(`${id}: parallel setting undecided; counted in full.`);
    out.lines.push({ kind: 'addon', id, qty, minutes, parallel: nonNull(parallel) ? parallel : null, counted: !excluded });
    if (excluded) out.parallelExcluded.push(id);
  }
  out.serviceMinutes = out.missing.length ? null : out.lines.reduce((n, l) => n + (l.counted === false ? 0 : l.minutes), 0);
  // Known minimum: the approved package plus every add-on whose minutes are
  // approved, when the ONLY unknowns are add-on minutes. Never an estimate of
  // the unknown add-ons (they are not zero: the booking is reviewed manually).
  const onlyAddonsUnknown = out.unknownAddons.length > 0 && out.missing.every((m) => m.reason === 'not_approved' && String(m.path).startsWith('addons.'));
  if (onlyAddonsUnknown && out.lines.some((l) => l.kind === 'package')) {
    out.knownMinutes = out.lines.reduce((n, l) => n + (l.counted === false ? 0 : l.minutes), 0);
  }
  return out;
}

/**
 * Operational duration for a prospective booking, from APPROVED values only.
 *
 * @param {object} doc Service Duration Manager document (only doc.approved is read)
 * @param {{ vehicles: object[], date?: string }} input
 */
function resolveOperationalDuration(doc, input = {}) {
  const approved = approvedSet(doc);
  const vehicles = Array.isArray(input.vehicles) ? input.vehicles : [];
  const missing = [];
  const notes = [];
  if (!vehicles.length) {
    return {
      ok: false,
      status: 'incomplete',
      error: 'no_vehicles',
      missing: [{ path: 'vehicles', reason: 'required' }],
      autoConfirmEligible: false,
    };
  }
  const rows = vehicles.map((v, i) => resolveVehicle(approved, v, i));
  for (const r of rows) missing.push(...r.missing);
  const capacity = approved ? approved.capacity : null;

  const teams = teamsForDate(capacity, input.date);
  if (!nonNull(teams)) missing.push({ path: 'capacity.simultaneousTeams', reason: 'not_approved' });
  else if (teams > 1) notes.push(`${teams} teams configured; V1 schedules a single team (conservative).`);

  if (vehicles.length > 1) {
    const policy = capacity ? capacity.multiVehicle : null;
    if (!nonNull(policy)) missing.push({ path: 'capacity.multiVehicle', reason: 'not_approved' });
    else if (policy === 'parallel_when_teams_available') notes.push('Multi-vehicle policy allows parallel work, but one team works the vehicles in sequence.');
  }
  const prep = capacity ? capacity.prepCleanupMinutes : null;
  const travel = capacity ? capacity.travelBufferMinutes : null;
  if (!nonNull(prep)) missing.push({ path: 'capacity.prepCleanupMinutes', reason: 'not_approved' });
  if (!nonNull(travel)) missing.push({ path: 'capacity.travelBufferMinutes', reason: 'not_approved' });

  const serviceKnown = rows.every((r) => Number.isFinite(r.serviceMinutes));
  const serviceMinutes = serviceKnown ? rows.reduce((n, r) => n + r.serviceMinutes, 0) : null;
  const sources = [...new Set(rows.map((r) => r.source))];
  const allApproved = sources.length === 1 && sources[0] === 'owner_approved';
  const complete = missing.length === 0 && serviceKnown;
  const occupiedMinutes = complete ? serviceMinutes + prep + travel : null;
  for (const r of rows) notes.push(...r.notes);
  const unknownAddons = [...new Set(rows.flatMap((r) => r.unknownAddons || []))];
  const manualReviewAddons = [...new Set(rows.flatMap((r) => r.manualReviewAddons || []))];
  // Partial: everything is approved except some add-on minutes. The known
  // minimum (package + approved add-ons, all vehicles in sequence) is a floor,
  // never the duration of the job.
  const otherMissing = missing.filter((m) => !(m.reason === 'not_approved' && String(m.path).startsWith('addons.')));
  const partial = !complete && allApproved && unknownAddons.length > 0 && otherMissing.length === 0
    && rows.every((r) => Number.isFinite(r.serviceMinutes) || Number.isFinite(r.knownMinutes));
  const knownServiceMinutes = partial
    ? rows.reduce((n, r) => n + (Number.isFinite(r.serviceMinutes) ? r.serviceMinutes : r.knownMinutes), 0)
    : null;

  return {
    ok: true,
    status: complete ? 'complete' : 'incomplete',
    engineVersion: ENGINE_VERSION,
    approvalVersion: approved ? approved.approvalVersion : null,
    configFingerprint: configFingerprint(approved),
    durationSource: allApproved ? 'owner_approved' : sources.join('+'),
    vehicles: rows,
    serviceMinutes,
    buffers: { prepCleanupMinutes: nonNull(prep) ? prep : null, travelBufferMinutes: nonNull(travel) ? travel : null },
    occupiedMinutes,
    teams: nonNull(teams) ? teams : null,
    missing,
    notes: [...new Set(notes)],
    autoConfirmEligible: complete && allApproved,
    unknownAddons,
    manualReviewAddons,
    manualReviewRequired: manualReviewAddons.length > 0,
    partial,
    knownServiceMinutes,
    ineligibleReason: complete && allApproved ? null
      : (!allApproved ? `duration_source_${sources.filter((s) => s !== 'owner_approved').join('+') || 'unknown'}` : 'duration_not_approved'),
  };
}

/* --------------------------------------------------------- interval plan */

function workdayBounds(capacity) {
  const start = capacity ? timeToMinutes(capacity.workdayStart) : null;
  const end = capacity ? timeToMinutes(capacity.workdayEnd) : null;
  return { start, end };
}

/**
 * Where the booking sits on the day.
 *   startMinutes        operational start (internal slot)
 *   completionMinutes   on-site work finished (service + prep/cleanup)
 *   occupiedEndMinutes  team free again (plus travel to the next job)
 *   cells               grid starts the occupied interval touches
 */
function planOccupiedInterval({ date, startTime, arrivalWindow = null, resolution, availabilityConfig = null, capacity = null, now = null }) {
  const parts = availability.isoDateParts(date);
  const time = Schedule.normalizePreferredTime(startTime);
  const out = {
    ok: false,
    date: parts ? parts.iso : null,
    startTime: time || null,
    startMinutes: null,
    completionMinutes: null,
    occupiedEndMinutes: null,
    cells: [],
    gridCells: [],
    arrivalWindow: arrivalWindow || null,
    arrivalWindowCompatible: null,
    fitsWorkday: null,
    issues: [],
  };
  if (!parts || !time) { out.issues.push('invalid_date_or_time'); return out; }
  const grid = Schedule.slotsForDate(parts.iso, availabilityConfig, now || undefined);
  out.gridCells = grid.slice();
  if (!grid.length) { out.issues.push('date_closed'); return out; }
  if (!grid.includes(time)) { out.issues.push('start_not_offered'); return out; }
  const start = slotMinutes(time);
  out.startMinutes = start;

  if (arrivalWindow && arrivalWindow !== 'anytime') {
    const bounds = WINDOW_BOUNDS_MINUTES[arrivalWindow];
    out.arrivalWindowCompatible = bounds ? (start >= bounds[0] && start <= bounds[1]) : false;
    if (!out.arrivalWindowCompatible) out.issues.push('start_outside_arrival_window');
  } else if (arrivalWindow === 'anytime') {
    out.arrivalWindowCompatible = true;
  }

  const wd = workdayBounds(capacity);
  if (!resolution || resolution.status !== 'complete') {
    out.issues.push('duration_incomplete');
    out.ok = true;
    return out;
  }
  const completion = start + resolution.serviceMinutes + resolution.buffers.prepCleanupMinutes;
  const end = completion + resolution.buffers.travelBufferMinutes;
  out.completionMinutes = completion;
  out.occupiedEndMinutes = end;
  out.cells = grid.filter((cell) => {
    const m = slotMinutes(cell);
    return m !== null && m >= start && m < end;
  });
  if (wd.start === null || wd.end === null) {
    out.fitsWorkday = null;
    out.issues.push('working_hours_not_approved');
  } else {
    out.fitsWorkday = start >= wd.start && completion <= wd.end;
    if (!out.fitsWorkday) out.issues.push(start < wd.start ? 'starts_before_workday' : 'ends_after_workday');
  }
  out.ok = true;
  return out;
}

/* ------------------------------------------------------- occupancy store */

let _storeOverride = null;
let _bookingReaderOverride = null;

function setCapacityStoreOverride(store) { _storeOverride = store || null; }
function setCapacityBookingReaderOverride(fn) { _bookingReaderOverride = typeof fn === 'function' ? fn : null; }

/**
 * The slot-index store opened with STRONG consistency. The default store is
 * eventually consistent (edge-cached list/get), which cannot serialize
 * reservations across function instances. Reads here bypass the edge cache.
 */
async function strongIndexStore() {
  if (_storeOverride) return _storeOverride;
  const inFunction = !!(process.env.NETLIFY || process.env.AWS_LAMBDA_FUNCTION_NAME);
  // Test processes never reach production storage (fail closed, before any client).
  require('./test-isolation').assertBlobsAccessAllowed({
    siteID: !inFunction && process.env.NETLIFY_AUTH_TOKEN ? String(process.env.NETLIFY_SITE_ID || '') : '',
  });
  const { getStore } = await import('@netlify/blobs');
  const opts = { name: SlotIndex.SLOT_INDEX_STORE, consistency: 'strong' };
  if (!inFunction && process.env.NETLIFY_SITE_ID && process.env.NETLIFY_AUTH_TOKEN) {
    opts.siteID = process.env.NETLIFY_SITE_ID;
    opts.token = process.env.NETLIFY_AUTH_TOKEN;
  }
  return getStore(opts);
}

async function listKeys(store, prefix) {
  const out = [];
  const paged = store.list({ prefix, paginate: true });
  const iterable = paged && typeof paged.then === 'function' ? await paged : paged;
  if (iterable && typeof iterable[Symbol.asyncIterator] === 'function') {
    for await (const page of iterable) for (const b of (page && page.blobs) || []) out.push(b.key);
    return out;
  }
  for (const b of (iterable && iterable.blobs) || []) out.push(b.key);
  return out;
}

function recordKey(date, bookingId) {
  return `${RECORD_PREFIX}${date}/${String(bookingId).replace(/\//g, '_')}`;
}

async function readBookingsForOccupancy(ids) {
  if (_bookingReaderOverride) return _bookingReaderOverride(ids);
  const { getBookingsByIds } = require('./ops-db');
  // Direct key reads only. A full-store scan exceeds the function budget.
  return getBookingsByIds(ids, { allowScan: false });
}

/** Same key normalization as ops-db.getBookingsByIds results. */
function normalizeId(raw) {
  return String(raw || '').trim().toUpperCase().replace(/[^A-Z0-9-]/g, '').slice(0, 48);
}

function dayEndMinutes(grid, capacity) {
  const wd = workdayBounds(capacity);
  const lastCell = grid.length ? slotMinutes(grid[grid.length - 1]) : null;
  const gridEnd = lastCell !== null ? lastCell + 120 : null;
  return Math.max(wd.end || 0, gridEnd || 0) || DAY_END_FALLBACK_MINUTES;
}

/* ----------------------------------------------------------- commitments */

/**
 * Three capacities are kept apart:
 *   request capacity      pending requests + checkout holds per arrival window
 *   confirmed capacity    confirmed commitments + alternative-offer holds
 *   operational capacity  the team's time those confirmed commitments occupy
 *
 * A pending request never occupies the team. It only uses one request place
 * in its requested window, until it expires or is decided.
 */
const COMMITMENT = Object.freeze({
  CONFIRMED: 'confirmed',
  REQUESTED: 'requested',
  CHECKOUT_HOLD: 'checkout_hold',
  OFFER_HOLD: 'offer_hold',
  UNKNOWN: 'unknown',
});
/** Occupies the team (fail closed: an unreadable hold counts). */
const OPERATIONAL_COMMITMENTS = new Set([COMMITMENT.CONFIRMED, COMMITMENT.OFFER_HOLD, COMMITMENT.UNKNOWN]);
/** Uses a request place in its window (fail closed: an unreadable hold counts). */
const REQUEST_COMMITMENTS = new Set([COMMITMENT.REQUESTED, COMMITMENT.CHECKOUT_HOLD, COMMITMENT.UNKNOWN]);

const CONFIRMED_JOB_STATUSES = new Set([
  'confirmed', 'scheduled', 'assigned', 'accepted', 'en_route', 'en route', 'arrived', 'on site', 'on-site',
  'in_progress', 'in progress', 'in-progress', 'started', 'paused', 'issue_reported',
  'completed', 'completed_pending_payment', 'completed_pending_admin_review', 'completed_paid', 'closed',
]);

/**
 * Commercial commitment of a booking record. Cancelled → null (holds nothing).
 * Matches admin-quick-ops-view.bookingStatus for confirmed vs pending, and
 * also treats active field / completed work as confirmed.
 */
function commitmentOfBooking(booking) {
  if (!booking) return COMMITMENT.UNKNOWN;
  const appt = String(booking.appointmentStatus || '').toLowerCase();
  const job = String(booking.jobStatus || '').toLowerCase();
  const st = String(booking.status || '').toLowerCase();
  if ([appt, job, st].some((v) => v === 'cancelled' || v === 'canceled' || v === 'rejected' || v === 'archived_test')) return null;
  if (booking.isDraft === true || String(booking.kind || '').toLowerCase() === 'draft') return COMMITMENT.CHECKOUT_HOLD;
  if (appt === 'confirmed' || st === 'confirmed' || CONFIRMED_JOB_STATUSES.has(job)) return COMMITMENT.CONFIRMED;
  return COMMITMENT.REQUESTED;
}

/* ------------------------------------------------------------ request ledger */

const REQUEST_PREFIX = 'capacity-request/';
const REQUEST_STATES = new Set([COMMITMENT.REQUESTED, COMMITMENT.CHECKOUT_HOLD]);

/** <prefix><date>/<slot>/<state>/<expiresAtMs>/<bookingId> — readable from a key listing alone. */
function requestKey({ date, slotTime, state, expiresAtMs = 0, bookingId }) {
  return `${REQUEST_PREFIX}${date}/${encodeURIComponent(slotTime)}/${state}/${Math.max(0, Math.round(Number(expiresAtMs) || 0))}/${String(bookingId).replace(/\//g, '_')}`;
}

function parseRequestKey(key) {
  const text = String(key || '');
  if (!text.startsWith(REQUEST_PREFIX)) return null;
  const parts = text.slice(REQUEST_PREFIX.length).split('/');
  if (parts.length < 5) return null;
  const [date, slotRaw, state, expRaw, ...idParts] = parts;
  if (!REQUEST_STATES.has(state)) return null;
  const expiresAtMs = Number(expRaw);
  if (!Number.isFinite(expiresAtMs)) return null;
  let slotTime = slotRaw;
  try { slotTime = decodeURIComponent(slotRaw); } catch { /* keep raw */ }
  return { key: text, date, slotTime, state, expiresAtMs, bookingId: idParts.join('/') };
}

function requestEntryActive(entry, nowMs) {
  return !!entry && (entry.expiresAtMs === 0 || entry.expiresAtMs > nowMs);
}

/**
 * Everything on `date`: the slot index (WHO holds cells), the request ledger,
 * interval records (HOW LONG, written by the engine) and booking records
 * (commitment + recorded duration).
 *
 * Interval sources (operational occupants only):
 *   engine_record       interval written by the engine (exact)
 *   duration_snapshot   interval stored on the booking by duration enforcement
 *                       (exact; its buffers are already inside, never re-added)
 *   recorded_duration   booking's own appointmentDurationMinutes (+ approved buffers)
 *   unknown_duration    confirmed without a reliable duration: until end of day
 *   orphan_hold         hold without a readable booking: until end of day
 *
 * Pending requests carry `requestCell` (their requested start) and no
 * operational interval. Any read failure returns ok:false — never capacity.
 */
async function readDayOccupancy(date, { nowMs = Date.now(), availabilityConfig = null, capacity = null, store = null } = {}) {
  const parts = availability.isoDateParts(date);
  if (!parts) return { ok: false, error: 'invalid_date' };
  const iso = parts.iso;
  let s = store;
  try {
    s = s || await strongIndexStore();
    const entries = (await listKeys(s, `${iso}/`)).map(SlotIndex.parseSlotIndexKey).filter(Boolean)
      .filter((e) => SlotIndex.entryIsActive(e, nowMs));
    const byId = new Map();
    const rowFor = (id) => {
      if (!byId.has(id)) byId.set(id, { bookingId: id, state: null, cells: [], expiresAtMs: 0, ledger: null });
      return byId.get(id);
    };
    for (const e of entries) {
      const row = rowFor(String(e.bookingId));
      row.cells.push(e.slotTime);
      if (e.state === SlotIndex.STATE_BOOKED) { row.state = SlotIndex.STATE_BOOKED; row.expiresAtMs = 0; }
      else if (row.state !== SlotIndex.STATE_BOOKED) { row.state = e.state; row.expiresAtMs = e.expiresAtMs; }
    }
    const ledger = (await listKeys(s, `${REQUEST_PREFIX}${iso}/`)).map(parseRequestKey).filter(Boolean)
      .filter((e) => requestEntryActive(e, nowMs));
    for (const e of ledger) {
      const row = rowFor(String(e.bookingId));
      // One place per booking: a requested entry wins over a checkout hold.
      if (!row.ledger || (row.ledger.state === COMMITMENT.CHECKOUT_HOLD && e.state === COMMITMENT.REQUESTED)) row.ledger = e;
    }
    const records = new Map();
    for (const key of await listKeys(s, `${RECORD_PREFIX}${iso}/`)) {
      const rec = await s.get(key, { type: 'json' });
      if (rec && rec.bookingId) records.set(String(rec.bookingId), rec);
    }
    const ids = [...byId.keys()];
    const bookings = ids.length ? await readBookingsForOccupancy(ids) : new Map();

    const grid = Schedule.slotsForDate(iso, availabilityConfig);
    const dayEnd = dayEndMinutes(grid, capacity);
    const occupants = [];
    for (const row of byId.values()) {
      const rec = records.get(row.bookingId);
      const b = bookings.get(normalizeId(row.bookingId)) || bookings.get(row.bookingId) || null;
      const cellMins = row.cells.map(slotMinutes).filter((m) => m !== null).sort((x, y) => x - y);
      const firstCell = cellMins.length ? cellMins[0] : null;

      // Commitment: an engine record is authoritative while its cells exist
      // (written under the lock before the booking record changes).
      let commitment;
      if (rec && row.cells.length && (rec.commitment === COMMITMENT.CONFIRMED || rec.commitment === COMMITMENT.OFFER_HOLD)) {
        commitment = rec.commitment;
      } else if (b) {
        commitment = commitmentOfBooking(b);
        if (commitment === null) continue;
        if (commitment === COMMITMENT.CHECKOUT_HOLD && row.ledger && row.ledger.state === COMMITMENT.REQUESTED) commitment = COMMITMENT.REQUESTED;
      } else if (row.ledger && !row.cells.length) {
        commitment = row.ledger.state;
      } else if (row.state === SlotIndex.STATE_DRAFT && !row.ledger) {
        commitment = COMMITMENT.CHECKOUT_HOLD;
      } else {
        commitment = COMMITMENT.UNKNOWN;
      }

      const requestTime = (row.ledger && row.ledger.slotTime)
        || (b && Schedule.normalizePreferredTime(b.preferredTime))
        || (firstCell !== null ? row.cells.find((c) => slotMinutes(c) === firstCell) : null);
      const base = {
        bookingId: row.bookingId,
        bookingRef: bookingRef(row.bookingId),
        commitment,
        state: row.state || (row.ledger ? row.ledger.state : null),
        cells: row.cells.slice(),
        requestCell: requestTime || null,
        expiresAtMs: (row.ledger && row.ledger.expiresAtMs) || row.expiresAtMs || 0,
      };

      if (!OPERATIONAL_COMMITMENTS.has(commitment)) {
        occupants.push({ ...base, source: 'request', startMinutes: null, endMinutes: null, serviceMinutes: null });
        continue;
      }
      if (rec && Number.isFinite(rec.startMinutes) && Number.isFinite(rec.occupiedEndMinutes)) {
        occupants.push({ ...base, source: 'engine_record', startMinutes: rec.startMinutes, endMinutes: rec.occupiedEndMinutes, serviceMinutes: rec.serviceMinutes, approvalVersion: rec.approvalVersion || null });
        continue;
      }
      const snap = b && b.durationSnapshot && b.durationSnapshot.schemaVersion === 1 ? b.durationSnapshot : null;
      const snapInterval = snap && snap.interval && snap.interval.date === iso ? snap.interval : null;
      if (snapInterval && Number.isFinite(snapInterval.startMinutes) && Number.isFinite(snapInterval.occupiedEndMinutes)) {
        const lastCell = cellMins.length ? cellMins[cellMins.length - 1] : snapInterval.startMinutes;
        // Flexible Arrival Start: the conservative cells begin at the label,
        // before the planned start. The exact planned start is the occupancy.
        const flex = require('./flexible-arrival-start').flexMarkerOf(snapInterval);
        const flexStart = !!flex && (firstCell === null || firstCell >= flex.labelMinutes) && snapInterval.startMinutes >= flex.labelMinutes;
        occupants.push({
          ...base,
          source: 'duration_snapshot',
          startMinutes: flexStart ? snapInterval.startMinutes : Math.min(snapInterval.startMinutes, firstCell !== null ? firstCell : snapInterval.startMinutes),
          ...(flexStart ? { plannedStartDelayMinutes: snapInterval.startMinutes - flex.labelMinutes } : {}),
          endMinutes: Math.max(snapInterval.occupiedEndMinutes, lastCell + 1),
          serviceMinutes: Number.isFinite(snap.serviceMinutes) ? snap.serviceMinutes : null,
          durationSource: snap.source || null,
          approvalVersion: snap.approvalVersion ?? null,
        });
        continue;
      }
      const start = b ? slotMinutes(b.preferredTime) : null;
      const recorded = b ? Number(b.appointmentDurationMinutes) : NaN;
      if (b && start !== null && Number.isFinite(recorded) && recorded > 0 && !(b.appointmentSchedule && b.appointmentSchedule.multiDay)) {
        const prep = capacity && nonNull(capacity.prepCleanupMinutes) ? capacity.prepCleanupMinutes : 0;
        const travel = capacity && nonNull(capacity.travelBufferMinutes) ? capacity.travelBufferMinutes : 0;
        const holdStart = Math.min(start, firstCell !== null ? firstCell : start);
        occupants.push({ ...base, source: 'recorded_duration', startMinutes: holdStart, endMinutes: Math.max(start + recorded + prep + travel, (cellMins[cellMins.length - 1] || start) + 1), serviceMinutes: recorded, durationSource: b.durationSource || null });
        continue;
      }
      const holdStart = firstCell !== null ? firstCell : (start !== null ? start : 0);
      occupants.push({ ...base, source: b ? 'unknown_duration' : 'orphan_hold', startMinutes: holdStart, endMinutes: dayEnd, serviceMinutes: null });
    }
    occupants.sort((x, y) => (x.startMinutes ?? 9999) - (y.startMinutes ?? 9999) || String(x.requestCell).localeCompare(String(y.requestCell)));
    return { ok: true, date: iso, occupants, gridCells: grid, dayEndMinutes: dayEnd, bookings };
  } catch (err) {
    console.warn('[capacity-engine] occupancy_read_failed', err && err.message ? err.message : err);
    return { ok: false, error: 'occupancy_read_failed' };
  }
}

function operationalOccupants(occupancy) {
  return occupancy && occupancy.ok ? occupancy.occupants.filter((o) => OPERATIONAL_COMMITMENTS.has(o.commitment)) : [];
}

/**
 * Request places in one arrival window (the requested start slot).
 * The limit comes from the booking policy when one is active; otherwise it
 * reports the current per-window slot capacity, which is what checkout uses today.
 */
function evaluateRequestCapacity({ occupancy, date, startTime, policy = null, availabilityConfig = null, excludeBookingId = null, now = null }) {
  const time = Schedule.normalizePreferredTime(startTime);
  const parts = availability.isoDateParts(date);
  const out = { decision: 'unavailable', window: time || null, activeRequests: null, limit: null, limitSource: null, requests: [] };
  if (!parts || !time) { out.decision = 'not_schedulable'; return out; }
  const grid = Schedule.slotsForDate(parts.iso, availabilityConfig, now || undefined);
  if (!grid.includes(time)) { out.decision = 'not_schedulable'; return out; }
  const policyLimit = policy && Number.isInteger(policy.maxRequestsPerWindow) && policy.maxRequestsPerWindow >= 1 ? policy.maxRequestsPerWindow : null;
  out.limit = policyLimit !== null ? policyLimit : Schedule.capacityForSlot(parts.iso, time, availabilityConfig, now || new Date());
  out.limitSource = policyLimit !== null ? 'booking_policy' : 'current_slot_capacity';
  if (!occupancy || occupancy.ok !== true) return out;
  const reqs = occupancy.occupants.filter((o) => REQUEST_COMMITMENTS.has(o.commitment)
    && o.requestCell === time
    && (!excludeBookingId || String(o.bookingId) !== String(excludeBookingId)));
  out.activeRequests = reqs.length;
  out.requests = reqs.map((o) => ({ bookingRef: o.bookingRef, commitment: o.commitment, expiresAtMs: o.expiresAtMs || 0 }));
  out.decision = reqs.length < out.limit ? 'request_accepted' : 'request_limit_reached';
  return out;
}

/* ------------------------------------------------------------ evaluation */

function mergeIntervals(list) {
  const sorted = list.filter((i) => i.end > i.start).sort((a, b) => a.start - b.start);
  const out = [];
  for (const i of sorted) {
    const last = out[out.length - 1];
    if (last && i.start <= last.end) last.end = Math.max(last.end, i.end);
    else out.push({ start: i.start, end: i.end });
  }
  return out;
}

/**
 * Capacity decision for one prospective booking. Pure — no I/O.
 *
 * decision:
 *   fits                      the interval is free and inside every limit
 *   conflict                  overlaps an existing occupant
 *   outside_working_hours     starts before / finishes after the approved workday
 *   daily_limit_reached       max daily jobs or service minutes exceeded
 *   incomplete_configuration  a duration or capacity value is not approved
 *   not_schedulable           closed date, start not offered, invalid input
 *   unavailable               occupancy could not be read (never "fits")
 */
function evaluateCapacity({ resolution, interval, occupancy, capacity = null, excludeBookingId = null }) {
  const warnings = [];
  const conflicts = [];
  const result = {
    decision: 'unavailable',
    autoConfirmEligible: false,
    conflicts,
    warnings,
    remaining: null,
    missing: resolution && resolution.missing ? resolution.missing.slice() : [],
  };
  if (!occupancy || occupancy.ok !== true) {
    warnings.push('Existing occupancy could not be read. No capacity is assumed.');
    return result;
  }
  // Only confirmed commitments, offer holds and unreadable holds occupy the
  // team. Pending requests use request capacity, never operational capacity.
  const others = operationalOccupants(occupancy).filter((o) => !excludeBookingId || String(o.bookingId) !== String(excludeBookingId));
  const wd = workdayBounds(capacity);
  const unknown = others.filter((o) => o.source === 'unknown_duration' || o.source === 'orphan_hold');
  if (unknown.length) warnings.push(`${unknown.length} confirmed commitment(s) on this day have no reliable duration and are treated as occupying the rest of the day.`);

  // Remaining capacity of the day (workday if approved, otherwise the grid day).
  const dayStart = wd.start !== null ? wd.start : (occupancy.gridCells.length ? slotMinutes(occupancy.gridCells[0]) : 0);
  const dayEnd = wd.end !== null ? wd.end : occupancy.dayEndMinutes;
  const busy = mergeIntervals(others.map((o) => ({ start: Math.max(o.startMinutes, dayStart), end: Math.min(o.endMinutes, dayEnd) })));
  const busyMinutes = busy.reduce((n, i) => n + (i.end - i.start), 0);
  const jobs = others.length;
  const usedService = others.reduce((n, o) => n + (Number.isFinite(o.serviceMinutes) ? o.serviceMinutes : Math.max(0, Math.min(o.endMinutes, dayEnd) - Math.max(o.startMinutes, dayStart))), 0);
  const freeCells = (occupancy.gridCells || []).filter((cell) => {
    const m = slotMinutes(cell);
    return !busy.some((i) => m >= i.start && m < i.end);
  });
  result.remaining = {
    jobsToday: jobs,
    maxDailyJobs: capacity && nonNull(capacity.maxDailyJobs) ? capacity.maxDailyJobs : null,
    jobsRemaining: capacity && nonNull(capacity.maxDailyJobs) ? Math.max(0, capacity.maxDailyJobs - jobs) : null,
    serviceMinutesBooked: usedService,
    maxDailyServiceMinutes: capacity && nonNull(capacity.maxDailyServiceMinutes) ? capacity.maxDailyServiceMinutes : null,
    serviceMinutesRemaining: capacity && nonNull(capacity.maxDailyServiceMinutes) ? Math.max(0, capacity.maxDailyServiceMinutes - usedService) : null,
    freeTeamMinutes: Math.max(0, (dayEnd - dayStart) - busyMinutes),
    freeStartCells: freeCells,
    dayStartMinutes: dayStart,
    dayEndMinutes: dayEnd,
  };

  if (!interval || !interval.ok) {
    result.decision = 'not_schedulable';
    return result;
  }
  if (interval.issues.includes('date_closed') || interval.issues.includes('start_not_offered')) {
    result.decision = 'not_schedulable';
    return result;
  }
  if (!resolution || resolution.status !== 'complete' || interval.startMinutes === null || interval.occupiedEndMinutes === null) {
    result.decision = 'incomplete_configuration';
    return result;
  }
  for (const o of others) {
    if (o.startMinutes < interval.occupiedEndMinutes && interval.startMinutes < o.endMinutes) {
      conflicts.push({ bookingRef: o.bookingRef, commitment: o.commitment, state: o.state, source: o.source, startMinutes: o.startMinutes, endMinutes: o.endMinutes, start: minutesToLabel(o.startMinutes), end: minutesToLabel(o.endMinutes) });
    }
  }
  if (interval.fitsWorkday === null) {
    result.decision = 'incomplete_configuration';
    result.missing.push({ path: 'capacity.workdayStart/workdayEnd', reason: 'not_approved' });
    return result;
  }
  if (conflicts.length) {
    result.decision = 'conflict';
    warnings.push(`Overlaps ${conflicts.length} existing booking(s) for the single team.`);
  } else if (!interval.fitsWorkday) {
    result.decision = 'outside_working_hours';
    warnings.push('The service does not fit inside the approved working hours.');
  } else if (result.remaining.maxDailyJobs !== null && jobs + 1 > result.remaining.maxDailyJobs) {
    result.decision = 'daily_limit_reached';
    warnings.push('Maximum daily jobs would be exceeded.');
  } else if (result.remaining.maxDailyServiceMinutes !== null && usedService + resolution.serviceMinutes > result.remaining.maxDailyServiceMinutes) {
    result.decision = 'daily_limit_reached';
    warnings.push('Maximum daily service minutes would be exceeded.');
  } else {
    result.decision = 'fits';
  }
  if (interval.arrivalWindowCompatible === false) warnings.push('The operational start is outside the customer arrival window.');
  result.autoConfirmEligible = result.decision === 'fits'
    && resolution.autoConfirmEligible === true
    && interval.arrivalWindowCompatible !== false;
  return result;
}

/* ------------------------------------------------------------ preview API */

async function loadApprovedDocument() {
  const loaded = await SD.loadServiceDurations();
  if (!loaded || !loaded.ok) return { ok: false, error: 'configuration_read_failed' };
  return { ok: true, doc: loaded.doc };
}

/**
 * Full read-only plan for one prospective booking: duration, interval,
 * occupancy and decision. Never writes anything.
 */
async function planBookingCapacity(input = {}, deps = {}) {
  const docResult = deps.doc ? { ok: true, doc: deps.doc } : await loadApprovedDocument();
  const mode = capacityEngineMode(deps.env || process.env);
  if (!docResult.ok) {
    return { ok: false, error: 'configuration_read_failed', decision: 'unavailable', autoConfirmEligible: false, mode: mode.mode, enforcement: false };
  }
  const doc = docResult.doc;
  const approved = approvedSet(doc);
  const capacity = approved ? approved.capacity : null;
  const resolution = resolveOperationalDuration(doc, { vehicles: input.vehicles, date: input.date });
  const interval = planOccupiedInterval({
    date: input.date,
    startTime: input.startTime,
    arrivalWindow: input.arrivalWindow || null,
    resolution,
    availabilityConfig: deps.availabilityConfig || null,
    capacity,
    now: deps.now || null,
  });
  const occupancy = interval.date
    ? await readDayOccupancy(interval.date, { nowMs: deps.nowMs || Date.now(), availabilityConfig: deps.availabilityConfig || null, capacity, store: deps.store || null })
    : { ok: false, error: 'invalid_date' };
  const evaluation = evaluateCapacity({ resolution, interval, occupancy, capacity, excludeBookingId: input.bookingId || null });
  const request = evaluateRequestCapacity({ occupancy, date: input.date, startTime: input.startTime, policy: deps.policy || null, availabilityConfig: deps.availabilityConfig || null, excludeBookingId: input.bookingId || null, now: deps.now || null });
  return {
    ok: true,
    mode: mode.mode,
    enforcement: false,
    engineVersion: ENGINE_VERSION,
    resolution,
    interval: {
      ...interval,
      start: minutesToLabel(interval.startMinutes),
      completion: minutesToLabel(interval.completionMinutes),
      occupiedEnd: minutesToLabel(interval.occupiedEndMinutes),
    },
    occupancy: occupancy.ok
      ? { ok: true, occupants: occupancy.occupants.map(({ bookingId, ...o }) => ({ ...o, start: minutesToLabel(o.startMinutes), end: minutesToLabel(o.endMinutes) })) }
      : { ok: false, error: occupancy.error },
    // Request capacity (pending requests in this arrival window) and
    // confirmed capacity (the team's time) are separate decisions.
    request,
    decision: evaluation.decision,
    autoConfirmEligible: evaluation.autoConfirmEligible,
    conflicts: evaluation.conflicts,
    warnings: evaluation.warnings,
    remaining: evaluation.remaining,
    missing: evaluation.missing,
  };
}

/** Fields a booking records once enforcement is activated (not written in V1). */
function capacityRecordFields(resolution, interval) {
  if (!resolution || resolution.status !== 'complete' || !interval || interval.occupiedEndMinutes === null) return null;
  return {
    appointmentDurationMinutes: resolution.serviceMinutes,
    durationSource: resolution.durationSource,
    durationApprovalVersion: resolution.approvalVersion,
    capacityEngineVersion: ENGINE_VERSION,
    occupiedInterval: {
      date: interval.date,
      startTime: interval.startTime,
      startMinutes: interval.startMinutes,
      completionMinutes: interval.completionMinutes,
      occupiedEndMinutes: interval.occupiedEndMinutes,
      prepCleanupMinutes: resolution.buffers.prepCleanupMinutes,
      travelBufferMinutes: resolution.buffers.travelBufferMinutes,
      cells: interval.cells.slice(),
    },
  };
}

/* ------------------------------------------------------------- locking */

/** In-process lock (tests, local tooling). Not a cross-instance lock. */
function createMemoryLock() {
  const tails = new Map();
  return {
    kind: 'memory',
    async withLock(keys, work) {
      const sorted = [...new Set(keys)].sort();
      const prior = Promise.all(sorted.map((k) => tails.get(k) || Promise.resolve()));
      let release;
      const gate = new Promise((r) => { release = r; });
      const tail = prior.then(() => gate, () => gate);
      for (const k of sorted) tails.set(k, tail);
      await prior.catch(() => {});
      try {
        return await work();
      } finally {
        release();
        for (const k of sorted) if (tails.get(k) === tail) tails.delete(k);
      }
    },
  };
}

/**
 * Cross-instance lock: one Postgres transaction holding a transaction-scoped
 * advisory lock per service date (sorted, so two multi-day plans cannot
 * deadlock). Released on commit, rollback or connection loss.
 * Without Postgres the lock is unavailable and callers fail closed.
 */
/*
 * Bounded wait (production diagnostic 2026-11-30): Prisma's interactive
 * transaction timeout does NOT interrupt a session blocked in
 * pg_advisory_xact_lock (a 1 s timeout waited 2.5 s, until the holder left),
 * and Netlify's function limit does not stop the database waiter either.
 * The bound is enforced by PostgreSQL itself: before each lock the
 * transaction-local `lock_timeout` is set to what remains of ONE cumulative
 * acquisition budget for all dates (monotonic clock). A wait past it fails
 * inside PostgreSQL with SQLSTATE 55P03; the transaction rolls back and every
 * lock taken so far is released. `work` runs only after every lock is held,
 * so a timeout never leaves an application write or a side effect behind.
 *
 * The budget covers lock acquisition only. Pool acquisition (maxWait),
 * transaction start, the work itself and rollback stay bounded by the Prisma
 * transaction options, unchanged.
 */
const LOCK_ACQUIRE_BUDGET_MS = 4000;
const LOCK_TIMEOUT_MIN_MS = 1;
const LOCK_BUSY = 'capacity_lock_busy';

const monotonicMs = () => Number(process.hrtime.bigint()) / 1e6;

/** PostgreSQL lock_timeout (SQLSTATE 55P03) however Prisma, the pg adapter or Accelerate surface it. */
function isLockTimeoutError(err) {
  const seen = new Set();
  const visit = (e, depth) => {
    if (!e || typeof e !== 'object' || depth > 5 || seen.has(e)) return false;
    seen.add(e);
    for (const c of [e.code, e.sqlState, e.originalCode, e.meta && e.meta.code, e.meta && e.meta.sqlState]) {
      if (String(c || '').toUpperCase() === '55P03') return true;
    }
    const msg = String(e.message || '');
    if (/\b55P03\b/.test(msg) || /canceling statement due to lock timeout/i.test(msg)) return true;
    const adapter = e.meta && e.meta.driverAdapterError;
    return visit(e.cause, depth + 1) || visit(adapter, depth + 1) || visit(adapter && adapter.cause, depth + 1);
  };
  return visit(err, 0);
}

function lockBusyError(detail) {
  const err = new Error(LOCK_BUSY);
  err.code = LOCK_BUSY;
  err.retryable = true;
  err.lockWait = detail;
  return err;
}

/**
 * Cross-instance lock: one Postgres transaction holding a transaction-scoped
 * advisory lock per service date (sorted, so two multi-day plans cannot
 * deadlock). Released on commit, rollback or connection loss.
 * Without Postgres the lock is unavailable and callers fail closed.
 * Acquisition is bounded (see above): contention past the budget throws
 * `capacity_lock_busy` before `work` runs.
 */
function createPostgresLock({ prisma = null, timeoutMs = 14000, maxWaitMs = 5000, acquireBudgetMs = LOCK_ACQUIRE_BUDGET_MS, clock = monotonicMs, onAcquired = null } = {}) {
  const budget = Math.max(LOCK_TIMEOUT_MIN_MS, Math.floor(Number(acquireBudgetMs) || LOCK_ACQUIRE_BUDGET_MS));
  return {
    kind: 'postgres',
    acquireBudgetMs: budget,
    async withLock(keys, work) {
      const client = prisma || require('./prisma').tryGetPrisma();
      if (!client) {
        const err = new Error('capacity_lock_unavailable');
        err.code = 'capacity_lock_unavailable';
        throw err;
      }
      const sorted = [...new Set(keys)].sort();
      return client.$transaction(async (tx) => {
        const started = clock();
        const detail = (reason, acquired) => ({ reason, acquired, keys: sorted.length, elapsedMs: Math.round(clock() - started), budgetMs: budget });
        let acquired = 0;
        let previous = null;
        for (const key of sorted) {
          const remaining = Math.floor(budget - (clock() - started));
          // remaining >= 1 ms here, so lock_timeout is never set to 0 (= unlimited).
          if (remaining < LOCK_TIMEOUT_MIN_MS) throw lockBusyError(detail('budget_exhausted', acquired));
          try {
            // set_config(name, value, true) == SET LOCAL: this transaction only, parameterized.
            if (previous === null) {
              // First lock: capture the value in force (role / database / session
              // default) in the SAME round trip, before overriding it. The
              // MATERIALIZED CTE is evaluated before the outer set_config.
              const rows = await tx.$queryRawUnsafe(
                "WITH prev AS MATERIALIZED (SELECT current_setting('lock_timeout') AS v) SELECT prev.v AS previous, set_config('lock_timeout', $1, true) AS applied FROM prev",
                `${remaining}ms`,
              );
              previous = String((rows && rows[0] && rows[0].previous) || '0');
            } else {
              await tx.$queryRawUnsafe("SELECT set_config('lock_timeout', $1, true) AS lock_timeout", `${remaining}ms`);
            }
            await tx.$queryRawUnsafe('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))::text AS lock_acquired', `${LOCK_PREFIX}${key}`);
          } catch (err) {
            if (isLockTimeoutError(err)) {
              const busy = lockBusyError({ ...detail('lock_timeout', acquired), sqlState: '55P03' });
              busy.cause = err;
              throw busy;
            }
            throw err;
          }
          acquired += 1;
        }
        // The work after acquisition is not part of the acquisition budget:
        // restore exactly the value that was in force before (not a blanket 0),
        // so a role- or database-level lock_timeout policy still applies to it.
        if (previous !== null) await tx.$queryRawUnsafe("SELECT set_config('lock_timeout', $1, true) AS lock_timeout", previous);
        if (typeof onAcquired === 'function') onAcquired(detail('acquired', acquired));
        return work();
      }, { maxWait: maxWaitMs, timeout: timeoutMs });
    },
  };
}

/* ------------------------------------------------------ atomic reservation */

async function writeKey(store, key, value, written) {
  await store.setJSON(key, value);
  written.push(key);
}

async function deleteQuietly(store, keys) {
  for (const key of keys) {
    try { await store.delete(key); } catch { /* left for reconciliation; fail-closed occupancy */ }
  }
}

async function ownKeysOn(store, date, bookingId) {
  const keys = await listKeys(store, `${date}/`);
  return keys.map(SlotIndex.parseSlotIndexKey).filter((e) => e && String(e.bookingId) === String(bookingId));
}

async function ownRequestKeysOn(store, date, bookingId) {
  const keys = await listKeys(store, `${REQUEST_PREFIX}${date}/`);
  return keys.map(parseRequestKey).filter((e) => e && String(e.bookingId) === String(bookingId));
}

function lockFailure(err, bookingId, op) {
  if (err && err.code === LOCK_BUSY) {
    console.warn(`[capacity-engine] ${op}_lock_busy`, { bookingRef: bookingRef(bookingId), ...(err.lockWait || {}) });
    return { ok: false, error: 'capacity_lock_unavailable', reason: LOCK_BUSY, retryable: true };
  }
  if (!(err && err.code === 'capacity_lock_unavailable')) {
    console.warn(`[capacity-engine] ${op}_failed`, { bookingRef: bookingRef(bookingId), message: err && err.message });
  }
  return { ok: false, error: 'capacity_lock_unavailable' };
}

/**
 * REQUEST capacity: take one request place in the requested arrival window
 * under the day lock. Counts active requests and checkout holds in that
 * window (never confirmed work) against the policy limit. Idempotent per
 * booking; a checkout hold converts to a request without a second place.
 * Writes only the request ledger, never the slot index.
 */
async function reserveRequestSlot({ booking, input, policy = null, state = COMMITMENT.REQUESTED, expiresAtMs = 0, nowMs = Date.now(), lock, deps = {} }) {
  const bookingId = String((booking && (booking.id || booking.bookingId)) || '').trim();
  if (!bookingId) return { ok: false, error: 'missing_booking_id' };
  if (!REQUEST_STATES.has(state)) return { ok: false, error: 'invalid_request_state' };
  if (!lock || typeof lock.withLock !== 'function') return { ok: false, error: 'capacity_lock_unavailable' };
  const date = availability.isoDateParts(input && input.date);
  const slotTime = Schedule.normalizePreferredTime(input && input.startTime);
  if (!date || !slotTime) return { ok: false, error: 'invalid_date' };
  try {
    return await lock.withLock([date.iso], async () => {
      const store = deps.store || await strongIndexStore();
      const occupancy = await readDayOccupancy(date.iso, { nowMs, availabilityConfig: deps.availabilityConfig || null, store });
      if (!occupancy.ok) return { ok: false, error: 'occupancy_read_failed' };
      const own = await ownRequestKeysOn(store, date.iso, bookingId);
      const wanted = requestKey({ date: date.iso, slotTime, state, expiresAtMs: state === COMMITMENT.CHECKOUT_HOLD ? expiresAtMs : (expiresAtMs || 0), bookingId });
      if (own.some((e) => e.key === wanted)) {
        return { ok: true, idempotent: true, key: wanted };
      }
      const req = evaluateRequestCapacity({ occupancy, date: date.iso, startTime: slotTime, policy, availabilityConfig: deps.availabilityConfig || null, excludeBookingId: bookingId, now: deps.now || null });
      if (req.decision === 'not_schedulable') return { ok: false, error: 'request_not_schedulable' };
      if (req.decision !== 'request_accepted') return { ok: false, error: 'request_limit_reached', activeRequests: req.activeRequests, limit: req.limit };
      const written = [];
      try {
        await writeKey(store, wanted, { bookingId, state, slotTime, writtenAt: new Date(nowMs).toISOString() }, written);
      } catch (err) {
        await deleteQuietly(store, written);
        return { ok: false, error: 'partial_reservation_rejected' };
      }
      await deleteQuietly(store, own.map((e) => e.key).filter((k) => k !== wanted));
      const verify = await ownRequestKeysOn(store, date.iso, bookingId);
      if (!verify.some((e) => e.key === wanted)) return { ok: false, error: 'occupancy_incomplete' };
      return { ok: true, idempotent: false, key: wanted, activeRequests: req.activeRequests + 1, limit: req.limit, limitSource: req.limitSource };
    });
  } catch (err) {
    return lockFailure(err, bookingId, 'request');
  }
}

/** Decline / expiry / cancellation of a request: frees its request place. Idempotent. */
async function releaseRequestSlot({ bookingId, dates, lock, deps = {} }) {
  const id = String(bookingId || '').trim();
  if (!id) return { ok: false, error: 'missing_booking_id' };
  if (!lock || typeof lock.withLock !== 'function') return { ok: false, error: 'capacity_lock_unavailable' };
  const isoDates = [...new Set((dates || []).map((d) => availability.isoDateParts(d)).filter(Boolean).map((p) => p.iso))];
  try {
    return await lock.withLock(isoDates, async () => {
      const store = deps.store || await strongIndexStore();
      let released = 0;
      for (const iso of isoDates) {
        for (const e of await ownRequestKeysOn(store, iso, id)) { await store.delete(e.key); released += 1; }
        if ((await ownRequestKeysOn(store, iso, id)).length) return { ok: false, error: 'occupancy_incomplete' };
      }
      return { ok: true, released };
    });
  } catch (err) {
    return lockFailure(err, id, 'request_release');
  }
}

/**
 * CONFIRMED capacity: atomically reserve the operational interval of a
 * booking being confirmed (commitment `confirmed`) or of an alternative time
 * offered to the customer (commitment `offer_hold`, expiring). Re-resolves
 * the duration from the CURRENT approved configuration and refuses when it
 * changed since the preview. Confirming also frees the booking's request
 * place on that date, so it is never counted twice.
 */
async function reserveConfirmedInterval({ booking, input, expected = null, commitment = COMMITMENT.CONFIRMED, expiresAtMs = 0, keepRequestPlaces = false, nowMs = Date.now(), lock, deps = {} }) {
  const bookingId = String((booking && (booking.id || booking.bookingId)) || '').trim();
  if (!bookingId) return { ok: false, error: 'missing_booking_id' };
  if (commitment !== COMMITMENT.CONFIRMED && commitment !== COMMITMENT.OFFER_HOLD) return { ok: false, error: 'invalid_commitment' };
  if (commitment === COMMITMENT.OFFER_HOLD && !(expiresAtMs > nowMs)) return { ok: false, error: 'offer_hold_requires_expiry' };
  if (!lock || typeof lock.withLock !== 'function') return { ok: false, error: 'capacity_lock_unavailable' };
  const date = availability.isoDateParts(input && input.date);
  if (!date) return { ok: false, error: 'invalid_date' };
  const state = commitment === COMMITMENT.OFFER_HOLD ? SlotIndex.STATE_DRAFT : SlotIndex.STATE_BOOKED;
  try {
    return await lock.withLock([date.iso], async () => {
      const plan = await planBookingCapacity({ ...input, bookingId }, { ...deps, nowMs });
      if (!plan.ok) return { ok: false, error: plan.error || 'configuration_read_failed' };
      if (expected && (expected.approvalVersion !== plan.resolution.approvalVersion || expected.configFingerprint !== plan.resolution.configFingerprint)) {
        return { ok: false, error: 'capacity_config_changed' };
      }
      if (plan.occupancy.ok !== true) return { ok: false, error: 'occupancy_read_failed' };
      if (plan.decision !== 'fits') return { ok: false, error: plan.decision === 'conflict' ? 'capacity_conflict' : `capacity_${plan.decision}` };
      const store = deps.store || await strongIndexStore();
      const fields = capacityRecordFields(plan.resolution, plan.interval);
      const wantedKeys = plan.interval.cells.map((slotTime) => SlotIndex.slotIndexKey({ slotDate: date.iso, slotTime, state, expiresAtMs: state === SlotIndex.STATE_DRAFT ? expiresAtMs : 0, bookingId }));
      const existing = await ownKeysOn(store, date.iso, bookingId);
      const existingKeys = new Set(existing.map((e) => e.key));
      const recKey = recordKey(date.iso, bookingId);
      const prevRecord = await store.get(recKey, { type: 'json' });
      // keepRequestPlaces: an offer acceptance keeps the request place until the
      // booking itself is confirmed, so a later failure can return to pending.
      const ownRequests = commitment === COMMITMENT.CONFIRMED && !keepRequestPlaces ? await ownRequestKeysOn(store, date.iso, bookingId) : [];
      if (prevRecord && prevRecord.commitment === commitment && wantedKeys.every((k) => existingKeys.has(k)) && !ownRequests.length
        && prevRecord.startMinutes === fields.occupiedInterval.startMinutes && prevRecord.occupiedEndMinutes === fields.occupiedInterval.occupiedEndMinutes) {
        return { ok: true, idempotent: true, record: prevRecord, fields };
      }
      const record = {
        bookingId,
        commitment,
        state,
        date: date.iso,
        startMinutes: fields.occupiedInterval.startMinutes,
        completionMinutes: fields.occupiedInterval.completionMinutes,
        occupiedEndMinutes: fields.occupiedInterval.occupiedEndMinutes,
        serviceMinutes: fields.appointmentDurationMinutes,
        approvalVersion: fields.durationApprovalVersion,
        configFingerprint: plan.resolution.configFingerprint,
        cells: fields.occupiedInterval.cells,
        engineVersion: ENGINE_VERSION,
        expiresAtMs: state === SlotIndex.STATE_DRAFT ? expiresAtMs : 0,
        writtenAt: new Date(nowMs).toISOString(),
      };
      const written = [];
      try {
        for (const key of wantedKeys) if (!existingKeys.has(key)) await writeKey(store, key, 1, written);
        await store.setJSON(recKey, record);
      } catch (err) {
        await deleteQuietly(store, written);
        if (prevRecord) { try { await store.setJSON(recKey, prevRecord); } catch { /* fail closed */ } }
        console.warn('[capacity-engine] reserve_rolled_back', { bookingRef: bookingRef(bookingId), message: err && err.message });
        return { ok: false, error: 'partial_reservation_rejected' };
      }
      // Drop this booking's keys the new interval no longer needs (offer hold →
      // confirmed, a shorter span after a config change), and its request place.
      const wanted = new Set(wantedKeys);
      await deleteQuietly(store, existing.map((e) => e.key).filter((k) => !wanted.has(k)));
      await deleteQuietly(store, ownRequests.map((e) => e.key));
      const verify = await ownKeysOn(store, date.iso, bookingId);
      const have = new Set(verify.map((e) => e.key));
      if (!wantedKeys.every((k) => have.has(k))) {
        await deleteQuietly(store, written);
        return { ok: false, error: 'occupancy_incomplete' };
      }
      return { ok: true, idempotent: false, record, fields };
    });
  } catch (err) {
    return lockFailure(err, bookingId, 'reserve');
  }
}

/** Cancellation: remove this booking's interval keys, record and request places. Idempotent. */
async function releaseCapacityInterval({ bookingId, dates, lock, deps = {} }) {
  const id = String(bookingId || '').trim();
  if (!id) return { ok: false, error: 'missing_booking_id' };
  if (!lock || typeof lock.withLock !== 'function') return { ok: false, error: 'capacity_lock_unavailable' };
  const isoDates = [...new Set((dates || []).map((d) => availability.isoDateParts(d)).filter(Boolean).map((p) => p.iso))];
  try {
    return await lock.withLock(isoDates, async () => {
      const store = deps.store || await strongIndexStore();
      let released = 0;
      for (const iso of isoDates) {
        for (const e of await ownKeysOn(store, iso, id)) { await store.delete(e.key); released += 1; }
        for (const e of await ownRequestKeysOn(store, iso, id)) { await store.delete(e.key); released += 1; }
        await store.delete(recordKey(iso, id));
        if ((await ownKeysOn(store, iso, id)).length || (await ownRequestKeysOn(store, iso, id)).length) return { ok: false, error: 'occupancy_incomplete' };
      }
      return { ok: true, released };
    });
  } catch (err) {
    return lockFailure(err, id, 'release');
  }
}

/**
 * Compensation after a failed confirmation: remove this booking's confirmed
 * (or offer-hold) interval keys and engine record on that date. Request places
 * stay, so the booking returns to a consistent pending request. Idempotent.
 */
async function rollbackConfirmedInterval({ bookingId, date, lock, deps = {} }) {
  const id = String(bookingId || '').trim();
  const d = availability.isoDateParts(date);
  if (!id) return { ok: false, error: 'missing_booking_id' };
  if (!d) return { ok: false, error: 'invalid_date' };
  if (!lock || typeof lock.withLock !== 'function') return { ok: false, error: 'capacity_lock_unavailable' };
  try {
    return await lock.withLock([d.iso], async () => {
      const store = deps.store || await strongIndexStore();
      const own = await ownKeysOn(store, d.iso, id);
      for (const e of own) await store.delete(e.key);
      await store.delete(recordKey(d.iso, id));
      if ((await ownKeysOn(store, d.iso, id)).length) return { ok: false, error: 'occupancy_incomplete' };
      return { ok: true, released: own.length };
    });
  } catch (err) {
    return lockFailure(err, id, 'rollback');
  }
}

/**
 * After a confirmation at a new time succeeded: free the original request
 * place exactly once (and, on another date, the booking's old index keys and
 * record there). Idempotent.
 */
async function finalizeRequestOrigin({ bookingId, originalDate, newDate, lock, deps = {} }) {
  const id = String(bookingId || '').trim();
  const o = availability.isoDateParts(originalDate);
  const n = availability.isoDateParts(newDate);
  if (!id) return { ok: false, error: 'missing_booking_id' };
  if (!o || !n) return { ok: false, error: 'invalid_date' };
  if (!lock || typeof lock.withLock !== 'function') return { ok: false, error: 'capacity_lock_unavailable' };
  try {
    return await lock.withLock([o.iso, n.iso], async () => {
      const store = deps.store || await strongIndexStore();
      let released = 0;
      for (const e of await ownRequestKeysOn(store, o.iso, id)) { await store.delete(e.key); released += 1; }
      if (o.iso !== n.iso) {
        for (const e of await ownKeysOn(store, o.iso, id)) { await store.delete(e.key); released += 1; }
        await store.delete(recordKey(o.iso, id));
      }
      return { ok: true, released };
    });
  } catch (err) {
    return lockFailure(err, id, 'finalize_request');
  }
}

/**
 * Withdrawn / declined / expired alternative offer: remove ONLY this booking's
 * offer-hold keys and record on the offered date. Its request place and any
 * confirmed occupancy stay untouched. Idempotent.
 */
async function releaseOfferHold({ bookingId, date, lock, deps = {} }) {
  const id = String(bookingId || '').trim();
  const d = availability.isoDateParts(date);
  if (!id) return { ok: false, error: 'missing_booking_id' };
  if (!d) return { ok: false, error: 'invalid_date' };
  if (!lock || typeof lock.withLock !== 'function') return { ok: false, error: 'capacity_lock_unavailable' };
  try {
    return await lock.withLock([d.iso], async () => {
      const store = deps.store || await strongIndexStore();
      const rec = await store.get(recordKey(d.iso, id), { type: 'json' });
      if (rec && rec.commitment && rec.commitment !== COMMITMENT.OFFER_HOLD) return { ok: true, released: 0, kept: rec.commitment };
      const holds = (await ownKeysOn(store, d.iso, id)).filter((e) => e.state === SlotIndex.STATE_DRAFT);
      for (const e of holds) await store.delete(e.key);
      if (rec) await store.delete(recordKey(d.iso, id));
      return { ok: true, released: holds.length };
    });
  } catch (err) {
    return lockFailure(err, id, 'offer_release');
  }
}

/**
 * Reschedule a confirmed commitment, or accept an alternative offer on another
 * date: reserve the new interval first (the old one is excluded as the same
 * booking), then drop the old keys, record and request place. A failure keeps
 * the old occupancy.
 */
async function relocateCapacityInterval({ booking, previousDate, input, expected = null, nowMs = Date.now(), lock, deps = {} }) {
  const id = String((booking && (booking.id || booking.bookingId)) || '').trim();
  const prev = availability.isoDateParts(previousDate);
  const next = availability.isoDateParts(input && input.date);
  if (!id) return { ok: false, error: 'missing_booking_id' };
  if (!prev || !next) return { ok: false, error: 'invalid_date' };
  if (!lock || typeof lock.withLock !== 'function') return { ok: false, error: 'capacity_lock_unavailable' };
  if (prev.iso === next.iso) {
    return reserveConfirmedInterval({ booking, input, expected, nowMs, lock, deps });
  }
  const nested = { withLock: (keys, work) => work() };
  try {
    return await lock.withLock([prev.iso, next.iso], async () => {
      const reserved = await reserveConfirmedInterval({ booking, input, expected, nowMs, lock: nested, deps });
      if (!reserved.ok) return reserved;
      const store = deps.store || await strongIndexStore();
      const old = await ownKeysOn(store, prev.iso, id);
      await deleteQuietly(store, old.map((e) => e.key));
      await deleteQuietly(store, (await ownRequestKeysOn(store, prev.iso, id)).map((e) => e.key));
      await deleteQuietly(store, [recordKey(prev.iso, id)]);
      return { ...reserved, releasedPrevious: old.length };
    });
  } catch (err) {
    return lockFailure(err, id, 'relocate');
  }
}

/* ------------------------------------------------------- confirmed schedule */

/**
 * Operational view of one day: confirmed commitments and offer holds with
 * their intervals and buffers, conflicts between them, and remaining team
 * capacity. Pending requests are counted, never shown as commitments.
 */
function buildConfirmedSchedule(occupancy, { capacity = null } = {}) {
  if (!occupancy || occupancy.ok !== true) return { ok: false, error: occupancy ? occupancy.error : 'occupancy_read_failed' };
  const ops = operationalOccupants(occupancy);
  const prep = capacity && nonNull(capacity.prepCleanupMinutes) ? capacity.prepCleanupMinutes : null;
  const travel = capacity && nonNull(capacity.travelBufferMinutes) ? capacity.travelBufferMinutes : null;
  const items = ops.map((o) => ({
    bookingRef: o.bookingRef,
    bookingId: o.bookingId,
    commitment: o.commitment,
    source: o.source,
    startMinutes: o.startMinutes,
    endMinutes: o.endMinutes,
    start: minutesToLabel(o.startMinutes),
    occupiedEnd: minutesToLabel(o.endMinutes),
    serviceMinutes: Number.isFinite(o.serviceMinutes) ? o.serviceMinutes : null,
    buffers: { prepCleanupMinutes: prep, travelBufferMinutes: travel },
    completion: Number.isFinite(o.serviceMinutes) && prep !== null ? minutesToLabel(o.startMinutes + o.serviceMinutes + prep) : null,
    expiresAtMs: o.commitment === COMMITMENT.OFFER_HOLD ? o.expiresAtMs : 0,
    durationReliable: o.source === 'engine_record' || o.source === 'recorded_duration' || o.source === 'duration_snapshot',
  }));
  const conflicts = [];
  for (let i = 0; i < items.length; i += 1) {
    for (let j = i + 1; j < items.length; j += 1) {
      const a = items[i];
      const b = items[j];
      if (a.startMinutes < b.endMinutes && b.startMinutes < a.endMinutes) conflicts.push({ a: a.bookingRef, b: b.bookingRef, from: minutesToLabel(Math.max(a.startMinutes, b.startMinutes)), to: minutesToLabel(Math.min(a.endMinutes, b.endMinutes)) });
    }
  }
  const remaining = evaluateCapacity({ resolution: null, interval: null, occupancy, capacity }).remaining;
  const pendingRequests = occupancy.occupants.filter((o) => REQUEST_COMMITMENTS.has(o.commitment) && o.commitment !== COMMITMENT.UNKNOWN).length;
  return {
    ok: true,
    contractVersion: 1,
    date: occupancy.date,
    confirmed: items.filter((x) => x.commitment === COMMITMENT.CONFIRMED || x.commitment === COMMITMENT.UNKNOWN),
    offerHolds: items.filter((x) => x.commitment === COMMITMENT.OFFER_HOLD),
    conflicts,
    remaining,
    pendingRequestsNotShown: pendingRequests,
  };
}

/* ------------------------------------------------------- shadow evaluation */

function bookingInput(booking) {
  const service = booking && booking.service && Array.isArray(booking.service.vehicles) ? booking.service.vehicles : null;
  const vehicles = service && service.length ? service : (Array.isArray(booking && booking.vehicles) ? booking.vehicles : []);
  return {
    bookingId: booking && (booking.id || booking.bookingId),
    date: booking && booking.preferredDate,
    startTime: booking && booking.preferredTime,
    arrivalWindow: booking && booking.preferredArrivalWindow ? booking.preferredArrivalWindow : null,
    vehicles: vehicles.map((v) => ({ ...v, appointmentDurationMinutes: v.appointmentDurationMinutes || (booking && booking.appointmentDurationMinutes) })),
  };
}

/**
 * Evaluation-only hook for booking paths. Returns immediately when the gate
 * is off. In `evaluate` mode it computes the decision the engine WOULD make,
 * logs a PII-free summary and returns it. It never throws, never writes and
 * never changes the booking or its response.
 */
async function shadowEvaluateBooking(booking, deps = {}) {
  const mode = capacityEngineMode(deps.env || process.env);
  if (mode.mode !== MODES.EVALUATE) return { evaluated: false, mode: mode.mode };
  const budgetMs = Number(deps.budgetMs) > 0 ? Number(deps.budgetMs) : 1500;
  try {
    const work = planBookingCapacity(bookingInput(booking), deps);
    const timeout = new Promise((resolve) => setTimeout(() => resolve({ ok: false, error: 'evaluation_timeout' }), budgetMs));
    const plan = await Promise.race([work, timeout]);
    const summary = {
      bookingRef: bookingRef(booking && (booking.id || booking.bookingId)),
      decision: plan.ok ? plan.decision : 'unavailable',
      requestDecision: plan.ok ? plan.request.decision : 'unavailable',
      activeRequests: plan.ok ? plan.request.activeRequests : null,
      requestLimit: plan.ok ? plan.request.limit : null,
      error: plan.ok ? null : plan.error,
      autoConfirmEligible: !!(plan.ok && plan.autoConfirmEligible),
      durationStatus: plan.ok ? plan.resolution.status : null,
      durationSource: plan.ok ? plan.resolution.durationSource : null,
      occupiedMinutes: plan.ok ? plan.resolution.occupiedMinutes : null,
      conflicts: plan.ok ? plan.conflicts.length : null,
      missing: plan.ok ? plan.missing.length : null,
    };
    console.log('[capacity-engine] shadow_evaluation', summary);
    return { evaluated: true, mode: mode.mode, summary };
  } catch (err) {
    console.warn('[capacity-engine] shadow_evaluation_failed', err && err.message ? err.message : err);
    return { evaluated: false, mode: mode.mode, error: 'evaluation_failed' };
  }
}

/* ------------------------------------------------------- admin action */

const CAPACITY_ACTIONS = Object.freeze(['preview_capacity', 'preview_request_groups', 'preview_confirmed_schedule', 'preview_alternative_times']);

/** ops-settings action: read-only capacity preview. Auth and origin are checked by the caller. */
async function capacityAction(action, body = {}, deps = {}) {
  if (!CAPACITY_ACTIONS.includes(action)) return { statusCode: 400, body: { ok: false, error: 'unknown_action' } };
  const vehicles = (Array.isArray(body.vehicles) ? body.vehicles : []).slice(0, 6).map((v) => ({
    cat: 'cars',
    pkgId: String(v && v.packageId || ''),
    tierKey: String(v && v.classId || ''),
    addons: (Array.isArray(v && v.addons) ? v.addons : []).slice(0, 40).map((a) => ({ id: String(a && a.id || ''), qty: Number(a && a.qty) || 1 })),
  }));
  let availabilityConfig = null;
  try {
    const loaded = await (deps.loadAvailability || require('./ops-config').loadOperationalAvailability)();
    if (!loaded || !loaded.ok) throw new Error('availability_unavailable');
    availabilityConfig = loaded.config;
  } catch {
    return { statusCode: 503, body: { ok: false, error: 'availability_read_failed', userMessage: 'Availability could not be read. No capacity is assumed.' } };
  }
  if (action === 'preview_alternative_times') {
    const id = String(body.bookingId || '').trim();
    if (!id) return { statusCode: 400, body: { ok: false, error: 'missing_booking_id' } };
    let booking = null;
    try {
      const found = await readBookingsForOccupancy([id]);
      booking = found.get(normalizeId(id)) || found.get(id) || null;
    } catch {
      return { statusCode: 503, body: { ok: false, error: 'booking_read_failed' } };
    }
    if (!booking) return { statusCode: 404, body: { ok: false, error: 'booking_not_found' } };
    if (commitmentOfBooking(booking) !== COMMITMENT.REQUESTED) return { statusCode: 409, body: { ok: false, error: 'booking_not_pending', userMessage: 'Alternatives are proposed only for pending requests. A confirmed appointment moves only with the customer consent flow.' } };
    const Offers = require('./appointment-offers');
    const found = await Offers.findCompatibleAlternatives({ booking, from: String(body.from || ''), days: Number(body.days) || 3 }, { ...deps, availabilityConfig });
    if (!found.ok) return { statusCode: found.error === 'invalid_input' ? 400 : 503, body: { ok: false, error: found.error } };
    return { statusCode: 200, body: { ok: true, bookingRef: bookingRef(id), alternatives: found.alternatives, offersActive: false } };
  }
  if (action === 'preview_request_groups' || action === 'preview_confirmed_schedule') {
    const Groups = require('./booking-request-groups');
    let approvedPolicy = null;
    if (action === 'preview_request_groups') {
      try {
        const p = await require('./booking-policy').approvedRequestPolicy();
        approvedPolicy = p && p.ok ? p.policy : null;
      } catch { approvedPolicy = null; }
    }
    const result = action === 'preview_request_groups'
      ? await Groups.loadRequestGroups({ from: String(body.from || ''), days: Number(body.days) || 7, sort: String(body.sort || Groups.DEFAULT_SORT), direction: body.direction === 'asc' || body.direction === 'desc' ? body.direction : null }, { ...deps, availabilityConfig, approvedPolicy })
      : await Groups.loadConfirmedSchedule({ date: String(body.date || '') }, { ...deps, availabilityConfig });
    if (!result.ok) {
      const status = result.error === 'invalid_date' ? 400 : 503;
      return { statusCode: status, body: { ok: false, error: result.error, userMessage: status === 400 ? 'Choose a valid date.' : 'Bookings could not be read. Nothing is shown rather than a partial list.' } };
    }
    return { statusCode: 200, body: { ok: true, view: result } };
  }
  const plan = await planBookingCapacity({
    date: String(body.date || ''),
    startTime: String(body.startTime || ''),
    arrivalWindow: body.arrivalWindow ? String(body.arrivalWindow) : null,
    vehicles,
  }, { ...deps, availabilityConfig });
  if (!plan.ok) return { statusCode: 503, body: { ok: false, error: plan.error, userMessage: 'Durations could not be read. No capacity is assumed.' } };
  return { statusCode: 200, body: { ok: true, preview: plan } };
}

module.exports = {
  ENGINE_VERSION,
  MODE_ENV,
  MODES,
  ENFORCEMENT_AVAILABLE,
  RECORD_PREFIX,
  CAPACITY_ACTIONS,
  capacityEngineMode,
  isCapacityEnforcementActive,
  resolveOperationalDuration,
  planOccupiedInterval,
  readDayOccupancy,
  evaluateCapacity,
  planBookingCapacity,
  capacityRecordFields,
  createMemoryLock,
  createPostgresLock,
  isLockTimeoutError,
  LOCK_ACQUIRE_BUDGET_MS,
  LOCK_BUSY,
  LOCK_PREFIX,
  COMMITMENT,
  REQUEST_PREFIX,
  commitmentOfBooking,
  evaluateRequestCapacity,
  reserveRequestSlot,
  releaseRequestSlot,
  reserveConfirmedInterval,
  buildConfirmedSchedule,
  releaseOfferHold,
  rollbackConfirmedInterval,
  finalizeRequestOrigin,
  APPROVED_POLICY_DECISIONS,
  policyFromDecisions,
  requestKey,
  releaseCapacityInterval,
  relocateCapacityInterval,
  shadowEvaluateBooking,
  capacityAction,
  configFingerprint,
  minutesToLabel,
  recordKey,
  setCapacityStoreOverride,
  setCapacityBookingReaderOverride,
  strongIndexStore,
  listKeys,
  readBookingsForOccupancy,
};
