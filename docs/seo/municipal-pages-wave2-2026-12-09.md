# Municipal pages, wave 2 (2026-12-09)

Second batch of town landing pages from the geographic publishing registry
(`data/geo/municipal-registry.json`). Master `c828b3b4`, production deploy `6b18cc1d`.
All 28 wave-1 candidates were evaluated: **21 published, 7 deferred**. No price, travel-fee,
geography-enforcement, booking-flow or Ads change.

## What changed in the architecture

| Piece | Change |
|---|---|
| `scripts/lib/municipal-coverage.cjs` (new) | Publication rule per town: every residential ZIP in `zips` must be inside the route, Census-verified and not held for an owner pricing decision (`excluded_commercial_decision` / `excluded_rounding_flip`). Verified travel fees and bridge surcharges are **allowed** and disclosed per ZIP from `travel-fee.resolveTravelForZip` (the same function the booking form and submit-booking use). Copy that says "no travel/mileage fee" aborts generation if any ZIP is charged. |
| Registry | Every entry has an explicit `kind`: `municipality` or `region` (Westchester); counties carry `kind: county`. Published and candidate municipalities list `zips` (Census ZCTAs carrying the town's postal name) and `postalOnlyZips` (PO-box / unique ZIPs with no ZCTA: never priced, located or used as a page ZIP). |
| Generator | Uses the coverage module; trust strip shows "Serving ZIP · about N road mi · <fee>"; packages section has a per-ZIP travel line (`.city-travel`) and names PO-box ZIPs; FAQ questions now resolve tokens. |
| `ZIP_CITIES` (10 booking-form copies) | Added postal names from the pinned ZIP source used by `scripts/build-zip-coords.mjs` (midwire/free_zipcode_data@659910544c): Jersey City (07302–07311 incl. PO 07303/07308), Bayonne 07002, Bloomfield 07003, Nutley 07110, Livingston 07039, Newark (07101–07108, 07112, 07114), Trenton 08608. 07109 is Belleville in that source and stays unlabelled. Labels only; prices and zones are unchanged. |
| Copy fix | Paramus, Teaneck, Ridgewood said Premium Full Detail adds "sealant"; the catalog finish is hand-applied premium paste wax. A test now rejects sealant in any Premium Full Detail sentence. |
| Tests | `tests/helpers/municipal-pages.js` reads the generated-page list from the registry, so page-list tests cover later waves without edits. |

Postal-only ZIPs now recorded: Paramus 07653; Hackensack 07602; Ridgewood 07451; Mahwah 07495;
Newark 07101; Jersey City 07303, 07308; Wayne 07474.

## Implemented (21)

Road miles are estimates from the Palisades Park Census point (straight line × `ROAD_FACTOR`).
Population is the 2020 ZCTA total of the town's ZIPs. Search Console impressions for every one
of these towns were **0** in the 2026-12-08 baseline.

| Town | County | ZIPs | PO-box ZIPs | Road mi | ZCTA pop. | Travel fee | URL |
|---|---|---|---|---|---|---|---|
| Cliffside Park | Bergen | 07010 | — | 2 | 25,721 | $0 (all ZIPs) | `/cliffside-park-mobile-detailing` |
| Ridgefield | Bergen | 07657 | — | 2 | 11,473 | $0 (all ZIPs) | `/ridgefield-mobile-detailing` |
| Lodi | Bergen | 07644 | — | 6 | 26,206 | $0 (all ZIPs) | `/lodi-mobile-detailing` |
| Bergenfield | Bergen | 07621 | — | 7 | 28,321 | $0 (all ZIPs) | `/bergenfield-mobile-detailing` |
| River Edge | Bergen | 07661 | — | 7 | 12,049 | $0 (all ZIPs) | `/river-edge-mobile-detailing` |
| Rutherford | Bergen | 07070 | — | 7 | 18,834 | $0 (all ZIPs) | `/rutherford-mobile-detailing` |
| Lyndhurst | Bergen | 07071 | — | 9 | 22,519 | $0 (all ZIPs) | `/lyndhurst-mobile-detailing` |
| Fair Lawn | Bergen | 07410 | — | 11 | 34,927 | $0 (all ZIPs) | `/fair-lawn-mobile-detailing` |
| Glen Rock | Bergen | 07452 | — | 13 | 12,133 | $0 (all ZIPs) | `/glen-rock-mobile-detailing` |
| Westwood | Bergen | 07675 | — | 14 | 27,079 | $0 (all ZIPs) | `/westwood-mobile-detailing` |
| Wyckoff | Bergen | 07481 | — | 17 | 16,602 | $0 (all ZIPs) | `/wyckoff-mobile-detailing` |
| Ramsey | Bergen | 07446 | — | 21 | 14,812 | $0 (all ZIPs) | `/ramsey-mobile-detailing` |
| Secaucus | Hudson | 07094 | — | 7 | 22,181 | $0 (all ZIPs) | `/secaucus-mobile-detailing` |
| Weehawken | Hudson | 07086 | — | 7 | 17,197 | $0 (all ZIPs) | `/weehawken-mobile-detailing` |
| Kearny | Hudson | 07032 | — | 12 | 41,999 | $0 (all ZIPs) | `/kearny-mobile-detailing` |
| Paterson | Passaic | 07501, 07502, 07503, 07504, 07505, 07513, 07514 | — | 13 | 122,226 | $0 (all ZIPs) | `/paterson-mobile-detailing` |
| Little Falls | Passaic | 07424 | — | 14 | 26,776 | $0 (all ZIPs) | `/little-falls-mobile-detailing` |
| Nutley | Essex | 07110 | — | 11 | 30,149 | $0 (all ZIPs) | `/nutley-mobile-detailing` |
| Montclair | Essex | 07042, 07043 | — | 15 | 41,603 | $0 (all ZIPs) | `/montclair-mobile-detailing` |
| West Orange | Essex | 07052 | — | 18 | 48,867 | $0 (all ZIPs) | `/west-orange-mobile-detailing` |
| Livingston | Essex | 07039 | — | 22 | 31,325 | $0 (all ZIPs) | `/livingston-mobile-detailing` |

Each page has 300–325 words of local copy (4 FAQs plus five paragraphs on parking and housing, driving
conditions, package fit, preparation and booking). The highest five-word-shingle overlap of
any wave-2 page with any other town page is 36%, almost all of it the shared booking paragraph.

## Deferred

| Town | County | ZIP | Reason |
|---|---|---|---|
| Leonia | Bergen | 07605 | Thin differentiation: ZIP 07605 (pop. 9.3k) lies between the published Fort Lee, Palisades Park and Englewood pages, which already cover it with the same practical guidance; no Search Console demand (2026-12-09 review). |
| Englewood Cliffs | Bergen | 07632 | Thin differentiation: ZIP 07632 (pop. 5.3k) is covered by the published Englewood, Fort Lee and Tenafly pages; no Search Console demand (2026-12-09 review). |
| Cresskill | Bergen | 07626 | Thin differentiation: ZIP 07626 (pop. 9.2k) sits between the published Tenafly and Alpine pages; no Search Console demand (2026-12-09 review). |
| Oradell | Bergen | 07649 | Thin differentiation: ZIP 07649 (pop. 8.2k) is covered by the River Edge and Paramus pages; no Search Console demand (2026-12-09 review). |
| Closter | Bergen | 07624 | Thin differentiation: ZIP 07624 (pop. 8.6k) is covered by the published Tenafly and Alpine pages; no Search Console demand (2026-12-09 review). |
| West Milford | Passaic | 07480 | Commercial viability: about 32 road miles each way with no travel fee; route economics need an owner decision before a landing page invites demand there (2026-12-09 review). |
| Millburn | Essex | 07041 | Thin differentiation: ZIP 07041 (pop. 7.6k); Short Hills (07078) is a separate postal name and needs its own review before one page could cover both (2026-12-09 review). |

Still deferred from earlier reviews: Hempstead (pricing held for owner), Manhattan UWS,
Riverdale, Yonkers (outside the NJ candidates; New York copy needs its own review). The
generator can now publish a town with a verified travel fee or bridge surcharge, so those NYC entries
are no longer blocked by architecture.

## Synchronised

Sitemap 73 URLs (+21), 21 `.html` → clean 301s in `netlify.toml`, `llms.txt`,
`netlify/lib/ad-attribution.js` `LANDING_PATHS`, county hubs (Bergen grid + region lines,
Hudson/Passaic/Essex via `apply-hub-local-content.mjs`), county footers on every town page,
inventory (`docs/seo/geo-inventory-2026-12-09.csv`: 691 municipalities; 45 published,
11 deferred, 110 excluded) and the expansion plan CSV.

## Mobile validation (375 px, local static build)

All 21 new pages plus Jersey City and Paramus: 0 px horizontal overflow, one H1, no broken images,
self-hosted Bebas Neue/DM Sans loaded, no Google Fonts, booking link with the town ZIP, travel
line present. Booking form: `?zip=07306` shows "Jersey City, NJ"; typing 07002/07003/07110/07102/07039
shows Bayonne/Bloomfield/Nutley/Newark/Livingston; the typed ZIP replaces the link ZIP; 10023 still
prices $35. Screenshots: `Desktop/Cardetail1/municipal-pages-wave2-2026-12-09/screenshots/`.

## SEO targets (measured in Search Console, property cardetail1.com)

| # | Target | Baseline | Checkpoint |
|---|---|---|---|
| 1 | 21/21 wave-2 URLs indexed (Pages report / URL inspection) | 0 | release + 4 weeks |
| 2 | ≥15/21 wave-2 pages with ≥1 impression | 0 | release + 6 weeks |
| 3 | ≥150 impressions per 90 days on queries containing a wave-2 town name | 0 | 31 Mar 2027 |
| 4 | ≥8/21 pages with average position ≤30 for "<town> car detailing" style queries | — | 31 Mar 2027 |
| 5 | ≥5 organic clicks to wave-2 pages | 0 | 31 Mar 2027 |
| 6 | ≥2 booking requests whose landing path is a wave-2 page (internal attribution report) | 0 | 31 Mar 2027 |
| 7 | No wave-0/1 town page or county hub loses more than 15% of impressions vs. the 28 days before release | release-day snapshot | 15 Feb and 31 Mar 2027 |

If target 2 misses at six weeks, check indexing and internal links before writing more pages;
do not start wave 3 until target 1 is met.

## Commands

```
node scripts/generate-municipal-pages.mjs            # write pages
node scripts/apply-hub-local-content.mjs             # hub link groups
node scripts/geo-inventory.mjs && node scripts/plan-municipal-expansion.mjs
node --test tests/geo-registry.test.js               # registry, coverage, labels, sync
```
