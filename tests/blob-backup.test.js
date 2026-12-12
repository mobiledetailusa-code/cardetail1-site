'use strict';

// Restore drill with synthetic data only: in-memory stores, no network, no credentials.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');
const Core = require('../scripts/lib/blob-backup-core');
const { PRODUCTION_SITE_ID, insideRepo } = require('../scripts/blob-backup');

const PASS = 'synthetic-drill-passphrase-0001';

function memoryStore() {
  const map = new Map();
  return {
    map,
    async *list() {
      const keys = [...map.keys()];
      for (let i = 0; i < keys.length; i += 2) yield { blobs: keys.slice(i, i + 2).map((key) => ({ key, etag: 'e' })), directories: [] };
    },
    async getWithMetadata(key) {
      const v = map.get(key);
      return v ? { data: v.data.buffer.slice(v.data.byteOffset, v.data.byteOffset + v.data.length), etag: 'e', metadata: v.metadata } : null;
    },
    async getMetadata(key) { const v = map.get(key); return v ? { etag: 'e', metadata: v.metadata } : null; },
    async set(key, value, opts = {}) {
      if (opts.onlyIfNew && map.has(key)) return { modified: false };
      map.set(key, { data: Buffer.from(value), metadata: opts.metadata || {} });
      return { modified: true, etag: 'e2' };
    },
  };
}

function registry() {
  const stores = new Map();
  return { stores, storeFor: (n) => { if (!stores.has(n)) stores.set(n, memoryStore()); return stores.get(n); } };
}

async function seed(reg) {
  const bookings = reg.storeFor('cd1-bookings');
  await bookings.set('appt_SYNTH_1', Buffer.from(JSON.stringify({ id: 'appt_SYNTH_1', name: 'Test Customer', phone: '+15550000001' })), { metadata: { v: 1 } });
  await bookings.set('appt_SYNTH_2', Buffer.from(JSON.stringify({ id: 'appt_SYNTH_2' })));
  await bookings.set('appt_SYNTH_3', Buffer.from('{}'));
  await reg.storeFor('revenue-leads').set('crm/index/lead_SYNTH', Buffer.from('{"leadId":"lead_SYNTH"}'), { metadata: { kind: 'lead' } });
  await reg.storeFor('cd1-gallery-images').set('img/synthetic.bin', crypto.randomBytes(300));
}

const STORES = ['cd1-bookings', 'revenue-leads', 'cd1-gallery-images'];

test('export -> encrypt -> decrypt -> verify -> restore into empty stores is byte-identical', async () => {
  const src = registry();
  await seed(src);
  const { entries, manifest } = await Core.collect({ storeFor: src.storeFor, stores: STORES });
  assert.equal(manifest.stores['cd1-bookings'].keys, 3);
  const file = Core.encrypt({ entries, manifest, passphrase: PASS, source: 'synthetic' });
  assert.ok(!file.includes(Buffer.from('Test Customer')), 'plaintext PII must not appear in the file');
  const back = Core.decrypt(file, PASS);
  assert.deepEqual(Core.verify(back), []);

  const dst = registry();
  const report = await Core.restore({ entries: back.entries, storeFor: dst.storeFor, dryRun: false });
  for (const name of STORES) {
    assert.equal(report[name].written, src.stores.get(name).map.size);
    for (const [k, v] of src.stores.get(name).map) {
      const got = dst.stores.get(name).map.get(k);
      assert.ok(got.data.equals(v.data), `${name}/${k} bytes`);
      assert.deepEqual(got.metadata, v.metadata);
    }
  }
});

test('dry run writes nothing; missing-only never overwrites; overwrite does; rename targets a drill store', async () => {
  const src = registry();
  await seed(src);
  const { entries } = await Core.collect({ storeFor: src.storeFor, stores: ['cd1-bookings'] });

  const dst = registry();
  const dry = await Core.restore({ entries, storeFor: dst.storeFor });
  assert.equal(dry['cd1-bookings'].written, 3);
  assert.equal(dst.stores.get('cd1-bookings').map.size, 0);

  await dst.storeFor('cd1-bookings').set('appt_SYNTH_1', Buffer.from('NEWER'));
  const safe = await Core.restore({ entries, storeFor: dst.storeFor, dryRun: false });
  assert.equal(safe['cd1-bookings'].skippedExisting, 1);
  assert.equal(dst.stores.get('cd1-bookings').map.get('appt_SYNTH_1').data.toString(), 'NEWER');

  await Core.restore({ entries, storeFor: dst.storeFor, dryRun: false, mode: 'overwrite' });
  assert.notEqual(dst.stores.get('cd1-bookings').map.get('appt_SYNTH_1').data.toString(), 'NEWER');

  const renamed = await Core.restore({ entries, storeFor: dst.storeFor, dryRun: false, rename: (n) => `${n}-drill` });
  assert.equal(renamed['cd1-bookings'].target, 'cd1-bookings-drill');
  assert.equal(dst.stores.get('cd1-bookings-drill').map.size, 3);
});

test('wrong passphrase, tampered body and tampered header are rejected', async () => {
  const src = registry();
  await seed(src);
  const file = Core.encrypt({ ...(await Core.collect({ storeFor: src.storeFor, stores: ['cd1-bookings'] })), passphrase: PASS });
  assert.throws(() => Core.decrypt(file, 'another-passphrase-of-length'), /decryption failed/);
  const body = Buffer.from(file); body[body.length - 20] ^= 1;
  assert.throws(() => Core.decrypt(body, PASS), /decryption failed/);
  const hdr = Buffer.from(file.toString('latin1').replace('"source":"unknown"', '"source":"unknowX"'), 'latin1');
  assert.throws(() => Core.decrypt(hdr, PASS), /decryption failed/);
  assert.throws(() => Core.encrypt({ entries: {}, manifest: { stores: {} }, passphrase: 'short' }), /at least/);
});

test('verify detects a corrupted value inside a decrypted payload', async () => {
  const src = registry();
  await seed(src);
  const { entries, manifest } = await Core.collect({ storeFor: src.storeFor, stores: ['cd1-bookings'] });
  entries['cd1-bookings'][0].d = Buffer.from('corrupt').toString('base64');
  assert.ok(Core.verify({ entries, manifest }).length > 0);
});

test('missing-only is a conditional write: a key created after the existence check is not overwritten', async () => {
  const src = registry();
  await seed(src);
  const { entries } = await Core.collect({ storeFor: src.storeFor, stores: ['cd1-bookings'] });
  const dst = registry();
  const t = dst.storeFor('cd1-bookings');
  t.getMetadata = async () => null; // simulate the race: looks absent, then a live write lands
  await t.set('appt_SYNTH_2', Buffer.from('LIVE'));
  const r = await Core.restore({ entries, storeFor: dst.storeFor, dryRun: false });
  assert.equal(t.map.get('appt_SYNTH_2').data.toString(), 'LIVE');
  assert.equal(r['cd1-bookings'].skippedExisting, 1);
  assert.equal(r['cd1-bookings'].written, 2);
});

test('size cap, hostile KDF parameters, site store classification', async () => {
  const src = registry();
  await seed(src);
  await assert.rejects(Core.collect({ storeFor: src.storeFor, stores: STORES, maxBytes: 10 }), /split it with --stores/);
  const file = Core.encrypt({ ...(await Core.collect({ storeFor: src.storeFor, stores: ['cd1-bookings'] })), passphrase: PASS });
  const { header, bodyStart } = Core.readHeader(file);
  header.kdf.N = 2 ** 30;
  const h = Buffer.from(JSON.stringify(header));
  const len = Buffer.alloc(4); len.writeUInt32BE(h.length, 0);
  const hostile = Buffer.concat([file.subarray(0, 8), len, h, file.subarray(bodyStart)]);
  assert.throws(() => Core.decrypt(hostile, PASS), /unsupported key-derivation/);
  const c = Core.classifySiteStores(['cd1-bookings', 'legacy-store', 'deploy:abc']);
  assert.deepEqual(c.unclassified, ['legacy-store']);
  assert.ok(c.absentFromSite.includes('revenue-leads'));
});

test('store selection: tiers resolve, ephemeral stores are refused', () => {
  assert.ok(Core.resolveStores('critical').includes('revenue-leads'));
  assert.ok(Core.resolveStores(undefined).includes('cd1-appointment-access-tokens'));
  assert.ok(!Core.resolveStores(undefined).includes('cd1-gallery-images'));
  assert.throws(() => Core.resolveStores('ephemeral'), /never exported/);
  assert.throws(() => Core.resolveStores('cd1-admin-sessions'), /ephemeral/);
});

test('every Blob store named in netlify/ is classified in a tier', () => {
  const names = new Set();
  const walk = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) { if (e.name !== 'node_modules') walk(p); continue; }
      if (!/\.(c?js|mjs)$/.test(e.name)) continue;
      const src = fs.readFileSync(p, 'utf8');
      for (const m of src.matchAll(/['"]((?:cd1|revenue)-[a-z0-9-]+)['"]/g)) {
        if (/getStore|STORE|store|Store/.test(src)) names.add(m[1]);
      }
    }
  };
  walk(path.join(__dirname, '..', 'netlify'));
  const known = new Set(Object.values(Core.STORE_TIERS).flat());
  assert.ok(names.has('cd1-bookings'), 'scanner sanity');
  // Only names actually used as a store name matter (not e.g. CSS classes or event names).
  const unclassified = [...names].filter((n) => !known.has(n) && storeNameUsed(n));
  assert.deepEqual(unclassified, [], `classify these stores in scripts/lib/blob-backup-core.js STORE_TIERS: ${unclassified}`);
});

function storeNameUsed(name) {
  const re = new RegExp(`(getStore\\(\\s*['"]${name}['"]|(STORE[A-Z_]*|storeName|name)\\s*[:=]\\s*['"]${name}['"])`);
  const hit = (dir) => fs.readdirSync(dir, { withFileTypes: true }).some((e) => {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) return e.name !== 'node_modules' && hit(p);
    return /\.(c?js|mjs)$/.test(e.name) && re.test(fs.readFileSync(p, 'utf8'));
  });
  return hit(path.join(__dirname, '..', 'netlify'));
}

test('CLI guards: output inside repo refused; production restore refused without approvals (no network)', () => {
  assert.equal(insideRepo(path.join(__dirname, 'x.cd1bak')), true);
  assert.equal(insideRepo(path.join(os.tmpdir(), 'x.cd1bak')), false);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cd1-drill-'));
  const file = path.join(dir, 'synthetic.cd1bak');
  fs.writeFileSync(file, Core.encrypt({ entries: { 'cd1-bookings': [] }, manifest: { stores: { 'cd1-bookings': { keys: 0, bytes: 0, digest: crypto.createHash('sha256').update('').digest('hex') } } }, passphrase: PASS }));
  const cli = path.join(__dirname, '..', 'scripts', 'blob-backup.js');
  const env = { ...process.env, CD1_BACKUP_PASSPHRASE: PASS, NETLIFY_AUTH_TOKEN: 'synthetic-not-a-token' };
  delete env.CD1_RESTORE_PRODUCTION_APPROVED;
  const run = (...a) => spawnSync(process.execPath, [cli, ...a], { env, encoding: 'utf8' });

  const v = run('verify', '--in', file);
  assert.equal(v.status, 0, v.stderr);
  assert.match(v.stdout, /verify: OK/);

  const r1 = run('restore', '--in', file, '--site', PRODUCTION_SITE_ID, '--apply');
  assert.equal(r1.status, 2); assert.match(r1.stderr, /--target-production/);
  const r2 = run('restore', '--in', file, '--site', PRODUCTION_SITE_ID, '--apply', '--target-production');
  assert.equal(r2.status, 2); assert.match(r2.stderr, /CD1_RESTORE_PRODUCTION_APPROVED/);
  const e1 = run('export', '--site', PRODUCTION_SITE_ID, '--out', path.join(dir, 'p.cd1bak'));
  assert.equal(e1.status, 2); assert.match(e1.stderr, /--source-production/);
  const e2 = run('export', '--site', PRODUCTION_SITE_ID, '--out', path.join(__dirname, 'p.cd1bak'), '--source-production');
  assert.equal(e2.status, 2); assert.match(e2.stderr, /outside the repository/);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('bounded retry: transient network errors are retried, others are not', async () => {
  const sleeps = [];
  const sleep = async (ms) => { sleeps.push(ms); };
  let n = 0;
  const ok = await Core.withRetry(async () => { n += 1; if (n < 3) throw new TypeError('fetch failed'); return 'done'; }, { sleep });
  assert.equal(ok, 'done'); assert.deepEqual(sleeps, [1000, 4000]);
  await assert.rejects(Core.withRetry(async () => { throw new TypeError('fetch failed'); }, { sleep, attempts: 2 }), /fetch failed/);
  let m = 0;
  await assert.rejects(Core.withRetry(async () => { m += 1; throw new Error('decryption failed'); }, { sleep }), /decryption failed/);
  assert.equal(m, 1);
  assert.equal(Core.isTransient(Object.assign(new Error('x'), { cause: { code: 'ECONNRESET' } })), true);
});

test('collect survives a transient failure on get', async () => {
  let fails = 1;
  const store = { list: async function* () { yield { blobs: [{ key: 'a' }] }; }, getWithMetadata: async () => { if (fails-- > 0) throw new TypeError('fetch failed'); return { data: Buffer.from('v'), metadata: {} }; } };
  const { manifest } = await Core.collect({ storeFor: () => store, stores: ['s'], retry: (fn) => Core.withRetry(fn, { sleep: async () => {} }) });
  assert.equal(manifest.stores.s.keys, 1);
});
