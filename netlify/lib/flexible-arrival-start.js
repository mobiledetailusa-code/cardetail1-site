'use strict';

/**
 * Flexible Arrival Start V1 — single team, gated, default OFF.
 *
 * A booking keeps its customer arrival window and its internal operational
 * slot (`preferredTime`, the "label": 8:00, 10:00, 12:00, 2:00, 4:00). What
 * changes is the PLANNED OPERATIONAL START: when the team is still busy at the
 * label, the job may start up to MAX_DELAY_MINUTES later (never after the end
 * of the customer's arrival window, never finishing after the approved
 * workday). The earliest safe start is chosen from exact-minute intervals.
 *
 * Gate: CD1_FLEXIBLE_ARRIVAL_START = off (default) | enforce.
 *   enforce is effective only while duration enforcement is effective
 *   (`enforce`), which itself requires atomic request capacity, confirmed
 *   capacity enforcement and Postgres (booking-runtime-gates). Otherwise it
 *   resolves to off. Flexibility is also off for a date whose approved team
 *   count is not 1 or whose availability override declares capacity > 1.
 *
 * Occupancy representation (no new storage):
 *   - The exact interval [plannedStart, plannedStart + service + prep + travel)
 *     is stored in booking.durationSnapshot.interval with a `flex` marker.
 *   - The slot-index cells stay CONSERVATIVE: every 2-hour cell from the
 *     LABEL up to the end of the exact interval. A reader that only counts
 *     cells (legacy code, an older deployment, this deployment with the gate
 *     off) can therefore never place a job inside a flexible reservation:
 *     two exact intervals that overlap always share at least one cell.
 *   - Only a reservation that runs inside the Postgres day lock may share a
 *     cell, and only with a holder whose own exact interval is known and does
 *     not overlap (compatibleHoldersFor + slot-index withCompatibleHolders).
 *     Holders without an exact interval (legacy duration, unknown duration,
 *     missing record, ceramic / RV policy, offer holds) always count.
 *
 * Rollback: turning the gate off stops NEW flexible plans only. Existing
 * flexible reservations keep their planned start, interval and cells; their
 * later re-planning (adjustment, service change, confirmation) keeps the
 * stored planned start. Nothing is moved automatically.
 */

const Gates = require('./booking-runtime-gates');
const availability = require('./operational-availability');
const { SLOT_MINUTES, WINDOW_BOUNDS_MINUTES } = require('./arrival-windows');

const MAX_DELAY_MINUTES = 60;
/** Concurrent record / stamp reads per day (bounded). */
const READ_CONCURRENCY = 4;
/** Days whose holders are read concurrently by one availability request. */
const DAY_READ_CONCURRENCY = 3;
/** Most busy days one availability request reads holders for (the rest stay cell-only, conservative). */
const MAX_FLEX_DAYS_PER_REQUEST = 14;
const START_STEP_MINUTES = 5;
const MARKER_SCHEMA_VERSION = 1;
const EXACT_SOURCES = new Set(['owner_approved', 'owner_adjusted', 'owner_approved_minimum']);

/* ------------------------------------------------------------------ gate */

/** Effective mode for this deployment: 'off' | 'enforce'. */
function flexMode(env = process.env) {
  return Gates.resolveRuntimeGates(env).flexibleArrivalStart.effective;
}

function flexActive(env = process.env) {
  return flexMode(env) === 'enforce';
}

/* --------------------------------------------------------------- helpers */

const isNum = (v) => typeof v === 'number' && Number.isFinite(v);

function slotMinutes(label) {
  const t = String(label || '').replace(/\s+/g, ' ').trim();
  return Object.prototype.hasOwnProperty.call(SLOT_MINUTES, t) ? SLOT_MINUTES[t] : null;
}

function minutesLabel(total) {
  if (!isNum(total)) return null;
  const t = ((Math.round(total) % 1440) + 1440) % 1440;
  const h = Math.floor(t / 60);
  const m = t % 60;
  return `${((h + 11) % 12) + 1}:${String(m).padStart(2, '0')} ${h >= 12 ? 'PM' : 'AM'}`;
}

function overlaps(a, b) {
  return a.start < b.end && b.start < a.end;
}

/** Approved team count for the date (teamsByWeekday wins over simultaneousTeams). */
function teamsForDate(capacity, dateIso) {
  if (!capacity) return null;
  const parts = availability.isoDateParts(dateIso);
  if (parts && capacity.teamsByWeekday) {
    const dow = String(new Date(parts.y, parts.mo - 1, parts.d).getDay());
    const v = capacity.teamsByWeekday[dow];
    if (v !== null && v !== undefined) return v;
  }
  return capacity.simultaneousTeams !== null && capacity.simultaneousTeams !== undefined ? capacity.simultaneousTeams : null;
}

/**
 * Whether flexibility is supported on this date: exactly one approved team,
 * and no availability override that declares more than one job per window.
 */
function dateSupportsFlex(capacity, dateIso, config = null) {
  if (Number(teamsForDate(capacity, dateIso)) !== 1) return false;
  const parts = availability.isoDateParts(dateIso);
  const ov = parts && config && config.dateOverrides ? config.dateOverrides[parts.iso] : null;
  if (ov && typeof ov === 'object' && ov.capacity !== null && ov.capacity !== undefined && Number(ov.capacity) > 1) return false;
  return true;
}

/** The flex marker of a snapshot interval, when it is well formed. */
function flexMarkerOf(interval) {
  const f = interval && interval.flex;
  if (!f || typeof f !== 'object' || f.schemaVersion !== MARKER_SCHEMA_VERSION) return null;
  if (!isNum(f.labelMinutes) || !isNum(f.plannedStartMinutes) || f.plannedStartMinutes < f.labelMinutes) return null;
  return f;
}

/**
 * Multi-Team Capacity V1: the lane (generic team) a booking was placed in,
 * the lane count it was planned against and its market.
 */
function laneMarkerOf(interval) {
  const l = interval && interval.lane;
  if (!l || typeof l !== 'object' || l.schemaVersion !== MARKER_SCHEMA_VERSION) return null;
  if (!Number.isInteger(l.laneId) || l.laneId < 1 || !Number.isInteger(l.lanes) || l.lanes < 1) return null;
  return l;
}

function buildLaneMarker({ laneId, lanes, marketId }) {
  return { schemaVersion: MARKER_SCHEMA_VERSION, laneId, lanes, marketId: marketId || DEFAULT_MARKET };
}

/** A plan made by this module (flexible start and / or lane). */
function plannedMarkerOf(interval) {
  return flexMarkerOf(interval) || laneMarkerOf(interval);
}

const DEFAULT_MARKET = 'nj-north';

function laneOfRecord(booking) {
  const l = laneMarkerOf(booking && booking.durationSnapshot && booking.durationSnapshot.interval);
  return l ? l.laneId : 1;
}

function marketOfRecord(booking) {
  const l = laneMarkerOf(booking && booking.durationSnapshot && booking.durationSnapshot.interval);
  return (l && l.marketId) || (booking && booking.marketId) || DEFAULT_MARKET;
}

/** Conservative extent of cells: [first cell, last cell + 2 h). */
function cellSpan(cells) {
  const mins = [...(cells || [])].map(slotMinutes).filter((m) => m !== null).sort((a, b) => a - b);
  return mins.length ? { start: mins[0], end: mins[mins.length - 1] + 120 } : null;
}

function buildMarker({ labelMinutes, plannedStartMinutes, arrivalWindow = null }) {
  return {
    schemaVersion: MARKER_SCHEMA_VERSION,
    labelMinutes,
    plannedStartMinutes,
    plannedStart: minutesLabel(plannedStartMinutes),
    delayMinutes: plannedStartMinutes - labelMinutes,
    maxDelayMinutes: MAX_DELAY_MINUTES,
    arrivalWindow: arrivalWindow || null,
  };
}

/**
 * Exact occupied interval a booking record declares for `date`: an enforced
 * duration snapshot with an owner-decided duration. Anything else is null
 * (the holder is then treated conservatively).
 */
function exactIntervalOf(booking, date) {
  const snap = booking && booking.durationSnapshot;
  if (!snap || snap.schemaVersion !== 1 || snap.enforced !== true) return null;
  const iv = snap.interval;
  // A conservative (until end of day) occupancy is exact only with a planned
  // start: [plannedStart, workday end).
  if (!EXACT_SOURCES.has(String(snap.source || '')) && !(snap.source === 'unknown_until_day_end' && plannedMarkerOf(iv))) return null;
  if (!iv || iv.date !== date || !isNum(iv.startMinutes) || !isNum(iv.occupiedEndMinutes)) return null;
  if (iv.occupiedEndMinutes <= iv.startMinutes) return null;
  if (booking.appointmentSchedule && booking.appointmentSchedule.multiDay) return null;
  return { start: iv.startMinutes, end: iv.occupiedEndMinutes };
}

/** Planned start summary for display (admin). null when the booking has none. */
function plannedStartSummary(booking) {
  const snap = booking && booking.durationSnapshot;
  const iv = snap && snap.interval;
  const f = flexMarkerOf(iv);
  if (!f || !isNum(iv.startMinutes)) return null;
  return {
    date: iv.date || null,
    label: iv.startTime || minutesLabel(f.labelMinutes),
    plannedStart: minutesLabel(iv.startMinutes),
    plannedStartMinutes: iv.startMinutes,
    delayMinutes: iv.startMinutes - f.labelMinutes,
    completion: minutesLabel(iv.completionMinutes),
    occupiedEnd: minutesLabel(iv.occupiedEndMinutes),
  };
}

/* ------------------------------------------------------------ day holders */

function commitmentOf(booking) {
  try {
    return require('./capacity-engine').commitmentOfBooking(booking);
  } catch {
    return 'unknown';
  }
}

/**
 * Who holds which cells on `date`, with each holder's exact interval when its
 * record declares one. Reads the slot index (the scoped store inside the day
 * lock, otherwise `store` or the strong store) and the holders' records.
 *
 * @returns {Promise<{ ok: true, date, holders: Array } | { ok: false, error }>}
 */
async function loadDayHolders(date, { nowMs = Date.now(), store = null, readBookings = null, recordsFor = null } = {}) {
  const parts = availability.isoDateParts(date);
  if (!parts) return { ok: false, error: 'invalid_date' };
  const SlotIndex = require('./slot-index');
  const CE = require('./capacity-engine');
  try {
    const s = store || await SlotIndex.slotIndexStore();
    const keys = await CE.listKeys(s, `${parts.iso}/`);
    const byId = new Map();
    for (const key of keys) {
      const e = SlotIndex.parseSlotIndexKey(key);
      if (!e || !SlotIndex.entryIsActive(e, nowMs)) continue;
      const id = String(e.bookingId);
      if (!byId.has(id)) byId.set(id, { bookingId: id, cells: new Set(), booked: false, draft: false });
      const h = byId.get(id);
      h.cells.add(e.slotTime);
      if (e.state === SlotIndex.STATE_BOOKED) h.booked = true;
      else h.draft = true;
    }
    // recordsFor: read records (and stamps) only for these holders; the others
    // keep exact = null (they count in full).
    const ids = [...byId.values()].filter((h) => !recordsFor || recordsFor(h)).map((h) => h.bookingId);
    let records = new Map();
    if (ids.length) records = await (readBookings || readBookingsStrong)(ids);
    const holders = await mapBounded([...byId.values()], READ_CONCURRENCY, async (h) => {
      const b = (records && (records.get(h.bookingId) || records.get(normalizeId(h.bookingId)))) || null;
      const flex = !!(b && b.durationSnapshot && plannedMarkerOf(b.durationSnapshot.interval));
      // An exact interval is trusted only when the interval stamp written under
      // the day lock (with the holder's cells) agrees with the stored record:
      // same interval, same lane, same market. A record not yet committed, an
      // in-flight change, or a holder reserved before this release (no stamp)
      // is treated conservatively.
      const read = !recordsFor || recordsFor(h);
      const stamp = read ? await s.get(stampKey(parts.iso, h.bookingId), { type: 'json' }).catch(() => null) : null;
      const declared = b && flex ? exactIntervalOf(b, parts.iso) : null;
      const lane = b ? laneOfRecord(b) : 1;
      const marketId = b ? marketOfRecord(b) : DEFAULT_MARKET;
      let exact = null;
      if (declared && stamp && stamp.start === declared.start && stamp.end === declared.end
        && (stamp.lane || 1) === lane && (stamp.marketId || DEFAULT_MARKET) === marketId) exact = declared;
      return {
        ...h,
        hasRecord: !!b,
        commitment: b ? commitmentOf(b) : 'unknown',
        exact,
        flex,
        // Lane / market are trusted with the exact interval only. An untrusted
        // holder WITH a stamp may be mid-change: it counts in every lane.
        lane: exact ? lane : null,
        marketId: exact ? marketId : null,
        stamped: !!stamp,
        span: cellSpan(h.cells),
        record: b,
      };
    });
    return { ok: true, date: parts.iso, holders };
  } catch (err) {
    console.warn('[flexible-arrival-start] holders_read_failed', err && err.message ? String(err.message).slice(0, 120) : 'failed');
    return { ok: false, error: 'holders_read_failed' };
  }
}

/** Strongly consistent record reads (booking repository), keyed by the id asked for. */
async function readBookingsStrong(ids) {
  const { getBookingRecord } = require('./booking-repository');
  const rows = await mapBounded(ids, READ_CONCURRENCY, async (id) => {
    const rec = await getBookingRecord(id, { requireStrong: true });
    return [id, rec && rec.exists ? rec.booking : null];
  });
  return new Map(rows);
}

/**
 * Bounded concurrency, results in input order (deterministic). Any rejection
 * rejects the whole call (callers fail closed).
 */
async function mapBounded(items, limit, fn) {
  const list = Array.from(items || []);
  const out = new Array(list.length);
  let next = 0;
  const worker = async () => {
    while (next < list.length) {
      const i = next;
      next += 1;
      out[i] = await fn(list[i], i);
    }
  };
  const n = Math.max(1, Math.min(Math.floor(limit) || 1, list.length));
  await Promise.all(Array.from({ length: n }, worker));
  return out;
}

/* ------------------------------------------------------- interval stamps */

/**
 * `flex-interval/<date>/<bookingId>` in the slot-index store: the exact
 * interval of a flexible reservation, written under the day lock together
 * with its cells. Readers that list `<date>/` never see it (legacy readers
 * are unaffected); it only lets a later reservation trust that holder's
 * record. A stale or orphan stamp never loosens anything: it must match the
 * record exactly.
 */
const STAMP_PREFIX = 'flex-interval/';

/** Every interval stamp key of `date`. */
async function listStampKeys(store, date) {
  return require('./capacity-engine').listKeys(store, `${STAMP_PREFIX}${date}/`);
}

function stampKey(date, bookingId) {
  return `${STAMP_PREFIX}${date}/${String(bookingId).replace(/\//g, '_')}`;
}

/**
 * After a successful reservation inside the day lock: record the booking's
 * exact interval when it carries a flexible plan; remove a stamp that no
 * longer describes it. Failures are logged only: a missing stamp makes this
 * booking count conservatively for its neighbours.
 */
async function refreshStamp(booking) {
  try {
    const parts = availability.isoDateParts(booking && booking.preferredDate);
    const id = String((booking && (booking.id || booking.bookingId)) || '').trim();
    if (!parts || !id) return;
    const SlotIndex = require('./slot-index');
    const store = SlotIndex.scopedSlotIndexStore();
    if (!store) return; // only ever written inside the day lock
    const key = stampKey(parts.iso, id);
    const flex = !!(booking.durationSnapshot && plannedMarkerOf(booking.durationSnapshot.interval));
    const exact = flex ? exactIntervalOf(booking, parts.iso) : null;
    if (exact) {
      const marker = laneMarkerOf(booking.durationSnapshot.interval);
      await store.setJSON(key, { start: exact.start, end: exact.end, lane: laneOfRecord(booking), marketId: marketOfRecord(booking), ...(marker ? { lanes: marker.lanes } : {}), at: new Date().toISOString() });
    } else if (typeof store.delete === 'function' && await store.get(key, { type: 'json' }).catch(() => null)) {
      await store.delete(key);
    }
  } catch (err) {
    console.warn('[flexible-arrival-start] stamp_failed', err && err.message ? String(err.message).slice(0, 120) : 'failed');
  }
}

function normalizeId(raw) {
  return String(raw || '').trim().toUpperCase().replace(/[^A-Z0-9-]/g, '').slice(0, 48);
}

/** Holder predicates for the capacity question being asked. */
const COUNTS = Object.freeze({
  /** Checkout / admin creation / moves: every active hold (drafts included). */
  all: () => true,
  /** Finalization paths that ignore draft holds of other checkouts. */
  booked: (h) => h.booked,
  /** Confirmation: only confirmed commitments (or unreadable holders) occupy the team. */
  confirmed: (h) => !h.hasRecord || h.commitment === 'confirmed' || h.commitment === 'unknown',
});

/**
 * Whether `interval` on `cells` is blocked by another holder. A holder that
 * counts blocks when it holds one of the cells, unless its exact interval is
 * known and disjoint (it may then share a conservative cell); any counted
 * holder whose exact interval overlaps blocks as well.
 */
function blockedBy({ cells, interval, holders, selfId = null, counts = COUNTS.all, capacity = 1, laneId = null, lanes = 1, marketId = null }) {
  // Market isolation: a holder of another market (trusted) never competes.
  const sameMarket = (h) => !(marketId && h.exact && h.marketId && h.marketId !== marketId);
  if (laneId && lanes > 1) return laneBlockedBy({ cells, interval, holders, selfId, counts, laneId, lanes, sameMarket });
  const wanted = new Set(cells || []);
  const perCell = new Map();
  for (const h of holders || []) {
    if (selfId && String(h.bookingId) === String(selfId)) continue;
    if (!counts(h)) continue;
    if (!sameMarket(h)) continue;
    if (h.exact && overlaps(h.exact, interval)) return { blocked: true, reason: 'overlap', bookingId: h.bookingId };
    const compatible = !!(h.exact && h.commitment !== null);
    if (compatible) continue;
    for (const c of h.cells) {
      if (!wanted.has(c)) continue;
      perCell.set(c, (perCell.get(c) || 0) + 1);
      if (perCell.get(c) >= capacity) return { blocked: true, reason: 'cell_held', cell: c, bookingId: h.bookingId };
    }
  }
  return { blocked: false };
}

/**
 * Several lanes (Multi-Team Capacity V1). A job in lane `laneId` is blocked by:
 *   - a trusted holder in the same lane whose exact interval overlaps;
 *   - an untrusted holder that may be in this lane (no stamp: a single-team
 *     reservation, lane 1; stamped but not trusted: mid-change, every lane)
 *     and shares one of its cells;
 *   - more than `lanes` jobs at any minute of its interval (all lanes; an
 *     untrusted holder occupies its whole cell span).
 */
function laneBlockedBy({ cells, interval, holders, selfId, counts, laneId, lanes, sameMarket }) {
  const wanted = new Set(cells || []);
  const busy = [];
  for (const h of holders || []) {
    if (selfId && String(h.bookingId) === String(selfId)) continue;
    if (!counts(h) || !sameMarket(h)) continue;
    const trusted = !!(h.exact && h.commitment !== null);
    const iv = trusted ? h.exact : h.span;
    if (iv && overlaps(iv, interval)) busy.push(iv);
    const inLane = trusted ? h.lane === laneId : (h.stamped ? true : laneId === 1);
    if (!inLane) continue;
    if (trusted) {
      if (overlaps(h.exact, interval)) return { blocked: true, reason: 'overlap', bookingId: h.bookingId };
      continue;
    }
    if ([...h.cells].some((c) => wanted.has(c))) return { blocked: true, reason: 'cell_held', bookingId: h.bookingId };
  }
  if (maxConcurrent(busy, interval) + 1 > lanes) return { blocked: true, reason: 'capacity' };
  return { blocked: false };
}

/** Most intervals of `list` running at the same minute inside `within`. */
function maxConcurrent(list, within) {
  const ev = [];
  for (const iv of list) {
    const a = Math.max(iv.start, within.start);
    const b = Math.min(iv.end, within.end);
    if (b > a) { ev.push([a, 1]); ev.push([b, -1]); }
  }
  ev.sort((x, y) => x[0] - y[0] || x[1] - y[1]);
  let cur = 0;
  let max = 0;
  for (const [, d] of ev) { cur += d; if (cur > max) max = cur; }
  return max;
}

/**
 * First lane (1..lanes) the job fits in; `preferLane` is tried first (a
 * booking keeps its lane while it still fits). null when none fits.
 */
function chooseLane({ cells, interval, holders, selfId = null, counts = COUNTS.all, lanes, marketId = null, preferLane = null }) {
  const order = [...new Set([...(Number.isInteger(preferLane) && preferLane >= 1 ? [preferLane] : []), ...Array.from({ length: lanes }, (_, i) => i + 1)])];
  for (const laneId of order) {
    if (!blockedBy({ cells, interval, holders, selfId, counts, laneId, lanes, marketId }).blocked) return laneId;
  }
  return null;
}

/**
 * Earliest safe operational start for a job at `labelMinutes`.
 *   - candidates: the label, then every counted holder's exact end (rounded up
 *     to START_STEP_MINUTES) inside [label, label + MAX_DELAY_MINUTES], never
 *     after `windowEndMinutes`;
 *   - the job must finish (service + prep/cleanup) by the workday end;
 *   - nothing counted may block it (blockedBy).
 * Returns null when no candidate works (callers then keep the label start and
 * the ordinary capacity checks reject it).
 */
function chooseStart({ labelMinutes, serviceMinutes, prepCleanupMinutes, travelBufferMinutes, fixedEndMinutes = null, workday, windowEndMinutes = null, cellsAt, holders, selfId = null, counts = COUNTS.all, maxDelayMinutes = MAX_DELAY_MINUTES, preferStartMinutes = null }) {
  if (![labelMinutes, serviceMinutes, prepCleanupMinutes, travelBufferMinutes].every(isNum)) return null;
  if (!workday || !isNum(workday.startMinutes) || !isNum(workday.endMinutes)) return null;
  const latest = Math.min(labelMinutes + maxDelayMinutes, isNum(windowEndMinutes) ? windowEndMinutes : Infinity);
  const ends = (holders || [])
    .filter((h) => !(selfId && String(h.bookingId) === String(selfId)) && counts(h) && h.exact)
    .map((h) => Math.ceil(h.exact.end / START_STEP_MINUTES) * START_STEP_MINUTES)
    .filter((m) => m > labelMinutes && m <= latest);
  // A request that already has a planned start keeps it while it is still
  // safe (a confirmation never pulls it earlier into a neighbour's time).
  const preferred = isNum(preferStartMinutes) && preferStartMinutes >= labelMinutes && preferStartMinutes <= latest ? [preferStartMinutes] : [];
  const candidates = [...preferred, ...[...new Set([labelMinutes, ...ends])].sort((a, b) => a - b)];
  for (const s of candidates) {
    if (s < workday.startMinutes) continue;
    let interval;
    if (isNum(fixedEndMinutes)) {
      // Conservative (unknown duration): occupied from the start to the end of the day.
      if (s >= fixedEndMinutes) { if (preferred.length && s === preferred[0]) continue; return null; }
      interval = { start: s, end: fixedEndMinutes };
    } else {
      const completion = s + serviceMinutes + prepCleanupMinutes;
      if (completion > workday.endMinutes) {
        if (preferred.length && s === preferred[0]) continue;
        return null; // later starts only finish later
      }
      interval = { start: s, end: completion + travelBufferMinutes };
    }
    if (!blockedBy({ cells: cellsAt(interval.end), interval, holders, selfId, counts }).blocked) return { startMinutes: s, delayMinutes: s - labelMinutes };
  }
  return null;
}

function windowEndFor(arrivalWindow) {
  const b = arrivalWindow && arrivalWindow !== 'anytime' ? WINDOW_BOUNDS_MINUTES[arrivalWindow] : null;
  return b ? b[1] : null;
}

/* --------------------------------------------- reservation under the lock */

/**
 * Inside the day lock: the other holders this booking may share a cell with,
 * because both exact intervals are known and disjoint. Read failures return an
 * empty set (no sharing: every holder counts, exactly as without this module).
 */
async function compatibleHoldersFor(booking, { nowMs = Date.now(), readBookings = null, counts = COUNTS.all, env = process.env } = {}) {
  const none = { ok: true, ids: new Set() };
  if (!booking) return none;
  const id = String(booking.id || booking.bookingId || '').trim();
  const parts = availability.isoDateParts(booking.preferredDate);
  if (!id || !parts) return none;
  const self = exactIntervalOf(booking, parts.iso);
  if (!self) return none;
  const SlotIndex = require('./slot-index');
  const { writes } = SlotIndex.spanWritesFor({ ...booking, isDraft: false, kind: 'booking' });
  const mine = new Set(writes.filter((w) => w.slotDate === parts.iso).map((w) => w.slotTime));
  if (!mine.size) return none;
  const lane = laneMarkerOf(booking.durationSnapshot && booking.durationSnapshot.interval);
  const Lanes = require('./capacity-lanes');
  if (lane && Lanes.lanesActive(env)) {
    // Several teams: the lane count comes from the APPROVED capacity read now,
    // under the lock (a reduction applies to every new decision). Unreadable
    // → one team (no sharing).
    const ctx = await Lanes.loadLanesContext({ env });
    const lanes = ctx.ok ? Lanes.lanesFor(ctx.policy, lane.marketId, parts.iso, booking.preferredTime) : 1;
    if (lanes > 1 || lane.laneId > 1) {
      const all = await loadDayHolders(parts.iso, { nowMs, readBookings });
      if (!all.ok) return none;
      const known = all.holders.map((h) => (h.marketId ? { ...h, marketId: Lanes.knownMarket(ctx.policy, h.marketId) } : h));
      const fit = blockedBy({ cells: [...mine], interval: self, holders: known, selfId: id, counts, laneId: lane.laneId, lanes: Math.max(1, lanes), marketId: lane.marketId });
      // Fits its lane and the simultaneous limit: every holder sharing a cell
      // is in another lane, another market or exactly disjoint.
      if (fit.blocked || lanes < 1) return none;
      return { ok: true, ids: new Set(all.holders.filter((h) => h.bookingId !== id && [...h.cells].some((c) => mine.has(c))).map((h) => h.bookingId)) };
    }
  }
  const day = await loadDayHolders(parts.iso, { nowMs, readBookings, recordsFor: (h) => h.bookingId !== id && [...h.cells].some((c) => mine.has(c)) });
  if (!day.ok) return none;
  const sharing = day.holders.filter((h) => h.bookingId !== id && [...h.cells].some((c) => mine.has(c)));
  if (!sharing.length) return none;
  // Sharing is only ever needed around a flexible reservation. Without one
  // (gate never used) two exact intervals sharing a cell always overlap.
  const selfFlex = !!plannedMarkerOf(booking.durationSnapshot && booking.durationSnapshot.interval);
  if (!selfFlex && !sharing.some((h) => h.flex)) return none;
  const LanesMod = require('./capacity-lanes');
  const marketsApart = LanesMod.lanesActive(env);
  const lctx = marketsApart ? await LanesMod.loadLanesContext({ env }) : null;
  const known = (m) => (lctx && lctx.ok ? LanesMod.knownMarket(lctx.policy, m) : DEFAULT_MARKET);
  const selfMarket = known(marketOfRecord(booking));
  const ids = new Set(sharing
    .filter((h) => h.exact && h.commitment !== null
      && (!overlaps(h.exact, self) || (marketsApart && h.marketId && known(h.marketId) !== selfMarket)))
    .map((h) => h.bookingId));
  return { ok: true, ids };
}

module.exports = {
  MAX_DELAY_MINUTES,
  READ_CONCURRENCY,
  DAY_READ_CONCURRENCY,
  MAX_FLEX_DAYS_PER_REQUEST,
  mapBounded,
  START_STEP_MINUTES,
  MARKER_SCHEMA_VERSION,
  COUNTS,
  DEFAULT_MARKET,
  laneMarkerOf,
  buildLaneMarker,
  plannedMarkerOf,
  laneOfRecord,
  marketOfRecord,
  cellSpan,
  maxConcurrent,
  chooseLane,
  flexMode,
  flexActive,
  dateSupportsFlex,
  teamsForDate,
  flexMarkerOf,
  buildMarker,
  exactIntervalOf,
  plannedStartSummary,
  loadDayHolders,
  blockedBy,
  chooseStart,
  windowEndFor,
  compatibleHoldersFor,
  refreshStamp,
  stampKey,
  listStampKeys,
  STAMP_PREFIX,
  readBookingsStrong,
  minutesLabel,
  slotMinutes,
};
