'use strict';

/**
 * Configurable Service Duration Manager — configuration only.
 *
 * One authoritative document, cd1-ops-settings/service-durations (Netlify Blobs),
 * holds the owner's operational durations for the eight car packages across the
 * eight car vehicle classes, add-on durations, and the capacity contract that a
 * future Service Duration & Capacity Engine will read.
 *
 * Three states are kept apart:
 *   1. draft     — what the owner is editing; never used by anything at runtime;
 *   2. approved  — an explicit owner approval of a draft, versioned;
 *   3. runtime enforcement — a separate gate that is OFF in this release and
 *      cannot be switched on from configuration (isDurationEnforcementActive).
 *
 * Nothing here is read by booking, availability, slot reservation, confirmation,
 * technician assignment, pricing or payments. Saving or approving a duration
 * therefore cannot change public availability. Existing ceramic and RV duration
 * behaviour stays in ceramic-coating.js and rv-type-catalog.js, untouched.
 *
 * No duration is invented. Values the code already uses (ceramic, the interior
 * that accompanies a ceramic job, add-on minutes) and the estimates published on
 * the site are exposed as reference values only; they are never treated as
 * owner-approved and never pre-fill the draft.
 *
 * Writes are conditional on the exact blob version that was read (ETag CAS,
 * onlyIfNew for the first write) plus a monotonically increasing revision, the
 * same pattern as the Availability V2 configuration. Reads fail closed: a stored
 * document that cannot be read or validated is reported as unavailable and is
 * never replaced by an empty or default table.
 */

const crypto = require('crypto');
const { blobsStore, readJsonStrong } = require('./tech-security');
const { PRICING, INTERIOR_ADDON_MINUTES } = require('./booking-price-catalog');
const { ADDON_DISPLAY } = require('./canonical-addon-catalog');
const { CAR_PACKAGES } = require('./customer-catalog');
const Ceramic = require('./ceramic-coating');

const CONTRACT_VERSION = 1;
const STORE_NAME = 'cd1-ops-settings';
const DOCUMENT_KEY = 'service-durations';
const READ_ATTEMPTS = 3;
const RETRY_DELAYS_MS = [150, 400];
const HISTORY_LIMIT = 200;

const LIMITS = Object.freeze({
  packageMin: 15,
  packageMax: 1440,
  addonMin: 0,
  addonMax: 600,
});

const APPROVAL_ACKNOWLEDGEMENT = 'I approve these service durations as the owner';

/**
 * Configuration can never activate enforcement. It is deliberately not a
 * stored setting: nothing in the stored document (including the historical
 * autoConfirmAppointments flag in the platform settings) can turn it on.
 * Enforcement is a deployment-environment gate, CD1_DURATION_ENFORCEMENT
 * (booking-runtime-gates / duration-enforcement.js), off by default, and it
 * reads only the APPROVED set of this document.
 */
const ENFORCEMENT_GATE = Object.freeze({
  key: 'serviceDurationEnforcement',
  active: false,
  defaultState: 'off',
  activation: 'separate_release_required',
});

function isDurationEnforcementActive() {
  return false;
}

/* ------------------------------------------------------------------ catalog */

const PACKAGE_ORDER = Object.freeze([
  'wash', 'maint', 'interior', 'full', 'refresh', 'premium', 'ceramic_1yr', 'ceramic_3yr',
]);
const CERAMIC_PACKAGE_IDS = Object.freeze(['ceramic_1yr', 'ceramic_3yr']);

/** "~45–75 min" → {45,75}; "~1.5–2h" → {90,120}. Display reference only. */
function parsePublishedRange(text) {
  const s = String(text || '').replace(/[~\s]/g, '').replace(/[–—]/g, '-').toLowerCase();
  const m = s.match(/^(\d+(?:\.\d+)?)(?:-(\d+(?:\.\d+)?))?(min|h|hrs?|hours?)$/);
  if (!m) return null;
  const unit = m[3] === 'min' ? 1 : 60;
  const lo = Math.round(Number(m[1]) * unit);
  const hi = Math.round(Number(m[2] || m[1]) * unit);
  return { minMinutes: lo, maxMinutes: hi };
}

function addonGroup(id) {
  if (Ceramic.CERAMIC_ADDONS[id] || (Ceramic.SIZE_ADDONS[id] && Ceramic.SIZE_ADDONS[id].ceramicOnly)) return 'ceramic';
  if (/^(seasonal_driveway_cleanup|walkway_steps|porch_entry|small_patio|heavy_wet_leaf|bag_place_property|pressure_surface_wash)$/.test(id)) return 'seasonal';
  if (Object.prototype.hasOwnProperty.call(INTERIOR_ADDON_MINUTES, id) || id === 'ozone' || id === 'trashcans') return 'interior';
  return 'exterior';
}

let _catalog = null;
function durationCatalog() {
  if (_catalog) return _catalog;
  const published = Object.fromEntries((CAR_PACKAGES || []).map((p) => [p.id, p]));
  const packages = PACKAGE_ORDER.map((id) => {
    const pub = published[id];
    const name = (pub && pub.name)
      || (Ceramic.PUBLIC_PACKAGE_NAMES && Ceramic.PUBLIC_PACKAGE_NAMES[id])
      || id;
    return Object.freeze({
      id,
      name,
      ceramic: CERAMIC_PACKAGE_IDS.includes(id),
      publishedEstimate: pub && pub.duration ? String(pub.duration) : null,
      publishedRange: pub && pub.duration ? parsePublishedRange(pub.duration) : null,
    });
  });
  const classes = Object.entries(PRICING.cars.tiers).map(([id, tier]) => Object.freeze({
    id,
    name: tier.label,
    ceramicBand: Ceramic.TIER_BAND[id] || null,
  }));
  const addons = PRICING.cars.addons.map((a) => Object.freeze({
    id: a.id,
    name: (ADDON_DISPLAY[a.id] && ADDON_DISPLAY[a.id].name) || a.name || a.id,
    perUnit: !!a.qty,
    group: addonGroup(a.id),
  }));
  _catalog = Object.freeze({
    category: 'cars',
    packages: Object.freeze(packages),
    classes: Object.freeze(classes),
    addons: Object.freeze(addons),
    packageIds: Object.freeze(packages.map((p) => p.id)),
    classIds: Object.freeze(classes.map((c) => c.id)),
    addonIds: Object.freeze(addons.map((a) => a.id)),
  });
  return _catalog;
}

/** Ceramic is not offered for the Full-Size Cargo Van (no ceramic size band). */
function isApplicable(packageId, classId) {
  const cat = durationCatalog();
  if (!cat.packageIds.includes(packageId) || !cat.classIds.includes(classId)) return false;
  if (CERAMIC_PACKAGE_IDS.includes(packageId)) return !!Ceramic.TIER_BAND[classId];
  return true;
}

/**
 * What the code does today for a package on a class. Reference only.
 *   ceramic_module   — ceramic base minutes the booking flow already applies;
 *   ceramic_interior — the 120 min interior that accompanies a ceramic job;
 *   single_window    — every other car package occupies one 2-hour window.
 */
function packageInUse(packageId, classId) {
  if (!isApplicable(packageId, classId)) return null;
  if (CERAMIC_PACKAGE_IDS.includes(packageId)) {
    const pkg = Ceramic.PACKAGES[packageId];
    return { minutes: pkg ? pkg.baseMinutes : null, source: 'ceramic_module', appliedToBookings: true };
  }
  if (packageId === 'interior') {
    return { minutes: 120, source: 'ceramic_interior', appliedToBookings: false, note: 'Applied only when an interior accompanies a ceramic job.' };
  }
  return { minutes: null, source: 'single_window', appliedToBookings: false, note: 'Occupies one 2-hour arrival window today.' };
}

/** Add-on minutes the code already uses, per class where they vary. Reference only. */
function addonInUse(addonId, classId) {
  if (Object.prototype.hasOwnProperty.call(INTERIOR_ADDON_MINUTES, addonId)) {
    return { minutes: INTERIOR_ADDON_MINUTES[addonId], source: 'ceramic_interior_addon' };
  }
  const ceramic = Ceramic.CERAMIC_ADDONS[addonId];
  if (ceramic && Number.isFinite(ceramic.minutes)) return { minutes: ceramic.minutes, source: 'ceramic_addon' };
  const sized = Ceramic.SIZE_ADDONS[addonId];
  if (sized && sized.minutes) {
    const band = Ceramic.TIER_BAND[classId];
    // No ceramic size band (Full-Size Cargo Van): the code has no value to show.
    if (!band || !Number.isFinite(sized.minutes[band])) return null;
    return { minutes: sized.minutes[band], source: 'ceramic_size_addon', band };
  }
  const flat = Ceramic.FLAT_GLOBAL_ADDONS[addonId];
  if (flat && Number.isFinite(flat.minutes)) return { minutes: flat.minutes, source: 'ceramic_global_addon' };
  return null;
}

function referenceValues() {
  const cat = durationCatalog();
  const packages = {};
  for (const p of cat.packages) {
    packages[p.id] = {};
    for (const c of cat.classes) packages[p.id][c.id] = packageInUse(p.id, c.id);
  }
  const addons = {};
  for (const a of cat.addons) {
    const byClass = {};
    let any = false;
    for (const c of cat.classes) {
      const ref = addonInUse(a.id, c.id);
      byClass[c.id] = ref;
      if (ref) any = true;
    }
    addons[a.id] = any ? byClass : null;
  }
  const published = Object.fromEntries(cat.packages.map((p) => [p.id, p.publishedEstimate
    ? { text: p.publishedEstimate, range: p.publishedRange }
    : null]));
  return {
    note: 'Reference values only. They are not owner-approved durations and never fill the draft.',
    packagesInUse: packages,
    addonsInUse: addons,
    publishedEstimates: published,
  };
}

/* --------------------------------------------------------- capacity contract */

const CAPACITY_FIELDS = Object.freeze({
  simultaneousTeams: { type: 'int', min: 1, max: 20 },
  maxDailyJobs: { type: 'int', min: 1, max: 50 },
  maxDailyServiceMinutes: { type: 'int', min: 60, max: 1440 },
  travelBufferMinutes: { type: 'int', min: 0, max: 240 },
  prepCleanupMinutes: { type: 'int', min: 0, max: 240 },
  workdayStart: { type: 'time' },
  workdayEnd: { type: 'time' },
  parallelAddons: { type: 'enum', values: ['never', 'per_addon'] },
  multiVehicle: { type: 'enum', values: ['sequential', 'parallel_when_teams_available'] },
  bookingAdjustmentAllowed: { type: 'bool' },
  bookingAdjustmentMaxIncreaseMinutes: { type: 'int', min: 0, max: 480 },
  bookingAdjustmentMaxDecreaseMinutes: { type: 'int', min: 0, max: 480 },
});
const WEEKDAY_KEYS = Object.freeze(['0', '1', '2', '3', '4', '5', '6']);

function emptyCapacity() {
  const out = {};
  for (const k of Object.keys(CAPACITY_FIELDS)) out[k] = null;
  out.teamsByWeekday = Object.fromEntries(WEEKDAY_KEYS.map((d) => [d, null]));
  return out;
}

function timeMinutes(v) {
  const m = String(v || '').match(/^([01]\d|2[0-3]):([0-5]\d)$/);
  return m ? Number(m[1]) * 60 + Number(m[2]) : null;
}

/* ------------------------------------------------------------ normalization */

function isBlank(v) {
  return v === null || v === undefined || v === '';
}

/** Integer minutes, or null for blank. Anything else is returned as-is for validation to reject. */
function coerceMinutes(v) {
  if (isBlank(v)) return null;
  if (typeof v === 'number') return v;
  const s = String(v).trim();
  if (/^-?\d+(\.\d+)?$/.test(s)) return Number(s);
  return v;
}

function emptyDurationSet() {
  const cat = durationCatalog();
  const packages = {};
  for (const p of cat.packages) {
    packages[p.id] = {};
    for (const c of cat.classes) {
      if (isApplicable(p.id, c.id)) packages[p.id][c.id] = null;
    }
  }
  const addons = {};
  for (const a of cat.addons) {
    // parallel: Undecided (null) | Adds Time (false) | No Extra Time (true) — the
    // duration classification. manualReview is separate: whether a booking with
    // this add-on always needs a person to confirm it (Undecided = null, which
    // automatic confirmation treats as "needs review"). Neither is ever zero minutes.
    addons[a.id] = { mode: 'flat', minutes: null, byClass: Object.fromEntries(cat.classIds.map((c) => [c, null])), parallel: null, manualReview: null };
  }
  return { packages, addons, capacity: emptyCapacity() };
}

/**
 * Shape a proposed set onto the catalog grid. Unknown identifiers and values
 * that are not plain numbers are kept so that validation can report them; this
 * never fills a missing value with a reference or default.
 */
function shapeDurationSet(raw) {
  const cat = durationCatalog();
  const base = emptyDurationSet();
  const src = raw && typeof raw === 'object' ? raw : {};
  const extras = { packages: [], classes: [], addons: [], notApplicable: [] };

  const pk = src.packages && typeof src.packages === 'object' ? src.packages : {};
  for (const [pid, row] of Object.entries(pk)) {
    if (!cat.packageIds.includes(pid)) { extras.packages.push(pid); continue; }
    if (!row || typeof row !== 'object') continue;
    for (const [cid, value] of Object.entries(row)) {
      if (!cat.classIds.includes(cid)) { extras.classes.push(`${pid}.${cid}`); continue; }
      const v = coerceMinutes(value);
      if (!isApplicable(pid, cid)) {
        if (v !== null) extras.notApplicable.push(`${pid}.${cid}`);
        continue;
      }
      base.packages[pid][cid] = v;
    }
  }

  const ad = src.addons && typeof src.addons === 'object' ? src.addons : {};
  for (const [aid, row] of Object.entries(ad)) {
    if (!cat.addonIds.includes(aid)) { extras.addons.push(aid); continue; }
    if (!row || typeof row !== 'object') continue;
    const target = base.addons[aid];
    target.mode = row.mode === 'by_class' ? 'by_class' : (row.mode == null || row.mode === 'flat' ? 'flat' : row.mode);
    target.minutes = coerceMinutes(row.minutes);
    if (row.byClass && typeof row.byClass === 'object') {
      for (const [cid, value] of Object.entries(row.byClass)) {
        if (!cat.classIds.includes(cid)) { extras.classes.push(`${aid}.${cid}`); continue; }
        target.byClass[cid] = coerceMinutes(value);
      }
    }
    target.parallel = row.parallel === true ? true : row.parallel === false ? false : (isBlank(row.parallel) ? null : row.parallel);
    target.manualReview = row.manualReview === true ? true : row.manualReview === false ? false : (isBlank(row.manualReview) ? null : row.manualReview);
  }

  const cap = src.capacity && typeof src.capacity === 'object' ? src.capacity : {};
  for (const [k, spec] of Object.entries(CAPACITY_FIELDS)) {
    if (!Object.prototype.hasOwnProperty.call(cap, k)) continue;
    const v = cap[k];
    if (isBlank(v)) { base.capacity[k] = null; continue; }
    if (spec.type === 'int') base.capacity[k] = coerceMinutes(v);
    else if (spec.type === 'bool') base.capacity[k] = v === true || v === 'true' ? true : v === false || v === 'false' ? false : v;
    else base.capacity[k] = typeof v === 'string' ? v.trim() : v;
  }
  if (cap.teamsByWeekday && typeof cap.teamsByWeekday === 'object') {
    for (const d of WEEKDAY_KEYS) {
      if (Object.prototype.hasOwnProperty.call(cap.teamsByWeekday, d)) {
        base.capacity.teamsByWeekday[d] = coerceMinutes(cap.teamsByWeekday[d]);
      }
    }
  }
  return { set: base, extras };
}

/* --------------------------------------------------------------- validation */

function checkInt(value, min, max) {
  if (value === null) return null;
  if (typeof value !== 'number' || !Number.isFinite(value)) return 'not_a_number';
  if (!Number.isInteger(value)) return 'not_whole_minutes';
  if (value < min || value > max) return 'out_of_range';
  return null;
}

const ERROR_TEXT = {
  not_a_number: 'Enter a number of minutes.',
  not_whole_minutes: 'Use whole minutes.',
  out_of_range: 'This value is outside the allowed range.',
  unknown_package: 'Unknown package.',
  unknown_class: 'Unknown vehicle class.',
  unknown_addon: 'Unknown add-on.',
  not_applicable: 'This package is not offered for this vehicle class.',
  invalid_mode: 'Choose one duration or a duration per vehicle class.',
  invalid_parallel: 'Choose yes, no or leave it undecided.',
  invalid_manual_review: 'Choose required, not required or leave it undecided.',
  invalid_time: 'Use a 24-hour time such as 08:00.',
  invalid_choice: 'Choose one of the listed options.',
  invalid_flag: 'Choose yes or no.',
  workday_order: 'The working day must end after it starts.',
};

function validateDurationSet(raw, opts = {}) {
  const cat = durationCatalog();
  const { set, extras } = shapeDurationSet(raw);
  const errors = [];
  const warnings = [];
  const err = (path, code, extra = {}) => errors.push({ path, code, message: ERROR_TEXT[code] || code, ...extra });
  const warn = (path, code, message, extra = {}) => warnings.push({ path, code, message, ...extra });

  for (const p of extras.packages) err(`packages.${p}`, 'unknown_package');
  for (const c of extras.classes) err(c, 'unknown_class');
  for (const a of extras.addons) err(`addons.${a}`, 'unknown_addon');
  for (const n of extras.notApplicable) err(`packages.${n}`, 'not_applicable');

  for (const p of cat.packages) {
    for (const c of cat.classes) {
      if (!isApplicable(p.id, c.id)) continue;
      const v = set.packages[p.id][c.id];
      const code = checkInt(v, LIMITS.packageMin, LIMITS.packageMax);
      const path = `packages.${p.id}.${c.id}`;
      if (code) { err(path, code, { min: LIMITS.packageMin, max: LIMITS.packageMax }); continue; }
      if (v === null) continue;
      if (p.publishedRange) {
        if (v < Math.floor(p.publishedRange.minMinutes / 2)) {
          warn(path, 'far_below_published', `${v} min is less than half of the published estimate (${p.publishedEstimate}).`);
        } else if (v > p.publishedRange.maxMinutes * 2) {
          warn(path, 'far_above_published', `${v} min is more than twice the published estimate (${p.publishedEstimate}).`);
        }
      }
      const inUse = packageInUse(p.id, c.id);
      if (inUse && inUse.appliedToBookings && Number.isFinite(inUse.minutes) && inUse.minutes !== v) {
        warn(path, 'differs_from_in_use', `Bookings use ${inUse.minutes} min today. This value is not applied until a future enforcement release.`);
      }
      const prev = opts.compareTo && opts.compareTo.packages && opts.compareTo.packages[p.id]
        ? opts.compareTo.packages[p.id][c.id] : null;
      if (Number.isFinite(prev) && prev > 0 && Math.abs(v - prev) / prev > 0.5) {
        warn(path, 'large_change', `Changes the approved ${prev} min by more than 50%.`);
      }
    }
  }

  for (const a of cat.addons) {
    const row = set.addons[a.id];
    const base = `addons.${a.id}`;
    if (row.mode !== 'flat' && row.mode !== 'by_class') err(`${base}.mode`, 'invalid_mode');
    if (row.parallel !== null && row.parallel !== true && row.parallel !== false) err(`${base}.parallel`, 'invalid_parallel');
    if (row.manualReview !== null && row.manualReview !== true && row.manualReview !== false) err(`${base}.manualReview`, 'invalid_manual_review');
    if (row.mode === 'by_class') {
      for (const c of cat.classIds) {
        const code = checkInt(row.byClass[c], LIMITS.addonMin, LIMITS.addonMax);
        if (code) err(`${base}.byClass.${c}`, code, { min: LIMITS.addonMin, max: LIMITS.addonMax });
      }
    } else {
      const code = checkInt(row.minutes, LIMITS.addonMin, LIMITS.addonMax);
      if (code) err(`${base}.minutes`, code, { min: LIMITS.addonMin, max: LIMITS.addonMax });
    }
  }

  const cap = set.capacity;
  for (const [k, spec] of Object.entries(CAPACITY_FIELDS)) {
    const v = cap[k];
    if (v === null) continue;
    const path = `capacity.${k}`;
    if (spec.type === 'int') {
      const code = checkInt(v, spec.min, spec.max);
      if (code) err(path, code, { min: spec.min, max: spec.max });
    } else if (spec.type === 'time') {
      if (timeMinutes(v) === null) err(path, 'invalid_time');
    } else if (spec.type === 'enum') {
      if (!spec.values.includes(v)) err(path, 'invalid_choice', { values: spec.values });
    } else if (spec.type === 'bool') {
      if (v !== true && v !== false) err(path, 'invalid_flag');
    }
  }
  for (const d of WEEKDAY_KEYS) {
    const code = checkInt(cap.teamsByWeekday[d], 0, 20);
    if (code) err(`capacity.teamsByWeekday.${d}`, code, { min: 0, max: 20 });
  }
  const ws = timeMinutes(cap.workdayStart);
  const we = timeMinutes(cap.workdayEnd);
  if (ws !== null && we !== null && we <= ws) err('capacity.workdayEnd', 'workday_order');

  return { ok: errors.length === 0, errors, warnings, set };
}

/* ---------------------------------------------------- status, diff, missing */

function addonValue(row, classId) {
  if (!row) return null;
  return row.mode === 'by_class' ? row.byClass[classId] : row.minutes;
}

function missingDurations(set) {
  const cat = durationCatalog();
  const s = set || emptyDurationSet();
  const packages = [];
  for (const p of cat.packages) {
    for (const c of cat.classes) {
      if (!isApplicable(p.id, c.id)) continue;
      const v = s.packages && s.packages[p.id] ? s.packages[p.id][c.id] : null;
      if (v === null || v === undefined) packages.push({ packageId: p.id, classId: c.id });
    }
  }
  const addons = [];
  for (const a of cat.addons) {
    const row = s.addons && s.addons[a.id];
    if (!row) { addons.push({ addonId: a.id }); continue; }
    if (row.mode === 'by_class') {
      const missingClasses = cat.classIds.filter((c) => row.byClass[c] === null || row.byClass[c] === undefined);
      if (missingClasses.length) addons.push({ addonId: a.id, classIds: missingClasses });
    } else if (row.minutes === null || row.minutes === undefined) {
      addons.push({ addonId: a.id });
    }
  }
  const applicableCells = cat.packages.reduce((n, p) => n + cat.classes.filter((c) => isApplicable(p.id, c.id)).length, 0);
  return { packages, addons, applicableCells, packageCellsMissing: packages.length, addonsMissing: addons.length };
}

/**
 * Status of one package cell:
 *   approved — the draft equals the approved value;
 *   draft    — the draft differs from approval (new, changed, or cleared);
 *   missing  — nothing in the draft and nothing approved;
 *   n/a      — not offered for this class.
 */
function cellStatus(draft, approved, packageId, classId) {
  if (!isApplicable(packageId, classId)) return 'n/a';
  const d = draft && draft.packages && draft.packages[packageId] ? draft.packages[packageId][classId] : null;
  const a = approved && approved.packages && approved.packages[packageId] ? approved.packages[packageId][classId] : null;
  const dn = d === undefined ? null : d;
  const an = a === undefined ? null : a;
  if (dn === null && an === null) return 'missing';
  if (dn === an) return 'approved';
  return 'draft';
}

function diffSets(from, to) {
  const cat = durationCatalog();
  const a = from || emptyDurationSet();
  const b = to || emptyDurationSet();
  const changes = [];
  for (const p of cat.packages) {
    for (const c of cat.classes) {
      if (!isApplicable(p.id, c.id)) continue;
      const x = a.packages && a.packages[p.id] ? (a.packages[p.id][c.id] ?? null) : null;
      const y = b.packages && b.packages[p.id] ? (b.packages[p.id][c.id] ?? null) : null;
      if (x !== y) changes.push({ scope: 'package', packageId: p.id, classId: c.id, from: x, to: y });
    }
  }
  for (const ad of cat.addons) {
    const x = a.addons && a.addons[ad.id];
    const y = b.addons && b.addons[ad.id];
    const bothFlat = (!x || x.mode !== 'by_class') && (!y || y.mode !== 'by_class');
    if (bothFlat) {
      const xv = x ? x.minutes ?? null : null;
      const yv = y ? y.minutes ?? null : null;
      if (xv !== yv) changes.push({ scope: 'addon', addonId: ad.id, classId: null, from: xv, to: yv });
    }
    for (const c of bothFlat ? [] : cat.classIds) {
      const xv = addonValue(x, c) ?? null;
      const yv = addonValue(y, c) ?? null;
      if (xv !== yv) changes.push({ scope: 'addon', addonId: ad.id, classId: c, from: xv, to: yv });
    }
    const xp = x ? x.parallel ?? null : null;
    const yp = y ? y.parallel ?? null : null;
    if (xp !== yp) changes.push({ scope: 'addon_parallel', addonId: ad.id, from: xp, to: yp });
    const xm = x ? x.manualReview ?? null : null;
    const ym = y ? y.manualReview ?? null : null;
    if (xm !== ym) changes.push({ scope: 'addon_manual_review', addonId: ad.id, from: xm, to: ym });
  }
  const ac = (a.capacity) || emptyCapacity();
  const bc = (b.capacity) || emptyCapacity();
  for (const k of Object.keys(CAPACITY_FIELDS)) {
    const x = ac[k] ?? null;
    const y = bc[k] ?? null;
    if (x !== y) changes.push({ scope: 'capacity', field: k, from: x, to: y });
  }
  for (const d of WEEKDAY_KEYS) {
    const x = ac.teamsByWeekday ? ac.teamsByWeekday[d] ?? null : null;
    const y = bc.teamsByWeekday ? bc.teamsByWeekday[d] ?? null : null;
    if (x !== y) changes.push({ scope: 'capacity', field: `teamsByWeekday.${d}`, from: x, to: y });
  }
  return changes;
}

/* ------------------------------------------------------------- bulk editing */

/**
 * Pure bulk operations used by the admin screen (and mirrored in its script):
 *   copy_class   — copy one class column to other classes (applicable cells only);
 *   set_value    — set the same minutes on a selection of cells;
 *   clear        — clear a selection of cells back to missing.
 * Returns a new set; the input is not modified.
 */
function applyBulkEdit(set, op) {
  const cat = durationCatalog();
  const next = JSON.parse(JSON.stringify(set || emptyDurationSet()));
  const packages = Array.isArray(op && op.packageIds) && op.packageIds.length
    ? op.packageIds.filter((p) => cat.packageIds.includes(p))
    : cat.packageIds.slice();
  if (!op || !op.type) return { ok: false, error: 'invalid_bulk_operation' };
  if (op.type === 'copy_class') {
    if (!cat.classIds.includes(op.fromClass)) return { ok: false, error: 'unknown_class' };
    const targets = (op.toClasses || []).filter((c) => cat.classIds.includes(c) && c !== op.fromClass);
    if (!targets.length) return { ok: false, error: 'no_target_classes' };
    let copied = 0;
    let skipped = 0;
    for (const p of packages) {
      if (!isApplicable(p, op.fromClass)) continue;
      const v = next.packages[p][op.fromClass];
      for (const t of targets) {
        if (!isApplicable(p, t)) { skipped += 1; continue; }
        next.packages[p][t] = v === undefined ? null : v;
        copied += 1;
      }
    }
    return { ok: true, set: next, copied, skipped };
  }
  if (op.type === 'set_value' || op.type === 'clear') {
    const classes = Array.isArray(op.classIds) && op.classIds.length
      ? op.classIds.filter((c) => cat.classIds.includes(c))
      : cat.classIds.slice();
    const value = op.type === 'clear' ? null : coerceMinutes(op.minutes);
    if (op.type === 'set_value' && checkInt(value, LIMITS.packageMin, LIMITS.packageMax)) {
      return { ok: false, error: 'invalid_minutes' };
    }
    let changed = 0;
    for (const p of packages) {
      for (const c of classes) {
        if (!isApplicable(p, c)) continue;
        next.packages[p][c] = value;
        changed += 1;
      }
    }
    return { ok: true, set: next, changed };
  }
  return { ok: false, error: 'invalid_bulk_operation' };
}

/* --------------------------------------------------------- effective preview */

/**
 * Effective duration for a package, class and add-ons from one state (draft or
 * approved). Missing values are reported, never estimated. `currentBehavior`
 * shows what bookings do today, which this configuration does not change.
 */
function effectiveDuration(set, input = {}) {
  const cat = durationCatalog();
  const packageId = String(input.packageId || '');
  const classId = String(input.classId || '');
  if (!cat.packageIds.includes(packageId)) return { ok: false, error: 'unknown_package' };
  if (!cat.classIds.includes(classId)) return { ok: false, error: 'unknown_class' };
  if (!isApplicable(packageId, classId)) return { ok: false, error: 'not_applicable' };
  const s = set || emptyDurationSet();
  const missing = [];
  const lines = [];
  const base = s.packages && s.packages[packageId] ? s.packages[packageId][classId] : null;
  if (base === null || base === undefined) missing.push({ packageId, classId });
  else lines.push({ kind: 'package', id: packageId, minutes: base });
  let parallelUnknown = 0;
  for (const item of Array.isArray(input.addons) ? input.addons : []) {
    const id = String(item && item.id || '');
    if (!cat.addonIds.includes(id)) return { ok: false, error: 'unknown_addon', addonId: id };
    const meta = cat.addons.find((a) => a.id === id);
    const qty = meta.perUnit ? Math.max(1, Math.min(20, Math.floor(Number(item.qty)) || 1)) : 1;
    const row = s.addons && s.addons[id];
    const per = addonValue(row, classId);
    if (per === null || per === undefined) { missing.push({ addonId: id }); continue; }
    const parallel = row ? row.parallel : null;
    if (parallel === null || parallel === undefined) parallelUnknown += 1;
    lines.push({ kind: 'addon', id, minutes: per * qty, qty, parallel: parallel ?? null, counted: parallel !== true });
  }
  const total = missing.length ? null : lines.reduce((n, l) => n + (l.counted === false ? 0 : l.minutes), 0);
  return {
    ok: true,
    packageId,
    classId,
    status: missing.length ? 'incomplete' : 'complete',
    totalMinutes: total,
    lines,
    missing,
    parallelUnknown,
    currentBehavior: packageInUse(packageId, classId),
    enforced: false,
  };
}

/**
 * Future automatic confirmation may only consider a service whose duration is
 * fully owner-approved. Draft values never count. This release confirms nothing
 * automatically: `autoConfirmEligible` is the duration prerequisite only.
 */
function durationEligibility(doc, input = {}) {
  const approved = doc && doc.approved;
  if (!approved) return { durationApproved: false, autoConfirmEligible: false, reason: 'no_approved_durations' };
  const eff = effectiveDuration(approved, input);
  if (!eff.ok) return { durationApproved: false, autoConfirmEligible: false, reason: eff.error };
  if (eff.status !== 'complete') return { durationApproved: false, autoConfirmEligible: false, reason: 'duration_not_approved', missing: eff.missing };
  return { durationApproved: true, autoConfirmEligible: true, approvedMinutes: eff.totalMinutes, reason: null };
}

/* ------------------------------------------------------------------ document */

function emptyDocument() {
  return {
    version: CONTRACT_VERSION,
    revision: 0,
    updatedAt: null,
    updatedBy: null,
    draft: emptyDurationSet(),
    approved: null,
    history: [],
  };
}

/** Structural check of a stored document. Invalid → the read fails closed. */
function inspectDocument(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { valid: false, reason: 'not_an_object' };
  if (raw.version !== CONTRACT_VERSION) return { valid: false, reason: 'unsupported_version' };
  if (!Number.isInteger(raw.revision) || raw.revision < 0) return { valid: false, reason: 'invalid_revision' };
  if (!raw.draft || typeof raw.draft !== 'object') return { valid: false, reason: 'missing_draft' };
  const d = validateDurationSet(raw.draft);
  if (!d.ok) return { valid: false, reason: 'invalid_draft' };
  if (raw.approved != null) {
    if (typeof raw.approved !== 'object') return { valid: false, reason: 'invalid_approved' };
    if (!Number.isInteger(raw.approved.approvalVersion) || raw.approved.approvalVersion < 1) {
      return { valid: false, reason: 'invalid_approval_version' };
    }
    const a = validateDurationSet(raw.approved);
    if (!a.ok) return { valid: false, reason: 'invalid_approved' };
  }
  if (raw.history != null && !Array.isArray(raw.history)) return { valid: false, reason: 'invalid_history' };
  return { valid: true };
}

function normalizeDocument(raw) {
  const draft = validateDurationSet(raw.draft).set;
  let approved = null;
  if (raw.approved) {
    const a = validateDurationSet(raw.approved).set;
    approved = {
      ...a,
      approvalVersion: raw.approved.approvalVersion,
      approvedAt: raw.approved.approvedAt || null,
      approvedBy: raw.approved.approvedBy || null,
      fromRevision: Number.isInteger(raw.approved.fromRevision) ? raw.approved.fromRevision : null,
    };
  }
  return {
    version: CONTRACT_VERSION,
    revision: raw.revision,
    updatedAt: raw.updatedAt || null,
    updatedBy: raw.updatedBy || null,
    draft,
    approved,
    history: Array.isArray(raw.history) ? raw.history.slice(-HISTORY_LIMIT) : [],
  };
}

function stripSet(set) {
  return { packages: set.packages, addons: set.addons, capacity: set.capacity };
}

function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().map((k) => `${JSON.stringify(k)}:${canonical(value[k])}`).join(',')}}`;
  }
  return JSON.stringify(value === undefined ? null : value);
}

function previewHash(kind, revision, payload) {
  return crypto.createHash('sha256').update(`${kind}|${revision}|${canonical(payload)}`).digest('hex').slice(0, 32);
}

/** Plan a draft save: validated set, changes against the stored draft and approval. */
function planDraftSave(doc, proposed) {
  const v = validateDurationSet(proposed, { compareTo: doc.approved });
  const set = stripSet(v.set);
  const changes = diffSets(doc.draft, set);
  return {
    ok: v.ok,
    errors: v.errors,
    warnings: v.warnings,
    set,
    changes,
    changesVsApproved: diffSets(doc.approved, set).length,
    missing: missingDurations(set),
    baseRevision: doc.revision,
    previewHash: previewHash('draft', doc.revision, set),
  };
}

/** Plan an approval of the stored draft. */
function planApproval(doc) {
  const v = validateDurationSet(doc.draft, { compareTo: doc.approved });
  const set = stripSet(v.set);
  const changes = diffSets(doc.approved, set);
  return {
    ok: v.ok && changes.length > 0,
    errors: v.ok ? (changes.length ? [] : [{ path: 'draft', code: 'nothing_to_approve', message: 'The draft matches the approved durations. Nothing to approve.' }]) : v.errors,
    warnings: v.warnings,
    set,
    changes,
    missing: missingDurations(set),
    nextApprovalVersion: (doc.approved ? doc.approved.approvalVersion : 0) + 1,
    baseRevision: doc.revision,
    previewHash: previewHash('approve', doc.revision, set),
  };
}

function historyEntry(action, actor, now, revision, changes, extra = {}) {
  return {
    at: now,
    by: actor || 'admin',
    action,
    revision,
    changeCount: changes.length,
    changes: changes.slice(0, 120),
    ...extra,
  };
}

function nextDocument(doc, patch, entry) {
  return {
    ...doc,
    ...patch,
    history: [...(doc.history || []), entry].slice(-HISTORY_LIMIT),
  };
}

function applyDraftSave(doc, plan, actor, now = new Date().toISOString()) {
  return nextDocument(doc, { draft: plan.set }, historyEntry('save_draft', actor, now, doc.revision + 1, plan.changes));
}

function applyApproval(doc, plan, actor, now = new Date().toISOString()) {
  const approved = {
    ...JSON.parse(JSON.stringify(plan.set)),
    approvalVersion: plan.nextApprovalVersion,
    approvedAt: now,
    approvedBy: actor || 'admin',
    fromRevision: doc.revision,
  };
  return nextDocument(doc, { approved }, historyEntry('approve', actor, now, doc.revision + 1, plan.changes, {
    approvalVersion: plan.nextApprovalVersion,
  }));
}

function applyDiscardDraft(doc, actor, now = new Date().toISOString()) {
  const draft = doc.approved ? stripSet(validateDurationSet(doc.approved).set) : emptyDurationSet();
  const changes = diffSets(doc.draft, draft);
  return nextDocument(doc, { draft }, historyEntry('discard_draft', actor, now, doc.revision + 1, changes));
}

/** What the admin screen receives. */
function projectServiceDurations(doc, meta = {}) {
  const cat = durationCatalog();
  const statuses = {};
  const counts = { approved: 0, draft: 0, missing: 0, notApplicable: 0 };
  for (const p of cat.packages) {
    statuses[p.id] = {};
    for (const c of cat.classes) {
      const st = cellStatus(doc.draft, doc.approved, p.id, c.id);
      statuses[p.id][c.id] = st;
      if (st === 'n/a') counts.notApplicable += 1;
      else counts[st] += 1;
    }
  }
  return {
    contractVersion: CONTRACT_VERSION,
    source: meta.source || 'stored',
    revision: doc.revision,
    updatedAt: doc.updatedAt,
    updatedBy: doc.updatedBy,
    draft: doc.draft,
    approved: doc.approved,
    statuses,
    counts,
    missingApproved: missingDurations(doc.approved ? stripSet(doc.approved) : null),
    missingDraft: missingDurations(doc.draft),
    pendingApprovalChanges: diffSets(doc.approved, doc.draft).length,
    history: (doc.history || []).slice(-50).reverse(),
    catalog: cat,
    reference: referenceValues(),
    limits: LIMITS,
    capacityFields: CAPACITY_FIELDS,
    approvalAcknowledgement: APPROVAL_ACKNOWLEDGEMENT,
    enforcement: { ...ENFORCEMENT_GATE, active: isDurationEnforcementActive() },
  };
}

/* ------------------------------------------------------------------- storage */

let _storeOverride = null;
/** Test seam — an in-memory store with getWithMetadata/setJSON. */
function setServiceDurationsStoreOverride(store) {
  _storeOverride = store || null;
}
async function durationsStore() {
  if (_storeOverride) return _storeOverride;
  return blobsStore(STORE_NAME);
}

const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function loadServiceDurations(opts = {}) {
  const attempts = Math.max(1, Math.floor(Number(opts.attempts)) || READ_ATTEMPTS);
  const sleep = typeof opts.sleep === 'function' ? opts.sleep : defaultSleep;
  let lastError = null;
  for (let i = 0; i < attempts; i += 1) {
    try {
      const store = await durationsStore();
      const { data, etag } = await readJsonStrong(store, DOCUMENT_KEY);
      if (data == null) {
        return { ok: true, source: 'default', doc: emptyDocument(), etag: null };
      }
      const check = inspectDocument(data);
      if (!check.valid) {
        console.error('[service-durations] invalid_document', { reason: check.reason });
        return { ok: false, error: 'service_durations_unavailable', reason: `invalid_document:${check.reason}`, retryable: false };
      }
      return { ok: true, source: 'stored', doc: normalizeDocument(data), etag: etag || null };
    } catch (e) {
      lastError = e;
      if (i < attempts - 1) await sleep(RETRY_DELAYS_MS[i] || 400);
    }
  }
  const cause = lastError && (lastError.cause || lastError);
  console.error('[service-durations] read_failed', {
    attempts,
    message: cause && cause.message ? String(cause.message).slice(0, 200) : String(cause),
  });
  return { ok: false, error: 'service_durations_unavailable', reason: 'read_failed', retryable: true };
}

/**
 * Conditional write against the version that was read. Returns
 * { ok:false, error:'version_conflict' } when another write landed first, and
 * { ok:false, error:'write_failed' } when the store rejected the write.
 */
async function saveServiceDurations(nextDoc, loaded, actor, now = new Date().toISOString()) {
  const doc = {
    ...nextDoc,
    version: CONTRACT_VERSION,
    revision: loaded.doc.revision + 1,
    updatedAt: now,
    updatedBy: actor || 'admin',
  };
  const check = inspectDocument(doc);
  if (!check.valid) return { ok: false, error: 'invalid_document', reason: check.reason };
  let result;
  try {
    const store = await durationsStore();
    if (loaded.etag) result = await store.setJSON(DOCUMENT_KEY, doc, { onlyIfMatch: loaded.etag });
    else if (loaded.source === 'default') result = await store.setJSON(DOCUMENT_KEY, doc, { onlyIfNew: true });
    else return { ok: false, error: 'version_conflict' };
  } catch (e) {
    console.error('[service-durations] write_failed', { message: String(e && e.message || e).slice(0, 200) });
    return { ok: false, error: 'write_failed' };
  }
  if (result && result.modified === false) return { ok: false, error: 'version_conflict' };
  return { ok: true, doc };
}

/* ------------------------------------------------------------ admin actions */

const SERVICE_DURATION_ACTIONS = Object.freeze([
  'get_service_durations',
  'preview_service_durations_draft',
  'save_service_durations_draft',
  'preview_service_durations_approval',
  'approve_service_durations',
  'discard_service_durations_draft',
  'preview_effective_duration',
]);

const UNAVAILABLE_MESSAGE = 'Service durations could not be read, so nothing was shown or changed. Reload in a minute. Bookings are not affected.';
const CONFLICT_MESSAGE = 'Service durations were changed in another tab or by another admin. Reload to see the latest version, then reapply your edits.';

function unavailable(loaded) {
  return {
    statusCode: 503,
    body: { ok: false, error: 'service_durations_unavailable', reason: (loaded && loaded.reason) || 'read_failed', userMessage: UNAVAILABLE_MESSAGE },
  };
}

function staleRevision(body, doc) {
  if (body.expectedRevision === undefined || body.expectedRevision === null || body.expectedRevision === '') return true;
  return Math.floor(Number(body.expectedRevision)) !== doc.revision;
}

async function conflict(meta = {}) {
  const fresh = await loadServiceDurations(meta.loadOpts);
  return {
    statusCode: 409,
    body: {
      ok: false,
      error: 'version_conflict',
      userMessage: CONFLICT_MESSAGE,
      serviceDurations: fresh.ok ? projectServiceDurations(fresh.doc, { source: fresh.source }) : null,
    },
  };
}

function planView(plan) {
  return {
    ok: plan.ok,
    errors: plan.errors,
    warnings: plan.warnings,
    changes: plan.changes,
    changeCount: plan.changes.length,
    missing: plan.missing,
    baseRevision: plan.baseRevision,
    previewHash: plan.previewHash,
    nextApprovalVersion: plan.nextApprovalVersion,
    changesVsApproved: plan.changesVsApproved,
  };
}

/**
 * Admin command handler (called by ops-settings after admin authentication and
 * the trusted-origin check). Returns { statusCode, body }.
 * Every write requires the revision the screen was showing and the hash of the
 * preview the owner saw, so a stale tab or an unreviewed change cannot land.
 */
async function serviceDurationsAction(action, body = {}, actor = 'admin', meta = {}) {
  const loaded = await loadServiceDurations(meta.loadOpts);
  if (!loaded.ok) return unavailable(loaded);
  const doc = loaded.doc;
  const view = () => projectServiceDurations(doc, { source: loaded.source });

  if (action === 'get_service_durations') {
    return { statusCode: 200, body: { ok: true, serviceDurations: view() } };
  }

  if (action === 'preview_effective_duration') {
    const use = body.use === 'draft' ? 'draft' : 'approved';
    const set = use === 'draft' ? doc.draft : doc.approved;
    const result = effectiveDuration(set, { packageId: body.packageId, classId: body.classId, addons: body.addons });
    if (!result.ok) return { statusCode: 400, body: result };
    return { statusCode: 200, body: { ok: true, use, preview: result, eligibility: durationEligibility(doc, { packageId: body.packageId, classId: body.classId, addons: body.addons }) } };
  }

  if (action === 'preview_service_durations_draft' || action === 'save_service_durations_draft') {
    if (staleRevision(body, doc)) return conflict(meta);
    const plan = planDraftSave(doc, body.draft);
    if (action === 'preview_service_durations_draft') {
      return { statusCode: 200, body: { ok: true, preview: planView(plan) } };
    }
    if (!plan.ok) {
      return { statusCode: 400, body: { ok: false, error: 'invalid_durations', userMessage: 'Fix the highlighted values before saving.', preview: planView(plan) } };
    }
    if (!body.previewHash || String(body.previewHash) !== plan.previewHash) {
      return { statusCode: 409, body: { ok: false, error: 'preview_stale', userMessage: 'The draft changed since the preview. Review the updated preview, then save again.', preview: planView(plan) } };
    }
    if (!plan.changes.length) {
      return { statusCode: 200, body: { ok: true, saved: false, serviceDurations: view() } };
    }
    const saved = await saveServiceDurations(applyDraftSave(doc, plan, actor), loaded, actor);
    if (!saved.ok) {
      if (saved.error === 'version_conflict') return conflict(meta);
      return { statusCode: 503, body: { ok: false, error: saved.error, userMessage: 'The draft could not be saved. Nothing was changed. Try again in a minute.' } };
    }
    console.log('[service-durations] draft_saved', { actor, revision: saved.doc.revision, changes: plan.changes.length });
    return { statusCode: 200, body: { ok: true, saved: true, serviceDurations: projectServiceDurations(saved.doc) } };
  }

  if (action === 'preview_service_durations_approval' || action === 'approve_service_durations') {
    if (staleRevision(body, doc)) return conflict(meta);
    const plan = planApproval(doc);
    if (action === 'preview_service_durations_approval') {
      return { statusCode: 200, body: { ok: true, preview: planView(plan), acknowledgement: APPROVAL_ACKNOWLEDGEMENT } };
    }
    if (!plan.ok) {
      return { statusCode: 400, body: { ok: false, error: plan.errors[0] ? plan.errors[0].code : 'invalid_durations', userMessage: plan.errors[0] ? plan.errors[0].message : 'The draft cannot be approved.', preview: planView(plan) } };
    }
    if (body.confirmApproval !== true || String(body.acknowledgement || '') !== APPROVAL_ACKNOWLEDGEMENT) {
      return { statusCode: 400, body: { ok: false, error: 'approval_not_confirmed', userMessage: 'Confirm the approval statement to approve these durations.' } };
    }
    if (!body.previewHash || String(body.previewHash) !== plan.previewHash) {
      return { statusCode: 409, body: { ok: false, error: 'preview_stale', userMessage: 'The draft changed since the approval preview. Review it again, then approve.', preview: planView(plan) } };
    }
    const saved = await saveServiceDurations(applyApproval(doc, plan, actor), loaded, actor);
    if (!saved.ok) {
      if (saved.error === 'version_conflict') return conflict(meta);
      return { statusCode: 503, body: { ok: false, error: saved.error, userMessage: 'The approval could not be saved. Nothing was changed. Try again in a minute.' } };
    }
    console.log('[service-durations] approved', { actor, revision: saved.doc.revision, approvalVersion: plan.nextApprovalVersion, changes: plan.changes.length });
    return { statusCode: 200, body: { ok: true, approved: true, serviceDurations: projectServiceDurations(saved.doc) } };
  }

  if (action === 'discard_service_durations_draft') {
    if (staleRevision(body, doc)) return conflict(meta);
    if (!diffSets(doc.draft, doc.approved ? stripSet(doc.approved) : emptyDurationSet()).length) {
      return { statusCode: 200, body: { ok: true, saved: false, serviceDurations: view() } };
    }
    const saved = await saveServiceDurations(applyDiscardDraft(doc, actor), loaded, actor);
    if (!saved.ok) {
      if (saved.error === 'version_conflict') return conflict(meta);
      return { statusCode: 503, body: { ok: false, error: saved.error, userMessage: 'The draft could not be discarded. Nothing was changed.' } };
    }
    return { statusCode: 200, body: { ok: true, saved: true, serviceDurations: projectServiceDurations(saved.doc) } };
  }

  return { statusCode: 400, body: { ok: false, error: 'unknown_action' } };
}

module.exports = {
  SERVICE_DURATION_ACTIONS,
  serviceDurationsAction,
  CONTRACT_VERSION,
  STORE_NAME,
  DOCUMENT_KEY,
  LIMITS,
  CAPACITY_FIELDS,
  APPROVAL_ACKNOWLEDGEMENT,
  ENFORCEMENT_GATE,
  PACKAGE_ORDER,
  isDurationEnforcementActive,
  durationCatalog,
  isApplicable,
  packageInUse,
  addonInUse,
  referenceValues,
  parsePublishedRange,
  emptyDurationSet,
  emptyCapacity,
  emptyDocument,
  shapeDurationSet,
  validateDurationSet,
  missingDurations,
  cellStatus,
  diffSets,
  applyBulkEdit,
  effectiveDuration,
  durationEligibility,
  inspectDocument,
  normalizeDocument,
  previewHash,
  planDraftSave,
  planApproval,
  applyDraftSave,
  applyApproval,
  applyDiscardDraft,
  projectServiceDurations,
  setServiceDurationsStoreOverride,
  loadServiceDurations,
  saveServiceDurations,
};
