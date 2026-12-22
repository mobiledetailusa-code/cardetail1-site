# A2P campaign update for owner replies: prepared, not submitted

Status: **draft for the owner**. Nothing has been submitted to Twilio. Submit only after reviewing it; keep the approval date with the activation record (`docs/engineering/features/sms-owner-reply.md`).

## Current registration (read 2026-12-22, Twilio console)

- Campaign: Low Volume Mixed, approved 2026-08-23, brand Cardetail1 (Detailing Zone L.L.C.), Messaging Service with one 10DLC sender.
- Description already covers support: "appointment confirmations, service reminders, and customer support responses to clients who request services on cardetail1.com".
- Message flow describes only the booking checkbox.
- The four sample messages are booking templates. None is a free-text support reply.
- "Messages contain phone numbers" is not set.
- Advanced Opt-Out: opt-in keywords START, YES, UNSTOP.

## Why update

Owner replies are one-to-one answers to customers who texted the business number first, or who opted in at booking. That is customer care and fits the current description. The message flow and samples should still say so explicitly, so the registration matches the traffic.

## Proposed changes (copy into the campaign edit form)

**Message flow / opt-in description: append**

> Customers may also text our business number first with a question. We reply one-to-one to that conversation only (customer care). We do not add these numbers to any list and do not send marketing. Each reply identifies Cardetail1 and includes "Reply STOP or HELP". Customers may reply STOP at any time to opt out.

**Sample message 5 (new)**

> Cardetail1: Yes, 9am tomorrow works. We will check the pet hair on site and confirm any extra before starting. Reply STOP or HELP

**Messages contain phone numbers:** Yes. Owner replies are free text and may include the business number.

**Optional Messaging Service change (Opt-out tab):** remove `YES` from the opt-in keywords and keep `START` and `UNSTOP`. Otherwise Twilio sends its re-subscription confirmation to a customer who simply answers "Yes". The code already treats that "Yes" as a conversation reply when the number never opted out; STOP handling is unchanged either way.

## Not part of this update

Marketing or promotional texts, automated campaigns, review requests and verbal opt-in (`docs/crm-verbal-sms-consent.md`) each need their own consent and review.
