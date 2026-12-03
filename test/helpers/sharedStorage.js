import path from 'node:path';
import { fileURLToPath } from 'node:url';

// One chrome.storage backend shared by every simulated context (spec §10.1, §13 T2-T4):
//  - a multi-key set commits atomically and produces one event carrying every changed key (T3);
//  - the event reaches every context's listeners, the writer included, with the oldValue at commit time (T2);
//  - Chrome mode drops same-value keys from events, Firefox mode keeps them (T2);
//  - event delivery vs. promise resolution order is not guaranteed (T4): by default the event goes first.
// Callbacks (events AND promise settlement, label 'storage-resolve') are handed to contexts only
// through clock.deliver, so a frozen page holds them and thaw({ order }) decides which runs first;
// a discarded (dead) context gets neither, and its calls do nothing.
//
// T4 recipes (a write is always committed before its promise resolves, like a real browser):
//   event before resolve:  delayNext('set', { settleMs: 50 })          commit + event at 0, resolve at 50
//   resolve before event:  delayNext('set', { eventMs: 50 })           commit + resolve at 0, event at 50
//   slow commit:           delayNext('set', { commitMs: 100 })         commit, event and resolve at 100
//   settleMs < commitMs is clamped to commitMs for writes (a resolved but uncommitted write cannot exist).
//   Any of commitMs / settleMs / eventMs may be Infinity ("never"); a hung write can land later through
//   the handle hangNext() returns ({ commit(), resolve(), reject(err) }).
// Listener exceptions are isolated per listener (Chrome) and reported to listenerErrors and clock.errors.

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

function clone(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

// Key-order-insensitive JSON, like the structural equality Chrome uses for the same-value check.
export function stableStringify(v) {
  if (Array.isArray(v)) return `[${v.map(stableStringify).join(',')}]`;
  if (v && typeof v === 'object') {
    return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${stableStringify(v[k])}`).join(',')}}`;
  }
  return JSON.stringify(v);
}

function sameJson(a, b) {
  return a !== undefined && stableStringify(a) === stableStringify(b);
}

// File name of the first repo-root script on the call stack (vm scripts run with `filename`).
function callerFile() {
  const prevLimit = Error.stackTraceLimit;
  Error.stackTraceLimit = 100;
  const stack = new Error().stack || '';
  Error.stackTraceLimit = prevLimit;
  for (const line of stack.split('\n').slice(1)) {
    const m = line.trim().match(/\(?([^()\s]+):\d+:\d+\)?$/);
    if (!m) continue;
    let loc = m[1];
    if (loc.startsWith('node:') || loc.startsWith('<')) continue;
    if (loc.startsWith('file://')) {
      loc = fileURLToPath(loc);
    } else if (/^[a-z][a-z0-9+.-]*:\/\//i.test(loc)) {
      loc = loc.replace(/^[a-z][a-z0-9+.-]*:\/\/[^/]*/i, '') || '/';
      if (path.dirname(loc) === '/') return path.basename(loc);
      continue;
    }
    const abs = path.isAbsolute(loc) ? loc : path.resolve(ROOT, loc);
    if (path.dirname(abs) === ROOT && abs.endsWith('.js')) return path.basename(abs);
  }
  return null;
}

// Listener registry plus per-context event faults, shared by the local and session areas.
function createHub({ clock }) {
  const listeners = []; // { ctxId, area: 'local' | 'session' | '*', fn }
  const drops = new Map(); // ctxId -> batches still to drop
  const delays = new Map(); // ctxId -> ms
  const reorders = new Map(); // ctxId -> { remaining, buffer }
  const errors = [];

  function matches(l, areaName) {
    return l.area === '*' || l.area === areaName;
  }

  function deliverBatch(ctxId, areaName, changes) {
    for (const l of [...listeners]) {
      if (l.ctxId !== ctxId || !matches(l, areaName)) continue;
      clock.deliver(ctxId, 'storage', () => {
        if (!listeners.includes(l)) return;
        try {
          if (l.area === '*') l.fn(clone(changes), areaName);
          else l.fn(clone(changes));
        } catch (err) {
          errors.push(err);
          clock.reportError(ctxId, 'storage-listener', err);
        }
      });
    }
  }

  // delayEvents(ctxId, Infinity) means the context never hears these events.
  function afterDelay(ctxId, run) {
    clock.later(run, delays.get(ctxId) || 0);
  }

  function emit(areaName, changes) {
    const ctxIds = [];
    for (const l of listeners) {
      if (matches(l, areaName) && !ctxIds.includes(l.ctxId)) ctxIds.push(l.ctxId);
    }
    for (const ctxId of ctxIds) {
      if ((drops.get(ctxId) || 0) > 0) {
        drops.set(ctxId, drops.get(ctxId) - 1);
        continue;
      }
      const run = () => deliverBatch(ctxId, areaName, changes);
      const reorder = reorders.get(ctxId);
      if (reorder) {
        reorder.buffer.push(run);
        reorder.remaining -= 1;
        if (reorder.remaining <= 0) {
          reorders.delete(ctxId);
          for (const queued of reorder.buffer.reverse()) afterDelay(ctxId, queued);
        }
        continue;
      }
      afterDelay(ctxId, run);
    }
  }

  return {
    errors,
    emit,
    add(ctxId, area, fn) {
      if (!listeners.some((l) => l.ctxId === ctxId && l.area === area && l.fn === fn)) {
        listeners.push({ ctxId, area, fn });
      }
    },
    remove(ctxId, area, fn) {
      const i = listeners.findIndex((l) => l.ctxId === ctxId && l.area === area && l.fn === fn);
      if (i >= 0) listeners.splice(i, 1);
    },
    has(ctxId, area, fn) {
      return listeners.some((l) => l.ctxId === ctxId && l.area === area && l.fn === fn);
    },
    dropEvents(ctxId, n) { drops.set(ctxId, n); },
    delayEvents(ctxId, ms) { delays.set(ctxId, ms); },
    // The next `count` event batches for this context are held back, then delivered in reverse order.
    // A held batch stays held until `count` batches arrived; releaseReordered() delivers what is
    // buffered now (reversed), so a test that produced fewer batches does not drop them silently.
    reorderEvents(ctxId, count) { reorders.set(ctxId, { remaining: count, buffer: [] }); },
    releaseReordered(ctxId) {
      const ids = ctxId === undefined ? [...reorders.keys()] : [ctxId];
      for (const id of ids) {
        const reorder = reorders.get(id);
        if (!reorder) continue;
        reorders.delete(id);
        for (const queued of reorder.buffer.reverse()) afterDelay(id, queued);
      }
    },
    pendingReordered: (ctxId) => (reorders.get(ctxId)?.buffer.length ?? 0),
  };
}

function keysOf(op, arg) {
  if (op === 'set') return Object.keys(arg || {});
  if (arg == null) return [];
  if (typeof arg === 'string') return [arg];
  if (Array.isArray(arg)) return [...arg];
  return Object.keys(arg);
}

// One storage area (local or session): data, write log, fault injection, event emission.
function createBackend({ areaName, clock, hub, writes, sameValueEvents }) {
  const data = {};
  const faults = [];
  let failWritesLeft = 0;

  function takeFault(op, keys) {
    const i = faults.findIndex((f) => f.op === op
      && (!f.keys || f.keys.some((k) => keys.includes(k))));
    return i < 0 ? null : faults.splice(i, 1)[0];
  }

  function read(arg) {
    const result = {};
    if (arg == null) {
      for (const k of Object.keys(data)) result[k] = clone(data[k]);
    } else if (typeof arg === 'string' || Array.isArray(arg)) {
      for (const k of [].concat(arg)) if (k in data) result[k] = clone(data[k]);
    } else {
      for (const k of Object.keys(arg)) result[k] = k in data ? clone(data[k]) : clone(arg[k]);
    }
    return result;
  }

  // Atomic apply: all keys change at the same instant, one event for the whole batch.
  // With { emit: false } the caller announces the returned changes itself (eventMs).
  function apply(op, arg, onlyKeys, { emit = true } = {}) {
    if (op === 'get') return read(arg);
    const changes = {};
    if (op === 'set') {
      for (const key of Object.keys(arg)) {
        if (onlyKeys && !onlyKeys.includes(key)) continue;
        const oldValue = key in data ? data[key] : undefined;
        const newValue = arg[key];
        data[key] = newValue;
        if (sameValueEvents === 'chrome' && sameJson(oldValue, newValue)) continue;
        changes[key] = { oldValue: clone(oldValue), newValue: clone(newValue) };
      }
    } else {
      for (const key of [].concat(arg)) {
        if (!(key in data)) continue;
        changes[key] = { oldValue: clone(data[key]) };
        delete data[key];
      }
    }
    if (!emit) return changes;
    if (Object.keys(changes).length) hub.emit(areaName, changes);
    return undefined;
  }

  // Page-visible settlement goes through clock.deliver ('storage-resolve'); it is queued after the
  // events the commit just queued, hence "event first" by default (T4).
  const resolveIn = (ctxId, value) => clock.settleNow(ctxId, 'storage-resolve', { value });
  const rejectIn = (ctxId, error) => clock.settleNow(ctxId, 'storage-resolve', { error, rejected: true });
  const never = () => new Promise(() => {});

  function delayed(ctxId, op, arg, fault) {
    const commitMs = fault.commitMs ?? 0;
    const eventMs = op === 'get' ? 0 : (fault.eventMs ?? 0);
    // Neither a read nor a write can resolve before the moment it reads / commits.
    const settleMs = Math.max(fault.settleMs ?? commitMs, commitMs);
    let result;
    let settle = null; // resolves the page promise once both commit and settle time are reached
    let committed = false;
    let settleDue = false;
    const trySettle = () => { if (committed && settleDue && settle) settle(); };
    const commit = () => {
      if (op === 'get' || eventMs === 0) {
        result = apply(op, arg);
      } else {
        const changes = apply(op, arg, undefined, { emit: false });
        if (Object.keys(changes).length) clock.later(() => hub.emit(areaName, changes), eventMs);
      }
      committed = true;
      trySettle();
    };
    clock.later(commit, commitMs);
    return new Promise((resolve) => {
      settle = () => { settle = null; resolve(clock.settleNow(ctxId, 'storage-resolve', { value: result })); };
      clock.later(() => { settleDue = true; trySettle(); }, settleMs);
      trySettle();
    });
  }

  function hung(ctxId, op, arg, fault) {
    let committed = false;
    let settled = false;
    let settleWith = null;
    const promise = new Promise((resolve) => { settleWith = resolve; });
    const handle = {
      // Lands the write now (events fire), the promise stays pending: R-LOCK8 "the hung write lands later".
      commit() {
        if (committed || op === 'get') return;
        committed = true;
        apply(op, arg);
      },
      // Settles the page promise (a write commits first: it cannot resolve uncommitted).
      resolve() {
        if (settled) return;
        handle.commit();
        settled = true;
        settleWith(resolveIn(ctxId, op === 'get' ? read(arg) : undefined));
      },
      reject(error = new Error(`storage.${areaName}.${op}: injected failure after hang`)) {
        if (settled) return;
        settled = true;
        settleWith(rejectIn(ctxId, error));
      },
      get committed() { return committed; },
    };
    fault.handle.attach(handle);
    if (fault.commit) handle.commit();
    return promise;
  }

  function call(ctxId, op, rawArg) {
    // A dead context runs no code; a call reaching here from a zombie chain does nothing.
    if (clock.isDiscarded(ctxId)) return never();
    const arg = op === 'set' ? clone(rawArg || {}) : rawArg;
    const keys = keysOf(op, arg);
    if (op !== 'get') writes.push({ ctxId, area: areaName, op, keys, file: callerFile() });

    if (op !== 'get' && failWritesLeft > 0) {
      failWritesLeft -= 1;
      return rejectIn(ctxId, new Error(`storage.${areaName}.${op}: injected write failure`));
    }
    const fault = takeFault(op, keys);
    if (!fault) return resolveIn(ctxId, apply(op, arg));
    switch (fault.type) {
      case 'fail':
        return rejectIn(ctxId, fault.error);
      case 'hang':
        return hung(ctxId, op, arg, fault);
      case 'delay':
        return delayed(ctxId, op, arg, fault);
      case 'partial':
        apply(op, arg, fault.keys);
        return fault.error === null ? resolveIn(ctxId, undefined) : rejectIn(ctxId, fault.error);
      default:
        throw new Error(`sharedStorage: unknown fault ${fault.type}`);
    }
  }

  const apiCache = new Map();
  function api(ctxId) {
    if (!apiCache.has(ctxId)) {
      apiCache.set(ctxId, {
        get: (keys) => call(ctxId, 'get', keys),
        set: (items) => call(ctxId, 'set', items),
        remove: (keys) => call(ctxId, 'remove', keys),
        onChanged: {
          addListener: (fn) => hub.add(ctxId, areaName, fn),
          removeListener: (fn) => hub.remove(ctxId, areaName, fn),
          hasListener: (fn) => hub.has(ctxId, areaName, fn),
        },
      });
    }
    return apiCache.get(ctxId);
  }

  return {
    api,
    dump: () => clone(data),
    seed(obj) { for (const k of Object.keys(obj)) data[k] = clone(obj[k]); },
    clear() { for (const k of Object.keys(data)) delete data[k]; },
    addFault: (fault) => faults.push(fault),
    failWrites(n) { failWritesLeft = n; },
  };
}

// storage.session double: survives background restarts (content lives outside any context),
// cleared by restartBrowser(). Writes are announced on storage.onChanged with areaName 'session'.
export function createSessionStorage({
  clock, hub = createHub({ clock }), writes = [], sameValueEvents = 'chrome',
} = {}) {
  const backend = createBackend({ areaName: 'session', clock, hub, writes, sameValueEvents });
  return {
    api: (ctxId) => backend.api(ctxId),
    dump: () => backend.dump(),
    seed: (obj) => backend.seed(obj),
    restartBrowser: () => backend.clear(),
    failWrites: (n = Infinity) => backend.failWrites(n),
    // One-shot faults, as on the local area: the next `op` call rejects / is delayed (T4 recipes).
    failNext: (op, error) => backend.addFault({
      type: 'fail', op, error: error ?? new Error(`storage.session.${op}: injected failure`),
    }),
    delayNext: (op, { commitMs = 0, settleMs, eventMs = 0 } = {}) => backend.addFault({
      type: 'delay', op, commitMs, settleMs, eventMs,
    }),
    writes,
  };
}

export function createSharedStorage({ clock, sameValueEvents = 'chrome' } = {}) {
  if (!clock) throw new Error('createSharedStorage: clock is required');
  if (sameValueEvents !== 'chrome' && sameValueEvents !== 'firefox') {
    throw new Error(`createSharedStorage: unknown sameValueEvents "${sameValueEvents}"`);
  }
  const hub = createHub({ clock });
  const writes = [];
  const local = createBackend({ areaName: 'local', clock, hub, writes, sameValueEvents });
  const session = createSessionStorage({ clock, hub, writes, sameValueEvents });

  const ctxApis = new Map();
  function api(ctxId) {
    if (!ctxApis.has(ctxId)) {
      ctxApis.set(ctxId, {
        local: local.api(ctxId),
        session: session.api(ctxId),
        onChanged: {
          addListener: (fn) => hub.add(ctxId, '*', fn),
          removeListener: (fn) => hub.remove(ctxId, '*', fn),
          hasListener: (fn) => hub.has(ctxId, '*', fn),
        },
      });
    }
    return ctxApis.get(ctxId);
  }

  const failure = (op, error, { keys } = {}) => local.addFault({
    type: 'fail', op, keys, error: error ?? new Error(`storage.local.${op}: injected failure`),
  });

  return {
    api,
    dump: () => local.dump(),
    seed: (obj) => local.seed(obj),
    writes, // { ctxId, area, op, keys, file } for local and session writes alike
    session,
    listenerErrors: hub.errors, // exceptions thrown by page listeners (the double does not rethrow them)

    failNext: failure,
    // The call never settles on its own. With { commit: true } the write lands at once (a timeout
    // after the fact). Returns a handle: commit() lands the write later (R-LOCK8), resolve() /
    // reject(err) settle the call; before the call is made the handle methods are queued.
    hangNext: (op, { commit = false } = {}) => {
      const handle = createLateHandle();
      local.addFault({ type: 'hang', op, commit, handle });
      return handle.api;
    },
    // Commits at +commitMs, delivers events at +commitMs+eventMs (writes), resolves at
    // +max(settleMs, commitMs); fake-clock time; Infinity = never. See the T4 recipes above.
    delayNext: (op, { commitMs = 0, settleMs, eventMs = 0 } = {}) => local.addFault({
      type: 'delay', op, commitMs, settleMs, eventMs,
    }),
    // The next multi-key set applies only `keys`, then rejects (pass { error: null } to resolve instead).
    partialNext: (keys, { error = new Error('storage.local.set: partial write') } = {}) => local.addFault({
      type: 'partial', op: 'set', keys, error,
    }),
    dropEvents: (ctxId, n) => hub.dropEvents(ctxId, n),
    delayEvents: (ctxId, ms) => hub.delayEvents(ctxId, ms),
    reorderEvents: (ctxId, count = 2) => hub.reorderEvents(ctxId, count),
    releaseReordered: (ctxId) => hub.releaseReordered(ctxId),
    pendingReordered: (ctxId) => hub.pendingReordered(ctxId),
  };
}

// hangNext() returns before the hung call exists: actions taken earlier are replayed when it attaches.
function createLateHandle() {
  let target = null;
  const queued = [];
  const act = (name) => (...args) => {
    if (target) target[name](...args);
    else queued.push([name, args]);
  };
  return {
    api: {
      commit: act('commit'),
      resolve: act('resolve'),
      reject: act('reject'),
      get attached() { return target !== null; },
      get committed() { return target ? target.committed : false; },
    },
    attach(h) {
      target = h;
      for (const [name, args] of queued.splice(0)) h[name](...args);
    },
  };
}
