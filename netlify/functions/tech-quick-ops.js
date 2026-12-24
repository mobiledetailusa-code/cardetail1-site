'use strict';
require('../lib/runtime-isolation').enforceRuntimeIsolation();

const {
  looksLikeTechToken,
  loadTechQuickOpsToken,
  consumeTechQuickOpsToken,
  createTechQuickOpsSession,
  loadTechQuickOpsSession,
  sessionCookieHeader,
  isLocalDev,
  verifyTechQuickOpsCsrf,
} = require('../lib/tech-quick-ops-token');
const {
  loadProjectedBooking,
  mintPaymentLink,
  textCustomer,
  paymentLinkMessage,
  recordTechnicianArrival,
  offerExtraToCustomer,
  recordOnSitePayment,
} = require('../lib/admin-quick-ops-actions');
const { projectTechQuickOpsBooking } = require('../lib/tech-quick-ops-view');
const { neutralExpiredPage, techQuickOpsPage } = require('../lib/quick-ops-html');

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
  const tIdx = parts.lastIndexOf('t');
  if (tIdx >= 0 && parts[tIdx + 1] && looksLikeTechToken(parts[tIdx + 1])) return parts[tIdx + 1];
  const last = parts[parts.length - 1] || '';
  if (looksLikeTechToken(last)) return last;
  const query = event.queryStringParameters || {};
  const raw = String(query.t || query.token || '').trim();
  return looksLikeTechToken(raw) ? raw : '';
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

function sessionMatchesBooking(session, booking) {
  if (!booking || !booking.techQuickOpsTokenHash) return false;
  const phone = String(session && session.phoneE164 || '');
  if (!phone) return false;
  const kind = String(booking.assignmentKind || '');
  if (kind === 'freelance') {
    return booking.quickOpsTechClose === true && String(booking.freelancePhone || '') === phone;
  }
  if (kind === 'registered') {
    return !!booking.assignedTechId && String(booking.techLinkPhone || '') === phone;
  }
  return false;
}

// Strong read for the signed link. A failed strong read is reported as
// { ok: false, unavailable: true } and the caller fails closed (503 / neutral
// page); there is no eventual fallback.
async function loadBookingForLink(bookingId) {
  try {
    return await loadProjectedBooking(bookingId, { requireStrong: true });
  } catch (e) {
    if (e && e.code === 'strong_read_failed') return { ok: false, unavailable: true };
    throw e;
  }
}

async function present(session, event) {
  const projected = await loadBookingForLink(session.bookingId);
  if (projected.unavailable && wantsJson(event)) return json(503, { ok: false, error: 'temporarily_unavailable' });
  if (!projected.ok || !sessionMatchesBooking(session, projected.booking)) {
    return wantsJson(event)
      ? json(401, { ok: false, error: 'invalid' })
      : neutralExpiredPage('ops');
  }
  const view = projectTechQuickOpsBooking(projected.booking, projected.shared);
  if (wantsJson(event)) {
    return json(200, { ok: true, view, csrfToken: session.csrfToken });
  }
  return techQuickOpsPage(view, session.csrfToken);
}

async function handleGet(event) {
  const token = tokenFromEvent(event);
  if (token) {
    const loaded = await loadTechQuickOpsToken(token);
    if (!loaded.ok) {
      return wantsJson(event)
        ? json(loaded.statusCode || 400, { ok: false, error: 'invalid' })
        : neutralExpiredPage('ops');
    }
    const projected = await loadBookingForLink(loaded.bookingId);
    if (projected.unavailable && wantsJson(event)) return json(503, { ok: false, error: 'temporarily_unavailable' });
    if (!projected.ok || !sessionMatchesBooking(loaded, projected.booking)) {
      return wantsJson(event)
        ? json(401, { ok: false, error: 'invalid' })
        : neutralExpiredPage('ops');
    }
    const consumed = await consumeTechQuickOpsToken(token);
    if (!consumed.ok) {
      return wantsJson(event)
        ? json(401, { ok: false, error: 'invalid' })
        : neutralExpiredPage('ops');
    }
    const session = await createTechQuickOpsSession({
      bookingId: loaded.bookingId,
      phoneE164: loaded.phoneE164,
    });
    if (!session.ok) {
      return wantsJson(event)
        ? json(503, { ok: false, error: 'session_unavailable' })
        : neutralExpiredPage('ops');
    }
    const cookie = sessionCookieHeader(session.sessionId, { secure: !isLocalDev(event) });
    return {
      statusCode: 302,
      headers: {
        Location: '/ops/t',
        'Set-Cookie': cookie,
        'Cache-Control': 'no-store',
        'Referrer-Policy': 'no-referrer',
      },
      body: '',
    };
  }

  const session = await loadTechQuickOpsSession(event);
  if (!session.ok) {
    return wantsJson(event)
      ? json(401, { ok: false, error: 'invalid' })
      : neutralExpiredPage('ops');
  }
  return present(session, event);
}

async function handlePost(event) {
  const session = await loadTechQuickOpsSession(event);
  if (!session.ok) return json(401, { ok: false, error: 'invalid' });
  if (!verifyTechQuickOpsCsrf(event, session)) {
    return json(403, { ok: false, error: 'csrf' });
  }
  const body = parseBody(event);
  const action = String(body.action || '').trim();
  const loaded = await loadBookingForLink(session.bookingId);
  if (loaded.unavailable) return json(503, { ok: false, error: 'temporarily_unavailable' });
  if (!loaded.ok || !sessionMatchesBooking(session, loaded.booking)) {
    return json(401, { ok: false, error: 'invalid' });
  }
  const booking = loaded.booking;
  const view = projectTechQuickOpsBooking(booking, loaded.shared);
  const actions = view.actions || {};

  if (action === 'copy_pay') {
    const result = await mintPaymentLink(booking);
    if (!result.ok) {
      return json(result.statusCode || 409, {
        ok: false,
        error: result.error,
        message: result.error === 'zero_balance' ? 'Paid / No balance due' : 'Payment link unavailable',
      });
    }
    return json(200, {
      ok: true,
      payUrl: result.payUrl,
      message: 'Payment link ready. Paying does not complete the job.',
    });
  }
  if (action === 'text_pay') {
    const result = await textCustomer(booking, { kind: 'payment' });
    const failed = !result.ok || result.delivery === 'failed' || result.delivery === 'suppressed';
    return json(failed ? (result.statusCode || 409) : 200, {
      ok: !failed,
      delivery: result.delivery || (failed ? 'failed' : 'pending'),
      message: paymentLinkMessage(result),
    });
  }
  if (action === 'arrive') {
    if (!actions.arrive) {
      return json(409, { ok: false, error: 'locked', message: 'This job is closed.' });
    }
    const result = await recordTechnicianArrival(booking);
    if (!result.ok) {
      return json(result.statusCode || 409, {
        ok: false,
        error: result.error,
        message: result.message || 'Could not record arrival',
      });
    }
    const fresh = projectTechQuickOpsBooking(result.booking, loaded.shared);
    return json(200, {
      ok: true,
      delivery: result.delivery,
      idempotent: !!result.idempotent,
      bookingVersion: result.bookingVersion,
      view: fresh,
      message: result.message,
    });
  }
  if (action === 'record_cash' || action === 'record_card') {
    const allowed = action === 'record_cash' ? actions.collectCash : actions.collectCard;
    if (!allowed) {
      return json(409, {
        ok: false,
        error: 'not_authorized',
        message: 'Cash or card can be recorded after you arrive, while a balance is still due.',
      });
    }
    const result = await recordOnSitePayment(booking, {
      method: action === 'record_cash' ? 'cash' : 'card_on_site',
      expectedBookingVersion: body.bookingVersion != null ? body.bookingVersion : booking.bookingVersion,
      reference: body.reference,
      requireReference: action === 'record_card',
      amount: body.amount,
      confirmServicePerformed: body.confirmServicePerformed === true,
      reason: action === 'record_cash' ? 'tech_quick_ops_cash' : 'tech_quick_ops_card',
      event,
    });
    if (!result.ok) {
      const message = result.error === 'postgres_payment_disabled'
        ? 'On-site payment recording is unavailable'
        : result.error === 'reference_required'
          ? 'Enter the terminal reference'
          : result.error === 'unsafe_card_reference'
            ? 'That reference cannot be stored'
            : result.error === 'cash_amount_mismatch'
              ? 'The amount does not match the balance due'
              : result.error === 'zero_balance' || result.error === 'already_paid'
                ? 'Paid / No balance due'
                : 'Could not record payment';
      return json(result.statusCode || 409, { ok: false, error: result.error, message });
    }
    const fresh = projectTechQuickOpsBooking(result.booking || booking, null);
    return json(200, {
      ok: true,
      reload: true,
      view: fresh,
      autoClose: result.autoClose || null,
      message: result.autoClose && result.autoClose.closed
        ? 'Payment recorded. Job finished.'
        : (result.autoClose && result.autoClose.reason === 'incident_review_pending'
          ? 'Payment recorded. The office will review the reported incident.'
          : 'Payment recorded.'),
    });
  }
  if (action === 'adjust_price') {
    if (!actions.increase || String(body.type || 'increase') !== 'increase') {
      return json(400, { ok: false, error: 'increase_only', message: 'You can add an extra for customer approval' });
    }
    const { recordTechExtra } = require('../lib/quick-ops-price');
    const result = await recordTechExtra(booking, {
      amountDollars: body.amountDollars,
      amountCents: body.amountCents,
      reason: body.reason,
      actorId: 'tech_quick_ops',
    });
    if (!result.ok) {
      return json(result.statusCode || 409, {
        ok: false,
        error: result.error,
        message: result.message || 'Could not add the extra',
      });
    }
    const offer = await offerExtraToCustomer(result.booking, result.adjustment);
    return json(200, {
      ok: true,
      pending: true,
      idempotent: !!result.idempotent,
      bookingVersion: offer.bookingVersion || result.bookingVersion,
      delivery: offer.delivery || 'failed',
      yourPayLabel: view.yourPay && view.yourPay.set ? view.yourPay.label : null,
      message: offer.message || result.message,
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
