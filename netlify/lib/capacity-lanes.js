'use strict';

/**
 * Multi-Team Capacity V1 — markets and independent fulfillment lanes.
 *
 * A LANE is one generic fulfillment team for a market. A confirmed (or
 * requested) appointment is placed in a lane under the Postgres day lock,
 * BEFORE any technician is assigned; a technician is later linked to the
 * booking, never to the lane. Within a lane, exact intervals never overlap.
 * Across lanes, at most N jobs run at the same minute (N = approved lanes for
 * the market, date and operational slot of the job).
 *
 * Configuration: one versioned document, Blobs `cd1-ops-settings/capacity-lanes`
 * (draft → owner approval, ETag CAS, like the Booking Policy Manager). Only the
 * APPROVED policy is read at runtime, and only while the gate is effective.
 *
 *   policy.markets[<marketId>] = {
 *     label, zipPrefixes: [],              // empty on the default market = every ZIP
 *     defaultLanes: 1,
 *     weekly: { '0'..'6': lanes|null },     // default weekly schedule
 *     dates: { 'YYYY-MM-DD': lanes },       // specific dates
 *     windows: [{ date|null, weekday|null, slot: '8:00 AM', lanes }], // specific arrival windows
 *   }
 *   Precedence for (market, date, slot): window on that date > date >
 *   window on that weekday > weekday > defaultLanes. No approved policy = 1.
 *
 * Gate: CD1_CAPACITY_LANES = off (default) | enforce. Effective only while
 * duration enforcement is effective (exact intervals and the day lock). Off:
 * one lane everywhere, exactly the existing behavior.
 *
 * Market: the stable identifier `nj-north` is the default (the current
 * operation). A booking's market is its stored `marketId`, otherwise the
 * market whose ZIP prefixes match, otherwise the default. No other market
 * exists in production; additional markets are configuration only.
 */

const crypto = require('crypto');
const { blobsStore, readJsonStrong } = require('./tech-security');
const Gates = require('./booking-runtime-gates');
const { KNOWN_OPERATIONAL_SLOTS, SLOT_TO_ARRIVAL_WINDOW } = require('./arrival-windows');

const CONTRACT_VERSION = 1;
const STORE_NAME = 'cd1-ops-settings';
const DOCUMENT_KEY = 'capacity-lanes';
const DEFAULT_MARKET = 'nj-north';
const MAX_LANES = 10;
const READ_ATTEMPTS = 3;
const RETRY_DELAYS_MS = [150, 400];
const HISTORY_LIMIT = 200;
const CONTEXT_TTL_MS = 10 * 1000;
const APPROVAL_ACKNOWLEDGEMENT = 'I approve this team capacity as the owner';
const MARKET_ID_RE = /^[a-z][a-z0-9-]{1,31}$/;
const ISO_RE = /^\d{4}-\d{2}-\d{2}$/;

const CAPACITY_LANE_ACTIONS = Object.freeze([
  'get_capacity_lanes',
  'preview_capacity_lanes_draft',
  'save_capacity_lanes_draft',
  'preview_capacity_lanes_approval',
  'approve_capacity_lanes',
  'discard_capacity_lanes_draft',
]);

/* ------------------------------------------------------------------ gate */

/** Effective mode: 'off' | 'enforce'. */
function lanesMode(env = process.env) {
  return Gates.resolveRuntimeGates(env).capacityLanes.effective;
}

function lanesActive(env = process.env) {
  return lanesMode(env) === 'enforce';
}

/* --------------------------------------------------------------- policy */

function emptyMarket(label = 'Northern New Jersey') {
  return { label, zipPrefixes: [], defaultLanes: 1, weekly: { 0: null, 1: null, 2: null, 3: null, 4: null, 5: null, 6: null }, dates: {}, windows: [] };
}

/** The proposal offered when nothing is stored: today's operation, one team. */
function proposalPolicy() {
  return { defaultMarket: DEFAULT_MARKET, markets: { [DEFAULT_MARKET]: emptyMarket() } };
}

function emptyDocument() {
  return { version: CONTRACT_VERSION, revision: 0, updatedAt: null, updatedBy: null, draft: null, approved: null, history: [] };
}

const isBlank = (v) => v === null || v === undefined || v === '';
const toInt = (v) => (isBlank(v) ? null : (Number.isFinite(Number(v)) ? Number(v) : v));

function normalizeSlot(raw) {
  const t = String(raw || '').replace(/\s+/g, ' ').trim();
  return KNOWN_OPERATIONAL_SLOTS.includes(t) ? t : t;
}

/** Coerce raw input; anything unparseable stays for validation to reject. */
function shapePolicy(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const markets = {};
  for (const [id, m] of Object.entries(src.markets && typeof src.markets === 'object' ? src.markets : {})) {
    const mm = m && typeof m === 'object' ? m : {};
    const weekly = {};
    for (let d = 0; d < 7; d += 1) weekly[d] = toInt(mm.weekly ? mm.weekly[d] ?? mm.weekly[String(d)] : null);
    const dates = {};
    for (const [iso, n] of Object.entries(mm.dates && typeof mm.dates === 'object' ? mm.dates : {})) dates[String(iso).trim()] = toInt(n);
    const windows = (Array.isArray(mm.windows) ? mm.windows : []).map((w) => ({
      date: isBlank(w && w.date) ? null : String(w.date).trim(),
      weekday: isBlank(w && w.weekday) ? null : String(w.weekday).trim(),
      slot: normalizeSlot(w && w.slot),
      lanes: toInt(w && w.lanes),
    }));
    markets[String(id).trim()] = {
      label: String(mm.label || '').slice(0, 80),
      zipPrefixes: (Array.isArray(mm.zipPrefixes) ? mm.zipPrefixes : []).map((z) => String(z).trim()).filter(Boolean),
      defaultLanes: toInt(mm.defaultLanes),
      weekly,
      dates: Object.fromEntries(Object.entries(dates).sort(([a], [b]) => a.localeCompare(b))),
      windows,
    };
  }
  return { defaultMarket: String(src.defaultMarket || DEFAULT_MARKET).trim(), markets };
}

function validLanes(n) { return Number.isInteger(n) && n >= 1 && n <= MAX_LANES; }

/** Errors block; warnings inform. */
function validatePolicy(policy) {
  const p = shapePolicy(policy);
  const errors = [];
  const warnings = [];
  const ids = Object.keys(p.markets);
  if (!ids.length) errors.push({ path: 'markets', code: 'required', message: 'At least one market is required.' });
  if (!p.markets[p.defaultMarket]) errors.push({ path: 'defaultMarket', code: 'invalid', message: 'The default market must be one of the markets.' });
  for (const id of ids) {
    const m = p.markets[id];
    const at = (k) => `markets.${id}.${k}`;
    if (!MARKET_ID_RE.test(id)) errors.push({ path: `markets.${id}`, code: 'invalid_id', message: 'Market id: lowercase letters, digits and dashes (2–32).' });
    if (!validLanes(m.defaultLanes)) errors.push({ path: at('defaultLanes'), code: 'out_of_range', message: `Default teams: whole number 1–${MAX_LANES}.` });
    for (let d = 0; d < 7; d += 1) if (m.weekly[d] !== null && !validLanes(m.weekly[d])) errors.push({ path: at(`weekly.${d}`), code: 'out_of_range', message: `Weekly teams: blank or 1–${MAX_LANES}.` });
    for (const [iso, n] of Object.entries(m.dates)) {
      if (!ISO_RE.test(iso)) errors.push({ path: at(`dates.${iso}`), code: 'invalid_date', message: 'Dates use YYYY-MM-DD.' });
      if (!validLanes(n)) errors.push({ path: at(`dates.${iso}`), code: 'out_of_range', message: `Date teams: 1–${MAX_LANES}.` });
    }
    m.windows.forEach((w, i) => {
      if (!KNOWN_OPERATIONAL_SLOTS.includes(w.slot)) errors.push({ path: at(`windows.${i}.slot`), code: 'invalid_slot', message: `Window: one of ${KNOWN_OPERATIONAL_SLOTS.join(', ')}.` });
      if ((w.date === null) === (w.weekday === null)) errors.push({ path: at(`windows.${i}`), code: 'date_or_weekday', message: 'A window rule names either a date or a weekday.' });
      if (w.date !== null && !ISO_RE.test(w.date)) errors.push({ path: at(`windows.${i}.date`), code: 'invalid_date', message: 'Dates use YYYY-MM-DD.' });
      if (w.weekday !== null && !/^[0-6]$/.test(w.weekday)) errors.push({ path: at(`windows.${i}.weekday`), code: 'invalid_weekday', message: 'Weekday 0 (Sunday) – 6 (Saturday).' });
      if (!validLanes(w.lanes)) errors.push({ path: at(`windows.${i}.lanes`), code: 'out_of_range', message: `Window teams: 1–${MAX_LANES}.` });
    });
    for (const [other, om] of Object.entries(p.markets)) {
      if (other <= id || other === p.defaultMarket || id === p.defaultMarket) continue;
      const clash = m.zipPrefixes.find((z) => om.zipPrefixes.some((y) => z === y));
      if (clash) errors.push({ path: at('zipPrefixes'), code: 'ambiguous_zip_prefix', message: `ZIP prefix ${clash} is used by ${id} and ${other}; every ZIP must belong to one market.` });
    }
    if (id !== p.defaultMarket && !m.zipPrefixes.length) warnings.push({ path: at('zipPrefixes'), code: 'unreachable_market', message: 'A market without ZIP prefixes is used only by bookings that already name it.' });
    if (id !== p.defaultMarket && m.zipPrefixes.some((z) => !/^\d{3,5}$/.test(z))) errors.push({ path: at('zipPrefixes'), code: 'invalid_zip_prefix', message: 'ZIP prefixes: 3 to 5 digits.' });
    const max = Math.max(m.defaultLanes || 1, ...Object.values(m.weekly).filter(Number.isInteger), ...Object.values(m.dates).filter(Number.isInteger), ...m.windows.map((w) => w.lanes).filter(Number.isInteger));
    if (max > 1) warnings.push({ path: `markets.${id}`, code: 'multi_team', message: `Up to ${max} simultaneous jobs. Each needs an available technician; flexible start is off on those dates.` });
  }
  return { ok: errors.length === 0, errors, warnings, policy: p };
}

function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') return `{${Object.keys(value).sort().map((k) => `${JSON.stringify(k)}:${canonical(value[k])}`).join(',')}}`;
  return JSON.stringify(value === undefined ? null : value);
}

function previewHash(kind, revision, payload) {
  return crypto.createHash('sha256').update(`${kind}|${revision}|${canonical(payload)}`).digest('hex').slice(0, 32);
}

/** Flat list of differences (path, from, to) between two policies. */
function diffPolicies(from, to) {
  const flat = (p, prefix = '', out = {}) => {
    if (p && typeof p === 'object' && !Array.isArray(p)) { for (const [k, v] of Object.entries(p)) flat(v, prefix ? `${prefix}.${k}` : k, out); return out; }
    out[prefix] = Array.isArray(p) ? canonical(p) : p;
    return out;
  };
  const a = flat(from ? shapePolicy(from) : {});
  const b = flat(to ? shapePolicy(to) : {});
  const keys = [...new Set([...Object.keys(a), ...Object.keys(b)])].sort();
  return keys.filter((k) => canonical(a[k]) !== canonical(b[k])).map((k) => ({ path: k, from: a[k] === undefined ? null : a[k], to: b[k] === undefined ? null : b[k] }));
}

/* ----------------------------------------------------------- resolution */

function weekdayOf(iso) {
  const m = ISO_RE.test(String(iso || '')) ? String(iso).split('-').map(Number) : null;
  return m ? String(new Date(Date.UTC(m[0], m[1] - 1, m[2])).getUTCDay()) : null;
}

/** Market of a booking: stored id, else ZIP prefix match, else the default. */
function marketFor(booking, policy = null) {
  const stored = String((booking && booking.marketId) || '').trim();
  const p = policy ? shapePolicy(policy) : null;
  if (stored && (!p || p.markets[stored])) return stored;
  const zip = String((booking && (booking.zipCode || booking.zip)) || '').replace(/\D/g, '');
  if (p && zip) {
    // Longest matching prefix wins. Two markets with the same longest prefix
    // are ambiguous (approval refuses that): the default market is used.
    let best = null;
    let bestLen = 0;
    let tie = false;
    for (const [id, m] of Object.entries(p.markets)) {
      if (id === p.defaultMarket) continue;
      for (const z of m.zipPrefixes) {
        if (!zip.startsWith(z)) continue;
        if (z.length > bestLen) { best = id; bestLen = z.length; tie = false; } else if (z.length === bestLen && id !== best) tie = true;
      }
    }
    if (best && !tie) return best;
  }
  return (p && p.defaultMarket) || DEFAULT_MARKET;
}

/**
 * A holder's market as the current policy knows it: a market that is no
 * longer configured is treated as the default market (it keeps competing for
 * capacity; it is never ignored).
 */
function knownMarket(policy, marketId) {
  const p = policy ? shapePolicy(policy) : null;
  if (!p) return DEFAULT_MARKET;
  return marketId && p.markets[marketId] ? marketId : p.defaultMarket;
}

/** Approved lanes for (market, date, slot). Unknown market or no policy → 1. */
function lanesFor(policy, marketId, date, slot) {
  if (!policy) return 1;
  const p = shapePolicy(policy);
  const m = p.markets[marketId];
  if (!m) return 1;
  const wd = weekdayOf(date);
  const w = (pred) => m.windows.find((x) => x.slot === slot && pred(x));
  const pick = [
    w((x) => x.date === date),
    Number.isInteger(m.dates[date]) ? { lanes: m.dates[date] } : null,
    w((x) => x.weekday !== null && x.weekday === wd),
    wd !== null && Number.isInteger(m.weekly[wd]) ? { lanes: m.weekly[wd] } : null,
    { lanes: m.defaultLanes },
  ].find((x) => x && validLanes(x.lanes));
  return pick ? pick.lanes : 1;
}

/** Highest lane count on a date (any slot) — flexible start needs 1. */
function maxLanesForDate(policy, marketId, date) {
  return Math.max(...KNOWN_OPERATIONAL_SLOTS.map((s) => lanesFor(policy, marketId, date, s)));
}

/* -------------------------------------------------------------- storage */

let _storeOverride = null;
let _cache = null;
function setCapacityLanesStoreOverride(store) { _storeOverride = store || null; _cache = null; }
function resetCapacityLanesCache() { _cache = null; }
async function lanesStore() { return _storeOverride || blobsStore(STORE_NAME); }
const defaultSleep = (ms) => new Promise((r) => setTimeout(r, ms));

function inspectDocument(raw) {
  if (!raw || typeof raw !== 'object') return { valid: false, reason: 'not_object' };
  if (raw.version !== CONTRACT_VERSION) return { valid: false, reason: 'version' };
  if (!Number.isInteger(raw.revision) || raw.revision < 0) return { valid: false, reason: 'revision' };
  if (raw.draft && !validatePolicy(raw.draft).ok) return { valid: false, reason: 'draft' };
  if (raw.approved) {
    if (!Number.isInteger(raw.approved.approvalVersion) || raw.approved.approvalVersion < 1) return { valid: false, reason: 'approval_version' };
    if (!validatePolicy(raw.approved.policy).ok) return { valid: false, reason: 'approved' };
  }
  if (!Array.isArray(raw.history || [])) return { valid: false, reason: 'history' };
  return { valid: true };
}

function normalizeDocument(raw) {
  return {
    version: CONTRACT_VERSION,
    revision: raw.revision,
    updatedAt: raw.updatedAt || null,
    updatedBy: raw.updatedBy || null,
    draft: raw.draft ? shapePolicy(raw.draft) : null,
    approved: raw.approved ? { policy: shapePolicy(raw.approved.policy), approvalVersion: raw.approved.approvalVersion, approvedAt: raw.approved.approvedAt || null, approvedBy: raw.approved.approvedBy || null } : null,
    history: Array.isArray(raw.history) ? raw.history.slice(-HISTORY_LIMIT) : [],
  };
}

async function loadCapacityLanes(opts = {}) {
  const attempts = Math.max(1, Math.floor(Number(opts.attempts)) || READ_ATTEMPTS);
  const sleep = typeof opts.sleep === 'function' ? opts.sleep : defaultSleep;
  for (let i = 0; i < attempts; i += 1) {
    try {
      const store = await lanesStore();
      const { data, etag } = await readJsonStrong(store, DOCUMENT_KEY);
      if (data == null) return { ok: true, source: 'default', doc: emptyDocument(), etag: null };
      const check = inspectDocument(data);
      if (!check.valid) {
        console.error('[capacity-lanes] invalid_document', { reason: check.reason });
        return { ok: false, error: 'capacity_lanes_unavailable', reason: `invalid_document:${check.reason}` };
      }
      return { ok: true, source: 'stored', doc: normalizeDocument(data), etag: etag || null };
    } catch (e) {
      if (i < attempts - 1) await sleep(RETRY_DELAYS_MS[i] || 400);
    }
  }
  return { ok: false, error: 'capacity_lanes_unavailable', reason: 'read_failed' };
}

async function saveCapacityLanes(nextDoc, loaded, actor, now = new Date().toISOString()) {
  const doc = { ...nextDoc, version: CONTRACT_VERSION, revision: loaded.doc.revision + 1, updatedAt: now, updatedBy: actor || 'admin' };
  const check = inspectDocument(doc);
  if (!check.valid) return { ok: false, error: 'invalid_document', reason: check.reason };
  let result;
  try {
    const store = await lanesStore();
    if (loaded.etag) result = await store.setJSON(DOCUMENT_KEY, doc, { onlyIfMatch: loaded.etag });
    else if (loaded.source === 'default') result = await store.setJSON(DOCUMENT_KEY, doc, { onlyIfNew: true });
    else return { ok: false, error: 'version_conflict' };
  } catch (e) {
    console.error('[capacity-lanes] write_failed', { message: String(e && e.message || e).slice(0, 200) });
    return { ok: false, error: 'write_failed' };
  }
  if (result && result.modified === false) return { ok: false, error: 'version_conflict' };
  _cache = null;
  return { ok: true, doc };
}

/**
 * Runtime context: { ok, active, policy } where `policy` is the APPROVED
 * policy (null when none). Inactive gate → { ok: true, active: false } with no
 * read at all. A read failure while active → { ok: false } (callers fail
 * closed to one lane, never to more capacity).
 */
async function loadLanesContext({ env = process.env, force = false } = {}) {
  if (!lanesActive(env)) return { ok: true, active: false, policy: null };
  const now = Date.now();
  if (!force && _cache && now - _cache.at < CONTEXT_TTL_MS) return _cache.value;
  const loaded = await loadCapacityLanes();
  const value = loaded.ok
    ? { ok: true, active: true, policy: loaded.doc.approved ? loaded.doc.approved.policy : null, approvalVersion: loaded.doc.approved ? loaded.doc.approved.approvalVersion : null }
    : { ok: false, active: true, policy: null, error: loaded.error };
  if (value.ok) _cache = { at: now, value };
  return value;
}

/* ---------------------------------------------------- technician schedule */

const TECH_CONFLICT_MESSAGE = 'This technician already has an overlapping job that day (service, setup and travel included). Choose another technician or time.';

/** Interval a booking occupies for its technician: exact plan, else its cells (conservative). */
function techIntervalOf(booking, date, cells = null) {
  const Flex = require('./flexible-arrival-start');
  const exact = Flex.exactIntervalOf(booking, date);
  if (exact) return exact;
  const iv = booking && booking.durationSnapshot && booking.durationSnapshot.interval;
  if (iv && iv.date === date && Number.isFinite(iv.startMinutes) && Number.isFinite(iv.occupiedEndMinutes) && iv.occupiedEndMinutes > iv.startMinutes) {
    return { start: iv.startMinutes, end: iv.occupiedEndMinutes };
  }
  if (cells && cells.size) return Flex.cellSpan(cells);
  const SlotIndex = require('./slot-index');
  const own = SlotIndex.spanWritesFor({ ...booking, isDraft: false, kind: 'booking' }).writes.filter((w) => w.slotDate === date).map((w) => w.slotTime);
  return Flex.cellSpan(own);
}

/**
 * Multi-Team Capacity V1: a technician never receives two jobs whose occupied
 * intervals (service + setup/cleanup + travel to the next job) overlap on the
 * same day. Gate off → { ok: true } without any read. Call inside the day lock
 * (withCapacityLock) together with the assignment write.
 */
async function techScheduleConflict(booking, { techId = null, phone = null } = {}) {
  if (!techId && !phone) return { ok: true };
  const Flex = require('./flexible-arrival-start');
  const availability = require('./operational-availability');
  const parts = availability.isoDateParts(booking && booking.preferredDate);
  if (!parts) return { ok: true };
  const id = String(booking.id || booking.bookingId || '');
  const day = await Flex.loadDayHolders(parts.iso, {});
  if (!day.ok) return { ok: false, error: 'booking_verification_unavailable', statusCode: 503 };
  const mine = techIntervalOf(booking, parts.iso);
  if (!mine) return { ok: true };
  const sameTech = (r) => (techId && String(r.assignedTechId || '') === String(techId))
    || (phone && String(r.assignmentKind || '').toLowerCase() === 'freelance' && String(r.freelancePhone || '') === String(phone));
  for (const h of day.holders) {
    if (h.bookingId === id || !h.record) continue;
    const r = h.record;
    if (!sameTech(r)) continue;
    const c = h.commitment;
    if (c === null) continue; // cancelled: residual keys only
    const theirs = techIntervalOf(r, parts.iso, h.cells);
    if (theirs && theirs.start < mine.end && mine.start < theirs.end) {
      return { ok: false, error: 'technician_schedule_conflict', statusCode: 409, message: TECH_CONFLICT_MESSAGE, userMessage: TECH_CONFLICT_MESSAGE };
    }
  }
  return { ok: true };
}

/**
 * Run an assignment write under the day lock after the technician schedule
 * check (gate on). Gate off: `write()` exactly as before.
 */
async function guardTechAssignment(booking, { techId = null, phone = null, env = process.env } = {}, write) {
  if (!(await techGuardApplies(booking, env))) return write();
  const CC = require('./checkout-capacity');
  return CC.withCapacityLock(CC.bookingDates(booking), async () => {
    const check = await techScheduleConflict(booking, { techId, phone });
    if (!check.ok) return check;
    return write();
  });
}

/**
 * The technician overlap rule applies while the gate is on, and also after it
 * is turned off on any date that still holds multi-team reservations (a lane
 * stamp with more than one team): rollback never allows one technician on two
 * simultaneous jobs. A date without such stamps costs one key listing.
 */
async function techGuardApplies(booking, env = process.env) {
  if (lanesActive(env)) return true;
  const availability = require('./operational-availability');
  const parts = availability.isoDateParts(booking && booking.preferredDate);
  if (!parts) return false;
  return multiTeamReservationsOn(parts.iso);
}

async function multiTeamReservationsOn(date) {
  try {
    const SlotIndex = require('./slot-index');
    const Flex = require('./flexible-arrival-start');
    const store = SlotIndex.scopedSlotIndexStore() || await SlotIndex.slotIndexStore();
    // A store that cannot list holds no stamps (only the slot index store
    // written under the day lock carries them).
    if (!store || typeof store.list !== 'function') return false;
    const keys = await Flex.listStampKeys(store, date);
    if (!keys.length) return false;
    const stamps = await Flex.mapBounded(keys, Flex.READ_CONCURRENCY, (k) => store.get(k, { type: 'json' }).catch(() => null));
    return stamps.some((st) => st && ((Number(st.lanes) || 1) > 1 || (Number(st.lane) || 1) > 1));
  } catch {
    return true; // unreadable: apply the rule (fail closed)
  }
}

/**
 * Inside the day lock, before a reservation of an ASSIGNED booking changes its
 * interval (reschedule, duration adjustment, service change): the technician
 * must not end up on two overlapping jobs. Same applicability as assignment.
 */
async function techIntervalGuard(booking, env = process.env) {
  const techId = booking && booking.assignedTechId ? String(booking.assignedTechId) : null;
  const phone = booking && String(booking.assignmentKind || '').toLowerCase() === 'freelance' ? (booking.freelancePhone || null) : null;
  if (!techId && !phone) return { ok: true };
  if (!(await techGuardApplies(booking, env))) return { ok: true };
  return techScheduleConflict(booking, { techId, phone });
}

/* --------------------------------------------------------------- view */

function scheduleTable(policy) {
  const p = shapePolicy(policy);
  return Object.fromEntries(Object.entries(p.markets).map(([id, m]) => [id, {
    label: m.label,
    weekly: Object.fromEntries([0, 1, 2, 3, 4, 5, 6].map((d) => [d, Object.fromEntries(KNOWN_OPERATIONAL_SLOTS.map((s) => {
      const wRule = m.windows.find((x) => x.weekday === String(d) && x.slot === s);
      const n = wRule && validLanes(wRule.lanes) ? wRule.lanes : (Number.isInteger(m.weekly[d]) ? m.weekly[d] : m.defaultLanes);
      return [s, n];
    }))])),
  }]));
}

function projectCapacityLanes(doc, { env = process.env } = {}) {
  const gates = Gates.resolveRuntimeGates(env);
  return {
    contractVersion: CONTRACT_VERSION,
    revision: doc.revision,
    updatedAt: doc.updatedAt,
    updatedBy: doc.updatedBy,
    proposal: doc.draft || doc.approved ? null : proposalPolicy(),
    draft: doc.draft,
    approved: doc.approved,
    effectiveSchedule: doc.approved ? scheduleTable(doc.approved.policy) : scheduleTable(proposalPolicy()),
    slots: KNOWN_OPERATIONAL_SLOTS.map((s) => ({ slot: s, arrivalWindow: SLOT_TO_ARRIVAL_WINDOW[s] || null })),
    maxLanes: MAX_LANES,
    defaultMarket: DEFAULT_MARKET,
    active: {
      lanesActive: gates.capacityLanes.effective === 'enforce',
      statement: 'Approving team capacity does not activate it. CD1_CAPACITY_LANES is a deployment setting, off by default; while off every date has one team.',
    },
    runtimeGate: gates.capacityLanes,
    approvalAcknowledgement: APPROVAL_ACKNOWLEDGEMENT,
    history: (doc.history || []).slice(-50).reverse(),
  };
}

/* ------------------------------------------------------------- actions */

function staleRevision(body, doc) {
  if (body.expectedRevision === undefined || body.expectedRevision === null || body.expectedRevision === '') return true;
  return Math.floor(Number(body.expectedRevision)) !== doc.revision;
}

function conflict() {
  return { statusCode: 409, body: { ok: false, error: 'version_conflict', userMessage: 'Team capacity changed in another tab or session. Reload to see the latest version; nothing was saved.' } };
}

function historyEntry(action, actor, now, revision, changes, extra = {}) {
  return { at: now, by: actor || 'admin', action, revision, changes: changes.slice(0, 30), ...extra };
}

function withHistory(doc, patch, entry) {
  return { ...doc, ...patch, history: [...(doc.history || []), entry].slice(-HISTORY_LIMIT) };
}

function planDraftSave(doc, rawDraft) {
  const v = validatePolicy(rawDraft);
  const policy = v.policy;
  const changes = diffPolicies(doc.draft || (doc.approved && doc.approved.policy) || null, policy);
  const errors = v.ok ? (changes.length ? [] : [{ path: 'draft', code: 'no_changes', message: 'Nothing changed.' }]) : v.errors;
  return { ok: errors.length === 0, errors, warnings: v.warnings, policy, changes, baseRevision: doc.revision, previewHash: previewHash('draft', doc.revision, policy) };
}

function planApproval(doc) {
  if (!doc.draft) return { ok: false, errors: [{ path: 'draft', code: 'no_draft', message: 'Save a draft first.' }], warnings: [], changes: [] };
  const v = validatePolicy(doc.draft);
  const changes = diffPolicies(doc.approved ? doc.approved.policy : null, v.policy);
  const errors = v.ok ? (changes.length ? [] : [{ path: 'draft', code: 'nothing_to_approve', message: 'The draft matches the approved capacity.' }]) : v.errors;
  return {
    ok: errors.length === 0,
    errors,
    warnings: v.warnings,
    policy: v.policy,
    changes,
    nextApprovalVersion: (doc.approved ? doc.approved.approvalVersion : 0) + 1,
    baseRevision: doc.revision,
    previewHash: previewHash('approve', doc.revision, v.policy),
    reductions: reductionNotes(doc.approved ? doc.approved.policy : null, v.policy),
  };
}

/** A lower lane count never cancels or moves an existing appointment; say so. */
function reductionNotes(from, to) {
  if (!from) return [];
  return diffPolicies(from, to)
    .filter((c) => Number.isInteger(c.from) && Number.isInteger(c.to) && c.to < c.from)
    .map((c) => ({ path: c.path, from: c.from, to: c.to, effect: 'Existing appointments stay as booked; only new bookings and changes use the lower capacity.' }));
}

async function capacityLanesAction(action, body = {}, actor = 'admin', meta = {}) {
  if (!CAPACITY_LANE_ACTIONS.includes(action)) return { statusCode: 400, body: { ok: false, error: 'unknown_action' } };
  const loaded = await loadCapacityLanes(meta.loadOpts || {});
  if (!loaded.ok) return { statusCode: 503, body: { ok: false, error: loaded.error, userMessage: 'Team capacity could not be read. Nothing was shown or changed.' } };
  const doc = loaded.doc;
  const env = meta.env || process.env;
  if (action === 'get_capacity_lanes') return { statusCode: 200, body: { ok: true, capacityLanes: projectCapacityLanes(doc, { env }) } };

  if (action === 'preview_capacity_lanes_draft' || action === 'save_capacity_lanes_draft') {
    if (staleRevision(body, doc)) return conflict();
    const plan = planDraftSave(doc, body.draft);
    if (action === 'preview_capacity_lanes_draft') return { statusCode: 200, body: { ok: true, preview: plan } };
    if (!plan.ok) return { statusCode: 400, body: { ok: false, error: plan.errors[0] ? plan.errors[0].code : 'invalid_policy', userMessage: plan.errors[0] ? plan.errors[0].message : 'Invalid capacity.', preview: plan } };
    if (!body.previewHash || String(body.previewHash) !== plan.previewHash) return { statusCode: 409, body: { ok: false, error: 'preview_stale', userMessage: 'The draft changed since the preview. Review it again, then save.', preview: plan } };
    const now = new Date().toISOString();
    const saved = await saveCapacityLanes(withHistory(doc, { draft: plan.policy }, historyEntry('save_draft', actor, now, doc.revision + 1, plan.changes)), loaded, actor, now);
    if (!saved.ok) return saved.error === 'version_conflict' ? conflict() : { statusCode: 503, body: { ok: false, error: saved.error, userMessage: 'The draft could not be saved. Nothing was changed.' } };
    return { statusCode: 200, body: { ok: true, saved: true, capacityLanes: projectCapacityLanes(saved.doc, { env }) } };
  }

  if (action === 'preview_capacity_lanes_approval' || action === 'approve_capacity_lanes') {
    if (staleRevision(body, doc)) return conflict();
    const plan = planApproval(doc);
    if (action === 'preview_capacity_lanes_approval') return { statusCode: 200, body: { ok: true, preview: { ...plan, activation: 'Approval records team capacity. It does not activate it.' }, acknowledgement: APPROVAL_ACKNOWLEDGEMENT } };
    if (!plan.ok) return { statusCode: 400, body: { ok: false, error: plan.errors[0] ? plan.errors[0].code : 'invalid_policy', userMessage: plan.errors[0] ? plan.errors[0].message : 'The draft cannot be approved.', preview: plan } };
    if (body.confirmApproval !== true || String(body.acknowledgement || '') !== APPROVAL_ACKNOWLEDGEMENT) return { statusCode: 400, body: { ok: false, error: 'approval_not_confirmed', userMessage: 'Confirm the approval statement to approve team capacity.' } };
    if (!body.previewHash || String(body.previewHash) !== plan.previewHash) return { statusCode: 409, body: { ok: false, error: 'preview_stale', userMessage: 'The draft changed since the approval preview. Review it again, then approve.' } };
    const now = new Date().toISOString();
    const approved = { policy: plan.policy, approvalVersion: plan.nextApprovalVersion, approvedAt: now, approvedBy: actor || 'admin' };
    const saved = await saveCapacityLanes(withHistory(doc, { approved }, historyEntry('approve', actor, now, doc.revision + 1, plan.changes, { approvalVersion: plan.nextApprovalVersion })), loaded, actor, now);
    if (!saved.ok) return saved.error === 'version_conflict' ? conflict() : { statusCode: 503, body: { ok: false, error: saved.error, userMessage: 'The approval could not be saved. Nothing was changed.' } };
    console.log('[capacity-lanes] approved', { actor, approvalVersion: plan.nextApprovalVersion, changes: plan.changes.length });
    return { statusCode: 200, body: { ok: true, approved: true, capacityLanes: projectCapacityLanes(saved.doc, { env }) } };
  }

  if (action === 'discard_capacity_lanes_draft') {
    if (staleRevision(body, doc)) return conflict();
    if (!doc.draft) return { statusCode: 200, body: { ok: true, saved: false, capacityLanes: projectCapacityLanes(doc, { env }) } };
    const now = new Date().toISOString();
    const saved = await saveCapacityLanes(withHistory(doc, { draft: null }, historyEntry('discard_draft', actor, now, doc.revision + 1, diffPolicies(doc.draft, doc.approved ? doc.approved.policy : null))), loaded, actor, now);
    if (!saved.ok) return saved.error === 'version_conflict' ? conflict() : { statusCode: 503, body: { ok: false, error: saved.error } };
    return { statusCode: 200, body: { ok: true, saved: true, capacityLanes: projectCapacityLanes(saved.doc, { env }) } };
  }
  return { statusCode: 400, body: { ok: false, error: 'unknown_action' } };
}

module.exports = {
  CONTRACT_VERSION,
  STORE_NAME,
  DOCUMENT_KEY,
  DEFAULT_MARKET,
  MAX_LANES,
  APPROVAL_ACKNOWLEDGEMENT,
  CAPACITY_LANE_ACTIONS,
  lanesMode,
  lanesActive,
  emptyDocument,
  proposalPolicy,
  shapePolicy,
  validatePolicy,
  diffPolicies,
  marketFor,
  lanesFor,
  maxLanesForDate,
  weekdayOf,
  inspectDocument,
  planDraftSave,
  planApproval,
  projectCapacityLanes,
  loadCapacityLanes,
  saveCapacityLanes,
  loadLanesContext,
  setCapacityLanesStoreOverride,
  resetCapacityLanesCache,
  capacityLanesAction,
  techScheduleConflict,
  guardTechAssignment,
  techIntervalGuard,
  techGuardApplies,
  multiTeamReservationsOn,
  knownMarket,
  TECH_CONFLICT_MESSAGE,
};
