/**
 * Prisma Client singleton — optional. Missing DATABASE_URL must never break checkout/ops.
 * Do not auto-load dotenv here (would override test env from local .env).
 * Netlify injects DATABASE_URL; local scripts/prisma-smoke.js loads dotenv explicitly.
 *
 * Prisma 7 requires either:
 * - accelerateUrl for prisma+postgres / Accelerate URLs (production pooled runtime), or
 * - a driver adapter for direct postgres:// URLs (staging / TCP).
 */

let _prisma = null;
let _initFailed = false;

function sharedContextBlocksDatabase() {
  // Only a positively identified production runtime may open the database,
  // even if DATABASE_URL is (mis)scoped to previews, branches or dev.
  return !require('./runtime-isolation').productionDataAllowed();
}

function prismaConfigured() {
  if (sharedContextBlocksDatabase()) return false;
  return !!(process.env.DATABASE_URL && String(process.env.DATABASE_URL).trim());
}

function isAccelerateUrl(url) {
  return url.startsWith('prisma+postgres://')
    || url.startsWith('prisma://')
    || url.includes('accelerate.prisma-data.net');
}

/**
 * @returns {import('@prisma/client').PrismaClient | null}
 */
function tryGetPrisma() {
  if (_prisma) return _prisma;
  if (_initFailed) return null;
  if (!prismaConfigured()) return null;
  if (process.env.PRISMA_BOOKING_MIRROR === '0' || process.env.PRISMA_BOOKING_MIRROR === 'false') {
    return null;
  }
  try {
    _prisma = buildPrismaClient(String(process.env.DATABASE_URL).trim());
    return _prisma;
  } catch (err) {
    _initFailed = true;
    // Never log the URL — message only.
    const msg = err && err.message ? String(err.message) : String(err);
    console.warn('[prisma] init_failed', msg.split('\n')[0].slice(0, 160));
    return null;
  }
}

/**
 * The one way this codebase builds a Prisma client from DATABASE_URL.
 * Throws on an unsupported scheme or (inside tests) a non-disposable database.
 */
function buildPrismaClient(url) {
  if (sharedContextBlocksDatabase()) throw new Error('preview_database_disabled');
  // Test processes accept only a verified disposable database (fail closed).
  require('./test-isolation').assertDatabaseAllowed(url);
  const { PrismaClient } = require('@prisma/client');
  if (isAccelerateUrl(url)) {
    return new PrismaClient({ accelerateUrl: url });
  }
  if (url.startsWith('postgres://') || url.startsWith('postgresql://')) {
    // Direct TCP — Prisma 7 client engine requires a driver adapter.
    const { PrismaPg } = require('@prisma/adapter-pg');
    const adapter = new PrismaPg({ connectionString: url });
    return new PrismaClient({ adapter });
  }
  // Both supported shapes are handled above; anything else is a config error
  // and must fail closed rather than be guessed at.
  throw new Error('unsupported_database_url_scheme');
}

/**
 * A second, independent client built exactly like the singleton (same URL,
 * same construction). Used only by the temporary lock diagnostic to prove
 * serialization between independent clients. Caller must $disconnect().
 */
function createIsolatedPrismaClient() {
  if (!prismaConfigured()) return null;
  return buildPrismaClient(String(process.env.DATABASE_URL).trim());
}

/** Connection mechanism without disclosing the URL. */
function connectionMechanism() {
  if (!prismaConfigured()) return 'unconfigured';
  const url = String(process.env.DATABASE_URL).trim();
  if (isAccelerateUrl(url)) return 'prisma_accelerate';
  if (url.startsWith('postgres://') || url.startsWith('postgresql://')) return 'direct_postgres';
  return 'unsupported';
}

function getPrisma() {
  const client = tryGetPrisma();
  if (!client) throw new Error('DATABASE_URL is not set or Prisma unavailable');
  return client;
}

/** Test helper */
function _resetPrismaForTests() {
  _prisma = null;
  _initFailed = false;
}

module.exports = {
  prismaConfigured,
  tryGetPrisma,
  getPrisma,
  _resetPrismaForTests,
  isAccelerateUrl,
  createIsolatedPrismaClient,
  connectionMechanism,
};
