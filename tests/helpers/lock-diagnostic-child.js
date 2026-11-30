'use strict';

/**
 * Child process for the cross-process diagnostic test: an independent
 * execution context (own module instance, own Prisma client and pool) that
 * calls the real handler once and prints the JSON response.
 * Runs under the test-isolation preload; DATABASE_URL must be the verified
 * disposable database passed by the parent test.
 */

const fn = require('../../netlify/functions/capacity-lock-diagnostic');

(async () => {
  const res = await fn.handler({
    httpMethod: 'POST',
    headers: { origin: 'https://cardetail1.com', 'x-admin-key': process.env.LOCK_DIAG_TEST_TOKEN },
    body: JSON.stringify({ operation: process.env.LOCK_DIAG_TEST_OP || 'hold', acknowledge: fn.ACKNOWLEDGEMENT }),
  });
  process.stdout.write(JSON.stringify({ statusCode: res.statusCode, body: JSON.parse(res.body) }));
  try { await require('../../netlify/lib/prisma').getPrisma().$disconnect(); } catch { /* ignore */ }
})().catch((err) => {
  process.stdout.write(JSON.stringify({ statusCode: 0, error: String(err && err.message || err).slice(0, 120) }));
  process.exitCode = 1;
});
