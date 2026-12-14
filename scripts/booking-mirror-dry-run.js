#!/usr/bin/env node
'use strict';

const { readFileSync } = require('node:fs');
const { isDraftBooking, mirrorDigest } = require('../netlify/lib/booking-prisma-mirror');
const { isArchivedOrTest } = require('../netlify/lib/booking-visibility');

function inventory({ bookings, mirrorRows }) {
  if (!Array.isArray(bookings) || !Array.isArray(mirrorRows)) throw Error('invalid snapshots');
  const rows = new Map();
  const seen = new Set();
  const result = {
    create: 0, advance: 0, current: 0, newerMirror: 0, versionConflict: 0,
    mirrorOnly: 0, excluded: 0, unverifiable: 0,
  };
  for (const row of mirrorRows) {
    if (!row?.id || rows.has(row.id)) throw Error('invalid or duplicate mirror id');
    rows.set(row.id, row);
  }
  for (const record of bookings) {
    const id = record?.id || record?.bookingId;
    if (id && seen.has(id)) throw Error('duplicate Blob id');
    if (id) seen.add(id);
    if (isDraftBooking(record) || isArchivedOrTest(record)) {
      result.excluded++;
      continue;
    }
    if (!id || !Number.isSafeInteger(record.bookingVersion) || record.bookingVersion < 0) {
      result.unverifiable++;
      continue;
    }
    const row = rows.get(id);
    if (!row) result.create++;
    else if (!Number.isSafeInteger(row.bookingVersion) || row.bookingVersion < 0 || !row.payload) result.unverifiable++;
    else if (row.bookingVersion > record.bookingVersion) result.newerMirror++;
    else if (row.bookingVersion < record.bookingVersion) result.advance++;
    else if (mirrorDigest(row.payload) === mirrorDigest(record)) result.current++;
    else result.versionConflict++;
  }
  result.mirrorOnly = [...rows.keys()].filter((id) => !seen.has(id)).length;
  return result;
}

if (require.main === module) {
  try {
    if (process.argv.length !== 2) throw Error('arguments not supported');
    const input = JSON.parse(readFileSync(0, 'utf8').replace(/^\uFEFF/, ''));
    console.log(JSON.stringify({ mode: 'dry-run', ...inventory(input) }));
  } catch {
    console.error('Expected complete JSON snapshots containing bookings and mirrorRows on stdin. No writes performed.');
    process.exitCode = 1;
  }
}

module.exports = { inventory };
