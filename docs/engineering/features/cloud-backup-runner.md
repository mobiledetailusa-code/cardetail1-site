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
| Executor | Cloud Run Jobs + Cloud Scheduler | Independent of the owner PC; job timeout covers the ~51 min Blob export; no server to patch |
| Owner-accessible destination | **Existing Cardetail1 Google Workspace Drive (2 TB), dedicated Shared Drive** | Already paid for; the owner can download a backup without any cloud console; no user token to expire |
| Independent destination | Cloudflare R2 | Different provider and credentials; free tier covers the volume; prefix-scoped bucket lock blocks deletion |
| Google Cloud Storage | **Not required** | Its two roles move elsewhere: the lease and daily checkpoint use R2 atomic conditional writes (`If-None-Match: *`, `If-Match`); the backups go to Drive. The GCS adapter stays in code (`CD1_BACKUP_DESTINATIONS=…,gcs`, `CD1_CONTROL=gcs`) as a fallback only |
| Heartbeat | healthchecks.io Hobbyist (free, 20 checks) | External to both clouds: also alerts when the scheduler or the whole project stops |

### Drive authentication: Google Workspace (owner confirmed 2026-12-14)
- **Access.** A dedicated Shared Drive (for example "Cardetail1 Backups") with the Cloud Run runner service account as its only non-human member, role **Content manager**.
- **Token.** The runner gets its token from the Cloud Run metadata server with scope `drive.file`. There is no user refresh token, no key file and no domain-wide delegation.
- **Least privilege.**
  - The account sees only the one Shared Drive it belongs to, and `drive.file` limits it further to files it created.
  - Content managers can move items to trash but cannot permanently delete them. Shared Drive trash keeps items for 30 days.
  - Shared Drive manager rights stay with the owner.
- **External member setting.** The service account address is outside the Workspace domain, so this one Shared Drive must allow members from outside the organization. The admin setting has to permit that for shared drives; nothing else in the organization changes.
- **Storage.** Files count against the Workspace pooled storage (the existing 2 TB). No new purchase.
- **Fallback.** `CD1_DRIVE_OAUTH` together with `scripts/cloud-backup/drive-consent.js` stays only for a Google One account. It is not used here.
- **UNVERIFIED until A8.** That the metadata server honours the `scopes` parameter for the Drive scope on Cloud Run Jobs. If it does not, the documented alternative is `iam.serviceAccounts.getAccessToken` on itself, which also needs no key file.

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
| Drive (Shared Drive) | Runner moves its own files older than 35 days to trash (Shared Drive trash keeps them 30 days) | Runner cannot permanently delete (Content manager); owner is Manager with 2-step verification (§5 A1) |
| R2 | Lifecycle deletes after 35 days | Bucket lock on `blob/`, `pg/` and `manifest/` for 30 days: no credential can delete or overwrite a recovery point younger than 30 days. Not on `control/` |
| Windows PC | 30 days (unchanged) | Local, BitLocker folder |

- **RPO target:** 24 h nominal, alert at 26 h (daily ping period 24 h + grace 2 h).
- **RTO target:** 4 h (runbooks §6).
- `verify-remote` fails when the newest copy is older than 26 h.

## 3. Cost projection (pricing checked 2026-12-14; recheck before §5 A1)

| Item | Expected use | Free allowance | Monthly cost |
|---|---|---|---|
| Cloud Run Job, 1 vCPU / 1 GiB | ~55 min/day ≈ 102k vCPU-s, 102k GiB-s | Free tier applies per billing account; whether Jobs draw from it is **UNVERIFIED** | $0 (with free tier); **$2.05** at list price ($0.000018/vCPU-s, $0.000002/GiB-s) |
| Cloud Scheduler | 2 jobs | 3 jobs per billing account | $0 |
| Secret Manager | 6 active versions (no Drive token in Workspace mode), ~220 accesses | 6 versions, 10k accesses | $0 (destroy superseded versions after each rotation) |
| Artifact Registry | 1 image ≈ 0.25 GB | 0.5 GB | $0 |
| Google Drive | ≈ 0.3 GB (35 d × 8.1 MB) | Existing 2 TB plan | $0 (no new purchase) |
| Cloudflare R2 Standard | ≈ 0.3 GB; < 1k writes, < 5k reads | 10 GB, 1M Class A, 10M Class B, free egress | $0 |
| Internet egress from Cloud Run | ≈ 0.5 GB (R2 upload + verify download) | — | ≤ $0.06 |
| healthchecks.io Hobbyist | 2 checks | 20 checks | $0 |
| GCS | not provisioned | — | $0 |
| **Total** | | | **expected $0–$2.15; worst case ≈ $2.35** |

- A $5 budget with alerts at 50/90/100% is part of §5 A1.
- Daily volume measured on the owner PC: Blob ≈ 5.4 MB, PG ≈ 2.7 MB.

Quotas that matter:
- Cloud Run task timeout: set to 3 h, which covers the 51 min export plus retries.
- Drive API: uploads are a handful per day, far below per-user limits.
- R2 bucket lock: up to 1,000 rules.
- Secret Manager free tier: 6 versions, so destroy superseded versions after every rotation.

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

## 5. Owner authorization checklist (nothing done yet; each line is a separate approval)

- **A1 Accounts and billing.**
  - Create a Google Cloud project for ops.
  - Link a billing account. This is the billing activation.
  - Set a $5 budget with e-mail alerts.
  - Turn on 2-step verification on the Cardetail1 Google account, enforced for the Workspace admin.
- **A2 Drive account type: Workspace (confirmed 2026-12-14).** In Workspace:
  - Create the Shared Drive.
  - Allow external members for that drive only.
  - After A7, add the runner service account as Content manager.
  - Enable the Drive API in the ops project.
- **A3 Cloudflare R2.**
  - Activate R2. A payment method on file may be required even within the free tier.
  - Create the bucket with a lifecycle rule (35 d) and a bucket lock (30 d on `blob/`, `pg/`, `manifest/`).
  - Create an API token with Object Read & Write on that bucket only.
- **A4 healthchecks.io.**
  - Create a free account.
  - Create two checks: `backup` (period 1 d, grace 2 h) and `verify` (period 7 d, grace 6 h), with e-mail alerts.
- **A5 Dedicated credentials.** Coordinated with the F7 plan, which is private.
  - A Postgres connection string for the cloud backup. This needs a free slot; the owner picks which slot, and nothing is revoked blindly.
  - A Netlify PAT for backup only.
  - The backup passphrase stays the same so there is one restore secret.
- **A6 Secrets.** The owner enters every value into Secret Manager: the passphrase, the Netlify token, the PG URL, R2 credentials, and two heartbeat URLs. The agent never sees them. The Shared Drive id is a plain job variable (`CD1_DRIVE_SHARED_ID`), not a secret, and it is kept out of this repository.
- **A7 Deploy.**
  - Build and push the image from a reviewed master SHA.
  - Create service accounts:
    - runner: `secretmanager.secretAccessor` on its 6 secrets only, plus Content manager on the one Shared Drive (A2), and no key files;
    - scheduler invoker: `run.invoker` on the two jobs only.
  - Create both jobs with timeout 3 h, max retries 1, parallelism 1, `CD1_PG_EXPECT_SYSID` set to the pinned value (private).
  - Create the schedules: backup daily 05:30 America/New_York (after the Windows 03:00 run); verify on Sundays at 08:00.
- **A8 First run.**
  - Execute once manually.
  - Compare counts with the Windows backup of the same day.
  - Run `verify-remote`.
  - Run a timed restore drill.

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
| Parameters | `CD1_DRIVE_SHARED_ID` (Workspace mode), `CD1_BACKUP_DESTINATIONS` (drive,r2), `CD1_CONTROL` (r2), `CD1_DRIVE_FOLDER`, `CD1_SITE_ID`, retries 3, lease 4 h, max age 26 h, Drive retention 35 d |
| Tests | `node --require ./tests/support/test-isolation.cjs --test tests/cloud-backup.test.js tests/blob-backup.test.js tests/pg-backup.test.js` (synthetic; no network) |
| Known limitations | Blob export is a read window, not a point-in-time snapshot (unchanged). Drive create-only is check-then-create, which the lease makes safe. Cloud Run Jobs free-tier applicability is unverified. The image is not built in CI yet |
