import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createMockChromeStorage } from './helpers/mockChromeStorage.js';
import { loadStoreModule, unloadStoreModule } from './helpers/loadStoreModule.js';
import { bootV2, record, atLevel, defaults, link } from './helpers/storeV2.js';
import { authRecord } from './helpers/seedStoreRecords.js';
import { loadFirebaseModule } from './helpers/loadFirebaseModule.js';
import { jsonResponse } from './helpers/mockFetch.js';
import { setupSignedInFirebase, firestoreGetRoute, firestorePatchRoute } from './helpers/setupSignedInFirebase.js';
import { bootRealStore } from './helpers/firebaseRealStore.js';
import { granted } from './helpers/syncLockWrites.js';

// Stage 3a Task 3 (D8, spec §10.3; addendum A3-1, A3-1b, D row 13): replace, updateSync and
// resetToDefaults compare the caller's sessionId with the lithium_auth read in the data lock; a
// mismatch is session-changed with zero writes. A missing or unusable lithium_auth reads as null.
// commit takes no sessionId (data writes do not depend on the session).

const RAW = '2024-06-01T00:00:00.123456Z';
const RAW_MS = Date.parse('2024-06-01T00:00:00Z') + 123;

let h;

beforeEach(() => {
  loadStoreModule({ storage: createMockChromeStorage().storage });
  localStorage.clear();
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  unloadStoreModule();
  localStorage.clear();
  vi.restoreAllMocks();
});

async function loaded(initial = {}) {
  h = bootV2(atLevel({ lithium_data: record(), ...initial }));
  await h.store.load();
  h.setSpy.mockClear();
  h.removeSpy.mockClear();
  h.events.length = 0;
  return h.store;
}

const signedIn = (sessionId = 's1', uid = 'u1') => ({ lithium_auth: authRecord({ sessionId, uid }) });
const cloudFields = () => ({ ...defaults(), items: [link({ id: 'k1', name: 'Cloud' })] });
const adopt = (view) => ({ ...view, baseline: { kind: 'known', raw: RAW }, baseUid: 'u1' });
const VIEW = { baseline: { kind: 'known', raw: RAW }, baseUid: 'u0', syncedCid: 'c2', pending: null, hold: null, inflight: null };
const viewKeys = { lithium_sync: { schema: 1, inc: 'si', seq: 1, ...VIEW, writer: 'p' } };

describe('replace: sessionId CAS (A3-1)', () => {
  it('replace with a stale sessionId is session-changed with zero writes', async () => {
    const store = await loaded(signedIn('s2'));
    const sync = vi.fn(adopt);
    expect(await granted(store).replace(cloudFields(), { expectedCid: 'c3', sync, sessionId: 's1' })).toEqual({ status: 'session-changed' });
    expect(sync).not.toHaveBeenCalled();
    expect(h.writes()).toBe(0);
    expect(h.events).toEqual([]);
  });

  it('replace with the stored sessionId writes as before', async () => {
    const store = await loaded(signedIn('s1'));
    const r = await granted(store).replace(cloudFields(), { expectedCid: 'c3', sync: adopt, sessionId: 's1' });
    expect(r.status).toBe('ok');
    expect(h.cs._data.lithium_data.fields.items[0].name).toBe('Cloud');
  });

  it('the session is judged after the record and before the cid', async () => {
    let store = await loaded({ ...signedIn('s2'), lithium_data: record({ schema: 2 }) });
    // A read-only page refuses before the lock; an invalid record read in the lock is aborted
    // before the session (A3-1 order: recordProblem, session, expectedCid).
    expect((await granted(store).replace(cloudFields(), { expectedCid: 'c3', sync: adopt, sessionId: 's1' })).status).toBe('read-only');
    unloadStoreModule();
    loadStoreModule({ storage: createMockChromeStorage().storage });
    store = await loaded(signedIn('s2'));
    expect(await granted(store).replace(cloudFields(), { expectedCid: 'moved', sync: adopt, sessionId: 's1' })).toEqual({ status: 'session-changed' });
    expect(h.writes()).toBe(0);
  });

  it.each([
    ['no lithium_auth', {}],
    ['an invalid lithium_auth', { lithium_auth: { schema: 1, junk: true } }],
    ['a newer-schema lithium_auth', { lithium_auth: { ...authRecord({ sessionId: 's1' }), schema: 99 } }],
  ])('%s reads as sessionId null', async (_, seed) => {
    const store = await loaded(seed);
    expect(await granted(store).replace(cloudFields(), { expectedCid: 'c3', sync: adopt, sessionId: 's1' })).toEqual({ status: 'session-changed' });
    expect(h.writes()).toBe(0);
    expect((await granted(store).replace(cloudFields(), { expectedCid: 'c3', sync: adopt, sessionId: null })).status).toBe('ok');
  });

  it('a signed-out lithium_auth keeps its sessionId', async () => {
    const store = await loaded({ lithium_auth: authRecord({ signedOut: true, sessionId: 'out' }) });
    expect((await granted(store).replace(cloudFields(), { expectedCid: 'c3', sync: adopt, sessionId: null })).status).toBe('session-changed');
    expect((await granted(store).replace(cloudFields(), { expectedCid: 'c3', sync: adopt, sessionId: 'out' })).status).toBe('ok');
  });

  it('replace waiting for the lock fails CAS after an account switch and writes nothing', async () => {
    const store = await loaded(signedIn('s1'));
    const held = await h.client.acquire('data', { holderId: 'other-page' });
    const pending = granted(store).replace(cloudFields(), { expectedCid: 'c3', sync: adopt, sessionId: 's1' });
    // The holder switches the account (what its updateAuth writes under this lock).
    h.cs._data.lithium_auth = authRecord({ sessionId: 's-c', uid: 'uid-c', seq: 2 });
    const before = JSON.stringify(h.cs._data);
    held.release();

    expect(await pending).toEqual({ status: 'session-changed' });
    expect(h.writes()).toBe(0);
    expect(JSON.stringify(h.cs._data)).toBe(before);
  });
});

describe('updateSync: sessionId CAS (A3-1)', () => {
  it('updateSync with a stale sessionId writes nothing', async () => {
    const store = await loaded({ ...viewKeys, ...signedIn('s2') });
    const mutator = vi.fn((v) => ({ ...v, syncedCid: null }));
    expect(await granted(store).updateSync(mutator, { sessionId: 's1' })).toEqual({ status: 'session-changed' });
    expect(mutator).not.toHaveBeenCalled();
    expect(h.writes()).toBe(0);
    expect(h.cs._data.lithium_sync.syncedCid).toBe('c2');
  });

  it('the in-lock record check comes before the session (A0-6 item 2, A1-6)', async () => {
    const store = await loaded({ ...viewKeys, ...signedIn('s1') });
    // Both changed under the store: an unusable record and another session.
    h.cs._data.lithium_data = { schema: 1, junk: true };
    h.cs._data.lithium_auth = authRecord({ sessionId: 's2', seq: 2 });
    const mutator = vi.fn((v) => v);
    expect(await granted(store).updateSync(mutator, { sessionId: 's1' })).toEqual({ status: 'aborted', reason: 'record-invalid' });
    expect(mutator).not.toHaveBeenCalled();
    expect(h.writes()).toBe(0);
  });

  it('updateSync with the stored sessionId writes the view', async () => {
    const store = await loaded({ ...viewKeys, ...signedIn('s1') });
    expect(await granted(store).updateSync((v) => ({ ...v, syncedCid: null }), { sessionId: 's1' }))
      .toEqual({ status: 'ok', view: { ...VIEW, syncedCid: null } });
  });

  it('updateSync waiting for the lock fails CAS after a sign-out and writes nothing', async () => {
    const store = await loaded({ ...viewKeys, ...signedIn('s1') });
    const held = await h.client.acquire('data', { holderId: 'other-page' });
    const pending = granted(store).updateSync((v) => ({ ...v, syncedCid: null }), { sessionId: 's1' });
    h.cs._data.lithium_auth = authRecord({ signedOut: true, sessionId: 's-out', seq: 2 });
    held.release();

    expect(await pending).toEqual({ status: 'session-changed' });
    expect(h.writes()).toBe(0);
  });
});

describe('resetToDefaults: sessionId CAS (A3-1b)', () => {
  const reset = (store, sessionId) => granted(store).resetToDefaults({
    expectedCid: 'c3', expectedView: VIEW, sessionId, uid: 'u1', baseline: { kind: 'absent' },
  });

  it('start blank with a stale sessionId of the same account writes nothing', async () => {
    const store = await loaded({ ...viewKeys, ...signedIn('s2') });
    expect(await reset(store, 's1')).toEqual({ status: 'session-changed' });
    expect(h.writes()).toBe(0);
    expect((await reset(store, 's2')).status).toBe('ok');
  });
});

describe('sessionId is required (D row 13)', () => {
  it('replace, updateSync and resetToDefaults reject a missing or empty sessionId', async () => {
    const store = await loaded(signedIn('s1'));
    for (const sessionId of [undefined, '', 5]) {
      await expect(granted(store).replace(cloudFields(), { expectedCid: 'c3', sync: adopt, sessionId })).rejects.toThrow(TypeError);
      await expect(granted(store).updateSync((v) => v, { sessionId })).rejects.toThrow(TypeError);
      await expect(granted(store).resetToDefaults({
        expectedCid: 'c3', expectedView: VIEW, sessionId, uid: 'u1', baseline: { kind: 'absent' },
      })).rejects.toThrow(TypeError);
    }
    await expect(granted(store).updateSync((v) => v)).rejects.toThrow(TypeError);
    expect(h.writes()).toBe(0);
  });
});

describe('commit takes no session (spec §10.3)', () => {
  it('a commit waiting for the data lock lands after another page signed out', async () => {
    const store = await loaded(signedIn('s1'));
    const held = await h.client.acquire('data', { holderId: 'other-page' });
    const pending = store.commit((d) => { d.grid_columns = 9; });
    h.cs._data.lithium_auth = authRecord({ signedOut: true, sessionId: 's-out', seq: 2 });
    held.release();

    expect((await pending).status).toBe('ok');
    expect(h.cs._data.lithium_data.fields.grid_columns).toBe(9);
  });
});

// Addendum A3-3 (stage 2 plan addendum D row 1, M-1): an account switch while a lossy cloud is
// backed up before a conflict. The backup was written in the old session; nothing after it is: no
// conflict, no landing, no sync view, no quarantine record. The backup stays, unreferenced.
describe('an account switch during the lossy cloud backup (A3-3)', () => {
  afterEach(() => {
    if (typeof globalThis._resetSession === 'function') globalThis._resetSession();
    for (const name of ['LithiumStore', 'chrome', 'fetch', 'items', 'customEngines', 'selectedEngineId', 'clocks',
      'mainGridColumns', 'applyWallpaper', 'applyMainGridColumns', 'render', 'getSelectedEngine', 'onSyncConflict']) {
      delete globalThis[name];
    }
    document.body.innerHTML = '';
  });

  it('an account switch during the lossy cloud backup writes no record, sync view or quarantine', async () => {
    const fb = loadFirebaseModule();
    const lossyItems = [link({ id: 'c1', name: 'Cloud' }), { id: 'x', type: 'mystery', name: 'Future' }];
    const doc = { updateTime: '2024-06-02T00:00:00.000000000Z', fields: {} };
    const cloud = { ...defaults(), items: lossyItems };
    for (const [k, v] of Object.entries(cloud)) doc.fields[k] = fb._toFV(typeof v === 'string' || typeof v === 'number' ? v : JSON.stringify(v));
    const { storage } = await setupSignedInFirebase(fb, {
      store: false, extraRoutes: [firestoreGetRoute(async () => jsonResponse(200, doc))],
    });
    const writes = [];
    let switchAfterBackup = false;
    const local = storage.storage.local;
    const realSet = local.set;
    local.set = async (obj) => {
      writes.push(Object.keys(obj));
      await realSet(obj);
      if (switchAfterBackup && Object.keys(obj).every((k) => k.startsWith('lithium_backup_'))) {
        // The backup landed; another page switches the account and this page follows it.
        switchAfterBackup = false;
        storage._data.lithium_auth = authRecord({ uid: 'uid-c', sessionId: 'page-c', emailVerified: false, seq: 2 });
        globalThis._followAuth({
          state: 'signed-in', sessionId: 'page-c', uid: 'uid-c', refresh: 'fake-c', email: 'c@example.test', emailVerified: false, unsupported: false,
        });
      }
    };
    const store = await bootRealStore(storage, { ...defaults(), items: [link({ id: 'mine', name: 'Mine' })] }, { dirty: true, keepSignedInBaseline: true });
    const before = storage._data.lithium_data;
    const viewBefore = await store.readSyncView();
    writes.length = 0;
    switchAfterBackup = true;

    expect(await fb._runPullTask({ mode: 'forced' })).toEqual({ applied: false, outcome: 'session-changed' });

    // The task's token refresh may write lithium_auth before the GET (the old session); from the
    // backup on, nothing is written.
    const at = writes.findIndex((keys) => keys.some((k) => k.startsWith('lithium_backup_')));
    expect(at).toBeGreaterThanOrEqual(0);
    expect(writes.slice(at)).toEqual([writes[at]]);
    expect(writes[at]).toHaveLength(1);
    expect(storage._data[writes[at][0]].items).toEqual(lossyItems);
    expect(storage._data.lithium_data).toEqual(before);
    expect(storage._data).not.toHaveProperty('lithium_quarantine');
    expect((await store.readSyncView()).view).toEqual(viewBefore.view);
    expect(fb.fbGetSyncConflict()).toBeNull();
  });
});

// Addendum A3-2: firebase.js passes the task's sessionId (ctx.sessionId) to every landing and sync
// view write; _afterQuarantineLifted, not a task, passes the page's session when called and stops
// silently on session-changed. Run on the globals store double, which keeps the same CAS.
describe('firebase.js callers pass the session (A3-2)', () => {
  afterEach(() => {
    if (typeof globalThis._resetSession === 'function') globalThis._resetSession();
    for (const name of ['LithiumStore', 'chrome', 'fetch', 'items', 'customEngines', 'selectedEngineId', 'clocks',
      'mainGridColumns', 'applyWallpaper', 'applyMainGridColumns', 'render', 'getSelectedEngine', 'onSyncConflict']) {
      delete globalThis[name];
    }
    document.body.innerHTML = '';
  });

  it('a pull landing and its sync view write carry the task session', async () => {
    const fb = loadFirebaseModule();
    const doc = { updateTime: '2024-06-02T00:00:00.000000000Z', fields: {} };
    const cloud = { ...defaults(), items: [link({ id: 'c1', name: 'Cloud' })] };
    for (const [k, v] of Object.entries(cloud)) doc.fields[k] = fb._toFV(typeof v === 'string' || typeof v === 'number' ? v : JSON.stringify(v));
    await setupSignedInFirebase(fb, { extraRoutes: [firestoreGetRoute(async () => jsonResponse(200, doc))] });
    const store = globalThis.LithiumStore;
    const sessionId = store.readAuth().sessionId;
    expect(sessionId).toEqual(expect.any(String));

    expect(await fb._runPullTask({ mode: 'forced' })).toMatchObject({ applied: true });
    expect(store.calls.replace.map((c) => c.sessionId)).toEqual([sessionId]);
  });

  it('an upload\'s sync view write carries the task session (A1-6)', async () => {
    const fb = loadFirebaseModule();
    await setupSignedInFirebase(fb, {
      extraRoutes: [firestorePatchRoute(() => jsonResponse(200, { updateTime: '2024-06-03T00:00:00.000000000Z' }))],
    });
    const store = globalThis.LithiumStore;
    const sessionId = store.readAuth().sessionId;
    const before = store.calls.updateSync.length;
    globalThis.items = [{ id: 'local-edit' }];

    expect(await fb.syncToCloud({ force: true })).toMatchObject({ ok: true });
    // The write before the PATCH (stage 3b A2-8) and the adoption.
    expect(store.calls.updateSync.slice(before).map((c) => c.sessionId)).toEqual([sessionId, sessionId]);
  });

  it('re-landing after consent stops silently when the session changed', async () => {
    const fb = loadFirebaseModule();
    await setupSignedInFirebase(fb);
    const store = globalThis.LithiumStore;
    const record = { origin: 'cloud', consent: { at: 1, rawHash: null } };
    store.quarantine = { get: () => record };
    store.quarantineRecord = record; // the in-lock read of the 'reland' task (stage 3b A2-5)
    store.nextReplaceResult = { status: 'session-changed' };
    const warn = vi.mocked(console.warn);
    warn.mockClear();

    await globalThis._afterQuarantineLifted();

    expect(store.calls.replace).toHaveLength(1);
    expect(store.calls.replace[0].sessionId).toBe(store.readAuth().sessionId);
    expect(warn).not.toHaveBeenCalled();
  });
});
