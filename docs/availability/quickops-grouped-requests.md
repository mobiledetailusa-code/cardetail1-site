# QuickOps — Grouped Booking Requests and Confirmed Schedule (data contract v1)

- Module: `netlify/lib/booking-request-groups.js`.
- Admin actions: `ops-settings` `preview_request_groups` and `preview_confirmed_schedule`. Both require an admin session and a trusted origin, and both are read-only.

**Status:** the architecture and data contract ship in PR #438. The interactive QuickOps screens and actions come with the Booking Policy and Confirmation Capacity phases. Nothing here confirms, declines, moves or ranks a booking, and no booking policy is active (`policyActive: false`).

## 1. Three capacities

| Capacity | Counts | Where it is enforced (activation phases) |
|---|---|---|
| Request capacity, per arrival window | pending requests, alternative offers awaiting the customer, active checkout holds | submission (`reserveRequestSlot`) |
| Confirmed capacity | confirmed appointments and active offer holds | confirmation and offer (`reserveConfirmedInterval`) |
| Operational capacity | the team's time: approved duration plus buffers | inside the confirmed-capacity check |

- A pending request never occupies the team.
- A confirmed appointment never uses a request place.
- Without an active booking policy, the request limit shown is the current per-window slot capacity (`limitSource: 'current_slot_capacity'`, today 1). With a policy it is `maxRequestsPerWindow` (`limitSource: 'booking_policy'`).

## 2. Grouped Requests view

`loadRequestGroups({ from, days ≤ 14, sort, direction })` returns:

```
{ ok, contractVersion: 1, view: 'grouped_requests', from, days, policyActive: false,
  sortKeys: ['submitted','value','revenue_per_hour','distance'],
  totals: { potentialCents, confirmedCents },
  groups: [{
    key: 'YYYY-MM-DD|08:00-11:00', date, arrivalWindow, windowLabel, startTime,
    counts: { pending, alternativeOffered, confirmed, activeRequests, checkoutHolds },
    requestLimit, limitSource, atLimit,
    revenue: { potentialCents /* pending + offered */, confirmedCents },
    sort, items: [Item] }] }
```

**Item:**

```
{ bookingId, bookingRef, status: 'pending' | 'alternative_offered' | 'confirmed',
  submittedAt, customer: { name },
  services: [{ package, packageId, vehicleClass, vehicleClassId, category, addons }],
  vehicleClasses, location: { zip, miles /* road miles from base, null when unknown */ },
  priceCents,
  duration: { status, serviceMinutes, occupiedMinutes, source, approvalVersion, missing },
  revenuePerOperationalHourCents /* price ÷ (approved service + buffers) h; null if incomplete */,
  originalRequest: { date, startTime, arrivalWindow, submittedAt, source: 'recorded' | 'current' },
  alternativeOffer: null | { date, startTime, arrivalWindow, expiresAt },
  actions: { confirm, confirmAssign, proposeAlternative, decline, availableInThisRelease: false } }
```

**Rules:**
- **Grouping:** by requested date and arrival window. A confirmed booking groups by its current date and window.
- **Counted once:**
  - an alternative offer stays in the group of the **original** request (status `alternative_offered`) until the customer accepts;
  - on acceptance it becomes `confirmed` at the new time;
  - its offer hold shows only in the Confirmed Schedule of the offered date.
- **Original request:** `booking.originalRequest` is written once at submission (policy phase) and is never changed by offers or reschedules. Older bookings show their current values with `source: 'current'`.
- **Revenue:** potential (pending plus offered) and confirmed are never summed together.
- **Sorting:**
  - default `submitted`, ascending (first submitted first);
  - `value` and `revenue_per_hour` descending;
  - `distance` ascending;
  - missing values sort last; ties keep submission order.
  - There is **no automatic prioritization**: the owner picks the sort.
- **Privacy:** the list carries the customer name only, with no phone, email or address. The existing per-booking QuickOps page keeps the contact actions.
- **Read failures:** any failed read fails the whole view, never a partial list that could hide a competing request.

**Actions by status** (to be wired in the Confirmation Capacity phase):

| Status | Confirm | Confirm & Assign | Propose Alternative | Decline |
|---|---|---|---|---|
| pending | ✓ (reserves the interval; refused on conflict) | ✓ | ✓ | ✓ |
| alternative_offered | — (waits for the customer) | — | ✓ (replaces the offer) | ✓ |
| confirmed | existing QuickOps actions only | | | |

## 3. Confirmed Schedule view

`loadConfirmedSchedule({ date })` → `capacity-engine.buildConfirmedSchedule`:

```
{ ok, contractVersion: 1, view: 'confirmed_schedule', date,
  confirmed:  [{ bookingRef, commitment, source, start, occupiedEnd, startMinutes, endMinutes,
                 serviceMinutes, buffers: { prepCleanupMinutes, travelBufferMinutes }, completion,
                 durationReliable }],
  offerHolds: [ same + expiresAtMs ],
  conflicts:  [{ a, b, from, to }],
  remaining:  { jobsToday, jobsRemaining, serviceMinutesBooked, serviceMinutesRemaining,
                freeTeamMinutes, freeStartCells, ... },
  pendingRequestsNotShown }
```

Pending requests are never listed as commitments; only their count is reported. A confirmed booking without a reliable duration shows `durationReliable: false` and occupies until the end of the day.

## 4. Booking states (policy phase)

```
checkout_hold → requested ─┬─► confirmed
                           ├─► alternative_offered ─┬─► confirmed (customer accepted)
                           │                        └─► requested / closed (declined, expired)
                           ├─► declined_by_owner
                           ├─► expired
                           └─► cancelled_by_customer
confirmed → reschedule (customer consent) | cancelled | in_progress → completed
```

Confirmed appointments are never silently moved, cancelled or downgraded.

## 5. UI requirements for the QuickOps phase

- Two views, **Grouped Requests** and **Confirmed Schedule**, with the choice persisted per viewer under `localStorage['cd1.quickops.view']`.
- Mobile-first layout:
  - collapsible groups (date, window, `x of N` requests, potential versus confirmed revenue);
  - item cards with status chips that visibly distinguish pending, offered and confirmed;
  - 44 px touch targets.
- Per-group sort selector with the four sort keys.
- Every existing QuickOps page and action stays unchanged. No full Admin Ops redesign.
