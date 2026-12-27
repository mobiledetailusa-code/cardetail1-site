'use strict';

/**
 * SMS owner reply (option B) on real PostgreSQL: concurrency of the reply
 * limits under the advisory lock, idempotent retries, wrong recipient,
 * expired/invalid links, STOP before and after enqueue, delivery failure via
 * status callback, automatic-reply suppression, webhook retries and the
 * 180-day retention purge. No provider call leaves the process: sends use an
 * in-test provider double and request-time kicks are refused by the Twilio
 * policy (no TWILIO_PRODUCTION_SENDS_ENABLED).
 *
 * Runs in CI (integration / full-test). Locally it needs DATABASE_URL on a
 * disposable database; without one it is skipped outside CI.
 */

const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { getPrisma, prismaConfigured } = require('../netlify/lib/prisma');

const conversations = require('../netlify/lib/sms-conversations');
const { handleInboundSms } = require('../netlify/lib/twilio-inbound-handler');
const { processClaimedSms, claimSmsById, applyStatusCallback } = require('../netlify/lib/sms-outbox');
const { suppressPhone, clearSuppression } = require('../netlify/lib/sms-suppression');
const endpoint = require('../netlify/functions/admin-sms-conversations');

const ENV = Object.freeze({
  CD1_SMS_OWNER_REPLY: 'true',
  TWILIO_OUTBOX_ENABLED: 'true',
  TWILIO_ENABLED: 'true',
  CONTEXT: 'production',
  BRANCH: 'master',
  URL: 'https://cardetail1.com',
  PUBLIC_SITE_URL: 'https://cardetail1.com',
  TWILIO_FORWARD_SMS_TO: '+12015550199',
  ADMIN_SMS: '+12015550198',
});

const configured = prismaConfigured();
const skip = !configured && process.env.CI !== 'true'
  ? 'DATABASE_URL not set (disposable PostgreSQL required; runs in CI)'
  : false;

let prisma;
let seq = 0;
const RUN = Date.now().toString(36);
const T0 = new Date('2026-12-22T15:00:00Z');
const HOUR = 3600 * 1000;

function phone() {
  seq += 1;
  return `+1201555${String(1000 + (seq % 9000)).padStart(4, '0')}`;
}
function messageSid() {
  seq += 1;
  return `SM${(RUN + String(seq)).padStart(32, '0').slice(-32)}`;
}
function requestId(label) {
  seq += 1;
  return `req${RUN}${label}${seq}`.replace(/[^A-Za-z0-9_-]/g, '').padEnd(16, '0').slice(0, 64);
}
const last4 = (p) => p.slice(-4);

async function inbound(from, body = 'Is 9am ok?', at = T0) {
  return handleInboundSms({ From: from, Body: body, MessageSid: messageSid() }, { env: ENV, prisma, now: at });
}

async function conversationFor(from) {
  return prisma.smsConversation.findUnique({ where: { phoneE164: from } });
}

function reply(conv, text, opts = {}) {
  return conversations.sendOwnerReply(prisma, {
    conversationId: conv.id,
    text,
    clientRequestId: opts.clientRequestId || requestId('r'),
    expectedRecipientLast4: 'last4' in opts ? opts.last4 : last4(conv.phoneE164),
  }, { env: ENV, now: opts.now || new Date(T0.getTime() + 60_000), actor: 'admin', kick: false });
}

const BOOKING_PREFIX = `CD1-SMSREPLY-${RUN}-`;

// A website booking whose SMS checkbox consent names this phone: the only
// path that allows a free-form reply in the initial scope.
async function consented(from, { overrides = {}, consent = {}, updatedAt } = {}) {
  seq += 1;
  const id = `${BOOKING_PREFIX}${seq}`;
  await prisma.bookingRecord.create({
    data: {
      id,
      phone: `(201) 555-${last4(from)}`,
      ...(updatedAt ? { updatedAt } : {}),
      payload: {
        id, firstName: 'Test', lastName: 'Customer', phone: from, package: 'Full Detail', preferredDate: '2026-12-23',
        transactionalSmsConsentAccepted: true,
        transactionalSmsConsent: {
          granted: true, recordedAt: '2026-12-20T10:00:00Z', textVersion: 'cd1-txn-sms-v3-2026-08-28',
          source: 'public_booking_checkbox', method: 'booking_checkbox', programName: 'Cardetail1', phoneE164: from, ...consent,
        },
        ...overrides,
      },
    },
  });
  return id;
}

async function wipe() {
  await prisma.bookingRecord.deleteMany({ where: { id: { startsWith: BOOKING_PREFIX } } });
  await prisma.smsReplyLink.deleteMany({});
  await prisma.smsConversationMessage.deleteMany({});
  await prisma.smsConversation.deleteMany({});
  await prisma.smsOutbox.deleteMany({ where: { templateKey: { in: ['conversation.owner_reply', 'ops.inbound_sms_alert'] } } });
}

const providerDouble = (status = 'queued') => {
  let calls = 0;
  return {
    get calls() { return calls; },
    ok: true,
    async send() {
      calls += 1;
      return { sid: `SM${String(Date.now()).padStart(20, '0')}${String(calls).padStart(12, '0')}`, status };
    },
  };
};

describe('SMS owner reply on PostgreSQL', { skip }, () => {
  before(async () => { prisma = getPrisma(); await wipe(); });
  after(async () => { await wipe(); endpoint.__setDependenciesForTests(null); });
  beforeEach(async () => { await wipe(); });

  it('records the text, adds a quick-reply link and sends one automatic reply per quiet period', async () => {
    const from = phone();
    const first = await inbound(from);
    assert.equal(first.action, 'forward_and_reply');
    assert.match(first.twiml, /Reply: https:\/\/cardetail1\.com\/admin-sms-reply\.html#[A-Za-z0-9_-]{22}/);
    const second = await inbound(from, 'Also pet hair?', new Date(T0.getTime() + 5 * 60_000));
    assert.equal(second.action, 'forward', 'no repeated automatic reply during an active conversation');
    const third = await inbound(from, 'Hello again', new Date(T0.getTime() + 25 * HOUR));
    assert.equal(third.action, 'forward_and_reply', 'quiet period over');
    const conv = await conversationFor(from);
    assert.equal(await prisma.smsConversationMessage.count({ where: { conversationId: conv.id } }), 3);
  });

  it('suppresses the automatic reply while the owner is replying', async () => {
    const from = phone();
    await consented(from);
    await inbound(from, 'hi', new Date(T0.getTime() - 30 * HOUR));
    const conv = await conversationFor(from);
    await prisma.smsConversation.update({ where: { id: conv.id }, data: { lastInboundAt: T0, lastAutoReplyAt: new Date(T0.getTime() - 30 * HOUR) } });
    const sent = await reply(conv, 'On my way.');
    assert.equal(sent.ok, true);
    const next = await inbound(from, 'thanks', new Date(T0.getTime() + 2 * HOUR));
    assert.equal(next.action, 'forward');
  });

  it('concurrent webhook deliveries claim the automatic reply exactly once', async () => {
    const from = phone();
    await inbound(from, 'hi', new Date(T0.getTime() - 48 * HOUR));
    const conv = await conversationFor(from);
    const results = await Promise.all(Array.from({ length: 6 }, () => conversations.claimAutoReply(prisma, conv.id, T0)));
    assert.equal(results.filter(Boolean).length, 1);
  });

  it('a Twilio retry of the same MessageSid is stored once and never forwarded twice', async () => {
    const from = phone();
    const params = { From: from, Body: 'retry me', MessageSid: messageSid() };
    const a = await handleInboundSms(params, { env: ENV, prisma, now: T0 });
    const b = await handleInboundSms(params, { env: ENV, prisma, now: T0 });
    assert.equal(a.forwarded, true);
    assert.equal(b.action, 'duplicate_inbound');
    assert.doesNotMatch(b.twiml, /<Message/);
    assert.equal(await prisma.smsConversationMessage.count({ where: { providerMessageSid: params.MessageSid } }), 1);
  });

  it('never opens a customer thread for a business or owner number', async () => {
    const r = await conversations.recordInbound(prisma, { from: ENV.ADMIN_SMS, body: 'x', messageSid: messageSid(), now: T0 }, ENV);
    assert.equal(r.reason, 'protected_sender');
  });

  it('resolves a fresh link, refuses an expired or unknown one', async () => {
    const from = phone();
    await inbound(from);
    const conv = await conversationFor(from);
    const { token } = await conversations.createReplyLink(prisma, { conversationId: conv.id, now: T0 });
    const ok = await conversations.resolveReplyLink(prisma, token, new Date(T0.getTime() + HOUR));
    assert.equal(ok.conversationId, conv.id);
    await assert.rejects(conversations.resolveReplyLink(prisma, token, new Date(T0.getTime() + 73 * HOUR)), { code: 'link_expired', status: 410 });
    await assert.rejects(conversations.resolveReplyLink(prisma, 'A'.repeat(22), T0), { code: 'link_invalid', status: 404 });
    await assert.rejects(conversations.resolveReplyLink(prisma, '../etc', T0), { code: 'link_invalid' });
    const stored = await prisma.smsReplyLink.findMany({ where: { conversationId: conv.id } });
    assert.ok(stored.every((l) => l.tokenHash !== token && l.tokenHash.length === 64), 'only the hash is stored');
  });

  it('allows 10 replies per conversation per 24 h even under 14 concurrent sends', async () => {
    const from = phone();
    await consented(from);
    await inbound(from);
    const conv = await conversationFor(from);
    const settled = await Promise.allSettled(Array.from({ length: 14 }, (_, i) => reply(conv, `Reply ${i}`)));
    const ok = settled.filter((s) => s.status === 'fulfilled' && s.value.ok);
    const limited = settled.filter((s) => s.status === 'rejected' && s.reason.code === 'conversation_daily_limit');
    assert.equal(ok.length, 10);
    assert.equal(limited.length, 4);
    assert.equal(await prisma.smsOutbox.count({ where: { templateKey: 'conversation.owner_reply', toE164: from } }), 10);
    const later = await reply(conv, 'next day', { now: new Date(T0.getTime() + 25 * HOUR) });
    assert.equal(later.ok, true, 'rolling window frees up after 24 h');
  });

  it('allows 40 manual replies in total per 24 h', async () => {
    const convs = [];
    for (let i = 0; i < 5; i += 1) {
      const from = phone();
      await consented(from);
      await inbound(from);
      convs.push(await conversationFor(from));
    }
    const settled = await Promise.allSettled(convs.flatMap((c) => Array.from({ length: 9 }, (_, i) => reply(c, `R${i}`))));
    const ok = settled.filter((s) => s.status === 'fulfilled' && s.value.ok).length;
    const limited = settled.filter((s) => s.status === 'rejected' && s.reason.code === 'daily_reply_limit').length;
    assert.equal(ok, 40);
    assert.equal(limited, 5);
  });

  it('a double tap or retry with the same request id sends once; changed text is refused', async () => {
    const from = phone();
    await consented(from);
    await inbound(from);
    const conv = await conversationFor(from);
    const id = requestId('dup');
    const [a, b] = await Promise.all([reply(conv, 'Confirmed', { clientRequestId: id }), reply(conv, 'Confirmed', { clientRequestId: id })]);
    assert.equal(a.outboxId, b.outboxId);
    assert.equal(await prisma.smsConversationMessage.count({ where: { clientRequestId: id } }), 1);
    assert.equal(await prisma.smsOutbox.count({ where: { toE164: from, templateKey: 'conversation.owner_reply' } }), 1);
    await assert.rejects(reply(conv, 'Different text', { clientRequestId: id }), { code: 'client_request_conflict', status: 409 });
  });

  it('refuses a reply when the page shows a different recipient', async () => {
    const from = phone();
    await inbound(from);
    const conv = await conversationFor(from);
    const wrong = last4(from) === '0000' ? '0001' : '0000';
    await assert.rejects(reply(conv, 'hi', { last4: wrong }), { code: 'recipient_mismatch', status: 409 });
    await assert.rejects(reply(conv, 'hi', { last4: '' }), { code: 'recipient_mismatch' });
    assert.equal(await prisma.smsOutbox.count({ where: { toE164: from } }), 0);
  });

  it('a text alone is forwarded as today but cannot be answered from the page', async () => {
    const from = phone();
    const r = await inbound(from, 'Do you do boats?');
    assert.equal(r.action, 'forward_and_reply', 'forwarding to the owner phone is unchanged');
    assert.match(r.twiml, /<Message to="\+12015550199">/);
    const conv = await conversationFor(from);
    await assert.rejects(reply(conv, 'Sorry, cars only.'), { code: 'no_verified_consent', status: 403 });
    const thread = await conversations.loadThread(prisma, conv.id, { now: T0, env: ENV });
    assert.deepEqual(thread.eligibility, { eligible: false, reason: 'no_verified_consent' });
    assert.equal(await prisma.smsOutbox.count({ where: { toE164: from, templateKey: 'conversation.owner_reply' } }), 0);
  });

  it('refuses consent that cannot be verified for this phone, allows verified website consent', async () => {
    const legacy = phone();
    await consented(legacy, { consent: { phoneE164: undefined } });
    const crm = phone();
    await consented(crm, { overrides: { bookingChannel: 'crm_assisted' } });
    const newer = phone();
    await consented(newer, { updatedAt: new Date('2026-12-01T00:00:00Z') });
    await consented(newer, {
      overrides: { transactionalSmsConsentAccepted: false }, consent: { granted: false }, updatedAt: new Date('2026-12-21T00:00:00Z'),
    });
    for (const from of [legacy, crm, newer]) {
      await inbound(from);
      const conv = await conversationFor(from);
      await assert.rejects(reply(conv, 'Hello'), { code: 'no_verified_consent' }, from.slice(-4));
    }
    const good = phone();
    const bookingId = await consented(good);
    await inbound(good, 'old', new Date(T0.getTime() - 80 * HOUR));
    const conv = await conversationFor(good);
    const sent = await reply(conv, 'Following up on your booking');
    assert.equal(sent.ok, true, 'consent does not depend on how recently the customer texted');
    const thread = await conversations.loadThread(prisma, conv.id, { now: T0, env: ENV });
    assert.equal(thread.relatedBooking.bookingId, bookingId);
    assert.equal(thread.relatedBooking.customerLabel, 'Test C.');
    assert.equal(thread.eligibility.reason, 'booking_consent');
    assert.equal(thread.relatedBooking.payload, undefined, 'raw booking payload never leaves the server');
  });

  it('refuses phone numbers, outside links and promotional text before anything is stored', async () => {
    const from = phone();
    await consented(from);
    await inbound(from);
    const conv = await conversationFor(from);
    await assert.rejects(reply(conv, 'Call me at 201-555-0199'), { code: 'reply_contains_phone', status: 400 });
    await assert.rejects(reply(conv, 'Book at example.com'), { code: 'reply_contains_link', status: 400 });
    await assert.rejects(reply(conv, '20% off this week'), { code: 'reply_marketing', status: 400 });
    assert.equal(await prisma.smsConversationMessage.count({ where: { conversationId: conv.id, direction: 'outbound' } }), 0);
    assert.equal(await prisma.smsOutbox.count({ where: { toE164: from } }), 0);
  });

  it('STOP blocks a new reply, and a STOP after enqueue stops the send before the provider', async () => {
    const from = phone();
    await consented(from);
    await inbound(from);
    const conv = await conversationFor(from);
    const queued = await reply(conv, 'Queued before STOP');
    await suppressPhone(from);
    try {
      await assert.rejects(reply(conv, 'after STOP'), { code: 'sms_suppressed', status: 403 });
      const provider = providerDouble();
      const row = await claimSmsById(prisma, queued.outboxId, new Date());
      const result = await processClaimedSms(row, { prisma, env: ENV, provider });
      assert.equal(result.reason, 'suppressed');
      assert.equal(provider.calls, 0);
      const thread = await conversations.loadThread(prisma, conv.id, { now: T0, env: ENV });
      assert.equal(thread.eligibility.reason, 'sms_suppressed');
      assert.equal(thread.messages.at(-1).status, 'failed');
    } finally {
      await clearSuppression(from);
    }
  });

  it('shows the real delivery status, including a carrier failure', async () => {
    const from = phone();
    await consented(from);
    await inbound(from);
    const conv = await conversationFor(from);
    const sent = await reply(conv, 'See you at 9');
    assert.equal(sent.status, 'accepted');
    const row = await claimSmsById(prisma, sent.outboxId, new Date());
    const result = await processClaimedSms(row, { prisma, env: ENV, provider: providerDouble('queued') });
    const providerSid = result.outbox.providerMessageSid;
    await applyStatusCallback({ providerMessageSid: providerSid, providerStatus: 'sent' }, { prisma });
    await applyStatusCallback({ providerMessageSid: providerSid, providerStatus: 'undelivered', errorCode: '30006' }, { prisma });
    const thread = await conversations.loadThread(prisma, conv.id, { now: T0, env: ENV });
    const out = thread.messages.find((m) => m.direction === 'outbound');
    assert.equal(out.status, 'failed');
    assert.equal(out.errorCode, '30006');
    assert.equal(out.segments, 1);
    assert.equal(out.estimatedCostMicros, conversations.OUTBOUND_SEGMENT_MICROS);
    assert.equal(thread.usage.conversation.used, 1);
  });

  it('rejects a reply above 3 segments before anything is stored', async () => {
    const from = phone();
    await inbound(from);
    const conv = await conversationFor(from);
    await assert.rejects(reply(conv, 'õ'.repeat(250)), { code: 'reply_too_many_segments' });
    assert.equal(await prisma.smsConversationMessage.count({ where: { conversationId: conv.id, direction: 'outbound' } }), 0);
  });

  it('end to end through the admin endpoint: resolve, thread, reply', async () => {
    const from = phone();
    await consented(from);
    const r = await inbound(from, 'Can you come at 10?');
    const token = r.twiml.match(/admin-sms-reply\.html#([A-Za-z0-9_-]+)/)[1];
    endpoint.__setDependenciesForTests({
      env: ENV, prisma, now: T0, kick: false, verifyAdminRequest: async () => ({ ok: true, username: 'owner' }),
    });
    const post = (body) => endpoint.handler({ httpMethod: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    const resolved = JSON.parse((await post({ action: 'resolve', token })).body);
    assert.equal(resolved.ok, true);
    const threadRes = await endpoint.handler({ httpMethod: 'GET', queryStringParameters: { view: 'thread', conversationId: resolved.conversationId } });
    const thread = JSON.parse(threadRes.body);
    assert.equal(thread.conversation.recipient, `···· ${last4(from)}`);
    assert.equal(JSON.stringify(thread).includes(from), false, 'full phone never sent to the page');
    const res = await post({
      action: 'reply', conversationId: resolved.conversationId, text: 'Yes, 10 works',
      clientRequestId: requestId('e2e'), expectedRecipientLast4: thread.conversation.recipientLast4,
    });
    assert.equal(res.statusCode, 201);
    const audits = await prisma.auditEvent.findMany({ where: { action: { in: ['sms.owner_reply', 'sms.reply_link_opened'] } } });
    assert.ok(audits.length >= 2);
    assert.ok(audits.every((a) => !JSON.stringify(a.detail).includes('10 works') && !JSON.stringify(a.detail).includes(from)));
    const expired = await (async () => {
      endpoint.__setDependenciesForTests({ env: ENV, prisma, now: new Date(T0.getTime() + 80 * HOUR), verifyAdminRequest: async () => ({ ok: true, username: 'owner' }) });
      return post({ action: 'resolve', token });
    })();
    assert.equal(expired.statusCode, 410);
    await prisma.auditEvent.deleteMany({ where: { action: { in: ['sms.owner_reply', 'sms.reply_link_opened'] } } });
  });

  it('purges conversation content after 180 days and keeps recent rows', async () => {
    const oldPhone = phone();
    const newPhone = phone();
    await consented(oldPhone);
    await inbound(oldPhone, 'old text', new Date(T0.getTime() - 200 * 24 * HOUR));
    const oldConv = await conversationFor(oldPhone);
    await prisma.smsConversation.update({ where: { id: oldConv.id }, data: { lastInboundAt: T0 } });
    await reply(oldConv, 'old reply', { now: new Date(T0.getTime() - 1000) });
    await prisma.smsConversationMessage.updateMany({ where: { conversationId: oldConv.id }, data: { createdAt: new Date(T0.getTime() - 200 * 24 * HOUR) } });
    await prisma.smsOutbox.updateMany({ where: { toE164: oldPhone }, data: { createdAt: new Date(T0.getTime() - 200 * 24 * HOUR) } });
    await prisma.$executeRawUnsafe('UPDATE "SmsConversation" SET "updatedAt" = $1 WHERE id = $2', new Date(T0.getTime() - 200 * 24 * HOUR), oldConv.id);
    await inbound(newPhone, 'new text', T0);

    const run = () => conversations.runConversationRetention({ env: ENV, prisma, now: T0, ignorePreview: true });
    const res = await run();
    assert.equal(res.ok, true);
    assert.equal(res.messages, 2);
    assert.equal(res.conversations, 1);
    assert.equal(res.outboxBodies, 1);
    assert.equal(await conversationFor(oldPhone), null);
    assert.ok(await conversationFor(newPhone));
    const outbox = await prisma.smsOutbox.findFirst({ where: { toE164: oldPhone } });
    assert.deepEqual(outbox.templateData, { purged: true });
    const again = await run();
    assert.equal(again.outboxBodies, 0, 'idempotent');
  });
});
