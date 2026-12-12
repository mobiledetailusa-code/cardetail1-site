# PR #476 — independent review packet for Claude

## Boundaries

- Master/base: `97f67109c56bf9bcf3497ee696f2a1b1214ac6cf`
- Claude handoff head: `f45146edee63a18eb210ca2f5af826d9fa4a3431` (reported CI 6/6)
- Codex F1 implementation commit: `369ce51e171e69b00c26744e9e344c6d6440ab4c`
- Production: `6b1b4189`; rollback candidate: `6b1b3d64` (same defective F1 code, CRM gates off)
- Final PR head and CI result: record from `git rev-parse HEAD` / `gh pr checks 476` after documentation is committed and pushed.

## Exact implementation diff

Review `git diff f45146ed..369ce51e --` (10 files, +823/-119):

- Runtime: `netlify/lib/{booking-confirm,checkout-capacity,crm-assisted-booking,ops-stability-alerts,slot-index}.js`
- Verification tooling: `scripts/verify-slot-index.js`
- Tests: `tests/{admin-confirm-capacity,crm-phase2-assisted-booking,slot-index,smart-auto-confirmation}.test.js`

Original findings addressed: F1 false success/notification after occupancy loss; destructive slot-index replacement; no durable reconciliation/owner alert; unresolved CRM confirmation visibility. F7 local permission containment was separately verified; rotation was only prepared. F2/F4 were only mapped.

## Review invariants

See `features/f1-confirm-occupancy.md`. Adversarial focus: incident must precede commit; every success must follow strong full-span verification; unresolved state suppresses notices; incident/booking state survives retries; reconciliation cannot close on write acknowledgement alone; replacement cleanup is write-first and serialized by a bounded cross-instance advisory lock.

## Reproduction

```powershell
node --require ./tests/support/test-isolation.cjs --test tests/admin-confirm-capacity.test.js tests/slot-index.test.js tests/smart-auto-confirmation.test.js tests/crm-phase2-assisted-booking.test.js
git diff --check
gh pr checks 476 --repo mobiledetailusa-code/cardetail1-site
```

Inspect commits independently with `git show --stat 369ce51e` and `git diff f45146ed..369ce51e`.

## Test evidence (2026-12-12)

- Targeted adversarial run above: 247 passed, 0 failed, 36 suites, 792 ms.
- `tests/slot-index.test.js` focused run: 36 passed, 0 failed.
- Syntax checks for the changed runtime modules and `git diff --check`: passed.
- Real disposable-Postgres lock cases were skipped locally because no verified disposable database was configured; mandatory CI remains the acceptance gate.
- Final six-check CI: pending final push.

## Known limits and release/rollback requirements

- No real disposable PostgreSQL lock test ran locally unless CI supplies it; review the nested day-lock → booking-lock ordering.
- The fail-closed incident blocks an entire date and can reduce availability during an outage.
- F2/F4 remain open; no backfill or cleanup was performed.
- No production flag, deploy, merge, migration, credential rotation, message or test booking was performed.
- Release requires final CI 6/6, Claude approval, fresh recovery evidence and owner authorization. Rollback must retain data and either pause all confirmation paths or restore a post-F1 deploy; `6b1b3d64` is only a CRM-off containment option, not an F1 fix.
