# F1 — Confirmation without verified occupancy (Codex audit 2026-12-11)

**Status:** branch `fix/f1-confirm-occupancy`, NOT merged, NOT deployed. Production `6b1b4189` still has the defect.

## Defect (reproduced)
`checkout-capacity.protectConfirmation` committed the confirmation, re-verified the span, and when the repair `reserveBookedSpan` failed it returned `ok:true, occupancyRepairNeeded:true`; `booking-confirm.confirmAppointment` then answered `confirmed:true` and sent the confirmation notice. `slot-index.syncSlotIndex` deleted the old keys before writing new ones, so a failed write left zero keys. The new test `F1: repair failure` fails on the old `checkout-capacity.js` (`actual: true, expected: false`). Manual (staff) confirmation, auto-confirmation and CRM all use `confirmAppointment` → same path.

## Fix
| File | Change |
|---|---|
| `netlify/lib/checkout-capacity.js` | repair failure → `ok:false`, `503`, `error: confirmation_occupancy_unverified`, `committed:true`, `incidentRecorded`, `userMessage`; records an incident |
| `netlify/lib/booking-confirm.js` | passes `occupancyRepairNeeded`/`committed`/`userMessage` through; no notice is sent (transition not ok) |
| `netlify/lib/slot-index.js` | Incidents: `recordOccupancyIncident`, `listOccupancyIncidents`, `closeOccupancyIncident`; key `incident/<date>/<bookingId>~open` in the slot-index store; `reserveBookedSpan` refuses any other booking on a date with an open incident (`occupancyIncident:true`) |
| `netlify/lib/slot-index.js` | `reconcileOccupancyIncidents()`: closes incidents of non-confirmed bookings; verifies or re-reserves confirmed spans; keeps the day blocked otherwise |
| `netlify/functions/request-expiry-sweep.js` | runs the reconciler every 15 min, independent of expiry/CRM gates (not in shared previews) |

Alerts: `console.error` tags `OCCUPANCY_INCIDENT_OPEN`, `OCCUPANCY_INCIDENT_UNRECORDED`, `OCCUPANCY_INCIDENT_STILL_OPEN`, `OCCUPANCY_RECONCILE_ERROR` (Netlify function logs only — no external alert yet, see F10).

No flags, no migrations, no new function, no new Blob store.

## Tests
`tests/admin-confirm-capacity.test.js`: 3 new F1 tests (repair failure → 503 + day blocked + reconcile; reconcile with store still down / cancelled booking; no notice). Targeted run 79/79. Full local suite: 72 failures, spot-checked as pre-existing (same on old code; local Postgres absent).

## Known limits / remaining
- `syncSlotIndex` still deletes before rewriting (audit: generation rewrite). A write-then-delete attempt broke `booking-preview-isolation` "two concurrent requests…" (same draft id, different expiry keys race) and was reverted; needs a per-booking generation design. The 503 + incident path covers the user-visible outcome.
- If the slot-index store itself is down, the incident cannot be recorded (`incidentRecorded:false`); the response is still 503 and nothing is notified.
- An open incident blocks the whole day for other bookings until reconciled (intentional, fail closed).
- No owner-facing UI for incidents; owner sees the 503 `userMessage` in Admin.
- External alerting (F10) not implemented.
