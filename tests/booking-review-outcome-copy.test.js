'use strict';
/**
 * Review & Submit outcome copy: the success screen states the persisted
 * outcome the server returned (auto-confirmed vs under review), the review
 * step explains both outcomes before submit, and the commercial promises
 * ($0 today, pay after service, approval before extra charges, explicit
 * Terms acceptance) stay on every booking surface.
 *
 * Display only: nothing here decides confirmation, price, capacity or payment.
 */
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const runtimeSrc = read('assets/booking-review-runtime.js');

const BOOKING_PAGES = [
  'index.html',
  'bergen-county-hub.html',
  'hudson-county-hub.html',
  'essex-county-hub.html',
  'passaic-county-hub.html',
  'ny-metro-hub.html',
  'connecticut-hub.html',
  'pennsylvania-hub.html',
  'new-jersey-hub.html',
  'newark-mobile-detailing.html',
  'trenton-mobile-detailing.html',
  'westchester-mobile-detailing.html',
  'template-city.html',
];

function step5(html) {
  return html.slice(html.indexOf('id="bs5"'), html.indexOf('BK_REVIEW_SUBMIT_END'));
}

function loadRuntime() {
  const els = {};
  const el = (id) => {
    if (!els[id]) {
      els[id] = {
        id, textContent: '', value: '', innerHTML: '', hidden: false,
        classList: { add() {}, remove() {}, contains() { return false; } },
        setAttribute() {}, removeAttribute() {}, getAttribute() { return null; },
      };
    }
    return els[id];
  };
  const document = {
    readyState: 'complete',
    getElementById: el,
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener() {},
  };
  const ctx = { console, document, ST: {}, setTimeout, clearTimeout };
  ctx.globalThis = ctx;
  ctx.window = ctx;
  vm.createContext(ctx);
  // Load without auto-install: the factory only needs `root` for showSuccess.
  vm.runInContext(runtimeSrc.replace("if (typeof document !== 'undefined') {", 'if (false) {'), ctx);
  return { api: ctx.Cardetail1BookingReview, els };
}

const BASE = { id: 'CD1-TEST-0001', preferredDate: '2026-12-12', preferredArrivalWindow: 'anytime', totalPrice: 250, paymentMethodPreference: 'card_onsite' };

describe('success screen states the persisted outcome', () => {
  it('auto-confirmed appointment reads as confirmed', () => {
    const { api, els } = loadRuntime();
    api.showSuccess({ ...BASE, status: 'Confirmed', appointmentStatus: 'confirmed' });
    assert.equal(els['ok-title'].textContent, 'Appointment confirmed');
    assert.equal(els['ok-status'].textContent, 'Confirmed');
    assert.match(els['ok-badge'].textContent, /Your appointment is confirmed/);
    assert.match(els['ok-sub'].textContent, /^Your appointment is confirmed\. Booking reference: CD1-TEST-0001\./);
    assert.match(els['ok-sub'].textContent, /No payment was collected today\./);
    assert.match(els['ok-sub'].textContent, /You pay after the service is completed\./);
    assert.doesNotMatch(els['ok-sub'].textContent, /review your request/);
    assert.match(els['ok-sub'].textContent, /If you opted in for SMS, updates may be sent by text\./);
  });

  it('a request left for a person stays under review', () => {
    const { api, els } = loadRuntime();
    api.showSuccess({ ...BASE, status: 'Pending Review', appointmentStatus: 'pending_review' });
    assert.equal(els['ok-title'].textContent, 'Request received');
    assert.equal(els['ok-status'].textContent, 'Under Review');
    assert.match(els['ok-badge'].textContent, /Your request was received/);
    assert.match(els['ok-sub'].textContent, /We'll review your request and notify you when the appointment is confirmed\./);
    assert.doesNotMatch(els['ok-sub'].textContent, /appointment is confirmed\. Booking/);
  });

  it('a missing or unknown status never claims a confirmation', () => {
    for (const extra of [{}, { appointmentStatus: '' }, { appointmentStatus: 'cancelled' }, { status: 'Pending Review' }]) {
      const { api, els } = loadRuntime();
      api.showSuccess({ ...BASE, ...extra });
      assert.equal(els['ok-title'].textContent, 'Request received');
      assert.equal(els['ok-status'].textContent, 'Under Review');
    }
  });

  it('the fallback success screen follows the same outcome', () => {
    const confirmed = loadRuntime();
    confirmed.api.showFallbackSuccess({ ...BASE, appointmentStatus: 'confirmed' });
    assert.equal(confirmed.els['ok-title'].textContent, 'Appointment confirmed');
    assert.match(confirmed.els['ok-sub'].textContent, /^Your appointment is confirmed\./);
    const pending = loadRuntime();
    pending.api.showFallbackSuccess({ ...BASE, appointmentStatus: 'pending_review' });
    assert.equal(pending.els['ok-title'].textContent, 'Request received');
    assert.match(pending.els['ok-sub'].textContent, /^Your booking request was received\./);
  });

  it('isConfirmedOutcome reads only the persisted status fields', () => {
    const { api } = loadRuntime();
    assert.equal(api.isConfirmedOutcome({ appointmentStatus: 'confirmed' }), true);
    assert.equal(api.isConfirmedOutcome({ status: 'Confirmed' }), true);
    assert.equal(api.isConfirmedOutcome({ appointmentStatus: 'pending_review', status: 'Pending Review' }), false);
    assert.equal(api.isConfirmedOutcome(null), false);
  });
});

describe('review step copy on every booking surface', () => {
  for (const page of BOOKING_PAGES) {
    it(`${page} explains both outcomes, $0 today and approval before extra charges`, () => {
      const s5 = step5(read(page));
      assert.match(s5, /some car requests that fit our schedule can be confirmed right away, and the next screen will say so\./);
      assert.match(s5, /Others, including ceramic coatings and specialty vehicles, stay under review/);
      // Smart Auto-Confirmation never confirms ceramic, RV, commercial or non-car
      // categories, so the review copy must not promise instant confirmation broadly.
      assert.doesNotMatch(s5, /if your date and arrival window fit our schedule, your appointment can be confirmed/);
      assert.match(s5, /A request is not an appointment until it is confirmed\./);
      assert.doesNotMatch(s5, /This request does not confirm an appointment/);
      assert.match(s5, /<span class="bk-charged-amt">\$0\.00<\/span>/);
      assert.match(s5, /Nothing is charged today\. You pay after the service is completed\./);
      assert.match(s5, /Any add-on or price change is explained to you and needs your approval before we do the work\./);
      assert.match(s5, /<span class="bl">Request Appointment<\/span>/);
      assert.doesNotMatch(s5, /Submit Booking Request/);
      // Explicit Terms acceptance stays: unchecked by default, enforced on submit.
      assert.match(s5, /<input type="checkbox" id="terms-ok">/);
      // The payment choice is still required (Ceramic finalize requires it server-side).
      assert.match(s5, /Preferred payment method <span class="bk-req-mark">\(choose one\)<\/span>/);
      assert.match(read(page), /id="ok-status"/);
      assert.match(read(page), /id="ok-badge"/);
    });
  }

  it('submit still enforces Terms and a payment preference before any request', () => {
    assert.match(runtimeSrc, /if \(termsOk && !termsOk\.checked\) \{/);
    assert.match(runtimeSrc, /code: 'payment_preference_required'/);
  });
});
