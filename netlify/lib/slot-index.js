'use strict';

/**
 * Slot occupancy index — answers "who holds this date/time?" without hydrating
 * the booking store.
 *
 * Why this exists: listBookingsForSlotLock() reads every record in
 * cd1-bookings. That scan now exceeds the Netlify function ceiling on the live
 * store (booking-availability?action=nearby returns 502 after ~40s), which is
 * what breaks card-save: submit-booking's draft pre-registration runs the same
 * scan and dies before it can answer.
 *
 * The index keeps one empty blob per hold, in its own store, with everything
 * the occupancy check needs encoded in the KEY:
 *
 *   <slotDate>/<slotTime>/<state>/<expiresAtMs>/<bookingId>
 *   2026-09-15/10:00/booked/0/CD1-ABC123
 *   2026-09-15/10:00/draft/1789459200000/CD1-DEF456
 *
 * so a check is one prefix list — keys only, zero payload fetches — instead of
 * a full-store hydration.
 *
 * Blobs stay authoritative. This is a derived index:
 *   - reads default ON (SLOT_INDEX_READS=0 forces the legacy full-store scan);
 *     leaving the scan as the hot path exceeds the function budget and returns
 *     an HTML 504 that checkout reports as "Booking backend returned an invalid response";
 *   - draft holds are written BEFORE the draft record, so a crash in between
 *     leaves an entry that makes the slot look busy (fail-closed) and expires
 *     on its own within DRAFT_SLOT_HOLD_MS;
 *   - submitted holds are written after the record, because an orphan there
 *     would block a real slot forever; drift is reported by
 *     scripts/verify-slot-index.js.
 */

const { DRAFT_SLOT_HOLD_MS, normalizePreferredTime, capacityForSlot, spannedSlotTimes } = require('./booking-schedule');
const { isoDateParts } = require('./operational-availability');
const { bookingRef } = require('./tech-security');

const SLOT_INDEX_STORE = 'cd1-slot-index';
const STATE_BOOKED = 'booked';
const STATE_DRAFT = 'draft';

/** Reads default ON — the full-store scan exceeds the Netlify function budget
 *  and returns an HTML 504 that checkout surfaces as "invalid response".
 *  Set SLOT_INDEX_READS=0 to force the legacy Blobs scan (tests / rollback). */
function slotIndexReadsEnabled(env = process.env) {
  const flag = String(env.SLOT_INDEX_READS || '').trim().toLowerCase();
  if (flag === '0' || flag === 'false' || flag === 'off') return false;
  if (flag === '1' || flag === 'true' || flag === 'on') return true;
  return true;
}

let _storeOverride = null;

// Call-scoped store (atomic checkout path): the same functions run against a
// strongly consistent store inside the capacity day lock. Unscoped calls are
// unchanged.
const { AsyncLocalStorage } = require('async_hooks');
const _scopedStore = new AsyncLocalStorage();

/** Run fn with every slot-index read and write going to `store`. */
function withSlotIndexStore(store, fn) {
  return _scopedStore.run(store, fn);
}

/** The call-scoped store (inside the capacity day lock), or null. */
function scopedSlotIndexStore() {
  return _scopedStore.getStore() || null;
}

// Flexible Arrival Start: inside the day lock, the reservation of `bookingId`
// may share a cell with holders whose exact interval is known to be disjoint
// (flexible-arrival-start.compatibleHoldersFor). Only reads that exclude that
// same booking skip them; every other read is unchanged.
const _compatible = new AsyncLocalStorage();

function withCompatibleHolders(bookingId, ids, fn) {
  if (!bookingId || !ids || !ids.size) return fn();
  return _compatible.run({ bookingId: String(bookingId), ids: new Set([...ids].map(String)) }, fn);
}

function compatibleSkip(excludeId, holderId) {
  const scope = _compatible.getStore();
  return !!(scope && excludeId && String(excludeId) === scope.bookingId && scope.ids.has(String(holderId)));
}

/** Test seam — same shape as ops-db.setOpsStoreOverride. */
function setSlotIndexStoreOverride(store) {
  _storeOverride = store || null;
}

function indexStoreUnavailable(err) {
  if (process.env.NETLIFY || process.env.AWS_LAMBDA_FUNCTION_NAME) return false;
  const message = String(err && err.message ? err.message : err || '');
  return message.includes('has not been configured to use Netlify Blobs');
}

async function slotIndexStore() {
  const scoped = _scopedStore.getStore();
  if (scoped) return scoped;
  if (_storeOverride) return _storeOverride;
  const { blobsStore } = require('./tech-security');
  return blobsStore(SLOT_INDEX_STORE);
}

/** bookingId is last so it can carry the '/' -free id without splitting concerns. */
function slotIndexKey({ slotDate, slotTime, state, expiresAtMs, bookingId }) {
  return [
    slotDate,
    slotTime,
    state,
    Math.max(0, Math.round(Number(expiresAtMs) || 0)),
    String(bookingId || '').replace(/\//g, '_'),
  ].join('/');
}

function decodeIndexPart(value) {
  const text = String(value || '');
  try { return decodeURIComponent(text); }
  catch { return text; }
}

function parseSlotIndexKey(key) {
  const parts = String(key || '').split('/');
  if (parts.length < 5) return null;
  const [slotDate, slotTime, state, expiresRaw, ...idParts] = parts;
  if (state !== STATE_BOOKED && state !== STATE_DRAFT) return null;
  const expiresAtMs = Number(expiresRaw);
  if (!Number.isFinite(expiresAtMs)) return null;
  return {
    key,
    slotDate: decodeIndexPart(slotDate),
    // Blob servers may list "8:00 AM" as "8:00%20AM". Keep the raw key for
    // delete, and compare occupancy on the decoded slot time.
    slotTime: decodeIndexPart(slotTime),
    state,
    expiresAtMs,
    bookingId: idParts.join('/'),
  };
}

function entryIsActive(entry, nowMs) {
  if (!entry) return false;
  if (entry.state === STATE_BOOKED) return true;
  return entry.expiresAtMs > nowMs;
}

/**
 * The hold a booking record represents.
 *
 * `active` mirrors booking-schedule.isActiveBookingForSlotLock exactly, so the
 * index and the scan can never disagree about what occupies a slot — a shared
 * test asserts the two agree case by case.
 *
 * The slot coordinates are returned even for an inactive record, because that
 * is what lets a cancellation clear its own entry without being handed the
 * previous version of the booking.
 *
 * @returns {{ active: boolean, slotDate: string|null, slotTime: string|null, state: string, expiresAtMs: number }}
 */
function slotHoldForBooking(booking, nowMs = Date.now()) {
  const parts = booking && typeof booking === 'object' ? isoDateParts(booking.preferredDate) : null;
  const slotTime = booking && typeof booking === 'object'
    ? normalizePreferredTime(booking.preferredTime)
    : null;
  const slot = {
    active: false,
    slotDate: parts ? parts.iso : null,
    slotTime: slotTime || null,
    state: STATE_BOOKED,
    expiresAtMs: 0,
  };
  if (!booking || typeof booking !== 'object') return slot;
  if (booking.archived || booking.isTest) return slot;
  if (!slot.slotDate || !slot.slotTime) return slot;

  const isDraft = booking.isDraft === true || String(booking.kind || '').toLowerCase() === 'draft';
  if (isDraft) {
    slot.state = STATE_DRAFT;
    const ts = Date.parse(booking.updatedAt || booking.createdAt || '');
    if (!Number.isFinite(ts)) return slot;
    slot.expiresAtMs = ts + DRAFT_SLOT_HOLD_MS;
    // An already-expired hold is not written; entries that expire later are
    // filtered at read time from the timestamp in their key.
    slot.active = slot.expiresAtMs > nowMs;
    return slot;
  }

  const { normalizeJobStatus } = require('./ops-schema');
  const js = normalizeJobStatus(booking);
  if (js === 'cancelled' || js === 'archived_test') return slot;
  const appt = String(booking.appointmentStatus || '').toLowerCase();
  if (appt === 'canceled' || appt === 'cancelled' || appt === 'rejected') return slot;
  const legacy = String(booking.status || '').toLowerCase();
  if (legacy === 'cancelled' || legacy === 'canceled' || legacy === 'rejected') return slot;

  slot.active = true;
  return slot;
}

async function listSlotEntries(store, prefix) {
  const out = [];
  const paged = store.list({ prefix, paginate: true });
  // An async list() returns a Promise of the paginator. Reading .blobs on
  // that Promise, or skipping it because a Promise is not itself iterable,
  // reports a full index as empty.
  const iterable = paged && typeof paged.then === 'function' ? await paged : paged;
  if (iterable && typeof iterable[Symbol.asyncIterator] === 'function') {
    for await (const page of iterable) {
      for (const blob of (page && page.blobs) || []) {
        const entry = parseSlotIndexKey(blob.key);
        if (entry) out.push(entry);
      }
    }
    return out;
  }
  const listing = iterable;
  for (const blob of (listing && listing.blobs) || []) {
    const entry = parseSlotIndexKey(blob.key);
    if (entry) out.push(entry);
  }
  return out;
}

/**
 * Active holds on one slot. Throws on any store failure so callers fall back to
 * the authoritative scan instead of reading a short list as "empty".
 */
async function readSlotHolds(slotDate, slotTime, { excludeId = null, nowMs = Date.now(), bookedOnly = false } = {}) {
  const parts = isoDateParts(slotDate);
  const time = normalizePreferredTime(slotTime);
  if (!parts || !time) return [];
  const store = await slotIndexStore();
  // Date prefix, then filter the decoded time. A time prefix such as
  // "2026-10-05/8:00 AM/" misses a stored key "2026-10-05/8:00%20AM/...".
  const entries = await listSlotEntries(store, `${parts.iso}/`);
  return entries.filter((e) => {
    if (e.slotTime !== time) return false;
    if (!entryIsActive(e, nowMs)) return false;
    if (bookedOnly && e.state !== STATE_BOOKED) return false;
    if (excludeId && String(e.bookingId) === String(excludeId)) return false;
    if (compatibleSkip(excludeId, e.bookingId)) return false;
    return true;
  });
}

/**
 * Indexed replacement for booking-schedule.hasSlotConflict.
 *
 * @returns {Promise<{ ok: true, conflict: boolean } | { ok: false, reason: string }>}
 *   ok:false means "index could not answer" — the caller must fall back.
 */
async function indexedSlotConflict(slotDate, slotTime, {
  excludeId = null,
  nowMs = Date.now(),
  config = null,
  bookedOnly = false,
} = {}) {
  if (!slotIndexReadsEnabled()) return { ok: false, reason: 'reads_disabled' };
  const parts = isoDateParts(slotDate);
  const time = normalizePreferredTime(slotTime);
  if (!parts || !time) return { ok: true, conflict: false };
  try {
    const holds = await readSlotHolds(parts.iso, time, { excludeId, nowMs, bookedOnly });
    const capacity = capacityForSlot(parts.iso, time, config, new Date(nowMs));
    return { ok: true, conflict: holds.length >= capacity };
  } catch (err) {
    console.warn('[slot-index] read_failed', err && err.message ? err.message : err);
    return { ok: false, reason: 'read_failed' };
  }
}

/** Occupancy counts for a whole day, shaped like booking-schedule.buildOccupancyMap. */
async function indexedOccupancyForDates(dates, { nowMs = Date.now() } = {}) {
  if (!slotIndexReadsEnabled()) return { ok: false, reason: 'reads_disabled' };
  try {
    const store = await slotIndexStore();
    const map = {};
    for (const date of dates || []) {
      const parts = isoDateParts(date);
      if (!parts) continue;
      const entries = await listSlotEntries(store, `${parts.iso}/`);
      for (const entry of entries) {
        if (!entryIsActive(entry, nowMs)) continue;
        const key = `${entry.slotDate}|${entry.slotTime}`;
        map[key] = (map[key] || 0) + 1;
      }
    }
    return { ok: true, occupancy: map };
  } catch (err) {
    console.warn('[slot-index] occupancy_failed', err && err.message ? err.message : err);
    return { ok: false, reason: 'read_failed' };
  }
}

/**
 * Booked reservations per date for Admin availability previews: booked-only
 * slot counts plus distinct bookings per date. Drafts are excluded (they
 * expire on their own). Reads dates with bounded parallelism.
 *
 * @returns {Promise<{ ok: true, occupancy, bookingsByDate } | { ok: false, reason }>}
 */
async function indexedReservationsForDates(dates, { nowMs = Date.now(), concurrency = 8 } = {}) {
  if (!slotIndexReadsEnabled()) return { ok: false, reason: 'reads_disabled' };
  const list = [...new Set((dates || []).map((d) => isoDateParts(d)).filter(Boolean).map((p) => p.iso))];
  try {
    const store = await slotIndexStore();
    const occupancy = {};
    const bookingsByDate = {};
    let cursor = 0;
    async function worker() {
      while (cursor < list.length) {
        const iso = list[cursor];
        cursor += 1;
        const entries = await listSlotEntries(store, `${iso}/`);
        const ids = new Set();
        for (const entry of entries) {
          if (entry.state !== STATE_BOOKED || !entryIsActive(entry, nowMs)) continue;
          const key = `${entry.slotDate}|${entry.slotTime}`;
          occupancy[key] = (occupancy[key] || 0) + 1;
          ids.add(String(entry.bookingId));
        }
        if (ids.size) bookingsByDate[iso] = ids.size;
      }
    }
    const workers = Array.from({ length: Math.max(1, Math.min(concurrency, list.length || 1)) }, worker);
    await Promise.all(workers);
    return { ok: true, occupancy, bookingsByDate };
  } catch (err) {
    console.warn('[slot-index] reservations_failed', err && err.message ? err.message : err);
    return { ok: false, reason: 'read_failed' };
  }
}

async function deleteHoldEntries(store, bookingId, hold) {
  if (!hold || !hold.slotDate) return;
  // Scan the whole date so a duration that occupies later slots is cleared
  // together with the start slot. Key format is unchanged.
  const entries = await listSlotEntries(store, `${hold.slotDate}/`);
  const stale = entries.filter((e) => String(e.bookingId) === String(bookingId));
  for (const entry of stale) {
    await store.delete(entry.key);
  }
}

function scheduleHoldDays(booking) {
  const days = booking && booking.appointmentSchedule && booking.appointmentSchedule.days;
  if (!Array.isArray(days)) return [];
  return days.filter((day) => day && day.date && Array.isArray(day.slots) && day.slots.length);
}

async function deleteBookingHolds(store, bookingId, booking) {
  const dates = new Set();
  const hold = booking ? slotHoldForBooking(booking) : null;
  if (hold && hold.slotDate) dates.add(hold.slotDate);
  for (const day of scheduleHoldDays(booking)) dates.add(day.date);
  for (const date of dates) {
    await deleteHoldEntries(store, bookingId, { slotDate: date });
  }
}

/* ------------------------------------------------ occupancy incidents (F1)
 * A confirmed booking whose span could not be verified or repaired leaves a
 * durable marker per date: incident/<date>/<bookingId>~open. While a marker is
 * open, no other booking can reserve on that date (fail closed); the marker is
 * cleared only by reconcileOccupancyIncidents() once the span is verified.
 */
const INCIDENT_PREFIX = 'incident/';
const incidentKey = (date, bookingId) => `${INCIDENT_PREFIX}${date}/${encodeURIComponent(bookingId)}~open`;

function spanDates(booking) {
  const { next, writes } = spanWritesFor(booking);
  const dates = new Set(writes.map((w) => w.slotDate).filter(Boolean));
  if (!dates.size && next && next.slotDate) dates.add(next.slotDate);
  return [...dates];
}

async function rawKeys(store, prefix) {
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

async function recordOccupancyIncident(booking, { reason = 'span_unverified', nowIso = new Date().toISOString() } = {}) {
  const bookingId = String(booking?.id || booking?.bookingId || '').trim();
  const dates = spanDates(booking);
  try {
    const store = await slotIndexStore();
    const keys = [];
    for (const date of dates) {
      const key = incidentKey(date, bookingId);
      await store.setJSON(key, { bookingId, date, reason, at: nowIso });
      const saved = await store.get(key, { type: 'json', consistency: 'strong' });
      if (!saved || String(saved.bookingId) !== bookingId) throw new Error('incident_not_durable');
      keys.push(key);
    }
    if (reason === 'confirmation_verifying') {
      console.log('[slot-index] OCCUPANCY_VERIFICATION_OPEN', { bookingRef: bookingRef(bookingId), dates, reason });
    } else {
      console.error('[slot-index] OCCUPANCY_INCIDENT_OPEN', { bookingRef: bookingRef(bookingId), dates, reason });
    }
    return { ok: true, dates, keys };
  } catch (err) {
    console.error('[slot-index] OCCUPANCY_INCIDENT_UNRECORDED', { bookingRef: bookingRef(bookingId), dates, message: String(err && err.message || err).slice(0, 120) });
    return { ok: false, dates, keys: [] };
  }
}

/** Open incidents of other bookings on any of the dates. Throws on store failure. */
async function foreignIncidentDates(store, dates, bookingId) {
  const hit = [];
  for (const date of dates) {
    const keys = await rawKeys(store, `${INCIDENT_PREFIX}${date}/`);
    if (keys.some((k) => decodeURIComponent(k.slice(INCIDENT_PREFIX.length + date.length + 1).replace(/~open$/, '')) !== String(bookingId))) hit.push(date);
  }
  return hit;
}

async function hasForeignOccupancyIncident(dates, bookingId) {
  return (await foreignIncidentDates(await slotIndexStore(), dates, bookingId)).length > 0;
}

async function listOccupancyIncidents() {
  const store = await slotIndexStore();
  const keys = await rawKeys(store, INCIDENT_PREFIX);
  const out = [];
  for (const key of keys) {
    const m = /^incident\/(\d{4}-\d{2}-\d{2})\/(.+)~open$/.exec(key);
    if (m) out.push({ key, date: m[1], bookingId: decodeURIComponent(m[2]) });
  }
  return out;
}

// Mirrors the engine commitment rule (not imported: slot-index stays
// engine-free). Conservative: any started job status counts as confirmed.
function isConfirmedBooking(b) {
  if (!b) return false;
  const appt = String(b.appointmentStatus || '').toLowerCase();
  const job = String(b.jobStatus || '').toLowerCase();
  const st = String(b.status || '').toLowerCase();
  if ([appt, job, st].some((v) => ['cancelled', 'canceled', 'rejected', 'archived_test'].includes(v))) return false;
  if (b.isDraft === true || String(b.kind || '').toLowerCase() === 'draft') return false;
  return appt === 'confirmed' || st === 'confirmed' || !['', 'not_started', 'pending', 'pending_review'].includes(job);
}

/**
 * F1 reconciliation (request-expiry-sweep, every 15 min): an incident of a
 * booking that is no longer confirmed is closed; a confirmed booking gets its
 * span verified or re-reserved; otherwise the day stays blocked. Never throws.
 */
async function reconcileOccupancyIncidents({ readBooking, withDayLocks, nowMs = Date.now() } = {}) {
  const summary = { ok: true, open: 0, closed: 0, repaired: 0, stillOpen: 0, errors: 0 };
  let incidents;
  try {
    incidents = await listOccupancyIncidents();
  } catch (err) {
    console.error('[occupancy-reconcile] OCCUPANCY_INCIDENTS_UNREADABLE', String(err && err.message || err).slice(0, 120));
    return { ...summary, ok: false, error: 'incidents_unreadable' };
  }
  summary.open = incidents.length;
  const read = readBooking || (async (id) => {
    const store = await require('./booking-repository').getStore();
    return store.get(id, { type: 'json', consistency: 'strong' });
  });
  const grouped = new Map();
  for (const incident of incidents) {
    if (!grouped.has(incident.bookingId)) grouped.set(incident.bookingId, []);
    grouped.get(incident.bookingId).push(incident);
  }
  const lockDays = withDayLocks || require('./checkout-capacity').withCapacityLock;
  for (const [bookingId, rows] of grouped) {
    try {
      const dates = [...new Set([...rows.map((row) => row.date), ...spanDates(await read(bookingId))])].sort();
      const result = await lockDays(dates, async () => {
        const booking = await read(bookingId);
        if (!spanDates(booking).every((date) => dates.includes(date))) return { ok: false, error: 'reconciliation_span_changed' };
        const active = isConfirmedBooking(booking);
        if (active) {
          let ready = await bookedSpanReady(booking, nowMs);
          if (!ready.ok || !ready.complete) {
            const repair = await reserveBookedSpan(booking, nowMs, { preserveExisting: true });
            if (!repair.ok || repair.skipped) return { ok: false, error: 'occupancy_unverified' };
            ready = await bookedSpanReady(booking, nowMs);
          }
          if (!ready.ok || !ready.complete) return { ok: false, error: 'occupancy_unverified' };
          const durable = await resolveBookingReconciliation(booking, nowMs, { byWorker: true });
          if (!durable.ok) return { ok: false, error: durable.error };
        }
        for (const row of rows) {
          const closed = await closeOccupancyIncident(row.key).catch(() => ({ ok: false }));
          if (closed.ok) summary[active ? 'repaired' : 'closed'] += 1;
          else {
            summary.errors += 1;
            summary.stillOpen += 1;
          }
        }
        return { ok: true };
      });
      if (!result.ok) {
        summary.stillOpen += rows.length;
        if (result.error !== 'occupancy_unverified') summary.errors += 1;
        console.error('[occupancy-reconcile] OCCUPANCY_INCIDENT_STILL_OPEN', { dates, bookingRef: bookingRef(bookingId), reason: result.error });
      }
    } catch (err) {
      summary.errors += 1;
      summary.stillOpen += rows.length;
      console.error('[occupancy-reconcile] OCCUPANCY_RECONCILE_ERROR', String(err && err.message || err).slice(0, 120));
    }
  }
  if (summary.stillOpen) summary.ok = false;
  return summary;
}


async function closeOccupancyIncident(key) {
  const store = await slotIndexStore();
  await store.delete(key);
  const remaining = await store.get(key, { type: 'json', consistency: 'strong' });
  return remaining ? { ok: false, error: 'incident_close_unverified' } : { ok: true };
}

function reconciliationIsOpen(booking) {
  const state = booking && booking.capacityReconciliation;
  return !!(state && typeof state === 'object' && state.status !== 'resolved');
}

async function resolveBookingReconciliation(booking, nowMs = Date.now(), { byWorker = false } = {}) {
  if (!reconciliationIsOpen(booking)) return { ok: true, booking };
  const id = String(booking && (booking.id || booking.bookingId) || '').trim();
  if (!id) return { ok: false, error: 'missing_booking_id' };
  try {
    const repo = require('./booking-repository');
    for (let attempt = 0; attempt < 4; attempt += 1) {
      const current = await repo.getBookingRecord(id, { requireStrong: true });
      if (!current.exists || !current.booking) return { ok: false, error: 'not_found' };
      if (!isConfirmedBooking(current.booking) || confirmationSpanKey(current.booking) !== confirmationSpanKey(booking)) {
        return { ok: false, error: 'reconciliation_span_changed' };
      }
      if (!reconciliationIsOpen(current.booking)) return { ok: true, booking: current.booking };
      const expected = Math.max(0, Math.round(Number(current.booking.bookingVersion) || 0));
      const committed = await repo.commitBooking({
        bookingId: id,
        expectedBookingVersion: expected,
        nextAggregate: {
          ...current.booking,
          capacityReconciliation: null,
          occupancyVerifiedAt: new Date(nowMs).toISOString(),
          ...(byWorker ? { occupancyRecoveredByWorker: true } : {}),
          updatedAt: new Date(nowMs).toISOString(),
        },
        syncSlots: false,
      });
      if (committed.ok) return { ok: true, booking: committed.booking };
      if (committed.error !== 'version_conflict') return { ok: false, error: committed.error || 'reconciliation_commit_failed' };
    }
    return { ok: false, error: 'version_conflict' };
  } catch (err) {
    return { ok: false, error: 'reconciliation_commit_failed', message: String(err && err.message || err).slice(0, 120) };
  }
}

function confirmationSpanKey(booking) {
  return spanWritesFor(booking).writes.map(slotIdentity).sort().join('\n');
}

function holdSlotTimes(booking, hold) {
  if (!hold || !hold.slotDate || !hold.slotTime) return [];
  const span = spannedSlotTimes(
    hold.slotDate,
    hold.slotTime,
    booking && booking.appointmentDurationMinutes
  );
  if (span.ok && span.slots.length) return span.slots;
  return [hold.slotTime];
}

/**
 * Bring the index in line with a booking record.
 *
 * @param {object} booking current record (post-write for submitted, pre-write for drafts)
 * @param {object} [opts.previous] the record as it was, when the slot may have moved
 * @returns {Promise<{ ok: boolean, wrote?: string|null, error?: string }>} never throws
 */
const SYNC_GENERATION_PREFIX = 'sync-generation/';
const bookingSyncGates = new Map();
let _syncLockFactory = null;

/** Test seam for the cross-instance booking lock. */
function setSlotIndexSyncLockFactory(fn) {
  _syncLockFactory = typeof fn === 'function' ? fn : null;
}

function withBookingSyncGate(bookingId, work) {
  const key = String(bookingId);
  const previous = bookingSyncGates.get(key) || Promise.resolve();
  const next = previous.catch(() => {}).then(work);
  bookingSyncGates.set(key, next);
  return next.finally(() => {
    if (bookingSyncGates.get(key) === next) bookingSyncGates.delete(key);
  });
}

/**
 * Serialize the complete write/verify/cleanup replacement for one booking.
 * Netlify instances use the existing bounded PostgreSQL advisory lock. Local
 * tooling keeps the in-process gate so it does not require production DB
 * access. A missing production lock fails before any index mutation.
 */
function withBookingSyncLock(bookingId, work) {
  if (_syncLockFactory) {
    return _syncLockFactory().withLock([`slot-index:${bookingId}`], work);
  }
  if (process.env.NETLIFY || process.env.AWS_LAMBDA_FUNCTION_NAME) {
    return require('./postgres-advisory-lock').createPostgresLock()
      .withLock([`slot-index:${bookingId}`], work);
  }
  return withBookingSyncGate(bookingId, work);
}

function desiredIndexEntries(booking, bookingId) {
  const next = slotHoldForBooking(booking);
  if (!next.active) return { next, entries: [] };
  const scheduled = scheduleHoldDays(booking);
  const writes = scheduled.length
    ? scheduled.flatMap((day) => day.slots.map((slotTime) => ({ slotDate: day.date, slotTime })))
    : holdSlotTimes(booking, next).map((slotTime) => ({ slotDate: next.slotDate, slotTime }));
  const entries = writes.filter((slot) => slot.slotDate && slot.slotTime).map((slot) => ({
    slotDate: slot.slotDate,
    slotTime: normalizePreferredTime(slot.slotTime) || slot.slotTime,
    state: next.state,
    expiresAtMs: next.expiresAtMs,
    bookingId,
  }));
  return { next, entries };
}

function indexEntryIdentity(entry) {
  return [entry.slotDate, normalizePreferredTime(entry.slotTime) || entry.slotTime, entry.state, Math.max(0, Math.round(Number(entry.expiresAtMs) || 0)), String(entry.bookingId)].join('|');
}

function syncGenerationOf(booking) {
  return {
    version: Math.max(0, Math.round(Number(booking && booking.bookingVersion) || 0)),
    updatedAtMs: Math.max(0, Date.parse(booking && booking.updatedAt || '') || 0),
  };
}

function compareSyncGeneration(a, b) {
  const av = Math.max(0, Number(a && a.version) || 0);
  const bv = Math.max(0, Number(b && b.version) || 0);
  if (av !== bv) return av - bv;
  return Math.max(0, Number(a && a.updatedAtMs) || 0) - Math.max(0, Number(b && b.updatedAtMs) || 0);
}

function targetSignature(entries) {
  return entries.map(indexEntryIdentity).sort().join('\n');
}

async function readSyncMarker(store, key) {
  if (typeof store.getWithMetadata !== 'function') return { supported: false, doc: null, etag: null };
  const result = await store.getWithMetadata(key, { type: 'json', consistency: 'strong' });
  return { supported: true, doc: result && result.data || null, etag: result && result.etag || null };
}

async function claimSyncGeneration(store, bookingId, generation, entries) {
  const key = `${SYNC_GENERATION_PREFIX}${encodeURIComponent(bookingId)}`;
  const signature = targetSignature(entries);
  const token = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const current = await readSyncMarker(store, key);
    if (!current.supported) return { ok: true, distributed: false, key, token, previousTargets: [] };
    if (current.doc && compareSyncGeneration(current.doc.generation, generation) > 0) {
      return { ok: false, stale: true, error: 'stale_generation' };
    }
    if (current.doc && compareSyncGeneration(current.doc.generation, generation) === 0
      && current.doc.signature && current.doc.signature !== signature) {
      return { ok: false, error: 'ambiguous_generation' };
    }
    if (current.doc && !current.etag) return { ok: false, error: 'generation_cas_unavailable' };
    const doc = { bookingId, generation, signature, targets: entries, token, claimedAt: new Date().toISOString() };
    const options = current.doc ? { onlyIfMatch: current.etag } : { onlyIfNew: true };
    const result = typeof store.set === 'function'
      ? await store.set(key, JSON.stringify(doc), options)
      : await store.setJSON(key, doc, options);
    if (result && result.modified === false) continue;
    const verified = await readSyncMarker(store, key);
    if (verified.doc && verified.doc.token === token) {
      return { ok: true, distributed: true, key, token, previousTargets: Array.isArray(current.doc && current.doc.targets) ? current.doc.targets : [] };
    }
  }
  return { ok: false, error: 'generation_conflict' };
}

async function currentSyncClaim(store, claim) {
  if (!claim.distributed) return true;
  const current = await readSyncMarker(store, claim.key);
  return current.doc?.token === claim.token;
}

function datesFromEntries(entries) {
  return new Set((entries || []).map((entry) => entry && entry.slotDate).filter(Boolean));
}

async function deleteOwnEntriesExcept(store, bookingId, dates, keepEntries) {
  const keep = new Set((keepEntries || []).map(indexEntryIdentity));
  for (const date of dates) {
    const entries = await listSlotEntries(store, `${date}/`);
    for (const entry of entries) {
      if (String(entry.bookingId) !== String(bookingId)) continue;
      if (keep.has(indexEntryIdentity(entry))) continue;
      await store.delete(entry.key);
    }
  }
}

async function verifyDesiredEntries(store, bookingId, desired) {
  const wanted = new Set(desired.map(indexEntryIdentity));
  if (!wanted.size) return true;
  const found = new Set();
  for (const date of datesFromEntries(desired)) {
    const entries = await listSlotEntries(store, `${date}/`);
    for (const entry of entries) {
      if (String(entry.bookingId) === String(bookingId)) found.add(indexEntryIdentity(entry));
    }
  }
  for (const identity of wanted) if (!found.has(identity)) return false;
  return true;
}

async function syncSlotIndex(booking, { previous = null } = {}) {
  const bookingId = String(booking?.id || booking?.bookingId || '').trim();
  if (!bookingId) return { ok: false, error: 'missing_booking_id' };
  const runtime = !!(process.env.NETLIFY || process.env.AWS_LAMBDA_FUNCTION_NAME);
  const desired = desiredIndexEntries(booking, bookingId);
  const prior = previous ? desiredIndexEntries(previous, bookingId) : null;
  const dates = [...new Set([
    ...datesFromEntries([...desired.entries, ...(prior?.entries || [])]),
    desired.next.slotDate, prior?.next.slotDate,
  ].filter(Boolean))];
  const sync = () => withBookingSyncLock(bookingId, async () => {
      const store = await slotIndexStore();
      if (runtime && desired.next.state !== STATE_DRAFT) {
        const { getBookingRecord } = require('./booking-repository');
        const current = await getBookingRecord(bookingId, { requireStrong: true });
        if (!current.exists) return { ok: false, error: 'booking_unverified' };
        if (compareSyncGeneration(syncGenerationOf(current.booking), syncGenerationOf(booking)) > 0) {
          return { ok: true, wrote: null, wroteCount: 0, skipped: 'stale_generation' };
        }
      }
      if (desired.next.state === STATE_DRAFT
        && (await foreignIncidentDates(store, datesFromEntries(desired.entries), bookingId)).length) {
        return { ok: false, error: 'booking_slot_unavailable', occupancyIncident: true };
      }
      const claim = await claimSyncGeneration(store, bookingId, syncGenerationOf(booking), desired.entries);
      if (!claim.ok) {
        if (claim.stale) return { ok: true, wrote: null, wroteCount: 0, skipped: 'stale_generation' };
        return { ok: false, error: claim.error || 'generation_conflict' };
      }

      let wrote = null;
      try {
        for (const entry of desired.entries) {
          const key = slotIndexKey(entry);
          await store.setJSON(key, 1);
          wrote = key;
        }
      } catch (writeErr) {
        // Write-first replacement: never delete the previous occupancy after a
        // partial target write. Extra own keys over-protect; missing keys do not
        // appear because the old generation is still present.
        const message = writeErr && writeErr.message ? writeErr.message : String(writeErr);
        console.warn('[slot-index] sync_failed', { bookingRef: bookingRef(bookingId), message, occupancyRetained: true });
        return { ok: false, error: 'partial_reservation_retained', message };
      }

      if (!(await verifyDesiredEntries(store, bookingId, desired.entries))) {
        return { ok: false, error: 'occupancy_write_unverified' };
      }

      if (!(await currentSyncClaim(store, claim))) {
        return { ok: false, error: 'superseded_generation' };
      }

      const cleanupDates = runtime ? dates : new Set([...dates, ...datesFromEntries(claim.previousTargets)]);
      await deleteOwnEntriesExcept(store, bookingId, cleanupDates, desired.entries);
      if (!(await verifyDesiredEntries(store, bookingId, desired.entries))) {
        return { ok: false, error: 'occupancy_replacement_unverified' };
      }
      return { ok: true, wrote, wroteCount: desired.entries.length };
  });
  try {
    // Match the lock order of confirmation and rescheduling. Cleanup is
    // limited to the dates held by this operation.
    return await (runtime ? require('./checkout-capacity').withCapacityLock(dates, sync) : sync());
  } catch (err) {
    const message = err && (err.code || err.message) ? String(err.code || err.message) : String(err);
    console.warn('[slot-index] sync_failed', { bookingRef: bookingRef(bookingId), message });
    return { ok: false, error: message };
  }
}

function spanWritesFor(booking) {
  const next = slotHoldForBooking({ ...booking, isDraft: false, kind: 'booking' });
  const scheduled = scheduleHoldDays(booking);
  const writes = scheduled.length
    ? scheduled.flatMap((day) => day.slots.map((slotTime) => ({ slotDate: day.date, slotTime })))
    : holdSlotTimes(booking, next).map((slotTime) => ({ slotDate: next.slotDate, slotTime }));
  return { next, writes: writes.filter((slot) => slot.slotDate && slot.slotTime) };
}

/**
 * Every required slot has a non-expiring booked key for this booking.
 * ok:false means the index could not be read. complete:false means the read
 * succeeded and at least one required slot is missing.
 */
async function bookedSpanReady(booking, nowMs = Date.now()) {
  const bookingId = String(booking?.id || booking?.bookingId || '').trim();
  if (!bookingId) return { ok: false, reason: 'missing_booking_id', complete: false };
  const { writes } = spanWritesFor(booking);
  if (!writes.length) return { ok: false, reason: 'missing_span', complete: false };
  try {
    for (const slot of writes) {
      const holds = await readSlotHolds(slot.slotDate, slot.slotTime, { nowMs });
      const mine = holds.some((hold) => (
        String(hold.bookingId) === bookingId && hold.state === STATE_BOOKED
      ));
      if (!mine) return { ok: true, complete: false, wroteCount: writes.length };
    }
    return { ok: true, complete: true, wroteCount: writes.length };
  } catch (err) {
    if (indexStoreUnavailable(err)) return { ok: true, complete: true, skipped: 'unconfigured' };
    return { ok: false, reason: 'read_failed', complete: false, message: err && err.message };
  }
}

/**
 * True when other bookings already fill this slot. Capacity comes from the
 * caller's resolved availability config; without one it stays at the
 * conservative historical value of 1 (never over-admits).
 */
async function foreignHoldBlocks(slot, bookingId, nowMs, config = null) {
  const holds = await readSlotHolds(slot.slotDate, slot.slotTime, {
    excludeId: bookingId,
    nowMs,
    bookedOnly: true,
  });
  const capacity = capacityForSlot(slot.slotDate, slot.slotTime, config, new Date(nowMs));
  return holds.length >= capacity;
}

const SPAN_CLAIM_STALE_MS = 15 * 1000;
const spanGates = new Map();

function withSpanGate(writes, work) {
  const keys = [...new Set(writes.map((slot) => `${slot.slotDate}|${slot.slotTime}`))].sort();
  const previous = Promise.all(keys.map((key) => spanGates.get(key) || Promise.resolve()));
  let release;
  const gate = new Promise((done) => { release = done; });
  const tail = previous.then(() => gate, () => gate);
  for (const key of keys) spanGates.set(key, tail);
  return previous.then(async () => {
    try {
      return await work();
    } finally {
      release();
      for (const key of keys) {
        if (spanGates.get(key) === tail) spanGates.delete(key);
      }
    }
  });
}

async function claimSpan(store, writes, bookingId) {
  if (!store || typeof store.set !== 'function') return { ok: true, owned: [] };
  const nonce = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
  const owned = [];
  for (const slot of writes) {
    const key = `span-claim/${slot.slotDate}/${encodeURIComponent(slot.slotTime)}`;
    const payload = JSON.stringify({ bookingId, nonce, at: new Date().toISOString() });
    let result = await store.set(key, payload, { onlyIfNew: true });
    if (result && result.modified === false) {
      const existing = await store.get(key, { type: 'json' }).catch(() => null);
      const age = Date.now() - Date.parse(existing && existing.at || '');
      const same = existing && String(existing.bookingId) === String(bookingId);
      if (!same && !(Number.isFinite(age) && age > SPAN_CLAIM_STALE_MS)) {
        await deleteKeys(store, owned);
        return { ok: false, owned: [] };
      }
      if (!same) await store.delete(key);
      result = await store.set(key, payload, { onlyIfNew: true });
      if (result && result.modified === false) {
        await deleteKeys(store, owned);
        return { ok: false, owned: [] };
      }
    }
    const seen = await store.get(key, { type: 'text' }).catch(() => null);
    if (seen && !String(seen).includes(nonce)) {
      await deleteKeys(store, owned);
      return { ok: false, owned: [] };
    }
    owned.push(key);
  }
  return { ok: true, owned };
}

async function deleteKeys(store, keys) {
  for (const key of keys) {
    await store.delete(key);
  }
}

async function deleteDraftHoldsOnly(store, bookingId, writes) {
  const dates = new Set(writes.map((slot) => slot.slotDate));
  for (const date of dates) {
    const entries = await listSlotEntries(store, `${date}/`);
    for (const entry of entries) {
      if (String(entry.bookingId) !== String(bookingId)) continue;
      if (entry.state !== STATE_DRAFT) continue;
      await store.delete(entry.key);
    }
  }
}

/**
 * Write every booked slot for a finalize without dropping draft holds first.
 * A partial write deletes only the booked keys from this attempt. Draft holds
 * and every other booking's keys stay. Callers must not confirm the customer
 * unless ok is true.
 */
async function reserveBookedSpan(booking, nowMs = Date.now(), opts = {}) {
  const config = opts && opts.config ? opts.config : null;
  const bookingId = String(booking?.id || booking?.bookingId || '').trim();
  if (!bookingId) return { ok: false, error: 'missing_booking_id' };
  const { next, writes } = spanWritesFor(booking);
  if (!next.active || !writes.length) return { ok: false, error: 'missing_span' };

  return withSpanGate(writes, async () => {
    let claim = { ok: true, owned: [] };
    try {
      const store = await slotIndexStore();
      const blockedDates = await foreignIncidentDates(store, [...new Set(writes.map((w) => w.slotDate).filter(Boolean))], bookingId);
      if (blockedDates.length) return { ok: false, error: 'booking_slot_unavailable', occupancyIncident: true };
      for (const slot of writes) {
        if (await foreignHoldBlocks(slot, bookingId, nowMs, config)) {
          return { ok: false, error: 'booking_slot_unavailable' };
        }
      }

      claim = await claimSpan(store, writes, bookingId);
      if (!claim.ok) return { ok: false, error: 'booking_slot_unavailable' };

      const written = [];
      const existing = new Set();
      if (opts.preserveExisting) {
        for (const date of datesFromEntries(writes)) {
          const entries = await listSlotEntries(store, `${date}/`);
          for (const entry of entries) {
            if (entry.bookingId === bookingId && entry.state === STATE_BOOKED) existing.add(slotIdentity(entry));
          }
        }
      }
      try {
        for (const slot of writes) {
          if (existing.has(slotIdentity(slot))) continue;
          const key = slotIndexKey({
            ...next,
            slotDate: slot.slotDate,
            slotTime: slot.slotTime,
            bookingId,
          });
          await store.setJSON(key, 1);
          written.push(key);
        }
      } catch (writeErr) {
        if (indexStoreUnavailable(writeErr) && written.length === 0) {
          return { ok: true, wroteCount: 0, skipped: 'unconfigured' };
        }
        try { await deleteKeys(store, written); } catch { /* drafts and other bookings stay */ }
        const message = writeErr && writeErr.message ? writeErr.message : String(writeErr);
        console.warn('[slot-index] sync_failed', { bookingRef: bookingRef(bookingId), message, rolledBack: true });
        return { ok: false, error: 'partial_reservation_rejected', message };
      }

      for (const slot of writes) {
        if (await foreignHoldBlocks(slot, bookingId, nowMs, config)) {
          try { await deleteKeys(store, written); } catch { /* keep other bookings */ }
          return { ok: false, error: 'booking_slot_unavailable' };
        }
      }

      await deleteDraftHoldsOnly(store, bookingId, writes);
      return { ok: true, wroteCount: writes.length };
    } catch (err) {
      if (indexStoreUnavailable(err)) return { ok: true, wroteCount: 0, skipped: 'unconfigured' };
      const message = err && err.message ? err.message : String(err);
      console.warn('[slot-index] sync_failed', { bookingRef: bookingRef(bookingId), message });
      return { ok: false, error: message };
    } finally {
      if (claim.owned && claim.owned.length) {
        try {
          const store = await slotIndexStore();
          await deleteKeys(store, claim.owned);
        } catch { /* booked keys remain the occupancy lock */ }
      }
    }
  });
}

function slotIdentity(slot) {
  const parts = isoDateParts(slot && slot.slotDate);
  const time = normalizePreferredTime(slot && slot.slotTime);
  if (!parts || !time) return '';
  return `${parts.iso}|${time}`;
}

/**
 * Move booked occupancy onto the next span before the booking record changes.
 * Old keys stay until releaseBookedSlots. Overlap is not rewritten. A failed
 * write deletes only the keys this attempt added. An unconfigured index is
 * not success: reschedule must fail closed when the index cannot answer.
 */
async function relocateBookedSpan({ previous, next, nowMs = Date.now(), config = null } = {}) {
  if (!slotIndexReadsEnabled()) {
    return { ok: false, error: 'booking_verification_unavailable' };
  }
  const bookingId = String(
    (next && (next.id || next.bookingId))
    || (previous && (previous.id || previous.bookingId))
    || ''
  ).trim();
  if (!bookingId) return { ok: false, error: 'missing_booking_id' };

  const previousWrites = spanWritesFor(previous || {}).writes;
  const planned = spanWritesFor(next || {});
  if (!planned.next.active || !planned.writes.length) {
    return { ok: false, error: 'missing_span' };
  }
  const nextWrites = planned.writes;

  return withSpanGate([...previousWrites, ...nextWrites], async () => {
    let claim = { ok: true, owned: [] };
    const added = [];
    try {
      const store = await slotIndexStore();
      const blocked = await foreignIncidentDates(store, datesFromEntries(nextWrites), bookingId);
      if (blocked.length) return { ok: false, error: 'booking_slot_unavailable', occupancyIncident: true, added: [] };
      const missing = [];
      for (const slot of nextWrites) {
        const holds = await readSlotHolds(slot.slotDate, slot.slotTime, { nowMs });
        const mine = holds.some((hold) => (
          String(hold.bookingId) === bookingId && hold.state === STATE_BOOKED
        ));
        if (!mine) missing.push(slot);
      }

      for (const slot of nextWrites) {
        if (await foreignHoldBlocks(slot, bookingId, nowMs, config)) {
          return { ok: false, error: 'booking_slot_unavailable', added: [] };
        }
      }

      claim = await claimSpan(store, nextWrites, bookingId);
      if (!claim.ok) return { ok: false, error: 'booking_slot_unavailable', added: [] };

      try {
        for (const slot of missing) {
          const key = slotIndexKey({
            ...planned.next,
            slotDate: slot.slotDate,
            slotTime: slot.slotTime,
            bookingId,
          });
          await store.setJSON(key, 1);
          added.push(key);
        }
      } catch (writeErr) {
        try { await deleteKeys(store, added); } catch { /* old keys and other bookings stay */ }
        const message = writeErr && writeErr.message ? writeErr.message : String(writeErr);
        console.warn('[slot-index] sync_failed', { bookingRef: bookingRef(bookingId), message, rolledBack: true });
        return { ok: false, error: 'partial_reservation_rejected', message, added: [] };
      }

      for (const slot of nextWrites) {
        if (await foreignHoldBlocks(slot, bookingId, nowMs, config)) {
          try { await deleteKeys(store, added); } catch { /* keep overlap and other bookings */ }
          return { ok: false, error: 'booking_slot_unavailable', added: [] };
        }
      }

      const nextIds = new Set(nextWrites.map(slotIdentity));
      const seen = new Set();
      const obsolete = [];
      for (const slot of previousWrites) {
        const id = slotIdentity(slot);
        if (!id || nextIds.has(id) || seen.has(id)) continue;
        seen.add(id);
        const [slotDate, slotTime] = id.split('|');
        obsolete.push({ slotDate, slotTime });
      }
      return { ok: true, added, obsolete, writes: nextWrites };
    } catch (err) {
      try {
        const store = await slotIndexStore();
        if (added.length) await deleteKeys(store, added);
      } catch { /* fail closed: do not drop the previous occupancy */ }
      const message = err && err.message ? err.message : String(err);
      console.warn('[slot-index] sync_failed', { bookingRef: bookingRef(bookingId), message });
      return { ok: false, error: 'booking_verification_unavailable', message, added: [] };
    } finally {
      if (claim.owned && claim.owned.length) {
        try {
          const store = await slotIndexStore();
          await deleteKeys(store, claim.owned);
        } catch { /* booked keys remain the occupancy lock */ }
      }
    }
  });
}

/**
 * Delete only this booking's keys on the listed slots. Missing keys are
 * already released. Another customer's key on the same slot stays.
 */
async function releaseBookedSlots(bookingId, slots) {
  const id = String(bookingId || '').trim();
  if (!id) return { ok: false, error: 'missing_booking_id' };
  if (!slotIndexReadsEnabled()) return { ok: false, error: 'booking_verification_unavailable' };

  const wanted = new Map();
  for (const slot of slots || []) {
    const ident = slotIdentity(slot);
    if (!ident) continue;
    const [date, time] = ident.split('|');
    if (!wanted.has(date)) wanted.set(date, new Set());
    wanted.get(date).add(time);
  }
  if (!wanted.size) return { ok: true, released: 0 };

  try {
    const store = await slotIndexStore();
    for (const [date, times] of wanted) {
      const entries = await listSlotEntries(store, `${date}/`);
      for (const entry of entries) {
        if (String(entry.bookingId) !== id) continue;
        if (!times.has(entry.slotTime)) continue;
        await store.delete(entry.key);
      }
    }
    for (const [date, times] of wanted) {
      const entries = await listSlotEntries(store, `${date}/`);
      for (const entry of entries) {
        if (String(entry.bookingId) !== id) continue;
        if (times.has(entry.slotTime)) return { ok: false, error: 'occupancy_incomplete' };
      }
    }
    return { ok: true, released: slots.length };
  } catch (err) {
    const message = err && err.message ? err.message : String(err);
    return { ok: false, error: 'booking_verification_unavailable', message };
  }
}

/** Drop keys from a failed attempt unless the stored booking still occupies them. */
async function dropSpanKeysUnlessNeeded(addedKeys, booking) {
  const keys = (Array.isArray(addedKeys) ? addedKeys : []).filter(Boolean);
  if (!keys.length) return { ok: true, dropped: [] };
  const bookingId = String(booking && (booking.id || booking.bookingId) || '').trim();
  const needed = new Set();
  if (bookingId) {
    const planned = spanWritesFor(booking);
    if (planned.next.active) {
      for (const slot of planned.writes) {
        needed.add(slotIndexKey({
          ...planned.next,
          slotDate: slot.slotDate,
          slotTime: slot.slotTime,
          bookingId,
        }));
      }
    }
  }
  const drop = keys.filter((key) => !needed.has(key));
  try {
    const store = await slotIndexStore();
    await deleteKeys(store, drop);
    return { ok: true, dropped: drop };
  } catch (err) {
    const message = err && err.message ? err.message : String(err);
    return { ok: false, error: 'occupancy_incomplete', message };
  }
}

/** Fire-and-forget sync for paths that must not be blocked by the index. */
function scheduleSlotIndexSync(booking, opts) {
  Promise.resolve().then(() => syncSlotIndex(booking, opts)).catch(() => {});
}

module.exports = {
  SLOT_INDEX_STORE,
  STATE_BOOKED,
  STATE_DRAFT,
  slotIndexReadsEnabled,
  setSlotIndexStoreOverride,
  setSlotIndexSyncLockFactory,
  slotIndexStore,
  slotIndexKey,
  parseSlotIndexKey,
  entryIsActive,
  slotHoldForBooking,
  readSlotHolds,
  indexedSlotConflict,
  indexedOccupancyForDates,
  syncSlotIndex,
  reserveBookedSpan,
  recordOccupancyIncident,
  listOccupancyIncidents,
  hasForeignOccupancyIncident,
  closeOccupancyIncident,
  reconcileOccupancyIncidents,
  reconciliationIsOpen,
  resolveBookingReconciliation,
  indexedReservationsForDates,
  bookedSpanReady,
  relocateBookedSpan,
  releaseBookedSlots,
  dropSpanKeysUnlessNeeded,
  scheduleSlotIndexSync,
  withSlotIndexStore,
  scopedSlotIndexStore,
  withCompatibleHolders,
  spanWritesFor,
};
