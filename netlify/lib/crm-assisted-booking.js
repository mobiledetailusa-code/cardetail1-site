'use strict';
// CRM Phase 2: assisted booking.
//
// The owner prepares a booking proposal for an existing CRM lead or customer
// account. The customer reviews and accepts it through a secure, expiring,
// single-use link. Only then is the booking created, through the existing
// administrative booking path (admin-booking-mutations.createAdminAppointment)
// and the existing atomic capacity protocol (checkout-capacity). There is no
// second booking system: a proposal is an offer record, the booking is an
// ordinary administrative appointment (pending review; the owner confirms it
// manually exactly like today; auto-confirmation never sees it).
//
// Gate: CD1_CRM_ASSISTED_BOOKING (off by default). Off, every entry point
// answers `assisted_booking_disabled` and nothing is read or written.
//
// Storage: the private `revenue-leads` Blob store, next to the CRM leads.
//   crm/proposal/<bookingId>        proposal record (PII, private)
//   crm/proposal-index/<bookingId>  listing marker
//   crm/proposal-open/<originHash>  one open proposal per lead/account (create-only claim)
//   crm/proposal-idem/<key>         create idempotency (create-only)
// The booking id is generated when the proposal is made: the record is later
// written create-only under that id, so acceptance can never make two
// bookings. Capacity: in atomic capacity mode the proposal holds its window
// with draft keys that expire with the proposal (checkout-capacity.
// holdProposal); acceptance goes through createWithCapacity with the same id.
//
// Validity: PROPOSED default 24 h, configurable (CD1_CRM_PROPOSAL_VALIDITY_HOURS,
// 1-168) and explicitly NOT approved by the owner: every response says so.
//
// Nothing here sends a message. The owner receives the link once and shares
// it personally.

const crypto = require('crypto');
const Crm = require('./crm-leads');
const { CrmError } = Crm;
const { TERMS_POLICY_VERSION } = require('./customer-policy');

const GATE_ENV = 'CD1_CRM_ASSISTED_BOOKING';
const VALIDITY_ENV = 'CD1_CRM_PROPOSAL_VALIDITY_HOURS';
const ON = new Set(['1', 'true', 'on', 'enabled']);
const MIN_LEAD_ENV = 'CD1_CRM_PROPOSAL_MIN_LEAD_HOURS';
const PROPOSED_VALIDITY_HOURS = 24;
const PROPOSED_MIN_LEAD_HOURS = 2;
const MIN_REMAINING_MS = 30 * 60 * 1000;
const SWEEP_LIMIT = 50;
const MAX_LINK_ATTEMPTS = 20;
const MIN_VALIDITY_HOURS = 1;
const MAX_VALIDITY_HOURS = 168;
const MAX_ADVANCE_DAYS = 120;
const ACCEPTING_STALE_MS = 2 * 60 * 1000;
const CLAIM_GRACE_MS = 2 * 60 * 1000;
const MAX_ADDONS = 10;
const MAX_HISTORY = 50;
const TIME_ZONE = 'America/New_York';
const TERMS_URL = '/terms-conditions';
const PUBLIC_PATH = '/booking-proposal';

const STATUS = Object.freeze({
  AWAITING: 'awaiting_acceptance',
  ACCEPTING: 'accepting',
  ACCEPTED: 'accepted',
  CANCELLED: 'cancelled',
  EXPIRED: 'expired',
  SLOT_UNAVAILABLE: 'slot_unavailable',
  PRICE_CHANGED: 'price_changed',
});
const TERMINAL = new Set([STATUS.ACCEPTED, STATUS.CANCELLED, STATUS.EXPIRED, STATUS.SLOT_UNAVAILABLE, STATUS.PRICE_CHANGED]);

// ── configuration ───────────────────────────────────────────────────────────

function assistedBookingEnabled(env = process.env) {
  return ON.has(String(env[GATE_ENV] || '').trim().toLowerCase());
}

function requireEnabled(env) {
  if (!assistedBookingEnabled(env)) throw new CrmError('assisted_booking_disabled', 404);
}

/**
 * Proposal validity (design; no period is approved here).
 *
 *   hours   CD1_CRM_PROPOSAL_VALIDITY_HOURS, integer 1–168; absent or invalid
 *           → the proposed default (24 h). Either way `approved: false`: this
 *           code never records an owner approval, and every response says so.
 *   cap     a proposal never outlives its appointment: it expires at the
 *           earlier of (created + hours) and (appointment start − lead), so a
 *           link cannot be accepted for a time already past or about to start.
 *   lead    CD1_CRM_PROPOSAL_MIN_LEAD_HOURS, integer 0–72; default 2 h
 *           (proposed, unapproved). A proposal whose capped validity would be
 *           under 30 minutes is refused (`appointment_too_soon`).
 *   effect  the same instant ends the acceptance link (token TTL), the
 *           temporary capacity hold (draft-key expiry) and the proposal
 *           (closed by the scheduled sweep or on the next read).
 */
function intEnv(env, name, min, max) {
  const raw = String(env[name] || '').trim();
  const n = Number(raw);
  return raw && Number.isInteger(n) && n >= min && n <= max ? n : null;
}

function proposalValidity(env = process.env) {
  const hours = intEnv(env, VALIDITY_ENV, MIN_VALIDITY_HOURS, MAX_VALIDITY_HOURS);
  const lead = intEnv(env, MIN_LEAD_ENV, 0, 72);
  return {
    hours: hours == null ? PROPOSED_VALIDITY_HOURS : hours,
    source: hours == null ? 'proposed_default_unapproved' : 'configured_unapproved',
    minLeadHours: lead == null ? PROPOSED_MIN_LEAD_HOURS : lead,
    leadSource: lead == null ? 'proposed_default_unapproved' : 'configured_unapproved',
    cappedAtAppointment: true,
    approved: false,
  };
}

/** Epoch ms of a business-zone wall time (America/New_York). */
function zonedMs(isoDate, minutesOfDay) {
  const [y, m, dd] = String(isoDate).split('-').map(Number);
  const guess = Date.UTC(y, m - 1, dd, Math.floor(minutesOfDay / 60), minutesOfDay % 60);
  const parts = new Intl.DateTimeFormat('en-US', { timeZone: TIME_ZONE, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })
    .formatToParts(new Date(guess)).reduce((o, p) => { o[p.type] = p.value; return o; }, {});
  const asZone = Date.UTC(Number(parts.year), Number(parts.month) - 1, Number(parts.day), Number(parts.hour), Number(parts.minute));
  return guess - (asZone - guess);
}

function appointmentStartMs(preferredDate, preferredTime) {
  const m = String(preferredTime || '').match(/^(\d{1,2}):(\d{2})\s*(AM|PM)$/i);
  if (!m || !/^\d{4}-\d{2}-\d{2}$/.test(String(preferredDate || ''))) return null;
  const h = (Number(m[1]) % 12) + (m[3].toUpperCase() === 'PM' ? 12 : 0);
  return zonedMs(preferredDate, h * 60 + Number(m[2]));
}

/** Expiry instant for a proposal created at `nowMs` for this appointment. */
function proposalExpiry(body, nowMs, env) {
  const validity = proposalValidity(env);
  const byValidity = nowMs + validity.hours * 3600 * 1000;
  const start = appointmentStartMs(body.preferredDate, body.preferredTime);
  const byAppointment = start == null ? byValidity : start - validity.minLeadHours * 3600 * 1000;
  const expiresAtMs = Math.min(byValidity, byAppointment);
  if (expiresAtMs - nowMs < MIN_REMAINING_MS) throw new CrmError('appointment_too_soon', 409);
  return { validity: { ...validity, capped: byAppointment < byValidity }, expiresAtMs };
}

/**
 * Validated identity: the CustomerAccount as Postgres holds it. Throws when
 * identity is unavailable (never reported as "not found"); null when absent.
 */
async function loadAccountIdentityWithPrisma(accountId, { prisma: given = null } = {}) {
  const prisma = given || require('./prisma').tryGetPrisma();
  if (!prisma) throw new Error('identity_unavailable');
  const acct = await prisma.customerAccount.findUnique({
    where: { id: String(accountId) },
    include: {
      profile: true,
      addresses: { where: { archivedAt: null }, orderBy: [{ isDefault: 'desc' }, { createdAt: 'asc' }] },
    },
  });
  if (!acct) return null;
  const p = acct.profile || {};
  const [first, ...rest] = String(p.displayName || '').trim().split(/\s+/).filter(Boolean);
  const addr = (acct.addresses || [])[0] || null;
  return {
    id: acct.id,
    status: acct.status || null,
    firstName: p.firstName || first || '',
    lastName: p.lastName || rest.join(' '),
    phone: p.normalizedPhone || p.phone || '',
    email: p.normalizedEmail || p.email || '',
    zip: addr && addr.postalCode ? String(addr.postalCode) : '',
  };
}

// ── dependencies (injectable for tests) ─────────────────────────────────────

function defaultDeps() {
  return {
    bookingsStore: async () => require('./tech-security').blobsStore('cd1-bookings'),
    tokens: require('./appointment-access-token'),
    capacity: require('./checkout-capacity'),
    mutations: require('./admin-booking-mutations'),
    // Validated identity (Postgres CustomerAccount). Throws when unavailable.
    loadAccountContact: loadAccountIdentityWithPrisma,
    // Existing linkage mechanisms: the booking aggregate (versioned CAS,
    // never reassigns) and the Postgres booking row (never overwrites).
    linkDurably: async (args) => require('./appointment-booking-linkage').linkBookingToAccountDurably(args),
    linkPostgres: async ({ bookingId, customerAccountId, actor }) => {
      const prisma = require('./prisma').tryGetPrisma();
      if (!prisma) return { ok: false, error: 'identity_unavailable' };
      return require('./customer-account-service').linkBookingToAccount(prisma, { bookingId, customerAccountId, actor });
    },
    // Existing notification infrastructure (no new provider): lifecycle
    // notices with their ledger/claims/outbox dedupe, and the single staff
    // confirmation path (confirmed-capacity protection, one notice).
    notify: {
      emitRequestReceived: (...a) => require('./booking-transactional-notifications').emitRequestReceived(...a),
      persistLifecycleNotify: (...a) => require('./appointment-lifecycle-notifications').persistLifecycleNotify(...a),
      kickLifecycleOutbox: (...a) => require('./appointment-lifecycle-notifications').kickLifecycleOutbox(...a),
    },
    confirm: (args) => require('./booking-confirm').confirmAppointment(args),
    messaging: {
      claim: (key) => require('./booking-transactional-notifications').claimChannelSend(key),
      complete: (claimKey, status) => require('./booking-transactional-notifications').completeChannelClaim(claimKey, status),
      emailConfigured: () => require('./booking-transactional-notifications').resendEmailConfigured(),
      // F5: tracked (Idempotency-Key, durable state) when the gate is on.
      sendEmail: (msg) => require('./booking-transactional-notifications').sendTransactionalEmail(msg),
      smsEnabled: (env) => require('./booking-transactional-notifications').customerTransactionalSmsEnabled(env),
      enqueueSms: (input, opts) => require('./sms-outbox').enqueueSms(input, opts),
    },
    prisma: undefined, // libraries resolve their own client when absent
    notifyEnv: process.env,
    listGarageVehicles: async (phone) => require('./customer-vehicles').listVehiclesForOwner(phone),
    appendOpsAudit: async (entry) => {
      const A = require('./operations-audit');
      return A.appendAudit(A.auditEntry(entry));
    },
    now: () => Date.now(),
    env: process.env,
  };
}

function withDeps(deps) {
  return { ...defaultDeps(), ...(deps || {}) };
}

// ── catalog (server authority) ──────────────────────────────────────────────

function carCatalog() {
  const c = require('./customer-catalog').catalogForClient();
  const packages = ((c.packagesByCategory && c.packagesByCategory.cars) || [])
    .map((p) => (typeof p === 'string' ? (c.packages || []).find((x) => x.id === p) : p))
    .filter((p) => p && p.id)
    .map((p) => ({ id: p.id, name: p.name, basePrice: p.basePrice }));
  const tiers = (c.carSizeTiers || []).map((t) => ({ id: t.id, label: t.label }));
  const addons = require('./canonical-addon-catalog').serializeCategoryAddons('cars')
    .filter((a) => a.available !== false)
    .map((a) => ({ id: a.id, name: a.name, priceCents: a.priceCents, includedInPackageIds: a.includedInPackageIds || [] }));
  return { packages, tiers, addons };
}

function timeOptions() {
  const s = require('./booking-schedule');
  return [...new Set([...(s.ALLOWED_WEEKDAY_SLOTS || []), ...(s.ALLOWED_SATURDAY_SLOTS || [])])];
}

function proposalOptions(env = process.env) {
  return {
    enabled: assistedBookingEnabled(env),
    validity: proposalValidity(env),
    capacityMode: (() => { try { return require('./checkout-capacity').mode(env); } catch { return 'unknown'; } })(),
    termsVersion: TERMS_POLICY_VERSION,
    verbalSms: verbalSmsOptions(env),
    catalog: carCatalog(),
    timeOptions: timeOptions(),
  };
}

// ── helpers ─────────────────────────────────────────────────────────────────

function clean(v, max) {
  return String(v == null ? '' : v).replace(/[\u0000-\u001f\u007f<>]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
}

function businessToday(nowMs) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: TIME_ZONE, year: 'numeric', month: '2-digit', day: '2-digit' })
    .format(new Date(nowMs));
}

function addDaysIso(iso, days) {
  const d = new Date(`${iso}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

function sha(v) {
  return crypto.createHash('sha256').update(String(v)).digest('hex');
}

function cents(dollars) {
  const n = Number(dollars);
  return Number.isFinite(n) ? Math.round(n * 100) : 0;
}

function splitName(name) {
  const parts = clean(name, 120).split(' ').filter(Boolean);
  if (!parts.length) return { firstName: '', lastName: '' };
  return { firstName: parts[0], lastName: parts.slice(1).join(' ') };
}

function ref(id) {
  const s = String(id || '');
  return s.length > 6 ? `…${s.slice(-6)}` : s;
}

function proposalKey(bookingId) { return `crm/proposal/${bookingId}`; }
function indexKey(bookingId) { return `crm/proposal-index/${bookingId}`; }
// Small work queues for the scheduled sweep (one key per open item, deleted
// when it is done), so each run reads only what can still change.
const ACTIVE_PREFIX = 'crm/proposal-active/';
const LINK_PREFIX = 'crm/proposal-link/';
function activeKey(bookingId) { return `${ACTIVE_PREFIX}${bookingId}`; }
function directKey(bookingId) { return `crm/direct/${bookingId}`; }
function linkKey(bookingId) { return `${LINK_PREFIX}${bookingId}`; }
function openKey(origin) { return `crm/proposal-open/${sha(`cd1-crm-proposal|${origin.kind}|${origin.id}`).slice(0, 40)}`; }

function newBookingId() {
  return `CD1-${Date.now().toString(36).toUpperCase()}-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;
}

function validBookingId(id) {
  return /^CD1-[A-Z0-9]{6,12}-[A-Z0-9]{4,8}$/.test(String(id || ''));
}

/**
 * The quote the customer sees and accepts, computed from a server-priced
 * record (priceAdminDraft output or the booking about to be written). Its hash
 * binds acceptance to exactly this price, service, place and time.
 */
function quoteOf(priced, catalog = carCatalog()) {
  const vehicles = Array.isArray(priced.vehicles) ? priced.vehicles : [];
  const lines = vehicles.map((v) => {
    const pkg = catalog.packages.find((p) => p.id === (v.pkgId || v.packageId));
    const tier = catalog.tiers.find((t) => t.id === (v.tierKey || v.tier));
    return {
      packageId: v.pkgId || v.packageId || null,
      packageName: pkg ? pkg.name : null,
      tierLabel: tier ? tier.label : null,
      vehicleLabel: v.vehicleLabel || null,
      baseCents: cents(v.basePrice),
      addons: (Array.isArray(v.addons) ? v.addons : []).map((a) => {
        const def = catalog.addons.find((x) => x.id === a.id);
        return { id: a.id, name: def ? def.name : a.id, priceCents: cents(a.price) };
      }),
      subtotalCents: cents(v.subtotal),
    };
  });
  const quote = {
    currency: 'USD',
    lines,
    serviceSubtotalCents: lines.reduce((s, l) => s + l.subtotalCents, 0),
    travelFeeCents: cents(priced.travelFeeAmount),
    totalCents: cents(priced.totalPrice),
    preferredDate: priced.preferredDate || null,
    preferredTime: priced.preferredTime || null,
    zipCode: priced.zipCode || null,
    address: priced.address || null,
  };
  quote.discountCents = Math.max(0, quote.serviceSubtotalCents + quote.travelFeeCents - quote.totalCents);
  quote.quoteHash = sha(JSON.stringify(quote)).slice(0, 32);
  return quote;
}

function historyEntry(action, by, extra = {}) {
  return { at: new Date().toISOString(), action, by, ...extra };
}

function pushHistory(p, entry) {
  p.history = (Array.isArray(p.history) ? p.history : []).concat(entry).slice(-MAX_HISTORY);
}

function acceptanceUrl(token, tokens) {
  let base = '';
  try { base = tokens.siteBaseFromEnv(); } catch { base = ''; }
  // Fragment, not query: the token never reaches server logs or Referer.
  return `${base}${PUBLIC_PATH}#t=${encodeURIComponent(token)}`;
}

function isExpired(p, nowMs) {
  return !(Date.parse(p.expiresAt || '') > nowMs);
}

// ── projections ─────────────────────────────────────────────────────────────

function effectiveStatus(p, nowMs) {
  if (p.status === STATUS.AWAITING && isExpired(p, nowMs)) return STATUS.EXPIRED;
  return p.status;
}

function projectForOwner(p, nowMs = Date.now()) {
  if (!p) return null;
  return {
    bookingId: p.bookingId,
    status: effectiveStatus(p, nowMs),
    version: p.version,
    origin: p.origin,
    customer: {
      name: [p.customer.firstName, p.customer.lastName].filter(Boolean).join(' '),
      phone: p.customer.phone || null,
      email: p.customer.email || null,
    },
    quote: p.quote,
    capacity: p.capacity,
    validity: p.validity,
    expiresAt: p.expiresAt,
    createdAt: p.createdAt,
    acceptance: p.acceptance ? { acceptedAt: p.acceptance.acceptedAt, termsVersion: p.acceptance.termsVersion } : null,
    accountLink: p.accountLink ? { status: p.accountLink.status, reason: p.accountLink.reason || null } : null,
    delivery: p.delivery ? { email: p.delivery.email, sms: p.delivery.sms, at: p.delivery.at } : null,
    history: (p.history || []).slice(-20),
  };
}

function projectForCustomer(p, nowMs = Date.now()) {
  const status = effectiveStatus(p, nowMs);
  return {
    status,
    firstName: p.customer.firstName || null,
    quote: {
      lines: p.quote.lines.map((l) => ({
        packageName: l.packageName, tierLabel: l.tierLabel, vehicleLabel: l.vehicleLabel,
        baseCents: l.baseCents, addons: l.addons.map((a) => ({ name: a.name, priceCents: a.priceCents })),
        subtotalCents: l.subtotalCents,
      })),
      serviceSubtotalCents: p.quote.serviceSubtotalCents,
      travelFeeCents: p.quote.travelFeeCents,
      discountCents: p.quote.discountCents,
      totalCents: p.quote.totalCents,
      preferredDate: p.quote.preferredDate,
      preferredTime: p.quote.preferredTime,
      address: p.quote.address,
      zipCode: p.quote.zipCode,
    },
    quoteHash: p.quote.quoteHash,
    paymentMethod: 'Pay at the appointment (cash or card)',
    terms: { version: TERMS_POLICY_VERSION, url: TERMS_URL },
    expiresAt: p.expiresAt,
    bookingRef: status === STATUS.ACCEPTED ? ref(p.bookingId) : null,
  };
}

// ── storage ─────────────────────────────────────────────────────────────────

async function store() {
  return Crm.leadsStore();
}

async function readProposal(s, bookingId) {
  const { value, etag } = await Crm.readWithEtag(s, proposalKey(bookingId));
  return { proposal: value && value.bookingId ? value : null, etag };
}

/** CAS update with re-read on conflict; `mutate` returns the next record or null (no change). */
async function updateProposal(s, bookingId, mutate) {
  return updateRecordAt(s, proposalKey(bookingId), mutate);
}

/** CAS update of any CRM record keyed by bookingId; result.proposal = the record. */
async function updateRecordAt(s, key, mutate) {
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const { value, etag } = await Crm.readWithEtag(s, key);
    const current = value && value.bookingId ? value : null;
    if (!current) return { ok: false, error: 'not_found' };
    const next = await mutate(JSON.parse(JSON.stringify(current)));
    if (!next) return { ok: true, proposal: current, changed: false };
    next.version = (Number(current.version) || 1) + 1;
    next.updatedAt = new Date().toISOString();
    if (await Crm.casWrite(s, key, next, etag)) return { ok: true, proposal: next, changed: true };
  }
  return { ok: false, error: 'version_conflict' };
}

// One open proposal per origin. A claim whose proposal is gone (after a grace
// period) or already terminal is stale and taken over with CAS.
async function acquireOpenClaim(s, origin, bookingId, nowIso, nowMs) {
  const key = openKey(origin);
  for (let attempt = 0; attempt < 3; attempt += 1) {
    if (await Crm.createOnly(s, key, { bookingId, at: nowIso })) return { ok: true };
    const { value: claim, etag } = await Crm.readWithEtag(s, key);
    if (!claim) continue;
    if (claim.bookingId === bookingId) return { ok: true };
    const { proposal: holder } = await readProposal(s, claim.bookingId);
    const holderOpen = holder && !TERMINAL.has(holder.status) && !(holder.status === STATUS.AWAITING && isExpired(holder, nowMs));
    if (holderOpen) return { ok: false, holderBookingId: claim.bookingId };
    if (!holder && !(nowMs - Date.parse(claim.at || '') > CLAIM_GRACE_MS)) return { ok: false, holderBookingId: claim.bookingId };
    if (!etag) return { ok: false };
    if (await Crm.casWrite(s, key, { bookingId, at: nowIso, recoveredFrom: claim.bookingId || null }, etag)) return { ok: true };
  }
  return { ok: false };
}

async function releaseOpenClaim(s, origin, bookingId) {
  const key = openKey(origin);
  try {
    const claim = await Crm.readJson(s, key);
    if (claim && claim.bookingId === bookingId) await s.delete(key);
  } catch (e) {
    console.warn('[crm-assisted] claim release deferred', String(e && e.message || e).slice(0, 60));
  }
}

// ── owner: quote / create ───────────────────────────────────────────────────

async function resolveOrigin(input, d) {
  const leadId = clean(input.leadId, 48);
  const accountId = clean(input.customerAccountId, 64);
  if (!!leadId === !!accountId) throw new CrmError('origin_required');
  if (leadId) {
    const lead = await Crm.getLead(leadId);
    if (!lead) throw new CrmError('lead_not_found', 404);
    if (['won', 'lost'].includes(lead.crm.status)) throw new CrmError('lead_closed', 409);
    const p = lead._private || {};
    const name = splitName(p.name);
    return {
      origin: { kind: 'lead', id: lead.leadId, leadSource: lead.source || null, customerAccountId: lead.crm.customerAccountId || null },
      contact: { firstName: name.firstName, lastName: name.lastName, phone: p.phone || '', email: p.email || '' },
      zip: p.zip || '',
    };
  }
  if (typeof d.loadAccountContact !== 'function') throw new CrmError('customer_lookup_unavailable', 503);
  let acct;
  try {
    acct = await d.loadAccountContact(accountId);
  } catch {
    throw new CrmError('customer_lookup_unavailable', 503);
  }
  // Disabled or merged accounts answer exactly like missing ones.
  if (!acct || acct.status !== 'active') throw new CrmError('customer_not_found', 404);
  return {
    origin: { kind: 'customer', id: accountId, leadSource: null, customerAccountId: accountId },
    contact: { firstName: clean(acct.firstName, 80), lastName: clean(acct.lastName, 80), phone: clean(acct.phone, 20).replace(/\D/g, '').slice(-10), email: clean(acct.email, 120) },
    zip: clean(acct.zip, 10).replace(/\D/g, '').slice(0, 5),
  };
}

/** Validate the service request against the live catalog; build the admin body. */
async function buildBookingBody(input, resolved, d, nowMs) {
  const catalog = carCatalog();
  const v = input.vehicle && typeof input.vehicle === 'object' ? input.vehicle : {};
  const pkg = catalog.packages.find((p) => p.id === clean(v.packageId, 32));
  if (!pkg) throw new CrmError('invalid_package');
  const tier = catalog.tiers.find((t) => t.id === clean(v.tierKey, 32));
  if (!tier) throw new CrmError('invalid_vehicle_size');
  const addonIds = [...new Set((Array.isArray(v.addonIds) ? v.addonIds : []).map((x) => clean(x, 32)).filter(Boolean))];
  if (addonIds.length > MAX_ADDONS) throw new CrmError('too_many_addons');
  for (const id of addonIds) {
    const def = catalog.addons.find((a) => a.id === id);
    if (!def) throw new CrmError('invalid_addon', 400, { addonId: id });
    if (def.includedInPackageIds.includes(pkg.id)) throw new CrmError('addon_included_in_package', 400, { addonId: id });
  }

  const contact = { ...resolved.contact };
  if (!contact.firstName) contact.firstName = clean(input.firstName, 80);
  if (!contact.firstName) throw new CrmError('first_name_required');
  if (!contact.phone || contact.phone.length < 10) throw new CrmError('phone_required');

  // Vehicle description: the customer's saved garage vehicle when chosen
  // (server record), otherwise the owner's short description.
  let vehicleLabel = clean(v.label, 80);
  const garageId = clean(v.garageVehicleId, 64);
  if (garageId) {
    let list;
    try { list = await d.listGarageVehicles(contact.phone); } catch { throw new CrmError('garage_unavailable', 503); }
    const found = (Array.isArray(list) ? list : []).find((g) => String(g.id) === garageId);
    if (!found) throw new CrmError('garage_vehicle_not_found', 404);
    vehicleLabel = clean([found.year, found.make, found.model].filter(Boolean).join(' ') || found.label, 80);
  }

  const zipCode = clean(input.zipCode || resolved.zip, 10).replace(/\D/g, '').slice(0, 5);
  if (zipCode.length !== 5) throw new CrmError('zip_required');
  const address = clean(input.address, 200);
  if (address.length < 5) throw new CrmError('address_required');

  const preferredDate = clean(input.preferredDate, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(preferredDate)) throw new CrmError('invalid_date');
  const today = businessToday(nowMs);
  if (preferredDate < today) throw new CrmError('date_in_past');
  if (preferredDate > addDaysIso(today, MAX_ADVANCE_DAYS)) throw new CrmError('date_too_far');
  const preferredTime = require('./booking-schedule').normalizePreferredTime(clean(input.preferredTime, 32));
  if (!preferredTime || !timeOptions().includes(preferredTime)) throw new CrmError('invalid_time');

  const addons = addonIds.map((id) => ({ id, name: catalog.addons.find((a) => a.id === id).name }));
  return {
    firstName: contact.firstName,
    lastName: contact.lastName,
    phone: contact.phone,
    email: contact.email,
    address,
    zipCode,
    vehicleCategory: 'cars',
    packageId: pkg.id,
    package: pkg.name,
    vehicle: vehicleLabel,
    vehicleLabel,
    vehicleTier: tier.label,
    vehicles: [{ cat: 'cars', pkgId: pkg.id, pkgName: pkg.name, tierKey: tier.id, tierLabel: tier.label, vehicleLabel, addons }],
    addons: [],
    preferredDate,
    preferredTime,
    paymentMethodPreference: 'cash_onsite',
  };
}

async function priceBody(body, d) {
  const priced = await d.mutations.priceAdminDraft(body);
  if (!priced.ok) {
    const status = priced.error === 'out_of_service_area' ? 409 : 400;
    throw new CrmError(priced.error || 'invalid_pricing', status);
  }
  return priced.draft;
}

/** Price preview for the owner form. Pure: no record, hold or token. */
async function quoteProposal(input = {}, deps) {
  const d = withDeps(deps);
  requireEnabled(d.env);
  const resolved = await resolveOrigin(input, d);
  const body = await buildBookingBody(input, resolved, d, d.now());
  const draft = await priceBody(body, d);
  return { quote: quoteOf(draft), validity: proposalValidity(d.env) };
}

async function createProposal(input = {}, deps) {
  const d = withDeps(deps);
  requireEnabled(d.env);
  const s = await store();
  const idem = clean(input.idempotencyKey, 80);
  if (idem && !/^[A-Za-z0-9_.:-]{8,80}$/.test(idem)) throw new CrmError('invalid_idempotency_key');
  if (idem) {
    const prior = await Crm.readJson(s, `crm/proposal-idem/${idem}`);
    if (prior && prior.bookingId) {
      const { proposal } = await readProposal(s, prior.bookingId);
      // The raw link is shown once; a replay returns the proposal without it.
      if (proposal) return { proposal: projectForOwner(proposal, d.now()), acceptanceUrl: null, replayed: true };
    }
  }

  const nowMs = d.now();
  const nowIso = new Date(nowMs).toISOString();
  const resolved = await resolveOrigin(input, d);
  const body = await buildBookingBody(input, resolved, d, nowMs);
  const draft = await priceBody(body, d);
  const quote = quoteOf(draft);
  const { validity, expiresAtMs } = proposalExpiry(body, nowMs, d.env);

  // Booking id fixed now; it must not already exist.
  const bookings = await d.bookingsStore();
  let bookingId = null;
  for (let i = 0; i < 5 && !bookingId; i += 1) {
    const candidate = newBookingId();
    const existing = await bookings.get(candidate, { type: 'json' }).catch(() => null);
    if (!existing) bookingId = candidate;
  }
  if (!bookingId) throw new CrmError('storage_unavailable', 503);

  const claim = await acquireOpenClaim(s, resolved.origin, bookingId, nowIso, nowMs);
  if (!claim.ok) throw new CrmError('open_proposal_exists', 409, claim.holderBookingId ? { existingBookingId: claim.holderBookingId } : {});

  const undo = [];
  const rollback = async () => { for (const fn of undo.reverse()) await fn().catch(() => {}); };
  undo.push(() => releaseOpenClaim(s, resolved.origin, bookingId));

  // Temporary capacity (atomic mode), expiring with the proposal. The priced
  // draft is the record acceptance writes, so the hold plans the same span.
  const holdTarget = { ...draft, id: bookingId };
  let hold;
  try {
    hold = await d.capacity.holdProposal(holdTarget, { expiresAtMs, env: d.env, nowMs });
  } catch {
    hold = { ok: false, error: 'booking_verification_unavailable', statusCode: 503 };
  }
  if (!hold || !hold.ok) {
    await rollback();
    throw new CrmError(hold && hold.error === 'booking_slot_unavailable' ? 'slot_unavailable' : ((hold && hold.error) || 'capacity_unavailable'), (hold && hold.statusCode) || 503);
  }
  if (hold.held) undo.push(() => d.capacity.releaseProposalHold({ ...holdTarget, appointmentSchedule: hold.appointmentSchedule || null }, { env: d.env }));

  let token;
  try {
    token = await d.tokens.createAppointmentAccessToken({
      bookingId,
      purpose: d.tokens.PURPOSE_CRM_BOOKING_PROPOSAL,
      eventType: 'crm.booking_proposal',
      ttlMs: expiresAtMs - nowMs,
      supersede: true,
    });
  } catch {
    await rollback();
    throw new CrmError('link_unavailable', 503);
  }
  undo.push(() => d.tokens.revokeActiveTokensForBooking(bookingId, { reason: 'proposal_not_created', purpose: d.tokens.PURPOSE_CRM_BOOKING_PROPOSAL }));

  const proposal = {
    bookingId,
    kind: 'crm_booking_proposal',
    status: STATUS.AWAITING,
    version: 1,
    origin: resolved.origin,
    customer: { firstName: body.firstName, lastName: body.lastName, phone: body.phone, email: body.email },
    bookingBody: body,
    quote,
    capacity: hold.held
      ? { held: true, mode: 'atomic', cells: hold.cells, planned: !!hold.planned, appointmentSchedule: hold.appointmentSchedule || null, expiresAt: new Date(expiresAtMs).toISOString() }
      : { held: false, mode: hold.reason === 'capacity_mode_off' ? 'off' : 'unknown' },
    validity: { ...validity, expiresAt: new Date(expiresAtMs).toISOString() },
    expiresAt: new Date(expiresAtMs).toISOString(),
    token: { hashRef: String(token.tokenHash).slice(0, 16), issuedAt: nowIso, expiresAt: token.expiresAt },
    acceptance: null,
    createdAt: nowIso,
    updatedAt: nowIso,
    createdBy: 'owner',
    note: clean(input.note, 300) || null,
    history: [historyEntry('proposal_created', 'owner', { totalCents: quote.totalCents })],
    retentionExpiresAt: require('./revenue-store').retentionExpiresAt('leads'),
  };

  try {
    if (!(await Crm.createOnly(s, proposalKey(bookingId), proposal))) throw new CrmError('storage_conflict', 409);
    await s.setJSON(indexKey(bookingId), { bookingId, at: nowIso });
    await s.setJSON(activeKey(bookingId), { bookingId, expiresAt: proposal.expiresAt });
    if (idem) await Crm.createOnly(s, `crm/proposal-idem/${idem}`, { bookingId, at: nowIso });
  } catch (e) {
    await rollback();
    await s.delete(activeKey(bookingId)).catch(() => {});
    await s.delete(proposalKey(bookingId)).catch(() => {});
    throw e instanceof CrmError ? e : new CrmError('storage_unavailable', 503);
  }

  if (resolved.origin.kind === 'lead') {
    await Crm.recordLeadEvent(resolved.origin.id, {
      kind: 'proposal_created',
      extra: { bookingRef: ref(bookingId), totalCents: quote.totalCents },
      status: 'quoted',
      onlyFrom: ['new', 'contacted', 'follow_up'],
    }).catch(() => null);
  }
  await Crm.audit('crm_proposal_created', {
    bookingRef: ref(bookingId), origin: resolved.origin.kind, held: !!hold.held, totalCents: quote.totalCents,
  });
  const url = acceptanceUrl(token.token, d.tokens);
  const delivery = input.deliver === false
    ? { email: { status: 'skipped', reason: 'owner_will_share' }, sms: { status: 'skipped', reason: 'owner_will_share' } }
    : await deliverProposalLink(s, proposal, url, String(token.tokenHash).slice(0, 12), d);
  const latest = delivery.proposal || proposal;
  delete delivery.proposal;
  return {
    proposal: projectForOwner(latest, nowMs),
    acceptanceUrl: url,
    delivery,
    replayed: false,
  };
}

// ── owner: list / cancel / reissue ──────────────────────────────────────────

/** What the hold release needs: the id and every date the hold may cover. */
function holdRef(p) {
  return { ...p.bookingBody, id: p.bookingId, appointmentSchedule: (p.capacity && p.capacity.appointmentSchedule) || null };
}

async function closeProposal(s, p, status, by, d, { leadKind, fromAttemptId = null } = {}) {
  const res = await updateProposal(s, p.bookingId, (cur) => {
    if (TERMINAL.has(cur.status)) return null;
    // An acceptance in flight decides, unless this IS that attempt closing.
    if (cur.status === STATUS.ACCEPTING && !(fromAttemptId && cur.acceptAttempt && cur.acceptAttempt.id === fromAttemptId)) return null;
    delete cur.acceptAttempt;
    cur.status = status;
    pushHistory(cur, historyEntry(status, by));
    return cur;
  });
  if (!res.ok || !res.changed) return res;
  try { await d.capacity.releaseProposalHold(holdRef(p), { env: d.env }); } catch { /* keys expire on their own */ }
  await s.delete(activeKey(p.bookingId)).catch(() => {});
  // The link is NOT revoked: the customer opening it sees "expired" or
  // "cancelled" instead of a dead link. The closed state refuses acceptance.
  await releaseOpenClaim(s, p.origin, p.bookingId);
  if (p.origin.kind === 'lead' && leadKind) {
    await Crm.recordLeadEvent(p.origin.id, { kind: leadKind, extra: { bookingRef: ref(p.bookingId), actor: by } }).catch(() => null);
  }
  await Crm.audit(`crm_proposal_${status}`, { bookingRef: ref(p.bookingId), by });
  return res;
}

async function expireIfDue(s, p, d) {
  if (p.status !== STATUS.AWAITING || !isExpired(p, d.now())) return p;
  const res = await closeProposal(s, p, STATUS.EXPIRED, 'system', d, { leadKind: 'proposal_expired' });
  return res.proposal || p;
}

async function listProposals({ limit = 200 } = {}, deps) {
  const d = withDeps(deps);
  requireEnabled(d.env);
  const s = await store();
  const ids = [];
  const paged = s.list({ prefix: 'crm/proposal-index/', paginate: true });
  for await (const page of paged) {
    for (const b of (page && page.blobs) || []) {
      ids.push(String(b.key).slice('crm/proposal-index/'.length));
      if (ids.length >= limit) break;
    }
    if (ids.length >= limit) break;
  }
  const out = [];
  for (const id of ids) {
    const { proposal } = await readProposal(s, id).catch(() => ({ proposal: null }));
    if (!proposal) continue;
    out.push(projectForOwner(await expireIfDue(s, proposal, d), d.now()));
  }
  out.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
  return { proposals: out, options: { validity: proposalValidity(d.env) } };
}

async function ownerTarget(s, bookingId, expectedVersion) {
  if (!validBookingId(bookingId)) throw new CrmError('not_found', 404);
  const { proposal } = await readProposal(s, bookingId);
  if (!proposal) throw new CrmError('not_found', 404);
  if (Number(expectedVersion) !== proposal.version) throw new CrmError('version_conflict', 409, { current: projectForOwner(proposal) });
  return proposal;
}

async function cancelProposal(bookingId, expectedVersion, deps) {
  const d = withDeps(deps);
  requireEnabled(d.env);
  const s = await store();
  const p = await ownerTarget(s, bookingId, expectedVersion);
  if (p.status !== STATUS.AWAITING) throw new CrmError('proposal_not_open', 409, { status: effectiveStatus(p, d.now()) });
  const res = await closeProposal(s, p, STATUS.CANCELLED, 'owner', d, { leadKind: 'proposal_cancelled' });
  if (!res.ok) throw new CrmError(res.error || 'version_conflict', 409);
  if (!res.changed) throw new CrmError('proposal_not_open', 409);
  return { proposal: projectForOwner(res.proposal, d.now()) };
}

/** New link for the same proposal and the SAME expiry (validity never extended). */
async function reissueLink(bookingId, expectedVersion, deps) {
  const d = withDeps(deps);
  requireEnabled(d.env);
  const s = await store();
  const p = await ownerTarget(s, bookingId, expectedVersion);
  const nowMs = d.now();
  if (p.status !== STATUS.AWAITING) throw new CrmError('proposal_not_open', 409, { status: effectiveStatus(p, nowMs) });
  if (isExpired(p, nowMs)) {
    await expireIfDue(s, p, d);
    throw new CrmError('proposal_expired', 410);
  }
  let token;
  try {
    token = await d.tokens.createAppointmentAccessToken({
      bookingId,
      purpose: d.tokens.PURPOSE_CRM_BOOKING_PROPOSAL,
      eventType: 'crm.booking_proposal',
      ttlMs: Date.parse(p.expiresAt) - nowMs,
      supersede: true, // the previous link stops working
    });
  } catch {
    throw new CrmError('link_unavailable', 503);
  }
  const res = await updateProposal(s, bookingId, (cur) => {
    if (cur.status !== STATUS.AWAITING) return null;
    cur.token = { hashRef: String(token.tokenHash).slice(0, 16), issuedAt: new Date(nowMs).toISOString(), expiresAt: token.expiresAt };
    pushHistory(cur, historyEntry('link_reissued', 'owner'));
    return cur;
  });
  if (!res.ok || !res.changed) {
    await d.tokens.revokeActiveTokensForBooking(bookingId, { reason: 'reissue_aborted', purpose: d.tokens.PURPOSE_CRM_BOOKING_PROPOSAL }).catch(() => {});
    throw new CrmError('proposal_not_open', 409);
  }
  if (p.origin.kind === 'lead') {
    await Crm.recordLeadEvent(p.origin.id, { kind: 'proposal_link_reissued', extra: { bookingRef: ref(bookingId) } }).catch(() => null);
  }
  await Crm.audit('crm_proposal_link_reissued', { bookingRef: ref(bookingId) });
  const url = acceptanceUrl(token.token, d.tokens);
  const delivery = await deliverProposalLink(s, res.proposal, url, String(token.tokenHash).slice(0, 12), d);
  const latest = delivery.proposal || res.proposal;
  delete delivery.proposal;
  return { proposal: projectForOwner(latest, nowMs), acceptanceUrl: url, delivery };
}

// ── proposal link delivery (existing channels, authorized only) ─────────────

function usd(c) {
  return `${(Number(c || 0) / 100).toFixed(2)}`;
}

function proposalEmail(p, url) {
  const N = require('./booking-transactional-notifications');
  const q = p.quote || {};
  const service = (q.lines || []).map((l) => `${l.packageName} · ${l.tierLabel}`).join(', ');
  const expires = new Date(p.expiresAt).toLocaleString('en-US', { timeZone: TIME_ZONE, dateStyle: 'medium', timeStyle: 'short' });
  const when = `${q.preferredDate || ''}, arrival window starting ${q.preferredTime || ''}`;
  const name = p.customer.firstName || 'there';
  const text = [
    `Hi ${name},`,
    '',
    `${N.customerFacingBrand()} prepared this appointment for you. Nothing is booked until you accept.`,
    '',
    `When: ${when}`,
    `Service: ${service}`,
    `Total: ${usd(q.totalCents)} (pay at the appointment)`,
    '',
    `Review and accept: ${url}`,
    `This proposal is valid until ${expires} (New York time).`,
  ].join('\n');
  const e = N.escapeHtml;
  const html = `<p>Hi ${e(name)},</p><p>${e(N.customerFacingBrand())} prepared this appointment for you. Nothing is booked until you accept.</p>`
    + `<p><b>When:</b> ${e(when)}<br><b>Service:</b> ${e(service)}<br><b>Total:</b> ${e(usd(q.totalCents))} (pay at the appointment)</p>`
    + `<p><a href="${e(url)}">Review and accept your booking proposal</a></p><p>Valid until ${e(expires)} (New York time).</p>`;
  return { subject: `Your ${N.customerFacingBrand()} booking proposal`, text, html };
}

/**
 * Send the acceptance link through the channels the customer authorized:
 *   e-mail   to the proposal's e-mail (transactional, as booking notices);
 *            one send per link (claim keyed by link), never a resend loop.
 *   SMS      only with the customer's existing account-level consent to the
 *            account's verified phone (outbox re-checks consent and STOP);
 *            idempotent per link.
 * Delivery never undoes the proposal; the owner sees what went out.
 */
async function deliverProposalLink(s, p, url, tokenRef, d) {
  const out = { email: { status: 'skipped', reason: 'no_email' }, sms: { status: 'skipped', reason: 'no_account_consent' } };
  const m = d.messaging;
  if (p.customer.email) {
    const key = `crm.proposal:${p.bookingId}:${tokenRef}:email`;
    try {
      const claim = m.emailConfigured() ? await m.claim(key) : null;
      if (!m.emailConfigured()) out.email = { status: 'skipped', reason: 'email_not_configured' };
      else if (!claim || !claim.claimed) out.email = { status: 'skipped', reason: claim && claim.reason === 'pending' ? 'in_progress' : 'already_sent' };
      else {
        const r = await m.sendEmail({
          to: p.customer.email,
          ...proposalEmail(p, url),
          idempotencyKey: key,
          bookingId: p.bookingId,
          templateKey: 'crm.proposal',
          audience: 'customer',
        });
        out.email = r && r.ambiguous
          ? { status: 'ambiguous', reason: r.reason || 'delivery_unknown' }
          : r && r.sent ? { status: 'sent', reason: null } : { status: r && r.skipped ? 'skipped' : 'failed', reason: (r && r.reason) || 'send_failed' };
        await m.complete(claim.claimKey, r && r.sent ? 'sent' : (r && r.ambiguous ? 'ambiguous' : (r && r.skipped ? 'suppressed' : 'failed'))).catch(() => null);
      }
    } catch {
      out.email = { status: 'failed', reason: 'email_unavailable' };
    }
  }
  const accountId = p.origin && p.origin.customerAccountId;
  if (accountId && p.customer.phone) {
    if (!m.smsEnabled(d.notifyEnv)) out.sms = { status: 'skipped', reason: 'customer_sms_not_enabled' };
    else {
      try {
        const q = p.quote || {};
        const queued = await m.enqueueSms({
          idempotencyKey: `crm-proposal-${p.bookingId}-${tokenRef}`.replace(/[^A-Za-z0-9_.:-]/g, '-'),
          audience: 'customer',
          customerAccountId: accountId,
          bookingId: p.bookingId,
          booking: null, // no booking yet: only account-level consent applies
          toE164: `+1${digits10(p.customer.phone)}`,
          templateKey: require('./sms-templates').TEMPLATE_KEYS.CRM_PROPOSAL,
          templateData: {
            date: q.preferredDate, window: q.preferredTime,
            service: (q.lines || []).map((l) => l.packageName).join(' + '),
            price: usd(q.totalCents), url,
          },
        }, { prisma: d.prisma, env: d.notifyEnv });
        if (queued && queued.ok && queued.queued) {
          out.sms = { status: 'queued', reason: queued.idempotent ? 'already_queued' : null };
          if (queued.outbox && queued.outbox.id) await d.notify.kickLifecycleOutbox([queued.outbox.id], { prisma: d.prisma, env: d.notifyEnv }).catch(() => null);
        } else out.sms = { status: queued && queued.ok ? 'skipped' : 'failed', reason: (queued && (queued.reason || queued.error)) || 'sms_not_queued' };
      } catch {
        out.sms = { status: 'failed', reason: 'sms_unavailable' };
      }
    }
  }
  const saved = await updateProposal(s, p.bookingId, (cur) => {
    cur.delivery = { ...out, tokenRef, at: new Date(d.now()).toISOString() };
    pushHistory(cur, historyEntry('link_delivered', 'system', { email: out.email.status, sms: out.sms.status }));
    return cur;
  }).catch(() => null);
  out.proposal = (saved && saved.proposal) || p;
  if (p.origin.kind === 'lead' && (out.email.status === 'sent' || out.sms.status === 'queued')) {
    await Crm.recordLeadEvent(p.origin.id, { kind: 'proposal_delivered', extra: { bookingRef: ref(p.bookingId), email: out.email.status, sms: out.sms.status } }).catch(() => null);
  }
  return out;
}

// ── direct assisted booking (customer authorized by phone / SMS) ────────────

const AUTH_CHANNELS = new Set(['phone', 'sms', 'in_person']);
const AUTH_MAX_AGE_MS = 14 * 86400 * 1000;

/**
 * The owner records the customer's authorization. This is NOT a digital
 * acceptance by the customer and is never stored as one: no
 * acceptedBookingPolicy, no policyVersion, no SMS checkbox consent.
 */
function validateAuthorization(a, nowMs) {
  if (!a || typeof a !== 'object' || a.confirmed !== true) throw new CrmError('authorization_required');
  const channel = String(a.channel || '').trim();
  if (!AUTH_CHANNELS.has(channel)) throw new CrmError('invalid_authorization_channel');
  if (a.termsDisclosed !== true) throw new CrmError('terms_disclosure_required');
  const at = a.authorizedAt ? Date.parse(a.authorizedAt) : nowMs;
  if (!Number.isFinite(at) || at > nowMs + 5 * 60 * 1000 || at < nowMs - AUTH_MAX_AGE_MS) throw new CrmError('invalid_authorization_time');
  return {
    method: 'owner_recorded_customer_authorization',
    channel,
    authorizedAt: new Date(at).toISOString(),
    recordedAt: new Date(nowMs).toISOString(),
    recordedBy: 'owner',
    priceConfirmed: true,
    termsVersionDisclosed: TERMS_POLICY_VERSION,
    termsUrl: TERMS_URL,
    customerDigitalAcceptance: false,
    note: clean(a.note, 300) || null,
  };
}

// ── operational SMS consent given verbally (separate, optional, gated) ─────

function verbalSmsOptions(env) {
  const P = require('./sms-program');
  const enabled = P.verbalSmsConsentPathEnabled(env);
  return {
    enabled,
    reason: enabled ? null : 'campaign_not_verified_for_verbal_opt_in',
    script: P.VERBAL_CONSENT_SCRIPT,
    textVersion: P.VERBAL_CONSENT_TEXT_VERSION,
    channels: P.VERBAL_CONSENT_CHANNELS,
  };
}

/**
 * Optional. Never required to book; never booking authorization; never
 * promotional; never phone verification or account consent. While the path is
 * disabled nothing is recorded (the owner UI does not offer it).
 */
function validateVerbalSmsConsent(c, phone, nowMs, env) {
  if (!c || c.granted !== true) return { status: 'not_given', record: null };
  const P = require('./sms-program');
  if (!P.verbalSmsConsentPathEnabled(env)) return { status: 'disabled', record: null };
  if (c.scriptRead !== true) throw new CrmError('sms_consent_script_required');
  const channel = String(c.channel || '').trim();
  if (!P.VERBAL_CONSENT_CHANNELS.includes(channel)) throw new CrmError('invalid_sms_consent_channel');
  if (!digits10(phone)) throw new CrmError('sms_consent_phone_required');
  const at = c.consentedAt ? Date.parse(c.consentedAt) : nowMs;
  if (!Number.isFinite(at) || at > nowMs + 5 * 60 * 1000 || at < nowMs - AUTH_MAX_AGE_MS) throw new CrmError('invalid_sms_consent_time');
  return {
    status: 'recorded',
    record: P.canonicalVerbalSmsConsent({
      channel,
      consentedAt: new Date(at).toISOString(),
      recordedAt: new Date(nowMs).toISOString(),
      phoneRaw: phone,
      note: clean(c.note, 200) || null,
    }),
  };
}

function directFingerprint(input) {
  const v = input.vehicle || {};
  return sha(JSON.stringify([
    clean(input.leadId, 48), clean(input.customerAccountId, 64),
    clean(v.packageId, 40), clean(v.tierKey, 40), [...(Array.isArray(v.addonIds) ? v.addonIds : [])].map(String).sort(), clean(v.garageVehicleId, 64), clean(v.label, 80),
    clean(input.preferredDate, 10), clean(input.preferredTime, 16), clean(input.zipCode, 10), clean(input.address, 200),
    clean(input.quoteHash, 64), input.authorization && clean(input.authorization.channel, 16), input.confirmNow === true,
    !!(input.smsConsent && input.smsConsent.granted === true),
  ])).slice(0, 32);
}

function directAnnotate(rec) {
  return {
    bookingChannel: 'crm_assisted_direct',
    ...(rec.verbalSmsConsent ? { verbalSmsConsent: rec.verbalSmsConsent } : {}),
    assistedBooking: {
      mode: 'direct',
      directRequestId: rec.requestId,
      origin: rec.origin.kind,
      leadId: rec.origin.kind === 'lead' ? rec.origin.id : null,
      leadSource: rec.origin.leadSource || null,
      customerAccountId: rec.origin.customerAccountId || null,
      createdBy: 'owner',
      createdAt: rec.createdAt,
      authorization: rec.authorization,
      quoteHash: rec.quote.quoteHash,
      totalCents: rec.quote.totalCents,
    },
  };
}

function isOurDirectBooking(booking, rec) {
  return !!(booking && booking.assistedBooking && booking.assistedBooking.mode === 'direct'
    && booking.assistedBooking.directRequestId === rec.requestId);
}

function channelSummary(delivery) {
  const one = (r, queuedOk) => {
    if (!r) return { status: 'unknown', reason: null };
    if (r.sent) return { status: r.skipped ? 'already_sent' : 'sent', reason: null };
    if (queuedOk && r.queued) return { status: 'queued', reason: r.idempotent ? 'already_queued' : null };
    if (r.skipped) return { status: 'skipped', reason: r.reason || null };
    return { status: 'failed', reason: r.reason || null };
  };
  return { email: one(delivery && delivery.email, false), sms: one(delivery && delivery.sms, true) };
}

function bookingConfirmed(b) {
  return require('./booking-confirm').isConfirmedBooking(b);
}

function confirmationOccupancyUnresolved(b) {
  return require('./slot-index').reconciliationIsOpen(b);
}

const DIRECT_ERRORS = { booking_slot_unavailable: 'slot_unavailable', booking_time_unavailable: 'slot_unavailable', capacity_conflict: 'slot_unavailable' };

/** Every step is idempotent; a retry with the same key resumes where it stopped. */
async function runDirectSteps(s, bookingId, d, { replayed }) {
  let { value: rec } = await Crm.readWithEtag(s, directKey(bookingId));
  if (!rec) throw new CrmError('storage_unavailable', 503);
  const bookings = await d.bookingsStore();
  const readBooking = async () => bookings.get(bookingId, { type: 'json', consistency: 'strong' });

  // 1. The booking: existing administrative path (server pricing, service
  //    area, duration plan, atomic capacity), create-only on the fixed id.
  let booking = await readBooking().catch(() => { throw new CrmError('storage_unavailable', 503); });
  if (booking && !isOurDirectBooking(booking, rec)) throw new CrmError('storage_conflict', 409);
  if (!booking) {
    let result;
    try {
      result = await d.mutations.createAdminAppointment(bookings, rec.bookingBody, {
        id: bookingId,
        annotate: directAnnotate(rec),
        eventAction: 'crm_assisted_booking_created',
        eventActor: 'owner',
        env: d.env,
        verify: (b) => (quoteOf(b).quoteHash === rec.quote.quoteHash ? { ok: true } : { ok: false, error: 'price_changed', statusCode: 409 }),
      });
    } catch {
      result = { ok: false, error: 'booking_store_failed', statusCode: 503 };
    }
    if (result && result.ok) booking = result.booking;
    else if (result && result.error === 'booking_exists') {
      booking = await readBooking().catch(() => null);
      if (!isOurDirectBooking(booking, rec)) throw new CrmError('storage_conflict', 409);
    } else {
      const code = DIRECT_ERRORS[result && result.error] || (result && result.error) || 'booking_unavailable';
      await updateRecordAt(s, directKey(bookingId), (cur) => {
        cur.status = 'failed';
        cur.lastError = code;
        pushHistory(cur, historyEntry('booking_failed', 'system', { error: code }));
        return cur;
      }).catch(() => null);
      throw new CrmError(code, (result && result.statusCode) || 503, (result && result.statusCode) >= 500 ? { retryable: true } : {});
    }
  }

  // 2. Record, lead, audit (once).
  const first = !rec.bookingCreatedAt;
  const upd = await updateRecordAt(s, directKey(bookingId), (cur) => {
    if (cur.bookingCreatedAt && cur.status !== 'failed') return null;
    cur.status = 'booked';
    cur.lastError = null;
    cur.bookingCreatedAt = cur.bookingCreatedAt || new Date(d.now()).toISOString();
    pushHistory(cur, historyEntry('booking_created', 'owner', { totalCents: cur.quote.totalCents }));
    return cur;
  });
  rec = upd.proposal || rec;
  if (first && upd.changed) {
    if (rec.origin.kind === 'lead') {
      await Crm.recordLeadEvent(rec.origin.id, {
        kind: 'assisted_booking_created',
        extra: { bookingRef: ref(bookingId), totalCents: rec.quote.totalCents, channel: rec.authorization.channel },
        status: 'won',
      }).catch(() => null);
    }
    await Crm.audit('crm_assisted_booking_created', { bookingRef: ref(bookingId), origin: rec.origin.kind, channel: rec.authorization.channel, totalCents: rec.quote.totalCents, smsConsent: rec.smsConsentStatus || 'not_given' });
    await d.appendOpsAudit({
      bookingId,
      actorType: 'owner',
      actorId: 'crm',
      action: 'crm_assisted_booking_created',
      previousState: null,
      resultingState: booking,
      reason: `customer_authorized_by_${rec.authorization.channel}`,
      sourcePortal: 'crm',
    }).catch(() => null);
  }

  // 3. CustomerAccount (validated identity; retried by the sweep when down).
  if (rec.origin.customerAccountId && !rec.accountLink) {
    await s.setJSON(linkKey(bookingId), { bookingId, at: new Date(d.now()).toISOString() }).catch(() => null);
    await linkAcceptedBooking(s, bookingId, d).catch(() => null);
  }

  // 4. Owner confirmation when requested: the single staff confirmation path
  //    (confirmed-capacity protection; sends the confirmation notice once).
  let confirmation = { requested: !!rec.confirmRequested, status: 'not_requested', error: null };
  const current = await readBooking().catch(() => booking) || booking;
  if (rec.confirmRequested) {
    if (bookingConfirmed(current) && !confirmationOccupancyUnresolved(current) && !current.occupancyRecoveredByWorker) confirmation = { requested: true, status: 'confirmed', error: null };
    else {
      let r;
      try {
        r = await d.confirm({ bookingId, by: 'owner', source: 'crm_assisted', prisma: d.prisma, env: d.notifyEnv, transitionEnv: d.env });
      } catch {
        r = { ok: false, error: 'confirm_unavailable' };
      }
      confirmation = r && r.ok
        ? { requested: true, status: 'confirmed', error: null, notice: r.notification || null }
        : {
          requested: true,
          status: r && (r.error === 'confirmation_occupancy_unverified' || r.committed === true) ? 'reconciliation_required' : 'pending_review',
          error: (r && r.error) || 'confirm_failed',
        };
    }
  }

  // 5. Notice for the persisted status. Confirmed → the confirmation notice
  //    (sent by the confirmation path). Otherwise "request received". The
  //    notification ledger, channel claims and SMS outbox keys make a retry
  //    resend only a channel that failed, never a delivered one.
  const latest = await readBooking().catch(() => current) || current;
  let notification;
  const occupancyUnresolved = confirmation.status === 'reconciliation_required' || confirmationOccupancyUnresolved(latest);
  if (occupancyUnresolved) {
    notification = {
      event: 'booking.confirmation_withheld',
      status: 'suppressed',
      reason: 'occupancy_reconciliation_required',
      channels: {},
    };
  } else if (bookingConfirmed(latest)) {
    notification = { event: 'booking.confirmed', ...(confirmation.notice ? { status: confirmation.notice.status, channels: confirmation.notice.channels } : { status: 'already_handled' }) };
  } else {
    let txn = null;
    try {
      txn = await d.notify.emitRequestReceived(latest, { source: 'crm_assisted', prisma: d.prisma, env: d.notifyEnv });
    } catch {
      txn = null;
    }
    if (txn && txn.booking && !txn.skipped) {
      await d.notify.persistLifecycleNotify(bookings, bookingId, txn.booking, txn.delivery).catch(() => null);
      const outboxId = txn.delivery && txn.delivery.sms && txn.delivery.sms.outboxId;
      if (outboxId) await d.notify.kickLifecycleOutbox([outboxId], { prisma: d.prisma, env: d.notifyEnv }).catch(() => null);
    }
    notification = !txn || txn.ok === false
      ? { event: 'booking.request_received', status: 'failed', channels: { email: { status: 'failed', reason: (txn && txn.error) || 'notify_failed' }, sms: { status: 'failed', reason: (txn && txn.error) || 'notify_failed' } } }
      : { event: 'booking.request_received', status: txn.skipped ? (txn.reason || 'skipped') : 'attempted', channels: channelSummary(txn.delivery) };
  }

  const fin = await updateRecordAt(s, directKey(bookingId), (cur) => {
    cur.confirmation = { requested: confirmation.requested, status: confirmation.status, error: confirmation.error };
    cur.notification = { ...notification, at: new Date(d.now()).toISOString() };
    pushHistory(cur, historyEntry(replayed ? 'retried' : 'completed', 'owner', { appointmentStatus: latest && latest.appointmentStatus, notice: notification.status }));
    return cur;
  }).catch(() => ({}));
  const final = fin.proposal || rec;
  return {
    bookingId,
    appointmentStatus: occupancyUnresolved ? 'pending_review' : (latest && latest.appointmentStatus) || null,
    confirmed: bookingConfirmed(latest) && !occupancyUnresolved,
    totalCents: rec.quote.totalCents,
    confirmation: { requested: confirmation.requested, status: confirmation.status, error: confirmation.error },
    notification,
    accountLink: final.accountLink ? { status: final.accountLink.status, reason: final.accountLink.reason || null } : null,
    authorization: { channel: rec.authorization.channel, authorizedAt: rec.authorization.authorizedAt, termsVersionDisclosed: rec.authorization.termsVersionDisclosed },
    smsConsent: { status: rec.smsConsentStatus || 'not_given', channel: rec.verbalSmsConsent ? rec.verbalSmsConsent.channel : null },
    replayed: !!replayed,
  };
}

function projectDirectForOwner(r) {
  const n = r.notification || {};
  return {
    bookingId: r.bookingId,
    createdAt: r.createdAt,
    status: r.status,
    lastError: r.lastError || null,
    customer: { name: [r.customer && r.customer.firstName, r.customer && r.customer.lastName].filter(Boolean).join(' ') || null },
    origin: r.origin ? r.origin.kind : null,
    preferredDate: r.quote && r.quote.preferredDate,
    preferredTime: r.quote && r.quote.preferredTime,
    totalCents: r.quote && r.quote.totalCents,
    authorization: r.authorization ? { channel: r.authorization.channel, authorizedAt: r.authorization.authorizedAt } : null,
    smsConsent: { status: r.smsConsentStatus || 'not_given' },
    confirmation: r.confirmation || null,
    notification: { event: n.event || null, status: n.status || null, channels: n.channels || null, at: n.at || null },
    accountLink: r.accountLink ? { status: r.accountLink.status, reason: r.accountLink.reason || null } : null,
  };
}

/** Owner view: recent direct bookings with notice and account-link status. */
async function listDirectBookings({ limit = 100 } = {}, deps) {
  const d = withDeps(deps);
  requireEnabled(d.env);
  const s = await store();
  const keys = [];
  for await (const page of s.list({ prefix: 'crm/direct/', paginate: true })) {
    for (const b of (page && page.blobs) || []) {
      keys.push(String(b.key));
      if (keys.length >= limit) break;
    }
    if (keys.length >= limit) break;
  }
  const out = [];
  for (const key of keys) {
    const { value } = await Crm.readWithEtag(s, key).catch(() => ({ value: null }));
    if (value && value.bookingId) out.push(projectDirectForOwner(value));
  }
  out.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
  const bookings = await d.bookingsStore();
  for (const row of out) {
    const b = await bookings.get(row.bookingId, { type: 'json' }).catch(() => null);
    row.appointmentStatus = b ? b.appointmentStatus || null : null;
  }
  return { bookings: out };
}

/**
 * Retry the notices (and account link) of a direct booking: the same
 * idempotent steps; delivered channels are never sent again and no second
 * booking can be created.
 */
async function retryDirectNotices(bookingId, deps) {
  const d = withDeps(deps);
  requireEnabled(d.env);
  if (!validBookingId(bookingId)) throw new CrmError('not_found', 404);
  const s = await store();
  const { value } = await Crm.readWithEtag(s, directKey(bookingId));
  if (!value || !value.bookingCreatedAt) throw new CrmError('not_found', 404);
  return runDirectSteps(s, bookingId, d, { replayed: true });
}

async function createDirectBooking(input = {}, deps) {
  const d = withDeps(deps);
  requireEnabled(d.env);
  const idem = clean(input.idempotencyKey, 80);
  if (!idem || !/^[A-Za-z0-9_.:-]{8,80}$/.test(idem)) throw new CrmError('invalid_idempotency_key');
  const s = await store();
  const fingerprint = directFingerprint(input);
  const idemKey = `crm/direct-idem/${idem}`;
  const prior = await Crm.readJson(s, idemKey);
  if (prior && prior.bookingId) {
    if (prior.fingerprint !== fingerprint) throw new CrmError('idempotency_conflict', 409);
    return runDirectSteps(s, prior.bookingId, d, { replayed: true });
  }

  const nowMs = d.now();
  const nowIso = new Date(nowMs).toISOString();
  const authorization = validateAuthorization(input.authorization, nowMs);
  const resolved = await resolveOrigin(input, d);
  const body = await buildBookingBody(input, resolved, d, nowMs);
  const draft = await priceBody(body, d);
  const quote = quoteOf(draft);
  // The customer authorized a price: book only that exact server price.
  if (String(input.quoteHash || '') !== quote.quoteHash) throw new CrmError('price_changed', 409);

  const bookings = await d.bookingsStore();
  let bookingId = null;
  for (let i = 0; i < 5 && !bookingId; i += 1) {
    const candidate = newBookingId();
    const existing = await bookings.get(candidate, { type: 'json' }).catch(() => null);
    if (!existing) bookingId = candidate;
  }
  if (!bookingId) throw new CrmError('storage_unavailable', 503);

  const rec = {
    bookingId,
    kind: 'crm_direct_booking',
    requestId: idem,
    status: 'creating',
    version: 1,
    origin: resolved.origin,
    customer: { firstName: body.firstName, lastName: body.lastName, phone: body.phone, email: body.email },
    bookingBody: body,
    quote,
    authorization,
    confirmRequested: input.confirmNow === true,
    ...(() => {
      const sms = validateVerbalSmsConsent(input.smsConsent, body.phone, nowMs, d.env);
      return { smsConsentStatus: sms.status, verbalSmsConsent: sms.record };
    })(),
    createdAt: nowIso,
    updatedAt: nowIso,
    createdBy: 'owner',
    history: [historyEntry('requested', 'owner', { channel: authorization.channel, confirmNow: input.confirmNow === true })],
    retentionExpiresAt: require('./revenue-store').retentionExpiresAt('leads'),
  };
  if (!(await Crm.createOnly(s, directKey(bookingId), rec))) throw new CrmError('storage_conflict', 409);
  if (!(await Crm.createOnly(s, idemKey, { bookingId, fingerprint, at: nowIso }))) {
    // A concurrent request with the same key won: drop ours, follow theirs.
    await s.delete(directKey(bookingId)).catch(() => {});
    const winner = await Crm.readJson(s, idemKey);
    if (!winner || winner.fingerprint !== fingerprint) throw new CrmError('idempotency_conflict', 409);
    const { value } = await Crm.readWithEtag(s, directKey(winner.bookingId));
    if (!value) throw new CrmError('request_in_progress', 409, { retryable: true });
    return runDirectSteps(s, winner.bookingId, d, { replayed: true });
  }
  return runDirectSteps(s, bookingId, d, { replayed: false });
}

// ── customer: view / accept ─────────────────────────────────────────────────

async function resolveLink(rawToken, d) {
  const t = String(rawToken || '').trim();
  if (!t || t.length > 200) throw new CrmError('invalid_link', 404);
  let loaded;
  try {
    loaded = await d.tokens.loadTokenRecord(t, {
      expectedPurpose: d.tokens.PURPOSE_CRM_BOOKING_PROPOSAL,
      allowConsumed: true,
      allowExpired: true,
    });
  } catch {
    throw new CrmError('link_unavailable', 503);
  }
  if (!loaded || !loaded.ok || !loaded.record) throw new CrmError('invalid_link', 404);
  const bookingId = String(loaded.record.bookingId || '');
  const s = await store();
  const { proposal } = await readProposal(s, bookingId);
  if (!proposal) throw new CrmError('invalid_link', 404);
  // Only the latest link for this proposal works (a reissue supersedes).
  if (!proposal.token || String(loaded.tokenHash).slice(0, 16) !== proposal.token.hashRef) throw new CrmError('invalid_link', 404);
  return { s, proposal, token: t, tokenHash: loaded.tokenHash, consumed: !!loaded.consumed };
}

async function viewProposal(rawToken, deps) {
  const d = withDeps(deps);
  requireEnabled(d.env);
  const { s, proposal } = await resolveLink(rawToken, d);
  const current = await expireIfDue(s, proposal, d);
  return { proposal: projectForCustomer(current, d.now()) };
}

function clientHash(kind, value) {
  if (!value) return null;
  return sha(`cd1-crm-accept|${kind}|${value}`).slice(0, 16);
}

function isBookingOurs(booking, bookingId) {
  return !!(booking && booking.assistedBooking && booking.assistedBooking.proposalBookingId === bookingId);
}

async function finalizeAccepted(s, bookingId, booking, evidence, d) {
  const res = await updateProposal(s, bookingId, (cur) => {
    if (cur.status === STATUS.ACCEPTED) return null;
    cur.status = STATUS.ACCEPTED;
    cur.acceptance = evidence || (booking.assistedBooking && booking.assistedBooking.acceptance) || null;
    cur.acceptedAt = cur.acceptance ? cur.acceptance.acceptedAt : new Date().toISOString();
    delete cur.acceptAttempt;
    pushHistory(cur, historyEntry('accepted', 'customer'));
    return cur;
  });
  const p = res.proposal;
  if (res.changed && p) {
    // Single use: the link stops working (the proposal state already blocks
    // a second booking even if this consumption fails).
    try {
      // Settled by the sweep (no raw link at hand): revoke by booking instead.
      const consumed = d._rawToken
        ? await d.tokens.consumeProposalAcceptanceToken(d._rawToken)
        : await d.tokens.revokeActiveTokensForBooking(bookingId, { reason: 'proposal_accepted', purpose: d.tokens.PURPOSE_CRM_BOOKING_PROPOSAL }).then(() => ({ ok: true }));
      if (!consumed || !consumed.ok) console.warn('[crm-assisted] token consume deferred', { bookingRef: ref(bookingId) });
    } catch { /* see above */ }
    await s.delete(activeKey(bookingId)).catch(() => {});
    await releaseOpenClaim(s, p.origin, bookingId);
    if (p.origin.kind === 'lead') {
      await Crm.recordLeadEvent(p.origin.id, {
        kind: 'proposal_accepted',
        extra: { bookingRef: ref(bookingId), totalCents: p.quote.totalCents, actor: 'customer' },
        status: 'won',
      }).catch(() => null);
    }
    await Crm.audit('crm_proposal_accepted', { bookingRef: ref(bookingId), totalCents: p.quote.totalCents, termsVersion: p.acceptance && p.acceptance.termsVersion });
    await d.appendOpsAudit({
      bookingId,
      actorType: 'customer',
      actorId: 'crm_proposal_link',
      action: 'crm_assisted_booking_accepted',
      previousState: null,
      resultingState: booking,
      reason: 'customer_accepted_proposal',
      sourcePortal: 'crm_proposal',
    }).catch(() => null);
    if (p.origin.customerAccountId) {
      // Queued first, so a failure here is retried by the scheduled sweep.
      await s.setJSON(linkKey(bookingId), { bookingId, at: new Date(d.now()).toISOString() }).catch(() => null);
      await linkAcceptedBooking(s, bookingId, d).catch(() => null);
    }
  }
  return p;
}

// ── account linkage (validated identity, existing mechanisms) ───────────────

function digits10(v) {
  const s = String(v || '').replace(/\D/g, '');
  return s.length >= 10 ? s.slice(-10) : '';
}

/**
 * Link the accepted booking to the proposal's CustomerAccount, only after
 * re-validating identity now: the account exists, is active, and still
 * carries the phone or e-mail the proposal was made for. Then the existing
 * mechanisms: the booking aggregate (versioned CAS + eventLog, refuses a
 * booking owned by another account) and the Postgres booking row (never
 * overwrites another account). Identity unavailable → pending (retried).
 */
async function attemptLink(p, accountId, d) {
  let acct;
  try {
    acct = await d.loadAccountContact(accountId);
  } catch {
    return { status: 'pending', reason: 'identity_unavailable' };
  }
  if (!acct || acct.status !== 'active') return { status: 'skipped', reason: 'account_not_linkable' };
  const phoneMatch = !!digits10(acct.phone) && digits10(acct.phone) === digits10(p.customer.phone);
  const email = String(acct.email || '').trim().toLowerCase();
  const emailMatch = !!email && email === String(p.customer.email || '').trim().toLowerCase();
  if (!phoneMatch && !emailMatch) return { status: 'skipped', reason: 'contact_mismatch' };
  const actor = 'system:crm-assisted-booking';
  let blob;
  try {
    blob = await d.linkDurably({ bookingId: p.bookingId, customerAccountId: accountId, actor });
  } catch {
    return { status: 'pending', reason: 'booking_link_unavailable' };
  }
  if (!blob || !blob.ok) {
    if (blob && blob.result === 'owned_by_other_account') {
      return { status: require('./appointment-booking-linkage').identityLinkEnabled(d.env) ? 'quarantined' : 'skipped', reason: 'booking_owned_by_other_account' };
    }
    return { status: 'pending', reason: `booking_${(blob && blob.result) || 'link_failed'}` };
  }
  if (require('./appointment-booking-linkage').identityLinkEnabled(d.env)) {
    return { status: 'linked', reason: null };
  }
  let pg;
  try {
    pg = await d.linkPostgres({ bookingId: p.bookingId, customerAccountId: accountId, actor });
  } catch {
    pg = { ok: false, error: 'identity_unavailable' };
  }
  if (!pg || !pg.ok) {
    if (pg && pg.error === 'already_linked_other') return { status: 'skipped', reason: 'identity_owned_by_other_account' };
    return { status: 'pending', reason: `identity_${(pg && pg.error) || 'link_failed'}` };
  }
  return { status: 'linked', reason: null };
}

/** The CRM record behind a booking: an accepted proposal or a direct booking. */
async function readLinkSubject(s, bookingId) {
  const { proposal } = await readProposal(s, bookingId);
  if (proposal) return { key: proposalKey(bookingId), p: proposal, ready: proposal.status === STATUS.ACCEPTED };
  const { value } = await Crm.readWithEtag(s, directKey(bookingId));
  if (value && value.bookingId) return { key: directKey(bookingId), p: value, ready: !!value.bookingCreatedAt };
  return { key: null, p: null, ready: false };
}

async function linkAcceptedBooking(s, bookingId, d) {
  const { key: recKey, p, ready } = await readLinkSubject(s, bookingId);
  const accountId = p && p.origin && p.origin.customerAccountId;
  if (!p || !ready || !accountId) {
    await s.delete(linkKey(bookingId)).catch(() => {});
    return { status: 'not_applicable' };
  }
  if (p.accountLink && ['linked', 'skipped', 'failed', 'quarantined'].includes(p.accountLink.status)) {
    await s.delete(linkKey(bookingId)).catch(() => {});
    return p.accountLink;
  }
  const outcome = await attemptLink(p, accountId, d);
  let recorded = null;
  const res = await updateRecordAt(s, recKey, (cur) => {
    if (['linked', 'quarantined'].includes(cur.accountLink?.status)) {
      recorded = cur.accountLink;
      return cur;
    }
    const attempts = ((cur.accountLink && cur.accountLink.attempts) || 0) + 1;
    let status = outcome.status;
    if (status === 'pending' && attempts >= MAX_LINK_ATTEMPTS && !require('./appointment-booking-linkage').identityLinkEnabled(d.env)) status = 'failed';
    recorded = { status, reason: outcome.reason, attempts, at: new Date(d.now()).toISOString() };
    cur.accountLink = recorded;
    if (status !== 'pending') pushHistory(cur, historyEntry(`account_link_${status}`, 'system', outcome.reason ? { reason: outcome.reason } : {}));
    return cur;
  });
  if (!res.ok) return { status: 'pending', reason: 'proposal_update_conflict' };
  if (recorded.status !== 'pending') {
    await s.delete(linkKey(bookingId)).catch(() => {});
    await Crm.audit('crm_proposal_account_link', { bookingRef: ref(bookingId), status: recorded.status, reason: recorded.reason });
  }
  return recorded;
}

// ── scheduled sweep (rides request-expiry-sweep; gate-scoped) ───────────────

async function listQueue(s, prefix, limit) {
  const ids = [];
  const paged = s.list({ prefix, paginate: true });
  for await (const page of paged) {
    for (const b of (page && page.blobs) || []) {
      ids.push(String(b.key).slice(prefix.length));
      if (ids.length >= limit) return ids;
    }
  }
  return ids;
}

/** One open proposal: close it when due, settle a stuck acceptance. */
async function settleProposal(s, bookingId, d) {
  const { proposal: p, etag } = await readProposal(s, bookingId);
  if (!p) {
    await s.delete(activeKey(bookingId)).catch(() => {});
    return 'removed';
  }
  const nowMs = d.now();
  if (TERMINAL.has(p.status)) {
    // Closed earlier but the queue entry (or the hold) survived: finish it.
    if (p.status !== STATUS.ACCEPTED) await d.capacity.releaseProposalHold(holdRef(p), { env: d.env }).catch(() => null);
    await s.delete(activeKey(bookingId)).catch(() => {});
    return 'done';
  }
  if (p.status === STATUS.AWAITING) {
    if (!isExpired(p, nowMs)) return 'open';
    const closed = await expireIfDue(s, p, d);
    return closed && closed.status === STATUS.EXPIRED ? 'expired' : 'deferred';
  }
  // Accepting: the booking decides. An unreadable booking store decides nothing.
  let existing;
  try {
    const bookings = await d.bookingsStore();
    existing = await bookings.get(bookingId, { type: 'json', consistency: 'strong' });
  } catch {
    return 'deferred';
  }
  if (isBookingOurs(existing, bookingId)) {
    await finalizeAccepted(s, bookingId, existing, null, d);
    return 'settled';
  }
  const started = Date.parse((p.acceptAttempt && p.acceptAttempt.at) || '');
  // A function run ends long before this; an attempt this old wrote nothing.
  if (nowMs - started < ACCEPTING_STALE_MS) return 'in_progress';
  const back = { ...p, status: STATUS.AWAITING, version: (Number(p.version) || 1) + 1, updatedAt: new Date(nowMs).toISOString() };
  delete back.acceptAttempt;
  if (!(await Crm.casWrite(s, proposalKey(bookingId), back, etag))) return 'deferred';
  if (isExpired(back, nowMs)) {
    await expireIfDue(s, back, d);
    return 'expired';
  }
  return 'settled';
}

/**
 * Scheduled: closes proposals past their expiry even when nobody opens the CRM
 * or the link (capacity already returned at the key's own expiry; this ends
 * the record, releases its keys early, the open-proposal claim and the lead),
 * settles stuck acceptances and retries pending account links. Bounded per
 * run; reads only the open-work queues. Sends nothing.
 */
async function sweepProposals({ limit = SWEEP_LIMIT } = {}, deps) {
  const d = withDeps(deps);
  if (!assistedBookingEnabled(d.env)) return { ok: true, skipped: 'off' };
  const s = await store();
  const out = { ok: true, scanned: 0, expired: 0, settled: 0, linked: 0, linkPending: 0, linkClosed: 0, errors: 0 };
  for (const id of await listQueue(s, ACTIVE_PREFIX, limit)) {
    out.scanned += 1;
    try {
      const r = await settleProposal(s, id, d);
      if (r === 'expired') out.expired += 1;
      else if (r === 'settled') out.settled += 1;
    } catch {
      out.errors += 1;
    }
  }
  for (const id of await listQueue(s, LINK_PREFIX, limit)) {
    try {
      const r = await linkAcceptedBooking(s, id, d);
      if (r.status === 'linked') out.linked += 1;
      else if (r.status === 'pending') out.linkPending += 1;
      else out.linkClosed += 1;
    } catch {
      out.errors += 1;
    }
  }
  console.log('[crm-assisted] sweep', out);
  return out;
}

async function acceptProposal(rawToken, input = {}, ctx = {}, deps) {
  const d = withDeps(deps);
  requireEnabled(d.env);
  if (input.agreeTerms !== true) throw new CrmError('terms_not_accepted');
  if (String(input.termsVersion || '') !== TERMS_POLICY_VERSION) throw new CrmError('terms_changed', 409, { termsVersion: TERMS_POLICY_VERSION });
  const link = await resolveLink(rawToken, d);
  const { s } = link;
  const bookingId = link.proposal.bookingId;
  d._rawToken = link.token;
  const bookings = await d.bookingsStore();

  for (let attempt = 0; attempt < 4; attempt += 1) {
    const nowMs = d.now();
    const { proposal: p, etag } = await readProposal(s, bookingId);
    if (!p) throw new CrmError('invalid_link', 404);
    if (p.status === STATUS.ACCEPTED) return { proposal: projectForCustomer(p, nowMs), alreadyAccepted: true };
    if (TERMINAL.has(p.status)) throw new CrmError(`proposal_${p.status}`, 410);

    if (p.status === STATUS.ACCEPTING) {
      const started = Date.parse((p.acceptAttempt && p.acceptAttempt.at) || '');
      const existing = await bookings.get(bookingId, { type: 'json', consistency: 'strong' }).catch(() => null);
      if (isBookingOurs(existing, bookingId)) {
        const done = await finalizeAccepted(s, bookingId, existing, null, d);
        return { proposal: projectForCustomer(done || p, nowMs), alreadyAccepted: true };
      }
      if (nowMs - started < ACCEPTING_STALE_MS) throw new CrmError('acceptance_in_progress', 409, { retryable: true });
      // Stale attempt without a booking: put it back and continue.
      const back = { ...p, status: STATUS.AWAITING, version: p.version + 1, updatedAt: new Date(nowMs).toISOString() };
      delete back.acceptAttempt;
      await Crm.casWrite(s, proposalKey(bookingId), back, etag);
      continue;
    }

    // Awaiting acceptance.
    if (isExpired(p, nowMs)) {
      await expireIfDue(s, p, d);
      throw new CrmError('proposal_expired', 410);
    }
    if (link.consumed) throw new CrmError('invalid_link', 404);
    if (String(input.quoteHash || '') !== p.quote.quoteHash) throw new CrmError('quote_mismatch', 409);

    const attemptId = crypto.randomBytes(8).toString('hex');
    const accepting = {
      ...p,
      status: STATUS.ACCEPTING,
      acceptAttempt: { id: attemptId, at: new Date(nowMs).toISOString() },
      version: p.version + 1,
      updatedAt: new Date(nowMs).toISOString(),
    };
    if (!(await Crm.casWrite(s, proposalKey(bookingId), accepting, etag))) continue; // someone else moved it

    const acceptedAt = new Date(nowMs).toISOString();
    const evidence = {
      acceptedAt,
      method: 'secure_link_checkbox',
      termsVersion: TERMS_POLICY_VERSION,
      termsUrl: TERMS_URL,
      quoteHash: p.quote.quoteHash,
      totalCents: p.quote.totalCents,
      tokenRef: String(link.tokenHash).slice(0, 12),
      ipHash: clientHash('ip', ctx.ip),
      userAgentHash: clientHash('ua', ctx.userAgent),
    };
    const annotate = {
      bookingChannel: 'crm_assisted',
      acceptedBookingPolicy: true,
      acceptedBookingPolicyAt: acceptedAt,
      // The version the customer accepted (checked above to equal the current one);
      // stamped only here, at customer acceptance, like submit-booking draft/finalize.
      policyVersion: evidence.termsVersion,
      assistedBooking: {
        proposalBookingId: bookingId,
        origin: p.origin.kind,
        leadId: p.origin.kind === 'lead' ? p.origin.id : null,
        leadSource: p.origin.leadSource || null,
        customerAccountId: p.origin.customerAccountId || null,
        proposedAt: p.createdAt,
        proposedBy: 'owner',
        acceptance: evidence,
      },
    };

    let result;
    try {
      result = await d.mutations.createAdminAppointment(bookings, p.bookingBody, {
        id: bookingId,
        annotate,
        eventAction: 'crm_assisted_booking_accepted',
        eventActor: 'customer',
        env: d.env,
        // Server pricing at acceptance must reproduce exactly what was accepted.
        verify: (booking) => (quoteOf(booking).quoteHash === p.quote.quoteHash
          ? { ok: true }
          : { ok: false, error: 'price_changed', statusCode: 409 }),
        ...(d.createWithCapacity ? { createWithCapacity: d.createWithCapacity } : {}),
      });
    } catch {
      result = { ok: false, error: 'booking_store_failed', statusCode: 503 };
    }

    if (result && result.ok) {
      const done = await finalizeAccepted(s, bookingId, result.booking, evidence, d);
      return { proposal: projectForCustomer(done || p, d.now()), alreadyAccepted: false };
    }
    if (result && result.error === 'booking_exists') {
      const existing = await bookings.get(bookingId, { type: 'json', consistency: 'strong' }).catch(() => null);
      if (isBookingOurs(existing, bookingId)) {
        const done = await finalizeAccepted(s, bookingId, existing, null, d);
        return { proposal: projectForCustomer(done || p, d.now()), alreadyAccepted: true };
      }
    }
    const terminal = result && result.error === 'price_changed'
      ? STATUS.PRICE_CHANGED
      : (result && result.statusCode === 409 ? STATUS.SLOT_UNAVAILABLE : null);
    if (terminal) {
      // Nothing was booked; the offer cannot be honored as accepted. The hold
      // is released and the owner prepares a new proposal if wanted.
      await closeProposal(s, p, terminal, 'system', d, { leadKind: 'proposal_unavailable', fromAttemptId: attemptId });
      throw new CrmError(terminal === STATUS.PRICE_CHANGED ? 'price_changed' : 'slot_unavailable', 409);
    }
    // Unavailable / unknown: nothing was booked; reopen for a retry.
    const fresh = await readProposal(s, bookingId);
    if (fresh.proposal && fresh.proposal.status === STATUS.ACCEPTING && fresh.proposal.acceptAttempt && fresh.proposal.acceptAttempt.id === attemptId) {
      const existing = await bookings.get(bookingId, { type: 'json', consistency: 'strong' }).catch(() => null);
      if (isBookingOurs(existing, bookingId)) {
        const done = await finalizeAccepted(s, bookingId, existing, evidence, d);
        return { proposal: projectForCustomer(done || p, d.now()), alreadyAccepted: false };
      }
      const back = { ...fresh.proposal, status: STATUS.AWAITING, version: fresh.proposal.version + 1 };
      delete back.acceptAttempt;
      await Crm.casWrite(s, proposalKey(bookingId), back, fresh.etag);
    }
    throw new CrmError('booking_unavailable', 503, { retryable: true });
  }
  throw new CrmError('acceptance_in_progress', 409, { retryable: true });
}

module.exports = {
  GATE_ENV,
  VALIDITY_ENV,
  STATUS,
  PROPOSED_VALIDITY_HOURS,
  PROPOSED_MIN_LEAD_HOURS,
  MIN_LEAD_ENV,
  PUBLIC_PATH,
  assistedBookingEnabled,
  proposalValidity,
  proposalOptions,
  quoteOf,
  quoteProposal,
  createProposal,
  listProposals,
  cancelProposal,
  reissueLink,
  viewProposal,
  acceptProposal,
  sweepProposals,
  createDirectBooking,
  listDirectBookings,
  retryDirectNotices,
  validateAuthorization,
  loadAccountIdentityWithPrisma,
  appointmentStartMs,
  proposalExpiry,
  projectForOwner,
  projectForCustomer,
};
