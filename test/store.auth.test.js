import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createMockChromeStorage } from './helpers/mockChromeStorage.js';
import { loadStoreModule, unloadStoreModule } from './helpers/loadStoreModule.js';
import { bootV2, NOW, link, defaults, record, atLevel, LEVEL } from './helpers/storeV2.js';

// Stage 3a Task 1: the auth record lithium_auth (spec §4.2, §4.3 updateAuth and the auth rows of
// the load matrix, §4.5; D8, D9, D17, D20, D21, D22), addendum A0-1, A0-2, A1-2 .. A1-9.
// Token values here are fakes; tests check them only where the record must carry them through.

let h; // bootV2 handle
let domListeners;

beforeEach(() => {
  loadStoreModule({ storage: createMockChromeStorage().storage }); // fixture globals
  localStorage.clear();
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(console, 'debug').mockImplementation(() => {});
  domListeners = [];
  for (const target of [document, window]) {
    const real = target.addEventListener.bind(target);
    vi.spyOn(target, 'addEventListener').mockImplementation((type, fn, opts) => {
      domListeners.push([target, type, fn]);
      return real(type, fn, opts);
    });
  }
});

afterEach(() => {
  for (const [target, type, fn] of domListeners) target.removeEventListener(type, fn);
  vi.useRealTimers();
  unloadStoreModule();
  localStorage.clear();
  vi.restoreAllMocks();
});

const R = () => globalThis.LithiumRecords;
const M = () => globalThis.LithiumMigrate;
const flush = async (rounds = 5) => {
  for (let i = 0; i < rounds; i += 1) await new Promise((resolve) => setTimeout(resolve, 0));
};

const ACCOUNT = Object.freeze({ uid: 'u1', refresh: 'fake-refresh-1', email: 'a@example.test', emailVerified: true });
const OTHER = Object.freeze({ uid: 'u2', refresh: 'fake-refresh-2', email: 'b@example.test', emailVerified: false });
const signedInRecord = (over = {}) => ({ schema: 1, inc: 'ai', seq: 3, sessionId: 's1', ...ACCOUNT, writer: 'p', ...over });
const signedOutRecord = (over = {}) => ({ schema: 1, inc: 'ai', seq: 3, sessionId: 's0', signedOut: true, ...over });
const legacyAuth = (over = {}) => ({
  _fb_refresh: ACCOUNT.refresh, _fb_uid: ACCOUNT.uid, _fb_email: ACCOUNT.email, _fb_email_verified: true, ...over,
});
const LEGACY_KEYS = ['_fb_refresh', '_fb_uid', '_fb_email', '_fb_email_verified'];
const RAW = '2024-05-01T10:00:00.123456Z';
const baselineKeys = () => ({ _fb_cloud_update_time: RAW, _fb_cloud_sync_ts: Date.parse('2024-05-01T10:00:00.123Z') });
// The sync record of a level-3 store (stage 3b): a Known baseline of u1, synced at c3.
const SYNC = Object.freeze({
  schema: 1, inc: 'si', seq: 1, baseUid: 'u1', baseline: { kind: 'known', raw: RAW }, syncedCid: 'c3',
  pending: null, hold: null, inflight: null, writer: 'p',
});
const syncKeys = () => ({ lithium_sync: { ...SYNC, baseline: { ...SYNC.baseline } } });
// The same view in the stage-2 representation (the v1 keys a v1 migration reads).
const legacySyncKeys = () => ({ ...baselineKeys(), _fb_sync_baseline_uid: 'u1' });

// A loaded store (at the current migration level unless `initial` says otherwise), with a storage
// event hub; the load's writes and events are cleared.
async function loaded(initial = {}, options = {}) {
  h = bootV2(atLevel({ lithium_data: record(), ...initial }), { onChanged: 'chrome', ...options });
  await h.store.load();
  await flush();
  h.setSpy.mockClear();
  h.removeSpy.mockClear();
  h.events.length = 0;
  h.acquires.length = 0;
  return h.store;
}

const authEvents = () => h.events.filter((e) => e.type === 'auth');

describe('the auth record (LithiumRecords)', () => {
  it('isValidAuthRecord accepts the two shells only', () => {
    expect(R().isValidAuthRecord(signedInRecord())).toBe(true);
    expect(R().isValidAuthRecord(signedOutRecord())).toBe(true);
    expect(R().isValidAuthRecord(signedInRecord({ email: null }))).toBe(true);
    for (const bad of [
      null, 'x', [], {}, signedInRecord({ uid: '' }), signedInRecord({ refresh: undefined }), signedInRecord({ emailVerified: 'yes' }),
      signedInRecord({ email: 3 }), signedInRecord({ sessionId: '' }), signedInRecord({ seq: 0 }), signedInRecord({ inc: '' }),
      signedOutRecord({ signedOut: 'true' }), signedInRecord({ signedOut: false }), signedOutRecord({ schema: 0 }),
    ]) expect(R().isValidAuthRecord(bad)).toBe(false);
  });

  it('nextAuthRecord: newSession takes a new sessionId, a refresh keeps it; seq on the read inc, else a new inc', () => {
    const prev = signedInRecord();
    const refreshed = R().nextAuthRecord(prev, { ...ACCOUNT, refresh: 'fake-refresh-1b' }, { newSession: false, pageId: 'pg' });
    expect(refreshed).toMatchObject({ schema: 1, inc: 'ai', seq: 4, sessionId: 's1', uid: 'u1', writer: 'pg' });
    const signIn = R().nextAuthRecord(prev, OTHER, { newSession: true, pageId: 'pg' });
    expect(signIn).toMatchObject({ inc: 'ai', seq: 4, uid: 'u2' });
    expect(signIn.sessionId).not.toBe('s1');
    const out = R().nextAuthRecord(prev, { signedOut: true }, { newSession: true, pageId: 'pg' });
    expect(Object.keys(out).sort()).toEqual(['inc', 'schema', 'seq', 'sessionId', 'signedOut']);
    expect(out).toMatchObject({ inc: 'ai', seq: 4, signedOut: true });
    const fresh = R().nextAuthRecord('garbage', ACCOUNT, { newSession: false, pageId: 'pg' });
    expect(fresh.seq).toBe(1);
    expect(fresh.inc).not.toBe('ai');
    expect(R().isValidAuthRecord(fresh)).toBe(true);
    expect(() => R().nextAuthRecord(prev, { uid: 'u1' }, { newSession: true })).toThrow(TypeError);
    expect(() => R().nextAuthRecord(prev, ACCOUNT, {})).toThrow(TypeError);
  });

  it('nextAuthRecord: a same-session write without emailVerified keeps the stored flag (final review m5)', () => {
    const verified = signedInRecord({ emailVerified: true });
    const { emailVerified: _omit, ...rotated } = { ...ACCOUNT, refresh: 'fake-refresh-1b' };
    expect(R().nextAuthRecord(verified, rotated, { newSession: false, pageId: 'pg' })).toMatchObject({ emailVerified: true, refresh: 'fake-refresh-1b' });
    expect(R().nextAuthRecord(signedInRecord({ emailVerified: false }), rotated, { newSession: false, pageId: 'pg' }).emailVerified).toBe(false);
    // Nothing stored for this account: false.
    expect(R().nextAuthRecord(null, rotated, { newSession: false, pageId: 'pg' }).emailVerified).toBe(false);
    expect(R().nextAuthRecord(signedInRecord({ uid: 'u9', emailVerified: true }), rotated, { newSession: false, pageId: 'pg' }).emailVerified).toBe(false);
    // A new session must state it.
    expect(() => R().nextAuthRecord(verified, rotated, { newSession: true, pageId: 'pg' })).toThrow(TypeError);
  });

  it('classifyAuthEvent: a later seq of the cached inc is accepted, anything else re-reads, same value drops', () => {
    const cache = signedInRecord();
    const ownKeys = new Set(['ai:9']);
    const c = (oldValue, newValue) => R().classifyAuthEvent(oldValue, newValue, { cache, ownKeys });
    expect(c(cache, signedInRecord({ seq: 4 }))).toMatchObject({ action: 'accept', source: 'other-page' });
    expect(c(cache, signedInRecord({ seq: 3, sessionId: 's9' }))).toMatchObject({ action: 'refresh' });
    expect(c(cache, signedInRecord({ seq: 2, sessionId: 's9' }))).toMatchObject({ action: 'refresh' });
    expect(c(cache, signedInRecord({ inc: 'other', seq: 9 }))).toMatchObject({ action: 'refresh' });
    expect(c(cache, undefined)).toMatchObject({ action: 'refresh' });
    expect(c(cache, { schema: 2, inc: 'ai', seq: 5 })).toMatchObject({ action: 'refresh' });
    expect(c(cache, cache)).toMatchObject({ drop: true });
    expect(c(cache, signedInRecord({ seq: 9 }))).toMatchObject({ source: 'self' });
  });
});

describe('planAuthFromLegacy (A1-3)', () => {
  it('signed-in legacy keys plan a signed-in record with a new sessionId; missing ones a signed-out shell', () => {
    const p = M().planAuthFromLegacy(legacyAuth(), { pageId: 'pg' });
    expect(p.record).toMatchObject({ schema: 1, seq: 1, ...ACCOUNT, writer: 'pg' });
    expect(p.set).toEqual({ lithium_auth: p.record });
    expect(R().isValidAuthRecord(p.record)).toBe(true);
    const out = M().planAuthFromLegacy({ _fb_uid: 'u1' }, { pageId: 'pg' });
    expect(out.record).toMatchObject({ seq: 1, signedOut: true });
    const noEmail = M().planAuthFromLegacy(legacyAuth({ _fb_email: undefined, _fb_email_verified: 'true' }), { pageId: 'pg' });
    expect(noEmail.record).toMatchObject({ email: null, emailVerified: false });
  });

  it('an existing lithium_auth, valid or not, is kept: nothing planned', () => {
    for (const existing of [signedOutRecord(), 'garbage', null]) {
      expect(M().planAuthFromLegacy({ ...legacyAuth(), lithium_auth: existing }, { pageId: 'pg' })).toMatchObject({ set: {}, record: null });
    }
  });

  it('a planned result keeps its session while the legacy keys describe the same account', () => {
    const first = M().planAuthFromLegacy(legacyAuth(), { pageId: 'pg' });
    const again = M().planAuthFromLegacy(legacyAuth({ _fb_refresh: 'fake-refresh-1b' }), { pageId: 'pg', planned: first });
    expect(again.record).toMatchObject({ sessionId: first.record.sessionId, inc: first.record.inc, refresh: 'fake-refresh-1b' });
    const switched = M().planAuthFromLegacy(legacyAuth({ _fb_uid: 'u2' }), { pageId: 'pg', planned: first });
    expect(switched.record.sessionId).not.toBe(first.record.sessionId);
  });
});

describe('load: the auth completion (A1-2, A0-1, D20)', () => {
  it('legacy auth keys migrate once into a signed-in record with a fresh sessionId', async () => {
    h = bootV2({ startpage_items: [link()], ...legacyAuth() }, { onChanged: 'chrome' });
    await h.store.load();
    expect(h.setSpy).toHaveBeenCalledTimes(1);
    expect(h.setKeys()).toEqual(expect.arrayContaining(['lithium_auth', 'lithium_data', 'lithium_migration']));
    const auth = h.cs._data.lithium_auth;
    expect(auth).toMatchObject({ schema: 1, seq: 1, ...ACCOUNT });
    expect(auth.sessionId).toEqual(expect.any(String));
    expect(h.store.readAuth()).toEqual({ state: 'signed-in', sessionId: auth.sessionId, ...ACCOUNT, unsupported: false });
    // D20: the legacy keys stay (deleted only by a sign-out).
    expect(h.cs._data).toMatchObject(legacyAuth());
    expect(h.removeSpy).not.toHaveBeenCalled();

    // A second page load does not migrate again.
    const cs = h.cs;
    unloadStoreModule();
    h = bootV2(cs._data, { onChanged: 'chrome' });
    await h.store.load();
    expect(h.writes()).toBe(0);
    expect(h.store.readAuth().sessionId).toBe(auth.sessionId);
  });

  it('the v1 seeds (trusted syncedCid, baseline uid) land in the same set as the auth completion', async () => {
    // Trusted: edit == synced, a Known baseline, the baseline uid equal to the signed-in uid.
    const trusted = { startpage_items: [link()], ...baselineKeys(), _fb_sync_baseline_uid: 'u1', _fb_edit_rev: 3, _fb_synced_rev: 3 };
    h = bootV2({ ...trusted, ...legacyAuth() }, { onChanged: 'chrome' });
    await h.store.load();
    expect(h.setSpy).toHaveBeenCalledTimes(1);
    let set = h.setSpy.mock.calls[0][0];
    expect(set).toHaveProperty('lithium_auth');
    expect(set.lithium_sync).toMatchObject({ syncedCid: set.lithium_data.cid });
    expect(h.store.snapshot().cid).toBe(set.lithium_data.cid);

    // No baseline uid yet (a pre-baseline-uid install): the signed-in uid is seeded with the auth.
    unloadStoreModule();
    loadStoreModule({ storage: createMockChromeStorage().storage });
    h = bootV2({ startpage_items: [link()], ...baselineKeys(), ...legacyAuth() }, { onChanged: 'chrome' });
    await h.store.load();
    expect(h.setSpy).toHaveBeenCalledTimes(1);
    set = h.setSpy.mock.calls[0][0];
    expect(set).toHaveProperty('lithium_auth');
    expect(set.lithium_sync.baseUid).toBe('u1'); // stage 3b: the seed goes into lithium_sync (A0-2)
    expect(set).not.toHaveProperty('_fb_sync_baseline_uid');
  });

  it('migration level is MIGRATION_LEVEL while the data schema stays 1', async () => {
    expect(R().MIGRATION_LEVEL).toBe(3); // stage 3b: lithium_sync (A0-2)
    expect(R().SCHEMA).toBe(1);
    h = bootV2({ startpage_items: [link()] });
    await h.store.load();
    expect(h.cs._data.lithium_migration).toMatchObject({ from: 'v1', to: R().MIGRATION_LEVEL });
    expect(h.cs._data.lithium_data.schema).toBe(1);
    unloadStoreModule();
    h = bootV2({});
    await h.store.load();
    expect(h.cs._data.lithium_migration).toMatchObject({ from: 'fresh', to: R().MIGRATION_LEVEL });
    expect(h.cs._data).not.toHaveProperty('lithium_auth'); // fresh writes no signed-out shell (A1-5)
    expect(h.store.readAuth()).toEqual({ state: 'signed-out', sessionId: null, unsupported: false });
  });

  it('a level-1 store with valid data completes lithium_auth from legacy keys on load', async () => {
    h = bootV2({ lithium_data: record(), lithium_migration: { from: 'v1', to: 1, at: 1 }, ...legacyAuth() }, { onChanged: 'chrome' });
    expect(await h.store.load()).toMatchObject({ load: 'ok', canWrite: true, pendingInit: null });
    expect(h.setSpy).toHaveBeenCalledTimes(1);
    // The data record is not rewritten; lithium_sync is completed in the same set (stage 3b A0-2).
    expect(h.setKeys()).toEqual(['lithium_auth', 'lithium_migration', 'lithium_sync']);
    expect(h.cs._data.lithium_migration).toEqual({ from: 'v1', to: 3, at: expect.any(Number) });
    expect(h.cs._data.lithium_data).toEqual(record());
    expect(h.store.snapshot().cid).toBe('c3');
    expect(h.store.readAuth()).toMatchObject({ state: 'signed-in', uid: 'u1', sessionId: h.cs._data.lithium_auth.sessionId });
    await flush();
    // The own write's storage event is not reported again (D17); the load reported the view once.
    expect(h.events.map((e) => `${e.type}:${e.source}`).filter((n) => n.startsWith('auth'))).toEqual(['auth:load']);
  });

  it('partial v2 (level 1) completes auth from legacy keys in the same set as its rebuild', async () => {
    const lossy = record({ fields: { ...defaults(), items: [link(), { type: 'bogus' }] } });
    h = bootV2({ lithium_data: lossy, lithium_migration: { from: 'v1', to: 1, at: 1 }, ...legacyAuth() });
    expect(await h.store.load()).toMatchObject({ load: 'ok', quarantined: true });
    expect(h.setSpy).toHaveBeenCalledTimes(1);
    expect(h.setKeys()).toEqual(expect.arrayContaining(['lithium_auth', 'lithium_data', 'lithium_migration', 'lithium_quarantine', 'lithium_sync']));
    expect(h.cs._data.lithium_migration).toMatchObject({ to: 3 });
    expect(h.cs._data.lithium_auth).toMatchObject({ uid: 'u1', seq: 1 });
  });

  it('an existing lithium_auth at level 1 is kept: the completion only raises the level', async () => {
    h = bootV2({ lithium_data: record(), lithium_migration: { from: 'v1', to: 1, at: 1 }, lithium_auth: signedOutRecord(), ...legacyAuth() });
    await h.store.load();
    expect(h.setKeys()).toEqual(['lithium_migration', 'lithium_sync']);
    expect(h.cs._data.lithium_auth).toEqual(signedOutRecord());
    expect(h.store.readAuth()).toEqual({ state: 'signed-out', sessionId: 's0', unsupported: false });
  });

  it('legacy keys are never read again after migration level 2', async () => {
    const store = await loaded({ lithium_auth: signedInRecord(), ...legacyAuth() });
    expect(store.readAuth()).toMatchObject({ state: 'signed-in', sessionId: 's1' });
    h.cs._data._fb_uid = 'u9';
    h.cs._data._fb_refresh = 'fake-refresh-9';
    h.hub.fire({ _fb_uid: { oldValue: 'u1', newValue: 'u9' } });
    await store.refresh();
    await flush();
    expect(store.readAuth()).toMatchObject({ state: 'signed-in', uid: 'u1', sessionId: 's1' });
    // Nor on a new load.
    const cs = h.cs;
    unloadStoreModule();
    h = bootV2(cs._data);
    await h.store.load();
    expect(h.writes()).toBe(0);
    expect(h.store.readAuth()).toMatchObject({ uid: 'u1', sessionId: 's1' });
  });

  it('unsupported auth schema reads as signed out and is never written', async () => {
    const newer = { schema: 2, inc: 'n', seq: 7, whatever: true };
    const store = await loaded({ lithium_auth: newer, ...syncKeys() });
    expect(store.readAuth()).toEqual({ state: 'signed-out', sessionId: null, unsupported: true });
    expect(await store.updateAuth({ signedOut: true }, { expectSessionId: null, newSession: true })).toMatchObject({ status: 'read-only' });
    expect(await store.updateAuth(ACCOUNT, { expectSessionId: null, newSession: true })).toMatchObject({ status: 'read-only' });
    expect(h.writes()).toBe(0);
    expect(h.cs._data.lithium_auth).toEqual(newer);
    // A level-1 store keeps it too.
    unloadStoreModule();
    loadStoreModule({ storage: createMockChromeStorage().storage });
    h = bootV2({ lithium_data: record(), lithium_migration: { from: 'v1', to: 1, at: 1 }, lithium_auth: newer, ...legacyAuth() });
    await h.store.load();
    expect(h.cs._data.lithium_auth).toEqual(newer);
    expect(h.store.readAuth().unsupported).toBe(true);
  });

  it.each([1.5, '1', '2'])('a non-integer auth schema %j is unsupported too: signed out, never written', async (schema) => {
    const odd = { ...signedInRecord(), schema };
    expect(globalThis.LithiumRecords.isUnsupportedAuthRecord(odd)).toBe(true);
    const store = await loaded({ lithium_auth: odd, ...syncKeys() });
    expect(store.readAuth()).toEqual({ state: 'signed-out', sessionId: null, unsupported: true });
    expect(await store.updateAuth(ACCOUNT, { expectSessionId: null, newSession: true })).toMatchObject({ status: 'read-only' });
    expect(h.writes()).toBe(0);
    expect(h.cs._data.lithium_auth).toEqual(odd);
  });

  it('invalid auth record reads as signed out without a write-back', async () => {
    const store = await loaded({ lithium_auth: { schema: 1, uid: 'u1' } });
    expect(store.readAuth()).toEqual({ state: 'signed-out', sessionId: null, unsupported: false });
    expect(h.cs._data.lithium_auth).toEqual({ schema: 1, uid: 'u1' });
    // updateAuth compares null with null (A1-5) and writes a valid record over it.
    expect(await store.updateAuth(ACCOUNT, { expectSessionId: null, newSession: true })).toMatchObject({ status: 'ok' });
    expect(R().isValidAuthRecord(h.cs._data.lithium_auth)).toBe(true);
    expect(h.cs._data.lithium_auth.seq).toBe(1);
  });
});

describe('load: lock outcomes of the auth completion (A1-4, A1-9)', () => {
  const WAIT = 100;
  let other;

  async function bootBusy(initial) {
    vi.useFakeTimers({ now: NOW });
    h = bootV2(initial, { waitTimeout: WAIT, onChanged: 'chrome' });
    const held = h.client.acquire('data', { holderId: 'other-page' });
    await vi.advanceTimersByTimeAsync(0);
    other = await held;
    const loading = h.store.load();
    await vi.advanceTimersByTimeAsync(WAIT);
    return loading;
  }

  it('lock-timeout during the auth completion keeps the planned sessionId across retries', async () => {
    const status = await bootBusy({ lithium_data: record(), lithium_migration: { from: 'v1', to: 1, at: 1 }, ...legacyAuth() });
    expect(status).toMatchObject({ load: 'initializing', pendingInit: 'complete', canWrite: true });
    const planned = h.store.readAuth();
    expect(planned).toMatchObject({ state: 'signed-in', uid: 'u1' });
    expect(h.store.snapshot().fields.items).toEqual([link()]);
    expect(h.writes()).toBe(0);
    // A token rotation through the legacy keys meanwhile keeps the planned session (same account).
    h.cs._data._fb_refresh = 'fake-refresh-1b';
    await vi.advanceTimersByTimeAsync(1000 + 10); // first retry: still busy
    expect(h.store.status().pendingInit).toBe('complete');
    expect(h.store.readAuth().sessionId).toBe(planned.sessionId);
    other.release();
    await vi.advanceTimersByTimeAsync(10000);
    expect(h.store.status()).toMatchObject({ load: 'ok', pendingInit: null });
    expect(h.cs._data.lithium_auth).toMatchObject({ sessionId: planned.sessionId, refresh: 'fake-refresh-1b' });
    expect(h.store.readAuth().sessionId).toBe(planned.sessionId);
  });

  it('readSyncView does not report the planned session while the completion is pending (N9)', async () => {
    await bootBusy({ lithium_data: record(), lithium_migration: { from: 'v1', to: 1, at: 1 }, ...legacyAuth() });
    expect(h.store.readAuth().sessionId).toEqual(expect.any(String));
    expect((await h.store.readSyncView()).authSessionId).toBeNull();
    other.release();
  });

  it('an updateAuth during the pending completion completes it first, then CAS-checks the planned session', async () => {
    await bootBusy({ lithium_data: record(), lithium_migration: { from: 'v1', to: 1, at: 1 }, ...legacyAuth() });
    const planned = h.store.readAuth().sessionId;
    other.release();
    const out = h.store.updateAuth({ signedOut: true }, { expectSessionId: planned, newSession: true });
    await vi.advanceTimersByTimeAsync(50);
    expect(await out).toMatchObject({ status: 'ok' });
    expect(h.cs._data.lithium_migration).toMatchObject({ to: 3 });
    expect(h.cs._data.lithium_auth).toMatchObject({ signedOut: true, seq: 2 });
    for (const key of LEGACY_KEYS) expect(h.cs._data).not.toHaveProperty(key);
  });

  it('pending initialization writes nothing once the page failed closed during its lock wait', async () => {
    await bootBusy({ startpage_items: [link()], ...legacyAuth() });
    expect(h.store.status().pendingInit).toBe('migration');
    // The page fails closed while the retry's write waits for its lease check (A1-9).
    const realGuarded = h.client.guardedWrite;
    h.client.guardedWrite = (grants, fn) => {
      h.store.failClosed();
      return realGuarded(grants, fn);
    };
    other.release();
    await vi.advanceTimersByTimeAsync(10000);
    expect(h.store.status()).toMatchObject({ readOnlyReason: 'page-failed' });
    expect(h.writes()).toBe(0);
    expect(h.cs._data).not.toHaveProperty('lithium_data');
  });
});

describe('updateAuth (A1-6; D8, D22, §4.5)', () => {
  it('updateAuth with a stale expectSessionId is session-changed with zero writes', async () => {
    const store = await loaded({ lithium_auth: signedInRecord(), ...syncKeys() });
    expect(await store.updateAuth({ ...ACCOUNT, refresh: 'fake-refresh-1b' }, { expectSessionId: 'stale', newSession: false }))
      .toEqual({ status: 'session-changed', sessionId: 's1' });
    expect(await store.updateAuth({ signedOut: true }, { expectSessionId: null, newSession: true }))
      .toEqual({ status: 'session-changed', sessionId: 's1' });
    expect(h.writes()).toBe(0);
  });

  it('token refresh keeps the sessionId and bumps seq', async () => {
    const store = await loaded({ lithium_auth: signedInRecord(), ...syncKeys() });
    const out = await store.updateAuth({ ...ACCOUNT, refresh: 'fake-refresh-1b' }, { expectSessionId: 's1', newSession: false });
    expect(out).toEqual({ status: 'ok', sessionId: 's1' });
    expect(h.setSpy).toHaveBeenCalledTimes(1);
    expect(h.setKeys()).toEqual(['lithium_auth']); // same uid: the baseline is untouched
    expect(h.cs._data.lithium_auth).toMatchObject({ inc: 'ai', seq: 4, sessionId: 's1', refresh: 'fake-refresh-1b' });
    expect(store.readAuth()).toMatchObject({ state: 'signed-in', sessionId: 's1', refresh: 'fake-refresh-1b' });
    await flush();
    expect(authEvents()).toEqual([{ type: 'auth', source: 'self', sessionId: 's1', state: 'signed-in' }]); // D17: once
  });

  it('an equal auth write is unchanged with zero writes', async () => {
    const store = await loaded({ lithium_auth: signedInRecord() });
    expect(await store.updateAuth({ ...ACCOUNT }, { expectSessionId: 's1', newSession: false })).toEqual({ status: 'unchanged', sessionId: 's1' });
    expect(h.writes()).toBe(0);
    expect(h.events).toEqual([]);
  });

  it('sign-in with a different uid invalidates the baseline in the same set', async () => {
    const store = await loaded({ lithium_auth: signedInRecord(), ...syncKeys() });
    const out = await store.updateAuth(OTHER, { expectSessionId: 's1', newSession: true });
    expect(out.status).toBe('ok');
    expect(out.sessionId).not.toBe('s1');
    expect(h.setSpy).toHaveBeenCalledTimes(1);
    expect(h.setKeys()).toEqual(['lithium_auth', 'lithium_sync']);
    expect(h.cs._data.lithium_auth).toMatchObject({ uid: 'u2', sessionId: out.sessionId, seq: 4 });
    expect((await store.readSyncView()).view.baseline).toEqual({ kind: 'unknown' });
    expect(h.removeSpy).not.toHaveBeenCalled(); // the legacy keys go only on sign-out
  });

  it('a uid change makes the stored baseline Unknown and keeps baseUid and syncedCid', async () => {
    const store = await loaded({ lithium_auth: signedOutRecord(), ...syncKeys() });
    expect((await store.updateAuth(OTHER, { expectSessionId: 's0', newSession: true })).status).toBe('ok');
    expect(h.cs._data.lithium_sync).toEqual({ ...SYNC, seq: 2, writer: expect.any(String), baseline: { kind: 'unknown' } });
    await flush();
    // The sync record is this page's own write.
    expect(h.events.filter((e) => e.type === 'sync').map((e) => e.source)).toEqual(['self']);
  });

  it('sign-out writes signedOut, invalidates the baseline, keeps baseUid and syncedCid, then removes legacy auth keys', async () => {
    const store = await loaded({ lithium_auth: signedInRecord(), ...syncKeys(), ...legacyAuth() });
    const calls = [];
    h.setSpy.mockImplementation(async (obj) => { calls.push(['set', Object.keys(obj).sort()]); return h.cs.storage.local.set(obj); });
    h.removeSpy.mockImplementation(async (keys) => { calls.push(['remove', [...keys].sort()]); return h.cs.storage.local.remove(keys); });
    const out = await store.updateAuth({ signedOut: true }, { expectSessionId: 's1', newSession: true });
    expect(out.status).toBe('ok');
    expect(out.sessionId).not.toBe('s1');
    expect(calls).toEqual([
      ['set', ['lithium_auth', 'lithium_sync']],
      ['remove', [...LEGACY_KEYS].sort()],
    ]);
    expect(h.cs._data.lithium_auth).toEqual({ schema: 1, inc: 'ai', seq: 4, sessionId: out.sessionId, signedOut: true });
    expect(h.cs._data.lithium_sync).toMatchObject({ seq: 2, baseUid: 'u1', syncedCid: 'c3', baseline: { kind: 'unknown' } });
    for (const key of LEGACY_KEYS) expect(h.cs._data).not.toHaveProperty(key);
    expect(store.readAuth()).toEqual({ state: 'signed-out', sessionId: out.sessionId, unsupported: false });
    expect(h.client.grants()).toEqual([]);
  });

  it('a failed removal of the legacy keys is only logged: the sign-out is ok', async () => {
    const store = await loaded({ lithium_auth: signedInRecord(), ...legacyAuth() }, {
      failures: { remove: () => Promise.reject(new Error('quota')) },
    });
    expect((await store.updateAuth({ signedOut: true }, { expectSessionId: 's1', newSession: true })).status).toBe('ok');
    expect(h.cs._data.lithium_auth.signedOut).toBe(true);
    expect(h.cs._data._fb_refresh).toBeDefined();
  });

  it('re-signing into the same account after sign-out keeps baseUid', async () => {
    const store = await loaded({ lithium_auth: signedInRecord(), ...syncKeys() });
    const out = await store.updateAuth({ signedOut: true }, { expectSessionId: 's1', newSession: true });
    const back = await store.updateAuth(ACCOUNT, { expectSessionId: out.sessionId, newSession: true });
    expect(back.status).toBe('ok');
    expect(h.cs._data.lithium_auth).toMatchObject({ uid: 'u1', seq: 5, sessionId: back.sessionId });
    expect(h.cs._data.lithium_sync).toMatchObject({ baseUid: 'u1', syncedCid: 'c3', baseline: { kind: 'unknown' } });
  });

  it('sign-in and token refresh need a writable store', async () => {
    const store = await loaded({ lithium_data: record({ schema: 2 }), lithium_auth: signedInRecord() });
    expect(await store.updateAuth({ ...ACCOUNT, refresh: 'fake-refresh-1b' }, { expectSessionId: 's1', newSession: false }))
      .toEqual({ status: 'read-only', readOnlyReason: 'unsupported-schema' });
    expect(h.writes()).toBe(0);
  });

  it('sign-out is still allowed when the data record is unsupported-schema', async () => {
    const store = await loaded({ lithium_data: record({ schema: 2 }), lithium_auth: signedInRecord() });
    expect(store.status()).toMatchObject({ readOnly: true, readOnlyReason: 'unsupported-schema' });
    expect(store.readAuth()).toMatchObject({ state: 'signed-in', sessionId: 's1' });
    expect((await store.updateAuth({ signedOut: true }, { expectSessionId: 's1', newSession: true })).status).toBe('ok');
    expect(h.cs._data.lithium_auth.signedOut).toBe(true);
  });

  it('sign-out on unsupported-schema data writes lithium_auth only', async () => {
    const store = await loaded({ lithium_data: record({ schema: 2 }), lithium_auth: signedInRecord(), ...syncKeys(), ...legacyAuth() });
    await store.updateAuth({ signedOut: true }, { expectSessionId: 's1', newSession: true });
    expect(h.setSpy).toHaveBeenCalledTimes(1);
    expect(h.setKeys()).toEqual(['lithium_auth']);
    expect(h.cs._data.lithium_sync).toEqual(syncKeys().lithium_sync); // frozen data: untouched
    for (const key of LEGACY_KEYS) expect(h.cs._data).not.toHaveProperty(key);
  });

  it('sign-out is allowed on read-failed, page-failed and unsupported-schema data but not on an unsupported auth record', async () => {
    const signOut = (store, sessionId = 's1') => store.updateAuth({ signedOut: true }, { expectSessionId: sessionId, newSession: true });

    // read-failed: the load could not read; the sign-out reads under the lock (expectSessionId as the caller knew it).
    let failGet = true;
    h = bootV2(atLevel({ lithium_data: record(), lithium_auth: signedInRecord() }), {
      failures: { get: (keys, real) => (failGet ? Promise.reject(new Error('boom')) : real(keys)) },
    });
    expect(await h.store.load()).toMatchObject({ readOnlyReason: 'read-failed' });
    failGet = false;
    expect((await signOut(h.store)).status).toBe('ok');
    expect(h.cs._data.lithium_auth.signedOut).toBe(true);

    unloadStoreModule();
    loadStoreModule({ storage: createMockChromeStorage().storage });
    let store = await loaded({ lithium_auth: signedInRecord() });
    store.failClosed();
    expect(store.status().readOnlyReason).toBe('page-failed');
    expect((await signOut(store)).status).toBe('ok');

    unloadStoreModule();
    loadStoreModule({ storage: createMockChromeStorage().storage });
    store = await loaded({ lithium_data: record({ schema: 2 }), lithium_auth: signedInRecord() });
    expect((await signOut(store)).status).toBe('ok');

    unloadStoreModule();
    loadStoreModule({ storage: createMockChromeStorage().storage });
    store = await loaded({ lithium_auth: { ...signedInRecord(), schema: 2 } });
    expect(await signOut(store, null)).toMatchObject({ status: 'read-only' });
    expect(h.writes()).toBe(0);
  });

  it('a store below the migration level refuses the auth write with zero writes (keeps the v1 seed)', async () => {
    // A v1 device whose first load could not read: the page is read-failed and signed out with
    // sessionId null, and storage is still unmigrated (no lithium_migration).
    let failGet = true;
    const v1 = { startpage_items: [link()], ...legacySyncKeys(), _fb_edit_rev: 3, _fb_synced_rev: 3, ...legacyAuth() };
    h = bootV2(v1, {
      onChanged: 'chrome',
      failures: { get: (keys, real) => (failGet ? Promise.reject(new Error('boom')) : real(keys)) },
    });
    expect(await h.store.load()).toMatchObject({ readOnlyReason: 'read-failed' });
    failGet = false;
    h.setSpy.mockClear();
    h.removeSpy.mockClear();
    expect(await h.store.updateAuth({ signedOut: true }, { expectSessionId: null, newSession: true }))
      .toMatchObject({ status: 'read-only' });
    expect(h.writes()).toBe(0);
    expect(h.cs._data).not.toHaveProperty('lithium_auth');
    expect(h.cs._data).not.toHaveProperty('lithium_sync');
    expect(h.cs._data).toMatchObject(legacyAuth());
    // The next load still migrates with the trusted seed.
    const cs = h.cs;
    unloadStoreModule();
    h = bootV2(cs._data, { onChanged: 'chrome' });
    await h.store.load();
    expect(h.cs._data.lithium_sync).toMatchObject({ syncedCid: h.cs._data.lithium_data.cid, baseUid: 'u1' });
    expect(h.store.readAuth()).toMatchObject({ state: 'signed-in', uid: 'u1' });
  });

  it('sign-out is refused while the lock broker is unavailable', async () => {
    const store = await loaded({ lithium_auth: signedInRecord() });
    h.client.setUnavailable(true);
    expect(await store.updateAuth({ signedOut: true }, { expectSessionId: 's1', newSession: true })).toMatchObject({ status: 'read-only' });
    expect(h.writes()).toBe(0);
  });

  it('sign-out on a page-failed store with a pending initialization is read-only', async () => {
    vi.useFakeTimers({ now: NOW });
    h = bootV2({ lithium_data: record(), lithium_migration: { from: 'v1', to: 1, at: 1 }, ...legacyAuth() }, { waitTimeout: 100 });
    const held = h.client.acquire('data', { holderId: 'other-page' });
    await vi.advanceTimersByTimeAsync(0);
    const other = await held;
    const loading = h.store.load();
    await vi.advanceTimersByTimeAsync(100);
    expect(await loading).toMatchObject({ pendingInit: 'complete' });
    const planned = h.store.readAuth().sessionId;
    h.store.failClosed();
    other.release();
    expect(await h.store.updateAuth({ signedOut: true }, { expectSessionId: planned, newSession: true }))
      .toMatchObject({ status: 'read-only', readOnlyReason: 'page-failed' });
    await vi.advanceTimersByTimeAsync(10000);
    expect(h.writes()).toBe(0);
  });

  it('an uncertain auth write whose re-read fails is write-unknown', async () => {
    let failReads = false;
    const store = await loaded({ lithium_auth: signedInRecord() }, {
      failures: {
        get: (keys, real) => (failReads ? Promise.reject(new Error('boom')) : real(keys)),
        set: async (obj, real) => {
          for (const g of h.client.grants()) h.client.forceInvalidate(g.grantId);
          await real(obj);
          failReads = true;
        },
      },
    });
    const out = await store.updateAuth({ ...ACCOUNT, refresh: 'fake-refresh-1b' }, { expectSessionId: 's1', newSession: false });
    expect(out).toEqual({ status: 'write-unknown' });
    // The registration was revoked, so the write's own storage event (held until the frame ended)
    // is followed like another page's (A1-8, review I3); no self event.
    failReads = false;
    await flush();
    expect(store.readAuth().refresh).toBe('fake-refresh-1b');
    expect(authEvents().map((e) => e.source)).toEqual(['other-page']);
  });

  it('an uncertain auth write is ok when the re-read shows it, write-failed when it shows another', async () => {
    const lose = (after) => ({
      failures: {
        set: async (obj, real) => {
          for (const g of h.client.grants()) h.client.forceInvalidate(g.grantId);
          await real(obj);
          if (after) after();
        },
      },
    });
    let store = await loaded({ lithium_auth: signedInRecord() }, lose());
    expect(await store.updateAuth({ ...ACCOUNT, refresh: 'fake-refresh-1b' }, { expectSessionId: 's1', newSession: false }))
      .toEqual({ status: 'ok', sessionId: 's1' });
    unloadStoreModule();
    loadStoreModule({ storage: createMockChromeStorage().storage });
    store = await loaded({ lithium_auth: signedInRecord() }, lose(() => { h.cs._data.lithium_auth = signedOutRecord({ seq: 9 }); }));
    expect(await store.updateAuth({ ...ACCOUNT, refresh: 'fake-refresh-1b' }, { expectSessionId: 's1', newSession: false }))
      .toEqual({ status: 'write-failed' });
  });

  it('a lost grant before the write is lock-lost with zero writes; lock-timeout passes through', async () => {
    const store = await loaded({ lithium_auth: signedInRecord() }, {
      failures: {
        get: async (keys, real) => {
          const out = await real(keys);
          if (keys.includes('lithium_auth') && keys.includes('lithium_data')) {
            for (const g of h.client.grants()) h.client.forceInvalidate(g.grantId);
          }
          return out;
        },
      },
    });
    expect(await store.updateAuth({ signedOut: true }, { expectSessionId: 's1', newSession: true })).toEqual({ status: 'lock-lost' });
    expect(h.writes()).toBe(0);
  });

  // Stage 3a Task 2 (Task 1 carry): never alongside a load in flight, whose migration reads the
  // legacy auth keys for its trust seed (syncedCid / baseUid) and writes the auth record.
  it('updateAuth waits for a load in flight before taking the lock', async () => {
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    let held = false;
    h = bootV2({ startpage_items: [link('a')], ...legacyAuth(), ...baselineKeys(), _fb_sync_baseline_uid: 'u1', _fb_edit_rev: 1, _fb_synced_rev: 1 }, {
      onChanged: 'chrome',
      failures: { get: async (keys, real) => { if (!held) { held = true; await gate; } return real(keys); } },
    });
    const loading = h.store.load();
    await flush();
    const update = h.store.updateAuth({ signedOut: true }, { expectSessionId: null, newSession: true });
    await flush();
    expect(h.acquires).toEqual([]);

    release();
    await loading;
    // The migration wrote the signed-in record (new session) first: the stale CAS changes nothing.
    expect(await update).toMatchObject({ status: 'session-changed' });
    expect(h.cs._data.lithium_auth).toMatchObject({ uid: 'u1' });
    expect(h.cs._data.lithium_auth).not.toHaveProperty('signedOut');
    expect(h.cs._data._fb_refresh).toBe(ACCOUNT.refresh);
    expect(h.cs._data.lithium_sync.syncedCid).toBe(h.cs._data.lithium_data.cid); // trusted v1 seed
  });

  it('rejects malformed arguments', async () => {
    const store = await loaded();
    await expect(store.updateAuth({ uid: 'u1' }, { expectSessionId: null, newSession: true })).rejects.toThrow(TypeError);
    await expect(store.updateAuth(ACCOUNT, { expectSessionId: '', newSession: true })).rejects.toThrow(TypeError);
    await expect(store.updateAuth(ACCOUNT, { expectSessionId: null })).rejects.toThrow(TypeError);
    expect(h.writes()).toBe(0);
  });
});

describe('readSyncView (A1-7)', () => {
  it('readSyncView reports authSessionId from the same read', async () => {
    const store = await loaded({ lithium_auth: signedInRecord(), ...syncKeys() });
    const getSpy = vi.spyOn(h.cs.storage.local, 'get');
    expect((await store.readSyncView()).authSessionId).toBe('s1');
    expect(getSpy).toHaveBeenCalledTimes(1);
    h.cs._data.lithium_auth = signedOutRecord({ sessionId: 's7' });
    expect((await store.readSyncView()).authSessionId).toBe('s7'); // never from the cache
    expect(store.readAuth().sessionId).toBe('s1');
    h.cs._data.lithium_auth = { ...signedInRecord(), schema: 2 };
    expect((await store.readSyncView()).authSessionId).toBeNull();
  });
});

describe('auth events and refresh (A1-8; D9, D17, D21)', () => {
  const otherPageWrites = (value) => {
    const oldValue = h.cs._data.lithium_auth;
    h.cs._data.lithium_auth = value;
    h.hub.fire({ lithium_auth: { oldValue, newValue: value } });
  };

  it('a later seq of the cached inc is taken in; another inc is re-read', async () => {
    const store = await loaded({ lithium_auth: signedInRecord() });
    otherPageWrites(signedInRecord({ seq: 4, refresh: 'fake-refresh-1b' }));
    await flush();
    expect(store.readAuth()).toMatchObject({ refresh: 'fake-refresh-1b', sessionId: 's1' });
    expect(authEvents()).toEqual([{ type: 'auth', source: 'other-page', sessionId: 's1', state: 'signed-in' }]);

    h.events.length = 0;
    otherPageWrites(signedOutRecord({ inc: 'new', seq: 1, sessionId: 's5' }));
    await flush();
    expect(store.readAuth()).toEqual({ state: 'signed-out', sessionId: 's5', unsupported: false });
    expect(authEvents()).toEqual([{ type: 'auth', source: 'refresh', sessionId: 's5', state: 'signed-out' }]);
  });

  it('an auth change from another page is followed on a read-only page', async () => {
    const store = await loaded({ lithium_data: record({ schema: 2 }), lithium_auth: signedInRecord() });
    otherPageWrites(signedOutRecord({ seq: 4, sessionId: 's2' }));
    await flush();
    expect(store.readAuth()).toMatchObject({ state: 'signed-out', sessionId: 's2' });
    expect(authEvents().map((e) => e.source)).toEqual(['other-page']);

    // page-failed too, and refresh() re-reads the auth key there.
    store.failClosed();
    h.cs._data.lithium_auth = signedInRecord({ inc: 'x', seq: 1, sessionId: 's3' });
    h.events.length = 0;
    await store.refresh();
    expect(store.readAuth()).toMatchObject({ state: 'signed-in', sessionId: 's3' });
    expect(authEvents().map((e) => e.source)).toEqual(['refresh']);
  });

  it('a load whose auth view changed reports it as auth:load', async () => {
    h = bootV2(atLevel({ lithium_data: record(), lithium_auth: signedInRecord() }), { onChanged: 'chrome' });
    await h.store.load();
    expect(authEvents()).toEqual([{ type: 'auth', source: 'load', sessionId: 's1', state: 'signed-in' }]);
  });

  it('another page\'s auth write retries a pending initialization', async () => {
    vi.useFakeTimers({ now: NOW });
    h = bootV2({ lithium_data: record(), lithium_migration: { from: 'v1', to: 1, at: 1 }, ...legacyAuth() }, { waitTimeout: 100, onChanged: 'chrome' });
    const held = h.client.acquire('data', { holderId: 'other-page' });
    await vi.advanceTimersByTimeAsync(0);
    const other = await held;
    const loading = h.store.load();
    await vi.advanceTimersByTimeAsync(100);
    expect(await loading).toMatchObject({ pendingInit: 'complete' });
    // The other page completes the level first, with its own session.
    const theirs = signedInRecord({ inc: 'theirs', seq: 1, sessionId: 'their-session' });
    h.cs._data.lithium_auth = theirs;
    h.cs._data.lithium_migration = LEVEL;
    other.release();
    h.hub.fire({ lithium_auth: { oldValue: undefined, newValue: theirs } });
    await vi.advanceTimersByTimeAsync(20);
    expect(h.store.status()).toMatchObject({ load: 'ok', pendingInit: null });
    expect(h.store.readAuth().sessionId).toBe('their-session');
    expect(h.writes()).toBe(0);
  });
});
