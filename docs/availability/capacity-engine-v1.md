# Service Duration & Capacity Engine V1 (single team, evaluation only)

Module: `netlify/lib/capacity-engine.js`. Admin surface: **Owner Studio → Service durations → Capacity preview** (ops-settings action `preview_capacity`).

**This release does not change booking behavior:**
- No booking is blocked, held or confirmed by the engine.
- Enforcement is unavailable in code: `ENFORCEMENT_AVAILABLE = false`, and `isCapacityEnforcementActive()` always returns false.
- Smart Auto-Confirmation is neither implemented nor activated.


## 0. Revision (2026-11-29): request capacity is separate from confirmed capacity

The owner may accept several **requests** for the same arrival window with one team. The engine keeps three capacities apart:

| Commitment | Source | Request place? | Team time? |
|---|---|---|---|
| `checkout_hold` | dated draft or request-ledger hold (expires) | yes | no |
| `requested` | submitted, not confirmed (`pending_review`), incl. alternative offers awaiting the customer | yes | no |
| `confirmed` | confirmed, or active or completed field work; or an engine record | no | yes |
| `offer_hold` | engine record for an alternative time offered to the customer (expires) | no | yes |
| `unknown` | hold without a readable booking | yes (fail closed) | yes (fail closed) |

**APIs:**
- `reserveRequestSlot` / `releaseRequestSlot`: request ledger `capacity-request/<date>/<slot>/<state>/<exp>/<id>`, counted per window against `policy.maxRequestsPerWindow`. Without a policy the limit falls back to the current slot capacity.
- `reserveConfirmedInterval` (commitment `confirmed` or `offer_hold`): reserves the operational interval; confirming frees the booking's request place.
- `releaseCapacityInterval` / `relocateCapacityInterval`: cover both capacities.

All of them run under the same Postgres day lock with strong reads.

**Owner decisions approved for implementation (not activation)** (`APPROVED_POLICY_DECISIONS`, applied through `policyFromDecisions()`):

| Decision | Value |
|---|---|
| Max active pending requests per arrival window | 5 |
| Fulfillment teams | 1 |
| Request validity | 24 h |
| Offer validity | 4 h |
| Offer capacity hold | enabled |
| Confirmation mode | hybrid |

These values are the proposed defaults for the Booking Policy Manager. Nothing reads them at runtime yet, and the request limit is always passed in as configuration.

**Consequences:**
- The unknown-duration rule (occupy until the end of the day) applies only to **confirmed** commitments.
- `planBookingCapacity` returns `request` (window count, limit and source) next to the confirmation `decision`.
- The QuickOps grouping contract is in `quickops-grouped-requests.md`.


## 1. Duration calculation

`resolveOperationalDuration(doc, { vehicles, date })` reads **only `doc.approved`** from the Service Duration Manager document. Drafts are never read.

| Input | Rule |
|---|---|
| Package × vehicle class | `approved.packages[pkg][class]`. A missing cell is reported as `not_approved`, and nothing is estimated. |
| Add-ons | `approved.addons[id]`, flat or by class. Per-unit add-ons are multiplied by quantity (capped at 20); flat add-ons ignore quantity. |
| Parallel add-ons | An add-on is excluded from the total only when its approved `parallel === true` **and** the approved `capacity.parallelAddons === 'per_addon'`. An undefined or undecided rule, or one set only in the draft, is counted in full. |
| Multiple vehicles | `capacity.multiVehicle` must be approved. One team works vehicles in sequence, even under `parallel_when_teams_available`. |
| Prep / cleanup, travel | `capacity.prepCleanupMinutes` and `capacity.travelBufferMinutes` must be approved; an explicit 0 is valid. Each is applied once per booking. |
| Teams | `teamsByWeekday[dow]` or `simultaneousTeams` must be approved. More than one team is reported in a note and still scheduled as one (conservative). |
| Ceramic | Unchanged `ceramic-coating.durationForVehicle` minutes, source `existing_ceramic_policy`. Not owner-approved, so never eligible for auto-confirmation. Not applicable to the Full-Size Cargo Van. |
| RV | Unchanged exterior-wash estimate, source `existing_rv_estimate`. Never eligible. |
| Boats, powersports, trucks, fleet | `category_not_configured`. Never eligible. |

The result explains itself:
- per-vehicle lines;
- the add-ons excluded as parallel;
- `missing[]` with the exact configuration path;
- notes;
- `approvalVersion` and `configFingerprint`;
- `durationSource`;
- `autoConfirmEligible`, which is true only when every value is complete and owner-approved.

## 2. Interval and capacity model

```
operationalStart = the booking's internal slot (preferredTime: 8:00, 10:00, 12:00 PM, 2:00 PM, 4:00 PM)
completion       = start + service + prep/cleanup        (on-site work finished: the end-of-day check)
occupiedEnd      = completion + travel                   (team free for the next job)
occupied         = [start, occupiedEnd)
cells            = grid starts s with start <= s < occupiedEnd
```

**Why grid cells are exact for one team.** Every buffer trails the start, and every start sits on the grid. So a later booking overlaps this one exactly when its start cell lies inside `cells`, and an earlier booking overlaps exactly when its own interval reaches this start. Reserving the touched cells is therefore the same as checking overlap minute by minute. A job ending exactly at 10:00 leaves the 10:00 cell free.

**Arrival windows** are the customer-facing 3-hour promise. They are checked for compatibility (the operational start must fall inside the window) but never treated as capacity. Overlapping windows share the one team.

**Working hours:**
- the start must be at or after `workdayStart`, and completion at or before `workdayEnd`;
- travel may run past the end of the day;
- unapproved hours mean `incomplete_configuration`.

**Daily limits:** `maxDailyJobs` and `maxDailyServiceMinutes` apply only when configured.

**Closed dates, holidays, Sundays:** come from the existing `slotsForDate`.
- An opened Sunday override is schedulable.
- A plain Sunday, a holiday or a disabled date is `not_schedulable`.

## 3. Existing bookings and unknown durations

`readDayOccupancy(date)` takes **who** holds the day from the slot index and **how long** from the following sources:

| Source | Interval |
|---|---|
| `engine_record` | Exact interval written by the engine (`capacity-interval/<date>/<id>`) |
| `recorded_duration` | The booking's own `appointmentDurationMinutes` plus the current approved buffers. Existing bookings keep their recorded duration. |
| `unknown_duration` | No reliable duration: occupies **from its start to the end of the day**. It is never assumed to be a short job. |
| `orphan_hold` | An index hold with no readable booking: same conservative treatment |

**Read failures and holds:**
- Booking records are read by key only (`allowScan: false`).
- Any failure (index, interval records, booking records or configuration) returns `unavailable`. A failed read never produces capacity.
- Active draft holds occupy until they expire; expired drafts are ignored.

Manual workflows are not blocked. The preview reports warnings for overlap, unknown durations, working hours and arrival windows.

## 4. Atomic reservation (activation release)

`reserveConfirmedInterval` / `releaseCapacityInterval` / `relocateCapacityInterval` (and `reserveRequestSlot` for request places, see §0):

1. **Day lock.** A Postgres transaction holds `pg_advisory_xact_lock(hashtextextended('cd1-capacity-day:<date>'))` for every date involved, taken in sorted order. It is released on commit, rollback or connection loss. Without Postgres the lock is unavailable and the call fails closed.
2. **Re-resolve and recheck.** Under the lock, the engine reads the current approved configuration. If the `approvalVersion` or `configFingerprint` differ from the preview, it returns `capacity_config_changed`.
3. **Strong read of occupancy.** The slot-index store is opened with `consistency: 'strong'`. If occupancy cannot be read, the call returns `occupancy_read_failed`.
4. **Decide.** Anything other than `fits` is refused.
5. **Write and verify.**
   - The engine writes the index key for every touched cell (state `booked`, or `draft` with an expiry) plus the interval record.
   - It deletes this booking's keys that the interval no longer needs (draft-to-booked conversion).
   - It verifies the result with a strong read.
   - A partial write deletes only the keys this attempt wrote.
6. **Idempotent retries.** The same booking with the same interval and state returns `idempotent: true` and writes nothing.
7. **Cancellation** deletes the booking's keys and record, and is idempotent.
8. **Rescheduling** reserves the new interval first, with the old one excluded as the same booking, then drops the old keys. If the target is taken, the old occupancy stays.

**Compatibility:** engine keys use the existing slot-index format, so public availability and the legacy `reserveBookedSpan` see and respect engine-held cells.

### Architectural finding: the existing reservation path is not linearizable across instances

The existing `reserveBookedSpan` (live today) has three weaknesses:
- It serializes span claims (`onlyIfNew`) only while a reservation is in flight.
- Its occupancy reads (`store.list`) use the store's default **eventual** consistency, which is edge-cached and can be about 60 s stale.
- `withSpanGate` is in-process only.

After instance A commits and releases its claims, instance B can therefore claim the same cells and read a stale list that lacks A's keys. Two tests reproduce this:
- *"documents the live-path finding"* models the stale list and shows `reserveBookedSpan` admitting a second booking on the same cell.
- *"demonstrates why the lock is required"* shows interleaved reads double-booking without a cross-instance lock.

How often it happens in production is unknown: it needs two finalizations for the same cell within the propagation window.

V1 resolves this for the engine path (Postgres day lock plus strong reads). Activation must route **every** reservation for a date through the engine, so that no legacy writer races it. The legacy path is unchanged in this PR. Hardening it (opening the slot-index store with strong consistency) changes live checkout behavior and needs its own authorization.

## 5. Gate and evaluation-only mode

| `CD1_CAPACITY_ENGINE_MODE` | Effect |
|---|---|
| unset / `off` (default) | `submit-booking` returns from the hook before loading the engine. No behavior change. |
| `evaluate` | Just before the existing `reserveBookedSpan`, `submit-booking` computes the decision the engine would make and logs a summary with no PII (masked reference, decision, eligibility, source, minutes, conflict and missing counts). It is time-boxed at 1.5 s, never throws, and never changes the booking, the reservation or the response. |
| `enforce`, `on`, `true`, `1` | Refused: treated as `off`, reason `enforcement_not_available_in_this_release`. |

Saving or approving durations does not change the gate. The historical `autoConfirmAppointments` flag is not read; a source guard test checks this.

## 6. Admin capacity preview

Owner Studio → Service durations → **Capacity preview**:
- Inputs: date, operational start, arrival window and number of vehicles. Package, class and add-ons come from the Effective-duration section.
- Output:
  - decision;
  - service duration with source and approval version;
  - buffers;
  - occupied interval and held cells;
  - estimated completion;
  - arrival-window compatibility;
  - conflicts and the bookings already on that day (masked references);
  - missing configuration;
  - remaining capacity (jobs, service minutes, free team minutes, free starts).
- The preview is read-only: it reserves nothing and creates no configuration document.

## 7. Activation path (separate, authorized release)

1. The owner approves:
   - the car durations;
   - add-on durations and the parallel rules;
   - buffers, working hours, teams and the multi-vehicle policy;
   - optional daily limits.
2. Deploy with `CD1_CAPACITY_ENGINE_MODE=evaluate` and review the shadow decisions against real bookings.
3. Activation PR:
   - route draft holds, finalize, cancel and reschedule through the engine with `createPostgresLock`;
   - record the `capacityRecordFields` on bookings (`appointmentDurationMinutes`, `durationSource`, `durationApprovalVersion`, `occupiedInterval`, `capacityEngineVersion`);
   - backfill or confirm durations for future bookings that are still `unknown_duration`;
   - make enforcement available behind a new default-off gate.
4. Smart Auto-Confirmation (separate PR) may confirm only when `autoConfirmEligible` is true **and** the reservation succeeded under the lock.

## 8. Rollback

- **This PR:** revert it, or republish the previous deploy.
- **Interval records:** they live under `capacity-interval/` in `cd1-slot-index`, and none are written in V1.
- **Evaluate mode:** unset `CD1_CAPACITY_ENGINE_MODE` and redeploy.
