'use strict';

function escapeHtml(value) {
  return String(value == null ? '' : value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function chrome({ title, body, statusCode = 200, extraHeaders = {}, jsonLd = '' }) {
  return {
    statusCode,
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
      'Referrer-Policy': 'no-referrer',
      'X-Robots-Tag': 'noindex',
      ...extraHeaders,
    },
    body: `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8"/>
<meta name="viewport" content="width=device-width,initial-scale=1"/>
<meta name="referrer" content="no-referrer"/>
<title>${escapeHtml(title)}</title>
<style>
:root { color-scheme: light; }
body{margin:0;font-family:Georgia,serif;background:#f6f3ee;color:#14201c}
.wrap{max-width:430px;margin:0 auto;padding:20px 16px 40px}
.card{background:#fff;border:1px solid #d7d0c4;border-radius:14px;padding:18px 16px;margin:0 0 14px}
h1{font-size:1.35rem;margin:0 0 8px}
h2{font-size:0.78rem;letter-spacing:.08em;text-transform:uppercase;color:#5b6b64;margin:0 0 8px}
p,dt,dd{margin:0}
.row{display:flex;justify-content:space-between;gap:12px;padding:6px 0;border-bottom:1px solid #eee}
.row:last-child{border-bottom:0}
.k{color:#5b6b64}
.v{font-weight:600;text-align:right}
.note{margin-top:8px;color:#3b4a44;font-size:.95rem}
.status{display:inline-block;background:#e8efe9;color:#0b3d2e;border-radius:999px;padding:4px 10px;font-size:.8rem;margin-bottom:10px}
.actions{display:flex;flex-direction:column;gap:10px;margin-top:8px}
button,.btn{appearance:none;display:block;width:100%;box-sizing:border-box;border:0;border-radius:12px;padding:16px 14px;font:600 1.05rem/1.2 system-ui,sans-serif;text-align:center;text-decoration:none;color:#fff;background:#0b3d2e}
button.secondary,.btn.secondary{background:#2f4a43}
button.danger,.btn.danger{background:#7a1f1f}
button:disabled{opacity:.45}
.ghost{background:#efe8dc;color:#14201c}
.msg{min-height:1.2em;margin:8px 0 0;color:#7a1f1f}
.ok{color:#0b3d2e}
.sub{color:#5b6b64;font-size:.9rem}
label{display:block;font-size:.85rem;color:#5b6b64;margin:10px 0 4px}
input,select,textarea{width:100%;box-sizing:border-box;border:1px solid #d7d0c4;border-radius:10px;padding:12px;font:1rem/1.3 system-ui,sans-serif;background:#fff;color:#14201c}
textarea{min-height:76px;resize:vertical}
.veh{padding:8px 0;border-bottom:1px solid #eee}
.veh:last-of-type{border-bottom:0}
.addons{margin:4px 0 8px 18px;padding:0}
.warn{background:#fff6e8;border:1px solid #e6d3a8;border-radius:10px;padding:10px 12px;color:#6a4b12;font-size:.92rem;margin:8px 0}
</style>
</head>
<body>
<main class="wrap">${body}</main>
${jsonLd}
</body>
</html>`,
  };
}

const ADMIN_RECOVERY = `<p class="note">Sign in to Admin Ops, open the job on the Jobs Board and tap Open Quick Ops.</p>
<div class="actions"><a class="btn" href="/admin-ops.html">Sign in to Admin Ops</a></div>`;

// Same text for every invalid link, so it reveals nothing about the job.
const TECH_RECOVERY = `<p class="note">Have a technician account? Your assigned jobs are in the technician portal.</p>
<div class="actions"><a class="btn" href="/technician.html">Sign in to the portal</a></div>
<p class="note">No account? Ask the office to send you a new job link.</p>`;

// Recovery steps by link kind; payment links get none.
const RECOVERY = { admin: ADMIN_RECOVERY, tech: TECH_RECOVERY };

function neutralExpiredPage(kind = 'ops') {
  const title = kind === 'pay' ? 'Payment link expired or invalid' : 'Link expired or invalid';
  return chrome({
    title,
    statusCode: 400,
    body: `<section class="card"><h1>${escapeHtml(title)}</h1><p class="sub">This secure link is no longer valid.</p>${RECOVERY[kind] || ''}</section>`,
  });
}

/** Shown before the one-time link is spent. Carries no job data. */
function techOpenJobPage(token, { failed = false } = {}) {
  return chrome({
    title: 'Open job',
    statusCode: failed ? 503 : 200,
    body: `<section class="card"><h1>Your Cardetail1 job</h1>
<p class="sub">This link opens once and works on this phone for 12 hours after you open it. Customer details appear 12 hours before the arrival window.</p>
${failed ? '<p class="msg">Could not open the job. Your link still works, so try again.</p>' : ''}
<form class="actions" method="post" action="/ops/t/${encodeURIComponent(token)}" onsubmit="this.querySelector('button').disabled=true"><button type="submit" id="tq-open">Open job</button></form></section>`,
  });
}

function field(label, value) {
  if (!value) return '';
  return `<div class="row"><span class="k">${escapeHtml(label)}</span><span class="v">${escapeHtml(value)}</span></div>`;
}

function addonList(addons) {
  const list = Array.isArray(addons) ? addons : [];
  if (!list.length) return '<p class="sub">Add-ons: none</p>';
  return `<p class="sub">Add-ons:</p><ul class="addons">${list.map((a) => (
    `<li>${escapeHtml(a.name)}${a.qty > 1 ? ` &times; ${escapeHtml(a.qty)}` : ''}</li>`
  )).join('')}</ul>`;
}

function durationLabel(minutes) {
  const m = Number(minutes);
  if (!(m > 0)) return '';
  const h = Math.floor(m / 60);
  const rest = m % 60;
  if (!h) return `${rest} min`;
  return rest ? `${h} h ${rest} min` : `${h} h`;
}

/**
 * The appointment details both QuickOps pages share (admin /ops/q and
 * technician /ops/t). Built from projectJobSheet, which carries no money, so
 * rendering it on the technician page cannot leak the customer price.
 */
function jobSheetSection(sheet) {
  if (!sheet) return '';
  const vehicles = (sheet.vehicles || []).map((v, i) => `
  <div class="veh" data-job-vehicle="${i}">
    <p><strong>${escapeHtml(v.label)}</strong>${v.category ? ` <span class="sub">${escapeHtml(v.category)}</span>` : ''}</p>
    ${field('Package', v.packageName)}
    ${field('Tier', v.tier)}
    ${addonList(v.addons)}
  </div>`).join('');
  const prep = sheet.ceramicPrep;
  const days = (sheet.scheduleDays || []).length > 1 ? sheet.scheduleDays.join(', ') : '';
  return `<section class="card" id="job-sheet">
  <h2>${sheet.vehicleCount > 1 ? `${escapeHtml(sheet.vehicleCount)} vehicles` : 'Vehicle &amp; services'}</h2>
  ${vehicles || '<p class="sub">No vehicle details on file.</p>'}
  ${(sheet.appointmentAddons || []).length ? addonList(sheet.appointmentAddons) : ''}
  ${field('Duration', durationLabel(sheet.durationMinutes))}
  ${field('Service days', days)}
  ${field('Location', sheet.serviceLocation)}
  ${field('Water on site', sheet.water)}
  ${field('Power on site', sheet.electricity)}
  ${sheet.accessNotes ? `<p class="note" data-contact="access"><strong>Access:</strong> ${escapeHtml(sheet.accessNotes)}</p>` : ''}
  ${sheet.customerNote ? `<p class="note" data-contact="note"><strong>Customer note:</strong> ${escapeHtml(sheet.customerNote)}</p>` : ''}
  ${prep ? `<div class="warn"><strong>Ceramic prep</strong>${prep.packageName ? ` &middot; ${escapeHtml(prep.packageName)}` : ''}${prep.sizeLabel ? ` &middot; ${escapeHtml(prep.sizeLabel)}` : ''}${prep.companionInterior ? ' &middot; with interior' : ''}${prep.sequencingNote ? `<br>${escapeHtml(prep.sequencingNote)}` : ''}${(prep.curingInstructions || []).map((line) => `<br>&bull; ${escapeHtml(line)}`).join('')}</div>` : ''}
</section>`;
}

function ceramicStaffCard(view) {
  const ceramic = view && view.ceramic;
  const internal = ceramic && ceramic.internal;
  if (!internal) return '';
  const audit = Array.isArray(internal.auditHistory) ? internal.auditHistory : [];
  const latest = audit.length ? audit[audit.length - 1] : null;
  return `<section class="card">
  <h2>Assigned coating</h2>
  <p class="sub">${escapeHtml(internal.staffDisclosure || '')}</p>
  ${(ceramic.serviceLineItems || []).map((line) => field(line.name || line.serviceId, `${line.completionStatus || 'pending'} · $${Number(line.price || 0).toFixed(2)}`)).join('')}
  ${ceramic.sequencingNote ? `<p class="note">${escapeHtml(ceramic.sequencingNote)}</p>` : ''}
  ${(ceramic.serviceLineItems || []).filter((line) => line.completionStatus !== 'completed').map((line) => (
    `<button type="button" class="secondary" data-action="complete_service_line" data-service-id="${escapeHtml(line.serviceId || '')}">Mark ${escapeHtml(line.name || 'service')} complete</button>`
  )).join('')}
  ${field('Public package', ceramic.packageName)}
  ${field('Manufacturer', internal.coatingManufacturer)}
  ${field('Product', internal.coatingProduct)}
  ${field('SKU', internal.internalSku)}
  ${field('Documented durability', internal.durabilityMonths ? `up to ${internal.durabilityMonths} months` : '')}
  ${field('Batch / lot', internal.batchOrLotNumber)}
  ${field('Bottle opened', internal.bottleOpenedAt)}
  ${field('Expiration', internal.expirationDate)}
  ${field('Application date', internal.applicationDate)}
  ${field('Installer', internal.installer)}
  ${internal.internalNotes ? `<p class="note">${escapeHtml(internal.internalNotes)}</p>` : ''}
  ${(internal.cureRequirements || []).map((line) => `<p class="note">${escapeHtml(line)}</p>`).join('')}
  ${latest ? `<p class="sub">Last audit: ${escapeHtml(latest.action || '')} ${escapeHtml(latest.at || '')}</p>` : ''}
</section>`;
}

function quickOpsPage(view, csrfToken) {
  const a = view.actions || {};
  const money = view.money || {};
  const paidLine = money.remainingCents > 0
    ? field('Remaining', money.remainingLabel)
    : `<div class="row"><span class="k">Balance</span><span class="v">Paid / No balance due</span></div>`;
  const methodLine = money.methodLabel ? field('Method', money.methodLabel) : '';
  const lockedNote = view.paid && view.completed
    ? '<p class="sub">Paid / completed — details are locked</p>'
    : view.paid
      ? '<p class="sub">Paid — the service stays open until it is finished</p>'
      : view.completed
        ? '<p class="sub">Service finished — a balance is still open</p>'
        : '';
  const request = view.request
    ? `<section class="card"><h2>Request</h2><p>${escapeHtml(view.request.summary)}</p></section>`
    : (view.cancelRequested
      ? '<section class="card"><h2>Request</h2><p>Cancellation requested — appointment still scheduled.</p></section>'
      : '');
  const buttons = [
    a.confirm ? '<button type="button" data-action="confirm">Confirm appointment</button>' : '',
    a.cancel ? '<button type="button" class="danger" data-action="cancel" data-confirm="Cancel this appointment?">Cancel appointment</button>' : '',
    a.finish ? '<button type="button" data-action="finish_job" data-confirm="Mark this job finished? The customer gets one review request by text (only if they allowed texts). If a balance is still due, they also get the usual payment notice.">Mark job finished</button>' : '',
    a.approve ? '<button type="button" data-action="approve">Approve request</button>' : '',
    a.reject ? '<button type="button" class="danger" data-action="reject">Reject request</button>' : '',
    a.call ? `<a class="btn secondary" href="${escapeHtml(view.telUrl)}">Call customer</a>` : '',
    a.text ? '<button type="button" class="secondary" data-action="text">Text customer</button>' : '',
    a.map ? `<a class="btn ghost" href="${escapeHtml(view.mapUrl)}" target="_blank" rel="noopener noreferrer">Open map</a>` : '',
    a.payment ? '<button type="button" class="secondary" data-action="copy_pay">Copy payment link</button>' : '',
    a.payment ? '<button type="button" class="secondary" data-action="text_pay">Text payment link</button>' : '',
    a.cash && a.finish ? '<button type="button" data-action="record_cash" data-performed="1" data-confirm="Record the full cash payment and mark this service finished?">Cash received and finish</button>' : '',
    a.card && a.finish ? '<button type="button" data-action="record_card" data-performed="1" data-confirm="Record the full card payment and mark this service finished?">Card received and finish</button>' : '',
    a.cash ? '<button type="button" class="secondary" data-action="record_cash" data-confirm="Record the remaining balance as cash? The service stays open until it is finished.">Record cash</button>' : '',
    a.card ? '<button type="button" class="secondary" data-action="record_card" data-confirm="Record the remaining balance as card on site? The service stays open until it is finished.">Record card</button>' : '',
    !a.payment && !a.cash && !a.card ? '<p class="sub">Paid / No balance due</p>' : '',
    lockedNote,
  ].filter(Boolean).join('');
  return chrome({
    title: 'Quick Ops',
    extraHeaders: { 'X-Qo-Csrf': csrfToken },
    body: `
<section class="card">
  <div class="status">${escapeHtml(view.status)}</div>
  <h1>${escapeHtml(view.customer.name || 'Customer')}</h1>
  ${field('Phone', view.customer.phone)}
</section>
${jobSheetSection(view.jobSheet)}
<section class="card">
  <h2>Service</h2>
  ${field('Package', (view.ceramic && view.ceramic.packageName) || view.service.package)}
  ${field('Approved', money.approvedLabel)}
  ${field('Paid', money.paidLabel)}
  ${methodLine}
  ${paidLine}
  ${field('Date', view.service.date)}
  ${field('Window', view.service.window)}
  ${field('Address', view.service.address)}
  <div class="row"><span class="k">Technician</span><span class="v" id="qo-tech-label">${escapeHtml((view.assignment && view.assignment.label) || '—')}</span></div>
  ${field('Tech payout', money.payoutLabel)}
</section>
${a.assign || a.confirmAssign ? `<section class="card">
  <h2>${a.assign ? 'Assign technician' : 'Confirm &amp; assign'}</h2>
  ${a.assign ? '' : '<p class="warn" id="qo-pending-note">This appointment is not confirmed yet. Confirm &amp; assign confirms it first, which sends the customer the usual confirmation, and then sends the job to the technician.</p>'}
  <p id="qo-assigned" class="status">${view.assignment && view.assignment.assigned ? `Assigned to ${escapeHtml(view.assignment.label)}` : 'No technician is assigned.'}</p>
  <div class="actions">
    <button type="button" class="secondary" id="qo-unassign" data-action="unassign_tech" data-confirm="Remove this job from the assigned technician? You can assign it to someone else after." ${a.unassign && view.assignment && view.assignment.assigned ? '' : 'hidden'}>Remove assignment</button>
    ${a.reissueLink ? '<button type="button" class="secondary" id="qo-reissue" data-action="reissue_tech_link" data-confirm="Text the assigned technician a new job link? The previous link and any page opened from it stop working.">Send new job link</button>' : ''}
  </div>
  <p class="sub">Send this job to someone already on the roster, or type a mobile number. Assigning sends a text right away: a saved technician gets the portal link on the phone in their account, and a new number gets a one-time job link. The text does not include the customer address or phone. The job total stays hidden. An extra they add waits for customer approval and is not charged before that.</p>
  <label for="qo-tech">Registered technician</label>
  <select id="qo-tech"><option value="">Load the roster, or leave blank</option></select>
  <div class="actions"><button type="button" class="secondary" data-action="list_techs">Load roster</button></div>
  <label for="qo-phone">Freelance phone</label>
  <input id="qo-phone" inputmode="tel" autocomplete="tel" placeholder="(201) 555-0100">
  <p class="sub">If this number already belongs to a technician, the job goes to that account instead of a one-off link.</p>
  <label for="qo-tech-pay">Technician pay ($)</label>
  <input id="qo-tech-pay" inputmode="decimal" placeholder="80.00" value="${money.payoutCents == null ? '' : escapeHtml(String(money.payoutCents / 100))}">
  <p class="sub">${money.payoutCents == null ? 'Technician pay is not set. Enter it below and save. The technician page only shows that amount.' : 'This is the only amount the technician sees. The customer price stays on this page.'}</p>
  <div class="actions">
    <button type="button" data-action="set_tech_pay">Save technician pay</button>
    ${a.assign
      ? `<button type="button" data-action="assign_tech" id="qo-assign-btn">${view.assignment && view.assignment.assigned ? 'Reassign technician' : 'Assign technician'}</button>`
      : '<button type="button" data-action="confirm_assign_tech" id="qo-assign-btn" data-confirm="Confirm this appointment and assign the technician? The customer gets the confirmation first.">Confirm &amp; assign</button>'}
  </div>
</section>` : ''}
${a.adjust ? `<section class="card">
  <h2>Change price</h2>
  <p class="warn">Changing the customer price does not change technician pay. Save technician pay to change that amount.</p>
  <label for="qo-adj-type">Change</label>
  <select id="qo-adj-type"><option value="increase">Increase</option><option value="decrease">Decrease</option></select>
  <label for="qo-adj-amount">Amount ($)</label>
  <input id="qo-adj-amount" inputmode="decimal" placeholder="20.00">
  <label for="qo-adj-note">Note (required)</label>
  <textarea id="qo-adj-note" maxlength="500" placeholder="Why the price is changing"></textarea>
  <p class="sub" id="qo-adj-preview"></p>
  <div class="actions"><button type="button" data-action="adjust_price">Apply price change</button></div>
</section>` : ''}
${request}
${ceramicStaffCard(view)}
<section class="card">
  <h2>Actions</h2>
  <div class="actions">${buttons}</div>
  <p class="msg" id="qo-msg"></p>
</section>
<p class="sub" data-owner-links>Owner tools: <a href="/admin/owner-studio/booking-policy">Booking policy</a> · <a href="/admin/owner-studio/durations">Service durations</a></p>
<script>
(function(){
  var csrf = ${JSON.stringify(csrfToken)};
  var bookingVersion = ${JSON.stringify(view.bookingVersion || 0)};
  var approvedCents = ${JSON.stringify(money.approvedCents || 0)};
  var payoutCents = ${JSON.stringify(money.payoutCents)};
  var msg = document.getElementById('qo-msg');
  function setMsg(text, ok){ msg.textContent = text || ''; msg.className = 'msg' + (ok ? ' ok' : ''); }
  function dollars(cents){ return '$' + (Math.max(0, Math.round(cents)) / 100).toFixed(2); }
  function previewAdjust(){
    var el = document.getElementById('qo-adj-preview');
    var amountEl = document.getElementById('qo-adj-amount');
    var typeEl = document.getElementById('qo-adj-type');
    if (!el || !amountEl || !typeEl) return;
    var raw = String(amountEl.value || '').replace(/[^0-9.]/g, '');
    var cents = Math.round(Number(raw) * 100);
    if (!cents) { el.textContent = payoutCents == null ? 'Technician pay is not set yet.' : ('Technician pay stays ' + dollars(payoutCents) + '.'); return; }
    var next = typeEl.value === 'decrease' ? approvedCents - cents : approvedCents + cents;
    if (next < 0) { el.textContent = 'That decrease is larger than the balance.'; return; }
    var line = 'New total ' + dollars(next) + '.';
    line += payoutCents == null ? ' Technician pay stays unset.' : (' Technician pay stays ' + dollars(payoutCents) + '.');
    el.textContent = line;
  }
  var amountEl = document.getElementById('qo-adj-amount');
  var typeEl = document.getElementById('qo-adj-type');
  if (amountEl) amountEl.addEventListener('input', previewAdjust);
  if (typeEl) typeEl.addEventListener('change', previewAdjust);
  previewAdjust();
  var busy = false;
  var reissueKey = ''; // kept until the server answers, so a lost reply never sends twice
  document.addEventListener('click', async function(ev){
    var btn = ev.target.closest('[data-action]');
    if (!btn) return;
    if (busy) return;
    var action = btn.getAttribute('data-action');
    var confirmText = btn.getAttribute('data-confirm');
    if (confirmText && !window.confirm(confirmText)) return;
    var payload = { action: action, bookingVersion: bookingVersion, serviceId: btn.getAttribute('data-service-id') || '' };
    if (btn.getAttribute('data-performed') === '1') payload.confirmServicePerformed = true;
    if (action === 'assign_tech' || action === 'confirm_assign_tech') {
      payload.techId = (document.getElementById('qo-tech') || {}).value || '';
      payload.phone = (document.getElementById('qo-phone') || {}).value || '';
      if (!payload.techId && !String(payload.phone).trim()) { setMsg('Choose a technician or enter a phone'); return; }
    }
    if (action === 'reissue_tech_link') {
      reissueKey = reissueKey || (Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 12));
      payload.idempotencyKey = reissueKey;
    }
    if (action === 'set_tech_pay') {
      payload.amountDollars = (document.getElementById('qo-tech-pay') || {}).value || '';
      if (!String(payload.amountDollars).trim()) { setMsg('Enter the technician pay'); return; }
    }
    if (action === 'adjust_price') {
      payload.type = (document.getElementById('qo-adj-type') || {}).value || '';
      payload.amountDollars = (document.getElementById('qo-adj-amount') || {}).value || '';
      payload.reason = (document.getElementById('qo-adj-note') || {}).value || '';
      if (String(payload.reason).trim().length < 8) { setMsg('Add a note of at least 8 characters'); return; }
    }
    btn.disabled = true;
    busy = true;
    try {
      var res = await fetch('/.netlify/functions/admin-quick-ops', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json', 'x-qo-csrf': csrf },
        body: JSON.stringify(payload)
      });
      var data = await res.json().catch(function(){ return {}; });
      if (action === 'reissue_tech_link' && res.status < 500) reissueKey = '';
      if (action === 'copy_pay' && data.payUrl) {
        try { await navigator.clipboard.writeText(data.payUrl); setMsg('Payment link copied', true); }
        catch (e) { setMsg(data.payUrl, true); }
        return;
      }
      if (action === 'list_techs' && data.ok) {
        var sel = document.getElementById('qo-tech');
        var techs = data.technicians || [];
        function esc(s){ return String(s == null ? '' : s).replace(/[&<>"']/g, function(c){ return ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]); }); }
        sel.innerHTML = '<option value="">Leave blank to use the phone</option>' + techs.map(function(t){
          return '<option value="' + esc(t.techId) + '">' + esc(t.fullName) + '</option>';
        }).join('');
        setMsg(techs.length ? 'Roster loaded' : 'No active technicians', true);
        return;
      }
      if (data.delivery) {
        var good = data.delivery === 'delivered' || data.delivery === 'accepted';
        setMsg(data.message || '', good);
        return;
      }
      if (data.partial) {
        // Confirmed, but the technician was not assigned: say so, then show
        // the confirmed page, where Assign technician retries safely.
        setMsg(data.message || 'Appointment confirmed — Technician assignment pending.');
        setTimeout(function(){ location.reload(); }, 2500);
        return;
      }
      if (!res.ok || data.ok === false) { setMsg(data.message || data.error || 'Could not complete'); return; }
      if (typeof data.bookingVersion === 'number') bookingVersion = data.bookingVersion;
      if (data.assignment) {
        var assignedText = data.assignment.label ? ('Assigned to ' + data.assignment.label) : 'No technician is assigned.';
        var assignedEl = document.getElementById('qo-assigned');
        var techLabel = document.getElementById('qo-tech-label');
        var unassignBtn = document.getElementById('qo-unassign');
        if (assignedEl) assignedEl.textContent = assignedText;
        if (techLabel) techLabel.textContent = data.assignment.label || '—';
        if (unassignBtn) unassignBtn.hidden = !data.assignment.label;
      }
      if (data.techUrl) {
        try { await navigator.clipboard.writeText(data.techUrl); } catch (e) {}
        setMsg((data.message || 'Link ready') + ' ' + data.techUrl, true);
        if (data.reload) setTimeout(function(){ location.reload(); }, 2500);
        return;
      }
      setMsg(data.message || 'Done', true);
      if (data.reload) location.reload();
    } catch (e) { setMsg('Network error'); }
    finally { btn.disabled = false; busy = false; }
  });
})();
</script>`,
  });
}

function techQuickOpsPage(view, csrfToken) {
  const a = view.actions || {};
  const buttons = [
    a.call ? `<a class="btn secondary" data-contact="call" href="${escapeHtml(view.telUrl)}">Call customer</a>` : '',
    a.map ? `<a class="btn ghost" data-contact="map" href="${escapeHtml(view.mapUrl)}" target="_blank" rel="noopener noreferrer">Open map</a>` : '',
    a.arrive ? '<button type="button" id="tq-arrive" data-action="arrive">I\'ve arrived</button>' : '',
    a.payment ? '<button type="button" class="secondary" data-action="text_pay">Text payment link to customer</button>' : '',
    a.payment ? '<button type="button" class="ghost" data-action="copy_pay">Copy payment link</button>' : '',
    a.collectCash ? '<button type="button" data-action="record_cash" data-performed="1" data-confirm="Confirm the service is done and the full balance was paid in cash? Your pay does not change.">Cash received and finish</button>' : '',
    a.collectCash ? '<button type="button" class="secondary" data-action="record_cash" data-confirm="Record the cash payment only? This does not finish the service. Your pay does not change.">Cash received</button>' : '',
    a.collectCard ? '<label for="tq-card-ref">Card receipt reference</label><input id="tq-card-ref" maxlength="40" placeholder="Terminal reference" autocomplete="off"><button type="button" data-action="record_card" data-performed="1">Card received and finish</button><button type="button" class="secondary" data-action="record_card">Card received</button>' : '',
    !a.payment ? '<p class="sub">No payment link to send.</p>' : '',
  ].filter(Boolean).join('');
  const contact = view.piiLocked
    ? `<p class="sub" data-pii-lock>${escapeHtml(view.piiLockMessage || 'Customer details are not available yet.')}</p>`
    : view.contactRestricted
      ? '<p class="sub">Customer contact is hidden after the job is complete and paid.</p>'
      : `${view.service.address ? field('Address', view.service.address) : ''}`;
  return chrome({
    title: 'Technician job',
    extraHeaders: { 'X-Tq-Csrf': csrfToken },
    body: `
<section class="card">
  <div class="status">${escapeHtml(view.status)}</div>
  <h1>${escapeHtml(view.customer.name || 'Customer')}</h1>
  <p class="sub">Your pay is the amount the office entered. The customer price stays off this page. Arrival does not complete the job or take payment.</p>
</section>
<section class="card">
  <h2>Your pay</h2>
  <p id="tq-pay" style="font-size:1.8rem;font-weight:700;margin:4px 0">${view.yourPay && view.yourPay.set ? escapeHtml(view.yourPay.label) : 'Not set yet'}</p>
  <p class="sub">This is what you receive for this job.</p>
</section>
<section class="card">
  <h2>Job</h2>
  <div id="tq-contact">${contact}</div>
  ${field('Package', view.service.package)}
  ${field('Date', view.service.date)}
  ${field('Window', view.service.window)}
</section>
${jobSheetSection(view.jobSheet)}
${a.increase ? `<section class="card">
  <h2>Add to the payment</h2>
  <p class="sub">Type only the extra. It is saved for customer approval and is not charged before they approve it. Your pay does not change when you add it. You still do not see the original price.</p>
  <label for="tq-adj-amount">Extra amount ($)</label>
  <input id="tq-adj-amount" inputmode="decimal" placeholder="20.00">
  <label for="tq-adj-note">Note (required)</label>
  <textarea id="tq-adj-note" maxlength="500" placeholder="What the extra charge is for"></textarea>
  <div class="actions"><button type="button" data-action="adjust_price">Save extra for approval</button></div>
</section>` : ''}
<section class="card">
  <h2>Customer payment</h2>
  <div class="actions" id="tq-actions">${buttons}</div>
  <p class="msg" id="tq-msg"></p>
</section>
<script>
(function(){
  var csrf = ${JSON.stringify(csrfToken)};
  var bookingVersion = ${JSON.stringify(view.bookingVersion || 0)};
  var msg = document.getElementById('tq-msg');
  function setMsg(text, ok){ msg.textContent = text || ''; msg.className = 'msg' + (ok ? ' ok' : ''); }
  function esc(s){ return String(s == null ? '' : s).replace(/[&<>"']/g, function(c){ return ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]); }); }
  function clearContact(message) {
    var box = document.getElementById('tq-contact');
    if (box) {
      box.textContent = '';
      var hidden = document.createElement('p');
      hidden.className = 'sub';
      hidden.textContent = message || 'Customer contact is hidden after the job is complete and paid.';
      box.appendChild(hidden);
    }
    document.querySelectorAll('[data-contact]').forEach(function(el){ el.remove(); });
  }
  function applyView(view){
    if (!view) return;
    var payEl = document.getElementById('tq-pay');
    if (payEl) payEl.textContent = (view.yourPay && view.yourPay.set) ? view.yourPay.label : 'Not set yet';
    if (view.piiLocked) clearContact(view.piiLockMessage);
    else if (view.contactRestricted) clearContact();
    var arrive = document.getElementById('tq-arrive');
    if (arrive && view.actions && view.actions.arrive === false) arrive.hidden = true;
  }
  async function refreshView(){
    try {
      var res = await fetch('/.netlify/functions/tech-quick-ops', {
        method: 'GET',
        credentials: 'same-origin',
        cache: 'no-store',
        headers: { accept: 'application/json' }
      });
      if (res.status === 401 || res.status === 403) {
        clearContact('This page has expired. Open your newest job link, or sign in at cardetail1.com/technician.html.');
        return;
      }
      var data = await res.json().catch(function(){ return {}; });
      if (data && data.view) applyView(data.view);
    } catch (e) {}
  }
  document.addEventListener('click', async function(ev){
    var btn = ev.target.closest('[data-action]');
    if (!btn) return;
    var action = btn.getAttribute('data-action');
    var payload = { action: action, bookingVersion: bookingVersion };
    if (btn.getAttribute('data-performed') === '1') payload.confirmServicePerformed = true;
    if (action === 'adjust_price') {
      payload.type = 'increase';
      payload.amountDollars = (document.getElementById('tq-adj-amount') || {}).value || '';
      payload.reason = (document.getElementById('tq-adj-note') || {}).value || '';
      if (!String(payload.amountDollars).trim()) { setMsg('Enter the extra amount'); return; }
      if (String(payload.reason).trim().length < 8) { setMsg('Add a note of at least 8 characters'); return; }
      if (!window.confirm('Save this extra for customer approval? It is not charged until they approve it.')) return;
    }
    if (action === 'record_card') {
      payload.reference = (document.getElementById('tq-card-ref') || {}).value || '';
      if (!String(payload.reference).trim()) { setMsg('Enter the terminal reference'); return; }
      var cardConfirm = btn.getAttribute('data-performed') === '1'
        ? 'Confirm the service is done and the card payment was approved on the terminal? Your pay does not change.'
        : 'Confirm the card payment was approved on the terminal? This does not finish the service. Your pay does not change.';
      if (!window.confirm(cardConfirm)) return;
    }
    if (action === 'record_cash') {
      var cashConfirm = btn.getAttribute('data-confirm') || 'Record this payment?';
      if (!window.confirm(cashConfirm)) return;
    }
    btn.disabled = true;
    try {
      var res = await fetch('/.netlify/functions/tech-quick-ops', {
        method: 'POST',
        credentials: 'same-origin',
        cache: 'no-store',
        headers: { 'content-type': 'application/json', 'x-tq-csrf': csrf },
        body: JSON.stringify(payload)
      });
      var data = await res.json().catch(function(){ return {}; });
      if (typeof data.bookingVersion === 'number') bookingVersion = data.bookingVersion;
      if (data.view) applyView(data.view);
      if (action === 'copy_pay' && data.payUrl) {
        try { await navigator.clipboard.writeText(data.payUrl); setMsg(data.message || 'Payment link copied', true); }
        catch (e) { setMsg(data.message || 'Payment link ready', true); }
        return;
      }
      if (data.delivery) {
        var good = data.delivery === 'delivered' || data.delivery === 'accepted';
        setMsg(data.message || '', good);
        refreshView();
        return;
      }
      if (!res.ok || data.ok === false) { setMsg(data.message || data.error || 'Could not complete'); return; }
      setMsg(data.message || 'Done', true);
      refreshView();
      if (data.reload) location.reload();
    } catch (e) { setMsg('Network error'); }
    finally { btn.disabled = false; }
  });
  setInterval(refreshView, 8000);
})();
</script>`,
  });
}

function paymentPage({ amountLabel, clientConfigUrl, csrf }) {
  return chrome({
    title: 'Pay Cardetail1',
    body: `
<section class="card">
  <h1>Cardetail1</h1>
  <p class="sub">Secure payment for your mobile detailing appointment.</p>
  <div class="row"><span class="k">Amount due</span><span class="v">${escapeHtml(amountLabel)}</span></div>
</section>
<section class="card">
  <div id="payment-element"></div>
  <div class="actions" style="margin-top:14px">
    <button type="button" id="pay-btn">Pay now</button>
  </div>
  <p class="msg" id="pay-msg"></p>
</section>
<script src="https://js.stripe.com/v3/"></script>
<script>
(function(){
  var msg = document.getElementById('pay-msg');
  var btn = document.getElementById('pay-btn');
  var stripe, elements;
  function setMsg(text, ok){ msg.textContent = text || ''; msg.className = 'msg' + (ok ? ' ok' : ''); }
  async function boot(){
    var token = location.pathname.split('/').filter(Boolean).pop() || '';
    var cfg = await fetch('/.netlify/functions/stripe-config').then(function(r){ return r.json(); });
    var intent = await fetch('/.netlify/functions/payment-resume', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'intent', token: token })
    }).then(function(r){ return r.json(); });
    if (!intent.ok) { setMsg(intent.message || intent.error || 'Payment unavailable'); btn.disabled = true; return; }
    stripe = Stripe(cfg.publishableKey);
    elements = stripe.elements({ clientSecret: intent.clientSecret, customerSessionClientSecret: intent.customerSessionClientSecret || undefined });
    elements.create('payment', { layout: 'tabs' }).mount('#payment-element');
  }
  btn.addEventListener('click', async function(){
    if (!stripe || !elements) return;
    btn.disabled = true;
    var result = await stripe.confirmPayment({
      elements: elements,
      redirect: 'if_required',
      confirmParams: { return_url: location.href }
    });
    if (result.error) { setMsg(result.error.message || 'Payment failed'); btn.disabled = false; return; }
    setMsg('Payment submitted. Waiting for confirmation…', true);
  });
  boot().catch(function(){ setMsg('Could not load payment'); });
})();
</script>`,
  });
}

function extraProposalPage({ amountLabel, reason, status, token } = {}) {
  if (!status || status === 'missing') {
    return chrome({
      title: 'Proposal unavailable',
      statusCode: 404,
      body: '<section class="card"><h1>This proposal link is not valid.</h1></section>',
    });
  }
  const pending = status === 'pending_customer';
  const decided = status === 'applied'
    ? 'This extra is already approved and was added to your total once.'
    : status === 'declined'
      ? 'This extra was declined. Your total did not change.'
      : status === 'approved'
        ? 'This extra is approved.'
        : '';
  const actions = pending
    ? `<div class="actions">
    <button type="button" id="extra-approve" data-decision="approve">Approve extra</button>
    <button type="button" class="secondary" id="extra-decline" data-decision="decline">Decline extra</button>
  </div>`
    : '';
  return chrome({
    title: 'Review extra',
    body: `
<section class="card">
  <h1>Review this extra</h1>
  <p class="sub">Approving adds this amount to your total once. Declining leaves the total unchanged.</p>
  <div class="row"><span class="k">Extra</span><span class="v" id="extra-amount">${escapeHtml(amountLabel || '')}</span></div>
  <p class="note" id="extra-reason">${escapeHtml(reason || '')}</p>
  ${decided ? `<p class="sub" id="extra-state">${escapeHtml(decided)}</p>` : ''}
  ${actions}
  <p class="msg" id="extra-msg"></p>
</section>
<script>
(function(){
  var token = ${JSON.stringify(token || '')};
  var msg = document.getElementById('extra-msg');
  function setMsg(text, ok){ if (!msg) return; msg.textContent = text || ''; msg.className = 'msg' + (ok ? ' ok' : ''); }
  document.addEventListener('click', async function(ev){
    var btn = ev.target.closest('[data-decision]');
    if (!btn) return;
    var decision = btn.getAttribute('data-decision');
    btn.disabled = true;
    try {
      var res = await fetch('/.netlify/functions/customer-portal-action', {
        method: 'POST',
        cache: 'no-store',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          action: decision === 'approve' ? 'approve_extra' : 'decline_extra',
          token: token
        })
      });
      var data = await res.json().catch(function(){ return {}; });
      if (!res.ok || data.ok === false) {
        setMsg(data.message || 'Could not save your decision');
        btn.disabled = false;
        return;
      }
      document.querySelectorAll('[data-decision]').forEach(function(el){ el.hidden = true; });
      if (decision === 'approve') {
        setMsg(data.idempotent ? 'Already approved. The total was updated once.' : 'Approved. This extra was added to your total once.', true);
      } else {
        setMsg('Declined. Your total did not change.', true);
      }
    } catch (e) {
      setMsg('Network error');
      btn.disabled = false;
    }
  });
})();
</script>`,
  });
}

module.exports = {
  escapeHtml,
  chrome,
  neutralExpiredPage,
  techOpenJobPage,
  quickOpsPage,
  techQuickOpsPage,
  paymentPage,
  extraProposalPage,
  jobSheetSection,
};
