# Current state

_Git state verified 2026-12-12 (master `97f67109`). Published deploy `6b1b4189` and flags were last independently recorded 2026-12-11; production access was unavailable during containment, so re-verify them before acting._

## Production
| Item | Value |
|---|---|
| Published deploy | `6b1b4189` (2026-12-10, master `755e1475` = #466 CRM; CRM **active**: `CD1_CRM_ASSISTED_BOOKING=true`, validity 4 h, min lead 2 h) |
| Rollback target | `6b1b3d64` (same code, CRM gates OFF). It still contains F1 and is not a confirmation-safety rollback. Pre-CRM: `6b19eba2` (master `859f907a`) |
| Code in production | `755e1475` (#465+#466 squashed). 88 functions (+`admin-crm`, `crm-proposal`), 4 schedules |
| Netlify site | `cardetail1`, `stop_builds=true` (no Git auto-deploys; CLI releases only) |
| Non-production deploys | visitor access Private (team login); anonymous → 401 |

## master
`97f67109` — recovery implementation closure (#475). Production remains an older deploy.

## Active PRs (release candidates)
Draft PR #476 (`fix/f1-confirm-occupancy`): F1 confirmation/occupancy remediation. Claude handoff head `f45146ed` had CI 6/6; subsequent independent changes require fresh CI before review or release.

## Recovery readiness
| Item | State |
|---|---|
| Blob backup tool | merged (#468, 2026-12-10; `git log --grep '#468'`); synthetic restore drill 9/9; daily script + policy in runbooks §6.1a (proposed: RPO 24 h, RTO 4 h, retention 30 d) |
| Production Blob backup | **taken + verified 2026-12-10** (`blobs-2026-12-10-1639.cd1bak`, sha256 `8386e56e…1989300`, 37 stores / **24,978 keys** (= sum of per-store counts and of restored keys; a "25,031" in one chat report was an arithmetic error, not data) / 5.56 MB, read window 21:39–22:30Z). Isolated in-memory restore: 24,978/24,978 byte-identical, 0 mismatches; `cd1-bookings` 509 records. Copies: `%USERPROFILE%\cd1-backups` (C: BitLocker) + `%OneDrive%\cd1-backups` |
| Scheduled backups | **active**: `cd1-backup-daily` 03:00 (BLOB + PG independent), `cd1-backup-check` 09:00 (alerts unless both < 26 h); runner `worktrees\backup-runner` at master `4c3c23d5`; 30-day retention; copies C: (BitLocker) + OneDrive. Details §6.7 |
| Postgres backups (Prisma Console) | **verified 2026-12-10**: Starter $10/mo, snapshots ~3-hourly, 7 days, restore to new DB; no PITR. Kept Starter (downgrade blocked: Free has no backups and the independent dump is not yet running on production) |
| Independent Postgres dump | **WORKING 2026-12-11**: production identity pinned (system id `7663705647851110431`, BookingRecord 8,758 = Studio), first dump verified and restored into an isolated local DB with identical counts and money sums (runbooks §6.4a). Daily PG runs from 2026-12-12 03:00. Prisma Starter retained until 7 consecutive `SUMMARY COMPLETE` days + restore passed. |
| Prisma usage | Nov 22.4K ops (11% of Free 200K), 0.05 GiB (2.5% of 2 GB); Dec 1–10 7.2K |
| Postgres test restore | **PASSED 2026-12-11** (isolated local DB, identical counts/sums; runbooks §6.4a). Lineage/test-data audit pending (§6.7) |


## Production flags (last verified 2026-12-11, production context; not re-verified during 2026-12-12 containment)
CD1_AD_ATTRIBUTION_CAPTURE=on, CD1_AD_ATTRIBUTION_REPORT=on, CD1_AD_ATTRIBUTION_RETENTION_PURGE=on, CD1_AUTO_CONFIRMATION=enforce, CD1_AUTO_CONFIRM_GEOGRAPHY=enforce, CD1_CONFIRMED_CAPACITY_ENFORCEMENT=true, CD1_CRM_ASSISTED_BOOKING=true, CD1_CRM_PROPOSAL_MIN_LEAD_HOURS=2, CD1_CRM_PROPOSAL_VALIDITY_HOURS=4, CD1_DURATION_ENFORCEMENT=enforce, CD1_FLEXIBLE_ARRIVAL_START=enforce, CD1_REQUEST_CAPACITY_MODE=atomic, CD1_REQUEST_EXPIRY=shadow, CUSTOMER_TRANSACTIONAL_SMS_ENABLED=true, OWNER_STUDIO_ENABLED=false, TWILIO_ENABLED=true, TWILIO_OUTBOX_ENABLED=true, TWILIO_PRODUCTION_SENDS_ENABLED=true. Absent (= off): CD1_CRM_VERBAL_SMS_CONSENT, CD1_SMS_VERBAL_OPTIN_CAMPAIGN_VERIFIED.

## Containment status 2026-12-12
No containment change was made. Owner Studio was not authenticated, so automatic confirmation could not be paused. `CD1_CRM_ASSISTED_BOOKING` is deployment-frozen; disabling it requires a republish/restore, which was outside the no-deploy authorization. Public pending-review intake was not changed. Treat automatic, manual and CRM confirmation as exposed to F1 until containment is verified or #476 is released.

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
gh pr checks 476 --repo mobiledetailusa-code/cardetail1-site
.github/netlify-build/node_modules/.bin/netlify api getSite --data '{\"site_id\":\"d7e5f77c-1f0b-4209-a9df-3d6aae380dd0\"}'   # published_deploy
```
