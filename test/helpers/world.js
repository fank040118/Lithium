import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { JSDOM, VirtualConsole } from 'jsdom';
import { createFakeClock } from './fakeClock.js';
import { createSharedStorage } from './sharedStorage.js';
import { createRuntime } from './runtimeDouble.js';

// Multi-page world (spec §10.1): several extension pages (JSDOM, classic scripts executed through
// node:vm so top-level let/const are shared like in a browser) plus an optional background vm
// context, all on one fake clock, one chrome.storage double and one runtime port double.

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const EXTENSION_ID = 'lithium-test';
const PAGE_URL = `chrome-extension://${EXTENSION_ID}/newtab.html`;
const BACKGROUND_ID = 'background';
const BACKGROUND_FILE = 'background.js';
const NO_BACKGROUND = 'background.js not present (stage 2)';

function readRoot(name) {
  return fs.readFileSync(path.join(ROOT, name), 'utf8');
}

function newtabDocument() {
  return new JSDOM(readRoot('newtab.html')).window.document;
}

// Resolved on every call so scripts added to newtab.html by later stages are picked up.
export function readNewtabScripts() {
  const doc = newtabDocument();
  return [...doc.querySelectorAll('script[src]')].map((s) => s.getAttribute('src'));
}

function newtabBodyHtml() {
  const doc = newtabDocument();
  doc.querySelectorAll('script').forEach((s) => s.remove());
  return doc.body.innerHTML;
}

function runScript(src, filename, context) {
  return new vm.Script(src, { filename }).runInContext(context);
}

// Wraps an onChanged-style event so the listeners a context registered can be dropped when it dies.
function trackEvent(ev, registry) {
  return {
    addListener(fn) { registry.push([ev, fn]); return ev.addListener(fn); },
    removeListener: (fn) => ev.removeListener(fn),
    hasListener: (fn) => ev.hasListener(fn),
  };
}

function trackedStorageApi(raw, registry) {
  return {
    local: { ...raw.local, onChanged: trackEvent(raw.local.onChanged, registry) },
    session: { ...raw.session, onChanged: trackEvent(raw.session.onChanged, registry) },
    onChanged: trackEvent(raw.onChanged, registry),
  };
}

function formatLog(args) {
  return args.map((a) => {
    if (typeof a === 'string') return a;
    if (a instanceof Error) return a.stack || a.message;
    try { return JSON.stringify(a); } catch { return String(a); }
  }).join(' ');
}

// Minimal Storage: JSDOM gives opaque-origin (chrome-extension://) pages no localStorage at all.
function createMemoryStorage(seed) {
  const map = new Map(Object.entries(seed).map(([k, v]) => [k, String(v)]));
  return {
    getItem: (k) => (map.has(String(k)) ? map.get(String(k)) : null),
    setItem: (k, v) => { map.set(String(k), String(v)); },
    removeItem: (k) => { map.delete(String(k)); },
    clear: () => { map.clear(); },
    key: (i) => [...map.keys()][i] ?? null,
    get length() { return map.size; },
  };
}

function define(target, name, value) {
  Object.defineProperty(target, name, { value, configurable: true, writable: true });
}

// `cloud` is a cloud double, or a factory `(clock) => cloud` for doubles that need the world's clock
// (createCloudDouble): the world creates the clock, so the factory is the way to share it.
export function createWorld({ storageMode = 'chrome', cloud: cloudOrFactory = null, coldStartMs = 0 } = {}) {
  if (storageMode !== 'chrome' && storageMode !== 'firefox') {
    throw new Error(`createWorld: unknown storageMode "${storageMode}"`);
  }
  const clock = createFakeClock();
  const cloud = typeof cloudOrFactory === 'function' ? cloudOrFactory(clock) : cloudOrFactory;
  const storage = createSharedStorage({ clock, sameValueEvents: storageMode });
  const session = storage.session;
  const runtime = createRuntime({ clock });
  const pages = [];
  let pageSeq = 0;
  let background = null; // { context, registry, gen, log }
  let lastBackgroundOpts = null; // what a cold start re-runs after the background was killed

  // No cloud double: network calls fail like an offline browser instead of reaching the real network.
  const worldFetch = cloud
    ? cloud.fetch
    : () => Promise.reject(new TypeError('Failed to fetch'));

  function buildChrome({ incognito, rawStorage, runtimeApi }) {
    return {
      storage: rawStorage,
      runtime: { ...runtimeApi, id: EXTENSION_ID },
      extension: { inIncognitoContext: incognito },
    };
  }

  function installApis(target, chromeApi) {
    target.chrome = chromeApi;
    if (storageMode === 'firefox') target.browser = chromeApi;
  }

  // Timer callbacks of a closed page / dead background must not run; uncaught errors are recorded.
  function guardTimers(target, isAlive, onError) {
    for (const name of ['setTimeout', 'setInterval']) {
      const orig = target[name];
      target[name] = (fn, ms, ...args) => orig(() => {
        if (!isAlive()) return;
        try { fn(...args); } catch (err) { onError(err); }
      }, ms);
    }
  }

  function installBrowserStubs(window) {
    // jsdom has no rAF without pretendToBeVisual; ride the fake clock (16 ms frames) so rendering is deterministic.
    window.requestAnimationFrame = (cb) => window.setTimeout(() => cb(clock.now()), 16);
    window.cancelAnimationFrame = (id) => window.clearTimeout(id);
  }

  async function openPage({ scripts = 'newtab', incognito = false, seedLocalStorage = {} } = {}) {
    const id = `page-${++pageSeq}`;
    const scriptList = scripts === 'newtab' ? readNewtabScripts() : [...scripts];
    const consoleLog = [];
    const errors = [];
    let closed = false;

    const virtualConsole = new VirtualConsole();
    for (const level of ['log', 'info', 'warn', 'error', 'debug']) {
      virtualConsole.on(level, (...args) => consoleLog.push(`[${level}] ${formatLog(args)}`));
    }
    virtualConsole.on('jsdomError', (err) => {
      errors.push(err);
      consoleLog.push(`[jsdomError] ${err.stack || err.message}`);
    });

    const dom = new JSDOM(
      `<!DOCTYPE html><html lang="zh-CN"><head><meta charset="UTF-8"></head><body>${newtabBodyHtml()}</body></html>`,
      { url: PAGE_URL, runScripts: 'outside-only', virtualConsole },
    );
    const { window } = dom;
    const context = dom.getInternalVMContext();
    // Let jsdom finish its own (real-time) load so scripts, like in a browser after load, see a
    // complete document and nothing is left that would fire outside the fake clock.
    if (window.document.readyState !== 'complete') {
      await new Promise((resolve) => window.addEventListener('load', resolve, { once: true }));
    }

    const recordError = (err) => {
      errors.push(err);
      consoleLog.push(`[uncaught] ${err && err.stack ? err.stack : String(err)}`);
    };
    const registry = [];
    const raw = trackedStorageApi(storage.api(id), registry);
    installApis(window, buildChrome({
      incognito,
      rawStorage: raw,
      runtimeApi: runtime.pageApi(id, { incognito, url: PAGE_URL }),
    }));
    define(window, 'fetch', worldFetch);
    define(window, 'crypto', globalThis.crypto);
    define(window, 'localStorage', createMemoryStorage(seedLocalStorage));
    clock.installInto(window, id);
    guardTimers(window, () => !closed, recordError);
    installBrowserStubs(window);

    let visibility = 'visible';
    Object.defineProperty(window.document, 'visibilityState', { get: () => visibility, configurable: true });
    Object.defineProperty(window.document, 'hidden', { get: () => visibility === 'hidden', configurable: true });
    const setVisibility = (state) => {
      visibility = state;
      window.document.dispatchEvent(new window.Event('visibilitychange'));
    };
    const pageTransition = (type) => {
      const Ctor = window.PageTransitionEvent || window.Event;
      const ev = new Ctor(type, { persisted: true });
      if (ev.persisted !== true) Object.defineProperty(ev, 'persisted', { value: true });
      window.dispatchEvent(ev);
    };

    for (const name of scriptList) {
      const file = path.join(ROOT, name);
      try {
        runScript(fs.readFileSync(file, 'utf8'), file, context);
      } catch (err) {
        // A browser reports a throwing classic script and carries on with the next one.
        recordError(err);
      }
    }

    const page = {
      id,
      window,
      document: window.document,
      scripts: scriptList,
      consoleLog,
      errors,
      run: (src) => runScript(src, '<page-run>', context),
      close() {
        if (closed) return;
        closed = true;
        runtime.closePage(id);
        for (const [ev, fn] of registry.splice(0)) ev.removeListener(fn);
        clock.freeze(id);
        const i = pages.indexOf(page);
        if (i >= 0) pages.splice(i, 1);
        window.close();
      },
      freeze: () => clock.freeze(id),
      thaw: (opts) => clock.thaw(id, opts),
      hide: () => setVisibility('hidden'),
      show: () => setVisibility('visible'),
      // Chrome closes a page's extension ports on bfcache entry: the background hears at once, the
      // page only on restore (E3 decides Firefox: pass false).
      bfcacheLeave({ disconnectPorts = true } = {}) {
        pageTransition('pagehide');
        // Frozen first so the page's own onDisconnect is held and runs on thaw, before pageshow.
        clock.freeze(id);
        if (disconnectPorts) runtime.evictPage(id);
      },
      async bfcacheRestore(opts) {
        await clock.thaw(id, opts);
        pageTransition('pageshow');
      },
    };
    pages.push(page);
    await clock.flush();
    return page;
  }

  function readBackgroundSource({ source, filename } = {}) {
    if (source !== undefined) return { source, filename: filename || path.join(ROOT, BACKGROUND_FILE) };
    const file = path.join(ROOT, BACKGROUND_FILE);
    if (!fs.existsSync(file)) throw new Error(NO_BACKGROUND);
    return { source: fs.readFileSync(file, 'utf8'), filename: file };
  }

  function startBackground(opts = {}) {
    if (background) return background.context;
    const { source, filename } = readBackgroundSource(opts);
    lastBackgroundOpts = opts.source !== undefined ? { source, filename } : null;

    const sandbox = {};
    const context = vm.createContext(sandbox);
    const gen = { alive: true };
    const registry = [];
    const log = [];
    background = { context, registry, gen, log };

    const recordError = (err) => log.push(`[uncaught] ${err && err.stack ? err.stack : String(err)}`);
    const rawApi = trackedStorageApi(storage.api(BACKGROUND_ID), registry);
    installApis(sandbox, buildChrome({
      incognito: false,
      rawStorage: rawApi,
      runtimeApi: runtime.backgroundApi(BACKGROUND_ID),
    }));
    sandbox.fetch = worldFetch;
    sandbox.crypto = globalThis.crypto;
    sandbox.console = {
      log: (...a) => log.push(`[log] ${formatLog(a)}`),
      info: (...a) => log.push(`[info] ${formatLog(a)}`),
      warn: (...a) => log.push(`[warn] ${formatLog(a)}`),
      error: (...a) => log.push(`[error] ${formatLog(a)}`),
      debug: (...a) => log.push(`[debug] ${formatLog(a)}`),
    };
    sandbox.importScripts = (...names) => {
      for (const name of names) {
        const file = path.join(ROOT, name);
        runScript(fs.readFileSync(file, 'utf8'), file, context);
      }
    };
    clock.installInto(sandbox, BACKGROUND_ID);
    guardTimers(sandbox, () => gen.alive, recordError);
    vm.runInContext('globalThis.self = globalThis', context);

    try {
      runScript(source, filename, context);
    } catch (err) {
      killBackground();
      throw err;
    }
    return context;
  }

  function killBackground() {
    runtime.killBackground();
    if (!background) return;
    background.gen.alive = false;
    for (const [ev, fn] of background.registry) ev.removeListener(fn);
    background = null;
  }

  function restartBrowser() {
    for (const page of [...pages]) page.close();
    killBackground();
    session.restartBrowser();
  }

  // A page connecting while no background runs wakes it after coldStartMs (fake clock). Stage 0 has
  // no background.js, so without a source remembered from startBackground({ source }) the wake is a
  // no-op: the connect simply stays pending until a test calls startBackground() itself.
  runtime.onWake(() => {
    clock.setTimeout(() => {
      if (background) return;
      try {
        startBackground(lastBackgroundOpts || {});
      } catch (err) {
        if (err.message !== NO_BACKGROUND) throw err;
      }
    }, coldStartMs);
  });

  return {
    clock,
    storage,
    session,
    runtime,
    cloud,
    pages,
    openPage,
    startBackground,
    killBackground,
    restartBrowser,
    get backgroundContext() { return background ? background.context : null; },
    get backgroundLog() { return background ? background.log : []; },
  };
}
