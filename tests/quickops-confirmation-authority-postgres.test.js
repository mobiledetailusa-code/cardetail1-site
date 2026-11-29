'use strict';

/**
 * PostgreSQL-backed duplicate-notification checks for Confirm & Assign.
 * Uses the real Prisma client and the real SmsOutbox table with its unique
 * idempotency keys. Nothing leaves the process: TWILIO_PRODUCTION_SENDS_ENABLED
 * is unset, so request-time kicks are refused and rows stay queued; email goes
 * to an in-test fetch double.
 *
 * Runs in CI (integration / full-test, PostgreSQL 16). Locally it needs
 * DATABASE_URL pointing at a disposable database; without one it is skipped
 * outside CI and fails inside CI.
 */

const { describe, it, before, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { getPrisma, prismaConfigured } = require('../netlify/lib/prisma');
const { createCasMemoryStore } = require('./helpers/cas-memory-store');
const { setBookingStoreOverride, getBookingRecord } = require('../netlify/lib/booking-repository');
const { setSlotIndexStoreOverride } = require('../netlify/lib/slot-index');
const { canonicalBookingSmsConsent } = require('../netlify/lib/sms-program');
const {
  confirmAndAssignQuickOpsTech,
  assignQuickOpsTech,
  setQuickOpsTechRoster,
  resetQuickOpsTechRoster,
} = require('../netlify/lib/quick-ops-assign');
const {
  setTechQuickOpsStoreFactories,
  resetTechQuickOpsStoreFactories,
} = require('../netlify/lib/tech-quick-ops-token');
const {
  setQuickOpsStoreFactories,
  resetQuickOpsStoreFactories,
} = require('../netlify/lib/admin-quick-ops-token');
const {
  setNotificationClaimStoreFactory,
  resetNotificationClaimStoreFactory,
} = require('../netlify/lib/booking-transactional-notifications');
const {
  setAppointmentAccessStoreFactories,
  resetAppointmentAccessStoreFactories,
} = require('../netlify/lib/appointment-access-token');

const RUN = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`.toUpperCase();
const PHONE_TAIL = String(1000 + Math.floor(Math.random() * 8999));

const ENV = Object.freeze({
  TWILIO_OUTBOX_ENABLED: 'true',
  TWILIO_ENABLED: 'true',
  CONTEXT: 'production',
  BRANCH: 'master',
  URL: 'https://cardetail1.com',
  CUSTOMER_TRANSACTIONAL_SMS_ENABLED: 'true',
  // No TWILIO_PRODUCTION_SENDS_ENABLED: nothing reaches a provider.
});

const configured = prismaConfigured();
const skip = !configured && process.env.CI !== 'true'
  ? 'DATABASE_URL not set (disposable PostgreSQL required; runs in CI)'
  : false;

let prisma;
let seq = 0;
let emails = [];
let originalFetch;
const savedEnv = {};

function bookingId(label) {
  seq += 1;
  return `CD1-PGQOCA-${RUN}-${label}-${seq}`;
}

function pendingBooking(id) {
  const phone = `+1201555${PHONE_TAIL}`;
  return {
    id,
    bookingId: id,
    firstName: 'Test',
    lastName: 'Customer',
    email: `qoca-${RUN.toLowerCase()}-${seq}@example.test`,
    phone,
    package: 'Interior Detail',
    preferredDate: '2026-12-09',
    preferredTime: '10:00 AM',
    preferredArrivalWindow: '10:00-13:00',
    address: '1 Test Way, Fort Lee, NJ',
    status: 'Pending Review',
    appointmentStatus: 'pending_review',
    jobStatus: 'pending_review',
    bookingVersion: 1,
    quoteVersion: 1,
    approvedFinalAmount: 150,
    totalPrice: 150,
    paymentStatus: 'unpaid',
    finalizedAt: '2026-11-20T12:00:00.000Z',
    vehicles: [{ year: 2024, make: 'Toyota', model: 'Camry', category: 'cars' }],
    ledger: { currency: 'usd', approvedCents: 15000, settledCents: 0, creditedCents: 0, entries: [] },
    transactionalSmsConsentAccepted: true,
    transactionalSmsConsent: canonicalBookingSmsConsent(true, '2026-11-20T12:00:00.000Z', phone),
    eventLog: [],
    schemaVersion: 1,
  };
}

async function rowsFor(id) {
  return prisma.smsOutbox.findMany({ where: { bookingId: id } });
}

describe('Confirm & Assign against PostgreSQL', { skip }, () => {
  before(async () => {
    prisma = getPrisma();
    for (const key of ['CONTEXT', 'RESEND_API_KEY', 'RESEND_FROM', 'PUBLIC_SITE_URL', 'CUSTOMER_TRANSACTIONAL_SMS_ENABLED', 'ADMIN_QUICK_OPS_SECRET']) {
      savedEnv[key] = process.env[key];
    }
    process.env.CONTEXT = 'production';
    process.env.RESEND_API_KEY = 're_test';
    process.env.RESEND_FROM = 'test@example.com';
    process.env.PUBLIC_SITE_URL = 'https://cardetail1.com';
    process.env.CUSTOMER_TRANSACTIONAL_SMS_ENABLED = 'true';
    process.env.ADMIN_QUICK_OPS_SECRET = 'test-admin-quick-ops-secret-32chars';
    originalFetch = global.fetch;
  });

  after(async () => {
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    if (prisma) {
      await prisma.smsOutbox.deleteMany({ where: { bookingId: { startsWith: `CD1-PGQOCA-${RUN}` } } });
    }
  });

  beforeEach(() => {
    emails = [];
    global.fetch = async (url, init) => {
      if (String(url).includes('api.resend.com')) {
        emails.push(JSON.parse(init.body));
        return { ok: true, status: 200, json: async () => ({ id: `email_${emails.length}` }), text: async () => '' };
      }
      throw new Error(`unexpected network call: ${url}`);
    };
    const tokens = createCasMemoryStore();
    setTechQuickOpsStoreFactories({ tokenStore: () => tokens, sessionStore: () => createCasMemoryStore() });
    const adminTokens = createCasMemoryStore();
    setQuickOpsStoreFactories({ tokenStore: () => adminTokens, sessionStore: () => createCasMemoryStore() });
    const access = createCasMemoryStore();
    const focus = createCasMemoryStore();
    setAppointmentAccessStoreFactories({ tokenStore: () => access, focusStore: () => focus });
    const claims = createCasMemoryStore();
    setNotificationClaimStoreFactory(() => claims);
    setQuickOpsTechRoster(async () => [
      { techId: 'sam', fullName: 'Sam Lee', active: true, phone: `201556${PHONE_TAIL}` },
    ]);
    setSlotIndexStoreOverride(createCasMemoryStore());
  });

  afterEach(() => {
    global.fetch = originalFetch;
    resetTechQuickOpsStoreFactories();
    resetQuickOpsStoreFactories();
    resetAppointmentAccessStoreFactories();
    resetNotificationClaimStoreFactory();
    resetQuickOpsTechRoster();
    setBookingStoreOverride(null);
    setSlotIndexStoreOverride(null);
  });

  it('queues one customer confirmation and one technician job text across clicks and races', async () => {
    const id = bookingId('RACE');
    setBookingStoreOverride(createCasMemoryStore({ [id]: pendingBooking(id) }));
    const opts = { techId: 'sam', prisma, env: ENV };
    const start = (await getBookingRecord(id)).booking;

    const raced = await Promise.all([
      confirmAndAssignQuickOpsTech(start, opts),
      confirmAndAssignQuickOpsTech(start, opts),
    ]);
    assert.ok(raced.every((row) => row.ok && row.confirmed), JSON.stringify(raced.map((r) => r.error)));
    assert.equal(raced.filter((row) => row.confirmation.transitioned).length, 1);

    // A third click after the race, then a plain assignment retry.
    const latest = (await getBookingRecord(id)).booking;
    await confirmAndAssignQuickOpsTech(latest, opts);
    await assignQuickOpsTech((await getBookingRecord(id)).booking, opts);

    const rows = await rowsFor(id);
    const tech = rows.filter((row) => row.audience === 'technician');
    const customer = rows.filter((row) => row.audience !== 'technician' && row.audience !== 'admin');
    assert.equal(tech.length, 1, `technician rows: ${tech.length}`);
    assert.equal(customer.length, 1, `customer rows: ${customer.map((r) => r.templateKey).join(',')}`);
    assert.equal(new Set(rows.map((row) => row.idempotencyKey)).size, rows.length);
    assert.equal(emails.filter((row) => /confirm/i.test(String(row.subject || ''))).length, 1);

    const final = (await getBookingRecord(id)).booking;
    assert.equal(final.appointmentStatus, 'confirmed');
    assert.equal(final.assignedTechId, 'sam');
    assert.equal(final.eventLog.filter((e) => e.action === 'booking_confirmed').length, 1);
  });

  it('writes no outbox row when a pending booking is assigned without confirmation', async () => {
    const id = bookingId('PENDING');
    setBookingStoreOverride(createCasMemoryStore({ [id]: pendingBooking(id) }));
    const result = await assignQuickOpsTech((await getBookingRecord(id)).booking, { techId: 'sam', prisma, env: ENV });
    assert.equal(result.error, 'booking_not_confirmed');
    assert.equal((await rowsFor(id)).length, 0);
    assert.equal(emails.length, 0);
  });
});
