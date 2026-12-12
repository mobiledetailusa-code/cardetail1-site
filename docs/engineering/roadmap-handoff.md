# Roadmap and current hand-off

_Updated 2026-12-12. Master `97f67109`; production `6b1b4189`; rollback `6b1b3d64`; draft PR #476._

## Immediate state

- Independent audit verdict remains **NO-GO for uncontained confirmation** until F1 is independently reviewed, released and verified.
- Production containment was not changed: Owner Studio authentication was unavailable, and pausing CRM writes requires a republish/restore. Public pending-review intake and existing customer/payment data were untouched.
- `6b1b3d64` disables CRM through frozen deploy environment, but contains the same F1 code defect. Do not describe it as a confirmation-safety rollback.
- F1 implementation is in #476; exact behavior and tests are in `features/f1-confirm-occupancy.md` and `review-pr-476.md`.

## F7 containment and rotation preparation

Verified 2026-12-12 without reading secret values:

- Five audited `.env` files are owner + SYSTEM only, inheritance disabled.
- `%LOCALAPPDATA%\cd1-backup`, `secrets.xml` and `pg-identity.txt` are now owner + SYSTEM only, inheritance disabled. The DPAPI runner remains accessible to its task principal.
- `cd1-backup-daily` and `cd1-backup-check` are Ready, run as `magno`, `Interactive`, limited privilege. They depend on the owner's Windows session/computer.
- DPAPI consumers: Netlify PAT, backup passphrase, production Postgres direct URL. Local `.env` consumers include `DATABASE_URL`, `DIRECT_URL`, `NETLIFY_AUTH_TOKEN` and `NETLIFY_SITE_ID`. Values were not reported.

Prepared rotation order; **do not execute without a separate owner window**:

1. Verify fresh Blob + Postgres backups and a current restore drill; freeze releases.
2. Create replacement credentials without revoking old ones. Restrict Netlify variables to production where supported.
3. Update deployment variables and all known local consumers. For Postgres direct URL, update the DPAPI runner with `-SetPgUrl`, then `-TestPg`; for the Netlify PAT, rerun `-Setup` while preserving the passphrase and Postgres URL.
4. Publish one post-rotation deploy and verify auth, DB health, booking reads, notifications, Stripe webhook, backup export and Postgres dump without customer writes/messages.
5. Make that verified deploy the new rollback boundary; older frozen deploys are expected to lose access after revocation.
6. Revoke old credentials one family at a time and repeat smoke/backup checks after each. Order: DB runtime/direct strings; Netlify PAT; Resend; Stripe webhook; admin password/session; customer session; draft/BID secrets.
7. Record new credential creation/revocation dates and recovery dependencies without recording values.

## Prepared next remediations

- **F2 — durable BookingRecord mirroring:** design prepared in `features/f2-booking-mirror.md`. No backfill, migration or production write authorized.
- **F4 — conflict-safe customer identity linking:** design prepared in `features/f4-customer-identity-linking.md`. No identity mutation authorized.
- Historical cleanup and financial remediation remain out of scope.

## Release boundary for #476

Require: independent Claude review of the exact diff; adversarial tests; all six CI checks on final head; verified production containment or an owner-approved release window; fresh backup evidence; post-release read-only smoke; owner decision before enabling/resuming confirmation. Rollback must preserve booking/payment data and must not rely on `6b1b3d64` to fix F1.
