# Roadmap and current hand-off (canonical)

_Updated 2026-12-14 ET after the consolidated independent audit. Master `148ec19f`; production deploy `6b20754d` (#478 released). This file is the single roadmap, release-gate list and F1–F12 closure matrix. Facts about production live in [state.md](state.md); flag meanings in [policies-and-flags.md](policies-and-flags.md)._

_This repository is public. The full audit, including security detail, credential inventory and host-level findings, is kept in owner-private storage and is not reproduced here. Do not add credential names, locations, identifiers or exploit detail to these files._

## Immediate state

- F1 is live (since `6b1ec583`). F2 and F4 code is live with both flags OFF. #478 (booking UX + analytics integrity) is live since `6b20754d`.
- CRM assisted writes are OFF. Capacity guards `atomic` + confirmed enforcement are ON and must stay ON, including during rollback.
- Automatic confirmation: the deployment flag is `enforce`; the live Owner Studio switch is **paused** (verified 2026-12-14). It stays paused until the gates below are met.
- Public pending-review intake stays open. No historical cleanup, backfill or financial remediation is authorized.

## Last release

#498 `3adbf6b0` → squash `61ba1764` → deploy `6b26213a` (2026-12-19), MRI Phase 1 (RevOps load and coverage). Gates met: exact-head CI 6/6 (`full-test` passed on rerun; the one failure was the unrelated concurrent-checkout test in `booking-preview-isolation`), `SUMMARY COMPLETE` 2026-12-19 01:09, production dry-run clean. Rollback `6b26073d`. Production: p50 3.6 s / p95 3.9 s per tab load (20 samples); 30-day coverage complete (1,037 events; the old code counted 500 silently).

Before: #495 `53145aca` → squash `f1250e42` → deploy `6b26073d` (2026-12-19), static SEO only. Gates met: exact-head CI 6/6, same-day `SUMMARY COMPLETE` (2026-12-18 03:57), production dry-run clean. Rollback `6b257471`. Both Google Ads campaigns stay paused (owner decision 2026-12-18).

Previous: #478 `2789538b` → squash `148ec19f` → deploy `6b20754d` (2026-12-14). Gates met: exact-head CI 6/6, same-day `SUMMARY COMPLETE`, live switch paused, F2/F4/CRM OFF, `atomic` + enforcement ON. Post-release checks in `state.md`. Rollback `6b1f9ab4`.

Known #478 limits: the inline hub fallback (used only when the hub bridge script fails) does not emit `vehicle_selected`; availability can change after Review (the server gates still apply); historical v1 funnel events cannot be corrected.

## Readiness decisions (2026-12-14)

| Decision | Verdict | Gate to change it |
|---|---|---|
| Release #478 | Done (2026-12-14) | — |
| Activate F2 (`CD1_DURABLE_BOOKING_MIRROR`) | READY FOR OWNER DECISION | #494 live with F2 OFF (`6b26d910`); ETag + preservation checks passed 2026-12-19 (re-run `scripts/f2-preactivation-check.js` on the day); same-day backup; owner approval; 72 h plan in [features/f2-reconciliation-budget.md](features/f2-reconciliation-budget.md) |
| Activate F4 (`CD1_CONFLICT_SAFE_ACCOUNT_LINK`) | NO-GO | After F2; paired identity dry-run; two-store disposable verification |
| Automatic confirmation | NO-GO to run; confirm paused | F1 owner alert and pending queue validated; F5 minimum; owner decision |
| CRM assisted writes | NO-GO | F4 active; F5 minimum; CRM contact matching on the two-factor rule (mandatory, see [features/crm.md](features/crm.md)) |
| Google Ads optimization | NO-GO | #478 live and ≥ 14 days of v2 events reconciled with real bookings |
| Marketing & Revenue Intelligence | NO-GO | F6 lineage classification; reporting beyond the 500-event window; v2 data |
| Overall production stability | GO, conditional | Stable for manually reviewed intake; P1 items F7 and F9 open |

## F1–F12 closure matrix

| # | Prio | Topic | Status | Remaining to close |
|---|---|---|---|---|
| F1 | P1 | Confirmation without verified occupancy | **Closed** (code + production) | Validate the `confirmation_occupancy_unresolved` alert and pending queue before reopening automatic confirmation |
| F2 | P1 | Durable booking mirror | **Active in production** since 2026-12-21 00:34Z (deploy `6b287021`, `CD1_DURABLE_BOOKING_MIRROR=true`); 72 h window closed 2026-12-24 00:34Z with verdict GO (sweep 288/288 runs, 0 bad ticks, preservation passed); still ON in deploy `6b2d0171` | Secondary alert route for reconciliation is **missing**: build the e-mail route in [features/f2-reconciliation-budget.md](features/f2-reconciliation-budget.md) (Alert routing); authorized backfill |
| F3 | P2 | Request-expiry shadow mode | Open | Make shadow record what enforce would do; policy for old holds before `enforce` |
| F4 | P2 | Cross-store account ownership | Implemented, **inactive** | Paired dry-run, two-store verification, activation after F2. **Mandatory before activation:** validate both F4 alert routes, a primary (Healthchecks `/fail`) and a secondary (owner e-mail, the same route planned for F2), each proven end to end with a synthetic failure that sends no customer message. Without both, F4 is not activated Status 2026-12-28: primary route **proven** (one synthetic `/fail` on the `request-expiry-sweep` check: owner DOWN e-mail 1 s later, UP e-mail after the next scheduled run, no booking or customer touched); secondary route = draft PR, flag off, not proven; disposable two-store verification **passed** (feature doc); link reversal procedure documented (feature doc); paired production inventory (#489) still to be re-run |
| F5 | P2 | Notification delivery state | Released 2026-12-28 as deploy `6b31c140`, **inactive** (`CD1_NOTIFICATION_DELIVERY_STATE` absent; migration `20261228120000` applied); next = close event B observation, then owner-authorized activation | Durable ambiguous-submission state, no automatic resend from it, scheduled e-mail retry inside Resend's 24 h idempotency window, owner view, 180-day retention. See [features/f5-notification-delivery-state.md](features/f5-notification-delivery-state.md). Activation: merge, migration and deploy are separate owner events, then the gate |
| F6 | P1 | Historical ledger lineage | Open | Read-only lineage audit and immutable production vs synthetic classification |
| F7 | P1 | Credential exposure | In progress: backups and production runtime moved to dedicated new credentials (2026-12-15/16, deploy `6b21fa3d`); legacy credential revocation (R1) pending ≥7 stable days | Coordinated rotation in an owner window (plan in owner-private storage) |
| F8 | P2 | Admin session hardening | Open | Detail in owner-private storage |
| F9 | P1 | Backup independence | Partial; cloud runner LIVE 2026-12-15 (schedules enabled), both runners synced 2026-12-16 to master `ed910a35` (excludes `cd1-ops-events`, verified by decrypted manifest 2026-12-17); cloud streak 3 consecutive COMPLETE days (12-15..12-17); Windows runner in parallel (missed 12-17, PC standby) ; 2026-12-24: scheduled cloud runs completed every day 12-15..12-24 (W1 met since 12-21), Windows runner still on in parallel (it missed 12-17 and 12-22, PC asleep) | Exit criteria W1–W5 below |
| F10 | P2 | Job supervision | **Active** (#484/#486/#487, deploy `6b22e587`): 4 scheduled-function heartbeats + backup/verify heartbeats all UP; 90-day event log writing; first natural retention purge 2026-12-17 09:17Z succeeded (0 deleted) with heartbeat and `job.run` event | Gaps in [features/f10-job-supervision.md](features/f10-job-supervision.md) (function logs 7 d; no error-rate/Stripe/saturation alerts; no read UI) |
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

## Marketing & Revenue Intelligence priority (2026-12-18)

**P1: RevOps dashboard ~29 s.** `revenue-admin?view=dashboard` made ~730 sequential Blob calls (30 day listings, ≤500 event reads, ≤600 opportunity reads) and answered just under the function limit, so the admin tab aborted at its 10 s client timeout. Days are read newest-first, but the 500-event cap stopped **silently**: the day cut by the cap was an arbitrary subset and older days counted zero. **Resolved by #498 (live 2026-12-19, deploy `6b26213a`):** bounded concurrent reads inside a time budget, declared coverage with lower bounds, separate funnel and queue views. Production p95 3.9 s. Results and the v2 reassessment are in `features/mri-phase1-revops.md`.

**MRI Phase 1 close-out (2026-12-19):** v2 validated end to end in production with QA traffic; emission, storage, v2 classification and QA exclusion confirmed. Confirmed through the authenticated admin endpoint: complete coverage, 12 QA excluded, v2 at 0. The 12-14 "collapse" is not a collection fault: the baseline was small, and there is no consent-free counter (see the feature map). **Next MRI items (not authorized yet):** Phase 2 unified channel/funnel/revenue panel (plan in `features/mri-phase1-revops.md`); read-time QA exclusion of the two `release_gate_preview` records (no data change); GA4 QA filter (owner); reassess v2 at ≥ 30 consented starts.

## Minimum work for a stable 12-month baseline

Mandatory, in order:
1. Done 2026-12-14: live switch verified paused; #478 released.
2. Keep the switch paused; Google Ads/MRI evaluation starts only after ≥ 14 days of v2 events.
3. F9: off-host backup execution with an external heartbeat ([cloud runner](features/cloud-backup-runner.md): Cloud Run Jobs → Google Drive + R2, healthchecks.io; live since 2026-12-15, timed restore done); complete the 7-day cloud streak before retiring the Windows runner (criteria W1–W5).
4. F7: coordinated rotation. Pooled TCP LIVE 2026-12-16 ([pooled-tcp-migration](features/pooled-tcp-migration.md)). Remaining: 24 h monitoring, minute-level uptime alerting (gap), SSL-mode normalization, then R1 after ≥7 stable days (criteria R1a–R1d), then the remaining secret families.
5. F2, then F4: dry-runs, activation, authorized backfill.
6. F5 minimum and F10 before reopening automatic confirmation or CRM writes.
7. F6 before any financial or marketing reporting.
8. F3 before `CD1_REQUEST_EXPIRY=enforce`; F8.
9. Selective encryption of admin-only fields (envelope encryption, separate key scoped to admin functions, no customer contact fields): on the roadmap, **conditional on individual admin identities** (F8 / per-person admin principals with read audit) being live first. Not before F5 observation closes.

Optional: `vehicle_selected` in the hub fallback; automatic retry of `409` on admin edits; F12; RevOps reporting beyond 500 events; CI documentation-contradiction test.

## Rollback

`6b20754d` → `6b1f9ab4` (pre-#478) → `6b1ec583` (F1 only, CRM off). Never restore a pre-F1 deploy (`6b1b4189`, `6b1b3d64`). Capacity enforcement stays on.

## Evidence index

- F1: [features/f1-confirm-occupancy.md](features/f1-confirm-occupancy.md), [review-pr-476.md](review-pr-476.md).
- F2/F4: [features/f2-booking-mirror.md](features/f2-booking-mirror.md), [features/f4-customer-identity-linking.md](features/f4-customer-identity-linking.md).
- #478: [features/booking-commercial-ux-analytics.md](features/booking-commercial-ux-analytics.md).
- Backup/recovery: runbooks §6.
