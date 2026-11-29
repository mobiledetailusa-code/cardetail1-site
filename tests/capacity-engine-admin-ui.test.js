'use strict';

/**
 * Capacity preview panel on the Owner Studio Service Durations page (jsdom).
 * Page fetches are answered by the real serviceDurationsAction and
 * capacityAction over in-memory stores.
 */

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { JSDOM, VirtualConsole } = require('jsdom');

const { createCasMemoryStore } = require('./helpers/cas-memory-store');
const SD = require('../netlify/lib/service-durations');
const CE = require('../netlify/lib/capacity-engine');
const SlotIndex = require('../netlify/lib/slot-index');

const ROOT = path.join(__dirname, '..');
const HTML = fs.readFileSync(path.join(ROOT, 'admin-owner-studio-durations.html'), 'utf8');
const INLINE_APP = [...HTML.matchAll(/<script(?:\s[^>]*)?>([\s\S]*?)<\/script>/g)].map((m) => m[1]).filter((s) => s.trim()).pop();
const HTML_NO_SCRIPTS = HTML.replace(/<script[\s\S]*?<\/script>/g, '');
const DATE = '2027-03-10';
const AVAIL = { version: 1, businessTimezone: 'America/New_York', weekendMode: 'legacy', supervisedEffectiveDate: null, dateOverrides: {} };

let sdStore;
let idx;
beforeEach(() => {
  sdStore = createCasMemoryStore();
  SD.setServiceDurationsStoreOverride(sdStore);
  idx = createCasMemoryStore();
  idx.list = async ({ prefix = '' } = {}) => ({ blobs: [...idx._data.keys()].filter((k) => k.startsWith(prefix)).map((key) => ({ key })) });
  CE.setCapacityStoreOverride(idx);
  CE.setCapacityBookingReaderOverride(async () => new Map());
});
afterEach(() => {
  SD.setServiceDurationsStoreOverride(null);
  CE.setCapacityStoreOverride(null);
  CE.setCapacityBookingReaderOverride(null);
});

const act = (a, b = {}) => SD.serviceDurationsAction(a, b, 'owner-test', { loadOpts: { sleep: async () => {} } });

async function approveAll() {
  const set = SD.emptyDurationSet();
  for (const p of Object.keys(set.packages)) for (const c of Object.keys(set.packages[p])) set.packages[p][c] = 60;
  Object.assign(set.capacity, { simultaneousTeams: 1, travelBufferMinutes: 15, prepCleanupMinutes: 15, workdayStart: '08:00', workdayEnd: '17:00', parallelAddons: 'never', multiVehicle: 'sequential' });
  const pv = await act('preview_service_durations_draft', { draft: set, expectedRevision: 0 });
  await act('save_service_durations_draft', { draft: set, expectedRevision: 0, previewHash: pv.body.preview.previewHash });
  const ap = await act('preview_service_durations_approval', { expectedRevision: 1 });
  await act('approve_service_durations', { expectedRevision: 1, previewHash: ap.body.preview.previewHash, confirmApproval: true, acknowledgement: SD.APPROVAL_ACKNOWLEDGEMENT });
}

async function boot() {
  const virtualConsole = new VirtualConsole();
  const dom = new JSDOM(HTML_NO_SCRIPTS, { runScripts: 'outside-only', pretendToBeVisual: true, virtualConsole, url: 'https://cardetail1.com/admin/owner-studio/durations' });
  const { window } = dom;
  const calls = [];
  window.CD1AdminSession = { getToken: () => 'test-token' };
  window.fetch = async (url, init) => {
    const body = JSON.parse(init.body);
    calls.push(body.action);
    const { action, ...rest } = body;
    const res = CE.CAPACITY_ACTIONS.includes(action)
      ? await CE.capacityAction(action, rest, { loadAvailability: async () => ({ ok: true, config: AVAIL }) })
      : await SD.serviceDurationsAction(action, rest, 'owner-ui', { loadOpts: { sleep: async () => {} } });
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
    if (!window.CD1ServiceDurationsPage.state.busy) {
      await new Promise((r) => setTimeout(r, 5));
      if (!window.CD1ServiceDurationsPage.state.busy) return;
    }
  }
}

async function preview(env, { date = DATE, start = '8:00 AM', vehicles = '1' } = {}) {
  const { window, document } = env;
  document.getElementById('cp-date').value = date;
  document.getElementById('cp-start').value = start;
  document.getElementById('cp-vehicles').value = vehicles;
  document.getElementById('btn-capacity').dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
  await settle(window);
  return document.getElementById('cp-result');
}

describe('capacity preview panel', () => {
  it('renders the section, rail link and evaluation-only notice', async () => {
    const env = await boot();
    assert.ok(env.document.getElementById('capacity-preview'));
    assert.ok(env.document.querySelector('a.rail-link[href="#capacity-preview"]'));
    assert.match(env.document.getElementById('capacity-preview').textContent, /evaluation only/i);
    assert.deepEqual(env.uncaught, []);
  });

  it('shows incomplete configuration when nothing is approved, and writes nothing', async () => {
    const env = await boot();
    const box = await preview(env);
    assert.equal(box.hidden, false);
    assert.equal(box.querySelector('.cp-decision').dataset.decision, 'incomplete_configuration');
    assert.match(box.textContent, /nothing is estimated/);
    assert.match(box.textContent, /Missing configuration/);
    assert.equal(sdStore._data.size, 0);
    assert.equal(idx._data.size, 0);
    assert.ok(env.calls.includes('preview_capacity'));
  });

  it('shows duration, buffers, interval, completion, conflicts and remaining capacity', async () => {
    await approveAll();
    await idx.setJSON(SlotIndex.slotIndexKey({ slotDate: DATE, slotTime: '10:00 AM', state: 'booked', expiresAtMs: 0, bookingId: 'CD1-EXIST' }), 1);
    await idx.setJSON(CE.recordKey(DATE, 'CD1-EXIST'), { bookingId: 'CD1-EXIST', startMinutes: 600, occupiedEndMinutes: 700, serviceMinutes: 70 });
    const env = await boot();
    const fits = await preview(env, { start: '8:00 AM' });
    assert.equal(fits.querySelector('.cp-decision').dataset.decision, 'fits');
    const text = fits.textContent;
    assert.match(text, /60 min/);
    assert.match(text, /prep\/cleanup 15 min · travel 15 min/);
    assert.match(text, /8:00 AM → 9:30 AM/);
    assert.match(text, /9:15 AM/);
    assert.match(text, /1 job\(s\) booked/);
    assert.match(text, /Already on this day/);
    assert.doesNotMatch(text, /CD1-EXIST/, 'booking ids are masked');
    assert.match(text, /mode off, enforcement off/);
    assert.match(text, /Requests in this window/);
    const conflict = await preview(env, { start: '10:00 AM' });
    assert.equal(conflict.querySelector('.cp-decision').dataset.decision, 'conflict');
    assert.match(conflict.textContent, /Conflicts/);
    const keysBefore = [...idx._data.keys()].sort();
    await preview(env, { start: '2:00 PM', vehicles: '3' });
    assert.deepEqual([...idx._data.keys()].sort(), keysBefore, 'previews never reserve');
    assert.deepEqual(env.uncaught, []);
  });

  it('shows a pending request as a request place, not as team time', async () => {
    await approveAll();
    await idx.setJSON(SlotIndex.slotIndexKey({ slotDate: DATE, slotTime: '8:00 AM', state: 'booked', expiresAtMs: 0, bookingId: 'CD1-PENDING' }), 1);
    CE.setCapacityBookingReaderOverride(async () => new Map([['CD1-PENDING', { id: 'CD1-PENDING', preferredDate: DATE, preferredTime: '8:00 AM', appointmentStatus: 'pending_review' }]]));
    const env = await boot();
    const box = await preview(env, { start: '8:00 AM' });
    assert.equal(box.querySelector('.cp-decision').dataset.decision, 'fits', 'the team is free');
    assert.equal(box.querySelector('[data-request]').dataset.request, 'request_limit_reached');
    assert.ok(box.textContent.includes('1 of 1 (current slot capacity)'));
    assert.match(box.textContent, /requested · request for 8:00 AM/);
  });
});
