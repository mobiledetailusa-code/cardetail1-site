'use strict';

/**
 * PostgreSQL-backed "one text only" checks for technician job links.
 * Real Prisma client, real SmsOutbox table and claims; the SMS provider is an
 * in-test double, so nothing leaves the process. The table is a private copy in
 * its own schema: other test files run workers that claim any queued row.
 *
 * Runs in CI (integration / full-test, PostgreSQL 16). Locally it needs
 * DATABASE_URL pointing at a disposable database; without one it is skipped
 * outside CI and fails inside CI.
 */

const { describe, it, before, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { createIsolatedPrismaClient, prismaConfigured, poolOptions } = require('../netlify/lib/prisma');
const { createCasMemoryStore } = require('./helpers/cas-memory-store');
const { setBookingStoreOverride, getBookingRecord } = require('../netlify/lib/booking-repository');
const { setSlotIndexStoreOverride } = require('../netlify/lib/slot-index');
const { kickSmsOutboxByIds } = require('../netlify/lib/sms-outbox');
const T = require('../netlify/lib/tech-quick-ops-token');
const A = require('../netlify/lib/quick-ops-assign');

const RUN = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`.toUpperCase();
const SCHEMA = `techlink_${RUN.toLowerCase()}`;
const PREFIX = `CD1-PGLINK-${RUN}`;
const ENV = Object.freeze({
  CONTEXT: 'production', BRANCH: 'master', URL: 'https://cardetail1.com',
  TWILIO_OUTBOX_ENABLED: 'true', TWILIO_ENABLED: 'true', TWILIO_PRODUCTION_SENDS_ENABLED: 'true',
  TWILIO_ACCOUNT_SID: 'AC0000000000', TWILIO_API_KEY: 'SK0000000000', TWILIO_API_SECRET: 'test-secret',
  TWILIO_MESSAGING_SERVICE_SID: 'MG0000000000',
  TWILIO_STATUS_CALLBACK_URL: 'https://cardetail1.com/.netlify/functions/twilio-status-callback',
});
const skip = !prismaConfigured() && process.env.CI !== 'true'
  ? 'DATABASE_URL not set (disposable PostgreSQL required; runs in CI)'
  : false;

let owner;
let prisma;
let seq = 0;
let id;
let sent;
let failStatus;
let onSend;
let tokenStore;
const savedEnv = {};

// Slow on purpose: overlapping requests really overlap while a row is leased.
const provider = {
  ok: true,
  async send({ to, body }) {
    if (onSend) onSend();
    await new Promise((resolve) => { setTimeout(resolve, 40); });
    if (failStatus) throw Object.assign(new Error('provider_down'), { status: failStatus });
    sent.push({ to, body });
    return { sid: `SM${(RUN + String(seq).padStart(4, '0') + String(sent.length)).padStart(32, '0').slice(-32)}`, status: 'sent' };
  },
};
const opts = () => ({ prisma, env: ENV, provider });
const current = async () => (await getBookingRecord(id)).booking;
const rows = () => prisma.smsOutbox.findMany({ where: { bookingId: id }, orderBy: { createdAt: 'asc' } });
const reissue = (row, requestId) => A.reissueQuickOpsTechLink(row, {
  ...opts(), requestId, expectedBookingVersion: row.bookingVersion,
});

describe('technician job link texts against PostgreSQL', { skip }, () => {
  before(async () => {
    owner = createIsolatedPrismaClient(); // refuses anything but a disposable database
    for (const sql of [
      `CREATE SCHEMA "${SCHEMA}"`,
      `CREATE TYPE "${SCHEMA}"."SmsOutboxStatus" AS ENUM ('accepted', 'sent', 'delivered', 'failed')`,
      `CREATE TABLE "${SCHEMA}"."SmsOutbox" (LIKE public."SmsOutbox" INCLUDING DEFAULTS)`,
      `ALTER TABLE "${SCHEMA}"."SmsOutbox" ALTER COLUMN "status" DROP DEFAULT,
        ALTER COLUMN "status" TYPE "${SCHEMA}"."SmsOutboxStatus" USING "status"::text::"${SCHEMA}"."SmsOutboxStatus",
        ALTER COLUMN "status" SET DEFAULT 'accepted',
        ADD PRIMARY KEY ("id"), ADD UNIQUE ("idempotencyKey"), ADD UNIQUE ("providerMessageSid")`,
    ]) await owner.$executeRawUnsafe(sql);
    const { PrismaClient } = require('@prisma/client');
    const { PrismaPg } = require('@prisma/adapter-pg');
    const url = process.env.DATABASE_URL;
    prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: url, ...poolOptions(url), max: 5 }, { schema: SCHEMA }) });
    const env = { CONTEXT: 'production', PUBLIC_SITE_URL: 'https://cardetail1.com', TECH_QUICK_OPS_SECRET: 'test-tech-quick-ops-secret-32chars' };
    for (const [key, value] of Object.entries(env)) {
      savedEnv[key] = process.env[key];
      process.env[key] = value;
    }
  });
  after(async () => {
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    if (prisma) await prisma.$disconnect();
    if (owner) {
      await owner.$executeRawUnsafe(`DROP SCHEMA IF EXISTS "${SCHEMA}" CASCADE`);
      await owner.$disconnect();
    }
  });
  beforeEach(() => {
    seq += 1;
    id = `${PREFIX}-${seq}`;
    sent = [];
    failStatus = 0;
    onSend = null;
    tokenStore = createCasMemoryStore();
    const sessionStore = createCasMemoryStore();
    T.setTechQuickOpsStoreFactories({ tokenStore: () => tokenStore, sessionStore: () => sessionStore });
    A.setQuickOpsTechRoster(async () => [
      { techId: 'sam', fullName: 'Sam Lee', active: true, phone: '2015550199' },
      { techId: 'kim', fullName: 'Kim Fox', active: true, phone: '2015550198' },
    ]);
    setSlotIndexStoreOverride(createCasMemoryStore());
    setBookingStoreOverride(createCasMemoryStore({
      [id]: {
        id, firstName: 'Test', lastName: 'Customer', phone: '+12015550177', package: 'Interior Detail',
        confirmedDate: '2026-12-09', preferredDate: '2026-12-09', confirmedTimeWindow: '9:00 AM - 10:00 AM',
        status: 'Confirmed', appointmentStatus: 'confirmed', jobStatus: 'confirmed', bookingVersion: 1,
        approvedFinalAmount: 150, totalPrice: 150, changeRequests: [],
      },
    }));
  });
  afterEach(() => {
    T.resetTechQuickOpsStoreFactories();
    A.resetQuickOpsTechRoster();
    setBookingStoreOverride(null);
    setSlotIndexStoreOverride(null);
  });

  it('ten simultaneous reissues with one key send one text', async () => {
    await A.assignQuickOpsTech(await current(), { techId: 'sam', skipSms: true });
    const row = await current();
    const results = await Promise.all(Array.from({ length: 10 }, () => reissue(row, 'same-request-1')));
    assert.ok(results.every((r) => r.ok));
    assert.equal(results.filter((r) => r.techUrl).length, 1);
    assert.equal(sent.length, 1);
    assert.equal((await rows()).length, 1);
    assert.equal((await reissue(await current(), 'same-request-1')).idempotent, true);
    assert.equal(sent.length, 1);
  });

  it('simultaneous reissues from different pages send one text, for the live link', async () => {
    await A.assignQuickOpsTech(await current(), { techId: 'sam', skipSms: true });
    const row = await current();
    const results = await Promise.all(Array.from({ length: 6 }, (_, i) => reissue(row, `page-number-${i}`)));
    const won = results.filter((r) => r.ok);
    assert.equal(won.length, 1);
    assert.ok(results.filter((r) => !r.ok).every((r) => r.error === 'version_conflict'));
    assert.equal(sent.length, 1);
    assert.ok(sent[0].body.includes(won[0].techUrl));
    const live = [...tokenStore._data.values()].map((e) => JSON.parse(e.value)).filter((r) => !r.revokedAt);
    assert.deepEqual(live.map((r) => r.tokenHash), [(await current()).techQuickOpsTokenHash]);
  });

  it('simultaneous assignments and a racing reissue send one text to the stored assignee', async () => {
    const start = await current();
    await Promise.all(Array.from({ length: 5 }, () => A.assignQuickOpsTech(start, { ...opts(), techId: 'sam' })));
    assert.equal(sent.length, 1);
    const row = await current();
    const results = await Promise.all([
      A.assignQuickOpsTech(row, { ...opts(), techId: 'kim' }),
      reissue(row, 'racing-request-1'),
    ]);
    assert.equal(results.filter((r) => r.ok).length, 1);
    assert.equal(sent.length, 2);
    assert.equal(sent[1].to, (await current()).techLinkPhone);
  });

  it('simultaneous retries, together with the outbox worker claim, send one text', async () => {
    failStatus = 400;
    const failed = await A.assignQuickOpsTech(await current(), { ...opts(), techId: 'sam' });
    assert.equal(failed.notification, 'failed');
    failStatus = 0;
    const row = await current();
    const [outbox] = await rows();
    assert.equal(outbox.status, 'failed');
    await Promise.all([
      ...Array.from({ length: 6 }, () => A.retryQuickOpsTechNotification(row, opts())),
      ...Array.from({ length: 4 }, () => kickSmsOutboxByIds([outbox.id], opts())),
    ]);
    assert.equal(sent.length, 1);
    assert.equal((await rows()).length, 1);
  });

  it('a retry that read the row before another retry claimed it cannot send again', async () => {
    failStatus = 400;
    await A.assignQuickOpsTech(await current(), { ...opts(), techId: 'sam' });
    failStatus = 0;
    const row = await current();
    const sending = new Promise((resolve) => { onSend = resolve; });
    let markRead;
    const staleRead = new Promise((resolve) => { markRead = resolve; });
    // Same database; only this caller's first read is held until the other retry is mid-send.
    const lagging = {
      smsOutbox: new Proxy(prisma.smsOutbox, {
        get(target, name) {
          if (name !== 'findUnique') return target[name].bind(target);
          return async (args) => {
            const found = await target.findUnique(args);
            markRead();
            await sending;
            return found;
          };
        },
      }),
    };
    const late = A.retryQuickOpsTechNotification(row, { ...opts(), prisma: lagging });
    await staleRead;
    await Promise.all([late, A.retryQuickOpsTechNotification(row, opts())]);
    assert.equal(sent.length, 1);
  });

  it('F5 (D2): an ambiguous technician text is resent only after the owner confirms it was not received', async () => {
    failStatus = 400;
    await A.assignQuickOpsTech(await current(), { ...opts(), techId: 'sam' });
    failStatus = 0;
    const [row] = await rows();
    // Stored as failed + ambiguousAt: the release before F5 reads it as a failure.
    await prisma.smsOutbox.update({ where: { id: row.id }, data: { ambiguousAt: new Date(), lastErrorCode: 'submit_interrupted' } });
    const unknown = await A.retryQuickOpsTechNotification(await current(), opts());
    assert.equal(unknown.sms.reason, 'delivery_unknown');
    for (const resolution of ['confirmed_received', 'contacted_customer', 'no_action_needed']) {
      await prisma.smsOutbox.update({ where: { id: row.id }, data: { resolvedAt: new Date(), resolution } });
      const r = await A.retryQuickOpsTechNotification(await current(), opts());
      assert.equal(r.sms.reason, 'delivery_resolved', resolution);
    }
    assert.equal(sent.length, 0);
    await prisma.smsOutbox.update({ where: { id: row.id }, data: { resolution: 'confirmed_not_received' } });
    await Promise.all(Array.from({ length: 4 }, async () => A.retryQuickOpsTechNotification(await current(), opts())));
    assert.equal(sent.length, 1);
    const [after] = await rows();
    assert.equal(after.ambiguousAt, null, 'the resend starts a new, unambiguous attempt');
    assert.equal(after.resolution, null);
  });

  it('the queued text of a replaced link is closed and never sent', async () => {
    failStatus = 503;
    await A.assignQuickOpsTech(await current(), { ...opts(), techId: 'sam' });
    const [queued] = await rows();
    assert.equal(queued.status, 'accepted');
    failStatus = 0;
    const result = await reissue(await current(), 'replace-queued-1');
    await prisma.smsOutbox.update({ where: { id: queued.id }, data: { availableAt: new Date(0) } });
    await kickSmsOutboxByIds([queued.id], opts());
    const all = await rows();
    assert.deepEqual(all.map((r) => [r.status, r.lastErrorCode]), [['failed', 'superseded'], ['sent', null]]);
    assert.equal(sent.length, 1);
    assert.ok(sent[0].body.includes(result.techUrl));
  });
});
