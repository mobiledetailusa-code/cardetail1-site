# Current state

_Verified 2026-12-19 after the F2 reconciliation-budget release (#494, F2 OFF): master `896866ea`, published deploy `6b26d910` (previous: RevOps MRI Phase 1 release #498, master `61ba1764`, deploy `6b26213a`; before that: SEO metadata release #495, master `f1250e42`, deploy `6b26073d`; before that: outbox claim release #492, master `62d75dd8`, deploy `6b257471`) (previous F1 reconcile release `6b22e587`, validation in "Validation 2026-12-17"), production deployment variables listed by name/value for non-secret flags only. Canonical roadmap, release gates and F1–F12 closure matrix: [roadmap-handoff.md](roadmap-handoff.md)._

## Production
| Item | Value |
|---|---|
| Published deploy | `6b26d910631184e23fb9ca33` (2026-12-19 19:39Z, CLI release per runbooks §3, master `896866ea` = #494: F2 reconciliation adaptive budget, ETag change detection, `noProgress` alert, F1+F2 event reason, My Garage skips `occupancy-claim/` bodies; 88 functions, 0 null `bd`, none missing/shrunk, 0 link entries, 4 schedules, `customerPayments=false`; no env/flag change, `CD1_DURABLE_BOOKING_MIRROR=false`; same-day backup Windows `SUMMARY COMPLETE` 01:09). **Rollback: `6b26213a`** (same env). F2 pre-activation checks and 72 h plan: [f2-reconciliation-budget.md](features/f2-reconciliation-budget.md). Contains `6b26213ae4834a6ef01a3fa9` (2026-12-19 ~06:40Z, CLI release per runbooks §3, master `61ba1764` = #498, MRI Phase 1: RevOps funnel and queue views, bounded concurrent reads, explicit coverage; 88 functions, 0 null `bd`, none missing/shrunk, 0 link entries; no env/flag change; production p50/p95 3.6/3.9 s per tab load, 30-day coverage complete, 1,037 events). **Rollback: `6b26073d`** (same env). Contains `6b26073d31db1efc9a3020cd` (2026-12-19 ~04:40Z, CLI release per runbooks §3, master `f1250e42` = #495: static SEO only. Home title/description cover North Jersey, home links to 9 Hudson towns, Bergen hub title, town titles and descriptions regenerated. URLs, canonicals, sitemap (73), JSON-LD, prices, consent, tracking and booking were verified unchanged against the pre-release pages; 88 functions, 0 null `bd`, none missing/shrunk, 0 link entries; no env/flag change). Rollback was `6b257471`. Contains `6b25747166665c87051b41f3` (2026-12-18 18:16Z, CLI release per runbooks §3, master `62d75dd8` = #492: outbox claim `maxWait`/`timeout` 5 s, transient DB errors return 503 `db_unavailable` without platform replay; 88 functions, 0 null `bd`, none missing/shrunk, 0 link entries, 4 schedules, `customerPayments=false`; no env/flag change). **Rollback: `6b22e587`** (same env). 48 h monitoring until 2026-12-20 18:16Z ([pooled-tcp-migration.md](features/pooled-tcp-migration.md)). Contains `6b22e58764c56fcd585b6d4e` (2026-12-16 19:42Z, CLI release per runbooks §3, master `ed910a35` = #487: F1 occupancy reconciliation opens the strong slot index with site credentials in scheduled functions; sweep reconciliation verified successful, heartbeat UP, 0 open incidents by authenticated read). Contains `6b22c90a` (master `110bf63f` = #486 squash on top of #484 `728020e2`): F10 scheduled-job heartbeats + 90-day operational event log ACTIVE (`CD1_HC_PING_KEY` secret + `CD1_OPS_EVENT_LOG=1`, production context only; events verified persisted). 88 functions, 0 null `bd`, none missing/shrunk, 0 link entries, 4 schedules. Runtime database connection unchanged: pooled TCP |
| Previous deploy (immediate rollback) | `6b22c90a761bfa91da24859c` (#486; sweep reconciliation unreadable). Before it `6b22ba6ee25b26fbef2d9c73` (#484 only; events not written). Monitoring-free target: `6b21fa3d` (F7 P1, master `bcbb0849`; dedicated application credential, valid after R1). Older `6b20754d` (legacy credential) is invalid after R1 |
| F1 rollback target | `6b1f9ab4a1af3e0be44a08ff` (master `25f4bb00`, F1 + F2/F4 code, flags OFF). Next: `6b1ec583` (F1 only). Do **not** roll back to `6b1b4189` or `6b1b3d64`: both predate F1 |
| Netlify site | `stop_builds=true` (no Git auto-deploys; CLI releases only) |
| Post-release checks 2026-12-14 | home/sitemap/`recent-work` 200; `tech-auth` invalid 401; `db-health` configured + reachable; `stripe-config` customerPayments=false; availability `available` and a live selection returns matching date/window; v2 funnel definition served; with Analytics denied no funnel/checkout session keys are stored; Hudson hub delegates to the embedded booking (`cars`) on mobile. No production booking submitted |
| Validation 2026-12-17 (#487 + F10) | Backup manifests decrypted and verified: Windows `blobs-2026-12-16-030002` and `-152546` and the cloud copy of 2026-12-16 20:23Z each list 37 stores, **0 `cd1-ops-events`**, 0 unclassified; cloud Drive and R2 copies identical. First natural `attribution-retention-purge` 2026-12-17 09:17Z: `purge { deleted: 0 }`, `{ candidates: 0, purged: 0 }`, `job.run` event `success` 200 persisted, healthchecks check UP (no longer new). All 6 healthchecks UP on 2026-12-18. Blob runtime-context warnings in that function fall back to site credentials as designed |
| Non-production deploys | visitor access Private (team login); anonymous → 401 |
| Database credentials | Production context: dedicated application credential (pooled + direct forms). Backups: separate dedicated credential. Legacy credential still valid (kept ≥7 days for rollback) and still set in the `deploy-preview`, `branch-deploy` and `dev` contexts and baked into every deploy before `6b21fa3d`. Inventory with identifiers: owner-private record |
| Post-release checks 2026-12-16 | `db-health` 200 reachable (cold 2.0 s, warm 0.2–0.6 s); `recent-work` 200; `tech-auth` invalid 401; `stripe-config` customerPayments=false; home 200; `twilio-outbox-worker` and `request-expiry-sweep` scheduled runs after the release completed without errors; 5 of 45 database backends; 0 stuck SMS leases. **No live Stripe webhook traffic** occurred (0 events in the previous 7 days), so the webhook path is not yet proven in production on pooled TCP (idempotency validated only on isolated infrastructure) |

## master
`896866ea` — F2 reconciliation budget (#494, F2 OFF), on top of `61ba1764` — RevOps MRI Phase 1 (#498), on top of `f1250e42` — SEO metadata + Hudson town links (#495), on top of `62d75dd8` (#492) and `bcbb0849` — Accelerate → pooled TCP runtime (#482), on top of `148ec19f` — booking UX and analytics integrity (#478), on top of `25f4bb00` (#477 F2/F4) and `fd2c5336` (#476 F1).

## Active PRs (release candidates)
| PR | Head | State |
|---|---|---|
| — | — | No release candidate open. #478 merged and released 2026-12-14 |

Behaviour note for #477 (live with F2 OFF): booking writes are now conditional on the stored version. A concurrent change returns `409 version_conflict` on admin/booking paths. `stripe-webhook` maps the same conflict to `500` with `retryable: true` (not 409), so Stripe redelivers. Signature failure 400, missing webhook secret 503.

## Recovery readiness
| Item | State |
|---|---|
| Blob backup tool | merged (#468, 2026-12-10; `git log --grep '#468'`); synthetic restore drill 9/9; daily script + policy in runbooks §6.1a (proposed: RPO 24 h, RTO 4 h, retention 30 d) |
| Production Blob backup | **taken + verified 2026-12-10** (`blobs-2026-12-10-1639.cd1bak`, sha256 `8386e56e…1989300`, 37 stores / **24,978 keys** (= sum of per-store counts and of restored keys; a "25,031" in one chat report was an arithmetic error, not data) / 5.56 MB, read window 21:39–22:30Z). Isolated in-memory restore: 24,978/24,978 byte-identical, 0 mismatches; `cd1-bookings` 509 records. Copies: `%USERPROFILE%\cd1-backups` (C: BitLocker) + `%OneDrive%\cd1-backups` |
| Scheduled backups | Windows Task Scheduler on the owner PC (`cd1-backup-daily` 03:00, `cd1-backup-check` 09:00), both last result 0 on 2026-12-14. **Depends on the owner PC being on.** Log evidence: `SUMMARY COMPLETE` on 12-11 (20:31, manual), 12-12 (22:04, not the 03:00 slot), **none on 12-13**, 12-14 (00:14 PARTIAL: Blob export 403; 01:31 COMPLETE; 03:00 COMPLETE with both components already verified). Details §6.7. **2026-12-17: no Windows backup**: `cd1-backup-daily` started 03:01 local on PC wake-up and was stopped by its 3 h execution limit at 06:01 (PC in standby, no log line); `cd1-backup-check` 09:12 returned 1 (alert worked). Task settings not changed (WakeToRun off, battery stop on) |
| Cloud backup runner | **live 2026-12-15** ([features/cloud-backup-runner.md](features/cloud-backup-runner.md)): Cloud Run Jobs `backup` daily 05:30 ET + `verify-remote` Sunday 08:00 ET, image rebuilt 2026-12-16 from master `ed910a35` and pinned by digest on both jobs (only the image changed; previous image from `7bd7a22b` kept for rollback; excludes `cd1-ops-events`). Windows runner worktree moved to `ed910a35` the same day (previous commit tagged locally `backup-runner-prev-4c3c23d5`); destinations Workspace Shared Drive (writer = Contributor) + R2 (30 d lock); healthchecks heartbeat. First run 12-15 COMPLETE and identical to the Windows backup; timed restore 5.8 s. Windows runner stays until 7 consecutive complete cloud days. **Cloud streak (healthchecks `SUMMARY COMPLETE`, each run downloads both destinations and compares SHA-256):** 12-15 (09:14Z scheduled first run + 2 supervised), 12-16 (11:14Z scheduled + 20:23Z supervised), 12-17 (11:15Z scheduled), 12-18 (11:14Z scheduled, execution started by the scheduler service account) = **4 consecutive days** (automatic-only streak 3: 12-16..12-18), no failure pings; `VERIFY OK` pings 12-15, 12-16, 12-17 (manual verify-remote runs); first scheduled weekly verify-remote 2026-12-20 |
| Postgres backups (Prisma Console) | **verified 2026-12-10**: Starter $10/mo, snapshots ~3-hourly, 7 days, restore to new DB; no PITR. Kept Starter (downgrade blocked: Free has no backups and the independent dump is not yet running on production) |
| Independent Postgres dump | **WORKING since 2026-12-11**: production identity pinned (identifier kept in owner-private records; BookingRecord 8,758 = Studio), first dump restored into an isolated local DB with identical counts and money sums (runbooks §6.4a). Prisma Starter retained. **Consecutive-day streak:** 12-11, 12-12, then a gap on 12-13; the 7-day downgrade streak restarts on 2026-12-14 |
| Prisma usage | Nov 22.4K ops (11% of Free 200K), 0.05 GiB (2.5% of 2 GB); Dec 1–10 7.2K |
| Postgres test restore | **PASSED 2026-12-11** (isolated local DB, identical counts/sums; runbooks §6.4a). Lineage/test-data audit pending (§6.7) |


## Production deployment flags (verified 2026-12-14)
Deployment variables, production context: `CD1_REQUEST_CAPACITY_MODE=atomic`, `CD1_CONFIRMED_CAPACITY_ENFORCEMENT=true`, `CD1_DURATION_ENFORCEMENT=enforce`, `CD1_FLEXIBLE_ARRIVAL_START=enforce`, `CD1_AUTO_CONFIRMATION=enforce`, `CD1_AUTO_CONFIRM_GEOGRAPHY=enforce`, `CD1_REQUEST_EXPIRY=shadow`, `CD1_CRM_ASSISTED_BOOKING=false`, `CD1_CRM_PROPOSAL_VALIDITY_HOURS=4`, `CD1_CRM_PROPOSAL_MIN_LEAD_HOURS=2`, `CD1_DURABLE_BOOKING_MIRROR=false`, `CD1_CONFLICT_SAFE_ACCOUNT_LINK=false`, `CD1_AD_ATTRIBUTION_CAPTURE/REPORT/RETENTION_PURGE=on`.

## Automatic confirmation: two separate controls
| Control | Where | State |
|---|---|---|
| Deployment flag `CD1_AUTO_CONFIRMATION` | Netlify environment, frozen into each deploy; changing it needs a republish | `enforce` (verified 2026-12-14) |
| Live emergency switch (running / paused) | Owner Studio → booking policy; stored at runtime, takes effect without a deploy | **paused** (read with the owner session 2026-12-14, before the #478 release). Must stay paused |

Auto-confirmation acts only when the flag is `enforce` **and** the switch is running. Pausing the switch is the emergency stop; the flag is not.

## CRM release verification (2026-12-10)
- Pre-release: fresh Blob backup `blobs-2026-12-10-1802.cd1bak` verify OK + 2 copies; Prisma snapshot 16:15 Completed.
- #466 retargeted to master, 31 files, CI 6/6 on `f99c4163`, squash-merged pinned → `755e1475` (tree identical to tested head).
- Gates OFF deploy `6b1b3d64`, then activation deploy `6b1b4189`: all functions bundled (0 null `bd`), 4 schedules; home 200, sitemap pages 200, `db-health` configured+reachable, availability `available`, `stripe-config` customerPayments false, admin endpoints 401 unauthenticated, `tech-auth` invalid 401, `crm-proposal` invalid link 404 `invalid_link`.
- Write paths, STOP, consent and duplicate prevention: 125/125 CRM tests + 82/82 notification/STOP/outbox tests with isolated synthetic data. No production records written.
- Authenticated Owner Studio → More → "Leads & follow-ups": verified 2026-12-10 with the owner session (loads from `admin-crm`, 0 leads, no errors; read-only, nothing written).
- Residual risk accepted by owner for this migration-free release: Postgres restore relies on Prisma Starter snapshots only.

## Other open PRs
Roughly 40 older draft PRs (#191–#417) are **not release candidates**. They are stale and were never re-validated against current master. Examples: #417 hub hours, #414 commercial B1, #399, #394, #388, #387, the Square/Stripe line #372–#376, and many `cursor/*` branches. Do not merge or revive one without an owner decision and a rebase plus full CI.

## Verify
```powershell
git fetch origin; git log -1 --format='%h %s' origin/master
gh pr list --repo mobiledetailusa-code/cardetail1-site --state open --json number,headRefOid,baseRefName,isDraft
gh pr checks 478 --repo mobiledetailusa-code/cardetail1-site
.github/netlify-build/node_modules/.bin/netlify api getSite --data '{\"site_id\":\"d7e5f77c-1f0b-4209-a9df-3d6aae380dd0\"}'   # published_deploy
```
