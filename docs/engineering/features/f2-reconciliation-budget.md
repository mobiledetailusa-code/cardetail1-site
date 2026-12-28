# F2 reconciliation budget and change detection (LIVE 2026-12-19 with F2 OFF, deploy `6b26d910`)

Fixes the two operational blockers in the 2026-12-18 F2 readiness review ([f2-booking-mirror.md](f2-booking-mirror.md)). F2 stays OFF (`CD1_DURABLE_BOOKING_MIRROR=false`), and this change does nothing while it is OFF.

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
7. My Garage on the owner account: every Blob-backed item still listed (the item count may drop only by synthetic mirror-only rows, see below), no `TESTDB-`/`CD1-TOK`/`CD1-IDX` rows, `complete=true`, p50 ≤ 13.8 s (+15 %), p95 ≤ 25 s.

Rollback triggers: any hard timeout or `noProgress` on 2 consecutive ticks, a commercial booking missing from My Garage, or F1 degradation. Rollback is to republish the previous deploy, which has F2 OFF. Markers written while F2 was ON are inert with it OFF.

## Release 2026-12-19 (F2 still OFF)
#494 squash `896866ea` (exact head `0cb5bc89` with current master merged, CI 6/6), CLI release per runbooks §3, deploy `6b26d910`. **Rollback: `6b26213a`** (same env). Same-day backup: Windows `SUMMARY COMPLETE` 2026-12-19 01:09 (Blob + PostgreSQL). Flags unchanged: `CD1_DURABLE_BOOKING_MIRROR=false`; F4, assisted CRM and the auto-confirm switch untouched. With F2 OFF the only behaviour change is that My Garage no longer fetches the bodies of `occupancy-claim/` keys, and that an F1+F2 event keeps both reasons.

## Pre-activation production checks (read-only, 2026-12-19)
- **ETags on the real store (`cd1-bookings`).** 509/509 listed keys carry an ETag. Two consecutive strong listings returned identical ETags. `getWithMetadata` returned the same ETag as the listing for every key. For 509/509 keys the ETag equals the MD5 of the stored body, so any content change changes the ETag; the change detector cannot miss a write. A store that omits ETags falls back to the ordered scan (tested).
- **Commercial records preserved.** PostgreSQL holds 8,758 rows; 79 have a Blob record, 8,679 are mirror-only. Shaped exactly like My Garage (historical adapter + visibility rule, identity by phone/email), only 199 mirror-only rows can match any customer identity, and all 199 are synthetic (`TESTDB-*`, `CD1-IDX`, or a 555/test identity). Zero non-synthetic mirror-only rows; the other 8,480 have no identity and can never appear in a garage. Every Blob-backed booking (302 shaped, 6 non-archived commercial at check time) stays visible with F2 ON, because ON reads every Blob page. Nothing was deleted or rewritten; the synthetic rows stay in PostgreSQL.
- Re-run both checks on the activation day (scripts in the hand-off, read-only: strong list + get, `BEGIN READ ONLY`).

## 72-hour monitoring after activation
| Window | Check | Pass |
|---|---|---|
| First 4 ticks (~1 h) | sweep heartbeat; `booking_reconciliation` summary | UP; `timedOut=0`, `noProgress=0`; `readP50Ms`/`readP95Ms` logged; F1 `occupancy` ok |
| Seeding (≤ 16 h) | summaries + Healthchecks e-mail | only healthy `budgetExhausted` stops; `oldestPendingMs` < 30 min for markers written after activation; 0 `reconciliation` alerts |
| Every 12 h to 72 h | ops events + bookings changed since last check | each changed booking synced within 2 ticks; 0 failed/conflict/limited; retry queue drains |
| 1 h, 24 h, 72 h | My Garage on the owner account | criterion 7 above |
| 72 h | close | all rows pass → F2 stays ON; update `state.md` and roadmap |

Immediate rollback (republish the pre-activation deploy, F2 OFF in its env; no data step needed): hard timeout or `noProgress` on 2 consecutive ticks; any `failed`/`conflict` that does not clear on the next tick; a pending marker older than 30 min after seeding; a commercial booking missing from My Garage; any F1 degradation; My Garage p95 > 25 s on 2 checks. After rollback, record the deploy id and the triggering summary in `state.md`.

## Activation window (prepared 2026-12-19; NOT authorized)
Target: 2026-12-20, start ≥ 18:30Z (after the #492 48 h window closes at 18:16Z), ideally 19:00Z, with the owner reachable for 2 h. F2 is switched only after the owner's final authorization. F4 (`CD1_CONFLICT_SAFE_ACCOUNT_LINK=false`), assisted CRM (`CD1_CRM_ASSISTED_BOOKING=false`) and the auto-confirm live switch stay exactly as they are. No R1, backfill or deletion.

**Deploy freeze.** No other production deploy (including #501, which stays unmerged/undeployed) or env change from T−2 h until the 72 h close. Docs-only merges are fine (no deploy). Rollback is the only exception.

**Go/No-Go gate (all must pass, recorded in `state.md`):**
1. Backups 2026-12-20: cloud execution `SUMMARY COMPLETE` (scheduler, ~10:30Z) and Windows 03:00 ET `SUMMARY COMPLETE` in `backup.log`. `gcloud` needs an interactive re-login by the owner before the window.
2. #492 close-out: the 2026-12-20 monitor run passes (deploy unchanged, no `twilio-outbox-worker` DOWN since 2026-12-18 18:16Z, no P2028, no stuck/failed outbox growth).
3. PostgreSQL: 24 h of sweep/outbox logs without P2028/55P03 or connection errors; a read-only `SELECT 1` answers.
4. `node scripts/f2-preactivation-check.js --inventory <cd1-private>\audits\f2\inventory-2026-12-20-pre.json` exits 0 (ETags, 0 commercial mirror-only). The inventory holds key, version, ETag, commercial flag and hashed identity, never PII, and never goes in the repo. Baseline from the 2026-12-19 dry run: 302 shaped Blob bookings, 6 commercial; PostgreSQL has the same version for 75, is behind on 4, has no row for 223. Activation does not change those 227: only bookings carrying a marker are reconciled, which is not a backfill.
5. The last sweep has F1 `occupancy` ok, no open incident, published deploy recorded as **P** (expected `6b26d910`).

**Activation (after authorization):** `netlify env:set CD1_DURABLE_BOOKING_MIRROR true --context production`, then a CLI release of the current master (runbooks §3, guard script, same 88 functions); record deploy **A**. Keep `PRISMA_BOOKING_MIRROR` as is (absent = on).

**Rollback (≤ 5 min):** republish **P** (`netlify api restoreSiteDeploy`, `{"site_id":…,"deploy_id":P}`), so F2 is OFF immediately; then `env:set CD1_DURABLE_BOOKING_MIRROR false` so no later deploy re-enables it. Pending markers: a record written while ON keeps its `mirrorReconciliation` field. It is inert with F2 OFF (not reconciled, and excluded from the mirror payload and digest). The Blob stays the authority, so no booking is lost; its PostgreSQL row may lag until a later activation or an authorized backfill. Record the marker count (`sync.markers` from the check script) at rollback. Do not delete markers or the cursor (`booking-reconciliation-cursor`): after a re-activation, the stored ETag map re-reads every record that changed meanwhile.

**Monitoring:**
| Phase | How | Pass / rollback |
|---|---|---|
| First 4 ticks (:00/:15/:30/:45 after A) | operator reads every `request-expiry-sweep` summary + Healthchecks | pass: `timedOut=0`, `noProgress=0`, `readP95Ms` logged, F1 `occupancy` ok, heartbeat UP; rollback on 2 consecutive timeouts/`noProgress` or any F1 degradation |
| First full pass (≤ 16 h) | read-only scheduled check every 2 h | only `budgetExhausted` stops; `oldestPendingMs` < 30 min for new markers; retry queue drains; ends when the ETag map covers every key |
| To 72 h | read-only scheduled check every 12 h + `--compare inventory-2026-12-20-pre.json` | compare passes (no key missing, no version lower, commercial count not lower); new/changed bookings reach PostgreSQL within 2 ticks; 0 failed/conflict/limited |
| T+1 h, T+24 h, T+72 h | My Garage on the owner account (owner's signed-in session) | criterion 7; p95 ≤ 25 s |

The scheduled checks are created only after authorization and deleted at the 72 h close.

## Activation record (2026-12-20/21, owner-authorized)
- Gates 1–5 PASS (2026-12-20): cloud + Windows backups `SUMMARY COMPLETE`; #492 48 h closed with 0 exceptions and 3 natural SMS delivered on the first attempt; PostgreSQL read-only queries answer; inventory pass (511 ETags clean, 303 shaped, 7 commercial, 0 commercial mirror-only); P = `6b26d910`, F4/CRM flags off, #501 unmerged.
- Pre-release inventory `inventory-2026-12-20-release.json` (private) includes the natural booking for 2026-12-22 (Confirmed, PostgreSQL row same version).
- 2026-12-21 00:17Z `CD1_DURABLE_BOOKING_MIRROR=true` (production); 00:34Z deploy **A** `6b2870218d7df268ef824e05` (master `03a3650f`, CLI release, guard: 88 = 88 functions, 0 link entries, 4 schedules; probes 200). Post-release compare pass (0 missing, 0 version lower, 7 = 7 commercial).
- First 4 ticks (00:45–01:30Z): `scanned` 40, `timedOut`/`noProgress`/`limited` false, `failed`/`conflict`/`retryQueue` 0, `readP95Ms` 99–120, `elapsedMs` ≤ 1.7 s; `synced` 0 because no booking carries a marker yet (no natural write since A).
- Limitation until a natural commercial write happens: absence of failures does not by itself prove that new writes are synchronized.

### 72 h monitoring (local fallback, 2026-12-21)
The app's scheduled tasks never started on the operator PC (`start_failed`), so the 72 h watch runs as a Windows Task Scheduler task `CD1-F2-Monitor-72h`: every 15 min from 2026-12-21 02:52Z to 2026-12-24 00:34Z, read-only, no automatic rollback, and it disables itself at the end. Each run checks the published deploy (= A), every new `booking_reconciliation` tick (alert on `timedOut`/`noProgress`, critical on 2 in a row; alert on `failed`/`conflict`/`limited`/`oldestPendingMs` ≥ 30 min), F1 `occupancy` log lines (critical), `twilio-outbox-worker` errors, the `job.run` heartbeat history in the ops event log (what is pinged to Healthchecks), and the reference booking for 2026-12-22 field by field (Blob vs PostgreSQL: version, value, status, payment, contact, marker; critical if PostgreSQL lags > 30 min). Hourly it also runs `f2-preactivation-check.js --inventory … --compare inventory-2026-12-20-pre.json` and checks that every booking changed since activation reached PostgreSQL. Runs, gaps (PC asleep) and alerts are logged locally in the private audit folder; alerts raise a Windows notification. Healthchecks e-mails are reviewed at the close.

## Alert routing (verified read-only 2026-12-24)
- **Primary route, proven.** A reconciliation alert (failed, conflict, retry, identity pending, retry overflow, listing limit, hard timeout, no progress, pending ≥ 30 min) adds `reconciliation` to the sweep's `degraded` list, so the run sends `/fail` to Healthchecks (`cd1-job-request-expiry-sweep`), which e-mails the owner (F10). A real `/fail` took the same path on 2026-12-16 (`degraded=occupancy`, F1). The F2 reason itself has not fired in production: 0 reconciliation alerts in the 72 h window.
- **Secondary route, missing.** `request-expiry-sweep` calls `reportOpsStabilityAlert` with `email: false, sms: false`, so the only other trace is the `[ops-stability-alert]` line in the function log (Netlify keeps 7 days) and the `job.run` event (90 days, no push). If Healthchecks or its e-mail fails, nobody is told.

### Secondary e-mail route (implemented in a draft PR, flag off, not proven; drill below)
`netlify/lib/ops-secondary-alert.js`, called by `request-expiry-sweep` for every reconciliation summary. It follows the plan below. Flag `CD1_OPS_SECONDARY_ALERT_EMAIL` (absent = off). It needs the production runtime (`runtime-isolation`), so previews and branch deploys can never send. Throttle markers live in `cd1-ops-events` under `alert-state/v1/`, which the event purge never lists. The sweep's status, `degraded` list and heartbeat do not depend on the result. Tests: `tests/ops-secondary-alert.test.js`.

**Proof: controlled drill (no new endpoint, no business data).** The route is gated to the production runtime, so the proof runs in production, right after an owner-authorized activation. The trigger is an operator record in the existing `cd1-ops-events` store. The drill raises its own alert kind, `ops_secondary_alert_drill`, with its own marker: it cannot reset or throttle a real alert, and real alerts cannot affect it. The drill touches no booking, customer or commercial record, and never changes the sweep's status, `degraded` list or Healthchecks heartbeat.

1. **Before:** the Healthchecks `request-expiry-sweep` check is UP; note the time.
2. **Start** (owner-authorized), with a window of about 50 min (≤ 2 h; longer or malformed records are ignored):
   `netlify blobs:set cd1-ops-events alert-drill/v1 '{"drill":true,"startedAt":"<now ISO>","expiresAt":"<now+50 min ISO>"}'`
3. **Expected, one item per criterion:**
   - *Owner only:* one e-mail "Ops alert — ops_secondary_alert_drill" at the next sweep run (≤ 15 min), addressed to `ADMIN_EMAIL` alone.
   - *Independent of Healthchecks:* the sweep check stays UP for the whole drill, with no `/fail` and no DOWN e-mail.
   - *No duplicates:* the next 2–3 runs inside the window send nothing.
   - *Recovery:* the first run after `expiresAt` sends one "…_drill_recovered" e-mail.
   - *No interference:* `alert-state/v1/booking_reconciliation_attention` is unchanged (`blobs:get` before and after); sweep logs show 200 with no `degraded`.
4. **Clean up:** `netlify blobs:delete cd1-ops-events alert-drill/v1`. Deleting the record early ends the drill with the recovery e-mail. The `alert-state/v1/ops_secondary_alert_drill` marker may stay.
5. **Failure:** if no drill e-mail arrives within 2 runs, the route is not proven. Turn the flag off (republish) and investigate. A Resend failure does not affect the sweep.

Tests: `tests/ops-secondary-alert.test.js` simulates this sequence, plus flag off, non-production runtime, malformed, over-long and future records, and real alerts during a drill.

### Plan: secondary e-mail route (original, 2026-12-24)
Reuse what exists; no new provider, credential or customer-facing path.
1. **Sender.** `netlify/lib/ops-stability-alerts.js` `sendAdminEmail` (Resend API, `RESEND_API_KEY`, `ADMIN_EMAIL`, `RESEND_FROM`; all three already set in production). It goes to the owner only, never to a customer, and never throws.
2. **Gate.** A new production-only flag, for example `CD1_F2_RECON_ALERT_EMAIL`, default off. When it is on, the sweep passes `email: true` for `booking_reconciliation_attention` only; `sms` stays `false`.
3. **Throttle.** The sweep runs every 15 min, and `sendAdminEmail` has no dedupe. Send at most one e-mail per alert kind per 6 h, plus one recovery e-mail on the first healthy run after an alert. Keep the state in a CAS-guarded Blob marker in the existing ops store; a failed marker write suppresses the e-mail rather than repeating it.
4. **Independence.** The e-mail must not depend on Healthchecks or on `CD1_HC_PING_KEY`, and a Resend failure must not change the sweep's status or heartbeat.
5. **Tests.** Unit tests for gate off (no call), throttle, recovery and provider errors, using a fake `fetchImpl`; add the new flag to the flag/inventory tests.
6. **Proof before relying on it.** In a non-production context, inject a synthetic reconciliation alert and confirm one e-mail to the owner address, none to customers, and that Healthchecks shows `/fail`. Record the result here.
7. **Reuse for F4.** F4 activation requires the same two routes to be proven (roadmap F4 row).
