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

Risk class, required proof, observation, overlap and rollback triggers per release: [release-policy.md](release-policy.md).

1. **Prepare.**
   - Merge with owner approval: `gh pr merge <PR> --squash --match-head-commit <sha>`.
   - Fetch, then create a fresh worktree on a **local branch** at the master commit (`git worktree add -b release/<sha8> …/worktrees/release-<sha8> origin/master`).
2. **Install.** Run a **real** `npm ci`, never a junctioned or symlinked `node_modules`. Assert `fs.lstatSync('node_modules').isSymbolicLink() === false`. Then `npm ci --ignore-scripts --prefix .github/netlify-build`, which pins Netlify CLI 27.1.0.
3. Write `.netlify/state.json` as `{"siteId":"d7e5f77c-1f0b-4209-a9df-3d6aae380dd0"}`.
4. **Concurrency check.** List the site deploys. Stop if another deploy started in the last 30 minutes.
4a. **Migration drift gate (read-only, every release).** With the production `DIRECT_URL` in the environment, run `node scripts/migration-drift-check.js --expect-pending <comma-separated names or nothing>`. The script forces a read-only session and prints no URL. It must print `PASS`. It fails on: a failed or unfinished row in `_prisma_migrations`, an applied migration missing from the repository, a checksum mismatch, a pending list different from the one the release declares, or any live-schema difference not explained by the pending migrations. A release that declares "0 migrations" runs it with no `--expect-pending`. Added 2026-12-27 after two Owner Studio migrations (`20260726120000`, `20260729120000`) stayed unapplied from 2026-08-11 to 2026-12-27 because releases never compared history with the repository (see [migrations.md](migrations.md)).
5. **Dry run.**
   ```bash
   BRANCH=master HEAD=master .github/netlify-build/node_modules/.bin/netlify build --context production
   ```
   The generator line must show `CONTEXT=production`, `BRANCH=master` and `customerPayments=false`. Then check the build:
   - `.netlify/functions/manifest.json`: v2 functions have `invocationMode:"stream"` and routes;
   - `node sandbox/square-webhook/scripts/verify-build-isolation.mjs`;
   - zip scan: `unzip -Z -l <zip> | grep '^l'` must print nothing;
   - no function shrank compared with the previous production deploy.
5a. **Build context gate (mandatory precondition, every release).** The deploy rebuilds and re-runs the generator, so the release command itself must carry `BRANCH=master HEAD=master`, not only the dry run. Before publishing, confirm that:
   - the worktree HEAD equals the validated `origin/master` SHA and is clean, apart from the generated file restored in step 8;
   - the dry run's generator line shows `CONTEXT=production BRANCH=master`;
   - with that generated snapshot and an empty environment, `productionRuntimeAllowed({})` from `netlify/lib/twilio-runtime-policy.js` returns `ok:true` (context `production`, branch `master`, host `cardetail1.com`), while a non-production branch, context or host is still refused. Non-production protections must never be relaxed to make this pass.
   A local branch name baked into the snapshot makes the production runtime treat itself as non-production. It then disables outbound SMS (`non_production_branch`) and affects other branch-gated paths. This happened once, on 2026-12-28, and was rolled back.
6. **Release.** Takes 12–20 min; run it in the background:
   ```bash
   BRANCH=master HEAD=master .github/netlify-build/node_modules/.bin/netlify deploy --prod --build --context production --message "<PR> <sha8>"
   ```
   In the deploy output, the generator line must again show `CONTEXT=production BRANCH=master`. If it shows anything else, roll back immediately (§4).
7. **Verify.**
   - `twilio-outbox-worker`: two consecutive ticks after publication with `disabled: false` and `error: null`. `disabled: true` with a `non_production_*` reason is a release regression: roll back.
   - `getDeploy`: every function has a non-null `bd`, and `function_schedules` includes all four schedules.
   - `GET /.netlify/functions/recent-work` returns 200.
   - `POST tech-auth {"action":"validate","token":"<random>"}` returns 401 (storage reachable, no crash).
   - Public pages work. `/book` returning 404 is normal: booking is the homepage modal.
8. **Restore the worktree.** The CLI rewrites `netlify/lib/deploy-runtime-env.generated.js`; restore it after the release.
9. Record the deploy id, the previous deploy (the rollback target) and the master SHA in `state.md`.

Never ship prebuilt `.netlify/functions` zips. Netlify cannot reuse function zips, and a prebuilt deploy once dropped v2 metadata.

## 4. Rollback
**F1:** Keep atomic and confirmed-capacity enforcement enabled. Before restoring any F1-vulnerable deploy, verify effective confirmation containment that survives the restore. In particular, `6b1b3d64` turns off assisted-booking writes but carries the same confirmation defect as `6b1b4189`. See [F1 release and rollback](features/f1-confirm-occupancy.md#release-and-rollback).

Restore the previous production deploy. This is instant and does not rebuild.
```bash
.github/netlify-build/node_modules/.bin/netlify api restoreSiteDeploy --data '{"site_id":"d7e5f77c-1f0b-4209-a9df-3d6aae380dd0","deploy_id":"<previous deploy id>"}'
```
- A flag-only change rolls back by restoring the previous env value and republishing.
- Revoking a credential breaks rollback targets that baked it.
- **Rollback after a database credential is revoked (rebuild, ~20 min):** an unpublished draft cannot serve as a pre-built rollback twin, because Netlify gives CLI drafts the `deploy-preview` context and therefore that context's environment (tested 2026-12-16). Instead, rebuild the older commit with the current production environment: fresh worktree at the target commit on a local branch, real `npm ci`, then `BRANCH=master HEAD=master netlify deploy --prod --build --context production` (§3 checks apply). The rollback targets `148ec19f` and `25f4bb00` accept `postgres://` URLs through the adapter (default `pg` pool, max 10 per instance — validated on isolated infrastructure).
- **F10 monitoring off without touching the jobs:** (1) silence alerts immediately: pause the `cd1-job-*` checks in Healthchecks (no deploy); (2) stop pings: delete `CD1_HC_PING_KEY` (production) and release; (3) stop event writes but keep expiry: set `CD1_OPS_EVENT_LOG=expire` and release (delete it only after 90 days). Scheduled functions keep running and responding exactly as before in every step; code rollback = restore `6b21fa3d`.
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
**Status (2026-12-12):** encrypted Blob and Postgres tooling is merged; production backups and isolated restore drills have been verified, and the daily/check tasks are active. Execution still depends on the owner's Windows computer and interactive login. See §6.7 for measured evidence and limitations.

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

Off-host successor (live 2026-12-15; daily 05:30 ET, verify Sunday 08:00 ET): [features/cloud-backup-runner.md](features/cloud-backup-runner.md). The Windows runner below stays operational in parallel.
| Target | Proposal | How |
|---|---|---|
| RPO (Blobs) | 24 h | Daily 03:00 ET run of `scripts/blob-backup-daily.ps1` via Windows Task Scheduler on the owner's PC (setup below). Extra run before every release and rotation window |
| RPO (Postgres) | ~3 h (Starter snapshots, 7 days) + 24 h independent dump | §6.4; the daily task adds `pg-*.cd1pg` once the owner saves a backup URL |
| RTO | 4 h | 6.3 steps take minutes of machine time; the budget is human: find the file, verify, dry run, apply, reconcile |
| Retention | 30 days | The daily script deletes `blobs-*.cd1bak` older than 30 days. Keep one file per month only if the owner wants longer history (PII: keep as little as possible) |
| Copies | 2 | `%USERPROFILE%\cd1-backups` on C: (BitLocker on, verified 2026-12-10) + `%OneDrive%\cd1-backups` (already-encrypted files; existing OneDrive, no new service) |
| Drill | monthly | `verify` the newest file; quarterly, restore dry run against production (`restore` without `--apply` writes nothing) |

Setup (once): `powershell -File scripts\blob-backup-daily.ps1 -Setup` stores the PAT and passphrase DPAPI-encrypted for the current Windows user. Schedule:
```powershell
$r = 'C:\Projects\Cardetail1\worktrees\backup-runner'   # detached master checkout used only by the task
$a = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument "-NoProfile -File $r\scripts\blob-backup-daily.ps1 -Dest $env:USERPROFILE\cd1-backups -CopyTo $env:OneDrive\cd1-backups"
Register-ScheduledTask -TaskName 'cd1-backup-daily' -Action $a -Trigger (New-ScheduledTaskTrigger -Daily -At 3am) -Settings (New-ScheduledTaskSettingsSet -StartWhenAvailable)
$c = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument "-NoProfile -File $r\scripts\blob-backup-daily.ps1 -Check -Dest $env:USERPROFILE\cd1-backups"
Register-ScheduledTask -TaskName 'cd1-backup-check' -Action $c -Trigger (New-ScheduledTaskTrigger -Daily -At 9am) -Settings (New-ScheduledTaskSettingsSet -StartWhenAvailable)
```
Alerts: a failed or partial run and the 09:00 check (BLOB and PG must both be verified < 26 h) pop up a Windows alert; log format and current state in §6.7. The PC must be on; StartWhenAvailable catches up after boot. Update the runner with `git -C $r fetch; git -C $r checkout --detach origin/master` after merges that touch `scripts/`.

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
7. Click IDs: the restore removes every advertising click ID from the values it writes (the report prints "click IDs removed from N"), so expired or withdrawn IDs never come back. Campaign tags stay. Postgres: `pg-backup.js restore-test` restores, scrubs and checks in **one transaction** (a click ID left in any json column rolls the whole restore back), so restored rows are never visible with click IDs. A provider snapshot restored into a new database must go through `pg-backup.js scrub-click-ids` (dry run, then `--apply` with the printed approval token; refuses the pinned production database) **before** anything points at it; then reconcile the mirror from the Blob records (F2 sweep) before any export.

**Cross-store limitations (know before restoring):**
- Stores are read one after another, so a booking written during the read window can exist in `cd1-bookings` but not in `cd1-slot-index` (or the reverse). Restore `cd1-bookings` first, then reconcile holds with `backfill-slot-index.js`.
- Bookings are mirrored in Postgres (identity, ledger, outbox, capacity locks). A Blob restore and a Postgres restore taken at different times can disagree; Postgres is authoritative for money (ledger), Blobs for the booking record. Reconcile by booking id before re-enabling auto-confirmation.
- `missing-only` re-creates deleted keys only; it cannot undo a bad edit of an existing key (use `--mode overwrite` for that store, owner decision).
- Notification claims/outbox restored from an older backup can mark already-sent messages as unsent; keep `cd1-notification-claims` and `cd1-sms-suppression` in `missing-only` mode so nothing is re-sent and STOP is never lost.
- Etags change on restore; open CAS writers simply retry.

### 6.4 Postgres: provider backups, independent encrypted dump, plan (audited 2026-12-10)
**Provider facts (Prisma Console, read 2026-12-10):** one workspace "Personal workspace" (`cmrpx7dwj1viy1adzlxmtq9s4`), **Starter plan $10/month**, renews on the 1st (next Jan 1); extra usage $0. Production = project **`cardetail1`** (`cmrpx7vib1vjn1adz2xmucqag`), branch `master`, "Primary database" (`cmrpx7vib1vjl1adz2nsbl5tm`; the `db_…` id in older notes is the API id of the same database — confirm on its Connect page). It carries 100% of operations; the other 6 projects (incl. `cardetail1-staging`) show 0 operations.
| Metric | Nov (full cycle) | Dec 1–10 | Free limit | % of Free (Nov) |
|---|---|---|---|---|
| Operations | 22.4K (747/day) | 7.2K (724/day) | 200K/month | 11% |
| Storage | 0.05 GiB | 0.04 GiB | 2 GB | 2.5% |
| Compute (Prisma apps) | 0 | 0 | — | not used (functions run on Netlify) |
Only two billing periods are shown, so 60/90-day data is not available. Scheduled Netlify functions are already inside these totals. CRM adds at most a few hundred operations/day (lead views, `linkBookingToAccount`): projected < 20% of Free.

**Provider backups (Starter):** automatic snapshots about every 3 h, about 7 days retained (oldest seen Dec 3), size < 1 MiB, all "Completed"; restore to a new or existing database from the Backups page. No point-in-time recovery on Starter. **Free has no backups and no PITR.**

**Plan decision: stay on Starter.** The independent dump is operational, but the downgrade gate still requires 7 consecutive `SUMMARY COMPLETE` days plus a repeat restore drill. Until then, Starter snapshots remain an independent recovery layer. Saving if downgraded later: $10/month ($120/year).

**Independent encrypted dump (`scripts/pg-backup.js`, same container as Blob backups):**
- `dump` (env `CD1_PG_BACKUP_URL`, never an argument) → `pg_dump` custom format in memory → AES-256-GCM file, 0600, outside the repo; `verify` → decrypt + `pg_restore --list` object counts; `restore-test --target <localhost URL>` → `pg_restore` into an isolated local database only.
- Synthetic drill 2026-12-10 (local PostgreSQL 16, port 55433, throwaway): 2 tables / 500 rows / FK / sequence dumped, encrypted, verified and restored; row counts and sums identical; wrong passphrase, tampered file and wrong backup kind rejected. Unit tests: `tests/pg-backup.test.js`.
- Client version: `pg_dump` major must be ≥ the server's. If `dump` reports a version mismatch, install the matching free PostgreSQL client and set `CD1_PG_BIN`.

**Owner steps to make it operational (then the downgrade can be re-evaluated):**
1. Prisma Console → Primary database → **Connection strings**. The 10-string limit applied on 2026-12-10; on 2026-12-15 the Console accepted more and now creates unnamed strings with a single direct URL (the pooled form uses the same credential on the pooled host). The credential inventory (names, creation dates, known dependencies) is kept in the owner-private record, not in this public repository.

**Revocation was stopped** (no string is demonstrably unused); per owner instruction no string is revoked. **Chosen path (no new credential, no env change):** the owner pastes the existing production `DIRECT_URL` value (from the owner's password manager) at the non-echoing "Postgres backup URL" prompt of `blob-backup-daily.ps1 -Setup`. It is stored encrypted for that Windows user and reaches `pg_dump` only as PG* environment variables of the child process (never argv, logs or screen). Then run `node scripts/pg-backup.js server-version` through the daily script environment (see 6.4 owner steps) to confirm client ≥ server. When `DIRECT_URL` is rotated (Phase B), re-run `-Setup`. Alternatives considered, not taken: (a) identify the `DIRECT_URL` key — e.g. compare the user part of the owner's own copy of `DIRECT_URL` with the string ids in the Console — and confirm no local `.env` uses the candidate; or (b) do it inside the Phase B rotation window (§6.5), where new production strings are created and every old one is revoked after verification. Then create `backup-owner-pc` and copy it straight into the password manager.
2. On the owner PC: `powershell -File scripts\blob-backup-daily.ps1 -Setup` and paste that URL at the "Postgres backup URL" prompt (stored DPAPI-encrypted). The daily task (§6.1a) then writes `pg-*.cd1pg` next to `blobs-*.cd1bak` and verifies both.
3. First run by hand: `powershell -File <runner>\scripts\blob-backup-daily.ps1 -Dest $env:USERPROFILE\cd1-backups -CopyTo $env:OneDrive\cd1-backups`; it must end `ok: blobs-… + pg-…`. `backup.log` records each run.
4. Restore drill on the owner PC (isolated, no cost): install PostgreSQL locally (already present at `C:\Program Files\PostgreSQL\16`), create an empty local database, then `node scripts/pg-backup.js restore-test --in <pg file> --target postgresql://<user>@localhost:<port>/<db>`; then `npx prisma migrate status` and `node scripts/financial-preflight.mjs` against that local URL (both read-only) to record the migration lineage. Drop the local database afterwards (PII).
5. Record date, file sha256 and object counts (no data) in `state.md`.

**Downgrade to Free — only after all of:** steps 1–5 done and ≥ 7 consecutive daily `pg-*.cd1pg` files verified; Free limits still ≥ 2× projected use; Console confirms the downgrade keeps the database and connection strings. Then Console → Billing → Manage subscription → Free; afterwards check `db-health`, availability and a protected route (§6.6 smoke). Do not delete databases or the workspace.
**Upgrade thresholds (back to/stay on paid):** operations > 100K/month (50% of Free) or storage > 1 GB, any month; need for PITR (Pro, $49); a schema change while only the independent dump exists (take a fresh dump first).
**Provider restore (incident):** Backups page → choose snapshot → Restore **into a new database**; check it read-only with `CD1_PREFLIGHT_DATABASE_URL=<new URL> node scripts/financial-preflight.mjs` (previews cannot reach Postgres by design); switching production means changing `DATABASE_URL` (owner, release per §3). Before switching, remove restored click IDs: `CD1_PG_SCRUB_URL=<new URL> node scripts/pg-backup.js scrub-click-ids` (dry run: count + approval token), then the same with `CD1_PG_SCRUB_APPROVED=<token>` and `--apply`; it must end `scrub-click-ids: OK`. Restoring onto the existing database overwrites live data: last resort, owner decision. That path cannot be scrubbed (the tool refuses the pinned production database on purpose), so for click IDs always restore into a new database.

### 6.4a Backup reliability guards (2026-12-11)
Defects found 2026-12-10/11 and fixed: a Postgres URL for the wrong database (an empty Prisma template: `Post`, `User`, 0 rows) produced "OK" dumps; one transient `fetch failed` aborted a 50-minute Blob export; Blob and Postgres results shared one log line, so a missing Postgres backup still read as success.

**Production database:** Prisma workspace `cmrpx7dwj1viy1adzlxmtq9s4` → project **cardetail1** (`cmrpx7vib1vjn1adz2xmucqag`) → database **Primary** (`cmrpx7vib1vjl1adz2nsbl5tm`): ~97% of workspace operations; Studio lists `_prisma_migrations`, `BookingRecord`, `Booking`, `Customer*`, `PrismaHealth`. Server PostgreSQL 17.2 → client tools 17 (`C:\Program Files\PostgreSQL\17`, CLI only, installed 2026-12-11). Other projects (e.g. `cardetail1-pr158-preflight-20260805`) are not production.

**Guards (`scripts/pg-backup.js`):** before `dump`, and again on the archive TOC and in `verify`/`restore-test`, the source must contain `_prisma_migrations, BookingRecord, Customer, CustomerConsent, PrismaHealth` and ≥ 20 public tables with applied migrations (override only with `CD1_PG_REQUIRED_TABLES`, `CD1_PG_MIN_TABLES`). Templates (`Post`/`User`) are named in the error. **Identity beyond schema:** the cluster `system_identifier` must equal the pinned production id (stored locally by the runner, set by `-PinPg` after the owner confirms the printed fingerprint — last migration, `BookingRecord` count and latest timestamp — against Prisma Studio for cardetail1/Primary). Daily PG runs refuse to run unpinned or against another id, so a schema-identical staging clone never qualifies. Exit codes: 2 configuration, 3 wrong database (never retried), 4 connection failed after 3 attempts. `restore-test` drops provider-only lines (`prisma_postgres` and `pg_stat_statements` extensions, `SET transaction_timeout`) so a local PostgreSQL 16/17 can host the drill, then prints table count, per-table row counts and sums of money-like columns (aggregates only).

**Blob export:** every list/get (and `listStores`) retries transient network errors 4× (1 s, 4 s, 16 s); other errors fail at once.

**Daily script (`scripts/blob-backup-daily.ps1`):** BLOB and PG run, verify, copy and log independently (`BLOB OK|FAIL`, `PG OK|FAIL|MISSING`), each with 3 attempts (1 and 5 min apart; exit 2/3 not retried). A component already verified today is skipped unless `-Force`; `-Component Blob|Pg` retries one side only. Each run ends with `SUMMARY COMPLETE` (both verified today) or `SUMMARY PARTIAL …` + alert + exit 1. `-Check` alerts unless **both** are < 26 h old. Old Postgres files from before this guard are not counted. Existing `.cd1bak`/`.cd1pg` files and their encryption are unchanged.

**Owner: set the correct URL without retyping the other secrets**
```powershell
$S='C:\Projects\Cardetail1\worktrees\backup-runner\scripts\blob-backup-daily.ps1'
powershell -NoProfile -ExecutionPolicy Bypass -File $S -SetPgUrl     # paste the cardetail1/Primary direct URL (postgres://…@db.prisma.io:5432/…)
powershell -NoProfile -ExecutionPolicy Bypass -File $S -PinPg        # prints the fingerprint; check BookingRecord count in Prisma Studio, then it pins the system id
powershell -NoProfile -ExecutionPolicy Bypass -File $S -TestPg       # must print "TestPg: OK (pinned production database…)"; exit 3 = wrong/unpinned database
powershell -NoProfile -ExecutionPolicy Bypass -File $S -Component Pg -Dest $env:USERPROFILE\cd1-backups -CopyTo $env:OneDrive\cd1-backups
```
Where to find it: an existing direct string of the production database held by the owner. Never create or revoke strings for this (slot limit reached; production uses some of them). The deployment value is masked and cannot be read back.

**Isolated restore drill (after PG OK):** local throwaway cluster on 127.0.0.1 only, then
`node scripts/pg-backup.js restore-test --in <pg-….cd1pg> --target postgresql://drill@127.0.0.1:55434/drill` (env `CD1_BACKUP_PASSPHRASE`); compare row counts with Prisma Studio counts for `BookingRecord`/`Booking`; stop and delete the cluster afterwards.

**First production drill — 2026-12-11 (PASSED).** URL from an existing string (owner `-SetPgUrl`), fingerprint confirmed (pinned system identifier kept in the owner-private record), 7 migrations (last `20260805200000_twilio_outbox_pr5`), `BookingRecord` 8,758 = Prisma Studio cardetail1/Primary → pinned. Dump 2,831,369 B (37 tables, 37 TABLE DATA), encrypted 2,831,787 B, `verify: OK`. Restored into a throwaway PostgreSQL 16 on 127.0.0.1:55434 (deleted afterwards): 37 tables; source vs restored identical for AuditEvent 2,282 · Booking 9,107 · BookingRecord 8,758 · CustomerAccount 16 · CustomerConsent 9 · LedgerEntry 8,117 · PaymentAttempt 3,371 · Quote 9,275 · QuoteItem 5,141 · RefundRequest 189 · SmsOutbox 107 · StripeEvent 661; sums (cents) LedgerEntry 75,546,408 · PaymentAttempt 14,395,950 · Quote.approved 137,440,950 · QuoteItem 75,009,400 · RefundRequest 769,500. These tables include historical test/synthetic rows (see test-isolation history), so the sums are integrity checks, not revenue. Two tool defects fixed on the way: `pg_restore --list` closing stdin early on a large archive (EPIPE/EOF treated as success when exit 0) and CRLF in Windows `psql` output.

**Prisma Starter stays** until: a production `PG OK` file passed restore-test, and ≥ 7 consecutive daily `SUMMARY COMPLETE` lines exist. Then re-evaluate §6.4 downgrade criteria.

**Passphrase note:** backups up to 2026-12-10 18:02 use the original passphrase; later files use the passphrase saved at the 2026-12-10 evening `-Setup`. Both must be in the password manager (owner).

### 6.7 Recovery phase closure (2026-12-11) — current state, limits, next checks
**Verified results.** Blobs: production export 2026-12-10 (37 stores, 24,978 keys) restored in memory byte-identical (0 mismatches); daily runs since. Postgres: production dump 2026-12-11 (`pg-2026-12-11-203058.cd1pg`, 2,831,787 B) restored into an isolated local PostgreSQL with identical table count (37), row counts and money sums (§6.4a). Both components logged `SUMMARY COMPLETE` on 2026-12-11.

**Schedule, retention, copies.** Windows Task Scheduler on the owner's PC, user session, StartWhenAvailable, 3 h limit:
| Task | When | Command (runner `C:\Projects\Cardetail1\worktrees\backup-runner`, detached master) |
|---|---|---|
| `cd1-backup-daily` | 03:00 | `blob-backup-daily.ps1 -Dest %USERPROFILE%\cd1-backups -CopyTo %OneDrive%\cd1-backups` (BLOB + PG, independent, 3 attempts each) |
| `cd1-backup-check` | 09:00 | `blob-backup-daily.ps1 -Check -Dest %USERPROFILE%\cd1-backups` (alert unless BLOB **and** PG verified < 26 h) |
Retention 30 days in both folders. Copies: C: (BitLocker) + OneDrive; files are AES-256-GCM encrypted before they are written. Log: `%USERPROFILE%\cd1-backups\backup.log` (`BLOB/PG OK|FAIL|MISSING`, `SUMMARY COMPLETE|PARTIAL`). After any merge touching `scripts/`: `git -C <runner> fetch; git -C <runner> checkout --detach origin/master`.

**Daily verification (Codex/owner).** `Get-Content $env:USERPROFILE\cd1-backups\backup.log -Tail 6` → expect one `SUMMARY COMPLETE` per day. `PARTIAL` = read the `BLOB FAIL`/`PG FAIL` line; retry only the failed side with `-Component Blob` or `-Component Pg`.

**Prisma downgrade gate (Starter stays until all hold):** (1) ≥ 7 consecutive daily `SUMMARY COMPLETE` lines (first counted day 2026-12-12); (2) one more Postgres restore drill on a file from that streak (§6.4a commands), with source-vs-restored counts and sums identical; (3) the §6.4 downgrade criteria re-checked. Free plan has no provider snapshots, so after a downgrade the independent dump is the only Postgres backup.

**Identity verification and its limits.** Accepted only if: production schema (required tables, ≥ 20 tables, migrations) **and** cluster `system_identifier` = the pinned identifier (stored locally by the runner; value in the owner-private record). Limits: a physical copy of the cluster (e.g. a provider-side restore/branch created from the same cluster) can carry the same system identifier; Prisma may also change it after a provider migration or restore. Mitigation: the pin was set only after the fingerprint matched Prisma Studio for cardetail1/Primary (BookingRecord 8,758); if `-TestPg` ever fails on the identifier, re-check the fingerprint in Studio and re-pin with `-PinPg` only when it matches production.

**Recovery commands.** Blobs: §6.3 (`blob-backup.js verify` → `restore` dry run → `--apply` with `CD1_RESTORE_PRODUCTION_APPROVED`). Postgres: provider snapshot restore in Prisma Console (§6.4, ≤ ~3 h loss, 7 days) or the independent dump: `pg-backup.js verify --in <file>`, drill with `restore-test`; a restore **into production** is not scripted — it needs an owner-approved plan (new database + pg_restore + switch DATABASE_URL/DIRECT_URL), never an overwrite of the live database.

**Credential dependencies (backup runner, encrypted local store).** Netlify PAT (Blob export), backup passphrase (all files), Postgres direct URL (one of the existing cardetail1/Primary connection strings; which one is recorded in the owner-private record). **During any future rotation:** if the Netlify PAT or that Prisma string is revoked/rotated, update the runner the same day (`-Setup` for the PAT, `-SetPgUrl` + `-TestPg` for Postgres) or the next run logs `FAIL` and the 09:00 check alerts. Never revoke a Prisma string without checking whether it is the runner's. Passphrase: files up to 2026-12-10 18:02 use the original passphrase, later files the current one; both must be in the owner's password manager; changing it again does not re-encrypt old files.

**Actual limitations / unverified targets.** RPO 24 h and RTO 4 h are **targets, not measured**: no full restore into a production-like environment has been timed. Blob export takes ~50 min and is not a point-in-time snapshot (cross-store skew up to the read window). Backups run only when the owner's PC is on and logged in. Independent copies live in one Microsoft account (OneDrive) plus the same PC. Blob/Postgres backups are taken minutes apart, not together.

**Pending: historical test data and financial-integrity audit (read-only, owner-approved before any cleanup).** Production Postgres holds far more rows than real business volume (e.g. BookingRecord 8,758, Booking 9,107, LedgerEntry 8,117 vs 509 Blob booking records, which themselves include test/archived records — 192 `archived_test`, 278 without status — so neither number is a count of genuine commercial bookings), consistent with past tests that wrote to production (see AGENTS.md test-isolation rules). Money sums in the drill (LedgerEntry 75,546,408 ¢; PaymentAttempt 14,395,950 ¢; Quote.approved 137,440,950 ¢) are integrity checksums, not revenue. Next: classify synthetic vs real rows and reconcile Postgres ledger/payments with Stripe and Blob bookings; no deletion without a separate approval.

**Production state last verified 2026-12-11.** Deploy `6b1b4189` (code `755e1475`; master now `97f67109`). CRM live; rollback `6b1b3d64` has CRM gates off but the same F1 defect. Flag inventory is in `state.md`; re-verify it before containment or release.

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

### 6.6 CRM: single guarded release procedure (gates OFF first) — EXECUTED 2026-12-10 (deploys `6b1b3d64` off, `6b1b4189` on)
**Readiness update 2026-12-12:** Blob and independent Postgres backups plus isolated restore drills are operational. Remaining risks are computer/login dependency, unmeasured production-scale RTO, cross-store snapshot skew and the pending historical synthetic-data audit (§6.7).

**Commercial parameters — APPROVED by owner 2026-12-10 and set in production:**
| Parameter | Proposal | How |
|---|---|---|
| Proposal validity | **4 h** | `CD1_CRM_PROPOSAL_VALIDITY_HOURS=4` (code default 24) |
| Minimum lead before appointment | **2 h** | `CD1_CRM_PROPOSAL_MIN_LEAD_HOURS=2` (= code default) |
| Primary workflow | Direct assisted booking ("Create booking"); proposals are the fallback when the customer must accept online | UI already offers both; staff guidance only |
| Notifications | Automatic operational e-mail/SMS only with valid existing consent (checkbox / account); verbal SMS consent gates stay **OFF** | existing behaviour |

**Procedure (each step needs the owner's go; stop on any failure):**
0. Preconditions: newest `cd1-backups\backup.log` line is `OK` and < 26 h old; run one extra backup now (`Start-ScheduledTask cd1-backup-daily`, wait for a new `OK`).
1. Combined candidate = #466 head (contains #465). Verify it is based on current master and green:
   ```bash
   git fetch origin && git merge-base --is-ancestor origin/master origin/feat/crm-phase2 && echo based-on-master
   gh pr checks 466                              # 6/6 on the exact head, else stop
   ```
2. Merge (owner approval): `gh pr edit 466 --base master`, re-check 6/6, `gh pr ready 466 && gh pr merge 466 --squash --match-head-commit <verified head>`, `gh pr close 465 --comment "Merged as part of #466"`.
3. Release per §3 with **every CRM flag absent** (`CD1_CRM_ASSISTED_BOOKING`, `CD1_CRM_VERBAL_SMS_CONSENT`, `CD1_SMS_VERBAL_OPTIN_CAMPAIGN_VERIFIED`). Smoke: home 200, `db-health` `configured+reachable`, `booking-availability` 200 `available`, `admin-ops-jobs` and `admin-crm` 401 unauthenticated (admin-crm authenticates before its gate), `crm-proposal` 404 (gate off). Record deploy id and rollback target in `state.md`.
4. Owner approves the parameters above. Set them and the gate (production scope only), then republish per §3:
   ```bash
   N=.github/netlify-build/node_modules/.bin/netlify
   $N env:set CD1_CRM_PROPOSAL_VALIDITY_HOURS 4 --context production
   $N env:set CD1_CRM_PROPOSAL_MIN_LEAD_HOURS 2 --context production
   $N env:set CD1_CRM_ASSISTED_BOOKING true --context production
   ```
5. Smoke with synthetic data only: Owner Studio → More → "Leads & follow-ups": create a synthetic lead, quote, create and cancel a proposal; no real customer contact; `admin-crm` now 401 unauthenticated.
6. Rollback: `env:unset CD1_CRM_ASSISTED_BOOKING --context production` + republish, or `restoreSiteDeploy` to the step-3 deploy. Data written by CRM lives in `revenue-leads` (`crm/` keys) and is in the daily Blob backup.

Verbal SMS gates (`CD1_CRM_VERBAL_SMS_CONSENT`, `CD1_SMS_VERBAL_OPTIN_CAMPAIGN_VERIFIED`) stay off until the A2P campaign update is approved. Phase B rotation is independent of CRM.
