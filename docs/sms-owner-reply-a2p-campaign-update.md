# A2P campaign and owner replies: no campaign update, the code is aligned with it

Status: **owner decision 2026-12-27 (A1, B1, B2, B3, D1).** The approved A2P
campaign stays exactly as registered. Nothing is submitted to Twilio. The
owner-reply feature is restricted so that it stays inside what the campaign
already says.

## Why the campaign is not changed
- Twilio's documentation ("Troubleshooting and rectifying A2P Campaigns")
  allows edits only for campaigns in FAILED status. Approved (VERIFIED)
  campaigns cannot be edited.
- Changing the text would mean deleting the approved campaign and registering
  a new one. That costs a new vetting fee and a manual review of up to 5
  business days.
- A Messaging Service links to one campaign at a time, so all transactional
  SMS (confirmations, technician links, alerts) would be at risk until the new
  campaign is approved.
- The registered description already covers the use: "...customer support
  responses to clients who request services on cardetail1.com."

## Registration read in the console (read-only, 2026-12-27)
- Campaign: Approved, LOW_VOLUME (Mixed), created and last updated
  2026-08-23. Brand Cardetail1, approved. One Messaging Service with one 10DLC
  sender.
- Message flow: only the optional booking checkbox on cardetail1.com, with
  STOP/HELP, Terms and Privacy.
- Four booking samples, all starting "Cardetail1 :".
- Content flags:
  - messages contain phone numbers: **No**;
  - embedded links: Yes;
  - direct lending: No;
  - age-gated: No.
- No opt-in keywords on the campaign record. The Messaging Service opt-in
  keywords are Start, Yes and Unstop (Advanced Opt-Out).

## How the code stays inside the registration

| Registration says | Owner-reply behaviour |
|---|---|
| Clients who request services on cardetail1.com, opted in via the booking checkbox | Reply only if the customer's most recent booking is a website booking whose SMS checkbox consent names this exact phone. A recent text alone, CRM-assisted bookings and legacy consent without a recorded phone do not qualify. |
| Customer support responses | One-to-one replies in an existing conversation. No lists, no bulk sends, 10 per conversation and 40 per day. |
| Phone numbers: No | The server refuses a reply containing a phone number. |
| No marketing (Mixed transactional use) | The server refuses promotional wording and links other than cardetail1.com. The reply page says so. |
| Opt-out with STOP, help with HELP | Unchanged. STOP is checked four times and fails closed. Every reply ends "Reply STOP or HELP". |
| Sample format "Cardetail1 : ..." | Every reply starts "Cardetail1:". |

Texts that are not eligible keep today's path: they are forwarded to the
owner's phone (with the automatic reply when due), and the owner answers from
the phone as before.

## Optional, separate: YES opt-in keyword (C1)
Prepared, not applied: see `docs/twilio-opt-in-yes-removal.md`. It changes
only the Messaging Service, not the campaign.

## Not part of this
Marketing texts, automated campaigns, review requests, replies to customers
without website booking consent, and verbal opt-in
(`docs/crm-verbal-sms-consent.md`). Each needs its own consent and, if the use
changes, a new campaign.
