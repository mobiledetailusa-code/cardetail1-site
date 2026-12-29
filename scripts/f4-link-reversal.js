#!/usr/bin/env node
'use strict';

/**
 * F4 link reversal tool (link reversal procedure, steps 2–6).
 *
 * Read-only by default. `inventory` and `plan` never write. `apply` reverses
 * one booking at a time, in the fail-closed order of the procedure, and only
 * with every acknowledgement flag plus `--confirm <bookingId>`:
 *
 *   1. Blob CAS: marker -> quarantined / owner_reversal (booking withheld now).
 *   2. SQL: Booking.customerAccountId back to the owner it had before the
 *      link (null only when this operation wrote it, proven by its link
 *      audit), with a reversal audit event in the same transaction.
 *      Booking rows and audit events are never deleted.
 *   3. Blob CAS: customerAccountId / customerAccountLinkedAt back to their
 *      values before the link; the marker stays quarantined until review.
 *
 * The prior state comes from the marker's `prior` field, written when the
 * link operation started. Without it, or when the evidence disagrees, the
 * tool refuses (prior_state_unknown / sql_link_not_attributable): it never
 * guesses a legitimate earlier owner away.
 *   4. Revoke live sessions of that account that list the booking.
 *   5. Verify both stores and the portal authority, and audit the result.
 *
 * Every step re-reads and is idempotent, so an interrupted run is resumed by
 * running the same command again. A CAS conflict stops the run (no retries).
 * Nothing reassigns a booking to another account.
 *
 * Usage (operator machine; prints JSON to stdout, never contact data):
 *   node scripts/f4-link-reversal.js inventory --since <ISO> [--detail]
 *   node scripts/f4-link-reversal.js plan --booking <id> --account <id>
 *   node scripts/f4-link-reversal.js apply --booking <id> --account <id>
 *     --operator <name> --confirm <bookingId> --flag-confirmed-off
 *     --backup-confirmed --production-write-authorized
 * Env: NETLIFY_AUTH_TOKEN, NETLIFY_SITE_ID, DIRECT_URL (or DATABASE_URL).
 */

const { randomUUID } = require('node:crypto');

const repo = require('../netlify/lib/booking-repository');
const identity = require('../netlify/lib/appointment-booking-linkage');
const { isInternalBookingStoreKey } = require('../netlify/lib/booking-visibility');

const ACTOR_PREFIX = 'operator:f4-link-reversal';
const REVERSAL_REASON = 'owner_reversal';
const AUDIT_REVERSED = 'customer_account.booking_link_reversed';
const AUDIT_VERIFIED = 'customer_account.booking_link_reversal_verified';
const LINK_AUDIT = 'customer_account.booking_linked';

function fail(code, extra = {}) {
  const err = new Error(code);
  err.safeCode = code;
  Object.assign(err, extra);
  throw err;
}

const ownerOf = (raw) => {
  const id = String(raw?.customerAccountId ?? '').trim();
  return id || null;
};

async function sqlOwner(prisma, id) {
  const row = await prisma.booking.findUnique({ where: { id }, select: { customerAccountId: true } });
  return { exists: !!row, owner: row?.customerAccountId || null };
}

async function linkAudit(prisma, id) {
  const row = await prisma.auditEvent.findFirst({
    where: { bookingId: id, action: LINK_AUDIT },
    orderBy: { createdAt: 'desc' },
    select: { actor: true, detail: true, createdAt: true },
  });
  if (!row) return null;
  return {
    actor: row.actor,
    createdBookingRow: row.detail?.createdBookingRow === true,
    at: row.createdAt.toISOString(),
  };
}

function priorOf(marker) {
  const prior = marker && marker.prior;
  if (!prior || typeof prior !== 'object') return null;
  if (!['blobOwner', 'sqlOwner'].every((k) => Object.hasOwn(prior, k))) return null;
  return { blobOwner: prior.blobOwner || null, blobLinkedAt: prior.blobLinkedAt || null, sqlOwner: prior.sqlOwner || null };
}

/** The SQL owner was written by this link operation (its own audit, after the fence). */
async function sqlWriteAttributable(prisma, id, marker, accountId) {
  // Margin for clock skew between the function (queuedAt) and the database (createdAt).
  const since = new Date((Date.parse(marker.queuedAt || '') || 0) - 5 * 60_000);
  const rows = await prisma.auditEvent.findMany({
    where: { bookingId: id, action: LINK_AUDIT, createdAt: { gte: since } },
    select: { actor: true, detail: true },
  });
  return rows.some((r) => r.actor === marker.actor && r.detail?.customerAccountId === accountId);
}

function isOwnerReversal(marker) {
  return marker?.status === 'quarantined' && marker?.reason === REVERSAL_REASON;
}

/** Step 2 + 3: read-only inventory and classification of flag-era links. */
async function inventoryLinks({ listKeys, prisma, since }) {
  const sinceMs = Date.parse(since || '');
  if (!Number.isFinite(sinceMs)) fail('since_required');
  const keys = (await listKeys()).filter((key) => !isInternalBookingStoreKey(key)).sort();
  const entries = [];
  const counts = { scanned: 0, linkedSince: 0, pending: 0, quarantined: 0, ownerReversal: 0, keepCandidate: 0, review: 0 };
  for (const key of keys) {
    counts.scanned += 1;
    const current = await repo.getBookingRecord(key, { requireStrong: true });
    const marker = current.exists ? current.raw.accountLinkReconciliation : null;
    if (!marker || typeof marker !== 'object') continue;
    const queuedAt = Date.parse(marker.queuedAt || '');
    const status = String(marker.status || '');
    const inScope = status === 'pending' || status === 'quarantined'
      || (status === 'linked' && Number.isFinite(queuedAt) && queuedAt >= sinceMs);
    if (!inScope) continue;
    if (status === 'linked') counts.linkedSince += 1;
    else if (isOwnerReversal(marker)) counts.ownerReversal += 1;
    else counts[status] += 1;
    const blob = ownerOf(current.raw);
    const sql = await sqlOwner(prisma, key);
    const audit = await linkAudit(prisma, key);
    let classification = 'review';
    if (status === 'linked' && blob && blob === sql.owner && blob === marker.accountId
      && await identity.contactBelongsToAccount(prisma, current.raw, blob)) {
      classification = 'keep_candidate';
    }
    if (classification === 'keep_candidate') counts.keepCandidate += 1;
    else counts.review += 1;
    entries.push({
      bookingId: key,
      markerStatus: status,
      markerReason: marker.reason || null,
      markerAccountId: marker.accountId || null,
      queuedAt: marker.queuedAt || null,
      blobOwner: blob,
      sqlOwner: sql.owner,
      sqlRow: sql.exists,
      linkAudit: audit,
      classification,
    });
  }
  return { mode: 'inventory-read-only', since: new Date(sinceMs).toISOString(), counts, entries };
}

async function liveSessions({ sessionStore, listSessionKeys, accountId, bookingId, now = Date.now }) {
  if (!sessionStore || !listSessionKeys) return { checked: false, keys: [] };
  const keys = [];
  for (const sid of await listSessionKeys()) {
    const record = await sessionStore.get(sid, { type: 'json' }).catch(() => null);
    if (!record || record.revoked === true || record.revokedAt) continue;
    if (Number(record.exp) && Number(record.exp) < now()) continue;
    if (String(record.customerAccountId || '') !== accountId) continue;
    if (!Array.isArray(record.bookingIds) || !record.bookingIds.includes(bookingId)) continue;
    keys.push(sid);
  }
  return { checked: true, keys };
}

/** Read-only state of one booking against the reversal steps. */
async function planReversal({ prisma, bookingId, accountId, sessionStore, listSessionKeys, now }) {
  const id = String(bookingId || '').trim();
  const account = String(accountId || '').trim();
  if (!id || !account) fail('booking_and_account_required');
  const current = await repo.getBookingRecord(id, { requireStrong: true });
  if (!current.exists) fail('booking_not_found');
  const marker = current.raw.accountLinkReconciliation || null;
  const blob = ownerOf(current.raw);
  const sql = await sqlOwner(prisma, id);
  if ((blob && blob !== account) || (sql.owner && sql.owner !== account)) {
    fail('owned_by_other_account');
  }
  const inProgress = isOwnerReversal(marker) && marker.reversal?.accountId === account;
  if (!blob && !sql.owner && !inProgress) fail('not_linked_to_account');
  if (isOwnerReversal(marker) && !inProgress) fail('reversal_for_other_account');
  const prior = priorOf(marker);
  if (!prior) fail('prior_state_unknown');
  if ([prior.blobOwner, prior.sqlOwner].some((o) => o && o !== account)) fail('prior_owner_other_account');
  if (sql.owner === account && !prior.sqlOwner && !await sqlWriteAttributable(prisma, id, marker, account)) {
    fail('sql_link_not_attributable');
  }
  const sessions = await liveSessions({ sessionStore, listSessionKeys, accountId: account, bookingId: id, now });
  const audit = await linkAudit(prisma, id);
  const blobLinkedAt = current.raw.customerAccountLinkedAt || null;
  return {
    bookingId: id,
    accountId: account,
    bookingVersion: current.booking.bookingVersion,
    markerStatus: marker?.status || null,
    reversalId: inProgress ? marker.reversal.reversalId : null,
    createdBookingRow: audit ? audit.createdBookingRow : null,
    prior,
    steps: {
      quarantineMarker: !isOwnerReversal(marker),
      clearSqlOwner: sql.owner === account && !prior.sqlOwner,
      restoreBlobOwner: blob !== prior.blobOwner || blobLinkedAt !== (prior.blobOwner ? prior.blobLinkedAt : null),
      revokeSessions: sessions.keys.length,
    },
    sessionsChecked: sessions.checked,
  };
}

async function casWrite(id, mutate) {
  const current = await repo.getBookingRecord(id, { requireStrong: true });
  if (!current.exists || !current.storedEtag) fail('booking_unreadable');
  const next = mutate({ ...current.raw });
  const saved = await repo.commitBooking({
    bookingId: id,
    expectedBookingVersion: current.booking.bookingVersion,
    expectedEtag: current.storedEtag,
    nextAggregate: next,
    syncSlots: false,
    requireStrong: true,
  });
  if (!saved.ok) fail('blob_cas_conflict', { step: 'blob' });
  return saved;
}

/** Step 4–6 for one booking. Resumable; stops on the first conflict. */
async function applyReversal({
  prisma, bookingId, accountId, operator, confirm,
  sessionStore, listSessionKeys, now = Date.now,
}) {
  const op = String(operator || '').trim();
  if (!/^[a-z0-9._-]{2,40}$/i.test(op)) fail('operator_required');
  if (String(confirm || '') !== String(bookingId || '')) fail('confirm_must_equal_booking_id');
  const before = await planReversal({ prisma, bookingId, accountId, sessionStore, listSessionKeys, now });
  const id = before.bookingId;
  const account = before.accountId;
  const actor = `${ACTOR_PREFIX}:${op}`;
  const reversalId = before.reversalId || randomUUID();
  const done = [];

  // 1. Withhold first: every session loses the booking at this point.
  if (before.steps.quarantineMarker) {
    await casWrite(id, (raw) => ({
      ...raw,
      accountLinkReconciliation: {
        ...(raw.accountLinkReconciliation || {}),
        status: 'quarantined',
        reason: REVERSAL_REASON,
        reversal: { reversalId, accountId: account, operator: op, startedAt: new Date(now()).toISOString() },
      },
    }));
    done.push('marker_quarantined');
  }
  const fenced = await repo.getBookingRecord(id, { requireStrong: true });
  const fence = fenced.raw?.accountLinkReconciliation;
  if (!isOwnerReversal(fence) || fence.reversal?.reversalId !== reversalId) fail('fence_lost');

  // 2. SQL owner back to null, only where it still names this account.
  const sql = await sqlOwner(prisma, id);
  if (sql.owner && sql.owner !== account) fail('owned_by_other_account');
  if (sql.owner === account && !before.prior.sqlOwner) {
    const cleared = await prisma.$transaction(async (tx) => {
      const updated = await tx.booking.updateMany({
        where: { id, customerAccountId: account },
        data: { customerAccountId: null },
      });
      if (updated.count !== 1) return 0;
      await tx.auditEvent.create({
        data: {
          bookingId: id,
          actor,
          action: AUDIT_REVERSED,
          detail: { customerAccountId: account, reversalId, createdBookingRow: before.createdBookingRow === true, restoredSqlOwner: null },
        },
      });
      return 1;
    });
    if (cleared !== 1) fail('sql_conditional_update_missed', { step: 'sql' });
    done.push('sql_owner_cleared');
  }

  // 3. Blob owner back to its prior value; the marker stays quarantined.
  const { prior } = before;
  const afterSql = await repo.getBookingRecord(id, { requireStrong: true });
  const blobOwner = ownerOf(afterSql.raw);
  if (blobOwner && blobOwner !== account) fail('owned_by_other_account');
  const wantLinkedAt = prior.blobOwner ? prior.blobLinkedAt : null;
  if (blobOwner !== prior.blobOwner || (afterSql.raw.customerAccountLinkedAt || null) !== wantLinkedAt) {
    await casWrite(id, (raw) => {
      const next = { ...raw };
      delete next.customerAccountId;
      delete next.customerAccountLinkedAt;
      if (prior.blobOwner) {
        next.customerAccountId = prior.blobOwner;
        if (prior.blobLinkedAt) next.customerAccountLinkedAt = prior.blobLinkedAt;
      }
      next.accountLinkReconciliation = {
        ...raw.accountLinkReconciliation,
        reversal: { ...raw.accountLinkReconciliation.reversal, blobClearedAt: new Date(now()).toISOString() },
      };
      return next;
    });
    done.push(prior.blobOwner ? 'blob_owner_restored' : 'blob_owner_cleared');
  }

  // 4. Sessions of that account that list the booking.
  const sessions = await liveSessions({ sessionStore, listSessionKeys, accountId: account, bookingId: id, now });
  for (const sid of sessions.keys) {
    const record = await sessionStore.get(sid, { type: 'json' });
    const remainingMs = Math.max(60_000, (Number(record.exp) || now()) - now());
    await sessionStore.setJSON(sid, { ...record, revoked: true, revokedAt: new Date(now()).toISOString() }, { ttl: remainingMs });
  }
  if (sessions.keys.length) done.push('sessions_revoked');

  // 5. Verify, then audit the verified result.
  const verification = await verifyReversal({ prisma, bookingId: id, accountId: account, prior, sessionStore, listSessionKeys, now });
  if (!verification.ok) fail('verification_failed', { verification });
  await prisma.auditEvent.create({
    data: {
      bookingId: sql.exists ? id : null,
      actor,
      action: AUDIT_VERIFIED,
      detail: { customerAccountId: account, reversalId, sessionsRevoked: sessions.keys.length, steps: done, prior },
    },
  });
  return { mode: 'apply', bookingId: id, reversalId, steps: done, sessionsRevoked: sessions.keys.length, verification };
}

async function verifyReversal({ prisma, bookingId, accountId, prior, sessionStore, listSessionKeys, now }) {
  const current = await repo.getBookingRecord(bookingId, { requireStrong: true });
  const sql = await sqlOwner(prisma, bookingId);
  const ownership = await identity.verifiedOwnership(bookingId, { prisma });
  const sessions = await liveSessions({ sessionStore, listSessionKeys, accountId, bookingId, now });
  const checks = {
    blobOwnerRestored: ownerOf(current.raw) === prior.blobOwner
      && (current.raw?.customerAccountLinkedAt || null) === (prior.blobOwner ? prior.blobLinkedAt : null),
    sqlOwnerRestored: (sql.owner || null) === prior.sqlOwner,
    markerQuarantined: isOwnerReversal(current.raw?.accountLinkReconciliation),
    withheldFromAccount: !identity.ownershipAllows(accountId, ownership),
    noLiveSession: sessions.keys.length === 0,
  };
  return { ok: Object.values(checks).every(Boolean), checks, sessionsChecked: sessions.checked };
}

function parseArgs(argv) {
  const [command, ...rest] = argv;
  const args = { command };
  for (let i = 0; i < rest.length; i += 1) {
    const token = rest[i];
    if (!token.startsWith('--')) fail('bad_argument');
    const name = token.slice(2);
    const next = rest[i + 1];
    if (next === undefined || next.startsWith('--')) args[name] = true;
    else { args[name] = next; i += 1; }
  }
  return args;
}

const APPLY_ACKS = ['flag-confirmed-off', 'backup-confirmed', 'production-write-authorized'];

function assertApplyAllowed(args) {
  for (const ack of APPLY_ACKS) if (args[ack] !== true) fail(`missing_--${ack}`);
  if (!args.operator) fail('operator_required');
  if (!args.confirm) fail('confirm_must_equal_booking_id');
}

async function productionDeps() {
  const token = String(process.env.NETLIFY_AUTH_TOKEN || '').trim();
  const siteID = String(process.env.NETLIFY_SITE_ID || '').trim();
  const url = String(process.env.DIRECT_URL || process.env.DATABASE_URL || '').trim();
  if (!token || !siteID || !url) fail('env_missing');
  const { getStore } = require('../netlify/lib/guarded-blobs');
  const bookings = getStore({ name: 'cd1-bookings', siteID, token });
  const sessions = getStore({ name: 'cd1-customer-sessions', siteID, token });
  repo.setBookingStoreOverride(bookings);
  const { PrismaClient } = require('@prisma/client');
  const { PrismaPg } = require('@prisma/adapter-pg');
  const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: url, max: 2 }) });
  const listAll = async (store) => {
    const keys = [];
    for await (const page of store.list({ paginate: true })) for (const b of page.blobs || []) keys.push(String(b.key));
    return keys;
  };
  return {
    prisma,
    sessionStore: sessions,
    listKeys: () => listAll(bookings),
    listSessionKeys: () => listAll(sessions),
  };
}

async function main(argv = process.argv.slice(2), deps = null) {
  const args = parseArgs(argv);
  if (!['inventory', 'plan', 'apply'].includes(args.command)) fail('command_required');
  if (args.command === 'apply') assertApplyAllowed(args);
  const d = deps || await productionDeps();
  try {
    if (args.command === 'inventory') {
      const result = await inventoryLinks({ listKeys: d.listKeys, prisma: d.prisma, since: args.since });
      return args.detail === true ? result : { ...result, entries: undefined };
    }
    const common = {
      prisma: d.prisma, bookingId: args.booking, accountId: args.account,
      sessionStore: d.sessionStore, listSessionKeys: d.listSessionKeys,
    };
    if (args.command === 'plan') return { mode: 'plan-read-only', ...(await planReversal(common)) };
    return await applyReversal({ ...common, operator: args.operator, confirm: args.confirm });
  } finally {
    if (!deps) await d.prisma.$disconnect().catch(() => {});
  }
}

if (require.main === module) {
  main()
    .then((out) => console.log(JSON.stringify(out, null, 2)))
    .catch((err) => {
      console.error(JSON.stringify({ ok: false, error: err.safeCode || 'reversal_failed', step: err.step || null }));
      process.exitCode = 1;
    });
}

module.exports = {
  REVERSAL_REASON,
  AUDIT_REVERSED,
  AUDIT_VERIFIED,
  inventoryLinks,
  planReversal,
  applyReversal,
  verifyReversal,
  parseArgs,
  assertApplyAllowed,
  main,
};
