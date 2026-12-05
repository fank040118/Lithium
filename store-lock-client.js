// Page-side client of the background lock broker (spec 4.4, stage 2 Task 5).
//
// One long-lived port ('lithium-lock'), opened on demand: hello -> welcome, then request / grant,
// heartbeat / ack, release, cancel, settled. The page keeps its own view of every lease and never
// writes on a grant it cannot vouch for (rule 1):
//  - lastSentAt is the send time of the message that last proved the grant: its request, then each
//    acked heartbeat that listed it. Both clocks are kept; either one past L - delta fails (n2).
//  - Invalidation is one-way: onDisconnect, an ack that leaves out a grant its heartbeat listed, an
//    ack from another instance, or a failed local lease check. Invalid grants leave the heartbeats
//    and are released once their writes have settled (rule 2).
//  - A write in flight for L - delta (from its issue) loses its grants: they stop being renewed, so
//    the broker's lease runs out L after the last heartbeat that listed them and the lock moves on
//    Q later even though this page is alive (R-LOCK8, ruling R-T15a). They are still released
//    only after the write settles.
//  - A write still in flight when the port drops is reported in the next hello (rule 6, n3), and
//    `settled` follows when it lands.
// queryPage(pageId): whether the broker has that page's port open now (page-query / page-answer);
// null when it cannot say (no welcomed port, the port drops, no answer in time).
// Degradation (spec 4.4 降级): context invalidated -> 'terminal'; connect failure, no welcome in W,
// M missing acks in a row (n7) or deny 'unavailable' -> 'unavailable' with backoff reconnects. A
// wait past waitTimeout is 'lock-timeout' and leaves the state alone (D26). Nothing ever falls back
// to writing without a lock.
//
// Classic script, mounted as globalThis.LithiumLockClient. Loads after lock-params.js; creates
// nothing by itself (the store constructs its client, Task 7).
(function (root) {
  'use strict';

  const PORT_NAME = 'lithium-lock';
  const LOCKS = ['data', 'sync'];
  const PAGE_QUERY_TIMEOUT_MS = 1000;

  class LockError extends Error {
    constructor(code, message) {
      super(message || code);
      this.name = 'LockError';
      this.code = code; // 'lock-unavailable' | 'lock-timeout' | 'lock-order' | 'aborted' | 'lock-lost'
    }
  }

  function isContextInvalidated(err) {
    return /Extension context invalidated/i.test(String(err && err.message ? err.message : err));
  }

  function create({ runtime, params, pageId, now, wallNow, setTimeout, clearTimeout, log }) {
    const say = typeof log === 'function' ? log : () => {};
    const {
      H_MS, L_MS, DELTA_MS, W_MS, M_MISSES, WAIT_TIMEOUT_MS, WRITE_ESTIMATE_MS, RECONNECT_BACKOFF_MS,
    } = params;
    const checkWall = params.CHECK_WALL_CLOCK !== false;

    let state = 'idle';
    const stateListeners = new Set();
    let disposed = false;

    // The current connection (see openConnection); null while there is no port.
    let current = null;
    let welcomeTimer = null;
    let reconnectTimer = null;
    let backoffIndex = 0;

    let reqSeq = 0;
    let hbSeq = 0;
    let grantSeq = 0;
    // Acquires not yet granted: { reqId, lock, holderId, deadline, sentConn, sentAt, sentAtWall, ... }.
    const pending = new Set();
    // Every grant not yet released (or forgotten with its port), by grantId. Internal records; the
    // caller only sees their facades.
    const grants = new Map();
    const recordOf = new WeakMap(); // facade -> record
    // Writes issued through guardedWrite and not yet settled: { recs, dataRec, issuedAt, ... }.
    const inflight = new Set();
    // guardedWrite calls waiting for the ack of their pre-write heartbeat.
    const waiters = new Set();
    // queryPage calls waiting for their page-answer: reqId -> { conn, settle }.
    const pageQueries = new Map();

    let hbTimer = null;
    let lastRegularHb = null; // n7 counts misses on the H-periodic heartbeats only, not pre-write ones
    let misses = 0;

    function setState(next) {
      if (state === next) return;
      state = next;
      for (const cb of [...stateListeners]) {
        try {
          cb(next);
        } catch (err) {
          say('state listener failed', err && err.message);
        }
      }
    }

    // ---- connection ---------------------------------------------------------------------------

    function post(conn, message) {
      if (!conn || conn.closed) return;
      try {
        conn.port.postMessage(message);
      } catch (err) {
        if (isContextInvalidated(err)) {
          enterTerminal();
          return;
        }
        say('post failed', message.type, err && err.message);
        // The port is gone; handle it like its onDisconnect, outside the caller's loop.
        setTimeout(() => onPortDisconnect(conn), 0);
      }
    }

    // Writes in flight under a data grant, reported in hello (rule 6). With several, the latest
    // data grant is named: only the broker's last data grant can still hold the lock (n3, m5).
    function unsettledWrites() {
      return [...inflight].filter((w) => w.dataRec !== null);
    }

    function openConnection() {
      if (disposed || state === 'terminal' || current) return;
      let port;
      try {
        port = runtime.connect({ name: PORT_NAME });
      } catch (err) {
        if (isContextInvalidated(err)) enterTerminal();
        else enterUnavailable(`connect failed: ${err && err.message}`);
        return;
      }
      // reported: the writes named in this hello; `settled` goes out once they have all landed.
      const conn = {
        port,
        instanceId: null,
        welcomed: false,
        closed: false,
        heartbeats: new Map(),
        reported: new Set(),
        reportedUnsettled: false,
        settledSent: false,
      };
      current = conn;
      port.onMessage.addListener((msg) => onMessage(conn, msg));
      port.onDisconnect.addListener(() => onPortDisconnect(conn));
      const writes = unsettledWrites();
      const hello = { type: 'hello', pageId, unsettled: writes.length > 0 };
      if (writes.length > 0) {
        const latest = writes.reduce((a, b) => (b.dataRec.seq > a.dataRec.seq ? b : a)).dataRec;
        hello.unsettledGrant = { instanceId: latest.instanceId, grantId: latest.grantId };
        conn.reported = new Set(writes);
        conn.reportedUnsettled = true;
      }
      post(conn, hello);
      if (conn.closed || current !== conn) return;
      welcomeTimer = setTimeout(() => {
        welcomeTimer = null;
        if (current === conn && !conn.welcomed) enterUnavailable('no welcome');
      }, W_MS);
      if (state !== 'unavailable') setState('connecting');
    }

    // The current port is gone (closed by us or by the other side): every grant on it is lost and
    // its queued requests are to be sent again on the next port.
    function detach(conn, reason) {
      conn.closed = true;
      current = null;
      if (welcomeTimer !== null) clearTimeout(welcomeTimer);
      welcomeTimer = null;
      stopHeartbeats();
      for (const entry of pending) if (entry.sentConn === conn) entry.sentConn = null;
      for (const q of [...pageQueries.values()]) if (q.conn === conn) q.settle(null);
      invalidateAll(reason);
    }

    function closeConnection() {
      const conn = current;
      if (!conn) return;
      try {
        conn.port.disconnect();
      } catch (err) {
        say('disconnect failed', err && err.message);
      }
      detach(conn, 'connection closed');
    }

    function onPortDisconnect(conn) {
      if (conn.closed || current !== conn) return;
      const wasWelcomed = conn.welcomed;
      detach(conn, 'port disconnected');
      if (disposed || state === 'terminal') return;
      if (state === 'unavailable') {
        reconnectAfterLoss();
        return;
      }
      // Dropped before the welcome: the broker cannot be reached, back off.
      if (!wasWelcomed) {
        enterUnavailable('disconnected before welcome', { portLost: true });
        return;
      }
      // Rule 6: a write still in flight is reported at once; queued acquires are sent again on the
      // new port with their original deadline.
      if (unsettledWrites().length > 0 || pending.size > 0) openConnection();
      else setState('idle');
    }

    function scheduleReconnect() {
      if (disposed || state === 'terminal' || reconnectTimer !== null) return;
      const ms = RECONNECT_BACKOFF_MS[Math.min(backoffIndex, RECONNECT_BACKOFF_MS.length - 1)];
      backoffIndex += 1;
      reconnectTimer = setTimeout(() => {
        reconnectTimer = null;
        openConnection();
      }, ms);
    }

    // While degraded, a port lost with writes still in flight is replaced at once, so the hello
    // reporting them reaches the broker before it can hand the data lock on (rule 6; the broker
    // records unsettled reports even while it is unavailable). Each write gets one immediate
    // attempt; after that, and with nothing in flight, reconnects back off.
    function reconnectAfterLoss() {
      const writes = unsettledWrites().filter((w) => !w.rushed);
      if (writes.length === 0) {
        scheduleReconnect();
        return;
      }
      for (const w of writes) w.rushed = true;
      openConnection();
    }

    function failPending(code) {
      for (const entry of [...pending]) settleEntry(entry, null, new LockError(code));
    }

    // portLost: a port existed (closed here or just dropped); false when connect itself threw.
    function enterUnavailable(reason, { portLost = current !== null } = {}) {
      if (disposed || state === 'terminal') return;
      say('lock broker unavailable:', reason);
      closeConnection();
      setState('unavailable');
      failPending('lock-unavailable');
      // A connect that threw has no port to replace: back off (no tight retry loop).
      if (portLost) reconnectAfterLoss();
      else scheduleReconnect();
    }

    function enterTerminal() {
      if (state === 'terminal') return;
      say('extension context invalidated, locks are gone for this page');
      if (reconnectTimer !== null) clearTimeout(reconnectTimer);
      reconnectTimer = null;
      setState('terminal');
      closeConnection();
      failPending('lock-unavailable');
    }

    function onWelcome(conn, msg) {
      if (conn.welcomed) return;
      conn.welcomed = true;
      conn.instanceId = msg.instanceId;
      if (welcomeTimer !== null) clearTimeout(welcomeTimer);
      welcomeTimer = null;
      backoffIndex = 0;
      setState('ready');
      for (const entry of pending) if (entry.sentConn === null) sendRequest(entry);
      updateHeartbeats();
      reportSettled();
    }

    // ---- messages -------------------------------------------------------------------------------

    function onMessage(conn, msg) {
      if (conn.closed || current !== conn || !msg || typeof msg.type !== 'string') return;
      switch (msg.type) {
        case 'welcome': onWelcome(conn, msg); break;
        case 'grant': onGrant(conn, msg); break;
        case 'ack': onAck(conn, msg); break;
        case 'deny': onDeny(conn, msg); break;
        case 'page-answer': {
          const q = pageQueries.get(msg.reqId);
          if (q && q.conn === conn) q.settle(msg.live === true);
          break;
        }
        default: say('unknown message ignored', msg.type);
      }
    }

    function entryFor(conn, reqId) {
      for (const entry of pending) if (entry.sentConn === conn && entry.reqId === reqId) return entry;
      return null;
    }

    function onGrant(conn, msg) {
      const entry = entryFor(conn, msg.reqId);
      if (!entry) {
        // Cancelled, timed out or aborted before the grant arrived: hand it straight back.
        post(conn, { type: 'release', grantId: msg.grantId });
        return;
      }
      const rec = {
        seq: ++grantSeq,
        lock: entry.lock,
        grantId: msg.grantId,
        instanceId: msg.instanceId,
        holderId: entry.holderId,
        conn,
        lastSentAt: entry.sentAt, // the request's send time (rule 1, R5-I1)
        lastSentAtWall: entry.sentAtWall,
        invalidated: false,
        releaseRequested: false,
        releaseSent: false,
        writes: 0,
        settleWaiters: [],
      };
      rec.facade = makeFacade(rec);
      recordOf.set(rec.facade, rec);
      grants.set(rec.grantId, rec);
      if (msg.instanceId !== conn.instanceId) invalidate(rec, 'grant from another instance');
      settleEntry(entry, rec.facade, null);
    }

    // Rule 1: a grant listed in the heartbeat but missing from validGrantIds is lost; one listed in
    // both is proven up to the heartbeat's send time. Grants obtained after the heartbeat was sent
    // are not judged by its ack (R5-I1).
    function onAck(conn, msg) {
      misses = 0;
      const hb = conn.heartbeats.get(msg.hbId);
      if (msg.instanceId !== conn.instanceId) {
        say('ack from another instance', msg.instanceId);
        invalidateAll('ack from another instance');
      } else if (hb) {
        const valid = new Set(Array.isArray(msg.validGrantIds) ? msg.validGrantIds : []);
        for (const grantId of hb.grantIds) {
          const rec = grants.get(grantId);
          if (!rec || rec.conn !== conn || rec.invalidated) continue;
          if (valid.has(grantId)) {
            rec.lastSentAt = Math.max(rec.lastSentAt, hb.sentAt);
            rec.lastSentAtWall = Math.max(rec.lastSentAtWall, hb.sentAtWall);
          } else {
            invalidate(rec, 'not in ack');
          }
        }
      }
      if (hb) {
        for (const [id, earlier] of conn.heartbeats) {
          if (earlier.seq <= hb.seq) {
            earlier.acked = true;
            conn.heartbeats.delete(id);
          }
        }
      }
      wakeWaiters();
    }

    function onDeny(conn, msg) {
      const entry = entryFor(conn, msg.reqId);
      if (msg.reason === 'unavailable') {
        if (entry) settleEntry(entry, null, new LockError('lock-unavailable'));
        enterUnavailable('broker denied: unavailable');
        return;
      }
      if (entry) settleEntry(entry, null, new LockError(msg.reason === 'order' ? 'lock-order' : 'lock-unavailable'));
    }

    // ---- acquire --------------------------------------------------------------------------------

    function sendRequest(entry) {
      const conn = current;
      entry.reqId = ++reqSeq;
      entry.sentConn = conn;
      entry.sentAt = now();
      entry.sentAtWall = wallNow();
      post(conn, {
        type: 'request',
        reqId: entry.reqId,
        lock: entry.lock,
        holderId: entry.holderId,
        waitTimeout: Math.max(0, entry.deadline - now()),
      });
    }

    function settleEntry(entry, grant, error) {
      if (!pending.has(entry)) return;
      pending.delete(entry);
      if (entry.timer !== null) clearTimeout(entry.timer);
      if (entry.signal && entry.onAbort) entry.signal.removeEventListener('abort', entry.onAbort);
      if (error) entry.reject(error);
      else entry.resolve(grant);
      updateHeartbeats();
    }

    // Withdrawn by the page (timeout, abort): the broker is told, a later grant is released.
    function withdraw(entry, code) {
      if (!pending.has(entry)) return;
      if (entry.sentConn !== null && entry.sentConn === current) post(current, { type: 'cancel', reqId: entry.reqId });
      settleEntry(entry, null, new LockError(code));
    }

    // Lock order (spec 4.4, ruling R-T2a), mirrored from the broker so a bad request never leaves
    // the page: the only legal second outstanding request of a holder is `data` while it HOLDS `sync`.
    function violatesOrder(lock, holderId) {
      let outstanding = 0;
      let holdsSyncOnly = true;
      for (const entry of pending) {
        if (entry.holderId !== holderId) continue;
        outstanding += 1;
        holdsSyncOnly = false;
      }
      for (const rec of grants.values()) {
        if (rec.holderId !== holderId || rec.releaseSent) continue;
        outstanding += 1;
        if (rec.lock !== 'sync') holdsSyncOnly = false;
      }
      if (outstanding === 0) return false;
      return !(lock === 'data' && outstanding === 1 && holdsSyncOnly);
    }

    function acquire(lock, { holderId, waitTimeout = WAIT_TIMEOUT_MS, signal } = {}) {
      if (!LOCKS.includes(lock)) return Promise.reject(new TypeError(`unknown lock ${lock}`));
      if (holderId === undefined || holderId === null) return Promise.reject(new TypeError('holderId is required'));
      if (disposed || (signal && signal.aborted)) return Promise.reject(new LockError('aborted'));
      if (state === 'terminal' || state === 'unavailable') return Promise.reject(new LockError('lock-unavailable'));
      if (violatesOrder(lock, holderId)) return Promise.reject(new LockError('lock-order'));
      return new Promise((resolve, reject) => {
        const entry = {
          lock, holderId, resolve, reject, signal: signal || null, onAbort: null,
          deadline: now() + waitTimeout, timer: null, reqId: null, sentConn: null, sentAt: 0, sentAtWall: 0,
        };
        pending.add(entry);
        entry.timer = setTimeout(() => {
          entry.timer = null;
          withdraw(entry, 'lock-timeout');
        }, waitTimeout);
        if (entry.signal) {
          entry.onAbort = () => withdraw(entry, 'aborted');
          entry.signal.addEventListener('abort', entry.onAbort);
        }
        if (!current) openConnection();
        else if (current.welcomed) sendRequest(entry);
        updateHeartbeats();
      });
    }

    // ---- grants ---------------------------------------------------------------------------------

    // Grant contract (ruling R-T5a): guardedWrite is the only authority on whether a write may go
    // out. isValid() and checkAll() run the bare rule-1 check and invalidate a grant whose request
    // is older than L - delta (e.g. a long queue) at once, while guardedWrite would first send the
    // rule-3 heartbeat and could keep it. Callers must not gate a write on isValid().
    function makeFacade(rec) {
      return Object.freeze({
        lock: rec.lock,
        grantId: rec.grantId,
        instanceId: rec.instanceId,
        holderId: rec.holderId,
        get invalidated() { return rec.invalidated; },
        isValid: () => checkLease(rec),
        release: () => requestRelease(rec),
        whenSettled: () => (rec.writes === 0
          ? Promise.resolve()
          : new Promise((resolve) => rec.settleWaiters.push(resolve))),
      });
    }

    // Not invalidated, not given back, and issued by the instance this page is talking to.
    function usable(rec) {
      return !rec.invalidated && !rec.releaseRequested && current !== null && rec.conn === current
        && rec.instanceId === current.instanceId;
    }

    function since(mono, wall) {
      const ms = now() - mono;
      return checkWall ? Math.max(ms, wallNow() - wall) : ms;
    }

    function elapsed(rec) {
      return since(rec.lastSentAt, rec.lastSentAtWall);
    }

    // Rule 1 local lease check; a failure marks the grant invalid for good.
    function checkLease(rec) {
      expireOverdueWrites();
      if (!usable(rec)) return false;
      if (elapsed(rec) < L_MS - DELTA_MS) return true;
      invalidate(rec, 'lease expired locally');
      return false;
    }

    function invalidate(rec, reason) {
      if (rec.invalidated) return;
      rec.invalidated = true;
      say('grant lost', rec.grantId, reason);
      maybeRelease(rec);
      wakeWaiters();
    }

    function invalidateAll(reason) {
      for (const rec of [...grants.values()]) invalidate(rec, reason);
    }

    function requestRelease(rec) {
      if (rec.releaseRequested) return;
      rec.releaseRequested = true;
      maybeRelease(rec);
    }

    // Rule 2: a grant is given back only once every write issued under it has settled.
    function maybeRelease(rec) {
      if (rec.releaseSent || rec.writes > 0) return;
      if (!rec.invalidated && !rec.releaseRequested) return;
      rec.releaseSent = true;
      grants.delete(rec.grantId);
      if (rec.conn === current && !rec.conn.closed) post(rec.conn, { type: 'release', grantId: rec.grantId });
      updateHeartbeats();
    }

    // ---- heartbeats -----------------------------------------------------------------------------

    // Grants this page still stands behind (rule 2: invalid ones are left out).
    function listedGrantIds(conn) {
      const ids = [];
      for (const rec of grants.values()) {
        if (rec.conn === conn && !rec.invalidated && !rec.releaseSent) ids.push(rec.grantId);
      }
      return ids;
    }

    function needsHeartbeats() {
      if (!current || !current.welcomed) return false;
      if (listedGrantIds(current).length > 0) return true;
      for (const entry of pending) if (entry.sentConn === current) return true;
      return false;
    }

    function updateHeartbeats() {
      if (needsHeartbeats()) {
        if (hbTimer === null) hbTimer = setTimeout(onHeartbeatTick, H_MS);
      } else {
        stopHeartbeats();
      }
    }

    function stopHeartbeats() {
      if (hbTimer !== null) clearTimeout(hbTimer);
      hbTimer = null;
      lastRegularHb = null;
      misses = 0;
    }

    // n7: an ack still missing when the next heartbeat is due is one miss; M in a row is unavailable.
    function onHeartbeatTick() {
      hbTimer = null;
      expireOverdueWrites();
      if (!needsHeartbeats()) return;
      if (lastRegularHb && !lastRegularHb.acked) {
        misses += 1;
        if (misses >= M_MISSES) {
          enterUnavailable(`${misses} heartbeats without ack`);
          return;
        }
      }
      lastRegularHb = sendHeartbeat();
      hbTimer = setTimeout(onHeartbeatTick, H_MS);
    }

    function sendHeartbeat() {
      expireOverdueWrites();
      const conn = current;
      const hb = {
        seq: ++hbSeq, hbId: hbSeq, sentAt: now(), sentAtWall: wallNow(), grantIds: listedGrantIds(conn), acked: false,
      };
      conn.heartbeats.set(hb.hbId, hb);
      post(conn, { type: 'heartbeat', hbId: hb.hbId, grantIds: hb.grantIds });
      return hb;
    }

    // ---- writes ---------------------------------------------------------------------------------

    function nearExpiry(rec) {
      return elapsed(rec) >= L_MS - DELTA_MS - WRITE_ESTIMATE_MS;
    }

    // Rule 3: one heartbeat, then wait for its ack, or for any of the grants to be lost, or until an
    // ack could no longer help (the heartbeat's own send time + L - delta).
    function prewriteHeartbeat(recs) {
      const conn = current;
      const hb = sendHeartbeat();
      return new Promise((resolve) => {
        const waiter = {
          done: () => hb.acked || conn.closed || recs.some((r) => r.invalidated),
          resolve: () => {
            waiters.delete(waiter);
            if (waiter.timer !== null) clearTimeout(waiter.timer);
            resolve();
          },
          timer: null,
        };
        waiter.timer = setTimeout(() => {
          waiter.timer = null;
          waiter.resolve();
        }, Math.max(0, hb.sentAt + L_MS - DELTA_MS - now()));
        waiters.add(waiter);
        if (waiter.done()) waiter.resolve();
      });
    }

    function wakeWaiters() {
      for (const waiter of [...waiters]) if (waiter.done()) waiter.resolve();
    }

    function lockLost() {
      return new LockError('lock-lost');
    }

    async function guardedWrite(grantList, fn) {
      if (!Array.isArray(grantList) || grantList.length === 0) throw new TypeError('guardedWrite needs grants');
      const recs = grantList.map((g) => {
        const rec = recordOf.get(g);
        if (!rec) throw new TypeError('guardedWrite: not a grant of this client');
        return rec;
      });
      expireOverdueWrites();
      if (!recs.every(usable)) throw lockLost();
      if (recs.some(nearExpiry)) await prewriteHeartbeat(recs);
      // Rule 1: checked synchronously right before the write is issued, every grant of the chain.
      const results = recs.map(checkLease);
      if (!results.every(Boolean)) throw lockLost();
      return issueWrite(recs, fn);
    }

    function issueWrite(recs, fn) {
      const dataRec = recs.find((r) => r.lock === 'data') || null;
      const write = {
        recs, dataRec, rushed: false, issuedAt: now(), issuedAtWall: wallNow(), timer: null,
      };
      write.timer = setTimeout(() => {
        write.timer = null;
        expireOverdueWrites();
      }, L_MS - DELTA_MS);
      inflight.add(write);
      for (const rec of recs) rec.writes += 1;
      let result;
      try {
        result = Promise.resolve(fn());
      } catch (err) {
        result = Promise.reject(err);
      }
      const done = () => writeSettled(write);
      result.then(done, done);
      return result;
    }

    // R-LOCK8 (ruling R-T15a): a write in flight for L - delta loses every grant it was issued
    // under, so they leave the heartbeats and the broker's lease runs out even on a live page. The
    // write stays in `inflight` (still reported unsettled on a reconnect, release after it settles);
    // its caller finds the grant lost when it resolves. Run from the write's own timer, and before
    // every heartbeat and lease check in case timers are throttled (hidden tab).
    function expireOverdueWrites() {
      for (const write of inflight) {
        if (since(write.issuedAt, write.issuedAtWall) < L_MS - DELTA_MS) continue;
        for (const rec of write.recs) invalidate(rec, 'write in flight past L - delta');
      }
    }

    function writeSettled(write) {
      inflight.delete(write);
      if (write.timer !== null) clearTimeout(write.timer);
      write.timer = null;
      for (const rec of write.recs) {
        rec.writes -= 1;
        if (rec.writes > 0) continue;
        for (const resolve of rec.settleWaiters.splice(0)) resolve();
        maybeRelease(rec);
      }
      if (current) current.reported.delete(write);
      reportSettled();
    }

    // Rule 6: `settled` once every write reported in this connection's hello has landed.
    function reportSettled() {
      const conn = current;
      if (!conn || !conn.reportedUnsettled || conn.settledSent || conn.reported.size > 0) return;
      conn.settledSent = true;
      post(conn, { type: 'settled' });
    }

    // ---- page query -----------------------------------------------------------------------------

    // Whether the broker has the port of the page `otherPageId` open now: true / false, or null when
    // it cannot say (no welcomed port of this page; it opens none for this, the port drops, or no
    // answer within PAGE_QUERY_TIMEOUT_MS). Never rejects.
    function queryPage(otherPageId) {
      const conn = current;
      if (disposed || !conn || !conn.welcomed || conn.closed) return Promise.resolve(null);
      reqSeq += 1;
      const reqId = `page-${reqSeq}`;
      return new Promise((resolve) => {
        const timer = setTimeout(() => settle(null), PAGE_QUERY_TIMEOUT_MS);
        function settle(live) {
          if (!pageQueries.has(reqId)) return;
          pageQueries.delete(reqId);
          clearTimeout(timer);
          resolve(live);
        }
        pageQueries.set(reqId, { conn, settle });
        post(conn, { type: 'page-query', reqId, pageId: otherPageId });
      });
    }

    // ---- public ---------------------------------------------------------------------------------

    function checkAll() {
      for (const rec of [...grants.values()]) if (!rec.invalidated) checkLease(rec);
    }

    function dispose() {
      if (disposed) return;
      disposed = true;
      if (reconnectTimer !== null) clearTimeout(reconnectTimer);
      reconnectTimer = null;
      failPending('aborted');
      closeConnection();
      for (const q of [...pageQueries.values()]) q.settle(null);
      invalidateAll('disposed');
      setState('idle');
    }

    return {
      acquire,
      guardedWrite,
      queryPage,
      state: () => state,
      onStateChange(cb) {
        stateListeners.add(cb);
        return () => stateListeners.delete(cb);
      },
      checkAll,
      dispose,
    };
  }

  root.LithiumLockClient = Object.freeze({ create, LockError });
})(globalThis);
