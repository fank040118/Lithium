import path from 'node:path';
import { fileURLToPath } from 'node:url';

// One chrome.storage backend shared by every simulated context (spec §10.1, §13 T2-T4):
//  - a multi-key set commits atomically and produces one event carrying every changed key (T3);
//  - the event reaches every context's listeners, the writer included, with the oldValue at commit time (T2);
//  - Chrome mode drops same-value keys from events, Firefox mode keeps them (T2);
//  - event delivery vs. promise resolution order is not guaranteed (T4): by default the event goes first.
// Callbacks are handed to contexts only through clock.deliver so a frozen page holds them.

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

// Captured at load so vi.useFakeTimers() in a test cannot stall promise settlement.
const realSetImmediate = typeof setImmediate === 'function'
  ? setImmediate
  : (fn) => setTimeout(fn, 0);

function clone(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

function sameJson(a, b) {
  return a !== undefined && JSON.stringify(a) === JSON.stringify(b);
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
        }
      });
    }
  }

  function afterDelay(ctxId, run) {
    const ms = delays.get(ctxId) || 0;
    if (ms > 0) clock.setTimeout(run, ms);
    else run();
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
    reorderEvents(ctxId, count) { reorders.set(ctxId, { remaining: count, buffer: [] }); },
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
  function apply(op, arg, onlyKeys) {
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
    if (Object.keys(changes).length) hub.emit(areaName, changes);
    return undefined;
  }

  function settleAfterEvents(resolve, value) {
    realSetImmediate(async () => {
      await clock.drainDeliveries();
      resolve(value);
    });
  }

  function call(ctxId, op, rawArg) {
    const arg = op === 'set' ? clone(rawArg || {}) : rawArg;
    const keys = keysOf(op, arg);
    if (op !== 'get') writes.push({ ctxId, area: areaName, op, keys, file: callerFile() });

    if (op !== 'get' && failWritesLeft > 0) {
      failWritesLeft -= 1;
      return clock.track(new Promise((_, reject) => settleAfterEvents(
        reject, new Error(`storage.${areaName}.${op}: injected write failure`),
      )));
    }
    const fault = takeFault(op, keys);
    if (!fault) {
      const result = apply(op, arg);
      return clock.track(new Promise((resolve) => settleAfterEvents(resolve, result)));
    }
    switch (fault.type) {
      case 'fail':
        // Tracked like a normal call: the page's catch path (and what it does next) is part of the chain.
        return clock.track(new Promise((_, reject) => settleAfterEvents(reject, fault.error)));
      case 'hang':
        if (fault.commit) apply(op, arg);
        return new Promise(() => {});
      case 'delay': {
        let result;
        const commitMs = fault.commitMs || 0;
        // A read cannot resolve before the moment it reads.
        const settleMs = op === 'get'
          ? Math.max(fault.settleMs ?? commitMs, commitMs)
          : (fault.settleMs ?? commitMs);
        const commit = () => { result = apply(op, arg); };
        if (commitMs > 0) clock.setTimeout(commit, commitMs);
        else commit();
        return new Promise((resolve) => clock.setTimeout(() => resolve(result), settleMs));
      }
      case 'partial':
        apply(op, arg, fault.keys);
        return clock.track(new Promise((resolve, reject) => settleAfterEvents(
          fault.error === null ? resolve : () => reject(fault.error),
          undefined,
        )));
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
    // The call never settles. With { commit: true } the write still lands (a timeout after the fact).
    hangNext: (op, { commit = false } = {}) => local.addFault({ type: 'hang', op, commit }),
    // Applies at +commitMs (events fire then), resolves at +settleMs (default = commitMs); fake-clock time.
    delayNext: (op, { commitMs = 0, settleMs } = {}) => local.addFault({
      type: 'delay', op, commitMs, settleMs,
    }),
    // The next multi-key set applies only `keys`, then rejects (pass { error: null } to resolve instead).
    partialNext: (keys, { error = new Error('storage.local.set: partial write') } = {}) => local.addFault({
      type: 'partial', op: 'set', keys, error,
    }),
    dropEvents: (ctxId, n) => hub.dropEvents(ctxId, n),
    delayEvents: (ctxId, ms) => hub.delayEvents(ctxId, ms),
    reorderEvents: (ctxId, count = 2) => hub.reorderEvents(ctxId, count),
  };
}
