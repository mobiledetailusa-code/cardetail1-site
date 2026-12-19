# Page differentiation brief (December 2026)

Measured with `node scripts/audit-page-similarity.mjs` (read-only; visible text without head, nav, footer, scripts; overlap = shared 5-word shingles ÷ shingles of the smaller page).

## Findings

| Group | Pages | Mean overlap | Max overlap |
|---|---|---|---|
| County hubs | 8 | 31% | **89%** (Hudson ~ Passaic, Passaic ~ Essex) |
| Municipal pages | 43 | 46% | 69% |

The Bergen, Hudson, Essex and Passaic hubs overlap 85–89% with each other. Most of the shared text is the booking and package widget (one block of ~960 words, functional, must stay). The local text unique to each hub is small:

| Hub | Visible words | Unique vs other 3 hubs |
|---|---|---|
| Bergen | 3,024 | 333 |
| Hudson | 3,054 | 290 |
| Essex | 2,937 | 274 |
| Passaic | 2,919 | 212 |

Hudson municipal pages, unique words against the other Hudson towns: Jersey City 166, Bayonne 175, West New York 174, Hoboken 193, North Bergen 195, Union City 205, Secaucus 258, Weehawken 286, Kearny 290.

## Existing real material (inventory, `--photos`)

- `assets/before-after/` holds 13 real before/after sets, identified by vehicle and service, not by town: defender-exterior, defender-interior, gator-interior, gmc-exterior, mini-front, mini-rear, mini-side, pet-hair-interior, ram-interior, subaru-exterior, vienna-rv-front, vienna-rv-roof, volvo-exterior.
- 12 of them appear on the same 13 pages (hubs, home, fleet and multi-vehicle). That repetition adds to the hub overlap.
- `ram-interior` is on no page.
- None of the 43 municipal pages shows a before/after photo.
- No published review names a town: the only review location is "NJ Area".

**What can be reused without inventing anything:**
- Give each county hub its own subset of the real sets, and the home a different one, instead of the same 12 everywhere.
- Captions describe only the vehicle and the service shown (for example "pet-hair interior, before and after"), never a town or a customer.
- Municipal pages can show 1–2 real sets that match the services each page already describes (pet hair, interior, full), with the same caption rule.
- Town-specific facts (job counts, streets, buildings, "recently in X") stay out until the owner supplies them (see below).

## Rules for new copy

- Only facts the owner can confirm, plus data already in the repository: package names and prices through `{{tokens}}`, fee zones from `netlify/lib`, ZIPs from `data/geo/municipal-registry.json`, published reviews from `assets/customer-reviews.js`.
- No invented job counts, neighborhoods served, response times or claims such as "top rated".
- Do not touch the booking widget, prices, consent, tracking, canonicals, sitemap or JSON-LD.
- Town pages: edit `data/geo/municipal-pages.json`, then run `node scripts/generate-municipal-pages.mjs`. Hubs: edit the HTML, then rerun the audit.

## Owner inputs needed (real work)

For each priority page, any of the following:

1. 2–4 photos of real jobs in that town or county, with vehicle type and service (interior, full or exterior). Faces and plates removed.
2. Typical parking setup really seen there: driveway, building garage, street or lot, and any building rules met.
3. Most requested service there (interior, pet hair, odor, full, ceramic) from memory or the booking history. Shown as a qualitative statement, never as a count.
4. A published review from a customer in that town, if one exists (already public on Google).

## Priority order

1. **Hubs: Hudson, Essex, Passaic.** Target ≥600 unique words each: local parking and building realities, the towns linked with a sentence each, real job photos, county FAQ.
2. **Jersey City, Bayonne, West New York, Hoboken.** Target ≥300 unique words: neighborhoods or parking types truly served, one real job example each.
3. Union City, North Bergen. After 1–2.

## Tool

```sh
node scripts/audit-page-similarity.mjs                      # summary + top pairs
node scripts/audit-page-similarity.mjs --unique --photos    # unique words per page, photo inventory
node scripts/audit-page-similarity.mjs --max-hub 0.75 --max-municipal 0.55   # exit 1 above the limits
```

It is read-only and writes nothing. Unique words are counted against the other hubs, or against the other towns in the same county. Not wired into CI yet: today both limits fail by design. Turn the limits into a CI gate only after the differentiation lands.

## Acceptance

- `node scripts/audit-page-similarity.mjs` shows hub max overlap below 75% and Hudson town overlap below 55%. The booking widget stays shared.
- `node scripts/generate-municipal-pages.mjs --check` is clean, and the geo and hub tests pass.
