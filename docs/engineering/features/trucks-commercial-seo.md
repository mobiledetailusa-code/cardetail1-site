# Feature map: commercial truck SEO (/trucks-detailing)

State: implemented (PR #503, draft). Not merged or deployed; release waits for the end of F2 monitoring.

| Section | Content |
|---|---|
| Entry points | `trucks-detailing.html`; commercial line in the county hub local guide (`scripts/apply-hub-local-content.mjs`: Bergen, Hudson, Essex, Passaic); contextual link in `fleet-services.html` |
| Dependencies | Prices shown come from `netlify/lib/booking-price-catalog.js` (`PRICING.trucks.tiers`). The page does not read them at runtime. `tests/trucks-commercial-seo.test.js` fails if the copy drifts from the catalog |
| Data ownership | Static HTML only. No store, function, flag, booking, consent or schema change |
| Parameters | Title `Mobile Truck Detailing for Semi Trucks \| North Jersey` (52 chars), because commercial yards come from Bergen, Hudson and Essex (the Kenworth booking was in Newark, about 22 mi). The meta description (150 chars) keeps "based in Bergen County, NJ" and the hero names Bergen, Hudson and Essex. H1 `Mobile Truck Detailing for Semi Trucks at Your Yard or Lot`. Canonical, URL, JSON-LD (Service/Offer/BreadcrumbList) and sitemap entry unchanged |
| Flags | None |
| Business rules | Public identity: Bergen County, NJ service-area business (#427). No single-town base. Package cards show day cab and sleeper cab prices for each package; the catalog is unchanged |
| Tests | `tests/trucks-commercial-seo.test.js`, `tests/trucks-page-identity.test.js`, `tests/specialty-service-pages.test.js`, `tests/hub-local-content.test.js` (isolation preload per `AGENTS.md`) |
| Failure handling | n/a (static) |
| Known limitations | The search sample is very small (53 impressions in 3 months), so the page overlap is not treated as cannibalization (see below). Bergen hub FAQ and Hudson intro now say distance estimates start from Palisades Park (the Census 07650 reference point the generator uses) instead of calling it a base. The 46 municipal pages (`scripts/generate-municipal-pages.mjs`) still say "our Palisades Park base"; that change belongs in its own PR. JSON-LD `areaServed` stays "Bergen County" (schema preserved) |
| Next steps | 1) Release after F2 monitoring. 2) Compare at +30/+60/+90 days after the deploy, using the baseline below and the same GSC filters. 3) Case study only after the real job is done and the customer authorizes it (below) |

## Search Console baseline (Web, read 2026-12-20, data through 2026-12-19)

| Scope | Period | Clicks | Impressions | CTR | Avg position |
|---|---|---|---|---|---|
| Page `https://cardetail1.com/trucks-detailing` | last 28 days | 1 | 30 | 3.3% | 8.4 |
| Same page | last 3 months (Sep 20–Dec 19) | 1 | 53 | 1.9% | 7.5 |
| Same page | 16 months | 1 (2026-12-19, the only click ever) | 53 | — | — |
| Queries containing `truck`, all pages | last 3 months | 0 | 73 | 0% | 12.9 |

Pages shown for queries containing `truck` (3 months, impressions / avg position): `/ny-metro-hub` 36 / 11.2, `/jersey-city-mobile-detailing` 13 / 14.6, `/secaucus-mobile-detailing` 7 / 6.7, `/trucks-detailing` 6 / 10.5, `/fleet-services` 5 / 34.2, other hubs 1–2 each.
Top `truck` queries: `truck detailing` 37, `truck detailing near me` 6, then about 20 queries with 1–2 impressions each. Queries for this page: `semi truck` 2 (pos 2.0), `mobile semi truck detailing` (3.0), `semi truck detailing near me` (5.0), `semi truck detailing` (22.0), `semi truck detail` (29.0).

Overlap read: the hubs and town pages that appear embed the full booking catalog (truck and sleeper cab categories, model lists), and `truck detailing` is ambiguous between pickups (car category) and semis. With 0 clicks and 1–37 impressions per row, this is not evidence of cannibalization. Recheck at +60/+90 days. Act only if `truck detailing` stays on hubs with impressions above roughly 100.

Checkpoints (filters: Web, the page as an exact URL; then query contains `truck` with breakdown by page): D+30, D+60, D+90 after the production deploy of #503. Record the same rows here.

## Case study slot

`trucks-detailing.html` has an HTML comment `TRUCK CASE STUDY SLOT` just above the final CTA. It renders nothing. To fill it, all of the following must be true:
1. The job is completed (job status completed in QuickOps).
2. The customer has authorized, in writing, the use of photos and the vehicle description. Store that authorization with the booking record, never in the repo.
3. Content: vehicle (year/make/cab type), package and add-ons chosen, what was done, real before/after photos, and the town at most. No name, plate, VIN, company, exact address or phone.
4. Never placeholder, stock or invented results. No Review/AggregateRating schema for it.
