# Feature map: admin Quick Ops links

State: implemented (draft PR #506, branch `fix/admin-quickops-link-recovery`; not merged, not deployed)

| Section | Content |
|---|---|
| Entry points | `/ops/q/<token>` (link in admin alerts), `/ops/q` (session), Jobs Board → job → "Open Quick Ops" |
| Dependencies | `netlify/lib/admin-quick-ops-token.js`, `netlify/functions/admin-quick-ops.js`, `netlify/lib/quick-ops-html.js` |
| Data ownership | Blobs `cd1-admin-quick-ops-tokens` (link records and one index per booking), `cd1-admin-quick-ops-sessions` |
| Parameters | Link 48 h from creation, reusable; session 2 h; an alert reuses the current link only while 24 h or more remain |
| Flags | None |
| Business rules | A link opens one booking and can record payment, reprice and cancel, so its lifetime is not extended to the service date. An expired link never works again. Finishing a job does not end a link |
| Tests | `tests/admin-quick-ops-link-recovery.test.js`, `tests/admin-quick-ops.test.js` |
| Failure handling | If a link cannot be created, the alert is sent without one. Simultaneous alerts agree on one link by conditional write |
| Known limitations | Jobs booked more than 48 h ahead usually outlive the link in the booking alert: use the Jobs Board button. An alert first queued with one link and retried after the link changed is refused as `sms_idempotency_conflict` (never sent twice). One browser holds one Quick Ops session at a time |
| Next steps | Owner: approve merge and deploy, only after F2 monitoring ends |
