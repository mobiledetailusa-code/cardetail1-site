# Approved business policies and feature flags

States: proposed / approved / implemented / merged / deployed / enabled (see `AGENTS.md` §7).
**Absent flag = off.** Values below are flag states only. Change one only with the owner's approval, and update this table in the same step.

## Approved business policies
| Policy | State | Source |
|---|---|---|
| Terms version `2026-12-price-approval` (price-approval wording) | approved, enabled | `customer-policy.js` `TERMS_POLICY_VERSION`, PR #452/#453 |
| Request capacity policy 5 / 24 h / 4 h / hybrid | approved, deployed | `docs/availability/capacity-engine-v1.md` |
| Booking Policy v1, confirmation mode `instant` | approved (owner, 2026-12-04); inert while request capacity is `atomic` | `docs/availability/booking-policy-manager.md` |
| Auto-confirmation territory: NJ, 15 estimated miles, 83 ZIPs; same-day different-ZIP goes to manual | approved; **operation on hold** (live switch must be paused until the gates in roadmap-handoff.md are met) | `docs/availability/smart-auto-confirmation-v1.md`, `docs/data/auto-confirm-territory-*.csv` |
| Service durations draft rev 3 (buffers 45+30, 08–17) | proposed, **not approved** | `docs/availability/service-duration-manager.md` |
| Customer card payments in production | off (`customerPayments=false`) | runbooks → release checks |
| Review requests (SMS/e-mail asks) | off until a new consent version plus a campaign update | `docs/review-request-activation-checklist.md` |
| CRM proposal validity 24 h, ending ≥ 2 h before the appointment | proposed, not approved | `features/crm.md` |
| CRM verbal SMS consent script `cd1-verbal-txn-sms-v1-2026-12-10` | proposed; needs an A2P campaign update | `docs/crm-verbal-sms-consent.md` (PR #466) |
| Ad phone number (551) 389-3986 | approved | marketing pages / ads |

## Feature flags (production deployment variables; non-secret states re-read from the Netlify API 2026-12-30 00:40Z; published deploy `6b33a901`)

These are deployment variables, frozen into each deploy. The automatic-confirmation **live switch** (Owner Studio → booking policy) is a separate runtime control; see `state.md` → "Automatic confirmation: two separate controls".

| Flag | Production | Meaning |
|---|---|---|
| `CD1_REQUEST_CAPACITY_MODE` | `atomic` | Requests take capacity atomically |
| `CD1_CONFIRMED_CAPACITY_ENFORCEMENT` | `true` | Confirmation re-checks capacity |
| `CD1_DURATION_ENFORCEMENT` | `enforce` | Duration plan drives occupancy |
| `CD1_FLEXIBLE_ARRIVAL_START` | `enforce` | Floating start within the window |
| `CD1_AUTO_CONFIRMATION` | `enforce` (deployment flag). Live switch: **paused** (verified 2026-12-14); must stay paused | Smart auto-confirm acts only if the flag is `enforce` and the live switch is running. Emergency stop = pause the live switch |
| `CD1_AUTO_CONFIRM_GEOGRAPHY` | `enforce` | Territory gate |
| `CD1_REQUEST_EXPIRY` | `shadow` | Observes expiry only |
| `CD1_CAPACITY_LANES` | off | Multi-team lanes |
| `CD1_CAPACITY_ENGINE_MODE`, `CD1_ALTERNATIVE_OFFERS`, `CD1_CERAMIC_DEPOSITS`, `CD1_POSTGRES_PAYMENT` | UNVERIFIED (treat as off) | Check `netlify env:list` before relying on them |
| `CD1_AD_ATTRIBUTION_CAPTURE`, `_REPORT`, `_RETENTION_PURGE` | on | Internal attribution (`docs/privacy-and-consent.md`) |
| `CD1_AD_ATTRIBUTION_CLICK_IDS`, `_EXPORT` | off | Need owner/legal review. `CLICK_IDS` also switches the published Privacy Policy text and consent version (v2 ↔ v3) at build time, so it changes only by env-only republish |
| `CD1_PRIVACY_CLICK_IDS_EFFECTIVE_DATE` | absent | YYYY-MM-DD shown as "Last updated" on the v3 policy; required when `CD1_AD_ATTRIBUTION_CLICK_IDS=on` (the build fails without it) |
| `STRIPE_PRODUCTION_CUSTOMER_PAYMENTS_ENABLED` | absent (off) | — |
| `OWNER_STUDIO_ENABLED` | `false` | Owner Studio catalog API; migrations applied 2026-12-27, activation not authorized |
| `TWILIO_OUTBOX_ENABLED`, `TWILIO_ENABLED`, `CUSTOMER_TRANSACTIONAL_SMS_ENABLED`, `TWILIO_PRODUCTION_SENDS_ENABLED` | `true` (read 2026-12-30); the worker also requires a production build context (`BRANCH=master`, runbooks §3 step 5a) | `twilio-runtime-policy.js` |
| `REVIEW_SOLICITATION_*`, `REVIEW_REMINDER_AUTOMATION_ENABLED`, `REVIEW_MANUAL_RESEND_ENABLED` | absent (off) | Review asks |
| `CD1_CRM_ASSISTED_BOOKING` | `false` (since 2026-12-13; still `false` in `6b33a901`) | Reopening requires explicit owner authorization and the gates in roadmap-handoff.md |
| `CD1_DURABLE_BOOKING_MIRROR` | `true` since 2026-12-21 00:34Z (deploy `6b287021`; 72 h window GO 2026-12-24) | F2 durable markers, scheduled version verification, and complete My Garage source traversal. |
| `CD1_CONFLICT_SAFE_ACCOUNT_LINK` | `false` (code live, including the reversal prior-state record in `6b33a901`); activation is a separate owner-authorized T4 event | F4 cross-store identity validation, durable intent and fail-closed portal visibility. |
| `CD1_CRM_PROPOSAL_VALIDITY_HOURS`, `CD1_CRM_PROPOSAL_MIN_LEAD_HOURS` | **4 / 2 set in production 2026-12-10** (owner approved) | runbooks §6.6 |
| `CD1_CRM_VERBAL_SMS_CONSENT`, `CD1_SMS_VERBAL_OPTIN_CAMPAIGN_VERIFIED` | absent (off); code not merged | Both are required |
| `CD1_SMS_OWNER_REPLY` | absent (off); code merged (`0aa0925d`) and deployed (`6b307e94`), migration applied; activation NO-GO 2026-12-27 (see state.md) | Owner quick reply from the business number: conversation history, reply link, conversational "Yes", automatic-reply suppression ([sms-owner-reply](features/sms-owner-reply.md)). Needs migration `20261222120000_sms_owner_reply_conversations` first |
| `CD1_NOTIFICATION_DELIVERY_STATE` | absent (off); released in deploy `6b31c140` (master `0f51ad46`), migration `20261228120000_f5_notification_delivery_state` applied 2026-12-28 | F5 minimum: attempt identity before the provider call, `ambiguous` SMS never re-sent, tracked e-mail with Resend `Idempotency-Key` and retries only inside the 24 h window, owner view `admin-deliveries.html`, 180-day SMS retention. Rollback guards stay active with the gate off ([f5](features/f5-notification-delivery-state.md)) |
| `CD1_SMS_CONVERSATION_RETENTION_PURGE` | absent (off) | Keeps the 180-day conversation purge running after `CD1_SMS_OWNER_REPLY` is turned off; set it together with the feature and keep it for 180 days |
| `CD1_HC_PING_KEY` | set (secret, production context only) since the F10 release 2026-12-16 | F10 scheduled-job heartbeats to Healthchecks.io ([f10-job-supervision](features/f10-job-supervision.md)) |
| `CD1_OPS_SECONDARY_ALERT_EMAIL` | `true` in production only since 2026-12-28 22:48Z (deploy `6b32e31f`, owner-authorized); drill passed 2026-12-28 23:05–00:01Z | Secondary owner e-mail route for `request-expiry-sweep` reconciliation attention (F2; F4 prerequisite). Production runtime only, owner address only, 1 e-mail per 6 h per kind plus 1 recovery e-mail; independent of Healthchecks ([f2-reconciliation-budget](features/f2-reconciliation-budget.md)). Proof = operator drill record `alert-drill/v1` in `cd1-ops-events` (no endpoint) |
| `CD1_OPS_EVENT_LOG` | `1` in production | F10 90-day operational/security event log; `1` writes and expires; `expire` only expires (use when turning logging off) |
| `CD1_TEST_ISOLATION`, `CD1_TEST_ALLOW_NETLIFY_SITE`, `CD1_FORCE_LOCAL_STRIPE_GUARD` | tests/local only | Never set in production |

Refresh the code inventory with:
```bash
grep -rhoE "\bCD1_[A-Z0-9_]+\b" netlify/ | sort -u
```
