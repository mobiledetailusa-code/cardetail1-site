'use strict';

/**
 * F4 link reversal tool on real PostgreSQL (disposable database only).
 *
 * Links are created by the conflict-safe link itself (flag on in this process
 * only), against an in-memory Blob booking store, then reversed with
 * scripts/f4-link-reversal.js. Synthetic @example.com contacts only.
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
function db() {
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
const tool = require('../scripts/f4-link-reversal');

const APPLY_FLAGS = ['--operator', 'owner', '--flag-confirmed-off', '--backup-confirmed', '--production-write-authorized'];

test.before(async () => {
  if (skip) return;
  await db().$executeRawUnsafe('TRUNCATE "AuditEvent", "Booking", "CustomerProfile", "CustomerAccount" CASCADE');
});

test.after(async () => {
  repo.setBookingStoreOverride(null);
  setOpsStoreOverride(null);
  if (prisma) await prisma.$disconnect();
});

let seq = 0;
function contact() {
  seq += 1;
  return { email: `f4r-${randomUUID().slice(0, 8)}@example.com`, phone: `201555${String(2000 + seq).slice(-4)}` };
}

async function account(c) {
  const row = await db().customerAccount.create({ data: { status: 'active' } });
  await db().customerProfile.create({
    data: {
      customerAccountId: row.id, email: c.email, normalizedEmail: service.normalizeEmail(c.email),
      phone: c.phone, normalizedPhone: service.normalizePhone(c.phone),
    },
  });
  return row.id;
}

function booking(id, c) {
  return {
    id, kind: 'booking', isDraft: false, bookingVersion: 1,
    status: 'Pending Review', appointmentStatus: 'pending_review', jobStatus: 'pending_review',
    firstName: 'Synthetic', lastName: 'Customer', package: 'Interior Detail',
    preferredDate: '2099-03-01', preferredTime: '10:00 AM', totalPrice: 199,
    email: c.email, phone: c.phone,
  };
}

/** One booking, linked by the real conflict-safe link, plus session stores. */
async function linkedFixture(t, { sqlRowFirst = false, sqlOwnerFirst = false, blobOwnerFirst = null } = {}) {
  const before = process.env.CD1_CONFLICT_SAFE_ACCOUNT_LINK;
  process.env.CD1_CONFLICT_SAFE_ACCOUNT_LINK = 'true';
  t.after(() => {
    if (before === undefined) delete process.env.CD1_CONFLICT_SAFE_ACCOUNT_LINK;
    else process.env.CD1_CONFLICT_SAFE_ACCOUNT_LINK = before;
  });
  const c = contact();
  const accountId = await account(c);
  const id = `bk_f4r_${randomUUID().slice(0, 8)}`;
  const seed = booking(id, c);
  if (blobOwnerFirst) Object.assign(seed, { customerAccountId: accountId, customerAccountLinkedAt: blobOwnerFirst });
  const store = createCasMemoryStore({ [id]: seed });
  repo.setBookingStoreOverride(store);
  setOpsStoreOverride(store);
  if (sqlRowFirst) {
    await db().booking.create({ data: { id, status: 'submitted', isDraft: false } });
  }
  if (sqlOwnerFirst) {
    await db().booking.create({ data: { id, status: 'submitted', isDraft: false, customerAccountId: accountId } });
  }
  const linked = await identity.linkBookingToAccountDurably({ bookingId: id, customerAccountId: accountId, prisma: db() });
  assert.equal(linked.ok, true, 'fixture link succeeds');
  const sessions = createCasMemoryStore({
    s_match: { customerAccountId: accountId, bookingIds: [id], exp: Date.now() + 3_600_000 },
    s_other_booking: { customerAccountId: accountId, bookingIds: ['bk_unrelated'], exp: Date.now() + 3_600_000 },
    s_other_account: { customerAccountId: 'acct_other', bookingIds: [id], exp: Date.now() + 3_600_000 },
  });
  const deps = {
    prisma: db(),
    sessionStore: sessions,
    listKeys: async () => [...store._data.keys()],
    listSessionKeys: async () => [...sessions._data.keys()],
  };
  return { id, accountId, c, store, sessions, deps };
}

async function snapshot(store, id) {
  const raw = await store.get(id, { type: 'json' });
  const row = await db().booking.findUnique({ where: { id }, select: { customerAccountId: true } });
  const audits = await db().auditEvent.findMany({ where: { bookingId: id }, select: { action: true } });
  return { raw, etag: store._data.get(id).etag, sqlOwner: row ? row.customerAccountId : undefined, audits: audits.map((a) => a.action).sort() };
}

test('apply gates are checked before any store or database is opened (runs in CI)', async () => {
  // deps = null would open production stores; every refusal below happens first.
  await assert.rejects(tool.main(['apply', '--booking', 'b', '--account', 'a', '--confirm', 'b']), { safeCode: 'missing_--flag-confirmed-off' });
  await assert.rejects(tool.main(['apply', '--booking', 'b', '--account', 'a', '--flag-confirmed-off', '--backup-confirmed', '--production-write-authorized', '--confirm', 'b']), { safeCode: 'operator_required' });
  await assert.rejects(tool.main(['delete']), { safeCode: 'command_required' });
  assert.throws(() => tool.parseArgs(['plan', 'stray']), { safeCode: 'bad_argument' });
});

test('inventory and plan never write', { skip }, async (t) => {
  const f = await linkedFixture(t);
  const before = await snapshot(f.store, f.id);
  const sessionsBefore = JSON.stringify([...f.sessions._data.entries()]);
  const inv = await tool.main(['inventory', '--since', '2000-01-01T00:00:00Z', '--detail'], f.deps);
  assert.equal(inv.counts.linkedSince, 1);
  assert.equal(inv.counts.keepCandidate, 1);
  assert.equal(inv.entries[0].linkAudit.createdBookingRow, true);
  const plan = await tool.main(['plan', '--booking', f.id, '--account', f.accountId], f.deps);
  assert.deepEqual(plan.steps, { quarantineMarker: true, clearSqlOwner: true, restoreBlobOwner: true, revokeSessions: 1 });
  assert.deepEqual(await snapshot(f.store, f.id), before);
  assert.equal(JSON.stringify([...f.sessions._data.entries()]), sessionsBefore);
});

test('inventory sends a link whose contact changed to review', { skip }, async (t) => {
  const f = await linkedFixture(t);
  const raw = await f.store.get(f.id, { type: 'json' });
  await f.store.setJSON(f.id, { ...raw, phone: '2015559999' });
  const inv = await tool.main(['inventory', '--since', '2000-01-01T00:00:00Z', '--detail'], f.deps);
  const entry = inv.entries.find((e) => e.bookingId === f.id);
  assert.equal(entry.classification, 'review');
});

test('apply refuses without every acknowledgement and a matching confirm', { skip }, async (t) => {
  const f = await linkedFixture(t);
  const before = await snapshot(f.store, f.id);
  const base = ['apply', '--booking', f.id, '--account', f.accountId];
  for (const missing of ['--flag-confirmed-off', '--backup-confirmed', '--production-write-authorized']) {
    const args = [...base, ...APPLY_FLAGS.filter((x) => x !== missing), '--confirm', f.id];
    await assert.rejects(tool.main(args, f.deps), { safeCode: `missing_${missing}` });
  }
  await assert.rejects(tool.main([...base, ...APPLY_FLAGS, '--confirm', 'bk_wrong'], f.deps), { safeCode: 'confirm_must_equal_booking_id' });
  assert.deepEqual(await snapshot(f.store, f.id), before);
});

test('apply reverses one link fail-closed, audits it and keeps history', { skip }, async (t) => {
  const f = await linkedFixture(t);
  const out = await tool.main(['apply', '--booking', f.id, '--account', f.accountId, ...APPLY_FLAGS, '--confirm', f.id], f.deps);
  assert.deepEqual(out.steps, ['marker_quarantined', 'sql_owner_cleared', 'blob_owner_cleared', 'sessions_revoked']);
  assert.equal(out.verification.ok, true);
  const s = await snapshot(f.store, f.id);
  assert.equal(s.raw.customerAccountId, undefined);
  assert.equal(s.raw.customerAccountLinkedAt, undefined);
  assert.equal(s.raw.accountLinkReconciliation.status, 'quarantined');
  assert.equal(s.raw.accountLinkReconciliation.reason, tool.REVERSAL_REASON);
  assert.equal(s.sqlOwner, null, 'Booking row kept, owner cleared (row was created by the link)');
  assert.deepEqual(s.audits, ['customer_account.booking_link_reversal_verified', 'customer_account.booking_link_reversed', 'customer_account.booking_linked']);
  assert.equal((await f.sessions.get('s_match', { type: 'json' })).revoked, true);
  assert.equal((await f.sessions.get('s_other_booking', { type: 'json' })).revoked, undefined);
  assert.equal((await f.sessions.get('s_other_account', { type: 'json' })).revoked, undefined);
  const ownership = await identity.verifiedOwnership(f.id, { prisma: db() });
  assert.equal(identity.ownershipAllows(f.accountId, ownership), false);
  const relink = await identity.linkBookingToAccountDurably({ bookingId: f.id, customerAccountId: f.accountId, prisma: db() });
  assert.equal(relink.ok, false, 'a reversed booking is not silently relinked');
  const again = await tool.main(['plan', '--booking', f.id, '--account', f.accountId], f.deps);
  assert.deepEqual(again.steps, { quarantineMarker: false, clearSqlOwner: false, restoreBlobOwner: false, revokeSessions: 0 });
});

test('a pre-existing Booking row returns to an unowned row', { skip }, async (t) => {
  const f = await linkedFixture(t, { sqlRowFirst: true });
  await tool.main(['apply', '--booking', f.id, '--account', f.accountId, ...APPLY_FLAGS, '--confirm', f.id], f.deps);
  const row = await db().booking.findUnique({ where: { id: f.id } });
  assert.ok(row, 'row kept');
  assert.equal(row.customerAccountId, null);
  const reversed = await db().auditEvent.findFirst({ where: { bookingId: f.id, action: tool.AUDIT_REVERSED } });
  assert.equal(reversed.detail.createdBookingRow, false);
});

test('a booking owned by another account is refused and untouched', { skip }, async (t) => {
  const f = await linkedFixture(t);
  const other = await account(contact());
  const before = await snapshot(f.store, f.id);
  await assert.rejects(
    tool.main(['apply', '--booking', f.id, '--account', other, ...APPLY_FLAGS, '--confirm', f.id], f.deps),
    { safeCode: 'owned_by_other_account' }
  );
  assert.deepEqual(await snapshot(f.store, f.id), before);
});

test('an interrupted run resumes with one reversal audit', { skip }, async (t) => {
  const f = await linkedFixture(t);
  let thrown = false;
  const flaky = new Proxy(db(), {
    get(target, prop) {
      if (prop === '$transaction' && !thrown) return async () => { thrown = true; throw Error('connection lost'); };
      const v = target[prop];
      return typeof v === 'function' ? v.bind(target) : v;
    },
  });
  const args = ['apply', '--booking', f.id, '--account', f.accountId, ...APPLY_FLAGS, '--confirm', f.id];
  await assert.rejects(tool.main(args, { ...f.deps, prisma: flaky }));
  const mid = await snapshot(f.store, f.id);
  assert.equal(mid.raw.accountLinkReconciliation.reason, tool.REVERSAL_REASON, 'withheld after step 1');
  assert.equal(mid.sqlOwner, f.accountId);
  assert.equal(identity.ownershipAllows(f.accountId, await identity.verifiedOwnership(f.id, { prisma: db() })), false);
  const out = await tool.main(args, f.deps);
  assert.deepEqual(out.steps, ['sql_owner_cleared', 'blob_owner_cleared', 'sessions_revoked']);
  assert.equal(await db().auditEvent.count({ where: { bookingId: f.id, action: tool.AUDIT_REVERSED } }), 1);
});

test('a concurrent Blob write stops the run before SQL changes', { skip }, async (t) => {
  const f = await linkedFixture(t);
  const originalCommit = repo.commitBooking;
  const raced = Object.getOwnPropertyDescriptor(repo, 'commitBooking');
  repo.commitBooking = async (input) => {
    const raw = await f.store.get(f.id, { type: 'json' });
    await f.store.setJSON(f.id, { ...raw, bookingVersion: raw.bookingVersion + 1 });
    return originalCommit(input);
  };
  t.after(() => Object.defineProperty(repo, 'commitBooking', raced));
  await assert.rejects(
    tool.main(['apply', '--booking', f.id, '--account', f.accountId, ...APPLY_FLAGS, '--confirm', f.id], f.deps),
    { safeCode: 'blob_cas_conflict' }
  );
  const s = await snapshot(f.store, f.id);
  assert.equal(s.sqlOwner, f.accountId, 'SQL untouched');
  assert.equal(await db().auditEvent.count({ where: { bookingId: f.id, action: tool.AUDIT_REVERSED } }), 0);
});

test('a legacy Blob-only owner is restored, not removed', { skip }, async (t) => {
  const f = await linkedFixture(t, { blobOwnerFirst: '2026-06-01T12:00:00.000Z' });
  const marker = (await f.store.get(f.id, { type: 'json' })).accountLinkReconciliation;
  assert.deepEqual(marker.prior, { blobOwner: f.accountId, blobLinkedAt: '2026-06-01T12:00:00.000Z', sqlOwner: null });
  const out = await tool.main(['apply', '--booking', f.id, '--account', f.accountId, ...APPLY_FLAGS, '--confirm', f.id], f.deps);
  assert.deepEqual(out.steps, ['marker_quarantined', 'sql_owner_cleared', 'blob_owner_restored', 'sessions_revoked']);
  const s = await snapshot(f.store, f.id);
  assert.equal(s.raw.customerAccountId, f.accountId, 'prior Blob owner kept');
  assert.equal(s.raw.customerAccountLinkedAt, '2026-06-01T12:00:00.000Z', 'prior link time restored');
  assert.equal(s.sqlOwner, null, 'SQL owner written by the link is removed');
  assert.equal(identity.ownershipAllows(f.accountId, await identity.verifiedOwnership(f.id, { prisma: db() })), false, 'still withheld for review');
});

test('a legacy SQL-only owner is kept, only the Blob half is reversed', { skip }, async (t) => {
  const f = await linkedFixture(t, { sqlOwnerFirst: true });
  const out = await tool.main(['apply', '--booking', f.id, '--account', f.accountId, ...APPLY_FLAGS, '--confirm', f.id], f.deps);
  assert.deepEqual(out.steps, ['marker_quarantined', 'blob_owner_cleared', 'sessions_revoked']);
  const s = await snapshot(f.store, f.id);
  assert.equal(s.sqlOwner, f.accountId, 'prior SQL owner kept');
  assert.equal(s.raw.customerAccountId, undefined);
  assert.equal(await db().auditEvent.count({ where: { bookingId: f.id, action: tool.AUDIT_REVERSED } }), 0, 'no SQL reversal happened');
  const verified = await db().auditEvent.findFirst({ where: { bookingId: f.id, action: tool.AUDIT_VERIFIED } });
  assert.equal(verified.detail.prior.sqlOwner, f.accountId);
});

test('a marker without a recorded prior state is refused and untouched', { skip }, async (t) => {
  const f = await linkedFixture(t);
  const raw = await f.store.get(f.id, { type: 'json' });
  delete raw.accountLinkReconciliation.prior;
  await f.store.setJSON(f.id, raw);
  const before = await snapshot(f.store, f.id);
  await assert.rejects(tool.main(['plan', '--booking', f.id, '--account', f.accountId], f.deps), { safeCode: 'prior_state_unknown' });
  await assert.rejects(
    tool.main(['apply', '--booking', f.id, '--account', f.accountId, ...APPLY_FLAGS, '--confirm', f.id], f.deps),
    { safeCode: 'prior_state_unknown' }
  );
  assert.deepEqual(await snapshot(f.store, f.id), before);
});

test('an SQL owner this operation cannot be proven to have written is refused', { skip }, async (t) => {
  const f = await linkedFixture(t);
  // Disposable database only: simulate an owner written outside this link operation.
  await db().auditEvent.deleteMany({ where: { bookingId: f.id, action: 'customer_account.booking_linked' } });
  const before = await snapshot(f.store, f.id);
  await assert.rejects(
    tool.main(['apply', '--booking', f.id, '--account', f.accountId, ...APPLY_FLAGS, '--confirm', f.id], f.deps),
    { safeCode: 'sql_link_not_attributable' }
  );
  assert.deepEqual(await snapshot(f.store, f.id), before);
});
