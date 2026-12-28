// Scheduled pending-request expiry (Smart Auto-Confirmation V1).
// CD1_REQUEST_EXPIRY=off (default): returns immediately and reads nothing.
// shadow: logs what would expire. enforce: expires due requests and releases
// only their own occupancy. The request body cannot choose a booking. Preview
// deploys never write the shared store. Sends no SMS or e-mail.
//
// CRM assisted-booking proposals ride the same schedule, under their own gate
// (CD1_CRM_ASSISTED_BOOKING, off by default; off reads nothing): proposals past
// their expiry are closed even when nobody opens the CRM or the link, a stuck
// acceptance is settled, and pending account links are retried. Independent
// of CD1_REQUEST_EXPIRY. Sends nothing.

'use strict';
require('../lib/runtime-isolation').enforceRuntimeIsolation();

const { sharedPreviewContext } = require('../lib/preview-write-guard');

function json(statusCode, payload) {
  return {
    statusCode,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
    body: JSON.stringify(payload),
  };
}

async function proposalSweep() {
  const Assisted = require('../lib/crm-assisted-booking');
  if (!Assisted.assistedBookingEnabled()) return null;
  try {
    return await Assisted.sweepProposals();
  } catch (err) {
    console.warn('[request-expiry-sweep] proposals', String(err && err.message || err).slice(0, 120));
    return { ok: false, reason: 'proposal_sweep_failed' };
  }
}

async function runReconciliation() {
  const summary = await require('../lib/booking-prisma-mirror').sweepBookingReconciliation();
  if (!summary) return true;
  console.info('[request-expiry-sweep] booking_reconciliation', summary);
  const attention = Boolean(summary.failed || summary.conflict || summary.retry || summary.identityPending || summary.retryOverflow
    || summary.limited || summary.timedOut || summary.noProgress || summary.oldestPendingMs >= 30 * 60_000);
  // Secondary owner e-mail route (CD1_OPS_SECONDARY_ALERT_EMAIL, default off). Never changes this run's status.
  await require('../lib/ops-secondary-alert').notifySecondaryAlert({
    kind: 'booking_reconciliation_attention',
    attention,
    detail: 'Inspect booking reconciliation markers, storage health and inventory limits',
    meta: attention ? { ...summary } : null,
  });
  if (attention) {
    // budgetExhausted alone is a healthy, resumable stop and does not alert.
    const { ALERT_KINDS, reportOpsStabilityAlert } = require('../lib/ops-stability-alerts');
    await reportOpsStabilityAlert({
      kind: ALERT_KINDS.BOOKING_RECONCILIATION, email: false, sms: false,
      detail: 'Inspect booking reconciliation markers, storage health and inventory limits before activation',
      meta: { ...summary },
    });
    return false;
  }
  return true;
}

const runJob = async () => {
  const preview = sharedPreviewContext();
  const degraded = [];
  // F1 and expiry have priority over all optional reconciliation work.
  if (!preview) {
    const occ = await require('../lib/checkout-capacity').reconcileConfirmationOccupancy();
    if (occ.open || !occ.ok) console.log('[request-expiry-sweep] occupancy', JSON.stringify(occ));
    if (!occ.ok) degraded.push('occupancy');
  }
  const RequestExpiry = require('../lib/request-expiry');
  const requestsOff = RequestExpiry.expiryMode() === 'off';
  const proposalsOn = require('../lib/crm-assisted-booking').assistedBookingEnabled();
  if (preview) return json(200, { ok: true, skipped: requestsOff && !proposalsOn ? 'off' : 'preview' });
  let response;
  if (requestsOff && !proposalsOn) {
    response = json(200, { ok: true, skipped: 'off' });
  } else {
    const proposals = await proposalSweep();
    const proposalsFailed = proposals?.ok === false;
    if (requestsOff) response = json(proposalsFailed ? 503 : 200, { ok: !proposalsFailed, requests: { skipped: 'off' }, proposals });
    else {
      try {
        const result = await RequestExpiry.sweep();
        const ok = result.ok && !proposalsFailed;
        response = json(ok ? 200 : 503, proposals ? { ...result, ok, proposals } : result);
      } catch {
        response = json(503, { ok: false, reason: 'sweep_failed', ...(proposals ? { proposals } : {}) });
      }
    }
  }
  if (!(await runReconciliation())) degraded.push('reconciliation');
  // Secondary-route drill (operator record, off with the flag). Never affects status, degraded or heartbeat.
  await require('../lib/ops-secondary-alert').runSecondaryAlertDrill();
  // F10: partial failures keep the status (no behavior change) but block a success heartbeat.
  if (degraded.length && response.statusCode < 400) {
    response = json(response.statusCode, { ...JSON.parse(response.body), degraded });
  }
  return response;
};

// F10: external heartbeat (start / verified success / fail) for scheduled runs only.
exports.handler = require('../lib/job-heartbeat').superviseScheduledJob('request-expiry-sweep', runJob, {
  onOutcome: (o) => require('../lib/ops-event-log').recordEvent('job.run', o),
});
