# Current state

_Last verified: 2026-12-10. Re-verify with the commands at the end before acting._

## Production
| Item | Value |
|---|---|
| Published deploy | `6b19eba2` (env-only change on master `859f907a`: some variables made production-only, "Phase A partial") |
| Rollback target | `6b19e402` (same code, previous env). Older: `6b1918c5` (before #464) |
| Code in production | `859f907a` (PR #464 runtime isolation). master is ahead by docs/operator tooling only (#467, #468); nothing to deploy |
| Netlify site | `cardetail1`, `stop_builds=true` (no Git auto-deploys; CLI releases only) |
| Non-production deploys | visitor access Private (team login); anonymous → 401 |

## master
`332cf935` — "Engineering knowledge base shared by all agents (#467)" (docs only; merged 2026-12-10, no deploy needed). Previous: `859f907a` (#464).

## Active PRs (release candidates, in order)
| PR | Branch → base | Head | State | Notes |
|---|---|---|---|---|
| #465 | `feat/crm-phase1` → `master` | `e930187a` (rebased on `332cf935`) | implemented, draft, CI 6/6 | CRM leads + read-only customer overview. **Do not merge alone.** |
| #466 | `feat/crm-phase2` → `feat/crm-phase1` | `ec59a1cd` (rebased) | implemented, draft, CI 6/6 | Assisted booking. Contains Phase 1 compatibility fixes, so merge together with #465. Feature map: [features/crm.md](features/crm.md) |

## Recovery readiness
| Item | State |
|---|---|
| Blob backup tool | merged (#468, 2026-12-10; `git log --grep '#468'`); synthetic restore drill 9/9; daily script + policy in runbooks §6.1a (proposed: RPO 24 h, RTO 4 h, retention 30 d) |
| Production Blob backup | **taken + verified 2026-12-10** (`blobs-2026-12-10-1639.cd1bak`, sha256 `8386e56e…1989300`, 37 stores / **24,978 keys** (= sum of per-store counts and of restored keys; a "25,031" in one chat report was an arithmetic error, not data) / 5.56 MB, read window 21:39–22:30Z). Isolated in-memory restore: 24,978/24,978 byte-identical, 0 mismatches; `cd1-bookings` 509 records. Copies: `%USERPROFILE%\cd1-backups` (C: BitLocker) + `%OneDrive%\cd1-backups` |
| Scheduled backups | **active**: Task Scheduler `cd1-backup-daily` 03:00 and `cd1-backup-check` 09:00 (alert if no verified backup in 26 h), runner `C:\Projects\Cardetail1\worktrees\backup-runner` (detached master `cb52fbcf`, own `npm ci`). Secrets DPAPI in `%LOCALAPPDATA%\cd1-backup\secrets.xml` (Netlify PAT + passphrase; **no Postgres URL**). Passphrase also in the owner password manager |
| Postgres backups (Prisma Console) | **verified 2026-12-10**: Starter $10/mo, snapshots ~3-hourly, 7 days, restore to new DB; no PITR. Kept Starter (downgrade blocked: Free has no backups and the independent dump is not yet running on production) |
| Independent Postgres dump | merged (#469, master `cb52fbcf`); connection via PG* env only; synthetic drill OK (PG 16.14 client). **Not running on production: the owner skipped the Postgres URL at `-Setup`.** Unblock: re-run `-Setup` and paste the existing `DIRECT_URL` (§6.4), then `server-version`, first dump, local restore-test. Earlier finding: needs a dedicated connection string; Console "Create connection string" is disabled (10 strings, limit) and no string is provably unused (prod `DATABASE_URL` = `cursor-cardetail1-local`; `DIRECT_URL` key unidentifiable) — revocation stopped 2026-12-10; inventory in runbooks §6.4 |
| Prisma usage | Nov 22.4K ops (11% of Free 200K), 0.05 GiB (2.5% of 2 GB); Dec 1–10 7.2K |
| Postgres test restore + lineage | **not done** (owner, §6.4) |

Merge order when approved: #465 and #466 together (retarget #466 to master, or merge #466 into #465 and squash #465). Run CI on the final head, then release per `runbooks.md`. All CRM flags stay off; activation is blocked on recovery readiness (`roadmap-handoff.md`).

## Other open PRs
Roughly 40 older draft PRs (#191–#417) are **not release candidates**. They are stale and were never re-validated against current master. Examples: #417 hub hours, #414 commercial B1, #399, #394, #388, #387, the Square/Stripe line #372–#376, and many `cursor/*` branches. Do not merge or revive one without an owner decision and a rebase plus full CI.

## Verify
```powershell
git fetch origin; git log -1 --format='%h %s' origin/master
gh pr list --repo mobiledetailusa-code/cardetail1-site --state open --json number,headRefOid,baseRefName,isDraft
gh pr checks 466 --repo mobiledetailusa-code/cardetail1-site
.github/netlify-build/node_modules/.bin/netlify api getSite --data '{\"site_id\":\"d7e5f77c-1f0b-4209-a9df-3d6aae380dd0\"}'   # published_deploy
```
