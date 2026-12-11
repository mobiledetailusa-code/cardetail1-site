# Feature map: CRM (leads, customer overview, assisted booking)

**State:** implemented, not merged.
- Phase 1: PR #465, head `e930187a` (rebased on master `332cf935` 2026-12-10; was `5769004a`).
- Phase 2: PR #466, head `ec59a1cd` (rebased; was `fc06015b`), stacked on #465. It contains Phase 1 compatibility fixes, so the two must merge together.
- Not deployed. Every flag is absent (off). Activation is blocked on recovery readiness.

| Section | Content |
|---|---|
| Entry points | `netlify/functions/admin-crm.js` (admin auth). Views: `dashboard`, `lookup`, `lead`, `customer`, `proposal_options`, `proposals`, `direct_bookings`. Actions: `create_lead`, `update_lead`, `quote_proposal`, `create_booking`, `retry_booking_notices`, `create_proposal`, `cancel_proposal`, `reissue_proposal_link` |
| Entry points (cont.) | `netlify/functions/crm-proposal.js` is the public view/accept endpoint behind `booking-proposal.html` (token in the URL fragment). The UI is `admin-ops.html` → More → "Leads & follow-ups". The proposal sweep runs inside `request-expiry-sweep` |
| Libraries | `netlify/lib/crm-leads.js` (Phase 1), `crm-customer-overview.js` (read-only), `crm-assisted-booking.js` (Phase 2) |
| Dependencies | `admin-booking-mutations.createAdminAppointment` → `checkout-capacity.createWithCapacity` (server price, coverage, duration plan, atomic capacity); `booking-confirm.confirmAppointment`; `booking-transactional-notifications` (ledger, claims, Resend); `sms-outbox` / `sms-consent-service`; `appointment-access-token`; `appointment-booking-linkage` + `customer-account-service` (account link); `payment-authority-service.getFinancialProjection` (read-only) |
| Data ownership | Blob `revenue-leads`, keys `crm/` (see below). Bookings: `cd1-bookings`, through the existing path only. Holds: `cd1-slot-index` draft keys with expiry. No Postgres writes except the account link (`linkBookingToAccount`) |
| Parameters | `CD1_CRM_PROPOSAL_VALIDITY_HOURS` (code default 24; **4 in production**, owner approved 2026-12-10); `CD1_CRM_PROPOSAL_MIN_LEAD_HOURS` (**2**, in production). Primary workflow proposed: direct assisted booking; notifications only with valid consent (runbooks §6.6). Proposal expiry = min(now + validity, start − lead); refused below 30 min. Direct-booking authorization must be ≤ 14 days old |
| Flags | `CD1_CRM_ASSISTED_BOOKING`: all Phase 2 actions plus the sweep; off → 404 and sweep skipped. `CD1_CRM_VERBAL_SMS_CONSENT` **and** `CD1_SMS_VERBAL_OPTIN_CAMPAIGN_VERIFIED`: record and use verbal SMS consent; off → nothing recorded, texts only via existing consents |
| Business rules | See "Business rules" below |
| Tests | `tests/crm-phase1.test.js`, `tests/crm-phase2-assisted-booking.test.js` (76 tests, synthetic data, mocked delivery). Run with `node --require ./tests/support/test-isolation.cjs --test <file>` |
| Failure handling | See "Failure handling" below |
| Known limitations | See "Known limitations" below |
| Next steps | See "Next steps" below |

**Keys written in `revenue-leads`:**
- `crm/claim/{phone|email}/<sha>`, `crm/idem/<key>`, `crm/index/<leadId>`
- `crm/proposal/<id>`, `crm/proposal-index/<id>`, `crm/proposal-open/<sha>`, `crm/proposal-idem/<key>`, `crm/proposal-active/<id>`, `crm/proposal-link/<id>`
- `crm/direct/<bookingId>`, `crm/direct-idem/<key>`

**Business rules:**
- A booking is created only through the existing administrative path, at the server price; a direct booking must match the previewed quote hash.
- The owner records the customer's authorization (`assistedBooking.authorization`, `customerDigitalAcceptance:false`). The code never sets `acceptedBookingPolicy`, `policyVersion` or `transactionalSmsConsent`.
- Proposals are accepted by the customer online, with the Terms version stored.
- SMS needs existing checkbox, account-level or (gated) verbal consent. STOP wins. The `/a?t=` link is texted only to a verified phone.
- SMS consent and account creation are never required to book.

**Failure handling:**
- Idempotency keys map to fixed booking ids, so a retry resumes and never duplicates.
- A notification failure never undoes a booking. "Retry notices" resends only failed channels (ledger, claims, outbox keys).
- If the account link is down, the link stays queued and the sweep retries up to 20 times.
- Capacity conflict or out-of-area: nothing is booked.

**Known limitations:**
- Single owner login; no staff roles.
- No migrations, so leads live in Blobs.
- The A2P campaign is not verified for verbal opt-in.
- The e-mail needs the production Resend configuration.
- Customer portal access by SMS needs a verified phone.

**Next steps:**
1. Recovery readiness, then activation: exact steps and commands in `runbooks.md` §6.6.
2. Owner review, then merge #465 + #466 together, CI 6/6.
3. Release with flags off.
4. Owner approves proposal validity, then sets `CD1_CRM_ASSISTED_BOOKING=true`.
5. Smoke-test with a synthetic lead.
6. Later, optional: campaign update, then the verbal-SMS gates.

Owner-facing details: `docs/crm-verbal-sms-consent.md` (on #466). PR descriptions of #465 and #466 hold the full change logs.
