# Production database migrations

Every production migration needs the owner's explicit authorization, given separately from any merge or deploy. Never run `prisma migrate dev`, `migrate reset` or `db push` against production. Never mark a migration as applied with `migrate resolve --applied`.

## Gate (every release, read-only)
Run `scripts/migration-drift-check.js` before every release, as runbooks §3 step 4a. A release that declares "0 migrations" must pass it with no `--expect-pending`.

## History
- **2026-08-07 00:03Z:** the last `migrate deploy` ran from a Windows checkout that predated PR #183. This is why five of the seven recorded checksums are those of the CRLF files.
- **2026-08-11:** PR #183 merged `20260726120000_owner_studio_catalog_draft_version` and `20260729120000_owner_studio_catalog_draft_site_unique`.
- **2026-12-27 audit:**
  - production had 7 of 9 migrations;
  - the schema drift was exactly those two;
  - every `Os*` table was empty.
- **2026-12-27 01:32:15Z:** both migrations applied to production with owner authorization (stage 1, gated, `lock_timeout=3000`, about 2 s, exit 0). Afterwards the gate printed PASS with no pending migration: 9/9 applied, checksums match the CRLF files, zero schema drift. Every table count was unchanged except `_prisma_migrations` (7 to 9); the `LedgerEntry` sum was unchanged. `20261222120000_sms_owner_reply_conversations` (#505) is not applied.
- **Effect of the two missing migrations:** reading or creating an Owner Studio catalog draft failed with Prisma `P2022`, while `probeOwnerStudioCatalogSchema` reported `ready`, because it selects only `id`. In production the catalog API answers `403 owner_studio_disabled` before reaching the database (`OWNER_STUDIO_ENABLED` is off), so the defect was latent and never user-visible.

- **2026-12-27 (Event A of release `0aa0925d`, before deploy `6b307e94` at 03:14Z):** `20261222120000_sms_owner_reply_conversations` applied with owner authorization; 10/10 applied, zero drift.
- **Applied 2026-12-28 01:53:08Z (event A, owner-authorized, `lock_timeout=3000`, exit 0, 4.5 s; 11/11, zero drift, counts unchanged):** `20261228120000_f5_notification_delivery_state` (F5 minimum). Additive and rollback compatible: no new enum value (an ambiguous SMS is `failed` + `ambiguousAt`), eight nullable `SmsOutbox` columns, a unique index on `SmsOutbox.submitAttemptId`, and the new table `NotificationDelivery`. It must be applied before the code that reads those columns is deployed (Event A, then Event B).

## Procedure
1. **Preconditions, all required:**
   - the Windows and cloud backups of the same day are `SUMMARY COMPLETE`;
   - no deploy started in the last 30 minutes;
   - the gate prints `PASS` with exactly the planned `--expect-pending`;
   - for every table the migration alters, the row count and any uniqueness precondition are as planned;
   - `pg_stat_activity` shows no long transaction on those tables;
   - the worktree is clean at the exact master SHA, after a real `npm ci`, with no `.env` file (`prisma.config.ts` loads `dotenv`);
   - the connection is `DIRECT_URL`, never the pooled URL.
2. **Lock timeout.** Append `options=-c lock_timeout=3000` (URL-encoded) to `DIRECT_URL`.
   - Verified 2026-12-27: the production server, PostgreSQL 17.2, accepts the parameter.
   - On a replica, `prisma migrate deploy` with that URL stopped after about 3 s with `55P03` while a concurrent transaction held a lock. The schema was unchanged.
   - Without the parameter, the migration waited for the full length of the blocking transaction.
3. **Run.** `npx prisma migrate deploy`, exactly once.
4. **Verify:**
   - `migrate status` reports "up to date";
   - the gate prints `PASS` with no `--expect-pending`;
   - row counts of the touched tables are unchanged;
   - functional check of the affected feature;
   - `db-health` returns 200;
   - no new function errors in the next scheduled cycle.

## Stop criteria (stop and report; never retry automatically)
- Any precondition fails.
- `migrate status` or the gate shows anything other than the planned pending list.
- Any error during `migrate deploy`, including `55P03` (lock timeout).
- After the run, the gate fails or counts differ.
- New 5xx responses from functions that use the touched tables.

## Recovery
- **Lock timeout or other failure inside a migration.** Each migration runs in its own transaction, so PostgreSQL rolls that migration back. Prisma still records a row with `finished_at` null, and every later `migrate deploy` is refused with `P3009` until it is resolved.
  - Earlier migrations in the same run stay applied, and that state is consistent.
  - With the owner's approval: `npx prisma migrate resolve --rolled-back <name>`, then remove the cause, then run `migrate deploy` once more.
  - This sequence was tested on a replica on 2026-12-27.
- **Reverting a migration that succeeded.** Use a forward fix where possible. A reverse SQL is acceptable only while the touched tables are still empty. It must run in one transaction, refuse to run when rows exist, and delete only that migration's `_prisma_migrations` rows. The owner approves it per case.
- **Last resort.** Restore the same-day encrypted Postgres backup (runbooks §6).
