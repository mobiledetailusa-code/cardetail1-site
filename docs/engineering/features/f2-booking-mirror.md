# F2 — durable BookingRecord mirroring (prepared, not implemented)

## Verified gap

`booking-repository.commitBooking` schedules `booking-prisma-mirror.scheduleBookingMirror()` after the authoritative Blob CAS. The mirror is fire-and-forget and swallows failures. A process termination or Postgres outage can therefore leave `BookingRecord` missing or stale without durable retry state. Existing read paths correctly keep Blobs authoritative, but mirror-dependent lookup/history can be incomplete.

## Proposed invariant and reuse

- Blob `cd1-bookings` remains authoritative; no second booking authority.
- Every submitted aggregate commit atomically carries a `mirrorReconciliation` marker containing booking version and payload digest.
- The existing mirror upsert becomes version-monotonic: an older booking version cannot replace a newer row.
- A small durable Blob queue accelerates retries; the aggregate marker is the source of truth if queue creation fails.
- The existing scheduled sweep processes bounded queue batches, strongly re-reads the booking, upserts the current version, verifies the stored version/digest, then clears the marker by Blob CAS.
- Admin/customer reads never hide a valid Blob booking because the mirror is incomplete.

## Required failure tests

Process exit after Blob commit; Postgres unavailable; queue write lost; stale retry after a newer booking version; mirror acknowledgement without persisted row; marker-clear conflict; worker retry; mirror row owned by a newer version. Add no historical backfill to the implementation PR; backfill remains a separate owner-approved operation.

## Release limits

No migration appears necessary with the existing `BookingRecord` payload/version fields, but schema and query compatibility must be proven in CI. Ship disabled or shadow-observed first. Do not claim F2 resolved until scheduled retry and real disposable-Postgres tests pass.
