'use strict';

/**
 * TEMPORARY — production PostgreSQL lock diagnostic. Remove in the release
 * after the diagnostic has been run (see netlify/lib/lock-diagnostic.js).
 *
 * Order of checks (each refuses before the next runs; PostgreSQL is reached
 * only after all of them pass):
 *   1. POST only                                   → 405
 *   2. gate CD1_LOCK_DIAGNOSTIC_UNTIL open (≤ 2 h)  → 404 (indistinguishable from absent)
 *   3. Origin exactly https://cardetail1.com|www    → 403
 *   4. admin session (verifyAdminKey)               → 401 / 503
 *   5. explicit acknowledgement + fixed operation   → 400
 *   6. per-instance limits (1 in flight, 6/min)     → 429
 *   7. Postgres configured                          → 503
 *   8. global limit: 2 operations across ALL instances (synthetic slot
 *      locks, non-blocking try)                     → 429 diagnostic_capacity_reached
 * Responses carry no URL, host, credential, customer or booking data.
 */

const Diag = require('../lib/lock-diagnostic');

const ACKNOWLEDGEMENT = 'Run the synthetic lock diagnostic';
const TRUSTED_ORIGINS = new Set(['https://cardetail1.com', 'https://www.cardetail1.com']);

let overrides = {};
/** Test seam: { verifyAdminKey, deps } */
function setTestOverrides(o) { overrides = o || {}; }

function respond(statusCode, body) {
  return {
    statusCode,
    headers: {
      'Content-Type': 'application/json',
      'Cache-Control': 'no-store',
      'X-Robots-Tag': 'noindex, nofollow',
    },
    body: JSON.stringify(body),
  };
}

function header(event, name) {
  const want = name.toLowerCase();
  for (const [k, v] of Object.entries((event && event.headers) || {})) {
    if (String(k).toLowerCase() === want) return Array.isArray(v) ? v[0] : String(v || '');
  }
  return '';
}

function productionDeps() {
  const prismaLib = require('../lib/prisma');
  const engine = require('../lib/capacity-engine');
  return {
    prisma: prismaLib.tryGetPrisma(),
    createIsolatedClient: () => prismaLib.createIsolatedPrismaClient(),
    createLock: (opts) => engine.createPostgresLock(opts),
    lockPrefix: engine.LOCK_PREFIX,
    mechanism: () => prismaLib.connectionMechanism(),
  };
}

exports.handler = async (event) => {
  const handlerStart = Date.now();
  if (!event || event.httpMethod !== 'POST') return respond(405, { ok: false, error: 'method_not_allowed' });

  const gate = Diag.diagnosticGate(process.env, handlerStart);
  if (!gate.open) return respond(404, { ok: false, error: 'not_found' });

  if (!TRUSTED_ORIGINS.has(header(event, 'origin'))) return respond(403, { ok: false, error: 'origin_not_allowed' });

  const verify = overrides.verifyAdminKey || require('../lib/tech-security').verifyAdminKey;
  const auth = await verify(event.headers || {});
  if (!auth || !auth.ok) {
    const missing = auth && (auth.error === 'missing_admin_config' || auth.error === 'missing_admin_password_config');
    return respond(missing ? 503 : 401, { ok: false, error: missing ? 'admin_auth_unavailable' : 'unauthorized' });
  }

  let body;
  try { body = JSON.parse(event.body || '{}'); } catch { return respond(400, { ok: false, error: 'invalid_json' }); }
  if (!body || typeof body !== 'object' || Array.isArray(body)) return respond(400, { ok: false, error: 'invalid_body' });
  const allowedFields = new Set(['operation', 'acknowledge']);
  if (Object.keys(body).some((k) => !allowedFields.has(k))) return respond(400, { ok: false, error: 'unexpected_fields' });
  if (body.acknowledge !== ACKNOWLEDGEMENT) return respond(400, { ok: false, error: 'acknowledgement_required' });
  if (!Diag.OPERATIONS.includes(body.operation)) return respond(400, { ok: false, error: 'invalid_operation' });

  const admitted = Diag.admit(handlerStart);
  if (!admitted.ok) return respond(429, { ok: false, error: admitted.error });
  try {
    const deps = overrides.deps ? overrides.deps() : productionDeps();
    if (!deps.prisma) return respond(503, { ok: false, error: 'database_unconfigured' });
    deps.gateOpen = () => Diag.diagnosticGate(process.env, Date.now()).open;
    const instance = Diag.instanceInfo(handlerStart);
    const runOp = async () => {
      try {
        if (body.operation === 'basic') return await Diag.runBasic(deps);
        if (body.operation === 'contention') return await Diag.runContention(deps);
        if (body.operation === 'cumulative') return await Diag.runCumulative(deps);
        return await Diag.runHold(deps);
      } catch (err) {
        return { op: body.operation, result: 'fail', error: Diag.redact(err) };
      }
    };
    let slot;
    try {
      slot = await Diag.withGlobalSlot(deps, runOp);
    } catch (err) {
      return respond(503, { ok: false, error: 'database_unavailable', detail: Diag.redact(err) });
    }
    if (!slot.ok) return respond(429, { ok: false, error: slot.error });
    const out = slot.value;
    const totalMs = Date.now() - handlerStart;
    console.log('[lock-diagnostic]', JSON.stringify({ op: out.op, result: out.result, totalMs, statuses: (out.scenarios || []).map((s) => `${s.name}:${s.status}`) }));
    return respond(200, {
      ok: true,
      gateExpiresAt: new Date(gate.untilMs).toISOString(),
      instance,
      globalSlot: slot.slot,
      ...out,
      timings: { ...(out.timings || {}), functionInitMs: instance.functionInitMs, handlerTotalMs: totalMs },
    });
  } finally {
    Diag.release();
  }
};

exports.ACKNOWLEDGEMENT = ACKNOWLEDGEMENT;
exports.setTestOverrides = setTestOverrides;
