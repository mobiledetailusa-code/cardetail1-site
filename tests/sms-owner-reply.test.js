'use strict';

/**
 * SMS owner reply (option B) — contract tests that need no database:
 * flag-off inertness, keyword classification ("Yes" vs real opt-in, STOP
 * never bypassed), endpoint authentication and input guards, segment limits
 * and the post-login return guard. Synthetic phones only (201555-01xx).
 */

const { describe, it, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { handleInboundSms } = require('../netlify/lib/twilio-inbound-handler');
const { inboundSmsTwiml, buildForwardedSmsBody } = require('../netlify/lib/twilio-forwarding');
const conversations = require('../netlify/lib/sms-conversations');
const { renderSmsTemplate, TEMPLATE_KEYS } = require('../netlify/lib/sms-templates');
const { suppressPhone, clearSuppression } = require('../netlify/lib/sms-suppression');
const endpoint = require('../netlify/functions/admin-sms-conversations');

const CUSTOMER = '+12015550142';
const OWNER = '+12015550199';
const BASE_ENV = Object.freeze({ TWILIO_FORWARD_SMS_TO: OWNER, PUBLIC_SITE_URL: 'https://cardetail1.com' });
const ON = Object.freeze({ ...BASE_ENV, CD1_SMS_OWNER_REPLY: 'true' });
let sidSeq = 0;
function sid() {
  sidSeq += 1;
  return `SM${String(sidSeq).padStart(32, '0')}`;
}
// A database stand-in that always fails: the handler must fall back to today's
// behaviour (forward + automatic reply) instead of dropping the text.
const BROKEN_DB = { smsConversation: {}, smsConversationMessage: { findUnique: async () => { throw Object.assign(new Error('down'), { code: 'P1001' }); } } };

afterEach(async () => {
  await clearSuppression(CUSTOMER);
  endpoint.__setDependenciesForTests(null);
});

describe('flag off: today\'s behaviour is unchanged', () => {
  it('ownerReplyEnabled is false unless the flag is exactly true', () => {
    assert.equal(conversations.ownerReplyEnabled({}), false);
    assert.equal(conversations.ownerReplyEnabled({ CD1_SMS_OWNER_REPLY: '1' }), false);
    assert.equal(conversations.ownerReplyEnabled({ CD1_SMS_OWNER_REPLY: 'TRUE' }), true);
  });

  it('a plain text is forwarded with the automatic reply and no link', async () => {
    const r = await handleInboundSms({ From: CUSTOMER, Body: 'Is 9am ok?', MessageSid: sid() }, { env: BASE_ENV });
    assert.equal(r.action, 'forward_and_reply');
    assert.doesNotMatch(r.twiml, /admin-sms-reply/);
    assert.match(r.twiml, /Thanks for your message/);
  });

  it('"Yes" flagged as opt-in is still a START command (no forward)', async () => {
    const r = await handleInboundSms({ From: CUSTOMER, Body: 'Yes', OptOutType: 'START', MessageSid: sid() }, { env: BASE_ENV });
    assert.equal(r.action, 'start');
    assert.doesNotMatch(r.twiml, /<Message/);
  });

  it('the endpoint answers 404 and the retention job does nothing', async () => {
    endpoint.__setDependenciesForTests({ env: {}, verifyAdminRequest: async () => ({ ok: true, username: 'admin' }) });
    const res = await endpoint.handler({ httpMethod: 'GET', queryStringParameters: { view: 'thread' } });
    assert.equal(res.statusCode, 404);
    const job = await conversations.runConversationRetention({ env: {} });
    assert.equal(job.reason, 'disabled');
  });
});

describe('flag on: conversational "Yes" vs opt-in/opt-out events', () => {
  it('"Yes" from a number that never opted out is forwarded as a reply', async () => {
    const r = await handleInboundSms(
      { From: CUSTOMER, Body: 'Yes', OptOutType: 'START', MessageSid: sid() },
      { env: ON, prisma: BROKEN_DB },
    );
    assert.equal(r.conversationalReply, true);
    assert.equal(r.forwarded, true);
    assert.match(r.twiml, /<Message to="\+12015550199">Cardetail1 fwd from \+12015550142: Yes/);
  });

  it('"Yes" from an opted-out number is a real opt-in and is not forwarded', async () => {
    await suppressPhone(CUSTOMER);
    const r = await handleInboundSms(
      { From: CUSTOMER, Body: 'yes', OptOutType: 'START', MessageSid: sid() },
      { env: ON, prisma: BROKEN_DB },
    );
    assert.equal(r.action, 'start');
    assert.doesNotMatch(r.twiml, /<Message/);
  });

  it('explicit START and UNSTOP stay opt-in commands', async () => {
    for (const body of ['START', 'unstop']) {
      const r = await handleInboundSms({ From: CUSTOMER, Body: body, MessageSid: sid() }, { env: ON, prisma: BROKEN_DB });
      assert.equal(r.action, 'start', body);
    }
  });

  it('STOP is never reclassified, forwarded or answered', async () => {
    for (const params of [
      { Body: 'STOP' },
      { Body: 'stop', OptOutType: 'STOP' },
      { Body: 'Yes', OptOutType: 'STOP' },
      { Body: 'unsubscribe' },
    ]) {
      const r = await handleInboundSms({ From: CUSTOMER, MessageSid: sid(), ...params }, { env: ON, prisma: BROKEN_DB });
      assert.equal(r.action, 'stop', JSON.stringify(params));
      assert.doesNotMatch(r.twiml, /<Message/);
      await clearSuppression(CUSTOMER);
    }
  });

  it('an opted-out sender is ignored even with the flag on', async () => {
    await suppressPhone(CUSTOMER);
    const r = await handleInboundSms({ From: CUSTOMER, Body: 'hello', MessageSid: sid() }, { env: ON, prisma: BROKEN_DB });
    assert.equal(r.action, 'suppressed');
  });

  it('a database failure falls back to forward + automatic reply', async () => {
    const r = await handleInboundSms({ From: CUSTOMER, Body: 'hello', MessageSid: sid() }, { env: ON, prisma: BROKEN_DB });
    assert.equal(r.action, 'forward_and_reply');
    assert.equal(r.conversationRecorded, false);
  });

  it('the forwarding layer relays a plain YES and never STOP words (tagged YES is START upstream)', () => {
    // A YES tagged OptOutType=START never reaches the relay: the inbound handler
    // treats it as START first (see twilio-opt-in-yes-keyword.test.js).
    const params = { From: CUSTOMER, Body: 'YES' };
    assert.equal(inboundSmsTwiml(params, BASE_ENV).forwarded, true);
    assert.equal(inboundSmsTwiml(params, BASE_ENV, { conversationalReply: true }).forwarded, true);
    for (const body of ['STOP', 'HELP', 'START', 'UNSTOP', 'CANCEL']) {
      assert.equal(inboundSmsTwiml({ From: CUSTOMER, Body: body }, BASE_ENV, { conversationalReply: true }).forwarded, false, body);
    }
  });

  it('the reply link is appended to the forwarded text', () => {
    const body = buildForwardedSmsBody({ from: CUSTOMER, body: 'Hi', replyUrl: 'https://cardetail1.com/admin-sms-reply.html#abcdefghijklmnopqrstuv' });
    assert.match(body, /\nReply: https:\/\/cardetail1\.com\/admin-sms-reply\.html#abcdefghijklmnopqrstuv$/);
  });
});

describe('retention runs inside the supervised daily job', () => {
  it('attribution-retention-purge calls the conversation retention step (no extra scheduled function)', () => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'netlify/functions/attribution-retention-purge.js'), 'utf8');
    assert.match(src, /runConversationRetention\(/);
    assert.match(src, /sms_conversation_purge_failed/);
  });

  it('an enabled purge never writes from a preview deploy', async () => {
    const prev = { CONTEXT: process.env.CONTEXT };
    process.env.CONTEXT = 'deploy-preview';
    try {
      const r = await conversations.runConversationRetention({ env: { CD1_SMS_CONVERSATION_RETENTION_PURGE: 'true' }, prisma: { smsConversation: {} } });
      assert.equal(r.reason, 'preview');
    } finally {
      if (prev.CONTEXT === undefined) delete process.env.CONTEXT; else process.env.CONTEXT = prev.CONTEXT;
    }
  });
});

describe('reply size, template and cost', () => {
  it('renders brand prefix and STOP/HELP suffix', () => {
    const r = renderSmsTemplate(TEMPLATE_KEYS.OWNER_REPLY, { message: 'See you at 9.' });
    assert.equal(r.body, 'Cardetail1: See you at 9. Reply STOP or HELP');
    assert.equal(renderSmsTemplate(TEMPLATE_KEYS.OWNER_REPLY, {}).ok, false);
  });

  it('accepts up to 3 segments and rejects a 4th', () => {
    const three = conversations.measureOwnerReply('a'.repeat(420));
    assert.equal(three.ok, true);
    assert.equal(three.segments, 3);
    assert.equal(three.estimatedCostMicros, 3 * conversations.OUTBOUND_SEGMENT_MICROS);
    const accented = conversations.measureOwnerReply('olá '.repeat(60));
    assert.equal(accented.encoding, 'UCS-2');
    assert.equal(accented.ok, false);
    assert.equal(accented.error, 'reply_too_many_segments');
    assert.equal(conversations.measureOwnerReply('a'.repeat(431)).error, 'reply_too_long');
    assert.equal(conversations.measureOwnerReply('   ').error, 'reply_empty');
  });
});

function websiteBooking(overrides = {}, consent = {}) {
  return {
    phone: '(201) 555-0142',
    transactionalSmsConsentAccepted: true,
    transactionalSmsConsent: {
      granted: true, recordedAt: '2026-12-20T10:00:00Z', textVersion: 'cd1-txn-sms-v3-2026-08-28',
      source: 'public_booking_checkbox', method: 'booking_checkbox', programName: 'Cardetail1',
      phoneE164: CUSTOMER, ...consent,
    },
    ...overrides,
  };
}

describe('initial scope: only verified website booking consent (owner decision 2026-12-27)', () => {
  const conv = (lastInboundAt = new Date()) => ({ phoneE164: CUSTOMER, lastInboundAt });

  it('a recent text alone does not allow a reply', async () => {
    const e = await conversations.replyEligibility(conv(), { env: ON, relatedBooking: null });
    assert.deepEqual(e, { eligible: false, reason: 'no_verified_consent' });
  });

  it('website checkbox consent recorded for this exact phone allows a reply', async () => {
    const e = await conversations.replyEligibility(conv(), { env: ON, relatedBooking: { payload: websiteBooking() } });
    assert.deepEqual(e, { eligible: true, reason: 'booking_consent' });
  });

  it('refuses consent that cannot be verified for this phone', () => {
    const cases = {
      'checkbox not ticked': websiteBooking({ transactionalSmsConsentAccepted: false }, { granted: false }),
      'legacy record without phone': websiteBooking({}, { phoneE164: undefined }),
      'consent for another phone': websiteBooking({}, { phoneE164: '+12015550143' }),
      'booking phone differs': websiteBooking({ phone: '(201) 555-0143' }, { phoneE164: '+12015550143' }),
      'CRM-assisted booking': websiteBooking({ bookingChannel: 'crm_assisted' }),
      'CRM direct booking': websiteBooking({ bookingChannel: 'crm_assisted_direct' }),
      'unknown consent source': websiteBooking({}, { source: 'imported' }),
      'unknown text version': websiteBooking({}, { textVersion: 'v0' }),
    };
    for (const [label, payload] of Object.entries(cases)) {
      assert.equal(conversations.verifiedWebsiteConsent(payload, CUSTOMER), false, label);
    }
    assert.equal(conversations.verifiedWebsiteConsent(websiteBooking(), CUSTOMER), true);
    assert.equal(conversations.verifiedWebsiteConsent(null, CUSTOMER), false);
  });

  it('STOP still wins over valid consent', async () => {
    await suppressPhone(CUSTOMER);
    const e = await conversations.replyEligibility(conv(), { env: ON, relatedBooking: { payload: websiteBooking() } });
    assert.deepEqual(e, { eligible: false, reason: 'sms_suppressed' });
  });
});

describe('reply content: customer care only (A2P "phone numbers: No", no marketing)', () => {
  it('refuses phone numbers in any common US format', () => {
    for (const t of ['Call 201-555-0199', 'text (551) 389-3986', '+1 201 555 0199', '2015550199', 'or 555-0199', '201.555.0199']) {
      assert.equal(conversations.measureOwnerReply(t).error, 'reply_contains_phone', t);
    }
  });

  it('refuses links to other sites and allows cardetail1.com', () => {
    for (const t of ['see yelp.com/biz/x', 'https://bit.ly/abc', 'www.example.org']) {
      assert.equal(conversations.measureOwnerReply(t).error, 'reply_contains_link', t);
    }
    assert.equal(conversations.measureOwnerReply('Details: https://cardetail1.com/terms-conditions.').ok, true);
  });

  it('refuses promotional wording', () => {
    for (const t of ['20% off this week', 'Use promo code WINTER', 'Holiday sale today', '$10 off your next detail', 'Get a gift card']) {
      assert.equal(conversations.measureOwnerReply(t).error, 'reply_marketing', t);
    }
  });

  it('allows ordinary customer-care replies, times, dates and prices', () => {
    for (const t of [
      'Yes, 9am tomorrow works. We will check the pet hair on site and confirm any extra before starting.',
      'Total is $185 including the extra.', 'See you 12/28 between 10:30 and 12:30.', 'Feel free to reply here.',
    ]) {
      assert.equal(conversations.measureOwnerReply(t).ok, true, t);
    }
  });
});

describe('endpoint guards', () => {
  function call(event, depsOverride = {}) {
    endpoint.__setDependenciesForTests({
      env: ON,
      prisma: { smsConversation: {} },
      verifyAdminRequest: async () => ({ ok: true, username: 'admin' }),
      ...depsOverride,
    });
    return endpoint.handler(event);
  }

  it('rejects a request without an admin session', async () => {
    const res = await call({ httpMethod: 'POST', headers: { 'content-type': 'application/json' }, body: '{"action":"resolve","token":"x"}' },
      { verifyAdminRequest: async () => ({ ok: false, error: 'unauthorized' }) });
    assert.equal(res.statusCode, 401);
  });

  it('requires JSON for writes (no cross-site form posts)', async () => {
    const res = await call({ httpMethod: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: 'action=reply' });
    assert.equal(res.statusCode, 415);
  });

  it('never accepts a recipient from the client', async () => {
    const res = await call({
      httpMethod: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'reply', conversationId: 'c1', to: '+12015550111', text: 'hi', clientRequestId: 'a'.repeat(32) }),
    });
    assert.equal(res.statusCode, 400);
    assert.equal(JSON.parse(res.body).error, 'recipient_not_accepted');
  });

  it('returns 503 when the conversation tables are unavailable', async () => {
    // A client without the conversation tables (migration not applied yet).
    const res = await call({ httpMethod: 'GET', queryStringParameters: { view: 'thread' } }, { prisma: { bookingRecord: {} } });
    assert.equal(res.statusCode, 503);
    assert.equal(JSON.parse(res.body).error, 'conversations_unavailable');
  });
});

describe('admin sign-in return guard', () => {
  it('only returns to the SMS reply page shape (no open redirect)', () => {
    const html = fs.readFileSync(path.join(__dirname, '..', 'admin.html'), 'utf8');
    const m = html.match(/return (\/\^\\\/admin-sms-reply[^ ]+\/)\.test\(next\)/);
    assert.ok(m, 'guard regex present');
    const re = new Function(`return ${m[1]};`)();
    assert.equal(re.test('/admin-sms-reply.html#abcdefghijklmnopqrstuv'), true);
    for (const bad of ['https://evil.example/x', '//evil.example', '/admin-sms-reply.html#a"b', '/admin-ops.html', '/admin-sms-reply.html#short']) {
      assert.equal(re.test(bad), false, bad);
    }
  });
});
