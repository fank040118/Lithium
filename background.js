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
  // wait runs on; timers are set only at the points where something is due (no polling). `wallNow`
  // is used only for the persisted dataLease, which must outlive this instance (spec 4.4 后台重启).
  function create({ runtime, session, now, wallNow, setTimeout, clearTimeout, params, log }) {
    const say = typeof log === 'function' ? log : () => {};
    const { L_MS, Q_MS, U_MS, W_MS, SESSION_FAIL_LIMIT, RECONNECT_BACKOFF_MS } = params;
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
    // Also used for the previous instance's lease at start and the retry after a failed lease write.
    const quietUntil = { data: -Infinity, sync: -Infinity };
    const pumpTimers = { data: null, sync: null };
    // Pages that reported a write still in flight under a data grant (rule 6; of this instance, of
    // the previous one per its persisted lease, or of an unnamed grant): conn -> { grantId, timer }.
    // While any is pending the data lock is not granted.
    const unsettledWaits = new Map();
    let lastDataGrantId = null;
    // hello { unsettled } reports about an earlier instance's grant that arrived before the read of
    // lithium_lock_state finished: { conn, unsettledGrant, receivedAt }, judged once the read is done.
    let unsettledBeforeRead = [];
    // The previous instance's dataLease as read at start: null (none), a lease, or UNKNOWN (the read
    // failed or the value is malformed).
    const UNKNOWN = Symbol('unknown');
    let previousLease = null;

    // Persisted state (spec 4.4 写入顺序). `currentLease` is what this instance last asked to be in
    // session storage; writes are chained so they land in that order. `leaseStored`: session storage
    // may hold a non-null dataLease (ours, or the previous instance's until we overwrite or clear it).
    let currentLease = null;
    let leaseStored = false;
    let writeChain = Promise.resolve();
    let sessionFailures = 0; // consecutive failed writes
    let unavailable = false; // SESSION_FAIL_LIMIT consecutive failures: deny everything, no welcome
    let retryTimer = null;
    let retryCount = 0;
    const awaitingWelcome = new Set(); // connections that said hello while unavailable
    // Every open page port (page-query: a page is live while its port is open).
    const conns = new Set();
    // Acks that extend a data grant and wait for one shared session write (n1).
    let pendingAcks = [];

    function post(conn, message) {
      if (conn.closed) return;
      try {
        conn.port.postMessage(message);
      } catch (err) {
        say('post failed', message.type, err && err.message);
      }
    }

    // Queued requests of a port, plus its data request whose grant is still being persisted (m8):
    // that one counts as outstanding for the order and duplicate-reqId checks.
    function queuedOf(conn) {
      const entries = LOCKS.flatMap((lock) => queues[lock].filter((entry) => entry.conn === conn));
      const granting = holders.data && holders.data.persisting ? holders.data : null;
      if (granting && granting.conn === conn) entries.push(granting);
      return entries;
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
      if (!next) {
        // Free with nobody waiting (after a release, or after a revocation's Q, R5-m1).
        if (lock === 'data' && leaseStored) clearLease();
        return;
      }
      const grant = {
        grantId: `${instanceId}:${++grantSeq}`,
        conn: next.conn,
        reqId: next.reqId,
        holderId: next.holderId,
        waitTimeout: next.waitTimeout,
        lock,
        grantedAt: null,
        lastListedAt: -Infinity,
        expiryTimer: null,
        persisting: false,
      };
      holders[lock] = grant;
      if (lock === 'sync') {
        sendGrant(grant);
        return;
      }
      // The data lock is granted only once its lease is in session storage; meanwhile the lock is
      // taken (review m8).
      grant.persisting = true;
      persist({ grantId: grant.grantId, expiresAtWall: wallNow() + L_MS }).then((ok) => {
        grant.persisting = false;
        finishDataGrant(grant, ok);
      });
    }

    function sendGrant(grant) {
      grant.grantedAt = now();
      if (grant.lock === 'data') lastDataGrantId = grant.grantId;
      grant.conn.grants.set(grant.grantId, grant);
      armExpiry(grant);
      post(grant.conn, { type: 'grant', reqId: grant.reqId, grantId: grant.grantId, instanceId });
    }

    function finishDataGrant(grant, ok) {
      if (holders.data !== grant) return;
      const entry = {
        conn: grant.conn, reqId: grant.reqId, holderId: grant.holderId, lock: 'data', waitTimeout: grant.waitTimeout,
      };
      if (ok && !grant.conn.closed && unsettledWaits.size === 0) {
        sendGrant(grant);
        return;
      }
      holders.data = null;
      if (grant.conn.closed) {
        // Never granted, so never written under: the next one goes at once (its lease overwrites
        // this one; with nobody waiting pump clears it).
        pump('data');
        return;
      }
      if (ok) {
        // An unsettled report arrived while the lease was being written: back to the head of the
        // queue, resumed when the wait ends.
        queues.data.unshift(entry);
        return;
      }
      // Not persisted: no grant. Below the failure limit the request is retried after a backoff;
      // at the limit it was denied with the rest of the queue (unavailable).
      if (unavailable) {
        post(grant.conn, { type: 'deny', reqId: grant.reqId, reason: 'unavailable' });
        return;
      }
      queues.data.unshift(entry);
      holdOff('data', now() + backoffMs(sessionFailures - 1));
      pump('data');
    }

    function backoffMs(i) {
      return RECONNECT_BACKOFF_MS[Math.min(Math.max(i, 0), RECONNECT_BACKOFF_MS.length - 1)];
    }

    // A session call that has not settled after W counts as failed (ruling R-FIN3): a hung read or
    // write must reach the existing failure paths (read: wait L + Q; write: failure count, backoff,
    // unavailable) instead of blocking the broker. A write that times out may still land later.
    function sessionCall(op, call) {
      let timer = null;
      const timeout = new Promise((resolve, reject) => {
        timer = setTimeout(() => reject(new Error(`storage.session.${op} timed out`)), W_MS);
      });
      return Promise.race([call(), timeout]).finally(() => clearTimeout(timer));
    }

    // Writes { instanceId, dataLease } and resolves true once it is stored, false if the write
    // failed or the broker is unavailable (the retry loop then writes currentLease). A lease counts
    // as stored from the moment its write is issued; it counts as cleared only once a clear lands.
    function persist(dataLease) {
      currentLease = dataLease;
      if (dataLease !== null) leaseStored = true;
      if (unavailable) return Promise.resolve(false);
      return writeState(dataLease);
    }

    // A failed clear below the failure limit is retried through pump after a backoff (R5-m1: the
    // next cold start should not wait); while unavailable the retry loop writes it.
    function clearLease() {
      persist(null).then((ok) => {
        if (ok || unavailable || currentLease !== null) return;
        holdOff('data', now() + backoffMs(sessionFailures - 1));
        pump('data');
      });
    }

    function writeState(dataLease) {
      const run = writeChain.then(async () => {
        try {
          await sessionCall('set', () => session.set({ [STATE_KEY]: { instanceId, dataLease } }));
        } catch (err) {
          sessionFailures += 1;
          say('writing lock state failed', sessionFailures, err && err.message);
          if (sessionFailures >= SESSION_FAIL_LIMIT) enterUnavailable();
          return false;
        }
        sessionFailures = 0;
        if (dataLease === null && currentLease === null) leaseStored = false;
        if (unavailable) leaveUnavailable();
        return true;
      });
      writeChain = run;
      return run;
    }

    // Spec 4.4 / n6: deny everything queued and every new request, no welcome, retry the write.
    function enterUnavailable() {
      if (unavailable) return;
      unavailable = true;
      retryCount = 0;
      say('lock state cannot be persisted, unavailable');
      for (const lock of LOCKS) {
        const denied = queues[lock];
        queues[lock] = [];
        for (const entry of denied) post(entry.conn, { type: 'deny', reqId: entry.reqId, reason: 'unavailable' });
      }
      scheduleRetry();
    }

    function scheduleRetry() {
      retryTimer = setTimeout(() => {
        retryTimer = null;
        writeState(currentLease).then(() => {
          if (!unavailable) return;
          retryCount += 1;
          scheduleRetry();
        });
      }, backoffMs(retryCount));
    }

    function leaveUnavailable() {
      unavailable = false;
      if (retryTimer !== null) clearTimeout(retryTimer);
      retryTimer = null;
      say('lock state persisted again, available');
      for (const conn of awaitingWelcome) post(conn, { type: 'welcome', instanceId });
      awaitingWelcome.clear();
      for (const lock of LOCKS) pump(lock);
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

    // hello { unsettled: true, unsettledGrant: { instanceId, grantId } } (rule 6, n3). The data lock
    // waits for `settled` (at most U from the hello at `receivedAt`) unless that grant has already
    // been handed on; the residue is then left to fork detection (D29, R-LOCK1).
    function noteUnsettled(conn, unsettledGrant, receivedAt) {
      const valid = unsettledGrant && typeof unsettledGrant === 'object' && isId(unsettledGrant.grantId);
      if (!valid) {
        // Cannot tell which grant it was written under: wait, fail closed (ruling R-T3a).
        say('unsettled report without unsettledGrant, waiting up to U', JSON.stringify(unsettledGrant ?? null));
        addUnsettledWait(conn, null, receivedAt);
        return;
      }
      const { grantId } = unsettledGrant;
      if (unsettledGrant.instanceId === instanceId) {
        if (grantId !== lastDataGrantId) {
          say('unsettled report after the data lock was regranted', grantId);
          return;
        }
        addUnsettledWait(conn, grantId, receivedAt);
        return;
      }
      // An earlier instance's grant (ruling F13): it may still be the persisted lease only while
      // this instance has granted no data lock.
      if (!ready) {
        unsettledBeforeRead.push({ conn, unsettledGrant, receivedAt });
        return;
      }
      if (lastDataGrantId !== null) {
        say('unsettled report after the data lock was regranted', grantId);
        return;
      }
      if (previousLease !== UNKNOWN && (previousLease === null || previousLease.grantId !== grantId)) {
        say('unsettled report for a grant the previous instance had already handed on', grantId);
        return;
      }
      addUnsettledWait(conn, grantId, receivedAt);
    }

    function addUnsettledWait(conn, grantId, receivedAt) {
      if (conn.closed || unsettledWaits.has(conn)) return;
      const wait = { grantId, timer: null };
      wait.timer = setTimeout(() => {
        if (unsettledWaits.get(conn) !== wait) return;
        unsettledWaits.delete(conn);
        say('unsettled wait reached U, data lock released', grantId);
        pump('data');
      }, Math.max(0, receivedAt + U_MS - now()));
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
        if (msg.unsettled === true) noteUnsettled(conn, msg.unsettledGrant, now());
        // While unavailable the page gets no welcome (it treats that as lock-unavailable) until the
        // session write succeeds again.
        if (unavailable) awaitingWelcome.add(conn);
        else post(conn, { type: 'welcome', instanceId });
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
        if (unavailable) {
          post(conn, { type: 'deny', reqId, reason: 'unavailable' });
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
      // valid grant of this port, whatever the page listed (R5-I1). An ack that carries a data
      // grant extends the page's validity, so expiresAtWall is moved first (n1).
      heartbeat(conn, msg) {
        const listed = Array.isArray(msg.grantIds) ? msg.grantIds : [];
        for (const grantId of listed) {
          const grant = conn.grants.get(grantId);
          if (!grant) continue;
          grant.lastListedAt = now();
          armExpiry(grant);
        }
        if (!holdsData(conn)) {
          sendAck(conn, msg.hbId);
          return;
        }
        // The listing above still extended the backend's own expiry: holding the lock longer than
        // the page (which gets no ack and lapses on its own) is the conservative side.
        if (unavailable) {
          say('ack withheld, lock state cannot be persisted', msg.hbId);
          return;
        }
        pendingAcks.push({ conn, hbId: msg.hbId });
        if (pendingAcks.length === 1) Promise.resolve().then(flushAcks);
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

      // Whether a page (by the pageId of its hello) has its port open now. A closed or reloaded
      // page has dropped its port, and so has one Chrome put in the bfcache. Answered at once, also
      // while unavailable: it reads only this instance's connections.
      'page-query'(conn, msg) {
        if (!isId(msg.reqId) || typeof msg.pageId !== 'string') return;
        const live = [...conns].some((c) => c.pageId === msg.pageId);
        post(conn, { type: 'page-answer', reqId: msg.reqId, live });
      },
    };

    function holdsData(conn) {
      return [...conn.grants.values()].some((grant) => grant.lock === 'data');
    }

    function sendAck(conn, hbId) {
      post(conn, { type: 'ack', hbId, instanceId, validGrantIds: [...conn.grants.keys()] });
    }

    // One session write for every data-carrying ack of the same macrotask. validGrantIds is taken
    // when the ack is sent, after the write.
    async function flushAcks() {
      const batch = pendingAcks;
      pendingAcks = [];
      const holder = holders.data;
      const carriesData = holder && !holder.persisting
        && batch.some((a) => a.conn.grants.get(holder.grantId) === holder);
      if (carriesData) {
        const ok = await persist({ grantId: holder.grantId, expiresAtWall: wallNow() + L_MS });
        if (!ok) {
          say('ack withheld, lock state not persisted', batch.map((a) => a.hbId).join(','));
          return;
        }
      }
      for (const { conn, hbId } of batch) sendAck(conn, hbId);
    }

    function onDisconnect(conn) {
      if (conn.closed) return;
      conn.closed = true;
      conns.delete(conn);
      awaitingWelcome.delete(conn);
      removeQueued(conn, () => true);
      // Not released: the page may not know it is gone (bfcache, frozen) and may still have a write
      // in flight, so the lock waits until max(expiry, disconnect) + Q (rule 5, both locks).
      for (const grant of [...conn.grants.values()]) {
        holdOff(grant.lock, Math.max(expiresAt(grant), now()) + Q_MS);
        endGrant(grant);
        pump(grant.lock);
      }
      // Disconnected again while its unsettled write is awaited: released at disconnect + Q. A
      // report still waiting for the start read counts too: its write may still be in flight.
      const before = unsettledBeforeRead.length;
      unsettledBeforeRead = unsettledBeforeRead.filter((early) => early.conn !== conn);
      if (endUnsettledWait(conn) || unsettledBeforeRead.length !== before) {
        holdOff('data', now() + Q_MS);
        pump('data');
      }
    }

    function onConnect(port) {
      if (!port || port.name !== PORT_NAME) return;
      const conn = { port, pageId: null, grants: new Map(), closed: false };
      conns.add(conn);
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

    function isLease(v) {
      return v !== null && typeof v === 'object' && isId(v.grantId) && Number.isFinite(v.expiresAtWall);
    }

    // Only the broker writes this key, so anything but a plain object with an own dataLease is
    // malformed.
    function isLockState(v) {
      return v !== null && typeof v === 'object' && !Array.isArray(v) && Object.hasOwn(v, 'dataLease');
    }

    // Spec 4.4 新实例启动: nothing is granted before the read. A lease of the previous instance
    // holds BOTH locks until expiresAtWall + Q: the previous sync holder can only have a write in
    // flight while it also held the data lock (review #2 I2). A lease is written at a wall time no
    // later than this read and runs L from then, so no real lease outlasts now + L: the wait is
    // capped at L + Q, which keeps a wall clock set back from blocking saves (ruling R-T4b). If the
    // state cannot be read (R-T4a) or is malformed, wait that cap.
    function start() {
      if (!started) {
        started = (async () => {
          let waitMs = 0;
          try {
            const got = await sessionCall('get', () => session.get(STATE_KEY));
            const state = got ? got[STATE_KEY] ?? null : null;
            if (state !== null && !isLockState(state)) throw new Error('malformed lock state');
            const lease = state === null ? null : state.dataLease;
            if (lease !== null && !isLease(lease)) throw new Error('malformed dataLease');
            previousLease = lease;
            if (lease !== null) waitMs = Math.min(lease.expiresAtWall + Q_MS - wallNow(), L_MS + Q_MS);
          } catch (err) {
            say('reading lock state failed, waiting L + Q', err && err.message);
            previousLease = UNKNOWN;
            waitMs = L_MS + Q_MS;
          }
          // Stays until this instance overwrites it or clears it (pump, once nobody waits).
          leaseStored = previousLease !== null;
          if (waitMs > 0) for (const lock of LOCKS) holdOff(lock, now() + waitMs);
          ready = true;
          const early = unsettledBeforeRead;
          unsettledBeforeRead = [];
          for (const { conn, unsettledGrant, receivedAt } of early) noteUnsettled(conn, unsettledGrant, receivedAt);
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
        unavailable,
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
