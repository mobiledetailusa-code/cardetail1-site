'use strict';

/**
 * Booking runtime gates: what is ACTIVE at runtime, separate from what the
 * owner proposed (draft) or approved (Booking Policy Manager).
 *
 * Every gate defaults to off. Gates are read only from deployment
 * environment variables; there is no administrative activation action.
 * Approving a policy never activates anything.
 *
 * A gate is effective only when the capability is implemented in this
 * release AND every safety dependency is satisfied. Otherwise it resolves to
 * its safe fallback and lists the blockers.
 *
 *   requestCapacity      CD1_REQUEST_CAPACITY_MODE = off | atomic | policy
 *                        atomic: current per-window capacity, enforced under
 *                          the Postgres day lock with strongly consistent
 *                          reads (corrects the stale-read checkout defect)
 *                        policy: approved request limit (e.g. 5) via the
 *                          request ledger — BLOCKED until confirmed capacity
 *                          enforcement is active (manual confirmation must not
 *                          bypass operational capacity)
 *   confirmedCapacity    CD1_CONFIRMED_CAPACITY_ENFORCEMENT — every confirmation
 *                        (Confirm, Confirm & Assign, QuickOps, Jobs Board,
 *                        update-booking, offer acceptance) acquires the
 *                        booking's cells under the day lock before the
 *                        #436 transition. Requires atomic request capacity.
 *   durationEnforcement  CD1_DURATION_ENFORCEMENT = off | shadow | enforce
 *                        shadow: approved-duration plan computed and logged
 *                          next to the live decision; nothing changes
 *                        enforce: occupancy is the approved occupied interval
 *                          (duration-enforcement.js). Requires atomic request
 *                          capacity AND confirmed capacity enforcement (the
 *                          bounded Postgres day lock on every writer);
 *                          otherwise it falls back to shadow
 *   alternativeOffers    CD1_ALTERNATIVE_OFFERS            — not implemented
 *   autoConfirmation     CD1_AUTO_CONFIRMATION = off | shadow | enforce
 *                        shadow: eligibility is evaluated after each new
 *                          request and logged (PII-free); nothing changes
 *                        enforce: an eligible request is confirmed through the
 *                          authoritative transition under the day lock
 *                          (auto-confirmation.js). Requires atomic request
 *                          capacity, confirmed capacity enforcement, duration
 *                          enforcement and Postgres; otherwise it falls back
 *                          to shadow. Even when effective it runs only while
 *                          the owner's emergency switch reads "running".
 *   requestExpiry        CD1_REQUEST_EXPIRY = off | shadow | enforce
 *                        pending requests expire after the approved validity
 *                          (24 h) and release only their own occupancy
 *                          (request-expiry.js). enforce requires atomic request
 *                          capacity, confirmed capacity enforcement and
 *                          Postgres; otherwise it falls back to shadow.
 *   flexibleArrivalStart CD1_FLEXIBLE_ARRIVAL_START = off | enforce
 *                        enforce: a new plan may start up to 60 minutes after
 *                          its operational slot, inside the arrival window
 *                          (flexible-arrival-start.js). Requires duration
 *                          enforcement to be effective (`enforce`); otherwise
 *                          it resolves to off. Off never moves or shortens an
 *                          existing flexible reservation.
 *   capacityLanes        CD1_CAPACITY_LANES = off | enforce
 *                        enforce: the owner-approved team capacity (lanes per
 *                          market, weekday, date and arrival window) is used for
 *                          simultaneous appointments (capacity-lanes.js).
 *                          Requires duration enforcement to be effective;
 *                          otherwise it resolves to off (one team everywhere).
 *
 *   autoConfirmGeography CD1_AUTO_CONFIRM_GEOGRAPHY = off | shadow | enforce
 *                        Geographic eligibility for automatic confirmation only
 *                          (auto-confirm-geography.js). It can only send more
 *                          requests to manual review, so enforce has no
 *                          prerequisites. Coverage and fees are unaffected.
 *
 * The historical autoConfirmAppointments flag is never read.
 */

const IMPLEMENTED = Object.freeze({
  requestCapacityAtomic: true,
  requestCapacityPolicy: false,
  confirmedCapacity: true,
  durationEnforcement: true,
  alternativeOffers: false,
  autoConfirmation: true,
  requestExpiry: true,
  flexibleArrivalStart: true,
  capacityLanes: true,
  autoConfirmGeography: true,
});

const ENV = Object.freeze({
  requestCapacity: 'CD1_REQUEST_CAPACITY_MODE',
  confirmedCapacity: 'CD1_CONFIRMED_CAPACITY_ENFORCEMENT',
  durationEnforcement: 'CD1_DURATION_ENFORCEMENT',
  alternativeOffers: 'CD1_ALTERNATIVE_OFFERS',
  autoConfirmation: 'CD1_AUTO_CONFIRMATION',
  requestExpiry: 'CD1_REQUEST_EXPIRY',
  flexibleArrivalStart: 'CD1_FLEXIBLE_ARRIVAL_START',
  capacityLanes: 'CD1_CAPACITY_LANES',
  autoConfirmGeography: 'CD1_AUTO_CONFIRM_GEOGRAPHY',
});

const ON = new Set(['1', 'true', 'on', 'enabled']);

function flag(env, name) {
  return ON.has(String((env && env[name]) || '').trim().toLowerCase());
}

function postgresConfigured(env) {
  return !!String((env && env.DATABASE_URL) || '').trim();
}

function boolGate(env, key, implemented, extraBlockers = []) {
  const requested = flag(env, ENV[key]);
  const blockers = [];
  if (requested && !implemented) blockers.push('not_implemented_in_this_release');
  if (requested) blockers.push(...extraBlockers);
  return { requested, effective: requested && blockers.length === 0, blockers, env: ENV[key] };
}

/**
 * @param {object} env process.env-like
 * @param {{ policyApproved?: boolean }} ctx
 */
function resolveRuntimeGates(env = process.env, ctx = {}) {
  const rawMode = String((env && env[ENV.requestCapacity]) || '').trim().toLowerCase();
  const requestCapacityOn = rawMode === 'atomic' || rawMode === 'policy';
  // Activation order: atomic request capacity first (checkout + admin
  // creation under the lock), then confirmed capacity.
  const confirmedCapacity = boolGate(env, 'confirmedCapacity', IMPLEMENTED.confirmedCapacity,
    requestCapacityOn ? [] : ['requires_atomic_request_capacity']);
  const alternativeOffers = boolGate(env, 'alternativeOffers', IMPLEMENTED.alternativeOffers,
    confirmedCapacity.effective ? [] : ['requires_confirmed_capacity_enforcement']);

  const raw = String((env && env[ENV.requestCapacity]) || '').trim().toLowerCase();
  const requestedMode = raw === 'atomic' || raw === 'policy' ? raw : 'off';
  const blockers = [];
  let effective = requestedMode;
  if (raw && !['off', 'atomic', 'policy'].includes(raw)) blockers.push('unrecognized_mode');
  if (requestedMode === 'policy') {
    if (!IMPLEMENTED.requestCapacityPolicy) blockers.push('policy_checkout_not_implemented_in_this_release');
    if (!confirmedCapacity.effective) blockers.push('requires_confirmed_capacity_enforcement');
    if (!ctx.policyApproved) blockers.push('no_approved_booking_policy');
    // Safe fallback: keep the atomic protection of the CURRENT capacity.
    if (blockers.length) effective = 'atomic';
  }
  if (effective === 'atomic' && !postgresConfigured(env)) blockers.push('postgres_not_configured_requests_fail_closed');
  const durationEnforcement = resolveDurationGate(env, { requestCapacityEffective: effective, confirmedCapacity });
  const requestExpiry = resolveModeGate(env, 'requestExpiry', [
    ...(effective !== 'atomic' && effective !== 'policy' ? ['requires_atomic_request_capacity'] : []),
    ...(confirmedCapacity.effective ? [] : ['requires_confirmed_capacity_enforcement']),
    ...(postgresConfigured(env) ? [] : ['postgres_not_configured']),
  ]);
  const autoConfirmation = resolveModeGate(env, 'autoConfirmation', [
    ...(effective !== 'atomic' && effective !== 'policy' ? ['requires_atomic_request_capacity'] : []),
    ...(confirmedCapacity.effective ? [] : ['requires_confirmed_capacity_enforcement']),
    ...(durationEnforcement.effective === 'enforce' ? [] : ['requires_duration_enforcement']),
    ...(postgresConfigured(env) ? [] : ['postgres_not_configured']),
  ]);
  const autoConfirmGeography = resolveModeGate(env, 'autoConfirmGeography', []);
  const flexibleArrivalStart = resolveFlexGate(env, durationEnforcement);
  const capacityLanes = resolveFlexGate(env, durationEnforcement, 'capacityLanes');
  return {
    requestCapacity: { requested: requestedMode, effective, blockers, env: ENV.requestCapacity },
    confirmedCapacity,
    durationEnforcement,
    alternativeOffers,
    autoConfirmation,
    autoConfirmGeography,
    requestExpiry,
    flexibleArrivalStart,
    capacityLanes,
    historicalAutoConfirmFlag: { read: false },
    adminActivationAvailable: false,
  };
}

const FLEX_MODES = new Set(['off', 'enforce']);

/**
 * Flexible arrival start: off | enforce. Only those exact values are
 * recognized (anything else is off). A blocked enforce resolves to off: there
 * is no shadow, because the flexible plan changes nothing until it is stored.
 */
function resolveFlexGate(env, durationEnforcement, key = 'flexibleArrivalStart') {
  const raw = String((env && env[ENV[key]]) || '').trim().toLowerCase();
  const requested = FLEX_MODES.has(raw) ? raw : 'off';
  const blockers = [];
  if (raw && !FLEX_MODES.has(raw)) blockers.push('unrecognized_mode');
  let effective = requested;
  if (requested === 'enforce') {
    if (!IMPLEMENTED[key]) blockers.push('not_implemented_in_this_release');
    if (!durationEnforcement || durationEnforcement.effective !== 'enforce') blockers.push('requires_duration_enforcement');
    if (blockers.length) effective = 'off';
  }
  return { requested, effective, blockers, env: ENV[key] };
}

const DURATION_MODES = new Set(['off', 'shadow', 'enforce']);

/**
 * Duration enforcement: off | shadow | enforce. Enforce needs the atomic
 * protection on every capacity writer (checkout and admin creation under the
 * request-capacity gate, confirmations under the confirmed-capacity gate) and
 * a configured Postgres for the day lock. A blocked enforce falls back to
 * shadow, which never changes a decision or a record. A valid approved
 * configuration is checked per request (duration-enforcement.js).
 */
function resolveDurationGate(env, { requestCapacityEffective, confirmedCapacity }) {
  const raw = String((env && env[ENV.durationEnforcement]) || '').trim().toLowerCase();
  const requested = DURATION_MODES.has(raw) ? raw : 'off';
  const blockers = [];
  if (raw && !DURATION_MODES.has(raw)) blockers.push('unrecognized_mode');
  let effective = requested;
  if (requested === 'enforce') {
    if (!IMPLEMENTED.durationEnforcement) blockers.push('not_implemented_in_this_release');
    if (requestCapacityEffective !== 'atomic' && requestCapacityEffective !== 'policy') blockers.push('requires_atomic_request_capacity');
    if (!confirmedCapacity || confirmedCapacity.effective !== true) blockers.push('requires_confirmed_capacity_enforcement');
    if (!postgresConfigured(env)) blockers.push('postgres_not_configured');
    if (blockers.length) effective = 'shadow';
  }
  return { requested, effective, blockers, env: ENV.durationEnforcement };
}

const GATE_MODES = new Set(['off', 'shadow', 'enforce']);

/**
 * off | shadow | enforce gate. Only these exact values are recognized; any
 * other value (including legacy truthy values such as "true") is off. A
 * blocked enforce falls back to shadow, which never mutates anything.
 */
function resolveModeGate(env, key, enforceBlockers) {
  const raw = String((env && env[ENV[key]]) || '').trim().toLowerCase();
  const requested = GATE_MODES.has(raw) ? raw : 'off';
  const blockers = [];
  if (raw && !GATE_MODES.has(raw)) blockers.push('unrecognized_mode');
  let effective = requested;
  if (requested === 'enforce') {
    if (!IMPLEMENTED[key]) blockers.push('not_implemented_in_this_release');
    blockers.push(...enforceBlockers);
    if (blockers.length) effective = 'shadow';
  }
  return { requested, effective, blockers, env: ENV[key] };
}

/** Effective checkout request-capacity mode: 'off' | 'atomic' | 'policy'. */
function requestCapacityMode(env = process.env, ctx = {}) {
  return resolveRuntimeGates(env, ctx).requestCapacity.effective;
}

module.exports = {
  IMPLEMENTED,
  ENV,
  resolveRuntimeGates,
  requestCapacityMode,
};
