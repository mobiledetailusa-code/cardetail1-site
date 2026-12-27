# Release risk and observation policy

**Status: APPROVED by the owner 2026-12-25 (#510).** The procedure for building, deploying and rolling back is still `runbooks.md` §3–§4; this file decides **how much proof a release needs and what may overlap**.

## 0. Principles (owner, 2026-12-25)
1. Observation length is proportional to the change's risk.
2. The end of a period, on its own, never proves that a change works.
3. Every release has objective acceptance criteria, evidence and a rollback.
4. Independent changes may advance in parallel only if they do not impair the observation of earlier ones.
5. Financial, identity, security and persistence changes need specific validation of that path.
6. No approval or safety condition established earlier is removed automatically by this policy. Existing monitors, gates and prerequisites (e.g. the `6b2d0171` monitor until 2026-12-26 11:47Z, the `e58a604d` deploy gate, F4 prerequisites, F7 R1a–d, the Prisma downgrade gate, flags and consent gates) stay until the owner explicitly changes them.

## 1. Why there are no default 24/48/72 h windows
- A fixed window measures time, not exposure. At current volume a window can close without the changed path running once. Example: the `6b2d0171` monitor (#508 + #507) logged 14 clean runs with 0 completions, 0 settlements and 0 held jobs.
- A window becomes a global freeze, including for work that does not touch the observed surface.
- Netlify rollback is a stack: restoring a deploy undoes everything after it. Removing only an older release needs revert + rebuild (~20 min).
- Every merge to master rides the next deploy. Merging during an observation decides the next train.
- Env vars are baked at build time, so an env change is also a deploy. Never change env and code in the same deploy.

## 2. Risk classes
Rate each change **L/M/H** on four dimensions:
- **Op:** field operations, schedule, booking funnel.
- **Fin:** money, ledger, charges, settlement.
- **Sec:** authentication, tokens, credentials, personal data.
- **Data:** schema, migrations, backfills, persisted data a rollback does not undo.

The class is the **worst** dimension:

| Class | Definition | Deploy |
|---|---|---|
| **T0** | Docs, operator scripts outside the bundle, audits | None; CI only |
| **T1** | Front-end/HTML/SEO, no data or auth | Normal release |
| **T2** | Server logic that is inert (flag off) or additive and read-only | Normal release; activation is a separate event |
| **T3** | Live behaviour in auth, money, notifications or scheduling | Own release, or a train whose failure signals are separable |
| **T4** | Schema migration, credential change, backfill, flag activation that affects money, identity or customer messages | Isolated event, same-day backups `SUMMARY COMPLETE`, written reversal plan |

## 3. Observation (defined in the PR before deploy)
1. **Immediate proof:** artifact guards and smoke tests (runbooks §3). For T3/T4, a **synthetic proof** of the changed path whenever one exists without a real charge or customer message.
2. **Event criterion:** the release closes when the changed path has run for real N times with no anomaly (e.g. "first real Quick Ops completion"). N is small and proportional to volume.
3. **Cycle floor:** cover the cycles the code touches, not arbitrary hours:

   | Cycle | Floor |
   |---|---|
   | SMS outbox worker | 2 min |
   | Request-expiry sweep, analytics recovery | 15 min |
   | Attribution retention purge | 09:17Z |
   | Backups | 03:00 ET (Windows), 05:30 ET (cloud) |
   | Dispatch day | 08–17 ET |

**Cap.** If the event criterion is not met by the cap (**7 days T3, 14 days T4**), active observation closes as **"not exercised"** and the critical invariant becomes a permanent daily check (e.g. duplicate settlement / duplicate SMS query) instead of extending the freeze. "Not exercised" is **not** acceptance (principle 2): the path stays unproven, its first real run is reviewed against the release's criteria, and its rollback stays documented until then.

**Specific validation (principle 5).** Any change with Fin, Sec or Data rated M/H needs tests of that exact path (Postgres for money and locks, synthetic tokens for identity, migration + isolated restore for persistence) before merge, plus its own event criterion after deploy.

**Permanent signals** are always on and are not part of any window: Healthchecks/heartbeats (F10), uptime check, backup `SUMMARY COMPLETE`.

### Overlap rule
A change may advance while another is observed only if all three hold:
- **(a)** it touches none of the observed release's files, functions or tables;
- **(b)** its failure signals are distinguishable from the observed release's;
- **(c)** undoing it is cheap (T0, T1, or T2 inert).

T3/T4 never overlap another T3/T4 on the same surface (money, SMS outbox, tokens, database). Work that needs no deploy (PRs, CI, review, docs, read-only audits) may always advance; a merge to master during an observation must be acceptable in the next train.

## 4. Every release PR states
- Class, with the four ratings.
- Mandatory tests (CI 6/6 on the exact SHA plus the targeted suites, Postgres where money or locks are involved).
- Immediate proof and synthetic proof.
- Event criterion, cycle floor and cap.
- Approval criteria and explicit rollback triggers, with the rollback target and its cost (what a rollback cannot undo).

## 5. Current classification (2026-12-25)

| Change | Op | Fin | Sec | Data | Class |
|---|---|---|---|---|---|
| Release `e58a604d` (#506 + #504) | M | L | **H** (tokens, sessions, revocation) | L (Blob token records, no migration) | T3 |
| #503 submit telemetry + truck SEO | M (booking modal) | L | L | L | T1 |
| #501 MRI phase 2 daily aggregates (flag off) | L | L | L | M when active | T2; activation T3 |
| #505 owner SMS reply (flag off, migration) | M | L | M (Twilio inbound, A2P) | **H** (migration) | T4 |
| F2 secondary email alert (planned) | L | L | L | L | T2; activation T3-light |
| F4 activation | M | L | **H** (account linking) | **H** (cross-store ownership) | T4 |
| F7 R1 old credential revocation | **H** (any missed consumer breaks) | L | positive | L | T4-credential |
| Forward 5668→3986 (Twilio) | M | L | L | L | External config, no deploy |
| #489 F2/F4 inventory scripts | L | L | M (prod credentials, must stay read-only) | L | T0 |
| #496 SEO brief | L | L | L | L | T0 |
| #388 ads `url_passthrough` | L | L | M (consent) | L | T1-privacy; requalify |
| Resume auto-confirm switch | **H** (schedule) | M | L | L | T3, policy decision |
| Square #372–#376 and other Sep/Oct PRs | — | **H** | — | — | Off the agenda; full requalification on current master |

## 6. Per-release criteria

### `e58a604d` — #506 + #504 (T3)
- **Tests (done):** CI 6/6; `quickops-access-completion-postgres` 4/4; Quick Ops, tech link and financial suites on disposable Postgres; dry run and artifact guards (88 functions, 4 schedules).
- **Immediate proof:** neutral page for a random token on `/ops/t` and `/ops/q`; 401 without session; `open_from_admin` without key → 401.
- **Events:** first real tech link issued and opened; first real Quick Ops completion; first reissue/reassignment (may close "not exercised"); 0 duplicate settlements and SMS.
- **Floor:** one dispatch day. **Cap:** 7 days.
- **Approval:** first two events and the duplicate check clean; 0 5xx in `admin-quick-ops`, `tech-quick-ops`, `tech-assignment`.
- **Rollback to `6b2d0171`** if a valid tech link is blocked, an expired link page shows personal data, any duplicate settlement/SMS, or the admin cannot open Quick Ops. Cost: admin links issued by the new release fail closed; revocations still hold.

### #503 (T1)
- **Tests:** CI 6/6 incl. portal-parity and page inventory; submit-event payload test; HTML check of the 6 hubs and changed pages.
- **Immediate proof:** booking modal opens on mobile and desktop with no JS error; test submit event accepted without creating a booking.
- **Events:** first 5 real submits produce a coherent event. **Floor:** none beyond proof. **Cap:** 7 days.
- **Rollback:** JS error in the modal or a drop in submits. May ship right after, or with, `e58a604d` (separate surface and signals).

### #501 (T2 inert, activation T3)
- **Deploy flag off:** CI, the 5 function inventory/allowlist tests, smoke of the new function with flag off (inert response). No observation beyond proof.
- **Activation:** aggregates match raw events over ≥7 existing days with zero difference in counts and sums. Rollback = flag off.

### F2 secondary email alert (T2, then activation)
- **Tests:** gate off, throttle, recovery, provider error; flag inventory.
- **Open decision before implementing:** where to run the synthetic proof (previews lack production env and DB). Options: an admin test trigger behind `x-admin-key`, or a synthetic production alert that touches no booking.
- **Approval:** one email received by the owner, none to customers, Healthchecks `/fail` in the same test. Unblocks an F4 prerequisite.

### #505 (T4)
- **Sequence:** same-day backups `SUMMARY COMPLETE` → additive migration alone, proving current code runs on the new schema (expand) → code deploy flag off → activation only after A2P campaign approval.
- **Tests:** CI 6/6, migration plus isolated restore of that day's backup, old code against new schema.
- **Events after activation:** first 3 real replies delivered, no duplicates, consent respected.
- **Rollback:** flag off; the additive migration stays; never delete rows.
- **Do not overlap** `e58a604d` until its SMS criterion closes (both touch `sms-outbox`).

### F4 activation (T4)
- **Prerequisites:** both alert routes proven (F2 secondary + primary); paired dry run and two-store verification; no identity/DB T3/T4 under observation.
- **Events:** manual review of the first 20 links or 14 days, whichever first; shadow mode first if the code allows.
- **Rollback:** flag off and republish; links already written need a written reversal plan before activation.

### F7 R1 (T4-credential)
- **Prerequisites:** every consumer confirmed on the new credential (runtime, both backup runners, non-production contexts); the whole current rollback chain built after `6b21fa3d`; criteria R1a–d in `state.md`.
- **Floor:** one full cycle of each consumer (outbox, sweep, purge, both backups) — here that is genuinely ~24 h because it is the real period.
- **Rollback:** none for the revocation; mitigation is the new credential already in use. Do not overlap a code release that depends on DB signals.

### Forward 5668→3986 (external config)
- **Test:** a call to 5668 rings 3986 and SMS on 5668 still works. **Observation:** immediate. **Rollback:** remove the forward. Independent of everything else.

## 7. Suggested order (each merge, deploy or activation still needs its own owner authorization)
1. After 2026-12-26 11:47Z: close the `6b2d0171` monitor (expected "not exercised" for completion/payment); the duplicate query becomes a permanent daily check.
2. Deploy `e58a604d` with event-based observation.
3. #503 right after, or in the same train.
4. F2 secondary alert: deploy flag off, synthetic proof, activation.
5. #501 flag off any time after step 3; activation by the 7-day comparison.
6. #505 after the SMS criterion of step 2 closes.
7. F7 R1 on a day with no code release.
8. F4 activation after steps 4 and 7.

Can advance now without a deploy: #489 rebase, #496, the F2 alert PR (draft, flag off), #503 requalification, #505 review and A2P, the 5668→3986 forward.
