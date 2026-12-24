# Accelerate → Prisma Postgres pooled TCP (LIVE)

Status: **LIVE since 2026-12-16** — master `bcbb0849` (#482), deploy `6b21fa3d`; production-context `DATABASE_URL` = pooled form, `DIRECT_URL` = direct form of a dedicated application credential. Immediate rollback: restore `6b20754d` (Accelerate) while the legacy credential is valid.

## Why
Prisma deprecated Accelerate; the Console now issues only `postgres://` strings. Hosted Prisma Postgres Accelerate URLs keep working with ≥30 days' notice before any cutoff ([Prisma: switch from Accelerate](https://www.prisma.io/docs/postgres/database/switch-from-accelerate)). Official recommendation for Node/serverless functions with TCP: pooled TCP (`pooled.db.prisma.io`, PgBouncer transaction mode) through `@prisma/adapter-pg`, client created once per instance.

## Change
- `netlify/lib/prisma.js`: recognises the pooled endpoint (`connectionMechanism()` → `pooled_postgres`) and bounds each instance's `pg` pool (`max` 3 pooled / 2 direct, idle 10 s, connect 5 s; `CD1_PG_POOL_MAX` 1–10 overrides). The Accelerate branch stays, so rollback is an env-only switch back.
- No schema, migration, flag or business-logic change. Nothing used Accelerate caching (`cacheStrategy`, `$accelerate`, `withAccelerate`).

## Transaction-mode compatibility (code audit)
Only transaction-scoped session state is used, which PgBouncer transaction mode supports: `pg_advisory_xact_lock` (capacity lock, payment authority, review lifecycle), `set_config('lock_timeout', …, true)`, `SET TRANSACTION READ ONLY`, interactive `$transaction` (incl. isolation levels). No session advisory locks, plain `SET`, `LISTEN/NOTIFY` or prepared-statement reliance. Keep it that way (comment in `prisma.js`).

## Validation (isolated staging database, 2026-12-15)
`scripts/pooled-tcp-validation.js` builds clients exactly like production, uses the real `postgres-advisory-lock`, refuses the production database by system id, and works only in its own schema (dropped afterwards). 20 simulated function instances, 60 concurrent lock-protected bookings:

| Check | Result |
|---|---|
| Concurrent pooled queries | 100/100, p50 386 ms incl. connect |
| Lost updates under advisory lock | 0 (52 committed, 8 refused busy, 0 errors) |
| F1-style capacity (cap 5) | exactly 5 granted |
| Bounded lock wait | refused 55P03 in ~770 ms (budget 700 ms) |
| `lock_timeout` leak across pooled transactions | none (20 clients) |
| Warm short transaction | p50 48 ms, p95 149 ms |
| Backend connections | 25 (Starter direct limit 45; pooler counts against it) |
| Cold first query | ~340 ms |

Lesson: one client running many concurrent lock transactions exhausts its own small pool (interactive transaction start timeout). Functions serve one request per instance, so this matches production; do not fan out parallel `$transaction` calls inside one invocation.

## Worker-level validation (isolated schema on the staging database, 2026-12-15)
`scripts/pooled-tcp-workers.js` runs real production code through pooled TCP in a disposable schema (migrations applied with `?schema=`, dropped afterwards); no SMS is sent.

| Check | Result |
|---|---|
| SMS outbox: 12 workers drain 36 rows (`claimNextSms`) | each claimed exactly once |
| Stripe event inbox: same event delivered 20× concurrently | 1 row, 19 duplicates, 0 errors |
| Pool exhaustion inside one instance (pool 2, 8 transactions) | 2 ok, 6 fail fast with P2028 in ~1.7 s; client recovers |
| `SET LOCAL statement_timeout` | fails in ~0.57 s; no leak |
| Server-side disconnect (backends terminated) | 12/12 clients recover |
| App load + concurrent `pg_dump` (backup path) | all ok; peak 21/45 backends |
| Cold start (require + connect + first query) | ~290 ms |

Scheduled workers: `twilio-outbox-worker` (outbox claim, covered), `request-expiry-sweep` (booking mirror reconciliation: ordinary Prisma reads/upserts, covered by the transaction checks), `confirm-analytics-recovery` and `attribution-retention-purge` (Blob only, no database). Build: no Accelerate extension or `--no-engine` generate; `@prisma/adapter-pg` and `pg` already bundled as external modules; the build does not connect to the database.

## Activation (separate owner authorization; not done)
1. Owner creates a connection string in the production database; the Console shows pooled and direct forms. Pooled → Netlify `DATABASE_URL` (production context only); direct → `DIRECT_URL`.
2. Merge this PR, then a production release of master with only these two production values changed (runbooks §3), then smoke: db-health, booking read, capacity lock, scheduled workers.
3. Monitoring for 24 h with explicit rollback triggers (database health failures, Prisma connection/timeout errors, webhook 5xx, lock-busy rate, stuck outbox leases, backend connections near the limit).
4. Rollback: restore the previous published deploy while the Accelerate credential is still valid. Before that credential is revoked, build unpublished env-only rollback twins of the previous release targets with the new pooled credential (older code already supports `postgres://` through the adapter).
5. Scheduled workers and the backup runners are unaffected (backups use their own direct credential).

## Outbox claim fix (LIVE 2026-12-18, #492)

Production logs (2026-12-16/18) show that `twilio-outbox-worker` exceptions were not cold starts. The preceding tick ran on the same warm instance. The pg pool closes idle connections after 10 s, so every 2-minute tick opens a new connection to the pooler, and a slow or failing pooler login exceeded Prisma's default 2 s interactive `maxWait` (P2028; one `08P01 server_login_retry`). The fix is scoped to the outbox claim:
- `claimNextSms` sets `maxWait`/`timeout` to 5 s, equal to the pool `connectionTimeoutMillis`. Global defaults are unchanged.
- Transient connection errors raised by the claim (Prisma P1001/P1002/P1008/P1017/P2024/P2028, SQLSTATE class 08, 57P01–03, 53300, socket resets, and the code-less pg messages for a dropped or timed-out connection) return `503 {error: db_unavailable, reason: <code>}` instead of throwing. Nothing was claimed, the platform no longer replays the invocation three times, and the next tick retries. Other errors still throw.
- A 15 s run budget stops new claims inside the 30 s scheduled-function limit.
- The failure reason is a sanitized lower-case code, so the 90-day event log keeps it. Previously upper-case codes were dropped.
- Tests (`tests/sms-outbox-transient-db.test.js`, disposable PostgreSQL behind a delaying proxy): a 3 s connect fails the default but passes the claim; a 7 s connect and a refused connection leave rows untouched; recovery sends exactly once; 4 concurrent workers send 8 messages exactly once. The outbox, STOP, consent and review-lifecycle suites also pass.
- Released 2026-12-18 18:16Z as deploy `6b257471` (master `62d75dd8`, CI 6/6 on head `d32568d6`); rollback `6b22e587` (same env). Before: 13 exceptions 12-16..12-18 plus Healthchecks DOWN/UP pairs (latest 12-18 11:38Z and 12:32Z).
- 48 h monitoring (to 2026-12-20 18:16Z): no worker `exception`; isolated `db_unavailable` tolerated, 3+ consecutive investigated; no SmsOutbox `attemptCount>1`, expired lease or duplicate SID; the next natural commercial SMS reaches sent/delivered. No synthetic SMS to real customers. Rollback triggers: new non-connection exception, duplicate SMS, stuck lease, worker DOWN >10 min.

## Production release and open limitations (2026-12-16)
- Release audit and smoke: see [state.md](../state.md). Scheduled workers ran cleanly after publish.
- **Stripe webhooks:** no live events occurred; production webhook handling on pooled TCP is unproven until the first real event (watch it). Idempotency was validated only on isolated infrastructure.
- **Rollback twins:** unpublished drafts were built but run in the `deploy-preview` context (legacy environment), so they are not valid after the legacy credential is revoked. Use the rebuild procedure in [runbooks §4](../runbooks.md#4-rollback).
- **Monitoring gap:** the approved trigger "db-health non-200 twice in 5 min" needs minute-level checks; the interim owner-PC check runs every 30 min and only while the PC is on. Zero-cost fix evaluated: a Cloud Monitoring uptime check on the existing project (1-min, 3 regions ≈ 131k executions/month, inside the 1M free tier) with an email alert; alerting on uptime metrics is not charged. Needs owner authorization to create.
- **SSL warning:** `pg` warns that `sslmode=require` is currently treated as `verify-full` and will follow libpq semantics (no certificate verification) in the next major version. Current behaviour is full verification. Fix without weakening TLS: normalize `sslmode=require` to `verify-full` for Prisma Postgres hosts in `prisma.js` (code PR) or set `verify-full` in the stored URLs; do not use `uselibpqcompat`.
- **Non-production contexts** (`deploy-preview`, `branch-deploy`, `dev`) still hold the legacy credential; previews are database-blocked by runtime isolation. Clear or replace them before the legacy credential is revoked.
- **Transient transaction-start failures (observed 2026-12-16 → 12-18, read-only investigation):** `twilio-outbox-worker` logged 13 `exception` outcomes, often in bursts of three (the Netlify retries of one scheduled tick). In the function logs (7-day retention) the causes were Prisma `P2028` ("Unable to start a transaction in the given time"; the default interactive `maxWait` is 2 s, while the pool `connectionTimeoutMillis` is 5 s) and one `08P01 server_login_retry` from the pooled endpoint, which coincided with a P2028 burst. The failure happens before any row is claimed, so there was no message loss, no duplicate and no stuck lease. The outbox had no rows after 2026-12-15, and the next tick retries. No user-facing function logged an invoke error in the same window. Before R1: watch the rate, and consider an explicit `maxWait` ≥ 5 s for the remaining interactive transactions that use the default (outbox claim, SMS consent, customer address/profile, owner-studio repositories).
