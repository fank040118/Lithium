import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createMockChromeStorage } from './helpers/mockChromeStorage.js';
import { loadStoreModule, unloadStoreModule } from './helpers/loadStoreModule.js';
import { bootV2, NOW, record } from './helpers/storeV2.js';

// Stage 3b Task 2 (store side): LithiumStore.withSyncLock (addendum A0-5), the sync grant the sync
// view writers require (A2-4), the cloudRelandAt mark of a consented cloud quarantine (A2-5, S4),
// readConsistent's quarantine record (A2-5) and the auth own-write keys' pruning (A2-11).

let h;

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
const LEVEL3 = Object.freeze({ from: 'v1', to: 3, at: 1 });
const auth = (over = {}) => ({
  schema: 1, inc: 'ai', seq: 3, sessionId: 's1', uid: 'u1', refresh: 'fake-refresh-1', email: 'a@example.test',
  emailVerified: true, writer: 'p', ...over,
});
const syncRecord = (over = {}) => ({
  schema: 1, inc: 'si', seq: 4, baseUid: 'u1', baseline: { kind: 'known', raw: RAW }, syncedCid: 'c3',
  pending: null, hold: null, inflight: null, writer: 'p', ...over,
});
const consented = (over = {}) => ({
  origin: 'cloud', droppedCount: 1, backupKey: null, consent: { at: 7, rawHash: null }, at: 5, cloudBackupKeys: [], ...over,
});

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

// Runs `fn(syncGrant)` under the sync lock and returns its value.
async function underSync(store, fn) {
  const r = await store.withSyncLock(fn);
  expect(r.status).toBe('ok');
  return r.value;
}

describe('withSyncLock (A0-5)', () => {
  it('holds the sync lock with a fresh sync- holderId for the body and releases it after', async () => {
    const store = await loaded();
    let seen = null;
    const r = await store.withSyncLock(async (grant) => {
      seen = grant;
      expect(h.client.grants().map((g) => g.lock)).toEqual(['sync']);
      return 42;
    });
    expect(r).toEqual({ status: 'ok', value: 42 });
    expect(h.acquires).toEqual([{ lock: 'sync', holderId: seen.holderId }]);
    expect(seen.holderId).toMatch(/^sync-./);
    await flush();
    expect(h.client.grants()).toEqual([]);
  });

  it('a second holder waits for the first body to end', async () => {
    const store = await loaded();
    const order = [];
    let release;
    const first = store.withSyncLock(async () => {
      order.push('first-in');
      await new Promise((resolve) => { release = resolve; });
      order.push('first-out');
    });
    const second = store.withSyncLock(async () => { order.push('second-in'); });
    await flush();
    expect(order).toEqual(['first-in']);
    release();
    await Promise.all([first, second]);
    expect(order).toEqual(['first-in', 'first-out', 'second-in']);
  });

  it('a throwing body releases the lock and rethrows', async () => {
    const store = await loaded();
    await expect(store.withSyncLock(async () => { throw new Error('boom'); })).rejects.toThrow('boom');
    await flush();
    expect(h.client.grants()).toEqual([]);
    expect(await store.withSyncLock(async () => 'again')).toEqual({ status: 'ok', value: 'again' });
  });

  it('a body ends only once the writes issued under its grant settled', async () => {
    // A slow `set`: the body returns while the write is still in flight.
    const store = await loaded({}, {
      failures: { set: (obj, realSet) => new Promise((resolve) => setTimeout(resolve, 30)).then(() => realSet(obj)) },
    });
    let landed = false;
    const r = await store.withSyncLock(async (syncGrant) => {
      store.updateSync((v) => ({ ...v, syncedCid: 'c9' }), { sessionId: 's1', syncGrant }).then(() => { landed = true; });
      await vi.waitFor(() => expect(h.setSpy).toHaveBeenCalled());
    });
    expect(r.status).toBe('ok');
    expect(h.cs._data.lithium_sync.syncedCid).toBe('c9');
    await flush();
    expect(landed).toBe(true);
  });

  it('a wait past its timeout is lock-timeout, an aborted wait aborted, an unavailable broker lock-unavailable', async () => {
    const store = await loaded({}, { waitTimeout: 20 });
    const held = await h.client.acquire('sync', { holderId: 'other' });
    const body = vi.fn();
    expect(await store.withSyncLock(body)).toEqual({ status: 'lock-timeout' });

    const ac = new AbortController();
    const waiting = store.withSyncLock(body, { signal: ac.signal });
    ac.abort();
    expect(await waiting).toEqual({ status: 'aborted' });
    held.release();
    await flush();

    h.client.setUnavailable(true);
    expect(await store.withSyncLock(body)).toEqual({ status: 'lock-unavailable' });
    expect(body).not.toHaveBeenCalled();
  });

  it('an aborted wait never touches a grant already held by another body', async () => {
    const store = await loaded();
    const ac = new AbortController();
    let held = null;
    let finish;
    const first = store.withSyncLock(async (grant) => {
      held = grant;
      await new Promise((resolve) => { finish = resolve; });
      return 'done';
    }, { signal: ac.signal });
    await flush();
    ac.abort();
    await flush();
    expect(held.isValid()).toBe(true);
    finish();
    expect(await first).toEqual({ status: 'ok', value: 'done' });
  });
});

describe('the cloudRelandAt mark (A2-5, S4)', () => {
  it('parseQuarantine keeps cloudRelandAt and readConsistent returns the quarantine record', async () => {
    const store = await loaded({ lithium_quarantine: consented({ cloudRelandAt: 9 }) });
    expect(store.quarantine.get()).toMatchObject({ origin: 'cloud', cloudRelandAt: 9 });
    const c = await store.readConsistent();
    expect(c.quarantine).toMatchObject({ origin: 'cloud', consent: { at: 7, rawHash: null }, cloudRelandAt: 9 });
    expect(c.quarantined).toBe(false);
  });

  it('a record without the mark has no cloudRelandAt field', async () => {
    const store = await loaded({ lithium_quarantine: consented() });
    expect(store.quarantine.get()).not.toHaveProperty('cloudRelandAt');
    expect((await store.readConsistent()).quarantine).not.toHaveProperty('cloudRelandAt');
  });

  it('updateSync with markCloudReland writes the mark in the same set and adopts it without an event', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(NOW);
    const store = await loaded({ lithium_quarantine: consented() });
    const r = await underSync(store, (syncGrant) => store.updateSync((v) => ({ ...v, syncedCid: 'c3' }), {
      sessionId: 's1', syncGrant, markCloudReland: true,
    }));
    expect(r.status).toBe('ok');
    expect(h.setSpy).toHaveBeenCalledTimes(1);
    expect(h.setKeys(0)).toEqual(['lithium_quarantine', 'lithium_sync']);
    expect(h.cs._data.lithium_quarantine).toEqual({ ...consented(), cloudRelandAt: NOW });
    await flush();
    expect(store.quarantine.get().cloudRelandAt).toBe(NOW);
    expect(h.events.filter((e) => e.type === 'quarantine')).toEqual([]);
  });

  it('markCloudReland writes the sync view only when the record is not a consented, unmarked cloud one', async () => {
    const cases = [
      undefined,
      consented({ origin: 'local' }),
      consented({ consent: null }),
      consented({ cloudRelandAt: 3 }),
    ];
    for (const q of cases) {
      unloadStoreModule();
      loadStoreModule({ storage: createMockChromeStorage().storage });
      const store = await loaded(q === undefined ? {} : { lithium_quarantine: q });
      const r = await underSync(store, (syncGrant) => store.updateSync((v) => v, { sessionId: 's1', syncGrant, markCloudReland: true }));
      expect(r.status).toBe('ok');
      expect(h.setKeys(0)).toEqual(['lithium_sync']);
      expect(h.cs._data.lithium_quarantine).toEqual(q);
    }
  });

  it('replace with markCloudReland writes the mark with the landing in one set', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(NOW);
    const store = await loaded({ lithium_quarantine: consented() });
    const fields = store.snapshot().fields;
    const r = await underSync(store, (syncGrant) => store.replace(fields, {
      expectedCid: 'c3', sessionId: 's1', sync: (v) => v, syntheticCloud: true, syncGrant, markCloudReland: true,
    }));
    expect(r.status).toBe('ok');
    expect(h.setSpy).toHaveBeenCalledTimes(1);
    expect(h.setKeys(0)).toEqual(['lithium_data', 'lithium_quarantine', 'lithium_sync']);
    expect(h.cs._data.lithium_quarantine.cloudRelandAt).toBe(NOW);
    expect(store.quarantine.get().cloudRelandAt).toBe(NOW);
  });

  it('two writers marking the same record: the second finds the mark and writes the view only', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(NOW);
    const store = await loaded({ lithium_quarantine: consented() });
    await underSync(store, (syncGrant) => store.updateSync((v) => v, { sessionId: 's1', syncGrant, markCloudReland: true }));
    h.setSpy.mockClear();
    await underSync(store, (syncGrant) => store.updateSync((v) => v, { sessionId: 's1', syncGrant, markCloudReland: true }));
    expect(h.setKeys(0)).toEqual(['lithium_sync']);
  });

  it('the consent write keeps an existing mark', async () => {
    // A record marked earlier and asked again (it cannot be pending with a mark in production; the
    // resolve only spreads the parsed record, so the field is never dropped).
    const store = await loaded({ lithium_quarantine: consented({ consent: null, cloudRelandAt: 4 }) });
    expect(await store.quarantine.resolve('continue')).toBe('ok');
    expect(h.cs._data.lithium_quarantine).toMatchObject({ cloudRelandAt: 4, consent: { rawHash: null } });
  });
});

describe('the auth own-write keys (A2-11, store-s3a-store-minors item 3)', () => {
  it('stay bounded: keys of the adopted inc below the adopted seq are pruned, other incs kept', () => {
    const part = globalThis.LithiumStoreAuth.create({
      KEYS: globalThis.LithiumRecords.KEYS, state: { pendingInit: null }, PAGE_ID: 'p', getArea: () => null,
      status: () => ({}), lockState: () => 'ready', deepFreeze: (v) => v,
      isPlainObject: (v) => !!v && typeof v === 'object' && !Array.isArray(v),
    });
    part.noteOwnWrite(auth({ inc: 'old', seq: 9 }));
    for (let seq = 4; seq <= 8; seq += 1) {
      part.noteOwnWrite(auth({ seq }));
      part.adopt(auth({ seq }), 'self');
    }
    expect([...part.ownKeys].sort()).toEqual(['ai:8', 'old:9']);
  });
});
