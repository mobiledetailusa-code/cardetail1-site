#!/usr/bin/env node
'use strict';
// MRI Phase 2 benchmark. Disposable in-memory Blob double with a fixed
// latency per call; never touches a real store.
// Usage: node --require ./tests/support/test-isolation.cjs scripts/bench-revops-aggregates.js [latencyMs]

const revenueStore = require('../netlify/lib/revenue-store');
const dash = require('../netlify/lib/revops-dashboard');
const agg = require('../netlify/lib/revops-daily-aggregates');

const LATENCY = Number(process.argv[2]) || 40;
const dayOf = (b) => new Date(Date.now() - b * 86400000).toISOString().slice(0, 10);

function install(events, aggregates) {
  const sleep = () => new Promise((r) => setTimeout(r, LATENCY));
  const src = (s) => (s.name === 'aggregates' ? aggregates : events);
  const stats = { calls: 0 };
  revenueStore.getRevenueStore = async (name) => ({ name });
  revenueStore.blobListKeys = async (s, o = {}) => {
    stats.calls++; await sleep();
    return Object.keys(src(s)).filter((k) => k.startsWith(o.prefix || '')).slice(0, o.limit || 500);
  };
  revenueStore.blobGetJson = async (s, k) => { stats.calls++; await sleep(); const v = src(s)[k]; return v === undefined ? null : v; };
  revenueStore.blobSetJson = async (s, k, v) => { stats.calls++; await sleep(); src(s)[k] = JSON.parse(JSON.stringify(v)); };
  return stats;
}

function makeEvents(total) {
  const events = {};
  const perDay = Math.floor(total / 31);
  let n = 0;
  for (let b = 0; b < 31; b++) {
    for (let i = 0; i < perDay; i++, n++) {
      events[`${dayOf(b)}/e${String(n).padStart(6, '0')}`] = {
        event: ['page_view', 'booking_started', 'booking_stage_viewed'][n % 3],
        properties: {
          anonymous_session_id: `s${b}_${i % 300}`,
          booking_session_id: `b${b}_${i % 100}`,
          event_definition_version: 'booking-funnel-v2-2026-12-13',
          booking_stage: 'category',
          utm_source: i % 97 === 0 ? 'cd1_qa_audit' : 'google',
        },
      };
    }
  }
  return events;
}

async function timed(fn) {
  const t = Date.now();
  const r = await fn();
  return { ms: Date.now() - t, r };
}

const funnel = (mode) => dash.buildRevopsFunnel({}, { env: { REVOPS_DAILY_AGGREGATES: mode } });
const cov = (f) => f.coverage.events;

(async () => {
  const rows = [];
  for (const total of [5000, 10000, 50000]) {
    const events = makeEvents(total);
    const aggregates = {};
    install(events, aggregates);
    const raw = await timed(() => funnel('off'));
    const cold = await timed(() => funnel('write'));
    const rebuild = await timed(() => agg.rebuildDays(dash.parseDateRange({}), { mode: 'write', budgetMs: 3600000 }));
    const warm = [];
    for (let i = 0; i < 5; i++) warm.push(await timed(() => funnel('read')));
    const late = Object.keys(events).find((k) => k.startsWith(`${dayOf(3)}/`));
    events[`${dayOf(3)}/late-1`] = { ...events[late] };
    const stale = await timed(() => funnel('read'));
    for (let i = 0; i < 50; i++) events[`${dayOf(0)}/new-${i}`] = { ...events[late] };
    const today50 = await timed(() => funnel('write'));
    const w = warm.map((x) => x.ms).sort((a, b) => a - b);
    rows.push({
      events: total,
      rawMs: raw.ms, rawStatus: cov(raw.r).status, rawCounted: cov(raw.r).eventsCounted,
      coldMs: cold.ms, coldStatus: cov(cold.r).status, coldWritten: cov(cold.r).aggregates.written,
      rebuildMs: rebuild.ms, rebuilt: rebuild.r.rebuilt.length,
      warmP50: w[2], warmMax: w[4], warmStatus: cov(warm[0].r).status, warmCounted: cov(warm[0].r).eventsCounted,
      lateEventMs: stale.ms, lateStatus: cov(stale.r).status,
      today50NewMs: today50.ms, today50Status: cov(today50.r).status,
    });
  }
  console.log(`latency ${LATENCY} ms per Blob call`);
  console.table(rows);
})();
