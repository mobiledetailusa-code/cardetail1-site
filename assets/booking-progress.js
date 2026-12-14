/**
 * Client booking-progress snapshot for resume links.
 * Reuses localStorage (same store family as cd1_zip / cd1_bookings).
 * Never stores card numbers, Stripe tokens, or payment secrets.
 */
(function (global) {
  'use strict';

  var KEY = 'cd1_booking_progress';
  var TTL_MS = 72 * 60 * 60 * 1000;
  var CONTACT_IDS = ['f-first', 'f-last', 'f-phone', 'f-email', 'f-addr', 'f-date', 'f-notes', 'f-location', 'f-arrival-window', 'f-water', 'f-electric'];
  var CAT_LABELS = {
    cars: 'Cars & SUVs',
    trucks: 'Semi Trucks',
    boats: 'Boat Detailing',
    rvs: 'RV Detailing',
    powersports: 'Powersports',
  };
  var PACKAGE_INTENT_LABELS = {
    interior: 'Interior Detail',
    int_wash: 'Interior + Wash',
    int_wash_wax: 'Interior + Wash & Wax',
    full: 'Premium Full Detail',
    refresh: 'Exterior Refresh & Protect',
    wash: 'Exterior Hand Wash',
    maint: 'Maintenance Detail',
    premium: 'Premium Detail',
  };

  function storageGet() {
    try {
      return global.localStorage.getItem(KEY);
    } catch (e) {
      return null;
    }
  }

  function storageSet(raw) {
    try {
      global.localStorage.setItem(KEY, raw);
    } catch (e) { /* quota / private mode */ }
  }

  function storageClear() {
    try {
      global.localStorage.removeItem(KEY);
    } catch (e) { /* ignore */ }
  }

  function readContactFields(doc) {
    doc = doc || global.document;
    var fields = {};
    if (!doc) return fields;
    CONTACT_IDS.forEach(function (id) {
      var el = doc.getElementById(id);
      if (!el) return;
      if (el.type === 'checkbox') fields[id] = !!el.checked;
      else fields[id] = String(el.value || '');
    });
    return fields;
  }

  function applyContactFields(fields, doc) {
    doc = doc || global.document;
    if (!doc || !fields) return;
    Object.keys(fields).forEach(function (id) {
      var el = doc.getElementById(id);
      if (!el) return;
      if (el.type === 'checkbox') el.checked = !!fields[id];
      else el.value = fields[id] == null ? '' : String(fields[id]);
    });
  }

  function snapshotFromLive() {
    var ST = global.ST || {};
    var doc = global.document;
    var zipEl = doc && doc.getElementById('bk-zip');
    var zip = zipEl ? String(zipEl.value || '').replace(/\D/g, '').slice(0, 5) : '';
    return {
      v: 1,
      savedAt: Date.now(),
      step: Number(global.currentBkStep) || 1,
      zip: zip,
      pendingCat: ST._pendingCat || '',
      packageIntent: ST._packageIntent || '',
      forceMulti: ST._forceMultiVehicle === true,
      ST: {
        cat: ST.cat || '',
        pkgId: ST.pkgId || '',
        vehicles: Array.isArray(ST.vehicles) ? ST.vehicles : [],
        addons: Array.isArray(ST.addons) ? ST.addons : [],
        lengthFt: Number(ST.lengthFt) || 0,
        rvType: ST.rvType || '',
        boatType: ST.boatType || '',
        rvLiving: ST.rvLiving || '',
        units: Number(ST.units) || 1,
        vehicleLabel: ST.vehicleLabel || '',
        tierKey: ST.tierKey || '',
      },
      draft: {
        bookingId: ST.bookingId || '',
        draftSaveToken: ST.draftSaveToken || '',
        draftSaveTokenExp: ST.draftSaveTokenExp || 0,
        draftRegistered: ST.draftRegistered === true,
        draftBookingVersion: ST.draftBookingVersion == null ? null : ST.draftBookingVersion,
      },
      fields: readContactFields(doc),
    };
  }

  function persist() {
    if (global.ST && global.ST.bookingPersisted) {
      storageClear();
      return null;
    }
    var snap = snapshotFromLive();
    storageSet(JSON.stringify(snap));
    return snap;
  }

  function load() {
    var raw = storageGet();
    if (!raw) return null;
    try {
      var snap = JSON.parse(raw);
      if (!snap || snap.v !== 1) return null;
      if (snap.savedAt && Date.now() - Number(snap.savedAt) > TTL_MS) {
        storageClear();
        return null;
      }
      return snap;
    } catch (e) {
      return null;
    }
  }

  function hasVehicle(state) {
    var st = (state && state.ST) || {};
    if (st.vehicleLabel) return true;
    if (st.tierKey) return true;
    if (Number(st.lengthFt) >= 12) return true;
    if (Array.isArray(st.vehicles) && st.vehicles.length) return true;
    return false;
  }

  function hasRequiredContact(state) {
    var f = (state && state.fields) || {};
    return !!(String(f['f-first'] || '').trim()
      && String(f['f-last'] || '').trim()
      && String(f['f-phone'] || '').trim()
      && String(f['f-email'] || '').trim()
      && String(f['f-addr'] || '').trim()
      && String(f['f-date'] || '').trim());
  }

  /**
   * Never trust step=N. Return the highest complete step that existing state supports.
   * Request Sent (6) is success-only and is never a resume target.
   */
  function highestSafeStep(state, requested, zipOk) {
    if (zipOk === false) return 1;
    var st = (state && state.ST) || {};
    var computed = 1;
    if (st.cat) computed = 2;
    if (st.cat && st.pkgId) computed = 3;
    if (st.cat && st.pkgId && hasVehicle(state)) computed = 4;
    if (st.cat && st.pkgId && hasVehicle(state) && hasRequiredContact(state)) computed = 5;
    var want = Number(requested);
    if (!Number.isFinite(want) || want < 1) want = computed;
    if (want > 5) want = 5;
    return Math.max(1, Math.min(want, computed));
  }

  function categoryLabel(cat) {
    return CAT_LABELS[cat] || '';
  }

  function packageIntentLabel(id) {
    return PACKAGE_INTENT_LABELS[id] || '';
  }

  function showPendingIntent(cat, packageIntent) {
    var doc = global.document;
    if (!doc) return;
    var banner = doc.getElementById('bk-intent-banner');
    var gate = doc.getElementById('bk-gate-msg');
    var catLabel = categoryLabel(cat);
    var pkgLabel = packageIntentLabel(packageIntent);
    var label = pkgLabel || catLabel;
    var bannerText = '';
    if (pkgLabel && catLabel) bannerText = 'You selected ' + pkgLabel + ' for ' + catLabel;
    else if (pkgLabel) bannerText = 'You selected ' + pkgLabel;
    else if (catLabel) bannerText = 'You selected ' + catLabel;
    if (banner) {
      if (bannerText) {
        banner.hidden = false;
        banner.textContent = bannerText;
      } else {
        banner.hidden = true;
        banner.textContent = '';
      }
    }
    if (gate && label && !gate.classList.contains('unlocked')) {
      gate.innerHTML = '<span class="zg-ico">📍</span><span>First, let\'s make sure we serve your location. Enter your 5-digit ZIP to continue with ' + label + '.</span>';
    }
  }

  function hidePendingIntent() {
    var doc = global.document;
    if (!doc) return;
    var banner = doc.getElementById('bk-intent-banner');
    if (banner) {
      banner.hidden = true;
      banner.textContent = '';
    }
  }

  function copySavedVehicle(ST, st) {
    if (!ST || !st) return;
    if (st.lengthFt) ST.lengthFt = st.lengthFt;
    if (st.rvType) ST.rvType = st.rvType;
    if (st.boatType) ST.boatType = st.boatType;
    if (st.rvLiving) ST.rvLiving = st.rvLiving;
    if (st.units) ST.units = st.units;
    if (st.vehicleLabel) ST.vehicleLabel = st.vehicleLabel;
    if (st.tierKey) ST.tierKey = st.tierKey;
    if (Array.isArray(st.vehicles)) ST.vehicles = st.vehicles.slice();
    if (Array.isArray(st.addons)) ST.addons = st.addons.slice();
  }

  function applyDraftIdentity(ST, draft) {
    if (!ST || !draft || typeof draft !== 'object') return;
    if (draft.bookingId) ST.bookingId = draft.bookingId;
    if (draft.draftSaveToken) ST.draftSaveToken = draft.draftSaveToken;
    if (draft.draftSaveTokenExp) ST.draftSaveTokenExp = draft.draftSaveTokenExp;
    if (draft.draftRegistered) ST.draftRegistered = true;
    if (draft.draftBookingVersion != null) ST.draftBookingVersion = draft.draftBookingVersion;
  }

  function applySnapshot(snap) {
    if (!snap) return false;
    var ST = global.ST;
    var doc = global.document;
    if (!ST || !doc) return false;
    ST._restoring = true;
    try {
      if (snap.forceMulti) ST._forceMultiVehicle = true;
      if (snap.zip && snap.zip.length === 5) {
        var zipEl = doc.getElementById('bk-zip');
        var heroZip = doc.getElementById('hero-zip');
        if (zipEl) zipEl.value = snap.zip;
        if (heroZip) heroZip.value = snap.zip;
        try {
          global.localStorage.setItem('cd1_zip', snap.zip);
          global.sessionStorage.setItem('cd1_zip', snap.zip);
        } catch (eZip) { /* ignore */ }
        if (typeof global.onBkZipInput === 'function') global.onBkZipInput(snap.zip);
      }
      var st = snap.ST || {};
      if (snap.packageIntent) ST._packageIntent = snap.packageIntent;
      else if (st.pkgId && !st.cat && !snap.pendingCat) ST._packageIntent = st.pkgId;
      copySavedVehicle(ST, st);
      var cat = st.cat || snap.pendingCat || '';
      if (cat && typeof global.selectCategory === 'function') {
        if (st.pkgId) ST._prefillPkgId = st.pkgId;
        else if (ST._packageIntent) ST._prefillPkgId = ST._packageIntent;
        ST._startStep = null;
        global.selectCategory(cat);
      } else if (ST._packageIntent) {
        ST._prefillPkgId = ST._packageIntent;
      }
      // selectCategory replaces the active vehicle. Put the saved one back.
      copySavedVehicle(ST, st);
      if (st.pkgId && ST.cat && typeof global.selectPkg === 'function') {
        global.selectPkg(st.pkgId);
      }
      copySavedVehicle(ST, st);
      applyDraftIdentity(ST, snap.draft);
      applyContactFields(snap.fields, doc);
      if (typeof global.setBasePrice === 'function' && ST.pkgId && ST.tierKey) {
        global.setBasePrice();
      }
      if (typeof global.renderVehicleCart === 'function') global.renderVehicleCart();
      return true;
    } finally {
      setTimeout(function () {
        ST._restoring = false;
        persist();
      }, 250);
    }
  }

  function resumeFromQuery() {
    var params;
    try {
      params = new URLSearchParams(global.location.search || '');
    } catch (e) {
      params = null;
    }
    if (!params || params.get('resume') !== '1') return { opened: false, reason: 'not_resume' };
    var snap = load();
    var requested = Number(params.get('step') || params.get('start') || 0);
    if (typeof global.openBooking === 'function') {
      global.__cd1SkipRoutingGate = true;
      try { global.openBooking(null); }
      finally { global.__cd1SkipRoutingGate = false; }
    }
    if (global.ST) {
      global.ST._prefillPkgId = '';
      global.ST._packageIntent = '';
      global.ST._pendingCat = '';
      global.ST._startStep = null;
      global.ST._intentLocked = false;
    }
    if (!snap) {
      if (typeof global.bkGoTo === 'function') global.bkGoTo(1);
      return { opened: true, restored: false, step: 1 };
    }
    applySnapshot(snap);
    var zipOk = !!global.activeZone;
    var safe = highestSafeStep(snap, requested, zipOk);
    // Restored details can resume at Info, but only a live check opens Review.
    if (global.BkConversion && safe === 5) safe = 4;
    if (!zipOk) {
      var pendingCat = (snap.ST && snap.ST.cat) || snap.pendingCat || '';
      var pendingPkg = snap.packageIntent || (snap.ST && snap.ST.pkgId) || '';
      if (pendingCat || pendingPkg) showPendingIntent(pendingCat, pendingPkg);
    }
    if (typeof global.bkGoTo === 'function') global.bkGoTo(safe);
    if (safe === 4 && global.BkConversion && snap.fields && snap.fields['f-arrival-window']) {
      global.BkConversion.setPrimaryArrivalWindow(snap.fields['f-arrival-window']);
    }
    return { opened: true, restored: true, step: safe };
  }

  function bindFieldPersistence() {
    var doc = global.document;
    if (!doc || bindFieldPersistence._bound) return;
    bindFieldPersistence._bound = true;
    CONTACT_IDS.forEach(function (id) {
      var el = doc.getElementById(id);
      if (!el) return;
      el.addEventListener('change', persist);
      el.addEventListener('blur', persist);
    });
  }

  global.CD1BookingProgress = {
    KEY: KEY,
    CONTACT_IDS: CONTACT_IDS,
    CAT_LABELS: CAT_LABELS,
    persist: persist,
    load: load,
    clear: storageClear,
    highestSafeStep: highestSafeStep,
    snapshotFromLive: snapshotFromLive,
    applySnapshot: applySnapshot,
    resumeFromQuery: resumeFromQuery,
    showPendingIntent: showPendingIntent,
    hidePendingIntent: hidePendingIntent,
    categoryLabel: categoryLabel,
    packageIntentLabel: packageIntentLabel,
    PACKAGE_INTENT_LABELS: PACKAGE_INTENT_LABELS,
    bindFieldPersistence: bindFieldPersistence,
  };

  if (global.document) {
    if (global.document.readyState === 'loading') {
      global.document.addEventListener('DOMContentLoaded', bindFieldPersistence);
    } else {
      bindFieldPersistence();
    }
  }
})(typeof window !== 'undefined' ? window : globalThis);
