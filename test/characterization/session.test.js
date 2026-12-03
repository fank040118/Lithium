import { describe, it, expect, afterEach } from 'vitest';
import * as S from './support.js';
import { seedStoreRecords } from '../helpers/seedStoreRecords.js';

// Characterization of the session chain as of stage 0 (spec §10.2): sign-out, account switch and the
// cross-tab sign-out gap (K4).

const AUTH_KEYS = ['_fb_refresh', '_fb_uid', '_fb_email_verified', '_fb_email'];
const BASELINE_KEYS = ['_fb_cloud_update_time', '_fb_cloud_sync_ts'];

describe('session chain (current behavior)', () => {
  afterEach(() => S.assertWorldsClean());

  // 阶段 3a 起按规格 §8.2 改变：认证键并入 lithium_auth（D8 的 sessionId CAS），登出时基线失效随认证记录一并处理；阶段 3b 起按规格 §4.6：基线与 _fb_sync_baseline_uid 并入同步记录（baseUid）
  it('sign-out removes auth keys, flags the baseline invalid, keeps baseline uid and synced cid', async () => {
    const world = S.newWorld();
    const doc = world.cloud.setDoc(S.UID, S.docFields(S.LOCAL_ITEMS));
    world.storage.seed(S.signedInSeed({ baselineTime: doc.updateTime, editRev: 3, syncedRev: 3 }));
    const page = await world.openPage();
    const before = world.storage.dump();
    for (const key of [...AUTH_KEYS, ...BASELINE_KEYS]) expect(before).toHaveProperty(key);

    page.document.getElementById('sync-logout-btn').click();
    await world.clock.flush();

    const after = world.storage.dump();
    for (const key of AUTH_KEYS) expect(after).not.toHaveProperty(key);
    // 阶段 2 Task 14 起按规格 §17 第 10 条改变（复审 #2 m10）：基线经 LithiumStore.updateSync 置为 Unknown，
    // 两个基线键保留不删，由 lithium_sync_transit.baselineInvalid 标记失效。
    for (const key of BASELINE_KEYS) expect(after[key]).toBe(before[key]);
    expect(after.lithium_sync_transit.baselineInvalid).toBe(true);
    expect(after._fb_sync_baseline_uid).toBe(S.UID);
    // Stage 2 Task 13: the synced cid survives sign-out with the record (the rev keys are migration-only).
    expect(after.lithium_sync_transit.syncedCid).toBe(before.lithium_sync_transit.syncedCid);
    expect(after.lithium_sync_transit.syncedCid).toBe(after.lithium_data.cid);
    // The data itself is untouched by signing out.
    expect(S.storedFields(after).items).toEqual(S.LOCAL_ITEMS);
    expect(page.run('fbIsSignedIn()')).toBe(false);
    expect(S.requestsOf(world.cloud, 'PATCH')).toHaveLength(0);
    expect(page.errors).toEqual([]);
  });

  describe('switching account', () => {
    const accounts = { 'b@example.com': { password: 'pw', uid: 'uid-b' } };
    // Signed out, but the local data was last synced with uid-a (the baseline uid survives sign-out).
    // 阶段 2 起按规格 §4.6 / D7 改变：干净与否由记录 cid 对 syncedCid 判定，故以阶段 2 形态预置（已同步的
    // lithium_data）。旧键形态在登出状态下迁移为「不受信任」（无 uid，syncedCid 为 null），其数据按 B2 先比对，
    // 与云端不同即为冲突，不再静默落地（见 test/firebase.cid-dirty.test.js）。
    const signedOutOnUidA = { ...seedStoreRecords(S.docFields(S.LOCAL_ITEMS), { syncedCid: true, baseUid: 'uid-a' }) };
    const dirtyOnUidA = { ...seedStoreRecords(S.docFields(S.LOCAL_ITEMS), { dirty: true, baseUid: 'uid-a' }) };

    // 阶段 3a 起按规格 §9：uid 变化时在同一次 set 中使旧基线失效（§17 #10）；阶段 3b 起按规格 §4.6：换号检测由 _fb_sync_baseline_uid 改为同步记录的 baseUid
    it('switching account forces pull and lands the new account\'s cloud', async () => {
      const world = S.newWorld({ accounts });
      const doc = world.cloud.setDoc('uid-b', S.docFields(S.CLOUD_ITEMS));
      world.storage.seed(signedOutOnUidA);
      const page = await world.openPage();
      expect(S.gridNames(page)).toEqual(['LocalAlpha']);

      await S.signInThroughForm(world, page, 'b@example.com');
      await world.clock.advance(S.DEBOUNCE_MS * 3);

      expect(S.requestOps(world.cloud).filter(Boolean)).toEqual(['signIn', 'GET']);
      const get = S.requestsOf(world.cloud, 'GET')[0];
      expect(get.url).toContain('/users/uid-b/data/settings');
      const stored = world.storage.dump();
      expect(S.storedFields(stored).items).toEqual(S.CLOUD_ITEMS);
      expect(S.gridNames(page)).toEqual(['CloudBeta', 'CloudGamma']);
      expect(stored._fb_uid).toBe('uid-b');
      expect(stored._fb_sync_baseline_uid).toBe('uid-b');
      expect(stored._fb_cloud_update_time).toBe(doc.updateTime);
      expect(page.run('fbGetSyncConflict()')).toBeNull();
      expect(S.requestsOf(world.cloud, 'PATCH')).toHaveLength(0);
      expect(page.errors).toEqual([]);
    });

    // 阶段 3a 起按规格 §9 改变：uid 变化时旧基线即失效（§17 #10），不再靠「强制拉取」绕过快路径；阶段 3b 起 baseUid 并入同步记录（§4.6）
    it('the forced pull lands even when the cloud updateTime equals a stale local baseline', async () => {
      const world = S.newWorld({ accounts });
      const doc = world.cloud.setDoc('uid-b', S.docFields(S.CLOUD_ITEMS));
      // An automatic pull would take the fast path here and keep uid-a's data under uid-b.
      world.storage.seed({ ...signedOutOnUidA, ...S.baselineKeys(doc.updateTime) });
      const page = await world.openPage();

      await S.signInThroughForm(world, page, 'b@example.com');

      expect(S.storedFields(world.storage.dump()).items).toEqual(S.CLOUD_ITEMS);
      expect(S.gridNames(page)).toEqual(['CloudBeta', 'CloudGamma']);
      expect(page.run('fbGetSyncConflict()')).toBeNull();
    });

    // 阶段 2 起按规格 §4.6 改变：脏判定改为 cid（D7）；冲突弹窗 UI 在阶段 5 拆分（§2.2）
    // Ruling R-T13b (阶段 2 起按规格 B2 / D7 改变，用户可见)：登出状态下迁移的旧键数据不受信任（无 uid，
    // syncedCid 为 null）；登录另一账号且本地与云端不同时弹冲突，不再静默以云端替换本地（基线为 c0fd06b 的静默落地）。
    it('a v1 device migrated while signed out asks instead of silently replacing its data on an account switch', async () => {
      const world = S.newWorld({ accounts });
      world.cloud.setDoc('uid-b', S.docFields(S.CLOUD_ITEMS));
      world.storage.seed({ ...S.localKeys(S.LOCAL_ITEMS), _fb_edit_rev: 1, _fb_synced_rev: 1, _fb_sync_baseline_uid: 'uid-a' });
      const page = await world.openPage();
      expect(world.storage.dump().lithium_sync_transit.syncedCid).toBeNull();

      await S.signInThroughForm(world, page, 'b@example.com');
      await world.clock.advance(S.DEBOUNCE_MS * 3);

      expect(page.run('fbGetSyncConflict()')).not.toBeNull();
      expect(S.storedFields(world.storage.dump()).items).toEqual(S.LOCAL_ITEMS);
      expect(S.gridNames(page)).toEqual(['LocalAlpha']);
      expect(S.requestsOf(world.cloud, 'PATCH')).toHaveLength(0);
      expect(world.cloud.getDoc('uid-b').fields.items).toEqual(S.CLOUD_ITEMS);
    });

    it('a dirty local state of the previous account raises a conflict instead of uploading', async () => {
      const world = S.newWorld({ accounts });
      world.cloud.setDoc('uid-b', S.docFields(S.CLOUD_ITEMS));
      world.storage.seed(dirtyOnUidA);
      const page = await world.openPage();

      await S.signInThroughForm(world, page, 'b@example.com');
      await world.clock.advance(S.DEBOUNCE_MS * 3);

      expect(page.run('fbGetSyncConflict()')).not.toBeNull();
      expect(page.document.getElementById('sync-conflict-overlay').classList.contains('hidden')).toBe(false);
      expect(S.storedFields(world.storage.dump()).items).toEqual(S.LOCAL_ITEMS);
      expect(S.requestsOf(world.cloud, 'PATCH')).toHaveLength(0);
      expect(world.cloud.getDoc('uid-b').fields.items).toEqual(S.CLOUD_ITEMS);
    });
  });

  // 阶段 3a 起按 D8/D9 改变：他页登出经 sessionId / lithium_auth 事件传播，B 页随之变为未登录（修复 K4、S-H1）
  it('cross-tab sign-out is not followed by the other page', async () => {
    const world = S.newWorld();
    const doc = world.cloud.setDoc(S.UID, S.docFields(S.LOCAL_ITEMS));
    world.storage.seed(S.signedInSeed({ baselineTime: doc.updateTime }));
    const pageA = await world.openPage();
    const pageB = await world.openPage();
    expect(pageB.run('fbIsSignedIn()')).toBe(true);

    pageA.document.getElementById('sync-logout-btn').click();
    await world.clock.flush();

    // The storage change reached both pages, but only the page that signed out knows about it.
    expect(world.storage.dump()).not.toHaveProperty('_fb_refresh');
    expect(pageA.run('fbIsSignedIn()')).toBe(false);
    expect(pageB.run('fbIsSignedIn()')).toBe(true);
    expect(pageB.run('fbGetEmail()')).toBe('user@example.com');

    // B keeps working as a signed-in page, yet its upload is stopped by the storage re-read (§8):
    // no PATCH, and the auth keys are not written back.
    pageB.run('setMainGridColumns(10, true)');
    await world.clock.advance(S.DEBOUNCE_MS * 3);
    expect(S.storedFields(world.storage.dump()).grid_columns).toBe(10);
    expect(S.requestsOf(world.cloud, 'PATCH')).toHaveLength(0);
    expect(world.storage.dump()).not.toHaveProperty('_fb_refresh');
    expect(pageB.run('fbIsSignedIn()')).toBe(true);
    expect(pageA.errors).toEqual([]);
    expect(pageB.errors).toEqual([]);
    expect(world.storage.listenerErrors).toEqual([]);
  });
});
