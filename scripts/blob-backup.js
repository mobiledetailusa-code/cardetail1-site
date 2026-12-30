#!/usr/bin/env node
'use strict';

/**
 * Encrypted Netlify Blobs backup / restore. Runbook: docs/engineering/runbooks.md §6.
 *
 *   node scripts/blob-backup.js export  --site <siteId> --out <file.cd1bak> [--stores critical,links] [--source-production]
 *   node scripts/blob-backup.js stores  --site <siteId>          (store names only; flags unclassified stores)
 *   node scripts/blob-backup.js verify  --in <file.cd1bak>
 *   node scripts/blob-backup.js restore --in <file.cd1bak> --site <siteId> [--stores a,b] [--mode missing-only|overwrite]
 *                                       [--store-suffix -drill] [--apply] [--target-production]
 *
 * Env: NETLIFY_AUTH_TOKEN (export/restore), CD1_BACKUP_PASSPHRASE (>= 20 chars; never pass it as an argument).
 * Guards:
 *  - export from the production site needs --source-production (owner approval: the file contains customer PII);
 *  - output must be outside the git working tree, is written 0600 and never overwrites;
 *  - restore is a dry run unless --apply; default mode never overwrites existing keys;
 *  - restore --apply into production also needs --target-production AND
 *    CD1_RESTORE_PRODUCTION_APPROVED=<first 12 hex of the backup file sha256> (printed by `verify`).
 * Only counts, sizes and digests are printed; never keys or values.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const Core = require('./lib/blob-backup-core');

const PRODUCTION_SITE_ID = 'd7e5f77c-1f0b-4209-a9df-3d6aae380dd0';
const REPO_ROOT = path.resolve(__dirname, '..');

function args(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (!a.startsWith('--')) { out._.push(a); continue; }
    const key = a.slice(2);
    const next = argv[i + 1];
    if (next === undefined || next.startsWith('--')) out[key] = true;
    else { out[key] = next; i += 1; }
  }
  return out;
}

function fail(msg) { console.error(`blob-backup: ${msg}`); process.exit(2); }

function passphrase() {
  const p = process.env.CD1_BACKUP_PASSPHRASE || '';
  if (p.length < Core.MIN_PASSPHRASE) fail(`set CD1_BACKUP_PASSPHRASE (>= ${Core.MIN_PASSPHRASE} chars)`);
  return p;
}

function credentials(siteID) {
  const token = String(process.env.NETLIFY_AUTH_TOKEN || '').trim();
  if (!token) fail('set NETLIFY_AUTH_TOKEN');
  if (!/^[0-9a-f-]{36}$/.test(siteID || '')) fail('--site <siteId> required');
  return { siteID, token };
}

function storeFactory(siteID) {
  const c = credentials(siteID);
  const { getStore } = require('../netlify/lib/guarded-blobs'); // test processes are blocked by test-isolation
  return (name) => getStore({ name, ...c });
}

async function siteStores(siteID) {
  const { listStores } = require('../netlify/lib/guarded-blobs');
  const { stores } = await Core.withRetry(() => listStores(credentials(siteID)));
  return Core.classifySiteStores(stores);
}

async function cmdStores(a) {
  const { unclassified, absentFromSite } = await siteStores(a.site);
  console.log(`unclassified (exported by default): ${unclassified.join(', ') || 'none'}`);
  console.log(`classified but not on site yet: ${absentFromSite.join(', ') || 'none'}`);
}

function insideRepo(p) {
  const rel = path.relative(REPO_ROOT, path.resolve(p));
  return !rel.startsWith('..') && !path.isAbsolute(rel);
}

function fileSha(buf) { return crypto.createHash('sha256').update(buf).digest('hex'); }

async function cmdExport(a) {
  if (!a.out) fail('--out <file> required');
  if (insideRepo(a.out)) fail('--out must be outside the repository (backups contain PII)');
  if (fs.existsSync(a.out)) fail('--out exists; refusing to overwrite');
  if (a.site === PRODUCTION_SITE_ID && !a['source-production']) fail('production export needs --source-production (owner approval)');
  const pass = passphrase();
  const stores = Core.resolveStores(a.stores);
  if (!a.stores) {
    // Completeness: also export any store on the site that the tiers do not know yet.
    const { unclassified } = await siteStores(a.site);
    for (const n of unclassified) { console.log(`  including unclassified store ${n}`); stores.push(n); }
  }
  const { entries, manifest } = await Core.collect({
    storeFor: storeFactory(a.site), stores,
    onProgress: (n, k, b) => console.log(`  ${n}: ${k} keys, ${b} bytes`),
    retry: (fn) => Core.withRetry(fn, { onRetry: (i, e) => console.log(`  transient error (attempt ${i}): ${String(e && e.message || e).slice(0, 80)}; retrying`) }),
  });
  const file = Core.encrypt({ entries, manifest, passphrase: pass, source: a.site === PRODUCTION_SITE_ID ? 'production' : a.site });
  fs.writeFileSync(a.out, file, { mode: 0o600, flag: 'wx' });
  console.log(`wrote ${file.length} bytes, sha256 ${fileSha(file)}`);
}

function load(a) {
  if (!a.in) fail('--in <file> required');
  const buf = fs.readFileSync(a.in);
  return { buf, ...Core.decrypt(buf, passphrase()) };
}

async function cmdVerify(a) {
  const { buf, header, manifest, entries } = load(a);
  console.log(`created ${header.createdAt}, source ${header.source}, file sha256 ${fileSha(buf)}`);
  console.log(`read window ${manifest.startedAt} .. ${manifest.finishedAt} (not a point-in-time snapshot)`);
  for (const [n, s] of Object.entries(manifest.stores)) console.log(`  ${n}: ${s.keys} keys, ${s.bytes} bytes`);
  const problems = Core.verify({ manifest, entries });
  if (problems.length) { problems.forEach((p) => console.error(`  PROBLEM ${p}`)); process.exit(1); }
  console.log('verify: OK');
}

async function cmdRestore(a) {
  const { buf, manifest, entries } = load(a);
  const problems = Core.verify({ manifest, entries });
  if (problems.length) fail(`backup failed verification: ${problems[0]}`);
  const apply = a.apply === true;
  if (a.site === PRODUCTION_SITE_ID && apply) {
    if (!a['target-production']) fail('restore into production needs --target-production');
    if (process.env.CD1_RESTORE_PRODUCTION_APPROVED !== fileSha(buf).slice(0, 12)) {
      fail('restore into production needs CD1_RESTORE_PRODUCTION_APPROVED=<first 12 hex of the file sha256>');
    }
  }
  const suffix = typeof a['store-suffix'] === 'string' ? a['store-suffix'] : '';
  if (suffix && !/^-[a-z0-9-]{1,20}$/.test(suffix)) fail('--store-suffix must look like -drill');
  const stores = a.stores ? a.stores.split(',').map((s) => s.trim()).filter(Boolean) : undefined;
  // Never bring advertising click IDs back from a backup (expired or withdrawn).
  const { scrubValue } = require('./lib/restore-click-id-scrub');
  const now = new Date();
  const report = await Core.restore({
    entries, stores, storeFor: storeFactory(a.site), mode: a.mode || 'missing-only', dryRun: !apply, rename: (n) => n + suffix,
    transform: (_store, _key, buf) => scrubValue(buf, { now }),
  });
  for (const [n, r] of Object.entries(report)) {
    console.log(`  ${n} -> ${r.target}: ${apply ? 'wrote' : 'would write'} ${r.written}/${r.total}, existing skipped ${r.skippedExisting}, click IDs removed from ${r.transformed}`);
  }
  console.log(apply ? 'restore: applied' : 'restore: DRY RUN (add --apply to write)');
}

async function main() {
  const a = args(process.argv.slice(2));
  const cmd = { export: cmdExport, stores: cmdStores, verify: cmdVerify, restore: cmdRestore }[a._[0]];
  if (!cmd) fail('usage: export | stores | verify | restore (see header of scripts/blob-backup.js)');
  await cmd(a);
}

if (require.main === module) main().catch((e) => fail(e.message));

module.exports = { PRODUCTION_SITE_ID, insideRepo };
