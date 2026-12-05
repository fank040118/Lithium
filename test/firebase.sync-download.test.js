import { describe, it, expect, vi, afterEach } from 'vitest';
import { loadFirebaseModule } from './helpers/loadFirebaseModule.js';
import { createMockChromeStorage } from './helpers/mockChromeStorage.js';
import { createRoutedFetch, jsonResponse } from './helpers/mockFetch.js';
import { TEST_UID, setupSignedInFirebase, firestoreGetRoute, firestorePatchRoute, setBaseline, markSynced, storedBaselineRaw, patchStoredSync, storedBaseUid } from './helpers/setupSignedInFirebase.js';
import { canonLink } from './helpers/canonicalItems.js';
import { bootRealStore } from './helpers/firebaseRealStore.js';
import { installGlobalsStore } from './helpers/globalsStore.js';
import { unloadStoreModule } from './helpers/loadStoreModule.js';
import { authRecord } from './helpers/seedStoreRecords.js';

// Since stage 2 Task 11 the landing goes through LithiumStore.replace. The landing tests below run
// against the real store (bootRealStore: a seeded lithium_data record, the snapshot mirrored onto
// the app globals like app.js does); the others use setupSignedInFirebase's store double.
const CLOCK = (id) => ({ id, tz: 'Asia/Shanghai', key: 'beijing' });

afterEach(() => {
  unloadStoreModule();
  delete globalThis.LithiumStore;
  delete globalThis.chrome;
  delete globalThis.fetch;
  delete globalThis.items;
  delete globalThis.customEngines;
  delete globalThis.selectedEngineId;
  delete globalThis.clocks;
  delete globalThis.mainGridColumns;
  delete globalThis.applyWallpaper;
  delete globalThis.applyMainGridColumns;
  delete globalThis.render;
  delete globalThis.getSelectedEngine;
  delete globalThis.normalizeFolderChildItemSizes;
  delete globalThis.clampMainGridColumns;
  delete globalThis.onSyncConflict;
  document.body.innerHTML = '';
});

function base64urlEncode(payload) {
  return btoa(JSON.stringify(payload))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
}

function firestoreDoc(fb, { items, engines, selectedEngine, clocks, gridColumns, updateTime }) {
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

// The real store over a clean record (its syncedCid is its own cid, stage 2 Task 13), with the
// sync view loaded into fb (setupSignedInFirebase ran without a store, so nothing was read then).
async function bootClean(fb, storage, fields = {}) {
  const store = await bootRealStore(storage, fields, { syncedCid: true, keepSignedInBaseline: true });
  await fb._loadCloudBaseline();
  return store;
}

describe('syncFromCloud', () => {
  it('returns false without a network call when not signed in', async () => {
    const fb = loadFirebaseModule();
    let fetchCalled = false;
    globalThis.fetch = async () => {
      fetchCalled = true;
      throw new Error('should not be called');
    };

    const result = await fb.syncFromCloud();

    expect(result).toBe(false);
    expect(fetchCalled).toBe(false);
  });

  it('returns false when the cloud document does not exist yet', async () => {
    const fb = loadFirebaseModule();
    await setupSignedInFirebase(fb, {
      extraRoutes: [firestoreGetRoute(async () => jsonResponse(404, {}))],
    });

    const result = await fb.syncFromCloud();

    expect(result).toBe(false);
  });

  it('skips applying cloud data when the cloud has not changed since the last sync', async () => {
    const fb = loadFirebaseModule();
    const sentinelItems = [{ id: 'local-only' }];
    await setupSignedInFirebase(fb, {
      extraRoutes: [firestoreGetRoute(async () => jsonResponse(200, firestoreDoc(fb, {
        items: [{ id: 'cloud' }], engines: [], selectedEngine: 'google', clocks: [], gridColumns: 4,
        updateTime: '2024-01-01T00:00:00.000000000Z',
      })))],
    });
    globalThis.items = sentinelItems;
    // Same instant as the GET (6 vs 9 fractional digits): the cloud is unchanged.
    await setBaseline(fb, '2024-01-01T00:00:00.000000Z');

    const result = await fb.syncFromCloud();

    expect(result).toBe(true);
    expect(globalThis.items).toBe(sentinelItems);
  });

  it('re-queues a pending upload when the cloud has not changed since the last sync', async () => {
    vi.useFakeTimers();
    try {
      const fb = loadFirebaseModule();
      let patchCalls = 0;
      await setupSignedInFirebase(fb, {
        extraRoutes: [
          firestoreGetRoute(async () => jsonResponse(200, firestoreDoc(fb, {
            items: [{ id: 'cloud' }], engines: [], selectedEngine: 'google', clocks: [], gridColumns: 4,
            updateTime: '2024-06-01T00:00:00.000000000Z',
          }))),
          firestorePatchRoute(async () => {
            patchCalls += 1;
            return jsonResponse(200, { updateTime: '2024-06-01T00:00:00.000000000Z' });
          }),
        ],
      });
      await setBaseline(fb, '2024-06-01T00:00:00.000000Z');
      globalThis.items = [{ id: 'unsynced' }];
      fb.scheduleSyncToCloud();   // 上次上传失败的遗留脏数据
      vi.clearAllTimers();                    // 清掉 mark 排的定时器，只验证 syncFromCloud 自己补排

      const result = await fb.syncFromCloud();

      expect(result).toBe(true);
      expect(vi.getTimerCount()).toBe(1);     // 跳过分支必须补排上传
      await vi.advanceTimersByTimeAsync(2000);
      expect(patchCalls).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('detects a conflict when both local and cloud changed, without PATCHing', async () => {
    vi.useFakeTimers();
    try {
      const fb = loadFirebaseModule();
      const sentinelItems = [{ id: 'local-only' }];
      const conflictHook = vi.fn();
      globalThis.onSyncConflict = conflictHook;
      let patchCalls = 0;
      await setupSignedInFirebase(fb, {
        extraRoutes: [
          firestoreGetRoute(async () => jsonResponse(200, firestoreDoc(fb, {
            items: [{ id: 'cloud' }], engines: [], selectedEngine: 'google', clocks: [], gridColumns: 4,
            updateTime: '2024-06-02T00:00:00.000000000Z',
          }))),
          firestorePatchRoute(async () => {
            patchCalls += 1;
            return jsonResponse(200, { updateTime: '2024-06-03T00:00:00.000000000Z' });
          }),
        ],
      });
      globalThis.items = sentinelItems;
      // 旧基线，云端已变
      await setBaseline(fb, '2024-06-01T00:00:00.000000Z');
      fb.scheduleSyncToCloud();
      vi.clearAllTimers();   // 只观察 syncFromCloud 自己是否排上传

      const result = await fb.syncFromCloud();

      expect(result).toBe(false);
      expect(globalThis.items).toBe(sentinelItems);
      expect(conflictHook).toHaveBeenCalledTimes(1);
      expect(fb.fbGetSyncConflict()).not.toBeNull();
      expect(vi.getTimerCount()).toBe(0);   // 未决期间不得排自动上传
      await vi.advanceTimersByTimeAsync(2500);
      expect(patchCalls).toBe(0);           // 不得把本地脏数据 PATCH 进云端
    } finally {
      delete globalThis.onSyncConflict;
      vi.useRealTimers();
    }
  });

  it('waits for an in-flight upload before fetching the cloud document', async () => {
    vi.useFakeTimers();
    try {
      const fb = loadFirebaseModule();
      const events = [];
      let releasePatch;
      const patchGate = new Promise((resolve) => { releasePatch = resolve; });
      await setupSignedInFirebase(fb, {
        extraRoutes: [
          firestoreGetRoute(async () => {
            events.push('get');
            return jsonResponse(200, firestoreDoc(fb, {
              items: [{ id: 'cloud' }], engines: [], selectedEngine: 'google', clocks: [], gridColumns: 4,
              updateTime: '2024-06-01T12:00:00.000000000Z',
            }));
          }),
          firestorePatchRoute(async () => {
            events.push('patch:start');
            await patchGate;
            events.push('patch:end');
            return jsonResponse(200, { updateTime: '2024-06-01T12:00:00.000000000Z' });
          }),
        ],
      });

      globalThis.items = [{ id: 'edit' }];
      fb.scheduleSyncToCloud();
      await vi.advanceTimersByTimeAsync(2000);   // 上传开始并阻塞在网关上
      expect(events).toEqual(['patch:start']);

      const syncPromise = fb.syncFromCloud();
      await vi.advanceTimersByTimeAsync(50);     // 给抢先发起 GET 的机会
      expect(events).toEqual(['patch:start']);   // 在途上传未结束前不得发起 GET

      releasePatch();
      await syncPromise;

      expect(events).toEqual(['patch:start', 'patch:end', 'get']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not treat a schema migration as a user edit when re-queuing the upload', async () => {
    vi.useFakeTimers();
    try {
      const fb = loadFirebaseModule();
      const cloudUpdateTime = '2024-06-02T00:00:00.000000000Z';
      const expectedTs = fb._rfc3339ToMs(cloudUpdateTime);
      globalThis.normalizeFolderChildItemSizes = (items) => ({ items, changed: true });
      await setupSignedInFirebase(fb, {
        extraRoutes: [firestoreGetRoute(async () => jsonResponse(200, firestoreDoc(fb, {
          items: [{ id: 'cloud', type: 'folder', children: [] }], engines: [], selectedEngine: 'google', clocks: [], gridColumns: 4,
          updateTime: cloudUpdateTime,
        })))],
      });

      try {
        const result = await fb.syncFromCloud();

        expect(result).toBe(true);
        expect(await fb._loadCloudBaseline()).toMatchObject({ kind: 'known', raw: cloudUpdateTime });
        expect(fb._getCloudBaseline().lastCloudTs).toBe(expectedTs);
        // The reshaped landing is a dirty descendant (a synthetic synced cid): re-uploaded.
        expect(fb._isDirty()).toBe(true);
        expect(vi.getTimerCount()).toBe(1);
      } finally {
        delete globalThis.normalizeFolderChildItemSizes;
      }
    } finally {
      vi.useRealTimers();
    }
  });

  // Stage 1 Task 5 (spec §4.6): the cloud fields go through LithiumNormalize, not through hooks
  // of the host page.
  it('sanitizes cloud items and clamps out-of-range grid columns before applying', async () => {
    // Normalization reports changed=true → the applied snapshot is re-queued
    // for upload (2s timer). Fake timers keep that pending timer from firing
    // after the test and polluting later cases (same pattern as the schema
    // migration test above).
    vi.useFakeTimers();
    const fb = loadFirebaseModule();
    try {
      const { storage } = await setupSignedInFirebase(fb, {
        store: false,
        extraRoutes: [firestoreGetRoute(async () => jsonResponse(200, firestoreDoc(fb, {
          items: [{ id: 'weird' }], engines: [], selectedEngine: 'google', clocks: [], gridColumns: 999,
          updateTime: '2024-06-02T00:00:00.000000000Z',
        })))],
      });
      await bootClean(fb, storage, { grid_columns: 8 });
      const timersBefore = vi.getTimerCount();

      await fb.syncFromCloud({ mode: 'forced' });

      expect(globalThis.items).toEqual([canonLink('weird')]);
      expect(globalThis.mainGridColumns).toBe(12);
      expect(vi.getTimerCount() - timersBefore).toBe(1); // the canonical form is re-uploaded
    } finally {
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  it('rethrows when the network request fails', async () => {
    const fb = loadFirebaseModule();
    await setupSignedInFirebase(fb, {
      extraRoutes: [firestoreGetRoute(async () => { throw new TypeError('network down'); })],
    });

    await expect(fb.syncFromCloud()).rejects.toThrow();
  });

  it('records the signed-in uid as the sync baseline after applying cloud data', async () => {
    const fb = loadFirebaseModule();
    const { storage, uid } = await setupSignedInFirebase(fb, {
      store: false,
      extraRoutes: [firestoreGetRoute(async () => jsonResponse(200, firestoreDoc(fb, {
        items: [{ id: 'cloud' }], engines: [], selectedEngine: 'google', clocks: [], gridColumns: 4,
        updateTime: '2024-06-02T00:00:00.000000000Z',
      })))],
    });
    await bootClean(fb, storage);

    await fb.syncFromCloud({ mode: 'forced' });

    expect(storedBaseUid(storage)).toBe(uid);
    // The sync view written with the landing, in the same set (D10).
    expect(storedBaselineRaw(storage)).toBe('2024-06-02T00:00:00.000000000Z');
    // The cloud item is reshaped by normalize, so the landed record is a dirty descendant of the
    // cloud version (syntheticCloud): its syncedCid is the record's synthetic parent.
    expect(storage._data.lithium_data.anc).toContain(storage._data.lithium_sync.syncedCid);
  });

  // §9 stage 1 / D11 (stage 1 Task 5): a read-only page never pulls, so a landing has no
  // firewall to lift; the old markStorageLoadRecovered host hook is no longer called.
  it('a landing no longer calls the removed markStorageLoadRecovered hook', async () => {
    const fb = loadFirebaseModule();
    const recovered = vi.fn();
    globalThis.markStorageLoadRecovered = recovered;
    try {
      const { storage } = await setupSignedInFirebase(fb, {
        store: false,
        extraRoutes: [firestoreGetRoute(async () => jsonResponse(200, firestoreDoc(fb, {
          items: [{ id: 'cloud' }], engines: [], selectedEngine: 'google', clocks: [], gridColumns: 4,
          updateTime: '2024-06-02T00:00:00.000000000Z',
        })))],
      });
      await bootClean(fb, storage);

      const result = await fb.syncFromCloud({ mode: 'forced' });

      expect(result).toBe(true);
      expect(recovered).not.toHaveBeenCalled();
    } finally {
      delete globalThis.markStorageLoadRecovered;
    }
  });

  it('propagates an empty cloud clocks list to the local state and storage', async () => {
    const fb = loadFirebaseModule();
    const { storage } = await setupSignedInFirebase(fb, {
      store: false,
      extraRoutes: [firestoreGetRoute(async () => jsonResponse(200, firestoreDoc(fb, {
        items: [], engines: [], selectedEngine: 'google', clocks: [], gridColumns: 4,
        updateTime: '2024-06-02T00:00:00.000000000Z',
      })))],
    });
    // Another device deleted every clock: that empty list is a real cloud
    // state, not "no opinion", so it must replace the stale local clocks.
    await bootClean(fb, storage, { clocks: [CLOCK('stale-clock-a'), CLOCK('stale-clock-b')] });

    const result = await fb.syncFromCloud({ mode: 'forced' });

    expect(result).toBe(true);
    expect(globalThis.clocks).toEqual([]);
    expect(storage._data.lithium_data.fields.clocks).toEqual([]);
  });

  it('keeps the local clocks when the cloud document has no clocks field', async () => {
    const fb = loadFirebaseModule();
    const localClocks = [CLOCK('local-clock')];
    const { storage } = await setupSignedInFirebase(fb, {
      store: false,
      extraRoutes: [firestoreGetRoute(async () => jsonResponse(200, {
        updateTime: '2024-06-02T00:00:00.000000000Z',
        fields: {
          items: fb._toFV(JSON.stringify([])),
          engines: fb._toFV(JSON.stringify([])),
          selected_engine: fb._toFV('google'),
          grid_columns: fb._toFV(4),
        },
      }))],
    });
    await bootClean(fb, storage, { clocks: localClocks });

    const result = await fb.syncFromCloud({ mode: 'forced' });

    expect(result).toBe(true);
    expect(globalThis.clocks).toEqual(localClocks);
    expect(storage._data.lithium_data.fields.clocks).toEqual(localClocks);
  });

  it('keeps the local clocks when the cloud clocks field is not an array', async () => {
    const fb = loadFirebaseModule();
    const localClocks = [CLOCK('local-clock')];
    const { storage } = await setupSignedInFirebase(fb, {
      store: false,
      extraRoutes: [firestoreGetRoute(async () => jsonResponse(200, {
        updateTime: '2024-06-02T00:00:00.000000000Z',
        fields: {
          items: fb._toFV(JSON.stringify([])),
          engines: fb._toFV(JSON.stringify([])),
          selected_engine: fb._toFV('google'),
          // Corrupt/non-array field: "no opinion", so the local list wins.
          clocks: fb._toFV(JSON.stringify('not-an-array')),
          grid_columns: fb._toFV(4),
        },
      }))],
    });
    await bootClean(fb, storage, { clocks: localClocks });

    const result = await fb.syncFromCloud({ mode: 'forced' });

    expect(result).toBe(true);
    expect(globalThis.clocks).toEqual(localClocks);
    expect(storage._data.lithium_data.fields.clocks).toEqual(localClocks);
  });
});

describe('_pullAfterSignIn', () => {
  it('silently lands the cloud snapshot on an account switch when the local state is clean', async () => {
    const fb = loadFirebaseModule();
    const conflictHook = vi.fn();
    globalThis.onSyncConflict = conflictHook;
    // Canonical fixture (canonLink, grid 8): landings go through LithiumNormalize since stage 1 Task 5 (spec §4.6).
    const cloudItems = [canonLink('account-b-cloud')];
    let patchCalls = 0;
    const { storage, uid } = await setupSignedInFirebase(fb, {
      extraRoutes: [
        firestoreGetRoute(async () => jsonResponse(200, firestoreDoc(fb, {
          items: cloudItems, engines: [], selectedEngine: 'google', clocks: [], gridColumns: 8,
          updateTime: '2024-06-02T00:00:00.000000000Z',
        }))),
        firestorePatchRoute(async () => {
          patchCalls += 1;
          return jsonResponse(200, { updateTime: '2024-06-03T00:00:00.000000000Z' });
        }),
      ],
    });
    // 持久化基线仍指向上一次成功同步的账号 → 切号未解决
    patchStoredSync(storage, { baseUid: 'account-a' });
    await fb._loadCloudBaseline();
    // 场景：残留的云端基线恰与新账号云文档同一版本（若走快路径会被跳过），但本地干净
    await setBaseline(fb, '2024-06-02T00:00:00.000000Z');
    globalThis.items = [{ id: 'leftover-from-account-a' }];
    await markSynced(fb);

    await fb._pullAfterSignIn();

    // 本地干净 → 无冲突：云端快照静默落地，取代本地残留；不弹 hook、不 PATCH。
    expect(globalThis.items).toEqual(cloudItems);
    expect(storedBaseUid(storage)).toBe(uid);
    expect(conflictHook).not.toHaveBeenCalled();
    expect(fb.fbGetSyncConflict()).toBeNull();
    expect(patchCalls).toBe(0);
  });

  // Stage 2 Task 14: the upgrade seed (baseline uid from _fb_uid) is written by the stage-2
  // migration (review I7; test/store.load-v2.test.js "baseline uid seed is written in the migration
  // set"), no longer by _loadAuth; this test starts from the migrated keys.
  it('the upgrade baseline (seeded by the migration) makes a switch before the first sync force the pull', async () => {
    vi.useFakeTimers();
    try {
      const fb = loadFirebaseModule();
      const patches = [];
      // 1.0.2 upgrade: signed in as A with dirty leftovers (no synced cid: the globals store double
      // below has none) and no baseline key before the migration, which seeded it from _fb_uid.
      const storage = createMockChromeStorage({
        lithium_auth: authRecord({ refresh: 'a-refresh', uid: 'account-a', emailVerified: true, email: 'a@example.com' }),
        _fb_cloud_sync_ts: new Date('2024-06-01T00:00:00.000Z').getTime(),
        _fb_sync_baseline_uid: 'account-a',
      });
      globalThis.chrome = storage;
      globalThis.fetch = createRoutedFetch([
        {
          match: (url) => url.includes('accounts:signInWithPassword'),
          respond: async () => jsonResponse(200, {
            idToken: `h.${base64urlEncode({ email_verified: true })}.s`,
            expiresIn: '3600',
            refreshToken: 'b-refresh',
            localId: 'account-b',
          }),
        },
        {
          match: (url, options = {}) =>
            url.includes('/documents/users/') && (!options.method || options.method === 'GET'),
          respond: async () => jsonResponse(200, {
            updateTime: '2024-06-02T00:00:00.000000000Z',
            fields: { items: fb._toFV(JSON.stringify([canonLink('B-cloud-data')])) },
          }),
        },
        {
          match: (url, options = {}) => url.includes('/documents/users/') && options.method === 'PATCH',
          respond: async (url, options) => {
            patches.push({ url, items: JSON.parse(JSON.parse(options.body).fields.items.stringValue) });
            return jsonResponse(200, { updateTime: '2024-06-03T00:00:00.000000000Z' });
          },
        },
      ]);
      globalThis.items = [{ id: 'A-secret-leftover' }];
      globalThis.customEngines = [];
      globalThis.selectedEngineId = 'google';
      globalThis.clocks = [];
      globalThis.mainGridColumns = 4;
      globalThis.applyWallpaper = () => {};
      globalThis.applyMainGridColumns = () => {};
      globalThis.render = () => {};
      globalThis.getSelectedEngine = () => ({ name: 'Google' });
      document.body.innerHTML = '<div id="engine-name"></div>';
      installGlobalsStore();

      await fb._loadAuth();
      await fb._loadCloudBaseline();   // ms key only: pre-1.0.5 migration state
      // The seeded baseline account A is what makes the switch below detectable.
      expect(fb._needsSwitchPull()).toBe(false);
      expect(fb._isDirty()).toBe(true);

      // Switch A -> B, then run the verification flow's pull (_handleCheckVerified).
      await fb.fbSignOut();
      await fb.fbSignIn('b@example.com', 'pw');
      await fb._pullAfterSignIn();
      await vi.advanceTimersByTimeAsync(2500);   // give any wrongly queued upload time to fire

      // B 云端与 A 遗留本地冲突：items 保持 A 遗留，不得落地也不得 PATCH，切号未解决
      expect(fb.fbGetSyncConflict()).not.toBeNull();
      expect(globalThis.items).toEqual([{ id: 'A-secret-leftover' }]);
      expect(patches).toEqual([]);
      expect(fb._needsSwitchPull()).toBe(true);

      // resolve tail：选「用云端」落地 B 快照、baseline 跟进到 B、零 PATCH 进 B
      await fb.fbResolveSyncConflict('cloud');
      expect(globalThis.items).toEqual([canonLink('B-cloud-data')]);
      expect(storedBaseUid(storage)).toBe('account-b');
      expect(fb.fbGetSyncConflict()).toBeNull();
      expect(patches).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps the non-forced pull semantics when the stored baseline equals the cloud document', async () => {
    vi.useFakeTimers();
    try {
      const fb = loadFirebaseModule();
      const cloudItems = [{ id: 'account-b-cloud' }];
      const { storage } = await setupSignedInFirebase(fb, {
        extraRoutes: [firestoreGetRoute(async () => jsonResponse(200, firestoreDoc(fb, {
          items: cloudItems, engines: [], selectedEngine: 'google', clocks: [], gridColumns: 4,
          updateTime: '2024-06-02T00:00:00.000000000Z',
        })))],
      });
      // 加载后基线已播种为当前 uid（并非“无基线”）：拉取保持非强制语义；
      // 云端基线与云端文档同一版本使 syncFromCloud 跳过，items 保持 leftover 且不排上传
      const leftoverItems = [{ id: 'leftover-from-account-a' }];
      await setBaseline(fb, '2024-06-02T00:00:00.000000Z');
      globalThis.items = leftoverItems;
      await markSynced(fb);

      // A startup pull (a sign-in would have left the baseline Unknown, stage 3b A4-4 item 3b).
      await fb._pullAfterSignIn({ trigger: 'startup' });

      expect(storedBaseUid(storage)).toBe(TEST_UID);
      expect(globalThis.items).toBe(leftoverItems);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('schedules an upload after sign-in when the cloud document does not exist yet', async () => {
    vi.useFakeTimers();
    try {
      const fb = loadFirebaseModule();
      // The Unknown baseline a sign-in writes (stage 3b A4-4 item 3b): the pull GETs.
      await setupSignedInFirebase(fb, {
        baseline: null,
        extraRoutes: [firestoreGetRoute(async () => jsonResponse(404, {}))],
      });
      globalThis.items = [{ id: 'local' }];

      await fb._pullAfterSignIn();

      expect(vi.getTimerCount()).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not schedule an upload when the switch pull fails (fail-safe)', async () => {
    vi.useFakeTimers();
    try {
      const fb = loadFirebaseModule();
      let patchCalls = 0;
      await setupSignedInFirebase(fb, {
        extraRoutes: [
          firestoreGetRoute(async () => { throw new TypeError('network down'); }),
          firestorePatchRoute(async () => {
            patchCalls += 1;
            return jsonResponse(200, { updateTime: '2024-06-02T00:00:00.000000000Z' });
          }),
        ],
      });
      globalThis.items = [{ id: 'leftover-from-account-a' }];
      fb.scheduleSyncToCloud();   // 本地脏数据（上一账号残留）
      vi.clearAllTimers();                    // 只观察 _pullAfterSignIn 是否自己排上传

      await fb._pullAfterSignIn({ force: true });        // 切换后的强制拉取，GET 抛网络错误

      // fail-safe：拉取失败不代表“云端无数据”，不得把本地脏数据 PATCH 到新账号文档
      // (stage 3b A4-4 item 4: the only timer is the pull's own backoff retry)
      expect(fb._getSyncDebugState().firstPullRetryArmed).toBe(true);
      expect(vi.getTimerCount()).toBe(1);
      await vi.advanceTimersByTimeAsync(2000);
      expect(patchCalls).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('blocks automatic uploads until a switched account has been pulled successfully', async () => {
    vi.useFakeTimers();
    try {
      const fb = loadFirebaseModule();
      let getFails = true;
      let patchCalls = 0;
      // Canonical fixture (canonLink, grid 8): landings go through LithiumNormalize since stage 1 Task 5 (spec §4.6).
      const cloudItems = [canonLink('account-b-cloud')];
      const { storage } = await setupSignedInFirebase(fb, {
        extraRoutes: [
          firestoreGetRoute(async () => {
            if (getFails) throw new TypeError('network down');
            return jsonResponse(200, firestoreDoc(fb, {
              items: cloudItems, engines: [], selectedEngine: 'google', clocks: [], gridColumns: 8,
              updateTime: '2024-06-02T00:00:00.000000000Z',
            }));
          }),
          firestorePatchRoute(async () => {
            patchCalls += 1;
            return jsonResponse(200, { updateTime: '2024-06-03T00:00:00.000000000Z' });
          }),
        ],
      });
      // 持久化基线仍指向上一账号 → 切号未解决
      patchStoredSync(storage, { baseUid: 'account-a' });
      await fb._loadCloudBaseline();

      globalThis.items = [{ id: 'leftover-from-account-a' }];
      fb.scheduleSyncToCloud();   // 本地脏数据（上一账号残留）
      vi.clearAllTimers();                    // 只观察拉取/自动上传行为

      await fb._pullAfterSignIn();            // 基线≠uid → 内部强制拉取，GET 抛错

      // fail-safe：拉取失败不代表“云端无数据”，不得把本地脏数据 PATCH 到新账号文档
      // (stage 3b A4-4 item 4: the only timer is the pull's own backoff retry)
      expect(fb._getSyncDebugState().firstPullRetryArmed).toBe(true);
      expect(vi.getTimerCount()).toBe(1);

      // 拉取失败后的本地编辑：自动上传必须因切号未解决而跳过
      fb.scheduleSyncToCloud();
      await vi.advanceTimersByTimeAsync(2000);
      expect(patchCalls).toBe(0);
      expect(vi.getTimerCount()).toBe(1); // the retry, re-armed by its own failed GET

      // 网络恢复后再次拉取：本地脏 + 云端不同 → 冲突未决，不得落地也不得 PATCH
      getFails = false;
      const conflictHook = vi.fn();
      globalThis.onSyncConflict = conflictHook;
      await fb._pullAfterSignIn();

      expect(conflictHook).toHaveBeenCalledTimes(1);
      expect(fb.fbGetSyncConflict()).not.toBeNull();
      expect(globalThis.items).toEqual([{ id: 'leftover-from-account-a' }]);
      expect(fb._needsSwitchPull()).toBe(true);
      expect(patchCalls).toBe(0);

      // resolve tail：选「用云端」落地 B 快照、切号解决、零 PATCH 进 B
      await fb.fbResolveSyncConflict('cloud');
      expect(globalThis.items).toEqual(cloudItems);
      expect(storedBaseUid(storage)).toBe(TEST_UID);
      expect(fb._needsSwitchPull()).toBe(false);
      expect(fb.fbGetSyncConflict()).toBeNull();
      expect(patchCalls).toBe(0);
    } finally {
      delete globalThis.onSyncConflict;
      vi.useRealTimers();
    }
  });
});

// Addendum A row 1 (ruling F21): the lossy landing's backup, quarantine record and data go in ONE
// set through LithiumStore.replace; when that set fails nothing is written and the baseline is not
// adopted, so a later upload fails its precondition and re-pulls.
describe('cloud lossy landing through replace', () => {
  it('cloud lossy landing set failure writes nothing and does not adopt the baseline', async () => {
    const fb = loadFirebaseModule();
    const { storage } = await setupSignedInFirebase(fb, {
      store: false,
      extraRoutes: [firestoreGetRoute(async () => jsonResponse(200, firestoreDoc(fb, {
        items: [canonLink('cloud'), { id: 'x', type: 'mystery', name: 'Future' }],
        engines: [], selectedEngine: 'google', clocks: [], gridColumns: 8,
        updateTime: '2024-06-02T00:00:00.000000000Z',
      })))],
    });
    const store = await bootClean(fb, storage, { items: [canonLink('local')] });
    const before = JSON.parse(JSON.stringify(storage._data));
    const realSet = storage.storage.local.set;
    storage.storage.local.set = async (values) => {
      if ('lithium_data' in values) throw new Error('quota');
      return realSet(values);
    };

    await expect(fb.syncFromCloud({ mode: 'forced' })).rejects.toMatchObject({ code: 'storage-unavailable' });

    // Only the auth token refresh of the GET wrote anything (the rotated token, lithium_auth).
    const withoutAuth = ({ lithium_auth: _auth, ...rest }) => rest;
    expect(withoutAuth(storage._data)).toEqual(withoutAuth(before));
    expect(Object.keys(storage._data).filter((k) => k.startsWith('lithium_backup_'))).toEqual([]);
    expect(globalThis.items).toEqual([canonLink('local')]);
    expect(store.status().quarantined).toBe(false);
    expect(fb._getCloudBaseline().lastCloudTs).toBe(Date.parse('2024-01-01T00:00:00Z'));
  });

  it('a lossy landing writes backup, quarantine record and data in one set', async () => {
    const fb = loadFirebaseModule();
    const { storage } = await setupSignedInFirebase(fb, {
      store: false,
      extraRoutes: [firestoreGetRoute(async () => jsonResponse(200, firestoreDoc(fb, {
        items: [canonLink('cloud'), { id: 'x', type: 'mystery', name: 'Future' }],
        engines: [], selectedEngine: 'google', clocks: [], gridColumns: 8,
        updateTime: '2024-06-02T00:00:00.000000000Z',
      })))],
    });
    const store = await bootClean(fb, storage);
    const sets = [];
    const realSet = storage.storage.local.set;
    storage.storage.local.set = async (values) => { sets.push(Object.keys(values)); return realSet(values); };

    await expect(fb.syncFromCloud({ mode: 'forced' })).resolves.toBe(true);

    const landing = sets.find((keys) => keys.includes('lithium_data'));
    expect(landing).toEqual(expect.arrayContaining(['lithium_data', 'lithium_quarantine']));
    expect(landing.some((k) => k.startsWith('lithium_backup_'))).toBe(true);
    expect(sets.filter((keys) => keys.includes('lithium_data'))).toHaveLength(1);
    expect(globalThis.items).toEqual([canonLink('cloud')]);
    expect(store.status().quarantined).toBe(true);
  });
});
