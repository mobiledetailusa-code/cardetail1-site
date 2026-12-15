'use strict';

/**
 * Single-writer lease on a GCS object (generation preconditions; no clock trust beyond the lease TTL).
 * acquire(): create-if-absent; an existing lease is taken over only when it has expired, and only with
 * ifGenerationMatch=<observed generation>, so two runners can never both win. release() deletes only our
 * own generation. The lease TTL must exceed the Cloud Run task timeout.
 */

class LockHeld extends Error {
  constructor(holder) { super(`another run holds the lease until ${holder.expiresAt}`); this.code = 'LOCK_HELD'; this.holder = holder; }
}

function lease(store, key, { ttlMs, owner, now = () => Date.now() }) {
  let generation = null;
  const body = () => Buffer.from(JSON.stringify({ owner, acquiredAt: new Date(now()).toISOString(), expiresAt: new Date(now() + ttlMs).toISOString() }));
  return {
    async acquire() {
      try {
        generation = (await store.put(key, body(), { ifAbsent: true })).generation;
        return { takenOver: false };
      } catch (err) {
        if (!err.exists) throw err;
      }
      const meta = await store.head(key);
      if (!meta) return this.acquire(); // released between our attempts
      const raw = await store.get(key);
      let holder = {};
      try { holder = JSON.parse(String(raw || '{}')); } catch { holder = {}; }
      const exp = Date.parse(holder.expiresAt || '');
      if (Number.isFinite(exp) && exp > now()) throw new LockHeld(holder);
      try {
        generation = (await store.put(key, body(), { ifGeneration: meta.generation })).generation;
      } catch (err) {
        if (err.exists) throw new LockHeld(holder);
        throw err;
      }
      return { takenOver: true, previous: holder.owner || 'unknown' };
    },
    async release() {
      if (generation == null) return false;
      try { return await store.del(key, { ifGeneration: generation }); } catch (err) { if (err.exists) return false; throw err; } finally { generation = null; }
    },
  };
}

module.exports = { lease, LockHeld };
