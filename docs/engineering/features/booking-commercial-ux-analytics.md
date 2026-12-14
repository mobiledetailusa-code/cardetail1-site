# Feature map: booking commercial UX and analytics integrity

State: implemented (branch `fix/commercial-ux-analytics`; draft PR #478)

| Section | Content |
|---|---|
| Entry points | `index.html` canonical six-step booking; mirrored hub/city booking fragments; `assets/booking-conversion-ux.js`; `assets/booking-review-runtime.js`; `assets/hub-booking-bridge.js`; RevOps booking dashboard in `admin-ops.html` |
| Dependencies | Existing live availability (`BkAvailability`), booking state (`ST`), canonical booking submit path, consent runtime, `Cardetail1Revenue`, and existing capacity/payment safeguards |
| Data ownership | No new store. Booking session reach is kept in `sessionStorage` under `cd1_booking_funnel_v2`; allowlisted events continue through the existing revenue event store. No customer field value is an analytics property |
| Parameters | Analytics definition `booking-funnel-v2-2026-12-13`; booking-session lifetime 4 hours; corrected dashboard metrics only accept that version |
| Flags | None. This changes booking presentation, validation, and event definitions without enabling a production feature flag or changing production state |
| Business rules | Email remains required. "Any time that day" is selected only for a valid open date with a fitting operational slot. Eligible car requests may omit an on-site payment preference; the payload remains blank rather than inventing consent. Specialty categories remain explicit; generic delegated car hubs reuse `cars`. A request remains under review until Cardetail1 confirms it |
| Tests | `tests/booking-commercial-ux.test.js`, `tests/booking-analytics-v2.test.js`, `tests/booking-conversion-readiness.test.js`, `tests/checkout-payment-block.test.js`, `tests/analytics-attribution.test.js`. Run with the isolation preload required by `AGENTS.md` |
| Failure handling | Invalid fields receive linked inline alerts and the first invalid control is scrolled/focused. Availability remains fail-closed. Stage reach is unique per booking session. Validation and action retries remain countable. Legacy navigation-mapped metrics are labeled unreliable. Submission success still requires persisted booking evidence. Delegated booking frames no longer count as homepage views in first-party analytics or automatic GA4 page views. Booking events remain available under existing consent gates |
| Known limitations | Historical booking-stage events cannot be corrected retroactively. Mandatory email remains until identity and notification dependencies are separately evaluated |
| Next steps | Draft PR review and all six CI checks. No merge, deploy, production submission, tracking-permission change, campaign change, or spend is part of this implementation |
