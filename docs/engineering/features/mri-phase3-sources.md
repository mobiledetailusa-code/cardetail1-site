# Feature map: MRI Phase 3: Search Console, GBP, GA4 and Google Ads in Revenue Ops (plan)

State: proposed. Nothing implemented or authorized. Depends on Phase 2 (#501) being live in `write` mode.

**Goal:** one admin view per channel and period:

> spend → impressions/clicks → visits → booking starts → requests → confirmed → paid revenue

Every figure carries its source's coverage, and a figure is shown as complete only when every source it uses is complete for the range.

## Principles

- **No recurring cost.** Free APIs and quotas only, using the existing Netlify Functions, Blobs and scheduled functions. No paid connector or warehouse.
- **Read-only towards every platform.** The integration never changes campaigns, tags, profiles or properties.
- **No new tracker and no consent change.** External sources are reports, never a way to identify visitors.
- **Revenue comes only from the booking ledger.** Platform "conversions" are shown as platform claims.
- **Nothing scales consented counts up.** Ratios (for example GA4 sessions per Ads click) are shown as ratios, labelled.
- **Raw imports are kept as received; daily records are derived** (the same rule as Phase 2). Re-import is idempotent by `(source, day, sourceVersion)`.

## Storage (same store and contract as Phase 2)

| Key | Content |
|---|---|
| `sources/<source>/raw/<importId>` | File or API response as received, plus `fetchedAt`, `range`, `sourceVersion`, digest |
| `sources/<source>/v1/<day>` | Normalized daily rows, plus `coverage` (`complete` / `partial` / `unavailable`) and a digest of the raw imports used |

Retention: raw imports 400 days, daily rows 400 days (aggregate business data, no visitor identifiers). The daily purge job is extended the same way as Phase 2.

## Sources

| Source | Daily fields | Phase 3a: no credentials stored | Phase 3b: API (free) | Owner decisions / access |
|---|---|---|---|---|
| Google Ads | cost, impressions, clicks, platform conversions by campaign and ad group | Admin upload of the standard campaign/day CSV | Google Ads API, read-only (needs developer token approval; basic access is free) | Developer token application; OAuth on the owner's account; which customer id |
| Search Console | clicks, impressions, CTR, position by page group and query group (queries grouped, not stored verbatim beyond the top N) | Performance export upload | Search Console API (free quota) | OAuth on the verified property |
| GA4 | sessions, engaged sessions, key events by default channel group | Exploration/report CSV upload | GA4 Data API (free quota) | OAuth or service account with Viewer on the property; GA4 QA filter decision (still open) |
| Google Business Profile | calls, direction requests, website clicks, views by day | Performance CSV download upload | Business Profile Performance API (access request; free) | API access request; profile currently under re-verification |

Phase 3a ships the value without storing any OAuth secret. Phase 3b replaces uploads with a scheduled pull once the owner approves credentials. Tokens would go in Netlify environment variables, production context only, never in the repo.

## Joins

| Join | How |
|---|---|
| Ads → site | `utm_campaign` / `utm_source` in internal events (`UTM_ALLOWLIST`) and stored booking attribution. Click IDs stay off (`CD1_AD_ATTRIBUTION_CLICK_IDS=off`); no join on any personal identifier |
| Search Console → site | Organic landing-page group, via the internal `page_type` / hub grouping |
| GA4 ↔ internal | Same day and channel. Both are consent-gated: a cross-check, not a correction |
| GBP | Day only (calls and directions have no site visit). Shown as offline intent |
| Revenue | Booking ledger by day and stored attribution channel. Paid and confirmed only |

## Panel

- **Channel table** per period: spend, clicks, internal consented sessions (with an opt-in ratio vs clicks), starts, requests, confirmed, paid revenue, cost per request, ROAS on paid revenue.
- **Display rules:** every cell shows "≥" or "—" when any source in it is not complete. No rate is computed from a lower bound.
- **Organic block:** GSC clicks, impressions and position trend by page group, next to the internal organic sessions and requests.
- **GBP block:** calls, directions and website clicks by week.
- **Freshness strip:** last import per source and its coverage status.

## Milestones

| # | Scope | Exit criteria |
|---|---|---|
| 3.1 | Source store schema, upload admin action, Ads CSV parser, Ads daily rows, channel table with spend and clicks next to Phase 2 funnel | A re-uploaded file changes nothing (idempotent); totals equal the CSV; p95 < 2 s |
| 3.2 | GSC and GA4 CSV parsers, organic block, GA4 cross-check | Row totals reconcile with the exports; QA filter decision recorded |
| 3.3 | GBP CSV parser and block | Same |
| 3.4 | Ledger join: requests, confirmed, paid revenue by channel; cost per request; ROAS | Revenue equals the ledger for the period; lower bounds shown wherever a source is partial |
| 3.5 (optional) | API pulls (scheduled, daily) replacing uploads, per source, behind per-source flags | Owner approves credentials; a failed pull marks the day `partial`, never zero |

## Tests (each milestone)

- Parser fixtures: real export layouts, with locale, number format and timezone variations.
- Idempotent re-import, and a partial or missing day labelled correctly.
- No PII stored: query text beyond the top N is grouped, and no user identifiers are kept.
- Join correctness against hand-computed fixtures.
- Latency with 13 months of daily rows under 2 s.

## Risks

- Ads API developer-token approval can take time, so 3a (uploads) avoids blocking.
- GBP API access needs a separate approval.
- Platform numbers never match internal ones exactly (consent, time zone, attribution windows). The panel labels each source and never forces agreement.
- Manual uploads depend on discipline; the freshness strip makes a missing week visible.
