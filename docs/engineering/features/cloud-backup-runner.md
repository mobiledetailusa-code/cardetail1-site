# Feature map: Cloud backup runner (F9 off-host execution, F10 supervision)

State: **proposed — implemented on branch `ops/cloud-backup-runner`, not provisioned.** Nothing exists in any cloud account. Every step in §5 needs separate owner authorization. The Windows runner (`scripts/blob-backup-daily.ps1`, runbooks §6.1a) stays the production backup until the exit criteria in §6 are met, and then stays on as a third copy.

Public repository: this file has placeholders only (`<project>`, `<region>`, `<bucket>`, `<secret>`). Real identifiers, the credential inventory and the F7 rotation plan live in owner-private storage.

## 1. Architecture

```
Cloud Scheduler ──(OIDC, run.invoker on the job only)──> Cloud Run Job "backup" (1 task, parallelism 1, no key files)
  │                                                          │ secrets as env vars (Secret Manager, per-secret accessor)
  │                                                          ├─ blob-backup.js export → verify   (unchanged tool, CD1BAK1)
  │                                                          ├─ pg-backup.js dump → verify       (unchanged tool, identity pin required)
  │                                                          ├─ upload create-only → Google Drive (owner-accessible copy)
  │                                                          ├─ upload create-only → Cloudflare R2 (independent copy, bucket lock)
  │                                                          ├─ download both, SHA-256 compare; SHA-256 manifest to both
  │                                                          └─ ping healthchecks.io start / success / fail
  └──(weekly)──> Cloud Run Job "verify-remote": newest copy per component identical in both, decrypts, verifies, age ≤ 26 h
healthchecks.io: alerts by e-mail when a ping is missing (grace 2 h) or a fail ping arrives, independent of Google and Cloudflare.
```

| Decision | Choice | Why |
|---|---|---|
| Executor | Cloud Run Jobs + Cloud Scheduler | Independent of the owner PC; 2 h timeout covers the ~51 min Blob export plus retries; no server to patch |
| Owner-accessible destination | **Existing Cardetail1 Google Workspace Drive (2 TB), dedicated Shared Drive** | Already paid for; the owner can download a backup without any cloud console; no user token to expire |
| Independent destination | Cloudflare R2 | Different provider and credentials; free tier covers the volume; prefix-scoped bucket lock blocks deletion |
| Google Cloud Storage | **Not required** | Its two roles move elsewhere: the lease and daily checkpoint use R2 atomic conditional writes (`If-None-Match: *`, `If-Match`); the backups go to Drive. The GCS adapter stays in code (`CD1_BACKUP_DESTINATIONS=…,gcs`, `CD1_CONTROL=gcs`) as a fallback only |
| Heartbeat | healthchecks.io Hobbyist (free, 20 checks) | External to both clouds: also alerts when the scheduler or the whole project stops |

### Drive access: Google Workspace (architecture approved in principle 2026-12-14)

**Roles (verified against Google Workspace help, 2026-12-14).**
- Contributor can add, edit, list and download files.
- Contributor **cannot move files to trash or delete them**.
- Content manager can move files to trash and delete them. This applies to **every** file in the shared drive, not only files that identity created; the `drive.file` scope narrows the token, but membership is the real boundary.
- Only a Manager can permanently delete items from trash.
- Backup creation, listing, download and checksum verification need only Contributor.

**Identities.** All are keyless: no JSON keys, no domain-wide delegation.

| Identity | Holds | Cannot |
|---|---|---|
| `job` (Cloud Run job identity) | Per-secret `secretAccessor`; `serviceAccountTokenCreator` on `drive-writer` only | Any Drive access of its own |
| `drive-writer` | **Contributor** on the backup Shared Drive only | Trash, delete, change membership |
| `drive-retention` (A7b, prepared, not created) | Mode `trash`: Content manager; mode `delete`: Manager, of the backup Shared Drive only; impersonable only by the separate `job-retention` identity | Anything outside that drive; mode `trash` cannot delete permanently |
| Owner | Manager of the Shared Drive | — |

**How the runner gets a Drive token.**
- **Primary path:** the documented IAM Credentials `generateAccessToken`. The job identity impersonates `drive-writer` with scope `drive.file`. Set `CD1_DRIVE_WRITER`.
- The metadata-server `?scopes=` parameter is documented for Compute Engine but **not for Cloud Run**. It is kept only as a secondary path when `CD1_DRIVE_WRITER` is unset, and A8 tests both.
- **Scope:** `drive.file` by default. If A8 shows that `drive.file` cannot list or read the writer's own files on a Shared Drive, set `CD1_DRIVE_SCOPE=…/auth/drive`. The Contributor role on one dedicated drive stays the boundary either way.

**Isolation.**
- Use a dedicated Shared Drive, "Cardetail1 Backups", that holds only encrypted backups and manifests.
- Private audits, recovery reports, financial and business documents go in other drives. Those drives have no external members and stay in the default OU.

**External membership: no global policy change.**
- Create an empty organizational unit, for example `cd1-backup-external`, and move only the backup Shared Drive into it.
- Allow members from outside the organization for that OU only.
- Where the edition supports trust rules, add a rule that allows only the `drive-writer` (and optionally `drive-retention`) service account address.
- The root OU setting stays as it is.

**Storage.** Backups use the pooled Workspace storage (2 TB). Growth is about 3 GB/year if retention is never run.

## 2. Backup reliability

| Requirement | Implementation |
|---|---|
| Reuse tooling and formats | Runs `scripts/blob-backup.js` and `scripts/pg-backup.js` as child processes, exactly as the Windows runner does. The only shared-tool change: the Netlify Blobs "internal error (403)" seen on 2026-12-14 is now a transient error inside the export retry |
| Database identity | Child env always has `CD1_PG_REQUIRE_PIN=1` + `CD1_PG_EXPECT_SYSID`. A staging clone or wrong DB exits 3 and is never retried |
| Blob and PG independent | Separate components, objects, verify and state. Either restores alone (§4) |
| Bounded retries | Per component: 3 attempts, 1 min then 5 min apart; exit 2/3 are never retried. HTTP: 4 attempts with exponential backoff for 429/5xx; `Retry-After` honoured (capped at 2 min); Drive `rateLimitExceeded` treated as 429 |
| Checkpointing | After each component, `control/state/<date>.json` in R2. A re-run or Cloud Run retry the same day skips verified components and repeats only the failed one. Per-store resume is not needed (5–6 MB export) |
| No overlap | Job parallelism 1 plus a lease at `control/locks/backup.lock`: atomic create, takeover only after expiry and only via `If-Match`, released only by its owner. A second run exits 0 doing nothing |
| Verify both destinations | Create-only upload, then download and SHA-256 compare per destination; Drive's server-side `sha256Checksum` is also checked. A `manifest-<ts>.json` of `{key, sha256, bytes}` goes to both destinations |
| Secrets hygiene | Each child gets only its own secret (Blob: Netlify token; PG: DB URL). Logs and pings strip URLs, tokens and heartbeat links. Local temp files are deleted |

**Retention and recovery point**

| Destination | Retention | Protection |
|---|---|---|
| Drive (Shared Drive) | **None today.** A7b (`drive-retention` job, prepared, not created): ≥ 35 d floor, ≤ 70 d from each copy's creation (§2a) | Writer cannot delete; only the owner (Manager) can purge trash |
| R2 | Lifecycle deletes after 35 days | Bucket lock on `blob/`, `pg/` and `manifest/` for 30 days: no credential can delete or overwrite a recovery point younger than 30 days. Not on `control/` |
| Windows PC | 30 days (unchanged) | Local, BitLocker folder |

### 2a. A7b Drive retention (prepared 2026-12-30, development only; no job, identity or permission exists)

Why: the click-ID privacy text promises that every backup copy is gone at most 70 days after that copy was made. R2 (35 d) and Windows/OneDrive (30 d) already comply; the Shared Drive keeps everything.

Code: `scripts/cloud-backup/lib/drive-retention.js` (rules), job `runner.js drive-retention [--apply] [--out <file>]`, tests `tests/drive-retention-a7b.test.js`.

| Rule | How |
|---|---|
| Floor 35 d, ceiling 70 d from each copy's creation | Age = now − the earlier of the name timestamp and Drive `createdTime`. Config refused when the worst case passes 70 d |
| Two modes | `delete` (Manager; permanent `files.delete`), retention 35–63 d, operational **60** (worst case 67 d). `trash` (Content manager), retention 35–**38** d: the Shared Drive trash keeps files 30 more days, so 38 + 30 + 2 = 70 |
| Only recognized backups | Exact runner names (`blobs-*.cd1bak`, `pg-*.cd1pg`, `manifest-*.json`), matching `cd1Key` and SHA-256 appProperties, Drive checksum, sole parent = the one backup folder, never modified after upload, dates real and inside the runner's lifetime. Anything else is an anomaly: reported, never touched, and it blocks every removal |
| Verify before removing | Newest blob and pg < 26 h, listed in a manifest with the same SHA-256, re-hashed on download, byte-identical in R2, decrypt + verify when the passphrase is configured; ≥ 7 complete days stay; a manifest stays while it lists a kept object |
| No concurrency | Refuses 05:00–08:30 ET daily and Sun 07:45–09:30 ET; skips while the backup lease is held (never takes it, so a backup is never skipped); own lease `control/locks/retention.lock`; re-reads metadata before each removal |
| Bounded, audited, alerting | Dry run by default; apply needs `--apply` **and** `CD1_DRIVE_RETENTION_APPLY=1` and `CD1_HEARTBEAT_RETENTION_URL`. At most 12 removals per run, oldest first: a backlog drains 9/day net (3 new files/day); a plan that would remove most copies at once is refused. Plan manifest written to R2 `control/retention/` before the first removal, result manifest after the last; an interrupted run is reported by the next one, and removal is idempotent |
| Preventive alerts | Retention heartbeat: **warn** at retention + 1 d (one missed run), **critical** about 3 days before the limit (delete-60: 67 d; trash-38: 40 d), copies in trash at 69 d. Healthchecks period 1 day: a run that never pings success alerts the next day. **Independent watchdog** in the daily backup (`CD1_DRIVE_OLDEST_ALERT_DAYS`, e.g. 63 for delete-60, 39 for trash-38) fails the retention check when the oldest Drive copy is too old, so a dead or paused retention job is caught even if its own check is misconfigured |
| Read-only inventory | `scripts/cloud-backup/drive-inventory.js` (token file with `drive.readonly`): applies the same rules, removes nothing, writes the report outside the repository |
| Trash | Mode `delete` also purges recognized copies already in trash once past retention; mode `trash` leaves them to Google's 30-day purge and alerts if one is still there after 70 d |

**Owner checks before activation (read-only):** Workspace edition and Google Vault. If the edition includes Vault, check that no retention rule or hold covers the backup Shared Drive or its OU (a Vault rule keeps deleted items beyond 70 days and would make the policy text wrong). Record the result in the private recovery report.

**Activation (separate owner authorization, not done):** create `job-retention` + `drive-retention` (keyless), grant the drive role for the chosen mode, secret access for the R2 credential and the passphrase, a third healthchecks check, then a read-only dry run with `--out`, review, and only then `--apply` on a schedule (daily 14:00 ET). Enabling it deletes the oldest backups: never before that authorization.

- **RPO target:** 24 h nominal, alert at 26 h (daily ping period 24 h + grace 2 h).
- **RTO target:** 4 h (runbooks §6).
- `verify-remote` fails when the newest copy is older than 26 h.

## 3. Cost projection (re-verified 2026-12-14; recheck at A1)

Measured inputs (owner PC, 12-11..12-14): Blob ≈ 5.4 MB, PG ≈ 2.7 MB per day; Blob export ≈ 51 min.

| Item | Normal month | Pathological month (every day 3 attempts, hits the 2 h timeout) | Allowance (verified source) | Cost |
|---|---|---|---|---|
| Cloud Run job 1 vCPU / 1 GiB | 31 × 55 min ≈ 102k vCPU-s, 102k GiB-s | 31 × 2 h = 223k vCPU-s, 223k GiB-s | Free tier applies to **jobs**: 240k vCPU-s + 450k GiB-s per billing account (Cloud Run pricing, Jobs section). List price Tier 1: $0.000018/vCPU-s, $0.000002/GiB-s | **$0** both; if the billing account's free tier is used elsewhere: $2.04 normal / $4.46 pathological |
| verify-remote weekly | ~2 min × 4 | same | in the same free tier | $0 |
| Cloud Scheduler | 2 jobs (3 with retention) | same | 3 jobs per billing account | $0 |
| Secret Manager | 6 versions, ~220 accesses | ~250 accesses | 6 versions, 10k accesses | $0. A rotation briefly creates a 7th version ($0.06 prorated); destroy the superseded one |
| Cloud Logging | < 5 MB | < 20 MB | 50 GiB per project | $0 |
| Outbound transfer | Drive + R2 uploads ≈ 16 MB/day ≈ 0.5 GiB; read-back is inbound (free) | failed attempts upload nothing; ≈ same | 1 GiB/month free in North America (Cloud Run pricing) | $0 |
| Artifact Registry | 1 image ≈ 0.25 GB (keep the last 2) | same | 0.5 GB | $0 |
| Image build | local `docker build` and push, or Cloud Build | — | Cloud Build free minutes **UNVERIFIED**: build locally if not confirmed at A1 | $0 |
| Google Drive (Workspace) | ≈ 0.25 GB/month added | same | existing 2 TB pool | $0 |
| Cloudflare R2 | ≈ 0.3 GB stored; ≈ 300 Class A, ≈ 500 Class B | ≈ same | 10 GB, 1M A, 10M B, free egress | $0 |
| healthchecks.io | 2–3 checks | same | Hobbyist: 20 checks (third-party listings; confirm on sign-up) | $0 |
| **Total** | | | | **expected $0; at most $2.10 normal or $4.46 pathological if no free tier remains** |

Controls:
- The task timeout of **2 h** caps the pathological case below $5.
- Cloud Run max retries is 0: retries happen inside the run.
- Budgets (A1, configured): an alerts-only $5 budget on all services ($1/$3/$5), plus a Cloud Run spend cap of $4.50/month. Spend caps cover only a few services (Cloud Run among them), so Scheduler, Secret Manager, Logging and Artifact Registry are covered by alerts only.
- Each Scheduler job can be paused at any time.

## 4. Restore procedures (timed; record each drill in the private recovery report)

Get the file:
- **Drive:** the owner downloads it from the Shared Drive folder `Cardetail1 Backups (encrypted)/<name>` in the web UI, with no cloud console needed.
- **R2:** download from the dashboard, or with an S3 client using a read-only token.

Then verify it:
1. Check the SHA-256 against the `manifest-<ts>.json` in the other destination.
2. Run `node scripts/blob-backup.js verify --in <file>` or `node scripts/pg-backup.js verify --in <file>` (the passphrase comes from the password manager).

**Postgres alone.** Restore into an isolated local server with `pg-backup.js restore-test` (runbooks §6.4, the :55432 recipe). Promoting to production is a separate, owner-approved incident step (runbooks §6.3/§6.4).

**Blob alone.**
1. Run `blob-backup.js restore --in <file> --site <non-production site> --store-suffix -drill`. It is a dry run first; add `--apply` in the drill only.
2. A production restore needs `--target-production` plus the SHA-prefix approval (runbooks §6.3).

**Timed drill**, monthly for the first 3 months and then quarterly:
1. Record the minutes from the start of the download to verified restore counts.
2. Pass mark: the full PG restore-test plus the Blob drill dry run, in under 4 h.

## 5. Owner authorization checklist A1–A8

Rules for every step:
- **Nothing proceeds without a recorded owner approval for that step.** Record it in the owner-private recovery report: date, step and scope.
- Owner actions are marked 👤.
- The agent may only prepare commands. It never sees secret values.
- The Windows backup keeps running throughout.

**Status (2026-12-14):**
- **A1–A4 approved and done**, at $0 spend. Resource ids are in the owner-private recovery report only.
- **A2 deviations:**
  - The separate private audits drive is still optional and was not created.
  - The OU overrides go further than planned: no anyone-with-link, no visitors, no manager override, no non-member file access, and content managers cannot share folders. The root OU is unchanged.
- **A3:** the lifecycle also expires `control/state/` after 35 d. No API token was created yet; it moves to A5/A6.
- **A4:** both checks are idle ("new") until their first ping, and the e-mail test notification was delivered.
- **A5–A8 await owner approval.**

**Status (2026-12-15):**
- **A5–A8 done.** Resource ids and evidence are in the owner-private recovery report only.
- **A5/A6:**
  - Six secrets, each readable only by the `job` identity.
  - The Netlify token is new and dedicated; the R2 token is scoped to the backup bucket.
  - The owner entered secrets through hidden prompts piped to Secret Manager, so no value appeared in chat, logs or Git.
  - The PostgreSQL credential is *temporarily shared* with the Windows runner. Read-only use is enforced in the application (dump only, plus a production identity pin). This is an F7 residual risk until the coordinated rotation.
- **A7:**
  - Four dedicated identities (`job`, `drive-writer`, `invoker`, `build`). None has a project-level role.
  - The auto-created Compute default identity had no Editor role and is disabled.
  - `drive-writer` is a Contributor on the Shared Drive. A7b was not implemented.
  - The image is built from this PR's head (not master, because a merge was not in scope) and is pinned by digest. Rebuild it from master after merge.
  - Scheduler jobs are created **paused**.
- **A8 evidence:**
  - First production backup: COMPLETE in about 40 min (the Blob export dominates; PG about 14 s).
  - Both copies were verified, and the download re-hash matched.
  - Blob key/byte counts, PG row counts and money totals are identical to the same day's Windows backup.
  - `verify-remote` passed in 15 s.
  - Deletion is refused: Drive trash returns 403; R2 delete and overwrite of a locked object return 409.
  - The heartbeat recorded success; a `/fail` then success sequence was sent.
  - Timed restore of the cloud copy into a disposable local Postgres: 5.8 s. It was then deleted.
  - Estimated spend: $0/month (inside free tiers).

| Step | Owner actions | Billing | Permissions granted | Credential dependencies | Rollback |
|---|---|---|---|---|---|
| **A1** Project + billing | 👤 Create the ops Google Cloud project in the Workspace org. 👤 Link a billing account (**billing activation**). 👤 Budget $5 with 50/90/100% e-mail alerts. 👤 Enforce 2-step verification for the Workspace admin. Enable the Run, Scheduler, Secret Manager, IAM Credentials, Artifact Registry and Drive APIs | Billing account required; free tiers are per billing account | Owner = project Owner; no one else | None | Unlink billing / shut down the project (30-day recovery window) |
| **A2** Backup Shared Drive + scoped external access | 👤 Create the Shared Drive "Cardetail1 Backups" (owner = Manager). 👤 Create an empty OU `cd1-backup-external`, move only this drive into it, and allow external members **for that OU only**. 👤 Optional trust rule allowing only the writer/retention addresses. 👤 Create a separate private Shared Drive for audits/recovery reports (default OU, no external members) | $0 (Workspace pool) | None to the cloud yet | None | Move the drive back to its original OU; remove the OU exception |
| **A3** Cloudflare R2 | 👤 Activate R2 (a payment method may be required even at $0). 👤 Create the backup bucket. 👤 Lifecycle: delete after 35 d. 👤 Bucket lock: 30 d on `blob/`, `pg/`, `manifest/` (not `control/`). 👤 API token "Object Read & Write" scoped to **this bucket only** (runner). 👤 Optional read-only token for restores | Payment method may be required; expected $0 | Runner token cannot change lifecycle or lock rules (account-level, owner only) | New R2 token → secret (A6) | Revoke the token; lifecycle removes objects after 35 d. Locked objects cannot be removed early, by design |
| **A4** healthchecks.io | 👤 Free account. 👤 Checks `backup` (period 1 d, grace 2 h) and `verify` (period 7 d, grace 6 h); optional `retention`. E-mail to the owner | $0 | — | Two ping URLs → secrets (A6) | Delete the checks |
| **A5** Dedicated credentials (with the F7 plan, which is private) | 👤 Prisma Postgres: create a connection string for the cloud backup only. Needs one free slot: the **owner chooses** which slot to free; nothing is revoked blindly. 👤 Netlify PAT for backup only (Netlify has no read-only PAT: accepted risk; shortest expiry available). Backup passphrase: unchanged | $0 | Read-only use by the runner (export/dump) | F7 order: these are new credentials, created **before** any revocation | Revoke the new string/PAT; the Windows runner keeps its own |
| **A6** Secrets | 👤 Owner enters the values into Secret Manager: passphrase, Netlify PAT, PG URL, R2 credentials JSON, two heartbeat URLs (6 versions). The Shared Drive id and the writer account address are plain job variables, kept private | $0 (6 free versions) | Job identity: `secretAccessor` per secret | A5, A3, A4 | Disable or destroy the versions |
| **A7** Identities + jobs | Create service accounts `job`, `drive-writer`, `invoker` (and `job-retention`, `drive-retention` only if A7b is approved). Grants: `job` → `serviceAccountTokenCreator` on `drive-writer` only; `invoker` → `run.invoker` on the jobs only. 👤 Add `drive-writer` to the backup Shared Drive as **Contributor**. Build the image from a reviewed master SHA, push it, and create jobs `backup` and `verify-remote` (1 task, parallelism 1, **timeout 2 h**, max retries 0). Schedules: `backup` 05:30 America/New_York daily, `verify-remote` Sunday 08:00 | $0 expected | As listed; no project-wide roles, no keys | A6 | Pause or delete the Scheduler jobs; remove `drive-writer` from the Shared Drive; delete the jobs |
| **A7b** Optional Drive retention | 👤 Decide on automatic retention. Default: **none**; the owner trashes old files by hand (about 3 GB/year). If yes: `drive-retention` as Content manager, impersonable only by `job-retention`; job `drive-retention` with `CD1_DRIVE_RETENTION_DAYS ≥ 35`, monthly | $0 (third Scheduler job is free) | Content manager on the backup drive only | — | Pause the job; remove `drive-retention` from the drive. Trashed files restore for 30 d |
| **A8** First run + validation | Run `backup` manually. Confirm: (1) the impersonated `drive.file` token can create, list and download; if not, set `CD1_DRIVE_SCOPE=drive` and re-run; (2) the metadata `?scopes=` path, recorded as works or does not; (3) `drive-writer` trashing a file is **refused**; (4) an R2 delete of a locked object is **refused** (409); (5) identity pin OK; (6) counts match the same day's Windows backup; (7) `verify-remote` OK; (8) heartbeat alert fires when a check is paused; (9) timed restore drill (§4). Record in the private recovery report | $0 | — | All of the above | Pause the schedules; the Windows runner remains the backup |


**Status (2026-12-15, after merge):**
- #480 squash-merged with head-SHA protection: master `7bd7a22b`, tree identical to the tested head, CI 6/6.
- Netlify builds remain stopped, so no site deploy happened.
- Image rebuilt from master by the dedicated build identity and pinned by digest on both jobs. Only the image field changed.
- The previous image (built from the PR head) is kept in the registry for rollback: `gcloud run jobs update <job> --image=<previous digest>`.
- Supervised run on the master image: `backup --force` COMPLETE in about 45 min; `verify-remote` OK, with both destinations identical.
- Schedules are enabled: daily 05:30 ET, verify Sunday 08:00 ET.
**Runner sync (2026-12-16, after F10):**
- Image rebuilt from master `ed910a35` (only `scripts/lib/blob-backup-core.js` differs from `7bd7a22b`: `cd1-ops-events` is `ephemeral`, never exported) and pinned by digest on both jobs; job diff = image only. Previous image (tag `7bd7a22b`) kept for rollback.
- Supervised `backup --force` 19:38–20:23Z COMPLETE (Blob size unchanged vs the 10:30Z run although 15+ events existed); `verify-remote` OK, both copies identical.
- Windows runner worktree moved to `ed910a35` (lockfile unchanged); previous commit tagged locally `backup-runner-prev-4c3c23d5`. Rollback: `git checkout --detach backup-runner-prev-4c3c23d5` in that worktree. Forced Blob run on it 2026-12-16 20:25–21:14Z: verify OK, SUMMARY COMPLETE, copies in both folders, size unchanged vs the 03:00 run.
- No earlier backup contains operational events: the first event was written 2026-12-16 17:45Z, after both runners' last backups of that day. Historical copies untouched.

## 6. Migration and exit criteria
1. Run in parallel: Windows (03:00) and cloud (05:30) both run daily.
2. F9 is closed when there are 7 consecutive cloud `SUMMARY COMPLETE` days with both destinations verified, one weekly `verify-remote` OK, one timed restore within RTO, and the heartbeat alert proven by pausing a check once.
3. After that, Windows stays as a third copy. Its local `-Check` alert remains; failures no longer block.
4. To roll back the migration, disable the two Scheduler jobs. The Windows runner is untouched throughout.

## 7. F10 supervision scope
- Covered: both backup jobs have an external heartbeat, e-mail alerts, and a fail ping carrying a sanitized summary. Cloud Logging keeps 30 days by default; 90-day retention on the `_Default` bucket is optional and within the free allowance at this volume.
- Not yet covered: the 4 Netlify scheduled functions. They can get the same treatment later with one healthchecks.io check each, pinged at the end of a successful run; that needs a separate PR and approval.

## 8. Commercial extensibility (not implemented)
- `runner.js` has a job registry. `ads-import` and `gsc-import` are reserved and exit 2.
- A future import reuses the image, lease, heartbeat and storage clients, plus:
  - a read-only OAuth credential (Google Ads API, Search Console `webmasters.readonly`) in its own secret;
  - its own Scheduler job and healthchecks check;
  - a destination design (for example, daily JSON snapshots in R2 under `marketing/`).
- Each needs its own owner approval. No dashboard is in scope.

## 9. Map

| Section | Content |
|---|---|
| Entry points | `scripts/cloud-backup/runner.js` (`backup`, `verify-remote`), `scripts/cloud-backup/drive-consent.js` (Google One fallback only; unused for Workspace), `scripts/cloud-backup/Dockerfile` |
| Dependencies | Node 22, PostgreSQL 17 client, `@netlify/blobs`; HTTP only to Netlify, Prisma Postgres, Google OAuth/Drive, R2, healthchecks.io |
| Data ownership | Writes only backup objects + `manifest/` + `control/` in its own destinations; reads production read-only |
| Parameters | `CD1_DRIVE_SHARED_ID`, `CD1_DRIVE_WRITER` (impersonated writer), `CD1_DRIVE_SCOPE` (drive.file), `CD1_DRIVE_RETENTION`, `CD1_DRIVE_RETENTION_MODE`, `CD1_DRIVE_RETENTION_DAYS`, `CD1_DRIVE_RETENTION_MAX_DELETE`, `CD1_DRIVE_RETENTION_APPLY`, `CD1_HEARTBEAT_RETENTION_URL` (retention job only, §2a), `CD1_BACKUP_DESTINATIONS` (drive,r2), `CD1_CONTROL` (r2), `CD1_DRIVE_FOLDER`, `CD1_SITE_ID`, retries 3, lease 4 h, max age 26 h, Drive retention 35 d |
| Tests | `node --require ./tests/support/test-isolation.cjs --test tests/cloud-backup.test.js tests/drive-retention-a7b.test.js tests/pg-click-id-scrub.test.js tests/blob-backup.test.js tests/pg-backup.test.js` (synthetic; no network; the PG parity cases need `CD1_PG_SCRUB_TEST_DATABASE_URL` on a local disposable database) |
| Known limitations | Blob export is a read window, not a point-in-time snapshot (unchanged). Drive create-only is check-then-create, which the lease makes safe. Cloud Run Jobs free-tier applicability is unverified. The image is not built in CI yet |
