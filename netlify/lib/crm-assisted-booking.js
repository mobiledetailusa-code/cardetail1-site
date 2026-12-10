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
const PROPOSED_VALIDITY_HOURS = 24;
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

/** Proposal validity. Never "approved": a proposed default or an override. */
function proposalValidity(env = process.env) {
  const raw = String(env[VALIDITY_ENV] || '').trim();
  const n = Number(raw);
  if (raw && Number.isInteger(n) && n >= MIN_VALIDITY_HOURS && n <= MAX_VALIDITY_HOURS) {
    return { hours: n, source: 'configured_unapproved', approved: false };
  }
  return { hours: PROPOSED_VALIDITY_HOURS, source: 'proposed_default_unapproved', approved: false };
}

// ── dependencies (injectable for tests) ─────────────────────────────────────

function defaultDeps() {
  return {
    bookingsStore: async () => require('./tech-security').blobsStore('cd1-bookings'),
    tokens: require('./appointment-access-token'),
    capacity: require('./checkout-capacity'),
    mutations: require('./admin-booking-mutations'),
    loadAccountContact: null, // set by admin-crm (Postgres); null = unavailable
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
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const { proposal, etag } = await readProposal(s, bookingId);
    if (!proposal) return { ok: false, error: 'not_found' };
    const next = await mutate(JSON.parse(JSON.stringify(proposal)));
    if (!next) return { ok: true, proposal, changed: false };
    next.version = (Number(proposal.version) || 1) + 1;
    next.updatedAt = new Date().toISOString();
    if (await Crm.casWrite(s, proposalKey(bookingId), next, etag)) return { ok: true, proposal: next, changed: true };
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
  if (!acct) throw new CrmError('customer_not_found', 404);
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
  const validity = proposalValidity(d.env);
  const expiresAtMs = nowMs + validity.hours * 3600 * 1000;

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

  // Temporary capacity (atomic mode), expiring with the proposal.
  const holdTarget = { ...body, id: bookingId };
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
  if (hold.held) undo.push(() => d.capacity.releaseProposalHold(holdTarget, { env: d.env }));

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
      ? { held: true, mode: 'atomic', cells: hold.cells, expiresAt: new Date(expiresAtMs).toISOString() }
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
    if (idem) await Crm.createOnly(s, `crm/proposal-idem/${idem}`, { bookingId, at: nowIso });
  } catch (e) {
    await rollback();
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
  return {
    proposal: projectForOwner(proposal, nowMs),
    acceptanceUrl: acceptanceUrl(token.token, d.tokens),
    replayed: false,
  };
}

// ── owner: list / cancel / reissue ──────────────────────────────────────────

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
  try { await d.capacity.releaseProposalHold({ ...p.bookingBody, id: p.bookingId }, { env: d.env }); } catch { /* keys expire on their own */ }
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
  return { proposal: projectForOwner(res.proposal, nowMs), acceptanceUrl: acceptanceUrl(token.token, d.tokens) };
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
      const consumed = await d.tokens.consumeProposalAcceptanceToken(d._rawToken);
      if (!consumed || !consumed.ok) console.warn('[crm-assisted] token consume deferred', { bookingRef: ref(bookingId) });
    } catch { /* see above */ }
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
  }
  return p;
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
  projectForOwner,
  projectForCustomer,
};
