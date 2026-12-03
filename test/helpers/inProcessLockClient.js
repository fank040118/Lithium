// In-process stand-in for LithiumLockClient (stage 2 Task 5): same interface as
// store-lock-client.js, without a port or a background. FIFO per lock; every grant takes at least
// one macrotask (setTimeout 0, spec 10.4) so callers cannot rely on a synchronous handoff. Leases
// never expire on their own: isValid() is true until the test calls forceInvalidate(grantId),
// setUnavailable(true), or the grant is released. Like the real client, an invalidated grant is
// handed back (and the lock passes on) only once the writes issued under it have settled.
// Port-level behaviour (I5 and the like) is covered by the two-page tests against the real broker.

class LocalLockError extends Error {
  constructor(code, message) {
    super(message || code);
    this.name = 'LockError';
    this.code = code;
  }
}

const DEFAULT_WAIT_TIMEOUT_MS = 50000;

export function createInProcessLockClient({
  setTimeout: setTimer = globalThis.setTimeout,
  clearTimeout: clearTimer = globalThis.clearTimeout,
  waitTimeout: defaultWaitTimeout = DEFAULT_WAIT_TIMEOUT_MS,
} = {}) {
  // Errors are the real class when store-lock-client.js is loaded, so `instanceof` agrees.
  const LockError = (globalThis.LithiumLockClient && globalThis.LithiumLockClient.LockError) || LocalLockError;
  let state = 'ready';
  let disposed = false;
  let seq = 0;
  const listeners = new Set();
  const queues = { data: [], sync: [] };
  const holders = { data: null, sync: null };
  const pumpTimers = { data: null, sync: null };
  const active = new Map(); // grantId -> record, until its release
  const recordOf = new WeakMap();

  function setState(next) {
    if (state === next) return;
    state = next;
    for (const cb of [...listeners]) cb(next);
  }

  function violatesOrder(lock, holderId) {
    let outstanding = 0;
    let holdsSyncOnly = true;
    for (const name of ['data', 'sync']) {
      for (const entry of queues[name]) {
        if (entry.holderId !== holderId) continue;
        outstanding += 1;
        holdsSyncOnly = false;
      }
    }
    for (const rec of active.values()) {
      if (rec.holderId !== holderId) continue;
      outstanding += 1;
      if (rec.lock !== 'sync') holdsSyncOnly = false;
    }
    if (outstanding === 0) return false;
    return !(lock === 'data' && outstanding === 1 && holdsSyncOnly);
  }

  function schedulePump(lock) {
    if (pumpTimers[lock] !== null) return;
    pumpTimers[lock] = setTimer(() => {
      pumpTimers[lock] = null;
      if (holders[lock] || state !== 'ready') return;
      const entry = queues[lock].shift();
      if (!entry) return;
      grant(entry);
    }, 0);
  }

  function settleEntry(entry, value, error) {
    const queue = queues[entry.lock];
    const i = queue.indexOf(entry);
    if (i >= 0) queue.splice(i, 1);
    if (entry.timer !== null) clearTimer(entry.timer);
    if (entry.signal && entry.onAbort) entry.signal.removeEventListener('abort', entry.onAbort);
    if (error) entry.reject(error);
    else entry.resolve(value);
  }

  function grant(entry) {
    const rec = {
      lock: entry.lock,
      grantId: `inproc:${++seq}`,
      instanceId: 'inproc',
      holderId: entry.holderId,
      invalidated: false,
      releaseRequested: false,
      releaseSent: false,
      writes: 0,
      settleWaiters: [],
    };
    rec.facade = Object.freeze({
      lock: rec.lock,
      grantId: rec.grantId,
      instanceId: rec.instanceId,
      holderId: rec.holderId,
      get invalidated() { return rec.invalidated; },
      isValid: () => usable(rec),
      release: () => {
        rec.releaseRequested = true;
        maybeRelease(rec);
      },
      whenSettled: () => (rec.writes === 0
        ? Promise.resolve()
        : new Promise((resolve) => rec.settleWaiters.push(resolve))),
    });
    recordOf.set(rec.facade, rec);
    active.set(rec.grantId, rec);
    holders[rec.lock] = rec;
    settleEntry(entry, rec.facade, null);
  }

  function usable(rec) {
    return !rec.invalidated && !rec.releaseRequested;
  }

  function invalidate(rec) {
    if (rec.invalidated) return;
    rec.invalidated = true;
    maybeRelease(rec);
  }

  function maybeRelease(rec) {
    if (rec.releaseSent || rec.writes > 0) return;
    if (!rec.invalidated && !rec.releaseRequested) return;
    rec.releaseSent = true;
    active.delete(rec.grantId);
    if (holders[rec.lock] === rec) holders[rec.lock] = null;
    schedulePump(rec.lock);
  }

  function acquire(lock, { holderId, waitTimeout = defaultWaitTimeout, signal } = {}) {
    if (lock !== 'data' && lock !== 'sync') return Promise.reject(new TypeError(`unknown lock ${lock}`));
    if (holderId === undefined || holderId === null) return Promise.reject(new TypeError('holderId is required'));
    if (disposed || (signal && signal.aborted)) return Promise.reject(new LockError('aborted'));
    if (state !== 'ready') return Promise.reject(new LockError('lock-unavailable'));
    if (violatesOrder(lock, holderId)) return Promise.reject(new LockError('lock-order'));
    return new Promise((resolve, reject) => {
      const entry = { lock, holderId, resolve, reject, timer: null, signal: signal || null, onAbort: null };
      entry.timer = setTimer(() => {
        entry.timer = null;
        settleEntry(entry, null, new LockError('lock-timeout'));
      }, waitTimeout);
      if (entry.signal) {
        entry.onAbort = () => settleEntry(entry, null, new LockError('aborted'));
        entry.signal.addEventListener('abort', entry.onAbort);
      }
      queues[lock].push(entry);
      schedulePump(lock);
    });
  }

  async function guardedWrite(grantList, fn) {
    if (!Array.isArray(grantList) || grantList.length === 0) throw new TypeError('guardedWrite needs grants');
    const recs = grantList.map((g) => {
      const rec = recordOf.get(g);
      if (!rec) throw new TypeError('guardedWrite: not a grant of this client');
      return rec;
    });
    if (!recs.every(usable)) throw new LockError('lock-lost');
    for (const rec of recs) rec.writes += 1;
    let result;
    try {
      result = Promise.resolve(fn());
    } catch (err) {
      result = Promise.reject(err);
    }
    const done = () => {
      for (const rec of recs) {
        rec.writes -= 1;
        if (rec.writes > 0) continue;
        for (const resolve of rec.settleWaiters.splice(0)) resolve();
        maybeRelease(rec);
      }
    };
    result.then(done, done);
    return result;
  }

  return {
    acquire,
    guardedWrite,
    state: () => state,
    onStateChange(cb) {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
    checkAll() {},
    dispose() {
      disposed = true;
      for (const lock of ['data', 'sync']) {
        for (const entry of [...queues[lock]]) settleEntry(entry, null, new LockError('aborted'));
      }
      for (const rec of [...active.values()]) invalidate(rec);
    },
    // Test controls.
    forceInvalidate(grantId) {
      const rec = active.get(grantId);
      if (rec) invalidate(rec);
    },
    setUnavailable(on) {
      if (!on) {
        setState('ready');
        for (const lock of ['data', 'sync']) schedulePump(lock);
        return;
      }
      setState('unavailable');
      for (const lock of ['data', 'sync']) {
        for (const entry of [...queues[lock]]) settleEntry(entry, null, new LockError('lock-unavailable'));
      }
      for (const rec of [...active.values()]) invalidate(rec);
    },
    grants: () => [...active.values()].map((rec) => rec.facade),
  };
}
