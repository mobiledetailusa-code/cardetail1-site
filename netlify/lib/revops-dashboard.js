// Revenue Operations dashboard aggregation — bounded, fault-tolerant.

const crypto = require('crypto');
const revenueStore = require('./revenue-store');
const { getRevenueStore, blobListKeys, blobGetJson } = revenueStore;
const { PIPELINE_STAGES, LOST_REASONS } = require('./revenue-household');
const { hubspotEnabled } = require('./hubspot-adapter');
const { SEGMENTS } = require('./revenue-segments');

const DEFAULT_RANGE_DAYS = 30;
const MAX_RANGE_DAYS = 90;
// Phase 1 (MRI): reads are bounded by count AND time, newest day first, with
// limited concurrency. Anything not read is declared in `coverage`, never
// reported as zero. Timeouts are not raised: the time budget keeps the whole
// request well inside the admin client's 10 s abort.
const MAX_EVENTS = 2000;
const MAX_OPPORTUNITIES = 200;
const OPPORTUNITY_LIST_CAP = 600;
const DAY_LIST_CAP = 2000;
const LIST_CONCURRENCY = 6;
// Per-request ceilings. The admin tab issues funnel + queue in parallel, so one
// tab load keeps at most LIST (6) + EVENT (16) + OPPORTUNITY (8) = 30 Blob
// requests in flight, and the client reuses an in-flight load (no stacking).
const EVENT_READ_CONCURRENCY = 16;
const OPPORTUNITY_READ_CONCURRENCY = 8;
const EVENT_TIME_BUDGET_MS = 4000;
const OPPORTUNITY_TIME_BUDGET_MS = 3000;
// Internal QA traffic is tagged with these UTM values (see docs/engineering);
// it is excluded from commercial totals and counted in coverage.qaExcluded.
const QA_UTM_SOURCES = new Set(['cd1_qa_audit']);
const QA_UTM_MEDIUMS = new Set(['qa_internal']);
const MAX_PRIORITY = 50;
const BOOKING_EVENT_DEFINITION_VERSION = 'booking-funnel-v2-2026-12-13';
const CORRECTED_BOOKING_STAGES = [
  { key: 'category', label: 'Category viewed' },
  { key: 'package', label: 'Package viewed' },
  { key: 'vehicle', label: 'Vehicle viewed' },
  { key: 'info', label: 'Info viewed' },
  { key: 'review', label: 'Review viewed' },
];

const FUNNEL_STEPS = [
  { key: 'page_view', label: 'Page view' },
  { key: 'package_selected', label: 'Package selected' },
  { key: 'booking_started', label: 'Booking started' },
  { key: 'contact_captured', label: 'Contact captured' },
  { key: 'schedule_selected', label: 'Schedule selected' },
  { key: 'payment_step_reached', label: 'Payment step' },
  { key: 'booking_submitted', label: 'Booking submitted' },
  { key: 'booking_confirmed', label: 'Confirmed' },
  { key: 'service_completed', label: 'Completed' },
];

const EVENT_ALIASES = {
  page_view: ['page_view'],
  package_selected: ['package_selected', 'package_viewed'],
  booking_started: ['booking_started'],
  contact_captured: ['contact_captured', 'lead_created'],
  schedule_selected: ['schedule_selected', 'date_selected'],
  payment_step_reached: ['payment_step_reached', 'payment_step_viewed'],
  booking_submitted: ['booking_submitted'],
  booking_confirmed: ['booking_confirmed'],
  service_completed: ['service_completed'],
  garage_plan_started: ['garage_plan_started'],
  garage_plan_completed: ['garage_plan_completed'],
};

const GARAGE_PLAN_STATUSES = Object.freeze([
  'new', 'contacted', 'photos_requested', 'quote_preparing', 'quote_sent',
  'converted_to_booking', 'won', 'lost',
]);

function parseDateRange(query = {}) {
  const now = new Date();
  let to = query.to ? new Date(query.to) : now;
  if (Number.isNaN(to.getTime())) to = now;

  let from = query.from ? new Date(query.from) : new Date(to.getTime() - DEFAULT_RANGE_DAYS * 86400000);
  if (Number.isNaN(from.getTime())) {
    from = new Date(to.getTime() - DEFAULT_RANGE_DAYS * 86400000);
  }

  const maxSpan = MAX_RANGE_DAYS * 86400000;
  if (to.getTime() - from.getTime() > maxSpan) {
    from = new Date(to.getTime() - maxSpan);
  }
  if (from > to) {
    const swap = from;
    from = to;
    to = swap;
  }

  return {
    from: from.toISOString(),
    to: to.toISOString(),
    fromDay: from.toISOString().slice(0, 10),
    toDay: to.toISOString().slice(0, 10),
  };
}

function dayKeysBetween(fromDay, toDay) {
  const keys = [];
  const start = new Date(`${fromDay}T12:00:00Z`);
  const end = new Date(`${toDay}T12:00:00Z`);
  for (let d = new Date(start); d <= end; d.setUTCDate(d.getUTCDate() + 1)) {
    keys.push(d.toISOString().slice(0, 10));
  }
  return keys.reverse();
}

function safeRecord(value) {
  try {
    return JSON.parse(JSON.stringify(value));
  } catch {
    return null;
  }
}

function isQaFixtureRecord(rec) {
  return !!(rec && (rec.qaFixture === true || rec.qaTag === 'QA-REVOPS'));
}

function isQaTrafficEvent(rec) {
  const p = rec && rec.properties && typeof rec.properties === 'object' ? rec.properties : null;
  if (!p) return false;
  const lc = (v) => String(v || '').trim().toLowerCase();
  return QA_UTM_SOURCES.has(lc(p.utm_source)) || QA_UTM_SOURCES.has(lc(p.first_utm_source))
    || QA_UTM_MEDIUMS.has(lc(p.utm_medium)) || QA_UTM_MEDIUMS.has(lc(p.first_utm_medium));
}

/** Run fn over items with at most `limit` in flight; stops dispatching after deadline. */
async function mapLimit(items, limit, fn, { deadline = Infinity, now = Date.now } = {}) {
  const results = new Array(items.length);
  let next = 0;
  let skipped = 0;
  async function worker() {
    while (next < items.length) {
      if (now() >= deadline) {
        skipped += items.length - next;
        next = items.length;
        return;
      }
      const i = next++;
      try {
        results[i] = { ok: true, value: await fn(items[i], i) };
      } catch (error) {
        results[i] = { ok: false, error };
      }
    }
  }
  await Promise.all(Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, worker));
  return { results, skipped };
}

async function readJsonChecked(store, key) {
  return revenueStore.blobGetJson(store, key, { throwOnError: true });
}

function normalizeEvent(rec, key) {
  if (!rec || typeof rec !== 'object') return null;
  const event = String(rec.event || '').trim();
  if (!event) return null;
  return {
    event,
    properties: rec.properties && typeof rec.properties === 'object' ? rec.properties : {},
    receivedAt: rec.receivedAt || rec.at || null,
    key: key || null,
  };
}

async function loadEventsInRange(range, {
  limit = MAX_EVENTS,
  budgetMs = EVENT_TIME_BUDGET_MS,
  listConcurrency = LIST_CONCURRENCY,
  readConcurrency = EVENT_READ_CONCURRENCY,
  now = Date.now,
} = {}) {
  const started = now();
  const deadline = started + budgetMs;
  const store = await revenueStore.getRevenueStore('events');
  const days = dayKeysBetween(range.fromDay, range.toDay); // newest first
  const warnings = [];
  const listFailedDays = [];
  const dayKeys = new Map();
  let listed = 0;
  let listStoppedByTime = false;

  // 1) List days newest-first in small parallel batches; stop once enough keys.
  for (let i = 0; i < days.length && listed < limit; i += listConcurrency) {
    if (now() >= deadline) { listStoppedByTime = true; break; }
    const batch = days.slice(i, i + listConcurrency);
    const { results } = await mapLimit(batch, listConcurrency,
      (day) => revenueStore.blobListKeys(store, { prefix: `${day}/`, limit: DAY_LIST_CAP }));
    batch.forEach((day, j) => {
      const r = results[j];
      if (!r || !r.ok) { listFailedDays.push(day); return; }
      const keys = [...new Set(r.value || [])].sort();
      dayKeys.set(day, keys);
      listed += keys.length;
    });
  }
  const listedDays = days.filter((d) => dayKeys.has(d) || listFailedDays.includes(d));
  const unlistedDays = days.filter((d) => !listedDays.includes(d));

  // 2) Select keys newest day first up to the cap; a day cut by the cap is partial.
  const selected = [];
  let partialDay = null;
  const fullDays = [];
  for (const day of days) {
    const keys = dayKeys.get(day);
    if (!keys) continue;
    const room = limit - selected.length;
    if (room <= 0) break;
    if (keys.length > room) {
      selected.push(...keys.slice(0, room).map((k) => [day, k]));
      partialDay = day;
      break;
    }
    selected.push(...keys.map((k) => [day, k]));
    fullDays.push(day);
  }
  // Days never listed because the cap was already filled are "beyond cap" too.
  const daysBeyondCap = days.filter((d) => d !== partialDay && !fullDays.includes(d)
    && (dayKeys.has(d) || (!listStoppedByTime && unlistedDays.includes(d))));

  // 3) Read with bounded concurrency inside the remaining time budget.
  const { results, skipped } = await mapLimit(selected, readConcurrency,
    ([, key]) => readJsonChecked(store, key), { deadline, now });
  const events = [];
  const unreadDays = new Set();
  let malformed = 0;
  let readFailures = 0;
  let qaExcluded = 0;
  results.forEach((r, i) => {
    const [day, key] = selected[i];
    if (!r) { unreadDays.add(day); return; }
    if (!r.ok) {
      if (r.error && r.error.code === 'malformed_json') malformed++;
      else { readFailures++; unreadDays.add(day); }
      return;
    }
    const raw = r.value;
    if (isQaFixtureRecord(raw) || isQaTrafficEvent(raw)) { qaExcluded++; return; }
    const norm = normalizeEvent(raw, key);
    if (!norm) { malformed++; return; }
    events.push(norm);
  });

  const completeDays = fullDays.filter((d) => !unreadDays.has(d));
  // coveredFromDay: oldest day of the unbroken run of complete days from the newest.
  let coveredFromDay = null;
  for (const day of days) {
    if (!completeDays.includes(day)) break;
    coveredFromDay = day;
  }
  const truncatedBy = skipped > 0 || listStoppedByTime ? 'time_budget'
    : (partialDay || daysBeyondCap.length ? 'event_cap' : null);
  let status = 'complete';
  if (truncatedBy) status = 'truncated';
  if (readFailures || listFailedDays.length) status = status === 'complete' ? 'partial' : status;
  if (!events.length && (readFailures || listFailedDays.length === days.length)) status = 'unavailable';

  if (truncatedBy) warnings.push(`events_truncated:${truncatedBy}`);
  if (readFailures) warnings.push(`events_read_failed:${readFailures}`);
  for (const day of listFailedDays) warnings.push(`events_list_failed:${day}`);
  if (malformed) warnings.push(`skipped_malformed_events:${malformed}`);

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
    partialDay,
    daysNotRead: [...new Set([...daysBeyondCap, ...unlistedDays, ...unreadDays])].sort(),
    listFailedDays: listFailedDays.sort(),
    keysListed: listed,
    eventsRead: results.filter((r) => r && r.ok).length,
    eventsCounted: events.length,
    readFailures,
    readsSkipped: skipped,
    malformed,
    qaExcluded,
    cap: limit,
  };
  return { events, warnings, coverage, ms: now() - started };
}

function sanitizeOpportunityForAdmin(opp) {
  if (!opp || typeof opp !== 'object') return null;
  const isGaragePlan = opp.isGaragePlan === true
    || String(opp.source || '').includes('garage')
    || opp.stage === 'Multi-Vehicle Opportunity'
    || opp.segment === SEGMENTS.MULTI_VEHICLE_HOUSEHOLD;

  return {
    opportunityId: opp.opportunityId,
    householdId: opp.householdId,
    leadId: opp.leadId,
    segment: opp.segment,
    vehicleCountBand: opp.vehicleCountBand,
    assetCategories: opp.assetCategories || [],
    selectedCategory: opp.selectedCategory,
    selectedPackage: opp.selectedPackage,
    estimatedValue: Number(opp.estimatedValue) || 0,
    source: opp.source,
    campaign: opp.campaign,
    lastBookingStep: opp.lastBookingStep,
    intentScore: Number(opp.intentScore) || 0,
    householdValueScore: Number(opp.householdValueScore) || 0,
    commercialPriority: opp.commercialPriority,
    leadTemperature: opp.leadTemperature,
    consentStatus: opp.consentStatus,
    nextAction: opp.nextAction,
    assignedStatus: opp.assignedStatus || opp.garagePlanStatus || 'unassigned',
    garagePlanStatus: opp.garagePlanStatus || (isGaragePlan ? 'new' : null),
    isGaragePlan,
    notificationStatus: opp.notificationStatus || null,
    customerName: opp.customerName || null,
    customerPhone: opp.customerPhone || null,
    customerEmail: opp.customerEmail || null,
    zip: opp.zip || null,
    vehicleCount: opp.vehicleCount || null,
    sameLocationSameVisit: opp.sameLocationSameVisit === true,
    maintenanceFrequency: opp.maintenanceFrequency || null,
    gpReference: opp.opportunityId
      ? ('GP-' + String(opp.opportunityId).replace(/^opp_?/i, '').slice(-10).toUpperCase())
      : null,
    lostReason: opp.lostReason,
    stage: opp.stage,
    updatedAt: opp.updatedAt,
    createdAt: opp.createdAt,
  };
}

async function loadOpportunities({
  limit = MAX_OPPORTUNITIES, segment, priority,
  budgetMs = OPPORTUNITY_TIME_BUDGET_MS, readConcurrency = OPPORTUNITY_READ_CONCURRENCY, now = Date.now,
} = {}) {
  const started = now();
  const store = await revenueStore.getRevenueStore('opportunities');
  const warnings = [];
  let keys = [];
  try {
    keys = (await revenueStore.blobListKeys(store, { limit: OPPORTUNITY_LIST_CAP }))
      .filter((k) => k.startsWith('opp_'));
  } catch (e) {
    return {
      items: [], warnings: ['opportunities_list_failed'], ms: now() - started,
      coverage: { status: 'unavailable', complete: false, keysListed: 0, read: 0, readFailures: 0, readsSkipped: 0 },
    };
  }
  keys = [...new Set(keys)];
  const listTruncated = keys.length >= OPPORTUNITY_LIST_CAP;

  const { results, skipped } = await mapLimit(keys, readConcurrency,
    (key) => readJsonChecked(store, key), { deadline: started + budgetMs, now });
  const out = [];
  let malformed = 0;
  let readFailures = 0;
  results.forEach((r) => {
    if (!r) return;
    if (!r.ok) {
      if (r.error && r.error.code === 'malformed_json') malformed++;
      else readFailures++;
      return;
    }
    const opp = r.value;
    if (isQaFixtureRecord(opp)) return;
    const safe = sanitizeOpportunityForAdmin(opp);
    if (!safe || !safe.opportunityId) { malformed++; return; }
    if (segment && safe.segment !== segment) return;
    if (priority && safe.commercialPriority !== priority) return;
    out.push(safe);
  });

  if (malformed) warnings.push(`skipped_malformed_opportunities:${malformed}`);
  if (readFailures) warnings.push(`opportunities_read_failed:${readFailures}`);
  if (skipped) warnings.push('opportunities_truncated:time_budget');
  if (listTruncated) warnings.push('opportunities_truncated:list_cap');
  out.sort((a, b) => (b.intentScore || 0) - (a.intentScore || 0));
  const truncated = skipped > 0 || listTruncated || out.length > limit;
  let status = truncated ? 'truncated' : 'complete';
  if (readFailures) status = out.length ? 'partial' : 'unavailable';
  return {
    items: out.slice(0, limit),
    warnings,
    ms: now() - started,
    coverage: {
      status, complete: status === 'complete', keysListed: keys.length, read: results.filter((r) => r && r.ok).length,
      readFailures, readsSkipped: skipped, malformed, listCap: OPPORTUNITY_LIST_CAP, returned: Math.min(out.length, limit), matched: out.length,
    },
  };
}

function isServerConfirmation(ev) {
  return !!(
    ev
    && ev.event === 'booking_confirmed'
    && ev.properties
    && ev.properties.event_origin === 'server_confirm'
  );
}

function countEventsByName(events) {
  return reduceEvents(events).eventCounts;
}

/** Pseudonymous, fixed-length session key. Raw session ids never leave the reducer. */
function sessionKey(id) {
  return crypto.createHash('sha256').update(String(id)).digest('hex').slice(0, 16);
}

function emptyReduced() {
  return {
    eventCounts: {},
    sources: {},
    channels: {},
    categories: {},
    pages: {},
    approvedCents: 0,
    approvedMissing: 0,
    sessions: new Set(),
    v2: {
      stages: Object.fromEntries(CORRECTED_BOOKING_STAGES.map((s) => [s.key, new Set()])),
      vehicleSelections: 0,
      contactSubmissions: 0,
      validationFailures: 0,
      vehicleSessions: new Set(),
      contactSessions: new Set(),
      submittedSessions: new Set(),
    },
  };
}

const inc = (map, k, n = 1) => { map[k] = (map[k] || 0) + n; };

/**
 * One pass over normalized, non-QA events. Everything the funnel view shows is
 * derived from this structure, so the raw path and the daily-aggregate path
 * cannot drift: counts are additive and unique sessions are sets (union).
 */
function reduceEvents(events, acc = emptyReduced()) {
  for (const ev of events || []) {
    if (!ev || !ev.event) continue;
    const p = ev.properties && typeof ev.properties === 'object' ? ev.properties : {};
    // Rows stored before the server marker, including any anonymous POST,
    // stay in the store. They are counted separately and are not confirmations.
    if (ev.event === 'booking_confirmed' && !isServerConfirmation(ev)) inc(acc.eventCounts, 'booking_confirmed_unverified');
    else inc(acc.eventCounts, ev.event);

    inc(acc.sources, p.source || p.utm_source || 'direct');
    inc(acc.channels, p.traffic_type || channelFromLegacy(p));
    inc(acc.categories, p.category || p.vehicle_category || 'unknown');
    inc(acc.pages, p.page_type || p.page || 'unknown');

    if (isServerConfirmation(ev)) {
      // Approved amount captured on server confirmation; not cash received.
      const value = p.estimated_value;
      if (typeof value === 'number' && Number.isFinite(value) && value >= 0) acc.approvedCents += Math.round(value * 100);
      else acc.approvedMissing += 1;
    }

    const anon = String(p.anonymous_session_id || '').trim();
    if (anon) acc.sessions.add(sessionKey(anon));

    if (p.event_definition_version !== BOOKING_EVENT_DEFINITION_VERSION) continue;
    const raw = String(p.booking_session_id || p.anonymous_session_id || '').trim();
    if (!raw) continue;
    const session = sessionKey(raw);
    const v2 = acc.v2;
    if (ev.event === 'booking_stage_viewed' && v2.stages[p.booking_stage]) {
      v2.stages[p.booking_stage].add(session);
    } else if (ev.event === 'booking_vehicle_selected') {
      v2.vehicleSelections += 1;
      v2.vehicleSessions.add(session);
    } else if (ev.event === 'booking_contact_submitted') {
      v2.contactSubmissions += 1;
      v2.contactSessions.add(session);
    } else if (ev.event === 'booking_validation_failed') {
      v2.validationFailures += 1;
    } else if (ev.event === 'booking_submitted') {
      v2.submittedSessions.add(session);
    }
  }
  return acc;
}

function mergeReduced(acc, other) {
  if (!other) return acc;
  for (const field of ['eventCounts', 'sources', 'channels', 'categories', 'pages']) {
    for (const [k, n] of Object.entries(other[field] || {})) inc(acc[field], k, n);
  }
  acc.approvedCents += other.approvedCents || 0;
  acc.approvedMissing += other.approvedMissing || 0;
  for (const s of other.sessions || []) acc.sessions.add(s);
  const a = acc.v2;
  const b = other.v2 || {};
  for (const stage of Object.keys(a.stages)) for (const s of (b.stages && b.stages[stage]) || []) a.stages[stage].add(s);
  a.vehicleSelections += b.vehicleSelections || 0;
  a.contactSubmissions += b.contactSubmissions || 0;
  a.validationFailures += b.validationFailures || 0;
  for (const f of ['vehicleSessions', 'contactSessions', 'submittedSessions']) for (const s of b[f] || []) a[f].add(s);
  return acc;
}

/** JSON form (sets → sorted arrays). Deterministic: same events → byte-identical output. */
function serializeReduced(r) {
  const sortMap = (m) => Object.fromEntries(Object.entries(m).sort(([x], [y]) => (x < y ? -1 : x > y ? 1 : 0)));
  const arr = (s) => [...s].sort();
  return {
    eventCounts: sortMap(r.eventCounts),
    sources: sortMap(r.sources),
    channels: sortMap(r.channels),
    categories: sortMap(r.categories),
    pages: sortMap(r.pages),
    approvedCents: r.approvedCents,
    approvedMissing: r.approvedMissing,
    sessions: arr(r.sessions),
    v2: {
      stages: Object.fromEntries(Object.entries(r.v2.stages).map(([k, s]) => [k, arr(s)])),
      vehicleSelections: r.v2.vehicleSelections,
      contactSubmissions: r.v2.contactSubmissions,
      validationFailures: r.v2.validationFailures,
      vehicleSessions: arr(r.v2.vehicleSessions),
      contactSessions: arr(r.v2.contactSessions),
      submittedSessions: arr(r.v2.submittedSessions),
    },
  };
}

function correctedFromReduced(v2) {
  const stageReaches = Object.fromEntries(CORRECTED_BOOKING_STAGES.map((stage) => [stage.key, v2.stages[stage.key].size]));
  return {
    version: BOOKING_EVENT_DEFINITION_VERSION,
    stageReaches,
    // Stage reach is unique per booking session. Action totals intentionally
    // retain legitimate reselections and corrected contact retries.
    vehicleSelections: v2.vehicleSelections,
    vehicleSelectionSessions: v2.vehicleSessions.size,
    contactSubmissions: v2.contactSubmissions,
    contactSubmissionSessions: v2.contactSessions.size,
    validationFailures: v2.validationFailures,
    bookingSubmissions: v2.submittedSessions.size,
    steps: CORRECTED_BOOKING_STAGES.map((stage) => ({ step: stage.key, label: stage.label, count: stageReaches[stage.key] })),
  };
}

function approvedRevenueAtConfirmation(events) {
  const r = reduceEvents(events);
  return { amount: r.approvedCents / 100, missingAmount: r.approvedMissing };
}

function buildFunnel(eventCounts) {
  return FUNNEL_STEPS.map((step) => {
    const aliases = EVENT_ALIASES[step.key] || [step.key];
    const count = aliases.reduce((sum, name) => sum + (eventCounts[name] || 0), 0);
    return { step: step.key, label: step.label, count };
  });
}

function buildCorrectedBookingFunnel(events = []) {
  return correctedFromReduced(reduceEvents(events).v2);
}

function channelFromLegacy(p) {
  const medium = String(p.utm_medium || '').toLowerCase();
  if (medium === 'cpc' || medium === 'ppc' || medium === 'paid' || medium === 'paid_social') return 'paid';
  if (medium === 'organic') return 'organic';
  if (p.referrer_domain || p.utm_source || p.utm_campaign) return 'referral';
  return 'direct';
}

function breakdownsFromReduced(r, { tieBreakByName = false } = {}) {
  const toSorted = (map) => Object.entries(map)
    .map(([name, count]) => ({ name, count }))
    // Raw path keeps first-seen order for ties (unchanged); merged aggregates
    // have no first-seen order, so ties are ordered by name there.
    .sort((a, b) => b.count - a.count || (tieBreakByName ? (a.name < b.name ? -1 : a.name > b.name ? 1 : 0) : 0))
    .slice(0, 25);
  return { sources: toSorted(r.sources), channels: toSorted(r.channels), categories: toSorted(r.categories), pages: toSorted(r.pages) };
}

function buildBreakdowns(events) {
  return breakdownsFromReduced(reduceEvents(events));
}

function buildSummaryFromReduced(r, opportunities = []) {
  const eventCounts = r.eventCounts;
  const pipelineValue = opportunities.reduce((s, o) => s + (Number(o.estimatedValue) || 0), 0);
  const ticketCount = opportunities.filter((o) => o.estimatedValue > 0).length;
  const avgTicket = ticketCount ? Math.round((pipelineValue / ticketCount) * 100) / 100 : 0;
  const corrected = correctedFromReduced(r.v2);

  return {
    sessions: eventCounts.session_started || eventCounts.page_view || 0,
    // Distinct anonymous sessions across the whole range (a session seen on
    // two days counts once).
    uniqueSessions: r.sessions.size,
    servicePageViews: eventCounts.service_page_view || eventCounts.page_view || 0,
    packageSelections: (eventCounts.package_selected || 0) + (eventCounts.package_viewed || 0),
    bookingStarts: eventCounts.booking_started || 0,
    contactCaptures: corrected.contactSubmissions,
    contactSubmissions: corrected.contactSubmissions,
    contactSubmissionSessions: corrected.contactSubmissionSessions,
    vehicleSelections: corrected.vehicleSelections,
    vehicleSelectionSessions: corrected.vehicleSelectionSessions,
    validationFailures: corrected.validationFailures,
    // booking_submitted already represented a durable successful request before
    // the stage-definition correction, so its historical total stays reliable.
    bookingSubmissions: eventCounts.booking_submitted || 0,
    bookingSubmissionsV2: corrected.bookingSubmissions,
    stageReaches: corrected.stageReaches,
    bookingEventDefinitionVersion: corrected.version,
    historicalBookingMetrics: {
      reliability: 'unreliable',
      reason: 'legacy_stage_events_were_mapped_to_navigation',
      contactCaptures: (eventCounts.contact_captured || 0) + (eventCounts.lead_created || 0),
      paymentStepReaches: eventCounts.payment_step_reached || eventCounts.payment_step_viewed || 0,
    },
    garagePlanRequests: (eventCounts.garage_plan_completed || 0) + (eventCounts.garage_plan_started || 0),
    confirmedBookings: eventCounts.booking_confirmed || 0,
    approvedRevenueAtConfirmation: r.approvedCents / 100,
    approvedRevenueMissingAmount: r.approvedMissing,
    completedServices: eventCounts.service_completed || 0,
    estimatedPipelineValue: pipelineValue,
    averageEstimatedTicket: avgTicket,
    opportunityCount: opportunities.length,
    hubspotEnabled: hubspotEnabled(),
    stages: PIPELINE_STAGES,
    lostReasons: LOST_REASONS,
    eventCounts,
  };
}

function buildSummary(eventCounts, opportunities, events = []) {
  const r = reduceEvents(events);
  r.eventCounts = eventCounts;
  return buildSummaryFromReduced(r, opportunities);
}

function buildPriorityQueue(opportunities) {
  const items = opportunities.filter((o) => {
    if (o.stage === 'Lost' || o.stage === 'Confirmed' || o.garagePlanStatus === 'won' || o.garagePlanStatus === 'lost') {
      return false;
    }
    if (o.garagePlanStatus === 'converted_to_booking') return false;
    return (
      o.commercialPriority === 'immediate_follow_up'
      || o.commercialPriority === 'priority'
      || o.commercialPriority === 'scheduled'
      || o.commercialPriority === 'high_value'
      || (o.intentScore >= 40)
      || o.leadTemperature === 'hot'
      || o.segment === SEGMENTS.SPECIALTY_ASSET_OWNER
      || o.segment === SEGMENTS.RETURNING_CUSTOMER
      || o.segment === SEGMENTS.RECURRING_MAINTENANCE_PROSPECT
      || o.segment === SEGMENTS.MULTI_VEHICLE_HOUSEHOLD
      || o.isGaragePlan
      || o.notificationStatus === 'failed'
      || ['2', '3-4', '5-6'].includes(o.vehicleCountBand)
      || (o.lastBookingStep && Number(o.lastBookingStep) >= 4 && o.stage !== 'Booking Requested')
    );
  });

  return items
    .sort((a, b) => (b.intentScore || 0) - (a.intentScore || 0))
    .slice(0, MAX_PRIORITY)
    .map((o) => ({
      ...o,
      attentionReason: o.notificationStatus === 'failed' ? 'failed_customer_notification'
        : o.isGaragePlan ? 'garage_plan_request'
        : (o.lastBookingStep && Number(o.lastBookingStep) >= 4 ? 'payment_step_abandonment' : 'high_intent_lead'),
    }));
}

function garagePlanOpportunities(opportunities) {
  return opportunities
    .filter((o) => o.isGaragePlan && o.garagePlanStatus !== 'converted_to_booking' && o.garagePlanStatus !== 'won')
    .slice(0, MAX_PRIORITY);
}

const OPPORTUNITY_SUMMARY_FIELDS = ['estimatedPipelineValue', 'averageEstimatedTicket', 'opportunityCount'];

async function loadEventsSafe(range) {
  try {
    return await loadEventsInRange(range);
  } catch (e) {
    return { events: [], warnings: ['events_unavailable'], coverage: { status: 'unavailable', complete: false }, ms: 0 };
  }
}

async function loadOpportunitiesSafe(query) {
  try {
    return await loadOpportunities({ limit: MAX_OPPORTUNITIES, segment: query.segment, priority: query.priority });
  } catch (e) {
    return { items: [], warnings: ['opportunities_unavailable'], coverage: { status: 'unavailable', complete: false }, ms: 0 };
  }
}

function funnelPayload(range, eventResult) {
  // eventResult carries either raw events or an already-reduced structure
  // (daily aggregates); both go through the same builders.
  const reduced = eventResult.reduced || reduceEvents(eventResult.events);
  const eventCounts = reduced.eventCounts;
  const summary = buildSummaryFromReduced(reduced, []);
  for (const k of OPPORTUNITY_SUMMARY_FIELDS) delete summary[k];
  const breakdowns = breakdownsFromReduced(reduced, { tieBreakByName: !!eventResult.reduced });
  // Incomplete coverage: every count is a lower bound and must not be shown,
  // or turned into a rate, as if it were complete.
  const lowerBound = !(eventResult.coverage && eventResult.coverage.complete);
  summary.lowerBound = lowerBound;
  const mark = (rows) => (lowerBound ? rows.map((r) => ({ ...r, lowerBound: true })) : rows);
  return {
    range: { from: range.from, to: range.to },
    summary,
    reliability: { complete: !lowerBound, lowerBound, status: eventResult.coverage ? eventResult.coverage.status : 'unavailable' },
    // Operational lifecycle funnel stays stable; the corrected booking-stage
    // funnel is separate and versioned.
    funnel: mark(buildFunnel(eventCounts)),
    bookingFunnelV2: mark(correctedFromReduced(reduced.v2).steps),
    analyticsDefinition: {
      version: BOOKING_EVENT_DEFINITION_VERSION,
      corrected: true,
      historicalReliability: 'legacy contact and navigation-derived booking-stage metrics are unreliable; submitted, confirmed and completed lifecycle events remain reliable',
    },
    sources: breakdowns.sources,
    channels: breakdowns.channels,
    categories: breakdowns.categories,
    pages: breakdowns.pages,
    eventCounts,
    coverage: { events: eventResult.coverage },
  };
}

function queuePayload(query, oppResult) {
  const opportunities = oppResult.items;
  const pipelineValue = opportunities.reduce((s, o) => s + (Number(o.estimatedValue) || 0), 0);
  const ticketCount = opportunities.filter((o) => o.estimatedValue > 0).length;
  const lowerBound = !(oppResult.coverage && oppResult.coverage.complete);
  return {
    pipeline: {
      estimatedPipelineValue: pipelineValue,
      // An average over a partial set is not reported as if it were complete.
      averageEstimatedTicket: lowerBound ? null : (ticketCount ? Math.round((pipelineValue / ticketCount) * 100) / 100 : 0),
      opportunityCount: opportunities.length,
      lowerBound,
    },
    priorityQueue: buildPriorityQueue(opportunities),
    garagePlanOpportunities: garagePlanOpportunities(opportunities),
    opportunities: opportunities.slice(0, Number(query.limit) || 50),
    coverage: { opportunities: oppResult.coverage },
  };
}

/** Commercial funnel only (events). No opportunity records, no customer PII. */
async function buildRevopsFunnel(query = {}, deps = {}) {
  const range = parseDateRange(query);
  const aggregates = deps.aggregates || require('./revops-daily-aggregates');
  const mode = aggregates.aggregateMode(deps.env || process.env);
  const eventResult = mode === 'off' ? await loadEventsSafe(range) : await aggregates.loadReducedRangeSafe(range, { mode });
  return safeRecord({
    ok: true, view: 'funnel', generatedAt: new Date().toISOString(),
    ...funnelPayload(range, eventResult),
    warnings: eventResult.warnings || [],
    timings: { eventsMs: eventResult.ms },
  });
}

/** Opportunity queue only (admin PII as before). No event scan. */
async function buildRevopsQueue(query = {}) {
  const oppResult = await loadOpportunitiesSafe(query);
  return safeRecord({
    ok: true, view: 'queue', generatedAt: new Date().toISOString(),
    ...queuePayload(query, oppResult),
    warnings: oppResult.warnings || [],
    timings: { opportunitiesMs: oppResult.ms },
  });
}

/** Legacy combined view: both loads run in parallel; same response shape as before plus coverage/timings. */
async function buildRevopsDashboard(query = {}) {
  const range = parseDateRange(query);
  const [eventResult, oppResult] = await Promise.all([loadEventsSafe(range), loadOpportunitiesSafe(query)]);
  const funnel = funnelPayload(range, eventResult);
  const queue = queuePayload(query, oppResult);
  const { lowerBound: pipelineLowerBound, ...pipeline } = queue.pipeline;
  const summary = { ...funnel.summary, ...pipeline, pipelineLowerBound };
  return safeRecord({
    ok: true,
    generatedAt: new Date().toISOString(),
    range: funnel.range,
    summary,
    funnel: funnel.funnel,
    bookingFunnelV2: funnel.bookingFunnelV2,
    analyticsDefinition: funnel.analyticsDefinition,
    reliability: funnel.reliability,
    sources: funnel.sources,
    channels: funnel.channels,
    categories: funnel.categories,
    pages: funnel.pages,
    priorityQueue: queue.priorityQueue,
    garagePlanOpportunities: queue.garagePlanOpportunities,
    opportunities: queue.opportunities,
    coverage: { events: eventResult.coverage, opportunities: oppResult.coverage },
    timings: { eventsMs: eventResult.ms, opportunitiesMs: oppResult.ms },
    warnings: [...(eventResult.warnings || []), ...(oppResult.warnings || [])],
    // Legacy fields for existing UI paths
    eventCounts: summary.eventCounts,
    estimatedPipelineValue: summary.estimatedPipelineValue,
    opportunityCount: summary.opportunityCount,
    hubspotEnabled: summary.hubspotEnabled,
    stages: summary.stages,
    lostReasons: summary.lostReasons,
  });
}

const BOOKING_REF_RE = /^CD1-[A-Za-z0-9-]{4,64}$/;
const ATTRIBUTION_SCAN_LIMIT = 2000;

function normalizeBookingReference(value) {
  const ref = String(value || '').trim().toUpperCase();
  if (!BOOKING_REF_RE.test(ref)) return '';
  return ref;
}

function projectBookingAttribution(record) {
  const p = record && record.properties && typeof record.properties === 'object' ? record.properties : {};
  const pick = (key) => {
    const value = p[key];
    if (value == null || value === '') return null;
    if (typeof value === 'number') return Number.isFinite(value) ? value : null;
    if (typeof value === 'boolean') return value;
    return String(value).slice(0, 256);
  };
  return {
    bookingId: pick('booking_reference'),
    channel: pick('traffic_type'),
    source: pick('utm_source'),
    medium: pick('utm_medium'),
    campaign: pick('utm_campaign'),
    content: pick('utm_content'),
    term: pick('utm_term'),
    landingPage: pick('landing_page'),
    lastLandingPage: pick('last_landing_page'),
    referrer: pick('referrer_domain'),
    lastReferrer: pick('last_referrer_domain'),
    firstSeenAt: pick('first_seen_at'),
    requestedAt: pick('timestamp') || (record && (record.receivedAt || record.at)) || null,
    firstTouch: {
      source: pick('first_utm_source'),
      medium: pick('first_utm_medium'),
      campaign: pick('first_utm_campaign'),
      content: pick('first_utm_content'),
      term: pick('first_utm_term'),
      landingPage: pick('landing_page'),
    },
  };
}

async function findBookingAttribution(bookingReference, query = {}, deps = {}) {
  const bookingId = normalizeBookingReference(bookingReference);
  if (!bookingId) return { ok: false, error: 'invalid_booking_reference' };

  const range = parseDateRange(query);
  const days = dayKeysBetween(range.fromDay, range.toDay);
  let store = null;
  if (typeof deps.listKeys !== 'function' || typeof deps.getJson !== 'function') {
    store = await revenueStore.getRevenueStore('events');
  }
  const listKeys = deps.listKeys || ((day) => revenueStore.blobListKeys(store, {
    prefix: `${day}/`,
    limit: 500,
  }));
  const getJson = deps.getJson || ((key) => revenueStore.blobGetJson(store, key));

  let scanned = 0;
  const warnings = [];
  for (const day of days) {
    if (scanned >= ATTRIBUTION_SCAN_LIMIT) {
      warnings.push('scan_limit');
      break;
    }
    let keys = [];
    try {
      keys = await listKeys(day);
    } catch {
      warnings.push(`events_list_failed:${day}`);
      continue;
    }
    for (const key of keys || []) {
      if (scanned >= ATTRIBUTION_SCAN_LIMIT) {
        warnings.push('scan_limit');
        break;
      }
      scanned += 1;
      let raw = null;
      try {
        raw = await getJson(key);
      } catch {
        warnings.push('events_read_failed');
        continue;
      }
      const norm = normalizeEvent(raw, key);
      if (!norm || norm.event !== 'booking_submitted') continue;
      const ref = normalizeBookingReference(norm.properties && norm.properties.booking_reference);
      if (!ref || ref !== bookingId) continue;
      const attribution = projectBookingAttribution(norm);
      attribution.bookingId = bookingId;
      return {
        ok: true,
        found: true,
        bookingId,
        scanned,
        window: { from: range.from, to: range.to },
        attribution,
      };
    }
  }

  return {
    ok: true,
    found: false,
    bookingId,
    reason: warnings.includes('scan_limit') ? 'scan_limit' : 'no_matching_event',
    scanned,
    window: { from: range.from, to: range.to },
    warnings,
  };
}

function newRequestId() {
  return `revops_${crypto.randomBytes(6).toString('hex')}`;
}

module.exports = {
  DEFAULT_RANGE_DAYS,
  MAX_RANGE_DAYS,
  GARAGE_PLAN_STATUSES,
  parseDateRange,
  blobListKeys,
  loadEventsInRange,
  findBookingAttribution,
  projectBookingAttribution,
  loadOpportunities,
  buildRevopsDashboard,
  buildRevopsFunnel,
  buildRevopsQueue,
  isQaTrafficEvent,
  isQaFixtureRecord,
  normalizeEvent,
  readJsonChecked,
  dayKeysBetween,
  reduceEvents,
  mergeReduced,
  emptyReduced,
  serializeReduced,
  sessionKey,
  funnelPayload,
  mapLimit,
  LIST_CONCURRENCY,
  EVENT_READ_CONCURRENCY,
  DAY_LIST_CAP,
  MAX_EVENTS,
  buildCorrectedBookingFunnel,
  sanitizeOpportunityForAdmin,
  buildPriorityQueue,
  newRequestId,
};
