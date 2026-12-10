'use strict';
// CRM Phase 1 — read-only customer overview for the owner.
//
// Combines, without copying or writing anything:
//   identity + consents   Postgres CustomerAccount graph (authority)
//   bookings              Blob `cd1-bookings` (authority for the schedule)
//   money                 Postgres ledger projection (read-only) when the
//                         booking has a financial row, else the Blob projection
//   vehicles              customer garage Blob (`cd1-customer-vehicles`)
//   SMS STOP              `cd1-sms-suppression`
//   CRM leads             `revenue-leads` (crm-leads.js)
//
// Every dependency is injectable so tests use synthetic data and never touch a
// real database or store. Output is an explicit allowlist: no tokens, no pay
// links, no Stripe references, no street address, no normalized identifiers.

const MAX_BOOKINGS = 50;

const BOOKING_FIELDS = Object.freeze([
  'id', 'appointmentPublicRef', 'status', 'customerStatus', 'package',
  'vehicleLabel', 'preferredDate', 'preferredTime', 'confirmedDate',
  'confirmedTime', 'zipCode',
]);

function defaultDeps() {
  return {
    prisma: () => require('./prisma').tryGetPrisma(),
    findAccounts: (prisma, q) => require('./customer-account-service').findAccountsByContact(prisma, q),
    loadGraph: (id, prisma) => require('./customer-account-service').loadCustomerAccountGraph(id, { prisma }),
    listBookingIds: (id, prisma) => require('./customer-account-service').listBookingIdsForAccount(id, { prisma }),
    getBooking: (id) => require('./ops-db').getBooking(id),
    projectBooking: (b) => require('./ops-schema').projectBookingForCustomer(b),
    postgresProjection: (id, prisma) => require('./db/payment-authority-service').getFinancialProjection(id, prisma),
    blobProjection: (b) => require('./payment-service').financialProjection(b),
    listVehicles: (phone) => require('./customer-vehicles').listVehiclesForOwner(phone),
    isSuppressed: (phone) => require('./sms-suppression').isPhoneSuppressed(phone),
    projectAccount: (graph, opts) => require('./customer-identity-projection').projectCustomerAccountForAdmin(graph, opts),
    listLeads: () => require('./crm-leads').listCrmLeads({ limit: 2000 }),
    projectLead: (l) => require('./crm-leads').projectLead(l),
  };
}

function pick(obj, fields) {
  const out = {};
  for (const f of fields) if (obj && obj[f] !== undefined && obj[f] !== null && obj[f] !== '') out[f] = obj[f];
  return out;
}

function cents(v) {
  const n = Number(v);
  return Number.isFinite(n) ? Math.max(0, Math.round(n)) : null;
}

function moneyView(p, authority) {
  if (!p) return null;
  return {
    authority,
    approvedCents: cents(p.approvedCents),
    settledCents: cents(p.settledCents),
    refundedCents: cents(p.refundedCents),
    remainingCents: cents(p.remainingCents),
    paymentStatus: p.paymentStatus || null,
  };
}

async function safe(fn, fallback) {
  try { return await fn(); } catch { return fallback; }
}

const FAILED = Symbol('failed');
// Like safe(), but tells "nothing there" (null) apart from "could not read".
async function attempt(fn) {
  try { return await fn(); } catch { return FAILED; }
}

function bookingSortKey(b) {
  return String(b.confirmedDate || b.preferredDate || '');
}

/**
 * @param {{ customerAccountId?: string, phone?: string }} query  normalized
 * @param {object} [deps] injectable dependencies (tests)
 */
async function buildCustomerOverview({ customerAccountId = null, phone = null } = {}, deps = {}) {
  const d = { ...defaultDeps(), ...deps };
  const prisma = await safe(() => d.prisma(), null);
  const sources = { identity: prisma ? 'postgres' : 'unavailable' };

  let accountId = customerAccountId ? String(customerAccountId) : null;
  let candidates = [];
  if (!accountId && phone && prisma) {
    const matches = await safe(() => d.findAccounts(prisma, { normalizedPhone: phone, normalizedEmail: null }), []);
    if (matches.length === 1) accountId = matches[0].account.id;
    else if (matches.length > 1) {
      candidates = matches.slice(0, 10).map((m) => ({
        customerAccountId: m.account.id,
        name: (m.profile && (m.profile.displayName || [m.profile.firstName, m.profile.lastName].filter(Boolean).join(' '))) || null,
      }));
    }
  }

  let account = null;
  let accountPhone = phone;
  if (accountId && prisma) {
    const graph = await safe(() => d.loadGraph(accountId, prisma), null);
    if (graph) {
      const bookingIds = await safe(() => d.listBookingIds(accountId, prisma), []);
      const projected = d.projectAccount(graph, { linkedBookingIds: bookingIds });
      account = {
        customerAccountId: projected.customerAccountId,
        name: projected.name,
        email: projected.email,
        phone: projected.phone,
        accountStatus: projected.accountStatus,
        defaultAddressCity: projected.defaultAddress ? projected.defaultAddress.city : null,
        defaultAddressZip: projected.defaultAddress ? projected.defaultAddress.postalCode : null,
        linkedBookingIds: bookingIds.slice(0, MAX_BOOKINGS),
        linkedBookingCount: bookingIds.length,
        consents: projected.consents,
      };
      accountPhone = (graph.profile && graph.profile.normalizedPhone) || accountPhone;
    } else if (customerAccountId) {
      return { ok: false, error: 'not_found' };
    }
  } else if (customerAccountId && !prisma) {
    return { ok: false, error: 'identity_unavailable' };
  }

  // Bookings and money (read-only).
  const bookings = [];
  let moneyAuthority = new Set();
  const ids = account ? account.linkedBookingIds : [];
  let moneyComplete = true;
  for (const id of ids) {
    const raw = await attempt(() => d.getBooking(id));
    if (raw === FAILED) { moneyComplete = false; bookings.push({ id, unavailable: true }); continue; }
    if (!raw) { bookings.push({ id, missing: true }); continue; }
    const proj = await safe(() => d.projectBooking(raw), {});
    let money = null;
    if (prisma) {
      const pg = await attempt(() => d.postgresProjection(id, prisma));
      if (pg === FAILED) {
        // The ledger is the money authority: when it cannot be read, the
        // Blob copy is NOT shown in its place (it may be stale).
        money = { authority: 'unavailable' };
        moneyComplete = false;
      } else if (pg) {
        money = moneyView(pg, 'postgres');
      }
    }
    if (!money) money = moneyView(await safe(() => d.blobProjection(raw), null), 'blob');
    if (money) moneyAuthority.add(money.authority);
    bookings.push({ ...pick(proj, BOOKING_FIELDS), id, money });
  }
  bookings.sort((a, b) => bookingSortKey(b).localeCompare(bookingSortKey(a)));

  const totals = bookings.reduce((t, b) => {
    if (!b.money) return t;
    t.settledCents += b.money.settledCents || 0;
    t.refundedCents += b.money.refundedCents || 0;
    t.outstandingCents += b.money.remainingCents || 0;
    return t;
  }, { settledCents: 0, refundedCents: 0, outstandingCents: 0 });
  totals.complete = moneyComplete;

  // Garage + STOP status keyed by phone.
  const vehiclesRaw = accountPhone ? await attempt(() => d.listVehicles(accountPhone)) : [];
  const vehicles = (vehiclesRaw === FAILED || !Array.isArray(vehiclesRaw) ? [] : vehiclesRaw)
    .map((v) => pick(v, ['id', 'label', 'category', 'year', 'make', 'model', 'color']));
  let smsSuppressed = null;
  if (accountPhone) smsSuppressed = await safe(async () => !!(await d.isSuppressed(accountPhone)), null);

  // CRM leads for this account or phone.
  const leadList = await attempt(() => d.listLeads());
  const allLeads = leadList === FAILED || !leadList ? [] : (leadList.leads || []);
  const leads = allLeads
    .map((l) => d.projectLead(l))
    .filter((l) => l && ((accountId && l.customerAccountId === accountId) || (accountPhone && l.phone === accountPhone)))
    .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));

  sources.bookings = 'blob';
  sources.money = moneyAuthority.size ? [...moneyAuthority].sort().join('+') : 'none';
  sources.vehicles = vehiclesRaw === FAILED ? 'unavailable' : 'blob';
  sources.leads = leadList === FAILED ? 'unavailable' : 'blob';
  sources.smsStop = accountPhone && smsSuppressed === null ? 'unavailable' : 'blob';
  if (!moneyComplete) sources.money = sources.money === 'none' ? 'unavailable' : `${sources.money}+unavailable`;

  return {
    ok: true,
    readOnly: true,
    query: { customerAccountId: customerAccountId || null, phone: phone || null },
    account,
    accountCandidates: candidates,
    bookings,
    financialTotals: totals,
    vehicles,
    consent: {
      account: account ? account.consents : null,
      smsStopReceived: smsSuppressed,
    },
    leads,
    sources,
  };
}

module.exports = { buildCustomerOverview, BOOKING_FIELDS };
