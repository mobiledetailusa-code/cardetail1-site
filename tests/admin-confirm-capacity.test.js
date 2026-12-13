'use strict';

/**
 * Atomic administrative booking + manual confirmation protection.
 *
 * Confirmed capacity (CD1_CONFIRMED_CAPACITY_ENFORCEMENT, requires
 * CD1_REQUEST_CAPACITY_MODE=atomic) and admin creation under the atomic gate
 * use the same day lock and strong slot index as checkout. Everything is off
 * by default and the off path is byte-for-byte the previous behavior.
 */

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');

// Revenue spy must be installed before booking-confirm captures the export.
const Revenue = require('../netlify/lib/revenue-authoritative-confirm');
const revenueCalls = [];
Revenue.settleAuthoritativeConfirmation = async (b) => { revenueCalls.push(b && b.id); };

const Gates = require('../netlify/lib/booking-runtime-gates');
const CC = require('../netlify/lib/checkout-capacity');
const CE = require('../netlify/lib/capacity-engine');
const SlotIndex = require('../netlify/lib/slot-index');
const BookingRepo = require('../netlify/lib/booking-repository');
const BookingConfirm = require('../netlify/lib/booking-confirm');
const Notifications = require('../netlify/lib/appointment-lifecycle-notifications');
const QuickOpsAssign = require('../netlify/lib/quick-ops-assign');
const { createAdminAppointment } = require('../netlify/lib/admin-booking-mutations');
const { createCasMemoryStore } = require('./helpers/cas-memory-store');

const DATE = '2099-06-16'; // Tuesday
const DATE2 = '2099-06-17';
const AVAIL = { version: 1, businessTimezone: 'America/New_York', weekendMode: 'legacy', supervisedEffectiveDate: null, dateOverrides: {} };
const withCapacity = (n) => ({ ...AVAIL, dateOverrides: { [DATE]: { enabled: true, capacity: n, arrivalWindows: ['8:00 AM', '10:00 AM', '12:00 PM', '2:00 PM'] } } });
const NOW = Date.parse('2099-06-01T15:00:00.000Z');
const ON = { CD1_REQUEST_CAPACITY_MODE: 'atomic', CD1_CONFIRMED_CAPACITY_ENFORCEMENT: 'true', DATABASE_URL: 'postgres://ci/db' };
const ATOMIC_ONLY = { CD1_REQUEST_CAPACITY_MODE: 'atomic', DATABASE_URL: 'postgres://ci/db' };
const OFF = {};

function memoryStore() {
  const data = new Map();
  return {
    data,
    failWrites: false,
    list({ prefix = '', paginate } = {}) {
      const blobs = [...data.keys()].filter((k) => k.startsWith(prefix)).sort().map((key) => ({ key }));
      if (paginate) return (async function* pages() { yield { blobs }; })();
      return Promise.resolve({ blobs });
    },
    async get(key, opts = {}) {
      if (!data.has(key)) return null;
      const v = data.get(key);
      return opts.type === 'json' ? JSON.parse(v) : v;
    },
    async setJSON(key, value, opts = {}) {
      if (this.failWrites) throw new Error('index_write_failed');
      if (opts.onlyIfNew && data.has(key)) return { modified: false };
      data.set(key, JSON.stringify(value));
      return { modified: true };
    },
    async set(key, value, opts = {}) {
      if (opts.onlyIfNew && data.has(key)) return { modified: false };
      data.set(key, typeof value === 'string' ? value : JSON.stringify(value));
      return { modified: true };
    },
    async delete(key) { data.delete(key); },
  };
}

const pending = (id, time = '10:00 AM', extra = {}) => ({
  id, preferredDate: DATE, preferredTime: time, isDraft: false, kind: 'booking',
  appointmentStatus: 'pending_review', jobStatus: 'not_started', status: 'Pending Review', bookingVersion: 1, ...extra,
});
const confirmed = (id, time = '10:00 AM', extra = {}) => pending(id, time, { appointmentStatus: 'confirmed', jobStatus: 'confirmed', status: 'Confirmed', ...extra });
const holders = (store, date = DATE, time = '10:00 AM', state = 'booked') => [...store.data.keys()]
  .map(SlotIndex.parseSlotIndexKey).filter((e) => e && e.slotDate === date && e.slotTime === time && e.state === state).map((e) => e.bookingId).sort();
const keysOf = (store, id) => [...store.data.keys()].filter((k) => k.endsWith(`/${id}`)).sort();

let index;
let bookings;
let config;
function seed(...list) {
  for (const b of list) bookings._data.set(b.id, { value: JSON.stringify(b), etag: `seed-${b.id}` });
}
async function keyFor(b) { await SlotIndex.reserveBookedSpan(b, NOW, { config }); }
async function stored(id) { return bookings.get(id, { type: 'json' }); }

beforeEach(() => {
  index = memoryStore();
  bookings = createCasMemoryStore({});
  config = withCapacity(1);
  revenueCalls.length = 0;
  SlotIndex.setSlotIndexStoreOverride(index);
  BookingRepo.setBookingStoreOverride(bookings);
  CC.setCheckoutStrongStoreFactory(async () => index);
  const lock = CE.createMemoryLock();
  CC.setCheckoutLockFactory(() => lock);
  CC.setAvailabilityLoaderOverride(async () => ({ ok: true, config }));
});
afterEach(() => {
  SlotIndex.setSlotIndexStoreOverride(null);
  BookingRepo.setBookingStoreOverride(null);
  CC.setCheckoutStrongStoreFactory(null);
  CC.setCheckoutLockFactory(null);
  CC.setAvailabilityLoaderOverride(null);
  SlotIndex.setSlotIndexSyncLockFactory(null);
});

/* --------------------------------------------------------------- gates */

describe('runtime gates: everything off by default', () => {
  it('no env → all off; confirmed capacity implemented but inactive', () => {
    const g = Gates.resolveRuntimeGates({});
    assert.equal(g.requestCapacity.effective, 'off');
    assert.equal(g.confirmedCapacity.effective, false);
    assert.equal(g.alternativeOffers.effective, false);
    assert.equal(g.autoConfirmation.effective, 'off');
    assert.equal(g.requestExpiry.effective, 'off');
    assert.equal(g.adminActivationAvailable, false);
    assert.equal(g.historicalAutoConfirmFlag.read, false);
    assert.equal(Gates.IMPLEMENTED.confirmedCapacity, true);
    assert.equal(CC.confirmedCapacityActive({}), false);
  });

  it('confirmed capacity alone is blocked until atomic request capacity is on', () => {
    const g = Gates.resolveRuntimeGates({ CD1_CONFIRMED_CAPACITY_ENFORCEMENT: 'true' });
    assert.equal(g.confirmedCapacity.effective, false);
    assert.deepEqual(g.confirmedCapacity.blockers, ['requires_atomic_request_capacity']);
    assert.equal(CC.confirmedCapacityActive(ON), true);
  });

  it('offers stay unimplemented; auto-confirmation ignores legacy truthy values and needs duration enforcement', () => {
    const g = Gates.resolveRuntimeGates({ ...ON, CD1_ALTERNATIVE_OFFERS: 'true', CD1_AUTO_CONFIRMATION: 'true' });
    assert.equal(g.alternativeOffers.effective, false);
    assert.equal(g.autoConfirmation.effective, 'off');
    const e = Gates.resolveRuntimeGates({ ...ON, CD1_AUTO_CONFIRMATION: 'enforce' });
    assert.equal(e.autoConfirmation.effective, 'shadow');
    assert.deepEqual(e.autoConfirmation.blockers, ['requires_duration_enforcement']);
    assert.equal(g.requestCapacity.effective, 'atomic');
  });
});

/* ------------------------------------------------------------ off path */

describe('gates off: identical legacy behavior', () => {
  it('protectConfirmation runs the transition directly: no reads, no lock, no keys', async () => {
    let lockUsed = false;
    CC.setCheckoutLockFactory(() => { lockUsed = true; return CE.createMemoryLock(); });
    let reads = 0;
    const out = await CC.protectConfirmation({ bookingId: 'CD1-X', env: OFF, run: async () => ({ ok: true, marker: 1 }), deps: { readBookings: async () => { reads += 1; return new Map(); } } });
    assert.deepEqual(out, { ok: true, marker: 1 });
    assert.equal(lockUsed, false);
    assert.equal(reads, 0);
    assert.equal(index.data.size, 0);
  });

  it('createWithCapacity writes the record with no index keys (documented legacy invisibility)', async () => {
    let writes = 0;
    const out = await CC.createWithCapacity({ booking: pending('CD1-ADM'), env: OFF, write: async () => { writes += 1; return { ok: true }; } });
    assert.equal(out.ok, true);
    assert.equal(writes, 1);
    assert.equal(index.data.size, 0, 'legacy admin creation writes no occupancy');
  });

  it('confirmation with gates off still confirms over a full window (legacy), via the same transition', async () => {
    seed(confirmed('CD1-A'), pending('CD1-B'));
    await keyFor(confirmed('CD1-A'));
    const prev = process.env.CD1_CONFIRMED_CAPACITY_ENFORCEMENT;
    delete process.env.CD1_CONFIRMED_CAPACITY_ENFORCEMENT;
    const r = await BookingConfirm.confirmBookingTransition({ bookingId: 'CD1-B' });
    if (prev !== undefined) process.env.CD1_CONFIRMED_CAPACITY_ENFORCEMENT = prev;
    assert.equal(r.ok, true);
    assert.equal(r.transitioned, true);
  });
});

/* ------------------------------------------------ confirmation protection */

describe('confirmed capacity: manual confirmation', () => {
  it('refuses a confirmation when confirmed appointments fill the window; booking untouched', async () => {
    seed(confirmed('CD1-A'), pending('CD1-B'));
    await keyFor(confirmed('CD1-A'));
    let ran = 0;
    const out = await CC.protectConfirmation({ bookingId: 'CD1-B', env: ON, run: async () => { ran += 1; return { ok: true }; } });
    assert.equal(out.ok, false);
    assert.equal(out.error, 'capacity_conflict');
    assert.equal(out.statusCode, 409);
    assert.equal(ran, 0, 'transition never ran');
    assert.deepEqual(keysOf(index, 'CD1-B'), []);
    assert.deepEqual(holders(index), ['CD1-A']);
  });

  it('pending requests do not occupy the team: a pending holder does not block confirmation (hybrid compatibility)', async () => {
    config = withCapacity(1);
    seed(pending('CD1-P1'), pending('CD1-P2'));
    // Legacy/policy overflow: both pending requests hold the window.
    await index.setJSON(SlotIndex.slotIndexKey({ ...SlotIndex.slotHoldForBooking(pending('CD1-P1')), slotDate: DATE, slotTime: '10:00 AM', bookingId: 'CD1-P1' }), 1);
    await index.setJSON(SlotIndex.slotIndexKey({ ...SlotIndex.slotHoldForBooking(pending('CD1-P2')), slotDate: DATE, slotTime: '10:00 AM', bookingId: 'CD1-P2' }), 1);
    const first = await withEnv(ON, () => BookingConfirm.confirmBookingTransition({ bookingId: 'CD1-P1' }));
    assert.equal(first.ok, true);
    const second = await withEnv(ON, () => BookingConfirm.confirmBookingTransition({ bookingId: 'CD1-P2' }));
    assert.equal(second.ok, false);
    assert.equal(second.error, 'capacity_conflict');
    assert.equal((await stored('CD1-P2')).appointmentStatus, 'pending_review');
  });

  it('competing pending requests confirmed concurrently → exactly capacity many', async () => {
    config = withCapacity(2);
    const ids = ['CD1-C1', 'CD1-C2', 'CD1-C3', 'CD1-C4', 'CD1-C5'];
    seed(...ids.map((id) => pending(id)));
    const results = await withEnv(ON, () => Promise.all(ids.map((id) => BookingConfirm.confirmBookingTransition({ bookingId: id }))));
    assert.equal(results.filter((r) => r.ok).length, 2, JSON.stringify(results.map((r) => r.error || 'ok')));
    assert.equal(results.filter((r) => r.error === 'capacity_conflict').length, 3);
    const confirmedIds = [];
    for (const id of ids) if ((await stored(id)).appointmentStatus === 'confirmed') confirmedIds.push(id);
    assert.equal(confirmedIds.length, 2);
    assert.deepEqual(holders(index), confirmedIds.sort());
  });

  it('two confirmations of the same booking → one transition, one revenue settlement per success', async () => {
    seed(pending('CD1-S'));
    const [a, b] = await withEnv(ON, () => Promise.all([
      BookingConfirm.confirmBookingTransition({ bookingId: 'CD1-S' }),
      BookingConfirm.confirmBookingTransition({ bookingId: 'CD1-S' }),
    ]));
    assert.equal(a.ok && b.ok, true);
    assert.equal([a, b].filter((r) => r.transitioned).length, 1);
    assert.equal([a, b].filter((r) => r.idempotent).length, 1);
    assert.deepEqual(keysOf(index, 'CD1-S').length, 1);
  });

  it('a failed confirmation emits no revenue, no history, no portal state', async () => {
    seed(confirmed('CD1-A'), pending('CD1-B', '10:00 AM', { eventLog: [] }));
    await keyFor(confirmed('CD1-A'));
    const before = await stored('CD1-B');
    const r = await withEnv(ON, () => BookingConfirm.confirmBookingTransition({ bookingId: 'CD1-B' }));
    assert.equal(r.error, 'capacity_conflict');
    assert.deepEqual(revenueCalls, []);
    assert.deepEqual(await stored('CD1-B'), before, 'record byte-identical');
  });

  it('already confirmed → idempotent run, no capacity work even if the window is now full', async () => {
    seed(confirmed('CD1-A'), confirmed('CD1-B'));
    await keyFor(confirmed('CD1-A'));
    let ran = 0;
    const out = await CC.protectConfirmation({ bookingId: 'CD1-B', env: ON, run: async () => { ran += 1; return { ok: true, idempotent: true }; } });
    assert.equal(out.ok, true);
    assert.equal(ran, 1);
  });

  it('a pending booking without keys (legacy admin) gets its span reserved before confirmation', async () => {
    seed(pending('CD1-L'));
    const r = await withEnv(ON, () => BookingConfirm.confirmBookingTransition({ bookingId: 'CD1-L' }));
    assert.equal(r.ok, true);
    assert.deepEqual(holders(index), ['CD1-L']);
  });

  it('missing keys blocked by another booking’s booked key → conflict, nothing written', async () => {
    seed(pending('CD1-P'), pending('CD1-L'));
    await keyFor(pending('CD1-P'));
    const r = await withEnv(ON, () => BookingConfirm.confirmBookingTransition({ bookingId: 'CD1-L' }));
    assert.equal(r.error, 'capacity_conflict');
    assert.deepEqual(keysOf(index, 'CD1-L'), []);
    assert.deepEqual(holders(index), ['CD1-P'], 'existing valid hold untouched');
  });

  it('transition failure releases only what this attempt wrote and restores the booking’s own draft hold', async () => {
    seed(pending('CD1-F'), confirmed('CD1-O', '2:00 PM'));
    await keyFor(confirmed('CD1-O', '2:00 PM'));
    const draftKey = SlotIndex.slotIndexKey({ slotDate: DATE, slotTime: '10:00 AM', state: SlotIndex.STATE_DRAFT, expiresAtMs: NOW + 600000, bookingId: 'CD1-F' });
    await index.setJSON(draftKey, 1);
    const before = keysOf(index, 'CD1-F');
    const out = await CC.protectConfirmation({ bookingId: 'CD1-F', env: ON, nowMs: NOW, run: async () => ({ ok: false, error: 'commit_failed', statusCode: 500 }) });
    assert.equal(out.error, 'commit_failed');
    assert.deepEqual(keysOf(index, 'CD1-F'), before, 'exact snapshot restored');
    assert.deepEqual(holders(index, DATE, '2:00 PM'), ['CD1-O'], 'other bookings untouched');
  });

  it('ambiguous outcome: transition throws but the booking is confirmed → capacity retained', async () => {
    seed(pending('CD1-AMB'));
    const out = await CC.protectConfirmation({
      bookingId: 'CD1-AMB',
      env: ON,
      run: async () => {
        const cur = await stored('CD1-AMB');
        await bookings.setJSON('CD1-AMB', { ...cur, appointmentStatus: 'confirmed', jobStatus: 'confirmed', status: 'Confirmed' });
        throw new Error('socket hang up after commit');
      },
    });
    assert.equal(out.ok, false);
    assert.equal(out.error, 'confirmation_outcome_ambiguous');
    assert.deepEqual(holders(index), ['CD1-AMB'], 'confirmed booking keeps its cells');
    const retry = await withEnv(ON, () => BookingConfirm.confirmBookingTransition({ bookingId: 'CD1-AMB' }));
    assert.equal(retry.ok, true);
    assert.equal(retry.idempotent, true);
  });

  it('ambiguous outcome with unreadable store → capacity retained (fail safe)', async () => {
    seed(pending('CD1-U'));
    let reads = 0;
    const out = await CC.protectConfirmation({
      bookingId: 'CD1-U',
      env: ON,
      run: async () => { throw new Error('timeout'); },
      deps: { readBookings: async (ids) => { reads += 1; if (reads >= 3) throw new Error('store down'); const m = new Map(); for (const id of ids) m.set(id, await stored(id)); return m; } },
    });
    assert.equal(out.ok, false);
    assert.equal(out.capacityRetained, 'outcome_unknown');
    assert.deepEqual(holders(index), ['CD1-U']);
  });

  it('commit succeeded but its index re-sync failed → span repaired inside the lock', async () => {
    seed(pending('CD1-R'));
    const out = await CC.protectConfirmation({
      bookingId: 'CD1-R',
      env: ON,
      run: async () => {
        for (const k of keysOf(index, 'CD1-R')) await index.delete(k);
        return { ok: true, transitioned: true };
      },
    });
    assert.equal(out.ok, true);
    assert.deepEqual(holders(index), ['CD1-R']);
  });

  // F1 (Codex audit 2026-12-11): commit succeeded, re-sync dropped the keys
  // and the repair itself failed. Must never report a confirmation.
  it('F1: repair failure → 503 confirmation_occupancy_unverified, day blocked, reconcile repairs', async () => {
    seed(pending('CD1-F1'));
    const realSet = index.setJSON.bind(index);
    let slotWritesDown = false;
    index.setJSON = async (key, value, opts) => {
      if (slotWritesDown && !String(key).startsWith('incident/')) throw new Error('index_write_failed');
      return realSet(key, value, opts);
    };
    const out = await CC.protectConfirmation({
      bookingId: 'CD1-F1',
      env: ON,
      run: async () => {
        await bookings.setJSON('CD1-F1', confirmed('CD1-F1'));
        for (const k of keysOf(index, 'CD1-F1')) await index.delete(k);
        slotWritesDown = true;
        return { ok: true, transitioned: true };
      },
    });
    assert.equal(out.ok, false);
    assert.equal(out.statusCode, 503);
    assert.equal(out.error, 'confirmation_occupancy_unverified');
    assert.equal(out.occupancyRepairNeeded, true);
    assert.equal(out.incidentRecorded, true);
    assert.deepEqual(holders(index), []);
    // Another booking cannot take the unverified day.
    slotWritesDown = false;
    const other = await SlotIndex.reserveBookedSpan(confirmed('CD1-OTHER', '2:00 PM'), NOW, { config });
    assert.equal(other.ok, false);
    assert.equal(other.occupancyIncident, true);
    // Reconciliation restores the span and reopens the day.
    const rec = await SlotIndex.reconcileOccupancyIncidents({ readBooking: stored, nowMs: NOW });
    assert.equal(rec.repaired, 1);
    assert.equal(rec.stillOpen, 0);
    assert.deepEqual(holders(index), ['CD1-F1']);
    assert.deepEqual(await SlotIndex.listOccupancyIncidents(), []);
    const later = await SlotIndex.reserveBookedSpan(confirmed('CD1-OTHER', '2:00 PM'), NOW, { config: withCapacity(2) });
    assert.equal(later.ok, true);
  });

  it('F1: incident persistence failure stops before the confirmation commit', async () => {
    seed(pending('CD1-F1-INC'));
    const realSet = index.setJSON.bind(index);
    index.setJSON = async (key, value, opts) => {
      if (String(key).startsWith('incident/')) throw new Error('incident_store_down');
      return realSet(key, value, opts);
    };
    let commits = 0;
    const out = await CC.protectConfirmation({
      bookingId: 'CD1-F1-INC',
      env: ON,
      nowMs: NOW,
      run: async () => { commits += 1; return { ok: true }; },
      deps: { reportOccupancyAlert: async () => ({ logged: true }) },
    });
    assert.equal(out.ok, false);
    assert.equal(out.statusCode, 503);
    assert.equal(out.committed, false);
    assert.equal(out.incidentRecorded, false);
    assert.equal(commits, 0, 'confirmation commit must not start without the durable incident');
    assert.equal((await stored('CD1-F1-INC')).appointmentStatus, 'pending_review');
  });

  it('F1: bounded incident write acknowledgement without persistence prevents a multi-day commit', { timeout: 1500 }, async () => {
    const booking = pending('CD1-F1-ACK', '8:00 AM', { appointmentSchedule: { days: [
      { date: DATE, slots: ['8:00 AM'] }, { date: DATE2, slots: ['8:00 AM'] },
    ] } });
    seed(booking);
    const write = index.setJSON.bind(index);
    const read = index.get.bind(index);
    const incidentWrites = [];
    const incidentReads = [];
    index.setJSON = async (key, value, options) => {
      if (key.startsWith('incident/')) {
        incidentWrites.push(value.date);
        if (value.date === DATE2) return { modified: true }; // acknowledged but never persisted
      }
      return write(key, value, options);
    };
    index.get = async (key, options) => {
      if (key.startsWith('incident/')) incidentReads.push(options.consistency);
      return read(key, options);
    };
    const alerts = [];
    const result = await CC.protectConfirmation({
      bookingId: booking.id, env: ON, nowMs: NOW,
      run: () => assert.fail('confirmation commit must not run'),
      deps: { reportOccupancyAlert: async ({ meta }) => alerts.push(meta.phase) },
    });
    assert.equal(result.statusCode, 503);
    assert.equal(result.committed, false);
    assert.equal(result.incidentRecorded, false);
    assert.deepEqual(incidentWrites, [DATE, DATE2]);
    assert.deepEqual(incidentReads, ['strong', 'strong']);
    assert.deepEqual(alerts, ['precommit_incident']);
    assert.deepEqual(await stored(booking.id), booking);
    assert.deepEqual(keysOf(index, booking.id), []);
    assert.deepEqual((await SlotIndex.listOccupancyIncidents()).map((row) => row.date), [DATE]);
  });

  it('F1: foreign incident blocks confirmation even when the full span is already held', async () => {
    const booking = pending('CD1-F1-HELD', '8:00 AM', { appointmentSchedule: { days: [
      { date: DATE, slots: ['8:00 AM'] }, { date: DATE2, slots: ['8:00 AM'] },
    ] } });
    const foreign = confirmed('CD1-F1-FOREIGN', '2:00 PM', { preferredDate: DATE2 });
    seed(booking, foreign);
    await keyFor(booking);
    assert.equal((await SlotIndex.bookedSpanReady(booking, NOW)).complete, true);
    assert.equal((await SlotIndex.recordOccupancyIncident(foreign)).ok, true);
    const before = [...index.data];
    let commits = 0;
    const result = await CC.protectConfirmation({
      bookingId: booking.id, env: ON, nowMs: NOW,
      run: async () => { commits += 1; return { ok: true }; },
    });
    assert.equal(commits, 0, 'a foreign incident must block the commit even without a new reservation');
    assert.equal(result.statusCode, 503);
    assert.equal(result.error, 'booking_verification_unavailable');
    assert.deepEqual(await stored(booking.id), booking);
    assert.deepEqual([...index.data], before);
  });

  it('F1: allocation attempted after commit is blocked by the incident that already exists', async () => {
    seed(pending('CD1-F1-GAP'));
    let competing;
    const out = await CC.protectConfirmation({
      bookingId: 'CD1-F1-GAP',
      env: ON,
      nowMs: NOW,
      run: async () => {
        await bookings.setJSON('CD1-F1-GAP', confirmed('CD1-F1-GAP'));
        competing = await SlotIndex.reserveBookedSpan(confirmed('CD1-F1-COMPETE', '2:00 PM'), NOW, { config });
        return { ok: true, transitioned: true, booking: confirmed('CD1-F1-GAP') };
      },
    });
    assert.equal(competing.ok, false);
    assert.equal(competing.occupancyIncident, true);
    assert.equal(out.ok, true);
    assert.equal(out.occupancyVerified, true);
  });

  it('F1: repeated confirmation after 503 reconciles, closes the incident, then notifies once', async () => {
    seed(pending('CD1-F1-RETRY'));
    let notified = 0;
    const originalSync = SlotIndex.syncSlotIndex;
    try {
      SlotIndex.syncSlotIndex = async (booking) => {
        for (const key of keysOf(index, booking.id)) await index.delete(key);
        index.failWrites = true;
        return { ok: false, error: 'injected_post_commit_index_failure' };
      };
      const first = await BookingConfirm.confirmAppointment({
        bookingId: 'CD1-F1-RETRY',
        transitionEnv: ON,
        now: new Date(NOW).toISOString(),
        deps: {
          notifyConfirmed: async (booking) => { notified += 1; return booking; },
        },
      });
      assert.equal(first.ok, false);
      assert.equal(first.statusCode, 503);
      assert.equal(first.committed, true);
      assert.equal(notified, 0);
      assert.equal((await stored('CD1-F1-RETRY')).capacityReconciliation.status, 'pending_verification');
    } finally {
      SlotIndex.syncSlotIndex = originalSync;
      index.failWrites = false;
    }

    const retry = await BookingConfirm.confirmAppointment({
      bookingId: 'CD1-F1-RETRY',
      transitionEnv: ON,
      now: new Date(NOW + 1000).toISOString(),
      deps: { notifyConfirmed: async (booking) => { notified += 1; return booking; } },
    });
    assert.equal(retry.ok, true);
    assert.equal(retry.confirmed, true);
    assert.equal(retry.idempotent, true);
    assert.equal(notified, 1);
    assert.equal((await stored('CD1-F1-RETRY')).capacityReconciliation, null);
    assert.deepEqual(await SlotIndex.listOccupancyIncidents(), []);
  });

  it('F1: verified occupancy succeeds once when only incident cleanup fails', async () => {
    seed(pending('CD1-F1-CLOSE'));
    let notified = 0;
    const originalClose = SlotIndex.closeOccupancyIncident;
    try {
      SlotIndex.closeOccupancyIncident = async () => ({ ok: false, error: 'incident_close_unverified' });
      const result = await BookingConfirm.confirmAppointment({
        bookingId: 'CD1-F1-CLOSE',
        transitionEnv: ON,
        now: new Date(NOW).toISOString(),
        deps: { notifyConfirmed: async (booking) => { notified += 1; return booking; } },
      });
      assert.equal(result.ok, true);
      assert.equal(result.confirmed, true);
      assert.equal(result.incidentCleanupPending, true);
      assert.equal(result.occupancyVerified, true);
      assert.equal(notified, 1, 'verified confirmation notice is not lost behind a cleanup-only failure');
      assert.equal((await stored('CD1-F1-CLOSE')).capacityReconciliation, null);
      assert.equal((await SlotIndex.listOccupancyIncidents()).length, 1, 'conservative incident remains for the worker');
    } finally {
      SlotIndex.closeOccupancyIncident = originalClose;
    }
    const reconciled = await SlotIndex.reconcileOccupancyIncidents({ readBooking: stored, nowMs: NOW });
    assert.equal(reconciled.repaired, 1);
    assert.deepEqual(await SlotIndex.listOccupancyIncidents(), []);
  });

  it('F1: reconcile keeps the incident open while the store still fails, closes it for a cancelled booking', async () => {
    seed(confirmed('CD1-F2'));
    await SlotIndex.recordOccupancyIncident(confirmed('CD1-F2'), { reason: 'test' });
    index.failWrites = true;
    const Rec = SlotIndex;
    const r1 = await Rec.reconcileOccupancyIncidents({ readBooking: stored, nowMs: NOW });
    assert.equal(r1.ok, false);
    assert.equal(r1.stillOpen, 1);
    index.failWrites = false;
    await bookings.setJSON('CD1-F2', confirmed('CD1-F2', '10:00 AM', { appointmentStatus: 'cancelled', status: 'Cancelled', jobStatus: 'cancelled' }));
    const r2 = await Rec.reconcileOccupancyIncidents({ readBooking: stored, nowMs: NOW });
    assert.equal(r2.closed, 1);
    assert.deepEqual(await SlotIndex.listOccupancyIncidents(), []);
  });

  it('F1: reconciler re-verifies after reserve and never closes an unpersisted span', async () => {
    const booking = confirmed('CD1-F1-NOOP', '10:00 AM', {
      capacityReconciliation: { version: 1, status: 'pending_verification', dates: [DATE] },
    });
    seed(booking);
    await SlotIndex.recordOccupancyIncident(booking, { reason: 'test_noop' });
    const realSet = index.setJSON.bind(index);
    index.setJSON = async (key, value, opts) => {
      if (String(key).startsWith('incident/') || String(key).startsWith('span-claim/')) return realSet(key, value, opts);
      return { modified: true }; // provider acknowledged, but the slot is absent
    };
    const result = await SlotIndex.reconcileOccupancyIncidents({ readBooking: stored, nowMs: NOW });
    assert.equal(result.ok, false);
    assert.equal(result.stillOpen, 1);
    assert.equal(result.repaired, 0);
    assert.equal((await SlotIndex.listOccupancyIncidents()).length, 1);
    assert.equal((await stored('CD1-F1-NOOP')).capacityReconciliation.status, 'pending_verification');
  });

  it('F1: worker cannot close the pre-commit block while confirmation holds the day lock', async () => {
    const booking = pending('CD1-F1-WORKER');
    seed(booking);
    let entered;
    let resume;
    const beforeCommit = new Promise((resolve) => { entered = resolve; });
    const releaseCommit = new Promise((resolve) => { resume = resolve; });
    const confirming = CC.protectConfirmation({ bookingId: booking.id, env: ON, nowMs: NOW, run: async () => {
      entered();
      await releaseCommit;
      return { ok: false, error: 'injected_before_commit' };
    } });
    await beforeCommit;
    let waiting;
    const trying = new Promise((resolve) => { waiting = resolve; });
    const worker = SlotIndex.reconcileOccupancyIncidents({ readBooking: stored, nowMs: NOW, withDayLocks(dates, work) {
      waiting();
      return CC.withCapacityLock(dates, work);
    } });
    await trying;
    try {
      assert.equal((await SlotIndex.listOccupancyIncidents()).length, 1);
      const competitor = await SlotIndex.reserveBookedSpan(pending('CD1-F1-OTHER', '2:00 PM'), NOW);
      assert.equal(competitor.occupancyIncident, true);
    } finally { resume(); }
    await Promise.all([confirming, worker]);
    assert.deepEqual(await SlotIndex.listOccupancyIncidents(), []);
  });

  it('F1: a failed repair retains booked cells that already existed', async () => {
    const booking = confirmed('CD1-F1-RETAIN', '10:00 AM', { appointmentDurationMinutes: 240 });
    seed(booking);
    const own = SlotIndex.slotIndexKey({ slotDate: DATE, slotTime: '10:00 AM', state: 'booked', bookingId: booking.id });
    await index.setJSON(own, 1);
    await SlotIndex.recordOccupancyIncident(booking);
    const write = index.setJSON.bind(index);
    index.setJSON = async (key, ...args) => {
      if (SlotIndex.parseSlotIndexKey(key) && key !== own) throw new Error('injected_repair_failure');
      return write(key, ...args);
    };
    const result = await SlotIndex.reconcileOccupancyIncidents({ readBooking: stored, nowMs: NOW });
    assert.equal(result.stillOpen, 1);
    assert.deepEqual(keysOf(index, booking.id), [own]);
  });

  it('F1: production refuses confirmation when capacity protection is disabled', async () => {
    const isolation = require('../netlify/lib/runtime-isolation');
    const readState = isolation.runtimeIsolationState;
    try {
      isolation.runtimeIsolationState = () => ({ runtime: 'netlify', reason: 'production', allowed: true });
      const result = await CC.protectConfirmation({ env: { CONTEXT: 'production' }, run: () => assert.fail('commit invoked') });
      assert.equal(result.statusCode, 503);
    } finally {
      isolation.runtimeIsolationState = readState;
    }
  });

  it('F1: reconciler keeps the incident open when durable booking-state resolution fails', async () => {
    const booking = confirmed('CD1-F1-STATE', '10:00 AM', {
      capacityReconciliation: { version: 1, status: 'pending_verification', dates: [DATE] },
    });
    seed(booking);
    await keyFor(booking);
    await SlotIndex.recordOccupancyIncident(booking, { reason: 'test_state_failure' });
    const originalSet = bookings.setJSON.bind(bookings);
    bookings.setJSON = async (key, value, opts) => {
      if (key === booking.id && value && value.capacityReconciliation === null) throw new Error('booking_state_down');
      return originalSet(key, value, opts);
    };
    const result = await SlotIndex.reconcileOccupancyIncidents({ readBooking: stored, nowMs: NOW });
    assert.equal(result.ok, false);
    assert.equal(result.stillOpen, 1);
    assert.equal(result.errors, 1);
    assert.equal((await SlotIndex.listOccupancyIncidents()).length, 1);
  });

  it('F1: confirmAppointment sends no notice when occupancy is unverified', async () => {
    let notified = 0;
    const res = await BookingConfirm.confirmAppointment({
      bookingId: 'CD1-N',
      deps: {
        transition: async () => ({ ok: false, error: 'confirmation_occupancy_unverified', statusCode: 503, occupancyRepairNeeded: true, userMessage: 'x' }),
        notifyConfirmed: async (b) => { notified += 1; return b; },
      },
    });
    assert.equal(res.confirmed, false);
    assert.equal(res.statusCode, 503);
    assert.equal(res.occupancyRepairNeeded, true);
    assert.equal(notified, 0);
  });

  it('storage, lock and configuration failures fail closed (503) and never run the transition', async () => {
    seed(pending('CD1-Z'));
    const run = async () => { throw new Error('must not run'); };
    const readFail = await CC.protectConfirmation({ bookingId: 'CD1-Z', env: ON, run, deps: { readBookings: async () => { throw new Error('down'); } } });
    assert.equal(readFail.statusCode, 503);
    CC.setAvailabilityLoaderOverride(async () => ({ ok: false }));
    const cfgFail = await CC.protectConfirmation({ bookingId: 'CD1-Z', env: ON, run });
    assert.equal(cfgFail.statusCode, 503);
    CC.setAvailabilityLoaderOverride(async () => ({ ok: true, config }));
    CC.setCheckoutLockFactory(() => ({ withLock: async () => { const e = new Error('capacity_lock_unavailable'); e.code = 'capacity_lock_unavailable'; throw e; } }));
    const lockFail = await CC.protectConfirmation({ bookingId: 'CD1-Z', env: ON, run });
    assert.equal(lockFail.statusCode, 503);
    assert.equal(lockFail.error, 'booking_verification_unavailable');
    CC.setCheckoutLockFactory(() => CE.createMemoryLock());
    CC.setCheckoutStrongStoreFactory(async () => { throw new Error('blobs down'); });
    const storeFail = await CC.protectConfirmation({ bookingId: 'CD1-Z', env: ON, run });
    assert.equal(storeFail.statusCode, 503);
    assert.equal((await stored('CD1-Z')).appointmentStatus, 'pending_review');
  });

  it('cancelled and archived holders and expired holds do not consume confirmed capacity', async () => {
    seed(pending('CD1-X', '10:00 AM', { appointmentStatus: 'cancelled' }), pending('CD1-T', '10:00 AM', { status: 'archived_test' }), pending('CD1-N'));
    await index.setJSON(SlotIndex.slotIndexKey({ slotDate: DATE, slotTime: '10:00 AM', state: SlotIndex.STATE_BOOKED, expiresAtMs: 0, bookingId: 'CD1-N' }), 1);
    await index.setJSON(SlotIndex.slotIndexKey({ slotDate: DATE, slotTime: '10:00 AM', state: SlotIndex.STATE_BOOKED, expiresAtMs: 0, bookingId: 'CD1-X' }), 1);
    await index.setJSON(SlotIndex.slotIndexKey({ slotDate: DATE, slotTime: '10:00 AM', state: SlotIndex.STATE_DRAFT, expiresAtMs: NOW - 1, bookingId: 'CD1-EXP' }), 1);
    config = withCapacity(2);
    await index.setJSON(SlotIndex.slotIndexKey({ slotDate: DATE, slotTime: '10:00 AM', state: SlotIndex.STATE_BOOKED, expiresAtMs: 0, bookingId: 'CD1-T' }), 1);
    let ran = 0;
    const out = await CC.protectConfirmation({ bookingId: 'CD1-N', env: ON, nowMs: NOW, run: async () => { ran += 1; return { ok: true }; } });
    assert.equal(out.ok, true);
    assert.equal(ran, 1);
  });

  it('residual booked keys still block NEW reservations (legacy fail-safe phantom occupancy)', async () => {
    seed(pending('CD1-X', '10:00 AM', { appointmentStatus: 'cancelled' }), pending('CD1-N2'));
    await index.setJSON(SlotIndex.slotIndexKey({ slotDate: DATE, slotTime: '10:00 AM', state: SlotIndex.STATE_BOOKED, expiresAtMs: 0, bookingId: 'CD1-X' }), 1);
    const out = await CC.protectConfirmation({ bookingId: 'CD1-N2', env: ON, run: async () => ({ ok: true }) });
    assert.equal(out.error, 'capacity_conflict', 'never over-admits; residual keys need a separate authorized cleanup');
  });

  it('a holder whose record cannot be found counts as confirmed (fail closed)', async () => {
    seed(pending('CD1-N'));
    await index.setJSON(SlotIndex.slotIndexKey({ slotDate: DATE, slotTime: '10:00 AM', state: SlotIndex.STATE_BOOKED, expiresAtMs: 0, bookingId: 'CD1-GHOST' }), 1);
    const out = await CC.protectConfirmation({ bookingId: 'CD1-N', env: ON, run: async () => ({ ok: true }) });
    assert.equal(out.error, 'capacity_conflict');
  });

  it('configuration changes apply to the next confirmation (capacity raised, then lowered)', async () => {
    seed(confirmed('CD1-A'), pending('CD1-B'), pending('CD1-C'));
    await keyFor(confirmed('CD1-A'));
    config = withCapacity(2);
    assert.equal((await withEnv(ON, () => BookingConfirm.confirmBookingTransition({ bookingId: 'CD1-B' }))).ok, true);
    config = withCapacity(1);
    assert.equal((await withEnv(ON, () => BookingConfirm.confirmBookingTransition({ bookingId: 'CD1-C' }))).error, 'capacity_conflict');
  });

  it('unknown duration → only the start window is checked (no invented duration); recorded long duration → whole span', async () => {
    seed(confirmed('CD1-A', '12:00 PM'), pending('CD1-SHORT', '10:00 AM'), pending('CD1-LONG', '8:00 AM', { appointmentDurationMinutes: 600 }));
    await keyFor(confirmed('CD1-A', '12:00 PM'));
    const short = await CC.protectConfirmation({ bookingId: 'CD1-SHORT', env: ON, run: async () => ({ ok: false, error: 'stop' }) });
    assert.equal(short.error, 'stop', 'start window free → reached the transition');
    const long = await CC.protectConfirmation({ bookingId: 'CD1-LONG', env: ON, run: async () => ({ ok: true }) });
    assert.equal(long.error, 'capacity_conflict', '600-minute span overlaps the confirmed 12:00 PM');
  });

  it('multi-day schedules lock every date, sorted, once', async () => {
    const seen = [];
    CC.setCheckoutLockFactory(() => ({ withLock: async (keys, work) => { seen.push([...keys]); return work(); } }));
    seed(pending('CD1-MD', '8:00 AM', { appointmentSchedule: { days: [{ date: DATE2, slots: ['8:00 AM'] }, { date: DATE, slots: ['8:00 AM'] }] } }));
    await CC.protectConfirmation({ bookingId: 'CD1-MD', env: ON, run: async () => ({ ok: true }) });
    assert.equal(seen.length, 1);
    assert.deepEqual([...new Set(seen[0])].sort(), [DATE, DATE2]);
  });

  it('verification incident blocks a nested allocation until confirmation is durably verified', async () => {
    seed(pending('CD1-NEST'));
    const out = await CC.protectConfirmation({
      bookingId: 'CD1-NEST',
      env: ON,
      run: async () => {
        const inner = await CC.reserveFinal(pending('CD1-INNER', '2:00 PM'), NOW, { config, env: ON });
        const cross = await CC.reserveFinal(pending('CD1-CROSS', '2:00 PM', { preferredDate: DATE2 }), NOW, { config, env: ON });
        return { ok: true, inner, cross };
      },
    });
    assert.equal(out.ok, true);
    assert.equal(out.inner.ok, false);
    assert.equal(out.inner.occupancyIncident, true);
    assert.equal(out.cross.error, 'nested_capacity_lock_refused');
  });
});

/* ------------------------------------------------------ admin creation */

describe('atomic admin creation', () => {
  const adminBody = (time = '10:00 AM', extra = {}) => ({ firstName: 'Test', phone: '2015550100', zipCode: '07601', vehicles: [{ cat: 'cars', pkgId: 'maint', tierKey: 'small', addons: [] }], preferredDate: DATE, preferredTime: time, ...extra });

  it('reserves the span before the record and refuses a full window (409), nothing written', async () => {
    seed(confirmed('CD1-A'));
    await keyFor(confirmed('CD1-A'));
    const r = await createAdminAppointment(bookings, adminBody(), { env: ATOMIC_ONLY, capacityDeps: { loadAvailability: async () => ({ ok: true, config }) } });
    assert.equal(r.ok, false);
    assert.equal(r.statusCode, 409);
    assert.equal(bookings._data.size, 1, 'no admin record');
    const ok = await createAdminAppointment(bookings, adminBody('2:00 PM'), { env: ATOMIC_ONLY, capacityDeps: { loadAvailability: async () => ({ ok: true, config }) } });
    assert.equal(ok.ok, true);
    assert.deepEqual(holders(index, DATE, '2:00 PM'), [ok.bookingId]);
  });

  it('a live checkout draft also blocks admin creation (customer mid-payment keeps the window)', async () => {
    await index.setJSON(SlotIndex.slotIndexKey({ slotDate: DATE, slotTime: '10:00 AM', state: SlotIndex.STATE_DRAFT, expiresAtMs: Date.now() + 600000, bookingId: 'CD1-DRAFT' }), 1);
    const r = await createAdminAppointment(bookings, adminBody(), { env: ATOMIC_ONLY });
    assert.equal(r.statusCode, 409);
  });

  it('two concurrent admin creations of one window → exactly one', async () => {
    const rs = await Promise.all([1, 2, 3, 4].map(() => createAdminAppointment(bookings, adminBody(), { env: ATOMIC_ONLY })));
    assert.equal(rs.filter((r) => r.ok).length, 1);
    assert.equal(holders(index).length, 1);
  });

  it('admin creation vs checkout finalization of one window → exactly one', async () => {
    const [a, c] = await Promise.all([
      createAdminAppointment(bookings, adminBody(), { env: ATOMIC_ONLY }),
      CC.reserveFinal(pending('CD1-CHK'), NOW, { config, env: ATOMIC_ONLY }),
    ]);
    assert.equal([a.ok, c.ok].filter(Boolean).length, 1, JSON.stringify([a.error, c.error]));
    assert.equal(holders(index).length, 1);
  });

  it('closed dates, holidays and windows that are not offered are refused; incomplete schedules are 400', async () => {
    config = { ...AVAIL, dateOverrides: { [DATE]: { enabled: false } } };
    assert.equal((await createAdminAppointment(bookings, adminBody(), { env: ATOMIC_ONLY })).statusCode, 409);
    config = withCapacity(1);
    assert.equal((await createAdminAppointment(bookings, adminBody('9:00 AM'), { env: ATOMIC_ONLY })).statusCode, 409);
    assert.equal((await createAdminAppointment(bookings, adminBody('', { preferredTime: '' }), { env: ATOMIC_ONLY })).statusCode, 400);
    assert.equal(index.data.size, 0);
  });

  it('no date and no time → no capacity consumed, written as before', async () => {
    const r = await createAdminAppointment(bookings, adminBody('', { preferredDate: '', preferredTime: '' }), { env: ATOMIC_ONLY });
    assert.equal(r.ok, true);
    assert.equal(index.data.size, 0);
  });

  it('record write fails → only this attempt’s reservation is released', async () => {
    seed(confirmed('CD1-O', '2:00 PM'));
    await keyFor(confirmed('CD1-O', '2:00 PM'));
    const out = await CC.createWithCapacity({ booking: pending('CD1-NEWF'), env: ATOMIC_ONLY, write: async () => ({ ok: false, error: 'write_failed' }) });
    assert.equal(out.error, 'write_failed');
    assert.deepEqual(keysOf(index, 'CD1-NEWF'), []);
    assert.deepEqual(holders(index, DATE, '2:00 PM'), ['CD1-O']);
  });

  it('record write throws but the record exists (ambiguous) → ok, reservation kept', async () => {
    const out = await CC.createWithCapacity({
      booking: pending('CD1-NEWA'),
      env: ATOMIC_ONLY,
      write: async () => { await bookings.setJSON('CD1-NEWA', pending('CD1-NEWA')); throw new Error('response lost'); },
    });
    assert.equal(out.ok, true);
    assert.equal(out.recoveredAmbiguousWrite, true);
    assert.deepEqual(holders(index), ['CD1-NEWA']);
  });

  it('index failure or lock failure → 503, no record', async () => {
    index.failWrites = true;
    const r1 = await createAdminAppointment(bookings, adminBody(), { env: ATOMIC_ONLY });
    assert.equal(r1.ok, false);
    index.failWrites = false;
    CC.setCheckoutLockFactory(() => ({ withLock: async () => { throw new Error('pg down'); } }));
    const r2 = await createAdminAppointment(bookings, adminBody(), { env: ATOMIC_ONLY });
    assert.equal(r2.statusCode, 503);
    assert.equal(bookings._data.size, 0);
  });

  it('admin-created booking then confirmed: same cells, no double count', async () => {
    const created = await createAdminAppointment(bookings, adminBody(), { env: ON });
    assert.equal(created.ok, true);
    const r = await withEnv(ON, () => BookingConfirm.confirmBookingTransition({ bookingId: created.bookingId }));
    assert.equal(r.ok, true);
    assert.deepEqual(holders(index), [created.bookingId]);
  });
});

/* --------------------------------------------- callers: no side effects */

describe('callers produce no side effects on a refused confirmation', () => {
  let notifyCalls;
  let origNotify;
  beforeEach(() => {
    notifyCalls = 0;
    origNotify = Notifications.notifyConfirmed;
    Notifications.notifyConfirmed = async (b) => { notifyCalls += 1; return b; };
  });
  afterEach(() => { Notifications.notifyConfirmed = origNotify; QuickOpsAssign.resetQuickOpsTechRoster(); });

  it('confirmAppointment (Jobs Board / QuickOps): no notice on capacity conflict', async () => {
    seed(confirmed('CD1-A'), pending('CD1-B'));
    await keyFor(confirmed('CD1-A'));
    const r = await withEnv(ON, () => BookingConfirm.confirmAppointment({ bookingId: 'CD1-B', notifyOnIdempotent: true, deps: { notifyConfirmed: async () => { notifyCalls += 1; } } }));
    assert.equal(r.ok, false);
    assert.equal(r.statusCode, 409);
    assert.equal(notifyCalls, 0);
    assert.deepEqual(revenueCalls, []);
  });

  it('Confirm & Assign: conflict → no assignment, no notice', async () => {
    seed(confirmed('CD1-A'), pending('CD1-B'));
    await keyFor(confirmed('CD1-A'));
    QuickOpsAssign.setQuickOpsTechRoster(() => [{ techId: 'tech-1', fullName: 'Tech One', phone: '+12015550111', active: true }]);
    const before = await stored('CD1-B');
    const r = await withEnv(ON, () => QuickOpsAssign.confirmAndAssignQuickOpsTech(before, { techId: 'tech-1' }));
    assert.equal(r.ok, false);
    assert.equal(r.confirmed, false);
    assert.equal(r.stage, 'confirm');
    assert.equal(r.error, 'capacity_conflict');
    assert.equal(notifyCalls, 0);
    const after = await stored('CD1-B');
    assert.equal(after.assignedTechId, before.assignedTechId);
    assert.deepEqual(after, before);
  });
});

/* -------------------------------------------- update-booking (gate-independent) */

describe('update-booking: a failed confirmation sends nothing (independent of gates)', () => {
  const updateBooking = require('../netlify/functions/update-booking');
  const { createAdminSession } = require('../netlify/lib/admin-security');
  let notifyCalls;
  let origNotify;
  let origTransition;
  let origFetch;
  let fetchCalls;
  const saved = {};
  beforeEach(() => {
    for (const k of ['ADMIN_DASH_PASSWORD', 'ADMIN_SESSION_SECRET', 'RESEND_API_KEY']) saved[k] = process.env[k];
    process.env.ADMIN_DASH_PASSWORD = 'Test-Admin-99';
    process.env.ADMIN_SESSION_SECRET = 's'.repeat(40);
    process.env.RESEND_API_KEY = 'test-key-not-real';
    notifyCalls = 0;
    origNotify = Notifications.notifyConfirmed;
    Notifications.notifyConfirmed = async (b) => { notifyCalls += 1; return b; };
    origTransition = BookingConfirm.confirmBookingTransition;
    origFetch = globalThis.fetch;
    fetchCalls = 0;
    globalThis.fetch = async () => { fetchCalls += 1; return { ok: true, json: async () => ({}) }; };
    updateBooking.setBookingStoreOverride(bookings);
  });
  afterEach(() => {
    Notifications.notifyConfirmed = origNotify;
    BookingConfirm.confirmBookingTransition = origTransition;
    globalThis.fetch = origFetch;
    updateBooking.setBookingStoreOverride(null);
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  });
  const post = async (token, updates) => updateBooking.handler({ httpMethod: 'POST', headers: { 'x-admin-key': token }, body: JSON.stringify({ bookingId: 'CD1-UB', updates }) });

  for (const [label, transition, status] of [
    ['version conflict (gates off)', async () => ({ ok: false, error: 'version_conflict', statusCode: 409 }), 409],
    ['capacity conflict', async () => ({ ok: false, error: 'capacity_conflict', statusCode: 409 }), 409],
    ['verification unavailable', async () => ({ ok: false, error: 'booking_verification_unavailable', statusCode: 503 }), 503],
    ['transition throws', async () => { throw new Error('boom'); }, 503],
  ]) {
    it(`${label} → ${status}, no notice, no email, record unchanged`, async () => {
      seed(pending('CD1-UB', '10:00 AM', { email: 'customer@example.test', adminNotes: 'n' }));
      const before = await stored('CD1-UB');
      BookingConfirm.confirmBookingTransition = transition;
      const session = await createAdminSession('admin');
      const res = await post(session.token, { appointmentStatus: 'confirmed', adminNotes: 'changed' });
      const body = JSON.parse(res.body);
      assert.equal(res.statusCode, status, res.body);
      assert.equal(body.ok, false);
      assert.equal(body.confirmed, false);
      assert.equal(notifyCalls, 0);
      assert.equal(fetchCalls, 0, 'no fallback confirmation email');
      assert.deepEqual(await stored('CD1-UB'), before);
    });
  }

  it('successful confirmation still notifies once (unchanged)', async () => {
    seed(pending('CD1-UB'));
    const session = await createAdminSession('admin');
    const res = await post(session.token, { appointmentStatus: 'confirmed' });
    assert.equal(res.statusCode, 200, res.body);
    assert.equal(notifyCalls, 1);
    assert.equal((await stored('CD1-UB')).appointmentStatus, 'confirmed');
  });
});

/* ---------------------------------------------------- real PostgreSQL */

const Isolation = require('../netlify/lib/test-isolation');
const PG_OK = Isolation.disposableDatabase(process.env.DATABASE_URL).ok && !Isolation.disposableDatabase(process.env.DATABASE_URL).stub;

describe('real PostgreSQL day lock (verified disposable database)', { skip: !PG_OK && 'no verified disposable PostgreSQL configured' }, () => {
  let prisma;
  beforeEach(() => {
    prisma = require('../netlify/lib/prisma').getPrisma();
    CC.setCheckoutLockFactory(() => CE.createPostgresLock({ prisma }));
  });

  it('8 concurrent confirmations of competing requests, capacity 1 → exactly 1', async () => {
    const ids = Array.from({ length: 8 }, (_, i) => `CD1-PGC${i}`);
    seed(...ids.map((id) => pending(id, '8:00 AM')));
    // Hybrid overflow: every pending request already holds the window, so the
    // day lock is the only thing between them and over-confirmation.
    for (const id of ids) await ownKey(id, DATE, '8:00 AM');
    const rs = await withEnv(ON, () => Promise.all(ids.map((id) => BookingConfirm.confirmBookingTransition({ bookingId: id }))));
    assert.equal(rs.filter((r) => r.ok).length, 1, JSON.stringify(rs.map((r) => r.error || 'ok')));
    let confirmedCount = 0;
    for (const id of ids) if ((await stored(id)).appointmentStatus === 'confirmed') confirmedCount += 1;
    assert.equal(confirmedCount, 1, 'exactly one confirmed occupant; the other requests stay pending');
  });

  it('two independent database clients (two function instances) still serialize confirmations', async () => {
    const { PrismaClient } = require('@prisma/client');
    const { PrismaPg } = require('@prisma/adapter-pg');
    const second = new PrismaClient({ adapter: new PrismaPg({ connectionString: process.env.DATABASE_URL }) });
    try {
      const locks = [CE.createPostgresLock({ prisma }), CE.createPostgresLock({ prisma: second })];
      let n = 0;
      CC.setCheckoutLockFactory(() => locks[(n++) % 2]);
      const ids = Array.from({ length: 6 }, (_, i) => `CD1-PGI${i}`);
      seed(...ids.map((id) => pending(id, '10:00 AM', { preferredDate: DATE2 })));
      for (const id of ids) await ownKey(id, DATE2, '10:00 AM');
      const rs = await withEnv(ON, () => Promise.all(ids.map((id) => BookingConfirm.confirmBookingTransition({ bookingId: id }))));
      assert.equal(rs.filter((r) => r.ok).length, 1, JSON.stringify(rs.map((r) => r.error || 'ok')));
    } finally {
      await second.$disconnect();
    }
  });

  it('F1: independent PostgreSQL clients serialize replacement and cleanup of one booking', async () => {
    const { PrismaClient } = require('@prisma/client');
    const { PrismaPg } = require('@prisma/adapter-pg');
    const second = new PrismaClient({ adapter: new PrismaPg({ connectionString: process.env.DATABASE_URL }) });
    try {
      let count = 0;
      SlotIndex.setSlotIndexSyncLockFactory(() => CE.createPostgresLock({ prisma: count++ === 0 ? prisma : second }));
      const old = confirmed('CD1-SYNC-PG', '8:00 AM');
      const next = { ...old, bookingVersion: 2, preferredTime: '2:00 PM' };
      let begin;
      let release;
      const writing = new Promise((resolve) => { begin = resolve; });
      const unblock = new Promise((resolve) => { release = resolve; });
      const write = index.setJSON.bind(index);
      index.setJSON = async (key, ...args) => {
        if (SlotIndex.parseSlotIndexKey(key)?.slotTime === '8:00 AM') {
          begin();
          await unblock;
        }
        return write(key, ...args);
      };
      const first = SlotIndex.syncSlotIndex(old);
      await writing;
      const later = SlotIndex.syncSlotIndex(next, { previous: old });
      release();
      const results = await Promise.all([first, later]);
      assert.equal(results.every((result) => result.ok), true);
      assert.deepEqual(holders(index, DATE, '8:00 AM'), []);
      assert.deepEqual(holders(index, DATE, '2:00 PM'), [old.id]);
    } finally {
      SlotIndex.setSlotIndexSyncLockFactory(null);
      await second.$disconnect();
    }
  });

  it('checkout finalizations vs admin creations of one window → exactly 1', async () => {
    const body = { firstName: 'T', phone: '2015550100', zipCode: '07601', vehicles: [{ cat: 'cars', pkgId: 'maint', tierKey: 'small', addons: [] }], preferredDate: DATE, preferredTime: '12:00 PM' };
    const rs = await Promise.all([
      ...Array.from({ length: 4 }, (_, i) => CC.reserveFinal(pending(`CD1-PGK${i}`, '12:00 PM'), NOW, { config, env: ATOMIC_ONLY })),
      ...Array.from({ length: 4 }, () => createAdminAppointment(bookings, body, { env: ATOMIC_ONLY })),
    ]);
    assert.equal(rs.filter((r) => r.ok).length, 1, JSON.stringify(rs.map((r) => r.error || 'ok')));
    assert.equal(holders(index, DATE, '12:00 PM').length, 1);
  });

  it('checkout vs manual confirmation of a keyless pending booking → never two booked holders', async () => {
    seed(pending('CD1-PGL', '2:00 PM'));
    const [conf, chk] = await Promise.all([
      withEnv(ON, () => BookingConfirm.confirmBookingTransition({ bookingId: 'CD1-PGL' })),
      CC.reserveFinal(pending('CD1-PGCHK', '2:00 PM'), NOW, { config, env: ON }),
    ]);
    assert.equal([conf.ok, chk.ok].filter(Boolean).length, 1, JSON.stringify([conf.error, chk.error]));
    assert.equal(holders(index, DATE, '2:00 PM').length, 1);
  });

  it('two admins confirming the same booking and a competitor concurrently → one confirmed occupant', async () => {
    seed(pending('CD1-PGS', '10:00 AM'), pending('CD1-PGT', '10:00 AM'));
    const rs = await withEnv(ON, () => Promise.all([
      BookingConfirm.confirmBookingTransition({ bookingId: 'CD1-PGS' }),
      BookingConfirm.confirmBookingTransition({ bookingId: 'CD1-PGS' }),
      BookingConfirm.confirmBookingTransition({ bookingId: 'CD1-PGT' }),
    ]));
    const winners = new Set();
    for (const id of ['CD1-PGS', 'CD1-PGT']) if ((await stored(id)).appointmentStatus === 'confirmed') winners.add(id);
    assert.equal(winners.size, 1, JSON.stringify(rs.map((r) => r.error || (r.transitioned ? 't' : 'i'))));
    assert.equal(rs.filter((r) => r.transitioned).length, 1);
  });

  it('pre-commit incident blocks a nested allocation without advisory-lock self-deadlock', async () => {
    seed(pending('CD1-PGN', '8:00 AM', { preferredDate: DATE2 }));
    const started = Date.now();
    let inner;
    const out = await CC.protectConfirmation({
      bookingId: 'CD1-PGN',
      env: ON,
      run: async () => {
        inner = await CC.reserveFinal(pending('CD1-PGNI', '10:00 AM', { preferredDate: DATE2 }), NOW, { config, env: ON });
        return { ok: true };
      },
    });
    assert.equal(out.ok, true);
    assert.equal(inner.ok, false);
    assert.equal(inner.occupancyIncident, true);
    assert.ok(Date.now() - started < 4000, 'well below the 5 s lock wait');
  });

  it('without the lock the same race over-confirms (control: the lock is what protects)', async () => {
    CC.setCheckoutLockFactory(() => ({ withLock: async (keys, work) => work() }));
    const ids = Array.from({ length: 6 }, (_, i) => `CD1-PGX${i}`);
    seed(...ids.map((id) => pending(id, '12:00 PM', { preferredDate: DATE2 })));
    for (const id of ids) await ownKey(id, DATE2, '12:00 PM');
    const slowRead = async (list) => { await new Promise((r) => setTimeout(r, 15)); const m = new Map(); for (const id of list) m.set(id, await stored(id)); return m; };
    const rs = await Promise.all(ids.map((id) => CC.protectConfirmation({
      bookingId: id,
      env: ON,
      deps: { readBookings: slowRead },
      run: async () => { await new Promise((r) => setTimeout(r, 20)); return { ok: true }; },
    })));
    assert.ok(rs.filter((r) => r.ok).length > 1, 'race reproduces without the lock');
  });
});

async function ownKey(id, date, time) {
  await index.setJSON(SlotIndex.slotIndexKey({ slotDate: date, slotTime: time, state: SlotIndex.STATE_BOOKED, expiresAtMs: 0, bookingId: id }), 1);
}

async function withEnv(env, fn) {
  const keys = ['CD1_REQUEST_CAPACITY_MODE', 'CD1_CONFIRMED_CAPACITY_ENFORCEMENT'];
  const prev = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  for (const k of keys) { if (env[k] === undefined) delete process.env[k]; else process.env[k] = env[k]; }
  try {
    return await fn();
  } finally {
    for (const k of keys) { if (prev[k] === undefined) delete process.env[k]; else process.env[k] = prev[k]; }
  }
}
