'use strict';
require('../lib/runtime-isolation').enforceRuntimeIsolation();

const {
  TOKEN_PREFIX,
  looksLikeToken,
  loadQuickOpsToken,
  createQuickOpsSession,
  loadQuickOpsSession,
  sessionCookieHeader,
  isLocalDev,
  verifyQuickOpsCsrf,
} = require('../lib/admin-quick-ops-token');
const {
  loadProjectedBooking,
  confirmQuickOps,
  cancelQuickOps,
  decideQuickOps,
  mintPaymentLink,
  textCustomer,
  paymentLinkMessage,
  recordOnSitePayment,
  completeServiceLineQuickOps,
} = require('../lib/admin-quick-ops-actions');
const { getBookingRecord } = require('../lib/booking-repository');
const { verifyAdminKey } = require('../lib/tech-security');
const { neutralExpiredPage, quickOpsPage } = require('../lib/quick-ops-html');

function json(statusCode, payload, extraHeaders = {}) {
  return {
    statusCode,
    headers: {
      'Content-Type': 'application/json',
      'Cache-Control': 'no-store',
      'Referrer-Policy': 'no-referrer',
      ...extraHeaders,
    },
    body: JSON.stringify(payload),
  };
}

function pathFrom(event) {
  try {
    if (event.rawUrl) return new URL(event.rawUrl).pathname;
  } catch { /* ignore */ }
  return String(event.path || '');
}

function tokenFromEvent(event) {
  const path = pathFrom(event);
  const parts = path.split('/').filter(Boolean);
  const qIdx = parts.lastIndexOf('q');
  if (qIdx >= 0 && parts[qIdx + 1]) return parts[qIdx + 1];
  const last = parts[parts.length - 1] || '';
  if (looksLikeToken(last)) return last;
  const query = event.queryStringParameters || {};
  const raw = String(query.t || query.token || '').trim();
  return raw || '';
}

function parseBody(event) {
  const raw = event.isBase64Encoded
    ? Buffer.from(String(event.body || ''), 'base64').toString('utf8')
    : String(event.body || '');
  if (!raw.trim()) return {};
  try { return JSON.parse(raw); } catch { return {}; }
}

function wantsJson(event) {
  const accept = String(event.headers?.accept || event.headers?.Accept || '').toLowerCase();
  const xhr = String(event.headers?.['x-requested-with'] || event.headers?.['X-Requested-With'] || '');
  return accept.includes('application/json') || xhr === 'XMLHttpRequest';
}

async function handleGet(event) {
  const token = tokenFromEvent(event);
  if (token) {
    const loaded = await loadQuickOpsToken(token);
    if (!loaded.ok) {
      return wantsJson(event)
        ? json(loaded.statusCode || 400, { ok: false, error: 'invalid' })
        : neutralExpiredPage('admin');
    }
    const session = await createQuickOpsSession({ bookingId: loaded.bookingId });
    if (!session.ok) {
      return wantsJson(event)
        ? json(503, { ok: false, error: 'session_unavailable' })
        : neutralExpiredPage('admin');
    }
    const cookie = sessionCookieHeader(session.sessionId, { secure: !isLocalDev(event) });
    return {
      statusCode: 302,
      headers: {
        Location: '/ops/q',
        'Set-Cookie': cookie,
        'Cache-Control': 'no-store',
        'Referrer-Policy': 'no-referrer',
      },
      body: '',
    };
  }

  const session = await loadQuickOpsSession(event);
  if (!session.ok) {
    return wantsJson(event)
      ? json(401, { ok: false, error: 'invalid' })
      : neutralExpiredPage('admin');
  }
  const projected = await loadProjectedBooking(session.bookingId);
  if (!projected.ok) {
    return wantsJson(event)
      ? json(400, { ok: false, error: 'invalid' })
      : neutralExpiredPage('admin');
  }
  if (wantsJson(event)) {
    return json(200, {
      ok: true,
      view: projected.view,
      csrfToken: session.csrfToken,
      bookingReads: projected.reads,
    });
  }
  return quickOpsPage(projected.view, session.csrfToken);
}

/**
 * Jobs Board entry: a signed-in admin opens Quick Ops for one booking.
 * Starts the usual 2-hour session. Creates no link and sends nothing.
 */
async function openFromAdmin(event, body) {
  const auth = await verifyAdminKey(event.headers || {});
  if (!auth.ok) {
    return json(auth.error === 'missing_admin_password_config' ? 503 : 401, { ok: false, error: auth.error });
  }
  const bookingId = String(body.bookingId || '').trim().slice(0, 48);
  const found = bookingId ? await getBookingRecord(bookingId) : null;
  if (!found || !found.booking) return json(404, { ok: false, error: 'booking_not_found' });
  const session = await createQuickOpsSession({ bookingId });
  if (!session.ok) return json(503, { ok: false, error: 'session_unavailable' });
  return json(200, { ok: true, url: '/ops/q' }, {
    'Set-Cookie': sessionCookieHeader(session.sessionId, { secure: !isLocalDev(event) }),
  });
}

async function handlePost(event) {
  const requested = parseBody(event);
  if (requested.action === 'open_from_admin') return openFromAdmin(event, requested);
  const session = await loadQuickOpsSession(event);
  if (!session.ok) return json(401, { ok: false, error: 'invalid' });
  if (!verifyQuickOpsCsrf(event, session)) {
    return json(403, { ok: false, error: 'csrf' });
  }
  const body = requested;
  const action = String(body.action || '').trim();
  const loaded = await loadProjectedBooking(session.bookingId);
  if (!loaded.ok) return json(400, { ok: false, error: 'invalid' });
  const booking = loaded.booking;
  const view = loaded.view || {};
  const actions = view.actions || {};

  if (action === 'confirm') {
    if (view.paid || view.completed || view.locked) {
      return json(409, { ok: false, error: 'locked', message: 'Paid / completed — locked' });
    }
    const result = await confirmQuickOps(session.bookingId, { event });
    return json(result.ok ? 200 : (result.statusCode || 409), {
      ok: !!result.ok,
      idempotent: !!result.idempotent,
      reload: true,
      message: result.ok ? (result.idempotent ? 'Already confirmed' : 'Appointment confirmed') : (result.error || 'confirm_failed'),
    });
  }
  if (action === 'cancel') {
    if (view.paid || view.completed || view.locked) {
      return json(409, { ok: false, error: 'locked', message: 'Paid / completed — locked' });
    }
    const result = await cancelQuickOps(session.bookingId, { event });
    return json(result.ok ? 200 : (result.statusCode || 409), {
      ok: !!result.ok,
      idempotent: !!result.idempotent,
      reload: true,
      message: result.ok ? (result.idempotent ? 'Already canceled' : 'Appointment canceled') : (result.error || 'cancel_failed'),
    });
  }
  if (action === 'approve' || action === 'reject') {
    if (view.paid || view.completed || view.locked) {
      return json(409, { ok: false, error: 'locked', message: 'Paid / completed — locked' });
    }
    const result = await decideQuickOps(booking, action, { event });
    return json(result.ok ? 200 : (result.statusCode || 409), {
      ok: !!result.ok,
      idempotent: !!result.idempotent,
      reload: true,
      message: result.ok ? (result.idempotent ? 'Already decided' : `Request ${action}d`) : (result.error || 'decide_failed'),
    });
  }
  if (action === 'record_cash' || action === 'record_card') {
    const allowed = action === 'record_cash' ? actions.cash : actions.card;
    if (!allowed) {
      return json(409, {
        ok: false,
        error: view.paid || view.locked ? 'zero_balance' : 'locked',
        message: 'Paid / No balance due',
      });
    }
    const result = await recordOnSitePayment(booking, {
      method: action === 'record_cash' ? 'cash' : 'card_on_site',
      expectedBookingVersion: body.bookingVersion != null ? body.bookingVersion : booking.bookingVersion,
      amount: body.amount,
      reference: body.reference,
      confirmServicePerformed: body.confirmServicePerformed === true,
      event,
    });
    if (!result.ok) {
      const message = result.error === 'postgres_payment_disabled'
        ? 'On-site payment recording is unavailable'
        : result.error === 'zero_balance' || result.error === 'already_paid'
          ? 'Paid / No balance due'
          : result.error === 'version_conflict'
            ? 'Booking changed — reload and try again'
            : 'Could not record payment';
      return json(result.statusCode || 409, {
        ok: false,
        error: result.error,
        message,
      });
    }
    const closed = result.autoClose && result.autoClose.closed;
    const held = !closed && result.autoClose && result.autoClose.reason === 'incident_review_pending';
    const recorded = action === 'record_cash' ? 'Cash recorded' : 'Card recorded';
    return json(200, {
      ok: true,
      reload: true,
      method: action === 'record_cash' ? 'cash' : 'card',
      autoClose: result.autoClose || null,
      message: closed
        ? `${recorded}. Job finished.`
        : (held ? `${recorded}. The job stays in review because an incident was reported.` : recorded),
    });
  }
  if (action === 'copy_pay') {
    const result = await mintPaymentLink(booking);
    if (!result.ok) {
      return json(result.statusCode || 409, {
        ok: false,
        error: result.error,
        message: result.error === 'zero_balance' ? 'Paid / No balance due' : 'Payment link unavailable',
      });
    }
    return json(200, { ok: true, payUrl: result.payUrl, reused: result.reused, message: 'Payment link ready' });
  }
  if (action === 'text_pay') {
    const result = await textCustomer(booking, { kind: 'payment' });
    const failed = !result.ok || result.delivery === 'failed' || result.delivery === 'suppressed';
    return json(failed ? (result.statusCode || 409) : 200, {
      ok: !failed,
      delivery: result.delivery || (failed ? 'failed' : 'pending'),
      idempotent: !!result.idempotent,
      message: paymentLinkMessage(result),
    });
  }
  if (action === 'finish_job') {
    if (!actions.finish) {
      return json(409, { ok: false, error: 'not_finishable', message: 'Only a confirmed job that is not finished yet can be marked finished' });
    }
    const { finishJobQuickOps } = require('../lib/quick-ops-finish');
    const result = await finishJobQuickOps(booking, { event });
    return json(result.ok ? 200 : (result.statusCode || 409), {
      ok: !!result.ok,
      idempotent: !!result.idempotent,
      reload: true,
      reviewRequest: result.reviewRequest || null,
      message: result.ok ? result.message : (result.error || 'finish_failed'),
    });
  }
  if (action === 'complete_service_line') {
    const result = await completeServiceLineQuickOps(booking, body.serviceId);
    if (!result.ok) {
      return json(result.statusCode || 400, {
        ok: false,
        error: result.error || 'service_line_failed',
        message: result.error === 'service_line_not_found' ? 'Service line was not found' : 'Could not update the service line',
      });
    }
    return json(200, {
      ok: true,
      reload: true,
      paymentStatus: result.booking && result.booking.paymentStatus,
      message: 'Service line marked complete',
    });
  }
  if (action === 'text') {
    const result = await textCustomer(booking, { kind: 'followup' });
    return json(result.ok ? 200 : (result.statusCode || 400), {
      ok: !!result.ok,
      queued: !!result.queued,
      idempotent: !!result.idempotent,
      message: result.queued || result.idempotent
        ? 'Follow-up text queued'
        : (result.reason === 'booking_sms_consent_required' ? 'Customer SMS consent required' : (result.reason || result.error || 'not sent')),
    });
  }
  if (action === 'list_techs') {
    const { listAssignableTechs } = require('../lib/quick-ops-assign');
    try {
      const technicians = await listAssignableTechs();
      return json(200, { ok: true, technicians });
    } catch {
      return json(503, { ok: false, error: 'tech_roster_unavailable', message: 'Could not load technicians' });
    }
  }
  if (action === 'confirm_assign_tech') {
    if (!actions.confirmAssign) {
      return json(409, {
        ok: false,
        error: actions.assign ? 'already_confirmed' : 'locked',
        message: actions.assign ? 'Already confirmed — use Assign technician' : 'This job cannot be assigned',
      });
    }
    const { confirmAndAssignQuickOpsTech } = require('../lib/quick-ops-assign');
    const result = await confirmAndAssignQuickOpsTech(booking, {
      techId: body.techId,
      phone: body.phone,
      event,
    });
    return json(result.ok ? 200 : (result.statusCode || 409), {
      ok: !!result.ok,
      partial: !!result.partial,
      confirmed: !!result.confirmed,
      assigned: !!result.assigned,
      reload: !!result.confirmed,
      bookingVersion: result.bookingVersion || null,
      kind: result.kind || null,
      techUrl: result.techUrl || null,
      assignment: result.assignment || null,
      notification: result.notification || null,
      confirmation: result.confirmation || null,
      error: result.ok && !result.partial ? undefined : (result.error || undefined),
      message: result.message || result.error || 'Could not confirm and assign',
    });
  }
  if (action === 'assign_tech') {
    if (!actions.assign) {
      const pending = !!actions.confirmAssign;
      return json(409, {
        ok: false,
        error: pending ? 'booking_not_confirmed' : 'locked',
        message: pending ? 'Confirm the appointment before assigning a technician' : 'This job cannot be assigned',
      });
    }
    const { assignQuickOpsTech } = require('../lib/quick-ops-assign');
    const result = await assignQuickOpsTech(booking, {
      techId: body.techId,
      phone: body.phone,
    });
    return json(result.ok ? 200 : (result.statusCode || 409), {
      ok: !!result.ok,
      reload: false,
      bookingVersion: result.bookingVersion || null,
      kind: result.kind || null,
      techUrl: result.techUrl || null,
      assignment: result.assignment || null,
      message: result.message || result.error || 'Could not assign',
    });
  }
  if (action === 'reissue_tech_link') {
    if (!actions.reissueLink) {
      return json(409, { ok: false, error: 'locked', message: 'There is no open assignment to send a link for' });
    }
    const { reissueQuickOpsTechLink } = require('../lib/quick-ops-assign');
    const result = await reissueQuickOpsTechLink(booking, {
      requestId: body.idempotencyKey,
      expectedBookingVersion: body.bookingVersion,
    });
    return json(result.ok ? 200 : (result.statusCode || 409), {
      ok: !!result.ok,
      idempotent: !!result.idempotent,
      bookingVersion: result.bookingVersion || null,
      techUrl: result.techUrl || null,
      assignment: result.assignment || null,
      notification: result.notification || null,
      error: result.ok ? undefined : result.error,
      message: result.message || result.error || 'Could not send a new job link',
    });
  }
  if (action === 'unassign_tech') {
    if (!actions.unassign) {
      return json(409, { ok: false, error: 'locked', message: 'This job cannot be reassigned' });
    }
    const { unassignQuickOpsTech } = require('../lib/quick-ops-assign');
    const result = await unassignQuickOpsTech(booking);
    return json(result.ok ? 200 : (result.statusCode || 409), {
      ok: !!result.ok,
      reload: false,
      bookingVersion: result.bookingVersion || null,
      assignment: result.assignment || null,
      message: result.message || result.error || 'Could not remove the assignment',
    });
  }
  if (action === 'set_tech_pay') {
    if (!actions.unassign && !actions.adjust) {
      return json(409, { ok: false, error: 'locked', message: 'This job cannot be updated' });
    }
    const { setTechnicianPay } = require('../lib/quick-ops-price');
    const result = await setTechnicianPay(booking, {
      amountDollars: body.amountDollars,
      amountCents: body.amountCents,
    });
    return json(result.ok ? 200 : (result.statusCode || 409), {
      ok: !!result.ok,
      reload: !!result.ok,
      message: result.message || result.error || 'Could not save technician pay',
    });
  }
  if (action === 'adjust_price') {
    if (!actions.adjust) {
      return json(409, { ok: false, error: 'locked', message: 'This job cannot be repriced' });
    }
    const { adjustQuickOpsPrice } = require('../lib/quick-ops-price');
    const result = await adjustQuickOpsPrice(booking, {
      type: body.type,
      amountDollars: body.amountDollars,
      amountCents: body.amountCents,
      reason: body.reason,
      actorId: 'quick_ops',
    });
    return json(result.ok ? 200 : (result.statusCode || 409), {
      ok: !!result.ok,
      reload: !!result.ok,
      message: result.message || result.error || 'Could not change the price',
    });
  }
  return json(400, { ok: false, error: 'unknown_action' });
}

exports.handler = async (event = {}) => {
  if (event.httpMethod === 'OPTIONS') {
    return { statusCode: 204, headers: { 'Cache-Control': 'no-store' }, body: '' };
  }
  if (event.httpMethod === 'GET') return handleGet(event);
  if (event.httpMethod === 'POST') return handlePost(event);
  return { statusCode: 405, body: '' };
};

exports.tokenFromEvent = tokenFromEvent;
exports.TOKEN_PREFIX = TOKEN_PREFIX;
