#!/usr/bin/env node
'use strict';

/**
 * Cloud backup runner (Cloud Run Job). Runbook: docs/engineering/cloud-backup.md.
 *
 *   node scripts/cloud-backup/runner.js backup [--force]     daily: Blob + Postgres -> verify -> Google Drive + R2 -> verify both
 *   node scripts/cloud-backup/runner.js verify-remote        weekly: newest object of each component in BOTH
 *                                                            destinations is identical, decrypts, verifies, is fresh
 *   node scripts/cloud-backup/runner.js ads-import|gsc-import   reserved (disabled; see JOBS below)
 *
 * It reuses the existing tools unchanged (scripts/blob-backup.js, scripts/pg-backup.js): same encrypted
 * formats (CD1BAK1 / AES-256-GCM + scrypt), same production identity pin (CD1_PG_EXPECT_SYSID +
 * CD1_PG_REQUIRE_PIN=1), same verify commands. Secrets arrive only as environment variables injected by
 * Secret Manager and are passed to each child process only when that child needs them.
 *
 * Exit codes: 0 complete (or skipped: another run holds the lease) | 1 partial/failed | 2 configuration.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const Storage = require('./lib/storage');
const { lease, LockHeld } = require('./lib/lock');
const { driveClient } = require('./lib/drive');
const Retention = require('./lib/drive-retention');

const REPO = path.resolve(__dirname, '..', '..');
const PRODUCTION_SITE_ID = 'd7e5f77c-1f0b-4209-a9df-3d6aae380dd0';
const COMPONENTS = {
  blob: { script: 'scripts/blob-backup.js', ext: 'cd1bak', prefix: 'blobs', secrets: ['NETLIFY_AUTH_TOKEN'] },
  pg: { script: 'scripts/pg-backup.js', ext: 'cd1pg', prefix: 'pg', secrets: ['CD1_PG_BACKUP_URL', 'CD1_PG_EXPECT_SYSID'] },
};
const DEFAULTS = { attempts: 3, retryDelaysMs: [60000, 300000], leaseMs: 4 * 3600 * 1000, childTimeoutMs: 150 * 60 * 1000, maxAgeHours: 26, minRetentionDays: 35 };
const LOCK_KEY = 'control/locks/backup.lock';

const clean = (s) => String(s || '').replace(/postgres(ql)?:\/\/\S+/gi, '<url>').replace(/nfp_\w+/g, '<token>').replace(/https:\/\/hc-ping\.com\/\S+/g, '<hb>').trim();
const sha256 = (b) => crypto.createHash('sha256').update(b).digest('hex');
const ymd = (d) => d.toISOString().slice(0, 10);
const stamp = (d) => d.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z'); // 20261214T050000Z

/** Object key: <component>/<yyyy>/<mm>/<prefix>-<stamp>.<ext>; names sort chronologically. */
function objectKey(component, at) {
  const c = COMPONENTS[component];
  return `${component}/${at.toISOString().slice(0, 4)}/${at.toISOString().slice(5, 7)}/${c.prefix}-${stamp(at)}.${c.ext}`;
}
function keyTime(key) {
  const m = /-(\d{8})T(\d{6})Z\.\w+$/.exec(key || '');
  if (!m) return null;
  const [d, t] = [m[1], m[2]];
  return new Date(`${d.slice(0, 4)}-${d.slice(4, 6)}-${d.slice(6, 8)}T${t.slice(0, 2)}:${t.slice(2, 4)}:${t.slice(4, 6)}Z`);
}

/** Minimal child environment: never the whole process env. */
function childEnv(env, component) {
  const out = { PATH: env.PATH || '/usr/local/bin:/usr/bin:/bin', HOME: env.HOME || os.tmpdir(), CD1_BACKUP_PASSPHRASE: env.CD1_BACKUP_PASSPHRASE };
  for (const k of COMPONENTS[component].secrets) if (env[k]) out[k] = env[k];
  if (component === 'pg') { out.CD1_PG_REQUIRE_PIN = '1'; if (env.CD1_PG_BIN) out.CD1_PG_BIN = env.CD1_PG_BIN; }
  return out;
}

function execNode(argv, { env, timeoutMs }) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, argv, { cwd: REPO, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { out += d; });
    const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs);
    child.on('close', (code, signal) => { clearTimeout(timer); resolve({ code: signal ? 124 : code, out }); });
  });
}

function lastError(r) {
  const lines = String(r.out).split('\n').filter((l) => /(pg-backup|blob-backup):|Error|PROBLEM/.test(l));
  return clean(lines.pop() || `exit ${r.code}`).slice(0, 200);
}

function heartbeat(url, fetchImpl, log) {
  return async (kind, text = '') => {
    if (!url) return;
    const suffix = kind === 'success' ? '' : `/${kind}`;
    try { await fetchImpl(`${url}${suffix}`, { method: 'POST', body: clean(text).slice(0, 1000) }); } catch (e) { log(`heartbeat ${kind} not delivered (${clean(e.message)})`); }
  };
}

/**
 * Destinations (CD1_BACKUP_DESTINATIONS, default "drive,r2"): drive = owner-accessible copy, r2 = independent
 * copy with bucket-lock deletion protection, gcs = optional (not required). Control state (lease + daily
 * checkpoint) lives under control/ in R2 (atomic If-None-Match / If-Match), or in GCS when CD1_CONTROL=gcs.
 */
function config(env) {
  const missing = [];
  const dests = String(env.CD1_BACKUP_DESTINATIONS || 'drive,r2').split(',').map((x) => x.trim()).filter(Boolean);
  const control = env.CD1_CONTROL || 'r2';
  const json = (k) => { try { return env[k] ? JSON.parse(env[k]) : null; } catch { missing.push(`${k} (not JSON)`); return null; } };
  if (!env.CD1_BACKUP_PASSPHRASE) missing.push('CD1_BACKUP_PASSPHRASE');
  if (dests.some((x) => !['drive', 'r2', 'gcs'].includes(x)) || dests.length < 2) missing.push('CD1_BACKUP_DESTINATIONS (two or more of drive,r2,gcs)');
  if ((dests.includes('r2') || control === 'r2') && !env.CD1_R2_CREDENTIALS) missing.push('CD1_R2_CREDENTIALS');
  if (dests.includes('drive') && !env.CD1_DRIVE_SHARED_ID && !env.CD1_DRIVE_OAUTH) missing.push('CD1_DRIVE_SHARED_ID (Workspace) or CD1_DRIVE_OAUTH (Google One)');
  if ((dests.includes('gcs') || control === 'gcs') && !env.CD1_GCS_BUCKET) missing.push('CD1_GCS_BUCKET');
  return { missing, dests, control, r2: json('CD1_R2_CREDENTIALS'), drive: json('CD1_DRIVE_OAUTH') };
}

function defaultDeps(env) {
  const c = config(env);
  const make = { r2: () => Storage.r2Client(c.r2), drive: () => driveClient({ oauth: c.drive, sharedDriveId: env.CD1_DRIVE_SHARED_ID || null, impersonate: env.CD1_DRIVE_WRITER || null, scope: env.CD1_DRIVE_SCOPE || undefined, folderName: env.CD1_DRIVE_FOLDER || undefined }), gcs: () => Storage.gcsClient({ bucket: env.CD1_GCS_BUCKET }) };
  const built = {};
  const get = (n) => (built[n] = built[n] || make[n]());
  return {
    env,
    destinations: c.dests.map(get),
    control: get(c.control),
    exec: execNode,
    fetchImpl: fetch,
    now: () => new Date(),
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    tmp: fs.mkdtempSync(path.join(os.tmpdir(), 'cd1-')),
    log: (s) => console.log(clean(s)),
  };
}

/** Uploads one verified file to both destinations (create-only) and proves each copy byte-identical. */
async function replicate(deps, key, buf) {
  const digest = sha256(buf);
  for (const dest of deps.destinations) {
    try { await dest.put(key, buf, { ifAbsent: true, sha256: digest }); } catch (err) { if (!err.exists) throw err; }
    const back = await dest.get(key);
    if (!back || sha256(back) !== digest) throw new Error(`${dest.name} copy of ${key} does not match`);
  }
  return digest;
}

async function runComponent(deps, component, opts) {
  const c = COMPONENTS[component];
  const env = childEnv(deps.env, component);
  for (let i = 1; i <= opts.attempts; i += 1) {
    const at = deps.now();
    const key = objectKey(component, at);
    const file = path.join(deps.tmp, path.basename(key));
    const exportArgs = component === 'blob'
      ? [c.script, 'export', '--site', deps.env.CD1_SITE_ID || PRODUCTION_SITE_ID, '--source-production', '--out', file]
      : [c.script, 'dump', '--out', file];
    let res = await deps.exec(exportArgs, { env, timeoutMs: opts.childTimeoutMs });
    let msg = null;
    if (res.code !== 0) msg = `export: ${lastError(res)}`;
    else {
      res = await deps.exec([c.script, 'verify', '--in', file], { env, timeoutMs: opts.childTimeoutMs });
      if (res.code !== 0) msg = `verify: ${lastError(res)}`;
    }
    if (!msg) {
      try {
        const buf = fs.readFileSync(file);
        const digest = await replicate(deps, key, buf);
        return { ok: true, key, sha256: digest, bytes: buf.length, at: at.toISOString() };
      } catch (e) { msg = `replicate: ${clean(e.message)}`; res = { code: 1 }; } finally { fs.rmSync(file, { force: true }); }
    }
    fs.rmSync(file, { force: true });
    deps.log(`${component.toUpperCase()} attempt ${i} failed (${msg})`);
    // 2 = configuration, 3 = wrong database: retrying cannot help.
    if ([2, 3].includes(res.code) || i === opts.attempts) return { ok: false, code: res.code, msg };
    await deps.sleep(opts.retryDelaysMs[Math.min(i - 1, opts.retryDelaysMs.length - 1)]);
  }
  return { ok: false, msg: 'no attempts' };
}

/**
 * Independent retention watchdog (opt-in, CD1_DRIVE_OLDEST_ALERT_DAYS): the daily backup checks the age of
 * the oldest copy in Drive and fails the retention heartbeat when it is too old, so a retention job that is
 * dead, paused or misconfigured is noticed even if its own check is not. Never affects the backup result.
 */
async function retentionWatch(deps) {
  const limit = Number(deps.env.CD1_DRIVE_OLDEST_ALERT_DAYS || 0);
  if (!Number.isFinite(limit) || limit <= 0) return null;
  try {
    const drive = deps.destinations.find((d) => d.name === 'drive');
    if (!drive) return null;
    const times = (await drive.list('')).map(keyTime).filter(Boolean);
    if (!times.length) return null;
    const ageDays = Math.floor(((deps.now() - Math.min(...times)) / 86400000) * 10) / 10;
    const line = `RETENTION WATCH oldest Drive copy ${ageDays} d (alert at ${limit} d)`;
    deps.log(line);
    if (ageDays >= limit) await heartbeat(deps.env.CD1_HEARTBEAT_RETENTION_URL, deps.fetchImpl, deps.log)('fail', line);
    return ageDays;
  } catch (e) { deps.log(`retention watch skipped (${clean(e.message)})`); return null; }
}

async function runBackup(deps, { force = false, components = ['blob', 'pg'], ...o } = {}) {
  const opts = { ...DEFAULTS, ...o };
  const hb = heartbeat(deps.env.CD1_HEARTBEAT_URL, deps.fetchImpl, deps.log);
  const owner = deps.env.CLOUD_RUN_EXECUTION || `local-${process.pid}`;
  const lock = lease(deps.control, LOCK_KEY, { ttlMs: opts.leaseMs, owner, now: () => deps.now().getTime() });
  try {
    const got = await lock.acquire();
    if (got.takenOver) deps.log(`took over an expired lease from ${got.previous}`);
  } catch (err) {
    if (err instanceof LockHeld) { deps.log(`skipped: ${err.message}`); return { code: 0, summary: 'LOCKED' }; }
    throw err;
  }
  await hb('start');
  const today = ymd(deps.now());
  const stateKey = `control/state/${today}.json`;
  let state = {};
  try {
    const raw = await deps.control.get(stateKey);
    if (raw) state = JSON.parse(String(raw));
    for (const comp of components) {
      if (!force && state[comp] && state[comp].ok) { deps.log(`${comp.toUpperCase()} OK(today) ${state[comp].key}`); continue; }
      const r = await runComponent(deps, comp, opts);
      state[comp] = r;
      deps.log(r.ok ? `${comp.toUpperCase()} OK ${r.key} ${r.bytes} bytes sha256 ${r.sha256.slice(0, 12)}` : `${comp.toUpperCase()} FAIL ${r.msg}`);
      // Checkpoint after every component: a later failure or a retried execution never repeats a verified export.
      await deps.control.put(stateKey, Buffer.from(JSON.stringify(state)), { ifAbsent: false });
    }
    // SHA-256 manifest of this run's new objects, stored next to the backups in every destination.
    const fresh = components.filter((c) => state[c] && state[c].ok && state[c].at && !state[c].manifested);
    if (fresh.length) {
      const at = deps.now();
      const manifest = Buffer.from(JSON.stringify({ createdAt: at.toISOString(), objects: fresh.map((c) => ({ component: c, key: state[c].key, sha256: state[c].sha256, bytes: state[c].bytes })) }, null, 2));
      const mkey = `manifest/${at.toISOString().slice(0, 4)}/${at.toISOString().slice(5, 7)}/manifest-${stamp(at)}.json`;
      await replicate(deps, mkey, manifest);
      for (const c of fresh) state[c].manifested = mkey;
      await deps.control.put(stateKey, Buffer.from(JSON.stringify(state)), { ifAbsent: false });
    }
    // No deletion here: the writer identity cannot trash (Contributor). Retention is the separate drive-retention job.
    await retentionWatch(deps);
  } catch (err) {
    deps.log(`runner error: ${clean(err.message)}`);
  } finally {
    await lock.release().catch((e) => deps.log(`lease release failed (${clean(e.message)}); it expires on its own`));
  }
  const ok = ['blob', 'pg'].every((c) => state[c] && state[c].ok);
  const summary = ok ? 'SUMMARY COMPLETE' : `SUMMARY PARTIAL blob=${state.blob ? (state.blob.ok ? 'OK' : 'FAIL') : 'skipped'} pg=${state.pg ? (state.pg.ok ? 'OK' : 'FAIL') : 'skipped'}`;
  deps.log(summary);
  await hb(ok ? 'success' : 'fail', `${summary}${ok ? '' : ` ${['blob', 'pg'].map((c) => state[c] && !state[c].ok ? `${c}: ${state[c].msg}` : '').filter(Boolean).join('; ')}`}`);
  return { code: ok ? 0 : 1, summary, state };
}

/** Newest key under <component>/ in the current and previous month. */
async function newest(store, component, now) {
  const months = [now, new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 15))];
  const keys = [];
  for (const m of months) keys.push(...await store.list(`${component}/${m.toISOString().slice(0, 4)}/${m.toISOString().slice(5, 7)}/`));
  return keys.filter(keyTime).sort().pop() || null;
}

async function runVerifyRemote(deps, o = {}) {
  const opts = { ...DEFAULTS, ...o };
  const hb = heartbeat(deps.env.CD1_HEARTBEAT_VERIFY_URL, deps.fetchImpl, deps.log);
  await hb('start');
  const now = deps.now();
  const problems = [];
  for (const comp of Object.keys(COMPONENTS)) {
    const heads = [];
    for (const dest of deps.destinations) heads.push([dest.name, await newest(dest, comp, now)]);
    const absent = heads.filter(([, k]) => !k).map(([n]) => n);
    if (absent.length) { problems.push(`${comp}: missing in ${absent.join('+')}`); continue; }
    const b = heads.map(([, k]) => k).sort().pop();
    if (new Set(heads.map(([, k]) => k)).size > 1) problems.push(`${comp}: newest differs (${heads.map(([n, k]) => `${n} ${path.basename(k)}`).join(', ')})`);
    const copies = [];
    for (const dest of deps.destinations) copies.push(await dest.get(b));
    if (copies.some((x) => !x) || new Set(copies.map(sha256)).size !== 1) { problems.push(`${comp}: copies of ${path.basename(b)} differ or missing`); continue; }
    const bb = copies[0];
    const file = path.join(deps.tmp, path.basename(b));
    fs.writeFileSync(file, bb, { mode: 0o600 });
    const r = await deps.exec([COMPONENTS[comp].script, 'verify', '--in', file], { env: childEnv({ ...deps.env, CD1_PG_BACKUP_URL: '', NETLIFY_AUTH_TOKEN: '' }, comp), timeoutMs: opts.childTimeoutMs });
    fs.rmSync(file, { force: true });
    if (r.code !== 0) problems.push(`${comp}: verify failed (${lastError(r)})`);
    const ageH = (now - keyTime(b)) / 3600000;
    deps.log(`${comp.toUpperCase()} newest ${path.basename(b)} age ${ageH.toFixed(1)} h, copies identical, verify ${r.code === 0 ? 'OK' : 'FAIL'}`);
    if (ageH > opts.maxAgeHours) problems.push(`${comp}: recovery point ${ageH.toFixed(1)} h old (> ${opts.maxAgeHours} h)`);
  }
  const summary = problems.length ? `VERIFY FAIL ${problems.join('; ')}` : 'VERIFY OK';
  deps.log(summary);
  await hb(problems.length ? 'fail' : 'success', summary);
  return { code: problems.length ? 1 : 0, summary, problems };
}

/**
 * A7b Drive retention job (lib/drive-retention.js holds the rules). Configuration:
 *   CD1_DRIVE_SHARED_ID, CD1_DRIVE_RETENTION (identity to impersonate: Manager for "delete", Content manager
 *   for "trash"), CD1_DRIVE_RETENTION_MODE (delete|trash), CD1_DRIVE_RETENTION_DAYS, CD1_R2_CREDENTIALS (leases,
 *   audit manifests, cross-copy check), optional CD1_DRIVE_RETENTION_MAX_DELETE, CD1_DRIVE_RETENTION_MIN_COMPLETE_DAYS,
 *   CD1_BACKUP_PASSPHRASE (adds decrypt + verify of the newest copies), CD1_HEARTBEAT_RETENTION_URL (required to apply).
 * argv: [--apply] [--out <file>] (writes the run manifest locally, outside the repository).
 */
function retentionDeps(deps) {
  const env = deps.env;
  if (deps.retention) return deps.retention;
  const missing = ['CD1_DRIVE_SHARED_ID', 'CD1_DRIVE_RETENTION', 'CD1_R2_CREDENTIALS'].filter((k) => !env[k]);
  if (missing.length) return { missing };
  const c = config(env);
  const r2 = Storage.r2Client(c.r2);
  const drive = driveClient({ sharedDriveId: env.CD1_DRIVE_SHARED_ID, impersonate: env.CD1_DRIVE_RETENTION, scope: 'https://www.googleapis.com/auth/drive', folderName: env.CD1_DRIVE_FOLDER || undefined });
  const log = deps.log || ((x) => console.log(clean(x)));
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cd1r-'));
  const verifyFile = env.CD1_BACKUP_PASSPHRASE ? async (comp, name, buf) => {
    const file = path.join(tmp, name);
    fs.writeFileSync(file, buf, { mode: 0o600 });
    try {
      const res = await execNode([COMPONENTS[comp].script, 'verify', '--in', file], { env: childEnv({ ...env, CD1_PG_BACKUP_URL: '', NETLIFY_AUTH_TOKEN: '' }, comp), timeoutMs: DEFAULTS.childTimeoutMs });
      return res.code === 0 ? true : lastError(res);
    } finally { fs.rmSync(file, { force: true }); }
  } : null;
  const owner = env.CLOUD_RUN_EXECUTION || `local-${process.pid}`;
  return {
    drive, control: r2, r2, verifyFile, log, tmp, now: () => new Date(),
    heartbeat: heartbeat(env.CD1_HEARTBEAT_RETENTION_URL, fetch, log),
    lease: (key) => lease(r2, key, { ttlMs: 2 * 3600 * 1000, owner, now: () => Date.now() }),
  };
}

async function runDriveRetention(deps, argv = []) {
  const env = deps.env;
  const rd = retentionDeps(deps);
  if (rd.missing) return { code: 2, summary: `drive-retention: missing configuration: ${rd.missing.join(', ')}` };
  const apply = argv.includes('--apply');
  if (apply && !env.CD1_HEARTBEAT_RETENTION_URL) return { code: 2, summary: 'drive-retention: --apply needs CD1_HEARTBEAT_RETENTION_URL (alerting)' };
  const int = (v, d) => (v === undefined || v === '' ? d : Number(v));
  try {
    const r = await Retention.runRetention(rd, {
      mode: env.CD1_DRIVE_RETENTION_MODE, retentionDays: int(env.CD1_DRIVE_RETENTION_DAYS, NaN),
      maxDelete: int(env.CD1_DRIVE_RETENTION_MAX_DELETE, 12), minCompleteDays: int(env.CD1_DRIVE_RETENTION_MIN_COMPLETE_DAYS, 7),
      apply, applyEnv: env.CD1_DRIVE_RETENTION_APPLY === '1',
    });
    const out = argv.includes('--out') ? argv[argv.indexOf('--out') + 1] : null;
    if (out) {
      const rel = path.relative(REPO, path.resolve(out));
      if (!rel.startsWith('..') && !path.isAbsolute(rel)) return { code: 2, summary: 'drive-retention: --out must be outside the repository' };
      fs.writeFileSync(out, JSON.stringify(r.manifest, null, 2), { flag: 'wx', mode: 0o600 });
    }
    return { code: r.code, summary: r.summary, manifest: r.manifest };
  } finally {
    if (rd.tmp) fs.rmSync(rd.tmp, { recursive: true, force: true });
  }
}

/**
 * Job registry. Future scheduled imports (Google Ads, Search Console) register here and reuse the same
 * image, lease, heartbeat and storage clients. They are deliberately NOT implemented: each needs its own
 * owner approval, a read-only OAuth credential in Secret Manager, and a destination design.
 */
const JOBS = {
  backup: (deps, argv) => runBackup(deps, { force: argv.includes('--force') }),
  'verify-remote': (deps) => runVerifyRemote(deps),
  // A7b: separate job, separate Drive identity (CD1_DRIVE_RETENTION); dry run unless --apply AND CD1_DRIVE_RETENTION_APPLY=1.
  'drive-retention': (deps, argv) => runDriveRetention(deps, argv),
  'ads-import': async () => ({ code: 2, summary: 'ads-import is reserved and disabled (owner approval required)' }),
  'gsc-import': async () => ({ code: 2, summary: 'gsc-import is reserved and disabled (owner approval required)' }),
};

async function main(argv = process.argv.slice(2), env = process.env) {
  const job = argv[0] || env.CD1_CLOUD_JOB;
  if (!JOBS[job]) { console.error(`usage: runner.js ${Object.keys(JOBS).join('|')}`); return 2; }
  if (job === 'backup' || job === 'verify-remote') {
    const { missing } = config(env);
    if (missing.length) { console.error(`cloud-backup: missing configuration: ${missing.join(', ')}`); return 2; }
  }
  const deps = ['backup', 'verify-remote'].includes(job) ? defaultDeps(env) : { env, log: console.log };
  try {
    const r = await JOBS[job](deps, argv.slice(1));
    if (r.summary && !['backup', 'verify-remote'].includes(job)) console.log(r.summary);
    return r.code;
  } finally {
    if (deps.tmp) fs.rmSync(deps.tmp, { recursive: true, force: true });
  }
}

if (require.main === module) main().then((code) => process.exit(code), (e) => { console.error(`cloud-backup: ${clean(e.message)}`); process.exit(1); });

module.exports = { retentionWatch, runDriveRetention, runBackup, runVerifyRemote, objectKey, keyTime, childEnv, clean, JOBS, main, COMPONENTS };
