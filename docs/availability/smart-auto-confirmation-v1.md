# Smart Auto-Confirmation V1

**Modules:**
- `netlify/lib/auto-confirmation.js` (decision, emergency switch);
- `netlify/lib/request-expiry.js` (pending-request validity);
- `netlify/lib/booking-duration-adjustment.js` (owner duration adjustment);
- `netlify/functions/request-expiry-sweep.js` (scheduled, every 15 min).

**Gates** (`netlify/lib/booking-runtime-gates.js`), deployment environment only:

| Variable | Values | Default | Effective `enforce` requires |
|---|---|---|---|
| `CD1_AUTO_CONFIRMATION` | off / shadow / enforce | off | `CD1_REQUEST_CAPACITY_MODE=atomic`, `CD1_CONFIRMED_CAPACITY_ENFORCEMENT`, `CD1_DURATION_ENFORCEMENT=enforce`, Postgres |
| `CD1_REQUEST_EXPIRY` | off / shadow / enforce | off | atomic request capacity, confirmed capacity enforcement, Postgres |

**How gate values are read:**
- Any other value, including legacy truthy values such as `true` or `1`, is **off**.
- A blocked `enforce` falls back to `shadow`, and shadow never mutates anything.
- The historical `autoConfirmAppointments` setting is never read.

## 1. Automatic confirmation

**Trigger:** once, in `submit-booking` finalization, after the request is stored and its "request received" notices are sent. The request is never delayed or failed by this step: any error leaves it pending.

**Path:**
1. The request goes through the existing authoritative transition: `confirmAppointment` → `confirmBookingTransition` → `protectConfirmation`.
2. `protectConfirmation` takes the bounded Postgres day lock and checks the full approved interval against the **confirmed** holders of every cell.
3. The #436 CAS transition then runs.
4. `notifyConfirmed` is called only by the transition winner, with `notifyAdmin: true` (the reserved hook). The notification ledger dedupes it.

**Recorded on the booking:** `confirmationSource: 'auto_confirmation'`, `autoConfirmedAt` and `autoConfirmation { engineVersion, decidedAt, approvalVersion }`.

**Eligibility** (all required; anything doubtful → manual):

| Rule | Reason code when it fails |
|---|---|
| Pending request, not a draft, test or archived record | `not_pending`, `draft`, `archived_or_test`, `already_confirmed` |
| Date and start set, not in the past; request not expired | `no_schedule`, `start_in_past`, `request_expired` |
| Cars only | `special_service_ceramic`, `special_service_rv`, `commercial_vehicle`, `unsupported_category` |
| No quote, change request or card-on-file pending | `quote_required`, `change_request_pending`, `card_on_file_pending` |
| Approved duration configuration readable and complete | `duration_configuration_unreadable`, `duration_configuration_not_ready` |
| Exact current owner-approved interval | `duration_not_approved`, `addon_duration_unknown`, `addon_manual_review`, `owner_adjusted`, `duration_kept_snapshot` |
| No unresolved legacy occupancy that day | `unresolved_legacy_occupancy`, `occupancy_unreadable` |
| Every cell of the interval free of confirmed holders | `capacity_conflict`, `capacity_unreadable` |

**Inside the lock, right before the CAS,** a guard re-checks three things:
- the emergency switch;
- that the protector's own plan is still an exact eligible interval;
- the day's legacy occupancy.

A refusal changes nothing: the protector restores this booking's keys.

**Shadow** logs `[auto-confirmation] shadow { bookingRef, eligible, reasons, switch }`. It contains no customer data.

## 2. Emergency switch

- **Where it is stored:** the Blobs document `cd1-ops-settings/auto-confirmation-control`, as `{ version, revision, state: running | paused, history }`.
- **Owner Studio:** Booking Policy page → "Automatic confirmation — emergency switch". The `ops-settings` actions are `get_auto_confirmation_control`, `pause_auto_confirmation` and `resume_auto_confirmation`.
- **Pause:**
  - one click, no acknowledgement, retried against the latest version;
  - takes effect on the next decision, even an attempt already in flight, because the guard re-reads it inside the lock;
  - needs no deployment;
  - never touches reservations, confirmed appointments or the capacity gates.
- **Resume:** needs the current revision and the fixed acknowledgement "Resume automatic confirmation of eligible requests".
- **Fail safe:** a missing, unreadable or invalid document reads as paused. The switch has never been written, so the default after a deploy is paused.

## 3. Add-on classification and unknown durations

Service Durations keeps the three duration classifications of an add-on (the "Parallel?" column):

| Option | Stored as | Duration |
|---|---|---|
| Undecided | `parallel: null` | counted in full |
| No — adds time | `false` | counted in full |
| Yes — no extra time | `true` | excluded only with the global `per_addon` policy |

**Undecided is never zero.**

A separate column, **Manual confirmation** (`manualReview`: Undecided `null` / Required `true` / Not required `false`), decides eligibility only:
- Required or Undecided → never confirmed automatically.
- It never changes the duration.

**The global `parallelAddons` policy left undecided** no longer blocks duration enforcement. Every add-on is then counted in full.

**Add-on whose minutes are not approved** (an unpredictable service) on an otherwise approved car:

| Situation | Occupancy | Review |
|---|---|---|
| Pending request (checkout, availability, move) | **known minimum**: approved package + approved add-ons + buffers (`owner_approved_minimum`), not the whole day | manual (`addon_duration_unknown`); never auto-confirmed |
| Its confirmation, an admin creation, any confirmed booking | from the start to the end of the day (`unknown_until_day_end`), unless the owner set a duration | manual |

**Confirming a known-minimum request without a duration plan:** this happens when duration enforcement is rolled back to shadow or off, or the configuration is not ready. The request is never confirmed at its minimum:
- the confirmation stores the conservative span, from its start to the end of the day (`conservativeConfirmFields`, `computedFor: confirm_without_duration_plan`);
- with the capacity gates on, those cells are checked against confirmed holders and held inside the day lock (`protectConfirmation`), so a conflict keeps the request pending.

**The customer can still submit the request.** The calendar offers the starts where the known minimum fits, which is no guarantee of availability. Combined with request expiry, the request no longer blocks a day indefinitely.

## 4. Owner duration adjustment

**Actions:** `preview_duration_adjustment` and `apply_duration_adjustment` (`ops-settings`), plus a panel on the Booking Policy page.

**Preconditions:**
- `CD1_DURATION_ENFORCEMENT=enforce` is effective;
- the approved configuration has `bookingAdjustmentAllowed = true`;
- the booking is active and the job has not started.

**Bounds:**
- An increase is at most `bookingAdjustmentMaxIncreaseMinutes`. If that is unset, only the working day bounds it.
- A decrease needs `bookingAdjustmentMaxDecreaseMinutes` and is never below the known minimum of an unknown add-on.

**Order:**
1. Under the day lock, the new span is checked against every other hold and reserved (`reserveServiceChange`).
2. The CAS record write stores `durationAdjustment` and a snapshot with source `owner_adjusted`.
3. Only then, under the lock, this booking's keys outside the new span are released.

**On failure:**
- A conflict keeps everything.
- A lost write compensates and then re-asserts the stored record's span.

The adjustment is void after a service change (inputs fingerprint). An adjusted booking is never auto-confirmed.

## 5. Pending-request expiry

**Validity:** 24 h, the owner decision of 2026-11-29. An approved Booking Policy `requestValidityHours` wins.

**Stamping:** only under `enforce`, at submission: `requestExpiresAt`. Requests submitted before enforcement never expire automatically.

**Sweep** (scheduled, `*/15`; off → returns without reading):
- **due:** a pending, stamped request past its expiry, with no payment activity. Under the day lock: strong re-read, a CAS commit to the existing cancellation state with `cancellationReason: 'request_expired'`, then delete **only its own** keys.
- **residual:** an already expired record that still owns keys (the key deletion failed earlier) → delete them.
- **abandoned drafts** (separate): only draft hold keys whose own expiry passed more than 30 min ago are deleted. Draft records are untouched.

**Guarantees:**
- **Never expired:** confirmed appointments, anything not `pending_review`, unstamped requests, requests with payment activity, drafts and tests.
- **Races:** confirmation, cancellation and expiry serialize on the day lock and the booking CAS, so the first commit wins. Confirming an expired request is refused (`request_expired`) with every gate state.
- **Partial failure:** the record is the authority. Keys that could not be deleted keep over-protecting until the residual pass. A delayed sweep only extends a hold; it never shortens one.
- **Notifications:** none are sent by V1.
- **Shadow:** logs `[request-expiry] shadow { due, residual, abandonedDraftKeys }` only.

## 6. Rollback

- **Gates:** unset `CD1_AUTO_CONFIRMATION` and `CD1_REQUEST_EXPIRY` and deploy, or republish the previous deploy. Nothing runs afterwards.
- **Confirmed appointments:** auto-confirmed ones stay confirmed, with their reservations.
- **Expired requests:** stay cancelled. Older code reads them as cancellations.
- **`requestExpiresAt` deadlines stamped before the expiry gate is turned off** are inert while it is off:
  - nothing expires;
  - a person may still confirm the request;
  - automatic confirmation treats a past deadline as not eligible.

  If the gate is set to `enforce` again, past-due requests expire at the next sweep (the approved policy). Re-enable through `shadow` first: its log reports how many are due.
- **Known-minimum requests** (unknown add-on minutes) confirmed after a duration-enforcement rollback get the conservative span (section 3).
- **Adjusted bookings:** keep their explicit span (`appointmentSchedule.days`), which older code honors.
- **Data:** no migration or cleanup is needed.

## 7. Not in V1

- Alternative offers.
- The 5-request policy.
- Multiple-team optimization.
- Customer or owner notices for expiry.
- Reopening an expired request (create a new booking instead).
- Distance-based travel time.
