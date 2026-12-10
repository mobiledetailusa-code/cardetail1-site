# CRM verbal SMS consent: owner approval required before activation

Status: **built and disabled**. Both gates are absent in every context.

## Why it is disabled

A customer booked by the owner (CRM "Create booking") never sees the website booking checkbox. Unless they already opted in on their customer account, they receive e-mail only.

The code supports recording a **verbal** yes to operational texts. The registered Twilio A2P 10DLC campaign was **not verified** for this method:

- The campaign's use case, description, message flow (opt-in description) and sample messages are not recorded in this repository (`docs/review-request-activation-checklist.md`).
- Reading them needs the owner's Twilio console sign-in.
- The only opt-in this codebase implements today is the public booking checkbox (`cd1-txn-sms-v3-2026-08-28`). A campaign message flow written for that checkbox does not describe a verbal opt-in.
- Twilio's Messaging Policy (April 13, 2026) requires prior express consent and records of when and how it was obtained. The campaign must describe how users opt in. Promotional messages need separate prior express written consent.

## What exists (gated)

| Piece | Where |
|---|---|
| Script, read word for word | `VERBAL_CONSENT_SCRIPT` in `netlify/lib/sms-program.js` (version `cd1-verbal-txn-sms-v1-2026-12-10`) |
| Evidence on the booking | `booking.verbalSmsConsent` holds: method `verbal_owner_recorded`, channel (phone or in person), `consentedAt`, `recordedAt`, `recordedBy: owner`, `scope: transactional`, `promotional: false`, `phoneVerified: false`, `customerDigitalAcceptance: false`, phone (E.164) and script version |
| Send path | `sendCustomerSms` and `assertCustomerSmsConsent`, under the same rules as the checkbox (described below) |
| Owner UI | Optional block in Create booking, shown only when enabled |

Separation:
- The booking authorization (`assistedBooking.authorization`), the checkbox consent (`transactionalSmsConsent`), account consent and promotional consent are never written by this path.
- A booking never requires SMS consent.

Send rules, the same as for the checkbox:
- Consent is bound to the booking phone.
- STOP suppression always wins. A later account-level revocation also wins.
- The private `/a?t=` link is texted only when the customer account's **verified** phone is the destination. Otherwise the customer gets a summary without the link.
- Verbal consent never counts as phone verification.

## Owner steps to activate

1. In the Twilio console, open the Cardetail1 Messaging Service campaign. The brand is Detailing Zone L.L.C., DBA Cardetail1. Record its use case, message flow and samples.
2. If the message flow does not describe verbal opt-in, submit a campaign update and wait for approval. Keep the approval date and campaign SID. The **Message flow** should say that:
   - customers can also opt in verbally by phone or in person when booking with staff;
   - staff read the script verbatim (quote it);
   - staff record the date, time, method and phone number;
   - consent is not a condition of booking;
   - STOP/HELP apply.
3. Approve the script text (owner and legal review).
4. Set `CD1_CRM_VERBAL_SMS_CONSENT=true` and `CD1_SMS_VERBAL_OPTIN_CAMPAIGN_VERIFIED=true` in production scope, together with `CD1_CRM_ASSISTED_BOOKING`. This happens only after backup and recovery readiness.
5. Optional: add a one-time opt-in confirmation text (recommended by industry practice; not required by the Twilio policy text reviewed).

Marketing texts are out of scope. They need separate written consent.
