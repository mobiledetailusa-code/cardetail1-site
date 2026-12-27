'use strict';
/**
 * Incident payment hold and completion idempotency against a real PostgreSQL
 * ledger (disposable database; runs in CI, skipped locally without
 * DATABASE_URL). Bookings live in an in-memory CAS Blob store; SMS goes to the
 * real SmsOutbox table and is never sent (no provider, network blocked).
 */
const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
// Every Blob store (bookings, tech sessions, links, rate limits) is in memory.
const STORES = new Map();
const memoryStore = (name) => { if (!STORES.has(name)) STORES.set(name, makeStore()); return STORES.get(name); };
const blobsPath = require.resolve('@netlify/blobs');
require.cache[blobsPath] = { id: blobsPath, filename: blobsPath, loaded: true, exports: { getStore: (o) => memoryStore(typeof o === 'string' ? o : o && o.name) } };
const { getPrisma, prismaConfigured } = require('../netlify/lib/prisma');

const skip = !prismaConfigured() && process.env.CI !== 'true'
  ? 'DATABASE_URL not set (disposable PostgreSQL required; runs in CI)'
  : false;
const PREFIX = `CD1-HOLD-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`.toUpperCase();
const ENV = {
  CONTEXT: 'production', BRANCH: 'master', URL: 'https://cardetail1.com', PUBLIC_SITE_URL: 'https://cardetail1.com',
  CD1_POSTGRES_PAYMENT: '1', CUSTOMER_TRANSACTIONAL_SMS_ENABLED: 'true', CUSTOMER_SESSION_SECRET: 'synthetic-customer-session-secret-32ch',
  TWILIO_OUTBOX_ENABLED: 'true', TWILIO_ENABLED: 'true', TWILIO_PRODUCTION_SENDS_ENABLED: 'false',
};
const DAY = 86400000;
const isoDay = (offset) => new Date(Date.now() + offset * DAY).toISOString().slice(0, 10);
const TECH = { techId: 'TECH-HOLD00000001', fullName: 'Alex Rivera', active: true, onboarding: { completed: true } };

function makeStore() { // eslint-disable-line no-inner-declarations
  const data = new Map(); let seq = 0;
  const etagOf = (k) => (data.has(k) ? data.get(k).etag : null);
  return {
    async get(k, o = {}) { const r = data.get(k); if (!r) return null; return o.type === 'json' ? JSON.parse(r.value) : r.value; },
    async getWithMetadata(k, o = {}) { const r = data.get(k); if (!r) return null; return { data: o.type === 'json' ? JSON.parse(r.value) : r.value, etag: r.etag, metadata: {} }; },
    async setJSON(k, v, o = {}) {
      if (o.onlyIfNew && data.has(k)) return { modified: false };
      if (o.onlyIfMatch && etagOf(k) !== o.onlyIfMatch) return { modified: false };
      seq += 1; data.set(k, { value: JSON.stringify(v), etag: `"e${seq}"` });
      return { modified: true, etag: `"e${seq}"` };
    },
    async set(k, v) { seq += 1; data.set(k, { value: v, etag: `"e${seq}"` }); return { modified: true }; },
    async delete(k) { data.delete(k); },
    list(o = {}) {
      const keys = [...data.keys()].filter((k) => !o.prefix || k.startsWith(o.prefix)).sort();
      const page = { blobs: keys.map((key) => ({ key, etag: etagOf(key) })), directories: [] };
      if (o.paginate) return { async* [Symbol.asyncIterator]() { yield page; } };
      return Promise.resolve(page);
    },
  };
}

describe('Incident payment hold with a PostgreSQL ledger', { skip }, () => {
  const saved = {};
  let prisma; let bookings; let originalFetch; let originalStore; let token; let seq = 0;
  const store = memoryStore;

  const seed = async (over = {}) => {
    seq += 1;
    const id = `${PREFIX}-${seq}`;
    const date = isoDay(-1);
    await bookings.setJSON(id, {
      id, kind: 'booking', schemaVersion: 1, bookingVersion: 3, quoteVersion: 1,
      firstName: 'Test', lastName: 'Customer', phone: '2015550144', email: 'customer@example.com',
      status: 'Confirmed', appointmentStatus: 'confirmed', jobStatus: 'in_progress', serviceStatus: 'in_progress',
      assignedTechId: TECH.techId, assignedTechName: TECH.fullName, assignmentKind: 'registered',
      confirmedDate: date, preferredDate: date, confirmedTimeWindow: '9:00 AM - 10:00 AM', zipCode: '07102',
      paymentStatus: 'due', paymentWorkflowStatus: 'awaiting_customer_payment',
      approvedFinalAmount: 295, totalPrice: 295, amountPaid: 0, paymentMethodPreference: 'card_onsite',
      ledger: { currency: 'usd', approvedCents: 29500, settledCents: 0, creditedCents: 0, entries: [] },
      transactionalSmsConsent: { granted: true, recordedAt: new Date().toISOString(), textVersion: 'cd1-txn-sms-v3-2026-08-28', source: 'public_booking_checkbox', method: 'booking_checkbox', programName: 'Cardetail1', phoneE164: '+12015550144' },
      transactionalSmsConsentAccepted: true,
      photosBefore: ['/.netlify/functions/job-photo-image?id=jobph_1_ab'], photosAfter: ['/.netlify/functions/job-photo-image?id=jobph_2_cd'],
      paymentAttempts: [], changeRequests: [], eventLog: [], ...over,
    });
    return id;
  };
  const read = (id) => bookings.get(id, { type: 'json' });
  const settlements = (id) => prisma.ledgerEntry.findMany({ where: { bookingId: id, kind: 'settlement' } });
  const texts = (id, templateKey) => prisma.smsOutbox.count({ where: { bookingId: id, templateKey } });
  const ACTION = 'booking.customer_action_required';
  const DONE = 'booking.service_completed';

  const complete = async (id, body) => {
    const { handler } = require('../netlify/functions/tech-complete-job');
    const res = await handler({ httpMethod: 'POST', headers: { 'x-tech-token': token, host: 'cardetail1.com' }, body: JSON.stringify({ bookingId: id, technicianConfirmation: true, ...body }) });
    return { statusCode: res.statusCode, ...JSON.parse(res.body || '{}') };
  };
  const admin = async (id, body) => {
    const { handleAdminAction } = require('../netlify/functions/admin-ops-jobs');
    const res = await handleAdminAction({ bookingId: id, expectedBookingVersion: (await read(id)).bookingVersion, reason: 'test', ...body });
    return { statusCode: res.statusCode, ...JSON.parse(res.body || '{}') };
  };
  const NORMAL = { checklist: { service_completed: true, work_documented: true } };
  const ISSUE = { checklist: { issue_reported: true }, issueNotes: 'Paint damage found before service' };

  before(async () => {
    for (const [key, value] of Object.entries(ENV)) { saved[key] = process.env[key]; process.env[key] = value; }
    const security = require('../netlify/lib/tech-security');
    originalStore = security.blobsStore;
    security.blobsStore = async (name) => store(name);
    originalFetch = global.fetch;
    global.fetch = async () => { throw new Error('network_blocked_in_test'); };
    prisma = getPrisma();
    bookings = store('cd1-bookings');
    require('../netlify/lib/booking-repository').setBookingStoreOverride(bookings);
    token = crypto.randomBytes(32).toString('hex');
    await store('cd1-tech-sessions').setJSON('tsess-' + token.slice(0, 16), { token, techId: TECH.techId, techName: TECH.fullName, createdAt: 0, expiresAt: Number.MAX_SAFE_INTEGER });
    await store('cd1-tech-accounts').setJSON('tech-' + TECH.techId, TECH);
  });
  after(async () => {
    global.fetch = originalFetch;
    require('../netlify/lib/tech-security').blobsStore = originalStore;
    require('../netlify/lib/booking-repository').setBookingStoreOverride(null);
    await prisma.smsOutbox.deleteMany({ where: { bookingId: { startsWith: PREFIX } } });
    for (const [key, value] of Object.entries(saved)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
  });
  beforeEach(() => { require('../netlify/lib/booking-repository').setBookingStoreOverride(bookings); });

  it('simultaneous cash completions and replays settle once on the ledger', async () => {
    const id = await seed();
    const runs = await Promise.all(Array.from({ length: 5 }, (_, i) => complete(id, {
      ...NORMAL, requestId: i % 2 ? 'same' : `r${i}`, paymentChannel: 'cash', cashCollectedAmount: 295,
    })));
    assert.ok(runs.some((r) => r.statusCode === 200), JSON.stringify(runs.map((r) => r.error)));
    for (const replay of [{ idempotent: true }, {}]) {
      const r = await complete(id, { ...NORMAL, requestId: 'late', paymentChannel: 'cash', cashCollectedAmount: 295, ...replay });
      assert.equal(r.statusCode, 200);
      assert.equal(r.idempotent, true);
    }
    const s = await read(id);
    assert.deepEqual((await settlements(id)).map((r) => r.amountCents), [29500]);
    assert.equal(s.eventLog.filter((e) => e.action === 'job_completion_submitted').length, 1);
    assert.equal(s.jobStatus, 'completed_paid');
  });

  it('incident + cash in the field: one settlement, job held, nothing requested', async () => {
    const id = await seed();
    const r = await complete(id, { ...ISSUE, requestId: 'r1', paymentChannel: 'cash', cashCollectedAmount: 295 });
    assert.equal(r.statusCode, 200, r.error);
    const s = await read(id);
    assert.equal(s.jobStatus, 'completed_pending_admin_review');
    assert.equal(s.adminReviewRequired, true);
    assert.equal(s.paymentStatus, 'paid_cash');
    assert.equal((await settlements(id)).length, 1);
    assert.equal(await texts(id, ACTION), 0);
  });

  it('incident, then cash recorded in Quick Ops: payment kept, job not closed, no completion text', async () => {
    const id = await seed();
    await complete(id, { ...ISSUE, requestId: 'r1', paymentChannel: 'customer_unavailable' });
    assert.equal(await texts(id, ACTION), 0, 'no request at completion');
    const { recordOnSitePayment } = require('../netlify/lib/admin-quick-ops-actions');
    const paid = await recordOnSitePayment(await read(id), {
      method: 'cash', amount: '295.00', confirmServicePerformed: true,
      expectedBookingVersion: (await read(id)).bookingVersion, env: process.env, prisma,
    });
    assert.equal(paid.ok, true, paid.error);
    assert.equal(paid.autoClose && paid.autoClose.reason, 'incident_review_pending');
    const s = await read(id);
    assert.equal(s.jobStatus, 'completed_pending_admin_review');
    assert.equal(s.adminReviewRequired, true);
    assert.deepEqual((await settlements(id)).map((x) => x.amountCents), [29500]);
    assert.equal(await texts(id, DONE), 0);
    assert.equal(await texts(id, ACTION), 0);
  });

  it('manual admin payment requests are refused while held, with nothing written', async () => {
    const id = await seed();
    await complete(id, { ...ISSUE, requestId: 'r1', paymentChannel: 'customer_unavailable' });
    const before = await read(id);
    for (const body of [
      { action: 'set_payment_link', payLink: 'https://example.invalid/pay' },
      { action: 'generate_customer_link', linkType: 'completion' },
    ]) {
      const r = await admin(id, body);
      assert.equal(r.statusCode, 409, `${body.action}: ${r.error}`);
      assert.equal(r.error, 'incident_review_pending');
    }
    assert.deepEqual(await read(id), before);
  });

  it('approval with a balance releases exactly one request; parallel and repeated approvals do not duplicate', async () => {
    const id = await seed();
    await complete(id, { ...ISSUE, requestId: 'r1', paymentChannel: 'customer_unavailable' });
    const heldState = await read(id);
    assert.equal(Object.keys(heldState.transactionalNotifications || {}).filter((k) => k.includes('customer_action_required')).length, 0);
    assert.equal(await texts(id, ACTION), 0, 'no SMS while held');
    const version = heldState.bookingVersion;
    const runs = await Promise.all(Array.from({ length: 3 }, () => admin(id, { action: 'approve_completion', expectedBookingVersion: version })));
    assert.equal(runs.filter((r) => r.statusCode === 200).length, 1, JSON.stringify(runs.map((r) => r.error)));
    assert.equal((await admin(id, { action: 'approve_completion' })).statusCode, 409);
    const s = await read(id);
    assert.equal(s.jobStatus, 'completed_pending_payment');
    assert.equal(s.adminReviewRequired, false);
    // One balance request per channel, keyed by the balance due (29500), even
    // with three parallel approvals and a repeat.
    const requests = Object.keys(s.transactionalNotifications || {}).filter((k) => k.includes(':booking.customer_action_required:'));
    assert.deepEqual(requests.map((k) => k.split(':').slice(2).join(':')).sort(), ['payment_due:29500:email', 'payment_due:29500:sms']);
    // The SMS outbox holds exactly one balance request (never sent: no provider, network blocked).
    assert.equal(await texts(id, ACTION), 1);
    const row = await prisma.smsOutbox.findFirst({ where: { bookingId: id, templateKey: ACTION } });
    assert.equal(row.providerMessageSid, null);
    assert.equal((await settlements(id)).length, 0, 'approval never settles money');
  });

  it('approval after cash already received requests nothing and does not settle again', async () => {
    const id = await seed();
    await complete(id, { ...ISSUE, requestId: 'r1', paymentChannel: 'cash', cashCollectedAmount: 295 });
    const r = await admin(id, { action: 'approve_completion' });
    assert.equal(r.statusCode, 200, r.error);
    assert.equal((await read(id)).jobStatus, 'completed_paid');
    assert.equal(await texts(id, ACTION), 0);
    assert.equal((await settlements(id)).length, 1);
    assert.ok(await texts(id, DONE) <= 1);
  });

  // Customer payment paths run in the Stripe sandbox configuration used by the
  // existing payment-resume suite; production stays closed by default.
  const withCustomerPayments = async (fn) => {
    const payments = require('../netlify/lib/stripe-customer-payments');
    const prev = { flag: process.env.STRIPE_PRODUCTION_CUSTOMER_PAYMENTS_ENABLED, secret: process.env.PAYMENT_RESUME_SECRET };
    process.env.STRIPE_PRODUCTION_CUSTOMER_PAYMENTS_ENABLED = 'true';
    process.env.PAYMENT_RESUME_SECRET = 'test-payment-resume-secret-32chars';
    payments.setBakedCustomerPaymentsSnapshot(payments.SANDBOX_BAKE);
    try { return await fn(); } finally {
      payments.clearBakedCustomerPaymentsSnapshot();
      for (const [k, v] of [['STRIPE_PRODUCTION_CUSTOMER_PAYMENTS_ENABLED', prev.flag], ['PAYMENT_RESUME_SECRET', prev.secret]]) {
        if (v === undefined) delete process.env[k]; else process.env[k] = v;
      }
    }
  };

  it('a payment link issued before the incident stops working while held, with no Stripe call', async () => {
    // The resume page reads the Blob financial projection, as in payment-resume.test.js.
    process.env.CD1_POSTGRES_PAYMENT = 'false';
    try { await withCustomerPayments(async () => {
      // Confirmed, unpaid: the state in which a balance link is sent and usable.
      const id = await seed({ jobStatus: 'confirmed', serviceStatus: 'scheduled' });
      const { createPaymentResumeToken } = require('../netlify/lib/payment-resume-token');
      const minted = await createPaymentResumeToken({ bookingId: id, quoteVersion: 1 });
      assert.ok(minted.ok && minted.token, 'synthetic resume token minted before the incident');
      const pay = require('../netlify/functions/payment-resume');
      const control = await pay.handler({ httpMethod: 'GET', path: `/pay/${minted.token}`, headers: { host: 'cardetail1.com' } });
      assert.equal(control.statusCode, 200, 'the link works before the incident');
      await complete(id, { ...ISSUE, requestId: 'r1', paymentChannel: 'customer_unavailable' });
      const get = await pay.handler({ httpMethod: 'GET', path: `/pay/${minted.token}`, headers: { host: 'cardetail1.com' } });
      assert.equal(get.statusCode, 409, String(get.body).replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").slice(0, 300));
      assert.doesNotMatch(get.body, /payment-element|js\.stripe\.com/);
      assert.match(get.body, /Balance under review/);
      const post = await pay.handler({
        httpMethod: 'POST', path: `/pay/${minted.token}`, headers: { 'content-type': 'application/json', host: 'cardetail1.com' },
        body: JSON.stringify({ action: 'intent', token: minted.token }),
      });
      const body = JSON.parse(post.body || '{}');
      assert.equal(body.ok, false);
      assert.equal(body.error, 'incident_review_pending');
      assert.equal(body.clientSecret, undefined);
    }); } finally { process.env.CD1_POSTGRES_PAYMENT = '1'; }
  });

  it('customer balance intent is refused while held and no longer by the hold after approval', async () => {
    await withCustomerPayments(async () => {
    const id = await seed();
    await complete(id, { ...ISSUE, requestId: 'r1', paymentChannel: 'customer_unavailable' });
    const intent = require('../netlify/functions/customer-balance-payment-intent');
    const call = async () => {
      const res = await intent.handler({
        httpMethod: 'POST', headers: { 'content-type': 'application/json', host: 'cardetail1.com', 'x-nf-client-connection-ip': '203.0.113.7' },
        body: JSON.stringify({ bookingId: id, phone: '2015550144', expectedBookingVersion: (await read(id)).bookingVersion }),
      });
      return { statusCode: res.statusCode, ...JSON.parse(res.body || '{}') };
    };
    const held = await call();
    assert.equal(held.statusCode, 409, JSON.stringify(held));
    assert.equal(held.error, 'incident_review_pending');
    await admin(id, { action: 'approve_completion' });
    const released = await call();
    assert.notEqual(released.error, 'incident_review_pending');
    });
  });
});
