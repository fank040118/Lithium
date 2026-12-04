import { describe, it, expect, vi } from 'vitest';
import { createWorld, readNewtabScripts, seededRandom } from './world.js';
import { createCloudDouble } from './cloudDouble.js';

// World-based tests boot whole pages; under a loaded machine the 5 s default flakes.
vi.setConfig({ testTimeout: 30000 });

const BG_STUB = `
const api = globalThis.browser ?? globalThis.chrome;
globalThis.bootCount = (globalThis.bootCount || 0) + 1;
api.runtime.onConnect.addListener((port) => {
  port.onDisconnect.addListener(() => { (globalThis.discs = globalThis.discs || []).push('disconnect'); });
  port.onMessage.addListener(async () => {
    const cur = (await api.storage.session.get('n')).n || 0;
    await api.storage.session.set({ n: cur + 1 });
    port.postMessage({ n: cur + 1 });
  });
});
`;

const CONNECT_AND_COUNT = `
globalThis.got = [];
globalThis.port = chrome.runtime.connect({ name: 'stub' });
port.onMessage.addListener((m) => got.push(m));
port.postMessage({});
`;

describe('world', () => {
  it('two pages share local storage and both receive change events', async () => {
    const world = createWorld();
    const a = await world.openPage();
    const b = await world.openPage();
    const listener = 'globalThis.events = []; chrome.storage.onChanged.addListener((c, area) => events.push([c, area]));';
    a.run(listener);
    b.run(listener);
    a.run("chrome.storage.local.set({ shared_key: 'v1' })");
    await world.clock.flush();
    const expected = JSON.stringify([[{ shared_key: { newValue: 'v1' } }, 'local']]);
    expect(a.run('JSON.stringify(events)')).toBe(expected);
    expect(b.run('JSON.stringify(events)')).toBe(expected);
    expect(world.storage.dump().shared_key).toBe('v1');
    expect(world.storage.listenerErrors).toEqual([]);
    expect(a.id).not.toBe(b.id);
    expect(world.pages).toEqual([a, b]);
  });

  it('real newtab scripts run without top-level errors and are attributed in the write log', async () => {
    const world = createWorld();
    const page = await world.openPage();
    expect(page.errors).toEqual([]);
    expect(page.run("typeof items !== 'undefined' && typeof fbInit === 'function'")).toBe(true);
    // Init's own writes must be attributed to the repo script that made them (vm filename).
    const writes = world.storage.writes.filter((w) => w.area === 'local' && w.op === 'set');
    expect(writes.length).toBeGreaterThan(0);
    // The store's first-load write (stage 2: lithium_data; firebase.js no longer writes rev keys).
    const first = writes.find((w) => w.keys.includes('lithium_data'));
    expect(first).toBeDefined();
    expect(first.file).toMatch(/^store(-[\w]+)?\.js$/);
    expect(first.ctxId).toBe(page.id);
    expect(world.storage.writes.every((w) => /^[\w.-]+\.js$/.test(w.file))).toBe(true);
  });

  it('classic scripts share top-level let across files', async () => {
    const world = createWorld();
    const page = await world.openPage({ scripts: [] });
    page.run('let x = 1');
    page.run('globalThis.y = x + 1');
    expect(page.run('globalThis.y')).toBe(2);
  });

  it('newtab scripts list is read from newtab.html', async () => {
    expect(readNewtabScripts()).toEqual([
      'i18n.js', 'i18n.zh.js', 'i18n.en.js', 'lock-params.js', 'store-normalize.js', 'store-records.js', 'store-lock-client.js', 'store-migrate.js', 'store-load.js', 'store-events.js', 'store-writers.js', 'store-sync.js', 'store-cloud-writes.js', 'store-auth.js', 'store.js', 'mutations.js', 'firebase.js', 'iconCache.js', 'weather.js', 'app.js',
    ]);
    const world = createWorld();
    const page = await world.openPage();
    expect(page.scripts).toEqual(readNewtabScripts());
  });

  it('page hide/show toggles visibilityState and fires visibilitychange', async () => {
    const world = createWorld();
    const page = await world.openPage({ scripts: [] });
    page.run('globalThis.seen = []; document.addEventListener("visibilitychange", () => seen.push(document.visibilityState));');
    expect(page.window.document.visibilityState).toBe('visible');
    page.hide();
    expect(page.window.document.visibilityState).toBe('hidden');
    expect(page.window.document.hidden).toBe(true);
    page.show();
    expect(page.window.document.visibilityState).toBe('visible');
    expect(page.run('JSON.stringify(seen)')).toBe('["hidden","visible"]');
  });

  it('bfcache leave/restore fires pagehide/pageshow with persisted', async () => {
    const world = createWorld();
    world.startBackground({ source: BG_STUB });
    const page = await world.openPage({ scripts: [] });
    page.run('globalThis.log = [];'
      + 'window.addEventListener("pagehide", (e) => log.push("pagehide:" + e.persisted));'
      + 'window.addEventListener("pageshow", (e) => log.push("pageshow:" + e.persisted));');
    page.run(CONNECT_AND_COUNT);
    await world.clock.flush();
    expect(page.run('JSON.stringify(got)')).toBe('[{"n":1}]');

    page.run('port.onDisconnect.addListener(() => log.push("port-disconnect"));');
    page.bfcacheLeave();
    expect(world.clock.isFrozen(page.id)).toBe(true);
    await world.clock.flush();
    // Chrome closes the ports on bfcache entry: the background hears now, the frozen page does not.
    expect(world.backgroundContext.discs).toEqual(['disconnect']);
    expect(page.run('JSON.stringify(log)')).toBe('["pagehide:true"]');
    expect(() => page.run('port.postMessage({})')).not.toThrow();

    await page.bfcacheRestore();
    expect(world.clock.isFrozen(page.id)).toBe(false);
    // The held onDisconnect runs on thaw, before pageshow; only then is the port dead.
    expect(page.run('JSON.stringify(log)')).toBe('["pagehide:true","port-disconnect","pageshow:true"]');
    expect(() => page.run('port.postMessage({})')).toThrow(/disconnected/i);
  });

  it('bfcacheLeave can keep ports (Firefox)', async () => {
    const world = createWorld();
    world.startBackground({ source: BG_STUB });
    const page = await world.openPage({ scripts: [] });
    page.run(CONNECT_AND_COUNT);
    await world.clock.flush();
    page.bfcacheLeave({ disconnectPorts: false });
    expect(() => page.run('port.postMessage({})')).not.toThrow();
  });

  it('background stub context receives page connect and survives restart with session data', async () => {
    const world = createWorld({ coldStartMs: 50 });
    world.startBackground({ source: BG_STUB });
    expect(world.backgroundContext).not.toBeNull();
    const page = await world.openPage({ scripts: [] });
    page.run(CONNECT_AND_COUNT);
    await world.clock.flush();
    expect(page.run('JSON.stringify(got)')).toBe('[{"n":1}]');
    expect(world.session.dump()).toEqual({ n: 1 });

    world.killBackground();
    expect(world.backgroundContext).toBeNull();
    await world.clock.flush();
    // New connect wakes the background after coldStartMs; session data survived.
    page.run(CONNECT_AND_COUNT);
    await world.clock.flush();
    expect(world.backgroundContext).toBeNull();
    await world.clock.advance(50);
    expect(world.backgroundContext).not.toBeNull();
    expect(page.run('JSON.stringify(got)')).toBe('[{"n":2}]');
    expect(world.session.dump()).toEqual({ n: 2 });
    // The old incarnation's listeners were dropped: exactly one boot in the live context.
    expect(world.backgroundContext.bootCount).toBe(1);
  });

  it('startBackground without a source runs the repo background.js (imports lock-params.js)', () => {
    const world = createWorld();
    const ctx = world.startBackground();
    expect(typeof ctx.LithiumLockBroker).toBe('object');
    expect(Object.isFrozen(ctx.LITHIUM_LOCK_PARAMS)).toBe(true);
  });

  it('connect while the background cannot start leaves the port pending without throwing', async () => {
    const world = createWorld();
    world.blockBackgroundStart();
    const page = await world.openPage({ scripts: [] });
    page.run(CONNECT_AND_COUNT);
    await world.clock.flush();
    expect(page.run('JSON.stringify(got)')).toBe('[]');
    // Starting a background later establishes the pending port.
    world.startBackground({ source: BG_STUB });
    await world.clock.flush();
    expect(page.run('JSON.stringify(got)')).toBe('[{"n":1}]');
  });

  it('background importScripts runs repo files in the same context', async () => {
    const world = createWorld();
    world.startBackground({ source: "importScripts('weather.js'); globalThis.imported = typeof LithiumWeather;" });
    expect(world.backgroundContext.imported).toBe('object');
    const world2 = createWorld();
    expect(() => world2.startBackground({ source: "importScripts('nope.js')" })).toThrow(/nope\.js/);
  });

  it('restartBrowser closes pages and background, clears session, keeps local', async () => {
    const world = createWorld();
    world.startBackground({ source: BG_STUB });
    const page = await world.openPage({ scripts: [] });
    page.run("chrome.storage.local.set({ keep: 1 })");
    page.run(CONNECT_AND_COUNT);
    await world.clock.flush();
    expect(world.session.dump()).toEqual({ n: 1 });
    world.restartBrowser();
    expect(world.pages).toEqual([]);
    expect(world.backgroundContext).toBeNull();
    expect(world.session.dump()).toEqual({});
    expect(world.storage.dump()).toEqual({ keep: 1 });
  });

  it('page.close removes the page and ignores its later timers', async () => {
    const world = createWorld();
    const page = await world.openPage({ scripts: [] });
    page.run('globalThis.fired = 0; setTimeout(() => { fired += 1; }, 100);');
    const win = page.window;
    page.close();
    expect(world.pages).toEqual([]);
    await world.clock.advance(200);
    expect(win.fired).toBe(0);
  });

  it('fetch is offline-rejecting without a cloud and cloud.fetch when given', async () => {
    const world = createWorld();
    const page = await world.openPage({ scripts: [] });
    page.run('globalThis.res = null; fetch("https://example.invalid/x").catch((e) => { res = e.name + ":" + e.message; });');
    await world.clock.flush();
    expect(page.run('res')).toBe('TypeError:Failed to fetch');

    const calls = [];
    const cloud = { fetch: async (url) => { calls.push(url); return { ok: true, status: 200, json: async () => ({}) }; } };
    const world2 = createWorld({ cloud });
    expect(world2.cloud).toBe(cloud);
    const p2 = await world2.openPage({ scripts: [] });
    p2.run('fetch("https://example.invalid/y")');
    await world2.clock.flush();
    expect(calls).toEqual(['https://example.invalid/y']);
  });

  it('firefox mode exposes both browser and chrome; chrome mode only chrome', async () => {
    const ff = await createWorld({ storageMode: 'firefox' }).openPage({ scripts: [] });
    expect(ff.run("typeof browser + ',' + typeof chrome")).toBe('object,object');
    const ch = await createWorld().openPage({ scripts: [] });
    expect(ch.run("typeof browser + ',' + typeof chrome")).toBe('undefined,object');
    expect(ch.run('chrome.runtime.id')).toBe('lithium-test');
    expect(ch.run('chrome.extension.inIncognitoContext')).toBe(false);
    const inc = await createWorld().openPage({ scripts: [], incognito: true });
    expect(inc.run('chrome.extension.inIncognitoContext')).toBe(true);
  });

  it('seedLocalStorage populates the page localStorage', async () => {
    const page = await createWorld().openPage({ scripts: [], seedLocalStorage: { legacy: 'x' } });
    expect(page.run("localStorage.getItem('legacy')")).toBe('x');
    expect(page.run("localStorage.getItem('nothing')")).toBe(null);
  });

  it('freeze holds storage events until thaw', async () => {
    const world = createWorld();
    const a = await world.openPage({ scripts: [] });
    const b = await world.openPage({ scripts: [] });
    b.run('globalThis.n = 0; chrome.storage.onChanged.addListener(() => { n += 1; });');
    b.freeze();
    a.run("chrome.storage.local.set({ k: 1 })");
    await world.clock.flush();
    expect(b.run('n')).toBe(0);
    await b.thaw();
    expect(b.run('n')).toBe(1);
  });
});

const PORT_AND_GET = `
  globalThis.log = [];
  globalThis.port = chrome.runtime.connect({ name: 'p' });
  port.onDisconnect.addListener(() => log.push('disconnect'));
  globalThis.doGet = () => chrome.storage.local.get('k').then((r) => log.push('get:' + r.k));
`;

describe('world: frozen pages settle nothing until thaw (spec §10.1, C1)', () => {
  for (const [order, expected] of [
    [['storage-resolve', 'port-disconnect'], ['get:1', 'disconnect']],
    [['port-disconnect', 'storage-resolve'], ['disconnect', 'get:1']],
  ]) {
    it(`get callback vs onDisconnect on thaw: ${order.join(' > ')}`, async () => {
      const world = createWorld();
      world.startBackground({ source: 'chrome.runtime.onConnect.addListener((p) => { globalThis.bgPort = p; });' });
      const page = await world.openPage({ scripts: [] });
      page.run(PORT_AND_GET);
      await world.clock.flush();
      world.storage.seed({ k: 1 });
      page.freeze();
      page.run('doGet()');
      await world.clock.flush();
      world.backgroundContext.bgPort.disconnect();
      await world.clock.advance(100);
      expect(page.run('JSON.stringify(log)')).toBe('[]');
      await page.thaw({ order });
      await world.clock.flush();
      expect(JSON.parse(page.run('JSON.stringify(log)'))).toEqual(expected);
      world.assertNoErrors();
    });
  }

  it('fetch and Response.json in a frozen page settle only on thaw', async () => {
    const world = createWorld({ cloud: (clock) => createCloudDouble({ clock }) });
    world.cloud.setDoc('test-uid', { items: [] });
    const page = await world.openPage({ scripts: [] });
    page.run(`globalThis.steps = [];
      globalThis.go = async () => {
        const res = await fetch('https://firestore.googleapis.com/v1/projects/p/databases/(default)/documents/users/test-uid/data/settings');
        steps.push('fetch:' + res.status);
        await res.json();
        steps.push('json');
      };`);
    page.freeze();
    page.run('go()');
    await world.clock.advance(1000);
    expect(page.run('steps.length')).toBe(0);
    expect(world.clock.heldLabels(page.id)).toEqual(['fetch-resolve']);
    await page.thaw();
    await world.clock.flush();
    expect(JSON.parse(page.run('JSON.stringify(steps)'))).toEqual(['fetch:401', 'json']); // no id token: any settled response will do
  });

  it('a hung cloud request neither settles nor blocks flush', async () => {
    const world = createWorld({ cloud: (clock) => createCloudDouble({ clock }) });
    world.cloud.hangNext('GET');
    const page = await world.openPage({ scripts: [] });
    page.run(`globalThis.done = 0; fetch('https://firestore.googleapis.com/v1/projects/p/databases/(default)/documents/users/test-uid/data/settings').then(() => { done = 1; });`);
    await world.clock.advance(60000);
    expect(page.run('done')).toBe(0);
  });
});

describe('world: dead contexts run no more code (I1)', () => {
  it("a killed background's in-flight await chain does not write storage.session", async () => {
    const world = createWorld();
    world.startBackground({ source: `
      chrome.runtime.onConnect.addListener(async () => {
        await chrome.storage.session.get('x');
        await crypto.subtle.digest('SHA-256', new TextEncoder().encode('x'.repeat(100000)));
        await chrome.storage.session.set({ zombie: Date.now() });
      });` });
    const firstId = world.backgroundId;
    const page = await world.openPage({ scripts: [] });
    page.run("chrome.runtime.connect({ name: 'p' })");
    await world.clock.drainDeliveries(); // the chain is now waiting on the digest (real async work)
    world.killBackground();
    await world.clock.flush();
    expect(world.session.dump()).toEqual({});
    expect(world.storage.writes).toEqual([]);
    expect(world.clock.isDiscarded(firstId)).toBe(true);
  });

  it("a closed page's in-flight await chain does not write storage.local", async () => {
    const world = createWorld();
    const page = await world.openPage({ scripts: [] });
    page.run("(async () => { await chrome.storage.local.get('a'); await chrome.storage.local.get('a'); await chrome.storage.local.set({ afterClose: 1 }); })()");
    page.close();
    await world.clock.flush();
    expect(world.storage.dump()).toEqual({});
  });

  it('each background incarnation has its own context id', async () => {
    const world = createWorld();
    world.startBackground({ source: "chrome.storage.session.set({ boot: 1 });" });
    const first = world.backgroundId;
    await world.clock.flush();
    world.killBackground();
    world.startBackground({ source: "chrome.storage.session.set({ boot: 2 });" });
    await world.clock.flush();
    expect(first).toBe('background#1');
    expect(world.backgroundId).toBe('background#2');
    expect(world.storage.writes.map((w) => w.ctxId)).toEqual(['background#1', 'background#2']);
  });
});

describe('world: background start can be blocked (I4)', () => {
  const SRC = 'chrome.runtime.onConnect.addListener((p) => p.postMessage("hi"));';
  const CONNECT = "globalThis.got = []; globalThis.port = chrome.runtime.connect({ name: 'p' }); port.onMessage.addListener((m) => got.push(m));";

  it('blockBackgroundStart keeps the connect pending; unblock starts after coldStartMs', async () => {
    const world = createWorld({ coldStartMs: 50 });
    world.startBackground({ source: SRC });
    world.killBackground();
    world.blockBackgroundStart();
    const page = await world.openPage({ scripts: [] });
    page.run(CONNECT);
    await world.clock.advance(10 * 60 * 1000);
    expect(world.backgroundContext).toBeNull();
    expect(page.run('got.length')).toBe(0);
    world.unblockBackgroundStart();
    await world.clock.advance(49);
    expect(world.backgroundContext).toBeNull();
    await world.clock.advance(1);
    expect(world.backgroundContext).not.toBeNull();
    expect(page.run('JSON.stringify(got)')).toBe('["hi"]');
  });

  it('coldStartMs Infinity never restarts the background on its own', async () => {
    const world = createWorld({ coldStartMs: Infinity });
    world.startBackground({ source: SRC });
    world.killBackground();
    const page = await world.openPage({ scripts: [] });
    page.run(CONNECT);
    await world.clock.advance(10 * 60 * 1000);
    expect(world.backgroundContext).toBeNull();
  });
});

describe('world: WebCrypto is clock-tracked (I5)', () => {
  it('flush waits for a digest -> storage.set chain', async () => {
    const world = createWorld();
    const page = await world.openPage({ scripts: [] });
    page.run("globalThis.done = 0; crypto.subtle.digest('SHA-256', new TextEncoder().encode('x'.repeat(100000))).then((buf) => chrome.storage.local.set({ h: buf.byteLength })).then(() => { done = 1; });");
    await world.clock.flush();
    expect(page.run('done')).toBe(1);
    expect(world.storage.dump()).toEqual({ h: 32 });
  });

  it('a digest in a frozen page settles on thaw ("crypto-resolve")', async () => {
    const world = createWorld();
    const page = await world.openPage({ scripts: [] });
    page.freeze();
    page.run("globalThis.done = 0; crypto.subtle.digest('SHA-256', new Uint8Array([1])).then(() => { done = 1; });");
    await world.clock.flush();
    expect(page.run('done')).toBe(0);
    expect(world.clock.heldLabels(page.id)).toEqual(['crypto-resolve']);
    await page.thaw();
    expect(page.run('done')).toBe(1);
  });

  it('the background has crypto and the service-worker globals stage 2 needs', async () => {
    const world = createWorld();
    const ctx = world.startBackground({ source: `
      globalThis.kinds = [typeof URL, typeof TextEncoder, typeof TextDecoder, typeof AbortController,
        typeof structuredClone, typeof queueMicrotask, typeof atob, typeof btoa, typeof crypto.randomUUID];
      crypto.subtle.digest('SHA-256', new TextEncoder().encode('a'))
        .then((b) => chrome.storage.session.set({ len: b.byteLength }));` });
    await world.clock.flush();
    expect(ctx.kinds.every((k) => k === 'function')).toBe(true);
    expect(world.session.dump()).toEqual({ len: 32 });
  });
});

describe('world: one error policy (I6)', () => {
  it('storage listener, port listener and timer errors all reach world.errors; flush still resolves', async () => {
    const world = createWorld();
    world.startBackground({ source: "chrome.runtime.onConnect.addListener((p) => { p.onMessage.addListener(() => { throw new Error('bg-port'); }); });" });
    const page = await world.openPage({ scripts: [] });
    page.run("chrome.storage.local.onChanged.addListener(() => { throw new Error('page-storage'); });");
    page.run("globalThis.p = chrome.runtime.connect({ name: 'p' }); p.postMessage(1); setTimeout(() => { throw new Error('page-timer'); }, 0);");
    world.storage.api('x').local.set({ a: 1 });
    await world.clock.flush();
    const seen = world.errors.map((e) => [e.ctxId, e.source, e.error.message]);
    expect(seen).toEqual(expect.arrayContaining([
      [page.id, 'storage-listener', 'page-storage'],
      ['background#1', 'port-listener', 'bg-port'],
      [page.id, 'uncaught', 'page-timer'],
    ]));
    expect(seen).toHaveLength(3);
    expect(() => world.assertNoErrors()).toThrow(/3 uncaught error/);
  });

  it('assertNoErrors passes on a clean world', async () => {
    const world = createWorld();
    await world.openPage({ scripts: [] });
    expect(() => world.assertNoErrors()).not.toThrow();
  });
});

describe('world: seedable randomness (m3)', () => {
  it('the same seed gives the same Math.random / randomUUID per context; no seed stays real', async () => {
    const draw = async (seed) => {
      const world = createWorld({ seed });
      const page = await world.openPage({ scripts: [] });
      return page.run('[Math.random(), crypto.randomUUID(), crypto.getRandomValues(new Uint8Array(4)).join()].join("|")');
    };
    const a = await draw(42);
    expect(await draw(42)).toBe(a);
    expect(await draw(43)).not.toBe(a);
    expect(a.split('|')[1]).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(createWorld({ seed: 7 }).seed).toBe(7);
    expect(createWorld().seed).toBeNull();
    const r = seededRandom(1);
    expect(seededRandom(1)()).toBe(r());
  });
});

