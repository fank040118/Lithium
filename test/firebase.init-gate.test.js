import { describe, it, expect, vi, afterEach } from 'vitest';
import { loadFirebaseModule } from './helpers/loadFirebaseModule.js';
import { jsonResponse, deferred } from './helpers/mockFetch.js';
import {
  setupSignedInFirebase, firestoreGetRoute, firestorePatchRoute, TEST_UID,
  patchStoredSync,
  storedBaseUid,
} from './helpers/setupSignedInFirebase.js';
import { canonLink } from './helpers/canonicalItems.js';
import { installUiMocks } from './helpers/uiMocks.js';
import { mountAuthDom } from './helpers/authDomFixture.js';
import { cleanupFbInitIntercepts, installFbInitEventTracking } from './helpers/fbInitIntercepts.js';
import { realSetTimeout, realClearTimeout, assignSeed } from './helpers/firebaseRealStore.js';
import { loadStoreModule, unloadStoreModule } from './helpers/loadStoreModule.js';
import { createInProcessLockClient } from './helpers/inProcessLockClient.js';
import { seedStoreRecords } from './helpers/seedStoreRecords.js';

// Stage 2 Task 13b (addendum A "统一谓词", review #2 I1 / #3 I2, check #4, review m16, ruling F7, D12):
// firebase.js while the store's load is still initializing (pendingInit), still loading, or before
// fbInit has read the sync view. Most cases drive the globals store double's status (setStatus +
// a `status` event, as the real store emits them); the D12 and F7 cases run the real store.

const CLOUD_TIME = '2024-06-02T00:00:00.000000Z';
const fields = (items, extra = {}) => ({ items, engines: [], selected_engine: 'google', clocks: [], grid_columns: 4, ...extra });

function cloudDoc(fb, docFields, updateTime = CLOUD_TIME) {
  const enc = {};
  for (const [k, v] of Object.entries(docFields)) enc[k] = fb._toFV(typeof v === 'string' || typeof v === 'number' ? v : JSON.stringify(v));
  return { updateTime, fields: enc };
}

// The cloud double: GET returns `doc` (null: 404), PATCH always succeeds; `log` records both.
function cloud() {
  const net = { doc: null, log: [] };
  net.routes = [
    firestoreGetRoute(async () => {
      net.log.push('GET');
      return net.doc ? jsonResponse(200, net.doc) : jsonResponse(404, {});
    }),
    firestorePatchRoute(async () => {
      net.log.push('PATCH');
      return jsonResponse(200, { updateTime: '2024-07-01T00:00:00.000000Z' });
    }),
  ];
  return net;
}

// Signed in over the globals store double, following its events; `status` overrides its status().
async function boot({ status = {}, baseline } = {}) {
  const fb = loadFirebaseModule();
  const net = cloud();
  const opts = { extraRoutes: net.routes };
  if (baseline !== undefined) opts.baseline = baseline;
  const { storage } = await setupSignedInFirebase(fb, opts);
  const store = globalThis.LithiumStore;
  store.setStatus(status);
  fb._subscribeStore();
  return { fb, net, storage, store };
}

const INITIALIZING = { load: 'initializing', pendingInit: 'migration' };
const DONE = { load: 'ok', pendingInit: null, readOnly: false, readOnlyReason: null, canWrite: true };

// Lets queued sync tasks run (real promises; the double has no lock).
async function settle() {
  for (let i = 0; i < 30; i += 1) await new Promise((resolve) => { realSetTimeout(resolve, 0); });
}

afterEach(() => {
  if (typeof globalThis._resetSession === 'function') globalThis._resetSession();
  cleanupFbInitIntercepts();
  vi.useRealTimers();
  vi.restoreAllMocks();
  unloadStoreModule();
  for (const name of ['LithiumStore', 'chrome', 'fetch', 'items', 'customEngines', 'selectedEngineId', 'clocks',
    'mainGridColumns', 'applyWallpaper', 'applyMainGridColumns', 'render', 'getSelectedEngine', 'onSyncConflict',
    'showToast', 't', 'showQuarantinePrompt']) {
    delete globalThis[name];
  }
  document.body.innerHTML = '';
});

describe('the pending pull (review #3 I2, check #4)', () => {
  it('fbInit with pendingInit records the pending pull instead of returning', async () => {
    installUiMocks();
    const { fb, net, store } = await boot({ status: INITIALIZING });
    mountAuthDom();
    installFbInitEventTracking();
    window.showSigninNotice = vi.fn();

    await fb.fbInit();
    await settle();
    expect(net.log).toEqual([]);

    store.setStatus(DONE);
    store.emit({ type: 'status' });
    await settle();
    expect(net.log).toEqual(['GET']);
  });

  it('startup pull skipped during pendingInit is re-run through _pullAfterSignIn after init', async () => {
    const { fb, net, store } = await boot({ status: INITIALIZING });
    net.doc = cloudDoc(fb, fields([canonLink('cloud')]));

    await fb._pullAfterSignIn({ trigger: 'startup' });
    expect(net.log).toEqual([]);

    store.setStatus(DONE);
    store.emit({ type: 'status' });
    await settle();
    expect(net.log).toEqual(['GET']);
    expect(globalThis.items).toEqual([canonLink('cloud')]);

    // Consumed once.
    store.emit({ type: 'status' });
    await settle();
    expect(net.log).toEqual(['GET']);
  });

  it('sign-in during pendingInit pulls (forced on account switch) after init', async () => {
    // The stored baseline is the cloud's current version (an auto pull would take the fast path and
    // keep the local data), but it belongs to another account: the re-run must be forced.
    const { fb, net, storage, store } = await boot({ status: INITIALIZING, baseline: CLOUD_TIME });
    patchStoredSync(storage, { baseUid: 'previous-account' });
    await fb._loadAuth();
    await fb._loadCloudBaseline();
    expect(fb._needsSwitchPull()).toBe(true);
    net.doc = cloudDoc(fb, fields([canonLink('cloud')]));

    await fb._pullAfterSignIn({ trigger: 'sign-in' });
    store.setStatus(DONE);
    store.emit({ type: 'status' });
    await settle();

    expect(net.log).toEqual(['GET']);
    expect(globalThis.items).toEqual([canonLink('cloud')]);
    expect(storedBaseUid(storage)).toBe(TEST_UID);
  });

  it('cloud-empty from the re-run pull schedules an upload', async () => {
    // A sign-in leaves the stored baseline Unknown (stage 3b A4-4 item 3b): the re-run pull GETs.
    const { fb, net, store } = await boot({ status: INITIALIZING, baseline: null });
    globalThis.items = [canonLink('local')]; // dirty: something to import

    await fb._pullAfterSignIn({ trigger: 'sign-in' });
    store.setStatus(DONE);
    store.emit({ type: 'status' });
    await settle();

    expect(net.log).toEqual(['GET']);
    expect(fb._getSyncDebugState().uploadScheduled).toBe(true);
  });

  it('pending pull is not consumed when init ends read-failed and runs once after recovery', async () => {
    const { fb, net, store } = await boot({ status: INITIALIZING });

    await fb._pullAfterSignIn({ trigger: 'startup' });
    store.setStatus({ load: 'read-failed', pendingInit: null, readOnly: true, readOnlyReason: 'read-failed', canWrite: false });
    store.emit({ type: 'status' });
    await settle();
    expect(net.log).toEqual([]);

    store.setStatus(DONE);
    store.emit({ type: 'status' });
    await settle();
    store.emit({ type: 'status' });
    await settle();
    expect(net.log).toEqual(['GET']);
  });

  it('status event arriving before the pending pull is recorded still triggers the re-run', async () => {
    const { fb, net, store } = await boot({ status: INITIALIZING });

    // The dequeue guard decides the skip synchronously inside this call; the status event then
    // comes before _pullAfterSignIn has seen the skip and recorded the pending pull.
    const pull = fb._pullAfterSignIn({ trigger: 'startup' });
    store.setStatus(DONE);
    store.emit({ type: 'status' });
    await pull;
    await settle();

    expect(net.log).toEqual(['GET']);
  });
});

describe('uploads and manual actions during pendingInit', () => {
  it('an automatic upload skipped during pendingInit is re-armed once after init', async () => {
    const { fb, net, store } = await boot({ status: INITIALIZING });
    globalThis.items = [canonLink('edit')];

    await expect(fb.syncToCloud()).resolves.toEqual({ ok: true, skipped: true, reason: 'store-initializing' });
    expect(fb._getSyncDebugState().uploadScheduled).toBe(false);

    store.setStatus(DONE);
    store.emit({ type: 'status' });
    await settle();
    expect(fb._getSyncDebugState().uploadScheduled).toBe(true);
    expect(net.log).toEqual([]);
  });

  it('manual sync and delete account during pendingInit show the initializing toast and are not run', async () => {
    const { showToast } = installUiMocks();
    const { fb, net, store } = await boot();
    mountAuthDom();
    globalThis.items = [canonLink('edit')];

    // A task queued before the initialization began (its GET held), then one queued behind it.
    const gate = deferred();
    net.doc = cloudDoc(fb, fields([canonLink('edit')]));
    const realFetch = globalThis.fetch;
    globalThis.fetch = async (url, options) => {
      if (url.includes('/documents/') && (!options || !options.method)) await gate.promise;
      return realFetch(url, options);
    };
    const first = fb._runPullTask({ mode: 'forced' });
    const queued = fb._runPullTask({ mode: 'forced' });
    await settle();
    store.setStatus(INITIALIZING);

    // Delete account is refused before it touches the queue or sets its flag.
    await fb._handleDeleteAccount();
    await expect(fb.fbDeleteAccount()).rejects.toThrow('store-initializing');
    expect(fb._getSyncDebugState().accountDeleting).toBe(false);
    gate.resolve();
    await first;
    await expect(queued).resolves.toMatchObject({ outcome: 'store-initializing' }); // not dropped

    await fb._handleSyncBtn('upload');
    await fb._handleSyncBtn('download');

    const initToasts = showToast.mock.calls.filter(([key]) => key === 'store.toast.initializing');
    expect(initToasts).toHaveLength(3);
    expect(showToast.mock.calls.some(([key]) => key === 'store.toast.readOnlyAction' || key === 'toast.accountDeleted')).toBe(false);
    // Nothing is redone after init.
    store.setStatus(DONE);
    store.emit({ type: 'status' });
    await settle();
    expect(net.log.filter((op) => op === 'PATCH')).toEqual([]);
  });

  it('the dequeue guard checks initializing before read-only', async () => {
    const { fb } = await boot({ status: { ...INITIALIZING, readOnly: true, canWrite: false } });

    await expect(fb.syncToCloud({ force: true })).resolves.toMatchObject({ reason: 'store-initializing' });
    await expect(fb._runPullTask({ mode: 'forced' })).resolves.toMatchObject({ outcome: 'store-initializing' });
  });
});

// Addendum B 0.5 (todo import-refused-followups item 1): choose-cloud's import into an empty cloud
// refused because the store started initializing during the task is uploaded once the store is
// writable again (an automatic upload, still under every _pushCore check). Choose-local refused the
// same way keeps its conflict for the user to retry. The store goes initializing on the task's
// second sync-view read (the dequeue guard's is the first): the pull's re-read after its GET, or
// choose-local's own §8 re-read.
describe('a conflict choice refused during initialization (0.5)', () => {
  async function bootConflict() {
    vi.useFakeTimers();
    installUiMocks();
    const booted = await boot();
    const { fb, net } = booted;
    globalThis.items = [canonLink('local')];
    net.doc = cloudDoc(fb, fields([canonLink('cloud')]));
    await fb.syncFromCloud();
    expect(fb.fbGetSyncConflict()).toMatchObject({ isAccountSwitch: false });
    net.log.length = 0;
    return booted;
  }
  // The n-th storage read of the tasks (stage 3b A2-6: readConsistent, the dequeue guard's first)
  // finds the store initializing.
  function initializeOnRead(store, n) {
    const real = store.readConsistent;
    let reads = 0;
    store.readConsistent = async () => {
      reads += 1;
      if (reads === n) store.setStatus(INITIALIZING);
      return real();
    };
  }
  async function finishInit(store) {
    store.setStatus(DONE);
    store.emit({ type: 'status' });
    await vi.advanceTimersByTimeAsync(0);
    await settle();
  }

  it('an import refused during initialization uploads once the store is writable', async () => {
    const { fb, net, store } = await bootConflict();
    net.doc = null;
    initializeOnRead(store, 2);

    await expect(fb.fbResolveSyncConflict('cloud')).resolves.toEqual({ ok: false, code: 'store-initializing' });
    expect(net.log).toEqual(['GET']);
    expect(fb.fbGetSyncConflict()).toBeNull();
    expect(fb._getSyncDebugState().uploadScheduled).toBe(false);

    await finishInit(store);
    expect(fb._getSyncDebugState().uploadScheduled).toBe(true);
    await vi.advanceTimersByTimeAsync(2100);
    await settle();
    expect(net.log).toEqual(['GET', 'PATCH']);
    expect(fb._isDirty()).toBe(false);
  });

  // D18: on an account switch the user picks a side. Since 0.9 choose-cloud never imports into the
  // switch's empty cloud (the switch-empty conflict is asked again); the flag's own fallback (the
  // task began on a switch: no re-arm) is reached here through a pull stubbed to cloud-empty.
  it('a switch import refused during initialization is not replayed automatically', async () => {
    const { fb, net, store, storage } = await bootConflict();
    // The conflict becomes a switch one: another baseline account, and the stored pending dropped
    // (stage 4: a pull on the same cloud version keeps a stored pending as it is, A1-3 step 2; in a
    // real switch the new session starts without one, B-4).
    patchStoredSync(storage, { baseUid: 'account-a', pending: null });
    await fb._loadCloudBaseline();
    await fb._runPullTask({ mode: 'forced' });
    expect(fb.fbGetSyncConflict()).toMatchObject({ isAccountSwitch: true, cloudState: 'doc' });
    net.log.length = 0;

    // The real flow: the emptied cloud is asked about again, nothing is imported or re-armed.
    net.doc = null;
    initializeOnRead(store, 2);
    await expect(fb.fbResolveSyncConflict('cloud')).resolves.toEqual({ ok: false, code: 'cloud-changed' });
    expect(fb.fbGetSyncConflict()).toMatchObject({ isAccountSwitch: true, cloudState: 'not-found' });
    await finishInit(store);
    await vi.advanceTimersByTimeAsync(2100);
    await settle();
    expect(net.log).toEqual(['GET']);

    // The fallback: an import refused while initializing in a task that began on a switch.
    const realPull = globalThis._pullCore;
    globalThis._pullCore = async () => {
      store.setStatus(INITIALIZING);
      return { applied: false, outcome: 'cloud-empty', cloud: 'not-found' };
    };
    try {
      await expect(fb.fbResolveSyncConflict('cloud')).resolves.toEqual({ ok: false, code: 'store-initializing' });
    } finally {
      globalThis._pullCore = realPull;
    }
    // Not set at all (the re-arm's own switch and conflict checks would hide it otherwise).
    expect(fb._getSyncDebugState().uploadDeferredForInit).toBe(false);
    await finishInit(store);
    expect(fb._getSyncDebugState().uploadScheduled).toBe(false);
    await vi.advanceTimersByTimeAsync(2100);
    await settle();
    expect(net.log).toEqual(['GET']);
  });

  it('a choose-local refused during initialization keeps the conflict for the user', async () => {
    const { fb, net, store } = await bootConflict();
    initializeOnRead(store, 2);

    await expect(fb.fbResolveSyncConflict('local')).resolves.toEqual({ ok: false, code: 'store-initializing' });
    expect(net.log).toEqual([]);

    await finishInit(store);
    await vi.advanceTimersByTimeAsync(2100);
    await settle();
    expect(fb._getSyncDebugState().uploadScheduled).toBe(false);
    expect(net.log).toEqual([]);
    expect(fb.fbGetSyncConflict()).not.toBeNull();
    // The user retries.
    await expect(fb.fbResolveSyncConflict('local')).resolves.toEqual({ ok: true });
    expect(net.log).toEqual(['PATCH']);
  });
});

describe('D12: a lossy pendingInit never uploads (real store)', () => {
  it('lossy pendingInit never uploads', async () => {
    const fb = loadFirebaseModule();
    const net = cloud();
    const { storage } = await setupSignedInFirebase(fb, { store: false, extraRoutes: net.routes });
    assignSeed(storage._data, seedStoreRecords(fields([canonLink('a'), { id: 'x', type: 'mystery', name: 'Future' }]), { dirty: true }), { keepSignedInBaseline: true });
    // Another page holds the data lock: the load's lossy initialization times out and waits.
    const lockClient = createInProcessLockClient({ setTimeout: realSetTimeout, clearTimeout: realClearTimeout, waitTimeout: 30 });
    await lockClient.acquire('data', { holderId: 'other-page' });
    const store = loadStoreModule({ storage: storage.storage, lockClient });
    await store.load();
    await fb._loadAuth();
    expect(store.status().pendingInit).toBe('lossy');
    await fb._loadCloudBaseline();
    fb._subscribeStore();

    await expect(fb.syncToCloud()).resolves.toMatchObject({ skipped: true, reason: 'store-initializing' });
    await expect(fb.syncToCloud({ force: true })).resolves.toMatchObject({ skipped: true, reason: 'store-initializing' });
    expect(net.log).toEqual([]);
  });
});

describe('ruling F7, the sync part', () => {
  it('commit and sync tasks before load resolves are refused', async () => {
    const fb = loadFirebaseModule();
    const net = cloud();
    // Signed in from a store that read lithium_auth (the globals double); the real store module
    // replaces it below, not loaded yet.
    const { storage } = await setupSignedInFirebase(fb, { extraRoutes: net.routes });
    assignSeed(storage._data, seedStoreRecords(fields([canonLink('a')]), { dirty: true }), { keepSignedInBaseline: true });
    const store = loadStoreModule({ storage: storage.storage, lockClient: createInProcessLockClient({ setTimeout: realSetTimeout, clearTimeout: realClearTimeout }) });
    expect(store.status().canWrite).toBe(false);

    await expect(fb.syncToCloud({ force: true })).resolves.toMatchObject({ skipped: true, reason: 'storage-read-only' });
    await expect(fb._runPullTask({ mode: 'forced' })).resolves.toMatchObject({ outcome: 'storage-read-only' });
    expect(net.log).toEqual([]);
    await store.load();
  });
});

describe('the readiness gate (S-L5, review m16)', () => {
  function bootForInit({ readSyncView } = {}) {
    installUiMocks();
    return (async () => {
      const booted = await boot();
      mountAuthDom();
      installFbInitEventTracking();
      window.showSigninNotice = vi.fn();
      if (readSyncView) booted.store.readSyncView = readSyncView(booted.store.readSyncView);
      return booted;
    })();
  }

  it('data events before fbInit finished reading the sync view are deferred, not lost', async () => {
    const gate = deferred();
    const { fb, net, store } = await bootForInit({ readSyncView: (real) => async () => { await gate.promise; return real(); } });
    net.doc = cloudDoc(fb, fields([canonLink('edit')]));
    // Internal calls resolve through the global object (classic script). Each call notes how many
    // cloud requests had been made by then.
    const schedule = vi.fn(() => net.log.length);
    globalThis.scheduleSyncToCloud = schedule;

    const init = fb.fbInit();
    await settle();
    // An own edit while the sync view is still being read.
    globalThis.items = [canonLink('edit')];
    store.emit({ type: 'data', source: 'self', kind: 'edit', cid: 'x' });
    expect(schedule).not.toHaveBeenCalled();

    gate.resolve();
    await init;
    // Judged once the read succeeded, before the startup pull's GET.
    expect(schedule).toHaveBeenCalled();
    expect(schedule.mock.results[0].value).toBe(0);
  });

  it('a sync view read that throws starts no sync task until the store\'s next status event', async () => {
    let fail = true;
    const { fb, net, store } = await bootForInit({
      readSyncView: (real) => async () => { if (fail) throw new Error('read failed'); return real(); },
    });
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    net.doc = cloudDoc(fb, fields([canonLink('cloud')]));

    await fb.fbInit();
    await settle();
    expect(net.log).toEqual([]);
    await expect(fb._runPullTask({ mode: 'forced' })).resolves.toMatchObject({ outcome: 'storage-unavailable' });

    fail = false;
    store.emit({ type: 'status' });
    await settle();
    expect(net.log).toEqual(['GET']); // the startup pull, held back until the read succeeded
  });
});

// Ruling R-T13f: a steady page never emits a status event, so a failed first read of the sync view
// is retried by other means as well.
describe('sync view read retry without a status event (R-T13f)', () => {
  async function bootFailingOnce() {
    installUiMocks();
    const booted = await boot();
    mountAuthDom();
    installFbInitEventTracking();
    window.showSigninNotice = vi.fn();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const real = booted.store.readSyncView;
    let failures = 1;
    booted.store.readSyncView = async () => {
      if (failures > 0) {
        failures -= 1;
        throw new Error('read failed');
      }
      return real();
    };
    return booted;
  }

  it('a steady ok page whose first read failed recovers auto sync on the backoff timer', async () => {
    vi.useFakeTimers();
    const { fb, net } = await bootFailingOnce();
    net.doc = cloudDoc(fb, fields([canonLink('cloud')]));

    await fb.fbInit();
    await vi.advanceTimersByTimeAsync(0);
    expect(net.log).toEqual([]);

    await vi.advanceTimersByTimeAsync(2000);
    for (let i = 0; i < 10; i += 1) await vi.advanceTimersByTimeAsync(0);
    expect(net.log).toEqual(['GET']); // the startup pull it held back
  });

  it('a deferred data event retries the read and then judges the edit', async () => {
    const { fb, store } = await bootFailingOnce();
    const schedule = vi.fn();
    await fb.fbInit();
    globalThis.scheduleSyncToCloud = schedule;

    globalThis.items = [canonLink('edit')];
    store.emit({ type: 'data', source: 'self', kind: 'edit', cid: 'x' });
    await settle();

    expect(schedule).toHaveBeenCalled();
  });

  it('a manual pull retries the read and runs when it succeeds', async () => {
    const { fb, net } = await bootFailingOnce();
    const { showToast } = installUiMocks();
    await fb.fbInit();
    net.log.length = 0;
    net.doc = cloudDoc(fb, fields([canonLink('cloud')]));

    await fb._handleSyncBtn('download');

    expect(net.log[0]).toBe('GET');
    expect(showToast).not.toHaveBeenCalledWith('toast.syncStorageUnavailable', 'error');
  });
});

// Ruling R-T13g: the startup pull of a page read-only at fbInit runs once the store recovers.
describe('a read-only page at fbInit (R-T13g)', () => {
  it('records the startup pull and runs it once the store recovers to writable', async () => {
    installUiMocks();
    const { fb, net, store } = await boot({
      status: { load: 'read-failed', readOnly: true, readOnlyReason: 'read-failed', canWrite: false },
    });
    mountAuthDom();
    installFbInitEventTracking();
    window.showSigninNotice = vi.fn();

    await fb.fbInit();
    await settle();
    expect(net.log).toEqual([]);

    store.setStatus(DONE);
    store.emit({ type: 'status' });
    await settle();
    expect(net.log).toEqual(['GET']);
  });
});

// Review 13b Minor 4: the pending pull consumed after a REAL initialization completes.
describe('the pending pull after a real lock-timeout initialization', () => {
  it('runs once after the store\'s retry completes the initialization', async () => {
    vi.useFakeTimers();
    const fb = loadFirebaseModule();
    const net = cloud();
    const { storage } = await setupSignedInFirebase(fb, { store: false, extraRoutes: net.routes });
    storage._data.startpage_items = [canonLink('legacy')];
    const lockClient = createInProcessLockClient({ setTimeout: realSetTimeout, clearTimeout: realClearTimeout, waitTimeout: 30 });
    const held = await lockClient.acquire('data', { holderId: 'other-page' });
    const store = loadStoreModule({ storage: storage.storage, lockClient });
    await store.load();
    await fb._loadAuth();
    expect(store.status().pendingInit).toBe('migration');
    await fb._loadCloudBaseline();
    fb._subscribeStore();
    net.doc = cloudDoc(fb, fields([canonLink('cloud')]));

    await fb._pullAfterSignIn({ trigger: 'startup' });
    expect(net.log).toEqual([]);

    held.release();
    await vi.advanceTimersByTimeAsync(1000); // the store's first init retry (RECONNECT_BACKOFF_MS[0])
    for (let i = 0; i < 200 && net.log.length === 0; i += 1) {
      await new Promise((resolve) => { realSetTimeout(resolve, 2); });
      await vi.advanceTimersByTimeAsync(0);
    }
    expect(store.status().pendingInit).toBeNull();
    expect(net.log).toEqual(['GET']);
  });
});
