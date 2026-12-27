'use strict';

/**
 * Technician job link lifecycle: one-time open, 48 h link, 12 h session,
 * reissue, and what ends (or must not end) a technician's access.
 * Synthetic data, in-memory stores, controlled clock.
 */

const { describe, it, before, beforeEach, afterEach, mock } = require('node:test');
const assert = require('node:assert/strict');

const { createCasMemoryStore } = require('./helpers/cas-memory-store');
const { setBookingStoreOverride, getBookingRecord } = require('../netlify/lib/booking-repository');
const { setSlotIndexStoreOverride } = require('../netlify/lib/slot-index');
const T = require('../netlify/lib/tech-quick-ops-token');
const A = require('../netlify/lib/quick-ops-assign');
const { technicianAccess } = require('../netlify/lib/tech-dispatch-privacy');
const { processSmsOutbox, cancelUnsentSms } = require('../netlify/lib/sms-outbox');
const adminToken = require('../netlify/lib/admin-quick-ops-token');
const adminHandler = require('../netlify/functions/admin-quick-ops');
const techHandler = require('../netlify/functions/tech-quick-ops');

const ID = 'CD1-LINK-01';
const HOUR = 3600 * 1000;
// 9:00 AM ET arrival; customer details unlock 12 hours earlier.
const START = Date.parse('2026-09-19T13:00:00.000Z');
const PII = /Alex|Rivera|Harbor View|2015550177/;

function booking(overrides = {}) {
  return {
    id: ID, firstName: 'Alex', lastName: 'Rivera', phone: '+12015550177', package: 'Interior Detail',
    preferredDate: '2026-09-19', preferredTime: '9:00 AM',
    confirmedDate: '2026-09-19', confirmedTime: '9:00 AM', confirmedTimeWindow: '9:00 AM - 10:00 AM',
    address: '12 Harbor View, Fort Lee, NJ', status: 'Confirmed', appointmentStatus: 'confirmed', jobStatus: 'confirmed',
    bookingVersion: 1, quoteVersion: 1, approvedFinalAmount: 190, totalPrice: 190, techPayoutAmount: 120,
    vehicles: [{ year: 2025, make: 'Honda', model: 'Civic', category: 'cars' }],
    ledger: { currency: 'usd', approvedCents: 19000, settledCents: 0, creditedCents: 0, entries: [] },
    changeRequests: [],
    ...overrides,
  };
}

const SMS_ENV = {
  CONTEXT: 'production', BRANCH: 'master', URL: 'https://cardetail1.com',
  TWILIO_OUTBOX_ENABLED: 'true', TWILIO_ENABLED: 'true', TWILIO_PRODUCTION_SENDS_ENABLED: 'true',
  TWILIO_ACCOUNT_SID: 'AC0000000000', TWILIO_API_KEY: 'SK0000000000', TWILIO_API_SECRET: 'test-secret',
  TWILIO_MESSAGING_SERVICE_SID: 'MG0000000000',
  TWILIO_STATUS_CALLBACK_URL: 'https://cardetail1.com/.netlify/functions/twilio-status-callback',
};

function smsRuntime() {
  const rows = new Map();
  const sent = [];
  const state = { failWith: 0 };
  const matches = (row, where) => (!where.id || row.id === where.id)
    && (!where.status || row.status === where.status)
    && (where.providerMessageSid !== null || !row.providerMessageSid)
    && (!where.availableAt || row.availableAt <= where.availableAt.lte)
    && (!where.OR || !row.leaseExpiresAt || row.leaseExpiresAt < new Date());
  const apply = (row, data) => {
    const { attemptCount, ...rest } = data;
    if (attemptCount) row.attemptCount += attemptCount.increment;
    return Object.assign(row, rest);
  };
  const smsOutbox = {
    async findUnique({ where }) {
      const row = [...rows.values()].find((r) => (where.id ? r.id === where.id : r.idempotencyKey === where.idempotencyKey));
      return row ? { ...row } : null;
    },
    async create({ data }) {
      const row = { id: `sms_${rows.size + 1}`, attemptCount: 0, providerMessageSid: null, leaseExpiresAt: null, createdAt: new Date(), availableAt: new Date(), ...data };
      rows.set(row.id, row);
      return { ...row };
    },
    async update({ where, data }) { return { ...apply(rows.get(where.id), data) }; },
    async updateMany({ where, data }) {
      const hit = [...rows.values()].filter((r) => matches(r, where));
      hit.forEach((r) => apply(r, data));
      return { count: hit.length };
    },
    async findMany({ where }) { return [...rows.values()].filter((r) => matches(r, where)).map((r) => ({ ...r })); },
  };
  const prisma = { smsOutbox, async $transaction(fn) { return fn(prisma); } };
  const provider = {
    ok: true,
    async send({ to, body }) {
      if (state.failWith) throw Object.assign(new Error('provider_down'), { status: state.failWith });
      sent.push({ to, body });
      return { sid: `SM${String(sent.length).padStart(32, 'a')}`, status: 'sent' };
    },
  };
  return { rows, sent, state, prisma, opts: { prisma, env: SMS_ENV, provider } };
}

let bookingStore;
let tokenStore;
let sessionStore;
let roster;

const hoursBefore = (h) => {
  mock.timers.reset();
  mock.timers.enable({ apis: ['Date'], now: START - h * HOUR });
};
const current = async () => (await getBookingRecord(ID)).booking;
const tokenOf = (result) => decodeURIComponent(result.techUrl.split('/').pop());
const cookieOf = (res) => String(res.headers['Set-Cookie']).split(';')[0];

async function assign(who = { techId: 'sam' }) {
  const result = await A.assignQuickOpsTech(await current(), { skipSms: true, ...who });
  assert.equal(result.ok, true, result.message || result.error);
  return result;
}
function request(httpMethod, path, { cookie, accept = 'text/html', ...headers } = {}, body) {
  return techHandler.handler({
    httpMethod, path, rawUrl: `https://cardetail1.com${path}`, body,
    headers: { host: 'cardetail1.com', accept, ...(cookie ? { cookie } : {}), ...headers },
  });
}
const preview = (token, headers) => request('GET', `/ops/t/${token}`, headers);
const tap = (token, headers) => request('POST', `/ops/t/${token}`, headers, '');
const view = async (cookie) => {
  const res = await request('GET', '/ops/t', { cookie, accept: 'application/json' });
  return { status: res.statusCode, raw: res.body, view: JSON.parse(res.body).view };
};
async function openSession(token) {
  const res = await tap(token);
  assert.equal(res.statusCode, 303);
  return cookieOf(res);
}
async function patch(fields) {
  const row = await current();
  await bookingStore.setJSON(ID, { ...row, ...fields, bookingVersion: row.bookingVersion + 1 });
}
async function reissue(requestId, extra = {}) {
  const row = extra.row || await current();
  return A.reissueQuickOpsTechLink(row, { requestId, expectedBookingVersion: row.bookingVersion, ...extra });
}

before(() => {
  process.env.PUBLIC_SITE_URL = 'https://cardetail1.com';
  process.env.CONTEXT = 'production';
  process.env.CD1_POSTGRES_PAYMENT = 'false';
  process.env.TECH_QUICK_OPS_SECRET = 'test-tech-quick-ops-secret-32chars';
  process.env.ADMIN_QUICK_OPS_SECRET = 'test-admin-quick-ops-secret-32chars';
});

beforeEach(() => {
  tokenStore = createCasMemoryStore();
  sessionStore = createCasMemoryStore();
  T.setTechQuickOpsStoreFactories({ tokenStore: () => tokenStore, sessionStore: () => sessionStore });
  roster = [
    { techId: 'sam', fullName: 'Sam Lee', active: true, phone: '2015550199' },
    { techId: 'kim', fullName: 'Kim Fox', active: true, phone: '2015550198' },
  ];
  A.setQuickOpsTechRoster(async () => roster);
  bookingStore = createCasMemoryStore({ [ID]: booking() });
  setBookingStoreOverride(bookingStore);
  setSlotIndexStoreOverride(createCasMemoryStore());
  hoursBefore(10);
});

afterEach(() => {
  mock.timers.reset();
  T.resetTechQuickOpsStoreFactories();
  A.resetQuickOpsTechRoster();
  setBookingStoreOverride(null);
  setSlotIndexStoreOverride(null);
});

describe('opening the one-time link', () => {
  it('a link preview never spends the link and shows no job data', async () => {
    const token = tokenOf(await assign());
    for (const accept of ['*/*', 'text/html', 'application/json']) {
      const res = await preview(token, { accept });
      assert.equal(res.statusCode, 200);
      assert.equal(res.headers['Set-Cookie'], undefined);
      assert.doesNotMatch(res.body, PII);
      assert.doesNotMatch(res.body, /Interior Detail|\$120/);
    }
    assert.match((await preview(token)).body, /method="post"[\s\S]*Open job/);
    assert.equal(sessionStore._data.size, 0);
    assert.equal((await view(await openSession(token))).view.customer.name, 'Alex Rivera');
  });

  it('opens once; only the browser that opened it gets back in with the same link', async () => {
    const token = tokenOf(await assign());
    const cookie = await openSession(token);
    assert.equal((await tap(token)).statusCode, 400);
    assert.equal((await preview(token)).statusCode, 400);
    const back = await preview(token, { cookie });
    assert.equal(back.statusCode, 302);
    assert.equal(back.headers.Location, '/ops/t');
    assert.equal((await tap(token, { cookie })).statusCode, 303);
  });

  it('two simultaneous taps give one session', async () => {
    const token = tokenOf(await assign());
    const results = await Promise.all([tap(token), tap(token)]);
    assert.equal(results.filter((r) => r.statusCode === 303).length, 1);
    assert.equal(results.filter((r) => r.headers['Set-Cookie']).length, 1);
  });

  it('a failed session write leaves the link unused', async () => {
    const token = tokenOf(await assign());
    const write = sessionStore.setJSON;
    sessionStore.setJSON = async () => { throw new Error('down'); };
    const failed = await tap(token);
    assert.equal(failed.statusCode, 503);
    assert.match(failed.body, /Your link still works/);
    sessionStore.setJSON = write;
    await openSession(token);
  });
});

describe('expiry and early assignment', () => {
  it('keeps the 48 h link and 12 h session limits', async () => {
    assert.equal(T.TOKEN_TTL_MS, 48 * HOUR);
    assert.equal(T.SESSION_TTL_MS, 12 * HOUR);
    hoursBefore(120);
    const token = tokenOf(await assign());
    hoursBefore(120 - 47.9);
    assert.equal((await preview(token)).statusCode, 200);
    hoursBefore(120 - 48);
    assert.equal((await preview(token)).statusCode, 400);
    assert.equal((await tap(token)).statusCode, 400);

    hoursBefore(30);
    const cookie = await openSession(tokenOf(await reissue('early-request-1')));
    hoursBefore(18.1);
    assert.equal((await view(cookie)).status, 200);
    hoursBefore(18);
    assert.equal((await view(cookie)).status, 401);
  });

  it('assigned days ahead: dead link, portal still works, one admin reissue restores the link', async () => {
    hoursBefore(120);
    const token = tokenOf(await assign());
    hoursBefore(11);
    const dead = await tap(token);
    assert.equal(dead.statusCode, 400);
    assert.match(dead.body, /href="\/technician\.html"/);
    assert.match(dead.body, /Ask the office to send you a new job link/);
    assert.doesNotMatch(dead.body, PII);

    const access = await technicianAccess(await current(), { techId: 'sam', techName: 'Sam Lee' });
    assert.equal(access.piiAllowed, true);

    const cookie = await openSession(tokenOf(await reissue('service-day-1')));
    assert.equal((await view(cookie)).view.service.address, '12 Harbor View, Fort Lee, NJ');
  });

  it('a freelancer recovers through a reissue, not the portal', async () => {
    hoursBefore(120);
    await assign({ phone: '2015550123' });
    hoursBefore(11);
    const access = await technicianAccess(await current(), { techId: 'sam', techName: 'Sam Lee' });
    assert.equal(access.assigned, false);
    const cookie = await openSession(tokenOf(await reissue('freelance-day-1')));
    assert.equal((await view(cookie)).view.piiLocked, false);
  });

  it('a reissued link does not unlock customer details early', async () => {
    hoursBefore(40);
    await assign();
    const seen = await view(await openSession(tokenOf(await reissue('early-pii-1'))));
    assert.equal(seen.view.piiLocked, true);
    assert.doesNotMatch(seen.raw, PII);
  });
});

describe('rescheduling', () => {
  it('keeps the link and its original expiry, and relocks customer details', async () => {
    const token = tokenOf(await assign());
    const cookie = await openSession(token);
    assert.equal((await view(cookie)).view.piiLocked, false);
    await patch({ confirmedDate: '2026-09-24', preferredDate: '2026-09-24' });
    const moved = await view(cookie);
    assert.equal(moved.status, 200);
    assert.equal(moved.view.piiLocked, true);
    assert.doesNotMatch(moved.raw, PII);
  });

  it('does not extend an unopened link', async () => {
    hoursBefore(40);
    const token = tokenOf(await assign());
    const before = (await T.loadTechQuickOpsToken(token)).expiresAt;
    await patch({ confirmedDate: '2026-09-24', preferredDate: '2026-09-24' });
    assert.equal((await T.loadTechQuickOpsToken(token)).expiresAt, before);
  });
});

describe('ending the previous assignment', () => {
  it('removing and reassigning the same technician never revives the old link or session', async () => {
    const opened = tokenOf(await assign());
    const cookie = await openSession(opened);
    assert.equal((await A.unassignQuickOpsTech(await current())).ok, true);
    assert.equal((await view(cookie)).status, 401);

    const unopened = tokenOf(await assign());
    assert.equal((await view(cookie)).status, 401, 'session from the first assignment stays dead');
    await A.unassignQuickOpsTech(await current());
    const latest = tokenOf(await assign());
    assert.equal((await tap(unopened)).statusCode, 400);
    assert.equal((await tap(latest, { cookie })).statusCode, 303);
  });

  it('A to B to A does not revive the first session', async () => {
    const cookie = await openSession(tokenOf(await assign()));
    await assign({ techId: 'kim' });
    await assign({ techId: 'sam' });
    assert.equal((await view(cookie)).status, 401);
  });

  it('the old link is refused even when its record could not be revoked', async () => {
    const token = tokenOf(await assign());
    const write = tokenStore.setJSON.bind(tokenStore);
    tokenStore.setJSON = async (key, value, o) => {
      if (value.revokedAt) throw new Error('down');
      return write(key, value, o);
    };
    await assign({ techId: 'kim' });
    assert.equal((await T.loadTechQuickOpsToken(token)).ok, true, 'record not marked');
    assert.equal((await tap(token, { accept: 'application/json' })).statusCode, 401);
    assert.equal(sessionStore._data.size, 0);
  });

  it('an auction award ends the link and session of the earlier assignment', async () => {
    const cookie = await openSession(tokenOf(await assign({ phone: '2015550123' })));
    const unopened = tokenOf(await reissue('before-award-1'));
    const stores = {
      'cd1-auctions': createCasMemoryStore({ [ID]: { winner: { techId: 'kim', amount: 100 } } }),
      'cd1-tech-accounts': createCasMemoryStore({ 'tech-kim': { techId: 'kim', fullName: 'Kim Fox' } }),
      'cd1-bookings': bookingStore,
    };
    const security = require('../netlify/lib/tech-security');
    const stub = mock.method(security, 'blobsStore', async (name) => stores[name]);
    delete require.cache[require.resolve('../netlify/lib/auction-ops')];
    const result = await require('../netlify/lib/auction-ops').assignAuctionWinnerToBooking(ID, '');
    stub.mock.restore();
    delete require.cache[require.resolve('../netlify/lib/auction-ops')];
    assert.equal(result.ok, true, result.error);
    assert.equal((await view(cookie)).status, 401);
    assert.equal((await tap(unopened)).statusCode, 400);
    const access = await technicianAccess(await current(), { techId: 'kim', techName: 'Kim Fox' });
    assert.equal(access.assigned, true, 'the winner sees the job in the portal');
    await openSession(tokenOf(await reissue('after-award-1')));
  });

  it('sessions opened before this change survive only within the current assignment', async () => {
    const cookie = await openSession(tokenOf(await assign()));
    for (const [key, entry] of sessionStore._data) {
      const { linkTokenHash, ...legacy } = JSON.parse(entry.value);
      assert.ok(linkTokenHash);
      await sessionStore.setJSON(key, legacy);
    }
    assert.equal((await view(cookie)).status, 200);
    hoursBefore(9);
    await A.unassignQuickOpsTech(await current());
    await assign();
    assert.equal((await view(cookie)).status, 401);
  });
});

describe('a failed change keeps the current access', () => {
  for (const [name, change] of [
    ['reassign', (row) => A.assignQuickOpsTech(row, { techId: 'kim', skipSms: true })],
    ['unassign', (row) => A.unassignQuickOpsTech(row)],
    ['reissue', (row) => A.reissueQuickOpsTechLink(row, { requestId: 'stale-row-1', expectedBookingVersion: row.bookingVersion })],
  ]) {
    it(`${name}: version conflict`, async () => {
      const token = tokenOf(await assign());
      const stale = await current();
      await patch({ adminNotes: 'edited meanwhile' });
      const result = await change(stale);
      assert.equal(result.ok, false);
      assert.equal(result.error, 'version_conflict');
      assert.equal((await current()).assignedTechId, 'sam');
      await openSession(token);
    });

    it(`${name}: booking store failure keeps an open session`, async () => {
      const cookie = await openSession(tokenOf(await assign()));
      const row = await current();
      const write = bookingStore.setJSON;
      bookingStore.setJSON = async () => { throw new Error('down'); };
      await assert.rejects(() => change(row));
      bookingStore.setJSON = write;
      assert.equal((await view(cookie)).status, 200);
    });
  }

  it('an unknown technician or phone changes nothing', async () => {
    const token = tokenOf(await assign());
    assert.equal((await A.assignQuickOpsTech(await current(), { techId: 'nobody' })).ok, false);
    assert.equal((await A.assignQuickOpsTech(await current(), { phone: '123' })).ok, false);
    await openSession(token);
  });
});

describe('admin reissue', () => {
  it('replaces link and session, keeps the assignment, and sends exactly one text', async () => {
    const sms = smsRuntime();
    const first = tokenOf(await assign({ techId: 'sam', skipSms: false, ...sms.opts }));
    const cookie = await openSession(first);
    const before = await current();
    const result = await reissue('reissue-once-1', sms.opts);
    assert.equal(result.ok, true, result.message);
    assert.equal(result.notification, 'sent');
    assert.equal(sms.sent.length, 2);
    assert.equal(sms.sent[1].to, '+12015550199');
    assert.ok(sms.sent[1].body.includes(result.techUrl));
    assert.equal((await view(cookie)).status, 401);
    assert.equal((await tap(first)).statusCode, 400);
    const after = await current();
    for (const k of ['assignedTechId', 'assignedAt', 'techPayoutAmount', 'jobStatus', 'status', 'confirmedDate']) {
      assert.deepEqual(after[k], before[k], k);
    }
    await openSession(tokenOf(result));

    const replay = await reissue('reissue-once-1', sms.opts);
    assert.equal(replay.idempotent, true);
    assert.equal(replay.techUrl, undefined);
    assert.equal(sms.sent.length, 2);
    assert.equal(after.techQuickOpsTokenHash, (await current()).techQuickOpsTokenHash);
  });

  it('concurrent clicks create one live link and one text', async () => {
    for (const ids of [['same-key-01', 'same-key-01'], ['tab-one-01', 'tab-two-02']]) {
      const sms = smsRuntime();
      await bookingStore.setJSON(ID, booking());
      await assign();
      const row = await current();
      const results = await Promise.all(ids.map((id) => reissue(id, { ...sms.opts, row })));
      assert.equal(results.filter((r) => r.ok && r.techUrl).length, 1);
      assert.equal(sms.sent.length, 1);
      assert.equal(sms.rows.size, 1);
      const winner = results.find((r) => r.techUrl);
      const loser = results.find((r) => r !== winner);
      if (ids[0] === ids[1]) assert.equal(loser.idempotent, true);
      else assert.equal(loser.error, 'version_conflict');
      const live = [...tokenStore._data.values()].map((e) => JSON.parse(e.value)).filter((r) => !r.revokedAt);
      assert.deepEqual(live.map((r) => r.tokenHash), [(await current()).techQuickOpsTokenHash]);
      await openSession(tokenOf(winner));
    }
  });

  it('reissue racing a reassignment never leaves access for the wrong technician', async () => {
    const oldToken = tokenOf(await assign());
    const row = await current();
    const [moved, renewed] = await Promise.all([
      A.assignQuickOpsTech(row, { techId: 'kim', skipSms: true }),
      reissue('race-request-1', { row }),
    ]);
    assert.equal([moved, renewed].filter((r) => r.ok).length, 1);
    const winner = moved.ok ? moved : renewed;
    assert.equal((await current()).assignedTechId, moved.ok ? 'kim' : 'sam');
    assert.equal((await tap(oldToken)).statusCode, 400);
    await openSession(tokenOf(winner));
  });

  it('refuses a stale page, a missing key, no assignment, a closed job and an inactive technician', async () => {
    assert.equal((await reissue('no-assignee-1')).error, 'not_assigned');
    const token = tokenOf(await assign());
    const row = await current();
    assert.equal((await reissue('')).error, 'idempotency_key_required');
    assert.equal((await reissue('stale-page-1', { expectedBookingVersion: row.bookingVersion - 1 })).error, 'version_conflict');
    assert.equal((await reissue('no-version-1', { expectedBookingVersion: undefined })).error, 'version_conflict');
    roster[0].active = false;
    assert.equal((await reissue('inactive-01')).error, 'technician_not_found_or_inactive');
    roster[0].active = true;
    await openSession(token);
    await patch({ appointmentStatus: 'cancelled' });
    assert.equal((await reissue('cancelled-1')).error, 'locked');
  });

  it('a failed text keeps the new link and can be retried without a third link', async () => {
    const sms = smsRuntime();
    await assign();
    sms.state.failWith = 400;
    const result = await reissue('sms-fails-01', sms.opts);
    assert.equal(result.ok, true);
    assert.equal(result.notification, 'failed');
    sms.state.failWith = 0;
    const row = await current();
    await Promise.all([1, 2].map(() => A.retryQuickOpsTechNotification(row, sms.opts)));
    assert.equal(sms.sent.length, 1);
    assert.ok(sms.sent[0].body.includes(result.techUrl));
    await openSession(tokenOf(result));
  });

  it('retry refuses to text a used or expired link', async () => {
    const sms = smsRuntime();
    sms.state.failWith = 400;
    const first = await assign({ techId: 'sam', skipSms: false, ...sms.opts });
    sms.state.failWith = 0;
    await openSession(tokenOf(first));
    const result = await A.retryQuickOpsTechNotification(await current(), sms.opts);
    assert.equal(result.error, 'link_inactive');
    assert.equal(sms.sent.length, 0);
  });

  it('a queued text for the replaced link is never delivered later', async () => {
    const sms = smsRuntime();
    sms.state.failWith = 503; // retryable: the row stays queued for the worker
    await assign({ techId: 'sam', skipSms: false, ...sms.opts });
    assert.equal([...sms.rows.values()][0].status, 'accepted');
    sms.state.failWith = 0;
    const result = await reissue('queued-old-1', sms.opts);
    hoursBefore(9);
    await processSmsOutbox({ ...sms.opts });
    assert.equal(sms.sent.length, 1);
    assert.ok(sms.sent[0].body.includes(result.techUrl));
    assert.equal([...sms.rows.values()][0].lastErrorCode, 'superseded');
    const sentKey = [...sms.rows.values()][1].idempotencyKey;
    assert.equal((await cancelUnsentSms(sentKey, sms.opts)).cancelled, false, 'a sent text is left alone');
  });

  it('the admin page action needs its CSRF token and the current version', async () => {
    await assign();
    const store = createCasMemoryStore();
    adminToken.setQuickOpsStoreFactories({ tokenStore: () => store, sessionStore: () => store });
    try {
      const session = await adminToken.createQuickOpsSession({ bookingId: ID });
      const call = (csrf, body) => adminHandler.handler({
        httpMethod: 'POST', path: '/ops/q', body: JSON.stringify({ action: 'reissue_tech_link', ...body }),
        headers: { host: 'cardetail1.com', cookie: `${adminToken.COOKIE_NAME}=${session.sessionId}`, 'x-qo-csrf': csrf },
      });
      const { bookingVersion } = await current();
      const body = { idempotencyKey: 'admin-page-1', bookingVersion };
      assert.equal((await call('wrong', body)).statusCode, 403);
      assert.equal((await call(session.csrfToken, { ...body, bookingVersion: bookingVersion - 1 })).statusCode, 409);
      const ok = await call(session.csrfToken, body);
      assert.equal(ok.statusCode, 200, ok.body);
      await openSession(tokenOf(JSON.parse(ok.body)));
    } finally {
      adminToken.resetQuickOpsStoreFactories();
    }
  });
});
