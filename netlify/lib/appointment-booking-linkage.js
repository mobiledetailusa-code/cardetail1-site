/**
 * Durable booking ↔ CustomerAccount linkage and server-authoritative resend
 * generations.
 *
 * Both operations mutate the authoritative booking aggregate, so they go
 * through the versioned repository (CAS + bookingVersion + eventLog) rather
 * than an unconditional Blob set. A booking already owned by a different
 * CustomerAccount is never reassigned.
 */

'use strict';

const { randomUUID } = require('node:crypto');
const { getBookingRecord, commitBooking } = require('./booking-repository');
const { patchBooking } = require('./ops-db');

const MAX_COMMIT_ATTEMPTS = 3;
/** Concurrent clicks inside this window share one resend generation. */
const RESEND_GENERATION_COOLDOWN_MS = 60_000;

const LINK_RESULT = {
  LINKED: 'linked',
  ALREADY_LINKED: 'already_linked',
  OWNED_BY_OTHER_ACCOUNT: 'owned_by_other_account',
  BOOKING_NOT_FOUND: 'booking_not_found',
  CONFLICT: 'conflict',
  INVALID_ARGS: 'invalid_args',
};

function accountIdOf(booking) {
  const raw = booking && booking.customerAccountId;
  const id = String(raw == null ? '' : raw).trim();
  return id || null;
}

/**
 * Link a booking to a CustomerAccount in the Blob aggregate.
 *
 * Idempotent: re-linking to the same account performs no write. Fails closed
 * when the booking already belongs to a different account.
 */
async function linkBookingToAccountDurably({
  bookingId,
  customerAccountId,
  actor = 'system:appointment-access',
  prisma,
} = {}) {
  const id = String(bookingId || '').trim();
  const accountId = String(customerAccountId || '').trim();
  if (!id || !accountId) {
    return { ok: false, result: LINK_RESULT.INVALID_ARGS };
  }

  if (identityLinkEnabled()) return executeAccountLink(id, accountId, { actor, prisma });

  for (let attempt = 0; attempt < MAX_COMMIT_ATTEMPTS; attempt += 1) {
    const current = await getBookingRecord(id);
    if (!current.exists || !current.booking) {
      return { ok: false, result: LINK_RESULT.BOOKING_NOT_FOUND };
    }

    const existing = accountIdOf(current.booking);
    if (existing === accountId) {
      return { ok: true, result: LINK_RESULT.ALREADY_LINKED, booking: current.booking };
    }
    if (existing) {
      return {
        ok: false,
        result: LINK_RESULT.OWNED_BY_OTHER_ACCOUNT,
        booking: current.booking,
      };
    }

    const committed = await patchBooking(
      id,
      {
        customerAccountId: accountId,
        customerAccountLinkedAt: new Date().toISOString(),
      },
      {
        actor,
        action: 'customer_account.booking_linked',
        at: new Date().toISOString(),
        detail: { customerAccountId: accountId },
      }
    );
    if (committed) {
      return { ok: true, result: LINK_RESULT.LINKED, booking: committed };
    }
    // Lost the CAS race — re-read and re-classify.
  }

  return { ok: false, result: LINK_RESULT.CONFLICT };
}

/**
 * Allocate the resend generation for a booking.
 *
 * Requests inside the cooldown reuse the current generation so concurrent
 * clicks collapse to a single delivery, while a later legitimate resend gets a
 * fresh generation that no terminal ledger entry can suppress.
 */
async function allocateResendGeneration({
  bookingId,
  cooldownMs = RESEND_GENERATION_COOLDOWN_MS,
  now = Date.now(),
} = {}) {
  const id = String(bookingId || '').trim();
  if (!id) return { ok: false, error: 'invalid_args', generation: null };

  for (let attempt = 0; attempt < MAX_COMMIT_ATTEMPTS; attempt += 1) {
    const current = await getBookingRecord(id);
    if (!current.exists || !current.booking) {
      return { ok: false, error: 'booking_not_found', generation: null };
    }

    const booking = current.booking;
    const generation = Math.max(0, Math.floor(Number(booking.appointmentAccessResendGeneration) || 0));
    const lastAt = Date.parse(booking.appointmentAccessResendRequestedAt || '');
    const withinCooldown = generation > 0
      && Number.isFinite(lastAt)
      && now - lastAt < cooldownMs;

    if (withinCooldown) {
      return { ok: true, generation, reused: true, booking };
    }

    const nextGeneration = generation + 1;
    const committed = await patchBooking(
      id,
      {
        appointmentAccessResendGeneration: nextGeneration,
        appointmentAccessResendRequestedAt: new Date(now).toISOString(),
      },
      {
        actor: 'system:appointment-access',
        action: 'appointment_access.resend_requested',
        at: new Date(now).toISOString(),
        detail: { resendGeneration: nextGeneration },
      }
    );
    if (committed) {
      return { ok: true, generation: nextGeneration, reused: false, booking: committed };
    }
    // Lost the CAS race — another click may have already allocated a generation.
  }

  return { ok: false, error: 'conflict', generation: null };
}

function identityLinkEnabled(env = process.env) {
  return env.CD1_CONFLICT_SAFE_ACCOUNT_LINK === 'true';
}

function accountLinkBlocked(booking) {
  return ['pending', 'quarantined'].includes(booking?.accountLinkReconciliation?.status);
}

async function readRowOwner(prisma, id) {
  const row = await prisma.booking.findUnique({ where: { id }, select: { customerAccountId: true } });
  return accountIdOf(row);
}

// The ownership rules, shared by the single and the batched read so they cannot drift.
// First half: what the Blob record and its Postgres row decide on their own.
function ownershipPrecheck(current, postgresOwner) {
  const blobOwner = accountIdOf(current.raw);
  if (!current.exists) return { done: { ok: false, reason: 'missing' } };
  const marker = current.raw.accountLinkReconciliation;
  if (accountLinkBlocked(current.raw) || (blobOwner && postgresOwner && blobOwner !== postgresOwner)
    || (marker?.status === 'linked' && (!blobOwner || blobOwner !== postgresOwner || blobOwner !== marker.accountId))) {
    return { done: { ok: false, reason: 'restricted' } };
  }
  return { blobOwner, owner: blobOwner || postgresOwner };
}

// Second half: the owning account's status, read only when there is an owner.
function ownershipFinish(current, pre, postgresOwner, accountStatus) {
  const { blobOwner, owner } = pre;
  if (owner) {
    if (accountStatus !== 'active') return { ok: false, reason: 'restricted' };
    if (blobOwner !== postgresOwner) {
      // A signed appointment link can start reconciliation of a legacy link.
      // Portal projections and general authorization must deny meanwhile.
      return { ok: false, reason: 'one_sided', booking: current.booking, owner };
    }
  }
  return { ok: true, booking: current.booking, raw: current.raw, owner };
}

async function verifiedOwnership(id, { prisma = require('./prisma').tryGetPrisma() } = {}) {
  try {
    if (!prisma) return { ok: false, reason: 'unavailable' };
    const [current, postgresOwner] = await Promise.all([
      getBookingRecord(id, { requireStrong: true }), readRowOwner(prisma, id),
    ]);
    const pre = ownershipPrecheck(current, postgresOwner);
    if (pre.done) return pre.done;
    let status = null;
    if (pre.owner) {
      const account = await prisma.customerAccount.findUnique({ where: { id: pre.owner }, select: { status: true } });
      status = account?.status;
    }
    return ownershipFinish(current, pre, postgresOwner, status);
  } catch { return { ok: false, reason: 'unavailable' }; }
}

/**
 * verifiedOwnership for several ids with the same rules and the same reads:
 * every id still gets its own strong Blob read, issued together with the
 * Postgres row read exactly as in the single version, but the rows and the
 * account statuses come from one query each instead of one per id.
 * A failed read makes only the ids that depended on it 'unavailable'.
 */
async function verifiedOwnershipMany(ids, { prisma = require('./prisma').tryGetPrisma() } = {}) {
  const out = new Map();
  const unique = [...new Set((ids || []).filter(Boolean))];
  const unavailable = () => ({ ok: false, reason: 'unavailable' });
  if (!unique.length) return out;
  if (!prisma) {
    for (const id of unique) out.set(id, unavailable());
    return out;
  }
  try {
    const [reads, rows] = await Promise.all([
      Promise.all(unique.map((id) => getBookingRecord(id, { requireStrong: true })
        .then((current) => ({ current }), () => ({ failed: true })))),
      prisma.booking.findMany({ where: { id: { in: unique } }, select: { id: true, customerAccountId: true } })
        .then((found) => ({ found }), () => ({ failed: true })),
    ]);
    const rowOwner = rows.failed ? null : new Map(rows.found.map((row) => [row.id, accountIdOf(row)]));
    const waiting = [];
    unique.forEach((id, i) => {
      if (reads[i].failed || rows.failed) { out.set(id, unavailable()); return; }
      const postgresOwner = rowOwner.get(id) || null;
      const pre = ownershipPrecheck(reads[i].current, postgresOwner);
      if (pre.done) { out.set(id, pre.done); return; }
      waiting.push({ id, current: reads[i].current, pre, postgresOwner });
    });
    const owners = [...new Set(waiting.map((w) => w.pre.owner).filter(Boolean))];
    let statusOf = new Map();
    let statusFailed = false;
    if (owners.length) {
      try {
        const accounts = await prisma.customerAccount.findMany({ where: { id: { in: owners } }, select: { id: true, status: true } });
        statusOf = new Map(accounts.map((account) => [account.id, account.status]));
      } catch { statusFailed = true; }
    }
    for (const w of waiting) {
      if (w.pre.owner && statusFailed) { out.set(w.id, unavailable()); continue; }
      out.set(w.id, ownershipFinish(w.current, w.pre, w.postgresOwner, w.pre.owner ? statusOf.get(w.pre.owner) : null));
    }
  } catch {
    for (const id of unique) if (!out.has(id)) out.set(id, unavailable());
  }
  return out;
}

function ownershipAllows(sessionAccountId, ownership) {
  if (!ownership.ok) return false;
  return !ownership.owner || ownership.owner === String(sessionAccountId || '').trim();
}

async function contactBelongsToAccount(prisma, booking, accountId) {
  const service = require('./customer-account-service');
  const normalizedEmail = service.normalizeEmail(booking.email);
  const normalizedPhone = service.normalizePhone(booking.phone || booking.customerPhone);
  if (!normalizedEmail || !normalizedPhone) return false;
  const matches = await service.findAccountsByContact(prisma, { normalizedEmail, normalizedPhone });
  const match = matches[0];
  return matches.length === 1 && match.account.id === accountId && match.account.status === 'active'
    && match.profile.normalizedEmail === normalizedEmail && match.profile.normalizedPhone === normalizedPhone;
}

async function saveAccountLink(id, current, marker, extra = {}, signal) {
  if (!current.storedEtag) return { ok: false };
  return commitBooking({
    bookingId: id, expectedBookingVersion: current.booking.bookingVersion, expectedEtag: current.storedEtag,
    nextAggregate: { ...current.raw, ...extra, accountLinkReconciliation: marker },
    syncSlots: false, requireStrong: true, signal,
  });
}

const linkPending = () => ({ ok: false, result: 'link_pending' });
const linkRefused = () => ({ ok: false, result: LINK_RESULT.OWNED_BY_OTHER_ACCOUNT });

async function executeAccountLink(id, accountId, { actor, prisma, operationId, resumeSqlOnly = false, signal } = {}) {
  prisma ||= require('./prisma').tryGetPrisma();
  if (!prisma) return linkPending();
  try {
    signal?.throwIfAborted();
    let current = await getBookingRecord(id, { requireStrong: true });
    const { isVisibleSubmittedBooking } = require('./booking-visibility');
    if (!current.exists || !isVisibleSubmittedBooking(current.raw)) {
      return { ok: false, result: LINK_RESULT.BOOKING_NOT_FOUND };
    }
    let marker = current.raw.accountLinkReconciliation;
    if (operationId && (marker?.operationId !== operationId || marker.status !== 'pending')) return linkPending();
    if (marker?.status === 'quarantined' || (marker?.status === 'pending' && marker.accountId !== accountId)) return linkRefused();
    const postgresOwner = await readRowOwner(prisma, id);
    const blobOwner = accountIdOf(current.raw);
    const conflicts = (blobOwner && blobOwner !== accountId) || (postgresOwner && postgresOwner !== accountId);
    if (conflicts) {
      if (marker?.status === 'pending' && marker.accountId === accountId) {
        const saved = await saveAccountLink(id, current, { ...marker, status: 'quarantined', reason: 'ownership_conflict' }, {}, signal);
        if (!saved.ok) return linkPending();
      }
      return linkRefused();
    }
    if (blobOwner === accountId && postgresOwner === accountId && marker?.status !== 'pending') {
      const account = await prisma.customerAccount.findUnique({ where: { id: accountId }, select: { status: true } });
      return account?.status === 'active' ? { ok: true, result: LINK_RESULT.ALREADY_LINKED, booking: current.booking } : linkRefused();
    }
    if (resumeSqlOnly && postgresOwner !== accountId) return linkPending();
    if (!await contactBelongsToAccount(prisma, current.raw, accountId)) {
      if (marker?.status === 'pending') {
        const saved = await saveAccountLink(id, current, { ...marker, status: 'quarantined', reason: 'identity_unverified' }, {}, signal);
        if (!saved.ok) return linkPending();
      }
      return linkRefused();
    }
    if (marker?.status !== 'pending') {
      // `prior` is the owner state this operation starts from (each side is
      // null or this account), so an owner reversal can restore it exactly.
      marker = {
        operationId: randomUUID(), accountId, actor, status: 'pending', queuedAt: new Date().toISOString(),
        prior: { blobOwner, blobLinkedAt: current.raw.customerAccountLinkedAt || null, sqlOwner: postgresOwner },
      };
      if (!(await saveAccountLink(id, current, marker, {}, signal)).ok) return linkPending();
    }

    // The operation fence must be strongly visible before linking the SQL row.
    current = await getBookingRecord(id, { requireStrong: true });
    if (current.raw?.accountLinkReconciliation?.operationId !== marker.operationId
      || current.raw.accountLinkReconciliation.status !== 'pending') return linkPending();
    if ((accountIdOf(current.raw) && accountIdOf(current.raw) !== accountId)
      || !await contactBelongsToAccount(prisma, current.raw, accountId)) {
      await saveAccountLink(id, current, { ...marker, status: 'quarantined', reason: 'precondition_changed' }, {}, signal);
      return linkRefused();
    }

    const { writeBookingAccountRow } = require('./customer-account-service');
    signal?.throwIfAborted();
    const linked = !resumeSqlOnly && await writeBookingAccountRow(prisma, { bookingId: id, customerAccountId: accountId, actor, signal });
    const owner = await readRowOwner(prisma, id);
    if (linked?.error === 'already_linked_other' || (owner && owner !== accountId)) {
      await saveAccountLink(id, current, { ...marker, status: 'quarantined', reason: 'ownership_conflict' }, {}, signal);
      return linkRefused();
    }
    if (owner !== accountId) return linkPending();

    current = await getBookingRecord(id, { requireStrong: true });
    if (current.raw?.accountLinkReconciliation?.operationId !== marker.operationId) return linkPending();
    if (current.raw.accountLinkReconciliation.status === 'linked' && accountIdOf(current.raw) === accountId) {
      return { ok: true, result: LINK_RESULT.ALREADY_LINKED, booking: current.booking };
    }
    if (current.raw.accountLinkReconciliation.status !== 'pending') return linkRefused();
    if ((accountIdOf(current.raw) && accountIdOf(current.raw) !== accountId)
      || !await contactBelongsToAccount(prisma, current.raw, accountId)) {
      await saveAccountLink(id, current, { ...marker, status: 'quarantined', reason: 'precondition_changed' }, {}, signal);
      return linkRefused();
    }
    const saved = await saveAccountLink(id, current, { ...marker, status: 'linked' }, {
      customerAccountId: accountId, customerAccountLinkedAt: new Date().toISOString(),
    }, signal);
    if (!saved.ok) return linkPending();
    const verified = await verifiedOwnership(id, { prisma });
    if (!verified.ok || verified.owner !== accountId || accountIdOf(verified.booking) !== accountId
      || await readRowOwner(prisma, id) !== accountId) return linkPending();
    return { ok: true, result: LINK_RESULT.LINKED, booking: verified.booking };
  } catch { return linkPending(); }
}

async function reconcileAccountLink(id, marker, { prisma, signal } = {}) {
  // With assisted writes OFF, recovery can finish the already-authorized
  // Blob half only. It cannot create or link a PostgreSQL booking.
  const resumeSqlOnly = marker.actor === 'system:crm-assisted-booking'
    && !require('./crm-assisted-booking').assistedBookingEnabled();
  return executeAccountLink(id, marker.accountId, { ...marker, prisma, signal, resumeSqlOnly });
}

module.exports = {
  identityLinkEnabled,
  contactBelongsToAccount,
  accountLinkBlocked,
  verifiedOwnership,
  verifiedOwnershipMany,
  ownershipAllows,
  reconcileAccountLink,
  LINK_RESULT,
  RESEND_GENERATION_COOLDOWN_MS,
  linkBookingToAccountDurably,
  allocateResendGeneration,
};
