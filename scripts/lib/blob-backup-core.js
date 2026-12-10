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
  ],
};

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
  return crypto.scryptSync(passphrase, salt, 32, { N: kdf.N, r: kdf.r, p: kdf.p, maxmem: 128 * kdf.N * kdf.r * 2 });
}

async function listKeys(store) {
  const keys = [];
  for await (const page of store.list({ paginate: true })) {
    for (const b of page.blobs || []) keys.push(b.key);
  }
  return keys.sort();
}

/** Reads every key of every store (read-only). Returns { entries, manifest }. */
async function collect({ storeFor, stores, onProgress = () => {} }) {
  const entries = {};
  const manifest = { stores: {} };
  for (const name of stores) {
    const store = storeFor(name);
    const keys = await listKeys(store);
    const rows = [];
    let bytes = 0;
    for (const key of keys) {
      const got = await store.getWithMetadata(key, { type: 'arrayBuffer' });
      if (!got) continue; // deleted between list and get
      const data = Buffer.from(got.data);
      bytes += data.length;
      rows.push({ k: key, m: got.metadata || {}, d: data.toString('base64'), h: sha256(data) });
    }
    entries[name] = rows;
    manifest.stores[name] = { keys: rows.length, bytes, digest: sha256(Buffer.from(rows.map((r) => `${r.k}\0${r.h}`).join('\n'))) };
    onProgress(name, rows.length, bytes);
  }
  return { entries, manifest };
}

function encrypt({ entries, manifest, passphrase, source = 'unknown', createdAt = new Date().toISOString() }) {
  assertPassphrase(passphrase);
  const salt = crypto.randomBytes(16);
  const iv = crypto.randomBytes(12);
  const header = Buffer.from(JSON.stringify({
    v: 1, kdf: { ...KDF, salt: salt.toString('base64') }, iv: iv.toString('base64'),
    createdAt, source, stores: Object.keys(manifest.stores),
  }), 'utf8');
  const plain = zlib.gzipSync(Buffer.from(JSON.stringify({ manifest, entries }), 'utf8'));
  const cipher = crypto.createCipheriv('aes-256-gcm', deriveKey(passphrase, salt), iv);
  cipher.setAAD(header);
  const ct = Buffer.concat([cipher.update(plain), cipher.final()]);
  const len = Buffer.alloc(4); len.writeUInt32BE(header.length, 0);
  return Buffer.concat([MAGIC, len, header, ct, cipher.getAuthTag()]);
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

function decrypt(file, passphrase) {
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
  const { manifest, entries } = JSON.parse(zlib.gunzipSync(plain).toString('utf8'));
  return { header, manifest, entries };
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
 * mode: 'missing-only' (default; never overwrites) | 'overwrite'.
 * dryRun (default true): counts what would be written, writes nothing.
 * rename(name) maps source store name -> target store name.
 */
async function restore({ entries, storeFor, stores, mode = 'missing-only', dryRun = true, rename = (n) => n }) {
  if (!['missing-only', 'overwrite'].includes(mode)) throw new Error(`invalid mode ${mode}`);
  const report = {};
  for (const name of stores || Object.keys(entries)) {
    const rows = entries[name];
    if (!rows) throw new Error(`store ${name} is not in the backup`);
    const target = storeFor(rename(name));
    const r = { target: rename(name), total: rows.length, written: 0, skippedExisting: 0 };
    for (const row of rows) {
      if (mode === 'missing-only' && (await target.getMetadata(row.k))) { r.skippedExisting += 1; continue; }
      if (!dryRun) {
        const buf = Buffer.from(row.d, 'base64');
        await target.set(row.k, buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.length), { metadata: row.m });
      }
      r.written += 1;
    }
    report[name] = r;
  }
  return report;
}

module.exports = { STORE_TIERS, MIN_PASSPHRASE, resolveStores, collect, encrypt, decrypt, readHeader, verify, restore, listKeys };
