'use strict';

/**
 * Checkout request capacity — the single adapter every checkout and
 * reschedule reservation goes through.
 *
 *   off (default)  exactly the current behavior: the same slot-index calls,
 *                  same arguments, same results.
 *   atomic         the same reservation semantics and the same per-window
 *                  capacity, but every check-and-write runs inside the
 *                  Postgres day lock (capacity-engine.createPostgresLock)
 *                  against a strongly consistent slot-index store. This is
 *                  the correction for the stale-read defect: a second
 *                  instance can no longer act on an edge-cached listing that
 *                  misses a reservation committed by the first.
 *   policy         approved request limit through the request ledger. Not
 *                  reachable in this release: booking-runtime-gates resolves
 *                  it to `atomic` until confirmed-capacity enforcement exists.
 *
 * Failure in atomic mode is fail-closed: lock or read unavailable →
 * `booking_verification_unavailable` (the booking is not taken).
 */

const SlotIndex = require('./slot-index');
const Gates = require('./booking-runtime-gates');
const availability = require('./operational-availability');
const { capacityForSlot } = require('./booking-schedule');

/** capacity-engine LOCK_BUSY (kept literal: the engine is loaded lazily). */
const LOCK_BUSY = 'capacity_lock_busy';
const RETRY_AFTER_SECONDS = 2;
const BUSY = Object.freeze({
  ok: false,
  error: 'booking_verification_unavailable',
  statusCode: 503,
  reason: LOCK_BUSY,
  retryable: true,
  retryAfterSeconds: RETRY_AFTER_SECONDS,
});

let _lockFactory = null;
let _strongStoreFactory = null;

/** Test seams. */
function setCheckoutLockFactory(fn) { _lockFactory = typeof fn === 'function' ? fn : null; }
function setCheckoutStrongStoreFactory(fn) { _strongStoreFactory = typeof fn === 'function' ? fn : null; }
let _availabilityLoader = null;
function setAvailabilityLoaderOverride(fn) { _availabilityLoader = typeof fn === 'function' ? fn : null; }

function mode(env = process.env) {
  return Gates.requestCapacityMode(env);
}

function lock() {
  if (_lockFactory) return _lockFactory();
  return require('./capacity-engine').createPostgresLock();
}

async function strongStore() {
  if (_strongStoreFactory) return _strongStoreFactory();
  return require('./capacity-engine').strongIndexStore();
}

function datesOf(...bookings) {
  const dates = new Set();
  for (const b of bookings) {
    if (!b) continue;
    const p = availability.isoDateParts(b.preferredDate);
    if (p) dates.add(p.iso);
    for (const day of (b.appointmentSchedule && Array.isArray(b.appointmentSchedule.days) ? b.appointmentSchedule.days : [])) {
      const d = availability.isoDateParts(day && day.date);
      if (d) dates.add(d.iso);
    }
  }
  return [...dates];
}

/** Run `work` inside the day lock against the strong store. Fail closed. */
async function atomically(dates, work) {
  if (!dates.length) return work();
  let store;
  try {
    store = await strongStore();
  } catch (err) {
    console.warn('[checkout-capacity] strong_store_unavailable', err && err.message);
    return { ok: false, error: 'booking_verification_unavailable' };
  }
  try {
    return await lock().withLock(dates, () => SlotIndex.withSlotIndexStore(store, work));
  } catch (err) {
    // Contention past the bounded acquisition budget: nothing ran (the work
    // starts only after every day lock is held), the transaction rolled back.
    // Still a 503 "verification unavailable" — never a 409 capacity answer and
    // never a fallback to the unprotected path — tagged so callers can say
    // "busy, retry" and send Retry-After. Not retried here: the caller's
    // mutation may not be idempotent.
    if (err && err.code === LOCK_BUSY) {
      console.warn('[checkout-capacity] lock_busy', err.lockWait || {});
      return { ...BUSY };
    }
    console.warn('[checkout-capacity] lock_unavailable', err && (err.code || err.message));
    return { ok: false, error: 'booking_verification_unavailable' };
  }
}

/**
 * Draft pre-registration hold (index-first, before the draft record).
 * atomic: re-checks the draft's whole span under the lock (drafts + booked
 * holds, excluding itself) before writing, so two drafts can no longer both
 * pass a stale check.
 */
async function holdDraft(draft, { previous = null, config = null, env = process.env, nowMs = Date.now() } = {}) {
  if (mode(env) === 'off') return SlotIndex.syncSlotIndex(draft, { previous });
  const id = String(draft && (draft.id || draft.bookingId) || '');
  return lockedOnce(datesOf(draft, previous), async () => {
    await replanFlexibleDraft(draft, { config, env });
    return flexScoped(draft, nowMs, {}, () => holdDraftInsideLock({ draft, previous, id, config, nowMs }), { env });
  });
}

/**
 * Flexible Arrival Start, inside the day lock: re-plan a draft that carries a
 * planned start against what is committed now (its start was chosen from a
 * read taken before the lock). The caller persists this same draft object
 * after the hold, so the record and the cells agree. The stored start is kept
 * while it is still safe; a failed re-plan keeps the draft as it was (the
 * capacity checks that follow decide).
 */
async function replanFlexibleDraft(draft, { config = null, env = process.env } = {}) {
  try {
    const Flex = require('./flexible-arrival-start');
    const iv = draft && draft.durationSnapshot && draft.durationSnapshot.interval;
    if (!(Flex.flexActive(env) || require('./capacity-lanes').lanesActive(env)) || !Flex.plannedMarkerOf(iv) || !config) return;
    const DE = require('./duration-enforcement');
    const again = await DE.resolvePlan({ booking: draft, date: draft.preferredDate, startTime: draft.preferredTime, config, reason: 'checkout', env });
    if (again && again.ok && again.plan && again.plan.ok) Object.assign(draft, DE.planFields(again.plan));
  } catch (err) {
    console.warn('[checkout-capacity] flexible_draft_replan_skipped', err && err.message ? String(err.message).slice(0, 120) : 'failed');
  }
}

/** holdDraft inside the day lock (and the flexible scope). */
async function holdDraftInsideLock({ draft, previous, id, config, nowMs }) {
  {
    const { writes } = SlotIndex.spanWritesFor(draft);
    try {
      for (const slot of writes) {
        const holds = await SlotIndex.readSlotHolds(slot.slotDate, slot.slotTime, { excludeId: id, nowMs });
        if (holds.length >= capacityForSlot(slot.slotDate, slot.slotTime, config, new Date(nowMs))) {
          return { ok: false, error: 'booking_slot_unavailable' };
        }
      }
    } catch (err) {
      return { ok: false, error: 'booking_verification_unavailable' };
    }
    return SlotIndex.syncSlotIndex(draft, { previous });
  }
}

/**
 * Flexible Arrival Start: run `work` (already inside the day lock) letting
 * `booking` share a conservative cell only with holders whose exact interval
 * is known and disjoint from its own (read now, under the lock). Without a
 * flexible reservation involved this is exactly `work()`.
 */
async function flexScoped(booking, nowMs, deps, work, { counts = null, env = process.env } = {}) {
  let scope;
  try {
    const Flex = require('./flexible-arrival-start');
    scope = await Flex.compatibleHoldersFor(booking, { nowMs, readBookings: deps && deps.readBookings ? deps.readBookings : null, counts: counts || Flex.COUNTS.all, env });
  } catch {
    scope = null;
  }
  const id = String((booking && (booking.id || booking.bookingId)) || '').trim();
  // Multi-Team Capacity V1: an assigned job moved or lengthened must not
  // overlap another job of the same technician (checked under this lock).
  const tech = await require('./capacity-lanes').techIntervalGuard(booking, env).catch(() => ({ ok: false, error: 'booking_verification_unavailable', statusCode: 503 }));
  if (!tech.ok) return tech;
  const result = (!scope || !scope.ids || !scope.ids.size || !id) ? await work() : await SlotIndex.withCompatibleHolders(id, scope.ids, work);
  // Still inside the day lock: stamp this booking's exact interval (or drop a
  // stamp that no longer describes it) so later reservations can trust it.
  if (result && result.ok) await require('./flexible-arrival-start').refreshStamp(booking);
  return result;
}

/** Finalization (and its idempotent repair): write the booked span. */
async function reserveFinal(booking, nowMs = Date.now(), opts = {}) {
  const env = opts.env || process.env;
  if (mode(env) === 'off') {
    return Object.keys(opts).length ? SlotIndex.reserveBookedSpan(booking, nowMs, stripEnv(opts)) : SlotIndex.reserveBookedSpan(booking, nowMs);
  }
  return lockedOnce(datesOf(booking), () => flexScoped(booking, nowMs, {}, () => SlotIndex.reserveBookedSpan(booking, nowMs, stripEnv(opts)), { env }));
}

/** Span readiness check: strongly consistent in atomic mode (no lock needed). */
async function finalReady(booking, env = process.env) {
  if (mode(env) === 'off') return SlotIndex.bookedSpanReady(booking);
  let store;
  try { store = await strongStore(); } catch { return { ok: false, reason: 'read_failed', complete: false }; }
  return SlotIndex.withSlotIndexStore(store, () => SlotIndex.bookedSpanReady(booking));
}

/** Reschedule: move the booked span under the lock of both dates. */
async function relocate({ previous, next, config = null, nowMs, env = process.env } = {}) {
  const args = { previous, next, ...(config ? { config } : {}), ...(nowMs ? { nowMs } : {}) };
  if (mode(env) === 'off') return SlotIndex.relocateBookedSpan(args);
  return lockedOnce(datesOf(previous, next), () => flexScoped(next, nowMs || Date.now(), {}, () => SlotIndex.relocateBookedSpan(args), { env }));
}

function stripEnv(opts) {
  const { env, ...rest } = opts || {};
  return rest;
}

/* ------------------------------------------------------------------------
 * Policy-mode request places (engine request ledger). Implemented and tested
 * here for the activation phase; the checkout does not call these while the
 * policy gate is blocked (see booking-runtime-gates).
 * ------------------------------------------------------------------------ */

async function holdRequestPlace(booking, { policy, nowMs = Date.now(), holdMs, deps = {} } = {}) {
  const CE = require('./capacity-engine');
  return CE.reserveRequestSlot({
    booking,
    input: { date: booking.preferredDate, startTime: booking.preferredTime },
    policy,
    state: 'checkout_hold',
    expiresAtMs: nowMs + (holdMs || require('./booking-schedule').DRAFT_SLOT_HOLD_MS),
    nowMs,
    lock: deps.lock || lock(),
    deps,
  });
}

async function submitRequestPlace(booking, { policy, nowMs = Date.now(), deps = {} } = {}) {
  const CE = require('./capacity-engine');
  const validity = policy && policy.requestValidityMs ? policy.requestValidityMs : 24 * 3600000;
  return CE.reserveRequestSlot({
    booking,
    input: { date: booking.preferredDate, startTime: booking.preferredTime },
    policy,
    state: 'requested',
    expiresAtMs: nowMs + validity,
    nowMs,
    lock: deps.lock || lock(),
    deps,
  });
}

async function releaseRequestPlace(booking, { deps = {} } = {}) {
  const CE = require('./capacity-engine');
  return CE.releaseRequestSlot({ bookingId: booking.id || booking.bookingId, dates: datesOf(booking), lock: deps.lock || lock(), deps });
}

/* ------------------------------------------------------------------------
 * Confirmed capacity (manual confirmation) and administrative creation.
 * Same day lock, same strongly consistent slot-index store, same cells as
 * checkout: one protocol for every operation that consumes capacity.
 *
 * Cells are the booking's reserved span (spanWritesFor): the start window
 * plus any span its own recorded duration already implies (ceramic, RV).
 * No duration is invented; approved Service Duration Manager values stay
 * evaluation-only until a separate duration-enforcement release.
 * ------------------------------------------------------------------------ */

const UNAVAILABLE = Object.freeze({ ok: false, error: 'booking_verification_unavailable', statusCode: 503 });

function confirmedCapacityActive(env = process.env) {
  return Gates.resolveRuntimeGates(env).confirmedCapacity.effective === true;
}

/** Strong reads by key. Throws when the store cannot answer (fail closed). */
async function readBookingsById(ids, deps = {}) {
  if (deps.readBookings) return deps.readBookings(ids);
  const { getBookingRecord } = require('./booking-repository');
  const out = new Map();
  for (const id of ids) {
    const rec = await getBookingRecord(id, { requireStrong: true });
    out.set(id, rec && rec.exists ? rec.booking : null);
  }
  return out;
}

async function readOne(id, deps) {
  return (await readBookingsById([id], deps)).get(id) || null;
}

function commitmentOf(booking) {
  return require('./capacity-engine').commitmentOfBooking(booking);
}

const isConfirmed = (b) => commitmentOf(b) === 'confirmed';

/** The booking as it will be once confirmed: its span is what confirmation consumes. */
function asConfirmed(booking) {
  return {
    ...booking,
    isDraft: false,
    kind: 'booking',
    appointmentStatus: 'confirmed',
    jobStatus: 'confirmed',
    status: 'Confirmed',
  };
}

/**
 * Other bookings holding this cell that are CONFIRMED. A holder whose record
 * cannot be found counts as confirmed (fail closed). Pending requests do not
 * count: they compete for confirmation, they do not occupy the team.
 * Cancelled / archived holders (residual keys) do not count.
 */
async function confirmedHoldersOn(slot, bookingId, nowMs, deps) {
  const holds = await SlotIndex.readSlotHolds(slot.slotDate, slot.slotTime, { excludeId: bookingId, nowMs, bookedOnly: true });
  if (!holds.length) return 0;
  const ids = [...new Set(holds.map((h) => String(h.bookingId)))];
  const records = await readBookingsById(ids, deps);
  return ids.filter((holder) => {
    const b = records.get(holder);
    if (!b) return true;
    const c = commitmentOf(b);
    return c === 'confirmed' || c === 'unknown';
  }).length;
}

async function availabilityConfig(config, deps) {
  if (config) return { ok: true, config };
  try {
    const loaded = await (deps.loadAvailability || _availabilityLoader || require('./ops-config').loadOperationalAvailability)();
    return loaded && loaded.ok ? { ok: true, config: loaded.config } : { ok: false };
  } catch {
    return { ok: false };
  }
}

/* ---- exact ownership of index keys (cleanup touches only this attempt) ---- */

async function ownKeys(bookingId, dates) {
  const store = await SlotIndex.slotIndexStore();
  const keys = new Set();
  for (const date of dates) {
    const paged = store.list({ prefix: `${date}/`, paginate: true });
    const iterable = paged && typeof paged.then === 'function' ? await paged : paged;
    const pages = iterable && typeof iterable[Symbol.asyncIterator] === 'function' ? iterable : [iterable];
    for await (const page of pages) {
      for (const blob of (page && page.blobs) || []) {
        const e = SlotIndex.parseSlotIndexKey(blob.key);
        if (e && String(e.bookingId) === String(bookingId)) keys.add(blob.key);
      }
    }
  }
  return keys;
}

/**
 * Put this booking's keys on `dates` back to the snapshot taken before the
 * attempt: keys the attempt added are deleted, keys it removed (its own draft
 * holds) are written back. Other bookings' keys are never touched.
 */
async function restoreOwnKeys(bookingId, dates, before) {
  try {
    const store = await SlotIndex.slotIndexStore();
    const now = await ownKeys(bookingId, dates);
    for (const key of now) if (!before.has(key)) await store.delete(key);
    for (const key of before) if (!now.has(key)) await store.setJSON(key, 1);
    return { ok: true };
  } catch (err) {
    console.warn('[checkout-capacity] restore_failed', err && err.message);
    return { ok: false };
  }
}

/* ---- lock re-entrancy: a nested capacity operation on dates already held
 *      runs inside the outer lock; partial overlap is refused (never waits on
 *      itself, never takes locks out of order). ---- */

const { AsyncLocalStorage } = require('async_hooks');
const _held = new AsyncLocalStorage();

async function lockedOnce(dates, work) {
  const held = _held.getStore();
  if (held) {
    if (dates.every((d) => held.has(d))) return work();
    return { ok: false, error: 'nested_capacity_lock_refused', statusCode: 503 };
  }
  return atomically(dates, () => _held.run(new Set(dates), work));
}

async function reconcileConfirmationOccupancy() {
  try {
    const store = await strongStore();
    return await SlotIndex.withSlotIndexStore(store, () => SlotIndex.reconcileOccupancyIncidents({ withDayLocks: lockedOnce }));
  } catch (err) {
    console.error('[occupancy-reconcile] OCCUPANCY_INCIDENTS_UNREADABLE', String(err && err.code || 'store_unavailable'));
    return { ok: false, error: 'incidents_unreadable' };
  }
}

function normalizeFailure(result) {
  if (result && result.ok === false && result.error === 'booking_verification_unavailable' && !result.statusCode) return UNAVAILABLE;
  return result;
}

/**
 * Manual confirmation under the confirmed-capacity gate. booking-confirm
 * wraps its #436 CAS transition (`run`) with this. Off: `run()` exactly.
 *
 * Inside the day lock, against the strong store:
 *   1. re-read the booking; already confirmed → run() (idempotent, no capacity work)
 *   2. every cell of its span (as confirmed) must have fewer CONFIRMED holders
 *      than the cell's capacity, otherwise `capacity_conflict` and it stays pending
 *   3. its own booked keys are present (a pending booking already holds them;
 *      missing ones are reserved through the checkout reservation)
 *   4. run() — the authoritative transition, still inside the lock
 *   5. success: the span is verified (repaired if the commit's own index sync
 *      failed). Failure: if the booking is in fact confirmed (ambiguous response)
 *      nothing is released; otherwise this booking's keys go back to the snapshot.
 * Notifications, revenue, history and assignment happen only after `ok`, in
 * the callers.
 *
 * Duration enforcement (CD1_DURATION_ENFORCEMENT=enforce, which requires this
 * gate): the span checked and held is the booking's approved occupied
 * interval (duration-enforcement.js), and `run(patch)` stores that span and
 * its duration snapshot in the same CAS transition. A configuration read
 * failure is 503; an unapproved configuration keeps the existing span.
 */
async function protectConfirmation({ bookingId, run, env = process.env, nowMs = Date.now(), config = null, deps = {} }) {
  const production = String(env.CONTEXT || process.env.CONTEXT || '').toLowerCase() === 'production';
  if (!confirmedCapacityActive(env)) return production ? UNAVAILABLE : run();
  const id = String(bookingId || '').trim();
  let booking;
  try {
    booking = await readOne(id, deps);
  } catch {
    return UNAVAILABLE;
  }
  if (!booking) return production ? { ok: false, error: 'not_found', statusCode: 404 } : run();
  if (!production && isConfirmed(booking) && !SlotIndex.reconciliationIsOpen(booking)) return run();
  const loadedCfg = await availabilityConfig(config, deps);
  if (!loadedCfg.ok) return UNAVAILABLE;
  const DE = require('./duration-enforcement');
  const enforcing = DE.durationMode(env) === DE.MODES.ENFORCE;
  // Warm the approved configuration outside the lock (cached per instance).
  if (enforcing && !(await DE.loadDurationContext()).ok) return UNAVAILABLE;
  const cfg = enforcing ? { ok: true, config: DE.capacityConfig(loadedCfg.config) } : loadedCfg;
  const target = asConfirmed(booking);
  const dates = datesOf(booking, target);
  if (!dates.length) return production ? UNAVAILABLE : run();
  const result = await lockedOnce(dates, async () => {
    let fresh;
    try {
      fresh = await readOne(id, deps);
    } catch {
      return UNAVAILABLE;
    }
    if (!fresh || !datesOf(fresh).every((date) => dates.includes(date))) return UNAVAILABLE;
    if (isConfirmed(fresh) && !SlotIndex.reconciliationIsOpen(fresh)) {
      if (!production) return run();
      const ready = await SlotIndex.bookedSpanReady(fresh, nowMs);
      return ready.ok && ready.complete ? run() : UNAVAILABLE;
    }
    let durationPatch = null;
    if (enforcing && !isConfirmed(fresh)) {
      const resolved = await DE.resolvePlan({ booking: fresh, date: fresh.preferredDate, startTime: fresh.preferredTime, config: loadedCfg.config, reason: 'confirm', env });
      if (!resolved.ok) return UNAVAILABLE;
      if (resolved.plan && !resolved.plan.ok) {
        return { ok: false, error: resolved.plan.error === 'outside_working_hours' ? 'capacity_outside_working_hours' : 'capacity_conflict', statusCode: 409, reason: resolved.plan.error, ...(resolved.plan.userMessage ? { userMessage: resolved.plan.userMessage } : {}) };
      }
      if (resolved.plan) {
        // The span checked and held must be on a date this lock covers.
        const planDates = datesOf({ ...fresh, ...DE.planFields(resolved.plan) });
        if (!planDates.every((d) => dates.includes(d))) return UNAVAILABLE;
        durationPatch = DE.planFields(resolved.plan);
      }
    }
    // Not re-planned (duration enforcement off / shadow, or configuration not
    // ready): a request holding only its known minimum (unknown add-on
    // minutes) is confirmed until the end of the day, and those cells are
    // checked and held here, inside the lock.
    if (!durationPatch && !isConfirmed(fresh)) durationPatch = DE.conservativeConfirmFields(fresh) || null;
    const projected = asConfirmed(durationPatch ? { ...fresh, ...durationPatch } : fresh);
    return flexScoped(projected, nowMs, deps, () => confirmInsideLock({ id, dates, fresh, projected, durationPatch, run, cfg, nowMs, deps }), { env, counts: require('./flexible-arrival-start').COUNTS.confirmed });
  });
  return normalizeFailure(result);
}

/** protectConfirmation steps 2–5, inside the day lock (and the flexible scope). */
async function confirmInsideLock({ id, dates, fresh, projected, durationPatch, run, cfg, nowMs, deps }) {
  const { writes } = SlotIndex.spanWritesFor(projected);
  if (!writes.length) return UNAVAILABLE;

  const alert = async (detail, meta = {}) => {
    try {
      if (deps.reportOccupancyAlert) return await deps.reportOccupancyAlert({ bookingId: id, detail, meta });
      const { reportOpsStabilityAlert, ALERT_KINDS } = require('./ops-stability-alerts');
      return await reportOpsStabilityAlert({
        kind: ALERT_KINDS.CONFIRMATION_OCCUPANCY_UNRESOLVED,
        bookingId: id,
        detail,
        meta,
      });
    } catch {
      return null;
    }
  };
  const closeIncident = async (incident) => {
    try {
      for (const key of (incident && incident.keys) || []) {
        const closed = await SlotIndex.closeOccupancyIncident(key);
        if (!closed || !closed.ok) return false;
      }
      return true;
    } catch {
      return false;
    }
  };
  const unresolved = (extra = {}) => ({
    ok: false,
    error: 'confirmation_occupancy_unverified',
    statusCode: 503,
    occupancyRepairNeeded: true,
    userMessage: 'Confirmation is paused because the full appointment occupancy is not durably verified. The day remains blocked; retry after reconciliation.',
    ...extra,
  });

  const alreadyConfirmed = isConfirmed(fresh);
  try {
    if (await SlotIndex.hasForeignOccupancyIncident(dates, id)) return UNAVAILABLE;
  } catch {
    return UNAVAILABLE;
  }
  let incident = null;
  if (alreadyConfirmed) {
    incident = await SlotIndex.recordOccupancyIncident(projected, { reason: 'confirmation_retry_verifying', nowIso: new Date(nowMs).toISOString() });
    if (!incident.ok) {
      await alert('Confirmed booking reconciliation could not establish its durable day block.', { phase: 'retry_incident' });
      return unresolved({ committed: true, incidentRecorded: false, capacityRetained: 'existing' });
    }
  }

  try {
    for (const slot of writes) {
      const held = await confirmedHoldersOn(slot, id, nowMs, deps);
      if (held >= capacityForSlot(slot.slotDate, slot.slotTime, cfg.config, new Date(nowMs))) {
        if (alreadyConfirmed) {
          await alert('Confirmed booking still conflicts with occupied capacity.', { phase: 'retry_capacity_conflict', date: slot.slotDate });
          return unresolved({ committed: true, incidentRecorded: true });
        }
        return { ok: false, error: 'capacity_conflict', statusCode: 409, cell: `${slot.slotDate} ${slot.slotTime}` };
      }
    }
  } catch {
    return alreadyConfirmed ? unresolved({ committed: true, incidentRecorded: true }) : UNAVAILABLE;
  }

  let before;
  try {
    before = await ownKeys(id, dates);
  } catch {
    return alreadyConfirmed ? unresolved({ committed: true, incidentRecorded: true }) : UNAVAILABLE;
  }
  const ready = await SlotIndex.bookedSpanReady(projected, nowMs);
  if (!ready.ok) return alreadyConfirmed ? unresolved({ committed: true, incidentRecorded: true }) : UNAVAILABLE;
  let wrote = false;
  if (!ready.complete) {
    const reserved = await SlotIndex.reserveBookedSpan(projected, nowMs, { config: cfg.config, preserveExisting: true });
    wrote = true;
    if (!reserved || !reserved.ok) {
      if (!alreadyConfirmed) await restoreOwnKeys(id, dates, before);
      if (alreadyConfirmed) {
        await alert('Confirmed booking occupancy could not be restored.', { phase: 'retry_reserve', error: reserved && reserved.error });
        return unresolved({ committed: true, incidentRecorded: true, capacityRetained: 'incident' });
      }
      return reserved && reserved.error === 'booking_slot_unavailable'
        ? { ok: false, error: 'capacity_conflict', statusCode: 409 }
        : UNAVAILABLE;
    }
  }

  const verifiedBeforeCommit = await SlotIndex.bookedSpanReady(projected, nowMs);
  if (!verifiedBeforeCommit.ok || !verifiedBeforeCommit.complete) {
    if (!alreadyConfirmed && wrote) await restoreOwnKeys(id, dates, before);
    return alreadyConfirmed ? unresolved({ committed: true, incidentRecorded: true }) : UNAVAILABLE;
  }

  if (alreadyConfirmed) {
    let out;
    try { out = await run(); } catch { out = { ok: false, error: 'confirm_failed', statusCode: 500 }; }
    if (!out || !out.ok) return unresolved({ committed: true, incidentRecorded: true, capacityRetained: 'verified' });
    const durable = await SlotIndex.resolveBookingReconciliation(projected, nowMs);
    if (!durable.ok) {
      await alert('Verified occupancy could not clear the durable reconciliation state.', { phase: 'retry_resolve', error: durable.error });
      return unresolved({ committed: true, incidentRecorded: true, capacityRetained: 'verified' });
    }
    if (!(await closeIncident(incident))) {
      await alert('Verified occupancy could not close its day incident.', { phase: 'retry_close' });
      return {
        ...out,
        booking: durable.booking || out.booking,
        reconciled: true,
        occupancyVerified: true,
        incidentCleanupPending: true,
      };
    }
    return { ...out, booking: durable.booking || out.booking, reconciled: true, occupancyVerified: true };
  }

  // The day block is durable before the confirmation commit. If this write
  // fails, the booking stays pending and no confirmation is attempted.
  incident = await SlotIndex.recordOccupancyIncident(projected, { reason: 'confirmation_verifying', nowIso: new Date(nowMs).toISOString() });
  if (!incident.ok) {
    if (wrote) await restoreOwnKeys(id, dates, before);
    await alert('Confirmation was stopped because its durable occupancy incident could not be recorded.', { phase: 'precommit_incident' });
    return unresolved({ committed: false, incidentRecorded: false });
  }

  const verificationPatch = {
    ...(durationPatch || {}),
    capacityReconciliation: {
      version: 1,
      status: 'pending_verification',
      reason: 'confirmation_occupancy_verification',
      dates: incident.dates,
      startedAt: new Date(nowMs).toISOString(),
    },
  };
  let out;
  try {
    out = await run(verificationPatch);
  } catch {
    out = { ok: false, error: 'confirm_failed', statusCode: 500, thrown: true };
  }
  if (out && out.ok) {
    let after = await SlotIndex.bookedSpanReady(projected, nowMs);
    if (!after.ok || !after.complete) {
      const repaired = await SlotIndex.reserveBookedSpan(projected, nowMs, { config: cfg.config, preserveExisting: true });
      after = repaired && repaired.ok ? await SlotIndex.bookedSpanReady(projected, nowMs) : after;
      if (!repaired || !repaired.ok || !after.ok || !after.complete) {
        console.error('[checkout-capacity] confirmed_span_repair_failed', repaired && repaired.error);
        await alert('Booking committed, but its complete occupancy could not be verified.', { phase: 'postcommit_repair', error: repaired && repaired.error });
        return unresolved({ committed: true, incidentRecorded: true, capacityRetained: 'incident' });
      }
    }
    const durable = await SlotIndex.resolveBookingReconciliation(out.booking || projected, nowMs);
    if (!durable.ok) {
      await alert('Complete occupancy was verified, but reconciliation state could not be cleared.', { phase: 'postcommit_resolve', error: durable.error });
      return unresolved({ committed: true, incidentRecorded: true, capacityRetained: 'verified' });
    }
    if (!(await closeIncident(incident))) {
      await alert('Complete occupancy was verified, but the day incident could not be closed.', { phase: 'postcommit_close' });
      return {
        ...out,
        booking: durable.booking || out.booking,
        occupancyVerified: true,
        incidentCleanupPending: true,
      };
    }
    return { ...out, booking: durable.booking || out.booking, occupancyVerified: true };
  }

  // Ambiguous outcome guard: the incident already blocks the day. Never
  // release capacity or close the incident if the commit may have happened.
  let stored;
  try {
    stored = await readOne(id, deps);
  } catch {
    await alert('Confirmation outcome is unreadable; occupancy remains blocked.', { phase: 'outcome_unknown' });
    return unresolved({ committed: 'unknown', incidentRecorded: true, capacityRetained: 'outcome_unknown' });
  }
  if (stored && isConfirmed(stored)) {
    await alert('Confirmation committed but the caller received a failure; reconciliation is required.', { phase: 'commit_ambiguous' });
    return unresolved({ error: 'confirmation_outcome_ambiguous', committed: true, incidentRecorded: true, capacityRetained: 'confirmed' });
  }
  const closed = await closeIncident(incident);
  if (wrote) await restoreOwnKeys(id, dates, before);
  if (!closed) {
    await alert('Failed confirmation left a conservative day block that needs reconciliation.', { phase: 'failed_close' });
    return unresolved({ committed: false, incidentRecorded: true, capacityRetained: 'incident' });
  }
  return out;
}

/**
 * Administrative booking creation under the atomic request-capacity gate.
 * Off: `write()` exactly as before (legacy: the record is written with no
 * index keys). A booking without a date and time consumes no capacity and is
 * written as before. Otherwise the start must be an offered window whose span
 * fits the day (closed dates, holidays and exceeding spans are refused), live
 * holds (drafts and booked) are counted like checkout, the span is reserved
 * inside the day lock, and only then the record is written. A failed write
 * releases only what this attempt reserved, unless the record turns out to
 * exist (ambiguous response): then the reservation stays and the result is ok.
 */
async function createWithCapacity({ booking, write, config = null, env = process.env, nowMs = Date.now(), deps = {} }) {
  await shadowAdminCreate(booking, config, env, deps);
  if (mode(env) === 'off') return write();
  const schedule = require('./booking-schedule');
  const parts = availability.isoDateParts(booking && booking.preferredDate);
  const time = schedule.normalizePreferredTime(booking && booking.preferredTime);
  const multiDay = booking && booking.appointmentSchedule && Array.isArray(booking.appointmentSchedule.days) && booking.appointmentSchedule.days.length;
  const rawTime = String((booking && booking.preferredTime) || '').trim();
  if (!parts && !rawTime && !multiDay) return write();
  if (parts && rawTime && !time) return { ok: false, error: 'booking_time_unavailable', statusCode: 409 };
  if (!parts || !time) return { ok: false, error: 'schedule_incomplete', statusCode: 400 };
  const id = String(booking.id || booking.bookingId || '').trim();
  if (!id) return { ok: false, error: 'missing_booking_id', statusCode: 400 };
  const loadedCfg = await availabilityConfig(config, deps);
  if (!loadedCfg.ok) return UNAVAILABLE;
  let cfg = loadedCfg;
  const DE = require('./duration-enforcement');
  const resolved = await DE.resolvePlan({ booking, date: parts.iso, startTime: time, config: loadedCfg.config, reason: 'admin_create', env });
  if (!resolved.ok) return UNAVAILABLE;
  if (resolved.plan) {
    if (!resolved.plan.ok) return { ok: false, error: resolved.plan.error, statusCode: resolved.plan.statusCode || 409, ...(resolved.plan.userMessage ? { userMessage: resolved.plan.userMessage } : {}) };
    // The record written by `write()` is this same object: it carries the
    // enforced span and duration snapshot the index keys are reserved for.
    Object.assign(booking, DE.planFields(resolved.plan));
    cfg = { ok: true, config: DE.capacityConfig(loadedCfg.config) };
  } else {
    const span = schedule.spannedSlotTimes(parts.iso, time, booking.appointmentDurationMinutes, cfg.config);
    if (!span.ok) return { ok: false, error: span.error || 'booking_time_unavailable', statusCode: 409 };
  }
  const dates = datesOf(booking);
  const flexOn = !!(resolved.plan && (require('./flexible-arrival-start').flexActive(env) || require('./capacity-lanes').lanesActive(env)));
  const result = await lockedOnce(dates, async () => {
    if (flexOn) {
      // Flexible start: re-plan inside the lock against what is committed now
      // (the plan above was read before the lock). Same date and slot.
      const again = await DE.resolvePlan({ booking, date: parts.iso, startTime: time, config: loadedCfg.config, reason: 'admin_create', env });
      if (!again.ok) return UNAVAILABLE;
      if (again.plan && again.plan.ok) Object.assign(booking, DE.planFields(again.plan));
    }
    return flexScoped({ ...booking, isDraft: false, kind: 'booking' }, nowMs, deps, () => createInsideLock({ booking, id, dates, write, cfg, nowMs, deps }), { env });
  });
  return normalizeFailure(result);
}

/** createWithCapacity inside the day lock (and the flexible scope). */
async function createInsideLock({ booking, id, dates, write, cfg, nowMs, deps }) {
  {
    const { writes } = SlotIndex.spanWritesFor({ ...booking, isDraft: false, kind: 'booking' });
    if (!writes.length) return { ok: false, error: 'booking_time_unavailable', statusCode: 409 };
    let before;
    try {
      for (const slot of writes) {
        const holds = await SlotIndex.readSlotHolds(slot.slotDate, slot.slotTime, { excludeId: id, nowMs });
        if (holds.length >= capacityForSlot(slot.slotDate, slot.slotTime, cfg.config, new Date(nowMs))) {
          return { ok: false, error: 'booking_slot_unavailable', statusCode: 409, cell: `${slot.slotDate} ${slot.slotTime}` };
        }
      }
      before = await ownKeys(id, dates);
    } catch {
      return UNAVAILABLE;
    }
    const r = await SlotIndex.reserveBookedSpan({ ...booking, isDraft: false, kind: 'booking' }, nowMs, { config: cfg.config });
    if (!r || !r.ok) {
      await restoreOwnKeys(id, dates, before);
      return r && r.error === 'booking_slot_unavailable'
        ? { ok: false, error: 'booking_slot_unavailable', statusCode: 409 }
        : UNAVAILABLE;
    }
    let out;
    try {
      out = await write();
    } catch {
      out = { ok: false, error: 'booking_store_failed', statusCode: 500 };
    }
    if (out && out.ok) return out;
    let existing;
    try {
      existing = await readOne(id, deps);
    } catch {
      return { ...out, capacityRetained: 'outcome_unknown' };
    }
    if (existing) return { ok: true, bookingId: id, booking: existing, recoveredAmbiguousWrite: true };
    await restoreOwnKeys(id, dates, before);
    return out;
  }
}

/** Shadow-mode comparison for an admin-created appointment. Never writes. */
async function shadowAdminCreate(booking, config, env, deps) {
  const DE = require('./duration-enforcement');
  if (DE.durationMode(env) !== DE.MODES.SHADOW) return;
  const parts = availability.isoDateParts(booking && booking.preferredDate);
  const time = require('./booking-schedule').normalizePreferredTime(booking && booking.preferredTime);
  if (!parts || !time) return;
  const cfg = await availabilityConfig(config, deps);
  if (!cfg.ok) return;
  await DE.shadowCompare({ label: 'admin_create', booking, date: parts.iso, startTime: time, config: cfg.config, env });
}

/**
 * Service change under duration enforcement (duration-enforcement
 * revalidateServiceChange): reserve the new span of `next` under the day lock
 * before its record replaces `previous`. Other bookings' holds (drafts and
 * booked) are counted like checkout; a conflict keeps the old reservation.
 * Returns a compensation that puts this booking's keys back to the snapshot
 * taken before the attempt — run it if the record write does not happen.
 */
async function reserveServiceChange({ previous, next, config = null, env = process.env, nowMs = Date.now() } = {}) {
  const id = String((next && (next.id || next.bookingId)) || '').trim();
  if (!id) return { ok: false, error: 'missing_booking_id', statusCode: 400 };
  const dates = datesOf(previous, next);
  if (!dates.length) return { ok: true, compensate: null };
  let before = null;
  const result = await lockedOnce(dates, () => flexScoped({ ...next, isDraft: false, kind: 'booking' }, nowMs, {}, async () => {
    const { writes } = SlotIndex.spanWritesFor({ ...next, isDraft: false, kind: 'booking' });
    if (!writes.length) return { ok: false, error: 'booking_time_unavailable', statusCode: 409 };
    try {
      for (const slot of writes) {
        const holds = await SlotIndex.readSlotHolds(slot.slotDate, slot.slotTime, { excludeId: id, nowMs });
        if (holds.length >= capacityForSlot(slot.slotDate, slot.slotTime, config, new Date(nowMs))) {
          return { ok: false, error: 'capacity_conflict', statusCode: 409, cell: `${slot.slotDate} ${slot.slotTime}`, userMessage: 'The changed service no longer fits this appointment time. Nothing was changed; reschedule first or choose a shorter service.' };
        }
      }
      before = await ownKeys(id, dates);
    } catch {
      return UNAVAILABLE;
    }
    const r = await SlotIndex.reserveBookedSpan({ ...next, isDraft: false, kind: 'booking' }, nowMs, { config });
    if (!r || !r.ok) {
      await restoreOwnKeys(id, dates, before);
      return r && r.error === 'booking_slot_unavailable'
        ? { ok: false, error: 'capacity_conflict', statusCode: 409 }
        : UNAVAILABLE;
    }
    return { ok: true };
  }, { env }));
  const out = normalizeFailure(result);
  if (!out || !out.ok) return out;
  const snapshot = before;
  return {
    ok: true,
    compensate: async () => {
      if (!snapshot) return { ok: true };
      return lockedOnce(dates, () => restoreOwnKeys(id, dates, snapshot));
    },
  };
}

/* ------------------------------------------------------------------------
 * Narrow index maintenance under the day lock (request expiry, duration
 * adjustment). Every helper touches ONLY the named booking's own keys.
 * ------------------------------------------------------------------------ */

/** Run `work` under the day lock of `dates` (strong store). Fail closed. */
async function withCapacityLock(dates, work) {
  return normalizeFailure(await lockedOnce([...new Set(dates)].filter(Boolean).sort(), work));
}

/** The dates a booking (or several versions of it) occupies. */
function bookingDates(...bookings) {
  return datesOf(...bookings);
}

/* ------------------------------------------------------------------------
 * CRM assisted-booking proposal hold (temporary capacity).
 *
 * A proposal sent to a customer for acceptance holds its start-window span
 * with ordinary draft keys whose expiry is written in the key itself, under
 * the same day lock and capacity rule as a checkout draft. Every reader
 * already ignores an expired draft key, so the capacity comes back at the
 * expiry instant even if nothing else runs; the request-expiry sweep deletes
 * dead draft keys. Acceptance creates the booking through createWithCapacity
 * with the same id: its own hold is excluded from the count and replaced by
 * booked keys, every other holder is counted — no bypass.
 *
 *   off     nothing is held (exactly like an administrative appointment
 *           today, which reserves nothing in this mode): { held: false }.
 *   atomic  check every cell, then write the draft keys; fail closed.
 * ------------------------------------------------------------------------ */
async function holdProposal(booking, { expiresAtMs, config = null, env = process.env, nowMs = Date.now(), deps = {} } = {}) {
  if (mode(env) === 'off') return { ok: true, held: false, reason: 'capacity_mode_off' };
  const schedule = require('./booking-schedule');
  const parts = availability.isoDateParts(booking && booking.preferredDate);
  const time = schedule.normalizePreferredTime(booking && booking.preferredTime);
  if (!parts || !time) return { ok: false, error: 'schedule_incomplete', statusCode: 400 };
  const id = String((booking && (booking.id || booking.bookingId)) || '').trim();
  if (!id) return { ok: false, error: 'missing_booking_id', statusCode: 400 };
  if (!(Number(expiresAtMs) > nowMs)) return { ok: false, error: 'invalid_hold_expiry', statusCode: 400 };
  const loadedCfg = await availabilityConfig(config, deps);
  if (!loadedCfg.ok) return UNAVAILABLE;
  // Same occupancy as acceptance (createWithCapacity): under duration
  // enforcement the hold covers the approved occupied interval, checked with
  // the enforcement capacity configuration; otherwise the legacy span.
  let asBooking = { ...booking, isDraft: false, kind: 'booking' };
  let capCfg = loadedCfg.config;
  const DE = require('./duration-enforcement');
  const resolved = await DE.resolvePlan({ booking: asBooking, date: parts.iso, startTime: time, config: loadedCfg.config, reason: 'admin_create', env });
  if (!resolved.ok) return UNAVAILABLE;
  if (resolved.plan) {
    if (!resolved.plan.ok) return { ok: false, error: resolved.plan.error, statusCode: resolved.plan.statusCode || 409 };
    asBooking = { ...asBooking, ...DE.planFields(resolved.plan) };
    capCfg = DE.capacityConfig(loadedCfg.config);
  } else {
    const span = schedule.spannedSlotTimes(parts.iso, time, booking.appointmentDurationMinutes, loadedCfg.config);
    if (!span.ok) return { ok: false, error: span.error || 'booking_time_unavailable', statusCode: 409 };
  }
  const dates = datesOf(asBooking);
  return normalizeFailure(await lockedOnce(dates, async () => {
    const { writes } = SlotIndex.spanWritesFor(asBooking);
    if (!writes.length) return { ok: false, error: 'booking_time_unavailable', statusCode: 409 };
    try {
      if (await SlotIndex.hasForeignOccupancyIncident(dates, id)) return UNAVAILABLE;
      // Conservative: every other active holder counts in full (no flexible
      // sharing for a hold), so a hold never claims room acceptance lacks.
      for (const slot of writes) {
        const holds = await SlotIndex.readSlotHolds(slot.slotDate, slot.slotTime, { excludeId: id, nowMs });
        if (holds.length >= capacityForSlot(slot.slotDate, slot.slotTime, capCfg, new Date(nowMs))) {
          return { ok: false, error: 'booking_slot_unavailable', statusCode: 409, cell: `${slot.slotDate} ${slot.slotTime}` };
        }
      }
    } catch {
      return UNAVAILABLE;
    }
    const store = await SlotIndex.slotIndexStore();
    const written = [];
    try {
      for (const slot of writes) {
        const key = SlotIndex.slotIndexKey({
          slotDate: slot.slotDate, slotTime: slot.slotTime, state: SlotIndex.STATE_DRAFT, expiresAtMs, bookingId: id,
        });
        await store.setJSON(key, 1);
        written.push(key);
      }
    } catch {
      for (const key of written) await store.delete(key).catch(() => {});
      return UNAVAILABLE;
    }
    return {
      ok: true,
      held: true,
      cells: written.length,
      expiresAtMs,
      dates,
      planned: !!resolved.plan,
      appointmentSchedule: asBooking.appointmentSchedule || null,
    };
  }));
}

/**
 * Release a proposal hold early (cancelled, expired, superseded). Deletes only
 * this id's DRAFT keys: booked keys (the proposal was accepted) are never
 * touched, nor any other booking's keys. Off mode holds nothing.
 */
async function releaseProposalHold(booking, { env = process.env } = {}) {
  if (mode(env) === 'off') return { ok: true, released: 0 };
  const id = String((booking && (booking.id || booking.bookingId)) || '').trim();
  const dates = datesOf(booking);
  if (!id || !dates.length) return { ok: true, released: 0 };
  return normalizeFailure(await lockedOnce(dates, async () => {
    try {
      const store = await SlotIndex.slotIndexStore();
      let released = 0;
      for (const key of await ownKeys(id, dates)) {
        const e = SlotIndex.parseSlotIndexKey(key);
        if (!e || e.state !== SlotIndex.STATE_DRAFT) continue;
        await store.delete(key);
        released += 1;
      }
      return { ok: true, released };
    } catch {
      return UNAVAILABLE;
    }
  }));
}

/** Delete every key this booking owns on `dates`. Call inside withCapacityLock. */
async function releaseOwnKeys(bookingId, dates) {
  const store = await SlotIndex.slotIndexStore();
  const keys = await ownKeys(bookingId, dates);
  let released = 0;
  for (const key of keys) {
    await store.delete(key);
    released += 1;
  }
  return { ok: true, released };
}

/**
 * Keep only the keys the stored record's span needs: delete this booking's
 * keys outside it (a shortened span is released only after the record that
 * names the shorter span is written). Call inside withCapacityLock.
 */
async function releaseOwnKeysOutside(booking, dates) {
  const id = String((booking && (booking.id || booking.bookingId)) || '').trim();
  const { writes } = SlotIndex.spanWritesFor({ ...booking, isDraft: false, kind: 'booking' });
  const needed = new Set(writes.map((w) => `${w.slotDate}|${w.slotTime}`));
  const store = await SlotIndex.slotIndexStore();
  const keys = await ownKeys(id, dates);
  let released = 0;
  for (const key of keys) {
    const e = SlotIndex.parseSlotIndexKey(key);
    if (e && e.state === SlotIndex.STATE_BOOKED && needed.has(`${e.slotDate}|${e.slotTime}`)) continue;
    await store.delete(key);
    released += 1;
  }
  return { ok: true, released };
}

/** Re-write any missing key of the stored record's span (repair; never removes). */
async function ensureBookedSpan(booking, { config = null, nowMs = Date.now() } = {}) {
  const ready = await SlotIndex.bookedSpanReady(booking, nowMs);
  if (ready.ok && ready.complete) return { ok: true, repaired: false };
  const r = await flexScoped({ ...booking, isDraft: false, kind: 'booking' }, nowMs, {}, () => SlotIndex.reserveBookedSpan({ ...booking, isDraft: false, kind: 'booking' }, nowMs, config ? { config } : {}));
  return r && r.ok ? { ok: true, repaired: true } : { ok: false, error: (r && r.error) || 'repair_failed' };
}

module.exports = {
  mode,
  withCapacityLock,
  bookingDates,
  releaseOwnKeys,
  releaseOwnKeysOutside,
  ensureBookedSpan,
  reserveServiceChange,
  confirmedCapacityActive,
  protectConfirmation,
  reconcileConfirmationOccupancy,
  createWithCapacity,
  holdProposal,
  releaseProposalHold,
  holdDraft,
  reserveFinal,
  finalReady,
  relocate,
  holdRequestPlace,
  submitRequestPlace,
  releaseRequestPlace,
  setCheckoutLockFactory,
  setCheckoutStrongStoreFactory,
  setAvailabilityLoaderOverride,
};
