// Google Ads offline conversion export adapter — disabled until explicitly enabled.
//
// Conversion Attribution V1 adds file builders for a MANUAL Google Ads Data
// Manager import. Nothing here uploads, calls Google, or writes anywhere: the
// builders return CSV text to an authenticated admin who downloads it.
//
// Formats, as checked against Google's help pages on 2026-12-03:
// - Data Manager offline conversion import (support.google.com/google-ads-data-manager/answer/14184381):
//   header row required; columns GCLID, GBRAID, WBRAID, Conversion action,
//   Conversion date and time, Conversion value, Order ID, Event source.
//   Timestamps need a zone ("Z" accepted). No currency column is listed, so the
//   conversion action's default currency applies. The file never contains
//   e-mail or phone, hashed or not. Enhanced conversions (email only, PR #449)
//   are OFF and not produced here; buildConversionRecord/queueConversionExport
//   below are an unused, separately gated queue (GOOGLE_ADS_EXPORT_ENABLED),
//   and hashPhone is only used in memory to count distinct paying customers.
// - Conversion adjustments (support.google.com/google-ads/answer/7686280):
//   fields Order ID, Conversion Name, Adjustment Time, Adjustment Type
//   (RETRACT | RESTATE), Adjusted Value, Adjusted Value Currency. Adjustments
//   cannot share a file with new conversions, must be uploaded at least 24 hours
//   after the conversion, and are accepted for up to 54 days. A retracted
//   conversion cannot be adjusted again. Google does NOT state that Data Manager
//   imports accept adjustments, and gives no full template header row, so this
//   file is marked unverified: download the current template from Google Ads
//   and compare headers before any use.

'use strict';

const crypto = require('crypto');
const { exportableClickId, clickIdsExpired } = require('./ad-attribution');
const { firstEvent } = require('./commercial-events');

const DAY_MS = 24 * 60 * 60 * 1000;

const DATA_MANAGER_CONVERSION_COLUMNS = Object.freeze([
  'GCLID', 'GBRAID', 'WBRAID', 'Conversion action', 'Conversion date and time',
  'Conversion value', 'Order ID', 'Event source',
]);
const ADJUSTMENT_COLUMNS = Object.freeze([
  'Order ID', 'Conversion Name', 'Adjustment Time', 'Adjustment Type',
  'Adjusted Value', 'Adjusted Value Currency',
]);
const ADJUSTMENT_FORMAT_STATUS = 'unverified_template_header';
// Adjustments stay review-only until a person verifies the template and that
// Data Manager accepts them. Flip only in a reviewed change, never by env.
const ADJUSTMENT_EXPORT_VERIFIED = false;
const EVENT_SOURCES = new Set(['WEB', 'APP', 'IN STORE', 'PHONE', 'OTHER']);

// Google: click-ID (GCLID/GBRAID/WBRAID) conversions can be imported up to 90
// days after the click; enhanced conversions for leads (hashed user data) only
// up to 63 days (support.google.com/google-ads/answer/15081888). V1 exports
// click-ID conversions only.
const CLICK_IMPORT_WINDOW_DAYS = 90;
const ENHANCED_LEADS_WINDOW_DAYS = 63;

const DEFAULT_EXPORT_CONFIG = Object.freeze({
  confirmedActionName: 'Booking confirmed',
  paidActionName: 'Service paid',
  eventSource: 'OTHER',
  currency: 'USD',
  clickWindowDays: CLICK_IMPORT_WINDOW_DAYS,
  adjustmentWindowDays: 54,
  adjustmentMinDelayHours: 24,
  // A payment must settle this long before "Service paid" is exported, so a
  // quick refund or correction does not force an irreversible retraction.
  paidHoldHours: 48,
});

function googleAdsExportEnabled() {
  return String(process.env.GOOGLE_ADS_EXPORT_ENABLED || '').toLowerCase() === 'true'
    && !!String(process.env.GOOGLE_ADS_CUSTOMER_ID || '').trim();
}

/**
 * E.164 for the numbers this business takes (US/Canada, +1). A number that
 * cannot be normalized returns null: hashing a wrong format would never match
 * and would still send personal data.
 */
function normalizePhoneE164(value) {
  if (value == null) return null;
  const raw = String(value).trim();
  if (!raw) return null;
  const digits = raw.replace(/\D/g, '');
  if (raw.startsWith('+')) {
    return digits.length >= 11 && digits.length <= 15 ? `+${digits}` : null;
  }
  if (digits.length === 10) return `+1${digits}`;
  if (digits.length === 11 && digits.startsWith('1')) return `+${digits}`;
  return null;
}

/** Google's normalization: trim, lowercase, and no dots before gmail.com. */
function normalizeEmail(value) {
  if (value == null) return null;
  const v = String(value).trim().toLowerCase();
  const at = v.lastIndexOf('@');
  if (at <= 0 || at === v.length - 1) return null;
  let local = v.slice(0, at);
  const domain = v.slice(at + 1);
  if (domain === 'gmail.com' || domain === 'googlemail.com') local = local.replace(/\./g, '');
  return `${local}@${domain}`;
}

function sha256Hex(normalized) {
  if (!normalized) return null;
  return crypto.createHash('sha256').update(normalized).digest('hex');
}

function hashIdentifier(value) {
  const normalized = String(value || '').trim().toLowerCase();
  if (!normalized) return null;
  return sha256Hex(normalized);
}

function hashPhone(value) {
  return sha256Hex(normalizePhoneE164(value));
}

function hashEmail(value) {
  return sha256Hex(normalizeEmail(value));
}

function buildConversionRecord(input) {
  return {
    gclid: input.gclid || null,
    gbraid: input.gbraid || null,
    wbraid: input.wbraid || null,
    conversionAction: input.conversionAction || null,
    conversionDateTime: input.conversionDateTime || new Date().toISOString(),
    conversionValue: Number(input.conversionValue || 0),
    currencyCode: input.currency || 'USD',
    orderId: input.orderId || input.opportunityId || input.leadId || null,
    consentAdUserData: input.consentAdUserData || 'DENIED',
    consentAdPersonalization: input.consentAdPersonalization || 'DENIED',
    // Email only. Phone numbers are covered by the SMS non-sharing promise
    // and are never sent to Google or any advertiser.
    hashedEmail: input.email ? hashEmail(input.email) : null,
    hashedPhone: null,
    status: 'pending_upload',
    createdAt: new Date().toISOString(),
  };
}

async function queueConversionExport(record) {
  if (!googleAdsExportEnabled()) {
    return { ok: false, error: 'google_ads_export_disabled' };
  }
  if (!record.gclid && !record.gbraid && !record.wbraid) {
    return { ok: false, error: 'missing_click_id' };
  }
  const { getRevenueStore, blobSetJson, generateOpaqueId } = require('./revenue-store');
  const store = await getRevenueStore('events');
  const id = generateOpaqueId('gads');
  await blobSetJson(store, `gads:${id}`, record);
  return { ok: true, exportId: id, dryRun: true };
}

// ── Manual file builders ────────────────────────────────────────────────────

function csvCell(value) {
  if (value == null) return '';
  let s = String(value);
  // Spreadsheet formula injection guard.
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  if (/[",\r\n]/.test(s)) s = `"${s.replace(/"/g, '""')}"`;
  return s;
}

function toCsv(columns, rows) {
  const lines = [columns.map(csvCell).join(',')];
  rows.forEach((row) => { lines.push(columns.map((c) => csvCell(row[c])).join(',')); });
  return `${lines.join('\r\n')}\r\n`;
}

function dollars(cents) {
  if (cents == null) return '';
  return (Math.round(Number(cents)) / 100).toFixed(2);
}

/** Data Manager accepts ISO timestamps with "Z". */
function isoSeconds(iso) {
  return new Date(Date.parse(iso)).toISOString().replace(/\.\d{3}Z$/, 'Z');
}

/** Adjustment page format "yyyy-MM-dd HH:mm:ss+z" with a GMT offset. */
function adjustmentTime(iso) {
  const s = new Date(Date.parse(iso)).toISOString();
  return `${s.slice(0, 10)} ${s.slice(11, 19)}+0000`;
}

function safeBookingId(id) {
  const s = String(id || '').replace(/[^A-Za-z0-9_-]/g, '');
  return s.slice(0, 80) || null;
}

/** Stable, unique per booking and stage, so re-running an export never double counts. */
function orderIdFor(bookingId, stage) {
  const id = safeBookingId(bookingId);
  return id ? `cd1-${id}-${stage}` : null;
}

function clickSkipReason(attribution, now) {
  if (!attribution) return 'no_attribution';
  const consent = attribution.consent || {};
  if (consent.withdrawnAt) return 'consent_withdrawn';
  if (consent.marketing !== true) return 'consent_denied';
  if (clickIdsExpired(attribution, { now })) return 'click_id_retention_expired';
  return 'no_click_id';
}


/**
 * Build the manual Data Manager files.
 *
 * Safety rules (PR #447 review):
 * - Only consented, never-withdrawn click IDs are exported (re-checked here).
 * - "Booking confirmed" is not exported for a booking whose cancellation
 *   stands, so no retraction is needed for it.
 * - "Service paid" is exported only when the service is completed, the
 *   payment reached the approved amount, no refund request is pending, it is
 *   not fully refunded, and the payment is older than paidHoldHours.
 * - Values are fixed historical amounts and each row has a stable Order ID, so
 *   repeating an export cannot add value; Google rejects a re-uploaded Order ID
 *   as a duplicate. Exports are bounded by [since, until) on conversion time;
 *   use consecutive, non-overlapping windows.
 * - Adjustments are computed for review only (operationalUse false, no CSV)
 *   until their template is verified.
 *
 * @param {Array<{bookingId, attribution, timeline}>} items
 * @param {object} [options] { now, since, until, config }
 */
function buildDataManagerExport(items, options = {}) {
  const now = options.now ? new Date(options.now) : new Date();
  const nowMs = now.getTime();
  const sinceMs = options.since ? Date.parse(options.since) : null;
  const untilMs = options.until ? Math.min(Date.parse(options.until), nowMs) : nowMs;
  const config = { ...DEFAULT_EXPORT_CONFIG, ...(options.config || {}) };
  const eventSource = EVENT_SOURCES.has(String(config.eventSource).toUpperCase())
    ? String(config.eventSource).toUpperCase() : 'OTHER';
  const inWindow = (ms) => (sinceMs == null || ms >= sinceMs) && ms < untilMs;

  const conversions = [];
  const adjustmentsPreview = [];
  const excluded = [];
  const seenOrderIds = new Set();
  const seenAdjustments = new Set();
  const seenBookings = new Set();

  (Array.isArray(items) ? items : []).forEach((item) => {
    const bookingId = item && item.bookingId;
    if (!safeBookingId(bookingId)) return;
    if (seenBookings.has(String(bookingId))) {
      excluded.push({ bookingId, stage: 'all', reason: 'duplicate_booking' });
      return;
    }
    seenBookings.add(String(bookingId));
    const click = exportableClickId(item.attribution, { now });
    if (!click) {
      excluded.push({ bookingId, stage: 'all', reason: clickSkipReason(item.attribution, now) });
      return;
    }
    const clickAt = Date.parse((item.attribution && (item.attribution.clickSeenAt || item.attribution.capturedAt)) || '');
    const timeline = item.timeline || { events: [] };
    const cancelled = firstEvent(timeline, 'booking_cancelled');
    const paid = firstEvent(timeline, 'service_paid');
    const completed = firstEvent(timeline, 'service_completed');
    const refunds = (timeline.events || []).filter((e) => e.type === 'refund_partial' || e.type === 'refund_full');
    const fullyRefunded = refunds.some((e) => e.type === 'refund_full');

    const stages = [
      { stage: 'confirmed', actionName: config.confirmedActionName, event: firstEvent(timeline, 'booking_confirmed') },
      { stage: 'paid', actionName: config.paidActionName, event: paid },
    ];
    stages.forEach(({ stage, actionName, event }) => {
      if (!event || !event.at) return;
      const atMs = Date.parse(event.at);
      const orderId = orderIdFor(bookingId, stage);
      if (!Number.isFinite(atMs) || atMs > nowMs) {
        excluded.push({ bookingId, stage, reason: 'invalid_conversion_time' });
        return;
      }
      if (!Number.isFinite(clickAt) || atMs < clickAt || atMs - clickAt > config.clickWindowDays * DAY_MS) {
        excluded.push({ bookingId, stage, reason: 'outside_click_window' });
        return;
      }
      if (nowMs - clickAt > config.clickWindowDays * DAY_MS) {
        excluded.push({ bookingId, stage, reason: 'click_older_than_import_window' });
        return;
      }
      const holdMs = config.paidHoldHours * 60 * 60 * 1000;
      const discrepancies = Array.isArray(timeline.financialDiscrepancies) ? timeline.financialDiscrepancies : [];
      let hold = null;
      if (stage === 'confirmed' && timeline.cancellationStanding) hold = 'cancelled_before_export';
      if (stage === 'paid') {
        if (!completed) hold = 'paid_before_service_completed';
        else if (discrepancies.length) hold = 'financial_discrepancy';
        else if (timeline.pendingRefund) hold = 'refund_pending';
        else if (fullyRefunded) hold = 'fully_refunded';
        else if (timeline.cancellationStanding) hold = 'cancelled_before_export';
        else if (nowMs < atMs + holdMs) hold = 'paid_hold_period';
      }
      if (seenOrderIds.has(orderId)) {
        excluded.push({ bookingId, stage, reason: 'duplicate_order_id' });
        return;
      }
      seenOrderIds.add(orderId);
      if (hold) {
        excluded.push({ bookingId, stage, reason: hold, ...(hold === 'financial_discrepancy' ? { discrepancies } : {}) });
      }
      if (!hold && inWindow(atMs)) {
        conversions.push({
          GCLID: click.type === 'gclid' ? click.value : '',
          GBRAID: click.type === 'gbraid' ? click.value : '',
          WBRAID: click.type === 'wbraid' ? click.value : '',
          'Conversion action': actionName,
          'Conversion date and time': isoSeconds(event.at),
          'Conversion value': dollars(event.valueCents),
          'Order ID': orderId,
          'Event source': eventSource,
        });
      }

      // Earliest moment this conversion could have been exported under these
      // rules. Only a later change can concern an already-uploaded conversion;
      // that makes every adjustment candidate identifiable by its stable
      // Order ID without storing export history.
      const completedMs = completed ? Date.parse(completed.at) : Infinity;
      const eligibleSinceMs = stage === 'confirmed' ? atMs : Math.max(atMs + holdMs, completedMs);

      // Review-only adjustments for conversions that may already be uploaded.
      const changes = [];
      if (stage === 'confirmed' && cancelled && !paid && timeline.cancellationStanding && Date.parse(cancelled.at) > atMs) {
        changes.push({ type: 'RETRACT', at: cancelled.at, valueCents: null });
      }
      if (stage === 'paid') {
        refunds.filter((e) => Date.parse(e.at) > atMs).forEach((e) => {
          if (e.type === 'refund_full' || !e.netAfterCents) changes.push({ type: 'RETRACT', at: e.at, valueCents: null });
          else changes.push({ type: 'RESTATE', at: e.at, valueCents: e.netAfterCents });
        });
      }
      for (const change of changes) {
        const changeMs = Date.parse(change.at);
        if (!(changeMs > eligibleSinceMs)) continue; // never exportable before this change
        if (changeMs - atMs > config.adjustmentWindowDays * DAY_MS) {
          excluded.push({ bookingId, stage, reason: 'adjustment_window_expired' });
          break;
        }
        if (nowMs < atMs + config.adjustmentMinDelayHours * 60 * 60 * 1000) {
          excluded.push({ bookingId, stage, reason: 'adjustment_wait_24h' });
          break;
        }
        const key = `${orderId}|${actionName}|${change.at}`;
        if (!seenAdjustments.has(key)) {
          seenAdjustments.add(key);
          if (inWindow(changeMs)) {
            adjustmentsPreview.push({
              'Order ID': orderId,
              'Conversion Name': actionName,
              'Adjustment Time': adjustmentTime(change.at),
              'Adjustment Type': change.type,
              'Adjusted Value': change.type === 'RESTATE' ? dollars(change.valueCents) : '',
              'Adjusted Value Currency': change.type === 'RESTATE' ? config.currency : '',
              bookingId,
              conversionTime: isoSeconds(event.at),
              eligibleSince: new Date(eligibleSinceMs).toISOString(),
              reviewStatus: 'review_only_check_uploaded_files_for_this_order_id',
              requiresManualCheck: discrepancies.length > 0,
            });
          }
        }
        if (change.type === 'RETRACT') break;
      }
    });
  });

  return {
    generatedAt: now.toISOString(),
    window: {
      since: sinceMs == null ? null : new Date(sinceMs).toISOString(),
      until: new Date(untilMs).toISOString(),
    },
    conversions: {
      format: 'google_ads_data_manager_offline_conversions',
      columns: [...DATA_MANAGER_CONVERSION_COLUMNS],
      rowCount: conversions.length,
      csv: toCsv(DATA_MANAGER_CONVERSION_COLUMNS, conversions),
    },
    adjustments: {
      format: 'google_ads_conversion_adjustments',
      formatStatus: ADJUSTMENT_FORMAT_STATUS,
      operationalUse: ADJUSTMENT_EXPORT_VERIFIED,
      columns: [...ADJUSTMENT_COLUMNS],
      rowCount: adjustmentsPreview.length,
      // Review only until the template is verified: no downloadable file.
      csv: ADJUSTMENT_EXPORT_VERIFIED ? toCsv(ADJUSTMENT_COLUMNS, adjustmentsPreview) : null,
      preview: adjustmentsPreview,
    },
    excluded,
    notes: [
      'Manual import only. Nothing was sent to Google.',
      `Click-ID imports: up to ${config.clickWindowDays} days after the click. The file carries no e-mail or phone, hashed or not. Enhanced conversions (email only) are OFF and not exported; Google allows them only ${ENHANCED_LEADS_WINDOW_DAYS} days.`,
      'Use consecutive non-overlapping since/until windows; Order IDs are stable and Google rejects duplicates.',
      'Conversion value uses the conversion action default currency (Data Manager lists no currency column).',
      'Adjustments are review-only (no CSV) until the Google Ads template header and Data Manager support are verified.',
    ],
  };
}

module.exports = {
  googleAdsExportEnabled,
  buildConversionRecord,
  queueConversionExport,
  hashIdentifier,
  hashPhone,
  hashEmail,
  normalizePhoneE164,
  normalizeEmail,
  DATA_MANAGER_CONVERSION_COLUMNS,
  ADJUSTMENT_COLUMNS,
  ADJUSTMENT_FORMAT_STATUS,
  ADJUSTMENT_EXPORT_VERIFIED,
  CLICK_IMPORT_WINDOW_DAYS,
  ENHANCED_LEADS_WINDOW_DAYS,
  DEFAULT_EXPORT_CONFIG,
  orderIdFor,
  toCsv,
  buildDataManagerExport,
};
