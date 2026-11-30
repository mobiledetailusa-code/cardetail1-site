'use strict';

/**
 * Test isolation: tests must never reach production storage.
 *
 * Background (confirmed 2026-11-29): 21 test files call require('dotenv/config')
 * and one reads DATABASE_URL straight from .env. In a checkout whose .env holds
 * the production NETLIFY_SITE_ID / NETLIFY_AUTH_TOKEN and the remote Prisma
 * DATABASE_URL, a local `npm test` handed production credentials to the test
 * process. Draft keys on the fixed test date 2099-06-16 found in the production
 * slot index (created 2026-08-24/25) are the residue of exactly that.
 *
 * Guarantees, inside a test process (node --test child, or the preload flag):
 *   - Netlify Blobs: explicit-credential and context stores are refused unless
 *     the site is the explicitly allowed NON-production staging site.
 *     The production site id is refused unconditionally.
 *   - Postgres: only a verified disposable database (loopback host, database
 *     name marked ci/test) is accepted; anything else is refused.
 * Outside a test process every function here is a no-op.
 */

const PRODUCTION_SITE_ID = 'd7e5f77c-1f0b-4209-a9df-3d6aae380dd0';
const STAGING_OPT_IN_ENV = 'CD1_TEST_ALLOW_NETLIFY_SITE';
const LOOPBACK = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

function inTestProcess(env = process.env) {
  return !!(env && (env.NODE_TEST_CONTEXT || env.CD1_TEST_ISOLATION === '1'));
}

function isolationError(code) {
  const err = new Error(code);
  err.code = code;
  err.testIsolation = true;
  return err;
}

/** The only non-production site a test may reach, by explicit opt-in. */
function allowedTestSite(env = process.env) {
  const site = String((env && env[STAGING_OPT_IN_ENV]) || '').trim();
  return site && site !== PRODUCTION_SITE_ID ? site : '';
}

/**
 * Called before any Blobs store is built. `siteID` is the explicit site the
 * store would use ('' when it would rely on the ambient context).
 */
function assertBlobsAccessAllowed({ siteID = '' } = {}, env = process.env) {
  if (!inTestProcess(env)) return;
  const site = String(siteID || '').trim();
  if (site === PRODUCTION_SITE_ID) throw isolationError('test_isolation_production_storage_refused');
  if (!site) {
    if (String((env && env.NETLIFY_BLOBS_CONTEXT) || '').trim()) {
      throw isolationError('test_isolation_ambient_blobs_context_refused');
    }
    return; // no credentials at all: @netlify/blobs itself fails closed
  }
  if (site !== allowedTestSite(env)) throw isolationError('test_isolation_unapproved_storage_refused');
}

/** Disposable = postgres(ql)://, loopback host, database name marked ci/test. */
function disposableDatabase(url) {
  const raw = String(url || '').trim();
  if (!raw) return { ok: false, reason: 'missing' };
  let u;
  try { u = new URL(raw); } catch { return { ok: false, reason: 'unparseable' }; }
  if (!/^postgres(ql)?:$/.test(u.protocol)) return { ok: false, reason: 'not_direct_postgres' };
  const host = u.hostname.toLowerCase();
  // Unroutable stubs used by unit tests can never hold data.
  if (/\.(invalid|test|example)$/.test(host) || (host && !host.includes('.') && !host.includes(':') && !LOOPBACK.has(host))) {
    return { ok: true, stub: true };
  }
  if (!LOOPBACK.has(host)) return { ok: false, reason: 'not_loopback' };
  const db = decodeURIComponent(u.pathname.replace(/^\//, ''));
  if (!/(^|[_-])(ci|test|tests)([_-]|$)/i.test(db)) return { ok: false, reason: 'database_not_marked_disposable' };
  return { ok: true };
}

function assertDatabaseAllowed(url, env = process.env) {
  if (!inTestProcess(env)) return;
  const check = disposableDatabase(url);
  if (!check.ok) throw isolationError(`test_isolation_database_refused:${check.reason}`);
}

/** Netlify API / Blobs hosts a test must not call (fetch guard in the preload). */
function blockedTestUrl(url, env = process.env) {
  let u;
  try { u = new URL(String(url)); } catch { return false; }
  const text = u.toString();
  if (text.includes(PRODUCTION_SITE_ID)) return 'production_site';
  const host = u.hostname.toLowerCase();
  const netlify = host === 'netlify.com' || host.endsWith('.netlify.com') || host.endsWith('.netlify.app')
    || host === 'cardetail1.com' || host.endsWith('.cardetail1.com');
  const prisma = host.endsWith('.prisma.io') || host.endsWith('.prisma-data.net');
  if (prisma) return 'remote_database';
  if (!netlify) return false;
  const site = allowedTestSite(env);
  if (site && text.includes(site)) return false;
  return 'netlify_or_production_host';
}

module.exports = {
  PRODUCTION_SITE_ID,
  STAGING_OPT_IN_ENV,
  inTestProcess,
  allowedTestSite,
  assertBlobsAccessAllowed,
  disposableDatabase,
  assertDatabaseAllowed,
  blockedTestUrl,
};
