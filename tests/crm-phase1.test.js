'use strict';
// CRM Phase 1: manual leads, duplicate prevention, contact history, follow-ups,
// owner dashboard and the read-only customer overview. Synthetic data only;
// Blobs use a strict in-memory adapter with the production write contract
// (etags, onlyIfNew, onlyIfMatch) and async interleaving so races are real;
// identity and money dependencies are injected fakes.

const { describe, it, before, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const crm = require('../netlify/lib/crm-leads');
const { buildCustomerOverview, BOOKING_FIELDS } = require('../netlify/lib/crm-customer-overview');
const adminCrm = require('../netlify/functions/admin-crm');
const { createAdminSession } = require('../netlify/lib/admin-security');

const ADMIN_SECRET = 'test-admin-session-secret-crm-0123456789abcdef0123';
const PHONE = '2015550123'; // 555-01xx: reserved fictional range
const PHONE_FMT = '(201) 555-0123';

let leadsStore;
let auditStore;
let accountsByPhone;
let token;
const savedEnv = {};

const tick = () => new Promise((r) => setImmediate(r));

// Production Netlify Blobs contract used by crm-leads: setJSON with onlyIfNew /
// onlyIfMatch returns { modified, etag }; getWithMetadata returns { data, etag }.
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
      if (opts.onlyIfNew && cur) return { modified: false, etag: cur.etag };
      if (opts.onlyIfMatch && (!cur || cur.etag !== opts.onlyIfMatch)) return { modified: false, etag: cur ? cur.etag : null };
      const next = { body: JSON.stringify(value), etag: etag() };
      map.set(key, next);
      return { modified: true, etag: next.etag };
    },
    async delete(key) { await tick(); map.delete(key); },
    list({ prefix = '' } = {}) {
      const blobs = [...map.keys()].filter((k) => k.startsWith(prefix)).sort().map((key) => ({ key, etag: map.get(key).etag }));
      return (async function* pages() { await tick(); yield { blobs, directories: [] }; })();
    },
  };
}

async function fakeFindAccounts({ normalizedPhone, normalizedEmail }) {
  const out = [];
  for (const acct of accountsByPhone) {
    if ((normalizedPhone && acct.profile.normalizedPhone === normalizedPhone)
      || (normalizedEmail && acct.profile.normalizedEmail === normalizedEmail)) out.push(acct);
  }
  return out;
}

function account(id, phone, name, email = null) {
  return {
    account: { id, status: 'active' },
    profile: { displayName: name, phone: `+1${phone}`, normalizedPhone: phone, email, normalizedEmail: email },
  };
}

async function call(method, { query, body, headers, rawBody } = {}) {
  const res = await adminCrm.handler({
    httpMethod: method,
    headers: { 'x-admin-key': token, 'content-type': 'application/json', ...(headers || {}) },
    queryStringParameters: query || {},
    body: rawBody !== undefined ? rawBody : (body ? JSON.stringify(body) : undefined),
  });
  return { status: res.statusCode, body: JSON.parse(res.body || '{}') };
}

async function allKeys(store) {
  const keys = [];
  for await (const page of store.list({ paginate: true })) for (const b of page.blobs) keys.push(b.key);
  return keys;
}

before(async () => {
  for (const k of ['ADMIN_SESSION_SECRET', 'ADMIN_DASH_PASSWORD']) savedEnv[k] = process.env[k];
  process.env.ADMIN_SESSION_SECRET = ADMIN_SECRET;
  process.env.ADMIN_DASH_PASSWORD = 'test-admin-dash-password-crm';
  token = (await createAdminSession('admin')).token;
});

after(async () => {
  crm.__setCrmStoresForTests(null);
  adminCrm.__setCrmDependenciesForTests({});
  for (const [k, v] of Object.entries(savedEnv)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
});

beforeEach(() => {
  leadsStore = memoryBlobStore();
  auditStore = memoryBlobStore();
  crm.__setCrmStoresForTests({ leads: leadsStore, audit: auditStore });
  accountsByPhone = [];
  adminCrm.__setCrmDependenciesForTests({ findAccounts: fakeFindAccounts });
});

afterEach(() => {
  crm.__setCrmStoresForTests(null);
});

function phoneLead(extra = {}) {
  return {
    action: 'create_lead',
    source: 'phone',
    name: 'Example Caller',
    phone: PHONE_FMT,
    zip: '07601',
    vehicleSummary: '2019 Honda CR-V',
    estimatedValueCents: 32900,
    nextFollowUpDate: '2026-12-11',
    note: 'Asked about interior detail before the holidays.',
    ...extra,
  };
}

describe('manual lead registration', () => {
  it('registers a phone lead with value, follow-up and the call note as history', async () => {
    const res = await call('POST', { body: phoneLead() });
    assert.equal(res.status, 201);
    const lead = res.body.lead;
    assert.match(lead.leadId, /^lead_/);
    assert.equal(lead.source, 'phone');
    assert.equal(lead.status, 'new');
    assert.equal(lead.phone, PHONE);
    assert.equal(lead.estimatedValueCents, 32900);
    assert.equal(lead.nextFollowUpDate, '2026-12-11');
    assert.equal(lead.version, 1);
    assert.deepEqual(lead.activities.map((a) => a.kind), ['call_note', 'created']);
    assert.equal(lead.activities[0].actor, 'owner');
    const stored = await leadsStore.get(lead.leadId, { type: 'json' });
    assert.equal(stored.source, 'phone', 'same top-level shape as website leads');
    assert.equal(stored._private.phone, PHONE);
    assert.ok(stored.expiresAt, 'retention policy applied');
  });

  it('accepts sms, referral, gbp, walk_in and other sources; rejects unknown ones', async () => {
    let n = 10;
    for (const source of ['sms', 'referral', 'gbp', 'walk_in', 'other']) {
      const res = await call('POST', { body: phoneLead({ source, phone: `20155501${n++}` }) });
      assert.equal(res.status, 201, source);
    }
    const bad = await call('POST', { body: phoneLead({ source: 'website' }) });
    assert.equal(bad.status, 400);
    assert.equal(bad.body.error, 'invalid_source');
  });

  it('validates contact, value and date fields', async () => {
    const cases = [
      [{ phone: '', email: '' }, 'contact_required'],
      [{ phone: '12345' }, 'invalid_phone'],
      [{ email: 'not-an-email', phone: '' }, 'invalid_email'],
      [{ estimatedValueCents: -1 }, 'invalid_estimated_value'],
      [{ estimatedValueCents: 12.5 }, 'invalid_estimated_value'],
      [{ estimatedValueCents: 6_000_000 }, 'invalid_estimated_value'],
      [{ nextFollowUpDate: '2026-02-30' }, 'invalid_follow_up_date'],
      [{ zip: '7601' }, 'invalid_zip'],
    ];
    for (const [patch, error] of cases) {
      const res = await call('POST', { body: phoneLead(patch) });
      assert.equal(res.status, 400, error);
      assert.equal(res.body.error, error);
    }
    assert.equal((await allKeys(leadsStore)).length, 0, 'nothing stored for invalid input');
  });

  it('replays an idempotent retry instead of creating a second lead', async () => {
    const body = phoneLead({ idempotencyKey: 'op_retry_0001' });
    const first = await call('POST', { body });
    const second = await call('POST', { body });
    assert.equal(first.status, 201);
    assert.equal(second.status, 200);
    assert.equal(second.body.replayed, true);
    assert.equal(second.body.lead.leadId, first.body.lead.leadId);
    assert.equal((await crm.listCrmLeads()).leads.length, 1);
  });
});

describe('duplicate prevention and identity', () => {
  it('blocks a second open lead on the same phone in any format', async () => {
    const first = await call('POST', { body: phoneLead() });
    for (const phone of ['201-555-0123', '+1 201 555 0123', '12015550123']) {
      const dup = await call('POST', { body: phoneLead({ phone, source: 'sms' }) });
      assert.equal(dup.status, 409, phone);
      assert.equal(dup.body.error, 'duplicate_open_lead');
      assert.equal(dup.body.existing[0].leadId, first.body.lead.leadId);
    }
  });

  it('blocks a duplicate on email too', async () => {
    await call('POST', { body: phoneLead({ phone: '', email: 'Example@Example.com' }) });
    const dup = await call('POST', { body: phoneLead({ phone: '', email: 'example@example.com ' }) });
    assert.equal(dup.status, 409);
    assert.equal(dup.body.error, 'duplicate_open_lead');
  });

  it('concurrent creates for one phone produce exactly one lead', async () => {
    const results = await Promise.all(Array.from({ length: 6 }, (_, i) =>
      call('POST', { body: phoneLead({ idempotencyKey: `op_race_${i}_xxxx` }) })));
    assert.equal(results.filter((r) => r.status === 201).length, 1);
    assert.ok(results.filter((r) => r.status !== 201).every((r) => r.status === 409));
    assert.equal((await crm.listCrmLeads()).leads.length, 1);
  });

  it('existing customer: owner must link the account or explicitly confirm a separate lead', async () => {
    accountsByPhone = [account('acct_existing_1', PHONE, 'Example Customer')];
    const lookup = await call('GET', { query: { view: 'lookup', phone: PHONE_FMT } });
    assert.equal(lookup.status, 200);
    assert.equal(lookup.body.accounts.status, 'one');
    assert.deepEqual(lookup.body.accounts.matches[0].matchedOn, ['phone']);
    assert.equal(lookup.body.accounts.matches[0].normalizedPhone, undefined);

    const blocked = await call('POST', { body: phoneLead() });
    assert.equal(blocked.status, 409);
    assert.equal(blocked.body.error, 'existing_customer_match');

    const wrong = await call('POST', { body: phoneLead({ customerAccountId: 'acct_someone_else' }) });
    assert.equal(wrong.status, 409);
    assert.equal(wrong.body.error, 'customer_account_not_matched');

    const linked = await call('POST', { body: phoneLead({ customerAccountId: 'acct_existing_1' }) });
    assert.equal(linked.status, 201);
    assert.equal(linked.body.lead.customerAccountId, 'acct_existing_1');
  });

  it('ambiguous matches are reported, never merged', async () => {
    accountsByPhone = [account('acct_a', PHONE, 'A'), account('acct_b', PHONE, 'B')];
    const lookup = await call('GET', { query: { view: 'lookup', phone: PHONE } });
    assert.equal(lookup.body.accounts.status, 'ambiguous');
    assert.equal(lookup.body.accounts.matches.length, 2);
    const separate = await call('POST', { body: phoneLead({ confirmNoAccountLink: true }) });
    assert.equal(separate.status, 201);
    assert.equal(separate.body.lead.customerAccountId, null);
  });

  it('identity lookup degrades to "unavailable" when the database is not reachable', async () => {
    adminCrm.__setCrmDependenciesForTests({ findAccounts: async () => { throw new Error('preview_database_disabled'); } });
    const lookup = await call('GET', { query: { view: 'lookup', phone: PHONE } });
    assert.equal(lookup.body.accounts.status, 'unavailable');
    // Never silently treated as a new customer: the owner must acknowledge.
    const blocked = await call('POST', { body: phoneLead() });
    assert.equal(blocked.status, 409);
    assert.equal(blocked.body.error, 'customer_lookup_unavailable');
    const linkBlind = await call('POST', { body: phoneLead({ customerAccountId: 'acct_existing_1' }) });
    assert.equal(linkBlind.status, 503);
    const created = await call('POST', { body: phoneLead({ confirmNoAccountLink: true }) });
    assert.equal(created.status, 201);
    assert.equal(created.body.lead.customerAccountId, null);
  });

  it('lookup reports an existing website lead for the same phone', async () => {
    await leadsStore.setJSON(`phone:${PHONE}`, { leadId: 'lead_websiteExample01' });
    const lookup = await call('GET', { query: { view: 'lookup', phone: PHONE } });
    assert.deepEqual(lookup.body.websiteLead, { leadId: 'lead_websiteExample01' });
  });
});

describe('status, contact history and concurrency', () => {
  async function created() {
    return (await call('POST', { body: phoneLead() })).body.lead;
  }

  it('records a contact note and moves a new lead to contacted', async () => {
    const lead = await created();
    const res = await call('POST', { body: { action: 'update_lead', leadId: lead.leadId, expectedVersion: 1, activity: { kind: 'sms_note', body: 'Sent availability for Friday.' } } });
    assert.equal(res.status, 200);
    assert.equal(res.body.lead.status, 'contacted');
    assert.equal(res.body.lead.version, 2);
    assert.equal(res.body.lead.activities[0].kind, 'status_change');
    assert.equal(res.body.lead.activities[1].kind, 'sms_note');
  });

  it('records value and follow-up changes with before/after in the history', async () => {
    const lead = await created();
    const res = await call('POST', { body: { action: 'update_lead', leadId: lead.leadId, expectedVersion: 1, estimatedValueCents: 45000, nextFollowUpDate: '2026-12-15', status: 'quoted' } });
    assert.deepEqual(res.body.changed.sort(), ['estimatedValue', 'followUp', 'status']);
    const kinds = res.body.lead.activities.map((a) => `${a.kind}:${a.from}->${a.to}`);
    assert.ok(kinds.includes('value_change:32900->45000'));
    assert.ok(kinds.includes('follow_up_set:2026-12-11->2026-12-15'));
    assert.ok(kinds.includes('status_change:new->quoted'));
  });

  it('rejects a stale expectedVersion and keeps the newer edit', async () => {
    const lead = await created();
    const ok = await call('POST', { body: { action: 'update_lead', leadId: lead.leadId, expectedVersion: 1, estimatedValueCents: 50000 } });
    assert.equal(ok.status, 200);
    const stale = await call('POST', { body: { action: 'update_lead', leadId: lead.leadId, expectedVersion: 1, estimatedValueCents: 10000 } });
    assert.equal(stale.status, 409);
    assert.equal(stale.body.error, 'version_conflict');
    assert.equal(stale.body.current.estimatedValueCents, 50000);
  });

  it('concurrent edits on the same version: exactly one wins (Blob CAS)', async () => {
    const lead = await created();
    const results = await Promise.all([1, 2, 3, 4].map((i) => call('POST', { body: {
      action: 'update_lead', leadId: lead.leadId, expectedVersion: 1, activity: { kind: 'note', body: `edit ${i}` },
    } })));
    assert.equal(results.filter((r) => r.status === 200).length, 1);
    const fresh = await crm.getLead(lead.leadId);
    assert.equal(fresh.crm.version, 2);
  });

  it('lost requires a reason, releases the claim, and the old lead cannot be reopened over a newer one', async () => {
    const lead = await created();
    const noReason = await call('POST', { body: { action: 'update_lead', leadId: lead.leadId, expectedVersion: 1, status: 'lost' } });
    assert.equal(noReason.body.error, 'lost_reason_required');
    const lost = await call('POST', { body: { action: 'update_lead', leadId: lead.leadId, expectedVersion: 1, status: 'lost', lostReason: 'price' } });
    assert.equal(lost.status, 200);
    assert.equal(lost.body.lead.open, false);
    const again = await call('POST', { body: phoneLead({ source: 'sms' }) });
    assert.equal(again.status, 201, 'same phone can open a new lead after the old one closed');
    const reopen = await call('POST', { body: { action: 'update_lead', leadId: lead.leadId, expectedVersion: 2, status: 'contacted' } });
    assert.equal(reopen.status, 409);
    assert.equal(reopen.body.error, 'duplicate_open_lead');
  });

  it('reopening a closed lead re-claims the contact', async () => {
    const lead = await created();
    await call('POST', { body: { action: 'update_lead', leadId: lead.leadId, expectedVersion: 1, status: 'won' } });
    const reopen = await call('POST', { body: { action: 'update_lead', leadId: lead.leadId, expectedVersion: 2, status: 'follow_up' } });
    assert.equal(reopen.status, 200);
    const dup = await call('POST', { body: phoneLead() });
    assert.equal(dup.body.error, 'duplicate_open_lead');
  });

  it('linking an account later still requires a contact match', async () => {
    const lead = await created();
    const bad = await call('POST', { body: { action: 'update_lead', leadId: lead.leadId, expectedVersion: 1, customerAccountId: 'acct_x' } });
    assert.equal(bad.body.error, 'customer_account_not_matched');
    accountsByPhone = [account('acct_x', PHONE, 'Example')];
    const good = await call('POST', { body: { action: 'update_lead', leadId: lead.leadId, expectedVersion: 1, customerAccountId: 'acct_x' } });
    assert.equal(good.status, 200);
    assert.equal(good.body.lead.customerAccountId, 'acct_x');
  });

  it('audit entries carry no contact details', async () => {
    const lead = await created();
    await call('POST', { body: { action: 'update_lead', leadId: lead.leadId, expectedVersion: 1, activity: { kind: 'call_note', body: 'Left voicemail' } } });
    const keys = await allKeys(auditStore);
    assert.ok(keys.length >= 2);
    const text = JSON.stringify(await Promise.all(keys.map((k) => auditStore.get(k, { type: 'json' }))));
    for (const pii of [PHONE, 'Example Caller', '07601', 'voicemail', 'Honda']) assert.ok(!text.includes(pii), pii);
    assert.match(text, /crm_lead_created/);
    assert.match(text, /crm_lead_updated/);
  });
});

describe('owner dashboard', () => {
  it('summarizes open opportunities and follow-ups due in New York time', () => {
    const mk = (id, status, value, follow, createdAt = '2026-12-01T10:00:00Z') => ({
      leadId: id, source: 'phone', createdAt, updatedAt: createdAt, _private: { phone: '2015550100' },
      crm: { status, estimatedValueCents: value, nextFollowUpDate: follow, version: 1, activities: [] },
    });
    // 2026-12-10 03:00Z is still Dec 9 in New York.
    const dash = crm.buildDashboard([
      mk('lead_a1234567', 'new', 30000, '2026-12-08'),
      mk('lead_b1234567', 'quoted', 90000, '2026-12-09'),
      mk('lead_c1234567', 'contacted', 10000, '2026-12-10'),
      mk('lead_d1234567', 'follow_up', null, null),
      mk('lead_e1234567', 'won', 50000, '2026-12-01'),
      mk('lead_f1234567', 'lost', 70000, '2026-12-01'),
    ], { now: new Date('2026-12-10T03:00:00Z') });
    assert.equal(dash.today, '2026-12-09');
    assert.equal(dash.totals.open, 4);
    assert.equal(dash.totals.openValueCents, 130000);
    assert.deepEqual(dash.followUpsDue.map((r) => r.leadId), ['lead_a1234567', 'lead_b1234567']);
    assert.equal(dash.totals.followUpsOverdue, 1);
    assert.equal(dash.totals.openWithoutFollowUp, 1);
    assert.equal(dash.opportunities[0].leadId, 'lead_b1234567', 'highest value first');
    assert.equal(dash.byStatus.won, 1);
    assert.equal(dash.byStatus.lost, 1);
  });

  it('GET dashboard lists stored CRM leads only (website leads are untouched)', async () => {
    await leadsStore.setJSON('lead_websiteExample02', { leadId: 'lead_websiteExample02', source: 'website' });
    await call('POST', { body: phoneLead() });
    const res = await call('GET', { query: { view: 'dashboard' } });
    assert.equal(res.status, 200);
    assert.equal(res.body.totals.open, 1);
    assert.equal(res.body.opportunities[0].estimatedValueCents, 32900);
  });
});

describe('admin-crm access control', () => {
  it('refuses missing or forged sessions on reads and writes', async () => {
    for (const headers of [{ 'x-admin-key': '' }, { 'x-admin-key': 'forged-token-value-123456' }]) {
      assert.equal((await call('GET', { query: { view: 'dashboard' }, headers })).status, 401);
      assert.equal((await call('POST', { body: phoneLead(), headers })).status, 401);
    }
    assert.equal((await crm.listCrmLeads()).leads.length, 0);
  });

  it('fails closed when admin auth is not configured', async () => {
    const saved = process.env.ADMIN_DASH_PASSWORD;
    delete process.env.ADMIN_DASH_PASSWORD;
    try {
      assert.equal((await call('GET', { query: { view: 'dashboard' } })).status, 503);
    } finally { process.env.ADMIN_DASH_PASSWORD = saved; }
  });

  it('accepts writes only as JSON (no form-post CSRF) and rejects unknown actions', async () => {
    const form = await call('POST', { rawBody: 'action=create_lead', headers: { 'content-type': 'application/x-www-form-urlencoded' } });
    assert.equal(form.status, 415);
    assert.equal((await call('POST', { body: { action: 'delete_everything' } })).status, 400);
    assert.equal((await call('PUT', {})).status, 405);
  });

  it('never logs contact details', async () => {
    const lines = [];
    const orig = { warn: console.warn, error: console.error, log: console.log };
    for (const k of Object.keys(orig)) console[k] = (...a) => lines.push(a.map(String).join(' '));
    try {
      adminCrm.__setCrmDependenciesForTests({ findAccounts: async () => { throw new Error('db down'); } });
      await call('POST', { body: phoneLead() });
      await call('POST', { body: phoneLead() });
    } finally { Object.assign(console, orig); }
    const text = lines.join('\n');
    assert.ok(!text.includes(PHONE) && !text.includes('Example Caller'));
  });
});

describe('read-only customer overview', () => {
  const graph = {
    id: 'acct_overview_1',
    status: 'active',
    version: 3,
    profile: { displayName: 'Example Customer', email: 'customer@example.com', phone: '+12015550123', normalizedPhone: PHONE, normalizedEmail: 'customer@example.com' },
    addresses: [{ isDefault: true, line1: '1 Example Way', city: 'Hackensack', state: 'NJ', postalCode: '07601' }],
    consents: [{ channel: 'sms_transactional', status: 'granted' }],
    bookings: [],
  };
  const bookingsById = {
    bk_pg_1: { id: 'bk_pg_1', payLink: 'https://pay.example/secret', accessToken: 'tok_secret', address: '1 Example Way' },
    bk_blob_2: { id: 'bk_blob_2' },
  };
  const writes = [];
  const deps = (over = {}) => ({
    prisma: () => ({ __fake: true }),
    findAccounts: async (_p, q) => (q.normalizedPhone === PHONE ? [{ account: { id: graph.id }, profile: graph.profile }] : []),
    loadGraph: async (id) => (id === graph.id ? graph : null),
    listBookingIds: async () => ['bk_pg_1', 'bk_blob_2', 'bk_missing_3'],
    getBooking: async (id) => bookingsById[id] || null,
    projectBooking: (b) => ({
      id: b.id, status: 'completed', customerStatus: 'Completed', package: 'Interior Detail',
      vehicleLabel: '2019 Honda CR-V', preferredDate: b.id === 'bk_pg_1' ? '2026-11-02' : '2026-12-01',
      preferredTime: '8:00 AM', zipCode: '07601', payLink: b.payLink, address: b.address, accessToken: b.accessToken,
    }),
    postgresProjection: async (id) => (id === 'bk_pg_1' ? {
      approvedCents: 32900, settledCents: 32900, refundedCents: 0, remainingCents: 0, paymentStatus: 'paid', stripeReference: 'pi_secret',
    } : null),
    blobProjection: () => ({ approvedCents: 18900, settledCents: 0, remainingCents: 18900, paymentStatus: 'due' }),
    listVehicles: async () => [{ id: 'cv_1', label: 'Family SUV', category: 'suv', make: 'Honda', model: 'CR-V', notes: 'gate code 1234' }],
    isSuppressed: async () => false,
    projectAccount: require('../netlify/lib/customer-identity-projection').projectCustomerAccountForAdmin,
    listLeads: async () => ({ leads: [
      { leadId: 'lead_ov12345678', source: 'phone', createdAt: '2026-12-01T00:00:00Z', _private: { phone: PHONE }, crm: { status: 'quoted', version: 2, activities: [] } },
      { leadId: 'lead_other1234', source: 'sms', createdAt: '2026-12-02T00:00:00Z', _private: { phone: '2015550199' }, crm: { status: 'new', version: 1, activities: [] } },
    ] }),
    ...over,
  });

  it('combines identity, bookings, money, vehicles, consent and leads by account', async () => {
    const ov = await buildCustomerOverview({ customerAccountId: graph.id }, deps());
    assert.equal(ov.ok, true);
    assert.equal(ov.readOnly, true);
    assert.equal(ov.account.name, 'Example Customer');
    assert.equal(ov.account.defaultAddressZip, '07601');
    assert.equal(ov.account.consents.smsTransactional, 'granted');
    assert.equal(ov.consent.smsStopReceived, false);
    assert.deepEqual(ov.bookings.map((b) => b.id), ['bk_blob_2', 'bk_pg_1', 'bk_missing_3']);
    assert.equal(ov.bookings.find((b) => b.id === 'bk_pg_1').money.authority, 'postgres');
    assert.equal(ov.bookings.find((b) => b.id === 'bk_blob_2').money.authority, 'blob');
    assert.equal(ov.bookings.find((b) => b.id === 'bk_missing_3').missing, true);
    assert.deepEqual(ov.financialTotals, { settledCents: 32900, refundedCents: 0, outstandingCents: 18900, complete: true });
    assert.equal(ov.vehicles.length, 1);
    assert.deepEqual(ov.leads.map((l) => l.leadId), ['lead_ov12345678']);
    assert.equal(ov.sources.money, 'blob+postgres');
    assert.equal(writes.length, 0);
  });

  it('never exposes tokens, pay links, Stripe references, street address or normalized identifiers', async () => {
    const text = JSON.stringify(await buildCustomerOverview({ customerAccountId: graph.id }, deps()));
    for (const secret of ['tok_secret', 'pay.example', 'pi_secret', '1 Example Way', 'gate code', 'normalizedPhone', 'normalizedEmail', 'stripeReference', 'accessToken', 'payLink']) {
      assert.ok(!text.includes(secret), secret);
    }
    for (const f of BOOKING_FIELDS) assert.ok(!/token|link|address/i.test(f), f);
  });

  it('resolves a single account by phone; reports ambiguity without choosing', async () => {
    const one = await buildCustomerOverview({ phone: PHONE }, deps());
    assert.equal(one.account.customerAccountId, graph.id);
    const amb = await buildCustomerOverview({ phone: PHONE }, deps({
      findAccounts: async () => [{ account: { id: 'acct_1' }, profile: { displayName: 'One' } }, { account: { id: 'acct_2' }, profile: { displayName: 'Two' } }],
    }));
    assert.equal(amb.account, null);
    assert.deepEqual(amb.accountCandidates.map((c) => c.customerAccountId), ['acct_1', 'acct_2']);
  });

  it('phone without an account still shows garage and leads; database outage degrades cleanly', async () => {
    const noDb = await buildCustomerOverview({ phone: PHONE }, deps({ prisma: () => null }));
    assert.equal(noDb.ok, true);
    assert.equal(noDb.account, null);
    assert.equal(noDb.sources.identity, 'unavailable');
    assert.equal(noDb.vehicles.length, 1);
    assert.equal(noDb.leads.length, 1);
    const byId = await buildCustomerOverview({ customerAccountId: graph.id }, deps({ prisma: () => null }));
    assert.equal(byId.error, 'identity_unavailable');
    const missing = await buildCustomerOverview({ customerAccountId: 'acct_none' }, deps());
    assert.equal(missing.error, 'not_found');
  });

  it('GET customer view goes through admin auth and validates input', async () => {
    adminCrm.__setCrmDependenciesForTests({ findAccounts: fakeFindAccounts, overviewDeps: deps() });
    const ok = await call('GET', { query: { view: 'customer', customerAccountId: graph.id } });
    assert.equal(ok.status, 200);
    assert.equal(ok.body.account.customerAccountId, graph.id);
    assert.equal((await call('GET', { query: { view: 'customer' } })).body.error, 'customer_query_required');
    assert.equal((await call('GET', { query: { view: 'customer', phone: '12' } })).body.error, 'invalid_phone');
    assert.equal((await call('GET', { query: { view: 'customer', phone: PHONE }, headers: { 'x-admin-key': 'forged-token-value-123456' } })).status, 401);
  });

  it('overview source uses only read paths (no writes, no financial ensure/repair)', () => {
    const src = fs.readFileSync(path.join(ROOT, 'netlify/lib/crm-customer-overview.js'), 'utf8');
    for (const forbidden of ['ensureBookingFinancial', 'getSharedFinancialProjection', 'syncBlobCompatibility', '.setJSON(', '.set(', '.create(', '.update(', '.upsert(', '.delete(', 'linkBookingToAccount', 'resolveOrCreateCustomerAccount', 'saveVehiclesForOwner']) {
      assert.ok(!src.includes(forbidden), forbidden);
    }
  });
});

describe('scope guards', () => {
  it('CRM code adds no migrations, no external CRM, no new database client', () => {
    const files = ['netlify/lib/crm-leads.js', 'netlify/lib/crm-customer-overview.js', 'netlify/functions/admin-crm.js'];
    for (const f of files) {
      const src = fs.readFileSync(path.join(ROOT, f), 'utf8');
      for (const bad of ['hubspot', 'new PrismaClient', 'pg\'', 'fetch(', 'axios', 'twilio', 'resend', 'sendSms', 'sendEmail']) {
        assert.ok(!src.toLowerCase().includes(bad.toLowerCase()), `${f}: ${bad}`);
      }
    }
    const migrations = fs.readdirSync(path.join(ROOT, 'prisma/migrations')).filter((d) => /crm/i.test(d));
    assert.deepEqual(migrations, []);
  });
});
