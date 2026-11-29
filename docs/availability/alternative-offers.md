# Alternative Appointment Negotiation — contracts (PR #438, not active)

- Module: `netlify/lib/appointment-offers.js`.
- Admin preview: `ops-settings` `preview_alternative_times`. It requires an admin session and a trusted origin, and is read-only.

**Status:**
- **This PR:** the capacity, state and integration contracts, with tests.
- **Not active:**
  - no customer page, acceptance endpoint or notification;
  - no production store write;
  - no QuickOps buttons.

The full workflow ships in the confirmation and alternative-offer phase, after separate authorization.

## 1. Owner workflow (to be built on these contracts)

1. **Propose Alternative Time** on a **pending** request. Confirmed appointments are refused (`confirmed_booking_requires_customer_reschedule`).
2. **Compatible alternatives:** `findCompatibleAlternatives` lists every open start whose approved-duration interval (plus buffers) fits **confirmed** occupancy, working hours and limits.
   - Pending requests do not block a start; their count is shown.
   - The original request is excluded.
3. **Preview** the offer:
   - `createOffer` freezes the terms (price, quote version, service fingerprint);
   - `projectOfferForCustomer` is the customer page;
   - `notificationPlan('send')` is the message plan.
4. **Send** with one action:
   - `holdOfferInterval` holds the slot (≤ 4 h, `offer_hold`);
   - `transitionOffer('send')` moves the offer to awaiting the customer;
   - the customer gets an email, plus SMS only with transactional consent.
5. **Track:** accepted, declined, another time requested, expired. Every transition is recorded in the offer history.
6. **Withdraw / replace:** `withdraw` or `replace` (a replaced link stops working), then `releaseOfferInterval`. A new offer is allowed once no other offer is active.

## 2. Customer workflow

- **Link:** a secure link carrying the `aof_` token: 32 random bytes, stored only as an HMAC, purpose-bound, expiring with the hold.
  - Viewing does not consume it.
  - Accept, decline or request another time consumes it (single use).
- **No account or login.**
- **The page** (`projectOfferForCustomer`) shows:
  - the original and the proposed date and window;
  - the unchanged service and price (`termsUnchanged: true`);
  - the customer's first name only;
  - three actions: Accept, Decline, Request another time.

## 3. Capacity and confirmation safeguards

| Requirement | Contract |
|---|---|
| Hold the offered interval up to 4 h | `OFFER_HOLD_MAX_MS = 4 h`. `offer_hold` slot-index keys (draft state) with an expiry, plus an engine record. They lapse on their own. |
| Never override confirmed occupancy | the hold is taken through `reserveConfirmedInterval`, which refuses on conflict |
| Atomic conversion on acceptance | `acceptOffer` → `relocateCapacityInterval` under the Postgres day lock: `offer_hold` → `confirmed` and the original request place is freed, even on another date |
| Authoritative confirmation (#436) | `acceptOffer` calls the injected `confirmAppointment`; in production this is `booking-confirm.confirmAppointment`, the single path |
| No duplicate confirmations | the CAS on the offer version together with the token consumption is the single-use point. A concurrent or retried accept returns `idempotent` and does not call confirm again. |
| No duplicate notifications | `notificationPlan` keys are stable per offer and event; the sender must claim the key before sending |
| Release on expiry, withdraw or decline | `releaseOfferHold` removes only the hold; the request place stays until the request is decided |
| Original request and history | `offer.original` and `booking.originalRequest` never change; every event goes into `offer.history` |
| Price and service unchanged | the terms are frozen at creation. If price, quote version or service change before acceptance, the result is `offer_terms_changed`. |
| Confirmed appointment never moved without consent | offers apply to pending requests only |
| Failure after acceptance | the offer becomes `acceptance_failed`, the hold is released, the request stays pending and the owner is alerted |

### 3a. Request validity (24 h) versus offer validity (4 h)

- **Request validity:** a request is valid for **24 h** from submission (`requestExpiresAt`, the request ledger expiry).
- **Offer validity:** an offer is valid for at most **4 h**, and it **never outlives its request**:

  ```
  offer.expiresAt = holdExpiresAt = min(now + 4 h, requestExpiresAt)
  ```
- **Expired request:** a request that has already expired cannot receive an offer (`request_expired`). Acceptance also checks the request expiry.
- **The offer does not renew the request.** If the request is decided or expires, the offer ends with it.
- **Declined offer, or "another time":** the request keeps its original expiry.

### 3b. Consistency after partial failure (`acceptOffer`)

| Failure at | Result |
|---|---|
| Token, terms or CAS (before capacity) | nothing changes; the offer remains awaiting the customer |
| Capacity conversion | hold released; booking pending; request place kept |
| Booking time update | confirmed interval rolled back (`rollbackConfirmedInterval`); booking pending; request place kept |
| Confirmation (#436) | booking time reverted, confirmed interval rolled back; booking pending at its original request with its request place |
| A compensation step itself fails | capacity is kept (fail closed: never a moved or confirmed booking without capacity); `reconciliation` is recorded and the owner is alerted |
| Success | request place freed **once** (`finalizeRequestOrigin`); offer confirmed |

### 3c. Close and replace

- **`closeOffer`** (withdraw, decline, another time, expire) runs the CAS transition and then releases only the hold. It is idempotent.
- **`replaceOffer`** first marks the previous offer replaced (its link stops working), releases its hold, and only then takes the new hold. A booking never holds two intervals. If the new hold fails, no hold remains.

## 4. Statuses

| Offer status | QuickOps label |
|---|---|
| (none) | Pending Review |
| `offered` | Alternative Offered |
| `awaiting_customer` | Awaiting Customer Acceptance |
| `accepted` | Alternative Accepted |
| `declined` | Offer Declined (or "— another time requested") |
| `expired` (also derived when the hold lapses) | Offer Expired |
| `withdrawn` | Offer Withdrawn |
| booking confirmed | Confirmed |

## 5. Owner alerts

| Event | Alert |
|---|---|
| accepted and confirmed | `offer_accepted` |
| declined | `offer_declined` |
| another time requested | `offer_another_time_requested` |
| expired | `offer_expired` |
| acceptance failed | `offer_acceptance_failed` |

Each alert has an idempotency key.

## 6. Phase 2 integration points

| Item | Implementation |
|---|---|
| Offer store | `cd1-appointment-offers` (Blobs, CAS by `version`) |
| Expiry | scheduled sweep: `expire` + `releaseOfferInterval` + owner alert |
| Endpoints | an owner action in QuickOps (admin session); a public offer endpoint (token only, rate-limited) |
| Messages | email and SMS templates through the existing transactional senders and consent gates |
| `applyAcceptedTime` | booking repository write with `syncSlots: false` (capacity already moved), keeping `originalRequest` |
