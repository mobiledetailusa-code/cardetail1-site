// netlify/functions/tag-booking.js
// Admin-only: set archive/test flags on a booking stored in Blobs.
// Only updates: isTest, archived, archivedReason, archivedAt.
// All other booking fields (customer, payment, service, dispatch) are never touched.
//
// POST { bookingId, isTest?, archived?, archivedReason?, archivedAt? }
// Header: x-admin-key: <ADMIN_DASH_PASSWORD>
//
// Responses:
//   { ok: true, bookingId, updated: { ... } }
//   { ok: false, error: '...' }

require('../lib/runtime-isolation').enforceRuntimeIsolation();
const crypto = require('crypto');

const json = (status, body) => ({
  statusCode: status,
  headers: {
    'Content-Type': 'application/json',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'Content-Type, x-admin-key',
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Cache-Control': 'no-store',
  },
  body: JSON.stringify(body),
});

const { verifyAdminKey } = require('../lib/tech-security');

async function blobsStore(name) {
  const { getStore } = require('../lib/guarded-blobs');
  const siteID = process.env.NETLIFY_SITE_ID;
  const token  = process.env.NETLIFY_AUTH_TOKEN;
  return (siteID && token) ? getStore({ name, siteID, token }) : getStore(name);
}

exports.handler = async (event) => {
  if (event.httpMethod === 'OPTIONS') return json(204, {});
  if (event.httpMethod !== 'POST')    return json(405, { ok: false, error: 'method_not_allowed' });

  const auth = await verifyAdminKey(event.headers || {});
  if (!auth.ok) {
    const status = auth.error === 'missing_admin_config' ? 503 : 401;
    return json(status, { ok: false, error: auth.error || 'unauthorized' });
  }

  let body;
  try { body = JSON.parse(event.body || '{}'); }
  catch { return json(400, { ok: false, error: 'invalid_request' }); }

  const bookingId = String(body.bookingId || '').trim().toUpperCase().replace(/[^A-Z0-9\-]/g, '');
  if (!bookingId) return json(400, { ok: false, error: 'bookingId_required' });

  // Only accept the four allowed flag fields — no arbitrary booking modification.
  const updates = {};
  if (typeof body.isTest         === 'boolean') updates.isTest         = body.isTest;
  if (typeof body.archived       === 'boolean') updates.archived       = body.archived;
  if (typeof body.archivedReason === 'string')  updates.archivedReason = body.archivedReason.slice(0, 200);
  if (typeof body.archivedAt     === 'string')  updates.archivedAt     = body.archivedAt.slice(0, 64);

  if (!Object.keys(updates).length)
    return json(400, { ok: false, error: 'provide at least one valid flag field' });

  try {
    const store   = await blobsStore('cd1-bookings');
    const snapshot = await require('../lib/tech-security').readJsonStrong(store, bookingId);
    const booking = snapshot.data;
    if (!booking) return json(404, { ok: false, error: 'booking_not_found' });

    const now = new Date().toISOString();
    const isArchivingTest = updates.archived === true || updates.isTest === true;

    // Augment with metadata fields when archiving.
    if (isArchivingTest) {
      updates.archivedBy     = 'admin';
      updates.previousStatus = booking.status || '';
      updates.status         = 'archived_test';
      if (!updates.archivedAt) updates.archivedAt = now;
    }

    const eventLog = Array.isArray(booking.eventLog) ? [...booking.eventLog] : [];
    eventLog.push({
      action: isArchivingTest ? 'archived_test' : 'tag_updated',
      at: now,
      by: 'admin',
      flags: Object.keys(updates),
    });

    // Patch only the allowed flags + metadata; all other fields remain exactly as stored.
    const patched = { ...booking, ...updates, eventLog, updatedAt: now };
    const saved = await require('../lib/booking-repository').writeBookingSnapshot(store, bookingId, snapshot, patched);
    if (!saved.ok) return json(saved.statusCode, { ok: false, error: saved.error });

    return json(200, { ok: true, bookingId, updated: updates });
  } catch (e) {
    return json(500, { ok: false, error: 'update_failed' });
  }
};
