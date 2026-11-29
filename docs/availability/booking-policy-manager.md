# Booking Policy Manager and atomic checkout request capacity

**Modules:**

| Module | Role |
|---|---|
| `netlify/lib/booking-policy.js` | the policy document (configuration) |
| `netlify/lib/booking-runtime-gates.js` | runtime gates |
| `netlify/lib/checkout-capacity.js` | checkout adapter |

**Page:** Owner Studio → **Booking policy** (`/admin/owner-studio/booking-policy`). It is linked from Owner Studio, Service durations, Admin Ops and QuickOps.

## 1. Three states, kept apart

| State | Where | Changed by |
|---|---|---|
| **Proposed** (draft) | `cd1-ops-settings/booking-policy` → `draft` | owner: preview, then save |
| **Approved** | same document → `approved` (`approvalVersion`) | owner: preview, explicit acknowledgement, approve |
| **Active at runtime** | deployment environment (`booking-runtime-gates.js`) | a separate, authorized release only |

**Rules:**
- Saving or approving never activates anything.
- There is no administrative activation action.
- The historical `autoConfirmAppointments` flag is never read.

**When no document exists:** the page pre-fills the owner decisions of 2026-11-29 as a *proposal* (5 requests per window, 1 team, 24 h, 4 h, offer hold on, hybrid). Nothing is stored until the owner saves.

**Persistence:**
- It reuses the Service Duration Manager pattern: Blobs strong read with 3 attempts, ETag CAS, `expectedRevision`, and a `previewHash` per save or approval. Up to 200 history entries are kept.
- A failed or invalid read fails closed; there are no defaults at runtime.
- There is one authority, the document. No Prisma.

## 2. Runtime gates (all default off)

| Gate | Env | This release |
|---|---|---|
| Request capacity | `CD1_REQUEST_CAPACITY_MODE` = `off` \| `atomic` \| `policy` | `atomic` is available (current capacity, made atomic). `policy` is **blocked** and falls back to `atomic` |
| Confirmed capacity | `CD1_CONFIRMED_CAPACITY_ENFORCEMENT` | not implemented: always off |
| Alternative offers | `CD1_ALTERNATIVE_OFFERS` | not implemented; also needs confirmed capacity |
| Automatic confirmation | `CD1_AUTO_CONFIRMATION` | not implemented; also needs approved eligibility criteria and durations, and confirmed capacity |

**Why `policy` is blocked:** the 5-request policy cannot activate while manual confirmation (`booking-confirm.confirmAppointment`, Confirm & Assign) does not reserve operational capacity. With up to 5 pending requests per window, two of them could be confirmed into the same team time.

## 3. Atomic checkout request capacity (`checkout-capacity.js`)

Every reservation in checkout and reschedule goes through one adapter:

| Call site | Adapter |
|---|---|
| `submit-booking`: draft hold (index first, before the record) | `holdDraft` |
| `submit-booking`: finalization | `reserveFinal` |
| `submit-booking`: idempotent repair of a finalized record | `reserveFinal` + `finalReady` |
| `submit-booking`: readiness checks before confirming the request | `finalReady` |
| `booking-commands`: reschedule move and settle | `relocate` + `finalReady` |

**The modes:**
- **`off` (default):** exactly the previous calls, with the same arguments; no lock. Verified by a test that spies on each call.
- **`atomic`:** the same reservation functions, run inside `pg_advisory_xact_lock('cd1-capacity-day:<date>')` (all dates involved, in sorted order) against a **strongly consistent** slot-index store, scoped per call with `AsyncLocalStorage` (`slot-index.withSlotIndexStore`). The draft hold re-checks its whole span inside the lock (drafts plus booked holds, excluding itself) before writing.
  - **Fail closed:** if the lock or the strong store is unavailable, the result is `booking_verification_unavailable` and nothing is held.
  - **What it corrects:** the stale-read defect. A second instance can no longer act on an edge-cached listing that misses a reservation committed by the first, because the decision is serialized by the lock and read strongly.
  - **Capacity semantics are unchanged:** the same per-window capacity, including date exceptions.
- **`policy`:** request places through the engine ledger (`holdRequestPlace` / `submitRequestPlace` / `releaseRequestPlace`, limit from the approved policy, request valid 24 h). Implemented and tested here; **not called by checkout** while the gate is blocked.

**Status of the defect:** corrected in code on the atomic path. It is **not fixed in production until `CD1_REQUEST_CAPACITY_MODE=atomic` is activated** by an authorized release.

## 4. Legacy compatibility audit

| Area | Behavior with `atomic` | Notes |
|---|---|---|
| Existing drafts | same index keys and expiry (2 h); counted the same | — |
| Pending and confirmed bookings | same `booked` keys; respected inside the lock | — |
| Manual confirmation / Confirm & Assign | unchanged: they write no new slot, and no capacity check | **activation blocker for `policy`** |
| Cancellation | repository `syncSlotIndex` deletes keys (not locked) | only frees capacity: cannot over-admit |
| Rescheduling | `relocate` under the lock of both dates | — |
| Admin booking edits | repository `syncSlotIndex` re-asserts the same slot | a direct admin date edit outside the reschedule flow moves keys without a capacity check; this is pre-existing manual override, to route through `relocate` before `policy` |
| Other slot-index writers | `verify-slot-index` script (repair tool); capacity-engine interval and ledger keys (not written in production) | — |
| Date exceptions | `atomic` uses the same per-date capacity (`capacityForSlot`) | **no reinterpretation** |

**Date exceptions under an ACTIVE request policy** (`dateCapacityInteraction`, shown on the page and in the approval preview):
- a closed date stays closed;
- the window request limit is the policy limit;
- a date capacity above 1 is **not** used as a request limit; it is listed for owner review before activation.

While no policy is active, date capacity keeps its current meaning.

## 5. Remaining blockers for activating the 5-request policy

1. Confirmed-capacity enforcement in `confirmAppointment` and Confirm & Assign (`reserveConfirmedInterval` under the lock), with decline releasing the request place.
2. Checkout `policy` wiring:
   - draft → `holdRequestPlace`;
   - finalize → `submitRequestPlace`;
   - readiness → ledger;
   - public availability (`booking-availability`) counting request places instead of slot keys.
3. Release hooks: cancellation, decline, expiry (scheduled sweep at 24 h) and confirmation.
4. Admin date edits routed through `relocate`.
5. Service durations and automatic-confirmation criteria approved by the owner (for hybrid).
6. QuickOps Commercial Workspace (grouped requests, confirmed schedule, actions).

## 6. QuickOps Commercial Workspace: minimal plan

The grouped-request data contract (#438) is unchanged; `approvedPolicy` was added and is marked not active.

1. **Grouped Requests** as the primary view:
   - groups by requested date and window, expandable;
   - `x of N` against the limit in force;
   - potential and confirmed revenue;
   - sorting.
2. **Confirm / Confirm & Assign** with `reserveConfirmedInterval`, plus **Decline**, which releases the request place.
3. **Propose alternative time** (offer contracts from #438), with customer acceptance.
4. **Confirmed Schedule** view.
5. Persisted view choice; mobile first; existing QuickOps pages untouched.
