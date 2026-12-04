import { describe, it, expect, afterEach, vi } from 'vitest';
import * as S from './support.js';

// World-based tests boot whole pages; under a loaded machine the 5 s default flakes.
vi.setConfig({ testTimeout: 30000 });

// Characterization of the read-only firewall as of stage 0 (spec §10.2): when loadAll() cannot read
// startpage_*, app.js keeps defaults in memory and blocks writes until a cloud landing replaces them.
// Stage 1 changed it (spec §9 stage 1, D11, S-L6): the page renders empty, never syncs (stage 1 Task 5:
// no startup pull, every sync task skipped) and only a reload lifts read-only.

const startpageWrites = (world) => world.storage.writes
  .filter((w) => w.area === 'local' && w.op !== 'get')
  .flatMap((w) => w.keys.map((key) => ({ key, file: w.file })))
  .filter((w) => w.key.startsWith('startpage_'));

const toastOf = (page) => page.document.getElementById('app-toast');

describe('read-only firewall (current behavior)', () => {
  afterEach(() => S.assertWorldsClean());

  // §9 stage 1 / §4.3 read-failed / D11: the page no longer shows the defaults it used to fall back to. It renders
  // empty with a persistent notice; a read-only page writes nothing and marks no sync change (the toast text is
  // unchanged, its trigger is now the store's 'read-only' answer instead of app.js's own flag).
  it('load failure renders an empty page with a persistent notice and blocks writes', async () => {
    const world = S.newWorld();
    const doc = world.cloud.setDoc(S.UID, S.docFields(S.CLOUD_ITEMS));
    // Signed in with a baseline equal to the cloud (stage 0: the startup pull took the fast path).
    const seed = S.signedInSeed({ baselineTime: doc.updateTime });
    world.storage.seed(seed);
    world.storage.failNext('get', new Error('storage read failed'), { keys: ['startpage_items'] });
    const page = await world.openPage();
    // §9 stage 1 / D11 (stage 1 Task 5): a read-only page starts no startup pull at all (was token + GET).
    expect(S.requestOps(world.cloud).filter(Boolean)).toEqual([]);

    // The page is empty (no defaults, no stored items) and says why, persistently (not a toast).
    expect(S.gridNames(page)).toEqual([]);
    expect(page.run("LithiumStore.status().load")).toBe('read-failed');
    expect(page.run('LithiumStore.status().readOnly')).toBe(true);
    const hint = page.document.getElementById('store-read-failed-hint');
    expect(hint.classList.contains('hidden')).toBe(false);
    expect(hint.textContent).toBe(page.run("t('store.notice.readFailed')"));
    expect(startpageWrites(world)).toEqual([]);
    expect(world.storage.dump().startpage_items).toEqual(S.LOCAL_ITEMS);

    // An edit stays in memory: nothing is stored, no sync is marked, nothing is uploaded.
    const message = page.run("t('toast.syncStorageReadOnly')");
    expect(message).toBeTruthy();
    page.run('setMainGridColumns(10, true)');
    await world.clock.advance(100);
    expect(toastOf(page).textContent).toBe(message);
    expect(toastOf(page).classList.contains('hidden')).toBe(false);
    await world.clock.advance(S.DEBOUNCE_MS * 3);
    expect(startpageWrites(world)).toEqual([]);
    expect(world.storage.dump()).toMatchObject({ startpage_grid_columns: 8 });
    expect(world.storage.dump()).not.toHaveProperty('lithium_data');
    expect(S.requestsOf(world.cloud, 'PATCH')).toHaveLength(0);
    expect(world.cloud.getDoc(S.UID).updateTime).toBe(doc.updateTime);
    expect(page.consoleLog.some((l) => l.includes('Storage write skipped'))).toBe(true);

    // The toast appears once per page session: after it faded, a second edit stays silent.
    expect(toastOf(page).classList.contains('hidden')).toBe(true);
    page.run('setMainGridColumns(11, true)');
    await world.clock.advance(100);
    expect(toastOf(page).classList.contains('hidden')).toBe(true);
    expect(toastOf(page).textContent).toBe('');
    expect(startpageWrites(world)).toEqual([]);
    // The notice outlives the toast.
    expect(hint.classList.contains('hidden')).toBe(false);
    expect(world.storage.listenerErrors).toEqual([]);
  });

  // 阶段 1 起按规格 §9 阶段 1 / D11 改变：只读页不解除；阶段 1 Task 5 已完成后半：只读页不拉取、不落地（S-L6）。
  // Stage 0 landed the newer cloud document over the read-failed page; stage 1 Task 4 stopped the landing
  // from lifting read-only; Task 5 stops the pull itself, so the cloud never lands and storage is untouched.
  it('a read-only page does not pull or land the cloud (stage 1, D11)', async () => {
    const world = S.newWorld();
    const doc = world.cloud.setDoc(S.UID, S.docFields(S.CLOUD_ITEMS));
    // Older baseline and a clean local state: before Task 5 the startup pull landed the cloud document.
    world.storage.seed(S.signedInSeed({ baselineTime: S.STALE_UPDATE_TIME }));
    const before = world.storage.dump();
    world.storage.failNext('get', new Error('storage read failed'), { keys: ['startpage_items'] });
    const page = await world.openPage();

    // No startup pull: no request, no landing write, storage exactly as seeded.
    expect(S.requestOps(world.cloud).filter(Boolean)).toEqual([]);
    expect(startpageWrites(world)).toEqual([]);
    expect(world.storage.dump()).toEqual(before);
    expect(world.storage.dump().startpage_items).toEqual(S.LOCAL_ITEMS);
    expect(world.storage.dump()._fb_cloud_update_time).toBe(S.STALE_UPDATE_TIME);
    expect(page.run('LithiumStore.status().readOnly')).toBe(true);
    expect(S.gridNames(page)).toEqual([]);

    // A manual pull is refused too: nothing is requested or landed.
    // 阶段 3a Task 2 起按规格 §4.5 / D8 改变：认证只来自 lithium_auth，读失败的加载没有读到它，页面显示为
    // 未登录（直到 store 恢复后重读），拉取因此先以 not-signed-in 被拒（之前读旧认证键，以 storage-read-only 被拒）。
    expect(page.run('fbIsSignedIn()')).toBe(false);
    page.run("_runPullTask({ mode: 'forced', trigger: 'manual-pull' }).then((r) => { globalThis.__pull = r; })");
    await world.clock.advance(100);
    expect(page.run('globalThis.__pull')).toEqual({ applied: false, outcome: 'not-signed-in' });
    expect(S.requestOps(world.cloud).filter(Boolean)).toEqual([]);
    expect(world.storage.dump()).toEqual(before);

    // Later edits write nothing and upload nothing.
    page.run('setMainGridColumns(10, true)');
    await world.clock.advance(S.DEBOUNCE_MS + 100);
    expect(world.storage.dump().startpage_grid_columns).toBe(8);
    expect(S.requestsOf(world.cloud, 'PATCH')).toHaveLength(0);
    expect(world.cloud.getDoc(S.UID).updateTime).toBe(doc.updateTime);
    expect(world.cloud.getDoc(S.UID).fields.grid_columns).toBe(8);
    expect(page.errors).toEqual([]);
    expect(world.storage.listenerErrors).toEqual([]);
  });
});
