'use strict';

/**
 * Google Drive destination for encrypted backups (owner-accessible recovery copy).
 *
 * Auth, Workspace (approved in principle 2026-12-14): the job identity impersonates a dedicated writer
 * service account (keyless generateAccessToken) that is a CONTRIBUTOR of one dedicated Shared Drive:
 * it can create, list and download, but cannot trash or delete. Retention uses a separate identity
 * (Content manager) in the separate drive-retention job. Membership is the boundary; drive.file only
 * narrows the token. Secondary path: metadata-server token with ?scopes= (not documented for Cloud Run).
 * Fallback (Google One accounts only): OAuth 2.0 user refresh token, scope `https://www.googleapis.com/auth/drive.file` ONLY: the runner sees and manages only
 * files it created itself, never the rest of the Drive. On a Workspace account a Shared Drive + service
 * account is possible instead (see docs); a Google One account has no Shared Drives and service accounts
 * have no storage quota, so the user token is the only unattended option there.
 *
 * The refresh token, client id and client secret arrive as one JSON env var (Secret Manager). Access
 * tokens live only in memory. `invalid_grant` (revoked/expired consent) is a configuration error, never
 * retried, and surfaces through the heartbeat as "Drive re-consent required".
 *
 * Files: one app-created folder; each object is a file named by the key's basename with
 * appProperties { cd1Key, sha256 }. Drive reports sha256Checksum server-side; the runner additionally
 * downloads and re-hashes every upload. Retention (A7b) is decided by lib/drive-retention.js; this client
 * only offers the primitives (inventory, meta, download, trash, remove).
 */

const { withHttpRetry, HttpError, metadataToken } = require('./storage');
const SCOPE = 'https://www.googleapis.com/auth/drive.file';

/**
 * Keyless token for another service account (IAM Credentials generateAccessToken). The caller's own
 * metadata-server token (cloud-platform) authorizes the call; the caller needs
 * roles/iam.serviceAccountTokenCreator on the TARGET account only. No JSON keys, no domain-wide delegation.
 * Used to keep identities apart: the job identity holds no Drive role; the writer identity is a Shared
 * Drive Contributor (cannot trash/delete); the retention identity is a Content manager used only by the
 * separate drive-retention job.
 */
function impersonatedToken({ target, scope, fetchImpl = fetch, base = metadataToken(fetchImpl) }) {
  if (!/^[a-z0-9-]+@[a-z0-9-]+\.iam\.gserviceaccount\.com$/.test(target || '')) throw new Error('impersonation target must be a service account address');
  let cached = null;
  return async () => {
    if (cached && cached.exp > Date.now() + 60000) return cached.token;
    const res = await fetchImpl(`https://iamcredentials.googleapis.com/v1/projects/-/serviceAccounts/${encodeURIComponent(target)}:generateAccessToken`, {
      method: 'POST', headers: { authorization: `Bearer ${await base()}`, 'content-type': 'application/json' },
      body: JSON.stringify({ scope: [scope], lifetime: '900s' }),
    });
    if (!res.ok) throw new HttpError('drive.impersonate', res.status);
    const j = await res.json();
    cached = { token: j.accessToken, exp: Date.parse(j.expireTime) || Date.now() + 300000 };
    return cached.token;
  };
}

const API = 'https://www.googleapis.com/drive/v3';
const UPLOAD = 'https://www.googleapis.com/upload/drive/v3/files';
const FOLDER_MIME = 'application/vnd.google-apps.folder';
const q = (s) => String(s).replace(/\\/g, '\\\\').replace(/'/g, "\\'");

function oauthToken({ clientId, clientSecret, refreshToken }, fetchImpl) {
  let cached = null;
  return async () => {
    if (cached && cached.exp > Date.now() + 60000) return cached.token;
    const res = await fetchImpl('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'refresh_token', client_id: clientId, client_secret: clientSecret, refresh_token: refreshToken }).toString(),
    });
    if (!res.ok) {
      let code = '';
      try { code = (await res.json()).error || ''; } catch { /* body not JSON */ }
      if (code === 'invalid_grant') throw Object.assign(new Error('Drive re-consent required (refresh token revoked or expired)'), { code: 'REAUTH', status: 400 });
      throw new HttpError('drive.token', res.status);
    }
    const j = await res.json();
    cached = { token: j.access_token, exp: Date.now() + (j.expires_in || 300) * 1000 };
    return cached.token;
  };
}

function driveClient({ oauth, sharedDriveId = null, impersonate = null, scope = SCOPE, folderName = 'Cardetail1 Backups (encrypted)', fetchImpl = fetch, token }) {
  if (![SCOPE, 'https://www.googleapis.com/auth/drive'].includes(scope)) throw new Error('Drive scope must be drive.file or drive');
  if (sharedDriveId != null && !/^[A-Za-z0-9_-]{10,}$/.test(sharedDriveId)) throw new Error('Shared Drive id invalid');
  if (!token && !sharedDriveId && !(oauth && oauth.clientId && oauth.clientSecret && oauth.refreshToken)) throw new Error('Drive configuration incomplete (Shared Drive id or OAuth)');
  const getToken = token
    || (sharedDriveId && impersonate ? impersonatedToken({ target: impersonate, scope, fetchImpl }) : null)
    || (sharedDriveId ? metadataToken(fetchImpl, scope) : oauthToken(oauth, fetchImpl));
  // Shared Drive requests must opt in explicitly; listing is restricted to that one drive.
  const all = sharedDriveId ? '&supportsAllDrives=true' : '';
  const corpus = sharedDriveId ? `&corpora=drive&driveId=${sharedDriveId}&includeItemsFromAllDrives=true&supportsAllDrives=true` : '&spaces=drive';
  let folderId = null;

  async function req(op, url, init = {}) {
    return withHttpRetry(async () => {
      const res = await fetchImpl(url, { ...init, headers: { authorization: `Bearer ${await getToken()}`, ...(init.headers || {}) } });
      if (res.status === 404) return null;
      // Drive rate limits arrive as 403 with reason rateLimitExceeded/userRateLimitExceeded: retry those.
      if (res.status === 403) {
        let reason = '';
        try { reason = JSON.stringify(await res.json()); } catch { /* ignore */ }
        if (/rateLimitExceeded|userRateLimitExceeded/.test(reason)) throw new HttpError(`${op} rate limited`, 429);
        if (/storageQuotaExceeded/.test(reason)) throw Object.assign(new HttpError(`${op} Drive storage quota exceeded`, 403), { quota: true });
      }
      if (!res.ok) throw new HttpError(op, res.status);
      return res;
    });
  }

  async function files(query, fields = 'id,name,appProperties,sha256Checksum,size,createdTime') {
    const out = [];
    let page = '';
    do {
      const url = `${API}/files?pageSize=1000${corpus}&fields=nextPageToken,files(${fields})&q=${encodeURIComponent(query)}${page ? `&pageToken=${encodeURIComponent(page)}` : ''}`;
      const j = await (await req('drive.list', url)).json();
      out.push(...(j.files || []));
      page = j.nextPageToken || '';
    } while (page);
    return out;
  }

  async function folder() {
    if (folderId) return folderId;
    const found = await files(`mimeType='${FOLDER_MIME}' and name='${q(folderName)}' and trashed=false`);
    if (found.length) { folderId = found.sort((a, b) => a.createdTime.localeCompare(b.createdTime))[0].id; return folderId; }
    const res = await req('drive.mkdir', `${API}/files?fields=id${all}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: folderName, mimeType: FOLDER_MIME, ...(sharedDriveId ? { parents: [sharedDriveId] } : {}) }) });
    folderId = (await res.json()).id;
    return folderId;
  }

  async function find(key) {
    const parent = await folder();
    const hits = await files(`'${parent}' in parents and trashed=false and appProperties has { key='cd1Key' and value='${q(key)}' }`);
    return hits[0] || null;
  }

  return {
    name: 'drive',
    async put(key, buf, { sha256 } = {}) {
      if (await find(key)) throw Object.assign(new HttpError('drive.put exists', 412), { exists: true });
      const meta = { name: key.split('/').pop(), parents: [await folder()], appProperties: { cd1Key: key, ...(sha256 ? { sha256 } : {}) } };
      const boundary = `cd1${Date.now().toString(36)}`;
      const body = Buffer.concat([
        Buffer.from(`--${boundary}\r\ncontent-type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(meta)}\r\n--${boundary}\r\ncontent-type: application/octet-stream\r\n\r\n`),
        buf, Buffer.from(`\r\n--${boundary}--`),
      ]);
      const res = await req('drive.put', `${UPLOAD}?uploadType=multipart&fields=id,sha256Checksum,size${all}`, { method: 'POST', headers: { 'content-type': `multipart/related; boundary=${boundary}` }, body });
      const j = await res.json();
      if (sha256 && j.sha256Checksum && j.sha256Checksum !== sha256) throw new Error(`drive server checksum mismatch for ${key}`);
      return { key, bytes: buf.length, generation: j.id };
    },
    async get(key) {
      const f = await find(key);
      if (!f) return null;
      const res = await req('drive.get', `${API}/files/${f.id}?alt=media${all}`);
      return res ? Buffer.from(await res.arrayBuffer()) : null;
    },
    async list(prefix) {
      const parent = await folder();
      return (await files(`'${parent}' in parents and trashed=false`)).map((f) => (f.appProperties || {}).cd1Key).filter((k) => k && k.startsWith(prefix)).sort();
    },
    // ---- Retention primitives (drive-retention job only; scripts/cloud-backup/lib/drive-retention.js
    // decides what may be removed). They never create the folder and never act outside it.
    /** Every backup folder with the configured name, oldest first (retention refuses 0 or > 1). */
    async backupFolders() {
      const found = await files(`mimeType='${FOLDER_MIME}' and name='${q(folderName)}' and trashed=false`, RETENTION_FIELDS);
      return found.sort((a, b) => String(a.createdTime).localeCompare(String(b.createdTime)));
    },
    /** Full metadata of the folder's direct children; `trashed` selects the live set or the trash. */
    async inventory(parentId, { trashed = false } = {}) {
      return files(`'${q(parentId)}' in parents and trashed=${trashed ? 'true' : 'false'}`, RETENTION_FIELDS);
    },
    /** Fresh metadata of one file (null when it no longer exists). */
    async meta(id) {
      const res = await req('drive.meta', `${API}/files/${encodeURIComponent(id)}?fields=${RETENTION_FIELDS}${all}`);
      return res ? res.json() : null;
    },
    async download(id) {
      const res = await req('drive.get', `${API}/files/${encodeURIComponent(id)}?alt=media${all}`);
      return res ? Buffer.from(await res.arrayBuffer()) : null;
    },
    /** Moves one file to the Shared Drive trash (Content manager). Returns false when already gone. */
    async trash(id) {
      const res = await req('drive.trash', `${API}/files/${encodeURIComponent(id)}?fields=id${all}`, { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ trashed: true }) });
      return res !== null;
    },
    /** Permanently deletes one file, skipping the trash (Shared Drive Manager only). False when already gone. */
    async remove(id) {
      const res = await req('drive.delete', `${API}/files/${encodeURIComponent(id)}?supportsAllDrives=true`, { method: 'DELETE' });
      return res !== null;
    },
  };
}

const RETENTION_FIELDS = 'id,name,mimeType,parents,trashed,appProperties,sha256Checksum,size,createdTime,modifiedTime';

module.exports = { driveClient, oauthToken, impersonatedToken, SCOPE };
