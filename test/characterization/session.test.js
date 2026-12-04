import { describe, it, expect, afterEach, vi } from 'vitest';
import * as S from './support.js';
import { seedStoreRecords } from '../helpers/seedStoreRecords.js';

// World-based tests boot whole pages; under a loaded machine the 5 s default flakes.
vi.setConfig({ testTimeout: 30000 });

// Characterization of the session chain as of stage 0 (spec §10.2): sign-out, account switch and the
// cross-tab sign-out gap (K4).

const AUTH_KEYS = ['_fb_refresh', '_fb_uid', '_fb_email_verified', '_fb_email'];
const BASELINE_KEYS = ['_fb_cloud_update_time', '_fb_cloud_sync_ts'];

describe('session chain (current behavior)', () => {
  afterEach(() => S.assertWorldsClean());

  // 阶段 3a 起按规格 §8.2 改变：认证键并入 lithium_auth（D8 的 sessionId CAS），登出时基线失效随认证记录一并处理；阶段 3b 起按规格 §4.6：基线与 _fb_sync_baseline_uid 并入同步记录（baseUid）
  it('sign-out removes auth keys, makes the stored baseline Unknown, keeps baseline uid and synced cid', async () => {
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
    // 阶段 3a Task 2：登出写入 lithium_auth 的已登出形（新 sessionId），旧认证键随后删除。
    expect(after.lithium_auth).toMatchObject({ signedOut: true });
    expect(after.lithium_auth.sessionId).not.toBe(before.lithium_auth.sessionId);
    // 阶段 2 Task 14 起按规格 §17 第 10 条改变（复审 #2 m10）：基线置为 Unknown；阶段 3b 起基线在同步记录
    // lithium_sync 中，登出只把 baseline 置为 Unknown，baseUid 与 syncedCid 保留（A1-1）；迁移保留的 v1 基线键
    // 冻结不动（A0-4）。
    for (const key of BASELINE_KEYS) expect(after[key]).toBe(before[key]);
    expect(after.lithium_sync.baseline).toEqual({ kind: 'unknown' });
    expect(S.syncBaseUid(after)).toBe(S.UID);
    // Stage 2 Task 13: the synced cid survives sign-out with the record (the rev keys are migration-only).
    expect(after.lithium_sync.syncedCid).toBe(before.lithium_sync.syncedCid);
    expect(after.lithium_sync.syncedCid).toBe(after.lithium_data.cid);
    // The data itself is untouched by signing out.
    expect(S.storedFields(after).items).toEqual(S.LOCAL_ITEMS);
    expect(page.run('fbIsSignedIn()')).toBe(false);
    expect(S.requestsOf(world.cloud, 'PATCH')).toHaveLength(0);
    expect(page.errors).toEqual([]);
  });

  // 阶段 3b A0-4：迁移到层级 3 之后，任何写入都不再碰冻结的 v1 基线键、基线 uid 键和过渡记录。
  it('a level-3 lifecycle (migration, edit, upload, sign-out) never writes the frozen sync keys', async () => {
    const world = S.newWorld();
    const doc = world.cloud.setDoc(S.UID, S.docFields(S.LOCAL_ITEMS));
    world.storage.seed(S.signedInSeed({ baselineTime: doc.updateTime, editRev: 3, syncedRev: 3 }));
    const page = await world.openPage();
    await S.runSettled(world, page, 'setMainGridColumns(10, true)');
    await world.clock.advance(S.DEBOUNCE_MS * 3);
    expect(S.requestsOf(world.cloud, 'PATCH')).toHaveLength(1);
    page.document.getElementById('sync-logout-btn').click();
    await world.clock.flush();

    const FROZEN = [...BASELINE_KEYS, '_fb_sync_baseline_uid', 'lithium_sync_transit'];
    const writes = world.storage.writes.filter((w) => w.area === 'local' && (w.op === 'set' || w.op === 'remove'));
    expect(writes.some((w) => w.keys.includes('lithium_sync'))).toBe(true);
    for (const w of writes) for (const k of FROZEN) expect(w.keys, `${w.op} ${k}`).not.toContain(k);
    expect(world.storage.dump().lithium_migration.to).toBe(3);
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
      expect(stored.lithium_auth.uid).toBe('uid-b');
      expect(S.syncBaseUid(stored)).toBe('uid-b');
      expect(S.syncBaselineRaw(stored)).toBe(doc.updateTime);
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
      expect(world.storage.dump().lithium_sync.syncedCid).toBeNull();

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
  it('cross-tab sign-out is followed by the other page', async () => {
    const world = S.newWorld();
    const doc = world.cloud.setDoc(S.UID, S.docFields(S.LOCAL_ITEMS));
    world.storage.seed(S.signedInSeed({ baselineTime: doc.updateTime }));
    const pageA = await world.openPage();
    const pageB = await world.openPage();
    expect(pageB.run('fbIsSignedIn()')).toBe(true);

    pageA.document.getElementById('sync-logout-btn').click();
    await world.clock.flush();

    // The auth event reached B: it follows without a reload (D9).
    expect(world.storage.dump().lithium_auth).toMatchObject({ signedOut: true });
    expect(pageA.run('fbIsSignedIn()')).toBe(false);
    expect(pageB.run('fbIsSignedIn()')).toBe(false);
    expect(pageB.run('fbGetEmail()')).toBeNull();
    expect(pageB.document.getElementById('sync-login-section').classList.contains('hidden')).toBe(false);

    // B's later edit is stored, never uploaded, and no auth is written back.
    pageB.run('setMainGridColumns(10, true)');
    await world.clock.advance(S.DEBOUNCE_MS * 3);
    expect(S.storedFields(world.storage.dump()).grid_columns).toBe(10);
    expect(S.requestsOf(world.cloud, 'PATCH')).toHaveLength(0);
    expect(world.storage.dump().lithium_auth).toMatchObject({ signedOut: true });
    expect(pageB.run('fbIsSignedIn()')).toBe(false);
    expect(pageA.errors).toEqual([]);
    expect(pageB.errors).toEqual([]);
    expect(world.storage.listenerErrors).toEqual([]);
  });

  // The upgrade path of every existing user (final review, ledger "characterization seeds pre-make
  // lithium_auth"): a v1 device signed in through the legacy _fb_* keys only, with clean data synced
  // with this account. The real page migrates the auth into lithium_auth (level 2) and keeps the
  // trusted seeds (syncedCid, baseline uid); it stays signed in and uploads nothing.
  it('a device with only the legacy auth keys and v1 data opens signed in, migrated, seeds intact', async () => {
    const world = S.newWorld();
    const doc = world.cloud.setDoc(S.UID, S.docFields(S.LOCAL_ITEMS));
    const { lithium_auth: _premade, ...seed } = S.signedInSeed({ baselineTime: doc.updateTime, editRev: 3, syncedRev: 3 });
    world.storage.seed(seed);
    expect(world.storage.dump()).not.toHaveProperty('lithium_auth');

    const page = await world.openPage();
    await world.clock.advance(S.DEBOUNCE_MS * 3);

    const after = world.storage.dump();
    expect(page.run('fbIsSignedIn()')).toBe(true);
    expect(page.run('fbGetEmail()')).toBe('user@example.com');
    expect(after.lithium_migration).toMatchObject({ from: 'v1', to: 3 });
    expect(after.lithium_auth).toMatchObject({ schema: 1, seq: 1, uid: S.UID, email: 'user@example.com', emailVerified: true });
    expect(typeof after.lithium_auth.refresh).toBe('string'); // presence only
    expect(page.run('_sessionId')).toBe(after.lithium_auth.sessionId);
    // The trusted seeds land in the migration's one set with the auth completion, and the startup
    // pull finds the state clean (no landing rewrites the record).
    const dataWrites = world.storage.writes.filter((w) => w.area === 'local' && w.op === 'set' && w.keys.includes('lithium_data'));
    expect(dataWrites).toHaveLength(1);
    expect(dataWrites[0].keys).toEqual(expect.arrayContaining(['lithium_auth', 'lithium_migration', 'lithium_sync']));
    expect(after.lithium_sync.syncedCid).toBe(after.lithium_data.cid);
    expect(S.syncBaseUid(after)).toBe(S.UID);
    expect(S.storedFields(after).items).toEqual(S.LOCAL_ITEMS);
    expect(page.run('fbGetSyncConflict()')).toBeNull();
    expect(S.requestsOf(world.cloud, 'PATCH')).toHaveLength(0);
    expect(page.errors).toEqual([]);
  });
});

// Addendum B 0.9 (D18, review C1; user ruling 2026-12-03): a real account switch (a previous baseline
// account other than the new one) to an account whose cloud is empty never uploads the previous
// account's data on its own. A dirty or clean local record asks with the switch-empty dialog ("bring
// the current shortcuts" / "start blank"); a pristine one adopts the empty cloud (syncedCid null).
// A first sign-in on a device that never signed in is unchanged. Main-line defect fixed in stage 3a
// Task 0; the cross-page following version is Task 2's.
describe('account switch to an empty cloud (addendum B 0.9)', () => {
  afterEach(() => S.assertWorldsClean());

  const accounts = { 'b@example.com': { password: 'pw', uid: 'uid-b' } };
  const onUidA = {
    dirty: () => seedStoreRecords(S.docFields(S.LOCAL_ITEMS), { dirty: true, baseUid: 'uid-a' }),
    clean: () => seedStoreRecords(S.docFields(S.LOCAL_ITEMS), { syncedCid: true, baseUid: 'uid-a' }),
    pristine: () => seedStoreRecords({}, { syncedCid: true, pristine: true, baseUid: 'uid-a' }),
  };
  const $ = (page, id) => page.document.getElementById(id);
  const json = (page, code) => JSON.parse(page.run(`JSON.stringify(${code})`));
  const dialogOpen = (page) => !$(page, 'sync-conflict-overlay').classList.contains('hidden');
  const conflictOf = (page) => json(page, 'fbGetSyncConflict()');
  const patches = (world) => S.requestsOf(world.cloud, 'PATCH');
  const importsOf = (world) => patches(world).filter((r) => r.url.includes('currentDocument.exists=false'));
  const stored = (world) => world.storage.dump();
  const backups = (world) => Object.entries(stored(world)).filter(([k]) => k.startsWith('lithium_backup_')).map(([, v]) => v);
  const tr = (page, key) => page.run(`t(${JSON.stringify(key)})`);
  const edit = (world, page) => S.runSettled(world, page, 'setMainGridColumns(10, true)');
  // A signed-in page whose local data belongs to uid-a, as the new account `uid` (S.UID, its refresh
  // token seeded) with the startup pull failed: the switch is still to be judged. A server error,
  // which the first-pull backoff does not retry (stage 3b A4-4 item 4; a network failure is).
  async function signedInOnUidA(kind) {
    const world = S.newWorld();
    world.storage.seed({ ...onUidA[kind](), ...S.authKeys() });
    world.cloud.failNext({ op: 'GET', kind: 'http', status: 500 });
    const page = await world.openPage();
    await world.clock.advance(S.DEBOUNCE_MS * 3);
    expect(conflictOf(page)).toBeNull();
    expect(page.run('_needsSwitchPull()')).toBe(true);
    return { world, page };
  }
  // Signs in as uid-b through the form over local data of uid-a (`kind`); the pull after sign-in ran.
  async function switchedPages(kind, { pages = 1, cloud = null } = {}) {
    const world = S.newWorld({ accounts });
    if (cloud) world.cloud.setDoc('uid-b', cloud);
    world.storage.seed(onUidA[kind]());
    const opened = [];
    for (let i = 0; i < pages; i += 1) opened.push(await world.openPage());
    for (const page of opened) {
      await S.signInThroughForm(world, page, 'b@example.com');
      await world.clock.advance(S.DEBOUNCE_MS * 3);
    }
    return { world, pages: opened, page: opened[0] };
  }
  // Clicks a dialog control and waits until the choice it started has settled.
  async function clickSettled(world, page, id) {
    $(page, id).click();
    await world.clock.advance(10);
    for (let waited = 0; page.run('_conflictResolving') && waited < 120000; waited += 50) await world.clock.advance(50);
    await world.clock.advance(S.DEBOUNCE_MS);
  }
  // Records the page's toasts.
  function watchToasts(page) {
    page.run(`globalThis.__toasts = [];
      (() => { const show = showToast; showToast = (m, v) => { __toasts.push([m, v]); return show(m, v); }; })();`);
  }
  // Page code: a lithium_sync write straight to storage (no store, no lock), with `patch` (object
  // literal entries) over the stored record and the next seq.
  const rawSyncWrite = (patch) => `chrome.storage.local.get('lithium_sync').then(({ lithium_sync: s }) =>
    chrome.storage.local.set({ lithium_sync: { ...s, seq: s.seq + 1, ${patch} } }))`;
  // Stage 4: the pending is stored (the sync record's pending, plan addendum A1-1); a test sets one
  // by writing it there, and every page follows it through the sync event (A1-6).
  const storedPendingWrite = (pending) => rawSyncWrite(`pending: (${pending})(s.pending)`);

  // Holds this page's next `nth` _readSyncStorage (counting from now) after (`after`) or before its
  // read; window.__release() lets it go. Classic-script binding, as other tests swap _readSyncView.
  function holdStorageRead(page, nth, { after }) {
    page.run(`(() => {
      const orig = _readSyncStorage;
      let n = 0;
      _readSyncStorage = async function (...args) {
        n += 1;
        if (n !== ${nth}) return orig.apply(this, args);
        _readSyncStorage = orig;
        const gate = new Promise((resolve) => { globalThis.__release = resolve; });
        if (${after}) { const r = await orig.apply(this, args); await gate; return r; }
        await gate;
        return orig.apply(this, args);
      };
    })()`);
  }

  it.each(['dirty', 'clean', 'pristine'])('switching to an account with an empty cloud uploads nothing until the user imports (%s)', async (kind) => {
    const { world, page } = await switchedPages(kind);
    if (kind === 'pristine') {
      expect(conflictOf(page)).toBeNull();
      expect(dialogOpen(page)).toBe(false);
      expect(stored(world).lithium_sync.syncedCid).toBeNull();
      expect(S.syncBaseUid(stored(world))).toBe('uid-b');
      expect(patches(world)).toHaveLength(0);
      return;
    }
    expect(conflictOf(page)).toMatchObject({ isAccountSwitch: true, cloudState: 'not-found' });
    expect(dialogOpen(page)).toBe(true);
    expect($(page, 'sync-conflict-text').textContent).toBe(tr(page, 'dialog.syncConflict.switchEmpty.text'));
    expect(S.syncBaseUid(stored(world))).toBe('uid-a');

    // Put off, then edited: still nothing uploaded.
    $(page, 'sync-conflict-defer').click();
    await edit(world, page);
    await world.clock.advance(S.DEBOUNCE_MS * 3);
    expect(patches(world)).toHaveLength(0);

    // The upload button reopens the dialog; "bring the current shortcuts" imports once.
    $(page, 'sync-upload-btn').click();
    await world.clock.advance(S.DEBOUNCE_MS);
    expect(dialogOpen(page)).toBe(true);
    await clickSettled(world, page, 'sync-conflict-use-local');
    await world.clock.advance(S.DEBOUNCE_MS * 3);
    expect(patches(world)).toHaveLength(1);
    expect(importsOf(world)).toHaveLength(1);
    expect(world.cloud.getDoc('uid-b').fields.items).toEqual(S.storedFields(stored(world)).items);
    expect(conflictOf(page)).toBeNull();
    expect(dialogOpen(page)).toBe(false);
  });

  it('starting blank on a switch to an empty cloud backs up the local record and uploads nothing until the first edit', async () => {
    const { world, page } = await switchedPages('dirty');
    watchToasts(page);
    const before = stored(world).lithium_data;

    await clickSettled(world, page, 'sync-conflict-use-cloud');

    const after = stored(world);
    expect(backups(world)).toEqual([before]);
    expect(after.lithium_data).toMatchObject({ pristine: true, base: before.cid, inc: before.inc });
    expect(S.storedFields(after).items).not.toEqual(S.LOCAL_ITEMS);
    expect(after.lithium_sync.syncedCid).toBeNull();
    expect(S.syncBaseUid(after)).toBe('uid-b');
    expect(S.syncBaselineRaw(after)).toBe('absent');
    expect(after.lithium_quarantine).toBeNull();
    expect(conflictOf(page)).toBeNull();
    expect(dialogOpen(page)).toBe(false);
    expect(json(page, '__toasts')).toEqual([[tr(page, 'toast.syncStartedBlank'), 'default']]);
    await world.clock.advance(S.DEBOUNCE_MS * 3);
    expect(patches(world)).toHaveLength(0);

    await edit(world, page);
    await world.clock.advance(S.DEBOUNCE_MS * 3);
    expect(importsOf(world)).toHaveLength(1);
    expect(patches(world)).toHaveLength(1);
    expect(patches(world)[0].body).not.toContain('LocalAlpha');
    expect(world.cloud.getDoc('uid-b').fields.grid_columns).toBe(10);
  });

  // Final fix 3: an Absent baseline of this account (its cloud has no document) says so instead of
  // "Syncing..." forever, without a made-up time; the first upload shows the synced time.
  describe('the status of an account whose cloud is empty (final fix 3)', () => {
    const status = (page) => $(page, 'sync-status-text').textContent;
    const cloudEmptyShown = (page) => {
      expect(json(page, '_getCloudBaseline().baseline')).toEqual({ kind: 'absent' });
      expect(page.run('_syncState')).toBe('idle');
      expect(status(page)).toBe(tr(page, 'sidebar.sync.status.cloudEmpty'));
      expect(status(page)).not.toBe(tr(page, 'sidebar.sync.status.syncing'));
    };
    const syncedTimeShown = (page) => {
      expect(page.run('_getCloudBaseline().baseline.kind')).toBe('known');
      expect(page.run('_lastSyncDisplayTs')).toBeGreaterThan(0);
      expect(status(page)).toMatch(/^Synced at \d\d:\d\d$/);
    };
    const reload = async (world, page) => {
      page.close();
      const again = await world.openPage();
      await world.clock.advance(S.DEBOUNCE_MS * 3);
      return again;
    };

    it('start blank, then a reload: "nothing in the cloud yet", not "syncing"', async () => {
      const { world, page } = await switchedPages('dirty');
      await clickSettled(world, page, 'sync-conflict-use-cloud');
      cloudEmptyShown(page);
      const again = await reload(world, page);
      cloudEmptyShown(again);
      expect(patches(world)).toHaveLength(0);
    });

    it('a pristine sign-in to an empty account, and after a reload: the same', async () => {
      const { world, page } = await switchedPages('pristine');
      expect(conflictOf(page)).toBeNull();
      cloudEmptyShown(page);
      cloudEmptyShown(await reload(world, page));
      expect(patches(world)).toHaveLength(0);
    });

    it('the first edit uploads and then the synced time shows', async () => {
      const { world, page } = await switchedPages('pristine');
      cloudEmptyShown(page);
      await edit(world, page);
      await world.clock.advance(S.DEBOUNCE_MS * 3);
      expect(patches(world)).toHaveLength(1);
      syncedTimeShown(page);
    });

    it('never while a sync runs, nor over an Unknown baseline', async () => {
      const { page } = await switchedPages('pristine');
      cloudEmptyShown(page);
      for (const [state, key] of [['uploading', 'uploading'], ['downloading', 'downloading'], ['error', 'error']]) {
        page.run(`_syncState = '${state}'; _updateSyncUI();`);
        expect(status(page)).toBe(tr(page, `sidebar.sync.status.${key}`));
      }
      page.run("_syncState = 'idle'; _cloudBaseline = { kind: 'unknown' }; _updateSyncUI();");
      expect(status(page)).toBe(tr(page, 'sidebar.sync.status.syncing'));
    });
  });

  it('start blank adopts the view and the first edit uploads once', async () => {
    const { world, page } = await switchedPages('clean');
    await clickSettled(world, page, 'sync-conflict-use-cloud');
    expect(json(page, '_getCloudBaseline().baseline')).toEqual({ kind: 'absent' });
    expect(page.run('_needsSwitchPull()')).toBe(false);
    expect(json(page, '_syncedCid')).toBeNull();
    expect(page.run('_isDirty()')).toBe(false);
    await edit(world, page);
    await world.clock.advance(S.DEBOUNCE_MS * 3);
    expect(patches(world)).toHaveLength(1);
    expect(page.run('_isDirty()')).toBe(false);
  });

  it('start blank finds the cloud filled meanwhile and asks again', async () => {
    const { world, page } = await switchedPages('dirty');
    const before = stored(world).lithium_data;
    world.cloud.setDoc('uid-b', S.docFields(S.CLOUD_ITEMS));

    await clickSettled(world, page, 'sync-conflict-use-cloud');

    expect(conflictOf(page)).toMatchObject({ isAccountSwitch: true, cloudState: 'doc', cloudShortcutCount: 2 });
    expect(dialogOpen(page)).toBe(true);
    expect($(page, 'sync-conflict-text').textContent).toBe(tr(page, 'dialog.syncConflict.textSwitch'));
    expect($(page, 'sync-conflict-use-cloud').textContent).toBe(tr(page, 'dialog.syncConflict.useCloud'));
    expect($(page, 'sync-conflict-error').textContent).toBe(tr(page, 'dialog.syncConflict.cloudChanged'));
    expect(stored(world).lithium_data).toEqual(before);
    expect(backups(world)).toEqual([]);
    expect(patches(world)).toHaveLength(0);
  });

  it('choose-cloud on a switch conflict whose cloud became empty imports nothing', async () => {
    const { world, page } = await switchedPages('dirty', { cloud: S.docFields(S.CLOUD_ITEMS) });
    expect(conflictOf(page)).toMatchObject({ isAccountSwitch: true, cloudState: 'doc' });
    const before = stored(world).lithium_data;
    world.cloud.setDoc('uid-b', null);

    await clickSettled(world, page, 'sync-conflict-use-cloud');

    expect(conflictOf(page)).toMatchObject({ isAccountSwitch: true, cloudState: 'not-found' });
    expect(dialogOpen(page)).toBe(true);
    expect($(page, 'sync-conflict-text').textContent).toBe(tr(page, 'dialog.syncConflict.switchEmpty.text'));
    expect(stored(world).lithium_data).toEqual(before);
    expect(S.syncBaseUid(stored(world))).toBe('uid-a');
    await world.clock.advance(S.DEBOUNCE_MS * 3);
    expect(patches(world)).toHaveLength(0);
  });

  it('a manual upload during a switch to an empty cloud opens the switch dialog instead of importing', async () => {
    const { world, page } = await signedInOnUidA('dirty');
    expect(dialogOpen(page)).toBe(false);

    $(page, 'sync-upload-btn').click();
    await world.clock.advance(S.DEBOUNCE_MS * 3);

    expect(conflictOf(page)).toMatchObject({ isAccountSwitch: true, cloudState: 'not-found' });
    expect(dialogOpen(page)).toBe(true);
    expect($(page, 'sync-conflict-text').textContent).toBe(tr(page, 'dialog.syncConflict.switchEmpty.text'));
    expect(patches(world)).toHaveLength(0);
  });

  // Stage 4 S3 (replaces 3a's "a first sign-in still uploads without asking", §17 row 68): a device
  // that never synced asks too, with its own variant; the import uploads after the choice.
  it('a first sign-in on a device that never signed in asks before importing local data into an empty cloud', async () => {
    const world = S.newWorld({ accounts });
    world.storage.seed(seedStoreRecords(S.docFields(S.LOCAL_ITEMS), { dirty: true }));
    const page = await world.openPage();

    await S.signInThroughForm(world, page, 'b@example.com');
    await world.clock.advance(S.DEBOUNCE_MS * 3);

    expect(conflictOf(page)).toMatchObject({ kind: 'import', isAccountSwitch: false, cloudState: 'not-found' });
    expect(dialogOpen(page)).toBe(true);
    expect($(page, 'sync-conflict-text').textContent).toBe(tr(page, 'dialog.syncConflict.importAsk.text'));
    expect(stored(world).lithium_sync.baseUid).toBeNull();
    expect(patches(world)).toHaveLength(0);

    await clickSettled(world, page, 'sync-conflict-use-local');

    expect(conflictOf(page)).toBeNull();
    expect(importsOf(world)).toHaveLength(1);
    expect(world.cloud.getDoc('uid-b').fields.items).toEqual(S.LOCAL_ITEMS);
    expect(S.syncBaseUid(stored(world))).toBe('uid-b');
  });

  // R4-4 regression (unchanged from f2cf3ba): the keep-local payload check is not part of the store
  // state refusal, so a first sign-in's pristine record over an empty cloud behaves as before:
  // adopted without asking, nothing sent until the first edit, which is then imported once.
  it('a first sign-in with a pristine local record still imports into an empty cloud as before', async () => {
    const world = S.newWorld({ accounts });
    world.storage.seed(seedStoreRecords({}, { pristine: true }));
    const page = await world.openPage();

    await S.signInThroughForm(world, page, 'b@example.com');
    await world.clock.advance(S.DEBOUNCE_MS * 3);
    expect(conflictOf(page)).toBeNull();
    expect(stored(world).lithium_sync).toMatchObject({ baseUid: 'uid-b', baseline: { kind: 'absent' } });
    expect(patches(world)).toHaveLength(0);

    await edit(world, page);
    await world.clock.advance(S.DEBOUNCE_MS * 4);
    expect(importsOf(world)).toHaveLength(1);
    expect(patches(world)).toHaveLength(1);
    expect(world.cloud.getDoc('uid-b').fields.grid_columns).toBe(10);
  });

  it('a pristine switch pull reports switch-adopted-empty and its three callers upload nothing', async () => {
    // The pull itself (and the pull after sign-in, which queues nothing for it).
    let { world, page } = await signedInOnUidA('pristine');
    expect(await S.runSettled(world, page, "_runPullTask({ mode: 'forced' }).then((r) => r.outcome)")).toBe('switch-adopted-empty');
    expect(stored(world).lithium_sync.syncedCid).toBeNull();
    expect(S.syncBaseUid(stored(world))).toBe(S.UID);
    expect(page.run('_getSyncDebugState().uploadScheduled')).toBe(false);
    ({ world, page } = await signedInOnUidA('pristine'));
    await S.runSettled(world, page, '_pullAfterSignIn()');
    expect(page.run('_getSyncDebugState().uploadScheduled')).toBe(false);
    expect(S.syncBaseUid(stored(world))).toBe(S.UID);
    // A manual upload: its baseline pull adopts, and it stops up to date.
    ({ world, page } = await signedInOnUidA('pristine'));
    expect(json(page, 'null')).toBeNull();
    const up = await S.runSettled(world, page, 'syncToCloud({ force: true })');
    expect(up).toEqual({ ok: true, skipped: true, reason: 'up-to-date' });
    // Choose-cloud on a switch conflict (a manual upload compared the pristine record with the
    // cloud) whose cloud then became empty: resolved, nothing imported.
    ({ world, page } = await signedInOnUidA('pristine'));
    world.cloud.setDoc(S.UID, S.docFields(S.CLOUD_ITEMS));
    await S.runSettled(world, page, 'syncToCloud({ force: true })');
    expect(conflictOf(page)).toMatchObject({ isAccountSwitch: true, cloudState: 'doc' });
    world.cloud.setDoc(S.UID, null);
    expect(await S.runSettled(world, page, "fbResolveSyncConflict('cloud')")).toEqual({ ok: true });
    expect(conflictOf(page)).toBeNull();
    expect(S.syncBaseUid(stored(world))).toBe(S.UID);
    await world.clock.advance(S.DEBOUNCE_MS * 3);
    expect(patches(world)).toHaveLength(0);
  });

  it('choose-local on a doc switch conflict whose cloud was emptied imports once like keep-local', async () => {
    const { world, page } = await switchedPages('dirty', { cloud: S.docFields(S.CLOUD_ITEMS) });
    expect(conflictOf(page)).toMatchObject({ isAccountSwitch: true, cloudState: 'doc' });
    world.cloud.setDoc('uid-b', null);

    await clickSettled(world, page, 'sync-conflict-use-local');

    expect(conflictOf(page)).toBeNull();
    expect(importsOf(world)).toHaveLength(1);
    expect(world.cloud.getDoc('uid-b').fields.items).toEqual(S.LOCAL_ITEMS);
  });

  it('start blank maps lock-timeout to the busy toast and keeps the dialog', async () => {
    const { world, pages: [a, b] } = await switchedPages('dirty', { pages: 2 });
    // B holds the data lock (heartbeating) past A's wait.
    b.run(`globalThis.__lc = LithiumLockClient.create({
      runtime: chrome.runtime, params: LITHIUM_LOCK_PARAMS, pageId: 'holder-page', now: () => performance.now(),
      wallNow: () => Date.now(), setTimeout: (f, ms) => setTimeout(f, ms), clearTimeout: (id) => clearTimeout(id), log: () => {},
    });
    __lc.acquire('data', { holderId: 'busy' }).then((g) => { globalThis.__busy = g; });`);
    await world.clock.advance(200);
    const before = stored(world).lithium_data;

    await clickSettled(world, a, 'sync-conflict-use-cloud');

    expect(dialogOpen(a)).toBe(true);
    expect($(a, 'sync-conflict-error').textContent).toBe(tr(a, 'store.toast.busy'));
    expect(conflictOf(a)).toMatchObject({ isAccountSwitch: true, cloudState: 'not-found' });
    expect(stored(world).lithium_data).toEqual(before);
    expect(backups(world)).toEqual([]);
    b.run('__busy.release()');
    await world.clock.advance(200);
  });

  it('start blank is rejected as invalid-choice when the pending conflict is no longer switch-empty', async () => {
    const { world, page } = await switchedPages('dirty', { cloud: S.docFields(S.CLOUD_ITEMS) });
    expect(conflictOf(page)).toMatchObject({ isAccountSwitch: true, cloudState: 'doc' });
    expect(await S.runSettled(world, page, "fbResolveSyncConflict('blank')")).toEqual({ ok: false, code: 'invalid-choice' });
    expect(backups(world)).toEqual([]);
  });

  it('a re-recorded doc conflict never turns a rendered start blank into choose-cloud', async () => {
    const { world, page } = await switchedPages('dirty');
    const before = stored(world).lithium_data;
    // The cloud filled and the stored pending's facts were rewritten under the same id, so this
    // dialog does not re-render (it re-renders only on another id, A1-6).
    const doc = world.cloud.setDoc('uid-b', S.docFields(S.CLOUD_ITEMS));
    await S.runSettled(world, page, storedPendingWrite(`(p) => ({ ...p, info: { ...p.info, cloudState: 'doc',
      cloudRaw: ${JSON.stringify(doc.updateTime)}, cloudShortcutCount: 2 } })`));
    await world.clock.advance(200);
    expect(conflictOf(page)).toMatchObject({ cloudState: 'doc' });
    expect($(page, 'sync-conflict-use-cloud').textContent).toBe(tr(page, 'dialog.syncConflict.switchEmpty.startBlank'));

    await clickSettled(world, page, 'sync-conflict-use-cloud');

    expect(stored(world).lithium_data).toEqual(before);
    expect(S.gridNames(page)).toEqual(['LocalAlpha']);
    expect(backups(world)).toEqual([]);
    expect(conflictOf(page)).toMatchObject({ cloudState: 'doc' });
  });

  it.each(['non-pristine', 'pristine'])('start blank on a %s local record reaches blank-ready', async (kind) => {
    let world;
    let page;
    if (kind === 'non-pristine') {
      ({ world, page } = await switchedPages('dirty'));
    } else {
      // A pristine record never raises the conflict itself (it adopts the empty cloud): the pending
      // switch-empty conflict is stored directly, as one recorded before the record became pristine.
      ({ world, page } = await signedInOnUidA('pristine'));
      await S.runSettled(world, page, storedPendingWrite(`() => ({ id: 'p-test', kind: 'import',
        uid: LithiumStore.readAuth().uid, sessionId: LithiumStore.readAuth().sessionId, initiator: 'test', at: 0,
        info: { isAccountSwitch: true, localShortcutCount: 0, localFolderCount: 0, cloudShortcutCount: 0,
          cloudFolderCount: 0, localEditTime: 0, cloudUpdateTime: 0, cloudRaw: null, cloudState: 'not-found',
          cloudLossy: false, cloudBackupKey: null, trigger: 'test' } })`));
      await world.clock.advance(200);
      expect(conflictOf(page)).toMatchObject({ id: 'p-test', isAccountSwitch: true });
    }
    const before = stored(world).lithium_data;
    expect(await S.runSettled(world, page, "fbResolveSyncConflict('blank')")).toEqual({ ok: true });
    expect(backups(world)).toEqual([before]);
    expect(stored(world).lithium_data).toMatchObject({ pristine: true, base: before.cid });
    expect(stored(world).lithium_sync.syncedCid).toBeNull();
    expect(conflictOf(page)).toBeNull();
  });

  it('a keep-local whose local changed after render re-renders and succeeds on the next click', async () => {
    const { world, page } = await switchedPages('dirty');
    await edit(world, page); // the dialog stays as rendered
    expect(dialogOpen(page)).toBe(true);

    await clickSettled(world, page, 'sync-conflict-use-local');

    expect(patches(world)).toHaveLength(0);
    expect(dialogOpen(page)).toBe(true);
    expect($(page, 'sync-conflict-error').textContent).toBe(tr(page, 'dialog.syncConflict.switchEmpty.localChanged'));
    expect(json(page, '_conflictChoices.local.options.keepLocalCid')).toBe(stored(world).lithium_data.cid);

    await clickSettled(world, page, 'sync-conflict-use-local');
    expect(importsOf(world)).toHaveLength(1);
    expect(world.cloud.getDoc('uid-b').fields.grid_columns).toBe(10);
    expect(conflictOf(page)).toBeNull();
  });

  // Stage 4 (A2-6 ④, review 2 n1): a sign-in under a quarantine no longer raises the switch dialog
  // over the quarantine prompt (3a did); the consent pulls at once and asks.
  it('a switch to an empty cloud under a quarantine asks nothing until the consent, then asks at once', async () => {
    const world = S.newWorld({ accounts });
    world.storage.seed(seedStoreRecords(S.docFields([...S.LOCAL_ITEMS, { id: 'x', type: 'mystery', name: 'Future' }]), { dirty: true, baseUid: 'uid-a' }));
    const page = await world.openPage();
    expect(page.run('LithiumStore.status().quarantined')).toBe(true);
    await S.signInThroughForm(world, page, 'b@example.com');
    await world.clock.advance(S.DEBOUNCE_MS * 3);
    expect(conflictOf(page)).toBeNull();
    expect(dialogOpen(page)).toBe(false);
    expect(stored(world).lithium_sync).toMatchObject({ baseUid: 'uid-a', pending: null });
    const gets = S.requestsOf(world.cloud, 'GET').length;

    await S.runSettled(world, page, "handleQuarantineChoice('continue')");
    await world.clock.advance(S.DEBOUNCE_MS * 3);

    expect(S.requestsOf(world.cloud, 'GET').length).toBeGreaterThan(gets);
    expect(conflictOf(page)).toMatchObject({ kind: 'import', isAccountSwitch: true, cloudState: 'not-found' });
    expect(dialogOpen(page)).toBe(true);
    expect(stored(world).lithium_sync.baseUid).toBe('uid-a');
    expect(patches(world)).toHaveLength(0);
  });

  it('start blank over a pending quarantine is not skipped as quarantined', async () => {
    // The switch ask is recorded first; a quarantine appears after it (stage 4 A2-6: under one, the
    // ask is not raised at all).
    const { world, page } = await switchedPages('dirty');
    expect(conflictOf(page)).toMatchObject({ isAccountSwitch: true, cloudState: 'not-found' });
    await S.runSettled(world, page, "chrome.storage.local.set({ lithium_quarantine: { origin: 'local', droppedCount: 1, backupKey: 'lithium_backup_9', consent: null, at: 1 } })");
    await world.clock.advance(200);
    expect(page.run('LithiumStore.status().quarantined')).toBe(true);

    expect(await S.runSettled(world, page, "fbResolveSyncConflict('blank')")).toEqual({ ok: true });

    expect(page.run('LithiumStore.status().quarantined')).toBe(false);
    expect(stored(world).lithium_quarantine).toBeNull();
    expect(stored(world).lithium_data.pristine).toBe(true);
    await world.clock.advance(S.DEBOUNCE_MS * 3);
    expect(patches(world)).toHaveLength(0);
  });

  it('a cloud written by another device during start blank is landed by the next pull without a conflict', async () => {
    const { world, page } = await switchedPages('dirty');
    await clickSettled(world, page, 'sync-conflict-use-cloud');
    expect(stored(world).lithium_data.pristine).toBe(true);
    // Another device wrote the new account's cloud after this page read it empty.
    world.cloud.setDoc('uid-b', S.docFields(S.CLOUD_ITEMS));

    await S.runSettled(world, page, 'syncFromCloud()');

    expect(conflictOf(page)).toBeNull();
    expect(S.storedFields(stored(world)).items).toEqual(S.CLOUD_ITEMS);
    expect(patches(world)).toHaveLength(0);
  });

  describe('across pages (R3-2, R3-3, R4-4, R4-5)', () => {
    it.each([
      ['start blank', 'sync-conflict-use-cloud', 0],
      ['keep-local import', 'sync-conflict-use-local', 1],
    ])('another page\'s %s clears this page\'s switch conflict', async (_, button, patchCount) => {
      const { world, pages: [a, b] } = await switchedPages('dirty', { pages: 2 });
      expect(conflictOf(b)).toMatchObject({ isAccountSwitch: true, cloudState: 'not-found' });
      expect(dialogOpen(b)).toBe(true);

      await clickSettled(world, a, button);
      await world.clock.advance(200);

      expect(conflictOf(a)).toBeNull();
      expect(conflictOf(b)).toBeNull();
      expect(dialogOpen(b)).toBe(false);
      expect(b.run('_needsSwitchPull()')).toBe(false);
      await world.clock.advance(S.DEBOUNCE_MS * 3);
      expect(patches(world)).toHaveLength(patchCount);
    });

    it('a stale keep-local on a page whose record became pristine uploads nothing', async () => {
      const { world, pages: [a, b] } = await switchedPages('dirty', { pages: 2 });
      // B's store follows A's write; its sync-view handling (following the stored pending, A1-6) is
      // left out, so its dialog still offers keep-local with the cid it rendered.
      b.run('_afterSyncEvent = async () => {}');
      await clickSettled(world, a, 'sync-conflict-use-cloud');
      expect(b.run('LithiumStore.snapshot().pristine')).toBe(true);
      expect(conflictOf(b)).not.toBeNull();

      await clickSettled(world, b, 'sync-conflict-use-local');

      await world.clock.advance(S.DEBOUNCE_MS * 3);
      expect(patches(world)).toHaveLength(0);
      expect(world.cloud.getDoc('uid-b')).toBeNull();
    });

    // Stage 3b A2-1 (D16): another page's start blank can no longer land between keep-local's start
    // and its payload snapshot; it waits for the sync lock keep-local's task holds.
    it('a start blank on another page waits for keep-local\'s task, which uploads first', async () => {
      const { world, pages: [a, b] } = await switchedPages('dirty', { pages: 2 });
      watchToasts(a);
      watchToasts(b);
      // B's choose-local: the dequeue guard's read is the first, its own §8 re-read the second.
      holdStorageRead(b, 2, { after: false });
      $(b, 'sync-conflict-use-local').click();
      await world.clock.advance(200);
      $(a, 'sync-conflict-use-cloud').click();
      await world.clock.advance(2000);
      expect(b.run('LithiumStore.snapshot().pristine')).toBe(false);
      expect(patches(world)).toHaveLength(0);

      b.run('__release()');
      for (let waited = 0; (a.run('_conflictResolving') || b.run('_conflictResolving')) && waited < 20000; waited += 50) {
        await world.clock.advance(50);
      }
      await world.clock.advance(S.DEBOUNCE_MS * 3);

      // B's keep-local uploaded; A's start blank then found the switch resolved and ended silently.
      expect(patches(world)).toHaveLength(1);
      expect(world.cloud.getDoc('uid-b')).not.toBeNull();
      expect(a.run('LithiumStore.snapshot().pristine')).toBe(false);
      expect(backups(world)).toEqual([]);
      for (const page of [a, b]) {
        expect(conflictOf(page)).toBeNull();
        expect(dialogOpen(page)).toBe(false);
      }
      expect(json(a, '__toasts')).toEqual([]);
    });

    it('start blank refuses when another page changed the sync view during the lock wait', async () => {
      const { world, pages: [a, b] } = await switchedPages('dirty', { pages: 2 });
      const before = stored(world).lithium_data;
      // A's blank pull: the dequeue guard's read, then the pull's (its view is held after reading).
      holdStorageRead(a, 2, { after: true });
      $(a, 'sync-conflict-use-cloud').click();
      await world.clock.advance(200);
      // Every sync task's view write waits for the sync lock A's task holds (stage 3b A2-4); the only
      // writer that may still change the view meanwhile is an auth write (updateAuth, D5b). A raw
      // write stands in for such a change, so the view check (the defence) stays covered.
      await S.runSettled(world, b, rawSyncWrite("syncedCid: 'moved-by-b'"));

      a.run('__release()');
      for (let waited = 0; a.run('_conflictResolving') && waited < 20000; waited += 50) await world.clock.advance(50);

      expect(stored(world).lithium_data).toEqual(before);
      expect(backups(world)).toEqual([]);
      expect(dialogOpen(a)).toBe(true);
      expect(conflictOf(a)).toMatchObject({ isAccountSwitch: true, cloudState: 'not-found' });
      expect($(a, 'sync-conflict-error').textContent).toBe(tr(a, 'dialog.syncConflict.switchEmpty.localChanged'));
      // The next click goes through.
      await clickSettled(world, a, 'sync-conflict-use-cloud');
      expect(backups(world)).toEqual([before]);
    });

    it('a re-judge after another page resolved the switch ends silently', async () => {
      const { world, pages: [a, b] } = await switchedPages('dirty', { pages: 2 });
      watchToasts(a);
      holdStorageRead(a, 2, { after: true });
      $(a, 'sync-conflict-use-cloud').click();
      await world.clock.advance(200);
      // Another page resolved the switch: the view names the new account and the stored pending is
      // cleared in the same write (stage 4, A1-5; before stage 4 A inferred the resolution from the
      // account alone, a rule retired by S2). A raw write stands in for that resolution
      // outside the sync lock (see the test above).
      await S.runSettled(world, b, rawSyncWrite("baseUid: 'uid-b', pending: null"));
      await world.clock.advance(200);
      expect(conflictOf(a)).toBeNull(); // the mirror follows the stored pending

      a.run('__release()');
      for (let waited = 0; a.run('_conflictResolving') && waited < 20000; waited += 50) await world.clock.advance(50);

      expect(backups(world)).toEqual([]);
      expect(dialogOpen(a)).toBe(false);
      expect(json(a, '__toasts')).toEqual([]);
    });
  });
});
