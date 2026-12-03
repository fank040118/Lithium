import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { loadFirebaseModule } from './helpers/loadFirebaseModule.js';
import { loadStoreModule, unloadStoreModule } from './helpers/loadStoreModule.js';
import { jsonResponse } from './helpers/mockFetch.js';
import { mountAuthDom } from './helpers/authDomFixture.js';
import { installUiMocks } from './helpers/uiMocks.js';
import { cleanupFbInitIntercepts, installFbInitEventTracking } from './helpers/fbInitIntercepts.js';
import { setupSignedInFirebase, firestoreGetRoute, firestorePatchRoute } from './helpers/setupSignedInFirebase.js';
import { createInProcessLockClient } from './helpers/inProcessLockClient.js';

const REAL_SET_TIMEOUT = globalThis.setTimeout;
const REAL_CLEAR_TIMEOUT = globalThis.clearTimeout;

// Stage 1 Task 5: firebase.js respects the store (spec §9 stage 1, §6.7, D11, D12, S-L6).
//   - a read-only page never syncs: no startup pull, every queued task skips with storage-read-only;
//   - a quarantined page pauses auto upload / auto pull ('quarantined'); a manual upload re-asks;
//   - lossy cloud data is quarantined (cloud raw backed up first) instead of pruned and re-uploaded,
//     never compares equal and never matches the in-flight snapshot.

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

// A LithiumStore stand-in for the paths that only read status() / quarantine.get().
function stubStore({ readOnly = false, quarantined = false, record = null } = {}) {
  globalThis.LithiumStore = {
    status: () => ({
      load: readOnly ? 'read-failed' : 'ok',
      readOnly,
      readOnlyReason: readOnly ? 'read-failed' : null,
      quarantined,
    }),
    quarantine: {
      get: () => record,
      recordCloudLossy: vi.fn(async () => 'ok'),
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

// Signed in, clean local state holding `localItems` (globals and startpage_* agree).
async function boot({ localItems = [link('a')], patch } = {}) {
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
  Object.assign(storage._data, {
    startpage_items: localItems,
    startpage_engines: [],
    startpage_selected_engine: 'google',
    startpage_clocks: [],
    startpage_grid_columns: 8,
  });
  globalThis.items = localItems;
  globalThis.mainGridColumns = 8;
  writes = [];
  const local = storage.storage.local;
  const origSet = local.set;
  local.set = async (obj) => {
    writes.push(Object.keys(obj));
    return origSet(obj);
  };
}

// The real store over the same chrome.storage, loaded (status ok, nothing quarantined). Its write
// entry points hold the data lock (stage 2 Task 8); the lock double runs on real timers so a pull
// awaited under vi's fake timers still gets its grant.
async function realStore() {
  const lockClient = createInProcessLockClient({ setTimeout: REAL_SET_TIMEOUT, clearTimeout: REAL_CLEAR_TIMEOUT });
  const store = loadStoreModule({ storage: storage.storage, lockClient });
  await store.load();
  writes.length = 0;
  return store;
}

beforeEach(() => {
  vi.useFakeTimers();
  // app.js's items wrapper as on the page (stage 1 Task 4): firebase.js must not depend on it.
  globalThis.sanitizeItemsShape = (list) => {
    const r = globalThis.LithiumNormalize.normalize({ items: list }, 'local');
    return { items: r.fields.items, changed: r.changed };
  };
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.restoreAllMocks();
  unloadStoreModule();
  cleanupFbInitIntercepts();
  for (const name of ['fetch', 'items', 'customEngines', 'selectedEngineId', 'clocks', 'mainGridColumns',
    'applyWallpaper', 'applyMainGridColumns', 'render', 'getSelectedEngine', 'sanitizeItemsShape',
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
    expect(storage._data.startpage_items).toEqual([]);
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
    await fb.markLocalCloudDataChanged();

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
    await fb.markLocalCloudDataChanged();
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

    const pull = await fb._runPullTask({ mode: 'forced' });

    expect(pull).toEqual({ applied: true, outcome: 'applied' });
    const q = store.quarantine.get();
    expect(q).toMatchObject({ origin: 'cloud', droppedCount: 1, consent: null });
    expect(store.status().quarantined).toBe(true);
    // The cloud raw (with the entry that could not be represented) is backed up.
    expect(storage._data[q.backupKey].items).toEqual(cloudItems);
    // The backup is on disk before any landing write.
    const backupAt = writes.findIndex((keys) => keys.includes(q.backupKey));
    const landingAt = writes.findIndex((keys) => keys.includes('startpage_items'));
    expect(backupAt).toBeGreaterThanOrEqual(0);
    expect(landingAt).toBeGreaterThan(backupAt);
    // The usable part lands.
    expect(globalThis.items).toEqual(normItems([link('a'), link('b')]));
    expect(storage._data.startpage_items).toEqual(normItems([link('a'), link('b')]));
    // Not re-uploaded: clean, and no upload fires.
    expect(fb._isDirty()).toBe(false);
    await vi.advanceTimersByTimeAsync(5000);
    expect(counts.patch).toBe(0);
  });

  it('cloud items of the wrong type over a clean local keep the local items', async () => {
    await boot({ localItems: [link('a')] });
    const store = await realStore();
    cloudDoc = firestoreDoc(fb, { items: { not: 'an array' } });

    const pull = await fb._runPullTask({ mode: 'forced' });

    expect(pull).toEqual({ applied: true, outcome: 'applied' });
    expect(globalThis.items).toEqual([link('a')]);
    expect(storage._data.startpage_items).toEqual([link('a')]);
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
    await fb.markLocalCloudDataChanged();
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
    await fb.markLocalCloudDataChanged();
    cloudDoc = firestoreDoc(fb, { items: [link('a'), mystery()] });
    writes.length = 0;

    const pull = await fb._runPullTask({ mode: 'forced' });

    expect(pull).toEqual({ applied: false, outcome: 'conflict' });
    expect(fb.fbGetSyncConflict()).toMatchObject({ cloudLossy: true, cloudState: 'doc' });
    expect(hook).toHaveBeenCalledWith(expect.objectContaining({ cloudLossy: true }));
    expect(globalThis.items).toEqual([link('a')]);
    expect(writes.some((keys) => keys.includes('startpage_items'))).toBe(false);
    expect(store.quarantine.recordCloudLossy).not.toHaveBeenCalled();
  });

  it('an ordinary conflict is not flagged cloudLossy', async () => {
    await boot({ localItems: [link('a')] });
    stubStore();
    await fb.markLocalCloudDataChanged();
    cloudDoc = firestoreDoc(fb, { items: [link('c')] });

    await fb._runPullTask({ mode: 'forced' });

    expect(fb.fbGetSyncConflict()).toMatchObject({ cloudLossy: false });
  });

  it('a failed cloud backup lands nothing', async () => {
    await boot({ localItems: [link('a')] });
    const store = stubStore();
    store.quarantine.recordCloudLossy = vi.fn(async () => 'write-failed');
    const localItems = globalThis.items;
    cloudDoc = firestoreDoc(fb, { items: [link('a'), link('b'), mystery()], gridColumns: 10, selectedEngine: 'bing' });
    writes.length = 0;

    await expect(fb._runPullTask({ mode: 'forced' })).rejects.toMatchObject({ code: 'storage-unavailable' });

    expect(writes.some((keys) => keys.includes('startpage_items'))).toBe(false);
    expect(storage._data.startpage_items).toEqual([link('a')]);
    // Memory is put back too, so a later edit cannot persist the unbacked landing (review M-1).
    expect(globalThis.items).toBe(localItems);
    expect(globalThis.mainGridColumns).toBe(8);
    expect(globalThis.selectedEngineId).toBe('google');
    expect(fb._isDirty()).toBe(false);
  });

  // Review I-1 (§6.7): a lossy cloud that meets a dirty local is backed up before the conflict is
  // recorded, so choose-local can never overwrite the entries this version cannot read without a copy.
  it('lossy cloud over dirty local is backed up before the conflict is recorded', async () => {
    await boot({ localItems: [link('a')] });
    const store = await realStore();
    const cloudItems = [link('c'), mystery()];
    cloudDoc = firestoreDoc(fb, { items: cloudItems });
    await fb.markLocalCloudDataChanged();
    writes.length = 0;
    let backupAtHook = null;
    globalThis.onSyncConflict = (info) => { backupAtHook = storage._data[info.cloudBackupKey]; };

    expect(await fb._runPullTask({ mode: 'forced' })).toEqual({ applied: false, outcome: 'conflict' });

    const pending = fb.fbGetSyncConflict();
    expect(pending).toMatchObject({ cloudLossy: true });
    expect(pending.cloudBackupKey).toMatch(/^lithium_backup_\d+$/);
    expect(storage._data[pending.cloudBackupKey].items).toEqual(cloudItems);
    expect(backupAtHook.items).toEqual(cloudItems);
    // Only the backup among the data writes: no landing, no quarantine record.
    const isBackup = (keys) => keys.some((k) => k.startsWith('lithium_backup_'));
    expect(writes.filter(isBackup)).toEqual([[pending.cloudBackupKey]]);
    expect(writes.some((keys) => keys.some((k) => k.startsWith('startpage_') || k === 'lithium_quarantine'))).toBe(false);
    expect(store.status().quarantined).toBe(false);
    expect(globalThis.items).toEqual([link('a')]);

    // Another pull of the same cloud version keeps that backup instead of writing a new one.
    await fb._runPullTask();
    expect(fb.fbGetSyncConflict().cloudBackupKey).toBe(pending.cloudBackupKey);
    expect(writes.filter(isBackup)).toEqual([[pending.cloudBackupKey]]);

    // Choose-local may now upload over it: the raw is on disk.
    expect(await fb.fbResolveSyncConflict('local')).toEqual({ ok: true });
    expect(counts.patch).toBe(1);
    expect(fb.fbGetSyncConflict()).toBeNull();
  });

  it('choose-local does not upload over a lossy cloud whose backup failed', async () => {
    await boot({ localItems: [link('a')] });
    const store = stubStore();
    store.quarantine.backupCloudRaw = vi.fn(async () => ({ status: 'write-failed' }));
    cloudDoc = firestoreDoc(fb, { items: [link('c'), mystery()] });
    await fb.markLocalCloudDataChanged();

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
    await boot({ localItems: [link('a')] });
    const store = await realStore();
    const cloudItems = [link('c'), mystery()];
    cloudDoc = firestoreDoc(fb, { items: cloudItems });
    await fb.markLocalCloudDataChanged();
    await fb._runPullTask({ mode: 'forced' });
    expect(fb.fbGetSyncConflict()).toMatchObject({ cloudLossy: true });
    writes.length = 0;

    expect(await fb.fbResolveSyncConflict('cloud')).toEqual({ ok: true });

    const q = store.quarantine.get();
    expect(q).toMatchObject({ origin: 'cloud', droppedCount: 1, consent: null });
    expect(storage._data[q.backupKey].items).toEqual(cloudItems);
    const backupAt = writes.findIndex((keys) => keys.includes(q.backupKey));
    const landingAt = writes.findIndex((keys) => keys.includes('startpage_items'));
    expect(backupAt).toBeGreaterThanOrEqual(0);
    expect(landingAt).toBeGreaterThan(backupAt);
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
    await boot({ localItems: [link('a')] });
    await realStore();
    globalThis.mainGridColumns = 10;
    storage._data.startpage_grid_columns = 10;
    await fb.markLocalCloudDataChanged();
    cloudDoc = gridDoc('9');

    const pull = await fb._runPullTask({ mode: 'forced' });

    expect(pull).toEqual({ applied: false, outcome: 'conflict' });
    expect(globalThis.mainGridColumns).toBe(10);
    expect(storage._data.startpage_grid_columns).toBe(10);
    expect(fb._isDirty()).toBe(true);
  });

  it('a clean local lands the parsed cloud value', async () => {
    await boot({ localItems: [link('a')] });
    await realStore();
    cloudDoc = gridDoc('9');

    const pull = await fb._runPullTask({ mode: 'forced' });

    expect(pull).toEqual({ applied: true, outcome: 'applied' });
    expect(globalThis.mainGridColumns).toBe(9);
    expect(storage._data.startpage_grid_columns).toBe(9);
  });
});
