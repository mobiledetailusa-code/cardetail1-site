#!/usr/bin/env node
'use strict';

/**
 * Read-only inventory of the backup Shared Drive with the A7b rules (no removal is possible: the client
 * used here has no trash/remove, and the token should carry the drive.readonly scope).
 *
 *   CD1_DRIVE_SHARED_ID=<id> CD1_DRIVE_TOKEN_FILE=<file with an access token> \
 *     node scripts/cloud-backup/drive-inventory.js --mode delete|trash --days N [--now ISO] [--out <file outside the repo>]
 *
 * Downloads only the small manifest files and the newest blob/pg copy (kept in memory to re-hash, never
 * written to disk). R2 and decrypt checks need the job's credentials and are reported as "not checked".
 * Prints counts and the plan; never prints the token or file contents.
 */

const fs = require('fs');
const path = require('path');
const { driveClient } = require('./lib/drive');
const R = require('./lib/drive-retention');

const REPO = path.resolve(__dirname, '..', '..');

function arg(argv, name, dflt = null) { const i = argv.indexOf(`--${name}`); return i >= 0 ? argv[i + 1] : dflt; }

async function inventory({ drive, mode, days, now, maxDelete = 12, minCompleteDays = 7 }) {
  const cfg = R.checkConfig({ mode, retentionDays: days, maxDelete, minCompleteDays });
  if (!cfg.ok) return { code: 2, summary: `inventory: ${cfg.errors.join('; ')}` };
  const readOnly = { backupFolders: drive.backupFolders, inventory: drive.inventory, download: drive.download, meta: drive.meta };
  const folders = await readOnly.backupFolders();
  const out = { schema: 'cd1-drive-inventory/1', at: now.toISOString(), readOnly: true, policy: cfg.policy, folders: folders.length };
  if (folders.length !== 1) return { code: 1, summary: `inventory: expected exactly one backup folder, found ${folders.length}`, manifest: out };
  const folderId = folders[0].id;
  const live = await readOnly.inventory(folderId);
  const trashed = await readOnly.inventory(folderId, { trashed: true });
  const p = R.plan({ live, trashed, folderId, now, policy: cfg.policy });
  const manifestsByKey = await R.readManifests(p, { drive: readOnly });
  await R.holdManifests(p, { drive: readOnly });
  const gates = (await R.verifyRecent(p, { drive: readOnly, r2: null, now, verifyFile: null, manifestsByKey }))
    .map((g) => (/R2 copy/.test(g.gate) ? { ...g, ok: null, detail: 'not checked (read-only inventory)' } : g));
  const perDay = {};
  for (const i of p.items) perDay[i.madeAt.slice(0, 10)] = (perDay[i.madeAt.slice(0, 10)] || 0) + 1;
  const counts = Object.values(perDay);
  Object.assign(out, {
    counts: {
      live: live.length, trash: trashed.length, recognized: p.items.length, anomalies: p.anomalies.length,
      due: p.candidates.length, completeDays: p.completeDays,
      oldest: p.items.map((i) => i.madeAt).sort()[0] || null, newest: p.items.map((i) => i.madeAt).sort().pop() || null,
      filesPerDay: counts.length ? { min: Math.min(...counts), max: Math.max(...counts), mean: Math.round((p.items.length / counts.length) * 100) / 100 } : null,
      bytes: p.items.reduce((a, i) => a + i.bytes, 0),
    },
    gates, anomalies: p.anomalies, alerts: R.alertsFor(p.decisions, cfg.policy), decisions: p.decisions,
  });
  const bad = gates.filter((g) => g.ok === false);
  return { code: bad.length || p.anomalies.length ? 1 : 0, summary: `INVENTORY ${p.items.length} recognized, ${p.anomalies.length} anomalies, ${trashed.length} in trash, ${p.candidates.length} due now, oldest ${out.counts.oldest}${bad.length ? `; failed: ${bad.map((g) => g.gate).join(', ')}` : ''}`, manifest: out };
}

async function main(argv = process.argv.slice(2), env = process.env) {
  const tokenFile = env.CD1_DRIVE_TOKEN_FILE;
  if (!env.CD1_DRIVE_SHARED_ID || !tokenFile || !fs.existsSync(tokenFile)) { console.error('inventory: set CD1_DRIVE_SHARED_ID and CD1_DRIVE_TOKEN_FILE'); return 2; }
  const token = fs.readFileSync(tokenFile, 'utf8').trim();
  const drive = driveClient({ sharedDriveId: env.CD1_DRIVE_SHARED_ID, token: async () => token, folderName: env.CD1_DRIVE_FOLDER || undefined });
  const r = await inventory({ drive, mode: arg(argv, 'mode', 'delete'), days: Number(arg(argv, 'days', '60')), now: new Date(arg(argv, 'now') || Date.now()) });
  console.log(r.summary);
  const out = arg(argv, 'out');
  if (out && r.manifest) {
    const rel = path.relative(REPO, path.resolve(out));
    if (!rel.startsWith('..') && !path.isAbsolute(rel)) { console.error('inventory: --out must be outside the repository'); return 2; }
    fs.writeFileSync(out, JSON.stringify(r.manifest, null, 2), { flag: 'wx', mode: 0o600 });
  }
  return r.code;
}

if (require.main === module) main().then((c) => process.exit(c), (e) => { console.error(`inventory: ${String(e.message).replace(/ya29\S+/g, '<token>')}`); process.exit(1); });

module.exports = { inventory, main };
