#!/usr/bin/env node
'use strict';

const { readFileSync } = require('node:fs');
const { isArchivedOrTest, isDraftRecord } = require('../netlify/lib/booking-visibility');

function index(rows, key) {
  if (!Array.isArray(rows)) throw new Error('incomplete snapshot');
  const result = new Map();
  for (const row of rows) {
    const id = String(key(row) || '').trim();
    if (!id || result.has(id)) throw new Error('missing or duplicate key');
    result.set(id, row);
  }
  return result;
}

function append(map, fingerprint, accountId) {
  if (!fingerprint) return;
  if (!map.has(fingerprint)) map.set(fingerprint, new Set());
  map.get(fingerprint).add(accountId);
}

/**
 * Contacts and booking factors are equal-domain fingerprints computed by the
 * authorized snapshot reader. The tool never emits source rows or identifiers.
 */
function inventoryIdentity({ bookings, ownershipRows, accounts }) {
  const blobs = index(bookings, (row) => row.id || row.bookingId);
  const sql = index(ownershipRows, (row) => row.id);
  const byId = index(accounts, (row) => row.id);
  const email = new Map();
  const phone = new Map();
  for (const [id, account] of byId) {
    if (account.status === 'merged') continue;
    append(email, account.emailFingerprint, id);
    append(phone, account.phoneFingerprint, id);
  }
  const report = {
    activeBlob: 0, excludedBlob: 0, sqlOnlyWithOwner: 0, unowned: 0, verifiedPair: 0,
    blobOnlyOwner: 0, sqlOnlyOwner: 0, conflictingOwner: 0, inactiveOrUnknownOwner: 0,
    unresolvedIntent: 0, ambiguousContact: 0, singleFactorOrUnmatchedContact: 0,
    potentiallyHiddenActiveBookings: 0, potentiallyAffectedKnownAccounts: 0,
    potentiallyLoseAllKnownLinkedHistory: 0,
  };
  const visible = new Set();
  const withheld = new Set();

  for (const [id, booking] of blobs) {
    if (isArchivedOrTest(booking) || isDraftRecord(booking)) {
      report.excludedBlob++;
      continue;
    }
    report.activeBlob++;
    const blobOwner = booking.customerAccountId || null;
    const sqlOwner = sql.get(id)?.customerAccountId || null;
    const owners = [blobOwner, sqlOwner].filter(Boolean);
    const emailMatches = email.get(booking.emailFingerprint) || new Set();
    const phoneMatches = phone.get(booking.phoneFingerprint) || new Set();
    const contacts = new Set([...emailMatches, ...phoneMatches]);
    const twoFactorMatches = new Set([...emailMatches].filter((accountId) => phoneMatches.has(accountId)));
    if (contacts.size > 1 || twoFactorMatches.size > 1) report.ambiguousContact++;
    if (!booking.emailFingerprint || !booking.phoneFingerprint || twoFactorMatches.size !== 1) {
      report.singleFactorOrUnmatchedContact++;
    }

    let hidden = false;
    if (blobOwner && sqlOwner && blobOwner !== sqlOwner) {
      report.conflictingOwner++;
      hidden = true;
    } else if (blobOwner && !sqlOwner) {
      report.blobOnlyOwner++;
      hidden = true;
    } else if (sqlOwner && !blobOwner) {
      report.sqlOnlyOwner++;
      hidden = true;
    } else if (blobOwner && byId.get(blobOwner)?.status === 'active') report.verifiedPair++;
    else if (!blobOwner) report.unowned++;

    if (owners.some((owner) => byId.get(owner)?.status !== 'active')) {
      report.inactiveOrUnknownOwner++;
      hidden = true;
    }
    const intent = booking.accountLinkReconciliation;
    if (['pending', 'quarantined'].includes(intent?.status)
      || (intent?.status === 'linked' && (!blobOwner || blobOwner !== sqlOwner || blobOwner !== intent.accountId))) {
      report.unresolvedIntent++;
      hidden = true;
    }

    if (hidden) {
      report.potentiallyHiddenActiveBookings++;
      for (const owner of owners) withheld.add(owner);
    } else {
      for (const owner of owners) visible.add(owner);
    }
  }
  for (const [id, row] of sql) {
    if (!blobs.has(id) && row.customerAccountId) report.sqlOnlyWithOwner++;
  }
  report.potentiallyAffectedKnownAccounts = withheld.size;
  report.potentiallyLoseAllKnownLinkedHistory = [...withheld].filter((id) => !visible.has(id)).length;
  return report;
}

if (require.main === module) {
  try {
    if (process.argv.length !== 2) throw new Error('arguments not supported');
    const input = JSON.parse(readFileSync(0, 'utf8').replace(/^\uFEFF/, ''));
    console.log(JSON.stringify({ mode: 'read-only', ...inventoryIdentity(input) }));
  } catch {
    console.error('Expected complete JSON snapshots containing bookings, ownershipRows and accounts. No writes performed.');
    process.exitCode = 1;
  }
}

module.exports = { inventoryIdentity };
