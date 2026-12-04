import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createMockChromeStorage } from './helpers/mockChromeStorage.js';
import { loadStoreModule, unloadStoreModule } from './helpers/loadStoreModule.js';
import { bootV2, NOW, link, defaults, record, sha256Hex, atLevel } from './helpers/storeV2.js';
import { granted } from './helpers/syncLockWrites.js';

// Stage 2 Task 8: the quarantine API under the data lock (addendum A "隔离 API 进入数据锁", B §2–3;
// spec §17 rows 29–31; user ruling 2026-12-03 on one "continue"; review I3, I4, I5; third round I2, m8;
// Task 7 hand-off: a shell record with lithium_data missing has backupKey null and must resolve).

let h;

beforeEach(() => {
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

async function loaded(initial, options) {
  h = bootV2(atLevel(initial), options);
  await h.store.load();
  h.setSpy.mockClear();
  h.removeSpy.mockClear();
  h.events.length = 0;
  h.acquires.length = 0;
  return h.store;
}

// A fresh store module over a copy of the current storage, loaded.
async function reloadFromStorage() {
  const snapshot = JSON.parse(JSON.stringify(h.cs._data));
  unloadStoreModule();
  loadStoreModule({ storage: createMockChromeStorage().storage }); // fixture globals
  return loaded(snapshot);
}

const pending = (over = {}) => ({
  origin: 'local', droppedCount: 1, backupKey: 'lithium_backup_1', consent: null, at: 1, cloudBackupKeys: [], ...over,
});
const withPending = (over) => ({ lithium_data: record(), lithium_backup_1: { startpage_items: [] }, lithium_quarantine: pending(over) });
const canonical = (v) => globalThis.LithiumNormalize.canonicalJson(v);

describe('the lock', () => {
  it('quarantine.resolve and backupCloudRaw hold the data lock', async () => {
    const store = await loaded(withPending());
    const grantsAtSet = [];
    h.setSpy.mockImplementation(async (obj) => {
      grantsAtSet.push(h.client.grants().map((g) => g.lock));
      return h.cs.storage.local.set(obj);
    });
    expect(await store.quarantine.resolve('continue')).toBe('ok');
    const backup = await store.quarantine.backupCloudRaw({ a: 1 });
    expect(backup.status).toBe('ok');
    expect(grantsAtSet).toEqual([['data'], ['data']]);
    expect(h.acquires).toHaveLength(2);
    expect(h.client.grants()).toEqual([]);
  });

  it('resolve not-now takes no lock', async () => {
    const store = await loaded(withPending());
    expect(await store.quarantine.resolve('not-now')).toBe('ok');
    expect(h.acquires).toEqual([]);
    expect(h.writes()).toBe(0);
    expect(h.eventNames()).toEqual(['quarantine']);
    expect(store.status().quarantined).toBe(true);
  });

  it('backupCloudRaw with a sync grant writes under both grants, with the sync holderId', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(NOW);
    const store = await loaded({ lithium_data: record(), [`lithium_backup_${NOW}`]: { other: true } });
    const syncGrant = await h.client.acquire('sync', { holderId: 'sync-holder' });
    h.acquires.length = 0;
    expect(await store.quarantine.backupCloudRaw({ a: 1 }, { syncGrant })).toEqual({ status: 'ok', backupKey: `lithium_backup_${NOW + 1}` });
    expect(h.acquires).toEqual([{ lock: 'data', holderId: 'sync-holder' }]);
    expect(h.cs._data[`lithium_backup_${NOW + 1}`]).toEqual({ a: 1 });
    syncGrant.release();
  });

  it('a read-only store refuses every quarantine write with zero writes', async () => {
    const store = await loaded({ lithium_data: record({ schema: 2 }), lithium_quarantine: pending() });
    expect(await store.quarantine.resolve('continue')).toBe('read-only');
    expect(await store.quarantine.resolve('not-now')).toBe('read-only');
    expect(await store.quarantine.backupCloudRaw({})).toEqual({ status: 'read-only' });
    expect(h.acquires).toEqual([]);
    expect(h.writes()).toBe(0);
  });
});

describe("resolve('continue') against the locked re-read", () => {
  it('resolve continue keeps cloudBackupKeys', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(NOW);
    const store = await loaded(withPending({ cloudBackupKeys: ['lithium_backup_7'] }));
    expect(await store.quarantine.resolve('continue', { prompted: store.quarantine.get() })).toBe('ok');
    expect(h.cs._data.lithium_quarantine).toMatchObject({ cloudBackupKeys: ['lithium_backup_7'], consent: { at: NOW } });
    expect(store.status().quarantined).toBe(false);
    expect(h.eventNames()).toEqual(['quarantine:self']); // the consenting page's own event (R-T13e)
  });

  // Ruling R-FIN6 (13a m2): an unlocked refresh that adopts the consent record while the consent
  // write is still settling must not swallow the consenting page's own event.
  it('resolve continue still emits the self event when a refresh adopted the consent first', async () => {
    const store = await loaded(withPending());
    h.setSpy.mockImplementation(async (obj) => {
      await h.cs.storage.local.set(obj);
      if (obj && 'lithium_quarantine' in obj) await store.refresh();
    });
    expect(await store.quarantine.resolve('continue', { prompted: store.quarantine.get() })).toBe('ok');
    expect(store.status().quarantined).toBe(false);
    expect(h.eventNames()).toContain('quarantine:self');
  });

  it('resolve continue after another page consented writes nothing', async () => {
    const store = await loaded(withPending());
    h.cs._data.lithium_quarantine = pending({ consent: { at: 5, rawHash: 'abc' } });
    expect(await store.quarantine.resolve('continue', { prompted: store.quarantine.get() })).toBe('ok');
    expect(h.writes()).toBe(0);
    expect(store.status().quarantined).toBe(false);
    expect(store.quarantine.get().consent).toEqual({ at: 5, rawHash: 'abc' });
    expect(h.eventNames()).toEqual(['quarantine']);
  });

  it.each([
    ['0 -> 1', [], ['lithium_backup_9']],
    ['an append at the cap of 3', ['b1', 'b2', 'b3'], ['b2', 'b3', 'b4']],
  ])('resolve continue returns record-changed when a cloud backup was appended after the prompt (%s)', async (_n, before, after) => {
    const store = await loaded(withPending({ cloudBackupKeys: before }));
    const prompted = store.quarantine.get();
    // Another page landed a lossy cloud on top of the pending record after the prompt was shown.
    h.cs._data.lithium_quarantine = pending({ cloudBackupKeys: after });

    expect(await store.quarantine.resolve('continue', { prompted })).toBe('record-changed');

    expect(h.writes()).toBe(0);
    expect(h.cs._data.lithium_quarantine.consent).toBeNull();
    expect(store.quarantine.get().cloudBackupKeys).toEqual(after); // the UI asks again with this one
    expect(store.status().quarantined).toBe(true);
    expect(h.eventNames()).toEqual(['quarantine']);
  });

  it('a changed at or backupKey is record-changed too; without prompted nothing is compared', async () => {
    const store = await loaded(withPending());
    const prompted = store.quarantine.get();
    h.cs._data.lithium_quarantine = pending({ at: 2 });
    expect(await store.quarantine.resolve('continue', { prompted })).toBe('record-changed');
    expect(await store.quarantine.resolve('continue', { prompted: { ...prompted, at: 2, backupKey: 'lithium_backup_0' } })).toBe('record-changed');
    expect(await store.quarantine.resolve('continue')).toBe('ok');
    expect(h.cs._data.lithium_quarantine.consent).not.toBeNull();
  });

  it('a missing backup is write-failed; a failed write keeps the quarantine', async () => {
    let store = await loaded({ lithium_data: record(), lithium_quarantine: pending({ backupKey: 'lithium_backup_404' }) });
    expect(await store.quarantine.resolve('continue')).toBe('write-failed');
    expect(h.writes()).toBe(0);
    store = await loaded(withPending(), { failures: { set: () => Promise.reject(new Error('quota')) } });
    expect(await store.quarantine.resolve('continue')).toBe('write-failed');
    expect(store.status().quarantined).toBe(true);
    expect(h.events).toEqual([]);
  });

  // Task 11c review: a non-ok consent write keeps its own status, and the in-lock re-read's
  // quarantine adoption event still goes out after the release.
  describe('a consent write that is not ok', () => {
    // Another page changed the record after this load (no storage event), so the locked re-read
    // adopts it; `beforeWrite` runs as the consent write reaches guardedWrite.
    async function resolveWith(beforeWrite) {
      const store = await loaded(withPending());
      h.cs._data.lithium_quarantine = pending({ at: 9 });
      const realGuarded = h.client.guardedWrite;
      h.client.guardedWrite = (grants, fn) => {
        beforeWrite(store);
        return realGuarded(grants, fn);
      };
      return store;
    }

    it('lock-lost: the grant is lost before the issue', async () => {
      const store = await resolveWith(() => {
        for (const g of h.client.grants()) h.client.forceInvalidate(g.grantId);
      });
      expect(await store.quarantine.resolve('continue')).toBe('lock-lost');
      expect(h.writes()).toBe(0);
      expect(h.events).toEqual([{ type: 'quarantine' }]);
      expect(store.quarantine.get().at).toBe(9);
    });

    it('read-only: the store failed closed before the issue', async () => {
      const store = await resolveWith((s) => s.failClosed());
      expect(await store.quarantine.resolve('continue')).toBe('read-only');
      expect(h.writes()).toBe(0);
      // failClosed's own events, then the frame's in-lock adoption event.
      expect(h.events).toEqual([{ type: 'status' }, { type: 'quarantine' }, { type: 'quarantine' }]);
    });
  });

  it('resolve with a broken lithium_data shell still resolves (no record check, review I5)', async () => {
    const store = await loaded(withPending());
    h.cs._data.lithium_data = { schema: 1, cid: 42 }; // another page broke it after this load
    expect(await store.quarantine.resolve('continue', { prompted: store.quarantine.get() })).toBe('ok');
    expect(h.cs._data.lithium_quarantine.consent).not.toBeNull();
    expect(h.cs._data.lithium_data).toEqual({ schema: 1, cid: 42 });
  });

  it('resolve after an in-lock shell rebuild returns record-changed', async () => {
    vi.useFakeTimers({ now: NOW });
    h = bootV2({ lithium_migration: { from: 'v1', to: 1, at: 1 }, ...withPending(), lithium_data: undefined }, { waitTimeout: 100 });
    const other = await (async () => {
      const held = h.client.acquire('data', { holderId: 'other-page' });
      await vi.advanceTimersByTimeAsync(0);
      return held;
    })();
    const loading = h.store.load();
    await vi.advanceTimersByTimeAsync(100);
    expect(await loading).toMatchObject({ pendingInit: 'shell', quarantined: true });
    const prompted = h.store.quarantine.get();
    expect(prompted).toMatchObject({ at: 1 }); // the record on disk, shown while waiting
    other.release();
    h.setSpy.mockClear();

    const resolving = h.store.quarantine.resolve('continue', { prompted });
    await vi.advanceTimersByTimeAsync(20);

    expect(await resolving).toBe('record-changed');
    expect(h.setSpy).toHaveBeenCalledTimes(1); // the shell rebuild only, no consent
    expect(h.cs._data.lithium_quarantine.consent).toBeNull();
    expect(h.store.quarantine.get().at).not.toBe(1);
    expect(h.store.status()).toMatchObject({ pendingInit: null, quarantined: true });
  });
});

describe('a write whose grant is lost after the issue (Task 8 review Minor 2)', () => {
  // The grant is lost while the set is in flight; `after` runs once it landed (another page).
  const loseGrant = (after) => ({
    failures: {
      set: async (obj, real) => {
        for (const g of h.client.grants()) h.client.forceInvalidate(g.grantId);
        await real(obj);
        if (after) await after(obj);
      },
    },
  });

  it('resolve is ok when the re-read shows the consent, write-failed when it does not', async () => {
    let store = await loaded(withPending(), loseGrant());
    expect(await store.quarantine.resolve('continue')).toBe('ok');
    expect(store.status().quarantined).toBe(false);
    store = await loaded(withPending(), loseGrant(() => { h.cs._data.lithium_quarantine = pending({ at: 9 }); }));
    expect(await store.quarantine.resolve('continue')).toBe('write-failed');
    expect(store.status().quarantined).toBe(true);
  });

  it('backupCloudRaw is ok when the re-read shows the backup, write-failed when it does not', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(NOW);
    let store = await loaded({ lithium_data: record() }, loseGrant());
    expect(await store.quarantine.backupCloudRaw({ a: 1 })).toEqual({ status: 'ok', backupKey: `lithium_backup_${NOW}` });
    store = await loaded({ lithium_data: record() }, loseGrant((obj) => {
      for (const key of Object.keys(obj)) h.cs._data[key] = { other: true };
    }));
    expect(await store.quarantine.backupCloudRaw({ a: 1 })).toEqual({ status: 'write-failed' });
  });
});

describe('records without a backup (spec §17 row 29; Task 7 hand-off)', () => {
  it('non-object quarantine record can be resolved with continue', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(NOW);
    const store = await loaded({ lithium_data: record(), lithium_quarantine: 'garbage' });
    expect(store.status().quarantined).toBe(true);
    expect(await store.quarantine.resolve('continue', { prompted: store.quarantine.get() })).toBe('ok');
    expect(h.cs._data.lithium_quarantine.consent).toEqual({ at: NOW, rawHash: null });
    const again = await reloadFromStorage();
    expect(again.status().quarantined).toBe(false);
  });

  it('a shell record with lithium_data missing (backupKey null) resolves with rawHash null', async () => {
    const store = await loaded({ lithium_migration: { from: 'v1', to: 1, at: 1 } });
    expect(store.quarantine.get()).toMatchObject({ backupKey: null, consent: null });
    expect(await store.quarantine.resolve('continue', { prompted: store.quarantine.get() })).toBe('ok');
    expect(h.cs._data.lithium_quarantine.consent.rawHash).toBeNull();
    const again = await reloadFromStorage();
    expect(again.status()).toMatchObject({ quarantined: false, load: 'ok' });
  });
});

describe('consent rawHash is the sha-256 of the stored backup for each backup shape (spec §17 row 30)', () => {
  async function expectHashOfBackup(store) {
    const { backupKey } = store.quarantine.get();
    expect(await store.quarantine.resolve('continue')).toBe('ok');
    expect(h.cs._data.lithium_quarantine.consent.rawHash).toBe(await sha256Hex(canonical(h.cs._data[backupKey])));
  }

  it('shape 1: v1 legacy keys (lossy migration)', async () => {
    const store = await loaded({ startpage_items: [link(), { type: 'bogus' }], startpage_grid_columns: 9 });
    expect(h.cs._data[store.quarantine.get().backupKey]).toHaveProperty('startpage_items');
    await expectHashOfBackup(store);
  });

  it('shape 2: a cloud _cloudRawOf object (lossy landing)', async () => {
    const store = await loaded({ lithium_data: record() });
    const raw = { items: [{ type: 'mystery' }], format_version: 1 };
    await granted(store).replace({ ...defaults() }, { sessionId: null, expectedCid: 'c3', sync: (v) => v, quarantine: { droppedCount: 1, raw } });
    expect(h.cs._data[store.quarantine.get().backupKey]).toEqual(raw);
    await expectHashOfBackup(store);
  });

  it('shape 3: the raw lithium_data value (lossy record)', async () => {
    const lossy = record({ fields: { ...defaults(), items: [link(), { type: 'bogus' }] } });
    const store = await loaded({ lithium_data: lossy });
    expect(h.cs._data[store.quarantine.get().backupKey]).toEqual(lossy);
    await expectHashOfBackup(store);
  });
});
