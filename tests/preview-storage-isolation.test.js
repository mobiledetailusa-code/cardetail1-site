'use strict';

// Runtime isolation: inside the Netlify runtime, production Blobs, the
// production database and outbound network calls are available only when the
// deploy is positively identified as production. Previews, branch deploys,
// CLI drafts, `netlify dev`, missing snapshots and unknown contexts fail
// closed. All data here is synthetic; nothing touches the network.

const { test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { __setBakedDeployEnvForTests } = require('../netlify/lib/trusted-site-origin');
const isolation = require('../netlify/lib/runtime-isolation');

const ROOT = path.resolve(__dirname, '..');
const SYNTHETIC_DB_URL = 'postgresql://synthetic:synthetic@127.0.0.1:1/cd1_synthetic_test';
const RUNTIME_KEYS = ['AWS_LAMBDA_FUNCTION_NAME', 'LAMBDA_TASK_ROOT', 'NETLIFY', 'NETLIFY_DEV', 'CONTEXT', 'NETLIFY_CONTEXT', 'DATABASE_URL'];

let envSnap;

beforeEach(() => {
  envSnap = {};
  for (const key of RUNTIME_KEYS) {
    envSnap[key] = process.env[key];
    delete process.env[key];
  }
});

afterEach(() => {
  for (const [key, value] of Object.entries(envSnap)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  __setBakedDeployEnvForTests(null);
  require('../netlify/lib/prisma')._resetPrismaForTests();
});

/** Simulate a deployed Function with a given baked snapshot and live context. */
function netlifyRuntime(baked, live) {
  process.env.AWS_LAMBDA_FUNCTION_NAME = 'synthetic-fn';
  __setBakedDeployEnvForTests(baked === undefined ? {} : { CONTEXT: baked });
  if (live) process.env.CONTEXT = live;
}

function withMockedBlobs(fn) {
  const blobsPath = require.resolve('@netlify/blobs');
  const guardedPath = require.resolve('../netlify/lib/guarded-blobs');
  const savedBlobs = require.cache[blobsPath];
  const savedGuarded = require.cache[guardedPath];
  const opened = [];
  const writes = [];
  require.cache[blobsPath] = {
    id: blobsPath,
    filename: blobsPath,
    loaded: true,
    exports: {
      getStore: (arg) => {
        opened.push(arg);
        return {
          async get() { return 'v'; },
          async list() { return { blobs: [] }; },
          async set(key) { writes.push(['set', key]); },
          async setJSON(key) { writes.push(['setJSON', key]); },
          async delete(key) { writes.push(['delete', key]); },
        };
      },
    },
  };
  delete require.cache[guardedPath];
  const restore = () => {
    if (savedBlobs) require.cache[blobsPath] = savedBlobs; else delete require.cache[blobsPath];
    if (savedGuarded) require.cache[guardedPath] = savedGuarded; else delete require.cache[guardedPath];
  };
  return Promise.resolve()
    .then(() => fn(require('../netlify/lib/guarded-blobs'), { opened, writes }))
    .finally(restore);
}

// ---------------------------------------------------------------------------
// Decision matrix
// ---------------------------------------------------------------------------

const BLOCKED = [
  ['deploy-preview snapshot', 'deploy-preview', undefined, 'baked_context_deploy-preview'],
  ['branch-deploy snapshot', 'branch-deploy', undefined, 'baked_context_branch-deploy'],
  ['dev snapshot (netlify dev)', 'dev', undefined, 'baked_context_dev'],
  ['missing snapshot (committed stub / prebuilt zip)', '', undefined, 'baked_context_missing'],
  ['no snapshot at all', undefined, undefined, 'baked_context_missing'],
  ['unknown snapshot value', 'staging-ish', undefined, 'baked_context_staging-ish'],
  ['production snapshot but live deploy-preview', 'production', 'deploy-preview', 'live_context_deploy-preview'],
  ['production snapshot but live branch-deploy', 'production', 'branch-deploy', 'live_context_branch-deploy'],
];

for (const [label, baked, live, reason] of BLOCKED) {
  test(`blocked in the Netlify runtime: ${label}`, () => {
    netlifyRuntime(baked, live);
    const state = isolation.runtimeIsolationState();
    assert.equal(state.runtime, 'netlify');
    assert.equal(state.allowed, false);
    assert.equal(state.reason, reason);
    assert.throws(() => isolation.assertProductionData('synthetic'), { code: 'non_production_runtime_blocked' });
  });
}

test('netlify dev (NETLIFY_DEV) is a local runtime; it is isolated by env-context restriction instead', () => {
  process.env.NETLIFY_DEV = 'true';
  process.env.NETLIFY = 'true';
  __setBakedDeployEnvForTests({ CONTEXT: '' });
  assert.equal(isolation.runtimeIsolationState().runtime, 'local');
  assert.equal(isolation.productionDataAllowed(), true);
});

test('NETLIFY without NETLIFY_DEV still counts as the deployed runtime', () => {
  process.env.NETLIFY = 'true';
  __setBakedDeployEnvForTests({ CONTEXT: '' });
  assert.equal(isolation.runtimeIsolationState().runtime, 'netlify');
  assert.equal(isolation.productionDataAllowed(), false);
});

test('allowed: production snapshot with no live context (how Functions run on this site)', () => {
  netlifyRuntime('production');
  assert.deepEqual(isolation.runtimeIsolationState(), {
    runtime: 'netlify', bakedContext: 'production', liveContext: '', allowed: true, reason: 'production',
  });
});

test('allowed: production snapshot with live production context', () => {
  netlifyRuntime('production', 'production');
  assert.equal(isolation.productionDataAllowed(), true);
});

test('allowed: local runtime (tests, operator scripts) is gated by test-isolation instead', () => {
  __setBakedDeployEnvForTests({ CONTEXT: '' });
  assert.equal(isolation.runtimeIsolationState().runtime, 'local');
  assert.equal(isolation.productionDataAllowed(), true);
});

test('the release snapshot generator bakes CONTEXT from the build environment', () => {
  const gen = require('../scripts/generate-deploy-runtime-env.js');
  const build = gen.buildDeployRuntimeSnapshot || (gen.__test && gen.__test.buildDeployRuntimeSnapshot);
  if (typeof build === 'function') {
    assert.equal(build({ CONTEXT: 'production', BRANCH: 'master' }).CONTEXT, 'production');
  } else {
    const src = fs.readFileSync(path.join(ROOT, 'scripts', 'generate-deploy-runtime-env.js'), 'utf8');
    assert.match(src, /'CONTEXT'/);
  }
});

// ---------------------------------------------------------------------------
// Blobs
// ---------------------------------------------------------------------------

test('blocked runtime: the real Blob store is never opened; reads, lists and writes all reject', () =>
  withMockedBlobs(async ({ getStore }, { opened, writes }) => {
    netlifyRuntime('deploy-preview');
    const byName = getStore('cd1-bookings');
    const byOptions = getStore({ name: 'cd1-slot-index', consistency: 'strong' });
    for (const [store, name] of [[byName, 'cd1-bookings'], [byOptions, 'cd1-slot-index']]) {
      for (const method of ['get', 'getWithMetadata', 'getMetadata', 'list', 'set', 'setJSON', 'delete', 'deleteAll']) {
        await assert.rejects(() => store[method]('k', 'v'), (err) => {
          assert.equal(err.code, 'non_production_runtime_blocked');
          assert.equal(err.scope, `blob:${name}`);
          assert.equal(err.reason, 'baked_context_deploy-preview');
          return true;
        });
      }
    }
    assert.equal(opened.length, 0);
    assert.equal(writes.length, 0);
    assert.equal(typeof byName.then, 'undefined', 'blocked store must not look like a promise');
  }));

test('production runtime: the real Blob store is returned untouched', () =>
  withMockedBlobs(async ({ getStore }, { opened, writes }) => {
    netlifyRuntime('production');
    const store = getStore('cd1-bookings');
    assert.equal(await store.get('k'), 'v');
    await store.setJSON('k', {});
    assert.deepEqual(opened, ['cd1-bookings']);
    assert.deepEqual(writes, [['setJSON', 'k']]);
  }));

// ---------------------------------------------------------------------------
// Postgres
// ---------------------------------------------------------------------------

for (const [label, baked, live] of [['deploy-preview', 'deploy-preview'], ['branch-deploy', 'branch-deploy'], ['missing snapshot', ''], ['dev', 'dev'], ['live preview over production snapshot', 'production', 'deploy-preview']]) {
  test(`blocked runtime (${label}): the production database is never opened even with DATABASE_URL set`, async () => {
    netlifyRuntime(baked, live);
    process.env.DATABASE_URL = SYNTHETIC_DB_URL;
    const prisma = require('../netlify/lib/prisma');
    prisma._resetPrismaForTests();
    assert.equal(prisma.prismaConfigured(), false);
    assert.equal(prisma.tryGetPrisma(), null);
    assert.equal(prisma.createIsolatedPrismaClient(), null);
    assert.equal(prisma.connectionMechanism(), 'unconfigured');
    assert.throws(() => prisma.getPrisma(), /DATABASE_URL is not set or Prisma unavailable/);
    const res = await require('../netlify/functions/db-health').handler({ httpMethod: 'GET', headers: {} });
    assert.deepEqual(JSON.parse(res.body), { configured: false, reachable: false });
  });
}

test('production runtime: the database stays configured', () => {
  netlifyRuntime('production');
  process.env.DATABASE_URL = SYNTHETIC_DB_URL;
  assert.equal(require('../netlify/lib/prisma').prismaConfigured(), true);
});

// ---------------------------------------------------------------------------
// Outbound network (email, payments, CRM, AI, maps)
// ---------------------------------------------------------------------------

test('blocked runtime: outbound fetch rejects before any request is made', async () => {
  netlifyRuntime('branch-deploy');
  const calls = [];
  const target = { fetch: async (...args) => { calls.push(args); return { ok: true }; } };
  assert.equal(isolation.installEgressGuard(process.env, target), true);
  for (const url of ['https://api.resend.com/emails', 'https://api.stripe.com/v1/payment_intents', 'https://api.hubapi.com/x', 'https://api.anthropic.com/v1/messages', 'https://maps.googleapis.com/maps/api/x']) {
    await assert.rejects(() => target.fetch(url, { method: 'POST' }), (err) => {
      assert.equal(err.code, 'non_production_runtime_blocked');
      assert.equal(err.scope, `egress:${new URL(url).host}`);
      return true;
    });
  }
  await assert.rejects(() => target.fetch(new URL('https://api.resend.com/emails')), { code: 'non_production_runtime_blocked' });
  assert.equal(calls.length, 0);
  // Loopback cannot leave the machine (local Blobs server, test doubles).
  for (const url of ['http://127.0.0.1:4310/x', 'http://localhost:8888/x', 'http://[::1]:9/x']) {
    assert.deepEqual(await target.fetch(url), { ok: true });
  }
  assert.equal(calls.length, 3);
  assert.equal(isolation.installEgressGuard(process.env, target), true, 'idempotent');
});

test('production and local runtimes: fetch is left untouched', () => {
  for (const setup of [() => netlifyRuntime('production'), () => __setBakedDeployEnvForTests({ CONTEXT: '' })]) {
    setup();
    const original = async () => ({ ok: true });
    const target = { fetch: original };
    assert.equal(isolation.installEgressGuard(process.env, target), false);
    assert.equal(target.fetch, original);
    delete process.env.AWS_LAMBDA_FUNCTION_NAME;
  }
});

test('Twilio SDK sends are gated before the client is used', () => {
  const src = fs.readFileSync(path.join(ROOT, 'netlify', 'lib', 'twilio-provider.js'), 'utf8');
  const gate = src.indexOf("assertProductionData('twilio:send')");
  const send = src.indexOf('client.messages.create(');
  assert.ok(gate > 0 && send > gate, 'assertProductionData must run before messages.create');
});

// ---------------------------------------------------------------------------
// Inventory: every access path goes through the gate
// ---------------------------------------------------------------------------

function stripComments(source) {
  return source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
}

function walk(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, out);
    else if (/\.(c|m)?(j|t)s$/.test(entry.name)) out.push(full);
  }
  return out;
}

const RUNTIME_FILES = walk(path.join(ROOT, 'netlify'));
const rel = (file) => path.relative(ROOT, file).replace(/\\/g, '/');

test('inventory: only netlify/lib/guarded-blobs.js loads @netlify/blobs (static, dynamic or ESM)', () => {
  const offenders = RUNTIME_FILES.filter((file) => rel(file) !== 'netlify/lib/guarded-blobs.js')
    .filter((file) => /(require|import)\s*\(\s*['"]@netlify\/blobs['"]\s*\)|from\s+['"]@netlify\/blobs['"]/.test(stripComments(fs.readFileSync(file, 'utf8'))))
    .map(rel);
  assert.deepEqual(offenders, []);
});

test('inventory: no alternate database client; Prisma is built only in prisma.js', () => {
  const offenders = [];
  for (const file of RUNTIME_FILES) {
    const src = stripComments(fs.readFileSync(file, 'utf8'));
    if (rel(file) !== 'netlify/lib/prisma.js' && /new\s+PrismaClient\s*\(|require\(\s*['"]@prisma\/adapter-pg['"]\s*\)/.test(src)) offenders.push(rel(file));
    if (/(require|import)\s*\(\s*['"](pg|postgres|@neondatabase\/[\w-]+|@netlify\/database|mysql2?|mongodb)['"]\s*\)|from\s+['"](pg|postgres|@netlify\/database)['"]/.test(src)) offenders.push(rel(file));
  }
  assert.deepEqual(offenders, []);
  const prismaSrc = fs.readFileSync(path.join(ROOT, 'netlify', 'lib', 'prisma.js'), 'utf8');
  assert.match(prismaSrc, /function buildPrismaClient\(url\) \{\s*\n\s*if \(sharedContextBlocksDatabase\(\)\) throw/);
  assert.match(prismaSrc, /function prismaConfigured\(\) \{\s*\n\s*if \(sharedContextBlocksDatabase\(\)\) return false;/);
});

test('inventory: no outbound client other than global fetch and the gated Twilio SDK', () => {
  const offenders = [];
  for (const file of RUNTIME_FILES) {
    const src = stripComments(fs.readFileSync(file, 'utf8'));
    if (/(require|import)\s*\(\s*['"](node:)?(https?|net|tls|http2|dgram|axios|node-fetch|undici|got|superagent|nodemailer|stripe|resend|@sendgrid\/mail|@anthropic-ai\/sdk|openai|googleapis)['"]\s*\)|from\s+['"](node:)?(https?|undici|axios|node-fetch|stripe|resend)['"]/.test(src)) offenders.push(rel(file));
    if (/require\(\s*['"]twilio['"]\s*\)/.test(src) && !['netlify/lib/twilio-provider.js', 'netlify/lib/twilio-webhook.js'].includes(rel(file))) offenders.push(rel(file));
  }
  assert.deepEqual(offenders, []);
  // twilio-webhook only validates signatures; it must never send.
  assert.doesNotMatch(stripComments(fs.readFileSync(path.join(ROOT, 'netlify', 'lib', 'twilio-webhook.js'), 'utf8')), /messages\.create|calls\.create/);
});

test('inventory: every .js Function enables the gate before loading anything else', () => {
  const LINE = "require('../lib/runtime-isolation').enforceRuntimeIsolation();";
  const dir = path.join(ROOT, 'netlify', 'functions');
  const offenders = [];
  for (const name of fs.readdirSync(dir).filter((f) => f.endsWith('.js'))) {
    const src = stripComments(fs.readFileSync(path.join(dir, name), 'utf8'));
    const gate = src.indexOf(LINE);
    const firstRequire = src.search(/\brequire\s*\(|\bimport\s*\(/);
    if (gate < 0 || firstRequire < gate) offenders.push(name);
  }
  assert.deepEqual(offenders, []);
});

test('inventory: v2 (ESM/TS) Functions touch no storage, database or network', () => {
  const dir = path.join(ROOT, 'netlify', 'functions');
  const v2 = fs.readdirSync(dir).filter((f) => /\.(mjs|mts|ts|cjs)$/.test(f));
  assert.ok(v2.length > 0);
  for (const name of v2) {
    const src = stripComments(fs.readFileSync(path.join(dir, name), 'utf8'));
    assert.doesNotMatch(src, /fetch\s*\(|@netlify\/blobs|getStore|prisma|DATABASE_URL|RESEND|twilio/i, name);
  }
});
