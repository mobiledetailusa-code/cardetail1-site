# Roadmap and current hand-off

_Updated 2026-12-11. Start here when resuming (any agent)._

## Codex audit 2026-12-11 — NO-GO (remediation in progress, 2026-12-12)
Audit findings F1–F12 (P1: F1, F2, F6, F7, F9). State of remediation:
- **F1** fix on branch `fix/f1-confirm-occupancy` (draft PR, not merged/deployed) — `features/f1-confirm-occupancy.md`.
- **Containment NOT yet applied in production** (agent action was blocked; owner must do it):
  1. Owner Studio → Automatic confirmation → **Pause** (runtime switch, no deploy).
  2. Pause CRM writes: publish existing deploy `6b1b3d64` (same code `755e1475`, CRM gates off) — documented rollback, no code deploy.
  3. Until F1 ships: before any manual confirmation, check the day in Admin calendar shows the booking's full span.
- **F7** contained locally 2026-12-12: the 5 `.env` files listed in the audit now have ACL = owner + SYSTEM only (inheritance removed). Rotation still pending (separate authorization); the backup runner uses DPAPI, not `.env`.
- **Next for Codex:** F2 (durable BookingRecord mirror + reconciliation, no backfill without approval), F4 (CRM account-link preflight/compensation), F3 (stamp `requestExpiresAt` in shadow without expiring). F6/F9/F10 per audit register.

## Priorities (finish in order; no new major features before 1–3 are done)
1. **Recovery: monitoring phase** (implementation closed 2026-12-11; runbooks §6.7). Blob + Postgres backups verified and restored; daily tasks active.
   - Every day: check `backup.log` for `SUMMARY COMPLETE`; on `PARTIAL`, rerun only the failed component (§6.7).
   - After 7 consecutive complete days (from 2026-12-12) **and** one repeat Postgres restore drill: re-evaluate Prisma Starter → Free (§6.4). Until then keep Starter.
   - RPO/RTO are unmeasured targets (§6.7 limitations).
2. **CRM: live, monitor** — deploy `6b1b4189` (rollback `6b1b3d64`), `CD1_CRM_ASSISTED_BOOKING=true`, validity 4 h, lead 2 h, owner view verified. Verbal SMS gates stay OFF until the A2P campaign update is approved (`docs/crm-verbal-sms-consent.md`).
3. **Historical test-data + financial-integrity audit** (read-only first; owner approval before any cleanup) — §6.7 "Pending".
4. **Credential rotation Phase B** (owner): rotate the five remaining `all`-context secrets, keeping production-only scope.
5. **Then, backlog** (needs owner decision before starting):
   - service-duration approval (rev 3);
   - triage of stale draft PRs (`state.md`);
   - review-request activation;
   - commercial vehicles 2B;
   - multi-team lanes.

## Current hand-off
- **Last work (2026-12-10):** #467 merged (`332cf935`, docs only, no deploy). CRM stack rebased on it: `feat/crm-phase1` `e930187a`, `feat/crm-phase2` `ec59a1cd` (pre-rebase `5769004a` / `fc06015b` had CI 6/6). #468 merged (recovery tooling, runbook §6). CI 6/6 on #465 `e930187a` and #466 `ec59a1cd`; both stay draft.
- **Next action (owner):** runbooks §6.1 (first backup, copy-ready), §6.1a (approve policy, schedule task), §6.4 (Prisma backups), then approve #465+#466 and follow §6.6 steps 3–6 exactly. **Next action (agent):** none until the owner reports those results; then record them in `state.md`.
- **Resume CRM:**
  ```bash
  git fetch origin
  git worktree add ../crm feat/crm-phase2      # or check out the branch in a clean clone
  npm ci
  node --require ./tests/support/test-isolation.cjs --test tests/crm-phase1.test.js tests/crm-phase2-assisted-booking.test.js
  ```
  Expect 76 tests in the phase-2 file and all phase-1 tests to pass.
- **Do not:**
  - merge #465 alone;
  - enable any CRM or verbal-SMS flag;
  - run migrations;
  - send real messages.
- **Owner decisions pending:**
  - production Blob backup + Postgres backup verification / test restore (§6.1, §6.4);
  - accept or reject "PG test restore recommended, not required, for CRM" (§6.6 step 2);
  - approve backup policy RPO 24 h / RTO 4 h / retention 30 d (§6.1a);
  - merge approval for #465 + #466;
  - proposal validity;
  - verbal-consent campaign update;
  - Phase B rotation;
  - service durations rev 3.
