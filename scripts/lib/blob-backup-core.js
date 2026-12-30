'use strict';

/**
 * Encrypted Netlify Blobs backup / restore core (no network, no env access).
 * The CLI (scripts/blob-backup.js) injects a `storeFor(name)` factory; tests
 * inject in-memory stores. Values are never logged.
 *
 * File format (.cd1bak):
 *   "CD1BAK1\n" | uint32BE headerLength | header JSON | ciphertext | 16-byte GCM tag
 *   header = { v, kdf:{name:'scrypt',N,r,p,salt}, iv, createdAt, source, stores }
 *   The header is authenticated as AAD, so tampering with it fails decryption.
 *   plaintext = gzip(JSON { manifest, entries:{ [store]: [{k, m, d(base64), h(sha256)}] } })
 */

const crypto = require('crypto');
const zlib = require('zlib');

const MAGIC = Buffer.from('CD1BAK1\n', 'utf8');
const KDF = { name: 'scrypt', N: 1 << 15, r: 8, p: 1 };
const MIN_PASSPHRASE = 20;
const MAX_BYTES = 300 * 1024 * 1024; // whole backup is held in memory; split with --stores above this

/** Store tiers. `ephemeral` stores are never exported (sessions, rate limits, health probes). */
const STORE_TIERS = {
  critical: [
    'cd1-bookings', 'cd1-slot-index', 'cd1-ops-settings', 'cd1-notification-claims', 'cd1-sms-suppression',
    'cd1-authorizations', 'cd1-auctions', 'cd1-appointment-offers', 'cd1-customer-change-requests',
    'cd1-customer-vehicles', 'cd1-subscriptions', 'cd1-reviews', 'cd1-techs', 'cd1-tech-accounts',
    'cd1-tech-withdrawal-requests', 'cd1-operations-audit', 'cd1-security-log', 'cd1-recent-work',
    'revenue-leads', 'revenue-events', 'revenue-event', 'revenue-event-idempotency', 'revenue-inquiries',
    'revenue-households', 'revenue-opportunities', 'revenue-offer-redemptions', 'revenue-recovery-queue',
    'revenue-welcome-leads', 'revenue-admin-audit', 'revenue-ai-index',
  ],
  // Hashed links customers already hold (e-mail/SMS). Losing them breaks live links.
  links: [
    'cd1-appointment-access-tokens', 'cd1-appointment-focus-refs', 'cd1-customer-action-tokens',
    'cd1-payment-resume-tokens', 'revenue-resume-link', 'revenue-resume-tokens',
  ],
  // Binary media; large. Opt-in only.
  media: ['cd1-gallery-images', 'cd1-job-photos'],
  ephemeral: [
    'cd1-admin-login-rate', 'cd1-admin-sessions', 'cd1-admin-quick-ops-sessions', 'cd1-admin-quick-ops-tokens',
    'cd1-customer-auth-tokens', 'cd1-customer-sessions', 'cd1-tech-sessions', 'cd1-tech-quick-ops-sessions',
    'cd1-tech-quick-ops-tokens', 'cd1-public-rate-limit', 'cd1-blobs-health',
    // F10 operational events: kept 90 days in place, never copied into backups (so expiry is real).
    'cd1-ops-events',
  ],
};

/** Compares the site's real store list with the tiers. Store names are not PII. */
function classifySiteStores(siteStores) {
  const known = new Set(Object.values(STORE_TIERS).flat());
  const names = siteStores.filter((n) => !n.startsWith('deploy:'));
  return {
    unclassified: names.filter((n) => !known.has(n)).sort(),
    absentFromSite: [...STORE_TIERS.critical, ...STORE_TIERS.links].filter((n) => !names.includes(n)),
  };
}

function resolveStores(spec) {
  const out = new Set();
  for (const part of String(spec || 'critical,links').split(',').map((s) => s.trim()).filter(Boolean)) {
    if (part === 'ephemeral') throw new Error('ephemeral stores are never exported');
    if (STORE_TIERS[part]) STORE_TIERS[part].forEach((s) => out.add(s));
    else if (/^[a-z0-9][a-z0-9-]{1,62}$/.test(part)) {
      if (STORE_TIERS.ephemeral.includes(part)) throw new Error(`store ${part} is ephemeral and never exported`);
      out.add(part);
    } else throw new Error(`invalid store or tier: ${part}`);
  }
  return [...out];
}

function sha256(buf) { return crypto.createHash('sha256').update(buf).digest('hex'); }

function assertPassphrase(passphrase) {
  if (typeof passphrase !== 'string' || passphrase.length < MIN_PASSPHRASE) {
    throw new Error(`passphrase must be at least ${MIN_PASSPHRASE} characters`);
  }
}

function deriveKey(passphrase, salt, kdf = KDF) {
  const pow2 = Number.isInteger(kdf.N) && kdf.N > 0 && (kdf.N & (kdf.N - 1)) === 0;
  if (!pow2 || kdf.N < 1 << 14 || kdf.N > 1 << 20 || !(kdf.r >= 1 && kdf.r <= 16) || !(kdf.p >= 1 && kdf.p <= 4)) {
    throw new Error('unsupported key-derivation parameters');
  }
  return crypto.scryptSync(passphrase, salt, 32, { N: kdf.N, r: kdf.r, p: kdf.p, maxmem: 128 * kdf.N * kdf.r * 2 });
}

const TRANSIENT = /fetch failed|ECONNRESET|ECONNREFUSED|ETIMEDOUT|EAI_AGAIN|ENOTFOUND|UND_ERR|socket hang up|network|timeout|internal error \(403|\b(429|5\d\d)\b/i;
function isTransient(err) { return TRANSIENT.test(`${err && err.code || ''} ${err && err.message || err}`) || TRANSIENT.test(String(err && err.cause && (err.cause.code || err.cause.message) || '')); }

/** Bounded retry for transient network failures (4 attempts, 1s/4s/16s backoff). Other errors throw at once. */
async function withRetry(fn, { attempts = 4, baseMs = 1000, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), onRetry = () => {} } = {}) {
  for (let i = 1; ; i += 1) {
    try { return await fn(); } catch (err) {
      if (i >= attempts || !isTransient(err)) throw err;
      onRetry(i, err);
      await sleep(baseMs * 4 ** (i - 1));
    }
  }
}

async function listKeys(store, retry = withRetry) {
  return retry(async () => {
    const keys = [];
    for await (const page of store.list({ paginate: true })) {
      for (const b of page.blobs || []) keys.push(b.key);
    }
    return keys.sort();
  });
}

/** Reads every key of every store (read-only). Returns { entries, manifest }. */
async function collect({ storeFor, stores, onProgress = () => {}, maxBytes = MAX_BYTES, retry = withRetry }) {
  const entries = {};
  const manifest = { startedAt: new Date().toISOString(), stores: {} };
  let total = 0;
  for (const name of stores) {
    const storeStartedAt = new Date().toISOString();
    const store = storeFor(name);
    const keys = await listKeys(store, retry);
    const rows = [];
    let bytes = 0;
    for (const key of keys) {
      const got = await retry(() => store.getWithMetadata(key, { type: 'arrayBuffer' }));
      if (!got) continue; // deleted between list and get
      const data = Buffer.from(got.data);
      bytes += data.length;
      total += data.length;
      if (total > maxBytes) throw new Error(`backup exceeds ${maxBytes} bytes; split it with --stores`);
      rows.push({ k: key, m: got.metadata || {}, d: data.toString('base64'), h: sha256(data) });
    }
    entries[name] = rows;
    manifest.stores[name] = { startedAt: storeStartedAt, keys: rows.length, bytes, digest: sha256(Buffer.from(rows.map((r) => `${r.k}\0${r.h}`).join('\n'))) };
    onProgress(name, rows.length, bytes);
  }
  manifest.finishedAt = new Date().toISOString();
  return { entries, manifest };
}

function seal(plain, fields, passphrase) {
  assertPassphrase(passphrase);
  const salt = crypto.randomBytes(16);
  const iv = crypto.randomBytes(12);
  const header = Buffer.from(JSON.stringify({
    v: 1, kdf: { ...KDF, salt: salt.toString('base64') }, iv: iv.toString('base64'), ...fields,
  }), 'utf8');
  const cipher = crypto.createCipheriv('aes-256-gcm', deriveKey(passphrase, salt), iv);
  cipher.setAAD(header);
  const ct = Buffer.concat([cipher.update(plain), cipher.final()]);
  const len = Buffer.alloc(4); len.writeUInt32BE(header.length, 0);
  return Buffer.concat([MAGIC, len, header, ct, cipher.getAuthTag()]);
}

function encrypt({ entries, manifest, passphrase, source = 'unknown', createdAt = new Date().toISOString() }) {
  const plain = zlib.gzipSync(Buffer.from(JSON.stringify({ manifest, entries }), 'utf8'));
  return seal(plain, { createdAt, source, stores: Object.keys(manifest.stores) }, passphrase);
}

/** Encrypts an opaque file (e.g. a pg_dump custom-format archive) in the same container. */
function encryptFile({ data, passphrase, kind, source = 'unknown', createdAt = new Date().toISOString(), meta }) {
  if (!/^[a-z_]{2,20}$/.test(kind || '')) throw new Error('kind required');
  const fields = { kind, createdAt, source, bytes: data.length, sha256: sha256(data) };
  if (meta) fields.meta = meta; // non-sensitive summary only (table/migration counts); old files have none
  return seal(data, fields, passphrase);
}

function readHeader(file) {
  if (!Buffer.isBuffer(file) || file.length < MAGIC.length + 4 + 16 || !file.subarray(0, MAGIC.length).equals(MAGIC)) {
    throw new Error('not a CD1 backup file');
  }
  const hlen = file.readUInt32BE(MAGIC.length);
  const hstart = MAGIC.length + 4;
  const headerBuf = file.subarray(hstart, hstart + hlen);
  return { header: JSON.parse(headerBuf.toString('utf8')), headerBuf, bodyStart: hstart + hlen };
}

function open(file, passphrase) {
  const { header, headerBuf, bodyStart } = readHeader(file);
  if (header.v !== 1 || header.kdf?.name !== 'scrypt') throw new Error('unsupported backup version');
  const key = deriveKey(passphrase, Buffer.from(header.kdf.salt, 'base64'), header.kdf);
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(header.iv, 'base64'));
  decipher.setAAD(headerBuf);
  decipher.setAuthTag(file.subarray(file.length - 16));
  let plain;
  try {
    plain = Buffer.concat([decipher.update(file.subarray(bodyStart, file.length - 16)), decipher.final()]);
  } catch {
    throw new Error('decryption failed (wrong passphrase or tampered file)');
  }
  return { header, plain };
}

function decrypt(file, passphrase) {
  const { header, plain } = open(file, passphrase);
  if (header.kind) throw new Error(`this is a ${header.kind} backup, not a Blob backup`);
  const { manifest, entries } = JSON.parse(zlib.gunzipSync(plain).toString('utf8'));
  return { header, manifest, entries };
}

function decryptFile(file, passphrase, kind) {
  const { header, plain } = open(file, passphrase);
  if (header.kind !== kind) throw new Error(`expected a ${kind} backup`);
  if (plain.length !== header.bytes || sha256(plain) !== header.sha256) throw new Error('content digest mismatch');
  return { header, data: plain };
}

/** Recomputes per-value hashes and per-store digests. Returns a list of problems (empty = valid). */
function verify({ manifest, entries }) {
  const problems = [];
  for (const [name, info] of Object.entries(manifest.stores)) {
    const rows = entries[name] || [];
    if (rows.length !== info.keys) problems.push(`${name}: key count ${rows.length} != ${info.keys}`);
    for (const r of rows) {
      if (sha256(Buffer.from(r.d, 'base64')) !== r.h) problems.push(`${name}: hash mismatch for one key`);
    }
    const digest = sha256(Buffer.from(rows.map((r) => `${r.k}\0${r.h}`).join('\n')));
    if (digest !== info.digest) problems.push(`${name}: store digest mismatch`);
  }
  return problems;
}

/**
 * Writes entries into target stores.
 * mode: 'missing-only' (default; conditional onlyIfNew write, never overwrites, race-safe) | 'overwrite'.
 * dryRun (default true): counts what would be written, writes nothing.
 * rename(name) maps source store name -> target store name.
 */
/**
 * transform(storeName, key, Buffer) may return a replacement Buffer (or null to
 * keep the value). The CLI passes the click-ID restore guard
 * (scripts/lib/restore-click-id-scrub.js); report.transformed counts the rows.
 */
async function restore({ entries, storeFor, stores, mode = 'missing-only', dryRun = true, rename = (n) => n, transform = null }) {
  if (!['missing-only', 'overwrite'].includes(mode)) throw new Error(`invalid mode ${mode}`);
  const report = {};
  for (const name of stores || Object.keys(entries)) {
    const rows = entries[name];
    if (!rows) throw new Error(`store ${name} is not in the backup`);
    const target = storeFor(rename(name));
    const r = { target: rename(name), total: rows.length, written: 0, skippedExisting: 0, transformed: 0 };
    for (const row of rows) {
      let buf = Buffer.from(row.d, 'base64');
      if (typeof transform === 'function') {
        const replaced = transform(name, row.k, buf);
        if (replaced && Buffer.isBuffer(replaced)) { buf = replaced; r.transformed += 1; }
      }
      if (dryRun) {
        if (mode === 'missing-only' && (await target.getMetadata(row.k))) r.skippedExisting += 1;
        else r.written += 1;
        continue;
      }
      const opts = mode === 'missing-only' ? { metadata: row.m, onlyIfNew: true } : { metadata: row.m };
      const res = await target.set(row.k, buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.length), opts);
      if (mode === 'missing-only' && res && res.modified === false) r.skippedExisting += 1;
      else r.written += 1;
    }
    report[name] = r;
  }
  return report;
}

module.exports = { STORE_TIERS, MIN_PASSPHRASE, MAX_BYTES, classifySiteStores, resolveStores, collect, encrypt, decrypt, encryptFile, decryptFile, readHeader, verify, restore, listKeys, withRetry, isTransient };
