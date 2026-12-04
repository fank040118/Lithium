import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createMockChromeStorage } from './helpers/mockChromeStorage.js';
import { createInProcessLockClient } from './helpers/inProcessLockClient.js';
import { loadStoreModule, unloadStoreModule, STORE_SCRIPTS } from './helpers/loadStoreModule.js';
import { createWorld } from './helpers/world.js';

// World-based tests boot whole pages; under a loaded machine the 5 s default flakes.
vi.setConfig({ testTimeout: 30000 });

// Stage 2 Task 7: loadV2, the lithium_data load state matrix (spec §4.3; review I3, B1; review #2
// I1, m11; review #3 m2; addendum A "store / page fail-closed", "unified predicate", Task 7 row;
// addendum C orphan-backup and backup-key rows; rulings F2, F4, F5, F16, F17).

const link = (over = {}) => ({ id: 'l1', type: 'link', name: 'L', url: 'https://a.test', icon: '', size: '1x1', ...over });
const NOW = 1_800_000_000_000;
// A store at the current migration level (stage 3a: 2), so a valid record loads on the 'ok' row.
const LEVEL = Object.freeze({ from: 'v1', to: 3, at: 1 }); // the current migration level (stage 3b)

let cs;
let store;
let client;
let setSpy;
let removeSpy;
let events;

// The store on a mock storage whose writes are observable, an in-process lock client and the v2
// loader. `failures` swaps single storage methods.
function boot(initial = {}, { failures = {}, lockClient } = {}) {
  cs = createMockChromeStorage(initial);
  const local = cs.storage.local;
  setSpy = vi.fn(failures.set ?? local.set);
  removeSpy = vi.fn(failures.remove ?? local.remove);
  // get stays late-bound so a test can patch cs.storage.local.get after boot().
  const area = { get: failures.get ?? ((keys) => local.get(keys)), set: setSpy, remove: removeSpy };
  client = lockClient ?? createInProcessLockClient();
  store = loadStoreModule({ storage: { local: area }, lockClient: client });
  events = [];
  store.subscribe((e) => events.push(e.source ? `${e.type}:${e.source}` : e.type));
  return store;
}

const writes = () => setSpy.mock.calls.length + removeSpy.mock.calls.length;
const setKeys = (i = 0) => Object.keys(setSpy.mock.calls[i][0]).sort();
const reject = (message) => () => Promise.reject(new Error(message));
const R = () => globalThis.LithiumRecords;
const defaults = () => globalThis.LithiumNormalize.normalize({}, 'local').fields;
const record = (over = {}) => ({
  schema: 1, inc: 'inc0', rev: 3, cid: 'c3', base: 'c2', anc: ['c3', 'c2'], pristine: false, editTs: 5,
  writer: 'p', grant: { instanceId: 'i', grantId: 'i:1' }, fields: { ...defaults(), items: [link()] }, ...over,
});

beforeEach(() => {
  // Globals for the fixtures built before boot() (defaults(), record()).
  loadStoreModule({ storage: createMockChromeStorage().storage });
  localStorage.clear();
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  vi.useRealTimers();
  unloadStoreModule();
  localStorage.clear();
  vi.restoreAllMocks();
});

describe('status (addendum A unified predicate)', () => {
  it('starts as loading, not writable', () => {
    boot();
    expect(store.status()).toEqual({
      load: 'loading', readOnly: false, readOnlyReason: null, quarantined: false, pendingInit: null, canWrite: false,
    });
  });

  it('the status is not writable while the load is still reading', async () => {
    let seen;
    boot({}, { failures: { get: async () => { seen = store.status(); return {}; } } });
    await store.load();
    expect(seen.canWrite).toBe(false);
  });
});

describe('load state matrix (spec §4.3)', () => {
  it('a throwing read is read-failed with zero writes', async () => {
    boot({ lithium_data: record() }, { failures: { get: reject('boom') } });
    const status = await store.load();
    expect(status).toMatchObject({ load: 'read-failed', readOnly: true, readOnlyReason: 'read-failed', canWrite: false });
    expect(store.snapshot().fields).toBeNull();
    expect(writes()).toBe(0);
  });

  it('no keys at all writes a fresh pristine record under the data lock', async () => {
    boot();
    const status = await store.load();
    expect(status).toMatchObject({ load: 'fresh', readOnly: false, pendingInit: null, canWrite: true });
    expect(setSpy).toHaveBeenCalledTimes(1);
    expect(setKeys()).toEqual(['lithium_data', 'lithium_migration']);
    const rec = cs._data.lithium_data;
    expect(R().isValidDataRecord(rec)).toBe(true);
    expect(rec).toMatchObject({ rev: 1, base: null, pristine: true, fields: defaults() });
    expect(cs._data.lithium_migration).toMatchObject({ to: R().MIGRATION_LEVEL });
    expect(store.snapshot().fields).toEqual(defaults());
    expect(client.grants()).toEqual([]); // released
  });

  it('a valid record with schema 1 is ok with zero writes, even when normalization would change it', async () => {
    boot({ lithium_data: record({ fields: { ...defaults(), items: [link()], grid_columns: '9' } }), lithium_migration: LEVEL });
    const status = await store.load();
    expect(status).toMatchObject({ load: 'ok', readOnly: false, canWrite: true });
    expect(writes()).toBe(0);
    expect(store.snapshot().fields.grid_columns).toBe(9);
    expect(store.snapshot().fields.items).toEqual([link()]);
  });

  it('a record with a higher schema is unsupported-schema: frozen, read-only, zero writes', async () => {
    boot({ lithium_data: record({ schema: 2 }) });
    const status = await store.load();
    expect(status).toMatchObject({ load: 'unsupported-schema', readOnly: true, readOnlyReason: 'unsupported-schema', canWrite: false });
    expect(writes()).toBe(0);
    expect(store.snapshot().fields.items).toEqual([link()]);
  });

  it('lossy record fields: backup, quarantine and rebuild land in one set', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(NOW);
    const lossy = record({ fields: { ...defaults(), items: [link(), { type: 'bogus' }] } });
    boot({ lithium_data: lossy, lithium_migration: LEVEL });
    const status = await store.load();
    expect(status).toMatchObject({ load: 'ok', quarantined: true, canWrite: true });
    expect(setSpy).toHaveBeenCalledTimes(1);
    const backupKey = `lithium_backup_${NOW}`;
    expect(setKeys()).toEqual([backupKey, 'lithium_data', 'lithium_quarantine'].sort());
    expect(cs._data[backupKey]).toEqual(lossy);
    expect(cs._data.lithium_quarantine).toEqual({ origin: 'local', droppedCount: 1, backupKey, consent: null, at: NOW, cloudBackupKeys: [] });
    const rec = cs._data.lithium_data;
    expect(rec).toMatchObject({ inc: 'inc0', rev: 4, base: 'c3', pristine: false });
    expect(rec.anc).toEqual([rec.cid]);
    expect(rec.fields.items).toEqual([link()]);
    expect(events).toEqual(['status', 'quarantine']);
  });

  it('lithium_migration with a broken shell: backup the raw value, rebuild with defaults, not pristine', async () => {
    const broken = { schema: 1, cid: 7 };
    boot({ lithium_migration: { from: 'v1', to: 1, at: 1 }, lithium_data: broken, startpage_items: [link()] });
    const status = await store.load();
    expect(status).toMatchObject({ load: 'ok', quarantined: true });
    expect(setSpy).toHaveBeenCalledTimes(1);
    const q = cs._data.lithium_quarantine;
    expect(cs._data[q.backupKey]).toEqual(broken);
    expect(q.droppedCount).toBe(1);
    expect(cs._data.lithium_data).toMatchObject({ pristine: false, fields: defaults() });
    expect(cs._data.startpage_items).toEqual([link()]); // never migrated again
  });

  it('lithium_migration with lithium_data missing: rebuild with defaults, quarantine without a backup key', async () => {
    boot({ lithium_migration: { from: 'v1', to: 1, at: 1 } });
    expect((await store.load()).quarantined).toBe(true);
    const q = cs._data.lithium_quarantine;
    expect(q.backupKey).toBeNull();
    expect(Object.keys(cs._data).filter((k) => k.startsWith('lithium_backup_'))).toEqual([]);
    expect(q.droppedCount).toBe(0);
    expect(cs._data.lithium_data).toMatchObject({ pristine: false, fields: defaults() });
  });

  it('only legacy keys: migrates in one set and leaves the legacy keys alone', async () => {
    const legacy = { startpage_items: [link()], startpage_grid_columns: 7, _fb_edit_rev: 2, _fb_local_edit_ts: 99 };
    boot(legacy);
    expect(await store.load()).toMatchObject({ load: 'ok', canWrite: true, quarantined: false });
    expect(setSpy).toHaveBeenCalledTimes(1);
    expect(setKeys()).toEqual(['lithium_auth', 'lithium_data', 'lithium_migration', 'lithium_sync']);
    expect(removeSpy).not.toHaveBeenCalled();
    expect(cs._data).toMatchObject(legacy);
    expect(cs._data.lithium_data).toMatchObject({ rev: 3, editTs: 99, fields: { items: [link()], grid_columns: 7 } });
    expect(store.snapshot().fields.items).toEqual([link()]);
  });

  it('a broken lithium_data without lithium_migration is migrated with the broken value in the backup', async () => {
    const broken = 'garbage';
    boot({ lithium_data: broken, startpage_items: [link()] });
    expect((await store.load()).quarantined).toBe(true);
    const q = cs._data.lithium_quarantine;
    expect(cs._data[q.backupKey]).toEqual({ lithium_data: broken, startpage_items: [link()] });
    expect(cs._data.lithium_data.fields.items).toEqual([link()]);
    expect(cs._data.lithium_migration).toMatchObject({ from: 'v1' });
  });

  it('migration is decided by lithium_migration alone and never rebuilds over v1 data when transit or auth exist', async () => {
    const transit = { schema: 1, syncedCid: 'newer', baselineInvalid: false };
    const auth = { schema: 1, uid: 'u2' };
    boot({ startpage_items: [link()], lithium_sync_transit: transit, lithium_auth: auth, _fb_uid: 'u1' });
    expect((await store.load()).load).toBe('ok');
    expect(cs._data.lithium_data.fields.items).toEqual([link()]);
    expect(cs._data.lithium_sync_transit).toEqual(transit);
    expect(cs._data.lithium_auth).toEqual(auth);
    expect(cs._data).not.toHaveProperty('_fb_sync_baseline_uid'); // no seed over a newer login
    expect(cs._data).not.toHaveProperty('lithium_quarantine');

    // No legacy data at all, only transit: still a migration (not fresh), default fields, pristine by P3.
    unloadStoreModule();
    boot({ lithium_sync_transit: transit });
    expect((await store.load()).load).toBe('ok');
    expect(cs._data.lithium_data).toMatchObject({ pristine: true, fields: defaults() });
    expect(cs._data.lithium_migration).toMatchObject({ from: 'v1', to: R().MIGRATION_LEVEL });
    expect(cs._data.lithium_sync_transit).toEqual(transit);
  });

  it.each([
    ['startpage_items', [link()]],
    ['startpage_engines', []],
    ['startpage_selected_engine', 'bing'],
    ['startpage_clocks', []],
    ['startpage_grid_columns', 8],
    ['startpage_weather_cities', []],
    ['lithium_quarantine', { origin: 'local', droppedCount: 1, backupKey: null, consent: null, at: 1 }],
    ['_fb_refresh', 'tok'],
    ['_fb_edit_rev', 0],
  ])('legacy probe keys alone are not fresh: %s', async (key, value) => {
    boot({ [key]: value });
    expect((await store.load()).load).toBe('ok');
    expect(cs._data.lithium_migration).toMatchObject({ from: 'v1' });
  });

  it('a null legacy key is not materialized: the migration writes only the records', async () => {
    boot({ startpage_items: null, startpage_engines: [{ id: 'e', name: 'E', url: 'https://e.test/?q=%s' }] });
    await store.load();
    expect(cs._data.startpage_items).toBeNull();
    expect(setKeys()).toEqual(['lithium_auth', 'lithium_data', 'lithium_migration', 'lithium_sync']);
    expect(cs._data.lithium_data.fields.items).toEqual(defaults().items);
    expect(store.status().quarantined).toBe(false);
  });

  it('migration set failure is read-failed and leaves legacy keys intact', async () => {
    const legacy = { startpage_items: [link(), { type: 'bogus' }], _fb_edit_rev: 1 };
    boot(legacy, { failures: { set: reject('quota') } });
    const status = await store.load();
    expect(status).toMatchObject({ load: 'read-failed', readOnly: true, readOnlyReason: 'read-failed' });
    expect(setSpy).toHaveBeenCalledTimes(1);
    expect(cs._data).toEqual(legacy);
    expect(store.snapshot().fields).toBeNull();
  });

  it('lossy load set failure leaves no orphan backup', async () => {
    boot({ lithium_data: record({ fields: { items: [{ type: 'bogus' }] } }) }, { failures: { set: reject('quota') } });
    expect((await store.load()).load).toBe('read-failed');
    expect(Object.keys(cs._data)).toEqual(['lithium_data']);
  });

  it('a write failing into read-only leaves no quarantine view behind (store part of the ported prompt test)', async () => {
    const pending = { origin: 'local', droppedCount: 1, backupKey: 'lithium_backup_1', consent: null, at: 1 };
    boot({ startpage_items: [{ type: 'bogus' }], lithium_quarantine: pending }, { failures: { set: reject('quota') } });
    const status = await store.load();
    expect(status).toMatchObject({ load: 'read-failed', quarantined: false });
    expect(store.quarantine.get()).toBeNull();
  });

  it('backup keys generated in the same ms on two pages never collide', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(NOW);
    // Another page already wrote a backup in this very millisecond.
    boot({ [`lithium_backup_${NOW}`]: { other: true }, lithium_data: record({ fields: { items: [{ type: 'bogus' }] } }) });
    await store.load();
    expect(cs._data[`lithium_backup_${NOW}`]).toEqual({ other: true });
    expect(cs._data.lithium_quarantine.backupKey).toBe(`lithium_backup_${NOW + 1}`);
    expect(cs._data[`lithium_backup_${NOW + 1}`]).toMatchObject({ cid: 'c3' });
  });

  it('decides again on the locked re-read: another page initialized while this one waited', async () => {
    let first = true;
    boot({ startpage_items: [link()] });
    const get = cs.storage.local.get;
    // The read outside the lock sees v1 only; by the locked re-read another page has migrated.
    setSpy.mockClear();
    const area = { get: async (keys) => {
      const out = await get(keys);
      if (first) {
        first = false;
        cs._data.lithium_data = record();
        cs._data.lithium_migration = LEVEL;
      }
      return out;
    }, set: setSpy, remove: removeSpy };
    unloadStoreModule();
    store = loadStoreModule({ storage: { local: area }, lockClient: createInProcessLockClient() });
    expect((await store.load()).load).toBe('ok');
    expect(setSpy).not.toHaveBeenCalled();
    expect(store.snapshot().fields.items).toEqual([link()]);
  });
});

describe('a new local quarantine over an existing record (ruling R-T7a, spec §17 row 31)', () => {
  const lossyData = () => record({ fields: { ...defaults(), items: [link(), { type: 'bogus' }] } });
  const pending = (over) => ({ origin: 'cloud', droppedCount: 2, backupKey: 'lithium_backup_c', consent: null, at: 1, ...over });

  it('a pending cloud record: its cloud backup references are carried into the new local record, in one set', async () => {
    boot({ lithium_data: lossyData(), lithium_quarantine: pending({ cloudBackupKeys: ['lithium_backup_k1'] }) });
    await store.load();
    expect(setSpy).toHaveBeenCalledTimes(1);
    const q = cs._data.lithium_quarantine;
    expect(q).toMatchObject({ origin: 'local', droppedCount: 1, consent: null });
    expect(q.backupKey).not.toBe('lithium_backup_c');
    expect(q.cloudBackupKeys).toEqual(['lithium_backup_k1', 'lithium_backup_c']);
    expect(store.quarantine.get().cloudBackupKeys).toEqual(['lithium_backup_k1', 'lithium_backup_c']);
  });

  it('keeps only the last 3 references', async () => {
    boot({ lithium_data: lossyData(), lithium_quarantine: pending({ cloudBackupKeys: ['a', 'b', 'c'], backupKey: 'd' }) });
    await store.load();
    expect(cs._data.lithium_quarantine.cloudBackupKeys).toEqual(['b', 'c', 'd']);
  });

  it('a pending local record keeps its cloud references but its own local backup reference is dropped', async () => {
    boot({ lithium_data: lossyData(), lithium_quarantine: pending({ origin: 'local', backupKey: 'old', cloudBackupKeys: ['a'] }) });
    await store.load();
    expect(cs._data.lithium_quarantine.cloudBackupKeys).toEqual(['a']);
  });

  it('a consented record is replaced outright', async () => {
    boot({
      lithium_data: lossyData(),
      lithium_quarantine: pending({ consent: { at: 2, rawHash: 'h' }, cloudBackupKeys: ['a'] }),
    });
    await store.load();
    expect(cs._data.lithium_quarantine).toMatchObject({ origin: 'local', consent: null, cloudBackupKeys: [] });
  });

  it('the shell and the lossy migration rows inherit the same way', async () => {
    boot({ lithium_migration: { from: 'v1', to: 1, at: 1 }, lithium_data: 'broken', lithium_quarantine: pending() });
    await store.load();
    expect(cs._data.lithium_quarantine.cloudBackupKeys).toEqual(['lithium_backup_c']);

    unloadStoreModule();
    boot({ startpage_items: [{ type: 'bogus' }], lithium_quarantine: pending() });
    await store.load();
    expect(cs._data.lithium_quarantine).toMatchObject({ origin: 'local', cloudBackupKeys: ['lithium_backup_c'] });
  });
});

describe('parseQuarantine (spec §17 rows 29, 31)', () => {
  const loadWith = async (q) => {
    boot({ lithium_data: record(), lithium_quarantine: q });
    await store.load();
    return store.quarantine.get();
  };

  it('consent with null rawHash is ignored when the record has a backup key', async () => {
    const q = await loadWith({ origin: 'local', droppedCount: 1, backupKey: 'lithium_backup_1', consent: { at: 2, rawHash: null }, at: 1 });
    expect(q.consent).toBeNull();
    expect(store.status().quarantined).toBe(true);
  });

  it('consent with null rawHash is accepted on a record without a backup key', async () => {
    const q = await loadWith({ origin: 'local', droppedCount: 1, backupKey: null, consent: { at: 2, rawHash: null }, at: 1 });
    expect(q.consent).toEqual({ at: 2, rawHash: null });
    expect(store.status().quarantined).toBe(false);
  });

  it.each([
    ['not an array', 'lithium_backup_1', []],
    ['mixed types', ['a', 1, null, 'b', {}], ['a', 'b']],
    ['more than 3', ['a', 'b', 'c', 'd', 'e'], ['c', 'd', 'e']],
  ])('cloudBackupKeys %s', async (_name, value, expected) => {
    const q = await loadWith({ origin: 'local', droppedCount: 1, backupKey: 'k', consent: null, at: 1, cloudBackupKeys: value });
    expect(q.cloudBackupKeys).toEqual(expected);
  });
});

describe('sp_ localStorage and the baseline uid seed', () => {
  it('sp_ keys join the migration only when extension storage lacks the key and are removed after the set', async () => {
    localStorage.setItem('sp_startpage_items', JSON.stringify([link({ id: 'sp' })]));
    localStorage.setItem('sp_startpage_grid_columns', '7');
    boot({ startpage_engines: [] });
    await store.load();
    expect(setSpy).toHaveBeenCalledTimes(1);
    expect(setKeys()).toEqual(['lithium_auth', 'lithium_data', 'lithium_migration', 'lithium_sync', 'startpage_grid_columns', 'startpage_items']);
    expect(cs._data.lithium_data.fields).toMatchObject({ items: [link({ id: 'sp' })], grid_columns: 7 });
    expect(localStorage.getItem('sp_startpage_items')).toBeNull();
    expect(localStorage.getItem('sp_startpage_grid_columns')).toBeNull();
  });

  it('an sp_ key whose extension key exists is not merged but still removed after the set', async () => {
    localStorage.setItem('sp_startpage_items', JSON.stringify([link({ id: 'sp' })]));
    boot({ startpage_items: [link()] });
    await store.load();
    expect(cs._data.lithium_data.fields.items).toEqual([link()]);
    expect(setKeys()).not.toContain('startpage_items');
    expect(localStorage.getItem('sp_startpage_items')).toBeNull();
  });

  it('sp_ keys are kept when the migration set fails', async () => {
    localStorage.setItem('sp_startpage_items', JSON.stringify([link({ id: 'sp' })]));
    boot({}, { failures: { set: reject('quota') } });
    expect((await store.load()).load).toBe('read-failed');
    expect(localStorage.getItem('sp_startpage_items')).not.toBeNull();
  });

  it('a throwing sp_ read is read-failed with zero writes, and the next load migrates the sp_ data (ruling R-T7b)', async () => {
    localStorage.setItem('sp_startpage_items', JSON.stringify([link({ id: 'sp' })]));
    const getItem = vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => { throw new Error('denied'); });
    boot({ startpage_engines: [] });
    expect(await store.load()).toMatchObject({ load: 'read-failed', readOnly: true, readOnlyReason: 'read-failed' });
    expect(writes()).toBe(0);
    expect(cs._data).toEqual({ startpage_engines: [] });

    getItem.mockRestore();
    unloadStoreModule();
    boot({ startpage_engines: [] });
    expect((await store.load()).load).toBe('ok');
    expect(cs._data.lithium_data.fields.items).toEqual([link({ id: 'sp' })]);
    expect(localStorage.getItem('sp_startpage_items')).toBeNull();
  });

  it('a throwing sp_ read does not matter once lithium_data is valid', async () => {
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => { throw new Error('denied'); });
    boot({ lithium_data: record() });
    expect((await store.load()).load).toBe('ok');
  });

  it('garbled sp_ data stays best effort: kept raw, never read-failed', async () => {
    localStorage.setItem('sp_startpage_grid_columns', '7x');
    boot({ startpage_items: [link()] });
    expect((await store.load()).load).toBe('ok');
    expect(cs._data.lithium_data.fields.grid_columns).toBe(7);
  });

  it('baseline uid seed is written in the migration set', async () => {
    boot({ startpage_items: [link()], _fb_uid: 'u1', _fb_refresh: 'tok' });
    await store.load();
    expect(setSpy).toHaveBeenCalledTimes(1);
    // Stage 3b (A0-2): the seed is lithium_sync.baseUid; the baseline uid key is not written.
    expect(setSpy.mock.calls[0][0].lithium_sync.baseUid).toBe('u1');
    expect(cs._data).not.toHaveProperty('_fb_sync_baseline_uid');
  });
});

describe('lock outcomes', () => {
  it('lock-unavailable shows the legacy view read-only and writes nothing', async () => {
    boot({ startpage_items: [link()] });
    client.setUnavailable(true);
    const status = await store.load();
    expect(status).toMatchObject({ load: 'lock-unavailable', readOnly: true, readOnlyReason: 'lock-unavailable', canWrite: false, pendingInit: null });
    expect(store.snapshot().fields.items).toEqual([link()]);
    expect(writes()).toBe(0);
  });

  it('a valid record needs no lock: ok even while the broker is unavailable', async () => {
    boot({ lithium_data: record(), lithium_migration: LEVEL });
    client.setUnavailable(true);
    expect((await store.load()).load).toBe('ok');
  });

  describe('lock-timeout (review B1)', () => {
    const WAIT = 100;
    let other;

    async function bootBusy(initial) {
      vi.useFakeTimers({ now: NOW });
      boot(initial, { lockClient: createInProcessLockClient({ waitTimeout: WAIT }) });
      const held = client.acquire('data', { holderId: 'other-page' });
      await vi.advanceTimersByTimeAsync(0);
      other = await held;
      const loading = store.load();
      await vi.advanceTimersByTimeAsync(WAIT);
      return loading;
    }

    // The retry fires at the end of the backoff; its grant needs one more (0 ms) timer turn.
    const afterBackoff = (ms) => vi.advanceTimersByTimeAsync(ms + 10);

    async function releaseOther() {
      other.release();
      await vi.advanceTimersByTimeAsync(0);
    }

    it('load lock-timeout is not read-only and completes on backoff retry', async () => {
      const status = await bootBusy({ startpage_items: [link()] });
      expect(status).toMatchObject({ load: 'initializing', readOnly: false, readOnlyReason: null, pendingInit: 'migration', canWrite: true });
      expect(store.snapshot().fields.items).toEqual([link()]);
      expect(writes()).toBe(0);

      await releaseOther();
      await afterBackoff(1000); // RECONNECT_BACKOFF_MS[0]
      expect(store.status()).toMatchObject({ load: 'ok', pendingInit: null, canWrite: true });
      expect(setSpy).toHaveBeenCalledTimes(1);
      expect(cs._data.lithium_data.fields.items).toEqual([link()]);
      // Same view: no refresh. The planned auth shell is shown while pending and written with the
      // same sessionId (A1-4), so it is reported once.
      expect(events).toEqual(['status', 'auth:load', 'status']);
    });

    it.each([
      ['fresh', () => ({}), () => defaults()],
      ['lossy', () => ({ lithium_data: record({ fields: { ...defaults(), items: [link(), { type: 'bogus' }] } }) }), () => ({ ...defaults(), items: [link()] })],
      ['shell', () => ({ lithium_migration: { from: 'v1', to: 1, at: 1 } }), () => defaults()],
    ])('pendingInit %s shows its view and writes nothing until the lock is free', async (row, initial, view) => {
      const status = await bootBusy(initial());
      expect(status).toMatchObject({ load: 'initializing', pendingInit: row, readOnly: false });
      expect(store.snapshot().fields).toEqual(view());
      expect(writes()).toBe(0);
      await releaseOther();
      await afterBackoff(1000);
      expect(store.status()).toMatchObject({ pendingInit: null, load: row === 'fresh' ? 'fresh' : 'ok' });
      expect(setSpy).toHaveBeenCalledTimes(1);
    });

    it('init retries are single-flight and clear the timer on success', async () => {
      vi.useFakeTimers({ now: NOW });
      boot({ startpage_items: [link()] }, { lockClient: createInProcessLockClient({ waitTimeout: WAIT }) });
      // Count the acquires and how many are outstanding at once.
      const realAcquire = client.acquire.bind(client);
      let outstanding = 0;
      let maxOutstanding = 0;
      const acquire = vi.spyOn(client, 'acquire').mockImplementation((...args) => {
        outstanding += 1;
        maxOutstanding = Math.max(maxOutstanding, outstanding);
        const p = realAcquire(...args);
        const settle = () => { outstanding -= 1; };
        p.then(settle, settle);
        return p;
      });
      const held = realAcquire('data', { holderId: 'other-page' });
      await vi.advanceTimersByTimeAsync(0);
      other = await held;
      const loading = store.load();
      await vi.advanceTimersByTimeAsync(WAIT);
      await loading;
      // Three backoff retries (1 s, 2 s, 5 s) time out while the other page holds the lock.
      await vi.advanceTimersByTimeAsync(1000 + WAIT + 2000 + WAIT + 5000 + WAIT);
      expect(acquire).toHaveBeenCalledTimes(4); // the load's acquire + three retries
      expect(maxOutstanding).toBe(1);
      expect(store.status().pendingInit).toBe('migration');

      await releaseOther();
      await afterBackoff(10000); // the fourth delay
      expect(store.status()).toMatchObject({ load: 'ok', pendingInit: null });
      expect(acquire).toHaveBeenCalledTimes(5);
      expect(vi.getTimerCount()).toBe(0); // no retry timer left
      await vi.advanceTimersByTimeAsync(60000);
      expect(acquire).toHaveBeenCalledTimes(5);
      expect(setSpy).toHaveBeenCalledTimes(1);
    });

    it('init completing with a different view emits a refresh data event', async () => {
      await bootBusy({ startpage_items: [link()] });
      // Another page initializes first, with different content.
      cs._data.lithium_data = record({ fields: { ...defaults(), items: [link({ id: 'x', name: 'Other' })] } });
      cs._data.lithium_migration = LEVEL;
      await releaseOther();
      await afterBackoff(1000);
      expect(store.status()).toMatchObject({ load: 'ok', pendingInit: null });
      expect(setSpy).not.toHaveBeenCalled();
      expect(store.snapshot().fields.items).toEqual([link({ id: 'x', name: 'Other' })]);
      // auth:load: the pending plan showed the auth shell the migration would have written (A1-4);
      // the other page's initialization wrote none.
      expect(events).toEqual(['status', 'auth:load', 'status', 'data:refresh', 'auth:load']);
    });

    it('ids generated for the pending migration view are reused by the locked migration', async () => {
      await bootBusy({ startpage_items: [link({ id: undefined }), link({ id: 'dup' }), link({ id: 'dup' })] });
      const shownIds = store.snapshot().fields.items.map((i) => i.id);
      expect(shownIds[0]).toEqual(expect.any(String));
      expect(new Set(shownIds).size).toBe(3);
      await releaseOther();
      await afterBackoff(1000);
      expect(cs._data.lithium_data.fields.items.map((i) => i.id)).toEqual(shownIds);
      expect(events).not.toContain('data:refresh');
    });

    it('a changed legacy raw is planned again instead of reusing the view', async () => {
      await bootBusy({ startpage_items: [link({ id: undefined })] });
      const shownId = store.snapshot().fields.items[0].id;
      cs._data.startpage_items = [link({ id: undefined, name: 'Renamed' })];
      await releaseOther();
      await afterBackoff(1000);
      const written = cs._data.lithium_data.fields.items[0];
      expect(written.name).toBe('Renamed');
      expect(written.id).not.toBe(shownId);
      expect(events).toContain('data:refresh');
    });

    it('a retry that finds the broker unavailable ends lock-unavailable, keeping the view', async () => {
      await bootBusy({ startpage_items: [link()] });
      client.setUnavailable(true);
      await afterBackoff(1000);
      expect(store.status()).toMatchObject({ load: 'lock-unavailable', readOnly: true, pendingInit: null });
      expect(store.snapshot().fields.items).toEqual([link()]);
      expect(writes()).toBe(0);
      expect(vi.getTimerCount()).toBe(0);
    });

    it('a locked re-read ending unsupported-schema clears pendingInit and goes read-only', async () => {
      await bootBusy({ startpage_items: [link()] });
      cs._data.lithium_data = record({ schema: 2 });
      await releaseOther();
      await afterBackoff(1000);
      expect(store.status()).toMatchObject({ load: 'unsupported-schema', readOnly: true, pendingInit: null });
      expect(writes()).toBe(0);
    });

    it('failClosed while the retry holds the lock: the init write is not issued', async () => {
      await bootBusy({ startpage_items: [link()] });
      const get = cs.storage.local.get;
      cs.storage.local.get = async (keys) => {
        const out = await get(keys);
        store.failClosed(); // during the locked re-read
        return out;
      };
      await releaseOther();
      await afterBackoff(1000);
      expect(writes()).toBe(0);
      expect(store.status()).toMatchObject({ readOnlyReason: 'page-failed', pendingInit: null });
    });

    it('failClosed during a pending initialization stops the retries: zero writes', async () => {
      await bootBusy({ startpage_items: [link()] });
      store.failClosed();
      expect(store.status()).toMatchObject({ load: 'read-failed', readOnlyReason: 'page-failed', pendingInit: null });
      await releaseOther();
      await vi.advanceTimersByTimeAsync(60000);
      expect(writes()).toBe(0);
      expect(store.status().readOnlyReason).toBe('page-failed');
    });
  });
});

describe('fail-closed (addendum A; rulings F17)', () => {
  const throwingNormalize = () => {
    const N = globalThis.LithiumNormalize;
    globalThis.LithiumNormalize = Object.freeze({ ...N, normalize() { throw new Error('normalize bug'); } });
  };

  it('a throwing normalize leaves loadV2 read-failed with zero writes and never rejects', async () => {
    boot({ startpage_items: [link()] });
    throwingNormalize();
    const status = await store.load();
    expect(status).toMatchObject({ load: 'read-failed', readOnly: true, readOnlyReason: 'read-failed', canWrite: false });
    expect(store.snapshot().fields).toBeNull();
    expect(writes()).toBe(0);
  });

  it('failClosed keeps unsupported-schema and upgrades read-failed', async () => {
    boot({ lithium_data: record({ schema: 2 }) });
    await store.load();
    expect(store.failClosed()).toMatchObject({ load: 'unsupported-schema', readOnlyReason: 'unsupported-schema' });

    unloadStoreModule();
    boot({}, { failures: { get: reject('boom') } });
    await store.load();
    expect(store.failClosed()).toMatchObject({ load: 'read-failed', readOnly: true, readOnlyReason: 'page-failed' });

    unloadStoreModule();
    boot({ startpage_items: [link()] });
    client.setUnavailable(true);
    await store.load();
    expect(store.failClosed()).toMatchObject({ load: 'read-failed', readOnly: true, readOnlyReason: 'page-failed', canWrite: false });
  });

  it('failClosed on a loaded store clears the quarantine view, and a later load cannot lift page-failed', async () => {
    boot({ lithium_data: record(), lithium_migration: LEVEL, lithium_quarantine: { origin: 'local', droppedCount: 1, backupKey: 'k', consent: null, at: 1 } });
    expect((await store.load()).quarantined).toBe(true);
    events.length = 0;
    expect(store.failClosed()).toMatchObject({ load: 'read-failed', readOnlyReason: 'page-failed', quarantined: false });
    expect(events).toEqual(['status', 'quarantine']);
    expect(store.quarantine.get()).toBeNull();
    expect(await store.load()).toMatchObject({ readOnlyReason: 'page-failed' });
    expect(writes()).toBe(0);
  });
});

describe('two pages against the real broker (stage-0 world)', () => {
  let world;
  afterEach(() => {
    if (world) world.assertNoErrors();
    world = null;
  });

  async function openStorePage() {
    const scripts = [...STORE_SCRIPTS];
    const page = await world.openPage({ scripts });
    page.run("I18N.setLang('zh-CN');");
    return page;
  }

  it('two pages migrating at once write exactly one migration and agree on cid', async () => {
    world = createWorld({ seed: 'two-page-migration' });
    world.startBackground();
    world.storage.seed({ startpage_items: [link({ id: undefined })], _fb_edit_rev: 1 });
    const a = await openStorePage();
    const b = await openStorePage();
    a.run('LithiumStore.load().then((s) => { globalThis.S = s; })');
    b.run('LithiumStore.load().then((s) => { globalThis.S = s; })');
    await world.clock.advance(5000);

    const statusOf = (p) => JSON.parse(p.run('JSON.stringify(S)'));
    expect(statusOf(a)).toMatchObject({ load: 'ok', canWrite: true });
    expect(statusOf(b)).toMatchObject({ load: 'ok', canWrite: true });
    const dataWrites = world.storage.writes.filter((w) => w.area === 'local' && w.op === 'set' && w.keys.includes('lithium_data'));
    expect(dataWrites).toHaveLength(1);
    expect(dataWrites[0].file).toBe('store.js');
    const stored = world.storage.dump().lithium_data;
    const fieldsOf = (p) => JSON.parse(p.run('JSON.stringify(LithiumStore.snapshot().fields)'));
    // The generated item id shows both pages hold the one record that was written.
    expect(fieldsOf(a)).toEqual(stored.fields);
    expect(fieldsOf(b)).toEqual(stored.fields);
    // Both snapshots carry the cid of that one record (snapshot() exposes it from Task 8).
    const cidOf = (p) => p.run('LithiumStore.snapshot().cid');
    expect(cidOf(a)).toBe(stored.cid);
    expect(cidOf(b)).toBe(stored.cid);
  });
});
