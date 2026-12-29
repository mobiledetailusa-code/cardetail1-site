#!/usr/bin/env node
'use strict';

/**
 * Read-only F2/F4 production inventory.
 *
 * The process reads only the minimum fields from each source, applies a fresh
 * per-run HMAC before a row leaves its source reader, and prints aggregate
 * counts only. It has no write, backfill, flag or mutation mode.
 *
 * Required env: NETLIFY_AUTH_TOKEN, NETLIFY_SITE_ID and DIRECT_URL (preferred)
 * or DATABASE_URL.
 * Usage: node scripts/f2-f4-production-inventory.js --production-read-only
 */

const crypto = require('node:crypto');
const { getStore } = require('../netlify/lib/guarded-blobs');
const { mirrorDigest } = require('../netlify/lib/booking-prisma-mirror');
const {
  isArchivedOrTest,
  isDraftRecord,
  isInternalBookingStoreKey,
} = require('../netlify/lib/booking-visibility');
const { normalizeEmail, normalizePhone } = require('../netlify/lib/customer-account-service');
const { inventory } = require('./booking-mirror-dry-run');
const { inventoryIdentity } = require('./booking-identity-dry-run');

const BOOKING_STORE = 'cd1-bookings';
const OPS_STORE = 'cd1-ops-settings';
const CURSOR_KEY = 'booking-reconciliation-cursor';
// Mirrors the limits of sweepBookingReconciliation (netlify/lib/booking-prisma-mirror.js).
// Since the ETag change detection (#494) a tick reads changed keys plus a small
// slow-verification quota, so a pass time cannot be derived from the key count.
const DISCOVERY_LIMIT = 1500;
const SLOW_PASS_QUOTA = 8;
const BATCH_SIZE = 40;
const MAX_DUE_RETRIES = 8;
const RETRY_LIMIT = 40;
const MAX_PAGES = 3;
const RESPONSE_BUDGET_MS = 4000;
const CADENCE_MINUTES = 15;

function fail(code) {
  const err = new Error(code);
  err.safeCode = code;
  throw err;
}

function hmac(runKey, namespace, value) {
  const raw = String(value || '').trim();
  if (!raw) return null;
  return crypto.createHmac('sha256', runKey).update(`${namespace}\0${raw}`).digest('hex');
}

function safePayload(runKey, payload) {
  return { sourceDigest: hmac(runKey, 'payload', mirrorDigest(payload || {})) };
}

function safeIntent(runKey, intent) {
  if (!intent || typeof intent !== 'object') return undefined;
  return {
    status: String(intent.status || '').trim().toLowerCase(),
    accountId: hmac(runKey, 'account', intent.accountId),
  };
}

function safeStatusCounts() {
  return { pending: 0, confirmed: 0, linked: 0, retry: 0, conflict: 0, quarantined: 0, other: 0 };
}

function countStatus(counts, value) {
  const status = String(value || '').trim().toLowerCase();
  if (!status) return;
  if (Object.hasOwn(counts, status)) counts[status] += 1;
  else counts.other += 1;
}

function projectBlobRecord(runKey, key, record) {
  const archived = isArchivedOrTest(record);
  const draft = isDraftRecord(record);
  const email = normalizeEmail(record && record.email);
  const phone = normalizePhone(record && (record.phone || record.customerPhone));
  return {
    id: hmac(runKey, 'booking', key),
    bookingVersion: record && record.bookingVersion,
    payload: safePayload(runKey, record),
    archived,
    isDraft: draft,
    kind: draft ? 'draft' : 'booking',
    customerAccountId: hmac(runKey, 'account', record && record.customerAccountId),
    emailFingerprint: hmac(runKey, 'email', email),
    phoneFingerprint: hmac(runKey, 'phone', phone),
    accountLinkReconciliation: safeIntent(runKey, record && record.accountLinkReconciliation),
  };
}

function projectBlobMirrorRecord(runKey, key, record) {
  const archived = isArchivedOrTest(record);
  const draft = isDraftRecord(record);
  return {
    id: hmac(runKey, 'booking', key),
    bookingVersion: record && record.bookingVersion,
    sourceDigest: hmac(runKey, 'payload', mirrorDigest(record || {})),
    archived,
    isDraft: draft,
    kind: draft ? 'draft' : 'booking',
  };
}

function projectMirrorRow(runKey, row) {
  const id = hmac(runKey, 'booking', row.id);
  const archived = isArchivedOrTest(row.payload);
  const draft = isDraftRecord(row.payload);
  return {
    id,
    bookingVersion: row.bookingVersion,
    payload: {
      id,
      bookingVersion: row.bookingVersion,
      sourceDigest: hmac(runKey, 'payload', mirrorDigest(row.payload || {})),
      archived,
      isDraft: draft,
      kind: draft ? 'draft' : 'booking',
    },
  };
}

function projectOwnershipRow(runKey, row) {
  return {
    id: hmac(runKey, 'booking', row.id),
    customerAccountId: hmac(runKey, 'account', row.customerAccountId),
  };
}

function projectAccount(runKey, row) {
  return {
    id: hmac(runKey, 'account', row.id),
    status: String(row.status || '').trim().toLowerCase(),
    emailFingerprint: hmac(runKey, 'email', normalizeEmail(row.normalizedEmail)),
    phoneFingerprint: hmac(runKey, 'phone', normalizePhone(row.normalizedPhone)),
  };
}

function stableDigest(value) {
  const sorted = [...value].sort((a, b) => String(a.id).localeCompare(String(b.id)));
  return crypto.createHash('sha256').update(JSON.stringify(sorted)).digest('hex');
}

function strictSslUrl(databaseUrl) {
  const parsed = new URL(databaseUrl);
  if (['prefer', 'require', 'verify-ca'].includes(parsed.searchParams.get('sslmode'))) {
    parsed.searchParams.set('sslmode', 'verify-full');
  }
  return parsed.toString();
}

async function readBlobProjection({ runKey, token, siteId, now = Date.now }) {
  const startedAt = new Date().toISOString();
  const store = getStore({ name: BOOKING_STORE, siteID: siteId, token });
  const keys = [];
  let pages = 0;
  for await (const page of store.list({ paginate: true })) {
    pages += 1;
    for (const item of page.blobs || []) keys.push(String(item.key || ''));
  }
  keys.sort();
  const bookings = [];
  const mirrorBookings = [];
  const mirrorStatuses = safeStatusCounts();
  const linkStatuses = safeStatusCounts();
  let internalKeys = 0;
  let disappearedDuringRead = 0;
  let oldestMirrorPendingMs = 0;
  let oldestLinkPendingMs = 0;
  for (const key of keys) {
    if (isInternalBookingStoreKey(key)) {
      internalKeys += 1;
      continue;
    }
    const got = await store.getWithMetadata(key, { type: 'json' });
    if (!got || !got.data || typeof got.data !== 'object') {
      disappearedDuringRead += 1;
      continue;
    }
    const record = got.data;
    bookings.push(projectBlobRecord(runKey, key, record));
    mirrorBookings.push(projectBlobMirrorRecord(runKey, key, record));
    countStatus(mirrorStatuses, record.mirrorReconciliation && record.mirrorReconciliation.status);
    countStatus(linkStatuses, record.accountLinkReconciliation && record.accountLinkReconciliation.status);
    const mirrorAt = Date.parse(record.mirrorReconciliation && record.mirrorReconciliation.queuedAt || '');
    const linkAt = Date.parse(record.accountLinkReconciliation && (record.accountLinkReconciliation.queuedAt || record.accountLinkReconciliation.createdAt) || '');
    if (Number.isFinite(mirrorAt) && record.mirrorReconciliation.status === 'pending') {
      oldestMirrorPendingMs = Math.max(oldestMirrorPendingMs, now() - mirrorAt);
    }
    if (Number.isFinite(linkAt) && ['pending', 'quarantined'].includes(record.accountLinkReconciliation.status)) {
      oldestLinkPendingMs = Math.max(oldestLinkPendingMs, now() - linkAt);
    }
  }
  const cursorStore = getStore({ name: OPS_STORE, siteID: siteId, token });
  const cursor = await cursorStore.getWithMetadata(CURSOR_KEY, { type: 'json' });
  const retry = Array.isArray(cursor && cursor.data && cursor.data.retry) ? cursor.data.retry : [];
  const tick = now();
  const cursorSummary = {
    present: !!(cursor && cursor.data),
    retryQueue: Math.min(retry.length, RETRY_LIMIT),
    retryOverflow: Math.max(0, retry.length - RETRY_LIMIT),
    dueRetries: retry.filter((item) => Number(item && item.dueAt) <= tick).length,
  };
  return {
    startedAt,
    finishedAt: new Date().toISOString(),
    pages,
    listedKeys: keys.length,
    internalKeys,
    disappearedDuringRead,
    bookings,
    mirrorBookings,
    mirrorStatuses,
    linkStatuses,
    oldestMirrorPendingMs,
    oldestLinkPendingMs,
    cursorSummary,
    digest: stableDigest([...bookings, ...mirrorBookings]),
  };
}

async function readSqlProjection({ runKey, databaseUrl }) {
  const { Client } = require('pg');
  const client = new Client({ connectionString: strictSslUrl(databaseUrl), application_name: 'cd1_f2_f4_read_only_inventory' });
  const startedAt = new Date().toISOString();
  try {
    await client.connect();
    await client.query('BEGIN TRANSACTION READ ONLY');
    const mirrorResult = await client.query('SELECT id, "bookingVersion", payload FROM "BookingRecord"');
    const ownershipResult = await client.query('SELECT id, "customerAccountId" FROM "Booking"');
    const accountResult = await client.query('SELECT a.id, a.status::text AS status, p."normalizedEmail", p."normalizedPhone" FROM "CustomerAccount" a LEFT JOIN "CustomerProfile" p ON p."customerAccountId" = a.id');
    await client.query('COMMIT');
    const mirrorRows = mirrorResult.rows.map((row) => projectMirrorRow(runKey, row));
    const ownershipRows = ownershipResult.rows.map((row) => projectOwnershipRow(runKey, row));
    const accounts = accountResult.rows.map((row) => projectAccount(runKey, row));
    return {
      startedAt,
      finishedAt: new Date().toISOString(),
      mirrorRows,
      ownershipRows,
      accounts,
      digest: stableDigest([...mirrorRows, ...ownershipRows, ...accounts]),
    };
  } catch (_) {
    try { await client.query('ROLLBACK'); } catch (_) { /* no-op */ }
    fail('sql_read_failed');
  } finally {
    await client.end().catch(() => {});
  }
}

function orphanSummary(bookings, ownershipRows, accounts) {
  const blobIds = new Set(bookings.map((row) => row.id));
  const sqlIds = new Set(ownershipRows.map((row) => row.id));
  const accountIds = new Set(accounts.map((row) => row.id));
  const active = bookings.filter((row) => !row.archived && !row.isDraft);
  const excluded = bookings.filter((row) => row.archived || row.isDraft);
  return {
    activeBlobWithoutSqlBooking: active.filter((row) => !sqlIds.has(row.id)).length,
    excludedBlobWithoutSqlBooking: excluded.filter((row) => !sqlIds.has(row.id)).length,
    sqlBookingWithoutBlob: ownershipRows.filter((row) => !blobIds.has(row.id)).length,
    sqlOwnedBookingWithoutBlob: ownershipRows.filter((row) => row.customerAccountId && !blobIds.has(row.id)).length,
    activeBlobOwnerMissingAccount: active.filter((row) => row.customerAccountId && !accountIds.has(row.customerAccountId)).length,
    excludedBlobOwnerMissingAccount: excluded.filter((row) => row.customerAccountId && !accountIds.has(row.customerAccountId)).length,
    sqlOwnerMissingAccount: ownershipRows.filter((row) => row.customerAccountId && !accountIds.has(row.customerAccountId)).length,
    activeIntentOwnerMissingAccount: active.filter((row) => row.accountLinkReconciliation && row.accountLinkReconciliation.accountId && !accountIds.has(row.accountLinkReconciliation.accountId)).length,
    excludedIntentOwnerMissingAccount: excluded.filter((row) => row.accountLinkReconciliation && row.accountLinkReconciliation.accountId && !accountIds.has(row.accountLinkReconciliation.accountId)).length,
  };
}

function portalVisibilitySummary(bookings, mirrorRows, ownershipRows, accounts) {
  const blobIds = new Set(bookings.map((row) => row.id));
  const activeAccounts = new Set(
    accounts.filter((row) => row.status === 'active').map((row) => row.id)
  );
  const activeMirrors = new Set(
    mirrorRows
      .filter((row) => row.payload && !row.payload.archived && !row.payload.isDraft)
      .map((row) => row.id)
  );
  const ownerByBooking = new Map(
    ownershipRows.map((row) => [row.id, row.customerAccountId || null])
  );
  const atRisk = ownershipRows.filter((row) => (
    row.customerAccountId
    && activeAccounts.has(row.customerAccountId)
    && !blobIds.has(row.id)
    && activeMirrors.has(row.id)
  ));
  const affectedAccounts = new Set(atRisk.map((row) => row.customerAccountId));
  const accountsWithVerifiedActiveBlob = new Set(
    bookings
      .filter((row) => {
        if (row.archived || row.isDraft || !row.customerAccountId) return false;
        return activeAccounts.has(row.customerAccountId)
          && ownerByBooking.get(row.id) === row.customerAccountId;
      })
      .map((row) => row.customerAccountId)
  );
  return {
    authenticatedPortalRowsAtRisk: atRisk.length,
    affectedActiveAccounts: affectedAccounts.size,
    activeAccountsPotentiallyLosingAllHistory: [...affectedAccounts]
      .filter((accountId) => !accountsWithVerifiedActiveBlob.has(accountId)).length,
  };
}

function capacitySummary(blob) {
  const bookingKeys = blob.listedKeys - blob.internalKeys;
  // Unchanged keys are re-verified SLOW_PASS_QUOTA per tick: an upper bound for a full slow pass.
  const slowPassTicks = Math.ceil(bookingKeys / SLOW_PASS_QUOTA);
  return {
    bookingKeys,
    pagesObserved: blob.pages,
    discoveryLimit: DISCOVERY_LIMIT,
    headroomToDiscoveryLimit: Math.max(0, DISCOVERY_LIMIT - blob.listedKeys),
    fullSlowVerificationHours: Math.round((slowPassTicks * CADENCE_MINUTES) / 6) / 10,
    limits: {
      slowPassQuota: SLOW_PASS_QUOTA,
      maxPages: MAX_PAGES,
      batchSize: BATCH_SIZE,
      concurrency: 4,
      responseBudgetMs: RESPONSE_BUDGET_MS,
      retryQueue: RETRY_LIMIT,
      dueRetriesPerTick: MAX_DUE_RETRIES,
      cadenceMinutes: CADENCE_MINUTES,
    },
  };
}

async function runProductionInventory({ token, siteId, databaseUrl, now = Date.now }) {
  if (!token) fail('netlify_auth_missing');
  if (!siteId) fail('netlify_site_id_missing');
  if (!databaseUrl) fail('database_url_missing');
  const runKey = crypto.randomBytes(32);
  const windowStartedAt = new Date().toISOString();
  const sqlA = await readSqlProjection({ runKey, databaseUrl });
  const blobA = await readBlobProjection({ runKey, token, siteId, now });
  const sqlB = await readSqlProjection({ runKey, databaseUrl });
  const blobB = await readBlobProjection({ runKey, token, siteId, now });
  const stable = sqlA.digest === sqlB.digest && blobA.digest === blobB.digest
    && blobA.disappearedDuringRead === 0 && blobB.disappearedDuringRead === 0;
  if (!stable) fail('sources_changed_during_read');
  const mirror = inventory({ bookings: blobB.mirrorBookings, mirrorRows: sqlB.mirrorRows });
  const identity = inventoryIdentity({
    bookings: blobB.bookings,
    ownershipRows: sqlB.ownershipRows,
    accounts: sqlB.accounts,
  });
  return {
    mode: 'production-read-only',
    hmacAppliedAtSource: true,
    stablePairedRead: true,
    readWindow: { startedAt: windowStartedAt, finishedAt: new Date().toISOString() },
    sourceCounts: {
      blobKeys: blobB.listedKeys,
      internalBlobKeys: blobB.internalKeys,
      projectedBookings: blobB.bookings.length,
      bookingRecords: sqlB.mirrorRows.length,
      bookingOwnershipRows: sqlB.ownershipRows.length,
      customerAccounts: sqlB.accounts.length,
    },
    reconciliation: {
      mirrorMarkerStatus: blobB.mirrorStatuses,
      accountLinkMarkerStatus: blobB.linkStatuses,
      oldestMirrorPendingMinutes: Math.ceil(blobB.oldestMirrorPendingMs / 60000),
      oldestAccountLinkPendingMinutes: Math.ceil(blobB.oldestLinkPendingMs / 60000),
      cursor: blobB.cursorSummary,
    },
    f2Mirror: mirror,
    f4Identity: identity,
    orphans: orphanSummary(blobB.bookings, sqlB.ownershipRows, sqlB.accounts),
    portalVisibility: portalVisibilitySummary(
      blobB.bookings,
      sqlB.mirrorRows,
      sqlB.ownershipRows,
      sqlB.accounts
    ),
    capacity: capacitySummary(blobB),
  };
}

async function main() {
  if (process.argv.length !== 3 || process.argv[2] !== '--production-read-only') {
    fail('explicit_production_read_only_flag_required');
  }
  const result = await runProductionInventory({
    token: String(process.env.NETLIFY_AUTH_TOKEN || '').trim(),
    siteId: String(process.env.NETLIFY_SITE_ID || '').trim(),
    databaseUrl: String(process.env.DIRECT_URL || process.env.DATABASE_URL || '').trim(),
  });
  console.log(JSON.stringify(result, null, 2));
}

if (require.main === module) {
  main().catch((err) => {
    console.error(JSON.stringify({ mode: 'production-read-only', ok: false, error: err.safeCode || 'inventory_failed' }));
    process.exitCode = 1;
  });
}

module.exports = {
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
  runProductionInventory,
};
