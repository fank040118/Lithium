import { describe, it, expect, vi } from 'vitest';
import { createFakeClock } from './fakeClock.js';
import { createRuntime } from './runtimeDouble.js';

function setup() {
  const clock = createFakeClock();
  const runtime = createRuntime({ clock });
  const bg = runtime.backgroundApi('bg');
  const accepted = [];
  bg.onConnect.addListener((port) => accepted.push(port));
  return { clock, runtime, bg, accepted };
}

describe('runtimeDouble', () => {
  it('messages are cloned and delivered asynchronously', async () => {
    const { clock, runtime, accepted } = setup();
    const port = runtime.pageApi('p1').connect({ name: 'lock' });
    await clock.flush();
    expect(accepted).toHaveLength(1);
    expect(accepted[0].name).toBe('lock');
    const got = [];
    accepted[0].onMessage.addListener((m, p) => got.push([m, p]));
    const msg = { a: { b: 1 } };
    port.postMessage(msg);
    msg.a.b = 2;
    expect(got).toEqual([]);
    await clock.flush();
    expect(got).toHaveLength(1);
    expect(got[0][0]).toEqual({ a: { b: 1 } });
    expect(got[0][0]).not.toBe(msg);
    expect(got[0][1]).toBe(accepted[0]);
    // and the reverse direction
    const back = [];
    port.onMessage.addListener((m) => back.push(m));
    accepted[0].postMessage({ r: 1 });
    expect(back).toEqual([]);
    await clock.flush();
    expect(back).toEqual([{ r: 1 }]);
  });

  it('exposes sender on the background side only', async () => {
    const { clock, runtime, accepted } = setup();
    const page = runtime.pageApi('p1').connect({ name: 'x' });
    runtime.pageApi('p2', { incognito: true, url: 'chrome-extension://lithium-test/popup.html' }).connect({ name: 'y' });
    await clock.flush();
    expect(page.sender).toBeUndefined();
    expect(accepted[0].sender).toEqual({
      id: 'lithium-test',
      url: 'chrome-extension://lithium-test/newtab.html',
      tab: { id: expect.any(Number), incognito: false },
    });
    expect(accepted[1].sender.tab.incognito).toBe(true);
    expect(accepted[1].sender.url).toBe('chrome-extension://lithium-test/popup.html');
    expect(accepted[1].sender.tab.id).not.toBe(accepted[0].sender.tab.id);
  });

  it('page close disconnects background side', async () => {
    const { clock, runtime, accepted } = setup();
    const a = runtime.pageApi('p1').connect({ name: 'a' });
    runtime.pageApi('p1').connect({ name: 'b' });
    const other = runtime.pageApi('p2').connect({ name: 'c' });
    await clock.flush();
    const bgDisc = vi.fn();
    accepted.forEach((p) => p.onDisconnect.addListener(bgDisc));
    const pageDisc = vi.fn();
    a.onDisconnect.addListener(pageDisc);
    runtime.closePage('p1');
    expect(bgDisc).not.toHaveBeenCalled();
    await clock.flush();
    expect(bgDisc).toHaveBeenCalledTimes(2);
    expect(pageDisc).not.toHaveBeenCalled(); // the closing side is not notified
    expect(() => other.postMessage({})).not.toThrow();
  });

  it('killBackground disconnects every page port', async () => {
    const { clock, runtime } = setup();
    const a = runtime.pageApi('p1').connect({ name: 'a' });
    const b = runtime.pageApi('p2').connect({ name: 'b' });
    await clock.flush();
    const da = vi.fn();
    const db = vi.fn();
    a.onDisconnect.addListener(da);
    b.onDisconnect.addListener(db);
    runtime.killBackground();
    await clock.flush();
    expect(da).toHaveBeenCalledTimes(1);
    expect(db).toHaveBeenCalledTimes(1);
    expect(() => a.postMessage({})).toThrow('Attempting to use a disconnected port object');
  });

  it('connect without background wakes it via onWake', async () => {
    const clock = createFakeClock();
    const runtime = createRuntime({ clock });
    const wake = vi.fn();
    runtime.onWake(wake);
    const accepted = [];
    const p1 = runtime.pageApi('p1').connect({ name: 'a' });
    runtime.pageApi('p2').connect({ name: 'b' });
    expect(wake).toHaveBeenCalledTimes(1); // once per wake, not per connect
    const got = [];
    p1.postMessage({ early: true }); // queued until the background registers
    await clock.flush();
    expect(accepted).toHaveLength(0);

    runtime.backgroundApi('bg').onConnect.addListener((port) => {
      accepted.push(port);
      port.onMessage.addListener((m) => got.push(m));
    });
    await clock.flush();
    expect(accepted.map((p) => p.name)).toEqual(['a', 'b']);
    expect(got).toEqual([{ early: true }]);

    // After a kill the next connect wakes the background again.
    runtime.killBackground();
    runtime.pageApi('p3').connect({ name: 'c' });
    expect(wake).toHaveBeenCalledTimes(2);
    // killBackground cleared the listeners: a registered background is required again.
    await clock.flush();
    expect(accepted).toHaveLength(2);
  });

  it('pending ports stay pending when the background never registers', async () => {
    const clock = createFakeClock();
    const runtime = createRuntime({ clock });
    runtime.onWake(() => {});
    const port = runtime.pageApi('p1').connect({ name: 'a' });
    await clock.flush();
    expect(() => port.postMessage({})).not.toThrow();
    await clock.flush();
  });

  it('invalidated context throws on connect', () => {
    const { runtime } = setup();
    runtime.invalidateContext('p1');
    expect(() => runtime.pageApi('p1').connect({ name: 'a' })).toThrow('Extension context invalidated.');
    expect(() => runtime.pageApi('p2').connect({ name: 'a' })).not.toThrow();
    const boom = new Error('boom');
    runtime.connectThrows(boom);
    expect(() => runtime.pageApi('p2').connect({ name: 'a' })).toThrow(boom);
    runtime.connectThrows(null);
    expect(() => runtime.pageApi('p2').connect({ name: 'a' })).not.toThrow();
  });

  it('frozen page receives backlog only on thaw', async () => {
    const { clock, runtime, accepted } = setup();
    const page = runtime.pageApi('p1').connect({ name: 'a' });
    await clock.flush();
    const seen = [];
    page.onMessage.addListener((m) => seen.push(['msg', m]));
    page.onDisconnect.addListener(() => seen.push(['disc']));
    clock.freeze('p1');
    accepted[0].postMessage(1);
    accepted[0].postMessage(2);
    accepted[0].disconnect();
    await clock.flush();
    expect(seen).toEqual([]);
    expect(clock.heldLabels('p1')).toEqual(['port-message', 'port-message', 'port-disconnect']);
    await clock.thaw('p1');
    expect(seen).toEqual([['msg', 1], ['msg', 2], ['disc']]);

    // The thaw order can put the disconnect ahead of the messages.
    const second = runtime.pageApi('p1').connect({ name: 'b' });
    await clock.flush();
    const seen2 = [];
    second.onMessage.addListener((m) => seen2.push(['msg', m]));
    second.onDisconnect.addListener(() => seen2.push(['disc']));
    clock.freeze('p1');
    accepted[1].postMessage('x');
    accepted[1].disconnect();
    await clock.thaw('p1', { order: ['port-disconnect', 'port-message'] });
    expect(seen2).toEqual([['disc']]); // a notified port ignores later messages
  });

  it('dropNext drops exactly n messages', async () => {
    const { clock, runtime, accepted } = setup();
    const page = runtime.pageApi('p1').connect({ name: 'a' });
    await clock.flush();
    const toBg = [];
    const toPage = [];
    accepted[0].onMessage.addListener((m) => toBg.push(m));
    page.onMessage.addListener((m) => toPage.push(m));
    runtime.dropNext('toBackground', 2);
    [1, 2, 3, 4].forEach((n) => page.postMessage(n));
    runtime.dropNext('toPage', 1);
    [1, 2].forEach((n) => accepted[0].postMessage(n));
    await clock.flush();
    expect(toBg).toEqual([3, 4]);
    expect(toPage).toEqual([2]);
  });

  it('delayMessages holds delivery until the clock advances', async () => {
    const { clock, runtime, accepted } = setup();
    const page = runtime.pageApi('p1').connect({ name: 'a' });
    await clock.flush();
    const got = [];
    accepted[0].onMessage.addListener((m) => got.push(m));
    runtime.delayMessages('toBackground', 50);
    page.postMessage('late');
    await clock.flush();
    expect(got).toEqual([]);
    await clock.advance(49);
    expect(got).toEqual([]);
    await clock.advance(1);
    expect(got).toEqual(['late']);
  });

  it('postMessage on a disconnected port throws', async () => {
    const { clock, runtime, accepted } = setup();
    const page = runtime.pageApi('p1').connect({ name: 'a' });
    await clock.flush();
    page.disconnect();
    expect(() => page.postMessage({})).toThrow('Attempting to use a disconnected port object');
    await clock.flush();
    expect(() => accepted[0].postMessage({})).toThrow('Attempting to use a disconnected port object');
    expect(() => page.disconnect()).not.toThrow();
  });

  it('own disconnect() does not fire own onDisconnect but notifies the peer', async () => {
    const { clock, runtime, accepted } = setup();
    const page = runtime.pageApi('p1').connect({ name: 'a' });
    await clock.flush();
    const own = vi.fn();
    const peer = vi.fn();
    page.onDisconnect.addListener(own);
    accepted[0].onDisconnect.addListener(peer);
    page.disconnect();
    await clock.flush();
    expect(own).not.toHaveBeenCalled();
    expect(peer).toHaveBeenCalledTimes(1);
  });

  it("delayDisconnect lets a new port's request reach the background first", async () => {
    const clock = createFakeClock();
    const runtime = createRuntime({ clock });
    const events = [];
    runtime.backgroundApi('bg').onConnect.addListener((port) => {
      port.onMessage.addListener((m) => events.push(['msg', port.name, m]));
      port.onDisconnect.addListener(() => events.push(['disconnect', port.name]));
    });
    const old = runtime.pageApi('p1').connect({ name: 'old' });
    await clock.flush();
    runtime.delayDisconnect('p1', 100);
    old.disconnect();
    const fresh = runtime.pageApi('p1').connect({ name: 'new' });
    fresh.postMessage({ req: 1 });
    await clock.flush();
    expect(events).toEqual([['msg', 'new', { req: 1 }]]);
    await clock.advance(100);
    expect(events).toEqual([['msg', 'new', { req: 1 }], ['disconnect', 'old']]);
  });

  it('delayDisconnect leaves other pages and the page-bound direction alone', async () => {
    const { clock, runtime, accepted } = setup();
    const a = runtime.pageApi('p1').connect({ name: 'a' });
    const b = runtime.pageApi('p2').connect({ name: 'b' });
    await clock.flush();
    const bgA = vi.fn();
    const bgB = vi.fn();
    accepted[0].onDisconnect.addListener(bgA);
    accepted[1].onDisconnect.addListener(bgB);
    runtime.delayDisconnect('p1', 100);
    a.disconnect();
    b.disconnect();
    await clock.flush();
    expect(bgA).not.toHaveBeenCalled();
    expect(bgB).toHaveBeenCalledTimes(1);
    await clock.advance(100);
    expect(bgA).toHaveBeenCalledTimes(1);
  });

  describe('message then disconnect keeps FIFO order', () => {
    // Records what the receiving end sees; `from` is the side that posts and disconnects.
    async function run({ from, delay }) {
      const clock = createFakeClock();
      const runtime = createRuntime({ clock });
      const log = [];
      let bgPort;
      runtime.backgroundApi('bg').onConnect.addListener((p) => { bgPort = p; });
      const page = runtime.pageApi('p1').connect({ name: 'a' });
      await clock.flush();
      const watch = (port) => {
        port.onMessage.addListener((m) => log.push(['m', m]));
        port.onDisconnect.addListener(() => log.push(['d']));
      };
      const sender = from === 'page' ? page : bgPort;
      watch(from === 'page' ? bgPort : page);
      if (delay) runtime.delayMessages(from === 'page' ? 'toBackground' : 'toPage', delay);
      sender.postMessage('x');
      sender.disconnect();
      await clock.advance(100);
      return log;
    }

    for (const from of ['page', 'background']) {
      for (const delay of [0, 50]) {
        it(`${from} -> peer, delay ${delay}`, async () => {
          expect(await run({ from, delay })).toEqual([['m', 'x'], ['d']]);
        });
      }
    }

    it('a delay reduced between the message and the disconnect does not reorder them', async () => {
      const clock = createFakeClock();
      const runtime = createRuntime({ clock });
      const log = [];
      runtime.backgroundApi('bg').onConnect.addListener((p) => {
        p.onMessage.addListener((m) => log.push(['m', m]));
        p.onDisconnect.addListener(() => log.push(['d']));
      });
      const page = runtime.pageApi('p1').connect({ name: 'a' });
      await clock.flush();
      runtime.delayMessages('toBackground', 50);
      page.postMessage('x');
      runtime.delayMessages('toBackground', 0);
      page.disconnect();
      await clock.advance(100);
      expect(log).toEqual([['m', 'x'], ['d']]);
    });

    it('delayDisconnect adds on top of the message delay', async () => {
      const clock = createFakeClock();
      const runtime = createRuntime({ clock });
      const log = [];
      runtime.backgroundApi('bg').onConnect.addListener((p) => {
        p.onMessage.addListener((m) => log.push(['m', m]));
        p.onDisconnect.addListener(() => log.push(['d']));
      });
      const page = runtime.pageApi('p1').connect({ name: 'a' });
      await clock.flush();
      runtime.delayMessages('toBackground', 20);
      runtime.delayDisconnect('p1', 30);
      page.postMessage('x');
      page.disconnect();
      await clock.advance(25);
      expect(log).toEqual([['m', 'x']]);
      await clock.advance(25);
      expect(log).toEqual([['m', 'x'], ['d']]);
    });
  });

  it('evictPage notifies the background now and the frozen page only on thaw', async () => {
    const { clock, runtime, accepted } = setup();
    const port = runtime.pageApi('p1').connect({ name: 'lock' });
    await clock.flush();
    const events = [];
    accepted[0].onDisconnect.addListener(() => events.push('bg-disconnect'));
    port.onDisconnect.addListener(() => events.push('page-disconnect'));
    clock.freeze('p1');
    runtime.evictPage('p1');
    await clock.flush();
    expect(events).toEqual(['bg-disconnect']);
    expect(() => port.postMessage({})).not.toThrow(); // page has not been told yet
    expect(clock.heldLabels('p1')).toEqual(['port-disconnect']);
    await clock.thaw('p1');
    expect(events).toEqual(['bg-disconnect', 'page-disconnect']);
    expect(() => port.postMessage({})).toThrow(/disconnected/i);
  });

  it('a throwing port listener is isolated: the others still run and flush resolves (I6)', async () => {
    const { clock, runtime, accepted } = setup();
    const port = runtime.pageApi('p1').connect({ name: 'x' });
    await clock.flush();
    const got = [];
    accepted[0].onMessage.addListener(() => { throw new Error('boom'); });
    accepted[0].onMessage.addListener((m) => got.push(m));
    port.onDisconnect.addListener(() => { throw new Error('dc-boom'); });
    port.onDisconnect.addListener(() => got.push('dc'));
    port.postMessage(1);
    await clock.flush();
    accepted[0].disconnect();
    await clock.flush();
    expect(got).toEqual([1, 'dc']);
    expect(clock.errors.map((e) => [e.ctxId, e.source, e.error.message])).toEqual([
      ['bg', 'port-listener', 'boom'], ['p1', 'port-listener', 'dc-boom'],
    ]);
  });

  it('delayMessages(dir, Infinity) never delivers on that lane, nor anything queued behind it (I4)', async () => {
    const { clock, runtime, accepted } = setup();
    const port = runtime.pageApi('p1').connect({ name: 'x' });
    await clock.flush();
    const got = [];
    accepted[0].onMessage.addListener((m) => got.push(m));
    accepted[0].onDisconnect.addListener(() => got.push('dc'));
    runtime.delayMessages('toBackground', Infinity);
    port.postMessage(1);
    runtime.delayMessages('toBackground', 0);
    port.postMessage(2);
    port.disconnect();
    await clock.advance(1e9);
    expect(got).toEqual([]);
  });

  it('kill then reconnect: the new background gets the new port and the old ctx hears nothing more', async () => {
    const clock = createFakeClock();
    const runtime = createRuntime({ clock });
    const wakes = [];
    runtime.onWake(() => wakes.push(clock.now()));
    const old = [];
    runtime.backgroundApi('bg#1').onConnect.addListener((p) => {
      old.push('connect');
      p.onMessage.addListener((m) => old.push(m));
    });
    const p1 = runtime.pageApi('p1').connect({ name: 'a' });
    await clock.flush();
    const pageLog = [];
    p1.onDisconnect.addListener(() => pageLog.push('dc'));
    runtime.killBackground();
    clock.discard('bg#1');
    await clock.flush();
    expect(pageLog).toEqual(['dc']);
    const p2 = runtime.pageApi('p1').connect({ name: 'b' });
    p2.postMessage('hello');
    expect(wakes).toHaveLength(1);
    const fresh = [];
    runtime.backgroundApi('bg#2').onConnect.addListener((p) => p.onMessage.addListener((m) => fresh.push(m)));
    await clock.flush();
    expect(fresh).toEqual(['hello']);
    expect(old).toEqual(['connect']);
  });
});
