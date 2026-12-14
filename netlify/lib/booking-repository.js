/**
 * Versioned booking repository with etag conditional writes.
 * A read-then-unconditional-set is not acceptable conflict protection.
 */

const { blobsStore } = require('./tech-security');
const { BOOKINGS_STORE } = require('./ops-schema');
const { adaptHistoricalBooking } = require('./historical-adapter');
const { normalizeAggregate } = require('./booking-aggregate');
const { prepareBookingMirror, scheduleBookingMirror } = require('./booking-prisma-mirror');
const { isDraftRecord, isVisibleSubmittedBooking } = require('./booking-visibility');
const { listAllBlobs, fetchBlobRecords } = require('./tech-security');

const STRONG_CONSISTENCY = 'strong';

let _storeOverride = null;

function setBookingStoreOverride(store) {
  _storeOverride = store;
}

async function getStore() {
  if (_storeOverride) return _storeOverride;
  return blobsStore(BOOKINGS_STORE);
}

function writeWasApplied(result) {
  if (result == null) return true;
  return result.modified !== false;
}

/** Stored JSON, detached from the read projection that adapts it. */
function cloneStoredRecord(value) {
  if (!value || typeof value !== 'object') return value;
  return JSON.parse(JSON.stringify(value));
}

/**
 * @param {string} bookingId
 * @param {{ storeOverride?: object, requireStrong?: boolean }} [opts]
 *   requireStrong: for authorization decisions. The read must be strong; a
 *   failed strong read throws StrongReadError (from tech-security) instead of
 *   falling back to an eventually consistent read. Default behaviour is
 *   unchanged for every other caller.
 */
async function getBookingRecord(bookingId, { storeOverride = null, requireStrong = false } = {}) {
  const store = storeOverride || await getStore();
  const id = String(bookingId || '').trim();
  if (!id) return { exists: false, booking: null, etag: null, raw: null };

  let result = null;
  if (requireStrong) {
    const { readJsonStrong } = require('./tech-security');
    const strong = await readJsonStrong(store, id); // throws on failure
    if (!strong.data) return { exists: false, booking: null, etag: null, raw: null };
    result = { data: strong.data, etag: strong.etag };
  } else if (typeof store.getWithMetadata === 'function') {
    result = await store.getWithMetadata(id, { type: 'json', consistency: STRONG_CONSISTENCY }).catch(() => null);
  }
  if (result && result.data) {
    const raw = cloneStoredRecord(result.data);
    const adapted = adaptHistoricalBooking(raw);
    const booking = adapted.ok ? adapted.booking : raw;
    const norm = normalizeAggregate(booking, { allowDraft: true });
    return {
      exists: true,
      booking: norm.ok ? norm.aggregate : booking,
      etag: result.etag || (requireStrong ? `v${Number(result.data.bookingVersion) || 0}:${result.data.updatedAt || ''}` : null),
      raw: cloneStoredRecord(result.data),
      storedEtag: result.etag || null,
      quarantined: adapted.quarantined,
    };
  }

  // Fallback stores (tests / older adapters) without getWithMetadata
  const data = await store.get(id, { type: 'json' }).catch(() => null);
  if (!data) return { exists: false, booking: null, etag: null, raw: null };
  const raw = cloneStoredRecord(data);
  const adapted = adaptHistoricalBooking(raw);
  const booking = adapted.ok ? adapted.booking : raw;
  const norm = normalizeAggregate(booking, { allowDraft: true });
  const etag = data.__etag || data._etag || `v${Number(data.bookingVersion) || 0}:${data.updatedAt || ''}`;
  return {
    exists: true,
    booking: norm.ok ? norm.aggregate : booking,
    etag,
    raw: cloneStoredRecord(data),
    quarantined: adapted.quarantined,
  };
}

/**
 * Conditionally persist next aggregate when expectedBookingVersion matches.
 * Uses Blob onlyIfMatch when etag available; also enforces bookingVersion.
 */
async function commitBooking({
  bookingId,
  expectedBookingVersion,
  nextAggregate,
  createIfMissing = false,
  storeOverride = null,
  syncSlots = true,
  requireStrong = false,
  expectedEtag = null,
  signal,
}) {
  const store = storeOverride || await getStore();
  const id = String(bookingId || nextAggregate?.id || '').trim();
  if (!id) return { ok: false, error: 'missing_booking_id' };

  const current = await getBookingRecord(id, { storeOverride: store, requireStrong });
  const expected = Math.max(0, Math.round(Number(expectedBookingVersion)));

  if (!current.exists) {
    if (!createIfMissing) return { ok: false, error: 'not_found' };
    let toWrite = {
      ...nextAggregate,
      id,
      bookingVersion: Math.max(1, Math.round(Number(nextAggregate.bookingVersion) || 1)),
    };
    delete toWrite.__etag;
    delete toWrite._etag;
    toWrite = prepareBookingMirror(toWrite);
    signal?.throwIfAborted();
    const writeResult = typeof store.setJSON === 'function'
      ? await store.setJSON(id, toWrite, { onlyIfNew: true })
      : await store.setJSON(id, toWrite);
    if (!writeWasApplied(writeResult)) {
      return { ok: false, error: 'version_conflict', statusCode: 409 };
    }
    scheduleBookingMirror(toWrite);
    if (syncSlots) {
      try {
        const { syncSlotIndex } = require('./slot-index');
        await syncSlotIndex(toWrite);
      } catch { /* never block Blob authority */ }
    }
    return { ok: true, booking: toWrite, bookingVersion: toWrite.bookingVersion };
  }

  const actualVersion = Math.max(0, Math.round(Number(current.booking?.bookingVersion) || 0));
  if (actualVersion !== expected || (expectedEtag !== null && current.storedEtag !== expectedEtag)) {
    return {
      ok: false,
      error: 'version_conflict',
      statusCode: 409,
      actualBookingVersion: actualVersion,
      expectedBookingVersion: expected,
    };
  }

  let toWrite = { ...nextAggregate, id, bookingVersion: expected + 1 };
  // Preserve unknown fields from current that were not in nextAggregate keys intentionally
  // nextAggregate should already be a full merged object from buildNextAggregate
  delete toWrite.__etag;
  delete toWrite._etag;

  // Duration enforcement only (CD1_DURATION_ENFORCEMENT=enforce): a service
  // change (package, vehicle, add-on) on a scheduled booking that has not
  // started re-resolves its duration and reserves the new span under the day
  // lock BEFORE this record replaces the old one. A conflict keeps the old
  // record and reservation. Off / shadow: nothing here runs.
  let compensateServiceChange = null;
  if (syncSlots) {
    const DE = require('./duration-enforcement');
    if (DE.durationMode() === DE.MODES.ENFORCE && DE.serviceChangeNeedsRevalidation(current.booking, toWrite)) {
      const revalidated = await DE.revalidateServiceChange({ current: current.booking, next: toWrite });
      if (!revalidated.ok) {
        return {
          ok: false,
          error: revalidated.error || 'capacity_conflict',
          statusCode: revalidated.statusCode || 409,
          ...(revalidated.userMessage ? { userMessage: revalidated.userMessage } : {}),
          ...(revalidated.reason ? { reason: revalidated.reason, retryable: !!revalidated.retryable } : {}),
        };
      }
      toWrite = { ...revalidated.booking, id, bookingVersion: expected + 1 };
      delete toWrite.__etag;
      delete toWrite._etag;
      compensateServiceChange = revalidated.compensate;
    }
  }
  // The new span's keys are already held; a record write that does not happen
  // puts this booking's keys back (the stored record still names the old span).
  const undoServiceChange = async () => {
    if (!compensateServiceChange) return;
    try { await compensateServiceChange(); } catch { /* fail closed: extra own keys only over-protect */ }
  };

  toWrite = prepareBookingMirror(toWrite);
  let writeResult;
  try {
    signal?.throwIfAborted();
    if (current.etag && typeof store.setJSON === 'function') {
      writeResult = await store.setJSON(id, toWrite, { onlyIfMatch: current.etag });
    } else if (typeof store.setJSON === 'function') {
      // Test memory stores: simulate CAS via __etag / bookingVersion re-read
      const fresh = await getBookingRecord(id, { storeOverride: store, requireStrong });
      const freshVersion = Math.max(0, Math.round(Number(fresh.booking?.bookingVersion) || 0));
      if (freshVersion !== expected) {
        await undoServiceChange();
        return {
          ok: false,
          error: 'version_conflict',
          statusCode: 409,
          actualBookingVersion: freshVersion,
          expectedBookingVersion: expected,
        };
      }
      toWrite.__etag = `v${toWrite.bookingVersion}:${toWrite.updatedAt || Date.now()}`;
      writeResult = await store.setJSON(id, toWrite);
    } else {
      await undoServiceChange();
      return { ok: false, error: 'store_unavailable' };
    }
  } catch (err) {
    await undoServiceChange();
    throw err;
  }

  if (!writeWasApplied(writeResult)) {
    await undoServiceChange();
    return {
      ok: false,
      error: 'version_conflict',
      statusCode: 409,
      actualBookingVersion: actualVersion,
      expectedBookingVersion: expected,
    };
  }

  scheduleBookingMirror(toWrite);

  // Slot index (fail-open, awaited): this is the choke point every Admin/portal
  // cancellation and non-span edit goes through. Reschedule passes syncSlots
  // false and moves occupancy itself, so a failed date change cannot release
  // the old span before the new one is stored.
  if (syncSlots) {
    try {
      const { syncSlotIndex } = require('./slot-index');
      await syncSlotIndex(toWrite, { previous: current.booking });
    } catch { /* never block Blob authority */ }
  }

  return { ok: true, booking: toWrite, bookingVersion: toWrite.bookingVersion };
}

async function listSubmittedBookings({ includeArchivedTest = false } = {}) {
  const store = await getStore();
  let blobs = [];
  if (typeof listAllBlobs === 'function') {
    blobs = await listAllBlobs(store, 'cd1-bookings');
  } else {
    const listing = await store.list();
    blobs = (listing && listing.blobs) || [];
  }

  const records = typeof fetchBlobRecords === 'function'
    ? await fetchBlobRecords(store, blobs)
    : await Promise.all(blobs.map((b) => store.get(b.key, { type: 'json' }).catch(() => null)));

  const bookings = [];
  const quarantined = [];
  for (const raw of records) {
    if (!raw) continue;
    const adapted = adaptHistoricalBooking(raw);
    if (!adapted.ok || !adapted.booking) {
      quarantined.push({ id: raw.id || raw.bookingId, reason: adapted.reason });
      continue;
    }
    if (!isVisibleSubmittedBooking(adapted.booking, { includeArchivedTest })) continue;
    const norm = normalizeAggregate(adapted.booking, { allowDraft: false });
    if (norm.ok) bookings.push(norm.aggregate);
  }

  bookings.sort((a, b) => {
    const ta = String(a.updatedAt || a.createdAt || '');
    const tb = String(b.updatedAt || b.createdAt || '');
    if (ta !== tb) return tb.localeCompare(ta);
    return String(a.id || '').localeCompare(String(b.id || ''));
  });

  return { bookings, quarantined };
}

// Version an exact raw snapshot. Use where the caller already owns the
// business transition (Stripe projection, tags, capacity-managed checkout).
async function writeBookingSnapshot(store, id, current, next, { create = false, schedule = true } = {}) {
  if (!next || !id) return { ok: false, error: 'invalid_booking' };
  if (current?.data && !current.etag) return { ok: false, error: 'booking_etag_unavailable', statusCode: 503 };
  if (!current?.data && !create) return { ok: false, error: 'booking_not_found', statusCode: 404 };
  if (current?.data && create) return { ok: false, error: 'version_conflict', statusCode: 409 };
  const version = Math.max(0, Math.round(Number(current?.data?.bookingVersion) || 0));
  const versioned = { ...next, id, bookingVersion: version + 1 };
  if (next.isDraft === true && !next.finalizedAt
    && (next.kind === 'draft' || isDraftRecord(current?.data))) versioned.versionedDraft = true;
  else delete versioned.versionedDraft;
  const booking = prepareBookingMirror(versioned);
  delete booking.__etag;
  delete booking._etag;
  const result = await store.setJSON(id, booking, create ? { onlyIfNew: true } : { onlyIfMatch: current.etag });
  if (!writeWasApplied(result)) return { ok: false, error: 'version_conflict', statusCode: 409 };
  if (schedule) scheduleBookingMirror(booking);
  return { ok: true, booking, etag: result?.etag || null };
}

module.exports = {
  writeBookingSnapshot,
  setBookingStoreOverride,
  getStore,
  getBookingRecord,
  commitBooking,
  listSubmittedBookings,
  writeWasApplied,
};
