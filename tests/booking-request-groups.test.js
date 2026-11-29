'use strict';

/**
 * QuickOps Grouped Booking Requests / Confirmed Schedule — data contract v1.
 */

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');

const { createCasMemoryStore } = require('./helpers/cas-memory-store');
const SD = require('../netlify/lib/service-durations');
const CE = require('../netlify/lib/capacity-engine');
const G = require('../netlify/lib/booking-request-groups');
const SlotIndex = require('../netlify/lib/slot-index');

const DATE = '2027-03-10';
const NEXT = '2027-03-11';
const AVAIL = { version: 1, businessTimezone: 'America/New_York', weekendMode: 'legacy', supervisedEffectiveDate: null, dateOverrides: {} };
const NOW = new Date('2027-03-01T15:00:00.000Z');

function approvedDoc() {
  const set = SD.emptyDurationSet();
  for (const p of Object.keys(set.packages)) for (const c of Object.keys(set.packages[p])) set.packages[p][c] = 90;
  set.packages.premium.truck = null; // incomplete on purpose
  Object.assign(set.capacity, { simultaneousTeams: 1, travelBufferMinutes: 15, prepCleanupMinutes: 15, workdayStart: '08:00', workdayEnd: '17:00', parallelAddons: 'never', multiVehicle: 'sequential' });
  const doc = SD.emptyDocument();
  doc.approved = { ...set, approvalVersion: 1, approvedAt: '2027-01-01T00:00:00.000Z', approvedBy: 'owner-test' };
  return doc;
}

function booking(id, over = {}) {
  return {
    id,
    firstName: 'Test',
    lastName: id.slice(-2),
    preferredDate: DATE,
    preferredTime: '8:00 AM',
    preferredArrivalWindow: '08:00-11:00',
    appointmentStatus: 'pending_review',
    createdAt: '2027-02-20T10:00:00.000Z',
    totalPrice: 200,
    zipCode: '07601',
    travelFeeMiles: 12,
    vehicles: [{ cat: 'cars', pkgId: 'full', tierKey: 'suv2', addons: [] }],
    ...over,
  };
}

describe('grouped booking requests (pure)', () => {
  const doc = approvedDoc();

  it('groups by requested date and arrival window and keeps statuses apart', () => {
    const groups = G.groupBookingRequests([
      booking('CD1-G1'),
      booking('CD1-G2', { createdAt: '2027-02-20T09:00:00.000Z' }),
      booking('CD1-G3', { appointmentStatus: 'confirmed' }),
      booking('CD1-G4', { preferredTime: '10:00 AM', preferredArrivalWindow: '10:00-13:00' }),
      booking('CD1-G5', { preferredDate: NEXT }),
      booking('CD1-GX', { appointmentStatus: 'cancelled' }),
    ], { doc, nowMs: NOW.getTime() });
    assert.deepEqual(groups.map((g) => g.key), [`${DATE}|08:00-11:00`, `${DATE}|10:00-13:00`, `${NEXT}|08:00-11:00`]);
    const g = groups[0];
    assert.equal(g.windowLabel, '8:00 AM – 11:00 AM');
    assert.deepEqual(g.counts, { pending: 2, alternativeOffered: 0, confirmed: 1, activeRequests: 2, checkoutHolds: 0 });
    assert.deepEqual(g.revenue, { potentialCents: 40000, confirmedCents: 20000 }, 'potential and confirmed revenue are separate');
    assert.deepEqual(g.items.map((i) => i.status), ['pending', 'pending', 'confirmed']);
    assert.ok(!groups.flatMap((x) => x.items).some((i) => i.bookingId === 'CD1-GX'), 'cancelled bookings are not listed');
  });

  it('projects customer, services, class, location, price, approved duration and revenue per operational hour', () => {
    const [g] = G.groupBookingRequests([booking('CD1-P1', { vehicles: [{ cat: 'cars', pkgId: 'full', tierKey: 'suv2', addons: ['odor'] }] })], { doc, nowMs: NOW.getTime() });
    const i = g.items[0];
    assert.equal(i.customer.name, 'Test P1');
    assert.equal(i.services[0].package, 'Premium Detail');
    assert.ok(i.services[0].vehicleClass);
    assert.deepEqual(i.services[0].addons, ['odor']);
    assert.deepEqual(i.location, { zip: '07601', miles: 12 });
    assert.equal(i.priceCents, 20000);
    assert.equal(i.duration.status, 'incomplete', 'odor has no approved minutes');
    assert.equal(i.revenuePerOperationalHourCents, null, 'never estimated from an incomplete duration');
    const [g2] = G.groupBookingRequests([booking('CD1-P2')], { doc, nowMs: NOW.getTime() });
    const j = g2.items[0];
    assert.equal(j.duration.serviceMinutes, 90);
    assert.equal(j.duration.occupiedMinutes, 120);
    assert.equal(j.revenuePerOperationalHourCents, 10000, '$200 over 2 operational hours');
    assert.equal(j.actions.confirm, true);
    assert.equal(j.actions.availableInThisRelease, false);
    assert.equal(Object.prototype.hasOwnProperty.call(j.customer, 'phone'), false, 'list view carries no phone or email');
  });

  it('keeps an alternative offer in its original group, counted once, and preserves the original request', () => {
    const offered = booking('CD1-O1', {
      originalRequest: { date: DATE, startTime: '8:00 AM', arrivalWindow: '08:00-11:00', submittedAt: '2027-02-20T10:00:00.000Z' },
      alternativeOffer: { status: 'offered', date: NEXT, startTime: '10:00 AM', arrivalWindow: '10:00-13:00', expiresAt: '2027-03-02T15:00:00.000Z' },
    });
    const groups = G.groupBookingRequests([offered, offered, booking('CD1-O2')], { doc, nowMs: NOW.getTime() });
    assert.equal(groups.length, 1, 'no group is created for the offered date');
    const g = groups[0];
    assert.equal(g.items.length, 2, 'the same booking is never listed twice');
    const o = g.items.find((i) => i.bookingId === 'CD1-O1');
    assert.equal(o.status, 'alternative_offered');
    assert.deepEqual(o.alternativeOffer, { date: NEXT, startTime: '10:00 AM', arrivalWindow: '10:00-13:00', expiresAt: '2027-03-02T15:00:00.000Z' });
    assert.equal(o.originalRequest.source, 'recorded');
    assert.equal(o.originalRequest.startTime, '8:00 AM');
    assert.equal(o.actions.confirm, false, 'waits for the customer');
    assert.equal(o.actions.decline, true);
    assert.deepEqual(g.counts, { pending: 1, alternativeOffered: 1, confirmed: 0, activeRequests: 2, checkoutHolds: 0 });
    assert.equal(g.revenue.potentialCents, 40000);
    const expired = { ...offered, alternativeOffer: { ...offered.alternativeOffer, expiresAt: '2027-02-28T00:00:00.000Z' } };
    assert.equal(G.requestStatus(expired, NOW.getTime()), 'pending', 'an expired offer no longer counts as offered');
    assert.equal(G.originalRequestOf(booking('CD1-O3')).source, 'current');
  });

  it('sorts by submission time by default, and by value, revenue per hour or distance on request', () => {
    const items = G.groupBookingRequests([
      booking('CD1-S1', { createdAt: '2027-02-20T12:00:00.000Z', totalPrice: 150, travelFeeMiles: 5 }),
      booking('CD1-S2', { createdAt: '2027-02-20T08:00:00.000Z', totalPrice: 400, travelFeeMiles: null, vehicles: [{ cat: 'cars', pkgId: 'premium', tierKey: 'truck' }] }),
      booking('CD1-S3', { createdAt: '2027-02-20T10:00:00.000Z', totalPrice: 300, travelFeeMiles: 30 }),
    ], { doc, nowMs: NOW.getTime() })[0].items;
    assert.deepEqual(items.map((i) => i.bookingId), ['CD1-S2', 'CD1-S3', 'CD1-S1'], 'default: first submitted first — no value prioritization');
    const by = (k, d) => G.sortRequestItems(items, k, d).map((i) => i.bookingId);
    assert.deepEqual(by('value'), ['CD1-S2', 'CD1-S3', 'CD1-S1']);
    assert.deepEqual(by('value', 'asc'), ['CD1-S1', 'CD1-S3', 'CD1-S2']);
    assert.deepEqual(by('revenue_per_hour'), ['CD1-S3', 'CD1-S1', 'CD1-S2'], 'incomplete duration (no rate) sorts last');
    assert.deepEqual(by('distance'), ['CD1-S1', 'CD1-S3', 'CD1-S2'], 'unknown distance sorts last');
    assert.deepEqual(by('nonsense'), ['CD1-S2', 'CD1-S3', 'CD1-S1']);
  });

  it('reports the window limit and whether it is reached', () => {
    const [g] = G.groupBookingRequests([booking('CD1-L1'), booking('CD1-L2')], {
      doc,
      nowMs: NOW.getTime(),
      requestCapacity: () => ({ activeRequests: 3, limit: 3, limitSource: 'booking_policy' }),
    });
    assert.equal(g.requestLimit, 3);
    assert.equal(g.limitSource, 'booking_policy');
    assert.equal(g.counts.activeRequests, 3);
    assert.equal(g.counts.checkoutHolds, 1);
    assert.equal(g.atLimit, true);
  });
});

describe('loaders and admin actions', () => {
  let store;
  let bookings;
  beforeEach(() => {
    store = createCasMemoryStore();
    store.list = async ({ prefix = '' } = {}) => ({ blobs: [...store._data.keys()].filter((k) => k.startsWith(prefix)).map((key) => ({ key })) });
    bookings = new Map();
    CE.setCapacityStoreOverride(store);
    CE.setCapacityBookingReaderOverride(async (ids) => new Map(ids.filter((i) => bookings.has(i)).map((i) => [i, bookings.get(i)])));
  });
  afterEach(() => {
    CE.setCapacityStoreOverride(null);
    CE.setCapacityBookingReaderOverride(null);
    SD.setServiceDurationsStoreOverride(null);
  });
  async function seed(b, { cells = [b.preferredTime], state = 'booked' } = {}) {
    for (const slotTime of cells) await store.setJSON(SlotIndex.slotIndexKey({ slotDate: b.preferredDate, slotTime, state, expiresAtMs: 0, bookingId: b.id }), 1);
    bookings.set(b.id, b);
  }
  const deps = () => ({ doc: approvedDoc(), availabilityConfig: AVAIL, now: NOW, nowMs: NOW.getTime() });

  it('loads grouped requests for a date range from occupancy, counting each booking once', async () => {
    await seed(booking('CD1-R1'));
    await seed(booking('CD1-R2', { appointmentStatus: 'confirmed', vehicles: [{ cat: 'cars', pkgId: 'premium', tierKey: 'suv2' }] }), { cells: ['8:00 AM', '10:00 AM'] });
    await seed(booking('CD1-R3', { preferredDate: NEXT }));
    const r = await G.loadRequestGroups({ from: DATE, days: 2 }, deps());
    assert.equal(r.ok, true);
    assert.equal(r.contractVersion, 1);
    assert.equal(r.policyActive, false);
    assert.deepEqual(r.groups.map((g) => g.key), [`${DATE}|08:00-11:00`, `${NEXT}|08:00-11:00`]);
    assert.equal(r.groups[0].items.length, 2, 'a multi-cell confirmed booking is listed once');
    assert.equal(r.groups[0].limitSource, 'current_slot_capacity');
    assert.deepEqual(r.totals, { potentialCents: 40000, confirmedCents: 20000 });
  });

  it('fails the whole view when any read fails (no partial list)', async () => {
    await seed(booking('CD1-F1'));
    CE.setCapacityBookingReaderOverride(async () => { throw new Error('down'); });
    const r = await G.loadRequestGroups({ from: DATE, days: 3 }, deps());
    assert.deepEqual(r, { ok: false, error: 'occupancy_read_failed' });
  });

  it('loads the confirmed schedule without pending requests or booking ids', async () => {
    await seed(booking('CD1-C1', { appointmentStatus: 'confirmed', appointmentDurationMinutes: 90 }));
    await seed(booking('CD1-C2'));
    const r = await G.loadConfirmedSchedule({ date: DATE }, deps());
    assert.equal(r.ok, true);
    assert.equal(r.view, 'confirmed_schedule');
    assert.equal(r.confirmed.length, 1);
    assert.equal(r.pendingRequestsNotShown, 1);
    assert.ok(!JSON.stringify(r).includes('CD1-C1'), 'only masked references');
    assert.equal(r.confirmed[0].start, '8:00 AM');
    assert.equal(r.confirmed[0].occupiedEnd, '10:00 AM');
  });

  it('serves both views read-only through capacityAction and validates input', async () => {
    const sdStore = createCasMemoryStore();
    SD.setServiceDurationsStoreOverride(sdStore);
    await seed(booking('CD1-V1'));
    const before = [...store._data.keys()].sort();
    const avail = { loadAvailability: async () => ({ ok: true, config: AVAIL }), now: NOW, nowMs: NOW.getTime() };
    const groups = await CE.capacityAction('preview_request_groups', { from: DATE, days: 1, sort: 'value' }, avail);
    assert.equal(groups.statusCode, 200);
    assert.equal(groups.body.view.groups[0].sort, 'value');
    const sched = await CE.capacityAction('preview_confirmed_schedule', { date: DATE }, avail);
    assert.equal(sched.statusCode, 200);
    assert.equal((await CE.capacityAction('preview_confirmed_schedule', { date: 'nope' }, avail)).statusCode, 400);
    assert.deepEqual([...store._data.keys()].sort(), before, 'nothing written');
    assert.equal(sdStore._data.size, 0, 'no configuration created');
  });

  it('requires an admin session and trusted origin through the real ops-settings handler', async () => {
    const security = require('../netlify/lib/tech-security');
    const original = security.verifyAdminKey;
    const load = (auth) => {
      security.verifyAdminKey = async () => auth;
      delete require.cache[require.resolve('../netlify/functions/ops-settings')];
      return require('../netlify/functions/ops-settings').handler;
    };
    const post = (h, body, headers) => h({ httpMethod: 'POST', headers, body: JSON.stringify(body) }).then((r) => r.statusCode);
    try {
      for (const action of ['preview_request_groups', 'preview_confirmed_schedule']) {
        assert.equal(await post(load({ ok: false }), { action, from: DATE, date: DATE }, { origin: 'https://cardetail1.com', 'x-admin-key': 't' }), 401);
        assert.equal(await post(load({ ok: true, username: 'o' }), { action, from: DATE, date: DATE }, { origin: 'https://evil.example', 'x-admin-key': 't' }), 403);
      }
    } finally { security.verifyAdminKey = original; }
  });

  it('shows the approved booking policy as not active, next to the limit in force', async () => {
    await seed(booking('CD1-AP'));
    const r = await G.loadRequestGroups({ from: DATE, days: 1 }, { ...deps(), approvedPolicy: { maxRequestsPerWindow: 5, approvalVersion: 2 } });
    assert.deepEqual(r.approvedPolicy, { maxRequestsPerWindow: 5, approvalVersion: 2, active: false });
    assert.equal(r.groups[0].requestLimit, 1, 'the limit in force stays the current slot capacity');
    assert.equal(r.groups[0].limitSource, 'current_slot_capacity');
    assert.equal((await G.loadRequestGroups({ from: DATE, days: 1 }, deps())).approvedPolicy, null);
  });

  it('declares the view contract for the QuickOps UI phase', () => {
    assert.deepEqual(G.VIEWS, ['grouped_requests', 'confirmed_schedule']);
    assert.equal(G.VIEW_PREFERENCE_KEY, 'cd1.quickops.view');
    assert.deepEqual(G.SORT_KEYS, ['submitted', 'value', 'revenue_per_hour', 'distance']);
    assert.equal(G.DEFAULT_SORT, 'submitted');
  });
});
