/** Booking funnel instrumentation v2 — action events are distinct from stage reach. */
(function (global) {
  'use strict';

  var EVENT_DEFINITION_VERSION = 'booking-funnel-v2-2026-12-13';
  var SESSION_KEY = 'cd1_booking_funnel_v2';
  var SESSION_MAX_AGE_MS = 4 * 60 * 60 * 1000;
  var STAGE_BY_STEP = {
    1: 'category',
    2: 'package',
    3: 'vehicle',
    4: 'info',
    5: 'review',
    6: 'success',
  };

  function uuid() {
    try {
      if (global.crypto && typeof global.crypto.randomUUID === 'function') return global.crypto.randomUUID();
    } catch (e) { /* use bounded fallback */ }
    return Date.now().toString(36) + Math.random().toString(36).slice(2, 10);
  }

  function analyticsAllowed() {
    try {
      return global.Cardetail1Consent && global.Cardetail1Consent.getConsent().analytics === true;
    } catch (e) { return false; }
  }

  function readState() {
    try {
      var parsed = JSON.parse(sessionStorage.getItem(SESSION_KEY) || 'null');
      if (!parsed || !parsed.id || parsed.completed || Date.now() - Number(parsed.startedAt || 0) > SESSION_MAX_AGE_MS) return null;
      parsed.seenStages = Array.isArray(parsed.seenStages) ? parsed.seenStages : [];
      return parsed;
    } catch (e) { return null; }
  }

  function writeState(state) {
    try { sessionStorage.setItem(SESSION_KEY, JSON.stringify(state)); } catch (e) { /* memory-only fallback */ }
  }

  var memoryState = null;
  function bookingState() {
    if (!analyticsAllowed()) {
      resetSession();
      return null;
    }
    var st = global.ST || {};
    if (memoryState && st._bookingAnalyticsSessionId === memoryState.id) return memoryState;
    var saved = readState();
    if (!saved) {
      saved = {
        id: 'bks_' + uuid(),
        startedAt: Date.now(),
        seenStages: [],
        bookingStarted: false,
        completed: false,
      };
      writeState(saved);
    }
    memoryState = saved;
    try { st._bookingAnalyticsSessionId = saved.id; } catch (e) { /* ST may not exist yet */ }
    return saved;
  }

  function resetSession() {
    try { sessionStorage.removeItem(SESSION_KEY); } catch (e) { /* ignore */ }
    if (global.ST) delete global.ST._bookingAnalyticsSessionId;
    memoryState = null;
  }

  function completeSession() {
    var state = bookingState();
    if (!state) return;
    state.completed = true;
    writeState(state);
  }

  function track(event, props, state) {
    if (!global.Cardetail1Revenue) return;
    state = state || bookingState();
    if (!state) return;
    return global.Cardetail1Revenue.track(event, Object.assign({
      booking_session_id: state.id,
      event_definition_version: EVENT_DEFINITION_VERSION,
    }, props || {}));
  }

  function vehicleCountBand() {
    try {
      if (global.ST && global.ST.vehicles && global.ST.vehicles.length) {
        var n = global.ST.vehicles.length;
        if (global.Cardetail1Segments) return global.Cardetail1Segments.vehicleCountBand(n);
        return n >= 4 ? '4+' : String(n);
      }
    } catch (e) { /* ignore */ }
    return '1';
  }

  function trackStageViewed(step) {
    var stage = STAGE_BY_STEP[Number(step)] || '';
    if (!stage) return;
    var state = bookingState();
    if (!state || state.seenStages.indexOf(stage) !== -1) return;
    if (track('booking_stage_viewed', {
      booking_step: Number(step),
      booking_stage: stage,
      category: global.ST && global.ST.cat,
    }, state)) {
      state.seenStages.push(stage);
      writeState(state);
    }
  }

  function trackVehicleSelected() {
    track('booking_vehicle_selected', {
      booking_step: 3,
      booking_stage: 'vehicle',
      category: global.ST && global.ST.cat,
      vehicle_count_band: vehicleCountBand(),
    });
  }

  function trackContactSubmitted() {
    track('booking_contact_submitted', {
      booking_step: 4,
      booking_stage: 'info',
      category: global.ST && global.ST.cat,
    });
  }

  function hookBkGoTo() {
    if (typeof global.bkGoTo !== 'function' || global.bkGoTo._revopsHooked) return;
    var orig = global.bkGoTo;
    global.bkGoTo = function (n) {
      var result = orig.apply(this, arguments);
      trackStageViewed(n);
      if (Number(n) === 2 && global.ST && global.ST.vehicles && global.ST.vehicles.length >= 2) {
        track('multi_vehicle_detected', { vehicle_count_band: vehicleCountBand(), multi_vehicle_band: vehicleCountBand() });
      }
      return result;
    };
    global.bkGoTo._revopsHooked = true;
  }

  function hookOpenBooking() {
    if (typeof global.openBooking !== 'function' || global.openBooking._revopsHooked) return;
    var orig = global.openBooking;
    global.openBooking = function (cat) {
      var result = orig.apply(this, arguments);
      var state = cat !== 'fleet' && bookingState();
      if (state && !state.bookingStarted && track('booking_started', {
        category: cat || (global.ST && global.ST.cat) || 'general',
      }, state)) {
        state.bookingStarted = true;
        writeState(state);
      }
      return result;
    };
    global.openBooking._revopsHooked = true;
  }

  function quotedAmount() {
    try {
      var st = global.ST || {};
      if (st.basePrice == null || st.basePrice === '') return undefined;
      var n = Number(st.basePrice);
      if (!isFinite(n) || n < 0) return undefined;
      return Math.round(n * 100) / 100;
    } catch (e) {
      return undefined;
    }
  }

  function hookSelectPkg() {
    if (global.__cd1PackageSelectedHook) return;
    if (typeof global.selectPkg !== 'function') return;
    var orig = global.selectPkg;
    global.selectPkg = function (id) {
      var result = orig.apply(this, arguments);
      try {
        if (global.ST && global.ST._restoring) return result;
        var amount = quotedAmount();
        var props = {
          package_id: id || (global.ST && global.ST.pkgId) || undefined,
          category: (global.ST && global.ST.cat) || undefined,
          currency: 'USD',
        };
        if (amount != null) props.estimated_value = amount;
        track('package_selected', props);
      } catch (e) { /* analytics must not block package selection */ }
      return result;
    };
    global.__cd1PackageSelectedHook = true;
  }

  function init() {
    hookBkGoTo();
    hookOpenBooking();
    hookSelectPkg();
    if (!global.bkGoTo || !global.openBooking || typeof global.selectPkg !== 'function') {
      setTimeout(init, 500);
    }
  }

  function clearWithoutConsent() {
    if (!analyticsAllowed()) resetSession();
  }

  clearWithoutConsent();
  document.addEventListener('cd1:consent-changed', clearWithoutConsent);
  if (typeof global.addEventListener === 'function') {
    global.addEventListener('storage', clearWithoutConsent);
    global.addEventListener('pageshow', clearWithoutConsent);
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();

  global.CD1BookingAnalyticsV2 = {
    EVENT_DEFINITION_VERSION: EVENT_DEFINITION_VERSION,
    getSessionId: function () {
      var state = bookingState();
      return state ? state.id : undefined;
    },
    trackStageViewed: trackStageViewed,
    trackVehicleSelected: trackVehicleSelected,
    trackContactSubmitted: trackContactSubmitted,
    completeSession: completeSession,
    resetSession: resetSession,
  };
  global.CD1RevOpsBookingHooks = { init: init };
})(typeof window !== 'undefined' ? window : globalThis);
