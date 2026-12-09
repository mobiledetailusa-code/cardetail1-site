#!/usr/bin/env node
/**
 * Add srcset/sizes to the shared gallery photos and the brand logo of public pages.
 *
 *   node scripts/apply-responsive-images.cjs            # homepage + Hudson + Bergen hubs
 *   node scripts/apply-responsive-images.cjs a.html …   # any other page with the same markup
 *   node scripts/apply-responsive-images.cjs --check    # exit 1 if a page still needs it
 *
 * Only <img> tags without a srcset are touched, and only candidates whose files
 * exist are listed (variants come from scripts/build-responsive-images.cjs).
 * The original `src` stays as the fallback and as the widest candidate, so
 * nothing changes for a browser that ignores srcset. Idempotent.
 */
'use strict';

const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');
const DEFAULT_PAGES = ['index.html', 'hudson-county-hub.html', 'bergen-county-hub.html', 'essex-county-hub.html', 'passaic-county-hub.html'];

/** Card-width photos: one column under 900px (homepage carousel + hub grid), ≤540px above. */
const SIZES_CARD = '(max-width: 899px) calc(100vw - 32px), 540px';
/** First cell of the luxury collage spans the card on phones; the rest are half-width cells. */
const SIZES_COLLAGE_FIRST = '(max-width: 768px) calc(100vw - 32px), 180px';
const SIZES_COLLAGE_CELL = '(max-width: 768px) 50vw, 180px';
/** Logo is drawn 36–92 CSS px tall at 520×261 → 72–184 CSS px wide. */
const SIZES_LOGO_NAV = '(max-width: 768px) 84px, 104px';
const SIZES_LOGO_HERO = '(max-width: 768px) 140px, 184px';

const GALLERY_WIDTHS = [480, 800, 1080];
const LOGO = 'assets/cardetail1-logo.webp';
const LOGO_WIDTHS = [260, 390];

const GALLERY_SRC = /^assets\/(before-after|showcase)\/[^/]+\.webp$/;
const VARIANT_SRC = /-\d{3,4}\.webp$/;
const IMG_TAG = /<img\b[^>]*>/g;
const COLLAGE_FIRST = /(<div class="ba-collage"[^>]*>\s*<div class="ba-collage-cell">\s*)(<img\b[^>]*>)/g;
const COLLAGE_CELL = /(<div class="ba-collage-cell">\s*)(<img\b[^>]*>)/g;
const SRCSET_ATTR = /\ssrcset=/g;

const exists = (rel) => fs.existsSync(path.join(root, rel));
const attr = (tag, name) => (tag.match(new RegExp(`\\s${name}="([^"]*)"`)) || [])[1];

function srcsetFor(src, widths, fullWidth) {
  const parts = widths
    .map((w) => ({ w, f: src.replace(/\.webp$/, `-${w}.webp`) }))
    .filter(({ w, f }) => w < fullWidth && exists(f))
    .map(({ w, f }) => `${f} ${w}w`);
  if (!parts.length) return null;
  parts.push(`${src} ${fullWidth}w`);
  return parts.join(', ');
}

function addSrcset(tag, srcset, sizes) {
  if (!srcset || /\ssrcset=/.test(tag)) return tag;
  return tag.replace(/\ssrc="([^"]*)"/, ` src="$1" srcset="${srcset}" sizes="${sizes}"`);
}

function galleryTag(tag, sizes) {
  const src = attr(tag, 'src');
  if (!src || !GALLERY_SRC.test(src) || VARIANT_SRC.test(src)) return tag;
  const full = Number(attr(tag, 'width')) || 1400;
  return addSrcset(tag, srcsetFor(src, GALLERY_WIDTHS, full), sizes);
}

function logoTag(tag) {
  const cls = attr(tag, 'class') || '';
  // The footer must stay byte-identical to the canonical public footer partial
  // (tests/my-garage-precommit.test.js); it is lazy and below the fold anyway.
  if (/foot-logo-img/.test(cls)) return tag;
  const sizes = /nav-logo-img/.test(cls) ? SIZES_LOGO_NAV : SIZES_LOGO_HERO;
  return addSrcset(tag, srcsetFor(LOGO, LOGO_WIDTHS, 520), sizes);
}

function transform(html) {
  let out = html;
  // 1. first collage cell (full card width on phones), 2. the other collage cells
  out = out.replace(COLLAGE_FIRST, (m, pre, tag) => pre + galleryTag(tag, SIZES_COLLAGE_FIRST));
  out = out.replace(COLLAGE_CELL, (m, pre, tag) => pre + galleryTag(tag, SIZES_COLLAGE_CELL));
  // 3. every other gallery photo is card width, 4. the logo is sized by placement
  out = out.replace(IMG_TAG, (tag) => (attr(tag, 'src') === LOGO ? logoTag(tag) : galleryTag(tag, SIZES_CARD)));
  return out;
}

function main() {
  const args = process.argv.slice(2);
  const check = args.includes('--check');
  const pages = args.filter((a) => !a.startsWith('--'));
  let pending = 0;
  for (const page of pages.length ? pages : DEFAULT_PAGES) {
    const file = path.join(root, page);
    const html = fs.readFileSync(file, 'utf8');
    const out = transform(html);
    if (out === html) {
      console.log(`${page}: up to date`);
      continue;
    }
    const added = (out.match(SRCSET_ATTR) || []).length - (html.match(SRCSET_ATTR) || []).length;
    pending += added;
    if (check) console.log(`${page}: ${added} image(s) missing srcset`);
    else {
      fs.writeFileSync(file, out);
      console.log(`${page}: srcset added to ${added} image(s)`);
    }
  }
  if (check && pending) process.exit(1);
}

if (require.main === module) main();

module.exports = { transform, DEFAULT_PAGES };
