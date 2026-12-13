/**
 * Dual-write / read-fallback for BookingRecord in Prisma Postgres.
 *
 * Safety rules:
 * - Netlify Blobs remain authoritative for CAS / checkout.
 * - Mirror failures never throw to callers (fail-open).
 * - Drafts are never mirrored (checkout SetupIntent / draftSaveToken stay Blob-only).
 * - Disable with PRISMA_BOOKING_MIRROR=0 or missing DATABASE_URL.
 * - Disable Prisma read fallback with PRISMA_BOOKING_READ=0.
 */

const { createHash } = require('node:crypto');
const { tryGetPrisma, prismaConfigured } = require('./prisma');

function mirrorEnabled() {
  if (!prismaConfigured()) return false;
  if (process.env.PRISMA_BOOKING_MIRROR === '0' || process.env.PRISMA_BOOKING_MIRROR === 'false') {
    return false;
  }
  return true;
}

function readFallbackEnabled() {
  if (!mirrorEnabled()) return false;
  if (process.env.PRISMA_BOOKING_READ === '0' || process.env.PRISMA_BOOKING_READ === 'false') {
    return false;
  }
  return true;
}

function isDraftBooking(booking) {
  if (!booking || typeof booking !== 'object') return true;
  if (booking.isDraft === true) return true;
  if (String(booking.kind || '').toLowerCase() === 'draft') return true;
  return false;
}

function durableMirrorEnabled(env = process.env) {
  return env.CD1_DURABLE_BOOKING_MIRROR === 'true';
}

function mirrorPayload(booking) {
  const { mirrorReconciliation, accountLinkReconciliation, __etag, _etag, ...payload } = booking;
  return payload;
}

function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value).sort().map((key) => [key, canonical(value[key])]));
  }
  return value;
}

function mirrorDigest(booking) {
  const payload = JSON.parse(JSON.stringify(mirrorPayload(booking)));
  return createHash('sha256').update(JSON.stringify(canonical(payload))).digest('hex');
}

function prepareBookingMirror(booking) {
  if (!durableMirrorEnabled() || isDraftBooking(booking)) return booking;
  return { ...booking, mirrorReconciliation: {
    status: 'pending', version: booking.bookingVersion, digest: mirrorDigest(booking),
  } };
}

function toMirrorRow(booking) {
  const id = String(booking?.id || booking?.bookingId || '').trim();
  if (!id) return null;
  return {
    id,
    bookingVersion: Math.max(0, Math.round(Number(booking.bookingVersion) || 0)),
    quoteVersion: Math.max(
      0,
      Math.round(Number(booking.quoteVersion != null
        ? booking.quoteVersion
        : booking.quote?.quoteVersion) || 0)
    ),
    schemaVersion: Math.max(1, Math.round(Number(booking.schemaVersion) || 1)),
    kind: String(booking.kind || 'booking'),
    jobStatus: booking.jobStatus != null ? String(booking.jobStatus) : null,
    paymentWorkflowStatus: booking.paymentWorkflowStatus != null
      ? String(booking.paymentWorkflowStatus)
      : null,
    paymentStatus: booking.paymentStatus != null ? String(booking.paymentStatus) : null,
    phone: booking.phone || booking.customerPhone || null,
    email: booking.email || null,
    preferredDate: booking.preferredDate || booking.confirmedDate || null,
    payload: mirrorPayload(booking),
  };
}

/**
 * Upsert submitted booking into Prisma. Never throws.
 * @returns {Promise<{ ok: boolean, skipped?: boolean, error?: string }>}
 */
async function upsertBookingMirror(booking, opts = {}) {
  if (!mirrorEnabled()) return { ok: false, skipped: true, reason: 'mirror_disabled' };
  if (isDraftBooking(booking)) return { ok: false, skipped: true, reason: 'draft' };
  const row = toMirrorRow(booking);
  if (!row) return { ok: false, skipped: true, reason: 'missing_id' };
  const prisma = opts.prisma || tryGetPrisma();
  if (!prisma) return { ok: false, skipped: true, reason: 'no_client' };
  const { id, ...data } = row;
  const where = { id };
  try {
    await prisma.bookingRecord.updateMany({ where: { id, bookingVersion: { lt: row.bookingVersion } }, data });
    let stored = await prisma.bookingRecord.findUnique({ where });
    if (!stored) {
      try { await prisma.bookingRecord.create({ data: row }); }
      catch (err) { if (err?.code !== 'P2002') throw err; }
      stored = await prisma.bookingRecord.findUnique({ where });
      // A lower version may have won the concurrent insert.
      if (stored?.bookingVersion < row.bookingVersion) {
        await prisma.bookingRecord.updateMany({ where: { id, bookingVersion: { lt: row.bookingVersion } }, data });
        stored = await prisma.bookingRecord.findUnique({ where });
      }
    }
    if (stored?.bookingVersion > row.bookingVersion) return { ok: false, reason: 'newer_mirror' };
    if (stored?.bookingVersion !== row.bookingVersion || !stored.payload) return { ok: false, reason: 'mirror_not_verified' };
    if (mirrorDigest(stored.payload) !== mirrorDigest(row.payload)) return { ok: false, reason: 'same_version_conflict' };
    return { ok: true };
  } catch {
    console.warn('[booking-prisma-mirror] upsert_failed');
    return { ok: false, reason: 'postgres_unavailable' };
  }
}

/**
 * Fire-and-forget safe mirror (does not reject).
 */
function scheduleBookingMirror(booking) {
  if (durableMirrorEnabled()) return;
  Promise.resolve()
    .then(() => upsertBookingMirror(booking))
    .catch(() => {});
}

/**
 * Read booking payload from Prisma. Returns null on any miss/error.
 */
async function readBookingMirror(bookingId) {
  try {
    if (!readFallbackEnabled()) return null;
    const id = String(bookingId || '').trim();
    if (!id) return null;
    const prisma = tryGetPrisma();
    if (!prisma) return null;
    const row = await prisma.bookingRecord.findUnique({ where: { id } });
    if (!row || row.payload == null) return null;
    if (typeof row.payload === 'object') return row.payload;
    return null;
  } catch (err) {
    const message = err && err.message ? err.message : String(err);
    console.warn('[booking-prisma-mirror] read_failed', message);
    return null;
  }
}

/**
 * Batch form of readBookingMirror — one indexed query instead of one round trip
 * per id. Returns an empty Map on any miss/error, same fail-open contract.
 *
 * @returns {Promise<Map<string, object>>} keyed by the id as stored
 */
async function readBookingMirrors(bookingIds) {
  const out = new Map();
  try {
    if (!readFallbackEnabled()) return out;
    const ids = [...new Set((bookingIds || []).map((id) => String(id || '').trim()).filter(Boolean))];
    if (!ids.length) return out;
    const prisma = tryGetPrisma();
    if (!prisma) return out;
    const rows = await prisma.bookingRecord.findMany({ where: { id: { in: ids } } });
    for (const row of rows || []) {
      if (row && row.payload && typeof row.payload === 'object') out.set(row.id, row.payload);
    }
    return out;
  } catch (err) {
    const message = err && err.message ? err.message : String(err);
    console.warn('[booking-prisma-mirror] batch_read_failed', message);
    return out;
  }
}

/**
 * Admin list path: one Postgres query instead of hydrating every cd1-bookings
 * blob. Fail-open to [] so callers keep the Blob list as authority.
 *
 * @returns {Promise<object[]>}
 */
async function listBookingMirrors() {
  const out = [];
  try {
    if (!readFallbackEnabled()) return out;
    const prisma = tryGetPrisma();
    if (!prisma) return out;
    const rows = await prisma.bookingRecord.findMany({
      where: { NOT: { kind: 'draft' } },
      orderBy: { updatedAt: 'desc' },
    });
    for (const row of rows || []) {
      const payload = row && row.payload;
      if (!payload || typeof payload !== 'object') continue;
      if (isDraftBooking(payload)) continue;
      if (!payload.id && !payload.bookingId) payload.id = row.id;
      out.push(payload);
    }
    return out;
  } catch (err) {
    const message = err && err.message ? err.message : String(err);
    console.warn('[booking-prisma-mirror] list_failed', message);
    return [];
  }
}

async function reconcileMirrorRecord(store, key, { data, etag }, opts) {
  const marker = data?.mirrorReconciliation;
  if (!marker || isDraftBooking(data)) return 'skipped';
  if (require('./slot-index').reconciliationIsOpen(data)) return 'retry';
  if (marker.status === 'conflict') return 'conflict';
  if (!etag) throw new Error('missing_etag');
  const sameSnapshot = marker.version === data.bookingVersion && marker.digest === mirrorDigest(data);
  const result = sameSnapshot ? await upsertBookingMirror(data, opts) : { ok: false, reason: 'source_changed_without_version' };
  const next = { ...data };
  if (result.ok) {
    delete next.mirrorReconciliation;
  } else {
    const error = result.reason || 'mirror_not_verified';
    const conflict = ['source_changed_without_version', 'newer_mirror', 'same_version_conflict'].includes(error);
    const status = conflict ? 'conflict' : 'retry';
    if (marker.status === status && marker.error === error) return status;
    next.mirrorReconciliation = { ...marker, status, error, failedAt: new Date().toISOString() };
  }
  const written = await store.setJSON(key, next, { onlyIfMatch: etag });
  if (written?.modified === false) return 'retry';
  return next.mirrorReconciliation?.status || 'synced';
}

// The cursor schedules reads. Work stays durable in the booking CAS.
async function sweepBookingReconciliation({ batchSize = 40, prisma, cursorStore } = {}) {
  const mirrorOn = durableMirrorEnabled();
  const identity = require('./appointment-booking-linkage');
  const identityOn = identity.identityLinkEnabled?.() === true;
  if (!mirrorOn && !identityOn) return null;
  const { getStore } = require('./booking-repository');
  const { blobsStore, readJsonStrong } = require('./tech-security');
  const { listBlobKeysStrict } = require('./ops-db');
  const { isInternalBookingStoreKey } = require('./booking-visibility');
  const cursorKey = 'booking-reconciliation-cursor';
  const summary = { scanned: 0, synced: 0, retry: 0, conflict: 0, identityPending: 0, failed: 0 };
  try {
    const [store, cursors] = await Promise.all([getStore(), cursorStore || blobsStore('cd1-ops-settings')]);
    const cursor = await readJsonStrong(cursors, cursorKey);
    const listing = await listBlobKeysStrict(store, { maxKeys: Infinity, maxPages: Infinity });
    if (listing.truncated) throw new Error('booking_listing_incomplete');
    const keys = [...new Set(listing.blobs.map((b) => b.key))].filter((key) => key && !isInternalBookingStoreKey(key)).sort();
    const after = keys.filter((key) => key > (cursor.data?.lastKey || ''));
    const batch = (after.length ? after : keys).slice(0, batchSize);
    for (let i = 0; i < batch.length; i += 4) {
      await Promise.all(batch.slice(i, i + 4).map(async (key) => {
        try {
          const record = await readJsonStrong(store, key);
          summary.scanned++;
          if (identityOn && record.data?.accountLinkReconciliation?.status === 'quarantined') summary.conflict++;
          if (identityOn && record.data?.accountLinkReconciliation?.status === 'pending') {
            const linked = await identity.reconcileAccountLink(key, record.data.accountLinkReconciliation, { prisma });
            if (!linked.ok) summary.identityPending++;
            return;
          }
          if (mirrorOn && record.data?.mirrorReconciliation) {
            const state = await reconcileMirrorRecord(store, key, record, { prisma });
            if (state !== 'skipped') summary[state]++;
          }
        } catch { summary.failed++; }
      }));
    }
    if (cursor.data && !cursor.etag) throw new Error('missing_cursor_etag');
    await cursors.setJSON(cursorKey, { lastKey: batch.at(-1) || '' },
      cursor.etag ? { onlyIfMatch: cursor.etag } : { onlyIfNew: true });
  } catch { summary.failed++; }
  return summary;
}

module.exports = {
  durableMirrorEnabled,
  prepareBookingMirror,
  mirrorDigest,
  reconcileMirrorRecord,
  sweepBookingReconciliation,
  mirrorEnabled,
  readFallbackEnabled,
  isDraftBooking,
  toMirrorRow,
  upsertBookingMirror,
  scheduleBookingMirror,
  readBookingMirror,
  readBookingMirrors,
  listBookingMirrors,
};
