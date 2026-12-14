/**
 * Centralized booking visibility — drafts never appear in normal portal feeds.
 * Submitted / admin-pending bookings must remain My Garage accessible.
 */

function hasSubmissionMarkers(booking) {
  if (!booking || typeof booking !== 'object') return false;
  if (booking.finalizedAt) return true;
  if (booking.adminCreated || booking.createdByAdmin || booking.adminReviewed) return true;
  if (booking.portalReleasedAt) return true;
  if (Number(booking.bookingVersion) >= 1) return true;
  const status = String(booking.status || '').trim();
  // Finalized marketing bookings use this display status; true drafts omit it.
  if (status === 'Pending Review' || status === 'Confirmed' || status === 'Scheduled'
    || status === 'Assigned' || status === 'Paid' || status === 'Closed'
    || status === 'Rescheduled' || status === 'submitted' || status === 'Submitted') {
    return true;
  }
  const js = String(booking.jobStatus || '').toLowerCase();
  if (js === 'pending_review' || js === 'confirmed' || js === 'assigned'
    || js === 'accepted' || js === 'en_route' || js === 'arrived'
    || js === 'in_progress' || js === 'completed_pending_admin_review'
    || js === 'completed_pending_payment' || js === 'completed_paid') {
    return true;
  }
  return false;
}

function isDraftRecord(booking) {
  if (!booking || typeof booking !== 'object') return false;
  if (booking.isDraft === true && !booking.finalizedAt
    && (booking.occupancyStatus === 'pending' || booking.versionedDraft === true)) return true;
  // Stale isDraft/kind must not lock out submitted appointments (Admin pending / confirmed).
  if (hasSubmissionMarkers(booking)) return false;
  if (booking.isDraft === true) return true;
  if (String(booking.kind || '').toLowerCase() === 'draft') return true;
  return false;
}

/**
 * submit-booking writes a short-lived confirmation lock at
 * `occupancy-claim/<bookingId>` in the same Blob store as bookings. Its body is
 * only { at, nonce }. It is not an appointment and must never be listed as one
 * (it used to show on the Jobs Board as a blank "pending review" job).
 */
const INTERNAL_KEY_PREFIXES = ['occupancy-claim/'];

function isInternalBookingStoreKey(key) {
  const k = String(key || '');
  return INTERNAL_KEY_PREFIXES.some((prefix) => k.startsWith(prefix));
}

function isInternalStoreRecord(record) {
  if (!record || typeof record !== 'object') return false;
  if (isInternalBookingStoreKey(record.__blobKey) || isInternalBookingStoreKey(record.id)) return true;
  const keys = Object.keys(record).filter((k) => k !== 'id' && k !== '__blobKey');
  return keys.length > 0 && keys.every((k) => k === 'at' || k === 'nonce') && 'nonce' in record;
}

function isArchivedOrTest(booking) {
  if (!booking || typeof booking !== 'object') return false;
  if (booking.archived === true || booking.isTest === true) return true;
  const js = String(booking.jobStatus || '').toLowerCase();
  return js === 'archived_test';
}

/**
 * True only for submitted bookings that Customer/Admin/Technician normal reads may return.
 * Scoped draft endpoints must not use this gate.
 */
function isVisibleSubmittedBooking(booking, opts = {}) {
  if (!booking || typeof booking !== 'object') return false;
  if (isInternalStoreRecord(booking)) return false;
  if (isDraftRecord(booking)) return false;
  if (!opts.includeArchivedTest && isArchivedOrTest(booking)) return false;
  return true;
}

/**
 * Patch used when persisting Admin confirm / portal release.
 */
function portalReleasePatch(now = new Date().toISOString()) {
  return {
    isDraft: false,
    kind: 'booking',
    portalReleasedAt: now,
  };
}

module.exports = {
  hasSubmissionMarkers,
  isDraftRecord,
  isArchivedOrTest,
  isVisibleSubmittedBooking,
  isInternalBookingStoreKey,
  isInternalStoreRecord,
  portalReleasePatch,
};
