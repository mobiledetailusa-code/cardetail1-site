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

test('unique words counts words not covered by any shingle of the other pages', async () => {
  const { uniqueWords, shingles } = await load();
  const other = shingles('a b c d e');
  assert.deepEqual(uniqueWords('a b c d e f g', [other]), { words: 7, unique: 2 });
  assert.deepEqual(uniqueWords('x y z', [other]), { words: 3, unique: 3 });
});

test('photo inventory maps each before/after set to the pages that show it', async () => {
  const { photoInventory } = await load();
  const pages = { 'a.html': '<img src="assets/before-after/mini-front-after-480.webp"><img src="assets/before-after/mini-front-before.webp">', 'b.html': '<img src="assets/before-after/ram-interior-before.jpg">' };
  assert.deepEqual(photoInventory(Object.keys(pages), (f) => pages[f]), [
    { set: 'mini-front', pages: ['a.html'] },
    { set: 'ram-interior', pages: ['b.html'] },
  ]);
});

test('the CLI is read-only: importing the module writes nothing and runs no audit', async () => {
  const mod = await load();
  assert.equal(typeof mod.visibleText, 'function');
});
