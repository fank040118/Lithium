import { describe, it, expect, vi, afterEach } from 'vitest';
import { loadFirebaseModule } from './helpers/loadFirebaseModule.js';
import { createMockChromeStorage } from './helpers/mockChromeStorage.js';
import { jsonResponse, deferred } from './helpers/mockFetch.js';
import { mountAuthDom } from './helpers/authDomFixture.js';
import { installUiMocks } from './helpers/uiMocks.js';
import { cleanupFbInitIntercepts, installFbInitEventTracking } from './helpers/fbInitIntercepts.js';
import {
  setupSignedInFirebase,
  firestoreGetRoute,
  firestorePatchRoute,
  SEED_UPDATE_TIME,
  SEED_UPDATE_MS,
  TEST_UID,
  storedBaselineRaw,
  storeBaseline,
} from './helpers/setupSignedInFirebase.js';
import { canonLink } from './helpers/canonicalItems.js';
import { installGlobalsStore } from './helpers/globalsStore.js';
import { authRecord } from './helpers/seedStoreRecords.js';

// Spec §3.1 / §4 / §9: the cloud baseline is the raw updateTime string
// (Known / Absent / Unknown), persisted in one storage write (stage 3b: lithium_sync; the v1 raw and
// millisecond keys are read only below migration level 3), and the "cloud unchanged" fast path
// compares nanoseconds.

const RAW_KEY = '_fb_cloud_update_time';
const MS_KEY = '_fb_cloud_sync_ts';
const CLOUD_TS = '2024-06-02T00:00:00.000000Z';
const CLOUD_MS = Date.parse('2024-06-02T00:00:00Z');
const PATCH_TS = '2024-06-03T00:00:00.000000Z';

// updateTime null omits the field. Canonical fields (canonLink items, grid 8): firebase.js
// lands through LithiumNormalize since stage 1 Task 5 (spec §4.6), so a reshaped value would
// be re-uploaded.
function cloudDoc(fb, items, updateTime = CLOUD_TS) {
  const doc = {
    fields: {
      items: fb._toFV(JSON.stringify(items)),
      engines: fb._toFV(JSON.stringify([])),
      selected_engine: fb._toFV('google'),
      clocks: fb._toFV(JSON.stringify([])),
      grid_columns: fb._toFV(8),
    },
  };
  if (updateTime !== null) doc.updateTime = updateTime;
  return doc;
}

function patchRecorder() {
  const patches = [];
  const route = firestorePatchRoute(async (url, options) => {
    patches.push(JSON.parse(options.body));
    return jsonResponse(200, { updateTime: PATCH_TS });
  });
  return { patches, route };
}

// Seed the migrated pre-1.0.5 state: a ms-only baseline migrates to an Unknown one (stage 3b,
// addendum A0-2: lithium_sync holds no ms).
async function seedMigrationState(fb, storage) {
  storeBaseline(storage, null);
  await fb._loadCloudBaseline();
}

afterEach(() => {
  vi.useRealTimers();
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
  delete globalThis.onSyncConflict;
  delete globalThis.LithiumStore;
  document.body.innerHTML = '';
});

describe('updateTime parsing', () => {
  it('parses whole seconds and 3/6/9 fractional digits into nanoseconds', () => {
    const fb = loadFirebaseModule();
    expect(fb._parseUpdateTimeNs('2024-06-02T00:00:00Z')).toBe(1717286400000000000n);
    expect(fb._parseUpdateTimeNs('2024-06-02T00:00:00.123Z')).toBe(1717286400123000000n);
    expect(fb._parseUpdateTimeNs('2024-06-02T00:00:00.123456Z')).toBe(1717286400123456000n);
    expect(fb._parseUpdateTimeNs('2024-06-02T00:00:00.123456789Z')).toBe(1717286400123456789n);
    expect(fb._parseUpdateTimeNs('2024-06-02T00:00:00.123456Z'))
      .toBe(fb._parseUpdateTimeNs('2024-06-02T00:00:00.123456000Z'));
  });

  it('rejects more than 9 digits, non-Z offsets, garbage and non-strings', () => {
    const fb = loadFirebaseModule();
    expect(fb._parseUpdateTimeNs('2024-06-02T00:00:00.1234567890Z')).toBeNull();
    expect(fb._parseUpdateTimeNs('2024-06-02T00:00:00.123+08:00')).toBeNull();
    expect(fb._parseUpdateTimeNs('garbage')).toBeNull();
    expect(fb._parseUpdateTimeNs(123)).toBeNull();
    expect(fb._parseUpdateTimeNs('2024-13-02T00:00:00Z')).toBeNull();
  });

  it('_updateTimeToMs agrees with _rfc3339ToMs for 0/3/6/9 fractional digits', () => {
    const fb = loadFirebaseModule();
    for (const raw of [
      '2024-06-02T00:00:00Z',
      '2024-06-02T00:00:00.123Z',
      '2024-06-02T00:00:00.123456Z',
      '2024-06-02T00:00:00.123456789Z',
    ]) {
      expect(fb._updateTimeToMs(raw)).toBe(fb._rfc3339ToMs(raw));
    }
    expect(fb._updateTimeToMs('garbage')).toBe(0);
  });

  it('_sameUpdateTime is false whenever a side cannot be parsed', () => {
    const fb = loadFirebaseModule();
    expect(fb._sameUpdateTime('bad', 'bad')).toBe(false);
    expect(fb._sameUpdateTime('2024-06-02T00:00:00.000000Z', '2024-06-02T00:00:00Z')).toBe(true);
    expect(fb._sameUpdateTime('2024-06-02T00:00:00.000001Z', '2024-06-02T00:00:00Z')).toBe(false);
  });
});

// Stage 2 Task 14: firebase.js reads the baseline only through the store's sync view
// (LithiumStore.readSyncView); the I1 load check lives in the store's mapping (ruling F9).
describe('baseline load through the store\'s sync view (I1 load check)', () => {
  const KNOWN_MS = Date.parse('2024-06-02T00:00:00Z');
  const cases = [
    ['absent, ms 0', 'absent', 0, { baseline: { kind: 'absent' }, lastCloudTs: 0 }],
    ['absent, no ms', 'absent', undefined, { baseline: { kind: 'absent' }, lastCloudTs: 0 }],
    ['absent, ms set', 'absent', 123, { baseline: { kind: 'unknown' }, lastCloudTs: 0 }],
    ['known', CLOUD_TS, KNOWN_MS, { baseline: { kind: 'known', raw: CLOUD_TS, ns: 1717286400000000000n }, lastCloudTs: KNOWN_MS }],
    // Raw and ms disagree (downgrade, or an old tab wrote only the ms key): Unknown.
    ['raw and ms disagree', CLOUD_TS, KNOWN_MS + 1, { baseline: { kind: 'unknown' }, lastCloudTs: 0 }],
    ['garbage raw', 'garbage', KNOWN_MS, { baseline: { kind: 'unknown' }, lastCloudTs: 0 }],
    // The pre-1.0.5 ms-only state is Unknown, its ms not shown (ruling F9).
    ['ms only (migration state)', undefined, KNOWN_MS, { baseline: { kind: 'unknown' }, lastCloudTs: 0 }],
    ['neither key', undefined, undefined, { baseline: { kind: 'unknown' }, lastCloudTs: 0 }],
  ];

  it.each(cases)('%s', async (_name, raw, ms, expected) => {
    const fb = loadFirebaseModule();
    const seed = {};
    if (raw !== undefined) seed[RAW_KEY] = raw;
    if (ms !== undefined) seed[MS_KEY] = ms;
    globalThis.chrome = createMockChromeStorage(seed);
    installGlobalsStore();

    await fb._loadCloudBaseline();

    expect(fb._getCloudBaseline()).toEqual(expected);
  });
});

describe('baseline adoption / _clearAuth storage writes (I1)', () => {
  // Stage 2 ruling F8: an adoption goes through LithiumStore.updateSync, which writes the baseline,
  // the baseline account and the synced cid in ONE set (stage 3b: the one record lithium_sync).
  it('an upload adopts its baseline, the account and the synced cid in one set', async () => {
    const fb = loadFirebaseModule();
    const { storage } = await setupSignedInFirebase(fb, { extraRoutes: [patchRecorder().route] });
    const setSpy = vi.spyOn(storage.storage.local, 'set');

    await fb.syncToCloud({ force: true });

    // The write before the PATCH (stage 3b A2-8) leaves the view as it was; the adoption is the second.
    const baselineSets = setSpy.mock.calls.map(([v]) => v).filter((v) => 'lithium_sync' in v);
    expect(baselineSets).toHaveLength(2);
    const adoption = baselineSets[1];
    expect(adoption.lithium_sync).toMatchObject({
      baseline: { kind: 'known', raw: PATCH_TS }, baseUid: TEST_UID, syncedCid: globalThis.LithiumStore.snapshot().cid,
    });
    for (const k of [RAW_KEY, MS_KEY, '_fb_sync_baseline_uid', 'lithium_sync_transit']) expect(adoption).not.toHaveProperty(k);
  });

  // Stage 2 Task 14 (spec §17 row 10): sign-out makes the stored baseline Unknown in one write
  // (stage 3b: lithium_sync's baseline, written with the signed-out auth record).
  it('_clearAuth marks the stored baseline Unknown in one sync view write', async () => {
    const fb = loadFirebaseModule();
    const { storage } = await setupSignedInFirebase(fb);
    const setSpy = vi.spyOn(storage.storage.local, 'set');
    const removeSpy = vi.spyOn(storage.storage.local, 'remove');

    await fb._clearAuth();

    expect(removeSpy.mock.calls.some(([keys]) => keys.includes('lithium_sync') || keys.includes(MS_KEY))).toBe(false);
    const baselineSets = setSpy.mock.calls.map(([v]) => v).filter((v) => 'lithium_sync' in v);
    expect(baselineSets).toHaveLength(1);
    expect(baselineSets[0].lithium_sync).toMatchObject({ baseline: { kind: 'unknown' }, baseUid: TEST_UID });
    expect(storedBaselineRaw(storage)).toBeUndefined();
    expect((await globalThis.LithiumStore.readSyncView()).view.baseline).toEqual({ kind: 'unknown' });
    expect(fb._getCloudBaseline()).toEqual({ baseline: { kind: 'unknown' }, lastCloudTs: 0 });
  });
});

describe('pull writes the baseline (I2)', () => {
  it('404 persists the Absent baseline', async () => {
    const fb = loadFirebaseModule();
    const { storage } = await setupSignedInFirebase(fb, {
      extraRoutes: [firestoreGetRoute(async () => jsonResponse(404, {}))],
    });

    expect(await fb.syncFromCloud()).toBe(false);

    expect(storedBaselineRaw(storage)).toBe('absent');
    expect(fb._getCloudBaseline()).toEqual({ baseline: { kind: 'absent' }, lastCloudTs: 0 });
  });

  it('an empty document (no fields) is Known with its raw updateTime', async () => {
    const fb = loadFirebaseModule();
    const { storage } = await setupSignedInFirebase(fb, {
      extraRoutes: [firestoreGetRoute(async () => jsonResponse(200, { updateTime: CLOUD_TS }))],
    });

    expect(await fb.syncFromCloud()).toBe(false);

    expect(storedBaselineRaw(storage)).toBe(CLOUD_TS);
    expect(fb._getCloudBaseline().baseline.kind).toBe('known');
  });

  it('a landed document records its raw updateTime', async () => {
    const fb = loadFirebaseModule();
    const raw = '2024-06-02T00:00:00.123456789Z';
    const { storage } = await setupSignedInFirebase(fb, {
      extraRoutes: [firestoreGetRoute(async () => jsonResponse(200, cloudDoc(fb, [canonLink('c')], raw)))],
    });

    expect(await fb.syncFromCloud()).toBe(true);

    expect(globalThis.items).toEqual([canonLink('c')]);
    expect(storedBaselineRaw(storage)).toBe(raw);
    expect(fb._getCloudBaseline()).toEqual({
      baseline: { kind: 'known', raw, ns: 1717286400123456789n },
      lastCloudTs: fb._updateTimeToMs(raw),
    });
  });
});

describe('§4 fast path', () => {
  it('skips when the GET time equals the Known baseline in nanoseconds (6 vs 9 digits)', async () => {
    const fb = loadFirebaseModule();
    await setupSignedInFirebase(fb, {
      baseline: '2024-06-02T00:00:00.000000Z',
      extraRoutes: [firestoreGetRoute(async () =>
        jsonResponse(200, cloudDoc(fb, [canonLink('c')], '2024-06-02T00:00:00.000000000Z')))],
    });
    const render = vi.fn();
    globalThis.render = render;

    expect(await fb.syncFromCloud()).toBe(true);

    expect(render).not.toHaveBeenCalled();
    expect(globalThis.items).toEqual([]);
  });

  it('does not skip when the GET time is older than the baseline (no more <=)', async () => {
    const fb = loadFirebaseModule();
    await setupSignedInFirebase(fb, {
      baseline: '2024-06-02T00:00:00.000000Z',
      extraRoutes: [firestoreGetRoute(async () =>
        jsonResponse(200, cloudDoc(fb, [canonLink('c')], '2024-06-01T00:00:00.000000Z')))],
    });
    const render = vi.fn();
    globalThis.render = render;

    expect(await fb.syncFromCloud()).toBe(true);

    expect(render).toHaveBeenCalledTimes(1);
    expect(globalThis.items).toEqual([canonLink('c')]);
  });
});

// Ruling F9 (stage 2): the store's sync view reads the pre-1.0.5 ms-only state as Unknown, so it
// no longer has a fast path of its own: the first pull compares (dirty) or lands (clean).
describe('§9 migration state (ms key only)', () => {
  it('loads as Unknown: a dirty different local is compared into a conflict, never skipped', async () => {
    const fb = loadFirebaseModule();
    const { storage } = await setupSignedInFirebase(fb, {
      baseline: null,
      extraRoutes: [firestoreGetRoute(async () => jsonResponse(200, cloudDoc(fb, [canonLink('cloud')])))],
    });
    globalThis.onSyncConflict = vi.fn();
    await seedMigrationState(fb, storage);
    expect(fb._getCloudBaseline()).toEqual({ baseline: { kind: 'unknown' }, lastCloudTs: 0 });
    globalThis.items = [{ id: 'local' }];

    expect(await fb.syncFromCloud()).toBe(false);

    expect(fb.fbGetSyncConflict()).not.toBeNull();
    expect(storedBaselineRaw(storage)).toBeUndefined();
    expect(globalThis.items).toEqual([{ id: 'local' }]);
  });

  it('uploads nothing before the first pull completes', async () => {
    vi.useFakeTimers();
    const fb = loadFirebaseModule();
    const getGate = deferred();
    const { patches, route } = patchRecorder();
    const { storage } = await setupSignedInFirebase(fb, {
      baseline: null,
      extraRoutes: [
        firestoreGetRoute(async () => {
          await getGate.promise;
          return jsonResponse(200, cloudDoc(fb, [canonLink('cloud')]));
        }),
        route,
      ],
    });
    await seedMigrationState(fb, storage);
    const fetchLog = [];
    const realFetch = globalThis.fetch;
    globalThis.fetch = (url, options = {}) => {
      if (url.includes('/documents/')) fetchLog.push(options.method || 'GET');
      return realFetch(url, options);
    };

    const pull = fb.syncFromCloud();
    await vi.advanceTimersByTimeAsync(0);
    globalThis.items = [{ id: 'edited' }];
    fb.scheduleSyncToCloud();
    await vi.advanceTimersByTimeAsync(2500);

    expect(patches).toHaveLength(0);
    expect(fetchLog[0]).toBe('GET');

    getGate.resolve();
    await pull;
  });
});

describe('error handling', () => {
  it('GET doc with missing updateTime throws firestore without landing or touching the baseline', async () => {
    const fb = loadFirebaseModule();
    const { storage } = await setupSignedInFirebase(fb, {
      extraRoutes: [firestoreGetRoute(async () => jsonResponse(200, cloudDoc(fb, [canonLink('c')], null)))],
    });

    await expect(fb.syncFromCloud()).rejects.toMatchObject({ code: 'firestore' });

    expect(globalThis.items).toEqual([]);
    expect(storedBaselineRaw(storage)).toBe(SEED_UPDATE_TIME);
    expect(fb._getCloudBaseline().baseline.raw).toBe(SEED_UPDATE_TIME);
  });

  it('an empty document with an unparsable updateTime also throws firestore', async () => {
    const fb = loadFirebaseModule();
    const { storage } = await setupSignedInFirebase(fb, {
      extraRoutes: [firestoreGetRoute(async () => jsonResponse(200, { updateTime: 'garbage' }))],
    });

    await expect(fb.syncFromCloud()).rejects.toMatchObject({ code: 'firestore' });

    expect(storedBaselineRaw(storage)).toBe(SEED_UPDATE_TIME);
  });

  it('storage write throws mid-landing: neither the persisted nor the in-memory baseline advances', async () => {
    const fb = loadFirebaseModule();
    const cloudItems = [canonLink('same')];
    const { storage } = await setupSignedInFirebase(fb, {
      extraRoutes: [firestoreGetRoute(async () => jsonResponse(200, cloudDoc(fb, cloudItems)))],
    });
    // Dirty but equal to the cloud: the landing would mark it clean.
    globalThis.items = [canonLink('same')];
    globalThis.mainGridColumns = 8;
    const syncedBefore = storage._data.lithium_sync.syncedCid;
    const realSet = storage.storage.local.set;
    let failNext = true;
    storage.storage.local.set = async (values) => {
      if (failNext && 'lithium_sync' in values) {
        failNext = false;
        throw new Error('QUOTA_BYTES exceeded');
      }
      return realSet(values);
    };

    // The landing's one set (data and sync view) failed: nothing written (stage 2 Task 11).
    await expect(fb.syncFromCloud()).rejects.toMatchObject({ code: 'storage-unavailable' });

    expect(storage._data.lithium_sync.syncedCid).toBe(syncedBefore);
    expect(fb._isDirty()).toBe(true);
    expect(storedBaselineRaw(storage)).toBe(SEED_UPDATE_TIME);
    expect(fb._getCloudBaseline()).toEqual({
      baseline: { kind: 'known', raw: SEED_UPDATE_TIME, ns: fb._parseUpdateTimeNs(SEED_UPDATE_TIME) },
      lastCloudTs: SEED_UPDATE_MS,
    });

    // The next action must not treat the unpersisted cloud time as the
    // baseline: the same GET is not "unchanged", it is compared and landed.
    const render = vi.fn();
    globalThis.render = render;
    expect(await fb.syncFromCloud()).toBe(true);
    expect(render).toHaveBeenCalledTimes(1);
    expect(fb._isDirty()).toBe(false);
    expect(fb._getCloudBaseline().baseline.raw).toBe(CLOUD_TS);
  });
});

describe('session reset', () => {
  it('_resetSession sets the in-memory baseline to Unknown and keeps the persisted one', async () => {
    const fb = loadFirebaseModule();
    const { storage } = await setupSignedInFirebase(fb);
    expect(fb._getCloudBaseline().baseline.kind).toBe('known');

    fb._resetSession();

    expect(fb._getCloudBaseline()).toEqual({ baseline: { kind: 'unknown' }, lastCloudTs: 0 });
    expect(storedBaselineRaw(storage)).toBe(SEED_UPDATE_TIME);
  });

  it('a session reset during an upload\'s baseline adoption keeps the new session baseline Unknown', async () => {
    const fb = loadFirebaseModule();
    const { storage } = await setupSignedInFirebase(fb, { extraRoutes: [patchRecorder().route] });
    const realSet = storage.storage.local.set;
    const reached = deferred();
    const gate = deferred();
    storage.storage.local.set = async (values) => {
      if ('lithium_sync' in values) {
        reached.resolve();
        await gate.promise;
      }
      return realSet(values);
    };

    const upload = fb.syncToCloud({ force: true });
    await reached.promise;
    fb._resetSession();
    gate.resolve();
    await upload;

    expect(fb._getCloudBaseline()).toEqual({ baseline: { kind: 'unknown' }, lastCloudTs: 0 });
  });
});

describe('fbInit', () => {
  afterEach(() => {
    cleanupFbInitIntercepts();
  });

  // Stage 3b A4-5 O1: the time of this account's baseline only (signed in as its baseline account).
  it('seeds the displayed sync time from a persisted Known baseline', async () => {
    installUiMocks();
    const fb = loadFirebaseModule();
    mountAuthDom();
    installFbInitEventTracking();
    globalThis.chrome = createMockChromeStorage({
      [RAW_KEY]: CLOUD_TS, [MS_KEY]: CLOUD_MS, _fb_sync_baseline_uid: 'test-uid', lithium_auth: authRecord(),
    });
    installGlobalsStore();
    globalThis._updateSyncUI = vi.fn();
    globalThis._bindSyncActionButtons = vi.fn();
    globalThis.fbIsSignedIn = vi.fn(() => false);
    globalThis.fbIsEmailVerified = vi.fn(() => false);
    window.showSigninNotice = vi.fn();

    await fb.fbInit();

    expect(fb._getCloudBaseline().baseline.raw).toBe(CLOUD_TS);
    // The successful read shows this account's baseline time (_showAdoptedSyncTime ->
    // _updateSyncUI(ts), which keeps it as the displayed time; mocked here).
    expect(globalThis._updateSyncUI).toHaveBeenCalledWith(CLOUD_MS);
  });
});
