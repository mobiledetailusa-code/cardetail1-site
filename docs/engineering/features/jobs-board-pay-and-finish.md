# Feature map: Jobs Board pay and finish

State: implemented (draft PR #507, branch `fix/jobs-board-pay-and-finish`; not merged, not deployed)

| Section | Content |
|---|---|
| Entry points | Jobs Board → job → Payment → "Cash received and finish" / "Card received and finish"; `admin-ops-jobs` actions `mark_cash_received` / `mark_card_on_site` with `confirmServicePerformed: true` |
| Dependencies | `netlify/lib/onsite-job-close.js` (close rule shared with Quick Ops), `netlify/lib/quick-ops-finish.js` |
| Data ownership | PostgreSQL ledger first, then the booking Blob; same writers as before |
| Flags | None |
| Business rules | One confirmation records the full balance and moves the job to `completed_paid`, with no admin review left. Recording a payment alone finishes only a job already marked complete. A partial amount is refused. The job stays open for a future date, a pending extra or request, or a cancelled appointment |
| Tests | `tests/jobs-board-pay-and-finish.test.js` (needs PostgreSQL), `tests/quickops-onsite-close.test.js` |
| Failure handling | The payment commits before the close. If the close cannot run, the payment stands and the page says why the job is still open. Repeated or simultaneous requests record one settlement and one completion text |
| Known limitations | A job already paid but still open has no one-tap finish: use Complete service, then Approve completion. "Future date" is judged in UTC, as in Quick Ops. A card payment needs a terminal reference |
| Next steps | Owner: approve merge and deploy, only after F2 monitoring ends |

## Incident hold (from #508)

A job whose reported incident is waiting for review is never finished by "Cash/Card received and finish". The payment is recorded once on the ledger, `autoClose.reason` is `incident_review_pending`, the job stays in `completed_pending_admin_review`, and no completion text is sent. The Jobs Board says the incident must be reviewed first (approve the completion or reopen the job). If the close fails for any other reason after the payment, the toast points to the two-step path: Complete service, then Approve completion.
