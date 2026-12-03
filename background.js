// Lithium background: service worker (Chrome) / event page (Firefox) hosting the lock broker
// (spec 4.4). Two FIFO queues (`data`, `sync`) arbitrated over `runtime.connect({ name: 'lithium-lock' })`
// ports. Its only storage access is the session area key `lithium_lock_state` (spec D1).
// Firefox loads lock-params.js through the manifest; the Chrome service worker imports it here.
if (typeof importScripts === 'function' && typeof LITHIUM_LOCK_PARAMS === 'undefined') importScripts('lock-params.js');

const LithiumLockBroker = (() => {
  'use strict';

  const PORT_NAME = 'lithium-lock';
  const STATE_KEY = 'lithium_lock_state';
  const LOCKS = ['data', 'sync'];

  function randomId() {
    const c = globalThis.crypto;
    if (c && typeof c.randomUUID === 'function') return c.randomUUID();
    return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
  }

  function isId(v) {
    return (typeof v === 'string' && v.length > 0) || Number.isFinite(v);
  }

  // Registers runtime.onConnect synchronously (MV3 only wakes a worker for listeners added in the
  // script's first run, ruling F18); start() reads lithium_lock_state and nothing is granted before
  // that read finishes (R5-m4). `now` is the monotonic clock every lease, quiet period and unsettled
  // wait runs on; timers are set only at the points where something is due (no polling).
  function create({ runtime, session, now, wallNow, setTimeout, clearTimeout, params, log }) {
    const say = typeof log === 'function' ? log : () => {};
    const { L_MS, Q_MS, U_MS } = params;
    const instanceId = randomId();
    let grantSeq = 0;
    let ready = false; // lithium_lock_state has been read
    let started = null;
    const queues = { data: [], sync: [] }; // entries: { conn, reqId, holderId, lock, waitTimeout }
    // grants: { grantId, conn, reqId, holderId, lock, grantedAt, lastListedAt, expiryTimer }
    const holders = { data: null, sync: null };
    // After an abnormal end (expiry, disconnect without release) a lock is handed on only from this
    // monotonic time on (rules 4, 5). Both locks wait: the next sync holder's decision read is
    // lock-free, so Q must cover the previous holder's write that was sent but has not landed (I2).
    const quietUntil = { data: -Infinity, sync: -Infinity };
    const pumpTimers = { data: null, sync: null };
    // Pages that reported a write still in flight under this instance's data grant (rule 6):
    // conn -> { grantId, timer }. While any is pending the data lock is not granted.
    const unsettledWaits = new Map();
    let lastDataGrantId = null;

    function post(conn, message) {
      if (conn.closed) return;
      try {
        conn.port.postMessage(message);
      } catch (err) {
        say('post failed', message.type, err && err.message);
      }
    }

    function queuedOf(conn) {
      return LOCKS.flatMap((lock) => queues[lock].filter((entry) => entry.conn === conn));
    }

    // Lock order (deny 'order'): keyed by (port, holderId), so a reconnected page whose old port's
    // disconnect has not arrived yet is not refused (review I5); other holderIds are unaffected.
    // The only legal second request of a holder is `data` while it HOLDS `sync`. Everything else is
    // refused: re-requesting a lock it has (self-deadlock), `sync` while holding `data`, and any
    // request while another of its requests is still queued (ruling R-T2a: grant order is not
    // request order, so two outstanding requests can invert the lock order against another holder).
    function violatesOrder(conn, lock, holderId) {
      for (const grant of conn.grants.values()) {
        if (grant.holderId !== holderId) continue;
        if (grant.lock === lock || grant.lock === 'data') return true;
      }
      return queuedOf(conn).some((entry) => entry.holderId === holderId);
    }

    function hasReqId(conn, reqId) {
      if (queuedOf(conn).some((entry) => entry.reqId === reqId)) return true;
      return [...conn.grants.values()].some((grant) => grant.reqId === reqId);
    }

    // Lease expiry = max(grant time, last heartbeat that listed the grant) + L (rule 4). Messages
    // received while the request was still queued never count: lastListedAt starts at the grant.
    function expiresAt(grant) {
      return Math.max(grant.grantedAt, grant.lastListedAt) + L_MS;
    }

    function armExpiry(grant) {
      if (grant.expiryTimer !== null) clearTimeout(grant.expiryTimer);
      grant.expiryTimer = setTimeout(() => {
        grant.expiryTimer = null;
        onExpiry(grant);
      }, Math.max(0, expiresAt(grant) - now()));
    }

    function holdOff(lock, until) {
      quietUntil[lock] = Math.max(quietUntil[lock], until);
    }

    function schedulePump(lock) {
      if (pumpTimers[lock] !== null) clearTimeout(pumpTimers[lock]);
      pumpTimers[lock] = setTimeout(() => {
        pumpTimers[lock] = null;
        pump(lock);
      }, Math.max(0, quietUntil[lock] - now()));
    }

    function pump(lock) {
      if (!ready || holders[lock]) return;
      if (now() < quietUntil[lock]) {
        schedulePump(lock);
        return;
      }
      // Resumed by settled, the U cap or the reporting port's disconnect.
      if (lock === 'data' && unsettledWaits.size > 0) return;
      const next = queues[lock].shift();
      if (!next) return;
      const grant = {
        grantId: `${instanceId}:${++grantSeq}`,
        conn: next.conn,
        reqId: next.reqId,
        holderId: next.holderId,
        lock,
        grantedAt: now(),
        lastListedAt: -Infinity,
        expiryTimer: null,
      };
      holders[lock] = grant;
      if (lock === 'data') lastDataGrantId = grant.grantId;
      next.conn.grants.set(grant.grantId, grant);
      armExpiry(grant);
      post(next.conn, { type: 'grant', reqId: next.reqId, grantId: grant.grantId, instanceId });
    }

    function endGrant(grant) {
      if (grant.expiryTimer !== null) clearTimeout(grant.expiryTimer);
      grant.expiryTimer = null;
      grant.conn.grants.delete(grant.grantId);
      if (holders[grant.lock] === grant) holders[grant.lock] = null;
    }

    // Normal release: the holder's writes have all settled, so the lock passes on at once.
    function releaseGrant(grant) {
      endGrant(grant);
      pump(grant.lock);
    }

    // Revocation happens only once the lease has run out (rule 7), then the lock waits Q (rule 4).
    function onExpiry(grant) {
      if (!grant.conn.grants.has(grant.grantId)) return;
      if (now() < expiresAt(grant)) {
        armExpiry(grant);
        return;
      }
      say('lease expired, revoked', grant.grantId);
      endGrant(grant);
      holdOff(grant.lock, now() + Q_MS);
      pump(grant.lock);
    }

    // hello { unsettled: true, unsettledGrant: { instanceId, grantId } } (rule 6, n3). Only a grant
    // of this instance is handled here; a grant of an earlier instance is compared against the
    // persisted dataLease at start (plan Task 4) and is only logged for now.
    function noteUnsettled(conn, unsettledGrant) {
      const grantId = unsettledGrant && unsettledGrant.grantId;
      if (!unsettledGrant || unsettledGrant.instanceId !== instanceId) {
        say('unsettled report not for a grant of this instance', JSON.stringify(unsettledGrant ?? null));
        return;
      }
      // A later data grant exists: the residue, if any, is left to fork detection (D29, R-LOCK1).
      if (grantId !== lastDataGrantId) {
        say('unsettled report after the data lock was regranted', grantId);
        return;
      }
      if (unsettledWaits.has(conn)) return;
      const wait = { grantId, timer: null };
      wait.timer = setTimeout(() => {
        if (unsettledWaits.get(conn) !== wait) return;
        unsettledWaits.delete(conn);
        say('unsettled wait reached U, data lock released', grantId);
        pump('data');
      }, U_MS);
      unsettledWaits.set(conn, wait);
    }

    function endUnsettledWait(conn) {
      const wait = unsettledWaits.get(conn);
      if (!wait) return false;
      clearTimeout(wait.timer);
      unsettledWaits.delete(conn);
      return true;
    }

    function removeQueued(conn, predicate) {
      for (const lock of LOCKS) {
        queues[lock] = queues[lock].filter((entry) => entry.conn !== conn || !predicate(entry));
      }
    }

    const handlers = {
      hello(conn, msg) {
        conn.pageId = msg.pageId ?? null;
        if (msg.unsettled === true) noteUnsettled(conn, msg.unsettledGrant);
        post(conn, { type: 'welcome', instanceId });
      },

      request(conn, msg) {
        const { reqId, lock, holderId, waitTimeout } = msg;
        if (!isId(reqId) || !LOCKS.includes(lock) || !isId(holderId)) {
          say('malformed request ignored', JSON.stringify(msg));
          return;
        }
        // A reqId still outstanding on this port is a client bug; queuing it twice would make
        // its grant and cancel ambiguous.
        if (hasReqId(conn, reqId)) {
          say('duplicate reqId ignored', JSON.stringify(reqId));
          return;
        }
        if (violatesOrder(conn, lock, holderId)) {
          post(conn, { type: 'deny', reqId, reason: 'order' });
          return;
        }
        queues[lock].push({ conn, reqId, holderId, lock, waitTimeout });
        pump(lock);
      },

      // A heartbeat extends only the grants it lists that are still valid; validGrantIds is every
      // valid grant of this port, whatever the page listed (R5-I1).
      heartbeat(conn, msg) {
        const listed = Array.isArray(msg.grantIds) ? msg.grantIds : [];
        for (const grantId of listed) {
          const grant = conn.grants.get(grantId);
          if (!grant) continue;
          grant.lastListedAt = now();
          armExpiry(grant);
        }
        post(conn, {
          type: 'ack', hbId: msg.hbId, instanceId, validGrantIds: [...conn.grants.keys()],
        });
      },

      // Only the port holding a grant can release it; unknown or stale grantIds are ignored.
      release(conn, msg) {
        const grant = conn.grants.get(msg.grantId);
        if (grant) releaseGrant(grant);
      },

      // The write reported in hello.unsettled has landed: the data lock may move on.
      settled(conn) {
        if (endUnsettledWait(conn)) pump('data');
      },

      // Withdraws a queued request; an unknown reqId (or one already granted) is ignored (R4-m5).
      cancel(conn, msg) {
        removeQueued(conn, (entry) => entry.reqId === msg.reqId);
      },
    };

    function onDisconnect(conn) {
      if (conn.closed) return;
      conn.closed = true;
      removeQueued(conn, () => true);
      // Not released: the page may not know it is gone (bfcache, frozen) and may still have a write
      // in flight, so the lock waits until max(expiry, disconnect) + Q (rule 5, both locks).
      for (const grant of [...conn.grants.values()]) {
        holdOff(grant.lock, Math.max(expiresAt(grant), now()) + Q_MS);
        endGrant(grant);
        pump(grant.lock);
      }
      // Disconnected again while its unsettled write is awaited: released at disconnect + Q.
      if (endUnsettledWait(conn)) {
        holdOff('data', now() + Q_MS);
        pump('data');
      }
    }

    function onConnect(port) {
      if (!port || port.name !== PORT_NAME) return;
      const conn = { port, pageId: null, grants: new Map(), closed: false };
      port.onMessage.addListener((msg) => {
        const type = msg && typeof msg.type === 'string' ? msg.type : null;
        if (!type || !Object.hasOwn(handlers, type)) {
          say('unknown message ignored', type);
          return;
        }
        handlers[type](conn, msg);
      });
      port.onDisconnect.addListener(() => onDisconnect(conn));
    }

    runtime.onConnect.addListener(onConnect);

    function start() {
      if (!started) {
        started = (async () => {
          try {
            await session.get(STATE_KEY);
          } catch (err) {
            say('reading lock state failed', err && err.message);
          }
          ready = true;
          for (const lock of LOCKS) pump(lock);
        })();
      }
      return started;
    }

    function debugState() {
      return {
        instanceId,
        queues: { data: queues.data.map((e) => e.reqId), sync: queues.sync.map((e) => e.reqId) },
        holders: {
          data: holders.data ? holders.data.grantId : null,
          sync: holders.sync ? holders.sync.grantId : null,
        },
        unavailable: false,
      };
    }

    return { start, debugState };
  }

  return { create };
})();

globalThis.LithiumLockBroker = LithiumLockBroker;

// Bootstrap: create() registers onConnect synchronously, before the first await (ruling F18).
{
  const api = globalThis.browser ?? globalThis.chrome;
  const broker = LithiumLockBroker.create({
    runtime: api.runtime,
    session: api.storage.session,
    now: () => performance.now(),
    wallNow: () => Date.now(),
    setTimeout: (fn, ms) => setTimeout(fn, ms),
    clearTimeout: (id) => clearTimeout(id),
    params: LITHIUM_LOCK_PARAMS,
    log: (...args) => console.info('[lithium-lock]', ...args),
  });
  globalThis.lithiumLockBroker = broker;
  broker.start().catch((err) => console.error('[lithium-lock] start failed', err));
}
