'use strict';
/**
 * tech-complete-job hardening (R1–R20): idempotent completion, strict checklist,
 * and the payment hold while a reported incident waits for admin review.
 *
 * In-memory Blobs, fake ledger settlement, simulated e-mail (fetch) and SMS
 * (outbox). No network, no credentials, no database.
 */
const { describe, it, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');

// Synthetic configuration so links are minted and e-mail goes to the simulated
// provider: a refused notice is then refused by the code, not by a missing key.
const ENV = {
  CUSTOMER_SESSION_SECRET: 'synthetic-customer-session-secret-32ch',
  RESEND_API_KEY: 're_synthetic_test_key',
  RESEND_FROM: 'Test <test@example.invalid>',
  URL: 'https://example.invalid',
};
const savedEnv = {};
for (const [k, v] of Object.entries(ENV)) { savedEnv[k] = process.env[k]; process.env[k] = v; }
process.on('exit', () => {
  for (const [k, v] of Object.entries(savedEnv)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
});
const R = (p) => path.join(ROOT, p);

// ---- in-memory @netlify/blobs ------------------------------------------------
const STORES = new Map();
function makeStore(name) {
  const data = new Map(); let seq = 0;
  const etagOf = (k) => (data.has(k) ? data.get(k).etag : null);
  const s = {
    name, _data: data, writes: 0,
    async get(k, o = {}) { const r = data.get(k); if (!r) return null; return o.type === 'json' ? JSON.parse(r.value) : r.value; },
    async getWithMetadata(k, o = {}) { const r = data.get(k); if (!r) return null; return { data: o.type === 'json' ? JSON.parse(r.value) : r.value, etag: r.etag, metadata: {} }; },
    async setJSON(k, v, o = {}) {
      if (o.onlyIfNew && data.has(k)) return { modified: false };
      if (o.onlyIfMatch && etagOf(k) !== o.onlyIfMatch) return { modified: false };
      seq++; s.writes++; data.set(k, { value: JSON.stringify(v), etag: `"${name}-${seq}"` });
      return { modified: true, etag: `"${name}-${seq}"` };
    },
    async set(k, v) { seq++; s.writes++; data.set(k, { value: v, etag: `"${name}-${seq}"` }); return { modified: true }; },
    async delete(k) { data.delete(k); },
    list(o = {}) {
      const keys = [...data.keys()].filter((k) => !o.prefix || k.startsWith(o.prefix)).sort();
      const page = { blobs: keys.map((key) => ({ key, etag: etagOf(key) })), directories: [] };
      if (o.paginate) return { async* [Symbol.asyncIterator]() { yield page; } };
      return Promise.resolve(page);
    },
  };
  return s;
}
function getStore(o) { const n = typeof o === 'string' ? o : o && o.name; if (!STORES.has(n)) STORES.set(n, makeStore(n)); return STORES.get(n); }
const blobsPath = require.resolve('@netlify/blobs');
require.cache[blobsPath] = { id: blobsPath, filename: blobsPath, loaded: true, exports: { getStore } };
const store = (n) => getStore(n);

// ---- simulated delivery (no network) -----------------------------------------
const sent = { email: [], sms: [] };
const realFetch = globalThis.fetch;
globalThis.fetch = async (url, init = {}) => {
  const u = String(url && url.url || url);
  if (u.startsWith('https://api.resend.com/')) {
    const body = JSON.parse(init.body || '{}');
    sent.email.push({ subject: body.subject });
    return { ok: true, status: 200, async json() { return { id: 'sim_' + sent.email.length }; }, async text() { return '{}'; } };
  }
  throw new Error('test_network_refused:' + u);
};
process.on('exit', () => { globalThis.fetch = realFetch; });
function stub(rel, exportsObj) {
  const p = require.resolve(R(rel)); const real = require(p);
  require.cache[p] = { id: p, filename: p, loaded: true, exports: { ...real, ...exportsObj } };
}
stub('netlify/lib/sms-outbox.js', { async enqueueSms(x) { sent.sms.push({ key: x && x.idempotencyKey }); return { ok: true, queued: true, simulated: true }; } });
stub('netlify/lib/sms-consent-service.js', { async loadAccountVerifiedPhoneE164() { return null; }, async grantBookingSmsConsent() { return { ok: true }; } });
stub('netlify/lib/review-request-notifications.js', { async notifyReviewRequestedQuietly() { return { ok: true, skipped: true }; } });
const settle = [];
stub('netlify/lib/db/operational-payment.js', {
  postgresPaymentEnabled: () => true,
  async settleAdminOnSiteFullBalance({ booking, method }) {
    // Mirrors the real authority: one settlement per booking, a second is refused.
    if (settle.some((x) => x.id === booking.id)) return { ok: false, error: 'already_paid', statusCode: 409 };
    settle.push({ id: booking.id, method });
    return { ok: true };
  },
});

const { incidentPaymentHold } = require(R('netlify/lib/incident-payment-hold.js'));

const TECH = { techId: 'TECH-AAAAAA111111', fullName: 'Alex Rivera', active: true, onboarding: { completed: true } };
const OTHER = { techId: 'TECH-BBBBBB222222', fullName: 'Sam Lee', active: true, onboarding: { completed: true } };
function seedTech(t) {
  const token = crypto.randomBytes(32).toString('hex');
  store('cd1-tech-sessions')._data.set('tsess-' + token.slice(0, 16), { value: JSON.stringify({ token, techId: t.techId, techName: t.fullName, createdAt: 0, expiresAt: Number.MAX_SAFE_INTEGER }), etag: '"s"' });
  store('cd1-tech-accounts')._data.set('tech-' + t.techId, { value: JSON.stringify(t), etag: '"t"' });
  return token;
}
function seedBooking(over = {}) {
  const b = {
    id: 'bk_test_' + crypto.randomBytes(3).toString('hex'), bookingVersion: 3,
    firstName: 'Test', lastName: 'Customer', email: 'customer@example.com', phone: '+12015550123',
    package: 'Full Detail', vehicleLabel: 'Sedan', totalPrice: 295,
    preferredDate: '2026-11-24', confirmedDate: '2026-11-24', confirmedTime: '8:00 AM', confirmedTimeWindow: '08:00-11:00',
    status: 'Confirmed', appointmentStatus: 'confirmed', jobStatus: 'in_progress', serviceStatus: 'in_progress',
    assignedTechId: TECH.techId, assignedTechName: TECH.fullName, assignmentKind: 'registered',
    photosBefore: ['/.netlify/functions/job-photo-image?id=jobph_1_ab'], photosAfter: ['/.netlify/functions/job-photo-image?id=jobph_2_cd'],
    ...over,
  };
  store('cd1-bookings')._data.set(b.id, { value: JSON.stringify(b), etag: `"b-${b.id}"` });
  return b;
}
const read = (id) => JSON.parse(store('cd1-bookings')._data.get(id).value);
const write = (b) => store('cd1-bookings')._data.set(b.id, { value: JSON.stringify(b), etag: `"b-${b.id}-${Date.now()}"` });
function reset() { STORES.clear(); sent.email = []; sent.sms = []; settle.length = 0; }
const handler = require(R('netlify/functions/tech-complete-job.js')).handler;
async function post(token, body) {
  const res = await handler({ httpMethod: 'POST', headers: { 'x-tech-token': token, host: 'example.invalid' }, body: JSON.stringify(body) });
  return { status: res.statusCode, body: JSON.parse(res.body || '{}') };
}
const NORMAL = { checklist: { service_completed: true, work_documented: true }, technicianConfirmation: true };
const ISSUE = { checklist: { issue_reported: true }, technicianConfirmation: true, issueNotes: 'Paint damage found before service' };
const financial = (b) => ({
  paymentStatus: b.paymentStatus, amountPaid: b.amountPaid, balanceDue: b.balanceDue,
  approvedFinalAmount: b.approvedFinalAmount, completionActionUrl: b.completionActionUrl || '',
});
function assertHeldForReview(b) {
  assert.equal(b.jobStatus, 'completed_pending_admin_review');
  assert.equal(b.adminReviewRequired, true);
  assert.equal(b.serviceStatus, 'disputed');
  assert.equal(b.paymentStatus, 'pending');
  assert.equal(b.completionActionUrl || '', '');
  assert.equal(incidentPaymentHold(b), true);
}

describe('tech-complete-job hardening', () => {
  let tok;
  beforeEach(() => { reset(); tok = seedTech(TECH); });

  // ---- §2.3 incident: nothing is requested before the admin review ----------
  for (const [name, channel, over] of [
    ['R1 incident + customer_unavailable', 'customer_unavailable', {}],
    ['R2 incident + online', 'online', {}],
    ['R3 job already flagged issue_reported', 'customer_unavailable', { jobStatus: 'issue_reported' }],
  ]) {
    it(`${name}: no link, no e-mail, no SMS, job held for review`, async () => {
      const b = seedBooking(over);
      const r = await post(tok, { ...ISSUE, bookingId: b.id, requestId: 'r1', paymentChannel: channel });
      assert.equal(r.status, 200, r.body.error);
      assertHeldForReview(read(b.id));
      assert.equal(sent.email.length, 0);
      assert.equal(sent.sms.length, 0);
      assert.equal(settle.length, 0);
    });
  }

  it('R4 price increase pending admin: no customer notice (kept)', async () => {
    const b = seedBooking();
    const r = await post(tok, { ...NORMAL, bookingId: b.id, requestId: 'r1', paymentChannel: 'customer_unavailable', proposedFinalAmount: 350, adjustmentReason: 'extra soil' });
    assert.equal(r.status, 200);
    assert.equal(read(b.id).jobStatus, 'completed_pending_admin_review');
    assert.equal(sent.email.length + sent.sms.length, 0);
  });

  it('R5 normal completion + customer_unavailable: link and one notice (kept)', async () => {
    const b = seedBooking();
    const r = await post(tok, { ...NORMAL, bookingId: b.id, requestId: 'r1', paymentChannel: 'customer_unavailable' });
    assert.equal(r.status, 200);
    const s = read(b.id);
    assert.equal(s.jobStatus, 'completed_pending_payment');
    assert.ok(s.completionActionUrl);
    assert.equal(incidentPaymentHold(s), false);
    assert.ok(sent.email.length + sent.sms.length >= 1, 'customer is told once');
  });

  it('R6 incident + cash: settled once, kept in review, nothing charged or refunded', async () => {
    const b = seedBooking();
    const r = await post(tok, { ...ISSUE, bookingId: b.id, requestId: 'r1', paymentChannel: 'cash', cashCollectedAmount: 295 });
    assert.equal(r.status, 200, r.body.error);
    const s = read(b.id);
    assert.deepEqual(settle.map((x) => x.method), ['cash']);
    assert.equal(s.paymentStatus, 'paid_cash');
    assert.equal(s.jobStatus, 'completed_pending_admin_review');
    assert.equal(s.adminReviewRequired, true);
    assert.equal(sent.email.length + sent.sms.length, 0);
  });

  // ---- §2.1 idempotent completion ------------------------------------------
  for (const idempotent of [undefined, true]) {
    it(`R8/R9 repeated completion (idempotent=${idempotent}) writes nothing`, async () => {
      const b = seedBooking();
      await post(tok, { ...NORMAL, bookingId: b.id, requestId: 'r1', paymentChannel: 'customer_unavailable' });
      const before = read(b.id);
      const notices = sent.email.length + sent.sms.length;
      const writes = store('cd1-bookings').writes;
      const r = await post(tok, { ...NORMAL, bookingId: b.id, requestId: 'r2', paymentChannel: 'customer_unavailable', idempotent });
      assert.equal(r.status, 200);
      assert.equal(r.body.idempotent, true);
      assert.equal(store('cd1-bookings').writes, writes);
      assert.deepEqual(read(b.id), before);
      assert.equal(sent.email.length + sent.sms.length, notices);
    });
  }

  it('R9 idempotent:true on an incident (disputed) job does not re-run it', async () => {
    const b = seedBooking();
    await post(tok, { ...ISSUE, bookingId: b.id, requestId: 'r1', paymentChannel: 'customer_unavailable' });
    const before = read(b.id);
    const r = await post(tok, { ...NORMAL, bookingId: b.id, requestId: 'r2', paymentChannel: 'customer_unavailable', idempotent: true });
    assert.equal(r.body.idempotent, true);
    assert.deepEqual(read(b.id), before);
    assert.equal(sent.email.length + sent.sms.length, 0);
  });

  it('R10/R11/R12 replay on a paid booking: no second settlement, no regression, completedAt kept', async () => {
    const b = seedBooking();
    await post(tok, { ...NORMAL, bookingId: b.id, requestId: 'r1', paymentChannel: 'cash', cashCollectedAmount: 295 });
    const before = read(b.id);
    for (const body of [
      { paymentChannel: 'cash', cashCollectedAmount: 295, idempotent: true },
      { paymentChannel: 'customer_unavailable', idempotent: true },
    ]) {
      const r = await post(tok, { ...NORMAL, bookingId: b.id, requestId: 'rx', ...body });
      assert.equal(r.body.idempotent, true);
    }
    const after = read(b.id);
    assert.equal(settle.length, 1);
    assert.deepEqual(financial(after), financial(before));
    assert.equal(after.completedAt, before.completedAt);
    assert.equal(after.jobStatus, 'completed_paid');
  });

  it('R13 another technician cannot complete (403, kept)', async () => {
    const other = seedTech(OTHER);
    const b = seedBooking();
    const r = await post(other, { ...NORMAL, bookingId: b.id, requestId: 'r1', paymentChannel: 'customer_unavailable' });
    assert.equal(r.status, 403);
  });

  // ---- §2.2 checklist --------------------------------------------------------
  it('R14 checklist keeps only the three known items as strict booleans', async () => {
    const b = seedBooking();
    const r = await post(tok, {
      ...NORMAL, bookingId: b.id, requestId: 'r1', paymentChannel: 'customer_unavailable',
      checklist: { service_completed: true, work_documented: true, issue_reported: 'no', extra: 'x'.repeat(5000), nested: { a: 1 } },
    });
    assert.equal(r.status, 200);
    assert.deepEqual(read(b.id).completionChecklist, { service_completed: true, work_documented: true, issue_reported: false });
  });

  it('R15 the string "false" is not a completed item', async () => {
    const b = seedBooking();
    const r = await post(tok, { ...NORMAL, bookingId: b.id, requestId: 'r1', paymentChannel: 'customer_unavailable', checklist: { service_completed: 'false', work_documented: true } });
    assert.equal(r.status, 400);
    assert.equal(r.body.error, 'checklist_incomplete');
  });

  // ---- §2.5 commercial event date -------------------------------------------
  it('R16 service_completed is dated by the first technician completion', async () => {
    const { deriveCommercialEvents } = require(R('netlify/lib/commercial-events.js'));
    const b = seedBooking();
    await post(tok, { ...NORMAL, bookingId: b.id, requestId: 'r1', paymentChannel: 'customer_unavailable' });
    const s = read(b.id);
    const first = s.eventLog.find((e) => e.action === 'job_completion_submitted');
    assert.ok(first && first.at);
    const later = { ...s, completedAt: '2027-01-30T12:00:00.000Z' };
    const events = deriveCommercialEvents(later) || [];
    const done = (Array.isArray(events) ? events : events.events || []).find((e) => (e.type || e.eventType) === 'service_completed');
    assert.ok(done, 'service_completed event derived');
    assert.equal(new Date(done.occurredAt || done.at).toISOString(), new Date(first.at).toISOString());
  });

  // ---- §3.1 concurrency, reopen ----------------------------------------------
  it('R17 simultaneous completions commit once, settle at most once, notify once', async () => {
    const b = seedBooking();
    const runs = await Promise.all([1, 2, 3, 4, 5].map((i) => post(tok, {
      ...NORMAL, bookingId: b.id, requestId: i % 2 ? 'same' : `r${i}`, paymentChannel: 'cash', cashCollectedAmount: 295,
    })));
    const s = read(b.id);
    const commits = s.eventLog.filter((e) => e.action === 'job_completion_submitted').length;
    assert.equal(commits, 1);
    assert.ok(settle.length <= 1);
    for (const r of runs) {
      assert.ok(r.status === 200 || r.status === 409, `unexpected ${r.status} ${r.body.error}`);
    }
    assert.equal(s.paymentStatus, 'paid_cash');
  });

  it('R18 a reopened job can be completed again and keeps its history', async () => {
    const b = seedBooking();
    await post(tok, { ...NORMAL, bookingId: b.id, requestId: 'r1', paymentChannel: 'customer_unavailable' });
    const first = read(b.id);
    // State left by reopen_job / request_correction: completionSubmitted cleared.
    write({ ...first, completionSubmitted: false, jobStatus: 'in_progress', serviceStatus: 'in_progress', bookingVersion: first.bookingVersion });
    const r = await post(tok, { ...NORMAL, bookingId: b.id, requestId: 'r2', paymentChannel: 'customer_unavailable' });
    assert.equal(r.status, 200, r.body.error);
    assert.notEqual(r.body.idempotent, true);
    const s = read(b.id);
    assert.equal(s.eventLog.filter((e) => e.action === 'job_completion_submitted').length, 2);
  });

  // ---- R7 / R19 approval releases the request once, and only with a balance ---
  it('R7/R19 approve_completion: one notice with a balance, none when paid, none on a second approval', async () => {
    const { handleAdminAction } = require(R('netlify/functions/admin-ops-jobs.js'));
    const approve = async (id) => {
      const res = await handleAdminAction({ action: 'approve_completion', bookingId: id, expectedBookingVersion: read(id).bookingVersion, reason: 'reviewed' }, { env: {} });
      return { status: res.statusCode, body: JSON.parse(res.body || '{}') };
    };
    const payRequests = () => sent.email.filter((e) => /pay|balance|due|action/i.test(String(e.subject))).length
      + sent.sms.filter((s) => /action|payment|due/i.test(String(s.key))).length;

    const owing = seedBooking();
    await post(tok, { ...ISSUE, bookingId: owing.id, requestId: 'r1', paymentChannel: 'customer_unavailable' });
    assert.equal(payRequests(), 0);
    const first = await approve(owing.id);
    assert.equal(first.status, 200, first.body.error);
    assert.equal(read(owing.id).jobStatus, 'completed_pending_payment');
    assert.equal(incidentPaymentHold(read(owing.id)), false);
    assert.equal(payRequests(), 1, 'one request after review');
    const again = await approve(owing.id);
    assert.equal(again.status, 409);
    assert.equal(payRequests(), 1, 'no second request');

    const paid = seedBooking();
    await post(tok, { ...ISSUE, bookingId: paid.id, requestId: 'r1', paymentChannel: 'cash', cashCollectedAmount: 295 });
    write({ ...read(paid.id), amountPaid: 295, paidAmount: 295, balanceDue: 0, ledger: { currency: 'usd', approvedCents: 29500, settledCents: 29500, creditedCents: 0, entries: [] } });
    const before = payRequests();
    const ok = await approve(paid.id);
    assert.equal(ok.status, 200, ok.body.error);
    assert.equal(read(paid.id).jobStatus, 'completed_paid');
    assert.equal(payRequests(), before, 'nothing requested when nothing is owed');
    assert.equal(settle.filter((x) => x.id === paid.id).length, 1);
  });

  // ---- §2.4 / §2.6 manual and automatic paths --------------------------------
  it('R20 every payment request path refuses while the incident is held, and works after review', async () => {
    const held = seedBooking({
      jobStatus: 'completed_pending_admin_review', adminReviewRequired: true, serviceStatus: 'disputed',
      completionChecklist: { service_completed: false, work_documented: false, issue_reported: true },
      paymentStatus: 'pending', completionSubmitted: true,
    });
    const reviewed = { ...held, jobStatus: 'completed_pending_payment', adminReviewRequired: false, serviceStatus: 'awaiting_customer_action' };

    const { generateCustomerLinks } = require(R('netlify/lib/admin-booking-mutations.js'));
    if (typeof generateCustomerLinks === 'function') {
      const refused = await generateCustomerLinks(held, { linkType: 'completion' }, 'https://example.invalid');
      assert.equal(refused.error, 'incident_review_pending');
    }

    const quick = require(R('netlify/lib/admin-quick-ops-actions.js'));
    if (typeof quick.mintPaymentLink === 'function') {
      assert.equal((await quick.mintPaymentLink(held)).error, 'incident_review_pending');
    }
    if (typeof quick.offerExtraToCustomer === 'function') {
      const offer = await quick.offerExtraToCustomer(held, { adjustmentId: 'adj_1' });
      assert.equal(offer.reason, 'incident_review_pending');
    }

    const { serviceReadyToAutoClose } = require(R('netlify/lib/onsite-job-close.js'));
    const paidHeld = { ...held, paymentStatus: 'paid_cash', cashReceivedAt: new Date().toISOString(), techCompletedAt: new Date().toISOString() };
    assert.deepEqual(serviceReadyToAutoClose(paidHeld, { confirmServicePerformed: true }), { ok: false, reason: 'incident_review_pending' });

    const { emitCustomerActionRequired } = require(R('netlify/lib/booking-transactional-notifications.js'));
    const emitted = await emitCustomerActionRequired(held, {});
    assert.equal(emitted.skipped, true);
    assert.equal(emitted.reason, 'incident_pending_review');
    assert.equal(sent.email.length + sent.sms.length, 0);

    // After approve_completion or a reopen the hold is gone.
    assert.equal(incidentPaymentHold(reviewed), false);
    assert.equal(incidentPaymentHold({ ...held, jobStatus: 'in_progress' }), false);
    assert.equal(incidentPaymentHold({ ...held, completionChecklist: { issue_reported: false }, serviceStatus: 'service_completed' }), false);
  });
});
