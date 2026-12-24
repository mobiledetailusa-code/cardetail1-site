// Admin review of customer change requests — Release A: index is rebuildable; booking is authority.

require('../lib/runtime-isolation').enforceRuntimeIsolation();
const { jsonCors } = require('../lib/tech-security');
const { verifyAdminRequest } = require('../lib/admin-security');
const { blobsStore, listAllBlobs } = require('../lib/tech-security');
const { getBooking, getBookingsByIds, normalizeBookingKey, bookingStore } = require('../lib/ops-db');
const { decideChangeRequestCommand, materialProjection } = require('../lib/booking-commands');
const { getBookingRecord } = require('../lib/booking-repository');
const { buildSyncEnvelope, syncHeaders } = require('../lib/sync-response');
const { normalizeIdempotencyKey } = require('../lib/operation-idempotency');

const REQUEST_STORE = 'cd1-customer-change-requests';
const MAX_LIST = 50;

/** @type {null | object} */
let requestStoreOverride = null;
function setRequestStoreOverride(store) {
  requestStoreOverride = store || null;
}

/** Test hook: booking lookup for dismiss_orphan_requests. */
let bookingLookupOverride = null;
function setBookingLookupOverride(fn) {
  bookingLookupOverride = typeof fn === 'function' ? fn : null;
}

const TYPE_LABELS = {
  reschedule_request: 'Reschedule',
  address_update: 'Address change',
  cancellation: 'Cancellation',
  package_change_request: 'Package change',
  addon_request: 'Add-on addition',
  addon_remove_request: 'Add-on removal',
  vehicle_add_request: 'Vehicle addition',
  vehicle_replace_request: 'Vehicle replacement',
  vehicle_remove_request: 'Vehicle removal',
  maintenance_request: 'Maintenance request',
};

function shortId(id) {
  const s = String(id || '');
  if (s.length <= 12) return s;
  return s.slice(0, 8) + '…';
}

async function getRequestStore() {
  if (requestStoreOverride) return requestStoreOverride;
  return blobsStore(REQUEST_STORE);
}

/**
 * Admin list reads — one eventual GET per key. Strong consistency is reserved
 * for decide/mutate. Doubling every historical request blob with a metadata
 * fallback is what pushed this source past the 25s client timeout.
 */
async function hydrateRequestRecords(store, blobs) {
  const records = [];
  for (let i = 0; i < blobs.length; i += 20) {
    const chunk = blobs.slice(i, i + 20);
    const rows = await Promise.all(
      chunk.map((b) => store.get(b.key, { type: 'json' }).catch(() => null))
    );
    for (const row of rows) if (row) records.push(row);
  }
  return records;
}

exports.handler = async (event) => {
  if (event.httpMethod === 'OPTIONS') return jsonCors(204, {});
  const admin = await verifyAdminRequest(event.headers || {});
  if (!admin.ok) return jsonCors(401, { ok: false, error: 'unauthorized' });

  let body = {};
  if (event.httpMethod === 'POST') {
    try { body = JSON.parse(event.body || '{}'); }
    catch { return jsonCors(400, { ok: false, error: 'invalid_json' }); }
  }

  const action = String(
    body.action || event.queryStringParameters?.action || (event.httpMethod === 'GET' ? 'list' : '')
  );

  if (action === 'list') {
    const store = await getRequestStore();
    // Paginate ALL pages before filtering — never cap keys at 200 pre-filter (PDA-12)
    const blobs = await listAllBlobs(store, REQUEST_STORE);
    const items = await hydrateRequestRecords(store, blobs);
    const statusFilter = String(
      body.status || event.queryStringParameters?.status || 'pending'
    ).toLowerCase();
    const {
      projectChangeRequestForAdmin,
      isOpenStatus,
    } = require('../lib/admin-change-request-projection');

    // Booking enrichment is the expensive step, so it runs LAST and only for the
    // rows actually returned. Everything above it is request-native.
    const records = [];
    for (const r of items) {
      if (!r) continue;
      const id = r.id || r.requestId;
      if (!id) continue;
      records.push({ ...r, id, requestId: r.requestId || r.id, bookingId: r.bookingId });
    }

    // Request-native — never needs a booking read.
    const pendingCount = records.filter((r) => isOpenStatus(r.status)).length;

    const wantsPaymentAdjustment = statusFilter === 'needs_payment_adjustment'
      || statusFilter === 'payment_adjustment';

    const statusMatched = records.filter((r) => {
      const st = String(r.status || '').toLowerCase();
      if (statusFilter === 'all') return true;
      if (statusFilter === 'approved' || statusFilter === 'applied') {
        return st === 'applied' || st === 'approved';
      }
      if (statusFilter === 'declined' || statusFilter === 'rejected') {
        return st === 'rejected' || st === 'declined';
      }
      // 'pending' and the payment-adjustment prefilter share the open-status gate.
      return isOpenStatus(st);
    });

    // Unchanged comparator — createdAt desc, id desc as tiebreak.
    const byRecency = (a, b) => {
      const ta = String(b.createdAt || b.submittedAt || '');
      const tb = String(a.createdAt || a.submittedAt || '');
      if (ta !== tb) return ta.localeCompare(tb);
      return String(b.id || '').localeCompare(String(a.id || ''));
    };
    const sorted = statusMatched.slice().sort(byRecency);

    // One batched, de-duplicated booking read for the supplied rows.
    const enrich = async (rows) => {
      // A booking-store outage must degrade the rows, never fail the page.
      let bookings = new Map();
      try {
        // No scan fallback here. Every row already renders without its booking
        // (bookingUnavailable below), so a single stale bookingId must not cost
        // this page a full-store hydration — that is what pushed the Admin
        // change-request source past its 25s client timeout.
        bookings = await getBookingsByIds(rows.map((r) => r.bookingId), { allowScan: false });
      } catch (e) {
        console.warn('[admin-customer-requests] booking lookup unavailable:', e.message);
        bookings = new Map();
      }
      const out = [];
      for (const r of rows) {
        const key = r.bookingId ? normalizeBookingKey(r.bookingId) : '';
        const booking = key ? bookings.get(key) || null : null;
        if (r.bookingId && !booking) {
          // Opaque server-side diagnostic — no storage internals, no stack.
          console.warn('[admin-customer-requests] booking unavailable for request', {
            requestId: String(r.id).slice(0, 24),
          });
        }
        const projected = projectChangeRequestForAdmin(r, booking || {});
        if (!projected) continue;
        projected.typeLabel = TYPE_LABELS[projected.requestType] || projected.requestType;
        projected.customerName = booking
          ? [booking.firstName, booking.lastName].filter(Boolean).join(' ').trim()
          : '';
        projected.vehicleLabel = projected.requestedState?.vehicleSnapshot?.vehicleLabel
          || projected.previousState?.vehicle?.vehicleLabel
          || projected.vehicleId
          || '';
        projected.bookingUnavailable = !!(r.bookingId && !booking);
        out.push(projected);
      }
      return out;
    };

    const cursor = String(body.cursor || event.queryStringParameters?.cursor || '');
    const sliceFrom = (list) => {
      let start = 0;
      if (cursor) {
        const idx = list.findIndex((r) => r.id === cursor);
        start = idx >= 0 ? idx + 1 : 0;
      }
      return { start, page: list.slice(start, start + MAX_LIST) };
    };

    let page;
    let totalFiltered;
    let start;

    if (wantsPaymentAdjustment) {
      // paymentImpact is derived from booking.ledger, so this one filter cannot be
      // answered without enrichment. Cost stays bounded by the number of UNIQUE
      // bookings among open requests — not by total request history.
      const enrichedOpen = await enrich(sorted);
      const matching = enrichedOpen.filter((r) => r.paymentImpact === 'payment_adjustment_required');
      ({ start, page } = sliceFrom(matching));
      totalFiltered = matching.length;
    } else {
      ({ start, page } = sliceFrom(sorted));
      page = await enrich(page);
      totalFiltered = sorted.length;
    }

    const nextCursor = start + MAX_LIST < totalFiltered
      ? page[page.length - 1]?.id || null
      : null;

    const payload = {
      ok: true,
      requests: page,
      bounded: true,
      max: MAX_LIST,
      totalPending: pendingCount,
      totalFiltered,
      statusFilter,
      nextCursor,
    };
    const ifSyncVersion = String(
      body.ifSyncVersion || event.queryStringParameters?.ifSyncVersion || ''
    );
    const envelope = buildSyncEnvelope(payload, { ifSyncVersion });
    return jsonCors(200, envelope.body, syncHeaders(envelope.syncVersion));
  }

  if (action === 'decide') {
    const requestId = String(body.requestId || '').trim();
    const decision = String(body.decision || '').toLowerCase();
    const adminNote = String(body.adminNote || '').slice(0, 2000);
    if (!requestId || !['approve', 'reject', 'clarify'].includes(decision)) {
      return jsonCors(400, { ok: false, error: 'validation_error' });
    }
    if (body.expectedBookingVersion == null || body.expectedBookingVersion === '') {
      return jsonCors(400, { ok: false, error: 'expected_booking_version_required' });
    }
    const idempotencyKey = normalizeIdempotencyKey(body.idempotencyKey || body.requestKey);
    if (!idempotencyKey) {
      return jsonCors(400, { ok: false, error: 'idempotency_key_required' });
    }

    const store = await getRequestStore();
    const record = await store.get(requestId, { type: 'json' });
    if (!record) return jsonCors(404, { ok: false, error: 'not_found' });
    if (!record.bookingId) return jsonCors(400, { ok: false, error: 'missing_booking' });

    const result = await decideChangeRequestCommand({
      bookingId: record.bookingId,
      requestId,
      decision,
      expectedBookingVersion: body.expectedBookingVersion,
      expectedQuoteVersion: body.expectedQuoteVersion,
      adminNote,
      acceptRequote: body.acceptRequote === true,
      idempotencyKey,
    });

    if (!result.ok) {
      return jsonCors(result.statusCode || 400, {
        ok: false,
        error: result.error,
        message: result.message
          || (result.error === 'payment_adjustment_required'
            ? 'Payment adjustment required — do not auto-remove. Create a refund/credit adjustment first.'
            : result.error === 'invoice_paid'
            ? 'Invoice paid — create an adjustment or new quote instead of approving this money change.'
            : undefined),
        paymentAdjustmentRequired: !!result.paymentAdjustmentRequired,
        potentialRefundOrCreditCents: result.potentialRefundOrCreditCents,
        requoteRequired: result.requoteRequired || false,
        quote: result.quote || null,
        actualBookingVersion: result.actualBookingVersion,
        attemptId: result.attemptId || undefined,
        attemptStatus: result.attemptStatus || undefined,
        attemptAgeMinutes: result.attemptAgeMinutes != null ? result.attemptAgeMinutes : undefined,
        stripeStatus: result.stripeStatus || undefined,
        stripeError: result.stripeError || undefined,
        stripeMode: result.stripeMode || undefined,
      });
    }

    const manualOnly = decision === 'approve' && result.noop !== true
      && !['reschedule_request', 'address_update', 'cancellation', 'cancellation_request',
        'package_change_request', 'addon_request', 'vehicle_add_request', 'vehicle_replace_request',
        'vehicle_remove_request']
        .includes(record.requestType);

    if (result.ok && result.booking) {
      try {
        const lifecycle = require('../lib/appointment-lifecycle-notifications');
        const bookings = await bookingStore();
        const rt = record.requestType;
        const moneyTypes = new Set([
          'package_change_request',
          'addon_request',
          'addon_remove_request',
        ]);
        if (decision === 'approve' && result.noop !== true) {
          if (rt === 'reschedule_request') {
            await lifecycle.notifyRescheduled(result.booking, {
              event,
              store: bookings,
              source: 'lifecycle_mutation',
            });
          } else if (rt === 'cancellation' || rt === 'cancellation_request') {
            await lifecycle.notifyCancelled(result.booking, {
              actor: 'customer',
              event,
              store: bookings,
              source: 'lifecycle_mutation',
            });
          } else if (moneyTypes.has(rt)) {
            // Post-commit only — mutation already succeeded above.
            // Idempotent decide replays still call emit so failed delivery can retry;
            // outbox/event keys prevent duplicate customer messages.
            await lifecycle.notifyChangeApproved(result.booking, {
              event,
              store: bookings,
              source: 'lifecycle_mutation',
              changeRequestId: requestId,
              requestType: rt,
              requestRecord: record,
            });
          }
        } else if (decision === 'reject' && moneyTypes.has(rt)) {
          await lifecycle.notifyChangeRejected(result.booking, {
            event,
            store: bookings,
            source: 'lifecycle_mutation',
            changeRequestId: requestId,
            requestType: rt,
            requestRecord: record,
          });
        }
      } catch (e) {
        console.warn('[admin-customer-requests] lifecycle notify failed:', e.message);
      }
    }

    return jsonCors(200, {
      ok: true,
      request: {
        id: requestId,
        status: decision === 'approve' ? (result.noop ? 'applied' : 'applied') : (decision === 'reject' ? 'rejected' : 'needs_clarification'),
        adminDecision: decision,
      },
      booking: result.booking ? {
        id: result.booking.id,
        bookingVersion: result.booking.bookingVersion,
        quoteVersion: result.booking.quoteVersion,
        approvedFinalAmount: result.booking.approvedFinalAmount,
        amountDueApproved: result.booking.amountDueApproved,
      } : null,
      projection: result.projection || materialProjection(result.booking),
      // Additive only — surfaces the same Postgres-authoritative projection the
      // Customer portal already receives (Stage 1 addon/package money paths).
      financialProjection: result.financialProjection || null,
      postgresProjection: result.postgresProjection || null,
      manualReview: !!manualOnly,
      expiredSessions: result.expiredAttemptIds || [],
    });
  }

  if (action === 'dismiss_orphan_requests') {
    // Test leftovers only: booking missing or archived as a test. No booking
    // write, no money, no customer message. Live bookings are refused.
    const { dismissOrphanRequests, strictBookingLookup, MAX_BATCH } = require('../lib/orphan-request-dismissal');
    const { isOpenStatus } = require('../lib/admin-change-request-projection');
    const store = await getRequestStore();
    let ids = body.requestIds || (body.requestId ? [body.requestId] : []);
    if (body.scanAll === true) {
      // Every open request in the store, not just the 50 the list shows.
      const items = await hydrateRequestRecords(store, await listAllBlobs(store, REQUEST_STORE));
      ids = items.filter((r) => r && isOpenStatus(r.status || 'pending')).map((r) => r.id || r.requestId);
    }
    const opts = { dryRun: body.dryRun === true, reason: String(body.reason || '') };
    let lookup;
    try {
      lookup = bookingLookupOverride || await strictBookingLookup(await bookingStore(), { normalizeKey: normalizeBookingKey });
    } catch (e) {
      return jsonCors(503, { ok: false, error: 'booking_store_unavailable' });
    }
    const merged = { ok: true, dryRun: opts.dryRun, eligible: 0, dismissed: 0, refused: 0, results: [] };
    if (!ids.length && body.scanAll === true) return jsonCors(200, merged);
    for (let i = 0; i < Math.max(1, ids.length); i += MAX_BATCH) {
      const result = await dismissOrphanRequests({ store, getBooking: lookup }, { ...opts, requestIds: ids.slice(i, i + MAX_BATCH) });
      if (!result.ok) return jsonCors(result.statusCode || 400, result);
      merged.eligible += result.eligible;
      merged.dismissed += result.dismissed;
      merged.refused += result.refused;
      merged.results.push(...result.results);
    }
    return jsonCors(200, merged);
  }

  if (action === 'generate_pay_link') {
    const bookingId = String(body.bookingId || '').trim();
    if (!bookingId) return jsonCors(400, { ok: false, error: 'validation_error' });
    const booking = await getBooking(bookingId);
    if (!booking) return jsonCors(404, { ok: false, error: 'booking_not_found' });
    const { incidentPaymentHold, incidentHoldRefusal } = require('../lib/incident-payment-hold');
    if (incidentPaymentHold(booking)) {
      const { statusCode, ...refusal } = incidentHoldRefusal();
      return jsonCors(statusCode, refusal);
    }
    if (!booking.payLink) {
      return jsonCors(200, {
        ok: false,
        error: 'payment_link_unavailable',
        message: 'No Stripe Checkout link on file yet. Open the job drawer and click Generate Stripe link.',
      });
    }
    return jsonCors(200, { ok: true, payLink: booking.payLink, bookingId });
  }

  return jsonCors(405, { ok: false, error: 'method_not_allowed' });
};

exports.setRequestStoreOverride = setRequestStoreOverride;
exports.setBookingLookupOverride = setBookingLookupOverride;
