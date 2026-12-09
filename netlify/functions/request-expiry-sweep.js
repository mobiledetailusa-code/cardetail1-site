// Scheduled pending-request expiry (Smart Auto-Confirmation V1).
// CD1_REQUEST_EXPIRY=off (default): returns immediately and reads nothing.
// shadow: logs what would expire. enforce: expires due requests and releases
// only their own occupancy. The request body cannot choose a booking. Preview
// deploys never write the shared store. Sends no SMS or e-mail.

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

exports.handler = async () => {
  const RequestExpiry = require('../lib/request-expiry');
  if (RequestExpiry.expiryMode() === 'off') return json(200, { ok: true, skipped: 'off' });
  if (sharedPreviewContext()) return json(200, { ok: true, skipped: 'preview' });
  try {
    const result = await RequestExpiry.sweep();
    return json(result.ok ? 200 : 503, result);
  } catch (err) {
    console.warn('[request-expiry-sweep]', String(err && err.message || err).slice(0, 120));
    return json(503, { ok: false, reason: 'sweep_failed' });
  }
};
