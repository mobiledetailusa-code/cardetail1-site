'use strict';

// F2 activation gate: every reconciliation attention condition must reach the
// primary alert route (sweep `degraded` -> heartbeat /fail -> Healthchecks e-mail)
// and keep a backup trace (90-day ops event). No network: heartbeat and alert sinks are stubbed.
const { test } = require('node:test');
const assert = require('node:assert/strict');

const mirror = require('../netlify/lib/booking-prisma-mirror');
const heartbeat = require('../netlify/lib/job-heartbeat');
const events = require('../netlify/lib/ops-event-log');

const BASE = { scanned: 40, synced: 40, retry: 0, conflict: 0, identityPending: 0, failed: 0,
  retryQueue: 0, retryOverflow: 0, oldestPendingMs: 0, maxRetryWaitMs: 0, limited: false, timedOut: false };

function stubSweep(t, summary, { occupancyOk = true } = {}) {
  t.mock.method(require('../netlify/lib/preview-write-guard'), 'sharedPreviewContext', () => false);
  t.mock.method(require('../netlify/lib/checkout-capacity'), 'reconcileConfirmationOccupancy', async () => ({ ok: occupancyOk, open: 0 }));
  const expiry = require('../netlify/lib/request-expiry');
  t.mock.method(expiry, 'expiryMode', () => 'enforce');
  t.mock.method(expiry, 'sweep', async () => ({ ok: true }));
  t.mock.method(mirror, 'sweepBookingReconciliation', async () => summary);
  const alerts = [];
  t.mock.method(require('../netlify/lib/ops-stability-alerts'), 'reportOpsStabilityAlert', async (a) => { alerts.push(a); });
  return alerts;
}

const CASES = {
  failed: { failed: 1 },
  conflict: { conflict: 1 },
  retry: { retry: 1, retryQueue: 1 },
  pending_marker_over_30_min: { oldestPendingMs: 30 * 60_000 },
  retry_overflow: { retryOverflow: 1 },
  listing_limited: { limited: true },
  timed_out: { timedOut: true },
  identity_pending: { identityPending: 1 },
  no_progress: { scanned: 0, noProgress: true },
  hung_read_with_budget_stop: { timedOut: true, budgetExhausted: true },
};

for (const [name, extra] of Object.entries(CASES)) {
  test(`F2 ${name} reaches the primary route as a failed heartbeat with reason reconciliation`, async (t) => {
    const alerts = stubSweep(t, { ...BASE, ...extra });
    const { runJob } = require('../netlify/functions/request-expiry-sweep').__test || {};
    const run = runJob || (async () => require('../netlify/functions/request-expiry-sweep').handler());
    const result = await run();
    const body = JSON.parse(result.body);
    assert.deepEqual(body.degraded, ['reconciliation']);
    assert.equal(heartbeat.completedOk(result), false, 'no success ping');
    assert.equal(heartbeat.failureReason(result), 'reconciliation');
    assert.equal(alerts.length, 1);
    assert.equal(alerts[0].email, false);
    assert.equal(alerts[0].sms, false);
    const ev = events.sanitize('job.run', { job: 'request-expiry-sweep', outcome: 'degraded', reason: 'reconciliation' });
    assert.equal(ev && ev.reason, 'reconciliation', 'backup trace keeps the reason');
  });
}

test('F2 a budget stop with progress is healthy: success heartbeat, no alert', async (t) => {
  const alerts = stubSweep(t, { ...BASE, scanned: 24, budgetExhausted: true });
  const result = await require('../netlify/functions/request-expiry-sweep').handler();
  assert.equal(JSON.parse(result.body).degraded, undefined);
  assert.equal(heartbeat.completedOk(result), true);
  assert.equal(alerts.length, 0);
});

test('F2 a healthy pass sends a success heartbeat and no alert', async (t) => {
  const alerts = stubSweep(t, { ...BASE, oldestPendingMs: 30 * 60_000 - 1 });
  const result = await require('../netlify/functions/request-expiry-sweep').handler();
  assert.equal(JSON.parse(result.body).degraded, undefined);
  assert.equal(heartbeat.completedOk(result), true);
  assert.equal(alerts.length, 0);
});

test('F2 reconciliation combined with an F1 failure still fails the heartbeat and the event keeps both reasons', async (t) => {
  stubSweep(t, { ...BASE, failed: 1 }, { occupancyOk: false });
  const result = await require('../netlify/functions/request-expiry-sweep').handler();
  assert.deepEqual(JSON.parse(result.body).degraded, ['occupancy', 'reconciliation']);
  assert.equal(heartbeat.completedOk(result), false);
  const reason = heartbeat.failureReason(result);
  assert.equal(reason, 'occupancy+reconciliation');
  const ev = events.sanitize('job.run', { job: 'request-expiry-sweep', outcome: 'degraded', reason });
  assert.equal(ev && ev.reason, 'occupancy+reconciliation', 'F1 stays visible next to F2');
});
