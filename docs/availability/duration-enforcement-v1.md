# Operational Duration Enforcement V1 (single team)

Module: `netlify/lib/duration-enforcement.js`. Gate: `CD1_DURATION_ENFORCEMENT` (`netlify/lib/booking-runtime-gates.js`).
Every gate defaults to **off**. Nothing in this release turns anything on.

## 1. What it does

When the gate is `enforce`, a booking's occupancy is its owner-approved occupied interval instead of a single 2-hour window:

```
start       = the booking's internal operational slot (8:00, 10:00, 12:00, 2:00, 4:00)
completion  = start + service minutes + prep/cleanup        (must be <= approved workday end)
occupiedEnd = completion + travel                           (team free again)
cells       = every start s in the full slot inventory (8:00, 10:00, 12:00, 2:00, 4:00)
              with start <= s < occupiedEnd
```

Cells come from the full inventory, not only the windows offered on that date. If the owner later opens a window inside a booked interval (for example 12:00 on a day that offered only 8:00 and 2:00), it is already held. Holding a start nobody can book costs nothing.

Rules:
- **Service minutes:**
  - package × vehicle size, plus approved add-ons;
  - per-unit add-ons are multiplied by quantity;
  - several vehicles are worked in sequence by the single team.
- **Buffers:** prep/cleanup and travel apply once per booking, never per vehicle, and are never added again on top of a stored interval.
- **Working hours:**
  - the start must be at or after the approved `workdayStart`;
  - completion must be at or before the approved `workdayEnd`;
  - travel may run past the end of the day.
- **Single team:**
  - every cell has a capacity of 1 under enforcement;
  - a date exception with a higher capacity never lets two intervals overlap;
  - its windows and closures are unchanged.
- **Grid cells are exact for one team.** Every buffer trails the start, and every start is on the grid (see `capacity-engine-v1.md` §2).

| Case | Occupancy | Review |
|---|---|---|
| Car package + size + add-ons all approved | approved interval ∪ legacy cells | eligible for a future auto-confirmation |
| Car with any unapproved value (package cell, add-on, size) | from start **to the end of the day** ∪ legacy cells | manual (`duration_not_approved`) |
| Unsupported category (boats, powersports…), commercial / fleet | from start to the end of the day | manual |
| Ceramic coating | existing ceramic policy and cells, unchanged | manual (`ceramic_coating`) |
| RV | existing RV estimate and cells, unchanged | manual (`rv`) |

No duration is invented, draft values are never read, and an unknown duration never creates an opening.

## 2. Where it is enforced

The cells are stored on the booking as an explicit `appointmentSchedule.days` entry (`durationEnforced: true`). Every existing reader and writer of the occupancy index already honors explicit schedule days. So the **existing occupancy index is the only occupancy store**: no new key format, and no second system to keep consistent.

| Operation | Entry point | Under `enforce` |
|---|---|---|
| Public availability | `booking-availability` `selection`, `nearby`, `check_slot` | A start is offered only when the cart's interval fits. The cart comes from the `services` parameter that the calendar now sends; a missing cart is planned until the end of the day. A configuration read failure returns 503. |
| Checkout draft | `submit-booking` → `enforceScheduleFields` → `checkoutCapacity.holdDraft` | The draft holds every cell under the day lock (single-team capacity). The record stores the snapshot. |
| Checkout finalization | `enforceScheduleFields` → `checkoutCapacity.reserveFinal` | The booked span is the enforced span, re-planned from the current approval. |
| Admin creation | `checkoutCapacity.createWithCapacity` | The plan comes before the reservation. The record written is the planned object. |
| Manual confirmation, Confirm & Assign, QuickOps, Jobs Board, update-booking | `checkoutCapacity.protectConfirmation` (wraps the #436 transition) | Inside the lock: plan, check, reserve missing cells, then `run(patch)`. The CAS transition stores the span and snapshot. A conflict keeps the booking pending; outside working hours returns 409. |
| Rescheduling | `booking-commands.prepareRescheduleMove` → `checkoutCapacity.relocate` | The new span is revalidated under the lock of both dates before the old one is released. A conflict keeps the old span. |
| Service change (package, vehicle, add-on) | `booking-repository.commitBooking` (every admin, QuickOps and financial mutation) | When the duration inputs changed on a scheduled booking that has not started, the new span is reserved under the lock **before** the record is replaced. A conflict returns 409 and keeps the old record and reservation. |
| Cancellation | `commitBooking` → `syncSlotIndex` | Releases every cell of the explicit span. |

**Gate dependency.** `enforce` is effective only with `CD1_REQUEST_CAPACITY_MODE=atomic` (checkout and admin creation under the lock), `CD1_CONFIRMED_CAPACITY_ENFORCEMENT` (confirmations under the lock) and Postgres configured. Otherwise it falls back to `shadow`.

## 3. Duration snapshot (`booking.durationSnapshot`, schemaVersion 1)

```js
{
  schemaVersion: 1, engineVersion: 1,
  enforced: true,                       // false for ceramic / RV (existing policy kept)
  source: 'owner_approved' | 'unknown_until_day_end' | 'existing_ceramic_policy' | 'existing_rv_estimate',
  approvalVersion, configFingerprint,   // the Service Duration Manager approval used
  inputsFingerprint,                    // category, package, size, add-ons + qty (canonical aggregate)
  serviceMinutes, prepCleanupMinutes, travelBufferMinutes, occupiedMinutes,
  vehicles: [{ index, category, packageId, classId, source, serviceMinutes, lines: [{ kind, id, qty, minutes, counted }] }],
  interval: { date, startTime, startMinutes, completionMinutes, occupiedEndMinutes },
  workday: { startMinutes, endMinutes },
  cells, legacyCells,
  manualReview: null | 'duration_not_approved' | 'unsupported_category' | 'commercial_vehicle' | 'ceramic_coating' | 'rv',
  autoConfirmEligible, keptPreviousSnapshot,
  missing: [{ path, reason }],
  computedAt, computedFor,              // checkout | admin_create | confirm | reschedule | service_change
  history: [{ source, approvalVersion, occupiedMinutes, inputsFingerprint, date, startTime, cells, computedAt, replacedAt, replacedFor }]  // last 10
}
```

**Configuration changes never shorten a reservation silently:**
- the stored snapshot is a **floor** for every operation except an explicit, revalidated service change: a confirmation or a move keeps the **longer** of the snapshot and the current approval, also when the service inputs changed while the gate was off;
- it also keeps its snapshot when the approval becomes incomplete;
- a service change re-resolves and records the replaced snapshot in `history` (`replacedFor: 'service_change'`);
- a move records the previous date and start.

**Client input:** a client-supplied `durationSnapshot` is always discarded, also with the gate off.

## 4. Consistency across storage systems

There are two stores: the booking record (Blobs `cd1-bookings`) and the occupancy index (Blobs `cd1-slot-index`). The lock lives in Postgres, and Postgres holds no booking data, so a Postgres rollback never undoes a Blobs write. The order is always **reserve first, then write the record, compensate on failure**:

| Writer | Order | If the record write fails |
|---|---|---|
| Checkout draft | index hold (under the lock), then the draft record | The hold expires on its own (2 h) and occupies meanwhile (fail-closed). |
| Finalization | pending record, then the booked span (under the lock), then the confirmed record | Existing #439 recovery: `finalReady` and idempotent repair. |
| Admin creation | span (under the lock), then the record | Own keys go back to the pre-attempt snapshot. An ambiguous write that did land keeps the reservation. |
| Confirmation | missing cells (under the lock), then the CAS transition with the snapshot | Own keys are restored unless the booking turns out to be confirmed (ambiguous outcome: keep). |
| Service change | new span (under the lock), then the CAS record write | `compensate()` puts own keys back to the pre-attempt snapshot. The stored record still names the old span. |
| Reschedule | new span (under the lock of both dates), record, then the old span released (`slotReleasePending`) | Existing #436 recovery (`recoverRescheduleAttempt`). |

**Other guarantees:**
- **Idempotent retries:** the same booking and span write nothing new.
- **Compensation is narrow:** it touches only the attempting booking's own keys.
- **Bias:** a failed cleanup leaves extra keys of the same booking. That over-protects; it never under-protects.

## 5. Gate states and rollback

| `CD1_DURATION_ENFORCEMENT` | Effect |
|---|---|
| unset / `off` (default) | Existing behavior. The duration configuration is never read. Bookings reserved during enforcement keep their explicit span; a move keeps their snapshot duration. |
| `shadow` | Computes the approved plan next to every live decision (checkout draft and finalization, availability selection, admin creation, confirmation, reschedule) and logs a PII-free `[duration-enforcement] shadow` line (label, configReady, source, occupied minutes, live vs enforced cells, extra cells). Never changes a decision, a record or the index. Time-boxed at 1.5 s. |
| `enforce` | As in §2, when the gate dependencies hold (otherwise it behaves as `shadow`). Per request: a configuration read failure returns 503; an unapproved or incomplete configuration means existing behavior for that request, with a rate-limited `enforce_blocked_by_configuration` warning. |

**Rollback:** set `CD1_DURATION_ENFORCEMENT=off` (or unset it) and deploy.
- Every reservation made during enforcement keeps all its cells. Explicit schedule days are read by every writer, including code from before this PR.
- A move after rollback keeps the snapshot duration as a floor, even if the service was edited while the gate was off. A service edit with the gate off never re-plans, so the cells stay as reserved.
- New bookings return to the legacy span and still respect the enforced cells.
- No data migration and no cleanup is needed.

## 6. Minimum owner-approved configuration (Service Duration Manager)

`assessConfiguration` blocks enforcement until **all** of the following are approved:

1. `workdayStart` and `workdayEnd`.
2. `prepCleanupMinutes` and `travelBufferMinutes` (0 is valid).
3. `simultaneousTeams` (V1 schedules one team regardless of the value).
4. `multiVehicle`. (`parallelAddons` may stay undecided since Smart Auto-Confirmation V1: every add-on is then counted in full. See `smart-auto-confirmation-v1.md`.)
5. At least one package × size duration.
6. `maxDailyJobs` and `maxDailyServiceMinutes` left **empty**. V1 does not enforce daily limits, so a configured limit blocks enforcement instead of being silently ignored.

Package, size or add-on cells that are not approved do not block activation. Those bookings occupy until the end of the day and are reviewed manually. To get real benefit, approve the cells for the packages actually sold (the 62 applicable car cells) and the add-ons offered with them.

## 7. Activation sequence (each step a separate, authorized release)

0. **Prerequisite release:** remove the expired `CD1_LOCK_DIAGNOSTIC_UNTIL` production variable. The diagnostic endpoint is removed in this PR.
1. **Owner approval** of the §6 configuration in Owner Studio → Service durations.
2. **`CD1_REQUEST_CAPACITY_MODE=atomic`:**
   - observe 503 busy rates and lock hold times;
   - rollback: unset and deploy.
3. **`CD1_CONFIRMED_CAPACITY_ENFORCEMENT=true`:** observe 409 confirmation conflicts.
4. **`CD1_DURATION_ENFORCEMENT=shadow`:**
   - review the shadow lines for at least a week of real bookings;
   - watch `extraCells`, `decision`, `manualReview` and `configReady`;
   - fix the configuration until there are no surprises.
5. **`CD1_DURATION_ENFORCEMENT=enforce`:**
   - do it at a quiet hour;
   - watch 409 `outside_working_hours` and `capacity_conflict`, and calendar availability;
   - rollback is §5.

## 8. Not in V1

- Automatic confirmation.
- Alternative offers.
- The 5-request policy.
- Several teams.
- Daily limits.
- Travel time computed from distance.
- Multi-day spans for approved services. Ceramic keeps its own multi-day policy.

`dayAutoConfirmEligibility(occupancy)` is the future day-level prerequisite. It is not wired. A day with any confirmed occupant whose interval is not exact and owner-approved (legacy duration, unknown, orphan, ceramic, RV) is never eligible.
