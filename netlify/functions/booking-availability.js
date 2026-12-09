/**
 * Public booking availability contract for the customer calendar.
 * Same canonical resolver as submit-booking (server remains authoritative).
 *
 * Read-only: GET only. No Blob/DB mutations. No Stripe/payment imports.
 * Cache-Control: no-store (via jsonCors) so capacity-sensitive nearby/check
 * responses are never served stale from an intermediary cache after a booking.
 */
require('../lib/runtime-isolation').enforceRuntimeIsolation();
const { jsonCors } = require('../lib/tech-security');
const { loadOperationalAvailability } = require('../lib/ops-config');
const {
  projectPublicAvailability,
  findNearbyOpenings,
  slotsForDate,
  validateBookingSchedule,
  isoDateParts,
} = require('../lib/operational-availability');
const { buildOccupancyMap, hasSlotConflict, startFitsDemand, pickEligibleStart } = require('../lib/booking-schedule');
const { resolveOperationalSlot, arrivalWindowForSlot } = require('../lib/arrival-windows');
const { listBookingsForSlotLockStrict } = require('../lib/ops-db');
const { enforcePublicRateLimit } = require('../lib/public-rate-limit');

const MAX_NEARBY_LIMIT = 8;
const MAX_NEARBY_HORIZON_DAYS = 28;
const DEFAULT_NEARBY_HORIZON_DAYS = 21;

function queryOf(event) {
  return (event && event.queryStringParameters) || {};
}

function clampInt(raw, { min, max, fallback }) {
  const n = Math.floor(Number(raw));
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

function publicJson(status, body) {
  // jsonCors already sets Cache-Control: no-store
  return jsonCors(status, body);
}

/** Customer-safe recovery message when the schedule configuration cannot be read. */
const AVAILABILITY_UNAVAILABLE_MESSAGE = 'Live scheduling is temporarily unavailable, so no dates can be offered right now. Please try again in a minute, or call or text (551) 389-3986 and we will book you directly.';

function availabilityUnavailable(loaded) {
  return publicJson(503, {
    ok: false,
    status: 'unavailable',
    error: 'availability_unavailable',
    retryable: loaded && loaded.retryable !== false,
    userMessage: AVAILABILITY_UNAVAILABLE_MESSAGE,
  });
}

function safeError(status, error) {
  return publicJson(status, { ok: false, error });
}

function demandFromQuery(q) {
  return {
    durationMinutes: clampInt(q.durationMinutes, { min: 0, max: 24 * 60, fallback: 0 }),
    companionInterior: q.companionInterior === '1' || q.companionInterior === 'true',
  };
}

/**
 * Duration enforcement for the public calendar (CD1_DURATION_ENFORCEMENT).
 *   enforce: a start is offered only when the cart's approved occupied
 *     interval fits (single team, every touched cell free, working hours).
 *     The cart comes from the `services` parameter; a missing or unreadable
 *     cart is planned conservatively (until the end of the day). A
 *     configuration read failure is 503 (never a false opening). An
 *     unapproved configuration keeps the existing calendar.
 *   shadow: the existing answer is returned; the enforced answer is logged.
 *   off: unchanged.
 * Returns { mode, ctx } where ctx is set only when enforcing.
 */
async function durationEnforcementFor() {
  const DE = require('../lib/duration-enforcement');
  const mode = DE.durationMode();
  if (mode === DE.MODES.OFF) return { DE, mode, ctx: null };
  const ctx = await DE.loadDurationContext();
  if (mode === DE.MODES.ENFORCE) {
    if (!ctx.ok) return { DE, mode, ctx: null, unavailable: true };
    if (!ctx.ready) {
      DE.noteConfigurationBlocked(ctx.blockers);
      return { DE, mode, ctx: null };
    }
    return { DE, mode, ctx };
  }
  return { DE, mode, ctx: ctx.ok && ctx.ready ? ctx : null, shadow: true };
}

/**
 * Flexible Arrival Start (CD1_FLEXIBLE_ARRIVAL_START, off by default): holders
 * of each date, so a start may trail its slot by up to 60 minutes. Empty map
 * when the gate is not effective (unchanged calendar).
 *
 * Reads are bounded: dates without occupancy need no read; busy dates are
 * read DAY_READ_CONCURRENCY at a time, in date order, at most
 * MAX_FLEX_DAYS_PER_REQUEST per request. stopWhen(map, lastDate) ends the
 * reading early once later dates cannot change the answer. A date whose
 * holders cannot be read, or that is not read, stays cell-only (conservative:
 * never a false opening).
 */
async function flexDaysFor(de, dates, occupancy, config, { stopWhen = null } = {}) {
  const map = new Map();
  if (!de || !de.ctx) return map;
  const Flex = require('../lib/flexible-arrival-start');
  const lanesOn = require('../lib/capacity-lanes').lanesActive();
  if (!Flex.flexActive() && !lanesOn) return map;
  const busy = new Set(Object.keys(occupancy || {}).map((k) => k.split('|')[0]));
  const supported = lanesOn ? dates.slice() : dates.filter((date) => Flex.dateSupportsFlex(de.ctx.capacity, date, config));
  for (const date of supported) if (!busy.has(date)) map.set(date, { holders: [] });
  const busyDates = supported.filter((date) => busy.has(date)).slice(0, Flex.MAX_FLEX_DAYS_PER_REQUEST);
  if (!busyDates.length) return map;
  const store = await require('../lib/slot-index').slotIndexStore();
  for (let i = 0; i < busyDates.length; i += Flex.DAY_READ_CONCURRENCY) {
    const chunk = busyDates.slice(i, i + Flex.DAY_READ_CONCURRENCY);
    const loaded = await Flex.mapBounded(chunk, Flex.DAY_READ_CONCURRENCY, (date) => de.DE.flexContextFor({ booking: { id: 'availability-probe' }, date, ctx: de.ctx, config, reason: 'availability', store }).catch(() => null));
    chunk.forEach((date, k) => { if (loaded[k]) map.set(date, loaded[k]); });
    if (stopWhen && stopWhen(map, chunk[chunk.length - 1])) break;
  }
  return map;
}

function enforcedFit(de, q, demand, iso, slot, occupancy, config, flexDays = null) {
  return de.DE.enforcedStartFits({
    excludeId: q.excludeId || null,
    flexDay: flexDays && flexDays.get(iso) ? flexDays.get(iso) : null,
    arrivalWindow: String(q.preferredArrivalWindow || q.window || '').trim() || arrivalWindowForSlot(slot) || null,
    vehicles: de.DE.parseServicesParam(q.services),
    durationMinutes: demand.durationMinutes,
    companionInterior: demand.companionInterior,
    date: iso,
    slot,
    occupancy,
    config,
    ctx: de.ctx,
  });
}

function pickEnforcedStart(de, q, demand, date, eligible, occupancy, config, flexDays = null) {
  let firstFailure = null;
  for (const slot of eligible || []) {
    const fit = enforcedFit(de, q, demand, date, slot, occupancy, config, flexDays);
    if (fit.ok) return { slot, failure: null };
    if (!firstFailure && fit.error !== 'booking_slot_unavailable') firstFailure = fit;
  }
  return { slot: null, failure: firstFailure };
}

/** Bound on the legacy full-store scan (same default as submit-booking). */
const DEFAULT_OCCUPANCY_SCAN_TIMEOUT_MS = 8000;

function occupancyScanTimeoutMs(env = process.env) {
  const raw = env.SLOT_SCAN_TIMEOUT_MS;
  if (raw != null && String(raw).trim() !== '') {
    const n = Math.round(Number(raw));
    if (Number.isFinite(n) && n > 0) return n;
  }
  return DEFAULT_OCCUPANCY_SCAN_TIMEOUT_MS;
}

function withTimeout(promise, ms) {
  let timer = null;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error('occupancy_scan_timeout')), ms);
    if (timer && typeof timer.unref === 'function') timer.unref();
  });
  return Promise.race([promise, timeout]).finally(() => { if (timer) clearTimeout(timer); });
}

/**
 * Occupancy for recovery suggestions. Fails closed: when neither the slot
 * index nor a complete, bounded store scan can answer, the result is
 * { ok: false } — never an empty map that would make occupied windows look
 * free. The index answers all requested dates or nothing (one failed date
 * fails the whole read), so partial occupancy is never returned.
 */
async function occupancyForDates(dates) {
  let indexReason = null;
  try {
    const { indexedOccupancyForDates } = require('../lib/slot-index');
    const indexed = await indexedOccupancyForDates(dates);
    if (indexed.ok) return { ok: true, occupancy: indexed.occupancy, source: 'index' };
    indexReason = indexed.reason || 'index_unavailable';
  } catch (err) {
    indexReason = 'index_threw';
  }
  try {
    const bookings = await withTimeout(listBookingsForSlotLockStrict(), occupancyScanTimeoutMs());
    return { ok: true, occupancy: buildOccupancyMap(bookings), source: 'scan' };
  } catch (err) {
    console.warn('[booking-availability] occupancy_unverified', {
      index: indexReason,
      scan: err && err.message ? String(err.message).slice(0, 120) : 'scan_failed',
    });
    return { ok: false, reason: 'occupancy_unverified' };
  }
}

/** Customer-safe message when live openings cannot be verified. */
const OCCUPANCY_UNVERIFIED_MESSAGE = 'We could not check which times are still open right now, so no time was suggested. Please try again in a minute, or call or text (551) 389-3986 and we will book you directly.';

function occupancyUnverified() {
  return publicJson(503, {
    ok: false,
    error: 'booking_verification_unavailable',
    retryable: true,
    userMessage: OCCUPANCY_UNVERIFIED_MESSAGE,
  });
}

/** The ISO days findNearbyOpenings can reach, so the slot index is read once per day. */
function horizonDates(fromDate, horizonDays) {
  const start = isoDateParts(fromDate);
  if (!start) return [];
  const dates = [];
  const cursor = new Date(Date.UTC(start.y, start.mo - 1, start.d));
  for (let i = 0; i <= horizonDays; i += 1) {
    dates.push(cursor.toISOString().slice(0, 10));
    cursor.setUTCDate(cursor.getUTCDate() + 1);
  }
  return dates;
}

exports.handler = async (event) => {
  try {
    if (event.httpMethod === 'OPTIONS') return publicJson(204, {});
    if (event.httpMethod !== 'GET') {
      return safeError(405, 'method_not_allowed');
    }

    const rate = await enforcePublicRateLimit(event, {
      endpoint: 'booking-availability',
      cors: true,
    }).catch(() => ({ blocked: false, allowed: true }));
    if (rate && rate.blocked) {
      return rate.response || safeError(429, 'rate_limited');
    }

    // Fail closed: a configuration we could not read must never become the
    // legacy calendar (that would silently reopen closed dates).
    const loaded = await loadOperationalAvailability();
    if (!loaded.ok) return availabilityUnavailable(loaded);
    const config = loaded.config;
    const q = queryOf(event);
    const action = String(q.action || 'snapshot').trim() || 'snapshot';

    if (action === 'snapshot' || action === 'resolve') {
      return publicJson(200, projectPublicAvailability(config));
    }

    if (action === 'slots_for_date') {
      const iso = String(q.date || '').trim();
      if (!isoDateParts(iso)) return safeError(400, 'invalid_date');
      const slots = slotsForDate(iso, config);
      return publicJson(200, {
        ok: true,
        date: iso,
        slots,
      });
    }

    if (action === 'validate') {
      const date = String(q.preferredDate || q.date || '').trim();
      const time = String(q.preferredTime || q.time || '').trim();
      if (!isoDateParts(date)) return safeError(400, 'invalid_date');
      const v = validateBookingSchedule(date, time, { config });
      return publicJson(200, { ok: true, validation: v });
    }

    if (action === 'nearby') {
      const fromDate = String(q.fromDate || q.preferredDate || q.date || '').trim();
      if (fromDate && !isoDateParts(fromDate)) return safeError(400, 'invalid_date');
      const limit = clampInt(q.limit, { min: 1, max: MAX_NEARBY_LIMIT, fallback: 6 });
      const horizonDays = clampInt(q.horizonDays, {
        min: 7,
        max: MAX_NEARBY_HORIZON_DAYS,
        fallback: DEFAULT_NEARBY_HORIZON_DAYS,
      });
      const demand = demandFromQuery(q);
      const de = await durationEnforcementFor();
      if (de.unavailable) return occupancyUnverified();
      const occ = await occupancyForDates(horizonDates(fromDate, horizonDays));
      if (!occ.ok) return occupancyUnverified();
      const occupancy = occ.occupancy;
      if (de.mode === de.DE.MODES.ENFORCE && de.ctx) {
        // On a flexible date the slot's own cell may be held by the tail of an
        // earlier job; acceptsStart (exact intervals) decides there instead.
        const openingsWith = (flexDays) => findNearbyOpenings(fromDate, de.DE.capacityConfig(config), {
          limit,
          horizonDays,
          occupancy: flexDays.size
            ? Object.fromEntries(Object.entries(occupancy).filter(([k]) => !flexDays.has(k.split('|')[0])))
            : occupancy,
          acceptsStart: (iso, slot) => enforcedFit(de, q, demand, iso, slot, occupancy, config, flexDays).ok,
        });
        // Openings come in date order: once "limit" of them lie on or before the
        // last date read, unread later dates cannot change the answer.
        const flexDays = await flexDaysFor(de, horizonDates(fromDate, horizonDays), occupancy, config, {
          stopWhen: (map, lastDate) => {
            const found = openingsWith(map);
            return found.length >= limit && found[found.length - 1].preferredDate <= lastDate;
          },
        });
        const enforcedOpenings = openingsWith(flexDays).map((opening) => ({
          ...opening,
          preferredArrivalWindow: arrivalWindowForSlot(opening.preferredTime) || null,
        }));
        return publicJson(200, { ok: true, openings: enforcedOpenings });
      }
      const openings = findNearbyOpenings(fromDate, config, {
        limit,
        horizonDays,
        occupancy,
        acceptsStart: demand.durationMinutes > 120
          ? (iso, slot) => startFitsDemand(iso, slot, {
            durationMinutes: demand.durationMinutes,
            companionInterior: demand.companionInterior,
            occupancy,
            config,
          }).ok
          : null,
      }).map((opening) => ({
        ...opening,
        preferredArrivalWindow: arrivalWindowForSlot(opening.preferredTime) || null,
      }));
      return publicJson(200, { ok: true, openings });
    }

    if (action === 'selection') {
      const date = String(q.preferredDate || q.date || '').trim();
      const window = String(q.preferredArrivalWindow || q.window || '').trim();
      if (!isoDateParts(date)) return safeError(400, 'invalid_date');
      const demand = demandFromQuery(q);
      const slots = slotsForDate(date, config);
      const resolved = resolveOperationalSlot(date, window, slots);
      if (!resolved.ok) {
        return publicJson(200, { ok: true, available: false, error: resolved.error });
      }
      const de = await durationEnforcementFor();
      if (de.unavailable) return occupancyUnverified();
      const occ = await occupancyForDates(horizonDates(date, 7));
      if (!occ.ok) return occupancyUnverified();
      const occupancy = occ.occupancy;
      if (de.mode === de.DE.MODES.ENFORCE && de.ctx) {
        const flexDays = await flexDaysFor(de, [date], occupancy, config);
        const enforced = pickEnforcedStart(de, q, demand, date, resolved.eligible, occupancy, config, flexDays);
        if (!enforced.slot) {
          return publicJson(200, {
            ok: true,
            available: false,
            error: enforced.failure ? enforced.failure.error : 'booking_slot_unavailable',
            userMessage: (enforced.failure && enforced.failure.userMessage) || null,
            nextValidStart: null,
            preferredDate: date,
            preferredArrivalWindow: window,
          });
        }
        return publicJson(200, {
          ok: true,
          available: true,
          preferredDate: date,
          preferredTime: enforced.slot,
          preferredArrivalWindow: window,
        });
      }
      const picked = pickEligibleStart(date, resolved.eligible, {
        durationMinutes: demand.durationMinutes,
        companionInterior: demand.companionInterior,
        occupancy,
        config,
      });
      if (de.shadow && de.ctx) {
        const enforced = pickEnforcedStart(de, q, demand, date, resolved.eligible, occupancy, config);
        console.log('[duration-enforcement] shadow', {
          label: 'availability_selection',
          cart: q.services ? 'provided' : 'missing',
          liveAvailable: !!picked.slot,
          enforcedAvailable: !!enforced.slot,
          sameStart: (picked.slot || null) === (enforced.slot || null),
        });
      }
      if (!picked.slot) {
        const failure = picked.durationFailure;
        return publicJson(200, {
          ok: true,
          available: false,
          error: failure ? (failure.error || 'ceramic_duration_exceeds_day') : 'booking_slot_unavailable',
          userMessage: (failure && failure.userMessage) || null,
          nextValidStart: (failure && failure.nextValidStart) || null,
          preferredDate: date,
          preferredArrivalWindow: window,
        });
      }
      return publicJson(200, {
        ok: true,
        available: true,
        preferredDate: date,
        preferredTime: picked.slot,
        preferredArrivalWindow: window,
      });
    }

    if (action === 'check_slot') {
      const date = String(q.preferredDate || q.date || '').trim();
      const time = String(q.preferredTime || q.time || '').trim();
      if (!isoDateParts(date)) return safeError(400, 'invalid_date');
      const v = validateBookingSchedule(date, time, { config });
      if (!v.ok) {
        return publicJson(200, { ok: true, available: false, error: v.error, validation: v });
      }
      let conflict = false;
      const de = await durationEnforcementFor();
      if (de.unavailable) return occupancyUnverified();
      if (de.mode === de.DE.MODES.ENFORCE && de.ctx) {
        const Flex = require('../lib/flexible-arrival-start');
        if (require('../lib/capacity-lanes').lanesActive() || (Flex.flexActive() && Flex.dateSupportsFlex(de.ctx.capacity, v.preferredDate, config))) {
          // Flexible start: exact intervals of the date's holders decide.
          const flexDay = await de.DE.flexContextFor({ booking: { id: q.excludeId || 'availability-probe' }, date: v.preferredDate, ctx: de.ctx, config, reason: 'availability', store: await require('../lib/slot-index').slotIndexStore() });
          if (!flexDay) return occupancyUnverified();
          const fit = enforcedFit(de, { ...q }, demandFromQuery(q), v.preferredDate, v.preferredTime, {}, config, new Map([[v.preferredDate, flexDay]]));
          if (!fit.ok && fit.error !== 'booking_slot_unavailable') return publicJson(200, { ok: true, available: false, error: fit.error, userMessage: fit.userMessage || null, validation: v });
          // A plan without a flexible start (unknown duration, special service)
          // falls through to the cell check below.
          if (!fit.ok || fit.plannedStart !== undefined) {
            return publicJson(200, { ok: true, available: !!fit.ok, error: fit.ok ? null : 'booking_slot_unavailable', validation: v });
          }
        }
        const virtual = {
          id: 'availability-probe',
          vehicles: de.DE.parseServicesParam(q.services) || [{ cat: 'unknown' }],
          appointmentDurationMinutes: demandFromQuery(q).durationMinutes || null,
        };
        const plan = de.DE.planEnforcedOccupancy({ booking: virtual, date: v.preferredDate, startTime: v.preferredTime, config, ctx: de.ctx, reason: 'availability', reuseSnapshot: false });
        if (!plan.ok) return publicJson(200, { ok: true, available: false, error: plan.error, userMessage: plan.userMessage || null, validation: v });
        try {
          const { indexedSlotConflict } = require('../lib/slot-index');
          const days = plan.appointmentSchedule && plan.appointmentSchedule.multiDay ? plan.appointmentSchedule.days : [{ date: v.preferredDate, slots: plan.cells }];
          for (const day of days) {
            for (const cell of day.slots || []) {
              const indexed = await indexedSlotConflict(day.date, cell, { excludeId: q.excludeId || null, config: de.DE.capacityConfig(config) });
              if (!indexed.ok) throw new Error('index_unavailable');
              if (indexed.conflict) conflict = true;
            }
          }
        } catch (err) {
          console.warn('[booking-availability] check_slot_unverified', err && err.message ? String(err.message).slice(0, 120) : 'failed');
          return occupancyUnverified();
        }
        return publicJson(200, { ok: true, available: !conflict, error: conflict ? 'booking_slot_unavailable' : null, validation: v });
      }
      try {
        const { indexedSlotConflict } = require('../lib/slot-index');
        const indexed = await indexedSlotConflict(v.preferredDate, v.preferredTime, {
          excludeId: q.excludeId || null,
          config,
        });
        if (indexed.ok) {
          conflict = indexed.conflict;
        } else {
          const bookings = await withTimeout(listBookingsForSlotLockStrict(), occupancyScanTimeoutMs());
          conflict = hasSlotConflict(
            bookings,
            v.preferredDate,
            v.preferredTime,
            q.excludeId || null,
            Date.now(),
            config
          );
        }
      } catch (err) {
        // Fail closed: an unverifiable slot is never reported as available.
        console.warn('[booking-availability] check_slot_unverified', err && err.message ? String(err.message).slice(0, 120) : 'failed');
        return occupancyUnverified();
      }
      return publicJson(200, {
        ok: true,
        available: !conflict,
        error: conflict ? 'booking_slot_unavailable' : null,
        validation: v,
      });
    }

    return safeError(400, 'unknown_action');
  } catch (_) {
    return safeError(500, 'availability_unavailable');
  }
};
