'use strict';

/**
 * Booking Policy Manager (configuration) and booking runtime gates.
 */

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { createCasMemoryStore } = require('./helpers/cas-memory-store');
const BP = require('../netlify/lib/booking-policy');
const Gates = require('../netlify/lib/booking-runtime-gates');
const CE = require('../netlify/lib/capacity-engine');

const ROOT = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const AVAIL = {
  version: 1,
  businessTimezone: 'America/New_York',
  weekendMode: 'legacy',
  supervisedEffectiveDate: null,
  dateOverrides: {
    '2099-01-02': { enabled: true, capacity: 1, arrivalWindows: ['8:00 AM'] },
    '2099-01-03': { enabled: true, capacity: 3, arrivalWindows: ['8:00 AM', '10:00 AM'] },
    '2099-01-04': { enabled: false, capacity: 1 },
    '2000-01-01': { enabled: true, capacity: 2 },
  },
};

let store;
beforeEach(() => { store = createCasMemoryStore(); BP.setBookingPolicyStoreOverride(store); });
afterEach(() => BP.setBookingPolicyStoreOverride(null));

const meta = (env = {}) => ({ env, loadOpts: { sleep: async () => {} }, loadAvailability: async () => ({ ok: true, config: AVAIL }), todayIso: '2099-01-01' });
const act = (a, b = {}, env = {}) => BP.bookingPolicyAction(a, b, 'owner-test', meta(env));
const stored = () => { const e = store._data.get(BP.DOCUMENT_KEY); return e ? JSON.parse(e.value) : null; };

async function saveDraft(draft, rev) {
  const pv = await act('preview_booking_policy_draft', { draft, expectedRevision: rev });
  assert.equal(pv.statusCode, 200, JSON.stringify(pv.body));
  return act('save_booking_policy_draft', { draft, expectedRevision: rev, previewHash: pv.body.preview.previewHash });
}
async function approve(rev) {
  const pv = await act('preview_booking_policy_approval', { expectedRevision: rev });
  assert.equal(pv.statusCode, 200, JSON.stringify(pv.body));
  return act('approve_booking_policy', { expectedRevision: rev, previewHash: pv.body.preview.previewHash, confirmApproval: true, acknowledgement: BP.APPROVAL_ACKNOWLEDGEMENT });
}
const proposal = () => BP.proposalFromDecisions();

describe('policy lifecycle', () => {
  it('starts with no document and offers the approved owner decisions as a proposal only', async () => {
    const r = await act('get_booking_policy');
    assert.equal(r.statusCode, 200);
    const v = r.body.bookingPolicy;
    assert.equal(v.revision, 0);
    assert.equal(v.draft, null);
    assert.equal(v.approved, null);
    assert.deepEqual({ ...v.proposal, source: undefined }, { ...proposal(), source: undefined });
    assert.deepEqual(proposal(), { maxRequestsPerWindow: 5, fulfillmentTeams: 1, requestValidityHours: 24, offerValidityHours: 4, offerCapacityHold: true, confirmationMode: 'hybrid' });
    assert.equal(stored(), null, 'reading never writes');
    assert.equal(v.active.policyActive, false);
  });

  it('saves a draft, approves it with explicit acknowledgement, and records history', async () => {
    const s = await saveDraft(proposal(), 0);
    assert.equal(s.statusCode, 200);
    assert.deepEqual(stored().draft, proposal());
    assert.equal(stored().approved, null, 'a draft is never approved');
    const a = await approve(1);
    assert.equal(a.statusCode, 200);
    const doc = stored();
    assert.equal(doc.approved.approvalVersion, 1);
    assert.equal(doc.approved.maxRequestsPerWindow, 5);
    assert.deepEqual(doc.history.map((h) => h.action), ['save_draft', 'approve']);
    assert.equal(a.body.bookingPolicy.active.policyActive, false, 'approval never activates');
    assert.equal(a.body.bookingPolicy.active.requestCapacityMode, 'off');
  });

  it('draft edits never change the approved policy; discard returns to it', async () => {
    await saveDraft(proposal(), 0);
    await approve(1);
    await saveDraft({ ...proposal(), maxRequestsPerWindow: 3 }, 2);
    assert.equal(stored().approved.maxRequestsPerWindow, 5);
    assert.equal(stored().draft.maxRequestsPerWindow, 3);
    const d = await act('discard_booking_policy_draft', { expectedRevision: 3 });
    assert.equal(d.statusCode, 200);
    assert.equal(stored().draft, null);
    assert.equal(stored().approved.maxRequestsPerWindow, 5);
  });

  it('requires the exact acknowledgement and a fresh preview to approve', async () => {
    await saveDraft(proposal(), 0);
    const pv = await act('preview_booking_policy_approval', { expectedRevision: 1 });
    assert.equal((await act('approve_booking_policy', { expectedRevision: 1, previewHash: pv.body.preview.previewHash, confirmApproval: true, acknowledgement: 'ok' })).body.error, 'approval_not_confirmed');
    assert.equal((await act('approve_booking_policy', { expectedRevision: 1, previewHash: pv.body.preview.previewHash, confirmApproval: false, acknowledgement: BP.APPROVAL_ACKNOWLEDGEMENT })).body.error, 'approval_not_confirmed');
    assert.equal((await act('approve_booking_policy', { expectedRevision: 1, previewHash: 'stale', confirmApproval: true, acknowledgement: BP.APPROVAL_ACKNOWLEDGEMENT })).body.error, 'preview_stale');
    assert.equal(stored().approved, null);
  });

  it('refuses incomplete approval and invalid values; warns without changing values', async () => {
    const partial = { ...proposal(), offerValidityHours: null };
    await saveDraft(partial, 0);
    const pv = await act('preview_booking_policy_approval', { expectedRevision: 1 });
    assert.equal(pv.body.preview.ok, false);
    assert.equal(pv.body.preview.errors[0].code, 'required');
    for (const bad of [{ maxRequestsPerWindow: 0 }, { maxRequestsPerWindow: 2.5 }, { offerValidityHours: 5 }, { offerValidityHours: 1.1 }, { confirmationMode: 'auto' }, { offerCapacityHold: 'maybe' }]) {
      const r = await act('preview_booking_policy_draft', { draft: { ...proposal(), ...bad }, expectedRevision: 1 });
      assert.equal(r.body.preview.ok, false, JSON.stringify(bad));
    }
    const warn = BP.validatePolicy({ ...proposal(), fulfillmentTeams: 2, confirmationMode: 'hybrid' });
    assert.ok(warn.ok);
    assert.deepEqual(warn.warnings.map((w) => w.code).sort(), ['auto_confirm_unapproved', 'single_team_engine']);
    assert.equal(warn.policy.fulfillmentTeams, 2, 'a warning never changes a value');
  });

  it('protects against concurrent edits (two tabs) and stale previews', async () => {
    await saveDraft(proposal(), 0);
    const tabA = await act('preview_booking_policy_draft', { draft: { ...proposal(), maxRequestsPerWindow: 4 }, expectedRevision: 1 });
    const tabB = await act('preview_booking_policy_draft', { draft: { ...proposal(), maxRequestsPerWindow: 6 }, expectedRevision: 1 });
    const a = await act('save_booking_policy_draft', { draft: { ...proposal(), maxRequestsPerWindow: 4 }, expectedRevision: 1, previewHash: tabA.body.preview.previewHash });
    assert.equal(a.statusCode, 200);
    const b = await act('save_booking_policy_draft', { draft: { ...proposal(), maxRequestsPerWindow: 6 }, expectedRevision: 1, previewHash: tabB.body.preview.previewHash });
    assert.equal(b.statusCode, 409);
    assert.equal(b.body.error, 'version_conflict');
    assert.equal(stored().draft.maxRequestsPerWindow, 4);
    const stale = await act('save_booking_policy_draft', { draft: { ...proposal(), maxRequestsPerWindow: 7 }, expectedRevision: 2, previewHash: tabA.body.preview.previewHash });
    assert.equal(stale.body.error, 'preview_stale');
    assert.equal((await act('save_booking_policy_draft', { draft: proposal(), previewHash: 'x' })).statusCode, 409, 'a missing revision is treated as stale');
  });

  it('a lost CAS race writes nothing', async () => {
    const pv = await act('preview_booking_policy_draft', { draft: proposal(), expectedRevision: 0 });
    store.installConsumeHook({ beforeSet: async () => { store._data.set(BP.DOCUMENT_KEY, { value: JSON.stringify({ ...BP.emptyDocument(), revision: 5 }), etag: 'other' }); } });
    const r = await act('save_booking_policy_draft', { draft: proposal(), expectedRevision: 0, previewHash: pv.body.preview.previewHash });
    assert.equal(r.statusCode, 409);
    assert.equal(stored().revision, 5);
  });

  it('fails closed on read failures and invalid documents', async () => {
    const failing = createCasMemoryStore();
    failing.getWithMetadata = async () => { throw new Error('blobs down'); };
    failing.get = async () => { throw new Error('blobs down'); };
    BP.setBookingPolicyStoreOverride(failing);
    assert.equal((await act('get_booking_policy')).statusCode, 503);
    BP.setBookingPolicyStoreOverride(createCasMemoryStore({ [BP.DOCUMENT_KEY]: { version: 1, revision: 1, draft: { maxRequestsPerWindow: 999 } } }));
    const bad = await act('get_booking_policy');
    assert.equal(bad.statusCode, 503);
    assert.equal((await BP.approvedRequestPolicy()).ok, false, 'the runtime never falls back to defaults');
  });

  it('keeps a bounded history (200 entries)', async () => {
    let rev = 0;
    for (let i = 0; i < 205; i += 1) {
      const r = await saveDraft({ ...proposal(), maxRequestsPerWindow: (i % 19) + 1 === 5 ? 6 : (i % 19) + 1 }, rev);
      if (r.statusCode === 200) rev += 1;
    }
    assert.ok(stored().history.length <= 200);
  });
});

describe('date-specific availability exceptions', () => {
  it('lists every upcoming exception with its current and policy meaning; nothing is reinterpreted silently', () => {
    const r = BP.dateCapacityInteraction(AVAIL, proposal(), '2099-01-01');
    assert.deepEqual(r.dates.map((d) => d.date), ['2099-01-02', '2099-01-03', '2099-01-04'], 'past dates omitted');
    const three = r.dates.find((d) => d.date === '2099-01-03');
    assert.equal(three.needsReview, true);
    assert.match(three.today, /3 booking\(s\) per arrival window/);
    assert.match(three.underPolicy, /NOT from this date's capacity 3/);
    assert.match(r.dates.find((d) => d.date === '2099-01-04').underPolicy, /stays closed/);
    assert.equal(r.needsReview, 1);
  });

  it('shows the interaction in the approval preview', async () => {
    await saveDraft(proposal(), 0);
    const pv = await act('preview_booking_policy_approval', { expectedRevision: 1 });
    assert.equal(pv.body.preview.dateCapacity.needsReview, 1);
    assert.match(pv.body.preview.activation, /does not activate/);
  });
});

describe('runtime gates', () => {
  it('everything is off by default and there is no administrative activation', () => {
    const g = Gates.resolveRuntimeGates({});
    assert.equal(g.requestCapacity.effective, 'off');
    for (const k of ['confirmedCapacity', 'alternativeOffers']) assert.equal(g[k].effective, false, k);
    for (const k of ['autoConfirmation', 'requestExpiry']) assert.equal(g[k].effective, 'off', k);
    assert.equal(g.adminActivationAvailable, false);
    assert.equal(g.historicalAutoConfirmFlag.read, false);
  });

  it('atomic request capacity is available; policy mode stays blocked and falls back to atomic', () => {
    assert.equal(Gates.requestCapacityMode({ CD1_REQUEST_CAPACITY_MODE: 'atomic', DATABASE_URL: 'x' }), 'atomic');
    const p = Gates.resolveRuntimeGates({ CD1_REQUEST_CAPACITY_MODE: 'policy', DATABASE_URL: 'x' }, { policyApproved: true });
    assert.equal(p.requestCapacity.requested, 'policy');
    assert.equal(p.requestCapacity.effective, 'atomic');
    assert.ok(p.requestCapacity.blockers.includes('requires_confirmed_capacity_enforcement'), 'five requests cannot activate while confirmation can bypass capacity');
    assert.ok(p.requestCapacity.blockers.includes('policy_checkout_not_implemented_in_this_release'));
    const noDb = Gates.resolveRuntimeGates({ CD1_REQUEST_CAPACITY_MODE: 'atomic' });
    assert.ok(noDb.requestCapacity.blockers.includes('postgres_not_configured_requests_fail_closed'));
  });

  it('confirmed capacity alone, offers and automatic confirmation cannot be switched on without their protections', () => {
    const g = Gates.resolveRuntimeGates({ CD1_CONFIRMED_CAPACITY_ENFORCEMENT: 'on', CD1_ALTERNATIVE_OFFERS: 'true', CD1_AUTO_CONFIRMATION: '1' });
    assert.equal(g.confirmedCapacity.effective, false);
    assert.equal(g.alternativeOffers.effective, false);
    assert.equal(g.autoConfirmation.effective, 'off', 'legacy truthy value is not a mode');
    const e = Gates.resolveRuntimeGates({ CD1_AUTO_CONFIRMATION: 'enforce' });
    assert.equal(e.autoConfirmation.effective, 'shadow');
    assert.ok(e.autoConfirmation.blockers.includes('requires_confirmed_capacity_enforcement'));
    assert.ok(e.autoConfirmation.blockers.includes('requires_duration_enforcement'));
  });

  it('approving a policy does not change any gate', async () => {
    await saveDraft(proposal(), 0);
    await approve(1);
    const v = (await act('get_booking_policy')).body.bookingPolicy;
    assert.equal(v.runtimeGates.requestCapacity.effective, 'off');
    assert.equal(v.active.policyActive, false);
    assert.equal(CE.APPROVED_POLICY_DECISIONS.active, false);
  });

  it('never reads the historical autoConfirmAppointments flag and has no activation action', () => {
    for (const f of ['netlify/lib/booking-policy.js', 'netlify/lib/booking-runtime-gates.js', 'netlify/lib/checkout-capacity.js', 'netlify/lib/duration-enforcement.js']) {
      const code = read(f).replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
      assert.doesNotMatch(code, /autoConfirmAppointments|getOpsSettings/, f);
    }
    assert.ok(!BP.BOOKING_POLICY_ACTIONS.some((a) => /activat|enable|gate/.test(a)));
    assert.doesNotMatch(read('admin-owner-studio-booking-policy.html'), /activate_|set_gate|enable_policy/);
  });
});

describe('authorization (real ops-settings handler)', () => {
  function load(auth) {
    const security = require('../netlify/lib/tech-security');
    const original = security.verifyAdminKey;
    security.verifyAdminKey = async () => auth;
    delete require.cache[require.resolve('../netlify/functions/ops-settings')];
    return { handler: require('../netlify/functions/ops-settings').handler, restore: () => { security.verifyAdminKey = original; } };
  }
  const post = (h, body, headers = { origin: 'https://cardetail1.com', 'x-admin-key': 't' }) => h({ httpMethod: 'POST', headers, body: JSON.stringify(body) }).then((r) => ({ status: r.statusCode, body: JSON.parse(r.body) }));

  it('every policy action requires an admin session and a trusted origin', async () => {
    for (const action of BP.BOOKING_POLICY_ACTIONS) {
      let h = load({ ok: false, error: 'unauthorized' });
      try { assert.equal((await post(h.handler, { action })).status, 401, action); } finally { h.restore(); }
      h = load({ ok: true, username: 'owner' });
      try { assert.equal((await post(h.handler, { action }, { origin: 'https://evil.example', 'x-admin-key': 't' })).status, 403, action); } finally { h.restore(); }
    }
    assert.equal(stored(), null);
  });

  it('runs the flow for an authenticated admin and records the actor', async () => {
    const h = load({ ok: true, username: 'owner-real' });
    try {
      const pv = await post(h.handler, { action: 'preview_booking_policy_draft', draft: proposal(), expectedRevision: 0 });
      assert.equal(pv.status, 200);
      const sv = await post(h.handler, { action: 'save_booking_policy_draft', draft: proposal(), expectedRevision: 0, previewHash: pv.body.preview.previewHash });
      assert.equal(sv.status, 200);
      assert.equal(stored().history[0].by, 'owner-real');
    } finally { h.restore(); }
  });
});
