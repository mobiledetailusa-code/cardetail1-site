# Roadmap and current hand-off (canonical)

_Updated 2026-12-17 ET after the paired F2/F4 production read. Baseline master `b0bac8d2`; published deploy `6b22e587` (#487 live). This file is the single roadmap, release-gate list and F1–F12 closure matrix. Facts about production live in [state.md](state.md); flag meanings in [policies-and-flags.md](policies-and-flags.md)._

_This repository is public. The full audit, including security detail, credential inventory and host-level findings, is kept in owner-private storage and is not reproduced here. Do not add credential names, locations, identifiers or exploit detail to these files._

## Immediate state

- F1 and F10 are live. F2 and F4 code is live with both flags OFF. #478 (booking UX + analytics integrity) remains live.
- CRM assisted writes are OFF. Capacity guards `atomic` + confirmed enforcement are ON and must stay ON, including during rollback.
- Automatic confirmation: the deployment flag is `enforce`; the live Owner Studio switch is **paused** (verified 2026-12-14). It stays paused until the gates below are met.
- Public pending-review intake stays open. No historical cleanup, backfill or financial remediation is authorized.

## Relevant release baselines

#487 is the current published functional baseline; exact deploy and rollback facts are in `state.md`. #478 `2789538b` → squash `148ec19f` → deploy `6b20754d` (2026-12-14) remains the booking UX/analytics baseline. Its release gates were exact-head CI 6/6, same-day `SUMMARY COMPLETE`, live switch paused, F2/F4/CRM OFF, `atomic` + enforcement ON.

Known #478 limits: the inline hub fallback (used only when the hub bridge script fails) does not emit `vehicle_selected`; availability can change after Review (the server gates still apply); historical v1 funnel events cannot be corrected.

## Readiness decisions (2026-12-17)

| Decision | Verdict | Gate to change it |
|---|---|---|
| Release #478 | Done (2026-12-14) | — |
| Activate F2 (`CD1_DURABLE_BOOKING_MIRROR`) | NO-GO | ~~Classify the 164-row bound~~ done 2026-12-18: all synthetic (see f2-booking-mirror.md); My Garage baseline measured 2026-12-18 (p50 12.0 s / p95 19.8 s on the 191-item worst-case account, F2 OFF): re-measure with F2 ON on staging; alert-route proof; same-day backup; owner approval |
| Activate F4 (`CD1_CONFLICT_SAFE_ACCOUNT_LINK`) | NO-GO | After safe F2 activation; disposable two-store verification; owner approval (paired active inventory is clean) |
| Automatic confirmation | NO-GO to run; confirm paused | F1 owner alert and pending queue validated; F5 minimum; owner decision |
| CRM assisted writes | NO-GO | F4 active; F5 minimum; keep verbal SMS gates OFF; owner approval |
| Google Ads optimization | NO-GO | #478 live and ≥ 14 days of v2 events reconciled with real bookings |
| Marketing & Revenue Intelligence | NO-GO | F6 lineage classification; reporting beyond the 500-event window; v2 data |
| Overall production stability | GO, conditional | Stable for manually reviewed intake; P1 items F7 and F9 open |

## F1–F12 closure matrix

| # | Prio | Topic | Status | Remaining to close |
|---|---|---|---|---|
| F1 | P1 | Confirmation without verified occupancy | **Closed** (code + production) | Validate the `confirmation_occupancy_unresolved` alert and pending queue before reopening automatic confirmation |
| F2 | P1 | Durable booking mirror | Implemented, **inactive**; 2026-12-18 verdict **NO-GO** ([readiness](features/f2-booking-mirror.md)): integrity, latency (+7 %) and alert route proven on a disposable copy | PR #494 (draft): adaptive budget + ETag change detection fixes the timeout and slow-discovery blockers (0 alert ticks in benchmark); merge+deploy with F2 OFF, then same-day backup, owner approval, criteria in [f2-reconciliation-budget](features/f2-reconciliation-budget.md) |
| F3 | P2 | Request-expiry shadow mode | Open | Make shadow record what enforce would do; policy for old holds before `enforce` |
| F4 | P2 | Cross-store account ownership | Implemented, **inactive**; paired active inventory clean | Two-store verification and activation approval after F2 |
| F5 | P2 | Notification delivery state | Open | Durable ambiguous-submission state, no automatic resend from it, scheduled e-mail retry |
| F6 | P1 | Historical ledger lineage | Open | Read-only lineage audit and immutable production vs synthetic classification |
| F7 | P1 | Credential exposure | In progress: backups and production runtime moved to dedicated new credentials (2026-12-15/16, deploy `6b21fa3d`); legacy credential revocation (R1) pending ≥7 stable days | Coordinated rotation in an owner window (plan in owner-private storage) |
| F8 | P2 | Admin session hardening | Open | Detail in owner-private storage |
| F9 | P1 | Backup independence | Partial; cloud runner LIVE 2026-12-15 (schedules enabled), both runners synced 2026-12-16 to master `ed910a35` (excludes `cd1-ops-events`, verified by decrypted manifest 2026-12-17); cloud streak 3 consecutive COMPLETE days (12-15..12-17); Windows runner in parallel (missed 12-17, PC standby) | Exit criteria W1–W5 below |
| F10 | P2 | Job supervision | **Active** (#484/#486/#487, deploy `6b22e587`): 4 scheduled-function heartbeats + backup/verify heartbeats all UP; 90-day event log writing; first natural retention purge 2026-12-17 09:17Z succeeded (0 deleted) with heartbeat and `job.run` event | Validate F2/F4-specific primary/backup routing before activation; gaps in [features/f10-job-supervision.md](features/f10-job-supervision.md) (function logs 7 d; no error-rate/Stripe/saturation alerts; no read UI) |
| F11 | P2 | Documentation consistency | Corrected 2026-12-14 (had regressed after #476/#477) | Automated contradiction check in CI (optional) |
| F12 | P3 | Dependency triage | Open | Lockfile update under freeze with test/bundle rerun |

## Objective exit criteria (recorded 2026-12-18)

None of these is executed without separate owner authorization.

**R1: revoke the legacy database credential (F7)**
- R1a: at least 7 full stable days on the dedicated application credential since P1 deploy `6b21fa3d` (2026-12-16), so the earliest date is **2026-12-24**. Stable means `db-health` reachable, no database-connection errors in function logs, and no unresolved DOWN in healthchecks.
- R1b: no production consumer uses the legacy credential (production runtime and both backup runners verified on dedicated credentials); the `deploy-preview`, `branch-deploy` and `dev` contexts moved off it or explicitly accepted to break.
- R1c: post-R1 rollback targets are built with the new credential only (`6b21fa3d` or later); `6b20754d` and older are marked invalid; a rollback after R1 is a `--prod --build` of an older commit, not a draft twin.
- R1d: a fresh cloud `SUMMARY COMPLETE` the same day, before revoking.

**Disable the Windows backup runner (F9)**
- W1: 7 consecutive calendar days with a scheduled cloud `SUMMARY COMPLETE` (both destinations SHA-verified). Current streak 12-15..12-17, so the earliest date is **2026-12-21**; any FAIL or missing day resets it.
- W2: at least one scheduled weekly `verify-remote` with `VERIFY OK` (first: 2026-12-20).
- W3: timed restore within RTO 4 h. Done 2026-12-15 (5.8 s).
- W4: heartbeat alert proven. Done 2026-12-15 (A8 drill).
- W5: the Windows task is disabled, not deleted; local `.cd1bak`/`.cd1pg` files are kept until their retention ends.

**Prisma plan downgrade (Starter to Free)**
- P-a: W1 met, counting only days whose cloud run includes the PG dump.
- P-b: an isolated restore of a cloud-runner PG dump with identical counts and money sums (runbooks §6.4a).
- P-c: Free limits hold: ops below 50 % of 200K/month and storage below 50 % of 2 GB.
- P-d: after R1, never in the same window as R1.

## Minimum work for a stable 12-month baseline

Mandatory, in order:
1. Done 2026-12-14: live switch verified paused; #478 released.
2. Keep the switch paused; Google Ads/MRI evaluation starts only after ≥ 14 days of v2 events.
3. F9: off-host backup execution with an external heartbeat ([cloud runner](features/cloud-backup-runner.md): Cloud Run Jobs → Google Drive + R2, healthchecks.io; live since 2026-12-15, timed restore done); complete the 7-day cloud streak before retiring the Windows runner (criteria W1–W5).
4. F7: coordinated rotation. Pooled TCP LIVE 2026-12-16 ([pooled-tcp-migration](features/pooled-tcp-migration.md)). Remaining: 24 h monitoring, minute-level uptime alerting (gap), SSL-mode normalization, then R1 after ≥7 stable days (criteria R1a–R1d), then the remaining secret families.
5. F2: classify the portal visibility bound, measure authenticated latency and prove alert/capacity gates; then seek activation approval. No backfill is currently authorized.
6. F4 only after F2: disposable two-store verification, then activation approval. F5 minimum and F10 remain required before CRM writes.
7. F6 before any financial or marketing reporting.
8. F3 before `CD1_REQUEST_EXPIRY=enforce`; F8.

Optional: `vehicle_selected` in the hub fallback; automatic retry of `409` on admin edits; F12; RevOps reporting beyond 500 events; CI documentation-contradiction test.

## Rollback

Use the current deploy/rollback chain in `state.md`; do not substitute the older #478 chain or any deploy whose credential set has been retired. F2/F4/CRM remain OFF and capacity enforcement stays on throughout rollback.

## Evidence index

- F1: [features/f1-confirm-occupancy.md](features/f1-confirm-occupancy.md), [review-pr-476.md](review-pr-476.md).
- F2/F4: [features/f2-booking-mirror.md](features/f2-booking-mirror.md), [features/f4-customer-identity-linking.md](features/f4-customer-identity-linking.md).
- #478: [features/booking-commercial-ux-analytics.md](features/booking-commercial-ux-analytics.md).
- Backup/recovery: runbooks §6.
