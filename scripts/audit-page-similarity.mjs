#!/usr/bin/env node
// Read-only audit: visible-text overlap between published municipal and hub pages.
// Overlap = shared 5-word shingles / shingles of the smaller page. Writes nothing.
//   node scripts/audit-page-similarity.mjs [--top 15] [--json]
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '..');
const args = process.argv.slice(2);
const top = Number(args[args.indexOf('--top') + 1]) || 15;
const registry = JSON.parse(fs.readFileSync(path.join(root, 'data/geo/municipal-registry.json'), 'utf8'));

export function visibleText(html) {
  return html
    .replace(/<head[\s\S]*?<\/head>/i, ' ')
    .replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>|<!--[\s\S]*?-->/g, ' ')
    .replace(/<(nav|footer)[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&[a-z#0-9]+;/gi, ' ')
    .toLowerCase();
}

export function shingles(text, n = 5) {
  const w = text.match(/[a-z0-9']+/g) || [];
  const out = new Set();
  for (let i = 0; i + n <= w.length; i++) out.add(w.slice(i, i + n).join(' '));
  return out;
}

export function overlap(a, b) {
  let shared = 0;
  for (const x of a) if (b.has(x)) shared++;
  return shared / Math.max(1, Math.min(a.size, b.size));
}

function pages() {
  const list = [];
  const all = Object.values(registry).find(Array.isArray) || [];
  for (const m of all) {
    if (m.status !== 'published' || m.template !== 'municipal') continue;
    const file = `${m.slug || m.key}-mobile-detailing.html`;
    if (fs.existsSync(path.join(root, file))) list.push({ group: 'municipal', county: m.county, file });
  }
  for (const c of Object.values(registry.counties || {})) {
    if (!c.hub) continue;
    const file = `${c.hub.replace(/^\//, '')}.html`;
    if (fs.existsSync(path.join(root, file))) list.push({ group: 'hub', county: c.name, file });
  }
  return list.map((p) => ({ ...p, sh: shingles(visibleText(fs.readFileSync(path.join(root, p.file), 'utf8'))) }));
}

function main() {
const ps = pages();
const pairs = [];
for (let i = 0; i < ps.length; i++) {
  for (let j = i + 1; j < ps.length; j++) {
    if (ps[i].group !== ps[j].group) continue;
    pairs.push({ a: ps[i].file, b: ps[j].file, group: ps[i].group, overlap: overlap(ps[i].sh, ps[j].sh) });
  }
}
pairs.sort((x, y) => y.overlap - x.overlap);
const byGroup = {};
for (const p of pairs) (byGroup[p.group] ||= []).push(p.overlap);
const summary = Object.fromEntries(Object.entries(byGroup).map(([g, v]) => [g, {
  pages: ps.filter((p) => p.group === g).length,
  meanOverlap: +(v.reduce((s, x) => s + x, 0) / v.length).toFixed(3),
  maxOverlap: +Math.max(...v).toFixed(3),
}]));
if (args.includes('--json')) {
  console.log(JSON.stringify({ summary, top: pairs.slice(0, top) }, null, 2));
} else {
  console.log(summary);
  for (const p of pairs.slice(0, top)) console.log(`${(p.overlap * 100).toFixed(0)}%  ${p.a}  ~  ${p.b}`);
}
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
