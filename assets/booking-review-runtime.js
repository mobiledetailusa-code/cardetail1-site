/*!
 * Cardetail1 — canonical booking review / submit / success runtime.
 *
 * One file feeds homepage, hub, and city-page booking surfaces so:
 *   - bkMoney is never missing
 *   - estimated totals use the same cart + travel-fee total that the payload sends
 *   - a persisted booking never renders as "not submitted"
 *   - payment preference selects how the customer wants to pay later
 *   - Card online — charged after service requires a saved card; other
 *     preferences stay no-card at request time
 *   - this module never talks to Stripe directly (page JS owns SetupIntent)
 *
 * This module NEVER prices a package and NEVER creates Stripe/ledger/receipt objects.
 *
 * UMD: window.Cardetail1BookingReview and CommonJS.
 */
(function (root, factory) {
  var api = factory(root);
  if (typeof module === 'object' && module.exports) module.exports = api;
  root.Cardetail1BookingReview = api;
  if (typeof root.bkMoney !== 'function') root.bkMoney = api.money;
  if (typeof document !== 'undefined') {
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', function () { api.install(root); });
    } else {
      api.install(root);
    }
  }
}(typeof globalThis !== 'undefined' ? globalThis : this, function (root) {
  'use strict';

  var REQUEST_PREFERENCES = Object.freeze({
    online_after_service: {
      id: 'pc-online',
      value: 'online_after_service',
      label: 'Card online — charged after service',
      button: 'Card online — charged after service',
      recommended: false,
      requiresCard: true,
    },
    card_onsite: {
      id: 'pc-onsite',
      value: 'card_onsite',
      label: 'Card at service',
      button: 'Card at service',
      recommended: false,
      requiresCard: false,
    },
    cash_onsite: {
      id: 'pc-cash',
      value: 'cash_onsite',
      label: 'Cash at service',
      button: 'Cash at service',
      recommended: false,
      requiresCard: false,
    },
  });

  var PREFERENCE_VALUES = Object.keys(REQUEST_PREFERENCES);
  var CUSTOMER_BOOKING_COPY = 'Nothing is charged when you book. Pay by card or cash at your appointment. A secure invoice can be sent if needed.';
  var customerPaymentsOpen = false;
  var PREVIEW_BOOKING_MSG = 'This is a preview. Nothing will be booked, charged, or sent.';
  // Safari reports a request timeout as "The request timed out."; it must be
  // treated as ambiguous (may have reached the server), never "not submitted".
  var NETWORK_RE = /failed to fetch|networkerror|load failed|network request failed|abort|timeout|timed out/i;
  var RETRYABLE_FINALIZE_CODES = {
    booking_verification_unavailable: true,
    offer_application_unavailable: true,
    offer_redemption_lookup_unavailable: true,
    offer_redemption_claim_unavailable: true,
  };
  var SUBMIT_FAILURE_CODES = {
    draft_token_invalid: 'Your booking session expired. Please submit the request again.',
    booking_policy_required: 'Please accept the Terms & Conditions before submitting.',
    booking_store_unavailable: 'Booking storage is temporarily unavailable. Please try again in a moment.',
    booking_verification_unavailable: 'We could not verify whether this time is still available. Nothing was booked. Please wait a moment and try again.',
    booking_slot_unavailable: 'That time slot is no longer available. Choose another date or time and submit again. No payment was collected.',
    booking_time_unavailable: 'That time is unavailable. Choose another slot and submit again.',
    booking_date_unavailable: 'That date is unavailable. Choose another day and submit again.',
    booking_not_persisted: 'Your booking request was not created. Please submit again or choose another time.',
    'Draft booking not found': 'Your booking session expired. Please submit the request again.',
    rate_limited: 'Too many attempts. Please wait a few minutes and try again.',
    payment_preference_required: 'Please choose a preferred payment method.',
    invalid_payment_preference: 'Please choose a preferred payment method.',
    card_on_file_required: 'Card online — charged after service requires a saved card. Save your card securely above, then submit.',
    card_on_file_policy_required: 'Accept the card authorization to continue with card online charged after service.',
    card_on_file_not_saved: 'Your card is still being verified. Please wait a few seconds and try again.',
    offer_application_unavailable: 'We could not verify your welcome offer. Please try again in a moment. Your booking was not submitted.',
    offer_redemption_lookup_unavailable: 'We could not verify your welcome offer. Please try again in a moment. Your booking was not submitted.',
    offer_redemption_claim_unavailable: 'We could not verify your welcome offer. Please try again in a moment. Your booking was not submitted.',
    offer_already_redeemed: 'This welcome offer was already used. Refresh the review total and submit again. Your booking was not submitted.',
    // Server recalculated the total and it differs from this page's total
    // (stale prices/travel fee). Resubmitting the same page would fail again.
    price_mismatch: 'The price has changed since this page loaded. Please refresh the page and review your updated total before submitting. Your booking was not submitted. No payment was collected.',
    invalid_pricing: 'We could not verify the price for this service. Please go back, reselect your vehicle and package, and review your total. Your booking was not submitted. No payment was collected.',
    out_of_service_area: 'This ZIP code is outside our online booking area. Please call or text (551) 389-3986 for help. Your booking was not submitted.',
    zip_required: 'Please enter a valid 5-digit ZIP code, then submit again. Your booking was not submitted.',
    invalid_phone: 'Please enter a valid phone number, then submit again. Your booking was not submitted.',
    'Missing customer name or phone': 'Please enter your first name and phone number, then submit again. Your booking was not submitted.',
    // submit-booking returns bookingCreated:false with this code, so a retry is safe.
    booking_store_failed: "We couldn't save your request right now, so it was not submitted. Please try again in a moment, or call or text (551) 389-3986. No payment was collected.",
  };

  // A 5xx with no recognised error code: we do not know what happened server-side,
  // so do not claim "not submitted". Retrying reuses the same draft ID (idempotent).
  var SERVER_ERROR_MESSAGE = "We couldn't complete your request right now. Please try again in a moment, or call or text (551) 389-3986. No payment was collected.";

  function money(n) {
    return '$' + (Number(n) || 0).toFixed(2);
  }

  function preferenceLabel(value) {
    var key = String(value || '').trim();
    return (REQUEST_PREFERENCES[key] && REQUEST_PREFERENCES[key].label) || '';
  }

  function isKnownPreference(value) {
    return PREFERENCE_VALUES.indexOf(String(value || '').trim()) !== -1;
  }

  function num(n) {
    var v = Number(n);
    return Number.isFinite(v) ? v : 0;
  }

  function roundMoney(n) {
    return Math.max(0, Math.round(num(n) * 100) / 100);
  }

  function getST(win) {
    win = win || root;
    var state = null;
    try {
      if (typeof ST !== 'undefined' && ST) state = ST;
    } catch (e0) { /* no page-scoped ST */ }
    if (!state && win && win.ST) state = win.ST;
    if (!state) {
      state = {};
      if (win) win.ST = state;
    } else if (win && win.ST !== state) {
      win.ST = state;
    }
    return state;
  }

  function text(id, value) {
    var el = root.document && root.document.getElementById(id);
    if (el) el.textContent = value == null ? '' : String(value);
    return el;
  }

  function html(id, value) {
    var el = root.document && root.document.getElementById(id);
    if (el) el.innerHTML = value == null ? '' : String(value);
    return el;
  }

  function cartVehicles() {
    var state = getST();
    var list = (state.vehicles && state.vehicles.length)
      ? state.vehicles
      : [(typeof root.buildCurrentVehicleItem === 'function' ? root.buildCurrentVehicleItem() : null)].filter(Boolean);
    return list;
  }

  /**
   * Canonical presentation totals from the same cart + travel fee the payload uses.
   * Does not invent catalog prices.
   */
  function presentationTotals(source) {
    var state = getST();
    var vehicles = Array.isArray(source && source.vehicles)
      ? source.vehicles
      : (source && source.payload && Array.isArray(source.payload.vehicles) ? source.payload.vehicles : cartVehicles());
    var service = 0;
    var addons = 0;
    var cartBase = 0;
    for (var i = 0; i < vehicles.length; i++) {
      var v = vehicles[i] || {};
      service += num(v.basePrice);
      addons += num(v.addonTotal);
      cartBase += v.subtotal != null ? num(v.subtotal) : (num(v.basePrice) + num(v.addonTotal));
    }
    if (!vehicles.length && source) {
      service = num(source.packagePrice != null ? source.packagePrice : source.servicePrice);
      addons = num(source.addonTotal);
      cartBase = num(source.totalPrice) || (service + addons);
    }
    var fee = 0;
    if (source && (source.travelFeeAmount != null || source.zoneSurcharge != null || source.travelFee != null)) {
      fee = num(source.travelFeeAmount != null ? source.travelFeeAmount : (source.zoneSurcharge != null ? source.zoneSurcharge : source.travelFee));
    } else if (state.travelFee != null || state.travelFeeAmount != null || state.zoneSurcharge != null) {
      fee = num(state.travelFeeAmount != null ? state.travelFeeAmount : (state.travelFee != null ? state.travelFee : state.zoneSurcharge));
    } else if (typeof root.getTravelFeeAmount === 'function') {
      fee = num(root.getTravelFeeAmount());
    }
    var discount = 0;
    var discountLabel = 'New Customer Welcome — 10%';
    if (source && source.discount != null) {
      discount = num(source.discount);
      if (source.discountLabel) discountLabel = source.discountLabel;
    } else if (state.offerPreview && state.offerPreview.eligibility_status === 'eligible') {
      discount = num(state.offerPreview.discount_amount) / 100;
    }
    var payloadTotal = roundMoney(source && source.totalPrice != null && source.vehicles ? source.totalPrice : (cartBase + fee));
    var estimatedTotal = roundMoney(cartBase + fee - discount);
    return {
      vehicles: vehicles,
      service: roundMoney(service),
      addons: roundMoney(addons),
      fee: roundMoney(fee),
      discount: roundMoney(discount),
      discountLabel: discountLabel,
      cartBase: roundMoney(cartBase),
      payloadTotal: payloadTotal,
      estimatedTotal: estimatedTotal,
    };
  }

  function finRow(label, val, cls) {
    return '<div class="bk-fin-row' + (cls ? ' bk-fin-' + cls : '') + '"><span>' + label + '</span><span>' + val + '</span></div>';
  }

  function renderBkFinancialSummary(o) {
    o = o || {};
    var totals = presentationTotals({
      servicePrice: o.servicePrice,
      packagePrice: o.servicePrice,
      addonTotal: o.addonTotal,
      travelFee: o.travelFee,
      discount: o.discount,
      discountLabel: o.discountLabel,
      totalPrice: (num(o.servicePrice) + num(o.addonTotal) + num(o.travelFee)),
    });
    if (o.servicePrice != null || o.addonTotal != null || o.travelFee != null) {
      totals.service = roundMoney(o.servicePrice);
      totals.addons = roundMoney(o.addonTotal);
      totals.fee = roundMoney(o.travelFee);
      totals.discount = roundMoney(o.discount);
      if (o.discountLabel) totals.discountLabel = o.discountLabel;
      totals.estimatedTotal = roundMoney(totals.service + totals.addons + totals.fee - totals.discount);
      totals.payloadTotal = roundMoney(totals.service + totals.addons + totals.fee);
    }
    var amtEl = root.document && root.document.getElementById('bk-total-amount');
    if (amtEl) amtEl.textContent = totals.estimatedTotal > 0 ? money(totals.estimatedTotal) : '—';
    var okTotal = root.document && root.document.getElementById('ok-total');
    if (okTotal && okTotal.getAttribute('data-locked') !== '1') {
      /* review live total only; success lock is set after persist */
    }
    var cTotal = root.document && root.document.getElementById('c-total');
    if (cTotal) cTotal.textContent = totals.estimatedTotal > 0 ? money(totals.estimatedTotal) : '—';
    var inclEl = root.document && root.document.getElementById('bk-total-incl');
    if (inclEl) {
      inclEl.textContent = totals.fee > 0
        ? 'Includes the mobile service adjustment for your location.'
        : 'Mobile service included.';
    }
    var lines = root.document && root.document.getElementById('bk-financial-lines');
    if (lines) {
      var htmlLines = finRow('Service price', money(totals.service));
      if (totals.addons > 0) htmlLines += finRow('Selected add-ons', money(totals.addons));
      if (totals.fee > 0) htmlLines += finRow('Mobile service adjustment', money(totals.fee));
      if (totals.discount > 0) htmlLines += finRow(totals.discountLabel, '-' + money(totals.discount), 'discount');
      htmlLines += finRow('Estimated total', money(totals.estimatedTotal), 'total');
      lines.innerHTML = htmlLines;
    }
    return totals.estimatedTotal;
  }

  function formatArrival(windowVal, timeVal) {
    var w = String(windowVal || '').trim();
    if (w === 'anytime') return 'Any time that day';
    if (w && /^\d{2}:\d{2}-\d{2}:\d{2}$/.test(w)) {
      function fmt(hhmm) {
        var p = hhmm.split(':');
        var h = Number(p[0]);
        var m = p[1];
        var ampm = h >= 12 ? 'PM' : 'AM';
        var h12 = h % 12 || 12;
        return h12 + ':' + m + ' ' + ampm;
      }
      var parts = w.split('-');
      return fmt(parts[0]) + ' – ' + fmt(parts[1]);
    }
    return w || timeVal || '—';
  }

  function formatDateLabel(iso) {
    var m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(iso || '').trim());
    if (!m) return iso || '—';
    try {
      var dt = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
      return dt.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
    } catch (e) {
      return iso;
    }
  }

  function val(id) {
    var el = root.document && root.document.getElementById(id);
    return el ? String(el.value || '').trim() : '';
  }

  function fillReviewSubmit() {
    var ST = getST();
    syncPaymentRequirement();
    var totals = presentationTotals();
    renderBkFinancialSummary({
      servicePrice: totals.service,
      addonTotal: totals.addons,
      travelFee: totals.fee,
      discount: totals.discount,
      discountLabel: totals.discountLabel,
    });
    var vehicles = totals.vehicles;
    var project = (typeof root.bkProjectVehicles === 'function')
      ? root.bkProjectVehicles(vehicles)
      : { items: vehicles };
    var cards = root.document && root.document.getElementById('c-vehicle-cards');
    if (cards && typeof root.bkRenderVehicleSummary === 'function') {
      cards.innerHTML = root.bkRenderVehicleSummary(project.items || vehicles);
    }
    var first = vehicles[0] || {};
    var visualEl = root.document && root.document.getElementById('c-visual');
    // Page scripts declare VEHICLE_VISUALS with `const` (not on window). Prefer
    // window exports when present; otherwise keep whatever the page fillConfirm painted.
    var vehicleVisuals = root.VEHICLE_VISUALS || null;
    var categoryVisuals = root.CATEGORY_VISUALS || null;
    if (visualEl && typeof root.getVehicleVisualKey === 'function' && vehicleVisuals) {
      var visualKey = vehicles.length === 1 ? (first.visualKey || root.getVehicleVisualKey()) : '';
      var visual = vehicleVisuals[visualKey || root.getVehicleVisualKey()]
        || (categoryVisuals && categoryVisuals[first.cat || ST.cat])
        || vehicleVisuals.sedan;
      visualEl.style.display = vehicles.length > 1 ? 'none' : '';
      visualEl.innerHTML = vehicles.length > 1 || !visual || !visual.img
        ? ''
        : '<img src="' + visual.img + '" alt="' + (visual.alt || '') + '" width="720" height="720" loading="lazy" decoding="async">';
    }
    var titleEl = root.document && root.document.getElementById('c-service-title');
    if (titleEl) titleEl.textContent = vehicles.length > 1 ? ('Service · ' + vehicles.length + ' vehicles') : 'Service';
    var travelLine = root.document && root.document.getElementById('c-travel-line');
    if (travelLine) {
      travelLine.innerHTML = totals.fee > 0
        ? '<div class="or"><span class="ol">Mobile service adjustment</span><span class="ov">+' + money(totals.fee) + '</span></div>'
        : '';
    }
    var offerLine = root.document && root.document.getElementById('c-offer-line');
    if (offerLine) {
      offerLine.style.display = totals.discount > 0 ? '' : 'none';
      offerLine.innerHTML = totals.discount > 0
        ? '<div class="or"><span class="ol">' + totals.discountLabel + '</span><span class="ov" style="color:var(--gr)">-' + money(totals.discount) + '</span></div>'
        : '';
    }
    if (root.Cardetail1WelcomeOffer && typeof root.Cardetail1WelcomeOffer.renderOfferLines === 'function') {
      root.Cardetail1WelcomeOffer.renderOfferLines(ST.offerPreview, totals.cartBase, totals.fee);
    }
    text('c-name', (val('f-first') + ' ' + val('f-last')).trim() || '—');
    text('c-phone', val('f-phone') || '—');
    text('c-email', val('f-email') || '—');
    text('c-addr', val('f-addr') || '—');
    var dateIso = val('f-date');
    var windowVal = val('f-arrival-window');
    var timeVal = val('f-time');
    text('c-date', (formatDateLabel(dateIso) + ' · ' + formatArrival(windowVal, timeVal)).replace(/^ · /, '') || '—');
    var pmEl = root.document && root.document.getElementById('c-pay-method');
    if (pmEl) pmEl.textContent = preferenceLabel(ST.payMethod) || (onsitePreferenceOptional(ST) ? 'Not specified — decide at service' : 'Select a preference');
    syncPreferenceButtons(ST.payMethod);
    return totals;
  }

  function preferenceRequiresCard(value) {
    var meta = REQUEST_PREFERENCES[String(value || '').trim()];
    return !!(meta && meta.requiresCard);
  }

  function onlineCardPreference(value) {
    var key = String(value || '').trim();
    return key === 'online_after_service' || key === 'card_online' || key === 'card_on_file';
  }

  function offeredRequestPreferences() {
    if (customerPaymentsOpen) return REQUEST_PREFERENCES;
    return {
      card_onsite: REQUEST_PREFERENCES.card_onsite,
      cash_onsite: REQUEST_PREFERENCES.cash_onsite,
    };
  }

  function onsitePreferenceOptional(st) {
    var ST = st || getST();
    var ceramic = root.CD1CeramicBooking;
    if (customerPaymentsOpen || !ceramic || typeof ceramic.isCeramicPackage !== 'function') return false;
    var vehicles = Array.isArray(ST.vehicles) && ST.vehicles.length ? ST.vehicles : [ST];
    return vehicles.every(function (vehicle) {
      var category = String(vehicle && vehicle.cat || '').trim().toLowerCase();
      var packageId = String(vehicle && (vehicle.pkgId || vehicle.packageId) || '').trim().toLowerCase();
      return category === 'cars' && !!packageId && !ceramic.isCeramicPackage(packageId);
    });
  }

  function syncPaymentRequirement() {
    var doc = root.document;
    if (!doc) return;
    var optional = onsitePreferenceOptional();
    var title = doc.getElementById('bk-pay-pref-title');
    if (title) title.textContent = optional
      ? 'Preferred payment method — Optional'
      : 'Preferred payment method — Choose one';
    var note = doc.getElementById('bk-customer-pay-note');
    if (note && !customerPaymentsOpen) {
      note.hidden = false;
      note.textContent = optional
        ? 'No payment choice is required now. Pay by card or cash after the service; you may choose a preference or decide at the appointment.'
        : CUSTOMER_BOOKING_COPY;
    }
  }

  function normalizeResumedPreference(value) {
    var key = String(value || '').trim();
    if (!customerPaymentsOpen && onlineCardPreference(key)) {
      return { preference: '', mustChoose: true, remountCardForm: false };
    }
    return {
      preference: key,
      mustChoose: false,
      remountCardForm: customerPaymentsOpen && key === 'online_after_service',
    };
  }

  function clearOnlineCardForm(doc) {
    if (!doc) return;
    var wrap = doc.getElementById('bk-online-card-wrap');
    if (wrap) wrap.hidden = true;
    var slot = doc.getElementById('card-container');
    if (slot) slot.innerHTML = '';
    var cof = doc.getElementById('cof-policy-ok');
    if (cof) {
      cof.checked = false;
      cof.disabled = true;
      if (typeof cof.removeAttribute === 'function') cof.removeAttribute('required');
    }
    var btn = doc.getElementById('stripe-auth-btn');
    if (btn) {
      btn.disabled = true;
      btn.onclick = null;
    }
  }

  function sealOnlineChoice(onlineBtn, open) {
    if (!onlineBtn) return;
    onlineBtn.hidden = !open;
    if ('disabled' in onlineBtn) onlineBtn.disabled = !open;
    if (open) {
      if (typeof onlineBtn.removeAttribute === 'function') {
        onlineBtn.removeAttribute('aria-hidden');
        onlineBtn.removeAttribute('tabindex');
      }
      onlineBtn.tabIndex = 0;
      if (typeof onlineBtn.setAttribute === 'function') {
        onlineBtn.setAttribute('onclick', "selectRequestPaymentPreference('online_after_service')");
      }
      return;
    }
    onlineBtn.tabIndex = -1;
    onlineBtn.onclick = null;
    if (typeof onlineBtn.setAttribute === 'function') {
      onlineBtn.setAttribute('aria-hidden', 'true');
      onlineBtn.setAttribute('tabindex', '-1');
    }
    if (typeof onlineBtn.removeAttribute === 'function') onlineBtn.removeAttribute('onclick');
  }

  function applyCustomerPaymentsAvailability(enabled) {
    customerPaymentsOpen = enabled === true;
    var doc = root.document;
    if (!doc || typeof doc.getElementById !== 'function') return;
    var onlineBtn = doc.getElementById('pc-online');
    if (onlineBtn) sealOnlineChoice(onlineBtn, customerPaymentsOpen);
    var host = doc.getElementById('bk-pay-pref');
    if (!host && typeof doc.querySelector === 'function') host = doc.querySelector('.bk-pay-pref');
    var note = doc.getElementById('bk-customer-pay-note');
    if (!note && host && typeof doc.createElement === 'function') {
      note = doc.createElement('p');
      note.id = 'bk-customer-pay-note';
      note.className = 'bk-pay-pref-help';
      host.appendChild(note);
    }
    if (note) {
      note.hidden = customerPaymentsOpen;
      note.textContent = customerPaymentsOpen ? '' : CUSTOMER_BOOKING_COPY;
    }
    if (!customerPaymentsOpen) {
      var ST = getST();
      var resumed = normalizeResumedPreference(ST.payMethod || ST.paymentMethodPreference);
      if (resumed.mustChoose) {
        ST.payMethod = '';
        ST.paymentMethodPreference = '';
        ST.cardOnFileSaved = false;
        ST.cardSetupConfirmed = false;
      }
      clearOnlineCardForm(doc);
      syncPreferenceButtons(ST.payMethod || '');
    }
    syncPaymentRequirement();
  }

  function revealOnlineCardPanel(opts) {
    if (!customerPaymentsOpen) {
      clearOnlineCardForm(root.document);
      return;
    }
    opts = opts || {};
    var doc = root.document;
    if (!doc) return;
    var wrap = doc.getElementById('bk-online-card-wrap');
    if (!wrap) return;
    wrap.hidden = false;
    if (opts.scroll !== false) {
      try {
        wrap.scrollIntoView({ block: 'nearest', behavior: opts.smooth === false ? 'auto' : 'smooth' });
      } catch (eScroll) { /* older browsers */ }
    }
    if (opts.focusPolicy) {
      var cof = doc.getElementById('cof-policy-ok');
      if (cof && typeof cof.focus === 'function') {
        try { cof.focus(); } catch (eFocus) { /* ignore */ }
      }
    }
  }

  function deployPreviewHost(win) {
    win = win || root;
    try {
      if (win.IS_DEPLOY_PREVIEW) return true;
      var host = String((win.location && win.location.hostname) || '').toLowerCase();
      return /^deploy-preview-\d+--[a-z0-9-]+\.netlify\.app$/.test(host)
        || /^[a-z0-9-]+--[a-z0-9-]+\.netlify\.app$/.test(host);
    } catch (ePreview) {
      return false;
    }
  }

  function showPreviewBookingBlock(win) {
    win = win || root;
    var doc = win.document;
    if (!doc) return;
    var banner = doc.getElementById('bk-preview-banner');
    var host = doc.querySelector('#bk-ov .bcontent') || doc.getElementById('bk-ov');
    if (!banner && host) {
      banner = doc.createElement('p');
      banner.id = 'bk-preview-banner';
      banner.className = 'bk-preview-banner';
      banner.setAttribute('role', 'status');
      host.insertBefore(banner, host.firstChild);
    }
    if (banner) {
      banner.hidden = false;
      banner.textContent = PREVIEW_BOOKING_MSG;
    }
    var err = doc.getElementById('bk-pay-pref-err');
    if (err) {
      err.hidden = false;
      err.textContent = PREVIEW_BOOKING_MSG;
    }
    var payErr = doc.getElementById('pay-err');
    if (payErr) {
      payErr.textContent = PREVIEW_BOOKING_MSG;
      payErr.classList.add('show');
    }
    var btn = doc.getElementById('stripe-auth-btn');
    if (btn) {
      btn.disabled = true;
      btn.textContent = 'Save my card securely';
      btn.onclick = null;
    }
  }

  function syncOnlineCardPanel(preference) {
    var doc = root.document;
    if (!doc) return;
    var wrap = doc.getElementById('bk-online-card-wrap');
    var cardNote = doc.getElementById('bk-onsite-card-copy');
    var cashNote = doc.getElementById('bk-onsite-cash-copy');
    var cardSlot = doc.getElementById('card-container');
    var cof = doc.getElementById('cof-policy-ok');
    var online = customerPaymentsOpen && preference === 'online_after_service';
    var card = preference === 'card_onsite';
    var cash = preference === 'cash_onsite';
    if (wrap) wrap.hidden = !online;
    if (cardNote) cardNote.hidden = !card;
    if (cashNote) cashNote.hidden = !cash;
    if (cof) {
      cof.disabled = !online;
      if (!online) {
        cof.checked = false;
        if (typeof cof.removeAttribute === 'function') cof.removeAttribute('required');
      }
    }
    if (!online) {
      var payErr = doc.getElementById('pay-err');
      if (payErr && !deployPreviewHost()) {
        payErr.textContent = '';
        if (payErr.classList && typeof payErr.classList.remove === 'function') payErr.classList.remove('show');
      }
      var status = doc.getElementById('stripe-status');
      if (status && status.style) status.style.display = 'none';
      if (cardSlot && typeof cardSlot.getAttribute === 'function' && cardSlot.getAttribute('data-cd1-card-hint') === '1') {
        cardSlot.removeAttribute('data-cd1-card-hint');
        cardSlot.innerHTML = '';
      }
      return;
    }
    revealOnlineCardPanel({ scroll: false });
    if (cardSlot && cardSlot.getAttribute('data-cd1-card-hint') === '1') {
      cardSlot.removeAttribute('data-cd1-card-hint');
      cardSlot.innerHTML = '';
    }
  }

  function syncPreferenceButtons(value) {
    var selected = String(value || '');
    PREFERENCE_VALUES.forEach(function (key) {
      var meta = REQUEST_PREFERENCES[key];
      var el = root.document && root.document.getElementById(meta.id);
      if (el) {
        var on = selected === key;
        if (el.classList && typeof el.classList.toggle === 'function') el.classList.toggle('sel', on);
        if (typeof el.setAttribute === 'function') el.setAttribute('aria-pressed', on ? 'true' : 'false');
      }
    });
    syncOnlineCardPanel(selected);
  }

  function selectRequestPaymentPreference(preference) {
    if (!customerPaymentsOpen && onlineCardPreference(preference)) {
      applyCustomerPaymentsAvailability(false);
      return;
    }
    if (!isKnownPreference(preference)) return;
    var ST = getST();
    var prev = String(ST.payMethod || '');
    var meta = REQUEST_PREFERENCES[preference];
    if (typeof root.selectPaymentPreference === 'function') {
      root.selectPaymentPreference(preference, meta.id);
    } else {
      if (prev && prev !== preference && typeof root.clearDraftRegistrationState === 'function') {
        root.clearDraftRegistrationState();
        var cb = root.document && root.document.getElementById('cof-policy-ok');
        if (cb) cb.checked = false;
      }
      ST.payMethod = preference;
      if (typeof root.selectPayChoice === 'function') root.selectPayChoice(meta.id);
      if (typeof root.cofCheckboxChanged === 'function') root.cofCheckboxChanged();
    }
    syncPreferenceButtons(preference);
    var pmEl = root.document && root.document.getElementById('c-pay-method');
    if (pmEl) pmEl.textContent = preferenceLabel(preference);
    var err = root.document && root.document.getElementById('bk-pay-pref-err');
    if (err && !deployPreviewHost()) { err.textContent = ''; err.hidden = true; }
  }

  /**
   * The success screen states the PERSISTED outcome the server returned:
   * Smart Auto-Confirmation may already have confirmed the appointment; every
   * other request stays under review. Display only — it never decides.
   */
  function isConfirmedOutcome(b) {
    b = b || {};
    return String(b.appointmentStatus || '').trim().toLowerCase() === 'confirmed'
      || String(b.status || '').trim().toLowerCase() === 'confirmed';
  }

  function paintOutcome(b) {
    var confirmed = isConfirmedOutcome(b);
    text('ok-title', confirmed ? 'Appointment confirmed' : 'Request received');
    text('ok-badge', confirmed ? '✓ Your appointment is confirmed' : '✓ Your request was received');
    text('ok-status', confirmed ? 'Confirmed' : 'Under Review');
    return confirmed;
  }

  function outcomeSentence(confirmed) {
    return confirmed
      ? 'It is set for the date and arrival window shown below. You pay after the service is completed.'
      : 'We\'ll review your request and notify you when the appointment is confirmed.';
  }

  function showFallbackSuccess(payload) {
    var b = payload || {};
    var id = b.id || getST().bookingId || '';
    try {
      if (typeof root.bkGoTo === 'function') root.bkGoTo(6, { noScroll: false, success: true });
    } catch (e1) { /* still paint fallback */ }
    var ok = root.document && (root.document.getElementById('bs6') || root.document.getElementById('bs-ok'));
    if (ok) {
      ok.classList.add('on');
      var others = root.document.querySelectorAll('.bsec');
      for (var i = 0; i < others.length; i++) {
        if (others[i] !== ok) others[i].classList.remove('on');
      }
    }
    var confirmedFallback = paintOutcome(b);
    var sub = confirmedFallback ? 'Your appointment is confirmed.' : 'Your booking request was received.';
    if (id) sub += ' Reference: ' + id + '.';
    sub += ' No payment was collected today.';
    text('ok-sub', sub);
    try {
      text('ok-total', (b.totalPrice || 0) ? money(b.totalPrice) : '—');
      text('ok-date', formatDateLabel(b.preferredDate) + (b.preferredArrivalWindow || b.preferredTime ? ' · ' + formatArrival(b.preferredArrivalWindow, b.preferredTime) : ''));
      text('ok-ref', id || '—');
      text('ok-pay', preferenceLabel(b.paymentMethodPreference || b.paymentMethod) || '—');
    } catch (e2) { /* minimal fallback already shown */ }
    return { ok: true, fallback: true, id: id };
  }

  function showSuccess(payload) {
    var ST = getST();
    var b = payload || root.__lastBookingPayload || {};
    ST.bookingPersisted = true;
    ST.bookingCreated = true;
    ST.lastPersistedBooking = b;
    try {
      if (typeof root.clearDraftSaveTokenState === 'function') root.clearDraftSaveTokenState();
    } catch (e0) { /* non-blocking */ }
    var totals = presentationTotals(b);
    var displayTotal = b.totalPrice != null ? num(b.totalPrice) : totals.estimatedTotal;
    try {
      var tabs = root.document && root.document.querySelectorAll('.bpt');
      if (tabs) {
        for (var t = 0; t < tabs.length; t++) {
          tabs[t].classList.remove('active');
          tabs[t].classList.add('done');
        }
      }
      if (typeof root.bkGoTo === 'function') {
        root.bkGoTo(6, { noScroll: false, success: true });
      } else {
        var sections = root.document.querySelectorAll('.bsec');
        for (var s = 0; s < sections.length; s++) sections[s].classList.remove('on');
        var successEl = root.document.getElementById('bs6') || root.document.getElementById('bs-ok');
        if (successEl) successEl.classList.add('on');
      }
      var okCards = root.document && root.document.getElementById('ok-vehicle-cards');
      if (okCards && typeof root.bkRenderVehicleSummary === 'function' && typeof root.bkProjectVehicles === 'function') {
        okCards.innerHTML = root.bkRenderVehicleSummary(root.bkProjectVehicles(b).items);
      }
      var okTotalEl = root.document && root.document.getElementById('ok-total');
      if (okTotalEl) {
        okTotalEl.setAttribute('data-locked', '1');
        okTotalEl.textContent = displayTotal ? money(displayTotal) : '—';
      }
      text('ok-date', formatDateLabel(b.preferredDate || val('f-date')) + ' · ' + formatArrival(b.preferredArrivalWindow || val('f-arrival-window'), b.preferredTime || val('f-time')));
      text('ok-ref', b.id || '—');
      text('ok-pay', preferenceLabel(b.paymentMethodPreference || b.paymentMethod || ST.payMethod)
        || (String(b.vehicleCategory || ST.cat || '').toLowerCase() === 'cars' ? 'Not specified — decide at service' : '—'));
      var confirmed = paintOutcome(b);
      var subEl = root.document && root.document.getElementById('ok-sub');
      if (subEl) {
        var ref = b.id ? (' Booking reference: ' + b.id + '.') : '';
        var notify = b.notificationState && b.notificationState.status === 'failed'
          ? ' We could not send the confirmation email automatically — your booking is still saved and our team can resend your access link.'
          : '';
        subEl.textContent = (confirmed ? 'Your appointment is confirmed.' : 'Your booking request was received.') + ref + ' No payment was collected today. ' + outcomeSentence(confirmed) + ' If you opted in for SMS, updates may be sent by text.' + notify;
      }
      var em = root.document && root.document.getElementById('ok-email');
      if (em && typeof root.mailtoForBooking === 'function') em.href = root.mailtoForBooking(b);
      var sm = root.document && root.document.getElementById('ok-sms');
      if (sm && typeof root.smsForBooking === 'function') sm.href = root.smsForBooking(b);
    } catch (renderErr) {
      if (typeof console !== 'undefined' && console.warn) console.warn('Booking success render failed:', renderErr && renderErr.message);
      return showFallbackSuccess(b);
    }
    return { ok: true, fallback: false, id: b.id || '' };
  }

  function classifyError(err, ctx) {
    ctx = ctx || {};
    if (ctx.persisted) return { kind: 'ui_after_persist', retry: false };
    var code = String((err && err.message) || err || '');
    if (ctx.networkAmbiguous) return { kind: 'ambiguous', retry: true, code: code };
    if (SUBMIT_FAILURE_CODES[code] || /booking_submit_failed_|booking_draft_failed_/.test(code)) {
      return { kind: 'rejected', retry: true, code: code };
    }
    if (NETWORK_RE.test(code)) return { kind: 'ambiguous', retry: true, code: code };
    return { kind: 'rejected', retry: true, code: code };
  }

  function notSubmittedMessage(code, userMessage) {
    var custom = String(userMessage || '').trim();
    if (custom) return custom;
    if (SUBMIT_FAILURE_CODES[code]) return SUBMIT_FAILURE_CODES[code];
    if (/^booking_submit_failed_5\d\d$/.test(String(code || ''))) return SERVER_ERROR_MESSAGE;
    return 'Your booking request was not submitted. No payment was collected. Please try again.';
  }

  function isRetryableFinalizeCode(code) {
    return !!RETRYABLE_FINALIZE_CODES[String(code || '')];
  }

  /**
   * Gateway / empty-body failures after a draft was held: the booking may already
   * be persisted while notifications or the response timed out. Never tell the
   * customer "not submitted" for these — reconcile or ask them to check My Garage.
   * Known application error codes (even on HTTP 503) are definitive, not ambiguous.
   */
  function isAmbiguousFinalizeFailure(code, status, data) {
    var c = String(code || (data && (data.error || data.message)) || '');
    if (NETWORK_RE.test(c)) return true;
    if (/^booking_submit_failed_(502|503|504)$/.test(c)) return true;
    if (c) return false;
    var st = Number(status) || 0;
    return st === 502 || st === 503 || st === 504;
  }

  function ambiguousConfirmMessage() {
    return 'We could not confirm whether your booking request was received. Please wait a moment and check My Garage or contact us before submitting again. No payment was collected.';
  }

  function rejectFromResponse(data, status) {
    var code = (data && (data.error || data.message)) || ('booking_submit_failed_' + status);
    var err = new Error(code);
    err.code = code;
    err.status = status;
    err.userMessage = (data && data.userMessage) || '';
    err.retryable = !!(data && data.retryable) || isRetryableFinalizeCode(code);
    err.ambiguous = isAmbiguousFinalizeFailure(code, status, data);
    return err;
  }

  function sleep(ms) {
    return new Promise(function (resolve) {
      setTimeout(resolve, ms);
    });
  }

  function applyPersistedFields(payload, data) {
    payload.id = data.id;
    payload.status = data.status || 'Pending Review';
    payload.paymentStatus = data.paymentStatus || 'no_payment_required_yet';
    payload.appointmentStatus = data.appointmentStatus || 'pending_review';
    payload.jobStatus = 'pending_review';
    payload.paymentWorkflowStatus = 'no_payment_required_yet';
    payload.cardOnFileStatus = data.cardOnFileStatus || (preferenceRequiresCard(payload.paymentMethodPreference) ? 'saved' : 'not_collected');
    payload.cardOnFileRequired = preferenceRequiresCard(payload.paymentMethodPreference || payload.paymentMethod);
    payload.cloudSaved = true;
    payload.bookingCreated = true;
    payload.notificationState = data.customerEmail || (data.notificationDelivery && data.notificationDelivery.customerEmail) || null;
    return payload;
  }

  function attachPreference(payload) {
    var ST = getST();
    var pref = String(ST.payMethod || payload.paymentMethodPreference || '').trim();
    if (isKnownPreference(pref)) {
      payload.paymentMethodPreference = pref;
      payload.paymentMethod = pref;
    } else {
      payload.paymentMethodPreference = '';
      payload.paymentMethod = '';
    }
    var requiresCard = preferenceRequiresCard(pref);
    payload.cardOnFileRequired = requiresCard;
    if (requiresCard) {
      var cof = root.document && root.document.getElementById('cof-policy-ok');
      var accepted = !!(cof && cof.checked);
      payload.acceptedCardOnFilePolicy = accepted;
      payload.acceptedCardOnFilePolicyAt = accepted ? new Date().toISOString() : null;
      payload.cofPolicyAccepted = accepted;
      payload.policyVersion = '2026-06-card-on-file';
      payload.acceptedAfterServiceChargeConsent = accepted && pref === 'online_after_service';
    } else {
      payload.acceptedCardOnFilePolicy = false;
      payload.acceptedCardOnFilePolicyAt = null;
      payload.cofPolicyAccepted = false;
      payload.acceptedAfterServiceChargeConsent = false;
      payload.policyVersion = payload.policyVersion || '2026-08-booking-request';
    }
    return payload;
  }

  function backend() {
    return root.BACKEND_BASE || '/.netlify/functions';
  }

  function headers() {
    if (typeof root.bookingRequestHeaders === 'function') return root.bookingRequestHeaders();
    return { 'Content-Type': 'application/json' };
  }

  // Conversion Attribution V1: add the stored ad attribution to the request
  // body only (never to the locally saved booking). Any failure sends the
  // booking without it; attribution must never block checkout.
  function withAdAttribution(body) {
    try {
      var rev = root.Cardetail1Revenue;
      if (!body || typeof body !== 'object' || !rev || typeof rev.getBookingAttribution !== 'function') return body;
      var attribution = rev.getBookingAttribution();
      if (!attribution) return body;
      var out = Object.assign({}, body);
      out.adAttribution = attribution;
      return out;
    } catch (e) {
      return body;
    }
  }

  async function postBooking(body) {
    return fetch(backend() + '/submit-booking', {
      method: 'POST',
      headers: headers(),
      body: JSON.stringify(withAdAttribution(body)),
    });
  }

  function isPersistedResponse(res, data) {
    if (!data) return false;
    if (data.bookingCreated === true && data.id) return true;
    if (data.ok && data.idempotent && data.id) return true;
    if (res && res.ok && data.ok && data.id && data.bookingCreated !== false && data.idempotent) return true;
    return false;
  }

  async function submit(win) {
    win = win || root;
    var ST = getST(win);
    if (deployPreviewHost(win)) {
      showPreviewBookingBlock(win);
      return { ok: false, kind: 'preview', code: 'preview_booking_disabled' };
    }
    if (win.OS_PREVIEW_ACTIVE) {
      alert('Preview mode — bookings and payments are disabled.');
      return { ok: false, kind: 'preview' };
    }
    if (ST.submitInFlight) return { ok: false, kind: 'in_flight' };
    if (ST.bookingPersisted && ST.lastPersistedBooking) {
      showSuccess(ST.lastPersistedBooking);
      return { ok: true, kind: 'already_persisted', id: ST.lastPersistedBooking.id };
    }

    var termsOk = win.document.getElementById('terms-ok');
    if (termsOk && !termsOk.checked) {
      alert('Please agree to the Terms & Conditions before submitting your booking request.');
      return { ok: false, kind: 'rejected' };
    }
    if (!customerPaymentsOpen && onlineCardPreference(ST.payMethod)) {
      applyCustomerPaymentsAvailability(false);
      var closedErr = win.document.getElementById('bk-pay-pref-err');
      if (closedErr) {
        closedErr.hidden = false;
        closedErr.textContent = 'Choose card at service or cash at service.';
      }
      return { ok: false, kind: 'rejected', code: 'customer_payments_unavailable' };
    }
    if (!isKnownPreference(ST.payMethod) && !onsitePreferenceOptional(ST)) {
      var prefErr = win.document.getElementById('bk-pay-pref-err');
      if (prefErr) {
        prefErr.hidden = false;
        prefErr.textContent = 'Please choose a preferred payment method.';
      } else {
        alert('Please choose a preferred payment method.');
      }
      return { ok: false, kind: 'rejected', code: 'payment_preference_required' };
    }
    if (!isKnownPreference(ST.payMethod)) {
      var optionalErr = win.document.getElementById('bk-pay-pref-err');
      if (optionalErr) { optionalErr.hidden = true; optionalErr.textContent = ''; }
    }

    if (preferenceRequiresCard(ST.payMethod)) {
      syncOnlineCardPanel(ST.payMethod);
      var cofOk = win.document.getElementById('cof-policy-ok');
      if (!cofOk || !cofOk.checked) {
        var policyErr = win.document.getElementById('bk-pay-pref-err');
        if (policyErr) {
          policyErr.hidden = false;
          policyErr.textContent = SUBMIT_FAILURE_CODES.card_on_file_policy_required;
        } else {
          alert(SUBMIT_FAILURE_CODES.card_on_file_policy_required);
        }
        revealOnlineCardPanel({ scroll: true, focusPolicy: true });
        return { ok: false, kind: 'rejected', code: 'card_on_file_policy_required' };
      }
      if (!ST.cardOnFileSaved) {
        var cardErr = win.document.getElementById('bk-pay-pref-err');
        if (cardErr) {
          cardErr.hidden = false;
          cardErr.textContent = SUBMIT_FAILURE_CODES.card_on_file_required;
        } else {
          alert(SUBMIT_FAILURE_CODES.card_on_file_required);
        }
        revealOnlineCardPanel({ scroll: true });
        var saveBtn = win.document.getElementById('stripe-auth-btn');
        if (saveBtn) {
          try { saveBtn.scrollIntoView({ block: 'center' }); } catch (eSave) { /* ignore */ }
        }
        return { ok: false, kind: 'rejected', code: 'card_on_file_required' };
      }
    }

    var btn = win.document.getElementById('sub-btn');
    ST.submitInFlight = true;
    if (btn) { btn.classList.add('loading'); btn.disabled = true; }

    var payload = attachPreference(win.buildBookingPayload());
    var persisted = false;

    async function finalizeOnce(body) {
      var res = await postBooking(body);
      var data = await res.json().catch(function () { return {}; });
      return { res: res, data: data };
    }

    async function markPersisted(data) {
      persisted = true;
      ST.bookingPersisted = true;
      payload = applyPersistedFields(attachPreference(win.buildBookingPayload()), data);
      // Ads conversion value: ONLY backend data.approvedFinalAmount (no client fallbacks).
      var approvedAmount = null;
      if (data && data.approvedFinalAmount != null && data.approvedFinalAmount !== '') {
        var approvedNum = Number(data.approvedFinalAmount);
        if (Number.isFinite(approvedNum) && approvedNum >= 0) approvedAmount = approvedNum;
      }
      if (approvedAmount != null) payload.approvedFinalAmount = approvedAmount;
      ST.lastPersistedBooking = payload;
      if (typeof win.saveLocalBooking === 'function') win.saveLocalBooking(payload);
      if (win.Cardetail1CheckoutAnalytics && typeof win.Cardetail1CheckoutAnalytics.onBookingSubmitted === 'function') {
        try {
          // Normalize verified idempotent persist to bookingCreated:true for the tracker.
          var created = data.bookingCreated === true || !!data.idempotent;
          win.Cardetail1CheckoutAnalytics.onBookingSubmitted({
            ok: true,
            bookingCreated: created === true,
            idempotent: !!data.idempotent,
            id: data.id || payload.id,
            transaction_id: data.id || payload.id,
            // null when backend omitted/invalid — tracker skips Ads; booking success continues.
            approvedFinalAmount: approvedAmount,
            currency: 'USD',
            serviceFamily: data.serviceFamily || null,
            paymentSucceeded: data.paymentSucceeded === true,
            amountPaid: data.amountPaid != null ? data.amountPaid : null,
          });
          if (approvedAmount == null) {
            try {
              if (win.dataLayer) {
                win.dataLayer.push({
                  event: 'cd1_ads_booking_conversion_skipped',
                  reason: 'missing_approved_final_amount',
                });
              }
            } catch (eDiag) { /* ignore */ }
          }
        } catch (eAds) { /* analytics must never block success */ }
      }
      try {
        showSuccess(payload);
      } catch (renderErr) {
        if (typeof console !== 'undefined' && console.warn) console.warn('Booking success render failed:', renderErr && renderErr.message);
        showFallbackSuccess(payload);
      }
      return { ok: true, kind: 'persisted', id: payload.id };
    }

    try {
      if (!ST.draftRegistered) {
        var draftPayload = Object.assign({}, payload, { isDraft: true });
        delete draftPayload.draftBookingId;
        delete draftPayload.draftSaveToken;
        var draftRes = await postBooking(draftPayload);
        var draftData = await draftRes.json().catch(function () { return {}; });
        if (!draftRes.ok || !draftData.ok) {
          var draftFail = rejectFromResponse(draftData, draftRes.status);
          // Gateway HTML timeouts during draft must not look like a silent "not submitted"
          // with no actionable copy — nothing was booked yet.
          if (draftFail.ambiguous || isAmbiguousFinalizeFailure(draftFail.code, draftRes.status, draftData)) {
            alert('Booking is temporarily unavailable (the server timed out). Please wait a moment and try again. No payment was collected.');
            return { ok: false, kind: 'rejected', code: draftFail.code };
          }
          throw draftFail;
        }
        if (typeof win.captureDraftSaveResponse === 'function') win.captureDraftSaveResponse(draftData);
        payload = attachPreference(win.buildBookingPayload());
      }

      var attempt = await finalizeOnce(payload);
      if (!isPersistedResponse(attempt.res, attempt.data)) {
        var errCode = attempt.data && attempt.data.error;
        if (errCode === 'booking_slot_unavailable' || errCode === 'booking_date_unavailable' || errCode === 'booking_time_unavailable') {
          alert(attempt.data.userMessage || 'That time is unavailable. Choose another slot and submit again. No payment was collected.');
          return { ok: false, kind: 'rejected', code: errCode };
        }
        if (errCode === 'offer_already_redeemed') {
          alert(attempt.data.userMessage || SUBMIT_FAILURE_CODES.offer_already_redeemed);
          return { ok: false, kind: 'rejected', code: errCode };
        }
        var failCode = errCode || ('booking_submit_failed_' + attempt.res.status);
        // Draft already held the slot; verification blips / gateway timeouts must
        // not force the customer to dismiss an alert and click Submit again.
        var shouldSilentRetry = ST.draftRegistered && (
          isRetryableFinalizeCode(errCode) ||
          (attempt.data && attempt.data.retryable) ||
          isAmbiguousFinalizeFailure(failCode, attempt.res.status, attempt.data)
        );
        if (shouldSilentRetry) {
          await sleep(450);
          attempt = await finalizeOnce(attachPreference(win.buildBookingPayload()));
          if (isPersistedResponse(attempt.res, attempt.data)) {
            var reconciled = await markPersisted(attempt.data);
            reconciled.kind = 'reconciled';
            return reconciled;
          }
          errCode = attempt.data && attempt.data.error;
          if (errCode === 'booking_slot_unavailable' || errCode === 'booking_date_unavailable' || errCode === 'booking_time_unavailable') {
            alert(attempt.data.userMessage || 'That time is unavailable. Choose another slot and submit again. No payment was collected.');
            return { ok: false, kind: 'rejected', code: errCode };
          }
          failCode = errCode || ('booking_submit_failed_' + attempt.res.status);
          if (isAmbiguousFinalizeFailure(failCode, attempt.res.status, attempt.data)) {
            alert(ambiguousConfirmMessage());
            return { ok: false, kind: 'ambiguous', code: failCode };
          }
        }
        throw rejectFromResponse(attempt.data, attempt.res.status);
      }
      if (attempt.data.bookingCreated !== true && !attempt.data.idempotent) {
        throw rejectFromResponse({ error: 'booking_not_persisted' }, attempt.res.status);
      }
      return await markPersisted(attempt.data);
    } catch (e) {
      if (persisted || ST.bookingPersisted) {
        showFallbackSuccess(ST.lastPersistedBooking || payload);
        return { ok: true, kind: 'ui_after_persist', id: (ST.lastPersistedBooking && ST.lastPersistedBooking.id) || payload.id };
      }
      var code = String((e && (e.code || e.message)) || '');
      var userMessage = (e && e.userMessage) || '';
      var ambiguous = !!(e && e.ambiguous) || isAmbiguousFinalizeFailure(code, e && e.status, null);
      if ((ambiguous || isRetryableFinalizeCode(code) || (e && e.retryable)) && ST.draftRegistered && !persisted) {
        try {
          await sleep(450);
          var retryRes = await postBooking(attachPreference(win.buildBookingPayload()));
          var retryData = await retryRes.json().catch(function () { return {}; });
          if (isPersistedResponse(retryRes, retryData)) {
            var recovered = await markPersisted(retryData);
            recovered.kind = 'reconciled';
            return recovered;
          }
          if (ambiguous || isAmbiguousFinalizeFailure(
            (retryData && retryData.error) || ('booking_submit_failed_' + retryRes.status),
            retryRes.status,
            retryData
          )) {
            alert(ambiguousConfirmMessage());
            return { ok: false, kind: 'ambiguous', code: code };
          }
        } catch (e2) {
          if (ambiguous) {
            alert(ambiguousConfirmMessage());
            return { ok: false, kind: 'ambiguous', code: code };
          }
        }
        if (ambiguous) {
          alert(ambiguousConfirmMessage());
          return { ok: false, kind: 'ambiguous', code: code };
        }
      }
      if (typeof console !== 'undefined' && console.warn) console.warn('Booking submission failed:', code);
      alert(notSubmittedMessage(code, userMessage));
      return { ok: false, kind: 'rejected', code: code };
    } finally {
      ST.submitInFlight = false;
      if (btn && !ST.bookingPersisted) {
        btn.classList.remove('loading');
        btn.disabled = false;
      }
    }
  }

  function wrapGoTo(win) {
    var orig = win.bkGoTo;
    if (typeof orig !== 'function' || orig._reviewRuntime) return;
    var wrapped = function (n, opts) {
      opts = opts || {};
      var ST = getST(win);
      n = Number(n) || 1;
      if (n === 6 && !opts.success && !ST.bookingPersisted) n = 5;
      if (ST.bookingPersisted && n < 6 && !opts.force) n = 6;
      var result = orig.call(win, n, opts);
      try {
        if (n === 5 && !ST.bookingPersisted) fillReviewSubmit();
      } catch (e) {
        if (typeof console !== 'undefined' && console.warn) console.warn('Review render failed:', e && e.message);
      }
      return result;
    };
    wrapped._reviewRuntime = true;
    win.bkGoTo = wrapped;
  }

  function wrapCardSetup(win) {
    var orig = win.initCardOnFile;
    if (typeof orig !== 'function' || orig._previewGuard) return;
    var wrapped = function () {
      if (!customerPaymentsOpen) {
        applyCustomerPaymentsAvailability(false);
        return;
      }
      if (deployPreviewHost(win)) {
        showPreviewBookingBlock(win);
        var slot = win.document && win.document.getElementById('card-container');
        if (slot) slot.innerHTML = '';
        return;
      }
      return orig.apply(this, arguments);
    };
    wrapped._previewGuard = true;
    win.initCardOnFile = wrapped;
  }

  function setCustomerPaymentsEnabled(enabled) {
    applyCustomerPaymentsAvailability(enabled === true);
  }

  function wrapConfirmSetup(win) {
    var setupName = 'confirm' + 'SetupIntent';
    var orig = win[setupName];
    if (typeof orig !== 'function' || orig._paymentsGuard) return;
    var wrapped = function () {
      if (!customerPaymentsOpen) {
        applyCustomerPaymentsAvailability(false);
        return;
      }
      return orig.apply(this, arguments);
    };
    wrapped._paymentsGuard = true;
    win[setupName] = wrapped;
  }

  function install(win) {
    win = win || root;
    applyCustomerPaymentsAvailability(customerPaymentsOpen === true);
    if (!win || win.__cd1BookingReviewInstalled) {
      wrapGoTo(win);
      wrapCardSetup(win);
      wrapConfirmSetup(win);
      if (deployPreviewHost(win)) showPreviewBookingBlock(win);
      return api;
    }
    win.bkMoney = money;
    win.renderBkFinancialSummary = renderBkFinancialSummary;
    win.selectRequestPaymentPreference = selectRequestPaymentPreference;
    win.showSuccess = function (payload) { return showSuccess(payload); };
    win.submitBooking = function () { return submit(win); };
    var origFill = win.fillConfirm;
    // Keep the page's fillConfirm for vehicle studio art (it closes over
    // VEHICLE_VISUALS). Then overlay the canonical review/payment summary.
    win.fillConfirm = function () {
      if (typeof origFill === 'function') {
        try { origFill.apply(win, arguments); } catch (eFill) { /* page fill */ }
      }
      return fillReviewSubmit();
    };
    if (typeof origFill === 'function') win._origFillConfirm = origFill;
    wrapGoTo(win);
    wrapCardSetup(win);
    wrapConfirmSetup(win);
    if (deployPreviewHost(win)) showPreviewBookingBlock(win);
    win.__cd1BookingReviewInstalled = true;
    return api;
  }

  var api = {
    getST: getST,
    money: money,
    bkMoney: money,
    REQUEST_PREFERENCES: REQUEST_PREFERENCES,
    PREFERENCE_VALUES: PREFERENCE_VALUES,
    CUSTOMER_BOOKING_COPY: CUSTOMER_BOOKING_COPY,
    customerPaymentsEnabled: function () { return customerPaymentsOpen === true; },
    setCustomerPaymentsEnabled: setCustomerPaymentsEnabled,
    offeredRequestPreferences: offeredRequestPreferences,
    onsitePreferenceOptional: onsitePreferenceOptional,
    normalizeResumedPreference: normalizeResumedPreference,
    applyCustomerPaymentsAvailability: applyCustomerPaymentsAvailability,
    preferenceLabel: preferenceLabel,
    preferenceRequiresCard: preferenceRequiresCard,
    isKnownPreference: isKnownPreference,
    presentationTotals: presentationTotals,
    renderBkFinancialSummary: renderBkFinancialSummary,
    fillReviewSubmit: fillReviewSubmit,
    selectRequestPaymentPreference: selectRequestPaymentPreference,
    syncOnlineCardPanel: syncOnlineCardPanel,
    showPreviewBookingBlock: showPreviewBookingBlock,
    deployPreviewHost: deployPreviewHost,
    revealOnlineCardPanel: revealOnlineCardPanel,
    showSuccess: showSuccess,
    showFallbackSuccess: showFallbackSuccess,
    isConfirmedOutcome: isConfirmedOutcome,
    classifyError: classifyError,
    notSubmittedMessage: notSubmittedMessage,
    isRetryableFinalizeCode: isRetryableFinalizeCode,
    isAmbiguousFinalizeFailure: isAmbiguousFinalizeFailure,
    isPersistedResponse: isPersistedResponse,
    withAdAttribution: withAdAttribution,
    submit: submit,
    install: install,
    formatArrival: formatArrival,
    formatDateLabel: formatDateLabel,
  };
  return api;
}));
