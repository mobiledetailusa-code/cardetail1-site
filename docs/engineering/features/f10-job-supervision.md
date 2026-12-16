# F10 job supervision and 90-day operational events (LIVE 2026-12-16, deploy `6b22c90a`)

## Scheduled-function heartbeats
`netlify/lib/job-heartbeat.js` wraps all four production scheduled functions (`twilio-outbox-worker` */2, `request-expiry-sweep` */15, `confirm-analytics-recovery` */15, `attribution-retention-purge` daily). For **scheduled** invocations only (body carries `next_run`; manual calls never ping) it sends `/start`, then the success ping **only after** the handler returned a 2xx/3xx response, or `/fail` on an error response or exception. Healthchecks.io detects missed/overdue runs (period + grace) and interrupted runs (start without completion), and emails on failure and recovery; it runs off the owner's computer. Pings are bounded (2.5 s), never throw and carry no payload. Inactive until `CD1_HC_PING_KEY` (project ping key, secret, production context) is set; checks use slugs `cd1-job-<function>` and `?create=0`.

## 90-day event log
`netlify/lib/ops-event-log.js` stores allowlisted events in Blob store `cd1-ops-events` (`v1/YYYY-MM-DD/<time>-<rand>.json`): `job.run` (job, outcome, statusCode, durationMs; outbox successes are left to the heartbeat) and `security.admin_login_succeeded|failed|rate_limited` (reason only). No credentials, usernames, IPs, customer PII, message contents or request payloads; unknown fields and free text are dropped. Access: production functions via `guarded-blobs` and the site token only. Expiry: `attribution-retention-purge` deletes days older than 90 every day while `CD1_OPS_EVENT_LOG` is `1` or `expire` (`expire` = stop writing, keep aging out). Inactive until `CD1_OPS_EVENT_LOG=1`.

Backup-runner logs (Cloud Run) are retained 90 days in the infrastructure project's log bucket; backup jobs already report to Healthchecks.

## Status
Activated 2026-12-16 (#484 master `728020e2`, deploy `6b22ba6e`; #486 master `110bf63f`, deploy `6b22c90a` fixed event writes from scheduled functions via `tech-security.blobsStore` and added token-only failure reasons). Verified: `twilio-outbox-worker` and `confirm-analytics-recovery` heartbeats succeed and events persist. Partial failures (`ok:false` or a non-empty `degraded` list, e.g. F1 occupancy or reconciliation errors in `request-expiry-sweep`, failed commits in the retention purge) keep their HTTP status but send `/fail`, never a success ping. Disable procedure: runbooks §4 (F10 monitoring off).

## Remaining F10 gaps
- `request-expiry-sweep` heartbeat is DOWN by design of the check: genuine failure `reason=occupancy`. Root cause (pre-existing): `capacity-engine.strongIndexStore()` has no Blobs context in scheduled functions, so F1 occupancy reconciliation returns `incidents_unreadable` every run (0 open incidents, no current impact). Fix: PR #487 (not deployed).
- `attribution-retention-purge` heartbeat and event expiry: first run 2026-12-17 09:17Z.
- Backup exclusion: `cd1-ops-events` is classified `ephemeral` on master, but the backup runner is pinned to an older commit that exports unclassified stores by default, so the Windows daily Blob backup includes these events until the runner is synced.
- Netlify function logs themselves stay 7 days (plan limit); only the allowlisted events above are kept 90 days.
- No alert on error *rates* inside successful runs, Stripe webhook health or backend-connection saturation (uptime check covers DB reachability only).
- `cd1-ops-events` has no read UI; read with the site token (owner) only.
