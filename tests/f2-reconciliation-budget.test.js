'use strict';

// F2 reconciliation: adaptive budget stop, ETag change detection, no-progress classification.
// In-memory Blob stores with latency; fake Prisma; no network.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { setBookingStoreOverride } = require('../netlify/lib/booking-repository');
const mirror = require('../netlify/lib/booking-prisma-mirror');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function setEnv(t, key, value) {
  const before = process.env[key];
  process.env[key] = value;
  t.after(() => { if (before === undefined) delete process.env[key]; else process.env[key] = before; });
}

function store(rows, { readMs = 0, writeMs = 0, failReads = false, etags = true } = {}) {
  let n = 0;
  const values = new Map(rows.map((r) => [r.id, { data: structuredClone(r), etag: `e${++n}` }]));
  const stats = { reads: [] };
  return {
    values, stats,
    async getWithMetadata(key) {
      stats.reads.push(key);
      await sleep(readMs);
      if (failReads) throw new Error('blob outage');
      return structuredClone(values.get(key) || null);
    },
    async get(key) { return structuredClone(values.get(key)?.data || null); },
    async setJSON(key, record, opts = {}) {
      await sleep(writeMs);
      const cur = values.get(key);
      if ((opts.onlyIfNew && cur) || (opts.onlyIfMatch && cur?.etag !== opts.onlyIfMatch)) return { modified: false };
      const etag = `e${++n}`;
      values.set(key, { data: structuredClone(record), etag });
      return { modified: true, etag };
    },
    list() {
      const keys = [...values.keys()];
      return (async function* pages() {
        yield { blobs: keys.map((key) => (etags ? { key, etag: values.get(key).etag } : { key })) };
      })();
    },
  };
}

const fakePrisma = () => ({
  bookingRecord: {
    async updateMany() { return { count: 0 }; },
    async findUnique() { return null; },
    async create() {},
  },
});

const rows = (count) => Array.from({ length: count }, (_, i) => ({
  id: `CD1-BUDGET-${String(i).padStart(3, '0')}`, kind: 'booking', isDraft: false, bookingVersion: 1,
  status: 'Confirmed', jobStatus: 'confirmed', phone: '2015550111',
}));

test('a slow store stops before the hard budget with progress saved, and the next tick resumes', async (t) => {
  setEnv(t, 'CD1_DURABLE_BOOKING_MIRROR', 'true');
  const bookings = store(rows(40), { readMs: 60, writeMs: 30 });
  setBookingStoreOverride(bookings);
  t.after(() => setBookingStoreOverride(null));
  const cursorStore = store([]);
  const first = await mirror.sweepBookingReconciliation({ prisma: fakePrisma(), cursorStore, budgetMs: 600 });
  assert.equal(first.timedOut, false, 'no hard abort');
  assert.equal(first.budgetExhausted, true);
  assert.equal(first.noProgress, false);
  assert.ok(first.scanned >= 4 && first.scanned < 40, `partial progress (${first.scanned})`);
  assert.ok(first.elapsedMs < 600);
  assert.ok(first.readP50Ms >= 50, 'read latency is measured');
  const second = await mirror.sweepBookingReconciliation({ prisma: fakePrisma(), cursorStore, budgetMs: 600 });
  const firstKeys = new Set(bookings.stats.reads.slice(0, first.scanned));
  const secondKeys = bookings.stats.reads.slice(first.scanned);
  assert.ok(secondKeys.length > 0 && secondKeys.every((k) => !firstKeys.has(k)), 'resumes after the saved cursor');
  assert.equal(second.budgetExhausted || second.scanned + first.scanned >= 40, true);
});

test('a hung read still hard-times out and is not reported as a budget stop', async (t) => {
  setEnv(t, 'CD1_DURABLE_BOOKING_MIRROR', 'true');
  setBookingStoreOverride(store(rows(8), { readMs: 400 }));
  t.after(() => setBookingStoreOverride(null));
  const result = await mirror.sweepBookingReconciliation({ prisma: fakePrisma(), cursorStore: store([]), budgetMs: 150 });
  assert.equal(result.timedOut, true);
  assert.equal(result.budgetExhausted, false);
  assert.equal(result.noProgress, true, 'work was available, nothing read');
});

test('every read failing is no progress (real failure), not a healthy stop', async (t) => {
  setEnv(t, 'CD1_DURABLE_BOOKING_MIRROR', 'true');
  setBookingStoreOverride(store(rows(8), { failReads: true }));
  t.after(() => setBookingStoreOverride(null));
  const result = await mirror.sweepBookingReconciliation({ prisma: fakePrisma(), cursorStore: store([]) });
  assert.equal(result.failed, 8);
  assert.equal(result.noProgress, true);
});

test('after one clean pass, a changed record is read first; unchanged ones only by the slow quota', async (t) => {
  setEnv(t, 'CD1_DURABLE_BOOKING_MIRROR', 'true');
  const bookings = store(rows(60));
  setBookingStoreOverride(bookings);
  t.after(() => setBookingStoreOverride(null));
  const cursorStore = store([]);
  let scanned = 0;
  for (let i = 0; i < 4 && scanned < 60; i++) scanned += (await mirror.sweepBookingReconciliation({ prisma: fakePrisma(), cursorStore })).scanned;
  assert.equal(scanned, 60, 'seeding pass covers every key');
  const target = 'CD1-BUDGET-007';
  const current = bookings.values.get(target);
  await bookings.setJSON(target, { ...current.data, bookingVersion: 2, notes: 'changed' }, { onlyIfMatch: current.etag });
  bookings.stats.reads.length = 0;
  const next = await mirror.sweepBookingReconciliation({ prisma: fakePrisma(), cursorStore });
  assert.equal(next.changed, 1);
  assert.equal(bookings.stats.reads[0], target, 'changed key first');
  assert.equal(next.scanned, 1 + 8, 'one changed key + slow-pass quota');
});

test('without listing ETags the sweep keeps the full ordered scan', async (t) => {
  setEnv(t, 'CD1_DURABLE_BOOKING_MIRROR', 'true');
  setBookingStoreOverride(store(rows(60), { etags: false }));
  t.after(() => setBookingStoreOverride(null));
  const cursorStore = store([]);
  await mirror.sweepBookingReconciliation({ prisma: fakePrisma(), cursorStore });
  const second = await mirror.sweepBookingReconciliation({ prisma: fakePrisma(), cursorStore });
  assert.equal(second.changed, 0);
  assert.equal(second.scanned, 20, 'remaining keys of the ordered scan');
});

test('during seeding, a record that changed after its first read jumps ahead of unseen keys', async (t) => {
  setEnv(t, 'CD1_DURABLE_BOOKING_MIRROR', 'true');
  const bookings = store(rows(100));
  setBookingStoreOverride(bookings);
  t.after(() => setBookingStoreOverride(null));
  const cursorStore = store([]);
  const first = await mirror.sweepBookingReconciliation({ prisma: fakePrisma(), cursorStore });
  assert.equal(first.scanned, 40);
  const target = 'CD1-BUDGET-003';
  const current = bookings.values.get(target);
  await bookings.setJSON(target, { ...current.data, bookingVersion: 2 }, { onlyIfMatch: current.etag });
  bookings.stats.reads.length = 0;
  await mirror.sweepBookingReconciliation({ prisma: fakePrisma(), cursorStore });
  assert.equal(bookings.stats.reads[0], target);
  assert.ok(bookings.stats.reads.slice(1).every((k) => k > 'CD1-BUDGET-039'), 'then the unseen keys');
});
