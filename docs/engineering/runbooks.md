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
**Status (2026-12-10):** Blob tooling implemented (`scripts/blob-backup.js`, PR #468) and tested with synthetic data only. **No production backup has been taken. Postgres backups are unverified.** Both are owner steps below and block CRM activation (§6.6).

Never `prisma migrate dev` / `migrate reset` / `db push` against shared databases; the production migration lineage is unverified.

### 6.1 Blob backup (owner-run; the file contains customer PII)
Prerequisites: repo at master with #468, `npm ci`; a Netlify personal access token; a backup passphrase (≥ 20 chars) kept **only** in the password manager (losing it makes every backup unreadable); a destination folder **outside the repo** on encrypted storage (BitLocker drive or encrypted cloud folder).
```powershell
# values are read without echo and without shell history
$env:NETLIFY_AUTH_TOKEN    = [Runtime.InteropServices.Marshal]::PtrToStringAuto([Runtime.InteropServices.Marshal]::SecureStringToBSTR((Read-Host -AsSecureString 'Netlify PAT')))
$env:CD1_BACKUP_PASSPHRASE = [Runtime.InteropServices.Marshal]::PtrToStringAuto([Runtime.InteropServices.Marshal]::SecureStringToBSTR((Read-Host -AsSecureString 'Backup passphrase')))
node scripts/blob-backup.js export --site d7e5f77c-1f0b-4209-a9df-3d6aae380dd0 --source-production --out D:\cd1-backups\blobs-YYYY-MM-DD.cd1bak
node scripts/blob-backup.js verify --in D:\cd1-backups\blobs-YYYY-MM-DD.cd1bak     # must end "verify: OK"; note the sha256
Remove-Item Env:NETLIFY_AUTH_TOKEN, Env:CD1_BACKUP_PASSPHRASE
```
- Default `--stores critical,links` (tiers in `scripts/lib/blob-backup-core.js`). `media` (gallery, job photos) is opt-in; `ephemeral` (sessions, rate limits) is never exported. A test fails if a new store in `netlify/` is not classified.
- Read-only on the source. Output is AES-256-GCM (scrypt key), written 0600, never overwritten, refused inside the repo. Only counts, bytes and digests are printed.
- Not a point-in-time snapshot: run at low traffic (e.g. 03:00 ET) and record the time.
- Cadence: before every release, before every rotation window, weekly while CRM is active. Keep the last 4 plus pre-release files; delete older ones.
- Record date, file sha256 and per-store key counts (no data) in `state.md`.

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
3. Owner approves #465 + #466; merge together; CI 6/6 on the final head.
4. Release per §3 with every CRM flag absent; standard smoke.
5. Owner approves proposal validity (24 h / 2 h).
6. Set `CD1_CRM_ASSISTED_BOOKING=true` (production scope), republish, synthetic-lead smoke, cancel it.

Verbal SMS gates (`CD1_CRM_VERBAL_SMS_CONSENT`, `CD1_SMS_VERBAL_OPTIN_CAMPAIGN_VERIFIED`) stay off until the A2P campaign update is approved. Phase B rotation is independent of CRM.
