import { describe, it, expect, afterEach, vi } from 'vitest';
import { preconditionOf } from '../helpers/setupSignedInFirebase.js';
import * as S from './support.js';

// World-based tests boot whole pages; under a loaded machine the 5 s default flakes.
vi.setConfig({ testTimeout: 30000 });

// Characterization of the sync main chain: edit then upload, landing, fast path, conflict and first
// sign-in. Some of these tests carry a comment saying how the current behavior differs from the
// original v1 data layout.

describe('sync main chain (current behavior)', () => {
  afterEach(() => S.assertWorldsClean());

  // 脏判定按 cid（不再靠 _editRev / _syncedRev）；startpage_* 与两个 rev 键并入数据记录，基线键 _fb_cloud_update_time 并入同步记录。
  it('edit then upload: a debounced PATCH carries the baseline precondition and marks the rev synced', async () => {
    const world = S.newWorld();
    const doc = world.cloud.setDoc(S.UID, S.docFields(S.LOCAL_ITEMS));
    world.storage.seed(S.signedInSeed({ baselineTime: doc.updateTime }));
    const page = await world.openPage();
    expect(S.requestOps(world.cloud).filter(Boolean)).toEqual(['token', 'GET']);

    page.run('setMainGridColumns(10, true)');
    await world.clock.flush();
    // The edit is stored at once but nothing is uploaded before the debounce elapsed.
    expect(S.storedFields(world.storage.dump()).grid_columns).toBe(10);
    expect(S.requestsOf(world.cloud, 'PATCH')).toHaveLength(0);

    await world.clock.advance(S.DEBOUNCE_MS + 100);

    const patches = S.requestsOf(world.cloud, 'PATCH');
    expect(patches).toHaveLength(1);
    expect(preconditionOf(patches[0].url)).toEqual({ updateTime: doc.updateTime });
    expect(world.cloud.getDoc(S.UID).fields.grid_columns).toBe(10);
    const stored = world.storage.dump();
    // Synced is the uploaded record's cid (rev keys are migration-only).
    expect(stored.lithium_sync.syncedCid).toBe(stored.lithium_data.cid);
    expect(S.syncBaselineRaw(stored)).toBe(world.cloud.getDoc(S.UID).updateTime);
    expect(S.syncBaselineRaw(stored)).not.toBe(doc.updateTime);
    expect(page.errors).toEqual([]);
    expect(world.storage.listenerErrors).toEqual([]);
  });

  // 落地由 store 的 replace 完成，render() 由事件驱动；startpage_* 键并入数据记录，基线键并入同步记录。
  it('landing renders cloud items: a clean device with an older baseline adopts the cloud document', async () => {
    const world = S.newWorld();
    const doc = world.cloud.setDoc(S.UID, S.docFields(S.CLOUD_ITEMS));
    world.storage.seed(S.signedInSeed({ baselineTime: S.STALE_UPDATE_TIME }));
    const page = await world.openPage();

    const stored = world.storage.dump();
    expect(S.storedFields(stored).items).toEqual(S.CLOUD_ITEMS);
    expect(S.gridNames(page)).toEqual(['CloudBeta', 'CloudGamma']);
    expect(S.syncBaselineRaw(stored)).toBe(doc.updateTime);
    expect(stored.lithium_sync.syncedCid).toBe(stored.lithium_data.cid);
    expect(S.requestOps(world.cloud).filter(Boolean)).toEqual(['token', 'GET']);
    expect(page.run('fbGetSyncConflict()')).toBeNull();
    expect(page.errors).toEqual([]);
  });

  // startpage_* 键并入数据记录，基线并入同步记录。本例的 v1 状态（editRev = syncedRev、基线属于
  // 当前账号）迁移后为受信任，所以走快路径；不受信任的设备（如登出状态迁移而来）会先比对。
  it('fast path skips landing when the cloud is unchanged since the baseline', async () => {
    const world = S.newWorld();
    // The cloud content differs from local on purpose: only the updateTime match may keep local as it is.
    const doc = world.cloud.setDoc(S.UID, S.docFields(S.CLOUD_ITEMS));
    world.storage.seed(S.signedInSeed({ baselineTime: doc.updateTime }));
    const page = await world.openPage();
    await world.clock.advance(S.DEBOUNCE_MS * 3);

    expect(S.requestOps(world.cloud).filter(Boolean)).toEqual(['token', 'GET']);
    expect(S.requestsOf(world.cloud, 'PATCH')).toHaveLength(0);
    expect(S.storedFields(world.storage.dump()).items).toEqual(S.LOCAL_ITEMS);
    expect(S.gridNames(page)).toEqual(['LocalAlpha']);
    expect(page.run('fbGetSyncConflict()')).toBeNull();
  });

  // 脏判定按 cid（非后代先比对）；rev 键并入数据记录。
  it('dirty local with a different cloud raises a conflict and overwrites nothing', async () => {
    const world = S.newWorld();
    world.cloud.setDoc(S.UID, S.docFields(S.CLOUD_ITEMS));
    world.storage.seed(S.signedInSeed({ baselineTime: S.STALE_UPDATE_TIME, editRev: 2, syncedRev: 1 }));
    const page = await world.openPage();
    await world.clock.advance(S.DEBOUNCE_MS * 3);

    expect(page.run('fbGetSyncConflict()')).not.toBeNull();
    expect(page.document.getElementById('sync-conflict-overlay').classList.contains('hidden')).toBe(false);
    const stored = world.storage.dump();
    expect(S.storedFields(stored).items).toEqual(S.LOCAL_ITEMS);
    // Still dirty: the migrated record is a dirty descendant of a synthetic synced cid.
    expect(stored.lithium_sync.syncedCid).not.toBe(stored.lithium_data.cid);
    expect(page.run('_isDirty()')).toBe(true);
    expect(S.gridNames(page)).toEqual(['LocalAlpha']);
    // Automatic uploads are paused while the conflict is pending.
    expect(S.requestsOf(world.cloud, 'PATCH')).toHaveLength(0);
    expect(world.storage.listenerErrors).toEqual([]);
  });

  // 行为：静默采纳云端；_fb_* 认证键并入 lithium_auth，_fb_sync_baseline_uid 与基线键并入同步记录（baseUid、baseline）。
  it('new device first sign-in adopts the cloud silently', async () => {
    const world = S.newWorld();
    const doc = world.cloud.setDoc(S.UID, S.docFields(S.CLOUD_ITEMS));
    // Brand-new device: nothing in chrome.storage at all.
    const page = await world.openPage();
    expect(S.requestOps(world.cloud).filter(Boolean)).toEqual([]);

    await S.signInThroughForm(world, page, 'user@example.com');

    const stored = world.storage.dump();
    expect(S.storedFields(stored).items).toEqual(S.CLOUD_ITEMS);
    expect(S.gridNames(page)).toEqual(['CloudBeta', 'CloudGamma']);
    expect(S.syncBaselineRaw(stored)).toBe(doc.updateTime);
    expect(S.syncBaseUid(stored)).toBe(S.UID);
    expect(page.run('fbGetSyncConflict()')).toBeNull();
    expect(page.document.getElementById('sync-conflict-overlay').classList.contains('hidden')).toBe(true);
    await world.clock.advance(S.DEBOUNCE_MS * 3);
    expect(S.requestsOf(world.cloud, 'PATCH')).toHaveLength(0);
    expect(S.requestOps(world.cloud).filter(Boolean)).toEqual(['signIn', 'GET']);
    expect(page.errors).toEqual([]);
  });
});
