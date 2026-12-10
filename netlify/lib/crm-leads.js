'use strict';
// CRM Phase 1 — owner-entered leads (phone, SMS, referral, other) with contact
// history, estimated value and follow-up date.
//
// Storage: the existing private `revenue-leads` Blob store. No new database,
// no migration, no external CRM. A manual lead uses the same top-level shape
// as website leads (leadId, source, _private contact, expiresAt) and adds a
// `crm` block. Identity authority stays with Postgres CustomerAccount: a lead
// only *references* an account the owner explicitly chose; nothing is merged.
//
// Keys inside `revenue-leads`:
//   <leadId>                 lead record (leadId = lead_*)
//   crm/claim/phone/<hash>   open-lead uniqueness claim (create-only)
//   crm/claim/email/<hash>   open-lead uniqueness claim (create-only)
//   crm/idem/<key>           create idempotency (create-only)
//   crm/index/<leadId>       listing index for CRM leads (small marker)
//
// Concurrency: claims and idempotency use create-only writes (onlyIfNew);
// lead updates use compare-and-swap on the Blob etag (onlyIfMatch) plus the
// caller's expectedVersion, so concurrent edits never overwrite each other.

const crypto = require('crypto');
const {
  getRevenueStore,
  retentionExpiresAt,
  generateOpaqueId,
} = require('./revenue-store');
const { LOST_REASONS } = require('./revenue-household');
const { normalizeUsPhoneDigits } = require('./phone-auth');

const SOURCES = Object.freeze(['phone', 'sms', 'referral', 'gbp', 'walk_in', 'other']);
const STATUSES = Object.freeze(['new', 'contacted', 'quoted', 'follow_up', 'won', 'lost']);
const CLOSED = new Set(['won', 'lost']);
const ACTIVITY_KINDS = Object.freeze(['call_note', 'sms_note', 'note']);
const SYSTEM_ACTIVITY_KINDS = Object.freeze([
  'created', 'status_change', 'follow_up_set', 'value_change', 'account_link',
  // CRM Phase 2 (assisted booking), written by the server only:
  'proposal_created', 'proposal_link_reissued', 'proposal_cancelled',
  'proposal_expired', 'proposal_unavailable', 'proposal_accepted',
  'proposal_delivered', 'assisted_booking_created',
]);
const MAX_ACTIVITIES = 200;
const MAX_TEXT = 500;
const MAX_VALUE_CENTS = 5_000_000; // $50,000 ceiling for an estimate
const ACTOR = 'owner'; // single owner login; multi-staff is out of scope
const TIME_ZONE = 'America/New_York';

let storeOverrides = null;

function __setCrmStoresForTests(stores) {
  storeOverrides = stores || null;
}

async function leadsStore() {
  if (storeOverrides && storeOverrides.leads) return storeOverrides.leads;
  return getRevenueStore('leads');
}

async function auditStore() {
  if (storeOverrides && storeOverrides.audit) return storeOverrides.audit;
  return getRevenueStore('adminAudit');
}

class CrmError extends Error {
  constructor(code, status = 400, extra = {}) {
    super(code);
    this.code = code;
    this.status = status;
    Object.assign(this, extra);
  }
}

// ── normalization ────────────────────────────────────────────────────────────

function cleanText(v, max = MAX_TEXT) {
  return String(v == null ? '' : v).replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '').trim().slice(0, max);
}

function normalizeEmail(raw) {
  const email = String(raw || '').trim().toLowerCase();
  if (!email) return null;
  if (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new CrmError('invalid_email');
  return email;
}

function normalizePhone(raw) {
  const s = String(raw || '').trim();
  if (!s) return null;
  const digits = normalizeUsPhoneDigits(s);
  if (!digits) throw new CrmError('invalid_phone');
  return digits;
}

function normalizeZip(raw) {
  const s = String(raw || '').trim();
  if (!s) return null;
  if (!/^\d{5}(-\d{4})?$/.test(s)) throw new CrmError('invalid_zip');
  return s.slice(0, 5);
}

function normalizeDate(raw) {
  if (raw == null || raw === '') return null;
  const s = String(raw).trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) throw new CrmError('invalid_follow_up_date');
  const d = new Date(`${s}T12:00:00Z`);
  if (Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== s) throw new CrmError('invalid_follow_up_date');
  return s;
}

function normalizeValueCents(raw) {
  if (raw == null || raw === '') return null;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0 || n > MAX_VALUE_CENTS) throw new CrmError('invalid_estimated_value');
  return n;
}

function todayInBusinessZone(now = new Date()) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: TIME_ZONE, year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
}

function contactHash(v) {
  return crypto.createHash('sha256').update(`cd1-crm-claim|${v}`).digest('hex').slice(0, 40);
}

function claimKeys({ phone, email }) {
  const keys = [];
  // Hashed so key names carry no contact details (keys appear in listings).
  if (phone) keys.push(`crm/claim/phone/${contactHash(phone)}`);
  if (email) keys.push(`crm/claim/email/${contactHash(email)}`);
  return keys;
}

// ── storage primitives ───────────────────────────────────────────────────────

async function readWithEtag(store, key) {
  if (typeof store.getWithMetadata === 'function') {
    const res = await store.getWithMetadata(key, { type: 'json', consistency: 'strong' });
    if (!res) return { value: null, etag: null };
    return { value: res.data == null ? null : res.data, etag: res.etag || null };
  }
  const value = await store.get(key, { type: 'json' });
  return { value: value == null ? null : value, etag: null };
}

async function readJson(store, key) {
  const raw = await store.get(key, { type: 'json', consistency: 'strong' });
  return raw == null ? null : raw;
}

function writeApplied(result) {
  if (result == null) return true; // older adapters return undefined on success
  if (typeof result === 'object' && 'modified' in result) return !!result.modified;
  return true;
}

async function createOnly(store, key, value) {
  const result = await store.setJSON(key, value, { onlyIfNew: true });
  return writeApplied(result);
}

async function casWrite(store, key, value, etag) {
  if (!etag) throw new CrmError('storage_unavailable', 503);
  const result = await store.setJSON(key, value, { onlyIfMatch: etag });
  return writeApplied(result);
}

async function audit(action, meta) {
  // PII-free audit trail next to the existing Revenue Ops admin audit.
  try {
    const store = await auditStore();
    const id = generateOpaqueId('aud');
    await store.setJSON(id, { id, adminUser: ACTOR, action, meta: meta || {}, at: new Date().toISOString() });
  } catch (e) {
    console.warn('[crm-leads] audit write failed', String(e && e.message || e).slice(0, 80));
  }
}

// A claim normally points at an open lead with the same contact. It is stale
// when that lead no longer exists (a create crashed between claim and record;
// only after CLAIM_GRACE_MS, so an in-flight create is never stolen), is
// closed (a release failed) or no longer carries that contact. A stale claim
// is taken over with compare-and-swap on its etag: two recoveries cannot both win.
const CLAIM_GRACE_MS = 2 * 60 * 1000;

function leadHoldsKey(lead, key) {
  if (!isCrmLead(lead) || CLOSED.has(lead.crm.status)) return false;
  const p = lead._private || {};
  return claimKeys({ phone: p.phone, email: p.email }).includes(key);
}

async function acquireClaim(store, key, leadId, nowIso) {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    if (await createOnly(store, key, { leadId, at: nowIso })) return { ok: true };
    const { value: claim, etag } = await readWithEtag(store, key);
    if (!claim) continue; // released meanwhile: try the create again
    if (claim.leadId === leadId) return { ok: true };
    const holder = claim.leadId ? await readJson(store, claim.leadId) : null;
    if (leadHoldsKey(holder, key)) return { ok: false, holderLeadId: claim.leadId };
    const ageMs = Date.now() - Date.parse(claim.at || '');
    if (!holder && !(ageMs > CLAIM_GRACE_MS)) return { ok: false, holderLeadId: claim.leadId, inProgress: true };
    if (!etag) return { ok: false, holderLeadId: claim.leadId };
    const took = await casWrite(store, key, { leadId, at: nowIso, recoveredFrom: claim.leadId || null }, etag);
    if (took) {
      await audit('crm_claim_recovered', {
        leadId,
        staleLeadId: claim.leadId || null,
        reason: !holder ? 'holder_missing' : (isCrmLead(holder) && CLOSED.has(holder.crm.status) ? 'holder_closed' : 'contact_changed'),
      });
      return { ok: true, recovered: true };
    }
  }
  return { ok: false };
}

// ── projections ──────────────────────────────────────────────────────────────

function isCrmLead(lead) {
  return !!(lead && lead.crm && typeof lead.crm === 'object');
}

function projectLead(lead, { today = todayInBusinessZone() } = {}) {
  if (!isCrmLead(lead)) return null;
  const c = lead.crm;
  const p = lead._private || {};
  const open = !CLOSED.has(c.status);
  return {
    leadId: lead.leadId,
    source: lead.source,
    status: c.status,
    lostReason: c.lostReason || null,
    open,
    name: p.name || null,
    phone: p.phone || null,
    email: p.email || null,
    zip: p.zip || null,
    vehicleSummary: c.vehicleSummary || null,
    estimatedValueCents: c.estimatedValueCents == null ? null : c.estimatedValueCents,
    nextFollowUpDate: c.nextFollowUpDate || null,
    followUpDue: !!(open && c.nextFollowUpDate && c.nextFollowUpDate <= today),
    followUpOverdue: !!(open && c.nextFollowUpDate && c.nextFollowUpDate < today),
    customerAccountId: c.customerAccountId || null,
    version: c.version,
    activityCount: Array.isArray(c.activities) ? c.activities.length : 0,
    createdAt: lead.createdAt,
    updatedAt: lead.updatedAt,
  };
}

function projectLeadDetail(lead, opts) {
  const base = projectLead(lead, opts);
  if (!base) return null;
  return {
    ...base,
    activities: (lead.crm.activities || []).slice().reverse().map((a) => ({
      id: a.id, at: a.at, kind: a.kind, body: a.body || '', actor: a.actor,
      ...(a.from !== undefined ? { from: a.from } : {}),
      ...(a.to !== undefined ? { to: a.to } : {}),
    })),
  };
}

function activity(kind, body, extra = {}) {
  return { id: generateOpaqueId('act'), at: new Date().toISOString(), kind, body: cleanText(body), actor: ACTOR, ...extra };
}

// ── reads ────────────────────────────────────────────────────────────────────

async function getLead(leadId) {
  const id = String(leadId || '');
  if (!/^lead_[A-Za-z0-9_-]{8,40}$/.test(id)) return null;
  const store = await leadsStore();
  const lead = await readJson(store, id);
  return isCrmLead(lead) ? lead : null;
}

async function listCrmLeads({ limit = 500 } = {}) {
  const store = await leadsStore();
  const keys = [];
  const cap = Math.min(Math.max(Number(limit) || 500, 1), 2000);
  const paged = store.list({ prefix: 'crm/index/', paginate: true });
  for await (const page of paged) {
    for (const blob of (page && page.blobs) || []) {
      keys.push(String(blob.key).slice('crm/index/'.length));
      if (keys.length >= cap) break;
    }
    if (keys.length >= cap) break;
  }
  const leads = await Promise.all(keys.map((k) => readJson(store, k).catch(() => null)));
  return { leads: leads.filter(isCrmLead), truncated: keys.length >= cap };
}

/**
 * Existing-customer and existing-lead lookup used before creating a lead.
 * `findAccounts` resolves CustomerAccount matches (Postgres authority); it is
 * injected so the lookup degrades to "unavailable" instead of failing when the
 * database is not configured, and so tests never touch a real database.
 */
async function lookupContact({ phone, email }, { findAccounts } = {}) {
  const p = normalizePhone(phone);
  const e = normalizeEmail(email);
  if (!p && !e) throw new CrmError('contact_required');
  const store = await leadsStore();

  const openLeads = [];
  for (const key of claimKeys({ phone: p, email: e })) {
    const claim = await readJson(store, key);
    if (claim && claim.leadId && !openLeads.some((l) => l.leadId === claim.leadId)) {
      const lead = await readJson(store, claim.leadId);
      if (isCrmLead(lead) && !CLOSED.has(lead.crm.status)) openLeads.push(projectLead(lead));
    }
  }

  let websiteLead = null;
  for (const key of [e && `email:${e}`, p && `phone:${p}`].filter(Boolean)) {
    const ref = await readJson(store, key).catch(() => null);
    if (ref && ref.leadId) { websiteLead = { leadId: ref.leadId }; break; }
  }

  let accounts = { status: 'unavailable', matches: [] };
  if (typeof findAccounts === 'function') {
    try {
      const matches = await findAccounts({ normalizedPhone: p, normalizedEmail: e });
      accounts = {
        status: matches.length === 0 ? 'none' : (matches.length === 1 ? 'one' : 'ambiguous'),
        matches: matches.slice(0, 10).map((m) => ({
          customerAccountId: m.account.id,
          name: (m.profile && (m.profile.displayName
            || [m.profile.firstName, m.profile.lastName].filter(Boolean).join(' '))) || null,
          phone: (m.profile && m.profile.phone) || null,
          email: (m.profile && m.profile.email) || null,
          matchedOn: [
            p && m.profile && m.profile.normalizedPhone === p ? 'phone' : null,
            e && m.profile && m.profile.normalizedEmail === e ? 'email' : null,
          ].filter(Boolean),
        })),
      };
    } catch (err) {
      console.warn('[crm-leads] account lookup unavailable', String(err && err.message || err).slice(0, 80));
    }
  }

  return { phone: p, email: e, openLeads, websiteLead, accounts };
}

// ── writes ───────────────────────────────────────────────────────────────────

// Delete a claim only while it still names this lead (never another lead's).
async function releaseClaimKey(store, key, leadId) {
  try {
    const claim = await readJson(store, key);
    if (claim && claim.leadId === leadId) await store.delete(key);
  } catch (e) {
    // A claim left behind is recovered later (acquireClaim: holder closed/missing).
    console.warn('[crm-leads] claim release failed', String(e && e.message || e).slice(0, 80));
  }
}

async function releaseClaims(store, lead) {
  const p = lead._private || {};
  for (const key of claimKeys({ phone: p.phone, email: p.email })) await releaseClaimKey(store, key, lead.leadId);
}

/**
 * Create a manual lead.
 *
 * Duplicate prevention:
 *  - an open CRM lead on the same phone/email → 409 duplicate_open_lead
 *    (atomic create-only claim, so two concurrent creates cannot both win);
 *  - existing CustomerAccount match(es) → the owner must either pick one
 *    (`customerAccountId`, which must be among the matches) or explicitly
 *    confirm a separate lead (`confirmNoAccountLink: true`). Never auto-merged.
 */
async function createManualLead(input = {}, { findAccounts } = {}) {
  const source = String(input.source || '').toLowerCase();
  if (!SOURCES.includes(source)) throw new CrmError('invalid_source');
  const name = cleanText(input.name, 120) || null;
  const phone = normalizePhone(input.phone);
  const email = normalizeEmail(input.email);
  if (!phone && !email) throw new CrmError('contact_required');
  const zip = normalizeZip(input.zip);
  const estimatedValueCents = normalizeValueCents(input.estimatedValueCents);
  const nextFollowUpDate = normalizeDate(input.nextFollowUpDate);
  const vehicleSummary = cleanText(input.vehicleSummary, 160) || null;
  const note = cleanText(input.note);
  const idempotencyKey = cleanText(input.idempotencyKey, 80);
  if (idempotencyKey && !/^[A-Za-z0-9_.:-]{8,80}$/.test(idempotencyKey)) throw new CrmError('invalid_idempotency_key');

  const store = await leadsStore();

  if (idempotencyKey) {
    const prior = await readJson(store, `crm/idem/${idempotencyKey}`);
    if (prior && prior.leadId) {
      const lead = await readJson(store, prior.leadId);
      if (isCrmLead(lead)) return { lead: projectLeadDetail(lead), replayed: true };
    }
  }

  const lookup = await lookupContact({ phone, email }, { findAccounts });
  if (lookup.openLeads.length) {
    throw new CrmError('duplicate_open_lead', 409, { existing: lookup.openLeads });
  }

  let customerAccountId = null;
  const requested = cleanText(input.customerAccountId, 64);
  if (requested) {
    if (lookup.accounts.status === 'unavailable') throw new CrmError('customer_lookup_unavailable', 503, { accounts: lookup.accounts });
    if (!lookup.accounts.matches.some((m) => m.customerAccountId === requested)) {
      throw new CrmError('customer_account_not_matched', 409, { accounts: lookup.accounts });
    }
    customerAccountId = requested;
  } else if (lookup.accounts.matches.length && input.confirmNoAccountLink !== true) {
    throw new CrmError('existing_customer_match', 409, { accounts: lookup.accounts });
  } else if (lookup.accounts.status === 'unavailable' && input.confirmNoAccountLink !== true) {
    // Customer identity could not be checked: never assume "new customer"
    // silently. The owner may retry later or save it unlinked on purpose.
    throw new CrmError('customer_lookup_unavailable', 409, { accounts: lookup.accounts });
  }

  const leadId = generateOpaqueId('lead');
  const now = new Date().toISOString();
  const keys = claimKeys({ phone, email });
  const claimed = [];
  for (const key of keys) {
    const got = await acquireClaim(store, key, leadId, now);
    if (!got.ok) {
      for (const k of claimed) await releaseClaimKey(store, k, leadId);
      const again = await lookupContact({ phone, email }, {});
      throw new CrmError('duplicate_open_lead', 409, {
        existing: again.openLeads,
        ...(got.inProgress ? { retryable: true } : {}),
      });
    }
    claimed.push(key);
  }

  const activities = [activity('created', '', { source })];
  if (note) activities.push(activity(source === 'sms' ? 'sms_note' : (source === 'phone' ? 'call_note' : 'note'), note));
  const lead = {
    leadId,
    householdId: null,
    source,
    campaign: null,
    marketingConsent: false,
    smsConsent: false,
    emailConsent: false,
    transactionalConsent: false,
    createdAt: now,
    updatedAt: now,
    expiresAt: retentionExpiresAt('leads'),
    _private: { name, email, phone, zip },
    crm: {
      kind: 'manual',
      status: 'new',
      lostReason: null,
      estimatedValueCents,
      nextFollowUpDate,
      vehicleSummary,
      customerAccountId,
      version: 1,
      activities,
    },
  };

  try {
    if (!(await createOnly(store, leadId, lead))) throw new CrmError('storage_conflict', 409);
    await store.setJSON(`crm/index/${leadId}`, { leadId, at: now });
    if (idempotencyKey) await createOnly(store, `crm/idem/${idempotencyKey}`, { leadId, at: now });
  } catch (e) {
    for (const k of claimed) await releaseClaimKey(store, k, leadId);
    await store.delete(leadId).catch(() => {});
    throw e instanceof CrmError ? e : new CrmError('storage_unavailable', 503);
  }

  await audit('crm_lead_created', {
    leadId, source, linkedAccount: !!customerAccountId,
    hasValue: estimatedValueCents != null, hasFollowUp: !!nextFollowUpDate,
  });
  return { lead: projectLeadDetail(lead), replayed: false };
}

/**
 * Apply an owner change to a lead with optimistic concurrency.
 * patch: { status, lostReason, estimatedValueCents, nextFollowUpDate,
 *          activity: { kind, body }, customerAccountId }
 */
async function updateLead(leadId, expectedVersion, patch = {}, { findAccounts } = {}) {
  const id = String(leadId || '');
  if (!/^lead_[A-Za-z0-9_-]{8,40}$/.test(id)) throw new CrmError('not_found', 404);
  const expected = Number(expectedVersion);
  if (!Number.isInteger(expected) || expected < 1) throw new CrmError('expected_version_required');

  const store = await leadsStore();
  const { value: lead, etag } = await readWithEtag(store, id);
  if (!isCrmLead(lead)) throw new CrmError('not_found', 404);
  if (lead.crm.version !== expected) {
    throw new CrmError('version_conflict', 409, { current: projectLead(lead) });
  }

  const next = JSON.parse(JSON.stringify(lead));
  const c = next.crm;
  const changed = [];
  const added = [];

  if (patch.status !== undefined) {
    const status = String(patch.status || '').toLowerCase();
    if (!STATUSES.includes(status)) throw new CrmError('invalid_status');
    let lostReason = null;
    if (status === 'lost') {
      lostReason = String(patch.lostReason || '').toLowerCase();
      if (!LOST_REASONS.includes(lostReason)) throw new CrmError('lost_reason_required');
    }
    if (status !== c.status || lostReason !== (c.lostReason || null)) {
      if (CLOSED.has(c.status) && !CLOSED.has(status)) {
        // Reopening must re-claim the contact so it cannot shadow a newer open lead.
        const p = next._private || {};
        for (const key of claimKeys({ phone: p.phone, email: p.email })) {
          const owner = await readJson(store, key);
          if (owner && owner.leadId && owner.leadId !== id) {
            const holder = await readJson(store, owner.leadId);
            if (leadHoldsKey(holder, key)) {
              throw new CrmError('duplicate_open_lead', 409, { existing: [{ leadId: owner.leadId }] });
            }
          }
        }
      }
      added.push(activity('status_change', lostReason ? `lost: ${lostReason}` : '', { from: c.status, to: status }));
      c.status = status;
      c.lostReason = lostReason;
      changed.push('status');
    }
  }

  if (patch.estimatedValueCents !== undefined) {
    const v = normalizeValueCents(patch.estimatedValueCents);
    if (v !== (c.estimatedValueCents == null ? null : c.estimatedValueCents)) {
      added.push(activity('value_change', '', { from: c.estimatedValueCents == null ? null : c.estimatedValueCents, to: v }));
      c.estimatedValueCents = v;
      changed.push('estimatedValue');
    }
  }

  if (patch.nextFollowUpDate !== undefined) {
    const d = normalizeDate(patch.nextFollowUpDate);
    if (d !== (c.nextFollowUpDate || null)) {
      added.push(activity('follow_up_set', '', { from: c.nextFollowUpDate || null, to: d }));
      c.nextFollowUpDate = d;
      changed.push('followUp');
    }
  }

  if (patch.customerAccountId !== undefined) {
    const requested = cleanText(patch.customerAccountId, 64) || null;
    if (requested !== (c.customerAccountId || null)) {
      if (requested) {
        const p = next._private || {};
        const lookup = await lookupContact({ phone: p.phone, email: p.email }, { findAccounts });
        if (lookup.accounts.status === 'unavailable') throw new CrmError('customer_lookup_unavailable', 503, { accounts: lookup.accounts });
        if (!lookup.accounts.matches.some((m) => m.customerAccountId === requested)) {
          throw new CrmError('customer_account_not_matched', 409, { accounts: lookup.accounts });
        }
      }
      added.push(activity('account_link', '', { from: c.customerAccountId || null, to: requested }));
      c.customerAccountId = requested;
      changed.push('customerAccount');
    }
  }

  if (patch.activity) {
    const kind = String(patch.activity.kind || '').toLowerCase();
    if (!ACTIVITY_KINDS.includes(kind)) throw new CrmError('invalid_activity_kind');
    const body = cleanText(patch.activity.body);
    if (!body) throw new CrmError('activity_body_required');
    added.push(activity(kind, body));
    changed.push('activity');
    if (c.status === 'new' && patch.status === undefined) {
      added.push(activity('status_change', '', { from: 'new', to: 'contacted' }));
      c.status = 'contacted';
    }
  }

  if (!added.length) return { lead: projectLeadDetail(lead), changed: [] };

  c.activities = (c.activities || []).concat(added).slice(-MAX_ACTIVITIES);
  c.version = expected + 1;
  next.updatedAt = new Date().toISOString();

  const reopening = CLOSED.has(lead.crm.status) && !CLOSED.has(c.status);
  const reclaimed = [];
  if (reopening) {
    const p = next._private || {};
    for (const key of claimKeys({ phone: p.phone, email: p.email })) {
      const got = await acquireClaim(store, key, id, next.updatedAt);
      if (!got.ok) {
        for (const k of reclaimed) await releaseClaimKey(store, k, id);
        throw new CrmError('duplicate_open_lead', 409, got.holderLeadId ? { existing: [{ leadId: got.holderLeadId }] } : {});
      }
      reclaimed.push(key);
    }
  }

  if (!(await casWrite(store, id, next, etag))) {
    // Still closed: release the fresh claims so the contact is not blocked.
    for (const k of reclaimed) await releaseClaimKey(store, k, id);
    const fresh = await readJson(store, id);
    throw new CrmError('version_conflict', 409, { current: projectLead(fresh) });
  }
  if (CLOSED.has(c.status) && !CLOSED.has(lead.crm.status)) await releaseClaims(store, next);

  await audit('crm_lead_updated', { leadId: id, changed, version: c.version, status: c.status });
  return { lead: projectLeadDetail(next), changed };
}

/**
 * Server-side lead event (assisted booking): append a system activity and,
 * optionally, move the status (only from `onlyFrom` when given). Same CAS
 * as owner edits; retried on a concurrent edit, never overwrites one.
 */
async function recordLeadEvent(leadId, { kind, body = '', extra = {}, status = null, onlyFrom = null } = {}) {
  if (!SYSTEM_ACTIVITY_KINDS.includes(kind)) throw new CrmError('invalid_activity_kind');
  const id = String(leadId || '');
  if (!/^lead_[A-Za-z0-9_-]{8,40}$/.test(id)) return { ok: false, error: 'not_found' };
  const store = await leadsStore();
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const { value: lead, etag } = await readWithEtag(store, id);
    if (!isCrmLead(lead)) return { ok: false, error: 'not_found' };
    const next = JSON.parse(JSON.stringify(lead));
    const c = next.crm;
    const added = [activity(kind, cleanText(body), extra)];
    if (status && STATUSES.includes(status) && c.status !== status && (!onlyFrom || onlyFrom.includes(c.status))) {
      added.push(activity('status_change', '', { from: c.status, to: status }));
      c.status = status;
      c.lostReason = null;
    }
    c.activities = (c.activities || []).concat(added).slice(-MAX_ACTIVITIES);
    c.version = (Number(c.version) || 1) + 1;
    next.updatedAt = new Date().toISOString();
    if (await casWrite(store, id, next, etag)) {
      if (CLOSED.has(c.status) && !CLOSED.has(lead.crm.status)) await releaseClaims(store, next);
      return { ok: true, lead: next };
    }
  }
  return { ok: false, error: 'version_conflict' };
}

// ── dashboard ────────────────────────────────────────────────────────────────

function buildDashboard(leads, { now = new Date() } = {}) {
  const today = todayInBusinessZone(now);
  const rows = leads.map((l) => projectLead(l, { today })).filter(Boolean);
  const open = rows.filter((r) => r.open);
  const byStatus = Object.fromEntries(STATUSES.map((s) => [s, 0]));
  const bySource = Object.fromEntries(SOURCES.map((s) => [s, 0]));
  for (const r of rows) {
    byStatus[r.status] = (byStatus[r.status] || 0) + 1;
    if (r.open) bySource[r.source] = (bySource[r.source] || 0) + 1;
  }
  const followUpsDue = open
    .filter((r) => r.followUpDue)
    .sort((a, b) => a.nextFollowUpDate.localeCompare(b.nextFollowUpDate) || a.createdAt.localeCompare(b.createdAt));
  const opportunities = open.slice().sort((a, b) =>
    (b.estimatedValueCents || 0) - (a.estimatedValueCents || 0)
    || String(a.nextFollowUpDate || '9999').localeCompare(String(b.nextFollowUpDate || '9999'))
    || b.createdAt.localeCompare(a.createdAt));
  const noFollowUp = open.filter((r) => !r.nextFollowUpDate).length;
  return {
    today,
    timeZone: TIME_ZONE,
    totals: {
      open: open.length,
      openValueCents: open.reduce((s, r) => s + (r.estimatedValueCents || 0), 0),
      followUpsDue: followUpsDue.length,
      followUpsOverdue: followUpsDue.filter((r) => r.followUpOverdue).length,
      openWithoutFollowUp: noFollowUp,
      won: byStatus.won,
      lost: byStatus.lost,
    },
    byStatus,
    openBySource: bySource,
    followUpsDue,
    opportunities,
  };
}

function hashForLog(v) {
  return crypto.createHash('sha256').update(String(v || '')).digest('hex').slice(0, 8);
}

module.exports = {
  CLAIM_GRACE_MS,
  SOURCES,
  STATUSES,
  ACTIVITY_KINDS,
  SYSTEM_ACTIVITY_KINDS,
  LOST_REASONS,
  CrmError,
  todayInBusinessZone,
  lookupContact,
  createManualLead,
  updateLead,
  getLead,
  listCrmLeads,
  projectLead,
  projectLeadDetail,
  buildDashboard,
  hashForLog,
  recordLeadEvent,
  // storage primitives shared with crm-assisted-booking (same store, same contract)
  leadsStore,
  readWithEtag,
  readJson,
  createOnly,
  casWrite,
  audit,
  __setCrmStoresForTests,
};
