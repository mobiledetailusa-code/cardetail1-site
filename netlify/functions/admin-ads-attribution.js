// Conversion Attribution V1 — authenticated admin report and manual export.
//
// GET only, read-only, default OFF (CD1_AD_ATTRIBUTION_REPORT=on to enable).
// It never writes to Blobs or Postgres, never uploads to Google, and never
// logs booking contents, click IDs or personal data.
//
//   ?view=report&from=YYYY-MM-DD&to=YYYY-MM-DD[&spend=123.45][&campaign=cd1-p1-hudson]
//   ?view=export[&since=YYYY-MM-DD]   Data Manager conversion CSV + adjustment CSV
//
// "to" is inclusive in the query and exclusive internally (next day 00:00 UTC).

'use strict';

const { verifyAdminRequest } = require('../lib/admin-security');
const { jsonCors } = require('../lib/tech-security');
const { listSubmittedBookings } = require('../lib/booking-repository');
const { reportEnabled, buildAttributionReport } = require('../lib/ad-attribution-report');
const { deriveCommercialEvents } = require('../lib/commercial-events');
const { buildDataManagerExport } = require('../lib/google-ads-export');

const HEADERS = { 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex' };
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const DAY_MS = 24 * 60 * 60 * 1000;
// A conversion can be imported up to 90 days after the click and adjusted for
// up to 54 days after that, so older bookings can never produce a valid row.
const EXPORT_LOOKBACK_DAYS = 90 + 54;

let deps = null;
function setTestDeps(next) { deps = next || null; }

function respond(status, body) {
  return jsonCors(status, body, HEADERS);
}

function parseDay(value) {
  if (!value) return null;
  const s = String(value).trim();
  if (!DATE_RE.test(s)) return undefined;
  const ms = Date.parse(`${s}T00:00:00.000Z`);
  return Number.isFinite(ms) ? ms : undefined;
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
 * Postgres ledger rows and latest approved quote per booking, read-only.
 * Unavailable Postgres is reported, not hidden: the blob ledger still counts.
 */
async function loadFinancial(bookingIds) {
  if (deps && deps.loadFinancial) return deps.loadFinancial(bookingIds);
  const out = { byBooking: {}, source: 'blob_only', warning: null };
  if (!bookingIds.length) return out;
  try {
    const { prismaConfigured, tryGetPrisma } = require('../lib/prisma');
    if (!prismaConfigured()) { out.warning = 'postgres_not_configured'; return out; }
    const prisma = tryGetPrisma();
    if (!prisma) { out.warning = 'postgres_unavailable'; return out; }
    const [entries, quotes] = await Promise.all([
      prisma.ledgerEntry.findMany({
        where: { bookingId: { in: bookingIds }, kind: { in: ['settlement', 'refund'] } },
        select: { id: true, bookingId: true, kind: true, amountCents: true, occurredAt: true, providerEventId: true, providerObjectId: true, stripeEventId: true },
      }),
      prisma.quote.findMany({
        where: { bookingId: { in: bookingIds } },
        select: { bookingId: true, quoteVersion: true, approvedCents: true },
      }),
    ]);
    entries.forEach((e) => {
      const slot = out.byBooking[e.bookingId] || (out.byBooking[e.bookingId] = { ledgerEntries: [] });
      slot.ledgerEntries.push(e);
    });
    const latest = {};
    quotes.forEach((q) => {
      if (!latest[q.bookingId] || q.quoteVersion > latest[q.bookingId].quoteVersion) latest[q.bookingId] = q;
    });
    Object.keys(latest).forEach((id) => {
      const slot = out.byBooking[id] || (out.byBooking[id] = { ledgerEntries: [] });
      if (latest[id].approvedCents != null) slot.approvedCents = latest[id].approvedCents;
    });
    out.source = 'blob_and_postgres';
  } catch {
    out.warning = 'postgres_read_failed';
  }
  return out;
}

exports.handler = async (event) => {
  if (event.httpMethod === 'OPTIONS') return respond(204, {});
  if (!reportEnabled()) return respond(404, { ok: false, error: 'ad_attribution_report_disabled' });
  if (event.httpMethod !== 'GET') return respond(405, { ok: false, error: 'method_not_allowed' });

  try {
    const admin = deps && deps.verifyAdmin
      ? await deps.verifyAdmin(event.headers || {})
      : await verifyAdminRequest(event.headers || {});
    if (!admin || !admin.ok) return respond(401, { ok: false, error: 'unauthorized' });

    const q = event.queryStringParameters || {};
    const view = String(q.view || 'report');
    const now = deps && deps.now ? new Date(deps.now) : new Date();

    if (view === 'report') {
      const fromMs = parseDay(q.from);
      const toDayMs = parseDay(q.to);
      const spendCents = parseSpendCents(q.spend);
      if (fromMs === undefined || toDayMs === undefined) return respond(400, { ok: false, error: 'invalid_date' });
      if (spendCents === undefined) return respond(400, { ok: false, error: 'invalid_spend' });
      const campaign = q.campaign ? String(q.campaign).trim().slice(0, 100) : null;
      const from = fromMs != null ? new Date(fromMs).toISOString() : new Date(now.getTime() - 30 * DAY_MS).toISOString();
      const to = toDayMs != null ? new Date(toDayMs + DAY_MS).toISOString() : now.toISOString();
      if (Date.parse(from) >= Date.parse(to)) return respond(400, { ok: false, error: 'invalid_range' });

      const bookings = (await loadBookings()).filter((b) => b && b.finalizedAt
        && Date.parse(b.finalizedAt) >= Date.parse(from) && Date.parse(b.finalizedAt) < Date.parse(to));
      const financial = await loadFinancial(bookings.map((b) => String(b.id)));
      const report = buildAttributionReport({
        bookings, financial: financial.byBooking, from, to, spendCents, campaign,
      });
      console.log('[admin-ads-attribution] report', { bookings: bookings.length, financialSource: financial.source });
      return respond(200, { ok: true, view, financialSource: financial.source, financialWarning: financial.warning, ...report });
    }

    if (view === 'export') {
      const sinceMs = parseDay(q.since);
      if (sinceMs === undefined) return respond(400, { ok: false, error: 'invalid_date' });
      const cutoff = now.getTime() - EXPORT_LOOKBACK_DAYS * DAY_MS;
      const bookings = (await loadBookings()).filter((b) => b && b.adAttribution && b.finalizedAt
        && Date.parse(b.finalizedAt) >= cutoff);
      const financial = await loadFinancial(bookings.map((b) => String(b.id)));
      const items = bookings.map((b) => ({
        bookingId: b.id,
        attribution: b.adAttribution,
        timeline: deriveCommercialEvents(b, financial.byBooking[b.id] || {}),
      }));
      const file = buildDataManagerExport(items, {
        now,
        since: sinceMs != null ? new Date(sinceMs).toISOString() : null,
      });
      console.log('[admin-ads-attribution] export', {
        candidates: items.length,
        conversions: file.conversions.rowCount,
        adjustments: file.adjustments.rowCount,
      });
      return respond(200, { ok: true, view, financialSource: financial.source, financialWarning: financial.warning, ...file });
    }

    return respond(400, { ok: false, error: 'unknown_view' });
  } catch (err) {
    console.warn('[admin-ads-attribution] failed', String(err && err.name || 'error'));
    return respond(500, { ok: false, error: 'internal_error' });
  }
};

exports.__test = { setTestDeps, parseDay, parseSpendCents };
