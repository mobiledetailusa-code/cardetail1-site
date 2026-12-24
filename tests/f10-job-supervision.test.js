'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const hb = require('../netlify/lib/job-heartbeat');
const log = require('../netlify/lib/ops-event-log');

const KEY = 'abcdefghij0123456789';
const env = { CD1_HC_PING_KEY: KEY };
const scheduled = { body: JSON.stringify({ next_run: '2026-12-16T10:00:00.000Z' }) };
const recorder = () => { const calls = []; const f = async (url) => { calls.push(url); return { ok: true }; }; f.calls = calls; return f; };
const kinds = (calls) => calls.map((u) => u.replace(/\?create=0$/, '').split(`${KEY}/cd1-job-x`)[1] || 'success');

test('scheduled success pings start then success only after verified completion', async () => {
  const fetchImpl = recorder(); const outcomes = [];
  const h = hb.superviseScheduledJob('x', async () => ({ statusCode: 200 }), { env, fetchImpl, onOutcome: (o) => outcomes.push(o) });
  await h(scheduled);
  assert.deepEqual(kinds(fetchImpl.calls), ['/start', 'success']);
  assert.equal(outcomes[0].outcome, 'success');
});

test('error status and exceptions ping fail (exception still propagates)', async () => {
  const f1 = recorder();
  await hb.superviseScheduledJob('x', async () => ({ statusCode: 503 }), { env, fetchImpl: f1 })(scheduled);
  assert.deepEqual(kinds(f1.calls), ['/start', '/fail']);
  const f2 = recorder();
  await assert.rejects(hb.superviseScheduledJob('x', async () => { throw new Error('boom'); }, { env, fetchImpl: f2 })(scheduled), /boom/);
  assert.deepEqual(kinds(f2.calls), ['/start', '/fail']);
});

test('partial failures (ok:false or degraded) never produce a success ping', async () => {
  for (const body of [{ ok: false }, { ok: true, degraded: ['occupancy'] }]) {
    const f = recorder(); const outcomes = [];
    await hb.superviseScheduledJob('x', async () => ({ statusCode: 200, body: JSON.stringify(body) }), { env, fetchImpl: f, onOutcome: (o) => outcomes.push(o) })(scheduled);
    assert.deepEqual(kinds(f.calls), ['/start', '/fail']);
    assert.equal(outcomes[0].outcome, 'degraded');
  }
  const ok = recorder();
  await hb.superviseScheduledJob('x', async () => ({ statusCode: 200, body: JSON.stringify({ ok: true, degraded: [] }) }), { env, fetchImpl: ok })(scheduled);
  assert.deepEqual(kinds(ok.calls), ['/start', 'success']);
});

test('slow or hanging ping endpoint is bounded and never blocks the job result', async () => {
  const hang = (url, o) => new Promise((_, rej) => o.signal.addEventListener('abort', () => rej(new Error('aborted'))));
  const t0 = Date.now();
  const r = await hb.superviseScheduledJob('x', async () => ({ statusCode: 200 }), { env, fetchImpl: hang })(scheduled);
  assert.equal(r.statusCode, 200);
  assert.ok(Date.now() - t0 < 6000);
});

test('failure reasons are short tokens, never payload text', () => {
  assert.equal(hb.failureReason({ statusCode: 200, body: JSON.stringify({ ok: true, degraded: ['occupancy', 'reconciliation'] }) }), 'occupancy+reconciliation');
  assert.equal(hb.failureReason({ statusCode: 503, body: JSON.stringify({ ok: false, reason: 'sweep_failed' }) }), 'sweep_failed');
  assert.equal(hb.failureReason({ statusCode: 503, body: JSON.stringify({ ok: false, reason: 'call +1 555 123 4567' }) }), 'ok_false');
  assert.equal(hb.failureReason(null, Object.assign(new Error('secret text'), { code: 'P2028' })), 'p2028'); // lower-case: the event log accepts only lower-case tokens
});

test('manual invocations and missing key never ping; ping failures never break the job', async () => {
  const f = recorder();
  await hb.superviseScheduledJob('x', async () => ({ statusCode: 200 }), { env, fetchImpl: f })({});
  await hb.superviseScheduledJob('x', async () => ({ statusCode: 200 }), { env: {}, fetchImpl: f })(scheduled);
  assert.equal(f.calls.length, 0);
  const r = await hb.superviseScheduledJob('x', async () => ({ statusCode: 200 }), { env, fetchImpl: async () => { throw new Error('net'); }, onOutcome: () => { throw new Error('log'); } })(scheduled);
  assert.equal(r.statusCode, 200);
  assert.equal(hb.pingUrl('x', 'start', { CD1_HC_PING_KEY: 'bad key!' }), '');
});

test('event sanitizer keeps only allowlisted tokens and numbers', () => {
  const e = log.sanitize('job.run', { job: 'twilio-outbox-worker', outcome: 'failed', statusCode: 503, durationMs: 12.6, phone: '+15551234567', reason: 'has spaces', email: 'a@b.c' }, new Date('2026-12-16T00:00:00Z'));
  assert.deepEqual(e, { v: 1, type: 'job.run', at: '2026-12-16T00:00:00.000Z', job: 'twilio-outbox-worker', outcome: 'failed', statusCode: 503, durationMs: 13 });
  assert.equal(log.sanitize('customer.message', { job: 'x' }), null);
});

function memStore() {
  const m = new Map();
  return { m, setJSON: async (k, v) => m.set(k, v), list: async ({ prefix }) => ({ blobs: [...m.keys()].filter((k) => k.startsWith(prefix)).map((key) => ({ key })) }), delete: async (k) => m.delete(k) };
}

test('recordEvent is off by default and writes day-partitioned keys when enabled', async () => {
  const s = memStore(); const now = new Date('2026-12-16T10:00:00Z');
  assert.equal(await log.recordEvent('job.run', { job: 'x' }, { env: {}, store: s, now }), false);
  assert.equal(await log.recordEvent('job.run', { job: 'x' }, { env: { CD1_OPS_EVENT_LOG: '1' }, store: s, now }), true);
  assert.match([...s.m.keys()][0], /^v1\/2026-12-16\/100000000-[0-9a-f]{8}\.json$/);
  const broken = { setJSON: async () => { throw new Error('down'); } };
  assert.equal(await log.recordEvent('job.run', {}, { env: { CD1_OPS_EVENT_LOG: '1' }, store: broken, now }), false);
});

test('purge deletes only events older than 90 days (on and expire modes); inert when off', async () => {
  const s = memStore(); const now = new Date('2026-12-16T12:00:00Z');
  const at = (days) => new Date(now.getTime() - days * 86400000);
  for (const d of [0, 89, 90, 91, 119]) await s.setJSON(log.eventKey(at(d)), {});
  assert.equal((await log.purgeExpired({ env: {}, store: s, now })).skipped, true);
  assert.equal(s.m.size, 5);
  const r = await log.purgeExpired({ env: { CD1_OPS_EVENT_LOG: 'expire' }, store: s, now });
  assert.equal(r.deleted, 2);
  assert.equal(s.m.size, 3);
});

test('all four production scheduled functions are supervised', () => {
  const fs = require('fs');
  for (const f of ['twilio-outbox-worker', 'request-expiry-sweep', 'confirm-analytics-recovery', 'attribution-retention-purge']) {
    const src = fs.readFileSync(`netlify/functions/${f}.js`, 'utf8');
    assert.match(src, new RegExp(`superviseScheduledJob\\('${f}'`), f);
  }
  const toml = fs.readFileSync('netlify.toml', 'utf8');
  const scheduledInToml = [...toml.matchAll(/\[functions\."([^"]+)"\]\s*\n\s*schedule/g)].map((m) => m[1]).sort();
  assert.deepEqual(scheduledInToml, ['attribution-retention-purge', 'confirm-analytics-recovery', 'request-expiry-sweep', 'twilio-outbox-worker']);
});
