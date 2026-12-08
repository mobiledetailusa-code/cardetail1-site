#!/usr/bin/env node
/**
 * Build responsive WebP variants for the shared public-page images.
 *
 *   npx -p sharp node scripts/build-responsive-images.cjs          # write missing variants
 *   npx -p sharp node scripts/build-responsive-images.cjs --force  # rebuild every variant
 *
 * The original full-size files are never modified: they stay the `1400w`
 * (gallery) / `520w` (logo) candidate and the `src` fallback, so a browser
 * without srcset support, or a wide/high-DPR screen, gets exactly what it got
 * before. Narrow screens pick a smaller, re-encoded variant instead.
 *
 * Sources: the JPG master next to each WebP when one exists (it is the
 * higher-fidelity copy), otherwise the WebP itself. Never upscales.
 *
 * Output names are `<name>-<width>.webp`; scripts/apply-responsive-images.cjs
 * writes the matching srcset/sizes into the pages.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const sharp = require('sharp');

const root = path.join(__dirname, '..');
const force = process.argv.includes('--force');

/** Gallery photos: before/after compare cards and showcase cards. */
const GALLERY_DIRS = ['assets/before-after', 'assets/showcase'];
const GALLERY_WIDTHS = [480, 800, 1080];
/** Photo quality: high enough that paint gloss and interior texture stay authentic. */
const GALLERY_QUALITY = 80;

/** Brand logo (alpha). Rendered 36–92 CSS px tall ≈ 72–184 CSS px wide. */
const LOGO = 'assets/cardetail1-logo.webp';
const LOGO_WIDTHS = [260, 390];

const variantName = (file, w) => file.replace(/\.webp$/, `-${w}.webp`);
const isVariant = (name) => /-\d{3,4}\.webp$/.test(name);

async function build(srcFile, outFile, width, opts) {
  if (!force && fs.existsSync(outFile)) return null;
  const meta = await sharp(srcFile).metadata();
  if (meta.width <= width) return null; // never upscale; the original already covers it
  await sharp(srcFile)
    .rotate()
    .resize({ width, withoutEnlargement: true })
    .webp(opts)
    .toFile(outFile);
  return fs.statSync(outFile).size;
}

(async () => {
  let written = 0;
  for (const dir of GALLERY_DIRS) {
    const abs = path.join(root, dir);
    for (const name of fs.readdirSync(abs).sort()) {
      if (!name.endsWith('.webp') || isVariant(name)) continue;
      const webp = path.join(abs, name);
      const jpg = webp.replace(/\.webp$/, '.jpg');
      const src = fs.existsSync(jpg) ? jpg : webp;
      for (const w of GALLERY_WIDTHS) {
        const out = variantName(webp, w);
        const size = await build(src, out, w, { quality: GALLERY_QUALITY, effort: 6, smartSubsample: true });
        if (size != null) {
          written++;
          console.log(`${path.relative(root, out)}  ${(size / 1024).toFixed(1)} KB`);
        }
      }
    }
  }
  const logo = path.join(root, LOGO);
  for (const w of LOGO_WIDTHS) {
    const out = variantName(logo, w);
    const size = await build(logo, out, w, { quality: 90, alphaQuality: 100, effort: 6 });
    if (size != null) {
      written++;
      console.log(`${path.relative(root, out)}  ${(size / 1024).toFixed(1)} KB`);
    }
  }
  console.log(`${written} variant(s) written${force ? ' (forced)' : ''}.`);
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
