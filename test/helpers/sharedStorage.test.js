import { describe, it, expect } from 'vitest';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { createFakeClock } from './fakeClock.js';
import { createSharedStorage, createSessionStorage } from './sharedStorage.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

function setup(opts = {}) {
  const clock = createFakeClock();
  const storage = createSharedStorage({ clock, ...opts });
  return { clock, storage };
}

function listen(storage, ctxId) {
  const events = [];
  storage.api(ctxId).local.onChanged.addListener((changes) => events.push(changes));
  return events;
}

describe('createSharedStorage basics', () => {
  it('get supports null, string, array and defaults objects and returns JSON clones', async () => {
    const { storage } = setup();
    const a = storage.api('a').local;
    await a.set({ x: { n: 1 }, y: 2 });
    expect(await a.get(null)).toEqual({ x: { n: 1 }, y: 2 });
    expect(await a.get('y')).toEqual({ y: 2 });
    expect(await a.get(['x', 'missing'])).toEqual({ x: { n: 1 } });
    expect(await a.get({ y: 0, z: 9 })).toEqual({ y: 2, z: 9 });
    const got = await a.get('x');
    got.x.n = 99;
    expect((await a.get('x')).x.n).toBe(1);
    const src = { k: { v: 1 } };
    await a.set(src);
    src.k.v = 2;
    expect(storage.dump()).toEqual({ x: { n: 1 }, y: 2, k: { v: 1 } });
  });

  it('seed fills without events and remove emits oldValue only', async () => {
    const { storage } = setup();
    const events = listen(storage, 'b');
    storage.seed({ a: 1, b: 2 });
    await storage.api('a').local.get(null);
    expect(events).toEqual([]);
    await storage.api('a').local.remove(['a', 'nope']);
    expect(storage.dump()).toEqual({ b: 2 });
    expect(events).toEqual([{ a: { oldValue: 1 } }]);
  });

  it('shares one dataset between contexts', async () => {
    const { storage } = setup();
    await storage.api('p1').local.set({ k: 'v' });
    expect(await storage.api('p2').local.get('k')).toEqual({ k: 'v' });
  });
});

describe('events', () => {
  it('multi-key set commits atomically and emits one event', async () => {
    const { storage } = setup();
    storage.seed({ a: 1, b: 1 });
    const seenAtEvent = [];
    storage.api('other').local.onChanged.addListener(() => seenAtEvent.push(storage.dump()));
    const events = listen(storage, 'other');
    await storage.api('writer').local.set({ a: 2, b: 2, c: 3 });
    expect(events).toEqual([{
      a: { oldValue: 1, newValue: 2 },
      b: { oldValue: 1, newValue: 2 },
      c: { newValue: 3 },
    }]);
    expect(seenAtEvent).toEqual([{ a: 2, b: 2, c: 3 }]);
  });

  it('writer receives its own change event with oldValue at commit time', async () => {
    const { storage } = setup();
    storage.seed({ a: 1 });
    const own = listen(storage, 'w');
    const other = listen(storage, 'o');
    const area = storage.api('w').local;
    const p1 = area.set({ a: 2 });
    const p2 = area.set({ a: 3 });
    await Promise.all([p1, p2]);
    expect(own).toEqual([{ a: { oldValue: 1, newValue: 2 } }, { a: { oldValue: 2, newValue: 3 } }]);
    expect(other).toEqual(own);
  });

  it('delivers to storage.onChanged with areaName local', async () => {
    const { storage } = setup();
    const calls = [];
    storage.api('p').onChanged.addListener((changes, areaName) => calls.push([changes, areaName]));
    await storage.api('p').local.set({ a: 1 });
    expect(calls).toEqual([[{ a: { newValue: 1 } }, 'local']]);
  });

  it('removeListener stops delivery', async () => {
    const { storage } = setup();
    const events = [];
    const fn = (c) => events.push(c);
    const { onChanged } = storage.api('p').local;
    onChanged.addListener(fn);
    expect(onChanged.hasListener(fn)).toBe(true);
    onChanged.removeListener(fn);
    await storage.api('p').local.set({ a: 1 });
    expect(events).toEqual([]);
  });

  it('chrome mode suppresses same-value events, firefox mode emits them', async () => {
    for (const mode of ['chrome', 'firefox']) {
      const { storage } = setup({ sameValueEvents: mode });
      storage.seed({ a: { n: 1 }, b: 1 });
      const events = listen(storage, 'o');
      const area = storage.api('w').local;
      await area.set({ a: { n: 1 } }); // identical
      await area.set({ a: { n: 1 }, b: 2 }); // partially identical
      if (mode === 'chrome') {
        expect(events).toEqual([{ b: { oldValue: 1, newValue: 2 } }]);
      } else {
        expect(events).toEqual([
          { a: { oldValue: { n: 1 }, newValue: { n: 1 } } },
          { a: { oldValue: { n: 1 }, newValue: { n: 1 } }, b: { oldValue: 1, newValue: 2 } },
        ]);
      }
    }
  });

  it('delayNext lets event precede or follow resolve, the write always committed first (T4)', async () => {
    const { clock, storage } = setup();
    const order = [];
    storage.api('o').local.onChanged.addListener(() => order.push('event'));
    await storage.api('w').local.set({ a: 1 }).then(() => order.push('resolve'));
    expect(order).toEqual(['event', 'resolve']); // default: event first

    // Event before resolve: commit + event now, resolve at +50.
    order.length = 0;
    storage.delayNext('set', { settleMs: 50 });
    let seen;
    storage.api('w').local.set({ a: 2 }).then(async () => {
      order.push('resolve');
      seen = await storage.api('w').local.get('a');
    });
    await clock.flush();
    expect(order).toEqual(['event']);
    expect(storage.dump().a).toBe(2);
    await clock.advance(50);
    expect(order).toEqual(['event', 'resolve']);
    expect(seen).toEqual({ a: 2 });

    // Resolve before event: commit + resolve now, event at +50; a get after the resolve sees the write.
    order.length = 0;
    seen = undefined;
    storage.delayNext('set', { eventMs: 50 });
    storage.api('w').local.set({ a: 3 }).then(async () => {
      order.push('resolve');
      seen = await storage.api('w').local.get('a');
    });
    await clock.flush();
    expect(order).toEqual(['resolve']);
    expect(seen).toEqual({ a: 3 });
    await clock.advance(50);
    expect(order).toEqual(['resolve', 'event']);
  });

  it('delayNext clamps settleMs below commitMs for writes: never resolved before committed', async () => {
    const { clock, storage } = setup();
    const order = [];
    storage.api('o').local.onChanged.addListener(() => order.push('event'));
    storage.delayNext('set', { commitMs: 100, settleMs: 10 });
    let seen;
    storage.api('w').local.set({ a: 1 }).then(async () => {
      order.push('resolve');
      seen = await storage.api('w').local.get('a');
    });
    await clock.advance(20);
    expect(order).toEqual([]);
    expect(storage.dump()).toEqual({});
    await clock.advance(80);
    expect(order).toEqual(['event', 'resolve']);
    expect(seen).toEqual({ a: 1 });
  });

  it('delayNext eventMs with a slow commit: event at commit + eventMs, after the resolve', async () => {
    const { clock, storage } = setup();
    const order = [];
    storage.api('o').local.onChanged.addListener(() => order.push(`event@${clock.now()}`));
    storage.delayNext('set', { commitMs: 30, eventMs: 20 });
    storage.api('w').local.set({ a: 1 }).then(() => order.push(`resolve@${clock.now()}`));
    await clock.advance(100);
    expect(order).toEqual(['resolve@1030', 'event@1050']);
  });

  it('oldValue is captured at commit time, not at call time (delayNext proof)', async () => {
    const { clock, storage } = setup();
    const events = listen(storage, 'o');
    storage.delayNext('set', { commitMs: 100 });
    storage.api('w').local.set({ a: 'late' });
    await storage.api('x').local.set({ a: 'early' });
    await clock.advance(100);
    expect(events).toEqual([
      { a: { newValue: 'early' } },
      { a: { oldValue: 'early', newValue: 'late' } },
    ]);
  });

  it('delayNext with Infinity never commits / never settles', async () => {
    const { clock, storage } = setup();
    storage.delayNext('set', { commitMs: Infinity });
    let settled = false;
    storage.api('w').local.set({ a: 1 }).then(() => { settled = true; });
    await clock.advance(10 * 60 * 1000);
    expect(storage.dump()).toEqual({});
    expect(settled).toBe(false);

    storage.delayNext('set', { settleMs: Infinity });
    storage.api('w').local.set({ b: 1 }).then(() => { settled = true; });
    await clock.advance(10 * 60 * 1000);
    expect(storage.dump()).toEqual({ b: 1 });
    expect(settled).toBe(false);
  });

  it('delayEvents(ctx, Infinity) means the context never hears the event', async () => {
    const { clock, storage } = setup();
    const o = listen(storage, 'o');
    storage.delayEvents('o', Infinity);
    await storage.api('w').local.set({ a: 1 });
    await clock.advance(10 * 60 * 1000);
    expect(o).toEqual([]);
  });

  it('delayNext with only commitMs resolves at commit, after the event', async () => {
    const { clock, storage } = setup();
    const order = [];
    storage.api('o').local.onChanged.addListener(() => order.push('event'));
    storage.delayNext('set', { commitMs: 50 });
    const p = storage.api('w').local.set({ a: 1 }).then(() => order.push('resolve'));
    await clock.advance(50);
    await p;
    expect(order).toEqual(['event', 'resolve']);
  });

  it('dropEvents discards the next n batches for one context only', async () => {
    const { storage } = setup();
    const o1 = listen(storage, 'o1');
    const o2 = listen(storage, 'o2');
    storage.dropEvents('o1', 2);
    const area = storage.api('w').local;
    await area.set({ a: 1 });
    await area.set({ a: 2 });
    await area.set({ a: 3 });
    expect(o1).toEqual([{ a: { oldValue: 2, newValue: 3 } }]);
    expect(o2).toHaveLength(3);
  });

  it('delayEvents holds events for one context until fake time passes', async () => {
    const { clock, storage } = setup();
    const o1 = listen(storage, 'o1');
    const o2 = listen(storage, 'o2');
    storage.delayEvents('o1', 200);
    await storage.api('w').local.set({ a: 1 });
    expect(o1).toEqual([]);
    expect(o2).toHaveLength(1);
    await clock.advance(200);
    expect(o1).toHaveLength(1);
  });

  it('reorderEvents delivers the next batch of events in reverse', async () => {
    const { storage } = setup();
    const o = listen(storage, 'o');
    storage.reorderEvents('o');
    const area = storage.api('w').local;
    await area.set({ a: 1 });
    expect(o).toEqual([]); // held until the batch is complete
    await area.set({ a: 2 });
    expect(o).toEqual([{ a: { oldValue: 1, newValue: 2 } }, { a: { newValue: 1 } }]);
    await area.set({ a: 3 });
    expect(o).toHaveLength(3); // back to normal order afterwards
  });

  it('releaseReordered delivers a lone held batch instead of dropping it silently', async () => {
    const { storage } = setup();
    const o = listen(storage, 'o');
    storage.reorderEvents('o', 3);
    await storage.api('w').local.set({ a: 1 });
    await storage.api('w').local.set({ a: 2 });
    expect(o).toEqual([]);
    expect(storage.pendingReordered('o')).toBe(2);
    storage.releaseReordered('o');
    await storage.api('w').local.get(null);
    expect(o).toEqual([{ a: { oldValue: 1, newValue: 2 } }, { a: { newValue: 1 } }]);
    expect(storage.pendingReordered('o')).toBe(0);
  });

  it('chrome same-value check ignores object key order (m1)', async () => {
    const { storage } = setup();
    const o = listen(storage, 'o');
    const w = storage.api('w').local;
    await w.set({ r: { x: 1, y: 2 } });
    await w.set({ r: { y: 2, x: 1 } });
    expect(o).toHaveLength(1);
  });

  it('a frozen context receives events only after thaw', async () => {
    const { clock, storage } = setup();
    const o = listen(storage, 'o');
    clock.freeze('o');
    await storage.api('w').local.set({ a: 1 });
    expect(o).toEqual([]);
    await clock.thaw('o');
    expect(o).toEqual([{ a: { newValue: 1 } }]);
  });

  it('listener exceptions are collected, not thrown into the writer', async () => {
    const { clock, storage } = setup();
    storage.api('o').local.onChanged.addListener(() => { throw new Error('boom'); });
    await storage.api('w').local.set({ a: 1 });
    expect(storage.listenerErrors.map((e) => e.message)).toEqual(['boom']);
    expect(clock.errors.map((e) => [e.ctxId, e.source, e.error.message])).toEqual([['o', 'storage-listener', 'boom']]);
  });

  it('a throwing listener does not skip the other listeners and the writer still settles (I6)', async () => {
    const { clock, storage } = setup();
    const seen = [];
    const area = storage.api('w').local;
    area.onChanged.addListener(() => { throw new Error('first'); });
    area.onChanged.addListener(() => seen.push('second'));
    storage.api('w').onChanged.addListener(() => seen.push('global'));
    await area.set({ a: 1 });
    await clock.flush();
    expect(seen).toEqual(['second', 'global']);
    expect(clock.errors).toHaveLength(1);
  });
});

describe('flush with chained storage calls', () => {
  it('flush returns only after a get, get, set, get chain has finished (m9)', async () => {
    const { clock, storage } = setup();
    storage.seed({ a: 1 });
    const area = storage.api('page').local;
    let result = null;
    (async () => {
      await area.get('a');
      await area.get(null);
      await area.set({ b: 2 });
      result = await area.get('b');
    })();
    await clock.flush();
    expect(result).toEqual({ b: 2 });
  });

  it('a chain that sets then reads its own event-driven state is complete after advance', async () => {
    const { clock, storage } = setup();
    const area = storage.api('page').local;
    const seen = [];
    area.onChanged.addListener((c) => seen.push(c));
    let done = false;
    (async () => {
      await area.set({ a: 1 });
      await area.set({ a: 2 });
      await area.get('a');
      done = true;
    })();
    await clock.advance(1);
    expect(done).toBe(true);
    expect(seen).toHaveLength(2);
  });
});

describe('fault injection', () => {
  it('flush waits for the catch path of an injected read failure and what follows it', async () => {
    const { clock, storage } = setup();
    const a = storage.api('a').local;
    storage.failNext('get', new Error('boom'));
    const steps = [];
    // Layered async functions: the rejection reaches the catch a few microtask ticks later, like in app.js.
    const load = async () => { await a.get('k'); };
    const loadAll = async () => { await load(); };
    (async () => {
      try { await loadAll(); } catch { steps.push('caught'); }
      await a.set({ k: 1 });
      steps.push('next');
    })();
    await clock.flush();
    expect(steps).toEqual(['caught', 'next']);
    expect(storage.dump()).toEqual({ k: 1 });
  });

  it('failNext rejects once and does not apply the write', async () => {
    const { storage } = setup();
    const err = new Error('disk full');
    storage.failNext('set', err);
    await expect(storage.api('w').local.set({ a: 1 })).rejects.toBe(err);
    expect(storage.dump()).toEqual({});
    await storage.api('w').local.set({ a: 1 });
    expect(storage.dump()).toEqual({ a: 1 });
  });

  it('failNext with keys only hits a call that reads those keys', async () => {
    const { storage } = setup();
    storage.seed({ a: 1, b: 2 });
    const err = new Error('read failed');
    storage.failNext('get', err, { keys: ['a'] });
    await expect(storage.api('w').local.get(['b'])).resolves.toEqual({ b: 2 });
    await expect(storage.api('w').local.get(null)).resolves.toEqual({ a: 1, b: 2 });
    await expect(storage.api('w').local.get(['b', 'a'])).rejects.toBe(err);
    await expect(storage.api('w').local.get('a')).resolves.toEqual({ a: 1 }); // consumed
  });

  it('hangNext never settles and leaves the data untouched by default', async () => {
    const { clock, storage } = setup();
    storage.hangNext('set');
    let settled = false;
    storage.api('w').local.set({ a: 1 }).then(() => { settled = true; }, () => { settled = true; });
    await clock.advance(10 * 60 * 1000);
    await new Promise((r) => setTimeout(r, 20));
    expect(settled).toBe(false);
    expect(storage.dump()).toEqual({});
    await storage.api('w').local.set({ a: 2 }); // only the one call hangs
  });

  it('hangNext returns a handle: the hung write lands later and can resolve after that (R-LOCK8)', async () => {
    const { clock, storage } = setup();
    const events = listen(storage, 'o');
    const hung = storage.hangNext('set');
    let settled = false;
    storage.api('w').local.set({ a: 1 }).then(() => { settled = true; });
    await clock.advance(60000);
    expect(storage.dump()).toEqual({});
    expect(hung.committed).toBe(false);
    hung.commit();
    await clock.flush();
    expect(storage.dump()).toEqual({ a: 1 });
    expect(events).toEqual([{ a: { newValue: 1 } }]);
    expect(settled).toBe(false);
    hung.resolve();
    await clock.flush();
    expect(settled).toBe(true);
    hung.commit(); // idempotent
    expect(events).toHaveLength(1);
  });

  it('hangNext handle reject settles the call without committing', async () => {
    const { clock, storage } = setup();
    const hung = storage.hangNext('set');
    const p = storage.api('w').local.set({ a: 1 });
    hung.reject(new Error('late failure'));
    await expect(p).rejects.toThrow('late failure');
    await clock.flush();
    expect(storage.dump()).toEqual({});
  });

  it('hangNext with commit lands the write silently', async () => {
    const { storage } = setup();
    const events = listen(storage, 'o');
    storage.hangNext('set', { commit: true });
    storage.api('w').local.set({ a: 1 });
    await storage.api('w').local.get(null);
    expect(storage.dump()).toEqual({ a: 1 });
    expect(events).toHaveLength(1);
  });

  it('partialNext applies only listed keys, emits for them, then rejects', async () => {
    const { storage } = setup();
    const events = listen(storage, 'o');
    storage.partialNext(['a']);
    await expect(storage.api('w').local.set({ a: 1, b: 2 })).rejects.toThrow('partial write');
    expect(storage.dump()).toEqual({ a: 1 });
    expect(events).toEqual([{ a: { newValue: 1 } }]);
  });

  it('partialNext with error null resolves as if it fully succeeded', async () => {
    const { storage } = setup();
    storage.partialNext(['b'], { error: null });
    await storage.api('w').local.set({ a: 1, b: 2 });
    expect(storage.dump()).toEqual({ b: 2 });
  });

  it('delayNext on get snapshots at commit time', async () => {
    const { clock, storage } = setup();
    storage.seed({ a: 1 });
    storage.delayNext('get', { commitMs: 100 });
    const p = storage.api('r').local.get('a');
    await storage.api('w').local.set({ a: 2 });
    await clock.advance(100);
    expect(await p).toEqual({ a: 2 });
  });
});

describe('write log', () => {
  it('records ctx, area, op and keys for every write but not reads', async () => {
    const { storage } = setup();
    await storage.api('p1').local.set({ a: 1, b: 2 });
    await storage.api('p2').local.remove('a');
    await storage.api('p2').local.get('b');
    expect(storage.writes.map(({ ctxId, area, op, keys }) => ({ ctxId, area, op, keys }))).toEqual([
      { ctxId: 'p1', area: 'local', op: 'set', keys: ['a', 'b'] },
      { ctxId: 'p2', area: 'local', op: 'remove', keys: ['a'] },
    ]);
  });

  it('writes log records the calling script file', async () => {
    const { storage } = setup();
    const sandbox = vm.createContext({ storage: storage.api('bg') });
    vm.runInContext('storage.local.set({ x: 1 });', sandbox, { filename: path.join(ROOT, 'store.js') });
    vm.runInContext('storage.local.remove("x");', sandbox, { filename: 'firebase.js' });
    vm.runInContext('storage.local.set({ y: 1 });', sandbox, { filename: path.join(ROOT, 'test', 'helper.js') });
    await storage.api('bg').local.set({ z: 1 }); // called from this test file
    expect(storage.writes.map((w) => w.file)).toEqual(['store.js', 'firebase.js', null, null]);
  });

  it('attributes the write to the repo-root script even through nested helper calls', async () => {
    const { storage } = setup();
    const sandbox = vm.createContext({ storage: storage.api('bg') });
    vm.runInContext(
      'function persist(v) { return storage.local.set(v); } persist({ q: 1 });',
      sandbox,
      { filename: path.join(ROOT, 'app.js') },
    );
    expect(storage.writes.at(-1).file).toBe('app.js');
  });
});

describe('session area', () => {
  it('session writes survive background restart and clear on restartBrowser', async () => {
    const { storage } = setup();
    const session = storage.session;
    await session.api('bg-1').set({ lithium_lock_state: { holder: 'p1' } });
    expect(await session.api('bg-2').get('lithium_lock_state')).toEqual({ lithium_lock_state: { holder: 'p1' } });
    expect(session.dump()).toEqual({ lithium_lock_state: { holder: 'p1' } });
    expect(storage.dump()).toEqual({}); // separate from local
    session.restartBrowser();
    expect(session.dump()).toEqual({});
    expect(await session.api('bg-3').get(null)).toEqual({});
  });

  it('session writes reach storage.onChanged with areaName session but not storage.local.onChanged', async () => {
    const { storage } = setup();
    const localEvents = listen(storage, 'p');
    const global = [];
    storage.api('p').onChanged.addListener((changes, areaName) => global.push([changes, areaName]));
    await storage.api('bg').session.set({ s: 1 });
    expect(localEvents).toEqual([]);
    expect(global).toEqual([[{ s: { newValue: 1 } }, 'session']]);
    await storage.api('bg').local.set({ l: 1 });
    expect(global.map(([, area]) => area)).toEqual(['session', 'local']);
  });

  it('session area onChanged only reports session writes', async () => {
    const { storage } = setup();
    const events = [];
    storage.api('p').session.onChanged.addListener((c) => events.push(c));
    await storage.api('bg').local.set({ l: 1 });
    await storage.api('bg').session.set({ s: 1 });
    expect(events).toEqual([{ s: { newValue: 1 } }]);
  });

  it('failWrites makes the next n session sets reject, then recovers', async () => {
    const { storage } = setup();
    storage.session.failWrites(2);
    await expect(storage.api('bg').session.set({ a: 1 })).rejects.toThrow('injected');
    await expect(storage.api('bg').session.set({ a: 1 })).rejects.toThrow('injected');
    await storage.api('bg').session.set({ a: 1 });
    expect(storage.session.dump()).toEqual({ a: 1 });
    storage.session.failWrites();
    await expect(storage.api('bg').session.set({ a: 2 })).rejects.toThrow();
    await expect(storage.api('bg').session.set({ a: 3 })).rejects.toThrow();
    storage.session.failWrites(0);
    await storage.api('bg').session.set({ a: 4 });
  });

  it('session failNext rejects the next call of that op only; delayNext delays it', async () => {
    const { clock, storage } = setup();
    await storage.api('bg').session.set({ a: 1 });
    storage.session.failNext('get');
    await expect(storage.api('bg').session.get('a')).rejects.toThrow('storage.session.get: injected failure');
    expect(await storage.api('bg').session.get('a')).toEqual({ a: 1 });

    storage.session.delayNext('set', { commitMs: 100 });
    let done = false;
    storage.api('bg').session.set({ a: 2 }).then(() => { done = true; });
    await clock.advance(99);
    expect(done).toBe(false);
    expect(storage.session.dump()).toEqual({ a: 1 });
    await clock.advance(1);
    expect(done).toBe(true);
    expect(storage.session.dump()).toEqual({ a: 2 });
  });

  it('session writes appear in the shared write log with area session', async () => {
    const { storage } = setup();
    await storage.api('bg').session.set({ s: 1 });
    expect(storage.writes.map((w) => [w.ctxId, w.area, w.op, w.keys])).toEqual([['bg', 'session', 'set', ['s']]]);
  });

  it('createSessionStorage works standalone', async () => {
    const clock = createFakeClock();
    const session = createSessionStorage({ clock });
    const events = [];
    session.api('bg').onChanged.addListener((c) => events.push(c));
    await session.api('bg').set({ a: 1 });
    expect(events).toEqual([{ a: { newValue: 1 } }]);
    expect(session.dump()).toEqual({ a: 1 });
    session.restartBrowser();
    expect(session.dump()).toEqual({});
  });
});

describe('settlement goes through clock.deliver (spec §10.1, C1)', () => {
  it('a get made by a frozen context resolves only on thaw', async () => {
    const { clock, storage } = setup();
    storage.seed({ k: 1 });
    clock.freeze('p');
    const log = [];
    storage.api('p').local.get('k').then((r) => log.push(`get:${r.k}`));
    await clock.advance(1000);
    expect(log).toEqual([]);
    expect(clock.heldLabels('p')).toEqual(['storage-resolve']);
    await clock.thaw('p');
    expect(log).toEqual(['get:1']);
  });

  for (const [order, expected] of [
    [['storage-resolve', 'port-disconnect'], ['get', 'disconnect']],
    [['port-disconnect', 'storage-resolve'], ['disconnect', 'get']],
  ]) {
    it(`thaw order ${order.join(' > ')} places the get callback relative to onDisconnect`, async () => {
      const { clock, storage } = setup();
      clock.freeze('p');
      const log = [];
      storage.api('p').local.get('k').then(() => log.push('get'));
      clock.deliver('p', 'port-disconnect', () => log.push('disconnect'));
      await clock.flush();
      expect(log).toEqual([]);
      await clock.thaw('p', { order });
      expect(log).toEqual(expected);
    });
  }

  it('a set by a frozen context commits and reaches other contexts; its own event and resolve wait', async () => {
    const { clock, storage } = setup();
    const other = listen(storage, 'o');
    const own = [];
    storage.api('p').local.onChanged.addListener(() => own.push('event'));
    clock.freeze('p');
    storage.api('p').local.set({ a: 1 }).then(() => own.push('resolve'));
    await clock.flush();
    expect(storage.dump()).toEqual({ a: 1 });
    expect(other).toEqual([{ a: { newValue: 1 } }]);
    expect(own).toEqual([]);
    expect(clock.heldLabels('p')).toEqual(['storage', 'storage-resolve']);
    await clock.thaw('p', { order: ['storage-resolve', 'storage'] });
    expect(own).toEqual(['resolve', 'event']);
  });

  it('flush does not spin on a frozen context with a pending storage promise', async () => {
    const { clock, storage } = setup();
    clock.freeze('p');
    storage.api('p').local.get('k');
    await clock.flush();
    await clock.advance(100);
    expect(clock.heldLabels('p')).toEqual(['storage-resolve']);
  });

  it('a discarded context never resumes and its later calls do nothing (I1)', async () => {
    const { clock, storage } = setup();
    let resumed = false;
    storage.api('p').local.get('k').then(() => { resumed = true; });
    clock.discard('p');
    await clock.flush();
    expect(resumed).toBe(false);
    storage.api('p').local.set({ zombie: 1 });
    await clock.flush();
    expect(storage.dump()).toEqual({});
    expect(storage.writes).toEqual([]);
  });
});
