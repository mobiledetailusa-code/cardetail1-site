# Feature map: booking commercial UX and analytics integrity

State: deployed (#478 squash `148ec19f`, production deploy `6b20754d`, 2026-12-14)

| Section | Content |
|---|---|
| Entry points | `index.html` canonical six-step booking; mirrored hub/city booking fragments; `assets/booking-conversion-ux.js`; `assets/booking-review-runtime.js`; `assets/hub-booking-bridge.js`; RevOps booking dashboard in `admin-ops.html` |
| Dependencies | Existing live availability (`BkAvailability`), booking state (`ST`), canonical booking submit path, consent runtime, `Cardetail1Revenue`, and existing capacity/payment safeguards |
| Data ownership | No new store. With effective Analytics consent, booking session reach is kept in `sessionStorage` under `cd1_booking_funnel_v2`. Withdrawal clears the identifier and stage state. The existing revenue client still owns essential event delivery and advertising consent/GPC. No customer field value is an analytics property |
| Parameters | Analytics definition `booking-funnel-v2-2026-12-13`; booking-session lifetime 4 hours; corrected dashboard metrics only accept that version |
| Flags | None. This changes booking presentation, validation, and event definitions without enabling a production feature flag or changing production state |
| Business rules | Email remains required. "Any time that day" defaults only after a live response verifies the date, arrival window, cart demand, and returned time; Review requires a fresh check. Eligible non-ceramic car carts can leave the on-site preference blank while online customer payments are off. Ceramic and specialty bookings still require a preference. Specialty categories remain explicit; generic delegated car hubs reuse `cars`. A request remains under review until Cardetail1 confirms it |
| Tests | `tests/booking-commercial-ux.test.js`, `tests/booking-analytics-v2.test.js`, `tests/booking-conversion-readiness.test.js`, `tests/checkout-payment-block.test.js`, `tests/analytics-attribution.test.js`. Run with the isolation preload required by `AGENTS.md` |
| Failure handling | Invalid fields receive linked inline alerts and the first invalid control is scrolled/focused. Missing, invalid, expired and superseded availability responses cannot assign a time or open Review. "Try again" rechecks availability without clearing contact data or replacing an existing draft. A resumed booking returns to Info for a fresh check. Stage reach is unique per consented session. Vehicle selection fires when a vehicle is added or changed in the cart; an unchanged commit, package edit or navigation carries no vehicle-selection intent. Legacy navigation-mapped metrics are labeled unreliable. Submission success still requires persisted booking evidence. Delegated booking frames no longer count as homepage views in first-party analytics or automatic GA4 page views. Booking events remain available under existing consent gates |
| Known limitations | Live availability can change after Review; the server still applies the capacity and persistence gates at submission. Historical booking-stage events cannot be corrected retroactively. Mandatory email remains until identity and notification dependencies are separately evaluated |
| Independent review | Compare PR #478 with rejected head `9416203128dfb40951745f6879cea2345fd79ebf`. Review the payment predicate, live availability and resume gates, funnel state/withdrawal, and vehicle cart event source. Require the six CI checks on the corrected head. |

Run the incremental regressions with the isolation preload.

```sh
node --require ./tests/support/test-isolation.cjs --test tests/checkout-payment-block.test.js tests/booking-conversion-readiness.test.js tests/booking-sunday-override.test.js tests/prebooking-funnel-p0.test.js tests/booking-analytics-v2.test.js tests/privacy-consent-v2.test.js tests/analytics-attribution.test.js tests/google-ads-booking-conversion.test.js
```

Against `94162031`, the five core regression cases reproduced the ceramic optionality, consent storage, false vehicle intent, unavailable default, and stale availability defects. The correction covers explicit outages and retry, mismatched date/window/time, elapsed responses (15 s), cart changes during verification, resumed details, and optionality at card/cash service checkout.
