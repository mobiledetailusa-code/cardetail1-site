# Feature map: MRI Phase 2: Revenue Ops daily aggregates

State: implemented (draft PR), not merged, not deployed. Flag `REVOPS_DAILY_AGGREGATES` absent = `off`: production behaviour is the Phase 1 raw path. No backfill has been run.

| Section | Content |
|---|---|
| Entry points | `revenue-admin` `view=funnel` (uses aggregates when the flag is `read`/`write`); `view=aggregate-status[&reconcileDay=YYYY-MM-DD]` (read-only freshness map and one-day reconciliation); POST `action=rebuild_daily_aggregates {from,to}` (refused with 409 unless `write`; audited) |
| Dependencies | `netlify/lib/revops-daily-aggregates.js`; reducer in `netlify/lib/revops-dashboard.js` (`reduceEvents`, `mergeReduced`, `serializeReduced`) |
| Data ownership | Reads `revenue-events` (authoritative, never written). Writes `revenue-aggregates`, key `daily/v1/<UTC day>` (derived; safe to delete; rebuilt from raw; 92-day retention enforced daily) |
| Parameters | Time budget 1.5 s; raw-read cap 2,000 per request; reads: lists 6, aggregate gets 8, event gets 16 in flight; per-day listing cap 2,000 keys (a day at the cap is declared `events_day_overflow`, never trusted); admin rebuild budget 20 s per call |
| Flags | `REVOPS_DAILY_AGGREGATES`: `off` (default; Phase 1 path, aggregates store untouched) / `read` (uses aggregates that match the raw key list, reads only what they lack, never writes) / `write` (same, and persists refreshed days) |
| Tests | `tests/revops-daily-aggregates.test.js` (19), plus the Phase 1 suites. Benchmark: `node --require ./tests/support/test-isolation.cjs scripts/bench-revops-aggregates.js [latencyMs]` (in-memory, disposable) |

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

## Retention

- **Window:** aggregates live at most 92 days, which is the 90-day maximum view range plus 2. They never outlive their raw day.
- **Daily purge:** the scheduled job `attribution-retention-purge` (09:17 UTC) runs `purgeAggregates()` whatever the flag says. It deletes any aggregate that:
  - is older than 92 days;
  - has an empty raw day;
  - is stale: it holds ids no longer present in raw, after a purge or a write that raced one.
- **Failures:** a purge failure makes the run fail (503), so the F10 heartbeat reports it.
- **With no aggregates:** the job is one list call and writes nothing.
- **What an aggregate holds:** pseudonymous session keys and event ids, only for raw days that still exist. No contact data, no free text, no raw session ids.
- **Backups:** `revenue-aggregates` is classified `ephemeral` in `scripts/lib/blob-backup-core.js`, so it is never exported. Runners pinned to an older commit export unclassified stores by default, which would keep the session keys for the 30-day backup retention. Hence step 2 of the activation runbook below.

## Correctness under concurrency and purges

A figure is labelled `complete` only if every day in the range is in one of these states:

| State | Meaning |
|---|---|
| fresh | The aggregate's ids equal the current raw key list |
| delta-complete | The new ids were all read |
| empty | The day has no raw events |
| raw-complete | The day was fully read from raw |

How each scenario is handled:

| Scenario | Result | Test |
|---|---|---|
| Two writers at the same time | Same content; converge | yes |
| An older record written after a newer one | Next read sees `delta`; one extra read | yes |
| Partial raw purge | `stale`: recomputed from remaining raw, never from the aggregate | yes |
| Full raw purge | `empty`: the aggregate is ignored; deleted by `write` or the daily purge | yes |
| A writer resurrects a purged record | Never used, as in the two rows above; deleted by the next purge | yes |
| Read failure or time cut | Not persisted; `partial`/`truncated` with `lowerBound` | yes |

## Activation runbook (each step needs owner authorization; nothing below has been run)

**0. Preconditions:**
- The F2 activation window is closed.
- #501 is still at CI 6/6 on its final SHA.
- A `SUMMARY COMPLETE` backup exists for the day.

**1. Release:** merge and deploy with `REVOPS_DAILY_AGGREGATES` absent, using the usual release procedure.
- Verify: `view=funnel` returns the same figures as before (the only difference is the additive `uniqueSessions`).
- Verify: the next 09:17 purge logs `[revops-aggregates] purge {scanned:0,…}`.

**2. Backup runners:** sync both to the release commit.
- **Windows:** `git -C <runner> fetch; git -C <runner> checkout --detach origin/master`.
- **Cloud:** rebuild the image from that master SHA, pin it by digest on `backup` and `verify-remote`, and keep the previous digest for rollback. This is the same procedure as the `cd1-ops-events` classification (cloud-backup-runner.md).
- **Check:** `node scripts/blob-backup.js stores --site <site>` shows no unclassified stores.

**3. Shadow:** set the flag to `read` for at least 24 h. Nothing is written.
- `coverage.events.aggregates.missingDays` equals the number of days with data, which is expected.
- The figures equal those under `off`.

**4. Write and rebuild (the backfill):** set the flag to `write`. Then POST `{action:'rebuild_daily_aggregates', from, to}` over the last 30 days.
- Repeat until `rebuilt` is empty and `fresh` lists every day with data. Each call has a 20 s budget and skips fresh days.

**5. Reconcile:** for 3 random days, run `view=aggregate-status&reconcileDay=YYYY-MM-DD`.
- Expect `match:true` and `differingFields:[]`.
- Expect `view=funnel` status `complete`, with the same totals as a raw run (`off`) on the same range.

**6. Measure:** 20 authenticated loads. Targets: p95 < 2 s and `coverage.status` = `complete`.

### Monitoring (daily for the first week, then weekly)

- **Panel coverage line:** status, and `aggregates.daysFromAggregate / daysDelta / daysFromRaw / staleDays / written / deleted`.
  - Expect: most days from aggregate, ≤ 1 delta (today), no stale days.
- **Warnings:** `aggregates_write_failed:*`, `events_day_overflow:*` and `events_truncated:*` should not appear.
- **Purge log:** `[revops-aggregates] purge` shows `failures:0`. `stale > 0` more than once a week means an unexplained raw deletion: investigate.
- **Weekly:** reconcile one random day.
- **Latency:** `timings.eventsMs` should stay below 1,500.

### Rollback

| Level | Action | Effect |
|---|---|---|
| 1 | Remove the flag, or set it to `off` | The raw Phase 1 path comes back at once. The daily purge keeps enforcing retention on what is left |
| 2 | Delete every `daily/v1/*` key, after an owner decision | Derived data only; nothing is lost |
| 3 | Republish the previous deploy | Only if code is at fault. The aggregates are then simply not read |

### Rebuild after an incident

Run `rebuild_daily_aggregates` with `full:true` to recompute every day in the range from raw, ignoring existing aggregates. Raw events are never modified, so a rebuild cannot lose data.

## Phase 3 sources

See `mri-phase3-sources.md` (plan only).

## Known limitations

- A UTC day with 2,000 or more stored events cannot be fully listed (`events_day_overflow`, declared partial). The volume is 35/day at most today.
- In `read` mode, the current day is always read raw, because nothing is persisted. `write` is the target mode.
- The existing Phase 1 test "1,200 events load under 5 s" sits at the 4 s budget edge (4.0–4.05 s locally, on master too). It is unchanged here.
