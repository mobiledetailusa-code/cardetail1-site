#!/usr/bin/env node
'use strict';

/**
 * Encrypted Postgres backup (pg_dump custom format) in the same container as Blob backups.
 * Runbook: docs/engineering/runbooks.md §6.4.
 *
 *   node scripts/pg-backup.js dump         --out <file.cd1pg>           (env CD1_PG_BACKUP_URL = source DB)
 *   node scripts/pg-backup.js server-version                             (env CD1_PG_BACKUP_URL; prints the server version only)
 *   node scripts/pg-backup.js verify       --in <file.cd1pg>
 *   node scripts/pg-backup.js restore-test --in <file.cd1pg> --target <postgres URL on localhost only>
 *
 * Env: CD1_BACKUP_PASSPHRASE (>= 20 chars). Optional CD1_PG_BIN (folder with pg_dump/pg_restore/psql).
 * The plaintext dump never touches disk: pg_dump -> memory -> AES-256-GCM file; pg_restore reads stdin.
 * Connection details reach pg_dump/pg_restore/psql only as PG* environment variables of the child
 * process, never as command-line arguments (visible in process lists).
 * Prints sizes, digests and object counts only; never the URL or data.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');
const Core = require('./lib/blob-backup-core');

const KIND = 'pg_dump';
const REPO_ROOT = path.resolve(__dirname, '..');
const MAX_BUFFER = 1024 * 1024 * 1024;

function fail(msg) { console.error(`pg-backup: ${msg}`); process.exit(2); }

function args(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (!a.startsWith('--')) { out._.push(a); continue; }
    const next = argv[i + 1];
    if (next === undefined || next.startsWith('--')) out[a.slice(2)] = true;
    else { out[a.slice(2)] = next; i += 1; }
  }
  return out;
}

function bin(name) {
  const dirs = [process.env.CD1_PG_BIN, 'C:\\Program Files\\PostgreSQL\\17\\bin', 'C:\\Program Files\\PostgreSQL\\16\\bin'].filter(Boolean);
  for (const d of dirs) {
    const p = path.join(d, process.platform === 'win32' ? `${name}.exe` : name);
    if (fs.existsSync(p)) return p;
  }
  return name; // PATH
}

/** postgres:// URL -> libpq environment (no URL on any command line). */
function pgEnv(url) {
  const u = new URL(url);
  const sslmode = u.searchParams.get('sslmode');
  const env = {
    PGHOST: u.hostname.replace(/^\[|\]$/g, ''), PGPORT: u.port || '5432',
    PGUSER: decodeURIComponent(u.username), PGDATABASE: decodeURIComponent(u.pathname.slice(1)) || 'postgres',
  };
  if (u.password) env.PGPASSWORD = decodeURIComponent(u.password);
  if (sslmode) env.PGSSLMODE = sslmode;
  return env;
}

function run(name, argv, input, conn = {}) {
  const r = spawnSync(bin(name), argv, { input, maxBuffer: MAX_BUFFER, env: { ...process.env, PGCONNECT_TIMEOUT: '15', ...conn } });
  if (r.error) fail(`${name} not runnable (${r.error.code}); install the PostgreSQL client or set CD1_PG_BIN`);
  if (r.status !== 0) {
    // stderr can echo connection details; print only the first line, with any URL removed.
    const first = String(r.stderr || '').split('\n')[0].replace(/postgres(ql)?:\/\/\S+/gi, '<url>');
    fail(`${name} exited ${r.status}: ${first}`);
  }
  return r.stdout;
}

function passphrase() {
  const p = process.env.CD1_BACKUP_PASSPHRASE || '';
  if (p.length < Core.MIN_PASSPHRASE) fail(`set CD1_BACKUP_PASSPHRASE (>= ${Core.MIN_PASSPHRASE} chars)`);
  return p;
}

function insideRepo(p) {
  const rel = path.relative(REPO_ROOT, path.resolve(p));
  return !rel.startsWith('..') && !path.isAbsolute(rel);
}

function isLoopbackUrl(url) {
  try {
    const u = new URL(url);
    return /^postgres(ql)?:$/.test(u.protocol) && ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname);
  } catch { return false; }
}

/** Summarises `pg_restore --list` output: object counts by type, no names. */
function tocSummary(list) {
  const counts = {};
  for (const line of String(list).split('\n')) {
    const m = line.match(/^\d+;\s+\d+\s+\d+\s+(TABLE DATA|SEQUENCE SET|SEQUENCE OWNED BY|FK CONSTRAINT|MATERIALIZED VIEW|TABLE|INDEX|CONSTRAINT|SEQUENCE|DEFAULT|SCHEMA|EXTENSION|TYPE|FUNCTION|VIEW|TRIGGER|COMMENT)\s/);
    if (m) counts[m[1]] = (counts[m[1]] || 0) + 1;
  }
  return counts;
}

function cmdDump(a) {
  const url = process.env.CD1_PG_BACKUP_URL || '';
  if (!/^postgres(ql)?:\/\//.test(url)) fail('set CD1_PG_BACKUP_URL (postgres:// URL; never pass it as an argument)');
  if (!a.out) fail('--out <file> required');
  if (insideRepo(a.out)) fail('--out must be outside the repository (backups contain PII)');
  if (fs.existsSync(a.out)) fail('--out exists; refusing to overwrite');
  const pass = passphrase();
  const dump = run('pg_dump', ['--format=custom', '--no-owner', '--no-privileges'], undefined, pgEnv(url));
  const toc = tocSummary(run('pg_restore', ['--list'], dump));
  if (!toc['TABLE DATA']) fail('dump contains no table data');
  const host = new URL(url).hostname === 'localhost' || new URL(url).hostname === '127.0.0.1' ? 'local' : 'remote';
  const file = Core.encryptFile({ data: dump, passphrase: pass, kind: KIND, source: host });
  fs.writeFileSync(a.out, file, { mode: 0o600, flag: 'wx' });
  console.log(`dump ${dump.length} bytes; objects ${JSON.stringify(toc)}`);
  console.log(`wrote ${file.length} bytes, sha256 ${crypto.createHash('sha256').update(file).digest('hex')}`);
}

function load(a) {
  if (!a.in || !fs.existsSync(a.in)) fail('--in <existing file> required');
  const buf = fs.readFileSync(a.in);
  try { return { buf, ...Core.decryptFile(buf, passphrase(), KIND) }; } catch (e) { return fail(e.message); }
}

function cmdVerify(a) {
  const { buf, header, data } = load(a);
  const toc = tocSummary(run('pg_restore', ['--list'], data));
  console.log(`created ${header.createdAt}, source ${header.source}, file sha256 ${crypto.createHash('sha256').update(buf).digest('hex')}`);
  console.log(`objects ${JSON.stringify(toc)}`);
  if (!toc['TABLE DATA']) fail('no table data in archive');
  console.log('verify: OK');
}

function cmdRestoreTest(a) {
  if (!isLoopbackUrl(a.target)) fail('--target must be a postgres URL on localhost (isolated drill database only)');
  const { data } = load(a);
  const target = pgEnv(a.target);
  run('pg_restore', ['--no-owner', '--no-privileges', '--exit-on-error', '--dbname=' + target.PGDATABASE], data, target);
  const tables = run('psql', ['-tAc', "select count(*) from information_schema.tables where table_schema not in ('pg_catalog','information_schema')"], undefined, target);
  console.log(`restored; tables ${String(tables).trim()}`);
  console.log('restore-test: OK');
}

function cmdServerVersion() {
  const url = process.env.CD1_PG_BACKUP_URL || '';
  if (!/^postgres(ql)?:\/\//.test(url)) fail('set CD1_PG_BACKUP_URL');
  const server = String(run('psql', ['-tAc', 'show server_version'], undefined, pgEnv(url))).trim();
  const client = String(run('pg_dump', ['--version'])).trim();
  console.log(`server ${server}; client ${client}`);
  if (parseInt(server, 10) > parseInt(client.replace(/^\D+/, ''), 10)) fail('pg_dump is older than the server: install the matching PostgreSQL client and set CD1_PG_BIN');
}

function main() {
  const a = args(process.argv.slice(2));
  const cmd = { dump: cmdDump, 'server-version': cmdServerVersion, verify: cmdVerify, 'restore-test': cmdRestoreTest }[a._[0]];
  if (!cmd) fail('usage: dump | server-version | verify | restore-test (see header of scripts/pg-backup.js)');
  cmd(a);
}

if (require.main === module) main();

module.exports = { isLoopbackUrl, tocSummary, insideRepo, pgEnv };
