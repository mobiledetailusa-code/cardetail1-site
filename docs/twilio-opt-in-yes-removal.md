# C1: remove YES from the Messaging Service opt-in keywords (prepared, not applied)

Status: prepared 2026-12-27. **Approved by the owner as C1. The console step is
not done.** Nobody changes the Twilio console except the owner.

## Why
With Twilio Advanced Opt-Out, YES is configured as an opt-in keyword next to
START and UNSTOP. A customer who answers "Yes" to a booking question then gets
Twilio's "You have successfully been re-subscribed..." confirmation. The answer
also arrives tagged `OptOutType=START`, so it never reaches the owner as a
text. START and UNSTOP are reserved by Twilio and cannot be removed. HELP is
reserved too. The A2P campaign registration lists no opt-in keywords, so this
change does not touch the approved campaign.

## Code that goes with it (this commit)
- `netlify/lib/twilio-forwarding.js`: YES is no longer a relay control keyword.
  - **Before the console change** a tagged YES is still handled as START by
    the inbound handler before any relay. Behaviour is identical to today.
  - **After the console change** a plain "Yes" is an ordinary text. It is
    relayed to the owner's phone like any other message and gets the usual
    automatic reply.
- `tests/twilio-opt-in-yes-keyword.test.js` pins the behaviour with the
  owner-reply flag off (production today) and on:
  - "Yes" never removes an existing STOP suppression and is not relayed from
    an opted-out number;
  - START and UNSTOP still clear the suppression, with or without
    `OptOutType`;
  - HELP and INFO still get no application message, because Twilio answers
    them;
  - STOP, REVOKE and OPTOUT still suppress;
  - with the current configuration (YES tagged START), nothing changes.
- The commit is self-contained. To ship it before #505, cherry-pick it onto
  master without the hunk in `tests/sms-owner-reply.test.js`, a file that
  exists only in #505.

## Order
1. Deploy the code above, with #505 or on its own.
2. Only then, the owner opens Twilio Console → Messaging → Services → the
   Cardetail1 service → Opt-out → Edit, removes **Yes** from the opt-in
   keywords, keeps **Start** and **Unstop**, and saves.
3. Check: from the owner's own second phone, a plain "Yes" reaches the
   owner's phone and gets no re-subscribe confirmation. STOP, then START,
   still unsubscribe and resubscribe.

If step 2 happens before step 1, nothing is lost. A subscribed customer's
"Yes" gets the automatic reply and an admin alert instead of being relayed. An
opted-out "Yes" is still ignored.

## Rollback
In the same console tab, add **Yes** back to the opt-in keywords. No code
change is needed: a tagged YES is handled as START again.
