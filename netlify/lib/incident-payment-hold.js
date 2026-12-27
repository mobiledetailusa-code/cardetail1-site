'use strict';

/**
 * Payment hold while a technician-reported incident waits for admin review.
 *
 * A job is held when the technician reported an issue at completion and the
 * admin has not resolved the review yet (approve_completion or a reopen both
 * move the job out of `completed_pending_admin_review` and lift the hold).
 *
 * While held, no balance may be requested from the customer: no payment link,
 * no completion link, no extra-approval link, no "action required" e-mail or
 * SMS, no new payment intent, and no automatic close after an on-site payment.
 * Money already received stays recorded on the ledger; the hold never charges,
 * refunds or reverses anything.
 */

const HELD_JOB_STATUS = 'completed_pending_admin_review';
const ERROR = 'incident_review_pending';
const MESSAGE = 'An incident on this job is waiting for review. Approve the completion or reopen the job first.';

function truthy(value) {
  return value === true || String(value || '').toLowerCase() === 'true';
}

function incidentReported(booking) {
  if (!booking) return false;
  const checklist = booking.completionChecklist && typeof booking.completionChecklist === 'object'
    ? booking.completionChecklist
    : {};
  return truthy(checklist.issue_reported)
    || truthy(booking.issueReported)
    || String(booking.serviceStatus || '').toLowerCase() === 'disputed';
}

function incidentPaymentHold(booking) {
  if (!booking) return false;
  if (String(booking.jobStatus || '').toLowerCase() !== HELD_JOB_STATUS) return false;
  if (booking.adminReviewRequired !== true) return false;
  return incidentReported(booking);
}

/** Uniform refusal for an admin or customer action that would request money. */
function incidentHoldRefusal() {
  return { ok: false, error: ERROR, statusCode: 409, message: MESSAGE };
}

module.exports = {
  incidentPaymentHold,
  incidentReported,
  incidentHoldRefusal,
  INCIDENT_HOLD_ERROR: ERROR,
  INCIDENT_HOLD_MESSAGE: MESSAGE,
};
