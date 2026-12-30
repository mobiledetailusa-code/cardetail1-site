#!/usr/bin/env node
'use strict';

/**
 * Encrypted Postgres backup (pg_dump custom format) in the same container as Blob backups.
 * Runbook: docs/engineering/runbooks.md §6.4.
 *
 *   node scripts/pg-backup.js dump         --out <file.cd1pg>           (env CD1_PG_BACKUP_URL = source DB)
 *   node scripts/pg-backup.js identity                                   (env CD1_PG_BACKUP_URL; is this the production schema?)
 *   node scripts/pg-backup.js server-version                             (env CD1_PG_BACKUP_URL; prints the server version only)
 *   node scripts/pg-backup.js verify       --in <file.cd1pg>
 *   node scripts/pg-backup.js restore-test --in <file.cd1pg> --target <postgres URL on localhost only>
 *   node scripts/pg-backup.js scrub-click-ids [--apply]                 (env CD1_PG_SCRUB_URL = a RESTORED database, never production)
 *
 * Env: CD1_BACKUP_PASSPHRASE (>= 20 chars). Optional CD1_PG_BIN (folder with pg_dump/pg_restore/psql).
 * The plaintext dump never touches disk: pg_dump -> memory -> AES-256-GCM file; pg_restore reads stdin.
 * Connection details reach pg_dump/pg_restore/psql only as PG* environment variables of the child
 * process, never as command-line arguments (visible in process lists).
 * Prints sizes, digests and object counts only; never the URL or data.
 *
 * Click IDs (privacy policy: restored bookings never bring advertising click IDs back): restore-test loads the
 * archive, removes every click ID and checks that none is left, all in ONE transaction, so the restored rows are
 * visible only after the scrub, or never. scrub-click-ids does the same for a provider snapshot restored into a
 * new database, before anything is pointed at it (runbooks §6.4). SQL: scripts/lib/pg-click-id-scrub.js.
 *
 * Identity guard: before dumping (and when verifying) the database must hold the Cardetail1 production
 * schema: every table in CD1_PG_REQUIRED_TABLES (default below) and at least CD1_PG_MIN_TABLES (20) tables,
 * plus applied Prisma migrations. Empty template databases (e.g. Post/User) and wrong targets are rejected.
 * Exit codes: 2 usage/configuration, 3 wrong database (never retried), 4 connection failed after retries.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');
const Core = require('./lib/blob-backup-core');
const Scrub = require('./lib/pg-click-id-scrub');

const KIND = 'pg_dump';
const REPO_ROOT = path.resolve(__dirname, '..');
const MAX_BUFFER = 1024 * 1024 * 1024;
const REQUIRED_TABLES = ['_prisma_migrations', 'BookingRecord', 'Customer', 'CustomerConsent', 'PrismaHealth'];
const MIN_TABLES = 20;
const CONNECTION = /could not connect|connection (to server|refused|reset|timed out)|server closed the connection|SSL SYSCALL|timeout expired|could not translate host|Network is unreachable/i;

function fail(msg, code = 2) { console.error(`pg-backup: ${msg}`); process.exit(code); }

function identityRules(env = process.env) {
  const required = (env.CD1_PG_REQUIRED_TABLES || REQUIRED_TABLES.join(',')).split(',').map((t) => t.trim()).filter(Boolean);
  const min = Number(env.CD1_PG_MIN_TABLES || MIN_TABLES);
  return { required, min: Number.isFinite(min) && min > 0 ? min : MIN_TABLES };
}

/** Pure check of a public-schema table list (+ optional migration count). Returns { ok, reason, tables }. */
function checkIdentity(tables, { migrations = null, rules = identityRules() } = {}) {
  const set = new Set(tables);
  const missing = rules.required.filter((t) => !set.has(t));
  if (set.has('Post') && set.has('User') && !set.has('BookingRecord')) return { ok: false, reason: `template database (${tables.length} tables: ${tables.slice(0, 5).join(', ')}), not Cardetail1 production`, tables: tables.length };
  if (tables.length < rules.min) return { ok: false, reason: `only ${tables.length} tables (< ${rules.min}); not the production schema`, tables: tables.length };
  if (missing.length) return { ok: false, reason: `missing required tables: ${missing.join(', ')}`, tables: tables.length };
  if (migrations !== null && migrations < 1) return { ok: false, reason: 'no applied Prisma migrations', tables: tables.length };
  return { ok: true, reason: 'production schema', tables: tables.length };
}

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

function sleepSync(ms) { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); }

/** Runs a PostgreSQL client tool; connection failures are retried (3 attempts, 5s/20s backoff). */
function run(name, argv, input, conn = {}, { attempts = conn.PGHOST ? 3 : 1 } = {}) {
  for (let i = 1; ; i += 1) {
    const r = spawnSync(bin(name), argv, { input, maxBuffer: MAX_BUFFER, env: { ...process.env, PGCONNECT_TIMEOUT: '15', ...conn } });
    // `pg_restore --list` stops reading stdin once it has the TOC; with a large archive our write then
    // ends in EPIPE/EOF although the tool succeeded. Only a non-zero exit status is a failure there.
    if (r.error && ['EPIPE', 'EOF'].includes(r.error.code) && r.status === 0) return r.stdout;
    if (r.error) fail(`${name} not runnable (${r.error.code}); install the PostgreSQL client or set CD1_PG_BIN`);
    if (r.status === 0) return r.stdout;
    // stderr can echo connection details; print only the first line, with any URL removed.
    const first = String(r.stderr || '').split('\n')[0].replace(/postgres(ql)?:\/\/\S+/gi, '<url>');
    const transient = CONNECTION.test(String(r.stderr || ''));
    if (transient && i < attempts) { console.error(`pg-backup: ${name} connection error (attempt ${i}); retrying`); sleepSync(5000 * 4 ** (i - 1)); continue; }
    fail(`${name} exited ${r.status}: ${first}`, transient ? 4 : 2);
  }
}

/** Reads the public-schema table list and migration count of the source database (metadata only). */
function sourceIdentity(conn) {
  const out = String(run('psql', ['-tA', '-F', '|', '-c',
    "select coalesce(string_agg(table_name, ',' order by table_name), '') from information_schema.tables where table_schema = 'public' and table_type = 'BASE TABLE'",
  ], undefined, conn)).trim();
  const tables = out ? out.split(',') : [];
  let migrations = null;
  if (tables.includes('_prisma_migrations')) {
    migrations = Number(String(run('psql', ['-tAc', 'select count(*) from "_prisma_migrations" where finished_at is not null and rolled_back_at is null'], undefined, conn)).trim());
  }
  return { tables, migrations };
}

/** Non-sensitive fingerprint: cluster system identifier, migration lineage, BookingRecord volume/recency. */
function fingerprint(conn) {
  const q = (text) => String(run('psql', ['-tA', '-c', text], undefined, conn)).trim();
  return {
    systemId: q('select system_identifier from pg_control_system()'),
    lastMigration: q('select coalesce(max(migration_name), \'\') from "_prisma_migrations" where finished_at is not null'),
    bookingRecords: Number(q('select count(*) from "BookingRecord"')),
    latestBookingRecord: q('select coalesce(to_char(max("createdAt"), \'YYYY-MM-DD"T"HH24:MI\'), \'none\') from "BookingRecord"'),
  };
}

/** Pin check: a schema-identical staging clone has a different cluster system identifier.
 *  CD1_PG_EXPECT_SYSID = pinned production id; CD1_PG_REQUIRE_PIN=1 makes a missing pin an error. */
function checkPin(systemId, env = process.env) {
  const expected = (env.CD1_PG_EXPECT_SYSID || '').trim();
  if (!expected) return env.CD1_PG_REQUIRE_PIN === '1' ? { ok: false, reason: 'production identity not pinned (run -PinPg after confirming the fingerprint in Prisma Studio)' } : { ok: true, pinned: false };
  if (expected !== String(systemId)) return { ok: false, reason: `system identifier ${systemId} is not the pinned production database` };
  return { ok: true, pinned: true };
}

function requireIdentity(conn) {
  const { tables, migrations } = sourceIdentity(conn);
  const id = checkIdentity(tables, { migrations });
  if (!id.ok) fail(`wrong database: ${id.reason}. Set the Cardetail1 production direct URL (runbooks §6.4).`, 3);
  const fp = fingerprint(conn);
  const pin = checkPin(fp.systemId);
  if (!pin.ok) fail(`wrong database: ${pin.reason}.`, 3);
  return { tables: tables.length, migrations, pinned: pin.pinned, ...fp };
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

/** Table names (public schema) that have data in a `pg_restore --list` output. */
function tocTables(list) {
  const out = [];
  for (const line of String(list).split('\n')) {
    const m = line.match(/^\d+;\s+\d+\s+\d+\s+TABLE DATA\s+public\s+(\S+)/);
    if (m) out.push(m[1].replace(/^"|"$/g, ''));
  }
  return out.sort();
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
  const conn = pgEnv(url);
  const id = requireIdentity(conn);
  const dump = run('pg_dump', ['--format=custom', '--no-owner', '--no-privileges'], undefined, conn);
  const list = run('pg_restore', ['--list'], dump);
  const toc = tocSummary(list);
  if (!toc['TABLE DATA']) fail('dump contains no table data');
  const archived = checkIdentity(tocTables(list));
  if (!archived.ok) fail(`dump does not hold the production schema: ${archived.reason}`, 3);
  const host = new URL(url).hostname === 'localhost' || new URL(url).hostname === '127.0.0.1' ? 'local' : 'remote';
  const file = Core.encryptFile({ data: dump, passphrase: pass, kind: KIND, source: host, meta: { schema: 'cardetail1', tables: id.tables, migrations: id.migrations, systemId: id.systemId, bookingRecords: id.bookingRecords } });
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
  const list = run('pg_restore', ['--list'], data);
  const toc = tocSummary(list);
  console.log(`created ${header.createdAt}, source ${header.source}, file sha256 ${crypto.createHash('sha256').update(buf).digest('hex')}`);
  console.log(`objects ${JSON.stringify(toc)}`);
  if (!toc['TABLE DATA']) fail('no table data in archive');
  const archived = checkIdentity(tocTables(list));
  if (!archived.ok) fail(`archive is not a Cardetail1 production backup: ${archived.reason}`, 3);
  console.log(`schema: ${archived.tables} tables with data, required tables present`);
  console.log('verify: OK');
}

/** pg_restore SQL adapted for a plain local PostgreSQL: drops provider-only extension lines and settings
 *  newer than the local server understands (e.g. transaction_timeout from pg_dump 17). */
/** psql -tA output lines, CRLF-safe (Windows psql ends lines with \r\n). */
function lines(text) { return String(text).split(/\r?\n/).map((l) => l.trim()).filter(Boolean); }

function portableSql(sql) {
  return String(sql).split('\n').filter((l) => !/prisma_postgres|pg_stat_statements/.test(l) && !/^SET transaction_timeout/.test(l)).join('\n');
}

function cmdRestoreTest(a) {
  if (!isLoopbackUrl(a.target)) fail('--target must be a postgres URL on localhost (isolated drill database only)');
  const { data, header } = load(a);
  const target = pgEnv(a.target);
  const sql = portableSql(run('pg_restore', ['--no-owner', '--no-privileges', '--file=-'], data));
  run('psql', ['-q', '-v', 'ON_ERROR_STOP=1', '-c', 'drop schema if exists public cascade', '-c', 'create schema public'], undefined, target);
  // One transaction: restore, scrub, check. A remaining click ID raises and rolls everything back.
  run('psql', ['-q', '-v', 'ON_ERROR_STOP=1', '--single-transaction'], Scrub.restoreScript(sql, new Date()), target);
  const q = (text) => String(run('psql', ['-tA', '-F', '|', '-c', text], undefined, target)).trim();
  const tables = q("select coalesce(string_agg(table_name, ',' order by table_name), '') from information_schema.tables where table_schema = 'public' and table_type = 'BASE TABLE'").split(',').filter(Boolean);
  const id = checkIdentity(tables, { migrations: tables.includes('_prisma_migrations') ? Number(q('select count(*) from "_prisma_migrations"')) : 0 });
  const rows = {};
  for (const t of tables) rows[t] = Number(q(`select count(*) from public."${t.replace(/"/g, '""')}"`));
  // Financial totals: sums of numeric money-like columns (aggregates only; no row data is printed).
  const money = q("select table_name || '.' || column_name from information_schema.columns where table_schema = 'public' and data_type in ('numeric','integer','bigint','double precision','real') and column_name ~* '(amount|total|cents|price|balance|deposit|fee)' order by 1");
  const moneyCols = lines(money);
  const totals = {};
  for (const c of moneyCols) { const [t, col] = c.split('.'); totals[c] = q(`select coalesce(sum("${col}"), 0) from public."${t}"`); }
  const clickIds = tables.includes('BookingRecord') ? Number(String(run('psql', ['-tA', '-q'], Scrub.countSql(), target)).trim().split(/\r?\n/).pop()) : 0;
  console.log(JSON.stringify({ created: header.createdAt, tables: tables.length, identity: id.ok ? 'production schema' : id.reason, rows, totals, bookingRecordsWithClickIds: clickIds }));
  if (clickIds !== 0) fail('click IDs present after the restore scrub', 3);
  if (!id.ok) fail(`restored archive is not the production schema: ${id.reason}`, 3);
  console.log('restore-test: OK');
}

/** Target token for scrub-click-ids --apply: binds the approval to one database (no URL printed). */
function scrubToken(fp, conn) {
  return crypto.createHash('sha256').update(`${fp.systemId}|${conn.PGHOST}|${conn.PGDATABASE}`).digest('hex').slice(0, 12);
}

function cmdScrubClickIds(a) {
  const url = process.env.CD1_PG_SCRUB_URL || '';
  if (!/^postgres(ql)?:\/\//.test(url)) fail('set CD1_PG_SCRUB_URL to the RESTORED database (postgres:// URL; never an argument)');
  const conn = pgEnv(url);
  const { tables, migrations } = sourceIdentity(conn);
  const id = checkIdentity(tables, { migrations });
  if (!id.ok) fail(`not a Cardetail1 schema: ${id.reason}`, 3);
  const fp = fingerprint(conn);
  const pinned = (process.env.CD1_PG_EXPECT_SYSID || '').trim();
  if (pinned && pinned === String(fp.systemId)) fail('this is the pinned production database: scrub-click-ids runs only on a restored copy before anything points at it', 3);
  const count = () => Number(String(run('psql', ['-tA', '-q'], Scrub.countSql(), conn)).trim().split(/\r?\n/).pop());
  const before = count();
  const token = scrubToken(fp, conn);
  console.log(`target: BookingRecord=${fp.bookingRecords} latest=${fp.latestBookingRecord} lastMigration=${fp.lastMigration}; with click IDs: ${before}; approval token ${token}`);
  if (!a.apply) { console.log('dry run: nothing written. Apply with CD1_PG_SCRUB_APPROVED=<token> and --apply.'); return; }
  if ((process.env.CD1_PG_SCRUB_APPROVED || '') !== token) fail('set CD1_PG_SCRUB_APPROVED to the approval token printed by the dry run for THIS database');
  run('psql', ['-q', '-v', 'ON_ERROR_STOP=1', '--single-transaction'], `${Scrub.scrubSql(new Date())}\n${Scrub.checkSql()}\n`, conn);
  const after = count();
  console.log(`scrubbed: ${before} -> ${after} BookingRecord rows with click IDs`);
  if (after !== 0) fail('click IDs remain after the scrub', 3);
  console.log('scrub-click-ids: OK');
}

function cmdIdentity() {
  const url = process.env.CD1_PG_BACKUP_URL || '';
  if (!/^postgres(ql)?:\/\//.test(url)) fail('set CD1_PG_BACKUP_URL');
  const id = requireIdentity(pgEnv(url));
  console.log(`fingerprint: systemId=${id.systemId} migrations=${id.migrations} last=${id.lastMigration} BookingRecord=${id.bookingRecords} latest=${id.latestBookingRecord}`);
  console.log(`identity: OK (production schema: ${id.tables} tables; ${id.pinned ? 'matches pinned production system id' : 'NOT PINNED yet'})`);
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
  const cmd = { dump: cmdDump, identity: cmdIdentity, 'server-version': cmdServerVersion, verify: cmdVerify, 'restore-test': cmdRestoreTest, 'scrub-click-ids': cmdScrubClickIds }[a._[0]];
  if (!cmd) fail('usage: dump | identity | server-version | verify | restore-test | scrub-click-ids (see header of scripts/pg-backup.js)');
  cmd(a);
}

if (require.main === module) main();

module.exports = { scrubToken, lines, checkPin, portableSql, isLoopbackUrl, tocSummary, tocTables, insideRepo, pgEnv, checkIdentity, identityRules, REQUIRED_TABLES };
