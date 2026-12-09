#!/usr/bin/env node
/**
 * Municipal landing pages, driven by the geographic publishing registry.
 *
 *   data/geo/municipal-registry.json  which towns have a URL, are candidates or are deferred
 *   data/geo/municipal-pages.json     reviewed copy for every published "municipal" page
 *
 * Neither file holds a price, fee, distance or coordinate. Every price in the copy
 * is a {{token}} resolved here from the canonical server catalog
 * (netlify/lib/booking-price-catalog.js PRICING); package names and durations come
 * from the homepage catalog (index.html PRICING), which must agree or generation
 * aborts. {{miles}} / {{miles.ZIP}} are estimated road miles from the Palisades Park
 * Census point (straight line x travel-fee ROAD_FACTOR, as on the county hubs), and
 * geo.position is the Census point from netlify/lib/travel-fee.js. Every residential
 * ZIP of a page (registry entry.zips) must be inside the route, Census-verified and
 * not held for an owner pricing decision (scripts/lib/municipal-coverage.cjs);
 * anything else aborts, so a town with unresolved pricing or coverage cannot be
 * published by accident. Verified travel fees are allowed and disclosed per ZIP from
 * the same server function the booking form uses; copy that promises "no travel fee"
 * aborts when any ZIP is charged.
 *
 *   node scripts/generate-municipal-pages.mjs              # write pages in place
 *   node scripts/generate-municipal-pages.mjs --out <dir>  # write into another dir
 *   node scripts/generate-municipal-pages.mjs --check      # exit 1 if a page drifts
 */
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { createRequire } from 'node:module';
import { loadCanonicalBusiness } from './lib/canonical-business-entity.mjs';

const root = path.resolve(import.meta.dirname, '..');
const args = process.argv.slice(2);
const checkOnly = args.includes('--check');
const outIdx = args.indexOf('--out');
const outDir = outIdx >= 0 ? path.resolve(args[outIdx + 1]) : root;

const ORIGIN = 'https://cardetail1.com';
const PHONE = '+15513893986';
const PHONE_DISPLAY = '(551) 389-3986';
const GBP = 'https://g.page/r/CTJwfJerrQeCEAI/review';
const BUSINESS = loadCanonicalBusiness(root);
if (BUSINESS.telephone !== PHONE) throw new Error(`index.html business telephone ${BUSINESS.telephone} != ${PHONE}`);

// ── Prices: canonical server catalog (financial authority) ─────────────────
const require = createRequire(import.meta.url);
const CANON = require(path.join(root, 'netlify/lib/booking-price-catalog.js')).PRICING;
const Travel = require(path.join(root, 'netlify/lib/travel-fee.js'));
const Geo = require(path.join(root, 'netlify/lib/auto-confirm-geography.js'));
const { SELF_HOSTED_FONTS } = require(path.join(root, 'scripts/apply-mobile-perf.cjs'));
const Coverage = require(path.join(root, 'scripts/lib/municipal-coverage.cjs'));
const CANON_ADDON = Object.fromEntries(CANON.cars.addons.map((a) => [a.id, a.price]));

// ── Presentation: homepage catalog (names, durations) ──────────────────────
function loadHomepagePricing() {
  const src = fs.readFileSync(path.join(root, 'index.html'), 'utf8').replace(/\r\n/g, '\n');
  const a = src.indexOf('const CAR_INTERIOR_SERVICE_ITEMS');
  const b = src.indexOf('window.PRICING = PRICING;');
  if (a < 0 || b < a) throw new Error('index.html PRICING block not found');
  const ctx = {};
  vm.runInNewContext(`${src.slice(a, b)}\n;globalThis.__PRICING = PRICING;`, ctx);
  return ctx.__PRICING;
}
const MIRROR = loadHomepagePricing();
const PKG = Object.fromEntries(MIRROR.cars.packages.map((p) => [p.id, p]));
const MIRROR_ADDON = Object.fromEntries(MIRROR.cars.addons.map((a) => [a.id, a.price]));

function need(value, label) {
  if (value === undefined || value === null || value === '') throw new Error(`catalog value missing: ${label}`);
  return value;
}
const money = (n) => `$${n}`;
const hours = (dur) => String(dur).replace(/h$/, ' hrs');

/** Canonical value for a price token key; the mirror must agree or generation aborts. */
const usedPriceKeys = new Set();
function canonicalPrice(key) {
  const parts = key.split('.');
  let canon;
  let mirror;
  if (parts[0] === 'addon') {
    canon = CANON_ADDON[parts[1]];
    mirror = MIRROR_ADDON[parts[1]];
  } else if (parts[0] === 'fleet') {
    canon = CANON.fleet.tiers[parts[1]] && CANON.fleet.tiers[parts[1]][parts[2]];
    mirror = MIRROR.fleet.tiers[parts[1]] && MIRROR.fleet.tiers[parts[1]][parts[2]];
  } else {
    const [pkgId, tier] = parts;
    canon = CANON.cars.tiers[tier] && CANON.cars.tiers[tier][pkgId];
    mirror = MIRROR.cars.tiers[tier] && MIRROR.cars.tiers[tier][pkgId];
  }
  need(canon, `canonical ${key}`);
  if (mirror !== canon) {
    throw new Error(`price mirror drift: index.html ${key}=${mirror} but booking-price-catalog ${key}=${canon}`);
  }
  usedPriceKeys.add(key);
  return canon;
}

/**
 * {{interior.small}} → "$200", {{addon.pethair}} → "$95", {{name.refresh}} → catalog name,
 * {{dur.full}} → catalog duration ("~2.5–3 hrs"),
 * {{miles}} → estimated road miles to the page's ZIP, {{miles.07302}} → to another ZIP.
 */
function resolveTokens(text, city) {
  return text.replace(/\{\{([a-z0-9_.]+)\}\}/gi, (_m, key) => {
    if (key.startsWith('name.')) return need(PKG[key.slice(5)] && PKG[key.slice(5)].name, key);
    if (key.startsWith('dur.')) return hours(need(PKG[key.slice(4)] && PKG[key.slice(4)].dur, key));
    if (key === 'miles' || key.startsWith('miles.')) {
      if (!city) throw new Error(`{{${key}}} used outside a town page`);
      return String(roadMiles(key === 'miles' ? city.zip : key.slice(6)));
    }
    return money(canonicalPrice(key));
  });
}

const PACKAGES = [
  {
    id: 'interior',
    tag: 'Vacuum, shampoo, steam, and wipe-down for seats, carpets, and dash.',
    note: 'Sedans from {{interior.small}} · SUVs from {{interior.suv2}} · trucks from {{interior.truck}}',
  },
  {
    id: 'full',
    tag: 'Most booked — complete interior and exterior detailing with Clay Bar Paint Decontamination and Hand-Applied Premium Paste Wax for a deep, rich gloss, a smooth finish, and added paint protection.',
    note: 'Sedans from {{full.small}} · SUVs from {{full.suv2}} · 3-row from {{full.suv3}}',
    popular: true,
  },
  {
    id: 'refresh',
    tag: 'Clay bar, polish, sealant, wheels, glass, and gloss restoration — not a basic wash.',
    note: 'Premium exterior · sized by vehicle',
  },
].map((p) => ({
  ...p,
  name: need(PKG[p.id] && PKG[p.id].name, `${p.id}.name`),
  price: canonicalPrice(`${p.id}.small`),
  time: hours(need(PKG[p.id] && PKG[p.id].dur, `${p.id}.dur`)),
  note: resolveTokens(p.note),
}));

/**
 * The two Google quotes shown on every city page, read by id from the one review
 * dataset (assets/customer-reviews.js). Text, name, rating and source label come
 * from there, so the city pages cannot drift from it. Generation aborts if an id
 * disappears or stops being a Google review.
 */
const CITY_REVIEW_IDS = ['g-john-daquila', 'g-gerard-baltazar'];
const REVIEW_DATA = require(path.join(root, 'assets/customer-reviews.js'));
const REVIEWS = CITY_REVIEW_IDS.map((id) => {
  const r = REVIEW_DATA.googleReviews().find((x) => x.id === id);
  if (!r) throw new Error(`city review ${id} is missing from assets/customer-reviews.js`);
  if (r.source !== 'google') throw new Error(`city review ${id} is no longer a Google review`);
  const rating = Math.max(0, Math.min(5, Math.round(Number(r.rating) || 0)));
  return { id: r.id, name: r.name, text: r.text, rating, label: REVIEW_DATA.sourceLabel(r) };
});

// ── Geography: registry + reviewed copy; distances and points from netlify/lib ──
const REGISTRY = JSON.parse(fs.readFileSync(path.join(root, 'data/geo/municipal-registry.json'), 'utf8'));
const COPY = JSON.parse(fs.readFileSync(path.join(root, 'data/geo/municipal-pages.json'), 'utf8')).pages;
const ORIGIN_POINT = Geo.REFERENCE_ORIGINS.find((o) => o.id === REGISTRY.origin);
if (!ORIGIN_POINT) throw new Error(`registry origin ${REGISTRY.origin} is not a reference origin`);
const VERIFIED = Geo.verifiedZips();

function haversine(a, b) {
  const R = 3958.8; const rad = (d) => (d * Math.PI) / 180;
  const h = Math.sin(rad(b.lat - a.lat) / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(rad(b.lon - a.lon) / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}
const COVERAGE_DEPS = {
  resolveTravelForZip: Travel.resolveTravelForZip,
  verified: VERIFIED,
  status: Coverage.loadReconciliationStatus(fs, path.join(root, 'docs/data/zip-census-reconciliation-2026-12-08.csv')),
};
/** Census point of a ZIP whose coverage and pricing are resolved; aborts otherwise. */
function verifiedPoint(zip) {
  const t = Coverage.zipTerms(zip, COVERAGE_DEPS);
  if (t.error) throw new Error(`ZIP ${zip}: ${t.error}; coverage copy would be unproven`);
  return Travel.zipCoordIndex().get(zip);
}
function roadMiles(zip) {
  return Math.round(haversine(ORIGIN_POINT, verifiedPoint(zip)) * Travel.ROAD_FACTOR);
}

const ENTRY_BY_KEY = Object.fromEntries(REGISTRY.municipalities.map((m) => [m.key, m]));
const CITIES = REGISTRY.municipalities
  .filter((m) => m.status === 'published' && m.template === 'municipal')
  .map((m) => {
    const copy = COPY[m.key];
    if (!copy) throw new Error(`${m.key}: published in the registry but has no copy in data/geo/municipal-pages.json`);
    if (copy.city !== m.name || copy.zip !== m.zip) throw new Error(`${m.key}: copy ${copy.city}/${copy.zip} != registry ${m.name}/${m.zip}`);
    if (m.path !== `/${m.key}-mobile-detailing`) throw new Error(`${m.key}: unexpected path ${m.path}`);
    const county = REGISTRY.counties[m.county];
    if (!county || !county.hub) throw new Error(`${m.key}: county ${m.county} has no hub page`);
    if (m.kind !== 'municipality') throw new Error(`${m.key}: kind ${m.kind} cannot use the municipal template`);
    const coverage = Coverage.townCoverage(m, COVERAGE_DEPS);
    Coverage.assertCopyMatchesFees(m.key, [copy.description, ...copy.paragraphs, ...copy.faqs.map((x) => x.a)], coverage);
    const pt = verifiedPoint(m.zip);
    return { key: m.key, ...copy, state: m.state, county: county.name, hub: county.hub, lat: pt.lat, lng: pt.lon, coverage };
  });
for (const key of Object.keys(COPY)) {
  const m = ENTRY_BY_KEY[key];
  if (!m || m.status !== 'published' || m.template !== 'municipal') throw new Error(`copy for ${key} has no published municipal registry entry`);
}

const pagePath = (c) => `${c.key}-mobile-detailing`;

function esc(s) {
  return String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function nearbyLinks(city) {
  // Registry entries, so a town can link to a legacy page (Newark) as well.
  const items = city.nearby.map((key) => {
    const other = ENTRY_BY_KEY[key];
    if (!other || other.status !== 'published' || key === city.key) throw new Error(`${city.key}: nearby ${key} is not another published page`);
    return `<a href="${other.path}">Mobile detailing in ${esc(other.name)}</a>`;
  });
  items.push(`<a href="${city.hub}">${esc(city.county)} County hub</a>`);
  items.push('<a href="/">Cars &amp; SUVs</a>');
  items.push('<a href="/trucks-detailing">Trucks / Semis</a>');
  return items.join('\n      ');
}

function faqHtml(city) {
  return city.faqs
    .map((f) => `<details><summary>${esc(resolveTokens(f.q, city))}</summary><p>${esc(resolveTokens(f.a, city))}</p></details>`)
    .join('\n    ');
}

function packagesHtml(city) {
  return PACKAGES.map((p) => {
    const pop = p.popular ? ' pop' : '';
    return `<article class="sp-pkg-card${pop}">
      <h3 class="sp-pkg-name">${esc(p.name)}</h3>
      <p class="sp-pkg-tag">${esc(p.tag)}</p>
      <div class="sp-pkg-price">From ${money(p.price)}</div>
      <div class="sp-pkg-basis">${esc(p.note)}</div>
      <div class="sp-pkg-time">${esc(p.time)}</div>
      <a class="sp-btn sp-btn-primary sp-btn-block" href="/?book=cars&amp;pkg=${p.id}&amp;zip=${city.zip}">Book ${esc(p.name)} in ${esc(city.city)}</a>
    </article>`;
  }).join('\n    ');
}

function schema(city) {
  const url = `${ORIGIN}/${pagePath(city)}`;
  const graph = {
    '@context': 'https://schema.org',
    '@graph': [
      // The one business entity, copied from index.html. City geography lives
      // in the Service node below, never in a redefinition of /#business.
      { ...BUSINESS },
      {
        '@type': 'Service',
        '@id': `${url}#service`,
        name: `Mobile Car Detailing in ${city.city}`,
        serviceType: 'Mobile Car Detailing',
        provider: { '@id': `${ORIGIN}/#business` },
        areaServed: {
          '@type': 'City',
          name: `${city.city}, ${city.state}`,
          containedInPlace: { '@type': 'AdministrativeArea', name: `${city.county} County, ${city.state}` },
        },
        url,
        offers: PACKAGES.map((p) => ({
          '@type': 'Offer',
          name: p.name,
          price: String(p.price),
          priceCurrency: 'USD',
          availability: 'https://schema.org/InStock',
          url: `${ORIGIN}/?book=cars&pkg=${p.id}&zip=${city.zip}`,
        })),
      },
      {
        '@type': 'FAQPage',
        '@id': `${url}#faq`,
        mainEntity: city.faqs.map((f) => ({
          '@type': 'Question',
          name: resolveTokens(f.q, city),
          acceptedAnswer: { '@type': 'Answer', text: resolveTokens(f.a, city) },
        })),
      },
      {
        '@type': 'BreadcrumbList',
        itemListElement: [
          { '@type': 'ListItem', position: 1, name: 'Home', item: `${ORIGIN}/` },
          { '@type': 'ListItem', position: 2, name: `${city.county} County`, item: `${ORIGIN}${city.hub}` },
          { '@type': 'ListItem', position: 3, name: city.city, item: url },
        ],
      },
    ],
  };
  return JSON.stringify(graph, null, 2);
}

function pageHtml(city) {
  const url = `${ORIGIN}/${pagePath(city)}`;
  const copy = city.paragraphs.map((p) => `<p>${esc(resolveTokens(p, city))}</p>`).join('\n      ');
  const book = `/?book=cars&amp;zip=${city.zip}`;
  const desc = resolveTokens(city.description, city);
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width,initial-scale=1.0">
<title>${esc(city.title)}</title>
<meta name="description" content="${esc(desc)}">
<link rel="canonical" href="${url}">
<meta name="geo.region" content="US-NJ">
<meta name="geo.placename" content="${esc(city.city)}, ${esc(city.county)} County, New Jersey">
<meta name="geo.position" content="${city.lat};${city.lng}">
<meta property="og:locale" content="en_US">
<meta property="og:site_name" content="Cardetail1">
<meta property="og:type" content="website">
<meta property="og:url" content="${url}">
<meta property="og:title" content="${esc(city.title)}">
<meta property="og:description" content="${esc(desc)}">
<meta property="og:image" content="${ORIGIN}/assets/vehicles/premium/cars-suvs.webp">
<meta name="twitter:card" content="summary_large_image">
<meta name="twitter:title" content="${esc(city.title)}">
<meta name="twitter:description" content="${esc(desc)}">
<script type="application/ld+json">
${schema(city)}
</script>
${SELF_HOSTED_FONTS.join('\n')}
<link rel="stylesheet" href="assets/specialty-category.css">
<link rel="stylesheet" href="assets/specialty-service-nav.css">
<link rel="stylesheet" href="assets/specialty-public-footer.css">
<link rel="stylesheet" href="assets/specialty-page-ui.css">
<link rel="stylesheet" href="assets/public-surface.css">
<link rel="stylesheet" href="assets/city-landing.css">
</head>
<body>
<nav class="nav" id="main-nav">
  <a class="nav-brand-img" href="/" aria-label="Cardetail1 Home"><img class="nav-logo-img" src="assets/cardetail1-logo.webp" width="520" height="261" alt="Cardetail1 mobile car detailing Bergen County NJ" decoding="async"></a>
  <div class="nav-links" id="nav-links">
    <a class="nav-link" href="/#services">Services</a>
    <a class="nav-link" href="/ceramic-coating">Ceramic Coating</a>
    <a class="nav-link" href="${city.hub}">${esc(city.county)} County</a>
    <a class="nav-link" href="my-garage.html">My Garage</a>
    <a class="nav-link" href="tel:${PHONE}">Call / Text</a>
    <a class="nav-cta" href="${book}">Book Online</a>
  </div>
  <a class="nav-book-mobile" href="${book}">Book</a>
  <button type="button" class="nav-menu-btn" onclick="document.getElementById('nav-links').classList.toggle('open')" aria-label="Menu">☰</button>
</nav>
<nav class="specialty-service-nav" aria-label="Specialty detailing services">
  <div class="specialty-service-nav-inner">
        <div class="specialty-service-links">
      <a class="specialty-service-link" href="/#services">Cars &amp; SUVs</a>
      <a class="specialty-service-link" href="/trucks-detailing">Semi Trucks</a>
      <a class="specialty-service-link" href="/rv-detailing">RV &amp; Trailers</a>
      <a class="specialty-service-link" href="/boats-detailing">Boats</a>
      <a class="specialty-service-link" href="/powersports-detailing">Powersports</a>
    </div>
  </div>
</nav>
<nav class="city-crumb" aria-label="Breadcrumb">
  <a href="/">Home</a> · <a href="${city.hub}">${esc(city.county)} County</a> · ${esc(city.city)}
</nav>
<header class="sp-hero">
  <div class="sp-eyebrow">Fully mobile · ${esc(city.city)}, NJ ${city.zip}</div>
  <h1>${esc(city.h1)}</h1>
  <p class="sp-hero-sub">We come to where your car is parked in ${esc(city.city)}, with our own water and power. Interior, full, and exterior packages priced from the same catalog as our homepage — no shop drop-off.</p>
  <form class="city-zip" action="/" method="get">
    <input type="hidden" name="book" value="cars">
    <label for="city-zip-${city.zip}">Check ZIP for local pricing</label>
    <div class="city-zip-row">
      <input id="city-zip-${city.zip}" name="zip" inputmode="numeric" maxlength="5" value="${city.zip}" autocomplete="postal-code" required>
      <button class="sp-btn sp-btn-primary" type="submit">Check ZIP &amp; Book</button>
    </div>
  </form>
  <div class="sp-btns">
    <a class="sp-btn sp-btn-primary" href="${book}">Book mobile detailing in ${esc(city.city)}</a>
    <a class="sp-btn sp-btn-outline" href="tel:${PHONE}">Call ${PHONE_DISPLAY}</a>
  </div>
</header>
<section class="sp-section" aria-label="Why this town">
  <div class="sp-trust">
    <div class="sp-trust-item"><strong>Based in Bergen County</strong><span>Serving ZIP ${city.zip}${roadMiles(city.zip) > 1 ? ` · about ${roadMiles(city.zip)} road mi` : ' · our home base'} · ${Coverage.primaryFeeLabel(city.coverage, city.zip)}</span></div>
    <div class="sp-trust-item"><strong>We bring water &amp; power</strong><span>No hose hookup required</span></div>
    <div class="sp-trust-item"><strong>5+ Years Experience</strong><span>Owner-operated mobile detailing</span></div>
    <div class="sp-trust-item"><strong>$0 at request</strong><span>Pay after service</span></div>
  </div>
</section>
<section class="sp-section" id="about">
  <div class="sp-sec-eye">Mobile detailing in ${esc(city.city)}</div>
  <h2 class="sp-sec-title">How we work in ${esc(city.city)}</h2>
  <div class="city-copy">
      ${copy}
  </div>
</section>
<section class="sp-section" id="packages">
  <div class="sp-sec-eye">Packages &amp; from prices</div>
  <h2 class="sp-sec-title">Interior, full, and exterior detail in ${esc(city.city)}</h2>
  <p class="sp-sec-copy">These are the same starting prices as the homepage catalog. Final totals adjust by vehicle size, condition, and add-ons after you enter ZIP ${city.zip}.</p>
  <p class="sp-sec-copy city-travel">${esc(Coverage.feeDisclosure(city.coverage, city.city))}</p>
  <div class="sp-pkg-grid">
    ${packagesHtml(city)}
  </div>
</section>
<section class="sp-section" id="reviews">
  <div class="sp-sec-eye">Customer Feedback</div>
  <h2 class="sp-sec-title">What customers say</h2>
  <p class="sp-sec-copy">Quotes are shown as written on the public Google listing.</p>
  <div class="city-reviews">
    ${REVIEWS.map((r) => `<article class="city-review">
      <div class="city-stars" aria-label="${r.rating} stars">${'★'.repeat(r.rating)}</div>
      <p>${esc(r.text).replace(/&quot;/g, '"')}</p>
      <p class="city-review-meta">${esc(r.name)} · ${esc(r.label)}</p>
    </article>`).join('\n    ')}
  </div>
  <p class="sp-sec-copy" style="margin-top:18px"><a href="${GBP}">Read or leave a Google review</a></p>
</section>
<section class="sp-section" id="faq">
  <div class="sp-sec-eye">FAQ</div>
  <h2 class="sp-sec-title">${esc(city.city)} mobile detailing questions</h2>
  <div class="sp-faq">
    ${faqHtml(city)}
  </div>
</section>
<section class="sp-section">
  <div class="sp-sec-eye">Nearby</div>
  <h2 class="sp-sec-title">Other towns we serve near ${esc(city.city)}</h2>
  <div class="city-nearby">
      ${nearbyLinks(city)}
      <a href="/boats-detailing">Boat detailing</a>
      <a href="/rv-detailing">RV detailing</a>
      <a href="/fleet-services">Fleet detailing</a>
  </div>
</section>
<section class="sp-cta" aria-label="Book in ${esc(city.city)}">
  <h2>Ready to book in ${esc(city.city)}?</h2>
  <p>ZIP ${city.zip} · Monday–Saturday · By Appointment Only · ${esc(city.county)} County, ${city.state}</p>
  <div class="sp-btns">
    <a class="sp-btn sp-btn-primary" href="${book}">Check price &amp; availability</a>
    <a class="sp-btn sp-btn-outline" href="tel:${PHONE}">Call / Text</a>
  </div>
</section>
<footer class="specialty-public-footer" id="cd1-public-footer">
  <div class="foot-in">
    <div class="foot-top">
      <div>
        <img class="foot-logo-img" src="assets/cardetail1-logo.webp" width="520" height="261" alt="Cardetail1 Mobile Detailing" loading="lazy" decoding="async">
        <p class="foot-tagline">Based in Bergen County, NJ. Mobile cars, boats, RVs, and powersports — we come to you.</p>
      </div>
      <div class="foot-col">
        <h4>Services</h4>
        <a href="/">Cars &amp; SUVs</a>
        <a href="/trucks-detailing">Trucks / Semis</a>
        <a href="/boats-detailing">Boats &amp; Marine</a>
        <a href="/rv-detailing">RVs &amp; Trailers</a>
        <a href="/powersports-detailing">Motorcycles &amp; Powersports</a>
        <a href="/multi-vehicle-detailing">Multi-Vehicle Detailing</a>
        <a href="/fleet-services">Commercial &amp; Fleet</a>
      </div>
      <div class="foot-col">
        <h4>${esc(city.county)} County</h4>
${CITIES.filter((c) => c.county === city.county).map((c) => `        <a href="/${pagePath(c)}">${esc(c.city)}</a>`).join('\n')}
        <a href="${city.hub}">All ${esc(city.county)} County</a>
      </div>
      <div class="foot-col">
        <h4>Contact</h4>
        <a href="tel:${PHONE}">Call / Text</a>
        <a href="https://www.instagram.com/cardetail1com" target="_blank" rel="noopener noreferrer">Instagram</a>
        <span class="foot-static">Bergen County, NJ</span>
        <span class="foot-static">Monday–Saturday · By Appointment Only</span>
      </div>
    </div>
    <div class="foot-bot">
      <div class="foot-copy">&copy; 2026 Cardetail1 &middot; All rights reserved.</div>
      <div class="foot-legal" data-nosnippet>Cardetail1 is a registered DBA of Detailing Zone L.L.C.</div>
    </div>
  </div>
</footer>
<script src="assets/consent-manager.js"></script>
<script src="assets/revenue-events.js"></script>
<script src="assets/revops-init.js"></script>
<script src="assets/back-to-top.js" defer></script>
<script src="assets/county-hub-booking-attribution.js" defer></script>
</body>
</html>
`;
}

// Render every page first (all price tokens resolved and mirror-checked), then write.
const rendered = CITIES.map((city) => {
  const name = `${pagePath(city)}.html`;
  const html = pageHtml(city);
  const leftover = html.match(/\{\{[^}]+\}\}/);
  if (leftover) throw new Error(`${name}: unresolved token ${leftover[0]}`);
  return { name, html };
});

if (args.includes('--parity')) {
  for (const key of [...usedPriceKeys].sort()) console.log(`parity ${key} canonical=${canonicalPrice(key)} mirror=ok`);
}

let drift = 0;
for (const { name, html } of rendered) {
  const target = path.join(outDir, name);
  const current = fs.existsSync(target) ? fs.readFileSync(target, 'utf8') : null;
  const eol = current && current.includes('\r\n') ? '\r\n' : '\n';
  const out = html.replace(/\n/g, eol);
  if (checkOnly) {
    if (current !== out) { drift++; console.error(`DRIFT: ${name}`); }
    continue;
  }
  if (current === out) { console.log('unchanged', name); continue; }
  fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(target, out);
  console.log('wrote', name);
}
if (checkOnly && drift) process.exitCode = 1;

export { CITIES, PACKAGES, resolveTokens };
