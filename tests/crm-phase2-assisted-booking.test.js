'use strict';
// CRM Phase 2: Phase 1 compatibility fixes + assisted booking (owner proposal,
// customer acceptance through a secure expiring single-use link, booking via
// the existing administrative path and atomic capacity).
// Synthetic data only. Blobs: strict in-memory adapters with the production
// conditional-write contract (etag, onlyIfNew, onlyIfMatch) and async
// interleaving. Capacity: the in-memory day lock and slot index used by the
// existing capacity suites. No database, network or production store.

const { describe, it, before, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const crm = require('../netlify/lib/crm-leads');
const assisted = require('../netlify/lib/crm-assisted-booking');
const { buildCustomerOverview } = require('../netlify/lib/crm-customer-overview');
const adminCrm = require('../netlify/functions/admin-crm');
const proposalFn = require('../netlify/functions/crm-proposal');
const { createAdminSession } = require('../netlify/lib/admin-security');
const Tokens = require('../netlify/lib/appointment-access-token');
const Mutations = require('../netlify/lib/admin-booking-mutations');
const CC = require('../netlify/lib/checkout-capacity');
const CE = require('../netlify/lib/capacity-engine');
const SlotIndex = require('../netlify/lib/slot-index');
const BookingRepo = require('../netlify/lib/booking-repository');
const { TERMS_POLICY_VERSION } = require('../netlify/lib/customer-policy');
const { createCasMemoryStore } = require('./helpers/cas-memory-store');

const ADMIN_SECRET = 'test-admin-session-secret-crm2-0123456789abcdef012';
const PHONE = '2015550142'; // 555-01xx: reserved fictional range
// A Tuesday 3-4 weeks ahead (inside the 120-day proposal horizon). Synthetic
// records in memory stores only: never a real appointment.
const DATE = (() => {
  const d = new Date(Date.now() + 21 * 86400000);
  while (d.getUTCDay() !== 2) d.setUTCDate(d.getUTCDate() + 1);
  return d.toISOString().slice(0, 10);
})();
const GATE = { CD1_CRM_ASSISTED_BOOKING: 'true' };
const ATOMIC = { ...GATE, CD1_REQUEST_CAPACITY_MODE: 'atomic', DATABASE_URL: 'postgres://ci/db' };
const AVAIL = { version: 1, businessTimezone: 'America/New_York', weekendMode: 'legacy', supervisedEffectiveDate: null, dateOverrides: {} };
const withCapacity = (n) => ({ ...AVAIL, dateOverrides: { [DATE]: { enabled: true, capacity: n, arrivalWindows: ['8:00 AM', '10:00 AM', '12:00 PM', '2:00 PM'] } } });

const tick = () => new Promise((r) => setImmediate(r));

function memoryBlobStore() {
  const map = new Map();
  let seq = 0;
  const etag = () => `"e${++seq}"`;
  return {
    map,
    async get(key) { await tick(); const v = map.get(key); return v ? JSON.parse(v.body) : null; },
    async getWithMetadata(key) { await tick(); const v = map.get(key); return v ? { data: JSON.parse(v.body), etag: v.etag, metadata: {} } : null; },
    async setJSON(key, value, opts = {}) {
      await tick();
      const cur = map.get(key);
      if (opts.onlyIfNew && cur) return { modified: false };
      if (opts.onlyIfMatch && (!cur || cur.etag !== opts.onlyIfMatch)) return { modified: false };
      const next = { body: JSON.stringify(value), etag: etag() };
      map.set(key, next);
      return { modified: true, etag: next.etag };
    },
    async delete(key) { await tick(); map.delete(key); },
    list({ prefix = '' } = {}) {
      const blobs = [...map.keys()].filter((k) => k.startsWith(prefix)).sort().map((key) => ({ key }));
      return (async function* pages() { await tick(); yield { blobs, directories: [] }; })();
    },
  };
}

function indexStore() {
  const data = new Map();
  return {
    data,
    list({ prefix = '', paginate } = {}) {
      const blobs = [...data.keys()].filter((k) => k.startsWith(prefix)).sort().map((key) => ({ key }));
      if (paginate) return (async function* pages() { yield { blobs }; })();
      return Promise.resolve({ blobs });
    },
    async get(key, opts = {}) { if (!data.has(key)) return null; const v = data.get(key); return opts.type === 'json' ? JSON.parse(v) : v; },
    async setJSON(key, value, opts = {}) { if (opts.onlyIfNew && data.has(key)) return { modified: false }; data.set(key, JSON.stringify(value)); return { modified: true }; },
    async set(key, value) { data.set(key, String(value)); return { modified: true }; },
    async delete(key) { data.delete(key); },
  };
}

let leads;
let audit;
let tokenStore;
let bookings;
let index;
let config;
let clock;
let opsAudit;
let adminToken;
let pgLinks = [];
const savedEnv = {};

function deps(over = {}) {
  return {
    bookingsStore: async () => bookings,
    loadAccountContact: async (id) => (id === 'acct_c1' ? { id, status: 'active', firstName: 'Sample', lastName: 'Owner', phone: '2015550177', email: 'sample@example.com', zip: '07601' } : null),
    linkPostgres: async (args) => { pgLinks.push(args); return { ok: true, linked: true }; },
    listGarageVehicles: async (phone) => (/^201555/.test(phone) ? [{ id: 'veh_1', year: 2020, make: 'Honda', model: 'CR-V', label: 'Family SUV' }] : []),
    appendOpsAudit: async (e) => { opsAudit.push(e); },
    now: () => clock,
    env: GATE,
    ...over,
  };
}

function proposalInput(leadId, extra = {}) {
  return {
    leadId,
    address: '10 Sample Street',
    zipCode: '07601',
    preferredDate: DATE,
    preferredTime: '10:00 AM',
    vehicle: { packageId: 'full', tierKey: 'suv2', addonIds: ['pethair'], garageVehicleId: 'veh_1' },
    ...extra,
  };
}

async function newLead(phone = PHONE) {
  const r = await crm.createManualLead({ source: 'phone', name: 'Sample Caller', phone, zip: '07601', confirmNoAccountLink: true }, { findAccounts: async () => [] });
  return r.lead.leadId;
}

function tokenFrom(url) {
  return decodeURIComponent(String(url).split('#t=')[1] || '');
}

async function publicCall(body, { method = 'POST', headers = {} } = {}) {
  const res = await proposalFn.handler({
    httpMethod: method,
    headers: { 'content-type': 'application/json', 'user-agent': 'TestAgent/1.0', 'x-nf-client-connection-ip': '203.0.113.9', ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.statusCode, headers: res.headers, body: JSON.parse(res.body || '{}') };
}

async function adminCall(method, { query, body } = {}) {
  const res = await adminCrm.handler({
    httpMethod: method,
    headers: { 'x-admin-key': adminToken, 'content-type': 'application/json' },
    queryStringParameters: query || {},
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.statusCode, body: JSON.parse(res.body || '{}') };
}

const accept = (view, over = {}) => ({ agreeTerms: true, termsVersion: TERMS_POLICY_VERSION, quoteHash: view.quoteHash, ...over });

before(async () => {
  for (const k of ['ADMIN_SESSION_SECRET', 'ADMIN_DASH_PASSWORD', 'CUSTOMER_SESSION_SECRET', 'CD1_CRM_ASSISTED_BOOKING']) savedEnv[k] = process.env[k];
  process.env.ADMIN_SESSION_SECRET = ADMIN_SECRET;
  process.env.ADMIN_DASH_PASSWORD = 'test-admin-dash-password-crm2';
  process.env.CUSTOMER_SESSION_SECRET = 'test-customer-session-secret-crm2-0123456789';
  adminToken = (await createAdminSession('admin')).token;
});

after(() => {
  for (const [k, v] of Object.entries(savedEnv)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
});

beforeEach(() => {
  clock = Date.now();
  leads = memoryBlobStore();
  audit = memoryBlobStore();
  tokenStore = memoryBlobStore();
  bookings = createCasMemoryStore({});
  index = indexStore();
  opsAudit = [];
  pgLinks = [];
  config = withCapacity(1);
  crm.__setCrmStoresForTests({ leads, audit });
  Tokens.setAppointmentAccessStoreFactories({ tokenStore: () => tokenStore });
  SlotIndex.setSlotIndexStoreOverride(index);
  BookingRepo.setBookingStoreOverride(bookings);
  CC.setCheckoutStrongStoreFactory(async () => index);
  const lock = CE.createMemoryLock();
  CC.setCheckoutLockFactory(() => lock);
  CC.setAvailabilityLoaderOverride(async () => ({ ok: true, config }));
  proposalFn.__setProposalDependenciesForTests({ deps: deps(), rateLimit: async () => ({ blocked: false }) });
  adminCrm.__setCrmDependenciesForTests({ findAccounts: async () => [], assistedDeps: deps() });
  process.env.CD1_CRM_ASSISTED_BOOKING = 'true';
});

afterEach(() => {
  crm.__setCrmStoresForTests(null);
  Tokens.resetAppointmentAccessStoreFactories();
  SlotIndex.setSlotIndexStoreOverride(null);
  BookingRepo.setBookingStoreOverride(null);
  CC.setCheckoutStrongStoreFactory(null);
  CC.setCheckoutLockFactory(null);
  CC.setAvailabilityLoaderOverride(null);
  proposalFn.__setProposalDependenciesForTests({});
  adminCrm.__setCrmDependenciesForTests({});
  delete process.env.CD1_CRM_ASSISTED_BOOKING;
});

/* ----------------------------------------------- Phase 1 compatibility */

describe('Phase 1 compatibility: revenue stores and conditional writes', () => {
  it('the installed @netlify/blobs implements the conditional writes CRM relies on', () => {
    const pkg = require('@netlify/blobs/package.json');
    assert.ok(Number(pkg.version.split('.')[0]) >= 8, pkg.version);
    const dist = fs.readFileSync(require.resolve('@netlify/blobs'), 'utf8');
    assert.ok(dist.includes('onlyIfMatch') && dist.includes('onlyIfNew'));
  });

  it('CRM keys live under crm/ and leave website-lead pointers (email:/phone:) untouched', async () => {
    await leads.setJSON(`phone:${PHONE}`, { leadId: 'lead_website00001' });
    await newLead();
    const keys = [...leads.map.keys()];
    assert.ok(keys.every((k) => k.startsWith('crm/') || k.startsWith('lead_') || k.startsWith('phone:')), keys.join(','));
    assert.deepEqual(await leads.get(`phone:${PHONE}`), { leadId: 'lead_website00001' });
  });

  it('a claim left by a crashed create (lead never written) is recovered after the grace period', async () => {
    const leadId = await newLead();
    const claimKey = [...leads.map.keys()].find((k) => k.startsWith('crm/claim/phone/'));
    // Simulate the crash: claim survives, lead and index are gone, claim is old.
    leads.map.delete(leadId);
    leads.map.delete(`crm/index/${leadId}`);
    const old = new Date(Date.now() - crm.CLAIM_GRACE_MS - 1000).toISOString();
    await leads.setJSON(claimKey, { leadId, at: old });
    const again = await crm.createManualLead({ source: 'sms', phone: PHONE, confirmNoAccountLink: true }, { findAccounts: async () => [] });
    assert.notEqual(again.lead.leadId, leadId);
    assert.equal((await leads.get(claimKey)).leadId, again.lead.leadId);
    const audits = [...audit.map.values()].map((v) => JSON.parse(v.body));
    assert.ok(audits.some((a) => a.action === 'crm_claim_recovered' && a.meta.reason === 'holder_missing'));
  });

  it('a fresh claim without its lead (create in flight) is not stolen', async () => {
    const leadId = await newLead();
    leads.map.delete(leadId);
    await assert.rejects(
      crm.createManualLead({ source: 'sms', phone: PHONE, confirmNoAccountLink: true }, { findAccounts: async () => [] }),
      (e) => e.code === 'duplicate_open_lead' && e.retryable === true,
    );
  });

  it('a claim still pointing at a closed lead (release failed) is recovered; concurrent recoveries make one lead', async () => {
    const leadId = await newLead();
    const claimKeys = [...leads.map.keys()].filter((k) => k.startsWith('crm/claim/'));
    await crm.updateLead(leadId, 1, { status: 'won' });
    for (const k of claimKeys) await leads.setJSON(k, { leadId, at: new Date().toISOString() }); // release "failed"
    const attempts = await Promise.allSettled(Array.from({ length: 5 }, () => crm.createManualLead(
      { source: 'referral', phone: PHONE, confirmNoAccountLink: true }, { findAccounts: async () => [] })));
    const ok = attempts.filter((a) => a.status === 'fulfilled');
    assert.equal(ok.length, 1);
    assert.ok(attempts.filter((a) => a.status === 'rejected').every((a) => a.reason.code === 'duplicate_open_lead'));
  });

  it('reopening a lead whose claim went stale works; reopening against a newer open lead is refused', async () => {
    const first = await newLead();
    await crm.updateLead(first, 1, { status: 'lost', lostReason: crm.LOST_REASONS[0] });
    const second = await newLead();
    await assert.rejects(crm.updateLead(first, 2, { status: 'contacted' }), (e) => e.code === 'duplicate_open_lead');
    await crm.updateLead(second, 1, { status: 'won' });
    const reopened = await crm.updateLead(first, 2, { status: 'contacted' });
    assert.equal(reopened.lead.status, 'contacted');
  });

  it('identity outage never silently creates an unlinked lead and never links blind', async () => {
    const down = async () => { throw new Error('db down'); };
    await assert.rejects(crm.createManualLead({ source: 'phone', phone: PHONE }, { findAccounts: down }), (e) => e.code === 'customer_lookup_unavailable');
    await assert.rejects(crm.createManualLead({ source: 'phone', phone: PHONE, customerAccountId: 'acct_x' }, { findAccounts: down }), (e) => e.code === 'customer_lookup_unavailable' && e.status === 503);
    const ok = await crm.createManualLead({ source: 'phone', phone: PHONE, confirmNoAccountLink: true }, { findAccounts: down });
    assert.equal(ok.lead.customerAccountId, null);
    await assert.rejects(crm.updateLead(ok.lead.leadId, 1, { customerAccountId: 'acct_x' }, { findAccounts: down }), (e) => e.code === 'customer_lookup_unavailable');
  });

  it('customer overview reports unreadable money and records as unavailable, never a stale fallback', async () => {
    const graph = { id: 'acct_ov', status: 'active', profile: { displayName: 'Sample', normalizedPhone: PHONE }, addresses: [], consents: [], bookings: [] };
    const ov = await buildCustomerOverview({ customerAccountId: 'acct_ov' }, {
      prisma: () => ({ fake: true }),
      findAccounts: async () => [],
      loadGraph: async () => graph,
      listBookingIds: async () => ['bk_pg_down', 'bk_unreadable', 'bk_fine'],
      getBooking: async (id) => { if (id === 'bk_unreadable') throw new Error('blob down'); return { id }; },
      projectBooking: (b) => ({ id: b.id, preferredDate: '2026-12-01' }),
      postgresProjection: async (id) => { if (id === 'bk_pg_down') throw new Error('pg down'); return null; },
      blobProjection: () => ({ approvedCents: 10000, settledCents: 10000, remainingCents: 0, paymentStatus: 'paid' }),
      listVehicles: async () => { throw new Error('garage down'); },
      isSuppressed: async () => { throw new Error('suppression down'); },
      projectAccount: require('../netlify/lib/customer-identity-projection').projectCustomerAccountForAdmin,
      listLeads: async () => { throw new Error('leads down'); },
      projectLead: (l) => l,
    });
    assert.equal(ov.ok, true);
    const byId = Object.fromEntries(ov.bookings.map((b) => [b.id, b]));
    assert.deepEqual(byId.bk_pg_down.money, { authority: 'unavailable' });
    assert.equal(byId.bk_unreadable.unavailable, true);
    assert.equal(byId.bk_fine.money.authority, 'blob');
    assert.equal(ov.financialTotals.complete, false);
    assert.equal(ov.financialTotals.settledCents, 10000); // only what was read
    assert.equal(ov.sources.vehicles, 'unavailable');
    assert.equal(ov.sources.leads, 'unavailable');
    assert.equal(ov.sources.smsStop, 'unavailable');
    assert.match(ov.sources.money, /unavailable/);
  });
});

/* ------------------------------------------------------- assisted booking */

describe('assisted booking: gate and configuration', () => {
  it('gate off: owner actions, options and the public endpoint expose nothing', async () => {
    delete process.env.CD1_CRM_ASSISTED_BOOKING;
    adminCrm.__setCrmDependenciesForTests({ findAccounts: async () => [], assistedDeps: deps({ env: {} }) });
    const leadId = await newLead();
    const created = await adminCall('POST', { body: { action: 'create_proposal', ...proposalInput(leadId) } });
    assert.equal(created.status, 404);
    assert.equal(created.body.error, 'assisted_booking_disabled');
    assert.equal((await adminCall('GET', { query: { view: 'proposal_options' } })).body.enabled, false);
    const pub = await publicCall({ action: 'view', token: 'aat_whatever_long_enough_123' });
    assert.equal(pub.status, 404);
    assert.equal(leads.map.size > 0, true);
    assert.equal([...leads.map.keys()].some((k) => k.startsWith('crm/proposal')), false);
  });

  it('proposal validity is a proposed, unapproved default, configurable within bounds', () => {
    assert.deepEqual(assisted.proposalValidity({}), { hours: 24, source: 'proposed_default_unapproved', minLeadHours: 2, leadSource: 'proposed_default_unapproved', cappedAtAppointment: true, approved: false });
    assert.deepEqual(assisted.proposalValidity({ CD1_CRM_PROPOSAL_VALIDITY_HOURS: '48', CD1_CRM_PROPOSAL_MIN_LEAD_HOURS: '0' }), { hours: 48, source: 'configured_unapproved', minLeadHours: 0, leadSource: 'configured_unapproved', cappedAtAppointment: true, approved: false });
    assert.equal(assisted.proposalValidity({ CD1_CRM_PROPOSAL_MIN_LEAD_HOURS: '500' }).minLeadHours, 2);
    assert.equal(assisted.proposalValidity({ CD1_CRM_PROPOSAL_VALIDITY_HOURS: '999' }).hours, 24);
    assert.equal(assisted.proposalValidity({ CD1_CRM_PROPOSAL_VALIDITY_HOURS: '0' }).hours, 24);
  });
});

describe('assisted booking: owner proposal', () => {
  it('creates a server-priced proposal from a lead; no booking exists until acceptance', async () => {
    const leadId = await newLead();
    const res = await adminCall('POST', { body: { action: 'create_proposal', ...proposalInput(leadId), totalPrice: 1, price: 1 } });
    assert.equal(res.status, 201, JSON.stringify(res.body));
    const p = res.body.proposal;
    assert.equal(p.status, 'awaiting_acceptance');
    assert.match(res.body.acceptanceUrl, /\/booking-proposal#t=aat_/);
    // Price comes from the server catalog, never from the request.
    const priced = await Mutations.priceAdminDraft({
      firstName: 'Sample', phone: PHONE, zipCode: '07601', address: '10 Sample Street', vehicleCategory: 'cars', packageId: 'full',
      vehicles: [{ cat: 'cars', pkgId: 'full', tierKey: 'suv2', addons: [{ id: 'pethair' }] }], preferredDate: DATE, preferredTime: '10:00 AM',
    });
    assert.equal(p.quote.totalCents, Math.round(priced.draft.totalPrice * 100));
    assert.ok(p.quote.totalCents > 100);
    assert.equal(p.quote.lines[0].vehicleLabel, '2020 Honda CR-V'); // from the garage record
    assert.equal(p.quote.lines[0].addons[0].name, 'Pet Hair Removal');
    assert.equal(p.validity.approved, false);
    assert.equal(p.capacity.held, false);
    assert.equal(p.capacity.mode, 'off');
    assert.equal(await bookings.get(p.bookingId, { type: 'json' }), null);
    const lead = await crm.getLead(leadId);
    assert.equal(lead.crm.status, 'quoted');
    assert.ok(lead.crm.activities.some((a) => a.kind === 'proposal_created'));
  });

  it('creates from an existing customer account; identity outage is refused, never guessed', async () => {
    const ok = await assisted.createProposal({ ...proposalInput(null), leadId: undefined, customerAccountId: 'acct_c1', vehicle: { packageId: 'interior', tierKey: 'small' } }, deps());
    assert.equal(ok.proposal.origin.kind, 'customer');
    assert.equal(ok.proposal.customer.phone, '2015550177');
    await assert.rejects(
      assisted.createProposal({ ...proposalInput(null), leadId: undefined, customerAccountId: 'acct_c1' }, deps({ loadAccountContact: async () => { throw new Error('down'); } })),
      (e) => e.code === 'customer_lookup_unavailable' && e.status === 503,
    );
    await assert.rejects(assisted.createProposal({ ...proposalInput(null), leadId: undefined, customerAccountId: 'acct_none' }, deps()), (e) => e.code === 'customer_not_found');
  });

  it('validates package, size, add-ons, schedule and service area against the live catalog', async () => {
    const leadId = await newLead();
    const bad = async (over, code) => assert.rejects(assisted.quoteProposal({ ...proposalInput(leadId), ...over }, deps()), (e) => e.code === code, code);
    await bad({ vehicle: { packageId: 'bogus', tierKey: 'small' } }, 'invalid_package');
    await bad({ vehicle: { packageId: 'full', tierKey: 'tank' } }, 'invalid_vehicle_size');
    await bad({ vehicle: { packageId: 'full', tierKey: 'small', addonIds: ['free_detail'] } }, 'invalid_addon');
    await bad({ preferredDate: '2020-01-01' }, 'date_in_past');
    await bad({ preferredTime: '3:17 AM' }, 'invalid_time');
    await bad({ zipCode: '99999' }, 'out_of_service_area');
    await bad({ address: '' }, 'address_required');
    await bad({ vehicle: { packageId: 'full', tierKey: 'small', garageVehicleId: 'veh_other' } }, 'garage_vehicle_not_found');
    const included = assisted.proposalOptions(GATE).catalog.addons.find((a) => a.includedInPackageIds.length);
    if (included) await bad({ vehicle: { packageId: included.includedInPackageIds[0], tierKey: 'small', addonIds: [included.id] } }, 'addon_included_in_package');
  });

  it('one open proposal per lead; idempotent replay returns the same proposal without a new link', async () => {
    const leadId = await newLead();
    const first = await assisted.createProposal({ ...proposalInput(leadId), idempotencyKey: 'prop-key-0001' }, deps());
    const replay = await assisted.createProposal({ ...proposalInput(leadId), idempotencyKey: 'prop-key-0001' }, deps());
    assert.equal(replay.replayed, true);
    assert.equal(replay.acceptanceUrl, null);
    assert.equal(replay.proposal.bookingId, first.proposal.bookingId);
    await assert.rejects(assisted.createProposal(proposalInput(leadId), deps()), (e) => e.code === 'open_proposal_exists');
    const other = await newLead('2015550111');
    const concurrent = await Promise.allSettled([1, 2, 3, 4].map(() => assisted.createProposal(proposalInput(other), deps())));
    assert.equal(concurrent.filter((r) => r.status === 'fulfilled').length, 1);
    assert.ok(concurrent.filter((r) => r.status === 'rejected').every((r) => r.reason.code === 'open_proposal_exists'));
  });

  it('closed leads cannot get proposals', async () => {
    const leadId = await newLead();
    await crm.updateLead(leadId, 1, { status: 'won' });
    await assert.rejects(assisted.createProposal(proposalInput(leadId), deps()), (e) => e.code === 'lead_closed');
  });
});

describe('assisted booking: customer acceptance', () => {
  async function proposal(env = GATE) {
    const leadId = await newLead();
    const created = await assisted.createProposal(proposalInput(leadId), deps({ env }));
    return { leadId, created, token: tokenFrom(created.acceptanceUrl) };
  }

  it('the customer view shows the service and price, never contact details or internal ids', async () => {
    const { token, created } = await proposal();
    const res = await publicCall({ action: 'view', token });
    assert.equal(res.status, 200);
    assert.equal(res.headers['Cache-Control'], 'no-store');
    assert.equal(res.headers['Referrer-Policy'], 'no-referrer');
    assert.equal(res.headers['Access-Control-Allow-Origin'], undefined);
    const v = res.body.proposal;
    assert.equal(v.status, 'awaiting_acceptance');
    assert.equal(v.terms.version, TERMS_POLICY_VERSION);
    assert.equal(v.quote.totalCents, created.proposal.quote.totalCents);
    const text = JSON.stringify(res.body);
    for (const secret of [PHONE, 'sample@example.com', created.proposal.bookingId, 'lead_', 'origin', 'hashRef']) assert.ok(!text.includes(secret), secret);
  });

  it('requires explicit terms acceptance, the current terms version and the exact quote', async () => {
    const { token } = await proposal();
    const view = (await publicCall({ action: 'view', token })).body.proposal;
    assert.equal((await publicCall({ action: 'accept', token, ...accept(view, { agreeTerms: false }) })).body.error, 'terms_not_accepted');
    const old = await publicCall({ action: 'accept', token, ...accept(view, { termsVersion: '2026-09-dba-booking-request' }) });
    assert.equal(old.status, 409);
    assert.equal(old.body.error, 'terms_changed');
    assert.equal((await publicCall({ action: 'accept', token, ...accept(view, { quoteHash: 'x'.repeat(32) }) })).body.error, 'quote_mismatch');
    assert.equal(bookings._data.size, 0);
  });

  it('acceptance creates one pending-review booking with attribution and acceptance evidence', async () => {
    const { token, leadId, created } = await proposal();
    const view = (await publicCall({ action: 'view', token })).body.proposal;
    const res = await publicCall({ action: 'accept', token, ...accept(view) });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(res.body.proposal.status, 'accepted');
    assert.equal(res.body.alreadyAccepted, false);
    const b = await bookings.get(created.proposal.bookingId, { type: 'json' });
    assert.equal(b.appointmentStatus, 'pending_review'); // owner confirms manually, as today
    assert.equal(b.adminCreated, true);
    assert.equal(b.bookingChannel, 'crm_assisted');
    assert.equal(b.policyVersion, TERMS_POLICY_VERSION);
    assert.equal(b.acceptedBookingPolicy, true);
    assert.equal(Math.round(b.totalPrice * 100), view.quote.totalCents);
    assert.equal(b.eventLog[0].action, 'crm_assisted_booking_accepted');
    assert.equal(b.eventLog[0].by, 'customer');
    const ab = b.assistedBooking;
    assert.equal(ab.leadId, leadId);
    assert.equal(ab.leadSource, 'phone');
    assert.equal(ab.acceptance.termsVersion, TERMS_POLICY_VERSION);
    assert.equal(ab.acceptance.quoteHash, view.quoteHash);
    assert.equal(ab.acceptance.method, 'secure_link_checkbox');
    assert.match(ab.acceptance.ipHash, /^[0-9a-f]{16}$/);
    assert.ok(!JSON.stringify(ab).includes('203.0.113.9'));
    assert.ok(!JSON.stringify(ab).includes('TestAgent'));
    const lead = await crm.getLead(leadId);
    assert.equal(lead.crm.status, 'won');
    assert.ok(lead.crm.activities.some((a) => a.kind === 'proposal_accepted' && a.actor === 'customer'));
    assert.ok(opsAudit.some((e) => e.action === 'crm_assisted_booking_accepted' && e.actorType === 'customer'));
    const owner = await assisted.listProposals({}, deps());
    assert.equal(owner.proposals[0].acceptance.termsVersion, TERMS_POLICY_VERSION);
  });

  it('replaying an accepted link returns the existing result; it never books twice', async () => {
    const { token, created } = await proposal();
    const view = (await publicCall({ action: 'view', token })).body.proposal;
    await publicCall({ action: 'accept', token, ...accept(view) });
    const again = await publicCall({ action: 'accept', token, ...accept(view) });
    assert.equal(again.status, 200);
    assert.equal(again.body.alreadyAccepted, true);
    assert.equal([...bookings._data.keys()].length, 1);
    const tokenRec = [...tokenStore.map.values()].map((v) => JSON.parse(v.body)).find((r) => r.purpose === 'crm_booking_proposal' && r.bookingId === created.proposal.bookingId);
    assert.ok(tokenRec.consumedAt, 'single use');
  });

  it('concurrent acceptances create exactly one booking', async () => {
    const { token } = await proposal();
    const view = (await publicCall({ action: 'view', token })).body.proposal;
    let creates = 0;
    const counting = { ...Mutations, createAdminAppointment: async (...a) => { const r = await Mutations.createAdminAppointment(...a); if (r.ok) creates += 1; return r; } };
    const d = deps({ mutations: counting });
    const results = await Promise.allSettled(Array.from({ length: 6 }, () => assisted.acceptProposal(token, accept(view), {}, d)));
    assert.equal(creates, 1);
    assert.equal(bookings._data.size, 1);
    for (const r of results) {
      if (r.status === 'rejected') assert.ok(['acceptance_in_progress'].includes(r.reason.code), r.reason.code);
      else assert.equal(r.value.proposal.status, 'accepted');
    }
  });

  it('an ambiguous write (booking stored, call failed) is recognized, not booked again', async () => {
    const { token, created } = await proposal();
    const view = (await publicCall({ action: 'view', token })).body.proposal;
    const dying = { ...Mutations, createAdminAppointment: async (...a) => { await Mutations.createAdminAppointment(...a); throw new Error('lambda timeout'); } };
    const res = await assisted.acceptProposal(token, accept(view), {}, deps({ mutations: dying }));
    assert.equal(res.proposal.status, 'accepted');
    assert.equal(bookings._data.size, 1);
    assert.ok((await bookings.get(created.proposal.bookingId, { type: 'json' })).assistedBooking);
  });

  it('a crash mid-acceptance: in-flight is respected, a stale attempt is finalized or retried once', async () => {
    const { token, created } = await proposal();
    const view = (await publicCall({ action: 'view', token })).body.proposal;
    const key = `crm/proposal/${created.proposal.bookingId}`;
    const stuck = async (at) => {
      const cur = await leads.get(key);
      await leads.setJSON(key, { ...cur, status: 'accepting', acceptAttempt: { id: 'dead', at: new Date(at).toISOString() } });
    };
    await stuck(Date.now());
    await assert.rejects(assisted.acceptProposal(token, accept(view), {}, deps()), (e) => e.code === 'acceptance_in_progress');
    await stuck(Date.now() - 10 * 60 * 1000); // stale, nothing booked → retried
    const res = await assisted.acceptProposal(token, accept(view), {}, deps());
    assert.equal(res.proposal.status, 'accepted');
    assert.equal(bookings._data.size, 1);
    // Booking stored but proposal stuck: finalized, never a second booking.
    await stuck(Date.now());
    const again = await assisted.acceptProposal(token, accept(view), {}, deps());
    assert.equal(again.alreadyAccepted, true);
    assert.equal(bookings._data.size, 1);
  });

  it('a price change between proposal and acceptance books nothing and closes the offer', async () => {
    const { token, leadId, created } = await proposal();
    const view = (await publicCall({ action: 'view', token })).body.proposal;
    const repriced = { ...Mutations, createAdminAppointment: (store, body, opts) => Mutations.createAdminAppointment(store, { ...body, zipCode: '08540' }, opts) };
    await assert.rejects(assisted.acceptProposal(token, accept(view), {}, deps({ mutations: repriced })), (e) => e.code === 'price_changed');
    assert.equal(bookings._data.size, 0);
    const owner = (await assisted.listProposals({}, deps())).proposals.find((p) => p.bookingId === created.proposal.bookingId);
    assert.equal(owner.status, 'price_changed');
    assert.ok((await crm.getLead(leadId)).crm.activities.some((a) => a.kind === 'proposal_unavailable'));
    const after = await publicCall({ action: 'accept', token, ...accept(view) });
    assert.equal(after.status, 410);
    assert.equal(after.body.error, 'proposal_price_changed');
    assert.equal((await publicCall({ action: 'view', token })).body.proposal.status, 'price_changed');
  });

  it('expired proposals cannot be accepted; the link, claim and lead are updated', async () => {
    const { token, leadId, created } = await proposal();
    const view = (await publicCall({ action: 'view', token })).body.proposal;
    clock += 25 * 3600 * 1000;
    proposalFn.__setProposalDependenciesForTests({ deps: deps(), rateLimit: async () => ({ blocked: false }) });
    const res = await publicCall({ action: 'accept', token, ...accept(view) });
    assert.equal(res.status, 410);
    assert.equal(res.body.error, 'proposal_expired');
    assert.equal(bookings._data.size, 0);
    assert.equal((await publicCall({ action: 'view', token })).body.proposal.status, 'expired');
    assert.ok((await crm.getLead(leadId)).crm.activities.some((a) => a.kind === 'proposal_expired'));
    // The lead can get a new proposal now.
    const next = await assisted.createProposal(proposalInput(leadId), deps());
    assert.notEqual(next.proposal.bookingId, created.proposal.bookingId);
  });

  it('owner cancel and link reissue: the old link stops working, expiry is never extended', async () => {
    const { token, created } = await proposal();
    const b = created.proposal.bookingId;
    await assert.rejects(assisted.reissueLink(b, 99, deps()), (e) => e.code === 'version_conflict');
    const re = await assisted.reissueLink(b, created.proposal.version, deps());
    assert.equal(re.proposal.expiresAt, created.proposal.expiresAt);
    assert.equal((await publicCall({ action: 'view', token })).body.error, 'invalid_link');
    const fresh = tokenFrom(re.acceptanceUrl);
    assert.equal((await publicCall({ action: 'view', token: fresh })).status, 200);
    const cancelled = await assisted.cancelProposal(b, re.proposal.version, deps());
    assert.equal(cancelled.proposal.status, 'cancelled');
    const view = await publicCall({ action: 'view', token: fresh });
    assert.equal(view.body.proposal.status, 'cancelled'); // the customer sees why
    const late = await publicCall({ action: 'accept', token: fresh, ...accept(view.body.proposal) });
    assert.equal(late.status, 410);
    assert.equal(late.body.error, 'proposal_cancelled');
    await assert.rejects(assisted.cancelProposal(b, cancelled.proposal.version, deps()), (e) => e.code === 'proposal_not_open');
  });

  it('invalid, foreign-purpose and malformed tokens reveal nothing', async () => {
    await proposal();
    const appt = await Tokens.createAppointmentAccessToken({ bookingId: 'CD1-OTHER-0001', purpose: Tokens.PURPOSE_APPOINTMENT_ACCESS });
    for (const t of ['', 'nope', 'aat_' + 'x'.repeat(40), appt.token]) {
      const r = await publicCall({ action: 'view', token: t });
      assert.equal(r.status, 404, t);
      assert.equal(r.body.error, 'invalid_link');
    }
  });
});

describe('assisted booking: temporary capacity (atomic mode)', () => {
  const otherAdmin = (time = '10:00 AM') => ({
    firstName: 'Other', phone: '2015550188', zipCode: '07601', vehicleCategory: 'cars', packageId: 'interior',
    vehicles: [{ cat: 'cars', pkgId: 'interior', tierKey: 'small' }], preferredDate: DATE, preferredTime: time,
  });
  const draftKeys = (id) => [...index.data.keys()].map(SlotIndex.parseSlotIndexKey).filter((e) => e && e.bookingId === id && e.state === SlotIndex.STATE_DRAFT);
  const bookedKeys = (id) => [...index.data.keys()].map(SlotIndex.parseSlotIndexKey).filter((e) => e && e.bookingId === id && e.state === SlotIndex.STATE_BOOKED);

  it('a proposal holds its window until it expires; other bookings cannot take it meanwhile', async () => {
    const leadId = await newLead();
    const created = await assisted.createProposal(proposalInput(leadId), deps({ env: ATOMIC }));
    assert.equal(created.proposal.capacity.held, true);
    const held = draftKeys(created.proposal.bookingId);
    assert.ok(held.length >= 1);
    assert.equal(held[0].expiresAtMs, Date.parse(created.proposal.expiresAt));
    const blocked = await Mutations.createAdminAppointment(bookings, otherAdmin(), { env: ATOMIC });
    assert.equal(blocked.ok, false);
    assert.equal(blocked.statusCode, 409);
    // After expiry the hold no longer counts (key expiry), with no cleanup needed.
    const later = await SlotIndex.readSlotHolds(DATE, '10:00 AM', { nowMs: Date.parse(created.proposal.expiresAt) + 1 });
    assert.equal(later.length, 0);
  });

  it('acceptance turns its own hold into the booking reservation (no double count, no bypass)', async () => {
    const leadId = await newLead();
    const created = await assisted.createProposal(proposalInput(leadId), deps({ env: ATOMIC }));
    const token = tokenFrom(created.acceptanceUrl);
    const view = (await assisted.viewProposal(token, deps({ env: ATOMIC }))).proposal;
    const res = await assisted.acceptProposal(token, accept(view), {}, deps({ env: ATOMIC }));
    assert.equal(res.proposal.status, 'accepted');
    const id = created.proposal.bookingId;
    assert.equal(draftKeys(id).length, 0);
    assert.ok(bookedKeys(id).length >= 1);
  });

  it('a window taken before the proposal is refused; capacity lost before acceptance books nothing', async () => {
    const taken = await Mutations.createAdminAppointment(bookings, otherAdmin(), { env: ATOMIC });
    assert.equal(taken.ok, true);
    const leadId = await newLead();
    await assert.rejects(assisted.createProposal(proposalInput(leadId), deps({ env: ATOMIC })), (e) => e.code === 'slot_unavailable' && e.status === 409);

    // Hold expires (simulated: keys removed), someone else books, then the customer accepts.
    const lead2 = await newLead('2015550133');
    const created = await assisted.createProposal(proposalInput(lead2, { preferredTime: '12:00 PM', vehicle: { packageId: 'interior', tierKey: 'small' } }), deps({ env: ATOMIC }));
    for (const e of draftKeys(created.proposal.bookingId)) index.data.delete(e.key);
    assert.equal((await Mutations.createAdminAppointment(bookings, otherAdmin('12:00 PM'), { env: ATOMIC })).ok, true);
    const token = tokenFrom(created.acceptanceUrl);
    const view = (await assisted.viewProposal(token, deps({ env: ATOMIC }))).proposal;
    const before = bookings._data.size;
    await assert.rejects(assisted.acceptProposal(token, accept(view), {}, deps({ env: ATOMIC })), (e) => e.code === 'slot_unavailable');
    assert.equal(bookings._data.size, before);
    const owner = (await assisted.listProposals({}, deps({ env: ATOMIC }))).proposals.find((p) => p.bookingId === created.proposal.bookingId);
    assert.equal(owner.status, 'slot_unavailable');
  });

  it('cancel and expiry release the hold immediately; release never touches booked keys', async () => {
    const leadId = await newLead();
    const created = await assisted.createProposal(proposalInput(leadId), deps({ env: ATOMIC }));
    const id = created.proposal.bookingId;
    await assisted.cancelProposal(id, created.proposal.version, deps({ env: ATOMIC }));
    assert.equal(draftKeys(id).length, 0);
    assert.equal((await Mutations.createAdminAppointment(bookings, otherAdmin(), { env: ATOMIC })).ok, true);

    const lead2 = await newLead('2015550134');
    const c2 = await assisted.createProposal(proposalInput(lead2, { preferredTime: '2:00 PM' }), deps({ env: ATOMIC }));
    const t2 = tokenFrom(c2.acceptanceUrl);
    const v2 = (await assisted.viewProposal(t2, deps({ env: ATOMIC }))).proposal;
    await assisted.acceptProposal(t2, accept(v2), {}, deps({ env: ATOMIC }));
    const r = await CC.releaseProposalHold({ id: c2.proposal.bookingId, preferredDate: DATE, preferredTime: '2:00 PM' }, { env: ATOMIC });
    assert.equal(r.released, 0);
    assert.ok(bookedKeys(c2.proposal.bookingId).length >= 1);

    const lead3 = await newLead('2015550135');
    const c3 = await assisted.createProposal(proposalInput(lead3, { preferredTime: '8:00 AM' }), deps({ env: ATOMIC }));
    clock += 25 * 3600 * 1000;
    await assisted.listProposals({}, deps({ env: ATOMIC })); // owner view expires due proposals
    assert.equal(draftKeys(c3.proposal.bookingId).length, 0);
  });

  it('capacity mode off: nothing is held and acceptance follows the administrative path unchanged', async () => {
    const leadId = await newLead();
    const created = await assisted.createProposal(proposalInput(leadId), deps());
    assert.equal(created.proposal.capacity.held, false);
    assert.equal(index.data.size, 0);
  });
});

describe('assisted booking: endpoints, privacy and scope', () => {
  it('owner endpoints require the admin session and report proposals', async () => {
    const leadId = await newLead();
    const unauth = await adminCrm.handler({ httpMethod: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action: 'create_proposal', ...proposalInput(leadId) }) });
    assert.equal(unauth.statusCode, 401);
    const created = await adminCall('POST', { body: { action: 'create_proposal', ...proposalInput(leadId) } });
    assert.equal(created.status, 201);
    const list = await adminCall('GET', { query: { view: 'proposals' } });
    assert.equal(list.body.proposals.length, 1);
    assert.equal(list.body.options.validity.approved, false);
    const opts = await adminCall('GET', { query: { view: 'proposal_options' } });
    assert.equal(opts.body.enabled, true);
    assert.ok(opts.body.catalog.packages.some((p) => p.id === 'full'));
    const quote = await adminCall('POST', { body: { action: 'quote_proposal', ...proposalInput(leadId) } });
    assert.equal(quote.body.quote.totalCents, created.body.proposal.quote.totalCents);
  });

  it('the public endpoint is POST/JSON only, rate limited and maps internal errors to generic codes', async () => {
    assert.equal((await publicCall(undefined, { method: 'GET' })).status, 405);
    const notJson = await proposalFn.handler({ httpMethod: 'POST', headers: { 'content-type': 'text/plain' }, body: 'x' });
    assert.equal(notJson.statusCode, 415);
    proposalFn.__setProposalDependenciesForTests({ deps: deps(), rateLimit: async () => ({ blocked: true, response: { statusCode: 429, headers: {}, body: '{"ok":false,"error":"rate_limited"}' } }) });
    assert.equal((await publicCall({ action: 'view', token: 'aat_x' })).status, 429);
  });

  it('never logs contact details or tokens', async () => {
    const lines = [];
    const orig = { warn: console.warn, error: console.error, log: console.log };
    for (const k of Object.keys(orig)) console[k] = (...a) => lines.push(a.map((x) => (typeof x === 'string' ? x : JSON.stringify(x))).join(' '));
    let token;
    try {
      const leadId = await newLead();
      const created = await assisted.createProposal(proposalInput(leadId), deps());
      token = tokenFrom(created.acceptanceUrl);
      const view = (await assisted.viewProposal(token, deps())).proposal;
      await assisted.acceptProposal(token, accept(view), { ip: '203.0.113.9' }, deps());
    } finally { Object.assign(console, orig); }
    const text = lines.join('\n');
    for (const s of [PHONE, 'Sample Caller', '10 Sample Street', token, '203.0.113.9']) assert.ok(!text.includes(s), s);
  });

  it('no migrations, external CRM, new messaging provider or parallel booking store', () => {
    const files = ['netlify/lib/crm-assisted-booking.js', 'netlify/functions/crm-proposal.js', 'netlify/functions/admin-crm.js'];
    for (const f of files) {
      const src = fs.readFileSync(path.join(ROOT, f), 'utf8').toLowerCase();
      // Messaging only through the existing notification modules (no provider here).
      for (const bad of ['hubspot', 'new prismaclient', 'fetch(', 'axios', 'twilio', 'api.resend.com', 'nodemailer', 'sendgrid', 'mailgun']) {
        assert.ok(!src.includes(bad), `${f}: ${bad}`);
      }
    }
    const src = fs.readFileSync(path.join(ROOT, 'netlify/lib/crm-assisted-booking.js'), 'utf8');
    assert.ok(!/blobsStore\('cd1-(?!bookings)/.test(src), 'only the existing booking store');
    assert.deepEqual(fs.readdirSync(path.join(ROOT, 'prisma/migrations')).filter((d) => /crm|proposal/i.test(d)), []);
  });
});

/* ------------------------------------------ integration corrections */

const DE = require('../netlify/lib/duration-enforcement');
const sweepFn = require('../netlify/functions/request-expiry-sweep');
const readStored = async (id) => JSON.parse(leads.map.get(`crm/proposal/${id}`).body);
const storedBooking = async (id) => bookings.get(id, { type: 'json' });
const queueKeys = (prefix) => [...leads.map.keys()].filter((k) => k.startsWith(prefix));

describe('integration: proposal validity design (configurable, never approved)', () => {
  it('business-zone appointment start is exact across daylight saving time', () => {
    assert.equal(assisted.appointmentStartMs('2026-07-15', '10:00 AM'), Date.parse('2026-07-15T14:00:00Z'));
    assert.equal(assisted.appointmentStartMs('2026-12-15', '10:00 AM'), Date.parse('2026-12-15T15:00:00Z'));
    assert.equal(assisted.appointmentStartMs('2026-12-15', '2:00 PM'), Date.parse('2026-12-15T19:00:00Z'));
  });

  it('a proposal never outlives its appointment: capped at start minus the lead, refused when too close', () => {
    const start = assisted.appointmentStartMs(DATE, '10:00 AM');
    const body = { preferredDate: DATE, preferredTime: '10:00 AM' };
    const far = assisted.proposalExpiry(body, start - 72 * 3600e3, {});
    assert.equal(far.expiresAtMs, start - 48 * 3600e3);
    assert.equal(far.validity.capped, false);
    const near = assisted.proposalExpiry(body, start - 10 * 3600e3, {});
    assert.equal(near.expiresAtMs, start - 2 * 3600e3);
    assert.equal(near.validity.capped, true);
    assert.equal(near.validity.approved, false);
    assert.equal(assisted.proposalExpiry(body, start - 10 * 3600e3, { CD1_CRM_PROPOSAL_MIN_LEAD_HOURS: '0' }).expiresAtMs, start);
    assert.throws(() => assisted.proposalExpiry(body, start - 2 * 3600e3 - 10 * 60e3, {}), (e) => e.code === 'appointment_too_soon');
  });

  it('link, hold and proposal end at the same capped instant', async () => {
    const start = assisted.appointmentStartMs(DATE, '10:00 AM');
    clock = start - 6 * 3600e3;
    const leadId = await newLead();
    const realBefore = Date.now();
    const created = await assisted.createProposal(proposalInput(leadId), deps({ env: ATOMIC }));
    const expiresAt = Date.parse(created.proposal.expiresAt);
    assert.equal(expiresAt, start - 2 * 3600e3);
    const keys = [...index.data.keys()].map(SlotIndex.parseSlotIndexKey).filter((e) => e && e.bookingId === created.proposal.bookingId);
    assert.ok(keys.length && keys.every((e) => e.expiresAtMs === expiresAt), JSON.stringify({ keys, expiresAt, cap: created.proposal.capacity }));
    const stored = await readStored(created.proposal.bookingId);
    // The token library runs on the real clock: its TTL equals the remaining validity.
    assert.ok(Math.abs((Date.parse(stored.token.expiresAt) - realBefore) - (expiresAt - clock)) < 5000);
    assert.equal(created.proposal.validity.approved, false);
  });
});

describe('integration: scheduled expiry (nobody opens the CRM or the link)', () => {
  it('the sweep closes an expired proposal, releases its keys, claim and lead', async () => {
    const leadId = await newLead();
    const created = await assisted.createProposal(proposalInput(leadId), deps({ env: ATOMIC }));
    const id = created.proposal.bookingId;
    assert.deepEqual(queueKeys('crm/proposal-active/'), [`crm/proposal-active/${id}`]);
    clock = Date.parse(created.proposal.expiresAt) + 1;
    const out = await assisted.sweepProposals({}, deps({ env: ATOMIC }));
    assert.equal(out.expired, 1);
    assert.equal((await readStored(id)).status, 'expired');
    assert.equal([...index.data.keys()].filter((k) => k.includes(id)).length, 0, 'draft keys deleted');
    assert.deepEqual(queueKeys('crm/proposal-active/'), []);
    const lead = await crm.getLead(leadId);
    assert.ok(lead.crm.activities.some((a) => a.kind === 'proposal_expired'));
    // The open-proposal claim is free: a new proposal for the same lead works.
    const again = await assisted.createProposal(proposalInput(leadId), deps({ env: ATOMIC }));
    assert.equal(again.proposal.status, 'awaiting_acceptance');
    // The customer opening the old link later sees "expired", not a dead link.
    const view = await assisted.viewProposal(tokenFrom(created.acceptanceUrl), deps({ env: ATOMIC }));
    assert.equal(view.proposal.status, 'expired');
  });

  it('open proposals are left alone; the gate off reads nothing', async () => {
    const leadId = await newLead();
    const created = await assisted.createProposal(proposalInput(leadId), deps());
    const out = await assisted.sweepProposals({}, deps());
    assert.equal(out.expired, 0);
    assert.equal((await readStored(created.proposal.bookingId)).status, 'awaiting_acceptance');
    const reads = [];
    const spy = { ...leads, list: (...a) => { reads.push(a); return leads.list(...a); } };
    crm.__setCrmStoresForTests({ leads: spy, audit });
    assert.deepEqual(await assisted.sweepProposals({}, deps({ env: {} })), { ok: true, skipped: 'off' });
    assert.equal(reads.length, 0);
  });

  it('runs on the existing request-expiry schedule, independent of CD1_REQUEST_EXPIRY', async () => {
    const savedExpiry = process.env.CD1_REQUEST_EXPIRY;
    delete process.env.CD1_REQUEST_EXPIRY;
    try {
      const leadId = await newLead();
      const past = Date.now() - 30 * 3600e3;
      const created = await assisted.createProposal(proposalInput(leadId), deps({ now: () => past }));
      const res = await sweepFn.handler({});
      assert.equal(res.statusCode, 200);
      const body = JSON.parse(res.body);
      assert.equal(body.requests.skipped, 'off');
      assert.equal(body.proposals.expired, 1);
      assert.equal((await readStored(created.proposal.bookingId)).status, 'expired');
      delete process.env.CD1_CRM_ASSISTED_BOOKING;
      assert.equal(JSON.parse((await sweepFn.handler({})).body).skipped, 'off');
    } finally {
      if (savedExpiry !== undefined) process.env.CD1_REQUEST_EXPIRY = savedExpiry;
    }
  });

  it('a crash after the booking write is finalized by the sweep; a stale attempt without booking reopens or expires', async () => {
    const leadId = await newLead();
    const created = await assisted.createProposal(proposalInput(leadId), deps({ env: ATOMIC }));
    const id = created.proposal.bookingId;
    const p = await readStored(id);
    // Simulated process death: proposal left "accepting", booking already written.
    const w = await Mutations.createAdminAppointment(bookings, p.bookingBody, { id, env: ATOMIC, annotate: { assistedBooking: { proposalBookingId: id } } });
    assert.equal(w.ok, true);
    leads.map.set(`crm/proposal/${id}`, { body: JSON.stringify({ ...p, status: 'accepting', acceptAttempt: { id: 'x', at: new Date(clock).toISOString() }, version: p.version + 1 }), etag: '"crash"' });
    const out = await assisted.sweepProposals({}, deps({ env: ATOMIC }));
    assert.equal(out.settled, 1);
    assert.equal((await readStored(id)).status, 'accepted');
    assert.equal((await crm.getLead(leadId)).crm.status, 'won');
    assert.equal([...bookings._data.keys()].filter((k) => k === id).length, 1);

    const lead2 = await newLead('2015550133');
    const c2 = await assisted.createProposal(proposalInput(lead2, { preferredTime: '12:00 PM', vehicle: { packageId: 'interior', tierKey: 'small' } }), deps({ env: ATOMIC }));
    const p2 = await readStored(c2.proposal.bookingId);
    leads.map.set(`crm/proposal/${p2.bookingId}`, { body: JSON.stringify({ ...p2, status: 'accepting', acceptAttempt: { id: 'y', at: new Date(clock).toISOString() }, version: p2.version + 1 }), etag: '"stuck"' });
    assert.equal((await assisted.sweepProposals({}, deps({ env: ATOMIC }))).settled, 0, 'a recent attempt is left to finish');
    clock += 3 * 60e3;
    await assisted.sweepProposals({}, deps({ env: ATOMIC }));
    assert.equal((await readStored(p2.bookingId)).status, 'awaiting_acceptance');
    clock = Date.parse(p2.expiresAt) + 1;
    await assisted.sweepProposals({}, deps({ env: ATOMIC }));
    assert.equal((await readStored(p2.bookingId)).status, 'expired');
    assert.equal(await storedBooking(p2.bookingId), null);
  });
});

describe('integration: CustomerAccount association (validated identity)', () => {
  const fromAccount = (over = {}) => ({ ...proposalInput(null), leadId: undefined, customerAccountId: 'acct_c1', vehicle: { packageId: 'interior', tierKey: 'small' }, ...over });
  const acceptAll = async (created, d) => {
    const token = tokenFrom(created.acceptanceUrl);
    const view = (await assisted.viewProposal(token, d)).proposal;
    return assisted.acceptProposal(token, accept(view), {}, d);
  };

  it('links the accepted booking through the existing aggregate and Postgres mechanisms', async () => {
    const created = await assisted.createProposal(fromAccount(), deps());
    await acceptAll(created, deps());
    const id = created.proposal.bookingId;
    const b = await storedBooking(id);
    assert.equal(b.customerAccountId, 'acct_c1');
    assert.ok(b.customerAccountLinkedAt);
    assert.ok((b.eventLog || []).some((e) => e.action === 'customer_account.booking_linked'));
    assert.deepEqual(pgLinks, [{ bookingId: id, customerAccountId: 'acct_c1', actor: 'system:crm-assisted-booking' }]);
    const stored = await readStored(id);
    assert.equal(stored.accountLink.status, 'linked');
    assert.deepEqual(queueKeys('crm/proposal-link/'), []);
    const owner = (await assisted.listProposals({}, deps())).proposals.find((p) => p.bookingId === id);
    assert.deepEqual(owner.accountLink, { status: 'linked', reason: null });
  });

  it('identity outage never blocks acceptance: the link is retried by the sweep', async () => {
    const created = await assisted.createProposal(fromAccount(), deps());
    const down = deps({ loadAccountContact: async () => { throw new Error('down'); } });
    await acceptAll(created, down);
    const id = created.proposal.bookingId;
    assert.equal((await storedBooking(id)).customerAccountId == null, true);
    assert.equal((await readStored(id)).accountLink.status, 'pending');
    assert.deepEqual(queueKeys('crm/proposal-link/'), [`crm/proposal-link/${id}`]);
    const out = await assisted.sweepProposals({}, deps());
    assert.equal(out.linked, 1);
    assert.equal((await storedBooking(id)).customerAccountId, 'acct_c1');
    assert.deepEqual(queueKeys('crm/proposal-link/'), []);
  });

  it('never links on changed contact, an inactive account, or a booking owned by another account', async () => {
    const created = await assisted.createProposal(fromAccount(), deps());
    const moved = deps({ loadAccountContact: async (id) => ({ id, status: 'active', phone: '2015550199', email: 'other@example.com' }) });
    await acceptAll(created, moved);
    const id = created.proposal.bookingId;
    assert.deepEqual((await readStored(id)).accountLink.status, 'skipped');
    assert.equal((await readStored(id)).accountLink.reason, 'contact_mismatch');
    assert.equal((await storedBooking(id)).customerAccountId == null, true);
    assert.equal(pgLinks.length, 0);

    const c2 = await assisted.createProposal(fromAccount({ preferredTime: '12:00 PM' }), deps());
    await acceptAll(c2, deps({ loadAccountContact: async () => { throw new Error('down'); } }));
    const b2 = await storedBooking(c2.proposal.bookingId);
    await bookings.setJSON(c2.proposal.bookingId, { ...b2, customerAccountId: 'acct_other' });
    await assisted.sweepProposals({}, deps());
    assert.equal((await readStored(c2.proposal.bookingId)).accountLink.reason, 'booking_owned_by_other_account');
    assert.equal((await storedBooking(c2.proposal.bookingId)).customerAccountId, 'acct_other', 'never reassigned');

    const c3 = await assisted.createProposal(fromAccount({ preferredTime: '2:00 PM' }), deps());
    await acceptAll(c3, deps({ loadAccountContact: async (id) => ({ id, status: 'disabled', phone: '2015550177' }) }));
    assert.equal((await readStored(c3.proposal.bookingId)).accountLink.reason, 'account_not_linkable');
  });

  it('M6 F4 retains a pending CRM link beyond the legacy cutoff', async () => {
    const env = { ...ATOMIC, CD1_CONFLICT_SAFE_ACCOUNT_LINK: 'true' };
    const created = await assisted.createProposal(fromAccount(), deps({ env }));
    const down = deps({ env, loadAccountContact: async () => { throw new Error('identity unavailable'); } });
    await acceptAll(created, down);
    const id = created.proposal.bookingId;
    for (let i = 0; i < 22; i++) await assisted.sweepProposals({}, down);
    assert.equal((await readStored(id)).accountLink.status, 'pending');
    assert.ok((await readStored(id)).accountLink.attempts > 20);
    assert.deepEqual(queueKeys('crm/proposal-link/'), ['crm/proposal-link/' + id]);
  });

  it('retries are bounded; a lead without a linked account queues nothing', async () => {
    const created = await assisted.createProposal(fromAccount(), deps());
    const down = deps({ loadAccountContact: async () => { throw new Error('down'); } });
    await acceptAll(created, down);
    for (let i = 0; i < 25; i += 1) await assisted.sweepProposals({}, down);
    const stored = await readStored(created.proposal.bookingId);
    assert.equal(stored.accountLink.status, 'failed');
    assert.deepEqual(queueKeys('crm/proposal-link/'), []);

    const leadId = await newLead('2015550133');
    const c2 = await assisted.createProposal(proposalInput(leadId, { preferredTime: '12:00 PM' }), deps());
    await acceptAll(c2, deps());
    assert.equal((await readStored(c2.proposal.bookingId)).accountLink, undefined);
    assert.deepEqual(queueKeys('crm/proposal-link/'), []);
  });

  it('the Postgres identity loader reports outages as unavailable and hides inactive accounts', async () => {
    const row = { id: 'acct_p', status: 'active', profile: { firstName: 'Sample', lastName: 'Person', normalizedPhone: '2015550166', normalizedEmail: 'p@example.com' }, addresses: [{ postalCode: '07601' }] };
    const prisma = (impl) => ({ customerAccount: { findUnique: impl } });
    assert.deepEqual(await assisted.loadAccountIdentityWithPrisma('acct_p', { prisma: prisma(async () => row) }),
      { id: 'acct_p', status: 'active', firstName: 'Sample', lastName: 'Person', phone: '2015550166', email: 'p@example.com', zip: '07601' });
    assert.equal(await assisted.loadAccountIdentityWithPrisma('acct_x', { prisma: prisma(async () => null) }), null);
    await assert.rejects(assisted.loadAccountIdentityWithPrisma('acct_p', { prisma: prisma(async () => { throw new Error('pg down'); }) }));
    // Default dependency in the owner endpoint, with identity unreachable
    // (pinned here, whatever database the test environment has): 503, never "not found".
    const PrismaLib = require('../netlify/lib/prisma');
    const realTry = PrismaLib.tryGetPrisma;
    PrismaLib.tryGetPrisma = () => null;
    try {
      const { loadAccountContact, ...rest } = deps();
      adminCrm.__setCrmDependenciesForTests({ findAccounts: async () => [], assistedDeps: rest });
      const res = await adminCall('POST', { body: { action: 'create_proposal', ...fromAccount() } });
      assert.equal(res.status, 503);
      assert.equal(res.body.error, 'customer_lookup_unavailable');
      PrismaLib.tryGetPrisma = () => ({ customerAccount: { findUnique: async () => { throw new Error('pg down'); } } });
      const res2 = await adminCall('POST', { body: { action: 'create_proposal', ...fromAccount() } });
      assert.equal(res2.status, 503);
    } finally {
      PrismaLib.tryGetPrisma = realTry;
    }
    await assert.rejects(assisted.createProposal(fromAccount(), deps({ loadAccountContact: async (id) => ({ id, status: 'merged', phone: '2015550177' }) })), (e) => e.code === 'customer_not_found');
  });
});

describe('integration: production capacity gates (atomic + duration enforcement)', () => {
  const ENF = { ...ATOMIC, CD1_CONFIRMED_CAPACITY_ENFORCEMENT: 'true', CD1_DURATION_ENFORCEMENT: 'enforce' };
  const doc = {
    version: 1,
    approved: {
      approvalVersion: 1,
      packages: { full: { small: 150, suv2: 180 }, interior: { small: 90 } },
      addons: { pethair: { mode: 'flat', minutes: 30, parallel: false, manualReview: false } },
      capacity: {
        simultaneousTeams: 1, teamsByWeekday: {}, workdayStart: '08:00', workdayEnd: '17:00', prepCleanupMinutes: 15, travelBufferMinutes: 30,
        multiVehicle: 'sequential', parallelAddons: 'per_addon', maxDailyJobs: null, maxDailyServiceMinutes: null,
        bookingAdjustmentAllowed: true, bookingAdjustmentMaxIncreaseMinutes: 240, bookingAdjustmentMaxDecreaseMinutes: 30,
      },
    },
  };
  beforeEach(() => { DE.setDurationDocumentLoader(async () => ({ ok: true, doc })); DE.resetDurationContextCache(); });
  afterEach(() => { DE.setDurationDocumentLoader(null); DE.resetDurationContextCache(); });
  const cells = (id, state) => [...index.data.keys()].map(SlotIndex.parseSlotIndexKey)
    .filter((e) => e && e.bookingId === id && e.state === state).map((e) => `${e.slotDate} ${e.slotTime}`).sort();

  it('the hold covers the duration-planned span acceptance will reserve; nothing can slip in between', async () => {
    const leadId = await newLead();
    const created = await assisted.createProposal(proposalInput(leadId), deps({ env: ENF }));
    const id = created.proposal.bookingId;
    const held = cells(id, SlotIndex.STATE_DRAFT);
    assert.ok(held.length > 1, `planned span held (${held.join(', ')})`);
    assert.equal(created.proposal.capacity.planned, true);
    // A booking in the second cell of the span is refused while the proposal holds it.
    const second = held[1].split(' ').slice(1).join(' ');
    const other = await Mutations.createAdminAppointment(bookings, {
      firstName: 'Other', phone: '2015550188', zipCode: '07601', vehicleCategory: 'cars', packageId: 'interior',
      vehicles: [{ cat: 'cars', pkgId: 'interior', tierKey: 'small' }], preferredDate: DATE, preferredTime: second,
    }, { env: ENF });
    assert.equal(other.ok, false);
    const token = tokenFrom(created.acceptanceUrl);
    const view = (await assisted.viewProposal(token, deps({ env: ENF }))).proposal;
    await assisted.acceptProposal(token, accept(view), {}, deps({ env: ENF }));
    assert.deepEqual(cells(id, SlotIndex.STATE_BOOKED), held, 'acceptance converts exactly the held span');
    assert.deepEqual(cells(id, SlotIndex.STATE_DRAFT), []);
    const b = await storedBooking(id);
    assert.ok(b.durationSnapshot, 'booking carries the enforced duration snapshot');
    assert.equal(b.appointmentStatus, 'pending_review');
  });
});

/* ------------------------------------------- direct assisted booking */
// The owner books for a customer who authorized it by phone/SMS/in person.
// Delivery is mocked at the provider edge (Resend fetch, SMS outbox rows);
// the notification ledger, claims, templates and consent checks are the real
// modules. Synthetic data only; nothing leaves the process.

const Notify = require('../netlify/lib/booking-transactional-notifications');
const BookingConfirm = require('../netlify/lib/booking-confirm');
const Suppression = require('../netlify/lib/sms-suppression');

const SMS_ENV = {
  TWILIO_OUTBOX_ENABLED: 'true', TWILIO_ENABLED: 'true', CUSTOMER_TRANSACTIONAL_SMS_ENABLED: 'true',
  CONTEXT: 'production', BRANCH: 'master', URL: 'https://cardetail1.com',
};

function fakePrisma({ consent = 'granted', verifiedPhone = '+12015550177', status = 'active' } = {}) {
  const rows = new Map();
  return {
    rows,
    customerAccount: {
      findUnique: async ({ where }) => (where.id === 'acct_c1' ? {
        id: 'acct_c1', status, profile: { normalizedPhone: verifiedPhone, phone: verifiedPhone },
        consents: consent ? [{ channel: 'sms_transactional', status: consent, consentTextVersion: 'acct-v1' }] : [],
      } : null),
    },
    smsOutbox: {
      findUnique: async ({ where }) => rows.get(where.idempotencyKey) || null,
      create: async ({ data }) => { const row = { id: `sms_${rows.size + 1}`, ...data }; rows.set(data.idempotencyKey, row); return row; },
    },
  };
}

/** Lifecycle notifier with the production ledger contract: once a channel is
 *  recorded as sent/queued for this event, it is never sent again. */
function ledgerNotifier({ failEmail = false, throwOnce = false } = {}) {
  const sent = { email: 0, sms: 0, calls: 0 };
  let thrown = false;
  return {
    sent,
    emitRequestReceived: async (booking) => {
      sent.calls += 1;
      if (throwOnce && !thrown) { thrown = true; throw new Error('provider timeout'); }
      const led = { ...(booking.transactionalNotifications || {}) };
      const delivery = {};
      if (led.rr_email && led.rr_email.status === 'sent') delivery.email = { sent: true, skipped: true, reason: 'already_sent' };
      else if (failEmail) { delivery.email = { sent: false, reason: 'resend_503' }; led.rr_email = { status: 'failed' }; }
      else { sent.email += 1; delivery.email = { sent: true }; led.rr_email = { status: 'sent' }; }
      delivery.sms = { sent: false, skipped: true, reason: 'customer_sms_not_enabled' };
      return { ok: true, delivery, booking: { ...booking, transactionalNotifications: led } };
    },
    persistLifecycleNotify: (...a) => require('../netlify/lib/appointment-lifecycle-notifications').persistLifecycleNotify(...a),
    kickLifecycleOutbox: async () => null,
  };
}

function directInput(leadId, quoteHash, extra = {}) {
  return {
    ...proposalInput(leadId),
    idempotencyKey: `direct-${leadId}`,
    quoteHash,
    authorization: { confirmed: true, channel: 'phone', termsDisclosed: true, authorizedAt: new Date(clock - 60_000).toISOString() },
    ...extra,
  };
}

async function quoted(leadId, d, extra = {}) {
  return (await assisted.quoteProposal(proposalInput(leadId, extra), d)).quote.quoteHash;
}

describe('direct assisted booking (customer authorized by phone/SMS)', () => {
  let notifier;
  let confirmedNotices;
  let D;
  beforeEach(() => {
    notifier = ledgerNotifier();
    confirmedNotices = 0;
    D = (over = {}) => deps({
      notify: notifier,
      confirm: (args) => BookingConfirm.confirmAppointment({
        ...args,
        deps: { notifyConfirmed: async (b) => { confirmedNotices += 1; return { ...b, transactionalNotifications: { cf_email: { status: 'sent' } } }; } },
      }),
      ...over,
    });
  });

  it('pending: books through the administrative path and sends "request received" once', async () => {
    const leadId = await newLead();
    const r = await assisted.createDirectBooking(directInput(leadId, await quoted(leadId, D())), D());
    assert.equal(r.appointmentStatus, 'pending_review');
    assert.equal(r.confirmed, false);
    assert.equal(r.notification.event, 'booking.request_received');
    assert.equal(r.notification.channels.email.status, 'sent');
    assert.equal(r.notification.channels.sms.status, 'skipped');
    assert.equal(notifier.sent.email, 1);
    const b = await storedBooking(r.bookingId);
    assert.equal(b.bookingChannel, 'crm_assisted_direct');
    assert.equal(b.transactionalNotifications.rr_email.status, 'sent', 'ledger persisted on the booking');
    // Holds capacity like any request (atomic path covered below).
    assert.equal(b.appointmentStatus, 'pending_review');
    const lead = await crm.getLead(leadId);
    assert.equal(lead.crm.status, 'won');
    assert.ok(lead.crm.activities.some((a) => a.kind === 'assisted_booking_created'));
    assert.ok(opsAudit.some((e) => e.action === 'crm_assisted_booking_created' && e.actorType === 'owner'));
  });

  it('authorization is recorded as owner-recorded, never as customer digital acceptance', async () => {
    const leadId = await newLead();
    const r = await assisted.createDirectBooking(directInput(leadId, await quoted(leadId, D()), {
      authorization: { confirmed: true, channel: 'sms', termsDisclosed: true, note: 'Customer replied YES' },
    }), D());
    const b = await storedBooking(r.bookingId);
    const auth = b.assistedBooking.authorization;
    assert.equal(b.assistedBooking.mode, 'direct');
    assert.equal(b.assistedBooking.leadId, leadId);
    assert.equal(auth.method, 'owner_recorded_customer_authorization');
    assert.equal(auth.channel, 'sms');
    assert.equal(auth.recordedBy, 'owner');
    assert.equal(auth.customerDigitalAcceptance, false);
    assert.equal(auth.termsVersionDisclosed, TERMS_POLICY_VERSION);
    assert.ok(auth.authorizedAt && auth.recordedAt);
    for (const k of ['acceptedBookingPolicy', 'policyVersion', 'transactionalSmsConsent', 'acceptance', 'termsAcceptedAt']) {
      assert.equal(b[k], undefined, `${k} must not be fabricated`);
    }
  });

  it('authorization is mandatory and validated', async () => {
    const leadId = await newLead();
    const hash = await quoted(leadId, D());
    const bad = [
      [{ authorization: undefined }, 'authorization_required'],
      [{ authorization: { confirmed: true, channel: 'email', termsDisclosed: true } }, 'invalid_authorization_channel'],
      [{ authorization: { confirmed: true, channel: 'phone', termsDisclosed: false } }, 'terms_disclosure_required'],
      [{ authorization: { confirmed: true, channel: 'phone', termsDisclosed: true, authorizedAt: new Date(clock + 3600_000).toISOString() } }, 'invalid_authorization_time'],
      [{ quoteHash: 'x'.repeat(32) }, 'price_changed'],
      [{ idempotencyKey: '' }, 'invalid_idempotency_key'],
    ];
    for (const [over, code] of bad) {
      await assert.rejects(assisted.createDirectBooking(directInput(leadId, hash, over), D()), (e) => e.code === code, code);
    }
    assert.equal(bookings._data.size, 0, 'nothing booked');
  });

  it('confirmed: explicit owner confirmation runs the single confirmation path; one confirmation notice', async () => {
    const leadId = await newLead();
    const hash = await quoted(leadId, D());
    const r = await assisted.createDirectBooking(directInput(leadId, hash, { confirmNow: true }), D());
    assert.equal(r.confirmed, true);
    assert.equal(r.confirmation.status, 'confirmed');
    assert.equal(r.notification.event, 'booking.confirmed');
    assert.equal(confirmedNotices, 1);
    assert.equal(notifier.sent.calls, 0, 'no "request received" for a booking that is already confirmed');
    const b = await storedBooking(r.bookingId);
    assert.ok(BookingConfirm.isConfirmedBooking(b));
    // Retry: neither a second booking nor a second notice.
    const again = await assisted.createDirectBooking(directInput(leadId, hash, { confirmNow: true }), D());
    assert.equal(again.replayed, true);
    assert.equal(again.bookingId, r.bookingId);
    assert.equal(confirmedNotices, 1);
  });

  it('confirmation refused (capacity/coverage guard): stays pending, customer gets the accurate notice', async () => {
    const leadId = await newLead();
    const refuse = async () => ({ ok: false, confirmed: false, error: 'confirmed_capacity_conflict', statusCode: 409 });
    const r = await assisted.createDirectBooking(directInput(leadId, await quoted(leadId, D()), { confirmNow: true }), D({ confirm: refuse }));
    assert.equal(r.confirmed, false);
    assert.equal(r.appointmentStatus, 'pending_review');
    assert.equal(r.confirmation.status, 'pending_review');
    assert.equal(r.confirmation.error, 'confirmed_capacity_conflict');
    assert.equal(r.notification.event, 'booking.request_received');
    assert.equal(notifier.sent.email, 1);
  });

  it('F1: committed-but-unverified CRM confirmation is withheld until an idempotent retry reconciles it', async () => {
    const leadId = await newLead();
    const hash = await quoted(leadId, D());
    let attempts = 0;
    const confirm = async ({ bookingId }) => {
      attempts += 1;
      const current = await bookings.get(bookingId, { type: 'json', consistency: 'strong' });
      if (attempts === 1) {
        await bookings.setJSON(bookingId, {
          ...current,
          appointmentStatus: 'confirmed',
          jobStatus: 'confirmed',
          status: 'Confirmed',
          capacityReconciliation: { version: 1, status: 'pending_verification', dates: [current.preferredDate] },
        });
        return { ok: false, confirmed: false, error: 'confirmation_occupancy_unverified', statusCode: 503, committed: true };
      }
      const resolved = { ...current, capacityReconciliation: null };
      await bookings.setJSON(bookingId, resolved);
      return { ok: true, confirmed: true, idempotent: true, reconciled: true, booking: resolved, notification: { status: 'queued', channels: {} } };
    };
    const directDeps = D({ confirm });
    const first = await assisted.createDirectBooking(directInput(leadId, hash, { confirmNow: true }), directDeps);
    assert.equal(first.confirmed, false);
    assert.equal(first.confirmation.status, 'reconciliation_required');
    assert.equal(first.confirmation.error, 'confirmation_occupancy_unverified');
    assert.equal(first.notification.event, 'booking.confirmation_withheld');
    assert.equal(first.notification.status, 'suppressed');
    assert.equal(notifier.sent.calls, 0, 'neither request-received nor confirmation is emitted while unresolved');
    assert.equal(confirmedNotices, 0);

    const retry = await assisted.createDirectBooking(directInput(leadId, hash, { confirmNow: true }), directDeps);
    assert.equal(retry.replayed, true);
    assert.equal(retry.confirmed, true);
    assert.equal(retry.confirmation.status, 'confirmed');
    assert.equal(retry.notification.event, 'booking.confirmed');
    assert.equal(attempts, 2);
  });

  it('failed: slot unavailable books nothing and notifies nobody; out-of-area is refused', async () => {
    const leadId = await newLead();
    const hash = await quoted(leadId, D());
    // Another request takes the only unit of capacity first.
    const other = await newLead('2015550143');
    await assisted.createDirectBooking(directInput(other, await quoted(other, D()), { idempotencyKey: 'direct-other-1' }), D({ env: ATOMIC }));
    notifier.sent.calls = 0;
    await assert.rejects(
      assisted.createDirectBooking(directInput(leadId, hash), D({ env: ATOMIC })),
      (e) => e.code === 'slot_unavailable',
    );
    assert.equal(notifier.sent.calls, 0);
    const lead = await crm.getLead(leadId);
    assert.notEqual(lead.crm.status, 'won');
    await assert.rejects(
      assisted.quoteProposal(proposalInput(leadId, { zipCode: '90210' }), D()),
      (e) => ['out_of_service_area', 'invalid_zip'].includes(e.code),
    );
  });

  it('duplicate: same key replays (one booking, one notice); same key with other data is refused; concurrent retries race safely', async () => {
    const leadId = await newLead();
    const hash = await quoted(leadId, D());
    const [a, b] = await Promise.all([
      assisted.createDirectBooking(directInput(leadId, hash), D()),
      assisted.createDirectBooking(directInput(leadId, hash), D()),
    ]);
    assert.equal(a.bookingId, b.bookingId);
    const c = await assisted.createDirectBooking(directInput(leadId, hash), D());
    assert.equal(c.bookingId, a.bookingId);
    assert.equal(c.replayed, true);
    assert.equal(notifier.sent.email, 1, 'email sent exactly once across retries');
    assert.equal(bookings._data.size, 1, 'exactly one booking');
    await assert.rejects(
      assisted.createDirectBooking(directInput(leadId, hash, { preferredTime: '2:00 PM' }), D()),
      (e) => e.code === 'idempotency_conflict' || e.code === 'price_changed',
    );
    const directRecords = [...leads.map.keys()].filter((k) => k.startsWith('crm/direct/'));
    assert.equal(directRecords.length, 1);
  });

  it('communication failure never undoes the booking; a retry resends only what failed', async () => {
    notifier = ledgerNotifier({ throwOnce: true });
    const leadId = await newLead();
    const hash = await quoted(leadId, D());
    const r = await assisted.createDirectBooking(directInput(leadId, hash), D());
    assert.equal(r.appointmentStatus, 'pending_review');
    assert.equal(r.notification.status, 'failed');
    assert.ok(await storedBooking(r.bookingId), 'booking kept');
    const retry = await assisted.createDirectBooking(directInput(leadId, hash), D());
    assert.equal(retry.bookingId, r.bookingId);
    assert.equal(retry.notification.channels.email.status, 'sent');
    const third = await assisted.createDirectBooking(directInput(leadId, hash), D());
    assert.equal(third.notification.channels.email.status, 'already_sent');
    assert.equal(notifier.sent.email, 1);
    // Provider error is reported as failed, not as sent.
    notifier = ledgerNotifier({ failEmail: true });
    const lead2 = await newLead('2015550144');
    const f = await assisted.createDirectBooking(directInput(lead2, await quoted(lead2, D(), { preferredTime: '2:00 PM' }), { idempotencyKey: 'direct-fail-1', preferredTime: '2:00 PM' }), D());
    assert.equal(f.notification.channels.email.status, 'failed');
    assert.equal(f.notification.channels.email.reason, 'resend_503');
  });

  it('links the booking to the customer account (validated) and to the originating lead', async () => {
    const r = await assisted.createDirectBooking({
      customerAccountId: 'acct_c1',
      address: '10 Sample Street', zipCode: '07601', preferredDate: DATE, preferredTime: '10:00 AM',
      vehicle: { packageId: 'full', tierKey: 'suv2', addonIds: [], label: '2020 Honda CR-V' },
      idempotencyKey: 'direct-acct-0001',
      quoteHash: (await assisted.quoteProposal({ customerAccountId: 'acct_c1', address: '10 Sample Street', zipCode: '07601', preferredDate: DATE, preferredTime: '10:00 AM', vehicle: { packageId: 'full', tierKey: 'suv2', addonIds: [], label: '2020 Honda CR-V' } }, D())).quote.quoteHash,
      authorization: { confirmed: true, channel: 'phone', termsDisclosed: true },
    }, D());
    assert.equal(r.accountLink.status, 'linked');
    assert.equal(pgLinks.length, 1);
    assert.equal(pgLinks[0].bookingId, r.bookingId);
    const b = await storedBooking(r.bookingId);
    assert.equal(b.assistedBooking.customerAccountId, 'acct_c1');
  });

  it('admin endpoint create_booking is gated, authenticated and returns the outcome', async () => {
    adminCrm.__setCrmDependenciesForTests({ findAccounts: async () => [], assistedDeps: D() });
    const leadId = await newLead();
    const hash = await quoted(leadId, D());
    const ok = await adminCall('POST', { body: { action: 'create_booking', ...directInput(leadId, hash) } });
    assert.equal(ok.status, 201);
    assert.equal(ok.body.booking.appointmentStatus, 'pending_review');
    const replay = await adminCall('POST', { body: { action: 'create_booking', ...directInput(leadId, hash) } });
    assert.equal(replay.status, 200);
    delete process.env.CD1_CRM_ASSISTED_BOOKING;
    adminCrm.__setCrmDependenciesForTests({ findAccounts: async () => [], assistedDeps: { ...D(), env: {} } });
    const off = await adminCall('POST', { body: { action: 'create_booking', ...directInput(leadId, hash, { idempotencyKey: 'direct-off-0001' }) } });
    assert.equal(off.status, 404);
    const res = await adminCrm.handler({ httpMethod: 'POST', headers: {}, body: JSON.stringify({ action: 'create_booking' }) });
    assert.equal(res.statusCode, 401);
  });
});

describe('assisted SMS consent: account-level only, never fabricated', () => {
  const PH = '+12015550177';
  const assistedBooking = (over = {}) => ({
    id: 'bk_sms_1', bookingChannel: 'crm_assisted_direct', customerAccountId: 'acct_c1', phone: '2015550177',
    firstName: 'Sample', preferredDate: DATE, preferredTime: '10:00 AM', appointmentStatus: 'pending_review', ...over,
  });
  afterEach(() => Suppression.setSuppressionReadOverride(null));

  const send = (booking, prisma, extra = {}) => Notify.sendCustomerSms(PH, '', {
    env: SMS_ENV, booking, customerAccountId: 'acct_c1', prisma, eventType: Notify.EVENT_REQUEST_RECEIVED,
    accessUrl: 'https://cardetail1.com/a?t=synthetic', idempotencyKey: `t-${booking.id}`, ...extra,
  });

  it('granted account consent + verified phone: queued with the private portal link', async () => {
    Suppression.setSuppressionReadOverride(async () => ({ ok: true, suppressed: false }));
    const prisma = fakePrisma();
    const r = await send(assistedBooking(), prisma);
    assert.equal(r.queued, true, JSON.stringify(r));
    const row = [...prisma.rows.values()][0];
    assert.match(JSON.stringify(row.templateData), /a\?t=synthetic/);
    // Same key again: the outbox dedupes (no second row).
    await send(assistedBooking(), prisma);
    assert.equal(prisma.rows.size, 1);
  });

  it('opted out (STOP), revoked or never granted: no SMS', async () => {
    Suppression.setSuppressionReadOverride(async () => ({ ok: true, suppressed: true }));
    assert.equal((await send(assistedBooking(), fakePrisma())).reason, 'sms_suppressed');
    Suppression.setSuppressionReadOverride(async () => ({ ok: true, suppressed: false }));
    assert.equal((await send(assistedBooking(), fakePrisma({ consent: 'revoked' }))).reason, 'sms_consent_required');
    assert.equal((await send(assistedBooking(), fakePrisma({ consent: null }))).reason, 'sms_consent_required');
  });

  it('unverified or different phone: no SMS (and never a private link)', async () => {
    Suppression.setSuppressionReadOverride(async () => ({ ok: true, suppressed: false }));
    const r = await send(assistedBooking(), fakePrisma({ verifiedPhone: '+12015550199' }));
    assert.equal(r.sent, false);
    assert.equal(r.reason, 'verified_phone_mismatch');
  });

  it('public bookings keep requiring the checkout checkbox (default unchanged)', async () => {
    Suppression.setSuppressionReadOverride(async () => ({ ok: true, suppressed: false }));
    const r = await send(assistedBooking({ bookingChannel: 'web' }), fakePrisma());
    assert.equal(r.reason, 'booking_sms_consent_required');
    const noAcct = await Notify.sendCustomerSms(PH, '', { env: SMS_ENV, booking: assistedBooking({ customerAccountId: null }), customerAccountId: null, prisma: fakePrisma(), eventType: Notify.EVENT_REQUEST_RECEIVED });
    assert.equal(noAcct.reason, 'booking_sms_consent_required');
  });

  it('SMS globally off: skipped before any consent lookup', async () => {
    const r = await Notify.sendCustomerSms(PH, '', { env: {}, booking: assistedBooking(), customerAccountId: 'acct_c1', prisma: fakePrisma() });
    assert.equal(r.reason, 'customer_sms_not_enabled');
  });
});

describe('proposal links are delivered automatically through authorized channels', () => {
  let emails;
  let claims;
  let prisma;
  let smsOn;
  let emailOn;
  let failEmail;
  beforeEach(() => {
    emails = [];
    claims = new Map();
    prisma = fakePrisma();
    smsOn = true;
    emailOn = true;
    failEmail = false;
    Suppression.setSuppressionReadOverride(async () => ({ ok: true, suppressed: false }));
  });
  afterEach(() => Suppression.setSuppressionReadOverride(null));

  const messaging = () => ({
    claim: async (key) => {
      const cur = claims.get(key);
      if (cur && cur !== 'failed') return { claimed: false, reason: cur, claimKey: key };
      claims.set(key, 'pending');
      return { claimed: true, claimKey: key };
    },
    complete: async (k, st) => { claims.set(k, st); },
    emailConfigured: () => emailOn,
    sendEmail: async (msg) => { if (failEmail) return { sent: false, reason: 'resend_503' }; emails.push(msg); return { sent: true }; },
    smsEnabled: () => smsOn,
    enqueueSms: (input, opts) => require('../netlify/lib/sms-outbox').enqueueSms(input, { ...opts, env: SMS_ENV }),
  });
  const PD = (over = {}) => deps({ messaging: messaging(), prisma, notify: { kickLifecycleOutbox: async () => null }, ...over });
  const acctInput = (extra = {}) => ({
    customerAccountId: 'acct_c1', address: '10 Sample Street', zipCode: '07601', preferredDate: DATE, preferredTime: '10:00 AM',
    vehicle: { packageId: 'full', tierKey: 'suv2', addonIds: [], label: '2020 Honda CR-V' }, ...extra,
  });

  it('e-mail and consented SMS both carry the acceptance link; nothing is "booked"', async () => {
    const r = await assisted.createProposal(acctInput({ idempotencyKey: 'prop-deliver-1' }), PD());
    assert.equal(r.delivery.email.status, 'sent');
    assert.equal(r.delivery.sms.status, 'queued');
    assert.equal(emails.length, 1);
    assert.ok(emails[0].text.includes(r.acceptanceUrl));
    assert.match(emails[0].text, /Nothing is booked until you accept/);
    const row = [...prisma.rows.values()][0];
    assert.equal(row.templateKey, 'crm.booking_proposal');
    assert.equal(row.customerAccountId, 'acct_c1');
    assert.equal(r.proposal.delivery.email.status, 'sent');
    // Owner retry of the same request: no second delivery.
    const again = await assisted.createProposal(acctInput({ idempotencyKey: 'prop-deliver-1' }), PD());
    assert.equal(again.replayed, true);
    assert.equal(emails.length, 1);
    assert.equal(prisma.rows.size, 1);
  });

  it('no account consent (opted out / lead without account): e-mail only; SMS skipped with reason', async () => {
    Suppression.setSuppressionReadOverride(async () => ({ ok: true, suppressed: true }));
    const r = await assisted.createProposal(acctInput({ idempotencyKey: 'prop-deliver-2' }), PD());
    assert.equal(r.delivery.sms.status, 'skipped');
    assert.equal(r.delivery.sms.reason, 'sms_suppressed');
    assert.equal(prisma.rows.size, 0);
    const leadId = await newLead();
    const l = await assisted.createProposal(proposalInput(leadId, { idempotencyKey: 'prop-deliver-3', preferredTime: '2:00 PM' }), PD());
    assert.equal(l.delivery.sms.reason, 'no_account_consent');
  });

  it('delivery failure keeps the proposal and the manual link; reissue delivers again', async () => {
    failEmail = true;
    smsOn = false;
    const r = await assisted.createProposal(acctInput({ idempotencyKey: 'prop-deliver-4' }), PD());
    assert.equal(r.delivery.email.status, 'failed');
    assert.equal(r.delivery.sms.reason, 'customer_sms_not_enabled');
    assert.ok(r.acceptanceUrl, 'manual copy still available');
    assert.equal(r.proposal.status, 'awaiting_acceptance');
    failEmail = false;
    const re = await assisted.reissueLink(r.proposal.bookingId, r.proposal.version, PD());
    assert.equal(re.delivery.email.status, 'sent');
    assert.ok(emails[0].text.includes(re.acceptanceUrl));
  });

  it('owner may choose to share the link manually (no automatic delivery)', async () => {
    const r = await assisted.createProposal(acctInput({ idempotencyKey: 'prop-deliver-5', deliver: false }), PD());
    assert.equal(r.delivery.email.reason, 'owner_will_share');
    assert.equal(emails.length, 0);
    assert.equal(prisma.rows.size, 0);
  });
});

/* ------------------------------- verbal operational SMS consent (gated) */
// First-time customers have no checkbox and no account consent. The owner may
// record a verbal yes to operational texts, read from a fixed script. The
// path stays OFF until the owner confirms the A2P campaign covers verbal
// opt-in (second gate). Mocked outbox rows only; nothing is sent.

const Program = require('../netlify/lib/sms-program');
const VERBAL_ON = { [Program.VERBAL_CONSENT_GATE_ENV]: 'true', [Program.VERBAL_CAMPAIGN_VERIFIED_ENV]: 'true' };

describe('verbal SMS consent for first-time customers (gated, separate)', () => {
  let notifier;
  const D = (over = {}) => deps({ notify: notifier, ...over });
  const smsYes = (extra = {}) => ({ smsConsent: { granted: true, scriptRead: true, channel: 'phone', ...extra } });
  beforeEach(() => { notifier = ledgerNotifier(); });
  afterEach(() => Suppression.setSuppressionReadOverride(null));

  it('is disabled by default and with only one gate; booking still completes, nothing recorded', async () => {
    assert.equal(assisted.proposalOptions(GATE).verbalSms.enabled, false);
    assert.equal(assisted.proposalOptions({ ...GATE, [Program.VERBAL_CONSENT_GATE_ENV]: 'true' }).verbalSms.enabled, false, 'campaign gate required too');
    const leadId = await newLead();
    const r = await assisted.createDirectBooking(directInput(leadId, await quoted(leadId, D()), smsYes()), D());
    assert.equal(r.appointmentStatus, 'pending_review');
    assert.equal(r.smsConsent.status, 'disabled');
    assert.equal((await storedBooking(r.bookingId)).verbalSmsConsent, undefined);
  });

  it('SMS consent is never required to book', async () => {
    const leadId = await newLead();
    const r = await assisted.createDirectBooking(directInput(leadId, await quoted(leadId, D())), D({ env: { ...GATE, ...VERBAL_ON } }));
    assert.equal(r.appointmentStatus, 'pending_review');
    assert.equal(r.smsConsent.status, 'not_given');
  });

  it('recorded separately from booking authorization, promotional consent, phone verification and account consent', async () => {
    const leadId = await newLead();
    const r = await assisted.createDirectBooking(directInput(leadId, await quoted(leadId, D()), smsYes({ channel: 'in_person' })), D({ env: { ...GATE, ...VERBAL_ON } }));
    assert.equal(r.smsConsent.status, 'recorded');
    const b = await storedBooking(r.bookingId);
    const c = b.verbalSmsConsent;
    assert.equal(c.method, 'verbal_owner_recorded');
    assert.equal(c.channel, 'in_person');
    assert.equal(c.scope, 'transactional');
    assert.equal(c.promotional, false);
    assert.equal(c.phoneVerified, false);
    assert.equal(c.customerDigitalAcceptance, false);
    assert.equal(c.textVersion, Program.VERBAL_CONSENT_TEXT_VERSION);
    assert.equal(c.phoneE164, '+12015550142');
    assert.notEqual(b.assistedBooking.authorization, c, 'authorization is its own record');
    assert.equal(b.assistedBooking.authorization.method, 'owner_recorded_customer_authorization');
    for (const k of ['transactionalSmsConsent', 'transactionalSmsConsentAccepted', 'marketingConsent', 'acceptedBookingPolicy', 'policyVersion']) assert.equal(b[k], undefined, k);
    const audits = [...audit.map.values()].map((v) => JSON.parse(v.body));
    assert.ok(audits.some((a) => a.action === 'crm_assisted_booking_created' && a.meta.smsConsent === 'recorded'));
  });

  it('the script states brand, purpose, frequency, rates, STOP/HELP, not a condition, no marketing', () => {
    const s = Program.VERBAL_CONSENT_SCRIPT;
    for (const re of [/Cardetail1/, /appointment/, /frequency varies/i, /data rates may apply/i, /STOP/, /HELP/, /not required to book/i, /not send marketing/i]) assert.match(s, re);
  });

  it('incomplete consent is refused (script not read, text channel, no phone)', async () => {
    const leadId = await newLead();
    const hash = await quoted(leadId, D());
    const E = D({ env: { ...GATE, ...VERBAL_ON } });
    await assert.rejects(assisted.createDirectBooking(directInput(leadId, hash, smsYes({ scriptRead: false })), E), (e) => e.code === 'sms_consent_script_required');
    await assert.rejects(assisted.createDirectBooking(directInput(leadId, hash, { idempotencyKey: 'direct-sms-ch-1', ...smsYes({ channel: 'sms' }) }), E), (e) => e.code === 'invalid_sms_consent_channel');
    assert.equal(bookings._data.size, 0);
  });

  const verbalBooking = (over = {}) => ({
    id: 'bk_verbal_1', bookingChannel: 'crm_assisted_direct', customerAccountId: null, phone: '2015550142',
    firstName: 'Sample', preferredDate: DATE, preferredTime: '10:00 AM', appointmentStatus: 'pending_review',
    verbalSmsConsent: Program.canonicalVerbalSmsConsent({ channel: 'phone', consentedAt: new Date(Date.now() - 60000).toISOString(), recordedAt: new Date().toISOString(), phoneRaw: '2015550142' }),
    ...over,
  });
  const ENV = { ...SMS_ENV, ...VERBAL_ON };
  const sendVerbal = (booking, prisma, env = ENV, extra = {}) => Notify.sendCustomerSms('+12015550142', '', {
    env, booking, customerAccountId: booking.customerAccountId, prisma, eventType: Notify.EVENT_REQUEST_RECEIVED,
    accessUrl: 'https://cardetail1.com/a?t=synthetic', idempotencyKey: `v-${booking.id}`, ...extra,
  });

  it('first-time customer: queued without the private link (phone not verified)', async () => {
    Suppression.setSuppressionReadOverride(async () => ({ ok: true, suppressed: false }));
    const prisma = fakePrisma();
    const r = await sendVerbal(verbalBooking(), prisma);
    assert.equal(r.queued, true, JSON.stringify(r));
    assert.equal(r.smsMode, 'safe_confirmation');
    assert.equal(r.accessLinkIncluded, false);
    const row = [...prisma.rows.values()][0];
    assert.doesNotMatch(JSON.stringify(row.templateData), /a\?t=/);
    await sendVerbal(verbalBooking(), prisma);
    assert.equal(prisma.rows.size, 1, 'retry does not duplicate the text');
  });

  it('private link only when the account verified phone is the destination', async () => {
    Suppression.setSuppressionReadOverride(async () => ({ ok: true, suppressed: false }));
    const prisma = fakePrisma({ verifiedPhone: '+12015550142' });
    const r = await sendVerbal(verbalBooking({ customerAccountId: 'acct_c1' }), prisma);
    assert.equal(r.accessLinkIncluded, true);
  });

  it('STOP and a newer account revocation win; gates off or tampered record send nothing', async () => {
    Suppression.setSuppressionReadOverride(async () => ({ ok: true, suppressed: true }));
    assert.equal((await sendVerbal(verbalBooking(), fakePrisma())).reason, 'sms_suppressed');
    Suppression.setSuppressionReadOverride(async () => ({ ok: true, suppressed: false }));
    const revoked = fakePrisma({ consent: 'revoked' });
    revoked.customerAccount.findUnique = async () => ({ id: 'acct_c1', status: 'active', profile: {}, consents: [{ channel: 'sms_transactional', status: 'revoked', revokedAt: new Date().toISOString() }] });
    assert.equal((await sendVerbal(verbalBooking({ customerAccountId: 'acct_c1' }), revoked)).reason, 'sms_consent_required');
    assert.equal((await sendVerbal(verbalBooking(), fakePrisma(), SMS_ENV)).reason, 'booking_sms_consent_required', 'gates off');
    const wrongPhone = verbalBooking();
    wrongPhone.verbalSmsConsent = { ...wrongPhone.verbalSmsConsent, phoneE164: '+12015550199' };
    assert.equal((await sendVerbal(wrongPhone, fakePrisma())).reason, 'booking_sms_consent_required');
    assert.equal((await sendVerbal(verbalBooking({ bookingChannel: 'web' }), fakePrisma())).reason, 'booking_sms_consent_required', 'public bookings cannot use verbal consent');
    const noScript = verbalBooking();
    noScript.verbalSmsConsent = { ...noScript.verbalSmsConsent, scriptRead: false };
    assert.equal((await sendVerbal(noScript, fakePrisma())).reason, 'booking_sms_consent_required');
  });

  it('owner list shows booking, delivery and account-link status; retry resends only failures', async () => {
    notifier = ledgerNotifier({ throwOnce: true });
    const leadId = await newLead();
    const r = await assisted.createDirectBooking(directInput(leadId, await quoted(leadId, D())), D());
    assert.equal(r.notification.status, 'failed');
    let list = (await assisted.listDirectBookings({}, D())).bookings;
    assert.equal(list.length, 1);
    assert.equal(list[0].appointmentStatus, 'pending_review');
    assert.equal(list[0].notification.status, 'failed');
    assert.equal(list[0].smsConsent.status, 'not_given');
    assert.ok('accountLink' in list[0]);
    const again = await assisted.retryDirectNotices(r.bookingId, D());
    assert.equal(again.notification.channels.email.status, 'sent');
    await assisted.retryDirectNotices(r.bookingId, D());
    assert.equal(notifier.sent.email, 1);
    assert.equal(bookings._data.size, 1);
    list = (await assisted.listDirectBookings({}, D())).bookings;
    assert.equal(list[0].notification.channels.email.status, 'already_sent');
    await assert.rejects(assisted.retryDirectNotices('CD1-NOPE0000-0000AA', D()), (e) => e.code === 'not_found');
    adminCrm.__setCrmDependenciesForTests({ findAccounts: async () => [], assistedDeps: D() });
    const view = await adminCall('GET', { query: { view: 'direct_bookings' } });
    assert.equal(view.status, 200);
    assert.equal(view.body.bookings.length, 1);
    assert.doesNotMatch(JSON.stringify(view.body), /2015550142|example\.com/, 'no contact data in the owner list');
    const retry = await adminCall('POST', { body: { action: 'retry_booking_notices', bookingId: r.bookingId } });
    assert.equal(retry.status, 200);
  });
});
