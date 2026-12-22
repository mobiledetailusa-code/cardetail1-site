# Feature map: multi-technician operations (readiness audit, 2026-12-22)

State: audit and tests implemented on branch `claude/sweet-fermi-aoistf`, from master `03a36503`. Every product change below is **proposed**. Nothing here changes production, flags, F2 or its monitoring.

**Verdict: NO-GO for contractors today.** The booking engine already supports several teams and passed 1, 3, 5 and 10 technicians in isolation. It is switched off, and it counts teams, not people. Individual availability, skills, contractor pay and offboarding are missing.

Inputs: `study/mobile-app` is not on GitHub, so it was not reviewed. The prototype continues `cursor/ops-command-mobile-proto-32d4` (PR #248). Production data and live settings were not read; flag states come from [policies-and-flags.md](../policies-and-flags.md).

## What exists, what needs a fix, what must be built

| Area | Exists (reuse) | Needs a fix | To build |
|---|---|---|---|
| Capacity | `capacity-lanes.js`: 1–10 teams by market, weekday, date and window, under the Postgres day lock. Off in production (`CD1_CAPACITY_LANES`) | Group reschedule chooses the team before the lock (test: "moved at the same moment"). Bursts can exhaust the 4 s lock budget | Team count derived from technicians who are actually available |
| Individual availability | None. Accounts hold only active/inactive | — | Weekly hours, days off, daily limit and home area per technician |
| Duration | Approved durations and buffers drive the occupied interval (`duration-enforcement.js`) | — | Compare planned with actual time per technician |
| Travel | One fixed buffer for every job | — | Buffer by origin and destination ZIP, using the existing ZIP coordinates. No paid maps API needed at first |
| Skills | `capabilities` and `serviceArea` are stored on the account; ladder and compound rules apply only to auction bids | Neither is checked at assignment | Fixed skill list, required skill per package, checked on every assignment path |
| Weather | Reschedule of one job, revalidated for capacity and technician | See group reschedule | Day view that proposes new times, records the reason and waits for the customer |
| Conflicts | One technician cannot hold two overlapping jobs, including travel | Applies only with lanes on, or on dates that already have multi-team reservations | — |
| Website intake | `submit-booking` → `checkout-capacity` | — | — |
| Phone intake | CRM assisted booking through the same capacity path; writes are off | Gates F4 and F5 in [roadmap-handoff.md](../roadmap-handoff.md) | — |
| Partner intake | None. The CRM source list has no partner value | — | Partner source and partner id on the lead and booking, through CRM assisted booking |
| Recurring customers | Subscriptions store `nextVisitDate` and a preferred technician | Neither is connected to a booking | Due list that opens a pre-filled assisted booking. No automatic booking at first |
| Manual assignment | `quick-ops-assign.js`: confirmed bookings only, version-checked, one link and text | Failed reassignment ended the current link: fixed in draft #504 | — |
| Assisted assignment | None | — | Ranked eligible technicians with reasons; the office decides |
| Automatic assignment | Auction, lowest bid wins | Simultaneous bids can lose one (test: "auction bids"); lowest price ignores quality and area | Shadow mode first, compared with the office's choices |
| Technician access | Individual accounts, sessions, server-side assignment check, customer details only 12 h before arrival | Offboarding must end every kind of access and release future jobs in one step | Second factor or device check, if the owner wants it |
| Office access | One admin login | F8 | Named office users with roles, so each assignment and payment has an author |
| Job closing | Photos, checklist, admin review, amount changes; cash and card settle in Postgres | #507 (Jobs Board) is a draft | — |
| Technician pay | One `techPayoutAmount` per booking, shown to the technician | Editable after completion; not versioned; "platform fee" is price minus pay only | Pay rate rules, a pay record frozen at completion, weekly statement, cash held by the technician, paid/unpaid state |
| Profitability | Customer ledger (`LedgerEntry`) | F6 before any financial report | Margin per job: collected, less refunds, pay, card fees, supplies and travel |

Technician pay must not be written to the customer ledger. It needs its own append-only table, which is a migration PR with owner approval.

## Test results

`tests/multi-tech-scale.test.js` uses the existing create → confirm → assign path, synthetic data, no SMS. All 36 tests pass with a disposable PostgreSQL 16.

Forty simultaneous requests for one day (four start times, mixed 60–180 min services):

| Technicians | Accepted | Technicians used | Double bookings |
|---|---|---|---|
| 1 | 2 | 1 | 0 |
| 3 | 6 | 3 | 0 |
| 5 | 9 | 5 | 0 |
| 10 | 19 | 10 | 0 |

Every accepted job found a free technician. These counts depend on the order and mix of requests; they are not a capacity forecast.

- **Simultaneous assignment (3, 5, 10):** one technician raced onto overlapping jobs gets exactly one; one job raced to several technicians gets exactly one owner.
- **Lock contention:** all teams share one lock per day. With 20 ms added to each Blob call, bursts of 3 and 5 all succeeded in about 0.9 and 1.5 s. In a burst of 15 with 10 technicians, 3 requests were refused as `booking_verification_unavailable` and 3 confirmations needed a retry. With 50 ms, 8 of those 15 were refused, and even a burst of 5 left one confirmation to retry. Nothing was double booked. Real Blob latency was not measured.
- **`gap:` tests** pin five current limits: one job at a time with lanes off, team count above the roster, skills and area ignored, group reschedule refusals, lost bid. Fixing one must break its test, which then gets the new rule.

```bash
node --require ./tests/support/test-isolation.cjs --test tests/multi-tech-scale.test.js
# PostgreSQL part: DATABASE_URL of a loopback database whose name contains "test"
# Lock contention: MULTI_TECH_LATENCY_MS=20
```

Not covered: real Blob latency, real SMS, browser load, `tech-jobs` list time with many bookings (it reads every booking; see `docs/quickops-daily-dispatch-security.md` §6).

## Prototype

`docs/prototypes/operations-multi-tech.html`: open it in a browser. Dispatch, day board, bad weather, technician statement and technician view for 1, 3, 5 and 10 technicians. Invented data and rates, no network calls, and outside the public build.

## Roadmap

Each item is a separate PR, flag off, with owner approval to release. Nothing merges or deploys until F2 monitoring ends.

| # | Item | Depends on |
|---|---|---|
| P0-1 | Release drafts #504, #506, #507 | F2 monitoring ends |
| P0-2 | Offboarding in one step: end access, list and release future jobs | #504 |
| P0-3 | Choose the team inside the lock on reschedule | — |
| P0-4 | Skill and area check on every assignment path | Owner's skill list |
| P0-5 | Technician availability, and team count never above available technicians | P0-4 |
| P0-6 | Pay record, weekly statement, cash held | Pay rules; migration approval |
| P1-1 | Assisted assignment (ranked list) | P0-4, P0-5 |
| P1-2 | Phone, partner and recurring intake through CRM assisted booking | F4, F5 |
| P1-3 | Named office users and roles | F8 |
| P1-4 | Travel buffer by ZIP; bad-weather view | P0-3, P0-5 |
| P2-1 | Margin per job | P0-6, F6 |
| P2-2 | Automatic assignment in shadow mode, then for simple washes | P1-1 with 30 days of data |
| P2-3 | Auction: conditional writes, or retire it | Owner decision |

## GO / NO-GO for contractors

All must be true. "Now" is the state on 2026-12-22.

| # | Criterion | Now |
|---|---|---|
| G1 | F2 monitoring closed and #504 live | No |
| G2 | `multi-tech-scale` green in CI with PostgreSQL, with no `gap:` test left for team count, skills and group reschedule | No |
| G3 | Zero overlapping jobs and zero confirmed jobs without an eligible technician 24 h before, over 14 days | Not measured |
| G4 | Team count never above available technicians, enforced by the server | No |
| G5 | Access tests: a technician reads 0 jobs, photos or customer details of another; offboarding ends all access within 1 minute | Partly |
| G6 | Pay set before assignment on 100 % of contractor jobs; statement matches jobs and cash to the cent for 2 weeks | No |
| G7 | Under 1 % of bookings refused by lock contention, measured in staging with real Blob latency | Not measured |
| G8 | Written contract, insurance and worker classification reviewed by a professional for NJ, NY and CT | Owner |
| G9 | Rollback rehearsed: lanes off keeps existing reservations and the overlap rule | Tested in isolation |

**Pilot after GO:** one contractor, two teams, one market, washes and details only, manual assignment, 14 days. Then three technicians for 14 days, then five. Stop and return to one team after any double booking, any exposure of customer data, or any unexplained pay difference.

## Owner decisions needed

1. Skill list, and which packages need which skill.
2. Pay rule: percentage, fixed amount per package or hourly; who pays supplies and fuel.
3. Whether contractors may collect cash.
4. Whether the auction stays.
