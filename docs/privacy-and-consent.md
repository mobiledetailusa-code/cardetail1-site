# Privacy and Consent

## Consent categories

| Category | Includes | Required for |
|----------|----------|--------------|
| **Necessary** | Booking, security, payment init, the consent record, and **essential** first-party events only (`ESSENTIAL_EVENTS` in `revenue-events.js`: booking submit/attempt/success/failure/error, setup intent, payment method saved, quote/fleet quote, lead created, slot unavailable). Without Analytics they carry only `ESSENTIAL_PROPS` (booking reference, step, error/failure code, package/category, value) and an in-memory per-page id; no campaign/referrer data, nothing stored | Always on |
| **Analytics** | Behavioral first-party events (page views, steps, clicks, chat, interest signals) with the per-tab session id and campaign/referrer properties; storing campaign data in `cd1_rev_attr` and on the booking (`adAttribution` without click IDs); GA4 (`G-FBJ6NLD5GJ`, id served by `analytics-public-config`); GTM and Microsoft Clarity only if `CD1_GTM_CONTAINER_ID` / `CD1_CLARITY_PROJECT_ID` are configured (neither is configured today) | Opt-in |
| **Marketing** | Google Ads tag `AW-11321647982` cookies and ad personalization; storing ad click IDs (gclid/gbraid/wbraid) in the browser and with a booking; offline conversion reporting (Booking confirmed / Service paid); enhanced conversions **email only** (currently OFF in Google Ads; never phone or address) | Opt-in |

## Banner and consent record

- Banner: `assets/consent-manager.js`. Optional categories are **not preselected**. The banner links to `/privacy-policy`.
- Record: `localStorage['cd1_consent_v1']` = `{version, necessary, analytics, marketing, decided, updatedAt}`.
- Current version: **`2026-12-privacy-v2`** (previous: `2026-07-revops-v1`). **`2026-12-privacy-v3`** exists only while `CD1_AD_ATTRIBUTION_CLICK_IDS=on` (see "Click-ID disclosure follows the switch" below).
- Migration from `2026-07-revops-v1` (applied on read, nothing is lost silently):
  - Marketing was accepted → Marketing is treated as **off** and the banner asks again ("We updated our privacy choices"). The v1 banner did not disclose offline attribution or saving click IDs with bookings.
  - Marketing was not accepted (Decline or Analytics only) → the choice stays valid and the banner is not shown again.
- Expiry: a choice older than **12 months** is treated as no choice (optional categories off, banner shown).

### Click-ID disclosure follows the switch (V3)

The published Privacy Policy and the consent version are rendered at build time from the same switch the server uses, `CD1_AD_ATTRIBUTION_CLICK_IDS` (`scripts/lib/click-id-build-state.js`, called by `scripts/build-public-dist.js`). The repository holds the "off" state.

| Switch | Published policy | Browser consent version | Server saves click IDs |
|---|---|---|---|
| off (default) | Exactly the text published since 2026-12-04 (v2, "Not in use yet: we do not currently save click identifiers with bookings"). A test pins its hash | `2026-12-privacy-v2`; a stored V3 choice is honoured as it is | No |
| on | v3 text: click IDs are saved with bookings for up to 120 days; live and backup retention are stated separately; withdrawal explains bookings already made; reporting to Google stays "not in use yet". Dated by `CD1_PRIVACY_CLICK_IDS_EFFECTIVE_DATE` (YYYY-MM-DD, required, never in the future) | `2026-12-privacy-v3` | Only with V3 Marketing, no GPC |

- Turning the switch on or off is one env-only republish: server gate, policy text and consent version change in the same deploy. A malformed source or a missing date fails the build, so a mixed state is never published.
- **Renewal (switch on).** Only Marketing is asked again. A V2 (or V1) choice with Marketing → Marketing off and the banner asks again; Analytics is kept. A V2 refusal or "Analytics only" stays decided and sees no banner. The 12-month clock is kept.
- **Rollback (switch off again).** V3 choices are kept as they are (no banner for everybody); the server keeps accepting V3 for campaign tags and saves no click IDs. A choice saved during the rollback is stored as V2, so it is asked again if the switch comes back on.
- **Deploy rollback to a build older than V3** (before #525): the old script does not know V3, so every V3 visitor sees the banner again with nothing optional on, and the old server ignores V3 attribution. Privacy-safe, but avoid it while V3 choices exist; prefer turning the switch off.
- **Privacy choices**: a permanent control is added to the footer of every page that loads `consent-manager.js`. Any link to `#privacy-choices` and any element with `data-cd1-open-privacy-choices` opens the choices. The Privacy Policy page loads only `consent-manager.js` (no tags) and has a Privacy choices button in section 8.
- API: `Cardetail1Consent.getConsent()`, `saveConsent()`, `renderBanner()`, `openPreferences()`, `applyConsentEffects()`.

## Global Privacy Control

`navigator.globalPrivacyControl === true` is an advertising opt-out:

- `getConsent()` returns Marketing off (`gpc: true`). The stored choice is kept, but it does not apply while the signal is on.
- The banner says so.
- The Google Ads tag is **not loaded**, so no cookieless pings are sent and booking, call and quote conversions are skipped.
- The booking snapshot carries `consent.gpc`, and the server drops click IDs when it is true.
- The server also reads the request header `Sec-GPC: 1` at checkout: click IDs are dropped and the stored consent records `gpc: true` and Marketing off, even if the browser reported Marketing.

## Google Consent Mode v2

Verified on production 2026-12-03 (read-only, no choice made):

- `gtag('consent','default', {ad_storage, ad_user_data, ad_personalization, analytics_storage: 'denied', wait_for_update: 500})` runs before the Google Ads tag config, then an `update` with the current choice (all denied before a choice).
- The Google Ads tag (`gtag/js?id=AW-…`) loads on every page in Advanced Consent Mode and sends a cookieless `ccm/collect` ping; **no cookies** are set before consent.
- GA4 does not load until Analytics is accepted.
- Choice changes call `gtag('consent','update', …)` with:

| Signal | Granted when |
|---|---|
| `ad_storage`, `ad_user_data`, `ad_personalization` | Marketing |
| `analytics_storage` | Analytics |

**ads_data_redaction (#450):** `gtag('set','ads_data_redaction',true)` is set after the denied default and before any `config`, and re-asserted on every consent sync. Verified 2026-12-04 with the real tag on a test page under default-denied consent: gclid/gbraid/wbraid are sent as `0` in their own parameters, in the page URL (`dl`) and in the referrer (`dr`).

**Privacy requests:** access, correction and deletion via admin@cardetail1.com (Google Workspace mailbox, verified active 2026-12-04) or (551) 389-3986, with a 45-day response and legal retention exceptions.

**Google tag (AW-11321647982):** the served config still had automatic user-provided data collection ON on 2026-12-04 (`isAutoEnabled`, `autoEmailEnabled` and `autoPhoneEnabled` all true) although both Enhanced Conversions are OFF in Ads. The owner must turn off "Include user-provided data from your website" in the Google tag admin. Verify by re-fetching gtag/js and checking for `vtp_isAutoEnabled":false`.

## Withdrawal and identifier removal

Whenever a category is not granted (withdrawal, decline, expiry, v1 migration), on every page load and on every change:

- **Marketing off:**
  - first-party Google Ads cookies (`_gcl_*`, `_gac_*`, `FPGCL*`) are deleted on the host and parent domains;
  - stored click IDs in `cd1_rev_attr` are scrubbed;
  - Consent Mode is updated to denied.
- **Analytics off:**
  - `_ga`, `_ga_*`, `_gid`, `_gat*` and Clarity `_clck`/`_clsk` are deleted;
  - Clarity, when present, gets `consentv2` denied and `consent(false)`.
- **Booking snapshot.** The snapshot sent at checkout includes click IDs only with Marketing under the current version, and carries `consent.version`.
- **Server.** `ad-attribution.js` accepts campaign attribution under `ACCEPTED_CONSENT_VERSIONS` (v2, v3) and click IDs only when `consent.marketing === true`, `consent.version` is in `CLICK_ID_CONSENT_VERSIONS` (v3 only), there is no GPC, and the switch is on.
- **Admin.** `POST admin-ads-attribution {action:'withdraw_consent'}` removes click IDs from one booking.

### After a withdrawal: bookings already made

| Where | What happens | How |
|---|---|---|
| The browser | Ads cookies and the stored click ID are deleted at once and on every page | `consent-manager.js`, `revenue-events.js` |
| New bookings | No click ID is saved; consent recorded as not granted | Server consent gate |
| Bookings already made | The server is not told about a choice made only in the browser. The click ID stays with that booking until the 120-day purge, and is not used: there is no export today | Policy (on text) says so and offers removal on request |
| On request (email or phone) | The owner removes the click IDs from each booking of that customer and records `withdrawnAt`; the booking is never exported with a click ID | `withdraw_consent` (version-checked write) |
| Backups | Copies expire with the backup; a restore removes every click ID | "Retention" below |

**Before `CD1_AD_ATTRIBUTION_EXPORT`:** the policy promise "do not report your bookings to Google Ads with a click identifier" must also hold for bookings made before a browser-only withdrawal. Either propagate browser withdrawals to existing bookings, or narrow the promise. This is an export prerequisite, not a capture one.

## Retention

| Data | Limit | Enforcement |
|---|---|---|
| Click IDs in the browser (`cd1_rev_attr`) | 90 days after the click (`click_ids_at`) | Scrubbed on read (`expireClickIds`) and before any booking snapshot |
| Click IDs saved with a booking (`adAttribution`) | 120 days after capture | Never exported or reported after 120 days. The scheduled function `attribution-retention-purge` (daily, 09:17 UTC) deletes them. It is active whenever `CD1_AD_ATTRIBUTION_CAPTURE=on` or `CD1_AD_ATTRIBUTION_RETENTION_PURGE=on`; **keep the latter on for 120 days after capture is turned off**. The admin `purge_expired_click_ids` action is the same code (dry run unless `dryRun:false`). Writes are version-checked and touch attribution only |
| Click IDs in backup copies | Until the backup copy expires. **Target ≤ 70 days counted from the creation of each copy** (not from collection), stated in the "on" policy; an ID can therefore sit in older copies up to 70 days after it leaves the live record. Windows/OneDrive and R2 already meet it; the Shared Drive copy has **no automatic retention** today (A7b prepared in development, `docs/engineering/features/cloud-backup-runner.md` §2a; no job or permission yet) | **Activation prerequisite:** enforce ≤ 70 days on the Shared Drive (A7b or a documented manual purge) before the switch is turned on. Never delete backups outside that procedure |
| Click IDs after a restore | None | `scripts/blob-backup.js restore` removes every click ID from every restored value (`scripts/lib/restore-click-id-scrub.js`, `clickIdsPurgeReason: restored_from_backup`), dry run included, so neither expired nor withdrawn IDs come back. Postgres: see runbooks §6.3 |
| Consent choice | 12 months | Asked again |
| SMS conversations with the owner (inbound texts, owner replies, reply links; feature `CD1_SMS_OWNER_REPLY`, off) | 180 days | The daily `attribution-retention-purge` job (09:17 UTC) runs `runConversationRetention`, which deletes messages and expired links and replaces the text kept in the SMS outbox with `{purged:true}`. Active when `CD1_SMS_OWNER_REPLY=true` or `CD1_SMS_CONVERSATION_RETENTION_PURGE=true`; keep the latter for 180 days after the feature is off. Encrypted backups keep at most 30 more days; run that job after any restore. Readable only with the admin session |

## Analytics property allowlist

Only approved properties reach GA4, GTM, Clarity or the first-party endpoint. These are rejected by default: name, email, phone, address, full ZIP, VIN, tokens, chat transcript, card data, and advertising click IDs in third-party payloads.

Click IDs (`gclid`, `gbraid`, `wbraid`, `msclkid`, `fbclid`) are written to first-party `localStorage` only after Marketing consent, and are removed when that consent is withdrawn or after 90 days. They are never sent to GA4, Clarity, or the first-party event payload.

Booking attribution has four independent gates, all off by default (production functions scope):

| Gate | What it allows | Needs before turning on |
|---|---|---|
| `CD1_AD_ATTRIBUTION_CAPTURE=on` | **Internal attribution.** With Analytics or Marketing consent under `2026-12-privacy-v2`, the booking stores the campaign tags, landing page and referrer site of the visit, each reduced to a server-side allowlist (`UTM_ALLOWLIST`, `LANDING_PATHS`, `REFERRER_DOMAINS` in `ad-attribution.js`; unknown values are stored as `other`, `utm_term` is never stored), plus timestamps. **No click IDs and no free text from the link.** Already disclosed: "We may save those campaign tags with your booking request". | `CD1_AD_ATTRIBUTION_RETENTION_PURGE=on` stays on |
| `CD1_AD_ATTRIBUTION_REPORT=on` | Admin-only internal report (`view=report`): requests, confirmations, completions, payments, refunds, net revenue, CPA/CAC and ROAS for one campaign with admin-entered spend. No contact data in the output. | Nothing beyond admin auth |
| `CD1_AD_ATTRIBUTION_CLICK_IDS=on` | Also store gclid/gbraid/wbraid on the booking, only with V3 Marketing consent and never with GPC (browser or `Sec-GPC`). The same republish publishes the v3 policy text and consent version. | `CD1_PRIVACY_CLICK_IDS_EFFECTIVE_DATE` set in the same env change; Shared Drive backup retention ≤ 70 days; owner authorization |
| `CD1_AD_ATTRIBUTION_EXPORT=on` | Admin-only Google offline-conversion file (`view=export`, also needs the report gate). Nothing is uploaded by the site. | The click-ID gate, the policy update, offline conversion actions in Google Ads, and owner approval of each upload |

Report metrics (cohort = booking requests in the period, calendar days in the Google Ads account time zone, `America/Los_Angeles`, verified 2026-12-07):

- `costPerPayingCustomerCents`: spend per distinct paying customer of the campaign, new or returning.
- `newCustomerCacCents`: spend per distinct paying campaign customer with no booking request before the period (same e-mail or phone, compared in memory). Customers who changed e-mail and phone look new.
- `roas`: net collected (settled minus refunded, as recorded when the report runs) divided by spend. Refunds after the period lower it on re-run; refunds in progress are counted in `pendingRefund` and not yet subtracted.

Campaign figures are estimates, not bounds (`coverage.campaignMetricsAre = estimates_last_tagged_touch_consented_only`): visitors who decline Analytics and Marketing produce no attribution (their bookings count only in `totals` and as `unattributed`), and last-tagged-touch credit can also include bookings the campaign did not cause.

## PII handling

- Lead PII lives in the `revenue-leads` Blob store under `_private` and is admin-only.
- Address de-duplication uses an HMAC (`HOUSEHOLD_DEDUP_SECRET`); the hash is never public.
- Rate limiting uses pseudonymous identifiers (the existing `public-rate-limit.js` pattern).

## Booking and SMS consent

Card-on-file policy and terms checkboxes remain separate from marketing consent. Accepting service terms is not a marketing opt-in.

The public booking flow also has a separate transactional SMS checkbox, unchecked by default. Declining it does not block step navigation or booking submission.

- **Browser:** sends only a strict boolean choice.
- **Finalization:** writes into the authoritative booking aggregate the server timestamp, text version, source/method, program name, and the true/false choice. A checked choice may also update the existing `CustomerConsent` current-state row.
- **Later changes:** a later STOP or portal revocation wins over replay of an older booking.

Program scope:
- booking request receipt, booking/appointment status and confirmation
- reminders and service/technician updates
- rescheduling/cancellation status
- applicable payment/receipt notices

It does not include promotional SMS.

Public policies:

- `https://cardetail1.com/privacy-policy` (version `2026-12-privacy-v2`)
- `https://cardetail1.com/terms-conditions`

## Deletion / retention

Retention is documented per store in `docs/revenue-intelligence.md`. The admin audit log is kept for 365 days. Attribution retention is in the table above.

## Legal

Get a legal review before:
- enabling promotional SMS/email automation;
- turning on `CD1_AD_ATTRIBUTION_CLICK_IDS` or `CD1_AD_ATTRIBUTION_EXPORT` (internal capture of campaign tags with `CD1_AD_ATTRIBUTION_CAPTURE` alone is already disclosed; the owner decides whether to have it reviewed first);
- the New Jersey Data Privacy Act targeted-advertising opt-out.

## Open owner decisions

- **First-party telemetry** is split (PR #448 final review): only essential events run without consent. Behavioral events and campaign attribution need Analytics, so funnel and RevOps reports now cover consenting visitors only.
- **Enhanced conversions: email only, currently OFF (2026-12-04).** Both "Enhanced conversions" (web) and "Enhanced conversions for leads" were switched off in Google Ads (Goals > Conversion settings), because the Google tag method used automatic detection, which also collects phone numbers and cannot be limited to email. Phone numbers stay covered by the SMS non-sharing promise (A2P/10DLC) and are never sent for advertising. Re-enabling requires: (1) the Google tag's "Include user-provided data" set to manual/code, not automatic; (2) site code that sets `user_data` with the email only, under Marketing consent and never with GPC; (3) a policy update removing "Not in use yet". Owner to confirm in the Google tag admin that "Include user-provided data from your website" is off.
- **Retention purge:** set `CD1_AD_ATTRIBUTION_RETENTION_PURGE=on` (production, functions scope) before the release of master that ships `attribution-retention-purge`, and never remove it.
