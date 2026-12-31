'use strict';

/**
 * F4 portal latency fix on real PostgreSQL (disposable database only).
 *
 * 1. verifiedOwnershipMany must decide exactly like verifiedOwnership for every
 *    identity state, and a failed read must only affect the ids that needed it.
 * 2. The account portal with conflict-safe linking on must show the same rows
 *    and flags while reading fewer records: small accounts, a ~200-booking
 *    account, identity conflicts, concurrent calls and session switches.
 * Synthetic contacts only. Runs only when F4_PORTAL_BATCH_TEST_DATABASE_URL (or
 * DATABASE_URL) names a local disposable database.
 */
const test = require('node:test');

const assert = require('node:assert/strict');
const path = require('node:path');

const { createCasMemoryStore } = require('./helpers/cas-memory-store');
const TEST_URL = String(process.env.F4_PORTAL_BATCH_TEST_DATABASE_URL || process.env.DATABASE_URL || '').trim();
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
  'netlify/functions/customer-portal-auth',
  'netlify/lib/booking-history',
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
function harness({ bookings = {}, emailFails = false, f4 = false, durableMirror = true } = {}) {
  if (durableMirror) process.env.CD1_DURABLE_BOOKING_MIRROR = 'true'; else delete process.env.CD1_DURABLE_BOOKING_MIRROR;
  // As in production: the mirror is configured, so a complete garage read is 'mirror+blobs'.
  process.env.DATABASE_URL = TEST_URL;
  if (f4) process.env.CD1_CONFLICT_SAFE_ACCOUNT_LINK = 'true'; else delete process.env.CD1_CONFLICT_SAFE_ACCOUNT_LINK;
  bust();

  process.env.CONTEXT = 'production';
  process.env.PUBLIC_SITE_URL = 'https://cardetail1.com';
  process.env.CUSTOMER_SESSION_SECRET = 'test-customer-session-secret-32chars-min';
  process.env.RESEND_API_KEY = 'test-resend-key';
  process.env.RESEND_FROM = 'Sample <no-reply@example.test>';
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
  const challengeStore = createCasMemoryStore();
  cs.setAuthChallengeStoreFactory(() => challengeStore);

  const rl = require(path.join(ROOT, 'netlify/lib/public-rate-limit'));
  rl.setPublicRateLimitStoreFactory(() => rateStore);

  const emails = [];
  const originalFetch = global.fetch;
  global.fetch = async (url, init = {}) => {
    if (!String(url).includes('api.resend.com')) throw new Error('unexpected_fetch');
    if (emailFails) {
      return { ok: false, status: 500, text: async () => 'provider down' };
    }
    let sent = {};
    try { sent = JSON.parse(init.body || '{}'); } catch { sent = {}; }
    emails.push({ at: Date.now(), to: sent.to, text: String(sent.text || '') });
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
    authFn: require(path.join(ROOT, 'netlify/functions/customer-portal-auth')),
    restore() {
      global.fetch = originalFetch;
      opsDb.setOpsStoreOverride(null);
      repo.setBookingStoreOverride(null);
      accessToken.resetAppointmentAccessStoreFactories();
      notif.resetNotificationClaimStoreFactory();
      cs.resetCustomerSessionStoreFactory();
      cs.resetAuthChallengeStoreFactory();
      rl.resetPublicRateLimitStoreFactory();
      bust();
    },
  };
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

const RUN = `B${Date.now().toString(36).toUpperCase()}`;
let seq = 0;
function contact(tag = 'c') {
  seq += 1;
  const n = String(1000 + seq).slice(-4);
  return { email: `${tag}.${RUN.toLowerCase()}.${seq}@example.test`, phone: `201555${n}` };
}

async function account(h, c, status = 'active') {
  const service = h.accountService;
  const row = await h.prisma.customerAccount.create({ data: { status } });
  await h.prisma.customerProfile.create({
    data: {
      customerAccountId: row.id,
      email: c.email,
      normalizedEmail: service.normalizeEmail(c.email),
      phone: c.phone,
      normalizedPhone: service.normalizePhone(c.phone),
    },
  });
  return row.id;
}

async function pgRow(h, id, customerAccountId = null) {
  await h.prisma.booking.create({ data: { id, status: 'submitted', isDraft: false, customerAccountId } });
}

const bid = (tag) => `CD1-${RUN}${tag}`.toUpperCase();

function countStrongReads(store) {
  const counts = new Map();
  const original = store.getWithMetadata.bind(store);
  store.getWithMetadata = async (key, opts) => {
    if (opts && opts.consistency === 'strong') counts.set(key, (counts.get(key) || 0) + 1);
    return original(key, opts);
  };
  return counts;
}

async function sessionFor(h, c, accountId) {
  const minted = await h.cs.createAccountSession({
    phoneDigits: c.phone, email: c.email, customerAccountId: accountId, basis: 'verified_login',
  });
  return minted.token;
}

test.before(async () => {
  if (skip) return;
  await realPrisma().$executeRawUnsafe('TRUNCATE "AuditEvent", "Booking", "CustomerProfile", "CustomerAccount" CASCADE');
});
test.after(async () => { if (sharedPrisma) await sharedPrisma.$disconnect(); });

test('verifiedOwnershipMany decides exactly like verifiedOwnership in every identity state', { skip }, async (t) => {
  const a = contact('a');
  const b = contact('b');
  const h = harness({ f4: true });
  t.after(() => h.restore());
  const A = await account(h, a);
  const B = await account(h, b);
  const S = await account(h, contact('s'), 'disabled');
  const rows = {
    NONE: [null, null],
    PGNULL: [null, 'row'],
    BOTH: [A, A],
    BLOBONLY: [A, 'row'],
    PGONLY: [null, A],
    MISMATCH: [A, B],
    PENDING: [A, A, { status: 'pending', accountId: A }],
    QUAR: [A, A, { status: 'quarantined', accountId: A }],
    LINKEDBAD: [A, A, { status: 'linked', accountId: B }],
    LINKEDOK: [A, A, { status: 'linked', accountId: A }],
    SUSP: [S, S],
  };
  for (const [tag, [blobOwner, pg, marker]] of Object.entries(rows)) {
    const id = bid(`EQ${tag}`);
    const record = { id, kind: 'booking', isDraft: false, bookingVersion: 1, email: a.email, phone: a.phone,
      status: 'Pending Review', preferredDate: '2099-03-01', ...(blobOwner ? { customerAccountId: blobOwner } : {}),
      ...(marker ? { accountLinkReconciliation: marker } : {}) };
    await h.bookingsStore.setJSON(id, record);
    if (pg === 'row') await pgRow(h, id, null);
    else if (pg) await pgRow(h, id, pg);
  }
  const ids = [...Object.keys(rows).map((tag) => bid(`EQ${tag}`)), bid('EQMISSING')];
  const many = await h.linkage.verifiedOwnershipMany(ids, { prisma: h.prisma });
  for (const id of ids) {
    const one = await h.linkage.verifiedOwnership(id, { prisma: h.prisma });
    const got = many.get(id);
    assert.deepEqual({ ok: got.ok, reason: got.reason, owner: got.owner, booking: got.booking && got.booking.id },
      { ok: one.ok, reason: one.reason, owner: one.owner, booking: one.booking && one.booking.id }, id);
    for (const s of [A, B, null]) assert.equal(h.linkage.ownershipAllows(s, got), h.linkage.ownershipAllows(s, one), `${id} allows ${s}`);
  }
  assert.equal(many.get(bid('EQMISSING')).reason, 'missing');
  assert.equal(many.get(bid('EQMISMATCH')).reason, 'restricted');
  assert.equal(many.get(bid('EQBLOBONLY')).reason, 'one_sided');
  assert.equal(many.get(bid('EQBOTH')).ok, true);
});

test('a failed read makes only the ids that needed it unavailable', { skip }, async (t) => {
  const a = contact('f');
  const h = harness({ f4: true });
  t.after(() => h.restore());
  const A = await account(h, a);
  const ok = bid('FOK');
  const broken = bid('FBROKEN');
  const free = bid('FFREE');
  for (const [id, owner] of [[ok, A], [broken, A], [free, null]]) {
    await h.bookingsStore.setJSON(id, { id, kind: 'booking', isDraft: false, email: a.email, phone: a.phone, ...(owner ? { customerAccountId: owner } : {}) });
    await pgRow(h, id, owner);
  }
  const original = h.bookingsStore.getWithMetadata.bind(h.bookingsStore);
  h.bookingsStore.getWithMetadata = async (key, opts) => {
    if (key === broken) throw new Error('blob_down');
    return original(key, opts);
  };
  let got = await h.linkage.verifiedOwnershipMany([ok, broken, free], { prisma: h.prisma });
  assert.equal(got.get(ok).ok, true);
  assert.equal(got.get(broken).reason, 'unavailable');
  assert.equal(got.get(free).ok, true);

  const rowsDown = new Proxy(h.prisma, { get(target, prop) {
    if (prop === 'booking') return { findMany: async () => { throw new Error('pg_down'); } };
    return target[prop];
  } });
  got = await h.linkage.verifiedOwnershipMany([ok, free], { prisma: rowsDown });
  assert.equal(got.get(ok).reason, 'unavailable');
  assert.equal(got.get(free).reason, 'unavailable');

  const statusDown = new Proxy(h.prisma, { get(target, prop) {
    if (prop === 'customerAccount') return { findMany: async () => { throw new Error('pg_down'); } };
    return target[prop];
  } });
  got = await h.linkage.verifiedOwnershipMany([ok, free], { prisma: statusDown });
  assert.equal(got.get(ok).reason, 'unavailable', 'an owned booking needs the account status');
  assert.equal(got.get(free).ok, true, 'a booking with no owner does not');
  assert.equal((await h.linkage.verifiedOwnershipMany([ok], { prisma: null })).get(ok).reason, 'unavailable');
});

function visibleIds(r) { return (r.body.bookings || []).map((b) => b.id).sort(); }

for (const f4 of [false, true]) {
  test(`small accounts (1-3 bookings) see exactly their own bookings, F4 ${f4 ? 'on' : 'off'}`, { skip }, async (t) => {
    const h = harness({ f4 });
    t.after(() => h.restore());
    const people = [];
    for (let n = 1; n <= 3; n += 1) {
      const c = contact(`s${n}${f4 ? 'n' : 'f'}`);
      const acc = await account(h, c);
      const ids = [];
      for (let k = 0; k < n; k += 1) {
        const id = bid(`S${f4 ? 'N' : 'F'}${n}${k}`);
        await h.bookingsStore.setJSON(id, baseBooking({ id, email: c.email, phone: c.phone, customerAccountId: acc, preferredDate: `2099-0${k + 1}-01` }));
        await pgRow(h, id, acc);
        ids.push(id);
      }
      people.push({ c, acc, ids });
    }
    for (const p of people) {
      const r = await portal(h, await sessionFor(h, p.c, p.acc));
      assert.equal(r.statusCode, 200);
      assert.deepEqual(visibleIds(r), [...p.ids].sort());
      assert.equal(r.body.bookingsComplete, true);
    }
  });
}

async function bigAccount(h, tag, { conflictCount = 3, hiddenOwned = 170, visibleOwned = 27 } = {}) {
  const c = contact(`big${tag}`);
  const acc = await account(h, c);
  const otherC = contact(`oth${tag}`);
  const other = await account(h, otherC);
  const visible = [];
  const conflicts = [];
  for (let k = 0; k < visibleOwned; k += 1) {
    const id = bid(`${tag}V${k}`);
    await h.bookingsStore.setJSON(id, baseBooking({ id, email: c.email, phone: c.phone, customerAccountId: acc, preferredDate: '2099-06-01' }));
    await pgRow(h, id, acc);
    visible.push(id);
  }
  for (let k = 0; k < hiddenOwned; k += 1) {
    const id = bid(`${tag}H${k}`);
    await h.bookingsStore.setJSON(id, baseBooking({ id, email: c.email, phone: c.phone, customerAccountId: acc, jobStatus: 'archived_test', preferredDate: '2020-01-01' }));
    await pgRow(h, id, acc);
  }
  for (let k = 0; k < conflictCount; k += 1) {
    // Same contact, owned by another account in both stores: an identity conflict.
    const id = bid(`${tag}C${k}`);
    await h.bookingsStore.setJSON(id, baseBooking({ id, email: c.email, phone: c.phone, customerAccountId: other, preferredDate: '2099-07-01' }));
    await pgRow(h, id, other);
    conflicts.push(id);
  }
  return { c, acc, visible, conflicts, total: visibleOwned + hiddenOwned + conflictCount };
}

test('a ~200-booking account with identity conflicts: same rows and flags, fewer strong reads', { skip }, async (t) => {
  const h = harness({ f4: true });
  t.after(() => h.restore());
  const big = await bigAccount(h, 'BG');
  const reads = countStrongReads(h.bookingsStore);
  const r = await portal(h, await sessionFor(h, big.c, big.acc));
  assert.equal(r.statusCode, 200);
  assert.deepEqual(visibleIds(r), [...big.visible].sort(), 'own visible bookings only');
  for (const id of big.conflicts) assert.ok(!visibleIds(r).includes(id), 'another account\'s booking is withheld');
  assert.equal(r.body.resetBookingCache, true, 'the conflict still resets the client cache');
  const verificationReads = [...reads.values()].reduce((sum, n) => sum + n, 0) - big.total; // minus the listing
  assert.ok(verificationReads < big.total / 2, `verification reads ${verificationReads} of ${big.total} candidates`);
  for (const id of [...big.visible, ...big.conflicts]) assert.equal(reads.get(id), 2, `${id}: listing + verification`);
});

test('with no conflict every hidden candidate is still verified (nothing is skipped)', { skip }, async (t) => {
  const h = harness({ f4: true });
  t.after(() => h.restore());
  const big = await bigAccount(h, 'NC', { conflictCount: 0, hiddenOwned: 40, visibleOwned: 5 });
  const reads = countStrongReads(h.bookingsStore);
  const r = await portal(h, await sessionFor(h, big.c, big.acc));
  assert.deepEqual(visibleIds(r), [...big.visible].sort());
  assert.ok(!r.body.resetBookingCache);
  for (const [id, n] of reads) assert.equal(n, 2, `${id} verified`);
});

test('a hidden booking that moved to another account still resets the cache', { skip }, async (t) => {
  const h = harness({ f4: true });
  t.after(() => h.restore());
  const big = await bigAccount(h, 'MV', { conflictCount: 0, hiddenOwned: 20, visibleOwned: 2 });
  const otherC = contact('mvo');
  const other = await account(h, otherC);
  const id = bid('MVMOVED');
  await h.bookingsStore.setJSON(id, baseBooking({ id, email: big.c.email, phone: big.c.phone, customerAccountId: other, jobStatus: 'archived_test' }));
  await pgRow(h, id, other);
  const r = await portal(h, await sessionFor(h, big.c, big.acc));
  assert.deepEqual(visibleIds(r), [...big.visible].sort());
  assert.equal(r.body.resetBookingCache, true);
});

test('concurrent calls and session switches return each session only its own bookings', { skip }, async (t) => {
  const h = harness({ f4: true });
  t.after(() => h.restore());
  const one = await bigAccount(h, 'X1', { conflictCount: 2, hiddenOwned: 30, visibleOwned: 4 });
  const two = await bigAccount(h, 'X2', { conflictCount: 0, hiddenOwned: 10, visibleOwned: 3 });
  const s1 = await sessionFor(h, one.c, one.acc);
  const s2 = await sessionFor(h, two.c, two.acc);
  const calls = [];
  for (let k = 0; k < 6; k += 1) calls.push(portal(h, k % 2 ? s2 : s1, `203.0.113.${40 + k}`));
  const results = await Promise.all(calls);
  results.forEach((r, k) => {
    assert.equal(r.statusCode, 200);
    assert.deepEqual(visibleIds(r), [...(k % 2 ? two : one).visible].sort(), `call ${k}`);
  });
  const leak = results.flatMap((r) => visibleIds(r)).filter((id) => one.conflicts.includes(id));
  assert.deepEqual(leak, []);
});
