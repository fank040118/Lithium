import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createMockChromeStorage } from './helpers/mockChromeStorage.js';
import { loadStoreModule, unloadStoreModule } from './helpers/loadStoreModule.js';
import { seedStoreRecords } from './helpers/seedStoreRecords.js';

// LithiumStore basics that do not depend on the load matrix: status shape, subscribe, the frozen
// snapshot, prefs (P-L3) and the load's fail-closed backstops. The lithium_data state matrix, the v1
// / sp_ migration and quarantine creation are in store.load-v2.test.js (stage 2 Task 7); the stage-1
// v1-loader and stage-1 field-save tests were retired with that loader in stage 2 Task 11.

const link = (over = {}) => ({ id: 'l1', type: 'link', name: 'L', url: 'https://a.test', icon: '', size: '1x1', ...over });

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
    boot(seedStoreRecords({ items: [link()] }), { get: reject('boom') });
    const status = await store.load();
    expect(status).toEqual({ load: 'read-failed', readOnly: true, readOnlyReason: 'read-failed', quarantined: false, pendingInit: null, canWrite: false });
    expect(store.status()).toEqual(status);
    expect(store.snapshot().fields).toBeNull();
    expect(writes()).toBe(0);
  });

  it('exposes the quarantine flag and notifies subscribers', async () => {
    boot({ ...seedStoreRecords({ items: [link()] }), lithium_quarantine: { at: 1 } });
    const events = [];
    store.subscribe((e) => events.push(e.type));
    const status = await store.load();
    expect(status.quarantined).toBe(true);
    expect(events).toEqual(['status', 'quarantine']);
  });

  it('subscribe returns an unsubscribe function and isolates listener errors', async () => {
    boot(seedStoreRecords());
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
    boot(seedStoreRecords({ items: [link()] }), { get });
    const [a, b] = await Promise.all([store.load(), store.load()]);
    expect(a).toEqual(b);
    expect(get).toHaveBeenCalledTimes(1);
  });

  it('snapshot is deeply frozen', async () => {
    boot(seedStoreRecords({ items: [{ id: 'f', type: 'folder', name: 'F', size: '1x1', children: [link({ id: 'c' })] }] }));
    await store.load();
    const snap = store.snapshot();
    expect(Object.isFrozen(snap)).toBe(true);
    expect(Object.isFrozen(snap.fields)).toBe(true);
    expect(Object.isFrozen(snap.fields.items)).toBe(true);
    expect(Object.isFrozen(snap.fields.items[0].children[0])).toBe(true);
    expect(() => { 'use strict'; snap.fields.items[0].name = 'x'; }).toThrow(TypeError);
  });

  it('the stored raw objects are never frozen or aliased by the snapshot', async () => {
    const seed = seedStoreRecords({ items: [link()] });
    const items = seed.lithium_data.fields.items;
    boot(seed);
    await store.load();
    expect(Object.isFrozen(items)).toBe(false);
    expect(store.snapshot().fields.items).not.toBe(items);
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

describe('load fails closed (review I1)', () => {
  beforeEach(() => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  it('load() never rejects, even when the storage area itself throws', async () => {
    store = loadStoreModule({ storage: { get local() { throw new Error('no area'); } } });
    await expect(store.load()).resolves.toEqual({
      load: 'read-failed', readOnly: true, readOnlyReason: 'read-failed', quarantined: false, pendingInit: null, canWrite: false,
    });
    expect(store.snapshot().fields).toBeNull();
  });

  it('failClosed() turns a loaded store read-failed with reason page-failed (page-side backstop, spec §17 row 28)', async () => {
    boot(seedStoreRecords({ items: [link()] }));
    expect((await store.load()).load).toBe('ok');
    expect(store.failClosed()).toEqual({ load: 'read-failed', readOnly: true, readOnlyReason: 'page-failed', quarantined: false, pendingInit: null, canWrite: false });
    expect(store.snapshot().fields).toBeNull();
    expect((await store.commit((d) => { d.items = []; })).status).toBe('read-only');
    expect(writes()).toBe(0);
  });
});
