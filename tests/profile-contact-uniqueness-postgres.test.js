'use strict';

/**
 * Account contact factors stay unique on real PostgreSQL (disposable database
 * only): a new account never takes over a phone another account already holds,
 * so the holder keeps its two-factor ownership.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const TEST_URL = String(process.env.PORTAL_SCOPE_TEST_DATABASE_URL || process.env.DATABASE_URL || '').trim();
// Local or CI throwaway database only: loopback host and a *_ci / *test* name.
const localDisposable = /^postgres(ql)?:\/\/[^@/]*@(localhost|127\.0\.0\.1):\d+\/[a-z0-9_]*(_ci|test)[a-z0-9_]*(\?.*)?$/.test(TEST_URL);
const skip = localDisposable ? false : 'needs a local disposable PostgreSQL database';

const ROOT = path.resolve(__dirname, '..');
let prisma = null;

function load() {
  const { PrismaClient } = require('@prisma/client');
  const { PrismaPg } = require('@prisma/adapter-pg');
  prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: TEST_URL, max: 2 }) });
  require(path.join(ROOT, 'netlify/lib/prisma')).tryGetPrisma = () => prisma;
  return {
    svc: require(path.join(ROOT, 'netlify/lib/customer-account-service')),
    linkage: require(path.join(ROOT, 'netlify/lib/appointment-booking-linkage')),
  };
}

const OPTS = { allowPhoneOnly: false, createIfMissing: true, trustSessionAccountId: false, acceptBrowserAccountId: false };

test('a new account does not take over a phone another account holds', { skip }, async (t) => {
  delete process.env.CD1_CONFLICT_SAFE_ACCOUNT_LINK;
  const { svc, linkage } = load();
  t.after(async () => { await prisma.$disconnect(); });
  const run = `${Date.now().toString(36)}${Math.floor(Math.random() * 1e4)}`;
  const phone = `973555${String(1000 + Math.floor(Math.random() * 9000))}`;
  const holderEmail = `holder.${run}@example.test`;

  const holder = await svc.resolveOrCreateCustomerAccount({ verifiedEmail: holderEmail, verifiedPhone: phone }, { ...OPTS, prisma });
  assert.equal(holder.status, 'created');

  const other = await svc.resolveOrCreateCustomerAccount({ verifiedEmail: `other.${run}@example.test`, verifiedPhone: phone }, { ...OPTS, prisma });
  assert.ok(other.customerAccountId && other.customerAccountId !== holder.customerAccountId, 'a separate account for the other email');
  const otherProfile = await prisma.customerProfile.findUnique({ where: { customerAccountId: other.customerAccountId } });
  assert.equal(otherProfile.normalizedPhone, null, 'the held phone is not copied');
  assert.equal(otherProfile.phone, null);

  const holders = await prisma.customerProfile.count({ where: { normalizedPhone: svc.normalizePhone(phone) } });
  assert.equal(holders, 1, 'one profile per phone');
  assert.equal(await linkage.contactBelongsToAccount(prisma, { email: holderEmail, phone }, holder.customerAccountId), true, 'holder keeps two-factor ownership');

  const again = await svc.resolveOrCreateCustomerAccount({ verifiedEmail: holderEmail, verifiedPhone: phone }, { ...OPTS, prisma });
  assert.equal(again.customerAccountId, holder.customerAccountId);
  assert.equal(again.resolutionPath, 'email_and_phone');

  const audit = await prisma.auditEvent.findFirst({
    where: { action: 'customer_account.created', detail: { path: ['customerAccountId'], equals: other.customerAccountId } },
  }).catch(() => null);
  if (audit) assert.equal(audit.detail.phoneWithheld, true);
});

test('simultaneous creations with one phone leave it on a single profile', { skip }, async (t) => {
  delete process.env.CD1_CONFLICT_SAFE_ACCOUNT_LINK;
  const { svc } = load();
  t.after(async () => { await prisma.$disconnect(); });
  for (let round = 0; round < 3; round += 1) {
    const run = `${Date.now().toString(36)}${round}${Math.floor(Math.random() * 1e4)}`;
    const phone = `862555${String(1000 + Math.floor(Math.random() * 9000))}`;
    const results = await Promise.all(Array.from({ length: 6 }, (_, i) => svc.resolveOrCreateCustomerAccount(
      { verifiedEmail: `parallel${i}.${run}@example.test`, verifiedPhone: phone },
      { ...OPTS, prisma }
    )));
    assert.equal(new Set(results.map((r) => r.customerAccountId).filter(Boolean)).size, 6, 'one account per e-mail');
    const withPhone = await prisma.customerProfile.count({ where: { normalizedPhone: svc.normalizePhone(phone) } });
    assert.equal(withPhone, 1, `round ${round}: the phone sits on exactly one profile`);
  }
});
