'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const BOOKING_PAGES = [
  'index.html', 'bergen-county-hub.html', 'hudson-county-hub.html',
  'essex-county-hub.html', 'passaic-county-hub.html', 'ny-metro-hub.html',
  'connecticut-hub.html', 'pennsylvania-hub.html', 'new-jersey-hub.html',
  'newark-mobile-detailing.html', 'trenton-mobile-detailing.html',
  'westchester-mobile-detailing.html', 'template-city.html',
];

test('booking window exposes separate accessible call and customer-initiated text actions', () => {
  const html = read('index.html');
  assert.match(html, /class="bk-contact-actions"[^>]*aria-label="Contact Cardetail1"/);
  assert.match(html, /href="tel:\+15513893986"[^>]*aria-label="Call Cardetail1/);
  assert.match(html, /href="sms:\+15513893986"[^>]*aria-label="Text Cardetail1/);
  assert.match(html, /\.bk-contact-actions a\{[^}]*white-space:nowrap/);
  assert.match(html, /\.booking-close\{width:44px;height:44px/);
  assert.match(html, /\.bprog\{padding:0 60px 0 12px\}/);
});

test('required contact fields keep email mandatory and use descriptive placeholders', () => {
  const html = read('index.html');
  for (const [id, placeholder] of [
    ['f-first', 'First name'],
    ['f-last', 'Last name'],
    ['f-phone', 'Mobile number'],
    ['f-email', 'Email address'],
    ['f-addr', 'Street address, city, and state'],
  ]) {
    const input = html.match(new RegExp('<input[^>]*id="' + id + '"[^>]*>'));
    assert.ok(input, id);
    assert.match(input[0], new RegExp('placeholder="' + placeholder.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '"'));
    assert.match(input[0], /\brequired\b/);
    assert.match(html, new RegExp('<label[^>]*for="' + id + '"'));
  }
});

test('booking copy reflects review-before-confirmation policy on every mirrored surface', () => {
  for (const page of BOOKING_PAGES) {
    const html = read(page);
    assert.doesNotMatch(html, /confirmed right away|immediate confirmation|immediately confirmed|confirmed immediately|instant confirmation/i, page);
    assert.match(html, /A request is not an appointment until it is confirmed/, page);
    assert.match(html, /notify you when the appointment is confirmed/, page);
  }
});

test('delegated hubs retain valid category context and reserve a mobile close-button safe area', () => {
  const bridge = read('assets/hub-booking-bridge.js');
  assert.match(bridge, /var VALID_CATEGORIES = \{ cars: 1, trucks: 1, boats: 1, rvs: 1, powersports: 1 \}/);
  assert.match(bridge, /getAttribute\('data-booking-category'\)/);
  assert.match(bridge, /return 'cars';/);
  assert.match(bridge, /cat = contextCategory\(cat\)/);
  assert.match(bridge, /'padding-top:52px'/);
  assert.match(bridge, /'width:44px', 'height:44px'/);
  assert.match(bridge, /textLink\.href = 'sms:\+15513893986'/);
  assert.match(bridge, /white-space:nowrap/);
});
