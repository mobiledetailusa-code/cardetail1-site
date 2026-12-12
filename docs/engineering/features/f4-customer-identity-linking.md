# F4 — conflict-safe customer identity linking (prepared, not implemented)

## Verified gap

`crm-assisted-booking.attemptLink()` first links the authoritative Blob booking, then links the Postgres Booking row. If the second step reports ownership by another account or remains unavailable through the retry limit, the two stores can disagree. Current contact revalidation and per-store conditional writes prevent blind reassignment inside each store, but do not make the cross-store outcome atomic.

## Proposed saga using existing mechanisms

1. Persist an operation id and `accountLink.status=pending` before mutation.
2. Revalidate active account/contact and preflight ownership in both stores. Any different owner aborts before either write.
3. Perform conditional links with the same operation id; each step is idempotent and refuses a different owner.
4. Strongly re-read both stores. Mark `linked` only when both equal the intended account.
5. On a conflict introduced between preflight and commit, run conditional compensation only for the side written by this operation and only while its operation id/current owner still match. Otherwise quarantine for owner review; never overwrite or unlink another operation.
6. Keep the durable queue until convergence or quarantine. Retry exhaustion must not silently become a terminal `failed` while stores disagree.

## Required failure tests

Postgres conflict after Blob link; Blob conflict after Postgres link; crash after either write; two account ids racing for one booking; contact/status change after preflight; compensation CAS conflict; repeated worker runs; unavailable identity store. Assert no reassignment, no duplicate account history and a visible durable quarantine state.

No implementation, migration, backfill or production identity write is included in #476.
