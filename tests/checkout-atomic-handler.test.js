'use strict';

/**
 * submit-booking with CD1_REQUEST_CAPACITY_MODE=atomic (real handler).
 * Default-mode behavior is covered by the existing checkout suites, which
 * run with the gate unset.
 */

require('./helpers/availability-store').useDefaultAvailabilityStore();

const { describe, it, before, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');

const SUBMIT_PATH = require.resolve('../netlify/functions/submit-booking');
const CC = require('../netlify/lib/checkout-capacity');
const CE = require('../netlify/lib/capacity-engine');
const SlotIndex = require('../netlify/lib/slot-index');
const { setOpsStoreOverride } = require('../netlify/lib/ops-db');

const DATE = '2099-06-16';
const TIME = '10:00 AM';

const { withBookingBlobCas } = require('./support/booking-blob-cas.cjs');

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

function payload(phone, email, overrides = {}) {
  return {
    firstName: 'Atomic',
    lastName: 'Customer',
    phone,
    email,
    address: '1 Main St, Newark, NJ',
    zipCode: '07102',
    preferredDate: DATE,
    preferredTime: TIME,
    preferredArrivalWindow: '',
    scheduleFlexibility: 'exact',
    vehicle: '2024 Honda Civic',
    vehicleCategory: 'cars',
    vehicleTier: 'Small Car',
    package: 'Premium Detail',
    packageId: 'full',
    vehicles: [{ vehicleId: 'vehicle-1', cat: 'cars', pkgId: 'full', pkgName: 'Premium Detail', tierKey: 'small', tierLabel: 'Small Car', vehicleLabel: '2024 Honda Civic', addons: [], addonTotal: 0, basePrice: 250, subtotal: 250 }],
    totalPrice: 250,
    travelFeeAmount: 0,
    zoneSurcharge: 0,
    paymentMethod: '',
    paymentMethodPreference: 'card_onsite',
    cardOnFileRequired: false,
    acceptedCardOnFilePolicy: false,
    acceptedBookingPolicy: true,
    policyVersion: '2026-08-booking-request',
    ...overrides,
  };
}

describe('submit-booking with the atomic request-capacity gate', () => {
  let submit;
  let bookings;
  let index;
  let lockCalls;
  const env = {};
  const KEYS = ['DRAFT_TOKEN_SECRET', 'ADMIN_EMAIL', 'RESEND_API_KEY', 'TWILIO_SEND_ENABLED', 'CONTEXT', 'NETLIFY_DEV', 'STRIPE_SECRET_KEY', 'SLOT_INDEX_READS', 'CD1_REQUEST_CAPACITY_MODE', 'DATABASE_URL'];
  const originalFetch = globalThis.fetch;

  async function post(body) {
    const response = await submit.handler({ httpMethod: 'POST', headers: { 'x-nf-client-connection-ip': '203.0.113.90' }, body: JSON.stringify(body) });
    return { status: response.statusCode, body: JSON.parse(response.body) };
  }
  const draft = (phone, email) => post(payload(phone, email, { isDraft: true }));
  const finalize = (d, phone, email) => post(payload(phone, email, { draftBookingId: d.id, draftSaveToken: d.draftSaveToken }));

  before(() => {
    for (const k of KEYS) env[k] = process.env[k];
    process.env.DRAFT_TOKEN_SECRET = 'a'.repeat(40);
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
    for (const k of KEYS) { if (env[k] === undefined) delete process.env[k]; else process.env[k] = env[k]; }
  });
  beforeEach(() => {
    process.env.CD1_REQUEST_CAPACITY_MODE = 'atomic';
    process.env.DATABASE_URL = 'postgres://ci.invalid/db';
    bookings = bookingStore();
    index = indexStore();
    lockCalls = 0;
    submit.__test.setBlobsStoreOverride(async () => withBookingBlobCas(bookings));
    setOpsStoreOverride({ get: (k) => bookings.get(k), setJSON: (k, v) => bookings.setJSON(k, v), list: () => bookings.list() });
    SlotIndex.setSlotIndexStoreOverride(index);
    CC.setCheckoutStrongStoreFactory(async () => index);
    const lock = CE.createMemoryLock();
    CC.setCheckoutLockFactory(() => ({ withLock: (keys, work) => { lockCalls += 1; return lock.withLock(keys, work); } }));
  });
  afterEach(() => {
    SlotIndex.setSlotIndexStoreOverride(null);
    setOpsStoreOverride(null);
    CC.setCheckoutStrongStoreFactory(null);
    CC.setCheckoutLockFactory(null);
    delete process.env.CD1_REQUEST_CAPACITY_MODE;
    delete process.env.DATABASE_URL;
  });

  it('a normal draft and finalization succeed under the lock', async () => {
    const d = await draft('2015550301', 'a1@example.com');
    assert.equal(d.status, 200, JSON.stringify(d.body));
    const f = await finalize(d.body, '2015550301', 'a1@example.com');
    assert.equal(f.status, 200, JSON.stringify(f.body));
    assert.equal(f.body.bookingCreated, true);
    assert.equal(bookings.finalized().length, 1);
    assert.ok([...index.data.keys()].some((k) => k.includes('/booked/')));
    assert.ok(lockCalls >= 2, 'draft hold and finalization both ran inside the lock');
  });

  it('a second customer cannot take the same window', async () => {
    const d1 = await draft('2015550302', 'a2@example.com');
    assert.equal(d1.status, 200);
    const d2 = await draft('2015550303', 'a3@example.com');
    assert.equal(d2.status, 409);
    assert.equal(d2.body.error, 'booking_slot_unavailable');
  });

  it('concurrent drafts from two customers: exactly one hold', async () => {
    const [a, b] = await Promise.all([draft('2015550304', 'a4@example.com'), draft('2015550305', 'a5@example.com')]);
    assert.deepEqual([a.status, b.status].sort(), [200, 409]);
    const holders = new Set([...index.data.keys()].map((k) => k.split('/').pop()));
    assert.equal(holders.size, 1, 'no orphan hold');
  });

  it('closes the stale-read gap: a stale pre-check passes, the locked strong re-check refuses', async () => {
    const d1 = await draft('2015550306', 'a6@example.com');
    assert.equal(d1.status, 200);
    // The default (eventual) store now returns an outdated, empty listing.
    SlotIndex.setSlotIndexStoreOverride({ ...index, list: ({ paginate } = {}) => (paginate ? (async function* p() { yield { blobs: [] }; })() : Promise.resolve({ blobs: [] })) });
    const d2 = await draft('2015550307', 'a7@example.com');
    assert.equal(d2.status, 409, 'the stale view would have accepted it');
  });

  it('fails closed when the lock is unavailable: nothing is held or stored', async () => {
    CC.setCheckoutLockFactory(() => ({ withLock: async () => { const e = new Error('no database'); e.code = 'capacity_lock_unavailable'; throw e; } }));
    const d = await draft('2015550308', 'a8@example.com');
    assert.equal(d.status, 503);
    assert.equal(d.body.error, 'booking_verification_unavailable');
    assert.equal(index.data.size, 0);
    assert.equal(bookings.data.size, 0, 'no draft record without its hold');
  });

  it('with the gate unset the lock is never used (current behavior)', async () => {
    delete process.env.CD1_REQUEST_CAPACITY_MODE;
    const d = await draft('2015550309', 'a9@example.com');
    assert.equal(d.status, 200);
    const f = await finalize(d.body, '2015550309', 'a9@example.com');
    assert.equal(f.status, 200);
    assert.equal(lockCalls, 0);
  });
});
