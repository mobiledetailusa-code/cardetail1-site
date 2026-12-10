# Runbooks

All commands run from the repository root. Every production step needs the owner's explicit approval (`AGENTS.md` §3).

## 1. Local tests (isolation is mandatory)
```bash
npm ci
node --require ./tests/support/test-isolation.cjs --test tests/<file>.test.js
npm test            # full suite, same preload
```
- The preload (`tests/support/test-isolation.cjs` + `netlify/lib/test-isolation.js`) blocks production Blobs and remote DBs. This exists because, in Aug 2026, tests wrote keys into the production slot index.
- **Never** run tests in a checkout whose `.env` holds production values.
- A local Postgres is allowed only on loopback with a database name containing `ci` or `test`, e.g. `cardetail1_ci` on `127.0.0.1:55432`.
- Expected local-only failures:
  - Postgres-dependent suites when no local PG is running (e.g. `twilio-readiness-pr5`);
  - `brand-consolidation` #16 on CRLF checkouts (it pins LF hashes).

  Compare by test name with `master`.
- **Inventory tests.** A new file in `netlify/functions` or `netlify/lib` must be added to:
  - `tests/pre-commit-stabilization.test.js`
  - `tests/ai-chat-public-pricing.test.js`
  - `tests/encoding-chat-pricing-correction.test.js`
  - `tests/state-hub-accordion-header.test.js`
  - `tests/home-service-areas.test.js`

  A new admin tab under More must be added to `tests/admin-lite-navigation.test.js`.
- Test idioms:
  - Blob concurrency tests need an in-memory adapter with the real `onlyIfNew`/etag contract (the local BlobsServer ignores it).
  - Token libraries use the real clock.

## 2. CI
`.github/workflows/integration.yml` runs on push. All six checks are required on the final head:
- `netlify-build`
- `stripe-test-mode`
- `portal-parity`
- `financial-invariants`
- `migrations`
- `full-test` (includes Postgres 16)

```bash
gh pr checks <PR> --repo mobiledetailusa-code/cardetail1-site --watch
```

## 3. Release (production)
`stop_builds=true`, so production is released by a CLI build. This procedure was repeated successfully more than 15 times (Nov–Dec 2026).

1. **Prepare.**
   - Merge with owner approval: `gh pr merge <PR> --squash --match-head-commit <sha>`.
   - Fetch, then create a fresh worktree on a **local branch** at the master commit (`git worktree add -b release/<sha8> …/worktrees/release-<sha8> origin/master`).
2. **Install.** Run a **real** `npm ci`, never a junctioned or symlinked `node_modules`. Assert `fs.lstatSync('node_modules').isSymbolicLink() === false`. Then `npm ci --ignore-scripts --prefix .github/netlify-build`, which pins Netlify CLI 27.1.0.
3. Write `.netlify/state.json` as `{"siteId":"d7e5f77c-1f0b-4209-a9df-3d6aae380dd0"}`.
4. **Concurrency check.** List the site deploys. Stop if another deploy started in the last 30 minutes.
5. **Dry run.**
   ```bash
   BRANCH=master HEAD=master .github/netlify-build/node_modules/.bin/netlify build --context production
   ```
   The generator line must show `CONTEXT=production`, `BRANCH=master` and `customerPayments=false`. Then check the build:
   - `.netlify/functions/manifest.json`: v2 functions have `invocationMode:"stream"` and routes;
   - `node sandbox/square-webhook/scripts/verify-build-isolation.mjs`;
   - zip scan: `unzip -Z -l <zip> | grep '^l'` must print nothing;
   - no function shrank compared with the previous production deploy.
6. **Release.** Takes 12–20 min; run it in the background:
   ```bash
   BRANCH=master HEAD=master .github/netlify-build/node_modules/.bin/netlify deploy --prod --build --context production --message "<PR> <sha8>"
   ```
7. **Verify.**
   - `getDeploy`: every function has a non-null `bd`, and `function_schedules` includes all four schedules.
   - `GET /.netlify/functions/recent-work` returns 200.
   - `POST tech-auth {"action":"validate","token":"<random>"}` returns 401 (storage reachable, no crash).
   - Public pages work. `/book` returning 404 is normal: booking is the homepage modal.
8. **Restore the worktree.** The CLI rewrites `netlify/lib/deploy-runtime-env.generated.js`; restore it after the release.
9. Record the deploy id, the previous deploy (the rollback target) and the master SHA in `state.md`.

Never ship prebuilt `.netlify/functions` zips. Netlify cannot reuse function zips, and a prebuilt deploy once dropped v2 metadata.

## 4. Rollback
Restore the previous production deploy. This is instant and does not rebuild.
```bash
.github/netlify-build/node_modules/.bin/netlify api restoreSiteDeploy --data '{"site_id":"d7e5f77c-1f0b-4209-a9df-3d6aae380dd0","deploy_id":"<previous deploy id>"}'
```
- A flag-only change rolls back by restoring the previous env value and republishing.
- Revoking a credential breaks rollback targets that baked it.
- A DB migration has no automatic rollback. `LedgerEntry` is append-only, so never delete rows to roll back.

## 5. Security incident
1. **Contain.**
   - Pause auto-confirmation in Owner Studio.
   - Set non-production visitor access to Private (already done).
   - Restore the last good deploy.
2. **Credential exposure.**
   - Rotate at the provider.
   - Update the production env scope only.
   - Republish.
   - Expect older deploys to break.
3. **Never paste secret values into chats, docs or PRs.** Track rotation as a checklist naming the variables only.
4. **Open item:** five `all`-context secrets are still masked or shared. Planned containment is a "Phase B" credential rotation (owner); see `roadmap-handoff.md`.

## 6. Backup and recovery
**Status (2026-12-10):** Blob tooling merged (`scripts/blob-backup.js`, PR #468) and tested with synthetic data only. **No production backup has been taken. Postgres backups are unverified.** Both are owner steps below and block CRM activation (§6.6).

Never `prisma migrate dev` / `migrate reset` / `db push` against shared databases; the production migration lineage is unverified.

### 6.1 Blob backup (owner-run; the file contains customer PII)
Prerequisites: repo at master with #468, `npm ci`; a Netlify personal access token; a backup passphrase (≥ 20 chars) kept **only** in the password manager (losing it makes every backup unreadable); a destination folder **outside the repo** on encrypted storage (BitLocker drive or encrypted cloud folder).
First backup, copy-ready (PowerShell, owner's PC; replace only the drive letter if `D:` is not the encrypted drive):
```powershell
cd C:\Projects\Cardetail1\repository\dz-project
git fetch origin; git switch --detach origin/master; npm ci
New-Item -ItemType Directory -Force D:\cd1-backups | Out-Null
# values are read without echo and without shell history
$env:NETLIFY_AUTH_TOKEN    = [Runtime.InteropServices.Marshal]::PtrToStringAuto([Runtime.InteropServices.Marshal]::SecureStringToBSTR((Read-Host -AsSecureString 'Netlify PAT')))
$env:CD1_BACKUP_PASSPHRASE = [Runtime.InteropServices.Marshal]::PtrToStringAuto([Runtime.InteropServices.Marshal]::SecureStringToBSTR((Read-Host -AsSecureString 'Backup passphrase')))
node scripts/blob-backup.js stores --site d7e5f77c-1f0b-4209-a9df-3d6aae380dd0      # store names only; unclassified ones are exported too
$f = "D:\cd1-backups\blobs-$(Get-Date -Format yyyy-MM-dd-HHmm).cd1bak"
node scripts/blob-backup.js export --site d7e5f77c-1f0b-4209-a9df-3d6aae380dd0 --source-production --out $f
node scripts/blob-backup.js verify --in $f     # must end "verify: OK"; note the file sha256 and key counts
Remove-Item Env:NETLIFY_AUTH_TOKEN, Env:CD1_BACKUP_PASSPHRASE
```
- Default `--stores critical,links` (tiers in `scripts/lib/blob-backup-core.js`). `media` (gallery, job photos) is opt-in; `ephemeral` (sessions, rate limits) is never exported. A test fails if a new store in `netlify/` is not classified.
- Read-only on the source. Output is AES-256-GCM (scrypt key), written 0600, never overwritten, refused inside the repo. Only counts, bytes and digests are printed.
- Not a point-in-time snapshot (`verify` prints the read window): run at low traffic (e.g. 03:00 ET).
- Whole backup is held in memory; above 300 MB the export stops and must be split with `--stores`.
- Record date, file sha256 and per-store key counts (no data) in `state.md`. Never send the file or passphrase to an agent.

### 6.1a Recurring backup policy (proposed; no new spend)
| Target | Proposal | How |
|---|---|---|
| RPO (Blobs) | 24 h | Daily 03:00 ET run of `scripts/blob-backup-daily.ps1` via Windows Task Scheduler on the owner's PC (setup below). Extra run before every release and rotation window |
| RPO (Postgres) | provider's backup interval | Recorded in 6.4 step 1; if > 24 h, add a weekly owner `pg_dump` (6.4 step 5) |
| RTO | 4 h | 6.3 steps take minutes of machine time; the budget is human: find the file, verify, dry run, apply, reconcile |
| Retention | 30 days | The daily script deletes `blobs-*.cd1bak` older than 30 days. Keep one file per month only if the owner wants longer history (PII: keep as little as possible) |
| Copies | 2 | Encrypted local drive (BitLocker, included in Windows Pro) + the owner's existing cloud folder (files are already encrypted). No new service |
| Drill | monthly | `verify` the newest file; quarterly, restore dry run against production (`restore` without `--apply` writes nothing) |

Setup (once): `powershell -File scripts\blob-backup-daily.ps1 -Setup` stores the PAT and passphrase DPAPI-encrypted for the current Windows user. Schedule:
```powershell
$a = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument '-NoProfile -File C:\Projects\Cardetail1\repository\dz-project\scripts\blob-backup-daily.ps1 -Dest D:\cd1-backups'
Register-ScheduledTask -TaskName 'cd1-blob-backup' -Action $a -Trigger (New-ScheduledTaskTrigger -Daily -At 3am) -Settings (New-ScheduledTaskSettingsSet -StartWhenAvailable)
```
The PC must be on (StartWhenAvailable runs a missed backup at next boot). Check weekly that a new file exists; a missing day breaks the 24 h RPO.

### 6.2 Restore drill (synthetic — done 2026-12-10)
`node --require ./tests/support/test-isolation.cjs --test tests/blob-backup.test.js` → 7/7: byte-identical round trip with metadata, dry run writes nothing, `missing-only` never overwrites, `overwrite`, `-drill` rename, wrong passphrase / tampered body / tampered header rejected, corrupted value detected, ephemeral refused, production guards. No network, no credentials.
After the first real export the owner runs `verify` on the file (decrypt + every digest): the integrity drill for real data. A write drill into `-drill` stores would write to the production site's Blob namespace; only with owner approval.

### 6.3 Blob restore in an incident
1. Contain (§5): pause auto-confirmation; restore the last good deploy if code caused it.
2. `verify` the newest good backup.
3. Dry run (default, writes nothing): `node scripts/blob-backup.js restore --in <file> --site d7e5f77c-1f0b-4209-a9df-3d6aae380dd0 --stores cd1-bookings,cd1-slot-index`
4. `missing-only` (default) re-creates deleted keys and never touches newer ones. `--mode overwrite` replaces existing keys: owner decision, per store.
5. Apply: `$env:CD1_RESTORE_PRODUCTION_APPROVED='<first 12 hex of the file sha256>'`, then add `--apply --target-production`.
6. Reconcile: `node scripts/backfill-slot-index.js` (dry run); `--apply` only if holds are missing. Blob restore does not touch Postgres.

**Cross-store limitations (know before restoring):**
- Stores are read one after another, so a booking written during the read window can exist in `cd1-bookings` but not in `cd1-slot-index` (or the reverse). Restore `cd1-bookings` first, then reconcile holds with `backfill-slot-index.js`.
- Bookings are mirrored in Postgres (identity, ledger, outbox, capacity locks). A Blob restore and a Postgres restore taken at different times can disagree; Postgres is authoritative for money (ledger), Blobs for the booking record. Reconcile by booking id before re-enabling auto-confirmation.
- `missing-only` re-creates deleted keys only; it cannot undo a bad edit of an existing key (use `--mode overwrite` for that store, owner decision).
- Notification claims/outbox restored from an older backup can mark already-sent messages as unsent; keep `cd1-notification-claims` and `cd1-sms-suppression` in `missing-only` mode so nothing is re-sent and STOP is never lost.
- Etags change on restore; open CAS writers simply retry.

### 6.4 Postgres backup verification (owner, Prisma Console; agents have no access)
Database `db_cmsgnjgwj0ddixjdy09ixk9lz` (Prisma Postgres, `db.prisma.io`).
1. console.prisma.io → workspace → project holding that database → database → **Backups**. Record plan, frequency, retention, newest backup timestamp. No Backups tab or no backups on the plan = blocker; options are a plan upgrade (expenditure, owner decision) or step 5.
2. Restore the newest backup **into a new database** (never onto the live one). Record the new database id and the date.
3. Against the restored copy only (connection string from its Console page, session variable only):
   ```powershell
   $env:CD1_PREFLIGHT_DATABASE_URL = '<restored copy URL>'; $env:DATABASE_URL = $env:CD1_PREFLIGHT_DATABASE_URL
   npx prisma migrate status            # read-only; record applied/unapplied names (lineage)
   node scripts/financial-preflight.mjs # read-only
   Remove-Item Env:CD1_PREFLIGHT_DATABASE_URL, Env:DATABASE_URL
   ```
   If the lineage differs from `prisma/migrations`, baseline later with `prisma migrate resolve --applied <name>`, only inside a planned schema change.
4. Delete the restored copy (PII, cost). Record steps 1–3 in `state.md`.
5. Fallback / extra copy (owner-run export): `pg_dump --format=custom --no-owner --file D:\cd1-backups\pg-YYYY-MM-DD.dump "<DIRECT_URL>"` (client major ≥ server major), then encrypt it (e.g. 7-Zip AES-256 with the backup passphrase).

### 6.5 Recovery prerequisites and rotation dependencies
| Needed to recover | Where | Rotation effect |
|---|---|---|
| GitHub (repo) | owner account | — |
| Netlify team login + PAT | password manager | PAT drives CLI releases, `restoreSiteDeploy` and Blob export. Rotate: new PAT → update password manager → revoke old. Backup files are unaffected (passphrase, not token) |
| Backup passphrase | password manager only | New passphrase applies to new files; keep the old one until old files are deleted |
| Prisma Console login | owner account | Rotating `DATABASE_URL`: env is frozen per deploy, so every deploy older than the rotation loses the DB once the old key is revoked; afterwards the rollback target must be a post-rotation deploy. Restored copies get new URLs |
| Resend, Twilio, Stripe, registrar/DNS | provider accounts | Rotate at the provider; production scope only; republish |
| `ADMIN_SESSION_SECRET`, `CUSTOMER_SESSION_SECRET`, `DRAFT_TOKEN_SECRET`, `BID_SECRET` | Netlify env | Records restored from a backup taken before rotation keep tokens that no longer validate: logouts / dead links, not data loss |

Order for every rotation window (Phase B, `roadmap-handoff.md`): Blob backup + `verify` → Postgres backup confirmed → new value (production scope) → release → verify (`db-health`, smoke) → revoke old value → record the new rollback target. Masked `all`-context values that need re-entry: `DATABASE_URL`, `DIRECT_URL`, `ADMIN_SESSION_SECRET`, `CUSTOMER_SESSION_SECRET`, `DRAFT_TOKEN_SECRET`. Rotation order: `DATABASE_URL`, `NETLIFY_AUTH_TOKEN`, `RESEND_API_KEY`, `STRIPE_WEBHOOK_SECRET`, admin password + session secret, `CUSTOMER_SESSION_SECRET` (low traffic), `DRAFT_TOKEN_SECRET` + `BID_SECRET`.

### 6.6 Minimum to activate CRM in production
1. Owner: one production Blob backup (6.1) with `verify: OK`, recorded.
2. Owner: Postgres backups confirmed (6.4 step 1). CRM runs no migrations and writes Postgres only through the existing `linkBookingToAccount`, so the test restore (6.4 steps 2–4) is required before any schema change and recommended, not required, before CRM. The owner accepts or rejects this.
3. Owner approves #465 + #466. Combined merge (one squash, #466 carries #465's commits):
   ```bash
   gh pr edit 466 --base master                 # diff now = #465 + #466
   gh pr checks 466                             # 6/6 on the exact head, else stop
   gh pr ready 466 && gh pr merge 466 --squash --match-head-commit <verified head>
   gh pr close 465 --comment "Merged as part of #466"
   ```
4. Release per §3 with every CRM flag absent; standard smoke; record deploy + rollback target in `state.md`.
5. Owner approves proposal validity (24 h / 2 h; absent env = those defaults).
6. `.github/netlify-build/node_modules/.bin/netlify env:set CD1_CRM_ASSISTED_BOOKING true --context production`, republish per §3, then smoke: Owner Studio → More → "Leads & follow-ups", create a synthetic lead, quote, create and cancel a proposal; no real customer contact. Rollback: `env:unset` + republish (or restore the previous deploy).

Verbal SMS gates (`CD1_CRM_VERBAL_SMS_CONSENT`, `CD1_SMS_VERBAL_OPTIN_CAMPAIGN_VERIFIED`) stay off until the A2P campaign update is approved. Phase B rotation is independent of CRM.
