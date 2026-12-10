'use strict';

const { normalizeUsPhoneE164 } = require('./phone-auth');

// Legal EIN-backed registrant for A2P Brand / Trust Hub. Do not rename this
// to the customer-facing DBA. Twilio Brand registration must keep the exact
// legal entity from the CP 575 / 147c notice.
const LEGAL_BUSINESS_NAME = 'Detailing Zone LLC';
const LEGAL_BUSINESS_NAME_FORMAL = 'Detailing Zone L.L.C.';
const A2P_LEGAL_BRAND = LEGAL_BUSINESS_NAME_FORMAL;

// Customer-facing DBA / SMS sender identity. Outbound customer templates,
// consent copy, and HELP/STOP disclosures use this name. Admin operational
// SMS uses ADMIN_SMS_BRAND so internal alerts are not confused with customer
// traffic.
const DBA_NAME = 'Cardetail1';
const PROGRAM_NAME = DBA_NAME;
const CUSTOMER_SMS_BRAND = DBA_NAME;
const ADMIN_SMS_BRAND = 'Cardetail1 Admin';
const DBA_DISCLOSURE = 'Cardetail1 is a registered DBA of Detailing Zone L.L.C.';

// New grants record the Cardetail1 consent text. Existing Detailing Zone
// grants remain valid so a DBA rename cannot silently unsubscribe customers.
const BOOKING_CONSENT_TEXT_VERSION = 'cd1-txn-sms-v3-2026-08-28';
const LEGACY_PROGRAM_NAME = 'Detailing Zone';
const LEGACY_BOOKING_CONSENT_TEXT_VERSION = 'dz-txn-sms-v2-2026-08-22';
const BOOKING_CONSENT_SOURCE = 'public_booking_checkbox';
const BOOKING_CONSENT_COPY = `I agree to receive text messages from ${PROGRAM_NAME} about my booking request, appointment updates, reminders, and service-related notifications. Message frequency varies. Message and data rates may apply. Reply STOP to opt out or HELP for help. Consent is not a condition of booking.`;

// Verbal (phone / in-person) consent to operational texts, recorded by the
// owner for a CRM-assisted booking. Separate from: the public checkbox above,
// booking authorization (assistedBooking.authorization), account-level consent
// and any promotional consent (never implied). Disabled unless BOTH:
//   CD1_CRM_VERBAL_SMS_CONSENT=true
//   CD1_SMS_VERBAL_OPTIN_CAMPAIGN_VERIFIED=true  (owner confirmed the A2P
//     campaign message flow describes this verbal opt-in and script)
const VERBAL_CONSENT_TEXT_VERSION = 'cd1-verbal-txn-sms-v1-2026-12-10';
const VERBAL_CONSENT_SOURCE = 'crm_owner_recorded_verbal';
const VERBAL_CONSENT_METHOD = 'verbal_owner_recorded';
const VERBAL_CONSENT_CHANNELS = Object.freeze(['phone', 'in_person']);
const VERBAL_CONSENT_GATE_ENV = 'CD1_CRM_VERBAL_SMS_CONSENT';
const VERBAL_CAMPAIGN_VERIFIED_ENV = 'CD1_SMS_VERBAL_OPTIN_CAMPAIGN_VERIFIED';
// Read to the customer word for word before recording consent.
const VERBAL_CONSENT_SCRIPT = `May ${PROGRAM_NAME} text you at this number about this appointment, such as confirmations, reminders, schedule changes and service updates? Message frequency varies. Message and data rates may apply. Reply STOP to opt out or HELP for help. Saying yes is not required to book, and we will not send marketing texts.`;
const ASSISTED_SMS_BOOKING_CHANNELS = Object.freeze(['crm_assisted', 'crm_assisted_direct']);

function flagOn(v) {
  return /^(1|true|yes|on)$/i.test(String(v == null ? '' : v).trim());
}

function verbalSmsConsentPathEnabled(env = process.env) {
  return flagOn(env[VERBAL_CONSENT_GATE_ENV]) && flagOn(env[VERBAL_CAMPAIGN_VERIFIED_ENV]);
}

/** Evidence object stored on the booking as verbalSmsConsent. */
function canonicalVerbalSmsConsent({ channel, consentedAt, recordedAt, phoneRaw, note } = {}) {
  return {
    granted: true,
    method: VERBAL_CONSENT_METHOD,
    source: VERBAL_CONSENT_SOURCE,
    channel,
    scope: 'transactional',
    promotional: false,
    textVersion: VERBAL_CONSENT_TEXT_VERSION,
    scriptRead: true,
    programName: PROGRAM_NAME,
    phoneE164: normalizeUsPhoneE164(phoneRaw) || null,
    consentedAt: String(consentedAt || ''),
    recordedAt: String(recordedAt || ''),
    recordedBy: 'owner',
    customerDigitalAcceptance: false,
    phoneVerified: false,
    note: note || null,
  };
}

/** True only for a complete verbal record on a CRM booking, with the path on. */
function verbalSmsConsentGranted(booking, env = process.env) {
  if (!verbalSmsConsentPathEnabled(env)) return false;
  if (!booking || !ASSISTED_SMS_BOOKING_CHANNELS.includes(String(booking.bookingChannel || ''))) return false;
  const r = booking.verbalSmsConsent;
  if (!r || r.granted !== true || r.method !== VERBAL_CONSENT_METHOD || r.source !== VERBAL_CONSENT_SOURCE) return false;
  if (r.textVersion !== VERBAL_CONSENT_TEXT_VERSION || r.scriptRead !== true || r.scope !== 'transactional') return false;
  if (!VERBAL_CONSENT_CHANNELS.includes(r.channel) || !bookingProgramNameRecognized(r.programName)) return false;
  if (!Number.isFinite(Date.parse(r.consentedAt || '')) || !Number.isFinite(Date.parse(r.recordedAt || ''))) return false;
  const bookingPhone = normalizeUsPhoneE164(booking.phone || booking.customerPhone || '');
  return !!(r.phoneE164 && bookingPhone && bookingPhone === normalizeUsPhoneE164(r.phoneE164));
}

function bookingProgramNameRecognized(name) {
  return name === PROGRAM_NAME || name === LEGACY_PROGRAM_NAME;
}

function bookingConsentTextVersionRecognized(version) {
  return version === BOOKING_CONSENT_TEXT_VERSION
    || version === LEGACY_BOOKING_CONSENT_TEXT_VERSION;
}

function canonicalBookingSmsConsent(granted, recordedAt, phoneRaw) {
  const phoneE164 = granted === true ? normalizeUsPhoneE164(phoneRaw) : null;
  return {
    granted: granted === true,
    recordedAt: String(recordedAt || ''),
    textVersion: BOOKING_CONSENT_TEXT_VERSION,
    source: BOOKING_CONSENT_SOURCE,
    method: 'booking_checkbox',
    programName: PROGRAM_NAME,
    // Bind consent evidence to the submitted booking phone (E.164). Null when
    // declined or when the submitted value cannot be normalized.
    phoneE164: phoneE164 || null,
  };
}

function bookingSmsConsentGranted(booking) {
  const record = booking && booking.transactionalSmsConsent;
  const base = booking?.transactionalSmsConsentAccepted === true
    && record?.granted === true
    && bookingConsentTextVersionRecognized(record?.textVersion)
    && record?.source === BOOKING_CONSENT_SOURCE
    && record?.method === 'booking_checkbox'
    && bookingProgramNameRecognized(record?.programName)
    && Number.isFinite(Date.parse(record?.recordedAt || ''));
  if (!base) return false;
  // When consent evidence includes a phone, it must match the booking phone.
  // Legacy rows without phoneE164 remain valid (phone lives on booking.phone).
  if (record.phoneE164) {
    const bookingPhone = normalizeUsPhoneE164(booking.phone || booking.customerPhone || '');
    if (!bookingPhone || bookingPhone !== normalizeUsPhoneE164(record.phoneE164)) {
      return false;
    }
  }
  return true;
}

module.exports = {
  PROGRAM_NAME,
  DBA_NAME,
  DBA_DISCLOSURE,
  CUSTOMER_SMS_BRAND,
  ADMIN_SMS_BRAND,
  LEGAL_BUSINESS_NAME,
  LEGAL_BUSINESS_NAME_FORMAL,
  A2P_LEGAL_BRAND,
  BOOKING_CONSENT_TEXT_VERSION,
  LEGACY_PROGRAM_NAME,
  LEGACY_BOOKING_CONSENT_TEXT_VERSION,
  BOOKING_CONSENT_SOURCE,
  BOOKING_CONSENT_COPY,
  bookingProgramNameRecognized,
  bookingConsentTextVersionRecognized,
  canonicalBookingSmsConsent,
  bookingSmsConsentGranted,
  VERBAL_CONSENT_TEXT_VERSION,
  VERBAL_CONSENT_SOURCE,
  VERBAL_CONSENT_METHOD,
  VERBAL_CONSENT_CHANNELS,
  VERBAL_CONSENT_GATE_ENV,
  VERBAL_CAMPAIGN_VERIFIED_ENV,
  VERBAL_CONSENT_SCRIPT,
  ASSISTED_SMS_BOOKING_CHANNELS,
  verbalSmsConsentPathEnabled,
  canonicalVerbalSmsConsent,
  verbalSmsConsentGranted,
};
