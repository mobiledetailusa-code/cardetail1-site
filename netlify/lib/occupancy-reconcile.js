'use strict';

// F1 reconciliation: every open occupancy incident (slot-index.js) is
// re-checked against the booking record. A booking that is no longer active
// closes its incident; an active one gets its span verified or re-reserved.
// The incident stays open (day blocked) until that succeeds. Never throws.

const SlotIndex = require('./slot-index');

const isConfirmed = (b) => require('./capacity-engine').commitmentOfBooking(b) === 'confirmed';

async function reconcileOccupancyIncidents({ readBooking, nowMs = Date.now() } = {}) {
  const summary = { ok: true, open: 0, closed: 0, repaired: 0, stillOpen: 0, errors: 0 };
  let incidents;
  try {
    incidents = await SlotIndex.listOccupancyIncidents();
  } catch (err) {
    console.error('[occupancy-reconcile] OCCUPANCY_INCIDENTS_UNREADABLE', String(err && err.message || err).slice(0, 120));
    return { ...summary, ok: false, error: 'incidents_unreadable' };
  }
  summary.open = incidents.length;
  const read = readBooking || (async (id) => {
    const store = await require('./booking-repository').getStore();
    return store.get(id, { type: 'json', consistency: 'strong' });
  });
  for (const inc of incidents) {
    try {
      const booking = await read(inc.bookingId);
      if (!booking || !isConfirmed(booking)) {
        await SlotIndex.closeOccupancyIncident(inc.key);
        summary.closed += 1;
        continue;
      }
      const ready = await SlotIndex.bookedSpanReady(booking, nowMs);
      let fixed = ready.ok && ready.complete;
      if (!fixed) {
        const r = await SlotIndex.reserveBookedSpan(booking, nowMs);
        fixed = !!(r && r.ok && !r.skipped);
      }
      if (fixed) {
        await SlotIndex.closeOccupancyIncident(inc.key);
        summary.repaired += 1;
      } else {
        summary.stillOpen += 1;
        console.error('[occupancy-reconcile] OCCUPANCY_INCIDENT_STILL_OPEN', { date: inc.date, bookingRef: String(inc.bookingId).slice(-6) });
      }
    } catch (err) {
      summary.errors += 1;
      summary.stillOpen += 1;
      console.error('[occupancy-reconcile] OCCUPANCY_RECONCILE_ERROR', String(err && err.message || err).slice(0, 120));
    }
  }
  if (summary.stillOpen) summary.ok = false;
  return summary;
}

module.exports = { reconcileOccupancyIncidents };
