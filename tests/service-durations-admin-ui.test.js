'use strict';

/**
 * Service Durations admin page (Owner Studio) — DOM behaviour in jsdom.
 * The page's fetch calls are answered by the real serviceDurationsAction over
 * an in-memory CAS store, so the screen and the server logic are tested together.
 */

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { JSDOM, VirtualConsole } = require('jsdom');

const { createCasMemoryStore } = require('./helpers/cas-memory-store');
const SD = require('../netlify/lib/service-durations');

const ROOT = path.join(__dirname, '..');
const HTML = fs.readFileSync(path.join(ROOT, 'admin-owner-studio-durations.html'), 'utf8');
const INLINE_APP = [...HTML.matchAll(/<script(?:\s[^>]*)?>([\s\S]*?)<\/script>/g)]
  .map((m) => m[1]).filter((s) => s.trim()).pop();
const HTML_NO_SCRIPTS = HTML.replace(/<script[\s\S]*?<\/script>/g, '');

let store;
beforeEach(() => { store = createCasMemoryStore(); SD.setServiceDurationsStoreOverride(store); });
afterEach(() => SD.setServiceDurationsStoreOverride(null));

function stored() {
  const e = store._data.get(SD.DOCUMENT_KEY);
  return e ? JSON.parse(e.value) : null;
}

async function boot(opts = {}) {
  const errors = [];
  const virtualConsole = new VirtualConsole();
  virtualConsole.on('jsdomError', (e) => errors.push(String(e.message || e)));
  const dom = new JSDOM(HTML_NO_SCRIPTS, {
    runScripts: 'outside-only',
    pretendToBeVisual: true,
    virtualConsole,
    url: 'https://cardetail1.com/admin/owner-studio/durations',
  });
  const { window } = dom;
  const calls = [];
  window.CD1AdminSession = { getToken: () => 'test-token' };
  window.fetch = async (url, init) => {
    const body = JSON.parse(init.body);
    calls.push({ url: String(url), body, headers: init.headers });
    if (opts.status) return { status: opts.status, json: async () => ({ ok: false, error: 'unauthorized' }) };
    const { action, ...rest } = body;
    const res = await SD.serviceDurationsAction(action, rest, 'owner-ui', { loadOpts: { sleep: async () => {} } });
    return { status: res.statusCode, json: async () => JSON.parse(JSON.stringify(res.body)) };
  };
  window.confirm = () => true;
  window.HTMLElement.prototype.scrollIntoView = function () {};
  const uncaught = [];
  window.addEventListener('error', (e) => uncaught.push(String(e.message || e.error)));
  window.addEventListener('unhandledrejection', (e) => uncaught.push(String(e.reason && e.reason.message || e.reason)));
  vm.runInContext(INLINE_APP, dom.getInternalVMContext());
  await settle(window);
  return { dom, window, document: window.document, calls, uncaught, errors };
}

async function settle(window) {
  for (let i = 0; i < 60; i += 1) {
    await new Promise((r) => setTimeout(r, 5));
    if (!window.CD1ServiceDurationsPage.state.busy) {
      await new Promise((r) => setTimeout(r, 5));
      if (!window.CD1ServiceDurationsPage.state.busy) return;
    }
  }
}

function type(window, input, value) {
  input.value = value;
  input.dispatchEvent(new window.Event('input', { bubbles: true }));
}
function click(window, el) {
  el.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
}
const cell = (doc, pkg, cls) => doc.querySelector(`#matrix-table input[data-pkg="${pkg}"][data-cls="${cls}"]`);

describe('Service Durations admin page', () => {
  it('renders all eight packages by eight classes, with ceramic not offered for the cargo van', async () => {
    const { document, uncaught, calls } = await boot();
    assert.deepEqual(uncaught, []);
    assert.equal(calls[0].body.action, 'get_service_durations');
    assert.equal(calls[0].headers['x-admin-key'], 'test-token');
    const rows = document.querySelectorAll('#matrix-table tbody tr');
    assert.equal(rows.length, 8);
    assert.equal(document.querySelectorAll('#matrix-table thead th').length, 9);
    assert.equal(document.querySelectorAll('#matrix-table input[data-pkg]').length, 62);
    assert.equal(document.querySelectorAll('#matrix-table td[data-status="n/a"]').length, 2);
    assert.equal(document.querySelectorAll('#matrix-table td[data-status="missing"]').length, 62);
    assert.match(document.querySelector('#matrix-table tbody').textContent, /Exterior Refresh & Protect/);
    assert.match(document.querySelector('#matrix-table thead').textContent, /Full-Size Passenger Van/);
    assert.match(document.querySelector('#matrix-table tbody').textContent, /Published: ~2\.5–3h \(reference\)/);
    assert.equal(document.getElementById('stat-missing').textContent, '62');
    assert.equal(document.querySelectorAll('#addons-table tbody tr').length, 36);
    assert.equal(document.getElementById('enforcement-pill').textContent, 'Enforcement off');
    assert.equal(cell(document, 'wash', 'small').value, '', 'no value is pre-filled');
  });

  it('marks edits as draft, blocks invalid input, and saves only after a preview', async () => {
    const { window, document } = await boot();
    const save = document.getElementById('btn-preview-save');
    assert.equal(save.disabled, true, 'nothing to save yet');
    type(window, cell(document, 'wash', 'small'), '60');
    assert.equal(cell(document, 'wash', 'small').closest('td').dataset.status, 'draft');
    assert.equal(save.disabled, false);
    type(window, cell(document, 'wash', 'suv2'), '7.5');
    assert.equal(cell(document, 'wash', 'suv2').closest('td').dataset.invalid, 'true');
    assert.match(cell(document, 'wash', 'suv2').closest('td').textContent, /whole minutes/);
    assert.equal(save.disabled, true, 'invalid input blocks saving');
    type(window, cell(document, 'wash', 'suv2'), '2000');
    assert.match(cell(document, 'wash', 'suv2').closest('td').textContent, /Allowed range is 15–1440/);
    type(window, cell(document, 'wash', 'suv2'), '70');
    assert.equal(save.disabled, false);

    click(window, save);
    await settle(window);
    assert.equal(document.getElementById('review-panel').hidden, false);
    assert.match(document.getElementById('review-body').textContent, /2 change\(s\)/);
    assert.equal(stored(), null, 'the preview writes nothing');
    click(window, document.getElementById('btn-confirm-save'));
    await settle(window);
    assert.equal(stored().revision, 1);
    assert.equal(stored().draft.packages.wash.suv2, 70);
    assert.equal(stored().approved, null);
    assert.match(document.getElementById('status-banner').textContent, /Draft saved/);
    assert.equal(document.getElementById('stat-revision').textContent, '1');
  });

  it('approves only after the owner ticks the approval statement', async () => {
    const { window, document } = await boot();
    type(window, cell(document, 'full', 'suv3'), '200');
    click(window, document.getElementById('btn-preview-save')); await settle(window);
    click(window, document.getElementById('btn-confirm-save')); await settle(window);
    click(window, document.getElementById('btn-review-approval')); await settle(window);
    const approveBtn = document.getElementById('btn-confirm-approve');
    assert.equal(approveBtn.hidden, false);
    assert.equal(approveBtn.disabled, true);
    assert.match(document.getElementById('ack-text').textContent, /I approve these service durations as the owner/);
    click(window, approveBtn); await settle(window);
    assert.equal(stored().approved, null, 'no approval without the statement');
    const ack = document.getElementById('ack-approve');
    ack.checked = true;
    ack.dispatchEvent(new window.Event('change', { bubbles: true }));
    assert.equal(approveBtn.disabled, false);
    click(window, approveBtn); await settle(window);
    assert.equal(stored().approved.approvalVersion, 1);
    assert.equal(stored().approved.packages.full.suv3, 200);
    assert.equal(cell(document, 'full', 'suv3').closest('td').dataset.status, 'approved');
    assert.match(document.getElementById('history-list').textContent, /Approved \(version 1\)/);
  });

  it('copies a class to other classes and bulk-sets the filtered cells', async () => {
    const { window, document } = await boot();
    for (const p of ['wash', 'maint', 'ceramic_1yr']) type(window, cell(document, p, 'suv3'), '120');
    document.getElementById('copy-from').value = 'suv3';
    for (const cls of ['truck', 'full_size_van']) document.querySelector(`#copy-to input[value="${cls}"]`).checked = true;
    click(window, document.getElementById('btn-copy'));
    assert.equal(cell(document, 'maint', 'truck').value, '120');
    assert.equal(cell(document, 'ceramic_1yr', 'truck').value, '120');
    assert.equal(cell(document, 'ceramic_1yr', 'full_size_van'), null, 'not offered: no input');
    assert.match(document.getElementById('status-banner').textContent, /Copied 14 cell\(s\), skipped 2 not offered/);

    const filter = document.getElementById('filter-package');
    filter.value = 'refresh';
    filter.dispatchEvent(new window.Event('change', { bubbles: true }));
    for (const box of document.querySelectorAll('#filter-classes input')) box.checked = ['small', 'suv2'].includes(box.value);
    document.getElementById('filter-classes').dispatchEvent(new window.Event('change', { bubbles: true }));
    assert.equal(document.querySelectorAll('#matrix-table tbody tr').length, 1);
    assert.equal(document.querySelectorAll('#matrix-table input[data-pkg]').length, 2);
    document.getElementById('bulk-minutes').value = '230';
    click(window, document.getElementById('btn-bulk-set'));
    const state = window.CD1ServiceDurationsPage.state;
    assert.equal(state.working.packages.refresh.small, 230);
    assert.equal(state.working.packages.refresh.suv2, 230);
    assert.equal(state.working.packages.refresh.suv3, null, 'hidden cells are not touched');
    document.getElementById('bulk-minutes').value = '3';
    click(window, document.getElementById('btn-bulk-set'));
    assert.equal(state.working.packages.refresh.small, 230, 'invalid bulk minutes change nothing');
  });

  it('edits add-on durations per class and the parallel setting', async () => {
    const { window, document } = await boot();
    const mode = document.querySelector('select[data-mode="ceramic_waterspot"]');
    mode.value = 'by_class';
    mode.dispatchEvent(new window.Event('change', { bubbles: true }));
    const suv2 = document.querySelector('input[data-addon="ceramic_waterspot"][data-cls="suv2"]');
    type(window, suv2, '90');
    const par = document.querySelector('select[data-parallel="pethair"]');
    par.value = 'no';
    par.dispatchEvent(new window.Event('change', { bubbles: true }));
    type(window, document.querySelector('input[data-addon="pethair"]'), '45');
    click(window, document.getElementById('btn-preview-save')); await settle(window);
    click(window, document.getElementById('btn-confirm-save')); await settle(window);
    const saved = stored().draft.addons;
    assert.equal(saved.ceramic_waterspot.mode, 'by_class');
    assert.equal(saved.ceramic_waterspot.byClass.suv2, 90);
    assert.equal(saved.pethair.minutes, 45);
    assert.equal(saved.pethair.parallel, false);
  });

  it('shows a conflict instead of overwriting another admin\'s save', async () => {
    const { window, document } = await boot();
    // Another tab saves first.
    const other = SD.emptyDurationSet(); other.packages.wash.small = 80;
    const pv = await SD.serviceDurationsAction('preview_service_durations_draft', { draft: other, expectedRevision: 0 });
    await SD.serviceDurationsAction('save_service_durations_draft', { draft: other, expectedRevision: 0, previewHash: pv.body.preview.previewHash });
    type(window, cell(document, 'wash', 'small'), '60');
    click(window, document.getElementById('btn-preview-save')); await settle(window);
    assert.equal(document.getElementById('conflict-banner').hidden, false);
    assert.match(document.getElementById('status-banner').textContent, /Nothing was saved/);
    assert.equal(stored().draft.packages.wash.small, 80);
    click(window, document.getElementById('btn-reload-latest')); await settle(window);
    assert.equal(cell(document, 'wash', 'small').value, '80');
    assert.equal(document.getElementById('conflict-banner').hidden, true);
  });

  it('shows nothing and changes nothing when the configuration cannot be read', async () => {
    SD.setServiceDurationsStoreOverride({ async getWithMetadata() { throw new Error('down'); }, async setJSON() { throw new Error('no'); } });
    const { document } = await boot();
    assert.equal(document.getElementById('sd-app').hidden, true);
    assert.match(document.getElementById('status-banner').textContent, /could not be read/);
  });

  it('asks an unauthenticated visitor to sign in', async () => {
    const { document } = await boot({ status: 401 });
    assert.equal(document.getElementById('sd-app').hidden, true);
    assert.match(document.getElementById('status-banner').textContent, /Sign in/);
  });

  it('previews an effective duration and reports missing values', async () => {
    const { window, document } = await boot();
    document.getElementById('eff-package').value = 'wash';
    document.getElementById('eff-class').value = 'small';
    click(window, document.getElementById('btn-effective')); await settle(window);
    assert.match(document.getElementById('eff-result').textContent, /Incomplete — missing values/);
    assert.match(document.getElementById('eff-result').textContent, /Enforcement is off/);
  });

  it('is usable on a phone', () => {
    assert.match(HTML, /<meta name="viewport" content="width=device-width, initial-scale=1">/);
    assert.match(HTML, /@media \(max-width: 720px\)/);
    assert.match(HTML, /\.sd-scroll \{ overflow-x:auto; -webkit-overflow-scrolling:touch;/);
    assert.match(HTML, /\.sd-matrix \.sd-pkg \{ position:sticky; left:0;/, 'package names stay visible while scrolling sideways');
    assert.match(HTML, /\.sd-cell input \{ width:74px; min-height:40px;/, 'touch-sized inputs');
    const numberInputs = HTML_NO_SCRIPTS.match(/type="number"/g) || [];
    const scriptNumberInputs = (INLINE_APP.match(/type="number" inputmode="numeric"/g) || []).length;
    assert.ok(scriptNumberInputs >= 5, 'every rendered number input requests the numeric keypad');
    assert.ok(numberInputs.length >= 1);
    assert.match(HTML, /<meta name="robots" content="noindex,nofollow">/);
  });
});
