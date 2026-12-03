import vm from 'node:vm';

// Deterministic clock shared by every simulated extension context (pages + background).
// Imitates spec §10.1: a frozen page does not run any task while its clock keeps moving,
// and backlogged callbacks are delivered on thaw in a caller-chosen order.
//
// Delivery labels used by the doubles (pass them to thaw({ order })):
//   'timer'           a page/background timer run
//   'storage'         a chrome.storage onChanged batch
//   'storage-resolve' settlement of a chrome.storage get/set/remove promise
//   'fetch-resolve'   settlement of fetch() and of Response.json()/text()
//   'crypto-resolve'  settlement of a crypto.subtle promise
//   'port-connect' / 'port-message' / 'port-disconnect'  runtime port events
//
// Delays: clock.setTimeout(fn, Infinity) throws: a double that wants "never" must not schedule at all
// (see later()). Page-facing timers installed by installInto() follow browsers instead: a non-finite,
// negative or > 2^31-1 delay runs as 0.
//
// Errors: every exception thrown by a delivered callback is caught and recorded in clock.errors
// ({ ctxId, source, error }) so one throwing listener cannot hang a write or abort the drain loop.

// Captured at load so vi.useFakeTimers() in a test cannot break microtask draining.
const realSetImmediate = typeof setImmediate === 'function'
  ? setImmediate
  : (fn) => setTimeout(fn, 0);

// Lets every pending promise continuation run (a "task boundary").
function drainMicrotasks() {
  return new Promise((resolve) => realSetImmediate(resolve));
}

const MAX_FLUSH_STEPS = 10000;
const MAX_QUIESCE_STEPS = 100000;
const MAX_BROWSER_DELAY = 2147483647;

// Browser timer delay rules (HTML: ToNumber, then a 32-bit signed long; out of range runs at once).
export function browserDelay(ms) {
  const n = Number(ms);
  if (!Number.isFinite(n) || n <= 0 || n > MAX_BROWSER_DELAY) return 0;
  return n;
}


export function createFakeClock({
  wallStart = Date.parse('2026-01-01T00:00:00Z'),
  monoStart = 1000,
} = {}) {
  let wall = wallStart;
  let mono = monoStart;
  let seq = 0;
  let nextTimerId = 1;

  const timers = new Map(); // id -> { id, due, seq, fn, ctxId, interval }
  const ready = []; // deliveries waiting for the next drain: { ctxId, label, fn, seq }
  const frozen = new Set();
  const held = new Map(); // ctxId -> [{ label, fn, seq, timerId? }]
  const discarded = new Set(); // dead contexts: nothing is ever delivered to them again
  const errors = []; // { ctxId, source, error }
  let inflight = 0; // tracked promises (e.g. storage calls) that have not settled yet
  let pumpScheduled = false;

  function advanceTo(target) {
    if (target > mono) {
      wall += target - mono;
      mono = target;
    }
  }

  function toDelay(ms) {
    if (ms === undefined) return 0;
    const n = Number(ms);
    if (n === Infinity) {
      throw new Error('fakeClock: an infinite delay is "never"; do not schedule it (use later())');
    }
    return Number.isFinite(n) && n > 0 ? n : 0;
  }

  function reportError(ctxId, source, error) {
    errors.push({ ctxId, source, error });
  }

  // Runs a delivered callback; an exception is recorded, never propagated into the drain loop.
  function runItem(item) {
    try {
      item.fn();
    } catch (err) {
      reportError(item.ctxId, item.label, err);
    }
  }

  function hold(ctxId, item) {
    if (!held.has(ctxId)) held.set(ctxId, []);
    held.get(ctxId).push(item);
  }

  function addTimer(fn, ms, ctxId, interval) {
    const delay = toDelay(ms);
    const id = nextTimerId++;
    if (ctxId !== undefined && discarded.has(ctxId)) return id; // a dead context schedules nothing
    timers.set(id, {
      id,
      due: mono + (interval ? Math.max(delay, 1) : delay),
      seq: seq++,
      fn,
      ctxId,
      interval: interval ? Math.max(delay, 1) : 0,
    });
    return id;
  }

  function nextTimer() {
    let best = null;
    for (const t of timers.values()) {
      if (!best || t.due < best.due || (t.due === best.due && t.seq < best.seq)) best = t;
    }
    return best;
  }

  // Drops a timer's backlogged run wherever it waits: held on a frozen context, or already
  // re-queued by thaw() and waiting in the ready queue (cleared from a callback of the same drain).
  function dropQueuedTimer(id) {
    for (const [ctxId, queue] of held) {
      const kept = queue.filter((h) => h.timerId !== id);
      if (kept.length) held.set(ctxId, kept);
      else held.delete(ctxId);
    }
    for (let i = ready.length - 1; i >= 0; i -= 1) {
      if (ready[i].timerId === id) ready.splice(i, 1);
    }
  }

  // Runs queued deliveries until none are left AND no tracked promise is in flight, so page code
  // chained on those promises (get -> get -> set -> get) has fully run when this returns.
  async function quiesce() {
    for (let steps = 0; ; steps += 1) {
      if (steps > MAX_QUIESCE_STEPS) {
        throw new Error(`fakeClock: not quiescent after ${MAX_QUIESCE_STEPS} steps `
          + `(${inflight} tracked promise(s) never settle, or deliveries keep re-queueing)`);
      }
      await drainReady();
      if (inflight > 0) {
        await drainMicrotasks();
        continue;
      }
      if (!ready.length) return;
    }
  }

  async function drainReady() {
    while (ready.length) {
      const item = ready.shift();
      if (item.ctxId !== undefined && discarded.has(item.ctxId)) continue;
      if (item.ctxId !== undefined && frozen.has(item.ctxId)) {
        hold(item.ctxId, item);
        continue;
      }
      runItem(item);
      await drainMicrotasks();
    }
  }

  // Lets deliveries made outside advance()/flush() (a promise settlement) run on their own, the way a
  // test that simply awaits storage.get() expects; one real-I/O hop later, like a browser task.
  function pump() {
    if (pumpScheduled) return;
    pumpScheduled = true;
    realSetImmediate(() => {
      pumpScheduled = false;
      drainReady();
    });
  }

  async function runTimer(t) {
    if (!timers.has(t.id)) return;
    if (t.interval) {
      // A late interval (system sleep) fires once, not once per missed period.
      t.due = t.due < mono ? mono + t.interval : t.due + t.interval;
      t.seq = seq++;
    } else {
      timers.delete(t.id);
    }
    if (t.ctxId !== undefined && discarded.has(t.ctxId)) return;
    if (t.ctxId !== undefined && frozen.has(t.ctxId)) {
      const queue = held.get(t.ctxId) || [];
      // A frozen interval keeps at most one backlogged run, like a throttled page.
      if (!(t.interval && queue.some((h) => h.timerId === t.id))) {
        hold(t.ctxId, { label: 'timer', fn: t.fn, seq: seq++, timerId: t.id });
      }
      return;
    }
    runItem({ ctxId: t.ctxId, label: 'timer', fn: t.fn });
    await drainMicrotasks();
  }

  const clock = {
    now: () => mono,
    wall: () => wall,

    setTimeout: (fn, ms, ctxId) => addTimer(fn, ms, ctxId, false),
    setInterval: (fn, ms, ctxId) => addTimer(fn, ms, ctxId, true),
    // A cleared timer never fires, even if its run is already backlogged on a frozen context or
    // re-queued by a thaw that is still draining.
    clearTimeout: (id) => { timers.delete(id); dropQueuedTimer(id); },
    clearInterval: (id) => { timers.delete(id); dropQueuedTimer(id); },

    // The only way a double hands a callback to a context. Frozen contexts keep it by label;
    // a discarded context never gets it.
    deliver(ctxId, label, fn) {
      if (ctxId !== undefined && discarded.has(ctxId)) return;
      const item = { ctxId, label, fn, seq: seq++ };
      if (ctxId !== undefined && frozen.has(ctxId)) hold(ctxId, item);
      else ready.push(item);
    },

    // Registers backend-side work (a request being processed, a body being read) as in flight:
    // flush()/advance() do not return until it has settled, plus one real-I/O hop so the code
    // awaiting it has taken its next step (and tracked or queued the next call).
    track(promise) {
      inflight += 1;
      const done = () => { inflight -= 1; };
      Promise.resolve(promise).then(drainMicrotasks, drainMicrotasks).then(done);
      return promise;
    },

    // Page-visible settlement (spec §10.1): returns a promise for `ctxId` that settles like
    // `backend` does, but only through deliver(ctxId, label): a frozen context runs no continuation
    // until thaw (whose `order` can place it), a discarded one never. settle() itself does not
    // track: whoever owns the backend work tracks it (clock.track), so quiesce() waits for the
    // backend but never for a frozen context, and a deliberately hung request is never waited on.
    // The delivery is queued in the same microtask checkpoint the backend settles in, i.e. before
    // track()'s hop releases it, so flush() cannot return in between.
    settle(ctxId, label, backend) {
      return new Promise((resolve, reject) => {
        const hand = (fn) => {
          clock.deliver(ctxId, label, fn);
          pump();
        };
        Promise.resolve(backend).then(
          (value) => hand(() => resolve(value)),
          (error) => hand(() => reject(error)),
        );
      });
    },

    // Same as settle() for an outcome already known now (a storage call that applied synchronously).
    settleNow(ctxId, label, { value, error, rejected = false } = {}) {
      return new Promise((resolve, reject) => {
        clock.deliver(ctxId, label, () => (rejected ? reject(error) : resolve(value)));
        pump();
      });
    },

    // Schedules fn after ms for a double's own bookkeeping; Infinity means never (returns null).
    later(fn, ms) {
      if (Number(ms) === Infinity) return null;
      const delay = toDelay(ms);
      if (delay === 0) { fn(); return null; }
      return clock.setTimeout(fn, delay);
    },

    // A context died (closed page, terminated service worker): its queued and backlogged callbacks
    // are dropped, its timers cancelled, and every later delivery or timer for it is a no-op, so
    // an await chain that was in flight never resumes.
    discard(ctxId) {
      discarded.add(ctxId);
      frozen.delete(ctxId);
      held.delete(ctxId);
      for (let i = ready.length - 1; i >= 0; i -= 1) {
        if (ready[i].ctxId === ctxId) ready.splice(i, 1);
      }
      for (const [id, t] of timers) if (t.ctxId === ctxId) timers.delete(id);
    },
    isDiscarded: (ctxId) => discarded.has(ctxId),

    // Exceptions caught from delivered callbacks and timers, plus any a double reports itself.
    errors,
    reportError,

    // Runs queued deliveries only (no timers, no time movement).
    drainDeliveries: () => drainReady(),

    async advance(ms) {
      if (!(ms >= 0)) throw new Error('fakeClock.advance: ms must be >= 0');
      const target = mono + ms;
      await quiesce();
      for (;;) {
        const t = nextTimer();
        if (!t || t.due > target) break;
        advanceTo(t.due);
        await runTimer(t);
        await quiesce();
      }
      advanceTo(target);
      await quiesce();
    },

    // Runs everything already due (timers with due <= now, queued deliveries) until quiescent.
    async flush() {
      let steps = 0;
      for (;;) {
        await quiesce();
        const t = nextTimer();
        if (!t || t.due > mono) break;
        if (++steps > MAX_FLUSH_STEPS) throw new Error('fakeClock.flush: not quiescent (runaway timers?)');
        await runTimer(t);
      }
    },

    freeze(ctxId) { frozen.add(ctxId); },

    // Backlog goes out ordered by position of its label in `order` (labels not listed come last),
    // then FIFO. Returns a promise that settles once the backlog has run.
    thaw(ctxId, { order = [] } = {}) {
      frozen.delete(ctxId);
      const backlog = held.get(ctxId) || [];
      held.delete(ctxId);
      // Deliveries queued for this ctx but not yet drained belong to the backlog too.
      for (let i = ready.length - 1; i >= 0; i -= 1) {
        if (ready[i].ctxId === ctxId) backlog.push(ready.splice(i, 1)[0]);
      }
      const rank = (item) => {
        const i = order.indexOf(item.label);
        return i < 0 ? order.length : i;
      };
      backlog.sort((a, b) => rank(a) - rank(b) || a.seq - b.seq);
      for (const item of backlog) {
        ready.push({ ctxId, label: item.label, fn: item.fn, seq: item.seq, timerId: item.timerId });
      }
      return drainReady();
    },

    isFrozen: (ctxId) => frozen.has(ctxId),
    heldLabels: (ctxId) => (held.get(ctxId) || []).map((h) => h.label),

    // System sleep: wall time always moves; monotonic time only when the platform counts sleep.
    suspendSystem(ms, { monoAdvances = false } = {}) {
      wall += ms;
      if (monoAdvances) mono += ms;
    },

    jumpWall(ms) { wall += ms; },

    // Overrides time sources on a window / vm context; page code calling bare setTimeout is bound to ctxId.
    installInto(globalObj, ctxId) {
      let RealDate = globalObj.Date;
      if (!RealDate && vm.isContext(globalObj)) RealDate = vm.runInContext('Date', globalObj);
      if (!RealDate) RealDate = Date;

      function FakeDate(...args) {
        if (!new.target) return new RealDate(wall).toString();
        if (args.length === 0) return new RealDate(wall);
        return new RealDate(...args);
      }
      Object.setPrototypeOf(FakeDate, RealDate);
      FakeDate.prototype = RealDate.prototype;
      FakeDate.now = () => wall;
      globalObj.Date = FakeDate;

      if (!globalObj.performance) {
        Object.defineProperty(globalObj, 'performance', {
          value: {}, configurable: true, writable: true,
        });
      }
      Object.defineProperty(globalObj.performance, 'now', {
        value: () => mono, configurable: true, writable: true,
      });

      globalObj.setTimeout = (fn, ms, ...args) => clock.setTimeout(() => fn(...args), browserDelay(ms), ctxId);
      globalObj.setInterval = (fn, ms, ...args) => clock.setInterval(() => fn(...args), browserDelay(ms), ctxId);
      globalObj.clearTimeout = (id) => clock.clearTimeout(id);
      globalObj.clearInterval = (id) => clock.clearInterval(id);
    },
  };

  return clock;
}
