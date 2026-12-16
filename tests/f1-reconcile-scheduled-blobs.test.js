'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');

function withStubbedBlobs(getStore, fn) {
  const gb = require.resolve('../netlify/lib/guarded-blobs');
  const ti = require.resolve('../netlify/lib/test-isolation');
  const saved = { gb: require.cache[gb], ti: require.cache[ti] };
  require.cache[gb] = { id: gb, filename: gb, loaded: true, exports: { getStore } };
  require.cache[ti] = { id: ti, filename: ti, loaded: true, exports: { assertBlobsAccessAllowed() {} } };
  const env = { ...process.env };
  return Promise.resolve(fn()).finally(() => {
    process.env = env;
    for (const [k, p] of [['gb', gb], ['ti', ti]]) { if (saved[k]) require.cache[p] = saved[k]; else delete require.cache[p]; }
  });
}

const missing = () => Object.assign(new Error('no blobs context'), { name: 'MissingBlobsEnvironmentError' });

test('scheduled function without Blobs context falls back to site credentials (strong)', () => withStubbedBlobs((opts) => {
  if (!opts.token) throw missing();
  return { opts };
}, async () => {
  Object.assign(process.env, { NETLIFY: 'true', NETLIFY_SITE_ID: 'site-x', NETLIFY_AUTH_TOKEN: 'tok-x' });
  const s = await require('../netlify/lib/capacity-engine').strongIndexStore();
  assert.equal(s.opts.consistency, 'strong');
  assert.equal(s.opts.siteID, 'site-x');
}));

test('runtime context is preferred when present; other errors still throw', () => withStubbedBlobs((opts) => ({ opts }), async () => {
  Object.assign(process.env, { NETLIFY: 'true', NETLIFY_SITE_ID: 'site-x', NETLIFY_AUTH_TOKEN: 'tok-x' });
  const s = await require('../netlify/lib/capacity-engine').strongIndexStore();
  assert.equal(s.opts.token, undefined);
}).then(() => withStubbedBlobs(() => { throw new Error('boom'); }, async () => {
  Object.assign(process.env, { NETLIFY: 'true', NETLIFY_SITE_ID: 'site-x', NETLIFY_AUTH_TOKEN: 'tok-x' });
  await assert.rejects(require('../netlify/lib/capacity-engine').strongIndexStore(), /boom/);
})));
