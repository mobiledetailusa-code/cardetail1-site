'use strict';
// MRI Phase 2: daily aggregates must give exactly the raw-path answer, faster.

const test = require('node:test');
const assert = require('node:assert/strict');
const revenueStore = require('../netlify/lib/revenue-store');
const dash = require('../netlify/lib/revops-dashboard');
const agg = require('../netlify/lib/revops-daily-aggregates');

const DAY_MS = 86400000;
const dayOf = (back) => new Date(Date.now() - back * DAY_MS).toISOString().slice(0, 10);

/** In-memory double for both stores. Counts calls and in-flight reads. */
function installStore({ events = {}, aggregates = {}, latencyMs = 0, failKeys = new Set() } = {}) {
  const original = { ...revenueStore };
  const stats = { gets: 0, lists: 0, eventSets: 0, aggSets: 0, aggGets: 0, aggDeletes: 0, eventDeletes: 0, inFlight: 0, maxInFlight: 0 };
  const sleep = () => (latencyMs ? new Promise((r) => setTimeout(r, latencyMs)) : Promise.resolve());
  const src = (store) => (store.name === 'aggregates' ? aggregates : events);
  revenueStore.getRevenueStore = async (name) => ({ name });
  revenueStore.blobListKeys = async (store, opts = {}) => {
    stats.lists++;
    await sleep();
    const prefix = opts.prefix || '';
    return Object.keys(src(store)).filter((k) => k.startsWith(prefix)).slice(0, opts.limit || 500);
  };
  revenueStore.blobGetJson = async (store, key, opts = {}) => {
    stats.gets++;
    if (store.name === 'aggregates') stats.aggGets++;
    stats.inFlight++;
    stats.maxInFlight = Math.max(stats.maxInFlight, stats.inFlight);
    try {
      await sleep();
      if (failKeys.has(key)) {
        if (opts.throwOnError) throw new Error('blob read failed');
        return null;
      }
      const v = src(store)[key];
      return v === undefined ? null : JSON.parse(JSON.stringify(v));
    } finally {
      stats.inFlight--;
    }
  };
  revenueStore.blobSetJson = async (store, key, value) => {
    await sleep();
    if (store.name === 'aggregates') { stats.aggSets++; aggregates[key] = JSON.parse(JSON.stringify(value)); return; }
    stats.eventSets++;
    events[key] = value;
  };
  revenueStore.blobDeleteKey = async (store, key) => {
    await sleep();
    if (store.name === 'aggregates') { stats.aggDeletes++; delete aggregates[key]; return; }
    stats.eventDeletes++;
  };
  return { stats, events, aggregates, restore: () => Object.assign(revenueStore, original) };
}

const V2 = 'booking-funnel-v2-2026-12-13';
let seq = 0;
function put(events, day, event, props = {}) {
  const id = `evt-${String(++seq).padStart(7, '0')}`;
  events[`${day}/${id}`] = { event, properties: { event_id: id, ...props }, receivedAt: `${day}T12:00:00.000Z` };
  return `${day}/${id}`;
}

/** A realistic mix over `days` closed days plus today. */
function mixedEvents(days = 10) {
  const events = {};
  for (let b = 0; b <= days; b++) {
    const day = dayOf(b);
    for (let s = 0; s < 5; s++) {
      const anon = `sess_${b}_${s}`;
      const bks = `bks_${b}_${s}`;
      const medium = s % 3 === 0 ? 'cpc' : (s % 3 === 1 ? 'organic' : '');
      const base = { anonymous_session_id: anon, utm_medium: medium, utm_source: medium ? 'google' : '', page_type: s % 2 ? 'home' : 'hub' };
      put(events, day, 'page_view', base);
      put(events, day, 'booking_started', { ...base, booking_session_id: bks, event_definition_version: V2, category: 'cars' });
      for (const stage of ['category', 'vehicle', 'package'].slice(0, 1 + (s % 3))) {
        put(events, day, 'booking_stage_viewed', { ...base, booking_session_id: bks, event_definition_version: V2, booking_stage: stage });
      }
      if (s % 2) put(events, day, 'booking_vehicle_selected', { ...base, booking_session_id: bks, event_definition_version: V2 });
    }
    // Server confirmation with and without an amount; one unverified client claim.
    put(events, day, 'booking_confirmed', { event_origin: 'server_confirm', estimated_value: 250 + b, anonymous_session_id: `sess_${b}_0` });
    put(events, day, 'booking_confirmed', { event_origin: 'server_confirm' });
    put(events, day, 'booking_confirmed', { anonymous_session_id: `sess_${b}_1` });
    // QA traffic and a QA fixture: never counted.
    put(events, day, 'page_view', { anonymous_session_id: `qa_${b}`, utm_source: 'cd1_qa_audit', utm_medium: 'qa_internal' });
    put(events, day, 'booking_stage_viewed', { booking_session_id: `qa_bks_${b}`, event_definition_version: V2, booking_stage: 'review', first_utm_medium: 'qa_internal' });
    events[`${day}/fixture-${b}`] = { event: 'page_view', qaFixture: true, properties: {} };
    // Malformed (no event name).
    events[`${day}/bad-${b}`] = { properties: {} };
  }
  // One session spanning three days, and one booking session spanning two.
  for (const b of [1, 2, 3]) {
    put(events, dayOf(b), 'page_view', { anonymous_session_id: 'sess_span' });
  }
  for (const b of [2, 3]) {
    put(events, dayOf(b), 'booking_stage_viewed', { booking_session_id: 'bks_span', event_definition_version: V2, booking_stage: 'info', anonymous_session_id: 'sess_span' });
  }
  return events;
}

function comparable(payload) {
  const { generatedAt, coverage, timings, warnings, range, ...rest } = payload;
  // Equal-count breakdown rows: raw keeps first-seen order, aggregates order by name.
  for (const k of ['sources', 'channels', 'categories', 'pages']) {
    rest[k] = [...rest[k]].sort((x, y) => y.count - x.count || (x.name < y.name ? -1 : 1));
  }
  return rest;
}

const funnel = (mode) => dash.buildRevopsFunnel({}, { env: { REVOPS_DAILY_AGGREGATES: mode } });

test('aggregate path returns exactly the raw-path funnel (off vs write vs read)', async () => {
  const s = installStore({ events: mixedEvents(10) });
  try {
    const off = await funnel('off');
    assert.equal(s.stats.aggGets + s.stats.aggSets, 0, 'mode off never touches the aggregates store');
    const first = await funnel('write');
    assert.equal(first.coverage.events.aggregates.written, 11, 'ten closed days and today written');
    const eventGets = () => s.stats.gets - s.stats.aggGets;
    const g0 = eventGets();
    const second = await funnel('read');
    assert.equal(eventGets(), g0, 'warm read: no event reads at all');
    assert.equal(second.coverage.events.aggregates.daysFromAggregate, 11);
    assert.equal(second.coverage.events.aggregates.daysFromRaw, 0);
    assert.deepEqual(comparable(first), comparable(off));
    assert.deepEqual(comparable(second), comparable(off));
    assert.equal(second.coverage.events.status, 'complete');
    assert.equal(second.reliability.complete, true);
    for (const k of ['eventsCounted', 'qaExcluded', 'malformed']) {
      assert.equal(second.coverage.events[k], off.coverage.events[k], `${k} reconciles with raw`);
    }
    assert.equal(s.stats.eventSets, 0, 'raw events are never written');
  } finally { s.restore(); }
});

test('unique sessions are counted once across days', async () => {
  const s = installStore({ events: mixedEvents(5) });
  try {
    await funnel('write');
    const f = await funnel('read');
    // 6 days × 5 sessions + sess_span (seen on three days) = 31.
    assert.equal(f.summary.uniqueSessions, 31);
    // bks_span reached "info" on two days: one session.
    assert.equal(f.summary.stageReaches.info, 1);
    const off = await funnel('off');
    assert.equal(off.summary.uniqueSessions, 31);
  } finally { s.restore(); }
});

test('QA traffic and fixtures are excluded from aggregates and from session sets', async () => {
  const s = installStore({ events: mixedEvents(3) });
  try {
    await funnel('write');
    const f = await funnel('read');
    assert.equal(f.summary.stageReaches.review, 0, 'QA review stage never counted');
    assert.equal(f.coverage.events.qaExcluded, 4 * 3);
    const record = s.aggregates[agg.aggKey(dayOf(1))];
    assert.ok(!JSON.stringify(record).includes('qa_'), 'no QA session key leaks into the aggregate');
  } finally { s.restore(); }
});

test('aggregates store only pseudonymous session keys, never raw ids', async () => {
  const s = installStore({ events: mixedEvents(2) });
  try {
    await funnel('write');
    const text = JSON.stringify(s.aggregates);
    assert.ok(!/sess_|bks_/.test(text), 'raw session ids absent');
    const rec = s.aggregates[agg.aggKey(dayOf(1))];
    assert.ok(rec.reduced.sessions.every((k) => /^[0-9a-f]{16}$/.test(k)));
  } finally { s.restore(); }
});

test('late event on a closed day: only the new id is read, rewritten only in write mode', async () => {
  const s = installStore({ events: mixedEvents(4) });
  try {
    await funnel('write');
    const before = await funnel('read');
    put(s.events, dayOf(2), 'booking_started', { anonymous_session_id: 'late_session' });
    const writesBefore = s.stats.aggSets;
    const getsBefore = s.stats.gets - s.stats.aggGets;
    const readOnly = await funnel('read');
    assert.equal(readOnly.coverage.events.aggregates.daysDelta, 1);
    assert.deepEqual(readOnly.coverage.events.aggregates.staleDays, []);
    assert.equal(s.stats.gets - s.stats.aggGets - getsBefore, 1, 'exactly one event read for the late event');
    assert.equal(readOnly.summary.bookingStarts, before.summary.bookingStarts + 1, 'late event counted');
    assert.equal(readOnly.summary.uniqueSessions, before.summary.uniqueSessions + 1);
    assert.equal(s.stats.aggSets, writesBefore, 'read mode never writes');
    const healed = await funnel('write');
    assert.equal(healed.coverage.events.aggregates.written, 1, 'only the stale day is rebuilt');
    const after = await funnel('read');
    assert.equal(after.coverage.events.aggregates.daysDelta, 0);
    assert.equal(after.coverage.events.aggregates.daysFromAggregate, 5);
    assert.deepEqual(comparable(after), comparable(await funnel('off')));
  } finally { s.restore(); }
});

test('rebuild is idempotent: repeating it produces byte-identical aggregates', async () => {
  const s = installStore({ events: mixedEvents(3) });
  const range = dash.parseDateRange({});
  try {
    const r1 = await agg.rebuildDays(range, { mode: 'write' });
    assert.equal(r1.rebuilt.length, 4);
    const snap = JSON.stringify(Object.values(s.aggregates).map(({ builtAt, ...x }) => x));
    const r2 = await agg.rebuildDays(range, { mode: 'write' });
    assert.equal(r2.rebuilt.length, 0, 'second run finds every day fresh');
    const r3 = await agg.rebuildDays(range, { mode: 'write', full: true });
    assert.equal(r3.rebuilt.length, 4);
    assert.equal(JSON.stringify(Object.values(s.aggregates).map(({ builtAt, ...x }) => x)), snap);
    const refused = await agg.rebuildDays(range, { mode: 'read' });
    assert.deepEqual(refused, { ok: false, error: 'aggregates_write_disabled' });
  } finally { s.restore(); }
});

test('wrong schema or tampered aggregate is ignored, never trusted', async () => {
  const s = installStore({ events: mixedEvents(3) });
  try {
    await funnel('write');
    const k = agg.aggKey(dayOf(1));
    s.aggregates[k] = { ...s.aggregates[k], schema: 'revops-daily-v0' };
    const f = await funnel('read');
    assert.deepEqual(f.coverage.events.aggregates.staleDays, [dayOf(1)]);
    assert.deepEqual(comparable(f), comparable(await funnel('off')));
  } finally { s.restore(); }
});

test('a raw read failure is never persisted and the result is a declared lower bound', async () => {
  const events = mixedEvents(3);
  const failing = Object.keys(events).find((k) => k.startsWith(`${dayOf(2)}/evt-`));
  const s = installStore({ events, failKeys: new Set([failing]) });
  try {
    const f = await funnel('write');
    assert.equal(f.coverage.events.status, 'partial');
    assert.equal(f.reliability.lowerBound, true);
    assert.ok(f.bookingFunnelV2.every((r) => r.lowerBound === true));
    assert.equal(s.aggregates[agg.aggKey(dayOf(2))], undefined, 'incomplete day not written');
    assert.ok(s.aggregates[agg.aggKey(dayOf(1))], 'complete days still written');
    assert.ok(f.coverage.events.daysNotRead.includes(dayOf(2)));
  } finally { s.restore(); }
});

test('reconciliation reports match, then the differing fields after tampering', async () => {
  const s = installStore({ events: mixedEvents(3) });
  const range = dash.parseDateRange({});
  try {
    await funnel('write');
    const ok = await agg.aggregateStatus(range, { reconcileDay: dayOf(1) });
    assert.equal(ok.reconcile.match, true);
    assert.equal(ok.days.find((d) => d.day === dayOf(0)).state, 'fresh');
    assert.equal(ok.days.find((d) => d.day === dayOf(20)).state, 'empty');
    assert.equal(ok.days.find((d) => d.day === dayOf(1)).state, 'fresh');
    const k = agg.aggKey(dayOf(1));
    s.aggregates[k].reduced.eventCounts.page_view += 1;
    const bad = await agg.aggregateStatus(range, { reconcileDay: dayOf(1) });
    assert.equal(bad.reconcile.match, false);
    assert.deepEqual(bad.reconcile.differingFields, ['eventCounts']);
  } finally { s.restore(); }
});

test('flag parsing: anything but read/write is off', () => {
  assert.equal(agg.aggregateMode({}), 'off');
  assert.equal(agg.aggregateMode({ REVOPS_DAILY_AGGREGATES: 'true' }), 'off');
  assert.equal(agg.aggregateMode({ REVOPS_DAILY_AGGREGATES: ' READ ' }), 'read');
  assert.equal(agg.aggregateMode({ REVOPS_DAILY_AGGREGATES: 'write' }), 'write');
});

test('simulated Blob latency: 50,000 events over 31 days answer under 2 s from aggregates, complete', async () => {
  const events = {};
  for (let b = 0; b < 31; b++) {
    const day = dayOf(b);
    const n = b === 0 ? 300 : 1600;
    for (let i = 0; i < n; i++) {
      events[`${day}/e${String(i).padStart(5, '0')}`] = {
        event: i % 3 ? 'page_view' : 'booking_started',
        properties: { anonymous_session_id: `s_${b}_${i % 400}` },
      };
    }
  }
  assert.ok(Object.keys(events).length >= 48000);
  const s = installStore({ events });
  try {
    await agg.rebuildDays(dash.parseDateRange({}), { mode: 'write', budgetMs: 600000 });
  } finally { s.restore(); }
  const s2 = installStore({ events, aggregates: s.aggregates, latencyMs: 40 });
  try {
    const t = Date.now();
    const f = await funnel('read');
    const ms = Date.now() - t;
    assert.equal(f.coverage.events.status, 'complete', JSON.stringify(f.coverage.events.aggregates));
    assert.equal(f.coverage.events.eventsCounted, Object.keys(events).length);
    assert.ok(ms < 2000, `took ${ms} ms`);
    assert.ok(s2.stats.maxInFlight <= 16, `peak reads ${s2.stats.maxInFlight}`);
  } finally { s2.restore(); }
});

test('an id that vanished from the raw day makes the aggregate stale and forces a full raw read', async () => {
  const s = installStore({ events: mixedEvents(3) });
  try {
    await funnel('write');
    const gone = Object.keys(s.events).find((k) => k.startsWith(`${dayOf(1)}/evt-`));
    delete s.events[gone];
    const f = await funnel('read');
    assert.deepEqual(f.coverage.events.aggregates.staleDays, [dayOf(1)]);
    assert.deepEqual(comparable(f), comparable(await funnel('off')));
  } finally { s.restore(); }
});

test('sessions are deduplicated across days by session id, independent of event ids', async () => {
  const events = {};
  // Same anonymous and booking session on three days, every event with its own id.
  for (const b of [1, 2, 3]) {
    put(events, dayOf(b), 'page_view', { anonymous_session_id: 'sess_x' });
    put(events, dayOf(b), 'booking_stage_viewed', { anonymous_session_id: 'sess_x', booking_session_id: 'bks_x', event_definition_version: V2, booking_stage: 'category' });
  }
  // A legacy duplicate: the same event id stored under two different days.
  const dup = { event: 'booking_stage_viewed', properties: { event_id: 'legacy-1', anonymous_session_id: 'sess_x', booking_session_id: 'bks_x', event_definition_version: V2, booking_stage: 'package' } };
  events[`${dayOf(4)}/legacy-1`] = dup;
  events[`${dayOf(5)}/legacy-1`] = dup;
  const s = installStore({ events });
  try {
    await funnel('write');
    for (const f of [await funnel('read'), await funnel('off')]) {
      assert.equal(f.summary.uniqueSessions, 1);
      assert.equal(f.summary.stageReaches.category, 1);
      assert.equal(f.summary.stageReaches.package, 1, 'duplicate across days still one session');
      // Event totals follow the stored rows on both paths (raw parity).
      assert.equal(f.summary.eventCounts.booking_stage_viewed, 5);
    }
  } finally { s.restore(); }
});

test('concurrent write-mode requests converge, and an older record written last only causes a delta', async () => {
  const s = installStore({ events: mixedEvents(4), latencyMs: 2 });
  try {
    const [a, b] = await Promise.all([funnel('write'), funnel('write')]);
    assert.deepEqual(comparable(a), comparable(b));
    const k = agg.aggKey(dayOf(2));
    const older = JSON.parse(JSON.stringify(s.aggregates[k]));
    put(s.events, dayOf(2), 'booking_started', { anonymous_session_id: 'late_c' });
    await funnel('write');
    // A slower request that started before the late event writes last.
    s.aggregates[k] = older;
    const f = await funnel('read');
    assert.equal(f.coverage.events.aggregates.daysDelta, 1);
    assert.deepEqual(comparable(f), comparable(await funnel('off')), 'never wrong, only one extra read');
  } finally { s.restore(); }
});

test('retention: purged raw events never survive in aggregates', async () => {
  const s = installStore({ events: mixedEvents(3) });
  try {
    await funnel('write');
    // Partial purge of day 1: ids vanish → stale → recomputed from what remains.
    for (const k of Object.keys(s.events).filter((x) => x.startsWith(`${dayOf(1)}/evt-`)).slice(0, 5)) delete s.events[k];
    const partial = await funnel('write');
    assert.deepEqual(partial.coverage.events.aggregates.staleDays, [dayOf(1)]);
    assert.deepEqual(comparable(partial), comparable(await funnel('off')));
    // Full purge of day 2: the summary is deleted in write mode, ignored in read mode.
    for (const k of Object.keys(s.events).filter((x) => x.startsWith(`${dayOf(2)}/`))) delete s.events[k];
    const readOnly = await funnel('read');
    assert.ok(s.aggregates[agg.aggKey(dayOf(2))], 'read mode never deletes');
    assert.deepEqual(comparable(readOnly), comparable(await funnel('off')), 'but never uses it');
    const w = await funnel('write');
    assert.equal(w.coverage.events.aggregates.deleted, 1);
    assert.equal(s.aggregates[agg.aggKey(dayOf(2))], undefined);
    assert.equal(s.stats.eventDeletes, 0, 'raw events are never deleted by aggregates');
  } finally { s.restore(); }
});

test('flag off: no aggregate reads, writes or deletes, and no raw writes', async () => {
  const s = installStore({ events: mixedEvents(3) });
  try {
    await funnel('off');
    await dash.buildRevopsFunnel({});
    assert.equal(s.stats.aggGets + s.stats.aggSets + s.stats.aggDeletes, 0);
    assert.equal(s.stats.eventSets + s.stats.eventDeletes, 0);
  } finally { s.restore(); }
});

test('retention purge: expired, raw-empty and stale aggregates deleted; fresh and delta kept; raw untouched', async () => {
  const events = mixedEvents(4);
  const s = installStore({ events });
  try {
    await funnel('write');
    // Expired: an aggregate 93 days old (outside every possible view range).
    const old = dayOf(93);
    s.aggregates[agg.aggKey(old)] = { ...s.aggregates[agg.aggKey(dayOf(1))], day: old };
    // Raw-empty: day 2 fully purged. Stale: day 3 partially purged. Delta: day 4 gets a late event.
    for (const k of Object.keys(events).filter((x) => x.startsWith(`${dayOf(2)}/`))) delete events[k];
    delete events[Object.keys(events).find((x) => x.startsWith(`${dayOf(3)}/evt-`))];
    put(events, dayOf(4), 'page_view', { anonymous_session_id: 'late_p' });
    const rawBefore = Object.keys(events).length;
    const r = await agg.purgeAggregates();
    assert.deepEqual({ expired: r.expired, rawEmpty: r.rawEmpty, stale: r.stale, failures: r.failures }, { expired: 1, rawEmpty: 1, stale: 1, failures: 0 });
    assert.equal(s.aggregates[agg.aggKey(old)], undefined);
    assert.equal(s.aggregates[agg.aggKey(dayOf(2))], undefined);
    assert.equal(s.aggregates[agg.aggKey(dayOf(3))], undefined);
    assert.ok(s.aggregates[agg.aggKey(dayOf(1))], 'fresh kept');
    assert.ok(s.aggregates[agg.aggKey(dayOf(4))], 'delta kept (superset of raw)');
    assert.equal(Object.keys(events).length, rawBefore);
    assert.equal(s.stats.eventDeletes + s.stats.eventSets, 0);
    assert.deepEqual(await agg.purgeAggregates(), { scanned: 3, expired: 0, rawEmpty: 0, stale: 0, invalid: 0, failures: 0 });
  } finally { s.restore(); }
});

test('a write that races a purge can resurrect a summary, but it is never reported and the next purge removes it', async () => {
  const events = mixedEvents(3);
  const s = installStore({ events });
  try {
    await funnel('write');
    const snapshot = JSON.parse(JSON.stringify(s.aggregates));
    // Purge: day 1 loses some events, day 2 loses all; then a slow writer puts the old records back.
    for (const k of Object.keys(events).filter((x) => x.startsWith(`${dayOf(1)}/evt-`)).slice(0, 4)) delete events[k];
    for (const k of Object.keys(events).filter((x) => x.startsWith(`${dayOf(2)}/`))) delete events[k];
    Object.assign(s.aggregates, snapshot);
    for (const mode of ['read', 'write']) {
      const f = await funnel(mode);
      assert.equal(f.coverage.events.status, 'complete');
      assert.deepEqual(comparable(f), comparable(await funnel('off')), `${mode}: purged events never counted`);
    }
    Object.assign(s.aggregates, snapshot);
    const r = await agg.purgeAggregates();
    assert.equal(r.rawEmpty + r.stale, 2);
  } finally { s.restore(); }
});

test('daily job: an aggregate purge failure makes the run fail (503), success keeps 200', async () => {
  const fn = require('../netlify/functions/attribution-retention-purge');
  const base = { env: {}, ignorePreview: true };
  try {
    fn.__test.setTestDeps({ ...base, purgeAggregates: async () => ({ scanned: 1, failures: 1 }) });
    assert.equal((await fn.handler()).statusCode, 503);
    fn.__test.setTestDeps({ ...base, purgeAggregates: async () => ({ scanned: 0, failures: 0 }) });
    assert.ok((await fn.handler()).statusCode < 400);
  } finally { fn.__test.setTestDeps(null); }
});
