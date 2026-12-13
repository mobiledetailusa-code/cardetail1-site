# F1 — confirmation without verified occupancy

**Status:** candidate in PR #476. Review all commits after `f45146ed` using `review-pr-476.md`. Production `6b1b4189` retains the defect.

## Verified defect

After the authoritative booking CAS confirmed a request, an index re-sync and its repair could both fail. The old path still returned success and allowed a confirmation notice. Separately, `syncSlotIndex` deleted old keys before all replacement keys existed. Therefore a confirmed booking could be reported to the customer while part or all of its occupancy was absent.

Manual, automatic and CRM confirmation converge on `booking-confirm.confirmAppointment` → `checkout-capacity.protectConfirmation`, so all three were affected.

## Implementation map

| File | Invariant / change |
|---|---|
| `netlify/lib/checkout-capacity.js` | Before commit, reserve and strongly verify the complete span, then durably record one `incident/<date>/<bookingId>~open` per date. Commit carries `capacityReconciliation.status=pending_verification`. Success is returned only after a second strong verification and durable marker resolution. Unresolved outcomes return 503 and retain the day block. |
| `netlify/lib/slot-index.js` | Incident writes and deletes are strongly re-read. The worker re-reads status under the same date lock as confirmation. It preserves existing keys during repair, rechecks the full span, and resolves the booking marker by CAS only if the schedule still matches. |
| `netlify/lib/slot-index.js`, `netlify/lib/postgres-advisory-lock.js` | Replacement writes and verifies the target before cleanup. It takes strong-store date locks and then the per-booking PostgreSQL advisory lock `slot-index:<bookingId>` in hosted execution. A generation marker rejects stale work. Cleanup is limited to the dates held. |
| `netlify/lib/booking-confirm.js` | Failed transitions cannot notify. A retry that reconciles a previously committed booking owns exactly one notification attempt. Cleanup-only incident failure remains successful only after occupancy and booking marker are verified; the conservative incident remains for the worker. |
| `netlify/lib/crm-assisted-booking.js` | A confirmed booking with open reconciliation is not treated as complete. CRM suppresses both confirmation and request-received notices until reconciliation, then retries the common confirmation path. |
| `netlify/lib/ops-schema.js`, `netlify/lib/appointment-lifecycle-notifications.js` | The portal projects the unresolved appointment as pending. Lifecycle confirmation notices are withheld while the marker remains open. |
| `netlify/lib/ops-stability-alerts.js` | Adds owner alert kind `confirmation_occupancy_unresolved`. |
| `netlify/functions/request-expiry-sweep.js` | Existing PR wiring runs reconciliation every 15 minutes, independent of expiry/CRM feature gates. |
| `scripts/verify-slot-index.js` | Drift/repair considers only parsed occupancy keys, not incident/generation metadata. |

No migration, new function, new store, feature expansion or historical backfill.

## Safety invariants

1. Production `confirmed:true` requires a complete strongly re-read booked span. Missing capacity gates or schedule return 503.
2. A pending confirmation cannot commit unless its per-date incident was written and strongly re-read first.
3. Any ambiguous/unverified confirmed outcome retains a durable booking marker plus a conservative day incident; no customer confirmation is sent.
4. Incident closure requires complete occupancy. A worker acknowledgement without persisted keys is insufficient.
5. Slot replacement never deletes prior occupancy before the full target exists; replacements for one booking cannot overlap across instances.
6. A retry after 503 converges on the original booking. A manual or CRM retry following worker recovery can attempt delivery through the existing deduplication ledger.

## Parameters and operations

- Reconciler cadence: existing `request-expiry-sweep`, every 15 minutes.
- Advisory-lock acquisition budget: existing capacity engine default, 4 seconds; transaction timeout 14 seconds and max wait 5 seconds.
- An open incident blocks the whole affected date for other bookings. This is intentional fail-closed behavior.
- Required alert: `confirmation_occupancy_unresolved`; Netlify logs remain a secondary signal.

## Release and rollback

- Require an exact-head CI 6/6, a current-day `SUMMARY COMPLETE` backup, `CD1_REQUEST_CAPACITY_MODE=atomic`, `CD1_CONFIRMED_CAPACITY_ENFORCEMENT=true`, and `db-health` confirming configured and reachable production Postgres.
- Verify automatic confirmation, manual confirmation and assisted-booking writes are contained before release. Keep automatic confirmation and assisted-booking writes paused until explicitly authorized to reopen. Preserve public pending-review intake and existing records.
- Keep capacity enforcement on during rollback. `6b1b4189` and `6b1b3d64` both have the F1 defect. Restore either only after verifying effective confirmation containment that survives the restore.
- After a release, verify DB health and public availability, compare upcoming confirmed spans with the slot index read-only, verify that the scheduled reconciliation ran, check open incidents and `OCCUPANCY` alerts, and verify existing booking visibility and notification safeguards without sending messages.

## Reproduction

```powershell
node --require ./tests/support/test-isolation.cjs --test tests/admin-confirm-capacity.test.js tests/slot-index.test.js tests/smart-auto-confirmation.test.js tests/crm-phase2-assisted-booking.test.js
```

Covered failures: post-commit index loss and repair failure; incident persistence failure; allocation between commit and verification; partial replacement; repeated confirmation after 503; reconciler false acknowledgement; booking-state resolution failure; cleanup-only failure; manual, automatic and CRM paths.

The final regression starts with a fully held two-day span and a different booking's incident on day two. It asserts 503 and zero commit invocations. Removing the direct `hasForeignOccupancyIncident` guard from `confirmInsideLock` locally made it fail with one commit invocation. Restoring the guard made it pass. The incident failure-injection case is bounded to 1.5 seconds and asserts two attempts, two strong read-backs, one alert, no commit, and retention of the first durable incident when the second write is acknowledged but absent.

## Remaining limits

- If the slot-index store is unavailable before commit, confirmation returns 503 and does not commit. Availability is sacrificed for integrity.
- An incident may block an entire date until the next successful reconciliation.
- A successful repair by the worker leaves delivery to an explicit retry. Validate alerting and the pending queue before reopening confirmations.
- Validate lock timeouts and data-store consistency in the hosted configuration before release. The synthetic harness simulates provider responses and transaction boundaries.
- F1 does not make the Postgres BookingRecord mirror durable (F2) or make CRM identity linking cross-store atomic (F4).
- No production validation or deployment was performed.
