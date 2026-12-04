import { describe, it, expect, vi, afterEach } from 'vitest';
import { loadFirebaseModule } from './helpers/loadFirebaseModule.js';
import { jsonResponse, deferred } from './helpers/mockFetch.js';
import {
  setupSignedInFirebase,
  firestoreGetRoute,
  firestorePatchRoute,
  SEED_UPDATE_TIME,
  TEST_UID,
  patchStoredSync,
  storedBaseUid,
} from './helpers/setupSignedInFirebase.js';
import { authRecord } from './helpers/seedStoreRecords.js';
import { granted } from './helpers/syncLockWrites.js';

// Stage 2 Task 14: firebase.js writes the baseline and the sync metadata ONLY through
// LithiumStore.updateSync and reads them ONLY through LithiumStore.readSyncView (the store owns the
// keys: the two v1 baseline keys, the baseline uid and lithium_sync_transit, ruling F9).

const UID_KEY = '_fb_sync_baseline_uid';
// Stage 3b: lithium_sync replaces the v1 baseline keys, the baseline uid and the transit record.
const SYNC_KEYS = ['lithium_sync', '_fb_cloud_update_time', '_fb_cloud_sync_ts', UID_KEY, 'lithium_sync_transit'];
const OTHER_TS = '2024-05-01T00:00:00.000000Z';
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
    // Stage 3b A2-8: the write before the PATCH (under the task's sync grant), then the adoption.
    expect(globalThis.LithiumStore.calls.updateSync.length - updates).toBe(2);
    const syncSets = setSpy.mock.calls.map(([v]) => v).filter(touchesSyncKeys);
    expect(syncSets).toHaveLength(2);
    expect(Object.keys(syncSets[1])).toEqual(['lithium_sync']);
    expect(syncSets[1].lithium_sync).toMatchObject({
      baseline: { kind: 'known', raw: PATCH_TS }, baseUid: TEST_UID, syncedCid: globalThis.LithiumStore.snapshot().cid,
    });
  });

  // Addendum B 0.9 (D6): an adoption without a synced cid keeps the stored one only while the view
  // already names this account; a view of another account (or none: a first sign-in) has a synced
  // cid that describes no version of this account's cloud, so it is cleared.
  it('adopting a cloud version for another account clears syncedCid', async () => {
    const fb = loadFirebaseModule();
    const { storage } = await setupSignedInFirebase(fb);
    const store = globalThis.LithiumStore;
    const sessionId = store.readAuth().sessionId;
    // The double does not check the grant beyond its presence (stage 3b A2-4).
    const ctx = { alive: () => true, sessionId, syncGrant: Object.freeze({ lock: 'sync' }) };
    // _adoptCloudVersion is not in the loader's export list: called as the classic-script global.
    const transit = () => storage._data.lithium_sync;
    expect(transit().syncedCid).toEqual(expect.any(String));
    const synced = transit().syncedCid;

    // Same account: kept.
    expect(await globalThis._adoptCloudVersion(ctx, { kind: 'absent' })).toBe(true);
    expect(transit().syncedCid).toBe(synced);

    for (const before of ['other-uid', null]) {
      await granted(store).updateSync((view) => ({ ...view, baseUid: before, syncedCid: synced }), { sessionId });
      expect(await globalThis._adoptCloudVersion(ctx, { kind: 'absent' })).toBe(true);
      expect(transit().syncedCid).toBeNull();
      expect(storedBaseUid(storage)).toBe(TEST_UID);
    }
    // An explicit synced cid is written as given.
    await granted(store).updateSync((view) => ({ ...view, baseUid: 'other-uid' }), { sessionId });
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

describe('§8 re-read through readConsistent (stage 3b A2-6)', () => {
  const KNOWN = () => globalThis._knownBaseline(SEED_UPDATE_TIME);
  const ABSENT = { kind: 'absent' };
  const UNKNOWN = { kind: 'unknown' };

  // [case, storage patch (lithium_auth, or `sync`: fields of the stored lithium_sync; `sync: null`
  // stores an invalid record), mem, expected, expected with exemptValueDiff]
  const UNKNOWN_SYNC = { sync: { baseline: { kind: 'unknown' } } };
  const rows = [
    // Stage 3a Task 2: another page signed out (lithium_auth signed out, a new session).
    ['auth cleared', { lithium_auth: authRecord({ signedOut: true, sessionId: 'other-session' }) }, 'known', 'baseline-cleared', 'baseline-cleared'],
    ['auth cleared', { lithium_auth: authRecord({ signedOut: true, sessionId: 'other-session' }) }, 'unknown', 'baseline-cleared', 'baseline-cleared'],
    // A2-6: another page signed in to a new session (this page has not followed it yet).
    ['session changed', { lithium_auth: authRecord({ uid: 'other-uid', sessionId: 'other-session' }) }, 'known', 'session-changed', 'session-changed'],
    ['session changed', { lithium_auth: authRecord({ sessionId: 'other-session' }) }, 'unknown', 'session-changed', 'session-changed'],
    // The legacy keys alone are no auth (only lithium_auth counts past the migration).
    ['legacy keys only', { lithium_auth: undefined, _fb_refresh: 'r', _fb_uid: 'u' }, 'known', 'baseline-cleared', 'baseline-cleared'],
    // Another page signed out (the store sets the baseline Unknown in lithium_sync).
    ['baseline Unknown', UNKNOWN_SYNC, 'known', 'baseline-cleared', 'baseline-cleared'],
    ['baseline Unknown', UNKNOWN_SYNC, 'absent', 'baseline-cleared', 'baseline-cleared'],
    ['baseline Unknown', UNKNOWN_SYNC, 'unknown', 'baseline-pull', 'proceed'],
    // Spec §4.3 invalid-sync-record row: an invalid lithium_sync reads as the default view (Unknown).
    ['invalid sync record', { sync: null }, 'known', 'baseline-cleared', 'baseline-cleared'],
    ['invalid sync record', { sync: null }, 'unknown', 'baseline-pull', 'proceed'],
    ['valid stored', {}, 'unknown', 'baseline-pull', 'proceed'],
    // Stage 3b A3-1 (review 1 I3): a differing stored value proceeds; the upload's I4 read judges D5c.
    ['differs', { sync: { baseline: { kind: 'known', raw: OTHER_TS } } }, 'known', 'proceed', 'proceed'],
    ['absent vs known', { sync: { baseline: { kind: 'absent' } } }, 'known', 'proceed', 'proceed'],
    ['known vs absent', {}, 'absent', 'proceed', 'proceed'],
    ['same', {}, 'known', 'proceed', 'proceed'],
    ['same instant, other digits', { sync: { baseline: { kind: 'known', raw: '2024-01-01T00:00:00.000000000Z' } } }, 'known', 'proceed', 'proceed'],
    ['same absent', { sync: { baseline: { kind: 'absent' } } }, 'absent', 'proceed', 'proceed'],
  ];

  it.each(rows)('%s (row %#)', async (_case, patch, memKind, expected, exempt) => {
    const fb = loadFirebaseModule();
    const { storage } = await setupSignedInFirebase(fb);
    for (const [k, v] of Object.entries(patch)) {
      if (k === 'sync' && v === null) storage._data.lithium_sync = { schema: 1, junk: true };
      else if (k === 'sync') patchStoredSync(storage, v);
      else if (v === undefined) delete storage._data[k];
      else storage._data[k] = v;
    }
    const mem = { known: KNOWN(), absent: ABSENT, unknown: UNKNOWN }[memKind];
    const getSpy = vi.spyOn(storage.storage.local, 'get');
    const viewSpy = vi.spyOn(globalThis.LithiumStore, 'readConsistent');

    const read = await fb._readSyncStorage();

    expect(viewSpy).toHaveBeenCalledTimes(1);
    // The only storage read is the store's own (one get, through readConsistent).
    expect(getSpy).toHaveBeenCalledTimes(1);
    expect(fb._decideUploadStorage(read, mem)).toBe(expected);
    expect(fb._decideUploadStorage(read, mem, { exemptValueDiff: true })).toBe(exempt);
  });

  it('a sync view read that rejects is storage-unavailable', async () => {
    const fb = loadFirebaseModule();
    await setupSignedInFirebase(fb);
    globalThis.LithiumStore.readConsistent = async () => { throw new Error('read failed'); };
    expect(fb._decideUploadStorage(await fb._readSyncStorage(), globalThis._knownBaseline(SEED_UPDATE_TIME)))
      .toBe('storage-unavailable');
  });
});

describe('auth load and sign-out', () => {
  it('_loadAuth does not seed the baseline uid (moved into the stage-2 migration, review I7)', async () => {
    const fb = loadFirebaseModule();
    const { storage } = await setupSignedInFirebase(fb);
    patchStoredSync(storage, { baseUid: null });
    const setSpy = vi.spyOn(storage.storage.local, 'set');
    const updates = globalThis.LithiumStore.calls.updateSync.length;

    await fb._loadAuth();

    expect(setSpy).not.toHaveBeenCalled();
    expect(globalThis.LithiumStore.calls.updateSync.length).toBe(updates);
    expect(storedBaseUid(storage)).toBeNull();
  });

  it('_clearAuth flags the baseline Unknown through updateSync and removes only auth keys', async () => {
    const fb = loadFirebaseModule();
    const { storage } = await setupSignedInFirebase(fb);
    const before = { ...storage._data };
    const removeSpy = vi.spyOn(storage.storage.local, 'remove');

    await fb._clearAuth();

    for (const [keys] of removeSpy.mock.calls) for (const k of keys) expect(SYNC_KEYS).not.toContain(k);
    for (const k of ['_fb_refresh', '_fb_uid', '_fb_email_verified', '_fb_email']) expect(storage._data).not.toHaveProperty(k);
    // Stage 3b (A1-1): the baseline is Unknown; the account and the synced cid are kept.
    expect(storage._data.lithium_sync).toMatchObject({
      baseline: { kind: 'unknown' }, baseUid: TEST_UID, syncedCid: before.lithium_sync.syncedCid,
    });
    expect((await globalThis.LithiumStore.readSyncView()).view.baseline).toEqual({ kind: 'unknown' });
    expect(fb._getCloudBaseline()).toEqual({ baseline: { kind: 'unknown' }, lastCloudTs: 0 });
  });

  // Stage 3a Task 2 (A2-8): the baseline flag and the signed-out record are ONE updateAuth; the
  // sign-out no longer goes through updateSync. The page-level outcomes (signing-out pane, refused
  // writes, another page's sign-in during the wait) are in test/firebase.session-follow.test.js.
  it('_clearAuth writes the sign-out through updateAuth only', async () => {
    const fb = loadFirebaseModule();
    await setupSignedInFirebase(fb);
    const store = globalThis.LithiumStore;
    const updates = store.calls.updateSync.length;

    await expect(fb._clearAuth()).resolves.toBe(true);

    expect(store.calls.updateSync.length).toBe(updates);
    expect(store.calls.updateAuth).toEqual([{ next: { signedOut: true }, expectSessionId: 'seed-session', newSession: true }]);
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
    patchStoredSync(storage, { baseline: { kind: 'unknown' } });
    fb._resetSession();
    gate.resolve();
    await loading;

    expect(reads).toBe(2);
    expect(fb._getCloudBaseline()).toEqual({ baseline: { kind: 'unknown' }, lastCloudTs: 0 });
  });
});
