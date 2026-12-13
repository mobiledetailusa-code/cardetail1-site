'use strict';

const { afterEach, test } = require('node:test');
const assert = require('node:assert/strict');
const { setBookingStoreOverride, commitBooking } = require('../netlify/lib/booking-repository');
const mirror = require('../netlify/lib/booking-prisma-mirror');
const identity = require('../netlify/lib/appointment-booking-linkage');
const { setOpsStoreOverride } = require('../netlify/lib/ops-db');

function setEnv(t, key, value) {
  const before = process.env[key];
  process.env[key] = value;
  t.after(() => {
    if (before === undefined) delete process.env[key];
    else process.env[key] = before;
  });
}

const BOOKING_ID = 'CD1-RECONCILE-01';
const submitted = (overrides = {}) => ({
  id: BOOKING_ID, kind: 'booking', isDraft: false, bookingVersion: 1,
  status: 'Pending Review', jobStatus: 'pending_review',
  email: 'reconcile@example.com', phone: '2015550107',
  ...overrides,
});

function memoryStore(rows = []) {
  let etag = 0;
  const values = new Map(rows.map((row) => [row.id, { data: structuredClone(row), etag: String(++etag) }]));
  return {
    values,
    async getWithMetadata(key) { return structuredClone(values.get(key) || null); },
    async get(key) { return structuredClone(values.get(key)?.data || null); },
    async setJSON(key, record, opts = {}) {
      const current = values.get(key);
      if ((opts.onlyIfNew && current) || (opts.onlyIfMatch && current?.etag !== opts.onlyIfMatch)) return { modified: false };
      values.set(key, { data: structuredClone(record), etag: String(++etag) });
      return { modified: true };
    },
    async *pages() {
      const keys = [...values.keys()];
      for (let i = 0; i < keys.length; i += 98) yield { blobs: keys.slice(i, i + 98).map((key) => ({ key })) };
    },
    list() { return this.pages(); },
  };
}

function fakePrisma() {
  let mirrorRow;
  let owner;
  let profiles = [{
    normalizedEmail: 'reconcile@example.com', normalizedPhone: '2015550107',
    account: { id: 'account-a', status: 'active' },
  }];
  const state = {
    offline: false, lostMirrorWrite: false, afterAccountWrite: null, writes: 0,
    setOwner(value) { owner = value; },
    setProfiles(value) { profiles = value; },
    client: {
      bookingRecord: {
        async updateMany({ where, data }) {
          if (state.offline) throw Error('database outage');
          if (mirrorRow && mirrorRow.bookingVersion < where.bookingVersion.lt) {
            mirrorRow = { id: where.id, ...structuredClone(data) };
            return { count: 1 };
          }
          return { count: 0 };
        },
        async findUnique() {
          if (state.offline) throw Error('database outage');
          return structuredClone(mirrorRow);
        },
        async create({ data }) {
          if (mirrorRow) throw Object.assign(Error('unique'), { code: 'P2002' });
          if (!state.lostMirrorWrite) mirrorRow = structuredClone(data);
        },
      },
      booking: {
        async findUnique() {
          if (state.offline) throw Error('database outage');
          return owner ? { id: BOOKING_ID, customerAccountId: owner } : null;
        },
        async create({ data }) {
          if (owner) throw Object.assign(Error('unique'), { code: 'P2002' });
          owner = data.customerAccountId;
          state.writes++;
          if (state.afterAccountWrite) await state.afterAccountWrite();
        },
        async updateMany() { return { count: 0 }; },
      },
      customerAccount: {
        async findUnique() { return { status: 'active' }; },
      },
      customerProfile: {
        async findMany() { return structuredClone(profiles); },
      },
    },
  };
  return state;
}

afterEach(() => {
  setBookingStoreOverride(null);
  setOpsStoreOverride(null);
});

test('F2 authoritative CAS records work through an outage and confirms a durable mirror on retry', async (t) => {
  const store = memoryStore();
  const pg = fakePrisma();
  setEnv(t, 'CD1_DURABLE_BOOKING_MIRROR', 'true');
  setEnv(t, 'DATABASE_URL', 'postgres://localhost/reconciliation_test');
  setBookingStoreOverride(store);
  const commit = await commitBooking({
    bookingId: BOOKING_ID, expectedBookingVersion: 0, nextAggregate: submitted(),
    createIfMissing: true, syncSlots: false,
  });
  assert.equal(commit.ok, true);
  assert.equal((await store.get(BOOKING_ID)).mirrorReconciliation.status, 'pending');
  pg.offline = true;
  const run = async () => mirror.reconcileMirrorRecord(store, BOOKING_ID, await store.getWithMetadata(BOOKING_ID), { prisma: pg.client });
  assert.equal(await run(), 'retry');
  assert.equal((await store.get(BOOKING_ID)).mirrorReconciliation.error, 'postgres_unavailable');
  pg.offline = false;
  pg.lostMirrorWrite = true;
  assert.equal(await run(), 'retry');
  assert.equal((await store.get(BOOKING_ID)).mirrorReconciliation.error, 'mirror_not_verified');
  pg.lostMirrorWrite = false;
  assert.equal(await run(), 'synced');
  assert.equal((await store.get(BOOKING_ID)).mirrorReconciliation, undefined);
  assert.equal(await run(), 'skipped');
});

test('F2 concurrent stale versions cannot overwrite newer or diverging equal versions', async (t) => {
  setEnv(t, 'DATABASE_URL', 'postgres://localhost/reconciliation_test');
  const pg = fakePrisma();
  const opts = { prisma: pg.client };
  const fresh = submitted({ bookingVersion: 7, preferredDate: '2026-12-13' });
  await Promise.all([mirror.upsertBookingMirror(fresh, opts), mirror.upsertBookingMirror(submitted(), opts)]);
  assert.equal((await pg.client.bookingRecord.findUnique()).bookingVersion, 7);
  assert.equal((await mirror.upsertBookingMirror(submitted(), opts)).reason, 'newer_mirror');
  assert.equal((await mirror.upsertBookingMirror({ ...fresh, preferredDate: '2026-12-14' }, opts)).reason, 'same_version_conflict');
  assert.equal((await pg.client.bookingRecord.findUnique()).payload.preferredDate, '2026-12-13');
  assert.equal((await mirror.upsertBookingMirror(fresh, opts)).ok, true);
});

test('F2 stale marker acknowledgement cannot erase a newer pending CAS', async (t) => {
  setEnv(t, 'CD1_DURABLE_BOOKING_MIRROR', 'true');
  setEnv(t, 'DATABASE_URL', 'postgres://localhost/reconciliation_test');
  const store = memoryStore([mirror.prepareBookingMirror(submitted())]);
  const pg = fakePrisma();
  const stale = await store.getWithMetadata(BOOKING_ID);
  const update = mirror.prepareBookingMirror(submitted({ bookingVersion: 2, preferredDate: '2026-12-14' }));
  await store.setJSON(BOOKING_ID, update, { onlyIfMatch: stale.etag });
  assert.equal(await mirror.reconcileMirrorRecord(store, BOOKING_ID, stale, { prisma: pg.client }), 'retry');
  assert.deepEqual(await store.get(BOOKING_ID), update);
});

test('F2 history scans beyond 500 keys and a Postgres outage is explicit', async (t) => {
  setEnv(t, 'CD1_DURABLE_BOOKING_MIRROR', 'true');
  setEnv(t, 'DATABASE_URL', '');
  const rows = Array.from({ length: 500 }, (_, i) => submitted({
    id: 'CD1-FILLER-' + i, email: 'unrelated@example.com', phone: '2015550108',
  }));
  setOpsStoreOverride(memoryStore([...rows, submitted()]));
  const { listBookingsForIdentity } = require('../netlify/lib/booking-history');
  const result = await listBookingsForIdentity({ email: 'reconcile@example.com' }, { completeWithBlobs: true });
  assert.deepEqual(result.bookings.map((b) => b.id), [BOOKING_ID]);
  assert.equal(result.complete, false);
});

test('F4 rejects existing cross-store owner conflicts without either write', async (t) => {
  setEnv(t, 'CD1_CONFLICT_SAFE_ACCOUNT_LINK', 'true');
  const row = submitted({ customerAccountId: 'account-a' });
  const store = memoryStore([row]);
  setBookingStoreOverride(store);
  const pg = fakePrisma();
  pg.setOwner('account-b');
  const result = await identity.linkBookingToAccountDurably({
    bookingId: BOOKING_ID, customerAccountId: 'account-a', prisma: pg.client,
  });
  assert.equal(result.ok, false);
  assert.equal(pg.writes, 0);
  assert.deepEqual(await store.get(BOOKING_ID), row);
  assert.equal((await identity.verifiedOwnership(BOOKING_ID, { prisma: pg.client })).ok, false);
});

test('F4 crash after the SQL write leaves a fence, denies either session, then rolls forward', async (t) => {
  setEnv(t, 'CD1_CONFLICT_SAFE_ACCOUNT_LINK', 'true');
  const store = memoryStore([submitted()]);
  setBookingStoreOverride(store);
  const pg = fakePrisma();
  pg.afterAccountWrite = () => { pg.offline = true; throw Error('ack lost'); };
  const args = { bookingId: BOOKING_ID, customerAccountId: 'account-a', prisma: pg.client };
  assert.equal((await identity.linkBookingToAccountDurably(args)).ok, false);
  assert.equal((await store.get(BOOKING_ID)).accountLinkReconciliation.status, 'pending');
  assert.equal((await store.get(BOOKING_ID)).customerAccountId, undefined);
  pg.offline = false;
  const partial = await identity.verifiedOwnership(BOOKING_ID, { prisma: pg.client });
  assert.equal(identity.ownershipAllows('account-a', partial), false);
  assert.equal(identity.ownershipAllows('account-b', partial), false);
  assert.equal((await identity.linkBookingToAccountDurably({ ...args, customerAccountId: 'account-b' })).ok, false);
  assert.equal((await identity.linkBookingToAccountDurably(args)).ok, true);
  assert.equal((await store.get(BOOKING_ID)).customerAccountId, 'account-a');
  assert.equal((await store.get(BOOKING_ID)).accountLinkReconciliation.status, 'linked');
  assert.equal(pg.writes, 1);
  assert.equal(identity.ownershipAllows('account-b', await identity.verifiedOwnership(BOOKING_ID, { prisma: pg.client })), false);
});

test('F4 a conflicting owner introduced after the intent quarantines without unlinking either account', async (t) => {
  setEnv(t, 'CD1_CONFLICT_SAFE_ACCOUNT_LINK', 'true');
  const store = memoryStore([submitted()]);
  setBookingStoreOverride(store);
  const pg = fakePrisma();
  pg.afterAccountWrite = () => { pg.setOwner('account-b'); };
  const args = { bookingId: BOOKING_ID, customerAccountId: 'account-a', prisma: pg.client };
  assert.equal((await identity.linkBookingToAccountDurably(args)).ok, false);
  const stored = await store.get(BOOKING_ID);
  assert.equal(stored.accountLinkReconciliation.status, 'quarantined');
  assert.equal(stored.customerAccountId, undefined);
  assert.equal((await pg.client.booking.findUnique()).customerAccountId, 'account-b');
  assert.equal((await identity.linkBookingToAccountDurably(args)).ok, false);
});

test('F4 ambiguous verified contacts stop before a durable ownership mutation', async (t) => {
  setEnv(t, 'CD1_CONFLICT_SAFE_ACCOUNT_LINK', 'true');
  const store = memoryStore([submitted()]);
  setBookingStoreOverride(store);
  const pg = fakePrisma();
  pg.setProfiles([
    { normalizedEmail: 'reconcile@example.com', normalizedPhone: '2015550107', account: { id: 'account-a', status: 'active' } },
    { normalizedEmail: 'reconcile@example.com', normalizedPhone: '2015550108', account: { id: 'account-b', status: 'active' } },
  ]);
  assert.equal((await identity.linkBookingToAccountDurably({
    bookingId: BOOKING_ID, customerAccountId: 'account-a', prisma: pg.client,
  })).ok, false);
  assert.equal(pg.writes, 0);
  assert.equal((await store.get(BOOKING_ID)).accountLinkReconciliation, undefined);
});

test('scheduled reconciliation resumes interrupted work and leaves historical records untouched', async (t) => {
  setEnv(t, 'CD1_DURABLE_BOOKING_MIRROR', 'true');
  setEnv(t, 'CD1_CONFLICT_SAFE_ACCOUNT_LINK', 'true');
  setEnv(t, 'DATABASE_URL', 'postgres://localhost/reconciliation_test');
  const legacy = submitted({ id: 'CD1-HISTORY' });
  const store = memoryStore([legacy, mirror.prepareBookingMirror(submitted())]);
  const cursorStore = memoryStore();
  const pg = fakePrisma();
  setBookingStoreOverride(store);
  const args = { bookingId: BOOKING_ID, customerAccountId: 'account-a', prisma: pg.client };
  pg.afterAccountWrite = () => { pg.offline = true; throw Error('ack lost'); };
  assert.equal((await identity.linkBookingToAccountDurably(args)).ok, false);
  pg.offline = false;
  const first = await mirror.sweepBookingReconciliation({ batchSize: 1, cursorStore, prisma: pg.client });
  assert.equal(first.identityPending, 0);
  assert.equal((await store.get(BOOKING_ID)).accountLinkReconciliation.status, 'pending');
  const second = await mirror.sweepBookingReconciliation({ batchSize: 1, cursorStore, prisma: pg.client });
  assert.equal(second.scanned, 1);
  assert.equal((await store.get(BOOKING_ID)).accountLinkReconciliation.status, 'linked');
  assert.equal((await mirror.sweepBookingReconciliation({ cursorStore, prisma: pg.client })).synced, 1);
  assert.deepEqual(await store.get(legacy.id), legacy);
  assert.equal(pg.writes, 1);
});

test('concurrent F4 retries share one durable operation and never change F1 state', async (t) => {
  setEnv(t, 'CD1_CONFLICT_SAFE_ACCOUNT_LINK', 'true');
  const capacityReconciliation = { status: 'pending_verification' };
  const store = memoryStore([submitted({ capacityReconciliation })]);
  setBookingStoreOverride(store);
  const pg = fakePrisma();
  const args = { bookingId: BOOKING_ID, customerAccountId: 'account-a', prisma: pg.client };
  let markStarted;
  const started = new Promise((resolve) => { markStarted = resolve; });
  let release;
  const resume = new Promise((resolve) => { release = resolve; });
  pg.afterAccountWrite = async () => { markStarted(); await resume; };
  const first = identity.linkBookingToAccountDurably(args);
  try {
    await started;
    assert.equal((await identity.linkBookingToAccountDurably({ ...args, customerAccountId: 'account-b' })).ok, false);
    assert.equal((await identity.linkBookingToAccountDurably(args)).ok, true);
  } finally {
    release();
    await first;
  }
  const record = await store.get(BOOKING_ID);
  assert.equal(record.customerAccountId, 'account-a');
  assert.equal(pg.writes, 1);
  assert.deepEqual(record.capacityReconciliation, capacityReconciliation);
});

test('historical dry run classifies safe versions and conflicts without side effects', () => {
  const { inventory } = require('../scripts/booking-mirror-dry-run');
  const old = submitted({ id: 'CD1-OLD' });
  const conflict = submitted({ id: 'CD1-CONFLICT' });
  const bookings = [submitted(), old, conflict, submitted({ id: 'CD1-ARCHIVED', archived: true })];
  const mirrorRows = [
    mirror.toMirrorRow({ ...old, bookingVersion: 7 }),
    mirror.toMirrorRow({ ...conflict, quoteVersion: 8 }),
    mirror.toMirrorRow(submitted({ id: 'CD1-MIRROR-ONLY' })),
  ];
  const before = structuredClone({ bookings, mirrorRows });
  assert.deepEqual(inventory({ bookings, mirrorRows }), {
    create: 1, advance: 0, current: 0, newerMirror: 1, versionConflict: 1, mirrorOnly: 1, excluded: 1, unverifiable: 0,
  });
  assert.deepEqual({ bookings, mirrorRows }, before);
});

test('F4 My Garage excludes a current conflict even when the session and a stale mirror identify the booking', async (t) => {
  setEnv(t, 'CD1_CONFLICT_SAFE_ACCOUNT_LINK', 'true');
  setEnv(t, 'CD1_DURABLE_BOOKING_MIRROR', 'true');
  setEnv(t, 'DATABASE_URL', '');
  const row = submitted({ customerAccountId: 'account-a' });
  const store = memoryStore([row]);
  setOpsStoreOverride(store);
  setBookingStoreOverride(store);
  const pg = fakePrisma();
  pg.setOwner('account-b');
  pg.client.booking.findMany = async () => [];
  const prisma = require('../netlify/lib/prisma');
  t.mock.method(prisma, 'tryGetPrisma', () => pg.client);
  const sessions = require('../netlify/lib/customer-session');
  t.mock.method(sessions, 'validateCustomerSession', async () => ({
    ok: true, scope: 'account', sessionId: 'test', bookingIds: [BOOKING_ID],
    customerAccountId: 'account-a', phoneDigits: '2015550107',
  }));
  const rate = require('../netlify/lib/public-rate-limit');
  t.mock.method(rate, 'enforcePublicRateLimit', async () => ({ blocked: false }));
  const { handler } = require('../netlify/functions/customer-portal-data');
  const response = await handler({ httpMethod: 'POST', headers: {}, body: JSON.stringify({ mode: 'account' }) });
  assert.equal(response.statusCode, 200);
  const body = JSON.parse(response.body);
  assert.equal(body.resetBookingCache, true);
  assert.equal(body.bookings.length, 0);
  assert.equal(pg.writes, 0);
});

test('F2 waits for F1 occupancy reconciliation before mirroring a confirmed record', async (t) => {
  setEnv(t, 'CD1_DURABLE_BOOKING_MIRROR', 'true');
  setEnv(t, 'DATABASE_URL', 'postgres://localhost/reconciliation_test');
  const row = mirror.prepareBookingMirror(submitted({
    appointmentStatus: 'confirmed', capacityReconciliation: { status: 'pending_verification' },
  }));
  const store = memoryStore([row]);
  const pg = fakePrisma();
  const result = await mirror.reconcileMirrorRecord(store, BOOKING_ID, await store.getWithMetadata(BOOKING_ID), { prisma: pg.client });
  assert.equal(result, 'retry');
  assert.equal(await pg.client.bookingRecord.findUnique(), undefined);
  assert.deepEqual(await store.get(BOOKING_ID), row);
});
