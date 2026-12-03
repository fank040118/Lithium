import { describe, it, expect } from 'vitest';
import vm from 'node:vm';
import { createFakeClock } from './fakeClock.js';

describe('createFakeClock', () => {
  it('starts at the configured wall and mono times', () => {
    const clock = createFakeClock();
    expect(clock.wall()).toBe(Date.parse('2026-01-01T00:00:00Z'));
    expect(clock.now()).toBe(1000);
    const custom = createFakeClock({ wallStart: 5, monoStart: 7 });
    expect([custom.wall(), custom.now()]).toEqual([5, 7]);
  });

  it('advance runs timers in due order and drains microtasks between', async () => {
    const clock = createFakeClock();
    const log = [];
    clock.setTimeout(() => {
      log.push('b');
      Promise.resolve().then(() => log.push('b-micro'));
    }, 20);
    clock.setTimeout(() => {
      log.push('a');
      Promise.resolve().then(() => log.push('a-micro'));
    }, 10);
    clock.setTimeout(() => log.push('late'), 500);
    await clock.advance(100);
    expect(log).toEqual(['a', 'a-micro', 'b', 'b-micro']);
    expect(clock.now()).toBe(1100);
    expect(clock.wall()).toBe(Date.parse('2026-01-01T00:00:00Z') + 100);
  });

  it('sees the due time as now while a timer runs, and supports clearTimeout', async () => {
    const clock = createFakeClock();
    const seen = [];
    clock.setTimeout(() => seen.push(clock.now()), 30);
    const id = clock.setTimeout(() => seen.push('cleared'), 10);
    clock.clearTimeout(id);
    await clock.advance(100);
    expect(seen).toEqual([1030]);
  });

  it('setInterval repeats until cleared', async () => {
    const clock = createFakeClock();
    let n = 0;
    const id = clock.setInterval(() => { n += 1; if (n === 3) clock.clearInterval(id); }, 10);
    await clock.advance(100);
    expect(n).toBe(3);
  });

  it('flush runs only already-due work and settles chained zero-delay timers', async () => {
    const clock = createFakeClock();
    const log = [];
    clock.setTimeout(() => {
      log.push('first');
      clock.setTimeout(() => log.push('chained'), 0);
    }, 0);
    clock.setTimeout(() => log.push('future'), 50);
    await clock.flush();
    expect(log).toEqual(['first', 'chained']);
    expect(clock.now()).toBe(1000);
  });

  it('flush runs queued deliveries', async () => {
    const clock = createFakeClock();
    const log = [];
    clock.deliver('p1', 'storage', () => log.push('d'));
    expect(log).toEqual([]);
    await clock.flush();
    expect(log).toEqual(['d']);
  });

  it('frozen context holds timers and deliveries while time advances', async () => {
    const clock = createFakeClock();
    const log = [];
    clock.setTimeout(() => log.push('frozen-timer'), 10, 'p1');
    clock.setTimeout(() => log.push('other-timer'), 10, 'p2');
    clock.setTimeout(() => log.push('global-timer'), 10);
    clock.freeze('p1');
    clock.deliver('p1', 'storage', () => log.push('frozen-delivery'));
    clock.deliver('p2', 'storage', () => log.push('other-delivery'));
    await clock.advance(1000);
    expect(clock.now()).toBe(2000); // time moves on regardless
    expect(log).toContain('other-timer');
    expect(log).toContain('other-delivery');
    expect(log).toContain('global-timer');
    expect(log).not.toContain('frozen-timer');
    expect(log).not.toContain('frozen-delivery');
    expect(clock.heldLabels('p1').sort()).toEqual(['storage', 'timer']);
    await clock.thaw('p1');
    expect(log).toContain('frozen-timer');
    expect(log).toContain('frozen-delivery');
  });

  it('a frozen interval keeps a single backlogged run', async () => {
    const clock = createFakeClock();
    let n = 0;
    clock.setInterval(() => { n += 1; }, 10, 'p1');
    clock.freeze('p1');
    await clock.advance(100);
    expect(n).toBe(0);
    await clock.thaw('p1');
    expect(n).toBe(1);
  });

  it('thaw delivers held callbacks by label order then FIFO', async () => {
    const clock = createFakeClock();
    const log = [];
    clock.freeze('p1');
    clock.deliver('p1', 'port-disconnect', () => log.push('disconnect'));
    clock.deliver('p1', 'storage', () => log.push('storage-1'));
    clock.deliver('p1', 'port-message', () => log.push('message'));
    clock.deliver('p1', 'storage', () => log.push('storage-2'));
    await clock.advance(10);
    expect(log).toEqual([]);
    await clock.thaw('p1', { order: ['storage', 'port-disconnect'] });
    // listed labels first by their position, unlisted labels (message) after, FIFO within a label
    expect(log).toEqual(['storage-1', 'storage-2', 'disconnect', 'message']);
  });

  it('thaw honours order even when deliveries were never drained before thaw', async () => {
    const clock = createFakeClock();
    const log = [];
    clock.freeze('p1');
    clock.deliver('p1', 'port-disconnect', () => log.push('disconnect'));
    clock.deliver('p1', 'storage', () => log.push('storage'));
    await clock.thaw('p1', { order: ['storage', 'port-disconnect'] });
    expect(log).toEqual(['storage', 'disconnect']);
  });

  it('thaw also orders deliveries queued before the freeze but not yet drained', async () => {
    const clock = createFakeClock();
    const log = [];
    clock.deliver('p1', 'port-disconnect', () => log.push('disconnect'));
    clock.freeze('p1');
    clock.deliver('p1', 'storage', () => log.push('storage'));
    await clock.thaw('p1', { order: ['storage', 'port-disconnect'] });
    expect(log).toEqual(['storage', 'disconnect']);
  });

  it('a timeout cleared while its run is backlogged on a frozen context never fires', async () => {
    const clock = createFakeClock();
    const log = [];
    const id = clock.setTimeout(() => log.push('t'), 10, 'p1');
    clock.freeze('p1');
    await clock.advance(20);
    expect(clock.heldLabels('p1')).toEqual(['timer']);
    clock.clearTimeout(id);
    expect(clock.heldLabels('p1')).toEqual([]);
    await clock.thaw('p1');
    expect(log).toEqual([]);
  });

  it('flush and advance wait for tracked promises and the code chained on them', async () => {
    const clock = createFakeClock();
    let done = false;
    const step = () => clock.track(new Promise((r) => setImmediate(r)));
    (async () => { await step(); await step(); await step(); done = true; })();
    await clock.flush();
    expect(done).toBe(true);
    done = false;
    (async () => { await step(); await step(); done = true; })();
    await clock.advance(5);
    expect(done).toBe(true);
  });

  it('track does not leak unhandled rejections or block on rejected promises', async () => {
    const clock = createFakeClock();
    const p = clock.track(Promise.reject(new Error('x')));
    await expect(p).rejects.toThrow('x');
    await clock.flush();
  });

  it('thaw without order is plain FIFO and drains microtasks between callbacks', async () => {
    const clock = createFakeClock();
    const log = [];
    clock.freeze('p1');
    clock.deliver('p1', 'a', () => { log.push('a'); Promise.resolve().then(() => log.push('a-micro')); });
    clock.deliver('p1', 'b', () => log.push('b'));
    await clock.thaw('p1');
    expect(log).toEqual(['a', 'a-micro', 'b']);
  });

  it('suspendSystem advances wall but not mono by default', () => {
    const clock = createFakeClock();
    const wall0 = clock.wall();
    clock.suspendSystem(60_000);
    expect(clock.wall()).toBe(wall0 + 60_000);
    expect(clock.now()).toBe(1000);
    clock.suspendSystem(5_000, { monoAdvances: true });
    expect(clock.wall()).toBe(wall0 + 65_000);
    expect(clock.now()).toBe(6000);
  });

  it('monotonic suspend makes timers due on the next flush; non-monotonic does not', async () => {
    const clock = createFakeClock();
    let fired = 0;
    clock.setTimeout(() => { fired += 1; }, 1000);
    clock.suspendSystem(5000);
    await clock.flush();
    expect(fired).toBe(0);
    clock.suspendSystem(5000, { monoAdvances: true });
    await clock.flush();
    expect(fired).toBe(1);
  });

  it('jumpWall moves only the wall clock', () => {
    const clock = createFakeClock();
    const wall0 = clock.wall();
    clock.jumpWall(-3600_000);
    expect(clock.wall()).toBe(wall0 - 3600_000);
    expect(clock.now()).toBe(1000);
  });

  it('installInto overrides performance.now and Date.now', async () => {
    const clock = createFakeClock();
    const target = { performance: { now: () => -1 } };
    clock.installInto(target, 'p1');
    expect(target.performance.now()).toBe(1000);
    expect(target.Date.now()).toBe(clock.wall());
    await clock.advance(250);
    expect(target.performance.now()).toBe(1250);
    expect(target.Date.now()).toBe(Date.parse('2026-01-01T00:00:00Z') + 250);
  });

  it('installInto makes Date() without arguments use the wall clock', () => {
    const clock = createFakeClock();
    const target = {};
    clock.installInto(target, 'p1');
    expect(new target.Date().getTime()).toBe(clock.wall());
    expect(new target.Date(0).getTime()).toBe(0);
    expect(new target.Date() instanceof target.Date).toBe(true);
    expect(new target.Date() instanceof Date).toBe(true);
    clock.jumpWall(1000);
    expect(new target.Date().getTime()).toBe(clock.wall());
  });

  it('installInto binds page timers to the context so freeze applies', async () => {
    const clock = createFakeClock();
    const target = {};
    clock.installInto(target, 'p1');
    const log = [];
    target.setTimeout((a) => log.push(`t:${a}`), 10, 'arg');
    const id = target.setInterval(() => log.push('i'), 5);
    clock.freeze('p1');
    await clock.advance(20);
    expect(log).toEqual([]);
    target.clearInterval(id);
    await clock.thaw('p1');
    expect(log).toEqual(['t:arg']); // the cleared interval's backlogged run is dropped
  });

  it('installInto works on a vm context and keeps instanceof of that realm', () => {
    const clock = createFakeClock();
    const sandbox = {};
    vm.createContext(sandbox);
    clock.installInto(sandbox, 'bg');
    expect(vm.runInContext('Date.now()', sandbox)).toBe(clock.wall());
    expect(vm.runInContext('performance.now()', sandbox)).toBe(1000);
    expect(vm.runInContext('new Date() instanceof Date', sandbox)).toBe(true);
    expect(vm.runInContext('new Date().getTime()', sandbox)).toBe(clock.wall());
  });

  it('clearTimeout from a thaw-drained callback cancels the already re-queued timer run (I2)', async () => {
    const clock = createFakeClock();
    const log = [];
    const id = clock.setTimeout(() => log.push('heartbeat-fired'), 10, 'p');
    clock.freeze('p');
    clock.deliver('p', 'port-disconnect', () => { log.push('disconnect'); clock.clearTimeout(id); });
    await clock.advance(50);
    await clock.thaw('p', { order: ['port-disconnect', 'timer'] });
    await clock.flush();
    expect(log).toEqual(['disconnect']);
  });

  it('clearInterval from a thaw-drained callback cancels the re-queued interval run', async () => {
    const clock = createFakeClock();
    const log = [];
    const id = clock.setInterval(() => log.push('tick'), 10, 'p');
    clock.freeze('p');
    clock.deliver('p', 'port-disconnect', () => { log.push('disconnect'); clock.clearInterval(id); });
    await clock.advance(50);
    await clock.thaw('p', { order: ['port-disconnect'] });
    await clock.advance(50);
    expect(log).toEqual(['disconnect']);
  });

  it('an infinite delay is rejected by clock.setTimeout; later(fn, Infinity) never runs (I4)', async () => {
    const clock = createFakeClock();
    expect(() => clock.setTimeout(() => {}, Infinity)).toThrow(/never/);
    let ran = false;
    expect(clock.later(() => { ran = true; }, Infinity)).toBeNull();
    await clock.advance(1e9);
    expect(ran).toBe(false);
    clock.later(() => { ran = true; }, 0);
    expect(ran).toBe(true); // zero delay runs synchronously
  });

  it('page-facing timers follow browsers: Infinity / negative / > 2^31-1 run as 0', async () => {
    const clock = createFakeClock();
    const g = {};
    clock.installInto(g, 'p');
    const log = [];
    g.setTimeout(() => log.push('inf'), Infinity);
    g.setTimeout(() => log.push('neg'), -5);
    g.setTimeout(() => log.push('big'), 2 ** 31);
    g.setTimeout(() => log.push('ok'), 5);
    await clock.flush();
    expect(log).toEqual(['inf', 'neg', 'big']);
    await clock.advance(5);
    expect(log).toEqual(['inf', 'neg', 'big', 'ok']);
  });

  it('quiesce throws a clear error instead of spinning on a never-settling tracked promise (m2)', async () => {
    const clock = createFakeClock();
    const forever = () => clock.track(new Promise((r) => setImmediate(r)).then(forever));
    forever();
    await expect(clock.flush()).rejects.toThrow(/not quiescent/);
  }, 30000);

  it('discard drops queued, held and future deliveries and timers of a dead context (I1)', async () => {
    const clock = createFakeClock();
    const log = [];
    clock.deliver('p', 'port-message', () => log.push('queued'));
    clock.setTimeout(() => log.push('timer'), 10, 'p');
    clock.freeze('q');
    clock.deliver('q', 'port-message', () => log.push('held'));
    clock.discard('p');
    clock.discard('q');
    clock.deliver('p', 'port-message', () => log.push('later'));
    clock.setTimeout(() => log.push('later-timer'), 5, 'p');
    await clock.thaw('q');
    await clock.advance(100);
    expect(log).toEqual([]);
    expect(clock.isDiscarded('p')).toBe(true);
  });

  it('settle hands the outcome to the context through deliver and is held while frozen (C1)', async () => {
    const clock = createFakeClock();
    const log = [];
    clock.freeze('p');
    clock.settle('p', 'fetch-resolve', Promise.resolve('ok')).then((v) => log.push(v));
    clock.settle('p', 'fetch-resolve', Promise.reject(new Error('net'))).catch((e) => log.push(e.message));
    await clock.flush();
    expect(log).toEqual([]);
    expect(clock.heldLabels('p')).toEqual(['fetch-resolve', 'fetch-resolve']);
    await clock.thaw('p');
    expect(log).toEqual(['ok', 'net']);
  });

  it('flush waits for the tracked backend behind settle', async () => {
    const clock = createFakeClock();
    const log = [];
    const slow = new Promise((r) => setTimeout(() => r('late'), 20));
    clock.settle('p', 'fetch-resolve', clock.track(slow)).then((v) => log.push(v));
    await clock.flush();
    expect(log).toEqual(['late']);
  });

  it('a throwing delivery is recorded and does not abort the drain or reject flush (I6)', async () => {
    const clock = createFakeClock();
    const log = [];
    clock.deliver('p', 'port-message', () => { throw new Error('boom'); });
    clock.deliver('p', 'port-message', () => log.push('next'));
    clock.setTimeout(() => { throw new Error('timer-boom'); }, 0, 'p');
    await clock.flush();
    expect(log).toEqual(['next']);
    expect(clock.errors.map((e) => [e.ctxId, e.source, e.error.message])).toEqual([
      ['p', 'port-message', 'boom'], ['p', 'timer', 'timer-boom'],
    ]);
  });
});
