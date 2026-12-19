# Feature map: MRI Phase 2: Revenue Ops daily aggregates

State: implemented (draft PR), not merged, not deployed. Flag `REVOPS_DAILY_AGGREGATES` absent = `off`: production behaviour is the Phase 1 raw path. No backfill has been run.

| Section | Content |
|---|---|
| Entry points | `revenue-admin` `view=funnel` (uses aggregates when the flag is `read`/`write`); `view=aggregate-status[&reconcileDay=YYYY-MM-DD]` (read-only freshness map and one-day reconciliation); POST `action=rebuild_daily_aggregates {from,to}` (refused with 409 unless `write`; audited) |
| Dependencies | `netlify/lib/revops-daily-aggregates.js`; reducer in `netlify/lib/revops-dashboard.js` (`reduceEvents`, `mergeReduced`, `serializeReduced`) |
| Data ownership | Reads `revenue-events` (authoritative, never written). Writes `revenue-aggregates`, key `daily/v1/<UTC day>` (derived; safe to delete; rebuilt from raw) |
| Parameters | Time budget 1.5 s; raw-read cap 2,000 per request; reads: lists 6, aggregate gets 8, event gets 16 in flight; per-day listing cap 2,000 keys (a day at the cap is declared `events_day_overflow`, never trusted); admin rebuild budget 20 s per call |
| Flags | `REVOPS_DAILY_AGGREGATES`: `off` (default; Phase 1 path, aggregates store untouched) / `read` (uses aggregates that match the raw key list, reads only what they lack, never writes) / `write` (same, and persists refreshed days) |
| Tests | `tests/revops-daily-aggregates.test.js` (16), plus the Phase 1 suites. Benchmark: `node --require ./tests/support/test-isolation.cjs scripts/bench-revops-aggregates.js [latencyMs]` (in-memory, disposable) |

## Design

**One reducer for both paths.** Every figure in the funnel view comes from `reduceEvents()`. The raw path reduces all events at once; the aggregate path merges per-day reduced summaries. Additive counters are summed and unique sessions are set unions, so the two paths cannot drift. A test asserts payload equality across `off`, `write` and `read`.

**Aggregate record:**

| Field | Meaning |
|---|---|
| `schema` | `revops-daily-v1` |
| `day` | The UTC receive-day |
| `source.keyCount`, `source.digest` | Count and SHA-256 of the sorted raw key list |
| `ids` | The event ids included |
| `counters` | Read / counted / malformed / QA excluded |
| `reduced` | Event counts, full breakdown maps, approved cents, pseudonymous session keys (16 hex), v2 stage and action session sets |

**Freshness on every read.** The day's raw keys are listed and compared with `ids`:

| Comparison | State | Action |
|---|---|---|
| Identical | `fresh` | No event reads |
| Raw is a strict superset | `delta` (late or new events) | Read only the new ids |
| Ids vanished, or the schema or day is wrong | `stale` | Full raw read of the day; the aggregate is never trusted |
| No aggregate | `missing` | Full raw read |

The current day is handled the same way, so in `write` mode each request reads only the events received since the last request.

**Guarantees:**
- **Raw data preserved:** nothing writes to `revenue-events`, and a test asserts it.
- **Dedup:** the write path already pins one key per event id (idempotency reservation with `onlyIfNew`), so a retry can never land on two days. Inside an aggregate, ids are a set.
- **Consent:** only stored, already consent-gated events are summarized, and nothing new is collected.
- **QA:** fixtures and `cd1_qa_audit` / `qa_internal` traffic are excluded before reduction, and the QA session keys never enter the aggregate. Tested.
- **Unique sessions across days:** sessions are unioned as pseudonymous keys. The new summary field `uniqueSessions` counts a session seen on several days once; v2 stage reach counts once per booking session across days. Tested.
- **Late events and safe reprocessing:** late events are handled as a delta. Content is a pure function of the key list, so repeated or concurrent rebuilds converge to byte-identical records (tested). A read failure or time cut is never persisted, and the result is a declared lower bound.
- **Concurrency:** writes are last-writer-wins with content that is a pure function of the key list. Two concurrent requests converge. An older record written after a newer one is detected as `delta` on the next read and costs one extra read; it is never a wrong total. Tested.
- **Retention:** if raw ids vanish, the day is `stale` and recomputed from what remains. If a day is fully purged, `write` mode and the rebuild action delete its aggregate, and `read` mode ignores it. Aggregates never delete raw events. Any future `revenue-events` purge must run a rebuild (or delete `daily/v1/<day>`) for days outside the 90-day view range. Tested.
- **Session dedup without event ids:** a session (anonymous or booking) seen on several days counts once whatever the event ids. A legacy duplicate stored under two days stays one session; event totals follow the stored rows, as on the raw path. Tested.
- **Flag off:** zero reads, writes or deletes on `revenue-aggregates`, and zero raw writes (tested). Compared with the master implementation on 1,200 events, every field is byte-identical except the new additive `summary.uniqueSessions`. Equal-count breakdown rows keep the raw first-seen order; only the aggregate path orders ties by name.
- **Reconciliation:** each read checks the key-list digest. `view=aggregate-status&reconcileDay=` recomputes a day fully from raw and lists any differing fields; a test tampers a record and expects `eventCounts` to be reported.
- **Coverage:** the contract is the same as Phase 1. `complete` only when every day is fresh, delta-complete, empty or raw-complete; otherwise `truncated`/`partial` with `lowerBound` on every figure. The new `coverage.events.aggregates` block reports days from aggregate / delta / raw / empty / stale and writes.
- **Privacy:** aggregates hold no raw session ids, no contact data and no free text. The store is classified as derived (not backed up) in `scripts/lib/blob-backup-core.js`.

## Benchmark (in-memory store, 40 ms per Blob call, 31 days, 1/97 of events QA)

| Events | Phase 1 raw | First request, no aggregates (`write`) | One-off build | Warm p50 / max | Late event on a past day | +50 new events today |
|---|---|---|---|---|---|---|
| 5,000 | 4.06 s, truncated (1,232 counted) | 1.56 s, truncated (progressive) | 20.5 s | 0.30 / 0.30 s, complete (4,929) | 0.35 s, complete | 0.60 s, complete |
| 10,000 | 4.01 s, truncated (1,248) | 1.59 s, truncated | 36.0 s | 0.30 / 0.31 s, complete (9,858) | 0.35 s, complete | 0.60 s, complete |
| 50,000 | 4.01 s, truncated (1,235) | 1.52 s, truncated | 161 s | 0.37 / 0.39 s, complete (49,445) | 0.44 s, complete | 0.67 s, complete |

- Peak concurrency per request: 6 lists plus 8 aggregate gets, then at most 16 event gets.
- The one-off build is the backfill. With the 20 s admin budget it takes 1–9 calls, and each call skips days already fresh. It must not run without owner authorization.
- Aggregate size at 50,000 events per month: about 65 KB per day.

## Activation (each step needs owner authorization)

1. Merge and deploy with the flag absent. Behaviour is unchanged.
2. Sync both backup runners to a commit that classifies `revenue-aggregates`, so a new store is not reported as unclassified.
3. Set the flag to `write` and run `rebuild_daily_aggregates` over the 30-day window. This is the backfill.
4. Compare `view=funnel` under `write` with a one-off raw run for the same day range. Then reconcile 3 random days with `view=aggregate-status&reconcileDay=`. Exit criteria: zero differing fields and status `complete`.
5. Measure p50/p95 authenticated (target p95 < 2 s).
- **Rollback:** remove the flag (back to the raw path). The aggregates store can be left in place or deleted.

## Phase 2 sources: architecture for Search Console, GBP, GA4 and Google Ads (not implemented)

The same store and the same contract apply. Each source writes daily records under `sources/<source>/v1/<day>` with its own `coverage` (`complete` / `partial` / `unavailable`, `fetchedAt`, `sourceVersion`). The unified panel joins records by day and channel, and a figure is complete only when every source it uses is complete for the range.

| Source | Data per day | First ingestion (no cost) | Later | Notes |
|---|---|---|---|---|
| Google Ads | spend, clicks, impressions, conversions by campaign | Manual CSV upload through an admin action | Ads API read-only (developer token approval) | Join on `utm_campaign` and the stored click-id presence; never on PII |
| Search Console | clicks, impressions, CTR, position by page and query group | CSV export upload | Search Console API (free) | Consent-free organic reference |
| GA4 | sessions, key events by channel | CSV/exploration export | GA4 Data API (free quota) | Consent-gated like internal events: a comparison, not a correction |
| Google Business Profile | calls, direction requests, website clicks | Performance CSV | Business Profile Performance API (approval) | Offline intent signals |

**Rules:**
- Raw imports are stored as received under `sources/<source>/raw/<importId>`, and the daily records derive from them, so re-importing is idempotent by `(source, day, sourceVersion)`.
- Imports never overwrite internal events or bookings.
- Revenue only comes from the booking ledger.
- No source is used to scale consented counts up. Ratios are shown as ratios.

## Known limitations

- A UTC day with 2,000 or more stored events cannot be fully listed (`events_day_overflow`, declared partial). The volume is 35/day at most today.
- In `read` mode, the current day is always read raw, because nothing is persisted. `write` is the target mode.
- The existing Phase 1 test "1,200 events load under 5 s" sits at the 4 s budget edge (4.0–4.05 s locally, on master too). It is unchanged here.
