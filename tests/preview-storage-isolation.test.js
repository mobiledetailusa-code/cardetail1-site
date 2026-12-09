'use strict';

// Storage-layer isolation for deploy-preview / branch-deploy.
// Blob stores are site-wide and DATABASE_URL may be scoped to every context,
// so non-production deploys must be blocked where stores and the database
// client are opened, not only in individual handlers.

const { test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { __setBakedDeployEnvForTests } = require('../netlify/lib/trusted-site-origin');
const { guardSharedStore, databaseBlockedInContext } = require('../netlify/lib/preview-write-guard');

const ROOT = path.resolve(__dirname, '..');
const SYNTHETIC_DB_URL = 'postgresql://synthetic:synthetic@127.0.0.1:1/cd1_synthetic_test';

let envSnap;

beforeEach(() => {
  envSnap = {
    CONTEXT: process.env.CONTEXT,
    NETLIFY_CONTEXT: process.env.NETLIFY_CONTEXT,
    BRANCH: process.env.BRANCH,
    DEPLOY_URL: process.env.DEPLOY_URL,
    DATABASE_URL: process.env.DATABASE_URL,
  };
  for (const key of Object.keys(envSnap)) delete process.env[key];
});

afterEach(() => {
  for (const [key, value] of Object.entries(envSnap)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  __setBakedDeployEnvForTests(null);
  require('../netlify/lib/prisma')._resetPrismaForTests();
});

function fakeStore() {
  const calls = [];
  const data = new Map([['k', 'v']]);
  const store = {
    async get(key) { calls.push(['get', key]); return data.get(key) || null; },
    async getWithMetadata(key) { calls.push(['getWithMetadata', key]); return { data: data.get(key) || null }; },
    async list() { calls.push(['list']); return { blobs: [...data.keys()].map((key) => ({ key })) }; },
    async set(key, value) { calls.push(['set', key]); data.set(key, value); },
    async setJSON(key, value) { calls.push(['setJSON', key]); data.set(key, JSON.stringify(value)); },
    async delete(key) { calls.push(['delete', key]); data.delete(key); },
    async deleteAll() { calls.push(['deleteAll']); data.clear(); },
  };
  return { store, calls, data };
}

function stripComments(source) {
  return source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
}

function walk(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, out);
    else if (entry.name.endsWith('.js') || entry.name.endsWith('.mjs') || entry.name.endsWith('.cjs')) out.push(full);
  }
  return out;
}

for (const ctx of ['deploy-preview', 'branch-deploy']) {
  test(`${ctx}: guarded store keeps reads and rejects every write without touching storage`, async () => {
    __setBakedDeployEnvForTests({ CONTEXT: ctx });
    const { store, calls, data } = fakeStore();
    const guarded = guardSharedStore(store, 'cd1-bookings');

    assert.equal(await guarded.get('k'), 'v');
    assert.deepEqual(await guarded.list(), { blobs: [{ key: 'k' }] });
    assert.deepEqual(await guarded.getWithMetadata('k'), { data: 'v' });

    for (const method of ['set', 'setJSON', 'delete', 'deleteAll']) {
      await assert.rejects(() => guarded[method]('k', { synthetic: true }), (err) => {
        assert.equal(err.code, 'preview_writes_disabled');
        assert.equal(err.scope, 'blob:cd1-bookings');
        assert.equal(err.context, ctx);
        return true;
      });
    }
    assert.deepEqual(calls.map((c) => c[0]), ['get', 'list', 'getWithMetadata']);
    assert.equal(data.get('k'), 'v');
  });

  test(`${ctx}: the production database is never opened even when DATABASE_URL is present`, () => {
    __setBakedDeployEnvForTests({ CONTEXT: ctx });
    process.env.DATABASE_URL = SYNTHETIC_DB_URL;
    const prisma = require('../netlify/lib/prisma');
    prisma._resetPrismaForTests();
    assert.equal(databaseBlockedInContext(), true);
    assert.equal(prisma.prismaConfigured(), false);
    assert.equal(prisma.tryGetPrisma(), null);
    assert.equal(prisma.createIsolatedPrismaClient(), null);
    assert.equal(prisma.connectionMechanism(), 'unconfigured');
    assert.throws(() => prisma.getPrisma(), /DATABASE_URL is not set or Prisma unavailable/);
  });

  test(`${ctx}: db-health reports the database as not configured`, async () => {
    __setBakedDeployEnvForTests({ CONTEXT: ctx });
    process.env.DATABASE_URL = SYNTHETIC_DB_URL;
    const res = await require('../netlify/functions/db-health').handler({ httpMethod: 'GET', headers: {} });
    assert.deepEqual(JSON.parse(res.body), { configured: false, reachable: false });
  });
}

test('a live preview CONTEXT still blocks when the baked snapshot says production', async () => {
  __setBakedDeployEnvForTests({ CONTEXT: 'production' });
  process.env.CONTEXT = 'deploy-preview';
  const { store } = fakeStore();
  await assert.rejects(() => guardSharedStore(store, 's').set('k', 'x'), { code: 'preview_writes_disabled' });
  assert.equal(databaseBlockedInContext(), true);
});

for (const [label, baked] of [['production', { CONTEXT: 'production' }], ['local (no context)', {}]]) {
  test(`${label}: stores are returned untouched and the database stays configured`, async () => {
    __setBakedDeployEnvForTests(baked);
    const { store, calls } = fakeStore();
    const guarded = guardSharedStore(store, 'cd1-bookings');
    assert.equal(guarded, store);
    await guarded.setJSON('k2', { ok: true });
    await guarded.delete('k2');
    assert.deepEqual(calls.map((c) => c[0]), ['setJSON', 'delete']);

    process.env.DATABASE_URL = SYNTHETIC_DB_URL;
    const prisma = require('../netlify/lib/prisma');
    assert.equal(databaseBlockedInContext(), false);
    assert.equal(prisma.prismaConfigured(), true);
  });
}

test('guarded-blobs wraps every store opened through it, by name or options', async () => {
  const blobsPath = require.resolve('@netlify/blobs');
  const guardedPath = require.resolve('../netlify/lib/guarded-blobs');
  const savedBlobs = require.cache[blobsPath];
  const savedGuarded = require.cache[guardedPath];
  const opened = [];
  require.cache[blobsPath] = {
    id: blobsPath,
    filename: blobsPath,
    loaded: true,
    exports: { getStore: (arg) => { opened.push(arg); return fakeStore().store; } },
  };
  delete require.cache[guardedPath];
  try {
    const { getStore } = require('../netlify/lib/guarded-blobs');
    __setBakedDeployEnvForTests({ CONTEXT: 'deploy-preview' });
    await assert.rejects(() => getStore('cd1-bookings').setJSON('k', {}), { scope: 'blob:cd1-bookings' });
    await assert.rejects(() => getStore({ name: 'cd1-slot-index', consistency: 'strong' }).set('k', 'x'), { scope: 'blob:cd1-slot-index' });
    assert.equal(await getStore('cd1-bookings').get('k'), 'v');

    __setBakedDeployEnvForTests({ CONTEXT: 'production' });
    await getStore('cd1-bookings').set('k', 'x');
    assert.equal(opened.length, 4);
  } finally {
    if (savedBlobs) require.cache[blobsPath] = savedBlobs; else delete require.cache[blobsPath];
    if (savedGuarded) require.cache[guardedPath] = savedGuarded; else delete require.cache[guardedPath];
  }
});

test('inventory: only netlify/lib/guarded-blobs.js may load @netlify/blobs', () => {
  const allowed = path.join(ROOT, 'netlify', 'lib', 'guarded-blobs.js');
  const offenders = [];
  for (const file of walk(path.join(ROOT, 'netlify'))) {
    if (file === allowed) continue;
    if (file.endsWith('deploy-runtime-env.generated.js')) continue;
    const src = stripComments(fs.readFileSync(file, 'utf8'));
    if (/(require|import)\s*\(\s*['"]@netlify\/blobs['"]\s*\)|from\s+['"]@netlify\/blobs['"]/.test(src)) {
      offenders.push(path.relative(ROOT, file).replace(/\\/g, '/'));
    }
  }
  assert.deepEqual(offenders, []);
});

test('inventory: the Prisma client is built only through the guarded chokepoint', () => {
  const allowed = path.join(ROOT, 'netlify', 'lib', 'prisma.js');
  const offenders = [];
  for (const file of walk(path.join(ROOT, 'netlify'))) {
    if (file === allowed) continue;
    const src = stripComments(fs.readFileSync(file, 'utf8'));
    if (/new\s+PrismaClient\s*\(/.test(src)) offenders.push(path.relative(ROOT, file).replace(/\\/g, '/'));
  }
  assert.deepEqual(offenders, []);
  const prismaSrc = fs.readFileSync(allowed, 'utf8');
  assert.match(prismaSrc, /function buildPrismaClient\(url\) \{\s*\n\s*if \(sharedContextBlocksDatabase\(\)\) throw/);
});
