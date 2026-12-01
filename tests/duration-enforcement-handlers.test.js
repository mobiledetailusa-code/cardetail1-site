'use strict';

/**
 * Duration enforcement through the real handlers: submit-booking (draft and
 * finalization) and booking-availability (selection, nearby, check_slot).
 * The gate is read from process.env, as in production.
 */

require('./helpers/availability-store').useDefaultAvailabilityStore();

const { describe, it, before, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');

const SUBMIT_PATH = require.resolve('../netlify/functions/submit-booking');
const AVAIL_PATH = require.resolve('../netlify/functions/booking-availability');
const CC = require('../netlify/lib/checkout-capacity');
const CE = require('../netlify/lib/capacity-engine');
const DE = require('../netlify/lib/duration-enforcement');
const SlotIndex = require('../netlify/lib/slot-index');
const { setOpsStoreOverride } = require('../netlify/lib/ops-db');

const DATE = '2099-06-16'; // Tuesday: 8:00, 10:00, 12:00, 2:00
const GATE_KEYS = ['CD1_REQUEST_CAPACITY_MODE', 'CD1_CONFIRMED_CAPACITY_ENFORCEMENT', 'CD1_DURATION_ENFORCEMENT', 'DATABASE_URL'];
const ENFORCE = { CD1_REQUEST_CAPACITY_MODE: 'atomic', CD1_CONFIRMED_CAPACITY_ENFORCEMENT: 'true', CD1_DURATION_ENFORCEMENT: 'enforce', DATABASE_URL: 'postgres://ci.invalid/db' };

function approvedDoc({ end = '17:00' } = {}) {
  return {
    version: 1,
    approved: {
      approvalVersion: 7,
      packages: { full: { small: 150 }, wash: { small: 60 } },
      addons: {},
      capacity: {
        simultaneousTeams: 1, teamsByWeekday: {}, workdayStart: '08:00', workdayEnd: end,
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

function bookingStore() {
  const data = new Map();
  return {
    data,
    async get(key) { return data.has(key) ? JSON.parse(JSON.stringify(data.get(key))) : null; },
    async getWithMetadata(key) { return data.has(key) ? { data: JSON.parse(JSON.stringify(data.get(key))), etag: 'e' } : null; },
    async setJSON(key, value) { data.set(key, JSON.parse(JSON.stringify(value))); return { modified: true }; },
    async list() { return { blobs: [...data.keys()].map((key) => ({ key })) }; },
    finalized() { return [...data.values()].filter((b) => b && b.isDraft === false); },
  };
}

function indexStore() {
  const data = new Map();
  return {
    data,
    list({ prefix = '', paginate } = {}) {
      const blobs = [...data.keys()].filter((k) => k.startsWith(prefix)).sort().map((key) => ({ key }));
      if (paginate) return (async function* pages() { yield { blobs }; })();
      return Promise.resolve({ blobs });
    },
    async get(key, opts = {}) { if (!data.has(key)) return null; const v = data.get(key); return opts.type === 'json' ? JSON.parse(v) : v; },
    async setJSON(key, value, opts = {}) { if (opts.onlyIfNew && data.has(key)) return { modified: false }; data.set(key, JSON.stringify(value)); return { modified: true }; },
    async set(key, value, opts = {}) { if (opts.onlyIfNew && data.has(key)) return { modified: false }; data.set(key, typeof value === 'string' ? value : JSON.stringify(value)); return { modified: true }; },
    async delete(key) { data.delete(key); },
  };
}

const cellsOf = (index, id) => [...index.data.keys()].map(SlotIndex.parseSlotIndexKey).filter((e) => e && e.bookingId === id).map((e) => `${e.slotTime}:${e.state}`).sort();

function payload(phone, email, overrides = {}) {
  return {
    firstName: 'Duration', lastName: 'Customer', phone, email,
    address: '1 Main St, Newark, NJ', zipCode: '07102',
    preferredDate: DATE, preferredTime: '8:00 AM', preferredArrivalWindow: '', scheduleFlexibility: 'exact',
    vehicle: '2024 Honda Civic', vehicleCategory: 'cars', vehicleTier: 'Small Car', package: 'Premium Detail', packageId: 'full',
    vehicles: [{ vehicleId: 'vehicle-1', cat: 'cars', pkgId: 'full', pkgName: 'Premium Detail', tierKey: 'small', tierLabel: 'Small Car', vehicleLabel: '2024 Honda Civic', addons: [], addonTotal: 0, basePrice: 250, subtotal: 250 }],
    totalPrice: 250, travelFeeAmount: 0, zoneSurcharge: 0, paymentMethod: '', paymentMethodPreference: 'card_onsite',
    cardOnFileRequired: false, acceptedCardOnFilePolicy: false, acceptedBookingPolicy: true, policyVersion: '2026-08-booking-request',
    ...overrides,
  };
}

describe('submit-booking under duration enforcement', () => {
  let submit;
  let bookings;
  let index;
  let doc;
  const saved = {};
  const KEYS = ['DRAFT_TOKEN_SECRET', 'ADMIN_EMAIL', 'RESEND_API_KEY', 'TWILIO_SEND_ENABLED', 'CONTEXT', 'NETLIFY_DEV', 'STRIPE_SECRET_KEY', 'SLOT_INDEX_READS', ...GATE_KEYS];
  const originalFetch = globalThis.fetch;

  async function post(body) {
    const response = await submit.handler({ httpMethod: 'POST', headers: { 'x-nf-client-connection-ip': '203.0.113.91' }, body: JSON.stringify(body) });
    return { status: response.statusCode, body: JSON.parse(response.body) };
  }
  const draft = (phone, email, o = {}) => post(payload(phone, email, { isDraft: true, ...o }));
  const finalize = (d, phone, email, o = {}) => post(payload(phone, email, { draftBookingId: d.id, draftSaveToken: d.draftSaveToken, ...o }));

  before(() => {
    for (const k of KEYS) saved[k] = process.env[k];
    process.env.DRAFT_TOKEN_SECRET = 'b'.repeat(40);
    process.env.ADMIN_EMAIL = '';
    process.env.RESEND_API_KEY = '';
    process.env.TWILIO_SEND_ENABLED = 'false';
    process.env.CONTEXT = 'deploy-preview';
    delete process.env.NETLIFY_DEV;
    delete process.env.STRIPE_SECRET_KEY;
    delete process.env.SLOT_INDEX_READS;
    delete require.cache[SUBMIT_PATH];
    submit = require('../netlify/functions/submit-booking');
    globalThis.fetch = async () => { throw new Error('unexpected_external_call'); };
  });
  after(() => {
    globalThis.fetch = originalFetch;
    submit.__test.setBlobsStoreOverride(null);
    for (const k of KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
  });
  beforeEach(() => {
    setGates(ENFORCE);
    bookings = bookingStore();
    index = indexStore();
    doc = approvedDoc();
    submit.__test.setBlobsStoreOverride(async () => bookings);
    setOpsStoreOverride({ get: (k) => bookings.get(k), setJSON: (k, v) => bookings.setJSON(k, v), list: () => bookings.list() });
    SlotIndex.setSlotIndexStoreOverride(index);
    CC.setCheckoutStrongStoreFactory(async () => index);
    const lock = CE.createMemoryLock();
    CC.setCheckoutLockFactory(() => lock);
    DE.setDurationDocumentLoader(async () => (doc ? { ok: true, doc } : { ok: false }));
  });
  afterEach(() => {
    SlotIndex.setSlotIndexStoreOverride(null);
    setOpsStoreOverride(null);
    CC.setCheckoutStrongStoreFactory(null);
    CC.setCheckoutLockFactory(null);
    DE.setDurationDocumentLoader(null);
    setGates({});
  });

  it('draft holds and finalization books the full approved interval; the record keeps the snapshot', async () => {
    const d = await draft('2015550401', 'd1@example.com');
    assert.equal(d.status, 200, JSON.stringify(d.body));
    assert.deepEqual(cellsOf(index, d.body.id), ['10:00 AM:draft', '8:00 AM:draft']);
    assert.equal(bookings.data.get(d.body.id).durationSnapshot.occupiedMinutes, 195);
    const f = await finalize(d.body, '2015550401', 'd1@example.com');
    assert.equal(f.status, 200, JSON.stringify(f.body));
    assert.deepEqual(cellsOf(index, d.body.id), ['10:00 AM:booked', '8:00 AM:booked']);
    const rec = bookings.finalized()[0];
    assert.equal(rec.durationSnapshot.source, 'owner_approved');
    assert.equal(rec.durationSnapshot.approvalVersion, 7);
    assert.deepEqual(rec.appointmentSchedule.days, [{ date: DATE, slots: ['8:00 AM', '10:00 AM'] }]);
  });

  it('another customer cannot start inside the interval; the next free start books', async () => {
    const a = await draft('2015550402', 'd2@example.com');
    assert.equal(a.status, 200);
    const overlap = await draft('2015550403', 'd3@example.com', { preferredTime: '10:00 AM' });
    assert.equal(overlap.status, 409);
    assert.equal(overlap.body.error, 'booking_slot_unavailable');
    const ok = await draft('2015550404', 'd4@example.com', { preferredTime: '12:00 PM' });
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
  });

  it('concurrent drafts at overlapping starts → exactly one hold', async () => {
    const rs = await Promise.all([
      draft('2015550405', 'd5@example.com'),
      draft('2015550406', 'd6@example.com', { preferredTime: '10:00 AM' }),
    ]);
    assert.deepEqual(rs.map((r) => r.status).sort(), [200, 409]);
    const holders = new Set([...index.data.keys()].map((k) => k.split('/').pop()));
    assert.equal(holders.size, 1);
  });

  it('a start whose service would end after the approved workday is refused with a clear message', async () => {
    doc = approvedDoc({ end: '16:00' });
    DE.resetDurationContextCache();
    const r = await draft('2015550407', 'd7@example.com', { preferredTime: '2:00 PM' });
    assert.equal(r.status, 409);
    assert.equal(r.body.error, 'outside_working_hours');
    assert.match(r.body.userMessage, /working day/);
    assert.equal(index.data.size, 0);
  });

  it('a configuration read failure is 503 and nothing is held or stored', async () => {
    doc = null;
    DE.resetDurationContextCache();
    const r = await draft('2015550408', 'd8@example.com');
    assert.equal(r.status, 503);
    assert.equal(r.body.error, 'booking_verification_unavailable');
    assert.equal(index.data.size, 0);
    assert.equal(bookings.data.size, 0);
  });

  it('a client-supplied duration snapshot is never kept (off, shadow and enforce)', async () => {
    const forged = { schemaVersion: 1, enforced: true, source: 'owner_approved', serviceMinutes: 1, prepCleanupMinutes: 0, travelBufferMinutes: 0, occupiedMinutes: 1, cells: [] };
    for (const vars of [{}, { CD1_DURATION_ENFORCEMENT: 'shadow' }, ENFORCE]) {
      setGates(vars);
      DE.resetDurationContextCache();
      const d = await draft(`201555041${Object.keys(vars).length}`, `forge${Object.keys(vars).length}@example.com`, { durationSnapshot: forged, preferredTime: '2:00 PM' });
      assert.equal(d.status, 200, JSON.stringify(d.body));
      const snap = bookings.data.get(d.body.id).durationSnapshot;
      assert.notDeepEqual(snap, forged);
      if (vars.CD1_DURATION_ENFORCEMENT !== 'enforce') assert.equal(snap, undefined);
      await bookings.setJSON(d.body.id, { ...bookings.data.get(d.body.id), isDraft: true, appointmentStatus: 'cancelled' });
      index.data.clear();
    }
  });

  it('shadow: same keys and record as off, plus a PII-free comparison log', async () => {
    setGates({ ...ENFORCE, CD1_DURATION_ENFORCEMENT: 'shadow' });
    const logs = [];
    const orig = console.log;
    console.log = (...a) => { logs.push(a); };
    let d;
    try { d = await draft('2015550420', 'shadow@example.com'); } finally { console.log = orig; }
    assert.equal(d.status, 200);
    assert.deepEqual(cellsOf(index, d.body.id), ['8:00 AM:draft']);
    assert.equal(bookings.data.get(d.body.id).durationSnapshot, undefined);
    const line = logs.find((a) => a[0] === '[duration-enforcement] shadow');
    assert.ok(line);
    assert.equal(line[1].label, 'checkout_draft');
    assert.equal(line[1].extraCells, 1);
    assert.doesNotMatch(JSON.stringify(line[1]), /2015550420|shadow@example/);
  });

  it('off: the duration configuration is never read', async () => {
    setGates({});
    let reads = 0;
    DE.setDurationDocumentLoader(async () => { reads += 1; return { ok: true, doc }; });
    const d = await draft('2015550421', 'off@example.com');
    assert.equal(d.status, 200);
    assert.equal(reads, 0);
    assert.deepEqual(cellsOf(index, d.body.id), ['8:00 AM:draft']);
  });
});

describe('booking-availability under duration enforcement', () => {
  let availability;
  let index;
  const get = async (q) => {
    const res = await availability.handler({ httpMethod: 'GET', headers: {}, queryStringParameters: q });
    return { status: res.statusCode, body: JSON.parse(res.body) };
  };
  const services = JSON.stringify([{ cat: 'cars', pkgId: 'full', tierKey: 'small', addons: [] }]);
  const bookedAt = (time, id) => index.setJSON(SlotIndex.slotIndexKey({ slotDate: DATE, slotTime: time, state: 'booked', expiresAtMs: 0, bookingId: id }), 1);

  before(() => {
    delete require.cache[AVAIL_PATH];
    availability = require('../netlify/functions/booking-availability');
  });
  beforeEach(async () => {
    setGates(ENFORCE);
    index = indexStore();
    SlotIndex.setSlotIndexStoreOverride(index);
    DE.setDurationDocumentLoader(async () => ({ ok: true, doc: approvedDoc() }));
    await bookedAt('10:00 AM', 'CD1-EXISTING');
  });
  afterEach(() => {
    SlotIndex.setSlotIndexStoreOverride(null);
    DE.setDurationDocumentLoader(null);
    setGates({});
  });

  it('selection: a window whose starts cannot hold the cart is not offered; one that can is', async () => {
    const blocked = await get({ action: 'selection', preferredDate: DATE, preferredArrivalWindow: '08:00-11:00', services });
    assert.equal(blocked.status, 200);
    assert.equal(blocked.body.available, false, '8:00 would run into the 10:00 job');
    const open = await get({ action: 'selection', preferredDate: DATE, preferredArrivalWindow: '12:00-15:00', services });
    assert.equal(open.body.available, true);
    assert.equal(open.body.preferredTime, '12:00 PM');
  });

  it('selection with gates off keeps the existing answer (8:00 is offered)', async () => {
    setGates({});
    const r = await get({ action: 'selection', preferredDate: DATE, preferredArrivalWindow: '08:00-11:00', services });
    assert.equal(r.body.available, true);
    assert.equal(r.body.preferredTime, '8:00 AM');
  });

  it('check_slot uses the whole interval', async () => {
    assert.equal((await get({ action: 'check_slot', preferredDate: DATE, preferredTime: '8:00 AM', services })).body.available, false);
    assert.equal((await get({ action: 'check_slot', preferredDate: DATE, preferredTime: '12:00 PM', services })).body.available, true);
  });

  it('nearby openings only list starts whose interval is free', async () => {
    const r = await get({ action: 'nearby', fromDate: DATE, limit: '8', horizonDays: '7', services });
    assert.equal(r.status, 200);
    const sameDay = r.body.openings.filter((o) => o.preferredDate === DATE).map((o) => o.preferredTime);
    assert.ok(!sameDay.includes('8:00 AM'));
    assert.ok(!sameDay.includes('10:00 AM'));
  });

  it('no cart: planned until the end of the day (never a false opening)', async () => {
    await bookedAt('2:00 PM', 'CD1-LATE');
    const r = await get({ action: 'selection', preferredDate: DATE, preferredArrivalWindow: '12:00-15:00' });
    assert.equal(r.body.available, false);
  });

  it('configuration read failure: 503, never a guess', async () => {
    DE.setDurationDocumentLoader(async () => ({ ok: false }));
    const r = await get({ action: 'selection', preferredDate: DATE, preferredArrivalWindow: '12:00-15:00', services });
    assert.equal(r.status, 503);
  });
});
