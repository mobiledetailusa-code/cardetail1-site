// Marketing & Revenue Intelligence, Phase 1: the RevOps funnel reads newest
// day first with bounded concurrency inside a time budget, declares coverage
// explicitly, and never turns unread data into zeros.
const test = require('node:test');
const assert = require('node:assert/strict');

const revenueStore = require('../netlify/lib/revenue-store');
const dash = require('../netlify/lib/revops-dashboard');
const { handler } = require('../netlify/functions/revenue-admin.js');

const DAY_MS = 86400000;
const dayOf = (offset) => new Date(Date.now() - offset * DAY_MS).toISOString().slice(0, 10);

/**
 * In-memory store double. events: { [key]: record }, opps: { [key]: record }.
 * failKeys: reads that throw (I/O error); failDays: list calls that throw.
 */
function installStore({ events = {}, opps = {}, latencyMs = 0, failKeys = new Set(), failDays = new Set(), malformedKeys = new Set() } = {}) {
  const original = {
    getRevenueStore: revenueStore.getRevenueStore,
    blobListKeys: revenueStore.blobListKeys,
    blobGetJson: revenueStore.blobGetJson,
  };
  const stats = { gets: 0, lists: 0, listStores: [], inFlight: 0, maxInFlight: 0 };
  const sleep = () => (latencyMs ? new Promise((r) => setTimeout(r, latencyMs)) : Promise.resolve());
  revenueStore.getRevenueStore = async (name) => ({ name });
  revenueStore.blobListKeys = async (store, opts = {}) => {
    stats.lists++;
    stats.listStores.push(store.name);
    await sleep();
    const prefix = opts.prefix || '';
    if (store.name === 'events' && failDays.has(prefix.replace(/\/$/, ''))) throw new Error('list failed');
    const src = store.name === 'events' ? events : opps;
    return Object.keys(src).filter((k) => k.startsWith(prefix)).slice(0, opts.limit || 500);
  };
  revenueStore.blobGetJson = async (store, key, opts = {}) => {
    stats.gets++;
    stats.inFlight++;
    stats.maxInFlight = Math.max(stats.maxInFlight, stats.inFlight);
    try {
      await sleep();
      if (failKeys.has(key)) {
        if (opts.throwOnError) throw new Error('blob read failed');
        return null;
      }
      if (malformedKeys.has(key)) {
        if (opts.throwOnError) throw Object.assign(new Error('malformed_json'), { code: 'malformed_json' });
        return null;
      }
      const src = store.name === 'events' ? events : opps;
      return src[key] || null;
    } finally {
      stats.inFlight--;
    }
  };
  return { stats, restore: () => Object.assign(revenueStore, original) };
}

function makeEvents(perDay, days, make = (i) => ({ event: i % 2 ? 'page_view' : 'booking_started' })) {
  const events = {};
  let n = 0;
  for (let d = 0; d < days; d++) {
    for (let i = 0; i < perDay; i++) {
      events[`${dayOf(d)}/evt_${String(d).padStart(2, '0')}_${String(i).padStart(4, '0')}`] = { ...make(n), receivedAt: new Date().toISOString() };
      n++;
    }
  }
  return events;
}

const range30 = () => dash.parseDateRange({});

test('more than 500 events are all counted and coverage is complete', async () => {
  const events = makeEvents(60, 20); // 1,200 events over 20 days
  const s = installStore({ events });
  try {
    const r = await dash.loadEventsInRange(range30());
    assert.equal(r.events.length, 1200, 'no silent 500 cap');
    assert.equal(r.coverage.status, 'complete');
    assert.equal(r.coverage.truncatedBy, null);
    assert.equal(r.coverage.eventsCounted, 1200);
    assert.equal(r.coverage.coveredToDay, dayOf(0));
    assert.deepEqual(r.warnings, []);
    const f = await dash.buildRevopsFunnel({});
    const total = Object.values(f.eventCounts).reduce((a, b) => a + b, 0);
    assert.equal(total, 1200, 'event totals equal the records read');
    assert.equal(f.eventCounts.page_view, 600);
    assert.equal(f.eventCounts.booking_started, 600);
  } finally { s.restore(); }
});

test('event cap reads the newest days first and declares the truncation', async () => {
  const events = makeEvents(50, 10); // 500 events, cap 120
  const s = installStore({ events });
  try {
    const r = await dash.loadEventsInRange(range30(), { limit: 120 });
    assert.equal(r.events.length, 120);
    assert.equal(r.coverage.status, 'truncated');
    assert.equal(r.coverage.truncatedBy, 'event_cap');
    assert.equal(r.coverage.coveredToDay, dayOf(0));
    assert.equal(r.coverage.coveredFromDay, dayOf(1), 'two full newest days');
    assert.equal(r.coverage.partialDay, dayOf(2));
    assert.ok(r.coverage.daysNotRead.includes(dayOf(3)));
    assert.ok(r.warnings.includes('events_truncated:event_cap'));
    // Every counted event comes from the newest days, never from the oldest.
    assert.ok(r.events.every((e) => e.key >= `${dayOf(2)}/`));
  } finally { s.restore(); }
});

test('read failures are partial coverage, not zeros and not malformed', async () => {
  const events = makeEvents(10, 3);
  const keys = Object.keys(events);
  const failKeys = new Set([keys[0], keys[1]]);
  const malformedKeys = new Set([keys[2]]);
  const s = installStore({ events, failKeys, malformedKeys });
  try {
    const r = await dash.loadEventsInRange(range30());
    assert.equal(r.coverage.status, 'partial');
    assert.equal(r.coverage.readFailures, 2);
    assert.equal(r.coverage.malformed, 1);
    assert.equal(r.events.length, 27);
    assert.ok(r.warnings.includes('events_read_failed:2'));
    assert.equal(r.coverage.complete, false);
  } finally { s.restore(); }
});

test('a failed day listing is reported by day', async () => {
  const events = makeEvents(5, 3);
  const s = installStore({ events, failDays: new Set([dayOf(1)]) });
  try {
    const r = await dash.loadEventsInRange(range30());
    assert.equal(r.coverage.status, 'partial');
    assert.deepEqual(r.coverage.listFailedDays, [dayOf(1)]);
    assert.ok(r.warnings.includes(`events_list_failed:${dayOf(1)}`));
    assert.equal(r.coverage.coveredFromDay, dayOf(0), 'coverage stops at the gap');
    assert.equal(r.events.length, 10);
  } finally { s.restore(); }
});

test('storage that cannot be read is unavailable, and the funnel says so', async () => {
  const events = makeEvents(5, 2);
  const s = installStore({ events, failKeys: new Set(Object.keys(events)) });
  try {
    const f = await dash.buildRevopsFunnel({});
    assert.equal(f.coverage.events.status, 'unavailable');
    assert.equal(f.coverage.events.eventsCounted, 0);
  } finally { s.restore(); }
});

test('the time budget stops new reads and declares time_budget truncation', async () => {
  const events = makeEvents(40, 2);
  const s = installStore({ events });
  let t = 0;
  const now = () => (t += 5); // every check advances 5 ms
  try {
    const r = await dash.loadEventsInRange(range30(), { budgetMs: 200, now });
    assert.equal(r.coverage.status, 'truncated');
    assert.equal(r.coverage.truncatedBy, 'time_budget');
    assert.ok(r.coverage.readsSkipped > 0);
    assert.ok(r.events.length < 80);
    assert.ok(r.warnings.includes('events_truncated:time_budget'));
  } finally { s.restore(); }
});

test('reads are concurrent but bounded, and each key is read once', async () => {
  const events = makeEvents(100, 6);
  const s = installStore({ events, latencyMs: 2 });
  try {
    await dash.loadEventsInRange(range30());
    assert.ok(s.stats.maxInFlight > 1, 'reads overlap');
    assert.ok(s.stats.maxInFlight <= 16, `at most 16 event reads in flight (saw ${s.stats.maxInFlight})`);
    assert.equal(s.stats.gets, 600, 'no redundant reads');
  } finally { s.restore(); }
});

test('internal QA traffic is excluded from totals and counted', async () => {
  const events = makeEvents(10, 1, (i) => ({
    event: 'page_view',
    properties: i < 3 ? { utm_source: 'cd1_qa_audit', utm_medium: 'qa_internal' } : (i === 3 ? { first_utm_medium: 'QA_INTERNAL' } : { utm_source: 'google' }),
  }));
  const s = installStore({ events });
  try {
    const r = await dash.loadEventsInRange(range30());
    assert.equal(r.coverage.qaExcluded, 4);
    assert.equal(r.events.length, 6);
    assert.equal(dash.isQaTrafficEvent({ properties: { utm_source: 'google' } }), false);
  } finally { s.restore(); }
});

test('funnel view carries no opportunity records or customer PII', async () => {
  const events = makeEvents(3, 1, () => ({
    event: 'booking_submitted',
    properties: { email: 'person@example.com', phone: '+15555550123', customer_name: 'Pat Example', page_path: '/' },
  }));
  const opps = { opp_1: { opportunityId: 'opp_1', customerPhone: '+15555550199', customerEmail: 'lead@example.com', customerName: 'Lead Person', intentScore: 90, commercialPriority: 'priority' } };
  const s = installStore({ events, opps });
  try {
    const f = await dash.buildRevopsFunnel({});
    const body = JSON.stringify(f);
    for (const secret of ['person@example.com', '5555550123', 'Pat Example', 'lead@example.com', '5555550199', 'Lead Person']) {
      assert.ok(!body.includes(secret), `funnel leaks ${secret}`);
    }
    assert.equal(f.opportunities, undefined);
    assert.equal(f.priorityQueue, undefined);
    assert.ok(!s.stats.listStores.includes('opportunities'), 'funnel view never lists opportunities');
  } finally { s.restore(); }
});

test('queue view reads opportunities only, sorts by intent across all keys, and reports read failures', async () => {
  const opps = {};
  for (let i = 0; i < 260; i++) {
    opps[`opp_${String(i).padStart(3, '0')}`] = { opportunityId: `opp_${i}`, intentScore: i, commercialPriority: 'priority', estimatedValue: 100 };
  }
  const s = installStore({ opps, failKeys: new Set(['opp_000']) });
  try {
    const q = await dash.buildRevopsQueue({});
    assert.equal(q.view, 'queue');
    assert.equal(q.coverage.opportunities.readFailures, 1);
    assert.equal(q.coverage.opportunities.status, 'partial');
    assert.ok(q.warnings.includes('opportunities_read_failed:1'));
    assert.equal(q.pipeline.opportunityCount, 200);
    assert.equal(q.priorityQueue[0].intentScore, 259, 'highest intent wins even beyond the first 200 keys');
    assert.equal(q.eventCounts, undefined, 'queue view does not scan events');
  } finally { s.restore(); }
});

test('legacy dashboard view keeps its shape and loads both halves in parallel', async () => {
  const events = makeEvents(20, 2);
  const opps = { opp_a: { opportunityId: 'opp_a', intentScore: 50, commercialPriority: 'priority', estimatedValue: 300 } };
  const s = installStore({ events, opps });
  try {
    const d = await dash.buildRevopsDashboard({});
    for (const k of ['summary', 'funnel', 'bookingFunnelV2', 'priorityQueue', 'garagePlanOpportunities', 'opportunities', 'eventCounts', 'estimatedPipelineValue', 'warnings']) {
      assert.ok(k in d, `missing ${k}`);
    }
    assert.equal(d.summary.estimatedPipelineValue, 300);
    assert.equal(d.coverage.events.status, 'complete');
    assert.equal(d.coverage.opportunities.status, 'complete');
    assert.ok(Number.isFinite(d.timings.eventsMs) && Number.isFinite(d.timings.opportunitiesMs));
  } finally { s.restore(); }
});

test('funnel and queue views require admin auth', async () => {
  for (const view of ['funnel', 'queue']) {
    const res = await handler({ httpMethod: 'GET', headers: {}, queryStringParameters: { view } });
    assert.equal(res.statusCode, 401, `${view} must be admin-only`);
    assert.equal(JSON.parse(res.body).error, 'unauthorized');
  }
});

test('simulated Blob latency: 1,200 events load under 5 s', async () => {
  const events = makeEvents(40, 30); // 1,200 events, 30 days
  const s = installStore({ events, latencyMs: 40 });
  try {
    const t0 = Date.now();
    const f = await dash.buildRevopsFunnel({});
    const ms = Date.now() - t0;
    assert.ok(ms < 5000, `took ${ms} ms`);
    assert.equal(f.coverage.events.status, 'complete');
    assert.equal(f.coverage.events.eventsCounted, 1200);
  } finally { s.restore(); }
});

test('truncated or partial coverage marks every count as a lower bound and suppresses the average ticket', async () => {
  const events = makeEvents(50, 4);
  const opps = { opp_a: { opportunityId: 'opp_a', intentScore: 50, estimatedValue: 300 }, opp_b: { opportunityId: 'opp_b', intentScore: 40, estimatedValue: 100 } };
  const s = installStore({ events, opps, failKeys: new Set(['opp_b']) });
  try {
    const r = await dash.loadEventsInRange(range30(), { limit: 60 });
    assert.equal(r.coverage.status, 'truncated');
    const f = await dash.buildRevopsFunnel({});
    assert.equal(f.reliability.complete, true, 'a complete load is not flagged');
    const q = await dash.buildRevopsQueue({});
    assert.equal(q.pipeline.lowerBound, true);
    assert.equal(q.pipeline.averageEstimatedTicket, null, 'no average over a partial set');
    const d = await dash.buildRevopsDashboard({});
    assert.equal(d.summary.pipelineLowerBound, true);
    assert.equal(d.summary.lowerBound, false, 'event coverage flag is not overwritten by the queue');
  } finally { s.restore(); }
  const s2 = installStore({ events, failKeys: new Set([Object.keys(events)[0]]) });
  try {
    const f = await dash.buildRevopsFunnel({});
    assert.equal(f.reliability.lowerBound, true);
    assert.equal(f.summary.lowerBound, true);
    assert.ok(f.bookingFunnelV2.every((row) => row.lowerBound === true));
    assert.ok(f.funnel.every((row) => row.lowerBound === true));
  } finally { s2.restore(); }
});

test('admin tab shows lower bounds with "≥" and no average ticket for partial data', () => {
  const html = require('node:fs').readFileSync(require('node:path').join(__dirname, '..', 'admin-ops.html'), 'utf8');
  const start = html.indexOf('  // Phase 1 MRI: funnel (events) and queue (opportunities) load separately.');
  const end = html.indexOf('  function renderRevopsQueue(data) {');
  assert.ok(start > 0 && end > start);
  const vm = require('node:vm');
  const els = {};
  const el = (id) => (els[id] = els[id] || { innerHTML: '', textContent: '', style: {} });
  const ctx = { $: (sel) => el(sel.replace(/^#/, '')), esc: (v) => String(v), String };
  vm.createContext(ctx);
  vm.runInContext(html.slice(start, end) + '\nthis.set = (f, q) => { revopsFunnelData = f; revopsQueueData = q; }; this.render = renderRevopsStats;', ctx);
  const cov = (status) => ({ status, requestedFromDay: '2026-11-19', requestedToDay: '2026-12-19', coveredFromDay: '2026-12-10', coveredToDay: '2026-12-19', truncatedBy: 'event_cap', cap: 2000 });
  ctx.set({ summary: { stageReaches: { category: 7 }, bookingSubmissions: 2 }, coverage: { events: cov('truncated') } }, { pipeline: { estimatedPipelineValue: 400, averageEstimatedTicket: null, lowerBound: true } });
  ctx.render();
  assert.match(el('revopsStats').innerHTML, /Category reached · v2<\/h3><div class="stat">≥ 7/);
  assert.match(el('revopsStats').innerHTML, /Pipeline value<\/h3><div class="stat">≥ \$400/);
  assert.match(el('revopsStats').innerHTML, /Avg ticket<\/h3><div class="stat">—/);
  assert.match(el('revopsCoverage').textContent, /TRUNCATED/);
  ctx.set({ summary: { stageReaches: { category: 7 } }, coverage: { events: cov('complete') } }, { pipeline: { estimatedPipelineValue: 400, averageEstimatedTicket: 200, lowerBound: false } });
  ctx.render();
  assert.match(el('revopsStats').innerHTML, /Category reached · v2<\/h3><div class="stat">7/);
  assert.match(el('revopsStats').innerHTML, /Avg ticket<\/h3><div class="stat">\$200/);
  ctx.set({ summary: {}, coverage: { events: { status: 'unavailable' } } }, null);
  ctx.render();
  assert.match(el('revopsStats').innerHTML, /Requests submitted<\/h3><div class="stat">—/);
});
