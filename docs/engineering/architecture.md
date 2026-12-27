# Architecture and authoritative data sources

## Runtime
- **Hosting:** Netlify site `cardetail1`, with static pages at the repo root plus `assets/`.
- **Functions:** 88 Netlify Functions in `netlify/functions/`, with shared code in `netlify/lib/`. Some are v2, using `invocationMode: stream`.
- **Scheduled** (`netlify.toml`): `twilio-outbox-worker` (every 2 min), `confirm-analytics-recovery` (every 15 min), `request-expiry-sweep` (every 15 min; also runs the CRM proposal sweep when the CRM gate is on), `attribution-retention-purge` (daily 09:17 UTC; also runs the 90-day ops-event expiry and the 180-day SMS conversation retention, each behind its own flag).
- **Storage:**
  - Netlify Blobs: site-wide stores. Every access goes through `netlify/lib/guarded-blobs.js`.
  - Postgres via Prisma: `netlify/lib/prisma.js`, `prisma/schema.prisma`, migrations in `prisma/migrations/`.
- **Runtime isolation:** `netlify/lib/runtime-isolation.js` (PR #464). Outside a verified production context, Blobs, Prisma, outbound fetch and Twilio sends fail closed. Every function calls `enforceRuntimeIsolation()` first.
- **UIs:**
  - public site and booking modal (homepage);
  - customer portal "My Garage" (`/a?t=` access tokens, customer sessions);
  - `admin-ops.html` (owner; one admin login, `admin-security.js`);
  - `technician.html` (individual tech accounts, Quick Ops magic links);
  - Owner Studio at `/admin/owner-studio/*` (catalog, durations, booking policy).

## Authoritative sources (one owner per fact)
| Fact | Authority | Notes |
|---|---|---|
| Booking / appointment (schedule, status, notification ledger) | Blob `cd1-bookings` via `booking-repository.js` | CAS commits (`commitBooking`). Postgres `Booking` / `BookingRecord` are projections or mirrors |
| Capacity / slot occupancy | Blob `cd1-slot-index` plus Postgres advisory locks, via `checkout-capacity.js` and `capacity-engine.js` | Atomic mode in production. Draft keys carry expiry |
| Prices and catalog | Server catalog (`assets/*catalog*.js`, `netlify/lib/*pricing*`) | Never trust client prices. Owner Studio catalog draft (`Os*` tables) is not live |
| Availability config, durations, booking policy | Blob `cd1-ops-settings` (plus availability config) | Owner Studio pages. Enforcement is per flag |
| Customer identity | Postgres `CustomerAccount`, `CustomerProfile`, `CustomerAddress`, `CustomerConsent` | Never auto-merges. Phone verification only through the portal flows |
| Money (payments, refunds, ledger) | Postgres `PaymentAttempt`, `RefundRequest`, `LedgerEntry` (append-only), `StripeEvent` | Read through `payment-authority-service.getFinancialProjection` (read-only) |
| SMS sending | Postgres `SmsOutbox` (idempotency key), STOP list Blob `cd1-sms-suppression` | Consent gate: `sms-consent-service.assertCustomerSmsConsent` |
| SMS conversations (owner replies, flag off) | Postgres `SmsConversation`, `SmsConversationMessage`, `SmsReplyLink`; delivery status stays in `SmsOutbox` | [sms-owner-reply](features/sms-owner-reply.md) |
| E-mail / notice dedupe | Booking ledger plus Blob `cd1-notification-claims` | `booking-transactional-notifications.js` (Resend) |
| Customer portal access | Blobs `cd1-appointment-access-tokens`, `cd1-customer-sessions` | `appointment-access-token.js` |
| Leads, households, opportunities, CRM | Blobs `revenue-leads` (CRM keys `crm/…`), `revenue-households`, `revenue-opportunities` | CRM: see `features/crm.md` |
| Revenue / attribution events | Blobs `revenue-events`, `revenue-ai-index` | Consent-scoped (`docs/privacy-and-consent.md`) |
| Technicians, dispatch | Blobs `cd1-techs`, `cd1-tech-accounts`, `cd1-auctions`, Quick Ops token stores | `docs/quickops-daily-dispatch-security.md` |
| Ops audit trail | Blob `cd1-operations-audit` (`appendOpsAudit`), Postgres `AuditEvent` | — |

## Known structural risks
- **Production DB migration lineage is unverified.** The live DB once had migrations absent from git. Never `migrate dev`/`reset`; baseline with `migrate resolve` (see `runbooks.md`).
- Repo-owned encrypted Blob and Postgres backup tooling exists (`scripts/blob-backup.js`, `pg-backup.js`, `blob-backup-daily.ps1`). The active tasks are still tied to the owner's Windows login/computer; cloud-independent execution is not implemented.
- `DATABASE_URL` used to be shared with previews. Old deploys keep frozen env values; rotation is pending (see `roadmap-handoff.md`).
