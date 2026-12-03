import { describe, it, expect, vi, afterEach } from 'vitest';
import { loadFirebaseModule } from './helpers/loadFirebaseModule.js';
import { jsonResponse, deferred } from './helpers/mockFetch.js';
import {
  setupSignedInFirebase,
  firestoreGetRoute,
  firestorePatchRoute,
  SEED_UPDATE_TIME,
  SEED_UPDATE_MS,
  TEST_UID,
} from './helpers/setupSignedInFirebase.js';

// Stage 2 Task 14: firebase.js writes the baseline and the sync metadata ONLY through
// LithiumStore.updateSync and reads them ONLY through LithiumStore.readSyncView (the store owns the
// keys: the two v1 baseline keys, the baseline uid and lithium_sync_transit, ruling F9).

const RAW_KEY = '_fb_cloud_update_time';
const MS_KEY = '_fb_cloud_sync_ts';
const UID_KEY = '_fb_sync_baseline_uid';
const SYNC_KEYS = [RAW_KEY, MS_KEY, UID_KEY, 'lithium_sync_transit'];
const OTHER_TS = '2024-05-01T00:00:00.000000Z';
const OTHER_MS = Date.parse('2024-05-01T00:00:00Z');
const PATCH_TS = '2024-06-03T00:00:00.000000Z';

const touchesSyncKeys = (obj) => SYNC_KEYS.some((k) => k in obj);

function recording({ get = async () => jsonResponse(404, {}) } = {}) {
  const log = [];
  const routes = [
    firestoreGetRoute(() => { log.push('GET'); return get(); }),
    firestorePatchRoute(() => { log.push('PATCH'); return jsonResponse(200, { updateTime: PATCH_TS }); }),
  ];
  return { log, routes };
}

afterEach(() => {
  vi.useRealTimers();
  for (const name of [
    'chrome', 'fetch', 'items', 'customEngines', 'selectedEngineId', 'clocks', 'mainGridColumns',
    'applyWallpaper', 'applyMainGridColumns', 'render', 'getSelectedEngine', 'onSyncConflict', 'LithiumStore', 't',
  ]) delete globalThis[name];
  document.body.innerHTML = '';
});

describe('adoption through updateSync', () => {
  it('adopting a cloud version is a single storage write', async () => {
    const fb = loadFirebaseModule();
    const { log, routes } = recording();
    const { storage } = await setupSignedInFirebase(fb, { extraRoutes: routes });
    globalThis.items = [{ id: 'local-edit' }];
    const setSpy = vi.spyOn(storage.storage.local, 'set');
    const updates = globalThis.LithiumStore.calls.updateSync.length;

    expect(await fb.syncToCloud({ force: true })).toMatchObject({ ok: true, skipped: false });

    expect(log).toEqual(['PATCH']);
    expect(globalThis.LithiumStore.calls.updateSync.length - updates).toBe(1);
    const syncSets = setSpy.mock.calls.map(([v]) => v).filter(touchesSyncKeys);
    expect(syncSets).toHaveLength(1);
    expect(syncSets[0]).toMatchObject({
      [RAW_KEY]: PATCH_TS,
      [UID_KEY]: TEST_UID,
      lithium_sync_transit: { syncedCid: globalThis.LithiumStore.snapshot().cid, baselineInvalid: false },
    });
  });

  // Addendum B 0.9 (D6): an adoption without a synced cid keeps the stored one only while the view
  // already names this account; a view of another account (or none: a first sign-in) has a synced
  // cid that describes no version of this account's cloud, so it is cleared.
  it('adopting a cloud version for another account clears syncedCid', async () => {
    const fb = loadFirebaseModule();
    const { storage } = await setupSignedInFirebase(fb);
    const ctx = { alive: () => true };
    // _adoptCloudVersion is not in the loader's export list: called as the classic-script global.
    const transit = () => storage._data.lithium_sync_transit;
    expect(transit().syncedCid).toEqual(expect.any(String));
    const synced = transit().syncedCid;

    // Same account: kept.
    expect(await globalThis._adoptCloudVersion(ctx, { kind: 'absent' })).toBe(true);
    expect(transit().syncedCid).toBe(synced);

    for (const before of ['other-uid', null]) {
      await globalThis.LithiumStore.updateSync((view) => ({ ...view, baseUid: before, syncedCid: synced }));
      expect(await globalThis._adoptCloudVersion(ctx, { kind: 'absent' })).toBe(true);
      expect(transit().syncedCid).toBeNull();
      expect(storage._data[UID_KEY]).toBe(TEST_UID);
    }
    // An explicit synced cid is written as given.
    await globalThis.LithiumStore.updateSync((view) => ({ ...view, baseUid: 'other-uid' }));
    expect(await globalThis._adoptCloudVersion(ctx, { kind: 'absent' }, { syncedCid: 'given' })).toBe(true);
    expect(transit().syncedCid).toBe('given');
  });

  it('updateSync failure ends the task as storage-unavailable without a PATCH', async () => {
    const fb = loadFirebaseModule();
    const { log, routes } = recording(); // cloud 404: the baseline pull adopts Absent, then PATCHes
    await setupSignedInFirebase(fb, { extraRoutes: routes, baseline: null });
    globalThis.items = [{ id: 'local-edit' }];
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    for (const status of ['read-only', 'lock-unavailable', 'lock-timeout', 'lock-lost', 'write-failed']) {
      log.length = 0;
      globalThis.LithiumStore.updateSync = async () => ({ status });

      await expect(fb.syncToCloud(), status).rejects.toMatchObject({ code: 'storage-unavailable' });

      expect(log, status).toEqual(['GET']);
      expect(fb._getCloudBaseline().baseline.kind, status).toBe('unknown');
    }
    warn.mockRestore();
    err.mockRestore();
  });
});

describe('§8 re-read through readSyncView', () => {
  const KNOWN = () => globalThis._knownBaseline(SEED_UPDATE_TIME);
  const ABSENT = { kind: 'absent' };
  const UNKNOWN = { kind: 'unknown' };

  // [case, storage patch (undefined deletes a key), mem, expected, expected with exemptValueDiff]
  const rows = [
    ['auth cleared', { _fb_refresh: undefined }, 'known', 'baseline-cleared', 'baseline-cleared'],
    ['auth cleared', { _fb_refresh: undefined }, 'unknown', 'baseline-cleared', 'baseline-cleared'],
    ['keys missing', { [RAW_KEY]: undefined, [MS_KEY]: undefined }, 'known', 'baseline-cleared', 'baseline-cleared'],
    ['keys missing', { [RAW_KEY]: undefined, [MS_KEY]: undefined }, 'absent', 'baseline-cleared', 'baseline-cleared'],
    ['keys missing', { [RAW_KEY]: undefined, [MS_KEY]: undefined }, 'unknown', 'baseline-pull', 'proceed'],
    // Another page signed out (Task 14): the store flags the baseline invalid, the keys stay.
    ['flagged invalid', { lithium_sync_transit: { baselineInvalid: true } }, 'known', 'baseline-cleared', 'baseline-cleared'],
    // Spec §17 row 10 (GC 8, ruling F15): a stored value that fails the I1 check reads as Unknown
    // through the store's sync view, so the old "invalid stored → recovery-pull" row now stops
    // (the conservative direction); it only arises when old and new versions both write the keys.
    ['invalid stored (I1)', { [MS_KEY]: SEED_UPDATE_MS + 1 }, 'known', 'baseline-cleared', 'baseline-cleared'],
    ['invalid stored (I1)', { [MS_KEY]: SEED_UPDATE_MS + 1 }, 'absent', 'baseline-cleared', 'baseline-cleared'],
    ['invalid stored (I1)', { [MS_KEY]: SEED_UPDATE_MS + 1 }, 'unknown', 'baseline-pull', 'proceed'],
    ['ms-only migration state', { [RAW_KEY]: undefined }, 'known', 'baseline-cleared', 'baseline-cleared'],
    ['valid stored', {}, 'unknown', 'baseline-pull', 'proceed'],
    ['differs', { [RAW_KEY]: OTHER_TS, [MS_KEY]: OTHER_MS }, 'known', 'recovery-pull', 'proceed'],
    ['absent vs known', { [RAW_KEY]: 'absent', [MS_KEY]: 0 }, 'known', 'recovery-pull', 'proceed'],
    ['known vs absent', {}, 'absent', 'recovery-pull', 'proceed'],
    ['same', {}, 'known', 'proceed', 'proceed'],
    ['same instant, other digits', { [RAW_KEY]: '2024-01-01T00:00:00.000000000Z' }, 'known', 'proceed', 'proceed'],
    ['same absent', { [RAW_KEY]: 'absent', [MS_KEY]: 0 }, 'absent', 'proceed', 'proceed'],
  ];

  it.each(rows)('%s (row %#)', async (_case, patch, memKind, expected, exempt) => {
    const fb = loadFirebaseModule();
    const { storage } = await setupSignedInFirebase(fb);
    for (const [k, v] of Object.entries(patch)) {
      if (v === undefined) delete storage._data[k];
      else if (k === 'lithium_sync_transit') storage._data[k] = { ...storage._data[k], ...v };
      else storage._data[k] = v;
    }
    const mem = { known: KNOWN(), absent: ABSENT, unknown: UNKNOWN }[memKind];
    const getSpy = vi.spyOn(storage.storage.local, 'get');
    const viewSpy = vi.spyOn(globalThis.LithiumStore, 'readSyncView');

    const read = await fb._readSyncStorage();

    expect(viewSpy).toHaveBeenCalledTimes(1);
    // The only storage read is the store's own (one get, through readSyncView).
    expect(getSpy).toHaveBeenCalledTimes(1);
    expect(fb._decideUploadStorage(read, mem)).toBe(expected);
    expect(fb._decideUploadStorage(read, mem, { exemptValueDiff: true })).toBe(exempt);
  });

  it('a sync view read that rejects is storage-unavailable', async () => {
    const fb = loadFirebaseModule();
    await setupSignedInFirebase(fb);
    globalThis.LithiumStore.readSyncView = async () => { throw new Error('read failed'); };
    expect(fb._decideUploadStorage(await fb._readSyncStorage(), globalThis._knownBaseline(SEED_UPDATE_TIME)))
      .toBe('storage-unavailable');
  });
});

describe('auth load and sign-out', () => {
  it('_loadAuth does not seed the baseline uid (moved into the stage-2 migration, review I7)', async () => {
    const fb = loadFirebaseModule();
    const { storage } = await setupSignedInFirebase(fb);
    delete storage._data[UID_KEY];
    const setSpy = vi.spyOn(storage.storage.local, 'set');
    const updates = globalThis.LithiumStore.calls.updateSync.length;

    await fb._loadAuth();

    expect(setSpy).not.toHaveBeenCalled();
    expect(globalThis.LithiumStore.calls.updateSync.length).toBe(updates);
    expect(storage._data).not.toHaveProperty(UID_KEY);
  });

  it('_clearAuth flags the baseline Unknown through updateSync and removes only auth keys', async () => {
    const fb = loadFirebaseModule();
    const { storage } = await setupSignedInFirebase(fb);
    storage._data[UID_KEY] = TEST_UID;
    const before = { ...storage._data };
    const removeSpy = vi.spyOn(storage.storage.local, 'remove');

    await fb._clearAuth();

    for (const [keys] of removeSpy.mock.calls) for (const k of keys) expect(SYNC_KEYS).not.toContain(k);
    for (const k of ['_fb_refresh', '_fb_uid', '_fb_email_verified', '_fb_email']) expect(storage._data).not.toHaveProperty(k);
    // Spec §17 row 10: the keys stay, flagged invalid; the account and the synced cid are kept.
    expect(storage._data.lithium_sync_transit).toMatchObject({
      baselineInvalid: true, syncedCid: before.lithium_sync_transit.syncedCid,
    });
    expect(storage._data[UID_KEY]).toBe(TEST_UID);
    expect((await globalThis.LithiumStore.readSyncView()).view.baseline).toEqual({ kind: 'unknown' });
    expect(fb._getCloudBaseline()).toEqual({ baseline: { kind: 'unknown' }, lastCloudTs: 0 });
  });

  it('_clearAuth still removes the auth keys when the baseline write is refused', async () => {
    const fb = loadFirebaseModule();
    const { storage } = await setupSignedInFirebase(fb);
    globalThis.LithiumStore.updateSync = async () => ({ status: 'read-only' });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    await fb._clearAuth();

    expect(storage._data).not.toHaveProperty('_fb_refresh');
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });
});

// Ruling R-FIN5 (final review sync m-1): the sign-out still invalidates the baseline before the
// auth keys go (spec §17 row 10), but the sidebar shows the signed-out pane before the data-lock
// wait, and a late removal never deletes another tab's fresh sign-in.
describe('sign-out while the baseline write waits for the data lock (R-FIN5)', () => {
  function sidebar() {
    globalThis.t = (key) => key;
    document.body.innerHTML = `
      <span id="sync-status-text"></span>
      <div id="sync-login-section" class="hidden"></div>
      <div id="sync-logged-section"></div>`;
    return {
      loginShown: () => !document.getElementById('sync-login-section').classList.contains('hidden'),
      loggedShown: () => !document.getElementById('sync-logged-section').classList.contains('hidden'),
    };
  }

  // updateSync parks on a gate (a slow lock holder); `entered` resolves once it is called.
  function parkUpdateSync() {
    const store = globalThis.LithiumStore;
    const real = store.updateSync.bind(store);
    const gate = deferred();
    const entered = deferred();
    store.updateSync = async (fn) => {
      entered.resolve();
      await gate.promise;
      return real(fn);
    };
    return { gate, entered };
  }

  it('the sidebar shows the signed-out pane before the data-lock wait ends', async () => {
    const fb = loadFirebaseModule();
    const { storage } = await setupSignedInFirebase(fb);
    const ui = sidebar();
    fb._updateSyncUI();
    expect(ui.loggedShown()).toBe(true);
    const { gate, entered } = parkUpdateSync();

    const signingOut = fb.fbSignOut();
    await entered.promise;

    expect(ui.loginShown()).toBe(true);
    expect(ui.loggedShown()).toBe(false);
    // Spec §17 row 10: the keys are still there until the baseline write is done.
    expect(storage._data).toHaveProperty('_fb_refresh');
    gate.resolve();
    await signingOut;
    expect(storage._data).not.toHaveProperty('_fb_refresh');
    expect(ui.loginShown()).toBe(true);
  });

  it('another tab\'s sign-in during the wait keeps its auth keys', async () => {
    const fb = loadFirebaseModule();
    const { storage } = await setupSignedInFirebase(fb);
    const { gate, entered } = parkUpdateSync();

    const signingOut = fb._clearAuth();
    await entered.promise;
    const fresh = {
      _fb_refresh: 'other-tab-refresh', _fb_uid: 'other-uid', _fb_email_verified: true, _fb_email: 'o@example.test',
    };
    Object.assign(storage._data, fresh);
    gate.resolve();
    await signingOut;

    expect(storage._data).toMatchObject(fresh);
  });
});

describe('sync view load across a session change (13b Minor)', () => {
  it('a read in flight across a session change is not adopted; the view is re-read', async () => {
    const fb = loadFirebaseModule();
    const { storage } = await setupSignedInFirebase(fb);
    const store = globalThis.LithiumStore;
    const realRead = store.readSyncView.bind(store);
    const gate = deferred();
    let reads = 0;
    store.readSyncView = async () => {
      reads += 1;
      const r = await realRead();
      if (reads === 1) await gate.promise; // the stale read: the Known baseline before the sign-out
      return r;
    };

    const loading = fb._loadCloudBaseline();
    await vi.waitFor(() => expect(reads).toBe(1));
    // Sign-out on another page flagged the baseline invalid; this page's session resets.
    storage._data.lithium_sync_transit = { ...storage._data.lithium_sync_transit, baselineInvalid: true };
    fb._resetSession();
    gate.resolve();
    await loading;

    expect(reads).toBe(2);
    expect(fb._getCloudBaseline()).toEqual({ baseline: { kind: 'unknown' }, lastCloudTs: 0 });
  });
});
