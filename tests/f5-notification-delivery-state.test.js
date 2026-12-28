'use strict';

/**
 * F5 minimum without a database: outcome classification, display states, the
 * signed status-callback URL, and the guards that keep an ambiguous send from
 * being repeated when CD1_NOTIFICATION_DELIVERY_STATE is turned off (rollback).
 */

const { describe, it, afterEach } = require('node:test');
const assert = require('node:assert/strict');

const state = require('../netlify/lib/notification-delivery-state');
const email = require('../netlify/lib/email-delivery');
const { statusCallbackFor } = require('../netlify/lib/twilio-provider');
const txn = require('../netlify/lib/booking-transactional-notifications');
const delivery = require('../netlify/lib/notification-delivery');
const worker = require('../netlify/functions/twilio-outbox-worker');

describe('gate', () => {
  it('is on only for the exact value "true"', () => {
    assert.equal(state.deliveryStateEnabled({}), false);
    assert.equal(state.deliveryStateEnabled({ CD1_NOTIFICATION_DELIVERY_STATE: '1' }), false);
    assert.equal(state.deliveryStateEnabled({ CD1_NOTIFICATION_DELIVERY_STATE: 'true' }), true);
  });

  it('keeps the automatic e-mail retry inside Resend\'s 24-hour idempotency window', () => {
    assert.equal(state.PROVIDER_IDEMPOTENCY_WINDOW_MS, 24 * 3600 * 1000);
    assert.ok(state.SAFE_RETRY_WINDOW_MS < state.PROVIDER_IDEMPOTENCY_WINDOW_MS);
    assert.equal(state.RETENTION_DAYS, 180);
  });
});

describe('SMS submit outcome', () => {
  const err = (props) => Object.assign(new Error('x'), props);
  it('separates definite refusals from unknown outcomes', () => {
    assert.equal(state.classifySubmitError(err({ code: 'sms_suppressed' })), 'not_submitted');
    assert.equal(state.classifySubmitError(err({ code: 'non_production_runtime_blocked' })), 'not_submitted');
    assert.equal(state.classifySubmitError(err({ status: 429 })), 'rejected_retryable');
    assert.equal(state.classifySubmitError(err({ status: 400, code: 21211 })), 'rejected');
    for (const unknown of [err({ status: 500 }), err({ status: 503 }), err({ code: 'ETIMEDOUT' }), err({ code: 'ECONNRESET' }), err({})]) {
      assert.equal(state.classifySubmitError(unknown), 'uncertain');
    }
  });

  it('names the outbox row and attempt in the signed callback URL', () => {
    const base = 'https://cardetail1.com/.netlify/functions/twilio-status-callback';
    assert.equal(statusCallbackFor(base, null), base);
    const url = new URL(statusCallbackFor(base, { o: 'row123456', a: '00000000-0000-4000-8000-000000000000' }));
    assert.equal(url.origin + url.pathname, base);
    assert.equal(url.searchParams.get('o'), 'row123456');
    assert.equal(url.searchParams.get('a'), '00000000-0000-4000-8000-000000000000');
  });
});

describe('Resend outcome', () => {
  it('treats only a returned id as acceptance and every unknown as ambiguous', () => {
    assert.equal(email.classifyResendOutcome({ status: 200, id: 'em_1' }), 'accepted');
    assert.equal(email.classifyResendOutcome({ status: 200 }), 'uncertain');
    assert.equal(email.classifyResendOutcome({ status: 429, errorName: 'rate_limit_exceeded' }), 'rejected_retryable');
    assert.equal(email.classifyResendOutcome({ status: 422, errorName: 'validation_error' }), 'rejected');
    assert.equal(email.classifyResendOutcome({ status: 409, errorName: 'concurrent_idempotent_requests' }), 'uncertain');
    assert.equal(email.classifyResendOutcome({ status: 409, errorName: 'invalid_idempotent_request' }), 'conflict');
    assert.equal(email.classifyResendOutcome({ status: 500 }), 'uncertain');
    assert.equal(email.classifyResendOutcome({ transportError: true }), 'uncertain');
  });

  it('derives a stable provider key within Resend\'s 256-character limit, without the booking id in clear', () => {
    const key = email.providerKeyFor('CD1-ABC:confirmed:v1:email');
    assert.equal(key, email.providerKeyFor('CD1-ABC:confirmed:v1:email'));
    assert.ok(key.length <= 256);
    assert.equal(key.includes('CD1-ABC'), false);
  });
});

describe('display states never present provider acceptance as delivery', () => {
  it('SMS', () => {
    assert.equal(state.smsDisplayState({ status: 'accepted' }), 'queued');
    assert.equal(state.smsDisplayState({ status: 'accepted', providerMessageSid: 'SMx' }), 'accepted_by_provider');
    assert.equal(state.smsDisplayState({ status: 'sent' }), 'accepted_by_provider');
    assert.equal(state.smsDisplayState({ status: 'delivered' }), 'delivered');
    assert.equal(state.smsDisplayState({ status: 'failed' }), 'failed');
    assert.equal(state.smsDisplayState({ status: 'ambiguous' }), 'ambiguous');
    assert.equal(state.smsDisplayState({ status: 'ambiguous', resolvedAt: new Date() }), 'resolved_manually');
  });
  it('e-mail', () => {
    assert.equal(state.emailDisplayState({ status: 'accepted' }), 'accepted_by_provider');
    assert.equal(state.emailDisplayState({ status: 'failed_permanent' }), 'failed');
    assert.equal(state.emailDisplayState({ status: 'ambiguous' }), 'ambiguous');
    assert.equal(state.emailDisplayState({ status: 'failed_retryable' }), 'retry_scheduled');
    assert.equal(state.emailDisplayState({ status: 'accepted', resolvedAt: new Date() }), 'resolved_manually');
  });
});

describe('rollback guards (gate off)', () => {
  afterEach(() => txn.resetNotificationClaimStoreFactory());

  it('an ambiguous ledger entry is terminal and is never retried by the repair path', () => {
    const ledger = txn.markChannelResult({}, 'k', { ambiguous: true, reason: 'resend_TimeoutError' });
    assert.equal(ledger.k.status, 'ambiguous');
    assert.ok(txn.channelTerminal(ledger, 'k'));
    assert.equal(txn.channelAlreadySent(ledger, 'k'), false, 'not reported as sent');
    assert.equal(delivery.deliveryChannelRetryable(ledger.k), false);
    const booking = { notificationDelivery: { updatedAt: 'x', adminEmail: { status: 'sent' }, adminSms: { status: 'sent' }, customerEmail: { status: 'ambiguous' }, customerSms: { status: 'sent' } } };
    assert.equal(delivery.bookingCreatedNotificationsIncomplete(booking), false);
  });

  it('an ambiguous claim is terminal in the claim store', async () => {
    const data = new Map([['claim_x', { status: 'ambiguous', at: new Date(0).toISOString() }]]);
    txn.setNotificationClaimStoreFactory(() => ({
      async getWithMetadata(key) { return data.has(key) ? { data: data.get(key), etag: 'e1' } : null; },
      async setJSON() { throw new Error('must not write'); },
    }));
    const crypto = require('crypto');
    const keyValue = 'booking:confirmed:v1:email';
    const claimKey = `claim_${crypto.createHash('sha256').update(keyValue).digest('hex').slice(0, 32)}`;
    data.set(claimKey, { status: 'ambiguous', at: new Date(0).toISOString() });
    const r = await txn.claimChannelSend(keyValue);
    assert.equal(r.claimed, false);
    assert.equal(r.reason, 'ambiguous');
  });

  it('decoupled booking-created senders skip an ambiguous channel', async () => {
    let calls = 0;
    const senders = { customerEmail: async () => { calls += 1; return { sent: true }; } };
    await delivery.sendNotificationsDecoupled({ notificationDelivery: { customerEmail: { status: 'ambiguous' } } }, senders);
    assert.equal(calls, 0);
  });

  it('the dispatcher uses the legacy sender when the gate is off', async () => {
    const r = await txn.sendTransactionalEmail({ to: 'a@example.com', subject: 's', text: 't', idempotencyKey: 'abcdefgh' }, { env: {} });
    // Legacy path without RESEND_API_KEY: skipped, nothing tracked.
    assert.equal(r.skipped, true);
  });
});

describe('outbox worker e-mail step', () => {
  afterEach(() => { worker.__test.setEmailOverride(null); worker.__test.setProcessOverride(null); });

  it('is inert with the gate off', async () => {
    const r = await email.processEmailDeliveries({ env: {} });
    assert.equal(r.skipped, true);
    assert.equal(r.reason, 'disabled');
  });

  it('a failing e-mail step makes the run non-ok without stopping it', async () => {
    worker.__test.setEmailOverride(async () => { throw new Error('boom'); });
    const res = await worker.__test.runJob({});
    assert.equal(res.statusCode, 503);
  });
});
