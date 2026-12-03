import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createMockChromeStorage } from './helpers/mockChromeStorage.js';
import { loadStoreModule, unloadStoreModule } from './helpers/loadStoreModule.js';

// Stage 1 Task 2: LithiumStore skeleton, load status matrix (spec §4.3, fresh/ok/read-failed rows;
// the lossy row is covered here only in outline; details in store.quarantine.test.js), sp_ localStorage migration (§8.1), prefs (P-L3) and saveFields.

const link = (over = {}) => ({ id: 'l1', type: 'link', name: 'L', url: 'https://a.test', icon: '', size: '1x1', ...over });
const weatherCity = (over = {}) => ({ name: 'Paris', lat: 48.85, lon: 2.35, tz: 'Europe/Paris', country: 'FR', admin1: 'IDF', ...over });

let cs;
let store;
let setSpy;
let removeSpy;

// Wraps the mock area so every write is observable; `failures` swaps single methods for rejecting ones.
function boot(initial = {}, failures = {}) {
  cs = createMockChromeStorage(initial);
  const local = cs.storage.local;
  setSpy = vi.fn(failures.set ?? local.set);
  removeSpy = vi.fn(failures.remove ?? local.remove);
  const area = {
    get: failures.get ?? local.get,
    set: setSpy,
    remove: removeSpy,
  };
  store = loadStoreModule({ storage: { local: area } });
}

const writes = () => setSpy.mock.calls.length + removeSpy.mock.calls.length;
const reject = (message) => () => Promise.reject(new Error(message));

beforeEach(() => {
  localStorage.clear();
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  unloadStoreModule();
  localStorage.clear();
  vi.restoreAllMocks();
});

describe('load status', () => {
  it('starts as loading with no snapshot', () => {
    boot();
    expect(store.status()).toEqual({ load: 'loading', readOnly: false, readOnlyReason: null, quarantined: false, pendingInit: null, canWrite: false });
    expect(store.snapshot().fields).toBeNull();
  });

  it('read failure yields read-failed, null fields and zero writes', async () => {
    boot({ startpage_items: [link()] }, { get: reject('boom') });
    const status = await store.load();
    expect(status).toEqual({ load: 'read-failed', readOnly: true, readOnlyReason: 'read-failed', quarantined: false, pendingInit: null, canWrite: false });
    expect(store.status()).toEqual(status);
    expect(store.snapshot().fields).toBeNull();
    expect(writes()).toBe(0);
  });

  it('no keys at all is fresh with defaults and zero writes', async () => {
    boot();
    const status = await store.load();
    expect(status).toEqual({ load: 'fresh', readOnly: false, readOnlyReason: null, quarantined: false, pendingInit: null, canWrite: true });
    const { fields } = store.snapshot();
    expect(fields.items.map((i) => i.id)).toEqual(['1', '2', '3']);
    expect(fields.engines).toEqual([]);
    expect(fields.selected_engine).toBe('google');
    expect(fields.grid_columns).toBe(8);
    expect(fields.clocks).toHaveLength(1);
    expect(writes()).toBe(0);
  });

  it('a wallpaper-only store still counts as fresh for the data (prefs are independent)', async () => {
    boot({ startpage_wallpaper: 'data:image/png;base64,AAA' });
    expect((await store.load()).load).toBe('fresh');
  });

  it.each([
    ['_fb_refresh', 'tok'],
    ['_fb_edit_rev', 3],
    ['lithium_quarantine', { at: 1 }],
    ['startpage_weather_cities', []],
  ])('%s alone is enough to make the store ok, not fresh', async (key, value) => {
    boot({ [key]: value });
    const status = await store.load();
    expect(status.load).toBe('ok');
    expect(status.quarantined).toBe(key === 'lithium_quarantine');
  });

  it('reads credentials only to probe presence: they never reach the snapshot and are never written', async () => {
    boot({ _fb_refresh: 'secret-token', startpage_engines: [] });
    await store.load();
    expect(JSON.stringify(store.snapshot())).not.toContain('secret-token');
    expect(writes()).toBe(0);
  });

  it('missing legacy items key loads defaults without quarantine', async () => {
    // A user who only ever customized the engines has no startpage_items key: not a damaged shell.
    const engines = [{ id: 'e1', name: 'E', url: 'https://e.test/?q=%s' }];
    boot({ startpage_engines: engines, startpage_selected_engine: 'e1' });
    const status = await store.load();
    expect(status).toEqual({ load: 'ok', readOnly: false, readOnlyReason: null, quarantined: false, pendingInit: null, canWrite: true });
    const { fields } = store.snapshot();
    expect(fields.items.map((i) => i.id)).toEqual(['1', '2', '3']);
    expect(fields.engines).toEqual(engines);
    expect(fields.selected_engine).toBe('e1');
    expect(writes()).toBe(0);
  });

  it('well-formed data loads as stored with zero writes', async () => {
    boot({
      startpage_items: [link()],
      startpage_engines: [],
      startpage_selected_engine: 'bing',
      startpage_clocks: [{ id: 'c1', tz: 'Asia/Tokyo', key: 'tokyo' }],
      startpage_grid_columns: 10,
    });
    expect((await store.load()).load).toBe('ok');
    const { fields } = store.snapshot();
    expect(fields.items).toEqual([link()]);
    expect(fields.selected_engine).toBe('bing');
    expect(fields.grid_columns).toBe(10);
    expect(writes()).toBe(0);
  });

  it('changed-but-lossless items are written back once', async () => {
    // Missing type -> link and a folder-less 2x2 size inside nothing: shape-only repairs.
    boot({
      startpage_items: [{ id: 'a', name: 'A', url: 'https://a.test', size: '9x9' }],
      startpage_engines: [],
    });
    await store.load();
    expect(setSpy).toHaveBeenCalledTimes(1);
    const written = setSpy.mock.calls[0][0];
    expect(Object.keys(written)).toEqual(['startpage_items']);
    expect(written.startpage_items).toEqual([{ id: 'a', type: 'link', name: 'A', url: 'https://a.test', size: '1x1' }]);
    expect(cs._data.startpage_items).toEqual(written.startpage_items);
    expect(removeSpy).not.toHaveBeenCalled();
    expect(store.snapshot().fields.items).toEqual(written.startpage_items);

    // Second load: stored data is already canonical, nothing more to write.
    await store.load();
    expect(setSpy).toHaveBeenCalledTimes(1);
  });

  it('a string grid_columns is written back as a number, other keys are not touched', async () => {
    boot({ startpage_items: [link()], startpage_grid_columns: '10' });
    await store.load();
    expect(setSpy).toHaveBeenCalledTimes(1);
    expect(setSpy.mock.calls[0][0]).toEqual({ startpage_grid_columns: 10 });
  });

  it('lossy load backs up the raw data, then quarantines and normalizes in one write (§4.3 lossy row, Task 3)', async () => {
    const original = [link(), { id: 'x', type: 'mystery', name: 'Future' }];
    boot({ startpage_items: original, startpage_grid_columns: '10', startpage_weather_cities: [weatherCity({ lat: 'bad' })] });
    const status = await store.load();
    expect(status).toEqual({ load: 'ok', readOnly: false, readOnlyReason: null, quarantined: true, pendingInit: null, canWrite: true });
    expect(setSpy).toHaveBeenCalledTimes(2);
    const backupKey = Object.keys(setSpy.mock.calls[0][0])[0];
    expect(backupKey).toMatch(/^lithium_backup_\d+$/);
    expect(cs._data[backupKey].startpage_items).toEqual(original);
    expect(cs._data[backupKey].startpage_weather_cities).toHaveLength(1);
    // The stored keys are now the normalized ones, the dropped data lives in the backup.
    expect(cs._data.startpage_items.map((i) => i.id)).toEqual(['l1']);
    expect(cs._data.startpage_grid_columns).toBe(10);
    expect(cs._data).not.toHaveProperty('startpage_weather_cities');
    expect(store.snapshot().fields.items.map((i) => i.id)).toEqual(['l1']);
    expect(store.snapshot().fields.grid_columns).toBe(10);
  });

  it('legacy weather cities merge into items, invalid coordinates are dropped as lossy', async () => {
    boot({
      startpage_items: [link()],
      startpage_weather_cities: [weatherCity(), weatherCity({ name: 'Nowhere', lat: 'x', lon: 1 })],
    });
    await store.load();
    // The invalid city makes the load lossy: it is backed up and quarantined (Task 3).
    expect(store.status().quarantined).toBe(true);
    expect(store.quarantine.get().droppedCount).toBe(1);
    const items = store.snapshot().fields.items;
    expect(items.map((i) => i.type)).toEqual(['link', 'weather']);
    expect(items[1].city).toEqual(weatherCity());
    expect(items[1].size).toBe('1x2');
    expect(cs._data.startpage_items).toEqual(items);
    expect(cs._data).not.toHaveProperty('startpage_weather_cities');
  });

  it('valid legacy weather cities are persisted into items and the legacy key is removed', async () => {
    boot({
      startpage_items: [link()],
      startpage_weather_cities: [weatherCity(), weatherCity({ lat: 48.85004 }), weatherCity({ name: 'Rome', lat: 41.9, lon: 12.5 })],
    });
    await store.load();
    const stored = cs._data.startpage_items;
    expect(stored.filter((i) => i.type === 'weather').map((i) => i.city.name)).toEqual(['Paris', 'Rome']);
    expect(cs._data).not.toHaveProperty('startpage_weather_cities');
    expect(setSpy).toHaveBeenCalledTimes(1);
    expect(removeSpy).toHaveBeenCalledWith(['startpage_weather_cities']);
    expect(store.snapshot().fields.items).toEqual(stored);
  });

  it('a city already present as an item is not duplicated but the legacy key is still removed', async () => {
    const existing = { id: 'w', type: 'weather', name: 'Paris', size: '1x2', city: weatherCity() };
    boot({ startpage_items: [existing], startpage_weather_cities: [weatherCity()] });
    await store.load();
    expect(setSpy).not.toHaveBeenCalled();
    expect(cs._data.startpage_items).toEqual([existing]);
    expect(cs._data).not.toHaveProperty('startpage_weather_cities');
  });

  it('a failed write-back is not fatal: status stays ok and the normalized view is kept', async () => {
    boot({ startpage_items: [{ id: 'a', name: 'A', url: 'https://a.test' }], startpage_engines: [] }, { set: reject('quota') });
    const status = await store.load();
    expect(status.load).toBe('ok');
    expect(status.readOnly).toBe(false);
    expect(store.snapshot().fields.items[0].type).toBe('link');
  });

  it('exposes the quarantine flag and notifies subscribers', async () => {
    boot({ startpage_items: [link()], lithium_quarantine: { at: 1 } });
    const events = [];
    store.subscribe((e) => events.push(e.type));
    const status = await store.load();
    expect(status.quarantined).toBe(true);
    expect(events).toEqual(['status', 'quarantine']);
  });

  it('subscribe returns an unsubscribe function and isolates listener errors', async () => {
    boot();
    const good = vi.fn();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    store.subscribe(() => { throw new Error('bad listener'); });
    const off = store.subscribe(good);
    await store.load();
    expect(good).toHaveBeenCalledWith({ type: 'status' });
    off();
    await store.load();
    expect(good).toHaveBeenCalledTimes(1);
  });

  it('concurrent load() calls share one read', async () => {
    const get = vi.fn(async (keys) => cs.storage.local.get(keys));
    boot({ startpage_items: [link()] }, { get });
    const [a, b] = await Promise.all([store.load(), store.load()]);
    expect(a).toEqual(b);
    expect(get).toHaveBeenCalledTimes(1);
  });

  it('snapshot is deeply frozen', async () => {
    boot({ startpage_items: [{ id: 'f', type: 'folder', name: 'F', size: '1x1', children: [link({ id: 'c' })] }] });
    await store.load();
    const snap = store.snapshot();
    expect(Object.isFrozen(snap)).toBe(true);
    expect(Object.isFrozen(snap.fields)).toBe(true);
    expect(Object.isFrozen(snap.fields.items)).toBe(true);
    expect(Object.isFrozen(snap.fields.items[0].children[0])).toBe(true);
    expect(() => { 'use strict'; snap.fields.items[0].name = 'x'; }).toThrow(TypeError);
  });

  it('the stored raw objects are never frozen or aliased by the snapshot', async () => {
    const items = [link()];
    boot({ startpage_items: items });
    await store.load();
    expect(Object.isFrozen(items)).toBe(false);
    expect(store.snapshot().fields.items).not.toBe(items);
  });
});

describe('sp_ localStorage migration (§8.1)', () => {
  it('migrates only when absent and removes sp_ keys after the write succeeds', async () => {
    localStorage.setItem('sp_startpage_items', JSON.stringify([link({ id: 'legacy' })]));
    localStorage.setItem('sp_startpage_engines', JSON.stringify([{ id: 'old', name: 'Old', url: 'https://o.test/?q=%s' }]));
    localStorage.setItem('sp_startpage_wallpaper', JSON.stringify('data:image/png;base64,LEG'));
    boot({ startpage_engines: [{ id: 'kept', name: 'Kept', url: 'https://k.test/?q=%s' }] });
    const status = await store.load();
    expect(status.load).toBe('ok');
    // items and wallpaper were absent -> migrated; engines present -> extension value wins.
    expect(cs._data.startpage_items).toEqual([link({ id: 'legacy' })]);
    expect(cs._data.startpage_wallpaper).toBe('data:image/png;base64,LEG');
    expect(cs._data.startpage_engines[0].id).toBe('kept');
    // All sp_ copies are gone, including the one the extension value superseded.
    expect(localStorage.getItem('sp_startpage_items')).toBeNull();
    expect(localStorage.getItem('sp_startpage_engines')).toBeNull();
    expect(localStorage.getItem('sp_startpage_wallpaper')).toBeNull();
    expect(store.snapshot().fields.items[0].id).toBe('legacy');
  });

  it('migrates sp_startpage_weather_cities too, and the merge consumes it', async () => {
    localStorage.setItem('sp_startpage_items', JSON.stringify([link()]));
    localStorage.setItem('sp_startpage_weather_cities', JSON.stringify([weatherCity()]));
    boot();
    await store.load();
    expect(cs._data.startpage_items.map((i) => i.type)).toEqual(['link', 'weather']);
    expect(cs._data).not.toHaveProperty('startpage_weather_cities');
    expect(localStorage.getItem('sp_startpage_weather_cities')).toBeNull();
  });

  it('sp_ migration set failure keeps sp_ keys and still loads normally', async () => {
    // Controller ruling: the migration is best effort; the load status comes from the main read.
    localStorage.setItem('sp_startpage_items', JSON.stringify([link({ id: 'legacy' })]));
    boot({ startpage_engines: [] }, { set: reject('quota') });
    const status = await store.load();
    expect(localStorage.getItem('sp_startpage_items')).not.toBeNull();
    expect(status).toEqual({ load: 'ok', readOnly: false, readOnlyReason: null, quarantined: false, pendingInit: null, canWrite: true });
    expect(cs._data).not.toHaveProperty('startpage_items');
    // Not migrated this load: the view shows what the extension storage holds (defaults).
    expect(store.snapshot().fields.items.map((i) => i.id)).toEqual(['1', '2', '3']);
  });

  it('a failed sp_ migration is retried by the next load', async () => {
    localStorage.setItem('sp_startpage_items', JSON.stringify([link({ id: 'legacy' })]));
    boot({ startpage_engines: [] });
    let fail = true;
    const realSet = cs.storage.local.set;
    setSpy.mockImplementation((v) => (fail ? Promise.reject(new Error('quota')) : realSet(v)));
    await store.load();
    expect(localStorage.getItem('sp_startpage_items')).not.toBeNull();
    fail = false;
    await store.load();
    expect(localStorage.getItem('sp_startpage_items')).toBeNull();
    expect(store.snapshot().fields.items[0].id).toBe('legacy');
  });

  it('a throwing extension get during migration counts as a failed read', async () => {
    localStorage.setItem('sp_startpage_items', JSON.stringify([link({ id: 'legacy' })]));
    boot({}, { get: reject('boom') });
    const status = await store.load();
    expect(status.load).toBe('read-failed');
    expect(status.readOnly).toBe(true);
    expect(localStorage.getItem('sp_startpage_items')).not.toBeNull();
    expect(writes()).toBe(0);
  });

  it('keeps unparseable sp_ values as raw strings like before', async () => {
    localStorage.setItem('sp_startpage_selected_engine', 'bing'); // not JSON
    boot({ startpage_items: [link()] });
    await store.load();
    expect(cs._data.startpage_selected_engine).toBe('bing');
  });

  // Ported from the removed app.js tests of readLegacyLocalStorage / removeLegacyLocalStorage /
  // migrateLegacyLocalStorage (stage 1 Task 4: those helpers moved into store.js).
  it('writes nothing when localStorage holds no sp_ keys', async () => {
    boot({ startpage_items: [link()] });
    await store.load();
    expect(writes()).toBe(0);
  });

  it('migrates only the sp_ keys that are present (absent keys are omitted)', async () => {
    localStorage.setItem('sp_startpage_items', JSON.stringify([link({ id: 'legacy' })]));
    boot({ startpage_engines: [] });
    await store.load();
    expect(setSpy.mock.calls[0][0]).toEqual({ startpage_items: [link({ id: 'legacy' })] });
    expect(localStorage.getItem('sp_startpage_items')).toBeNull();
  });

  it('an unavailable localStorage is a no-op for the migration and for the sp_ adapter', async () => {
    const saved = globalThis.localStorage;
    Object.defineProperty(globalThis, 'localStorage', { value: undefined, configurable: true, writable: true });
    try {
      boot({ startpage_items: [link()] });
      expect((await store.load()).load).toBe('ok');
      expect(writes()).toBe(0);
      delete globalThis.chrome; // no extension storage either: nothing to read, nothing thrown
      const status = await store.load();
      expect(status.load).toBe('fresh');
    } finally {
      Object.defineProperty(globalThis, 'localStorage', { value: saved, configurable: true, writable: true });
    }
  });

  // Spec §4.3: outside the extension the sp_ keys are the storage, so an unreadable one is a failed read, not an empty install.
  it('outside the extension a throwing localStorage read is read-failed and nothing is written', async () => {
    localStorage.setItem('sp_startpage_items', JSON.stringify([link({ id: 'legacy' })]));
    boot();
    delete globalThis.chrome;
    const setItemSpy = vi.spyOn(Storage.prototype, 'setItem');
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => { throw new Error('denied'); });
    const status = await store.load();
    expect(status).toMatchObject({ load: 'read-failed', readOnly: true });
    expect(store.snapshot().fields).toBeNull();
    expect(await store.saveFields({ grid_columns: 10 })).toBe('read-only');
    expect(setItemSpy).not.toHaveBeenCalled();
  });

  it('does not touch localStorage when there is no extension storage', async () => {
    localStorage.setItem('sp_startpage_items', JSON.stringify([link({ id: 'legacy' })]));
    boot();
    delete globalThis.chrome; // outside the extension the sp_ keys are the storage itself
    const status = await store.load();
    expect(status.load).toBe('ok');
    expect(store.snapshot().fields.items[0].id).toBe('legacy');
    expect(localStorage.getItem('sp_startpage_items')).not.toBeNull();
  });
});

describe('prefs', () => {
  it('wallpaper read failure does not affect data status', async () => {
    // Reject only when the wallpaper keys are asked for: the data load must still succeed.
    boot({ startpage_items: [link()] }, {
      get: async (keys) => {
        const list = Array.isArray(keys) ? keys : [keys];
        if (list.includes('startpage_wallpaper')) throw new Error('wallpaper unreadable');
        return cs.storage.local.get(keys);
      },
    });
    await store.load();
    const before = store.status();
    await expect(store.prefs.get()).resolves.toEqual({ wallpaper: null, blur: 0, dim: 0, readFailed: true });
    expect(store.status()).toEqual(before);
    expect(before.load).toBe('ok');
    expect(before.readOnly).toBe(false);
  });

  it('returns stored values with clamping and ignores wrong types', async () => {
    boot({ startpage_wallpaper: 'data:x', startpage_wallpaper_blur: 99, startpage_wallpaper_dim: -5 });
    await expect(store.prefs.get()).resolves.toEqual({ wallpaper: 'data:x', blur: 20, dim: 0, readFailed: false });
    cs._data.startpage_wallpaper = 123;
    cs._data.startpage_wallpaper_blur = '5';
    await expect(store.prefs.get()).resolves.toEqual({ wallpaper: null, blur: 0, dim: 0, readFailed: false });
  });

  it('prefs.get works while the data load is read-failed', async () => {
    // Only the data keys are unreadable; the preference keys still answer.
    boot({ startpage_wallpaper: 'data:x' }, {
      get: async (keys) => {
        const list = Array.isArray(keys) ? keys : [keys];
        if (list.includes('startpage_items')) throw new Error('data unreadable');
        return cs.storage.local.get(keys);
      },
    });
    expect((await store.load()).load).toBe('read-failed');
    await expect(store.prefs.get()).resolves.toMatchObject({ wallpaper: 'data:x' });
  });

  it('set writes wallpaper and effects, wallpaper null removes the key', async () => {
    boot({ startpage_wallpaper: 'old' });
    await expect(store.prefs.set({ wallpaper: 'new', blur: 5, dim: 200 })).resolves.toBe('ok');
    expect(cs._data).toMatchObject({ startpage_wallpaper: 'new', startpage_wallpaper_blur: 5, startpage_wallpaper_dim: 80 });
    await expect(store.prefs.set({ wallpaper: null })).resolves.toBe('ok');
    expect(cs._data).not.toHaveProperty('startpage_wallpaper');
    expect(cs._data.startpage_wallpaper_blur).toBe(5);
  });

  it('set returns write-failed when storage rejects', async () => {
    boot({}, { set: reject('quota') });
    await expect(store.prefs.set({ blur: 3 })).resolves.toBe('write-failed');
  });

  it('prefs.set still works when the data store is read-only', async () => {
    boot({}, { get: reject('boom') });
    expect((await store.load()).readOnly).toBe(true);
    expect(await store.prefs.set({ blur: 4 })).toBe('ok');
  });
});

describe('saveFields', () => {
  it('on a read-only store writes nothing and returns read-only', async () => {
    boot({ startpage_items: [link()] }, { get: reject('boom') });
    await store.load();
    expect(await store.saveFields({ items: [link({ id: 'z' })] })).toBe('read-only');
    expect(writes()).toBe(0);
  });

  it('before load() completes returns read-only and writes nothing', async () => {
    boot({ startpage_items: [link()] });
    expect(await store.saveFields({ grid_columns: 9 })).toBe('read-only');
    expect(writes()).toBe(0);
  });

  it('returns write-failed when set rejects and keeps the previous snapshot', async () => {
    boot({ startpage_items: [link()], startpage_grid_columns: 8 });
    await store.load();
    setSpy.mockImplementation(reject('quota'));
    expect(await store.saveFields({ grid_columns: 10 })).toBe('write-failed');
    expect(store.snapshot().fields.grid_columns).toBe(8);
  });

  it('writes only the legacy keys of the fields present, normalized', async () => {
    boot({ startpage_items: [link()], startpage_engines: [], startpage_grid_columns: 8 });
    await store.load();
    expect(await store.saveFields({ grid_columns: 99, selected_engine: 'bing' })).toBe('ok');
    expect(setSpy).toHaveBeenCalledTimes(1);
    expect(setSpy.mock.calls[0][0]).toEqual({ startpage_grid_columns: 12, startpage_selected_engine: 'bing' });
    expect(store.snapshot().fields.grid_columns).toBe(12);
    expect(store.snapshot().fields.items).toEqual([link()]);
    expect(Object.isFrozen(store.snapshot().fields)).toBe(true);
  });

  it('normalizes only the given fields: an items save never touches clocks or engines keys', async () => {
    boot({ startpage_items: [link()] });
    await store.load();
    await store.saveFields({ items: [{ id: 'n', name: 'N', url: 'https://n.test' }] });
    expect(Object.keys(setSpy.mock.calls[0][0])).toEqual(['startpage_items']);
    expect(setSpy.mock.calls[0][0].startpage_items[0].type).toBe('link');
  });

  it('ignores unknown fields and an empty partial without writing', async () => {
    boot({ startpage_items: [link()] });
    await store.load();
    expect(await store.saveFields({ wallpaper: 'x', bogus: 1 })).toBe('ok');
    expect(await store.saveFields({})).toBe('ok');
    expect(writes()).toBe(0);
  });

  it('is allowed on a fresh store', async () => {
    boot();
    expect((await store.load()).load).toBe('fresh');
    expect(await store.saveFields({ selected_engine: 'bing' })).toBe('ok');
    expect(cs._data).toEqual({ startpage_selected_engine: 'bing' });
  });
});

// Review I1: everything after the read fails closed. An unexpected throw while normalizing,
// merging or freezing leaves the store read-failed (no data, no writes); load() never rejects.
describe('load fails closed on unexpected processing errors (review I1)', () => {
  const throwingNormalize = () => {
    const N = globalThis.LithiumNormalize;
    globalThis.LithiumNormalize = Object.freeze({ ...N, normalize() { throw new Error('normalize bug'); } });
  };

  beforeEach(() => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  it('a throwing normalize leaves the store read-failed with zero writes', async () => {
    boot({ startpage_items: [link()], startpage_grid_columns: '9' });
    throwingNormalize();
    const events = [];
    store.subscribe((e) => events.push(e.type));
    const status = await store.load();
    expect(status).toEqual({ load: 'read-failed', readOnly: true, readOnlyReason: 'read-failed', quarantined: false, pendingInit: null, canWrite: false });
    expect(store.snapshot().fields).toBeNull();
    expect(writes()).toBe(0);
    expect(events).toContain('status');
    expect(cs._data.startpage_items).toEqual([link()]);
  });

  it('a throwing normalize on a fresh store is read-failed too', async () => {
    boot();
    throwingNormalize();
    expect((await store.load()).load).toBe('read-failed');
    expect(store.snapshot().fields).toBeNull();
    expect(writes()).toBe(0);
  });

  it('edits after a failed processing write nothing', async () => {
    boot({ startpage_items: [link()] });
    throwingNormalize();
    await store.load();
    expect(await store.saveFields({ items: [link({ id: 'n1' })] })).toBe('read-only');
    expect(await store.quarantine.resolve('continue')).toBe('read-only');
    expect(writes()).toBe(0);
    expect(cs._data.startpage_items).toEqual([link()]);
  });

  it('the status is not writable while processing runs', async () => {
    boot({ startpage_items: [link()] });
    const N = globalThis.LithiumNormalize;
    let seen = null;
    globalThis.LithiumNormalize = Object.freeze({
      ...N,
      normalize(...args) { seen = store.status(); return N.normalize(...args); },
    });
    expect((await store.load()).load).toBe('ok');
    expect(seen).toEqual({ load: 'loading', readOnly: false, readOnlyReason: null, quarantined: false, pendingInit: null, canWrite: false });
  });

  it('load() never rejects, even when the storage area itself throws', async () => {
    cs = createMockChromeStorage({ startpage_items: [link()] });
    store = loadStoreModule({ storage: { get local() { throw new Error('no area'); } } });
    await expect(store.load()).resolves.toEqual({
      load: 'read-failed', readOnly: true, readOnlyReason: 'read-failed', quarantined: false, pendingInit: null, canWrite: false,
    });
    expect(store.snapshot().fields).toBeNull();
  });

  it('failClosed() turns a loaded store read-failed with reason page-failed (page-side backstop, spec §17 row 28)', async () => {
    boot({ startpage_items: [link()] });
    expect((await store.load()).load).toBe('ok');
    expect(store.failClosed()).toEqual({ load: 'read-failed', readOnly: true, readOnlyReason: 'page-failed', quarantined: false, pendingInit: null, canWrite: false });
    expect(store.snapshot().fields).toBeNull();
    expect(await store.saveFields({ items: [] })).toBe('read-only');
    expect(writes()).toBe(0);
  });
});

// Review m2: null counts as missing (stage-1 ruling), so a null key is never materialized.
describe('null keys are not materialized (review m2)', () => {
  it('null items and clocks load defaults without writing them back', async () => {
    boot({ startpage_items: null, startpage_clocks: null, startpage_grid_columns: 10 });
    expect((await store.load()).load).toBe('ok');
    const { fields } = store.snapshot();
    expect(fields.items.map((i) => i.id)).toEqual(['1', '2', '3']);
    expect(fields.clocks).toHaveLength(1);
    expect(fields.grid_columns).toBe(10);
    expect(writes()).toBe(0);
    expect(cs._data.startpage_items).toBeNull();
    expect(cs._data.startpage_clocks).toBeNull();
  });

  it('a null items key still takes valid legacy weather cities (real data is written)', async () => {
    boot({ startpage_items: null, startpage_weather_cities: [weatherCity()] });
    expect((await store.load()).load).toBe('ok');
    expect(setSpy).toHaveBeenCalledTimes(1);
    expect(Object.keys(setSpy.mock.calls[0][0])).toEqual(['startpage_items']);
  });
});
