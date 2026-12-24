'use strict';
/**
 * Integrated access, permission and completion checks across #504 (technician
 * link reissue and revocation), #506 (admin Quick Ops from the Jobs Board) and
 * the payment rules of #508/#507 (incident hold, one settlement, no auto-close
 * of a held job). Real PostgreSQL ledger and SmsOutbox (disposable database;
 * runs in CI, skipped locally without DATABASE_URL). Blobs are in memory; the
 * network is blocked, so nothing is sent.
 */
const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');

const STORES = new Map();
const blobsPath = require.resolve('@netlify/blobs');
const { createCasMemoryStore } = require('./helpers/cas-memory-store');
const memoryStore = (name) => { if (!STORES.has(name)) STORES.set(name, createCasMemoryStore()); return STORES.get(name); };
require.cache[blobsPath] = { id: blobsPath, filename: blobsPath, loaded: true, exports: { getStore: (o) => memoryStore(typeof o === 'string' ? o : o && o.name) } };
const { getPrisma, prismaConfigured } = require('../netlify/lib/prisma');

const skip = !prismaConfigured() && process.env.CI !== 'true'
  ? 'DATABASE_URL not set (disposable PostgreSQL required; runs in CI)'
  : false;
const PREFIX = `CD1-ACC-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`.toUpperCase();
const ENV = {
  CONTEXT: 'production', BRANCH: 'master', URL: 'https://cardetail1.com', PUBLIC_SITE_URL: 'https://cardetail1.com',
  CD1_POSTGRES_PAYMENT: '1', CUSTOMER_TRANSACTIONAL_SMS_ENABLED: 'true', CUSTOMER_SESSION_SECRET: 'synthetic-customer-session-secret-32ch',
  TWILIO_OUTBOX_ENABLED: 'true', TWILIO_ENABLED: 'true', TWILIO_PRODUCTION_SENDS_ENABLED: 'false',
  TECH_QUICK_OPS_SECRET: 'test-tech-quick-ops-secret-32chars', ADMIN_QUICK_OPS_SECRET: 'test-admin-quick-ops-secret-32ch',
};
const DONE = 'booking.service_completed';
const ACTION = 'booking.customer_action_required';
const INCIDENT = {
  jobStatus: 'completed_pending_admin_review', adminReviewRequired: true, serviceStatus: 'disputed',
  completionSubmitted: true, techCompletedAt: new Date().toISOString(),
  completionChecklist: { service_completed: false, work_documented: false, issue_reported: true },
};

describe('Quick Ops access, permissions and completion with a PostgreSQL ledger', { skip }, () => {
  const saved = {};
  let prisma; let bookings; let originalFetch; let originalVerify; let seq = 0;
  let T; let Q; let A; let techHandler; let adminHandler;

  const seed = async (over = {}) => {
    seq += 1;
    const id = `${PREFIX}-${seq}`;
    const today = new Date().toISOString().slice(0, 10);
    await bookings.setJSON(id, {
      id, kind: 'booking', schemaVersion: 1, bookingVersion: 1, quoteVersion: 1,
      firstName: 'Test', lastName: 'Customer', phone: '2015550144', email: 'customer@example.com', package: 'Interior Detail',
      address: '1 Test St, Newark, NJ', zipCode: '07102',
      status: 'Confirmed', appointmentStatus: 'confirmed', jobStatus: 'confirmed', serviceStatus: 'scheduled',
      confirmedDate: today, preferredDate: today, confirmedTime: '9:00 AM', preferredTime: '9:00 AM', confirmedTimeWindow: '9:00 AM - 10:00 AM',
      paymentStatus: 'due', approvedFinalAmount: 295, totalPrice: 295, amountPaid: 0, techPayoutAmount: 150,
      ledger: { currency: 'usd', approvedCents: 29500, settledCents: 0, creditedCents: 0, entries: [] },
      vehicles: [{ year: 2024, make: 'Honda', model: 'Civic', category: 'cars' }],
      transactionalSmsConsent: { granted: true, recordedAt: new Date().toISOString(), textVersion: 'cd1-txn-sms-v3-2026-08-28', source: 'public_booking_checkbox', method: 'booking_checkbox', programName: 'Cardetail1', phoneE164: '+12015550144' },
      transactionalSmsConsentAccepted: true,
      paymentAttempts: [], changeRequests: [], eventLog: [], ...over,
    });
    return id;
  };
  const read = (id) => bookings.get(id, { type: 'json' });
  const patch = async (id, fields) => { const row = await read(id); await bookings.setJSON(id, { ...row, ...fields, bookingVersion: row.bookingVersion + 1 }); };
  const settlements = (id) => prisma.ledgerEntry.findMany({ where: { bookingId: id, kind: 'settlement' } });
  const texts = (id, templateKey) => prisma.smsOutbox.count({ where: { bookingId: id, templateKey } });
  const json = (res) => JSON.parse(res.body || '{}');

  // Technician Quick Ops (#504).
  const tech = (httpMethod, path, { cookie, csrf, body } = {}) => techHandler.handler({
    httpMethod, path, rawUrl: `https://cardetail1.com${path}`, body: body === undefined ? '' : JSON.stringify(body),
    headers: { host: 'cardetail1.com', accept: 'application/json', ...(cookie ? { cookie } : {}), ...(csrf ? { 'x-tq-csrf': csrf } : {}) },
  });
  const tokenOf = (result) => decodeURIComponent(result.techUrl.split('/').pop());
  const openTech = async (token) => {
    const res = await techHandler.handler({ httpMethod: 'POST', path: `/ops/t/${token}`, rawUrl: `https://cardetail1.com/ops/t/${token}`, body: '', headers: { host: 'cardetail1.com', accept: 'text/html' } });
    if (res.statusCode !== 303) return { status: res.statusCode };
    const cookie = String(res.headers['Set-Cookie']).split(';')[0];
    const view = await tech('GET', '/ops/t', { cookie });
    return { status: 303, cookie, csrf: json(view).csrfToken };
  };
  const techPay = (s, id, extra = {}) => read(id).then((b) => tech('POST', '/ops/t', { cookie: s.cookie, csrf: s.csrf, body: { action: 'record_cash', bookingVersion: b.bookingVersion, ...extra } }));

  // Admin Quick Ops (#506).
  const adminCall = (httpMethod, path, { cookie, csrf, admin, body, html } = {}) => adminHandler.handler({
    httpMethod, path, body: body ? JSON.stringify(body) : '',
    headers: { host: 'cardetail1.com', accept: html ? 'text/html' : 'application/json', ...(cookie ? { cookie } : {}), ...(csrf ? { 'x-qo-csrf': csrf } : {}), ...(admin ? { 'x-admin-key': admin } : {}) },
  });
  const openFromBoard = async (id, admin = 'good') => {
    const res = await adminCall('POST', '/.netlify/functions/admin-quick-ops', { admin, body: { action: 'open_from_admin', bookingId: id } });
    if (res.statusCode !== 200) return { status: res.statusCode };
    const cookie = res.headers['Set-Cookie'].split(';')[0];
    const page = await adminCall('GET', '/ops/q', { cookie });
    return { status: 200, cookie, csrf: json(page).csrfToken };
  };

  before(() => {
    for (const [key, value] of Object.entries(ENV)) { saved[key] = process.env[key]; process.env[key] = value; }
    const security = require('../netlify/lib/tech-security');
    originalVerify = security.verifyAdminKey;
    security.verifyAdminKey = async (headers) => (headers['x-admin-key'] === 'good' ? { ok: true } : { ok: false, error: 'unauthorized' });
    originalFetch = global.fetch;
    global.fetch = async () => { throw new Error('network_blocked_in_test'); };
    T = require('../netlify/lib/tech-quick-ops-token');
    Q = require('../netlify/lib/admin-quick-ops-token');
    A = require('../netlify/lib/quick-ops-assign');
    techHandler = require('../netlify/functions/tech-quick-ops');
    adminHandler = require('../netlify/functions/admin-quick-ops');
    prisma = getPrisma();
    bookings = memoryStore('cd1-bookings');
  });
  after(async () => {
    global.fetch = originalFetch;
    require('../netlify/lib/tech-security').verifyAdminKey = originalVerify;
    require('../netlify/lib/booking-repository').setBookingStoreOverride(null);
    require('../netlify/lib/slot-index').setSlotIndexStoreOverride(null);
    T.resetTechQuickOpsStoreFactories(); Q.resetQuickOpsStoreFactories(); A.resetQuickOpsTechRoster();
    await prisma.smsOutbox.deleteMany({ where: { bookingId: { startsWith: PREFIX } } });
    for (const [key, value] of Object.entries(saved)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
  });
  beforeEach(() => {
    require('../netlify/lib/booking-repository').setBookingStoreOverride(bookings);
    require('../netlify/lib/slot-index').setSlotIndexStoreOverride(createCasMemoryStore());
    const tokens = createCasMemoryStore(); const sessions = createCasMemoryStore();
    T.setTechQuickOpsStoreFactories({ tokenStore: () => tokens, sessionStore: () => sessions });
    const qTokens = createCasMemoryStore(); const qSessions = createCasMemoryStore();
    Q.setQuickOpsStoreFactories({ tokenStore: () => qTokens, sessionStore: () => qSessions });
    A.setQuickOpsTechRoster(async () => [
      { techId: 'sam', fullName: 'Sam Lee', active: true, phone: '2015550199' },
      { techId: 'kim', fullName: 'Kim Fox', active: true, phone: '2015550198' },
    ]);
  });

  const assign = async (id, techId) => {
    const r = await A.assignQuickOpsTech(await read(id), { skipSms: true, techId });
    assert.equal(r.ok, true, r.message || r.error);
    return r;
  };
  const reissue = async (id, requestId) => {
    const row = await read(id);
    const r = await A.reissueQuickOpsTechLink(row, { requestId, expectedBookingVersion: row.bookingVersion, skipSms: true });
    assert.equal(r.ok, true, r.message || r.error);
    return r;
  };

  it('a reissued technician link ends the old link and session; only the new session can record payment, once', async () => {
    const id = await seed();
    const first = await assign(id, 'sam');
    const s1 = await openTech(tokenOf(first));
    assert.equal(s1.status, 303);
    const second = await reissue(id, 'reissue-1');
    const oldLink = await openTech(tokenOf(first));
    assert.notEqual(oldLink.status, 303, 'the replaced link no longer opens');
    assert.equal((await tech('GET', '/ops/t', { cookie: s1.cookie })).statusCode, 401, 'the replaced session ended');
    const s2 = await openTech(tokenOf(second));
    assert.equal(s2.status, 303);

    await patch(id, { arrivedAt: new Date().toISOString(), jobStatus: 'in_progress', serviceStatus: 'in_progress' });
    const stale = await techPay(s1, id);
    assert.equal(stale.statusCode, 401);
    assert.equal((await settlements(id)).length, 0, 'the old session wrote nothing');

    const runs = await Promise.all([techPay(s2, id), techPay(s2, id), techPay(s2, id)]);
    assert.ok(runs.some((r) => r.statusCode === 200), JSON.stringify(runs.map((r) => json(r).error)));
    assert.equal((await techPay(s2, id)).statusCode, 409, 'a repeat after payment is refused');
    assert.deepEqual((await settlements(id)).map((r) => r.amountCents), [29500]);
  });

  it('a held incident job: the technician cannot record payment from Quick Ops; nothing is written or requested', async () => {
    const id = await seed();
    const link = await assign(id, 'sam');
    const s = await openTech(tokenOf(link));
    await patch(id, { arrivedAt: new Date().toISOString(), ...INCIDENT });
    const r = await techPay(s, id, { confirmServicePerformed: true });
    assert.equal(r.statusCode, 409);
    assert.equal(json(r).error, 'not_authorized');
    const after = await read(id);
    assert.equal(after.jobStatus, 'completed_pending_admin_review');
    assert.equal(after.adminReviewRequired, true);
    assert.equal((await settlements(id)).length, 0);
    assert.equal(await texts(id, DONE), 0);
    assert.equal(await texts(id, ACTION), 0);
  });

  it('reassignment to another technician ends the first technician\'s session before any payment', async () => {
    const id = await seed();
    const s = await openTech(tokenOf(await assign(id, 'sam')));
    await assign(id, 'kim');
    await patch(id, { arrivedAt: new Date().toISOString() });
    assert.equal((await techPay(s, id)).statusCode, 401);
    assert.equal((await settlements(id)).length, 0);
  });

  it('admin Quick Ops: expired link points to Admin Ops; the Jobs Board opens it only with an admin sign-in, for that booking', async () => {
    const id = await seed({ ...INCIDENT, arrivedAt: new Date().toISOString() });
    const other = await seed({ firstName: 'Second' });
    const expired = await adminCall('GET', '/ops/q/not-a-valid-token-000000000000000000000000', { html: true });
    assert.match(expired.body, /href="\/admin-ops\.html"/);
    assert.doesNotMatch(expired.body, /Test|Customer|295|Interior/);
    for (const admin of [null, 'bad']) assert.equal((await openFromBoard(id, admin)).status, 401);

    const techSession = await openTech(tokenOf(await assign(other, 'sam')));
    assert.equal((await adminCall('GET', '/ops/q', { cookie: techSession.cookie })).statusCode, 401, 'a technician session is not an admin session');

    const s = await openFromBoard(id);
    assert.equal(s.status, 200);
    const page = await adminCall('GET', '/ops/q', { cookie: s.cookie });
    assert.doesNotMatch(page.body, /Second/);
    const b = await read(id);
    const r = await adminCall('POST', '/.netlify/functions/admin-quick-ops', { cookie: s.cookie, csrf: s.csrf, body: { action: 'record_cash', bookingVersion: b.bookingVersion, confirmServicePerformed: true } });
    assert.equal(r.statusCode, 200, json(r).error);
    assert.equal(json(r).autoClose.closed, false);
    assert.equal(json(r).autoClose.reason, 'incident_review_pending');
    assert.equal((await read(id)).jobStatus, 'completed_pending_admin_review');
    assert.deepEqual((await settlements(id)).map((e) => e.amountCents), [29500]);
    const noCsrf = await adminCall('POST', '/.netlify/functions/admin-quick-ops', { cookie: s.cookie, body: { action: 'record_cash' } });
    assert.equal(noCsrf.statusCode, 403);
    assert.equal(await texts(id, DONE), 0);
  });
});
