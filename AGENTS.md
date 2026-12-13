# AGENTS.md — mandatory rules for every coding agent (Codex, Claude, others)

Cardetail1 (cardetail1.com): a mobile detailing business in NJ/NY/CT. Static site plus Netlify Functions, Netlify Blobs and Postgres (Prisma).
Repository: `mobiledetailusa-code/cardetail1-site`, default branch `master`.

**Read first:** `docs/engineering/README.md`. It indexes state, architecture, flags, runbooks, the roadmap and the feature maps.

## 1. Scope and priority
- Finish what is open before starting anything new. The current priority list is `docs/engineering/roadmap-handoff.md`.
- Make no unrequested refactors and no drive-by changes. Open a separate PR for unrelated fixes.
- Update the knowledge base in the same PR as the change. Keep it incremental; never write a parallel report.

## 2. Security and privacy (never negotiable)
- Never write secrets, tokens, passwords, connection strings, customer names, phones, e-mails or addresses. That covers code, tests, docs, commits, PR text and logs. Use synthetic data only (phones `201555-01xx`, e-mails `@example.com`).
- Never read or print production secrets. Never copy production data to a local or test environment. Production backups/exports and restores are owner-run only (`docs/engineering/runbooks.md` §6); backup files never live inside a repository.
- Never run tests in a checkout whose `.env` points at production (see `docs/engineering/runbooks.md` → Test isolation).
- Do not weaken: admin authentication, runtime isolation (`netlify/lib/runtime-isolation.js`), `guarded-blobs.js`, STOP suppression, consent checks, or the financial and capacity safeguards.

## 3. Production safety
- **CRM:** LIVE since 2026-12-10 (`CD1_CRM_ASSISTED_BOOKING=true`, deploy `6b1b4189`; flag state last independently recorded 2026-12-11). `6b1b3d64` has the same code with CRM gates off, but it still contains the F1 occupancy defect and is not a safety rollback for confirmation. Verbal SMS consent gates stay OFF until the A2P campaign is verified. Changes follow `runbooks.md` §6.6. Never touch the backup tasks `cd1-backup-daily` / `cd1-backup-check` or `%LOCALAPPDATA%\cd1-backup` without the owner.
- **Backups:** daily Blob + Postgres backups run from `worktrees\backup-runner` (runbooks §6.7). Do not change the scheduled tasks, `%LOCALAPPDATA%\cd1-backup` (secrets, identity pin) or the backup folders without the owner. Any credential rotation must update the runner the same day (§6.7). Keep Prisma Starter until the §6.7 downgrade gate is met.
- **No production change without the owner's explicit approval for that exact action.** That covers deploys, env vars, feature flags, DB migrations, Twilio/Stripe/Google settings and messages to customers.
- **Database:** never run `prisma migrate dev`, `migrate reset` or `db push` against a shared or production database. Schema changes need a migration PR plus the owner's approval, and recovery readiness must be confirmed first (`runbooks.md` → Recovery).
- **Feature flags:** new behaviour ships **disabled**. Absent means off. Activation is a separate, owner-approved step, recorded in `policies-and-flags.md`.
- Never fabricate customer acts: digital acceptance, SMS/marketing consent, phone verification or payments.
- No spending (ads, paid APIs, services) without explicit approval.

## 4. Engineering rules
- **Money:** prices come from the server catalog only. Use the existing payment/ledger services. Never write to the ledger from new code paths.
- **Capacity:** every booking goes through `checkout-capacity` (`createWithCapacity`, the atomic mode in production). There is no second booking store.
- **Open production defect:** F1 remediation is implemented only on draft PR #476; until it is merged, deployed and independently verified, production confirmation safety is not established. See `docs/engineering/features/f1-confirm-occupancy.md`.
- **Production confirmation requires capacity protection:** keep `CD1_REQUEST_CAPACITY_MODE=atomic`, `CD1_CONFIRMED_CAPACITY_ENFORCEMENT=true`, and a configured, reachable production Postgres. Never turn off capacity enforcement to roll back. Verify effective containment of automatic and manual confirmation and assisted-booking writes before restoring any deploy vulnerable to F1. Preserve public pending-review intake.
- **Blobs:** writes use conditional writes (`onlyIfNew` / `onlyIfMatch` etag CAS). All access goes through `guarded-blobs.js`.
- **Notifications:** use `booking-transactional-notifications.js` with its ledger, channel claims and SMS outbox idempotency keys. Do not add a new provider.
- **Inventory tests:** a new file under `netlify/functions` or `netlify/lib` must be added to the allowlist tests. A new admin tab must be added to `tests/admin-lite-navigation.test.js`. Details are in `runbooks.md`.

## 5. Tests and CI
- Local: `node --require ./tests/support/test-isolation.cjs --test <files>`. Always use the isolation preload.
- CI is mandatory. All six checks must pass on the final head: `integration / netlify-build`, `stripe-test-mode`, `portal-parity`, `financial-invariants`, `migrations` and `full-test` (`full-test` includes Postgres).
- Local full runs have known environmental failures: Postgres-only suites, plus CRLF hash pins in `brand-consolidation`. Compare failures by test name against `master`. Never mark a test skip or `.only` to get green.

## 6. Git and release
- Branch from a freshly fetched `origin/master` (`git fetch origin` first). Open a draft PR. Merge only with the owner's approval: squash with `--match-head-commit <sha>`.
- Commit only your own files. Never force-push shared branches. Never stash, reset or switch branches in another agent's worktree. Create worktrees under `C:\Projects\Cardetail1\worktrees\` on the owner's machine.
- Release and rollback follow `docs/engineering/runbooks.md` exactly. Netlify `stop_builds=true` means production deploys are CLI builds.

## 7. State vocabulary (use exactly)
`proposed` → `approved` (owner decision) → `implemented` (code on a branch/PR) → `merged` (on master) → `deployed` (in the published deploy) → `enabled` (flag on in production).
Always give the SHA, PR number or deploy id that proves the state.
