/**
 * Coverage and travel-fee disclosure for municipal landing pages.
 *
 * A town page may only be published when every residential ZIP listed for it in
 * data/geo/municipal-registry.json (entry.zips) is:
 *   - inside the travel route (netlify/lib/travel-fee.js resolveTravelForZip inRange),
 *   - Census-verified (auto-confirm-geography verifiedZips), and
 *   - not held for an owner pricing decision in the ZIP reconciliation
 *     (status excluded_commercial_decision / excluded_rounding_flip).
 * Travel fees and bridge surcharges are allowed: they are read from the same
 * server function the booking form and submit-booking use, and disclosed per ZIP.
 * Nothing here decides a price; it only reports what the server will charge.
 *
 * postalOnlyZips (PO-box / unique ZIPs with no Census ZCTA) are never priced or
 * located; the page only tells the customer to enter the ZIP where the car is parked.
 * Automatic-confirmation eligibility is not a publication requirement and is not shown.
 */
'use strict';

const UNRESOLVED_STATUSES = new Set(['excluded_commercial_decision', 'excluded_rounding_flip']);

function loadReconciliationStatus(fs, file) {
  const map = new Map();
  for (const line of fs.readFileSync(file, 'utf8').trim().split(/\r?\n/).slice(1)) {
    const c = line.split(',');
    map.set(c[0], c[1]);
  }
  return map;
}

/** Server-side travel terms for one ZIP, or a reason it cannot be published. */
function zipTerms(zip, deps) {
  const t = deps.resolveTravelForZip(zip);
  if (!t || !t.inRange) return { zip, error: 'outside the travel route' };
  const status = deps.status.get(zip);
  if (UNRESOLVED_STATUSES.has(status)) return { zip, error: `pricing held for an owner decision (${status})` };
  if (!deps.verified.has(zip)) return { zip, error: 'coordinate not verified against the Census' };
  const fee = Number(t.fee) || 0;
  const bridge = Number(t.bridgeSurcharge) || 0;
  return { zip, fee, bridge, travel: fee - bridge };
}

/** All ZIP terms for a registry entry; throws with every problem when any ZIP is unresolved. */
function townCoverage(entry, deps) {
  const zips = entry.zips && entry.zips.length ? entry.zips : [entry.zip];
  if (!zips.includes(entry.zip)) throw new Error(`${entry.key}: page ZIP ${entry.zip} is not in its zips list`);
  const postal = entry.postalOnlyZips || [];
  for (const z of postal) {
    if (zips.includes(z)) throw new Error(`${entry.key}: ${z} is listed as both residential and postal-only`);
    if (deps.status.get(z) !== 'non_zcta_unverifiable') throw new Error(`${entry.key}: postal-only ZIP ${z} has a Census ZCTA; list it under zips`);
  }
  const terms = zips.map((z) => zipTerms(z, deps));
  const bad = terms.filter((t) => t.error);
  if (bad.length) {
    throw new Error(`${entry.key}: unresolved coverage or pricing — ${bad.map((t) => `${t.zip} ${t.error}`).join('; ')}`);
  }
  return { key: entry.key, zips: terms, postalOnly: postal, allFree: terms.every((t) => t.fee === 0) };
}

const money = (n) => `$${n}`;
function listZips(zips) {
  if (zips.length <= 2) return zips.join(' and ');
  return `${zips.slice(0, -1).join(', ')} and ${zips[zips.length - 1]}`;
}

/** One sentence per fee level, in ZIP order. */
function feeDisclosure(cov, townName) {
  const groups = new Map();
  for (const t of cov.zips) {
    const label = t.fee === 0
      ? 'no travel fee'
      : t.bridge
        ? `a ${money(t.fee)} travel charge (${t.travel ? `${money(t.travel)} mileage plus ` : ''}${money(t.bridge)} bridge/toll surcharge)`
        : `a ${money(t.fee)} travel fee`;
    if (!groups.has(label)) groups.set(label, []);
    groups.get(label).push(t.zip);
  }
  const parts = [...groups].map(([label, zips]) => {
    const subject = cov.zips.length === 1 ? `ZIP ${zips[0]}` : zips.length === cov.zips.length ? `Every ${townName} ZIP (${listZips(zips)})` : `ZIP${zips.length > 1 ? 's' : ''} ${listZips(zips)}`;
    return `${subject} ${zips.length > 1 && !subject.startsWith('Every') ? 'have' : 'has'} ${label}`;
  });
  let text = `${parts.join('; ')}.`;
  if (!cov.allFree) text += ' The booking form adds the charge for your ZIP to the total before you send the request.';
  if (cov.postalOnly.length) {
    text += ` ${listZips(cov.postalOnly)} ${cov.postalOnly.length > 1 ? 'are PO-box ZIPs' : 'is a PO-box ZIP'}: enter the ZIP where the car will be parked.`;
  }
  return text;
}

/** Short trust-strip label for the page ZIP. */
function primaryFeeLabel(cov, zip) {
  const t = cov.zips.find((x) => x.zip === zip);
  return t.fee === 0 ? 'no travel fee' : `${money(t.fee)} travel fee`;
}

/** Copy that promises "no travel/mileage fee" must be true for every listed ZIP. */
const NO_FEE_CLAIM = /\bno (?:travel|mileage) fee\b|\bwith no (?:travel|mileage) fee\b|\bno extra (?:travel|mileage)\b/i;
function assertCopyMatchesFees(key, texts, cov) {
  if (cov.allFree) return;
  const hit = texts.find((t) => NO_FEE_CLAIM.test(t));
  if (hit) throw new Error(`${key}: copy claims no travel fee but a ZIP is charged: "${hit.slice(0, 80)}"`);
}

module.exports = {
  UNRESOLVED_STATUSES,
  loadReconciliationStatus,
  zipTerms,
  townCoverage,
  feeDisclosure,
  primaryFeeLabel,
  assertCopyMatchesFees,
  NO_FEE_CLAIM,
};
