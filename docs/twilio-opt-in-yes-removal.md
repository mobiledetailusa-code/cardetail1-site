# C1: remove YES from the Messaging Service opt-in keywords (tried 2026-12-27: not effective, reverted)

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
2. Only then, the owner opens Twilio Console â Messaging â Services â the
   Cardetail1 service â Opt-out â Edit, removes **Yes** from the opt-in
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

## Result of the controlled test (2026-12-27, owner's test phone, #505 flags absent)
Production deploy `6b307e94` (code above live). Evidence: Twilio message logs,
the application suppression store, and the owner's observation of the test
phone.

**Finding: Advanced Opt-Out is off on this Messaging Service.** The console's
Opt-out page offers "Enable advanced opt-out", and the keyword lists are
Twilio's defaults. The earlier note that it was on was wrong. The logs confirm
it: with the flags absent, a "Yes" tagged `OptOutType=START` would have been
handled as START and not relayed, but it was relayed, so Twilio sent no
`OptOutType`. The "Why" section above therefore describes the Advanced Opt-Out
case, not this service.

| Step | Console | Result |
|---|---|---|
| Ordinary text from a subscribed number | YES present | Relayed once, one automatic reply |
| "Yes" from a subscribed number | YES present | Relayed once as an ordinary text, one automatic reply, **no** Twilio confirmation |
| STOP, then "Yes" | YES present | Application suppression written and kept; nothing relayed or sent by the application; **Twilio sent "re-subscribed"** |
| STOP, then "Yes" | YES removed by the owner (opt-in = Start, Unstop) | Same as the row above: suppression kept, **Twilio still sent "re-subscribed"** |

The keyword editor saves without enabling Advanced Opt-Out, but the edit did
not change Twilio's behaviour (probably the default lists keep applying while
Advanced Opt-Out is off; a propagation delay was not ruled out, because the
test ran seconds after saving). YES was restored at 16:22Z (opt-in = Start,
Unstop, Yes; every other setting identical to the snapshot taken before the
test).

**Remaining effect, unchanged since before #505:** a customer who sends STOP
and then "Yes" is re-subscribed at Twilio and receives the re-subscribe
confirmation, while the application keeps the suppression and sends nothing.
Final tests the same day (23:44–23:46Z): START, STOP, UNSTOP and HELP behave as expected, no duplicates, test phone restored. Next step: ask Twilio support how
YES is handled with Advanced Opt-Out off, and whether removing it requires
enabling Advanced Opt-Out. No A2P campaign change.
