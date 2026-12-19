# Feature map: Marketing & Revenue Intelligence, Phase 1 (RevOps load and coverage)

State: deployed 2026-12-19: #498 squash `61ba1764`, deploy `6b26213a` (rollback `6b26073d`). No flag, no new tracker, no consent change, no paid service.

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

## Production results (2026-12-19, authenticated admin session)

- **Latency:** 20 sequential tab loads (funnel and queue in parallel). Tab p50 3.6 s, p95 3.9 s, max 4.2 s. Server event phase p50 3.4 s, p95 3.6 s. Queue p50 0.16 s (p95 3.6 s, cold start). The legacy `dashboard` view answers in 3.4 s. Before: 29.3 s.
- **Coverage, 2026-11-19 to 2026-12-19:** complete. 1,037 keys, 1,035 events counted, 2 QA excluded, 0 read failures. The old code stopped at 500.
- **Privacy and auth:** no customer fields in the funnel payload. All three views return 401 without a session.
- **Tab:** loads with no error and shows "Funnel data complete for 2026-11-19 to 2026-12-19 (2 internal QA events excluded)".

### Funnel by period (internal events; consent-gated except submit/confirm)

| Period | Events | Sessions | Booking starts | Legacy step views | Submitted | Confirmed (approved value) | Paid-channel events |
|---|---|---|---|---|---|---|---|
| 11-19 → 11-30 | 765 | 291 | 41 | 144 | 2 | 2 ($515) | 177 |
| 12-01 → 12-07 | 125 | 48 | 7 | 17 | 0 | 0 | 20 |
| 12-08 → 12-13 | 137 | 39 | 6 | 38 | 0 | 0 | 5 |
| 12-14 → 12-19 | 8 (+2 QA) | 3 | 1 | 1 | 0 | 0 | 1 |

### v2 reassessment since 2026-12-14 (QA excluded)

- Coverage is complete. Every v2 stage count is 0, and so are `booking_vehicle_selected`, `booking_contact_submitted` and `booking_submitted` (v2).
- The v2 definition only exists since #478 (2026-12-14), so earlier zeros are expected. Since then there has been 1 consented booking start.
- **Verdict: inconclusive, not enough consented sessions** (n = 1). This is not evidence of a v2 defect.
- Reassess once there are at least 30 consented booking starts.

### Comparison with GA4 and internal attribution (2026-12-14 → 12-19)

| Source | Value |
|---|---|
| Google Ads | 24 clicks on 12-14 → 12-18, then both campaigns paused 12-18 |
| GA4 (consent-gated) | 1 session (12-14 → 12-18) |
| Internal events (consent-gated) | 3 sessions, 1 paid-channel event |
| Attribution ledger | 0 requests, 0 confirmed |
| CRM | 0 leads |

- GA4 and the internal events agree. Both consent-gated sources fell at the same time, from ~5–7 sessions/day before 12-14 to ~0.5/day.
- Submit and confirm events do not need consent, and they show no activity since 11-30. So there is **no lost revenue hidden by the collection drop**.

### Verifiable abandonment and opportunities

- **Start → submit, 30 days:** 55 booking starts, 2 submitted. 53 sessions abandoned after starting, and that is the only stage drop measurable with reliable events. Legacy step and contact events exist but are marked unreliable.
- **Per-stage abandonment:** not measurable until v2 has volume.
- **Queue:** 4 opportunities, all Garage Plan "new" from July/August 2026, $0 value. Two are `release_gate_preview` test records. No live commercial follow-up is pending.
- **Opportunities to act on:** recover start→submit abandonment (53 sessions in 30 days, all before the collection drop); restore traffic first (ads paused, organic plan in progress).

## Phase 1 close-out (2026-12-19)

### End-to-end v2 validation (production, isolated browser)

- Isolated browser with no cookies, landing on `/?utm_source=cd1_qa_audit&utm_medium=qa_internal&utm_campaign=mri_v2_e2e_dec19`. Consent given explicitly as "Analytics only" (marketing off).
- Walked category → vehicle → package → info → review with fictional contact data and stopped at review. Nothing was submitted: there were 0 calls to `submit-booking`, `create-setup-intent` or `submit-inquiry`. No draft, lead or booking was created.
- **Emission:** 11 `revenue-event` POSTs, all returning 200.
- **Storage:** 11 records under `revenue-events/2026-12-19/`, all tagged with the QA UTMs. Nine of them carry `booking_session_id` and `event_definition_version = booking-funnel-v2-2026-12-13`:
  - `booking_started`, `package_selected`, `booking_vehicle_selected`, `booking_contact_submitted`;
  - `booking_stage_viewed` × 5 (category, vehicle, package, info, review).
- **Privacy:** none of the typed name, phone, email or address appears in any stored record.
- **Classification and exclusion:** run against these records, the production module (`3adbf6b0`) counts 0 at every v2 stage and 0 starts, because every record is QA. As a control, the same records with the UTMs removed count 1 at each of the 5 stages and 2 starts. The v2 classifier works and QA is excluded from commercial indicators.
- **Authenticated admin confirmation (after re-login):** `view=funnel` returned `complete` for 2026-11-19 → 2026-12-19, with 1,047 keys, 1,035 counted, `qaExcluded` 12 and 0 read failures. Every v2 stage is still 0, so the QA session is not in the commercial figures.
- **Edge case seen:** the first call after login took 4.05 s, stopped at the 4 s budget, and returned `truncated` with `lowerBound` set on every figure. That is the intended label, not a wrong total. The next calls were complete in about 3.9 s. Event volume (~1,050/30 days) is now close to the 4 s budget, so Phase 2 daily aggregates are the fix before volume grows.
- **Known gaps:**
  - `booking_step` numbers are internal panel numbers. The UI shows Vehicle as step 2, while the event records step 3. Stage names are correct; use `booking_stage`, not `booking_step`.
  - QA sessions are classified `traffic_type: referral`.
  - GA4 also receives QA sessions when analytics consent is given. GA4 has no exclusion for `cd1_qa_audit` (a configuration change, not made).

### Consent-gated collection since 2026-12-14: findings

- **No code or consent change explains a break on 12-14.**
  - `consent-manager.js` was last changed 2026-12-03 and `revenue-event.js` 2026-12-09.
  - #478 changed `revenue-events.js` only in three ways: it allow-listed the v2 events, and it stopped a duplicate GA4 page view and a duplicate internal `page_view` inside the embedded booking frame (`?embed=1`). The parent page still counts the visit.
  - Today's end-to-end run proves the pipeline works after consent.
- **The baseline was already small and uneven.** Stored events per day, 12-07 → 12-19: 2, 3, 27, 1, 35, 1, 70, 6, 1, 0, 0, 0, 13 (12-19 is QA).
  - The large days are 1–2 long sessions each. For example, 12-13 is 67 events from one direct desktop session.
  - Consented paid sessions were about 1 per active day (12-11: 1, 12-13: 2, 12-14: 1). "~5–7 sessions/day" described late November, when campaigns ran at volume.
- **What changed after 12-14** is the absence of long direct sessions, plus zero consented paid sessions on 12-15 → 12-17 while Ads still delivered clicks. That is consistent with low traffic multiplied by the analytics opt-in rate. It is not a collection fault.
- **Limit:** there is no consent-free visit counter, so traffic volume cannot be separated from the opt-in rate with first-party data. GSC daily clicks (consent-free, organic only) and Ads daily clicks are the independent references. Re-read them when the reporting quota resets; the connector resets 2026-12-25.

## Phase 2 plan: unified channels, funnel and revenue panel (proposal, not authorized)

**Goal:** one admin view answers, per channel and per period:

> spend → clicks → visits → booking starts → requests → confirmed → paid revenue

Each figure shows its coverage, and a figure is shown as complete only when its source is complete.

| # | Workstream | Source | Notes |
|---|---|---|---|
| 1 | Channel spend and clicks | Google Ads daily (manual CSV or API read), GSC daily clicks | Read-only import into a daily aggregate. No new tracker, no paid service. |
| 2 | Consented behaviour | Existing `revenue-events` (v2 funnel) | Reuse Phase 1 loaders. Aggregates per day by channel and stage; raw events kept. |
| 3 | Requests and bookings | Booking records / ledger (consent-independent) | Joined by booking reference and stored attribution (CAPTURE already on). |
| 4 | Paid revenue | Payments ledger | Confirmed and paid only. No estimates presented as revenue. |
| 5 | Coverage model | Per source | `complete / partial / unavailable`. The ratio of consented to independent visits is shown as an opt-in estimate, never used to scale numbers up. |
| 6 | QA and test hygiene | UTMs plus fixture rules | Extend the exclusion to the `release_gate_preview` records at read time (no data mutation); add the GA4 QA filter after owner approval. |

**Milestones:**

| Milestone | Scope |
|---|---|
| P2.1 | Daily aggregate store and backfill-free forward aggregation, behind a flag, with the read-only panel. |
| P2.2 | Ads and GSC daily import, by manual upload first. |
| P2.3 | Revenue join and channel ROAS, with lower-bound labelling. |
| P2.4 | Reassess v2 at ≥ 30 consented starts. |

**Decisions needed from the owner:**

- whether an anonymous, cookieless, consent-free daily visit counter is acceptable under the privacy policy;
- whether to apply the GA4 QA filter;
- the Ads data source (manual CSV vs API).

**Exit criteria:**

- p95 < 5 s for the panel;
- figures reconcile with the ledger;
- QA excluded and shown;
- no figure shown as complete when its source is partial.
