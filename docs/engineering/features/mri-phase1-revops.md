# Feature map: Marketing & Revenue Intelligence, Phase 1 (RevOps load and coverage)

State: implemented (draft PR, branch `fix/revops-dashboard-phase1`). Not merged, not deployed. No flag, no new tracker, no consent change, no paid service.

| Section | Content |
|---|---|
| Entry points | `revenue-admin` GET `view=funnel` (events only), `view=queue` (opportunities only), `view=dashboard` (legacy combined, both halves in parallel). Admin tab `admin-ops.html` → Revenue Ops now calls `funnel` and `queue` separately. |
| Dependencies | Netlify Blobs stores `revenue-events` (`YYYY-MM-DD/<eventId>`) and `revenue-opportunities` (`opp_*`). |
| Data ownership | Read-only. Raw events and opportunities are unchanged; nothing is written. |
| Parameters | `MAX_EVENTS` 2000, `EVENT_READ_CONCURRENCY` 16, `OPPORTUNITY_READ_CONCURRENCY` 8, `LIST_CONCURRENCY` 6, `EVENT_TIME_BUDGET_MS` 4000, `OPPORTUNITY_TIME_BUDGET_MS` 3000, `OPPORTUNITY_LIST_CAP` 600, `DAY_LIST_CAP` 2000. Function and client timeouts are unchanged (client abort `SOURCE_FETCH_TIMEOUT_MS` 10 s). |
| Flags | None. |
| Business rules | Unread data is never shown as zero. Internal QA traffic (`utm_source=cd1_qa_audit` or `utm_medium=qa_internal`, current or first touch) is excluded from totals and counted in `coverage.events.qaExcluded`. |
| Tests | `tests/revops-phase1-coverage.test.js` (>500 events, cap, time budget, read and list failures, unavailable, bounded concurrency, no redundant reads, QA exclusion, PII-free funnel, queue ordering, legacy shape, admin-only views, latency); `tests/ai-search-card-loading.test.js` (tab loads funnel and queue independently). Run with `node --require ./tests/support/test-isolation.cjs --test <files>`. |
| Failure handling | A failed read counts in `readFailures` → `status: partial` (or `unavailable` when nothing could be read). A failed day listing is named in `listFailedDays`. Malformed JSON counts separately. A funnel failure does not block the queue, and the reverse. |
| Known limitations | With more than ~1,200 events in the window (at ~40 ms per Blob read), the time budget truncates the oldest days, and the response says so (`truncatedBy: time_budget`, `coveredFromDay`). Truncated or partial data: every count carries `lowerBound: true`, the tab shows "≥ n", and the average ticket is withheld (null, "—"). |
| Load / saturation | The tab issues funnel + queue in parallel. Measured peak: 24 concurrent Blob reads (16 + 8) plus ≤6 listings per tab load. `revopsInflight` reuses a running load, so focus and visibility refreshes never stack. Before, there was 1 serial request of ~730 calls lasting ~29 s. |
| Next steps | 1) Owner review, merge and deploy. 2) Reassess v2 (below). 3) Daily aggregates only if real volume makes `truncated` common (design below). |

## What changed and why

Before: about 730 sequential Blob calls (30 day listings, ≤500 event reads, ≤600 listed opportunities read one by one until 200 were accepted). Production took 29.3 s on 2026-12-18, so the admin tab aborted at 10 s. Reads beyond 500 events stopped **without any warning**. Days were already read newest-first, but the day cut by the cap was an arbitrary subset (event ids are random), and older days silently counted zero.

After:
- Days are listed newest-first, in small parallel batches, until the cap is reached.
- Keys are de-duplicated and read once, with at most 16 event reads in flight, inside the time budget.
- `coverage.events` reports: `status` (`complete` / `truncated` / `partial` / `unavailable`), `truncatedBy`, `coveredFromDay`–`coveredToDay` (the unbroken run of complete days from the newest), `partialDay`, `daysNotRead`, `listFailedDays`, `readFailures`, `readsSkipped`, `malformed`, `qaExcluded` and `cap`.
- The admin tab shows that line above the stats, in red when the data is not complete, and "—" instead of 0 when it is unavailable.
- Opportunities: every listed key is read in parallel, then sorted by intent, so the top items are no longer limited to the first 200 keys. `coverage.opportunities` reports the same way.
- `timings` gives the per-half milliseconds.

## Benchmark (simulated Blob latency 40 ms per call, calibrated on the 29.3 s production measurement)

| Events / opportunities | Before (`dashboard`) | After (`dashboard`) | After (`funnel`) | After (`queue`) |
|---|---|---|---|---|
| 300 / 50 | 19.1 s | 1.3 s, complete | 1.2 s | 0.4 s |
| 500 / 200 | 36.5 s | 1.9 s, complete | 1.9 s | 1.3 s |
| 1,200 / 200 | 35.6 s, **500 counted silently** | 4.0 s, 1,200 counted, complete | 4.0 s | 1.3 s |
| 2,000 / 600 | 35.4 s, **500 counted silently** | 4.0 s, 1,216 counted, truncated (`time_budget`) and declared as lower bounds | 4.0 s | 3.0 s |

The target is p95 < 5 s. Production p95 must be confirmed after deploy from `timings` (5 loads of the tab).

## Daily aggregates: evaluated, not implemented

A reusable rollup per completed UTC day (`rollups/v1/YYYY-MM-DD`: counts by event, channel, source, category, page and v2 stage, with `eventsRead`, `qaExcluded` and `sourceKeyCount` for verification) would make any window O(days) instead of O(events).
- Raw events stay authoritative and untouched. A rollup is rebuilt whenever its `sourceKeyCount` differs from a fresh listing.
- It should be written by a scheduled function (or an explicit admin action), never as a side effect of an admin GET.
- Not done now: at current volume (one page of events per day), Phase 1 reads 30 days completely in ~1–3 s. Rollups add a write path and a reconciliation duty without improving accuracy.
- Revisit if `coverage.events.status = truncated` appears on normal 30-day loads.

## v2 funnel reassessment since 2026-12-14 (after deploy)

Run from the admin page console (owner session; read-only):

```js
const h = { 'x-admin-key': CD1AdminSession.getToken() };
const r = await fetch('/.netlify/functions/revenue-admin?view=funnel&from=2026-12-14T00:00:00Z', { headers: h }).then((x) => x.json());
({ coverage: r.coverage.events, stages: r.summary.stageReaches, v2: r.bookingFunnelV2, submitted: r.summary.bookingSubmissions, submittedV2: r.summary.bookingSubmissionsV2, sessions: r.summary.sessions, timings: r.timings });
```

Accept the numbers only when `coverage.events.status === 'complete'` and `coveredFromDay === '2026-12-14'`. `qaExcluded` shows the internal test events removed (the 2026-12-19 GA4 diagnostics are tagged `cd1_qa_audit` / `qa_internal`).

Compare with:
- the ledger (`admin-ads-attribution` requested / confirmed: 0 since 12-14);
- the CRM (0 leads);
- GA4 (1 session 14–18/12).

v2 events need Analytics consent, so a v2 count of 0 next to a non-zero `booking_submitted` would point to consent, not to tracking. Nothing in this procedure changes consent or adds tracking.
