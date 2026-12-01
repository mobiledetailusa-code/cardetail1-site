'use strict';

/**
 * Rescheduling under duration enforcement, through the real admin
 * `reschedule` action: the new span is the booking's approved interval
 * (snapshot reused), revalidated under the lock of both dates before the old
 * one is released; a conflict keeps the old reservation; a gate rollback keeps
 * the snapshot duration.
 */

require('./helpers/availability-store').useDefaultAvailabilityStore();

const { describe, it, beforeEach, afterEach, after } = require('node:test');
const assert = require('node:assert/strict');

const { handleAdminAction } = require('../netlify/functions/admin-ops-jobs');
const { setBookingStoreOverride, getBookingRecord } = require('../netlify/lib/booking-repository');
const SlotIndex = require('../netlify/lib/slot-index');
const CC = require('../netlify/lib/checkout-capacity');
const CE = require('../netlify/lib/capacity-engine');
const DE = require('../netlify/lib/duration-enforcement');
const { createCasMemoryStore } = require('./helpers/cas-memory-store');
const { installFrozenBookingClock, restoreFrozenBookingClock } = require('./helpers/frozen-booking-clock');

const dates = installFrozenBookingClock();
const [OLD, TARGET] = dates.spanStarts(2);
after(() => restoreFrozenBookingClock());

const GATE_KEYS = ['CD1_REQUEST_CAPACITY_MODE', 'CD1_CONFIRMED_CAPACITY_ENFORCEMENT', 'CD1_DURATION_ENFORCEMENT', 'DATABASE_URL'];
const ENFORCE = { CD1_REQUEST_CAPACITY_MODE: 'atomic', CD1_CONFIRMED_CAPACITY_ENFORCEMENT: 'true', CD1_DURATION_ENFORCEMENT: 'enforce', DATABASE_URL: 'postgres://ci.invalid/db' };
const AVAIL = { version: 1, businessTimezone: 'America/New_York', weekendMode: 'legacy', supervisedEffectiveDate: null, dateOverrides: {} };

function approvedDoc(fullSmall = 150) {
  return {
    version: 1,
    approved: {
      approvalVersion: 2,
      packages: { full: { small: fullSmall } },
      addons: {},
      capacity: {
        simultaneousTeams: 1, teamsByWeekday: {}, workdayStart: '08:00', workdayEnd: '17:00',
        prepCleanupMinutes: 15, travelBufferMinutes: 30, multiVehicle: 'sequential', parallelAddons: 'never',
        maxDailyJobs: null, maxDailyServiceMinutes: null,
      },
    },
  };
}

function setGates(vars) {
  for (const k of GATE_KEYS) delete process.env[k];
  Object.assign(process.env, vars);
}

function memoryIndex() {
  const data = new Map();
  return {
    data,
    list({ prefix = '', paginate } = {}) {
      const blobs = [...data.keys()].filter((k) => k.startsWith(prefix)).sort().map((key) => ({ key }));
      if (paginate) return (async function* pages() { yield { blobs }; })();
      return Promise.resolve({ blobs });
    },
    async get(key, opts = {}) { if (!data.has(key)) return null; const v = data.get(key); return opts.type === 'json' ? JSON.parse(v) : v; },
    async setJSON(key, value, opts = {}) { if (opts.onlyIfNew && data.has(key)) return { modified: false }; data.set(key, JSON.stringify(value == null ? 1 : value)); return { modified: true }; },
    async set(key, value, opts = {}) { if (opts.onlyIfNew && data.has(key)) return { modified: false }; data.set(key, typeof value === 'string' ? value : JSON.stringify(value)); return { modified: true }; },
    async delete(key) { data.delete(key); },
  };
}

const booked = (date, time, id) => SlotIndex.slotIndexKey({ slotDate: date, slotTime: time, state: 'booked', expiresAtMs: 0, bookingId: id });
const cells = (index, id) => [...index.data.keys()].map(SlotIndex.parseSlotIndexKey)
  .filter((e) => e && e.bookingId === id && e.state === 'booked')
  .map((e) => `${e.slotDate} ${e.slotTime}`).sort();

function enforcedRecord(id = 'CD1-DUR-RS') {
  const base = {
    id, firstName: 'Alex', lastName: 'Rivera', email: 'alex@example.test', phone: '2015550100',
    preferredDate: OLD, preferredTime: '8:00 AM', confirmedDate: OLD, confirmedTime: '8:00 AM',
    status: 'Confirmed', appointmentStatus: 'confirmed', jobStatus: 'confirmed', bookingVersion: 1, quoteVersion: 1,
    address: '12 Harbor View', vehicles: [{ cat: 'cars', pkgId: 'full', tierKey: 'small', addons: [] }],
    ledger: { currency: 'usd', approvedCents: 25000, settledCents: 0, creditedCents: 0, pendingCents: 0, entries: [] },
  };
  const ctx = { ok: true, doc: approvedDoc(), ...DE.assessConfiguration(approvedDoc()) };
  const plan = DE.planEnforcedOccupancy({ booking: base, date: OLD, startTime: '8:00 AM', config: AVAIL, ctx, reason: 'checkout' });
  return { ...base, ...DE.planFields(plan) };
}

describe('reschedule under duration enforcement (real admin action)', () => {
  let index;
  let doc;
  const reschedule = (id, date, window) => handleAdminAction({ action: 'reschedule', bookingId: id, confirmedDate: date, confirmedTimeWindow: window });
  const install = async (record) => {
    setBookingStoreOverride(createCasMemoryStore({ [record.id]: record }));
    for (const day of record.appointmentSchedule ? record.appointmentSchedule.days : [{ date: record.preferredDate, slots: [record.preferredTime] }]) {
      for (const t of day.slots) await index.setJSON(booked(day.date, t, record.id), 1);
    }
  };

  beforeEach(() => {
    process.env.SLOT_INDEX_READS = '1';
    setGates(ENFORCE);
    index = memoryIndex();
    doc = approvedDoc();
    SlotIndex.setSlotIndexStoreOverride(index);
    CC.setCheckoutStrongStoreFactory(async () => index);
    const lock = CE.createMemoryLock();
    CC.setCheckoutLockFactory(() => lock);
    DE.setDurationDocumentLoader(async () => ({ ok: true, doc }));
  });
  afterEach(() => {
    setBookingStoreOverride(null);
    SlotIndex.setSlotIndexStoreOverride(null);
    CC.setCheckoutStrongStoreFactory(null);
    CC.setCheckoutLockFactory(null);
    DE.setDurationDocumentLoader(null);
    setGates({});
  });

  it('moves the whole approved interval and releases the old one', async () => {
    const record = enforcedRecord();
    await install(record);
    assert.deepEqual(cells(index, record.id), [`${OLD} 10:00 AM`, `${OLD} 8:00 AM`]);
    const res = await reschedule(record.id, TARGET, '10:00–11:00 AM');
    assert.equal(res.statusCode, 200, res.body);
    assert.deepEqual(cells(index, record.id), [`${TARGET} 10:00 AM`, `${TARGET} 12:00 PM`]);
    const stored = (await getBookingRecord(record.id)).raw;
    assert.equal(stored.durationSnapshot.interval.date, TARGET);
    assert.equal(stored.durationSnapshot.interval.startTime, '10:00 AM');
    assert.equal(stored.durationSnapshot.history.at(-1).date, OLD);
    assert.deepEqual(stored.appointmentSchedule.days, [{ date: TARGET, slots: ['10:00 AM', '12:00 PM'] }]);
  });

  it('a target whose interval overlaps another booking is refused and the old reservation stays', async () => {
    const record = enforcedRecord();
    await install(record);
    await index.setJSON(booked(TARGET, '12:00 PM', 'CD1-OTHER'), 1);
    const res = await reschedule(record.id, TARGET, '10:00–11:00 AM');
    assert.equal(res.statusCode, 409, res.body);
    assert.deepEqual(cells(index, record.id), [`${OLD} 10:00 AM`, `${OLD} 8:00 AM`]);
    assert.equal((await getBookingRecord(record.id)).raw.preferredDate, OLD);
  });

  it('a shorter approval after booking never shrinks the moved reservation', async () => {
    const record = enforcedRecord();
    await install(record);
    doc = approvedDoc(30);
    DE.resetDurationContextCache();
    const res = await reschedule(record.id, TARGET, '8:00–9:00 AM');
    assert.equal(res.statusCode, 200, res.body);
    assert.deepEqual(cells(index, record.id), [`${TARGET} 10:00 AM`, `${TARGET} 8:00 AM`]);
    assert.equal((await getBookingRecord(record.id)).raw.durationSnapshot.occupiedMinutes, 195);
  });

  it('a legacy booking without a snapshot gets its approved interval (never less than its legacy span)', async () => {
    const legacy = { ...enforcedRecord('CD1-DUR-LEG'), appointmentDurationMinutes: 90 };
    delete legacy.durationSnapshot;
    delete legacy.appointmentSchedule;
    await install(legacy);
    const res = await reschedule(legacy.id, TARGET, '12:00–1:00 PM');
    assert.equal(res.statusCode, 200, res.body);
    assert.deepEqual(cells(index, legacy.id), [`${TARGET} 12:00 PM`, `${TARGET} 2:00 PM`]);
  });

  it('after a gate rollback, a move keeps the snapshot duration without reading the configuration', async () => {
    const record = enforcedRecord();
    await install(record);
    setGates({});
    let reads = 0;
    DE.setDurationDocumentLoader(async () => { reads += 1; return { ok: true, doc }; });
    const res = await reschedule(record.id, TARGET, '10:00–11:00 AM');
    assert.equal(res.statusCode, 200, res.body);
    assert.equal(reads, 0);
    assert.deepEqual(cells(index, record.id), [`${TARGET} 10:00 AM`, `${TARGET} 12:00 PM`]);
  });
});
