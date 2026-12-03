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
  // that read finishes (R5-m4). now / wallNow / setTimeout / clearTimeout / params are the clocks and
  // parameters the lease logic runs on.
  function create({ runtime, session, now, wallNow, setTimeout, clearTimeout, params, log }) {
    const say = typeof log === 'function' ? log : () => {};
    const instanceId = randomId();
    let grantSeq = 0;
    let ready = false; // lithium_lock_state has been read
    let started = null;
    const queues = { data: [], sync: [] }; // entries: { conn, reqId, holderId, lock, waitTimeout }
    const holders = { data: null, sync: null }; // grants: { grantId, conn, reqId, holderId, lock }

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

    function pump(lock) {
      if (!ready || holders[lock]) return;
      const next = queues[lock].shift();
      if (!next) return;
      const grant = {
        grantId: `${instanceId}:${++grantSeq}`,
        conn: next.conn,
        reqId: next.reqId,
        holderId: next.holderId,
        lock,
      };
      holders[lock] = grant;
      next.conn.grants.set(grant.grantId, grant);
      post(next.conn, { type: 'grant', reqId: next.reqId, grantId: grant.grantId, instanceId });
    }

    function releaseGrant(grant) {
      grant.conn.grants.delete(grant.grantId);
      if (holders[grant.lock] === grant) {
        holders[grant.lock] = null;
        pump(grant.lock);
      }
    }

    function removeQueued(conn, predicate) {
      for (const lock of LOCKS) {
        queues[lock] = queues[lock].filter((entry) => entry.conn !== conn || !predicate(entry));
      }
    }

    const handlers = {
      hello(conn, msg) {
        conn.pageId = msg.pageId ?? null;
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

      // validGrantIds is every valid grant of this port, whatever the page listed (R5-I1).
      heartbeat(conn, msg) {
        post(conn, {
          type: 'ack', hbId: msg.hbId, instanceId, validGrantIds: [...conn.grants.keys()],
        });
      },

      // Only the port holding a grant can release it; unknown or stale grantIds are ignored.
      release(conn, msg) {
        const grant = conn.grants.get(msg.grantId);
        if (grant) releaseGrant(grant);
      },

      settled() {},

      // Withdraws a queued request; an unknown reqId (or one already granted) is ignored (R4-m5).
      cancel(conn, msg) {
        removeQueued(conn, (entry) => entry.reqId === msg.reqId);
      },
    };

    function onDisconnect(conn) {
      if (conn.closed) return;
      conn.closed = true;
      removeQueued(conn, () => true);
      for (const grant of [...conn.grants.values()]) releaseGrant(grant);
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
