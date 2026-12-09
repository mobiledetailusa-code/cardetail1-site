# County hubs: organic SEO pass (2026-12-08)

Base: master `c0aa59cd`. Scope: Hudson, Bergen, Morris, then Essex and Passaic. No new city pages, and no changes to pricing, booking, capacity, attribution or auto-confirmation.

## 1. What Search Console shows (7 Sep–6 Dec 2026, read 8 Dec)

Whole site: 48 clicks, 8.24K impressions, CTR 0.6%, average position 17. The 838 listed queries account for 5,367 impressions; the rest are anonymized.

| Page (incl. `.html` twin) | Impr. | Clicks | Pos. | Top queries (impr. / pos.) |
|---|---|---|---|---|
| Morris hub | 357 | 0 | 9.8 | generic "mobile detailing" 28/10.9, "car detailing" 23/8.0, "mobile car detailer" 19/8.8 |
| Essex hub | 326 | 0 | 12.8–15.0 | "car detailing essex county" 65/12.3, "mobile detailing essex county" 36/12.2 |
| Bergen hub | 316 | 0 | 22.2–29.7 | "mobile detailing bergen county" 110/40.5 |
| Passaic hub | 277 | 0 | 10.7–15.0 | "car/auto detailing passaic county" 23+23 / 12–14 |
| Hudson hub | 209 | 2 | 12.1–12.4 | "car detailing hudson county" 22/14.5, "car detailing hoboken" 7/15.1 (1 click) |

Impressions by place name: Hackensack 99, Newark 90, Paramus 62, Alpine 51, Wayne 13, Jersey City 11, Teaneck 9, Hoboken 7. Most demand is "near me" (207 queries, 1,075 impressions, position 12.8): the town is implicit, not typed.

### Homepage / Bergen hub overlap: checked at query level, not harmful

For the exact query "mobile detailing bergen county", the homepage gets 153 impressions at position 19.2 and the hub 110 at about 40.

Daily data shows how the two pages relate:
- The hub appeared on 66 of the homepage's 82 days.
- The hub never appeared without the homepage (0 days).
- The homepage's monthly position held steady at 18.7, 18.9, 19.1 and 21.0 from September to December.

Google is showing both URLs, not swapping one for the other, so this is co-ranking, not cannibalization. The homepage does average 20.5 on days both pages show versus 17.1 alone, but the "alone" days are mostly September, before the hub was indexed, and the daily volumes are 1–4 impressions. That is not evidence of harm.

The hub ranks low because its copy was a near-copy of the homepage, so the fix is to make it more useful, not to de-target it. The hub keeps its commercial title.

Hudson, Essex and Passaic show no page-vs-page overlap. Their impressions are only split between `/x-county-hub` and `/x-county-hub.html`, and those `.html` URLs already 301 to the clean URL (netlify.toml).

### Bergen and the active Google Ads campaign

CD1-P2-Bergen-Search (24612567835) is read-only here.
- Final URL: `https://cardetail1.com/bergen-county-hub`.
- Headlines include "Mobile Car Detailing Bergen", "Car Detailing in Bergen County" and "Interior Detail From $200".
- Description: towns such as Teaneck, Englewood and Ridgewood.
- 39 impressions and 1 click to date.

The hub's title, description, H1, prices, ZIP entry and town links stay aligned with that ad. The title and description are unchanged from master.

### Morris: 357 impressions, 0 clicks

- **Timing:** the page is new. It had 19 impressions on 1–15 Nov, 222 on 16–30 Nov and 116 on 1–6 Dec. All are US, at a steady position of 9.3–9.9 (desktop 202, mobile 89).
- **Queries:** generic "mobile detailing", "car detailing" and "mobile car detailer near me", including typos. These are local-intent searches where the map pack and ads sit above organic result #10. Only 12 impressions name Morris County.
- **SERP snippet** (checked with `site:` on 8 Dec):
  - It shows the title "Mobile Car Detailing in Morris County".
  - The description shows correct prices, so the snippet is not broken.
- **Is 0 clicks surprising?** At about 1% CTR for organic position 10 on local queries, 357 impressions would give about 3 clicks. Zero is within normal variation for a five-week-old page.
- **Changes in this PR:**
  - The title adds "NJ" and the starting price ("From $200"), which is the most visible differentiator at position 10.
  - The description leads with the five towns and both prices.
  - The page's own copy, FAQ and breadcrumbs were already unique (Jaccard 0.05 against the homepage), so the body is unchanged.
  - Its hours were corrected to Mon–Sat in #458.

## 2. Changes in this PR

| Page | Change |
|---|---|
| Bergen hub | Stays the commercial county landing page: title and description unchanged; municipal directory (11 town pages + 4 regions) kept. Adds a 3-question FAQ (towns without a page, such as Alpine; estimated distances; how to book from this page) as visible text and FAQPage JSON-LD. |
| Hudson hub | Local guide: how people park there (street, building garage, shared lot), what to tell us, towns in 4 areas with estimated road miles, 3-question FAQ, FAQPage + BreadcrumbList. New description with prices. Title unchanged (it is the Hudson Ads final URL). |
| Essex hub | Title aimed at "car detailing essex county". Local guide (driveway towns vs. multi-family streets, visits at work), link to the Newark page, FAQ + breadcrumbs. PR #457 performance scripts applied. |
| Passaic hub | Title "Car Detailing in Passaic County, NJ \| Clifton, Wayne, Paterson". Fixes the old description that listed Franklin Lakes (a Bergen town). Local guide south to north, FAQ + breadcrumbs. PR #457 performance scripts applied. |
| Morris hub | Title and description only (see above). |
| Newark page | Links up to the Essex hub. |

All copy is generated by `scripts/apply-hub-local-content.mjs`; tests run its `--check`.
- Every distance is computed from the Palisades Park Census point × the estimator's 1.25 road factor.
- The script refuses any town whose ZIP is unverified or is not $0 in `travel-fee.js`.
- No job counts, ratings or "we served this town" claims.

## 3. Before / after (`node scripts/seo-hub-audit.mjs [--ref c0aa59cd]`)

| Hub | Visible words | Similarity to closest hub (Jaccard) | Text shared with home/hubs | FAQ / breadcrumbs |
|---|---|---|---|---|
| Bergen | 1,707 → 1,858 | 0.811 → 0.641 | 84.4% → 80.8% | 0 → 3 / — ¹ |
| Hudson | 1,497 → 1,937 | 0.856 → 0.651 | 96.5% → 80.8% | 0 → 3 / yes |
| Essex | 1,414 → 1,798 | 0.935 → 0.679 | 96.6% → 80.4% | 0 → 3 / yes |
| Passaic | 1,414 → 1,780 | 0.935 → 0.679 | 96.6% → 83.8% | 0 → 3 / yes |
| Morris | 641 → 641 | 0.032 → 0.038 | 19.2% → 24.3% | 3 / yes |

¹ `tests/city-self-review-schema.test.js` pins the Bergen local template without breadcrumbs.

Most of the remaining shared text is the before/after gallery captions (about 790 words) that every clone carries from the homepage.

Performance (PR #457 scripts on Essex and Passaic):

| Page | Synchronous scripts in `<head>` | Google Fonts CSS | Photo bytes at phone width (~400w) |
|---|---|---|---|
| Essex / Passaic, before | 11 | yes | 12.0 MB |
| Essex / Passaic, after | 0 | no (self-hosted) | 2.3 MB (same as Hudson/Bergen) |

## 4. Targets (Search Console, page filter, 90-day window)

Baseline: 7 Sep–6 Dec 2026. Checkpoints after deploy: +4 weeks (indexing), 15 Feb and 31 Mar 2027. Winter is the low season, so position and CTR are the primary measures and impressions are secondary.

| Metric | Baseline | Target by 31 Mar 2027 |
|---|---|---|
| Clicks, 5 county hubs combined | 2 | ≥ 15 |
| Morris hub CTR | 0% on 357 impr. at 9.8 | ≥ 1.5% |
| "car detailing essex county" position | 12.3 | ≤ 8 |
| Passaic county queries position | 11–14 | ≤ 8 |
| Hudson county queries position | 12.7–15.3 | ≤ 10; Hoboken/Jersey City queries landing on the hub |
| Bergen hub, "mobile detailing bergen county" | 40.5 | ≤ 20 |
| Homepage, same query (guardrail) | 19.2 | not worse than 21 |
| `.html` duplicates in GSC | 5 hubs | no new impressions |

## 5. Municipal-page expansion plan (no pages created)

The plan is `docs/seo/municipal-expansion-plan-2026-12-08.csv`, generated by `scripts/plan-municipal-expansion.mjs`. It covers 84 municipalities; distances are estimated road miles from Palisades Park.

**Objective:** organic coverage of the 50-mile service area, with an optional 75-mile extension.

**What decides a page:**
- A Census-verified ZIP point, so distance and fee copy is true.
- Search demand (GSC) or population.
- Enough verifiable local substance for a page that is useful, not a name swap: distance, fee, parking and access, which nearby pages to use.

Booking history, review counts and auto-confirm eligibility are **not** prerequisites. The `pricingNote` column says what the page must disclose (no mileage fee / travel fee / $35 bridge surcharge).

| Phase | Municipalities | P1 (demand or ZCTA ≥ 50k), in order of distance |
|---|---|---|
| Phase 1, 0–25 mi | 44 | North Bergen, West New York, Union City, Hoboken, Passaic, Clifton, Jersey City, Alpine, Bloomfield, Bayonne, Wayne; NY: Manhattan UWS ($35 bridge), Yonkers |
| Phase 2, 25–50 mi | 17 | New Brunswick, Hempstead; then Parsippany, Morristown, Summit, Westfield, Edison, Stamford, … (county hubs Morris/Union already exist) |
| Optional extension, 50–75 mi | 7 | Freehold, Danbury (travel fee $5–$30 must be stated) |
| Verify ZIP point first | 3 | Asbury Park, Middletown NY, Toms River |
| Existing pages to improve | 13 | Hackensack (99 impr. at 32.6), Newark (90 at 34.4), Paramus (62 at 18.8), Teaneck, Palisades Park, Fort Lee, … |

Hempstead (Long Island) prices at $0 with no bridge surcharge because ZIP3 115 is not in the cross-Hudson list. A page there should not be written until the owner confirms that pricing.
