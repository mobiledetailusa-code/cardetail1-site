# Feature map: F5 minimum (notification delivery state)

State: implemented in a draft PR (flag off), not merged, migration `20261228120000_f5_notification_delivery_state` not applied anywhere but CI and disposable databases. Owner-approved scope 2026-12-27.

| Section | Content |
|---|---|
| Entry points | `twilio-outbox-worker` (scheduled, every 2 min): SMS drain plus the e-mail retry step. `twilio-status-callback`: reads the attempt identity `o`/`a` from the signed callback URL. `admin-notification-deliveries` (admin session): list and manual resolution. Page `admin-deliveries.html`. Retention runs inside the daily `attribution-retention-purge` job |
| Libraries | `notification-delivery-state.js` (gate, classification, display states), `email-delivery.js` (tracked Resend sends), `notification-delivery-admin.js` (owner view), `notification-retention.js` (180 days). Changed: `sms-outbox.js`, `twilio-provider.js`, `booking-transactional-notifications.js`, `crm-assisted-booking.js`, `update-booking.js`, `notification-delivery.js`, `quick-ops-assign.js`, `admin-quick-ops-actions.js`, `review-request-lifecycle.js` |
| Data ownership | `SmsOutbox` (new columns: `submitAttemptId`, `submitStartedAt`, `submitBodyHash`, `ambiguousAt`, `resolvedAt`, `resolvedBy`, `resolution`, `purgedAt`; new status `ambiguous`). New table `NotificationDelivery` (one row per transactional e-mail key; recipient stored only as a hash). `AuditEvent` rows `notification.delivery_resolved` |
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

## Rollback
1. Turn the gate off (`CD1_NOTIFICATION_DELIVERY_STATE` absent): new sends use the legacy path; ambiguous rows stay untouched.
2. If the code itself misbehaves with the gate off, redeploy the previous release. Its claims only take `accepted` rows, so `ambiguous` rows stay untouched there too; rows that were mid-attempt keep `submitStartedAt`, which the previous release ignores (accepted risk: such a row could be claimed by the previous release; the window is the 60-second lease).
3. The migration stays (additive). The enum value cannot be removed without recreating the type.

## Acceptance (owner-approved criteria)
1. Exact-head CI 6/6 and the PostgreSQL tests green.
2. Migration applied with zero drift and a same-day backup (separate authorization).
3. With the gate on, over the first 7 days or 20 real sends: 0 duplicates; 0 started attempts claimed again; every `ambiguous` row reconciled by callback or resolved by the owner.
4. The deliveries page shows the states without personal data beyond the last 4 digits.
5. The retention step ran and was verified.
6. Gate off verified in production (reversal without a deploy).
7. Roadmap: F5 = Active. Together with F4 this unblocks the owner's decision on CRM assisted writes.
