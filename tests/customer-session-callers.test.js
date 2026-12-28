'use strict';

/**
 * Every place that mints a customer session is listed here and states the
 * basis of the session's account authority. A new caller must be reviewed and
 * added on purpose, never inherit the default.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const ALLOWED = {
  'netlify/functions/customer-appointment-access.js': { calls: 2, basis: true },
  'netlify/functions/customer-portal-auth.js': { calls: 1, basis: true },
  // Disabled unless its secret is set; synthetic identities only.
  'netlify/functions/qa-customer-identity-smoke.js': { calls: 1, basis: false },
};

function walk(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name.startsWith('.')) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, out);
    else if (entry.name.endsWith('.js') || entry.name.endsWith('.mjs') || entry.name.endsWith('.cjs')) out.push(full);
  }
  return out;
}

function callSites(source) {
  const sites = [];
  const re = /createAccountSession\(\{/g;
  let m;
  while ((m = re.exec(source))) {
    let depth = 0;
    let i = m.index + m[0].length - 1;
    for (; i < source.length; i += 1) {
      if (source[i] === '{') depth += 1;
      else if (source[i] === '}') { depth -= 1; if (depth === 0) break; }
    }
    sites.push(source.slice(m.index, i + 1));
  }
  return sites;
}

test('only reviewed callers mint customer sessions, each naming its basis', () => {
  const found = {};
  for (const file of walk(path.join(ROOT, 'netlify'))) {
    const rel = path.relative(ROOT, file).split(path.sep).join('/');
    if (rel === 'netlify/lib/customer-session.js') continue;
    const source = fs.readFileSync(file, 'utf8');
    if (!source.includes('createAccountSession(')) continue;
    found[rel] = callSites(source);
  }
  assert.deepEqual(Object.keys(found).sort(), Object.keys(ALLOWED).sort(), 'session minting callers changed: review and update this list');
  for (const [rel, rule] of Object.entries(ALLOWED)) {
    assert.equal(found[rel].length, rule.calls, `${rel}: number of session mints`);
    if (rule.basis) {
      for (const site of found[rel]) assert.match(site, /\bbasis\s*:/, `${rel}: a session mint must state its basis`);
    }
  }
});

test('the session record only accepts a known basis', () => {
  const source = fs.readFileSync(path.join(ROOT, 'netlify/lib/customer-session.js'), 'utf8');
  assert.match(source, /\['verified_login', 'booking_contact', 'issued'\]\.includes\(basis\)/);
});
