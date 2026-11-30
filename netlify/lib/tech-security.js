// Shared technician auth helpers for Netlify functions.
const crypto = require('crypto');

const PBKDF2_ITERATIONS = 100000;
const PBKDF2_KEYLEN = 64;
const PBKDF2_DIGEST = 'sha256';
const SESSION_TTL_MS = 10 * 60 * 60 * 1000;
const MAX_TECH_SESSIONS = 3;
const INVITE_TTL_MS = 72 * 60 * 60 * 1000;
const MIN_PASSWORD_LENGTH = 8;

/**
 * Booking ids never reach logs in this codebase — customer-appointment-access
 * emits a correlation id instead, and a test asserts no raw id shows up on
 * console. Use this where a log line still needs a stable, non-reversible
 * handle to correlate the same booking across entries.
 */
function bookingRef(bookingId) {
  return crypto.createHash('sha256').update(String(bookingId || '')).digest('hex').slice(0, 8);
}

let _blobsGetStore = null;
async function getBlobsGetStore() {
  if (_blobsGetStore) return _blobsGetStore;
  try {
    _blobsGetStore = require('@netlify/blobs').getStore;
    return _blobsGetStore;
  } catch (_) {}
  const mod = await import('@netlify/blobs');
  _blobsGetStore = mod.getStore;
  return _blobsGetStore;
}

function runningInNetlifyFunction() {
  return !!(process.env.AWS_LAMBDA_FUNCTION_NAME || process.env.NETLIFY);
}

async function blobsStore(name) {
  const getStore = await getBlobsGetStore();
  const storeName = String(name || '').trim();
  if (!storeName) throw new Error('blob_store_name_required');

  const siteIDForGuard = String(process.env.NETLIFY_SITE_ID || '').trim();
  // Test processes never reach production storage (fail closed).
  require('./test-isolation').assertBlobsAccessAllowed({
    siteID: process.env.NETLIFY_AUTH_TOKEN ? siteIDForGuard : '',
  });

  // In deployed functions, prefer the runtime execution context (no PAT override).
  if (runningInNetlifyFunction()) {
    try {
      return getStore(storeName);
    } catch (e) {
      console.warn(`[blobs] getStore(${storeName}) runtime context failed:`, e.message);
    }
  }

  const siteID = String(process.env.NETLIFY_SITE_ID || '').trim();
  const token = String(process.env.NETLIFY_AUTH_TOKEN || '').trim();
  if (siteID && token) {
    try {
      return getStore({ name: storeName, siteID, token });
    } catch (e) {
      console.warn(`[blobs] getStore(${storeName}) explicit creds failed:`, e.message);
    }
  }

  return getStore(storeName);
}

/** List all blob keys in a store; paginates and never throws. */
async function listAllBlobs(store, label = 'store') {
  const blobs = [];
  if (!store || typeof store.list !== 'function') {
    console.error(`[blobs] invalid store handle (${label})`);
    return blobs;
  }
  try {
    const paged = store.list({ paginate: true });
    if (paged && typeof paged[Symbol.asyncIterator] === 'function') {
      for await (const page of paged) {
        blobs.push(...((page && page.blobs) || []));
      }
      return blobs;
    }
  } catch (e) {
    console.error(`[blobs] paginated list failed (${label}):`, e.message);
  }
  try {
    const listing = await store.list();
    return (listing && listing.blobs) || [];
  } catch (e) {
    console.error(`[blobs] list failed (${label}):`, e.message);
    return [];
  }
}

/**
 * Strong read for authorization decisions. Never falls back to an eventually
 * consistent read: a failed strong read throws StrongReadError so the caller
 * can deny (fail closed) instead of deciding on possibly stale data.
 * A missing key resolves to { data: null }.
 */
class StrongReadError extends Error {
  constructor(key, cause) {
    super('strong_read_failed');
    this.code = 'strong_read_failed';
    this.key = key;
    this.cause = cause;
  }
}

async function readJsonStrong(store, key) {
  let result;
  try {
    if (typeof store.getWithMetadata === 'function') {
      result = await store.getWithMetadata(key, { type: 'json', consistency: 'strong' });
      return { data: (result && result.data) || null, etag: (result && result.etag) || null };
    }
    // Stores without getWithMetadata still get a strong (not eventual) read.
    result = await store.get(key, { type: 'json', consistency: 'strong' });
    return { data: result || null, etag: null };
  } catch (e) {
    throw new StrongReadError(key, e);
  }
}

/**
 * Fetch JSON records for blob keys in bounded parallel batches (strong consistency when available).
 * With { strict: true } (authorization inputs such as the technician roster)
 * every read is strong and any failed read throws instead of silently
 * dropping the record or falling back to an eventual read.
 */
async function fetchBlobRecords(store, blobs, concurrency = 20, { strict = false } = {}) {
  const records = [];
  for (let i = 0; i < blobs.length; i += concurrency) {
    const chunk = blobs.slice(i, i + concurrency);
    const rows = await Promise.all(
      chunk.map(async (b) => {
        if (strict) return (await readJsonStrong(store, b.key)).data;
        if (typeof store.getWithMetadata === 'function') {
          const result = await store.getWithMetadata(b.key, {
            type: 'json',
            consistency: 'strong',
          }).catch(() => null);
          if (result && result.data) return result.data;
        }
        return store.get(b.key, { type: 'json' }).catch(() => null);
      })
    );
    for (const row of rows) if (row) records.push(row);
  }
  return records;
}

function jsonCors(status, body, extraHeaders = {}) {
  return {
    statusCode: status,
    headers: {
      'Content-Type': 'application/json',
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Headers': 'Content-Type, x-admin-key, x-tech-token',
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Cache-Control': 'no-store',
      ...extraHeaders,
    },
    body: JSON.stringify(body),
  };
}

const { verifyAdminRequest } = require('./admin-security');

async function verifyAdminKey(headers) {
  return verifyAdminRequest(headers || {});
}

function hashPassword(password) {
  const salt = crypto.randomBytes(32).toString('hex');
  const hash = crypto.pbkdf2Sync(password, salt, PBKDF2_ITERATIONS, PBKDF2_KEYLEN, PBKDF2_DIGEST).toString('hex');
  return { salt, hash, iterations: PBKDF2_ITERATIONS, keylen: PBKDF2_KEYLEN, digest: PBKDF2_DIGEST };
}

function verifyPassword(password, record) {
  if (!record || !record.hash || !record.salt) return false;
  const hash = crypto.pbkdf2Sync(
    password, record.salt, record.iterations || PBKDF2_ITERATIONS,
    record.keylen || PBKDF2_KEYLEN, record.digest || PBKDF2_DIGEST
  ).toString('hex');
  return crypto.timingSafeEqual(Buffer.from(hash), Buffer.from(record.hash));
}

function isWeakPassword(pw) {
  if (pw.length < MIN_PASSWORD_LENGTH) return 'Password must be at least 8 characters.';
  if (!/[A-Z]/.test(pw)) return 'Must contain at least one uppercase letter.';
  if (!/[a-z]/.test(pw)) return 'Must contain at least one lowercase letter.';
  if (!/[0-9]/.test(pw)) return 'Must contain at least one number.';
  return null;
}

function sanitizeText(value, max = 2000) {
  return String(value == null ? '' : value).replace(/[\x00-\x08\x0B\x0C\x0E-\x1F]/g, '').trim().slice(0, max);
}

function generateInviteToken() {
  return crypto.randomBytes(24).toString('base64url');
}

function generateTechId() {
  return 'TECH-' + crypto.randomBytes(6).toString('hex').toUpperCase();
}

async function findTechByEmail(store, email) {
  const listing = await store.list().catch(() => ({ blobs: [] }));
  for (const b of ((listing && listing.blobs) || [])) {
    if (!b.key.startsWith('tech-')) continue;
    const t = await store.get(b.key, { type: 'json' }).catch(() => null);
    if (t && String(t.email || '').toLowerCase() === String(email).toLowerCase()) return { key: b.key, tech: t };
  }
  return null;
}

async function findTechByInviteToken(store, inviteToken) {
  const listing = await store.list().catch(() => ({ blobs: [] }));
  for (const b of ((listing && listing.blobs) || [])) {
    if (!b.key.startsWith('tech-')) continue;
    const t = await store.get(b.key, { type: 'json' }).catch(() => null);
    if (t && t.inviteToken === inviteToken) return { key: b.key, tech: t };
  }
  return null;
}

async function createTechSession(sessStore, techId, techName) {
  const token = crypto.randomBytes(32).toString('hex');
  const now = Date.now();
  const session = { token, techId, techName, createdAt: now, expiresAt: now + SESSION_TTL_MS };
  const listing = await sessStore.list().catch(() => ({ blobs: [] }));
  const existing = [];
  for (const b of ((listing && listing.blobs) || [])) {
    if (!b.key.startsWith('tsess-')) continue;
    const s = await sessStore.get(b.key, { type: 'json' }).catch(() => null);
    if (!s) continue;
    if (s.expiresAt <= now) { try { await sessStore.delete(b.key); } catch (_) {} continue; }
    if (s.techId === techId) existing.push({ key: b.key, ...s });
  }
  if (existing.length >= MAX_TECH_SESSIONS) {
    existing.sort((a, b) => a.createdAt - b.createdAt);
    for (let i = 0; i <= existing.length - MAX_TECH_SESSIONS; i++) {
      try { await sessStore.delete(existing[i].key); } catch (_) {}
    }
  }
  await sessStore.setJSON('tsess-' + token.slice(0, 16), session);
  return session;
}

async function validateTechSession(headersOrToken) {
  const token = typeof headersOrToken === 'string'
    ? headersOrToken
    : ((headersOrToken && (headersOrToken['x-tech-token'] || headersOrToken['X-Tech-Token'])) || '').trim();
  if (!token || token.length < 32) return null;
  const sessStore = await blobsStore('cd1-tech-sessions');
  const key = 'tsess-' + token.slice(0, 16);
  const s = await sessStore.get(key, { type: 'json' }).catch(() => null);
  if (!s || Date.now() > s.expiresAt) return null;
  if (!crypto.timingSafeEqual(Buffer.from(s.token), Buffer.from(token))) return null;
  const techStore = await blobsStore('cd1-tech-accounts');
  const tech = await techStore.get('tech-' + s.techId, { type: 'json' }).catch(() => null);
  if (!tech || !tech.active) return null;
  return { ...s, tech };
}

// Technician assignment is decided only by resolveTechAssignment in
// lib/tech-dispatch-privacy.js (id-first; legacy names only when unique).
// The old synchronous bookingAssignedToTech helper was removed so no caller
// can fall back to a weaker, name-based rule.

module.exports = {
  blobsStore,
  listAllBlobs,
  fetchBlobRecords,
  readJsonStrong,
  StrongReadError,
  bookingRef,
  jsonCors,
  verifyAdminKey,
  hashPassword,
  verifyPassword,
  isWeakPassword,
  sanitizeText,
  generateInviteToken,
  generateTechId,
  findTechByEmail,
  findTechByInviteToken,
  createTechSession,
  validateTechSession,
  INVITE_TTL_MS,
  SESSION_TTL_MS,
};
