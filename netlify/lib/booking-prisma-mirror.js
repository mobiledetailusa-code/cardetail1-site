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
    queuedAt: booking.mirrorReconciliation?.queuedAt || new Date().toISOString(),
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
    opts.signal?.throwIfAborted();
    await prisma.bookingRecord.updateMany({ where: { id, bookingVersion: { lt: row.bookingVersion } }, data });
    let stored = await prisma.bookingRecord.findUnique({ where });
    if (!stored) {
      opts.signal?.throwIfAborted();
      try { await prisma.bookingRecord.create({ data: row }); }
      catch (err) { if (err?.code !== 'P2002') throw err; }
      stored = await prisma.bookingRecord.findUnique({ where });
      // A lower version may have won the concurrent insert.
      if (stored?.bookingVersion < row.bookingVersion) {
        opts.signal?.throwIfAborted();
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
  opts?.signal?.throwIfAborted();
  const written = await store.setJSON(key, next, { onlyIfMatch: etag });
  if (written?.modified === false) return 'retry';
  return next.mirrorReconciliation?.status || 'synced';
}

const RECONCILIATION_BUDGET_MS = 4_000;
const RETRY_DELAY_MS = 10 * 60_000;
const RETRY_LIMIT = 40;
const CURSOR_KEY = 'booking-reconciliation-cursor';
// Groups start only while elapsed + 1.5 x the slowest group fits this share of the hard budget.
const BUDGET_SOFT_SHARE = 0.8;
// Unchanged keys still re-verified per tick once ETags are known (full verification ~16 h at 500 keys).
const SLOW_PASS_QUOTA = 8;

// Candidate listing is deliberately capped. Hitting it alerts rather than
// silently wrapping a prefix and starving later bookings.
async function sweepBookingReconciliation({ batchSize = 40, prisma, cursorStore,
  budgetMs = RECONCILIATION_BUDGET_MS, now = Date.now } = {}) {
  const mirrorOn = durableMirrorEnabled();
  const identity = require('./appointment-booking-linkage');
  const identityOn = identity.identityLinkEnabled();
  if (!mirrorOn && !identityOn) return null;
  const limit = Math.max(1, Math.min(40, batchSize));
  const started = now();
  const summary = { scanned: 0, synced: 0, retry: 0, conflict: 0, identityPending: 0, failed: 0,
    retryQueue: 0, retryOverflow: 0, oldestPendingMs: 0, maxRetryWaitMs: 0, limited: false, timedOut: false,
    // Healthy early stop: the next group would not fit the remaining budget. Progress was saved.
    budgetExhausted: false, noProgress: false, changed: 0, groups: 0, readP50Ms: 0, readP95Ms: 0 };
  const readMs = [];
  const controller = new AbortController();
  const { signal } = controller;
  const { getStore } = require('./booking-repository');
  const { blobsStore, readJsonStrong } = require('./tech-security');
  const { listBlobKeysStrict } = require('./ops-db');
  const { isInternalBookingStoreKey } = require('./booking-visibility');
  let pendingWork = 0;
  const finish = () => {
    const sorted = [...readMs].sort((a, b) => a - b);
    const at = (p) => (sorted.length ? Math.round(sorted[Math.min(sorted.length - 1, Math.ceil(p * sorted.length) - 1)]) : 0);
    summary.readP50Ms = at(0.5);
    summary.readP95Ms = at(0.95);
    // Work was available but nothing was read: a real failure, never a healthy budget stop.
    summary.noProgress = pendingWork > 0 && summary.scanned === 0;
    return { ...summary, elapsedMs: now() - started };
  };
  const work = async () => {
    const [store, cursors] = await Promise.all([getStore(), cursorStore || blobsStore('cd1-ops-settings')]);
    let cursor = await readJsonStrong(cursors, CURSOR_KEY);
    if (cursor.data && !cursor.etag) throw new Error('missing_cursor_etag');
    let lastKey = cursor.data?.lastKey || '';
    const retry = new Map((cursor.data?.retry || []).slice(0, RETRY_LIMIT).map((item) => [item.key, item]));
    const tick = now();
    const order = (a, b) => a.dueAt - b.dueAt || a.key.localeCompare(b.key);
    const due = [...retry.values()].filter((item) => item.dueAt <= tick).sort(order).slice(0, Math.min(8, Math.max(1, Math.floor(limit / 2))));
    signal.throwIfAborted();
    const listing = await listBlobKeysStrict(store, { maxKeys: 1500, maxPages: 3, requirePagination: true, signal });
    summary.limited = listing.truncated;
    const dueIds = new Set(due.map((item) => item.key));
    const keys = listing.truncated ? [] : [...new Set(listing.blobs.map((blob) => blob.key))]
      .filter((key) => key && !isInternalBookingStoreKey(key)).sort();
    // Change detection: the listing carries each record's ETag. A key whose ETag differs from the
    // one recorded after its last clean pass changed (new marker, new write) and is read first, so a
    // fresh marker is reconciled on the next tick instead of after a full slow pass. The slow pass
    // still verifies every key, with a smaller quota once ETags are known. Without ETags (or after
    // cursor loss) the sweep falls back to the full ordered scan. Reconciliation itself still uses
    // the strong read and its own ETag, so CAS and versioning are unchanged.
    const listedEtag = new Map(listing.blobs.map((blob) => [blob.key, blob.etag]));
    const seen = new Map(Object.entries(cursor.data?.seen || {}));
    const etagsKnown = keys.length > 0 && keys.every((key) => typeof listedEtag.get(key) === 'string' && listedEtag.get(key));
    const changed = etagsKnown && seen.size
      // Records that changed since their clean pass first, then keys not yet seen (seeding).
      ? [...keys.filter((key) => seen.has(key) && seen.get(key) !== listedEtag.get(key) && !dueIds.has(key)),
        ...keys.filter((key) => !seen.has(key) && !dueIds.has(key))].slice(0, limit - due.length)
      : [];
    summary.changed = changed.length;
    const changedIds = new Set(changed);
    const slowQuota = etagsKnown && seen.size ? Math.min(SLOW_PASS_QUOTA, limit - due.length - changed.length) : limit - due.length - changed.length;
    const after = keys.filter((key) => key > lastKey);
    const scan = (after.length ? after : keys).filter((key) => !dueIds.has(key) && !changedIds.has(key)).slice(0, Math.max(0, slowQuota));
    const batch = [...due.map(({ key }) => ({ key, priority: true })), ...changed.map((key) => ({ key, changed: true })),
      ...scan.map((key) => ({ key }))];
    pendingWork = batch.length;
    let slowestGroupMs = 0;
    for (let i = 0; i < batch.length; i += 4) {
      signal.throwIfAborted();
      // Stop before a group that would not fit: a healthy, resumable end instead of an abort.
      if (summary.groups > 0 && now() - started + slowestGroupMs * 1.5 > budgetMs * BUDGET_SOFT_SHARE) {
        summary.budgetExhausted = true;
        break;
      }
      const groupStarted = now();
      const group = batch.slice(i, i + 4);
      await Promise.all(group.map(async ({ key, priority }) => {
        if (priority) summary.maxRetryWaitMs = Math.max(summary.maxRetryWaitMs, tick - retry.get(key).attemptedAt);
        let again = false;
        try {
          const readStarted = now();
          const record = await readJsonStrong(store, key);
          readMs.push(now() - readStarted);
          signal.throwIfAborted();
          summary.scanned++;
          const link = record.data?.accountLinkReconciliation;
          const marker = record.data?.mirrorReconciliation;
          for (const at of [link?.status === 'pending' || link?.status === 'quarantined' ? link.queuedAt : null, marker?.queuedAt]) {
            const age = now() - Date.parse(at);
            if (Number.isFinite(age)) summary.oldestPendingMs = Math.max(summary.oldestPendingMs, age);
          }
          if (identityOn && link?.status === 'quarantined') summary.conflict++;
          if (identityOn && link?.status === 'pending') {
            const linked = await identity.reconcileAccountLink(key, link, { prisma, signal });
            if (!linked.ok) { summary.identityPending++; again = true; }
          } else if (mirrorOn && marker) {
            const state = await reconcileMirrorRecord(store, key, record, { prisma, signal });
            if (state !== 'skipped') summary[state]++;
            again = state === 'retry';
          }
        } catch { summary.failed++; again = true; }
        if (again) { retry.set(key, { key, attemptedAt: tick, dueAt: tick + RETRY_DELAY_MS }); seen.delete(key); }
        else {
          retry.delete(key);
          // Listing ETag observed before the read: a record rewritten meanwhile shows as changed
          // next tick and is read once more, never skipped.
          if (etagsKnown) seen.set(key, listedEtag.get(key));
        }
      }));
      signal.throwIfAborted();
      summary.groups++;
      slowestGroupMs = Math.max(slowestGroupMs, now() - groupStarted);
      lastKey = group.filter((row) => !row.priority && !row.changed).at(-1)?.key || lastKey;
      const pending = [...retry.values()].sort(order).slice(0, RETRY_LIMIT);
      summary.retryQueue = pending.length;
      summary.retryOverflow = Math.max(0, retry.size - pending.length);
      const seenOut = {};
      for (const key of keys) if (seen.has(key)) seenOut[key] = seen.get(key);
      const saved = await cursors.setJSON(CURSOR_KEY, { lastKey, retry: pending, ...(etagsKnown ? { seen: seenOut } : {}) },
        cursor.etag ? { onlyIfMatch: cursor.etag } : { onlyIfNew: true });
      if (saved?.modified === false) break;
      // A read-back provides the next exact ETag for stores that omit it on writes.
      if (saved?.etag) cursor = { etag: saved.etag };
      else {
        signal.throwIfAborted();
        cursor = await readJsonStrong(cursors, CURSOR_KEY);
        if (!cursor.etag || cursor.data?.lastKey !== lastKey
          || JSON.stringify(cursor.data.retry || []) !== JSON.stringify(pending)) break;
      }
    }
  };
  let timer;
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => {
      controller.abort();
      summary.timedOut = true;
      resolve(finish());
    }, budgetMs);
  });
  try {
    return await Promise.race([work().catch(() => { summary.failed++; }).then(finish), timeout]);
  } finally { clearTimeout(timer); }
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
