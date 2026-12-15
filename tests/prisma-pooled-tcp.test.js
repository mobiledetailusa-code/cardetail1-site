'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { isPooledPrismaPostgresUrl, isAccelerateUrl, poolOptions } = require('../netlify/lib/prisma');

const pooled = 'postgres://u:p@pooled.db.prisma.io:5432/postgres?sslmode=require';
const direct = 'postgres://u:p@db.prisma.io:5432/postgres?sslmode=require';
const accel = 'prisma+postgres://accelerate.prisma-data.net/?api_key=x';

test('recognises the Prisma Postgres pooled endpoint only by exact host', () => {
  assert.equal(isPooledPrismaPostgresUrl(pooled), true);
  assert.equal(isPooledPrismaPostgresUrl(pooled.replace('postgres://', 'postgresql://')), true);
  assert.equal(isPooledPrismaPostgresUrl(direct), false);
  assert.equal(isPooledPrismaPostgresUrl(accel), false);
  assert.equal(isPooledPrismaPostgresUrl('postgres://u:p@pooled.db.prisma.io.evil.test/x'), false);
  assert.equal(isPooledPrismaPostgresUrl('not a url'), false);
  assert.equal(isAccelerateUrl(pooled), false);
});

test('serverless pool stays small and bounded', () => {
  const saved = process.env.CD1_PG_POOL_MAX;
  try {
    delete process.env.CD1_PG_POOL_MAX;
    assert.deepEqual(poolOptions(pooled), { max: 3, idleTimeoutMillis: 10000, connectionTimeoutMillis: 5000 });
    assert.equal(poolOptions(direct).max, 2);
    process.env.CD1_PG_POOL_MAX = '5';
    assert.equal(poolOptions(pooled).max, 5);
    for (const bad of ['0', '11', 'abc', '-1']) {
      process.env.CD1_PG_POOL_MAX = bad;
      assert.equal(poolOptions(pooled).max, 3, `ignores ${bad}`);
    }
  } finally {
    if (saved === undefined) delete process.env.CD1_PG_POOL_MAX; else process.env.CD1_PG_POOL_MAX = saved;
  }
});
