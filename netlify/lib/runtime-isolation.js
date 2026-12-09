'use strict';

// Production-data gate for every deployed Function.
//
// Deploy previews, branch deploys, CLI drafts and `netlify dev` all receive
// production credentials (DATABASE_URL, Blob access, RESEND_API_KEY, ...),
// and Blob stores are site-wide. Inside the Netlify runtime this module
// therefore allows production storage, the production database and outbound
// network calls ONLY when the deploy is positively identified as production:
//
//   - the build-time snapshot (deploy-runtime-env.generated.js) says
//     CONTEXT=production, and
//   - the live CONTEXT, when Netlify supplies one, also says production.
//
// Anything else (deploy-preview, branch-deploy, dev, an empty stub, an
// unknown value) fails closed. The documented production release
// (`netlify deploy --prod --build --context production`) bakes
// CONTEXT=production, so production keeps working.
//
// Outside the deployed Netlify runtime (unit tests, operator scripts and
// `netlify dev` on the owner's machine) this gate is open; tests are isolated
// by netlify/lib/test-isolation.js and `netlify dev` by removing production
// secrets from the dev context (credential-context restriction plan).
// Loopback requests are never blocked: they cannot leave the machine.

const PRODUCTION = 'production';
const BLOCKED_ERROR = 'non_production_runtime_blocked';

let egressInstalled = false;

function norm(value) {
  return String(value || '').trim().toLowerCase();
}

function loadBakedContext() {
  try {
    // Same snapshot (and test hook) the rest of the codebase uses.
    const baked = require('./trusted-site-origin').loadBakedDeployEnv();
    return norm(baked && baked.CONTEXT);
  } catch {
    return '';
  }
}

/** Deployed Functions run on Lambda; `netlify dev` (NETLIFY_DEV) is local. */
function inNetlifyRuntime(env = process.env) {
  if (env.NETLIFY_DEV) return false;
  return !!(env.AWS_LAMBDA_FUNCTION_NAME || env.LAMBDA_TASK_ROOT || env.NETLIFY);
}

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);

function isLoopback(host) {
  const name = String(host || '').toLowerCase().replace(/:\d+$/, '');
  return LOOPBACK_HOSTS.has(name) || /^127\.\d+\.\d+\.\d+$/.test(name);
}

function runtimeIsolationState(env = process.env) {
  const runtime = inNetlifyRuntime(env) ? 'netlify' : 'local';
  const bakedContext = loadBakedContext();
  const liveContext = norm(env.CONTEXT || env.NETLIFY_CONTEXT);
  let allowed = true;
  let reason = 'local_runtime';
  if (runtime === 'netlify') {
    if (bakedContext !== PRODUCTION) {
      allowed = false;
      reason = bakedContext ? `baked_context_${bakedContext}` : 'baked_context_missing';
    } else if (liveContext && liveContext !== PRODUCTION) {
      allowed = false;
      reason = `live_context_${liveContext}`;
    } else {
      reason = 'production';
    }
  }
  return { runtime, bakedContext, liveContext, allowed, reason };
}

function productionDataAllowed(env = process.env) {
  return runtimeIsolationState(env).allowed;
}

function blockedError(scope, state) {
  const err = new Error(BLOCKED_ERROR);
  err.code = BLOCKED_ERROR;
  err.scope = scope || 'runtime';
  err.reason = state ? state.reason : '';
  return err;
}

/**
 * A Blob store stand-in for blocked runtimes. Every method rejects, so the
 * real store is never opened and nothing is read from or written to
 * production storage.
 */
function blockedStore(storeName, state) {
  const scope = 'blob:' + String(storeName || '');
  return new Proxy({}, {
    get(_target, prop) {
      if (prop === 'then') return undefined; // not a thenable
      if (typeof prop !== 'string') return undefined;
      return async function blockedStoreOperation() {
        console.warn('[runtime-isolation] blocked blob', prop, String(storeName || ''), state.reason);
        throw blockedError(scope, state);
      };
    },
  });
}

function hostOf(input) {
  try {
    if (typeof input === 'string') return new URL(input).host;
    if (input && typeof input.url === 'string') return new URL(input.url).host;
    if (input && typeof input.href === 'string') return new URL(input.href).host;
  } catch {
    /* fall through */
  }
  return '';
}

/**
 * In a blocked runtime, replace global fetch so no outbound request
 * (email, payments, CRM, AI, maps, analytics) leaves the Function.
 * No-op in production and locally.
 */
function installEgressGuard(env = process.env, target = globalThis) {
  const state = runtimeIsolationState(env);
  if (state.allowed) return false;
  if (target.__cd1EgressGuard) return true;
  const original = typeof target.fetch === 'function' ? target.fetch : null;
  const guarded = async function isolatedFetch(input, init) {
    if (original && isLoopback(hostOf(input))) return original.call(this, input, init);
    console.warn('[runtime-isolation] blocked outbound request', hostOf(input), state.reason);
    throw blockedError('egress:' + hostOf(input), state);
  };
  guarded.__cd1Original = original;
  target.fetch = guarded;
  target.__cd1EgressGuard = { reason: state.reason };
  if (target === globalThis) egressInstalled = true;
  return true;
}

/** Call at the top of every Function module (enforced by inventory test). */
function enforceRuntimeIsolation() {
  installEgressGuard();
  return runtimeIsolationState();
}

function assertProductionData(scope) {
  const state = runtimeIsolationState();
  if (!state.allowed) throw blockedError(scope, state);
}

function __egressInstalledForTests() {
  return egressInstalled;
}

module.exports = {
  BLOCKED_ERROR,
  runtimeIsolationState,
  productionDataAllowed,
  assertProductionData,
  blockedStore,
  installEgressGuard,
  enforceRuntimeIsolation,
  __egressInstalledForTests,
};

enforceRuntimeIsolation();
