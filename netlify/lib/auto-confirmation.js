'use strict';

/**
 * Smart Auto-Confirmation V1.
 *
 * Gate (deployment environment only, see booking-runtime-gates):
 *   CD1_AUTO_CONFIRMATION = off (default) | shadow | enforce
 *     off      nothing here runs and nothing is read.
 *     shadow   after a new request is stored, its eligibility is evaluated
 *              and a PII-free decision line is logged. No record, index key
 *              or notification changes.
 *     enforce  effective only with atomic request capacity, confirmed
 *              capacity enforcement, duration enforcement and Postgres
 *              (otherwise shadow). An eligible request is confirmed through
 *              the ONE authoritative path: booking-confirm.confirmAppointment
 *              → confirmBookingTransition → checkout-capacity
 *              .protectConfirmation (bounded Postgres day lock, full approved
 *              interval checked against confirmed holders) → #436 CAS →
 *              notifyConfirmed (sent only by the transition winner, deduped
 *              by the notification ledger).
 *
 * Emergency switch (Owner Studio, no deployment): the document
 * cd1-ops-settings/auto-confirmation-control. New automatic confirmations run
 * only while it reads, strongly, as `running`. Missing, unreadable or invalid
 * → paused (fail safe to manual confirmation). It is re-checked inside the
 * day lock right before the CAS, so a pause stops even an attempt already in
 * flight. Pausing never touches existing reservations or the capacity gates.
 *
 * Eligibility (all required; anything doubtful → manual):
 *   - pending request, not a draft / test / archived, with a date and start
 *     that is not in the past, not expired;
 *   - cars only: no ceramic, RV, commercial / fleet or unsupported category,
 *     no quote / change / card-on-file still pending;
 *   - valid approved duration configuration; the request's interval is the
 *     exact, current owner-approved duration (no unknown add-on, no add-on
 *     whose manual-confirmation flag is required or undecided, no owner
 *     adjustment, no kept snapshot);
 *   - no unresolved legacy occupancy on that day (dayAutoConfirmEligibility);
 *   - every cell of the full interval free of confirmed holders;
 *   - with CD1_AUTO_CONFIRM_GEOGRAPHY=enforce: a verified location inside an
 *     owner-approved automatic territory (auto-confirm-geography.js). Coverage
 *     and fees never depend on this; doubtful locations stay manual.
 *
 * The historical autoConfirmAppointments setting is never read.
 */

const Gates = require('./booking-runtime-gates');

const MODES = Object.freeze({ OFF: 'off', SHADOW: 'shadow', ENFORCE: 'enforce' });
const CONTROL_STORE = 'cd1-ops-settings';
const CONTROL_KEY = 'auto-confirmation-control';
const CONTROL_VERSION = 1;
const RESUME_ACKNOWLEDGEMENT = 'Resume automatic confirmation of eligible requests';
const HISTORY_LIMIT = 50;
const ENGINE_VERSION = 1;

function autoConfirmMode(env = process.env) {
  return Gates.resolveRuntimeGates(env).autoConfirmation.effective;
}

function geographyMode(env = process.env) {
  try { return Gates.resolveRuntimeGates(env).autoConfirmGeography.effective; } catch { return MODES.ENFORCE; }
}

/** { mode, reasons (blocking only in enforce), observed (always, for logs) }. Never throws. */
function geographyCheck(booking, env) {
  const mode = geographyMode(env);
  if (mode === MODES.OFF) return { mode, reasons: [], observed: [] };
  let observed;
  try { observed = require('./auto-confirm-geography').geographyReasons(booking).reasons; } catch { observed = ['geo_unreadable']; }
  return { mode, reasons: mode === MODES.ENFORCE ? observed : [], observed };
}

/* --------------------------------------------------- emergency switch */

let _controlStoreOverride = null;
function setControlStoreOverride(store) { _controlStoreOverride = store || null; }

async function controlStore() {
  if (_controlStoreOverride) return _controlStoreOverride;
  return require('./tech-security').blobsStore(CONTROL_STORE);
}

function emptyControl() {
  return { version: CONTROL_VERSION, revision: 0, state: 'paused', updatedAt: null, updatedBy: null, reason: null, history: [] };
}

function validControl(doc) {
  return !!doc && typeof doc === 'object' && doc.version === CONTROL_VERSION
    && Number.isInteger(doc.revision) && doc.revision >= 0
    && (doc.state === 'running' || doc.state === 'paused');
}

/**
 * Strong read of the switch. { ok, running, paused, doc, etag, source }.
 * Never cached: a pause takes effect on the next decision.
 */
async function readControl() {
  try {
    const store = await controlStore();
    const { data, etag } = await require('./tech-security').readJsonStrong(store, CONTROL_KEY);
    if (data == null) return { ok: true, source: 'default', running: false, paused: true, doc: emptyControl(), etag: null };
    if (!validControl(data)) return { ok: false, error: 'control_invalid', running: false, paused: true };
    return { ok: true, source: 'stored', running: data.state === 'running', paused: data.state !== 'running', doc: data, etag: etag || null };
  } catch {
    return { ok: false, error: 'control_unreadable', running: false, paused: true };
  }
}

function projectControl(loaded, env = process.env) {
  const gate = Gates.resolveRuntimeGates(env).autoConfirmation;
  const doc = loaded && loaded.doc ? loaded.doc : null;
  return {
    verified: !!(loaded && loaded.ok),
    state: loaded && loaded.ok ? doc.state : 'paused',
    revision: doc ? doc.revision : null,
    updatedAt: doc ? doc.updatedAt : null,
    updatedBy: doc ? doc.updatedBy : null,
    reason: doc ? doc.reason : null,
    history: doc && Array.isArray(doc.history) ? doc.history.slice(-10) : [],
    gate,
    effective: gate.effective === MODES.ENFORCE && !!(loaded && loaded.ok && doc.state === 'running'),
    resumeAcknowledgement: RESUME_ACKNOWLEDGEMENT,
    statement: 'Pausing stops new automatic confirmations immediately. Existing appointments, reservations and capacity protection are not changed.',
  };
}

/**
 * Set the switch. Pausing needs nothing but an authenticated admin: it is
 * always allowed, even from a stale tab. Resuming needs the current revision
 * and the fixed acknowledgement.
 */
async function setControl({ state, expectedRevision = null, acknowledgement = null, reason = null, actor = 'admin', nowIso = new Date().toISOString() } = {}) {
  if (state !== 'running' && state !== 'paused') return { ok: false, statusCode: 400, error: 'invalid_state' };
  const store = await controlStore().catch(() => null);
  if (!store) return { ok: false, statusCode: 503, error: 'control_unavailable' };
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const loaded = await readControl();
    if (!loaded.ok && loaded.error === 'control_unreadable') return { ok: false, statusCode: 503, error: 'control_unavailable', userMessage: 'The switch could not be read. Automatic confirmation stays paused.' };
    const base = loaded.ok ? loaded.doc : emptyControl();
    if (state === 'running') {
      if (acknowledgement !== RESUME_ACKNOWLEDGEMENT) return { ok: false, statusCode: 400, error: 'acknowledgement_required', acknowledgement: RESUME_ACKNOWLEDGEMENT };
      if (expectedRevision == null || Math.floor(Number(expectedRevision)) !== base.revision) {
        return { ok: false, statusCode: 409, error: 'version_conflict', userMessage: 'The switch changed in another tab. Reload, then resume again.' };
      }
    }
    if (loaded.ok && base.state === state) return { ok: true, unchanged: true, doc: base };
    const history = (Array.isArray(base.history) ? base.history : []).concat([{ at: nowIso, by: actor, from: base.state, to: state, reason: reason ? String(reason).slice(0, 200) : null }]).slice(-HISTORY_LIMIT);
    const next = { version: CONTROL_VERSION, revision: base.revision + 1, state, updatedAt: nowIso, updatedBy: actor, reason: reason ? String(reason).slice(0, 200) : null, history };
    let result;
    try {
      if (loaded.ok && loaded.etag) result = await store.setJSON(CONTROL_KEY, next, { onlyIfMatch: loaded.etag });
      else if (loaded.ok && loaded.source === 'default') result = await store.setJSON(CONTROL_KEY, next, { onlyIfNew: true });
      else result = await store.setJSON(CONTROL_KEY, next); // invalid stored document: replace (fail-safe state is paused anyway)
    } catch {
      return { ok: false, statusCode: 503, error: 'control_write_failed', userMessage: state === 'paused' ? 'The pause could not be saved. Try again now.' : 'Nothing was changed.' };
    }
    if (result && result.modified === false) {
      if (state === 'paused') continue; // a pause always retries against the latest version
      return { ok: false, statusCode: 409, error: 'version_conflict' };
    }
    console.log('[auto-confirmation] control', { from: base.state, to: state, revision: next.revision });
    return { ok: true, doc: next };
  }
  return { ok: false, statusCode: 503, error: 'control_write_contended' };
}

/* --------------------------------------------------------- eligibility */

function lower(v) { return String(v || '').toLowerCase(); }

function vehiclesOf(booking) {
  const nested = booking && booking.service && Array.isArray(booking.service.vehicles) ? booking.service.vehicles : null;
  if (nested && nested.length) return nested;
  return Array.isArray(booking && booking.vehicles) ? booking.vehicles : [];
}

/** Cheap record checks that need no storage. Reasons, never PII. */
function recordReasons(booking, nowMs) {
  const reasons = [];
  if (!booking) return ['missing'];
  if (booking.isDraft === true || lower(booking.kind) === 'draft') reasons.push('draft');
  if (booking.archived || booking.isTest) reasons.push('archived_or_test');
  let commitment = 'unknown';
  try { commitment = require('./capacity-engine').commitmentOfBooking(booking); } catch { /* unknown */ }
  if (commitment === 'confirmed') reasons.push('already_confirmed');
  else if (commitment !== 'requested' || lower(booking.appointmentStatus) !== 'pending_review') reasons.push('not_pending');
  const availability = require('./operational-availability');
  const parts = availability.isoDateParts(booking.preferredDate);
  const time = require('./booking-schedule').normalizePreferredTime(booking.preferredTime);
  if (!parts || !time) reasons.push('no_schedule');
  else if (parts.iso < availability.businessTodayIso('America/New_York', new Date(nowMs))) reasons.push('start_in_past');
  const vs = vehiclesOf(booking);
  if (!vs.length) reasons.push('no_vehicles');
  for (const v of vs) {
    const cat = lower(v && (v.cat || v.category)) || 'cars';
    const cls = lower(v && (v.tierKey || v.tier || v.classId));
    if (cat === 'rv' || cat === 'rvs') reasons.push('special_service_rv');
    else if (cat === 'commercial' || cat === 'fleet' || cls.startsWith('cv_')) reasons.push('commercial_vehicle');
    else if (cat !== 'cars') reasons.push('unsupported_category');
    const pkg = lower(v && (v.pkgId || v.packageId));
    if (pkg.startsWith('ceramic')) reasons.push('special_service_ceramic');
  }
  if (lower(booking.serviceFamily) === 'ceramic_coating') reasons.push('special_service_ceramic');
  if (booking.quoteRequired === true || booking.requiresQuote === true) reasons.push('quote_required');
  if (booking.customerChangePending === true || booking.packageChangeRequested === true || booking.addonsRequested === true || booking.vehicleChangeRequested === true) reasons.push('change_request_pending');
  if (booking.cardOnFileRequired === true && lower(booking.cardOnFileStatus) !== 'saved') reasons.push('card_on_file_pending');
  try {
    const st = require('./request-expiry').expiryState(booking, nowMs);
    if (st.expirable) reasons.push('request_expired');
  } catch { /* expiry module unavailable: no claim */ }
  return [...new Set(reasons)];
}

/** Reasons from a duration plan's snapshot (never PII). */
function durationReasons(plan) {
  if (!plan) return ['duration_not_planned'];
  if (!plan.ok) return [plan.error || 'duration_not_plannable'];
  const s = plan.durationSnapshot || {};
  const reasons = [];
  if (s.manualReview) reasons.push(s.manualReview);
  if (s.source !== 'owner_approved') reasons.push(`duration_${s.source || 'unknown'}`);
  if (s.keptPreviousSnapshot) reasons.push('duration_kept_snapshot');
  if (!s.autoConfirmEligible && !reasons.length) reasons.push('duration_not_eligible');
  return [...new Set(reasons)];
}

/** Confirmed holders on each cell of the projected span. Throws when unreadable. */
async function capacityReasons(booking, patch, config, nowMs, deps) {
  const SlotIndex = require('./slot-index');
  const { capacityForSlot } = require('./booking-schedule');
  const DE = require('./duration-enforcement');
  const projected = { ...booking, ...(patch || {}), isDraft: false, kind: 'booking', appointmentStatus: 'confirmed', jobStatus: 'confirmed', status: 'Confirmed' };
  const { writes } = SlotIndex.spanWritesFor(projected);
  if (!writes.length) return ['no_span'];
  const id = String(booking.id || booking.bookingId);
  const cfg = DE.capacityConfig(config);
  const readOne = deps.readBooking || (async (x) => {
    const r = await require('./booking-repository').getBookingRecord(x, { requireStrong: true });
    return r && r.exists ? r.booking : null;
  });
  const CE = require('./capacity-engine');
  // Flexible Arrival Start: a holder whose exact interval is known and
  // disjoint may share a conservative cell (same rule as protectConfirmation).
  const scope = await require('./flexible-arrival-start').compatibleHoldersFor(projected, { nowMs, counts: require('./flexible-arrival-start').COUNTS.confirmed }).catch(() => null);
  const shared = scope && scope.ids ? scope.ids : new Set();
  for (const slot of writes) {
    const holds = (await SlotIndex.readSlotHolds(slot.slotDate, slot.slotTime, { excludeId: id, nowMs, bookedOnly: true }))
      .filter((h) => !shared.has(String(h.bookingId)));
    let confirmedHolders = 0;
    for (const h of holds) {
      const b = await readOne(String(h.bookingId));
      const c = b ? CE.commitmentOfBooking(b) : 'unknown';
      if (!b || c === 'confirmed' || c === 'unknown') confirmedHolders += 1;
    }
    if (confirmedHolders >= capacityForSlot(slot.slotDate, slot.slotTime, cfg, new Date(nowMs))) return ['capacity_conflict'];
  }
  return [];
}

async function readDay(booking, nowMs) {
  const CE = require('./capacity-engine');
  const SlotIndex = require('./slot-index');
  return CE.readDayOccupancy(booking.preferredDate, { nowMs, store: await SlotIndex.slotIndexStore() });
}

function dayReasonsFrom(booking, occ) {
  const DE = require('./duration-enforcement');
  const day = DE.dayAutoConfirmEligibility(occ, { excludeId: booking.id || booking.bookingId });
  return day.eligible ? [] : [day.reason || 'day_not_eligible'];
}

async function dayReasons(booking, nowMs) {
  return dayReasonsFrom(booking, await readDay(booking, nowMs));
}

/** Same-day travel feasibility (geography gate). Never throws; failure → manual reason. */
function sameDayGeoReasons(booking, occ) {
  try { return require('./auto-confirm-geography').sameDayTravelReasons(booking, occ); } catch { return ['geo_same_day_travel_unverified']; }
}

/**
 * Full eligibility for one request. Read-only. { eligible, reasons, plan }.
 * Reasons are short codes; the caller logs them without customer data.
 */
async function evaluate({ booking, env = process.env, nowMs = Date.now(), deps = {} } = {}) {
  const reasons = recordReasons(booking, nowMs);
  if (reasons.includes('missing')) return { eligible: false, reasons, plan: null };
  const geo = geographyCheck(booking, env);
  reasons.push(...geo.reasons);
  const DE = require('./duration-enforcement');
  const ctx = await (deps.loadDurationContext || DE.loadDurationContext)();
  if (!ctx || !ctx.ok) return { eligible: false, reasons: [...reasons, 'duration_configuration_unreadable'], plan: null };
  if (!ctx.ready) return { eligible: false, reasons: [...reasons, 'duration_configuration_not_ready'], plan: null };
  let config;
  try {
    const loaded = await (deps.loadAvailability || require('./ops-config').loadOperationalAvailability)();
    if (!loaded || !loaded.ok) return { eligible: false, reasons: [...reasons, 'availability_unreadable'], plan: null };
    config = loaded.config;
  } catch {
    return { eligible: false, reasons: [...reasons, 'availability_unreadable'], plan: null };
  }
  let plan = null;
  if (!reasons.includes('no_schedule') && !reasons.includes('no_vehicles')) {
    const flex = await DE.flexContextFor({ booking, date: booking.preferredDate, ctx, config, reason: 'confirm', env }).catch(() => null);
    plan = DE.planEnforcedOccupancy({ booking, date: booking.preferredDate, startTime: booking.preferredTime, config, ctx, reason: 'confirm', flex });
    reasons.push(...durationReasons(plan));
    if (plan && plan.ok) {
      try {
        const occ = await readDay(booking, nowMs);
        reasons.push(...dayReasonsFrom(booking, occ));
        if (geo.mode !== MODES.OFF) {
          const sameDay = sameDayGeoReasons(booking, occ);
          geo.observed.push(...sameDay);
          if (geo.mode === MODES.ENFORCE) reasons.push(...sameDay);
        }
      } catch {
        reasons.push('occupancy_unreadable');
        if (geo.mode === MODES.ENFORCE) reasons.push('geo_same_day_travel_unverified');
      }
      try { reasons.push(...await capacityReasons(booking, DE.planFields(plan), config, nowMs, deps)); } catch { reasons.push('capacity_unreadable'); }
    }
  }
  const unique = [...new Set(reasons)];
  return { eligible: unique.length === 0, reasons: unique, plan, geography: { mode: geo.mode, reasons: geo.observed } };
}

/* ------------------------------------------------------------- attempt */

function bookingRef(id) {
  const s = String(id || '');
  return s.length > 6 ? `…${s.slice(-6)}` : s;
}

/**
 * Inside the day lock, right before the CAS: the switch must still read
 * `running`, the plan the protector computed must be an exact eligible
 * interval, and the day must still have no unresolved legacy occupancy.
 */
function lockedGuard({ booking, nowMs, deps, env = process.env }) {
  return async (patch) => {
    const control = await (deps.readControl || readControl)();
    if (!control.ok || !control.running) return { ok: false, error: 'auto_confirm_paused', reasons: ['auto_confirm_paused'] };
    const geo = geographyCheck(booking, env);
    if (geo.reasons.length) return { ok: false, error: geo.reasons[0], reasons: geo.reasons };
    const snap = patch && patch.durationSnapshot;
    if (!snap || snap.autoConfirmEligible !== true || snap.manualReview) {
      return { ok: false, error: 'duration_not_eligible_at_confirmation', reasons: ['duration_not_eligible_at_confirmation'] };
    }
    try {
      const occ = await readDay(booking, nowMs);
      const day = dayReasonsFrom(booking, occ);
      if (day.length) return { ok: false, error: day[0], reasons: day };
      if (geo.mode === MODES.ENFORCE) {
        const sameDay = sameDayGeoReasons(booking, occ);
        if (sameDay.length) return { ok: false, error: sameDay[0], reasons: sameDay };
      }
    } catch {
      return { ok: false, error: 'occupancy_unreadable', reasons: ['occupancy_unreadable'] };
    }
    return { ok: true };
  };
}

/**
 * Called once after a new request is durably stored (submit-booking). Never
 * throws and never changes the request on failure: anything other than a
 * successful authoritative transition leaves it pending for a person.
 */
async function attemptAutoConfirmation({ bookingId, event = null, env = process.env, nowMs = Date.now(), deps = {} } = {}) {
  const mode = autoConfirmMode(env);
  if (mode === MODES.OFF) return { attempted: false, mode };
  const id = String(bookingId || '').trim();
  const log = (label, extra) => console.log(`[auto-confirmation] ${label}`, { bookingRef: bookingRef(id), mode, ...extra });
  try {
    let booking;
    try {
      const rec = deps.readBooking
        ? { exists: true, booking: await deps.readBooking(id) }
        : await require('./booking-repository').getBookingRecord(id, { requireStrong: true });
      booking = rec && rec.exists ? rec.booking : null;
    } catch {
      log('decision', { eligible: false, reasons: ['booking_unreadable'] });
      return { attempted: false, mode, eligible: false, reasons: ['booking_unreadable'] };
    }
    const control = await (deps.readControl || readControl)();
    const ev = await evaluate({ booking, env, nowMs, deps });
    const switchReasons = control.ok ? (control.running ? [] : ['auto_confirm_paused']) : ['auto_confirm_switch_unverified'];
    const decision = { eligible: ev.eligible, reasons: ev.reasons, switch: switchReasons[0] || 'running', geography: ev.geography && ev.geography.mode !== MODES.OFF ? ev.geography : undefined };
    if (mode !== MODES.ENFORCE) {
      log('shadow', decision);
      return { attempted: false, mode, shadow: true, ...decision };
    }
    if (switchReasons.length || !ev.eligible) {
      log('decision', { ...decision, reasons: [...switchReasons, ...ev.reasons] });
      return { attempted: false, mode, ...decision, reasons: [...switchReasons, ...ev.reasons] };
    }
    const nowIso = new Date(nowMs).toISOString();
    const snap = ev.plan && ev.plan.durationSnapshot;
    const confirm = deps.confirmAppointment || require('./booking-confirm').confirmAppointment;
    const r = await confirm({
      bookingId: id,
      by: 'auto_confirmation',
      source: 'auto_confirmation',
      event,
      env,
      transitionEnv: env,
      notifyAdmin: true,
      extraPatch: {
        confirmationSource: 'auto_confirmation',
        autoConfirmedAt: nowIso,
        autoConfirmation: { engineVersion: ENGINE_VERSION, decidedAt: nowIso, approvalVersion: snap ? snap.approvalVersion ?? null : null },
      },
      guard: lockedGuard({ booking, nowMs, deps, env }),
    });
    const outcome = r && r.ok ? (r.transitioned ? 'confirmed' : 'already_confirmed') : ((r && r.error) || 'confirm_failed');
    log('result', { outcome, notification: r && r.notification ? r.notification.status : null });
    return { attempted: true, mode, eligible: true, confirmed: !!(r && r.ok && r.transitioned), outcome, booking: r && r.ok ? r.booking : null, notification: r && r.notification ? r.notification : null };
  } catch (err) {
    log('error', { error: String(err && err.message || err).slice(0, 80) });
    return { attempted: false, mode, error: 'auto_confirm_failed' };
  }
}

/* -------------------------------------------------- Owner Studio actions */

const AUTO_CONFIRM_ACTIONS = Object.freeze([
  'get_auto_confirmation_control',
  'pause_auto_confirmation',
  'resume_auto_confirmation',
]);

async function autoConfirmationAction(action, body = {}, actor = 'admin', meta = {}) {
  const env = meta.env || process.env;
  if (!AUTO_CONFIRM_ACTIONS.includes(action)) return { statusCode: 400, body: { ok: false, error: 'unknown_action' } };
  if (action === 'get_auto_confirmation_control') {
    const loaded = await readControl();
    return { statusCode: 200, body: { ok: true, autoConfirmation: projectControl(loaded, env) } };
  }
  const state = action === 'pause_auto_confirmation' ? 'paused' : 'running';
  const r = await setControl({ state, expectedRevision: body.expectedRevision, acknowledgement: body.acknowledgement, reason: body.reason, actor });
  if (!r.ok) return { statusCode: r.statusCode || 503, body: { ok: false, error: r.error, userMessage: r.userMessage || null, acknowledgement: r.acknowledgement || undefined } };
  const loaded = await readControl();
  return { statusCode: 200, body: { ok: true, unchanged: !!r.unchanged, autoConfirmation: projectControl(loaded, env) } };
}

module.exports = {
  MODES,
  CONTROL_KEY,
  RESUME_ACKNOWLEDGEMENT,
  AUTO_CONFIRM_ACTIONS,
  autoConfirmMode,
  readControl,
  setControl,
  projectControl,
  evaluate,
  attemptAutoConfirmation,
  autoConfirmationAction,
  setControlStoreOverride,
  // exposed for tests
  recordReasons,
  durationReasons,
  geographyCheck,
  lockedGuard,
};
