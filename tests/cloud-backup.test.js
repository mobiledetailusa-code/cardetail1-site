'use strict';

// Cloud backup runner: synthetic only (in-memory stores, fake child processes, fake fetch). No network, no credentials.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const Storage = require('../scripts/cloud-backup/lib/storage');
const { lease, LockHeld } = require('../scripts/cloud-backup/lib/lock');
const Runner = require('../scripts/cloud-backup/runner');
const Core = require('../scripts/lib/blob-backup-core');
const { driveClient, impersonatedToken } = require('../scripts/cloud-backup/lib/drive');

function memStore(name) {
  const map = new Map();
  let gen = 0;
  const precondition = () => Object.assign(new Error('412'), { status: 412, exists: true });
  return {
    name, map, puts: 0,
    async put(key, buf, { ifAbsent = true, ifGeneration = null } = {}) {
      this.puts += 1;
      const cur = map.get(key);
      if (ifGeneration != null) { if (!cur || cur.generation !== String(ifGeneration)) throw precondition(); }
      else if (ifAbsent && cur) throw precondition();
      gen += 1;
      map.set(key, { buf: Buffer.from(buf), generation: String(gen) });
      return { key, generation: String(gen) };
    },
    async head(key) { const v = map.get(key); return v ? { generation: v.generation, size: v.buf.length } : null; },
    async get(key) { const v = map.get(key); return v ? Buffer.from(v.buf) : null; },
    async del(key, { ifGeneration } = {}) { const v = map.get(key); if (!v) return false; if (ifGeneration && v.generation !== String(ifGeneration)) throw precondition(); map.delete(key); return true; },
    async list(prefix) { return [...map.keys()].filter((k) => k.startsWith(prefix)).sort(); },
  };
}

/** Fake child process: export/dump writes a small encrypted file; verify decrypts it. Behaviour is scriptable. */
function fakeExec(plan = {}) {
  const calls = [];
  const exec = async (argv, { env }) => {
    const [script, cmd] = argv;
    const comp = script.includes('blob') ? 'blob' : 'pg';
    calls.push({ comp, cmd, env });
    const scripted = plan[`${comp}:${cmd}`];
    if (scripted && scripted.length) { const r = scripted.shift(); if (r) return r; }
    if (cmd === 'export' || cmd === 'dump') {
      const out = argv[argv.indexOf('--out') + 1];
      fs.writeFileSync(out, Core.encryptFile({ data: Buffer.from(`${comp}-synthetic`), passphrase: env.CD1_BACKUP_PASSPHRASE, kind: 'synthetic' }));
      return { code: 0, out: 'wrote' };
    }
    if (cmd === 'verify') {
      try { Core.decryptFile(fs.readFileSync(argv[argv.indexOf('--in') + 1]), env.CD1_BACKUP_PASSPHRASE, 'synthetic'); return { code: 0, out: 'verify: OK' }; } catch (e) { return { code: 1, out: `blob-backup: ${e.message}` }; }
    }
    return { code: 2, out: 'unknown' };
  };
  exec.calls = calls;
  return exec;
}

function deps(over = {}) {
  const pings = [];
  const d = {
    env: {
      CD1_BACKUP_PASSPHRASE: 'synthetic-drill-passphrase-0001', NETLIFY_AUTH_TOKEN: 'nfp_synthetic', CD1_PG_BACKUP_URL: 'postgres://u:p@db.invalid/x',
      CD1_PG_EXPECT_SYSID: '1', CD1_HEARTBEAT_URL: 'https://hb.invalid/backup', CD1_HEARTBEAT_VERIFY_URL: 'https://hb.invalid/verify', PATH: process.env.PATH,
    },
    destinations: [memStore('drive'), memStore('r2')], control: memStore('control'),
    exec: fakeExec(), fetchImpl: async (url, init) => { pings.push({ url, body: init.body }); return { ok: true }; },
    now: () => new Date('2026-12-15T10:00:00Z'), sleep: async () => {}, tmp: fs.mkdtempSync(path.join(os.tmpdir(), 'cd1t-')), log: () => {},
    ...over,
  };
  d.pings = pings;
  [d.primary, d.secondary] = d.destinations;
  return d;
}

test('backup: both components exported, verified, replicated byte-identical to Drive and R2, SHA-256 manifest, heartbeat success', async () => {
  const d = deps();
  const r = await Runner.runBackup(d);
  assert.equal(r.code, 0);
  assert.equal(r.summary, 'SUMMARY COMPLETE');
  for (const comp of ['blob', 'pg']) {
    const key = r.state[comp].key;
    assert.match(key, new RegExp(`^${comp}/2026/12/`));
    assert.deepEqual(await d.primary.get(key), await d.secondary.get(key));
  }
  assert.deepEqual(d.pings.map((p) => p.url), ['https://hb.invalid/backup/start', 'https://hb.invalid/backup']);
  assert.equal(d.control.map.has('control/locks/backup.lock'), false, 'lease released');
  const mkey = [...d.secondary.map.keys()].find((k) => k.startsWith('manifest/2026/12/manifest-'));
  const m = JSON.parse(String(await d.primary.get(mkey)));
  assert.deepEqual(m.objects.map((o) => o.component), ['blob', 'pg']);
  assert.equal(m.objects[0].sha256, require('crypto').createHash('sha256').update(await d.secondary.get(m.objects[0].key)).digest('hex'));
  assert.deepEqual(fs.readdirSync(d.tmp), [], 'no plaintext or ciphertext left on local disk');
});

test('children receive only the secrets they need; pg always runs with the identity pin required', async () => {
  const d = deps();
  await Runner.runBackup(d);
  const blob = d.exec.calls.find((c) => c.comp === 'blob').env;
  const pg = d.exec.calls.find((c) => c.comp === 'pg').env;
  assert.ok(blob.NETLIFY_AUTH_TOKEN && !blob.CD1_PG_BACKUP_URL && !blob.CD1_HEARTBEAT_URL);
  assert.ok(pg.CD1_PG_BACKUP_URL && !pg.NETLIFY_AUTH_TOKEN && pg.CD1_PG_REQUIRE_PIN === '1' && pg.CD1_PG_EXPECT_SYSID === '1');
});

test('checkpoint: a re-run on the same day skips verified components and retries only the failed one', async () => {
  const d = deps({ exec: fakeExec({ 'blob:export': [{ code: 1, out: 'blob-backup: Netlify Blobs has generated an internal error (403 status code)' }, { code: 1, out: 'x' }, { code: 1, out: 'x' }] }) });
  const first = await Runner.runBackup(d);
  assert.equal(first.code, 1);
  assert.match(first.summary, /blob=FAIL pg=OK/);
  assert.equal(d.pings.at(-1).url, 'https://hb.invalid/backup/fail');
  assert.ok(!/nfp_|postgres:\/\//.test(d.pings.at(-1).body), 'no secrets in alert');
  const pgExports = () => d.exec.calls.filter((c) => c.comp === 'pg' && c.cmd === 'dump').length;
  const before = pgExports();
  const second = await Runner.runBackup(d);
  assert.equal(second.code, 0);
  assert.equal(pgExports(), before, 'verified PG export not repeated');
});

test('bounded retries: configuration (2) and wrong-database (3) failures are never retried', async () => {
  const d = deps({ exec: fakeExec({ 'pg:dump': [{ code: 3, out: 'pg-backup: wrong database' }] }) });
  const r = await Runner.runBackup(d, { components: ['pg'] });
  assert.equal(r.code, 1);
  assert.equal(d.exec.calls.filter((c) => c.cmd === 'dump').length, 1);
});

test('a verify failure is not uploaded anywhere', async () => {
  const d = deps({ exec: fakeExec({ 'blob:verify': [{ code: 1, out: 'PROBLEM x' }, { code: 1, out: 'PROBLEM x' }, { code: 1, out: 'PROBLEM x' }] }) });
  await Runner.runBackup(d, { components: ['blob'] });
  assert.equal(d.primary.map.size + d.secondary.map.size, 0);
});

test('a destination that returns different bytes fails the component', async () => {
  const d = deps();
  d.secondary.get = async () => Buffer.from('corrupt');
  const r = await Runner.runBackup(d, { components: ['blob'], attempts: 1 });
  assert.equal(r.code, 1);
  assert.match(r.state.blob.msg, /r2 copy .* does not match/);
});

test('overlap: a second runner while the lease is live does nothing; an expired lease is taken over', async () => {
  const control = memStore('control');
  let t = Date.parse('2026-12-15T10:00:00Z');
  const a = lease(control, 'control/locks/backup.lock', { ttlMs: 1000, owner: 'a', now: () => t });
  const b = lease(control, 'control/locks/backup.lock', { ttlMs: 1000, owner: 'b', now: () => t });
  await a.acquire();
  await assert.rejects(b.acquire(), LockHeld);
  const d = deps({ control });
  const r = await Runner.runBackup(d);
  assert.equal(r.summary, 'LOCKED');
  assert.equal(d.exec.calls.length, 0);
  assert.equal(d.pings.length, 0);
  t += 2000;
  assert.deepEqual(await b.acquire(), { takenOver: true, previous: 'a' });
  assert.equal(await a.release(), false, 'stale holder cannot delete the new lease');
  assert.equal(await b.release(), true);
});

test('verify-remote: identical fresh copies pass; stale or one-sided copies fail with recovery-point age', async () => {
  const d = deps();
  await Runner.runBackup(d);
  assert.equal((await Runner.runVerifyRemote(d)).code, 0);
  const late = deps({ destinations: d.destinations, now: () => new Date('2026-12-17T10:00:00Z') });
  const r = await Runner.runVerifyRemote(late);
  assert.equal(r.code, 1);
  assert.match(r.summary, /recovery point 48\.0 h old/);
  const oneSided = deps({ destinations: [d.primary, memStore('r2')] });
  assert.match((await Runner.runVerifyRemote(oneSided)).summary, /missing in r2/);
});

test('object keys sort chronologically and round-trip their timestamp', () => {
  const k = Runner.objectKey('pg', new Date('2026-12-15T05:04:03.120Z'));
  assert.equal(k, 'pg/2026/12/pg-20261215T050403Z.cd1pg');
  assert.equal(Runner.keyTime(k).toISOString(), '2026-12-15T05:04:03.000Z');
});

test('clean() strips connection strings, Netlify tokens and heartbeat URLs', () => {
  assert.equal(Runner.clean('x postgres://u:p@h/d nfp_abc https://hc-ping.com/uuid'), 'x <url> <token> <hb>');
});

test('reserved import jobs are disabled', async () => {
  for (const j of ['ads-import', 'gsc-import']) assert.equal((await Runner.JOBS[j]({})).code, 2);
});

test('missing configuration exits 2 before touching anything', async () => {
  assert.equal(await Runner.main(['backup'], { PATH: process.env.PATH }), 2);
});

test('Netlify Blobs "internal error (403)" is treated as transient by the shared export retry', () => {
  assert.equal(Core.isTransient(new Error('Netlify Blobs has generated an internal error (403 status code)')), true);
  assert.equal(Core.isTransient(new Error('Forbidden 403')), false);
});

test('SigV4 matches the AWS get-vanilla test vector', () => {
  const auth = Storage.sigv4({
    method: 'GET', path: '/', headers: { host: 'example.amazonaws.com', 'x-amz-date': '20150830T123600Z' },
    payloadHash: 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
    accessKeyId: 'AKIDEXAMPLE', secretAccessKey: 'wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY', region: 'us-east-1', service: 'service', amzDate: '20150830T123600Z',
  });
  assert.equal(auth, 'AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/20150830/us-east-1/service/aws4_request, SignedHeaders=host;x-amz-date, Signature=5fa00fa31553b73ebf1942676e86291e8372ff2a2260956d9b8aae1d763fbf31');
});

test('R2 put is create-only and signed; 429 honours Retry-After; 412 reports exists', async () => {
  const seen = [];
  const replies = [{ status: 429, headers: { get: (h) => (h === 'retry-after' ? '0' : null) } }, { status: 200, ok: true }, { status: 412 }];
  const r2 = Storage.r2Client({
    endpoint: 'https://acct.r2.cloudflarestorage.com', bucket: 'b', accessKeyId: 'k', secretAccessKey: 's',
    fetchImpl: async (url, init) => { seen.push({ url, init }); return { headers: { get: () => null }, ...replies.shift() }; },
  });
  await r2.put('pg/2026/12/x.cd1pg', Buffer.from('a'));
  assert.equal(seen.length, 2);
  assert.equal(seen[1].url, 'https://acct.r2.cloudflarestorage.com/b/pg/2026/12/x.cd1pg');
  assert.equal(seen[1].init.headers['if-none-match'], '*');
  assert.match(seen[1].init.headers.authorization, /^AWS4-HMAC-SHA256 Credential=k\/\d{8}\/auto\/s3\/aws4_request, SignedHeaders=content-type;host;if-none-match;x-amz-content-sha256;x-amz-date, Signature=[0-9a-f]{64}$/);
  await assert.rejects(r2.put('pg/2026/12/x.cd1pg', Buffer.from('a')), (e) => e.exists === true);
});

test('GCS put uses ifGenerationMatch=0 and the metadata token; 403 is not retried', async () => {
  const seen = [];
  const gcs = Storage.gcsClient({
    bucket: 'cd1-test-bucket', token: async () => 'tkn',
    fetchImpl: async (url, init) => { seen.push({ url, init }); return seen.length === 1 ? { ok: true, status: 200, json: async () => ({ generation: '7' }) } : { ok: false, status: 403, headers: { get: () => null } }; },
  });
  assert.equal((await gcs.put('a/b', Buffer.from('x'))).generation, '7');
  assert.match(seen[0].url, /uploadType=media&name=a%2Fb&ifGenerationMatch=0$/);
  assert.equal(seen[0].init.headers.authorization, 'Bearer tkn');
  await assert.rejects(gcs.get('a/b'), (e) => e.status === 403);
  assert.equal(seen.length, 2);
});

function res(status, body, headers = {}) {
  return { status, ok: status >= 200 && status < 300, headers: { get: (h) => headers[h] || null }, json: async () => body, text: async () => JSON.stringify(body), arrayBuffer: async () => Buffer.from(body && body.bytes || '') };
}

test('Drive: drive.file app folder, create-only upload with sha256 appProperties, server checksum checked, rate limit retried', async () => {
  const calls = [];
  const replies = [
    res(200, { files: [] }), res(200, { id: 'F' }), // folder lookup, folder create
    res(200, { files: [] }), // find(key): absent
    res(403, { error: { errors: [{ reason: 'userRateLimitExceeded' }] } }), res(200, { id: 'X', sha256Checksum: 'ab' }),
  ];
  const drive = driveClient({ token: async () => 't', fetchImpl: async (url, init) => { calls.push({ url, init }); return replies.shift(); } });
  await assert.rejects(drive.put('pg/2026/12/pg-20261215T050000Z.cd1pg', Buffer.from('x'), { sha256: 'cd' }), /server checksum mismatch/);
  assert.match(calls[1].init.body, /"mimeType":"application\/vnd.google-apps.folder"/);
  assert.match(decodeURIComponent(calls[2].url), /appProperties has \{ key='cd1Key' and value='pg\/2026\/12\/pg-20261215T050000Z.cd1pg' \}/);
  const upload = calls[4].init.body.toString();
  assert.match(calls[4].url, /uploadType=multipart/);
  assert.match(upload, /"appProperties":\{"cd1Key":"pg\/2026\/12\/pg-20261215T050000Z.cd1pg","sha256":"cd"\}/);
  assert.match(upload, /"parents":\["F"\]/);
});

test('Drive: a revoked refresh token is a non-retried re-consent error; tokens are refreshed with the stored refresh token', async () => {
  const bodies = [];
  const drive = driveClient({ oauth: { clientId: 'c', clientSecret: 's', refreshToken: 'r' }, fetchImpl: async (url, init) => { bodies.push(String(init.body)); return res(400, { error: 'invalid_grant' }); } });
  await assert.rejects(drive.list('pg/'), (e) => e.code === 'REAUTH');
  assert.equal(bodies.length, 1);
  assert.match(bodies[0], /grant_type=refresh_token&client_id=c&client_secret=s&refresh_token=r/);
});

test('Drive: retention moves only the runner\'s old files to trash', async () => {
  const calls = [];
  const replies = [res(200, { files: [{ id: 'F', createdTime: '2026-01-01T00:00:00Z' }] }), res(200, { files: [{ id: 'old1' }, { id: 'old2' }] }), res(200, {}), res(200, {})];
  const drive = driveClient({ token: async () => 't', fetchImpl: async (url, init) => { calls.push({ url, init }); return replies.shift(); } });
  assert.equal(await drive.prune(35, new Date('2026-12-15T00:00:00Z')), 2);
  assert.match(decodeURIComponent(calls[1].url), /'F' in parents and trashed=false and createdTime < '2026-11-10T00:00:00.000Z'/);
  assert.equal(calls[2].init.method, 'PATCH');
  assert.equal(calls[2].init.body, '{"trashed":true}');
});

test('R2 compare-and-swap: If-Match on takeover; a bucket-locked object reports locked', async () => {
  const seen = [];
  const replies = [res(200, {}, { etag: '"e2"' }), res(409, {})];
  const r2 = Storage.r2Client({ endpoint: 'https://acct.r2.cloudflarestorage.com', bucket: 'b', accessKeyId: 'k', secretAccessKey: 's', fetchImpl: async (url, init) => { seen.push(init); return replies.shift(); } });
  assert.equal((await r2.put('control/locks/backup.lock', Buffer.from('{}'), { ifGeneration: '"e1"' })).generation, '"e2"');
  assert.equal(seen[0].headers['if-match'], '"e1"');
  assert.equal(seen[0].headers['if-none-match'], undefined);
  await assert.rejects(r2.put('pg/x', Buffer.from('a')), (e) => e.locked === true);
});

test('configuration: Drive + R2 by default; a single destination is refused', async () => {
  assert.equal(await Runner.main(['backup'], { PATH: process.env.PATH, CD1_BACKUP_PASSPHRASE: 'x'.repeat(24), CD1_BACKUP_DESTINATIONS: 'drive' }), 2);
});

test('Drive (Workspace): Shared Drive mode uses the Cloud Run identity with drive.file, scopes listing to that drive, opts in on every call', async () => {
  const calls = [];
  const replies = [res(200, { access_token: 'sa', expires_in: 3600 }), res(200, { files: [] }), res(200, { id: 'F' }), res(200, { files: [] }), res(200, { id: 'X' })];
  const drive = driveClient({ sharedDriveId: '0ABCdefGHIjklMNOpq', fetchImpl: async (url, init) => { calls.push({ url, init }); return replies.shift(); } });
  await drive.put('blob/2026/12/blobs-20261215T050000Z.cd1bak', Buffer.from('x'));
  assert.match(calls[0].url, /service-accounts\/default\/token\?scopes=https%3A%2F%2Fwww.googleapis.com%2Fauth%2Fdrive.file$/);
  assert.equal(calls[0].init.headers['Metadata-Flavor'], 'Google');
  assert.match(calls[1].url, /corpora=drive&driveId=0ABCdefGHIjklMNOpq&includeItemsFromAllDrives=true&supportsAllDrives=true/);
  assert.equal(JSON.parse(calls[2].init.body).parents[0], '0ABCdefGHIjklMNOpq');
  for (const c of calls.slice(1)) assert.match(c.url, /supportsAllDrives=true/);
  assert.equal(calls[4].init.headers.authorization, 'Bearer sa');
  assert.throws(() => driveClient({ sharedDriveId: 'bad id!' }), /Shared Drive id invalid/);
});

test('backup never deletes or trashes in any destination (writer identity has no retention rights)', async () => {
  const d = deps();
  for (const s of d.destinations) s.prune = async () => { throw new Error('prune must not run in backup'); };
  assert.equal((await Runner.runBackup(d)).code, 0);
});

test('drive-retention is a separate job with its own identity and a 35-day floor', async () => {
  const env = { CD1_DRIVE_SHARED_ID: '0ABCdefGHIjklMNOpq', CD1_DRIVE_RETENTION: 'cd1-drive-retention@p.iam.gserviceaccount.com' };
  assert.equal((await Runner.JOBS['drive-retention']({ env: { ...env, CD1_DRIVE_RETENTION_DAYS: '7' } })).code, 2);
  let asked = null;
  const r = await Runner.JOBS['drive-retention']({ env: { ...env, CD1_DRIVE_RETENTION_DAYS: '35' }, retentionDrive: { prune: async (days) => { asked = days; return 3; } } });
  assert.equal(r.code, 0);
  assert.equal(asked, 35);
});

test('keyless impersonation: generateAccessToken for the target only, requested scope, no key material', async () => {
  const calls = [];
  const tok = impersonatedToken({ target: 'cd1-drive-writer@p.iam.gserviceaccount.com', scope: 'https://www.googleapis.com/auth/drive.file', base: async () => 'job-identity',
    fetchImpl: async (url, init) => { calls.push({ url, init }); return res(200, { accessToken: 'writer', expireTime: '2999-01-01T00:00:00Z' }); } });
  assert.equal(await tok(), 'writer');
  assert.equal(await tok(), 'writer', 'cached until expiry');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://iamcredentials.googleapis.com/v1/projects/-/serviceAccounts/cd1-drive-writer%40p.iam.gserviceaccount.com:generateAccessToken');
  assert.equal(calls[0].init.headers.authorization, 'Bearer job-identity');
  assert.deepEqual(JSON.parse(calls[0].init.body), { scope: ['https://www.googleapis.com/auth/drive.file'], lifetime: '900s' });
  assert.throws(() => impersonatedToken({ target: 'someone@gmail.com', scope: 'x' }), /service account/);
  assert.throws(() => driveClient({ sharedDriveId: '0ABCdefGHIjklMNOpq', scope: 'https://www.googleapis.com/auth/cloud-platform' }), /drive.file or drive/);
});
