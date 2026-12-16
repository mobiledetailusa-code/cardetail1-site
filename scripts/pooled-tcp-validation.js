#!/usr/bin/env node
'use strict';
/**
 * Pooled-TCP validation harness for the Accelerate → Prisma Postgres pooled migration.
 * ISOLATED infrastructure only: refuses the pinned production database (system id) before any write.
 *
 *   CD1_POOL_TEST_URL=<postgres://...@pooled.db.prisma.io:5432/postgres?sslmode=require>   (env only; never argv)
 *   CD1_POOL_TEST_DIRECT_URL=<same credential on db.prisma.io>   (optional: backend connection counts)
 *   CD1_PG_PRODUCTION_SYSID=<production system id to refuse>      (required)
 *   node scripts/pooled-tcp-validation.js [--instances 12] [--ops 40]
 *
 * Builds clients exactly like production (netlify/lib/prisma.js poolOptions + PrismaPg) and the real capacity
 * lock (netlify/lib/postgres-advisory-lock.js). Uses only its own schema `cd1_pool_test`, dropped at the end.
 * Prints counts, timings and pass/fail only; never the URL.
 */
const { PrismaClient } = require('@prisma/client');
const { PrismaPg } = require('@prisma/adapter-pg');
const { poolOptions, isPooledPrismaPostgresUrl } = require('../netlify/lib/prisma');
const { createPostgresLock, isLockTimeoutError } = require('../netlify/lib/postgres-advisory-lock');

const arg = (n, d) => { const i = process.argv.indexOf(`--${n}`); return i > 0 ? Number(process.argv[i + 1]) : d; };
const INSTANCES = arg('instances', 12); // simulated warm function instances (each its own pool)
const OPS = arg('ops', 40); // concurrent lock-protected increments
const url = String(process.env.CD1_POOL_TEST_URL || '').trim();
const pin = String(process.env.CD1_PG_PRODUCTION_SYSID || '').trim();
const results = [];
const check = (name, ok, detail = '') => { results.push({ name, ok }); console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ` — ${detail}` : ''}`); };
const pct = (a, p) => { const s = [...a].sort((x, y) => x - y); return Math.round(s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))]); };
const make = () => new PrismaClient({ adapter: new PrismaPg({ connectionString: url, ...poolOptions(url) }) });

(async () => {
  if (!url || !pin) { console.error('usage: set CD1_POOL_TEST_URL and CD1_PG_PRODUCTION_SYSID (env only)'); process.exit(2); }
  console.log(`endpoint: ${isPooledPrismaPostgresUrl(url) ? 'pooled' : 'direct'}; pool ${JSON.stringify(poolOptions(url))}; instances ${INSTANCES}; ops ${OPS}`);
  const t0 = Date.now();
  const admin = make();
  const [{ sysid }] = await admin.$queryRawUnsafe('SELECT system_identifier::text AS sysid FROM pg_control_system()');
  const cold = Date.now() - t0;
  if (sysid === pin) { console.error('REFUSED: this is the production database'); await admin.$disconnect(); process.exit(3); }
  check('isolated target (not production)', true, `cold first query ${cold} ms`);
  try {
    await admin.$executeRawUnsafe('CREATE SCHEMA IF NOT EXISTS cd1_pool_test');
    await admin.$executeRawUnsafe('CREATE TABLE IF NOT EXISTS cd1_pool_test.counter (id int PRIMARY KEY, n int NOT NULL, slots int NOT NULL DEFAULT 0)');
    await admin.$executeRawUnsafe('INSERT INTO cd1_pool_test.counter (id, n, slots) VALUES (1, 0, 0) ON CONFLICT (id) DO UPDATE SET n = 0, slots = 0');

    // 1. Many instances, each with its own pool, hitting the pooler at once.
    const clients = Array.from({ length: INSTANCES }, make);
    const lat = [];
    await Promise.all(clients.flatMap((c) => Array.from({ length: 5 }, async () => { const s = Date.now(); await c.$queryRawUnsafe('SELECT 1'); lat.push(Date.now() - s); })));
    check('concurrent connections through the pooler', lat.length === INSTANCES * 5, `${lat.length} queries, p50 ${pct(lat, 50)} ms, p95 ${pct(lat, 95)} ms`);

    // 2. Transaction integrity + F1-style capacity enforcement with the real advisory lock helper:
    //    OPS concurrent "bookings" for a capacity of 5; exactly 5 may succeed, no lost updates.
    const CAP = 5;
    let granted = 0; let busy = 0; let other = 0;
    // Lambda model: one request in flight per function instance; instances run in parallel.
    const perClient = clients.map((c, k) => Array.from({ length: OPS }, (_, i) => i).filter((i) => i % clients.length === k));
    await Promise.all(perClient.map(async (ids, k) => { for (const i of ids) { const c = clients[k]; await (async () => {
      const lock = createPostgresLock({ prisma: c, acquireBudgetMs: 8000 });
      try {
        await lock.withLock(['cap:2026-12-20:slot-a'], async () => {
          // Like production, work() runs on the same client after the lock transaction holds the key.
          const [{ slots, n: before }] = await c.$queryRawUnsafe('SELECT slots, n FROM cd1_pool_test.counter WHERE id = 1');
          await new Promise((r) => setTimeout(r, 5));
          await c.$executeRawUnsafe('UPDATE cd1_pool_test.counter SET n = $1 WHERE id = 1', Number(before) + 1);
          if (slots < CAP) { await c.$executeRawUnsafe('UPDATE cd1_pool_test.counter SET slots = slots + 1 WHERE id = 1'); granted += 1; }
        });
      } catch (e) { if (isLockTimeoutError(e) || /busy|budget/i.test(String(e && (e.code || e.message)))) busy += 1; else { other += 1; console.log('  error:', String(e && e.message).split('\n')[0].slice(0, 120)); } }
    })(); } }));
    const [{ n, slots }] = await admin.$queryRawUnsafe('SELECT n, slots FROM cd1_pool_test.counter WHERE id = 1');
    check('no lost updates under the advisory lock', Number(n) === OPS - busy - other, `n=${n}, ops=${OPS}, busy=${busy}, errors=${other}`);
    check('capacity never exceeded (F1)', Number(slots) === CAP && granted === CAP, `slots=${slots}, granted=${granted}, cap=${CAP}`);

    // 3. Bounded wait: a held lock makes the second waiter fail with 55P03 within its budget.
    const holder = clients[0]; const waiter = clients[1 % clients.length];
    let release; const held = new Promise((r) => { release = r; });
    const h = createPostgresLock({ prisma: holder, acquireBudgetMs: 2000 }).withLock(['test:hold'], () => held);
    await new Promise((r) => setTimeout(r, 500));
    const ws = Date.now(); let timedOut = false;
    try { await createPostgresLock({ prisma: waiter, acquireBudgetMs: 700 }).withLock(['test:hold'], async () => {}); } catch (e) { timedOut = isLockTimeoutError(e) || /busy|budget/i.test(String(e && (e.code || e.message))); }
    const waited = Date.now() - ws; release(); await h;
    check('bounded lock wait (55P03 within budget)', timedOut && waited < 2500, `waited ${waited} ms, refused as busy: ${timedOut}`);

    // 4. No session-state leak across pooled transactions (set_config local + SET TRANSACTION).
    const leaks = [];
    for (const c of clients) {
      await c.$transaction(async (tx) => { await tx.$queryRawUnsafe("SELECT set_config('lock_timeout', '123ms', true)"); await tx.$executeRawUnsafe('SET TRANSACTION READ ONLY'); }).catch(() => {});
      const [{ v }] = await c.$queryRawUnsafe("SELECT current_setting('lock_timeout') AS v");
      if (v === '123ms') leaks.push(v);
    }
    check('no lock_timeout leak to later transactions', leaks.length === 0, `${clients.length} clients checked`);

    // 5. Warm latency of a typical short transaction.
    const tl = [];
    for (let i = 0; i < 30; i += 1) { const s = Date.now(); await clients[i % clients.length].$transaction(async (tx) => { await tx.$queryRawUnsafe('SELECT n FROM cd1_pool_test.counter WHERE id = 1 FOR UPDATE'); }); tl.push(Date.now() - s); }
    check('warm transaction latency', true, `p50 ${pct(tl, 50)} ms, p95 ${pct(tl, 95)} ms`);

    // 6. Backend connections used (needs the direct URL of the same credential).
    if (process.env.CD1_POOL_TEST_DIRECT_URL) {
      const d = new PrismaClient({ adapter: new PrismaPg({ connectionString: process.env.CD1_POOL_TEST_DIRECT_URL, max: 1 }) });
      const [{ c }] = await d.$queryRawUnsafe('SELECT count(*)::int AS c FROM pg_stat_activity WHERE datname = current_database()');
      check('backend connections within Starter direct limit (45)', Number(c) <= 45, `${c} backends`);
      await d.$disconnect();
    }
    await Promise.all(clients.map((c) => c.$disconnect()));
  } finally {
    await admin.$executeRawUnsafe('DROP SCHEMA IF EXISTS cd1_pool_test CASCADE').catch(() => {});
    await admin.$disconnect();
  }
  const failed = results.filter((r) => !r.ok).length;
  console.log(failed ? `RESULT: ${failed} FAILED` : 'RESULT: ALL PASS');
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error('ERROR', String(e && e.message).split('\n')[0].replace(/postgres(ql)?:\/\/\S+/g, '<url>')); process.exit(1); });
