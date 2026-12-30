# F4 — conflict-safe customer identity linking

**Original finding.** A successful Blob link followed by a refused Postgres link could leave conflicting owners. Existing CRM retries could exhaust and drop the partial operation. Portal history could prefer one owner over a conflicting owner.

- With CD1_CONFLICT_SAFE_ACCOUNT_LINK=true, appointment-booking-linkage.js and customer-account-service.js use one link operation for CRM, appointment token exchange and notifications. Before a new association, check Blob and Booking.customerAccountId, then require one active contact match with both booking email and phone. An existing matching two-store association remains idempotent. One-sided legacy links are withheld from the portal. A signed appointment link may attempt reconciliation before a new session is issued.
- Persist accountLinkReconciliation with an operation ID by Blob ETag CAS before linking Postgres. Strongly re-read the intent before the SQL conditional insert/update and revalidate contact before SQL and before final Blob CAS. The final Blob version carries the confirmed owner and linked state. Success requires rereading the final owner in both stores.
- The shared worker retries a pending marker with its original operation ID. An ownership conflict after a partial write, or a changed contact, quarantines the operation. No owner is reassigned or unlinked. With CRM assisted-booking OFF, a fenced CRM operation may complete its Blob half only after rereading the same active owner already committed in SQL and revalidating the contact. It cannot create a SQL row, set a SQL owner, open a proposal, confirm a booking or send a notification. An intent without the SQL owner stays pending. Older CRM queue entries without a Blob intent require review. Login does not run legacy automatic historical association in this mode.
- booking-customer-auth.js, customer-appointment-access.js and customer-portal-data.js check authoritative ownership. Missing authority, conflicts and unresolved intents fail closed. My Garage discards old rendered booking data when verification restricts the response. An unresolved token exchange cannot consume the token or mint a new account session.

## Read-only inventory and visibility before activation

Run node scripts/booking-identity-dry-run.js with complete mutually consistent snapshots on stdin. Supply bookings (raw flags, optional customerAccountId and reconciliation marker), ownershipRows (id and customerAccountId), and accounts (id and status). Supply emailFingerprint and phoneFingerprint on records and accounts from the same keyed normalization of lowercase email and normalized phone. Keep the key and original contacts with the authorized snapshot reader. The tool emits counts only, with estimates of affected bookings, known owners and owners whose entire known linked history might become unavailable.

The estimator requires the same account to match both normalized email and phone; a one-factor-only match counts as unmatched (the earlier union-based estimate treated it as sufficient). For an authorized paired production read, `scripts/f2-f4-production-inventory.js --production-read-only` (site, Netlify token and direct database URL from the process environment only) reads each store twice, applies a fresh per-run HMAC inside each source reader, refuses to report if a store changed during the window, and prints aggregate counts only: F2 mirror drift, F4 identity, orphans, portal visibility and the reconciliation listing headroom. It has no write mode. Regression: `tests/f2-f4-production-inventory.test.js`.

Owner decision 2026-12-29 (provisional): the 164 SQL-only test/QA rows found by the 2026-12-29 paired read stay stored and are withheld from the portal when F4 is activated. Nothing is deleted, reassigned or backfilled.

The isolated fixture had one Blob-only link, one SQL-only link, one active conflict, one ambiguous contact and one SQL-only row without a Blob. Three of four active bookings were potentially withheld, across three known accounts. Two accounts could lose all known linked history. These values exercise the estimator.

The December 11 production audit reported zero active two-owner conflicts and two archived/test disagreements. It inspected 194 non-archived, non-test Blob records. Without a paired ownership/contact snapshot, the historical bound for active Blob records potentially withheld is 0–194. That bound excludes unknown mirror-only or SQL-only history. A current aggregate for unilateral links, ambiguity and per-account loss remains an activation gate. Keep F4 OFF until that inventory is authorized, produced and reviewed.

## Release limits

The flag is OFF by default. Mixed writers from older deployments cannot participate in the intent protocol. Activation requires compatible writers and disposable two-store verification before the owner authorizes enabling the flag. One-factor bookings, unavailable stores, ambiguous contact, orphaned legacy records and quarantined operations can require owner review. PostgreSQL lacks an operation-ID field, so there is no automatic compensation or transfer of an account link. The portal denies cross-store conflicts while an authorized owner investigates. No merge or historical write is part of this PR.

## Session account scope (independent of the flag)

An appointment-link session carries an account only when the booking contact matches that account on both email and phone, the rule the conflict-safe link uses; otherwise it is scoped to its own booking. Notification-time resolution applies the same rule before linking a booking or recording account consent. Session records written before sessions carried a `basis` keep their account only when the account profile matches both of their contact factors, and are otherwise refused (the visitor signs in again). Regression: `tests/portal-link-scope-postgres.test.js` (local or CI disposable PostgreSQL), with the flag on and off.

A new account never takes over a contact factor that another account already holds: the phone is left out of the new profile (`customer_account.created` audit carries `phoneWithheld`). Regression: `tests/profile-contact-uniqueness-postgres.test.js`. Every session-minting caller is listed in `tests/customer-session-callers.test.js` and must state its `basis`.

## Two-store verification (disposable, 2026-12-28)

`tests/f4-two-store-postgres.test.js` runs the conflict-safe link with the flag on in the test process only, against an in-memory Blob booking store and a real PostgreSQL schema (all migrations through `20261228120000`), with synthetic `@example.com` contacts. After each case, both stores agree on the owner, or the booking is withheld from every account. It is opt-in: it runs only when `F4_TWO_STORE_TEST_DATABASE_URL` names a local disposable database (loopback host, `*_ci`/`*test*` name), because it empties the identity tables of that database first. CI skips it.

| Case | Result |
|---|---|
| New link | Same owner in Blob and SQL, marker `linked`, one SQL link audit; relinking is idempotent |
| Existing SQL owner | Never replaced, Blob untouched, booking withheld from both accounts |
| Ambiguous contact (another account holds the phone) | Nothing written in either store |
| One-factor contact (no e-mail) | Nothing written |
| 6 concurrent links (5 matching, 1 not) | One owner, one SQL write; the non-matching account never wins |
| Acknowledgement lost after the SQL write | Marker `pending`, withheld from both accounts, the other account is refused, reconciliation rolls forward to one owner |
| Contact changed after the fence | `quarantined`, SQL link kept (not unlinked), withheld from every account, relink refused |
| Owner account no longer active | Withheld |

Run on 2026-12-28: 8/8, five consecutive runs 40/40, skip without the variable.

```
F4_TWO_STORE_TEST_DATABASE_URL=postgresql://postgres@localhost:55432/<name>_test \
  node --require ./tests/support/test-isolation.cjs --test tests/f4-two-store-postgres.test.js
```

## Paired production inventory (read-only, 2026-12-29)

Run 2026-12-29 01:34–01:36Z with the PR #489 inventory (`scripts/f2-f4-production-inventory.js`, overlaid on master `9232a287` and removed afterwards; per-run HMAC at the source, counts only). Two consecutive reads of each store matched (stable paired read).

| Measure | Count |
|---|---|
| Blob booking records (non-internal) | 501 (7 active, 494 archived/test/draft) |
| SQL `Booking` rows / `BookingRecord` rows / accounts | 9,108 / 8,759 / 17 |
| Account-link markers (pending, linked, quarantined, other) | 0 |
| Active Blob records with a verified two-store pair | 7 of 7 |
| Blob-only owner, SQL-only owner on an active Blob record, conflicting owner, ambiguous or one-factor contact | 0 |
| Active Blob records potentially withheld when F4 is on | 0 |
| SQL-owned rows with no Blob record but an active mirror (portal history at risk) | 164, in 2 active accounts, both of which would lose all known linked history |

The 164 rows were classified read-only on 2026-12-29: all 164 are test/QA fixtures (0 commercial, 0 paid or completed, 0 inconclusive; all 164 have no Blob record). 163 are package-index test fixtures linked by an early backfill and 1 is a synthetic `example.com` booking of a synthetic account. They are SQL-only legacy history (no Blob record, so F4 would withhold them from the portal as one-sided). They sit in 2 accounts; the per-account split is kept in the owner-private record. Before activation the owner decides, per account, whether that history is real customer history (then a reviewed plan is needed; no backfill without authorization) or test history that can stay withheld. The paired reader itself is carried over from #489 as `scripts/f2-f4-production-inventory.js` (see the inventory section above).

## Link reversal procedure (required before activation)

PostgreSQL has no operation-ID column, so nothing reverses a link automatically. Owner authorization is needed for each step after step 1. Run one booking at a time, on a day with a same-day `SUMMARY COMPLETE` backup.

1. **Stop new links.** Remove `CD1_CONFLICT_SAFE_ACCOUNT_LINK` (or set it to `false`) and republish per runbooks §3. Links already written stay. Nothing is unlinked by turning the flag off.
2. **Inventory, read-only.** Links made while the flag was on are the Blob records whose `accountLinkReconciliation.status` is `linked` with `queuedAt` after the activation time. Pair each one with `Booking.customerAccountId` and the `customer_account.booking_linked` audit event (actor, `createdBookingRow`). Also list `pending` and `quarantined` markers.
3. **Classify each link.** Keep a link when both contact factors still match exactly one active account and both stores agree. Reverse only links the owner judges wrong. Never reassign a booking to another account automatically.
4. **Reverse one booking (fail-closed order):**
   1. Blob CAS (expected ETag and `bookingVersion`): set the marker to `quarantined`, reason `owner_reversal`. The booking is then withheld from every session right away.
   2. SQL conditional update: set `Booking.customerAccountId` back to its value before the link (`null` when `createdBookingRow` is true), only where it still equals the linked account. Write an audit event for the reversal. Never delete `Booking` rows or audit events.
   3. Blob CAS: remove `customerAccountId` and `customerAccountLinkedAt`, and keep the marker `quarantined`. The booking stays withheld until the owner reviews it. A later relink needs a new two-factor match.
5. **Sessions.** Revoke (`revoked: true`) any customer session of the wrongly linked account that lists the booking.
6. **Verify.** Re-run the paired inventory. Both stores must agree for every reversed booking, with no live session reaching it. Record the counts in the owner-private record.

### Reversal tool

`scripts/f4-link-reversal.js` implements steps 2–6. It is read-only unless told otherwise:

- `inventory --since <activation time> [--detail]`: step 2 and the mechanical part of step 3. It lists `linked` markers queued after the activation time plus every `pending` and `quarantined` marker, paired with the SQL owner and the latest link audit (`createdBookingRow`). A link is a `keep_candidate` only when both stores and the marker name the same owner and both contact factors still match exactly that active account; everything else is `review`. The owner still decides.
- `plan --booking <id> --account <id>`: what `apply` would do for one booking, and how many live sessions it would revoke.
- `apply` (one booking): requires `--operator`, `--confirm <same booking id>`, `--flag-confirmed-off`, `--backup-confirmed` and `--production-write-authorized`. It runs step 4 in the fail-closed order (marker `quarantined` / `owner_reversal` first, then the SQL conditional update with a `customer_account.booking_link_reversed` audit in the same transaction, then the Blob owner removal), step 5 for sessions of that account listing the booking, and step 6 verification, recorded as `customer_account.booking_link_reversal_verified`. Booking rows and audit events are never deleted.
- **Prior state.** When a link operation starts, its marker records `prior`: the owner each store held at that moment (`null` or the same account, never another one) and the earlier `customerAccountLinkedAt`. Reversal restores exactly that state. A legacy owner that existed only in Blob or only in SQL is kept, and only the half written by the operation is undone. The SQL owner is cleared only when that operation's own link audit (same actor, after the fence) proves it wrote it. The tool refuses with `prior_state_unknown` when a marker has no `prior` (markers written before this change), with `sql_link_not_attributable` when the evidence disagrees, and with `prior_owner_other_account` when the prior state names another account. In those cases the manual procedure applies, with owner review. The booking stays withheld (marker `quarantined`) after every reversal until the owner reviews it. A booking owned by another account is refused. Each step re-reads, so an interrupted run resumes by repeating the command. A CAS conflict stops the run with no retry.

The tool prints booking and account ids, never contact data. Keep its output in the owner-private record.

Disposable verification: `tests/f4-link-reversal-postgres.test.js`, with the same opt-in variable as the two-store test. On 2026-12-29 it passed 12/12 PostgreSQL cases five consecutive times, and all 12 skip without the variable. The cases cover: read-only inventory and plan, review classification after a contact change, refusal without every acknowledgement, a full reversal with history kept and the session revoked, a pre-existing row, another account's booking refused, resume after an interrupted SQL step with a single reversal audit, a concurrent Blob write stopping the run before SQL changes, a legacy Blob-only owner restored with its original link time, a legacy SQL-only owner kept, and refusal (nothing written) for a marker without `prior` and for an SQL owner the operation cannot be proven to have written. One gate test runs in CI without a database.

Released 2026-12-29 as master `0305f597` (deploy `6b33a901`, rollback `6b32e31f`) with `CD1_CONFLICT_SAFE_ACCOUNT_LINK` still false. The release changes runtime code in `netlify/lib/appointment-booking-linkage.js`, deployed but inactive until the flag is on: markers created after a future activation will carry `prior`. Activation remains a separate owner decision.

## Activation 2026-12-30, rollback and portal latency fix

F4 was activated in production on 2026-12-30 (deploy `6b35403a`, 17:50Z) and rolled back the same day (23:07Z) by restoring `6b33a901` and unsetting the flag in the production context, after the portal latency limit (p90 ≤ 12 s on the reference account) was breached repeatedly. No link was created during the observation; nothing needed reverting. Exposure checks, the sweep and the inventory stayed clean throughout.

Read-only diagnosis:

- The 13–17 s reads were cold function instances. My Garage aborted a running portal read on focus, visibility, online or payment settlement and started another; the aborted request kept running on the server, so two were in flight and the second needed a new instance (~9.4 s server time plus start-up).
- With the flag on, every candidate booking got its own strong Blob read plus one to three Postgres queries, in sequential groups of 8: about +1 s per warm call on a test-heavy account (~200 candidates, mostly hidden test records).
- Independent of F4, every garage read lists and reads the whole booking store (~5.5 s base on that account). Not changed here.

Fix (PR after #527, not yet released):

- `verifiedOwnershipMany` decides with the same rules as `verifiedOwnership` (one shared precheck/finish pair) and keeps one strong Blob read per id, issued together with the Postgres read; rows and account statuses come from one query each per group. No strong read is replaced by an older one.
- The portal verifies every candidate it could show. A candidate that the same request's strong listing shows as hidden can never become a row; it only feeds the cache-reset flag, so groups made only of such candidates are skipped once that flag is set. With no conflict every candidate is still verified. Residual difference, availability only: a hidden-to-visible change landing between the listing and the verification appears on the next refresh, and a transient read failure on a skipped hidden candidate no longer marks the response incomplete.
- My Garage sends one account request at a time: the refresh controller queues instead of aborting (opt-in, My Garage only), and mutation follow-ups wait for a running read before sending their own.

Synthetic benchmark (disposable Postgres, in-memory Blobs with production-like latencies, three runs each): reference-like account with the flag on, p50 2.96 s → 1.57 s, Postgres queries per call 403 → 11, verification Blob reads 200 → 32; flag-off and small accounts unchanged; responses identical in every run. Tests: `tests/f4-portal-batch-postgres.test.js`, `tests/my-garage-request-serialization.test.js`.

Reactivation needs a new owner authorization after this fix is released, with the same latency method on the reference account, plus a series taken while the page refreshes on its own.
