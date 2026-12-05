import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createMockChromeStorage } from './helpers/mockChromeStorage.js';
import { loadStoreModule, unloadStoreModule } from './helpers/loadStoreModule.js';
import { bootV2, record } from './helpers/storeV2.js';
import { granted } from './helpers/syncLockWrites.js';

// Stage 4 Task 0 (plan addendum B): the shape of lithium_sync.pending (B-1), its session ownership
// on the write side (B-3, D19), its clearing on every new session (B-4, S5) and the page id the
// pending's initiator names (B-5). Token values here are fakes.

let h; // bootV2 handle

beforeEach(() => {
  loadStoreModule({ storage: createMockChromeStorage().storage }); // fixture globals
  localStorage.clear();
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(console, 'debug').mockImplementation(() => {});
});

afterEach(() => {
  unloadStoreModule();
  localStorage.clear();
  vi.restoreAllMocks();
});

const flush = async (rounds = 5) => {
  for (let i = 0; i < rounds; i += 1) await new Promise((resolve) => setTimeout(resolve, 0));
};

const RAW = '2024-05-01T10:00:00.123456Z';
const LEVEL3 = Object.freeze({ from: 'v1', to: 3, at: 1 });
const ACCOUNT = Object.freeze({ uid: 'u1', refresh: 'fake-refresh-1', email: 'a@example.test', emailVerified: true });
const OTHER = Object.freeze({ uid: 'u2', refresh: 'fake-refresh-2', email: 'b@example.test', emailVerified: true });
const auth = (over = {}) => ({ schema: 1, inc: 'ai', seq: 3, sessionId: 's1', ...ACCOUNT, writer: 'p', ...over });
const ENTRY = Object.freeze({ uid: 'u1', payloadHash: 'h1', cidAtStart: 'c2' });
// A pending of the stored session (u1, s1).
const pending = (over = {}) => ({
  id: 'p1', kind: 'conflict', uid: 'u1', sessionId: 's1', initiator: 'page-a', at: 1_700_000_000_000,
  info: { cloudShortcutCount: 2, trigger: 'manual-pull' }, ...over,
});
const syncRecord = (over = {}) => ({
  schema: 1, inc: 'si', seq: 4, baseUid: 'u1', baseline: { kind: 'known', raw: RAW }, syncedCid: 'c2',
  pending: null, hold: null, inflight: null, writer: 'p', ...over,
});

async function loaded(initial = {}) {
  h = bootV2({
    lithium_migration: LEVEL3, lithium_data: record(), lithium_auth: auth(), lithium_sync: syncRecord(), ...initial,
  }, { onChanged: 'chrome' });
  await h.store.load();
  await flush();
  h.setSpy.mockClear();
  h.removeSpy.mockClear();
  h.events.length = 0;
  return h.store;
}

const MALFORMED = [
  ['an opaque object', { stage4: true }],
  ['an empty object', {}],
  ['a list', [pending()]],
  ['no id', pending({ id: undefined })],
  ['an empty uid', pending({ uid: '' })],
  ['no sessionId', pending({ sessionId: undefined })],
  ['no initiator', pending({ initiator: undefined })],
  ['an unknown kind', pending({ kind: 'hold' })],
  ['a non-numeric at', pending({ at: '1700000000000' })],
  ['an info that is not an object', pending({ info: null })],
  ['a non-boolean info.declined', pending({ info: { declined: 'yes' } })],
];

describe('the pending shape is checked on the read mapping (B-1)', () => {
  it.each(MALFORMED)('a malformed pending reads as null and keeps the baseline: %s', async (_name, bad) => {
    const store = await loaded({ lithium_sync: syncRecord({ pending: JSON.parse(JSON.stringify(bad)), inflight: [ENTRY] }) });
    const { view } = await store.readSyncView();
    expect(view).toEqual({
      baseline: { kind: 'known', raw: RAW }, baseUid: 'u1', syncedCid: 'c2', pending: null, hold: null, inflight: [ENTRY],
    });
    expect(await store.readConsistent()).toMatchObject({ baselineValid: true, clean: false, descends: true });
  });

  it('a well-formed pending reads as stored', async () => {
    const stored = pending({ kind: 'import', info: { isAccountSwitch: false } });
    const store = await loaded({ lithium_sync: syncRecord({ pending: stored }) });
    expect((await store.readSyncView()).view.pending).toEqual(stored);
    expect((await store.readConsistent()).sync.pending).toEqual(stored);
  });

  it('a legacy declined import pending reads as a plain import ask', async () => {
    const stored = pending({ kind: 'import', info: { declined: true, isAccountSwitch: false } });
    const store = await loaded({ lithium_sync: syncRecord({ pending: stored }) });
    for (const read of [(await store.readSyncView()).view.pending, (await store.readConsistent()).sync.pending]) {
      expect(read.info).not.toHaveProperty('declined');
      expect(read).toEqual({ ...stored, info: { isAccountSwitch: false } });
    }
  });

  it.each(MALFORMED)('a write of a malformed pending is aborted: %s', async (_name, bad) => {
    const store = await loaded();
    expect(await granted(store).updateSync((v) => ({ ...v, pending: bad }), { sessionId: 's1' }))
      .toEqual({ status: 'aborted', reason: 'sync-view-invalid' });
    expect(await granted(store).replace({ items: [] }, { expectedCid: 'c3', sessionId: 's1', sync: () => ({ pending: bad }) }))
      .toEqual({ status: 'aborted', reason: 'sync-view-invalid' });
    expect(h.writes()).toBe(0);
  });

  it('a well-formed pending is written by updateSync and replace', async () => {
    const store = await loaded();
    expect((await granted(store).updateSync(() => ({ pending: pending() }), { sessionId: 's1' })).status).toBe('ok');
    expect(h.cs._data.lithium_sync.pending).toEqual(pending());
    const r = await granted(store).replace({ items: [] }, { expectedCid: 'c3', sessionId: 's1', sync: () => ({ pending: pending({ id: 'p2' }) }) });
    expect(r.status).toBe('ok');
    expect(h.cs._data.lithium_sync.pending).toEqual(pending({ id: 'p2' }));
  });
  // Task 0 review minor 2: a malformed pending left in storage reads as null, and the next sync write
  // (whatever it changes) writes the view it read, so the bad value is gone from storage.
  it('the next sync write cleans a malformed stored pending', async () => {
    const store = await loaded({ lithium_sync: syncRecord({ pending: { stage4: true } }) });
    expect((await granted(store).updateSync((v) => ({ ...v, syncedCid: 'c3' }), { sessionId: 's1' })).status).toBe('ok');
    expect(h.cs._data.lithium_sync).toMatchObject({ syncedCid: 'c3', pending: null });
  });
});

describe('a sync write keeps only a pending of its own session (B-3, D19)', () => {
  const FOREIGN = [
    ['another sessionId', pending({ sessionId: 's0' })],
    ['another uid', pending({ uid: 'u9' })],
  ];

  it.each(FOREIGN)('a sync write drops a pending of another session: %s, written', async (_name, foreign) => {
    const store = await loaded();
    expect((await granted(store).updateSync(() => ({ pending: foreign }), { sessionId: 's1' })).status).toBe('ok');
    expect(h.cs._data.lithium_sync.pending).toBeNull();
    const r = await granted(store).replace({ items: [] }, { expectedCid: 'c3', sessionId: 's1', sync: () => ({ pending: foreign }) });
    expect(r.status).toBe('ok');
    expect(h.cs._data.lithium_sync.pending).toBeNull();
  });

  it.each(FOREIGN)('a sync write drops a pending of another session: %s, kept from the record', async (_name, foreign) => {
    const store = await loaded({ lithium_sync: syncRecord({ pending: foreign }) });
    expect((await granted(store).updateSync(() => ({ baseline: { kind: 'absent' } }), { sessionId: 's1' })).status).toBe('ok');
    expect(h.cs._data.lithium_sync).toMatchObject({ baseline: { kind: 'absent' }, syncedCid: 'c2', pending: null });
  });

  it('a pending of the writing session is kept when the mutator leaves it out', async () => {
    const store = await loaded({ lithium_sync: syncRecord({ pending: pending() }) });
    expect((await granted(store).updateSync(() => ({ inflight: [ENTRY] }), { sessionId: 's1' })).status).toBe('ok');
    expect(h.cs._data.lithium_sync.pending).toEqual(pending());
    const r = await granted(store).replace({ items: [] }, { expectedCid: 'c3', sessionId: 's1', sync: () => ({}) });
    expect(r.status).toBe('ok');
    expect(h.cs._data.lithium_sync.pending).toEqual(pending());
  });

  it('a signed-out session keeps no pending', async () => {
    const store = await loaded({ lithium_auth: auth({ sessionId: 's2', signedOut: true, uid: undefined }) });
    expect((await granted(store).updateSync(() => ({ pending: pending({ sessionId: 's2' }) }), { sessionId: 's2' })).status).toBe('ok');
    expect(h.cs._data.lithium_sync.pending).toBeNull();
  });
});

describe('every new session clears the pending (B-4, S5)', () => {
  it.each([
    ['sign-out', { signedOut: true }],
    ['a sign-in to another uid', OTHER],
    ['a same-uid new session', ACCOUNT],
  ])('sign-out, a sign-in to another uid and a same-uid new session clear the pending: %s', async (_name, next) => {
    const store = await loaded({ lithium_sync: syncRecord({ pending: pending() }) });
    const r = await store.updateAuth(next, { expectSessionId: 's1', newSession: true });
    expect(r.status).toBe('ok');
    expect(h.setSpy).toHaveBeenCalledTimes(1);
    expect(h.setKeys(0)).toEqual(['lithium_auth', 'lithium_sync']);
    expect(h.cs._data.lithium_sync.pending).toBeNull();
    expect(h.cs._data.lithium_sync.hold).toBeNull();
  });

  it('a sign-in from signed out clears a pending left in the record', async () => {
    const store = await loaded({
      lithium_auth: auth({ sessionId: 's0', signedOut: true, uid: undefined }), lithium_sync: syncRecord({ pending: pending({ sessionId: 's0' }) }),
    });
    expect((await store.updateAuth(ACCOUNT, { expectSessionId: 's0', newSession: true })).status).toBe('ok');
    expect(h.cs._data.lithium_sync).toMatchObject({ baseline: { kind: 'unknown' }, pending: null });
  });

  it('a same-uid new session keeps the baseline', async () => {
    const stored = syncRecord({ pending: pending(), inflight: [ENTRY] });
    const store = await loaded({ lithium_sync: stored });
    const r = await store.updateAuth(ACCOUNT, { expectSessionId: 's1', newSession: true });
    expect(r.status).toBe('ok');
    expect(r.sessionId).not.toBe('s1');
    expect(h.cs._data.lithium_sync).toEqual({ ...stored, seq: 5, writer: expect.any(String), pending: null });
    expect(await store.readConsistent()).toMatchObject({ baselineValid: true, sync: { baseline: { kind: 'known', raw: RAW }, inflight: [ENTRY] } });
  });

  it('a same-uid new session without a pending writes lithium_auth only', async () => {
    const store = await loaded();
    expect((await store.updateAuth(ACCOUNT, { expectSessionId: 's1', newSession: true })).status).toBe('ok');
    expect(h.setKeys(0)).toEqual(['lithium_auth']);
    expect(h.cs._data.lithium_sync).toEqual(syncRecord());
  });

  it('a token refresh (same session) keeps the pending', async () => {
    const store = await loaded({ lithium_sync: syncRecord({ pending: pending() }) });
    expect((await store.updateAuth({ ...ACCOUNT, refresh: 'fake-refresh-1b' }, { expectSessionId: 's1', newSession: false })).status).toBe('ok');
    expect(h.setKeys(0)).toEqual(['lithium_auth']);
    expect(h.cs._data.lithium_sync.pending).toEqual(pending());
  });

  it('sign-out on frozen data still writes lithium_auth only', async () => {
    const stored = syncRecord({ pending: pending() });
    const store = await loaded({ lithium_data: record({ schema: 2 }), lithium_sync: stored });
    expect(store.status()).toMatchObject({ readOnly: true, readOnlyReason: 'unsupported-schema' });
    expect((await store.updateAuth({ signedOut: true }, { expectSessionId: 's1', newSession: true })).status).toBe('ok');
    expect(h.setSpy).toHaveBeenCalledTimes(1);
    expect(h.setKeys(0)).toEqual(['lithium_auth']);
    expect(h.cs._data.lithium_sync).toEqual(stored);
  });
});

describe('LithiumStore.pageId() (B-5)', () => {
  it('pageId is stable for the page and differs between pages', async () => {
    const store = await loaded();
    const id = store.pageId();
    expect(typeof id).toBe('string');
    expect(id).not.toBe('');
    expect(store.pageId()).toBe(id);
    // It is the writer this page stamps on its records.
    expect((await granted(store).updateSync(() => ({ baseline: { kind: 'absent' } }), { sessionId: 's1' })).status).toBe('ok');
    expect(h.cs._data.lithium_sync.writer).toBe(id);

    // Another page: the store module loaded afresh.
    unloadStoreModule();
    loadStoreModule({ storage: createMockChromeStorage().storage }); // fixture globals
    const other = await loaded();
    expect(other.pageId()).not.toBe(id);
  });
});
