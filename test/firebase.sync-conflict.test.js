import { describe, it, expect, vi, afterEach } from 'vitest';
import { loadFirebaseModule } from './helpers/loadFirebaseModule.js';
import { jsonResponse, createRoutedFetch } from './helpers/mockFetch.js';
import { createMockChromeStorage } from './helpers/mockChromeStorage.js';
import { installUiMocks } from './helpers/uiMocks.js';
import { installGlobalsStore } from './helpers/globalsStore.js';
import { TEST_UID, setupSignedInFirebase as setupSignedInFirebaseBase, firestoreGetRoute, firestorePatchRoute, preconditionOf, setBaseline, markSynced, patchStoredSync, storedBaseUid } from './helpers/setupSignedInFirebase.js';
import { canonLink } from './helpers/canonicalItems.js';

// Canonical fixtures (canonLink items, grid 8 on both sides): since stage 1 Task 5 firebase.js
// compares and lands through LithiumNormalize (spec §4.6, D12) instead of an identity fallback
// when app.js is not loaded, so a reshaped value would be re-uploaded.
async function setupSignedInFirebase(fb, options) {
  const result = await setupSignedInFirebaseBase(fb, { gridColumns: 8, ...options });
  return result;
}

// Mirrors app.js clampMainGridColumns: 6..12 inclusive.
function mockClampColumns(v) {
  const parsed = parseInt(v, 10);
  if (Number.isNaN(parsed)) return 8;
  return Math.max(6, Math.min(12, parsed));
}

// Build a full cloud document (all five sync fields) for the conflict cases.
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

// Shorthand for a well-formed cloud document where only `items` differs.
const CLOUD_TS = '2024-06-02T00:00:00.000000000Z';
const PATCH_TS = '2024-06-03T00:00:00.000000000Z';
function cloudDoc(fb, items, updateTime = CLOUD_TS) {
  return firestoreDoc(fb, {
    items, engines: [], selectedEngine: 'google', clocks: [], gridColumns: 8, updateTime,
  });
}

afterEach(() => {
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
  delete globalThis.LithiumStore;
  delete globalThis.t;
  delete globalThis.showToast;
  document.body.innerHTML = '';
});

describe('_canonicalJson', () => {
  it('treats key-order-different equivalent objects as equal', () => {
    const fb = loadFirebaseModule();

    expect(fb._canonicalJson({ id: 'a', type: 'folder' }))
      .toBe(fb._canonicalJson({ type: 'folder', id: 'a' }));

    expect(fb._canonicalJson({ items: [{ id: 'a', name: 'x' }], engines: [] }))
      .toBe(fb._canonicalJson({ engines: [], items: [{ name: 'x', id: 'a' }] }));
  });
});

describe('_cloudSnapshotFromFields', () => {
  it('maps every missing key to undefined', () => {
    const fb = loadFirebaseModule();

    const snap = fb._cloudSnapshotFromFields({});

    expect(snap.items).toBeUndefined();
    expect(snap.engines).toBeUndefined();
    expect(snap.selected_engine).toBeUndefined();
    expect(snap.clocks).toBeUndefined();
    expect(snap.grid_columns).toBeUndefined();
  });

  it('treats a nullish fields map as all-undefined', () => {
    const fb = loadFirebaseModule();

    expect(fb._cloudSnapshotFromFields(undefined).items).toBeUndefined();
    expect(fb._cloudSnapshotFromFields(null).items).toBeUndefined();
  });

  it('decodes present fields to their parsed values', () => {
    const fb = loadFirebaseModule();

    const snap = fb._cloudSnapshotFromFields({
      items: fb._toFV(JSON.stringify([canonLink('a')])),
      engines: fb._toFV(JSON.stringify([{ id: 'e1' }])),
      selected_engine: fb._toFV('e1'),
      clocks: fb._toFV(JSON.stringify([{ id: 'c1' }])),
      grid_columns: fb._toFV(8),
    });

    expect(snap.items).toEqual([canonLink('a')]);
    expect(snap.engines).toEqual([{ id: 'e1' }]);
    expect(snap.selected_engine).toBe('e1');
    expect(snap.clocks).toEqual([{ id: 'c1' }]);
    expect(snap.grid_columns).toBe(8);
  });

  it('decodes an explicit Firestore nullValue to null (not undefined)', () => {
    const fb = loadFirebaseModule();

    const snap = fb._cloudSnapshotFromFields({ items: { nullValue: null } });

    expect(snap.items).toBeNull();
  });

  it('lets _compareSnapshots treat an explicit-null field as a skipped field', () => {
    const fb = loadFirebaseModule();

    const local = { items: [canonLink('a')] };
    const cloud = fb._cloudSnapshotFromFields({ items: { nullValue: null } });

    const result = fb._compareSnapshots(local, cloud);
    expect(result.equal).toBe(true);
    expect(result.skippedFields).toContain('items');
  });
});

describe('_compareSnapshots — items normalization', () => {
  it('normalizes folder children and stray link children to equal; an unknown cloud type never does', () => {
    const fb = loadFirebaseModule();

    const local = { items: [{ id: 'a', type: 'folder' }] };
    const cloud = { items: [{ id: 'a', type: 'folder', children: [] }] };
    expect(fb._compareSnapshots(local, cloud).equal).toBe(true);

    // §9 stage 1 / D12 (stage 1 Task 5): an unknown type is no longer coerced to a link. In the
    // cloud it is lossy, so the snapshots never compare equal.
    const local2 = { items: [{ id: 'a', type: 'link' }] };
    const cloud2 = { items: [{ id: 'a', type: 'link' }, { id: 'b', type: 'banana' }] };
    expect(fb._compareSnapshots(local2, cloud2).equal).toBe(false);

    const local3 = { items: [{ id: 'a', type: 'link', children: [{ id: 'b' }] }] };
    const cloud3 = { items: [{ id: 'a', type: 'link' }] };
    expect(fb._compareSnapshots(local3, cloud3).equal).toBe(true);
  });

  it('treats a cloud item missing an id as unequal (normalize generates a fresh id)', () => {
    const fb = loadFirebaseModule();

    const local = { items: [{ id: 'a', type: 'link', name: 'x' }] };
    const cloud = { items: [{ type: 'link', name: 'x' }] };

    const result = fb._compareSnapshots(local, cloud);
    expect(result.equal).toBe(false);
  });
});

describe('_compareSnapshots — skipped fields', () => {
  it('reports items as skipped when cloud items are missing and other fields differ', () => {
    const fb = loadFirebaseModule();

    const local = { items: [canonLink('a')], engines: [{ id: 'e1' }] };
    const cloud = { engines: [{ id: 'other' }] };

    const result = fb._compareSnapshots(local, cloud);
    expect(result.equal).toBe(false);
    expect(result.skippedFields).toContain('items');
  });

  it('reports items as skipped and equal when only cloud items are missing', () => {
    const fb = loadFirebaseModule();

    // Engines must be valid entries (id, name, url): an invalid cloud engine is lossy (D12).
    const engine = { id: 'e1', name: 'E', url: 'https://e.test/?q=%s' };
    const local = { items: [canonLink('a')], engines: [engine] };
    const cloud = { engines: [engine] };

    const result = fb._compareSnapshots(local, cloud);
    expect(result.equal).toBe(true);
    expect(result.skippedFields).toContain('items');
  });
});

describe('_compareSnapshots — clocks', () => {
  it('treats an empty cloud clocks array as equal to a missing one (and skips it)', () => {
    const fb = loadFirebaseModule();

    const local = { clocks: [] };
    const cloudMissing = {};
    const resultMissing = fb._compareSnapshots(local, cloudMissing);
    expect(resultMissing.equal).toBe(true);
    expect(resultMissing.skippedFields).toContain('clocks');

    const cloudEmpty = { clocks: [] };
    expect(fb._compareSnapshots(local, cloudEmpty).equal).toBe(true);
    expect(fb._compareSnapshots(local, cloudEmpty).skippedFields).not.toContain('clocks');
  });

  it('treats an empty clock list as unequal to a non-empty one', () => {
    const fb = loadFirebaseModule();

    const local = { clocks: [] };
    const cloud = { clocks: [{ id: 'c1', tz: 'UTC' }] };

    expect(fb._compareSnapshots(local, cloud).equal).toBe(false);
  });
});

describe('_compareSnapshots — grid_columns', () => {
  it('compares grid_columns after clamping', () => {
    const fb = loadFirebaseModule();
    globalThis.clampMainGridColumns = mockClampColumns;

    // 999 clamps to 12; local 12 clamps to 12 → equal
    expect(fb._compareSnapshots(
      { grid_columns: 12 }, { grid_columns: 999 },
    ).equal).toBe(true);

    // 999 clamps to 12; local 4 clamps to 6 → unequal
    expect(fb._compareSnapshots(
      { grid_columns: 4 }, { grid_columns: 999 },
    ).equal).toBe(false);
  });
});

describe('_compareSnapshots — selected_engine', () => {
  it('skips an empty or missing selected_engine, and compares non-empty values', () => {
    const fb = loadFirebaseModule();

    const local = { selected_engine: 'google' };

    expect(fb._compareSnapshots(local, {}).equal).toBe(true);
    expect(fb._compareSnapshots(local, {}).skippedFields).toContain('selected_engine');
    expect(fb._compareSnapshots(local, { selected_engine: '' }).equal).toBe(true);
    expect(fb._compareSnapshots(local, { selected_engine: '' }).skippedFields).toContain('selected_engine');
    expect(fb._compareSnapshots(local, { selected_engine: 'duckduckgo' }).equal).toBe(false);
  });
});

describe('_compareSnapshots — engines', () => {
  it('compares engines raw without sanitizing', () => {
    const fb = loadFirebaseModule();

    // A malformed engine entry is compared as-is: no shape normalization is
    // applied to engines, so an entry missing a name stays unequal.
    // Valid entries (id, name, url): an invalid cloud engine is lossy and never equal (D12).
    const local = { engines: [{ id: 'e1', name: 'Engine', url: 'https://e.test/?q=%s' }] };
    const cloudMalformed = { engines: [{ id: 'e1' }] };
    expect(fb._compareSnapshots(local, cloudMalformed).equal).toBe(false);

    const cloudMatching = { engines: [{ id: 'e1', name: 'Engine', url: 'https://e.test/?q=%s' }] };
    expect(fb._compareSnapshots(local, cloudMatching).equal).toBe(true);
  });
});

describe('_buildSyncSnapshot', () => {
  it('is the store snapshot\'s fields (here the globals store double over the app globals)', () => {
    const fb = loadFirebaseModule();
    installGlobalsStore();
    globalThis.items = [{ id: 'a', type: 'link' }];
    globalThis.customEngines = [{ id: 'e1', name: 'E' }];
    globalThis.selectedEngineId = 'e1';
    globalThis.clocks = [{ id: 'c1', tz: 'UTC' }];
    globalThis.mainGridColumns = 10;

    expect(fb._buildSyncSnapshot()).toEqual({
      items: [{ id: 'a', type: 'link' }],
      engines: [{ id: 'e1', name: 'E' }],
      selected_engine: 'e1',
      clocks: [{ id: 'c1', tz: 'UTC' }],
      grid_columns: 10,
    });
  });
});

describe('syncToCloud payload equivalence', () => {
  it('builds the PATCH payload field-for-field from _buildSyncSnapshot', async () => {
    const fb = loadFirebaseModule();
    let capturedBody = null;
    await setupSignedInFirebase(fb, {
      extraRoutes: [firestorePatchRoute(async (url, options) => {
        capturedBody = JSON.parse(options.body);
        return jsonResponse(200, { updateTime: '2024-06-01T12:00:00.500000000Z' });
      })],
    });

    // Canonical (normalized) items: the payload is the stored record's normalized fields (A2-7).
    globalThis.items = [{ id: 'a', type: 'folder', name: 'Folder', children: [], size: '1x1' }];
    globalThis.customEngines = [{ id: 'e1', name: 'Engine', url: 'https://e' }];
    globalThis.selectedEngineId = 'e1';
    globalThis.clocks = [{ id: 'c1', tz: 'UTC' }];
    globalThis.mainGridColumns = 8;

    const snap = fb._buildSyncSnapshot();

    await fb.syncToCloud({ force: true });

    const fields = capturedBody.fields;
    expect(fields.items.stringValue).toBe(JSON.stringify(snap.items));
    expect(fields.engines.stringValue).toBe(JSON.stringify(snap.engines));
    expect(fields.selected_engine.stringValue).toBe(snap.selected_engine);
    expect(fields.clocks.stringValue).toBe(JSON.stringify(snap.clocks));
    expect(parseInt(fields.grid_columns.integerValue, 10)).toBe(snap.grid_columns);
    expect(fields.updated_at.integerValue).toBeTruthy();
    expect(Number(fields.updated_at.integerValue)).toBeGreaterThan(0);
  });
});

describe('syncFromCloud conflict detection', () => {
  function b64url(payload) {
    return Buffer.from(JSON.stringify(payload)).toString('base64url');
  }

  it('flags a conflict (not an account switch) on first login with dirty local and a different cloud', async () => {
    vi.useFakeTimers();
    try {
      const fb = loadFirebaseModule();
      const verifiedToken = `h.${b64url({ email_verified: true })}.s`;
      const conflictHook = vi.fn();
      globalThis.onSyncConflict = conflictHook;
      let patchCalls = 0;

      // 首登无基线：不预置 _fb_uid（避免 _loadAuth 播种基线），走 fbSignIn。
      globalThis.chrome = createMockChromeStorage({});
      globalThis.fetch = createRoutedFetch([
        {
          match: (url) => url.includes('accounts:signInWithPassword'),
          respond: async () => jsonResponse(200, {
            idToken: verifiedToken, expiresIn: '3600', refreshToken: 'b-refresh', localId: 'first-uid',
          }),
        },
        {
          match: (url, options = {}) =>
            url.includes('/documents/users/') && (!options.method || options.method === 'GET'),
          respond: async () => jsonResponse(200, firestoreDoc(fb, {
            items: [canonLink('cloud')], engines: [], selectedEngine: 'google', clocks: [], gridColumns: 8,
            updateTime: '2024-06-02T00:00:00.000000000Z',
          })),
        },
        {
          match: (url, options = {}) => url.includes('/documents/users/') && options.method === 'PATCH',
          respond: async () => {
            patchCalls += 1;
            return jsonResponse(200, { updateTime: '2024-06-03T00:00:00.000000000Z' });
          },
        },
      ]);

      globalThis.items = [canonLink('local-only')];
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

      await fb.fbSignIn('x@example.com', 'pw');
      fb.scheduleSyncToCloud();
      vi.clearAllTimers();

      const result = await fb.syncFromCloud({ trigger: 'sign-in' });

      expect(result).toBe(false);
      expect(globalThis.items).toEqual([canonLink('local-only')]);
      expect(patchCalls).toBe(0);
      expect(vi.getTimerCount()).toBe(0);
      expect(conflictHook).toHaveBeenCalledTimes(1);
      expect(conflictHook).toHaveBeenCalledWith(expect.objectContaining({
        isAccountSwitch: false,
        trigger: 'sign-in',
      }));
      expect(fb.fbGetSyncConflict()).not.toBeNull();
      expect(fb.fbGetSyncConflict().isAccountSwitch).toBe(false);
    } finally {
      delete globalThis.onSyncConflict;
      vi.useRealTimers();
    }
  });

  it('applies cleanly when local and cloud are identical (no conflict)', async () => {
    vi.useFakeTimers();
    try {
      const fb = loadFirebaseModule();
      const conflictHook = vi.fn();
      globalThis.onSyncConflict = conflictHook;
      const cloudItems = [canonLink('cloud')];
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
      globalThis.items = [canonLink('cloud')];
      fb.scheduleSyncToCloud();
      vi.clearAllTimers();

      const result = await fb.syncFromCloud();

      expect(result).toBe(true);
      expect(conflictHook).not.toHaveBeenCalled();
      expect(fb.fbGetSyncConflict()).toBeNull();
      expect(globalThis.items).toEqual(cloudItems);
      expect(fb._isDirty()).toBe(false);
      expect(storedBaseUid(storage)).toBe(uid);
      expect(vi.getTimerCount()).toBe(0);   // clean apply queues no re-upload
      expect(patchCalls).toBe(0);
    } finally {
      delete globalThis.onSyncConflict;
      vi.useRealTimers();
    }
  });

  it('does not raise a conflict when the cloud is unchanged and dirty (P0-3 re-queue)', async () => {
    vi.useFakeTimers();
    try {
      const fb = loadFirebaseModule();
      let patchCalls = 0;
      const conflictHook = vi.fn();
      globalThis.onSyncConflict = conflictHook;
      await setupSignedInFirebase(fb, {
        extraRoutes: [
          firestoreGetRoute(async () => jsonResponse(200, firestoreDoc(fb, {
            items: [canonLink('cloud')], engines: [], selectedEngine: 'google', clocks: [], gridColumns: 8,
            updateTime: '2024-06-01T00:00:00.000000000Z',
          }))),
          firestorePatchRoute(async () => {
            patchCalls += 1;
            return jsonResponse(200, { updateTime: '2024-06-01T00:00:00.000000000Z' });
          }),
        ],
      });
      await setBaseline(fb, '2024-06-01T00:00:00.000000Z');
      globalThis.items = [canonLink('local-dirty')];
      fb.scheduleSyncToCloud();
      vi.clearAllTimers();

      const result = await fb.syncFromCloud();

      expect(result).toBe(true);
      expect(conflictHook).not.toHaveBeenCalled();
      expect(fb.fbGetSyncConflict()).toBeNull();
      expect(vi.getTimerCount()).toBe(1);   // 跳过分支必须补排上传
      await vi.advanceTimersByTimeAsync(2000);
      expect(patchCalls).toBe(1);
    } finally {
      delete globalThis.onSyncConflict;
      vi.useRealTimers();
    }
  });

  it('pauses auto-upload while a conflict is pending', async () => {
    vi.useFakeTimers();
    try {
      const fb = loadFirebaseModule();
      let patchCalls = 0;
      const conflictHook = vi.fn();
      globalThis.onSyncConflict = conflictHook;
      await setupSignedInFirebase(fb, {
        extraRoutes: [
          firestoreGetRoute(async () => jsonResponse(200, firestoreDoc(fb, {
            items: [canonLink('cloud')], engines: [], selectedEngine: 'google', clocks: [], gridColumns: 8,
            updateTime: '2024-06-02T00:00:00.000000000Z',
          }))),
          firestorePatchRoute(async () => {
            patchCalls += 1;
            return jsonResponse(200, { updateTime: '2024-06-03T00:00:00.000000000Z' });
          }),
        ],
      });
      globalThis.items = [canonLink('local-only')];
      await setBaseline(fb, '2024-06-01T00:00:00.000000Z');
      fb.scheduleSyncToCloud();
      vi.clearAllTimers();

      await fb.syncFromCloud();

      expect(fb.fbGetSyncConflict()).not.toBeNull();
      expect(vi.getTimerCount()).toBe(0);
      await vi.advanceTimersByTimeAsync(2500);
      expect(patchCalls).toBe(0);
    } finally {
      delete globalThis.onSyncConflict;
      vi.useRealTimers();
    }
  });

  it('does not re-queue auto-upload from a user edit while a conflict is pending', async () => {
    vi.useFakeTimers();
    try {
      const fb = loadFirebaseModule();
      let patchCalls = 0;
      const conflictHook = vi.fn();
      globalThis.onSyncConflict = conflictHook;
      await setupSignedInFirebase(fb, {
        extraRoutes: [
          firestoreGetRoute(async () => jsonResponse(200, firestoreDoc(fb, {
            items: [canonLink('cloud')], engines: [], selectedEngine: 'google', clocks: [], gridColumns: 8,
            updateTime: '2024-06-02T00:00:00.000000000Z',
          }))),
          firestorePatchRoute(async () => {
            patchCalls += 1;
            return jsonResponse(200, { updateTime: '2024-06-03T00:00:00.000000000Z' });
          }),
        ],
      });
      globalThis.items = [canonLink('local-only')];
      await setBaseline(fb, '2024-06-01T00:00:00.000000Z');
      fb.scheduleSyncToCloud();
      vi.clearAllTimers();

      await fb.syncFromCloud();
      expect(fb.fbGetSyncConflict()).not.toBeNull();

      fb.scheduleSyncToCloud();   // 未决期间的用户编辑
      expect(vi.getTimerCount()).toBe(0);
      await vi.advanceTimersByTimeAsync(2500);
      expect(patchCalls).toBe(0);
    } finally {
      delete globalThis.onSyncConflict;
      vi.useRealTimers();
    }
  });

  it('does not throw when no conflict hook is registered', async () => {
    vi.useFakeTimers();
    try {
      const fb = loadFirebaseModule();
      let patchCalls = 0;
      await setupSignedInFirebase(fb, {
        extraRoutes: [
          firestoreGetRoute(async () => jsonResponse(200, firestoreDoc(fb, {
            items: [canonLink('cloud')], engines: [], selectedEngine: 'google', clocks: [], gridColumns: 8,
            updateTime: '2024-06-02T00:00:00.000000000Z',
          }))),
          firestorePatchRoute(async () => {
            patchCalls += 1;
            return jsonResponse(200, { updateTime: '2024-06-03T00:00:00.000000000Z' });
          }),
        ],
      });
      globalThis.items = [canonLink('local-only')];
      await setBaseline(fb, '2024-06-01T00:00:00.000000Z');
      fb.scheduleSyncToCloud();
      vi.clearAllTimers();

      await expect(fb.syncFromCloud()).resolves.toBe(false);
      expect(fb.fbGetSyncConflict()).not.toBeNull();
      await vi.advanceTimersByTimeAsync(2500);
      expect(patchCalls).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('survives a throwing conflict hook', async () => {
    vi.useFakeTimers();
    try {
      const fb = loadFirebaseModule();
      let patchCalls = 0;
      globalThis.onSyncConflict = () => { throw new Error('hook boom'); };
      await setupSignedInFirebase(fb, {
        extraRoutes: [
          firestoreGetRoute(async () => jsonResponse(200, firestoreDoc(fb, {
            items: [canonLink('cloud')], engines: [], selectedEngine: 'google', clocks: [], gridColumns: 8,
            updateTime: '2024-06-02T00:00:00.000000000Z',
          }))),
          firestorePatchRoute(async () => {
            patchCalls += 1;
            return jsonResponse(200, { updateTime: '2024-06-03T00:00:00.000000000Z' });
          }),
        ],
      });
      globalThis.items = [canonLink('local-only')];
      await setBaseline(fb, '2024-06-01T00:00:00.000000Z');
      fb.scheduleSyncToCloud();
      vi.clearAllTimers();

      const result = await fb.syncFromCloud();

      expect(result).toBe(false);
      expect(fb.fbGetSyncConflict()).not.toBeNull();
      await vi.advanceTimersByTimeAsync(2500);
      expect(patchCalls).toBe(0);
    } finally {
      delete globalThis.onSyncConflict;
      vi.useRealTimers();
    }
  });

  // Plan deviation (Review Focus 3): a document without a usable updateTime
  // has no version to base an upload on, so the pull fails as a server error
  // instead of running conflict detection.
  it('throws firestore without a conflict or landing when the cloud document has no updateTime', async () => {
    vi.useFakeTimers();
    try {
      const fb = loadFirebaseModule();
      const conflictHook = vi.fn();
      globalThis.onSyncConflict = conflictHook;
      await setupSignedInFirebase(fb, {
        extraRoutes: [firestoreGetRoute(async () => jsonResponse(200, {
          fields: {
            items: fb._toFV(JSON.stringify([canonLink('cloud')])),
            engines: fb._toFV(JSON.stringify([])),
            selected_engine: fb._toFV('google'),
            clocks: fb._toFV(JSON.stringify([])),
            grid_columns: fb._toFV(8),
          },
        }))],
      });
      globalThis.items = [canonLink('local-only')];
      fb.scheduleSyncToCloud();
      vi.clearAllTimers();

      await expect(fb.syncFromCloud()).rejects.toMatchObject({ code: 'firestore' });

      expect(fb.fbGetSyncConflict()).toBeNull();
      expect(conflictHook).not.toHaveBeenCalled();
      expect(globalThis.items).toEqual([canonLink('local-only')]);
      expect(fb._isDirty()).toBe(true);
    } finally {
      delete globalThis.onSyncConflict;
      vi.useRealTimers();
    }
  });

  it('drops a late GET response after sign-out with zero writes', async () => {
    const fb = loadFirebaseModule();
    let releaseGet;
    let markGetStarted;
    const getStarted = new Promise((resolve) => { markGetStarted = resolve; });
    const getGate = new Promise((resolve) => { releaseGet = resolve; });
    const conflictHook = vi.fn();
    globalThis.onSyncConflict = conflictHook;
    const { storage } = await setupSignedInFirebase(fb, {
      extraRoutes: [firestoreGetRoute(async () => {
        markGetStarted();
        await getGate;
        return jsonResponse(200, firestoreDoc(fb, {
          items: [canonLink('cloud')], engines: [], selectedEngine: 'google', clocks: [], gridColumns: 8,
          updateTime: '2024-06-02T00:00:00.000000000Z',
        }));
      })],
    });
    globalThis.items = [canonLink('local-only')];

    const pullPromise = fb.syncFromCloud();
    await getStarted;               // GET 已发起并挂起在网关上
    await fb.fbSignOut();           // 在途 GET 期间登出
    releaseGet();
    const result = await pullPromise;

    expect(result).toBe(false);
    expect(fb.fbGetSyncConflict()).toBeNull();
    expect(conflictHook).not.toHaveBeenCalled();
    expect(globalThis.items).toEqual([canonLink('local-only')]);
    // 迟到的响应不得复活云端时间戳，也不得改写基线（阶段 2 Task 14：登出把存储的基线置为 Unknown，规格 §17 第 10 条）
    expect(storage._data.lithium_sync.baseline).toEqual({ kind: 'unknown' });
    expect((await globalThis.LithiumStore.readSyncView()).view.baseline).toEqual({ kind: 'unknown' });
    expect(storedBaseUid(storage)).toBe(TEST_UID);
  });

  it('re-uploads a skipped local field after an equal apply (I8)', async () => {
    vi.useFakeTimers();
    try {
      const fb = loadFirebaseModule();
      let patchCalls = 0;
      let capturedBody = null;
      await setupSignedInFirebase(fb, {
        extraRoutes: [
          firestoreGetRoute(async () => jsonResponse(200, {
            updateTime: '2024-06-02T00:00:00.000000000Z',
            fields: {
              items: fb._toFV(JSON.stringify([canonLink('cloud')])),
              engines: fb._toFV(JSON.stringify([])),
              selected_engine: fb._toFV('google'),
              grid_columns: fb._toFV(8),
              // clocks 字段缺失 → 被跳过，落地后需补传本地值
            },
          })),
          firestorePatchRoute(async (url, options) => {
            patchCalls += 1;
            capturedBody = JSON.parse(options.body);
            return jsonResponse(200, { updateTime: '2024-06-03T00:00:00.000000000Z' });
          }),
        ],
      });
      globalThis.items = [canonLink('cloud')];
      globalThis.clocks = [{ id: 'c1', tz: 'UTC' }];
      fb.scheduleSyncToCloud();
      vi.clearAllTimers();

      const result = await fb.syncFromCloud();

      expect(result).toBe(true);
      // 落地后缺字段的本地值需补传：排一次上传
      expect(vi.getTimerCount()).toBe(1);
      await vi.advanceTimersByTimeAsync(2000);
      expect(patchCalls).toBe(1);
      expect(JSON.parse(capturedBody.fields.clocks.stringValue)).toEqual([{ id: 'c1', tz: 'UTC' }]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('raises a conflict on a manual pull when local is dirty and cloud differs', async () => {
    vi.useFakeTimers();
    try {
      const fb = loadFirebaseModule();
      let patchCalls = 0;
      const conflictHook = vi.fn();
      globalThis.onSyncConflict = conflictHook;
      await setupSignedInFirebase(fb, {
        extraRoutes: [
          firestoreGetRoute(async () => jsonResponse(200, firestoreDoc(fb, {
            items: [canonLink('cloud')], engines: [], selectedEngine: 'google', clocks: [], gridColumns: 8,
            updateTime: '2024-06-02T00:00:00.000000000Z',
          }))),
          firestorePatchRoute(async () => {
            patchCalls += 1;
            return jsonResponse(200, { updateTime: '2024-06-03T00:00:00.000000000Z' });
          }),
        ],
      });
      globalThis.items = [canonLink('local-only')];
      await setBaseline(fb, '2024-06-01T00:00:00.000000Z');
      fb.scheduleSyncToCloud();
      vi.clearAllTimers();

      const result = await fb.syncFromCloud({ mode: 'forced', trigger: 'manual-pull' });

      expect(result).toBe(false);
      expect(globalThis.items).toEqual([canonLink('local-only')]);
      expect(conflictHook).toHaveBeenCalledTimes(1);
      expect(conflictHook).toHaveBeenCalledWith(expect.objectContaining({ trigger: 'manual-pull' }));
      expect(fb.fbGetSyncConflict()).not.toBeNull();
      expect(patchCalls).toBe(0);
    } finally {
      delete globalThis.onSyncConflict;
      vi.useRealTimers();
    }
  });

  it('applies cloud data unconditionally on a manual pull when local is clean', async () => {
    const fb = loadFirebaseModule();
    const cloudItems = [canonLink('cloud')];
    const conflictHook = vi.fn();
    globalThis.onSyncConflict = conflictHook;
    await setupSignedInFirebase(fb, {
      extraRoutes: [firestoreGetRoute(async () => jsonResponse(200, firestoreDoc(fb, {
        items: cloudItems, engines: [], selectedEngine: 'google', clocks: [], gridColumns: 8,
        updateTime: '2024-06-02T00:00:00.000000000Z',
      })))],
    });
    globalThis.items = [canonLink('local-only')];
    await markSynced(fb);

    const result = await fb.syncFromCloud({ mode: 'forced', trigger: 'manual-pull' });

    expect(result).toBe(true);
    expect(globalThis.items).toEqual(cloudItems);
    expect(conflictHook).not.toHaveBeenCalled();
    expect(fb.fbGetSyncConflict()).toBeNull();
  });
});

describe('fbResolveSyncConflict', () => {
  // Common setup for the resolution cases: a dirty local list differing from
  // the cloud, then a detection pull that records the conflict without applying
  // either side. Callers pass extra GET/PATCH routes to exercise failures.
  async function makeConflict(fb, { getResponder, patchResponder, localItems = [canonLink('local-only')] }) {
    const routes = [];
    if (getResponder) routes.push(firestoreGetRoute(getResponder));
    if (patchResponder) routes.push(firestorePatchRoute(patchResponder));
    const setup = await setupSignedInFirebase(fb, { extraRoutes: routes });
    globalThis.items = localItems;
    fb.scheduleSyncToCloud();
    // No-op under real timers; under fake timers this drops the auto-upload
    // timer just scheduled so a later syncFromCloud is the only thing that
    // could queue a PATCH.
    vi.clearAllTimers();
    return setup;
  }

  it("'cloud' applies the cloud snapshot, clears the conflict, and resumes auto-upload", async () => {
    vi.useFakeTimers();
    try {
      const fb = loadFirebaseModule();
      const cloudItems = [canonLink('cloud')];
      let patchCalls = 0;
      const { storage } = await makeConflict(fb, {
        getResponder: async () => jsonResponse(200, cloudDoc(fb, cloudItems)),
        patchResponder: async () => {
          patchCalls += 1;
          return jsonResponse(200, { updateTime: PATCH_TS });
        },
      });
      await fb.syncFromCloud();
      expect(fb.fbGetSyncConflict()).not.toBeNull();

      const result = await fb.fbResolveSyncConflict('cloud');

      expect(result).toEqual({ ok: true });
      expect(globalThis.items).toEqual(cloudItems);
      expect(fb._isDirty()).toBe(false);
      expect(fb.fbGetSyncConflict()).toBeNull();
      expect(storedBaseUid(storage)).toBe(TEST_UID);

      // Auto-upload resumes after resolution: a later edit is re-uploaded.
      globalThis.items = [...globalThis.items, canonLink('later-edit')];
      fb.scheduleSyncToCloud();
      await vi.advanceTimersByTimeAsync(2000);
      expect(patchCalls).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("'local' force-uploads the local state and clears the conflict", async () => {
    vi.useFakeTimers();
    try {
      const fb = loadFirebaseModule();
      const localItems = [canonLink('local-only')];
      let patchCalls = 0;
      let capturedBody = null;
      let capturedUrl = null;
      const { storage } = await makeConflict(fb, {
        getResponder: async () => jsonResponse(200, cloudDoc(fb, [canonLink('cloud')])),
        patchResponder: async (url, options) => {
          patchCalls += 1;
          capturedUrl = url;
          capturedBody = JSON.parse(options.body);
          return jsonResponse(200, { updateTime: PATCH_TS });
        },
        localItems,
      });
      await fb.syncFromCloud();
      expect(fb.fbGetSyncConflict()).not.toBeNull();
      // The in-memory baseline is still the seed: the conflict never moves it.
      expect(fb._getCloudBaseline().baseline.raw).not.toBe(CLOUD_TS);

      const result = await fb.fbResolveSyncConflict('local');

      expect(result).toEqual({ ok: true });
      expect(patchCalls).toBe(1);
      expect(JSON.parse(capturedBody.fields.items.stringValue)).toEqual(localItems);
      // The precondition is the conflict GET's raw string, captured from the
      // pending conflict at enqueue — not the in-memory baseline.
      expect(preconditionOf(capturedUrl)).toEqual({ updateTime: CLOUD_TS });
      expect(fb.fbGetSyncConflict()).toBeNull();
      expect(storedBaseUid(storage)).toBe(TEST_UID);
    } finally {
      vi.useRealTimers();
    }
  });

  it("'cloud' keeps the conflict pending and applies nothing when the pull fails with a network error", async () => {
    vi.useFakeTimers();
    try {
      const fb = loadFirebaseModule();
      const localItems = [canonLink('local-only')];
      let patchCalls = 0;
      let getCalls = 0;
      await makeConflict(fb, {
        getResponder: async () => {
          getCalls += 1;
          if (getCalls === 1) return jsonResponse(200, cloudDoc(fb, [canonLink('cloud')]));
          throw new Error('network boom');
        },
        patchResponder: async () => {
          patchCalls += 1;
          return jsonResponse(200, { updateTime: PATCH_TS });
        },
        localItems,
      });
      await fb.syncFromCloud();
      expect(fb.fbGetSyncConflict()).not.toBeNull();

      const result = await fb.fbResolveSyncConflict('cloud');

      expect(result).toEqual({ ok: false, code: 'network' });
      expect(fb.fbGetSyncConflict()).not.toBeNull();
      expect(globalThis.items).toEqual(localItems);
      expect(patchCalls).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("'cloud' imports the local state when the cloud document has been deleted", async () => {
    vi.useFakeTimers();
    try {
      const fb = loadFirebaseModule();
      let patchCalls = 0;
      let getCalls = 0;
      const { storage } = await makeConflict(fb, {
        getResponder: async () => {
          getCalls += 1;
          if (getCalls === 1) return jsonResponse(200, cloudDoc(fb, [canonLink('cloud')]));
          return jsonResponse(404, {});
        },
        patchResponder: async () => {
          patchCalls += 1;
          return jsonResponse(200, { updateTime: PATCH_TS });
        },
      });
      await fb.syncFromCloud();
      expect(fb.fbGetSyncConflict()).not.toBeNull();

      const result = await fb.fbResolveSyncConflict('cloud');

      expect(result).toEqual({ ok: true, code: 'no-cloud-data' });
      expect(fb.fbGetSyncConflict()).toBeNull();
      expect(storedBaseUid(storage)).toBe(TEST_UID);
      // The import went out in the same executor hold, before the resolution
      // returned — no debounce timer is involved.
      expect(patchCalls).toBe(1);

      await vi.advanceTimersByTimeAsync(2000);
      expect(patchCalls).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("'cloud' reports session-changed and does not import when the session changes mid-GET", async () => {
    // Fake timers are safe here: the GET is gated on a manually-resolved
    // promise (not a timer), so the epoch race is reproduced without the
    // timer clock interfering. They let us assert no import upload got queued.
    vi.useFakeTimers();
    try {
      const fb = loadFirebaseModule();
      const localItems = [canonLink('local-only')];
      let patchCalls = 0;
      let getCalls = 0;
      let markResolveGetStarted;
      let releaseResolveGet;
      const resolveGetStarted = new Promise((r) => { markResolveGetStarted = r; });
      const resolveGate = new Promise((r) => { releaseResolveGet = r; });
      await makeConflict(fb, {
        getResponder: async () => {
          getCalls += 1;
          if (getCalls === 1) return jsonResponse(200, cloudDoc(fb, [canonLink('cloud')]));
          markResolveGetStarted();
          await resolveGate;
          return jsonResponse(200, cloudDoc(fb, [canonLink('cloud')]));
        },
        patchResponder: async () => {
          patchCalls += 1;
          return jsonResponse(200, { updateTime: PATCH_TS });
        },
        localItems,
      });
      await fb.syncFromCloud();
      expect(fb.fbGetSyncConflict()).not.toBeNull();

      const resolvePromise = fb.fbResolveSyncConflict('cloud');
      await resolveGetStarted;
      await fb.fbSignOut();
      releaseResolveGet();
      const result = await resolvePromise;

      expect(result).toEqual({ ok: false, code: 'session-changed' });
      expect(fb.fbGetSyncConflict()).toBeNull();
      expect(globalThis.items).toEqual(localItems);
      expect(patchCalls).toBe(0);
      // The late response was dropped with zero writes, not treated as "empty
      // cloud": no import upload may be queued for the new session.
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("'local' reports storage-read-only and keeps the conflict when the firewall blocks upload", async () => {
    vi.useFakeTimers();
    try {
      const fb = loadFirebaseModule();
      let patchCalls = 0;
      await makeConflict(fb, {
        getResponder: async () => jsonResponse(200, cloudDoc(fb, [canonLink('cloud')])),
        patchResponder: async () => {
          patchCalls += 1;
          return jsonResponse(200, { updateTime: PATCH_TS });
        },
      });
      await fb.syncFromCloud();
      expect(fb.fbGetSyncConflict()).not.toBeNull();

      // Stage 1 Task 5: the read-only signal comes from LithiumStore.status() (spec §4.6).
      globalThis.LithiumStore = { status: () => ({ load: 'read-failed', readOnly: true, readOnlyReason: 'read-failed', quarantined: false }) };
      const result = await fb.fbResolveSyncConflict('local');

      expect(result).toEqual({ ok: false, code: 'storage-read-only' });
      expect(fb.fbGetSyncConflict()).not.toBeNull();
      expect(patchCalls).toBe(0);
    } finally {
      delete globalThis.LithiumStore;
      vi.useRealTimers();
    }
  });

  it("'local' keeps the conflict pending on upload failure; later edits still upload nothing", async () => {
    vi.useFakeTimers();
    try {
      const fb = loadFirebaseModule();
      const localItems = [canonLink('local-only')];
      let patchCalls = 0;
      await makeConflict(fb, {
        getResponder: async () => jsonResponse(200, cloudDoc(fb, [canonLink('cloud')])),
        patchResponder: async () => {
          patchCalls += 1;
          return jsonResponse(429, {});
        },
        localItems,
      });
      await fb.syncFromCloud();
      expect(fb.fbGetSyncConflict()).not.toBeNull();

      const result = await fb.fbResolveSyncConflict('local');

      expect(result).toEqual({ ok: false, code: 'quota' });
      // Spec §6.4: the conflict stays pending (the dialog shows an inline
      // error and the user retries); clearing it would only let an auto upload
      // run against the pre-conflict baseline.
      expect(fb.fbGetSyncConflict()).not.toBeNull();
      expect(fb._isDirty()).toBe(true);
      expect(globalThis.items).toEqual(localItems);
      expect(patchCalls).toBe(1);

      // Automatic uploads stay paused while the conflict is pending.
      fb.scheduleSyncToCloud();
      await vi.advanceTimersByTimeAsync(2000);
      expect(patchCalls).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('returns no-conflict when nothing is pending', async () => {
    const fb = loadFirebaseModule();
    await setupSignedInFirebase(fb);

    await expect(fb.fbResolveSyncConflict('cloud')).resolves.toEqual({ ok: false, code: 'no-conflict' });
    await expect(fb.fbResolveSyncConflict('local')).resolves.toEqual({ ok: false, code: 'no-conflict' });
  });

  it('returns not-signed-in when not signed in', async () => {
    const fb = loadFirebaseModule();

    await expect(fb.fbResolveSyncConflict('cloud')).resolves.toEqual({ ok: false, code: 'not-signed-in' });
  });

  it('returns invalid-choice for an unknown choice while a conflict is pending', async () => {
    vi.useFakeTimers();
    try {
      const fb = loadFirebaseModule();
      await makeConflict(fb, {
        getResponder: async () => jsonResponse(200, cloudDoc(fb, [canonLink('cloud')])),
      });
      await fb.syncFromCloud();
      expect(fb.fbGetSyncConflict()).not.toBeNull();

      await expect(fb.fbResolveSyncConflict('banana')).resolves.toEqual({ ok: false, code: 'invalid-choice' });
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('manual sync buttons while a conflict is pending', () => {
  it('re-notifies the conflict on a manual upload instead of force-uploading', async () => {
    vi.useFakeTimers();
    try {
      const fb = loadFirebaseModule();
      const conflictHook = vi.fn();
      globalThis.onSyncConflict = conflictHook;
      const { showToast } = installUiMocks();
      let patchCalls = 0;
      await setupSignedInFirebase(fb, {
        extraRoutes: [
          firestoreGetRoute(async () => jsonResponse(200, cloudDoc(fb, [canonLink('cloud')]))),
          firestorePatchRoute(async () => {
            patchCalls += 1;
            return jsonResponse(200, { updateTime: PATCH_TS });
          }),
        ],
      });
      globalThis.items = [canonLink('local-only')];
      fb.scheduleSyncToCloud();
      vi.clearAllTimers();

      await fb.syncFromCloud();
      expect(fb.fbGetSyncConflict()).not.toBeNull();
      conflictHook.mockClear();

      await fb._handleSyncBtn('upload');

      expect(conflictHook).toHaveBeenCalledTimes(1);
      expect(conflictHook).toHaveBeenCalledWith(expect.objectContaining({ trigger: 'manual-upload' }));
      expect(patchCalls).toBe(0);
      expect(showToast).not.toHaveBeenCalled();
    } finally {
      delete globalThis.onSyncConflict;
      vi.useRealTimers();
    }
  });

  it('re-notifies the conflict on a manual pull when the cloud still differs', async () => {
    vi.useFakeTimers();
    try {
      const fb = loadFirebaseModule();
      const conflictHook = vi.fn();
      globalThis.onSyncConflict = conflictHook;
      const { showToast } = installUiMocks();
      const localItems = [canonLink('local-only')];
      let patchCalls = 0;
      await setupSignedInFirebase(fb, {
        extraRoutes: [
          firestoreGetRoute(async () => jsonResponse(200, cloudDoc(fb, [canonLink('cloud')]))),
          firestorePatchRoute(async () => {
            patchCalls += 1;
            return jsonResponse(200, { updateTime: PATCH_TS });
          }),
        ],
      });
      globalThis.items = localItems;
      fb.scheduleSyncToCloud();
      vi.clearAllTimers();

      await fb.syncFromCloud();
      expect(fb.fbGetSyncConflict()).not.toBeNull();
      conflictHook.mockClear();

      await fb._handleSyncBtn('download');

      expect(conflictHook).toHaveBeenCalledTimes(1);
      expect(conflictHook).toHaveBeenCalledWith(expect.objectContaining({ trigger: 'manual-pull' }));
      expect(globalThis.items).toEqual(localItems);
      expect(fb.fbGetSyncConflict()).not.toBeNull();
      expect(patchCalls).toBe(0);
      expect(showToast).not.toHaveBeenCalled();
    } finally {
      delete globalThis.onSyncConflict;
      vi.useRealTimers();
    }
  });

  it('applies and clears the conflict on a manual pull once the cloud has converged', async () => {
    vi.useFakeTimers();
    try {
      const fb = loadFirebaseModule();
      const conflictHook = vi.fn();
      globalThis.onSyncConflict = conflictHook;
      installUiMocks();
      let cloudItems = [canonLink('cloud')];
      await setupSignedInFirebase(fb, {
        extraRoutes: [firestoreGetRoute(async () => jsonResponse(200, cloudDoc(fb, cloudItems)))],
      });
      globalThis.items = [canonLink('local-only')];
      fb.scheduleSyncToCloud();
      vi.clearAllTimers();

      await fb.syncFromCloud();
      expect(fb.fbGetSyncConflict()).not.toBeNull();

      cloudItems = [canonLink('local-only')];
      await fb._handleSyncBtn('download');

      expect(globalThis.items).toEqual([canonLink('local-only')]);
      expect(fb.fbGetSyncConflict()).toBeNull();
    } finally {
      delete globalThis.onSyncConflict;
      vi.useRealTimers();
    }
  });
});

describe('fbGetSyncConflict copy semantics', () => {
  it('returns a copy so external mutation cannot pollute internal state', async () => {
    vi.useFakeTimers();
    try {
      const fb = loadFirebaseModule();
      await setupSignedInFirebase(fb, {
        extraRoutes: [firestoreGetRoute(async () => jsonResponse(200, cloudDoc(fb, [canonLink('cloud')])))],
      });
      globalThis.items = [canonLink('local-only')];
      fb.scheduleSyncToCloud();
      vi.clearAllTimers();

      await fb.syncFromCloud();
      expect(fb.fbGetSyncConflict()).not.toBeNull();

      const copy = fb.fbGetSyncConflict();
      copy.trigger = 'mutated';
      copy.isAccountSwitch = true;

      expect(fb.fbGetSyncConflict().trigger).not.toBe('mutated');
      expect(fb.fbGetSyncConflict().isAccountSwitch).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('startup re-popup', () => {
  // Stage 4 (A1-3 step 2, A1-7): the pending is stored, so the reloaded page reads it (the sidebar
  // and the badge show it) and its startup pull, on the same cloud version, keeps it as it is: the
  // same id, no write and no hook (an automatic trigger re-opens nothing; the badge or the Upload
  // button opens the dialog). Before stage 4 the page-private pending died with the page and the
  // startup pull re-detected it and re-notified the hook.
  it('a reload keeps the stored pending conflict without re-notifying the hook', async () => {
    vi.useFakeTimers();
    try {
      const fb = loadFirebaseModule();
      const conflictHook = vi.fn();
      globalThis.onSyncConflict = conflictHook;
      let patchCalls = 0;
      const cloudItems = [canonLink('cloud')];
      await setupSignedInFirebase(fb, {
        extraRoutes: [
          firestoreGetRoute(async () => jsonResponse(200, cloudDoc(fb, cloudItems))),
          firestorePatchRoute(async () => {
            patchCalls += 1;
            return jsonResponse(200, { updateTime: PATCH_TS });
          }),
        ],
      });
      globalThis.items = [canonLink('local-only')];
      fb.scheduleSyncToCloud();
      vi.clearAllTimers();

      // 首次登录检测 → 未决（脏本地 + 云端不同）
      await fb.syncFromCloud();
      expect(fb.fbGetSyncConflict()).not.toBeNull();
      expect(conflictHook).toHaveBeenCalledTimes(1);
      const stored = fb.fbGetSyncConflict();
      conflictHook.mockClear();

      // "reload": re-eval the module against the same storage, then re-init. A reloaded page is a
      // new page (a new pageId): it is not the pending's initiator.
      const fb2 = loadFirebaseModule();
      globalThis.LithiumStore.pageId = () => 'reloaded-page';
      globalThis.onSyncConflict = conflictHook;
      await fb2.fbInit();

      expect(conflictHook).not.toHaveBeenCalled();
      expect(fb2.fbGetSyncConflict()).toEqual(stored);
      expect(globalThis.items).toEqual([canonLink('local-only')]);
      expect(patchCalls).toBe(0);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      delete globalThis.onSyncConflict;
      vi.useRealTimers();
    }
  });
});

describe('account switch end-to-end', () => {
  // Set up a signed-in account (TEST_UID) whose persisted baseline still points
  // at a previous account, plus a dirty local state that differs from the cloud.
  async function setupSwitch(fb, { cloudItems, patchResponder }) {
    const routes = [
      firestoreGetRoute(async () => jsonResponse(200, cloudDoc(fb, cloudItems))),
    ];
    if (patchResponder) routes.push(firestorePatchRoute(patchResponder));
    const { storage } = await setupSignedInFirebase(fb, { extraRoutes: routes });
    // 持久化基线仍指向上一次成功同步的账号 → 切号未解决
    patchStoredSync(storage, { baseUid: 'account-a' });
    await fb._loadCloudBaseline();
    return storage;
  }

  it('switch + dirty + different → hook(isAccountSwitch) → resolve cloud lands the new account snapshot', async () => {
    vi.useFakeTimers();
    try {
      const fb = loadFirebaseModule();
      const conflictHook = vi.fn();
      globalThis.onSyncConflict = conflictHook;
      const cloudItems = [canonLink('B-cloud-data')];
      let patchCalls = 0;
      const storage = await setupSwitch(fb, {
        cloudItems,
        patchResponder: async () => {
          patchCalls += 1;
          return jsonResponse(200, { updateTime: PATCH_TS });
        },
      });

      globalThis.items = [canonLink('A-secret-leftover')];
      fb.scheduleSyncToCloud();
      vi.clearAllTimers();

      await fb._pullAfterSignIn({ trigger: 'sign-in' });

      expect(conflictHook).toHaveBeenCalledTimes(1);
      expect(conflictHook).toHaveBeenCalledWith(expect.objectContaining({
        isAccountSwitch: true,
        trigger: 'sign-in',
      }));
      expect(fb.fbGetSyncConflict()).not.toBeNull();
      expect(globalThis.items).toEqual([canonLink('A-secret-leftover')]);
      expect(patchCalls).toBe(0);
      expect(fb._needsSwitchPull()).toBe(true);

      const result = await fb.fbResolveSyncConflict('cloud');

      expect(result).toEqual({ ok: true });
      expect(globalThis.items).toEqual(cloudItems);
      expect(storedBaseUid(storage)).toBe(TEST_UID);
      expect(fb._needsSwitchPull()).toBe(false);
      expect(fb.fbGetSyncConflict()).toBeNull();
      expect(patchCalls).toBe(0);   // resolve cloud never PATCHes
    } finally {
      delete globalThis.onSyncConflict;
      vi.useRealTimers();
    }
  });

  it('switch + dirty + different → resolve local force-uploads the leftover data into the new account', async () => {
    vi.useFakeTimers();
    try {
      const fb = loadFirebaseModule();
      const conflictHook = vi.fn();
      globalThis.onSyncConflict = conflictHook;
      let patchCalls = 0;
      let capturedBody = null;
      const storage = await setupSwitch(fb, {
        cloudItems: [canonLink('B-cloud-data')],
        patchResponder: async (url, options) => {
          patchCalls += 1;
          capturedBody = JSON.parse(options.body);
          return jsonResponse(200, { updateTime: PATCH_TS });
        },
      });

      const localItems = [canonLink('A-secret-leftover')];
      globalThis.items = localItems;
      fb.scheduleSyncToCloud();
      vi.clearAllTimers();

      await fb._pullAfterSignIn({ trigger: 'sign-in' });
      expect(fb.fbGetSyncConflict()).not.toBeNull();

      const result = await fb.fbResolveSyncConflict('local');

      expect(result).toEqual({ ok: true });
      expect(patchCalls).toBe(1);
      expect(JSON.parse(capturedBody.fields.items.stringValue)).toEqual(localItems);
      expect(storedBaseUid(storage)).toBe(TEST_UID);
      expect(fb.fbGetSyncConflict()).toBeNull();
    } finally {
      delete globalThis.onSyncConflict;
      vi.useRealTimers();
    }
  });

  it('switch + dirty + identical content → no hook, silently clears dirty, baseline = new account', async () => {
    vi.useFakeTimers();
    try {
      const fb = loadFirebaseModule();
      const conflictHook = vi.fn();
      globalThis.onSyncConflict = conflictHook;
      const cloudItems = [canonLink('same')];
      let patchCalls = 0;
      const storage = await setupSwitch(fb, {
        cloudItems,
        patchResponder: async () => {
          patchCalls += 1;
          return jsonResponse(200, { updateTime: PATCH_TS });
        },
      });

      globalThis.items = [canonLink('same')];
      fb.scheduleSyncToCloud();   // 脏，但内容与云端相同
      vi.clearAllTimers();

      await fb._pullAfterSignIn({ trigger: 'sign-in' });

      expect(conflictHook).not.toHaveBeenCalled();
      expect(fb.fbGetSyncConflict()).toBeNull();
      expect(globalThis.items).toEqual(cloudItems);
      expect(fb._isDirty()).toBe(false);
      expect(storedBaseUid(storage)).toBe(TEST_UID);
      expect(patchCalls).toBe(0);
    } finally {
      delete globalThis.onSyncConflict;
      vi.useRealTimers();
    }
  });

  // Addendum B 0.9 (D18, review C1; main-line defect fixed in stage 3a Task 0): a switch to an
  // account whose cloud is empty no longer imports the previous account's data on its own. It asks
  // with the switch-empty conflict; nothing is scheduled or PATCHed until the user chooses.
  it('switch + cloud absent → the switch-empty conflict, nothing imported', async () => {
    vi.useFakeTimers();
    try {
      const fb = loadFirebaseModule();
      const conflictHook = vi.fn();
      globalThis.onSyncConflict = conflictHook;
      let patchCalls = 0;
      const { storage } = await setupSignedInFirebase(fb, {
        extraRoutes: [
          firestoreGetRoute(async () => jsonResponse(404, {})),
          firestorePatchRoute(async () => {
            patchCalls += 1;
            return jsonResponse(200, { updateTime: PATCH_TS });
          }),
        ],
      });
      patchStoredSync(storage, { baseUid: 'account-a' });
      await fb._loadCloudBaseline();

      globalThis.items = [canonLink('A-secret-leftover')];
      fb.scheduleSyncToCloud();
      vi.clearAllTimers();

      await fb._pullAfterSignIn({ trigger: 'sign-in' });

      expect(conflictHook).toHaveBeenCalledTimes(1);
      expect(fb.fbGetSyncConflict()).toMatchObject({ isAccountSwitch: true, cloudState: 'not-found' });
      expect(vi.getTimerCount()).toBe(0);
      await vi.advanceTimersByTimeAsync(2000);
      expect(patchCalls).toBe(0);
      expect(storedBaseUid(storage)).toBe('account-a');
    } finally {
      delete globalThis.onSyncConflict;
      vi.useRealTimers();
    }
  });

  it('marks the pending conflict cloud-absent (no import) when the cloud doc is deleted while pending', async () => {
    vi.useFakeTimers();
    try {
      const fb = loadFirebaseModule();
      const conflictHook = vi.fn();
      globalThis.onSyncConflict = conflictHook;
      let patchCalls = 0;
      let cloudDeleted = false;
      await setupSignedInFirebase(fb, {
        extraRoutes: [
          firestoreGetRoute(async () => {
            if (cloudDeleted) return jsonResponse(404, {});
            return jsonResponse(200, cloudDoc(fb, [canonLink('cloud')]));
          }),
          firestorePatchRoute(async () => {
            patchCalls += 1;
            return jsonResponse(200, { updateTime: PATCH_TS });
          }),
        ],
      });
      globalThis.items = [canonLink('local-only')];
      fb.scheduleSyncToCloud();
      vi.clearAllTimers();

      await fb.syncFromCloud();   // 冲突检测 → 未决
      expect(fb.fbGetSyncConflict()).not.toBeNull();
      conflictHook.mockClear();

      cloudDeleted = true;
      // A startup pull: a sign-in would have reset the session and its conflict (stage 3b A4-4).
      await fb._pullAfterSignIn({ trigger: 'startup' });

      // Spec §7.3: a pull never resolves a pending conflict by an absent
      // cloud. The pending is marked not-found and the dialog refreshed; only
      // the user's choice imports (choose-local exists=false, or choose-cloud).
      expect(conflictHook).toHaveBeenCalledTimes(1);
      expect(fb.fbGetSyncConflict()).toMatchObject({ cloudState: 'not-found', cloudRaw: null });
      expect(fb._isDirty()).toBe(true);
      expect(vi.getTimerCount()).toBe(0);
      await vi.advanceTimersByTimeAsync(2000);
      expect(patchCalls).toBe(0);
    } finally {
      delete globalThis.onSyncConflict;
      vi.useRealTimers();
    }
  });
});

describe('same-account re-login', () => {
  function b64url(payload) {
    return Buffer.from(JSON.stringify(payload)).toString('base64url');
  }

  async function setupRelogin(fb, cloudItems, { patchCallsRef }) {
    const verifiedToken = `h.${b64url({ email_verified: true })}.s`;
    const { storage } = await setupSignedInFirebase(fb, {
      extraRoutes: [
        {
          match: (url) => url.includes('accounts:signInWithPassword'),
          respond: async () => jsonResponse(200, {
            idToken: verifiedToken, expiresIn: '3600', refreshToken: 'b-refresh', localId: TEST_UID,
          }),
        },
        firestoreGetRoute(async () => jsonResponse(200, cloudDoc(fb, cloudItems))),
        firestorePatchRoute(async () => {
          patchCallsRef.count += 1;
          return jsonResponse(200, { updateTime: PATCH_TS });
        }),
      ],
    });
    return storage;
  }

  it('same-account re-login with dirty local and differing cloud → hook (not a switch)', async () => {
    vi.useFakeTimers();
    try {
      const fb = loadFirebaseModule();
      const conflictHook = vi.fn();
      globalThis.onSyncConflict = conflictHook;
      const patchCalls = { count: 0 };
      await setupRelogin(fb, [canonLink('cloud')], { patchCallsRef: patchCalls });

      globalThis.items = [canonLink('local-only')];
      fb.scheduleSyncToCloud();
      vi.clearAllTimers();

      // 同账号重登：登出（清 ts）→ 重登同账号 → 拉取
      await fb.fbSignOut();
      await fb.fbSignIn('user@example.com', 'pw');
      await fb._pullAfterSignIn({ trigger: 'sign-in' });

      expect(conflictHook).toHaveBeenCalledTimes(1);
      expect(conflictHook).toHaveBeenCalledWith(expect.objectContaining({
        isAccountSwitch: false,
        trigger: 'sign-in',
      }));
      expect(fb.fbGetSyncConflict()).not.toBeNull();
      expect(globalThis.items).toEqual([canonLink('local-only')]);
      expect(patchCalls.count).toBe(0);
    } finally {
      delete globalThis.onSyncConflict;
      vi.useRealTimers();
    }
  });

  it('same-account re-login with dirty local and identical cloud → no hook, clears dirty', async () => {
    vi.useFakeTimers();
    try {
      const fb = loadFirebaseModule();
      const conflictHook = vi.fn();
      globalThis.onSyncConflict = conflictHook;
      const patchCalls = { count: 0 };
      const storage = await setupRelogin(fb, [canonLink('same')], { patchCallsRef: patchCalls });

      globalThis.items = [canonLink('same')];
      fb.scheduleSyncToCloud();
      vi.clearAllTimers();

      await fb.fbSignOut();
      await fb.fbSignIn('user@example.com', 'pw');
      await fb._pullAfterSignIn({ trigger: 'sign-in' });

      expect(conflictHook).not.toHaveBeenCalled();
      expect(fb.fbGetSyncConflict()).toBeNull();
      expect(globalThis.items).toEqual([canonLink('same')]);
      expect(fb._isDirty()).toBe(false);
      expect(storedBaseUid(storage)).toBe(TEST_UID);
      expect(patchCalls.count).toBe(0);
    } finally {
      delete globalThis.onSyncConflict;
      vi.useRealTimers();
    }
  });
});

describe('_countSyncItems', () => {
  it('returns zero counts for non-array input', () => {
    const fb = loadFirebaseModule();
    expect(fb._countSyncItems([])).toEqual({ shortcuts: 0, folders: 0 });
    expect(fb._countSyncItems(null)).toEqual({ shortcuts: 0, folders: 0 });
    expect(fb._countSyncItems('x')).toEqual({ shortcuts: 0, folders: 0 });
  });

  it('counts links, id-only and unknown-type objects as shortcuts', () => {
    const fb = loadFirebaseModule();
    expect(fb._countSyncItems([{ type: 'link' }, { id: 'a' }, { type: 'mystery' }]))
      .toEqual({ shortcuts: 3, folders: 0 });
  });

  it('counts folder children recursively without counting the folder as a shortcut', () => {
    const fb = loadFirebaseModule();
    expect(fb._countSyncItems([
      { type: 'folder', children: [{ type: 'link' }, { type: 'link' }] },
      { type: 'link' },
    ])).toEqual({ shortcuts: 3, folders: 1 });
  });

  it('handles nested folders', () => {
    const fb = loadFirebaseModule();
    expect(fb._countSyncItems([
      { type: 'folder', children: [{ type: 'folder', children: [{ type: 'link' }] }] },
    ])).toEqual({ shortcuts: 1, folders: 2 });
  });

  it('ignores weather widgets, non-objects, and tolerates folders without children', () => {
    const fb = loadFirebaseModule();
    expect(fb._countSyncItems([{ type: 'weather', city: 'x' }, null, 3, { type: 'folder' }]))
      .toEqual({ shortcuts: 0, folders: 1 });
  });
});

describe('conflict info fields', () => {
  const routesFor = (fb, cloudItems) => [
    firestoreGetRoute(async () => jsonResponse(200, cloudDoc(fb, cloudItems))),
    firestorePatchRoute(async () => jsonResponse(200, { updateTime: PATCH_TS })),
  ];

  it('carries recursive counts and the local edit time, without the old item counts', async () => {
    vi.useFakeTimers();
    try {
      const fb = loadFirebaseModule();
      await setupSignedInFirebase(fb, { extraRoutes: routesFor(fb, [{ type: 'link' }]) });
      globalThis.items = [
        { type: 'folder', children: [{ type: 'link' }, { type: 'link' }] },
        { type: 'link' },
      ];
      // The record's editTs (stage 2: the store stamps it on commit; firebase.js only reads it).
      globalThis.LithiumStore.editTs = new Date(2026, 9, 18, 14, 32).getTime();
      fb.scheduleSyncToCloud();
      vi.clearAllTimers();

      expect(await fb.syncFromCloud()).toBe(false);
      const info = fb.fbGetSyncConflict();
      expect(info).toEqual(expect.objectContaining({
        localShortcutCount: 3,
        localFolderCount: 1,
        cloudShortcutCount: 1,
        cloudFolderCount: 0,
        localEditTime: new Date(2026, 9, 18, 14, 32).getTime(),
      }));
      expect(info).not.toHaveProperty('localItemCount');
      expect(info).not.toHaveProperty('cloudItemCount');
    } finally {
      vi.useRealTimers();
    }
  });

  it('legacy install has localEditTime 0', async () => {
    vi.useFakeTimers();
    try {
      const fb = loadFirebaseModule();
      await setupSignedInFirebase(fb, { extraRoutes: routesFor(fb, [{ type: 'link' }]) });
      globalThis.items = [{ type: 'link' }, { type: 'link' }];

      expect(await fb.syncFromCloud()).toBe(false);
      expect(fb.fbGetSyncConflict().localEditTime).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('a system resync leaves the record (and its edit time) alone and the state dirty for re-upload', async () => {
    vi.useFakeTimers();
    try {
      const fb = loadFirebaseModule();
      await setupSignedInFirebase(fb, {
        extraRoutes: [
          firestoreGetRoute(async () => jsonResponse(200, {
            updateTime: CLOUD_TS,
            fields: {
              items: fb._toFV(JSON.stringify([canonLink('cloud')])),
              engines: fb._toFV(JSON.stringify([])),
              selected_engine: fb._toFV('google'),
              grid_columns: fb._toFV(8),
              // clocks missing -> skipped field -> system resync (a synthetic synced cid)
            },
          })),
          firestorePatchRoute(async () => jsonResponse(200, { updateTime: PATCH_TS })),
        ],
      });
      globalThis.items = [canonLink('cloud')];
      globalThis.clocks = [{ id: 'c1', tz: 'UTC' }];
      globalThis.LithiumStore.editTs = new Date(2026, 9, 18, 10, 0).getTime();
      fb.scheduleSyncToCloud();
      vi.clearAllTimers();

      expect(await fb.syncFromCloud()).toBe(true);
      expect(fb._isDirty()).toBe(true);
      expect(vi.getTimerCount()).toBe(1);
      expect(globalThis.LithiumStore.snapshot().editTs).toBe(new Date(2026, 9, 18, 10, 0).getTime());
    } finally {
      vi.useRealTimers();
    }
  });
});
