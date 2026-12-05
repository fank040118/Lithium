import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { loadFirebaseModule } from './helpers/loadFirebaseModule.js';
import { loadStoreModule, unloadStoreModule } from './helpers/loadStoreModule.js';
import { jsonResponse } from './helpers/mockFetch.js';
import { mountAuthDom } from './helpers/authDomFixture.js';
import { installUiMocks } from './helpers/uiMocks.js';
import { cleanupFbInitIntercepts, installFbInitEventTracking } from './helpers/fbInitIntercepts.js';
import { setupSignedInFirebase, firestoreGetRoute, firestorePatchRoute } from './helpers/setupSignedInFirebase.js';
import { createInProcessLockClient } from './helpers/inProcessLockClient.js';
import { seedStoreRecords } from './helpers/seedStoreRecords.js';
import { assignSeed } from './helpers/firebaseRealStore.js';

// Stage 1 Task 5: firebase.js respects the store (spec §9 stage 1, §6.7, D11, D12, S-L6).
//   - a read-only page never syncs: no startup pull, every queued task skips with storage-read-only;
//   - a quarantined page pauses auto upload / auto pull ('quarantined'); a manual upload re-asks;
//   - lossy cloud data is quarantined (cloud raw backed up in the landing's one set, stage 2 Task 11)
//     instead of pruned and re-uploaded, never compares equal and never matches the in-flight snapshot.

const CLOUD_TIME = '2024-06-02T00:00:00.000000000Z';
const link = (id, over = {}) => ({ id, type: 'link', name: id.toUpperCase(), url: `https://${id}.test`, icon: '', size: '1x1', ...over });
const mystery = () => ({ id: 'x', type: 'mystery', name: 'Future' });
const normItems = (list) => globalThis.LithiumNormalize.normalize({ items: list }, 'local').fields.items;

function firestoreDoc(fb, { items, engines = [], selectedEngine = 'google', clocks = [], gridColumns = 8, updateTime = CLOUD_TIME }) {
  return {
    updateTime,
    fields: {
      items: fb._toFV(JSON.stringify(items)),
      engines: fb._toFV(JSON.stringify(engines)),
      selected_engine: fb._toFV(selectedEngine),
      clocks: fb._toFV(JSON.stringify(clocks)),
      grid_columns: fb._toFV(gridColumns),
    },
  };
}

// A LithiumStore stand-in for the paths that only read status() / quarantine.get(), over the
// globals double setupSignedInFirebase installed (its snapshot / replace serve the landing).
function stubStore({ readOnly = false, quarantined = false, record = null } = {}) {
  globalThis.LithiumStore = {
    ...globalThis.LithiumStore,
    status: () => ({
      load: readOnly ? 'read-failed' : 'ok',
      readOnly,
      readOnlyReason: readOnly ? 'read-failed' : null,
      quarantined,
    }),
    quarantine: {
      get: () => record,
      backupCloudRaw: vi.fn(async () => ({ status: 'ok', backupKey: 'lithium_backup_stub' })),
      resolve: vi.fn(async () => 'ok'),
    },
  };
  return globalThis.LithiumStore;
}

let fb;
let storage;
let cloudDoc;
let counts;
let writes; // keys of every storage.local.set, in order

// Signed in, clean local state holding `localItems` (globals and the seeded lithium_data agree).
// dirty: the seeded record is an unsynced edit instead (a dirty descendant, stage 2 Task 13).
async function boot({ localItems = [link('a')], gridColumns = 8, patch, dirty = false } = {}) {
  fb = loadFirebaseModule();
  counts = { get: 0, patch: 0 };
  cloudDoc = null;
  ({ storage } = await setupSignedInFirebase(fb, {
    extraRoutes: [
      firestoreGetRoute(async () => {
        counts.get += 1;
        return cloudDoc ? jsonResponse(200, cloudDoc) : jsonResponse(404, {});
      }),
      firestorePatchRoute(async (url, options) => {
        counts.patch += 1;
        if (patch) return patch(url, options);
        return jsonResponse(200, { updateTime: '2024-07-01T00:00:00.000000000Z' });
      }),
    ],
  }));
  // A clean record: its syncedCid is its own cid (stage 2 Task 13).
  assignSeed(storage._data, seedStoreRecords({
    items: localItems, engines: [], selected_engine: 'google', clocks: [], grid_columns: gridColumns,
  }, dirty ? { dirty: true } : { syncedCid: true }), { keepSignedInBaseline: true });
  globalThis.items = localItems;
  globalThis.mainGridColumns = gridColumns;
  writes = [];
  const local = storage.storage.local;
  const origSet = local.set;
  local.set = async (obj) => {
    writes.push(Object.keys(obj));
    return origSet(obj);
  };
}

// The real store over the same chrome.storage, loaded from the seeded record (status ok, nothing
// quarantined), its snapshot mirrored onto the globals on every data event like app.js does. Its
// write entry points hold the data lock; the in-process lock double runs on vi's fake timers, so a
// call that takes the lock is driven with settled().
async function realStore() {
  const store = loadStoreModule({ storage: storage.storage, lockClient: createInProcessLockClient() });
  await store.load();
  store.subscribe((event) => {
    if (event.type !== 'data') return;
    const f = store.snapshot().fields;
    globalThis.items = JSON.parse(JSON.stringify(f.items));
    globalThis.selectedEngineId = f.selected_engine;
    globalThis.mainGridColumns = f.grid_columns;
  });
  writes.length = 0;
  return store;
}

// Advances the fake clock in 1 ms steps until `promise` settles (the lock grants take a macrotask).
async function settled(promise) {
  let done = false;
  promise.then(() => { done = true; }, () => { done = true; });
  for (let i = 0; i < 500 && !done; i += 1) await vi.advanceTimersByTimeAsync(1);
  return promise;
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.restoreAllMocks();
  unloadStoreModule();
  cleanupFbInitIntercepts();
  for (const name of ['fetch', 'items', 'customEngines', 'selectedEngineId', 'clocks', 'mainGridColumns',
    'applyWallpaper', 'applyMainGridColumns', 'render', 'getSelectedEngine',
    'onSyncConflict', 'showQuarantinePrompt', 't', 'showToast', '_updateSyncUI', '_pullAfterSignIn',
    '_showDeleteAccountConfirm', 'LithiumStore']) {
    delete globalThis[name];
  }
  document.body.innerHTML = '';
});

describe('read-only page (D11, S-L6)', () => {
  it('read-only page never pulls, lands or raises a conflict', async () => {
    await boot({ localItems: [] });
    stubStore({ readOnly: true });
    cloudDoc = firestoreDoc(fb, { items: [link('c')] });
    writes.length = 0;

    expect(await fb._runPullTask()).toEqual({ applied: false, outcome: 'storage-read-only' });
    expect(await fb._runPullTask({ mode: 'forced', trigger: 'manual-pull' }))
      .toEqual({ applied: false, outcome: 'storage-read-only' });
    expect(await fb.syncToCloud({ force: true })).toEqual({ ok: true, skipped: true, reason: 'storage-read-only' });
    expect(await fb.syncToCloud()).toEqual({ ok: true, skipped: true, reason: 'storage-read-only' });

    expect(counts).toEqual({ get: 0, patch: 0 });
    expect(fb.fbGetSyncConflict()).toBeNull();
    expect(writes).toEqual([]);
    expect(storage._data.lithium_data.fields.items).toEqual([]);
    expect(globalThis.items).toEqual([]);
  });

  it('read-only page does not start the startup pull', async () => {
    installUiMocks();
    await boot();
    mountAuthDom();
    installFbInitEventTracking();
    globalThis._updateSyncUI = vi.fn();
    globalThis._pullAfterSignIn = vi.fn(async () => {});
    stubStore({ readOnly: true });

    await fb.fbInit();

    expect(globalThis._pullAfterSignIn).not.toHaveBeenCalled();
    expect(counts).toEqual({ get: 0, patch: 0 });
  });

  it('a writable page still starts the startup pull', async () => {
    installUiMocks();
    await boot();
    mountAuthDom();
    installFbInitEventTracking();
    globalThis._updateSyncUI = vi.fn();
    globalThis._pullAfterSignIn = vi.fn(async () => {});
    stubStore();

    await fb.fbInit();

    expect(globalThis._pullAfterSignIn).toHaveBeenCalledWith({ trigger: 'startup' });
  });
});

// Review M-3: account deletion stays refused on a read-only page (D11), with its own message.
describe('account deletion on a read-only page', () => {
  it('says why instead of asking to confirm', async () => {
    const { showToast } = installUiMocks();
    await boot();
    mountAuthDom();
    globalThis._updateSyncUI = vi.fn();
    globalThis._showDeleteAccountConfirm = vi.fn(async () => true);
    stubStore({ readOnly: true });

    await fb._handleDeleteAccount();

    expect(globalThis._showDeleteAccountConfirm).not.toHaveBeenCalled();
    expect(showToast).toHaveBeenCalledTimes(1);
    expect(showToast).toHaveBeenCalledWith('store.toast.readOnlyAction', 'error');
    expect(fb.fbIsSignedIn()).toBe(true);
  });

  // Addendum A delete-account row (review I7, ruling F12): fbDeleteAccount itself refuses on every
  // stage-2 read-only reason, before it clears the queue or sets the deleting flag.
  it.each(['read-failed', 'page-failed', 'lock-unavailable', 'unsupported-schema'])(
    'delete account is refused with readOnlyAction for every stage-2 read-only reason (%s)',
    async (reason) => {
      const { showToast } = installUiMocks();
      await boot();
      mountAuthDom();
      globalThis._updateSyncUI = vi.fn();
      globalThis._showDeleteAccountConfirm = vi.fn(async () => true);
      const store = stubStore();
      fb.scheduleSyncToCloud(); // a debounced upload is pending
      // A queued task behind a running one (both queued while writable): _dropQueuedSyncTasks
      // would settle the queued one as session-changed.
      let release;
      const running = fb._enqueueSync({ kind: 'test-hold', auto: false, run: () => new Promise((r) => { release = r; }) });
      const queued = fb._enqueueSync({ kind: 'test-queued', auto: false, run: async () => ({ ran: true }) });
      await vi.waitFor(() => expect(typeof release).toBe('function'));
      store.status = () => ({ load: reason === 'page-failed' ? 'read-failed' : reason, readOnly: true, readOnlyReason: reason, quarantined: false });
      const timers = vi.getTimerCount();

      await expect(fb.fbDeleteAccount()).rejects.toThrow('storage-read-only');

      expect(fb._getSyncDebugState().accountDeleting).toBe(false);
      expect(vi.getTimerCount()).toBe(timers); // the pending upload was not dropped
      release({ ran: 'hold' });
      await expect(running).resolves.toEqual({ ran: 'hold' });
      // Not dropped by the refused deletion: it reaches its own dequeue guard (read-only skip).
      expect(await queued).toEqual({ uploaded: false, reason: 'storage-read-only' }); // dropped would be 'session-changed'
      expect(fb.fbIsSignedIn()).toBe(true);

      await fb._handleDeleteAccount();
      expect(globalThis._showDeleteAccountConfirm).not.toHaveBeenCalled();
      expect(showToast).toHaveBeenCalledWith('store.toast.readOnlyAction', 'error');
    },
  );

  // Stage 2 Task 13b (addendum A "统一谓词", check #4): a pending initialization is checked first and
  // refused the same way, with its own message; `canWrite: false` alone counts as read-only.
  it('delete account during a pending initialization is refused with the initializing toast', async () => {
    const { showToast } = installUiMocks();
    await boot();
    mountAuthDom();
    globalThis._updateSyncUI = vi.fn();
    globalThis._showDeleteAccountConfirm = vi.fn(async () => true);
    const store = stubStore();
    // Read-only too: initializing wins (checked first).
    store.status = () => ({ load: 'initializing', readOnly: true, readOnlyReason: null, quarantined: false, pendingInit: 'lossy', canWrite: false });

    await expect(fb.fbDeleteAccount()).rejects.toThrow('store-initializing');
    expect(fb._getSyncDebugState().accountDeleting).toBe(false);
    await fb._handleDeleteAccount();

    expect(globalThis._showDeleteAccountConfirm).not.toHaveBeenCalled();
    expect(showToast).toHaveBeenCalledWith('store.toast.initializing', 'error');
    expect(showToast).not.toHaveBeenCalledWith('store.toast.readOnlyAction', 'error');
  });

  it('canWrite false alone is read-only (a first load still running)', async () => {
    await boot();
    const store = stubStore();
    store.status = () => ({ load: 'loading', readOnly: false, readOnlyReason: null, quarantined: false, pendingInit: null, canWrite: false });

    await expect(fb.fbDeleteAccount()).rejects.toThrow('storage-read-only');
    await expect(fb.syncToCloud({ force: true })).resolves.toMatchObject({ reason: 'storage-read-only' });
    expect(counts.get + counts.patch).toBe(0);
  });

  it('a refusal from the queue shows the same message', async () => {
    const { showToast } = installUiMocks();
    await boot();
    mountAuthDom();
    globalThis._updateSyncUI = vi.fn();
    const store = stubStore();
    // Read-only only once confirmed: the dequeue guard refuses the deletion task.
    globalThis._showDeleteAccountConfirm = vi.fn(async () => {
      store.status = () => ({ load: 'read-failed', readOnly: true, readOnlyReason: 'read-failed', quarantined: false });
      return true;
    });

    await fb._handleDeleteAccount();

    expect(showToast).toHaveBeenCalledWith('store.toast.readOnlyAction', 'error');
    expect(fb.fbIsSignedIn()).toBe(true);
  });
});

describe('quarantined page (§6.7)', () => {
  it('quarantined page skips auto upload and auto pull with reason quarantined', async () => {
    await boot();
    stubStore({ quarantined: true, record: { origin: 'local', droppedCount: 1, consent: null } });
    cloudDoc = firestoreDoc(fb, { items: [link('a')] });
    fb.scheduleSyncToCloud();

    expect(await fb.syncToCloud()).toEqual({ ok: true, skipped: true, reason: 'quarantined' });
    expect(await fb._runPullTask()).toEqual({ applied: false, outcome: 'quarantined' });
    // The armed auto-upload timer also ends in the quarantine skip.
    await vi.advanceTimersByTimeAsync(3000);
    expect(counts).toEqual({ get: 0, patch: 0 });
    expect(fb._syncErrorToastKey('quarantined')).toBe('store.toast.quarantined');

    // A manual pull is not paused.
    await fb._runPullTask({ mode: 'forced', trigger: 'manual-pull' });
    expect(counts.get).toBe(1);
    expect(counts.patch).toBe(0);
  });

  it('manual upload while quarantined re-asks instead of uploading', async () => {
    const { showToast } = installUiMocks();
    await boot();
    mountAuthDom();
    globalThis._updateSyncUI = vi.fn();
    const record = { origin: 'local', droppedCount: 2, backupKey: 'lithium_backup_1', consent: null, at: 1 };
    stubStore({ quarantined: true, record });
    globalThis.showQuarantinePrompt = vi.fn();

    await fb._handleSyncBtn('upload');

    expect(globalThis.showQuarantinePrompt).toHaveBeenCalledTimes(1);
    expect(globalThis.showQuarantinePrompt).toHaveBeenCalledWith(record);
    expect(showToast).not.toHaveBeenCalled();
    expect(counts).toEqual({ get: 0, patch: 0 });
    expect(document.getElementById('sync-upload-btn').disabled).toBe(false);
  });

  it('choose-local while quarantined does not upload', async () => {
    await boot();
    const store = stubStore();
    // A dirty local state against a different cloud: a conflict.
    cloudDoc = firestoreDoc(fb, { items: [link('c')] });
    fb.scheduleSyncToCloud();
    expect(await fb._runPullTask({ mode: 'forced' })).toMatchObject({ outcome: 'conflict' });
    store.status = () => ({ load: 'ok', readOnly: false, readOnlyReason: null, quarantined: true });

    expect(await fb.fbResolveSyncConflict('local')).toEqual({ ok: false, code: 'quarantined' });
    expect(counts.patch).toBe(0);
    expect(fb.fbGetSyncConflict()).not.toBeNull();
  });
});

describe('lossy cloud data (D12, §6.7)', () => {
  it('lossy cloud landing quarantines, backs up the cloud raw and does not resync', async () => {
    await boot({ localItems: [link('a')] });
    const store = await realStore();
    const cloudItems = [link('a'), link('b'), mystery()];
    cloudDoc = firestoreDoc(fb, { items: cloudItems });

    const pull = await settled(fb._runPullTask({ mode: 'forced' }));

    expect(pull).toEqual({ applied: true, outcome: 'applied' });
    const q = store.quarantine.get();
    expect(q).toMatchObject({ origin: 'cloud', droppedCount: 1, consent: null });
    expect(store.status().quarantined).toBe(true);
    // The cloud raw (with the entry that could not be represented) is backed up.
    expect(storage._data[q.backupKey].items).toEqual(cloudItems);
    // Backup, quarantine record and landing in ONE set (addendum A row 1).
    const landing = writes.filter((keys) => keys.includes('lithium_data'));
    expect(landing).toHaveLength(1);
    expect(landing[0]).toEqual(expect.arrayContaining([q.backupKey, 'lithium_quarantine', 'lithium_data']));
    // The usable part lands.
    expect(globalThis.items).toEqual(normItems([link('a'), link('b')]));
    expect(storage._data.lithium_data.fields.items).toEqual(normItems([link('a'), link('b')]));
    // Not re-uploaded: clean, and no upload fires.
    expect(fb._isDirty()).toBe(false);
    await vi.advanceTimersByTimeAsync(5000);
    expect(counts.patch).toBe(0);
  });

  it('cloud items of the wrong type over a clean local keep the local items', async () => {
    await boot({ localItems: [link('a')] });
    const store = await realStore();
    cloudDoc = firestoreDoc(fb, { items: { not: 'an array' } });

    const pull = await settled(fb._runPullTask({ mode: 'forced' }));

    expect(pull).toEqual({ applied: true, outcome: 'applied' });
    expect(globalThis.items).toEqual([link('a')]);
    expect(storage._data.lithium_data.fields.items).toEqual([link('a')]);
    expect(store.quarantine.get()).toMatchObject({ origin: 'cloud', droppedCount: 1, consent: null });
    expect(fb._isDirty()).toBe(false);
    await vi.advanceTimersByTimeAsync(5000);
    expect(counts.patch).toBe(0);
  });

  it('lossy cloud never compares equal and never matches the in-flight snapshot', async () => {
    const local = { items: [link('a')], engines: [], selected_engine: 'google', clocks: [], grid_columns: 8 };
    await boot({
      localItems: [link('a')],
      patch: async () => { throw new TypeError('network down'); },
    });
    stubStore();
    expect(fb._compareSnapshots(local, { ...local, items: [link('a'), mystery()] }).equal).toBe(false);

    // An upload of unknown outcome leaves [A] as the in-flight snapshot.
    fb.scheduleSyncToCloud();
    await expect(fb.syncToCloud()).rejects.toMatchObject({ code: 'network' });
    expect(counts.patch).toBe(1);

    // The cloud holds [A] plus an entry this version cannot represent: not our write.
    cloudDoc = firestoreDoc(fb, { items: [link('a'), mystery()] });
    const pull = await fb._runPullTask({ mode: 'forced' });

    expect(pull).toMatchObject({ applied: false, outcome: 'conflict' });
    expect(fb.fbGetSyncConflict()).toMatchObject({ cloudLossy: true });
    expect(fb._isDirty()).toBe(true);
  });

  it('lossy cloud over dirty local records a conflict flagged cloudLossy', async () => {
    await boot({ localItems: [link('a')] });
    const store = stubStore();
    const hook = vi.fn();
    globalThis.onSyncConflict = hook;
    fb.scheduleSyncToCloud();
    cloudDoc = firestoreDoc(fb, { items: [link('a'), mystery()] });
    writes.length = 0;

    const pull = await fb._runPullTask({ mode: 'forced' });

    expect(pull).toEqual({ applied: false, outcome: 'conflict' });
    expect(fb.fbGetSyncConflict()).toMatchObject({ cloudLossy: true, cloudState: 'doc' });
    expect(hook).toHaveBeenCalledWith(expect.objectContaining({ cloudLossy: true }));
    expect(globalThis.items).toEqual([link('a')]);
    expect(writes.some((keys) => keys.includes('lithium_data') || keys.includes('lithium_quarantine'))).toBe(false);
    expect(store.calls.replace).toHaveLength(0);
  });

  it('an ordinary conflict is not flagged cloudLossy', async () => {
    await boot({ localItems: [link('a')] });
    stubStore();
    fb.scheduleSyncToCloud();
    cloudDoc = firestoreDoc(fb, { items: [link('c')] });

    await fb._runPullTask({ mode: 'forced' });

    expect(fb.fbGetSyncConflict()).toMatchObject({ cloudLossy: false });
  });

  // The backup and the landing are one set (stage 2 Task 11): it failing writes neither, and the
  // page, a mirror of the store, keeps showing what is stored (no memory to put back, review m8).
  it('a failed cloud backup lands nothing', async () => {
    await boot({ localItems: [link('a')] });
    const store = await realStore();
    const local = storage.storage.local;
    const realSet = local.set;
    local.set = async (obj) => {
      if ('lithium_data' in obj) {
        writes.push(Object.keys(obj));
        throw new Error('quota');
      }
      return realSet(obj);
    };
    cloudDoc = firestoreDoc(fb, { items: [link('a'), link('b'), mystery()], gridColumns: 10, selectedEngine: 'bing' });
    writes.length = 0;

    await expect(settled(fb._runPullTask({ mode: 'forced' }))).rejects.toMatchObject({ code: 'storage-unavailable' });

    expect(storage._data.lithium_data.fields.items).toEqual([link('a')]);
    expect(Object.keys(storage._data).some((k) => k.startsWith('lithium_backup_'))).toBe(false);
    expect(storage._data).not.toHaveProperty('lithium_quarantine');
    expect(store.status().quarantined).toBe(false);
    expect(globalThis.items).toEqual([link('a')]);
    expect(globalThis.mainGridColumns).toBe(8);
    expect(globalThis.selectedEngineId).toBe('google');
    expect(fb._isDirty()).toBe(false);
  });

  // Review I-1 (§6.7): a lossy cloud that meets a dirty local is backed up before the conflict is
  // recorded, so choose-local can never overwrite the entries this version cannot read without a copy.
  it('lossy cloud over dirty local is backed up before the conflict is recorded', async () => {
    await boot({ localItems: [link('a')], dirty: true });
    const store = await realStore();
    const cloudItems = [link('c'), mystery()];
    cloudDoc = firestoreDoc(fb, { items: cloudItems });
    fb.scheduleSyncToCloud();
    writes.length = 0;
    let backupAtHook = null;
    globalThis.onSyncConflict = (info) => { backupAtHook = storage._data[info.cloudBackupKey]; };

    expect(await settled(fb._runPullTask({ mode: 'forced' }))).toEqual({ applied: false, outcome: 'conflict' });

    const pending = fb.fbGetSyncConflict();
    expect(pending).toMatchObject({ cloudLossy: true });
    expect(pending.cloudBackupKey).toMatch(/^lithium_backup_\d+$/);
    expect(storage._data[pending.cloudBackupKey].items).toEqual(cloudItems);
    expect(backupAtHook.items).toEqual(cloudItems);
    // Only the backup among the data writes: no landing, no quarantine record.
    const isBackup = (keys) => keys.some((k) => k.startsWith('lithium_backup_'));
    expect(writes.filter(isBackup)).toEqual([[pending.cloudBackupKey]]);
    expect(writes.some((keys) => keys.some((k) => k === 'lithium_data' || k === 'lithium_quarantine'))).toBe(false);
    expect(store.status().quarantined).toBe(false);
    expect(globalThis.items).toEqual([link('a')]);

    // Another pull of the same cloud version keeps that backup instead of writing a new one.
    await settled(fb._runPullTask());
    expect(fb.fbGetSyncConflict().cloudBackupKey).toBe(pending.cloudBackupKey);
    expect(writes.filter(isBackup)).toEqual([[pending.cloudBackupKey]]);

    // Choose-local may now upload over it: the raw is on disk.
    expect(await settled(fb.fbResolveSyncConflict('local'))).toEqual({ ok: true });
    expect(counts.patch).toBe(1);
    expect(fb.fbGetSyncConflict()).toBeNull();
  });

  it('choose-local does not upload over a lossy cloud whose backup failed', async () => {
    await boot({ localItems: [link('a')] });
    const store = stubStore();
    store.quarantine.backupCloudRaw = vi.fn(async () => ({ status: 'write-failed' }));
    cloudDoc = firestoreDoc(fb, { items: [link('c'), mystery()] });
    fb.scheduleSyncToCloud();

    // The conflict is still recorded (nothing was written locally).
    expect(await fb._runPullTask({ mode: 'forced' })).toEqual({ applied: false, outcome: 'conflict' });
    expect(fb.fbGetSyncConflict()).toMatchObject({ cloudLossy: true, cloudBackupKey: null });

    expect(await fb.fbResolveSyncConflict('local')).toEqual({ ok: false, code: 'cloud-backup-missing' });
    expect(counts.patch).toBe(0);
    expect(fb.fbGetSyncConflict()).not.toBeNull();
    expect(fb._conflictErrorKey('cloud-backup-missing')).toBe('store.toast.cloudBackupFailed');

    // A later pull that manages the backup unblocks it.
    store.quarantine.backupCloudRaw = vi.fn(async () => ({ status: 'ok', backupKey: 'lithium_backup_9' }));
    await fb._runPullTask();
    expect(fb.fbGetSyncConflict()).toMatchObject({ cloudBackupKey: 'lithium_backup_9' });
    expect(await fb.fbResolveSyncConflict('local')).toEqual({ ok: true });
    expect(counts.patch).toBe(1);
  });

  // Review M-5: choose-cloud lands a lossy cloud like any landing: backup first, quarantine, no resync.
  it('choose-cloud over a lossy cloud backs up, quarantines and does not resync', async () => {
    await boot({ localItems: [link('a')], dirty: true });
    const store = await realStore();
    const cloudItems = [link('c'), mystery()];
    cloudDoc = firestoreDoc(fb, { items: cloudItems });
    fb.scheduleSyncToCloud();
    await settled(fb._runPullTask({ mode: 'forced' }));
    expect(fb.fbGetSyncConflict()).toMatchObject({ cloudLossy: true });
    writes.length = 0;

    expect(await settled(fb.fbResolveSyncConflict('cloud'))).toEqual({ ok: true });

    const q = store.quarantine.get();
    expect(q).toMatchObject({ origin: 'cloud', droppedCount: 1, consent: null });
    expect(storage._data[q.backupKey].items).toEqual(cloudItems);
    const landing = writes.filter((keys) => keys.includes('lithium_data'));
    expect(landing).toHaveLength(1);
    expect(landing[0]).toEqual(expect.arrayContaining([q.backupKey, 'lithium_quarantine', 'lithium_data']));
    expect(globalThis.items).toEqual(normItems([link('c')]));
    expect(fb.fbGetSyncConflict()).toBeNull();
    expect(fb._isDirty()).toBe(false);
    await vi.advanceTimersByTimeAsync(5000);
    expect(counts.patch).toBe(0);
  });
});

// Review m1 (revision of the stage-1 grid_columns ruling): comparison and landing read the cloud's
// grid_columns through the same normalize, so a numeric string is compared as the number a landing
// would adopt. A differing parsed value is a real difference: dirty local → conflict, clean → land.
describe('cloud grid_columns as a numeric string (review m1)', () => {
  const gridDoc = (gridColumns) => {
    const doc = firestoreDoc(fb, { items: [link('a')] });
    // _fromFV JSON-parses a stringValue, so only a JSON string decodes to the string '9'.
    doc.fields.grid_columns = { stringValue: JSON.stringify(gridColumns) };
    return doc;
  };
  const snap = (gridColumns) => ({ items: [link('a')], engines: [], selected_engine: 'google', clocks: [], grid_columns: gridColumns });

  it('compares the parsed value: equal when it matches, different otherwise, skipped when unparseable', async () => {
    await boot();
    stubStore();
    expect(fb._compareSnapshots(snap(9), snap('9'))).toEqual({ equal: true, skippedFields: [] });
    expect(fb._compareSnapshots(snap(10), snap('9'))).toEqual({ equal: false, skippedFields: [] });
    expect(fb._compareSnapshots(snap(10), snap('abc'))).toEqual({ equal: true, skippedFields: ['grid_columns'] });
  });

  it('a dirty local grid change over a differing cloud string is a conflict, not overwritten', async () => {
    await boot({ localItems: [link('a')], gridColumns: 10, dirty: true });
    await realStore();
    cloudDoc = gridDoc('9');

    const pull = await settled(fb._runPullTask({ mode: 'forced' }));

    expect(pull).toEqual({ applied: false, outcome: 'conflict' });
    expect(globalThis.mainGridColumns).toBe(10);
    expect(storage._data.lithium_data.fields.grid_columns).toBe(10);
    expect(fb._isDirty()).toBe(true);
  });

  it('a clean local lands the parsed cloud value', async () => {
    await boot({ localItems: [link('a')] });
    await realStore();
    cloudDoc = gridDoc('9');

    const pull = await settled(fb._runPullTask({ mode: 'forced' }));

    expect(pull).toEqual({ applied: true, outcome: 'applied' });
    expect(globalThis.mainGridColumns).toBe(9);
    expect(storage._data.lithium_data.fields.grid_columns).toBe(9);
  });
});
