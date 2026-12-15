#!/usr/bin/env node
'use strict';

/**
 * One-time owner consent for the Drive destination (docs/engineering/features/cloud-backup-runner.md §5).
 * Run by the OWNER on their own computer, signed in to the dedicated Cardetail1 Google account:
 *
 *   CD1_OAUTH_CLIENT_ID=... CD1_OAUTH_CLIENT_SECRET=... node scripts/cloud-backup/drive-consent.js \
 *     | gcloud secrets versions add <drive-oauth-secret> --data-file=-
 *
 * Desktop OAuth client, loopback redirect + PKCE, scope drive.file only, offline access. The resulting JSON
 * ({clientId, clientSecret, refreshToken}) goes to STDOUT only, so it can be piped straight into Secret
 * Manager without touching disk or the terminal history; progress goes to STDERR. Never commit or paste it.
 * The OAuth app must be "In production" (not "Testing"), otherwise Google expires the refresh token in 7 days.
 */

const http = require('http');
const crypto = require('crypto');

const SCOPE = 'https://www.googleapis.com/auth/drive.file';
const b64url = (b) => b.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

async function main() {
  const clientId = process.env.CD1_OAUTH_CLIENT_ID;
  const clientSecret = process.env.CD1_OAUTH_CLIENT_SECRET;
  if (!clientId || !clientSecret) { console.error('set CD1_OAUTH_CLIENT_ID and CD1_OAUTH_CLIENT_SECRET'); process.exit(2); }
  const verifier = b64url(crypto.randomBytes(48));
  const state = b64url(crypto.randomBytes(16));
  const server = http.createServer();
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const redirect = `http://127.0.0.1:${server.address().port}`;
  const url = `https://accounts.google.com/o/oauth2/v2/auth?${new URLSearchParams({
    client_id: clientId, redirect_uri: redirect, response_type: 'code', scope: SCOPE, access_type: 'offline', prompt: 'consent',
    code_challenge: b64url(crypto.createHash('sha256').update(verifier).digest()), code_challenge_method: 'S256', state,
  })}`;
  console.error(`Open this URL in the browser signed in to the Cardetail1 Google account:\n${url}\n`);
  const code = await new Promise((resolve, reject) => {
    server.on('request', (req, res) => {
      const u = new URL(req.url, redirect);
      if (u.searchParams.get('state') !== state) { res.end('state mismatch'); return; }
      res.end('Cardetail1: consent received. You can close this tab.');
      server.close();
      u.searchParams.get('code') ? resolve(u.searchParams.get('code')) : reject(new Error(u.searchParams.get('error') || 'no code'));
    });
  });
  const tok = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'authorization_code', code, client_id: clientId, client_secret: clientSecret, redirect_uri: redirect, code_verifier: verifier }).toString(),
  });
  const j = await tok.json();
  if (!tok.ok || !j.refresh_token) { console.error(`token exchange failed: ${j.error || tok.status}`); process.exit(1); }
  if (j.scope && j.scope.trim() !== SCOPE) { console.error(`unexpected scope granted: ${j.scope}`); process.exit(1); }
  process.stdout.write(JSON.stringify({ clientId, clientSecret, refreshToken: j.refresh_token }));
  console.error('\nrefresh token issued (drive.file only).');
}

main().catch((e) => { console.error(`drive-consent: ${e.message}`); process.exit(1); });
