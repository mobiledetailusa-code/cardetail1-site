'use strict';

/**
 * Jobs Board "Cash/Card received and finish": same close rule as Quick Ops.
 * Real admin handler and PostgreSQL ledger; in-memory Blobs; no provider calls.
 * Needs a disposable DATABASE_URL: skipped without one locally, fails without one in CI.
 */

const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { createCasMemoryStore } = require('./helpers/cas-memory-store');
const { getPrisma, prismaConfigured } = require('../netlify/lib/prisma');

const skip = !prismaConfigured() && process.env.CI !== 'true'
  ? 'DATABASE_URL not set (disposable PostgreSQL required; runs in CI)'
  : false;
const PREFIX = `CD1-PAYFIN-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`.toUpperCase();
const ENV = {
  CONTEXT: 'production', BRANCH: 'master', URL: 'https://cardetail1.com', PUBLIC_SITE_URL: 'https://cardetail1.com',
  CD1_POSTGRES_PAYMENT: '1', CUSTOMER_TRANSACTIONAL_SMS_ENABLED: 'true', CUSTOMER_SESSION_SECRET: 'synthetic-customer-session-secret-32ch', TWILIO_OUTBOX_ENABLED: 'true', TWILIO_ENABLED: 'true', TWILIO_PRODUCTION_SENDS_ENABLED: 'false',
};
const DAY = 86400000;
const isoDay = (offset) => new Date(Date.now() + offset * DAY).toISOString().slice(0, 10);

describe('Jobs Board pay and finish', { skip }, () => {
  const saved = {};
  const stores = new Map();
  let prisma;
  let handleAdminAction;
  let bookings;
  let originalFetch;
  let originalStore;
  let providerCalls;
  let seq = 0;

  const seed = async (over = {}) => {
    seq += 1;
    const id = `${PREFIX}-${seq}`;
    const date = over.date || isoDay(-1);
    await bookings.setJSON(id, {
      id, kind: 'booking', schemaVersion: 1, bookingVersion: 3, quoteVersion: 1,
      firstName: 'Test', lastName: 'Customer', phone: '2015550144', email: 'customer@example.com',
      status: 'Confirmed', appointmentStatus: 'confirmed', jobStatus: 'assigned', assignedTechId: 'TECH-A1',
      confirmedDate: date, preferredDate: date, confirmedTimeWindow: '9:00 AM - 10:00 AM', zipCode: '07102',
      paymentStatus: 'due', paymentWorkflowStatus: 'awaiting_customer_payment',
      approvedFinalAmount: 740, totalPrice: 740, amountPaid: 0, paymentMethodPreference: 'card_onsite',
      ledger: { currency: 'usd', approvedCents: 74000, settledCents: 0, creditedCents: 0, entries: [] },
      transactionalSmsConsent: { granted: true, recordedAt: new Date().toISOString(), textVersion: 'cd1-txn-sms-v3-2026-08-28', source: 'public_booking_checkbox', method: 'booking_checkbox', programName: 'Cardetail1', phoneE164: '+12015550144' },
      transactionalSmsConsentAccepted: true,
      paymentAttempts: [], changeRequests: [], eventLog: [], ...over.booking,
    });
    return id;
  };
  const read = (id) => bookings.get(id, { type: 'json' });
  const pay = async (id, over = {}) => {
    const { action = 'mark_cash_received', ...body } = over;
    const res = await handleAdminAction({
      action, bookingId: id, amount: '740.00', reason: 'Received in person, service finished',
      confirmServicePerformed: true, expectedBookingVersion: 3, ...body,
    });
    return { statusCode: res.statusCode, ...JSON.parse(res.body) };
  };
  const settlements = (id) => prisma.ledgerEntry.findMany({ where: { bookingId: id, kind: 'settlement' } });
  const completionTexts = (id) => prisma.smsOutbox.count({ where: { bookingId: id, templateKey: 'booking.service_completed' } });

  before(() => {
    for (const [key, value] of Object.entries(ENV)) { saved[key] = process.env[key]; process.env[key] = value; }
    const security = require('../netlify/lib/tech-security');
    originalStore = security.blobsStore;
    security.blobsStore = async (name) => {
      if (!stores.has(name)) stores.set(name, createCasMemoryStore());
      return stores.get(name);
    };
    originalFetch = global.fetch;
    global.fetch = async (url) => { providerCalls.push(String(url)); throw new Error('network_blocked_in_test'); };
    prisma = getPrisma();
    ({ handleAdminAction } = require('../netlify/functions/admin-ops-jobs'));
    bookings = createCasMemoryStore();
    stores.set('cd1-bookings', bookings);
  });
  after(async () => {
    global.fetch = originalFetch;
    require('../netlify/lib/tech-security').blobsStore = originalStore;
    require('../netlify/lib/booking-repository').setBookingStoreOverride(null);
    await prisma.smsOutbox.deleteMany({ where: { bookingId: { startsWith: PREFIX } } });
    for (const [key, value] of Object.entries(saved)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
  });
  beforeEach(() => { providerCalls = []; });

  it('cash received and finish records one payment and completes the job', async () => {
    const id = await seed();
    const result = await pay(id);
    assert.equal(result.statusCode, 200, result.error);
    assert.deepEqual(result.autoClose, { closed: true, reason: null });
    assert.equal(result.jobStatus, 'completed_paid');
    const stored = await read(id);
    assert.equal(stored.jobStatus, 'completed_paid');
    assert.equal(stored.paymentStatus, 'paid_cash');
    assert.equal(stored.adminReviewRequired, false);
    assert.ok(stored.completedAt);
    assert.equal(stored.assignedTechId, 'TECH-A1');
    assert.equal(stored.approvedFinalAmount, 740);
    assert.equal(result.bookingVersion, stored.bookingVersion);
    assert.deepEqual((await settlements(id)).map((r) => r.amountCents), [74000]);
    assert.equal(await completionTexts(id), 1);
    assert.ok(!providerCalls.some((url) => /stripe/.test(url)));
  });

  it('card received and finish works the same way', async () => {
    const id = await seed();
    const result = await pay(id, { action: 'mark_card_on_site', reference: 'terminal-A42' });
    assert.equal(result.jobStatus, 'completed_paid', JSON.stringify(result));
    assert.equal((await read(id)).paymentStatus, 'paid_card_on_site');
    assert.equal((await settlements(id)).length, 1);
  });

  it('recording a payment alone leaves the job open', async () => {
    const id = await seed();
    const result = await pay(id, { confirmServicePerformed: undefined });
    assert.deepEqual(result.autoClose, { closed: false, reason: 'not_executed' });
    assert.equal((await read(id)).jobStatus, 'assigned');
    assert.equal(await completionTexts(id), 0);
  });

  it('a job waiting for admin review (no incident) finishes when the full payment is recorded', async () => {
    const id = await seed({ booking: { jobStatus: 'completed_pending_admin_review', techCompletedAt: new Date().toISOString() } });
    const result = await pay(id, { confirmServicePerformed: undefined });
    assert.equal(result.jobStatus, 'completed_paid', JSON.stringify(result.autoClose));
  });

  it('a reported incident keeps the job in review: payment recorded once, no completion text', async () => {
    const id = await seed({ booking: {
      jobStatus: 'completed_pending_admin_review', adminReviewRequired: true, serviceStatus: 'disputed',
      techCompletedAt: new Date().toISOString(), completionSubmitted: true,
      completionChecklist: { service_completed: false, work_documented: false, issue_reported: true },
    } });
    const result = await pay(id);
    assert.equal(result.statusCode, 200, result.error);
    assert.deepEqual(result.autoClose, { closed: false, reason: 'incident_review_pending' });
    const stored = await read(id);
    assert.equal(stored.jobStatus, 'completed_pending_admin_review');
    assert.equal(stored.adminReviewRequired, true);
    assert.equal(stored.paymentStatus, 'paid_cash');
    assert.deepEqual((await settlements(id)).map((r) => r.amountCents), [74000]);
    assert.equal(await completionTexts(id), 0);
  });

  it('keeps the job open for a future date or a pending extra, and says why', async () => {
    const future = await pay(await seed({ date: isoDay(3) }));
    assert.deepEqual(future.autoClose, { closed: false, reason: 'future_service' });
    const pending = await pay(await seed({ booking: { priceAdjustments: [{ adjustmentId: 'adj_1', status: 'pending_customer', amountCents: 1000 }] } }));
    assert.equal(pending.autoClose.closed, false);
    assert.equal(pending.autoClose.reason, 'pending_approval');
  });

  it('refuses a partial amount without recording or finishing', async () => {
    const id = await seed();
    const result = await pay(id, { amount: '100.00' });
    assert.notEqual(result.statusCode, 200);
    assert.equal((await settlements(id)).length, 0);
    assert.equal((await read(id)).jobStatus, 'assigned');
  });

  it('simultaneous and repeated requests record one payment and one completion text', async () => {
    const id = await seed();
    const results = await Promise.all(Array.from({ length: 4 }, () => pay(id)));
    assert.ok(results.some((r) => r.statusCode === 200), JSON.stringify(results.map((r) => r.error)));
    assert.notEqual((await pay(id)).statusCode, 200);
    const stored = await read(id);
    assert.equal(stored.jobStatus, 'completed_paid');
    assert.equal(stored.ledger.settledCents, 74000);
    assert.deepEqual((await settlements(id)).map((r) => r.amountCents), [74000]);
    assert.equal(await completionTexts(id), 1);
    assert.equal(stored.eventLog.filter((e) => e.action === 'completion_approved').length, 1);
  });
});
