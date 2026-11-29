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
    const per = addonRowMinutes(row, classId);
    if (!nonNull(per)) {
      out.missing.push({ path: `addons.${id}`, reason: 'not_approved' });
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
  const { getStore } = await import('@netlify/blobs');
  const opts = { name: SlotIndex.SLOT_INDEX_STORE, consistency: 'strong' };
  const inFunction = !!(process.env.NETLIFY || process.env.AWS_LAMBDA_FUNCTION_NAME);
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

/**
 * Everything occupying `date`, from the slot index (authoritative for WHO
 * holds the day) plus interval records and booking records (for HOW LONG).
 *
 * Occupant sources:
 *   engine_record           interval written by the engine (exact)
 *   recorded_duration       booking's own appointmentDurationMinutes (+ current buffers)
 *   unknown_duration        no reliable duration: occupies until end of day
 *   orphan_hold             index entry without a readable booking: until end of day
 *
 * Any read failure returns ok:false. A failed read never creates capacity.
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
    for (const e of entries) {
      const id = String(e.bookingId);
      if (!byId.has(id)) byId.set(id, { bookingId: id, state: e.state, cells: [], expiresAtMs: e.expiresAtMs });
      const row = byId.get(id);
      row.cells.push(e.slotTime);
      if (e.state === SlotIndex.STATE_BOOKED) { row.state = SlotIndex.STATE_BOOKED; row.expiresAtMs = 0; }
    }
    const recordKeys = await listKeys(s, `${RECORD_PREFIX}${iso}/`);
    const records = new Map();
    for (const key of recordKeys) {
      const rec = await s.get(key, { type: 'json' });
      if (rec && rec.bookingId) records.set(String(rec.bookingId), rec);
    }
    const unknownIds = [...byId.keys()].filter((id) => !records.has(id));
    const bookings = unknownIds.length ? await readBookingsForOccupancy(unknownIds) : new Map();

    const grid = Schedule.slotsForDate(iso, availabilityConfig);
    const dayEnd = dayEndMinutes(grid, capacity);
    const occupants = [];
    for (const row of byId.values()) {
      const cellMins = row.cells.map(slotMinutes).filter((m) => m !== null).sort((a, b) => a - b);
      const firstCell = cellMins.length ? cellMins[0] : null;
      const rec = records.get(row.bookingId);
      const base = { bookingId: row.bookingId, bookingRef: bookingRef(row.bookingId), state: row.state, cells: row.cells.slice(), expiresAtMs: row.expiresAtMs || 0 };
      if (rec && Number.isFinite(rec.startMinutes) && Number.isFinite(rec.occupiedEndMinutes)) {
        occupants.push({ ...base, source: 'engine_record', startMinutes: rec.startMinutes, endMinutes: rec.occupiedEndMinutes, serviceMinutes: rec.serviceMinutes, approvalVersion: rec.approvalVersion || null });
        continue;
      }
      const b = bookings.get(normalizeId(row.bookingId)) || bookings.get(row.bookingId) || null;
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
    occupants.sort((a, b) => a.startMinutes - b.startMinutes);
    return { ok: true, date: iso, occupants, gridCells: grid, dayEndMinutes: dayEnd };
  } catch (err) {
    console.warn('[capacity-engine] occupancy_read_failed', err && err.message ? err.message : err);
    return { ok: false, error: 'occupancy_read_failed' };
  }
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
  const others = occupancy.occupants.filter((o) => !excludeBookingId || String(o.bookingId) !== String(excludeBookingId));
  const wd = workdayBounds(capacity);
  const unknown = others.filter((o) => o.source === 'unknown_duration' || o.source === 'orphan_hold');
  if (unknown.length) warnings.push(`${unknown.length} booking(s) on this day have no reliable duration and are treated as occupying the rest of the day.`);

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
      conflicts.push({ bookingRef: o.bookingRef, state: o.state, source: o.source, startMinutes: o.startMinutes, endMinutes: o.endMinutes, start: minutesToLabel(o.startMinutes), end: minutesToLabel(o.endMinutes) });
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
function createPostgresLock({ prisma = null, timeoutMs = 14000, maxWaitMs = 5000 } = {}) {
  return {
    kind: 'postgres',
    async withLock(keys, work) {
      const client = prisma || require('./prisma').tryGetPrisma();
      if (!client) {
        const err = new Error('capacity_lock_unavailable');
        err.code = 'capacity_lock_unavailable';
        throw err;
      }
      const sorted = [...new Set(keys)].sort();
      return client.$transaction(async (tx) => {
        for (const key of sorted) {
          await tx.$queryRawUnsafe('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))::text AS lock_acquired', `${LOCK_PREFIX}${key}`);
        }
        return work();
      }, { maxWait: maxWaitMs, timeout: timeoutMs });
    },
  };
}

/* ------------------------------------------------------ atomic reservation */

function planDates(plan) {
  return plan && plan.interval && plan.interval.date ? [plan.interval.date] : [];
}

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

/**
 * Atomically reserve the occupied interval of `booking` (state booked or
 * draft) under the day lock. Re-resolves the duration from the CURRENT
 * approved configuration and refuses when it changed since the preview.
 *
 * @returns {Promise<{ok:true, idempotent?:boolean, record:object} | {ok:false, error:string}>}
 */
async function reserveCapacityInterval({ booking, input, expected = null, state = SlotIndex.STATE_BOOKED, expiresAtMs = 0, nowMs = Date.now(), lock, deps = {} }) {
  const bookingId = String((booking && (booking.id || booking.bookingId)) || '').trim();
  if (!bookingId) return { ok: false, error: 'missing_booking_id' };
  if (!lock || typeof lock.withLock !== 'function') return { ok: false, error: 'capacity_lock_unavailable' };
  const date = availability.isoDateParts(input && input.date);
  if (!date) return { ok: false, error: 'invalid_date' };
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
      if (prevRecord && prevRecord.state === state && wantedKeys.every((k) => existingKeys.has(k))
        && prevRecord.startMinutes === fields.occupiedInterval.startMinutes && prevRecord.occupiedEndMinutes === fields.occupiedInterval.occupiedEndMinutes) {
        return { ok: true, idempotent: true, record: prevRecord, fields };
      }
      const record = {
        bookingId,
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
      // Drop this booking's keys that the new interval no longer needs
      // (draft → booked conversion, or a shorter span after a config change).
      const wanted = new Set(wantedKeys);
      await deleteQuietly(store, existing.map((e) => e.key).filter((k) => !wanted.has(k)));
      const verify = await ownKeysOn(store, date.iso, bookingId);
      const have = new Set(verify.map((e) => e.key));
      if (!wantedKeys.every((k) => have.has(k))) {
        await deleteQuietly(store, written);
        return { ok: false, error: 'occupancy_incomplete' };
      }
      return { ok: true, idempotent: false, record, fields };
    });
  } catch (err) {
    if (err && err.code === 'capacity_lock_unavailable') return { ok: false, error: 'capacity_lock_unavailable' };
    console.warn('[capacity-engine] reserve_failed', { bookingRef: bookingRef(bookingId), message: err && err.message });
    return { ok: false, error: 'capacity_lock_unavailable' };
  }
}

/** Cancellation / draft expiry: remove this booking's keys and interval record. Idempotent. */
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
        const own = await ownKeysOn(store, iso, id);
        for (const e of own) { await store.delete(e.key); released += 1; }
        await store.delete(recordKey(iso, id));
        const left = await ownKeysOn(store, iso, id);
        if (left.length) return { ok: false, error: 'occupancy_incomplete' };
      }
      return { ok: true, released };
    });
  } catch (err) {
    return { ok: false, error: 'capacity_lock_unavailable' };
  }
}

/**
 * Reschedule: reserve the new interval first (the old one is excluded as the
 * same booking), then drop the old keys. A failure keeps the old occupancy.
 */
async function relocateCapacityInterval({ booking, previousDate, input, expected = null, nowMs = Date.now(), lock, deps = {} }) {
  const id = String((booking && (booking.id || booking.bookingId)) || '').trim();
  const prev = availability.isoDateParts(previousDate);
  const next = availability.isoDateParts(input && input.date);
  if (!id) return { ok: false, error: 'missing_booking_id' };
  if (!prev || !next) return { ok: false, error: 'invalid_date' };
  if (prev.iso === next.iso) {
    return reserveCapacityInterval({ booking, input, expected, nowMs, lock, deps });
  }
  const nested = { withLock: (keys, work) => work() };
  try {
    return await lock.withLock([prev.iso, next.iso], async () => {
      const reserved = await reserveCapacityInterval({ booking, input, expected, nowMs, lock: nested, deps });
      if (!reserved.ok) return reserved;
      const store = deps.store || await strongIndexStore();
      const old = await ownKeysOn(store, prev.iso, id);
      await deleteQuietly(store, old.map((e) => e.key));
      await deleteQuietly(store, [recordKey(prev.iso, id)]);
      return { ...reserved, releasedPrevious: old.length };
    });
  } catch (err) {
    return { ok: false, error: 'capacity_lock_unavailable' };
  }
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

const CAPACITY_ACTIONS = Object.freeze(['preview_capacity']);

/** ops-settings action: read-only capacity preview. Auth and origin are checked by the caller. */
async function capacityAction(action, body = {}, deps = {}) {
  if (action !== 'preview_capacity') return { statusCode: 400, body: { ok: false, error: 'unknown_action' } };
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
  reserveCapacityInterval,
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
};
