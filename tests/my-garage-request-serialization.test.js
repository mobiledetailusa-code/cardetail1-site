'use strict';

/**
 * My Garage sends one account request at a time.
 *
 * An aborted fetch keeps running on the server, so aborting a running portal
 * read to start another put two requests in flight and forced a cold function
 * instance. The refresh controller (opt-in, My Garage only) now queues the ask
 * instead, and loadAccount shares or waits for a running request. Freshness,
 * session changes and error recovery must behave as before.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { JSDOM } = (() => {
  try { return { JSDOM: require('jsdom').JSDOM }; }
  catch { return { JSDOM: null }; }
})();

const ROOT = path.resolve(__dirname, '..');
const Refresh = require('../assets/operational-refresh');

function fakeTarget(initial) {
  const listeners = new Map();
  return Object.assign({
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      if (listeners.has(type)) listeners.get(type).delete(fn);
    },
    emit(type) {
      for (const fn of listeners.get(type) || []) fn({ type });
    },
    listenerCount(type) {
      return (listeners.get(type) || new Set()).size;
    },
  }, initial || {});
}
function fakeClock() {
  let time = 100000;
  let id = 0;
  const timers = new Map();
  return {
    now: () => time,
    setTimeout(fn, delay) {
      id += 1;
      timers.set(id, { fn, due: time + Number(delay) });
      return id;
    },
    clearTimeout(timerId) { timers.delete(timerId); },
    advance(ms) { time += ms; },
    nextDelay() {
      if (!timers.size) return null;
      return Math.min(...[...timers.values()].map((timer) => timer.due - time));
    },
    timerCount: () => timers.size,
  };
}
function controllerHarness(key, onRefresh, extra = {}) {
  const clock = fakeClock();
  const nav = { onLine: true };
  const doc = fakeTarget({ hidden: false, visibilityState: 'visible' });
  const win = fakeTarget({
    navigator: nav,
    document: doc,
    AbortController,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
  });
  const states = [];
  const controller = Refresh.createRefreshController({
    controllerKey: key,
    window: win,
    document: doc,
    navigator: nav,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    now: clock.now,
    random: () => 0.5,
    activePollMs: 2500,
    stablePollMs: 4000,
    requestTimeoutMs: 25000,
    onRefresh,
    onStateChange: (value) => states.push(value),
    ...extra,
  });
  return { controller, clock, nav, doc, win, states };
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}
const settle = () => new Promise((r) => setTimeout(r, 0));

function trackedRefresh() {
  const calls = [];
  let running = 0;
  let maxRunning = 0;
  const onRefresh = (context) => {
    running += 1;
    maxRunning = Math.max(maxRunning, running);
    const d = deferred();
    calls.push({ context, d });
    return d.promise.finally(() => { running -= 1; });
  };
  return { calls, onRefresh, max: () => maxRunning };
}

test('serialized controller: focus/visibility/online during a refresh queue one follow-up, never a second request', async () => {
  const t = trackedRefresh();
  const { controller, win, doc } = controllerHarness('ser-queue', t.onRefresh, { serializeRequests: true });
  controller.bindLifecycle();
  const first = controller.refresh('poll');
  win.emit('focus');
  doc.emit('visibilitychange');
  win.emit('online');
  await settle();
  assert.equal(t.calls.length, 1, 'no second request while one runs');
  assert.equal(t.calls[0].context.signal.aborted, false, 'the running request is not aborted');
  t.calls[0].d.resolve({ ok: true });
  await first;
  await settle();
  assert.equal(t.calls.length, 2, 'one follow-up keeps the data fresh');
  t.calls[1].d.resolve({ ok: true });
  await settle();
  assert.equal(t.calls.length, 2);
  assert.equal(t.max(), 1);
  controller.destroy();
});

test('serialized controller: a supersede ask (payment settlement) also waits, then runs', async () => {
  const t = trackedRefresh();
  const { controller } = controllerHarness('ser-supersede', t.onRefresh, { serializeRequests: true });
  const first = controller.refresh('poll');
  controller.refresh('payment_settlement', { supersede: true });
  await settle();
  assert.equal(t.calls.length, 1);
  t.calls[0].d.resolve({ ok: true });
  await first;
  await settle();
  assert.equal(t.calls.length, 2);
  assert.equal(t.calls[1].context.reason, 'payment_settlement', 'the queued ask keeps its reason');
  t.calls[1].d.resolve({ ok: true });
  controller.destroy();
});

test('serialized controller: backgrounding does not abort; the return to the tab asks again', async () => {
  const t = trackedRefresh();
  const { controller, doc } = controllerHarness('ser-hidden', t.onRefresh, { serializeRequests: true });
  controller.bindLifecycle();
  const first = controller.refresh('poll');
  doc.hidden = true; doc.visibilityState = 'hidden';
  doc.emit('visibilitychange');
  assert.equal(t.calls[0].context.signal.aborted, false);
  t.calls[0].d.resolve({ ok: true });
  await first;
  doc.hidden = false; doc.visibilityState = 'visible';
  doc.emit('visibilitychange');
  await settle();
  assert.equal(t.calls.length, 2);
  t.calls[1].d.resolve({ ok: true });
  controller.destroy();
});

test('serialized controller: a failed request still recovers through the queued follow-up', async () => {
  const t = trackedRefresh();
  const { controller, win } = controllerHarness('ser-error', t.onRefresh, { serializeRequests: true });
  controller.bindLifecycle();
  const first = controller.refresh('poll');
  win.emit('focus');
  t.calls[0].d.reject(Object.assign(new Error('refresh_failed'), { status: 503 }));
  const result = await first;
  assert.equal(result.ok, false);
  await settle();
  assert.equal(t.calls.length, 2, 'the follow-up runs after a failure too');
  t.calls[1].d.resolve({ ok: true });
  controller.destroy();
});

test('default controller (admin, technician) keeps aborting on supersede', async () => {
  const t = trackedRefresh();
  const { controller } = controllerHarness('default-abort', t.onRefresh);
  controller.refresh('poll');
  controller.refresh('focus', { supersede: true });
  await settle();
  assert.equal(t.calls.length, 2);
  assert.equal(t.calls[0].context.signal.aborted, true);
  t.calls[1].d.resolve({ ok: true });
  controller.destroy();
});

test('only My Garage opts in', () => {
  const garage = fs.readFileSync(path.join(ROOT, 'assets/my-garage.js'), 'utf8');
  assert.match(garage, /controllerKey: 'my-garage',\s*serializeRequests: true,/);
  for (const page of ['admin-ops.html', 'technician.html']) {
    assert.doesNotMatch(fs.readFileSync(path.join(ROOT, page), 'utf8'), /serializeRequests/);
  }
});

function bootGarage() {
  const html = fs.readFileSync(path.join(ROOT, 'my-garage.html'), 'utf8');
  const js = fs.readFileSync(path.join(ROOT, 'assets/my-garage.js'), 'utf8');
  const dom = new JSDOM(html, { url: 'https://example.test/my-garage.html', runScripts: 'outside-only', pretendToBeVisual: true });
  const { window } = dom;
  const portalCalls = [];
  let running = 0;
  let maxRunning = 0;
  window.fetch = (url, init = {}) => {
    if (!String(url).includes('customer-portal-data')) return new Promise(() => {});
    running += 1;
    maxRunning = Math.max(maxRunning, running);
    const d = deferred();
    portalCalls.push({ body: JSON.parse(init.body || '{}'), signal: init.signal, d });
    return d.promise.finally(() => { running -= 1; });
  };
  window.scrollTo = () => {};
  window.alert = () => {};
  if (!window.Element.prototype.scrollIntoView) window.Element.prototype.scrollIntoView = () => {};
  vm.runInContext(js, dom.getInternalVMContext());
  const ok = (extra = {}) => ({
    ok: true, status: 200, headers: { get: () => null },
    json: async () => ({ ok: true, scope: 'account', customerAccountId: 'acct_synthetic', bookings: [], bookingsComplete: true, ...extra }),
  });
  return { window, api: window.cd1MyGarage, portalCalls, ok, max: () => maxRunning };
}

test('loadAccount: a mutation follow-up waits for the running read and then sends its own', { skip: !JSDOM && 'jsdom missing' }, async () => {
  const g = bootGarage();
  await settle();
  g.api.state.scope = 'account';
  const poll = g.api.reload({ reason: 'poll' });
  await settle();
  const afterMutation = g.api.loadAccount();
  await settle();
  assert.equal(g.portalCalls.length, 1, 'the follow-up does not overlap the running read');
  g.portalCalls[0].d.resolve(g.ok());
  await poll;
  await settle();
  assert.equal(g.portalCalls.length, 2, 'then it reads state written after it was asked');
  g.portalCalls[1].d.resolve(g.ok());
  assert.equal(await afterMutation, true);
  assert.equal(g.max(), 1);
});

test('loadAccount: lifecycle refreshes share the running read', { skip: !JSDOM && 'jsdom missing' }, async () => {
  const g = bootGarage();
  await settle();
  g.api.state.scope = 'account';
  const first = g.api.loadAccount();
  await settle();
  const shared = [g.api.reload({ reason: 'focus' }), g.api.reload({ reason: 'visibility' }), g.api.reload({ reason: 'poll' })];
  await settle();
  assert.equal(g.portalCalls.length, 1);
  g.portalCalls[0].d.resolve(g.ok());
  assert.deepEqual(await Promise.all([first, ...shared]), [true, true, true, true]);
  assert.equal(g.portalCalls.length, 1);
});

test('loadAccount: a waiting refresh whose controller gave up does not send', { skip: !JSDOM && 'jsdom missing' }, async () => {
  const g = bootGarage();
  await settle();
  g.api.state.scope = 'account';
  const first = g.api.loadAccount({ historyCursor: 'c1' });
  await settle();
  const ac = new g.window.AbortController();
  const waiting = g.api.reload({ reason: 'manual', signal: ac.signal });
  ac.abort();
  g.portalCalls[0].d.resolve(g.ok());
  await first;
  assert.equal(await waiting, false);
  await settle();
  assert.equal(g.portalCalls.length, 1);
});

test('loadAccount: a failed read lets the next one through', { skip: !JSDOM && 'jsdom missing' }, async () => {
  const g = bootGarage();
  await settle();
  g.api.state.scope = 'account';
  const first = g.api.loadAccount();
  await settle();
  const next = g.api.loadAccount();
  g.portalCalls[0].d.reject(new Error('network'));
  await assert.rejects(first);
  await settle();
  assert.equal(g.portalCalls.length, 2);
  g.portalCalls[1].d.resolve(g.ok());
  assert.equal(await next, true);
});

test('loadAccount: a new session never waits on or reuses the previous session\'s read', { skip: !JSDOM && 'jsdom missing' }, async () => {
  const g = bootGarage();
  const portalFetch = g.window.fetch;
  g.window.fetch = (url, init) => {
    if (String(url).includes('customer-portal-auth')) {
      return Promise.resolve({ ok: true, status: 200, headers: { get: () => null }, json: async () => ({ ok: true, authenticated: true }) });
    }
    return portalFetch(url, init);
  };
  await settle();
  g.api.state.scope = 'account';
  const old = g.api.loadAccount();
  await settle();
  assert.equal(g.portalCalls.length, 1);
  const switched = g.api.hydrateAuthenticatedPortal({ force: true });
  await settle(); await settle();
  assert.equal(g.portalCalls.length, 2, 'the new session reads at once');
  g.portalCalls[1].d.resolve(g.ok({ customerAccountId: 'acct_new' }));
  assert.equal(await switched, true);
  g.portalCalls[0].d.resolve(g.ok({ customerAccountId: 'acct_old' }));
  assert.equal(await old, false, 'the old session\'s answer is discarded');
  assert.equal(g.api.state.customerAccountId, 'acct_new');
});
