#!/usr/bin/env node
/**
 * Mobile first-paint fixes for public landing pages (homepage + county hubs).
 *
 *   node scripts/apply-mobile-perf.cjs            # homepage + Hudson, Bergen, Essex, Passaic hubs
 *   node scripts/apply-mobile-perf.cjs a.html …   # another hub built from the same template
 *   node scripts/apply-mobile-perf.cjs --check    # exit 1 if a page still needs a fix
 *
 * 1. Fonts: replaces the render-blocking fonts.googleapis.com stylesheet (plus
 *    its two preconnects) with self-hosted WOFF2 files in assets/fonts/ — same
 *    families, weights, unicode-range split and font-display:swap.
 *    Files: dm-sans-latin*.woff2 (DM Sans variable 300-600, Google Fonts v17) and
 *    bebas-neue-latin*.woff2 (Bebas Neue 400, v16); both SIL Open Font License 1.1
 *    (https://openfontlicense.org).
 * 2. Booking runtime: the synchronous vehicle-catalog / booking scripts that sat
 *    in <head> blocked the first paint. They are moved, in the same order, to
 *    just before the first body script (/netlify/lib/admin-session-client.js),
 *    which is still before every inline script that uses them. `defer` scripts
 *    in that block keep `defer`, so their execution order is unchanged too.
 *
 * 3. Off-screen sections keep their rendered height (contain-intrinsic-size: auto).
 *
 * Gallery/logo srcset lives in scripts/apply-responsive-images.cjs.
 * Idempotent: a page that is already done is left byte-for-byte unchanged.
 */
'use strict';

const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');
const DEFAULT_PAGES = ['index.html', 'hudson-county-hub.html', 'bergen-county-hub.html', 'essex-county-hub.html', 'passaic-county-hub.html'];

const GOOGLE_FONT_LINKS = [
  '<link rel="preconnect" href="https://fonts.googleapis.com">',
  '<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>',
  '<link href="https://fonts.googleapis.com/css2?family=Bebas+Neue&family=DM+Sans:wght@300;400;500;600&display=swap" rel="stylesheet">',
];

const LATIN = 'U+0000-00FF, U+0131, U+0152-0153, U+02BB-02BC, U+02C6, U+02DA, U+02DC, U+0304, U+0308, U+0329, U+2000-206F, U+20AC, U+2122, U+2191, U+2193, U+2212, U+2215, U+FEFF, U+FFFD';
const LATIN_EXT = 'U+0100-02BA, U+02BD-02C5, U+02C7-02CC, U+02CE-02D7, U+02DD-02FF, U+0304, U+0308, U+0329, U+1D00-1DBF, U+1E00-1E9F, U+1EF2-1EFF, U+2020, U+20A0-20AB, U+20AD-20C4, U+2113, U+2C60-2C7F, U+A720-A7FF';
const fontFace = (family, weight, file, range) =>
  `@font-face{font-family:'${family}';font-style:normal;font-weight:${weight};font-display:swap;src:url(/assets/fonts/${file}) format('woff2');unicode-range:${range}}`;

const SELF_HOSTED_FONTS = [
  '<!-- Self-hosted fonts (SIL OFL 1.1, see scripts/apply-mobile-perf.cjs): no render-blocking third-party stylesheet. -->',
  '<link rel="preload" href="/assets/fonts/dm-sans-latin.woff2" as="font" type="font/woff2" crossorigin>',
  '<link rel="preload" href="/assets/fonts/bebas-neue-latin.woff2" as="font" type="font/woff2" crossorigin>',
  '<style>' +
    [
      fontFace('Bebas Neue', '400', 'bebas-neue-latin-ext.woff2', LATIN_EXT),
      fontFace('Bebas Neue', '400', 'bebas-neue-latin.woff2', LATIN),
      fontFace('DM Sans', '300 600', 'dm-sans-latin-ext.woff2', LATIN_EXT),
      fontFace('DM Sans', '300 600', 'dm-sans-latin.woff2', LATIN),
    ].join('') +
    '</style>',
];

const RUNTIME_FIRST = '<script src="assets/generated/cars-vehicle-catalog.generated.js"></script>';
const RUNTIME_LAST = '<script src="assets/travel-fee-client.js"></script>';
const BODY_ANCHOR = '<script src="/netlify/lib/admin-session-client.js"></script>';
const RUNTIME_NOTE =
  '<!-- Booking runtime: loaded here instead of <head> so it no longer blocks the first paint; still before every inline script that uses it. -->';

function selfHostFonts(html, nl) {
  const google = GOOGLE_FONT_LINKS.join(nl);
  if (!html.includes(google)) return html;
  return html.replace(google, SELF_HOSTED_FONTS.join(nl));
}

function moveBookingRuntime(html, nl, page) {
  const headEnd = html.indexOf('</head>');
  const first = html.indexOf(RUNTIME_FIRST);
  if (first < 0 || first > headEnd) return html; // already in <body> (or page has no booking runtime)
  const last = html.indexOf(RUNTIME_LAST, first);
  if (last < 0 || last > headEnd) throw new Error(`${page}: booking runtime block in <head> has no ${RUNTIME_LAST}`);
  const block = html.slice(first, last + RUNTIME_LAST.length);
  if (/<script>|<script(?![^>]*\bsrc=)[^>]*>/.test(block) || /<(?!script|\/script)[a-z]/i.test(block.replace(/\s+/g, ''))) {
    throw new Error(`${page}: booking runtime block must only hold external <script src> tags`);
  }
  const anchor = html.indexOf(BODY_ANCHOR);
  if (anchor < 0) throw new Error(`${page}: no ${BODY_ANCHOR} to anchor the booking runtime`);
  // Nothing executable may run between </head> and the anchor, or it would lose the globals.
  if (/<script(?![^>]*application\/ld\+json)/.test(html.slice(headEnd, anchor))) {
    throw new Error(`${page}: a <script> runs before ${BODY_ANCHOR}; moving the booking runtime would break it`);
  }
  const withoutBlock = html.slice(0, first) + html.slice(first + block.length).replace(/^\r?\n/, '');
  return withoutBlock.replace(BODY_ANCHOR, [RUNTIME_NOTE, block, BODY_ANCHOR].join(nl));
}

// content-visibility without "auto" in contain-intrinsic-size makes the browser
// forget the rendered height of off-screen sections (scroll jumps on the hub gallery).
function rememberSectionHeight(html) {
  return html.split('content-visibility:auto;contain-intrinsic-size:900px}').join('content-visibility:auto;contain-intrinsic-size:auto 900px}');
}

function transform(html, page = 'page') {
  const nl = html.includes('\r\n') ? '\r\n' : '\n';
  return rememberSectionHeight(moveBookingRuntime(selfHostFonts(html, nl), nl, page));
}

function main() {
  const args = process.argv.slice(2);
  const check = args.includes('--check');
  const pages = args.filter((a) => !a.startsWith('--'));
  let pending = 0;
  for (const page of pages.length ? pages : DEFAULT_PAGES) {
    const file = path.join(root, page);
    const html = fs.readFileSync(file, 'utf8');
    const out = transform(html, page);
    if (out === html) {
      console.log(`${page}: up to date`);
      continue;
    }
    pending++;
    if (check) console.log(`${page}: needs scripts/apply-mobile-perf.cjs`);
    else {
      fs.writeFileSync(file, out);
      console.log(`${page}: fonts self-hosted, booking runtime moved out of <head>`);
    }
  }
  if (check && pending) process.exit(1);
}

if (require.main === module) main();

module.exports = { transform, DEFAULT_PAGES, BODY_ANCHOR, RUNTIME_FIRST, SELF_HOSTED_FONTS };
