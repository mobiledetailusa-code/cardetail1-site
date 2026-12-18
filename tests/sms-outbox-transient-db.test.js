'use strict';
// Outbox claim on pooled TCP: transaction-start budget, transient connection failures, run budget,
// sanitized failure reasons. Evidence: production 2026-12-16/18 P2028 + 08P01 in twilio-outbox-worker.
// Unit tests always run; the slow-connection / concurrency tests need a disposable PostgreSQL
// (DATABASE_URL on loopback) and are skipped otherwise.
require('./helpers/availability-store').useDefaultAvailabilityStore();

const net = require('node:net');
const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');

const outbox = require('../netlify/lib/sms-outbox');
const hb = require('../netlify/lib/job-heartbeat');

function prismaError(code, message = 'Transaction API error: Unable to start a transaction in the given time.') {
  return Object.assign(new Error(message), { code, name: 'PrismaClientKnownRequestError' });
}
function adapterError(originalCode) {
  return Object.assign(new Error('server login has been failing, cached error: server conn crashed? (server_login_retry)'), {
    name: 'DriverAdapterError',
    cause: { originalCode, kind: 'postgres', code: originalCode, message: 'detail with +1 555 000 0000' },
  });
}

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

describe('transient database error classification', () => {
  it('recognises the production codes and sanitizes them', () => {
    assert.equal(outbox.dbErrorCode(prismaError('P2028')), 'p2028');
    assert.equal(outbox.dbErrorCode(adapterError('08P01')), '08p01');
    assert.equal(outbox.isTransientDbError(prismaError('P2028')), true);
    assert.equal(outbox.isTransientDbError(adapterError('08P01')), true);
    assert.equal(outbox.isTransientDbError(Object.assign(new Error('x'), { code: 'ECONNRESET' })), true);
    assert.equal(outbox.isTransientDbError(prismaError('P2024')), true);
    // pg / pg-pool fixed messages without a code (seen on Linux when the pooler drops the socket).
    assert.equal(outbox.dbErrorCode(new Error('Connection terminated unexpectedly')), 'conn_terminated');
    assert.equal(outbox.isTransientDbError(new Error('Connection terminated unexpectedly')), true);
    assert.equal(outbox.isTransientDbError(new Error('timeout exceeded when trying to connect')), true);
    assert.equal(outbox.isTransientDbError(new Error('Connection terminated unexpectedly for +1 555 0100')), false);
  });

  it('does not treat data or logic errors as transient', () => {
    assert.equal(outbox.isTransientDbError(prismaError('P2002', 'Unique constraint')), false);
    assert.equal(outbox.isTransientDbError(new TypeError('boom')), false);
    assert.equal(outbox.isTransientDbError(null), false);
    assert.equal(outbox.dbErrorCode(Object.assign(new Error('x'), { code: 'call +1 555 0100' })), '');
  });
});

describe('claim transaction options', () => {
  it('passes maxWait/timeout matching the pool connect timeout to the claim only', async () => {
    let seen = null;
    const fake = {
      async $transaction(fn, options) {
        seen = options;
        return fn({ smsOutbox: { findMany: async () => [], updateMany: async () => ({ count: 0 }) } });
      },
    };
    assert.equal(await outbox.claimNextSms(fake), null);
    assert.deepEqual(seen, { maxWait: 5000, timeout: 5000 });
    assert.equal(outbox.CLAIM_TX_MAX_WAIT_MS, require('../netlify/lib/prisma').poolOptions('postgres://u@pooled.db.prisma.io/db').connectionTimeoutMillis);
  });
});

describe('processSmsOutbox failure and budget handling (no database)', () => {
  function failingPrisma(err) {
    return { smsOutbox: {}, async $transaction() { throw err; } };
  }

  it('returns a non-ok result with a sanitized reason for transient errors instead of throwing', async () => {
    for (const [err, reason] of [[prismaError('P2028'), 'p2028'], [adapterError('08P01'), '08p01']]) {
      const r = await outbox.processSmsOutbox({ prisma: failingPrisma(err), env: SEND_ENV });
      assert.deepEqual({ ok: r.ok, error: r.error, reason: r.reason, processed: r.processed }, { ok: false, error: 'db_unavailable', reason, processed: 0 });
      assert.doesNotMatch(JSON.stringify(r), /555|server_login|Unable/);
    }
  });

  it('still throws non-transient errors', async () => {
    await assert.rejects(outbox.processSmsOutbox({ prisma: failingPrisma(new TypeError('bug')), env: SEND_ENV }), /bug/);
  });

  it('stops claiming once the run budget is spent', async () => {
    let claims = 0;
    const fake = { smsOutbox: {}, async $transaction() { claims += 1; return null; } };
    let t = 0;
    const r = await outbox.processSmsOutbox({ prisma: fake, env: SEND_ENV, clock: () => (t += 20_000), budgetMs: 15_000 });
    assert.equal(r.ok, true);
    assert.equal(r.budgetExhausted, true);
    assert.equal(claims, 0);
  });
});

describe('worker response and supervision reason', () => {
  it('returns 503 with the sanitized reason; heartbeat and event log keep it', async () => {
    const worker = require('../netlify/functions/twilio-outbox-worker');
    const prior = {};
    for (const [k, v] of Object.entries(SEND_ENV)) { prior[k] = process.env[k]; process.env[k] = v; }
    worker.__test.setProcessOverride(async () => ({ ok: false, error: 'db_unavailable', reason: 'p2028', processed: 0 }));
    try {
      const res = await worker.__test.runJob({});
      assert.equal(res.statusCode, 503);
      assert.equal(JSON.parse(res.body).reason, 'p2028');
      assert.equal(hb.failureReason(res), 'p2028');
    } finally {
      worker.__test.setProcessOverride(null);
      for (const [k, v] of Object.entries(prior)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    }
  });

  it('lower-cases thrown error codes (driver cause first) so the event log keeps them', () => {
    assert.equal(hb.failureReason(null, prismaError('P2028')), 'p2028');
    assert.equal(hb.failureReason(null, adapterError('08P01')), '08p01');
    const { sanitize } = require('../netlify/lib/ops-event-log');
    const ev = sanitize('job.run', { job: 'twilio-outbox-worker', outcome: 'exception', reason: hb.failureReason(null, prismaError('P2028')) });
    assert.equal(ev.reason, 'p2028');
    assert.equal(sanitize('job.run', { reason: 'P2028' }).reason, undefined, 'upper-case tokens are still rejected');
  });
});

// ---------- Disposable PostgreSQL: slow connections, recovery, concurrency, duplicates ----------
const DB_URL = process.env.DATABASE_URL || '';
const LOCAL_DB = /^postgres(ql)?:\/\/[^@]*@(127\.0\.0\.1|localhost)(:\d+)?\//.test(DB_URL);

describe('pooled TCP slow-connection behaviour (disposable PostgreSQL)', { skip: !LOCAL_DB && 'needs a loopback DATABASE_URL' }, () => {
  const RUN = `TXW-${Date.now().toString(36)}`.toUpperCase();
  let proxy;
  let delayMs = 0;
  let refuse = false;
  let proxyPort;
  let admin;
  const clients = [];

  function client() {
    const u = new URL(DB_URL);
    u.port = String(proxyPort);
    // Same construction as prisma.js buildPrismaClient for postgres:// URLs (adapter + poolOptions).
    require('../netlify/lib/test-isolation').assertDatabaseAllowed(u.toString());
    const { PrismaClient } = require('@prisma/client');
    const { PrismaPg } = require('@prisma/adapter-pg');
    const c = new PrismaClient({ adapter: new PrismaPg({ connectionString: u.toString(), ...require('../netlify/lib/prisma').poolOptions(u.toString()) }) });
    clients.push(c);
    return c;
  }

  async function enqueue(n) {
    const { TEMPLATE_KEYS } = require('../netlify/lib/sms-templates');
    for (let i = 0; i < n; i += 1) {
      await outbox.enqueueSms({
        idempotencyKey: `${RUN}.admin.${i}`,
        audience: 'admin',
        consentGranted: true,
        toE164: '+12015550123',
        templateKey: TEMPLATE_KEYS.ADMIN_BOOKING,
        templateData: { bookingRef: `CD1-${RUN}-${i}`, customerName: 'Customer' },
      }, { prisma: admin, env: SEND_ENV });
    }
  }

  function countingProvider(sends) {
    let n = 0;
    return {
      ok: true,
      async send(msg) {
        n += 1;
        const key = msg && (msg.idempotencyKey || msg.outboxId || msg.body || n);
        sends.push(key);
        const seq = sends.length; // captured before the await: concurrent sends get distinct SIDs
        await new Promise((r) => setTimeout(r, 30));
        return { sid: `SM${RUN.replace(/[^A-Z0-9]/g, '').padEnd(20, '0').slice(0, 20)}${String(seq).padStart(12, '0')}`, status: 'accepted' };
      },
    };
  }

  beforeEach(() => { delayMs = 0; refuse = false; });

  before(async () => {
    const upstream = new URL(DB_URL);
    proxy = net.createServer((sock) => {
      if (refuse) { sock.destroy(); return; }
      sock.pause();
      setTimeout(() => {
        const up = net.connect(Number(upstream.port || 5432), upstream.hostname);
        up.on('error', () => sock.destroy());
        sock.on('error', () => up.destroy());
        sock.pipe(up); up.pipe(sock); sock.resume();
      }, delayMs);
    });
    await new Promise((r) => proxy.listen(0, '127.0.0.1', r));
    proxyPort = proxy.address().port;
    admin = require('../netlify/lib/prisma').createIsolatedPrismaClient(DB_URL);
    await admin.smsOutbox.deleteMany({ where: { idempotencyKey: { startsWith: RUN } } });
  });

  after(async () => {
    await admin.smsOutbox.deleteMany({ where: { idempotencyKey: { startsWith: RUN } } });
    await Promise.all([...clients, admin].map((c) => c.$disconnect().catch(() => {})));
    await new Promise((r) => proxy.close(r));
  });

  it('a 3 s connection open fails the Prisma default (2 s) but succeeds for the claim', async () => {
    delayMs = 3000;
    const dflt = client();
    await assert.rejects(dflt.$transaction(async (tx) => tx.smsOutbox.count()), (e) => e.code === 'P2028');
    const fresh = client();
    const t0 = Date.now();
    assert.equal(await outbox.claimNextSms(fresh), null);
    assert.ok(Date.now() - t0 >= 2900);
  });

  it('a connection slower than the budget leaves rows untouched and reports db_unavailable', async () => {
    await enqueue(1);
    delayMs = 7000;
    const r = await outbox.processSmsOutbox({ prisma: client(), env: SEND_ENV, provider: countingProvider([]) });
    assert.equal(r.ok, false);
    assert.equal(r.error, 'db_unavailable');
    assert.match(r.reason, /^[a-z0-9_]+$/);
    const rows = await admin.smsOutbox.findMany({ where: { idempotencyKey: { startsWith: RUN } } });
    assert.ok(rows.every((row) => row.attemptCount === 0 && row.leaseToken === null && row.providerMessageSid === null));
  });

  it('a refused connection is transient too, and the next run recovers and sends once', async () => {
    refuse = true;
    const r1 = await outbox.processSmsOutbox({ prisma: client(), env: SEND_ENV, provider: countingProvider([]) });
    assert.equal(r1.ok, false);
    assert.equal(r1.error, 'db_unavailable');
    refuse = false;
    delayMs = 0;
    const sends = [];
    const r2 = await outbox.processSmsOutbox({ prisma: client(), env: SEND_ENV, provider: countingProvider(sends) });
    assert.equal(r2.ok, true);
    assert.equal(r2.processed, 1);
    assert.equal(sends.length, 1);
    const rows = await admin.smsOutbox.findMany({ where: { idempotencyKey: { startsWith: RUN } } });
    assert.equal(rows.length, 1);
    assert.equal(rows[0].attemptCount, 1);
    assert.ok(rows[0].providerMessageSid);
  });

  it('concurrent workers on slow connections send every message exactly once', async () => {
    await admin.smsOutbox.deleteMany({ where: { idempotencyKey: { startsWith: RUN } } });
    await enqueue(8);
    delayMs = 1500;
    const sends = [];
    const runs = await Promise.all([0, 1, 2, 3].map(() => outbox.processSmsOutbox({ prisma: client(), env: SEND_ENV, provider: countingProvider(sends), limit: 10 })));
    assert.ok(runs.every((r) => r.ok === true), JSON.stringify(runs.map((r) => ({ ok: r.ok, error: r.error, reason: r.reason, processed: r.processed, res: (r.results || []).map((x) => x.ok === false ? (x.reason || x.error) : 'ok') }))));
    assert.equal(runs.reduce((s, r) => s + r.processed, 0), 8);
    assert.equal(sends.length, 8);
    const rows = await admin.smsOutbox.findMany({ where: { idempotencyKey: { startsWith: RUN } } });
    assert.equal(rows.length, 8);
    assert.ok(rows.every((row) => row.attemptCount === 1 && row.providerMessageSid));
    assert.equal(new Set(rows.map((row) => row.providerMessageSid)).size, 8);
  });
});
