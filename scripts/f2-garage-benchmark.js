'use strict';
/**
 * F2 OFF vs ON — disposable benchmark of the My Garage history path and the reconciliation pass.
 * Requires a loopback DATABASE_URL (disposable PostgreSQL); never touches production Blobs
 * (in-memory store with injected latency). Synthetic data shaped like the 2026-12-17 inventory:
 * 509 Blob keys (9 internal), worst-case account with 26 mirrored commercial bookings,
 * 1 stale mirror row, 1 Blob-only booking, 163 TESTDB-PKGIDX + 1 CD1-TOK mirror-only rows,
 * ~8,500 unrelated mirror rows.
 *
 *   node --require ./tests/support/test-isolation.cjs scripts/f2-garage-benchmark.js
 * Env: BENCH_RUNS (20), BENCH_GET_MS (25), BENCH_LIST_MS (150).
 */
const url = process.env.DATABASE_URL || '';
const check = require('../netlify/lib/test-isolation').disposableDatabase(url);
if (!check.ok || check.stub) {
  console.error('refusing: DATABASE_URL must be a loopback database marked _test/_ci');
  process.exit(2);
}
const RUNS = Number(process.env.BENCH_RUNS) || 20;
const GET_MS = Number(process.env.BENCH_GET_MS ?? 25);
const LIST_MS = Number(process.env.BENCH_LIST_MS ?? 150);
const sleep = (ms) => (ms > 0 ? new Promise((r) => setTimeout(r, ms)) : Promise.resolve());

const PHONE = '2015550199';
const EMAIL = 'bench-garage@example.com';
const booking = (id, extra = {}) => ({
  id, kind: 'booking', isDraft: false, bookingVersion: 2, status: 'Confirmed', jobStatus: 'confirmed',
  phone: '(201) 555-0199', email: EMAIL, package: 'Bench Detail', preferredDate: '2026-10-01',
  confirmedDate: '2026-10-01', finalizedAt: '2026-09-01T15:00:00.000Z', updatedAt: '2026-09-01T15:00:00.000Z',
  ...extra,
});

function blobStore(records) {
  let etag = 0;
  const values = new Map(records.map(([k, v]) => [k, { data: structuredClone(v), etag: String(++etag) }]));
  const stats = { gets: 0, lists: 0, writes: 0 };
  return {
    stats, values,
    async getWithMetadata(key) { stats.gets++; await sleep(GET_MS); return structuredClone(values.get(key) || null); },
    async get(key) { stats.gets++; await sleep(GET_MS); return structuredClone(values.get(key)?.data || null); },
    async setJSON(key, record, opts = {}) {
      stats.writes++;
      const cur = values.get(key);
      if ((opts.onlyIfNew && cur) || (opts.onlyIfMatch && cur?.etag !== opts.onlyIfMatch)) return { modified: false };
      values.set(key, { data: structuredClone(record), etag: String(++etag) });
      return { modified: true, etag: String(etag) };
    },
    list() {
      const keys = [...values.keys()];
      return (async function* pages() {
        for (let i = 0; i < keys.length; i += 1000) { stats.lists++; await sleep(LIST_MS); yield { blobs: keys.slice(i, i + 1000).map((key) => ({ key })) }; }
      })();
    },
  };
}

const pct = (xs, p) => { const s = [...xs].sort((a, b) => a - b); return s[Math.min(s.length - 1, Math.ceil((p / 100) * s.length) - 1)]; };

async function main() {
  const { getPrisma } = require('../netlify/lib/prisma');
  const db = getPrisma();
  const commercial = Array.from({ length: 26 }, (_, i) => booking(`CD1-BENCH-${String(i).padStart(3, '0')}`));
  const stale = booking('CD1-BENCH-STALE', { notes: 'blob current', bookingVersion: 3 });
  const blobOnly = booking('CD1-BENCH-BLOBONLY');
  const synthetic = Array.from({ length: 163 }, (_, i) => ({ id: `TESTDB-PKGIDX-${i}`, kind: 'booking', isDraft: false, bookingVersion: 1, status: 'Pending Review', jobStatus: 'pending_review', phone: '(201) 555-0199' }));
  const tok = { id: 'CD1-TOK-BENCH', kind: 'booking', isDraft: false, bookingVersion: 1, status: 'Pending Review', jobStatus: 'pending_review', email: EMAIL, preferredDate: '2099-01-01' };
  const others = Array.from({ length: 471 }, (_, i) => booking(`CD1-OTHER-${i}`, {
    phone: `(973) 555-${String(1000 + i)}`, email: `other${i}@example.com`,
    ...(i % 3 === 0 ? { archived: true } : i % 3 === 1 ? { isTest: true } : {}),
  }));
  const internal = Array.from({ length: 9 }, (_, i) => [`__internal/bench-${i}`, { marker: i }]);
  const blobRecords = [...commercial, stale, blobOnly, ...others].map((b) => [b.id, b]);
  const store = blobStore([...blobRecords, ...internal]);

  const mirrorRow = (b, payload = b) => ({ id: b.id, bookingVersion: b.bookingVersion || 1, kind: 'booking', jobStatus: b.jobStatus || null, phone: b.phone || null, email: b.email || null, preferredDate: b.preferredDate || null, payload });
  await db.bookingRecord.deleteMany({});
  const mirrorRows = [
    ...commercial.map((b) => mirrorRow(b)),
    mirrorRow({ ...stale, bookingVersion: 2 }, { ...stale, bookingVersion: 2, notes: 'stale mirror' }),
    ...synthetic.map((b) => mirrorRow(b)), mirrorRow(tok),
    ...Array.from({ length: 8500 }, (_, i) => mirrorRow(booking(`CD1-NOISE-${i}`, { phone: `(862) 55${String(i).padStart(5, '0')}`, email: `noise${i}@example.com` }))),
  ];
  for (let i = 0; i < mirrorRows.length; i += 1000) await db.bookingRecord.createMany({ data: mirrorRows.slice(i, i + 1000) });

  const { setOpsStoreOverride } = require('../netlify/lib/ops-db');
  const { setBookingStoreOverride } = require('../netlify/lib/booking-repository');
  setOpsStoreOverride(store);
  setBookingStoreOverride(store);
  const { listBookingsForIdentity } = require('../netlify/lib/booking-history');

  const expectedCommercial = new Set([...commercial.map((b) => b.id), stale.id, blobOnly.id]);
  const syntheticIds = new Set([...synthetic.map((b) => b.id), tok.id]);
  const report = { params: { runs: RUNS, getMs: GET_MS, listMs: LIST_MS, blobKeys: store.values.size, mirrorRows: mirrorRows.length } };
  for (const mode of ['false', 'true']) {
    process.env.CD1_DURABLE_BOOKING_MIRROR = mode;
    const times = []; let last; let gets = 0;
    for (let r = 0; r <= RUNS; r++) {
      const g0 = store.stats.gets; const t0 = performance.now();
      last = await listBookingsForIdentity({ phone: PHONE, email: EMAIL }, { completeWithBlobs: true });
      const dt = performance.now() - t0;
      if (r > 0) { times.push(dt); gets = store.stats.gets - g0; }
    }
    const ids = new Set(last.bookings.map((b) => String(b.id || b.bookingId)));
    const staleRow = last.bookings.find((b) => b.id === stale.id);
    report[mode === 'true' ? 'on' : 'off'] = {
      p50Ms: Math.round(pct(times, 50)), p95Ms: Math.round(pct(times, 95)), maxMs: Math.round(Math.max(...times)),
      blobGetsPerRead: gets, items: ids.size, complete: last.complete, source: last.source,
      commercialPresent: [...expectedCommercial].filter((id) => ids.has(id)).length + '/' + expectedCommercial.size,
      syntheticPresent: [...syntheticIds].filter((id) => ids.has(id)).length + '/' + syntheticIds.size,
      unexpected: [...ids].filter((id) => !expectedCommercial.has(id) && !syntheticIds.has(id)).length,
      staleShows: staleRow ? staleRow.notes : null,
      authority: last.bookings.reduce((a, b) => { a[b.sourceAuthority || 'none'] = (a[b.sourceAuthority || 'none'] || 0) + 1; return a; }, {}),
    };
  }

  // Reconciliation pass with F2 ON: ticks needed to cover every key once.
  process.env.CD1_DURABLE_BOOKING_MIRROR = 'true';
  const mirror = require('../netlify/lib/booking-prisma-mirror');
  const cursorStore = blobStore([]);
  const ticks = []; let scanned = 0; let tick = 0; const agg = { synced: 0, retry: 0, conflict: 0, failed: 0, limited: 0, timedOut: 0 };
  while (scanned < blobRecords.length && tick < 40) {
    tick++;
    const t0 = performance.now();
    const s = await mirror.sweepBookingReconciliation({ prisma: db, cursorStore });
    ticks.push(performance.now() - t0);
    scanned += s.scanned;
    for (const k of Object.keys(agg)) agg[k] += Number(s[k]) || 0;
  }
  report.reconciliation = { ticksForFullPass: tick, minutesAt15: tick * 15, scanned, tickP50Ms: Math.round(pct(ticks, 50)), tickMaxMs: Math.round(Math.max(...ticks)), ...agg,
    mirrorRowsAfter: await db.bookingRecord.count(), syntheticRowsAfter: await db.bookingRecord.count({ where: { id: { startsWith: 'TESTDB-PKGIDX-' } } }) };
  console.log(JSON.stringify(report, null, 2));
  await db.$disconnect();
}

main().catch((err) => { console.error(err); process.exit(1); });
