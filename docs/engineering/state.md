# Current state

_Last verified: 2026-12-10. Re-verify with the commands at the end before acting._

## Production
| Item | Value |
|---|---|
| Published deploy | `6b19eba2` (env-only change on master `859f907a`: some variables made production-only, "Phase A partial") |
| Rollback target | `6b19e402` (same code, previous env). Older: `6b1918c5` (before #464) |
| Code in production | `859f907a` (PR #464 runtime isolation). master is ahead by docs/tooling only (#467, #468), not deployed |
| Netlify site | `cardetail1`, `stop_builds=true` (no Git auto-deploys; CLI releases only) |
| Non-production deploys | visitor access Private (team login); anonymous → 401 |

## master
`332cf935` — "Engineering knowledge base shared by all agents (#467)" (docs only; merged 2026-12-10, no deploy needed). Previous: `859f907a` (#464).

## Active PRs (release candidates, in order)
| PR | Branch → base | Head | State | Notes |
|---|---|---|---|---|
| #465 | `feat/crm-phase1` → `master` | `e930187a` (rebased on `332cf935`) | implemented, draft; CI re-run after rebase | CRM leads + read-only customer overview. **Do not merge alone.** |
| #466 | `feat/crm-phase2` → `feat/crm-phase1` | `ec59a1cd` (rebased) | implemented, draft; CI re-run after rebase | Assisted booking. Contains Phase 1 compatibility fixes, so merge together with #465. Feature map: [features/crm.md](features/crm.md) |
| #468 | `ops/recovery-readiness` → `master` | see PR | implemented, draft | Encrypted Blob backup/restore tool + runbook §6. No runtime change; merge needs no deploy |

## Recovery readiness
| Item | State |
|---|---|
| Blob backup tool | implemented (#468); synthetic restore drill 7/7 on 2026-12-10 |
| Production Blob backup | **not taken** (owner, runbooks §6.1) |
| Postgres backups (Prisma Console) | **unverified** (owner, §6.4) |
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
