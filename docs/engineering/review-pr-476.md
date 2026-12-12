# PR #476 — independent review packet for Claude

## Boundaries

- Master/base: `97f67109c56bf9bcf3497ee696f2a1b1214ac6cf`
- Claude handoff head: `f45146edee63a18eb210ca2f5af826d9fa4a3431` (reported CI 6/6)
- Initial Codex F1 implementation: `369ce51e171e69b00c26744e9e344c6d6440ab4c`. Follow-up commits cover integration and worker races.
- Production: `6b1b4189`; rollback candidate: `6b1b3d64` (same defective F1 code, CRM gates off)
- Final PR head and CI result can be verified with `gh pr view 476 --json headRefOid,baseRefOid,isDraft` and `gh pr checks 476`.

## Exact implementation diff

Review `git diff f45146ed..origin/fix/f1-confirm-occupancy -- netlify scripts tests` for Codex's exact implementation changes. Use base `97f67109` for the full PR diff.

- Runtime: `netlify/lib/{booking-confirm,checkout-capacity,crm-assisted-booking,ops-stability-alerts,slot-index,postgres-advisory-lock,capacity-engine,ops-schema,appointment-lifecycle-notifications}.js` and `netlify/functions/request-expiry-sweep.js`.
- Verification tooling: `scripts/verify-slot-index.js`
- Tests: `tests/{admin-confirm-capacity,crm-phase2-assisted-booking,slot-index,smart-auto-confirmation,booking-preview-isolation,appointment-access-notifications,pre-commit-stabilization}.test.js`.

Original findings addressed: F1 false success/notification after occupancy loss; destructive slot-index replacement; no durable reconciliation/owner alert; unresolved CRM confirmation visibility. F7 local permission containment was separately verified; rotation was only prepared. F2/F4 were only mapped.

## Review invariants

See `features/f1-confirm-occupancy.md`. Adversarial focus: incident must precede commit; every success must follow strong full-span verification; unresolved state suppresses notices; incident/booking state survives retries; reconciliation cannot close on write acknowledgement alone; replacement cleanup is write-first and serialized by a bounded cross-instance advisory lock.

## Reproduction

```powershell
node --require ./tests/support/test-isolation.cjs --test tests/admin-confirm-capacity.test.js tests/slot-index.test.js tests/smart-auto-confirmation.test.js tests/crm-phase2-assisted-booking.test.js
git diff --check
gh pr checks 476 --repo mobiledetailusa-code/cardetail1-site
```

Inspect commits independently with `git log --format='%H %s' f45146ed..origin/fix/f1-confirm-occupancy` and `git show <sha>`.

## Test evidence (2026-12-12)

- Initial targeted adversarial run passed 247 tests. Final follow-up targeted run passed 287 tests including lifecycle notices and the bounded lock, plus 11 loopback checkout cases, 3 runtime isolation assertions, and the portal visibility regression.
- Syntax checks for the changed runtime modules and `git diff --check`: passed.
- Real disposable-Postgres lock cases were skipped locally because no verified disposable database was configured; mandatory CI remains the acceptance gate.
- CI run `49037434222` on `e0b8d635` passed 5/6. `full-test` identified emulator response differences, incorrect coupling to the capacity engine, and the old nested allocation expectation. The follow-up corrects these items. Use the checks of the current head as release evidence.
- CI run `49039767204` on `70361dbf` passed 5/6. The checkout and cross-client F1 cases passed on CI. The remaining failures came from treating a synthetic `CONTEXT=production` as a hosted runtime in authentication and confirmation tests. The follow-up uses the existing runtime-isolation classifier and keeps the hosted 503 assertion.

## Known limits and release/rollback requirements

- No real disposable PostgreSQL lock test ran locally unless CI supplies it; review the nested day-lock → booking-lock ordering.
- The fail-closed incident blocks an entire date and can reduce availability during an outage.
- F2/F4 remain open; no backfill or cleanup was performed.
- No production flag, deploy, merge, migration, credential rotation, message or test booking was performed.
- Release requires final CI 6/6, Claude approval, fresh recovery evidence and owner authorization. Rollback must retain data and either pause all confirmation paths or restore a post-F1 deploy; `6b1b3d64` is only a CRM-off containment option, not an F1 fix.
