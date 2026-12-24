# F2 — durable BookingRecord mirroring

**Original finding.** The authoritative Blob CAS could succeed while a fire-and-forget Postgres write was lost. The former My Garage union capped scanning at 500 keys and mirror lookup at 200 results. The Dec 11 audit found 188 of 194 non-archived, non-test Blob records absent from the mirror, including nine apparently operational records beyond the scan limit. These are historical observations.

- With CD1_DURABLE_BOOKING_MIRROR=true, booking-repository.js and the checkout final write in submit-booking.js stamp mirrorReconciliation in the submitted Blob write. The request path does not call Postgres to mirror the write. Drafts remain Blob-only.
- request-expiry-sweep.js completes F1, CRM expiry and request expiry before optional F2/F4 work. The worker returns within a four-second response budget, reads at most three Blob pages or 1,500 keys, and handles up to 40 records in groups of four. The caps may trigger an alert. A request already in flight at cutoff may finish; the worker starts no new mutations after observing cancellation. Versions and ETags protect acknowledgments. The CAS cursor and up to 40 retry hints are stored in cd1-ops-settings. Up to eight due retries share the next healthy 15-minute tick, ahead of a normal scan that still keeps its own quota. The marker survives cursor loss, overflow and unavailable Postgres.
- booking-history.js walks every Blob page and removes the SQL row limit for the My Garage union in this mode. An overlapping Blob wins. A missing or different mirror retains the Blob-only financial lock. With F2 enabled, mirror-only rows cannot supply portal history or direct/batch booking fallback. A missing authoritative Blob is insufficient evidence that a historical record survived deletion. Incomplete source reads are explicit. The customer-facing page limit remains independent of source enumeration.

The direct writer map includes Stripe after-service, ceramic and legacy payment projections, admin update, tag, create and bulk archive, auction assignment, technician photos, checkout reversal and card-on-file recovery. Existing records use the original ETag and advance bookingVersion. New records use a conditional create. Checkout draft writes stay private, and finalization rejects a changed pending snapshot. Notification claims and delivery updates each use a new version with either flag configuration, preserving the equal-version conflict check.

## Dry-run historical inventory

Run node scripts/booking-mirror-dry-run.js with a single JSON document on stdin containing bookings (raw Blob aggregate objects) and mirrorRows (BookingRecord objects with id, bookingVersion and payload). Use complete, matched-time, authorized snapshots in an isolated review environment. For example, echo {"bookings":[],"mirrorRows":[]} into the command to verify the shape. The script emits counts only. There is no apply option, network client or write path.

For an authorized paired production read, use `scripts/f2-f4-production-inventory.js --production-read-only` with the site, Netlify token and direct database URL supplied only through the process environment. It has no mutation mode. Each run generates a new HMAC key, namespaces booking/account/contact/payload values, projects inside each source reader, reads both sources twice and refuses a changing snapshot. Output is aggregate-only; the key and source values are never emitted.

Review create and advance as proposed candidates. Exclude drafts, archived or test records, unknown versions, duplicate IDs, divergent equal versions, newer mirrors and mirror-only records from automated backfill. Reconcile snapshot staleness before any separately authorized procedure. This PR queues newly written records only.

### Production read-only result — 2026-12-17

The stable paired window counted 509 Blob keys (9 internal), 500 projected records, 8,758 `BookingRecord` rows, 9,107 ownership rows and 16 accounts. Of the Blob records, 6 were active and current in the mirror; 494 were excluded as draft/archived/test. There were 0 create, advance, newer-mirror, equal-version conflict or unverifiable candidates. There were 8,679 mirror-only rows.

F2 must remain OFF. Activating its authoritative-Blob read rule would withhold 164 currently active mirror-only rows linked to 2 active accounts; both accounts have no verified active Blob history and could lose their entire visible My Garage history. This is a visibility-risk bound, not authorization to restore or backfill. Classify those rows under F6 and obtain an explicit owner decision before reconsidering activation.

Classification (2026-12-18, read-only aggregate SQL in a `READ ONLY` transaction; no rows changed): all 164 rows are **synthetic**, so no real customer history is at risk.
- 163 rows belong to one account. Every ID carries the test-suite prefix `TESTDB-PKGIDX-`; none has an e-mail, a name, a preferred date, a source or a Stripe reference, and none has a `LedgerEntry`. They were created 2026-07-19 → 2026-09-07, which matches the period when tests wrote to production (see the test-isolation preload/guards). The same account's 26 real-flow bookings are Blob-backed and are not in the bound.
- 1 row belongs to the second account: a `CD1-TOK` test ID, a test-domain e-mail, a 2099 preferred date, and no ledger entry.
- The inventory flags them because `isArchivedOrTest` recognises only the `archived`, `isTest` and `archived_test` markers, not test ID prefixes.
- Consequence: with F2 ON, these rows stop appearing in My Garage, which is the desired outcome. This gate is resolved as a classification. Any cleanup or marking of these rows is a separate production write that needs its own authorization.

Alert route for F2 reconciliation (code review 2026-12-18). `booking_reconciliation_attention` itself is log-only (`email: false, sms: false`). The route to a person is indirect:
1. When attention fires, `request-expiry-sweep` adds `reconciliation` to `degraded`.
2. `job-heartbeat` then sends a `/fail` ping to Healthchecks, which e-mails the owner. This is the primary route.
3. A 90-day operational event is written, and the function log is kept for 7 days. These are the backup routes.

The same path delivered real `degraded occupancy` failures on 2026-12-16. Gaps:
- A combined reason such as `occupancy+reconciliation` is dropped from the event, because the event token grammar has no `+`. The event keeps `outcome: degraded` without a reason.
- Delivery confirmed by the owner on 2026-12-18: the Healthchecks failure e-mails of 2026-12-16 and the GCP uptime alert e-mail were both received. The primary route is therefore proven end to end on real failures; the F2-specific `reconciliation` reason has not fired yet.
No alert was triggered in production to test this.

## Activation readiness — disposable OFF vs ON (2026-12-18)

No production write. `scripts/f2-garage-benchmark.js` (loopback PostgreSQL marked `_test`, in-memory Blob store with injected latency) reproduces the 2026-12-17 shape: 508 Blob keys (9 internal), worst-case account with 26 mirrored commercial bookings, 1 stale mirror row, 1 Blob-only booking, 163 `TESTDB-PKGIDX-` + 1 `CD1-TOK` mirror-only rows, 8,691 mirror rows. Latency calibrated so OFF matches production (450 ms per Blob read, 300 ms per listing page): OFF p50 11.4 s vs measured 12.0 s.

| | OFF (today) | ON |
|---|---|---|
| My Garage p50 / p95 (5 runs) | 11.4 s / 11.4 s | 12.2 s / 12.2 s (+7 %, 508 vs 473 Blob reads) |
| Items | 192 (28 commercial + 164 synthetic) | 28 (28 commercial, 0 synthetic) |
| `complete` | **false** (508 keys ≥ 500-key union bound) | true |
| Stale mirror row shows | Postgres stale value | current Blob value |

Projected production with F2 ON: p50 ≈ 12.8 s, p95 ≈ 21 s for the worst-case account. That is not an F2 regression; the baseline is a separate performance finding. Two OFF defects are fixed by ON: today every My Garage read over 500 keys is reported incomplete, and a stale mirror row wins over the current Blob.

Integrity: all 28 commercial records stay visible in both modes, and only the 164 already-classified synthetic rows leave the ON view. Nothing is deleted: the reconciliation pass left 8,691/8,691 mirror rows and 163/163 `TESTDB-PKGIDX-` rows.

Reconciliation: one full pass takes 13 ticks (195 min) at 25 ms reads, with no timeout. **At production-calibrated latency every tick hit the 4 s budget (18/18 `timedOut`, 270 min per pass).** Each `timedOut` raises attention, so the sweep heartbeat would fail every 15 minutes, and a persistent DOWN would mask real F1 failures. This calibration is inferred from the portal path (20 concurrent reads); the reconciliation uses 4 concurrent strong reads, so the real per-read latency must be measured before activation.

Alert route: `tests/f2-reconciliation-alert-route.test.js` covers failed, conflict, retry, pending marker ≥ 30 min, retry overflow, listing limit, timeout and identity-pending. Each one yields `degraded: ['reconciliation']`, no success ping, heartbeat reason `reconciliation` (Healthchecks e-mail), and an ops event that keeps the reason. A healthy pass pings success with no alert. Known gap: combined with an F1 failure, the event drops the `occupancy+reconciliation` reason (the heartbeat still fails). Existing F2 suites: 66/66 with disposable PostgreSQL.

**Update 2026-12-18 (later):** the two operational blockers below are fixed in PR #494 ([f2-reconciliation-budget.md](f2-reconciliation-budget.md)), which adds the adaptive budget, ETag change detection, no-progress alerting and an F1+F2 event reason. The benchmark and alert-route tests moved there. Re-run with 30 samples: 0 alert ticks, changed bookings synced within 1 tick, My Garage ON +2.9–3.7 %. A second blocker was found and fixed there too: marker discovery took a full slow pass. Current verdict: **NO-GO until #494 is merged and deployed with F2 OFF**, then the release criteria in that file.

**Update 2026-12-19:** #494 is LIVE with F2 OFF (squash `896866ea`, deploy `6b26d910`, rollback `6b26213a`). Read-only production checks passed: ETags present and content-derived on 509/509 keys; 0 commercial mirror-only rows (all 199 identity-bearing mirror-only rows are synthetic). Activation is now an owner decision; the 72 h monitoring and rollback plan is in [f2-reconciliation-budget.md](f2-reconciliation-budget.md).

### Verdict 2026-12-18: **NO-GO** (code and data integrity ready; operations not)
Blockers:
1. Reconciliation budget: measure the strong-read latency of a scheduled function (no isolated staging exists, because previews share production data). If 40 records do not fit in 4 s, either alert on `timedOut` only when a tick makes no progress (or after N consecutive ticks), or lower the batch size or raise the concurrency in a reviewed PR.
2. Same-day backup `SUMMARY COMPLETE` on the activation day.
3. Owner approval. F4, assisted CRM and auto-confirmation stay OFF and are not part of this activation.

### Activation procedure (after blockers clear)
F2 is one global flag; there is no per-account rollout. Gradual means staged observation:
0. Same-day backup COMPLETE. Note the previous production deploy (rollback target). Run `listSiteDeploys` and confirm no other deploy started in the last 30 min.
1. Set `CD1_DURABLE_BOOKING_MIRROR=true` in the production context only, keep `PRISMA_BOOKING_MIRROR` configured, and release with the CLI-bundled procedure (env is baked into the deploy).
2. First 2 sweep ticks: heartbeat UP, the summary logs `scanned>0` with no failed, conflict or timedOut, and F1 occupancy stays ok.
3. Full pass (about 13 ticks, 3–4 h): counters stay clean, retryQueue is 0, oldestPending is under 30 min.
4. My Garage spot check on the owner account: every Blob-backed item still listed (the count may drop only by synthetic mirror-only rows), no `TESTDB-`/`CD1-TOK`/`CD1-IDX` rows, complete, p50 within +15 % of 12.0 s.
5. 24 h and 72 h checks: no reconciliation alert, and no customer complaint about missing history.

Rollback: republish the previous deploy, whose env has the flag OFF (fastest), or set the flag to false and redeploy. Markers written while ON are inert with the flag OFF. Triggers: any reconciliation alert that is not a timeout, a commercial booking missing from My Garage, F1 degradation, or p95 above 25 s.

## Release limits

The flag is OFF by default. Legacy best-effort scheduling stays available while OFF, with the same monotonic SQL guard. Keep PRISMA_BOOKING_MIRROR configured when enabling F2. The 2026-12-17 inventory observed 500 booking keys in one page: 991 keys of headroom to the 1,500-key discovery cap, 491 to warning and 691 to escalation. A healthy pass can span 13–16 ticks (195–240 minutes) depending on priority retries. Operational limits remain 3 pages, batch 40, concurrency 4, 4-second response budget, retry queue 40, 8 due retries per 15-minute tick. There were no reconciliation markers, cursor or retry entries.

The deadline, an outage or hitting the listing cap can extend that delay. The isolated test measured one prioritized retry at the next tick, 900,000 ms, and exercised a deliberately hung read. The worker logs elapsed time, oldest marker age, observed retry wait, retry queue size and overflow. Its structured booking_reconciliation_attention warning carries remediation detail and uses log delivery only. Alert on retries, conflicts, timeouts, failed or limited work and markers over 30 minutes old. Before activation, verify the primary/backup alert route, same-day backup, disposable staging latency/volume and owner approval. Status 2026-12-18: alert route verified (owner received Healthchecks and GCP emails); the backup procedure is proven (cloud + Windows SUMMARY COMPLETE 12-18, automatic) but must be re-confirmed COMPLETE on the activation day itself; the outbox claim fix (#492, deploy `6b257471`) removed the pooled-TCP P2028 noise before any F2 window. Still open: F2-ON latency/volume on staging or a disposable copy, and owner approval. Authenticated My Garage baseline, F2 OFF (2026-12-18 07:00Z): 20 sequential `customer-portal-data` account reads, 1.5 s apart, made from the owner's signed-in session (no writes). All 20 returned 200. Results: p50 12.0 s, p90 19.6 s, p95 19.8 s, max 25.8 s, min 9.4 s. Server-side function durations were 9.9–19.5 s, so the time is spent in the function, not the network. This account returns 191 history items, 163 of them the synthetic `TESTDB-PKGIDX-` rows. It is the worst case and not representative of a 1–2 booking customer, which was not measured. With F2 ON, the history path walks every Blob page, so latency must be re-measured on staging or a disposable copy before activation. A baseline of this size is a separate performance finding, not an F2 regression.
