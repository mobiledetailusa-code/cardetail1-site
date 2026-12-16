'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');

function withStubbedBlobs(getStore, fn) {
  const gb = require.resolve('../netlify/lib/guarded-blobs');
  const ti = require.resolve('../netlify/lib/test-isolation');
  const saved = { gb: require.cache[gb], ti: require.cache[ti] };
  require.cache[gb] = { id: gb, filename: gb, loaded: true, exports: { getStore } };
  require.cache[ti] = { id: ti, filename: ti, loaded: true, exports: { assertBlobsAccessAllowed() {} } };
  const env = { ...process.env };
  return Promise.resolve(fn()).finally(() => {
    process.env = env;
    for (const [k, p] of [['gb', gb], ['ti', ti]]) { if (saved[k]) require.cache[p] = saved[k]; else delete require.cache[p]; }
  });
}

const missing = () => Object.assign(new Error('no blobs context'), { name: 'MissingBlobsEnvironmentError' });

test('scheduled function without Blobs context falls back to site credentials (strong)', () => withStubbedBlobs((opts) => {
  if (!opts.token) throw missing();
  return { opts };
}, async () => {
  Object.assign(process.env, { NETLIFY: 'true', NETLIFY_SITE_ID: 'site-x', NETLIFY_AUTH_TOKEN: 'tok-x' });
  const s = await require('../netlify/lib/capacity-engine').strongIndexStore();
  assert.equal(s.opts.consistency, 'strong');
  assert.equal(s.opts.siteID, 'site-x');
}));

test('runtime context is preferred when present; other errors still throw', () => withStubbedBlobs((opts) => ({ opts }), async () => {
  Object.assign(process.env, { NETLIFY: 'true', NETLIFY_SITE_ID: 'site-x', NETLIFY_AUTH_TOKEN: 'tok-x' });
  const s = await require('../netlify/lib/capacity-engine').strongIndexStore();
  assert.equal(s.opts.token, undefined);
}).then(() => withStubbedBlobs(() => { throw new Error('boom'); }, async () => {
  Object.assign(process.env, { NETLIFY: 'true', NETLIFY_SITE_ID: 'site-x', NETLIFY_AUTH_TOKEN: 'tok-x' });
  await assert.rejects(require('../netlify/lib/capacity-engine').strongIndexStore(), /boom/);
})));

// End-to-end through the request-expiry-sweep entry point: no strong-store factory,
// so reconcileConfirmationOccupancy opens the index through strongIndexStore().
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

async function scheduledReconcile({ token, incidentFor, booking }) {
  const index = indexStore();
  const opened = [];
  const getStore = (opts) => {
    opened.push({ consistency: opts.consistency, credentials: !!opts.token });
    if (!opts.token) throw missing();
    return index;
  };
  let result;
  let remaining;
  await withStubbedBlobs(getStore, async () => {
    Object.assign(process.env, { NETLIFY: 'true', NETLIFY_SITE_ID: 'site-x' });
    if (token) process.env.NETLIFY_AUTH_TOKEN = token; else delete process.env.NETLIFY_AUTH_TOKEN;
    const SlotIndex = require('../netlify/lib/slot-index');
    const CC = require('../netlify/lib/checkout-capacity');
    const CE = require('../netlify/lib/capacity-engine');
    const BookingRepo = require('../netlify/lib/booking-repository');
    const { createCasMemoryStore } = require('./helpers/cas-memory-store');
    const bookings = createCasMemoryStore({});
    bookings._data.set(booking.id, { value: JSON.stringify(booking), etag: 'seed' });
    BookingRepo.setBookingStoreOverride(bookings);
    const lock = CE.createMemoryLock();
    CC.setCheckoutLockFactory(() => lock);
    CC.setCheckoutStrongStoreFactory(null);
    try {
      await SlotIndex.withSlotIndexStore(index, () => SlotIndex.recordOccupancyIncident(incidentFor, { reason: 'test' }));
      result = await CC.reconcileConfirmationOccupancy();
      remaining = await SlotIndex.withSlotIndexStore(index, () => SlotIndex.listOccupancyIncidents());
    } finally {
      BookingRepo.setBookingStoreOverride(null);
      CC.setCheckoutLockFactory(null);
    }
  });
  return { result, remaining, opened };
}

const DATE = '2099-06-16';
const base = { id: 'CD1-SCHED-1', preferredDate: DATE, preferredTime: '10:00 AM', isDraft: false, kind: 'booking', bookingVersion: 1 };
const confirmedB = { ...base, appointmentStatus: 'confirmed', jobStatus: 'confirmed', status: 'Confirmed' };
const cancelledB = { ...base, appointmentStatus: 'cancelled', jobStatus: 'cancelled', status: 'Cancelled' };

test('scheduled reconciliation recovers: an incident for a no-longer-confirmed booking is closed (strong reads)', async () => {
  const { result, remaining, opened } = await scheduledReconcile({ token: 'tok-x', incidentFor: confirmedB, booking: cancelledB });
  assert.equal(result.ok, true);
  assert.equal(result.open, 1);
  assert.equal(result.closed, 1);
  assert.deepEqual(remaining, []);
  assert.ok(opened.length >= 2);
  assert.ok(opened.every((o) => o.consistency === 'strong'));
  assert.deepEqual(opened.slice(-1)[0], { consistency: 'strong', credentials: true });
});

test('scheduled reconciliation without credentials fails closed and is reported as unreadable', async () => {
  const { result, remaining, opened } = await scheduledReconcile({ token: '', incidentFor: confirmedB, booking: cancelledB });
  assert.deepEqual(result, { ok: false, error: 'incidents_unreadable' });
  assert.equal(remaining.length, 1, 'the incident stays open and keeps the day blocked');
  assert.ok(opened.every((o) => o.credentials === false));
});
