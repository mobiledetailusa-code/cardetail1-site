'use strict';

/**
 * F4 pre-activation: two-store integrity on real PostgreSQL (disposable database only).
 *
 * Each case runs the conflict-safe link (CD1_CONFLICT_SAFE_ACCOUNT_LINK=true in
 * this process only) against an in-memory Blob booking store and a real
 * PostgreSQL schema, with synthetic contacts. After every case the two stores
 * must agree on the owner, or the booking must be withheld from every session.
 * Runs only when F4_TWO_STORE_TEST_DATABASE_URL names a local disposable database.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');

const { createCasMemoryStore } = require('./helpers/cas-memory-store');

const TEST_URL = String(process.env.F4_TWO_STORE_TEST_DATABASE_URL || '').trim();
const localDisposable = /^postgres(ql)?:\/\/[^@/]*@(localhost|127\.0\.0\.1):\d+\/[a-z0-9_]*(_ci|test)[a-z0-9_]*(\?.*)?$/.test(TEST_URL);
const skip = localDisposable ? false : 'needs a local disposable PostgreSQL database';

let prisma = null;
function realPrisma() {
  if (prisma) return prisma;
  const { PrismaClient } = require('@prisma/client');
  const { PrismaPg } = require('@prisma/adapter-pg');
  prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: TEST_URL, max: 8 }) });
  return prisma;
}

const repo = require('../netlify/lib/booking-repository');
const { setOpsStoreOverride } = require('../netlify/lib/ops-db');
const identity = require('../netlify/lib/appointment-booking-linkage');
const service = require('../netlify/lib/customer-account-service');

function flagOn(t) {
  const before = process.env.CD1_CONFLICT_SAFE_ACCOUNT_LINK;
  process.env.CD1_CONFLICT_SAFE_ACCOUNT_LINK = 'true';
  t.after(() => {
    if (before === undefined) delete process.env.CD1_CONFLICT_SAFE_ACCOUNT_LINK;
    else process.env.CD1_CONFLICT_SAFE_ACCOUNT_LINK = before;
  });
}

test.before(async () => {
  if (skip) return;
  // Disposable database only (guarded above): start from empty identity tables.
  await realPrisma().$executeRawUnsafe('TRUNCATE "AuditEvent", "Booking", "CustomerProfile", "CustomerAccount" CASCADE');
});

let seq = 0;
function contact() {
  seq += 1;
  const n = String(1000 + seq).slice(-4);
  return { email: `f4-${randomUUID().slice(0, 8)}@example.com`, phone: `201555${n}` };
}

async function account(c, status = 'active') {
  const db = realPrisma();
  const row = await db.customerAccount.create({ data: { status } });
  await db.customerProfile.create({
    data: {
      customerAccountId: row.id,
      email: c.email,
      normalizedEmail: service.normalizeEmail(c.email),
      phone: c.phone,
      normalizedPhone: service.normalizePhone(c.phone),
    },
  });
  return row.id;
}

function booking(id, c, extra = {}) {
  return {
    id, kind: 'booking', isDraft: false, bookingVersion: 1,
    status: 'Pending Review', appointmentStatus: 'pending_review', jobStatus: 'pending_review',
    firstName: 'Synthetic', lastName: 'Customer', package: 'Interior Detail',
    preferredDate: '2099-03-01', preferredTime: '10:00 AM', totalPrice: 199,
    email: c.email, phone: c.phone, ...extra,
  };
}

function stores(rows) {
  const store = createCasMemoryStore(Object.fromEntries(rows.map((r) => [r.id, r])));
  repo.setBookingStoreOverride(store);
  setOpsStoreOverride(store);
  return store;
}

async function owners(store, id) {
  const blob = await store.get(id, { type: 'json' });
  const row = await realPrisma().booking.findUnique({ where: { id }, select: { customerAccountId: true } });
  return {
    blob: blob?.customerAccountId || null,
    sql: row?.customerAccountId || null,
    marker: blob?.accountLinkReconciliation?.status || null,
  };
}

async function linkAudits(id) {
  return realPrisma().auditEvent.count({ where: { bookingId: id, action: 'customer_account.booking_linked' } });
}

/** The invariant checked after every case: agree, or withheld from every session. */
async function assertConsistent(store, id, accounts) {
  const o = await owners(store, id);
  const ownership = await identity.verifiedOwnership(id, { prisma: realPrisma() });
  if (ownership.ok) {
    assert.equal(o.blob, o.sql, 'visible bookings have one owner in both stores');
    for (const a of accounts) assert.equal(identity.ownershipAllows(a, ownership), !o.blob || a === o.blob);
  } else {
    for (const a of accounts) assert.equal(identity.ownershipAllows(a, ownership), false, 'withheld from every account');
  }
  return { o, ownership };
}

/** Prisma whose next owner read after the SQL link throws once (lost acknowledgement). */
function lossyPrisma() {
  const db = realPrisma();
  let armed = false;
  let tripped = false;
  const bookingProxy = new Proxy(db.booking, {
    get(target, prop) {
      if (prop === 'create' || prop === 'update' || prop === 'updateMany') {
        return async (...args) => { const r = await target[prop](...args); if (!tripped) armed = true; return r; };
      }
      if (prop === 'findUnique') {
        return async (...args) => {
          if (armed && !tripped) { tripped = true; throw Error('ack lost'); }
          return target.findUnique(...args);
        };
      }
      return target[prop];
    },
  });
  return new Proxy(db, { get: (target, prop) => (prop === 'booking' ? bookingProxy : target[prop]) });
}

test('F4 two-store: new link writes the same owner to both stores, once', { skip }, async (t) => {
  flagOn(t);
  const c = contact();
  const a = await account(c);
  const b = await account(contact());
  const id = `CD1-F4TS-${randomUUID().slice(0, 8)}`;
  const store = stores([booking(id, c)]);

  const first = await identity.linkBookingToAccountDurably({ bookingId: id, customerAccountId: a, prisma: realPrisma() });
  assert.equal(first.ok, true);
  assert.deepEqual(await owners(store, id), { blob: a, sql: a, marker: 'linked' });
  const again = await identity.linkBookingToAccountDurably({ bookingId: id, customerAccountId: a, prisma: realPrisma() });
  assert.equal(again.result, identity.LINK_RESULT.ALREADY_LINKED);
  assert.equal(await linkAudits(id), 1, 'idempotent: one SQL link event');
  const { ownership } = await assertConsistent(store, id, [a, b]);
  assert.equal(identity.ownershipAllows(a, ownership), true);
});

test('F4 two-store: an existing SQL owner is never replaced and the booking is withheld', { skip }, async (t) => {
  flagOn(t);
  const c = contact();
  const a = await account(c);
  const b = await account(contact());
  const id = `CD1-F4TS-${randomUUID().slice(0, 8)}`;
  await realPrisma().booking.create({ data: { id, customerAccountId: b, status: 'submitted', isDraft: false } });
  const row = booking(id, c);
  const store = stores([row]);

  const res = await identity.linkBookingToAccountDurably({ bookingId: id, customerAccountId: a, prisma: realPrisma() });
  assert.equal(res.ok, false);
  assert.deepEqual(await owners(store, id), { blob: null, sql: b, marker: null });
  assert.deepEqual(await store.get(id, { type: 'json' }), row, 'Blob untouched');
  const { ownership } = await assertConsistent(store, id, [a, b]);
  assert.equal(ownership.ok, false);
});

test('F4 two-store: ambiguous contact (shared phone) writes nothing', { skip }, async (t) => {
  flagOn(t);
  const c = contact();
  const a = await account(c);
  const b = await account({ email: `other-${c.email}`, phone: c.phone });
  const id = `CD1-F4TS-${randomUUID().slice(0, 8)}`;
  const store = stores([booking(id, c)]);

  const res = await identity.linkBookingToAccountDurably({ bookingId: id, customerAccountId: a, prisma: realPrisma() });
  assert.equal(res.ok, false);
  assert.deepEqual(await owners(store, id), { blob: null, sql: null, marker: null });
  assert.equal(await linkAudits(id), 0);
  await assertConsistent(store, id, [a, b]);
});

test('F4 two-store: one-factor contact (phone only) cannot link', { skip }, async (t) => {
  flagOn(t);
  const c = contact();
  const a = await account(c);
  const id = `CD1-F4TS-${randomUUID().slice(0, 8)}`;
  const store = stores([booking(id, { email: '', phone: c.phone })]);
  const res = await identity.linkBookingToAccountDurably({ bookingId: id, customerAccountId: a, prisma: realPrisma() });
  assert.equal(res.ok, false);
  assert.deepEqual(await owners(store, id), { blob: null, sql: null, marker: null });
});

test('F4 two-store: concurrent links converge on one owner and one SQL write', { skip }, async (t) => {
  flagOn(t);
  const c = contact();
  const a = await account(c);
  const b = await account(contact());
  const id = `CD1-F4TS-${randomUUID().slice(0, 8)}`;
  const store = stores([booking(id, c)]);

  const runs = await Promise.all([...Array(6)].map((_, i) => identity.linkBookingToAccountDurably({
    bookingId: id, customerAccountId: i === 5 ? b : a, prisma: realPrisma(),
  })));
  assert.equal(runs[5].ok, false, 'the account whose contact does not match never wins');
  let o = await owners(store, id);
  // Racing callers may stop at link_pending; a retry by the same caller completes.
  if (o.marker === 'pending') {
    assert.equal((await identity.linkBookingToAccountDurably({ bookingId: id, customerAccountId: a, prisma: realPrisma() })).ok, true);
    o = await owners(store, id);
  }
  assert.deepEqual(o, { blob: a, sql: a, marker: 'linked' });
  assert.equal(await linkAudits(id), 1, 'exactly one SQL link');
  await assertConsistent(store, id, [a, b]);
});

test('F4 two-store: lost acknowledgement after the SQL write fences, denies, then rolls forward', { skip }, async (t) => {
  flagOn(t);
  const c = contact();
  const a = await account(c);
  const b = await account(contact());
  const id = `CD1-F4TS-${randomUUID().slice(0, 8)}`;
  const store = stores([booking(id, c)]);

  const res = await identity.linkBookingToAccountDurably({ bookingId: id, customerAccountId: a, prisma: lossyPrisma() });
  assert.equal(res.ok, false);
  assert.deepEqual(await owners(store, id), { blob: null, sql: a, marker: 'pending' });
  const fenced = await assertConsistent(store, id, [a, b]);
  assert.equal(fenced.ownership.ok, false, 'partial state is withheld');
  assert.equal((await identity.linkBookingToAccountDurably({ bookingId: id, customerAccountId: b, prisma: realPrisma() })).ok, false);

  const marker = (await store.get(id, { type: 'json' })).accountLinkReconciliation;
  assert.equal((await identity.reconcileAccountLink(id, marker, { prisma: realPrisma() })).ok, true);
  assert.deepEqual(await owners(store, id), { blob: a, sql: a, marker: 'linked' });
  assert.equal(await linkAudits(id), 1);
  await assertConsistent(store, id, [a, b]);
});

test('F4 two-store: contact changed after the fence quarantines without unlinking', { skip }, async (t) => {
  flagOn(t);
  const c = contact();
  const a = await account(c);
  const b = await account(contact());
  const id = `CD1-F4TS-${randomUUID().slice(0, 8)}`;
  const store = stores([booking(id, c)]);

  await identity.linkBookingToAccountDurably({ bookingId: id, customerAccountId: a, prisma: lossyPrisma() });
  const cur = await store.getWithMetadata(id, { type: 'json' });
  await store.setJSON(id, { ...cur.data, phone: '2015559999', bookingVersion: cur.data.bookingVersion + 1 }, { onlyIfMatch: cur.etag });

  const marker = (await store.get(id, { type: 'json' })).accountLinkReconciliation;
  assert.equal((await identity.reconcileAccountLink(id, marker, { prisma: realPrisma() })).ok, false);
  assert.deepEqual(await owners(store, id), { blob: null, sql: a, marker: 'quarantined' });
  assert.equal((await identity.linkBookingToAccountDurably({ bookingId: id, customerAccountId: a, prisma: realPrisma() })).ok, false);
  const { ownership } = await assertConsistent(store, id, [a, b]);
  assert.equal(ownership.ok, false, 'quarantined bookings fail closed for every account');
});

test('F4 two-store: a non-active owner account withholds the booking', { skip }, async (t) => {
  flagOn(t);
  const c = contact();
  const a = await account(c);
  const id = `CD1-F4TS-${randomUUID().slice(0, 8)}`;
  const store = stores([booking(id, c)]);
  assert.equal((await identity.linkBookingToAccountDurably({ bookingId: id, customerAccountId: a, prisma: realPrisma() })).ok, true);
  await realPrisma().customerAccount.update({ where: { id: a }, data: { status: 'disabled' } });
  const { ownership } = await assertConsistent(store, id, [a]);
  assert.equal(ownership.ok, false);
});

test.after(async () => {
  repo.setBookingStoreOverride(null);
  setOpsStoreOverride(null);
  if (prisma) await prisma.$disconnect();
});
