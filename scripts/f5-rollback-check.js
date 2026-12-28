#!/usr/bin/env node
'use strict';
/**
 * F5 rollback gate (read-only). Run before deploying a release older than the
 * one that turned CD1_NOTIFICATION_DELIVERY_STATE on, AFTER the flag is off.
 *
 *   DIRECT_URL=<target> node scripts/f5-rollback-check.js [--json]
 *
 * The session is forced read-only (default_transaction_read_only=on,
 * lock_timeout=3s, statement_timeout=30s). Prints counts only: no phone,
 * address, content or id. The URL is never printed.
 *
 * Hard blockers (the release before F5 would send these again):
 *   sms_in_flight     SmsOutbox accepted, attempt started, no SID
 *   email_submitting  NotificationDelivery mid-call
 * Owner attention (safe for automatic paths; the release before F5 lets a
 * manual Quick Ops retry resend them, so prefer the F5 release with the flag off):
 *   sms_ambiguous_open, email_ambiguous_open, email_payload_held
 * Exit: 0 no hard blocker, 1 hard blocker, 2 usage/connection error.
 */

function readOnlyUrl(raw) {
  const u = new URL(raw);
  u.searchParams.delete('options');
  u.searchParams.set('options', '-c default_transaction_read_only=on -c lock_timeout=3000 -c statement_timeout=30000');
  return u.toString();
}

const QUERIES = {
  sms_in_flight: `select count(*)::int n from "SmsOutbox" where status = 'accepted' and "submitStartedAt" is not null and "providerMessageSid" is null`,
  sms_ambiguous_open: `select count(*)::int n from "SmsOutbox" where status = 'failed' and "ambiguousAt" is not null and "resolvedAt" is null`,
  email_submitting: `select count(*)::int n from "NotificationDelivery" where status = 'submitting'`,
  email_ambiguous_open: `select count(*)::int n from "NotificationDelivery" where status = 'ambiguous' and "resolvedAt" is null`,
  email_payload_held: `select count(*)::int n from "NotificationDelivery" where "requestPayload" is not null`,
};
const HARD = ['sms_in_flight', 'email_submitting'];

function verdict(counts) {
  const blockers = HARD.filter((k) => counts[k] > 0);
  const attention = Object.keys(QUERIES).filter((k) => !HARD.includes(k) && counts[k] > 0);
  return {
    ok: blockers.length === 0,
    blockers,
    attention,
    advice: blockers.length
      ? 'Wait: flag off, let the worker classify in-flight attempts (lease 60 s), run again.'
      : attention.length
        ? 'No automatic resend. Prefer the F5 release with the flag off as rollback target; with the release before F5, never use Quick Ops retry on these rows.'
        : 'No F5 record needs attention.',
  };
}

async function main(argv = process.argv.slice(2)) {
  const raw = process.env.DIRECT_URL || process.env.DATABASE_URL;
  if (!raw) { console.error('DIRECT_URL is required'); return 2; }
  const { Client } = require('pg');
  const c = new Client({ connectionString: readOnlyUrl(raw) });
  try {
    await c.connect();
    const ro = (await c.query("select current_setting('default_transaction_read_only') ro")).rows[0].ro;
    if (ro !== 'on') { console.error('session is not read-only'); return 2; }
    const counts = {};
    for (const [k, sql] of Object.entries(QUERIES)) counts[k] = (await c.query(sql)).rows[0].n;
    const v = verdict(counts);
    if (argv.includes('--json')) console.log(JSON.stringify({ counts, ...v }));
    else {
      for (const [k, n] of Object.entries(counts)) console.log(`${k.padEnd(22)} ${n}${HARD.includes(k) ? ' (hard)' : ''}`);
      console.log(v.ok ? 'PASS' : `FAIL: ${v.blockers.join(', ')}`);
      console.log(v.advice);
    }
    return v.ok ? 0 : 1;
  } catch (err) {
    console.error('connection or query failed:', String((err && err.code) || 'error'));
    return 2;
  } finally {
    await c.end().catch(() => {});
  }
}

if (require.main === module) main().then((code) => process.exit(code));

module.exports = { QUERIES, HARD, verdict, readOnlyUrl, main };
