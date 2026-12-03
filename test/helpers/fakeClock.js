import vm from 'node:vm';

// Deterministic clock shared by every simulated extension context (pages + background).
// Imitates spec §10.1: a frozen page does not run any task while its clock keeps moving,
// and backlogged callbacks are delivered on thaw in a caller-chosen order.

// Captured at load so vi.useFakeTimers() in a test cannot break microtask draining.
const realSetImmediate = typeof setImmediate === 'function'
  ? setImmediate
  : (fn) => setTimeout(fn, 0);

// Lets every pending promise continuation run (a "task boundary").
function drainMicrotasks() {
  return new Promise((resolve) => realSetImmediate(resolve));
}

const MAX_FLUSH_STEPS = 10000;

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
  let inflight = 0; // tracked promises (e.g. storage calls) that have not settled yet

  function advanceTo(target) {
    if (target > mono) {
      wall += target - mono;
      mono = target;
    }
  }

  function toDelay(ms) {
    const n = Number(ms);
    return Number.isFinite(n) && n > 0 ? n : 0;
  }

  function hold(ctxId, item) {
    if (!held.has(ctxId)) held.set(ctxId, []);
    held.get(ctxId).push(item);
  }

  function addTimer(fn, ms, ctxId, interval) {
    const delay = toDelay(ms);
    const id = nextTimerId++;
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

  function dropHeldTimer(id) {
    for (const [ctxId, queue] of held) {
      const kept = queue.filter((h) => h.timerId !== id);
      if (kept.length) held.set(ctxId, kept);
      else held.delete(ctxId);
    }
  }

  // Runs queued deliveries until none are left AND no tracked promise is in flight, so page code
  // chained on those promises (get -> get -> set -> get) has fully run when this returns.
  async function quiesce() {
    for (;;) {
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
      if (item.ctxId !== undefined && frozen.has(item.ctxId)) {
        hold(item.ctxId, item);
        continue;
      }
      item.fn();
      await drainMicrotasks();
    }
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
    if (t.ctxId !== undefined && frozen.has(t.ctxId)) {
      const queue = held.get(t.ctxId) || [];
      // A frozen interval keeps at most one backlogged run, like a throttled page.
      if (!(t.interval && queue.some((h) => h.timerId === t.id))) {
        hold(t.ctxId, { label: 'timer', fn: t.fn, seq: seq++, timerId: t.id });
      }
      return;
    }
    t.fn();
    await drainMicrotasks();
  }

  const clock = {
    now: () => mono,
    wall: () => wall,

    setTimeout: (fn, ms, ctxId) => addTimer(fn, ms, ctxId, false),
    setInterval: (fn, ms, ctxId) => addTimer(fn, ms, ctxId, true),
    // A cleared timer never fires, even if its run is already backlogged on a frozen context.
    clearTimeout: (id) => { timers.delete(id); dropHeldTimer(id); },
    clearInterval: (id) => { timers.delete(id); dropHeldTimer(id); },

    // The only way a double hands a callback to a context. Frozen contexts keep it by label.
    deliver(ctxId, label, fn) {
      const item = { ctxId, label, fn, seq: seq++ };
      if (ctxId !== undefined && frozen.has(ctxId)) hold(ctxId, item);
      else ready.push(item);
    },

    // Registers a promise (a storage call, a port reply) as in-flight work: flush()/advance()
    // do not return until it has settled and the code chained on it has run.
    track(promise) {
      inflight += 1;
      const done = () => { inflight -= 1; };
      Promise.resolve(promise).then(done, done);
      return promise;
    },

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
      for (const item of backlog) ready.push({ ctxId, label: item.label, fn: item.fn, seq: item.seq });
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

      globalObj.setTimeout = (fn, ms, ...args) => clock.setTimeout(() => fn(...args), ms, ctxId);
      globalObj.setInterval = (fn, ms, ...args) => clock.setInterval(() => fn(...args), ms, ctxId);
      globalObj.clearTimeout = (id) => clock.clearTimeout(id);
      globalObj.clearInterval = (id) => clock.clearInterval(id);
    },
  };

  return clock;
}
