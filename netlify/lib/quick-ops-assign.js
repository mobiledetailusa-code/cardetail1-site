'use strict';

const { getBookingRecord, commitBooking } = require('./booking-repository');
const { buildNextAggregate } = require('./booking-aggregate');
const { appendEventLog } = require('./ops-workflow');
const { normalizeUsPhoneE164 } = require('./phone-auth');
const { assignmentFromBooking, bookingStatus, jobCompleted } = require('./admin-quick-ops-view');
const { enqueueSms, kickSmsOutboxByIds, cancelUnsentSms, smsSafeIdempotencyKey } = require('./sms-outbox');
const { TEMPLATE_KEYS, smsDateLabel, smsServiceLabel } = require('./sms-templates');
const {
  createTechQuickOpsToken,
  revokeTechQuickOpsToken,
  readTechQuickOpsLink,
  techLinkIsUsable,
} = require('./tech-quick-ops-token');

let rosterOverride = null;

function setQuickOpsTechRoster(loader) {
  rosterOverride = typeof loader === 'function' ? loader : null;
}

function resetQuickOpsTechRoster() {
  rosterOverride = null;
}

function techIdOf(tech) {
  return String(tech && (tech.techId || tech.id) || '').trim();
}

function techNameOf(tech) {
  return String(tech && (tech.fullName || tech.name) || '').trim() || 'Technician';
}

async function loadTechRecords() {
  if (rosterOverride) return rosterOverride() || [];
  const { blobsStore, listAllBlobs, fetchBlobRecords } = require('./tech-security');
  const store = await blobsStore('cd1-tech-accounts');
  const blobs = await listAllBlobs(store, 'cd1-tech-accounts');
  const techBlobs = blobs.filter((blob) => String(blob.key || '').startsWith('tech-'));
  const records = await fetchBlobRecords(store, techBlobs, 15);
  return records.filter((row) => row && typeof row === 'object');
}

function activeTechs(records) {
  return (records || []).filter((tech) => tech && tech.active !== false && techIdOf(tech));
}

async function listAssignableTechs() {
  const records = activeTechs(await loadTechRecords());
  return records
    .map((tech) => ({
      techId: techIdOf(tech),
      fullName: techNameOf(tech),
    }))
    .sort((a, b) => a.fullName.localeCompare(b.fullName));
}

function jobWindowRaw(booking) {
  return String(
    booking.confirmedTimeWindow
    || booking.confirmedWindow
    || booking.preferredArrivalWindow
    || booking.preferredTime
    || ''
  ).trim();
}

function jobCityLabel(booking) {
  return String(booking.city || '').replace(/\s+/g, ' ').trim().slice(0, 32);
}

function notificationFromKick(kick, queued) {
  const results = kick && Array.isArray(kick.results) ? kick.results : [];
  const hit = results.find((row) => row && row.outbox);
  const outbox = hit && hit.outbox;
  const status = outbox && outbox.status;
  const sid = outbox && outbox.providerMessageSid;
  if (sid && ['accepted', 'sent', 'delivered'].includes(status)) {
    return { notification: 'sent', reason: null };
  }
  const suppressed = (hit && hit.reason === 'suppressed')
    || (outbox && outbox.lastErrorCode === 'suppressed');
  if (suppressed) return { notification: 'failed', reason: 'suppressed' };
  const reason = (hit && (hit.reason || hit.error))
    || (kick && (kick.reason || kick.error))
    || (queued && (queued.reason || queued.error))
    || 'not_sent';
  return { notification: 'failed', reason };
}

function notifyMessage(notification) {
  return notification === 'sent'
    ? 'Assigned — notification sent'
    : 'Assigned — notification failed';
}

/**
 * Admin assignment is one transactional job text. It is sent in this request.
 * Auction invites still require the technician SMS checkbox; this dispatch does not.
 */
async function textTech({ booking, toE164, url, idempotencyKey, prisma, env, provider }) {
  if (!toE164) {
    return { ok: true, queued: false, sent: false, skipped: true, notification: 'failed', reason: 'invalid_sms_recipient' };
  }
  let queued;
  try {
    queued = await enqueueSms({
      idempotencyKey: smsSafeIdempotencyKey(idempotencyKey),
      audience: 'technician',
      consentGranted: true,
      toE164,
      bookingId: booking.id || booking.bookingId,
      templateKey: TEMPLATE_KEYS.TECH_JOB_LINK,
      templateData: {
        service: smsServiceLabel(booking),
        date: smsDateLabel(booking.confirmedDate || booking.preferredDate || ''),
        window: jobWindowRaw(booking),
        city: jobCityLabel(booking),
        url,
      },
    }, { prisma, env });
  } catch (err) {
    return { ok: false, queued: false, sent: false, error: 'sms_failed', reason: String(err && err.message || err).slice(0, 80) };
  }
  const outboxId = queued && queued.outbox && queued.outbox.id;
  if (!queued || !queued.queued || !outboxId) {
    return { ...queued, sent: false, notification: 'failed', reason: (queued && (queued.reason || queued.error)) || 'not_queued' };
  }
  let kick = null;
  try {
    kick = await kickSmsOutboxByIds([outboxId], { prisma, env, provider });
  } catch (err) {
    kick = { ok: false, error: 'kick_failed', reason: String(err && err.message || err).slice(0, 80) };
  }
  const outcome = notificationFromKick(kick, queued);
  return {
    ...queued,
    kick,
    sent: outcome.notification === 'sent',
    notification: outcome.notification,
    reason: outcome.reason,
  };
}

function assignmentActor(opts) {
  const value = String(opts && opts.by || 'quick_ops').replace(/[^\w.-]/g, '').slice(0, 24);
  return value || 'quick_ops';
}

function assignmentNotice(notification) {
  return notifyMessage(notification);
}

async function commitAssignment(booking, patch) {
  const bookingId = booking.id || booking.bookingId;
  const next = buildNextAggregate(booking, patch);
  return commitBooking({
    bookingId,
    expectedBookingVersion: booking.bookingVersion,
    nextAggregate: next,
  });
}

/**
 * Clean up after a new assignment, reissue or removal is stored. Access has
 * already ended, because the booking no longer names the old link; this marks
 * the link revoked and stops its text if it is still queued. Never call it
 * before the commit: a failed change must leave the current link working.
 */
async function retirePreviousLink(previous, opts = {}) {
  if (!previous || !previous.techQuickOpsTokenHash) return;
  try { await revokeTechQuickOpsToken(previous.techQuickOpsTokenHash); } catch { /* the booking already refuses it */ }
  try { await cancelUnsentSms(previous.techNotifyKey, { prisma: opts.prisma }); } catch { /* a late text carries a dead link */ }
}

function sameActiveAssignee(booking, tech, phoneE164) {
  if (!booking || !booking.techQuickOpsTokenHash) return false;
  if (tech) {
    return booking.assignmentKind === 'registered'
      && techIdOf(tech) === String(booking.assignedTechId || '');
  }
  return booking.assignmentKind === 'freelance'
    && String(booking.freelancePhone || '') === String(phoneE164 || '');
}

function notifyKeyFor(bookingId, tokenHash) {
  return `jobnotify.${String(bookingId)}.${String(tokenHash).slice(0, 20)}`;
}

async function recordNotify(booking, status, key) {
  const committed = await commitAssignment(booking, {
    techNotifyStatus: status,
    techNotifyKey: key || booking.techNotifyKey || null,
    updatedAt: new Date().toISOString(),
  });
  if (!committed.ok) return { booking, bookingVersion: booking.bookingVersion };
  return { booking: committed.booking, bookingVersion: committed.bookingVersion };
}

function assignResult(booking, extra) {
  const notification = extra.notification || 'failed';
  return {
    ok: true,
    booking,
    bookingVersion: extra.bookingVersion != null ? extra.bookingVersion : booking.bookingVersion,
    assignment: assignmentFromBooking(booking),
    notification,
    message: assignmentNotice(notification),
    ...extra,
    notification,
    message: assignmentNotice(notification),
  };
}

/**
 * Resolve who the job goes to without changing anything. Confirm & Assign runs
 * this before confirming, so a bad technician or phone never confirms a booking
 * on its way to a failed assignment.
 */
async function resolveAssignee(opts = {}) {
  const requestedId = String(opts.techId || '').trim().slice(0, 48);
  const requestedPhone = String(opts.phone || '').trim();
  if (!requestedId && !requestedPhone) {
    return { ok: false, error: 'assignee_required', statusCode: 400, message: 'Choose a technician or enter a phone' };
  }

  const records = activeTechs(await loadTechRecords());
  let tech = requestedId ? records.find((row) => techIdOf(row) === requestedId) : null;
  if (requestedId && !tech) {
    return { ok: false, error: 'technician_not_found_or_inactive', statusCode: 404, message: 'Technician was not found' };
  }
  const phoneE164 = requestedPhone ? normalizeUsPhoneE164(requestedPhone) : '';
  if (requestedPhone && !phoneE164 && !tech) {
    return { ok: false, error: 'invalid_phone', statusCode: 400, message: 'Enter a valid US phone number' };
  }
  if (!tech && phoneE164) {
    tech = records.find((row) => normalizeUsPhoneE164(row.phone || row.mobile || '') === phoneE164) || null;
  }

  const assigneePhone = tech
    ? normalizeUsPhoneE164(tech.phone || tech.mobile || tech.phoneE164 || '')
    : phoneE164;
  return { ok: true, tech, phoneE164, assigneePhone };
}

const NOT_CONFIRMED_MESSAGE = 'Confirm the appointment before assigning a technician';

/**
 * A technician job exists only for a confirmed appointment. Assignment never
 * confirms: a pending booking goes through Confirm & Assign, which runs the
 * authoritative confirmation first.
 */
function assignmentBlock(booking) {
  if (!booking) return { ok: false, error: 'not_found', statusCode: 404 };
  const status = bookingStatus(booking);
  if (status === 'cancelled' || jobCompleted(booking)) {
    return { ok: false, error: 'locked', statusCode: 409, message: 'This job cannot be assigned' };
  }
  if (status !== 'confirmed') {
    return { ok: false, error: 'booking_not_confirmed', statusCode: 409, message: NOT_CONFIRMED_MESSAGE };
  }
  return null;
}

/**
 * Assign the job to a roster technician, or to a freelance phone.
 * A phone that already belongs to an active technician uses that account.
 * Both paths mint one booking-scoped link and queue one job text.
 * Repeating the same assignee does not mint another link or another text.
 * The booking must already be confirmed; this never changes its status.
 */
async function assignQuickOpsTech(booking, opts = {}) {
  const blocked = assignmentBlock(booking);
  if (blocked) return blocked;
  const actor = assignmentActor(opts);
  const resolved = await resolveAssignee(opts);
  if (!resolved.ok) return resolved;
  const { tech, phoneE164, assigneePhone } = resolved;
  if (sameActiveAssignee(booking, tech, assigneePhone)) {
    const notification = booking.techNotifyStatus === 'sent' ? 'sent' : 'failed';
    return assignResult(booking, {
      idempotent: true,
      kind: booking.assignmentKind,
      notification,
      sms: { sent: notification === 'sent', reason: notification === 'sent' ? null : 'already_assigned' },
    });
  }

  const now = new Date().toISOString();
  const bookingId = booking.id || booking.bookingId;

  let minted = null;
  if (assigneePhone) {
    minted = await createTechQuickOpsToken({ bookingId, phoneE164: assigneePhone });
    if (!minted.ok) return minted;
  }
  const notifyKey = minted ? notifyKeyFor(bookingId, minted.tokenHash) : null;
  const basePatch = {
    assignedAt: now,
    assignedBy: actor,
    techQuickOpsTokenHash: minted ? minted.tokenHash : null,
    techNotifyKey: notifyKey,
    techNotifyStatus: 'pending',
    jobStatus: 'assigned',
    // appointmentStatus and status are left alone: confirmation belongs to
    // booking-confirm, and assignmentBlock already required it.
    updatedAt: now,
  };
  const patch = tech
    ? {
      ...basePatch,
      assignedTechId: techIdOf(tech),
      assignedTech: techIdOf(tech),
      assignedTechName: techNameOf(tech),
      assignmentKind: 'registered',
      freelancePhone: null,
      techLinkPhone: assigneePhone || null,
      quickOpsTechClose: false,
      eventLog: appendEventLog(booking, {
        action: booking.assignedTechId ? 'tech_reassigned' : 'tech_assigned',
        by: actor,
        techId: techIdOf(tech),
        techName: techNameOf(tech),
        kind: 'registered',
      }),
    }
    : {
      ...basePatch,
      assignedTechId: null,
      assignedTech: null,
      assignedTechName: `Freelance ${phoneE164.slice(-4)}`,
      assignmentKind: 'freelance',
      freelancePhone: phoneE164,
      techLinkPhone: null,
      quickOpsTechClose: true,
      eventLog: appendEventLog(booking, {
        action: 'tech_assigned',
        by: actor,
        kind: 'freelance',
        phoneLast4: phoneE164.slice(-4),
      }),
    };
  // Multi-Team Capacity V1 (CD1_CAPACITY_LANES): never two overlapping jobs
  // for one technician; checked and written under the day lock. Gate off:
  // the commit exactly as before.
  const committed = await require('./capacity-lanes').guardTechAssignment(
    booking,
    { techId: tech ? techIdOf(tech) : null, phone: tech ? null : phoneE164, env: opts.env || process.env },
    () => commitAssignment(booking, patch),
  );
  if (!committed.ok) {
    if (minted) await revokeTechQuickOpsToken(minted.tokenHash);
    return committed;
  }
  await retirePreviousLink(booking, opts);
  if (!minted) {
    const recorded = await recordNotify(committed.booking, 'failed', null);
    return assignResult(recorded.booking, {
      bookingVersion: recorded.bookingVersion,
      kind: tech ? 'registered' : 'freelance',
      assignedTechId: tech ? techIdOf(tech) : null,
      assignedTechName: tech ? techNameOf(tech) : null,
      notification: 'failed',
      sms: { sent: false, queued: false, reason: 'invalid_sms_recipient' },
    });
  }
  if (opts.skipSms) {
    const recorded = await recordNotify(committed.booking, 'skipped', notifyKey);
    return assignResult(recorded.booking, {
      bookingVersion: recorded.bookingVersion,
      kind: tech ? 'registered' : 'freelance',
      assignedTechId: tech ? techIdOf(tech) : null,
      assignedTechName: tech ? techNameOf(tech) : null,
      freelancePhone: tech ? null : phoneE164,
      techUrl: minted.opsUrl,
      notification: 'failed',
      sms: { sent: false, queued: false, skipped: true, reason: 'skipped' },
    });
  }
  const sms = await textTech({
    booking,
    toE164: assigneePhone,
    url: minted.opsUrl,
    idempotencyKey: notifyKey,
    prisma: opts.prisma,
    env: opts.env,
    provider: opts.provider,
  });
  const notification = sms && sms.sent === true ? 'sent' : 'failed';
  const recorded = await recordNotify(committed.booking, notification, notifyKey);
  return assignResult(recorded.booking, {
    bookingVersion: recorded.bookingVersion,
    kind: tech ? 'registered' : 'freelance',
    assignedTechId: tech ? techIdOf(tech) : null,
    assignedTechName: tech ? techNameOf(tech) : null,
    freelancePhone: tech ? null : phoneE164,
    techUrl: minted.opsUrl,
    notification,
    sms,
  });
}

const ASSIGNMENT_PENDING_MESSAGE = 'Appointment confirmed — Technician assignment pending.';

/**
 * Confirm & Assign: two separate operations in a fixed order.
 *
 * 1. The assignee is resolved first. A bad technician or phone stops here and
 *    nothing is confirmed.
 * 2. booking-confirm.confirmAppointment confirms (CAS) and sends the customer
 *    notice once. If it fails, nothing is assigned.
 * 3. The booking is re-read and assigned with the normal assignQuickOpsTech.
 *    If that fails the confirmation stays, is not repeated, and the result
 *    says the assignment is still pending. A retry is a plain assignment:
 *    the booking is confirmed by then, and the same assignee is idempotent.
 */
async function confirmAndAssignQuickOpsTech(booking, opts = {}) {
  if (!booking) return { ok: false, confirmed: false, error: 'not_found', statusCode: 404 };
  const status = bookingStatus(booking);
  if (status === 'cancelled' || jobCompleted(booking)) {
    return { ok: false, confirmed: false, error: 'locked', statusCode: 409, message: 'This job cannot be assigned' };
  }
  const resolved = await resolveAssignee(opts);
  if (!resolved.ok) return { ...resolved, confirmed: false, stage: 'assignee' };

  const bookingId = booking.id || booking.bookingId;
  const confirmFn = opts.confirm || require('./booking-confirm').confirmAppointment;
  let confirmation;
  try {
    confirmation = await confirmFn({
      bookingId,
      by: assignmentActor(opts),
      source: opts.source || 'quick_ops',
      event: opts.event,
      store: opts.store,
      prisma: opts.prisma,
      env: opts.env,
    });
  } catch (err) {
    confirmation = { ok: false, error: 'confirm_failed', reason: String(err && err.message || err).slice(0, 80) };
  }
  if (!confirmation || !confirmation.ok) {
    return {
      ok: false,
      confirmed: false,
      stage: 'confirm',
      error: (confirmation && confirmation.error) || 'confirm_failed',
      statusCode: (confirmation && confirmation.statusCode) || 409,
      message: 'The appointment could not be confirmed. No technician was assigned.',
    };
  }
  const confirmSummary = {
    transitioned: !!confirmation.transitioned,
    idempotent: !!confirmation.idempotent,
    notification: confirmation.notification || null,
  };

  // The confirmation notice may have written the booking again, so assign
  // against the stored version, not the one this request started with.
  let current = confirmation.booking;
  try {
    const fresh = await getBookingRecord(bookingId);
    if (fresh && fresh.exists && fresh.booking) current = fresh.booking;
  } catch { /* fall back to the confirmed copy; CAS still guards the write */ }

  let assigned;
  try {
    assigned = await assignQuickOpsTech(current, opts);
  } catch (err) {
    assigned = { ok: false, error: 'assign_failed', reason: String(err && err.message || err).slice(0, 80) };
  }
  if (!assigned || !assigned.ok) {
    return {
      ok: true,
      partial: true,
      confirmed: true,
      assigned: false,
      stage: 'assign',
      error: (assigned && assigned.error) || 'assign_failed',
      confirmation: confirmSummary,
      booking: current,
      bookingVersion: current && current.bookingVersion,
      assignment: assignmentFromBooking(current),
      message: ASSIGNMENT_PENDING_MESSAGE,
    };
  }
  return {
    ...assigned,
    confirmed: true,
    assigned: true,
    confirmation: confirmSummary,
    message: `Appointment confirmed — ${assigned.message}`,
  };
}

function reissueReplay(booking) {
  const notification = booking.techNotifyStatus === 'sent' ? 'sent' : 'failed';
  return {
    ...assignResult(booking, {
      idempotent: true,
      kind: booking.assignmentKind,
      notification,
      sms: { sent: notification === 'sent', reason: 'already_reissued' },
    }),
    message: 'This new job link was already created. If the technician did not get the text, send another new link.',
  };
}

/**
 * Admin action: replace the job link of the current assignment and text it
 * once. Who is assigned, pay and status stay as they are. The booking version
 * the admin was looking at must still be current, so a stale page cannot text
 * another assignee; repeating the same requestId never makes a second link.
 * The old link and its sessions end only when the new one is stored.
 */
async function reissueQuickOpsTechLink(booking, opts = {}) {
  const requestId = String(opts.requestId || '').trim();
  if (!/^[A-Za-z0-9_.:-]{8,120}$/.test(requestId)) {
    return { ok: false, error: 'idempotency_key_required', statusCode: 400, message: 'Could not send a new link. Refresh and try again.' };
  }
  const blocked = assignmentBlock(booking);
  if (blocked) return blocked;
  const assignment = assignmentFromBooking(booking);
  if (!assignment.assigned) {
    return { ok: false, error: 'not_assigned', statusCode: 409, message: 'No technician is assigned' };
  }
  const isReplay = async (row) => {
    const link = await readTechQuickOpsLink(row && row.techQuickOpsTokenHash);
    return !!link && link.reissueRequestId === requestId;
  };
  if (await isReplay(booking)) return reissueReplay(booking);

  const conflict = { ok: false, error: 'version_conflict', statusCode: 409, message: 'This job changed. Refresh and try again.' };
  const expected = opts.expectedBookingVersion;
  if (expected == null || expected === '' || Number(expected) !== Number(booking.bookingVersion || 0)) return conflict;

  // A saved technician must still be active; their current phone is used.
  const freelance = assignment.kind === 'freelance';
  let phoneE164 = freelance ? normalizeUsPhoneE164(booking.freelancePhone || '') : '';
  if (!freelance) {
    const resolved = await resolveAssignee({ techId: assignment.techId });
    if (!resolved.ok) return resolved;
    phoneE164 = resolved.assigneePhone;
  }
  if (!phoneE164) {
    return { ok: false, error: 'invalid_sms_recipient', statusCode: 409, message: 'The technician has no valid mobile number' };
  }

  const bookingId = booking.id || booking.bookingId;
  const minted = await createTechQuickOpsToken({ bookingId, phoneE164, reissueRequestId: requestId });
  if (!minted.ok) return minted;
  const notifyKey = notifyKeyFor(bookingId, minted.tokenHash);
  const committed = await commitAssignment(booking, {
    techQuickOpsTokenHash: minted.tokenHash,
    techNotifyKey: notifyKey,
    techNotifyStatus: 'pending',
    assignmentKind: assignment.kind,
    ...(freelance ? {} : { techLinkPhone: phoneE164 }),
    updatedAt: new Date().toISOString(),
    eventLog: appendEventLog(booking, {
      action: 'tech_link_reissued',
      by: assignmentActor(opts),
      kind: assignment.kind,
      techId: assignment.techId,
    }),
  });
  if (!committed.ok) {
    await revokeTechQuickOpsToken(minted.tokenHash);
    if (committed.error !== 'version_conflict') return committed;
    const latest = await reloadBooking(bookingId);
    return latest && await isReplay(latest) ? reissueReplay(latest) : conflict;
  }
  await retirePreviousLink(booking, opts);
  const sms = await textTech({
    booking: committed.booking,
    toE164: phoneE164,
    url: minted.opsUrl,
    idempotencyKey: notifyKey,
    prisma: opts.prisma,
    env: opts.env,
    provider: opts.provider,
  });
  const notification = sms && sms.sent === true ? 'sent' : 'failed';
  const recorded = await recordNotify(committed.booking, notification, notifyKey);
  return {
    ...assignResult(recorded.booking, {
      bookingVersion: recorded.bookingVersion,
      kind: assignment.kind,
      techUrl: minted.opsUrl,
      notification,
      sms,
    }),
    message: notification === 'sent'
      ? 'New job link sent. The previous link no longer works.'
      : 'New job link created, but the text failed. The previous link no longer works.',
  };
}

/**
 * Resend the existing job text. Does not mint a second link or a second outbox row.
 */
async function retryQuickOpsTechNotification(booking, opts = {}) {
  if (!booking) return { ok: false, error: 'not_found', statusCode: 404 };
  if (!hasAssignment(booking) || !booking.techQuickOpsTokenHash) {
    return { ok: false, error: 'not_assigned', statusCode: 409, message: 'Assigned — notification failed' };
  }
  if (booking.techNotifyStatus === 'sent') {
    return assignResult(booking, {
      idempotent: true,
      kind: booking.assignmentKind,
      notification: 'sent',
      sms: { sent: true, reason: null },
    });
  }
  // Texting a used or expired link again would only send a dead link.
  if (!techLinkIsUsable(await readTechQuickOpsLink(booking.techQuickOpsTokenHash))) {
    return { ok: false, error: 'link_inactive', statusCode: 409, message: 'This job link was already used or has expired. Send a new job link.' };
  }
  const key = smsSafeIdempotencyKey(booking.techNotifyKey || '');
  const prisma = opts.prisma || require('./prisma').tryGetPrisma();
  if (!key || !prisma || !prisma.smsOutbox) {
    return assignResult(booking, {
      kind: booking.assignmentKind,
      notification: 'failed',
      sms: { sent: false, reason: 'not_queued' },
    });
  }
  const row = await prisma.smsOutbox.findUnique({ where: { idempotencyKey: key } });
  if (!row) {
    return assignResult(booking, {
      kind: booking.assignmentKind,
      notification: 'failed',
      sms: { sent: false, reason: 'not_queued' },
    });
  }
  if (['sent', 'delivered'].includes(row.status) && row.providerMessageSid) {
    const recorded = await recordNotify(booking, 'sent', key);
    return assignResult(recorded.booking, {
      bookingVersion: recorded.bookingVersion,
      idempotent: true,
      kind: booking.assignmentKind,
      notification: 'sent',
      sms: { sent: true, reason: null },
    });
  }
  // F5: an attempt whose outcome is unknown may already be on the technician's
  // phone. It is resent only after Twilio reported a failure or the owner
  // confirmed it was not received.
  if (!require('./notification-delivery-state').smsResendAllowed(row)) {
    return assignResult(booking, {
      kind: booking.assignmentKind,
      notification: 'failed',
      sms: { sent: false, reason: row.resolvedAt ? 'delivery_resolved' : 'delivery_unknown' },
    });
  }
  if (row.status !== 'accepted' || row.providerMessageSid) {
    // Conditional, so a second simultaneous retry cannot send twice.
    await prisma.smsOutbox.updateMany({
      where: { id: row.id, status: row.status },
      data: {
        status: 'accepted',
        providerMessageSid: null,
        submitAttemptId: null,
        submitStartedAt: null,
        submitBodyHash: null,
        ambiguousAt: null,
        resolvedAt: null,
        resolvedBy: null,
        resolution: null,
        leaseToken: null,
        leaseExpiresAt: null,
        availableAt: new Date(),
      },
    });
  }
  let kick = null;
  try {
    kick = await kickSmsOutboxByIds([row.id], { prisma, env: opts.env, provider: opts.provider });
  } catch (err) {
    kick = { ok: false, error: 'kick_failed', reason: String(err && err.message || err).slice(0, 80) };
  }
  const outcome = notificationFromKick(kick, { reason: 'not_sent' });
  const recorded = await recordNotify(booking, outcome.notification, key);
  return assignResult(recorded.booking, {
    bookingVersion: recorded.bookingVersion,
    kind: booking.assignmentKind,
    notification: outcome.notification,
    sms: { sent: outcome.notification === 'sent', reason: outcome.reason },
  });
}

const FIELD_JOB_STATUSES = new Set([
  'assigned', 'accepted', 'en_route', 'arrived', 'in_progress', 'paused', 'issue_reported',
]);

/**
 * Removing a technician returns the job to the appointment state it had.
 * jobStatus 'confirmed' alone counts as confirmed (bookingStatus), so writing
 * it for a booking whose appointment was never confirmed (for example an
 * auction award on a pending booking) would confirm it silently.
 */
function jobStatusAfterUnassign(booking) {
  const appt = String(booking.appointmentStatus || '').toLowerCase();
  const st = String(booking.status || '').toLowerCase();
  return appt === 'confirmed' || st === 'confirmed' || booking.confirmedAt
    ? 'confirmed'
    : 'pending_review';
}

function hasAssignment(booking) {
  if (!booking) return false;
  return !!(
    booking.assignedTechId
    || booking.assignedTech
    || booking.freelancePhone
    || booking.assignmentKind
    || booking.techQuickOpsTokenHash
  );
}

/**
 * Take the job off the current technician so it can be assigned again.
 * Ends the job link and every session opened from it. Customer confirmation stays as it is.
 */
async function unassignQuickOpsTech(booking, opts = {}) {
  if (!booking) return { ok: false, error: 'not_found', statusCode: 404 };
  const actor = assignmentActor(opts);
  if (bookingStatus(booking) === 'cancelled' || jobCompleted(booking)) {
    return { ok: false, error: 'locked', statusCode: 409, message: 'This job cannot be reassigned' };
  }
  if (!hasAssignment(booking)) {
    return {
      ok: true,
      idempotent: true,
      booking,
      bookingVersion: booking.bookingVersion,
      assignment: assignmentFromBooking(booking),
      message: 'No technician is assigned.',
    };
  }
  const previous = assignmentFromBooking(booking);
  const now = new Date().toISOString();
  const jobStatus = String(booking.jobStatus || '').toLowerCase();
  const committed = await commitAssignment(booking, {
    assignedTechId: null,
    assignedTech: null,
    assignedTechName: null,
    assignedAt: null,
    assignmentKind: null,
    freelancePhone: null,
    techLinkPhone: null,
    techQuickOpsTokenHash: null,
    techNotifyStatus: null,
    techNotifyKey: null,
    quickOpsTechClose: false,
    jobStatus: FIELD_JOB_STATUSES.has(jobStatus) ? jobStatusAfterUnassign(booking) : booking.jobStatus,
    updatedAt: now,
    eventLog: appendEventLog(booking, {
      action: 'tech_unassigned',
      by: actor,
      kind: previous.kind || '',
      techId: previous.techId || '',
      techName: previous.name || '',
      phoneLast4: previous.freelancePhone ? previous.freelancePhone.slice(-4) : '',
    }),
  });
  if (!committed.ok) return committed;
  await retirePreviousLink(booking, opts);
  const assignment = assignmentFromBooking(committed.booking);
  return {
    ok: true,
    booking: committed.booking,
    bookingVersion: committed.bookingVersion,
    assignment,
    message: previous.label
      ? `Removed ${previous.label}. You can assign this job to someone else.`
      : 'Assignment removed. You can assign this job to someone else.',
  };
}

async function reloadBooking(bookingId) {
  const rec = await getBookingRecord(bookingId);
  if (!rec.exists || !rec.booking) return null;
  return rec.booking;
}

module.exports = {
  setQuickOpsTechRoster,
  resetQuickOpsTechRoster,
  listAssignableTechs,
  assignQuickOpsTech,
  confirmAndAssignQuickOpsTech,
  ASSIGNMENT_PENDING_MESSAGE,
  unassignQuickOpsTech,
  retryQuickOpsTechNotification,
  reissueQuickOpsTechLink,
  retirePreviousLink,
  reloadBooking,
};
