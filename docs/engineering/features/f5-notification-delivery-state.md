# Feature map: F5 minimum (notification delivery state)

State: released 2026-12-28 as deploy `6b31c140` (master `0f51ad46`, #511) with the flag absent; migration `20261228120000_f5_notification_delivery_state` applied in production 01:53:08Z. Not activated. Owner-approved scope 2026-12-27.

| Section | Content |
|---|---|
| Entry points | `twilio-outbox-worker` (scheduled, every 2 min): SMS drain plus the e-mail retry step. `twilio-status-callback`: reads the attempt identity `o`/`a` from the signed callback URL. `admin-notification-deliveries` (admin session): list and manual resolution. Page `admin-deliveries.html`. Retention runs inside the daily `attribution-retention-purge` job |
| Libraries | `notification-delivery-state.js` (gate, classification, display states), `email-delivery.js` (tracked Resend sends), `notification-delivery-admin.js` (owner view), `notification-retention.js` (180 days). Changed: `sms-outbox.js`, `twilio-provider.js`, `booking-transactional-notifications.js`, `crm-assisted-booking.js`, `update-booking.js`, `notification-delivery.js`, `quick-ops-assign.js`, `admin-quick-ops-actions.js`, `review-request-lifecycle.js` |
| Data ownership | `SmsOutbox` (no new status value; ambiguous = `failed` + `ambiguousAt`; new columns: `submitAttemptId`, `submitStartedAt`, `submitBodyHash`, `ambiguousAt`, `resolvedAt`, `resolvedBy`, `resolution`, `purgedAt`). New table `NotificationDelivery` (one row per transactional e-mail key; recipient stored only as a hash). `AuditEvent` rows `notification.delivery_resolved` |
| Parameters | Resend idempotency window 24 h (documented); automatic e-mail retries stop at 23 h; lease 60 s; up to 5 attempts; e-mail request timeout 10 s; retention 180 days |
| Flags | `CD1_NOTIFICATION_DELIVERY_STATE` (`true` = on; absent = off). See "Gate on / gate off" |
| Tests | `tests/f5-notification-delivery-state.test.js` (no database) and `tests/f5-notification-delivery-postgres.test.js` (PostgreSQL: identity before the call, interruption, concurrency, callbacks out of order, idempotency window and expiry, retention, owner view, rollback). Run: `node --require ./tests/support/test-isolation.cjs --test tests/f5-notification-delivery*.test.js` with `DATABASE_URL` on a disposable database |

## What it fixes
| Case | Before | With the gate on |
|---|---|---|
| Twilio accepts, the function stops before saving the SID | The lease expires and the text is sent again | The attempt identity was saved first; the row is never claimed again, becomes `ambiguous`, and Twilio's callback (which names the attempt) binds the SID |
| Twilio 5xx or timeout | Retried (5xx) or failed without knowing | `ambiguous`; never retried automatically |
| Resend timeout or network error | `failed (retryable)`; repair or manual retry sends again | `ambiguous`; retried only inside the 24 h window with the same `Idempotency-Key` and the exact stored request (Resend returns the original result instead of sending twice) |
| E-mail claim older than 60 s | Reclaimed and sent again | The Postgres lease decides; an interrupted call is `ambiguous` |
| Definite e-mail failure (429) | No scheduled retry | Retried by the worker inside the window; afterwards `failed` |
| Visibility | None | `admin-deliveries.html` |
| Retention | Phone and template data kept forever | Purged after 180 days for settled rows |

## Rules
- The identity of each send (attempt id, start time, body hash for SMS; row, lease, attempt count and stored request for e-mail) is written before the provider call. Without the database nothing is sent.
- A missing record at the provider is never proof that nothing was sent. An ambiguous SMS only moves on through a status callback bound to its attempt, or an owner resolution.
- Automatic e-mail retries happen only inside Resend's 24-hour idempotency window (stopping at 23 h), only with the stored request, byte for byte. After that an ambiguous e-mail waits for the owner.
- Provider acceptance is not delivery. Texts show "accepted by provider" until Twilio reports delivered; e-mails never show delivered (no Resend webhook in F5 minimum).
- STOP and consent are unchanged: checked at send time; owner resolution never sends.
- Retention removes the phone number and template data of settled SMS rows after 180 days (delivered; failed for a system reason; or resolved by the owner). It keeps unresolved rows, every idempotency key, STOP suppressions, financial records and audit events.

## Gate on / gate off
- **Always active once deployed (gate on or off):** no claim takes a row whose attempt started; an interrupted attempt is classified `ambiguous`; `ambiguous` ledger and claim entries are terminal; a status callback naming an attempt binds its SID; Quick Ops retry and cancel paths never reset or cancel a started or ambiguous row. So turning the gate off never re-sends a row already classified as ambiguous.
- **Only with the gate on:** writing the attempt identity, the ambiguous classification of provider errors, tracked e-mail, the e-mail retry step, the owner view and the retention step.
- **Release order:** the migration must be applied before the code is deployed (Prisma reads the new columns). Same procedure as #505: Event A (migration), Event B (deploy).

## Direct Resend calls (13) classified
| Path | Recipient | In F5 minimum? |
|---|---|---|
| `booking-transactional-notifications` (all lifecycle e-mails, including CRM `emitRequestReceived` and confirmations) | customer | **Yes** (dispatcher `sendTransactionalEmail`) |
| `crm-assisted-booking` proposal e-mail | customer | **Yes** (CRM dependency) |
| `update-booking` confirmation fallback | customer | **Yes** (confirmation path) |
| `auction-ops` | technicians, owner | No (F5.1) |
| `ops-stability-alerts` | owner | No |
| `recovery-communications` | customer (manual tool, dry-run by default) | No |
| `service-issue-notifications` | owner | No |
| `customer-portal-auth` magic link | customer (login code; a repeat is harmless) | No |
| `request-cancellation`, `stripe-webhook`, `submit-authorization`, `submit-customer-action`, `submit-inquiry` | owner | No |
| `submit-booking` admin booking alert | owner | No |
| `welcome-lead-capture` | owner and lead (offer) | No |

## Known limitations
- No Resend webhook: bounces stay visible only in the Resend dashboard (F5.1).
- Owner resolution records a decision; it does not resend. A resend uses the existing paths (new idempotency key).
- An ambiguous SMS whose message was never created stays ambiguous until the owner resolves it.
- The booking's own notification ledger (Blob) records the outcome of the request that sent the e-mail. If the worker later turns an ambiguous e-mail into accepted, the booking ledger still says ambiguous; the deliveries page (Postgres) is authoritative.
- One owner login: resolutions are recorded as `admin:<username>` until staff roles exist.

## Stored states (rollback compatible)
No value is added to an existing enum, so the release before F5 reads every row:
- **Ambiguous SMS** = `status = failed` + `ambiguousAt` set. Distinct from a definite failure (`ambiguousAt` null). Twilio reporting on the attempt sets `resolution = provider_reported` (resolver `twilio`); an owner resolution keeps its own value.
- **Ambiguous e-mail in the booking ledger and claim store (Blob)** = `status = suppressed` + `ambiguous: true`, reason `delivery_unknown`. `suppressed` is final for every release; F5 shows it as ambiguous, never as an opt-out. `NotificationDelivery` (new table, own enum) holds the full state.
- **Owner resend (Quick Ops technician retry, arrival, payment link, extra approval):** a plain failure keeps the existing rule. An ambiguous text is resent only after Twilio reported a failure or the owner recorded "confirmed not received"; the resend clears the ambiguity and the resolution. Other resolutions refuse with `delivery_resolved`. Quick Ops messages say "delivery is unconfirmed: it may have been sent", never "not sent".

## Rollback
Targets, in order:
1. **Gate off** (`CD1_NOTIFICATION_DELIVERY_STATE` absent, then the usual republish). New sends take the legacy path. Every cycle still: classifies in-flight SMS attempts and interrupted e-mail calls as ambiguous; closes e-mail rows past the window and clears their stored request. Nothing pending is sent (test "Rollback: flag OFF after real use").
2. **The F5 release deployed with the gate absent (Event B) = the compatible intermediate release.** It is the safe rollback target after activation: same code with the gate off. Its flag-independent paths (claims filter, sweep, callback binding, ledger/claim final states, Quick Ops guard, e-mail settle step) are observed during Event B, before any activation.
3. **The release before F5** (last resort), only when `node scripts/f5-rollback-check.js` (read-only) prints PASS **after** the gate has been off long enough for in-flight attempts to settle:
   - hard blockers (must be 0): `sms_in_flight` (that release would send these again), `email_submitting`;
   - owner attention (safe for automatic paths): `sms_ambiguous_open`, `email_ambiguous_open`, `email_payload_held`. That release lets a manual Quick Ops retry or a repeated arrival/payment-link action resend an ambiguous text, and does not clear stored e-mail requests: while on it, never use those actions for listed bookings; return to target 2 as soon as possible.
   - Waiting a fixed number of worker cycles is not the criterion: the gate's counts are.
4. The migration stays (additive, nullable columns and a new table).

Validated 2026-12-28 by running the release before F5 (`0aa0925d`) against a database migrated by this PR and holding F5 records: ambiguous SMS read/drained/claimed/re-enqueued/cancelled with no error and no send; late callbacks change nothing; the ambiguous e-mail ledger and claim are final (re-emission sends nothing); an in-flight row IS resent and a manual technician retry IS resent (why the gate and the rule above exist).

## Acceptance (owner-approved criteria)
The criteria are split by when they can be checked. None of the "after activation" tests can run while the gate is absent, and none of them replaces a "before activation" criterion.

### Before activation (gate absent, deploy `6b31c140` or later)
1. Exact-head CI 6/6 and the PostgreSQL tests green. **Met.**
2. Migration applied with zero drift and a same-day backup (separate authorization). **Met** 2026-12-28.
3. Event observation under release-policy.md (T4), opened 2026-12-28 02:12Z, **cap 2027-01-11**. A time span or a send count is never acceptance by itself. Paths that do not run for real close as "not exercised" and become permanent daily checks:
   - first real SMS with a `delivered` callback;
   - first real transactional e-mail;
   - first real Quick Ops action (retry, arrival or payment link);
   - `attribution-retention-purge` run after the release (**met** 2026-12-28 09:17Z);
   - every day: 0 duplicate SMS/e-mail, 0 rows with `submitStartedAt` or `ambiguousAt` (daily check, still running).
4. Same-day `SUMMARY COMPLETE` backup on the activation day, and separate owner authorization.

### After controlled activation (gate on; each is a test of its own, in this order)
1. Attempt identity written before the provider call on the first real SMS and the first real e-mail; 0 duplicates.
2. The deliveries page shows the states with no personal data beyond the last 4 digits.
3. Tracked e-mail: a retry, if one is needed, stays inside the provider's 24 h idempotency window.
4. The 180-day retention step ran and was verified.
5. Gate off verified in production: gate absent, then the usual republish; new sends take the legacy path, nothing pending is sent (see Rollback).
6. Roadmap: F5 = Active. Together with F4, this unblocks the owner decision on CRM assisted writes.
