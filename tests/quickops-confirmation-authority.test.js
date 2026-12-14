'use strict';

/**
 * One confirmation authority for QuickOps and the Jobs Board.
 *
 * Technician assignment used to flip a pending booking to confirmed inside the
 * assignment patch: no confirmedAt, no portal release, no confirmation event
 * and no customer notice. These tests pin the repaired contract:
 *   - assignment never confirms and refuses a pending booking;
 *   - Confirm & Assign runs booking-confirm.confirmAppointment, then assigns;
 *   - a failed assignment after a confirmation keeps the confirmation and
 *     says the assignment is pending; a retry is a plain assignment;
 *   - the customer notice goes out once, whatever the clicks or races.
 */

const { describe, it, before, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

process.env.CUSTOMER_SESSION_SECRET = process.env.CUSTOMER_SESSION_SECRET || 'test-customer-session-secret-32chars-min';
process.env.PUBLIC_SITE_URL = 'https://cardetail1.com';

const { createCasMemoryStore } = require('./helpers/cas-memory-store');
const { setBookingStoreOverride, getBookingRecord } = require('../netlify/lib/booking-repository');
const { setSlotIndexStoreOverride } = require('../netlify/lib/slot-index');
const { projectQuickOpsBooking } = require('../netlify/lib/admin-quick-ops-view');
const { quickOpsPage } = require('../netlify/lib/quick-ops-html');
const { confirmAppointment, confirmationNoticeStatus } = require('../netlify/lib/booking-confirm');
const { confirmQuickOps } = require('../netlify/lib/admin-quick-ops-actions');
const {
  assignQuickOpsTech,
  confirmAndAssignQuickOpsTech,
  unassignQuickOpsTech,
  ASSIGNMENT_PENDING_MESSAGE,
  setQuickOpsTechRoster,
  resetQuickOpsTechRoster,
} = require('../netlify/lib/quick-ops-assign');
const {
  loadTechQuickOpsToken,
  setTechQuickOpsStoreFactories,
  resetTechQuickOpsStoreFactories,
} = require('../netlify/lib/tech-quick-ops-token');
const {
  createQuickOpsSession,
  COOKIE_NAME: ADMIN_COOKIE,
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
const { isTechEligibleBooking } = require('../netlify/lib/ops-workflow');
const adminHandler = require('../netlify/functions/admin-quick-ops');

const ROOT = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const ID = 'CD1-QOCA-01';
const QUICK_OPS_SECRET = 'test-admin-quick-ops-secret-32chars';

function pendingBooking(overrides = {}) {
  return {
    id: ID,
    firstName: 'Alex',
    lastName: 'Rivera',
    email: 'alex.rivera@example.test',
    phone: '+12015550177',
    package: 'Interior Detail',
    preferredDate: '2026-12-09',
    preferredTime: '10:00 AM',
    preferredArrivalWindow: '10:00-13:00',
    address: '12 Harbor View, Fort Lee, NJ',
    status: 'Pending Review',
    appointmentStatus: 'pending_review',
    jobStatus: 'pending_review',
    bookingVersion: 1,
    quoteVersion: 1,
    approvedFinalAmount: 190,
    totalPrice: 190,
    techPayoutAmount: 120,
    paymentStatus: 'unpaid',
    amountPaid: 0,
    balanceDue: 190,
    finalizedAt: '2026-11-20T12:00:00.000Z',
    vehicles: [{ year: 2025, make: 'Honda', model: 'Civic', category: 'cars' }],
    ledger: { currency: 'usd', approvedCents: 19000, settledCents: 0, creditedCents: 0, entries: [] },
    changeRequests: [],
    eventLog: [],
    schemaVersion: 1,
    ...overrides,
  };
}

function confirmedBooking(overrides = {}) {
  return pendingBooking({
    status: 'Confirmed',
    appointmentStatus: 'confirmed',
    jobStatus: 'confirmed',
    confirmedAt: '2026-11-21T12:00:00.000Z',
    confirmationEventId: `confirmed:${ID}:2026-11-21T12:00:00.000Z`,
    ...overrides,
  });
}

function roster() {
  return [
    { techId: 'sam', fullName: 'Sam Lee', active: true, phone: '2015550199' },
    { techId: 'kim', fullName: 'Kim Park', active: true, phone: '2015550198' },
    { techId: 'idle', fullName: 'Idle Tech', active: false, phone: '2015550100' },
  ];
}

let tokenStore;
let emails;
let originalFetch;

function installEmailCounter({ fail = false } = {}) {
  emails = [];
  global.fetch = async (url, init) => {
    if (String(url).includes('api.resend.com')) {
      emails.push(JSON.parse(init.body));
      if (fail) return { ok: false, status: 503, text: async () => 'down', json: async () => ({}) };
      return { ok: true, status: 200, json: async () => ({ id: `email_${emails.length}` }), text: async () => '' };
    }
    throw new Error(`unexpected network call: ${url}`);
  };
}

function confirmationEmails() {
  return emails.filter((row) => /confirm/i.test(String(row.subject || '')));
}

function liveTokens() {
  return [...tokenStore._data.values()]
    .map((entry) => JSON.parse(entry.value))
    .filter((row) => row && row.tokenHash && !row.revokedAt);
}

async function stored() {
  const rec = await getBookingRecord(ID);
  return rec.booking;
}

function seed(booking) {
  setBookingStoreOverride(createCasMemoryStore({ [ID]: booking }));
}

before(() => {
  process.env.CONTEXT = 'production';
  process.env.ADMIN_QUICK_OPS_SECRET = QUICK_OPS_SECRET;
  process.env.RESEND_API_KEY = 're_test';
  process.env.RESEND_FROM = 'test@example.com';
  process.env.CUSTOMER_TRANSACTIONAL_SMS_ENABLED = '';
  process.env.CD1_POSTGRES_PAYMENT = 'false';
  originalFetch = global.fetch;
});

beforeEach(() => {
  tokenStore = createCasMemoryStore();
  setTechQuickOpsStoreFactories({ tokenStore: () => tokenStore, sessionStore: () => createCasMemoryStore() });
  const adminTokens = createCasMemoryStore();
  const adminSessions = createCasMemoryStore();
  setQuickOpsStoreFactories({ tokenStore: () => adminTokens, sessionStore: () => adminSessions });
  const accessTokens = createCasMemoryStore();
  const focus = createCasMemoryStore();
  setAppointmentAccessStoreFactories({ tokenStore: () => accessTokens, focusStore: () => focus });
  const claims = createCasMemoryStore();
  setNotificationClaimStoreFactory(() => claims);
  setQuickOpsTechRoster(async () => roster());
  setSlotIndexStoreOverride(createCasMemoryStore());
  installEmailCounter();
  seed(pendingBooking());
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

describe('assignment never confirms', () => {
  it('rejects assigning a pending booking and leaves it untouched', async () => {
    const before = await stored();
    const result = await assignQuickOpsTech(before, { techId: 'sam', skipSms: true });
    assert.equal(result.ok, false);
    assert.equal(result.error, 'booking_not_confirmed');
    assert.equal(result.statusCode, 409);
    const after = await stored();
    assert.equal(after.appointmentStatus, 'pending_review');
    assert.equal(after.status, 'Pending Review');
    assert.equal(after.jobStatus, 'pending_review');
    assert.equal(after.assignedTechId || null, null);
    assert.equal(after.confirmedAt || null, null);
    assert.equal(after.bookingVersion, before.bookingVersion);
    assert.equal(liveTokens().length, 0, 'no technician link minted');
    assert.equal(emails.length, 0, 'no customer notice');
  });

  it('assigns a confirmed booking without touching its confirmation fields', async () => {
    seed(confirmedBooking());
    const result = await assignQuickOpsTech(await stored(), { techId: 'sam', skipSms: true });
    assert.equal(result.ok, true, result.error);
    const after = await stored();
    assert.equal(after.jobStatus, 'assigned');
    assert.equal(after.appointmentStatus, 'confirmed');
    assert.equal(after.status, 'Confirmed');
    assert.equal(after.confirmedAt, '2026-11-21T12:00:00.000Z');
    assert.equal(after.assignedTechId, 'sam');
    assert.equal(emails.length, 0, 'assignment sends no customer confirmation');
  });

  it('makes a confirmed, assigned booking eligible for the technician portal', async () => {
    seed(confirmedBooking());
    await assignQuickOpsTech(await stored(), { techId: 'sam', skipSms: true });
    assert.equal(isTechEligibleBooking(await stored()), true);
  });

  it('puts an unconfirmed job back to pending on unassign, never to confirmed', async () => {
    // A job awarded before this rule (auction on a pending booking).
    seed(pendingBooking({
      jobStatus: 'assigned',
      status: 'Scheduled',
      assignedTechId: 'sam',
      assignedTech: 'sam',
      assignedTechName: 'Sam Lee',
      assignmentKind: 'registered',
    }));
    const result = await unassignQuickOpsTech(await stored());
    assert.equal(result.ok, true, result.error);
    const after = await stored();
    assert.equal(after.jobStatus, 'pending_review');
    assert.equal(projectQuickOpsBooking(after).status, 'pending_review');
    assert.equal(after.confirmedAt || null, null);
  });

  it('keeps a confirmed job confirmed on unassign', async () => {
    seed(confirmedBooking());
    await assignQuickOpsTech(await stored(), { techId: 'sam', skipSms: true });
    await unassignQuickOpsTech(await stored());
    const after = await stored();
    assert.equal(after.jobStatus, 'confirmed');
    assert.equal(after.assignedTechId, null);
  });
});

describe('explicit confirmation (authoritative lifecycle)', () => {
  it('confirms once with one confirmedAt, one event and one customer notice', async () => {
    const first = await confirmQuickOps(ID);
    assert.equal(first.ok, true);
    assert.equal(first.transitioned, true);
    const confirmed = await stored();
    assert.equal(confirmed.appointmentStatus, 'confirmed');
    assert.ok(confirmed.confirmedAt);
    assert.ok(confirmed.confirmationEventId);
    assert.equal(confirmed.eventLog.filter((e) => e.action === 'booking_confirmed').length, 1);
    assert.equal(confirmationEmails().length, 1);
    assert.equal(first.notification.status, 'sent');

    const second = await confirmQuickOps(ID);
    assert.equal(second.ok, true);
    assert.equal(second.idempotent, true);
    assert.equal(second.transitioned, false);
    assert.equal(second.notification.status, 'not_attempted');
    assert.equal(confirmationEmails().length, 1, 'a repeated click sends nothing');
    assert.equal((await stored()).confirmedAt, confirmed.confirmedAt);
  });

  it('records a notice failure without undoing the confirmation', async () => {
    installEmailCounter({ fail: true });
    const result = await confirmQuickOps(ID);
    assert.equal(result.ok, true);
    assert.equal(result.confirmed, true);
    assert.equal(result.notification.status, 'failed');
    const after = await stored();
    assert.equal(after.appointmentStatus, 'confirmed');
    assert.equal(after.notificationDelivery.customerEmail.status, 'failed');
  });

  it('keeps the confirmation when the notifier throws', async () => {
    const result = await confirmAppointment({
      bookingId: ID,
      by: 'quick_ops',
      deps: { notifyConfirmed: async () => { throw new Error('provider exploded'); } },
    });
    assert.equal(result.ok, true);
    assert.equal(result.notification.status, 'failed');
    assert.equal((await stored()).appointmentStatus, 'confirmed');
  });

  it('lets only one of several concurrent confirmations transition and notify', async () => {
    const results = await Promise.all([confirmQuickOps(ID), confirmQuickOps(ID), confirmQuickOps(ID)]);
    assert.ok(results.every((row) => row.ok));
    assert.equal(results.filter((row) => row.transitioned).length, 1);
    assert.equal(confirmationEmails().length, 1);
    const after = await stored();
    assert.equal(after.eventLog.filter((e) => e.action === 'booking_confirmed').length, 1);
  });

  it('maps stored delivery states to queued, sent, delivered, failed and suppressed', () => {
    const mk = (email, sms) => ({ notificationDelivery: { customerEmail: { status: email }, customerSms: { status: sms } } });
    assert.equal(confirmationNoticeStatus(mk('accepted', 'suppressed'), true).status, 'queued');
    assert.equal(confirmationNoticeStatus(mk('sent', 'suppressed'), true).status, 'sent');
    assert.equal(confirmationNoticeStatus(mk('delivered', 'sent'), true).status, 'delivered');
    assert.equal(confirmationNoticeStatus(mk('sent', 'failed'), true).status, 'failed');
    assert.equal(confirmationNoticeStatus(mk('suppressed', 'suppressed'), true).status, 'suppressed');
    assert.equal(confirmationNoticeStatus(mk('sent', 'sent'), false).status, 'not_attempted');
  });
});

describe('Confirm & Assign', () => {
  it('confirms through the authority, then assigns, with one notice', async () => {
    const result = await confirmAndAssignQuickOpsTech(await stored(), { techId: 'sam', skipSms: true });
    assert.equal(result.ok, true, result.error);
    assert.equal(result.confirmed, true);
    assert.equal(result.assigned, true);
    assert.equal(result.confirmation.transitioned, true);
    assert.match(result.message, /^Appointment confirmed — /);
    const after = await stored();
    assert.equal(after.appointmentStatus, 'confirmed');
    assert.ok(after.confirmedAt);
    assert.equal(after.jobStatus, 'assigned');
    assert.equal(after.assignedTechId, 'sam');
    const actions = after.eventLog.map((e) => e.action);
    assert.ok(actions.indexOf('booking_confirmed') >= 0);
    assert.ok(actions.indexOf('tech_assigned') > actions.indexOf('booking_confirmed'));
    assert.equal(confirmationEmails().length, 1);
    assert.equal(liveTokens().length, 1);
  });

  it('confirms nothing when the technician cannot be resolved', async () => {
    const result = await confirmAndAssignQuickOpsTech(await stored(), { techId: 'idle', skipSms: true });
    assert.equal(result.ok, false);
    assert.equal(result.confirmed, false);
    assert.equal(result.stage, 'assignee');
    assert.equal((await stored()).appointmentStatus, 'pending_review');
    assert.equal(emails.length, 0);
    const badPhone = await confirmAndAssignQuickOpsTech(await stored(), { phone: '12', skipSms: true });
    assert.equal(badPhone.ok, false);
    assert.equal(badPhone.error, 'invalid_phone');
    assert.equal((await stored()).appointmentStatus, 'pending_review');
  });

  it('assigns nothing when the confirmation fails', async () => {
    const before = await stored();
    const result = await confirmAndAssignQuickOpsTech(before, {
      techId: 'sam',
      skipSms: true,
      confirm: async () => ({ ok: false, error: 'version_conflict', statusCode: 409 }),
    });
    assert.equal(result.ok, false);
    assert.equal(result.confirmed, false);
    assert.equal(result.stage, 'confirm');
    assert.match(result.message, /No technician was assigned/);
    const after = await stored();
    assert.equal(after.assignedTechId || null, null);
    assert.equal(after.jobStatus, 'pending_review');
    assert.equal(after.bookingVersion, before.bookingVersion);
    assert.equal(liveTokens().length, 0);
  });

  it('keeps the confirmation and reports a pending assignment when assigning fails', async () => {
    setTechQuickOpsStoreFactories({
      tokenStore: () => { throw new Error('token store down'); },
      sessionStore: () => createCasMemoryStore(),
    });
    const result = await confirmAndAssignQuickOpsTech(await stored(), { techId: 'sam', skipSms: true });
    assert.equal(result.ok, true);
    assert.equal(result.partial, true);
    assert.equal(result.confirmed, true);
    assert.equal(result.assigned, false);
    assert.equal(result.message, 'Appointment confirmed — Technician assignment pending.');
    assert.equal(result.message, ASSIGNMENT_PENDING_MESSAGE);
    const after = await stored();
    assert.equal(after.appointmentStatus, 'confirmed');
    assert.equal(after.assignedTechId || null, null);
    assert.equal(after.jobStatus, 'confirmed');
    assert.equal(confirmationEmails().length, 1);

    // Retry: a plain assignment on the confirmed booking. No second confirmation.
    setTechQuickOpsStoreFactories({ tokenStore: () => tokenStore, sessionStore: () => createCasMemoryStore() });
    const retry = await assignQuickOpsTech(after, { techId: 'sam', skipSms: true });
    assert.equal(retry.ok, true, retry.error);
    const final = await stored();
    assert.equal(final.assignedTechId, 'sam');
    assert.equal(final.confirmedAt, after.confirmedAt);
    assert.equal(final.eventLog.filter((e) => e.action === 'booking_confirmed').length, 1);
    assert.equal(confirmationEmails().length, 1, 'the retry sends no second confirmation');
  });

  it('does not repeat the confirmation or the notice on a second click', async () => {
    await confirmAndAssignQuickOpsTech(await stored(), { techId: 'sam', skipSms: true });
    const again = await confirmAndAssignQuickOpsTech(await stored(), { techId: 'sam', skipSms: true });
    assert.equal(again.ok, true);
    assert.equal(again.confirmation.transitioned, false);
    assert.equal(again.idempotent, true, 'same assignee is idempotent');
    assert.equal(confirmationEmails().length, 1);
    assert.equal(liveTokens().length, 1);
    const after = await stored();
    assert.equal(after.eventLog.filter((e) => e.action === 'booking_confirmed').length, 1);
    assert.equal(after.eventLog.filter((e) => e.action === 'tech_assigned').length, 1);
  });

  it('settles concurrent Confirm & Assign requests on one confirmation and one live link', async () => {
    const results = await Promise.all([
      confirmAndAssignQuickOpsTech(await stored(), { techId: 'sam', skipSms: true }),
      confirmAndAssignQuickOpsTech(await stored(), { techId: 'kim', skipSms: true }),
    ]);
    assert.ok(results.every((row) => row.ok && row.confirmed));
    assert.equal(results.filter((row) => row.confirmation.transitioned).length, 1);
    assert.ok(results.filter((row) => row.assigned).length >= 1);
    assert.equal(confirmationEmails().length, 1);
    const after = await stored();
    assert.equal(after.appointmentStatus, 'confirmed');
    assert.equal(after.eventLog.filter((e) => e.action === 'booking_confirmed').length, 1);
    assert.equal(liveTokens().length, 1);
    assert.equal(liveTokens()[0].tokenHash, after.techQuickOpsTokenHash);
    assert.ok(['sam', 'kim'].includes(after.assignedTechId));
  });

  it('lets only one of two concurrent assignments on a confirmed booking win', async () => {
    seed(confirmedBooking());
    const current = await stored();
    const [left, right] = await Promise.all([
      assignQuickOpsTech(current, { techId: 'sam', skipSms: true }),
      assignQuickOpsTech(current, { techId: 'kim', skipSms: true }),
    ]);
    assert.equal([left, right].filter((row) => row.ok).length, 1);
    assert.equal([left, right].filter((row) => row.error === 'version_conflict').length, 1);
    assert.equal(liveTokens().length, 1);
  });

  it('reassigns a confirmed job without a new confirmation', async () => {
    seed(confirmedBooking());
    const first = await assignQuickOpsTech(await stored(), { techId: 'sam', skipSms: true });
    const oldToken = decodeURIComponent(first.techUrl.split('/').pop());
    const second = await assignQuickOpsTech(await stored(), { techId: 'kim', skipSms: true });
    assert.equal(second.ok, true, second.error);
    assert.equal((await loadTechQuickOpsToken(oldToken)).ok, false, 'old link revoked');
    const after = await stored();
    assert.equal(after.assignedTechId, 'kim');
    assert.equal(after.appointmentStatus, 'confirmed');
    assert.equal(emails.length, 0);
    assert.ok(after.eventLog.some((e) => e.action === 'tech_reassigned'));
  });

  it('refuses cancelled and completed bookings before confirming', async () => {
    for (const locked of [
      pendingBooking({ appointmentStatus: 'cancelled', status: 'Cancelled', jobStatus: 'cancelled' }),
      confirmedBooking({ jobStatus: 'completed_paid', completedAt: '2026-11-25T12:00:00.000Z' }),
    ]) {
      seed(locked);
      const result = await confirmAndAssignQuickOpsTech(await stored(), { techId: 'sam', skipSms: true });
      assert.equal(result.ok, false);
      assert.equal(result.error, 'locked');
      assert.equal(result.confirmed, false);
      const plain = await assignQuickOpsTech(await stored(), { techId: 'sam', skipSms: true });
      assert.equal(plain.error, 'locked');
    }
    assert.equal(emails.length, 0);
    assert.equal(liveTokens().length, 0);
  });

  it('leaves payment, ledger and revenue identity unchanged', async () => {
    const before = await stored();
    await confirmAndAssignQuickOpsTech(before, { techId: 'sam', skipSms: true });
    const after = await stored();
    for (const key of ['paymentStatus', 'amountPaid', 'balanceDue', 'approvedFinalAmount', 'totalPrice', 'techPayoutAmount']) {
      assert.deepEqual(after[key], before[key], key);
    }
    assert.deepEqual(after.ledger.entries, before.ledger.entries);
    assert.equal(after.ledger.settledCents, before.ledger.settledCents);
    assert.equal(after.confirmationAnalytics.required, true);
    assert.equal(after.confirmationAnalytics.eventId, after.confirmationEventId);
    // A second Confirm & Assign keeps the same revenue identity.
    await confirmAndAssignQuickOpsTech(after, { techId: 'sam', skipSms: true });
    assert.equal((await stored()).confirmationEventId, after.confirmationEventId);
  });

  it('never asks for a review and never reads the auto-confirm flag', async () => {
    await confirmAndAssignQuickOpsTech(await stored(), { techId: 'sam', skipSms: true });
    const after = await stored();
    assert.equal(after.reviewRequest || null, null);
    assert.equal(emails.filter((row) => /review/i.test(String(row.subject || ''))).length, 0);
    for (const rel of ['netlify/lib/booking-confirm.js', 'netlify/lib/quick-ops-assign.js']) {
      const src = read(rel);
      assert.doesNotMatch(src, /require\([^)]*review-request/);
      assert.doesNotMatch(src.replace(/\/\/.*$|\/\*[\s\S]*?\*\//gm, ''), /autoConfirmAppointments/);
    }
  });
});

describe('QuickOps screen and actions', () => {
  async function post(session, body) {
    const res = await adminHandler.handler({
      httpMethod: 'POST',
      path: '/ops/q',
      headers: {
        cookie: `${ADMIN_COOKIE}=${encodeURIComponent(session.sessionId)}`,
        host: 'cardetail1.com',
        'content-type': 'application/json',
        'x-qo-csrf': session.csrfToken,
      },
      body: JSON.stringify(body),
    });
    return { status: res.statusCode, body: JSON.parse(res.body) };
  }

  it('offers Confirm appointment and Confirm & assign on a pending booking', async () => {
    const view = projectQuickOpsBooking(await stored());
    assert.equal(view.actions.confirm, true);
    assert.equal(view.actions.confirmAssign, true);
    assert.equal(view.actions.assign, false);
    const html = quickOpsPage(view, 'csrf').body;
    assert.match(html, /data-action="confirm">Confirm appointment</);
    assert.match(html, /data-action="confirm_assign_tech"[^>]*>Confirm &amp; assign</);
    assert.doesNotMatch(html, /data-action="assign_tech"/);
    assert.match(html, /not confirmed yet/);
  });

  it('offers Assign technician, then Reassign technician, on a confirmed booking', async () => {
    seed(confirmedBooking());
    const view = projectQuickOpsBooking(await stored());
    assert.equal(view.actions.confirm, false);
    assert.equal(view.actions.confirmAssign, false);
    assert.equal(view.actions.assign, true);
    assert.match(quickOpsPage(view, 'csrf').body, /data-action="assign_tech"[^>]*>Assign technician</);
    await assignQuickOpsTech(await stored(), { techId: 'sam', skipSms: true });
    const assignedHtml = quickOpsPage(projectQuickOpsBooking(await stored()), 'csrf').body;
    assert.match(assignedHtml, /data-action="assign_tech"[^>]*>Reassign technician</);
    assert.doesNotMatch(assignedHtml, /data-action="confirm_assign_tech"/);
  });

  it('refuses assign_tech on a pending booking and runs confirm_assign_tech', async () => {
    const session = await createQuickOpsSession({ bookingId: ID });
    const refused = await post(session, { action: 'assign_tech', techId: 'sam' });
    assert.equal(refused.status, 409);
    assert.equal(refused.body.error, 'booking_not_confirmed');
    assert.equal((await stored()).appointmentStatus, 'pending_review');

    const done = await post(session, { action: 'confirm_assign_tech', techId: 'sam' });
    assert.equal(done.status, 200, JSON.stringify(done.body));
    assert.equal(done.body.confirmed, true);
    assert.equal(done.body.assigned, true);
    assert.equal(done.body.reload, true);
    const after = await stored();
    assert.equal(after.appointmentStatus, 'confirmed');
    assert.equal(after.assignedTechId, 'sam');
    assert.equal(confirmationEmails().length, 1);

    const again = await post(session, { action: 'confirm_assign_tech', techId: 'sam' });
    assert.equal(again.status, 409);
    assert.equal(again.body.error, 'already_confirmed');
    assert.equal(confirmationEmails().length, 1);
  });

  it('keeps the page to one request at a time', () => {
    const html = quickOpsPage(projectQuickOpsBooking(confirmedBooking()), 'csrf').body;
    assert.match(html, /var busy = false;/);
    assert.match(html, /if \(busy\) return;/);
    assert.match(html, /data\.partial/);
  });
});

describe('Jobs Board', () => {
  function loadTechAssignment() {
    const security = require('../netlify/lib/tech-security');
    const original = security.verifyAdminKey;
    security.verifyAdminKey = async () => ({ ok: true, actor: 'admin' });
    delete require.cache[require.resolve('../netlify/functions/tech-assignment')];
    const handler = require('../netlify/functions/tech-assignment').handler;
    security.verifyAdminKey = original;
    return handler;
  }

  async function call(handler, body) {
    const res = await handler({ httpMethod: 'POST', headers: { 'x-admin-key': 't' }, body: JSON.stringify(body) });
    return { status: res.statusCode, body: JSON.parse(res.body) };
  }

  it('refuses a plain assign on a pending booking and confirms with confirm_assign', async () => {
    const handler = loadTechAssignment();
    const refused = await call(handler, { action: 'assign', bookingId: ID, techId: 'sam' });
    assert.equal(refused.status, 409);
    assert.equal(refused.body.error, 'booking_not_confirmed');
    assert.equal((await stored()).appointmentStatus, 'pending_review');

    const done = await call(handler, { action: 'confirm_assign', bookingId: ID, techId: 'sam' });
    assert.equal(done.status, 200, JSON.stringify(done.body));
    assert.equal(done.body.confirmed, true);
    assert.equal(done.body.assigned, true);
    assert.equal((await stored()).assignedTechId, 'sam');
    assert.equal(confirmationEmails().length, 1);
  });

  it('routes pending rows through Confirm & assign in the board UI', () => {
    const html = read('admin-ops.html');
    assert.match(html, /function jobNeedsConfirmation\(j\)/);
    assert.match(html, /action:'confirm_assign'/);
    assert.match(html, /if \(techId && jobNeedsConfirmation\(jobForAssign\(bookingId\)\)\)/);
    assert.match(html, /Confirm &amp; assign phone/);
    // Shares the confirm in-flight guard with Confirm booking.
    assert.match(html, /async function confirmAndAssignOnce\(bookingId, assignee\) \{\s*if \(!bookingId \|\| confirmInFlight\) return;/);
  });
});

describe('single confirmation authority (source guards)', () => {
  const strip = (src) => src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');

  it('confirms only through booking-confirm in Jobs Board and QuickOps', () => {
    const jobs = strip(read('netlify/functions/admin-ops-jobs.js'));
    const block = jobs.slice(jobs.indexOf("action === 'confirm_booking'"), jobs.indexOf("action === 'post_to_auction'"));
    assert.match(block, /confirmAppointment\(/);
    assert.match(block, /notifyOnIdempotent: true/);
    assert.doesNotMatch(block, /notifyConfirmed/);
    const qo = strip(read('netlify/lib/admin-quick-ops-actions.js'));
    const confirmFn = qo.slice(qo.indexOf('async function confirmQuickOps'), qo.indexOf('async function cancelQuickOps'));
    assert.match(confirmFn, /confirmAppointment\(/);
    assert.doesNotMatch(confirmFn, /confirmBookingTransition|notifyConfirmed/);
  });

  it('has no assignment path that writes a confirmed appointment status', () => {
    const assign = strip(read('netlify/lib/quick-ops-assign.js'));
    assert.doesNotMatch(assign, /appointmentStatus\s*:/);
    assert.doesNotMatch(assign, /status\s*:\s*booking\.status === 'Pending Review'/);
    assert.doesNotMatch(assign, /jobStatus:\s*FIELD_JOB_STATUSES\.has\(jobStatus\) \? 'confirmed'/);
    const auction = strip(read('netlify/lib/auction-ops.js'));
    const award = auction.slice(auction.indexOf('async function assignAuctionWinnerToBooking'));
    assert.match(award, /apptStatus !== 'confirmed'/);
    const confirmationGuard = award.indexOf('booking_not_confirmed');
    const bookingWrite = award.indexOf('writeBookingSnapshot(bookStore, jobId, snapshot, patchedBooking)');
    assert.ok(confirmationGuard >= 0 && bookingWrite > confirmationGuard);
  });
});
