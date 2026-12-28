'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { createCasMemoryStore } = require('./helpers/cas-memory-store');
const alert = require('../netlify/lib/ops-secondary-alert');

const ENV = Object.freeze({
  CD1_OPS_SECONDARY_ALERT_EMAIL: 'true',
  RESEND_API_KEY: 'test-resend-key',
  ADMIN_EMAIL: 'owner@example.test',
  RESEND_FROM: 'Ops <ops@example.test>',
});

function fakeFetch(status = 200) {
  const calls = [];
  const fn = async (url, init) => {
    calls.push({ url, body: JSON.parse(init.body) });
    if (status === 'throw') throw Error('network');
    return { ok: status >= 200 && status < 300, status };
  };
  fn.calls = calls;
  return fn;
}

function harness({ env = ENV, status = 200, productionAllowed = true, store } = {}) {
  let now = Date.parse('2026-12-28T18:00:00Z');
  const fetchImpl = fakeFetch(status);
  const s = store || createCasMemoryStore();
  const opts = () => ({ env, fetchImpl, store: s, productionAllowed, now: () => now });
  return {
    fetchImpl, store: s,
    advance(ms) { now += ms; },
    raise: () => alert.notifySecondaryAlert({ kind: 'booking_reconciliation_attention', attention: true, detail: 'd', meta: { conflict: 1 } }, opts()),
    healthy: () => alert.notifySecondaryAlert({ kind: 'booking_reconciliation_attention', attention: false }, opts()),
  };
}

test('gate off: no e-mail, no marker', async () => {
  const h = harness({ env: { ...ENV, CD1_OPS_SECONDARY_ALERT_EMAIL: '' } });
  assert.equal((await h.raise()).reason, 'off');
  assert.equal(h.fetchImpl.calls.length, 0);
  assert.equal(await h.store.get(alert.KEY_PREFIX + 'booking_reconciliation_attention'), null);
});

test('non-production runtime: no e-mail even with the flag on', async () => {
  const h = harness({ productionAllowed: false });
  assert.equal((await h.raise()).reason, 'off');
  assert.equal(h.fetchImpl.calls.length, 0);
});

test('flag check requires the production runtime by default', () => {
  assert.equal(alert.secondaryAlertEnabled({ CD1_OPS_SECONDARY_ALERT_EMAIL: 'true', NETLIFY: 'true', CONTEXT: 'deploy-preview' }), false);
  assert.equal(alert.secondaryAlertEnabled({ CD1_OPS_SECONDARY_ALERT_EMAIL: '1' }, { productionAllowed: true }), false);
});

test('first alert e-mails the owner only; repeats inside 6 h are throttled', async () => {
  const h = harness();
  assert.equal((await h.raise()).sent, true);
  assert.equal(h.fetchImpl.calls.length, 1);
  const { body } = h.fetchImpl.calls[0];
  assert.deepEqual(body.to, ['owner@example.test']);
  assert.match(body.subject, /booking_reconciliation_attention/);
  h.advance(15 * 60_000);
  assert.equal((await h.raise()).reason, 'throttled');
  h.advance(alert.THROTTLE_MS);
  assert.equal((await h.raise()).sent, true);
  assert.equal(h.fetchImpl.calls.length, 2);
});

test('one recovery e-mail on the first healthy run after an alert, none otherwise', async () => {
  const h = harness();
  assert.equal((await h.healthy()).reason, 'healthy');
  await h.raise();
  const rec = await h.healthy();
  assert.equal(rec.sent, true);
  assert.equal(rec.kind, 'booking_reconciliation_attention_recovered');
  assert.equal((await h.healthy()).reason, 'healthy');
  assert.equal(h.fetchImpl.calls.length, 2);
  // A new alert after recovery is not throttled by the old one.
  h.advance(60_000);
  assert.equal((await h.raise()).sent, true);
});

test('provider errors are reported, never thrown, and keep the throttle', async () => {
  for (const status of [500, 'throw']) {
    const h = harness({ status });
    const r = await h.raise();
    assert.equal(r.sent, false);
    assert.equal((await h.raise()).reason, 'throttled');
  }
});

test('a failed marker write suppresses the e-mail', async () => {
  const store = createCasMemoryStore();
  store.setJSON = async () => ({ modified: false });
  const h = harness({ store });
  assert.equal((await h.raise()).reason, 'marker_write_failed');
  assert.equal(h.fetchImpl.calls.length, 0);
});

test('a store outage never throws and sends nothing', async () => {
  const store = { getWithMetadata: async () => { throw Error('blobs down'); }, setJSON: async () => { throw Error('x'); } };
  const h = harness({ store });
  assert.equal((await h.raise()).reason, 'error');
  assert.equal(h.fetchImpl.calls.length, 0);
});

test('missing e-mail configuration is a skip, not an error', async () => {
  const h = harness({ env: { CD1_OPS_SECONDARY_ALERT_EMAIL: 'true' } });
  const r = await h.raise();
  assert.equal(r.sent, false);
  assert.equal(r.reason, 'email_not_configured');
});

test('the marker prefix is outside the event purge window prefix', () => {
  assert.equal(alert.STORE, 'cd1-ops-events');
  assert.ok(!alert.KEY_PREFIX.startsWith('v1/'));
});

test('the sweep reaches the secondary route and its status does not depend on it', () => {
  const src = require('node:fs').readFileSync(require.resolve('../netlify/functions/request-expiry-sweep.js'), 'utf8');
  assert.match(src, /notifySecondaryAlert\(/);
  assert.match(src, /if \(attention\) \{[\s\S]*?return false;/);
  assert.doesNotMatch(src, /notifySecondaryAlert[\s\S]{0,400}degraded/);
});

// ---- Controlled drill (operator record in the ops events store; no endpoint, no business data) ----

const T0 = Date.parse('2026-12-29T15:00:00Z');
const MIN = 60_000;

function drillHarness({ env = ENV, productionAllowed = true, record } = {}) {
  let now = T0;
  const fetchImpl = fakeFetch();
  const store = createCasMemoryStore();
  const opts = () => ({ env, fetchImpl, store, productionAllowed, now: () => now });
  const h = {
    fetchImpl, store,
    at(ms) { now = T0 + ms; },
    async setDrill(value) { await store.setJSON(alert.DRILL_KEY, value); },
    async clearDrill() { await store.delete(alert.DRILL_KEY); },
    run: () => alert.runSecondaryAlertDrill(opts()),
    realAlert: (attention) => alert.notifySecondaryAlert({ kind: 'booking_reconciliation_attention', attention, detail: 'real' }, opts()),
    subjects: () => fetchImpl.calls.map((c) => c.body.subject),
  };
  return h;
}

const drill = (startMin, endMin) => ({ drill: true, startedAt: new Date(T0 + startMin * MIN).toISOString(), expiresAt: new Date(T0 + endMin * MIN).toISOString() });

test('drill: one alert across several sweep runs, then one recovery, owner only', async () => {
  const h = drillHarness();
  await h.setDrill(drill(0, 60));
  for (const m of [0, 15, 30, 45]) { h.at(m * MIN); await h.run(); }
  assert.equal(h.fetchImpl.calls.length, 1, 'duplicate protection: one alert for 4 runs');
  h.at(60 * MIN); const rec = await h.run();
  assert.equal(rec.kind, 'ops_secondary_alert_drill_recovered');
  h.at(75 * MIN); await h.run();
  assert.equal(h.fetchImpl.calls.length, 2, 'exactly one alert and one recovery');
  for (const c of h.fetchImpl.calls) assert.deepEqual(c.body.to, ['owner@example.test']);
  assert.match(h.subjects()[0], /ops_secondary_alert_drill/);
  assert.match(h.fetchImpl.calls[0].body.text, /Synthetic drill/);
});

test('drill: deleting the record early ends it with one recovery e-mail', async () => {
  const h = drillHarness();
  await h.setDrill(drill(0, 90));
  await h.run();
  await h.clearDrill();
  h.at(15 * MIN);
  assert.equal((await h.run()).kind, 'ops_secondary_alert_drill_recovered');
  assert.equal(h.fetchImpl.calls.length, 2);
});

test('drill: flag off or non-production runtime sends nothing', async () => {
  for (const args of [{ env: { ...ENV, CD1_OPS_SECONDARY_ALERT_EMAIL: '' } }, { productionAllowed: false }]) {
    const h = drillHarness(args);
    await h.setDrill(drill(0, 60));
    assert.equal((await h.run()).reason, 'off');
    assert.equal(h.fetchImpl.calls.length, 0);
  }
});

test('drill: malformed, over-long or not-yet-started records are ignored', async () => {
  for (const value of [{ drill: 'yes', startedAt: drill(0, 60).startedAt, expiresAt: drill(0, 60).expiresAt }, drill(0, 180), drill(30, 20), drill(30, 60), 'not json']) {
    const h = drillHarness();
    await h.setDrill(value);
    await h.run();
    assert.equal(h.fetchImpl.calls.length, 0, JSON.stringify(value));
  }
});

test('drill: no interference with real alerts in either direction', async () => {
  const h = drillHarness();
  await h.realAlert(true); // a real alert is already open
  const realKey = alert.KEY_PREFIX + 'booking_reconciliation_attention';
  const before = await h.store.get(realKey, { type: 'json' });
  await h.setDrill(drill(0, 30));
  await h.run();
  h.at(30 * MIN); await h.run(); // drill recovery
  assert.deepEqual(await h.store.get(realKey, { type: 'json' }), before, 'drill never touches the real marker');
  assert.equal((await h.realAlert(false)).kind, 'booking_reconciliation_attention_recovered', 'the real recovery still fires');
  assert.equal(h.subjects().filter((s) => /ops_secondary_alert_drill/.test(s)).length, 2);
  assert.equal(h.subjects().filter((s) => /booking_reconciliation_attention/.test(s)).length, 2);
});

test('drill: a real alert raised during a drill is not throttled by it', async () => {
  const h = drillHarness();
  await h.setDrill(drill(0, 60));
  await h.run();
  h.at(5 * MIN);
  assert.equal((await h.realAlert(true)).sent, true);
});

test('the route and the drill are independent of Healthchecks and of the sweep status', () => {
  const fs = require('node:fs');
  const lib = fs.readFileSync(require.resolve('../netlify/lib/ops-secondary-alert.js'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
  assert.doesNotMatch(lib, /hc-ping|CD1_HC_PING_KEY|job-heartbeat/);
  const sweep = fs.readFileSync(require.resolve('../netlify/functions/request-expiry-sweep.js'), 'utf8');
  assert.match(sweep, /\r?\n {2}await require\('\.\.\/lib\/ops-secondary-alert'\)\.runSecondaryAlertDrill\(\);\r?\n/, 'result is discarded');
  assert.doesNotMatch(sweep, /degraded\.push\([^)]*drill/i);
});
