'use strict';
// A private PostgreSQL schema with its own copies of the outbox tables, for suites that run the
// outbox worker against a real database. processSmsOutbox drains every claimable row, so on the
// shared public tables a suite claims (and races with) rows that suites running in parallel
// create and delete: an update then hits a row that is already gone (Prisma P2025), or a run
// processes more rows than the suite enqueued. Each suite gets its own schema instead.

const { createIsolatedPrismaClient, poolOptions } = require('../../netlify/lib/prisma');
const { assertDatabaseAllowed } = require('../../netlify/lib/test-isolation');

function ddl(schema) {
  const q = (t) => `"${schema}"."${t}"`;
  return [
    `CREATE SCHEMA "${schema}"`,
    `CREATE TYPE ${q('SmsOutboxStatus')} AS ENUM ('accepted', 'sent', 'delivered', 'failed')`,
    `CREATE TYPE ${q('NotificationDeliveryStatus')} AS ENUM ('claimed', 'submitting', 'accepted', 'ambiguous', 'failed_retryable', 'failed_permanent', 'suppressed')`,
    `CREATE TABLE ${q('SmsOutbox')} (LIKE public."SmsOutbox" INCLUDING DEFAULTS INCLUDING CONSTRAINTS)`,
    `ALTER TABLE ${q('SmsOutbox')} ALTER COLUMN "status" DROP DEFAULT,
      ALTER COLUMN "status" TYPE ${q('SmsOutboxStatus')} USING "status"::text::${q('SmsOutboxStatus')},
      ALTER COLUMN "status" SET DEFAULT 'accepted',
      ADD PRIMARY KEY ("id"), ADD UNIQUE ("idempotencyKey"), ADD UNIQUE ("providerMessageSid"), ADD UNIQUE ("submitAttemptId")`,
    `CREATE TABLE ${q('NotificationDelivery')} (LIKE public."NotificationDelivery" INCLUDING DEFAULTS INCLUDING CONSTRAINTS)`,
    `ALTER TABLE ${q('NotificationDelivery')} ALTER COLUMN "status" DROP DEFAULT,
      ALTER COLUMN "status" TYPE ${q('NotificationDeliveryStatus')} USING "status"::text::${q('NotificationDeliveryStatus')},
      ALTER COLUMN "status" SET DEFAULT 'claimed',
      ADD PRIMARY KEY ("id"), ADD UNIQUE ("idempotencyKey"), ADD UNIQUE ("providerIdempotencyKey")`,
    `CREATE TABLE ${q('AuditEvent')} (LIKE public."AuditEvent" INCLUDING DEFAULTS INCLUDING CONSTRAINTS)`,
    `ALTER TABLE ${q('AuditEvent')} ADD PRIMARY KEY ("id")`,
  ];
}

/**
 * Creates the schema (on the disposable DATABASE_URL only) and returns
 * { schema, client(connectionString?, poolExtra?), drop() }. client() builds a Prisma client
 * bound to the schema the same way prisma.js does for postgres:// URLs (adapter + poolOptions).
 */
async function createPrivateOutboxSchema(schema) {
  if (!/^[a-z][a-z0-9_]{0,62}$/.test(schema)) throw new Error('private schema name must match [a-z][a-z0-9_]*');
  const owner = createIsolatedPrismaClient(); // refuses anything but a disposable database
  if (!owner) throw new Error('DATABASE_URL is not configured');
  for (const sql of ddl(schema)) await owner.$executeRawUnsafe(sql);
  const clients = [];
  return {
    schema,
    client(connectionString = process.env.DATABASE_URL, poolExtra = {}) {
      assertDatabaseAllowed(connectionString);
      const { PrismaClient } = require('@prisma/client');
      const { PrismaPg } = require('@prisma/adapter-pg');
      const c = new PrismaClient({ adapter: new PrismaPg({ connectionString, ...poolOptions(connectionString), ...poolExtra }, { schema }) });
      clients.push(c);
      return c;
    },
    async drop() {
      await Promise.all(clients.map((c) => c.$disconnect().catch(() => {})));
      try {
        await owner.$executeRawUnsafe(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      } finally {
        await owner.$disconnect();
      }
    },
  };
}

module.exports = { createPrivateOutboxSchema };
