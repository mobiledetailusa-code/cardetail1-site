'use strict';

/**
 * Booking Policy page (Owner Studio) in jsdom; fetches answered by the real
 * bookingPolicyAction over an in-memory CAS store.
 */

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { JSDOM, VirtualConsole } = require('jsdom');

const { createCasMemoryStore } = require('./helpers/cas-memory-store');
const BP = require('../netlify/lib/booking-policy');

const HTML = fs.readFileSync(path.join(__dirname, '..', 'admin-owner-studio-booking-policy.html'), 'utf8');
const INLINE_APP = [...HTML.matchAll(/<script(?:\s[^>]*)?>([\s\S]*?)<\/script>/g)].map((m) => m[1]).filter((s) => s.trim()).pop();
const HTML_NO_SCRIPTS = HTML.replace(/<script[\s\S]*?<\/script>/g, '');
const AVAIL = { version: 1, businessTimezone: 'America/New_York', weekendMode: 'legacy', supervisedEffectiveDate: null, dateOverrides: { '2099-02-01': { enabled: true, capacity: 2, arrivalWindows: ['8:00 AM'] } } };

let store;
beforeEach(() => { store = createCasMemoryStore(); BP.setBookingPolicyStoreOverride(store); });
afterEach(() => BP.setBookingPolicyStoreOverride(null));
const stored = () => { const e = store._data.get(BP.DOCUMENT_KEY); return e ? JSON.parse(e.value) : null; };

async function boot(opts = {}) {
  const dom = new JSDOM(HTML_NO_SCRIPTS, { runScripts: 'outside-only', pretendToBeVisual: true, virtualConsole: new VirtualConsole(), url: 'https://cardetail1.com/admin/owner-studio/booking-policy' });
  const { window } = dom;
  const calls = [];
  window.CD1AdminSession = { getToken: () => 'test-token' };
  window.fetch = async (url, init) => {
    const body = JSON.parse(init.body);
    calls.push(body.action);
    if (opts.status) return { status: opts.status, json: async () => ({ ok: false, error: 'unauthorized' }) };
    const { action, ...rest } = body;
    const res = await BP.bookingPolicyAction(action, rest, 'owner-ui', { env: opts.env || {}, loadOpts: { sleep: async () => {} }, loadAvailability: async () => ({ ok: true, config: AVAIL }), todayIso: '2099-01-01' });
    return { status: res.statusCode, json: async () => JSON.parse(JSON.stringify(res.body)) };
  };
  window.confirm = () => true;
  window.HTMLElement.prototype.scrollIntoView = function () {};
  const uncaught = [];
  window.addEventListener('error', (e) => uncaught.push(String(e.message || e.error)));
  vm.runInContext(INLINE_APP, dom.getInternalVMContext());
  await settle(window);
  return { window, document: window.document, calls, uncaught };
}
async function settle(window) {
  for (let i = 0; i < 80; i += 1) {
    await new Promise((r) => setTimeout(r, 5));
    if (!window.CD1BookingPolicyPage.state.busy) { await new Promise((r) => setTimeout(r, 5)); if (!window.CD1BookingPolicyPage.state.busy) return; }
  }
}
const click = (w, el) => el.dispatchEvent(new w.MouseEvent('click', { bubbles: true }));
function type(w, input, value) { input.value = value; input.dispatchEvent(new w.Event('input', { bubbles: true })); }

describe('Booking Policy page', () => {
  it('shows proposed, approved and active states with the approved decisions pre-filled, nothing stored', async () => {
    const { document, uncaught } = await boot();
    assert.equal(document.getElementById('bp-app').hidden, false);
    assert.equal(document.getElementById('st-draft').textContent, 'Proposal (not saved)');
    assert.equal(document.getElementById('st-approved').textContent, 'Not approved');
    assert.equal(document.getElementById('st-active').textContent, 'Not active');
    assert.equal(document.getElementById('f-maxRequestsPerWindow').value, '5');
    assert.equal(document.getElementById('f-requestValidityHours').value, '24');
    assert.equal(document.getElementById('f-offerValidityHours').value, '4');
    assert.equal(document.querySelector('input[name="confirmationMode"]:checked').value, 'hybrid');
    assert.equal(document.getElementById('proposal-note').hidden, false);
    assert.equal(stored(), null);
    assert.deepEqual(uncaught, []);
  });

  it('previews, saves, reviews and approves with the explicit acknowledgement — never activates', async () => {
    const { window, document, calls } = await boot();
    click(window, document.getElementById('btn-preview-save'));
    await settle(window);
    assert.equal(document.getElementById('review-panel').hidden, false);
    assert.match(document.getElementById('review-body').textContent, /Draft preview/);
    click(window, document.getElementById('btn-confirm-save'));
    await settle(window);
    assert.equal(stored().draft.maxRequestsPerWindow, 5);
    click(window, document.getElementById('btn-review-approval'));
    await settle(window);
    assert.equal(document.getElementById('btn-confirm-approve').disabled, true, 'needs the acknowledgement');
    assert.match(document.getElementById('review-body').textContent, /does not activate/);
    assert.match(document.getElementById('review-body').textContent, /1 date exception/);
    const ack = document.getElementById('ack-approve');
    ack.checked = true;
    ack.dispatchEvent(new window.Event('change', { bubbles: true }));
    click(window, document.getElementById('btn-confirm-approve'));
    await settle(window);
    assert.equal(stored().approved.approvalVersion, 1);
    assert.match(document.getElementById('st-approved').textContent, /5 requests\/window/);
    assert.equal(document.getElementById('st-active').textContent, 'Not active');
    assert.equal(document.getElementById('active-pill').textContent, 'Policy not active');
    assert.deepEqual(calls.slice(-2), ['preview_booking_policy_approval', 'approve_booking_policy']);
  });

  it('flags invalid values and blocks saving', async () => {
    const { window, document } = await boot();
    type(window, document.getElementById('f-offerValidityHours'), '6');
    const field = document.querySelector('[data-field="offerValidityHours"]');
    assert.equal(field.dataset.invalid, 'true');
    assert.equal(document.getElementById('btn-preview-save').disabled, true);
  });

  it('shows runtime gates read-only, with no activation control', async () => {
    const { document } = await boot({ env: { CD1_REQUEST_CAPACITY_MODE: 'policy', DATABASE_URL: 'x' } });
    const rows = [...document.querySelectorAll('#gates-body tr')];
    assert.deepEqual(rows.map((r) => r.dataset.gate), ['requestCapacity', 'confirmedCapacity', 'alternativeOffers', 'autoConfirmation']);
    assert.match(rows[0].textContent, /atomic/);
    assert.match(rows[0].textContent, /requires_confirmed_capacity_enforcement/);
    assert.equal(document.querySelectorAll('#gates input, #gates button, #gates select').length, 0);
  });

  it('lists date exceptions with their policy meaning', async () => {
    const { document } = await boot();
    assert.match(document.getElementById('dates-list').textContent, /2099-02-01.*2 booking\(s\) per arrival window.*NOT from this date's capacity 2/);
  });

  it('reports a concurrent edit with a reload option', async () => {
    const { window, document } = await boot();
    store._data.set(BP.DOCUMENT_KEY, { value: JSON.stringify({ ...BP.emptyDocument(), revision: 3 }), etag: 'other' });
    type(window, document.getElementById('f-maxRequestsPerWindow'), '4');
    click(window, document.getElementById('btn-preview-save'));
    await settle(window);
    assert.equal(document.getElementById('conflict-banner').hidden, false);
  });

  it('asks for sign-in without a session', async () => {
    const { document } = await boot({ status: 401 });
    assert.equal(document.getElementById('bp-app').hidden, true);
    assert.match(document.getElementById('status-banner').textContent, /Sign in/);
  });

  it('is linked from Owner Studio, the durations page, Admin Ops and QuickOps', () => {
    const read = (f) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
    for (const f of ['admin-owner-studio.html', 'admin-owner-studio-catalog.html', 'admin-owner-studio-durations.html', 'admin-ops.html']) {
      assert.match(read(f), /href="\/admin\/owner-studio\/booking-policy"/, f);
    }
    const { quickOpsPage } = require('../netlify/lib/quick-ops-html');
    const { projectQuickOpsBooking } = require('../netlify/lib/admin-quick-ops-view');
    const html = quickOpsPage(projectQuickOpsBooking({ id: 'CD1-QO', firstName: 'Q', vehicles: [], preferredDate: '2099-01-01' }), 'csrf').body;
    assert.match(html, /data-owner-links[\s\S]*\/admin\/owner-studio\/booking-policy/);
  });
});
