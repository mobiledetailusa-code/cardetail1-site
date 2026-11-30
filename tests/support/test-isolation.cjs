'use strict';

/**
 * Preload for every test process (package.json `test`, CI test steps):
 *   node --require ./tests/support/test-isolation.cjs --test ...
 * The test runner passes --require on to every test-file child process.
 *
 * 1. Marks the process as a test process (CD1_TEST_ISOLATION=1), which turns on
 *    the in-code guards in netlify/lib/test-isolation.js.
 * 2. Neutralizes dotenv: `require('dotenv/config')` in tests reads a path that
 *    does not exist, so a developer .env can never inject credentials.
 * 3. Removes Netlify credentials and context from the environment.
 * 4. Keeps DATABASE_URL / DIRECT_URL only when they name a verified disposable
 *    database (loopback, ci/test name); otherwise removes them (PG tests skip).
 * 5. Blocks fetch to Netlify / production / remote Prisma hosts.
 * Values are never printed.
 */

const path = require('path');
const Isolation = require(path.join(__dirname, '..', '..', 'netlify', 'lib', 'test-isolation.js'));

process.env.CD1_TEST_ISOLATION = '1';
process.env.DOTENV_CONFIG_PATH = path.join(__dirname, 'no-dotenv-in-tests.env');

const CREDENTIAL_KEYS = [
  'NETLIFY_AUTH_TOKEN', 'NETLIFY_API_TOKEN', 'NETLIFY_SITE_ID', 'SITE_ID',
  'NETLIFY_BLOBS_CONTEXT', 'NETLIFY_PURGE_API_TOKEN', 'PRODUCTION_DATABASE_URL',
];
const removed = [];
for (const key of CREDENTIAL_KEYS) {
  if (process.env[key] !== undefined) {
    // An explicitly allowed non-production staging site id is kept.
    if (key === 'NETLIFY_SITE_ID' && process.env[key] === Isolation.allowedTestSite()) continue;
    delete process.env[key];
    removed.push(key);
  }
}
for (const key of ['DATABASE_URL', 'DIRECT_URL']) {
  if (process.env[key] === undefined) continue;
  const check = Isolation.disposableDatabase(process.env[key]);
  if (!check.ok) {
    delete process.env[key];
    removed.push(`${key}(${check.reason})`);
  }
}
if (removed.length && !process.env.NODE_TEST_CONTEXT) {
  console.warn(`[test-isolation] removed from test environment: ${removed.join(', ')}`);
}

if (typeof globalThis.fetch === 'function' && !globalThis.fetch.__cd1TestIsolation) {
  const original = globalThis.fetch;
  const guarded = function guardedFetch(input, init) {
    const url = typeof input === 'string' ? input : (input && (input.url || input.href)) || String(input);
    const blocked = Isolation.blockedTestUrl(url);
    if (blocked) {
      const err = new Error(`test_isolation_network_refused:${blocked}`);
      err.code = 'test_isolation_network_refused';
      return Promise.reject(err);
    }
    return original.call(this, input, init);
  };
  guarded.__cd1TestIsolation = true;
  globalThis.fetch = guarded;
}
