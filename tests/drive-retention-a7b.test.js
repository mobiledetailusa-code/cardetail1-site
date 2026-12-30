'use strict';

// A7b Drive retention: synthetic only (in-memory Drive, in-memory R2, fake clock). No network, no credentials.
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const R = require('../scripts/cloud-backup/lib/drive-retention');
const Runner = require('../scripts/cloud-backup/runner');
const { lease } = require('../scripts/cloud-backup/lib/lock');
const { driveClient } = require('../scripts/cloud-backup/lib/drive');

const FOLDER = 'FOLDER0001';
const NOW = new Date('2027-03-01T18:00:00Z'); // Monday 13:00 ET: outside every protected window
const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');
const stamp = (ms) => new Date(ms).toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');
const keyOf = (component, name, ms) => `${component}/${new Date(ms).toISOString().slice(0, 4)}/${new Date(ms).toISOString().slice(5, 7)}/${name}`;

function memStore() {
  const map = new Map();
  let gen = 0;
  return {
    map, writes: [],
    async put(key, buf, { ifAbsent = true, ifGeneration = null } = {}) {
      const cur = map.get(key);
      if (ifGeneration != null) { if (!cur || cur.generation !== String(ifGeneration)) throw Object.assign(new Error('412'), { exists: true }); }
      else if (ifAbsent && cur) throw Object.assign(new Error('412'), { exists: true });
      gen += 1; map.set(key, { buf: Buffer.from(buf), generation: String(gen) }); this.writes.push(key);
      return { key, generation: String(gen) };
    },
    async head(key) { const v = map.get(key); return v ? { generation: v.generation } : null; },
    async get(key) { const v = map.get(key); return v ? Buffer.from(v.buf) : null; },
    async del(key, { ifGeneration } = {}) { const v = map.get(key); if (!v) return false; if (ifGeneration && v.generation !== String(ifGeneration)) throw Object.assign(new Error('412'), { exists: true }); map.delete(key); return true; },
    async list(prefix) { return [...map.keys()].filter((k) => k.startsWith(prefix)).sort(); },
  };
}

function item(id, name, key, content, createdMs, extra = {}) {
  const digest = sha(content);
  return { id, name, mimeType: 'application/octet-stream', parents: [FOLDER], trashed: false, appProperties: { cd1Key: key, sha256: digest }, sha256Checksum: digest, size: String(content.length), createdTime: new Date(createdMs).toISOString(), modifiedTime: new Date(createdMs).toISOString(), content, ...extra };
}

/** Daily backups as the runner writes them: blob, pg, manifest; mirrored in R2. */
function world({ start = '2026-12-30', end = '2027-03-01', skipPg = [] } = {}) {
  const items = [];
  const r2 = memStore();
  let n = 0;
  for (let t = Date.parse(`${start}T10:30:00Z`); t <= Date.parse(`${end}T10:30:00Z`); t += 86400000) {
    const objs = [];
    const add = (component, prefix, ext, at, createdAt) => {
      const name = `${prefix}-${stamp(at)}.${ext}`;
      const key = keyOf(component, name, at);
      const content = Buffer.from(`synthetic ${name}`);
      const it = item(`F${(n += 1)}`, name, key, content, createdAt);
      items.push(it); r2.map.set(key, { buf: content, generation: 'g' });
      return { component, key, sha256: it.appProperties.sha256, bytes: content.length };
    };
    objs.push(add('blob', 'blobs', 'cd1bak', t, t + 40 * 60000));
    if (!skipPg.includes(new Date(t).toISOString().slice(0, 10))) objs.push(add('pg', 'pg', 'cd1pg', t + 41 * 60000, t + 43 * 60000));
    const mt = t + 44 * 60000;
    const mname = `manifest-${stamp(mt)}.json`;
    const mcontent = Buffer.from(JSON.stringify({ createdAt: new Date(mt).toISOString(), objects: objs }));
    const mkey = keyOf('manifest', mname, mt);
    items.push(item(`F${(n += 1)}`, mname, mkey, mcontent, mt + 10000));
    r2.map.set(mkey, { buf: mcontent, generation: 'g' });
  }
  return { items, r2 };
}

function fakeDrive(items, { folders = [{ id: FOLDER, createdTime: '2026-12-14T00:00:00Z' }], failRemoveAfter = null } = {}) {
  const calls = [];
  let removed = 0;
  const live = (id) => items.find((i) => i.id === id && !i.gone);
  const meta = (i) => { const { content, gone, ...m } = i; return { ...m }; };
  return {
    calls, items,
    async backupFolders() { calls.push(['folders']); return folders; },
    async inventory(parent, { trashed = false } = {}) { calls.push(['inventory', trashed]); return items.filter((i) => !i.gone && i.parents.includes(parent) && i.trashed === trashed).map(meta); },
    async meta(id) { calls.push(['meta', id]); const i = live(id); return i ? meta(i) : null; },
    async download(id) { calls.push(['download', id]); const i = live(id); return i ? Buffer.from(i.content) : null; },
    async trash(id) { calls.push(['trash', id]); const i = live(id); if (!i) return false; i.trashed = true; return true; },
    async remove(id) {
      if (failRemoveAfter != null && removed >= failRemoveAfter) throw new Error('drive.delete HTTP 503 (synthetic interruption)');
      calls.push(['remove', id]); const i = live(id); if (!i) return false; i.gone = true; removed += 1; return true;
    },
  };
}

function rdeps(w, over = {}) {
  const pings = [];
  const log = [];
  const control = over.control || w.r2;
  const d = {
    drive: over.drive || fakeDrive(w.items),
    control, r2: w.r2,
    now: () => over.now || NOW,
    log: (s) => log.push(s),
    heartbeat: async (kind, text) => { pings.push({ kind, text }); },
    lease: (key) => lease(control, key, { ttlMs: 3600000, owner: 'test', now: () => (over.now || NOW).getTime() }),
    verifyFile: over.verifyFile === undefined ? async () => true : over.verifyFile,
  };
  d.pings = pings; d.logs = log;
  return d;
}
const OPTS = { mode: 'delete', retentionDays: 60, maxDelete: 12, minCompleteDays: 7 };
const removals = (drive) => drive.calls.filter((c) => c[0] === 'remove' || c[0] === 'trash');

// ---------------------------------------------------------------- configuration

test('config: 35-day floor, 70-day ceiling counted with the trash hold', () => {
  assert.equal(R.checkConfig({ mode: 'delete', retentionDays: 60 }).ok, true);
  assert.equal(R.checkConfig({ mode: 'delete', retentionDays: 60 }).policy.worstCaseDays, 67);
  assert.equal(R.checkConfig({ mode: 'delete', retentionDays: 63 }).ok, true);
  assert.match(R.checkConfig({ mode: 'delete', retentionDays: 64 }).errors.join(), /71 days \(> 70\)/);
  assert.match(R.checkConfig({ mode: 'delete', retentionDays: 34 }).errors.join(), /below the 35-day floor/);
  assert.equal(R.checkConfig({ mode: 'trash', retentionDays: 38 }).policy.worstCaseDays, 70);
  assert.equal(R.checkConfig({ mode: 'trash', retentionDays: 38 }).ok, true);
  assert.match(R.checkConfig({ mode: 'trash', retentionDays: 60 }).errors.join(), /92 days .*trash keeps files 30 more days/);
  assert.equal(R.checkConfig({ mode: 'trash', retentionDays: 39 }).ok, false);
  assert.equal(R.checkConfig({ mode: undefined, retentionDays: 60 }).ok, false);
  assert.equal(R.checkConfig({ mode: 'delete', retentionDays: 60.5 }).ok, false);
  assert.equal(R.checkConfig({ mode: 'delete', retentionDays: NaN }).ok, false);
  assert.equal(R.checkConfig({ mode: 'delete', retentionDays: 60, maxDelete: 0 }).ok, false);
});

// ---------------------------------------------------------------- recognition

test('classify: only exact runner objects are recognized; every malformed case is an anomaly', () => {
  const { items } = world({ start: '2027-01-10', end: '2027-01-10' });
  const base = items.find((i) => i.name.startsWith('blobs-'));
  const ok = R.classify(base, { folderId: FOLDER, now: NOW });
  assert.equal(ok.ok, true);
  assert.equal(ok.component, 'blob');
  assert.equal(ok.madeAt, '2027-01-10T10:30:00.000Z');
  const cases = [
    [{ name: 'notes.txt' }, /not a runner backup/],
    [{ name: 'customers.csv' }, /not a runner backup/],
    [{ name: base.name.replace('.cd1bak', '.cd1pg') }, /prefix and extension/],
    [{ name: 'blobs-20271332T103000Z.cd1bak' }, /invalid date/],
    [{ name: 'blobs-20270230T103000Z.cd1bak' }, /invalid date/],
    [{ name: 'blobs-20270110T250000Z.cd1bak' }, /invalid date/],
    [{ appProperties: { ...base.appProperties, cd1Key: 'blob/2027/02/x' } }, /cd1Key does not match/],
    [{ appProperties: { cd1Key: base.appProperties.cd1Key } }, /missing SHA-256/],
    [{ sha256Checksum: 'f'.repeat(64) }, /Drive checksum differs/],
    [{ createdTime: 'yesterday' }, /invalid createdTime/],
    [{ createdTime: '2027-01-12T10:30:00Z', modifiedTime: '2027-01-12T10:30:00Z' }, /createdTime does not match/],
    [{ modifiedTime: '2027-02-01T00:00:00Z' }, /modified after upload/],
    [{ mimeType: 'application/vnd.google-apps.folder' }, /sub-folder/],
    [{ parents: [FOLDER, 'OTHER'] }, /not solely inside/],
    [{ parents: ['OTHER'] }, /not solely inside/],
    [{ size: '0' }, /empty/],
  ];
  for (const [patch, reason] of cases) {
    const r = R.classify({ ...base, ...patch }, { folderId: FOLDER, now: NOW });
    assert.equal(r.ok, false, JSON.stringify(patch));
    assert.match(r.reason, reason, JSON.stringify(patch));
  }
  const future = { ...base, name: 'blobs-20270401T103000Z.cd1bak', appProperties: { ...base.appProperties, cd1Key: 'blob/2027/04/blobs-20270401T103000Z.cd1bak' }, createdTime: '2027-04-01T11:00:00Z', modifiedTime: '2027-04-01T11:00:00Z' };
  assert.match(R.classify(future, { folderId: FOLDER, now: NOW }).reason, /future/);
  const ancient = { ...base, name: 'blobs-20261101T103000Z.cd1bak', appProperties: { ...base.appProperties, cd1Key: 'blob/2026/11/blobs-20261101T103000Z.cd1bak' }, createdTime: '2026-11-01T11:00:00Z', modifiedTime: '2026-11-01T11:00:00Z' };
  assert.match(R.classify(ancient, { folderId: FOLDER, now: NOW }).reason, /before the cloud runner existed/);
});

test('age counts from the creation of the copy (the earlier of name time and createdTime)', () => {
  const { items } = world({ start: '2027-01-01', end: '2027-01-01' });
  const pg = items.find((i) => i.name.startsWith('pg-'));
  const c = R.classify(pg, { folderId: FOLDER, now: new Date('2027-03-02T11:11:00Z') });
  assert.equal(c.madeAt, '2027-01-01T11:11:00.000Z');
  assert.equal(c.ageDays, 60);
});

// ---------------------------------------------------------------- dry run and apply

test('dry run is the default: plans removals of copies >= 60 days, touches nothing, writes no audit object', async () => {
  const w = world();
  const d = rdeps(w);
  const r = await R.runRetention(d, OPTS);
  assert.equal(r.code, 0, r.summary);
  assert.match(r.summary, /^RETENTION DRY-RUN OK 6 planned/);
  assert.deepEqual(removals(d.drive), []);
  assert.deepEqual(w.r2.writes, []);
  const planned = r.manifest.decisions.filter((x) => x.decision === 'delete');
  assert.deepEqual([...new Set(planned.map((x) => x.madeAt.slice(0, 10)))], ['2026-12-30', '2026-12-31']);
  assert.ok(planned.every((x) => x.ageDays >= 60));
  assert.ok(r.manifest.decisions.filter((x) => x.decision === 'keep').every((x) => x.ageDays < 60));
  assert.equal(r.manifest.run, 'dry-run');
  assert.ok(r.manifest.gates.every((g) => g.ok));
});

test('apply needs --apply AND CD1_DRIVE_RETENTION_APPLY=1', async () => {
  const w = world();
  const d = rdeps(w);
  const r = await R.runRetention(d, { ...OPTS, apply: true, applyEnv: false });
  assert.equal(r.code, 2);
  assert.deepEqual(removals(d.drive), []);
  const r2 = await R.runRetention(rdeps(w), { ...OPTS, apply: false, applyEnv: true });
  assert.match(r2.summary, /DRY-RUN/);
});

test('apply (delete mode): plan manifest in R2 before the first removal, exact candidates removed permanently, result manifest after', async () => {
  const w = world();
  const d = rdeps(w);
  const order = [];
  const put = w.r2.put.bind(w.r2);
  w.r2.put = async (k, b, o) => { order.push(`put ${k.split('-').pop()}`); return put(k, b, o); };
  const rm = d.drive.remove; d.drive.remove = async (id) => { order.push('remove'); return rm(id); };
  const r = await R.runRetention(d, { ...OPTS, apply: true, applyEnv: true });
  assert.equal(r.code, 0, r.summary);
  assert.match(r.summary, /^RETENTION OK 6 deleted/);
  assert.equal(order.filter((x) => x === 'remove').length, 6);
  assert.equal(order.findIndex((x) => x.startsWith('put') && x.endsWith('plan.json')) < order.indexOf('remove'), true);
  assert.equal(order[order.length - 1].endsWith('result.json') || order.slice(-3).some((x) => x.endsWith('result.json')), true);
  assert.ok(d.drive.items.filter((i) => i.gone).every((i) => R.classify(i, { folderId: FOLDER, now: NOW }).ageDays >= 60));
  assert.equal(d.drive.items.filter((i) => !i.gone).every((i) => R.classify(i, { folderId: FOLDER, now: NOW }).ageDays < 60), true);
  assert.equal(d.drive.calls.filter((c) => c[0] === 'trash').length, 0);
  assert.equal(d.pings.at(-1).kind, 'success');
  const audit = await w.r2.list(R.AUDIT_PREFIX);
  assert.equal(audit.length, 2);
  // Second run the same day: nothing left to remove.
  const again = await R.runRetention(rdeps(w, { drive: d.drive }), { ...OPTS, apply: true, applyEnv: true });
  assert.match(again.summary, /^RETENTION OK 0 deleted/);
});

test('trash mode (Content manager): 38 days, moves to trash, never deletes permanently, leaves trashed copies to Google', async () => {
  const w = world({ start: '2027-01-20' });
  const d = rdeps(w);
  const r = await R.runRetention(d, { ...OPTS, mode: 'trash', retentionDays: 38, apply: true, applyEnv: true });
  assert.equal(r.code, 0, r.summary);
  assert.equal(d.drive.calls.filter((c) => c[0] === 'remove').length, 0);
  assert.ok(d.drive.calls.filter((c) => c[0] === 'trash').length > 0);
  const again = await R.runRetention(rdeps(w, { drive: d.drive }), { ...OPTS, mode: 'trash', retentionDays: 38 });
  assert.ok(again.manifest.decisions.filter((x) => x.where === 'trash').every((x) => x.decision === 'leave-in-trash'));
});

test('delete mode also purges recognized copies already in the trash once past retention; unknown trash blocks', async () => {
  const w = world();
  const old = w.items.filter((i) => i.name.includes('20261230'));
  old.forEach((i) => { i.trashed = true; });
  const d = rdeps(w);
  const r = await R.runRetention(d, { ...OPTS, apply: true, applyEnv: true });
  assert.equal(r.code, 0, r.summary);
  assert.ok(old.every((i) => i.gone));
  const w2 = world();
  w2.items.push({ ...item('X1', 'holiday-photo.jpg', '', Buffer.from('x'), Date.parse('2027-01-05T00:00:00Z')), trashed: true });
  const d2 = rdeps(w2);
  const r2 = await R.runRetention(d2, { ...OPTS, apply: true, applyEnv: true });
  assert.equal(r2.code, 1);
  assert.deepEqual(removals(d2.drive), []);
});

// ---------------------------------------------------------------- safety gates

test('an unknown file in the backup folder blocks every removal, is reported and never touched', async () => {
  const w = world();
  w.items.push(item('U1', 'customer-list.xlsx', 'x', Buffer.from('?'), Date.parse('2026-12-20T00:00:00Z')));
  const d = rdeps(w);
  const r = await R.runRetention(d, { ...OPTS, apply: true, applyEnv: true });
  assert.equal(r.code, 1);
  assert.match(r.summary, /RETENTION BLOCKED .*no unknown or invalid items/);
  assert.deepEqual(removals(d.drive), []);
  assert.equal(d.drive.calls.some((c) => c[1] === 'U1'), false);
  assert.equal(r.manifest.anomalies[0].name, 'customer-list.xlsx');
  assert.equal(d.pings.at(-1).kind, 'fail');
  assert.deepEqual(w.r2.writes.filter((k) => k.startsWith(R.AUDIT_PREFIX)), []);
});

test('invalid dates and tampered metadata block removals', async () => {
  for (const mutate of [
    (it) => { it.name = 'blobs-20270231T103000Z.cd1bak'; },
    (it) => { it.createdTime = 'not a date'; },
    (it) => { it.modifiedTime = '2027-02-20T00:00:00Z'; },
    (it) => { it.appProperties = { ...it.appProperties, sha256: 'abc' }; },
  ]) {
    const w = world();
    mutate(w.items.find((i) => i.name.startsWith('blobs-20270115')));
    const d = rdeps(w);
    const r = await R.runRetention(d, { ...OPTS, apply: true, applyEnv: true });
    assert.equal(r.code, 1, r.summary);
    assert.deepEqual(removals(d.drive), []);
  }
});

test('verification failures of the newest copies block removals', async () => {
  const scenarios = {
    'stale newest blob': (w) => { w.items = w.items.filter((i) => !(i.name.startsWith('blobs-20270301') || i.name.startsWith('blobs-20270228'))); },
    'newest pg not in a manifest': (w) => { w.items = w.items.filter((i) => !i.name.startsWith('manifest-20270301')); },
    'Drive bytes differ': (w) => { w.items.find((i) => i.name.startsWith('pg-20270301')).content = Buffer.from('corrupted'); },
    'R2 copy missing': (w) => { const k = w.items.find((i) => i.name.startsWith('blobs-20270301')).appProperties.cd1Key; w.r2.map.delete(k); },
    'R2 copy differs': (w) => { const k = w.items.find((i) => i.name.startsWith('pg-20270301')).appProperties.cd1Key; w.r2.map.set(k, { buf: Buffer.from('other'), generation: 'g' }); },
  };
  for (const [name, mutate] of Object.entries(scenarios)) {
    const w = world();
    mutate(w);
    const d = rdeps(w);
    const r = await R.runRetention(d, { ...OPTS, apply: true, applyEnv: true });
    assert.equal(r.code, 1, `${name}: ${r.summary}`);
    assert.deepEqual(removals(d.drive), [], name);
  }
  const w = world();
  const d = rdeps(w, { verifyFile: async (comp) => (comp === 'pg' ? 'wrong passphrase or tampered' : true) });
  const r = await R.runRetention(d, { ...OPTS, apply: true, applyEnv: true });
  assert.match(r.summary, /pg: decrypt \+ verify: verify failed \(wrong passphrase or tampered\)/);
  assert.deepEqual(removals(d.drive), []);
});

test('too few complete days left, too many removals, or not exactly one backup folder: nothing removed', async () => {
  const days = [];
  for (let t = Date.parse('2027-02-20T00:00:00Z'); t < Date.parse('2027-03-01T00:00:00Z'); t += 86400000) days.push(new Date(t).toISOString().slice(0, 10));
  const sparse = world({ start: '2026-12-30', end: '2027-03-01', skipPg: [...days, ...['2027-01', '2027-02'].flatMap((m) => Array.from({ length: 28 }, (_, i) => `${m}-${String(i + 1).padStart(2, '0')}`))] });
  const d1 = rdeps(sparse);
  const r1 = await R.runRetention(d1, { ...OPTS, apply: true, applyEnv: true });
  assert.match(r1.summary, /complete days kept/);
  assert.deepEqual(removals(d1.drive), []);

  // Mass-removal guard: most recognized copies due at once (here: everything newer was never written).
  const big = world({ start: '2026-12-01', end: '2027-01-10' });
  const d2 = rdeps(big);
  const r2 = await R.runRetention(d2, { ...OPTS, apply: true, applyEnv: true });
  assert.match(r2.summary, /removals are a minority of the copies: 93 due of 123 recognized/);
  assert.deepEqual(removals(d2.drive), []);

  for (const folders of [[], [{ id: 'A' }, { id: 'B' }]]) {
    const w = world();
    const d = rdeps(w, { drive: fakeDrive(w.items, { folders }) });
    const r = await R.runRetention(d, { ...OPTS, apply: true, applyEnv: true });
    assert.equal(r.code, 1);
    assert.match(r.summary, /exactly one backup folder/);
  }
});

test('a manifest is kept while it lists an object that is kept', async () => {
  const w = world();
  const oldManifest = w.items.find((i) => i.name.startsWith('manifest-20261230'));
  const kept = w.items.find((i) => i.name.startsWith('blobs-20270115'));
  const doc = JSON.parse(oldManifest.content);
  doc.objects.push({ component: 'blob', key: kept.appProperties.cd1Key, sha256: kept.appProperties.sha256 });
  oldManifest.content = Buffer.from(JSON.stringify(doc));
  oldManifest.appProperties.sha256 = sha(oldManifest.content); oldManifest.sha256Checksum = oldManifest.appProperties.sha256;
  const r = await R.runRetention(rdeps(w), OPTS);
  const dec = r.manifest.decisions.find((x) => x.name === oldManifest.name);
  assert.equal(dec.decision, 'keep');
  assert.match(dec.reason, /lists 1 object\(s\) that are kept/);
});

// ---------------------------------------------------------------- concurrency

test('never during the backup or verify windows, never while the backup lease is held, never two retention runs', async () => {
  for (const at of ['2027-03-01T11:00:00Z' /* Mon 06:00 ET */, '2027-02-28T13:15:00Z' /* Sun 08:15 ET */]) {
    const w = world();
    const d = rdeps(w, { now: new Date(at) });
    const r = await R.runRetention(d, { ...OPTS, apply: true, applyEnv: true });
    assert.match(r.summary, /^RETENTION SKIPPED .*window/);
    assert.deepEqual(d.drive.calls, []);
    assert.equal(d.pings.at(-1).kind, 'log');
  }
  const w = world();
  await w.r2.put(R.BACKUP_LOCK_KEY, Buffer.from(JSON.stringify({ owner: 'backup', expiresAt: '2027-03-01T20:00:00Z' })));
  const d = rdeps(w);
  const r = await R.runRetention(d, { ...OPTS, apply: true, applyEnv: true });
  assert.match(r.summary, /^RETENTION SKIPPED backup lease held/);
  assert.deepEqual(d.drive.calls, []);
  // An expired backup lease does not block.
  w.r2.map.set(R.BACKUP_LOCK_KEY, { buf: Buffer.from(JSON.stringify({ owner: 'backup', expiresAt: '2027-03-01T01:00:00Z' })), generation: 'x' });
  await w.r2.put(R.RETENTION_LOCK_KEY, Buffer.from(JSON.stringify({ owner: 'other', expiresAt: '2027-03-01T19:00:00Z' })));
  const d2 = rdeps(w);
  const r2 = await R.runRetention(d2, { ...OPTS, apply: true, applyEnv: true });
  assert.match(r2.summary, /^RETENTION SKIPPED another retention run holds the lease/);
  assert.deepEqual(removals(d2.drive), []);
});

test('the backup job never touches the retention lease and retention never holds the backup lease', async () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'cloud-backup', 'lib', 'drive-retention.js'), 'utf8');
  assert.match(src, /deps\.lease\(RETENTION_LOCK_KEY\)/);
  assert.doesNotMatch(src, /deps\.lease\(BACKUP_LOCK_KEY\)/);
  const runner = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'cloud-backup', 'runner.js'), 'utf8');
  assert.doesNotMatch(runner.slice(0, runner.indexOf('function retentionDeps')), /retention\.lock/);
});

// ---------------------------------------------------------------- interruption

test('an interrupted apply resumes safely: the next run reports it and finishes; already-gone files are fine', async () => {
  const w = world();
  const drive = fakeDrive(w.items, { failRemoveAfter: 2 });
  const r1 = await R.runRetention(rdeps(w, { drive }), { ...OPTS, apply: true, applyEnv: true });
  assert.equal(r1.code, 1);
  assert.match(r1.summary, /RETENTION FAIL .*synthetic interruption/);
  assert.equal(w.items.filter((i) => i.gone).length, 2);
  const audit = await w.r2.list(R.AUDIT_PREFIX);
  assert.equal(audit.filter((k) => k.endsWith('-plan.json')).length, 1);
  assert.equal(audit.filter((k) => k.endsWith('-result.json')).length, 0);
  const drive2 = fakeDrive(w.items);
  const r2 = await R.runRetention(rdeps(w, { drive: drive2 }), { ...OPTS, apply: true, applyEnv: true });
  assert.equal(r2.code, 0, r2.summary);
  assert.match(r2.manifest.gates.find((g) => g.gate === 'previous runs completed').detail, /interrupted earlier/);
  assert.equal(w.items.filter((i) => i.gone).length, 6);
});

test('a file changed between plan and removal is skipped (fresh metadata re-checked before each removal)', async () => {
  const w = world();
  const drive = fakeDrive(w.items);
  const meta = drive.meta.bind(drive);
  drive.meta = async (id) => {
    const m = await meta(id);
    if (m && m.name.startsWith('blobs-20261230')) m.appProperties = { ...m.appProperties, sha256: 'e'.repeat(64) }, m.sha256Checksum = 'e'.repeat(64);
    if (m && m.name.startsWith('pg-20261230')) return null;
    return m;
  };
  const r = await R.runRetention(rdeps(w, { drive }), { ...OPTS, apply: true, applyEnv: true });
  assert.equal(r.code, 0, r.summary);
  assert.equal(r.manifest.removed.find((x) => x.name.startsWith('blobs-20261230')).outcome, 'skipped-changed');
  assert.equal(r.manifest.removed.find((x) => x.name.startsWith('pg-20261230')).outcome, 'already-gone');
  assert.equal(w.items.find((i) => i.name.startsWith('blobs-20261230')).gone, undefined);
});

test('alert levels: warn one day past retention, critical about 3 days before the limit', () => {
  assert.deepEqual(R.alertLevels({ mode: 'delete', retentionDays: 60 }), { warn: 61, critical: 67, deadline: 70, trashCritical: 69 });
  assert.deepEqual(R.alertLevels({ mode: 'trash', retentionDays: 38 }), { warn: 39, critical: 40, deadline: 40, trashCritical: 69 });
});

test('a backlog is drained 12 per run, oldest first, with a WARN while copies are past retention', async () => {
  const w = world({ start: '2026-12-25' }); // 7 days due = 21 files at 2027-03-01
  const d = rdeps(w);
  const r = await R.runRetention(d, { ...OPTS, apply: true, applyEnv: true });
  assert.equal(r.code, 0, r.summary);
  assert.match(r.summary, /^RETENTION OK 12 deleted.*; WARN 6 copies past retention \(7\.69 d left\)/);
  assert.equal(d.pings.at(-1).kind, 'fail');
  const gone = w.items.filter((i) => i.gone).map((i) => i.name).sort();
  assert.ok(gone.every((n) => /20261225|20261226|20261227|20261228/.test(n)));
  assert.equal(r.manifest.counts.deferred, 9);
  // Next day: the rest goes, the alert clears.
  const next = new Date(NOW.getTime() + 86400000);
  const w2 = { items: w.items, r2: w.r2 };
  const day2 = world({ start: '2027-03-02', end: '2027-03-02' });
  for (const it of day2.items) { it.id = `N${it.id}`; w2.items.push(it); }
  for (const [k, v] of day2.r2.map) w2.r2.map.set(k, v);
  const r2 = await R.runRetention(rdeps(w2, { now: next, drive: fakeDrive(w2.items) }), { ...OPTS, apply: true, applyEnv: true });
  assert.match(r2.summary, /^RETENTION OK 12 deleted, \d+ kept$/);
});

test('critical alert fails the run even in dry run; blocked runs still report it', async () => {
  const w = world({ start: '2026-12-21' }); // oldest 70.3 d
  const r = await R.runRetention(rdeps(w), { ...OPTS, maxDelete: 50 });
  assert.equal(r.code, 1);
  assert.match(r.summary, /CRITICAL \d+ copies within 3 days of the limit/);
  w.items.push(item('U9', 'stray.bin', 'x', Buffer.from('?'), Date.parse('2027-01-05T00:00:00Z')));
  const b = await R.runRetention(rdeps(w), { ...OPTS, apply: true, applyEnv: true });
  assert.match(b.summary, /RETENTION BLOCKED .*CRITICAL/);
});

test('backup watchdog: the daily backup fails the retention heartbeat when the oldest Drive copy is too old', async () => {
  const pings = [];
  const drive = { name: 'drive', list: async () => ['blob/2026/12/blobs-20261215T103001Z.cd1bak', 'pg/2027/02/pg-20270210T111101Z.cd1pg'] };
  const base = { destinations: [drive], now: () => NOW, log: () => {}, fetchImpl: async (url, init) => { pings.push({ url, body: init.body }); return { ok: true }; } };
  assert.equal(await Runner.retentionWatch({ ...base, env: {} }), null);
  const age = await Runner.retentionWatch({ ...base, env: { CD1_DRIVE_OLDEST_ALERT_DAYS: '63', CD1_HEARTBEAT_RETENTION_URL: 'https://hb.invalid/ret' } });
  assert.equal(age, 76.3);
  assert.equal(pings[0].url, 'https://hb.invalid/ret/fail');
  assert.match(pings[0].body, /RETENTION WATCH oldest Drive copy 76.3 d \(alert at 63 d\)/);
  const broken = await Runner.retentionWatch({ ...base, destinations: [{ name: 'drive', list: async () => { throw new Error('HTTP 500'); } }], env: { CD1_DRIVE_OLDEST_ALERT_DAYS: '63' } });
  assert.equal(broken, null);
});

test('read-only inventory: never trashes or removes, reports counts, R2 left unchecked', async () => {
  const { inventory } = require('../scripts/cloud-backup/drive-inventory');
  const w = world();
  const drive = fakeDrive(w.items);
  drive.trash = drive.remove = async () => { throw new Error('must not be called'); };
  const r = await inventory({ drive, mode: 'delete', days: 60, now: NOW });
  assert.equal(r.code, 0, r.summary);
  assert.match(r.summary, /^INVENTORY 186 recognized, 0 anomalies, 0 in trash, 6 due now, oldest 2026-12-30/);
  assert.deepEqual(removals(drive), []);
  assert.ok(r.manifest.gates.filter((g) => /R2/.test(g.gate)).every((g) => g.ok === null));
  assert.deepEqual(r.manifest.counts.filesPerDay, { min: 3, max: 3, mean: 3 });
});

test('the run manifest carries no personal data: names, ids, sizes, ages and short digests only', async () => {
  const r = await R.runRetention(rdeps(world()), OPTS);
  const allowed = new Set(['where', 'id', 'name', 'component', 'madeAt', 'ageDays', 'sha256', 'bytes', 'decision', 'reason']);
  for (const d of r.manifest.decisions) for (const k of Object.keys(d)) assert.ok(allowed.has(k), k);
  assert.ok(r.manifest.decisions.every((d) => d.sha256.length === 12));
});

// ---------------------------------------------------------------- runner and Drive client wiring

test('runner job: missing configuration, apply without alerting and --out inside the repository are refused', async () => {
  const env = { CD1_DRIVE_SHARED_ID: '0ABCdefGHIjklMNOpq', CD1_DRIVE_RETENTION: 'cd1-drive-retention@p.iam.gserviceaccount.com' };
  assert.equal((await Runner.JOBS['drive-retention']({ env }, [])).code, 2);
  const w = world();
  const retention = rdeps(w);
  const full = { ...env, CD1_R2_CREDENTIALS: '{}', CD1_DRIVE_RETENTION_MODE: 'delete', CD1_DRIVE_RETENTION_DAYS: '60' };
  assert.equal((await Runner.JOBS['drive-retention']({ env: full, retention }, ['--apply'])).code, 2);
  const dry = await Runner.JOBS['drive-retention']({ env: full, retention }, []);
  assert.equal(dry.code, 0, dry.summary);
  assert.match(dry.summary, /DRY-RUN OK/);
  const inside = await Runner.JOBS['drive-retention']({ env: full, retention: rdeps(w) }, ['--out', path.join(__dirname, 'x.json')]);
  assert.equal(inside.code, 2);
  const bad = await Runner.JOBS['drive-retention']({ env: { ...full, CD1_DRIVE_RETENTION_MODE: 'trash' }, retention: rdeps(w) }, []);
  assert.equal(bad.code, 2);
  assert.match(bad.summary, /trash keeps files 30 more days/);
});

function res(status, body) {
  return { status, ok: status >= 200 && status < 300, headers: { get: () => null }, json: async () => body, arrayBuffer: async () => Buffer.from('') };
}

test('Drive client: retention primitives stay inside the Shared Drive and treat 404 as already gone', async () => {
  const calls = [];
  const replies = [res(200, { files: [] }), res(204, null), res(404, null), res(200, { id: 'a' })];
  const drive = driveClient({ sharedDriveId: '0ABCdefGHIjklMNOpq', token: async () => 't', fetchImpl: async (url, init = {}) => { calls.push({ url, init }); return replies.shift(); } });
  await drive.inventory("FOLD'1", { trashed: true });
  assert.match(decodeURIComponent(calls[0].url), /'FOLD\\'1' in parents and trashed=true/);
  assert.match(calls[0].url, /corpora=drive&driveId=0ABCdefGHIjklMNOpq/);
  assert.match(decodeURIComponent(calls[0].url), /files\(id,name,mimeType,parents,trashed,appProperties,sha256Checksum,size,createdTime,modifiedTime\)/);
  assert.equal(await drive.remove('a'), true);
  assert.equal(calls[1].init.method, 'DELETE');
  assert.match(calls[1].url, /\/files\/a\?supportsAllDrives=true$/);
  assert.equal(await drive.remove('gone'), false);
  assert.equal(await drive.trash('a'), true);
  assert.equal(calls[3].init.body, '{"trashed":true}');
  assert.equal(typeof drive.prune, 'undefined');
});

test('backup image: every local module the copied scripts require is copied too', () => {
  const root = path.join(__dirname, '..');
  const docker = fs.readFileSync(path.join(root, 'scripts', 'cloud-backup', 'Dockerfile'), 'utf8');
  const copied = new Set();
  for (const line of docker.split(/\r?\n/).filter((l) => l.startsWith('COPY '))) {
    const parts = line.slice(5).trim().split(/\s+/);
    const dest = parts.pop();
    for (const src of parts) {
      const abs = path.join(root, src);
      if (fs.statSync(abs).isDirectory()) for (const f of fs.readdirSync(abs)) copied.add(path.join(src, f).replace(/\\/g, '/'));
      else copied.add(src.replace(/\\/g, '/'));
      void dest;
    }
  }
  for (const file of [...copied].filter((f) => f.endsWith('.js'))) {
    const src = fs.readFileSync(path.join(root, file), 'utf8');
    for (const m of src.matchAll(/require\('(\.[^']+)'\)/g)) {
      let target = path.relative(root, path.resolve(path.dirname(path.join(root, file)), m[1])).replace(/\\/g, '/');
      if (!target.endsWith('.js')) target += '.js';
      // Optional by design: restore-click-id-scrub (lazy, blob restore only; the image never restores) and
      // trusted-site-origin (inside try/catch in runtime-isolation.js; absent = no baked context).
      const lazy = /restore-click-id-scrub|trusted-site-origin/.test(target);
      if (!lazy) assert.ok(copied.has(target), `${file} requires ${target}, which the image does not copy`);
    }
  }
});
