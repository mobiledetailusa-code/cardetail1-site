'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('path');

const html = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');

describe('homepage head signals same-day availability', () => {
  it('hero trust chips qualify same-day availability (only when a slot is open)', () => {
    const line = html.match(/<ul class="hero-trust-line"[\s\S]*?<\/ul>/);
    assert.ok(line, 'hero trust line present');
    assert.match(line[0], /Same-day if a slot is open/);
    assert.doesNotMatch(line[0], /Same-day available/, "unqualified same-day promise is back");
  });

  it('availability banner reinforces same-day with honest 2-hour lead copy', () => {
    assert.match(html, /<h3>Same-day when slots remain<\/h3>/);
    assert.match(html, /about 2 hours' notice/);
    assert.match(html, /class="sdb">Same-day if a slot is open<\/div>/);
    assert.doesNotMatch(html, /Same-day available/, 'unqualified same-day promise is back');
  });

  it('booking schedule notice stays aligned with same-day claim', () => {
    assert.match(
      html,
      /Same-day appointments may be available\. Remaining slots open with about 2 hours' notice\./
    );
  });
});
