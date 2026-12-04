// Attribution retention (Privacy & Consent V2).
//
// Advertising click IDs saved with a booking (booking.adAttribution) are kept
// at most 120 days after capture. This removes them. It writes the stored raw
// booking with only adAttribution changed, version-checked through
// commitBooking (compare-and-swap, no slot sync): a booking that changed in the
// meantime is skipped and picked up on the next run, never overwritten.
//
// Used by the daily scheduled function and the admin action. Never logs
// booking contents or identifiers.

'use strict';

const { purgeExpiredClickIds, clickIdsExpired, anyStoredClickId } = require('./ad-attribution');

function retentionPurgeEnabled(env = process.env) {
  const on = (name) => String(env[name] || '').trim().toLowerCase() === 'on';
  // Click IDs exist only while capture is (or was) on. The purge runs whenever
  // capture is on, and can be kept on separately after capture is turned off.
  return on('CD1_AD_ATTRIBUTION_CAPTURE') || on('CD1_AD_ATTRIBUTION_RETENTION_PURGE');
}

/**
 * @param {object} io { listBookings, getBookingRecord, commitBooking }
 * @param {object} [opts] { now, limit, dryRun }
 */
async function runAttributionRetentionPurge(io, opts = {}) {
  const now = opts.now ? new Date(opts.now) : new Date();
  const limit = Math.min(500, Math.max(1, Math.round(Number(opts.limit) || 200)));
  const dryRun = opts.dryRun === true;
  const all = await io.listBookings();
  const candidates = (Array.isArray(all) ? all : [])
    .filter((b) => b && b.id && b.adAttribution && anyStoredClickId(b.adAttribution)
      && clickIdsExpired(b.adAttribution, { now }))
    .slice(0, limit);
  const result = { ok: true, dryRun, candidates: candidates.length, purged: 0, skipped: [] };
  if (dryRun) {
    result.bookingIds = candidates.map((b) => b.id);
    return result;
  }
  for (const b of candidates) {
    const current = await io.getBookingRecord(String(b.id));
    const stored = current && current.exists ? (current.raw || current.booking) : null;
    const next = stored && stored.adAttribution ? purgeExpiredClickIds(stored.adAttribution, { now }) : null;
    if (!stored || !next) { result.skipped.push({ bookingId: b.id, reason: 'nothing_to_purge' }); continue; }
    const expected = Math.max(0, Math.round(Number(stored.bookingVersion) || 0));
    const record = { ...stored, adAttribution: next };
    delete record.__etag;
    delete record._etag;
    let res;
    try {
      res = await io.commitBooking({ bookingId: String(b.id), expectedBookingVersion: expected, nextAggregate: record, syncSlots: false });
    } catch {
      res = { ok: false, error: 'commit_threw' };
    }
    if (res && res.ok) result.purged += 1;
    else result.skipped.push({ bookingId: b.id, reason: (res && res.error) || 'commit_failed' });
  }
  return result;
}

module.exports = { retentionPurgeEnabled, runAttributionRetentionPurge };
