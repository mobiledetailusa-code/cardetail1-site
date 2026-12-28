'use strict';
require('../lib/runtime-isolation').enforceRuntimeIsolation();

const { validateTwilioWebhook } = require('../lib/twilio-webhook');
const { applyStatusCallback } = require('../lib/sms-outbox');

exports.handler = async (event = {}) => {
  if (event.httpMethod !== 'POST') {
    return { statusCode: 405, body: '' };
  }
  const verified = validateTwilioWebhook(event, 'status');
  if (!verified.ok) return { statusCode: verified.statusCode || 403, body: '' };
  // F5: o/a name the outbox row and attempt (part of the signed URL).
  const query = event.queryStringParameters || {};
  const result = await applyStatusCallback({
    providerMessageSid: verified.params.MessageSid || verified.params.SmsSid,
    providerStatus: verified.params.MessageStatus || verified.params.SmsStatus,
    errorCode: verified.params.ErrorCode || null,
    outboxId: query.o ? String(query.o) : null,
    attemptId: query.a ? String(query.a) : null,
  });
  if (!result.ok && result.statusCode === 400) return { statusCode: 400, body: '' };
  if (!result.ok && result.statusCode !== 404) return { statusCode: 503, body: '' };
  return { statusCode: 204, body: '' };
};
