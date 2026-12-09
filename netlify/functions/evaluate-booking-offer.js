// POST /.netlify/functions/evaluate-booking-offer — server-authoritative WELCOME10 preview.

require('../lib/runtime-isolation').enforceRuntimeIsolation();
const { enforcePublicRateLimit } = require('../lib/public-rate-limit');
const { applyServerTravelAndTotal } = require('../lib/travel-fee');
const { stripClientCatalogTierAuthority } = require('../lib/car-catalog-tier');
const { evaluateBookingOfferPreview, stripClientOfferFields } = require('../lib/booking-offers');
const { setOfferDeployHost, clearOfferDeployHost } = require('../lib/revenue-offers');

function deployHostFromEvent(event) {
  return event.headers?.['x-forwarded-host'] || event.headers?.Host || event.headers?.host || '';
}

function json(status, body) {
  return { statusCode: status, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) };
}

exports.handler = async (event) => {
  if (event.httpMethod !== 'POST') return json(405, { ok: false, error: 'Method not allowed' });

  setOfferDeployHost(deployHostFromEvent(event));
  try {
  const rateLimit = await enforcePublicRateLimit(event, { endpoint: 'evaluate-booking-offer' });
  if (rateLimit.blocked) return rateLimit.response;

  let body;
  try { body = JSON.parse(event.body || '{}'); }
  catch { return json(400, { ok: false, error: 'Invalid JSON' }); }

  const booking = { ...body };
  stripClientOfferFields(booking);
  stripClientCatalogTierAuthority(booking);

  const travel = applyServerTravelAndTotal(booking, {
    skipMismatchCheck: true,
    catalogTierMode: 'require_identity',
  });
  if (!travel.ok) {
    return json(400, { ok: false, error: travel.error || 'invalid_booking' });
  }

  const preview = await evaluateBookingOfferPreview(booking, {
    sourceTrigger: body.sourceTrigger || body.offerSource || null,
  });

  if (!preview.ok) {
    return json(503, {
      ok: false,
      error: preview.error || 'offer_redemption_lookup_unavailable',
      retryable: true,
      offer: preview.offer || null,
    });
  }

  return json(200, {
    ok: true,
    offer: preview.offer,
    serviceSubtotal: travel.serviceSubtotal,
    travelFee: booking.travelFeeAmount || 0,
    estimatedTotal: Math.max(
      0,
      Math.round(((travel.serviceSubtotal || 0) + (booking.travelFeeAmount || 0)
        - (preview.offer.discount_amount || 0) / 100) * 100) / 100
    ),
  });
  } finally {
    clearOfferDeployHost();
  }
};
