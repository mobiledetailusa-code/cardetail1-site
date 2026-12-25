// MRI Phase 2: daily aggregates for the Revenue Ops funnel view.
//
// Raw events in `revenue-events` stay the source of truth and are never
// modified. A daily aggregate is a derived, rebuildable summary of one UTC
// receive-day (`revenue-aggregates`, key `daily/v1/<day>`) that records which
// event ids it already includes. On every read the day's raw key list is
// compared with that set:
// - identical            → aggregate used as is (no event reads);
// - strict superset      → late/new events: only the new ids are read (delta);
// - anything else        → stale (ids vanished, wrong schema): full raw read.
// Writes happen only in mode `write`; `read` verifies and uses aggregates but
// never writes; `off` (default) keeps the Phase 1 raw path untouched.
//
// Guarantees carried from the raw path:
// - dedup: one stored key per event id (write-time idempotency reservation),
//   and ids are a set inside the aggregate;
// - consent: only stored (already consent-gated) events are summarized;
// - QA: fixtures and QA-tagged traffic are excluded before reduction;
// - unique sessions: pseudonymous 16-hex keys, unioned across days.

const crypto = require('crypto');
const revenueStore = require('./revenue-store');

const SCHEMA = 'revops-daily-v1';
const MODE_ENV = 'REVOPS_DAILY_AGGREGATES';
const AGG_PREFIX = 'daily/v1/';
const AGG_TIME_BUDGET_MS = 1500;
const AGG_READ_CONCURRENCY = 8;
const MAX_RAW_EVENTS = 2000;
// Aggregates are only reachable through the funnel view, whose range is at
// most 90 days. Keep them 2 days longer, never longer than the raw events.
const AGG_RETENTION_DAYS = 92;

function dash() {
  // Lazy: revops-dashboard requires this module lazily as well.
  return require('./revops-dashboard');
}

function aggregateMode(env = process.env) {
  const v = String((env && env[MODE_ENV]) || '').trim().toLowerCase();
  return v === 'read' || v === 'write' ? v : 'off';
}

function aggKey(day) {
  return `${AGG_PREFIX}${day}`;
}

function keysDigest(keys) {
  return crypto.createHash('sha256').update([...keys].sort().join('\n')).digest('hex').slice(0, 32);
}

const idOf = (key) => key.slice(key.indexOf('/') + 1);

function deserializeReduced(o) {
  const d = dash();
  return d.mergeReduced(d.emptyReduced(), o);
}

function usable(agg, day) {
  return !!(agg && agg.schema === SCHEMA && agg.day === day && agg.reduced && typeof agg.reduced === 'object'
    && Array.isArray(agg.ids) && agg.source && agg.source.keyCount === agg.ids.length);
}

/**
 * fresh | delta (only new ids to read) | stale | missing.
 * `newKeys` are the raw keys still to read for this day.
 */
function classifyDay(agg, day, keys) {
  if (!agg) return { state: 'missing', newKeys: keys };
  if (!usable(agg, day)) return { state: 'stale', newKeys: keys };
  if (agg.source.keyCount === keys.length && agg.source.digest === keysDigest(keys)) return { state: 'fresh', newKeys: [] };
  const have = new Set(agg.ids);
  const listed = new Set(keys.map(idOf));
  for (const id of have) if (!listed.has(id)) return { state: 'stale', newKeys: keys };
  return { state: 'delta', newKeys: keys.filter((k) => !have.has(idOf(k))) };
}

function aggregateMatches(agg, day, keys) {
  return classifyDay(agg, day, keys).state === 'fresh';
}

const emptyCounters = () => ({ eventsRead: 0, eventsCounted: 0, readFailures: 0, readsSkipped: 0, malformed: 0, qaExcluded: 0 });

/**
 * Read and reduce raw keys. complete=false when any read failed or the
 * deadline cut it; such a result is never persisted.
 */
async function reduceRawDay(eventStore, keys, { deadline = Infinity, now = Date.now, concurrency } = {}) {
  const d = dash();
  const { results, skipped } = await d.mapLimit(keys, concurrency || d.EVENT_READ_CONCURRENCY,
    (key) => d.readJsonChecked(eventStore, key), { deadline, now });
  const counters = { ...emptyCounters(), readsSkipped: skipped };
  const events = [];
  results.forEach((r, i) => {
    if (!r) return;
    if (!r.ok) {
      if (r.error && r.error.code === 'malformed_json') counters.malformed++;
      else counters.readFailures++;
      return;
    }
    counters.eventsRead++;
    const raw = r.value;
    if (d.isQaFixtureRecord(raw) || d.isQaTrafficEvent(raw)) { counters.qaExcluded++; return; }
    const norm = d.normalizeEvent(raw, keys[i]);
    if (!norm) { counters.malformed++; return; }
    events.push(norm);
  });
  counters.eventsCounted = events.length;
  const complete = !skipped && !counters.readFailures;
  return { complete, reduced: d.reduceEvents(events), counters };
}

const PERSISTED_COUNTERS = ['eventsRead', 'eventsCounted', 'malformed', 'qaExcluded'];

function buildAggregateRecord(day, keys, reduced, counters, builtAt) {
  const ids = [...new Set(keys.map(idOf))].sort();
  return {
    schema: SCHEMA,
    day,
    builtAt,
    source: { keyCount: ids.length, digest: keysDigest(keys) },
    counters: Object.fromEntries(PERSISTED_COUNTERS.map((k) => [k, counters[k] || 0])),
    ids,
    reduced: dash().serializeReduced(reduced),
  };
}

/**
 * Bring one day up to date: its reduced data (Set form), the counters it
 * contributes, whether it is complete, and the record to persist if any.
 */
async function refreshDay(eventStore, day, keys, agg, { deadline, now, builtAt }) {
  const d = dash();
  const { state, newKeys } = classifyDay(agg, day, keys);
  const base = state === 'fresh' || state === 'delta' ? agg : null;
  const reduced = base ? deserializeReduced(base.reduced) : d.emptyReduced();
  const counters = emptyCounters();
  if (base) for (const k of PERSISTED_COUNTERS) counters[k] += Number(base.counters && base.counters[k]) || 0;
  if (!newKeys.length) return { state, reduced, counters, complete: true, record: null, read: 0 };
  const raw = await reduceRawDay(eventStore, newKeys, { deadline, now });
  d.mergeReduced(reduced, raw.reduced);
  for (const k of Object.keys(counters)) counters[k] += raw.counters[k] || 0;
  const record = raw.complete ? buildAggregateRecord(day, keys, reduced, counters, builtAt) : null;
  return { state, reduced, counters, complete: raw.complete, timeCut: raw.counters.readsSkipped > 0, record, read: newKeys.length };
}

async function stores() {
  return Promise.all([revenueStore.getRevenueStore('events'), revenueStore.getRevenueStore('aggregates')]);
}

async function listDay(eventStore, day) {
  const d = dash();
  return [...new Set(await revenueStore.blobListKeys(eventStore, { prefix: `${day}/`, limit: d.DAY_LIST_CAP }))].sort();
}

/**
 * Funnel data for a range from daily aggregates plus reads of only what they
 * do not already cover. Same coverage contract as the raw path.
 */
async function loadReducedRange(range, {
  mode = 'read',
  budgetMs = AGG_TIME_BUDGET_MS,
  maxRawEvents = MAX_RAW_EVENTS,
  now = Date.now,
} = {}) {
  const d = dash();
  const started = now();
  const deadline = started + budgetMs;
  const [eventStore, aggStore] = await stores();
  const days = d.dayKeysBetween(range.fromDay, range.toDay); // newest first

  // 1) List every day and fetch every day's aggregate, concurrently.
  const [lists, aggs] = await Promise.all([
    d.mapLimit(days, d.LIST_CONCURRENCY, (day) => listDay(eventStore, day)),
    d.mapLimit(days, AGG_READ_CONCURRENCY, (day) => d.readJsonChecked(aggStore, aggKey(day))),
  ]);
  const listFailedDays = [];
  const overflowDays = [];
  const dayKeys = new Map();
  days.forEach((day, i) => {
    const r = lists.results[i];
    if (!r || !r.ok) { listFailedDays.push(day); return; }
    // A listing that hits the per-day cap may be incomplete: never trust it.
    if (r.value.length >= d.DAY_LIST_CAP) overflowDays.push(day);
    dayKeys.set(day, r.value);
  });

  // 2) Refresh days newest first: aggregates first, then only unread ids.
  const total = d.emptyReduced();
  const counters = emptyCounters();
  const states = { fresh: [], delta: [], stale: [], missing: [] };
  const completeDays = [];
  const unreadDays = [];
  const writes = [];
  const deletes = [];
  let emptyDays = 0;
  let rawBudget = maxRawEvents;
  let capHit = false;
  let timeHit = false;
  const builtAt = new Date(started).toISOString();
  for (const [i, day] of days.entries()) {
    const keys = dayKeys.get(day);
    if (!keys || overflowDays.includes(day)) continue;
    const aggResult = aggs.results[i];
    const agg = aggResult && aggResult.ok ? aggResult.value : null;
    if (!keys.length) {
      // Retention: a day whose raw events are gone must not survive as a summary.
      emptyDays++;
      completeDays.push(day);
      if (agg && mode === 'write') deletes.push(day);
      continue;
    }
    const { newKeys } = classifyDay(agg, day, keys);
    if (newKeys.length > rawBudget) { capHit = true; unreadDays.push(day); continue; }
    if (newKeys.length && now() >= deadline) { timeHit = true; unreadDays.push(day); continue; }
    const r = await refreshDay(eventStore, day, keys, agg, { deadline, now, builtAt });
    rawBudget -= r.read;
    states[r.state].push(day);
    // Partial data is still a lower bound for what it did read.
    d.mergeReduced(total, r.reduced);
    for (const k of Object.keys(counters)) counters[k] += r.counters[k] || 0;
    if (r.complete) completeDays.push(day);
    else { unreadDays.push(day); if (r.timeCut) timeHit = true; }
    if (mode === 'write' && r.record) writes.push([day, r.record]);
  }

  // 3) Persist refreshed days. Content is a pure function of the key list, so
  // concurrent or repeated writes converge; a failure is only a warning.
  const warnings = [];
  let written = 0;
  if (writes.length) {
    const w = await d.mapLimit(writes, 4, ([day, rec]) => revenueStore.blobSetJson(aggStore, aggKey(day), rec));
    w.results.forEach((r) => { if (r && r.ok) written++; });
    if (written < writes.length) warnings.push(`aggregates_write_failed:${writes.length - written}`);
  }
  let deleted = 0;
  if (deletes.length) {
    const del = await d.mapLimit(deletes, 4, (day) => revenueStore.blobDeleteKey(aggStore, aggKey(day)));
    del.results.forEach((r) => { if (r && r.ok) deleted++; });
  }

  let coveredFromDay = null;
  for (const day of days) {
    if (!completeDays.includes(day)) break;
    coveredFromDay = day;
  }
  const truncatedBy = timeHit ? 'time_budget' : (capHit ? 'event_cap' : null);
  let status = 'complete';
  if (truncatedBy) status = 'truncated';
  if (counters.readFailures || listFailedDays.length || overflowDays.length) status = status === 'complete' ? 'partial' : status;
  if (!completeDays.length && listFailedDays.length === days.length) status = 'unavailable';
  if (truncatedBy) warnings.push(`events_truncated:${truncatedBy}`);
  if (counters.readFailures) warnings.push(`events_read_failed:${counters.readFailures}`);
  for (const day of listFailedDays) warnings.push(`events_list_failed:${day}`);
  for (const day of overflowDays) warnings.push(`events_day_overflow:${day}`);
  if (counters.malformed) warnings.push(`skipped_malformed_events:${counters.malformed}`);

  const coverage = {
    status,
    complete: status === 'complete',
    truncatedBy,
    requestedFromDay: range.fromDay,
    requestedToDay: range.toDay,
    coveredFromDay,
    coveredToDay: coveredFromDay ? days[0] : null,
    daysRequested: days.length,
    daysComplete: completeDays.length,
    partialDay: null,
    daysNotRead: [...new Set([...unreadDays, ...overflowDays])].sort(),
    listFailedDays: listFailedDays.sort(),
    keysListed: [...dayKeys.values()].reduce((n, k) => n + k.length, 0),
    ...counters,
    cap: maxRawEvents,
    aggregates: {
      mode,
      daysFromAggregate: states.fresh.length,
      daysDelta: states.delta.length,
      daysFromRaw: states.stale.length + states.missing.length,
      emptyDays,
      staleDays: states.stale.sort(),
      missingDays: states.missing.length,
      written,
      deleted,
    },
  };
  return { reduced: total, events: null, warnings, coverage, ms: now() - started };
}

async function loadReducedRangeSafe(range, opts) {
  try {
    return await loadReducedRange(range, opts);
  } catch (e) {
    return {
      reduced: dash().emptyReduced(), warnings: ['events_unavailable'],
      coverage: { status: 'unavailable', complete: false }, ms: 0,
    };
  }
}

/**
 * Admin, read-only: per day, aggregate state against the raw key list. With
 * `reconcileDay`, recompute that day fully from raw and compare by field.
 */
async function aggregateStatus(range, { reconcileDay = null } = {}) {
  const d = dash();
  const [eventStore, aggStore] = await stores();
  const days = d.dayKeysBetween(range.fromDay, range.toDay);
  const { results } = await d.mapLimit(days, d.LIST_CONCURRENCY, async (day) => {
    const [keys, agg] = await Promise.all([listDay(eventStore, day), d.readJsonChecked(aggStore, aggKey(day))]);
    const { state, newKeys } = keys.length || agg ? classifyDay(agg, day, keys) : { state: 'empty', newKeys: [] };
    return { day, keys: keys.length, state, pending: newKeys.length, builtAt: agg ? agg.builtAt || null : null };
  });
  const rows = results.map((r, i) => (r && r.ok ? r.value : { day: days[i], state: 'unknown' }));
  let reconcile = null;
  if (reconcileDay) {
    const keys = await listDay(eventStore, reconcileDay);
    const agg = await d.readJsonChecked(aggStore, aggKey(reconcileDay));
    const raw = await reduceRawDay(eventStore, keys, {});
    const fresh = d.serializeReduced(raw.reduced);
    const fields = ['eventCounts', 'sources', 'channels', 'categories', 'pages', 'approvedCents', 'approvedMissing', 'sessions', 'v2'];
    const diffs = agg && agg.reduced ? fields.filter((f) => JSON.stringify(agg.reduced[f]) !== JSON.stringify(fresh[f])) : fields;
    reconcile = {
      day: reconcileDay,
      rawComplete: raw.complete,
      aggregate: classifyDay(agg, reconcileDay, keys).state,
      match: !!agg && raw.complete && aggregateMatches(agg, reconcileDay, keys) && diffs.length === 0,
      differingFields: diffs,
    };
  }
  return { days: rows, reconcile };
}

/**
 * Explicit refresh of a range (mode `write` only). Fresh days are skipped, so
 * repeated calls make progress; `full` ignores existing aggregates. Running
 * it over past days is a backfill and needs owner authorization.
 */
async function rebuildDays(range, { mode, budgetMs = 20000, now = Date.now, full = false } = {}) {
  if (mode !== 'write') return { ok: false, error: 'aggregates_write_disabled' };
  const d = dash();
  const deadline = now() + budgetMs;
  const [eventStore, aggStore] = await stores();
  const days = d.dayKeysBetween(range.fromDay, range.toDay);
  const out = { ok: true, rebuilt: [], fresh: [], skipped: [], deleted: [] };
  const builtAt = new Date(now()).toISOString();
  for (const day of days) {
    if (now() >= deadline) { out.skipped.push({ day, reason: 'time_budget' }); continue; }
    const keys = await listDay(eventStore, day);
    if (keys.length >= d.DAY_LIST_CAP) { out.skipped.push({ day, reason: 'day_overflow' }); continue; }
    if (!keys.length) {
      const stale = await d.readJsonChecked(aggStore, aggKey(day));
      if (stale) { await revenueStore.blobDeleteKey(aggStore, aggKey(day)); out.deleted.push(day); }
      continue;
    }
    const agg = full ? null : await d.readJsonChecked(aggStore, aggKey(day));
    const r = await refreshDay(eventStore, day, keys, agg, { deadline, now, builtAt });
    if (!r.read) { out.fresh.push(day); continue; }
    if (!r.record) { out.skipped.push({ day, reason: 'raw_incomplete' }); continue; }
    await revenueStore.blobSetJson(aggStore, aggKey(day), r.record);
    out.rebuilt.push(day);
  }
  return out;
}

/**
 * Daily retention for aggregates (scheduled job; independent of the flag).
 * Deletes a day's aggregate when it is older than AGG_RETENTION_DAYS, when
 * its raw day is empty, or when it is stale (ids no longer in raw: a purge or
 * a write that raced one). Never touches raw events. Nothing to do, and no
 * write, while the store is empty.
 */
async function purgeAggregates({ now = Date.now, retentionDays = AGG_RETENTION_DAYS } = {}) {
  const d = dash();
  const [eventStore, aggStore] = await stores();
  const keys = await revenueStore.blobListKeys(aggStore, { prefix: AGG_PREFIX, limit: 2000 });
  const cutoff = new Date(now() - retentionDays * 86400000).toISOString().slice(0, 10);
  const out = { scanned: keys.length, expired: 0, rawEmpty: 0, stale: 0, invalid: 0, failures: 0 };
  await d.mapLimit(keys, 4, async (key) => {
    const day = key.slice(AGG_PREFIX.length);
    let reason = null;
    try {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) reason = 'invalid';
      else if (day < cutoff) reason = 'expired';
      else {
        const raw = await listDay(eventStore, day);
        if (!raw.length) reason = 'rawEmpty';
        else if (classifyDay(await d.readJsonChecked(aggStore, key), day, raw).state === 'stale') reason = 'stale';
      }
      if (reason) { await revenueStore.blobDeleteKey(aggStore, key); out[reason]++; }
    } catch (e) {
      out.failures++;
    }
  });
  return out;
}

module.exports = {
  AGG_RETENTION_DAYS,
  purgeAggregates,
  SCHEMA,
  MODE_ENV,
  AGG_TIME_BUDGET_MS,
  aggregateMode,
  aggKey,
  keysDigest,
  classifyDay,
  aggregateMatches,
  buildAggregateRecord,
  reduceRawDay,
  loadReducedRange,
  loadReducedRangeSafe,
  aggregateStatus,
  rebuildDays,
  deserializeReduced,
};
