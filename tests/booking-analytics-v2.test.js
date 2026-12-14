'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.join(__dirname, '..');
const VERSION = 'booking-funnel-v2-2026-12-13';
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const { validateEventPayload } = require('../netlify/lib/revenue-event-schema');
const { computeIntentScore } = require('../netlify/lib/revenue-scoring');
const { buildCorrectedBookingFunnel } = require('../netlify/lib/revops-dashboard');

function storage() {
  const data = new Map();
  return {
    getItem(key) { return data.has(key) ? data.get(key) : null; },
    setItem(key, value) { data.set(key, String(value)); },
    removeItem(key) { data.delete(key); },
  };
}

function loadBookingHooks() {
  const events = [];
  const window = {
    document: { readyState: 'complete', addEventListener() {} },
    sessionStorage: storage(),
    ST: { cat: 'cars', vehicles: [] },
    crypto: { randomUUID: () => '11111111-2222-4333-8444-555555555555' },
    Cardetail1Revenue: {
      track(event, properties) { events.push({ event, properties }); },
    },
    bkGoTo() {},
    openBooking(category) {
      this.ST.cat = category;
      this.bkGoTo(1);
    },
    selectPkg(id) { this.ST.pkgId = id; },
    setTimeout() { return 0; },
    Date,
    Math,
    JSON,
    Object,
    Array,
    String,
    Number,
    Boolean,
    Error,
    isFinite,
  };
  window.window = window;
  window.globalThis = window;
  vm.runInContext(read('assets/revops-booking-hooks.js'), vm.createContext(window));
  return { window, events };
}

test('booking funnel v2 deduplicates stage reach but retains legitimate action retries', () => {
  const { window, events } = loadBookingHooks();
  window.openBooking('cars');
  [2, 3, 4, 3, 4, 5, 4].forEach((step) => window.bkGoTo(step));

  window.ST.vehicles = [{}, {}];
  window.CD1BookingAnalyticsV2.trackVehicleSelected();
  window.CD1BookingAnalyticsV2.trackVehicleSelected();
  window.CD1BookingAnalyticsV2.trackContactSubmitted();
  window.CD1BookingAnalyticsV2.trackContactSubmitted();

  const stageEvents = events.filter((event) => event.event === 'booking_stage_viewed');
  assert.deepEqual(stageEvents.map((event) => event.properties.booking_stage), [
    'category', 'package', 'vehicle', 'info', 'review',
  ]);
  assert.equal(events.filter((event) => event.event === 'booking_vehicle_selected').length, 2);
  assert.equal(events.filter((event) => event.event === 'booking_contact_submitted').length, 2);
  assert.equal(events.filter((event) => event.event === 'booking_started').length, 1);
  assert.ok(events.every((event) => event.properties.event_definition_version === VERSION));
  assert.equal(new Set(events.map((event) => event.properties.booking_session_id)).size, 1);
  assert.equal(events.some((event) => [
    'package_view', 'vehicle_added', 'contact_captured', 'payment_step_viewed',
  ].includes(event.event)), false);
});

test('corrected dashboard counts unique stage reach and keeps retry totals separate', () => {
  const prop = (session, extra = {}) => ({
    booking_session_id: session,
    event_definition_version: VERSION,
    ...extra,
  });
  const events = [
    { event: 'booking_stage_viewed', properties: prop('bks_session-one', { booking_stage: 'category' }) },
    { event: 'booking_stage_viewed', properties: prop('bks_session-one', { booking_stage: 'category' }) },
    { event: 'booking_stage_viewed', properties: prop('bks_session-two', { booking_stage: 'category' }) },
    { event: 'booking_stage_viewed', properties: prop('bks_session-one', { booking_stage: 'package' }) },
    { event: 'booking_vehicle_selected', properties: prop('bks_session-one') },
    { event: 'booking_vehicle_selected', properties: prop('bks_session-one') },
    { event: 'booking_contact_submitted', properties: prop('bks_session-one') },
    { event: 'booking_contact_submitted', properties: prop('bks_session-one') },
    { event: 'booking_validation_failed', properties: prop('bks_session-one', { field_name: 'email' }) },
    { event: 'booking_validation_failed', properties: prop('bks_session-one', { field_name: 'email' }) },
    { event: 'booking_submitted', properties: prop('bks_session-one') },
    { event: 'booking_stage_viewed', properties: { booking_session_id: 'bks_legacy', booking_stage: 'category' } },
  ];

  const funnel = buildCorrectedBookingFunnel(events);
  assert.deepEqual(funnel.steps.map((step) => step.step), ['category', 'package', 'vehicle', 'info', 'review']);
  assert.equal(funnel.stageReaches.category, 2);
  assert.equal(funnel.stageReaches.package, 1);
  assert.equal(funnel.vehicleSelections, 2);
  assert.equal(funnel.vehicleSelectionSessions, 1);
  assert.equal(funnel.contactSubmissions, 2);
  assert.equal(funnel.contactSubmissionSessions, 1);
  assert.equal(funnel.validationFailures, 2);
  assert.equal(funnel.bookingSubmissions, 1);
});

test('navigation and repeated actions cannot inflate intent scores', () => {
  const events = [
    'booking_stage_viewed', 'booking_stage_viewed', 'booking_step_viewed',
    'package_view', 'vehicle_added', 'contact_captured', 'payment_step_viewed',
    'booking_started', 'booking_vehicle_selected', 'booking_vehicle_selected',
    'booking_contact_submitted', 'booking_contact_submitted',
  ].map((event) => ({ event }));
  assert.equal(computeIntentScore(events), 65);

  const client = { window: null, globalThis: null };
  client.window = client;
  client.globalThis = client;
  vm.runInContext(read('assets/lead-score.js'), vm.createContext(client));
  assert.equal(client.Cardetail1LeadScore.computeIntentScore(events), 65);
});

test('booking analytics payload strips PII and only accepts safe validation fields', () => {
  const safe = validateEventPayload({
    event: 'booking_validation_failed',
    event_id: 'evt-safe-1',
    anonymous_session_id: 'anon-safe-1',
    properties: {
      booking_session_id: 'bks_session-safe',
      event_definition_version: VERSION,
      booking_stage: 'info',
      field_name: 'email',
      email: 'customer@example.com',
      phone: '2015550100',
      first_name: 'Customer',
      address: '1 Main St',
    },
  });
  assert.equal(safe.ok, true);
  assert.equal(safe.properties.field_name, 'email');
  for (const key of ['email', 'phone', 'first_name', 'address']) {
    assert.equal(Object.hasOwn(safe.properties, key), false, key);
  }

  const unsafe = validateEventPayload({
    event: 'booking_validation_failed',
    event_id: 'evt-unsafe-1',
    anonymous_session_id: 'anon-unsafe-1',
    properties: {
      booking_session_id: 'bks_session-safe',
      event_definition_version: VERSION,
      booking_stage: 'info',
      field_name: 'customer@example.com',
    },
  });
  assert.equal(unsafe.ok, true);
  assert.equal(Object.hasOwn(unsafe.properties, 'field_name'), false);
});
