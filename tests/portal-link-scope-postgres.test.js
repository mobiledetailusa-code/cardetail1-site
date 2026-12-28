'use strict';

/**
 * Appointment-link session scope on real PostgreSQL (disposable database only).
 *
 * A link opened for one booking must only reach bookings that the link's
 * contact provably owns. Runs only when PORTAL_SCOPE_TEST_DATABASE_URL names a
 * local disposable database.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const { createCasMemoryStore } = require('./helpers/cas-memory-store');
const TEST_URL = String(process.env.PORTAL_SCOPE_TEST_DATABASE_URL || process.env.DATABASE_URL || '').trim();
// Local or CI throwaway database only: loopback host and a *_ci / *test* name.
const localDisposable = /^postgres(ql)?:\/\/[^@/]*@(localhost|127\.0\.0\.1):\d+\/[a-z0-9_]*(_ci|test)[a-z0-9_]*(\?.*)?$/.test(TEST_URL);
const skip = localDisposable ? false : 'needs a local disposable PostgreSQL database';
let sharedPrisma = null;
function realPrisma() {
  if (sharedPrisma) return sharedPrisma;
  const { PrismaClient } = require('@prisma/client');
  const { PrismaPg } = require('@prisma/adapter-pg');
  sharedPrisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: TEST_URL, max: 4 }) });
  return sharedPrisma;
}

const ROOT = path.resolve(__dirname, '..');

const MODULES = [
  'netlify/lib/prisma',
  'netlify/lib/tech-security',
  'netlify/lib/ops-db',
  'netlify/lib/booking-repository',
  'netlify/lib/booking-prisma-mirror',
  'netlify/lib/appointment-access-token',
  'netlify/lib/appointment-booking-linkage',
  'netlify/lib/booking-transactional-notifications',
  'netlify/lib/customer-session',
  'netlify/lib/public-rate-limit',
  'netlify/lib/customer-account-service',
  'netlify/functions/customer-appointment-access',
  'netlify/functions/customer-portal-data',
];

function bust() {
  for (const rel of MODULES) {
    delete require.cache[require.resolve(path.join(ROOT, rel))];
  }
}

function listableStore(seed = {}) {
  const store = createCasMemoryStore(seed);
  store.list = async () => ({ blobs: [...store._data.keys()].map((key) => ({ key })) });
  return store;
}

function baseBooking(overrides = {}) {
  return {
    isDraft: false,
    firstName: 'Owner',
    lastName: 'Example',
    email: 'owner@example.com',
    phone: '2015550143',
    package: 'Interior Detail',
    preferredTime: '10:00 AM',
    status: 'Pending Review',
    appointmentStatus: 'pending_review',
    jobStatus: 'pending_review',
    bookingVersion: 1,
    totalPrice: 199,
    ...overrides,
  };
}

/**
 * Boot the real functions against in-memory Blobs + Prisma.
 * Modules are re-required after the seams are installed because several of
 * them destructure their dependencies at load time.
 */
function harness({ bookings = {}, emailFails = false, f4 = false } = {}) {
  if (f4) process.env.CD1_CONFLICT_SAFE_ACCOUNT_LINK = 'true'; else delete process.env.CD1_CONFLICT_SAFE_ACCOUNT_LINK;
  bust();

  process.env.CONTEXT = 'production';
  process.env.PUBLIC_SITE_URL = 'https://cardetail1.com';
  process.env.CUSTOMER_SESSION_SECRET = 'test-customer-session-secret-32chars-min';
  process.env.RESEND_API_KEY = 'test-resend-key';
  process.env.CUSTOMER_TRANSACTIONAL_SMS_ENABLED = '';
  delete process.env.PUBLIC_RATE_LIMIT_CUSTOMER_APPOINTMENT_ACCESS_RESEND_MAX;
  delete process.env.DEPLOY_URL;
  delete process.env.DEPLOY_PRIME_URL;
  delete process.env.BRANCH;

  const bookingsStore = listableStore(bookings);
  const tokenStore = createCasMemoryStore();
  const focusStore = createCasMemoryStore();
  const claimStore = createCasMemoryStore();
  const sessionStore = createCasMemoryStore();
  const rateStore = createCasMemoryStore();
  const prisma = realPrisma();

  const techSecurity = require(path.join(ROOT, 'netlify/lib/tech-security'));
  techSecurity.blobsStore = async (name) => {
    if (name === 'cd1-bookings') return bookingsStore;
    if (name === 'cd1-appointment-access-tokens') return tokenStore;
    if (name === 'cd1-appointment-focus-refs') return focusStore;
    if (name === 'cd1-notification-claims') return claimStore;
    return createCasMemoryStore();
  };

  const prismaMod = require(path.join(ROOT, 'netlify/lib/prisma'));
  prismaMod.tryGetPrisma = () => prisma;

  const opsDb = require(path.join(ROOT, 'netlify/lib/ops-db'));
  opsDb.setOpsStoreOverride(bookingsStore);
  const repo = require(path.join(ROOT, 'netlify/lib/booking-repository'));
  repo.setBookingStoreOverride(bookingsStore);

  const accessToken = require(path.join(ROOT, 'netlify/lib/appointment-access-token'));
  accessToken.setAppointmentAccessStoreFactories({
    tokenStore: () => tokenStore,
    focusStore: () => focusStore,
  });

  const notif = require(path.join(ROOT, 'netlify/lib/booking-transactional-notifications'));
  notif.setNotificationClaimStoreFactory(() => claimStore);

  const cs = require(path.join(ROOT, 'netlify/lib/customer-session'));
  cs.setCustomerSessionStoreFactory(() => sessionStore);

  const rl = require(path.join(ROOT, 'netlify/lib/public-rate-limit'));
  rl.setPublicRateLimitStoreFactory(() => rateStore);

  const emails = [];
  const originalFetch = global.fetch;
  global.fetch = async (url) => {
    if (!String(url).includes('api.resend.com')) throw new Error('unexpected_fetch');
    if (emailFails) {
      return { ok: false, status: 500, text: async () => 'provider down' };
    }
    emails.push({ at: Date.now() });
    return { ok: true, status: 200, json: async () => ({ id: `email_${emails.length}` }) };
  };

  return {
    prisma,
    emails,
    bookingsStore,
    tokenStore,
    accessToken,
    notif,
    cs,
    accountService: require(path.join(ROOT, 'netlify/lib/customer-account-service')),
    linkage: require(path.join(ROOT, 'netlify/lib/appointment-booking-linkage')),
    accessFn: require(path.join(ROOT, 'netlify/functions/customer-appointment-access')),
    portalFn: require(path.join(ROOT, 'netlify/functions/customer-portal-data')),
    restore() {
      global.fetch = originalFetch;
      opsDb.setOpsStoreOverride(null);
      repo.setBookingStoreOverride(null);
      accessToken.resetAppointmentAccessStoreFactories();
      notif.resetNotificationClaimStoreFactory();
      cs.resetCustomerSessionStoreFactory();
      rl.resetPublicRateLimitStoreFactory();
      bust();
    },
  };
}

async function exchange(h, token, ip = '203.0.113.10') {
  return h.accessFn.handler({
    httpMethod: 'POST',
    headers: {
      'content-type': 'application/x-www-form-urlencoded',
      'x-nf-client-connection-ip': ip,
    },
    body: `action=exchange&token=${encodeURIComponent(token)}`,
  });
}

function sessionTokenFrom(response) {
  const setCookie = String(response.headers?.['Set-Cookie'] || '');
  if (!setCookie) return null;
  return setCookie.split(';')[0].split('=').slice(1).join('=');
}

async function portal(h, sessionToken, body = {}, ip = '203.0.113.10') {
  const res = await h.portalFn.handler({
    httpMethod: 'POST',
    headers: {
      cookie: `cd1_customer_session=${sessionToken}`,
      'content-type': 'application/json',
      'x-nf-client-connection-ip': ip,
    },
    body: JSON.stringify({ mode: 'account', ...body }),
  });
  return { statusCode: res.statusCode, body: JSON.parse(res.body) };
}

async function resend(h, token, ip = '203.0.113.11') {
  return h.accessFn.handler({
    httpMethod: 'POST',
    headers: { 'content-type': 'application/json', 'x-nf-client-connection-ip': ip },
    body: JSON.stringify({ action: 'resend', token }),
  });
}

const RUN = `S${Date.now().toString(36).toUpperCase()}`;
const rnd = () => String(1000 + Math.floor(Math.random() * 9000));
function seed(tag) {
  const run = `${RUN}${tag}`;
  const OWNER = { email: `holder.${run.toLowerCase()}@example.test`, phone: `973555${rnd()}` };
  const OTHER_PHONE = `862555${rnd()}`;
  const OTHER_EMAIL = `visitor.${run.toLowerCase()}@example.test`;
  const id = (n) => `CD1-${run}${n}`;
  const common = { firstName: 'Sample' };
  return {
    OWNER, OTHER_PHONE,
    ids: { past: id('P1'), future: id('F1'), a: id('A1'), b: id('B1') },
    bookings: {
      [id('P1')]: baseBooking({ ...common, id: id('P1'), email: OWNER.email, phone: OWNER.phone, preferredDate: '2020-02-01', createdAt: '2020-01-20T10:00:00.000Z', address: '11 Sample Lane', totalPrice: 349, status: 'Completed', appointmentStatus: 'completed', jobStatus: 'completed' }),
      [id('F1')]: baseBooking({ ...common, id: id('F1'), email: OWNER.email, phone: OWNER.phone, preferredDate: '2099-03-01', createdAt: '2099-01-01T10:00:00.000Z', address: '11 Sample Lane', totalPrice: 289 }),
      [id('A1')]: baseBooking({ ...common, id: id('A1'), email: OWNER.email, phone: OTHER_PHONE, preferredDate: '2099-04-01', createdAt: '2099-02-01T10:00:00.000Z', address: '99 Other Rd', totalPrice: 199 }),
      [id('B1')]: baseBooking({ ...common, id: id('B1'), email: OTHER_EMAIL, phone: OWNER.phone, preferredDate: '2099-05-01', createdAt: '2099-02-02T10:00:00.000Z', address: '98 Other Rd', totalPrice: 199 }),
    },
  };
}

async function openLink(h, bookingId, email, phoneDigits, ip) {
  const minted = await h.accessToken.createAppointmentAccessToken({
    bookingId, email, phoneDigits, eventType: 'booking.request_received',
  });
  const res = await exchange(h, minted.token, ip);
  return { res, session: sessionTokenFrom(res) };
}

const idsOf = (r) => (r.body.bookings || []).map((b) => b.id);

for (const f4 of [false, true]) {
  test(`appointment link session scope, conflict-safe linking ${f4 ? 'on' : 'off'}`, { skip }, async (t) => {
    const { ids, bookings, OWNER, OTHER_PHONE } = seed(f4 ? 'N' : 'F');
    const h = harness({ bookings, f4 });
    t.after(() => h.restore());

    await openLink(h, ids.past, OWNER.email, OWNER.phone, '203.0.113.20');
    const own = await openLink(h, ids.future, OWNER.email, OWNER.phone, '203.0.113.20');
    assert.equal(own.res.statusCode, 302);
    const before = idsOf(await portal(h, own.session, {}, '203.0.113.20'));
    assert.ok(before.includes(ids.past) && before.includes(ids.future), 'account history after its own links');

    for (const [label, bid] of [['variant A', ids.a], ['variant B', ids.b]]) {
      const b = bookings[bid];
      const visit = await openLink(h, bid, b.email, b.phone, '198.51.100.7');
      if (!visit.session) continue; // refused outright is also in scope
      const seen = await portal(h, visit.session, {}, '198.51.100.7');
      const raw = JSON.stringify(seen.body);
      assert.ok(!idsOf(seen).includes(ids.past) && !idsOf(seen).includes(ids.future), `${label}: scope stays within the link`);
      assert.ok(!raw.includes('11 Sample Lane'), `${label}: no other account data`);
    }

    const after = idsOf(await portal(h, own.session, {}, '203.0.113.20'));
    assert.ok(after.includes(ids.past) && after.includes(ids.future), 'account keeps its own history');
    assert.ok(!after.includes(ids.a) && !after.includes(ids.b), 'account does not gain unrelated bookings');

    // Sessions minted before sessions recorded their basis.
    const row = await h.prisma.booking.findUnique({ where: { id: ids.past }, select: { customerAccountId: true } });
    assert.ok(row && row.customerAccountId);
    const older = await h.cs.createAccountSession({ phoneDigits: OTHER_PHONE, email: OWNER.email, bookingIds: [ids.a, ids.past, ids.future], customerAccountId: row.customerAccountId, basis: null });
    const olderSeen = await portal(h, older.token, {}, '198.51.100.8');
    assert.ok(!idsOf(olderSeen).includes(ids.past) && !idsOf(olderSeen).includes(ids.future), 'an older session is held to the same scope');
    const ownOlder = await h.cs.createAccountSession({ phoneDigits: OWNER.phone, email: OWNER.email, bookingIds: [ids.past], customerAccountId: row.customerAccountId, basis: null });
    assert.ok(idsOf(await portal(h, ownOlder.token, {}, '203.0.113.21')).includes(ids.future), 'an older session of the account itself keeps its history');
  });
}

test.after(async () => { if (sharedPrisma) await sharedPrisma.$disconnect(); });
