'use strict';

const { describe, it, beforeEach, afterEach, mock } = require('node:test');
const assert = require('node:assert/strict');
const { createCasMemoryStore } = require('./helpers/cas-memory-store');

const ENV = { CONTEXT: 'production', PUBLIC_SITE_URL: 'https://cardetail1.com', ADMIN_QUICK_OPS_SECRET: 'test-admin-quick-ops-secret-32ch' };
const saved = {};
for (const key of Object.keys(ENV)) { saved[key] = process.env[key]; process.env[key] = ENV[key]; }

const security = require('../netlify/lib/tech-security');
security.verifyAdminKey = async (headers) => (headers['x-admin-key'] === 'good' ? { ok: true } : { ok: false, error: 'unauthorized' });
const T = require('../netlify/lib/admin-quick-ops-token');
const { setBookingStoreOverride } = require('../netlify/lib/booking-repository');
const { handler } = require('../netlify/functions/admin-quick-ops');

const HOUR = 3600 * 1000;
const START = Date.parse('2026-12-20T15:00:00Z');
const booking = (id, over = {}) => ({
  id, firstName: 'Test', lastName: 'Owner', phone: '+12015550177', package: 'Truck Detail',
  confirmedDate: '2026-12-22', preferredDate: '2026-12-22', confirmedTimeWindow: '9:00 AM - 10:00 AM',
  status: 'Confirmed', appointmentStatus: 'confirmed', jobStatus: 'confirmed', bookingVersion: 1,
  totalPrice: 740, approvedFinalAmount: 740, changeRequests: [], ...over,
});
let tokens;
let sessions;
let bookings;
const call = (httpMethod, path, { cookie, admin, body, html } = {}) => handler({
  httpMethod, path, body: body ? JSON.stringify(body) : '',
  headers: { host: 'cardetail1.com', accept: html ? 'text/html' : 'application/json', ...(cookie ? { cookie } : {}), ...(admin ? { 'x-admin-key': admin } : {}) },
});
const open = (token) => call('GET', `/ops/q/${token}`);
const at = (hours) => mock.timers.setTime(START + hours * HOUR);
const mint = () => T.createQuickOpsToken({ bookingId: 'A' });
const openFromBoard = (admin, bookingId = 'A') => call('POST', '/.netlify/functions/admin-quick-ops', { admin, body: { action: 'open_from_admin', bookingId } });

beforeEach(() => {
  mock.timers.enable({ apis: ['Date'], now: START });
  tokens = createCasMemoryStore();
  sessions = createCasMemoryStore();
  bookings = createCasMemoryStore({ A: booking('A'), B: booking('B', { firstName: 'Second' }) });
  T.setQuickOpsStoreFactories({ tokenStore: () => tokens, sessionStore: () => sessions });
  setBookingStoreOverride(bookings);
});
afterEach(() => {
  mock.timers.reset();
  T.resetQuickOpsStoreFactories();
  setBookingStoreOverride(null);
});
process.on('exit', () => {
  for (const [key, value] of Object.entries(saved)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
});

describe('admin Quick Ops link windows', () => {
  it('keeps the 48 h link and 2 h session limits', async () => {
    const { token } = await mint();
    const opened = await open(token);
    const cookie = opened.headers['Set-Cookie'].split(';')[0];
    at(1.9);
    assert.equal((await call('GET', '/ops/q', { cookie })).statusCode, 200);
    at(2.1);
    assert.equal((await call('GET', '/ops/q', { cookie })).statusCode, 401);
    at(47.9);
    assert.equal((await open(token)).statusCode, 302);
    at(48.1);
    assert.equal((await open(token)).statusCode, 410);
  });

  it('an expired link stays dead after a new alert', async () => {
    const old = await mint();
    at(48.1);
    const next = await mint();
    assert.notEqual(next.token, old.token);
    assert.equal((await open(next.token)).statusCode, 302);
    assert.equal((await open(old.token)).statusCode, 410);
  });

  it('repeats the same URL inside a window, and never sends one about to expire', async () => {
    const first = await mint();
    at(23);
    assert.equal((await mint()).opsUrl, first.opsUrl);
    at(47);
    const late = await mint();
    assert.equal(Date.parse(late.expiresAt) - Date.now(), 48 * HOUR);
    assert.equal((await open(first.token)).statusCode, 302);
    at(48.1);
    assert.equal((await open(first.token)).statusCode, 410);
  });

  it('simultaneous alerts share one link', async () => {
    const all = await Promise.all(Array.from({ length: 4 }, mint));
    assert.ok(all.every((r) => r.ok));
    assert.equal(new Set(all.map((r) => r.token)).size, 1);
  });

  it('honours links from the previous release until their own expiry, then retires them', async () => {
    const crypto = require('node:crypto');
    const { deployEnvironmentKey } = require('../netlify/lib/trusted-site-origin');
    const legacy = `qot_${crypto.createHmac('sha256', ENV.ADMIN_QUICK_OPS_SECRET).update(`admin_quick_ops|A|${deployEnvironmentKey()}`).digest('base64url')}`;
    const tokenHash = T.hashToken(legacy);
    const expiresAt = new Date(START + 48 * HOUR).toISOString();
    await tokens.setJSON(`tok_${tokenHash.slice(0, 32)}`, { tokenHash, purpose: 'admin_quick_ops', audience: 'admin_quick_ops', bookingId: 'A', envBinding: deployEnvironmentKey(), expiresAt });
    await tokens.setJSON('booking_A', { bookingId: 'A', tokenHash, expiresAt });
    assert.equal((await mint()).token, legacy);
    at(47.9);
    assert.equal((await open(legacy)).statusCode, 302);
    at(48.1);
    assert.notEqual((await mint()).token, legacy);
    assert.equal((await open(legacy)).statusCode, 410);
  });
});

describe('opening Quick Ops from the Jobs Board', () => {
  it('needs an admin sign-in and an existing booking', async () => {
    for (const admin of [undefined, 'bad']) {
      const denied = await openFromBoard(admin);
      assert.equal(denied.statusCode, 401);
      assert.equal(denied.headers['Set-Cookie'], undefined);
    }
    assert.equal((await openFromBoard('good', 'missing')).statusCode, 404);
    assert.equal(sessions._data.size, 0);
  });

  it('works with an expired link and a finished job, for that booking only', async () => {
    const { token } = await mint();
    at(48.1);
    await bookings.setJSON('A', booking('A', { jobStatus: 'completed_paid', completedAt: '2026-12-22T14:00:00Z' }));
    const before = JSON.stringify([...tokens._data, ...bookings._data]);
    const opened = await openFromBoard('good');
    assert.equal(opened.statusCode, 200);
    assert.deepEqual(JSON.parse(opened.body), { ok: true, url: '/ops/q' });
    assert.match(opened.headers['Set-Cookie'], /HttpOnly; SameSite=Lax; Max-Age=7200; Secure/);
    assert.equal(JSON.stringify([...tokens._data, ...bookings._data]), before);
    assert.equal((await open(token)).statusCode, 410);
    const cookie = opened.headers['Set-Cookie'].split(';')[0];
    const page = await call('GET', '/ops/q', { cookie });
    assert.equal(page.statusCode, 200);
    assert.doesNotMatch(page.body, /Second/);
    at(50.2);
    assert.equal((await call('GET', '/ops/q', { cookie })).statusCode, 401);
  });

  it('the expired page points to Admin Ops and reveals nothing', async () => {
    const { token } = await mint();
    at(48.1);
    const page = await call('GET', `/ops/q/${token}`, { html: true });
    assert.match(page.body, /href="\/admin-ops\.html"/);
    assert.doesNotMatch(page.body, /Owner|740|Truck|qot_/);
  });
});
