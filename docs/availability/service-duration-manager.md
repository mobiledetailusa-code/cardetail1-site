# Service Duration Manager (configuration only)

The owner manages operational service durations from **Owner Studio → Service durations** (`/admin/owner-studio/durations`). No code change or deploy is needed to change a value.

This release stores and approves durations. It **enforces nothing**:
- bookings, public availability, slot reservations, confirmations, technician assignment, pricing and payments do not read this configuration;
- existing ceramic and RV durations keep working exactly as before.

## 1. Scope

| Dimension | Values (from the catalog, not hard-coded) |
|---|---|
| Packages | `wash`, `maint`, `interior`, `full`, `refresh`, `premium`, `ceramic_1yr`, `ceramic_3yr`. Names come from `customer-catalog.CAR_PACKAGES` and `ceramic-coating.PUBLIC_PACKAGE_NAMES`. |
| Vehicle classes | `small`, `suv2`, `suv3`, `compact_van`, `midsize_van`, `full_size_van`, `full_size_van_passenger`, `truck`. Names come from `booking-price-catalog.PRICING.cars.tiers`. |
| Matrix | 64 cells. 62 are editable; ceramic on `full_size_van` is not offered (no ceramic size band). |
| Add-ons | Every id in `PRICING.cars.addons` (36). Each has one duration or a duration per class, and a parallel flag: yes, no or undecided. Quantity add-ons are per unit. |
| Capacity contract | Simultaneous teams (default and by weekday), working hours, max daily jobs, max daily service minutes, travel buffer, preparation/cleanup buffer, parallel add-on policy, multi-vehicle policy, per-booking adjustment limits. All are recorded, none is enforced. |

No duration is invented:
- Every cell starts **missing**.
- Values the code already uses are shown as **reference only** and never fill the draft. They are:
  - ceramic base 480/600 min;
  - the 120 min interior that accompanies a ceramic job;
  - the interior and ceramic add-on minutes.
- Estimates published on the site (for example "~2.5–3h") are also reference only.

## 2. Storage and ownership

| Item | Decision |
|---|---|
| Authority | One document: Netlify Blobs `cd1-ops-settings` / key `service-durations`. Owned by `netlify/lib/service-durations.js`. |
| Postgres | Not used. There are no competing values and no Prisma schema change. |
| Contract | `{ version: 1, revision, updatedAt, updatedBy, draft, approved, history[] }`.<br>• `draft` and `approved` have the same shape: `{ packages, addons, capacity }`.<br>• `approved` also carries `approvalVersion`, `approvedAt`, `approvedBy` and `fromRevision`. |
| Writes | Conditional on the ETag that was read (`onlyIfMatch`), or `onlyIfNew` for the first write. Every write also carries the screen's `expectedRevision` and the hash of the preview the owner reviewed. |
| History | The last 200 entries (`save_draft`, `approve`, `discard_draft`), each with its list of changes and the actor. |
| Reads | Strong reads with 3 attempts. A read error or an invalid document returns `service_durations_unavailable`: nothing is shown and nothing is written. A missing document is reported as "nothing saved yet" (every cell missing); no defaults are used. |
| Endpoint | The existing `ops-settings` function: admin session + trusted origin. No new function. |

### Admin actions
All are POST to `ops-settings`:

| Action | Purpose |
|---|---|
| `get_service_durations` | Returns the projection: draft, approved, cell statuses, missing values, reference values, catalog and history. |
| `preview_service_durations_draft` | Validates and diffs the draft, and returns `previewHash`. Writes nothing. |
| `save_service_durations_draft` | Requires `expectedRevision` and `previewHash`. |
| `preview_service_durations_approval` | Diffs the draft against the approved version, and returns `previewHash` and the next approval version. |
| `approve_service_durations` | Requires `expectedRevision`, `previewHash`, `confirmApproval: true` and the exact acknowledgement text. |
| `discard_service_durations_draft` | Resets the draft to the approved version. |
| `preview_effective_duration` | Package + class + add-ons, using the approved or draft values. Reports missing values and never estimates them. |

### Validation
- **Packages:** whole minutes from 15 to 1440.
- **Add-ons:** whole minutes from 0 to 600.
- **Capacity:** typed fields, with bounds and with the working day ending after it starts.
- **Errors:** unknown ids and values on a not-offered cell.
- **Warnings** (they never block):
  - a value below half or above twice the published estimate;
  - a value that differs from minutes bookings use today (ceramic);
  - a change of more than 50% from the approved value.

## 3. States and activation

| State | Who changes it | Effect at runtime |
|---|---|---|
| Draft | Admin, through preview then save | None |
| Approved | Explicit owner approval of a reviewed preview | None in this release |
| Enforcement | **Nobody, from configuration.** `ENFORCEMENT_GATE.active` is `false`, and `isDurationEnforcementActive()` always returns `false`. | None |

- **Gate rule:** the future Service Duration & Capacity Engine needs its own release with a separate, explicit activation gate that is **off by default**.
- **Approval:** approving durations does not activate that gate.
- **Historical flag:** the historical `autoConfirmAppointments` platform setting is not read by this module and cannot activate anything.
- **`durationEligibility(doc, { packageId, classId, addons })`:**
  - it is the duration prerequisite for future automatic confirmation;
  - it is true only when every required value is **approved** (draft values never count);
  - services without approved durations stay ineligible.

## 4. Integration path for the future engine

1. **Read path:** `loadServiceDurations()` gives `approved`. The engine must fail closed (keep today's behavior) when the document is unavailable or a value is missing.
2. **Booking duration:**
   - It is computed at submit by `effectiveDuration(approved, …)` and stored on the booking as `appointmentDurationMinutes`, with `durationSource: 'owner_approved'` and `durationApprovalVersion`.
   - Existing bookings keep their stored duration.
   - Ceramic stays in `ceramic-coating.durationForVehicle` until the owner approves ceramic values and the engine's release says otherwise.
   - RV wash stays in `rv-type-catalog.applyRvExteriorWashDuration`.
3. **Occupancy:** the existing `spannedSlotTimes` / `reserveBookedSpan` already reserve multi-window spans atomically. The capacity contract (teams, buffers, daily limits) feeds the capacity check there.
4. **Catalog Manager:**
   - When the Owner Studio PostgreSQL catalog is published, durations can move under the catalog's package and vehicle-class ids without changing the read contract. The ids here are the catalog's legacy keys.
   - Until then, this document is the only authority. The Catalog Manager does not store durations.
5. **Smart Auto-Confirmation:** uses `durationEligibility` as one prerequisite among others (capacity, area, lead time, package allow-list). It has its own default-off gate.

## 5. Rollback

- **This release:** revert the PR. The `service-durations` blob is ignored by everything else, so it can stay or be deleted; no booking depends on it.
- **A bad approved value:** edit the draft, then approve a new version. History shows every approved version.
