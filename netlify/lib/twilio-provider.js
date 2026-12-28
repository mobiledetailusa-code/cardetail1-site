'use strict';

const { outboundTwilioPolicy } = require('./twilio-runtime-policy');

// The SDK is loaded lazily, behind the runtime policy gate. Requiring it at
// module scope pulled the whole Twilio dependency graph into the cold start of
// every function on the checkout path — including when Twilio is disabled —
// where a load failure surfaces as a non-JSON 500 the browser cannot parse.
// F5: the status callback URL names the outbox row and the attempt, so a
// callback can bind the SID even when the send response never arrived. The
// query is part of the signed URL Twilio validates against.
function statusCallbackFor(baseUrl, params) {
  if (!params || !params.o || !params.a) return baseUrl;
  const url = new URL(baseUrl);
  url.searchParams.set('o', String(params.o));
  url.searchParams.set('a', String(params.a));
  return url.toString();
}

function createTwilioProvider(env = process.env, opts = {}) {
  const policy = outboundTwilioPolicy(env);
  if (!policy.ok) return { ok: false, reason: policy.reason };
  let client = opts.client;
  if (!client) {
    let twilio;
    try {
      twilio = require('twilio');
    } catch (e) {
      return { ok: false, reason: 'twilio_sdk_unavailable' };
    }
    client = twilio(policy.apiKey, policy.apiSecret, {
      accountSid: policy.accountSid,
    });
  }
  return {
    ok: true,
    async send({ to, body, callbackParams }) {
      // Twilio's SDK does not use global fetch; gate it explicitly.
      require('./runtime-isolation').assertProductionData('twilio:send');
      const { readPhoneSuppression } = require('./sms-suppression');
      const suppression = await readPhoneSuppression(to);
      if (!suppression.ok || suppression.suppressed) {
        const error = new Error(suppression.ok ? 'sms_suppressed' : 'suppression_unavailable');
        error.code = error.message;
        throw error;
      }
      const message = await client.messages.create({
        to,
        body,
        messagingServiceSid: policy.messagingServiceSid,
        statusCallback: statusCallbackFor(policy.statusCallbackUrl, callbackParams),
      });
      return {
        sid: String(message.sid || ''),
        status: String(message.status || 'accepted').toLowerCase(),
      };
    },
  };
}

module.exports = { createTwilioProvider, statusCallbackFor };
