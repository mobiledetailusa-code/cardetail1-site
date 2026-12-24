'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');

const {
  hmac,
  projectBlobRecord,
  projectBlobMirrorRecord,
  projectMirrorRow,
  projectOwnershipRow,
  projectAccount,
  orphanSummary,
  portalVisibilitySummary,
  capacitySummary,
  strictSslUrl,
} = require('../scripts/f2-f4-production-inventory');
const { inventory } = require('../scripts/booking-mirror-dry-run');
const { inventoryIdentity } = require('../scripts/booking-identity-dry-run');

test('source projections HMAC every join factor and preserve no contact values', () => {
  const key = crypto.randomBytes(32);
  const raw = {
    id: 'CD1-PRIVATE', bookingVersion: 3, email: 'Person@Example.com', phone: '(201) 555-0101',
    customerAccountId: 'acct-private', status: 'Pending Review',
    accountLinkReconciliation: { status: 'pending', accountId: 'acct-private' },
  };
  const booking = projectBlobRecord(key, raw.id, raw);
  const owner = projectOwnershipRow(key, { id: raw.id, customerAccountId: raw.customerAccountId });
  const account = projectAccount(key, {
    id: raw.customerAccountId, status: 'active',
    normalizedEmail: 'person@example.com', normalizedPhone: '2015550101',
  });
  const serialized = JSON.stringify({ booking, owner, account });
  assert.equal(booking.id, owner.id);
  assert.equal(booking.customerAccountId, owner.customerAccountId);
  assert.equal(booking.customerAccountId, account.id);
  assert.equal(booking.emailFingerprint, account.emailFingerprint);
  assert.equal(booking.phoneFingerprint, account.phoneFingerprint);
  assert.doesNotMatch(serialized, /CD1-PRIVATE|acct-private|person@example\.com|2015550101/i);
  assert.notEqual(hmac(key, 'email', 'same'), hmac(key, 'phone', 'same'));
});

test('protected mirror projections still detect current and divergent rows', () => {
  const key = crypto.randomBytes(32);
  const blob = { id: 'CD1-A', bookingVersion: 2, status: 'Pending Review' };
  const projected = projectBlobMirrorRecord(key, blob.id, blob);
  const current = projectMirrorRow(key, { id: blob.id, bookingVersion: 2, payload: blob });
  const changed = projectMirrorRow(key, { id: blob.id, bookingVersion: 2, payload: { ...blob, status: 'Confirmed' } });
  assert.equal(inventory({ bookings: [projected], mirrorRows: [current] }).current, 1);
  assert.equal(inventory({ bookings: [projected], mirrorRows: [changed] }).versionConflict, 1);
});

test('identity inventory treats a one-factor match as insufficient', () => {
  const summary = inventoryIdentity({
    bookings: [{
      id: 'booking', bookingVersion: 1, customerAccountId: 'account',
      emailFingerprint: 'email-match', phoneFingerprint: 'phone-miss',
    }],
    ownershipRows: [{ id: 'booking', customerAccountId: 'account' }],
    accounts: [{
      id: 'account', status: 'active',
      emailFingerprint: 'email-match', phoneFingerprint: 'different-phone',
    }],
  });
  assert.equal(summary.verifiedPair, 1);
  assert.equal(summary.ambiguousContact, 0);
  assert.equal(summary.singleFactorOrUnmatchedContact, 1);
});

test('orphan and capacity summaries expose only aggregate operating limits', () => {
  const bookings = [
    { id: 'b1', customerAccountId: 'a1', archived: false, isDraft: false },
    { id: 'b2', customerAccountId: 'missing', archived: false, isDraft: false,
      accountLinkReconciliation: { accountId: 'missing' } },
  ];
  const ownership = [
    { id: 'b1', customerAccountId: 'a1' },
    { id: 'sql-only', customerAccountId: 'missing' },
  ];
  const orphans = orphanSummary(bookings, ownership, [{ id: 'a1' }]);
  assert.deepEqual(orphans, {
    activeBlobWithoutSqlBooking: 1,
    excludedBlobWithoutSqlBooking: 0,
    sqlBookingWithoutBlob: 1,
    sqlOwnedBookingWithoutBlob: 1,
    activeBlobOwnerMissingAccount: 1,
    excludedBlobOwnerMissingAccount: 0,
    sqlOwnerMissingAccount: 1,
    activeIntentOwnerMissingAccount: 1,
    excludedIntentOwnerMissingAccount: 0,
  });
  const capacity = capacitySummary({ listedKeys: 509, internalKeys: 9, pages: 1 });
  assert.equal(capacity.bookingKeys, 500);
  assert.deepEqual(capacity.estimatedHealthyTicks, { min: 13, max: 16 });
  assert.equal(capacity.headroomToDiscoveryLimit, 991);
  assert.match(strictSslUrl('postgresql://user:pass@example.test/db?sslmode=require'), /sslmode=verify-full/);
});

test('portal visibility summary bounds active mirror-only history by account', () => {
  const bookings = [
    { id: 'kept', customerAccountId: 'a1', archived: false, isDraft: false },
    { id: 'archived-blob', customerAccountId: 'a2', archived: true, isDraft: false },
  ];
  const mirrors = [
    { id: 'risk-a1', payload: { archived: false, isDraft: false } },
    { id: 'risk-a2', payload: { archived: false, isDraft: false } },
    { id: 'excluded', payload: { archived: true, isDraft: false } },
  ];
  const ownership = [
    { id: 'kept', customerAccountId: 'a1' },
    { id: 'risk-a1', customerAccountId: 'a1' },
    { id: 'risk-a2', customerAccountId: 'a2' },
    { id: 'excluded', customerAccountId: 'a2' },
  ];
  assert.deepEqual(
    portalVisibilitySummary(bookings, mirrors, ownership, [
      { id: 'a1', status: 'active' },
      { id: 'a2', status: 'active' },
    ]),
    {
      authenticatedPortalRowsAtRisk: 2,
      affectedActiveAccounts: 2,
      activeAccountsPotentiallyLosingAllHistory: 1,
    }
  );
});
