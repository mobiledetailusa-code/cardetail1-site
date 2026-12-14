const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { JSDOM } = require('jsdom');

const root = path.resolve(__dirname, '..');
const html = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
const runtimeSrc = fs.readFileSync(path.join(root, 'assets/booking-review-runtime.js'), 'utf8');
const ceramicSrc = fs.readFileSync(path.join(root, 'assets/ceramic-booking.js'), 'utf8');
const PREVIEW = 'This is a preview. Nothing will be booked, charged, or sent.';

function boot(url) {
  const dom = new JSDOM(html, {
    url,
    pretendToBeVisual: true,
    runScripts: 'outside-only',
  });
  const ctx = dom.getInternalVMContext();
  vm.runInContext(runtimeSrc, ctx);
  const w = dom.window;
  w.ST = { payMethod: '', pkgId: '', basePrice: 0, addonTotal: 0, addons: [] };
  w.selectPaymentPreference = function (pref) { w.ST.payMethod = pref; };
  w.selectPayChoice = function () {};
  w.cofCheckboxChanged = function () {};
  w.alert = function () { w.__alerts.push(arguments[0]); };
  w.__alerts = [];
  w.Cardetail1BookingReview.install(w);
  return { w, ctx };
}

function panel(w) {
  return {
    wrap: w.document.getElementById('bk-online-card-wrap'),
    card: w.document.getElementById('bk-onsite-card-copy'),
    cash: w.document.getElementById('bk-onsite-cash-copy'),
    cof: w.document.getElementById('cof-policy-ok'),
    btn: w.document.getElementById('stripe-auth-btn'),
    rec: w.document.getElementById('bk-online-rec-msg'),
    details: w.document.getElementById('bk-pay-details'),
    charged: w.document.getElementById('bk-charged-copy'),
    badge: w.document.querySelector('#bs5 .pay-badge'),
  };
}

test('only the selected payment option is shown', () => {
  const { w } = boot('https://cardetail1.com/');
  const R = w.Cardetail1BookingReview;
  R.selectRequestPaymentPreference('cash_onsite');
  let p = panel(w);
  assert.equal(p.wrap.hidden, true);
  assert.equal(p.cash.hidden, false);
  assert.equal(p.card.hidden, true);
  assert.equal(p.cof.disabled, true);
  assert.equal(p.cof.checked, false);
  assert.equal(p.cof.required, false);
  assert.equal(p.details.contains(p.cof), false);
  assert.match(p.cash.textContent, /no card needed to submit/i);

  R.selectRequestPaymentPreference('card_onsite');
  p = panel(w);
  assert.equal(p.wrap.hidden, true);
  assert.equal(p.card.hidden, false);
  assert.equal(p.cash.hidden, true);
  assert.equal(p.cof.disabled, true);
  assert.equal(p.cof.checked, false);

  assert.equal(w.document.getElementById('pc-online').hidden, true);
  assert.match(w.document.getElementById('bk-customer-pay-note').textContent, /Nothing is charged when you book/);
  R.selectRequestPaymentPreference('online_after_service');
  assert.notEqual(w.ST.payMethod, 'online_after_service');
  assert.equal(panel(w).wrap.hidden, true);
  R.setCustomerPaymentsEnabled(true);
  R.selectRequestPaymentPreference('online_after_service');
  p = panel(w);
  assert.equal(w.document.getElementById('pc-online').hidden, false);
  assert.equal(p.wrap.hidden, false);
  assert.equal(p.card.hidden, true);
  assert.equal(p.cash.hidden, true);
  assert.equal(p.cof.disabled, false);
  assert.equal(p.cof.checked, false);
  assert.equal(p.details.contains(p.cof), false);
  assert.match(p.rec.textContent, /Save a card securely now\. Nothing is charged today\./);
  assert.equal(p.btn.textContent, 'Save my card securely');
  assert.match(p.details.querySelector('summary').textContent, /Payment & cancellation details/);
  assert.match(p.cof.parentElement.textContent, /Booking policy/);
  assert.match(p.cof.parentElement.textContent, /approved total after the service is completed/);
  assert.match(p.cof.parentElement.innerHTML, /href="\/terms-conditions"/);
});

test('cash and card at service do not require the hidden card authorization', async () => {
  const { w } = boot('https://cardetail1.com/');
  const R = w.Cardetail1BookingReview;
  w.document.getElementById('terms-ok').checked = true;
  w.buildBookingPayload = function () {
    return { id: 'CD1-CASH', totalPrice: 250, paymentMethodPreference: w.ST.payMethod };
  };
  w.fetch = async () => ({
    ok: true,
    json: async () => ({ ok: true, bookingCreated: true, id: 'CD1-CASH' }),
  });
  R.selectRequestPaymentPreference('cash_onsite');
  const cof = w.document.getElementById('cof-policy-ok');
  cof.checked = true;
  cof.required = true;
  const result = await w.submitBooking();
  assert.equal(result.ok, true);
  assert.equal(result.kind, 'persisted');
  assert.equal(cof.disabled, true);
  assert.equal(w.document.getElementById('bk-online-card-wrap').hidden, true);
});

test('eligible car request may omit an on-site preference without inventing one', async () => {
  const { w, ctx } = boot('https://cardetail1.com/');
  const R = w.Cardetail1BookingReview;
  w.ST.cat = 'cars';
  w.ST.pkgId = 'full';
  vm.runInContext(ceramicSrc, ctx);
  w.document.getElementById('terms-ok').checked = true;
  let sent = null;
  w.buildBookingPayload = function () {
    return { id: 'CD1-OPTIONAL', vehicleCategory: 'cars', totalPrice: 250 };
  };
  w.fetch = async (_url, options) => {
    sent = JSON.parse(options.body);
    return { ok: true, json: async () => ({ ok: true, bookingCreated: true, id: 'CD1-OPTIONAL' }) };
  };
  R.fillReviewSubmit();
  assert.match(w.document.getElementById('bk-pay-pref-title').textContent, /Optional/);
  const result = await w.submitBooking();
  assert.equal(result.ok, true);
  assert.equal(sent.paymentMethod, '');
  assert.equal(sent.paymentMethodPreference, '');
  assert.equal(sent.cardOnFileRequired, false);
  assert.equal(w.ST.payMethod, '');
});

test('non-car request still requires an explicit payment preference', async () => {
  const { w } = boot('https://cardetail1.com/');
  w.ST.cat = 'rvs';
  w.document.getElementById('terms-ok').checked = true;
  const result = await w.submitBooking();
  assert.equal(result.ok, false);
  assert.equal(result.code, 'payment_preference_required');
  assert.match(w.document.getElementById('bk-pay-pref-title').textContent, /Choose one/);
});

test('new ceramic requires a preference from either package or committed cart', async () => {
  const { ceramicPayAtServiceViolation } = require('../netlify/lib/ceramic-coating');
  const { w, ctx } = boot('https://cardetail1.com/');
  vm.runInContext(ceramicSrc, ctx);
  w.ST.cat = 'cars';
  w.document.getElementById('terms-ok').checked = true;
  w.fetch = async () => assert.fail('missing preference must stop before any booking write');

  for (const pkgId of ['ceramic_1yr', 'ceramic_3yr']) {
    w.ST.pkgId = pkgId;
    assert.equal(w.Cardetail1BookingReview.onsitePreferenceOptional(), false, pkgId);
  }
  w.ST.pkgId = 'full';
  w.ST.vehicles = [{ cat: 'cars', pkgId: 'ceramic_3yr' }];
  w.Cardetail1BookingReview.fillReviewSubmit();
  assert.match(w.document.getElementById('bk-pay-pref-title').textContent, /Choose one/);
  assert.equal((await w.submitBooking()).code, 'payment_preference_required');

  w.buildBookingPayload = () => ({ serviceFamily: 'ceramic_coating', totalPrice: 725 });
  w.fetch = async (_url, options) => {
    const payload = JSON.parse(options.body);
    assert.equal(payload.paymentMethodPreference, 'cash_onsite');
    assert.equal(payload.cardOnFileRequired, false);
    assert.equal(ceramicPayAtServiceViolation(payload, null, { finalize: true }), null);
    return { ok: true, json: async () => ({ ok: true, bookingCreated: true, id: 'CD1-CERAMIC' }) };
  };
  w.Cardetail1BookingReview.selectRequestPaymentPreference('cash_onsite');
  assert.equal((await w.submitBooking()).ok, true);
});

test('ceramic pay at service offers card or cash and does not charge to reserve', () => {
  const { w, ctx } = boot('https://cardetail1.com/');
  w.ST.pkgId = 'ceramic_1yr';
  w.ST.basePrice = 1625;
  w.ST.addonTotal = 0;
  w.getTravelFeeAmount = function () { return 0; };
  vm.runInContext(ceramicSrc, ctx);
  w.CD1CeramicBooking.boot();
  assert.equal(w.document.querySelector('input[name="ceramic-plan"]'), null);
  assert.equal(w.document.querySelector('input[name="ceramic-water"]'), null);
  assert.equal(w.document.getElementById('pc-online').hidden, true);
  assert.equal(w.document.getElementById('pc-onsite').hidden, false);
  assert.equal(w.document.getElementById('pc-cash').hidden, false);
  const charged = w.document.getElementById('bk-charged-copy').textContent;
  const badge = w.document.querySelector('#bs5 .pay-badge').textContent;
  assert.match(charged, /collected at the appointment/i);
  assert.match(charged, /nothing is charged/i);
  assert.match(badge, /no charge today/i);
  assert.doesNotMatch(charged + badge, /deposit|prepay|charged to confirm/i);
  assert.equal(w.document.querySelector('.bk-charged-stack .bk-charged-amt').textContent, '$0.00');
  w.Cardetail1BookingReview.selectRequestPaymentPreference('cash_onsite');
  assert.equal(w.document.getElementById('bk-online-card-wrap').hidden, true);
  w.Cardetail1BookingReview.selectRequestPaymentPreference('card_onsite');
  assert.equal(w.document.getElementById('bk-online-card-wrap').hidden, true);
  w.Cardetail1BookingReview.selectRequestPaymentPreference('online_after_service');
  assert.notEqual(w.ST.payMethod, 'online_after_service');
  assert.equal(w.document.getElementById('bk-online-card-wrap').hidden, true);
  assert.equal(w.document.querySelector('.bk-charged-stack .bk-charged-amt').textContent, '$0.00');

  w.Cardetail1BookingReview.setCustomerPaymentsEnabled(true);
  w.Cardetail1BookingReview.selectRequestPaymentPreference('online_after_service');
  assert.equal(w.ST.payMethod, 'online_after_service');
  assert.equal(w.document.getElementById('bk-online-card-wrap').hidden, false);
  assert.match(w.document.getElementById('bk-online-rec-msg').textContent, /Nothing is charged today/);
  assert.match(w.document.getElementById('cof-policy-ok').parentElement.textContent, /approved total after the service is completed/i);

  w.Cardetail1BookingReview.setCustomerPaymentsEnabled(false);
  w.ST.pkgId = 'full';
  w.CD1CeramicBooking.boot();
  assert.equal(w.document.getElementById('pc-online').hidden, true);
  w.Cardetail1BookingReview.selectRequestPaymentPreference('online_after_service');
  assert.notEqual(w.ST.payMethod, 'online_after_service');
  assert.equal(w.document.getElementById('bk-online-card-wrap').hidden, true);
});

test('deploy preview states the block at checkout start and does not offer a card retry', () => {
  const { w } = boot('https://deploy-preview-327--cardetail1.netlify.app/');
  const banner = w.document.getElementById('bk-preview-banner');
  const content = w.document.querySelector('#bk-ov .bcontent');
  assert.ok(banner);
  assert.equal(banner.textContent, PREVIEW);
  assert.equal(content.firstElementChild, banner);
  const called = { n: 0 };
  w.initCardOnFile = function () {
    called.n += 1;
    w.document.getElementById('stripe-auth-btn').textContent = 'Try secure card setup again';
  };
  w.Cardetail1BookingReview.install(w);
  const btn = w.document.getElementById('stripe-auth-btn');
  w.initCardOnFile();
  assert.equal(called.n, 0);
  assert.match(html, /async function confirmSetupIntent\(\)\{\s*if\(OS_PREVIEW_ACTIVE\)\{[^}]*return;\s*\}\s*if\(IS_DEPLOY_PREVIEW\)\{ showPreviewBookingDisabled\(\); return; \}/);
  assert.equal(btn.textContent, 'Save my card securely');
  assert.doesNotMatch(btn.textContent, /Try secure card setup again/);
  w.Cardetail1BookingReview.selectRequestPaymentPreference('online_after_service');
  assert.equal(w.document.getElementById('bk-preview-banner').textContent, PREVIEW);
});
