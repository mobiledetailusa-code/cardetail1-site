'use strict';

/**
 * Alternative Appointment Negotiation — contracts (PR #438, not active).
 */

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { createCasMemoryStore } = require('./helpers/cas-memory-store');
const SD = require('../netlify/lib/service-durations');
const CE = require('../netlify/lib/capacity-engine');
const O = require('../netlify/lib/appointment-offers');
const SlotIndex = require('../netlify/lib/slot-index');

const ROOT = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const DATE = '2027-03-10';
const NEXT = '2027-03-11';
const AVAIL = { version: 1, businessTimezone: 'America/New_York', weekendMode: 'legacy', supervisedEffectiveDate: null, dateOverrides: {} };
const NOW = new Date('2027-03-01T15:00:00.000Z');
const H = 60 * 60 * 1000;

function approvedDoc() {
  const set = SD.emptyDurationSet();
  for (const p of Object.keys(set.packages)) for (const c of Object.keys(set.packages[p])) set.packages[p][c] = 90;
  Object.assign(set.capacity, { simultaneousTeams: 1, travelBufferMinutes: 15, prepCleanupMinutes: 15, workdayStart: '08:00', workdayEnd: '17:00', parallelAddons: 'never', multiVehicle: 'sequential' });
  const doc = SD.emptyDocument();
  doc.approved = { ...set, approvalVersion: 1, approvedAt: '2027-01-01T00:00:00.000Z', approvedBy: 'owner-test' };
  return doc;
}

function pending(id, over = {}) {
  return {
    id,
    firstName: 'Ana',
    lastName: 'Cliente',
    phone: '+15555550100',
    email: 'a@example.test',
    address: '1 Example St',
    preferredDate: DATE,
    preferredTime: '8:00 AM',
    preferredArrivalWindow: '08:00-11:00',
    appointmentStatus: 'pending_review',
    totalPrice: 220,
    quoteVersion: 1,
    vehicles: [{ cat: 'cars', pkgId: 'full', tierKey: 'suv2', addons: [] }],
    ...over,
  };
}

let store;
let bookings;
beforeEach(() => {
  O.setOfferTokenSecretOverride('test-secret-for-offers-0123456789');
  store = createCasMemoryStore();
  store.list = async ({ prefix = '' } = {}) => ({ blobs: [...store._data.keys()].filter((k) => k.startsWith(prefix)).map((key) => ({ key })) });
  bookings = new Map();
  CE.setCapacityStoreOverride(store);
  CE.setCapacityBookingReaderOverride(async (ids) => new Map(ids.filter((i) => bookings.has(i)).map((i) => [i, bookings.get(i)])));
});
afterEach(() => {
  O.setOfferTokenSecretOverride(null);
  CE.setCapacityStoreOverride(null);
  CE.setCapacityBookingReaderOverride(null);
  SD.setServiceDurationsStoreOverride(null);
});

const capDeps = () => ({ doc: approvedDoc(), availabilityConfig: AVAIL, now: NOW, store });
const ownKeys = (id) => [...store._data.keys()].filter((k) => k.endsWith(`/${id}`));

describe('offer creation and terms', () => {
  it('creates an offer only for a pending request and freezes its terms', () => {
    const b = pending('CD1-OF1');
    const r = O.createOffer({ booking: b, proposed: { date: NEXT, startTime: '10:00 AM' }, now: NOW });
    assert.equal(r.ok, true);
    assert.equal(r.offer.status, 'offered');
    assert.deepEqual(r.offer.original, { date: DATE, startTime: '8:00 AM', arrivalWindow: '08:00-11:00' });
    assert.deepEqual(r.offer.proposed, { date: NEXT, startTime: '10:00 AM', arrivalWindow: '10:00-13:00' });
    assert.equal(r.offer.terms.priceCents, 22000);
    assert.equal(r.offer.terms.quoteVersion, 1);
    assert.match(r.offer.terms.serviceFingerprint, /^[0-9a-f]{24}$/);
    assert.match(r.token, /^aof_/);
    assert.ok(!JSON.stringify(r.offer).includes(r.token), 'only the HMAC of the token is stored');
    assert.equal(Date.parse(r.offer.holdExpiresAt) - NOW.getTime(), 4 * H, 'default hold is four hours');
    const capped = O.createOffer({ booking: b, proposed: { date: NEXT, startTime: '10:00 AM' }, holdMs: 24 * H, now: NOW });
    assert.equal(Date.parse(capped.offer.holdExpiresAt) - NOW.getTime(), 4 * H, 'never more than four hours');
  });

  it('refuses confirmed appointments, the same time, and a second active offer', () => {
    assert.equal(O.createOffer({ booking: pending('CD1-C', { appointmentStatus: 'confirmed' }), proposed: { date: NEXT, startTime: '10:00 AM' }, now: NOW }).error, 'confirmed_booking_requires_customer_reschedule');
    assert.equal(O.createOffer({ booking: pending('CD1-S'), proposed: { date: DATE, startTime: '8:00 AM' }, now: NOW }).error, 'same_as_requested');
    const first = O.createOffer({ booking: pending('CD1-A'), proposed: { date: NEXT, startTime: '10:00 AM' }, now: NOW }).offer;
    assert.equal(O.createOffer({ booking: pending('CD1-A'), proposed: { date: NEXT, startTime: '12:00 PM' }, now: NOW, existingOffers: [first] }).error, 'active_offer_exists');
    assert.equal(O.createOffer({ booking: pending('CD1-A'), proposed: { date: NEXT, startTime: '12:00 PM' }, now: NOW, existingOffers: [{ ...first, status: 'declined' }] }).ok, true, 'another alternative after a decline');
  });

  it('detects any change to price, quote version or service', () => {
    const b = pending('CD1-T');
    const base = O.termsOf(b);
    assert.notEqual(O.termsOf({ ...b, totalPrice: 230 }).priceCents, base.priceCents);
    assert.notEqual(O.termsOf({ ...b, quoteVersion: 2 }).quoteVersion, base.quoteVersion);
    assert.notEqual(O.serviceFingerprint({ ...b, vehicles: [{ ...b.vehicles[0], addons: [{ id: 'odor', qty: 1 }] }] }), base.serviceFingerprint);
  });
});

describe('secure offer token', () => {
  const make = () => O.createOffer({ booking: pending('CD1-TK'), proposed: { date: NEXT, startTime: '10:00 AM' }, now: NOW });

  it('verifies only the right, unexpired, unconsumed token', () => {
    const { offer, token } = make();
    assert.deepEqual(O.verifyOfferToken(offer, token, NOW.getTime()), { ok: true });
    assert.equal(O.verifyOfferToken(offer, `aof_${'x'.repeat(43)}`, NOW.getTime()).error, 'invalid_token');
    assert.equal(O.verifyOfferToken(offer, 'not-a-token', NOW.getTime()).error, 'invalid_token');
    assert.equal(O.verifyOfferToken(offer, token, NOW.getTime() + 5 * H).error, 'offer_expired');
    const sent = O.transitionOffer(offer, 'send', { now: NOW }).offer;
    const declined = O.transitionOffer(sent, 'decline', { by: 'customer', now: NOW }).offer;
    assert.equal(O.verifyOfferToken(declined, token, NOW.getTime()).error, 'token_used', 'single use');
    O.setOfferTokenSecretOverride(null);
    const env = { ...process.env };
    delete process.env.CUSTOMER_SESSION_SECRET; delete process.env.DRAFT_TOKEN_SECRET; delete process.env.ADMIN_SESSION_SECRET;
    try { assert.equal(O.verifyOfferToken(offer, token, NOW.getTime()).error, 'token_unavailable', 'fails closed without a secret'); }
    finally { Object.assign(process.env, env); }
  });
});

describe('state machine and QuickOps statuses', () => {
  const fresh = () => O.createOffer({ booking: pending('CD1-SM'), proposed: { date: NEXT, startTime: '10:00 AM' }, now: NOW }).offer;

  it('walks offered → awaiting → accepted → confirmed and keeps full history', () => {
    let o = fresh();
    o = O.transitionOffer(o, 'send', { by: 'owner', now: NOW }).offer;
    assert.equal(o.status, 'awaiting_customer');
    o = O.transitionOffer(o, 'accept', { by: 'customer', now: NOW }).offer;
    assert.equal(o.status, 'accepted');
    assert.equal(o.decision, 'accepted');
    o = O.transitionOffer(o, 'confirm_done', { now: NOW }).offer;
    assert.equal(o.status, 'confirmed');
    assert.deepEqual(o.history.map((h) => h.event), ['create', 'send', 'accept', 'confirm_done']);
    assert.deepEqual(o.original, { date: DATE, startTime: '8:00 AM', arrivalWindow: '08:00-11:00' }, 'original request preserved');
  });

  it('is idempotent for repeated events and refuses invalid ones', () => {
    const o = O.transitionOffer(fresh(), 'send', { now: NOW }).offer;
    const a1 = O.transitionOffer(o, 'accept', { now: NOW });
    const a2 = O.transitionOffer(a1.offer, 'accept', { now: NOW });
    assert.equal(a2.idempotent, true);
    assert.equal(a2.offer.version, a1.offer.version);
    assert.equal(O.transitionOffer(fresh(), 'accept', { now: NOW }).error, 'invalid_transition', 'not sent yet');
    assert.equal(O.transitionOffer(a1.offer, 'decline', { now: NOW }).error, 'invalid_transition');
    assert.equal(O.transitionOffer(o, 'accept', { now: new Date(NOW.getTime() + 5 * H) }).error, 'offer_expired');
    assert.equal(O.transitionOffer(o, 'nope', { now: NOW }).error, 'unknown_event');
  });

  it('supports decline, another-time request, expiry, withdrawal and replacement', () => {
    const sent = () => O.transitionOffer(fresh(), 'send', { now: NOW }).offer;
    assert.equal(O.transitionOffer(sent(), 'decline', { now: NOW }).offer.status, 'declined');
    const another = O.transitionOffer(sent(), 'request_another_time', { now: NOW }).offer;
    assert.equal(another.status, 'declined');
    assert.equal(another.decision, 'another_time_requested');
    assert.equal(O.transitionOffer(sent(), 'expire', { now: NOW }).offer.status, 'expired');
    assert.equal(O.transitionOffer(fresh(), 'withdraw', { by: 'owner', now: NOW }).offer.status, 'withdrawn');
    const rep = O.transitionOffer(sent(), 'replace', { by: 'owner', now: NOW, extra: { replacedBy: 'ofr_next' } }).offer;
    assert.equal(rep.status, 'replaced');
    assert.equal(rep.replacedBy, 'ofr_next');
    assert.ok(rep.token.consumedAt, 'a replaced offer link stops working');
  });

  it('exposes every QuickOps status label', () => {
    const b = pending('CD1-QL');
    const o = fresh();
    const at = (status, extra = {}) => O.negotiationStatus(b, { ...o, status, ...extra }, NOW.getTime()).label;
    assert.equal(O.negotiationStatus(b, null, NOW.getTime()).label, 'Pending Review');
    assert.equal(at('offered'), 'Alternative Offered');
    assert.equal(at('awaiting_customer'), 'Awaiting Customer Acceptance');
    assert.equal(at('accepted'), 'Alternative Accepted');
    assert.equal(at('declined'), 'Offer Declined');
    assert.equal(at('declined', { decision: 'another_time_requested' }), 'Offer Declined — another time requested');
    assert.equal(at('expired'), 'Offer Expired');
    assert.equal(at('withdrawn'), 'Offer Withdrawn');
    assert.equal(O.negotiationStatus(b, { ...o, status: 'awaiting_customer' }, NOW.getTime() + 5 * H).label, 'Offer Expired', 'derived once the hold lapses');
    assert.equal(O.negotiationStatus({ ...b, appointmentStatus: 'confirmed' }, o, NOW.getTime()).label, 'Confirmed');
  });
});

describe('notifications (plan only, nothing sent)', () => {
  it('plans customer email + consented SMS on send, owner alerts on outcomes, with stable idempotency keys', () => {
    const o = O.createOffer({ booking: pending('CD1-N'), proposed: { date: NEXT, startTime: '10:00 AM' }, now: NOW }).offer;
    const send = O.notificationPlan(o, 'send');
    assert.deepEqual(send.map((n) => `${n.audience}:${n.channel}`), ['customer:email', 'customer:sms']);
    assert.equal(send[1].requires, 'transactional_sms_consent');
    assert.deepEqual(O.notificationPlan(o, 'send').map((n) => n.idempotencyKey), send.map((n) => n.idempotencyKey), 'a retry yields the same keys');
    for (const [event, template] of [['decline', 'offer_declined'], ['request_another_time', 'offer_another_time_requested'], ['expire', 'offer_expired']]) {
      assert.deepEqual(O.notificationPlan(o, event).map((n) => [n.audience, n.template]), [['owner', template]]);
    }
    const done = O.notificationPlan(o, 'confirm_done');
    assert.equal(done[0].via, 'booking-confirm.confirmAppointment', 'customer confirmation goes through the #436 path');
    assert.equal(done[1].template, 'offer_accepted');
    assert.deepEqual(O.notificationPlan(o, 'withdraw'), []);
  });

  it('has no sending or endpoint code', () => {
    const code = read('netlify/lib/appointment-offers.js').replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
    assert.doesNotMatch(code, /require\(['"][^'"]*(twilio|sms-outbox|email|resend|sendgrid|notification|lifecycle-notifications)[^'"]*['"]\)/i);
    const refs = fs.readdirSync(path.join(ROOT, 'netlify/functions')).filter((f) => /appointment-offers/.test(read(`netlify/functions/${f}`)));
    assert.deepEqual(refs, [], 'no endpoint uses the offer module yet');
  });
});

describe('customer offer page view', () => {
  it('shows original and proposed times with unchanged service and price, no login, no contact data', () => {
    const b = pending('CD1-CV');
    let { offer } = O.createOffer({ booking: b, proposed: { date: NEXT, startTime: '10:00 AM' }, now: NOW });
    offer = O.transitionOffer(offer, 'send', { now: NOW }).offer;
    const v = O.projectOfferForCustomer(offer, b, NOW.getTime());
    assert.equal(v.firstName, 'Ana');
    assert.equal(v.originalRequest.windowLabel, '8:00 AM – 11:00 AM');
    assert.equal(v.proposed.windowLabel, '10:00 AM – 1:00 PM');
    assert.equal(v.priceCents, 22000);
    assert.equal(v.termsUnchanged, true);
    assert.equal(v.requiresLogin, false);
    assert.deepEqual(v.actions, { accept: true, decline: true, requestAnotherTime: true });
    const text = JSON.stringify(v);
    for (const pii of ['Cliente', '+1555', 'example.test', 'Example St', 'CD1-CV']) assert.ok(!text.includes(pii), pii);
    const late = O.projectOfferForCustomer(offer, b, NOW.getTime() + 5 * H);
    assert.equal(late.status, 'expired');
    assert.deepEqual(late.actions, { accept: false, decline: false, requestAnotherTime: false });
  });
});

describe('offer capacity', () => {
  let lock;
  beforeEach(() => { lock = CE.createMemoryLock(); });
  async function seedConfirmed(id, date, time) {
    await store.setJSON(SlotIndex.slotIndexKey({ slotDate: date, slotTime: time, state: 'booked', expiresAtMs: 0, bookingId: id }), 1);
    bookings.set(id, { id, preferredDate: date, preferredTime: time, appointmentStatus: 'confirmed', appointmentDurationMinutes: 90 });
  }

  it('holds the offered interval for up to four hours and blocks other confirmations meanwhile', async () => {
    const b = pending('CD1-H1');
    const { offer } = O.createOffer({ booking: b, proposed: { date: NEXT, startTime: '10:00 AM' }, now: NOW });
    const held = await O.holdOfferInterval({ booking: b, offer, lock, deps: capDeps(), nowMs: NOW.getTime() });
    assert.equal(held.ok, true);
    assert.equal(held.record.commitment, 'offer_hold');
    assert.ok(held.record.expiresAtMs <= NOW.getTime() + 4 * H);
    const other = await CE.reserveConfirmedInterval({ booking: { id: 'CD1-X' }, input: { date: NEXT, startTime: '10:00 AM', vehicles: b.vehicles }, nowMs: NOW.getTime(), lock, deps: capDeps() });
    assert.equal(other.error, 'capacity_conflict');
    const later = await CE.reserveConfirmedInterval({ booking: { id: 'CD1-X' }, input: { date: NEXT, startTime: '10:00 AM', vehicles: b.vehicles }, nowMs: NOW.getTime() + 4 * H + 1, lock, deps: capDeps() });
    assert.equal(later.ok, true, 'capacity returns on its own when the hold lapses');
  });

  it('never overrides confirmed occupancy', async () => {
    await seedConfirmed('CD1-CONF', NEXT, '10:00 AM');
    const b = pending('CD1-H2');
    const { offer } = O.createOffer({ booking: b, proposed: { date: NEXT, startTime: '10:00 AM' }, now: NOW });
    const held = await O.holdOfferInterval({ booking: b, offer, lock, deps: capDeps(), nowMs: NOW.getTime() });
    assert.equal(held.error, 'capacity_conflict');
    assert.ok(ownKeys('CD1-CONF').length, 'confirmed booking untouched');
  });

  it('releases only the hold on withdraw/decline/expiry; the request place stays', async () => {
    const b = pending('CD1-H3');
    bookings.set(b.id, b);
    await CE.reserveRequestSlot({ booking: b, input: { date: DATE, startTime: '8:00 AM' }, policy: { maxRequestsPerWindow: 3 }, nowMs: NOW.getTime(), lock, deps: capDeps() });
    const { offer } = O.createOffer({ booking: b, proposed: { date: DATE, startTime: '12:00 PM' }, now: NOW });
    await O.holdOfferInterval({ booking: b, offer, lock, deps: capDeps(), nowMs: NOW.getTime() });
    assert.ok(ownKeys(b.id).some((k) => k.includes('/draft/')));
    const rel = await O.releaseOfferInterval({ offer, lock, deps: capDeps() });
    assert.equal(rel.ok, true);
    assert.ok(!ownKeys(b.id).some((k) => !k.startsWith(CE.REQUEST_PREFIX) && k.includes('/draft/')), 'hold gone');
    assert.ok(ownKeys(b.id).some((k) => k.startsWith(CE.REQUEST_PREFIX)), 'request place kept');
    assert.equal(store._data.has(CE.recordKey(DATE, b.id)), false);
  });
});

describe('customer acceptance (orchestration with injected dependencies)', () => {
  let lock;
  let offers;
  let confirmCalls;
  let applied;
  beforeEach(() => {
    lock = CE.createMemoryLock();
    offers = new Map();
    confirmCalls = 0;
    applied = [];
  });
  const deps = (over = {}) => ({
    loadOffer: async (id) => (offers.has(id) ? { offer: JSON.parse(JSON.stringify(offers.get(id))) } : null),
    saveOffer: async (next, { expectedVersion }) => {
      const cur = offers.get(next.offerId);
      if (!cur || cur.version !== expectedVersion) return { ok: false, error: 'version_conflict' };
      offers.set(next.offerId, next);
      return { ok: true };
    },
    loadBooking: async (id) => bookings.get(id) || null,
    applyAcceptedTime: async ({ bookingId, original, proposed }) => {
      const b = bookings.get(bookingId);
      bookings.set(bookingId, { ...b, originalRequest: b.originalRequest || original, preferredDate: proposed.date, preferredTime: proposed.startTime, preferredArrivalWindow: proposed.arrivalWindow });
      applied.push(bookingId);
      return { ok: true };
    },
    confirmAppointment: async ({ bookingId }) => {
      confirmCalls += 1;
      const b = bookings.get(bookingId);
      bookings.set(bookingId, { ...b, appointmentStatus: 'confirmed' });
      return { ok: true, confirmed: true };
    },
    capacityDeps: capDeps(),
    ...over,
  });

  async function sentOffer(id, proposed = { date: NEXT, startTime: '10:00 AM' }) {
    const b = pending(id);
    bookings.set(id, b);
    await CE.reserveRequestSlot({ booking: b, input: { date: DATE, startTime: '8:00 AM' }, policy: { maxRequestsPerWindow: 3 }, nowMs: NOW.getTime(), lock, deps: capDeps() });
    const created = O.createOffer({ booking: b, proposed, now: NOW });
    await O.holdOfferInterval({ booking: b, offer: created.offer, lock, deps: capDeps(), nowMs: NOW.getTime() });
    const sent = O.transitionOffer(created.offer, 'send', { by: 'owner', now: NOW }).offer;
    offers.set(sent.offerId, sent);
    return { booking: b, offer: sent, token: created.token };
  }

  it('converts the hold to confirmed occupancy, frees the original request, confirms once via #436', async () => {
    const { booking, offer, token } = await sentOffer('CD1-AC1');
    const r = await O.acceptOffer({ offerId: offer.offerId, presentedToken: token, now: NOW, lock, deps: deps() });
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(r.status, 'confirmed');
    assert.equal(confirmCalls, 1);
    const keys = ownKeys(booking.id);
    assert.ok(keys.some((k) => k.startsWith(`${NEXT}/10:00 AM/booked/`)), 'confirmed occupancy on the offered slot');
    assert.ok(!keys.some((k) => k.includes('/draft/')), 'no hold left');
    assert.ok(!keys.some((k) => k.startsWith(CE.REQUEST_PREFIX)), 'original request place freed (counted once)');
    const b = bookings.get(booking.id);
    assert.deepEqual(b.originalRequest, { date: DATE, startTime: '8:00 AM', arrivalWindow: '08:00-11:00' }, 'original request preserved');
    assert.equal(b.totalPrice, 220, 'price unchanged');
    assert.deepEqual(r.notifications.map((n) => n.template), ['booking_confirmed', 'offer_accepted']);
  });

  it('a retried or concurrent acceptance never confirms or notifies twice', async () => {
    const { offer, token } = await sentOffer('CD1-AC2');
    const [a, b] = await Promise.all([
      O.acceptOffer({ offerId: offer.offerId, presentedToken: token, now: NOW, lock, deps: deps() }),
      O.acceptOffer({ offerId: offer.offerId, presentedToken: token, now: NOW, lock, deps: deps() }),
    ]);
    assert.ok(a.ok && b.ok);
    assert.equal([a, b].filter((x) => x.idempotent).length, 1);
    assert.equal(confirmCalls, 1);
    const again = await O.acceptOffer({ offerId: offer.offerId, presentedToken: token, now: NOW, lock, deps: deps() });
    assert.equal(again.idempotent, true);
    assert.equal(again.notifications, undefined, 'no notification plan on a retry');
    assert.equal(confirmCalls, 1);
  });

  it('refuses expired offers, wrong tokens and changed terms without touching capacity', async () => {
    const { offer, token, booking } = await sentOffer('CD1-AC3');
    assert.equal((await O.acceptOffer({ offerId: offer.offerId, presentedToken: token, now: new Date(NOW.getTime() + 5 * H), lock, deps: deps() })).error, 'offer_expired');
    assert.equal((await O.acceptOffer({ offerId: offer.offerId, presentedToken: `aof_${'z'.repeat(43)}`, now: NOW, lock, deps: deps() })).error, 'invalid_token');
    bookings.set(booking.id, { ...booking, totalPrice: 260 });
    assert.equal((await O.acceptOffer({ offerId: offer.offerId, presentedToken: token, now: NOW, lock, deps: deps() })).error, 'offer_terms_changed');
    assert.equal(confirmCalls, 0);
    assert.equal(offers.get(offer.offerId).status, 'awaiting_customer');
  });

  const slotKeysOn = (id, date) => ownKeys(id).filter((k) => k.startsWith(`${date}/`));
  const ledgerOn = (id, date) => ownKeys(id).filter((k) => k.startsWith(`${CE.REQUEST_PREFIX}${date}/`));
  const revert = { revertAcceptedTime: async ({ bookingId, original }) => {
    const b = bookings.get(bookingId);
    bookings.set(bookingId, { ...b, preferredDate: original.date, preferredTime: original.startTime, preferredArrivalWindow: original.arrivalWindow });
    return { ok: true };
  } };

  it('a confirmation failure rolls back to a consistent pending request (no orphan capacity)', async () => {
    const { offer, token, booking } = await sentOffer('CD1-AC4');
    const r = await O.acceptOffer({ offerId: offer.offerId, presentedToken: token, now: NOW, lock, deps: deps({ ...revert, confirmAppointment: async () => ({ ok: false, error: 'confirm_failed' }) }) });
    assert.equal(r.ok, false);
    assert.equal(r.error, 'confirm_failed');
    assert.equal(r.reconciliation, null);
    assert.equal(offers.get(offer.offerId).status, 'acceptance_failed');
    assert.deepEqual(r.notifications.map((n) => n.template), ['offer_acceptance_failed']);
    assert.deepEqual(slotKeysOn(booking.id, NEXT), [], 'no confirmed interval and no hold left on the offered date');
    assert.equal(store._data.has(CE.recordKey(NEXT, booking.id)), false);
    assert.equal(ledgerOn(booking.id, DATE).length, 1, 'original request place intact');
    const b = bookings.get(booking.id);
    assert.equal(b.preferredDate, DATE, 'booking time reverted');
    assert.equal(CE.commitmentOfBooking(b), 'requested');
  });

  it('a booking-update failure rolls the confirmed interval back', async () => {
    const { offer, token, booking } = await sentOffer('CD1-AC5');
    const r = await O.acceptOffer({ offerId: offer.offerId, presentedToken: token, now: NOW, lock, deps: deps({ applyAcceptedTime: async () => ({ ok: false }) }) });
    assert.equal(r.error, 'booking_update_failed');
    assert.deepEqual(slotKeysOn(booking.id, NEXT), []);
    assert.equal(ledgerOn(booking.id, DATE).length, 1);
    assert.equal(confirmCalls, 0);
  });

  it('when compensation cannot complete, capacity stays (fail closed) and reconciliation is flagged', async () => {
    const { offer, token, booking } = await sentOffer('CD1-AC6');
    const r = await O.acceptOffer({ offerId: offer.offerId, presentedToken: token, now: NOW, lock, deps: deps({ revertAcceptedTime: async () => ({ ok: false }), confirmAppointment: async () => ({ ok: false, error: 'confirm_failed' }) }) });
    assert.equal(r.reconciliation, 'booking_time_moved_not_confirmed');
    assert.equal(offers.get(offer.offerId).reconciliation, 'booking_time_moved_not_confirmed');
    assert.ok(slotKeysOn(booking.id, NEXT).some((k) => k.includes('/booked/')), 'never a moved booking without held capacity');
    assert.deepEqual(r.notifications.map((n) => n.template), ['offer_acceptance_failed']);
  });

  it('releases the original request place exactly once, also for a same-day alternative', async () => {
    const { offer, token, booking } = await sentOffer('CD1-AC7', { date: DATE, startTime: '12:00 PM' });
    const r = await O.acceptOffer({ offerId: offer.offerId, presentedToken: token, now: NOW, lock, deps: deps() });
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(r.requestPlaceReleased, true);
    assert.deepEqual(ledgerOn(booking.id, DATE), []);
    assert.deepEqual(slotKeysOn(booking.id, DATE).map((k) => k.split('/').slice(1, 3).join('/')), ['12:00 PM/booked']);
    const again = await O.acceptOffer({ offerId: offer.offerId, presentedToken: token, now: NOW, lock, deps: deps() });
    assert.equal(again.idempotent, true);
    assert.equal(confirmCalls, 1);
  });

  it('withdraw, decline, another-time and expiry release the hold and keep the request place (idempotent)', async () => {
    for (const [id, event, needsSend] of [['CD1-CL1', 'withdraw', false], ['CD1-CL2', 'decline', true], ['CD1-CL3', 'request_another_time', true], ['CD1-CL4', 'expire', true]]) {
      const b = pending(id);
      bookings.set(id, b);
      await CE.reserveRequestSlot({ booking: b, input: { date: DATE, startTime: '8:00 AM' }, policy: { maxRequestsPerWindow: 5 }, nowMs: NOW.getTime(), lock, deps: capDeps() });
      const created = O.createOffer({ booking: b, proposed: { date: NEXT, startTime: id === 'CD1-CL1' ? '8:00 AM' : id === 'CD1-CL2' ? '10:00 AM' : id === 'CD1-CL3' ? '12:00 PM' : '2:00 PM' }, now: NOW });
      await O.holdOfferInterval({ booking: b, offer: created.offer, lock, deps: capDeps(), nowMs: NOW.getTime() });
      const stored = needsSend ? O.transitionOffer(created.offer, 'send', { now: NOW }).offer : created.offer;
      offers.set(stored.offerId, stored);
      assert.equal(slotKeysOn(id, NEXT).length > 0, true, `${event}: hold taken`);
      const r = await O.closeOffer({ offerId: stored.offerId, event, by: event === 'withdraw' || event === 'expire' ? 'owner' : 'customer', now: NOW, lock, deps: deps() });
      assert.equal(r.ok, true, `${event}: ${JSON.stringify(r)}`);
      assert.deepEqual(slotKeysOn(id, NEXT), [], `${event}: hold released`);
      assert.equal(ledgerOn(id, DATE).length, 1, `${event}: request place kept`);
      const again = await O.closeOffer({ offerId: stored.offerId, event, now: NOW, lock, deps: deps() });
      assert.equal(again.idempotent, true);
      assert.deepEqual(again.notifications, []);
    }
  });

  it('replacing an offer never leaves two holds, even across dates', async () => {
    const { offer, token, booking } = await sentOffer('CD1-RP1', { date: NEXT, startTime: '10:00 AM' });
    let newOffers = [];
    const r = await O.replaceOffer({ previousOfferId: offer.offerId, booking, proposed: { date: DATE, startTime: '2:00 PM' }, now: NOW, lock, deps: deps({ saveNewOffer: async (o) => { newOffers.push(o); offers.set(o.offerId, o); return { ok: true }; } }) });
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.deepEqual(slotKeysOn(booking.id, NEXT), [], 'old hold released');
    assert.deepEqual(slotKeysOn(booking.id, DATE).filter((k) => k.includes('/draft/')).map((k) => k.split('/')[1]), ['2:00 PM'], 'exactly one hold');
    assert.equal(offers.get(offer.offerId).status, 'replaced');
    assert.equal(O.verifyOfferToken(offers.get(offer.offerId), token, NOW.getTime()).error, 'token_used', 'old link stops working');
    assert.equal(newOffers.length, 1);
    await CE.reserveConfirmedInterval({ booking: { id: 'CD1-BLK' }, input: { date: NEXT, startTime: '8:00 AM', vehicles: booking.vehicles }, nowMs: NOW.getTime(), lock, deps: capDeps() });
    const blocked = await O.replaceOffer({ previousOfferId: r.offer.offerId, booking, proposed: { date: NEXT, startTime: '8:00 AM' }, now: NOW, lock, deps: deps({ saveNewOffer: async () => ({ ok: true }) }) });
    assert.equal(blocked.error, 'capacity_conflict');
    assert.equal(ownKeys(booking.id).filter((k) => k.includes('/draft/')).length, 0, 'a failed replacement leaves no hold at all');
  });

  it('never extends the 24 h request through a 4 h offer', async () => {
    const b = pending('CD1-EXP', { requestExpiresAt: new Date(NOW.getTime() + 2 * H).toISOString() });
    const c = O.createOffer({ booking: b, proposed: { date: NEXT, startTime: '10:00 AM' }, now: NOW });
    assert.equal(c.offer.expiresAt, b.requestExpiresAt, 'offer ends with the request');
    assert.equal(c.offer.holdExpiresAt, b.requestExpiresAt);
    const full = O.createOffer({ booking: pending('CD1-EXQ', { requestExpiresAt: new Date(NOW.getTime() + 20 * H).toISOString() }), proposed: { date: NEXT, startTime: '10:00 AM' }, now: NOW });
    assert.equal(Date.parse(full.offer.expiresAt) - NOW.getTime(), 4 * H);
    assert.equal(O.createOffer({ booking: pending('CD1-EXR', { requestExpiresAt: new Date(NOW.getTime() - 1).toISOString() }), proposed: { date: NEXT, startTime: '10:00 AM' }, now: NOW }).error, 'request_expired');
  });
});

describe('compatible alternatives (admin preview)', () => {
  async function seedConfirmed(id, date, time) {
    await store.setJSON(SlotIndex.slotIndexKey({ slotDate: date, slotTime: time, state: 'booked', expiresAtMs: 0, bookingId: id }), 1);
    bookings.set(id, { id, preferredDate: date, preferredTime: time, appointmentStatus: 'confirmed', appointmentDurationMinutes: 90 });
  }
  async function seedPending(b) {
    await store.setJSON(SlotIndex.slotIndexKey({ slotDate: b.preferredDate, slotTime: b.preferredTime, state: 'booked', expiresAtMs: 0, bookingId: b.id }), 1);
    bookings.set(b.id, b);
  }

  it('lists starts that fit confirmed occupancy; pending requests do not block; the original is excluded', async () => {
    await seedConfirmed('CD1-K1', NEXT, '10:00 AM');
    await seedPending(pending('CD1-OTHER', { preferredDate: NEXT, preferredTime: '12:00 PM', preferredArrivalWindow: '12:00-15:00' }));
    const b = pending('CD1-ALT');
    const r = await O.findCompatibleAlternatives({ booking: b, from: DATE, days: 2 }, { doc: approvedDoc(), availabilityConfig: AVAIL, now: NOW, store });
    assert.equal(r.ok, true);
    const keys = r.alternatives.map((a) => `${a.date} ${a.startTime}`);
    assert.ok(!keys.includes(`${DATE} 8:00 AM`), 'original request excluded');
    assert.ok(!keys.includes(`${NEXT} 10:00 AM`), 'confirmed occupancy excluded');
    assert.ok(keys.includes(`${NEXT} 12:00 PM`), 'a window with only a pending request is still offerable');
    const twelve = r.alternatives.find((a) => a.date === NEXT && a.startTime === '12:00 PM');
    assert.equal(twelve.requestsInWindow, 1);
    assert.equal(twelve.completion, '1:45 PM');
  });

  it('serves the preview through capacityAction for pending requests only', async () => {
    SD.setServiceDurationsStoreOverride(createCasMemoryStore());
    await seedPending(pending('CD1-PA'));
    await seedConfirmed('CD1-PC', DATE, '2:00 PM');
    const opts = { loadAvailability: async () => ({ ok: true, config: AVAIL }), now: NOW, doc: approvedDoc() };
    const ok = await CE.capacityAction('preview_alternative_times', { bookingId: 'CD1-PA', from: DATE, days: 1 }, opts);
    assert.equal(ok.statusCode, 200);
    assert.equal(ok.body.offersActive, false);
    assert.ok(ok.body.alternatives.length > 0);
    assert.equal((await CE.capacityAction('preview_alternative_times', { bookingId: 'CD1-PC', from: DATE }, opts)).statusCode, 409);
    assert.equal((await CE.capacityAction('preview_alternative_times', { bookingId: 'CD1-NONE', from: DATE }, opts)).statusCode, 404);
    assert.equal((await CE.capacityAction('preview_alternative_times', {}, opts)).statusCode, 400);
  });

  it('requires an admin session and a trusted origin', async () => {
    const security = require('../netlify/lib/tech-security');
    const original = security.verifyAdminKey;
    const load = (auth) => {
      security.verifyAdminKey = async () => auth;
      delete require.cache[require.resolve('../netlify/functions/ops-settings')];
      return require('../netlify/functions/ops-settings').handler;
    };
    const post = (h, headers) => h({ httpMethod: 'POST', headers, body: JSON.stringify({ action: 'preview_alternative_times', bookingId: 'CD1-PA', from: DATE }) }).then((r) => r.statusCode);
    try {
      assert.equal(await post(load({ ok: false }), { origin: 'https://cardetail1.com', 'x-admin-key': 't' }), 401);
      assert.equal(await post(load({ ok: true, username: 'o' }), { origin: 'https://evil.example', 'x-admin-key': 't' }), 403);
    } finally { security.verifyAdminKey = original; }
  });
});
