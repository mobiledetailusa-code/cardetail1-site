'use strict';

/**
 * A7b: Shared Drive retention for the encrypted backups (docs/engineering/features/cloud-backup-runner.md §5).
 *
 * Contract (privacy policy: every backup copy is gone at most 70 days after that copy was made):
 *   - A copy is never removed before FLOOR_DAYS (35) and must be gone by MAX_DAYS (70), counted from the
 *     creation of the copy (the earlier of the timestamp in its name and Drive's createdTime).
 *   - mode "delete": permanent delete (files.delete; Shared Drive Manager). retentionDays in
 *     [35, 70 - DELETE_SLACK_DAYS]; the operational value is 60.
 *   - mode "trash": move to the Shared Drive trash (Content manager); Google purges trash after 30 days,
 *     so retentionDays + 30 + TRASH_SLACK_DAYS must stay <= 70 (retentionDays <= 38).
 *   - Only files this runner wrote are ever touched: the exact names, cd1Key appProperties, SHA-256
 *     fields and folder that scripts/cloud-backup/runner.js produces. Anything else in the folder is an
 *     anomaly: it is reported, never touched, and it blocks every removal in that run.
 *   - Before anything is removed: the newest copy of each component is fresh (< 26 h), listed in a
 *     manifest with the same SHA-256, byte-identical on download, identical in R2, and (when the
 *     passphrase is configured) decrypts and verifies. Enough complete days remain after removal.
 *   - Never during the backup or verify-remote windows, never while the backup lease is held, never
 *     two retention runs at once (own lease). At most maxDelete removals per run, oldest first (a backlog
 *     drains over several runs); a plan that would remove most of the copies at once is refused.
 *   - Preventive alerts (alertLevels): warn one day past retention, critical about 3 days before the limit.
 *   - Dry run is the default. Apply needs --apply AND CD1_DRIVE_RETENTION_APPLY=1. The plan manifest is
 *     written to R2 before the first removal, the result manifest after the last; a run interrupted in
 *     between is detected and reported by the next run. Removal is idempotent (404 = already gone).
 *
 * No personal data is read or logged: only file names, Drive ids, sizes, timestamps and digests.
 */

const crypto = require('crypto');

const FLOOR_DAYS = 35;
const MAX_DAYS = 70;
const TRASH_HOLD_DAYS = 30;
const TRASH_SLACK_DAYS = 2;
const DELETE_SLACK_DAYS = 7;
const DAY_MS = 86400000;
const FRESH_HOURS = 26;
const RUNNER_START = Date.parse('2026-12-01T00:00:00Z'); // no runner object can be older than this
const CREATE_LAG = { beforeMs: 10 * 60000, afterMs: 6 * 3600000 }; // createdTime vs name timestamp
const MODIFY_TOLERANCE_MS = 10 * 60000;
const DEFAULT_MAX_DELETE = 12; // per run, oldest first; a normal day adds 3 (blob, pg, manifest), so a backlog drains 9/day
const DEFAULT_MIN_COMPLETE_DAYS = 7;
const BACKUP_LOCK_KEY = 'control/locks/backup.lock';
const RETENTION_LOCK_KEY = 'control/locks/retention.lock';
const AUDIT_PREFIX = 'control/retention/';
const SCHEMA = 'cd1-drive-retention/1';

const BACKUP_NAME = /^(blobs|pg)-(\d{8})T(\d{6})Z\.(cd1bak|cd1pg)$/;
const MANIFEST_NAME = /^manifest-(\d{8})T(\d{6})Z\.json$/;
const PAIRS = { blobs: { component: 'blob', ext: 'cd1bak' }, pg: { component: 'pg', ext: 'cd1pg' } };
const FOLDER_MIME = 'application/vnd.google-apps.folder';
const HEX64 = /^[0-9a-f]{64}$/;

const sha256 = (b) => crypto.createHash('sha256').update(b).digest('hex');
const days = (ms) => Math.floor((ms / DAY_MS) * 100) / 100;
const stamp = (d) => d.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');

/** Strict UTC timestamp from the name parts; null when the calendar date does not exist. */
function nameTime(d, t) {
  const iso = `${d.slice(0, 4)}-${d.slice(4, 6)}-${d.slice(6, 8)}T${t.slice(0, 2)}:${t.slice(2, 4)}:${t.slice(4, 6)}Z`;
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms) || new Date(ms).toISOString().slice(0, 19) !== iso.slice(0, 19)) return null;
  return ms;
}

/** Validates the configuration; returns { ok, errors, policy }. */
function checkConfig({ mode, retentionDays, maxDelete = DEFAULT_MAX_DELETE, minCompleteDays = DEFAULT_MIN_COMPLETE_DAYS }) {
  const errors = [];
  if (!['delete', 'trash'].includes(mode)) errors.push('mode must be "delete" (Shared Drive Manager) or "trash" (Content manager)');
  if (!Number.isInteger(retentionDays)) errors.push('retentionDays must be an integer');
  if (!Number.isInteger(maxDelete) || maxDelete < 1 || maxDelete > 200) errors.push('maxDelete must be an integer in 1..200');
  if (!Number.isInteger(minCompleteDays) || minCompleteDays < 1) errors.push('minCompleteDays must be a positive integer');
  let worstCaseDays = null;
  if (Number.isInteger(retentionDays) && ['delete', 'trash'].includes(mode)) {
    worstCaseDays = mode === 'trash' ? retentionDays + TRASH_HOLD_DAYS + TRASH_SLACK_DAYS : retentionDays + DELETE_SLACK_DAYS;
    if (retentionDays < FLOOR_DAYS) errors.push(`retentionDays ${retentionDays} is below the ${FLOOR_DAYS}-day floor`);
    if (worstCaseDays > MAX_DAYS) errors.push(`retentionDays ${retentionDays} in mode ${mode} can keep a copy ${worstCaseDays} days (> ${MAX_DAYS})${mode === 'trash' ? ': trash keeps files 30 more days' : ''}`);
  }
  return { ok: errors.length === 0, errors, policy: { mode, retentionDays, floorDays: FLOOR_DAYS, maxDays: MAX_DAYS, worstCaseDays, maxDelete, minCompleteDays, alerts: alertLevels({ mode, retentionDays }) } };
}

/**
 * Preventive alert thresholds (days since the copy was made), all before the 70-day limit:
 *   warn      retentionDays + 1: one daily run was missed or blocked;
 *   critical  max(warn + 1, deadline - 3): about three days left;
 *   deadline  the last age at which a live copy can still be removed in time (delete: 70; trash: 70 - 30 = 40).
 * Copies already in trash are critical at 69 days (Google's purge is late).
 */
function alertLevels({ mode, retentionDays }) {
  if (!Number.isInteger(retentionDays)) return null;
  const deadline = mode === 'trash' ? MAX_DAYS - TRASH_HOLD_DAYS : MAX_DAYS;
  const warn = retentionDays + 1;
  return { warn, critical: Math.max(warn + 1, deadline - 3), deadline, trashCritical: MAX_DAYS - 1 };
}

/** Alerts for the copies that are still present (not removed in this run). */
function alertsFor(decisions, policy, removedIds = new Set()) {
  const lv = policy.alerts;
  const out = [];
  for (const d of decisions) {
    if (removedIds.has(d.id)) continue;
    let level = null;
    if (d.where === 'trash') { if (d.ageDays >= lv.trashCritical) level = 'critical'; }
    else if (d.ageDays >= lv.critical) level = 'critical';
    else if (d.ageDays >= lv.warn) level = 'warn';
    if (level) out.push({ level, name: d.name, where: d.where, ageDays: d.ageDays, daysLeft: Math.round(((d.where === 'trash' ? MAX_DAYS : lv.deadline) - d.ageDays) * 100) / 100 });
  }
  return out;
}

/**
 * Classifies one Drive item of the backup folder. Returns
 *   { ok: true, kind: 'backup'|'manifest', component, key, madeAt, ageDays, sha256, bytes }
 * or { ok: false, reason } (an anomaly: never touched, blocks removals).
 */
function classify(f, { folderId, now, trashed = false }) {
  const name = String((f && f.name) || '');
  const bad = (reason) => ({ ok: false, reason, id: f && f.id, name });
  if (!f || !f.id) return bad('item without id');
  if (f.mimeType === FOLDER_MIME) return bad('unexpected sub-folder');
  if (!Array.isArray(f.parents) || f.parents.length !== 1 || f.parents[0] !== folderId) return bad('not solely inside the backup folder');
  let kind; let component; let ms; let m;
  if ((m = BACKUP_NAME.exec(name))) {
    const pair = PAIRS[m[1]];
    if (pair.ext !== m[4]) return bad('prefix and extension do not match');
    kind = 'backup'; component = pair.component; ms = nameTime(m[2], m[3]);
  } else if ((m = MANIFEST_NAME.exec(name))) {
    kind = 'manifest'; component = 'manifest'; ms = nameTime(m[1], m[2]);
  } else return bad('name is not a runner backup or manifest name');
  if (ms == null) return bad('invalid date in name');
  const iso = new Date(ms).toISOString();
  const key = `${component}/${iso.slice(0, 4)}/${iso.slice(5, 7)}/${name}`;
  const props = f.appProperties || {};
  if (props.cd1Key !== key) return bad('cd1Key does not match the name');
  if (!HEX64.test(String(props.sha256 || ''))) return bad('missing SHA-256 appProperty');
  if (f.sha256Checksum && f.sha256Checksum !== props.sha256) return bad('Drive checksum differs from the recorded SHA-256');
  const created = Date.parse(f.createdTime || '');
  const modified = Date.parse(f.modifiedTime || f.createdTime || '');
  if (!Number.isFinite(created)) return bad('invalid createdTime');
  if (!Number.isFinite(modified)) return bad('invalid modifiedTime');
  const nowMs = now.getTime();
  if (ms > nowMs + 3600000 || created > nowMs + 3600000) return bad('date in the future');
  if (ms < RUNNER_START || created < RUNNER_START) return bad('date before the cloud runner existed');
  if (created < ms - CREATE_LAG.beforeMs || created > ms + CREATE_LAG.afterMs) return bad('createdTime does not match the name timestamp');
  // Moving to trash can touch modifiedTime, so the never-modified check applies to live items only.
  if (!trashed && Math.abs(modified - created) > MODIFY_TOLERANCE_MS) return bad('modified after upload');
  const bytes = Number(f.size);
  if (!Number.isFinite(bytes) || bytes <= 0) return bad('empty or unknown size');
  const madeAt = Math.min(ms, created);
  return { ok: true, id: f.id, name, kind, component, key, madeAt: new Date(madeAt).toISOString(), ageDays: days(nowMs - madeAt), sha256: props.sha256, bytes };
}

/** America/New_York wall clock (weekday 0 = Sunday, minutes since midnight). */
function easternClock(now) {
  const parts = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', weekday: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(now);
  const get = (t) => (parts.find((p) => p.type === t) || {}).value;
  return { weekday: ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(get('weekday')), minutes: Number(get('hour')) * 60 + Number(get('minute')) };
}

/** Backup 05:30 ET daily (timeout 2 h) and verify-remote Sunday 08:00 ET, with margins. */
function inProtectedWindow(now) {
  const { weekday, minutes } = easternClock(now);
  if (minutes >= 5 * 60 && minutes < 8 * 60 + 30) return 'daily backup window (05:00–08:30 ET)';
  if (weekday === 0 && minutes >= 7 * 60 + 45 && minutes < 9 * 60 + 30) return 'weekly verify window (Sun 07:45–09:30 ET)';
  return null;
}

/** [exit code, summary, heartbeat kind]: critical fails the run; warn keeps exit 0 but alerts. */
function verdict(alerts, base) {
  const crit = alerts.filter((a) => a.level === 'critical');
  const warn = alerts.filter((a) => a.level === 'warn');
  const least = alerts.length ? Math.min(...alerts.map((a) => a.daysLeft)) : null;
  if (crit.length) return [1, `${base}; CRITICAL ${crit.length} cop${crit.length === 1 ? 'y' : 'ies'} within 3 days of the limit (${least} d left)`, 'fail'];
  if (warn.length) return [0, `${base}; WARN ${warn.length} cop${warn.length === 1 ? 'y' : 'ies'} past retention (${least} d left)`, 'fail'];
  return [0, base, 'success'];
}

async function leaseHeld(control, key, now) {
  const raw = await control.get(key);
  if (!raw) return null;
  let holder = {};
  try { holder = JSON.parse(String(raw)); } catch { return { owner: 'unreadable', expiresAt: 'unknown' }; }
  const exp = Date.parse(holder.expiresAt || '');
  return Number.isFinite(exp) && exp <= now.getTime() ? null : holder;
}

/**
 * Builds the plan from the inventories: decisions for every item, anomalies, candidates, gates that
 * depend only on metadata. Pure: no I/O.
 */
function plan({ live, trashed, folderId, now, policy }) {
  const decisions = [];
  const anomalies = [];
  const items = [];
  for (const f of live) {
    const c = classify(f, { folderId, now });
    if (!c.ok) { anomalies.push({ where: 'live', id: c.id, name: c.name, reason: c.reason }); continue; }
    items.push(c);
  }
  const trash = [];
  for (const f of trashed) {
    const c = classify(f, { folderId, now, trashed: true });
    if (!c.ok) { anomalies.push({ where: 'trash', id: c.id, name: c.name, reason: c.reason }); continue; }
    trash.push(c);
  }
  const keys = new Set(items.map((i) => i.key));
  const dupes = items.filter((i, n) => items.findIndex((j) => j.key === i.key) !== n);
  for (const d of dupes) anomalies.push({ where: 'live', id: d.id, name: d.name, reason: 'duplicate cd1Key' });

  const due = (i) => i.ageDays >= policy.retentionDays;
  for (const i of items) {
    let decision; let reason;
    if (i.ageDays < FLOOR_DAYS) { decision = 'keep'; reason = `younger than the ${FLOOR_DAYS}-day floor`; }
    else if (!due(i)) { decision = 'keep'; reason = `younger than ${policy.retentionDays} days`; }
    else { decision = policy.mode; reason = `older than ${policy.retentionDays} days`; }
    decisions.push({ where: 'live', id: i.id, name: i.name, component: i.component, madeAt: i.madeAt, ageDays: i.ageDays, sha256: i.sha256.slice(0, 12), bytes: i.bytes, decision, reason });
  }
  for (const t of trash) {
    const overdue = t.ageDays > MAX_DAYS;
    const decision = policy.mode === 'delete' && t.ageDays >= policy.retentionDays ? 'delete' : 'leave-in-trash';
    decisions.push({ where: 'trash', id: t.id, name: t.name, component: t.component, madeAt: t.madeAt, ageDays: t.ageDays, sha256: t.sha256.slice(0, 12), bytes: t.bytes, decision, reason: decision === 'delete' ? 'in trash and past retention' : (overdue ? 'in trash past 70 days: Google has not purged it yet' : 'Google purges trash after 30 days') });
  }
  const candidates = decisions.filter((d) => d.decision === 'delete' || d.decision === 'trash');
  // Complete days (blob + pg) that stay after the removals.
  const kept = items.filter((i) => !candidates.some((c) => c.id === i.id));
  const byDay = {};
  for (const i of kept.filter((x) => x.kind === 'backup')) (byDay[i.madeAt.slice(0, 10)] = byDay[i.madeAt.slice(0, 10)] || new Set()).add(i.component);
  const completeDays = Object.values(byDay).filter((s) => s.has('blob') && s.has('pg')).length;
  const newest = {};
  for (const comp of ['blob', 'pg']) newest[comp] = items.filter((i) => i.component === comp).sort((a, b) => a.madeAt.localeCompare(b.madeAt)).pop() || null;
  return { decisions, anomalies, candidates, items, completeDays, newest, keys };
}

/** Manifests listing an object that is kept must be kept too (they are the integrity record). */
async function holdManifests(p, { drive }) {
  const notes = [];
  const keptKeys = new Set(p.items.filter((i) => !p.candidates.some((c) => c.id === i.id)).map((i) => i.key));
  for (const c of p.candidates.filter((x) => x.component === 'manifest' && x.where === 'live')) {
    const raw = await drive.download(c.id);
    let doc = null;
    try { doc = JSON.parse(String(raw || '')); } catch { doc = null; }
    if (!doc || !Array.isArray(doc.objects)) { p.anomalies.push({ where: 'live', id: c.id, name: c.name, reason: 'manifest is not readable JSON' }); continue; }
    const held = doc.objects.filter((o) => o && keptKeys.has(o.key));
    if (held.length) { c.decision = 'keep'; c.reason = `lists ${held.length} object(s) that are kept`; notes.push(c.name); }
  }
  p.candidates = p.decisions.filter((d) => d.decision === 'delete' || d.decision === 'trash');
  return notes;
}

/** Integrity gate on the newest copy of each component. Returns a list of gate results. */
async function verifyRecent(p, { drive, r2, now, verifyFile, manifestsByKey }) {
  const gates = [];
  for (const comp of ['blob', 'pg']) {
    const n = p.newest[comp];
    if (!n) { gates.push({ gate: `${comp}: recent copy`, ok: false, detail: 'no copy in Drive' }); continue; }
    const ageH = (now.getTime() - Date.parse(n.madeAt)) / 3600000;
    gates.push({ gate: `${comp}: recent copy`, ok: ageH <= FRESH_HOURS, detail: `${n.name}, ${ageH.toFixed(1)} h old (limit ${FRESH_HOURS} h)` });
    const listed = manifestsByKey[n.key];
    gates.push({ gate: `${comp}: listed in a manifest`, ok: !!listed && listed.sha256 === n.sha256, detail: listed ? `${listed.manifest}${listed.sha256 === n.sha256 ? '' : ' (different SHA-256)'}` : 'not in any manifest' });
    const buf = await drive.download(n.id);
    const driveOk = !!buf && sha256(buf) === n.sha256 && buf.length === n.bytes;
    gates.push({ gate: `${comp}: Drive copy re-hashed`, ok: driveOk, detail: driveOk ? 'SHA-256 and size match' : 'download missing or differs' });
    const other = r2 ? await r2.get(n.key) : null;
    const r2Ok = !!other && sha256(other) === n.sha256;
    gates.push({ gate: `${comp}: R2 copy identical`, ok: r2Ok, detail: r2Ok ? 'byte-identical' : 'missing or differs' });
    if (verifyFile && driveOk) {
      const v = await verifyFile(comp, n.name, buf);
      gates.push({ gate: `${comp}: decrypt + verify`, ok: v === true, detail: v === true ? 'verify OK' : `verify failed${typeof v === 'string' ? ` (${v})` : ''}` });
    }
  }
  return gates;
}

/** Reads every live manifest (small JSON) into key -> { sha256, manifest }. */
async function readManifests(p, { drive }) {
  const out = {};
  for (const m of p.items.filter((i) => i.kind === 'manifest')) {
    const raw = await drive.download(m.id);
    let doc = null;
    try { doc = JSON.parse(String(raw || '')); } catch { doc = null; }
    if (!doc || !Array.isArray(doc.objects)) { p.anomalies.push({ where: 'live', id: m.id, name: m.name, reason: 'manifest is not readable JSON' }); continue; }
    for (const o of doc.objects) if (o && o.key) out[o.key] = { sha256: o.sha256, manifest: m.name };
  }
  return out;
}

/**
 * One retention run. deps: { drive, control (R2 store), r2 (R2 store, for the cross-copy check),
 * now(), log(), heartbeat(kind, text), verifyFile?(component, name, buf) -> true|string, owner }.
 * opts: { mode, retentionDays, maxDelete, minCompleteDays, apply, applyEnv }.
 */
async function runRetention(deps, opts) {
  const now = deps.now();
  const log = deps.log || (() => {});
  const hb = deps.heartbeat || (async () => {});
  const runId = `${stamp(now)}-${crypto.randomBytes(3).toString('hex')}`;
  const cfg = checkConfig(opts);
  const apply = opts.apply === true && opts.applyEnv === true;
  const manifest = { schema: SCHEMA, runId, at: now.toISOString(), run: apply ? 'apply' : 'dry-run', policy: cfg.policy, gates: [], anomalies: [], decisions: [], alerts: [], counts: {}, removed: [], result: null };
  const finish = async (code, summary, kind) => {
    manifest.result = summary;
    log(summary);
    await hb(kind, summary);
    return { code, summary, manifest };
  };
  if (!cfg.ok) return finish(2, `RETENTION CONFIG ${cfg.errors.join('; ')}`, 'fail');
  if (opts.apply === true && opts.applyEnv !== true) return finish(2, 'RETENTION CONFIG --apply also needs CD1_DRIVE_RETENTION_APPLY=1', 'fail');

  const window = inProtectedWindow(now);
  if (window) return finish(0, `RETENTION SKIPPED ${window}`, 'log');
  const backupHolder = await leaseHeld(deps.control, BACKUP_LOCK_KEY, now);
  if (backupHolder) return finish(0, `RETENTION SKIPPED backup lease held until ${backupHolder.expiresAt}`, 'log');

  let lock = null;
  if (apply) {
    lock = deps.lease(RETENTION_LOCK_KEY);
    try { await lock.acquire(); } catch (err) {
      if (err && err.code === 'LOCK_HELD') return finish(0, `RETENTION SKIPPED another retention run holds the lease (${err.message})`, 'log');
      throw err;
    }
  }
  await hb('start', `retention ${manifest.run}`);
  try {
    // A plan without a result means a previous apply run was interrupted between its first and last removal.
    const audits = await deps.control.list(AUDIT_PREFIX);
    const plans = audits.filter((k) => k.endsWith('-plan.json')).map((k) => k.slice(0, -'-plan.json'.length));
    const interrupted = plans.filter((k) => !audits.includes(`${k}-result.json`));
    if (interrupted.length) manifest.gates.push({ gate: 'previous runs completed', ok: true, detail: `interrupted earlier: ${interrupted.map((k) => k.slice(AUDIT_PREFIX.length)).join(', ')} (this run re-plans from scratch)` });

    const folders = await deps.drive.backupFolders();
    if (folders.length !== 1) return await finish(1, `RETENTION FAIL expected exactly one backup folder, found ${folders.length}`, 'fail');
    const folderId = folders[0].id;
    const [live, trashed] = [await deps.drive.inventory(folderId), await deps.drive.inventory(folderId, { trashed: true })];
    const p = plan({ live, trashed, folderId, now, policy: cfg.policy });
    const manifestsByKey = await readManifests(p, deps);
    const held = await holdManifests(p, deps);
    const gates = await verifyRecent(p, { ...deps, now, manifestsByKey });
    gates.push({ gate: 'no unknown or invalid items', ok: p.anomalies.length === 0, detail: `${p.anomalies.length} anomal${p.anomalies.length === 1 ? 'y' : 'ies'}` });
    gates.push({ gate: 'complete days kept', ok: p.completeDays >= cfg.policy.minCompleteDays, detail: `${p.completeDays} complete day(s) remain (minimum ${cfg.policy.minCompleteDays})` });
    // Mass-removal guard: a backlog is drained maxDelete per run (oldest first), but a plan that would remove
    // most of the recognized copies at once means something is wrong (clock, folder, metadata): stop.
    gates.push({ gate: 'removals are a minority of the copies', ok: p.candidates.length <= Math.floor(p.items.length / 2), detail: `${p.candidates.length} due of ${p.items.length} recognized` });
    p.candidates.sort((a, b) => a.madeAt.localeCompare(b.madeAt));
    for (const c of p.candidates.slice(cfg.policy.maxDelete)) { c.decision = 'defer'; c.reason = `due, deferred by the per-run cap (${cfg.policy.maxDelete})`; }
    const due = p.candidates.length;
    p.candidates = p.candidates.slice(0, cfg.policy.maxDelete);
    manifest.gates.push(...gates);
    manifest.anomalies = p.anomalies;
    manifest.decisions = p.decisions;
    manifest.counts = {
      live: live.length, trash: trashed.length, recognized: p.items.length, anomalies: p.anomalies.length,
      keep: p.decisions.filter((d) => d.decision === 'keep').length, due, planned: p.candidates.length, deferred: due - p.candidates.length,
      manifestsHeld: held.length, completeDaysKept: p.completeDays,
      oldestLiveDays: p.items.length ? Math.max(...p.items.map((i) => i.ageDays)) : null,
    };
    const blocked = manifest.gates.filter((g) => !g.ok);
    manifest.alerts = alertsFor(p.decisions, cfg.policy);
    const alertText = verdict(manifest.alerts, '')[1];
    if (!apply) {
      const what = `${p.candidates.length} planned, ${due - p.candidates.length} deferred, ${p.decisions.filter((d) => d.decision === 'keep').length} kept, ${p.anomalies.length} anomalies`;
      if (blocked.length) return await finish(1, `RETENTION DRY-RUN BLOCKED ${blocked.map((g) => g.gate).join('; ')} (${what})${alertText}`, 'fail');
      return await finish(...verdict(manifest.alerts, `RETENTION DRY-RUN OK ${what}`));
    }
    if (blocked.length) return await finish(1, `RETENTION BLOCKED ${blocked.map((g) => `${g.gate}: ${g.detail}`).join('; ')}${alertText}`, 'fail');
    if (await leaseHeld(deps.control, BACKUP_LOCK_KEY, deps.now())) return await finish(0, 'RETENTION SKIPPED backup started during planning', 'log');

    const planKey = `${AUDIT_PREFIX}${runId}-plan.json`;
    await deps.control.put(planKey, Buffer.from(JSON.stringify(manifest, null, 2)), { ifAbsent: true });
    for (const c of p.candidates) {
      const fresh = await deps.drive.meta(c.id);
      if (!fresh) { manifest.removed.push({ id: c.id, name: c.name, outcome: 'already-gone' }); continue; }
      const again = classify(fresh, { folderId, now: deps.now(), trashed: fresh.trashed === true });
      const same = again.ok && again.sha256.slice(0, 12) === c.sha256 && again.name === c.name && (c.where === 'trash') === (fresh.trashed === true);
      if (!same || again.ageDays < cfg.policy.retentionDays) { manifest.removed.push({ id: c.id, name: c.name, outcome: 'skipped-changed' }); continue; }
      const ok = c.decision === 'delete' ? await deps.drive.remove(c.id) : await deps.drive.trash(c.id);
      manifest.removed.push({ id: c.id, name: c.name, outcome: ok ? (c.decision === 'delete' ? 'deleted' : 'trashed') : 'already-gone', ageDays: c.ageDays });
      log(`RETENTION ${c.decision.toUpperCase()} ${c.name} age ${c.ageDays} d`);
    }
    const n = manifest.removed.filter((r) => r.outcome === 'deleted' || r.outcome === 'trashed').length;
    const gone = new Set(manifest.removed.filter((x) => ['deleted', 'trashed', 'already-gone'].includes(x.outcome)).map((x) => x.id));
    manifest.alerts = alertsFor(p.decisions, cfg.policy, gone);
    const [code, summary, kind] = verdict(manifest.alerts, `RETENTION OK ${n} ${cfg.policy.mode === 'delete' ? 'deleted' : 'trashed'}, ${manifest.counts.keep} kept`);
    manifest.result = summary;
    await deps.control.put(`${AUDIT_PREFIX}${runId}-result.json`, Buffer.from(JSON.stringify(manifest, null, 2)), { ifAbsent: true });
    return await finish(code, summary, kind);
  } catch (err) {
    return await finish(1, `RETENTION FAIL ${String((err && err.message) || err).slice(0, 200)}`, 'fail');
  } finally {
    if (lock) await lock.release().catch(() => log('retention lease release failed; it expires on its own'));
  }
}

module.exports = {
  runRetention, plan, classify, checkConfig, alertLevels, alertsFor, readManifests, holdManifests, verifyRecent, inProtectedWindow, easternClock, nameTime,
  FLOOR_DAYS, MAX_DAYS, TRASH_HOLD_DAYS, DELETE_SLACK_DAYS, TRASH_SLACK_DAYS, BACKUP_LOCK_KEY, RETENTION_LOCK_KEY, AUDIT_PREFIX,
};
