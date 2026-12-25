#!/usr/bin/env node
/**
 * County-hub local content (organic SEO, Dec 2026).
 *
 * Gives each county hub its own search intent and copy instead of a homepage
 * clone with the county name swapped in:
 *   - <title>, meta/OG/Twitter descriptions aimed at the queries Search Console
 *     already shows for that page (GSC, 7 Sep–6 Dec 2026);
 *   - a local guide section (towns grouped by area, estimated road miles from
 *     netlify/lib/travel-fee.js, practical parking/access notes) with links to
 *     the matching town, county and service pages;
 *   - a visible FAQ mirrored by FAQPage JSON-LD, plus a BreadcrumbList.
 *
 * Copy rules: every number comes from the site's own data or price list; no
 * job counts, ratings or claims that a town has been served. Mileage is the
 * straight-line distance from Palisades Park (Census ZCTA 07650 point) times the
 * estimator's 1.25 road factor, labelled "estimated road miles". A town is only
 * listed if its ZIP point is Census-verified and travel-fee.js prices it at $0.
 *
 * Bergen stays the commercial county landing page (it is the Ads final URL) and
 * keeps its town directory; it gains a town FAQ. GSC shows the homepage and the
 * hub both appearing for "mobile detailing bergen county" without the hub ever
 * displacing the homepage (Sep-Dec 2026), so this is not treated as harmful
 * cannibalization; the hub is improved instead of de-targeted.
 *
 *   node scripts/apply-hub-local-content.mjs          # apply
 *   node scripts/apply-hub-local-content.mjs --check  # exit 1 on drift
 */
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const root = path.resolve(import.meta.dirname, '..');
const require = createRequire(import.meta.url);
const Travel = require(path.join(root, 'netlify/lib/travel-fee.js'));
const checkOnly = process.argv.includes('--check');

const START = '<!-- HUB LOCAL GUIDE START (scripts/apply-hub-local-content.mjs) -->';
const END = '<!-- HUB LOCAL GUIDE END -->';
const LD_START = '<!-- HUB LOCAL SCHEMA START -->';
const LD_END = '<!-- HUB LOCAL SCHEMA END -->';
const ANCHOR = '<!-- MOBILE SERVICE RADIUS -->';
const HOURS = 'Monday–Saturday · By Appointment Only';
const SITE = 'https://cardetail1.com';

const esc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const link = (href, text) => `<a href="${href}">${text}</a>`;
// Commercial line, outside the FAQ so the FAQPage JSON-LD is unchanged.
const COMMERCIAL = `Commercial vehicles: ${link('/trucks-detailing', 'semi-truck detailing')} for day cab and sleeper cab tractors at your yard or lot, and ${link('/fleet-services', 'fleet detailing')} for business vehicles.`;

// Distances are quoted from Palisades Park (2020 Census ZCTA 07650 interior point,
// the same origin the auto-confirm geography uses), with the travel estimator's
// road factor. The fee check uses the real estimator: a town that would carry a
// mileage fee cannot be listed as "no mileage fee".
const Geo = require(path.join(root, 'netlify/lib/auto-confirm-geography.js'));
const PALISADES_PARK = Geo.REFERENCE_ORIGINS.find((o) => o.id === 'census_07650_palisades_park');
function haversine(a, b) {
  const R = 3958.8; const rad = (d) => (d * Math.PI) / 180;
  const dLat = rad(b.lat - a.lat); const dLon = rad(b.lon - a.lon);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}
/** Estimated road miles from Palisades Park, rounded; throws if the ZIP is unverified or not fee-free. */
function miles(zip) {
  const r = Travel.resolveTravelForZip(zip);
  if (!r || !r.inRange || r.fee !== 0) throw new Error(`ZIP ${zip}: not inside the free route; copy would be wrong`);
  if (!Geo.verifiedZips().has(zip)) throw new Error(`ZIP ${zip}: coordinate not verified against the Census`);
  const pt = Travel.zipCoordIndex().get(zip);
  return Math.round(haversine(PALISADES_PARK, pt) * Travel.ROAD_FACTOR);
}
// Town names link to their page when data/geo/municipal-registry.json lists one as published.
const REGISTRY = JSON.parse(fs.readFileSync(path.join(root, 'data/geo/municipal-registry.json'), 'utf8'));
const PAGE_BY_NAME = new Map(REGISTRY.municipalities.filter((m) => m.status === 'published').map((m) => [m.name, m.path]));
const town = (name, zip) => (PAGE_BY_NAME.has(name) ? { name, zip, href: PAGE_BY_NAME.get(name) } : { name, zip });
function range(towns) {
  const m = towns.map((t) => miles(t.zip));
  const lo = Math.min(...m); const hi = Math.max(...m);
  return lo === hi ? `about ${lo}` : `about ${lo}–${hi}`;
}
const names = (towns) => towns.map((t) => t.href ? link(t.href, t.name) : t.name).join(', ');

const HUBS = {
  'hudson-county-hub.html': {
    county: 'Hudson County',
    title: 'Mobile Car Detailing in Hudson County | Jersey City & Hoboken',
    description: 'Mobile car detailing in Hudson County, NJ: Jersey City, Hoboken, Union City, Bayonne. Interior from $200, full detail from $250. You pay after the service.',
    eyebrow: 'Hudson County, NJ',
    h2: 'Detailing where Hudson County parks',
    intro: [
      'After Bergen, Hudson County is the closest county to Palisades Park, where our distance estimates start. Many cars here park on the street, in a building garage or in a shared lot rather than a private driveway, so the useful question is where we can safely set up next to the car.',
      'When you send the request, choose the spot type (street parking, garage or parking deck, apartment or condo lot) and add a note about building rules, clearance height or a loading zone. We bring water and power when the location allows safe staging; if a garage does not allow washing, an Interior Detail is usually the better fit there.',
    ],
    groups: [
      { label: 'North Hudson', towns: [town('North Bergen', '07047'), town('West New York', '07093'), town('Guttenberg', '07093'), town('Union City', '07087'), town('Weehawken', '07086')] },
      { label: 'Hoboken and Jersey City', towns: [town('Hoboken', '07030'), town('Jersey City', '07306'), town('Downtown Jersey City', '07302')] },
      { label: 'Meadowlands and West Hudson', towns: [town('Secaucus', '07094'), town('Kearny', '07032'), town('Harrison', '07029')] },
      { label: 'South Hudson', towns: [town('Bayonne', '07002')] },
    ],
    related: [
      ['/bergen-county-hub', 'Bergen County towns'], ['/essex-county-hub', 'Essex County'], ['/multi-vehicle-detailing', 'two or more cars at one address'],
      ['/mobile-detailing-what-to-expect', 'what to expect from a mobile visit'], ['/ny-metro-hub', 'NYC & NY Metro'],
    ],
    faq: [
      ['Can you detail a car in an apartment garage or on the street in Hudson County?',
        'Often, yes. Pick "Garage / parking deck", "Street parking" or "Apartment / condo" in the request and tell us about building rules and clearance. If washing is not allowed where the car is parked, we will suggest an interior-only service or another spot before the visit is confirmed.'],
      ['Is there a travel fee for Jersey City, Hoboken or Bayonne?',
        `No mileage fee for a standard job. From Palisades Park, North Bergen is ${range([town('', '07047')])} estimated road miles away, Hoboken ${range([town('', '07030')])}, Jersey City ${range([town('', '07306'), town('', '07302')])} and Bayonne ${range([town('', '07002')])}, all inside the 50-mile route.`],
      ['How do I book mobile detailing in Hudson County?',
        `Enter the ZIP where the car will be parked, choose Interior Detail from $200 or Premium Full Detail from $250, and send the request. Nothing is charged when you send it. Hours: ${HOURS}.`],
    ],
  },

  'essex-county-hub.html': {
    county: 'Essex County',
    title: 'Car Detailing in Essex County, NJ | Mobile at Your Home',
    description: 'Mobile car detailing in Essex County, NJ: Newark, Montclair, Bloomfield, Nutley, West Orange, Livingston. Interior from $200, full detail from $250 at home.',
    eyebrow: 'Essex County, NJ',
    h2: 'Essex County, from Nutley to Short Hills',
    intro: [
      'Essex County mixes driveways in Montclair, Verona, Livingston and the Caldwells with multi-family streets in Newark, East Orange and Irvington. The same packages and starting prices apply everywhere; what changes from town to town is where the car can be parked while we work.',
      'For a house, a driveway or the curb in front works well. For an apartment building or an office lot, tell us in the request where the car will be and whether the property allows service. Weekday visits at work are possible if the lot manager allows it.',
    ],
    groups: [
      { label: 'Nutley, Belleville and Bloomfield', towns: [town('Nutley', '07110'), town('Belleville', '07109'), town('Bloomfield', '07003')] },
      { label: 'Montclair and the hills', towns: [town('Montclair', '07042'), town('Verona', '07044'), town('Cedar Grove', '07009'), town('Caldwell and West Caldwell', '07006')] },
      { label: 'Newark and the Oranges', towns: [{ ...town('Newark', '07102'), href: '/newark-mobile-detailing' }, town('East Orange', '07017'), town('West Orange', '07052'), town('Irvington', '07111')] },
      { label: 'South Essex', towns: [town('South Orange', '07079'), town('Maplewood', '07040'), town('Livingston', '07039'), town('Millburn and Short Hills', '07078')] },
    ],
    related: [
      ['/newark-mobile-detailing', 'Newark'], ['/passaic-county-hub', 'Passaic County'], ['/morris-county-hub', 'Morris County'],
      ['/union-county-hub', 'Union County'], ['/fleet-services', 'company vehicles and fleets'],
    ],
    faq: [
      ['Which Essex County towns do you come to?',
        'All of Essex County, from Nutley and Belleville in the east to Livingston and the Caldwells in the west. Newark also has its own page. Summit and Westfield are on the Union County page.'],
      ['Is there a travel fee in Essex County?',
        `No mileage fee for a standard job. From Palisades Park, Nutley is ${range([town('', '07110')])} estimated road miles away, Montclair ${range([town('', '07042')])}, Newark ${range([town('', '07102')])} and Short Hills ${range([town('', '07078')])}, all inside the 50-mile route.`],
      ['Can you detail my car at work in Newark or West Orange?',
        `Yes, if the property allows it. Choose "Commercial lot" in the request and add the building or parking rules. Hours: ${HOURS}.`],
    ],
  },

  'passaic-county-hub.html': {
    county: 'Passaic County',
    title: 'Car Detailing in Passaic County, NJ | Clifton, Wayne, Paterson',
    description: 'Mobile car detailing in Passaic County, NJ: Clifton, Passaic, Paterson, Wayne, Little Falls. Interior from $200, full detail from $250. Pay after the service.',
    eyebrow: 'Passaic County, NJ',
    h2: 'Passaic County, south to north',
    intro: [
      'Passaic County runs from dense Clifton, Passaic and Paterson, about 10 to 15 road miles from us, up to the lake towns of the Highlands. Wayne, Totowa and Little Falls sit in between.',
      'The northern towns are the longest drive in the county, so tell us the exact address and the spot when you send the request. If the boat or trailer lives at the lake, our boat and RV pages cover those services.',
    ],
    groups: [
      { label: 'South Passaic', towns: [town('Clifton', '07011'), town('Passaic', '07055'), town('Paterson', '07501'), town('Hawthorne', '07506'), town('Haledon', '07508')] },
      { label: 'Wayne, Totowa and Little Falls', towns: [town('Wayne', '07470'), town('Totowa', '07512'), town('Little Falls', '07424'), town('Woodland Park', '07424')] },
      { label: 'North Passaic and the Highlands', towns: [town('Pompton Lakes', '07442'), town('Wanaque', '07465'), town('Ringwood', '07456'), town('Bloomingdale', '07403'), town('West Milford', '07480')] },
    ],
    related: [
      ['/bergen-county-hub', 'Bergen County towns'], ['/essex-county-hub', 'Essex County'], ['/morris-county-hub', 'Morris County'],
      ['/boats-detailing', 'boat detailing'], ['/rv-detailing', 'RV and trailer detailing'],
    ],
    faq: [
      ['Which Passaic County towns do you come to?',
        'The whole county: Clifton, Passaic, Paterson, Hawthorne and Haledon in the south, Wayne, Totowa and Little Falls in the middle, and Pompton Lakes, Wanaque, Ringwood and West Milford in the north. Franklin Lakes is a Bergen County town and has its own page.'],
      ['Is there a travel fee in Passaic County?',
        `No mileage fee for a standard job. From Palisades Park, Clifton is ${range([town('', '07011')])} estimated road miles away, Wayne ${range([town('', '07470')])} and West Milford ${range([town('', '07480')])}, all inside the 50-mile route.`],
      ['How do I book mobile detailing in Passaic County?',
        `Enter the ZIP where the car will be parked, choose Interior Detail from $200 or Premium Full Detail from $250, and send the request. Nothing is charged when you send it. Hours: ${HOURS}.`],
    ],
  },

  'bergen-county-hub.html': {
    county: 'Bergen County',
    // Commercial county landing page (final URL of the CD1-P2-Bergen-Search ad, whose
    // headlines are "Mobile Car Detailing Bergen" / "Car Detailing in Bergen County"),
    // with the town directory as a section. Title and description stay as on master.
    title: 'Mobile Car Detailing in Bergen County, NJ | Cardetail1',
    description: 'Mobile car detailing across Bergen County, NJ, from Fort Lee to Mahwah. Interior from $200, full detail from $250. We bring water and power.',
    // Bergen already has the town directory (#bergen-cities); the guide adds the FAQ only.
    faqOnly: true,
    // tests/city-self-review-schema.test.js pins this local template without breadcrumbs.
    noBreadcrumb: true,
    eyebrow: 'Bergen County towns',
    h2: 'Bergen County town questions',
    faq: [
      ['My town has no page. Do you still come?',
        'Yes. Every Bergen County town is in our area, including Cresskill, Closter, Demarest, Old Tappan, Wyckoff, Ramsey and Saddle River. The pages above cover the towns we are asked about most; packages and prices are the same everywhere in the county.'],
      ['How far is my Bergen County town from you?',
        `We serve every Bergen County town, and our distance estimates start from Palisades Park. Fort Lee is ${range([town('', '07024')])} estimated road miles away, Hackensack ${range([town('', '07601')])}, Ridgewood ${range([town('', '07450')])} and Mahwah ${range([town('', '07430')])}. A standard job anywhere in the county has no mileage fee.`],
      ['How do I book mobile detailing in Bergen County?',
        `Enter the ZIP where the car will be parked at the top of this page, choose Interior Detail from $200 or Premium Full Detail from $250, and send the request. Nothing is charged when you send it. Hours: ${HOURS}.`],
    ],
  },
};

/** Meta-only updates (pages with their own template and existing FAQ/breadcrumbs). */
const META_ONLY = {
  'morris-county-hub.html': {
    title: 'Mobile Car Detailing in Morris County, NJ | From $200',
    description: 'Mobile car detailing at your Morris County driveway: Parsippany, Morristown, Madison, Chatham, Florham Park. Interior from $200, full detail from $250.',
  },
};

/** Visible FAQ text, plain (for JSON-LD). */
const plain = (html) => html.replace(/<[^>]+>/g, '').replace(/&amp;/g, '&');

function guideHtml(cfg) {
  const faqHtml = cfg.faq.map(([q, a]) =>
    `      <h3 style="color:#fff;font-size:17px;margin:14px 0 6px">${esc(q)}</h3>\n      <p style="margin:0">${a}</p>`).join('\n');
  const faqBlock = `    <div class="hub-local-faq" id="local-faq">\n      <h2 class="sec-title" style="font-size:clamp(24px,3.6vw,34px);margin:28px 0 4px">${esc(cfg.county)} questions</h2>\n${faqHtml}\n    </div>`;
  if (cfg.faqOnly) {
    return [START,
      `<section class="sp-section hub-local" id="hub-local" style="padding:8px 20px 8px">`,
      `  <div class="hub-local-body" style="max-width:900px;margin:0 auto 24px;color:var(--mu);font-size:15px;line-height:1.6">`,
      faqBlock.replace(`${esc(cfg.county)} questions`, esc(cfg.h2)),
      `    <p style="margin:16px 0 0">${COMMERCIAL}</p>`,
      '  </div>', '</section>', END].join('\n');
  }
  const groups = cfg.groups.map((g) =>
    `    <h3 style="color:#fff;font-size:17px;margin:14px 0 6px">${esc(g.label)} <span style="font-weight:400;color:var(--mu);font-size:14px">· ${range(g.towns)} road miles</span></h3>\n    <p style="margin:0">${names(g.towns)}.</p>`).join('\n');
  const related = cfg.related.map(([href, text]) => link(href, text)).join(' · ');
  return [START,
    `<section class="sp-section hub-local" id="hub-local" style="padding:28px 20px 8px">`,
    `  <style>.hub-local a{color:#4da3ff;text-decoration:underline;text-underline-offset:2px}.hub-local a:hover,.hub-local a:focus-visible{color:#fff}</style>`,
    `  <div class="sec-eye" style="text-align:center">${esc(cfg.eyebrow)}</div>`,
    `  <h2 class="sec-title">${esc(cfg.h2)}</h2>`,
    `  <div class="hub-local-body" style="max-width:900px;margin:0 auto 24px;color:var(--mu);font-size:15px;line-height:1.6">`,
    ...cfg.intro.map((p) => `    <p style="margin:0 0 12px">${esc(p)}</p>`),
    `    <p style="margin:0 0 4px">Distances are estimated road miles from Palisades Park (straight-line distance times 1.25, the same factor our price estimate uses). Every town below is inside our 50-mile route, so a standard job has no mileage fee.</p>`,
    groups,
    `    <p style="margin:16px 0 0">Packages and starting prices are the same as on the homepage: Interior Detail from $200 and Premium Full Detail from $250 for sedans. <a href="#zip-section">Enter the ZIP where the car will be parked</a> to see your total before you send the request. ${HOURS}.</p>`,
    `    <p style="margin:12px 0 0">Related: ${related}.</p>`,
    `    <p style="margin:12px 0 0">${COMMERCIAL}</p>`,
    faqBlock,
    '  </div>', '</section>', END].join('\n');
}

function schemaHtml(file, cfg) {
  const url = `${SITE}/${file.replace('.html', '')}`;
  const graph = [
    cfg.noBreadcrumb ? null : {
      '@type': 'BreadcrumbList', '@id': `${url}#breadcrumb`,
      itemListElement: [
        { '@type': 'ListItem', position: 1, name: 'Home', item: `${SITE}/` },
        { '@type': 'ListItem', position: 2, name: 'New Jersey', item: `${SITE}/new-jersey-hub` },
        { '@type': 'ListItem', position: 3, name: cfg.county, item: url },
      ],
    },
    {
      '@type': 'FAQPage', '@id': `${url}#faq`,
      mainEntity: cfg.faq.map(([q, a]) => ({ '@type': 'Question', name: q, acceptedAnswer: { '@type': 'Answer', text: plain(a) } })),
    },
  ].filter(Boolean);
  return `${LD_START}\n<script type="application/ld+json">\n${JSON.stringify({ '@context': 'https://schema.org', '@graph': graph }, null, 2)}\n</script>\n${LD_END}`;
}

function setMeta(html, file, { title, description }) {
  const rep = (re, val, label) => {
    if (!re.test(html)) throw new Error(`${file}: ${label} not found`);
    html = html.replace(re, val);
  };
  rep(/<title>[^<]*<\/title>/, `<title>${title.replace(/&/g, '&amp;')}</title>`, 'title');
  rep(/<meta name="description" content="[^"]*">/, `<meta name="description" content="${esc(description)}">`, 'description');
  for (const [attr, key, val] of [['property', 'og:title', title], ['name', 'twitter:title', title], ['property', 'og:description', description], ['name', 'twitter:description', description]]) {
    const re = new RegExp(`<meta ${attr}="${key}" content="[^"]*">`);
    if (re.test(html)) html = html.replace(re, `<meta ${attr}="${key}" content="${esc(val)}">`);
  }
  return html;
}

function upsert(html, file, start, end, block, insertBefore) {
  const i = html.indexOf(start);
  if (i >= 0) {
    const j = html.indexOf(end, i);
    if (j < 0) throw new Error(`${file}: unterminated ${start}`);
    return html.slice(0, i) + block + html.slice(j + end.length);
  }
  const k = html.indexOf(insertBefore);
  if (k < 0) throw new Error(`${file}: insertion anchor not found: ${insertBefore}`);
  return html.slice(0, k) + block + '\n\n' + html.slice(k);
}

let drift = 0;
function write(file, before, after) {
  if (before === after) { console.log(`${file}: up to date`); return; }
  if (checkOnly) { console.log(`${file}: needs scripts/apply-hub-local-content.mjs`); drift++; return; }
  fs.writeFileSync(path.join(root, file), after);
  console.log(`${file}: updated`);
}

for (const [file, cfg] of Object.entries(HUBS)) {
  const p = path.join(root, file);
  const raw = fs.readFileSync(p, 'utf8');
  const eol = raw.includes('\r\n') ? '\r\n' : '\n';
  let html = raw.replace(/\r\n/g, '\n');
  html = setMeta(html, file, cfg);
  if (cfg.h1) {
    const re = /(<section class="hero[^"]*"[\s\S]*?<h1>)[^<]*(<\/h1>)/;
    if (!re.test(html)) throw new Error(`${file}: hero H1 not found`);
    html = html.replace(re, `$1${cfg.h1}$2`);
  }
  html = upsert(html, file, START, END, guideHtml(cfg), ANCHOR);
  html = upsert(html, file, LD_START, LD_END, schemaHtml(file, cfg), '</head>');
  write(file, raw, html.replace(/\n/g, eol));
}

for (const [file, meta] of Object.entries(META_ONLY)) {
  const raw = fs.readFileSync(path.join(root, file), 'utf8');
  const eol = raw.includes('\r\n') ? '\r\n' : '\n';
  const html = setMeta(raw.replace(/\r\n/g, '\n'), file, meta);
  write(file, raw, html.replace(/\n/g, eol));
}

// Newark (Essex) links up to its county hub.
{
  const file = 'newark-mobile-detailing.html';
  const raw = fs.readFileSync(path.join(root, file), 'utf8');
  const eol = raw.includes('\r\n') ? '\r\n' : '\n';
  const block = [START,
    '<section class="sp-section hub-local" id="hub-local" style="padding:20px 20px 4px">',
    '  <p style="max-width:900px;margin:0 auto;color:var(--mu);font-size:15px;line-height:1.6;text-align:center">Newark is part of Essex County. For Montclair, Bloomfield, Nutley, the Oranges and Livingston, see <a href="/essex-county-hub" style="color:#4da3ff;text-decoration:underline">mobile car detailing in Essex County</a>.</p>',
    '</section>', END].join('\n');
  const html = upsert(raw.replace(/\r\n/g, '\n'), file, START, END, block, '<!-- LOCATION CAROUSEL -->');
  write(file, raw, html.replace(/\n/g, eol));
}

if (drift) process.exit(1);
