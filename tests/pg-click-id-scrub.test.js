'use strict';

/**
 * Postgres restore guard (A7b item 10): restored BookingRecord payloads never expose click IDs.
 * Pure checks always run. The parity/rollback checks run only when CD1_PG_SCRUB_TEST_DATABASE_URL names a
 * local disposable database (…_ci or …test); they create and drop their own tables there.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const Scrub = require('../scripts/lib/pg-click-id-scrub');
const { scrubValue } = require('../scripts/lib/restore-click-id-scrub');
const Pg = require('../scripts/pg-backup');

const ROOT = path.join(__dirname, '..');
const TEST_URL = String(process.env.CD1_PG_SCRUB_TEST_DATABASE_URL || '').trim();
const localDisposable = /^postgres(ql)?:\/\/[^@/]*@(localhost|127\.0\.0\.1):\d+\/[a-z0-9_]*(_ci|test)[a-z0-9_]*(\?.*)?$/.test(TEST_URL);
const skip = localDisposable ? false : 'needs a local disposable PostgreSQL database (CD1_PG_SCRUB_TEST_DATABASE_URL)';
const AT = new Date('2027-02-01T12:00:00.000Z');

test('restore script order: restore SQL, then the scrub, then the check, one psql transaction', () => {
  const sql = Scrub.restoreScript('-- RESTORE BODY', AT);
  const iRestore = sql.indexOf('-- RESTORE BODY');
  const iScrub = sql.indexOf('UPDATE public."BookingRecord"');
  const iCheck = sql.indexOf('DO $chk$');
  assert.ok(iRestore === 0 && iRestore < iScrub && iScrub < iCheck);
  assert.match(sql, /RAISE EXCEPTION 'cd1: click IDs still present after the restore scrub/);
  assert.match(sql, /clickIdsPurgeReason', 'restored_from_backup'/);
  assert.match(sql, /'2027-02-01T12:00:00.000Z'/);
  assert.throws(() => Scrub.scrubSql('not a date'), /scrub time invalid/);
  assert.deepEqual(Scrub.CLICK_ID_KEYS, require('../scripts/lib/restore-click-id-scrub').CLICK_ID_KEYS);
});

test('pg-backup restore-test loads, scrubs and checks in a single transaction; scrub-click-ids is approval-bound', () => {
  const src = fs.readFileSync(path.join(ROOT, 'scripts', 'pg-backup.js'), 'utf8');
  assert.match(src, /\['-q', '-v', 'ON_ERROR_STOP=1', '--single-transaction'\], Scrub\.restoreScript\(sql, new Date\(\)\), target\)/);
  assert.doesNotMatch(src, /run\('psql', \['-q', '-v', 'ON_ERROR_STOP=1'\], sql, target\)/);
  assert.match(src, /if \(clickIds !== 0\) fail\('click IDs present after the restore scrub', 3\)/);
  assert.match(src, /this is the pinned production database: scrub-click-ids runs only on a restored copy/);
  const a = Pg.scrubToken({ systemId: '7' }, { PGHOST: 'h', PGDATABASE: 'restored' });
  assert.equal(a, Pg.scrubToken({ systemId: '7' }, { PGHOST: 'h', PGDATABASE: 'restored' }));
  assert.notEqual(a, Pg.scrubToken({ systemId: '7' }, { PGHOST: 'h', PGDATABASE: 'other' }));
  assert.match(a, /^[0-9a-f]{12}$/);
  const r = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'pg-backup.js'), 'scrub-click-ids'], { env: { PATH: process.env.PATH }, encoding: 'utf8' });
  assert.equal(r.status, 2);
  assert.match(r.stderr, /set CD1_PG_SCRUB_URL to the RESTORED database/);
});

// ------------------------------------------------------------------ disposable database

function psqlBin() {
  const dirs = [process.env.CD1_PG_BIN, 'C:\\Program Files\\PostgreSQL\\17\\bin', 'C:\\Program Files\\PostgreSQL\\16\\bin'].filter(Boolean);
  for (const d of dirs) { const p = path.join(d, process.platform === 'win32' ? 'psql.exe' : 'psql'); if (fs.existsSync(p)) return p; }
  return 'psql';
}
function psql(sql, { single = false } = {}) {
  const args = ['-X', '-q', '-tA', '-v', 'ON_ERROR_STOP=1', ...(single ? ['--single-transaction'] : []), TEST_URL];
  return spawnSync(psqlBin(), args, { input: sql, encoding: 'utf8' });
}
const q = (sql) => { const r = psql(sql); assert.equal(r.status, 0, r.stderr); return r.stdout.trim(); };

const FIXTURES = {
  topAndTouches: { adAttribution: { gclid: 'G-TOP', utm_source: 'google', utm_medium: 'cpc', utm_campaign: 'hudson', attributionClass: 'click_id', clickSeenAt: '2027-01-10T00:00:00Z', capturedAt: '2027-01-10T00:00:00Z',
    firstTouch: { gclid: 'G-FIRST', utm_source: 'google' }, lastTouch: { gbraid: 'B-LAST', utm_source: 'google', utm_medium: 'cpc', utm_campaign: 'hudson', landing_page: '/hudson' } }, name: 'kept as is', total: 12900 },
  clickOnly: { adAttribution: { wbraid: 'W1', attributionClass: 'click_id', lastTouch: { wbraid: 'W1' } } },
  firstTouchOnly: { adAttribution: { utm_source: 'newsletter', firstTouch: { gclid: 'G-OLD' }, lastTouch: null } },
  landingOnlyTouch: { adAttribution: { gclid: 'G2', utm_campaign: 'top-level', lastTouch: { gclid: 'G2', landing_page: '/' } } },
  topLevelTags: { adAttribution: { gclid: 'G3', utm_medium: 'cpc', lastTouch: { gclid: 'G3' } } },
  noClick: { adAttribution: { utm_source: 'google', gclid: null, attributionClass: 'utm', lastTouch: { utm_source: 'google', gclid: '' } } },
  noAttribution: { service: 'interior' },
  attributionNotObject: { adAttribution: 'G-STRING' },
};

test('SQL scrub = JS scrubValue on every fixture (disposable PostgreSQL)', { skip }, () => {
  q('DROP TABLE IF EXISTS public."BookingRecord", public."AuditEvent"; CREATE TABLE public."BookingRecord" (id text PRIMARY KEY, payload jsonb NOT NULL); CREATE TABLE public."AuditEvent" (id text PRIMARY KEY, detail jsonb);');
  try {
    const lit = (o) => `'${JSON.stringify(o).replace(/'/g, "''")}'::jsonb`;
    q(Object.entries(FIXTURES).map(([id, p]) => `INSERT INTO public."BookingRecord" VALUES ('${id}', ${lit(p)});`).join('\n'));
    const before = Number(q(Scrub.countSql()).split('\n').pop());
    assert.equal(before, 5);
    const r = psql(`${Scrub.scrubSql(AT)}\n${Scrub.checkSql()}`, { single: true });
    assert.equal(r.status, 0, r.stderr);
    for (const [id, p] of Object.entries(FIXTURES)) {
      const got = JSON.parse(q(`SELECT payload::text FROM public."BookingRecord" WHERE id = '${id}'`));
      const js = scrubValue(Buffer.from(JSON.stringify(p)), { now: AT });
      assert.deepEqual(got, js ? JSON.parse(js.toString()) : p, id);
    }
    assert.equal(Number(q(Scrub.countSql()).split('\n').pop()), 0);
  } finally {
    q('DROP TABLE IF EXISTS public."BookingRecord", public."AuditEvent";');
  }
});

test('a click ID left anywhere rolls the whole restore back: nothing becomes visible (disposable PostgreSQL)', { skip }, () => {
  q('DROP TABLE IF EXISTS public."BookingRecord", public."AuditEvent";');
  try {
    const restore = `CREATE TABLE public."BookingRecord" (id text PRIMARY KEY, payload jsonb NOT NULL);
CREATE TABLE public."AuditEvent" (id text PRIMARY KEY, detail jsonb);
INSERT INTO public."BookingRecord" VALUES ('b1', '{"adAttribution":{"gclid":"G-RESTORED"}}');
INSERT INTO public."AuditEvent" VALUES ('a1', '{"snapshot":{"gclid":"G-IN-AUDIT"}}');`;
    const r = psql(Scrub.restoreScript(restore, AT), { single: true });
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /click IDs still present after the restore scrub: AuditEvent\.detail=1/);
    assert.equal(q("SELECT count(*) FROM information_schema.tables WHERE table_schema = 'public' AND table_name IN ('BookingRecord', 'AuditEvent')"), '0');
    // Without the stray audit copy the same restore commits, already scrubbed.
    const ok = psql(Scrub.restoreScript(restore.replace(/INSERT INTO public."AuditEvent"[^\n]+/, ''), AT), { single: true });
    assert.equal(ok.status, 0, ok.stderr);
    const row = JSON.parse(q(`SELECT payload::text FROM public."BookingRecord" WHERE id = 'b1'`));
    assert.equal(row.adAttribution.gclid, null);
    assert.equal(row.adAttribution.clickIdsPurgeReason, 'restored_from_backup');
  } finally {
    q('DROP TABLE IF EXISTS public."BookingRecord", public."AuditEvent";');
  }
});
