import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createMockChromeStorage } from './helpers/mockChromeStorage.js';
import { loadStoreModule, unloadStoreModule } from './helpers/loadStoreModule.js';
import { bootV2, NOW, link, record } from './helpers/storeV2.js';
import { granted } from './helpers/syncLockWrites.js';

// Stage 3b Task 1: the sync record lithium_sync (spec §4.2 lithium_sync row, §4.3 readConsistent,
// updateSync and the invalid-sync-record row, §4.5), migration level 3 and readConsistent;
// addendum A0-2, A0-3, A1-1 .. A1-6. Token values here are fakes.

let h; // bootV2 handle

beforeEach(() => {
  loadStoreModule({ storage: createMockChromeStorage().storage }); // fixture globals
  localStorage.clear();
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(console, 'debug').mockImplementation(() => {});
});

afterEach(() => {
  vi.useRealTimers();
  unloadStoreModule();
  localStorage.clear();
  vi.restoreAllMocks();
});

const flush = async (rounds = 5) => {
  for (let i = 0; i < rounds; i += 1) await new Promise((resolve) => setTimeout(resolve, 0));
};

const RAW = '2024-05-01T10:00:00.123456Z';
const RAW_MS = Date.parse('2024-05-01T10:00:00.123Z');
const LEVEL2 = Object.freeze({ from: 'v1', to: 2, at: 1 });
const LEVEL3 = Object.freeze({ from: 'v1', to: 3, at: 1 });
const ACCOUNT = Object.freeze({ uid: 'u1', refresh: 'fake-refresh-1', email: 'a@example.test', emailVerified: true });
const auth = (over = {}) => ({ schema: 1, inc: 'ai', seq: 3, sessionId: 's1', ...ACCOUNT, writer: 'p', ...over });
const ENTRY = Object.freeze({ uid: 'u1', payloadHash: 'h1', cidAtStart: 'c2' });
const syncRecord = (over = {}) => ({
  schema: 1, inc: 'si', seq: 4, baseUid: 'u1', baseline: { kind: 'known', raw: RAW }, syncedCid: 'c2',
  pending: null, hold: null, inflight: null, writer: 'p', ...over,
});
// A pending of the stage 4 shape of the stored session (u1, s1).
const PENDING = Object.freeze({ id: 'p1', kind: 'conflict', uid: 'u1', sessionId: 's1', initiator: 'pg', at: 1, info: {} });
const VIEW = Object.freeze({
  baseline: { kind: 'known', raw: RAW }, baseUid: 'u1', syncedCid: 'c2', pending: null, hold: null, inflight: null,
});
const DEFAULT_VIEW = Object.freeze({
  baseline: { kind: 'unknown' }, baseUid: null, syncedCid: null, pending: null, hold: null, inflight: null,
});
// The stage-2 sync representation of VIEW: the v1 baseline keys, the baseline uid and the transit.
const transitKeys = (transit = {}) => ({
  _fb_cloud_update_time: RAW, _fb_cloud_sync_ts: RAW_MS, _fb_sync_baseline_uid: 'u1',
  lithium_sync_transit: { schema: 1, syncedCid: 'c2', baselineInvalid: false, ...transit },
});
const TRANSIT_KEYS = ['lithium_sync_transit', '_fb_cloud_update_time', '_fb_cloud_sync_ts', '_fb_sync_baseline_uid'];

// A loaded store at level 3 over `initial` (lithium_data record() unless given), with a storage event
// hub; the load's writes and events are cleared.
async function loaded(initial = {}, options = {}) {
  h = bootV2({
    lithium_migration: LEVEL3, lithium_data: record(), lithium_auth: auth(), lithium_sync: syncRecord(), ...initial,
  }, { onChanged: 'chrome', ...options });
  await h.store.load();
  await flush();
  h.setSpy.mockClear();
  h.removeSpy.mockClear();
  h.events.length = 0;
  h.acquires.length = 0;
  return h.store;
}

const syncEvents = () => h.events.filter((e) => e.type === 'sync');

describe('migration level 3: lithium_sync from the transit keys (A0-2, A1-1b)', () => {
  it('transit and legacy baseline keys migrate into lithium_sync (level 3) taking transit as authoritative', async () => {
    // The v1 rev keys would say "dirty, untrusted"; the transit's syncedCid wins (§8.1).
    h = bootV2({
      lithium_migration: LEVEL2, lithium_data: record(), lithium_auth: auth(), ...transitKeys(),
      _fb_edit_rev: 7, _fb_synced_rev: 2,
    });
    await h.store.load();
    const stored = h.cs._data.lithium_sync;
    expect(stored).toMatchObject({ schema: 1, seq: 1, ...VIEW });
    expect(stored.inc).toEqual(expect.any(String));
    expect(stored.writer).toEqual(expect.any(String));
    expect(h.cs._data.lithium_migration).toMatchObject({ from: 'v1', to: 3 });
    // The transit keys are frozen: read, never written (§8.2).
    for (const key of TRANSIT_KEYS) expect(h.cs._data[key]).toEqual(transitKeys()[key]);
  });

  it('baselineInvalid transit migrates to an Unknown baseline', async () => {
    h = bootV2({ lithium_migration: LEVEL2, lithium_data: record(), lithium_auth: auth(), ...transitKeys({ baselineInvalid: true }) });
    await h.store.load();
    const stored = h.cs._data.lithium_sync;
    expect(stored.baseline).toEqual({ kind: 'unknown' });
    expect(stored).toMatchObject({ baseUid: 'u1', syncedCid: 'c2' });
    expect('baselineInvalid' in stored).toBe(false);
  });

  it('a level-2 store with valid data completes lithium_sync from the transit keys on load in one set', async () => {
    h = bootV2({ lithium_migration: LEVEL2, lithium_data: record(), lithium_auth: auth(), ...transitKeys() });
    const status = await h.store.load();
    expect(status).toMatchObject({ load: 'ok', pendingInit: null, canWrite: true });
    expect(h.setSpy).toHaveBeenCalledTimes(1);
    expect(h.setKeys(0)).toEqual(['lithium_migration', 'lithium_sync']);
    expect(h.removeSpy).not.toHaveBeenCalled();
    // The view is the same before and after the completion (no false switch or baseline change).
    expect((await h.store.readSyncView()).view).toEqual(VIEW);
  });

  it('a level-3 store without lithium_sync reads the default view and writes nothing on load', async () => {
    h = bootV2({ lithium_migration: LEVEL3, lithium_data: record(), lithium_auth: auth(), ...transitKeys() });
    expect(await h.store.load()).toMatchObject({ load: 'ok', pendingInit: null });
    expect(h.writes()).toBe(0);
    expect((await h.store.readSyncView()).view).toEqual(DEFAULT_VIEW);
    expect((await h.store.readConsistent()).sync).toEqual(DEFAULT_VIEW);
  });

  it('invalid sync record yields Unknown baseline and null syncedCid without a write-back', async () => {
    for (const bad of [{ schema: 1, junk: true }, syncRecord({ baseline: { kind: 'known' } }), syncRecord({ schema: 2 }), 'x']) {
      unloadStoreModule();
      loadStoreModule({ storage: createMockChromeStorage().storage });
      h = bootV2({ lithium_migration: LEVEL3, lithium_data: record(), lithium_auth: auth(), lithium_sync: bad });
      await h.store.load();
      expect(h.writes()).toBe(0);
      expect((await h.store.readSyncView()).view).toEqual(DEFAULT_VIEW);
      const c = await h.store.readConsistent();
      expect(c.sync).toEqual(DEFAULT_VIEW);
      expect(c.clean).toBe(false);
      expect(c.descends).toBe(false);
      expect(h.cs._data.lithium_sync).toEqual(bad);
    }
  });
});

describe('the v1 migration writes lithium_sync at level 3 (A0-2, D20)', () => {
  const v1Data = () => ({
    startpage_items: [link()], startpage_engines: [], startpage_selected_engine: 'google',
    startpage_clocks: [], startpage_grid_columns: 8,
  });

  it('legacy-only storage migrates to level 3 in exactly one set', async () => {
    h = bootV2(v1Data());
    expect(await h.store.load()).toMatchObject({ load: 'ok', pendingInit: null });
    expect(h.setSpy).toHaveBeenCalledTimes(1);
    expect(h.setKeys(0)).toEqual(['lithium_auth', 'lithium_data', 'lithium_migration', 'lithium_sync']);
    expect(h.cs._data.lithium_migration).toMatchObject({ from: 'v1', to: 3 });
    expect(h.cs._data.lithium_sync).toMatchObject({ seq: 1, ...DEFAULT_VIEW });
  });

  it('a v1 store migrates to data, auth and sync at level 3 in one set without writing transit or baseline keys', async () => {
    h = bootV2({
      ...v1Data(), _fb_edit_rev: 2, _fb_synced_rev: 2, _fb_cloud_update_time: RAW, _fb_cloud_sync_ts: RAW_MS,
      _fb_uid: 'u1', _fb_refresh: 'fake-refresh-1', _fb_email: 'a@example.test', _fb_email_verified: true,
      _fb_sync_baseline_uid: 'u1',
    });
    await h.store.load();
    expect(h.setSpy).toHaveBeenCalledTimes(1);
    const set = h.setSpy.mock.calls[0][0];
    expect(Object.keys(set).sort()).toEqual(['lithium_auth', 'lithium_data', 'lithium_migration', 'lithium_sync']);
    expect(set.lithium_migration.to).toBe(3);
    // Trusted v1 (spec §8.2): the synced cid is the migrated record's own (clean).
    expect(set.lithium_sync).toMatchObject({
      baseline: { kind: 'known', raw: RAW }, baseUid: 'u1', syncedCid: set.lithium_data.cid, pending: null, hold: null, inflight: null,
    });
    expect(h.cs._data.lithium_sync_transit).toBeUndefined();
  });

  it('the baseline uid seed goes into lithium_sync.baseUid, not _fb_sync_baseline_uid', async () => {
    h = bootV2({ ...v1Data(), _fb_uid: 'u1', _fb_refresh: 'fake-refresh-1' });
    await h.store.load();
    expect(h.cs._data.lithium_sync.baseUid).toBe('u1');
    expect(h.cs._data._fb_sync_baseline_uid).toBeUndefined();
  });
});

describe('a load pending below level 3 reads the transit keys (A1-1b)', () => {
  const WAIT = 100;

  it.each([
    ['a level-2 store (pendingInit complete)', 'complete', () => ({ lithium_migration: LEVEL2, lithium_data: record(), lithium_auth: auth(), ...transitKeys() }), VIEW],
    // v1: the migration adds the trusted syncedCid (spec §8.2); baseline and baseUid stay.
    ['a v1 store (pendingInit migration)', 'migration', () => ({
      startpage_items: [link()], _fb_uid: 'u1', _fb_refresh: 'fake-refresh-1', _fb_sync_baseline_uid: 'u1',
      _fb_cloud_update_time: RAW, _fb_cloud_sync_ts: RAW_MS,
    }), { ...VIEW, syncedCid: null }, (data) => data.cid],
  ])('a level-2 device loading with lock-timeout reads its sync view from the transit keys: %s', async (_, row, seed, view, syncedAfter = () => view.syncedCid) => {
    vi.useFakeTimers({ now: NOW });
    h = bootV2(seed(), { waitTimeout: WAIT, onChanged: 'chrome' });
    const held = h.client.acquire('data', { holderId: 'other-page' });
    await vi.advanceTimersByTimeAsync(0);
    const other = await held;
    const loading = h.store.load();
    await vi.advanceTimersByTimeAsync(WAIT);
    expect(await loading).toMatchObject({ load: 'initializing', pendingInit: row });
    expect(h.writes()).toBe(0);
    expect((await h.store.readSyncView()).view).toEqual(view);
    expect((await h.store.readConsistent()).sync).toEqual(view);

    other.release();
    await vi.advanceTimersByTimeAsync(10000);
    expect(h.store.status()).toMatchObject({ load: 'ok', pendingInit: null });
    expect(h.cs._data.lithium_migration.to).toBe(3);
    expect((await h.store.readSyncView()).view).toEqual({ ...view, syncedCid: syncedAfter(h.cs._data.lithium_data) });
  });
});

describe('readConsistent (A1-3)', () => {
  it('readConsistent reads all records in one get and derives clean, descends, sessionOk, baselineValid', async () => {
    const gets = [];
    const store = await loaded({}, { failures: { get: (keys, real) => { gets.push(keys); return real(keys); } } });
    gets.length = 0;
    const c = await store.readConsistent();
    expect(gets).toHaveLength(1);
    for (const key of ['lithium_data', 'lithium_sync', 'lithium_auth', 'lithium_quarantine']) expect(gets[0]).toContain(key);
    expect(c.data).toMatchObject({ cid: 'c3', anc: ['c3', 'c2'] });
    expect(c.sync).toEqual(VIEW);
    expect(c.auth).toEqual({ state: 'signed-in', uid: 'u1', sessionId: 's1' });
    expect(c).toMatchObject({ quarantined: false, clean: false, descends: true, baselineValid: true, authPresent: true, authSessionId: 's1' });
    expect(c.sessionOk('s1')).toBe(true);
    expect(c.sessionOk('s2')).toBe(false);
    expect(c.sessionOk(null)).toBe(false);
    expect(JSON.stringify(c)).not.toContain('fake-refresh');

    h.cs._data.lithium_sync = syncRecord({ syncedCid: 'c3', baseUid: 'u2' });
    h.cs._data.lithium_quarantine = { origin: 'local', droppedCount: 1, backupKey: null, consent: null, at: 1, cloudBackupKeys: [] };
    const d = await store.readConsistent();
    expect(d).toMatchObject({ clean: true, descends: true, baselineValid: false, quarantined: true });
    h.cs._data.lithium_sync = syncRecord({ syncedCid: 'elsewhere', baseline: { kind: 'unknown' } });
    h.cs._data.lithium_auth = auth({ signedOut: true, uid: undefined, refresh: undefined, email: undefined, emailVerified: undefined, sessionId: 's0' });
    const e = await store.readConsistent();
    expect(e).toMatchObject({ clean: false, descends: false, baselineValid: false, authPresent: false, authSessionId: 's0' });
    expect(e.auth).toEqual({ state: 'signed-out', uid: null, sessionId: 's0' });
  });

  it('readConsistent reports an unusable record as null data, neither clean nor descending', async () => {
    const store = await loaded();
    h.cs._data.lithium_data = record({ schema: 2, cid: 'c2', anc: ['c2'] });
    const c = await store.readConsistent();
    expect(c).toMatchObject({ data: null, clean: false, descends: false });
  });

  it('readConsistent names the page that wrote the record (writer), null when the record is unusable', async () => {
    const store = await loaded({ lithium_data: record({ cid: 'c3', anc: ['c3', 'c2'], writer: 'page-a' }) });
    expect((await store.readConsistent()).writer).toBe('page-a');
    h.cs._data.lithium_data = record({ schema: 2, cid: 'c2', anc: ['c2'], writer: 'page-a' });
    expect((await store.readConsistent()).writer).toBeNull();
  });

  it('pristine data reads as clean', async () => {
    const store = await loaded({ lithium_data: record({ pristine: true, cid: 'p1', anc: ['p1'] }), lithium_sync: syncRecord({ syncedCid: null }) });
    const c = await store.readConsistent();
    expect(c.clean).toBe(true);
    expect(c.descends).toBe(false);
  });

  it('readConsistent rejects when the read does and never serves a cache', async () => {
    let fail = false;
    const store = await loaded({}, {
      failures: { get: (keys, real) => (fail ? Promise.reject(new Error('get failed')) : real(keys)) },
    });
    expect((await store.readConsistent()).sync.syncedCid).toBe('c2');
    fail = true;
    await expect(store.readConsistent()).rejects.toThrow('get failed');
    fail = false;
    h.cs._data.lithium_sync = syncRecord({ seq: 5, syncedCid: 'c3' });
    expect((await store.readConsistent()).sync.syncedCid).toBe('c3');
    expect(h.events).toEqual([]);
    expect(h.writes()).toBe(0);
  });
});

describe('the sync view over lithium_sync (A1-1b, m5)', () => {
  it('SyncView exposes pending, hold and inflight from 3b on', async () => {
    const store = await loaded({ lithium_sync: syncRecord({ inflight: [ENTRY] }) });
    expect((await store.readSyncView()).view).toEqual({ ...VIEW, inflight: [ENTRY] });
    let seen = null;
    const next = [ENTRY, { uid: 'u1', payloadHash: 'h2', cidAtStart: 'c3' }];
    const r = await granted(store).updateSync((v) => { seen = v; return { ...v, inflight: next }; }, { sessionId: 's1' });
    expect(seen).toEqual({ ...VIEW, inflight: [ENTRY] });
    expect(r).toEqual({ status: 'ok', view: { ...VIEW, inflight: next } });
    expect(h.setKeys(0)).toEqual(['lithium_sync']);
    expect(h.cs._data.lithium_sync).toMatchObject({ inc: 'si', seq: 5, inflight: next });
  });

  it('updateSync rejects an inflight list of more than three entries or a malformed entry', async () => {
    const store = await loaded();
    for (const inflight of [[ENTRY, ENTRY, ENTRY, ENTRY], [{ uid: 'u1', payloadHash: '' , cidAtStart: 'c2' }], ENTRY]) {
      expect(await granted(store).updateSync((v) => ({ ...v, inflight }), { sessionId: 's1' }))
        .toEqual({ status: 'aborted', reason: 'sync-view-invalid' });
    }
    expect(h.writes()).toBe(0);
  });

  it('updateSync refuses to write when either grant is invalid', async () => {
    const store = await loaded();
    const syncGrant = await h.client.acquire('sync', { holderId: 'sync-task' });
    h.client.forceInvalidate(syncGrant.grantId);
    expect(await granted(store).updateSync((v) => ({ ...v, syncedCid: null }), { sessionId: 's1', syncGrant })).toEqual({ status: 'lock-lost' });
    expect(h.writes()).toBe(0);
    syncGrant.release();

    // The data grant lost before the write is issued.
    const realAcquire = h.client.acquire;
    h.client.acquire = async (lock, opts) => {
      const g = await realAcquire(lock, opts);
      if (lock === 'data') h.client.forceInvalidate(g.grantId);
      return g;
    };
    const fresh = await realAcquire('sync', { holderId: 'sync-task-2' });
    expect(await granted(store).updateSync((v) => ({ ...v, syncedCid: null }), { sessionId: 's1', syncGrant: fresh })).toEqual({ status: 'lock-lost' });
    expect(h.writes()).toBe(0);
    fresh.release();
    expect(h.cs._data.lithium_sync).toEqual(syncRecord());
  });

  it('updateSync below level 3 is read-only', async () => {
    const store = await loaded();
    h.cs._data.lithium_migration = LEVEL2; // the level read in the lock is what counts
    const mutator = vi.fn((v) => ({ ...v, syncedCid: null }));
    expect(await granted(store).updateSync(mutator, { sessionId: 's1' })).toEqual({ status: 'read-only', readOnlyReason: null });
    expect(mutator).not.toHaveBeenCalled();
    expect(h.writes()).toBe(0);
  });

  it('replace and resetToDefaults below level 3 are read-only', async () => {
    const store = await loaded();
    h.cs._data.lithium_migration = LEVEL2;
    const sync = vi.fn((v) => v);
    expect(await granted(store).replace({ items: [] }, { expectedCid: 'c3', sync, sessionId: 's1' })).toEqual({ status: 'read-only', readOnlyReason: null });
    expect(sync).not.toHaveBeenCalled();
    expect(await granted(store).resetToDefaults({
      expectedCid: 'c3', expectedView: VIEW, sessionId: 's1', uid: 'u1', baseline: { kind: 'absent' },
    })).toEqual({ status: 'read-only', readOnlyReason: null });
    expect(h.writes()).toBe(0);
  });

  it('resetToDefaults reports view-changed when only inflight differs', async () => {
    const store = await loaded({ lithium_sync: syncRecord({ inflight: [ENTRY] }) });
    const reset = (expectedView) => granted(store).resetToDefaults({
      expectedCid: 'c3', expectedView, sessionId: 's1', uid: 'u1', baseline: { kind: 'absent' },
    });
    expect(await reset(VIEW)).toEqual({ status: 'view-changed' });
    expect(h.writes()).toBe(0);
    const r = await reset({ ...VIEW, inflight: [ENTRY] });
    expect(r.status).toBe('ok');
    expect(r.view).toEqual({ ...DEFAULT_VIEW, baseline: { kind: 'absent' }, baseUid: 'u1' });
    expect(h.cs._data.lithium_sync).toMatchObject({ inc: 'si', seq: 5, inflight: null });
  });

  it('a landing writes lithium_data and lithium_sync in one set and chains the sync record', async () => {
    const store = await loaded();
    const r = await granted(store).replace({ items: [link({ id: 'k1' })] }, {
      expectedCid: 'c3', sessionId: 's1', sync: (v) => ({ ...v, baseline: { kind: 'absent' } }),
    });
    expect(r.status).toBe('ok');
    expect(h.setKeys(0)).toEqual(['lithium_data', 'lithium_sync']);
    expect(h.cs._data.lithium_sync).toMatchObject({ inc: 'si', seq: 5, baseline: { kind: 'absent' }, syncedCid: r.cid });
    // A later commit chains its ancestor window on the syncedCid read from lithium_sync.
    await store.commit((d) => { d.grid_columns = 9; });
    expect(h.cs._data.lithium_data.anc.slice(0, 2)).toEqual([h.cs._data.lithium_data.cid, r.cid]);
    expect(await store.readConsistent()).toMatchObject({ clean: false, descends: true });
  });
});

describe('updateAuth writes lithium_sync in the same set (A0-3, A1-4)', () => {
  it('sign-out clears pending, hold and inflight in the same set and keeps baseUid and syncedCid', async () => {
    const store = await loaded({ lithium_sync: syncRecord({ pending: PENDING, hold: {}, inflight: [ENTRY] }) });
    expect((await store.updateAuth({ signedOut: true }, { expectSessionId: 's1', newSession: true })).status).toBe('ok');
    expect(h.setSpy).toHaveBeenCalledTimes(1);
    expect(h.cs._data.lithium_sync).toEqual({
      ...syncRecord(), seq: 5, writer: expect.any(String), baseline: { kind: 'unknown' }, pending: null, hold: null, inflight: null,
    });
  });

  it('sign-out clears inflight in the same set', async () => {
    const store = await loaded({ lithium_sync: syncRecord({ inflight: [ENTRY] }) });
    await store.updateAuth({ signedOut: true }, { expectSessionId: 's1', newSession: true });
    expect(h.setKeys(0)).toEqual(['lithium_auth', 'lithium_sync']);
    expect(h.setSpy.mock.calls[0][0].lithium_sync.inflight).toBeNull();
  });

  it('a sign-in to another uid flags the baseline Unknown and keeps syncedCid', async () => {
    const store = await loaded({ lithium_sync: syncRecord({ inflight: [ENTRY] }) });
    const r = await store.updateAuth(
      { uid: 'u2', refresh: 'fake-refresh-2', email: 'b@example.test', emailVerified: true },
      { expectSessionId: 's1', newSession: true },
    );
    expect(r.status).toBe('ok');
    expect(h.setKeys(0)).toEqual(['lithium_auth', 'lithium_sync']);
    expect(h.cs._data.lithium_sync).toMatchObject({
      seq: 5, baseline: { kind: 'unknown' }, baseUid: 'u1', syncedCid: 'c2', inflight: [ENTRY],
    });
  });

  it('an inflight of another uid never matches', async () => {
    // A3-4 matches only entries with entry.uid === the signed-in uid: after a switch the kept entries
    // still name the account they were sent for, so the in-lock read never pairs them with the new one.
    const store = await loaded({ lithium_sync: syncRecord({ inflight: [ENTRY] }) });
    await store.updateAuth(
      { uid: 'u2', refresh: 'fake-refresh-2', email: 'b@example.test', emailVerified: true },
      { expectSessionId: 's1', newSession: true },
    );
    const c = await store.readConsistent();
    expect(c.auth.uid).toBe('u2');
    expect(c.sync.inflight).toEqual([ENTRY]);
    expect(c.sync.inflight.filter((e) => e.uid === c.auth.uid)).toEqual([]);
  });

  it('a token refresh of the same uid leaves lithium_sync alone', async () => {
    const store = await loaded();
    const r = await store.updateAuth({ ...ACCOUNT, refresh: 'fake-refresh-1b' }, { expectSessionId: 's1', newSession: false });
    expect(r.status).toBe('ok');
    expect(h.setKeys(0)).toEqual(['lithium_auth']);
  });

  it('sign-out on frozen data writes lithium_auth only', async () => {
    const store = await loaded({ lithium_data: record({ schema: 2 }) });
    expect(store.status()).toMatchObject({ readOnly: true, readOnlyReason: 'unsupported-schema' });
    expect((await store.updateAuth({ signedOut: true }, { expectSessionId: 's1', newSession: true })).status).toBe('ok');
    expect(h.setKeys(0)).toEqual(['lithium_auth']);
    expect(h.cs._data.lithium_sync).toEqual(syncRecord());
  });
});

describe('sync events and refresh (A1-5)', () => {
  it('a sync write is reported self by (inc, seq) and a failed one is not', async () => {
    let failNext = false;
    const store = await loaded({}, {
      failures: {
        set: async (obj, real) => {
          if (!failNext) return real(obj);
          failNext = false;
          await real(obj); // lands, but the call reports a failure
          throw new Error('set failed');
        },
      },
    });
    expect((await granted(store).updateSync((v) => ({ ...v, syncedCid: 'c3' }), { sessionId: 's1' })).status).toBe('ok');
    await flush();
    expect(syncEvents()).toEqual([{ type: 'sync', source: 'self' }]);
    h.events.length = 0;

    failNext = true;
    expect((await granted(store).updateSync((v) => ({ ...v, syncedCid: null }), { sessionId: 's1' })).status).toBe('write-failed');
    await flush();
    expect(syncEvents()).toEqual([{ type: 'sync', source: 'other-page' }]);
  });

  it('another page\'s sync write is reported other-page, an unchanged one is dropped', async () => {
    await loaded({}, { onChanged: 'firefox' });
    h.hub.fire({ lithium_sync: { oldValue: syncRecord(), newValue: syncRecord({ seq: 5, syncedCid: 'c3' }) } });
    h.hub.fire({ lithium_sync: { oldValue: syncRecord({ seq: 5 }), newValue: syncRecord({ seq: 5 }) } });
    await flush();
    expect(syncEvents()).toEqual([{ type: 'sync', source: 'other-page' }]);
  });

  it('refresh re-reads lithium_sync and reports a changed view', async () => {
    const store = await loaded();
    h.cs._data.lithium_sync = syncRecord({ seq: 5, syncedCid: 'c3' }); // no storage event
    await store.refresh();
    expect(syncEvents()).toEqual([{ type: 'sync', source: 'refresh' }]);
    h.events.length = 0;
    await store.refresh();
    expect(syncEvents()).toEqual([]);
  });

  it('refresh after an own sync write reports nothing', async () => {
    const store = await loaded();
    await granted(store).updateSync((v) => ({ ...v, syncedCid: 'c3' }), { sessionId: 's1' });
    await flush();
    h.events.length = 0;
    await store.refresh();
    expect(syncEvents()).toEqual([]);
  });
});

// Task 1 review 1 (I1, m1, m3, m4).
// A later integer schema, or one that is not an integer at all (a value this build cannot have
// written), is not this build's to rewrite.
describe.each([2, 1.5, '1', '2'])('a lithium_sync of schema %j fails closed', (schema) => {
  const FUTURE = () => syncRecord({ schema, extra: 'future' });

  it('is unsupported, not merely invalid', () => {
    expect(globalThis.LithiumRecords.isUnsupportedSyncRecord(FUTURE())).toBe(true);
  });

  it('reads the default view and updateSync is read-only with zero writes', async () => {
    const store = await loaded({ lithium_sync: FUTURE() });
    expect((await store.readSyncView()).view).toEqual(DEFAULT_VIEW);
    expect((await store.readConsistent()).sync).toEqual(DEFAULT_VIEW);
    const mutator = vi.fn((v) => ({ ...v, baseUid: 'u1' }));
    expect(await granted(store).updateSync(mutator, { sessionId: 's1' })).toEqual({ status: 'read-only', readOnlyReason: null });
    expect(mutator).not.toHaveBeenCalled();
    expect(h.writes()).toBe(0);
    expect(h.cs._data.lithium_sync).toEqual(FUTURE());
  });

  it('replace and resetToDefaults are read-only with zero writes', async () => {
    const store = await loaded({ lithium_sync: FUTURE() });
    const sync = vi.fn((v) => v);
    expect(await granted(store).replace({ items: [] }, { expectedCid: 'c3', sync, sessionId: 's1' })).toEqual({ status: 'read-only', readOnlyReason: null });
    expect(sync).not.toHaveBeenCalled();
    expect(await granted(store).resetToDefaults({
      expectedCid: 'c3', expectedView: DEFAULT_VIEW, sessionId: 's1', uid: 'u1', baseline: { kind: 'absent' },
    })).toEqual({ status: 'read-only', readOnlyReason: null });
    expect(h.writes()).toBe(0);
    expect(h.cs._data.lithium_sync).toEqual(FUTURE());
  });

  it('a sign-out writes lithium_auth only', async () => {
    const store = await loaded({ lithium_sync: FUTURE() });
    expect((await store.updateAuth({ signedOut: true }, { expectSessionId: 's1', newSession: true })).status).toBe('ok');
    expect(h.setKeys(0)).toEqual(['lithium_auth']);
    expect(h.cs._data.lithium_sync).toEqual(FUTURE());
  });

  it('a sign-in to another uid writes lithium_auth only', async () => {
    const store = await loaded({ lithium_sync: FUTURE() });
    const r = await store.updateAuth(
      { uid: 'u2', refresh: 'fake-refresh-2', email: 'b@example.test', emailVerified: true },
      { expectSessionId: 's1', newSession: true },
    );
    expect(r.status).toBe('ok');
    expect(h.setKeys(0)).toEqual(['lithium_auth']);
    expect(h.cs._data.lithium_sync).toEqual(FUTURE());
  });
});

describe('a lithium_sync without a schema is invalid, not unsupported', () => {
  it.each([undefined, null, 0, -1])('schema %j: rewritten by the next sync write', async (schema) => {
    const bad = syncRecord({ schema });
    expect(globalThis.LithiumRecords.isUnsupportedSyncRecord(bad)).toBe(false);
    const store = await loaded({ lithium_sync: bad });
    expect((await store.readSyncView()).view).toEqual(DEFAULT_VIEW);
    expect((await granted(store).updateSync((v) => ({ ...v, baseUid: 'u1' }), { sessionId: 's1' })).status).toBe('ok');
    expect(h.cs._data.lithium_sync).toMatchObject({ schema: 1, baseUid: 'u1' });
  });
});

describe('a pending completion wakes on another page\'s sync write (review 1 m1)', () => {
  it('another page completing level 3 (lithium_sync and lithium_migration only) retries the pending init', async () => {
    const WAIT = 100;
    vi.useFakeTimers({ now: NOW });
    h = bootV2({ lithium_migration: LEVEL2, lithium_data: record(), lithium_auth: auth(), ...transitKeys() }, { waitTimeout: WAIT, onChanged: 'chrome' });
    const held = h.client.acquire('data', { holderId: 'other-page' });
    await vi.advanceTimersByTimeAsync(0);
    const other = await held;
    const loading = h.store.load();
    await vi.advanceTimersByTimeAsync(WAIT);
    expect(await loading).toMatchObject({ load: 'initializing', pendingInit: 'complete' });

    // The other page's completion: no lithium_data or lithium_auth in its set.
    const sync = syncRecord({ inc: 'other-inc', seq: 1 });
    h.cs._data.lithium_sync = sync;
    h.cs._data.lithium_migration = LEVEL3;
    other.release();
    h.hub.fire({ lithium_sync: { oldValue: undefined, newValue: sync }, lithium_migration: { oldValue: LEVEL2, newValue: LEVEL3 } });
    await vi.advanceTimersByTimeAsync(50); // well before the first backoff retry (1000 ms)

    expect(h.store.status()).toMatchObject({ load: 'ok', pendingInit: null });
    expect(h.cs._data.lithium_sync).toEqual(sync);
  });
});

describe('mutators merge over the read view (review 1 m3)', () => {
  it('an updateSync mutator that omits inflight keeps it; an explicit null clears it', async () => {
    const store = await loaded({ lithium_sync: syncRecord({ inflight: [ENTRY], pending: PENDING }) });
    expect((await granted(store).updateSync(() => ({ baseline: { kind: 'absent' } }), { sessionId: 's1' })).status).toBe('ok');
    expect(h.cs._data.lithium_sync).toMatchObject({ baseline: { kind: 'absent' }, baseUid: 'u1', syncedCid: 'c2', inflight: [ENTRY], pending: PENDING });
    expect((await granted(store).updateSync(() => ({ inflight: null }), { sessionId: 's1' })).status).toBe('ok');
    expect(h.cs._data.lithium_sync).toMatchObject({ inflight: null, pending: PENDING });
  });

  it('a field set to undefined is kept like an omitted one; only null clears', async () => {
    const store = await loaded({ lithium_sync: syncRecord({ inflight: [ENTRY], pending: PENDING }) });
    const { baseline } = h.cs._data.lithium_sync;
    const r = await granted(store).updateSync((v) => ({ ...v, syncedCid: undefined, baseUid: undefined, inflight: undefined, baseline: undefined }), { sessionId: 's1' });
    expect(r.status).toBe('ok');
    expect(h.cs._data.lithium_sync).toMatchObject({ baseline, baseUid: 'u1', syncedCid: 'c2', inflight: [ENTRY], pending: PENDING });
    expect(globalThis.LithiumMigrate.mergeSyncView({ a: 1, b: 2 }, { a: undefined, b: null })).toEqual({ a: 1, b: null });
  });

  it('a replace sync callback that omits inflight keeps it', async () => {
    const store = await loaded({ lithium_sync: syncRecord({ inflight: [ENTRY] }) });
    const r = await granted(store).replace({ items: [] }, { expectedCid: 'c3', sessionId: 's1', sync: () => ({ baseline: { kind: 'absent' } }) });
    expect(r.status).toBe('ok');
    expect(h.cs._data.lithium_sync).toMatchObject({ baseline: { kind: 'absent' }, baseUid: 'u1', inflight: [ENTRY], syncedCid: r.cid });
  });

  it('a replace sync callback that sets a field to undefined keeps it', async () => {
    const store = await loaded({ lithium_sync: syncRecord({ inflight: [ENTRY] }) });
    const r = await granted(store).replace({ items: [] }, { expectedCid: 'c3', sessionId: 's1', sync: (v) => ({ ...v, baseUid: undefined, inflight: undefined }) });
    expect(r.status).toBe('ok');
    expect(h.cs._data.lithium_sync).toMatchObject({ baseUid: 'u1', inflight: [ENTRY], syncedCid: r.cid });
  });

  it('a mutator result that is not an object is still refused', async () => {
    const store = await loaded();
    expect(await granted(store).updateSync(() => null, { sessionId: 's1' })).toEqual({ status: 'aborted', reason: 'sync-view-invalid' });
    expect(h.writes()).toBe(0);
  });
});

describe('a stored lithium_sync: null below level 3 reads as absent (review 1 m4)', () => {
  it('the view falls back to the transit keys and the completion writes lithium_sync from them', async () => {
    const read = { lithium_migration: LEVEL2, lithium_sync: null, ...transitKeys() };
    expect(globalThis.LithiumMigrate.syncViewFromRead(read)).toEqual(VIEW);
    h = bootV2({ lithium_migration: LEVEL2, lithium_data: record(), lithium_auth: auth(), ...transitKeys(), lithium_sync: null });
    await h.store.load();
    expect(h.cs._data.lithium_migration.to).toBe(3);
    expect(h.cs._data.lithium_sync).toMatchObject({ schema: 1, ...VIEW });
  });
});

// store-s3b-minors.md item 1 (stage 4 Task 0, plan addendum B-6): updateSync's uncertain-sync path,
// a write that was issued and resolved after the sync grant was lost. The re-read decides.
describe('updateSync settles a write issued before the sync grant was lost (uncertain-sync)', () => {
  // The lithium_sync set lands without a storage event (fired by hand below), `meanwhile` then
  // runs (another page's write), and the sync grant is invalidated before the set resolves.
  async function uncertainUpdate({ meanwhile = () => {} } = {}) {
    let syncGrant = null;
    const store = await loaded({}, {
      failures: {
        set: async (obj, realSet) => {
          if (!obj.lithium_sync || !syncGrant) return realSet(obj);
          Object.assign(h.cs._data, JSON.parse(JSON.stringify(obj)));
          meanwhile();
          h.client.forceInvalidate(syncGrant.grantId);
          return undefined;
        },
      },
    });
    const prev = h.cs._data.lithium_sync;
    const out = await store.withSyncLock((g) => {
      syncGrant = g;
      return store.updateSync(() => ({ syncedCid: 'c3' }), { sessionId: 's1', syncGrant: g });
    });
    expect(out.status).toBe('ok');
    return { result: out.value, prev, written: { ...prev, seq: prev.seq + 1, syncedCid: 'c3', writer: expect.any(String) } };
  }

  it('a re-read showing the written view is ok and keeps the own-write key', async () => {
    const { result, prev, written } = await uncertainUpdate();
    expect(result).toEqual({ status: 'ok', view: { ...VIEW, syncedCid: 'c3' } });
    expect(h.cs._data.lithium_sync).toEqual(written);
    h.hub.fire({ lithium_sync: { oldValue: prev, newValue: h.cs._data.lithium_sync } });
    await flush();
    expect(h.eventNames()).toEqual(['sync:self']);
  });

  it('a re-read showing another view is write-unknown and revokes the own-write key', async () => {
    const other = syncRecord({ seq: 9, syncedCid: 'c9' });
    let landed = null;
    const { result } = await uncertainUpdate({
      meanwhile: () => {
        landed = h.cs._data.lithium_sync;
        h.cs._data.lithium_sync = other;
      },
    });
    expect(result).toEqual({ status: 'write-unknown' });
    expect(h.cs._data.lithium_sync).toEqual(other);
    // The event of the set that landed is no longer taken for this page's own.
    h.hub.fire({ lithium_sync: { oldValue: syncRecord(), newValue: landed } });
    await flush();
    expect(h.eventNames()).toEqual(['sync:other-page']);
  });
});
