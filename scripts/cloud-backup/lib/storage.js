'use strict';

/**
 * Minimal, dependency-free object storage clients for the cloud backup runner.
 *   - GCS: JSON API with the Cloud Run service account token (metadata server); no key files.
 *   - R2:  S3-compatible API signed with AWS SigV4 (region "auto").
 * Both expose: put(key, buf, { ifAbsent, ifGeneration }) / get(key) / head(key) / list(prefix) / del(key, { ifGeneration }).
 * Writes of backup objects are always create-only (never overwrite). Only HTTP status, key and sizes are
 * ever logged; never credentials, signed URLs or object contents.
 */

const crypto = require('crypto');

const sha256 = (b) => crypto.createHash('sha256').update(b).digest('hex');
const hmac = (k, s) => crypto.createHmac('sha256', k).update(s).digest();

class HttpError extends Error {
  constructor(op, status, retryAfterMs) {
    super(`${op} HTTP ${status}`);
    this.status = status;
    this.retryAfterMs = retryAfterMs;
  }
}

function retryAfter(res) {
  const v = res.headers && res.headers.get && res.headers.get('retry-after');
  if (!v) return null;
  const s = Number(v);
  if (Number.isFinite(s)) return Math.min(s * 1000, 120000);
  const t = Date.parse(v);
  return Number.isFinite(t) ? Math.min(Math.max(t - Date.now(), 0), 120000) : null;
}

/** Bounded retry: 429/5xx/network only, honours Retry-After (capped 2 min). 4 attempts, 2s/8s/32s. */
async function withHttpRetry(fn, { attempts = 4, baseMs = 2000, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) } = {}) {
  for (let i = 1; ; i += 1) {
    try { return await fn(); } catch (err) {
      const status = err && err.status;
      const transient = status === 429 || (status >= 500 && status < 600) || (!status && /fetch failed|ECONNRESET|ETIMEDOUT|EAI_AGAIN|socket hang up|network/i.test(String(err && (err.message || err))));
      if (!transient || i >= attempts) throw err;
      await sleep(err.retryAfterMs != null ? err.retryAfterMs : baseMs * 4 ** (i - 1));
    }
  }
}

// ---------------------------------------------------------------- SigV4 (S3 / R2)

const enc = (s) => encodeURIComponent(s).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);

/**
 * Signs a request in place (AWS Signature Version 4). headers keys must be lower-case and include host.
 * Returns the Authorization header value.
 */
function sigv4({ method, path, query = {}, headers, payloadHash, accessKeyId, secretAccessKey, region, service, amzDate }) {
  const date = amzDate.slice(0, 8);
  const canonPath = path.split('/').map((p) => enc(decodeURIComponent(p))).join('/');
  const canonQuery = Object.keys(query).sort().map((k) => `${enc(k)}=${enc(String(query[k]))}`).join('&');
  const names = Object.keys(headers).map((h) => h.toLowerCase()).sort();
  const canonHeaders = names.map((h) => `${h}:${String(headers[h]).trim().replace(/\s+/g, ' ')}\n`).join('');
  const signed = names.join(';');
  const canonical = [method, canonPath, canonQuery, canonHeaders, signed, payloadHash].join('\n');
  const scope = `${date}/${region}/${service}/aws4_request`;
  const toSign = ['AWS4-HMAC-SHA256', amzDate, scope, sha256(canonical)].join('\n');
  const kSigning = hmac(hmac(hmac(hmac(`AWS4${secretAccessKey}`, date), region), service), 'aws4_request');
  const signature = crypto.createHmac('sha256', kSigning).update(toSign).digest('hex');
  return `AWS4-HMAC-SHA256 Credential=${accessKeyId}/${scope}, SignedHeaders=${signed}, Signature=${signature}`;
}

function r2Client({ endpoint, bucket, accessKeyId, secretAccessKey, fetchImpl = fetch, now = () => new Date() }) {
  if (!/^https:\/\/[a-z0-9.-]+$/.test(endpoint || '') || !bucket || !accessKeyId || !secretAccessKey) throw new Error('R2 configuration incomplete');
  const host = new URL(endpoint).host;
  async function call(op, method, key, { body, query = {}, extra = {} } = {}) {
    const payload = body || Buffer.alloc(0);
    const payloadHash = sha256(payload);
    const amzDate = now().toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');
    const path = `/${bucket}${key != null ? `/${key.split('/').map(enc).join('/')}` : ''}`;
    const headers = { host, 'x-amz-content-sha256': payloadHash, 'x-amz-date': amzDate, ...extra };
    headers.authorization = sigv4({ method, path, query, headers: { ...headers }, payloadHash, accessKeyId, secretAccessKey, region: 'auto', service: 's3', amzDate });
    delete headers.host;
    const qs = Object.keys(query).length ? `?${Object.keys(query).sort().map((k) => `${enc(k)}=${enc(String(query[k]))}`).join('&')}` : '';
    const res = await fetchImpl(`${endpoint}${path}${qs}`, { method, headers, body: body || undefined });
    return { res, op };
  }
  return {
    name: 'r2',
    /** ifAbsent (default): If-None-Match *; ifGeneration: If-Match <etag> (atomic compare-and-swap on R2). */
    async put(key, buf, { ifAbsent = true, ifGeneration = null } = {}) {
      const cond = ifGeneration != null ? { 'if-match': ifGeneration } : (ifAbsent ? { 'if-none-match': '*' } : {});
      return withHttpRetry(async () => {
        const { res } = await call('r2.put', 'PUT', key, { body: buf, extra: { 'content-type': 'application/octet-stream', ...cond } });
        if (res.status === 412) throw Object.assign(new HttpError('r2.put precondition', 412), { exists: true });
        if (res.status === 409) throw Object.assign(new HttpError('r2.put locked by bucket policy', 409), { locked: true });
        if (!res.ok) throw new HttpError('r2.put', res.status, retryAfter(res));
        return { key, bytes: buf.length, generation: res.headers && res.headers.get ? res.headers.get('etag') : null };
      });
    },
    async head(key) {
      return withHttpRetry(async () => {
        const { res } = await call('r2.head', 'HEAD', key);
        if (res.status === 404) return null;
        if (!res.ok) throw new HttpError('r2.head', res.status, retryAfter(res));
        return { generation: res.headers.get('etag'), size: Number(res.headers.get('content-length')) };
      });
    },
    async del(key, { ifGeneration } = {}) {
      if (ifGeneration != null) { const h = await this.head(key); if (!h) return false; if (h.generation !== ifGeneration) throw Object.assign(new HttpError('r2.del precondition', 412), { exists: true }); }
      return withHttpRetry(async () => {
        const { res } = await call('r2.del', 'DELETE', key);
        if (res.status === 409) throw Object.assign(new HttpError('r2.del locked by bucket policy', 409), { locked: true });
        if (!res.ok && res.status !== 404) throw new HttpError('r2.del', res.status, retryAfter(res));
        return res.status !== 404;
      });
    },
    async get(key) {
      return withHttpRetry(async () => {
        const { res } = await call('r2.get', 'GET', key);
        if (res.status === 404) return null;
        if (!res.ok) throw new HttpError('r2.get', res.status, retryAfter(res));
        return Buffer.from(await res.arrayBuffer());
      });
    },
    async list(prefix) {
      const keys = [];
      let token = null;
      do {
        const query = { 'list-type': '2', prefix, ...(token ? { 'continuation-token': token } : {}) };
        const xml = await withHttpRetry(async () => {
          const { res } = await call('r2.list', 'GET', null, { query });
          if (!res.ok) throw new HttpError('r2.list', res.status, retryAfter(res));
          return res.text();
        });
        for (const m of xml.matchAll(/<Key>([^<]+)<\/Key>/g)) keys.push(m[1].replace(/&amp;/g, '&'));
        const t = /<NextContinuationToken>([^<]+)<\/NextContinuationToken>/.exec(xml);
        token = /<IsTruncated>true<\/IsTruncated>/.test(xml) && t ? t[1] : null;
      } while (token);
      return keys.sort();
    },
  };
}

// ---------------------------------------------------------------- GCS (JSON API)

/** Cloud Run service-account access token from the metadata server; `scopes` requests non-default scopes (e.g. Drive). */
function metadataToken(fetchImpl = fetch, scopes = null) {
  let cached = null;
  return async () => {
    if (cached && cached.exp > Date.now() + 60000) return cached.token;
    const res = await fetchImpl(`http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token${scopes ? `?scopes=${encodeURIComponent(scopes)}` : ''}`, { headers: { 'Metadata-Flavor': 'Google' } });
    if (!res.ok) throw new HttpError('gcs.token', res.status);
    const j = await res.json();
    cached = { token: j.access_token, exp: Date.now() + (j.expires_in || 300) * 1000 };
    return cached.token;
  };
}

function gcsClient({ bucket, fetchImpl = fetch, token = metadataToken(fetchImpl) }) {
  if (!/^[a-z0-9][a-z0-9._-]{1,61}[a-z0-9]$/.test(bucket || '')) throw new Error('GCS bucket name invalid');
  const api = 'https://storage.googleapis.com';
  const o = (key) => encodeURIComponent(key);
  async function req(op, method, url, init = {}) {
    return withHttpRetry(async () => {
      const res = await fetchImpl(url, { method, ...init, headers: { authorization: `Bearer ${await token()}`, ...(init.headers || {}) } });
      if (res.status === 404 && method !== 'POST') return null;
      if (res.status === 412) throw Object.assign(new HttpError(`${op} precondition`, 412), { exists: true });
      if (!res.ok) throw new HttpError(op, res.status, retryAfter(res));
      return res;
    });
  }
  return {
    name: 'gcs',
    /** ifAbsent (default) = ifGenerationMatch=0; ifGeneration = replace only that generation. */
    async put(key, buf, { ifAbsent = true, ifGeneration = null } = {}) {
      const pre = ifGeneration != null ? `&ifGenerationMatch=${ifGeneration}` : (ifAbsent ? '&ifGenerationMatch=0' : '');
      const res = await req('gcs.put', 'POST', `${api}/upload/storage/v1/b/${bucket}/o?uploadType=media&name=${o(key)}${pre}`, { body: buf, headers: { 'content-type': 'application/octet-stream' } });
      const j = await res.json();
      return { key, bytes: buf.length, generation: String(j.generation) };
    },
    async head(key) {
      const res = await req('gcs.head', 'GET', `${api}/storage/v1/b/${bucket}/o/${o(key)}`);
      if (!res) return null;
      const j = await res.json();
      return { generation: String(j.generation), size: Number(j.size), updated: j.updated };
    },
    async get(key) {
      const res = await req('gcs.get', 'GET', `${api}/storage/v1/b/${bucket}/o/${o(key)}?alt=media`);
      return res ? Buffer.from(await res.arrayBuffer()) : null;
    },
    async del(key, { ifGeneration } = {}) {
      const res = await req('gcs.del', 'DELETE', `${api}/storage/v1/b/${bucket}/o/${o(key)}${ifGeneration ? `?ifGenerationMatch=${ifGeneration}` : ''}`);
      return !!res;
    },
    async list(prefix) {
      const keys = [];
      let page = '';
      do {
        const res = await req('gcs.list', 'GET', `${api}/storage/v1/b/${bucket}/o?prefix=${o(prefix)}&fields=items(name),nextPageToken${page ? `&pageToken=${o(page)}` : ''}`);
        const j = res ? await res.json() : {};
        for (const it of j.items || []) keys.push(it.name);
        page = j.nextPageToken || '';
      } while (page);
      return keys.sort();
    },
  };
}

module.exports = { metadataToken, sigv4, r2Client, gcsClient, withHttpRetry, HttpError, sha256 };
