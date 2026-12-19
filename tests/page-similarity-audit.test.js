const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const load = () => import(pathToFileURL(path.join(__dirname, '..', 'scripts', 'audit-page-similarity.mjs')).href);

test('visible text drops head, scripts, styles, nav, footer and comments', async () => {
  const { visibleText } = await load();
  const html = '<html><head><title>T</title></head><body><nav>menu</nav><!-- c --><script>x()</script><style>a{}</style><p>Hello <b>World</b></p><footer>f</footer></body></html>';
  assert.equal(visibleText(html).replace(/\s+/g, ' ').trim(), 'hello world');
});

test('overlap is shared shingles over the smaller page', async () => {
  const { shingles, overlap } = await load();
  const a = shingles('one two three four five six');
  const b = shingles('one two three four five seven eight');
  assert.equal(a.size, 2);
  assert.equal(overlap(a, b), 0.5);
  assert.equal(overlap(a, a), 1);
  assert.equal(overlap(new Set(), a), 0);
});
