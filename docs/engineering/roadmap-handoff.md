# Roadmap and current hand-off

_Updated 2026-12-10. Start here when resuming (any agent)._

## Priorities (finish in order; no new major features before 1–3 are done)
1. **Recovery readiness** (owner plus agent) — blocks every activation below. See `runbooks.md` §6:
   - test-restore Postgres;
   - verify the migration lineage;
   - write and test the Blob export/restore script.
2. **Release CRM #465 + #466 with flags off.**
   - Owner reviews both PRs.
   - Merge them together.
   - Run CI 6/6 on the final head.
   - Release per `runbooks.md` §3.
   - Expect no behaviour change while `CD1_CRM_ASSISTED_BOOKING` is absent.
3. **CRM activation** (after 1 and 2, owner-approved):
   - approve proposal validity (24 h / 2 h);
   - set `CD1_CRM_ASSISTED_BOOKING=true` in production;
   - smoke-test with a synthetic lead only, then cancel it.

   Verbal SMS consent stays off until the A2P campaign update is approved (`docs/crm-verbal-sms-consent.md`).
4. **Credential rotation Phase B** (owner): rotate the five remaining `all`-context secrets, keeping production-only scope.
5. **Then, backlog** (needs owner decision before starting):
   - service-duration approval (rev 3);
   - triage of stale draft PRs (`state.md`);
   - review-request activation;
   - commercial vehicles 2B;
   - multi-team lanes.

## Current hand-off
- **Last work:** PR #466 rev 3, head `fc06015b`: direct "Create booking", automatic proposal delivery, gated verbal SMS consent. **CI on `fc06015b`: see `gh pr checks 466`.** The previous head `cc6f1d06` was 6/6.
- **Branches:**
  - `feat/crm-phase1` (`5769004a`);
  - `feat/crm-phase2` (`fc06015b`, stacked on phase 1);
  - `docs/engineering-kb` (this knowledge base).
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
  - backup/restore test;
  - merge approval for #465 + #466;
  - proposal validity;
  - verbal-consent campaign update;
  - Phase B rotation;
  - service durations rev 3.
