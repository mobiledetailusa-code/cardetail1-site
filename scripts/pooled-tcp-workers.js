#!/usr/bin/env node
'use strict';
/**
 * Worker-level pooled-TCP validation (ISOLATED infrastructure only).
 * Runs real production code paths (SMS outbox claim, Stripe event inbox) through pooled TCP against a
 * disposable schema, plus exhaustion, timeout, recovery, cold-start and backup-headroom checks.
 *
 *   CD1_POOL_TEST_URL / CD1_POOL_TEST_DIRECT_URL   pooled + direct URL of a NON-production database (env only)
 *   CD1_PG_PRODUCTION_SYSID                        production system id to refuse (required)
 *   Schema `cd1_pool_wk` must exist (prisma migrate deploy with ?schema=cd1_pool_wk); dropped at the end.
 * No SMS is sent: only the claim step runs. Prints counts/timings only, never URLs.
 */
const { spawn, spawnSync } = require('node:child_process');
const { PrismaClient } = require('@prisma/client');
const { PrismaPg } = require('@prisma/adapter-pg');
const prismaLib = require('../netlify/lib/prisma');

const SCHEMA = 'cd1_pool_wk';
const url = String(process.env.CD1_POOL_TEST_URL || '').trim();
const direct = String(process.env.CD1_POOL_TEST_DIRECT_URL || '').trim();
const pin = String(process.env.CD1_PG_PRODUCTION_SYSID || '').trim();
const results = [];
const check = (name, ok, detail = '') => { results.push(ok); console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ` — ${detail}` : ''}`); };
const make = (max) => new PrismaClient({ adapter: new PrismaPg({ connectionString: url, ...prismaLib.poolOptions(url), ...(max ? { max } : {}) }, { schema: SCHEMA }) });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const code = (e) => String((e && (e.code || (e.meta && e.meta.code))) || (e && e.message) || e).split('\n')[0].slice(0, 80);

(async () => {
  if (!url || !direct || !pin) { console.error('set CD1_POOL_TEST_URL, CD1_POOL_TEST_DIRECT_URL, CD1_PG_PRODUCTION_SYSID'); process.exit(2); }
  const dbg = new PrismaClient({ adapter: new PrismaPg({ connectionString: direct, max: 2 }) });
  const [{ sysid }] = await dbg.$queryRawUnsafe('SELECT system_identifier::text AS sysid FROM pg_control_system()');
  if (sysid === pin) { console.error('REFUSED: production database'); process.exit(3); }
  const [{ n }] = await dbg.$queryRawUnsafe(`SELECT count(*)::int AS n FROM information_schema.tables WHERE table_schema = '${SCHEMA}'`);
  if (n < 20) { console.error(`schema ${SCHEMA} missing (${n} tables)`); process.exit(4); }
  check('isolated target + disposable schema', true, `${n} tables in ${SCHEMA}`);
  const backends = async () => (await dbg.$queryRawUnsafe('SELECT count(*)::int AS c FROM pg_stat_activity WHERE datname = current_database()'))[0].c;

  const clients = Array.from({ length: 12 }, () => make());
  try {
    // Route the real services to pooled clients (destructured at require time, so patch first).
    let rr = 0; const pick = () => clients[(rr++) % clients.length];
    prismaLib.getPrisma = pick; prismaLib.tryGetPrisma = pick;
    const { claimNextSms } = require('../netlify/lib/sms-outbox');
    const { recordStripeEvent } = require('../netlify/lib/db/foundation-services');

    // 1. Notification outbox: 12 concurrent workers drain 36 rows; each row claimed exactly once.
    const rows = Array.from({ length: 36 }, (_, i) => ({ idempotencyKey: `pool-test-${Date.now()}-${i}`, payloadHash: 'h', audience: 'customer', toE164: '+15550000000', templateKey: 'test', templateVersion: '1', templateData: {} }));
    await clients[0].smsOutbox.createMany({ data: rows });
    const claimed = [];
    await Promise.all(clients.map(async (c) => { for (;;) { const r = await claimNextSms(c); if (!r) break; claimed.push(r.id); } }));
    const counts = await clients[0].smsOutbox.groupBy({ by: ['attemptCount'], _count: true });
    const once = claimed.length === 36 && new Set(claimed).size === 36 && counts.length === 1 && counts[0].attemptCount === 1;
    check('SMS outbox: each notification claimed exactly once', once, `${claimed.length} claims, ${new Set(claimed).size} unique, attempts ${JSON.stringify(counts.map((x) => [x.attemptCount, x._count]))}`);

    // 2. Stripe webhook idempotency: the same event delivered 20x concurrently → 1 row, 19 duplicates.
    const ev = `evt_pooltest_${Date.now()}`;
    const out = await Promise.all(Array.from({ length: 20 }, () => recordStripeEvent({ stripeEventId: ev, type: 'payment_intent.succeeded', payload: { id: 'pi_test' } }).catch((e) => ({ error: code(e) }))));
    const created = out.filter((o) => o.created).length; const dup = out.filter((o) => o.duplicate).length; const errs = out.filter((o) => o.error);
    const rowsEv = await clients[0].stripeEvent.count({ where: { stripeEventId: ev } });
    check('Stripe event inbox idempotent under concurrent redelivery', created === 1 && dup === 19 && rowsEv === 1 && !errs.length, `created ${created}, duplicate ${dup}, rows ${rowsEv}, errors ${errs.length}`);

    // 3. Pool exhaustion inside one instance: bounded failure, then recovery.
    const small = make(2); const t0 = Date.now();
    const ex = await Promise.all(Array.from({ length: 8 }, () => small.$transaction(async (tx) => { await tx.$queryRawUnsafe('SELECT pg_sleep(1.5)::text AS s'); }, { maxWait: 1000, timeout: 5000 }).then(() => 'ok', (e) => code(e))));
    const failFast = Date.now() - t0; const okN = ex.filter((x) => x === 'ok').length;
    const [{ v }] = await small.$queryRawUnsafe('SELECT 1 AS v');
    check('pool exhaustion fails bounded and recovers', okN >= 2 && okN < 8 && Number(v) === 1, `${okN}/8 ok, others ${[...new Set(ex.filter((x) => x !== 'ok'))].join(',')}, all settled in ${failFast} ms, next query OK`);
    await small.$disconnect();

    // 4. Statement timeout inside a transaction, then the same client keeps working.
    const ts = Date.now(); let st = 'none';
    await clients[1].$transaction(async (tx) => { await tx.$executeRawUnsafe("SET LOCAL statement_timeout = '500ms'"); await tx.$queryRawUnsafe('SELECT pg_sleep(3)::text AS s'); }).catch((e) => { st = code(e); });
    const tsMs = Date.now() - ts;
    const [{ cur }] = await clients[1].$queryRawUnsafe("SELECT current_setting('statement_timeout') AS cur");
    check('statement timeout bounded, no leak, client recovers', tsMs < 2000 && cur !== '500ms', `failed in ${tsMs} ms (${st}); later statement_timeout=${cur}`);

    // 5. Server-side disconnect: terminate this role's other backends, pooled clients recover.
    const killed = await dbg.$queryRawUnsafe('SELECT count(pg_terminate_backend(pid))::int AS k FROM pg_stat_activity WHERE datname = current_database() AND usename = current_user AND pid <> pg_backend_pid()');
    await sleep(500);
    let rec = 0; let firstErr = '';
    for (const c of clients) { try { await c.$queryRawUnsafe('SELECT 1'); rec += 1; } catch (e) { firstErr = firstErr || code(e); try { await c.$queryRawUnsafe('SELECT 1'); rec += 1; } catch (_) {} } }
    check('recovery after server-side disconnect (one retry max)', rec === clients.length, `${killed[0].k} backends terminated; ${rec}/${clients.length} recovered${firstErr ? `; first error ${firstErr}` : ''}`);

    // 6. Headroom: application load + a concurrent pg_dump on the direct endpoint (the backup path).
    const dump = spawn(process.env.CD1_PG_DUMP || 'pg_dump', ['--dbname', direct, '-n', SCHEMA, '-Fc', '-f', require('node:os').tmpdir() + '/cd1-pool-dump.tmp'], { stdio: 'ignore' });
    let peak = 0; let sampling = true;
    const sampler = (async () => { while (sampling) { peak = Math.max(peak, await backends()); await sleep(150); } })();
    const load = await Promise.all(clients.flatMap((c) => Array.from({ length: 6 }, () => c.$transaction(async (tx) => { await tx.$queryRawUnsafe('SELECT count(*) FROM "SmsOutbox"'); }).then(() => 1, () => 0))));
    const dumpCode = await new Promise((r) => dump.on('exit', r));
    sampling = false; await sampler;
    check('headroom: app load + backup dump together', load.every(Boolean) && dumpCode === 0 && peak <= 45, `${load.length} tx ok, dump exit ${dumpCode}, peak backends ${peak}/45 (Starter direct)`);

    // 7. Cold start: fresh Node processes, require + client build + first query.
    const colds = [];
    for (let i = 0; i < 4; i += 1) {
      const r = spawnSync(process.execPath, ['-e', `const s=Date.now();const {PrismaClient}=require('@prisma/client');const {PrismaPg}=require('@prisma/adapter-pg');const c=new PrismaClient({adapter:new PrismaPg({connectionString:process.env.CD1_POOL_TEST_URL,max:3})});c.$queryRawUnsafe('SELECT 1').then(()=>{console.log(Date.now()-s);return c.$disconnect()})`], { env: process.env, encoding: 'utf8' });
      colds.push(Number(String(r.stdout).trim()));
    }
    check('cold start (require + connect + first query)', colds.every((x) => x > 0 && x < 3000), `${colds.join(' / ')} ms`);
  } finally {
    await Promise.all(clients.map((c) => c.$disconnect().catch(() => {})));
    await dbg.$executeRawUnsafe(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`).catch(() => {});
    await dbg.$disconnect();
  }
  const failed = results.filter((ok) => !ok).length;
  console.log(failed ? `RESULT: ${failed} FAILED` : 'RESULT: ALL PASS');
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error('ERROR', String(e && e.message).split('\n')[0].replace(/postgres(ql)?:\/\/\S+/g, '<url>')); process.exit(1); });
