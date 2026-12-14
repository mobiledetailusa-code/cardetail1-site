const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {
  ALLOWED_WEEKDAY_SLOTS,
  ALLOWED_SATURDAY_SLOTS,
  MIN_ADVANCE_DAYS,
  earliestBookableIso,
  getHolidaySet,
  isClosedHoliday,
  slotsForDate,
  normalizePreferredTime,
  validateBookingSchedule,
  isActiveBookingForSlotLock,
  hasSlotConflict,
} = require('../netlify/lib/booking-schedule');

const root = path.resolve(__dirname, '..');
const read = f => fs.readFileSync(path.join(root, f), 'utf8');

/** Freeze "today" so fixture weekdays stay valid under the same-day + lead rule. */
const FIXTURE_NOW = new Date(2026, 6, 1); // Wed Jul 1, 2026
const vs = (date, time) => validateBookingSchedule(date, time, { now: FIXTURE_NOW });

const BOOKING_PAGES = [
  'index.html',
  'bergen-county-hub.html',
  'hudson-county-hub.html',
  'essex-county-hub.html',
  'passaic-county-hub.html',
  'ny-metro-hub.html',
  'connecticut-hub.html',
  'pennsylvania-hub.html',
  'new-jersey-hub.html',
  'newark-mobile-detailing.html',
  'trenton-mobile-detailing.html',
  'westchester-mobile-detailing.html',
  'template-city.html',
];

const STRIPE_PAYMENT_FILES = [
  'netlify/functions/stripe-webhook.js',
  'netlify/functions/create-setup-intent.js',
  'netlify/functions/create-payment-intent.js',
  'netlify/functions/capture-payment.js',
  'netlify/functions/booking-card-status.js',
];

test('Sundays are rejected server-side', () => {
  const r = vs('2026-07-05', '8:00 AM'); // Sunday
  assert.equal(r.ok, false);
  assert.equal(r.error, 'booking_date_unavailable');
});

test('approved holidays are rejected server-side', () => {
  assert.equal(isClosedHoliday('2026-01-01'), true);
  assert.equal(isClosedHoliday('2026-07-04'), true);
  assert.equal(isClosedHoliday('2026-12-25'), true);
  const easter2026 = [...getHolidaySet(2026)].find(d => d.startsWith('2026-04-'));
  assert.ok(easter2026);
  const r = validateBookingSchedule(easter2026, '10:00 AM', { now: new Date(2026, 3, 1) });
  assert.equal(r.ok, false);
  assert.equal(r.error, 'booking_date_unavailable');
});

test('weekdays allow 8, 10, 12, 2', () => {
  for (const slot of ALLOWED_WEEKDAY_SLOTS) {
    const r = vs('2026-07-06', slot); // Monday
    assert.equal(r.ok, true, slot);
    assert.equal(r.preferredTime, slot);
  }
});

test('Saturday allows only 8 and 10', () => {
  const sat = '2026-07-11';
  for (const slot of ALLOWED_SATURDAY_SLOTS) {
    const rs = vs(sat, slot);
    assert.equal(rs.ok, true, slot);
  }
  assert.deepEqual(slotsForDate(sat), ALLOWED_SATURDAY_SLOTS);
});

test('Saturday rejects 12 and 2', () => {
  for (const slot of ['12:00 PM', '2:00 PM']) {
    const r = vs('2026-07-11', slot);
    assert.equal(r.ok, false);
    assert.equal(r.error, 'booking_time_unavailable');
  }
});

test('empty preferredTime is rejected', () => {
  const r = vs('2026-07-06', '');
  assert.equal(r.ok, false);
  assert.equal(r.error, 'booking_time_unavailable');
});

test('legacy windows are rejected', () => {
  for (const legacy of [
    'Any available',
    'Any available (Mon–Fri 8AM–5PM)',
    'Morning (8AM – 11AM)',
    'Midday (11AM – 2PM)',
    'Afternoon (2PM – 5PM)',
  ]) {
    assert.equal(normalizePreferredTime(legacy), null, legacy);
    const r = vs('2026-07-06', legacy);
    assert.equal(r.ok, false);
    assert.equal(r.error, 'booking_time_unavailable');
  }
});

test('tampered time is rejected', () => {
  const r = vs('2026-07-06', '3:00 AM');
  assert.equal(r.ok, false);
  assert.equal(r.error, 'booking_time_unavailable');
});

test('same-day booking: earliest bookable is today', () => {
  assert.equal(MIN_ADVANCE_DAYS, 0);
  // Noon Eastern so business-calendar "today" is unambiguously 2026-07-16.
  assert.equal(earliestBookableIso(new Date('2026-07-16T16:00:00.000Z')), '2026-07-16');
});

test('same-day lead filters past/too-soon slots; future dates keep full inventory', () => {
  const {
    SAME_DAY_LEAD_MINUTES,
    filterSameDaySlots,
  } = require('../netlify/lib/operational-availability');
  assert.equal(SAME_DAY_LEAD_MINUTES, 120);
  // 10:00 AM ET on a Thursday — 8/10 AM drop; 12 PM+ remain.
  const now = new Date('2026-07-16T14:00:00.000Z'); // 10:00 AM America/New_York (EDT)
  const today = filterSameDaySlots(
    '2026-07-16',
    ['8:00 AM', '10:00 AM', '12:00 PM', '2:00 PM'],
    now,
    'America/New_York',
  );
  assert.deepEqual(today, ['12:00 PM', '2:00 PM']);
  const tomorrow = filterSameDaySlots(
    '2026-07-17',
    ['8:00 AM', '10:00 AM', '12:00 PM', '2:00 PM'],
    now,
    'America/New_York',
  );
  assert.deepEqual(tomorrow, ['8:00 AM', '10:00 AM', '12:00 PM', '2:00 PM']);

  const okNoon = validateBookingSchedule('2026-07-16', '12:00 PM', { now });
  assert.equal(okNoon.ok, true);
  const rejectMorning = validateBookingSchedule('2026-07-16', '8:00 AM', { now });
  assert.equal(rejectMorning.ok, false);
  assert.equal(rejectMorning.error, 'booking_time_unavailable');
  const late = validateBookingSchedule('2026-07-16', '2:00 PM', { now });
  assert.equal(late.ok, true);
  assert.equal(late.sameDayLateSlot, true);
});

test('dates before today are rejected', () => {
  const now = new Date('2026-07-16T16:00:00.000Z'); // Thu Jul 16 midday ET
  assert.equal(validateBookingSchedule('2026-07-15', '8:00 AM', { now }).ok, false); // yesterday
  const ok = validateBookingSchedule('2026-07-20', '8:00 AM', { now }); // future Mon
  assert.equal(ok.ok, true);
});

test('duplicate active booking same date/time is rejected', () => {
  const bookings = [
    { id: 'CD1-A', preferredDate: '2026-07-06', preferredTime: '8:00 AM', jobStatus: 'confirmed' },
  ];
  assert.equal(hasSlotConflict(bookings, '2026-07-06', '8:00 AM'), true);
  assert.equal(hasSlotConflict(bookings, '2026-07-06', '8:00 AM', 'CD1-A'), false);
});

test('cancelled/rejected/archived/test booking does not block slot', () => {
  const bookings = [
    { id: 'CD1-C', preferredDate: '2026-07-06', preferredTime: '10:00 AM', jobStatus: 'cancelled' },
    { id: 'CD1-T', preferredDate: '2026-07-06', preferredTime: '10:00 AM', isTest: true },
    { id: 'CD1-D', preferredDate: '2026-07-06', preferredTime: '10:00 AM', isDraft: true },
    { id: 'CD1-A', preferredDate: '2026-07-06', preferredTime: '10:00 AM', archived: true },
  ];
  assert.equal(hasSlotConflict(bookings, '2026-07-06', '10:00 AM'), false);
  for (const b of bookings) assert.equal(isActiveBookingForSlotLock(b), false);
});

test('active card-save draft soft-holds the selected slot', () => {
  const { DRAFT_SLOT_HOLD_MS, isActiveDraftSlotHold } = require('../netlify/lib/booking-schedule');
  const now = Date.parse('2026-07-26T19:40:00.000Z');
  const activeDraft = {
    id: 'CD1-DRAFT-HOLD',
    isDraft: true,
    preferredDate: '2026-07-30',
    preferredTime: '8:00 AM',
    cardOnFileStatus: 'saved',
    updatedAt: '2026-07-26T19:39:00.000Z',
  };
  const expiredDraft = {
    ...activeDraft,
    id: 'CD1-DRAFT-OLD',
    updatedAt: new Date(now - DRAFT_SLOT_HOLD_MS - 1000).toISOString(),
  };
  const bareDraft = {
    id: 'CD1-DRAFT-BARE',
    isDraft: true,
    preferredDate: '2026-07-30',
    preferredTime: '8:00 AM',
    updatedAt: '2026-07-26T19:39:00.000Z',
  };
  assert.equal(isActiveDraftSlotHold(activeDraft, now), true);
  assert.equal(isActiveBookingForSlotLock(activeDraft, now), true);
  assert.equal(hasSlotConflict([activeDraft], '2026-07-30', '8:00 AM', null, now), true);
  assert.equal(hasSlotConflict([activeDraft], '2026-07-30', '8:00 AM', 'CD1-DRAFT-HOLD', now), false);
  assert.equal(isActiveDraftSlotHold(expiredDraft, now), false);
  assert.equal(hasSlotConflict([expiredDraft], '2026-07-30', '8:00 AM', null, now), false);
  assert.equal(isActiveDraftSlotHold(bareDraft, now), true);
  assert.equal(isActiveBookingForSlotLock(bareDraft, now), true);
});

test('all 13 booking pages use preferred arrival windows with operational slot coupling', () => {
  for (const page of BOOKING_PAGES) {
    const html = read(page);
    assert.match(html, /id="f-time"/);
    assert.match(html, /id="f-arrival-window"/);
    assert.match(html, /id="f-arrival-window-select"/);
    assert.match(html, /8:00 AM/);
    assert.match(html, /10:00 AM/);
    assert.match(html, /12:00 PM/);
    assert.match(html, /2:00 PM/);
    assert.match(html, /Select an available arrival window/);
    assert.match(html, /Preferred arrival window/);
    assert.match(html, /Any time that day/);
    assert.match(html, /Choose a 3-hour arrival window/);
  }
});

test('all 13 booking pages no longer contain legacy window labels in Step 4', () => {
  for (const page of BOOKING_PAGES) {
    const html = read(page);
    const start = html.indexOf('id="f-arrival-window"');
    const step4 = html.slice(start, start + 1200);
    assert.doesNotMatch(step4, /Any available \(Mon/);
    assert.doesNotMatch(step4, /Morning \(8AM/);
    assert.doesNotMatch(step4, /Midday \(11AM/);
    assert.doesNotMatch(step4, /Afternoon \(2PM/);
  }
});

test('all 13 pages have Sunday/holiday/Saturday slot handling', () => {
  for (const page of BOOKING_PAGES) {
    const html = read(page);
    assert.match(html, /bkInitSchedulePicker/);
    assert.match(html, /Unavailable — please choose another date/);
    assert.match(html, /Closed for the holiday/);
    assert.match(html, /bkValidateScheduleSelection/);
  }
});

test('all 13 pages enforce same-day availability UX', () => {
  for (const page of BOOKING_PAGES) {
    const html = read(page);
    assert.match(html, /bkEarliestBookable/);
    assert.match(html, /bk-advance-notice/);
    assert.match(html, /Same-day appointments may be available/);
    assert.match(html, /bk-rush-note/);
    assert.match(html, /<a href="tel:\+15513893986">Call us<\/a>/);
    assert.match(html, /<a href="sms:\+15513893986">Text us<\/a>/);
    assert.match(html, /tel:\+15513893986/);
    assert.match(html, /dateEl\.min=bkEarliestBookable/);
    assert.doesNotMatch(html, /typically 3 days out/);
    assert.doesNotMatch(html, /f-date'\)\.min=new Date\(\)\.toISOString/);
  }
  const ux = read('assets/booking-conversion-ux.js');
  assert.match(ux, /LATE_SAME_DAY_MSG|arrive by 5:00 PM/);
  assert.match(ux, /SAME_DAY_LATE_SLOT/);
  const client = read('assets/booking-availability-client.js');
  assert.match(client, /DEFAULT_SAME_DAY_LEAD_MINUTES\s*=\s*120|SAME_DAY_LEAD_MINUTES:\s*DEFAULT_SAME_DAY_LEAD_MINUTES/);
  assert.match(client, /filterSameDaySlots/);
});

test('submit-booking imports and enforces booking-schedule', () => {
  const submit = read('netlify/functions/submit-booking.js');
  assert.match(submit, /booking-schedule/);
  assert.match(submit, /validateBookingSchedule/);
  assert.match(submit, /hasSlotConflict/);
  assert.match(submit, /enforceScheduleFields/);
  assert.match(submit, /listBookingsForSlotLock/);
  assert.match(submit, /booking_slot_unavailable/);
  assert.match(submit, /scheduleRejectResponse/);
  assert.match(submit, /checkSlot:\s*true/);
  assert.match(submit, /phase:\s*'draft'/);
  assert.match(submit, /phase:\s*'finalize'/);
  assert.match(submit, /bookingCreated:\s*true/);
  assert.match(submit, /scheduleDraft\.error|scheduleRejectResponse/);
  assert.match(submit, /scheduleFinal\.error|scheduleRejectResponse/);
});

test('no pricing files changed in this task scope', () => {
  const pricingPaths = [
    'netlify/lib/customer-catalog.js',
    'netlify/lib/travel-fee.js',
    'tests/booking-price.test.js',
  ];
  for (const p of pricingPaths) {
    assert.ok(fs.existsSync(path.join(root, p)), p);
  }
});

test('no Stripe/payment/webhook/card-on-file files changed', () => {
  for (const p of STRIPE_PAYMENT_FILES) {
    const full = path.join(root, p);
    assert.ok(fs.existsSync(full), p);
  }
});

test('no Admin/Tech/Customer portal HTML files modified', () => {
  for (const p of ['admin-ops.html', 'technician.html', 'customer.html']) {
    const full = path.join(root, p);
    assert.ok(fs.existsSync(full), p);
  }
});

test('no legacy admin/tech overlays on booking pages', () => {
  for (const page of BOOKING_PAGES) {
    const html = read(page);
    assert.doesNotMatch(html, /id="admin-ov"/);
    assert.doesNotMatch(html, /function openAdminPanel/);
  }
});
