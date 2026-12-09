'use strict';

// The only module allowed to load @netlify/blobs (enforced by
// tests/preview-storage-isolation.test.js).
//
// Netlify Blob stores are site-wide: deploy previews and branch deploys open
// the same stores as production. In those contexts every store handed out
// here rejects set* / delete* calls, whatever route asked for it. Reads still
// work, so previews can render. Production and local runs get the plain store.

// Static require so Netlify esbuild always bundles @netlify/blobs.
const blobs = require('@netlify/blobs');
const { guardSharedStore } = require('./preview-write-guard');

function storeNameOf(input) {
  if (typeof input === 'string') return input;
  if (input && typeof input === 'object' && typeof input.name === 'string') return input.name;
  return '';
}

function getStore(...args) {
  return guardSharedStore(blobs.getStore(...args), storeNameOf(args[0]));
}

module.exports = { getStore };
