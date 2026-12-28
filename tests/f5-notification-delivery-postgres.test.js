'use strict';

/**
 * F5 minimum (notification delivery state) on real PostgreSQL.
 *
 * Covers: attempt identity written before the provider call, interruption
 * during a send, concurrency, callbacks out of order and duplicated, the
 * Resend idempotency window and its expiry, 180-day retention, the owner
 * resolution view, and rollback (gate off never re-sends an ambiguous row).
 * No provider call leaves the process: Twilio and Resend are in-test doubles.
 *
 * Runs in CI (integration / full-test). Locally it needs DATABASE_URL on a
 * disposable database; without one it is skipped outside CI.
 */

const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { createIsolatedPrismaClient, prismaConfigured, poolOptions } = require('../netlify/lib/prisma');

const outbox = require('../netlify/lib/sms-outbox');
const email = require('../netlify/lib/email-delivery');
const state = require('../netlify/lib/notification-delivery-state');
const retention = require('../netlify/lib/notification-retention');
const endpoint = require('../netlify/functions/admin-notification-deliveries');
const { TEMPLATE_KEYS } = require('../netlify/lib/sms-templates');

const configured = prismaConfigured();
const skip = !configured && process.env.CI !== 'true'
  ? 'DATABASE_URL not set (disposable PostgreSQL required; runs in CI)'
  : false;

const RUN = `f5${Date.now().toString(36)}`;
const T0 = new Date('2026-12-28T15:00:00Z');
const MIN = 60_000;
const HOUR = 60 * MIN;

const SEND_ENV = Object.freeze({
  CONTEXT: 'production',
  BRANCH: 'master',
  URL: 'https://cardetail1.com',
  TWILIO_OUTBOX_ENABLED: 'true',
  TWILIO_ENABLED: 'true',
  TWILIO_PRODUCTION_SENDS_ENABLED: 'true',
  TWILIO_ACCOUNT_SID: 'AC00000000000000000000000000000000',
  TWILIO_API_KEY: 'SK00000000000000000000000000000000',
  TWILIO_API_SECRET: 'test-only-secret',
  TWILIO_MESSAGING_SERVICE_SID: 'MG00000000000000000000000000000000',
  TWILIO_STATUS_CALLBACK_URL: 'https://cardetail1.com/.netlify/functions/twilio-status-callback',
});
const ON = Object.freeze({ ...SEND_ENV, [state.FLAG_ENV]: 'true' });
const OFF = SEND_ENV;
const MAIL_ON = Object.freeze({ [state.FLAG_ENV]: 'true', RESEND_API_KEY: 're_test_only', RESEND_FROM: 'Cardetail1 <test@example.com>' });

let prisma;
let seq = 0;

function sid() {
  seq += 1;
  return `SM${(RUN + String(seq)).replace(/[^A-Za-z0-9]/g, '').padStart(32, '0').slice(-32)}`;
}

async function enqueue(label, extra = {}) {
  seq += 1;
  const r = await outbox.enqueueSms({
    idempotencyKey: `${RUN}.${label}.${seq}`,
    audience: 'admin',
    consentGranted: true,
    toE164: '+12015550123',
    templateKey: TEMPLATE_KEYS.ADMIN_BOOKING,
    templateData: { bookingRef: `CD1-${RUN}-${seq}`, customerName: 'Customer' },
    ...extra,
  }, { prisma, env: OFF });
  assert.equal(r.queued, true);
  return r.outbox;
}

function twilio(behaviour = {}) {
  const calls = [];
  return {
    calls,
    ok: true,
    async send(msg) {
      calls.push(msg);
      if (behaviour.before) await behaviour.before(msg);
      if (behaviour.throws) throw behaviour.throws();
      return { sid: sid(), status: behaviour.status || 'queued' };
    },
  };
}

function httpError(status, code) {
  const e = new Error(`twilio ${status}`);
  e.status = status;
  if (code) e.code = code;
  return e;
}

/** Resend double: each call consumes the next scripted response. */
function resend(script) {
  const calls = [];
  const queue = [...script];
  const fetchImpl = async (url, init) => {
    calls.push({ url, headers: init.headers, body: init.body });
    const next = queue.length > 1 ? queue.shift() : queue[0];
    if (typeof next === 'function') return next({ url, init, calls });
    if (next && next.throws) throw next.throws;
    return {
      status: next.status,
      async json() { return next.body || {}; },
    };
  };
  return { calls, fetch: fetchImpl };
}
const OK = (id = `em_${RUN}`) => ({ status: 200, body: { id } });

function mail(label, extra = {}) {
  seq += 1;
  return {
    idempotencyKey: `${RUN}:${label}:${seq}:email`,
    bookingId: `CD1-${RUN}-${seq}`,
    templateKey: 'booking.confirmed',
    to: `customer${seq}@example.com`,
    subject: 'Your appointment',
    text: 'Confirmed.',
    ...extra,
  };
}

function assertSmsAmbiguous(row) {
  assert.equal(row.status, 'failed', 'ambiguous SMS is stored as failed (rollback compatible)');
  assert.ok(row.ambiguousAt, 'and marked ambiguous explicitly');
  assert.equal(state.smsDisplayState(row), 'ambiguous');
}

async function wipe() {
  await prisma.smsOutbox.deleteMany({ where: { idempotencyKey: { startsWith: RUN } } });
  await prisma.notificationDelivery.deleteMany({ where: { idempotencyKey: { startsWith: RUN } } });
  await prisma.auditEvent.deleteMany({ where: { action: 'notification.delivery_resolved', actor: { startsWith: `admin:${RUN}` } } });
}

describe('F5 notification delivery state on PostgreSQL', { skip }, () => {
  // Own schema: the outbox worker drains every claimable row, so sharing the
  // public tables with suites that run in parallel would mix their rows.
  const SCHEMA = `f5_${RUN.toLowerCase()}`;
  let owner;
  before(async () => {
    owner = createIsolatedPrismaClient(); // refuses anything but a disposable database
    const q = (t) => `"${SCHEMA}"."${t}"`;
    for (const sql of [
      `CREATE SCHEMA "${SCHEMA}"`,
      `CREATE TYPE ${q('SmsOutboxStatus')} AS ENUM ('accepted', 'sent', 'delivered', 'failed')`,
      `CREATE TYPE ${q('NotificationDeliveryStatus')} AS ENUM ('claimed', 'submitting', 'accepted', 'ambiguous', 'failed_retryable', 'failed_permanent', 'suppressed')`,
      `CREATE TABLE ${q('SmsOutbox')} (LIKE public."SmsOutbox" INCLUDING DEFAULTS INCLUDING CONSTRAINTS)`,
      `ALTER TABLE ${q('SmsOutbox')} ALTER COLUMN "status" DROP DEFAULT,
        ALTER COLUMN "status" TYPE ${q('SmsOutboxStatus')} USING "status"::text::${q('SmsOutboxStatus')},
        ALTER COLUMN "status" SET DEFAULT 'accepted',
        ADD PRIMARY KEY ("id"), ADD UNIQUE ("idempotencyKey"), ADD UNIQUE ("providerMessageSid"), ADD UNIQUE ("submitAttemptId")`,
      `CREATE TABLE ${q('NotificationDelivery')} (LIKE public."NotificationDelivery" INCLUDING DEFAULTS INCLUDING CONSTRAINTS)`,
      `ALTER TABLE ${q('NotificationDelivery')} ALTER COLUMN "status" DROP DEFAULT,
        ALTER COLUMN "status" TYPE ${q('NotificationDeliveryStatus')} USING "status"::text::${q('NotificationDeliveryStatus')},
        ALTER COLUMN "status" SET DEFAULT 'claimed',
        ADD PRIMARY KEY ("id"), ADD UNIQUE ("idempotencyKey"), ADD UNIQUE ("providerIdempotencyKey")`,
      `CREATE TABLE ${q('AuditEvent')} (LIKE public."AuditEvent" INCLUDING DEFAULTS INCLUDING CONSTRAINTS)`,
      `ALTER TABLE ${q('AuditEvent')} ADD PRIMARY KEY ("id")`,
    ]) await owner.$executeRawUnsafe(sql);
    const { PrismaClient } = require('@prisma/client');
    const { PrismaPg } = require('@prisma/adapter-pg');
    const url = process.env.DATABASE_URL;
    prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: url, ...poolOptions(url), max: 8 }, { schema: SCHEMA }) });
  });
  after(async () => {
    endpoint.__setDependenciesForTests(null);
    if (prisma) await prisma.$disconnect();
    if (owner) {
      await owner.$executeRawUnsafe(`DROP SCHEMA IF EXISTS "${SCHEMA}" CASCADE`);
      await owner.$disconnect();
    }
  });
  beforeEach(async () => { await wipe(); });

  describe('SMS', () => {
    it('writes the attempt identity before the provider call and names it in the callback URL', async () => {
      const row = await enqueue('identity');
      let seenAtSend = null;
      const provider = twilio({ before: async () => { seenAtSend = await prisma.smsOutbox.findUnique({ where: { id: row.id } }); } });
      const claimed = await outbox.claimSmsById(prisma, row.id);
      const r = await outbox.processClaimedSms(claimed, { prisma, env: ON, provider });
      assert.equal(r.ok, true);
      assert.ok(seenAtSend.submitStartedAt, 'submitStartedAt persisted before send');
      assert.match(seenAtSend.submitAttemptId, /^[0-9a-f-]{36}$/);
      assert.equal(seenAtSend.submitBodyHash.length, 64);
      assert.deepEqual(provider.calls[0].callbackParams, { o: row.id, a: seenAtSend.submitAttemptId });
      const saved = await prisma.smsOutbox.findUnique({ where: { id: row.id } });
      assert.equal(state.smsDisplayState(saved), 'accepted_by_provider');
    });

    it('a timeout during the send becomes ambiguous and is never sent again, gate on or off', async () => {
      const row = await enqueue('timeout');
      const provider = twilio({ throws: () => Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }) });
      const r = await outbox.processSmsOutbox({ prisma, env: ON, provider });
      assert.equal(r.results[0].ambiguous, true);
      const saved = await prisma.smsOutbox.findUnique({ where: { id: row.id } });
      assertSmsAmbiguous(saved);
      assert.equal(saved.lastErrorCode, 'ECONNRESET');
      const later = twilio();
      for (const env of [ON, OFF]) {
        const again = await outbox.processSmsOutbox({ prisma, env, provider: later, now: new Date(Date.now() + 2 * HOUR) });
        assert.equal(again.processed, 0);
      }
      assert.equal(later.calls.length, 0);
      assert.equal(await outbox.claimSmsById(prisma, row.id, new Date(Date.now() + 2 * HOUR)), null);
    });

    it('a 5xx from Twilio is ambiguous (no automatic retry)', async () => {
      const row = await enqueue('5xx');
      const r = await outbox.processSmsOutbox({ prisma, env: ON, provider: twilio({ throws: () => httpError(503) }) });
      assert.equal(r.results[0].ambiguous, true);
      assertSmsAmbiguous((await prisma.smsOutbox.findUnique({ where: { id: row.id } })));
    });

    it('an interrupted send (process stopped after the call) is classified ambiguous with the gate off, and Twilio binds it', async () => {
      const row = await enqueue('interrupted');
      const claimed = await outbox.claimSmsById(prisma, row.id);
      const attempt = await outbox.persistSmsSubmitIdentity(prisma, claimed, 'body');
      assert.ok(attempt);
      // The function stops here: no outcome is written. The lease expires.
      const later = new Date(Date.now() + 5 * MIN);
      const provider = twilio();
      const run = await outbox.processSmsOutbox({ prisma, env: OFF, provider, now: later });
      assert.equal(run.processed, 0);
      assert.equal(provider.calls.length, 0);
      let saved = await prisma.smsOutbox.findUnique({ where: { id: row.id } });
      assertSmsAmbiguous(saved);
      assert.equal(saved.lastErrorCode, 'submit_interrupted');
      // The cancel path must not call it superseded either.
      // Twilio's callback names the attempt: the SID is bound from the provider itself.
      const messageSid = sid();
      const cb = await outbox.applyStatusCallback({ providerMessageSid: messageSid, providerStatus: 'delivered', outboxId: row.id, attemptId: attempt.attemptId }, { prisma });
      assert.equal(cb.ok, true);
      saved = await prisma.smsOutbox.findUnique({ where: { id: row.id } });
      assert.equal(saved.providerMessageSid, messageSid);
      assert.equal(saved.status, 'delivered');
      assert.equal(state.smsDisplayState(saved), 'delivered');
    });

    it('a callback naming another attempt binds nothing', async () => {
      const row = await enqueue('wrong-attempt');
      const claimed = await outbox.claimSmsById(prisma, row.id);
      await outbox.persistSmsSubmitIdentity(prisma, claimed, 'body');
      const r = await outbox.applyStatusCallback({ providerMessageSid: sid(), providerStatus: 'delivered', outboxId: row.id, attemptId: '00000000-0000-4000-8000-000000000000' }, { prisma });
      assert.equal(r.statusCode, 404);
      assert.equal((await prisma.smsOutbox.findUnique({ where: { id: row.id } })).providerMessageSid, null);
    });

    it('no record at the provider is never proof: without a callback the row stays ambiguous', async () => {
      const row = await enqueue('silent');
      await outbox.processSmsOutbox({ prisma, env: ON, provider: twilio({ throws: () => new Error('timeout') }) });
      for (let i = 1; i <= 5; i += 1) {
        await outbox.processSmsOutbox({ prisma, env: ON, provider: twilio(), now: new Date(Date.now() + i * 24 * HOUR) });
      }
      assertSmsAmbiguous((await prisma.smsOutbox.findUnique({ where: { id: row.id } })));
    });

    it('callbacks out of order and duplicated never move a final status back', async () => {
      const row = await enqueue('order');
      const provider = twilio();
      await outbox.processSmsOutbox({ prisma, env: ON, provider });
      const saved = await prisma.smsOutbox.findUnique({ where: { id: row.id } });
      const s = saved.providerMessageSid;
      for (const status of ['delivered', 'sent', 'queued', 'delivered', 'failed']) {
        const r = await outbox.applyStatusCallback({ providerMessageSid: s, providerStatus: status }, { prisma });
        assert.equal(r.ok, true);
      }
      const final = await prisma.smsOutbox.findUnique({ where: { id: row.id } });
      assert.equal(final.status, 'delivered');
    });

    it('a 429 is a definite refusal: identity released and the next claim sends once', async () => {
      const row = await enqueue('429');
      const r = await outbox.processSmsOutbox({ prisma, env: ON, provider: twilio({ throws: () => httpError(429) }) });
      assert.equal(r.results[0].retryable, true);
      let saved = await prisma.smsOutbox.findUnique({ where: { id: row.id } });
      assert.equal(saved.status, 'accepted');
      assert.equal(saved.submitStartedAt, null);
      const provider = twilio();
      await outbox.processSmsOutbox({ prisma, env: ON, provider, now: new Date(Date.now() + HOUR) });
      assert.equal(provider.calls.length, 1);
      saved = await prisma.smsOutbox.findUnique({ where: { id: row.id } });
      assert.ok(saved.providerMessageSid);
      assert.equal(saved.attemptCount, 2);
    });

    it('a 4xx refusal fails without retry', async () => {
      const row = await enqueue('400');
      await outbox.processSmsOutbox({ prisma, env: ON, provider: twilio({ throws: () => httpError(400, 21211) }) });
      const saved = await prisma.smsOutbox.findUnique({ where: { id: row.id } });
      assert.equal(saved.status, 'failed');
      assert.equal(state.smsDisplayState(saved), 'failed');
    });

    it('concurrent workers send every row exactly once, each with its own attempt identity', async () => {
      const rows = [];
      for (let i = 0; i < 6; i += 1) rows.push(await enqueue('concurrent'));
      const provider = twilio({ before: () => new Promise((r) => setTimeout(r, 20)) });
      const runs = await Promise.all([0, 1, 2, 3].map(() => outbox.processSmsOutbox({ prisma, env: ON, provider, limit: 10 })));
      assert.equal(runs.reduce((n, r) => n + r.processed, 0), 6);
      assert.equal(provider.calls.length, 6);
      assert.equal(new Set(provider.calls.map((c) => c.callbackParams.o)).size, 6);
      const saved = await prisma.smsOutbox.findMany({ where: { id: { in: rows.map((r) => r.id) } } });
      assert.equal(new Set(saved.map((r) => r.submitAttemptId)).size, 6);
      assert.ok(saved.every((r) => r.providerMessageSid && r.attemptCount === 1));
    });

    it('a sender that lost its lease never calls Twilio', async () => {
      const row = await enqueue('lease');
      const claimed = await outbox.claimSmsById(prisma, row.id);
      await prisma.smsOutbox.update({ where: { id: row.id }, data: { leaseToken: 'someone-else' } });
      const provider = twilio();
      const r = await outbox.processClaimedSms(claimed, { prisma, env: ON, provider });
      assert.equal(r.reason, 'submit_identity_not_recorded');
      assert.equal(provider.calls.length, 0);
    });

    it('cancelUnsentSms leaves a started attempt alone', async () => {
      const row = await enqueue('cancel');
      const claimed = await outbox.claimSmsById(prisma, row.id);
      await outbox.persistSmsSubmitIdentity(prisma, claimed, 'body');
      await prisma.smsOutbox.update({ where: { id: row.id }, data: { leaseExpiresAt: new Date(Date.now() - MIN) } });
      const r = await outbox.cancelUnsentSms(row.idempotencyKey, { prisma });
      assert.equal(r.cancelled, false);
    });

    it('gate off keeps the legacy send path for new rows', async () => {
      const row = await enqueue('legacy');
      const provider = twilio();
      await outbox.processSmsOutbox({ prisma, env: OFF, provider });
      const saved = await prisma.smsOutbox.findUnique({ where: { id: row.id } });
      assert.equal(provider.calls.length, 1);
      assert.equal(provider.calls[0].callbackParams, undefined);
      assert.equal(saved.submitStartedAt, null);
      assert.ok(saved.providerMessageSid);
    });
  });

  describe('E-mail (Resend idempotency)', () => {
    it('writes the row before the call, sends with the stable Idempotency-Key, and never sends twice', async () => {
      const input = mail('first');
      let rowAtCall = null;
      const double = resend([async () => {
        rowAtCall = await prisma.notificationDelivery.findUnique({ where: { idempotencyKey: input.idempotencyKey } });
        return { status: 200, async json() { return { id: 'em_first' }; } };
      }]);
      const r = await email.sendTrackedEmail(input, { prisma, env: MAIL_ON, fetch: double.fetch, now: T0 });
      assert.equal(r.sent, true);
      assert.equal(rowAtCall.status, 'submitting');
      assert.equal(rowAtCall.attemptCount, 1);
      assert.equal(double.calls[0].headers['Idempotency-Key'], email.providerKeyFor(input.idempotencyKey));
      const saved = await prisma.notificationDelivery.findUnique({ where: { idempotencyKey: input.idempotencyKey } });
      assert.equal(saved.status, 'accepted');
      assert.equal(saved.requestPayload, null, 'stored request cleared once accepted');
      assert.notEqual(saved.recipientHash, input.to);
      assert.equal(state.emailDisplayState(saved), 'accepted_by_provider');
      const again = await email.sendTrackedEmail({ ...input, text: 'different body' }, { prisma, env: MAIL_ON, fetch: double.fetch, now: T0 });
      assert.equal(again.sent, true);
      assert.equal(double.calls.length, 1);
    });

    it('a timeout is ambiguous; the worker retries inside the window with the identical request and key', async () => {
      const input = mail('timeout');
      const double = resend([{ throws: Object.assign(new Error('aborted'), { name: 'TimeoutError' }) }, OK('em_retry')]);
      const r = await email.sendTrackedEmail(input, { prisma, env: MAIL_ON, fetch: double.fetch, now: T0 });
      assert.equal(r.ambiguous, true);
      // An inline call (repair, manual retry) does not pre-empt the scheduled retry.
      const inline = await email.sendTrackedEmail(input, { prisma, env: MAIL_ON, fetch: double.fetch, now: new Date(T0.getTime() + 10 * MIN) });
      assert.equal(inline.ambiguous, true);
      assert.equal(double.calls.length, 1);
      const w = await email.processEmailDeliveries({ prisma, env: MAIL_ON, fetch: double.fetch, now: new Date(T0.getTime() + 10 * MIN) });
      assert.equal(w.processed, 1);
      assert.equal(double.calls.length, 2);
      assert.equal(double.calls[1].body, double.calls[0].body);
      assert.equal(double.calls[1].headers['Idempotency-Key'], double.calls[0].headers['Idempotency-Key']);
      const saved = await prisma.notificationDelivery.findUnique({ where: { idempotencyKey: input.idempotencyKey } });
      assert.equal(saved.status, 'accepted');
      assert.equal(saved.uncertainAttempts, 1);
    });

    it('after the safe window an ambiguous e-mail is never retried and its stored request is cleared', async () => {
      const input = mail('expiry');
      const double = resend([{ throws: new Error('ECONNRESET') }, { status: 500, body: { name: 'application_error' } }]);
      await email.sendTrackedEmail(input, { prisma, env: MAIL_ON, fetch: double.fetch, now: T0 });
      const late = new Date(T0.getTime() + state.SAFE_RETRY_WINDOW_MS + MIN);
      const w = await email.processEmailDeliveries({ prisma, env: MAIL_ON, fetch: double.fetch, now: late });
      assert.equal(w.processed, 0);
      assert.equal(w.closed, 1);
      assert.equal(double.calls.length, 1);
      const saved = await prisma.notificationDelivery.findUnique({ where: { idempotencyKey: input.idempotencyKey } });
      assert.equal(saved.status, 'ambiguous');
      assert.equal(saved.requestPayload, null);
      const inline = await email.sendTrackedEmail(input, { prisma, env: MAIL_ON, fetch: double.fetch, now: new Date(late.getTime() + HOUR) });
      assert.equal(inline.ambiguous, true);
      await email.processEmailDeliveries({ prisma, env: MAIL_ON, fetch: double.fetch, now: new Date(late.getTime() + 48 * HOUR) });
      assert.equal(double.calls.length, 1);
    });

    it('a retry scheduled near the end of the window is dropped once the window closes', async () => {
      const input = mail('edge');
      const double = resend([{ throws: new Error('ECONNRESET') }]);
      await email.sendTrackedEmail(input, { prisma, env: MAIL_ON, fetch: double.fetch, now: T0 });
      await prisma.notificationDelivery.update({
        where: { idempotencyKey: input.idempotencyKey },
        data: { nextAttemptAt: new Date(T0.getTime() + state.SAFE_RETRY_WINDOW_MS + 5 * MIN) },
      });
      await email.processEmailDeliveries({ prisma, env: MAIL_ON, fetch: double.fetch, now: new Date(T0.getTime() + state.SAFE_RETRY_WINDOW_MS + 10 * MIN) });
      assert.equal(double.calls.length, 1);
    });

    it('a 429 is retried inside the window; a refusal until the window closes ends as failed', async () => {
      const ok = mail('429-ok');
      const d1 = resend([{ status: 429, body: { name: 'rate_limit_exceeded' } }, OK('em_429')]);
      const r1 = await email.sendTrackedEmail(ok, { prisma, env: MAIL_ON, fetch: d1.fetch, now: T0 });
      assert.equal(r1.retryable, true);
      let saved = await prisma.notificationDelivery.findUnique({ where: { idempotencyKey: ok.idempotencyKey } });
      assert.equal(state.emailDisplayState(saved), 'retry_scheduled');
      await email.processEmailDeliveries({ prisma, env: MAIL_ON, fetch: d1.fetch, now: new Date(T0.getTime() + 5 * MIN) });
      saved = await prisma.notificationDelivery.findUnique({ where: { idempotencyKey: ok.idempotencyKey } });
      assert.equal(saved.status, 'accepted');

      const refused = mail('429-closed');
      const d2 = resend([{ status: 429, body: { name: 'daily_quota_exceeded' } }]);
      await email.sendTrackedEmail(refused, { prisma, env: MAIL_ON, fetch: d2.fetch, now: T0 });
      await email.processEmailDeliveries({ prisma, env: MAIL_ON, fetch: d2.fetch, now: new Date(T0.getTime() + state.SAFE_RETRY_WINDOW_MS + MIN) });
      saved = await prisma.notificationDelivery.findUnique({ where: { idempotencyKey: refused.idempotencyKey } });
      assert.equal(saved.status, 'failed_permanent');
      assert.equal(state.emailDisplayState(saved), 'failed');
    });

    it('a validation refusal fails at once; an idempotency conflict is ambiguous without retry', async () => {
      const bad = mail('422');
      await email.sendTrackedEmail(bad, { prisma, env: MAIL_ON, fetch: resend([{ status: 422, body: { name: 'validation_error' } }]).fetch, now: T0 });
      assert.equal((await prisma.notificationDelivery.findUnique({ where: { idempotencyKey: bad.idempotencyKey } })).status, 'failed_permanent');
      const conflict = mail('409');
      const d = resend([{ status: 409, body: { name: 'invalid_idempotent_request' } }]);
      const r = await email.sendTrackedEmail(conflict, { prisma, env: MAIL_ON, fetch: d.fetch, now: T0 });
      assert.equal(r.ambiguous, true);
      const saved = await prisma.notificationDelivery.findUnique({ where: { idempotencyKey: conflict.idempotencyKey } });
      assert.equal(saved.nextAttemptAt, null);
      await email.processEmailDeliveries({ prisma, env: MAIL_ON, fetch: d.fetch, now: new Date(T0.getTime() + HOUR) });
      assert.equal(d.calls.length, 1);
    });

    it('an interrupted call is ambiguous and retried in the window with the same key and body', async () => {
      const input = mail('interrupted');
      // The process stops while the call is in flight: the row stays "submitting".
      const hang = resend([() => new Promise(() => {})]);
      email.sendTrackedEmail(input, { prisma, env: MAIL_ON, fetch: hang.fetch, now: T0 }).catch(() => {});
      for (let i = 0; i < 50 && !hang.calls.length; i += 1) await new Promise((r) => setTimeout(r, 20));
      assert.equal(hang.calls.length, 1);
      const double = resend([OK('em_after_crash')]);
      const w = await email.processEmailDeliveries({ prisma, env: MAIL_ON, fetch: double.fetch, now: new Date(T0.getTime() + 5 * MIN) });
      assert.equal(w.interrupted, 1);
      assert.equal(double.calls.length, 1);
      assert.equal(double.calls[0].body, hang.calls[0].body);
      assert.equal(double.calls[0].headers['Idempotency-Key'], hang.calls[0].headers['Idempotency-Key']);
    });

    it('concurrent senders of the same key make one provider call', async () => {
      const input = mail('race');
      const double = resend([async () => { await new Promise((r) => setTimeout(r, 40)); return { status: 200, async json() { return { id: 'em_race' }; } }; }]);
      const results = await Promise.all([0, 1, 2, 3, 4].map(() => email.sendTrackedEmail(input, { prisma, env: MAIL_ON, fetch: double.fetch, now: T0 })));
      assert.equal(double.calls.length, 1);
      assert.equal(results.filter((r) => r.sent).length >= 1, true);
      assert.ok(results.every((r) => r.sent || r.pending));
    });

    it('without the ledger nothing is sent', async () => {
      const double = resend([OK()]);
      const r = await email.sendTrackedEmail(mail('nodb'), { prisma: {}, env: MAIL_ON, fetch: double.fetch, now: T0 });
      assert.equal(r.sent, false);
      assert.equal(double.calls.length, 0);
    });

    it('gate off: the worker does nothing', async () => {
      const input = mail('off');
      await email.sendTrackedEmail(input, { prisma, env: MAIL_ON, fetch: resend([{ throws: new Error('reset') }]).fetch, now: T0 });
      const double = resend([OK()]);
      const w = await email.processEmailDeliveries({ prisma, env: { ...MAIL_ON, [state.FLAG_ENV]: '' }, fetch: double.fetch, now: new Date(T0.getTime() + 10 * MIN) });
      assert.equal(w.skipped, true);
      assert.equal(double.calls.length, 0);
    });
  });

  describe('Late callbacks', () => {
    it('a late Twilio report settles an ambiguous text, also after an owner resolution (which is kept)', async () => {
      const a = await enqueue('late-a');
      const b = await enqueue('late-b');
      await outbox.processSmsOutbox({ prisma, env: ON, provider: twilio({ throws: () => new Error('timeout') }) });
      const [ra, rb] = await Promise.all([a, b].map((r) => prisma.smsOutbox.findUnique({ where: { id: r.id } })));
      assertSmsAmbiguous(ra);
      assertSmsAmbiguous(rb);
      // a: Twilio reports a failure for the attempt -> definite failure, resend allowed.
      const sa = sid();
      await outbox.applyStatusCallback({ providerMessageSid: sa, providerStatus: 'failed', errorCode: '30003', outboxId: a.id, attemptId: ra.submitAttemptId }, { prisma });
      let saved = await prisma.smsOutbox.findUnique({ where: { id: a.id } });
      assert.equal(saved.status, 'failed');
      assert.equal(saved.resolution, state.PROVIDER_RESOLUTION);
      assert.equal(state.smsDisplayState(saved), 'failed');
      assert.equal(state.smsResendAllowed(saved), true);
      // b: owner says "not received", then a late delivery report arrives.
      await prisma.smsOutbox.update({ where: { id: b.id }, data: { resolvedAt: new Date(), resolvedBy: 'admin:owner', resolution: 'confirmed_not_received' } });
      const sb = sid();
      await outbox.applyStatusCallback({ providerMessageSid: sb, providerStatus: 'delivered', outboxId: b.id, attemptId: rb.submitAttemptId }, { prisma });
      saved = await prisma.smsOutbox.findUnique({ where: { id: b.id } });
      assert.equal(saved.status, 'delivered');
      assert.equal(saved.resolution, 'confirmed_not_received', 'owner resolution kept');
      assert.equal(state.smsDisplayState(saved), 'delivered');
      // Duplicate and older reports change nothing.
      for (const st of ['sent', 'failed', 'delivered']) await outbox.applyStatusCallback({ providerMessageSid: sb, providerStatus: st }, { prisma });
      assert.equal((await prisma.smsOutbox.findUnique({ where: { id: b.id } })).status, 'delivered');
    });
  });

  describe('Rollback: flag OFF after real use', () => {
    it('nothing pending is sent, in-flight records are settled, and turning it back on resends nothing', async () => {
      // Real use with the gate on.
      const smsAmb = await enqueue('rb-amb');
      await outbox.processSmsOutbox({ prisma, env: ON, provider: twilio({ throws: () => new Error('timeout') }) });
      const smsFlight = await enqueue('rb-flight');
      await outbox.persistSmsSubmitIdentity(prisma, await outbox.claimSmsById(prisma, smsFlight.id), 'body');
      const m1 = mail('rb-amb');
      await email.sendTrackedEmail(m1, { prisma, env: MAIL_ON, fetch: resend([{ throws: new Error('ECONNRESET') }]).fetch, now: T0 });
      const m2 = mail('rb-429');
      await email.sendTrackedEmail(m2, { prisma, env: MAIL_ON, fetch: resend([{ status: 429, body: { name: 'rate_limit_exceeded' } }]).fetch, now: T0 });
      const m3 = mail('rb-flight');
      await email.sendTrackedEmail(m3, { prisma, env: MAIL_ON, fetch: resend([{ throws: new Error('ECONNRESET') }]).fetch, now: T0 });
      await prisma.notificationDelivery.update({ where: { idempotencyKey: m3.idempotencyKey }, data: { status: 'submitting', leaseExpiresAt: new Date(T0.getTime() + MIN) } });

      // Gate off. SMS worker and e-mail step run on every cycle.
      const sms = twilio();
      const mailOff = resend([OK()]);
      const MAIL_OFF = { ...MAIL_ON, [state.FLAG_ENV]: '' };
      const later = new Date(Date.now() + 5 * MIN);
      await outbox.processSmsOutbox({ prisma, env: OFF, provider: sms, now: later });
      await email.processEmailDeliveries({ prisma, env: MAIL_OFF, fetch: mailOff.fetch, now: new Date(T0.getTime() + 5 * MIN) });
      assert.equal(sms.calls.length, 0);
      assert.equal(mailOff.calls.length, 0);
      assertSmsAmbiguous(await prisma.smsOutbox.findUnique({ where: { id: smsFlight.id } }));
      assert.equal((await prisma.notificationDelivery.findUnique({ where: { idempotencyKey: m3.idempotencyKey } })).status, 'ambiguous');

      // The rollback gate's conditions, for this run's rows.
      const mine = { idempotencyKey: { startsWith: RUN } };
      const counts = {
        sms_in_flight: await prisma.smsOutbox.count({ where: { ...mine, status: 'accepted', submitStartedAt: { not: null }, providerMessageSid: null } }),
        email_submitting: await prisma.notificationDelivery.count({ where: { ...mine, status: 'submitting' } }),
        sms_ambiguous_open: await prisma.smsOutbox.count({ where: { ...mine, status: 'failed', ambiguousAt: { not: null }, resolvedAt: null } }),
        email_ambiguous_open: await prisma.notificationDelivery.count({ where: { ...mine, status: 'ambiguous', resolvedAt: null } }),
        email_payload_held: await prisma.notificationDelivery.count({ where: { ...mine, NOT: { requestPayload: { equals: require('@prisma/client').Prisma.DbNull } } } }),
      };
      const gate = require('../scripts/f5-rollback-check').verdict(counts);
      assert.equal(gate.ok, true);
      assert.deepEqual([counts.sms_ambiguous_open, counts.email_ambiguous_open], [2, 2]);

      // Window closes with the gate still off: stored requests cleared, still nothing sent.
      await email.processEmailDeliveries({ prisma, env: MAIL_OFF, fetch: mailOff.fetch, now: new Date(T0.getTime() + 24 * HOUR) });
      const after = await prisma.notificationDelivery.findMany({ where: mine });
      assert.ok(after.every((r) => r.requestPayload === null));
      assert.equal(after.find((r) => r.idempotencyKey === m2.idempotencyKey).status, 'failed_permanent');
      // Same keys enqueued again with the gate off are idempotent, not re-queued.
      const again = await outbox.enqueueSms({ idempotencyKey: smsAmb.idempotencyKey, audience: 'admin', consentGranted: true, toE164: '+12015550123', templateKey: TEMPLATE_KEYS.ADMIN_BOOKING, templateData: smsAmb.templateData }, { prisma, env: OFF });
      assert.equal(again.idempotent, true);

      // Gate back on: ambiguous records are still never resent.
      const smsOn = twilio();
      const mailOn = resend([OK()]);
      await outbox.processSmsOutbox({ prisma, env: ON, provider: smsOn, now: new Date(Date.now() + 2 * HOUR) });
      await email.processEmailDeliveries({ prisma, env: MAIL_ON, fetch: mailOn.fetch, now: new Date(T0.getTime() + 25 * HOUR) });
      assert.equal(smsOn.calls.length + mailOn.calls.length, 0);
    });
  });

  describe('Owner view and resolution', () => {
    const sessionOk = async () => ({ ok: true, username: `${RUN}owner` });
    function call(method, { query, body } = {}, env = ON) {
      endpoint.__setDependenciesForTests({ env, prisma, verifyAdminRequest: sessionOk, now: T0 });
      return endpoint.handler({
        httpMethod: method,
        headers: { 'content-type': 'application/json' },
        queryStringParameters: query || {},
        body: body ? JSON.stringify(body) : undefined,
      }).then((r) => ({ status: r.statusCode, data: JSON.parse(r.body || '{}') }));
    }

    it('is off without the gate and refuses an unauthenticated caller', async () => {
      assert.equal((await call('GET', {}, OFF)).status, 404);
      endpoint.__setDependenciesForTests({ env: ON, prisma, verifyAdminRequest: async () => ({ ok: false }) });
      const r = await endpoint.handler({ httpMethod: 'GET', headers: {} });
      assert.equal(r.statusCode, 401);
    });

    it('lists ambiguous and failed items with distinct states, and resolution writes an audit event and sends nothing', async () => {
      const sms = await enqueue('view');
      await outbox.processSmsOutbox({ prisma, env: ON, provider: twilio({ throws: () => new Error('timeout') }) });
      const mailIn = mail('view');
      await email.sendTrackedEmail(mailIn, { prisma, env: MAIL_ON, fetch: resend([{ throws: new Error('reset') }]).fetch, now: T0 });
      const list = await call('GET', { query: { view: 'attention' } });
      assert.equal(list.status, 200);
      const mine = list.data.items.filter((i) => i.id === sms.id || i.bookingId === mailIn.bookingId);
      assert.deepEqual(mine.map((i) => i.state).sort(), ['ambiguous', 'ambiguous']);
      const smsItem = mine.find((i) => i.channel === 'sms');
      assert.equal(smsItem.recipientLast4, '0123');
      assert.equal(JSON.stringify(list.data).includes('+12015550123'), false);
      assert.equal(JSON.stringify(list.data).includes(mailIn.to), false);

      const before = await prisma.auditEvent.count({ where: { action: 'notification.delivery_resolved' } });
      const res = await call('POST', { body: { action: 'resolve', channel: 'sms', id: sms.id, resolution: 'confirmed_received' } });
      assert.equal(res.status, 200);
      assert.equal(res.data.item.state, 'resolved_manually');
      assert.equal(await prisma.auditEvent.count({ where: { action: 'notification.delivery_resolved' } }), before + 1);
      const twice = await call('POST', { body: { action: 'resolve', channel: 'sms', id: sms.id, resolution: 'confirmed_received' } });
      assert.equal(twice.status, 409);

      const emailRow = await prisma.notificationDelivery.findUnique({ where: { idempotencyKey: mailIn.idempotencyKey } });
      const r2 = await call('POST', { body: { action: 'resolve', channel: 'email', id: emailRow.id, resolution: 'contacted_customer' } });
      assert.equal(r2.status, 200);
      const double = resend([OK()]);
      await email.processEmailDeliveries({ prisma, env: MAIL_ON, fetch: double.fetch, now: new Date(T0.getTime() + 10 * MIN) });
      assert.equal(double.calls.length, 0, 'a resolved e-mail is never retried');
    });

    it('an accepted e-mail is shown as accepted by the provider, never as delivered', async () => {
      const input = mail('accepted');
      await email.sendTrackedEmail(input, { prisma, env: MAIL_ON, fetch: resend([OK()]).fetch, now: T0 });
      const list = await call('GET', { query: { view: 'recent', days: '30' } });
      const item = list.data.items.find((i) => i.bookingId === input.bookingId);
      assert.equal(item.state, 'accepted_by_provider');
      assert.equal(item.deliveredAt, null);
    });
  });

  describe('180-day retention', () => {
    it('removes recipient and content of settled rows only, and only with the gate on', async () => {
      const old = new Date(T0.getTime() - 200 * 24 * HOUR);
      const make = async (label, data) => {
        const row = await enqueue(label);
        return prisma.smsOutbox.update({ where: { id: row.id }, data: { createdAt: old, ...data } });
      };
      const delivered = await make('r-delivered', { status: 'delivered', providerMessageSid: sid() });
      const superseded = await make('r-superseded', { status: 'failed', lastErrorCode: 'superseded' });
      const failedOpen = await make('r-failed-open', { status: 'failed', lastErrorCode: '30006' });
      const ambiguousOpen = await make('r-amb-open', { status: 'failed', ambiguousAt: old, lastErrorCode: 'superseded' });
      const ambiguousResolved = await make('r-amb-resolved', { status: 'failed', ambiguousAt: old, resolvedAt: T0, resolution: 'confirmed_received' });
      const queued = await make('r-queued', {});
      const recent = await enqueue('r-recent');
      await prisma.smsOutbox.update({ where: { id: recent.id }, data: { status: 'delivered' } });
      const audit = await prisma.auditEvent.count();

      const off = await retention.runNotificationRetention({ env: OFF, prisma, now: T0, ignorePreview: true });
      assert.equal(off.skipped, true);
      const r = await retention.runNotificationRetention({ env: ON, prisma, now: T0, ignorePreview: true });
      assert.equal(r.ok, true);
      const get = (row) => prisma.smsOutbox.findUnique({ where: { id: row.id } });
      for (const row of [delivered, superseded, ambiguousResolved]) {
        const saved = await get(row);
        assert.equal(saved.toE164, retention.PURGED_PHONE);
        assert.deepEqual(saved.templateData, { purged: true });
        assert.ok(saved.purgedAt);
        assert.equal(saved.idempotencyKey, row.idempotencyKey, 'key kept so it is never reused');
      }
      for (const row of [failedOpen, ambiguousOpen, queued, recent]) {
        const saved = await get(row);
        assert.equal(saved.toE164, '+12015550123');
        assert.equal(saved.purgedAt, null);
      }
      assert.equal(await prisma.auditEvent.count(), audit, 'audit events untouched');
    });
  });
});
