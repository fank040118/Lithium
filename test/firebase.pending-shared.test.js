import { describe, it, expect, vi, afterEach } from 'vitest';
import { loadFirebaseModule } from './helpers/loadFirebaseModule.js';
import { jsonResponse } from './helpers/mockFetch.js';
import { installUiMocks } from './helpers/uiMocks.js';
import {
  TEST_UID, setupSignedInFirebase as setupBase, firestoreGetRoute, firestorePatchRoute, preconditionOf,
  storedSync, patchStoredSync, storedSessionPending,
} from './helpers/setupSignedInFirebase.js';
import { canonLink } from './helpers/canonicalItems.js';

// Stage 4 Task 1 (plan addendum A1): the conflict pending lives in lithium_sync, written only under
// the sync lock (A1-3), checked again under the lock by every choice (A1-5), and followed by every
// page as a mirror of storage (A1-6, S2). One page against the globals store double; the cross-page
// cases are in test/multipage.pending.test.js.

const CLOUD_TS = '2024-06-02T00:00:00.000000000Z';
const CLOUD_TS_2 = '2024-06-04T00:00:00.000000000Z';
const PATCH_TS = '2024-06-03T00:00:00.000000000Z';

function cloudDoc(fb, items, updateTime = CLOUD_TS) {
  return {
    updateTime,
    fields: {
      items: fb._toFV(JSON.stringify(items)),
      engines: fb._toFV(JSON.stringify([])),
      selected_engine: fb._toFV('google'),
      clocks: fb._toFV(JSON.stringify([])),
      grid_columns: fb._toFV(8),
    },
  };
}

afterEach(() => {
  for (const name of ['chrome', 'fetch', 'items', 'customEngines', 'selectedEngineId', 'clocks', 'mainGridColumns',
    'applyWallpaper', 'applyMainGridColumns', 'render', 'getSelectedEngine', 'onSyncConflict', 'LithiumStore', 't',
    'showToast', 'showQuarantinePrompt']) delete globalThis[name];
  document.body.innerHTML = '';
  vi.useRealTimers();
  vi.restoreAllMocks();
});

// A signed-in page whose cloud is `cloud()` (a doc, or null for 404) at the time of each GET; every
// PATCH answers `patch()` (default: ok at PATCH_TS). Records the requests.
async function signedIn(fb, { cloud = () => cloudDoc(fb, [canonLink('cloud')]), patch = null, hook = true } = {}) {
  const net = { gets: 0, patches: [] };
  const routes = [
    firestoreGetRoute(async () => {
      net.gets += 1;
      const doc = cloud();
      return doc ? jsonResponse(200, doc) : jsonResponse(404, { error: { code: 404, status: 'NOT_FOUND' } });
    }),
    firestorePatchRoute(async (url, options) => {
      net.patches.push({ url, body: JSON.parse(options.body) });
      return patch ? patch(url, options) : jsonResponse(200, { updateTime: PATCH_TS });
    }),
  ];
  const conflictHook = vi.fn();
  if (hook) globalThis.onSyncConflict = conflictHook;
  const setup = await setupBase(fb, { gridColumns: 8, extraRoutes: routes });
  return { ...setup, net, conflictHook, store: globalThis.LithiumStore };
}

// A dirty local record (another item than the cloud's), no upload timer left.
function dirtyLocal(items = [canonLink('local-only')]) {
  globalThis.items = items;
}

const pull = (fb, options = {}) => fb._runPullTask({ mode: 'forced', trigger: 'test-pull', ...options });

describe('the conflict pending is written to lithium_sync under the sync lock (A1-2, A1-3)', () => {
  it('a pull that finds a different cloud writes one pending of this session, initiated by this page', async () => {
    vi.useFakeTimers();
    const fb = loadFirebaseModule();
    const { storage, conflictHook, store } = await signedIn(fb);
    dirtyLocal();

    expect(await pull(fb)).toMatchObject({ applied: false, outcome: 'conflict' });

    const stored = storedSync(storage).pending;
    expect(stored).toEqual({
      id: expect.any(String), kind: 'conflict', uid: TEST_UID, sessionId: storage._data.lithium_auth.sessionId,
      initiator: store.pageId(), at: expect.any(Number),
      info: expect.objectContaining({ isAccountSwitch: false, cloudRaw: CLOUD_TS, cloudState: 'doc', trigger: 'test-pull' }),
    });
    expect(stored.info).not.toHaveProperty('syncedCidAtConflict');
    // The mirror hands out the info with the id and kind, never the owner fields.
    expect(fb.fbGetSyncConflict()).toEqual({ ...stored.info, id: stored.id, kind: 'conflict' });
    expect(conflictHook).toHaveBeenCalledTimes(1);
    expect(conflictHook.mock.calls[0][0]).toMatchObject({ id: stored.id, kind: 'conflict', trigger: 'test-pull' });
  });
});

// The owner fields of a pending of this page's stored session, as another page's write would store it.
const ownPending = (storage, over = {}) => storedSessionPending(storage, {
  id: 'p-other', initiator: 'other-page', at: 1,
  info: { isAccountSwitch: false, cloudRaw: CLOUD_TS, cloudState: 'doc', cloudUpdateTime: 1, cloudShortcutCount: 1,
    cloudFolderCount: 0, localShortcutCount: 1, localFolderCount: 0, localEditTime: 0, cloudLossy: false,
    cloudBackupKey: null, trigger: 'other' },
  ...over,
});

// Every lithium_sync value a storage set wrote, in order (a set without one is not listed).
function syncSets(storage) {
  const sets = [];
  const orig = storage.storage.local.set.bind(storage.storage.local);
  storage.storage.local.set = async (items) => {
    if (items && items.lithium_sync) sets.push({ sync: items.lithium_sync, data: !!items.lithium_data });
    return orig(items);
  };
  return sets;
}

describe('a pull on the same cloud version keeps the pending (A1-3 step 2, step 4)', () => {
  it('an automatic pull keeps the id and the initiator, writes nothing and opens nothing', async () => {
    vi.useFakeTimers();
    const fb = loadFirebaseModule();
    const { storage, conflictHook } = await signedIn(fb);
    dirtyLocal();
    await pull(fb);
    const before = storedSync(storage);
    conflictHook.mockClear();

    expect(await fb._runPullTask({ mode: 'auto', trigger: 'auto' })).toMatchObject({ outcome: 'conflict' });

    expect(storedSync(storage)).toEqual(before);
    expect(conflictHook).not.toHaveBeenCalled();
  });

  it.each([
    ['a manual pull', { manual: true, trigger: 'manual-pull' }],
    ['the sign-in first pull', { trigger: 'sign-in' }],
  ])('%s re-opens the dialog on that page without rewriting the pending', async (_name, options) => {
    vi.useFakeTimers();
    const fb = loadFirebaseModule();
    const { storage, conflictHook } = await signedIn(fb);
    dirtyLocal();
    await pull(fb);
    const before = storedSync(storage);
    conflictHook.mockClear();

    expect(await pull(fb, options)).toMatchObject({ outcome: 'conflict' });

    expect(storedSync(storage)).toEqual(before);
    expect(conflictHook).toHaveBeenCalledTimes(1);
    expect(conflictHook.mock.calls[0][0]).toMatchObject({ id: before.pending.id, trigger: options.trigger });
  });

  it('a pull of another cloud version writes a new id and notifies this page', async () => {
    vi.useFakeTimers();
    const fb = loadFirebaseModule();
    let cloud = cloudDoc(fb, [canonLink('cloud')]);
    const { storage, conflictHook, store } = await signedIn(fb, { cloud: () => cloud });
    dirtyLocal();
    await pull(fb);
    const first = storedSync(storage).pending;
    conflictHook.mockClear();
    cloud = cloudDoc(fb, [canonLink('cloud-2')], CLOUD_TS_2);

    await fb._runPullTask({ mode: 'auto', trigger: 'auto' });

    const next = storedSync(storage).pending;
    expect(next.id).not.toBe(first.id);
    expect(next).toMatchObject({ initiator: store.pageId(), info: expect.objectContaining({ cloudRaw: CLOUD_TS_2 }) });
    expect(conflictHook).toHaveBeenCalledTimes(1);
  });

  it('a re-detected lossy cloud whose backup now succeeds updates the pending\'s backup key', async () => {
    vi.useFakeTimers();
    const fb = loadFirebaseModule();
    const lossy = { updateTime: CLOUD_TS, fields: cloudDoc(fb, [canonLink('cloud'), { id: 'x', type: 'mystery', name: 'Future' }]).fields };
    const { storage, store, conflictHook } = await signedIn(fb, { cloud: () => lossy });
    store.quarantine = { backupCloudRaw: vi.fn(async () => ({ status: 'write-failed' })) };
    dirtyLocal();
    await pull(fb);
    const first = storedSync(storage).pending;
    expect(first.info).toMatchObject({ cloudLossy: true, cloudBackupKey: null });
    conflictHook.mockClear();

    store.quarantine.backupCloudRaw = vi.fn(async () => ({ status: 'ok', backupKey: 'lithium_backup_9' }));
    await fb._runPullTask({ mode: 'auto', trigger: 'auto' });

    const next = storedSync(storage).pending;
    expect(next).toEqual({ ...first, info: { ...first.info, cloudBackupKey: 'lithium_backup_9' } });
    expect(fb.fbGetSyncConflict()).toMatchObject({ id: first.id, cloudBackupKey: 'lithium_backup_9' });
    expect(conflictHook).not.toHaveBeenCalled();
  });
});

describe('a failed pending write records nothing (A1-3 step 3)', () => {
  it('a failed pending write records nothing, opens nothing and lands nothing', async () => {
    vi.useFakeTimers();
    const fb = loadFirebaseModule();
    const { storage, conflictHook, store, net } = await signedIn(fb);
    dirtyLocal();
    const local = globalThis.items;
    store.updateSync = vi.fn(async () => ({ status: 'write-failed' }));

    await expect(pull(fb)).rejects.toMatchObject({ code: 'storage-unavailable' });

    expect(fb.fbGetSyncConflict()).toBeNull();
    expect(storedSync(storage).pending).toBeNull();
    expect(conflictHook).not.toHaveBeenCalled();
    expect(globalThis.items).toBe(local);
    expect(net.patches).toEqual([]);
    expect(fb._getSyncDebugState().uploadScheduled).toBe(false);
  });

  it('a failed pending write ends storage-unavailable and the first pull backs off', async () => {
    vi.useFakeTimers();
    const fb = loadFirebaseModule();
    const { store } = await signedIn(fb);
    dirtyLocal();
    store.updateSync = vi.fn(async () => ({ status: 'lock-lost' }));

    await fb._pullAfterSignIn({ trigger: 'startup' });

    expect(fb.fbGetSyncConflict()).toBeNull();
    expect(fb._getSyncDebugState()).toMatchObject({ firstPullRetryArmed: true, firstPullRetryMs: 1000 });
  });
});

describe('D19: a pending of another uid or session does not exist for this page (A0-4 item 2)', () => {
  it.each([
    ['another session', { sessionId: 'old-session' }],
    ['another uid', { uid: 'other-uid' }],
  ])('a pending of %s is ignored by the dequeue guard and the sidebar', async (_name, over) => {
    vi.useFakeTimers();
    installUiMocks();
    const fb = loadFirebaseModule();
    const { storage, net } = await signedIn(fb);
    const { mountAuthDom } = await import('./helpers/authDomFixture.js');
    mountAuthDom();
    patchStoredSync(storage, { pending: ownPending(storage, over) });
    await fb._loadCloudBaseline();

    expect(fb.fbGetSyncConflict()).toBeNull();
    fb._updateSyncUI();
    expect(document.getElementById('sync-status-text').classList.contains('is-conflict')).toBe(false);

    dirtyLocal();
    const r = await fb.syncToCloud();
    expect(r).toMatchObject({ ok: true, skipped: false });
    expect(net.patches).toHaveLength(1);
  });

  // The other half of the filter: a view read under another stored session is not this session's,
  // even when the pending in it names this uid and session. Today the session checks of a task and
  // the own-session read outside one stop such a read first; the filter itself must hold too.
  it('a pending of this uid and session in a view read under another stored session is ignored', async () => {
    vi.useFakeTimers();
    installUiMocks();
    const fb = loadFirebaseModule();
    const { storage } = await signedIn(fb);
    const sessionId = storage._data.lithium_auth.sessionId;
    const view = { ...storedSync(storage), pending: ownPending(storage) };
    const read = (authSessionId) => ({
      sync: view, authSessionId, hold: null, quarantined: false, baselineValid: true, clean: true, descends: true,
    });

    expect(fb._ownPending(view, sessionId, sessionId)).toMatchObject({ id: 'p-other' });
    expect(fb._ownPending(view, sessionId, 'another-session')).toBeNull();
    // The dequeue guard's and the sidebar's mirror, and D5c's "no pending of this session".
    expect(fb._mirrorOwnPending(view, sessionId, 'another-session')).toBeNull();
    expect(fb.fbGetSyncConflict()).toBeNull();
    expect(fb._d5cHolds({ ...read('another-session'), sync: { ...view, hold: null } }, sessionId)).toBe(true);
    expect(fb._d5cHolds({ ...read(sessionId), sync: { ...view, hold: null } }, sessionId)).toBe(false);
  });
});

describe('the clearing writes name pending: null in the same set (A1-4)', () => {
  it('the landing of the same content clears the stored pending in its own set', async () => {
    vi.useFakeTimers();
    const fb = loadFirebaseModule();
    let cloud = cloudDoc(fb, [canonLink('cloud')]);
    const { storage } = await signedIn(fb, { cloud: () => cloud });
    dirtyLocal();
    await pull(fb);
    cloud = cloudDoc(fb, globalThis.items, CLOUD_TS_2); // the cloud converged on the local content
    const sets = syncSets(storage);

    expect(await pull(fb, { manual: true, trigger: 'manual-pull' })).toMatchObject({ applied: true });

    const landing = sets.find((s) => s.data);
    expect(landing.sync).toMatchObject({ baseline: { kind: 'known', raw: CLOUD_TS_2 }, pending: null });
    expect(fb.fbGetSyncConflict()).toBeNull();
  });

  it('an upload\'s success (choose-local) clears the stored pending in the same set as its baseline', async () => {
    vi.useFakeTimers();
    const fb = loadFirebaseModule();
    const { storage } = await signedIn(fb);
    dirtyLocal();
    await pull(fb);
    const sets = syncSets(storage);

    expect(await fb.fbResolveSyncConflict('local')).toEqual({ ok: true });

    const adopt = sets.find((s) => s.sync.baseline.kind === 'known' && s.sync.baseline.raw === PATCH_TS);
    expect(adopt.sync).toMatchObject({ pending: null, inflight: null });
    expect(fb.fbGetSyncConflict()).toBeNull();
  });

  it('choose-cloud over an emptied cloud adopts it (cloudEmpty) with the pending cleared in the same set', async () => {
    vi.useFakeTimers();
    const fb = loadFirebaseModule();
    let cloud = cloudDoc(fb, [canonLink('cloud')]);
    const { storage } = await signedIn(fb, { cloud: () => cloud });
    dirtyLocal();
    await pull(fb);
    cloud = null;
    const sets = syncSets(storage);

    expect(await fb.fbResolveSyncConflict('cloud')).toEqual({ ok: true, code: 'no-cloud-data' });

    expect(sets[0].sync).toMatchObject({ baseline: { kind: 'absent' }, pending: null });
  });

  it('choose-local whose PATCH landed before its bookkeeping is recognised by the next pull (an in-flight hit clears the pending)', async () => {
    vi.useFakeTimers();
    const fb = loadFirebaseModule();
    let cloud = cloudDoc(fb, [canonLink('cloud')]);
    let landed = null;
    const { storage } = await signedIn(fb, {
      cloud: () => cloud,
      // The PATCH reaches the cloud, the answer never reaches the page (status 0: outcome unknown).
      patch: (url, options) => {
        landed = { updateTime: CLOUD_TS_2, fields: JSON.parse(options.body).fields };
        cloud = landed;
        return Promise.reject(new TypeError('Failed to fetch'));
      },
    });
    dirtyLocal();
    await pull(fb);
    expect((await fb.fbResolveSyncConflict('local')).ok).toBe(false);
    expect(landed).not.toBeNull();
    expect(storedSync(storage).pending).not.toBeNull();
    expect(storedSync(storage).inflight).toHaveLength(1);
    const sets = syncSets(storage);

    expect(await pull(fb)).toEqual({ applied: true, outcome: 'adopted' });

    expect(sets[0].sync).toMatchObject({ baseline: { kind: 'known', raw: CLOUD_TS_2 }, pending: null, inflight: null });
    expect(fb.fbGetSyncConflict()).toBeNull();
  });

  it.each([
    ['no option', {}],
    ['a synced cid', { syncedCid: 'g:any' }],
    ['clearInflight', { clearInflight: true }],
  ])('every _adoptCloudVersion call clears the stored pending in the same set (%s)', async (_name, options) => {
    vi.useFakeTimers();
    const fb = loadFirebaseModule();
    const { storage } = await signedIn(fb);
    patchStoredSync(storage, { pending: ownPending(storage) });
    const sets = syncSets(storage);

    await fb._enqueueSync({
      kind: 'pull', auto: false, manual: true,
      run: (ctx) => fb._adoptCloudVersion(ctx, fb._knownBaseline(CLOUD_TS_2), options),
    });

    expect(sets).toHaveLength(1);
    expect(sets[0].sync).toMatchObject({ baseline: { kind: 'known', raw: CLOUD_TS_2 }, pending: null });
  });
});

describe('every choice is judged again under the sync lock (A1-5)', () => {
  it('a choice whose pending another page resolved meanwhile gets no-conflict and writes nothing', async () => {
    vi.useFakeTimers();
    const fb = loadFirebaseModule();
    const { storage, net } = await signedIn(fb);
    dirtyLocal();
    await pull(fb);
    patchStoredSync(storage, { pending: null }); // another page's choice, its event not heard yet
    const before = storedSync(storage);

    expect(await fb.fbResolveSyncConflict('local')).toEqual({ ok: false, code: 'no-conflict' });
    expect(await fb.fbResolveSyncConflict('cloud')).toEqual({ ok: false, code: 'no-conflict' });

    expect(net.patches).toEqual([]);
    expect(storedSync(storage)).toEqual(before);
    expect(fb.fbGetSyncConflict()).toBeNull(); // the in-lock read corrected the mirror
  });

  it('choose-cloud captured on an older pending gets cloud-changed and lands nothing', async () => {
    vi.useFakeTimers();
    const fb = loadFirebaseModule();
    let cloud = cloudDoc(fb, [canonLink('cloud')]);
    const { storage } = await signedIn(fb, { cloud: () => cloud });
    dirtyLocal();
    const local = globalThis.items;
    await pull(fb);
    const first = storedSync(storage).pending.id;
    cloud = cloudDoc(fb, [canonLink('cloud-2')], CLOUD_TS_2);

    // A pull queued ahead moves the pending to the newer cloud version before the choice runs.
    const ahead = pull(fb, { manual: true, trigger: 'manual-pull' });
    const choice = fb.fbResolveSyncConflict('cloud');
    await ahead;

    expect(await choice).toEqual({ ok: false, code: 'cloud-changed' });
    expect(globalThis.items).toBe(local);
    expect(storedSync(storage).pending.id).not.toBe(first);
  });

  it('a dialog clicked after the mirror moved sends the rendered id and re-renders on cloud-changed', async () => {
    vi.useFakeTimers();
    installUiMocks();
    const fb = loadFirebaseModule();
    let cloud = cloudDoc(fb, [canonLink('cloud')]);
    const { storage, net } = await signedIn(fb, { cloud: () => cloud });
    const { mountAuthDom } = await import('./helpers/authDomFixture.js');
    mountAuthDom();
    dirtyLocal();
    await pull(fb);
    fb._openSyncConflictDialog(fb.fbGetSyncConflict());
    const rendered = fb.fbGetSyncConflict().id;
    // The pending moved to a newer cloud version without this dialog hearing of it.
    cloud = cloudDoc(fb, [canonLink('cloud-2'), canonLink('cloud-3')], CLOUD_TS_2);
    await pull(fb);
    const moved = storedSync(storage).pending.id;
    expect(moved).not.toBe(rendered);

    await fb._handleConflictChoice('local');

    expect(net.patches).toEqual([]);
    expect(document.getElementById('sync-conflict-overlay').classList.contains('hidden')).toBe(false);
    expect(document.getElementById('sync-conflict-error').textContent).toBe('dialog.syncConflict.cloudChanged');
    // Re-rendered from the pending now stored: the next click sends its id.
    expect(document.querySelector('#sync-conflict-cloud [data-field="shortcuts"]').textContent).toBe('dialog.syncConflict.shortcuts');
    expect(globalThis.t).toHaveBeenCalledWith('dialog.syncConflict.shortcuts', { count: 2 });
    expect(await fb._handleConflictChoice('local')).toBeUndefined();
    expect(net.patches).toHaveLength(1);
    expect(preconditionOf(net.patches[0].url)).toEqual({ updateTime: CLOUD_TS_2 });
  });

  it('choose-cloud after a pull marked the cloud absent hits the firewall', async () => {
    vi.useFakeTimers();
    const fb = loadFirebaseModule();
    let cloud = cloudDoc(fb, [canonLink('cloud')]);
    const { store, net } = await signedIn(fb, { cloud: () => cloud });
    dirtyLocal();
    await pull(fb);
    cloud = null;
    await pull(fb);
    expect(fb.fbGetSyncConflict()).toMatchObject({ cloudState: 'not-found' });
    store.setStatus({ quarantined: true });

    expect(await fb.fbResolveSyncConflict('cloud')).toEqual({ ok: false, code: 'quarantined' });
    expect(net.patches).toEqual([]);
  });

  it('choose-local succeeds after a failed network attempt', async () => {
    vi.useFakeTimers();
    const fb = loadFirebaseModule();
    let fail = true;
    const { storage, net } = await signedIn(fb, {
      patch: () => (fail ? Promise.reject(new TypeError('Failed to fetch')) : jsonResponse(200, { updateTime: PATCH_TS })),
    });
    dirtyLocal();
    await pull(fb);

    expect(await fb.fbResolveSyncConflict('local')).toEqual({ ok: false, code: 'network' });
    expect(storedSync(storage).pending).not.toBeNull();
    fail = false;
    expect(await fb.fbResolveSyncConflict('local')).toEqual({ ok: true });

    expect(net.patches).toHaveLength(2);
    expect(preconditionOf(net.patches[1].url)).toEqual({ updateTime: CLOUD_TS });
    expect(storedSync(storage).pending).toBeNull();
  });
});

describe('the mirror follows storage (A1-6, S2)', () => {
  it('a stale mirror is corrected by the next data event', async () => {
    vi.useFakeTimers();
    const fb = loadFirebaseModule();
    const { storage, store } = await signedIn(fb);
    fb._subscribeStore();
    dirtyLocal();
    await pull(fb);
    patchStoredSync(storage, { pending: null }); // another page's choice; its sync event was missed

    store.emit({ type: 'data', source: 'other' });
    await vi.advanceTimersByTimeAsync(0);

    expect(fb.fbGetSyncConflict()).toBeNull();
    expect(fb._getSyncDebugState().uploadScheduled).toBe(true); // the dirty record resumes uploading
  });

  it('a failed view read with a pending mirrored is retried on a ready page until the mirror is corrected', async () => {
    vi.useFakeTimers();
    const fb = loadFirebaseModule();
    const { storage, store } = await signedIn(fb);
    fb._subscribeStore();
    dirtyLocal();
    await pull(fb);
    patchStoredSync(storage, { pending: null });
    const read = store.readSyncView;
    let failures = 2;
    store.readSyncView = async () => {
      if (failures > 0) {
        failures -= 1;
        throw new Error('read failed');
      }
      return read();
    };

    store.emit({ type: 'sync', source: 'other' });
    await vi.advanceTimersByTimeAsync(0);
    expect(fb.fbGetSyncConflict()).not.toBeNull();
    expect(fb._getSyncDebugState()).toMatchObject({ syncViewReady: true, pendingRecheckArmed: true, pendingRecheckMs: 1000 });

    await vi.advanceTimersByTimeAsync(1000);
    expect(fb._getSyncDebugState()).toMatchObject({ pendingRecheckArmed: true, pendingRecheckMs: 2000 });
    await vi.advanceTimersByTimeAsync(2000);

    expect(fb.fbGetSyncConflict()).toBeNull();
    expect(fb._getSyncDebugState().pendingRecheckArmed).toBe(false);
  });

  // Task 1 review minor 3: a read overlapped twice leaves memory to the overlapping writers, but a
  // mirrored pending is still checked again later, so a missed clearing is corrected.
  it('a view read overlapped twice with a pending mirrored re-arms the re-check', async () => {
    vi.useFakeTimers();
    const fb = loadFirebaseModule();
    const { storage, store } = await signedIn(fb);
    fb._subscribeStore();
    dirtyLocal();
    await pull(fb);
    patchStoredSync(storage, { pending: null });
    const read = store.readSyncView;
    store.readSyncView = async () => {
      const r = await read();
      globalThis._adoptSyncView(r.view); // another write of the in-memory view overlaps every read
      return r;
    };

    store.emit({ type: 'sync', source: 'other' });
    await vi.advanceTimersByTimeAsync(0);
    expect(fb.fbGetSyncConflict()).not.toBeNull();
    expect(fb._getSyncDebugState()).toMatchObject({ pendingRecheckArmed: true, pendingRecheckMs: 1000 });

    store.readSyncView = read;
    await vi.advanceTimersByTimeAsync(1000);
    expect(fb.fbGetSyncConflict()).toBeNull();
    expect(fb._getSyncDebugState().pendingRecheckArmed).toBe(false);
  });

  // Task 1 review minor 3: the dequeue guard's in-lock read moves the mirror; the pill and an open
  // dialog follow at once, even when the task body itself shows nothing.
  it('a dequeue guard that finds the pending gone hides the pill and closes the dialog', async () => {
    vi.useFakeTimers();
    installUiMocks();
    const fb = loadFirebaseModule();
    const { storage } = await signedIn(fb);
    const synced = globalThis.items;
    dirtyLocal();
    await pull(fb);
    document.body.insertAdjacentHTML('beforeend', '<button id="sync-pending-pill" class="hidden"><span id="sync-pending-pill-label"></span></button>'
      + '<div id="sync-conflict-overlay" class="hidden"></div>');
    fb._updateSyncUI();
    fb._openSyncConflictDialog(fb.fbGetSyncConflict());
    expect(document.getElementById('sync-pending-pill').classList.contains('hidden')).toBe(false);
    globalThis.items = synced; // clean again: the upload body ends 'clean' with no UI update of its own
    patchStoredSync(storage, { pending: null }); // another page's choice; no event reached this page

    expect(await fb.syncToCloud()).toMatchObject({ skipped: true, reason: 'clean' });

    expect(fb.fbGetSyncConflict()).toBeNull();
    expect(document.getElementById('sync-pending-pill').classList.contains('hidden')).toBe(true);
    expect(document.getElementById('sync-conflict-overlay').classList.contains('hidden')).toBe(true);
  });

  it('a page loaded while a pending is stored mirrors it and opens no dialog', async () => {
    vi.useFakeTimers();
    const fb = loadFirebaseModule();
    const { storage, conflictHook } = await signedIn(fb);
    patchStoredSync(storage, { pending: ownPending(storage) });

    await fb._loadCloudBaseline();

    expect(fb.fbGetSyncConflict()).toMatchObject({ id: 'p-other', kind: 'conflict', cloudRaw: CLOUD_TS });
    expect(conflictHook).not.toHaveBeenCalled();
  });

  it('a read-only page shows a shared pending and refuses its choices', async () => {
    vi.useFakeTimers();
    const fb = loadFirebaseModule();
    const { storage, store, net } = await signedIn(fb);
    patchStoredSync(storage, { pending: ownPending(storage) });
    store.setStatus({ readOnly: true, readOnlyReason: 'read-failed', canWrite: false, load: 'read-failed' });
    await fb._loadCloudBaseline();

    expect(fb.fbGetSyncConflict()).toMatchObject({ id: 'p-other' });
    expect(await fb.fbResolveSyncConflict('local')).toEqual({ ok: false, code: 'storage-read-only' });
    expect(await fb.fbResolveSyncConflict('cloud')).toEqual({ ok: false, code: 'storage-read-only' });
    expect(net.gets + net.patches.length).toBe(0);
    expect(storedSync(storage).pending).toMatchObject({ id: 'p-other' });
  });

  it('the sign-out recovery path shows the stored pending again', async () => {
    vi.useFakeTimers();
    installUiMocks();
    const fb = loadFirebaseModule();
    const { storage, store } = await signedIn(fb);
    patchStoredSync(storage, { pending: ownPending(storage) });
    await fb._loadCloudBaseline();
    store.nextAuthResults.push({ status: 'write-failed' });

    await fb.fbSignOut();

    expect(fb.fbIsSignedIn()).toBe(true);
    expect(fb.fbGetSyncConflict()).toMatchObject({ id: 'p-other' });
  });

  it('the sign-out recovery path does not follow a read that a newer mirror write overlapped', async () => {
    vi.useFakeTimers();
    installUiMocks();
    const fb = loadFirebaseModule();
    const { storage, store } = await signedIn(fb);
    patchStoredSync(storage, { pending: ownPending(storage) });
    await fb._loadCloudBaseline();
    store.nextAuthResults.push({ status: 'write-failed' });
    const sessionId = storage._data.lithium_auth.sessionId;
    // The recovery's read returns the pending; before it resolves, a write of this page clears it in
    // storage and sets the mirror from that write (as a choice's landing does).
    const readSyncView = store.readSyncView.bind(store);
    store.readSyncView = async () => {
      const read = await readSyncView();
      store.readSyncView = readSyncView;
      patchStoredSync(storage, { pending: null });
      fb._mirrorOwnPending(storedSync(storage), sessionId, sessionId);
      return read;
    };

    await fb.fbSignOut();

    expect(store.readSyncView).toBe(readSyncView); // the overlapped read did happen
    expect(fb.fbIsSignedIn()).toBe(true);
    expect(fb.fbGetSyncConflict()).toBeNull();
  });
});

describe('a hidden page neither runs a task nor opens a dialog (A1-7)', () => {
  let visibility = 'visible';
  function controlVisibility() {
    visibility = 'visible';
    Object.defineProperty(document, 'visibilityState', { get: () => visibility, configurable: true });
  }
  afterEach(() => { delete document.visibilityState; });

  it('a task that acquires the sync lock on a hidden page goes back to the queue head and runs on shown', async () => {
    vi.useFakeTimers();
    controlVisibility();
    const fb = loadFirebaseModule();
    const { store, net } = await signedIn(fb);
    fb._subscribeStore();
    const withSyncLock = store.withSyncLock.bind(store);
    let grant;
    const granted = new Promise((resolve) => { grant = resolve; });
    store.withSyncLock = async (body, options) => {
      await granted;
      store.withSyncLock = withSyncLock;
      return withSyncLock(body, options);
    };

    const task = pull(fb, { manual: true, trigger: 'manual-pull' });
    visibility = 'hidden';
    grant();
    await vi.advanceTimersByTimeAsync(0);

    expect(net.gets).toBe(0);
    expect(fb._getSyncDebugState()).toMatchObject({ syncBusy: true, syncLockWaiting: false });

    visibility = 'visible';
    store.emit({ type: 'shown' });
    expect(await task).toMatchObject({ applied: true });
    expect(net.gets).toBe(1);
  });

  it('a page shown between the hidden requeue and its unshift still drains the requeued task', async () => {
    vi.useFakeTimers();
    controlVisibility();
    const fb = loadFirebaseModule();
    const { store, net } = await signedIn(fb);
    fb._subscribeStore();
    const withSyncLock = store.withSyncLock.bind(store);
    let grant;
    const granted = new Promise((resolve) => { grant = resolve; });
    store.withSyncLock = async (body, options) => {
      await granted;
      store.withSyncLock = withSyncLock;
      const out = await withSyncLock(body, options);
      // The lock is released; the page is shown before the queue loop resumes. Its 'shown' drain
      // returns at once, because the requeued task is still the current one.
      visibility = 'visible';
      store.emit({ type: 'shown' });
      return out;
    };

    const task = pull(fb, { manual: true, trigger: 'manual-pull' });
    visibility = 'hidden';
    grant();
    await vi.advanceTimersByTimeAsync(0);

    expect(net.gets).toBe(1);
    expect(await task).toMatchObject({ applied: true });
    expect(fb._getSyncDebugState()).toMatchObject({ syncBusy: false });
  });

  it.each([
    ['opens on shown', false],
    ['not if the pending was resolved meanwhile', true],
  ])('a dialog notified after the page turned hidden during the GET %s', async (_name, resolvedMeanwhile) => {
    vi.useFakeTimers();
    controlVisibility();
    const fb = loadFirebaseModule();
    const cloud = cloudDoc(fb, [canonLink('cloud')]);
    const { storage, store, conflictHook } = await signedIn(fb, {
      cloud: () => {
        visibility = 'hidden';
        return cloud;
      },
    });
    fb._subscribeStore();
    dirtyLocal();

    await pull(fb, { manual: true, trigger: 'manual-pull' });
    expect(storedSync(storage).pending).not.toBeNull();
    expect(conflictHook).not.toHaveBeenCalled();

    if (resolvedMeanwhile) {
      patchStoredSync(storage, { pending: null });
      store.emit({ type: 'sync', source: 'other' });
      await vi.advanceTimersByTimeAsync(0);
    }
    visibility = 'visible';
    store.emit({ type: 'shown' });
    await vi.advanceTimersByTimeAsync(0);

    expect(conflictHook).toHaveBeenCalledTimes(resolvedMeanwhile ? 0 : 1);
  });

  it('_maybeFirstPullOnShown skips while the cloud format is too new', async () => {
    vi.useFakeTimers();
    const fb = loadFirebaseModule();
    const newer = cloudDoc(fb, [canonLink('cloud')]);
    newer.fields.format_version = { integerValue: '99' };
    const { store, net } = await signedIn(fb, { cloud: () => newer });
    fb._subscribeStore();
    await fb._loadCloudBaseline();
    const { storage } = { storage: globalThis.chrome };
    patchStoredSync(storage, { baseline: { kind: 'unknown' } });
    await fb._loadCloudBaseline();
    await pull(fb, { manual: true, trigger: 'manual-pull' });
    expect(fb._getSyncDebugState().cloudFormatTooNew).toBe(true);
    const gets = net.gets;

    store.emit({ type: 'shown' });
    await vi.advanceTimersByTimeAsync(0);

    expect(net.gets).toBe(gets);
  });
});

// The writer of the local record opens an automatic upload's pending only while the lock broker
// says its page is open; when it cannot tell (null) or says no, this page keeps it and opens it.
describe('an automatic upload\'s pending and the writer page\'s liveness', () => {
  const PRECONDITION = () => jsonResponse(400, { error: { status: 'FAILED_PRECONDITION', message: 'FAILED_PRECONDITION' } });

  it.each([
    ['cannot tell (null)', null, 'self'],
    ['is gone (false)', false, 'self'],
    ['is open (true)', true, 'writer'],
  ])('when the writer page %s, the 412 recovery\'s pending is %s\'s', async (_name, live, owner) => {
    vi.useFakeTimers();
    const fb = loadFirebaseModule();
    const { storage, store, conflictHook } = await signedIn(fb, { patch: PRECONDITION });
    const consistent = store.readConsistent;
    store.readConsistent = async () => ({ ...(await consistent()), writer: 'writer-page' });
    const asked = [];
    store.pageLive = async (pageId) => { asked.push(pageId); return live; };
    dirtyLocal();

    await fb.syncToCloud();

    const pending = storedSync(storage).pending;
    expect(pending).toMatchObject({ kind: 'conflict', info: { trigger: 'upload-precondition' } });
    expect(asked).toEqual(['writer-page']);
    expect(pending.initiator).toBe(owner === 'self' ? store.pageId() : 'writer-page');
    expect(conflictHook).toHaveBeenCalledTimes(owner === 'self' ? 1 : 0);
  });
});
