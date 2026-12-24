// Technician job completion — no mandatory signatures; payment channel paths.
require('../lib/runtime-isolation').enforceRuntimeIsolation();
const {
  blobsStore, listAllBlobs, fetchBlobRecords, jsonCors, validateTechSession, sanitizeText,
} = require('../lib/tech-security');
const {
  resolveTechAssignment, createRosterLoader, technicianTerminalState,
} = require('../lib/tech-dispatch-privacy');

async function rosterRecords() {
  const store = await blobsStore('cd1-tech-accounts');
  const blobs = await listAllBlobs(store, 'cd1-tech-accounts');
  return fetchBlobRecords(store, blobs.filter((x) => String(x.key || '').startsWith('tech-')), 15, { strict: true });
}
const { appendEventLog } = require('../lib/ops-workflow');
const {
  syncLegacyFields, evaluateTechAdjustment, getApprovedAmountCents, makeRequestId,
} = require('../lib/operations-lifecycle');
const { auditEntry, appendAudit } = require('../lib/operations-audit');
const { createCompletionLink, buildCompletionUrl } = require('../lib/customer-completion-link');
const { commitBooking, getBookingRecord, setBookingStoreOverride } = require('../lib/booking-repository');
const { buildNextAggregate, normalizeAggregate } = require('../lib/booking-aggregate');

const PAYMENT_CHANNELS = new Set(['online', 'cash', 'card_on_site', 'customer_unavailable']);
const CHECKLIST_KEYS = ['service_completed', 'work_documented', 'issue_reported'];

/** Only the three known items, each a strict boolean. Anything else is dropped. */
function normalizeChecklist(raw) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const out = {};
  for (const key of CHECKLIST_KEYS) out[key] = src[key] === true;
  return out;
}
const AUTH_TEXT_VERSION = 'completion-auth-v1';

exports.handler = async (event) => {
  if (event.httpMethod === 'OPTIONS') return jsonCors(204, {});
  if (event.httpMethod !== 'POST') return jsonCors(405, { ok: false, error: 'method_not_allowed' });

  const session = await validateTechSession(event.headers || {});
  if (!session) return jsonCors(401, { ok: false, error: 'unauthorized' });

  let body;
  try { body = JSON.parse(event.body || '{}'); }
  catch { return jsonCors(400, { ok: false, error: 'invalid_json' }); }

  const bookingId = sanitizeText(body.bookingId, 48);
  const requestId = sanitizeText(body.requestId, 64) || makeRequestId();
  if (!bookingId) return jsonCors(400, { ok: false, error: 'bookingId_required' });

  const store = await blobsStore('cd1-bookings');
  setBookingStoreOverride(store);
  try {
    let current;
    try {
      // Authorization read: strong only, never an eventual fallback.
      current = await getBookingRecord(bookingId, { storeOverride: store, requireStrong: true });
    } catch (e) {
      if (e && e.code === 'strong_read_failed') {
        return jsonCors(503, { ok: false, error: 'temporarily_unavailable' }, { 'Retry-After': '5' });
      }
      throw e;
    }
    if (!current.exists || !current.booking) {
      return jsonCors(404, { ok: false, error: 'booking_not_found' });
    }
    const booking = current.booking;
    const assignment = await resolveTechAssignment(booking, session, {
      loadRoster: createRosterLoader(rosterRecords),
    });
    if (!assignment.assigned) {
      return jsonCors(403, { ok: false, error: 'not_assigned_to_you' });
    }
    // A cancelled appointment (in any status field) can never be completed.
    if (technicianTerminalState(booking).reason === 'cancelled') {
      return jsonCors(403, { ok: false, error: 'not_confirmed_eligible' });
    }
    const { isTechEligibleBooking } = require('../lib/ops-workflow');
    if (!isTechEligibleBooking(booking) && !booking.completionSubmitted) {
      return jsonCors(403, { ok: false, error: 'not_confirmed_eligible' });
    }

    // A submitted completion is final until the admin reopens the job or asks
    // for a correction (both clear completionSubmitted). Any status counts,
    // including 'disputed'. body.idempotent is accepted and ignored: it used to
    // re-run the whole completion.
    if (booking.completionSubmitted === true) {
      return jsonCors(200, {
        ok: true,
        idempotent: true,
        bookingId,
        serviceStatus: syncLegacyFields(booking).serviceStatus,
        paymentStatus: syncLegacyFields(booking).paymentStatus,
      });
    }

    const checklist = normalizeChecklist(body.checklist);
    const issueReported = checklist.issue_reported || booking.jobStatus === 'issue_reported';
    const paymentChannel = sanitizeText(body.paymentChannel, 40).toLowerCase() || 'customer_unavailable';
    if (!PAYMENT_CHANNELS.has(paymentChannel)) {
      return jsonCors(400, { ok: false, error: 'invalid_payment_channel' });
    }

    const requiredChecks = issueReported
      ? ['issue_reported']
      : ['service_completed', 'work_documented'];

    for (const key of requiredChecks) {
      if (!checklist[key]) {
        return jsonCors(400, { ok: false, error: 'checklist_incomplete', field: key });
      }
    }

    const technicianConfirmation = body.technicianConfirmation === true;
    if (!technicianConfirmation) {
      return jsonCors(400, { ok: false, error: 'technician_confirmation_required' });
    }

    const technicianPrintedName = sanitizeText(body.technicianPrintedName, 120) || session.techName;
    const customerPrintedName = sanitizeText(body.customerPrintedName, 120);
    const customerPresent = body.customerPresent === true;
    const customerSignature = sanitizeText(body.customerSignature, 120000);
    const technicianSignature = sanitizeText(body.technicianSignature, 120000);
    const completionNotes = sanitizeText(body.completionNotes, 2000);
    const customerVisibleNotes = sanitizeText(body.customerVisibleNotes, 2000);
    const internalNotes = sanitizeText(body.internalNotes, 2000);
    const issueNotes = sanitizeText(body.issueNotes, 2000);
    const adjustmentReason = sanitizeText(body.adjustmentReason, 500);

    const originalCents = getApprovedAmountCents(booking);
    let proposedCents = originalCents;
    if (body.proposedFinalAmount != null) {
      proposedCents = Math.max(0, Math.round(Number(body.proposedFinalAmount) * 100));
      if (!Number.isFinite(proposedCents)) {
        return jsonCors(400, { ok: false, error: 'invalid_proposed_amount' });
      }
    }

    const adjustmentEval = evaluateTechAdjustment(originalCents, proposedCents);
    if (proposedCents !== originalCents && !adjustmentReason) {
      return jsonCors(400, { ok: false, error: 'adjustment_reason_required' });
    }

    const photosBefore = Array.isArray(booking.photosBefore) ? booking.photosBefore : [];
    const photosAfter = Array.isArray(booking.photosAfter) ? booking.photosAfter : [];
    if (photosBefore.length < 1) {
      return jsonCors(400, { ok: false, error: 'photos_before_required' });
    }
    if (!issueReported && photosAfter.length < 1) {
      return jsonCors(400, { ok: false, error: 'photos_after_required' });
    }

    const now = new Date().toISOString();
    const prev = { ...booking };

    let serviceStatus = issueReported ? 'disputed' : 'service_completed';
    let paymentStatus = 'pending';
    let customerApprovalStatus = 'pending';
    let adjustmentStatus = 'none';

    if (proposedCents !== originalCents) {
      adjustmentStatus = adjustmentEval.requiresAdmin ? 'pending_admin' : 'approved';
    }

    let cashCollectedCents = null;
    if (paymentChannel === 'cash') {
      cashCollectedCents = Math.max(0, Math.round(Number(body.cashCollectedAmount) * 100));
      if (!Number.isFinite(cashCollectedCents) || cashCollectedCents < 1) {
        return jsonCors(400, { ok: false, error: 'cash_amount_required' });
      }
      const approved = adjustmentStatus === 'pending_admin' ? originalCents : proposedCents;
      if (cashCollectedCents !== approved) {
        return jsonCors(400, { ok: false, error: 'cash_amount_mismatch' });
      }
      paymentStatus = 'paid_cash';
      customerApprovalStatus = 'approved';
      serviceStatus = 'closed';
    } else if (paymentChannel === 'card_on_site') {
      const ref = sanitizeText(body.cardOnSiteReference, 120);
      if (!ref) return jsonCors(400, { ok: false, error: 'card_on_site_reference_required' });
      if (ref.replace(/\D/g, '').length >= 12) {
        return jsonCors(400, { ok: false, error: 'unsafe_card_reference' });
      }
      paymentStatus = 'paid_card_on_site';
      customerApprovalStatus = 'approved';
      serviceStatus = 'closed';
    } else if (issueReported) {
      // Incident with no money collected: nothing is requested from the
      // customer until the admin reviews it (approve_completion sends the
      // notice once, and only with a balance due).
      serviceStatus = 'disputed';
      paymentStatus = 'pending';
      customerApprovalStatus = 'pending';
    } else if (paymentChannel === 'online' || paymentChannel === 'customer_unavailable') {
      serviceStatus = adjustmentStatus === 'pending_admin' ? 'service_completed' : 'awaiting_customer_action';
      paymentStatus = adjustmentStatus === 'pending_admin' ? 'pending' : 'link_pending';
      customerApprovalStatus = 'pending';
    }

    let completionActionUrl = booking.completionActionUrl || '';
    if (['link_pending', 'pending'].includes(paymentStatus) && adjustmentStatus !== 'pending_admin' && !issueReported) {
      try {
        const link = await createCompletionLink(bookingId, 'completion_review');
        completionActionUrl = buildCompletionUrl(process.env.DEPLOY_PRIME_URL || process.env.URL, link.token);
      } catch (_) {
        completionActionUrl = '';
      }
    }

    let patched = syncLegacyFields({
      ...booking,
      serviceStatus,
      paymentStatus,
      customerApprovalStatus,
      completedAt: now,
      completedByTechId: session.techId,
      completedByTechName: session.techName,
      technicianPrintedName,
      technicianConfirmation: true,
      technicianConfirmedAt: now,
      customerPrintedName: customerPresent ? customerPrintedName : '',
      customerPresent,
      customerSignature: customerSignature || '',
      technicianSignature: technicianSignature || '',
      customerAuthorizationAccepted: customerPresent,
      customerAuthorizationTextVersion: customerPresent ? AUTH_TEXT_VERSION : '',
      completionNotes,
      customerVisibleNotes,
      internalNotes,
      issueNotes,
      completionChecklist: checklist,
      completionSubmitted: true,
      adminReviewRequired: adjustmentStatus === 'pending_admin' || issueReported,
      photosBefore,
      photosAfter,
      proposedFinalAmount: proposedCents / 100,
      approvedFinalAmount: adjustmentStatus === 'pending_admin' ? booking.approvedFinalAmount : proposedCents / 100,
      adjustmentStatus,
      adjustmentReason,
      adjustmentRequestedAt: proposedCents !== originalCents ? now : booking.adjustmentRequestedAt,
      cashCollectedAmount: cashCollectedCents != null ? cashCollectedCents / 100 : booking.cashCollectedAmount,
      cardOnSiteReference: sanitizeText(body.cardOnSiteReference, 120),
      completionPaymentChannel: paymentChannel,
      completionActionUrl,
      completionRequestId: requestId,
      updatedAt: now,
      eventLog: appendEventLog(booking, {
        action: 'job_completion_submitted',
        by: 'technician',
        technicianId: session.techId,
        serviceStatus,
        paymentChannel,
        requestId,
      }),
    });

    if (adjustmentStatus === 'pending_admin' || issueReported) {
      patched.paymentWorkflowStatus = 'pending_admin_review';
      patched.jobStatus = 'completed_pending_admin_review';
    } else if (paymentStatus === 'paid_cash' || paymentStatus === 'paid_card_on_site') {
      patched.paymentWorkflowStatus = paymentStatus === 'paid_cash' ? 'cash_paid' : 'payment_succeeded';
      patched.jobStatus = 'completed_paid';
    } else if (serviceStatus === 'awaiting_customer_action') {
      patched.paymentWorkflowStatus = 'payment_action_required';
      patched.jobStatus = 'completed_pending_payment';
    } else if (serviceStatus === 'service_completed') {
      patched.paymentWorkflowStatus = 'pending_admin_review';
      patched.jobStatus = 'completed_pending_admin_review';
    }

    // Cash / card-on-site collected in the field settles on the Postgres ledger.
    // A second blob credit would double-count the same collection.
    if (paymentStatus === 'paid_cash' || paymentStatus === 'paid_card_on_site') {
      const { postgresPaymentEnabled, settleAdminOnSiteFullBalance } = require('../lib/db/operational-payment');
      if (!postgresPaymentEnabled()) {
        return jsonCors(503, { ok: false, error: 'postgres_payment_disabled' });
      }
      const method = paymentStatus === 'paid_cash' ? 'cash' : 'card_on_site';
      const settlementBody = { reason: 'technician_on_site_collection' };
      if (method === 'cash') settlementBody.amount = cashCollectedCents / 100;
      else settlementBody.reference = sanitizeText(body.cardOnSiteReference, 120);
      const settled = await settleAdminOnSiteFullBalance({
        booking,
        body: settlementBody,
        method,
      });
      if (!settled.ok) {
        return jsonCors(settled.statusCode || 409, { ok: false, error: settled.error || 'settlement_failed' });
      }
      const refreshed = await getBookingRecord(bookingId, { storeOverride: store });
      const fresh = (refreshed && refreshed.booking) || booking;
      const { ok: normOk, aggregate: normBooking } = normalizeAggregate(fresh, { allowDraft: false });
      const base = normOk ? normBooking : fresh;
      const next = buildNextAggregate(base, {
        ...patched,
        ledger: base.ledger,
        amountPaid: base.amountPaid,
        paidAmount: base.paidAmount,
        amountDueApproved: base.amountDueApproved,
        balanceDue: base.balanceDue,
      });
      const committed = await commitBooking({
        bookingId,
        expectedBookingVersion: Math.round(Number(base.bookingVersion) || 0),
        nextAggregate: next,
        storeOverride: store,
      });
      if (!committed.ok) {
        return jsonCors(committed.statusCode || 409, { ok: false, error: committed.error || 'version_conflict' });
      }
      patched = committed.booking;
    } else {
      const { ok: normOk, aggregate: normBooking } = normalizeAggregate(booking, { allowDraft: false });
      const base = normOk ? normBooking : booking;
      const next = buildNextAggregate(base, patched);
      const committed = await commitBooking({
        bookingId,
        expectedBookingVersion: Math.round(Number(base.bookingVersion) || 0),
        nextAggregate: next,
        storeOverride: store,
      });
      if (!committed.ok) {
        return jsonCors(committed.statusCode || 409, { ok: false, error: committed.error || 'version_conflict' });
      }
      patched = committed.booking;
    }

    await appendAudit(auditEntry({
      bookingId,
      actorType: 'technician',
      actorId: session.techId,
      action: 'complete_service',
      requestId,
      previousState: prev,
      resultingState: patched,
      reason: adjustmentReason || paymentChannel,
      approvalStatus: adjustmentStatus,
      sourcePortal: 'technician',
    }));

    if (
      patched.paymentWorkflowStatus === 'payment_action_required'
      || patched.jobStatus === 'completed_pending_payment'
      || patched.serviceStatus === 'awaiting_customer_action'
    ) {
      try {
        const { emitCustomerActionRequired } = require('../lib/booking-transactional-notifications');
        const txn = await emitCustomerActionRequired(patched, { event });
        if (txn && txn.booking) {
          const expected = Math.max(0, Math.round(Number(patched.bookingVersion) || 0));
          const { ok: nOk, aggregate: nBase } = normalizeAggregate(patched, { allowDraft: false });
          const notifyNext = buildNextAggregate(nOk ? nBase : patched, txn.booking);
          const notifyCommit = await commitBooking({
            bookingId,
            expectedBookingVersion: expected,
            nextAggregate: notifyNext,
            storeOverride: store,
          }).catch(() => null);
          if (notifyCommit && notifyCommit.ok) patched = notifyCommit.booking;
        }
      } catch (e) {
        console.warn('[tech-complete-job] action-required notify failed:', e.message);
      }
    }

    try {
      const { notifyReviewRequestedQuietly } = require('../lib/review-request-notifications');
      await notifyReviewRequestedQuietly(patched, { event });
    } catch (e) {
      console.warn('[tech-complete-job] review-request notify failed:', e.message);
    }

    return jsonCors(200, {
      ok: true,
      bookingId,
      requestId,
      serviceStatus: patched.serviceStatus,
      paymentStatus: patched.paymentStatus,
      customerApprovalStatus: patched.customerApprovalStatus,
      adjustmentStatus,
      requiresAdminApproval: adjustmentStatus === 'pending_admin',
      completionActionUrl: completionActionUrl ? '[generated]' : '',
      completedAt: now,
      bookingVersion: patched.bookingVersion,
    });
  } finally {
    setBookingStoreOverride(null);
  }
};
