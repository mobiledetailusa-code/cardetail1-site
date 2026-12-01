'use strict';

/**
 * Configurable Service Duration Manager — model, persistence, authorization and
 * activation safeguards. The real ops-settings handler is exercised with an
 * in-memory CAS store; nothing touches production.
 */

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { createCasMemoryStore } = require('./helpers/cas-memory-store');
const SD = require('../netlify/lib/service-durations');
const { PRICING, INTERIOR_ADDON_MINUTES } = require('../netlify/lib/booking-price-catalog');
const Ceramic = require('../netlify/lib/ceramic-coating');
const Rv = require('../netlify/lib/rv-type-catalog');

const ROOT = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

const PACKAGES = ['wash', 'maint', 'interior', 'full', 'refresh', 'premium', 'ceramic_1yr', 'ceramic_3yr'];
const CLASSES = ['small', 'suv2', 'suv3', 'compact_van', 'midsize_van', 'full_size_van', 'full_size_van_passenger', 'truck'];

let store;
beforeEach(() => {
  store = createCasMemoryStore();
  SD.setServiceDurationsStoreOverride(store);
});
afterEach(() => SD.setServiceDurationsStoreOverride(null));

const act = (action, body = {}, actor = 'owner-test') => SD.serviceDurationsAction(action, body, actor, { loadOpts: { sleep: async () => {} } });

async function saveDraft(draft, expectedRevision) {
  const preview = await act('preview_service_durations_draft', { draft, expectedRevision });
  assert.equal(preview.statusCode, 200, JSON.stringify(preview.body));
  return act('save_service_durations_draft', { draft, expectedRevision, previewHash: preview.body.preview.previewHash });
}

async function approve(expectedRevision) {
  const preview = await act('preview_service_durations_approval', { expectedRevision });
  assert.equal(preview.statusCode, 200, JSON.stringify(preview.body));
  return act('approve_service_durations', {
    expectedRevision,
    previewHash: preview.body.preview.previewHash,
    confirmApproval: true,
    acknowledgement: SD.APPROVAL_ACKNOWLEDGEMENT,
  });
}

function stored() {
  const entry = store._data.get(SD.DOCUMENT_KEY);
  return entry ? JSON.parse(entry.value) : null;
}

describe('catalog: all eight packages and eight vehicle classes', () => {
  it('uses the real catalog identifiers and display names', () => {
    const cat = SD.durationCatalog();
    assert.deepEqual(cat.packageIds, PACKAGES);
    assert.deepEqual(cat.classIds, CLASSES);
    assert.deepEqual(cat.classIds, Object.keys(PRICING.cars.tiers));
    for (const c of cat.classes) assert.equal(c.name, PRICING.cars.tiers[c.id].label);
    assert.equal(cat.packages.find((p) => p.id === 'ceramic_1yr').name, Ceramic.PUBLIC_PACKAGE_NAMES.ceramic_1yr);
    assert.equal(cat.packages.find((p) => p.id === 'refresh').name, 'Exterior Refresh & Protect');
    assert.deepEqual(cat.addonIds, PRICING.cars.addons.map((a) => a.id));
  });

  it('marks ceramic as not offered for the Full-Size Cargo Van and nothing else', () => {
    const na = [];
    for (const p of PACKAGES) for (const c of CLASSES) if (!SD.isApplicable(p, c)) na.push(`${p}.${c}`);
    assert.deepEqual(na, ['ceramic_1yr.full_size_van', 'ceramic_3yr.full_size_van']);
    assert.equal(SD.missingDurations(SD.emptyDurationSet()).applicableCells, 62);
  });
});

describe('no invented durations', () => {
  it('starts with every package cell and add-on missing', async () => {
    const r = await act('get_service_durations');
    assert.equal(r.statusCode, 200);
    const v = r.body.serviceDurations;
    assert.equal(v.source, 'default');
    assert.equal(v.approved, null);
    assert.deepEqual(v.counts, { approved: 0, draft: 0, missing: 62, notApplicable: 2 });
    for (const p of PACKAGES) for (const c of CLASSES) {
      if (SD.isApplicable(p, c)) assert.equal(v.draft.packages[p][c], null, `${p}.${c} must start empty`);
    }
    for (const a of Object.values(v.draft.addons)) {
      assert.equal(a.minutes, null);
      assert.equal(a.parallel, null);
    }
    assert.equal(stored(), null, 'reading never writes a default document');
  });

  it('exposes existing code values and published estimates as reference only', () => {
    const ref = SD.referenceValues();
    assert.match(ref.note, /not owner-approved/);
    assert.equal(ref.packagesInUse.ceramic_1yr.small.minutes, Ceramic.PACKAGES.ceramic_1yr.baseMinutes);
    assert.equal(ref.packagesInUse.ceramic_3yr.truck.minutes, Ceramic.PACKAGES.ceramic_3yr.baseMinutes);
    assert.equal(ref.packagesInUse.interior.small.source, 'ceramic_interior');
    assert.equal(ref.packagesInUse.full.small.source, 'single_window');
    assert.equal(ref.packagesInUse.ceramic_1yr.full_size_van, null);
    for (const [id, minutes] of Object.entries(INTERIOR_ADDON_MINUTES)) {
      assert.equal(ref.addonsInUse[id].small.minutes, minutes);
    }
    assert.equal(ref.addonsInUse.ceramic_waterspot.suv2.minutes, Ceramic.SIZE_ADDONS.ceramic_waterspot.minutes.crossover);
    assert.equal(ref.addonsInUse.ceramic_waterspot.full_size_van, null, 'no size band, no reference value');
    for (const byClass of Object.values(ref.addonsInUse)) {
      if (!byClass) continue;
      for (const r of Object.values(byClass)) if (r) assert.ok(Number.isFinite(r.minutes), 'reference minutes are always numbers');
    }
    assert.equal(ref.publishedEstimates.full.text, '~2.5–3h');
    assert.deepEqual(ref.publishedEstimates.full.range, { minMinutes: 150, maxMinutes: 180 });
    assert.equal(ref.publishedEstimates.ceramic_1yr, null);
  });
});

describe('validation', () => {
  it('rejects invalid and unreasonable input with a reason per cell', () => {
    const v = SD.validateDurationSet({
      packages: {
        wash: { small: 'abc', suv2: 59.5, suv3: -10, compact_van: 5, midsize_van: 2000, truck: 60 },
        ceramic_1yr: { full_size_van: 480 },
        bogus: { small: 60 },
        full: { spaceship: 60 },
      },
      addons: { pethair: { minutes: 700 }, nope: { minutes: 10 }, odor: { mode: 'weird', parallel: 'maybe' } },
      capacity: { workdayStart: '18:00', workdayEnd: '08:00', simultaneousTeams: 0, multiVehicle: 'teleport', bookingAdjustmentAllowed: 'sometimes' },
    });
    assert.equal(v.ok, false);
    const codes = Object.fromEntries(v.errors.map((e) => [e.path, e.code]));
    assert.equal(codes['packages.wash.small'], 'not_a_number');
    assert.equal(codes['packages.wash.suv2'], 'not_whole_minutes');
    assert.equal(codes['packages.wash.suv3'], 'out_of_range');
    assert.equal(codes['packages.wash.compact_van'], 'out_of_range');
    assert.equal(codes['packages.wash.midsize_van'], 'out_of_range');
    assert.equal(codes['packages.wash.truck'], undefined);
    assert.equal(codes['packages.ceramic_1yr.full_size_van'], 'not_applicable');
    assert.equal(codes['packages.bogus'], 'unknown_package');
    assert.equal(codes['full.spaceship'], 'unknown_class');
    assert.equal(codes['addons.pethair.minutes'], 'out_of_range');
    assert.equal(codes['addons.nope'], 'unknown_addon');
    assert.equal(codes['addons.odor.mode'], 'invalid_mode');
    assert.equal(codes['addons.odor.parallel'], 'invalid_parallel');
    assert.equal(codes['capacity.workdayEnd'], 'workday_order');
    assert.equal(codes['capacity.simultaneousTeams'], 'out_of_range');
    assert.equal(codes['capacity.multiVehicle'], 'invalid_choice');
    assert.equal(codes['capacity.bookingAdjustmentAllowed'], 'invalid_flag');
  });

  it('warns about values far from the published estimate or the minutes bookings use today', () => {
    const v = SD.validateDurationSet({ packages: { full: { small: 600 }, wash: { small: 15 }, ceramic_1yr: { small: 300 } } });
    assert.equal(v.ok, true);
    const w = Object.fromEntries(v.warnings.map((x) => [x.path, x.code]));
    assert.equal(w['packages.full.small'], 'far_above_published');
    assert.equal(w['packages.wash.small'], 'far_below_published');
    assert.equal(w['packages.ceramic_1yr.small'], 'differs_from_in_use');
  });

  it('refuses to save an invalid draft and writes nothing', async () => {
    const draft = SD.emptyDurationSet();
    draft.packages.wash.small = 'ten';
    const preview = await act('preview_service_durations_draft', { draft, expectedRevision: 0 });
    assert.equal(preview.body.preview.ok, false);
    const r = await act('save_service_durations_draft', { draft, expectedRevision: 0, previewHash: preview.body.preview.previewHash });
    assert.equal(r.statusCode, 400);
    assert.equal(r.body.error, 'invalid_durations');
    assert.equal(stored(), null);
  });
});

describe('draft and approved configuration', () => {
  it('keeps draft, approval and missing values apart through the lifecycle', async () => {
    const draft = SD.emptyDurationSet();
    draft.packages.wash.small = 60;
    draft.packages.full.suv2 = 170;
    const saved = await saveDraft(draft, 0);
    assert.equal(saved.statusCode, 200);
    let v = saved.body.serviceDurations;
    assert.equal(v.revision, 1);
    assert.equal(v.statuses.wash.small, 'draft');
    assert.equal(v.statuses.wash.suv2, 'missing');
    assert.equal(v.statuses.ceramic_1yr.full_size_van, 'n/a');
    assert.equal(v.approved, null, 'saving a draft approves nothing');
    assert.equal(v.pendingApprovalChanges, 2);

    const ok = await approve(1);
    assert.equal(ok.statusCode, 200);
    v = ok.body.serviceDurations;
    assert.equal(v.approved.approvalVersion, 1);
    assert.equal(v.approved.approvedBy, 'owner-test');
    assert.equal(v.approved.fromRevision, 1);
    assert.equal(v.statuses.wash.small, 'approved');
    assert.equal(v.counts.approved, 2);
    assert.equal(v.counts.missing, 60);

    const next = JSON.parse(JSON.stringify(v.draft));
    next.packages.wash.small = 75;
    next.packages.full.suv2 = null;
    const edited = await saveDraft(next, 2);
    v = edited.body.serviceDurations;
    assert.equal(v.statuses.wash.small, 'draft', 'a changed approved value is a draft again');
    assert.equal(v.statuses.full.suv2, 'draft', 'clearing an approved value is a pending draft change');
    assert.equal(v.approved.packages.wash.small, 60, 'approval is untouched by later drafts');

    const reset = await act('discard_service_durations_draft', { expectedRevision: 3 });
    assert.equal(reset.statusCode, 200);
    assert.equal(reset.body.serviceDurations.draft.packages.wash.small, 60);
    assert.equal(reset.body.serviceDurations.pendingApprovalChanges, 0);
    assert.deepEqual(reset.body.serviceDurations.history.map((h) => h.action), ['discard_draft', 'save_draft', 'approve', 'save_draft']);
  });

  it('requires explicit owner approval of the exact preview', async () => {
    const draft = SD.emptyDurationSet();
    draft.packages.maint.truck = 120;
    await saveDraft(draft, 0);
    const preview = await act('preview_service_durations_approval', { expectedRevision: 1 });
    const hash = preview.body.preview.previewHash;
    const noAck = await act('approve_service_durations', { expectedRevision: 1, previewHash: hash });
    assert.equal(noAck.body.error, 'approval_not_confirmed');
    const wrongAck = await act('approve_service_durations', { expectedRevision: 1, previewHash: hash, confirmApproval: true, acknowledgement: 'ok' });
    assert.equal(wrongAck.body.error, 'approval_not_confirmed');
    const badHash = await act('approve_service_durations', { expectedRevision: 1, previewHash: 'x', confirmApproval: true, acknowledgement: SD.APPROVAL_ACKNOWLEDGEMENT });
    assert.equal(badHash.statusCode, 409);
    assert.equal(badHash.body.error, 'preview_stale');
    assert.equal(stored().approved, null);
    const ok = await act('approve_service_durations', { expectedRevision: 1, previewHash: hash, confirmApproval: true, acknowledgement: SD.APPROVAL_ACKNOWLEDGEMENT });
    assert.equal(ok.statusCode, 200);
    const again = await act('preview_service_durations_approval', { expectedRevision: 2 });
    assert.equal(again.body.preview.ok, false);
    assert.equal(again.body.preview.errors[0].code, 'nothing_to_approve');
  });

  it('refuses a save whose preview no longer matches the draft', async () => {
    const draft = SD.emptyDurationSet();
    draft.packages.wash.small = 60;
    const preview = await act('preview_service_durations_draft', { draft, expectedRevision: 0 });
    draft.packages.wash.small = 90;
    const r = await act('save_service_durations_draft', { draft, expectedRevision: 0, previewHash: preview.body.preview.previewHash });
    assert.equal(r.statusCode, 409);
    assert.equal(r.body.error, 'preview_stale');
    assert.equal(stored(), null);
  });
});

describe('bulk editing', () => {
  it('copies one class to others, skipping cells that are not offered', () => {
    const set = SD.emptyDurationSet();
    for (const p of PACKAGES) if (SD.isApplicable(p, 'suv3')) set.packages[p].suv3 = 100 + PACKAGES.indexOf(p);
    const r = SD.applyBulkEdit(set, { type: 'copy_class', fromClass: 'suv3', toClasses: ['truck', 'full_size_van'] });
    assert.equal(r.ok, true);
    assert.equal(r.skipped, 2, 'ceramic on the cargo van is skipped');
    assert.equal(r.set.packages.ceramic_1yr.truck, 106);
    assert.equal(r.set.packages.wash.full_size_van, 100);
    assert.equal(Object.prototype.hasOwnProperty.call(r.set.packages.ceramic_1yr, 'full_size_van'), false);
    assert.equal(set.packages.wash.truck, null, 'the input set is not modified');
  });

  it('sets and clears a selection of cells and rejects invalid minutes', () => {
    const set = SD.emptyDurationSet();
    const r = SD.applyBulkEdit(set, { type: 'set_value', minutes: 90, packageIds: ['wash', 'maint'], classIds: ['small', 'suv2'] });
    assert.equal(r.changed, 4);
    assert.equal(r.set.packages.maint.suv2, 90);
    assert.equal(r.set.packages.maint.suv3, null);
    const c = SD.applyBulkEdit(r.set, { type: 'clear', packageIds: ['wash'] });
    assert.equal(c.set.packages.wash.small, null);
    assert.equal(c.set.packages.maint.small, 90);
    assert.equal(SD.applyBulkEdit(set, { type: 'set_value', minutes: 5 }).ok, false);
    assert.equal(SD.applyBulkEdit(set, { type: 'copy_class', fromClass: 'small', toClasses: [] }).ok, false);
  });
});

describe('add-on durations and effective preview', () => {
  it('adds flat, per-class and per-unit add-ons, and skips parallel ones', () => {
    const set = SD.emptyDurationSet();
    set.packages.interior.suv2 = 150;
    set.addons.pethair = { mode: 'flat', minutes: 45, byClass: set.addons.pethair.byClass, parallel: false };
    set.addons.floormats = { mode: 'flat', minutes: 15, byClass: set.addons.floormats.byClass, parallel: null };
    set.addons.headlight = { mode: 'by_class', minutes: null, byClass: { ...set.addons.headlight.byClass, suv2: 40 }, parallel: true };
    const eff = SD.effectiveDuration(set, {
      packageId: 'interior', classId: 'suv2',
      addons: [{ id: 'pethair' }, { id: 'floormats', qty: 3 }, { id: 'headlight' }],
    });
    assert.equal(eff.status, 'complete');
    assert.equal(eff.totalMinutes, 150 + 45 + 45, 'parallel headlight adds no time');
    assert.equal(eff.parallelUnknown, 1);
    assert.equal(eff.enforced, false);
    const missing = SD.effectiveDuration(set, { packageId: 'interior', classId: 'suv2', addons: [{ id: 'odor' }] });
    assert.equal(missing.status, 'incomplete');
    assert.equal(missing.totalMinutes, null, 'missing values are never estimated');
    assert.deepEqual(missing.missing, [{ addonId: 'odor' }]);
    assert.equal(SD.effectiveDuration(set, { packageId: 'ceramic_1yr', classId: 'full_size_van' }).error, 'not_applicable');
  });

  it('round-trips add-on settings through save and approval', async () => {
    const draft = SD.emptyDurationSet();
    draft.addons.ceramic_waterspot = { mode: 'by_class', minutes: null, byClass: { ...draft.addons.ceramic_waterspot.byClass, small: 60, suv2: 90 }, parallel: false };
    await saveDraft(draft, 0);
    await approve(1);
    const v = (await act('get_service_durations')).body.serviceDurations;
    assert.equal(v.approved.addons.ceramic_waterspot.mode, 'by_class');
    assert.equal(v.approved.addons.ceramic_waterspot.byClass.suv2, 90);
    assert.equal(v.approved.addons.ceramic_waterspot.parallel, false);
  });
});

describe('concurrent administrative edits', () => {
  it('lets exactly one of two tabs saving the same revision win', async () => {
    const a = SD.emptyDurationSet(); a.packages.wash.small = 60;
    const b = SD.emptyDurationSet(); b.packages.wash.small = 90;
    const [pa, pb] = await Promise.all([
      act('preview_service_durations_draft', { draft: a, expectedRevision: 0 }),
      act('preview_service_durations_draft', { draft: b, expectedRevision: 0 }),
    ]);
    const results = await Promise.all([
      act('save_service_durations_draft', { draft: a, expectedRevision: 0, previewHash: pa.body.preview.previewHash }),
      act('save_service_durations_draft', { draft: b, expectedRevision: 0, previewHash: pb.body.preview.previewHash }),
    ]);
    assert.deepEqual(results.map((r) => r.statusCode).sort(), [200, 409]);
    const loser = results.find((r) => r.statusCode === 409);
    assert.equal(loser.body.error, 'version_conflict');
    assert.equal(loser.body.serviceDurations.revision, 1, 'the conflict returns the latest version');
    assert.equal(stored().revision, 1);
  });

  it('refuses a stale tab and a write without a revision', async () => {
    const d = SD.emptyDurationSet(); d.packages.wash.small = 60;
    await saveDraft(d, 0);
    const stale = await act('preview_service_durations_draft', { draft: d, expectedRevision: 0 });
    assert.equal(stale.statusCode, 409);
    const missing = await act('save_service_durations_draft', { draft: d });
    assert.equal(missing.statusCode, 409);
    const approveStale = await act('approve_service_durations', { expectedRevision: 0, confirmApproval: true, acknowledgement: SD.APPROVAL_ACKNOWLEDGEMENT });
    assert.equal(approveStale.statusCode, 409);
  });

  it('loses a race on the stored version even when both requests passed the revision check', async () => {
    const d = SD.emptyDurationSet(); d.packages.wash.small = 60;
    await saveDraft(d, 0);
    const loaded = await SD.loadServiceDurations();
    // Another admin writes between this read and the write.
    const other = SD.emptyDurationSet(); other.packages.wash.small = 80;
    await saveDraft(other, 1);
    const res = await SD.saveServiceDurations({ ...loaded.doc, draft: d }, loaded, 'late-tab');
    assert.equal(res.ok, false);
    assert.equal(res.error, 'version_conflict');
    assert.equal(stored().draft.packages.wash.small, 80);
  });
});

describe('configuration read and write failures', () => {
  it('fails closed when the store cannot be read, and never shows defaults', async () => {
    let reads = 0;
    SD.setServiceDurationsStoreOverride({
      async getWithMetadata() { reads += 1; throw new Error('blobs down'); },
      async setJSON() { throw new Error('must not write'); },
    });
    const r = await act('get_service_durations');
    assert.equal(r.statusCode, 503);
    assert.equal(r.body.error, 'service_durations_unavailable');
    assert.equal(r.body.serviceDurations, undefined);
    assert.equal(reads, 3, 'retries before failing');
    const d = SD.emptyDurationSet(); d.packages.wash.small = 60;
    const w = await act('save_service_durations_draft', { draft: d, expectedRevision: 0, previewHash: 'x' });
    assert.equal(w.statusCode, 503);
  });

  it('fails closed on a stored document that is not valid', async () => {
    store = createCasMemoryStore({ [SD.DOCUMENT_KEY]: { version: 99, revision: 1, draft: {} } });
    SD.setServiceDurationsStoreOverride(store);
    const r = await act('get_service_durations');
    assert.equal(r.statusCode, 503);
    assert.match(r.body.reason, /invalid_document:unsupported_version/);
    store = createCasMemoryStore({ [SD.DOCUMENT_KEY]: { ...SD.emptyDocument(), revision: 2, draft: { packages: { wash: { small: 'x' } } } } });
    SD.setServiceDurationsStoreOverride(store);
    assert.equal((await act('get_service_durations')).statusCode, 503);
  });

  it('reports a write failure and leaves the stored document unchanged', async () => {
    const d = SD.emptyDurationSet(); d.packages.wash.small = 60;
    await saveDraft(d, 0);
    const before = store._data.get(SD.DOCUMENT_KEY).value;
    const origSet = store.setJSON;
    store.setJSON = async () => { throw new Error('write rejected'); };
    const next = JSON.parse(JSON.stringify(d)); next.packages.wash.small = 75;
    const preview = await act('preview_service_durations_draft', { draft: next, expectedRevision: 1 });
    const r = await act('save_service_durations_draft', { draft: next, expectedRevision: 1, previewHash: preview.body.preview.previewHash });
    store.setJSON = origSet;
    assert.equal(r.statusCode, 503);
    assert.equal(r.body.error, 'write_failed');
    assert.equal(store._data.get(SD.DOCUMENT_KEY).value, before);
  });
});

describe('persistence', () => {
  it('stores one versioned document with history and reads it back identically', async () => {
    const d = SD.emptyDurationSet(); d.packages.refresh.truck = 240; d.capacity.simultaneousTeams = 1; d.capacity.workdayStart = '08:00'; d.capacity.workdayEnd = '17:00';
    await saveDraft(d, 0);
    await approve(1);
    const raw = stored();
    assert.equal(raw.version, SD.CONTRACT_VERSION);
    assert.equal(raw.revision, 2);
    assert.equal(raw.updatedBy, 'owner-test');
    assert.equal(raw.history.length, 2);
    assert.equal(raw.history[0].changes[0].packageId, 'refresh');
    assert.deepEqual([...store._data.keys()], [SD.DOCUMENT_KEY], 'only the service-durations document is written');
    const loaded = await SD.loadServiceDurations();
    assert.equal(loaded.source, 'stored');
    assert.equal(loaded.doc.approved.packages.refresh.truck, 240);
    assert.equal(loaded.doc.approved.capacity.workdayEnd, '17:00');
    assert.equal(SD.STORE_NAME, 'cd1-ops-settings');
    assert.equal(SD.DOCUMENT_KEY, 'service-durations');
  });

  it('caps the stored history', () => {
    let doc = SD.emptyDocument();
    for (let i = 0; i < 230; i += 1) {
      const d = SD.emptyDurationSet(); d.packages.wash.small = 20 + (i % 100);
      doc = { ...SD.applyDraftSave(doc, SD.planDraftSave(doc, d), 'x'), revision: doc.revision + 1 };
    }
    assert.equal(doc.history.length, 200);
  });
});

describe('authorization (real ops-settings handler)', () => {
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

  it('refuses unauthenticated requests and untrusted origins', async () => {
    let h = loadHandler({ ok: false, error: 'unauthorized' });
    try {
      const r = await post(h.handler, { action: 'get_service_durations' });
      assert.equal(r.status, 401);
    } finally { h.restore(); }
    h = loadHandler({ ok: true, username: 'owner-test' });
    try {
      const r = await post(h.handler, { action: 'get_service_durations' }, { origin: 'https://evil.example', 'x-admin-key': 't' });
      assert.equal(r.status, 403);
      assert.equal(stored(), null);
    } finally { h.restore(); }
  });

  it('runs the full flow for an authenticated admin and records the actor', async () => {
    const h = loadHandler({ ok: true, username: 'owner-test' });
    try {
      const got = await post(h.handler, { action: 'get_service_durations' });
      assert.equal(got.status, 200);
      const draft = got.body.serviceDurations.draft;
      draft.packages.premium.small = 230;
      const pv = await post(h.handler, { action: 'preview_service_durations_draft', draft, expectedRevision: 0 });
      const sv = await post(h.handler, { action: 'save_service_durations_draft', draft, expectedRevision: 0, previewHash: pv.body.preview.previewHash });
      assert.equal(sv.status, 200);
      assert.equal(stored().history[0].by, 'owner-test');
    } finally { h.restore(); }
  });
});

describe('activation safeguards', () => {
  it('has no runtime enforcement and no switch to turn it on', async () => {
    assert.equal(SD.isDurationEnforcementActive(), false);
    assert.equal(SD.ENFORCEMENT_GATE.active, false);
    assert.equal(SD.ENFORCEMENT_GATE.defaultState, 'off');
    const d = SD.emptyDurationSet(); d.packages.wash.small = 60;
    await saveDraft(d, 0);
    await approve(1);
    assert.equal(SD.isDurationEnforcementActive(), false, 'approval does not activate enforcement');
    const v = (await act('get_service_durations')).body.serviceDurations;
    assert.equal(v.enforcement.active, false);
    const r = await act('get_service_durations', { enforcement: { active: true } });
    assert.equal(r.body.serviceDurations.enforcement.active, false);
  });

  it('is not read by booking, availability, reservation, confirmation, assignment or pricing code', () => {
    // The Capacity Engine (gated, evaluation only) and Duration Enforcement V1
    // (CD1_DURATION_ENFORCEMENT, default off; approved values only) are the
    // readers of approved durations. Booking paths reach them only through the gate.
    const allowed = new Set(['netlify/lib/service-durations.js', 'netlify/functions/ops-settings.js', 'netlify/lib/capacity-engine.js', 'netlify/lib/booking-request-groups.js', 'netlify/lib/duration-enforcement.js']);
    const offenders = [];
    for (const dir of ['netlify/functions', 'netlify/lib', 'assets']) {
      const walk = (rel) => {
        for (const entry of fs.readdirSync(path.join(ROOT, rel), { withFileTypes: true })) {
          const child = `${rel}/${entry.name}`;
          if (entry.isDirectory()) { if (entry.name !== 'node_modules') walk(child); continue; }
          if (!/\.(js|mjs|cjs)$/.test(entry.name) || allowed.has(child)) continue;
          if (/service-durations/.test(read(child))) offenders.push(child);
        }
      };
      walk(dir);
    }
    assert.deepEqual(offenders, []);
    for (const f of ['index.html', 'admin-ops.html']) {
      // The only reference allowed is the navigation link to the Owner Studio page.
      const src = read(f).replace(/<a href="\/admin\/owner-studio\/durations"[^>]*>Service Durations<\/a>/g, '');
      assert.doesNotMatch(src, /service-durations|serviceDurations|service_durations/i, `${f} must not read duration configuration`);
    }
  });

  it('never reads the historical autoConfirmAppointments flag', () => {
    const code = read('netlify/lib/service-durations.js').replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
    assert.doesNotMatch(code, /autoConfirmAppointments|getOpsSettings|SETTINGS_KEY|'platform'/);
    assert.doesNotMatch(read('admin-owner-studio-durations.html'), /autoConfirmAppointments/);
  });

  it('keeps services without approved durations ineligible for future automatic confirmation', async () => {
    const d = SD.emptyDurationSet(); d.packages.wash.small = 60; d.packages.wash.suv2 = 70;
    await saveDraft(d, 0);
    let doc = (await SD.loadServiceDurations()).doc;
    assert.equal(SD.durationEligibility(doc, { packageId: 'wash', classId: 'small' }).autoConfirmEligible, false, 'draft values never count');
    await approve(1);
    doc = (await SD.loadServiceDurations()).doc;
    assert.equal(SD.durationEligibility(doc, { packageId: 'wash', classId: 'small' }).autoConfirmEligible, true);
    assert.equal(SD.durationEligibility(doc, { packageId: 'full', classId: 'small' }).reason, 'duration_not_approved');
    assert.equal(SD.durationEligibility(doc, { packageId: 'wash', classId: 'small', addons: [{ id: 'odor' }] }).autoConfirmEligible, false);
  });

  it('leaves existing ceramic and RV duration calculations unchanged after approval', async () => {
    const vehicle = { category: 'cars', tier: 'suv2', pkgId: 'ceramic_3yr', addons: [{ id: 'ceramic_wheels' }] };
    const before = Ceramic.durationForVehicle(vehicle);
    const rvBefore = [25, 40, 10].map((ft) => Rv.estimateExteriorWashMinutes(ft));
    const d = SD.emptyDurationSet(); d.packages.ceramic_3yr.suv2 = 300; d.packages.interior.suv2 = 60;
    await saveDraft(d, 0);
    await approve(1);
    assert.deepEqual(Ceramic.durationForVehicle(vehicle), before);
    assert.deepEqual([25, 40, 10].map((ft) => Rv.estimateExteriorWashMinutes(ft)), rvBefore);
    assert.equal(Ceramic.PACKAGES.ceramic_3yr.baseMinutes, 600);
    assert.deepEqual(rvBefore.slice(0, 2), [150, 280]);
  });

  it('does not change pricing or catalog data', async () => {
    const snapshot = JSON.stringify({ cars: PRICING.cars, interior: INTERIOR_ADDON_MINUTES, ceramic: Ceramic.PACKAGES, size: Ceramic.SIZE_ADDONS });
    const d = SD.emptyDurationSet(); d.packages.full.small = 180; d.addons.pethair.minutes = 45;
    await saveDraft(d, 0);
    await approve(1);
    SD.referenceValues();
    SD.applyBulkEdit(d, { type: 'copy_class', fromClass: 'small', toClasses: CLASSES });
    assert.equal(JSON.stringify({ cars: PRICING.cars, interior: INTERIOR_ADDON_MINUTES, ceramic: Ceramic.PACKAGES, size: Ceramic.SIZE_ADDONS }), snapshot);
  });

  it('never touches booking records', async () => {
    const { setBookingStoreOverride, getBookingRecord } = require('../netlify/lib/booking-repository');
    const booking = { id: 'CD1-SD-1', bookingVersion: 3, appointmentDurationMinutes: 120, package: 'Premium Detail', appointmentStatus: 'confirmed' };
    const bookings = createCasMemoryStore({ 'CD1-SD-1': booking });
    setBookingStoreOverride(bookings);
    try {
      const before = bookings._data.get('CD1-SD-1');
      const d = SD.emptyDurationSet(); d.packages.full.suv2 = 175;
      await saveDraft(d, 0);
      await approve(1);
      assert.equal(bookings._data.get('CD1-SD-1'), before, 'same entry, same etag');
      assert.equal((await getBookingRecord('CD1-SD-1')).booking.appointmentDurationMinutes, 120);
    } finally { setBookingStoreOverride(null); }
  });
});
