# Accelerate → Prisma Postgres pooled TCP (prepared, not active)

Status: code ready, **not active**. Production keeps the Accelerate `DATABASE_URL` until a separately authorized env-only release.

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

## Activation (separate owner authorization; not done)
1. Owner creates a connection string in the production database; the Console shows pooled and direct forms. Pooled → Netlify `DATABASE_URL` (production context only); direct → `DIRECT_URL`.
2. Env-only release of the published commit (runbooks §3), then smoke: db-health, booking read, capacity lock, scheduled workers.
3. Rollback: set `DATABASE_URL` back to the Accelerate value and release env-only; the Accelerate credential stays until the new path is stable.
4. Scheduled workers and the backup runners are unaffected (backups use their own direct credential).
