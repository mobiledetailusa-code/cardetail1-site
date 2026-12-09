# Municipal landing pages: registry and wave 1 (2026-12-09)

Base: master `2a611118` (production deploy `6b18b9c3`). Scope: a maintainable geographic page architecture, plus a first batch of 11 town pages in Bergen, Hudson, Passaic and Essex. Nothing here changes booking policy, pricing, the travel fee, capacity, auto-confirmation, consent or Ads.

## 1. Architecture

| Piece | Role |
|---|---|
| `data/geo/municipal-registry.json` | **The geographic publishing registry.** It has one entry per municipal URL or plan: key, name, county, state, primary ZIP, path, template (`municipal` or `legacy-clone`), status (`published` / `candidate` / `deferred`), wave, and a reason for every deferral. It holds no prices, fees, coordinates or distances; a test enforces this. |
| `data/geo/municipal-pages.json` | The reviewed copy for each published `municipal` page. Prices, package names, durations and distances appear only as `{{tokens}}`. |
| `scripts/generate-municipal-pages.mjs` | Renders every published `municipal` entry (it replaces `generate-bergen-city-pages.mjs`). |
| `scripts/apply-hub-local-content.mjs` | The county hubs. A town in a hub guide now links to its page whenever the registry lists one. |
| `scripts/geo-inventory.mjs` | Writes `docs/seo/geo-inventory-2026-12-09.csv`, the full 75-mile inventory, with a `--check` mode. |
| `tests/geo-registry.test.js` | Keeps files, sitemap, `.html` redirects, `llms.txt`, the attribution `LANDING_PATHS`, hubs, schema and generators in sync with the registry. It fails on any orphan or duplicate `*-mobile-detailing` page. |

How `generate-municipal-pages.mjs` gets its data:
- **Prices** come from `netlify/lib/booking-price-catalog.js`. The homepage mirror must agree.
- **Names and durations** come from `index.html` PRICING.
- **Distances** are the straight line from the Palisades Park Census point × `ROAD_FACTOR`, as on the hubs.
- **`geo.position`** is the Census ZCTA point from `travel-fee.js`.

**Exclusion guard.** A page only renders if its ZIP is Census-verified and resolves to the no-fee zone with no bridge surcharge. Anything else aborts the build, so a town with unresolved pricing or coverage cannot be published by mistake.

**Shared components reused**
- Specialty-page CSS, booking entry (`/?book=cars&zip=…`, the same flow #461 fixed), consent, revenue-events and attribution scripts.
- The Google review quotes from `customer-reviews.js`.
- #457 self-hosted fonts (`SELF_HOSTED_FONTS` from `apply-mobile-perf.cjs`). The 11 existing Bergen pages also lose the render-blocking Google Fonts stylesheet.

**What changed on the 11 existing pages**
- Fonts.
- `geo.position` now uses the Census point.
- `areaServed.containedInPlace` (the county).
- Distance in the trust strip.
- Hero copy: "where your car is parked" instead of "your driveway".
- The nearby heading.
- The footer town column now lists towns from the page's own county.

## 2. Inventory (75 mi straight line from Palisades Park)

691 municipality names (booking-table labels, plus Jersey City, Bayonne, Bloomfield, Nutley, Newark, Livingston and Trenton, which that table lacks). 853 ZIPs inside 75 mi have no town name in the booking table and are counted on the last line of the CSV.

| Ring | Municipalities | Published | Candidate | Deferred | Excluded (unresolved point or pricing) | Inventory only |
|---|---|---|---|---|---|---|
| 0–25 mi | 327 | 23 | 27 | 4 | 0 | 273 |
| 25–50 mi | 210 | 0 | 1 | 0 | 21 | 188 |
| 50–75 mi (optional extension) | 154 | 1 (Trenton, legacy) | 0 | 0 | 89 | 64 |

By state: NJ 212, NY 380, CT 45, PA 54.
- **Excluded** means at least one ZIP has the reconciliation status `excluded_commercial_decision` (the 416 ZIPs whose fee would change with the Census point, still awaiting an owner decision), or the town has no Census-verified point.
- No page can be built for an excluded town until that decision is made.

## 3. Wave 1 (implemented)

**Selection rule.** The P1 rows of `municipal-expansion-plan-2026-12-08.csv` in the four priority counties, where P1 means Search Console demand or a ZCTA population of at least 50,000. All have a Census-verified point, no mileage fee and no surcharge.

**Not used as criteria:** previous jobs, local reviews and auto-confirm eligibility.

| Page | County | ZIP | Est. road mi | GSC town impressions (90 d to 6 Dec) | Local angle |
|---|---|---|---|---|---|
| `/north-bergen-mobile-detailing` | Hudson | 07047 | 5 | 0 | Boulevard East garages, Bergenline streets, Tonnelle lots |
| `/west-new-york-mobile-detailing` | Hudson | 07093 | 5 | 0 | High-rises, Port Imperial, Guttenberg shares the ZIP |
| `/union-city-mobile-detailing` | Hudson | 07087 | 7 | 0 | Density; where an Interior Detail is the practical choice |
| `/hoboken-mobile-detailing` | Hudson | 07030 | 9 | 7 | Permit parking, building garages, COI requests |
| `/jersey-city-mobile-detailing` | Hudson | 07306 (+07302/04/05/07/10/11) | 11–12 | 11 | Neighborhood-by-neighborhood parking |
| `/bayonne-mobile-detailing` | Hudson | 07002 | 18 | 0 | Driveways, two-family homes, Route 440 |
| `/passaic-mobile-detailing` | Passaic | 07055 | 9 | 0 | Passaic Park vs downtown, family vans, durations |
| `/clifton-mobile-detailing` | Passaic | 07011–07014 | 10 | 5 | Four ZIPs, driveways, Route 3/46 work lots |
| `/wayne-mobile-detailing` | Passaic | 07470 | 18 | 13 | Lake communities, boats page, work lots |
| `/bloomfield-mobile-detailing` | Essex | 07003 | 13 | 0 | Center apartments vs driveways, Glen Ridge and Belleville |
| `/alpine-mobile-detailing` | Bergen | 07620 | 12 | 51 | Gated estates, multi-vehicle, Signature Restoration and ceramic |

**What each page carries**
- About 300–360 words of local copy and 4 FAQs.
- Three package cards with catalog prices.
- A ZIP-prefilled booking entry.
- Breadcrumb Home → county hub → town.
- JSON-LD: the business entity, a `Service` with `areaServed` City + county, `FAQPage` and `BreadcrumbList`.
- Nearby-town and county-hub links.

The hubs link down: Hudson (6 towns), Passaic (3), Essex (Bloomfield) and Bergen (Alpine in the directory and the Northern Valley line).

**Synced**
- `sitemap.xml` (52 URLs).
- `netlify.toml` `.html` → clean 301s.
- `llms.txt`.
- `LANDING_PATHS` in `netlify/lib/ad-attribution.js`, so internal attribution records these landings.
- `municipal-expansion-plan` CSV (`hasPage`).

## 4. Deferred or not in this wave

| Town / group | Status | Reason |
|---|---|---|
| Hempstead NY | deferred | ZIP3 115 prices at $0 with no bridge surcharge; the owner must confirm first. |
| Manhattan UWS, Riverdale | deferred | NYC: $35 cross-Hudson surcharge and manual confirmation only; outside the wave-1 counties. |
| Yonkers | deferred | NY is manual confirmation only (the geography policy is NJ-only); outside the wave-1 counties. |
| 28 towns in the 4 counties (Cliffside Park, Leonia, Ridgefield, Secaucus, Weehawken, Kearny, Paterson, Montclair, Nutley, West Orange, Livingston, …) | candidate, wave 2 | P2 in the plan. Eligible; built after wave 1 is measured. |
| 110 towns | excluded | Unresolved ZIP point or pricing (see §2). |

## 5. Measurable targets

**Baseline** (Search Console, 7 Sep–6 Dec 2026): queries naming the 11 towns had 87 impressions in total, from Alpine 51, Wayne 13, Jersey City 11, Hoboken 7 and Clifton 5. None of these towns had a page.

| # | Target | Measure | Deadline |
|---|---|---|---|
| 1 | 11/11 wave-1 URLs indexed | GSC Pages report or URL Inspection | release + 4 weeks |
| 2 | Town-name query impressions ≥ 350 per 90 days (4× baseline) | GSC, queries containing the 11 town names | 31 Mar 2027 |
| 3 | ≥ 6 of 11 pages with average position ≤ 20 on their top town query | GSC, filtered by page | 31 Mar 2027 |
| 4 | ≥ 10 organic clicks to wave-1 pages | GSC, filtered by page | 31 Mar 2027 |
| 5 | ≥ 3 booking requests whose first landing is a wave-1 page | internal attribution report (CAPTURE + REPORT on) | 31 Mar 2027 |
| 6 | No hub regression: Hudson, Passaic and Essex hub impressions not down more than 15% vs the 90 days before release | GSC, filtered by page | 15 Feb and 31 Mar 2027 |

Checkpoints: release + 4 weeks, 15 Feb 2027, 31 Mar 2027 (the same as #460). Wave 2 is decided at the 15 Feb checkpoint.

## 6. Commands

```
node scripts/generate-municipal-pages.mjs [--check]
node scripts/apply-hub-local-content.mjs [--check]
node scripts/geo-inventory.mjs [--check]
node scripts/plan-municipal-expansion.mjs [--check]
node --test tests/geo-registry.test.js
```

To add a town:
1. Set its registry entry to `published`.
2. Add its copy to `municipal-pages.json`.
3. Run the generators.
4. Add the URL to the sitemap, `netlify.toml`, `llms.txt` and `LANDING_PATHS`. The registry test lists anything missing.
