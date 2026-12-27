#!/usr/bin/env node
'use strict';
/**
 * Release gate (read-only): migration history vs repository vs live schema.
 *
 *   DIRECT_URL=<target> node scripts/migration-drift-check.js [--expect-pending a,b] [--json]
 *
 * The session is forced read-only (default_transaction_read_only=on, lock_timeout=3s,
 * statement_timeout=30s) through the connection's `options` parameter, the same mechanism
 * used by `prisma migrate deploy`. Nothing is written. The URL is never printed.
 *
 * Checks:
 *   1. every row in _prisma_migrations is finished and not rolled back (failed rows → FAIL);
 *   2. every applied migration exists in prisma/migrations with a matching checksum
 *      (sha256 of the file as LF or as CRLF; Prisma hashes the bytes on the applying machine);
 *   3. no applied migration is unknown to the repository;
 *   4. the pending list (repository minus applied) equals --expect-pending (default: none);
 *   5. `prisma migrate diff` from the live schema to prisma/schema.prisma is empty when nothing
 *      is pending, and otherwise consists exactly of the pending migrations' SQL statements
 *      (any other statement is unexplained drift).
 * Exit: 0 PASS, 1 FAIL (drift), 2 usage/connection error.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const MIG_DIR = path.join(ROOT, 'prisma', 'migrations');

function arg(name) {
  const i = process.argv.indexOf(name);
  return i > 0 ? process.argv[i + 1] : undefined;
}

function readOnlyUrl(raw) {
  const opts = '-c default_transaction_read_only=on -c lock_timeout=3000 -c statement_timeout=30000';
  const u = new URL(raw);
  u.searchParams.delete('options');
  u.searchParams.set('options', opts);
  return u.toString();
}

function sha(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function repoMigrations() {
  return fs.readdirSync(MIG_DIR, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => d.name)
    .sort()
    .map((name) => {
      const lf = fs.readFileSync(path.join(MIG_DIR, name, 'migration.sql'), 'utf8').replace(/\r\n/g, '\n');
      return { name, checksums: new Set([sha(lf), sha(lf.replace(/\n/g, '\r\n'))]) };
    });
}

async function main() {
  const raw = process.env.DIRECT_URL || process.env.DATABASE_URL;
  if (!raw) { console.error('usage: DIRECT_URL is required'); process.exit(2); }
  const expectPending = (arg('--expect-pending') || '').split(',').map((s) => s.trim()).filter(Boolean).sort();
  const url = readOnlyUrl(raw);
  const { Client } = require('pg');
  const c = new Client({ connectionString: url });
  const out = { checks: {}, problems: [] };
  try {
    await c.connect();
  } catch (e) {
    console.error('connection failed:', e.code || e.message.split('\n')[0]);
    process.exit(2);
  }
  const ro = (await c.query("select current_setting('default_transaction_read_only') ro")).rows[0].ro;
  if (ro !== 'on') { console.error('refusing: session is not read-only'); process.exit(2); }
  const rows = (await c.query(
    'select migration_name, checksum, finished_at, rolled_back_at from _prisma_migrations order by started_at',
  )).rows;
  await c.end();

  const repo = repoMigrations();
  const repoByName = new Map(repo.map((m) => [m.name, m]));
  const applied = new Set();
  for (const r of rows) {
    if (r.rolled_back_at) { out.problems.push(`rolled-back row present: ${r.migration_name} (informational if a later row finished)`); continue; }
    if (!r.finished_at) { out.problems.push(`FAILED/unfinished migration: ${r.migration_name}`); continue; }
    applied.add(r.migration_name);
    const m = repoByName.get(r.migration_name);
    if (!m) out.problems.push(`applied but missing from repository: ${r.migration_name}`);
    else if (!m.checksums.has(r.checksum)) out.problems.push(`checksum mismatch: ${r.migration_name}`);
  }
  const pending = repo.map((m) => m.name).filter((n) => !applied.has(n)).sort();
  out.checks.applied = applied.size;
  out.checks.repository = repo.length;
  out.checks.pending = pending;
  if (JSON.stringify(pending) !== JSON.stringify(expectPending)) {
    out.problems.push(`pending ${JSON.stringify(pending)} != expected ${JSON.stringify(expectPending)}`);
  }

  // Live schema vs repository datamodel (read-only introspection by the Prisma schema engine).
  const prismaBin = require.resolve('prisma/build/index.js', { paths: [ROOT, ...(process.env.NODE_PATH || '').split(path.delimiter)] });
  const diff = spawnSync(process.execPath, [prismaBin, 'migrate', 'diff', '--from-config-datasource',
    '--to-schema', 'prisma/schema.prisma', '--exit-code'], {
    cwd: ROOT, encoding: 'utf8', env: { ...process.env, DIRECT_URL: url, DATABASE_URL: url },
  });
  out.checks.schemaDiffExit = diff.status; // 0 empty, 2 not empty, 1 error
  if (diff.status === 1) out.problems.push('prisma migrate diff failed');
  if (diff.status === 2 && pending.length === 0) out.problems.push('live schema differs from repository schema with no pending migration');
  if (diff.status === 0 && pending.length > 0) out.problems.push('pending migrations listed but live schema already matches (history drift)');
  if (diff.status === 2 && pending.length > 0) {
    // The live → repository diff must be exactly the pending migrations' statements.
    const script = spawnSync(process.execPath, [prismaBin, 'migrate', 'diff', '--from-config-datasource',
      '--to-schema', 'prisma/schema.prisma', '--script'], {
      cwd: ROOT, encoding: 'utf8', env: { ...process.env, DIRECT_URL: url, DATABASE_URL: url },
    });
    const norm = (sql) => sql.replace(/--[^\n]*/g, '').split(';')
      .map((s) => s.replace(/\s+/g, ' ').trim()).filter(Boolean).sort();
    const want = norm(pending.map((n) => fs.readFileSync(path.join(MIG_DIR, n, 'migration.sql'), 'utf8')).join(';\n'));
    const got = norm(script.stdout || '');
    const missing = want.filter((s) => !got.includes(s));
    const extra = got.filter((s) => !want.includes(s));
    out.checks.unexpectedStatements = extra.length;
    if (script.status !== 0) out.problems.push('prisma migrate diff --script failed');
    else if (missing.length || extra.length) {
      out.problems.push(`live schema drift beyond pending migrations: ${extra.length} unexpected, ${missing.length} not explained`);
      for (const s of extra.slice(0, 5)) out.problems.push('   unexpected: ' + s.slice(0, 160));
    }
  }

  const failing = out.problems.filter((p) => !p.startsWith('rolled-back row present'));
  out.result = failing.length ? 'FAIL' : 'PASS';
  if (process.argv.includes('--json')) console.log(JSON.stringify(out));
  else {
    console.log(`applied ${out.checks.applied}/${out.checks.repository}; pending ${JSON.stringify(pending)}; schema diff exit ${diff.status}`);
    for (const p of out.problems) console.log(' - ' + p);
    console.log(out.result);
  }
  process.exit(failing.length ? 1 : 0);
}

main().catch((e) => { console.error('error:', e.code || String(e.message).split('\n')[0]); process.exit(2); });
