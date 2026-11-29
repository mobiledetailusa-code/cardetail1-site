'use strict';

/**
 * Booking Policy Manager — commercial booking policy (configuration only).
 *
 * One authoritative document: Blobs `cd1-ops-settings/booking-policy`,
 * versioned exactly like the Service Duration Manager:
 *   draft     proposed policy (saved, never active)
 *   approved  owner-approved policy (explicit acknowledgement; never active)
 *   history   every save / approve / discard (last 200)
 * Writes use ETag CAS + expectedRevision + previewHash (stale tabs get 409).
 * A failed or invalid read fails closed and never falls back to defaults.
 *
 * Runtime activation is separate (booking-runtime-gates.js, env-only, all
 * off by default). Saving or approving NEVER activates a policy.
 *
 * The owner decisions of 2026-11-29 (capacity-engine
 * APPROVED_POLICY_DECISIONS) are offered as the initial PROPOSAL when no
 * document exists; they are recorded only when the owner saves and approves.
 */

const crypto = require('crypto');
const { blobsStore, readJsonStrong } = require('./tech-security');
const { APPROVED_POLICY_DECISIONS } = require('./capacity-engine');
const Gates = require('./booking-runtime-gates');

const CONTRACT_VERSION = 1;
const STORE_NAME = 'cd1-ops-settings';
const DOCUMENT_KEY = 'booking-policy';
const READ_ATTEMPTS = 3;
const RETRY_DELAYS_MS = [150, 400];
const HISTORY_LIMIT = 200;
const APPROVAL_ACKNOWLEDGEMENT = 'I approve this booking policy as the owner';
const CONFIRMATION_MODES = Object.freeze(['manual', 'instant', 'hybrid']);

/** Field contract. `null` = not set (never defaulted at runtime). */
const FIELDS = Object.freeze({
  maxRequestsPerWindow: { type: 'int', min: 1, max: 20, label: 'Maximum active pending requests per arrival window' },
  fulfillmentTeams: { type: 'int', min: 1, max: 10, label: 'Simultaneous fulfillment teams' },
  requestValidityHours: { type: 'int', min: 1, max: 168, label: 'Booking request validity (hours)' },
  offerValidityHours: { type: 'quarter', min: 0.25, max: 4, label: 'Alternative offer validity (hours, max 4)' },
  offerCapacityHold: { type: 'bool', label: 'Hold operational capacity for an alternative offer' },
  confirmationMode: { type: 'enum', values: CONFIRMATION_MODES, label: 'Confirmation mode' },
});
const FIELD_KEYS = Object.keys(FIELDS);

const SERVICE_POLICY_ACTIONS = Object.freeze([
  'get_booking_policy',
  'preview_booking_policy_draft',
  'save_booking_policy_draft',
  'preview_booking_policy_approval',
  'approve_booking_policy',
  'discard_booking_policy_draft',
]);

/* --------------------------------------------------------------- model */

function emptyPolicy() {
  return Object.fromEntries(FIELD_KEYS.map((k) => [k, null]));
}

/** The approved owner decisions as an editable proposal (not stored). */
function proposalFromDecisions() {
  return {
    maxRequestsPerWindow: APPROVED_POLICY_DECISIONS.maxRequestsPerWindow,
    fulfillmentTeams: APPROVED_POLICY_DECISIONS.fulfillmentTeams,
    requestValidityHours: APPROVED_POLICY_DECISIONS.requestValidityHours,
    offerValidityHours: APPROVED_POLICY_DECISIONS.offerValidityHours,
    offerCapacityHold: APPROVED_POLICY_DECISIONS.offerCapacityHold,
    confirmationMode: APPROVED_POLICY_DECISIONS.confirmationMode,
  };
}

function emptyDocument() {
  return { version: CONTRACT_VERSION, revision: 0, updatedAt: null, updatedBy: null, draft: null, approved: null, history: [] };
}

function isBlank(v) { return v === null || v === undefined || v === ''; }

/** Coerce raw input to the field types; anything unparseable stays as-is for validation to reject. */
function shapePolicy(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const out = emptyPolicy();
  for (const key of FIELD_KEYS) {
    const def = FIELDS[key];
    const v = src[key];
    if (isBlank(v)) { out[key] = null; continue; }
    if (def.type === 'int' || def.type === 'quarter') {
      const n = Number(v);
      out[key] = Number.isFinite(n) ? n : v;
    } else if (def.type === 'bool') {
      out[key] = v === true || v === 'true' ? true : v === false || v === 'false' ? false : v;
    } else {
      out[key] = String(v);
    }
  }
  return out;
}

/** Errors block; warnings inform (they never change a value). */
function validatePolicy(policy, { forApproval = false } = {}) {
  const p = shapePolicy(policy);
  const errors = [];
  const warnings = [];
  for (const key of FIELD_KEYS) {
    const def = FIELDS[key];
    const v = p[key];
    if (v === null) {
      if (forApproval) errors.push({ path: key, code: 'required', message: `${def.label} is required to approve.` });
      continue;
    }
    if (def.type === 'int' && (!Number.isInteger(v) || v < def.min || v > def.max)) errors.push({ path: key, code: 'out_of_range', message: `${def.label}: whole number ${def.min}–${def.max}.` });
    if (def.type === 'quarter' && (typeof v !== 'number' || v < def.min || v > def.max || Math.round(v * 4) !== v * 4)) errors.push({ path: key, code: 'out_of_range', message: `${def.label}: ${def.min}–${def.max} in 15-minute steps.` });
    if (def.type === 'bool' && typeof v !== 'boolean') errors.push({ path: key, code: 'invalid', message: `${def.label}: yes or no.` });
    if (def.type === 'enum' && !def.values.includes(v)) errors.push({ path: key, code: 'invalid', message: `${def.label}: ${def.values.join(', ')}.` });
  }
  if (Number.isInteger(p.fulfillmentTeams) && p.fulfillmentTeams > 1) warnings.push({ path: 'fulfillmentTeams', code: 'single_team_engine', message: 'The capacity engine schedules one team at a time; more teams are recorded but not used.' });
  if (p.confirmationMode === 'instant' || p.confirmationMode === 'hybrid') warnings.push({ path: 'confirmationMode', code: 'auto_confirm_unapproved', message: 'Automatic confirmation stays inactive: eligibility criteria and service durations are not approved.' });
  if (typeof p.offerValidityHours === 'number' && Number.isInteger(p.requestValidityHours) && p.offerValidityHours > p.requestValidityHours) warnings.push({ path: 'offerValidityHours', code: 'offer_capped_by_request', message: 'An offer never outlives its request; it ends when the request expires.' });
  return { ok: errors.length === 0, errors, warnings, policy: p };
}

function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') return `{${Object.keys(value).sort().map((k) => `${JSON.stringify(k)}:${canonical(value[k])}`).join(',')}}`;
  return JSON.stringify(value === undefined ? null : value);
}

function previewHash(kind, revision, payload) {
  return crypto.createHash('sha256').update(`${kind}|${revision}|${canonical(payload)}`).digest('hex').slice(0, 32);
}

function stripPolicy(set) {
  return set ? Object.fromEntries(FIELD_KEYS.map((k) => [k, set[k] === undefined ? null : set[k]])) : null;
}

function diffPolicies(from, to) {
  const a = stripPolicy(from) || emptyPolicy();
  const b = stripPolicy(to) || emptyPolicy();
  return FIELD_KEYS.filter((k) => a[k] !== b[k]).map((k) => ({ path: k, label: FIELDS[k].label, from: a[k], to: b[k] }));
}

/* -------------------------------------------------- availability interaction */

/**
 * How date-specific availability exceptions interact with the request limit.
 * Nothing is reinterpreted silently: each exception is listed with its
 * current meaning and its meaning under an active request policy.
 */
function dateCapacityInteraction(availabilityConfig, policy, todayIso = null) {
  const overrides = (availabilityConfig && availabilityConfig.dateOverrides) || {};
  const rows = [];
  for (const [date, o] of Object.entries(overrides).sort(([a], [b]) => a.localeCompare(b))) {
    if (todayIso && date < todayIso) continue;
    const enabled = !!(o && o.enabled);
    const capacity = Math.max(1, Number(o && o.capacity) || 1);
    rows.push({
      date,
      enabled,
      capacity,
      today: enabled ? `open, ${capacity} booking(s) per arrival window` : 'closed',
      underPolicy: !enabled
        ? 'stays closed: no requests accepted'
        : capacity === 1
          ? `open: up to ${policy && policy.maxRequestsPerWindow ? policy.maxRequestsPerWindow : '—'} pending requests per window; confirmed work limited by the team`
          : `open: request limit comes from the policy (${policy && policy.maxRequestsPerWindow ? policy.maxRequestsPerWindow : '—'}), NOT from this date's capacity ${capacity}; confirmed work limited by the team — review before activation`,
      needsReview: enabled && capacity !== 1,
    });
  }
  return {
    rule: 'Under an ACTIVE request policy the window request limit is the policy limit; a closed date stays closed; a date capacity above 1 is not used as a request limit and is listed for owner review. While no policy is active, date capacity keeps its current meaning.',
    dates: rows,
    needsReview: rows.filter((r) => r.needsReview).length,
  };
}

/* ------------------------------------------------------------- document */

function inspectDocument(raw) {
  if (!raw || typeof raw !== 'object') return { valid: false, reason: 'not_object' };
  if (raw.version !== CONTRACT_VERSION) return { valid: false, reason: 'version' };
  if (!Number.isInteger(raw.revision) || raw.revision < 0) return { valid: false, reason: 'revision' };
  if (raw.draft !== null && raw.draft !== undefined && !validatePolicy(raw.draft).ok) return { valid: false, reason: 'draft' };
  if (raw.approved) {
    if (!Number.isInteger(raw.approved.approvalVersion) || raw.approved.approvalVersion < 1) return { valid: false, reason: 'approval_version' };
    if (!validatePolicy(raw.approved, { forApproval: true }).ok) return { valid: false, reason: 'approved' };
  }
  if (!Array.isArray(raw.history || [])) return { valid: false, reason: 'history' };
  return { valid: true };
}

function normalizeDocument(raw) {
  return {
    version: CONTRACT_VERSION,
    revision: raw.revision,
    updatedAt: raw.updatedAt || null,
    updatedBy: raw.updatedBy || null,
    draft: raw.draft ? stripPolicy(shapePolicy(raw.draft)) : null,
    approved: raw.approved ? { ...stripPolicy(shapePolicy(raw.approved)), approvalVersion: raw.approved.approvalVersion, approvedAt: raw.approved.approvedAt || null, approvedBy: raw.approved.approvedBy || null } : null,
    history: Array.isArray(raw.history) ? raw.history.slice(-HISTORY_LIMIT) : [],
  };
}

function historyEntry(action, actor, now, revision, changes, extra = {}) {
  return { at: now, by: actor || 'admin', action, revision, changes: changes.slice(0, 20), ...extra };
}

function withHistory(doc, patch, entry) {
  return { ...doc, ...patch, history: [...(doc.history || []), entry].slice(-HISTORY_LIMIT) };
}

function planDraftSave(doc, rawDraft) {
  const v = validatePolicy(rawDraft);
  const policy = stripPolicy(v.policy);
  const changes = diffPolicies(doc.draft || doc.approved, policy);
  return { ok: v.ok && changes.length > 0, errors: v.ok ? (changes.length ? [] : [{ path: 'draft', code: 'no_changes', message: 'Nothing changed.' }]) : v.errors, warnings: v.warnings, policy, changes, baseRevision: doc.revision, previewHash: previewHash('draft', doc.revision, policy) };
}

function planApproval(doc) {
  const draft = doc.draft;
  if (!draft) return { ok: false, errors: [{ path: 'draft', code: 'no_draft', message: 'Save a draft first.' }], warnings: [], changes: [] };
  const v = validatePolicy(draft, { forApproval: true });
  const policy = stripPolicy(v.policy);
  const changes = diffPolicies(doc.approved, policy);
  return {
    ok: v.ok && changes.length > 0,
    errors: v.ok ? (changes.length ? [] : [{ path: 'draft', code: 'nothing_to_approve', message: 'The draft matches the approved policy.' }]) : v.errors,
    warnings: v.warnings,
    policy,
    changes,
    nextApprovalVersion: (doc.approved ? doc.approved.approvalVersion : 0) + 1,
    baseRevision: doc.revision,
    previewHash: previewHash('approve', doc.revision, policy),
  };
}

/* -------------------------------------------------------------- storage */

let _storeOverride = null;
function setBookingPolicyStoreOverride(store) { _storeOverride = store || null; }
async function policyStore() { return _storeOverride || blobsStore(STORE_NAME); }
const defaultSleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function loadBookingPolicy(opts = {}) {
  const attempts = Math.max(1, Math.floor(Number(opts.attempts)) || READ_ATTEMPTS);
  const sleep = typeof opts.sleep === 'function' ? opts.sleep : defaultSleep;
  for (let i = 0; i < attempts; i += 1) {
    try {
      const store = await policyStore();
      const { data, etag } = await readJsonStrong(store, DOCUMENT_KEY);
      if (data == null) return { ok: true, source: 'default', doc: emptyDocument(), etag: null };
      const check = inspectDocument(data);
      if (!check.valid) {
        console.error('[booking-policy] invalid_document', { reason: check.reason });
        return { ok: false, error: 'booking_policy_unavailable', reason: `invalid_document:${check.reason}` };
      }
      return { ok: true, source: 'stored', doc: normalizeDocument(data), etag: etag || null };
    } catch (e) {
      if (i < attempts - 1) await sleep(RETRY_DELAYS_MS[i] || 400);
    }
  }
  return { ok: false, error: 'booking_policy_unavailable', reason: 'read_failed' };
}

async function saveBookingPolicy(nextDoc, loaded, actor, now = new Date().toISOString()) {
  const doc = { ...nextDoc, version: CONTRACT_VERSION, revision: loaded.doc.revision + 1, updatedAt: now, updatedBy: actor || 'admin' };
  const check = inspectDocument(doc);
  if (!check.valid) return { ok: false, error: 'invalid_document', reason: check.reason };
  let result;
  try {
    const store = await policyStore();
    if (loaded.etag) result = await store.setJSON(DOCUMENT_KEY, doc, { onlyIfMatch: loaded.etag });
    else if (loaded.source === 'default') result = await store.setJSON(DOCUMENT_KEY, doc, { onlyIfNew: true });
    else return { ok: false, error: 'version_conflict' };
  } catch (e) {
    console.error('[booking-policy] write_failed', { message: String(e && e.message || e).slice(0, 200) });
    return { ok: false, error: 'write_failed' };
  }
  if (result && result.modified === false) return { ok: false, error: 'version_conflict' };
  return { ok: true, doc };
}

/* --------------------------------------------------------------- view */

function projectBookingPolicy(doc, { env = process.env, availabilityConfig = null, todayIso = null } = {}) {
  const gates = Gates.resolveRuntimeGates(env, { policyApproved: !!doc.approved });
  return {
    contractVersion: CONTRACT_VERSION,
    revision: doc.revision,
    updatedAt: doc.updatedAt,
    updatedBy: doc.updatedBy,
    proposal: doc.draft || doc.approved ? null : { ...proposalFromDecisions(), source: 'owner_decisions_2026_11_29' },
    draft: doc.draft,
    approved: doc.approved,
    draftDiffersFromApproved: !!doc.draft && diffPolicies(doc.approved, doc.draft).length > 0,
    active: {
      policyActive: gates.requestCapacity.effective === 'policy',
      requestCapacityMode: gates.requestCapacity.effective,
      statement: 'Approving a policy does not activate it. Runtime gates are deployment settings, all off by default.',
    },
    runtimeGates: gates,
    dateCapacity: availabilityConfig ? dateCapacityInteraction(availabilityConfig, doc.approved || doc.draft || proposalFromDecisions(), todayIso) : null,
    fields: FIELDS,
    approvalAcknowledgement: APPROVAL_ACKNOWLEDGEMENT,
    history: (doc.history || []).slice(-50).reverse(),
  };
}

/* ------------------------------------------------------------- actions */

function staleRevision(body, doc) {
  if (body.expectedRevision === undefined || body.expectedRevision === null || body.expectedRevision === '') return true;
  return Math.floor(Number(body.expectedRevision)) !== doc.revision;
}

function conflict() {
  return { statusCode: 409, body: { ok: false, error: 'version_conflict', userMessage: 'The booking policy changed in another tab or session. Reload to see the latest version; nothing was saved.' } };
}

async function availabilityFor(meta) {
  try {
    const loaded = await (meta.loadAvailability || require('./ops-config').loadOperationalAvailability)();
    return loaded && loaded.ok ? loaded.config : null;
  } catch {
    return null;
  }
}

async function bookingPolicyAction(action, body = {}, actor = 'admin', meta = {}) {
  if (!SERVICE_POLICY_ACTIONS.includes(action)) return { statusCode: 400, body: { ok: false, error: 'unknown_action' } };
  const loaded = await loadBookingPolicy(meta.loadOpts || {});
  if (!loaded.ok) return { statusCode: 503, body: { ok: false, error: loaded.error, userMessage: 'The booking policy could not be read. Nothing was shown or changed.' } };
  const doc = loaded.doc;
  const env = meta.env || process.env;
  const todayIso = meta.todayIso || new Date().toISOString().slice(0, 10);
  const view = async () => projectBookingPolicy(doc, { env, availabilityConfig: await availabilityFor(meta), todayIso });

  if (action === 'get_booking_policy') return { statusCode: 200, body: { ok: true, bookingPolicy: await view() } };

  if (action === 'preview_booking_policy_draft' || action === 'save_booking_policy_draft') {
    if (staleRevision(body, doc)) return conflict();
    const plan = planDraftSave(doc, body.draft);
    if (action === 'preview_booking_policy_draft') return { statusCode: 200, body: { ok: true, preview: plan } };
    if (!plan.ok) return { statusCode: 400, body: { ok: false, error: plan.errors[0] ? plan.errors[0].code : 'invalid_policy', userMessage: plan.errors[0] ? plan.errors[0].message : 'Invalid policy.', preview: plan } };
    if (!body.previewHash || String(body.previewHash) !== plan.previewHash) return { statusCode: 409, body: { ok: false, error: 'preview_stale', userMessage: 'The draft changed since the preview. Review it again, then save.', preview: plan } };
    const now = new Date().toISOString();
    const saved = await saveBookingPolicy(withHistory(doc, { draft: plan.policy }, historyEntry('save_draft', actor, now, doc.revision + 1, plan.changes)), loaded, actor, now);
    if (!saved.ok) return saved.error === 'version_conflict' ? conflict() : { statusCode: 503, body: { ok: false, error: saved.error, userMessage: 'The draft could not be saved. Nothing was changed.' } };
    return { statusCode: 200, body: { ok: true, saved: true, bookingPolicy: projectBookingPolicy(saved.doc, { env, availabilityConfig: await availabilityFor(meta), todayIso }) } };
  }

  if (action === 'preview_booking_policy_approval' || action === 'approve_booking_policy') {
    if (staleRevision(body, doc)) return conflict();
    const plan = planApproval(doc);
    const availabilityConfig = await availabilityFor(meta);
    if (action === 'preview_booking_policy_approval') {
      return { statusCode: 200, body: { ok: true, preview: { ...plan, dateCapacity: availabilityConfig ? dateCapacityInteraction(availabilityConfig, plan.policy, todayIso) : null, activation: 'Approval records the policy. It does not activate it.' }, acknowledgement: APPROVAL_ACKNOWLEDGEMENT } };
    }
    if (!plan.ok) return { statusCode: 400, body: { ok: false, error: plan.errors[0] ? plan.errors[0].code : 'invalid_policy', userMessage: plan.errors[0] ? plan.errors[0].message : 'The draft cannot be approved.', preview: plan } };
    if (body.confirmApproval !== true || String(body.acknowledgement || '') !== APPROVAL_ACKNOWLEDGEMENT) return { statusCode: 400, body: { ok: false, error: 'approval_not_confirmed', userMessage: 'Confirm the approval statement to approve this policy.' } };
    if (!body.previewHash || String(body.previewHash) !== plan.previewHash) return { statusCode: 409, body: { ok: false, error: 'preview_stale', userMessage: 'The draft changed since the approval preview. Review it again, then approve.' } };
    const now = new Date().toISOString();
    const approved = { ...plan.policy, approvalVersion: plan.nextApprovalVersion, approvedAt: now, approvedBy: actor || 'admin' };
    const saved = await saveBookingPolicy(withHistory(doc, { approved }, historyEntry('approve', actor, now, doc.revision + 1, plan.changes, { approvalVersion: plan.nextApprovalVersion })), loaded, actor, now);
    if (!saved.ok) return saved.error === 'version_conflict' ? conflict() : { statusCode: 503, body: { ok: false, error: saved.error, userMessage: 'The approval could not be saved. Nothing was changed.' } };
    console.log('[booking-policy] approved', { actor, approvalVersion: plan.nextApprovalVersion, changes: plan.changes.length });
    return { statusCode: 200, body: { ok: true, approved: true, bookingPolicy: projectBookingPolicy(saved.doc, { env, availabilityConfig, todayIso }) } };
  }

  if (action === 'discard_booking_policy_draft') {
    if (staleRevision(body, doc)) return conflict();
    if (!doc.draft) return { statusCode: 200, body: { ok: true, saved: false, bookingPolicy: await view() } };
    const now = new Date().toISOString();
    const saved = await saveBookingPolicy(withHistory(doc, { draft: null }, historyEntry('discard_draft', actor, now, doc.revision + 1, diffPolicies(doc.draft, doc.approved))), loaded, actor, now);
    if (!saved.ok) return saved.error === 'version_conflict' ? conflict() : { statusCode: 503, body: { ok: false, error: saved.error } };
    return { statusCode: 200, body: { ok: true, saved: true, bookingPolicy: projectBookingPolicy(saved.doc, { env, availabilityConfig: await availabilityFor(meta), todayIso }) } };
  }
  return { statusCode: 400, body: { ok: false, error: 'unknown_action' } };
}

/** Approved request policy for the engine, or null (never defaulted). */
async function approvedRequestPolicy() {
  const loaded = await loadBookingPolicy();
  if (!loaded.ok) return { ok: false, error: loaded.error };
  const a = loaded.doc.approved;
  if (!a) return { ok: true, policy: null };
  return { ok: true, policy: { maxRequestsPerWindow: a.maxRequestsPerWindow, requestValidityMs: a.requestValidityHours * 3600000, offerValidityMs: a.offerValidityHours * 3600000, approvalVersion: a.approvalVersion } };
}

module.exports = {
  CONTRACT_VERSION,
  STORE_NAME,
  DOCUMENT_KEY,
  FIELDS,
  CONFIRMATION_MODES,
  APPROVAL_ACKNOWLEDGEMENT,
  BOOKING_POLICY_ACTIONS: SERVICE_POLICY_ACTIONS,
  emptyPolicy,
  proposalFromDecisions,
  emptyDocument,
  shapePolicy,
  validatePolicy,
  diffPolicies,
  dateCapacityInteraction,
  inspectDocument,
  planDraftSave,
  planApproval,
  projectBookingPolicy,
  setBookingPolicyStoreOverride,
  loadBookingPolicy,
  saveBookingPolicy,
  bookingPolicyAction,
  approvedRequestPolicy,
};
