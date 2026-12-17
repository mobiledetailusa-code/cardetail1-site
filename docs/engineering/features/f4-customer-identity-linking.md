# F4 — conflict-safe customer identity linking

**Original finding.** A successful Blob link followed by a refused Postgres link could leave conflicting owners. Existing CRM retries could exhaust and drop the partial operation. Portal history could prefer one owner over a conflicting owner.

- With CD1_CONFLICT_SAFE_ACCOUNT_LINK=true, appointment-booking-linkage.js and customer-account-service.js use one link operation for CRM, appointment token exchange and notifications. Before a new association, check Blob and Booking.customerAccountId, then require one active contact match with both booking email and phone. An existing matching two-store association remains idempotent. One-sided legacy links are withheld from the portal. A signed appointment link may attempt reconciliation before a new session is issued.
- Persist accountLinkReconciliation with an operation ID by Blob ETag CAS before linking Postgres. Strongly re-read the intent before the SQL conditional insert/update and revalidate contact before SQL and before final Blob CAS. The final Blob version carries the confirmed owner and linked state. Success requires rereading the final owner in both stores.
- The shared worker retries a pending marker with its original operation ID. An ownership conflict after a partial write, or a changed contact, quarantines the operation. No owner is reassigned or unlinked. With CRM assisted-booking OFF, a fenced CRM operation may complete its Blob half only after rereading the same active owner already committed in SQL and revalidating the contact. It cannot create a SQL row, set a SQL owner, open a proposal, confirm a booking or send a notification. An intent without the SQL owner stays pending. Older CRM queue entries without a Blob intent require review. Login does not run legacy automatic historical association in this mode.
- booking-customer-auth.js, customer-appointment-access.js and customer-portal-data.js check authoritative ownership. Missing authority, conflicts and unresolved intents fail closed. My Garage discards old rendered booking data when verification restricts the response. An unresolved token exchange cannot consume the token or mint a new account session.

## Read-only inventory and visibility before activation

Run node scripts/booking-identity-dry-run.js with complete mutually consistent snapshots on stdin. Supply bookings (raw flags, optional customerAccountId and reconciliation marker), ownershipRows (id and customerAccountId), and accounts (id and status). Supply emailFingerprint and phoneFingerprint on records and accounts from the same keyed normalization of lowercase email and normalized phone. Keep the key and original contacts with the authorized snapshot reader. The tool emits counts only, with estimates of affected bookings, known owners and owners whose entire known linked history might become unavailable.

The estimator requires the same account to match both normalized email and phone. A one-factor-only match is counted as unmatched; the prior union-based estimator incorrectly treated it as sufficient. The paired production reader described in the F2 map applies a fresh, namespaced HMAC inside each source reader and emits no contacts, identifiers or key.

The isolated fixture had one Blob-only link, one SQL-only link, one active conflict, one ambiguous contact and one SQL-only row without a Blob. Three of four active bookings were potentially withheld, across three known accounts. Two accounts could lose all known linked history. These values exercise the estimator.

### Production read-only result — 2026-12-17

The stable paired inventory found 6 active Blob records: all 6 had the same active owner in Blob and SQL. Active results were 0 Blob-only owners, SQL-only owners, conflicts, inactive/unknown owners, unresolved intents, ambiguous contacts, one-factor/unmatched contacts and potentially hidden active bookings. No active Blob owner or intent referenced a missing account.

Historical/excluded drift remains: 393 excluded Blob records had no SQL booking, 13 excluded Blob owners referenced no current account, and 9,000 SQL bookings had no Blob. Of the latter, 165 carried an owner; 164 active mirrored rows across 2 active accounts form the F2 My Garage visibility bound, and both accounts could lose all visible history. These aggregates do not classify production versus synthetic lineage and do not authorize repair.

## Release limits

The flag is OFF by default. Keep it OFF until F2 is safely resolved and active. Mixed writers from older deployments cannot participate in the intent protocol. Activation requires compatible writers, disposable two-store verification and owner approval. One-factor bookings, unavailable stores, ambiguous contact, orphaned legacy records and quarantined operations can require owner review. PostgreSQL lacks an operation-ID field, so there is no automatic compensation or transfer of an account link. The portal denies cross-store conflicts while an authorized owner investigates. No merge, activation or historical write is part of this PR.
