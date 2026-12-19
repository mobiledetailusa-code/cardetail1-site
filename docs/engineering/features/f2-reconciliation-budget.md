# F2 reconciliation budget and change detection (prepared 2026-12-18, not deployed)

Fixes the two operational blockers in the 2026-12-18 F2 readiness review ([f2-booking-mirror.md](f2-booking-mirror.md)). F2 stays OFF (`CD1_DURABLE_BOOKING_MIRROR` absent), and this change does nothing while it is OFF.

## Problems
1. **Hard timeout on every tick.** With production-like Blob latency, every 15-minute tick aborted at the 4 s budget (18/18 ticks `timedOut`). Each abort raises attention, so the `request-expiry-sweep` heartbeat would stay DOWN and hide real F1 failures. Each group of 4 records also costs a cursor CAS write, which the earlier benchmark left out.
2. **Marker discovery took a full slow pass.** With F2 ON, each write stamps `mirrorReconciliation`, and only the sweep syncs it. The ordered scan reaches a given key once per pass, which takes 3–15 h, so a fresh booking would routinely cross the 30-minute pending alert.

## Change (`netlify/lib/booking-prisma-mirror.js`)
- **Adaptive budget.** A group starts only while elapsed time plus 1.5 × the slowest group fits in 80 % of the 4 s budget. Stopping early sets `budgetExhausted` and is healthy, because the cursor is saved after every group. The 4 s hard abort stays for hung reads (`timedOut`, alerts). The budget, batch size, retry delay and queue limits are unchanged.
- **ETag change detection.** The listing already returns every key's ETag. After a clean pass the cursor records each key's ETag (`seen`). Each tick then reads, in order: due retries, records whose ETag changed, keys not yet seen, and up to 8 unchanged keys on the slow verification pass (about 16 h for 500 keys).
  - The reconciliation still uses its own strong read and that record's ETag, so CAS, versioning and retries are unchanged.
  - If the listing has no ETag, or the cursor was lost, the sweep falls back to the full ordered scan.
  - A listing that lags only delays detection. The slow pass still verifies every key.
- **Classification.** A new `noProgress` field is set when work was available but nothing was read, which is a real failure and alerts. The summary also logs `budgetExhausted`, `changed`, `groups`, `readP50Ms` and `readP95Ms`. These give the real per-read latency in the scheduled function from the first activated tick, because the current logs only record total duration.
- **Alerts** (`request-expiry-sweep.js`). These conditions alert: failed, conflict, retry, identity pending, retry overflow, listing limit, hard timeout, no progress, pending ≥ 30 min. `budgetExhausted` alone does not alert. F1 `occupancy` stays an independent degraded reason.
- **F1 + F2 together** (`ops-event-log.js`). The event token grammar now accepts `+`, so the 90-day event keeps `occupancy+reconciliation`. Before, it dropped the reason.
- **My Garage** (`ops-db.js` `listRawBookingsStrict`, history only). Internal `occupancy-claim/` keys are no longer fetched: 9 fewer strong reads per request at today's volume. Counts still report every listed key.

## Real Blob latency
It cannot be measured inside a scheduled function without a deploy. The production logs only contain total durations, and F2 OFF performs no reconciliation reads. The benchmark therefore brackets it with two models, each calibrated so that F2 OFF My Garage matches the production measurement of 12.0 s:
- **A** (lognormal): median 176 ms, σ 0.5, writes the same.
- **B** (pessimistic): fixed 450 ms for reads and writes.

The new `readP50Ms`/`readP95Ms` fields record the real value at activation.

## Benchmark (`scripts/f2-garage-benchmark.js`, disposable PostgreSQL, 30 samples per mode)
| | A: OFF | A: ON | B: OFF | B: ON |
|---|---|---|---|---|
| My Garage p50 / p95 | 11.5 / 12.4 s | 12.0 / 12.7 s (+3.7 %) | 11.4 / 11.5 s | 11.8 / 11.8 s (+2.9 %) |
| Blob reads per request | 472 | 499 | 472 | 499 |
| Items (commercial / synthetic) | 28 / 164 | 28 / 0 | 28 / 164 | 28 / 0 |
| `complete` | false | true | false | true |

Reconciliation with F2 ON, classified exactly as the sweep does it:

| | A | B |
|---|---|---|
| Ticks with an alert | 0 / 41 | 0 / 72 |
| Hard timeouts | 0 (was 18/18) | 0 |
| Healthy budget stops | 29 | 72 |
| Read p50 / p95 | 182 / 585 ms | 453 / 467 ms |
| Tick p50 / max | 2.7 / 3.6 s | 2.6 / 2.6 s |
| Initial seeding pass | 29 ticks (7.3 h) | ~62 ticks (~15.5 h) |
| Steady state: a changed booking synced within | 1 tick (12/12) | 1 tick (12/12) |

Mirror rows after the run: 8,703 (12 synced versions added), 163/163 `TESTDB-PKGIDX-` kept. Nothing is deleted.

## My Garage latency (investigation)
Every request strongly reads every booking body (about 500) just to match identity; roughly 95 % of those bodies belong to other customers. With 20 concurrent reads, about 25 rounds dominate the 12 s. Options:
- **Done:** skip internal keys (about 2 %).
- **Rejected:** an in-memory body cache keyed by the listing ETag. Listings are not strongly consistent, so the cache would weaken the strong read.
- **Rejected:** mirror-first candidate selection. It cannot see a booking whose contact moved to this customer before the mirror caught up, which weakens ownership.
- **Possible:** raise the history-path read concurrency from 20 to 40. It would roughly halve the rounds, but needs a measured Blob rate-limit test and is not done here.
- **Structural:** a CAS-maintained Blob identity index (contact → booking keys), a separate design.

## Release criteria for F2 (objective)
1. This PR merged and deployed with F2 still OFF; CI 6/6.
2. A backup `SUMMARY COMPLETE` on the activation day.
3. Owner approval for the activation window.
4. After activation:
   - The first 4 ticks: heartbeat UP, `timedOut=0`, `noProgress=0`, F1 occupancy ok.
   - `readP95Ms` logged.
5. Seeding window (up to ~16 h): no alert other than a `budgetExhausted` stop, and `oldestPendingMs` < 30 min for every marker written after activation.
6. Steady state, 72 h: every changed booking synced within 2 ticks, zero reconciliation alerts, F1 alerts unaffected.
7. My Garage on the owner account: 26+ commercial items, no `TESTDB-PKGIDX-`, `complete=true`, p50 ≤ 13.8 s (+15 %), p95 ≤ 25 s.

Rollback triggers: any hard timeout or `noProgress` on 2 consecutive ticks, a commercial booking missing from My Garage, or F1 degradation. Rollback is to republish the previous deploy, which has F2 OFF. Markers written while F2 was ON are inert with it OFF.
