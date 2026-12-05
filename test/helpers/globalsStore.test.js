import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { createMockChromeStorage } from './mockChromeStorage.js';
import { loadStoreModule, unloadStoreModule } from './loadStoreModule.js';
import { installGlobalsStore } from './globalsStore.js';
import { authRecord, syncRecord } from './seedStoreRecords.js';

// The globals store double follows the real store on what firebase.js relies on (stage 4 Task 0,
// plan addendum B-6; store-s3b-minors.md items 4): a mutator's result merges over the read view
// (LithiumMigrate.mergeSyncView), a pending of another session is not written, every new session
// clears the pending, a later-schema sync record freezes it like newer data, and pageId().

const RAW = '2024-05-01T10:00:00.123456Z';
const ENTRY = Object.freeze({ uid: 'u1', payloadHash: 'h1', cidAtStart: 'c2' });
const GRANT = Object.freeze({ lock: 'sync' });
const ACCOUNT = Object.freeze({ uid: 'u1', refresh: 'fake-refresh-1', email: 'a@example.test', emailVerified: true });
const pending = (over = {}) => ({
  id: 'p1', kind: 'conflict', uid: 'u1', sessionId: 's1', initiator: 'page-a', at: 1, info: {}, ...over,
});

let chrome;
let store;

beforeEach(() => {
  loadStoreModule({ storage: createMockChromeStorage().storage }); // LithiumMigrate / LithiumRecords
  chrome = createMockChromeStorage({
    lithium_migration: { from: 'v1', to: 3, at: 1 },
    lithium_auth: authRecord({ uid: 'u1', sessionId: 's1' }),
    lithium_sync: syncRecord({ baseUid: 'u1', baseline: { kind: 'known', raw: RAW }, syncedCid: 'c2', inflight: [ENTRY], pending: pending() }),
  });
  globalThis.chrome = chrome;
  globalThis.items = [];
  globalThis.customEngines = [];
  globalThis.selectedEngineId = 'google';
  globalThis.clocks = [];
  globalThis.mainGridColumns = 4;
  store = installGlobalsStore();
});

afterEach(() => {
  unloadStoreModule();
});

const stored = () => chrome._data.lithium_sync;

describe('globalsStore merges like the real store (B-6)', () => {
  it('an updateSync mutator that leaves fields out keeps them; an explicit null clears', async () => {
    expect((await store.updateSync(() => ({ baseline: { kind: 'absent' } }), { sessionId: 's1', syncGrant: GRANT })).status).toBe('ok');
    expect(stored()).toMatchObject({ baseline: { kind: 'absent' }, baseUid: 'u1', syncedCid: 'c2', inflight: [ENTRY], pending: pending() });
    expect((await store.updateSync(() => ({ pending: null, inflight: undefined }), { sessionId: 's1', syncGrant: GRANT })).status).toBe('ok');
    expect(stored()).toMatchObject({ inflight: [ENTRY], pending: null });
  });

  it('a replace sync callback that leaves fields out keeps them', async () => {
    const expectedCid = store.snapshot().cid;
    const r = await store.replace({ items: [] }, { expectedCid, sessionId: 's1', syncGrant: GRANT, sync: () => ({}) });
    expect(r.status).toBe('ok');
    expect(stored()).toMatchObject({ baseline: { kind: 'known', raw: RAW }, baseUid: 'u1', inflight: [ENTRY], pending: pending() });
  });

  // Task 0 review minor 6: as the real store (store-cloud-writes.js), a sync callback result that is
  // not a plain object is kept as is and refused, with nothing written.
  it('a replace sync callback that returns no object is refused and writes nothing', async () => {
    const before = { ...chrome._data };
    const expectedCid = store.snapshot().cid;
    const r = await store.replace({ items: [] }, { expectedCid, sessionId: 's1', syncGrant: GRANT, sync: () => 'nope' });
    expect(r).toEqual({ status: 'aborted', reason: 'sync-view-invalid' });
    expect(chrome._data).toEqual(before);
    expect(globalThis.items).toEqual([]);
  });

  it('a pending of another session is written as null', async () => {
    expect((await store.updateSync(() => ({ pending: pending({ sessionId: 's0' }) }), { sessionId: 's1', syncGrant: GRANT })).status).toBe('ok');
    expect(stored().pending).toBeNull();
  });

  it('pageId() is a stable non-empty string', () => {
    expect(typeof store.pageId()).toBe('string');
    expect(store.pageId()).not.toBe('');
    expect(store.pageId()).toBe(store.pageId());
  });
});

describe('globalsStore.updateAuth clears the pending like the real store (B-4)', () => {
  it('a sign-in to another uid clears the pending and flags the baseline Unknown', async () => {
    const r = await store.updateAuth({ ...ACCOUNT, uid: 'u2' }, { expectSessionId: 's1', newSession: true });
    expect(r.status).toBe('ok');
    expect(stored()).toMatchObject({ baseline: { kind: 'unknown' }, baseUid: 'u1', inflight: [ENTRY], pending: null });
  });

  it('a same-uid new session clears the pending only', async () => {
    expect((await store.updateAuth(ACCOUNT, { expectSessionId: 's1', newSession: true })).status).toBe('ok');
    expect(stored()).toMatchObject({ baseline: { kind: 'known', raw: RAW }, syncedCid: 'c2', inflight: [ENTRY], pending: null });
  });

  it('a token refresh keeps the pending', async () => {
    expect((await store.updateAuth({ ...ACCOUNT, refresh: 'fake-refresh-1b' }, { expectSessionId: 's1', newSession: false })).status).toBe('ok');
    expect(stored().pending).toEqual(pending());
  });

  it('a later-schema sync record is left alone by a sign-out', async () => {
    const later = { ...stored(), schema: 2 };
    chrome._data.lithium_sync = later;
    expect((await store.updateAuth({ signedOut: true }, { expectSessionId: 's1', newSession: true })).status).toBe('ok');
    expect(chrome._data.lithium_sync).toEqual(later);
  });
});
