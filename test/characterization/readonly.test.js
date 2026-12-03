import { describe, it, expect, afterEach } from 'vitest';
import * as S from './support.js';

// Characterization of the read-only firewall as of stage 0 (spec §10.2): when loadAll() cannot read
// startpage_*, app.js keeps defaults in memory and blocks writes until a cloud landing replaces them.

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
    // Signed in with a baseline equal to the cloud: the startup pull takes the fast path, so nothing
    // lands and the page stays read-only.
    const seed = S.signedInSeed({ baselineTime: doc.updateTime });
    world.storage.seed(seed);
    world.storage.failNext('get', new Error('storage read failed'), { keys: ['startpage_items'] });
    const page = await world.openPage();
    // The fast path: token + GET only, so nothing landed.
    expect(S.requestOps(world.cloud).filter(Boolean)).toEqual(['token', 'GET']);

    // The page is empty (no defaults, no stored items) and says why, persistently (not a toast).
    expect(S.gridNames(page)).toEqual([]);
    expect(page.run("LithiumStore.status().load")).toBe('read-failed');
    expect(page.run('isStorageLoadFailed()')).toBe(true);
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
    expect(world.storage.dump()).toMatchObject({ startpage_grid_columns: 8, _fb_edit_rev: 0, _fb_synced_rev: 0 });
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

  // 阶段 1 起按规格 §9 阶段 1 / D11 改变：只读页不解除；阶段 1 Task 5 进一步改为只读页不拉取、不落地
  it('cloud landing does not lift read-only (stage 1, D11)', async () => {
    const world = S.newWorld();
    const doc = world.cloud.setDoc(S.UID, S.docFields(S.CLOUD_ITEMS));
    // Older baseline and a clean local state: the startup pull still lands the cloud document until Task 5.
    world.storage.seed(S.signedInSeed({ baselineTime: S.STALE_UPDATE_TIME }));
    world.storage.failNext('get', new Error('storage read failed'), { keys: ['startpage_items'] });
    const page = await world.openPage();

    expect(S.requestOps(world.cloud).filter(Boolean)).toEqual(['token', 'GET']);
    // The landing does not lift read-only: the hook and the store both still say so.
    expect(page.run('isStorageLoadFailed()')).toBe(true);
    expect(page.run('LithiumStore.status().readOnly')).toBe(true);
    const stored = world.storage.dump();
    expect(stored.startpage_items).toEqual(S.CLOUD_ITEMS);
    expect(stored._fb_cloud_update_time).toBe(doc.updateTime);
    expect(S.gridNames(page)).toEqual(['CloudBeta', 'CloudGamma']);

    // Later edits write nothing and upload nothing.
    page.run('setMainGridColumns(10, true)');
    await world.clock.advance(S.DEBOUNCE_MS + 100);
    expect(world.storage.dump().startpage_grid_columns).toBe(8);
    expect(S.requestsOf(world.cloud, 'PATCH')).toHaveLength(0);
    expect(world.cloud.getDoc(S.UID).fields.grid_columns).toBe(8);
    expect(page.errors).toEqual([]);
    expect(world.storage.listenerErrors).toEqual([]);
  });
});
