'use strict';

// The only module allowed to load @netlify/blobs (enforced by
// tests/preview-storage-isolation.test.js).
//
// Netlify Blob stores are site-wide: deploy previews, branch deploys, CLI
// drafts and `netlify dev` would otherwise open the same stores as
// production. Unless the runtime is positively identified as production
// (see runtime-isolation.js), the real store is never opened: every read,
// list and write on the returned handle rejects.

// Static require so Netlify esbuild always bundles @netlify/blobs.
const blobs = require('@netlify/blobs');
const { runtimeIsolationState, blockedStore } = require('./runtime-isolation');

function storeNameOf(input) {
  if (typeof input === 'string') return input;
  if (input && typeof input === 'object' && typeof input.name === 'string') return input.name;
  return '';
}

function getStore(...args) {
  const state = runtimeIsolationState();
  if (!state.allowed) return blockedStore(storeNameOf(args[0]), state);
  return blobs.getStore(...args);
}

// Store-name listing for the operator backup script (scripts/blob-backup.js).
async function listStores(...args) {
  const state = runtimeIsolationState();
  if (!state.allowed) throw new Error('blob store listing blocked outside production runtime');
  return blobs.listStores(...args);
}

module.exports = { getStore, listStores };
