import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createMockChromeStorage } from './helpers/mockChromeStorage.js';
import { loadStoreModule, unloadStoreModule, STORE_SCRIPTS } from './helpers/loadStoreModule.js';
import { createWorld } from './helpers/world.js';
import { bootV2, NOW, link, defaults, record, atLevel } from './helpers/storeV2.js';
import { granted } from './helpers/syncLockWrites.js';

// World-based tests boot whole pages; under a loaded machine the 5 s default flakes.
vi.setConfig({ testTimeout: 30000 });

// Stage 2 Task 8: commit / rebuild and the commit verdict (spec §4.3, §4.4 "授权失效后的 commit 判定";
// D2–D4, D11, D14, D17, D26; review I3, I5, I10; review #2 I1, #3 I1, m1; check #4; addendum A
// "unified predicate"; addendum C fresh / serialization rows; rulings F4, F6, F7, R-T5a).

let h; // bootV2 handle

beforeEach(() => {
  // Globals for the fixtures built before bootV2() (defaults(), record()).
  loadStoreModule({ storage: createMockChromeStorage().storage });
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

// A loaded store over a valid record; writes and events of the load are cleared.
async function loaded(initial = { lithium_data: record() }, options) {
  h = bootV2(atLevel(initial), options);
  await h.store.load();
  h.setSpy.mockClear();
  h.removeSpy.mockClear();
  h.events.length = 0;
  h.acquires.length = 0;
  return h.store;
}

const addItem = (id) => (draft) => { draft.items.push(link({ id, name: id.toUpperCase() })); };
const stored = () => h.cs._data.lithium_data;
const dataSets = () => h.setSpy.mock.calls.filter(([obj]) => 'lithium_data' in obj);
// The commit's own locked read: lithium_data and the transit, nothing else.
// The commit's locked read: lithium_data and the sync view keys (stage 3b: lithium_sync), no auth or quarantine.
const isCommitRead = (keys) => Array.isArray(keys) && keys.includes('lithium_data') && keys.includes('lithium_sync')
  && !keys.includes('lithium_auth') && !keys.includes('lithium_quarantine');

describe('commit results (§10.3 "commit 返回值")', () => {
  it('ok: one set of the next record, based on the locked read, snapshot and self event after release', async () => {
    const store = await loaded();
    let grantsAtEvent = null;
    store.subscribe((e) => { if (e.type === 'data') grantsAtEvent = h.client.grants().length; });

    const result = await store.commit(addItem('l2'));

    expect(result).toEqual({ status: 'ok', cid: stored().cid, rev: 4 });
    expect(h.setSpy).toHaveBeenCalledTimes(1);
    expect(h.setKeys()).toEqual(['lithium_data']);
    expect(stored()).toMatchObject({ inc: 'inc0', rev: 4, base: 'c3', pristine: false });
    expect(stored().anc.slice(0, 3)).toEqual([result.cid, 'c3', 'c2']);
    expect(stored().fields.items.map((i) => i.id)).toEqual(['l1', 'l2']);
    expect(store.snapshot()).toMatchObject({ cid: result.cid, rev: 4, inc: 'inc0', pristine: false });
    expect(store.snapshot().fields.items.map((i) => i.id)).toEqual(['l1', 'l2']);
    expect(Object.isFrozen(store.snapshot().anc)).toBe(true);
    expect(h.events).toEqual([{ type: 'data', source: 'self', kind: 'edit', cid: result.cid }]);
    expect(grantsAtEvent).toBe(0); // D17: dispatched after the release
    expect(h.client.grants()).toEqual([]);
  });

  it('the mutator gets a deep copy of the locked fields and { rev, cid }', async () => {
    const store = await loaded();
    let seen;
    await store.commit((draft, ctx) => {
      seen = ctx;
      draft.items[0].name = 'changed';
    });
    expect(seen).toEqual({ rev: 3, cid: 'c3' });
    expect(stored().fields.items[0].name).toBe('changed');
  });

  it('mutator abort returns aborted with its reason and writes nothing', async () => {
    const store = await loaded();
    expect(await store.commit(() => ({ abort: 'target-missing' }))).toEqual({ status: 'aborted', reason: 'target-missing' });
    expect(h.writes()).toBe(0);
    expect(h.events).toEqual([]);
    expect(h.client.grants()).toEqual([]);
  });

  it('a throwing mutator is aborted(mutator-threw) with zero writes (D14)', async () => {
    const store = await loaded();
    expect(await store.commit(() => { throw new Error('bug'); })).toEqual({ status: 'aborted', reason: 'mutator-threw' });
    expect(h.writes()).toBe(0);
  });

  it('unchanged content writes nothing', async () => {
    const store = await loaded();
    expect(await store.commit(() => {})).toEqual({ status: 'unchanged', cid: 'c3', rev: 3 });
    expect(await store.commit((d) => { d.items[0].name = 'L'; })).toMatchObject({ status: 'unchanged' });
    expect(h.writes()).toBe(0);
    expect(h.events).toEqual([]);
  });

  it('expectRev mismatch is stale', async () => {
    const store = await loaded();
    const mutator = vi.fn(addItem('l2'));
    expect(await store.commit(mutator, { expectRev: 2 })).toEqual({ status: 'stale', cid: 'c3', rev: 3 });
    expect(mutator).not.toHaveBeenCalled();
    expect(h.writes()).toBe(0);
    expect(await store.commit(mutator, { expectRev: 3 })).toMatchObject({ status: 'ok', rev: 4 });
  });

  it('lossy mutator result is quarantined-lossy', async () => {
    const store = await loaded();
    expect(await store.commit((d) => { d.items.push({ type: 'bogus' }); })).toEqual({ status: 'quarantined-lossy' });
    expect(h.writes()).toBe(0);
  });

  it('read-only: an unsupported-schema or read-failed store refuses with zero writes', async () => {
    let store = await loaded({ lithium_data: record({ schema: 2 }) });
    expect(await store.commit(addItem('l2'))).toEqual({ status: 'read-only', readOnlyReason: 'unsupported-schema' });
    expect(h.acquires).toEqual([]);
    unloadStoreModule();
    store = await loaded({}, { failures: { get: () => Promise.reject(new Error('boom')) } });
    expect(await store.commit(addItem('l2'))).toEqual({ status: 'read-only', readOnlyReason: 'read-failed' });
    expect(h.writes()).toBe(0);
  });

  it('commit before load resolves is refused (ruling F7: the commit part)', async () => {
    h = bootV2(atLevel({ lithium_data: record() }));
    expect(await h.store.commit(addItem('l2'))).toEqual({ status: 'read-only', readOnlyReason: null });
    const loading = h.store.load();
    expect(await h.store.commit(addItem('l2'))).toEqual({ status: 'read-only', readOnlyReason: null });
    await loading;
    expect(h.writes()).toBe(0);
    expect(h.acquires).toEqual([]);
  });

  it('lock-unavailable and lock-timeout', async () => {
    const store = await loaded(undefined, { waitTimeout: 50 });
    const other = await h.client.acquire('data', { holderId: 'other' });
    expect(await store.commit(addItem('l2'))).toEqual({ status: 'lock-timeout' });
    expect(store.status()).toMatchObject({ readOnly: false, canWrite: true }); // D26: not read-only
    other.release();
    h.client.setUnavailable(true);
    expect(await store.commit(addItem('l2'))).toEqual({ status: 'lock-unavailable' });
    expect(h.writes()).toBe(0);
  });

  it('rejected set returns write-failed and dispatches nothing', async () => {
    const store = await loaded(undefined, {
      failures: { set: (obj, real) => ('lithium_data' in obj && obj.lithium_data.rev === 4 ? Promise.reject(new Error('quota')) : real(obj)) },
    });
    expect(await store.commit(addItem('l2'))).toEqual({ status: 'write-failed' });
    expect(stored().cid).toBe('c3');
    expect(store.snapshot()).toMatchObject({ cid: 'c3', rev: 3 });
    expect(h.events).toEqual([]);
    expect(h.client.grants()).toEqual([]);
  });
});

describe('a write landing after the store turned read-only (Task 8 review Minor 5)', () => {
  it('adopts nothing and dispatches no data event', async () => {
    const store = await loaded(undefined, {
      failures: { set: async (obj, real) => { await real(obj); store.failClosed(); } },
    });
    h.events.length = 0;
    expect(await store.commit(addItem('l2'))).toMatchObject({ status: 'ok' });
    expect(h.events.filter((e) => e.type === 'data')).toEqual([]);
    expect(store.snapshot().fields).toBeNull();
  });
});

describe('commit over a record it cannot chain on (review I3)', () => {
  it.each([
    ['deleted', undefined, 'record-invalid'],
    ['broken', { schema: 1, cid: 7 }, 'record-invalid'],
    ['higher-schema', 'schema2', 'record-unsupported'],
  ])('commit over a %s record aborts with zero writes and reloads', async (_name, value, reason) => {
    const store = await loaded({ lithium_data: record() });
    // Another page changed lithium_data after this page loaded (no lithium_migration: a reload of a
    // deleted / broken record migrates, a higher schema is unsupported).
    if (value === undefined) delete h.cs._data.lithium_data;
    else h.cs._data.lithium_data = value === 'schema2' ? record({ schema: 2 }) : value;
    const mutator = vi.fn(addItem('l2'));

    const result = await store.commit(mutator);

    expect(result).toEqual({ status: 'aborted', reason });
    expect(mutator).not.toHaveBeenCalled(); // D11: never on defaults
    expect(h.writes()).toBe(0);
    const reloaded = await store.load(); // the reload commit started (shared in-flight load)
    if (reason === 'record-unsupported') {
      expect(reloaded).toMatchObject({ load: 'unsupported-schema', readOnly: true });
      expect(h.writes()).toBe(0);
    } else {
      expect(reloaded).toMatchObject({ readOnly: false, canWrite: true }); // fresh / migrated anew
    }
  });
});

describe('the commit verdict after a lost grant (§4.4; Review Focus 2)', () => {
  it('own cid is registered before set so an early event is not reported as other-page (I10)', async () => {
    const store = await loaded(undefined, {
      failures: { set: (obj, real) => { seenOwn = store.isOwnCid(obj.lithium_data.cid); return real(obj); } },
    });
    let seenOwn = null;
    const result = await store.commit(addItem('l2'));
    expect(seenOwn).toBe(true);
    expect(store.isOwnCid(result.cid)).toBe(true);
    expect(store.isOwnCid('c3')).toBe(false);
  });

  it('lock-lost before the write redoes at the queue tail at most twice, each with a fresh holderId', async () => {
    const order = [];
    const store = await loaded(undefined, {
      failures: {
        get: async (keys, real) => {
          const out = await real(keys);
          if (isCommitRead(keys)) {
            order.push('read');
            // Another holder queues now; then this grant is lost before the write is issued.
            if (order.length === 1) {
              h.client.acquire('data', { holderId: 'other' }).then((g) => { order.push('other'); g.release(); });
            }
            for (const g of h.client.grants()) h.client.forceInvalidate(g.grantId);
          }
          return out;
        },
      },
    });

    const result = await store.commit(addItem('l2'));

    expect(result).toEqual({ status: 'lock-lost' });
    expect(order).toEqual(['read', 'other', 'read', 'read']); // 1 + COMMIT_REDO_MAX attempts, redo at the tail
    const ids = h.acquires.filter((a) => a.holderId !== 'other').map((a) => a.holderId);
    expect(ids).toHaveLength(3);
    expect(new Set(ids).size).toBe(3);
    expect(h.writes()).toBe(0);
  });

  it('a redo that gets a valid grant commits normally', async () => {
    let lost = 0;
    const store = await loaded(undefined, {
      failures: {
        get: async (keys, real) => {
          const out = await real(keys);
          if (isCommitRead(keys) && lost === 0) {
            lost += 1;
            for (const g of h.client.grants()) h.client.forceInvalidate(g.grantId);
          }
          return out;
        },
      },
    });
    expect(await store.commit(addItem('l2'))).toMatchObject({ status: 'ok', rev: 4 });
    expect(h.acquires).toHaveLength(2);
  });

  // The write is issued, then the grant is lost before it lands (a slow set past the lease).
  function loseGrantDuringSet(after) {
    return {
      failures: {
        set: async (obj, real) => {
          if (!('lithium_data' in obj)) return real(obj);
          for (const g of h.client.grants()) h.client.forceInvalidate(g.grantId);
          await real(obj);
          if (after) after(obj.lithium_data);
          return undefined;
        },
      },
    };
  }

  it('slow set past lease still resolves ok when cid is in anc', async () => {
    const store = await loaded(undefined, loseGrantDuringSet());
    const result = await store.commit(addItem('l2'));
    expect(result).toEqual({ status: 'ok', cid: stored().cid, rev: 4 });
    expect(store.snapshot().cid).toBe(result.cid);
    // One coherent event whose cid is the snapshot's (Task 8 hand-off, folded in Task 9).
    expect(h.events).toEqual([{ type: 'data', source: 'self', kind: 'edit', cid: result.cid }]);
  });

  it('set resolved but cid missing from anc is write-unknown', async () => {
    const store = await loaded(undefined, loseGrantDuringSet(() => {
      // Another page wrote over it without chaining on it (no fork event is observed: Task 9).
      h.cs._data.lithium_data = record({ inc: 'other', rev: 9, cid: 'x9', base: 'c3', anc: ['x9', 'c3'] });
    }));
    const result = await store.commit(addItem('l2'));
    expect(result).toMatchObject({ status: 'write-unknown', rev: 4 });
    expect(result.forked).toBeUndefined();
    expect(h.events.some((e) => e.source === 'self')).toBe(false);
    expect(store.snapshot().cid).toBe('x9'); // the refresh result is accepted (D9)
  });

  it('anc truncation counts as ok', async () => {
    const store = await loaded(undefined, loseGrantDuringSet((mine) => {
      // Same incarnation, far enough ahead that this cid left the ancestor window.
      h.cs._data.lithium_data = record({ inc: mine.inc, rev: mine.rev + 2, cid: 'y', base: 'y0', anc: ['y', 'y0'] });
    }));
    expect(await store.commit(addItem('l2'))).toMatchObject({ status: 'ok', rev: 4 });
  });

  it('just short of the window is still write-unknown', async () => {
    const store = await loaded(undefined, loseGrantDuringSet((mine) => {
      h.cs._data.lithium_data = record({ inc: mine.inc, rev: mine.rev + 1, cid: 'y', base: 'y0', anc: ['y', 'y0'] });
    }));
    expect(await store.commit(addItem('l2'))).toMatchObject({ status: 'write-unknown' });
  });

  it('a set rejected after the grant was lost is write-failed', async () => {
    const store = await loaded(undefined, {
      failures: {
        set: async (obj, real) => {
          if (!('lithium_data' in obj)) return real(obj);
          for (const g of h.client.grants()) h.client.forceInvalidate(g.grantId);
          throw new Error('quota');
        },
      },
    });
    expect(await store.commit(addItem('l2'))).toEqual({ status: 'write-failed' });
    expect(h.events).toEqual([]);
  });
});

describe('rebuild', () => {
  it('writes a new ancestor chain (kind rebuild) and no sync representation (D5a)', async () => {
    const sync = {
      schema: 1, inc: 'si', seq: 1, baseUid: null, baseline: { kind: 'unknown' }, syncedCid: 'c2',
      pending: null, hold: null, inflight: null, writer: 'p',
    };
    const store = await loaded({ lithium_data: record(), lithium_sync: sync });
    const fields = { ...defaults(), items: [link({ id: 'r1' })] };
    const result = await store.rebuild(fields, { reason: 'test' });
    expect(result).toMatchObject({ status: 'ok', rev: 4 });
    expect(h.setKeys()).toEqual(['lithium_data']);
    expect(stored()).toMatchObject({ inc: 'inc0', rev: 4, base: 'c3', pristine: false });
    expect(stored().anc).toEqual([result.cid]);
    expect(h.cs._data.lithium_sync).toEqual(sync);
    expect(h.events).toEqual([{ type: 'data', source: 'self', kind: 'rebuild', cid: result.cid }]);
  });

  it('unchanged content writes nothing (D3)', async () => {
    const store = await loaded();
    expect(await store.rebuild(record().fields)).toMatchObject({ status: 'unchanged' });
    expect(h.writes()).toBe(0);
  });
});

describe('every write sets base to the cid read inside the lock (D29 premise)', () => {
  // The page loaded c3; by the time of the write another page has written c4 on top.
  const moved = () => {
    h.cs._data.lithium_data = record({ rev: 4, cid: 'c4', base: 'c3', anc: ['c4', 'c3', 'c2'] });
  };

  it('commit', async () => {
    const store = await loaded();
    moved();
    expect(await store.commit(addItem('l2'))).toMatchObject({ status: 'ok', rev: 5 });
    expect(stored()).toMatchObject({ base: 'c4', rev: 5 });
  });

  it('rebuild', async () => {
    const store = await loaded();
    moved();
    expect(await store.rebuild({ ...defaults(), items: [] })).toMatchObject({ status: 'ok', rev: 5 });
    expect(stored()).toMatchObject({ base: 'c4', rev: 5 });
  });

  it('replace', async () => {
    const store = await loaded();
    moved();
    const result = await granted(store).replace({ ...defaults(), items: [] }, { sessionId: null, expectedCid: 'c4', sync: (v) => v });
    expect(result).toMatchObject({ status: 'ok' });
    expect(stored()).toMatchObject({ base: 'c4', rev: 5 });
  });
});

describe('status and lock discipline', () => {
  it('fresh status after the first commit follows the documented rule (ruling F4: stays fresh)', async () => {
    h = bootV2();
    expect((await h.store.load()).load).toBe('fresh');
    expect(await h.store.commit(addItem('l2'))).toMatchObject({ status: 'ok' });
    expect(h.store.status()).toMatchObject({ load: 'fresh', canWrite: true });
    expect(h.store.snapshot().pristine).toBe(false);
  });

  it('public write calls never nest a lock acquisition (review I5)', async () => {
    // The load's rebuild branch (lossy record) takes exactly one lock.
    h = bootV2({ lithium_data: record({ fields: { ...defaults(), items: [link(), { type: 'bogus' }] } }) });
    await h.store.load();
    expect(h.acquires).toHaveLength(1);
    // Each public write: one acquire.
    h.acquires.length = 0;
    await h.store.commit(addItem('l2'));
    expect(h.acquires).toHaveLength(1);
    h.acquires.length = 0;
    await granted(h.store).updateSync((v) => v, { sessionId: null });
    await h.store.prefs.set({ blur: 3 });
    await h.store.quarantine.resolve('continue');
    // The sync lock the test takes for updateSync (stage 3b A2-4) is the caller's, not the store's.
    expect(h.acquires.filter((a) => a.lock === 'data')).toHaveLength(3);
  });

  it('no write ever happens while the lock client is unavailable (D26)', async () => {
    const store = await loaded({ lithium_data: record(), lithium_quarantine: { origin: 'local', droppedCount: 1, backupKey: null, consent: null, at: 1 } });
    h.client.setUnavailable(true);
    expect(await store.commit(addItem('l2'))).toEqual({ status: 'lock-unavailable' });
    expect(await store.rebuild({ ...defaults() })).toEqual({ status: 'lock-unavailable' });
    // No sync lock to be had either: a grant the caller would hold stands in (stage 3b A2-4).
    const syncGrant = Object.freeze({ lock: 'sync', holderId: 'sync-test', invalidated: false });
    expect(await store.replace({ ...defaults() }, { sessionId: null, expectedCid: 'c3', sync: (v) => v, syncGrant })).toEqual({ status: 'lock-unavailable' });
    expect(await store.updateSync((v) => v, { sessionId: null, syncGrant })).toEqual({ status: 'lock-unavailable' });
    expect(await store.prefs.set({ blur: 3 })).toBe('lock-unavailable');
    expect(await store.quarantine.resolve('continue')).toBe('lock-unavailable');
    expect(await store.quarantine.backupCloudRaw({ a: 1 })).toEqual({ status: 'lock-unavailable' });
    expect(h.writes()).toBe(0);
  });

  it('prefs.set holds the data lock', async () => {
    const store = await loaded();
    let grantsAtSet = null;
    h.setSpy.mockImplementation(async (obj) => {
      grantsAtSet = h.client.grants().map((g) => g.lock);
      return h.cs.storage.local.set(obj);
    });
    expect(await store.prefs.set({ blur: 4, dim: 10, wallpaper: 'data:x' })).toBe('ok');
    expect(grantsAtSet).toEqual(['data']);
    expect(h.setKeys()).toEqual(['startpage_wallpaper', 'startpage_wallpaper_blur', 'startpage_wallpaper_dim']);
    expect(await store.prefs.set({ wallpaper: null })).toBe('ok');
    expect(h.removeSpy).toHaveBeenCalledWith('startpage_wallpaper');
    expect(h.cs._data.startpage_wallpaper).toBeUndefined();
    expect(h.client.grants()).toEqual([]);
    expect(h.acquires).toHaveLength(2);
  });

  it('prefs.set reports lock-timeout and write-failed', async () => {
    const store = await loaded(undefined, { waitTimeout: 50, failures: { remove: () => Promise.reject(new Error('quota')) } });
    expect(await store.prefs.set({ wallpaper: null })).toBe('write-failed');
    const other = await h.client.acquire('data', { holderId: 'other' });
    expect(await store.prefs.set({ blur: 1 })).toBe('lock-timeout');
    other.release();
  });

  it('prefs.set after a lost grant: ok only when a re-read shows the write (review Minor 2, 3)', async () => {
    let clobber = false;
    const store = await loaded(undefined, {
      failures: {
        set: async (obj, real) => {
          for (const g of h.client.grants()) h.client.forceInvalidate(g.grantId);
          await real(obj);
          if (clobber) await real({ startpage_wallpaper_blur: 19 }); // another page wrote after us
        },
      },
    });
    expect(await store.prefs.set({ blur: 4, wallpaper: null })).toBe('ok'); // set and removal both issued
    expect(h.removeSpy).toHaveBeenCalledWith('startpage_wallpaper');
    clobber = true;
    expect(await store.prefs.set({ blur: 5 })).toBe('write-failed');
  });

  it('prefs.set: a rejected set does not settle the write while the removal is still in flight', async () => {
    let finishRemove;
    const store = await loaded(undefined, {
      failures: {
        set: () => Promise.reject(new Error('quota')),
        remove: (keys, real) => new Promise((resolve) => { finishRemove = () => resolve(real(keys)); }),
      },
    });
    let done = false;
    const setting = store.prefs.set({ blur: 4, wallpaper: null }).then((r) => { done = true; return r; });
    await new Promise((r) => setTimeout(r, 20));
    expect(typeof finishRemove).toBe('function');
    expect(done).toBe(false);
    expect(h.client.grants()).toHaveLength(1); // the grant is kept: the removal has not landed
    finishRemove();
    expect(await setting).toBe('write-failed');
    expect(h.client.grants()).toEqual([]);
  });

  it('prefs.set works on a read-failed page (P-L3)', async () => {
    h = bootV2({ startpage_wallpaper_blur: 2 }, {
      failures: { get: (keys, real) => (keys.includes('lithium_data') ? Promise.reject(new Error('boom')) : real(keys)) },
    });
    expect((await h.store.load()).readOnlyReason).toBe('read-failed');
    expect(await h.store.prefs.set({ blur: 5 })).toBe('ok');
    expect(h.cs._data.startpage_wallpaper_blur).toBe(5);
  });

  it('prefs.get reports readFailed instead of silent zeros', async () => {
    h = bootV2({ startpage_wallpaper_blur: 2 }, { failures: { get: () => Promise.reject(new Error('boom')) } });
    expect(await h.store.prefs.get()).toEqual({ wallpaper: null, blur: 0, dim: 0, readFailed: true });
    unloadStoreModule();
    h = bootV2({ startpage_wallpaper_blur: 2 });
    expect(await h.store.prefs.get()).toEqual({ wallpaper: null, blur: 2, dim: 0, readFailed: false });
  });
});

describe('writes during a pending initialization (review B1; review #2 I1, #3 I1, m1; check #4)', () => {
  const WAIT = 100;
  let other;

  // Another holder keeps the lock past the load's waitTimeout: the load ends pendingInit.
  async function bootBusy(initial, options = {}) {
    vi.useFakeTimers({ now: NOW });
    h = bootV2(initial, { waitTimeout: WAIT, ...options });
    const held = h.client.acquire('data', { holderId: 'other-page' });
    await vi.advanceTimersByTimeAsync(0);
    other = await held;
    const loading = h.store.load();
    await vi.advanceTimersByTimeAsync(WAIT);
    const status = await loading;
    expect(status).toMatchObject({ load: 'initializing', pendingInit: 'migration' });
    other.release();
    await vi.advanceTimersByTimeAsync(0);
    h.setSpy.mockClear();
    h.acquires.length = 0;
    h.events.length = 0;
    return h.store;
  }

  // Settles `promise` on the fake clock without reaching the 1000 ms retry timer.
  async function settle(promise) {
    await vi.advanceTimersByTimeAsync(20);
    return promise;
  }

  it('commit while pendingInit is migration migrates and applies the edit under one lock', async () => {
    const store = await bootBusy({ startpage_items: [link()], _fb_edit_rev: 1 });
    const result = await settle(store.commit(addItem('l2')));

    expect(result).toMatchObject({ status: 'ok' });
    expect(h.acquires).toHaveLength(1);
    expect(h.setSpy).toHaveBeenCalledTimes(2);
    const migration = h.setSpy.mock.calls[0][0];
    expect(Object.keys(migration)).toEqual(expect.arrayContaining(['lithium_data', 'lithium_migration']));
    expect(stored()).toMatchObject({ base: migration.lithium_data.cid, rev: migration.lithium_data.rev + 1 });
    expect(stored().fields.items.map((i) => i.id)).toEqual(['l1', 'l2']);
    expect(store.status()).toMatchObject({ load: 'ok', pendingInit: null });
    // The retry timer finds nothing left to do.
    await vi.advanceTimersByTimeAsync(1010);
    expect(h.acquires).toHaveLength(1);
  });

  it.each([
    // The caller's session is the one the pending plan shows (A1-4), which the in-lock
    // initialization writes (A3-1b).
    ['replace', (store) => granted(store).replace({ ...defaults() }, { sessionId: store.readAuth().sessionId, expectedCid: 'not-the-migrated-cid', sync: (v) => v }), { status: 'local-changed' }],
    ['updateSync', (store) => granted(store).updateSync((v) => ({ ...v, baseUid: 'u1' }), { sessionId: store.readAuth().sessionId }), { status: 'ok' }],
    ['prefs.set', (store) => store.prefs.set({ blur: 3 }), 'ok'],
    ['quarantine.resolve', (store) => store.quarantine.resolve('continue'), 'ok'],
    ['backupCloudRaw', (store) => store.quarantine.backupCloudRaw({ a: 1 }), { status: 'ok' }],
  ])('%s during pendingInit initializes first under the same lock', async (_name, call, expected) => {
    const store = await bootBusy({ startpage_items: [link()] });
    const result = await settle(call(store));
    expect(result).toMatchObject(expected);
    expect(h.acquires.filter((a) => a.lock === 'data')).toHaveLength(1);
    expect(Object.keys(h.setSpy.mock.calls[0][0])).toEqual(expect.arrayContaining(['lithium_data', 'lithium_migration']));
    expect(store.status()).toMatchObject({ load: 'ok', pendingInit: null });
  });

  it('events after in-lock initialization are dispatched after release, refresh before the write\'s data event', async () => {
    const store = await bootBusy({ startpage_items: [link()] });
    // The legacy raw changed while waiting: the locked migration shows other fields.
    h.cs._data.startpage_items = [link(), link({ id: 'l9', name: 'Nine' })];
    const grantsAtEvent = [];
    store.subscribe(() => grantsAtEvent.push(h.client.grants().length));

    const result = await settle(store.commit(addItem('l2')));

    expect(result).toMatchObject({ status: 'ok' });
    expect(h.eventNames()).toEqual(['status', 'data:refresh', 'data:self']);
    expect(grantsAtEvent).toEqual([0, 0, 0]);
    expect(stored().fields.items.map((i) => i.id)).toEqual(['l1', 'l9', 'l2']);
  });

  it('a write holding the lock initializes directly while a timer retry is queued behind it', async () => {
    let releaseSet;
    const store = await bootBusy({ startpage_items: [link()] }, {
      failures: {
        set: (obj, real) => {
          // The in-lock initialization's write waits until the test lets it land.
          if ('lithium_migration' in obj) {
            return new Promise((resolve) => { releaseSet = () => resolve(real(obj)); });
          }
          return real(obj);
        },
      },
    });
    const committing = store.commit(addItem('l2'));
    await vi.advanceTimersByTimeAsync(20);
    expect(releaseSet).toBeTypeOf('function'); // commit holds the lock, its initialization write in flight
    // The backoff retry fires and queues behind the commit: no deadlock, no second initialization.
    await vi.advanceTimersByTimeAsync(1000);
    expect(h.acquires).toHaveLength(2);
    releaseSet();
    expect(await settle(committing)).toMatchObject({ status: 'ok' });
    await vi.advanceTimersByTimeAsync(20);
    expect(h.setSpy).toHaveBeenCalledTimes(2); // the migration and the edit; the retry wrote nothing
    expect(stored().fields.items.map((i) => i.id)).toEqual(['l1', 'l2']);
    expect(h.client.grants()).toEqual([]); // the retry released at once
    expect(store.status()).toMatchObject({ load: 'ok', pendingInit: null });
  });

  // Task 8 review I1: the in-lock initialization's write is refused (grant lost before the issue).
  function loseGrantOnLockedInitRead(times) {
    let left = times;
    return {
      failures: {
        get: async (keys, real) => {
          const out = await real(keys);
          if (left > 0 && keys.includes('lithium_migration') && h.client.grants().some((g) => g.holderId !== 'other-page')) {
            left -= 1;
            for (const g of h.client.grants()) h.client.forceInvalidate(g.grantId);
          }
          return out;
        },
      },
    };
  }

  it('commit whose in-lock initialization loses the grant redoes instead of aborting', async () => {
    const store = await bootBusy({ startpage_items: [link()] }, loseGrantOnLockedInitRead(1));
    const result = await settle(store.commit(addItem('l2')));
    expect(result).toMatchObject({ status: 'ok' });
    expect(h.acquires).toHaveLength(2); // the redo, with a fresh holderId
    expect(h.acquires[0].holderId).not.toBe(h.acquires[1].holderId);
    expect(stored().fields.items.map((i) => i.id)).toEqual(['l1', 'l2']);
    expect(store.status()).toMatchObject({ load: 'ok', pendingInit: null });
  });

  it('commit whose in-lock initialization keeps losing the grant stops after COMMIT_REDO_MAX redos', async () => {
    const store = await bootBusy({ startpage_items: [link()] }, loseGrantOnLockedInitRead(Infinity));
    expect(await settle(store.commit(addItem('l2')))).toEqual({ status: 'lock-lost' });
    expect(h.acquires).toHaveLength(1 + globalThis.LITHIUM_LOCK_PARAMS.COMMIT_REDO_MAX);
    expect(h.writes()).toBe(0);
    expect(store.status()).toMatchObject({ load: 'initializing', pendingInit: 'migration' });
  });

  it.each([
    ['replace', (store) => granted(store).replace({ ...defaults() }, { sessionId: null, expectedCid: 'x', sync: (v) => v })],
    ['updateSync', (store) => granted(store).updateSync((v) => v, { sessionId: null })],
  ])('%s whose in-lock initialization loses the grant returns lock-lost without writing', async (_n, call) => {
    const store = await bootBusy({ startpage_items: [link()] }, loseGrantOnLockedInitRead(1));
    expect(await settle(call(store))).toEqual({ status: 'lock-lost' });
    expect(h.writes()).toBe(0);
    expect(store.status()).toMatchObject({ load: 'initializing', pendingInit: 'migration' });
  });

  it('write whose in-lock initialization ends read-failed returns read-only', async () => {
    let failLockedRead = false;
    const store = await bootBusy({ startpage_items: [link()] }, {
      failures: {
        get: (keys, real) => (failLockedRead && keys.includes('lithium_migration') ? Promise.reject(new Error('boom')) : real(keys)),
      },
    });
    failLockedRead = true;
    const result = await settle(store.commit(addItem('l2')));
    expect(result).toEqual({ status: 'read-only', readOnlyReason: 'read-failed' });
    expect(h.writes()).toBe(0);
    expect(store.status()).toMatchObject({ load: 'read-failed', pendingInit: null });
  });

  it('same-page load and commit are serialized by the data lock', async () => {
    const store = await bootBusy({ startpage_items: [link()] });
    const overlaps = [];
    h.setSpy.mockImplementation(async (obj) => {
      overlaps.push(h.client.grants().length);
      return h.cs.storage.local.set(obj);
    });
    const loading = store.load();
    const committing = store.commit(addItem('l2'));
    await vi.advanceTimersByTimeAsync(20);
    expect(await loading).toMatchObject({ load: 'ok', pendingInit: null });
    expect(await committing).toMatchObject({ status: 'ok' });
    expect(overlaps.every((n) => n === 1)).toBe(true);
    expect(h.setSpy.mock.calls.filter(([obj]) => 'lithium_migration' in obj)).toHaveLength(1);
    expect(stored().fields.items.map((i) => i.id)).toEqual(['l1', 'l2']);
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

  it('two fresh pages loading at once never overwrite the first page\'s committed edit (review I3)', async () => {
    world = createWorld({ seed: 'two-fresh-pages' });
    world.startBackground();
    const a = await openStorePage();
    const b = await openStorePage();
    a.run(`LithiumStore.load()
      .then(() => LithiumStore.commit((d) => { d.grid_columns = 10; }))
      .then((r) => { globalThis.R = r; });`);
    b.run('LithiumStore.load().then((s) => { globalThis.S = s; })');
    await world.clock.advance(5000);

    expect(JSON.parse(a.run('JSON.stringify(R)'))).toMatchObject({ status: 'ok' });
    expect(JSON.parse(b.run('JSON.stringify(S)'))).toMatchObject({ canWrite: true });
    const stored = world.storage.dump().lithium_data;
    expect(stored.fields.grid_columns).toBe(10);
    const freshWrites = world.storage.writes.filter((w) => w.area === 'local' && w.op === 'set' && w.keys.includes('lithium_migration'));
    expect(freshWrites).toHaveLength(1);
    // A later commit from b chains on a's edit instead of a default record.
    b.run("LithiumStore.commit((d) => { d.items.push({ id: 'b1', type: 'link', name: 'B', url: 'https://b.test', size: '1x1' }); }).then((r) => { globalThis.R = r; })");
    await world.clock.advance(5000);
    expect(JSON.parse(b.run('JSON.stringify(R)'))).toMatchObject({ status: 'ok' });
    expect(world.storage.dump().lithium_data.fields.grid_columns).toBe(10);
  });
});
