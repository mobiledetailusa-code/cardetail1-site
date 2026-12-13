# F2 — durable BookingRecord mirroring

**Original finding.** The authoritative Blob CAS could succeed while a fire-and-forget Postgres write was lost. The former My Garage union capped scanning at 500 keys and mirror lookup at 200 results. The Dec 11 audit found 188 of 194 non-archived, non-test Blob records absent from the mirror, including nine apparently operational records beyond the scan limit. These are historical observations.

- With CD1_DURABLE_BOOKING_MIRROR=true, booking-repository.js and the checkout final write in submit-booking.js stamp mirrorReconciliation in the submitted Blob write. Notification updates use a versioned CAS in this mode. The request path does not call Postgres to mirror the write. Drafts remain Blob-only.
- booking-prisma-mirror.js runs after F1 from request-expiry-sweep.js. It processes 40 sorted keys per 15-minute tick, four at a time, with a CAS cursor in cd1-ops-settings. The marker survives a lost cursor or failed Postgres call. A retry reads current authoritative data. PostgreSQL updates only versions below the candidate version. The worker checks the stored version and canonical payload SHA-256 before clearing the exact Blob ETag. Changed versions, equal-version divergence and lost acknowledgments keep explicit conflict or retry state. Logs carry counts without record identifiers.
- booking-history.js walks every Blob page and removes the SQL row limit for the My Garage union in this mode. An overlapping Blob wins. A missing or different mirror retains the Blob-only financial lock. Mirror-only historical rows still require the portal's ownership checks. Incomplete source reads are explicit. The customer-facing page limit remains independent of source enumeration.

## Dry-run historical inventory

Run node scripts/booking-mirror-dry-run.js with a single JSON document on stdin containing bookings (raw Blob aggregate objects) and mirrorRows (BookingRecord objects with id, bookingVersion and payload). Use complete, matched-time, authorized snapshots in an isolated review environment. For example, echo {"bookings":[],"mirrorRows":[]} into the command to verify the shape. The script emits counts only. There is no apply option, network client or write path.

Review create and advance as proposed candidates. Exclude drafts, archived or test records, unknown versions, duplicate IDs, divergent equal versions, newer mirrors and mirror-only records from automated backfill. Reconcile snapshot staleness before any separately authorized procedure. This PR queues newly written records only.

## Release limits

The flag is OFF by default. Legacy best-effort scheduling stays available while OFF, with the same monotonic SQL guard. Keep PRISMA_BOOKING_MIRROR configured when enabling F2. At 509 keys, 40 per tick requires up to 13 ticks for a full pass while the worker is healthy. An outage or host time budget can extend that delay. Alert on nonzero retry, conflict or failed counts and persistent marker age. The exhaustive My Garage scan needs volume and latency verification before activation.
