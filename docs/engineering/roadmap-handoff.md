# Roadmap and current hand-off

_Updated 2026-12-10. Start here when resuming (any agent)._

## Priorities (finish in order; no new major features before 1–3 are done)
1. **Recovery readiness** — blocks every activation below. Tooling merged (#468, synthetic drill 9/9). Remaining, owner-only (`runbooks.md` §6):
   - first production Blob backup + `verify` (§6.1);
   - confirm Prisma Postgres backups (§6.4 step 1);
   - Blobs: DONE 2026-12-10 (first production backup verified, restore drill 0 mismatches, daily 03:00 + 09:00 check scheduled, 2 encrypted copies).
  - Postgres: provider backups verified 2026-12-10 (Starter). Independent dump merged (#469) but not configured: owner re-runs `powershell -File C:\Projects\Cardetail1\worktrees\backup-runner\scripts\blob-backup-daily.ps1 -Setup` and pastes the existing `DIRECT_URL` at the third prompt (no credential is created or revoked). Remaining: free one connection-string slot, create `backup-owner-pc`, run `-Setup` + first daily run, local restore drill + `migrate status` lineage (§6.4 owner steps 1–5);
   - then re-evaluate the Prisma downgrade to Free (§6.4 criteria; saves $10/month). **Status 2026-12-10: Starter retained** — blocker: no independent Postgres backup running.
2. **CRM LIVE 2026-12-10** (master `755e1475`, deploy `6b1b4189`, rollback `6b1b3d64`). Approved: validity 4 h, expire ≥ 2 h before appointment, direct assisted booking first, immediate owner confirmation under existing capacity guards, operational notifications only with valid consent. Verbal SMS gates OFF. Next for Codex: (a) owner logs in and checks Owner Studio → More → Leads & follow-ups; (b) watch `request-expiry-sweep` closing expired proposals; (c) do not enable `CD1_CRM_VERBAL_SMS_CONSENT` / `CD1_SMS_VERBAL_OPTIN_CAMPAIGN_VERIFIED` until A2P campaign verified; (d) independent Postgres dump still pending owner `DIRECT_URL` (§6.4). Rollback: `netlify env:unset CD1_CRM_ASSISTED_BOOKING --context production` + republish per §3, or `restoreSiteDeploy` to `6b1b3d64`.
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
