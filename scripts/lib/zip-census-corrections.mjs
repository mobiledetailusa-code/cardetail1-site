/**
 * Verified Census ZCTA coordinate corrections for the travel ZIP table.
 *
 * Single source for both scripts/build-zip-coords.mjs (regeneration) and
 * scripts/apply-census-zip-coords.mjs (in-place patch / --check), so a rebuild from the
 * upstream CSV can never silently put the pre-correction coordinates back.
 *
 * Provenance: 2020 Census ZIP Code Tabulation Area interior points (INTPTLAT/INTPTLON),
 * read 2026-12-08 from TIGERweb PUMA_TAD_TAZ_UGA_ZCTA/MapServer/7. Each row records the
 * old point, the Census point, the shift, and the fee that must stay unchanged.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

export const CENSUS_CORRECTIONS_MANIFEST = path.join(ROOT, 'docs/data/zip-census-coord-corrections-2026-12-08.csv');

/** Map zip -> [lat, lon] exactly as written into the packed tables. */
export function loadCensusCorrections(file = CENSUS_CORRECTIONS_MANIFEST) {
  const out = new Map();
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/).slice(1)) {
    if (!line.trim()) continue;
    const [zip, , , lat, lon] = line.split(',');
    if (!/^\d{5}$/.test(zip)) throw new Error(`bad manifest ZIP: ${zip}`);
    const la = Number(lat);
    const lo = Number(lon);
    if (!Number.isFinite(la) || !Number.isFinite(lo)) throw new Error(`bad manifest point for ${zip}`);
    out.set(zip, [la, lo]);
  }
  return out;
}

/**
 * Overwrites corrected ZIPs in a Map zip -> [lat, lon]. Only ZIPs already present are
 * touched: a correction never adds a ZIP, so it can never widen the service area.
 */
export function overlayCensusCorrections(kept, corrections = loadCensusCorrections()) {
  let applied = 0;
  for (const [zip, point] of corrections) {
    if (!kept.has(zip)) continue;
    kept.set(zip, point);
    applied += 1;
  }
  return applied;
}
