#!/usr/bin/env node
/**
 * Read-only on-page SEO audit for the county hubs (before/after evidence).
 *
 * Measures what a crawler sees on each page: title and description lengths,
 * H1/H2 outline, visible word count, internal links by kind, JSON-LD types,
 * and how much of the visible text is shared with the homepage and with the
 * other hubs (5-word shingles, Jaccard).
 *
 *   node scripts/seo-hub-audit.mjs                 # table
 *   node scripts/seo-hub-audit.mjs --json          # machine-readable
 *   node scripts/seo-hub-audit.mjs --ref <git-ref> # read files at a commit
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const root = path.resolve(import.meta.dirname, '..');
const args = process.argv.slice(2);
const asJson = args.includes('--json');
const refIdx = args.indexOf('--ref');
const ref = refIdx >= 0 ? args[refIdx + 1] : null;

export const HUBS = [
  'bergen-county-hub.html', 'hudson-county-hub.html', 'morris-county-hub.html',
  'essex-county-hub.html', 'passaic-county-hub.html',
];
const HOME = 'index.html';

function read(file) {
  if (!ref) return fs.readFileSync(path.join(root, file), 'utf8');
  return execFileSync('git', ['show', `${ref}:${file}`], { cwd: root, encoding: 'utf8', maxBuffer: 64 << 20 });
}

const decode = (s) => s.replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&#39;|&rsquo;|&apos;/g, "'")
  .replace(/&quot;/g, '"').replace(/&mdash;/g, '—').replace(/&ndash;/g, '–').replace(/&middot;/g, '·')
  .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)));

/** Visible copy only: drops scripts, styles, SVG, comments and the booking/login overlays. */
export function visibleText(html) {
  let body = html.slice(Math.max(0, html.indexOf('<body')));
  // Booking / login overlays are app UI, hidden until opened; not page copy.
  const cut = body.search(/<!-- LOGIN MODAL -->|<div[^>]+id="bk-ov"/);
  if (cut > 0) body = body.slice(0, cut);
  return decode(body
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<(script|style|noscript|svg|template)\b[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<[^>]+>/g, ' '))
    .replace(/\s+/g, ' ').trim();
}

export function shingles(text, n = 5) {
  const w = text.toLowerCase().replace(/[^a-z0-9$' ]+/g, ' ').split(/\s+/).filter(Boolean);
  const set = new Set();
  for (let i = 0; i + n <= w.length; i++) set.add(w.slice(i, i + n).join(' '));
  return set;
}
export function jaccard(a, b) {
  let inter = 0;
  for (const x of a) if (b.has(x)) inter++;
  const uni = a.size + b.size - inter;
  return uni ? inter / uni : 0;
}
/** Share of this page's shingles that also appear on any other page in `others`. */
function sharedShare(a, others) {
  let shared = 0;
  for (const x of a) if (others.some((o) => o.has(x))) shared++;
  return a.size ? shared / a.size : 0;
}

const CITY_RE = /-mobile-detailing$/;
const SERVICE = new Set(['/boats-detailing', '/rv-detailing', '/powersports-detailing', '/trucks-detailing', '/fleet-services',
  '/multi-vehicle-detailing', '/ceramic-coating']);

export function audit(html) {
  const head = html.slice(0, Math.max(0, html.indexOf('<body')) || html.length);
  const pick = (re) => { const m = head.match(re); return m ? decode(m[1]).trim() : ''; };
  const title = pick(/<title>([^<]*)<\/title>/);
  const description = pick(/<meta name="description" content="([^"]*)"/);
  const canonical = pick(/<link rel="canonical" href="([^"]*)"/);
  const body = html.slice(Math.max(0, html.indexOf('<body')));
  const visibleBody = body.split(/<!-- LOGIN MODAL -->|<div[^>]+id="bk-ov"/)[0];
  const heads = (tag) => [...visibleBody.matchAll(new RegExp(`<${tag}\\b[^>]*>([\\s\\S]*?)<\\/${tag}>`, 'gi'))]
    .map((m) => decode(m[1].replace(/<br\s*\/?>/gi, ' ').replace(/<[^>]+>/g, '')).replace(/\s+/g, ' ').trim());
  const hrefs = [...visibleBody.matchAll(/<a\b[^>]*href="([^"#]*)(?:#[^"]*)?"/gi)].map((m) => m[1])
    .filter((h) => h.startsWith('/') && !h.startsWith('//'))
    .map((h) => h.replace(/\.html$/, '').replace(/\?.*$/, ''));
  const uniq = [...new Set(hrefs)];
  const ld = [...html.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)].flatMap((m) => {
    try {
      const j = JSON.parse(m[1]);
      const items = Array.isArray(j) ? j : j['@graph'] || [j];
      return items.map((x) => x['@type']).flat();
    } catch { return ['INVALID']; }
  });
  const faq = [...html.matchAll(/"@type"\s*:\s*"Question"/g)].length;
  const text = visibleText(html);
  return {
    title, titleLen: title.length, description, descLen: description.length, canonical,
    h1: heads('h1'), h2: heads('h2'),
    words: text.split(/\s+/).filter(Boolean).length,
    links: {
      city: uniq.filter((h) => CITY_RE.test(h)).length,
      hub: uniq.filter((h) => /-hub$/.test(h)).length,
      service: uniq.filter((h) => SERVICE.has(h)).length,
      total: uniq.length,
    },
    jsonLd: [...new Set(ld)].sort(), faqQuestions: faq,
    text,
  };
}

export function run() {
  const pages = Object.fromEntries([HOME, ...HUBS].map((f) => [f, audit(read(f))]));
  const sh = Object.fromEntries(Object.entries(pages).map(([f, p]) => [f, shingles(p.text)]));
  const rows = HUBS.map((f) => {
    const p = pages[f];
    const otherHubs = HUBS.filter((x) => x !== f).map((x) => sh[x]);
    const maxHub = Math.max(...HUBS.filter((x) => x !== f).map((x) => jaccard(sh[f], sh[x])));
    return {
      page: f.replace('.html', ''), title: p.title, titleLen: p.titleLen, descLen: p.descLen, h1: p.h1.join(' | '),
      h2: p.h2.length, words: p.words,
      jaccardHome: +jaccard(sh[f], sh[HOME]).toFixed(3),
      jaccardMaxHub: +maxHub.toFixed(3),
      sharedWithHomeOrHubs: +sharedShare(sh[f], [sh[HOME], ...otherHubs]).toFixed(3),
      cityLinks: p.links.city, hubLinks: p.links.hub, serviceLinks: p.links.service,
      jsonLd: p.jsonLd.join(','), faq: p.faqQuestions,
    };
  });
  const home = pages[HOME];
  return { ref: ref || 'worktree', home: { title: home.title, h1: home.h1.join(' | '), hubLinks: home.links.hub }, rows };
}

if (process.argv[1] && path.resolve(process.argv[1]) === import.meta.filename) {
  const r = run();
  if (asJson) {
    process.stdout.write(JSON.stringify(r, null, 2) + '\n');
  } else {
    console.log(`ref ${r.ref}  home title "${r.home.title}"  home→hub links ${r.home.hubLinks}`);
    for (const x of r.rows) {
      console.log(`${x.page.padEnd(18)} words ${String(x.words).padStart(5)}  J(home) ${x.jaccardHome}  J(maxHub) ${x.jaccardMaxHub}  shared ${x.sharedWithHomeOrHubs}  title ${x.titleLen}c  desc ${x.descLen}c  h2 ${x.h2}  links city/hub/svc ${x.cityLinks}/${x.hubLinks}/${x.serviceLinks}  faq ${x.faq}  ld [${x.jsonLd}]`);
      console.log(`${''.padEnd(18)} "${x.title}"`);
    }
  }
}
