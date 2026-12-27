# Engineering knowledge base

Repository-owned and shared by every agent and human. Rules: `/AGENTS.md`.

| File | Answers |
|---|---|
| [state.md](state.md) | What is in production, on master, and in which PRs (exact SHAs, dependencies) |
| [architecture.md](architecture.md) | How the system is built; which store is authoritative for what |
| [policies-and-flags.md](policies-and-flags.md) | Approved business policies; every feature flag and its production state |
| [runbooks.md](runbooks.md) | Local tests, CI, release, rollback, security incidents, backup/recovery |
| [release-policy.md](release-policy.md) | Risk class, required proof, observation and overlap rules per release |
| [migrations.md](migrations.md) | Production migration procedure, drift gate, lock timeout, stop criteria and recovery |
| [roadmap-handoff.md](roadmap-handoff.md) | Priorities and the current hand-off (start here when resuming) |
| [review-pr-476.md](review-pr-476.md) | Exact independent-review boundary, invariants, commands and release limits for F1 |
| [features/](features/) | One feature map per implementation ([template](features/_template.md)) |

Older, detailed design documents stay where they are (`docs/availability/`, `docs/audit/`, `docs/owner-studio-*`, `docs/privacy-and-consent.md`, …). Feature maps link to them instead of copying them.

## Maintenance rules
- Update the affected file **in the same PR** as the change. A PR that changes state (merge, deploy, flag) updates `state.md`.
- Facts only, with proof: a SHA, PR or deploy id, or a command. Mark unverified items `UNVERIFIED`.
- No secrets, credentials, customer data, or env-var values other than flag states.
- Keep files short. Replace stale lines; do not append history. Git keeps the history.
