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

  // 阶段 1 起：不再显示默认数据，按 §4.3 read-failed；只读页不写入、不同步（D11），提示文案与触发点随之改变
  it('load failure keeps defaults in memory and blocks writes', async () => {
    const world = S.newWorld();
    const doc = world.cloud.setDoc(S.UID, S.docFields(S.CLOUD_ITEMS));
    // Signed in with a baseline equal to the cloud: the startup pull takes the fast path, so nothing
    // lands and the firewall stays up.
    const seed = S.signedInSeed({ baselineTime: doc.updateTime });
    world.storage.seed(seed);
    world.storage.failNext('get', new Error('storage read failed'), { keys: ['startpage_items'] });
    const page = await world.openPage();
    // The fast path: token + GET only, so nothing landed and the firewall was not lifted.
    expect(S.requestOps(world.cloud).filter(Boolean)).toEqual(['token', 'GET']);

    // The page shows the defaults it fell back to, not the stored items.
    const defaults = page.run('getDefaultData().map((i) => i.name)');
    expect(defaults.length).toBeGreaterThan(0);
    expect(S.gridNames(page)).toEqual(defaults);
    expect(page.run('isStorageLoadFailed()')).toBe(true);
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
    expect(world.storage.listenerErrors).toEqual([]);
  });

  // 阶段 1 起删除：只读页不落地（§9 阶段 1、D11），防线只能靠重载页面解除
  it('successful cloud landing lifts the firewall', async () => {
    const world = S.newWorld();
    const doc = world.cloud.setDoc(S.UID, S.docFields(S.CLOUD_ITEMS));
    // Older baseline and a clean local state: the startup pull lands the cloud document.
    world.storage.seed(S.signedInSeed({ baselineTime: S.STALE_UPDATE_TIME }));
    world.storage.failNext('get', new Error('storage read failed'), { keys: ['startpage_items'] });
    const page = await world.openPage();

    expect(S.requestOps(world.cloud).filter(Boolean)).toEqual(['token', 'GET']);
    expect(page.run('isStorageLoadFailed()')).toBe(false);
    const stored = world.storage.dump();
    expect(stored.startpage_items).toEqual(S.CLOUD_ITEMS);
    expect(stored._fb_cloud_update_time).toBe(doc.updateTime);
    expect(S.gridNames(page)).toEqual(['CloudBeta', 'CloudGamma']);

    // Later edits persist and upload again.
    page.run('setMainGridColumns(10, true)');
    await world.clock.advance(S.DEBOUNCE_MS + 100);
    expect(world.storage.dump().startpage_grid_columns).toBe(10);
    const patches = S.requestsOf(world.cloud, 'PATCH');
    expect(patches).toHaveLength(1);
    expect(world.cloud.getDoc(S.UID).fields.grid_columns).toBe(10);
    expect(toastOf(page).textContent).toBe('');
    expect(page.errors).toEqual([]);
    expect(world.storage.listenerErrors).toEqual([]);
  });
});
