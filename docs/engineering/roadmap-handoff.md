# Roadmap and current hand-off (canonical)

_Updated 2026-12-14 ET after the consolidated independent audit. Master `25f4bb00`; production deploy `6b1f9ab4`. This file is the single roadmap, release-gate list and F1–F12 closure matrix. Facts about production live in [state.md](state.md); flag meanings in [policies-and-flags.md](policies-and-flags.md)._

_This repository is public. The full audit, including security detail, credential inventory and host-level findings, is kept in owner-private storage and is not reproduced here. Do not add credential names, locations, identifiers or exploit detail to these files._

## Immediate state

- F1 is live (since `6b1ec583`, kept in `6b1f9ab4`). F2 and F4 code is live with both flags OFF.
- CRM assisted writes are OFF. Capacity guards `atomic` + confirmed enforcement are ON and must stay ON, including during rollback.
- Automatic confirmation: the deployment flag is `enforce`; the live Owner Studio switch is **unverified**. First action: an owner session confirms the switch is **paused** and records it in `state.md`.
- Public pending-review intake stays open. No historical cleanup, backfill or financial remediation is authorized.

## Release candidate

| Candidate | Verdict | Gates before release |
|---|---|---|
| #478 `2789538b` booking UX + analytics integrity | **GO** (independent review 2026-12-14: payment predicate, live availability/resume, funnel consent state, vehicle event source all corrected; CI 6/6; 232/232 focused tests) | CI 6/6 on the exact head; same-day backup `SUMMARY COMPLETE`; CLI release per runbooks §3 with `--match-head-commit`; rollback `6b1f9ab4`; smoke without production submissions; update `state.md` in the same step |

Known #478 limits: the inline hub fallback (used only when the hub bridge script fails) does not emit `vehicle_selected`; availability can change after Review (the server gates still apply); historical v1 funnel events cannot be corrected.

## Readiness decisions (2026-12-14)

| Decision | Verdict | Gate to change it |
|---|---|---|
| Release #478 | GO | Gates above |
| Activate F2 (`CD1_DURABLE_BOOKING_MIRROR`) | NO-GO | Read-only production dry-run reviewed; same-day backup; then owner approval |
| Activate F4 (`CD1_CONFLICT_SAFE_ACCOUNT_LINK`) | NO-GO | After F2; paired identity dry-run; two-store disposable verification |
| Automatic confirmation | NO-GO to run; confirm paused | F1 owner alert and pending queue validated; F5 minimum; owner decision |
| CRM assisted writes | NO-GO | F4 active; F5 minimum |
| Google Ads optimization | NO-GO | #478 live and ≥ 14 days of v2 events reconciled with real bookings |
| Marketing & Revenue Intelligence | NO-GO | F6 lineage classification; reporting beyond the 500-event window; v2 data |
| Overall production stability | GO, conditional | Stable for manually reviewed intake; P1 items F7 and F9 open |

## F1–F12 closure matrix

| # | Prio | Topic | Status | Remaining to close |
|---|---|---|---|---|
| F1 | P1 | Confirmation without verified occupancy | **Closed** (code + production) | Validate the `confirmation_occupancy_unresolved` alert and pending queue before reopening automatic confirmation |
| F2 | P1 | Durable booking mirror | Implemented, **inactive** | Production dry-run, activation, authorized backfill |
| F3 | P2 | Request-expiry shadow mode | Open | Make shadow record what enforce would do; policy for old holds before `enforce` |
| F4 | P2 | Cross-store account ownership | Implemented, **inactive** | Paired dry-run, two-store verification, activation after F2 |
| F5 | P2 | Notification delivery state | Open | Durable ambiguous-submission state, no automatic resend from it, scheduled e-mail retry |
| F6 | P1 | Historical ledger lineage | Open | Read-only lineage audit and immutable production vs synthetic classification |
| F7 | P1 | Credential exposure | Contained, not remediated | Coordinated rotation in an owner window (plan in owner-private storage) |
| F8 | P2 | Admin session hardening | Open | Detail in owner-private storage |
| F9 | P1 | Backup independence | Partial | Off-host scheduled execution, external heartbeat, 7 consecutive complete days (streak restarted 2026-12-14) + timed restore |
| F10 | P2 | Job supervision | Open | Durable heartbeat per job, external alerts, 90-day log retention |
| F11 | P2 | Documentation consistency | Corrected 2026-12-14 (had regressed after #476/#477) | Automated contradiction check in CI (optional) |
| F12 | P3 | Dependency triage | Open | Lockfile update under freeze with test/bundle rerun |

## Minimum work for a stable 12-month baseline

Mandatory, in order:
1. Confirm the live auto-confirmation switch is paused (owner session) and record it.
2. Release #478.
3. F9: off-host backup execution with an external heartbeat; complete the 7-day streak and a timed restore.
4. F7: coordinated rotation.
5. F2, then F4: dry-runs, activation, authorized backfill.
6. F5 minimum and F10 before reopening automatic confirmation or CRM writes.
7. F6 before any financial or marketing reporting.
8. F3 before `CD1_REQUEST_EXPIRY=enforce`; F8.

Optional: `vehicle_selected` in the hub fallback; automatic retry of `409` on admin edits; F12; RevOps reporting beyond 500 events; CI documentation-contradiction test.

## Rollback

`6b1f9ab4` → `6b1ec583` (F1, CRM off). Never restore a pre-F1 deploy (`6b1b4189`, `6b1b3d64`). Capacity enforcement stays on.

## Evidence index

- F1: [features/f1-confirm-occupancy.md](features/f1-confirm-occupancy.md), [review-pr-476.md](review-pr-476.md).
- F2/F4: [features/f2-booking-mirror.md](features/f2-booking-mirror.md), [features/f4-customer-identity-linking.md](features/f4-customer-identity-linking.md).
- #478: `features/booking-commercial-ux-analytics.md` (on the PR branch).
- Backup/recovery: runbooks §6.
