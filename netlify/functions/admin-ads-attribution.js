// Conversion Attribution V1 — authenticated admin report, manual export and
// consent withdrawal.
//
// GET (read-only, default OFF: CD1_AD_ATTRIBUTION_REPORT=on to enable):
//   ?view=report&from=YYYY-MM-DD&to=YYYY-MM-DD[&tz=America/Los_Angeles]
//               [&campaign=cd1-p1-hudson&spend=123.45]
//   ?view=export&since=YYYY-MM-DD&until=YYYY-MM-DD[&tz=...]
// Days are calendar days in `tz` (default: the Google Ads account time zone,
// America/Los_Angeles) so admin-entered spend covers exactly the same period.
// "to"/"until" are inclusive days. Spend is accepted only together with a
// campaign, so one campaign's cost is never divided by another's results.
//
// POST {action:"withdraw_consent", bookingId, expectedBookingVersion}:
// removes the booking's click IDs and records the withdrawal time. Always
// available to an admin (it only removes data), even with the report off.
//
// Nothing here uploads to Google. GET never writes. Responses are no-store and
// logs carry counts only, never click IDs or personal data.

'use strict';

const { verifyAdminRequest } = require('../lib/admin-security');
const { jsonCors } = require('../lib/tech-security');
const { listSubmittedBookings, getBookingRecord, commitBooking } = require('../lib/booking-repository');
const { reportEnabled, buildAttributionReport } = require('../lib/ad-attribution-report');
const { deriveCommercialEvents } = require('../lib/commercial-events');
const { buildDataManagerExport } = require('../lib/google-ads-export');
const {
  recordConsentWithdrawal, purgeExpiredClickIds, clickIdsExpired, anyStoredClickId, BOOKING_CLICK_ID_RETENTION_DAYS,
} = require('../lib/ad-attribution');

const HEADERS = { 'Cache-Control': 'no-store', Pragma: 'no-cache', 'X-Robots-Tag': 'noindex' };
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const DAY_MS = 24 * 60 * 60 * 1000;
const DEFAULT_TZ = 'America/Los_Angeles';
// A conversion can be imported up to 90 days after the click and adjusted for
// up to 54 days after that, so older bookings can never produce a valid row.
const EXPORT_LOOKBACK_DAYS = 90 + 54;
const MAX_RANGE_DAYS = 400;
const BOOKING_ID_RE = /^[A-Za-z0-9_-]{4,80}$/;
const PENDING_REFUND_STATUSES = ['creating', 'pending_webhook', 'requires_action'];

let deps = null;
function setTestDeps(next) { deps = next || null; }

function respond(status, body) {
  return jsonCors(status, body, HEADERS);
}

function validTimeZone(tz) {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

function tzOffsetMs(ms, tz) {
  const parts = {};
  new Intl.DateTimeFormat('en-US', {
    timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit',
  }).formatToParts(new Date(ms)).forEach((p) => { parts[p.type] = p.value; });
  const asUtc = Date.UTC(+parts.year, +parts.month - 1, +parts.day, +parts.hour, +parts.minute, +parts.second);
  return asUtc - Math.floor(ms / 1000) * 1000;
}

/** Midnight at the start of a calendar day in `tz`, as epoch ms (DST-safe). */
function zonedDayStart(y, m, d, tz) {
  const guess = Date.UTC(y, m - 1, d);
  let ms = guess - tzOffsetMs(guess, tz);
  ms = guess - tzOffsetMs(ms, tz);
  return ms;
}

/** null when absent, undefined when malformed, else { start, nextStart }. */
function parseDay(value, tz = DEFAULT_TZ) {
  if (value == null || value === '') return null;
  const s = String(value).trim();
  if (!DATE_RE.test(s)) return undefined;
  const [y, m, d] = s.split('-').map(Number);
  const check = new Date(Date.UTC(y, m - 1, d));
  if (check.getUTCFullYear() !== y || check.getUTCMonth() !== m - 1 || check.getUTCDate() !== d) return undefined;
  return { start: zonedDayStart(y, m, d, tz), nextStart: zonedDayStart(y, m, d + 1, tz) };
}

function parseSpendCents(value) {
  if (value == null || value === '') return null;
  const s = String(value).trim();
  if (!/^\d{1,7}(\.\d{1,2})?$/.test(s)) return undefined;
  return Math.round(Number(s) * 100);
}

async function loadBookings() {
  if (deps && deps.listBookings) return deps.listBookings();
  const { bookings } = await listSubmittedBookings({ includeArchivedTest: false });
  return bookings;
}

/**
 * Postgres ledger rows, latest approved quote and pending refund requests per
 * booking, read-only. Unavailable Postgres is reported, not hidden.
 */
async function loadFinancial(bookingIds) {
  if (deps && deps.loadFinancial) return deps.loadFinancial(bookingIds);
  const out = { byBooking: {}, source: 'blob_only', warning: null };
  if (!bookingIds.length) return out;
  const slot = (id) => out.byBooking[id] || (out.byBooking[id] = { ledgerEntries: [] });
  try {
    const { prismaConfigured, tryGetPrisma } = require('../lib/prisma');
    if (!prismaConfigured()) { out.warning = 'postgres_not_configured'; return out; }
    const prisma = tryGetPrisma();
    if (!prisma) { out.warning = 'postgres_unavailable'; return out; }
    const [entries, quotes, refunds] = await Promise.all([
      prisma.ledgerEntry.findMany({
        where: { bookingId: { in: bookingIds }, kind: { in: ['settlement', 'refund'] } },
        select: {
          id: true, bookingId: true, kind: true, amountCents: true, occurredAt: true,
          providerEventId: true, providerObjectId: true, actor: true,
        },
      }),
      prisma.quote.findMany({
        where: { bookingId: { in: bookingIds } },
        select: { bookingId: true, quoteVersion: true, approvedCents: true },
      }),
      prisma.refundRequest.findMany({
        where: { bookingId: { in: bookingIds }, status: { in: PENDING_REFUND_STATUSES } },
        select: { bookingId: true },
      }),
    ]);
    entries.forEach((e) => { slot(e.bookingId).ledgerEntries.push(e); });
    const latest = {};
    quotes.forEach((q) => {
      if (!latest[q.bookingId] || q.quoteVersion > latest[q.bookingId].quoteVersion) latest[q.bookingId] = q;
    });
    Object.keys(latest).forEach((id) => {
      if (latest[id].approvedCents != null) slot(id).approvedCents = latest[id].approvedCents;
    });
    refunds.forEach((r) => { slot(r.bookingId).pendingRefund = true; });
    out.source = 'blob_and_postgres';
  } catch {
    out.warning = 'postgres_read_failed';
  }
  return out;
}

async function withdrawConsent(body) {
  const bookingId = String(body.bookingId || '').trim();
  if (!BOOKING_ID_RE.test(bookingId)) return respond(400, { ok: false, error: 'invalid_booking_id' });
  const expected = Number(body.expectedBookingVersion);
  if (!Number.isInteger(expected) || expected < 0) return respond(400, { ok: false, error: 'expected_booking_version_required' });
  const read = deps && deps.getBookingRecord ? deps.getBookingRecord : getBookingRecord;
  const commit = deps && deps.commitBooking ? deps.commitBooking : commitBooking;
  const current = await read(bookingId);
  if (!current || !current.exists || !current.booking) return respond(404, { ok: false, error: 'not_found' });
  // Write back the record exactly as stored (not the normalized view), so the
  // only change is attribution. The caller's version must match what we read,
  // and commitBooking re-checks it with a compare-and-swap at write time: any
  // booking change made in between is never overwritten (409 instead).
  const stored = current.raw && typeof current.raw === 'object' ? current.raw : current.booking;
  const actual = Math.max(0, Math.round(Number(stored.bookingVersion) || 0));
  if (actual !== expected) {
    return respond(409, { ok: false, error: 'version_conflict', expectedBookingVersion: expected, actualBookingVersion: actual });
  }
  const attribution = stored.adAttribution;
  if (!attribution) return respond(200, { ok: true, bookingId, changed: false, reason: 'no_attribution_stored' });
  if (attribution.consent && attribution.consent.withdrawnAt) {
    return respond(200, { ok: true, bookingId, changed: false, withdrawnAt: attribution.consent.withdrawnAt });
  }
  const now = deps && deps.now ? new Date(deps.now) : new Date();
  const next = {
    ...stored,
    adAttribution: recordConsentWithdrawal(attribution, { now }),
  };
  delete next.__etag;
  delete next._etag;
  // Attribution only: no slot sync, no notifications, no money, no other field.
  const result = await commit({ bookingId, expectedBookingVersion: expected, nextAggregate: next, syncSlots: false });
  if (!result || !result.ok) {
    return respond(result && result.statusCode === 409 ? 409 : 503, { ok: false, error: (result && result.error) || 'commit_failed' });
  }
  console.log('[admin-ads-attribution] consent_withdrawn');
  return respond(200, {
    ok: true, bookingId, changed: true,
    withdrawnAt: next.adAttribution.consent.withdrawnAt,
    bookingVersion: result.bookingVersion,
  });
}

/**
 * Retention: remove click IDs from bookings captured more than 120 days ago.
 * Dry run unless {dryRun:false}. Each booking is written from its stored raw
 * record with only adAttribution changed, version-checked (CAS); a booking
 * changed concurrently is skipped and reported, never overwritten.
 */
async function purgeExpiredClickIdsAction(body) {
  const dryRun = body.dryRun !== false;
  const limit = Math.min(200, Math.max(1, Math.round(Number(body.limit) || 50)));
  const now = deps && deps.now ? new Date(deps.now) : new Date();
  const read = deps && deps.getBookingRecord ? deps.getBookingRecord : getBookingRecord;
  const commit = deps && deps.commitBooking ? deps.commitBooking : commitBooking;
  const candidates = (await loadBookings())
    .filter((b) => b && b.id && b.adAttribution && anyStoredClickId(b.adAttribution)
      && clickIdsExpired(b.adAttribution, { now }))
    .slice(0, limit);
  const result = { ok: true, dryRun, retentionDays: BOOKING_CLICK_ID_RETENTION_DAYS, candidates: candidates.length, purged: 0, skipped: [] };
  if (dryRun) {
    result.bookingIds = candidates.map((b) => b.id);
    return respond(200, result);
  }
  for (const b of candidates) {
    const current = await read(String(b.id));
    const stored = current && current.exists ? (current.raw || current.booking) : null;
    const next = stored && stored.adAttribution ? purgeExpiredClickIds(stored.adAttribution, { now }) : null;
    if (!stored || !next) { result.skipped.push({ bookingId: b.id, reason: 'nothing_to_purge' }); continue; }
    const expected = Math.max(0, Math.round(Number(stored.bookingVersion) || 0));
    const record = { ...stored, adAttribution: next };
    delete record.__etag;
    delete record._etag;
    const res = await commit({ bookingId: String(b.id), expectedBookingVersion: expected, nextAggregate: record, syncSlots: false });
    if (res && res.ok) result.purged += 1;
    else result.skipped.push({ bookingId: b.id, reason: (res && res.error) || 'commit_failed' });
  }
  console.log('[admin-ads-attribution] click_id_purge', { candidates: candidates.length, purged: result.purged, skipped: result.skipped.length });
  return respond(200, result);
}

exports.handler = async (event) => {
  if (event.httpMethod === 'OPTIONS') return respond(204, {});
  if (event.httpMethod !== 'GET' && event.httpMethod !== 'POST') {
    return respond(405, { ok: false, error: 'method_not_allowed' });
  }
  if (event.httpMethod === 'GET' && !reportEnabled()) {
    return respond(404, { ok: false, error: 'ad_attribution_report_disabled' });
  }

  try {
    const admin = deps && deps.verifyAdmin
      ? await deps.verifyAdmin(event.headers || {})
      : await verifyAdminRequest(event.headers || {});
    if (!admin || !admin.ok) return respond(401, { ok: false, error: 'unauthorized' });

    if (event.httpMethod === 'POST') {
      let body;
      try { body = JSON.parse(event.body || '{}'); } catch { return respond(400, { ok: false, error: 'invalid_json' }); }
      if (body && body.action === 'withdraw_consent') return await withdrawConsent(body);
      if (body && body.action === 'purge_expired_click_ids') return await purgeExpiredClickIdsAction(body);
      return respond(400, { ok: false, error: 'unknown_action' });
    }

    const q = event.queryStringParameters || {};
    const view = String(q.view || 'report');
    const now = deps && deps.now ? new Date(deps.now) : new Date();
    const tz = q.tz ? String(q.tz) : DEFAULT_TZ;
    if (!validTimeZone(tz)) return respond(400, { ok: false, error: 'invalid_time_zone' });

    if (view === 'report') {
      const fromDay = parseDay(q.from, tz);
      const toDay = parseDay(q.to, tz);
      const spendCents = parseSpendCents(q.spend);
      if (fromDay === undefined || toDay === undefined) return respond(400, { ok: false, error: 'invalid_date' });
      if (spendCents === undefined) return respond(400, { ok: false, error: 'invalid_spend' });
      const campaign = q.campaign ? String(q.campaign).trim().slice(0, 100) : null;
      if (spendCents != null && !campaign) return respond(400, { ok: false, error: 'campaign_required_with_spend' });
      const fromMs = fromDay ? fromDay.start : now.getTime() - 30 * DAY_MS;
      const toMs = toDay ? toDay.nextStart : now.getTime();
      if (fromMs >= toMs) return respond(400, { ok: false, error: 'invalid_range' });
      if (toMs - fromMs > MAX_RANGE_DAYS * DAY_MS) return respond(400, { ok: false, error: 'range_too_long' });
      const from = new Date(fromMs).toISOString();
      const to = new Date(toMs).toISOString();

      const bookings = (await loadBookings()).filter((b) => b && b.finalizedAt
        && Date.parse(b.finalizedAt) >= fromMs && Date.parse(b.finalizedAt) < toMs);
      const financial = await loadFinancial(bookings.map((b) => String(b.id)));
      const report = buildAttributionReport({
        bookings, financial: financial.byBooking, financialUnavailable: !!financial.warning, from, to, spendCents, campaign,
      });
      console.log('[admin-ads-attribution] report', { bookings: bookings.length, financialSource: financial.source });
      return respond(200, {
        ok: true, view, timeZone: tz, financialSource: financial.source, financialWarning: financial.warning, ...report,
      });
    }

    if (view === 'export') {
      const sinceDay = parseDay(q.since, tz);
      const untilDay = parseDay(q.until, tz);
      if (!sinceDay || !untilDay) return respond(400, { ok: false, error: 'since_and_until_required' });
      if (sinceDay.start >= untilDay.nextStart) return respond(400, { ok: false, error: 'invalid_range' });
      const cutoff = now.getTime() - EXPORT_LOOKBACK_DAYS * DAY_MS;
      const bookings = (await loadBookings()).filter((b) => b && b.adAttribution && b.finalizedAt
        && Date.parse(b.finalizedAt) >= cutoff);
      const financial = await loadFinancial(bookings.map((b) => String(b.id)));
      const items = bookings.map((b) => ({
        bookingId: b.id,
        attribution: b.adAttribution,
        timeline: deriveCommercialEvents(b, { ...(financial.byBooking[b.id] || {}), financialUnavailable: !!financial.warning }),
      }));
      const file = buildDataManagerExport(items, {
        now,
        since: new Date(sinceDay.start).toISOString(),
        until: new Date(untilDay.nextStart).toISOString(),
      });
      console.log('[admin-ads-attribution] export', {
        candidates: items.length,
        conversions: file.conversions.rowCount,
        adjustmentsPreview: file.adjustments.rowCount,
      });
      return respond(200, {
        ok: true, view, timeZone: tz, financialSource: financial.source, financialWarning: financial.warning, ...file,
      });
    }

    return respond(400, { ok: false, error: 'unknown_view' });
  } catch (err) {
    console.warn('[admin-ads-attribution] failed', String(err && err.name || 'error'));
    return respond(500, { ok: false, error: 'internal_error' });
  }
};

exports.__test = { setTestDeps, parseDay, parseSpendCents, zonedDayStart };
