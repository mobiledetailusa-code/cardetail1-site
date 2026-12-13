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

exports.handler = async () => {
  // F1: open occupancy incidents are reconciled on every run, gate-independent.
  if (!sharedPreviewContext()) {
    const occ = await require('../lib/checkout-capacity').reconcileConfirmationOccupancy();
    if (occ.open || !occ.ok) console.log('[request-expiry-sweep] occupancy', JSON.stringify(occ));
    const reconciliation = await require('../lib/booking-prisma-mirror').sweepBookingReconciliation();
    if (reconciliation) console.info('[request-expiry-sweep] booking_reconciliation', reconciliation);
  }
  const RequestExpiry = require('../lib/request-expiry');
  const requestsOff = RequestExpiry.expiryMode() === 'off';
  const proposalsOn = require('../lib/crm-assisted-booking').assistedBookingEnabled();
  if (requestsOff && !proposalsOn) return json(200, { ok: true, skipped: 'off' });
  if (sharedPreviewContext()) return json(200, { ok: true, skipped: 'preview' });
  const proposals = await proposalSweep();
  const proposalsFailed = !!(proposals && proposals.ok === false);
  if (requestsOff) return json(proposalsFailed ? 503 : 200, { ok: !proposalsFailed, requests: { skipped: 'off' }, proposals });
  try {
    const result = await RequestExpiry.sweep();
    const ok = result.ok && !proposalsFailed;
    return json(ok ? 200 : 503, proposals ? { ...result, ok, proposals } : result);
  } catch (err) {
    console.warn('[request-expiry-sweep]', String(err && err.message || err).slice(0, 120));
    return json(503, { ok: false, reason: 'sweep_failed', ...(proposals ? { proposals } : {}) });
  }
};
