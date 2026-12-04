import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createMockChromeStorage } from './helpers/mockChromeStorage.js';
import { loadStoreModule, unloadStoreModule } from './helpers/loadStoreModule.js';
import { bootV2, NOW, link, defaults, record, atLevel } from './helpers/storeV2.js';
import { authRecord } from './helpers/seedStoreRecords.js';
import { granted } from './helpers/syncLockWrites.js';

// Stage 2 Task 8: replace (landing), updateSync and readSyncView (spec §4.3, §4.6 落地行, §17 rows 10,
// 23, 24, 31; D5a, D10; review I7, m6; addendum A rows 1–2, M-2 row, m6 row; rulings F9, F21).

const RAW = '2024-06-01T00:00:00.123456Z';
const RAW_MS = Date.parse('2024-06-01T00:00:00Z') + 123;
const RAW2 = '2024-07-01T00:00:00.5Z';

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

async function loaded(initial, options) {
  h = bootV2(atLevel({ lithium_data: record(), ...initial }), options);
  await h.store.load();
  h.setSpy.mockClear();
  h.removeSpy.mockClear();
  h.events.length = 0;
  h.acquires.length = 0;
  return h.store;
}

const cloudFields = () => ({ ...defaults(), items: [link({ id: 'k1', name: 'Cloud' })], grid_columns: 7 });
const known = (raw = RAW) => ({ kind: 'known', raw });
// The sync record lithium_sync (stage 3b Task 1) and a full SyncView over the stage-2 fields.
const syncRec = (over = {}) => ({
  schema: 1, inc: 'si', seq: 1, baseUid: null, baseline: { kind: 'unknown' }, syncedCid: null,
  pending: null, hold: null, inflight: null, writer: 'p', ...over,
});
const syncKeys = (over) => ({ lithium_sync: syncRec(over) });
const fullView = (v) => ({ pending: null, hold: null, inflight: null, ...v });
const adopt = (raw, uid = 'u1') => (view) => ({ ...view, baseline: known(raw), baseUid: uid });
const stored = () => h.cs._data.lithium_data;

describe('replace (landing)', () => {
  it('replace with a moved cid is local-changed with zero writes (D10)', async () => {
    const store = await loaded();
    const sync = vi.fn((v) => v);
    expect(await granted(store).replace(cloudFields(), { sessionId: null, expectedCid: 'c2', sync })).toEqual({ status: 'local-changed', cid: 'c3' });
    expect(sync).not.toHaveBeenCalled();
    expect(h.writes()).toBe(0);
    expect(h.events).toEqual([]);
  });

  it('replace writes data and sync view in one set', async () => {
    const store = await loaded(syncKeys({ syncedCid: 'c2' }));
    let prevView;
    const result = await granted(store).replace(cloudFields(), {
      sessionId: null,
      expectedCid: 'c3',
      sync: (view) => { prevView = view; return adopt(RAW)(view); },
    });

    expect(result).toEqual({ status: 'ok', cid: stored().cid });
    expect(prevView).toEqual(fullView({ baseline: { kind: 'unknown' }, baseUid: null, syncedCid: 'c2' }));
    expect(Object.isFrozen(prevView.baseline)).toBe(true);
    expect(h.setSpy).toHaveBeenCalledTimes(1);
    expect(h.setKeys()).toEqual(['lithium_data', 'lithium_sync']);
    expect(stored()).toMatchObject({ inc: 'inc0', rev: 4, base: 'c3', pristine: false, fields: cloudFields() });
    expect(stored().anc.slice(0, 3)).toEqual([result.cid, 'c3', 'c2']);
    expect(h.cs._data.lithium_sync).toEqual({
      ...syncRec(), seq: 2, writer: expect.any(String), baseline: known(RAW), baseUid: 'u1', syncedCid: result.cid,
    });
    expect(h.events).toEqual([{ type: 'data', source: 'self', kind: 'landing', cid: result.cid }]);
  });

  it('replace with syntheticCloud yields a dirty descendant', async () => {
    const store = await loaded();
    const result = await granted(store).replace(cloudFields(), { sessionId: null, expectedCid: 'c3', sync: adopt(RAW), syntheticCloud: true });
    expect(result.status).toBe('ok');
    const rec = stored();
    expect(rec.anc).toHaveLength(2);
    expect(rec.anc[0]).toBe(rec.cid);
    const synthetic = rec.anc[1];
    expect(synthetic).not.toBe('c3');
    expect(h.cs._data.lithium_sync.syncedCid).toBe(synthetic);
    expect((await store.readSyncView()).view.syncedCid).toBe(synthetic);
  });

  it('snapshot reflects a cloud landing (addendum m6 row)', async () => {
    const store = await loaded();
    const result = await granted(store).replace(cloudFields(), { sessionId: null, expectedCid: 'c3', sync: adopt(RAW) });
    expect(store.snapshot()).toMatchObject({ cid: result.cid, rev: 4, fields: cloudFields() });
  });

  it('a replace over an invalid record aborts with zero writes; a failing sync callback aborts too', async () => {
    const store = await loaded();
    h.cs._data.lithium_data = { schema: 1, cid: 'c3' };
    expect(await granted(store).replace(cloudFields(), { sessionId: null, expectedCid: 'c3', sync: (v) => v })).toEqual({ status: 'aborted', reason: 'record-invalid' });
    expect(h.writes()).toBe(0);
    await store.load(); // the reload the abort started
    h.setSpy.mockClear();
    const cid = store.snapshot().cid;
    expect(await granted(store).replace(cloudFields(), { sessionId: null, expectedCid: cid, sync: () => { throw new Error('bug'); } }))
      .toEqual({ status: 'aborted', reason: 'sync-view-invalid' });
    expect(await granted(store).replace(cloudFields(), { sessionId: null, expectedCid: cid, sync: () => ({ baseline: { kind: 'known', raw: 'nope' } }) }))
      .toEqual({ status: 'aborted', reason: 'sync-view-invalid' });
    expect(h.writes()).toBe(0);
  });

  it('a sync grant lends its holderId and joins the write; an out-of-order grant is aborted(lock-order)', async () => {
    const store = await loaded();
    const syncGrant = await h.client.acquire('sync', { holderId: 'sync-holder' });
    let grantsAtSet;
    h.setSpy.mockImplementation(async (obj) => {
      grantsAtSet = h.client.grants().map((g) => `${g.lock}:${g.holderId}`).sort();
      return h.cs.storage.local.set(obj);
    });
    expect(await granted(store).replace(cloudFields(), { sessionId: null, expectedCid: 'c3', sync: (v) => v, syncGrant })).toMatchObject({ status: 'ok' });
    expect(grantsAtSet).toEqual(['data:sync-holder', 'sync:sync-holder']);
    syncGrant.release();

    // Holding data under a holderId, then asking data again under it: the lock client refuses.
    const dataGrant = await h.client.acquire('data', { holderId: 'h2' });
    const result = await granted(store).replace(cloudFields(), { sessionId: null, expectedCid: store.snapshot().cid, sync: (v) => v, syncGrant: dataGrant });
    expect(result).toEqual({ status: 'aborted', reason: 'lock-order' });
    dataGrant.release();
  });
});

describe('cloud lossy landing (addendum A rows 1–2; spec §17 rows 23, 24, 31; ruling F21)', () => {
  const cloudRaw = { items: [link({ id: 'k1' }), { id: 'x', type: 'mystery' }], format_version: 1 };

  it('cloud lossy landing writes backup, quarantine and data in one set', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(NOW);
    const store = await loaded();
    const result = await granted(store).replace(cloudFields(), {
      sessionId: null,
      expectedCid: 'c3', sync: adopt(RAW), quarantine: { droppedCount: 1, raw: cloudRaw },
    });
    expect(result.status).toBe('ok');
    const backupKey = `lithium_backup_${NOW}`;
    expect(h.setSpy).toHaveBeenCalledTimes(1);
    expect(h.setKeys()).toEqual(expect.arrayContaining([backupKey, 'lithium_quarantine', 'lithium_data', 'lithium_sync']));
    expect(h.cs._data[backupKey]).toEqual(cloudRaw);
    expect(h.cs._data.lithium_quarantine).toEqual({
      origin: 'cloud', droppedCount: 1, backupKey, consent: null, at: NOW, cloudBackupKeys: [],
    });
    expect(store.status().quarantined).toBe(true);
    expect(store.quarantine.get()).toMatchObject({ origin: 'cloud', backupKey });
    expect(h.eventNames()).toEqual(['data:self', 'quarantine']);
  });

  it('cloud lossy landing set failure writes nothing and does not adopt the baseline', async () => {
    const before = syncKeys({ baseline: known(RAW2), syncedCid: 'c3' });
    const store = await loaded(before, { failures: { set: () => Promise.reject(new Error('quota')) } });
    const snapshotBefore = store.snapshot();
    const result = await granted(store).replace(cloudFields(), {
      sessionId: null,
      expectedCid: 'c3', sync: adopt(RAW), quarantine: { droppedCount: 1, raw: cloudRaw },
    });
    expect(result).toEqual({ status: 'write-failed' });
    expect(Object.keys(h.cs._data).filter((k) => k.startsWith('lithium_backup_'))).toEqual([]);
    expect(h.cs._data.lithium_quarantine).toBeUndefined();
    expect(h.cs._data).toMatchObject(before);
    expect((await store.readSyncView()).view.baseline).toEqual(known(RAW2));
    expect(store.snapshot()).toBe(snapshotBefore);
    expect(store.status().quarantined).toBe(false);
    expect(h.events).toEqual([]);
  });

  it('replace over a pending quarantine keeps its fields and appends the cloud backup key', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(NOW);
    const pending = { origin: 'local', droppedCount: 2, backupKey: 'lithium_backup_1', consent: null, at: 1, cloudBackupKeys: ['lithium_backup_5'] };
    const store = await loaded({ lithium_quarantine: pending, lithium_backup_1: { a: 1 } });
    expect(await granted(store).replace(cloudFields(), {
      sessionId: null,
      expectedCid: 'c3', sync: adopt(RAW), quarantine: { droppedCount: 9, raw: cloudRaw },
    })).toMatchObject({ status: 'ok' });
    expect(h.cs._data.lithium_quarantine).toEqual({ ...pending, cloudBackupKeys: ['lithium_backup_5', `lithium_backup_${NOW}`] });
    expect(store.quarantine.get().cloudBackupKeys).toEqual(['lithium_backup_5', `lithium_backup_${NOW}`]);
    expect(h.eventNames()).toEqual(['data:self', 'quarantine']);
  });

  it('cloudBackupKeys keeps the latest three references', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(NOW);
    const pending = { origin: 'cloud', droppedCount: 1, backupKey: 'lithium_backup_1', consent: null, at: 1, cloudBackupKeys: ['b2', 'b3', 'b4'] };
    const store = await loaded({ lithium_quarantine: pending });
    await granted(store).replace(cloudFields(), { sessionId: null, expectedCid: 'c3', sync: adopt(RAW), quarantine: { droppedCount: 1, raw: cloudRaw } });
    expect(h.cs._data.lithium_quarantine.cloudBackupKeys).toEqual(['b3', 'b4', `lithium_backup_${NOW}`]);
    expect(h.cs._data.b2).toBeUndefined(); // never existed here; nothing is deleted either way
  });

  it('a consented record is replaced by a new cloud record', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(NOW);
    const consented = { origin: 'local', droppedCount: 2, backupKey: 'lithium_backup_1', consent: { at: 2, rawHash: 'h' }, at: 1, cloudBackupKeys: [] };
    const store = await loaded({ lithium_quarantine: consented });
    await granted(store).replace(cloudFields(), { sessionId: null, expectedCid: 'c3', sync: adopt(RAW), quarantine: { droppedCount: 4, raw: cloudRaw } });
    expect(h.cs._data.lithium_quarantine).toEqual({
      origin: 'cloud', droppedCount: 4, backupKey: `lithium_backup_${NOW}`, consent: null, at: NOW, cloudBackupKeys: [],
    });
  });

  it('backup keys generated in the same ms on two pages never collide', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(NOW);
    const store = await loaded({ [`lithium_backup_${NOW}`]: { other: true } });
    await granted(store).replace(cloudFields(), { sessionId: null, expectedCid: 'c3', sync: adopt(RAW), quarantine: { droppedCount: 1, raw: cloudRaw } });
    expect(h.cs._data[`lithium_backup_${NOW}`]).toEqual({ other: true });
    expect(h.cs._data.lithium_quarantine.backupKey).toBe(`lithium_backup_${NOW + 1}`);
    expect(h.cs._data[`lithium_backup_${NOW + 1}`]).toEqual(cloudRaw);
  });
});

describe('updateSync and readSyncView (spec §17 row 10; ruling F9)', () => {
  it('updateSync writes lithium_sync in one set on the read inc and seq', async () => {
    const store = await loaded(syncKeys({ syncedCid: 'c2', seq: 6 }));
    const result = await granted(store).updateSync((view) => ({ ...view, baseline: known(RAW), baseUid: 'u1', syncedCid: 'c3' }), { sessionId: null });
    const view = fullView({ baseline: known(RAW), baseUid: 'u1', syncedCid: 'c3' });
    expect(result).toEqual({ status: 'ok', view });
    expect(h.setSpy).toHaveBeenCalledTimes(1);
    expect(h.setKeys()).toEqual(['lithium_sync']);
    expect(h.cs._data.lithium_sync).toEqual({ ...syncRec({ ...view, seq: 7 }), writer: expect.any(String) });
    expect(await store.readSyncView()).toEqual({ view, authPresent: false, authSessionId: null });
    expect(stored().cid).toBe('c3'); // the data record is untouched
  });

  it('an Unknown or Absent baseline is stored as such; no stage-2 key is written', async () => {
    const store = await loaded(syncKeys({ baseline: known(RAW) }));
    await granted(store).updateSync((view) => ({ ...view, baseline: { kind: 'unknown' } }), { sessionId: null });
    expect(h.cs._data.lithium_sync.baseline).toEqual({ kind: 'unknown' });
    expect((await store.readSyncView()).view.baseline).toEqual({ kind: 'unknown' });

    await granted(store).updateSync((view) => ({ ...view, baseline: { kind: 'absent' } }), { sessionId: null });
    expect(h.cs._data.lithium_sync.baseline).toEqual({ kind: 'absent' });
    expect((await store.readSyncView()).view.baseline).toEqual({ kind: 'absent' });
    for (const key of ['lithium_sync_transit', '_fb_cloud_update_time', '_fb_cloud_sync_ts', '_fb_sync_baseline_uid']) {
      expect(h.cs._data).not.toHaveProperty(key);
    }
  });

  it('updateSync: a throwing mutator or an invalid view is aborted with zero writes', async () => {
    const store = await loaded();
    expect(await granted(store).updateSync(() => { throw new Error('bug'); }, { sessionId: null })).toEqual({ status: 'aborted', reason: 'mutator-threw' });
    expect(await granted(store).updateSync(() => undefined, { sessionId: null })).toEqual({ status: 'aborted', reason: 'sync-view-invalid' });
    expect(await granted(store).updateSync((v) => ({ ...v, baseline: { kind: 'later' } }), { sessionId: null })).toEqual({ status: 'aborted', reason: 'sync-view-invalid' });
    expect(h.writes()).toBe(0);
  });

  it('updateSync is refused on a read-only page and reports a failed write', async () => {
    let store = await loaded({ lithium_data: record({ schema: 2 }) });
    expect(await granted(store).updateSync((v) => v, { sessionId: null })).toEqual({ status: 'read-only', readOnlyReason: 'unsupported-schema' });
    unloadStoreModule();
    loadStoreModule({ storage: createMockChromeStorage().storage }); // fixture globals
    store = await loaded({}, { failures: { set: () => Promise.reject(new Error('quota')) } });
    expect(await granted(store).updateSync((v) => v, { sessionId: null })).toEqual({ status: 'write-failed' });
  });

  it('readSyncView reads once, with the I1 check and authPresent', async () => {
    const store = await loaded({ ...syncKeys({ baseline: known('2024-06-01T00:00:00'), baseUid: 'u1' }), lithium_auth: authRecord({ sessionId: 's1' }) });
    const getSpy = vi.spyOn(h.cs.storage.local, 'get');
    expect(await store.readSyncView()).toEqual({
      view: fullView({ baseline: { kind: 'unknown' }, baseUid: 'u1', syncedCid: null }), // raw does not parse: Unknown
      authPresent: true,
      authSessionId: 's1',
    });
    expect(getSpy).toHaveBeenCalledTimes(1);
    h.cs._data.lithium_sync = syncRec({ baseline: known(RAW), baseUid: 'u1', seq: 2 });
    expect((await store.readSyncView()).view.baseline).toEqual(known(RAW)); // never from a cache
  });

  it('below level 3 readSyncView reads the stage-2 keys with the I1 check (A1-1b)', async () => {
    const store = await loaded({ lithium_auth: authRecord({ sessionId: 's1' }) });
    Object.assign(h.cs._data, {
      lithium_migration: { from: 'v1', to: 2, at: 1 }, _fb_cloud_update_time: RAW, _fb_cloud_sync_ts: RAW_MS + 1, _fb_sync_baseline_uid: 'u1',
    });
    expect((await store.readSyncView()).view).toEqual(fullView({ baseline: { kind: 'unknown' }, baseUid: 'u1', syncedCid: null }));
    h.cs._data._fb_cloud_sync_ts = RAW_MS;
    expect((await store.readSyncView()).view.baseline).toEqual(known(RAW));
  });

  // Stage 3a Task 2 (A1-7): authPresent is a signed-in lithium_auth; the legacy keys are not read.
  it.each([
    ['legacy auth keys only', { _fb_refresh: 'r', _fb_uid: 'u1' }, false, null],
    ['a signed-out lithium_auth', { lithium_auth: authRecord({ signedOut: true, sessionId: 's2' }) }, false, 's2'],
    ['a newer-schema lithium_auth', { lithium_auth: { ...authRecord(), schema: 99 } }, false, null],
  ])('readSyncView reports no auth for %s', async (_, seed, present, sessionId) => {
    const store = await loaded(seed);
    expect(await store.readSyncView()).toMatchObject({ authPresent: present, authSessionId: sessionId });
  });
});

// Addendum B 0.9 ("start blank" on a switch to an empty cloud; R3-1 .. R3-10, R4-5, R4-6): the
// local record is backed up whole and replaced by a pristine default record that chains on it,
// the sync view becomes the new account's empty-cloud baseline with no synced cid, and a pending
// quarantine is cleared — all in ONE set, after the session, record, cid and view checks in the
// lock. Since stage 3a Task 2 the session is the locked lithium_auth (R4-1).
describe('resetToDefaults (addendum B 0.9)', () => {
  const VIEW = fullView({ baseline: known(RAW), baseUid: 'old-uid', syncedCid: 'c2' });
  const signedIn = (uid = 'new-uid') => ({ lithium_auth: authRecord({ uid }) });
  const viewKeys = syncKeys({ baseline: known(RAW), baseUid: 'old-uid', syncedCid: 'c2' });
  const reset = (store, over = {}) => granted(store).resetToDefaults({
    expectedCid: 'c3', expectedView: VIEW, sessionId: 'seed-session', uid: 'new-uid', baseline: { kind: 'absent' }, ...over,
  });
  const backupKeys = () => Object.keys(h.cs._data).filter((k) => k.startsWith('lithium_backup_'));

  it('resetToDefaults writes backup, pristine record and sync view in one set', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(NOW);
    const store = await loaded({ ...viewKeys, ...signedIn() });
    const before = stored();

    const result = await reset(store);

    expect(result).toEqual({ status: 'ok', view: fullView({ baseline: { kind: 'absent' }, baseUid: 'new-uid', syncedCid: null }) });
    expect(h.setSpy).toHaveBeenCalledTimes(1);
    const backupKey = `lithium_backup_${NOW}`;
    expect(h.setKeys()).toEqual([backupKey, 'lithium_data', 'lithium_quarantine', 'lithium_sync']);
    expect(h.cs._data[backupKey]).toEqual(before);
    expect(stored()).toMatchObject({ inc: 'inc0', rev: 4, base: 'c3', pristine: true, editTs: NOW, fields: defaults() });
    expect(stored().anc.slice(0, 3)).toEqual([stored().cid, 'c3', 'c2']);
    expect(h.cs._data.lithium_quarantine).toBeNull();
    expect((await store.readSyncView()).view).toEqual(result.view);
    expect(store.snapshot()).toMatchObject({ cid: stored().cid, pristine: true, fields: defaults() });
    expect(h.eventNames()).toEqual(['data:self']);
    expect(h.events[0]).toMatchObject({ kind: 'reset' });
  });

  // R4-1: the legacy keys no longer count, signed in as new-uid or not.
  it('start blank works after Task 2 without legacy auth keys', async () => {
    const store = await loaded({ ...viewKeys, ...signedIn() });
    expect(h.cs._data).not.toHaveProperty('_fb_uid');
    expect(await reset(store)).toMatchObject({ status: 'ok' });
  });

  it.each([
    ['signed out', {}],
    ['signed out in lithium_auth', { lithium_auth: authRecord({ signedOut: true }) }],
    ['legacy keys only', { _fb_uid: 'new-uid', _fb_refresh: 'r' }],
    ['switched to account C', signedIn('c-uid')],
  ])('start blank whose session changed during the lock wait writes nothing (%s)', async (_, auth) => {
    const store = await loaded({ ...viewKeys, ...auth });
    expect(await reset(store)).toEqual({ status: 'session-changed' });
    expect(h.writes()).toBe(0);
  });

  it('a moved cid is local-changed and a changed view is view-changed, both with zero writes', async () => {
    const store = await loaded({ ...viewKeys, ...signedIn() });
    expect(await reset(store, { expectedCid: 'c2' })).toEqual({ status: 'local-changed', cid: 'c3' });
    expect(await reset(store, { expectedView: { ...VIEW, syncedCid: 'other' } })).toEqual({ status: 'view-changed' });
    expect(h.writes()).toBe(0);
    expect(backupKeys()).toEqual([]);
  });

  it('view-changed is not reported when the view is unchanged in a different raw form', async () => {
    // An extra record field and a reordered view: the same SyncView.
    const store = await loaded({ lithium_sync: { ...viewKeys.lithium_sync, extra: 1 }, ...signedIn() });
    const reordered = { inflight: null, hold: null, pending: null, syncedCid: 'c2', baseUid: 'old-uid', baseline: { raw: RAW, kind: 'known' } };
    expect(await reset(store, { expectedView: reordered })).toMatchObject({ status: 'ok' });
  });

  it('start blank over a pending quarantine clears it and backs up the lossy record', async () => {
    const lossy = record({ fields: { ...defaults(), items: [link(), { id: 'x', type: 'mystery' }] } });
    const pending = { origin: 'local', droppedCount: 1, backupKey: 'lithium_backup_1', consent: null, at: 1, cloudBackupKeys: [] };
    const store = await loaded({ lithium_data: lossy, lithium_quarantine: pending, lithium_backup_1: { old: true }, ...viewKeys, ...signedIn() });
    expect(store.status().quarantined).toBe(true);
    const before = stored(); // what the load left (it may have rebuilt the lossy record)
    const backupsBefore = backupKeys();

    expect(await reset(store, { expectedCid: before.cid })).toMatchObject({ status: 'ok' });

    const added = backupKeys().filter((k) => !backupsBefore.includes(k));
    expect(added).toHaveLength(1);
    expect(h.cs._data[added[0]]).toEqual(before);
    expect(h.cs._data.lithium_backup_1).toEqual({ old: true }); // Q13: an earlier backup stays
    expect(h.cs._data.lithium_quarantine).toBeNull();
    expect(store.status().quarantined).toBe(false);
    expect(h.eventNames()).toEqual(['data:self', 'quarantine']);
  });

  it('a read-only store, a lock timeout and an invalid record are refused with zero writes', async () => {
    let store = await loaded({ lithium_data: record({ schema: 2 }), ...viewKeys, ...signedIn() });
    expect(await reset(store)).toEqual({ status: 'read-only', readOnlyReason: 'unsupported-schema' });
    unloadStoreModule();
    loadStoreModule({ storage: createMockChromeStorage().storage });
    store = await loaded({ ...viewKeys, ...signedIn() }, { waitTimeout: 20 });
    const held = await h.client.acquire('data', { holderId: 'other' });
    expect(await reset(store)).toEqual({ status: 'lock-timeout' });
    held.release();
    h.cs._data.lithium_data = { schema: 1, cid: 'c3' };
    expect(await reset(store)).toEqual({ status: 'aborted', reason: 'record-invalid' });
    expect(h.writes()).toBe(0);
  });

  it('a write whose grant was lost is ok when the re-read shows it, else write-unknown', async () => {
    let overwrite = false;
    const store = await loaded({ ...viewKeys, ...signedIn() }, {
      failures: {
        set: async (obj, real) => {
          if (!('lithium_data' in obj)) return real(obj);
          for (const g of h.client.grants()) h.client.forceInvalidate(g.grantId);
          await real(obj);
          if (overwrite) h.cs._data.lithium_data = record({ inc: 'other', rev: 9, cid: 'x9', base: 'zz', anc: ['x9'] });
          return undefined;
        },
      },
    });
    expect(await reset(store)).toMatchObject({ status: 'ok', view: { baseUid: 'new-uid', syncedCid: null } });
    overwrite = true;
    h.cs._data.lithium_data = record();
    await store.load();
    const view = (await store.readSyncView()).view;
    expect(await reset(store, { expectedView: view })).toMatchObject({ status: 'write-unknown' });
  });
});
