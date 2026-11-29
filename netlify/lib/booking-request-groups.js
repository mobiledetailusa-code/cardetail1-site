'use strict';

/**
 * QuickOps — Grouped Booking Requests and Confirmed Schedule: data contract.
 *
 * Read-only projection for the owner. It never confirms, declines, moves or
 * ranks anything, and never prioritizes by value. Default order is
 * submission time; value / revenue-per-hour / distance are optional sorts the
 * owner chooses.
 *
 *   Grouped Requests   bookings grouped by requested date + arrival window,
 *                      pending requests, alternative offers and confirmed
 *                      appointments kept apart, each booking counted once.
 *   Confirmed Schedule capacity-engine.buildConfirmedSchedule (commitments
 *                      only; pending requests are never shown as commitments).
 *
 * Contract version 1. The interactive QuickOps workflow (actions, persisted
 * view, mobile UI) is delivered with the Booking Policy and Confirmation
 * Capacity phases; `actions` here only describes what will be offered.
 */

const CE = require('./capacity-engine');
const Schedule = require('./booking-schedule');
const availability = require('./operational-availability');
const { SLOT_TO_ARRIVAL_WINDOW, ARRIVAL_WINDOW_LABELS, SLOT_MINUTES } = require('./arrival-windows');
const { bookingRef } = require('./tech-security');

const CONTRACT_VERSION = 1;
const SORT_KEYS = Object.freeze(['submitted', 'value', 'revenue_per_hour', 'distance']);
const DEFAULT_SORT = 'submitted';
const MAX_DAYS = 14;
/** Persisted per viewer in the browser (QuickOps UI phase). */
const VIEW_PREFERENCE_KEY = 'cd1.quickops.view';
const VIEWS = Object.freeze(['grouped_requests', 'confirmed_schedule']);

const STATUS = Object.freeze({ PENDING: 'pending', OFFERED: 'alternative_offered', CONFIRMED: 'confirmed' });

function cents(n) {
  const v = Math.round(Number(n));
  return Number.isFinite(v) && v > 0 ? v : 0;
}

function priceCentsOf(booking) {
  try {
    const { moneyFromBooking } = require('./admin-quick-ops-view');
    return cents(moneyFromBooking(booking).approvedCents);
  } catch {
    const ledger = booking && booking.ledger ? booking.ledger : {};
    return cents(ledger.approvedCents != null ? ledger.approvedCents : Number(booking.totalPrice || 0) * 100);
  }
}

function vehiclesOf(booking) {
  const nested = booking && booking.service && Array.isArray(booking.service.vehicles) ? booking.service.vehicles : null;
  if (nested && nested.length) return nested;
  return Array.isArray(booking && booking.vehicles) ? booking.vehicles : [];
}

function catalogNames() {
  const SD = require('./service-durations');
  const cat = SD.durationCatalog();
  return {
    packages: Object.fromEntries(cat.packages.map((p) => [p.id, p.name])),
    classes: Object.fromEntries(cat.classes.map((c) => [c.id, c.name])),
  };
}

function windowOf(booking) {
  const time = Schedule.normalizePreferredTime(booking && booking.preferredTime);
  const raw = String((booking && booking.preferredArrivalWindow) || '').trim();
  const arrivalWindow = raw && ARRIVAL_WINDOW_LABELS[raw] ? raw : (time ? SLOT_TO_ARRIVAL_WINDOW[time] || null : null);
  return { startTime: time || null, arrivalWindow };
}

function activeOffer(booking, nowMs) {
  const o = booking && booking.alternativeOffer;
  if (!o || typeof o !== 'object' || o.status !== 'offered') return null;
  const exp = Date.parse(o.expiresAt || '');
  if (Number.isFinite(exp) && exp <= nowMs) return null;
  return o;
}

/** pending | alternative_offered | confirmed | null (cancelled / checkout in progress). */
function requestStatus(booking, nowMs) {
  const c = CE.commitmentOfBooking(booking);
  if (c === null || c === 'checkout_hold' || c === 'unknown') return null;
  if (c === 'confirmed') return STATUS.CONFIRMED;
  return activeOffer(booking, nowMs) ? STATUS.OFFERED : STATUS.PENDING;
}

/**
 * The requested appointment as first submitted. `originalRequest` is written
 * once at submission by the policy phase; older bookings fall back to their
 * current requested values (source `current`).
 */
function originalRequestOf(booking) {
  const o = booking && booking.originalRequest;
  if (o && o.date) {
    return { date: o.date, startTime: o.startTime || null, arrivalWindow: o.arrivalWindow || null, submittedAt: o.submittedAt || null, source: 'recorded' };
  }
  const w = windowOf(booking);
  return { date: booking ? booking.preferredDate || null : null, startTime: w.startTime, arrivalWindow: w.arrivalWindow, submittedAt: submittedAtOf(booking), source: 'current' };
}

function submittedAtOf(booking) {
  return (booking && (booking.submittedAt || booking.finalizedAt || booking.createdAt)) || null;
}

function actionsFor(status) {
  return {
    confirm: status === STATUS.PENDING,
    confirmAssign: status === STATUS.PENDING,
    proposeAlternative: status === STATUS.PENDING || status === STATUS.OFFERED,
    decline: status === STATUS.PENDING || status === STATUS.OFFERED,
    availableInThisRelease: false,
  };
}

/**
 * One booking as a row of the Grouped Requests view.
 * Revenue per operational hour = price ÷ (approved service + buffers, in
 * hours). It is null whenever the approved duration is incomplete: nothing
 * is estimated.
 */
function projectRequestItem(booking, { doc = null, nowMs = Date.now(), names = null } = {}) {
  const status = requestStatus(booking, nowMs);
  if (!status) return null;
  const n = names || catalogNames();
  const vehicles = vehiclesOf(booking);
  const resolution = CE.resolveOperationalDuration(doc, { vehicles, date: booking.preferredDate });
  const priceCents = priceCentsOf(booking);
  const occupied = resolution.status === 'complete' ? resolution.occupiedMinutes : null;
  const offer = activeOffer(booking, nowMs);
  const rawMiles = booking.travelFeeMiles;
  const miles = rawMiles === null || rawMiles === undefined || rawMiles === '' ? NaN : Number(rawMiles);
  return {
    bookingId: String(booking.id || booking.bookingId || ''),
    bookingRef: bookingRef(booking.id || booking.bookingId),
    status,
    submittedAt: submittedAtOf(booking),
    customer: {
      name: [booking.firstName, booking.lastName].filter(Boolean).join(' ').trim() || String(booking.customerName || '').trim(),
    },
    services: vehicles.map((v) => {
      const pkg = String(v.pkgId || v.packageId || '');
      const cls = String(v.tierKey || v.tier || '');
      return {
        package: n.packages[pkg] || v.pkgName || v.packageName || pkg || null,
        packageId: pkg || null,
        vehicleClass: n.classes[cls] || cls || null,
        vehicleClassId: cls || null,
        category: String(v.cat || v.category || 'cars'),
        addons: (Array.isArray(v.addons) ? v.addons : []).map((a) => (typeof a === 'string' ? a : a && a.id)).filter(Boolean),
      };
    }),
    vehicleClasses: [...new Set(vehicles.map((v) => n.classes[String(v.tierKey || v.tier || '')] || String(v.tierKey || v.tier || '')).filter(Boolean))],
    location: {
      zip: String(booking.zipCode || booking.zip || '').slice(0, 10) || null,
      miles: Number.isFinite(miles) && miles >= 0 ? Math.round(miles * 10) / 10 : null,
    },
    priceCents,
    duration: {
      status: resolution.status,
      serviceMinutes: resolution.serviceMinutes,
      occupiedMinutes: occupied,
      source: resolution.durationSource || null,
      approvalVersion: resolution.approvalVersion,
      missing: (resolution.missing || []).length,
    },
    revenuePerOperationalHourCents: occupied && priceCents ? Math.round(priceCents / (occupied / 60)) : null,
    originalRequest: originalRequestOf(booking),
    alternativeOffer: offer ? { date: offer.date || null, startTime: offer.startTime || null, arrivalWindow: offer.arrivalWindow || null, expiresAt: offer.expiresAt || null } : null,
    actions: actionsFor(status),
  };
}

const SORTERS = {
  submitted: { value: (i) => Date.parse(i.submittedAt || '') || null, dir: 1 },
  value: { value: (i) => i.priceCents || null, dir: -1 },
  revenue_per_hour: { value: (i) => i.revenuePerOperationalHourCents, dir: -1 },
  distance: { value: (i) => i.location.miles, dir: 1 },
};

/** Stable sort; missing values always last; ties keep submission order. */
function sortRequestItems(items, key = DEFAULT_SORT, direction = null) {
  const s = SORTERS[key] || SORTERS[DEFAULT_SORT];
  const dir = direction === 'asc' ? 1 : direction === 'desc' ? -1 : s.dir;
  const sub = SORTERS.submitted.value;
  return items
    .map((item, idx) => ({ item, idx }))
    .sort((a, b) => {
      const va = s.value(a.item);
      const vb = s.value(b.item);
      const na = va === null || va === undefined || Number.isNaN(va);
      const nb = vb === null || vb === undefined || Number.isNaN(vb);
      if (na !== nb) return na ? 1 : -1;
      if (!na && va !== vb) return (va - vb) * dir;
      const sa = sub(a.item);
      const sb = sub(b.item);
      if (sa !== sb) return (sa === null ? 1 : sb === null ? -1 : sa - sb);
      return a.idx - b.idx;
    })
    .map((x) => x.item);
}

/**
 * Pure grouping. `requestCapacity(date, startTime)` supplies the window's
 * active request count (incl. checkout holds) and limit from the engine.
 * Each booking appears once: in the group of its requested date and window
 * (an alternative offer stays in the original group until the customer
 * accepts it; acceptance makes it confirmed at the new time).
 */
function groupBookingRequests(bookings, { doc = null, nowMs = Date.now(), sort = DEFAULT_SORT, direction = null, requestCapacity = null } = {}) {
  const names = catalogNames();
  const seen = new Set();
  const groups = new Map();
  for (const b of bookings || []) {
    const id = String((b && (b.id || b.bookingId)) || '');
    if (!id || seen.has(id)) continue;
    const item = projectRequestItem(b, { doc, nowMs, names });
    if (!item) continue;
    seen.add(id);
    const w = windowOf(b);
    const date = availability.isoDateParts(b.preferredDate);
    const key = `${date ? date.iso : 'unscheduled'}|${w.arrivalWindow || w.startTime || 'unspecified'}`;
    if (!groups.has(key)) {
      groups.set(key, {
        key,
        date: date ? date.iso : null,
        arrivalWindow: w.arrivalWindow,
        windowLabel: w.arrivalWindow ? ARRIVAL_WINDOW_LABELS[w.arrivalWindow] : (w.startTime || 'Unspecified'),
        startTime: w.startTime,
        items: [],
      });
    }
    groups.get(key).items.push(item);
  }
  const out = [];
  for (const g of groups.values()) {
    const pending = g.items.filter((i) => i.status === STATUS.PENDING);
    const offered = g.items.filter((i) => i.status === STATUS.OFFERED);
    const confirmed = g.items.filter((i) => i.status === STATUS.CONFIRMED);
    const cap = requestCapacity && g.date && g.startTime ? requestCapacity(g.date, g.startTime) : null;
    const activeRequests = cap && Number.isInteger(cap.activeRequests) ? cap.activeRequests : pending.length + offered.length;
    out.push({
      ...g,
      counts: {
        pending: pending.length,
        alternativeOffered: offered.length,
        confirmed: confirmed.length,
        activeRequests,
        checkoutHolds: cap && Number.isInteger(cap.activeRequests) ? Math.max(0, cap.activeRequests - pending.length - offered.length) : 0,
      },
      requestLimit: cap ? cap.limit : null,
      limitSource: cap ? cap.limitSource : null,
      atLimit: cap && Number.isInteger(cap.limit) ? activeRequests >= cap.limit : null,
      revenue: {
        potentialCents: [...pending, ...offered].reduce((n, i) => n + i.priceCents, 0),
        confirmedCents: confirmed.reduce((n, i) => n + i.priceCents, 0),
      },
      sort: SORT_KEYS.includes(sort) ? sort : DEFAULT_SORT,
      items: sortRequestItems(g.items, sort, direction),
    });
  }
  out.sort((a, b) => String(a.date).localeCompare(String(b.date))
    || ((SLOT_MINUTES[a.startTime] ?? 9999) - (SLOT_MINUTES[b.startTime] ?? 9999))
    || String(a.key).localeCompare(String(b.key)));
  return out;
}

function datesFrom(from, days) {
  const parts = availability.isoDateParts(from);
  if (!parts) return [];
  const n = Math.max(1, Math.min(MAX_DAYS, Math.floor(Number(days)) || 1));
  const out = [];
  let cursor = new Date(parts.y, parts.mo - 1, parts.d);
  for (let i = 0; i < n; i += 1) {
    out.push(availability.toIsoLocal(cursor));
    cursor = availability.addLocalDays(cursor, 1);
  }
  return out;
}

/**
 * Read-only loader: occupancy for each date (strongly consistent), booking
 * records by key, approved durations. Any read failure fails the whole view
 * (no partial lists that could hide a competing request).
 */
async function loadRequestGroups({ from, days = 7, sort = DEFAULT_SORT, direction = null, policy = null }, deps = {}) {
  const dates = datesFrom(from, days);
  if (!dates.length) return { ok: false, error: 'invalid_date' };
  const SD = require('./service-durations');
  const loaded = deps.doc ? { ok: true, doc: deps.doc } : await SD.loadServiceDurations();
  if (!loaded || !loaded.ok) return { ok: false, error: 'configuration_read_failed' };
  const doc = loaded.doc;
  const nowMs = deps.nowMs || Date.now();
  const capacity = doc && doc.approved ? doc.approved.capacity : null;
  const occByDate = new Map();
  const bookings = [];
  for (const date of dates) {
    const occ = await CE.readDayOccupancy(date, { nowMs, availabilityConfig: deps.availabilityConfig || null, capacity, store: deps.store || null });
    if (!occ.ok) return { ok: false, error: occ.error || 'occupancy_read_failed' };
    occByDate.set(date, occ);
    for (const b of occ.bookings.values()) {
      const d = availability.isoDateParts(b && b.preferredDate);
      if (d && d.iso === date) bookings.push(b);
    }
  }
  const requestCapacity = (date, startTime) => {
    const occ = occByDate.get(date);
    return occ ? CE.evaluateRequestCapacity({ occupancy: occ, date, startTime, policy, availabilityConfig: deps.availabilityConfig || null, now: deps.now || null }) : null;
  };
  const groups = groupBookingRequests(bookings, { doc, nowMs, sort, direction, requestCapacity });
  return {
    ok: true,
    contractVersion: CONTRACT_VERSION,
    view: 'grouped_requests',
    from: dates[0],
    days: dates.length,
    policyActive: false,
    // Approved booking policy for display (QuickOps Commercial Workspace).
    // Request limits shown above stay the limits IN FORCE until a policy is
    // activated by its own release.
    approvedPolicy: deps.approvedPolicy ? { maxRequestsPerWindow: deps.approvedPolicy.maxRequestsPerWindow, approvalVersion: deps.approvedPolicy.approvalVersion || null, active: false } : null,
    sortKeys: SORT_KEYS,
    groups,
    totals: {
      potentialCents: groups.reduce((n, g) => n + g.revenue.potentialCents, 0),
      confirmedCents: groups.reduce((n, g) => n + g.revenue.confirmedCents, 0),
    },
  };
}

/** Read-only Confirmed Schedule for one date. */
async function loadConfirmedSchedule({ date }, deps = {}) {
  const parts = availability.isoDateParts(date);
  if (!parts) return { ok: false, error: 'invalid_date' };
  const SD = require('./service-durations');
  const loaded = deps.doc ? { ok: true, doc: deps.doc } : await SD.loadServiceDurations();
  if (!loaded || !loaded.ok) return { ok: false, error: 'configuration_read_failed' };
  const capacity = loaded.doc && loaded.doc.approved ? loaded.doc.approved.capacity : null;
  const occ = await CE.readDayOccupancy(parts.iso, { nowMs: deps.nowMs || Date.now(), availabilityConfig: deps.availabilityConfig || null, capacity, store: deps.store || null });
  const schedule = CE.buildConfirmedSchedule(occ, { capacity });
  if (!schedule.ok) return schedule;
  const strip = (x) => { const { bookingId, ...rest } = x; return rest; };
  return { ...schedule, view: 'confirmed_schedule', confirmed: schedule.confirmed.map(strip), offerHolds: schedule.offerHolds.map(strip) };
}

module.exports = {
  CONTRACT_VERSION,
  SORT_KEYS,
  DEFAULT_SORT,
  VIEWS,
  VIEW_PREFERENCE_KEY,
  STATUS,
  MAX_DAYS,
  requestStatus,
  originalRequestOf,
  projectRequestItem,
  sortRequestItems,
  groupBookingRequests,
  loadRequestGroups,
  loadConfirmedSchedule,
};
