'use strict';

/**
 * Service Duration & Capacity Engine V1 — duration resolution, single-team
 * intervals, occupancy, atomic reservation, gate and isolation.
 *
 * Storage concurrency runs against an in-memory CAS store with real
 * onlyIfNew / onlyIfMatch semantics. The cross-instance lock runs against
 * real PostgreSQL when DATABASE_URL points at a local / CI database.
 */

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { createCasMemoryStore } = require('./helpers/cas-memory-store');
const SD = require('../netlify/lib/service-durations');
const CE = require('../netlify/lib/capacity-engine');
const SlotIndex = require('../netlify/lib/slot-index');
const Schedule = require('../netlify/lib/booking-schedule');
const Ceramic = require('../netlify/lib/ceramic-coating');
const { PRICING } = require('../netlify/lib/booking-price-catalog');

const ROOT = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

const PACKAGES = ['wash', 'maint', 'interior', 'full', 'refresh', 'premium', 'ceramic_1yr', 'ceramic_3yr'];
const CLASSES = ['small', 'suv2', 'suv3', 'compact_van', 'midsize_van', 'full_size_van', 'full_size_van_passenger', 'truck'];
const WEEKDAY = '2027-03-10'; // Wednesday: 8:00, 10:00, 12:00 PM, 2:00 PM
const OPEN_SUNDAY = '2027-03-14';
const PLAIN_SUNDAY = '2027-03-21';
const CHRISTMAS = '2026-12-25';
const AVAIL = {
  version: 1,
  businessTimezone: 'America/New_York',
  weekendMode: 'legacy',
  supervisedEffectiveDate: null,
  dateOverrides: { [OPEN_SUNDAY]: { enabled: true, capacity: 1, arrivalWindows: ['8:00 AM', '10:00 AM', '12:00 PM'] } },
};
const NOW = new Date('2027-03-01T15:00:00.000Z');

/* ------------------------------------------------------------- fixtures */

function packageMinutes(p, c) {
  return 60 + PACKAGES.indexOf(p) * 30 + CLASSES.indexOf(c) * 5;
}

function fullSet(over = {}) {
  const set = SD.emptyDurationSet();
  for (const p of Object.keys(set.packages)) for (const c of Object.keys(set.packages[p])) set.packages[p][c] = packageMinutes(p, c);
  for (const id of Object.keys(set.addons)) set.addons[id] = { ...set.addons[id], mode: 'flat', minutes: 20, parallel: false };
  Object.assign(set.capacity, {
    simultaneousTeams: 1,
    maxDailyJobs: null,
    maxDailyServiceMinutes: null,
    travelBufferMinutes: 15,
    prepCleanupMinutes: 15,
    workdayStart: '08:00',
    workdayEnd: '17:00',
    parallelAddons: 'per_addon',
    multiVehicle: 'sequential',
  });
  if (over.capacity) Object.assign(set.capacity, over.capacity);
  return set;
}

function docWith(approvedSet, draftSet = null, version = 1) {
  const doc = SD.emptyDocument();
  if (draftSet) doc.draft = draftSet;
  doc.approved = approvedSet ? { ...approvedSet, approvalVersion: version, approvedAt: '2027-01-01T00:00:00.000Z', approvedBy: 'owner-test' } : null;
  return doc;
}

function car(pkgId, tierKey, addons = []) {
  return { cat: 'cars', pkgId, tierKey, addons };
}

/** CAS memory store + list(prefix) + set(), the surface slot-index and the engine use. */
function listableStore() {
  const s = createCasMemoryStore();
  s.list = async ({ prefix = '' } = {}) => ({ blobs: [...s._data.keys()].filter((k) => k.startsWith(prefix)).sort().map((key) => ({ key })) });
  s.set = async (key, value, opts = {}) => {
    if (opts.onlyIfNew && s._data.has(key)) return { modified: false };
    s._data.set(key, { value: typeof value === 'string' ? value : JSON.stringify(value), etag: `e-${Math.random()}` });
    return { modified: true };
  };
  return s;
}

function ownKeys(store, id) {
  return [...store._data.keys()].filter((k) => k.endsWith(`/${id}`) && !k.startsWith(CE.RECORD_PREFIX));
}

let store;
let bookings;
beforeEach(() => {
  store = listableStore();
  bookings = new Map();
  CE.setCapacityStoreOverride(store);
  CE.setCapacityBookingReaderOverride(async (ids) => {
    const out = new Map();
    for (const id of ids) if (bookings.has(id)) out.set(id, bookings.get(id));
    return out;
  });
  SlotIndex.setSlotIndexStoreOverride(store);
});
afterEach(() => {
  CE.setCapacityStoreOverride(null);
  CE.setCapacityBookingReaderOverride(null);
  SlotIndex.setSlotIndexStoreOverride(null);
  SD.setServiceDurationsStoreOverride(null);
});

/** Seed an existing booking the way the live flow leaves it: index keys (+ record). */
async function seedBooking(id, { date = WEEKDAY, time, cells, state = 'booked', expiresAtMs = 0, record = null, durationMinutes = null, status = state === 'draft' ? 'draft' : 'confirmed', extra = {} }) {
  for (const slotTime of cells || [time]) {
    await store.setJSON(SlotIndex.slotIndexKey({ slotDate: date, slotTime, state, expiresAtMs, bookingId: id }), 1);
  }
  if (record) await store.setJSON(CE.recordKey(date, id), { bookingId: id, ...record });
  bookings.set(id, {
    id,
    preferredDate: date,
    preferredTime: time,
    ...(status === 'draft' ? { isDraft: true, kind: 'draft' } : { appointmentStatus: status }),
    ...(durationMinutes ? { appointmentDurationMinutes: durationMinutes } : {}),
    ...extra,
  });
}

const plan = (input, doc = docWith(fullSet()), extra = {}) => CE.planBookingCapacity(input, { doc, availabilityConfig: AVAIL, now: NOW, nowMs: NOW.getTime(), ...extra });

/* ----------------------------------------------------------------- gate */

describe('activation gate', () => {
  it('is off by default, refuses enforce, and accepts only evaluate', () => {
    assert.deepEqual(CE.capacityEngineMode({}), { mode: 'off', enforcement: false, reason: null });
    assert.equal(CE.capacityEngineMode({ CD1_CAPACITY_ENGINE_MODE: 'evaluate' }).mode, 'evaluate');
    for (const v of ['enforce', 'on', 'true', '1']) {
      const m = CE.capacityEngineMode({ CD1_CAPACITY_ENGINE_MODE: v });
      assert.equal(m.mode, 'off');
      assert.equal(m.enforcement, false);
      assert.equal(m.reason, 'enforcement_not_available_in_this_release');
    }
    assert.equal(CE.ENFORCEMENT_AVAILABLE, false);
    assert.equal(CE.isCapacityEnforcementActive(), false);
  });

  it('approving durations does not activate the engine or #437 enforcement', async () => {
    const sdStore = createCasMemoryStore();
    SD.setServiceDurationsStoreOverride(sdStore);
    const act = (a, b = {}) => SD.serviceDurationsAction(a, b, 'owner-test', { loadOpts: { sleep: async () => {} } });
    const draft = fullSet();
    const pv = await act('preview_service_durations_draft', { draft, expectedRevision: 0 });
    await act('save_service_durations_draft', { draft, expectedRevision: 0, previewHash: pv.body.preview.previewHash });
    const ap = await act('preview_service_durations_approval', { expectedRevision: 1 });
    const done = await act('approve_service_durations', { expectedRevision: 1, previewHash: ap.body.preview.previewHash, confirmApproval: true, acknowledgement: SD.APPROVAL_ACKNOWLEDGEMENT });
    assert.equal(done.statusCode, 200);
    assert.equal(CE.isCapacityEnforcementActive(), false);
    assert.equal(SD.isDurationEnforcementActive(), false);
    assert.equal(CE.capacityEngineMode(process.env).enforcement, false);
  });

  it('never reads the historical autoConfirmAppointments flag and never writes bookings', () => {
    const code = read('netlify/lib/capacity-engine.js').replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
    assert.doesNotMatch(code, /autoConfirmAppointments|getOpsSettings|SETTINGS_KEY/);
    assert.doesNotMatch(code, /patchBooking|bookingStore\(|BOOKINGS_STORE|saveOperationalAvailability|saveServiceDurations/);
  });
});

/* ------------------------------------------------------- duration resolver */

describe('duration resolver', () => {
  it('covers every package × vehicle class with the right source', () => {
    const doc = docWith(fullSet());
    for (const p of PACKAGES) {
      for (const c of CLASSES) {
        const r = CE.resolveOperationalDuration(doc, { vehicles: [car(p, c)] });
        if (p.startsWith('ceramic')) {
          if (c === 'full_size_van') {
            assert.equal(r.status, 'incomplete', `${p}/${c}`);
            assert.ok(r.missing.some((m) => m.reason === 'not_applicable'));
          } else {
            assert.equal(r.vehicles[0].source, 'existing_ceramic_policy', `${p}/${c}`);
            assert.equal(r.serviceMinutes, Ceramic.durationForVehicle(car(p, c)).minutes, 'ceramic minutes unchanged');
            assert.equal(r.autoConfirmEligible, false, 'existing ceramic policy is not owner-approved');
          }
          continue;
        }
        assert.equal(r.status, 'complete', `${p}/${c}`);
        assert.equal(r.durationSource, 'owner_approved');
        assert.equal(r.serviceMinutes, packageMinutes(p, c));
        assert.equal(r.occupiedMinutes, packageMinutes(p, c) + 30);
        assert.equal(r.autoConfirmEligible, true);
      }
    }
  });

  it('never uses draft values and never invents a missing value', () => {
    const draft = fullSet();
    const approved = fullSet();
    approved.packages.full.suv2 = null;
    draft.packages.wash.small = 999;
    const doc = docWith(approved, draft);
    const r = CE.resolveOperationalDuration(doc, { vehicles: [car('full', 'suv2')] });
    assert.equal(r.status, 'incomplete');
    assert.equal(r.serviceMinutes, null);
    assert.equal(r.occupiedMinutes, null);
    assert.deepEqual(r.missing, [{ path: 'packages.full.suv2', reason: 'not_approved' }]);
    assert.equal(r.autoConfirmEligible, false);
    assert.equal(CE.resolveOperationalDuration(doc, { vehicles: [car('wash', 'small')] }).serviceMinutes, packageMinutes('wash', 'small'), 'approved, not draft');
    const draftOnly = docWith(null, fullSet());
    const d = CE.resolveOperationalDuration(draftOnly, { vehicles: [car('wash', 'small')] });
    assert.equal(d.status, 'incomplete');
    assert.ok(d.missing.some((m) => m.reason === 'no_approved_configuration'));
  });

  it('partial approval: approved cells resolve, missing ones stay missing', () => {
    const set = SD.emptyDurationSet();
    set.packages.wash.small = 75;
    Object.assign(set.capacity, fullSet().capacity);
    const doc = docWith(set);
    assert.equal(CE.resolveOperationalDuration(doc, { vehicles: [car('wash', 'small')] }).serviceMinutes, 75);
    const miss = CE.resolveOperationalDuration(doc, { vehicles: [car('wash', 'suv2')] });
    assert.equal(miss.status, 'incomplete');
    const addon = CE.resolveOperationalDuration(doc, { vehicles: [car('wash', 'small', [{ id: 'odor' }])] });
    assert.equal(addon.status, 'incomplete');
    assert.deepEqual(addon.missing, [{ path: 'addons.odor', reason: 'not_approved' }]);
  });

  it('applies add-on quantities only to per-unit add-ons', () => {
    const perUnit = PRICING.cars.addons.find((a) => a.qty);
    const flat = PRICING.cars.addons.find((a) => !a.qty);
    assert.ok(perUnit && flat, 'catalog has per-unit and flat add-ons');
    const doc = docWith(fullSet());
    const r = CE.resolveOperationalDuration(doc, { vehicles: [car('wash', 'small', [{ id: perUnit.id, qty: 3 }, { id: flat.id, qty: 5 }])] });
    assert.equal(r.serviceMinutes, packageMinutes('wash', 'small') + 60 + 20);
    const capped = CE.resolveOperationalDuration(doc, { vehicles: [car('wash', 'small', [{ id: perUnit.id, qty: 500 }])] });
    assert.equal(capped.serviceMinutes, packageMinutes('wash', 'small') + 20 * 20, 'quantity is capped at 20');
  });

  it('reduces duration only for explicitly approved parallel add-ons under the per_addon policy', () => {
    const base = packageMinutes('full', 'small');
    const cases = [
      { parallel: true, policy: 'per_addon', expect: base },
      { parallel: true, policy: 'never', expect: base + 20 },
      { parallel: true, policy: null, expect: base + 20 },
      { parallel: null, policy: 'per_addon', expect: base + 20 },
      { parallel: false, policy: 'per_addon', expect: base + 20 },
    ];
    for (const c of cases) {
      const set = fullSet({ capacity: { parallelAddons: c.policy } });
      set.addons.odor.parallel = c.parallel;
      const r = CE.resolveOperationalDuration(docWith(set), { vehicles: [car('full', 'small', [{ id: 'odor' }])] });
      assert.equal(r.serviceMinutes, c.expect, JSON.stringify(c));
    }
    const draft = fullSet();
    draft.addons.odor.parallel = true;
    const approved = fullSet();
    approved.addons.odor.parallel = null;
    const r = CE.resolveOperationalDuration(docWith(approved, draft), { vehicles: [car('full', 'small', [{ id: 'odor' }])] });
    assert.equal(r.serviceMinutes, base + 20, 'a parallel flag only in the draft never reduces duration');
  });

  it('handles multiple vehicles sequentially for one team', () => {
    const doc = docWith(fullSet());
    const two = CE.resolveOperationalDuration(doc, { vehicles: [car('wash', 'small'), car('full', 'truck')] });
    assert.equal(two.serviceMinutes, packageMinutes('wash', 'small') + packageMinutes('full', 'truck'));
    assert.equal(two.occupiedMinutes, two.serviceMinutes + 30, 'buffers once per booking');
    const undecided = CE.resolveOperationalDuration(docWith(fullSet({ capacity: { multiVehicle: null } })), { vehicles: [car('wash', 'small'), car('wash', 'small')] });
    assert.equal(undecided.status, 'incomplete');
    assert.ok(undecided.missing.some((m) => m.path === 'capacity.multiVehicle'));
    const par = CE.resolveOperationalDuration(docWith(fullSet({ capacity: { multiVehicle: 'parallel_when_teams_available' } })), { vehicles: [car('wash', 'small'), car('wash', 'small')] });
    assert.equal(par.serviceMinutes, 2 * packageMinutes('wash', 'small'), 'one team still works in sequence');
  });

  it('requires approved buffers and team count; more than one team stays single-team', () => {
    for (const field of ['prepCleanupMinutes', 'travelBufferMinutes', 'simultaneousTeams']) {
      const r = CE.resolveOperationalDuration(docWith(fullSet({ capacity: { [field]: null } })), { vehicles: [car('wash', 'small')] });
      assert.equal(r.status, 'incomplete', field);
      assert.ok(r.missing.some((m) => m.path === `capacity.${field}`), field);
    }
    const zero = CE.resolveOperationalDuration(docWith(fullSet({ capacity: { prepCleanupMinutes: 0, travelBufferMinutes: 0 } })), { vehicles: [car('wash', 'small')] });
    assert.equal(zero.status, 'complete', 'an explicit 0 is an approved value');
    assert.equal(zero.occupiedMinutes, packageMinutes('wash', 'small'));
    const teams = CE.resolveOperationalDuration(docWith(fullSet({ capacity: { simultaneousTeams: 3 } })), { vehicles: [car('wash', 'small')] });
    assert.equal(teams.status, 'complete');
    assert.ok(teams.notes.some((n) => /single team/.test(n)));
  });

  it('keeps RV and other categories outside owner approval', () => {
    const doc = docWith(fullSet());
    const rv = CE.resolveOperationalDuration(doc, { vehicles: [{ cat: 'rvs', pkgId: 'maint', tierKey: 'classA', appointmentDurationMinutes: 210 }] });
    assert.equal(rv.vehicles[0].source, 'existing_rv_estimate');
    assert.equal(rv.vehicles[0].serviceMinutes, 210);
    assert.equal(rv.autoConfirmEligible, false);
    const boat = CE.resolveOperationalDuration(doc, { vehicles: [{ cat: 'boats', pkgId: 'full', tierKey: 'under20' }] });
    assert.equal(boat.status, 'incomplete');
    assert.ok(boat.missing.some((m) => m.reason === 'category_not_configured'));
  });

  it('does not mutate its inputs and leaves ceramic and RV calculations unchanged', () => {
    const v = car('ceramic_1yr', 'suv2', [{ id: 'ceramic_wheels' }]);
    const before = JSON.stringify(v);
    const expected = Ceramic.durationForVehicle(v);
    CE.resolveOperationalDuration(docWith(fullSet()), { vehicles: [v] });
    assert.equal(JSON.stringify(v), before);
    assert.deepEqual(Ceramic.durationForVehicle(v), expected);
    const rv = require('../netlify/lib/rv-type-catalog');
    const b = { vehicles: [{ cat: 'rvs', pkgId: 'maint', tierKey: 'classA', lengthFt: 30 }] };
    const snapshot = JSON.stringify(rv.applyRvExteriorWashDuration(JSON.parse(JSON.stringify(b))));
    CE.resolveOperationalDuration(docWith(fullSet()), { vehicles: b.vehicles });
    assert.equal(JSON.stringify(rv.applyRvExteriorWashDuration(JSON.parse(JSON.stringify(b)))), snapshot);
  });
});

/* ------------------------------------------------------------ intervals */

describe('occupied interval', () => {
  const res = (service, prep = 15, travel = 15) => ({ status: 'complete', serviceMinutes: service, buffers: { prepCleanupMinutes: prep, travelBufferMinutes: travel } });
  const cap = { workdayStart: '08:00', workdayEnd: '17:00' };

  it('maps the trailing-buffer interval to exactly the grid cells it touches', () => {
    const exact = CE.planOccupiedInterval({ date: WEEKDAY, startTime: '8:00 AM', resolution: res(90), availabilityConfig: AVAIL, capacity: cap, now: NOW });
    assert.equal(exact.occupiedEndMinutes, 10 * 60);
    assert.deepEqual(exact.cells, ['8:00 AM'], 'ending exactly at 10:00 leaves 10:00 free');
    const over = CE.planOccupiedInterval({ date: WEEKDAY, startTime: '8:00 AM', resolution: res(100), availabilityConfig: AVAIL, capacity: cap, now: NOW });
    assert.deepEqual(over.cells, ['8:00 AM', '10:00 AM']);
    assert.equal(over.completionMinutes, 8 * 60 + 115);
  });

  it('checks the operational start against the customer arrival window', () => {
    const p = (w, t = '10:00 AM') => CE.planOccupiedInterval({ date: WEEKDAY, startTime: t, arrivalWindow: w, resolution: res(60), availabilityConfig: AVAIL, capacity: cap, now: NOW });
    assert.equal(p('08:00-11:00').arrivalWindowCompatible, true);
    assert.equal(p('10:00-13:00').arrivalWindowCompatible, true);
    assert.equal(p('12:00-15:00').arrivalWindowCompatible, false);
    assert.equal(p('anytime').arrivalWindowCompatible, true);
  });

  it('enforces the approved end of day on on-site completion; travel may run past it', () => {
    const fits = CE.planOccupiedInterval({ date: WEEKDAY, startTime: '2:00 PM', resolution: res(165, 15, 60), availabilityConfig: AVAIL, capacity: cap, now: NOW });
    assert.equal(fits.completionMinutes, 17 * 60);
    assert.equal(fits.fitsWorkday, true);
    const late = CE.planOccupiedInterval({ date: WEEKDAY, startTime: '2:00 PM', resolution: res(166), availabilityConfig: AVAIL, capacity: cap, now: NOW });
    assert.equal(late.fitsWorkday, false);
    assert.ok(late.issues.includes('ends_after_workday'));
    const none = CE.planOccupiedInterval({ date: WEEKDAY, startTime: '2:00 PM', resolution: res(60), availabilityConfig: AVAIL, capacity: {}, now: NOW });
    assert.equal(none.fitsWorkday, null);
    assert.ok(none.issues.includes('working_hours_not_approved'));
  });

  it('respects opened Sundays, plain Sundays, holidays and closed dates', () => {
    const at = (date, t = '8:00 AM') => CE.planOccupiedInterval({ date, startTime: t, resolution: res(60), availabilityConfig: AVAIL, capacity: cap, now: NOW });
    assert.equal(at(OPEN_SUNDAY).ok, true);
    assert.deepEqual(at(OPEN_SUNDAY).gridCells, ['8:00 AM', '10:00 AM', '12:00 PM']);
    assert.ok(at(OPEN_SUNDAY, '2:00 PM').issues.includes('start_not_offered'));
    assert.ok(at(PLAIN_SUNDAY).issues.includes('date_closed'));
    assert.ok(at(CHRISTMAS).issues.includes('date_closed'));
    const closed = { ...AVAIL, dateOverrides: { [WEEKDAY]: { enabled: false, capacity: 1 } } };
    assert.ok(CE.planOccupiedInterval({ date: WEEKDAY, startTime: '8:00 AM', resolution: res(60), availabilityConfig: closed, capacity: cap, now: NOW }).issues.includes('date_closed'));
  });
});

/* -------------------------------------------------- occupancy & decisions */

describe('occupancy and capacity decisions', () => {
  const input = (startTime, pkg = 'wash', cls = 'small', more = {}) => ({ date: WEEKDAY, startTime, vehicles: [car(pkg, cls)], ...more });
  // wash/small = 60 min + 30 buffers = 90 → a 8:00 start frees the team at 9:30.

  it('fits an empty day and reports remaining capacity', async () => {
    const p = await plan(input('8:00 AM'));
    assert.equal(p.decision, 'fits');
    assert.equal(p.autoConfirmEligible, true);
    assert.equal(p.interval.start, '8:00 AM');
    assert.equal(p.interval.completion, '9:15 AM');
    assert.equal(p.interval.occupiedEnd, '9:30 AM');
    assert.equal(p.remaining.jobsToday, 0);
    assert.equal(p.remaining.freeTeamMinutes, 9 * 60);
    assert.equal(p.enforcement, false);
  });

  it('detects single-team overlap with an engine-recorded booking, allows the adjacent one', async () => {
    await seedBooking('CD1-AAA', { time: '8:00 AM', cells: ['8:00 AM', '10:00 AM'], record: { startMinutes: 480, occupiedEndMinutes: 480 + 150, serviceMinutes: 120 } });
    const overlap = await plan(input('10:00 AM'));
    assert.equal(overlap.decision, 'conflict');
    assert.equal(overlap.conflicts.length, 1);
    assert.equal(overlap.conflicts[0].source, 'engine_record');
    assert.match(overlap.conflicts[0].bookingRef, /^[0-9a-f]{8}$/, 'hashed booking reference');
    assert.ok(!JSON.stringify(overlap).includes('CD1-AAA'), 'only the masked booking reference is returned');
    const adjacent = await plan(input('12:00 PM'));
    assert.equal(adjacent.decision, 'fits');
  });

  it('does not treat different arrival windows as separate capacity', async () => {
    await seedBooking('CD1-WIN', { time: '8:00 AM', cells: ['8:00 AM', '10:00 AM'], record: { startMinutes: 480, occupiedEndMinutes: 480 + 200, serviceMinutes: 170 } });
    const p = await plan(input('10:00 AM', 'wash', 'small', { arrivalWindow: '10:00-13:00' }));
    assert.equal(p.decision, 'conflict', 'a different arrival window does not add a team');
  });

  it('keeps an existing booking on its recorded duration', async () => {
    await seedBooking('CD1-REC', { time: '8:00 AM', cells: ['8:00 AM', '10:00 AM', '12:00 PM'], durationMinutes: 300 });
    const p = await plan(input('12:00 PM'));
    const occ = p.occupancy.occupants[0];
    assert.equal(occ.source, 'recorded_duration');
    assert.equal(occ.serviceMinutes, 300);
    assert.equal(occ.endMinutes, 480 + 300 + 30);
    assert.equal(p.decision, 'conflict');
    assert.equal((await plan(input('2:00 PM'))).decision, 'fits');
  });

  it('treats an unknown-duration booking as occupying the rest of its day', async () => {
    await seedBooking('CD1-UNK', { time: '12:00 PM' });
    const early = await plan(input('8:00 AM'));
    assert.equal(early.decision, 'fits', 'ends before the unknown booking starts');
    assert.ok(early.warnings.some((w) => /no reliable duration/.test(w)));
    assert.equal((await plan(input('2:00 PM'))).decision, 'conflict', 'never assumed to be a short two-hour job');
    const long = await plan(input('10:00 AM', 'premium', 'truck'));
    assert.equal(long.decision, 'conflict', 'a job running into the unknown booking conflicts');
  });

  it('treats an index hold without a readable booking as occupied (fail closed)', async () => {
    await store.setJSON(SlotIndex.slotIndexKey({ slotDate: WEEKDAY, slotTime: '10:00 AM', state: 'booked', expiresAtMs: 0, bookingId: 'CD1-ORPH' }), 1);
    const p = await plan(input('2:00 PM'));
    assert.equal(p.occupancy.occupants[0].source, 'orphan_hold');
    assert.equal(p.decision, 'conflict');
  });

  it('counts an active checkout hold as a request place, never as team time; ignores expired holds', async () => {
    await seedBooking('CD1-DRF', { time: '8:00 AM', state: 'draft', expiresAtMs: NOW.getTime() + 60_000 });
    const active = await plan(input('8:00 AM'));
    assert.equal(active.decision, 'fits', 'a checkout hold does not occupy the team');
    assert.equal(active.request.activeRequests, 1);
    assert.equal(active.request.decision, 'request_limit_reached', 'today the window limit is the slot capacity (1)');
    store._data.clear();
    await seedBooking('CD1-OLD', { time: '8:00 AM', state: 'draft', expiresAtMs: NOW.getTime() - 1 });
    const expired = await plan(input('8:00 AM'));
    assert.equal(expired.request.activeRequests, 0);
    assert.equal(expired.request.decision, 'request_accepted');
  });

  it('applies max daily jobs and max daily service minutes when configured', async () => {
    await seedBooking('CD1-J1', { time: '8:00 AM', record: { startMinutes: 480, occupiedEndMinutes: 570, serviceMinutes: 60 } });
    await seedBooking('CD1-J2', { time: '10:00 AM', record: { startMinutes: 600, occupiedEndMinutes: 690, serviceMinutes: 60 } });
    const jobs = await plan(input('2:00 PM'), docWith(fullSet({ capacity: { maxDailyJobs: 2 } })));
    assert.equal(jobs.decision, 'daily_limit_reached');
    assert.equal(jobs.remaining.jobsRemaining, 0);
    const minutes = await plan(input('2:00 PM'), docWith(fullSet({ capacity: { maxDailyServiceMinutes: 150 } })));
    assert.equal(minutes.decision, 'daily_limit_reached');
    assert.equal(minutes.remaining.serviceMinutesRemaining, 30);
    const ok = await plan(input('2:00 PM'), docWith(fullSet({ capacity: { maxDailyJobs: 3, maxDailyServiceMinutes: 180 } })));
    assert.equal(ok.decision, 'fits');
  });

  it('reports incomplete configuration and outside-working-hours separately', async () => {
    const missing = await plan(input('8:00 AM', 'full', 'suv2'), docWith((() => { const s = fullSet(); s.packages.full.suv2 = null; return s; })()));
    assert.equal(missing.decision, 'incomplete_configuration');
    assert.equal(missing.autoConfirmEligible, false);
    assert.equal(missing.interval.cells.length, 0, 'no interval is invented');
    const late = await plan(input('2:00 PM', 'premium', 'truck'));
    assert.equal(late.decision, 'outside_working_hours');
    const hours = await plan(input('8:00 AM'), docWith(fullSet({ capacity: { workdayEnd: null } })));
    assert.equal(hours.decision, 'incomplete_configuration');
  });

  it('marks closed dates, plain Sundays and holidays not schedulable', async () => {
    for (const date of [PLAIN_SUNDAY, CHRISTMAS]) {
      const p = await plan({ date, startTime: '8:00 AM', vehicles: [car('wash', 'small')] });
      assert.equal(p.decision, 'not_schedulable', date);
    }
    assert.equal((await plan({ date: OPEN_SUNDAY, startTime: '8:00 AM', vehicles: [car('wash', 'small')] })).decision, 'fits');
  });

  it('never reports capacity when occupancy or configuration cannot be read', async () => {
    store.list = async () => { throw new Error('blobs down'); };
    const p = await plan(input('8:00 AM'));
    assert.equal(p.decision, 'unavailable');
    assert.equal(p.autoConfirmEligible, false);
    store.list = async ({ prefix = '' } = {}) => ({ blobs: [...store._data.keys()].filter((k) => k.startsWith(prefix)).map((key) => ({ key })) });
    await seedBooking('CD1-X', { time: '12:00 PM' });
    CE.setCapacityBookingReaderOverride(async () => { throw new Error('bookings down'); });
    assert.equal((await plan(input('8:00 AM'))).decision, 'unavailable');
    const failing = createCasMemoryStore();
    failing.getWithMetadata = async () => { throw new Error('config down'); };
    failing.get = async () => { throw new Error('config down'); };
    SD.setServiceDurationsStoreOverride(failing);
    const cfg = await CE.planBookingCapacity(input('8:00 AM'), { availabilityConfig: AVAIL, now: NOW });
    assert.equal(cfg.ok, false);
    assert.equal(cfg.error, 'configuration_read_failed');
    assert.equal(cfg.autoConfirmEligible, false);
  });

  it('produces the booking fields to record once enforcement is activated', async () => {
    const p = await plan(input('8:00 AM'));
    const f = CE.capacityRecordFields(p.resolution, p.interval);
    assert.deepEqual(f, {
      appointmentDurationMinutes: 60,
      durationSource: 'owner_approved',
      durationApprovalVersion: 1,
      capacityEngineVersion: 1,
      occupiedInterval: { date: WEEKDAY, startTime: '8:00 AM', startMinutes: 480, completionMinutes: 555, occupiedEndMinutes: 570, prepCleanupMinutes: 15, travelBufferMinutes: 15, cells: ['8:00 AM'] },
    });
    const missing = await plan(input('8:00 AM'), docWith(null));
    assert.equal(CE.capacityRecordFields(missing.resolution, missing.interval), null);
  });
});

/* ------------------------------------------------------ atomic reservation */

describe('atomic interval reservation', () => {
  const doc = docWith(fullSet());
  const deps = () => ({ doc, availabilityConfig: AVAIL, now: NOW, store });
  const input = (startTime, pkg = 'wash', cls = 'small') => ({ date: WEEKDAY, startTime, vehicles: [car(pkg, cls)] });
  const reserve = (id, inp, extra = {}) => CE.reserveConfirmedInterval({ booking: { id }, input: inp, nowMs: NOW.getTime(), lock: extra.lock || lock, deps: { ...deps(), ...(extra.deps || {}) }, ...extra });
  let lock;
  beforeEach(() => { lock = CE.createMemoryLock(); });

  it('lets exactly one of two overlapping concurrent submissions win', async () => {
    const results = await Promise.all([reserve('CD1-A1', input('8:00 AM', 'premium', 'truck')), reserve('CD1-B1', input('10:00 AM'))]);
    assert.equal(results.filter((r) => r.ok).length, 1, JSON.stringify(results));
    assert.equal(results.find((r) => !r.ok).error, 'capacity_conflict');
  });

  it('lets exactly one of ten identical concurrent submissions win', async () => {
    const results = await Promise.all(Array.from({ length: 10 }, (_, i) => reserve(`CD1-R${i}`, input('12:00 PM'))));
    assert.equal(results.filter((r) => r.ok).length, 1);
  });

  it('admits non-overlapping concurrent submissions', async () => {
    const results = await Promise.all([reserve('CD1-N1', input('8:00 AM')), reserve('CD1-N2', input('10:00 AM')), reserve('CD1-N3', input('2:00 PM'))]);
    assert.ok(results.every((r) => r.ok), JSON.stringify(results));
  });

  it('demonstrates why the lock is required: without it, interleaved reads double-book', async () => {
    const noLock = { withLock: (keys, work) => work() };
    const origList = store.list;
    let gate;
    const ready = new Promise((r) => { gate = r; });
    let waiting = 0;
    store.list = async (opts) => {
      const out = await origList(opts);
      if (String(opts.prefix).startsWith(WEEKDAY) && waiting < 2) { waiting += 1; if (waiting === 2) gate(); await ready; }
      return out;
    };
    const results = await Promise.all([reserve('CD1-U1', input('8:00 AM'), { lock: noLock }), reserve('CD1-U2', input('8:00 AM'), { lock: noLock })]);
    assert.equal(results.filter((r) => r.ok).length, 2, 'both pass their read before either writes');
    store.list = origList;
  });

  it('documents the live-path finding: legacy reserveBookedSpan double-books when list() is stale', async () => {
    // Models eventual consistency: instance B lists the day from a snapshot
    // taken before instance A committed. Claims are already released by then.
    const a = await SlotIndex.reserveBookedSpan({ id: 'CD1-EV-A', preferredDate: WEEKDAY, preferredTime: '8:00 AM' }, NOW.getTime(), { config: AVAIL });
    assert.equal(a.ok, true);
    const live = store.list;
    store.list = async (opts) => {
      const out = await live(opts);
      return { blobs: out.blobs.filter((b) => !b.key.endsWith('/CD1-EV-A')) };
    };
    const b = await SlotIndex.reserveBookedSpan({ id: 'CD1-EV-B', preferredDate: WEEKDAY, preferredTime: '8:00 AM' }, NOW.getTime(), { config: AVAIL });
    store.list = live;
    assert.equal(b.ok, true, 'stale read admits a second booking on the same cell (finding, not fixed here)');
    assert.equal(ownKeys(store, 'CD1-EV-A').length + ownKeys(store, 'CD1-EV-B').length, 2);
  });

  it('is idempotent for retries of the same booking', async () => {
    const first = await reserve('CD1-ID', input('8:00 AM'));
    const keys = ownKeys(store, 'CD1-ID');
    const again = await reserve('CD1-ID', input('8:00 AM'));
    assert.equal(first.ok, true);
    assert.equal(again.ok, true);
    assert.equal(again.idempotent, true);
    assert.deepEqual(ownKeys(store, 'CD1-ID'), keys);
  });

  it('holds an alternative offer until it expires, then converts it to confirmed without leaving hold keys', async () => {
    const exp = NOW.getTime() + 60_000;
    const offer = await reserve('CD1-DR', input('8:00 AM'), { commitment: 'offer_hold', expiresAtMs: exp });
    assert.equal(offer.ok, true);
    assert.equal(offer.record.commitment, 'offer_hold');
    assert.ok(ownKeys(store, 'CD1-DR').every((k) => k.includes('/draft/')));
    assert.equal((await reserve('CD1-OT', input('8:00 AM'))).error, 'capacity_conflict', 'an active offer holds the team');
    const later = await CE.reserveConfirmedInterval({ booking: { id: 'CD1-OT' }, input: input('8:00 AM'), nowMs: exp + 1, lock, deps: deps() });
    assert.equal(later.ok, true, 'an expired offer no longer holds anything');
    await CE.releaseCapacityInterval({ bookingId: 'CD1-OT', dates: [WEEKDAY], lock, deps: deps() });
    const accepted = await reserve('CD1-DR', input('8:00 AM'));
    assert.equal(accepted.ok, true);
    assert.equal(accepted.record.commitment, 'confirmed');
    const keys = ownKeys(store, 'CD1-DR');
    assert.ok(keys.length && keys.every((k) => k.includes('/booked/')), keys.join());
    assert.equal((await reserve('CD1-NE', input('8:00 AM'), { commitment: 'offer_hold', expiresAtMs: 0 })).error, 'offer_hold_requires_expiry');
  });

  it('refuses finalization when the approved configuration changed after the preview', async () => {
    const p = await plan(input('8:00 AM'), doc);
    const expected = { approvalVersion: p.resolution.approvalVersion, configFingerprint: p.resolution.configFingerprint };
    const changed = fullSet();
    changed.packages.wash.small = 200;
    const r = await CE.reserveConfirmedInterval({ booking: { id: 'CD1-CF' }, input: input('8:00 AM'), expected, nowMs: NOW.getTime(), lock, deps: { ...deps(), doc: docWith(changed, null, 2) } });
    assert.deepEqual(r, { ok: false, error: 'capacity_config_changed' });
    assert.deepEqual(ownKeys(store, 'CD1-CF'), []);
    const same = await CE.reserveConfirmedInterval({ booking: { id: 'CD1-CF' }, input: input('8:00 AM'), expected, nowMs: NOW.getTime(), lock, deps: deps() });
    assert.equal(same.ok, true);
  });

  it('rolls back a partial write and leaves no orphan keys', async () => {
    const orig = store.setJSON.bind(store);
    let n = 0;
    store.setJSON = async (k, v, o) => { if (!k.startsWith(CE.RECORD_PREFIX) && ++n === 2) throw new Error('write failed'); return orig(k, v, o); };
    const r = await reserve('CD1-PF', input('8:00 AM', 'premium', 'truck'));
    store.setJSON = orig;
    assert.deepEqual(r, { ok: false, error: 'partial_reservation_rejected' });
    assert.deepEqual(ownKeys(store, 'CD1-PF'), []);
    assert.equal((await reserve('CD1-PG', input('8:00 AM', 'premium', 'truck'))).ok, true, 'the interval is free again');
  });

  it('never reserves when occupancy cannot be read or the lock is unavailable', async () => {
    store.list = async () => { throw new Error('blobs down'); };
    const r = await reserve('CD1-RF', input('8:00 AM'));
    assert.deepEqual(r, { ok: false, error: 'occupancy_read_failed' });
    delete store.list;
    store.list = async ({ prefix = '' } = {}) => ({ blobs: [...store._data.keys()].filter((k) => k.startsWith(prefix)).map((key) => ({ key })) });
    assert.equal((await CE.reserveConfirmedInterval({ booking: { id: 'CD1-NL' }, input: input('8:00 AM'), lock: null, deps: deps() })).error, 'capacity_lock_unavailable');
    const pg = CE.createPostgresLock({ prisma: { $transaction: async () => { throw new Error('connection refused'); } } });
    assert.equal((await reserve('CD1-PG2', input('8:00 AM'), { lock: pg })).error, 'capacity_lock_unavailable');
    assert.deepEqual(ownKeys(store, 'CD1-PG2'), []);
  });

  it('releases on cancellation (idempotent) and frees the interval', async () => {
    await reserve('CD1-CX', input('8:00 AM'));
    const rel = await CE.releaseCapacityInterval({ bookingId: 'CD1-CX', dates: [WEEKDAY], lock, deps: deps() });
    assert.equal(rel.ok, true);
    assert.deepEqual(ownKeys(store, 'CD1-CX'), []);
    assert.equal(store._data.has(CE.recordKey(WEEKDAY, 'CD1-CX')), false);
    assert.equal((await CE.releaseCapacityInterval({ bookingId: 'CD1-CX', dates: [WEEKDAY], lock, deps: deps() })).ok, true);
    assert.equal((await reserve('CD1-CY', input('8:00 AM'))).ok, true);
  });

  it('reschedules atomically and keeps the old interval when the target is taken', async () => {
    await reserve('CD1-RS', input('8:00 AM'));
    await reserve('CD1-BL', input('12:00 PM'));
    const blocked = await CE.relocateCapacityInterval({ booking: { id: 'CD1-RS' }, previousDate: WEEKDAY, input: input('12:00 PM'), nowMs: NOW.getTime(), lock, deps: deps() });
    assert.equal(blocked.error, 'capacity_conflict');
    assert.ok(ownKeys(store, 'CD1-RS').some((k) => k.includes('8:00 AM')), 'old occupancy kept');
    const sameDay = await CE.relocateCapacityInterval({ booking: { id: 'CD1-RS' }, previousDate: WEEKDAY, input: input('2:00 PM'), nowMs: NOW.getTime(), lock, deps: deps() });
    assert.equal(sameDay.ok, true);
    assert.deepEqual(ownKeys(store, 'CD1-RS').map((k) => k.split('/')[1]), ['2:00 PM']);
    const otherDay = await CE.relocateCapacityInterval({ booking: { id: 'CD1-RS' }, previousDate: WEEKDAY, input: { ...input('8:00 AM'), date: OPEN_SUNDAY }, nowMs: NOW.getTime(), lock, deps: deps() });
    assert.equal(otherDay.ok, true);
    assert.deepEqual(ownKeys(store, 'CD1-RS').map((k) => k.split('/')[0]), [OPEN_SUNDAY]);
    assert.equal(store._data.has(CE.recordKey(WEEKDAY, 'CD1-RS')), false);
  });

  it('is visible to the existing slot-index readers and blocks the legacy reservation on held cells', async () => {
    await reserve('CD1-VI', input('8:00 AM', 'premium', 'truck'));
    const occ = await SlotIndex.indexedOccupancyForDates([WEEKDAY], { nowMs: NOW.getTime() });
    assert.equal(occ.ok, true);
    assert.equal(occ.occupancy[`${WEEKDAY}|8:00 AM`], 1);
    assert.equal(occ.occupancy[`${WEEKDAY}|10:00 AM`], 1);
    const legacy = await SlotIndex.reserveBookedSpan({ id: 'CD1-LG', preferredDate: WEEKDAY, preferredTime: '10:00 AM' }, NOW.getTime(), { config: AVAIL });
    assert.equal(legacy.ok, false);
    assert.equal(legacy.error, 'booking_slot_unavailable');
  });
});

/* ------------------------------------- request vs confirmed capacity */

describe('request capacity is separate from confirmed capacity', () => {
  const doc = docWith(fullSet());
  const deps = () => ({ doc, availabilityConfig: AVAIL, now: NOW, store });
  const input = (startTime, pkg = 'wash', cls = 'small') => ({ date: WEEKDAY, startTime, vehicles: [car(pkg, cls)] });
  const POLICY3 = { maxRequestsPerWindow: 3 };
  let lock;
  beforeEach(() => { lock = CE.createMemoryLock(); });
  const request = (id, t = '8:00 AM', extra = {}) => CE.reserveRequestSlot({ booking: { id }, input: { date: WEEKDAY, startTime: t }, policy: POLICY3, nowMs: NOW.getTime(), lock, deps: deps(), ...extra });

  it('classifies bookings by commercial commitment', () => {
    assert.equal(CE.commitmentOfBooking({ appointmentStatus: 'pending_review' }), 'requested');
    assert.equal(CE.commitmentOfBooking({ appointmentStatus: 'confirmed' }), 'confirmed');
    assert.equal(CE.commitmentOfBooking({ appointmentStatus: 'pending_review', jobStatus: 'assigned' }), 'confirmed');
    assert.equal(CE.commitmentOfBooking({ isDraft: true }), 'checkout_hold');
    assert.equal(CE.commitmentOfBooking({ appointmentStatus: 'cancelled' }), null);
    assert.equal(CE.commitmentOfBooking(null), 'unknown');
  });

  it('a pending request never occupies the team, even with an unknown duration', async () => {
    await seedBooking('CD1-PEND', { time: '8:00 AM', status: 'pending_review' });
    const p = await plan(input('8:00 AM'), doc, { policy: POLICY3 });
    assert.equal(p.decision, 'fits', 'confirmed capacity ignores pending requests');
    assert.equal(p.conflicts.length, 0);
    assert.equal(p.request.activeRequests, 1);
    assert.equal(p.request.limit, 3);
    assert.equal(p.request.limitSource, 'booking_policy');
    assert.equal(p.request.decision, 'request_accepted');
    assert.equal(p.occupancy.occupants[0].commitment, 'requested');
    assert.equal(p.occupancy.occupants[0].startMinutes, null, 'no operational interval for a request');
    const later = await plan(input('2:00 PM'), doc, { policy: POLICY3 });
    assert.equal(later.decision, 'fits', 'an unknown-duration REQUEST does not block the rest of the day');
  });

  it('without an active policy the limit is the current slot capacity (today: 1 per window)', async () => {
    await seedBooking('CD1-P1', { time: '10:00 AM', status: 'pending_review' });
    const p = await plan(input('10:00 AM'));
    assert.equal(p.request.limitSource, 'current_slot_capacity');
    assert.equal(p.request.limit, 1);
    assert.equal(p.request.decision, 'request_limit_reached');
  });

  it('a confirmed appointment occupies the team but not a request place', async () => {
    await seedBooking('CD1-CONF', { time: '8:00 AM', status: 'confirmed', durationMinutes: 60 });
    const p = await plan(input('8:00 AM'), doc, { policy: POLICY3 });
    assert.equal(p.decision, 'conflict');
    assert.equal(p.request.activeRequests, 0);
    assert.equal(p.request.decision, 'request_accepted', 'customers can still request a committed window');
  });

  it('accepts requests up to the configured limit and refuses the next', async () => {
    for (const id of ['CD1-Q1', 'CD1-Q2', 'CD1-Q3']) assert.equal((await request(id)).ok, true, id);
    const fourth = await request('CD1-Q4');
    assert.equal(fourth.ok, false);
    assert.equal(fourth.error, 'request_limit_reached');
    assert.equal(fourth.limit, 3);
    assert.equal((await request('CD1-Q5', '10:00 AM')).ok, true, 'another window has its own places');
  });

  it('never exceeds the limit under concurrent submissions', async () => {
    const results = await Promise.all(Array.from({ length: 10 }, (_, i) => request(`CD1-CC${i}`)));
    assert.equal(results.filter((r) => r.ok).length, 3);
    assert.ok(results.filter((r) => !r.ok).every((r) => r.error === 'request_limit_reached'));
  });

  it('is idempotent, converts a checkout hold without a second place, and frees places on release', async () => {
    const exp = NOW.getTime() + 60_000;
    assert.equal((await request('CD1-H1', '8:00 AM', { state: 'checkout_hold', expiresAtMs: exp })).ok, true);
    assert.equal((await request('CD1-H1')).ok, true, 'hold → request');
    assert.equal((await request('CD1-H1')).idempotent, true);
    assert.equal([...store._data.keys()].filter((k) => k.startsWith(CE.REQUEST_PREFIX) && k.endsWith('/CD1-H1')).length, 1);
    await request('CD1-H2');
    await request('CD1-H3');
    assert.equal((await request('CD1-H4')).error, 'request_limit_reached');
    assert.equal((await CE.releaseRequestSlot({ bookingId: 'CD1-H2', dates: [WEEKDAY], lock, deps: deps() })).ok, true);
    assert.equal((await request('CD1-H4')).ok, true, 'a declined or expired request frees its place');
  });

  it('lets expired checkout holds lapse on their own', async () => {
    const exp = NOW.getTime() + 1000;
    await request('CD1-E1', '8:00 AM', { state: 'checkout_hold', expiresAtMs: exp });
    await request('CD1-E2', '8:00 AM', { state: 'checkout_hold', expiresAtMs: exp });
    await request('CD1-E3', '8:00 AM', { state: 'checkout_hold', expiresAtMs: exp });
    const after = await CE.reserveRequestSlot({ booking: { id: 'CD1-E4' }, input: { date: WEEKDAY, startTime: '8:00 AM' }, policy: POLICY3, nowMs: exp + 1, lock, deps: deps() });
    assert.equal(after.ok, true);
  });

  it('counts a legacy pending booking and its ledger entry once', async () => {
    await seedBooking('CD1-LEG', { time: '8:00 AM', status: 'pending_review' });
    assert.equal((await request('CD1-LEG')).ok, true);
    const p = await plan(input('8:00 AM'), doc, { policy: POLICY3 });
    assert.equal(p.request.activeRequests, 1);
  });

  it('confirming one competing request keeps the others pending and frees only its own place', async () => {
    for (const id of ['CD1-A', 'CD1-B', 'CD1-C']) {
      await request(id);
      bookings.set(id, { id, preferredDate: WEEKDAY, preferredTime: '8:00 AM', appointmentStatus: 'pending_review' });
    }
    const conf = await CE.reserveConfirmedInterval({ booking: { id: 'CD1-B' }, input: input('8:00 AM'), nowMs: NOW.getTime(), lock, deps: deps() });
    assert.equal(conf.ok, true);
    bookings.get('CD1-B').appointmentStatus = 'confirmed';
    const p = await plan(input('8:00 AM'), doc, { policy: POLICY3 });
    assert.equal(p.request.activeRequests, 2, 'A and C stay pending; B is no longer counted twice');
    assert.equal(p.decision, 'conflict', 'the confirmed commitment is protected');
    const again = await CE.reserveConfirmedInterval({ booking: { id: 'CD1-C' }, input: input('8:00 AM'), nowMs: NOW.getTime(), lock, deps: deps() });
    assert.equal(again.error, 'capacity_conflict', 'a second confirmation cannot overlap');
    assert.ok(ownKeys(store, 'CD1-B').length, 'nothing displaced the confirmed booking');
  });

  it('approved policy: 5 requests per window accepted, the 6th refused, duplicates free, limit configurable', async () => {
    const policy = CE.policyFromDecisions();
    assert.equal(policy.maxRequestsPerWindow, 5);
    assert.equal(policy.active, false, 'approved for implementation, not active');
    const req = (id) => CE.reserveRequestSlot({ booking: { id }, input: { date: WEEKDAY, startTime: '10:00 AM' }, policy, nowMs: NOW.getTime(), lock, deps: deps() });
    for (let i = 1; i <= 5; i += 1) assert.equal((await req(`CD1-AP${i}`)).ok, true, `customer ${i}`);
    assert.equal((await req('CD1-AP1')).idempotent, true, 'a duplicate submission uses no extra place');
    const sixth = await req('CD1-AP6');
    assert.equal(sixth.error, 'request_limit_reached');
    assert.equal(sixth.limit, 5);
    const p = await plan(input('10:00 AM'), doc, { policy });
    assert.equal(p.request.activeRequests, 5);
    assert.equal(p.decision, 'fits', 'five pending requests use no confirmed capacity');
    const two = CE.policyFromDecisions({ ...CE.APPROVED_POLICY_DECISIONS, maxRequestsPerWindow: 2 });
    assert.equal(two.maxRequestsPerWindow, 2, 'the limit is configuration, not a constant');
    assert.equal((await CE.reserveRequestSlot({ booking: { id: 'CD1-OTHER' }, input: { date: WEEKDAY, startTime: '12:00 PM' }, policy: two, nowMs: NOW.getTime(), lock, deps: deps() })).ok, true);
  });

  it('approved policy: confirmation frees the request place exactly once', async () => {
    const policy = CE.policyFromDecisions();
    const req = (id) => CE.reserveRequestSlot({ booking: { id }, input: { date: WEEKDAY, startTime: '8:00 AM' }, policy, nowMs: NOW.getTime(), lock, deps: deps() });
    for (let i = 1; i <= 5; i += 1) {
      const id = `CD1-CR${i}`;
      await req(id);
      bookings.set(id, { id, preferredDate: WEEKDAY, preferredTime: '8:00 AM', appointmentStatus: 'pending_review' });
    }
    assert.equal((await req('CD1-CR6')).error, 'request_limit_reached');
    const c1 = await CE.reserveConfirmedInterval({ booking: { id: 'CD1-CR3' }, input: input('8:00 AM'), nowMs: NOW.getTime(), lock, deps: deps() });
    assert.equal(c1.ok, true);
    bookings.get('CD1-CR3').appointmentStatus = 'confirmed';
    const c2 = await CE.reserveConfirmedInterval({ booking: { id: 'CD1-CR3' }, input: input('8:00 AM'), nowMs: NOW.getTime(), lock, deps: deps() });
    assert.equal(c2.idempotent, true, 'a repeated confirmation is a no-op');
    assert.equal((await plan(input('8:00 AM'), doc, { policy })).request.activeRequests, 4, 'freed once, not twice');
    assert.equal((await req('CD1-CR6')).ok, true, 'exactly one new place opened');
    assert.equal((await req('CD1-CR7')).error, 'request_limit_reached');
    const overlap = await CE.reserveConfirmedInterval({ booking: { id: 'CD1-CR1' }, input: input('8:00 AM'), nowMs: NOW.getTime(), lock, deps: deps() });
    assert.equal(overlap.error, 'capacity_conflict', 'one team: no second overlapping confirmation');
  });

  it('fails closed when the request ledger cannot be read', async () => {
    store.list = async () => { throw new Error('down'); };
    assert.equal((await request('CD1-RF')).error, 'occupancy_read_failed');
  });
});

/* -------------------------------------------------- confirmed schedule */

describe('confirmed schedule', () => {
  it('shows commitments and offer holds with intervals, buffers and conflicts — never pending requests', async () => {
    await seedBooking('CD1-S1', { time: '8:00 AM', record: { commitment: 'confirmed', startMinutes: 480, occupiedEndMinutes: 600, serviceMinutes: 90 } });
    await seedBooking('CD1-S2', { time: '10:00 AM', state: 'draft', expiresAtMs: NOW.getTime() + 60_000, record: { commitment: 'offer_hold', startMinutes: 600, occupiedEndMinutes: 690, serviceMinutes: 60 } });
    await seedBooking('CD1-S3', { time: '8:00 AM', status: 'pending_review' });
    await seedBooking('CD1-S4', { time: '8:00 AM', status: 'confirmed', durationMinutes: 60 });
    const occ = await CE.readDayOccupancy(WEEKDAY, { nowMs: NOW.getTime(), availabilityConfig: AVAIL, capacity: fullSet().capacity });
    const s = CE.buildConfirmedSchedule(occ, { capacity: fullSet().capacity });
    assert.equal(s.ok, true);
    assert.deepEqual(s.confirmed.map((x) => x.commitment), ['confirmed', 'confirmed']);
    assert.equal(s.offerHolds.length, 1);
    assert.ok(s.offerHolds[0].expiresAtMs > NOW.getTime());
    assert.equal(s.pendingRequestsNotShown, 1);
    assert.ok(!JSON.stringify(s.confirmed).includes('"requested"'));
    assert.equal(s.conflicts.length, 1, 'two confirmed commitments overlap at 8:00');
    assert.deepEqual(s.confirmed[0].buffers, { prepCleanupMinutes: 15, travelBufferMinutes: 15 });
    assert.equal(s.remaining.jobsToday, 3);
  });
});

/* -------------------------------------------------------- shadow evaluation */

describe('evaluation-only mode', () => {
  const booking = { id: 'CD1-SH', preferredDate: WEEKDAY, preferredTime: '8:00 AM', vehicles: [car('wash', 'small')] };

  it('does nothing when the gate is off', async () => {
    const r = await CE.shadowEvaluateBooking(booking, { env: {}, doc: docWith(fullSet()), availabilityConfig: AVAIL });
    assert.deepEqual(r, { evaluated: false, mode: 'off' });
  });

  it('computes and logs a decision without writing anything', async () => {
    const before = [...store._data.keys()];
    const logs = [];
    const orig = console.log;
    console.log = (...a) => logs.push(a);
    let r;
    try {
      r = await CE.shadowEvaluateBooking(booking, { env: { CD1_CAPACITY_ENGINE_MODE: 'evaluate' }, doc: docWith(fullSet()), availabilityConfig: AVAIL, now: NOW, nowMs: NOW.getTime() });
    } finally { console.log = orig; }
    assert.equal(r.evaluated, true);
    assert.equal(r.summary.decision, 'fits');
    assert.deepEqual([...store._data.keys()], before, 'evaluation writes nothing');
    const line = JSON.stringify(logs);
    assert.ok(line.includes('shadow_evaluation'));
    assert.ok(!line.includes('CD1-SH'), 'logs the masked reference only');
  });

  it('never throws and never fakes capacity when reads fail', async () => {
    store.list = async () => { throw new Error('down'); };
    const r = await CE.shadowEvaluateBooking(booking, { env: { CD1_CAPACITY_ENGINE_MODE: 'evaluate' }, doc: docWith(fullSet()), availabilityConfig: AVAIL, now: NOW });
    assert.equal(r.summary.decision, 'unavailable');
    assert.equal(r.summary.autoConfirmEligible, false);
  });
});

/* ------------------------------------------------- admin action (real handler) */

describe('capacity preview action (real ops-settings handler)', () => {
  function loadHandler(authResult) {
    const security = require('../netlify/lib/tech-security');
    const original = security.verifyAdminKey;
    security.verifyAdminKey = async () => authResult;
    delete require.cache[require.resolve('../netlify/functions/ops-settings')];
    const handler = require('../netlify/functions/ops-settings').handler;
    return { handler, restore: () => { security.verifyAdminKey = original; } };
  }
  const post = (handler, body, headers = { origin: 'https://cardetail1.com', 'x-admin-key': 't' }) => handler({
    httpMethod: 'POST', headers, body: JSON.stringify(body),
  }).then((res) => ({ status: res.statusCode, body: JSON.parse(res.body) }));

  it('requires an admin session and a trusted origin', async () => {
    let h = loadHandler({ ok: false, error: 'unauthorized' });
    try {
      assert.equal((await post(h.handler, { action: 'preview_capacity', date: WEEKDAY, startTime: '8:00 AM', vehicles: [] })).status, 401);
    } finally { h.restore(); }
    h = loadHandler({ ok: true, username: 'owner-test' });
    try {
      assert.equal((await post(h.handler, { action: 'preview_capacity' }, { origin: 'https://evil.example', 'x-admin-key': 't' })).status, 403);
    } finally { h.restore(); }
  });

  it('returns a read-only preview and writes nothing', async () => {
    const sdStore = createCasMemoryStore();
    SD.setServiceDurationsStoreOverride(sdStore);
    const r = await CE.capacityAction('preview_capacity', { date: WEEKDAY, startTime: '8:00 AM', vehicles: [{ packageId: 'wash', classId: 'small' }] }, { loadAvailability: async () => ({ ok: true, config: AVAIL }), now: NOW });
    assert.equal(r.statusCode, 200);
    assert.equal(r.body.preview.decision, 'incomplete_configuration', 'nothing approved yet: nothing is estimated');
    assert.equal(sdStore._data.size, 0, 'no configuration document is created');
    assert.equal(store._data.size, 0, 'no occupancy is written');
    const down = await CE.capacityAction('preview_capacity', { date: WEEKDAY, startTime: '8:00 AM', vehicles: [] }, { loadAvailability: async () => ({ ok: false }) });
    assert.equal(down.statusCode, 503);
  });
});

/* ----------------------------------------------------------- isolation */

describe('runtime isolation', () => {
  function walk(rel, out = []) {
    for (const entry of fs.readdirSync(path.join(ROOT, rel), { withFileTypes: true })) {
      const child = `${rel}/${entry.name}`;
      if (entry.isDirectory()) { if (entry.name !== 'node_modules') walk(child, out); continue; }
      if (/\.(js|mjs|cjs)$/.test(entry.name)) out.push(child);
    }
    return out;
  }

  it('is referenced only by ops-settings and the gated submit-booking hook', () => {
    const refs = [...walk('netlify/functions'), ...walk('netlify/lib'), ...walk('assets')]
      .filter((f) => f !== 'netlify/lib/capacity-engine.js' && /capacity-engine/.test(read(f)));
    // capacity-lock-diagnostic + lock-diagnostic: TEMPORARY production lock
    // diagnostic (admin-only, gated off); remove together with the diagnostic.
    assert.deepEqual(refs.sort(), ['netlify/functions/capacity-lock-diagnostic.js', 'netlify/functions/ops-settings.js', 'netlify/functions/submit-booking.js', 'netlify/lib/appointment-offers.js', 'netlify/lib/booking-policy.js', 'netlify/lib/booking-request-groups.js', 'netlify/lib/checkout-capacity.js', 'netlify/lib/lock-diagnostic.js']);
    const src = read('netlify/functions/submit-booking.js');
    const uses = src.split(/\r?\n/).filter((l) => /capacity-engine|shadowCapacityEvaluation|shadowEvaluateBooking/.test(l));
    assert.equal(uses.length, 4, uses.join('\n'));
    const fn = src.slice(src.indexOf('async function shadowCapacityEvaluation'), src.indexOf('exports.handler'));
    assert.match(fn, /CD1_CAPACITY_ENGINE_MODE[^\n]*!== 'evaluate'\) return;/);
    assert.match(fn, /catch \{/);
    assert.doesNotMatch(fn, /return json|b\.\w+\s*=|booking\.\w+\s*=/, 'the hook never changes the booking or the response');
  });

  it('keeps public availability, pricing and confirmation modules free of the engine', () => {
    for (const f of ['netlify/functions/booking-availability.js', 'netlify/lib/booking-schedule.js', 'netlify/lib/slot-index.js', 'netlify/lib/booking-confirm.js', 'netlify/lib/booking-price-catalog.js', 'netlify/lib/quick-ops-assign.js', 'netlify/lib/auction-ops.js', 'netlify/lib/review-request-lifecycle.js']) {
      assert.doesNotMatch(read(f), /capacity-engine|service-durations/, f);
    }
  });

  it('leaves the existing slot span model unchanged', () => {
    assert.deepEqual(Schedule.spannedSlotTimes(WEEKDAY, '8:00 AM', null, AVAIL), { ok: true, slots: ['8:00 AM'] });
    assert.deepEqual(Schedule.spannedSlotTimes(WEEKDAY, '8:00 AM', 300, AVAIL).slots, ['8:00 AM', '10:00 AM', '12:00 PM']);
  });
});

/* ------------------------------------------------- real PostgreSQL lock */

const DB_URL = String(process.env.DATABASE_URL || '').trim();
const LOCAL_DB = /^(postgres(ql)?:\/\/)[^@]*@(127\.0\.0\.1|localhost)(:\d+)?\//.test(DB_URL);

describe('cross-instance lock (real PostgreSQL)', { skip: !LOCAL_DB && 'DATABASE_URL is not a local/CI PostgreSQL database' }, () => {
  let prisma;
  const doc = docWith(fullSet());
  beforeEach(() => { prisma = require('../netlify/lib/prisma').getPrisma(); });

  it('serializes overlapping reservations across transactions: exactly one wins', async () => {
    const lock = CE.createPostgresLock({ prisma });
    let inside = 0;
    let maxInside = 0;
    const origList = store.list;
    store.list = async (opts) => {
      inside += 1; maxInside = Math.max(maxInside, inside);
      await new Promise((r) => setTimeout(r, 40));
      inside -= 1;
      return origList(opts);
    };
    const run = (id, t) => CE.reserveConfirmedInterval({ booking: { id }, input: { date: WEEKDAY, startTime: t, vehicles: [car('premium', 'truck')] }, nowMs: NOW.getTime(), lock, deps: { doc, availabilityConfig: AVAIL, now: NOW, store } });
    const results = await Promise.all([run('CD1-PG-A', '8:00 AM'), run('CD1-PG-B', '10:00 AM'), run('CD1-PG-C', '8:00 AM')]);
    store.list = origList;
    assert.equal(results.filter((r) => r.ok).length, 1, JSON.stringify(results));
    assert.equal(maxInside, 1, 'critical sections for one date never overlap');
  });

  it('does not block reservations on different dates', async () => {
    const lock = CE.createPostgresLock({ prisma });
    const run = (id, date) => CE.reserveConfirmedInterval({ booking: { id }, input: { date, startTime: '8:00 AM', vehicles: [car('wash', 'small')] }, nowMs: NOW.getTime(), lock, deps: { doc, availabilityConfig: AVAIL, now: NOW, store } });
    const results = await Promise.all([run('CD1-PG-D', WEEKDAY), run('CD1-PG-E', OPEN_SUNDAY)]);
    assert.ok(results.every((r) => r.ok), JSON.stringify(results));
  });

  it('enforces the request limit across transactions: exactly N of many win', async () => {
    const lock = CE.createPostgresLock({ prisma });
    const run = (id) => CE.reserveRequestSlot({ booking: { id }, input: { date: WEEKDAY, startTime: '12:00 PM' }, policy: { maxRequestsPerWindow: 3 }, nowMs: NOW.getTime(), lock, deps: { availabilityConfig: AVAIL, now: NOW, store } });
    const results = await Promise.all(Array.from({ length: 8 }, (_, i) => run(`CD1-PGR${i}`)));
    assert.equal(results.filter((r) => r.ok).length, 3, JSON.stringify(results));
  });

  it('approved policy on PostgreSQL: 5 sequential accepted, 6th refused, 8 concurrent → exactly 5, confirmation frees one place', async () => {
    const lock = CE.createPostgresLock({ prisma });
    const policy = CE.policyFromDecisions();
    const deps = { doc, availabilityConfig: AVAIL, now: NOW, store };
    const req = (id, t) => CE.reserveRequestSlot({ booking: { id }, input: { date: WEEKDAY, startTime: t }, policy, nowMs: NOW.getTime(), lock, deps });
    for (let i = 1; i <= 5; i += 1) assert.equal((await req(`CD1-PS${i}`, '8:00 AM')).ok, true);
    assert.equal((await req('CD1-PS6', '8:00 AM')).error, 'request_limit_reached');
    assert.equal((await req('CD1-PS1', '8:00 AM')).idempotent, true);
    const burst = await Promise.all(Array.from({ length: 8 }, (_, i) => req(`CD1-PB${i}`, '2:00 PM')));
    assert.equal(burst.filter((r) => r.ok).length, 5, JSON.stringify(burst));
    for (let i = 1; i <= 5; i += 1) bookings.set(`CD1-PS${i}`, { id: `CD1-PS${i}`, preferredDate: WEEKDAY, preferredTime: '8:00 AM', appointmentStatus: 'pending_review' });
    const plan8 = await CE.planBookingCapacity({ date: WEEKDAY, startTime: '8:00 AM', vehicles: [car('wash', 'small')] }, { ...deps, policy, nowMs: NOW.getTime() });
    assert.equal(plan8.decision, 'fits', 'pending requests use no confirmed capacity');
    const conf = await Promise.all([1, 2].map(() => CE.reserveConfirmedInterval({ booking: { id: 'CD1-PS2' }, input: { date: WEEKDAY, startTime: '8:00 AM', vehicles: [car('wash', 'small')] }, nowMs: NOW.getTime(), lock, deps })));
    assert.ok(conf.every((r) => r.ok));
    assert.equal(conf.filter((r) => r.idempotent).length, 1, 'a concurrent repeat confirms once');
    const after = await Promise.all(['CD1-PN1', 'CD1-PN2'].map((id) => req(id, '8:00 AM')));
    assert.equal(after.filter((r) => r.ok).length, 1, 'exactly one place was freed');
  });

  it('releases the lock when the work throws (transaction rollback)', async () => {
    const lock = CE.createPostgresLock({ prisma });
    await assert.rejects(lock.withLock([WEEKDAY], async () => { throw new Error('boom'); }), /boom/);
    const t0 = Date.now();
    await lock.withLock([WEEKDAY], async () => true);
    assert.ok(Date.now() - t0 < 5000, 'lock was released by the rollback');
  });
});
