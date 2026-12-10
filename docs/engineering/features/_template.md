# Feature map: <name>

State: proposed | approved | implemented (PR #, head sha) | merged (sha) | deployed (deploy id) | enabled (flag=value, date)

| Section | Content |
|---|---|
| Entry points | Functions / pages / scheduled jobs / admin actions |
| Dependencies | Libraries and services it calls |
| Data ownership | Stores and keys it writes (authoritative) vs reads |
| Parameters | Config values and their defaults |
| Flags | Gate names; what each does when off/on |
| Business rules | Approved rules it enforces (link `policies-and-flags.md`) |
| Tests | Test files; how to run them |
| Failure handling | What happens on storage, provider or capacity failure; retry and idempotency |
| Known limitations | — |
| Next steps | Exact, ordered, with the owner decisions needed |
