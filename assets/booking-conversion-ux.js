/**
 * Booking conversion UX — compact details step, arrival preference selector,
 * alternate-date preference, slot-unavailable recovery, funnel events.
 * Progressive enhancement — does not clear customer progress on recoverable errors.
 *
 * Customer preferredArrivalWindow != internal preferredTime (operational slot)
 * != confirmedTimeWindow.
 */
(function (root) {
  const ARRIVAL_WINDOWS = [
    '08:00-11:00', '09:00-12:00', '10:00-13:00', '11:00-14:00', '12:00-15:00',
    '13:00-16:00', '14:00-17:00', '15:00-18:00', '16:00-19:00', 'anytime',
  ];

  const SPECIFIC_WINDOWS = ARRIVAL_WINDOWS.filter((w) => w !== 'anytime');

  const WINDOW_BOUNDS = {
    '08:00-11:00': [480, 660],
    '09:00-12:00': [540, 720],
    '10:00-13:00': [600, 780],
    '11:00-14:00': [660, 840],
    '12:00-15:00': [720, 900],
    '13:00-16:00': [780, 960],
    '14:00-17:00': [840, 1020],
    '15:00-18:00': [900, 1080],
    '16:00-19:00': [960, 1140],
  };

  const SLOT_MINUTES = {
    '8:00 AM': 480,
    '10:00 AM': 600,
    '12:00 PM': 720,
    '2:00 PM': 840,
    '4:00 PM': 960,
  };

  const SLOT_TO_WINDOW = {
    '8:00 AM': '08:00-11:00',
    '10:00 AM': '10:00-13:00',
    '12:00 PM': '12:00-15:00',
    '2:00 PM': '14:00-17:00',
    '4:00 PM': '16:00-19:00',
  };

  const ARRIVAL_LABELS = {
    '08:00-11:00': '8:00 AM – 11:00 AM',
    '09:00-12:00': '9:00 AM – 12:00 PM',
    '10:00-13:00': '10:00 AM – 1:00 PM',
    '11:00-14:00': '11:00 AM – 2:00 PM',
    '12:00-15:00': '12:00 PM – 3:00 PM',
    '13:00-16:00': '1:00 PM – 4:00 PM',
    '14:00-17:00': '2:00 PM – 5:00 PM',
    '15:00-18:00': '3:00 PM – 6:00 PM',
    '16:00-19:00': '4:00 PM – 7:00 PM',
    anytime: 'Any time that day',
  };

  const COMPAT_MSG = 'That arrival window isn’t available on the new date. Please choose another.';
  const DURATION_MSG = 'That start time is too late for this Ceramic Coating appointment. Choose an earlier slot so the full service fits on the schedule.';
  const SLOT_TAKEN_MSG = 'That time slot is no longer available. Your card was not charged. Choose another date or time, then submit again — you do not need to re-save your card if it already shows as saved.';
  const CLOSED_MSG = 'No arrival windows are available on this date. Please choose another date.';
  const DATE_UNAVAILABLE_MSG = 'Unavailable — please choose another date.';
  const ADVANCE_UNAVAILABLE_MSG = 'That date isn’t available. Please choose today or a later open day. Need help? Call or text us.';
  const ALT_ADVANCE_MSG = 'Alternate date must be today or a later open day.';
  const LATE_SAME_DAY_MSG = 'This is our last standard same-day window (arrive by 5:00 PM). Timing can run tight — if we can’t make it, we’ll contact you to reschedule.';
  const SAME_DAY_LATE_SLOT = '2:00 PM';

  function isKnownWindow(v) {
    return ARRIVAL_WINDOWS.includes(v);
  }

  /**
   * Page-level holiday list, except where the live schedule explicitly opened
   * that holiday (an authorized holiday opening wins over the static list).
   */
  function pageHolidayClosed(iso) {
    if (typeof window.bkHolidays !== 'function') return false;
    const p = String(iso || '');
    const year = +p.slice(0, 4);
    if (!year || !window.bkHolidays(year).has(p)) return false;
    const av = window.BkAvailability;
    if (av && typeof av.isHolidayOpening === 'function' && av.isHolidayOpening(p)) return false;
    return true;
  }

  function availabilityUnavailable() {
    const av = window.BkAvailability;
    return !!(av && av.status === 'unavailable');
  }

  function availabilityUnavailableMessage() {
    const av = window.BkAvailability;
    return (av && (av.unavailableMessage || av.UNAVAILABLE_MSG))
      || 'Live scheduling is temporarily unavailable. Please try again in a minute, or call or text (551) 389-3986.';
  }

  /**
   * Recovery panel when the live schedule cannot be loaded: no date is offered
   * (fail closed); the customer can retry or contact us directly.
   */
  function renderAvailabilityStatus() {
    const msgEl = document.getElementById('f-schedule-msg');
    if (!msgEl || !msgEl.parentNode) return;
    let box = document.getElementById('bk-availability-status');
    if (!availabilityUnavailable() && !selectionFailure) {
      if (box) box.remove();
      return;
    }
    if (!box) {
      box = document.createElement('div');
      box.id = 'bk-availability-status';
      box.setAttribute('role', 'alert');
      box.style.cssText = 'margin:10px 0;padding:12px 14px;border-radius:10px;border:1px solid rgba(255,180,0,.45);background:rgba(255,180,0,.08);font-size:15px;line-height:1.45';
      msgEl.parentNode.insertBefore(box, msgEl);
    }
    box.textContent = '';
    const text = document.createElement('p');
    text.style.margin = '0 0 8px';
    text.textContent = selectionFailure || availabilityUnavailableMessage();
    const actions = document.createElement('div');
    actions.style.cssText = 'display:flex;gap:10px;flex-wrap:wrap';
    const retry = document.createElement('button');
    retry.type = 'button';
    retry.id = 'bk-availability-retry';
    retry.textContent = 'Try again';
    retry.style.cssText = 'min-height:44px;padding:8px 16px;border-radius:999px;font:inherit;font-weight:700;cursor:pointer';
    retry.addEventListener('click', async () => {
      retry.disabled = true;
      retry.textContent = 'Checking…';
      if (availabilityUnavailable()) await reloadAvailability();
      await reconcileSelection();
      renderAvailabilityStatus();
    });
    const call = document.createElement('a');
    call.href = 'tel:+15513893986';
    call.textContent = 'Call (551) 389-3986';
    call.style.cssText = 'min-height:44px;display:inline-flex;align-items:center;padding:8px 4px;font-weight:700;white-space:nowrap';
    const textLink = document.createElement('a');
    textLink.href = 'sms:+15513893986';
    textLink.textContent = 'Text us';
    textLink.style.cssText = 'min-height:44px;display:inline-flex;align-items:center;padding:8px 4px;font-weight:700;white-space:nowrap';
    actions.appendChild(retry);
    actions.appendChild(call);
    actions.appendChild(textLink);
    box.appendChild(text);
    box.appendChild(actions);
  }

  async function reloadAvailability() {
    if (!window.BkAvailability || typeof window.BkAvailability.load !== 'function') return;
    await window.BkAvailability.load();
    afterAvailabilityLoad({ verify: false });
  }

  function afterAvailabilityLoad({ verify = true } = {}) {
    renderAvailabilityStatus();
    try {
      const dateEl = document.getElementById('f-date');
      const altDate = document.getElementById('f-alt-date');
      if (dateEl && typeof window.bkEarliestBookable === 'function') {
        dateEl.min = window.bkEarliestBookable();
      }
      if (altDate && typeof window.bkEarliestBookable === 'function') {
        altDate.min = window.bkEarliestBookable();
      }
    } catch (_) { /* */ }
    try {
      if (typeof window.bkRefreshTimeSlots === 'function' && document.getElementById('f-date')?.value) {
        window.bkRefreshTimeSlots();
      }
    } catch (_) { /* */ }
    refreshArrivalWindowsForDates();
    if (verify && document.getElementById('f-date')?.value) reconcileSelection();
  }

  function eligibleSlotsForWindow(windowVal, allowed) {
    const slots = Array.isArray(allowed) ? allowed : [];
    if (windowVal === 'anytime') return slots.slice();
    const bounds = WINDOW_BOUNDS[windowVal];
    if (!bounds) return [];
    return slots.filter((s) => {
      const m = SLOT_MINUTES[s];
      return m != null && m >= bounds[0] && m <= bounds[1];
    });
  }

  function track(name, props) {
    try {
      if (window.Cardetail1Revenue && typeof window.Cardetail1Revenue.track === 'function') {
        window.Cardetail1Revenue.track(name, props || {});
      } else if (window.CheckoutAnalytics && typeof window.CheckoutAnalytics.track === 'function') {
        window.CheckoutAnalytics.track(name, props || {});
      }
    } catch (_) { /* non-blocking */ }
  }

  function deviceType() {
    try {
      const w = window.innerWidth || 0;
      if (w && w < 768) return 'mobile';
      if (w && w < 1024) return 'tablet';
      return 'desktop';
    } catch (_) {
      return 'unknown';
    }
  }

  const VALIDATION_FIELD_NAMES = {
    'f-first': 'first_name',
    'f-last': 'last_name',
    'f-phone': 'phone',
    'f-email': 'email',
    'f-addr': 'service_address',
    'f-date': 'preferred_date',
    'f-arrival-window': 'arrival_window',
    'f-alt-date': 'alternate_date',
    'f-alt-arrival-window': 'alternate_arrival_window',
  };

  const REQUIRED_FIELD_MESSAGES = {
    'f-first': 'Enter your first name.',
    'f-last': 'Enter your last name.',
    'f-phone': 'Enter a mobile phone number.',
    'f-email': 'Enter your email address.',
    'f-addr': 'Enter the service address.',
    'f-date': 'Select a preferred date.',
    'f-arrival-window': 'Select a preferred arrival window.',
  };

  function analyticsValidation(fieldId, code) {
    if (!window.Cardetail1CheckoutAnalytics) return;
    window.Cardetail1CheckoutAnalytics.onValidationError(
      4,
      code || 'validation_failed',
      VALIDATION_FIELD_NAMES[fieldId]
    );
  }

  function describedBy(el, id) {
    if (!el || !id) return;
    const ids = String(el.getAttribute('aria-describedby') || '').split(/\s+/).filter(Boolean);
    if (!ids.includes(id)) ids.push(id);
    el.setAttribute('aria-describedby', ids.join(' '));
  }

  function ensureFieldError(fieldId) {
    if (fieldId === 'f-arrival-window') return document.getElementById('f-arrival-error');
    if (fieldId === 'f-alt-arrival-window') return document.getElementById('f-alt-arrival-error');
    const field = document.getElementById(fieldId);
    if (!field) return null;
    const id = fieldId + '-error';
    let error = document.getElementById(id);
    if (!error) {
      error = document.createElement('p');
      error.id = id;
      error.className = 'bk-field-error';
      error.setAttribute('role', 'alert');
      error.hidden = true;
      const host = field.closest('.fg') || field.parentNode;
      if (host) host.appendChild(error);
    }
    describedBy(field, id);
    return error;
  }

  function setFieldError(fieldId, message) {
    if (fieldId === 'f-arrival-window' && primaryArrival) {
      primaryArrival.showError(message);
    } else if (fieldId === 'f-alt-arrival-window' && altArrival) {
      altArrival.showError(message);
    } else {
      const error = ensureFieldError(fieldId);
      if (error) {
        error.textContent = message || '';
        error.hidden = !message;
      }
    }
    const field = document.getElementById(fieldId);
    if (field) field.setAttribute('aria-invalid', message ? 'true' : 'false');
  }

  function clearFieldError(fieldId) {
    if (fieldId === 'f-arrival-window' && primaryArrival) primaryArrival.clearError();
    else if (fieldId === 'f-alt-arrival-window' && altArrival) altArrival.clearError();
    else {
      const error = document.getElementById(fieldId + '-error');
      if (error) { error.textContent = ''; error.hidden = true; }
    }
    const field = document.getElementById(fieldId);
    if (field) field.setAttribute('aria-invalid', 'false');
  }

  function focusInvalidField(fieldId) {
    let target = document.getElementById(fieldId);
    if (fieldId === 'f-arrival-window') {
      target = document.getElementById('f-arrival-mode-anytime') || document.getElementById('f-arrival-window-select');
    } else if (fieldId === 'f-alt-arrival-window') {
      target = document.getElementById('f-alt-arrival-mode-anytime') || document.getElementById('f-alt-arrival-window-select');
    }
    if (!target) return;
    if (typeof target.scrollIntoView === 'function') {
      try { target.scrollIntoView({ block: 'center', behavior: 'smooth' }); } catch (_) { target.scrollIntoView(); }
    }
    try { target.focus({ preventScroll: true }); } catch (_) { target.focus(); }
  }

  function validateDetailsFields() {
    const required = ['f-first', 'f-last', 'f-phone', 'f-email', 'f-addr', 'f-date'];
    if (primaryArrival?.mode() === 'specific') required.push('f-arrival-window');
    const invalid = [];
    required.forEach((fieldId) => {
      const field = document.getElementById(fieldId);
      if (!field || !String(field.value || '').trim()) {
        const message = REQUIRED_FIELD_MESSAGES[fieldId] || 'Complete this field.';
        setFieldError(fieldId, message);
        analyticsValidation(fieldId, 'required');
        invalid.push(fieldId);
      } else {
        clearFieldError(fieldId);
      }
    });

    const email = document.getElementById('f-email');
    if (email && String(email.value || '').trim() && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(email.value).trim())) {
      setFieldError('f-email', 'Enter a valid email address, such as name@example.com.');
      analyticsValidation('f-email', 'invalid_email');
      if (!invalid.includes('f-email')) invalid.push('f-email');
    }

    const phone = typeof window.bkValidateContactPhone === 'function'
      ? window.bkValidateContactPhone()
      : { ok: true };
    if (phone && phone.ok === false && document.getElementById('f-phone')?.value?.trim()) {
      setFieldError('f-phone', phone.message || 'Enter a valid mobile phone number.');
      analyticsValidation('f-phone', 'invalid_phone');
      if (!invalid.includes('f-phone')) invalid.push('f-phone');
    }
    const first = required.find((id) => invalid.includes(id)) || invalid[0] || '';
    return { ok: !first, firstInvalid: first };
  }

  function wireInlineValidation() {
    const placeholders = {
      'f-first': 'First name',
      'f-last': 'Last name',
      'f-phone': 'Mobile number',
      'f-email': 'Email address',
      'f-addr': 'Street address, city, and state',
    };
    Object.keys(placeholders).forEach((fieldId) => {
      const field = document.getElementById(fieldId);
      if (!field) return;
      field.placeholder = placeholders[fieldId];
      ensureFieldError(fieldId);
      if (field.dataset.bkValidationBound) return;
      field.dataset.bkValidationBound = '1';
      field.addEventListener(fieldId === 'f-date' ? 'change' : 'input', () => clearFieldError(fieldId));
    });
    ['f-date', 'f-alt-date'].forEach((fieldId) => {
      const field = document.getElementById(fieldId);
      if (!field) return;
      ensureFieldError(fieldId);
      if (field.dataset.bkValidationBound) return;
      field.dataset.bkValidationBound = '1';
      field.addEventListener('change', () => clearFieldError(fieldId));
    });
  }

  function ensureStyles() {
    const cssText = [
      '.bk-details-compact{gap:10px 14px}',
      '.bk-details-compact .fg{margin:0}',
      '.bk-details-compact .fl{margin-bottom:4px;font-size:12.5px}',
      '.bk-details-compact .fi,.bk-details-compact .fsel,.bk-details-compact .fta{min-height:44px}',
      '.bk-details-compact .fta{min-height:72px;resize:vertical}',
      '.bk-field-help{margin:4px 0 0;font-size:12px;line-height:1.45;color:var(--mu,#666)}',
      '.bk-field-error{margin:5px 0 0;color:#b42318;font-size:12.5px;font-weight:600;line-height:1.4}',
      '.bk-field-error[hidden]{display:none!important}',
      '.bk-details-compact [aria-invalid="true"]{border-color:#b42318!important;box-shadow:0 0 0 2px rgba(180,35,24,.12)}',
      '.bk-alt-section{display:flex;flex-direction:column;gap:8px;padding-top:2px}',
      '.bk-alt-check{display:flex;align-items:center;gap:10px;font-size:13.5px;font-weight:600;cursor:pointer;min-height:44px}',
      '.bk-alt-check input{width:18px;height:18px;flex:0 0 auto}',
      '.bk-alt-fields{display:flex;flex-direction:column;gap:8px}',
      '.bk-alt-fields[hidden]{display:none!important}',
      '.bk-alt-grid{display:grid;grid-template-columns:1fr 1fr;gap:10px 14px}',
      '.bk-arrival-pref{display:flex;flex-direction:column;gap:8px;min-width:0}',
      '.bk-arrival-choices{display:grid;grid-template-columns:1fr 1fr;gap:8px;min-width:0}',
      '.bk-arrival-choice{display:flex;align-items:flex-start;gap:10px;min-height:44px;padding:10px 12px;border:1px solid rgba(0,0,0,.14);border-radius:10px;cursor:pointer;min-width:0;box-sizing:border-box;background:#fff}',
      '.bk-arrival-choice:focus-within{outline:2px solid #111;outline-offset:2px}',
      '.bk-arrival-choice input{width:18px;height:18px;margin-top:2px;flex:0 0 auto}',
      '.bk-arrival-choice-inner{display:flex;flex-direction:column;gap:2px;min-width:0}',
      '.bk-arrival-choice-row{display:flex;flex-wrap:wrap;align-items:center;gap:6px}',
      '.bk-arrival-choice-label{font-size:13.5px;font-weight:600;line-height:1.3}',
      '.bk-arrival-choice-sub{font-size:12px;line-height:1.4;color:var(--mu,#666)}',
      '.bk-arrival-badge{font-size:10.5px;font-weight:700;letter-spacing:.02em;text-transform:uppercase;padding:2px 6px;border-radius:4px;background:#f0f0f0;color:#333;border:1px solid rgba(0,0,0,.1)}',
      '.bk-arrival-specific{display:flex;flex-direction:column;gap:6px;min-width:0}',
      '.bk-arrival-specific[hidden]{display:none!important}',
      '@media (max-width:720px){.bk-arrival-choices{grid-template-columns:1fr}.bk-alt-grid{grid-template-columns:1fr}.bk-details-compact{overflow-x:hidden}}',
      '.bk-weekend-label{font-size:12px;color:var(--mu,#666);margin-top:2px}',
      '.bk-recovery{display:none;border:1px solid rgba(180,100,0,.35);background:#fff8ef;border-radius:12px;padding:14px;margin:8px 0;flex-direction:column;gap:10px}',
      '.bk-recovery.open{display:flex}',
      '.bk-recovery h4{margin:0;font-size:15px}',
      '.bk-recovery p{margin:0;font-size:13px;line-height:1.5;color:#444}',
      '.bk-recovery-actions{display:flex;flex-wrap:wrap;gap:8px}',
      '.bk-recovery-actions button{font:inherit;font-size:13px;padding:10px 14px;border-radius:999px;border:1px solid rgba(0,0,0,.2);background:#fff;cursor:pointer;min-height:44px}',
      '.bk-recovery-actions button.primary{background:#111;color:#fff;border-color:#111}',
      '.bk-nearby-list{display:flex;flex-direction:column;gap:6px}',
      '.bk-nearby-list button{text-align:left;padding:10px 12px;border-radius:10px;border:1px solid rgba(0,0,0,.12);background:#fff;cursor:pointer;font:inherit;font-size:13px;min-height:44px}',
      '.bk-site-summary{font-size:13px;line-height:1.55;color:#333}',
      '.bk-rush-note{display:flex;align-items:center;flex-wrap:wrap;gap:6px;font-size:12.5px;line-height:1.45;color:var(--mu,#666);margin:0}',
      '.bk-rush-note a{white-space:nowrap}',
    ].join('');
    let css = document.getElementById('bk-conversion-styles');
    if (!css) {
      css = document.createElement('style');
      css.id = 'bk-conversion-styles';
      document.head.appendChild(css);
    }
    css.textContent = cssText;
  }

  function slotsForIso(iso) {
    const slotsFn = typeof window.bkSlotsFor === 'function' ? window.bkSlotsFor : null;
    return iso && slotsFn ? (slotsFn(iso) || []) : [];
  }

  function rvExteriorWashMinutes(st) {
    if (!st) return 0;
    const vehicles = Array.isArray(st.vehicles) ? st.vehicles : [];
    let minutes = 0;
    let matchedCurrent = false;
    function washMinutes(ft) {
      return Math.max(90, Math.ceil((130 * ft - 1000) / 15));
    }
    vehicles.forEach(function (vehicle) {
      if (!vehicle || vehicle.pkgId !== 'exterior_wash') return;
      const ft = Number(vehicle.lengthFt || 0);
      if (!(ft > 0)) return;
      minutes += washMinutes(ft);
      if (st.pkgId === 'exterior_wash' && Number(st.lengthFt || 0) === ft) matchedCurrent = true;
    });
    if (st.cat === 'rvs' && st.pkgId === 'exterior_wash' && !matchedCurrent) {
      const ft = Number(st.lengthFt || 0);
      if (ft > 0) minutes += washMinutes(ft);
    }
    return minutes;
  }

  /**
   * The cart the calendar asks about (same rows the booking payload uses):
   * category, package, size class and add-ons only. The server reads it only
   * while duration enforcement is active; otherwise it is ignored.
   */
  function scheduleServices() {
    try {
      const st = window.ST;
      if (!st) return null;
      const list = (Array.isArray(st.vehicles) && st.vehicles.length)
        ? st.vehicles
        : [(typeof window.buildCurrentVehicleItem === 'function' ? window.buildCurrentVehicleItem() : null)].filter(Boolean);
      if (!list.length) return null;
      return list.slice(0, 6).map(function (v) {
        const row = {
          cat: String((v && v.cat) || ''),
          pkgId: String((v && v.pkgId) || ''),
          tierKey: String((v && v.tierKey) || ''),
          addons: (Array.isArray(v && v.addons) ? v.addons : []).slice(0, 40).map(function (a) {
            return typeof a === 'string' ? { id: a, qty: 1 } : { id: a && a.id, qty: Number(a && a.qty) || 1 };
          }).filter(function (a) { return !!a.id; }),
        };
        if (v && v.lengthFt) row.lengthFt = String(v.lengthFt);
        return row;
      });
    } catch (_) {
      return null;
    }
  }

  function scheduleDemand() {
    let durationMinutes = 0;
    try {
      if (window.CD1CeramicBooking && typeof window.CD1CeramicBooking.appointmentMinutes === 'function') {
        durationMinutes = Number(window.CD1CeramicBooking.appointmentMinutes()) || 0;
      }
    } catch (_) { /* catalog not on this page */ }
    if (!(durationMinutes > 0)) {
      try { durationMinutes = rvExteriorWashMinutes(window.ST); }
      catch (_) { durationMinutes = 0; }
    }
    return {
      durationMinutes,
      companionInterior: !!(durationMinutes > 0 && window.ST && window.ST.companionInterior),
      services: scheduleServices(),
    };
  }

  function slotFitsDuration(iso, slot, allowed, demand) {
    const minutes = Number(demand && demand.durationMinutes) || 0;
    if (!(minutes > 120)) return true;
    const slots = allowed || [];
    const idx = slots.indexOf(slot);
    if (idx < 0) return false;
    const needed = Math.ceil(minutes / 120);
    if (needed <= slots.length - idx) return true;
    return idx === 0;
  }

  function fittingSlotsForWindow(windowVal, allowed, iso, demand) {
    return eligibleSlotsForWindow(windowVal, allowed).filter((slot) => (
      slotFitsDuration(iso, slot, allowed, demand)
    ));
  }

  function messageForScheduleError(error, userMessage) {
    if (userMessage) return userMessage;
    if (error === 'availability_unavailable') return availabilityUnavailableMessage();
    if (error === 'booking_verification_unavailable') {
      return 'We could not check which times are still open right now. Please try again in a minute, or call or text (551) 389-3986 for help with your request.';
    }
    if (error === 'ceramic_duration_exceeds_day') return DURATION_MSG;
    if (error === 'booking_slot_unavailable') return SLOT_TAKEN_MSG;
    if (error === 'booking_date_unavailable') return ADVANCE_UNAVAILABLE_MSG;
    return 'Please choose an available date and time.';
  }

  function arrivalDateIsUsable(iso, allowed) {
    if (!iso || !Array.isArray(allowed) || !allowed.length || availabilityUnavailable()) return false;
    const parsed = typeof window.bkIsoParts === 'function' ? window.bkIsoParts(iso) : null;
    if (!parsed) return false;
    try { if (pageHolidayClosed(parsed.iso || iso)) return false; } catch (_) { return false; }
    const minIso = typeof window.bkEarliestBookable === 'function' ? window.bkEarliestBookable() : '';
    return !minIso || iso >= minIso;
  }

  /**
   * Shared arrival-preference controller for primary + alternate.
   * Mode radios + optional specific select write to a hidden canonical field.
   */
  function createArrivalPreferenceController(cfg) {
    const rootEl = document.querySelector(cfg.rootSelector);
    if (!rootEl || rootEl.dataset.bkArrivalWired) return null;
    rootEl.dataset.bkArrivalWired = '1';

    const anytimeRadio = document.getElementById(cfg.anytimeId);
    const specificRadio = document.getElementById(cfg.specificId);
    const selectEl = document.getElementById(cfg.selectId);
    const hiddenEl = document.getElementById(cfg.hiddenId);
    const specificWrap = document.getElementById(cfg.specificWrapId);
    const anytimeHelp = document.getElementById(cfg.anytimeHelpId);
    const specificHelp = document.getElementById(cfg.specificHelpId);
    const compatMsg = document.getElementById(cfg.compatMsgId);
    const closedMsg = document.getElementById(cfg.closedMsgId);
    const errorEl = document.getElementById(cfg.errorId);
    const dateEl = document.getElementById(cfg.dateId);
    let automaticAnytime = false;

    if (!anytimeRadio || !specificRadio || !selectEl || !hiddenEl) return null;

    function mode() {
      if (anytimeRadio.checked) return 'anytime';
      if (specificRadio.checked) return 'specific';
      return '';
    }

    function setHidden(val, emit) {
      const next = val || '';
      if (hiddenEl.value === next && !emit) return;
      hiddenEl.value = next;
      if (emit) {
        hiddenEl.dispatchEvent(new Event('change', { bubbles: true }));
      }
    }

    function setMsg(el, show, text) {
      if (!el) return;
      if (text) el.textContent = text;
      el.hidden = !show;
    }

    function clearError() {
      setMsg(errorEl, false, '');
      if (errorEl) errorEl.textContent = '';
    }

    function showError(message) {
      setMsg(errorEl, !!message, message || '');
    }

    function updateDisclosure() {
      const m = mode();
      const isAnytime = m === 'anytime';
      const isSpecific = m === 'specific';
      if (specificWrap) specificWrap.hidden = !isSpecific;
      setMsg(anytimeHelp, isAnytime);
      if (specificHelp) specificHelp.hidden = !(isSpecific && !!selectEl.value);
      if (!isSpecific) {
        setMsg(compatMsg, false);
        setMsg(closedMsg, false);
      }
    }

    function refreshSelectOptions(opts) {
      const options = opts || {};
      const iso = dateEl?.value || '';
      const allowed = slotsForIso(iso);
      const closed = !arrivalDateIsUsable(iso, allowed);
      const prevSpecific = selectEl.value;
      let keep = '';

      [...selectEl.options].forEach((opt) => {
        if (!opt.value) return;
        if (!SPECIFIC_WINDOWS.includes(opt.value)) {
          opt.disabled = true;
          opt.hidden = true;
          return;
        }
        const ok = !closed && fittingSlotsForWindow(opt.value, allowed, iso, scheduleDemand()).length > 0;
        opt.disabled = !ok;
        opt.hidden = !ok;
        if (ok && opt.value === prevSpecific) keep = prevSpecific;
      });

      selectEl.disabled = closed || mode() !== 'specific';

      if (closed) {
        const closedMode = mode();
        if (availabilityUnavailable()) {
          updateDisclosure();
          return { closed: true, cleared: false, preserved: true };
        }
        if (prevSpecific) selectEl.value = '';
        if (closedMode === 'anytime') {
          anytimeRadio.checked = false;
          automaticAnytime = false;
        }
        setMsg(compatMsg, false);
        setMsg(closedMsg, closedMode === 'specific', CLOSED_MSG);
        if (closedMode === 'specific' || closedMode === 'anytime') setHidden('', !!options.emit);
        updateDisclosure();
        return { closed: true, cleared: !!prevSpecific, preserved: false };
      }

      setMsg(closedMsg, false);

      if (mode() === 'specific') {
        if (prevSpecific && !keep) {
          selectEl.value = '';
          setHidden('', !!options.emit);
          setMsg(compatMsg, true, COMPAT_MSG);
          updateDisclosure();
          return { closed: false, cleared: true, preserved: false };
        }
        if (keep) {
          selectEl.value = keep;
          setHidden(keep, !!options.emit);
          if (!options.keepCompatVisible) setMsg(compatMsg, false);
          updateDisclosure();
          return { closed: false, cleared: false, preserved: true };
        }
        setHidden(selectEl.value || '', !!options.emit);
        updateDisclosure();
        return { closed: false, cleared: false, preserved: false };
      }

      if (mode() === 'anytime') {
        const anytimeOk = fittingSlotsForWindow('anytime', allowed, iso, scheduleDemand()).length > 0;
        setHidden(anytimeOk ? 'anytime' : '', !!options.emit);
        setMsg(compatMsg, false);
      }

      updateDisclosure();
      return { closed: false, cleared: false, preserved: false };
    }

    function applyMode(nextMode, opts) {
      const options = opts || {};
      automaticAnytime = options.automatic === true;
      if (nextMode === 'anytime') {
        anytimeRadio.checked = true;
        specificRadio.checked = false;
        selectEl.value = '';
        setHidden('anytime', options.emit !== false);
        setMsg(compatMsg, false);
        setMsg(closedMsg, false);
        clearError();
      } else if (nextMode === 'specific') {
        anytimeRadio.checked = false;
        specificRadio.checked = true;
        if (!options.preserveSelect) {
          selectEl.value = '';
          setHidden('', options.emit !== false);
        } else {
          setHidden(selectEl.value || '', options.emit !== false);
        }
        clearError();
        refreshSelectOptions({ emit: false });
      } else {
        anytimeRadio.checked = false;
        specificRadio.checked = false;
        selectEl.value = '';
        setHidden('', options.emit !== false);
        setMsg(compatMsg, false);
        setMsg(closedMsg, false);
      }
      updateDisclosure();
      if (options.verify !== false && typeof cfg.onChange === 'function') cfg.onChange();
    }

    function setValue(windowVal, opts) {
      const options = opts || {};
      if (!windowVal) {
        applyMode('', options);
        return;
      }
      if (windowVal === 'anytime') {
        applyMode('anytime', options);
        refreshSelectOptions({ emit: false });
        return;
      }
      if (!isKnownWindow(windowVal) || windowVal === 'anytime') return;
      automaticAnytime = false;
      anytimeRadio.checked = false;
      specificRadio.checked = true;
      refreshSelectOptions({ emit: false });
      const allowed = slotsForIso(dateEl?.value || '');
      if (fittingSlotsForWindow(windowVal, allowed, dateEl?.value || '', scheduleDemand()).length) {
        selectEl.value = windowVal;
        setHidden(windowVal, options.emit !== false);
        setMsg(compatMsg, false);
      } else {
        selectEl.value = '';
        setHidden('', options.emit !== false);
        setMsg(compatMsg, true, COMPAT_MSG);
      }
      updateDisclosure();
      if (options.verify !== false && typeof cfg.onChange === 'function') cfg.onChange();
    }

    function clear() {
      applyMode('', { emit: false, verify: false });
      clearError();
      setMsg(compatMsg, false);
      setMsg(closedMsg, false);
    }

    anytimeRadio.addEventListener('change', () => {
      if (!anytimeRadio.checked) return;
      applyMode('anytime');
      track('arrival_window_selected', {
        funnel_step: 'info',
        device_type: deviceType(),
      });
    });

    specificRadio.addEventListener('change', () => {
      if (!specificRadio.checked) return;
      applyMode('specific');
      track('arrival_window_selected', {
        funnel_step: 'info',
        device_type: deviceType(),
      });
    });

    selectEl.addEventListener('change', () => {
      const val = selectEl.value || '';
      setHidden(val, true);
      setMsg(compatMsg, false);
      clearError();
      updateDisclosure();
      if (typeof cfg.onChange === 'function') cfg.onChange();
      if (val) {
        track('arrival_window_selected', {
          funnel_step: 'info',
          device_type: deviceType(),
        });
      }
    });

    // Restore a saved preference as input only; it carries no verified slot.
    const saved = hiddenEl.value;
    if (isKnownWindow(saved)) setValue(saved, { emit: false, verify: false });
    else applyMode('', { emit: false, verify: false });

    return {
      mode,
      refresh: refreshSelectOptions,
      setValue,
      clear,
      showError,
      clearError,
      selectDefault: () => applyMode('anytime', { automatic: true, verify: false }),
      clearDefault: () => {
        if (automaticAnytime) applyMode('', { emit: false, verify: false });
      },
      getValue: () => hiddenEl.value || '',
      root: rootEl,
    };
  }

  let primaryArrival = null;
  let altArrival = null;

  let reconcileToken = 0;
  let verifiedSelection = null;
  let selectionFailure = '';
  const MAX_SELECTION_REQUEST_MS = 15000;

  function selectionContext() {
    const date = document.getElementById('f-date')?.value || '';
    const windowVal = primaryArrival?.getValue() || (!primaryArrival?.mode() ? 'anytime' : '');
    const allowed = slotsForIso(date);
    const demand = scheduleDemand();
    const slots = fittingSlotsForWindow(windowVal, allowed, date, demand);
    if (!arrivalDateIsUsable(date, allowed) || !slots.length) return null;
    return { date, windowVal, demand, slots, key: JSON.stringify([date, windowVal, demand]) };
  }

  function syncOperationalSlot() {
    const timeEl = document.getElementById('f-time');
    if (!timeEl) return;
    const expected = selectionContext();
    const choice = expected && verifiedSelection?.key === expected.key &&
      expected.slots.includes(verifiedSelection.time) ? verifiedSelection.time : '';
    // Calendar choices and nearby suggestions are never a substitute for live selection.
    if (choice && timeEl.tagName === 'SELECT' && ![...timeEl.options].some((opt) => opt.value === choice)) {
      const opt = document.createElement('option');
      opt.value = choice;
      opt.textContent = choice;
      opt.dataset.slot = '1';
      timeEl.appendChild(opt);
    }
    timeEl.value = choice;
  }

  async function reconcileSelection() {
    const token = ++reconcileToken;
    const expected = selectionContext();
    verifiedSelection = null;
    selectionFailure = '';
    syncOperationalSlot();
    if (!expected) {
      renderAvailabilityStatus();
      return { ok: false, message: availabilityUnavailableMessage() };
    }

    const started = performance.now();
    let data;
    try {
      data = await window.BkAvailability?.selection?.(expected.date, expected.windowVal, expected.demand);
    } catch (_) { /* handle a failed request like an unavailable response */ }
    if (token !== reconcileToken) return { ok: false, stale: true };

    const current = selectionContext();
    const currentChoice = current?.key === expected.key;
    const fresh = performance.now() - started < MAX_SELECTION_REQUEST_MS;
    const matchingResponse = data?.preferredDate === expected.date && data?.preferredArrivalWindow === expected.windowVal;
    if (currentChoice && fresh && matchingResponse && data.ok === true &&
        data.available === true && current.slots.includes(data.preferredTime)) {
      verifiedSelection = { key: expected.key, time: data.preferredTime };
      if (!primaryArrival.mode()) primaryArrival.selectDefault();
      clearFieldError('f-arrival-window');
      document.getElementById('bk-slot-recovery')?.classList.remove('open');
      syncOperationalSlot();
      if (typeof window.bkShowScheduleMsg === 'function') window.bkShowScheduleMsg('');
      maybeShowLateSlotNotice(current.date, data.preferredTime);
      renderAvailabilityStatus();
      return { ok: true };
    }

    primaryArrival?.clearDefault();
    const unavailable = currentChoice && fresh && data?.ok === true && data.available === false &&
      (!data.preferredDate || data.preferredDate === expected.date) &&
      (!data.preferredArrivalWindow || data.preferredArrivalWindow === expected.windowVal);
    const scheduleDown = currentChoice && fresh && data?.error === 'availability_unavailable';
    const error = unavailable ? (data.error || 'booking_slot_unavailable')
      : scheduleDown ? 'availability_unavailable' : 'booking_verification_unavailable';
    const message = messageForScheduleError(error, unavailable || scheduleDown ? data.userMessage : undefined);
    if (typeof window.bkShowScheduleMsg === 'function') window.bkShowScheduleMsg(message);
    if (unavailable) openRecovery(error, { stayOnStep: true });
    else selectionFailure = message;
    renderAvailabilityStatus();
    return { ok: false, message, error };
  }

  /**
   * Suggestions preserve the existing draft and still need live verification.
   */
  function applyScheduleSelection(date, windowVal) {
    const dateEl = document.getElementById('f-date');
    if (dateEl && date) dateEl.value = date;
    refreshArrivalWindowsForDates();
    primaryArrival?.setValue(windowVal, { verify: false });
    if (dateEl) dateEl.dispatchEvent(new Event('change', { bubbles: true }));
  }

  function businessTodayIso() {
    if (window.BkAvailability && window.BkAvailability.snapshot && window.BkAvailability.snapshot.today) {
      return window.BkAvailability.snapshot.today;
    }
    try {
      return new Intl.DateTimeFormat('en-CA', {
        timeZone: 'America/New_York',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
      }).format(new Date());
    } catch (_) {
      const d = new Date();
      const y = d.getFullYear();
      const mo = String(d.getMonth() + 1).padStart(2, '0');
      const day = String(d.getDate()).padStart(2, '0');
      return y + '-' + mo + '-' + day;
    }
  }

  function maybeShowLateSlotNotice(iso, preferredTime) {
    if (typeof window.bkShowScheduleMsg !== 'function') return;
    if (!iso || preferredTime !== SAME_DAY_LATE_SLOT) return;
    if (iso !== businessTodayIso()) return;
    window.bkShowScheduleMsg(LATE_SAME_DAY_MSG);
  }

  function refreshArrivalWindowsForDates(opts) {
    const options = opts || {};
    if (primaryArrival) primaryArrival.refresh({ emit: !!options.emit, keepCompatVisible: false });
    if (altArrival) altArrival.refresh({ emit: false, keepCompatVisible: false });
    syncOperationalSlot();
  }

  function wireArrivalPreferences() {
    if (!primaryArrival) {
      primaryArrival = createArrivalPreferenceController({
        rootSelector: '[data-arrival-pref="primary"]',
        anytimeId: 'f-arrival-mode-anytime',
        specificId: 'f-arrival-mode-specific',
        selectId: 'f-arrival-window-select',
        hiddenId: 'f-arrival-window',
        specificWrapId: 'bk-arrival-specific',
        anytimeHelpId: 'f-arrival-anytime-help',
        specificHelpId: 'f-arrival-specific-help',
        compatMsgId: 'f-arrival-compat-msg',
        closedMsgId: 'f-arrival-closed-msg',
        errorId: 'f-arrival-error',
        dateId: 'f-date',
        onChange: () => {
          if (typeof window.bkShowScheduleMsg === 'function') window.bkShowScheduleMsg('');
          syncOperationalSlot();
          reconcileSelection();
        },
      });
    }

    if (!altArrival) {
      altArrival = createArrivalPreferenceController({
        rootSelector: '[data-arrival-pref="alt"]',
        anytimeId: 'f-alt-arrival-mode-anytime',
        specificId: 'f-alt-arrival-mode-specific',
        selectId: 'f-alt-arrival-window-select',
        hiddenId: 'f-alt-arrival-window',
        specificWrapId: 'bk-alt-arrival-specific',
        anytimeHelpId: 'f-alt-arrival-anytime-help',
        specificHelpId: 'f-alt-arrival-specific-help',
        compatMsgId: 'f-alt-arrival-compat-msg',
        closedMsgId: 'f-alt-arrival-closed-msg',
        errorId: 'f-alt-arrival-error',
        dateId: 'f-alt-date',
        onChange: () => {},
      });
    }
  }

  function setPrimaryArrivalWindow(windowVal) {
    if (primaryArrival) primaryArrival.setValue(windowVal);
  }

  function wireAlternateDate() {
    const check = document.getElementById('f-has-alternate');
    const fields = document.getElementById('bk-alt-fields');
    const flex = document.getElementById('f-flexibility');
    const altDate = document.getElementById('f-alt-date');
    if (!check || !fields || check.dataset.bkWired) return;
    check.dataset.bkWired = '1';

    function setFlex() {
      if (flex) flex.value = check.checked ? 'alternate_date' : 'exact';
    }

    function clearAlt() {
      if (altDate) altDate.value = '';
      if (altArrival) altArrival.clear();
      else {
        const altWin = document.getElementById('f-alt-arrival-window');
        if (altWin) altWin.value = '';
      }
    }

    check.addEventListener('change', () => {
      if (check.checked) {
        fields.hidden = false;
        setFlex();
        if (altArrival) altArrival.refresh({ emit: false });
        track('flexibility_selected', {
          flexibility_mode: 'alternate_date',
          funnel_step: 'info',
          device_type: deviceType(),
        });
        return;
      }
      const altWinVal = document.getElementById('f-alt-arrival-window')?.value || '';
      const hadValues = !!(altDate?.value || altWinVal);
      if (hadValues) {
        const ok = window.confirm('Remove your alternate date and arrival window?');
        if (!ok) {
          check.checked = true;
          return;
        }
      }
      fields.hidden = true;
      clearAlt();
      setFlex();
      track('flexibility_selected', {
        flexibility_mode: 'exact',
        funnel_step: 'info',
        device_type: deviceType(),
      });
    });

    if (typeof window.bkEarliestBookable === 'function' && altDate) {
      altDate.min = window.bkEarliestBookable();
    }
    if (altDate && !altDate.dataset.bkAltWinRefresh) {
      altDate.dataset.bkAltWinRefresh = '1';
      altDate.addEventListener('change', () => {
        if (altArrival) altArrival.refresh({ emit: false });
      });
    }
    setFlex();
  }

  function wireUtilitiesTrack() {
    ['f-water', 'f-electric'].forEach((id) => {
      const el = document.getElementById(id);
      if (!el || el.dataset.bkUtilTrack) return;
      el.dataset.bkUtilTrack = '1';
      el.addEventListener('change', () => {
        track('utilities_completed', { funnel_step: 'info', device_type: deviceType() });
      });
    });
  }

  function wireWeekendLabel() {
    const dateEl = document.getElementById('f-date');
    if (!dateEl || document.getElementById('bk-weekend-label')) return;
    const label = document.createElement('div');
    label.id = 'bk-weekend-label';
    label.className = 'bk-weekend-label';
    label.hidden = true;
    dateEl.closest('.fg')?.appendChild(label);

    function refresh() {
      const iso = dateEl.value;
      if (!iso || !window.BkAvailability) {
        label.hidden = true;
        return;
      }
      const p = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso);
      if (!p) { label.hidden = true; return; }
      const day = new Date(+p[1], +p[2] - 1, +p[3]).getDay();
      const isWeekend = day === 0 || day === 6;
      const text = typeof window.BkAvailability.customerWeekendLabel === 'function'
        ? window.BkAvailability.customerWeekendLabel()
        : '';
      if (isWeekend && text) {
        label.textContent = text;
        label.hidden = false;
        track('weekend_date_selected', {
          weekend_selected: 'yes',
          funnel_step: 'info',
          device_type: deviceType(),
        });
      } else {
        label.hidden = true;
      }
    }
    dateEl.addEventListener('change', () => {
      track('date_selected', {
        funnel_step: 'info',
        weekend_selected: (() => {
          const iso = dateEl.value;
          const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso || '');
          if (!m) return 'no';
          const day = new Date(+m[1], +m[2] - 1, +m[3]).getDay();
          return (day === 0 || day === 6) ? 'yes' : 'no';
        })(),
        device_type: deviceType(),
      });
      refresh();
      refreshArrivalWindowsForDates();
      reconcileSelection();
    });
  }

  function ensureRecoveryPanel() {
    if (document.getElementById('bk-slot-recovery')) return document.getElementById('bk-slot-recovery');
    const panel = document.createElement('div');
    panel.id = 'bk-slot-recovery';
    panel.className = 'bk-recovery';
    panel.setAttribute('role', 'status');
    panel.innerHTML = [
      '<h4>That time is no longer available, but you don’t need to start over.</h4>',
      '<p>Your vehicle, services, address, notes, and preferences will remain selected.</p>',
      '<div class="bk-recovery-actions">',
      '  <button type="button" class="primary" data-act="nearby">See nearby appointments</button>',
      '  <button type="button" data-act="earliest">Find the earliest opening</button>',
      '  <button type="button" data-act="keep">Keep my request active</button>',
      '</div>',
      '<div class="bk-nearby-list" id="bk-nearby-list" hidden></div>',
    ].join('');
    const scheduleMsg = document.getElementById('f-schedule-msg');
    const parent = scheduleMsg?.parentNode || document.getElementById('bs4');
    if (parent) parent.insertBefore(panel, scheduleMsg ? scheduleMsg.nextSibling : parent.firstChild);

    panel.addEventListener('click', async (ev) => {
      const btn = ev.target.closest('button[data-act]');
      if (!btn) return;
      const act = btn.getAttribute('data-act');
      if (act === 'keep') {
        panel.classList.remove('open');
        return;
      }
      track('nearby_slots_opened', {
        funnel_step: 'recovery',
        device_type: deviceType(),
      });
      const from = document.getElementById('f-date')?.value || '';
      const demand = scheduleDemand();
      const data = window.BkAvailability
        ? await window.BkAvailability.nearby(from, act === 'earliest' ? 3 : 6, demand)
        : { openings: [] };
      const list = document.getElementById('bk-nearby-list');
      if (data && data.ok === false && (data.error === 'booking_verification_unavailable' || data.error === 'availability_unavailable')) {
        // Fail closed: never present unverified openings, and do not claim
        // that nothing is open — the check itself could not run.
        if (!list) return;
        list.hidden = false;
        const p = document.createElement('p');
        p.className = 'bk-field-help';
        p.setAttribute('role', 'alert');
        p.textContent = messageForScheduleError(data.error, data.userMessage);
        list.textContent = '';
        list.appendChild(p);
        return;
      }
      const openings = ((data && data.openings) || []).filter((o) => (
        slotFitsDuration(o.preferredDate, o.preferredTime, slotsForIso(o.preferredDate), demand)
      ));
      if (!list) return;
      if (!openings.length) {
        list.hidden = false;
        list.innerHTML = '<p class="bk-field-help">No nearby openings found in the next few weeks. Call or text (551) 389-3986 and we will help.</p>';
        return;
      }
      list.hidden = false;
      list.innerHTML = openings.map((o) => {
        const windowVal = o.preferredArrivalWindow || SLOT_TO_WINDOW[o.preferredTime] || 'anytime';
        return '<button type="button" data-date="' + o.preferredDate + '" data-time="' + o.preferredTime + '" data-window="' + windowVal + '">' +
          o.preferredDate + ' · ' + o.preferredTime +
          (o.isWeekend ? ' · weekend' : '') +
          '</button>';
      }).join('');
      list.querySelectorAll('button[data-date]').forEach((b) => {
        b.addEventListener('click', () => {
          const slot = b.getAttribute('data-time') || '';
          const windowVal = b.getAttribute('data-window') || SLOT_TO_WINDOW[slot] || 'anytime';
          applyScheduleSelection(b.getAttribute('data-date'), windowVal);
          panel.classList.remove('open');
          list.hidden = true;
          if (typeof window.bkShowScheduleMsg === 'function') window.bkShowScheduleMsg('');
        });
      });
    });
    return panel;
  }

  function openRecovery(errorCode, { stayOnStep = false } = {}) {
    track('selected_slot_unavailable', {
      error_code: errorCode || 'booking_slot_unavailable',
      funnel_step: 'recovery',
      device_type: deviceType(),
    });
    const panel = ensureRecoveryPanel();
    if (panel) panel.classList.add('open');
    try {
      if (!stayOnStep && typeof window.bkGoTo === 'function') window.bkGoTo(4);
    } catch (_) { /* */ }
  }

  function customerArrivalSummary(win) {
    if (!win) return '';
    if (win === 'anytime') return { label: 'Arrival preference', value: 'Any time that day' };
    return { label: 'Preferred arrival window', value: ARRIVAL_LABELS[win] || win };
  }

  function patchScheduleFns() {
    if (typeof window.bkSlotsFor === 'function') {
      const original = window.bkSlotsFor;
      window.bkSlotsFor = function (iso) {
        // Prefer the shared client even before the snapshot loads — it already
        // applies same-day lead filtering on the legacy weekday inventory.
        if (window.BkAvailability) {
          const fromAvail = window.BkAvailability.slotsForDate(iso);
          try {
            if (pageHolidayClosed(iso)) return [];
          } catch (_) { /* */ }
          return fromAvail;
        }
        return original(iso);
      };
    }

    if (typeof window.bkEarliestBookable === 'function' && window.BkAvailability) {
      const origEarliest = window.bkEarliestBookable;
      window.bkEarliestBookable = function () {
        return window.BkAvailability.earliestBookable() || origEarliest();
      };
    }

    window.bkSyncOperationalSlot = syncOperationalSlot;

    window.bkRefreshTimeSlots = function () {
      const dateEl = document.getElementById('f-date');
      const timeEl = document.getElementById('f-time');
      if (!dateEl || !timeEl) return;
      const iso = dateEl.value;
      if (typeof window.bkShowScheduleMsg === 'function') window.bkShowScheduleMsg('');
      if (timeEl.tagName === 'SELECT') {
        timeEl.querySelectorAll('option[data-slot]').forEach((o) => o.remove());
      }
      if (!iso) { timeEl.value = ''; return; }
      const p = typeof window.bkIsoParts === 'function' ? window.bkIsoParts(iso) : null;
      if (!p) return;
      if (availabilityUnavailable()) {
        if (typeof window.bkShowScheduleMsg === 'function') window.bkShowScheduleMsg(availabilityUnavailableMessage());
        timeEl.value = '';
        renderAvailabilityStatus();
        return;
      }
      if (pageHolidayClosed(p.iso)) {
        if (typeof window.bkShowScheduleMsg === 'function') window.bkShowScheduleMsg('Closed for the holiday. Please choose another date.');
        timeEl.value = '';
        return;
      }
      const minIso = typeof window.bkEarliestBookable === 'function' ? window.bkEarliestBookable() : '';
      if (minIso && p.iso < minIso) {
        if (typeof window.bkShowScheduleMsg === 'function') {
          window.bkShowScheduleMsg(ADVANCE_UNAVAILABLE_MSG);
        }
        timeEl.value = '';
        return;
      }
      // Operational availability (weekday inventory, weekend mode, and admin
      // date overrides) decides whether a date is open — never the weekday alone.
      if (!slotsForIso(iso).length) {
        if (typeof window.bkShowScheduleMsg === 'function') window.bkShowScheduleMsg(DATE_UNAVAILABLE_MSG);
        timeEl.value = '';
        refreshArrivalWindowsForDates();
        return;
      }
      if (timeEl.tagName === 'SELECT' && typeof window.bkSlotsFor === 'function') {
        for (const slot of window.bkSlotsFor(iso)) {
          const opt = document.createElement('option');
          opt.value = slot;
          opt.textContent = slot;
          opt.dataset.slot = '1';
          timeEl.appendChild(opt);
        }
      }
      syncOperationalSlot();
      refreshArrivalWindowsForDates();
    };

    if (document.getElementById('f-arrival-window')) {
      window.bkValidateScheduleSelection = function ({ beforeLive = false } = {}) {
        const iso = document.getElementById('f-date')?.value || '';
        const mode = primaryArrival?.mode();
        const win = primaryArrival?.getValue() || (beforeLive && !mode ? 'anytime' : '');
        if (!iso) return { ok: false, field: 'f-date', message: 'Please select a preferred date.' };
        const p = typeof window.bkIsoParts === 'function' ? window.bkIsoParts(iso) : null;
        if (!p) return { ok: false, field: 'f-date', message: 'Please select a valid date.' };
        if (availabilityUnavailable()) {
          return { ok: false, field: 'f-date', message: availabilityUnavailableMessage() };
        }
        if (pageHolidayClosed(p.iso)) {
          return { ok: false, field: 'f-date', message: 'Closed for the holiday. Please choose another date.' };
        }
        const minIso = typeof window.bkEarliestBookable === 'function' ? window.bkEarliestBookable() : '';
        if (minIso && p.iso < minIso) {
          return { ok: false, field: 'f-date', message: ADVANCE_UNAVAILABLE_MSG };
        }
        if (!slotsForIso(iso).length) return { ok: false, field: 'f-date', message: DATE_UNAVAILABLE_MSG };
        if (!isKnownWindow(win)) {
          return { ok: false, field: 'f-arrival-window', message: win
            ? 'Please select a valid arrival window.' : 'Please select an available arrival window.' };
        }
        syncOperationalSlot();
        const time = document.getElementById('f-time')?.value || '';
        const allowed = slotsForIso(iso);
        const eligible = eligibleSlotsForWindow(win, allowed);
        const demand = scheduleDemand();
        const usable = fittingSlotsForWindow(win, allowed, iso, demand);
        if (!usable.length || (!beforeLive && !usable.includes(time))) {
          const late = demand.durationMinutes > 120 && eligible.length > 0 && !usable.length;
          return {
            ok: false,
            field: 'f-arrival-window',
            message: late ? DURATION_MSG : usable.length
              ? messageForScheduleError('booking_verification_unavailable')
              : 'That arrival window is unavailable on the selected date. Please choose another window.',
          };
        }
        const hasAlt = !!document.getElementById('f-has-alternate')?.checked;
        if (hasAlt) {
          const altDate = document.getElementById('f-alt-date')?.value || '';
          const altWin = document.getElementById('f-alt-arrival-window')?.value || '';
          if (!altDate) return { ok: false, field: 'f-alt-date', message: 'Please enter an alternate date, or uncheck the alternate date option.' };
          if (altDate === iso) return { ok: false, field: 'f-alt-date', message: 'Alternate date must be different from your preferred date.' };
          const ap = typeof window.bkIsoParts === 'function' ? window.bkIsoParts(altDate) : null;
          if (!ap) return { ok: false, field: 'f-alt-date', message: 'Please select a valid alternate date.' };
          if (pageHolidayClosed(ap.iso)) {
            return { ok: false, field: 'f-alt-date', message: 'Alternate date is closed for the holiday.' };
          }
          if (minIso && ap.iso < minIso) {
            return { ok: false, field: 'f-alt-date', message: ALT_ADVANCE_MSG };
          }
          const altAllowed = typeof window.bkSlotsFor === 'function' ? window.bkSlotsFor(altDate) : [];
          if (!altAllowed.length) {
            return { ok: false, field: 'f-alt-date', message: 'Alternate date is unavailable. Please choose another day.' };
          }
          const altMode = altArrival ? altArrival.mode() : '';
          if (!altMode || !altWin || !isKnownWindow(altWin)) {
            if (altArrival) altArrival.showError('Please select an alternate arrival preference.');
            return { ok: false, field: 'f-alt-arrival-window', message: 'Please select an alternate arrival window.' };
          }
          if (altMode === 'specific' && !altWin) {
            return { ok: false, field: 'f-alt-arrival-window', message: 'Please select an alternate arrival window.' };
          }
          if (!eligibleSlotsForWindow(altWin, altAllowed).length) {
            return { ok: false, field: 'f-alt-arrival-window', message: 'That alternate arrival window is unavailable on the alternate date.' };
          }
          if (altArrival) altArrival.clearError();
        }
        return { ok: true };
      };

      const origContinue = window.bkContinueFromContact;
      if (typeof origContinue === 'function' && !origContinue._bkCompact) {
        window.bkContinueFromContact = async function () {
          const details = validateDetailsFields();
          if (!details.ok) {
            focusInvalidField(details.firstInvalid);
            return;
          }
          const sched = window.bkValidateScheduleSelection({ beforeLive: true });
          if (!sched.ok) {
            const fieldId = sched.field || 'f-date';
            setFieldError(fieldId, sched.message);
            analyticsValidation(fieldId, 'invalid_schedule');
            if (typeof window.bkShowScheduleMsg === 'function') window.bkShowScheduleMsg(sched.message);
            focusInvalidField(fieldId);
            return;
          }
          const infoPanel = document.getElementById('bs4');
          const wasActive = infoPanel?.classList.contains('on');
          const live = await reconcileSelection();
          if (live.stale || (wasActive && !infoPanel.classList.contains('on'))) return;
          const detailsNow = validateDetailsFields();
          if (!detailsNow.ok) {
            focusInvalidField(detailsNow.firstInvalid);
            return;
          }
          const verified = live.ok ? window.bkValidateScheduleSelection() : live;
          if (!verified.ok) {
            const fieldId = verified.field || 'f-arrival-window';
            setFieldError(fieldId, verified.message);
            analyticsValidation(fieldId, verified.error || 'invalid_schedule');
            focusInvalidField(fieldId);
            return;
          }
          if (window.CD1BookingAnalyticsV2 && typeof window.CD1BookingAnalyticsV2.trackContactSubmitted === 'function') {
            window.CD1BookingAnalyticsV2.trackContactSubmitted();
          }
          if (window.Cardetail1CheckoutAnalytics) Cardetail1CheckoutAnalytics.onStepCompleted(4);
          if (typeof window.bkGoTo === 'function') window.bkGoTo(5);
        };
        window.bkContinueFromContact._bkCompact = true;
      }

      const dateEl = document.getElementById('f-date');
      if (dateEl && !dateEl.dataset.bkCompactBound) {
        dateEl.dataset.bkCompactBound = '1';
        dateEl.addEventListener('change', () => {
          primaryArrival?.clearDefault();
          if (typeof window.bkRefreshTimeSlots === 'function') window.bkRefreshTimeSlots();
          refreshArrivalWindowsForDates();
          reconcileSelection();
        });
      }
    }
  }

  function patchPayloadAndConfirm() {
    const origBuild = window.buildBookingPayload;
    if (typeof origBuild === 'function') {
      window.buildBookingPayload = function () {
        syncOperationalSlot();
        const payload = origBuild.apply(this, arguments);
        const hasAlt = !!document.getElementById('f-has-alternate')?.checked;
        payload.preferredArrivalWindow = document.getElementById('f-arrival-window')?.value || payload.preferredArrivalWindow || '';
        payload.scheduleFlexibility = hasAlt
          ? 'alternate_date'
          : (document.getElementById('f-flexibility')?.value || 'exact');
        payload.alternatePreferredDate = hasAlt
          ? (document.getElementById('f-alt-date')?.value || null)
          : null;
        payload.alternateArrivalWindow = hasAlt
          ? (document.getElementById('f-alt-arrival-window')?.value || null)
          : null;
        payload.accessNotes = '';
        return payload;
      };
    }

    const origFill = window.fillConfirm;
    if (typeof origFill === 'function') {
      window.fillConfirm = function () {
        origFill.apply(this, arguments);
        const win = document.getElementById('f-arrival-window')?.value || '';
        const dateIso = document.getElementById('f-date')?.value || '';
        const summary = customerArrivalSummary(win);
        const cDate = document.getElementById('c-date');
        if (cDate && dateIso) {
          cDate.textContent = summary
            ? (dateIso + ' · ' + summary.value)
            : dateIso;
        }

        let box = document.getElementById('c-site-access');
        if (!box) {
          const dateEl = document.getElementById('c-date');
          const host = dateEl?.closest('.bk-confirm-block, .confirm-block, .c-block') || dateEl?.parentNode;
          box = document.createElement('div');
          box.id = 'c-site-access';
          box.className = 'bk-site-summary';
          if (host) host.appendChild(box);
        }
        const water = document.getElementById('f-water')?.value || '';
        const electric = document.getElementById('f-electric')?.value || '';
        const hasAlt = !!document.getElementById('f-has-alternate')?.checked;
        const waterLabel = { yes: 'Yes — outdoor faucet or hose connection', no: 'No', unsure: 'Not sure' };
        const electricLabel = { yes: 'Yes — standard outlet nearby', no: 'No', unsure: 'Not sure' };
        const lines = [];
        if (summary) lines.push(summary.label + ': ' + summary.value);
        if (hasAlt) {
          const ad = document.getElementById('f-alt-date')?.value || '';
          const aw = document.getElementById('f-alt-arrival-window')?.value || '';
          const altSum = customerArrivalSummary(aw);
          if (ad) {
            lines.push('Alternate: ' + ad + (altSum ? ' · ' + altSum.value : ''));
          }
        }
        if (water) lines.push('Water: ' + (waterLabel[water] || water));
        if (electric) lines.push('Electricity: ' + (electricLabel[electric] || electric));
        box.textContent = lines.join(' · ');
        box.hidden = !lines.length;

        // Ensure internal preferredTime is not left visible as the only schedule cue.
        const timeVal = document.getElementById('f-time')?.value || '';
        if (cDate && timeVal && cDate.textContent.indexOf(timeVal) !== -1 && summary) {
          cDate.textContent = dateIso + ' · ' + summary.value;
        }
      };
    }

    // The review runtime (Cardetail1BookingReview.submit) calls its own private
    // showSuccess and reports guard rejections as a returned { ok:false } result,
    // so neither path reaches the window.showSuccess wrapper or the catch below.
    // Track the outcome from the submit result too, once per attempt.
    let submitSuccessTracked = false;
    const trackSubmitSucceeded = () => {
      if (submitSuccessTracked) return;
      submitSuccessTracked = true;
      track('booking_submit_succeeded', {
        funnel_step: 'success',
        device_type: deviceType(),
        flexibility_mode: document.getElementById('f-flexibility')?.value || 'exact',
      });
    };
    const submitFailureCode = (code) => {
      const c = String(code || '').toLowerCase();
      return /^[a-z0-9_]{1,64}$/.test(c) ? c : 'rejected';
    };

    const origShowSuccess = window.showSuccess;
    if (typeof origShowSuccess === 'function') {
      window.showSuccess = function () {
        trackSubmitSucceeded();
        return origShowSuccess.apply(this, arguments);
      };
    }

    const origSubmit = window.submitBooking;
    if (typeof origSubmit === 'function') {
      window.submitBooking = async function () {
        submitSuccessTracked = false;
        track('booking_submit_attempted', {
          funnel_step: 'submit',
          device_type: deviceType(),
          flexibility_mode: document.getElementById('f-flexibility')?.value || 'exact',
        });
        try {
          const result = await origSubmit.apply(this, arguments);
          if (result && result.ok === true && result.kind === 'persisted') {
            trackSubmitSucceeded();
          } else if (result && result.ok === false && result.kind === 'rejected') {
            track('booking_submit_failed', {
              funnel_step: 'submit',
              error_code: submitFailureCode(result.code),
              device_type: deviceType(),
            });
          }
          return result;
        } catch (err) {
          track('booking_submit_failed', {
            funnel_step: 'submit',
            error_code: 'client_exception',
            device_type: deviceType(),
          });
          throw err;
        }
      };
    }
  }

  function patchSlotErrorAlerts() {
    const origAlert = window.alert;
    window.alert = function (msg) {
      const text = String(msg || '');
      if (/no longer available|time slot is already reserved|That time is unavailable|date is unavailable|time is unavailable/i.test(text)) {
        openRecovery('booking_slot_unavailable');
        return;
      }
      return origAlert.apply(this, arguments);
    };
  }

  function patchSetupIntentTracking() {
    document.addEventListener('click', (ev) => {
      const t = ev.target.closest('#stripe-auth-btn, #cof-save-btn, [data-setup-intent]');
      if (t) {
        track('setup_intent_started', {
          funnel_step: 'secure',
          device_type: deviceType(),
        });
      }
    }, true);
  }

  function patchCtaCopy() {
    const btn = document.querySelector('#bs4 .btn-n, #bs4 button.btn-n');
    if (btn) {
      btn.setAttribute('data-bk-cta', 'continue-appointment');
      if (/Review Terms/i.test(btn.textContent || '')) {
        btn.textContent = 'Review details →';
      }
    }
  }

  /**
   * Specialty make/model inputs are replaced when the category changes, so
   * delegated listeners are the durable place to close their suggestion
   * panels. Existing mouse selection remains untouched; this only guarantees
   * closure after selection, focus loss, Enter, Tab, or Escape.
   */
  function wireSpecialtySuggestionDismissal() {
    if (document.documentElement.dataset.bkSpecialtyDismissBound === '1') return;
    document.documentElement.dataset.bkSpecialtyDismissBound = '1';

    function dropdownFor(input) {
      if (!input) return null;
      if (input.id === 'g-make') return document.getElementById('g-make-dd');
      if (input.id === 'g-model') return document.getElementById('g-model-dd');
      return null;
    }

    function close(input) {
      const dropdown = dropdownFor(input);
      if (dropdown) dropdown.classList.remove('open');
    }

    document.addEventListener('change', (event) => close(event.target), true);
    document.addEventListener('keydown', (event) => {
      if (!['Enter', 'Escape', 'Tab'].includes(event.key)) return;
      close(event.target);
    }, true);
    document.addEventListener('focusout', (event) => {
      const input = event.target;
      if (!dropdownFor(input)) return;
      setTimeout(() => {
        const wrap = input.closest('.srch-wrap');
        if (!wrap || !wrap.contains(document.activeElement)) close(input);
      }, 0);
    }, true);
    document.addEventListener('pointerup', (event) => {
      const item = event.target.closest && event.target.closest('#g-make-dd .srch-item, #g-model-dd .srch-item');
      if (!item) return;
      const dropdown = item.closest('.srch-dd');
      if (dropdown) dropdown.classList.remove('open');
    }, true);
  }

  /** Apply compact form markup when a mirrored page still has the legacy Step-4 block. */
  function ensureCompactFormMarkers() {
    return !!(document.getElementById('f-arrival-window') && document.getElementById('f-has-alternate'));
  }

  async function init() {
    ensureStyles();
    wireSpecialtySuggestionDismissal();
    if (!ensureCompactFormMarkers()) {
      console.warn('[BkConversion] Compact details form markers missing; sync booking pages.');
    }
    wireArrivalPreferences();
    wireInlineValidation();
    wireAlternateDate();
    wireUtilitiesTrack();
    wireWeekendLabel();
    ensureRecoveryPanel();
    patchScheduleFns();
    patchPayloadAndConfirm();
    patchSlotErrorAlerts();
    patchSetupIntentTracking();
    patchCtaCopy();
    refreshArrivalWindowsForDates();

    if (window.BkAvailability) {
      await window.BkAvailability.load();
      patchScheduleFns();
      afterAvailabilityLoad();
    }
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }

  root.BkConversion = {
    openRecovery,
    track,
    init,
    syncOperationalSlot,
    applyScheduleSelection,
    scheduleDemand,
    refreshArrivalWindowsForDates,
    eligibleSlotsForWindow,
    setPrimaryArrivalWindow,
    customerArrivalSummary,
    validateDetailsFields,
    focusInvalidField,
    setFieldError,
    clearFieldError,
    wireSpecialtySuggestionDismissal,
    ARRIVAL_WINDOWS,
    SPECIFIC_WINDOWS,
    ARRIVAL_LABELS,
    get primaryArrival() { return primaryArrival; },
    get altArrival() { return altArrival; },
  };
})(typeof window !== 'undefined' ? window : globalThis);
