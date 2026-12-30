# Roadmap and current hand-off (canonical)

_Reconciled 2026-12-30 against [state.md](state.md) (master `d1724e98`, published deploy `6b33a901`), the code on master and the non-secret production flag states read from the Netlify API on 2026-12-30 00:40Z. Facts about production live in `state.md`; flag meanings in [policies-and-flags.md](policies-and-flags.md); release classes and observation rules in [release-policy.md](release-policy.md). Replaces the 2026-12-14 version._

_This repository is public. Security detail, credential inventory, account identifiers and host-level findings stay in owner-private storage. Do not add credential names, locations, identifiers or exploit detail here._

## Vocabulary

Each capability is reported on four separate levels. One level never implies the next.

| Level | Meaning | Proof |
|---|---|---|
| **Implemented** | Merged to master | SHA / PR |
| **Published** | In the published production deploy | Deploy id |
| **Activated** | Its flag or live switch is on in production | Flag state (policies-and-flags.md) |
| **Validated** | Its event criterion passed on real or owner-authorized synthetic traffic | Evidence in state.md or the feature map |

"Not exercised" means the path never ran before its cap. It is **not** validated; see release-policy.md §3.

## Immediate state (2026-12-30)

- Production `6b33a901` runs the code of master `0305f597`; master `d1724e98` adds docs only. Immediate rollback `6b32e31f`, then `6b327058`.
- F4 is published and **not activated** (`CD1_CONFLICT_SAFE_ACCOUNT_LINK=false`). The owner authorized activation for 2026-12-30, conditional on the day's prerequisites. Its observation (T4) starts only after that window.
- F5 is published and **not activated**. Its pre-activation observation runs until **2027-01-11** (see below).
- Automatic confirmation: the deployment flag is `enforce` and the live switch is **paused** (last read 2026-12-14). It stays paused.
- Google Ads: both search campaigns have been paused since 2026-12-18, with no spend since.
- No historical cleanup, backfill or financial remediation is authorized.

## Capability matrix

| Capability | Implemented | Published | Activated | Validated |
|---|---|---|---|---|
| F1 confirmation with verified occupancy | yes (#476) | yes | yes | Code and production **yes**. The `confirmation_occupancy_unresolved` alert and the pending queue are **not yet validated** on a real case |
| Capacity guards (`atomic`, confirmed enforcement), duration enforcement, flexible arrival | yes | yes | yes (`atomic` / `true` / `enforce` / `enforce`) | yes (synthetic and production checks at release). Durations rev 3 are still **proposed, not approved** |
| F2 durable booking mirror | yes (#477, #494) | yes | yes, since 2026-12-21 | **yes**: 72 h window GO on 2026-12-24 |
| F2/F4 secondary owner e-mail alert | yes (#518) | yes | yes, since 2026-12-28 | **yes**: drill on 2026-12-28 (1 alert, throttle, 1 recovery) |
| F10 job supervision (heartbeats, 90-day ops log) | yes (#484, #486, #487) | yes | yes (`CD1_OPS_EVENT_LOG=1`, ping key set) | **yes**: heartbeats UP; purge and alert route proven |
| Pooled TCP runtime credential (F7 P1) | yes (#482, #492) | yes | yes | **yes** for runtime and outbox. Stripe webhook path **not exercised** in production |
| Cloud backup runner (F9) | yes (#468, #480) | n/a (Cloud Run) | yes, since 2026-12-15 | **yes**: daily `SUMMARY COMPLETE` and a timed restore. Windows runner still runs in parallel |
| Session scope and profile-contact uniqueness (#513, #515) | yes | yes | yes (no flag) | Stage closed by the owner on 2026-12-28. Acceptance stays event-based |
| Quick Ops links from the Jobs Board, technician link recovery (#506, #504) | yes | yes | yes (no flag) | **pending**: first real reissue and open, and first open from the Jobs Board |
| Completion hardening and pay-and-finish (#508, #507) | yes | yes | yes (no flag) | **not exercised**: no real completion, settlement or incident hold yet. The daily duplicate check continues |
| F4 conflict-safe account link and reversal tool (#477, #521, #522) | yes | yes | **no** | Disposable two-store verification and paired read-only inventory **passed**. Production validation starts after activation |
| F5 notification delivery state (#511) | yes | yes | **no** (flag absent) | Pre-activation observation **open** (cap 2027-01-11) |
| SMS owner quick reply (#505) | yes | yes | **no** | Activation **NO-GO**: the SMS provider re-subscribes on a keyword the app treats differently |
| CRM phases 1–2 (manual leads, read-only overview) | yes (#465, #466) | yes | yes; assisted booking **no** | Read path validated on 2026-12-10. Assisted writes not activated |
| Owner Studio catalog | yes | yes; migrations applied 2026-12-27 | **no** (`OWNER_STUDIO_ENABLED=false`) | DB level only |
| Smart auto-confirmation and territory gate | yes (#444, #459) | yes | flag `enforce`, live switch **paused** | **no** (paused) |
| Internal ad attribution (capture, report, purge) | yes (#455) | yes | yes; click ids and export **off** | yes: purge runs, reports read |
| Privacy & Consent V2 | yes (#447–#451) | yes | yes | yes (2026-12-04) |
| MRI phase 1 (RevOps load and coverage) | yes (#498) | yes | yes | yes (QA traffic, 2026-12-19) |
| Customer online card payments | partly | yes | **no** (`customerPayments=false`) | n/a |
| Review requests (SMS/e-mail) | yes (#432) | yes | **no** (consent and campaign gates) | n/a |
| Request expiry (F3) | yes | yes | `shadow` | Shadow does not yet record what enforce would do |

## F5 status (precise)

- **Published and technically validated, not activated.**
  - Event A: migration `20261228120000` applied on 2026-12-28.
  - Event B: code released in `6b31c140` and carried by every later deploy.
  - `CD1_NOTIFICATION_DELIVERY_STATE` is absent.
- **The observation covers the release with the flag absent, not the feature.**
  - It checks that the new code paths that run with the gate off (rollback guards, unchanged sends, retention purge) cause no regressions.
  - It opened 2026-12-28 02:12Z. Its cap is **2027-01-11** (T4, 14 days).
- **Open events:**
  - first real SMS with a `delivered` callback;
  - first real transactional e-mail;
  - first real Quick Ops action;
  - every day: 0 duplicates and 0 rows with `submitStartedAt` or `ambiguousAt`.
  - The post-release retention purge is already met.
  - An event that does not occur by the cap closes as **"not exercised"** and becomes a permanent daily check. That is not acceptance.
- **Activation is a separate T4 event** after the observation closes:
  1. same-day backups;
  2. owner authorization;
  3. the "after activation" tests in [features/f5-notification-delivery-state.md](features/f5-notification-delivery-state.md).
  - F5 active, together with F4 active, is a prerequisite for CRM assisted writes and for resuming automatic confirmation.

## Automatic confirmation: commercial reassessment

**Previous position (2026-12-14):** NO-GO, keep paused.

**New position:** still paused, but promoted from "future" to an explicit **M2 conversion lever**, with gates that can actually be met.

- **Why it matters commercially:**
  - a request in `pending_review` is not a booking until someone confirms it;
  - at current volume, every lost request is material;
  - a slow manual confirmation is a likely leak between submit and a confirmed job;
  - instant confirmation inside the approved territory is the strongest funnel lever that needs no ad spend.
- **Why it stays paused now:**
  - (a) service durations rev 3 are not approved, and rev 1 underestimates large vehicles, so auto-confirmed jobs could overbook a day;
  - (b) the F1 alert and the pending queue are not yet validated on a real case;
  - (c) without F5, an ambiguous confirmation SMS or e-mail cannot be told apart from a delivered one;
  - (d) weekends are closed after 2026-12-27, so the benefit is limited to weekday slots.
- **Interim measure (no code, no flag):**
  - set a target time for manual confirmation during business hours (the owner sets the target);
  - measure it from the request and confirmation timestamps already stored.
- **Gates to resume the switch** (each one is an owner decision, T3 per release-policy.md §5):
  1. durations approved;
  2. F5 active;
  3. F1 alert path proven once, synthetic or real;
  4. a manual time-to-confirm baseline recorded over at least 10 real requests or 30 days;
  5. resume in a single dispatch week, with a daily review of every auto-confirmed job.
- **Rollback:** pause the switch. No deploy is needed.

## Milestones

Each item still needs its own owner authorization. Inside a milestone, items are in the suggested order.

### M1 — Security and stability
1. **F4 activation** (authorized for 2026-12-30), then its T4 observation and the manual review of the first links.
2. **F5 observation** to its close (by 2027-01-11), then activation as a separate T4 event.
3. **F7 R1**: revoke the legacy database credential.
   - Only after the F4 and F5 observations close, on a day with no release.
   - Criteria R1a–R1e and the plan are in owner-private storage.
   - Then, one window each: remove local plaintext copies, revoke the remaining legacy strings, rotate the deploy token, rotate the remaining secret families.
   - **Provisional window (owner, 2026-12-30): 2027-01-14, 10:30–11:15 ET.** It is a placeholder, not an authorization. Execution needs all of:
     - the F4 and F5 observations formally closed;
     - R1 preconditions revalidated on the day;
     - no concurrent operation;
     - the owner's express authorization.
   - The end of F4's 14-day cap closes its observation as "not exercised" if the real-booking criteria have not run. That is **not** validation of F4 (release-policy.md §3).
4. **Account security** (owner checklist, private):
   - MFA on every provider account with admin reach;
   - every credential-type deployment variable marked as secret;
   - session secrets scoped to production.
5. **F9 close-out:**
   - W2 to W5: record a weekly `verify-remote`, then disable the Windows task without deleting it;
   - then the Prisma plan decision (P-a to P-d), never in the R1 window.
6. **F6, historical ledger lineage:**
   - read-only classification of production versus synthetic rows;
   - include the ~172 stale mirror rows that disagree with Blob `archived_test`;
   - required before any revenue or ROAS reporting.
7. **F8, admin session hardening and individual admin identities.** Today there is one shared admin credential. This is the prerequisite for admin-field encryption.
8. **F3:** make shadow mode record what enforce would do, and set a policy for old holds.
9. **Hygiene:**
   - normalize the `pg` SSL mode (its warning is logged at ERROR level);
   - do not publish within ~2 min of :00, :15, :30 or :45 (scheduled jobs skip a slot);
   - F12 dependency triage under freeze.

### M2 — Operational and commercial readiness
1. **First real runs of the unexercised paths:**
   - technician completion, settlement and incident hold;
   - Quick Ops reissue and open;
   - Stripe webhook on pooled TCP.
   - The daily duplicate checks stay until each path has run.
2. **Google Ads measurement correction** before any reactivation (plan in owner-private storage):
   - primary conversions limited to real booking and lead actions;
   - the purchase action fixed or removed;
   - enhanced conversions confirmed;
   - account assets cleaned of unsupported claims and retired numbers;
   - one end-to-end test of "Book appointment" in production.
   - The resumption criteria from the 2026-12-18 audit still apply.
3. **Automatic confirmation:** the gates above, starting with durations approval.
4. **Capacity and funnel:**
   - reopen weekend capacity, or publish real weekday capacity;
   - review → submit conversion target of at least 50 %.
5. **Customer communications:**
   - fix the duplicated thank-you sentence in the completion SMS;
   - decide where calls to the SMS number forward (the change was approved but is not recorded as done);
   - add a manual call log in the CRM (the public number is outside every system).
6. **#505 owner quick reply**, once the keyword mismatch is resolved or accepted.
7. **CRM assisted writes**, after F4 and F5 are active and two-factor contact matching is in place.
8. **Owner Studio** activation and the first authenticated catalog read.
9. **Click-id capture** (`CD1_AD_ATTRIBUTION_CLICK_IDS=on`), moved up from M3 by the owner on 2026-12-30, **before** any Ads resumption. A click with no stored id can never be attributed later, and Google accepts imports only up to 90 days after the click.
   - No dependency on F6: storing the id on the booking does not touch the ledger.
   - Policy text and consent version follow the flag at build time (#525, consent V3): with the flag off the published policy is unchanged; turning it on renews only Marketing.
   - Sequence, each step with its own authorization:
     1. code release with the flag absent (T2): the published policy is byte-identical to today's; adds `Sec-GPC` and the restore guard;
     2. prerequisite: Shared Drive backup retention ≤ 70 days enforced;
     3. env-only republish with the flag on and `CD1_PRIVACY_CLICK_IDS_EFFECTIVE_DATE` (T3: personal data, Sec M): server gate, v3 policy and V3 consent change together;
     4. proof without production QA bookings (owner decision on method), then the 120-day purge and admin withdrawal confirmed on real traffic.
   - Coverage is partial (Marketing consent only); reports always show coverage.

### M3 — Commercial intelligence and growth
1. **Review volume.** Google has 13 reviews, against 100–260 for the local leaders. Review requests need a consent version and a campaign update (owner decision).
2. **Ads reactivation:**
   - Hudson exact match only, with the stop rules from the 2026-12-18 audit;
   - after M2.2 and after 2027-01-05.
3. **MRI phase 2** (#501, flag off):
   - the unified channel, funnel and revenue panel;
   - v2 reassessment at 30 or more consented starts;
   - requires F6.
4. **Offline conversion export** (`CD1_AD_ATTRIBUTION_EXPORT`), after a privacy policy update.
   - "Booking confirmed" uses only the booking event log, so it does not need F6.
   - "Service paid" with value, conversion adjustments, and official CAC/ROAS need F6.
   - Capture moved to M2.9.
5. **Organic:**
   - #503 (submit telemetry, truck SEO);
   - #496 (similarity brief);
   - GSC checkpoints and hub differentiation.
6. **Customer online payments (Stripe)**, as a separate financial T4.

### M4 — Expansion, white-label and SaaS
1. Multi-team capacity lanes, territories and technician availability (code gate-off).
2. Commercial vehicles phase 2B: pricing and checkout. Owner decisions are open.
3. Spring 2027 geographic expansion plan (owner-private).
4. Mobile apps: an Expo ops app and a customer PWA. Phase 0 is individual ops principals, shared with M1.7.
5. **White-label / multi-tenant SaaS.** Not designed yet.
   - Scope: tenant isolation of stores and database; per-tenant branding, config and credentials; billing.
   - Prerequisites: M1 complete, individual identities, F6.
6. Selective envelope encryption of admin-only fields, after F8.

## Objective exit criteria (unchanged; owner-private detail)

**R1 (F7)**
- R1a: at least 7 stable days on the dedicated credential. Met since 2026-12-24.
- R1b: no production consumer on the legacy credential.
- R1c: every rollback target built after `6b21fa3d`. Met: `6b32e31f`, `6b327058`, `6b31dda2`, `6b31c140`.
- R1d: same-day cloud `SUMMARY COMPLETE`.
- R1e: no overlap with an observation that depends on DB signals. That now means F4 and F5.

**Windows runner retirement (F9)**
- W1: 7 consecutive scheduled cloud days. Met since 2026-12-21.
- W2: a weekly verify on record.
- W3 and W4: done.
- W5: disable the task; do not delete it.

**Prisma plan downgrade:** criteria P-a to P-d; never in the R1 window.

## Draft PRs

- No release candidate is queued.
- #503, #501 and #496 follow release-policy.md §7, each with its own authorization.
- #489 is superseded by #522 and kept open.
- About 35 older drafts (#203–#417) are **not** release candidates: they were never re-validated against current master. Do not merge or revive one without an owner decision, a rebase and full CI.

## Rollback

Chain: `6b33a901` → `6b32e31f` → `6b327058` → `6b31dda2` → `6b31c140`.
- `6b31c140` needs the owner-private containment steps first.
- Once R1 runs, never restore a deploy built before `6b21fa3d`.
- Never restore a pre-F1 deploy (`6b1b4189`, `6b1b3d64`).
- Capacity enforcement stays on.

## Evidence index

- F1: [features/f1-confirm-occupancy.md](features/f1-confirm-occupancy.md), [review-pr-476.md](review-pr-476.md).
- F2/F4: [features/f2-booking-mirror.md](features/f2-booking-mirror.md), [features/f2-reconciliation-budget.md](features/f2-reconciliation-budget.md), [features/f4-customer-identity-linking.md](features/f4-customer-identity-linking.md).
- F5: [features/f5-notification-delivery-state.md](features/f5-notification-delivery-state.md).
- F10: [features/f10-job-supervision.md](features/f10-job-supervision.md).
- Quick Ops and completion: [features/admin-quick-ops-links.md](features/admin-quick-ops-links.md), [features/tech-complete-job-hardening.md](features/tech-complete-job-hardening.md), [features/jobs-board-pay-and-finish.md](features/jobs-board-pay-and-finish.md).
- Booking UX and analytics: [features/booking-commercial-ux-analytics.md](features/booking-commercial-ux-analytics.md). MRI: [features/mri-phase1-revops.md](features/mri-phase1-revops.md).
- Backups: [features/cloud-backup-runner.md](features/cloud-backup-runner.md), runbooks §6.
