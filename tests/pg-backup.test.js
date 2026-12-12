'use strict';

// Synthetic only: no pg tools, no network. The end-to-end pg_dump/pg_restore drill is in runbooks.md §6.4.
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const Core = require('../scripts/lib/blob-backup-core');
const { isLoopbackUrl, tocSummary, pgEnv } = require('../scripts/pg-backup');

const PASS = 'synthetic-drill-passphrase-0001';

test('opaque file round trip; kind and digest are enforced', () => {
  const data = crypto.randomBytes(4096);
  const file = Core.encryptFile({ data, passphrase: PASS, kind: 'pg_dump', source: 'synthetic' });
  const out = Core.decryptFile(file, PASS, 'pg_dump');
  assert.ok(out.data.equals(data));
  assert.equal(out.header.kind, 'pg_dump');
  assert.throws(() => Core.decryptFile(file, PASS, 'other_kind'), /expected a other_kind/);
  assert.throws(() => Core.decrypt(file, PASS), /not a Blob backup/);
  assert.throws(() => Core.decryptFile(file, 'another-passphrase-of-length', 'pg_dump'), /decryption failed/);
  const bad = Buffer.from(file); bad[bad.length - 20] ^= 1;
  assert.throws(() => Core.decryptFile(bad, PASS, 'pg_dump'), /decryption failed/);
});

test('restore-test target must be loopback', () => {
  assert.equal(isLoopbackUrl('postgresql://u@localhost:55433/x'), true);
  assert.equal(isLoopbackUrl('postgres://u@127.0.0.1/x'), true);
  assert.equal(isLoopbackUrl('postgres://u@db.prisma.io:5432/x'), false);
  assert.equal(isLoopbackUrl('not a url'), false);
});

test('connection goes to PG* env vars, decoded, never to argv', () => {
  const e = pgEnv('postgres://us%40er:p%23ss@db.example.test:6543/app?sslmode=require');
  assert.deepEqual(e, { PGHOST: 'db.example.test', PGPORT: '6543', PGUSER: 'us@er', PGDATABASE: 'app', PGPASSWORD: 'p#ss', PGSSLMODE: 'require' });
  assert.equal(pgEnv('postgresql://u@localhost/x').PGPORT, '5432');
});

test('TOC summary counts object types without names', () => {
  const list = [
    ';', '; Archive created at 2026-12-10',
    '215; 1259 16385 TABLE public bookings drill',
    '3330; 0 16385 TABLE DATA public bookings drill',
    '3331; 0 16390 TABLE DATA public ledger drill',
    '3180; 2606 16392 FK CONSTRAINT public ledger ledger_booking_fkey drill',
  ].join('\n');
  assert.deepEqual(tocSummary(list), { TABLE: 1, 'TABLE DATA': 2, 'FK CONSTRAINT': 1 });
});

const { checkIdentity, tocTables, portableSql, REQUIRED_TABLES } = require('../scripts/pg-backup');
const PROD = [...REQUIRED_TABLES, ...Array.from({ length: 20 }, (_, i) => `T${i}`)];

test('identity guard accepts the production schema and rejects templates and wrong targets', () => {
  assert.equal(checkIdentity(PROD, { migrations: 10 }).ok, true);
  const tpl = checkIdentity(['Post', 'User', '_prisma_migrations'], { migrations: 1 });
  assert.equal(tpl.ok, false); assert.match(tpl.reason, /template database/);
  assert.match(checkIdentity(['a', 'b']).reason, /only 2 tables/);
  assert.match(checkIdentity(PROD.filter((t) => t !== 'BookingRecord')).reason, /missing required tables: BookingRecord/);
  assert.match(checkIdentity(PROD, { migrations: 0 }).reason, /no applied Prisma migrations/);
  assert.equal(checkIdentity(['x', 'y'], { rules: { required: ['x'], min: 2 } }).ok, true);
});

test('TOC table names and portable SQL', () => {
  const list = ['3456; 0 16390 TABLE DATA public BookingRecord postgres', '3457; 0 16400 TABLE DATA public "_prisma_migrations" postgres', '12; 1259 16390 TABLE public BookingRecord postgres'].join('\n');
  assert.deepEqual(tocTables(list), ['BookingRecord', '_prisma_migrations']);
  const sql = portableSql('SET transaction_timeout = 0;\nCREATE EXTENSION IF NOT EXISTS prisma_postgres;\nCREATE EXTENSION IF NOT EXISTS pg_stat_statements;\nSET lock_timeout = 0;');
  assert.equal(sql, 'SET lock_timeout = 0;');
});

test('pg header meta is optional (older backups stay readable)', () => {
  const data = Buffer.from('x');
  const withMeta = Core.decryptFile(Core.encryptFile({ data, passphrase: PASS, kind: 'pg_dump', meta: { tables: 36 } }), PASS, 'pg_dump');
  assert.equal(withMeta.header.meta.tables, 36);
  assert.equal(Core.decryptFile(Core.encryptFile({ data, passphrase: PASS, kind: 'pg_dump' }), PASS, 'pg_dump').header.meta, undefined);
});

test('pin check: a staging clone with another system identifier is rejected', () => {
  const { checkPin } = require('../scripts/pg-backup');
  assert.deepEqual(checkPin('111', {}), { ok: true, pinned: false });
  assert.match(checkPin('111', { CD1_PG_REQUIRE_PIN: '1' }).reason, /not pinned/);
  assert.equal(checkPin('111', { CD1_PG_EXPECT_SYSID: '111', CD1_PG_REQUIRE_PIN: '1' }).ok, true);
  assert.match(checkPin('222', { CD1_PG_EXPECT_SYSID: '111' }).reason, /not the pinned production database/);
});

test('psql output lines are CRLF-safe', () => {
  const { lines } = require('../scripts/pg-backup');
  assert.deepEqual(lines('Booking.amountCents\r\nLedgerEntry.amount\r\n'), ['Booking.amountCents', 'LedgerEntry.amount']);
});
