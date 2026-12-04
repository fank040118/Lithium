import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createMockChromeStorage } from './helpers/mockChromeStorage.js';
import { loadStoreModule, unloadStoreModule, STORE_SCRIPTS } from './helpers/loadStoreModule.js';
import { createWorld } from './helpers/world.js';
import { bootV2, NOW, link, defaults, record, atLevel } from './helpers/storeV2.js';
import { granted } from './helpers/syncLockWrites.js';

// World-based tests boot whole pages; under a loaded machine the 5 s default flakes.
vi.setConfig({ testTimeout: 30000 });

// Stage 2 Task 9: the store's change events (spec §4.4 "通知", §6.2; D9, D17, D21, D29; R5-I2, R5-m5,
// T8), refresh(), read-only recovery (spec §17 rows 7, 26, 28; addendum A "store fail-closed",
// "page-side fail-closed", "unified predicate"; m7 row) and the visibility refresh. Rulings F5, F6,
// R-T5a; Task 8 hand-off (one coherent event after a lost grant).

let h; // bootV2 handle
let domListeners; // [target, type, fn] the store registered on document / window

beforeEach(() => {
  loadStoreModule({ storage: createMockChromeStorage().storage });
  localStorage.clear();
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(console, 'debug').mockImplementation(() => {});
  // Every store instance of this file shares one jsdom document: drop what each one registered.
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

async function loaded(initial = { lithium_data: record() }, options = {}) {
  h = bootV2(atLevel(initial), { onChanged: 'chrome', ...options });
  await h.store.load();
  await flush();
  h.setSpy.mockClear();
  h.removeSpy.mockClear();
  h.events.length = 0;
  h.acquires.length = 0;
  return h.store;
}

// Lets queued storage events, lock grants (setTimeout 0) and the reloads / refreshes they start run.
const flush = async (rounds = 5) => {
  for (let i = 0; i < rounds; i += 1) await new Promise((resolve) => setTimeout(resolve, 0));
};
const addItem = (id) => (draft) => { draft.items.push(link({ id, name: id.toUpperCase() })); };
const stored = () => h.cs._data.lithium_data;
// Another page's record chained on `prev` (or on `base` when given).
const next = (prev, over = {}) => record({
  inc: prev.inc, rev: prev.rev + 1, cid: `${prev.cid}+`, base: prev.cid, anc: [`${prev.cid}+`, ...prev.anc],
  writer: 'other-page', fields: { ...prev.fields, grid_columns: (prev.fields.grid_columns || 5) + 1 }, ...over,
});
// Another page writes `value` as lithium_data: storage changes and the event is delivered.
function otherPageWrites(value) {
  const oldValue = h.cs._data.lithium_data;
  h.cs._data.lithium_data = value;
  h.hub.fire({ lithium_data: { oldValue, newValue: value } });
}

describe('one storage listener (R5-m5)', () => {
  it('registers exactly one onChanged listener and only handles the local area', async () => {
    const store = await loaded();
    expect(h.hub.listenerCount()).toBe(1);
    h.hub.fire({ lithium_lock_state: { oldValue: null, newValue: { instanceId: 'b' } } }, 'session');
    h.hub.fire({ lithium_data: { oldValue: record(), newValue: next(record()) } }, 'sync');
    await flush();
    expect(h.events).toEqual([]);
    expect(store.snapshot().cid).toBe('c3');
  });

  it('session area writes dispatch nothing to subscribers, even on a read-failed page', async () => {
    let fail = true;
    const store = await loaded({ lithium_data: record() }, {
      failures: { get: (keys, real) => (fail ? Promise.reject(new Error('io')) : real(keys)) },
    });
    expect(store.status()).toMatchObject({ load: 'read-failed', readOnlyReason: 'read-failed' });
    fail = false;
    h.hub.fire({ lithium_lock_state: { oldValue: null, newValue: { instanceId: 'b' } } }, 'session');
    await flush();
    expect(h.events).toEqual([]);
    expect(store.status().readOnlyReason).toBe('read-failed'); // no recovery load from a session event
  });

  it('a throwing subscriber does not keep the others from the event', async () => {
    const store = await loaded();
    const seen = [];
    store.subscribe(() => { throw new Error('listener bug'); });
    store.subscribe((e) => seen.push(e.type));
    otherPageWrites(next(record()));
    await flush();
    expect(seen).toEqual(['data']);
  });
});

describe('own writes and D17', () => {
  it('events are dispatched after the lock is released, once each', async () => {
    const store = await loaded();
    const seen = [];
    // The data lock (the sync lock the landing's caller holds is its own, stage 3b A2-4).
    const dataHeld = () => h.client.grants().filter((g) => g.lock === 'data').length;
    store.subscribe((e) => seen.push({ name: e.source ? `${e.type}:${e.source}` : e.type, held: dataHeld() }));

    expect(await store.commit(addItem('l2'))).toMatchObject({ status: 'ok' });
    expect(await store.prefs.set({ blur: 3 })).toBe('ok');
    const landing = await granted(store).replace({ ...defaults(), items: [link({ id: 'k1' })] }, {
      sessionId: null,
      expectedCid: store.snapshot().cid,
      sync: (view) => ({ ...view, baseline: { kind: 'known', raw: '2024-06-01T00:00:00.123Z' }, baseUid: 'u1' }),
      quarantine: { droppedCount: 1, raw: { items: 'bad' } },
    });
    expect(landing.status).toBe('ok');
    await flush();

    expect(seen.every((e) => e.held === 0)).toBe(true);
    expect(seen.map((e) => e.name)).toEqual(['data:self', 'prefs', 'data:self', 'quarantine', 'sync:self']);
  });

  it('own write is not reported as other-page, whether its event comes before or after the set resolves', async () => {
    const store = await loaded();
    // Event first (the hub announces before the set resolves).
    const first = await store.commit(addItem('l2'));
    // Event last: the set resolves, the event is delivered later.
    let late = null;
    h.setSpy.mockImplementationOnce(async (obj) => {
      const oldValue = h.cs._data.lithium_data;
      h.cs._data.lithium_data = obj.lithium_data;
      late = { lithium_data: { oldValue, newValue: obj.lithium_data } };
    });
    const second = await store.commit(addItem('l3'));
    h.hub.fire(late);
    await flush();

    expect([first.status, second.status]).toEqual(['ok', 'ok']);
    expect(store.isOwnCid(second.cid)).toBe(true);
    expect(h.eventNames()).toEqual(['data:self', 'data:self']);
    expect(store.snapshot().cid).toBe(second.cid);
  });
});

describe('fork detection (D29)', () => {
  it('fork event marks mine when the overwritten writer is this page', async () => {
    const store = await loaded();
    const mine = await store.commit(addItem('l2'));
    const own = stored();
    h.events.length = 0;
    // A late write that did not chain on this page's record (base c3, not own cid).
    const late = record({ rev: 5, cid: 'x5', base: 'c3', anc: ['x5', 'c3'], writer: 'other-page' });
    otherPageWrites(late);
    await flush();

    expect(h.events[0]).toEqual({ type: 'fork', cid: 'x5', overwrittenCid: mine.cid, overwrittenWriter: own.writer, mine: true });
    expect(h.eventNames()).toEqual(['fork', 'data:other-page']);
  });

  it('cache still advances after a fork', async () => {
    const store = await loaded();
    await store.commit(addItem('l2'));
    h.events.length = 0;
    // Same rev as the cache, different cid: the ordering step refreshes from storage.
    const late = record({ rev: 4, cid: 'x4', base: 'c3', anc: ['x4', 'c3'], writer: 'other-page', fields: { ...defaults(), grid_columns: 9 } });
    otherPageWrites(late);
    await flush();

    expect(h.events[0]).toMatchObject({ type: 'fork', cid: 'x4', mine: true });
    expect(store.snapshot()).toMatchObject({ cid: 'x4', rev: 4 });
    expect(store.snapshot().fields.grid_columns).toBe(9);
    expect(h.eventNames()).toContain('data:refresh');
  });

  it('a fork over another page\'s record is reported with mine false', async () => {
    await loaded();
    const theirs = next(record(), { writer: 'page-b' });
    otherPageWrites(theirs);
    await flush();
    h.events.length = 0;
    otherPageWrites(record({ rev: 5, cid: 'z5', base: 'c3', anc: ['z5', 'c3'], writer: 'page-c' }));
    await flush();
    expect(h.events[0]).toEqual({ type: 'fork', cid: 'z5', overwrittenCid: theirs.cid, overwrittenWriter: 'page-b', mine: false });
  });

  it('a fork whose write the cache already shows is still reported (fork before the drop)', async () => {
    const store = await loaded();
    const mine = await store.commit(addItem('l2'));
    const own = stored();
    const late = record({ rev: 4, cid: 'x4', base: 'c3', anc: ['x4', 'c3'], writer: 'other-page' });
    h.cs._data.lithium_data = late;
    await store.refresh(); // the cache shows x4 before its event arrives: the ordering step drops it
    h.events.length = 0;
    h.hub.fire({ lithium_data: { oldValue: own, newValue: late } });
    await flush();
    expect(h.events).toEqual([{ type: 'fork', cid: 'x4', overwrittenCid: mine.cid, overwrittenWriter: own.writer, mine: true }]);
  });

  it('an own write that overwrote another page\'s record is reported as a fork, not as mine', async () => {
    const store = await loaded();
    const theirs = record({ rev: 4, cid: 'y4', base: 'c3', anc: ['y4', 'c3'], writer: 'page-b' });
    let late = null;
    h.setSpy.mockImplementationOnce(async (obj) => {
      // This page's write lands over page b's (both based on c3); its event comes after the resolve.
      h.cs._data.lithium_data = obj.lithium_data;
      late = { lithium_data: { oldValue: theirs, newValue: obj.lithium_data } };
    });
    const result = await store.commit(addItem('l2'));
    h.events.length = 0;
    h.hub.fire(late);
    await flush();
    expect(h.events).toEqual([{ type: 'fork', cid: result.cid, overwrittenCid: 'y4', overwrittenWriter: 'page-b', mine: false }]);
  });

  it('a commit with an observed fork is write-unknown forked', async () => {
    const store = await loaded(undefined, {
      failures: {
        set: async (obj, real) => {
          if (!('lithium_data' in obj)) return real(obj);
          // The grant is lost while the write is in flight; another page then overwrites it
          // without chaining on it, and this page hears that write.
          for (const g of h.client.grants()) h.client.forceInvalidate(g.grantId);
          await real(obj);
          otherPageWrites(record({ rev: 4, cid: 'x4', base: 'c3', anc: ['x4', 'c3'], writer: 'other-page' }));
          return undefined;
        },
      },
    });
    const result = await store.commit(addItem('l2'));
    expect(result).toMatchObject({ status: 'write-unknown', forked: true, rev: 4 });
    expect(h.events.find((e) => e.type === 'fork')).toMatchObject({ cid: 'x4', overwrittenCid: result.cid, mine: true });
    expect(h.events.some((e) => e.source === 'self')).toBe(false);
    expect(store.snapshot().cid).toBe('x4');
  });

  it('a lost grant judged ok dispatches one data event whose cid matches the snapshot (Task 8 hand-off)', async () => {
    const store = await loaded(undefined, {
      failures: {
        set: async (obj, real) => {
          if (!('lithium_data' in obj)) return real(obj);
          for (const g of h.client.grants()) h.client.forceInvalidate(g.grantId);
          return real(obj);
        },
      },
    });
    const result = await store.commit(addItem('l2'));
    await flush();
    expect(result).toMatchObject({ status: 'ok', rev: 4 });
    const data = h.events.filter((e) => e.type === 'data');
    expect(data).toEqual([{ type: 'data', source: 'self', kind: 'edit', cid: result.cid }]);
    expect(store.snapshot().cid).toBe(result.cid);
  });

  it('firefox same-value event is dropped before the fork check (E16)', async () => {
    world = createWorld({ storageMode: 'firefox', seed: 'firefox-same-value' });
    world.startBackground();
    const a = await openStorePage();
    const b = await openStorePage();
    a.run('LithiumStore.load().then(() => LithiumStore.commit((d) => { d.grid_columns = 8; }));');
    b.run('LithiumStore.load();');
    await world.clock.advance(5000);
    b.run('globalThis.EV = []; LithiumStore.subscribe((e) => EV.push(e));');
    // Firefox announces a rewrite of the same value; its base is not the old cid.
    a.run('chrome.storage.local.get("lithium_data").then((r) => chrome.storage.local.set({ lithium_data: r.lithium_data }));');
    await world.clock.advance(1000);
    expect(JSON.parse(b.run('JSON.stringify(EV)'))).toEqual([]);
    expect(b.run('LithiumStore.snapshot().cid')).toBe(world.storage.dump().lithium_data.cid);
  });
});

describe('ordering (spec §4.4 step 3; D21)', () => {
  it('a newer record of the same incarnation is accepted without a read', async () => {
    const store = await loaded();
    const getSpy = vi.spyOn(h.cs.storage.local, 'get');
    const n = next(record());
    otherPageWrites(n);
    await flush();
    expect(store.snapshot()).toMatchObject({ cid: n.cid, rev: 4 });
    expect(h.events).toEqual([{ type: 'data', source: 'other-page', cid: n.cid }]);
    expect(getSpy).not.toHaveBeenCalled();
  });

  it('a newer record with an unsupported schema is not adopted from the event', async () => {
    const store = await loaded();
    otherPageWrites(next(record(), { schema: 2 }));
    await flush();
    expect(store.snapshot()).toMatchObject({ cid: 'c3', rev: 3 });
    expect(h.events.filter((e) => e.type === 'data')).toEqual([]);
  });

  it('an older unknown cid falls back to refresh, whose result is accepted', async () => {
    const store = await loaded();
    // Storage holds the authoritative value; the event shows an older write nobody chained on.
    h.cs._data.lithium_data = record({ rev: 7, cid: 'c7', base: 'c6', anc: ['c7', 'c6'] });
    h.hub.fire({ lithium_data: { oldValue: record({ rev: 1, cid: 'c1', anc: ['c1'] }), newValue: record({ rev: 2, cid: 'u2', base: 'c1', anc: ['u2', 'c1'] }) } });
    await flush();
    expect(store.snapshot()).toMatchObject({ cid: 'c7', rev: 7 });
  });

  it('delayed or reordered events fall back to refresh and converge', async () => {
    world = createWorld({ seed: 'reordered-events' });
    world.startBackground();
    const a = await openStorePage();
    const b = await openStorePage();
    a.run('LithiumStore.load();');
    b.run('LithiumStore.load();');
    await world.clock.advance(5000);
    b.run('globalThis.EV = []; LithiumStore.subscribe((e) => EV.push(e));');
    world.storage.reorderEvents(b.id, 3);
    a.run(`LithiumStore.commit((d) => { d.grid_columns = 7; })
      .then(() => LithiumStore.rebuild({ ...LithiumStore.snapshot().fields, grid_columns: 8 }, { reason: 'test' }))
      .then(() => LithiumStore.commit((d) => { d.grid_columns = 9; }));`);
    await world.clock.advance(5000);
    world.storage.releaseReordered(b.id);
    await world.clock.advance(1000);

    const final = world.storage.dump().lithium_data;
    expect(final.fields.grid_columns).toBe(9);
    expect(b.run('LithiumStore.snapshot().cid')).toBe(final.cid);
    expect(b.run('LithiumStore.snapshot().fields.grid_columns')).toBe(9);
    const ev = JSON.parse(b.run('JSON.stringify(EV)'));
    expect(ev.some((e) => e.type === 'fork')).toBe(false);
  });
});

describe('refresh()', () => {
  it('re-reads and dispatches data:refresh only when the content changed', async () => {
    const store = await loaded();
    await store.refresh();
    expect(h.events).toEqual([]);
    h.cs._data.lithium_data = next(record());
    await store.refresh();
    expect(h.events).toEqual([{ type: 'data', source: 'refresh' }]);
    expect(store.snapshot().cid).toBe('c3+');
  });

  it('a refresh whose read started before an own commit does not take the snapshot back', async () => {
    let hold = null;
    const store = await loaded(undefined, {
      failures: {
        get: async (keys, real) => {
          const out = await real(keys);
          const isRefreshRead = keys.includes('lithium_data') && keys.includes('lithium_quarantine') && !keys.includes('lithium_auth');
          if (isRefreshRead && hold === null) await new Promise((resolve) => { hold = resolve; });
          return out;
        },
      },
    });
    const refreshing = store.refresh();
    await flush();
    const result = await store.commit(addItem('l2'));
    hold();
    await refreshing;
    expect(store.snapshot().cid).toBe(result.cid);
    expect(h.eventNames()).toEqual(['data:self']);
  });

  it('a read failure leaves a writable store as it was', async () => {
    let fail = false;
    const store = await loaded(undefined, {
      failures: { get: (keys, real) => (fail ? Promise.reject(new Error('io')) : real(keys)) },
    });
    fail = true;
    await expect(store.refresh()).resolves.toBeUndefined();
    expect(store.status()).toMatchObject({ load: 'ok', canWrite: true });
    expect(store.snapshot().cid).toBe('c3');
  });

  it('page-failed refresh does not repopulate the snapshot', async () => {
    const store = await loaded();
    store.failClosed();
    h.events.length = 0;
    h.cs._data.lithium_data = next(record());
    await store.refresh();
    expect(store.snapshot().fields).toBeNull();
    expect(store.status()).toMatchObject({ readOnlyReason: 'page-failed', canWrite: false });
    expect(h.events).toEqual([]);
  });
});

describe('sync and prefs events', () => {
  const T1 = '2024-06-01T00:00:00.123Z';
  const T2 = '2024-07-01T00:00:00.5Z';
  const adoptRaw = (raw) => (view) => ({ ...view, baseline: { kind: 'known', raw }, baseUid: 'u1' });
  const syncEvents = () => h.events.filter((e) => e.type === 'sync');

  it('own sync write is self; another page removing the sync record is other-page', async () => {
    const store = await loaded();
    await granted(store).updateSync(adoptRaw(T1), { sessionId: null });
    await flush();
    expect(syncEvents()).toEqual([{ type: 'sync', source: 'self' }]);
    h.events.length = 0;
    h.hub.fire({ lithium_sync: { oldValue: h.cs._data.lithium_sync, newValue: undefined } });
    await flush();
    expect(syncEvents()).toEqual([{ type: 'sync', source: 'other-page' }]);
  });

  it('another page writing back this page\'s earlier value after a change is other-page', async () => {
    const store = await loaded();
    await granted(store).updateSync(adoptRaw(T1), { sessionId: null });
    await flush();
    const mine = h.cs._data.lithium_sync;
    const theirs = { ...mine, seq: mine.seq + 1, baseline: { kind: 'known', raw: T2 } };
    h.events.length = 0;
    h.hub.fire({ lithium_sync: { oldValue: mine, newValue: theirs } });
    h.hub.fire({ lithium_sync: { oldValue: theirs, newValue: mine } });
    await flush();
    expect(syncEvents()).toEqual([{ type: 'sync', source: 'other-page' }, { type: 'sync', source: 'other-page' }]);
  });

  it('another page\'s wallpaper change is a prefs event', async () => {
    await loaded();
    h.hub.fire({ startpage_wallpaper_dim: { oldValue: 0, newValue: 30 } });
    await flush();
    expect(h.events).toEqual([{ type: 'prefs' }]);
  });
});

describe('quarantine events (addendum m7 row)', () => {
  const pending = { origin: 'local', droppedCount: 2, backupKey: 'lithium_backup_1', consent: null, at: 1 };

  it('another page\'s quarantine record is absorbed before the event', async () => {
    const store = await loaded();
    let seenQuarantined = null;
    store.subscribe((e) => { if (e.type === 'quarantine') seenQuarantined = store.status().quarantined; });
    h.cs._data.lithium_quarantine = pending;
    h.hub.fire({ lithium_quarantine: { oldValue: undefined, newValue: pending } });
    await flush();
    expect(seenQuarantined).toBe(true);
    expect(store.quarantine.get()).toMatchObject({ backupKey: 'lithium_backup_1', consent: null });
    expect(h.eventNames()).toEqual(['quarantine']);
  });

  it('a refresh read that started before a quarantine was taken in does not clear it', async () => {
    let hold = null;
    const store = await loaded(undefined, {
      failures: {
        get: async (keys, real) => {
          const out = await real(keys);
          const isRefreshRead = keys.includes('lithium_data') && keys.includes('lithium_quarantine') && !keys.includes('lithium_auth');
          if (isRefreshRead && hold === null) await new Promise((resolve) => { hold = resolve; });
          return out;
        },
      },
    });
    const refreshing = store.refresh();
    await flush(); // its read saw no quarantine record
    h.cs._data.lithium_quarantine = pending;
    h.hub.fire({ lithium_quarantine: { oldValue: undefined, newValue: pending } });
    await flush();
    hold();
    await refreshing;
    expect(store.status().quarantined).toBe(true);
    expect(h.eventNames()).toEqual(['quarantine']);
  });

  it('a page-failed page absorbs no quarantine and does not reload on local cache events', async () => {
    const store = await loaded();
    store.failClosed();
    h.events.length = 0;
    const getSpy = vi.spyOn(h.cs.storage.local, 'get');
    h.cs._data.lithium_quarantine = pending;
    h.hub.fire({ lithium_quarantine: { oldValue: undefined, newValue: pending } });
    h.hub.fire({ lithium_icon_cache: { oldValue: undefined, newValue: { a: 1 } } });
    await flush();
    expect(store.status()).toMatchObject({ readOnlyReason: 'page-failed', quarantined: false });
    expect(getSpy).not.toHaveBeenCalled();
    expect(h.events).toEqual([]);
  });
});

describe('read-only recovery (spec §17 rows 7, 26, 28)', () => {
  // The first read fails; later reads work unless `state.fail` is set again.
  async function readFailed(initial = { lithium_data: record() }, extra = {}) {
    const state = { fail: true };
    const store = await loaded(initial, {
      failures: { get: (keys, real) => (state.fail ? Promise.reject(new Error('io')) : (extra.get ? extra.get(keys, real) : real(keys))) },
    });
    expect(store.status()).toMatchObject({ load: 'read-failed', readOnlyReason: 'read-failed' });
    state.fail = false;
    return { store, state };
  }

  it('read-failed recovers on the next valid record', async () => {
    const { store } = await readFailed();
    otherPageWrites(next(record()));
    await flush();
    expect(store.status()).toMatchObject({ load: 'ok', readOnly: false, canWrite: true });
    expect(store.snapshot().cid).toBe('c3+');
    expect(h.eventNames()).toContain('status');
  });

  it('any local event, or refresh(), starts the recovery load', async () => {
    const { store, state } = await readFailed();
    h.hub.fire({ lithium_icon_cache: { oldValue: undefined, newValue: { a: 1 } } });
    await flush();
    expect(store.status().load).toBe('ok');

    // Read-failed again; refresh() recovers too.
    state.fail = true;
    await store.load();
    expect(store.status().readOnlyReason).toBe('read-failed');
    state.fail = false;
    await store.refresh();
    expect(store.status().load).toBe('ok');
  });

  it('a recovery load that fails again dispatches no repeated status event', async () => {
    const { store, state } = await readFailed();
    state.fail = true;
    h.events.length = 0;
    h.hub.fire({ lithium_icon_cache: { oldValue: undefined, newValue: { a: 1 } } });
    await flush();
    expect(store.status().readOnlyReason).toBe('read-failed');
    expect(h.events).toEqual([]);
  });

  it('reload during read-failed recovery never exposes a writable loading state', async () => {
    const seen = [];
    const { store } = await readFailed(undefined, {
      get: async (keys, real) => {
        seen.push(globalThis.LithiumStore.status());
        return real(keys);
      },
    });
    h.hub.fire({ lithium_icon_cache: { oldValue: undefined, newValue: { a: 1 } } });
    await flush();
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.every((s) => s.canWrite === false && s.load === 'read-failed' && s.readOnly === true)).toBe(true);
    expect(store.status().canWrite).toBe(true);
  });

  it('a recovery load whose processing throws stays read-only with zero writes (addendum A "store fail-closed")', async () => {
    const { store } = await readFailed({ lithium_data: record() }, {
      get: async (keys, real) => {
        const out = await real(keys);
        // A record whose shell check throws: the processing after the read fails.
        return { ...out, lithium_data: new Proxy({}, { get() { throw new Error('processing bug'); } }) };
      },
    });
    h.hub.fire({ lithium_icon_cache: { oldValue: undefined, newValue: { a: 1 } } });
    await flush();
    expect(store.status()).toMatchObject({ load: 'read-failed', readOnlyReason: 'read-failed', canWrite: false });
    expect(h.writes()).toBe(0);
    expect(await store.commit(addItem('l2'))).toEqual({ status: 'read-only', readOnlyReason: 'read-failed' });
  });

  it('a read-failed page does not absorb a quarantine event; the recovery load reads it', async () => {
    const pending = { origin: 'local', droppedCount: 2, backupKey: 'lithium_backup_1', consent: null, at: 1 };
    const { store } = await readFailed();
    const quarantinedAtEvent = [];
    store.subscribe((e) => quarantinedAtEvent.push([e.type, store.status().load, store.status().quarantined]));
    h.cs._data.lithium_quarantine = pending;
    h.hub.fire({ lithium_quarantine: { oldValue: undefined, newValue: pending } });
    expect(store.status().quarantined).toBe(false); // not absorbed while read-only
    await flush();
    expect(store.status()).toMatchObject({ load: 'ok', quarantined: true });
    expect(quarantinedAtEvent.filter(([, load]) => load === 'read-failed')).toEqual([]);
  });

  it('page adoption failure stays read-only across local cache events', async () => {
    const store = await loaded();
    store.failClosed();
    h.hub.fire({ lithium_icon_cache: { oldValue: undefined, newValue: { a: 1 } } });
    h.hub.fire({ weather_cache: { oldValue: undefined, newValue: { t: 1 } } });
    otherPageWrites(next(record()));
    await flush();
    expect(store.status()).toMatchObject({ load: 'read-failed', readOnlyReason: 'page-failed', canWrite: false });
    expect(store.snapshot().fields).toBeNull();
    expect(await store.commit(addItem('l2'))).toEqual({ status: 'read-only', readOnlyReason: 'page-failed' });
    expect(h.writes()).toBe(0);
  });

  it('unsupported-schema is not recovered by events', async () => {
    const store = await loaded({ lithium_data: record({ schema: 2 }) });
    expect(store.status().readOnlyReason).toBe('unsupported-schema');
    const getSpy = vi.spyOn(h.cs.storage.local, 'get');
    otherPageWrites(record({ schema: 2, rev: 4, cid: 'c4', base: 'c3', anc: ['c4', 'c3'] }));
    await flush();
    expect(getSpy).not.toHaveBeenCalled();
    expect(store.status().readOnlyReason).toBe('unsupported-schema');
  });

  it('lock-unavailable store reloads when the client becomes ready', async () => {
    h = bootV2({}, { onChanged: 'chrome' });
    h.client.setUnavailable(true);
    await h.store.load();
    expect(h.store.status()).toMatchObject({ load: 'lock-unavailable', readOnlyReason: 'lock-unavailable' });
    h.client.setUnavailable(false);
    await flush();
    expect(h.store.status()).toMatchObject({ load: 'fresh', canWrite: true });
    expect(h.cs._data.lithium_data).toBeTruthy();
  });
});

describe('pending initialization (ruling F5)', () => {
  const WAIT = 3000;

  it('another page\'s lithium_data event retries a pending initialization', async () => {
    vi.useFakeTimers({ now: NOW });
    h = bootV2({ startpage_items: [link()] }, { waitTimeout: WAIT, onChanged: 'chrome' });
    const held = h.client.acquire('data', { holderId: 'other-page' });
    await vi.advanceTimersByTimeAsync(0);
    const other = await held;
    const loading = h.store.load();
    await vi.advanceTimersByTimeAsync(WAIT);
    expect(await loading).toMatchObject({ load: 'initializing', pendingInit: 'migration' });
    h.acquires.length = 0;

    // The other page initializes and releases; its event arrives long before the 1000 ms retry timer.
    const rec = record({ writer: 'other-page' });
    h.cs._data.lithium_data = rec;
    h.cs._data.lithium_migration = { from: 'v1', to: 1, at: NOW };
    other.release();
    h.hub.fire({ lithium_data: { oldValue: undefined, newValue: rec } });
    await vi.advanceTimersByTimeAsync(20);

    expect(h.acquires).toHaveLength(1);
    expect(h.store.status()).toMatchObject({ load: 'ok', pendingInit: null, canWrite: true });
    expect(h.store.snapshot().cid).toBe('c3');
  });
});

describe('auth events in a batch (stage 3a A1-8, review 2 N12)', () => {
  it('an auth change and a sync change in one onChanged batch dispatch auth first', async () => {
    const authRecord = { schema: 1, inc: 'ai', seq: 1, sessionId: 's1', signedOut: true };
    await loaded({ lithium_data: record(), lithium_auth: authRecord });
    const next = { ...authRecord, seq: 2, sessionId: 's2' };
    const sync = {
      schema: 1, inc: 'si', seq: 1, baseUid: null, baseline: { kind: 'unknown' }, syncedCid: 'c3',
      pending: null, hold: null, inflight: null, writer: 'p',
    };
    h.cs._data.lithium_auth = next;
    h.cs._data.lithium_sync = sync;
    h.hub.fire({
      lithium_sync: { oldValue: undefined, newValue: sync },
      lithium_auth: { oldValue: authRecord, newValue: next },
    });
    await flush();
    expect(h.eventNames()).toEqual(['auth:other-page', 'sync:other-page']);
    expect(h.store.readAuth().sessionId).toBe('s2');
  });
});

describe('visibility (spec §4.4 末条, T8)', () => {
  function setVisibility(state) {
    Object.defineProperty(document, 'visibilityState', { get: () => state, configurable: true });
    document.dispatchEvent(new Event('visibilitychange'));
  }

  function pageshow(persisted) {
    const ev = new Event('pageshow');
    Object.defineProperty(ev, 'persisted', { value: persisted });
    window.dispatchEvent(ev);
  }

  it('pageshow persisted checks grants before refreshing', async () => {
    const store = await loaded();
    const order = [];
    vi.spyOn(h.client, 'checkAll').mockImplementation(() => { order.push('checkAll'); });
    const realGet = h.cs.storage.local.get;
    vi.spyOn(h.cs.storage.local, 'get').mockImplementation((keys) => { order.push('get'); return realGet(keys); });
    h.cs._data.lithium_data = next(record());

    pageshow(false);
    await flush();
    expect(order).toEqual([]);

    pageshow(true);
    await flush();
    expect(order).toEqual(['checkAll', 'get', 'get']); // lithium_auth first (A1-8), then the records
    expect(store.snapshot().cid).toBe('c3+');
    // Stage 3b A4-1: 'shown' follows the refresh's own events.
    expect(h.eventNames()).toEqual(['data:refresh', 'shown']);
  });

  it('becoming visible checks grants, then refreshes; becoming hidden does nothing', async () => {
    const store = await loaded();
    const order = [];
    vi.spyOn(h.client, 'checkAll').mockImplementation(() => { order.push('checkAll'); });
    const realGet = h.cs.storage.local.get;
    vi.spyOn(h.cs.storage.local, 'get').mockImplementation((keys) => { order.push('get'); return realGet(keys); });

    setVisibility('hidden');
    await flush();
    expect(order).toEqual([]);
    setVisibility('visible');
    await flush();
    expect(order).toEqual(['checkAll', 'get', 'get']); // lithium_auth first (A1-8), then the records
    expect(store.status().load).toBe('ok');
    expect(h.eventNames()).toEqual(['shown']); // only on becoming visible (A4-1)
  });

  it("'shown' is dispatched even when refresh fails", async () => {
    await loaded();
    // A refresh that rejects: its storage read fails and the warning it logs throws as well.
    vi.spyOn(h.cs.storage.local, 'get').mockRejectedValue(new Error('read failed'));
    vi.spyOn(console, 'warn').mockImplementation(() => { throw new Error('warn failed'); });
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});

    setVisibility('visible');
    await flush();

    expect(errors).toHaveBeenCalledWith('[Lithium] Refresh on show failed:', expect.any(Error));
    expect(h.eventNames()).toEqual(['shown']);
  });
});

// World pages (real broker, shared storage with real event semantics).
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
