# Roadmap and current hand-off

_Updated 2026-12-13 ET. Master fd2c5336. F1 validated on production deploy 6b1ec583be4cb8761214cd5e._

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

- F2 and F4 are implemented on the review branch. See [F2](features/f2-booking-mirror.md) and [F4](features/f4-customer-identity-linking.md) for invariants, dry-run and activation constraints.
- Keep automatic confirmation paused, CRM assisted writes OFF and both F1 capacity guards enabled. Production stays on the validated F1 deploy pending separate review and authorization.
- Historical cleanup and financial remediation remain out of scope.

## Release boundary for #476

Claude's conditional review covered `e34edc34`. The final follow-up adds tests and engineering documentation. Any further production-code change requires targeted independent review.

Before merge or deploy, require six CI checks on the exact head, a same-day `SUMMARY COMPLETE`, production `CD1_REQUEST_CAPACITY_MODE=atomic` and `CD1_CONFIRMED_CAPACITY_ENFORCEMENT=true`, reachable configured Postgres, and verified containment. Use `--match-head-commit` and runbooks §3. On 2026-12-12 the latest backup log showed `SUMMARY COMPLETE` on 2026-12-11 at 20:31 ET. Public DB health and booking availability passed on 2026-12-12. See the [F1 release and rollback checklist](features/f1-confirm-occupancy.md#release-and-rollback) for the remaining checks.

Keep automatic confirmation and assisted-booking writes paused until explicitly reopened. Preserve public pending-review intake. Capacity enforcement stays on even during rollback. Both `6b1b4189` and `6b1b3d64` remain unsafe without effective confirmation containment.
