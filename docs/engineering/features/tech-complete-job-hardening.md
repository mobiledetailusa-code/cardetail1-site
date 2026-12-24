# Feature map: tech-complete-job hardening and incident payment hold

State: implemented (draft PR, branch `fix/tech-complete-job-hardening`, base master 03a3650f). Not merged, not deployed. The plan was approved by the owner on 2026-12-21, including the §2.4 decision. The §2.6 auto-close rule was added on 2026-12-24 after the #507 review.

| Section | Content |
|---|---|
| Entry points | **Technician:** `tech-complete-job` (technician portal completion). **Admin:** `admin-ops-jobs` actions `set_payment_link`, `generate_customer_link` (completion), `approve_completion` (unchanged, see R7) and `admin-customer-requests` `generate_pay_link`. **Quick Ops:** pay link (`mintPaymentLink`), extra approval (`offerExtraToCustomer`), "Cash/Card received and finish" (`onsite-job-close`). **Customer:** `customer-balance-payment-intent`, `payment-resume`. **Notices:** `emitBookingNotification` for `booking.customer_action_required`, e-mail and SMS. |
| Dependencies | New shared predicate `netlify/lib/incident-payment-hold.js` (`incidentPaymentHold`, `incidentHoldRefusal`). `commercial-events.js` `COMPLETION_ACTIONS`. |
| Data ownership | No new store or key. `tech-complete-job` now writes `completionChecklist` as exactly `{service_completed, work_documented, issue_reported}` booleans. Existing records are not rewritten. |
| Parameters | None. |
| Flags | None. The change is active as soon as it is deployed. |
| Business rules | (1) A submitted completion is final until a reopen or a correction clears `completionSubmitted`, whatever the status (including `disputed`); `body.idempotent` is accepted and ignored. (2) Checklist items count only when strictly `true`. (3) **Incident hold:** `jobStatus = completed_pending_admin_review`, `adminReviewRequired = true` and an incident (`completionChecklist.issue_reported`, `issueReported` or `serviceStatus = disputed`) means no balance may be requested, automatically or manually; actions answer `409 incident_review_pending` and write nothing. (4) An incident with no money collected sets `serviceStatus = disputed` and `paymentStatus = pending`, with no completion link and no notice. (5) Money already received (cash or card collected on site) settles once on the ledger and stays; the hold never charges, refunds or reverses anything. (6) An on-site payment never closes a held job (`autoClose.reason = incident_review_pending`). (7) `approve_completion` lifts the hold and sends one request, only with a balance due. (8) The commercial `service_completed` date is the first technician completion (`job_completion_submitted`). |
| Tests | `tests/tech-complete-job-hardening.test.js` covers R1–R20, using in-memory Blobs, a fake ledger settlement, simulated e-mail and SMS, and no network or database. `tests/incident-hold-postgres.test.js` runs against a real PostgreSQL ledger (CI; locally with a disposable `DATABASE_URL`). It covers parallel and repeated cash completions, an incident with cash, Quick Ops cash on a held job, refused admin links, parallel approvals, approval after cash, a resume link issued before the incident (synthetic token), and the customer balance intent (synthetic phone access, Stripe sandbox bake). Run them with `node --require ./tests/support/test-isolation.cjs --test tests/tech-complete-job-hardening.test.js tests/incident-hold-postgres.test.js`. |
| Failure handling | The hold is evaluated on the record the action already read; no new I/O. A refused action writes nothing. Auto-close refusal keeps the payment (as before for other reasons). |
| Known limitations | `charge_policy_fee` (cancellation / no-show fee) is outside the hold by decision: it is not the service balance. `customer-portal-pay` and `generate_stripe_pay_link` are already tombstoned (410) and were not changed. A held resume link shows "Balance under review" (409). The SMS channel is not delivered in tests: the notice is checked through the booking notification ledger (one `payment_due:<cents>` key per channel). |
| Next steps | 1. Owner review of the draft PR. 2. Confirm whether transactional SMS is enabled in production (scope of R1's SMS case only). 3. Release by the standard CLI procedure, with owner authorization; rollback = the previous deploy. 4. Re-run the read-only completion-replay audit. 5. Rebase #507 on this and split its review test (no incident: finishes; incident: stays held). |

## Requirements for a future Square integration

Square is not active. Today it consists of a disabled provider boundary, a Sandbox client and a webhook verifier, with no public endpoint and no ledger write (draft PRs #373–#376 are stale). Any Square checkout, terminal or webhook work must keep the guarantees this PR enforces:

1. **The ledger is the only payment authority.**
   - A Square payment becomes money only through the same settlement authority as cash, card on site and Stripe: one `LedgerEntry` per provider object (`providerObjectId` / `providerEventId` unique).
   - Booking Blob fields are a projection, never a second credit.
2. **Idempotency for every provider event.**
   - Square webhooks go through an insert-first inbox, like `StripeEvent`.
   - Replays, retries and out-of-order events do not create a second settlement, a second notice or a status regression.
   - Parallel deliveries of the same event must commit once, with the same `version_conflict`/idempotent outcomes tested here (R17).
3. **The incident hold applies to Square.**
   - Every path that creates or sends a Square payment request must call `incidentPaymentHold(booking)` and refuse with `409 incident_review_pending`.
   - This covers payment links, checkout, terminal checkout, invoices and saved-card charges.
   - A link created before the incident must stop working while the booking is held, as `payment-resume` does.
4. **Money received during a hold is kept, never reversed automatically.**
   - A Square payment that completes while the booking is held is recorded once.
   - The job stays in review (no auto-close), and no automatic refund or charge follows.
   - Refunds remain an admin decision after the review.
5. **Approval releases only the balance due.**
   - After `approve_completion`, a Square request may be created only for `remainingCents > 0` from the financial projection, keyed by that balance (`payment_due:<cents>`), and sent once.
6. **No completion side effects from payment code.**
   - A Square payment never sets `completionSubmitted`, never re-runs the technician completion, and closes a job only through `serviceReadyToAutoClose`, which already refuses held jobs.
7. **Tests before activation.**
   - Extend `tests/incident-hold-postgres.test.js` with Square Sandbox events: a duplicate event, parallel events, an event during a hold, an event after approval, and a link issued before the incident.
   - Keep Square behind its own flag, off by default, with no production credentials in CI.
