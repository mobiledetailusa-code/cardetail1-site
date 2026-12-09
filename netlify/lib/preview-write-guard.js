'use strict';

// deploy-preview and branch-deploy share the production blob store.
// Writes fail closed unless the caller is not in one of those contexts.
// A browser host, query parameter, or JSON field cannot clear the block.

const { deployContext, loadBakedDeployEnv } = require('./trusted-site-origin');

const SHARED_CONTEXTS = new Set(['deploy-preview', 'branch-deploy']);

const PREVIEW_MESSAGE = 'This is a preview. Nothing will be booked, charged, or sent.';

function contextOf(value) {
  return String(value || '').trim().toLowerCase();
}

function sharedPreviewContext() {
  let bakedCtx = '';
  try {
    const baked = loadBakedDeployEnv();
    bakedCtx = contextOf(baked && baked.CONTEXT);
  } catch {
    bakedCtx = '';
  }
  const liveCtx = contextOf(process.env.CONTEXT || process.env.NETLIFY_CONTEXT);
  if (SHARED_CONTEXTS.has(bakedCtx)) return bakedCtx;
  if (bakedCtx === 'production' && SHARED_CONTEXTS.has(liveCtx)) return liveCtx;
  if (!bakedCtx && SHARED_CONTEXTS.has(liveCtx)) return liveCtx;
  if (!bakedCtx && !liveCtx) {
    const inferred = deployContext();
    return SHARED_CONTEXTS.has(inferred) ? inferred : '';
  }
  return '';
}

function previewWriteBody(scope) {
  return {
    ok: false,
    error: 'preview_writes_disabled',
    scope: scope || 'write',
    stored: false,
    sent: false,
    message: PREVIEW_MESSAGE,
  };
}

function previewWriteResponse(scope, headers) {
  return {
    statusCode: 403,
    headers: Object.assign({
      'Content-Type': 'application/json',
      'Cache-Control': 'no-store',
    }, headers || {}),
    body: JSON.stringify(previewWriteBody(scope)),
  };
}

function refuseSharedWrite(scope, headers) {
  if (!sharedPreviewContext()) return null;
  return previewWriteResponse(scope, headers);
}

// Storage-layer backstop. The handler checks above cover the routes that were
// reviewed one by one; this covers every route, because all Blob stores and
// the Prisma client are opened through chokepoints that call into here.

const STORE_WRITE_METHOD = /^(set|delete)/;

function previewWriteBlockedError(scope, ctx) {
  const err = new Error('preview_writes_disabled');
  err.code = 'preview_writes_disabled';
  err.scope = scope || 'write';
  err.context = ctx;
  return err;
}

/**
 * Returns the store unchanged outside deploy-preview / branch-deploy.
 * Inside them, reads pass through and every set* / delete* method rejects.
 */
function guardSharedStore(store, storeName) {
  const ctx = sharedPreviewContext();
  if (!ctx || !store || typeof store !== 'object') return store;
  return new Proxy(store, {
    get(target, prop) {
      const value = Reflect.get(target, prop, target);
      if (typeof prop === 'string' && STORE_WRITE_METHOD.test(prop) && typeof value === 'function') {
        return async function blockedPreviewWrite() {
          console.warn('[preview-write-guard] blocked blob write', String(storeName || ''), prop, ctx);
          throw previewWriteBlockedError('blob:' + String(storeName || ''), ctx);
        };
      }
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

/** True when the shared production database must not be opened. */
function databaseBlockedInContext() {
  return !!sharedPreviewContext();
}

module.exports = {
  PREVIEW_MESSAGE,
  sharedPreviewContext,
  previewWriteBody,
  previewWriteResponse,
  refuseSharedWrite,
  guardSharedStore,
  databaseBlockedInContext,
  previewWriteBlockedError,
};
