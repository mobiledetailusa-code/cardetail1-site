const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

// #427: the public identity is a Bergen County, NJ service-area business, not a
// single-town base. The trucks meta description still said "from Palisades Park".
test('trucks page meta description does not name a single-town base', () => {
  const html = fs.readFileSync(path.join(__dirname, '..', 'trucks-detailing.html'), 'utf8');
  const desc = html.match(/<meta name="description" content="([^"]+)"/)[1];
  assert.doesNotMatch(desc, /Palisades Park/);
  assert.match(desc, /Bergen County, NJ/);
  assert.ok(desc.length <= 160, `description is ${desc.length} chars`);
});
