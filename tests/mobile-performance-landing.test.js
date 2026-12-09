'use strict';

// Mobile performance guards for the ad landing pages (homepage, Hudson and Bergen
// hubs). Lighthouse mobile showed the first paint waiting on a third-party font
// stylesheet and ~16 synchronous scripts in <head>, phones downloading two hero
// crops, and the hub gallery pulling 1400px photos into ~380px cards (4.4 MB on
// the Hudson hub). These tests keep those regressions from coming back without
// pinning anything the booking entry, consent or attribution depend on.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const root = path.join(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');
const PAGES = ['index.html', 'hudson-county-hub.html', 'bergen-county-hub.html', 'essex-county-hub.html', 'passaic-county-hub.html'];
const headOf = (html) => html.slice(0, html.indexOf('</head>'));
const bodyOf = (html) => html.slice(html.indexOf('<body'));

test('no third-party font stylesheet blocks the first paint; fonts are self-hosted', () => {
  for (const file of ['dm-sans-latin.woff2', 'dm-sans-latin-ext.woff2', 'bebas-neue-latin.woff2', 'bebas-neue-latin-ext.woff2']) {
    const buf = fs.readFileSync(path.join(root, 'assets/fonts', file));
    assert.equal(buf.subarray(0, 4).toString('latin1'), 'wOF2', `${file} must be WOFF2`);
  }
  for (const page of PAGES) {
    const head = headOf(read(page));
    assert.doesNotMatch(head, /fonts\.googleapis\.com|fonts\.gstatic\.com/, `${page}: Google Fonts is render-blocking`);
    assert.match(head, /<link rel="preload" href="\/assets\/fonts\/dm-sans-latin\.woff2" as="font" type="font\/woff2" crossorigin>/, page);
    assert.match(head, /@font-face\{font-family:'DM Sans';[^}]*font-weight:300 600;font-display:swap;src:url\(\/assets\/fonts\/dm-sans-latin\.woff2\)/, page);
    assert.match(head, /@font-face\{font-family:'Bebas Neue';[^}]*font-display:swap;src:url\(\/assets\/fonts\/bebas-neue-latin\.woff2\)/, page);
  }
});

test('<head> holds no synchronous external script; the booking runtime loads before its first user', () => {
  for (const page of PAGES) {
    const html = read(page);
    const syncInHead = [...headOf(html).matchAll(/<script\b[^>]*\bsrc="([^"]+)"[^>]*>/g)].filter((m) => !/\b(defer|async)\b/.test(m[0]));
    assert.deepEqual(syncInHead.map((m) => m[1]), [], `${page}: render-blocking scripts in <head>`);

    const body = bodyOf(html);
    const order = [
      'assets/generated/cars-vehicle-catalog.generated.js',
      'assets/vehicle-catalog.js',
      'assets/booking-vehicle-summary.js',
      'assets/travel-fee-client.js',
      '/netlify/lib/admin-session-client.js',
    ].map((src) => body.indexOf(`<script src="${src}"`));
    assert.ok(order.every((i) => i > 0), `${page}: booking runtime missing from <body>`);
    assert.deepEqual([...order].sort((a, b) => a - b), order, `${page}: booking runtime order changed`);
    // the first inline script (openBooking, ZIP gate, …) must still come after the runtime
    const firstInline = body.search(/<script>/);
    assert.ok(firstInline > order[order.length - 1], `${page}: an inline script now runs before the booking runtime`);
    // consent + attribution still load in the body, after the runtime
    assert.ok(body.indexOf('<script src="assets/consent-manager.js"></script>') > order[3], page);
    assert.ok(body.indexOf('<script src="assets/revenue-events.js"></script>') > order[3], page);
  }
});

test('homepage hero: one media-scoped preload per <picture> branch (no duplicate crop on phones)', () => {
  const head = headOf(read('index.html'));
  const preloads = [...head.matchAll(/<link rel="preload" as="image"[^>]*>/g)].map((m) => m[0]);
  assert.equal(preloads.length, 2);
  const [mobile, desktop] = preloads;
  assert.match(mobile, /media="\(max-width: 768px\)"/);
  assert.match(mobile, /fetchpriority="high"/);
  assert.doesNotMatch(mobile, /homepage-hero-(1280|1671)/, 'phones must not preload the desktop crop');
  assert.match(desktop, /media="\(min-width: 769px\)"/);
  assert.doesNotMatch(desktop, /homepage-hero-mobile/, 'desktop must not preload the mobile crop');
  // the <picture> switches at the same breakpoint
  assert.match(read('index.html'), /<source\s+media="\(max-width: 768px\)"\s+type="image\/avif"\s+srcset="assets\/hero\/homepage-hero-mobile-800\.avif 800w/);
});

test('gallery photos and logo ship responsive candidates that exist on disk', () => {
  for (const page of PAGES) {
    const html = read(page);
    const imgs = [...html.matchAll(/<img\b[^>]*\bsrc="(assets\/(?:before-after|showcase)\/[^"]+|assets\/cardetail1-logo\.webp)"[^>]*>/g)];
    assert.ok(imgs.length >= 20, `${page}: expected the shared gallery`);
    for (const [tag, src] of imgs) {
      if (/foot-logo-img/.test(tag)) continue; // canonical footer partial, lazy
      const srcset = (tag.match(/\ssrcset="([^"]+)"/) || [])[1];
      assert.ok(srcset, `${page}: ${src} has no srcset`);
      assert.match(tag, /\ssizes="[^"]+"/, `${page}: ${src} has no sizes`);
      assert.match(tag, /\swidth="\d+" height="\d+"/, `${page}: ${src} lost its intrinsic size (CLS)`);
      const candidates = srcset.split(',').map((c) => c.trim().split(/\s+/));
      assert.ok(candidates.some(([f]) => f === src), `${page}: ${src} must stay the widest candidate`);
      for (const [file, w] of candidates) {
        assert.match(w, /^\d+w$/);
        assert.ok(fs.existsSync(path.join(root, file)), `${page}: missing ${file}`);
      }
    }
    // below-the-fold gallery stays lazy
    for (const [tag] of [...html.matchAll(/<img\b[^>]*\bsrc="assets\/(?:before-after|showcase)\/[^"]+"[^>]*>/g)]) {
      assert.match(tag, /loading="lazy"/);
    }
  }
});

test('page fixes are reproducible by the shared scripts (future hubs)', () => {
  for (const script of ['scripts/apply-mobile-perf.cjs', 'scripts/apply-responsive-images.cjs']) {
    const run = spawnSync(process.execPath, [script, '--check'], { cwd: root, encoding: 'utf8' });
    assert.equal(run.status, 0, `${script} --check:\n${run.stdout}${run.stderr}`);
  }
});

test('off-screen sections remember their rendered height (no scroll jump on the long hub gallery)', () => {
  for (const page of PAGES) {
    const html = read(page);
    assert.doesNotMatch(html, /contain-intrinsic-size:\d+px/, `${page}: use "auto <size>" so content-visibility keeps the real height`);
    assert.match(html, /\.ba-section[^{]*\{content-visibility:auto;contain-intrinsic-size:auto 900px\}/, page);
  }
});

test('review carousel dots are 24px touch targets with the same 7px visual dot', () => {
  for (const page of PAGES) {
    const html = read(page);
    assert.match(html, /\.rv-dot\{position:relative;width:24px;height:24px;/, page);
    assert.match(html, /\.rv-dot::before\{content:'';position:absolute;[^}]*width:7px;height:7px;/, page);
  }
  assert.doesNotMatch(read('index.html'), /id="ba-dots" role="tablist"/, 'gallery dots are buttons, not tabs');
});
