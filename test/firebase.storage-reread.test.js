import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { loadFirebaseModule } from './helpers/loadFirebaseModule.js';
import { jsonResponse, deferred } from './helpers/mockFetch.js';
import {
  setupSignedInFirebase,
  firestoreGetRoute,
  firestorePatchRoute,
  preconditionOf,
  SEED_UPDATE_TIME,
  SEED_UPDATE_MS,
  storedBaselineRaw,
  storeBaseline,
  patchStoredSync,
} from './helpers/setupSignedInFirebase.js';
import { authRecord } from './helpers/seedStoreRecords.js';

// Tabs of the same device share storage, and the dequeue guard checks things in a fixed order: an
// upload body re-reads storage before any request and decides by the re-read decision table; every task
// checks storage-unavailable and a cleared auth key before landing or writing.

const RAW_KEY = '_fb_cloud_update_time';
const MS_KEY = '_fb_cloud_sync_ts';
const CLOUD_TS = '2024-06-02T00:00:00.000000Z';
const OTHER_TAB_TS = '2024-05-01T00:00:00.000000Z';
const OTHER_TAB_MS = Date.parse('2024-05-01T00:00:00Z');
const PATCH_TS = '2024-06-03T00:00:00.000000Z';

function cloudDoc(fb, items, { updateTime = CLOUD_TS, clocks = true } = {}) {
  const fields = {
    items: fb._toFV(JSON.stringify(items)),
    engines: fb._toFV(JSON.stringify([])),
    selected_engine: fb._toFV('google'),
    grid_columns: fb._toFV(4),
  };
  if (clocks) fields.clocks = fb._toFV(JSON.stringify([]));
  return { updateTime, fields };
}

function recordingRoutes({ get = async () => jsonResponse(404, {}), patch = okPatch } = {}) {
  const log = [];
  const patches = [];
  const routes = [
    firestoreGetRoute(() => { log.push('GET'); return get(); }),
    firestorePatchRoute((url, options) => {
      log.push('PATCH');
      patches.push({ url, body: JSON.parse(options.body) });
      return patch(url, options);
    }),
  ];
  return { log, patches, routes };
}

const okPatch = async () => jsonResponse(200, { updateTime: PATCH_TS });
const getDoc = (doc) => async () => jsonResponse(200, doc);
const preconditionFailed = async () =>
  jsonResponse(400, { error: { status: 'FAILED_PRECONDITION', message: 'FAILED_PRECONDITION' } });

async function flush() {
  for (let i = 0; i < 20; i += 1) await vi.advanceTimersByTimeAsync(0);
}

// Local state with one unsynced edit, without arming the debounce timer.
async function seedDirty(fb, storage, items = [{ id: 'local' }]) {
  // Different globals are a new cid against the synced one.
  globalThis.items = items;
}

// Another tab signed out: one updateAuth wrote the signed-out lithium_auth and set the baseline
// Unknown (in lithium_sync, the account and synced cid kept).
function otherTabSignedOut(storage) {
  storage._data.lithium_auth = authRecord({ signedOut: true, sessionId: 'other-page-session' });
  patchStoredSync(storage, { baseline: { kind: 'unknown' } });
}

function breakStorageReads(storage) {
  storage.storage.local.get = async () => { throw new Error('storage read failed'); };
}

// A pending conflict from a forced pull over a dirty, different local state.
async function makeConflict(fb, storage, routesGet) {
  await seedDirty(fb, storage);
  routesGet.current = getDoc(cloudDoc(fb, [{ id: 'cloud' }]));
  await fb.syncFromCloud({ mode: 'forced' });
  expect(fb.fbGetSyncConflict()).not.toBeNull();
}

function signInRoute(localId) {
  return {
    match: (url) => url.includes('accounts:signInWithPassword'),
    respond: async () => jsonResponse(200, {
      idToken: `h.${btoa(JSON.stringify({ email_verified: true }))}.s`,
      expiresIn: '3600',
      refreshToken: 'other-refresh',
      localId,
    }),
  };
}

beforeEach(() => {
  vi.useFakeTimers();
});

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
  delete globalThis.showToast;
  delete globalThis.LithiumStore;
  document.body.innerHTML = '';
});

// A read-only LithiumStore (the firewall signal is status().readOnly).
const READ_ONLY_STORE = {
  status: () => ({ load: 'read-failed', readOnly: true, readOnlyReason: 'read-failed', quarantined: false }),
};

describe('_decideUploadStorage: the re-read decision table', () => {
  const fb = loadFirebaseModule();
  const KNOWN = fb._knownBaseline(SEED_UPDATE_TIME);
  const KNOWN_SAME_9 = fb._knownBaseline('2024-01-01T00:00:00.000000000Z');
  const KNOWN_OTHER = fb._knownBaseline(OTHER_TAB_TS);
  const ABSENT = { kind: 'absent' };
  const UNKNOWN = { kind: 'unknown' };
  const read = (over = {}) => ({
    ok: true, authCleared: false, baselinePresent: true, stored: KNOWN, ...over,
  });
  const MISSING = read({ baselinePresent: false, stored: UNKNOWN });
  // The re-read goes through the store's sync view, which reads keys that are present but invalid
  // (failed consistency check, ms-only state) as
  // Unknown — so _readSyncStorage reports them exactly like missing keys (baselinePresent false).
  // The "invalid stored" rows keep their place; their expectation becomes baseline-cleared (the
  // conservative stop) instead of recovery-pull. test/firebase.update-sync.test.js runs this
  // table through the real read.
  const INVALID = read({ baselinePresent: false, stored: UNKNOWN });

  // [row, read, mem, expected, expected with exemptValueDiff]
  const rows = [
    ['unreadable', { ok: false }, KNOWN, 'storage-unavailable', 'storage-unavailable'],
    ['unreadable', { ok: false }, ABSENT, 'storage-unavailable', 'storage-unavailable'],
    ['unreadable', { ok: false }, UNKNOWN, 'storage-unavailable', 'storage-unavailable'],
    ['auth cleared', read({ authCleared: true }), KNOWN, 'baseline-cleared', 'baseline-cleared'],
    ['auth cleared', read({ authCleared: true }), ABSENT, 'baseline-cleared', 'baseline-cleared'],
    ['auth cleared', read({ authCleared: true }), UNKNOWN, 'baseline-cleared', 'baseline-cleared'],
    ['keys missing', MISSING, KNOWN, 'baseline-cleared', 'baseline-cleared'],
    ['keys missing', MISSING, ABSENT, 'baseline-cleared', 'baseline-cleared'],
    // With exemptValueDiff, an Unknown memory proceeds (the caller pulls).
    ['keys missing', MISSING, UNKNOWN, 'baseline-pull', 'proceed'],
    ['valid stored', read(), UNKNOWN, 'baseline-pull', 'proceed'],
    ['invalid stored', INVALID, UNKNOWN, 'baseline-pull', 'proceed'],
    // A differing stored value proceeds; the upload's in-lock re-read right before its payload judges whether
    // to adopt it.
    ['differs', read({ stored: KNOWN_OTHER }), KNOWN, 'proceed', 'proceed'],
    ['absent vs known', read({ stored: ABSENT }), KNOWN, 'proceed', 'proceed'],
    ['known vs absent', read(), ABSENT, 'proceed', 'proceed'],
    ['invalid stored', INVALID, KNOWN, 'baseline-cleared', 'baseline-cleared'],
    ['invalid stored', INVALID, ABSENT, 'baseline-cleared', 'baseline-cleared'],
    ['same', read(), KNOWN, 'proceed', 'proceed'],
    ['same instant, other digits', read({ stored: KNOWN_SAME_9 }), KNOWN, 'proceed', 'proceed'],
    ['same absent', read({ stored: ABSENT }), ABSENT, 'proceed', 'proceed'],
  ];

  it.each(rows)('row %s (mem %#)', (_row, r, mem, expected, exempt) => {
    expect(fb._decideUploadStorage(r, mem)).toBe(expected);
    expect(fb._decideUploadStorage(r, mem, { exemptValueDiff: true })).toBe(exempt);
  });

  it('order: unreadable beats a cleared auth key, which beats every baseline row', () => {
    expect(fb._decideUploadStorage({ ok: false, authCleared: true }, KNOWN)).toBe('storage-unavailable');
    for (const mem of [KNOWN, ABSENT, UNKNOWN]) {
      expect(fb._decideUploadStorage(read({ authCleared: true, stored: KNOWN_OTHER }), mem))
        .toBe('baseline-cleared');
      expect(fb._decideUploadStorage(
        read({ authCleared: true, baselinePresent: false, stored: UNKNOWN }), mem,
      )).toBe('baseline-cleared');
    }
  });
});

describe('re-read in the upload body', () => {
  it('a storage read that throws → auto upload makes no request, storage-unavailable', async () => {
    const fb = loadFirebaseModule();
    const fetchSpy = vi.fn();
    const { routes, log } = recordingRoutes();
    const { storage } = await setupSignedInFirebase(fb, { extraRoutes: routes });
    await seedDirty(fb, storage);
    const inner = globalThis.fetch;
    globalThis.fetch = (...args) => { fetchSpy(...args); return inner(...args); };
    breakStorageReads(storage);

    await expect(fb.syncToCloud())
      .resolves.toEqual({ ok: true, skipped: true, reason: 'storage-unavailable' });
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(log).toEqual([]);
  });

  it('another tab signed out (auth keys gone, baseline flagged invalid, memory Known) → baseline-cleared, no request, baseline stays Unknown', async () => {
    const fb = loadFirebaseModule();
    const fetchSpy = vi.fn();
    const { routes } = recordingRoutes();
    const { storage } = await setupSignedInFirebase(fb, { extraRoutes: routes });
    await seedDirty(fb, storage);
    const inner = globalThis.fetch;
    globalThis.fetch = (...args) => { fetchSpy(...args); return inner(...args); };
    otherTabSignedOut(storage);

    await expect(fb.syncToCloud())
      .resolves.toEqual({ ok: true, skipped: true, reason: 'baseline-cleared' });
    await flush();
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(storage._data.lithium_sync.baseline).toEqual({ kind: 'unknown' });
    expect((await globalThis.LithiumStore.readSyncView()).view.baseline).toEqual({ kind: 'unknown' });
  });

  it('only the baseline keys gone, memory Known → baseline-cleared without a GET', async () => {
    const fb = loadFirebaseModule();
    const { routes, log } = recordingRoutes();
    const { storage } = await setupSignedInFirebase(fb, { extraRoutes: routes });
    await seedDirty(fb, storage);
    storeBaseline(storage, null);

    await expect(fb.syncToCloud())
      .resolves.toEqual({ ok: true, skipped: true, reason: 'baseline-cleared' });
    expect(log).toEqual([]);
    expect(storedBaselineRaw(storage)).toBeUndefined();
  });

  it('baseline keys missing, memory Unknown → baseline pull (one GET)', async () => {
    const fb = loadFirebaseModule();
    const { routes, log, patches } = recordingRoutes();
    const { storage } = await setupSignedInFirebase(fb, { extraRoutes: routes, baseline: null });
    await seedDirty(fb, storage);

    await expect(fb.syncToCloud()).resolves.toMatchObject({ ok: true, skipped: false });
    expect(log).toEqual(['GET', 'PATCH']);
    expect(preconditionOf(patches[0].url)).toEqual({ exists: 'false' });
  });

  it('a failed startup pull leaves the baseline Unknown; the next auto upload pulls before any PATCH', async () => {
    const fb = loadFirebaseModule();
    let getCalls = 0;
    const { routes, log } = recordingRoutes({
      get: async () => {
        getCalls += 1;
        return getCalls === 1 ? jsonResponse(503, { error: { status: 'UNAVAILABLE' } }) : jsonResponse(404, {});
      },
    });
    const { storage } = await setupSignedInFirebase(fb, { extraRoutes: routes, baseline: null });
    await expect(fb.syncFromCloud()).rejects.toBeTruthy();
    expect(fb._getCloudBaseline().baseline).toEqual({ kind: 'unknown' });

    await seedDirty(fb, storage);
    await expect(fb.syncToCloud()).resolves.toMatchObject({ ok: true, skipped: false });
    expect(log).toEqual(['GET', 'GET', 'PATCH']);
  });

  // The other tab's baseline is adopted on the in-lock re-read (no GET first); its
  // rejection takes the one recovery GET, and the retry against the GET raw string failing too is
  // retry-exhausted.
  it('another tab wrote a new baseline → the PATCH goes against it; on rejection one recovery GET, then the GET raw string; a second failure is retry-exhausted', async () => {
    const fb = loadFirebaseModule();
    // The cloud has the local content but no clocks field: it lands, and the
    // skipped field re-dirties the state so the upload goes on to PATCH.
    const { routes, log, patches } = recordingRoutes({
      get: getDoc(cloudDoc(fb, [{ id: 'local' }], { clocks: false })),
      patch: preconditionFailed,
    });
    const { storage } = await setupSignedInFirebase(fb, { extraRoutes: routes });
    await seedDirty(fb, storage);
    storeBaseline(storage, OTHER_TAB_TS);

    await expect(fb.syncToCloud())
      .resolves.toEqual({ ok: true, skipped: true, reason: 'retry-exhausted' });
    expect(log).toEqual(['PATCH', 'GET', 'PATCH']);
    expect(preconditionOf(patches[0].url)).toEqual({ updateTime: OTHER_TAB_TS });
    expect(preconditionOf(patches[1].url)).toEqual({ updateTime: CLOUD_TS });
    expect(fb._isDirty()).toBe(true);
  });

  it('a session switch while the re-read is pending sends no PATCH (memory Absent)', async () => {
    const fb = loadFirebaseModule();
    const { routes, log } = recordingRoutes();
    const { storage } = await setupSignedInFirebase(fb, {
      extraRoutes: [...routes, signInRoute('other-uid')],
      baseline: 'absent',
    });
    await seedDirty(fb, storage);
    // Hold the second sync re-read (the upload body's, after the dequeue one).
    const gate = deferred();
    const realGet = storage.storage.local.get;
    let syncReads = 0;
    storage.storage.local.get = async (keys) => {
      if (Array.isArray(keys) && keys.includes('lithium_auth') && keys.includes('lithium_sync')) {
        syncReads += 1;
        if (syncReads === 2) await gate.promise;
      }
      return realGet(keys);
    };

    const upload = fb.syncToCloud();
    await flush();
    expect(syncReads).toBe(2);
    await fb._clearAuth();
    await fb.fbSignIn('other@example.com', 'pw');
    gate.resolve();

    await expect(upload).resolves.toEqual({ ok: true, skipped: true, reason: 'session-changed' });
    expect(log.filter((x) => x === 'PATCH')).toHaveLength(0);
  });
});

// The table's "differing stored baseline" rows end to end: a differing stored baseline does not
// pre-empt the upload with a recovery pull; the upload's in-lock re-read adopts it (the adoption rule:
// no pending of this session, no hold or quarantine, a valid baseline, the synced record or a
// descendant of it) or, when the rule
// does not hold, sends the upload to its recovery pull.
describe('differing stored baseline end to end', () => {
  it('an invalid stored sync record with a Known memory stops as baseline-cleared, with no request', async () => {
    const fb = loadFirebaseModule();
    const { routes, log } = recordingRoutes();
    const { storage } = await setupSignedInFirebase(fb, { extraRoutes: routes });
    await seedDirty(fb, storage);
    storage._data.lithium_sync = { schema: 1, junk: true };

    await expect(fb.syncToCloud()).resolves.toEqual({ ok: true, skipped: true, reason: 'baseline-cleared' });
    expect(log).toEqual([]);
  });

  it('a refused adoption\'s recovery pull finding the local content adopts it silently: up-to-date', async () => {
    const fb = loadFirebaseModule();
    // Canonical content on both sides (grid 8, a full link), so the landing needs no resync.
    const local = [{ id: 'local', type: 'link', name: '', size: '1x1' }];
    const doc = cloudDoc(fb, local);
    doc.fields.grid_columns = fb._toFV(8);
    const { routes, log } = recordingRoutes({ get: getDoc(doc) });
    const { storage } = await setupSignedInFirebase(fb, { extraRoutes: routes, gridColumns: 8 });
    await seedDirty(fb, storage, local);
    // Another page's write the adoption rule does not take (a recorded hold). A pending of this session
    // stops the upload at its dequeue guard (conflict-pending: no page uploads while one is stored), so
    // it never reaches the adoption and its recovery pull; the hold refuses the adoption the same way.
    patchStoredSync(storage, { baseline: { kind: 'known', raw: OTHER_TAB_TS }, hold: { stage4: true } });

    await expect(fb.syncToCloud()).resolves.toEqual({ ok: true, skipped: true, reason: 'up-to-date' });
    expect(log).toEqual(['GET']);
    expect(fb._isDirty()).toBe(false);
    expect(fb.fbGetSyncConflict()).toBeNull();
    expect(storedBaselineRaw(storage)).toBe(CLOUD_TS);
  });

  it('memory Absent with a stored Known: the stored baseline is adopted and PATCHes against it', async () => {
    const fb = loadFirebaseModule();
    const { routes, log, patches } = recordingRoutes();
    const { storage } = await setupSignedInFirebase(fb, { extraRoutes: routes, baseline: 'absent' });
    await seedDirty(fb, storage);
    storeBaseline(storage, OTHER_TAB_TS);
    expect(fb._getCloudBaseline().baseline.kind).toBe('absent');

    await expect(fb.syncToCloud()).resolves.toMatchObject({ ok: true, skipped: false });
    expect(log).toEqual(['PATCH']);
    expect(preconditionOf(patches[0].url)).toEqual({ updateTime: OTHER_TAB_TS });
  });
});

describe('storage check before a pull lands', () => {
  it('another page\'s sign-out during the GET → syncFromCloud false, nothing rendered or written', async () => {
    const fb = loadFirebaseModule();
    const gate = deferred();
    const { routes } = recordingRoutes({ get: () => gate.promise });
    const { storage } = await setupSignedInFirebase(fb, { extraRoutes: routes });
    globalThis.render = vi.fn();

    const pull = fb.syncFromCloud({ mode: 'forced' });
    await flush();
    storage._data.lithium_auth = authRecord({ signedOut: true, sessionId: 'other-page-session' });
    gate.resolve(jsonResponse(200, cloudDoc(fb, [{ id: 'cloud' }])));

    await expect(pull).resolves.toBe(false);
    expect(globalThis.render).not.toHaveBeenCalled();
    expect(storedBaselineRaw(storage)).toBe(SEED_UPDATE_TIME);
    expect(storage._data.startpage_items).toBeUndefined();
  });

  it('choose-cloud blocked by another page\'s sign-out → {ok:false, code:baseline-cleared}, no import queued', async () => {
    const fb = loadFirebaseModule();
    const routesGet = { current: async () => jsonResponse(404, {}) };
    const { routes, log } = recordingRoutes({ get: () => routesGet.current() });
    const { storage } = await setupSignedInFirebase(fb, { extraRoutes: routes });
    await makeConflict(fb, storage, routesGet);
    routesGet.current = async () => jsonResponse(404, {});
    storage._data.lithium_auth = authRecord({ signedOut: true, sessionId: 'other-page-session' });

    await expect(fb.fbResolveSyncConflict('cloud'))
      .resolves.toEqual({ ok: false, code: 'baseline-cleared' });
    await vi.advanceTimersByTimeAsync(5000);
    await flush();
    expect(log).toEqual(['GET']);
    expect(log.filter((x) => x === 'PATCH')).toHaveLength(0);
  });
});

describe('dequeue guard order and matrix', () => {
  it('a pending conflict with unreadable storage → the auto upload gets storage-unavailable (the storage check comes before the pending-conflict check)', async () => {
    const fb = loadFirebaseModule();
    const routesGet = { current: async () => jsonResponse(404, {}) };
    const { routes } = recordingRoutes({ get: () => routesGet.current() });
    const { storage } = await setupSignedInFirebase(fb, { extraRoutes: routes });
    await makeConflict(fb, storage, routesGet);
    breakStorageReads(storage);

    await expect(fb.syncToCloud())
      .resolves.toEqual({ ok: true, skipped: true, reason: 'storage-unavailable' });
  });

  describe('auto upload', () => {
    it('pending conflict → conflict-pending', async () => {
      const fb = loadFirebaseModule();
      const routesGet = { current: async () => jsonResponse(404, {}) };
      const { routes, log } = recordingRoutes({ get: () => routesGet.current() });
      const { storage } = await setupSignedInFirebase(fb, { extraRoutes: routes });
      await makeConflict(fb, storage, routesGet);

      await expect(fb.syncToCloud())
        .resolves.toEqual({ ok: true, skipped: true, reason: 'conflict-pending' });
      expect(log).toEqual(['GET']);
    });

    it('account switch pending → switch-pending', async () => {
      const fb = loadFirebaseModule();
      const { routes, log } = recordingRoutes();
      const { storage } = await setupSignedInFirebase(fb, { extraRoutes: routes });
      patchStoredSync(storage, { baseUid: 'previous-uid' });
      await fb._loadCloudBaseline();
      await seedDirty(fb, storage);

      await expect(fb.syncToCloud())
        .resolves.toEqual({ ok: true, skipped: true, reason: 'switch-pending' });
      expect(log).toEqual([]);
    });

    it('clean → clean', async () => {
      const fb = loadFirebaseModule();
      const { routes, log } = recordingRoutes();
      await setupSignedInFirebase(fb, { extraRoutes: routes });

      await expect(fb.syncToCloud()).resolves.toEqual({ ok: true, skipped: true, reason: 'clean' });
      expect(log).toEqual([]);
    });

    it('storage firewall → storage-read-only', async () => {
      const fb = loadFirebaseModule();
      const { routes, log } = recordingRoutes();
      const { storage } = await setupSignedInFirebase(fb, { extraRoutes: routes });
      await seedDirty(fb, storage);
      globalThis.LithiumStore = READ_ONLY_STORE;

      await expect(fb.syncToCloud())
        .resolves.toEqual({ ok: true, skipped: true, reason: 'storage-read-only' });
      expect(log).toEqual([]);
    });
  });

  describe('manual upload', () => {
    it('account switch pending → uploads anyway', async () => {
      const fb = loadFirebaseModule();
      const { routes, log } = recordingRoutes();
      const { storage } = await setupSignedInFirebase(fb, { extraRoutes: routes });
      patchStoredSync(storage, { baseUid: 'previous-uid' });
      await fb._loadCloudBaseline();
      await seedDirty(fb, storage);

      await expect(fb.syncToCloud({ force: true })).resolves.toMatchObject({ ok: true, skipped: false });
      expect(log).toEqual(['PATCH']);
    });

    it('storage firewall → storage-read-only', async () => {
      const fb = loadFirebaseModule();
      const { routes, log } = recordingRoutes();
      const { storage } = await setupSignedInFirebase(fb, { extraRoutes: routes });
      await seedDirty(fb, storage);
      globalThis.LithiumStore = READ_ONLY_STORE;

      await expect(fb.syncToCloud({ force: true }))
        .resolves.toEqual({ ok: true, skipped: true, reason: 'storage-read-only' });
      expect(log).toEqual([]);
    });
  });

  it('a pull that ends in a conflict skips the auto upload queued behind it', async () => {
    const fb = loadFirebaseModule();
    const gate = deferred();
    const { routes, log } = recordingRoutes({ get: () => gate.promise });
    const { storage } = await setupSignedInFirebase(fb, { extraRoutes: routes });
    await seedDirty(fb, storage);

    const pull = fb.syncFromCloud({ mode: 'forced' });
    const upload = fb.syncToCloud();
    await flush();
    gate.resolve(jsonResponse(200, cloudDoc(fb, [{ id: 'cloud' }])));

    await expect(pull).resolves.toBe(false);
    await expect(upload).resolves.toEqual({ ok: true, skipped: true, reason: 'conflict-pending' });
    expect(log).toEqual(['GET']);
  });
});

describe('_runPullTask', () => {
  async function pullWith(makeGet, { dirty = false } = {}) {
    const fb = loadFirebaseModule();
    const { routes } = recordingRoutes({ get: makeGet(fb) });
    const { storage } = await setupSignedInFirebase(fb, { extraRoutes: routes });
    if (dirty) await seedDirty(fb, storage);
    return fb;
  }

  const cases = [
    ['applied', (fb) => getDoc(cloudDoc(fb, [{ id: 'cloud' }])), {}, { applied: true, outcome: 'applied' }, true],
    ['unchanged', (fb) => getDoc(cloudDoc(fb, [{ id: 'cloud' }], { updateTime: SEED_UPDATE_TIME })),
      { mode: 'auto' }, { applied: true, outcome: 'unchanged' }, true],
    ['cloud-empty (404)', () => async () => jsonResponse(404, {}), {},
      { applied: false, outcome: 'cloud-empty', cloud: 'not-found' }, false],
    ['cloud-empty (empty document)', () => async () => jsonResponse(200, { updateTime: CLOUD_TS }), {},
      { applied: false, outcome: 'cloud-empty', cloud: 'empty' }, false],
    ['conflict', (fb) => getDoc(cloudDoc(fb, [{ id: 'cloud' }])), { dirty: true },
      { applied: false, outcome: 'conflict' }, false],
  ];

  it.each(cases)('%s', async (_name, makeGet, opts, expected) => {
    const fb = await pullWith(makeGet, opts);
    await expect(fb._runPullTask({ mode: opts.mode || 'forced' })).resolves.toEqual(expected);
  });

  it.each(cases)('syncFromCloud maps %s to its applied flag', async (_name, makeGet, opts, _expected, applied) => {
    const fb = await pullWith(makeGet, opts);
    await expect(fb.syncFromCloud({ mode: opts.mode || 'forced' })).resolves.toBe(applied);
  });

  it('session-changed: a sign-out during the GET', async () => {
    const fb = loadFirebaseModule();
    const gate = deferred();
    const { routes } = recordingRoutes({ get: () => gate.promise });
    await setupSignedInFirebase(fb, { extraRoutes: routes });

    const pull = fb._runPullTask({ mode: 'forced' });
    await flush();
    await fb._clearAuth();
    gate.resolve(jsonResponse(200, cloudDoc(fb, [{ id: 'cloud' }])));
    await expect(pull).resolves.toEqual({ applied: false, outcome: 'session-changed' });
  });

  it('syncFromCloud resolves false on session-changed', async () => {
    const fb = loadFirebaseModule();
    const gate = deferred();
    const { routes } = recordingRoutes({ get: () => gate.promise });
    await setupSignedInFirebase(fb, { extraRoutes: routes });

    const pull = fb.syncFromCloud({ mode: 'forced' });
    await flush();
    await fb._clearAuth();
    gate.resolve(jsonResponse(200, cloudDoc(fb, [{ id: 'cloud' }])));
    await expect(pull).resolves.toBe(false);
  });
});
