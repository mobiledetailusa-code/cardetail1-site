'use strict';

/**
 * Tests can never reach production storage.
 * Regression for the confirmed historical defect: dotenv-loaded production
 * Netlify credentials made local test runs write to the production slot index.
 * No credential values are used or printed: every id/token here is fake,
 * except the production site id, which is public and only ever refused.
 */

const { describe, it, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const Isolation = require('../netlify/lib/test-isolation');

const ROOT = path.join(__dirname, '..');
const PRELOAD = path.join(__dirname, 'support', 'test-isolation.cjs');
const PROD = Isolation.PRODUCTION_SITE_ID;
const STAGING = '982e6338-4a4a-432e-855b-db532b994391';
const FAKE_TOKEN = 'fake-token-for-isolation-test';

function runChild(code, env, { preload = true, cwd = ROOT } = {}) {
  const clean = { ...process.env };
  delete clean.NODE_TEST_CONTEXT;
  delete clean.CD1_TEST_ISOLATION;
  delete clean.NODE_OPTIONS;
  delete clean.DOTENV_CONFIG_PATH;
  delete clean.DATABASE_URL;
  delete clean.DIRECT_URL;
  const args = preload ? ['--require', PRELOAD, '-e', code] : ['-e', code];
  const r = spawnSync(process.execPath, args, { cwd, env: { ...clean, ...env }, encoding: 'utf8', timeout: 30000 });
  return { out: String(r.stdout || '').trim(), err: String(r.stderr || ''), status: r.status };
}

const saved = {};
function setEnv(vars) {
  for (const [k, v] of Object.entries(vars)) {
    if (!(k in saved)) saved[k] = process.env[k];
    if (v === undefined) delete process.env[k]; else process.env[k] = v;
  }
}
afterEach(() => {
  for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  for (const k of Object.keys(saved)) delete saved[k];
});

describe('the test runner always runs with the isolation preload', () => {
  it('this process is a guarded test process', () => {
    assert.equal(Isolation.inTestProcess(), true);
    assert.equal(process.env.CD1_TEST_ISOLATION, '1', 'npm test / CI must pass --require ./tests/support/test-isolation.cjs');
    assert.equal(globalThis.fetch.__cd1TestIsolation, true);
    for (const k of ['NETLIFY_AUTH_TOKEN', 'NETLIFY_BLOBS_CONTEXT']) assert.equal(process.env[k], undefined, k);
  });

  it('package.json test script and every CI node --test step load the preload', () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
    assert.match(pkg.scripts.test, /--require \.\/tests\/support\/test-isolation\.cjs --test /);
    const wf = fs.readFileSync(path.join(ROOT, '.github', 'workflows', 'integration.yml'), 'utf8');
    const bare = wf.split(/\r?\n/).filter((l) => /\bnode --test\b/.test(l) && !/test-isolation\.cjs/.test(l));
    assert.deepEqual(bare, [], 'a CI step runs node --test without the isolation preload');
    assert.match(wf, /run: npm test/);
  });
});

describe('preload: production credentials never become test credentials', () => {
  it('removes Netlify credentials, context and non-disposable database URLs', () => {
    const r = runChild(
      "console.log(JSON.stringify(['NETLIFY_AUTH_TOKEN','NETLIFY_SITE_ID','NETLIFY_BLOBS_CONTEXT','SITE_ID','DATABASE_URL','DIRECT_URL','PRODUCTION_DATABASE_URL'].map(k=>[k,process.env[k]===undefined])))",
      {
        NETLIFY_AUTH_TOKEN: FAKE_TOKEN,
        NETLIFY_SITE_ID: PROD,
        SITE_ID: PROD,
        NETLIFY_BLOBS_CONTEXT: 'e30=',
        DATABASE_URL: 'prisma+postgres://accelerate.prisma-data.net/?api_key=fake',
        DIRECT_URL: 'postgres://user:pw@db.prisma.io:5432/postgres',
        PRODUCTION_DATABASE_URL: 'postgres://user:pw@db.prisma.io:5432/postgres',
      },
    );
    assert.equal(r.status, 0, r.err);
    for (const [k, gone] of JSON.parse(r.out)) assert.equal(gone, true, `${k} survived`);
    assert.doesNotMatch(r.err, new RegExp(FAKE_TOKEN), 'values are never printed');
  });

  it('keeps a verified disposable PostgreSQL database', () => {
    const url = 'postgresql://cardetail1_ci:x@127.0.0.1:5432/cardetail1_ci?schema=public';
    const r = runChild("console.log(process.env.DATABASE_URL ? 'kept' : 'removed')", { DATABASE_URL: url });
    assert.equal(r.out, 'kept');
  });

  it('neutralizes dotenv: a .env with production credentials is never loaded', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cd1-iso-'));
    try {
      fs.writeFileSync(path.join(dir, '.env'), `NETLIFY_AUTH_TOKEN=${FAKE_TOKEN}\nNETLIFY_SITE_ID=${PROD}\nDATABASE_URL=postgres://u:p@db.prisma.io:5432/postgres\n`);
      const code = `require(${JSON.stringify(require.resolve('dotenv/config'))});console.log([process.env.NETLIFY_AUTH_TOKEN,process.env.NETLIFY_SITE_ID,process.env.DATABASE_URL].every(v=>v===undefined)?'clean':'LOADED')`;
      assert.equal(runChild(code, {}, { cwd: dir }).out, 'clean');
      // Control: without the preload the same .env would be loaded.
      assert.equal(runChild(code, {}, { cwd: dir, preload: false }).out, 'LOADED');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('blocks network calls to Netlify, the production site and remote Prisma hosts', () => {
    const code = `(async()=>{const out=[];for(const u of ['https://api.netlify.com/api/v1/blobs/${PROD}/cd1-slot-index/x','https://${PROD}.example.org/x','https://edge.netlify.app/x','https://cardetail1.com/.netlify/functions/x','https://accelerate.prisma-data.net/x']){try{await fetch(u);out.push('reached')}catch(e){out.push(e.code)}}console.log(JSON.stringify(out))})()`;
    const r = runChild(code, {});
    assert.deepEqual(JSON.parse(r.out), Array(5).fill('test_isolation_network_refused'));
  });
});

describe('in-code guards (even without the preload, inside node --test)', () => {
  it('Blobs: production site refused; unapproved site refused; ambient context refused', () => {
    assert.throws(() => Isolation.assertBlobsAccessAllowed({ siteID: PROD }), /test_isolation_production_storage_refused/);
    assert.throws(() => Isolation.assertBlobsAccessAllowed({ siteID: STAGING }), /test_isolation_unapproved_storage_refused/);
    assert.throws(() => Isolation.assertBlobsAccessAllowed({}, { CD1_TEST_ISOLATION: '1', NETLIFY_BLOBS_CONTEXT: 'e30=' }), /ambient_blobs_context/);
    assert.doesNotThrow(() => Isolation.assertBlobsAccessAllowed({}, { CD1_TEST_ISOLATION: '1' }));
  });

  it('Blobs: only an explicitly allowed NON-production site passes; production can never be allowed', () => {
    assert.doesNotThrow(() => Isolation.assertBlobsAccessAllowed({ siteID: STAGING }, { CD1_TEST_ISOLATION: '1', [Isolation.STAGING_OPT_IN_ENV]: STAGING }));
    assert.throws(() => Isolation.assertBlobsAccessAllowed({ siteID: PROD }, { CD1_TEST_ISOLATION: '1', [Isolation.STAGING_OPT_IN_ENV]: PROD }), /production_storage_refused/);
    assert.equal(Isolation.allowedTestSite({ [Isolation.STAGING_OPT_IN_ENV]: PROD }), '');
  });

  it('tech-security.blobsStore with production credentials throws before building a store', async () => {
    setEnv({ NETLIFY_SITE_ID: PROD, NETLIFY_AUTH_TOKEN: FAKE_TOKEN });
    const { blobsStore } = require('../netlify/lib/tech-security');
    await assert.rejects(() => blobsStore('cd1-slot-index'), /test_isolation_production_storage_refused/);
  });

  it('capacity-engine strong index store with production credentials throws', async () => {
    setEnv({ NETLIFY_SITE_ID: PROD, NETLIFY_AUTH_TOKEN: FAKE_TOKEN });
    const CE = require('../netlify/lib/capacity-engine');
    CE.setCapacityStoreOverride(null);
    await assert.rejects(() => CE.strongIndexStore(), /test_isolation_production_storage_refused/);
  });

  it('missing configuration fails closed: no credentials → no store (never a production fallback)', async () => {
    setEnv({ NETLIFY_SITE_ID: undefined, NETLIFY_AUTH_TOKEN: undefined, NETLIFY_BLOBS_CONTEXT: undefined });
    const { blobsStore } = require('../netlify/lib/tech-security');
    let store = null;
    let failed = false;
    try { store = await blobsStore('cd1-slot-index'); await store.list({ prefix: 'x' }); } catch { failed = true; }
    assert.equal(failed, true, 'an unconfigured test store must not answer');
  });

  it('Prisma: a remote database is refused; stubs and verified disposable databases are allowed', () => {
    const prisma = require('../netlify/lib/prisma');
    setEnv({ DATABASE_URL: 'postgres://u:p@db.prisma.io:5432/postgres' });
    prisma._resetPrismaForTests();
    assert.equal(prisma.tryGetPrisma(), null);
    assert.throws(() => prisma.getPrisma());
    prisma._resetPrismaForTests();
    for (const [url, ok] of [
      ['prisma+postgres://accelerate.prisma-data.net/?api_key=x', false],
      ['postgres://u:p@203.0.113.9:5432/cardetail1_ci', false],
      ['postgres://u:p@127.0.0.1:5432/postgres', false],
      ['postgres://u:p@127.0.0.1:55432/cardetail1_ci', true],
      ['postgres://stub/stub', true],
      ['postgres://example.invalid:5432/db', true],
    ]) assert.equal(Isolation.disposableDatabase(url).ok, ok, url);
  });

  it('outside a test process every guard is a no-op (production unaffected)', () => {
    const code = `const I=require(${JSON.stringify(path.join(ROOT, 'netlify', 'lib', 'test-isolation.js'))});I.assertBlobsAccessAllowed({siteID:'${PROD}'});I.assertDatabaseAllowed('postgres://u:p@db.prisma.io/postgres');console.log(I.inTestProcess()?'guarded':'noop')`;
    assert.equal(runChild(code, {}, { preload: false }).out, 'noop');
  });
});
