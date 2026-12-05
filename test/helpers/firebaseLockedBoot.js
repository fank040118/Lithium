import { vi } from 'vitest';
import { loadFirebaseModule } from './loadFirebaseModule.js';
import { jsonResponse } from './mockFetch.js';
import {
  setupSignedInFirebase, firestoreGetRoute, firestorePatchRoute, preconditionOf, tokenRoute, SEED_UPDATE_TIME,
} from './setupSignedInFirebase.js';
import { canonLink } from './canonicalItems.js';
import { realSetTimeout, realClearTimeout, assignSeed } from './firebaseRealStore.js';
import { loadStoreModule, unloadStoreModule } from './loadStoreModule.js';
import { createInProcessLockClient } from './inProcessLockClient.js';
import { seedStoreRecords } from './seedStoreRecords.js';
import { installUiMocks } from './uiMocks.js';

// firebase.js against the REAL store with the in-process lock double (real queues for the
// sync and data locks, on real timers), signed in as TEST_UID, and a recording Firestore double.
// Used by the sync lock and re-landing tests. Call disposeLockedBoot() in afterEach.

export const CLOUD_TIME = '2024-06-02T00:00:00.000000000Z';
export const PATCH_TIME = '2024-07-01T00:00:00.000000000Z';
export const LOCAL_ITEMS = [canonLink('local')];
export const CLOUD_ITEMS = [canonLink('cloud')];
export const fields = (items) => ({ items, engines: [], selected_engine: 'google', clocks: [], grid_columns: 8 });

export function firestoreDoc(fb, docFields, updateTime = CLOUD_TIME) {
  const enc = {};
  for (const [k, v] of Object.entries(docFields)) enc[k] = fb._toFV(typeof v === 'string' || typeof v === 'number' ? v : JSON.stringify(v));
  return { updateTime, fields: enc };
}

// The cloud: `doc` (null: 404), PATCHes checked against its updateTime. `onPatch(url, options)` may
// answer instead (or return undefined to fall through); `onGet()` runs (awaited) inside each GET.
export function cloud(fb) {
  const net = { doc: null, log: [], patches: [], onPatch: null, onGet: null };
  net.routes = [
    firestoreGetRoute(async () => {
      net.log.push('GET');
      if (net.onGet) await net.onGet();
      return net.doc ? jsonResponse(200, net.doc) : jsonResponse(404, {});
    }),
    firestorePatchRoute(async (url, options) => {
      net.log.push('PATCH');
      const body = JSON.parse(options.body);
      net.patches.push(body);
      if (net.onPatch) {
        const answer = await net.onPatch(url, options);
        if (answer !== undefined) return answer;
      }
      const pre = preconditionOf(url);
      const current = net.doc ? net.doc.updateTime : null;
      const ok = pre.exists === 'false' ? current === null : fb._sameUpdateTime(pre.updateTime, current);
      if (!ok) return jsonResponse(400, { error: { status: 'FAILED_PRECONDITION', message: 'FAILED_PRECONDITION' } });
      net.doc = { updateTime: PATCH_TIME, fields: body.fields };
      return jsonResponse(200, { updateTime: PATCH_TIME });
    }),
  ];
  return net;
}

let booted = null;

export function disposeLockedBoot() {
  vi.useRealTimers();
  if (booted) booted.lockClient.dispose();
  booted = null;
  unloadStoreModule();
  vi.restoreAllMocks();
}

// Signed in as TEST_UID with a Known baseline; the real store over `seed` (default: a dirty edit of
// LOCAL_ITEMS on a synced parent). `acquires` records every lock request ({ lock, holderId }).
// `onToken`: runs (awaited) inside the next token refresh (the upload's token await, where the upload re-reads the state it decided on).
// `beforeLoad({ lockClient, storage })`: runs (awaited) before the store's load, e.g. to hold the data
// lock so the load ends with lock-timeout (pendingInit).
export async function bootLocked({ seed, baseline = SEED_UPDATE_TIME, lockOptions = {}, onToken = null, beforeLoad = null } = {}) {
  const fb = loadFirebaseModule();
  const ui = installUiMocks();
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(console, 'info').mockImplementation(() => {});
  vi.spyOn(console, 'debug').mockImplementation(() => {});
  const net = cloud(fb);
  const routes = [...net.routes];
  const hooks = { token: onToken };
  const token = tokenRoute();
  routes.unshift({
    match: token.match,
    respond: async (...args) => {
      net.log.push('TOKEN');
      const run = hooks.token;
      hooks.token = null;
      if (run) await run();
      return token.respond(...args);
    },
  });
  const { storage } = await setupSignedInFirebase(fb, { store: false, baseline, extraRoutes: routes });
  assignSeed(storage._data, seed ?? seedStoreRecords(fields(LOCAL_ITEMS), { dirty: true }), { keepSignedInBaseline: true });
  const lockClient = createInProcessLockClient({ setTimeout: realSetTimeout, clearTimeout: realClearTimeout, ...lockOptions });
  const acquires = [];
  const realAcquire = lockClient.acquire.bind(lockClient);
  lockClient.acquire = (lock, opts) => {
    acquires.push({ lock, holderId: opts && opts.holderId });
    return realAcquire(lock, opts);
  };
  const store = loadStoreModule({ storage: storage.storage, lockClient });
  if (beforeLoad) await beforeLoad({ lockClient, storage });
  await store.load();
  await fb._loadAuth();
  await fb._loadCloudBaseline();
  fb._subscribeStore();
  booted = { fb, net, storage, store, lockClient, acquires, ui, hooks };
  return booted;
}

export async function until(cond, what = 'condition') {
  for (let i = 0; i < 500; i += 1) {
    if (cond()) return;
    await new Promise((resolve) => { realSetTimeout(resolve, 2); });
    if (vi.isFakeTimers()) await vi.advanceTimersByTimeAsync(0);
  }
  throw new Error(`timed out waiting for ${what}`);
}

export const tick = (ms = 5) => new Promise((resolve) => { realSetTimeout(resolve, ms); });
