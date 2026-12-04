import { describe, it, expect, afterEach, vi } from 'vitest';
import * as S from './characterization/support.js';
import { readNewtabScripts } from './helpers/world.js';
import { seedStoreRecords } from './helpers/seedStoreRecords.js';

// World-based tests boot whole pages; under a loaded machine the 5 s default flakes.
vi.setConfig({ testTimeout: 30000 });

// Stage 1 Task 4: app.js reads and writes through LithiumStore (spec §9 stage 1, §10.4, D11; overview
// P10, user ruling Q14). Every test opens the full newtab page in a multi-page world, so app.js runs
// against the real store.js, store-normalize.js and the shared chrome.storage double.
// Stage 2 Task 11: the data is seeded as a lithium_data record (seedStoreRecords) and read back from
// it; a read failure is a failed read of lithium_data; writes are commits under the data lock, awaited
// with runSettled (the lock round trip runs on the world clock).

const localWrites = (world) => world.storage.writes.filter((w) => w.area === 'local' && w.op !== 'get');
// firebase.js initializes its own `_fb_*` bookkeeping keys on every page; these tests watch the data keys.
const keysWritten = (world) => localWrites(world).flatMap((w) => w.keys)
  .filter((k) => k.startsWith('startpage_') || k.startsWith('lithium_'));
// Writes that touch data keys (firebase.js's own `_fb_*` writes are not the subject here).
const dataWrites = (world) => localWrites(world).filter((w) => w.keys.some((k) => k.startsWith('startpage_') || k.startsWith('lithium_')));
const toastOf = (page) => page.document.getElementById('app-toast');
const clockNames = (page) => [...page.document.querySelectorAll('#clocks-wrap .tz-label')].map((el) => el.textContent);

const FOLDER = {
  id: 'f1', type: 'folder', name: 'Folder', size: '1x1',
  children: [
    { id: 'k1', type: 'link', name: 'Kid1', url: 'https://kid1.example/', size: '1x1' },
    { id: 'k2', type: 'link', name: 'Kid2', url: 'https://kid2.example/', size: '1x1' },
  ],
};

const stored = (world) => S.storedFields(world.storage.dump());
const fieldsOf = (items, extra = {}) => ({ ...S.docFields(items), ...extra });

// `fields`: overrides of the synced fields; `extra`: other storage keys (prefs).
function seededWorld(fields = {}, extra = {}) {
  const world = S.newWorld();
  world.storage.seed({ ...seedStoreRecords(fieldsOf([...S.LOCAL_ITEMS, FOLDER], fields)), ...extra });
  return world;
}

// lithium_data stays unreadable: a read-failed page retries its load on every local storage event
// (stage 2 Task 9, spec §17 row 7), so a single injected failure would be recovered from at once.
function readFailedWorld(extra = {}) {
  const world = S.newWorld();
  world.storage.seed({ ...seedStoreRecords(fieldsOf(S.LOCAL_ITEMS)), ...extra });
  for (let i = 0; i < 50; i += 1) {
    world.storage.failNext('get', new Error('storage read failed'), { keys: ['lithium_data'] });
  }
  return world;
}

describe('app.js on LithiumStore', () => {
  afterEach(() => S.assertWorldsClean());

  // §9 stage 1 / §4.3 read-failed: the page shows nothing instead of defaults and says so, persistently.
  it('read failure renders no default shortcuts and shows the read-failed notice', async () => {
    const world = readFailedWorld();
    const page = await world.openPage();

    expect(page.run('LithiumStore.status().load')).toBe('read-failed');
    expect(S.gridNames(page)).toEqual([]);
    expect(page.run('items')).toEqual([]);
    expect(page.run('clocks')).toEqual([]);

    const hint = page.document.getElementById('store-read-failed-hint');
    expect(hint.classList.contains('hidden')).toBe(false);
    expect(hint.textContent).toBe(page.run("t('store.notice.readFailed')"));
    expect(hint.textContent).not.toBe('');
    // Persistent notice, not a toast (a toast fades away).
    expect(toastOf(page).textContent).toBe('');
    await world.clock.advance(10_000);
    expect(hint.classList.contains('hidden')).toBe(false);

    expect(keysWritten(world)).toEqual([]);
    expect(stored(world).items).toEqual(S.LOCAL_ITEMS);
  });

  it('a healthy load shows no read-failed notice', async () => {
    const world = seededWorld();
    const page = await world.openPage();
    expect(page.document.getElementById('store-read-failed-hint').classList.contains('hidden')).toBe(true);
  });

  it('edits on a read-only page write nothing and toast once', async () => {
    const world = readFailedWorld();
    const page = await world.openPage();
    const message = page.run("t('toast.syncStorageReadOnly')");
    expect(message).toBeTruthy();

    page.run('setMainGridColumns(10, true)');
    await world.clock.advance(100);
    expect(toastOf(page).textContent).toBe(message);
    expect(toastOf(page).classList.contains('hidden')).toBe(false);
    page.run('runCommit(LithiumMutations.addItem({ id: "n1", type: "link", name: "New", url: "https://n.example/", size: "1x1" }))');
    await world.clock.advance(S.DEBOUNCE_MS * 3);

    expect(keysWritten(world)).toEqual([]);
    expect(stored(world).grid_columns).toBe(8);
    // No new record, so nothing to sync.
    expect(S.requestsOf(world.cloud, 'PATCH')).toHaveLength(0);

    // Faded; the toast is shown once per page, a second blocked edit stays silent.
    expect(toastOf(page).classList.contains('hidden')).toBe(true);
    page.run('setMainGridColumns(11, true)');
    await world.clock.advance(100);
    expect(toastOf(page).classList.contains('hidden')).toBe(true);
    expect(toastOf(page).textContent).toBe('');
    expect(keysWritten(world)).toEqual([]);
  });

  it('a failed write shows the write-failed toast and leaves the record as it was', async () => {
    const world = seededWorld();
    const page = await world.openPage();
    const cidBefore = world.storage.dump().lithium_data.cid;
    world.storage.failNext('set', new Error('quota'), { keys: ['lithium_data'] });
    await S.runSettled(world, page, 'runCommit(LithiumMutations.addItem({ id: "n1", type: "link", name: "New", url: "https://n.example/", size: "1x1" }))');
    await world.clock.advance(100);

    expect(toastOf(page).textContent).toBe(page.run("t('store.toast.writeFailed')"));
    expect(toastOf(page).textContent).not.toBe('');
    expect(world.storage.dump().lithium_data.cid).toBe(cidBefore);
    // The page went back to what the store holds (D9): the unsaved item is gone.
    expect(page.run('items.some((i) => i.id === "n1")')).toBe(false);
    expect(S.gridNames(page)).not.toContain('New');
  });

  // Review I4: the snapshot is deeply frozen; the mirror the page maps from it stays a plain copy, and
  // the item edits (by id since stage 2 Task 12) land over it.
  it('rename, add and delete work on globals mapped from a frozen snapshot', async () => {
    const world = seededWorld();
    const page = await world.openPage();

    expect(page.run('Object.isFrozen(items) || Object.isFrozen(items[items.length - 1])')).toBe(false);
    expect(page.run('Object.isFrozen(items.find((i) => i.id === "f1").children)')).toBe(false);

    // Rename, add to the folder, delete from the folder, add and delete at top level.
    for (const code of [
      "setItemFields('f1', { name: 'Renamed' })",
      "addItem({ id: 'k3', type: 'link', name: 'Kid3', url: 'https://kid3.example/', size: '1x1' }, { parentId: 'f1' })",
      "removeItemById('k1')",
      "addItem({ id: 'n1', type: 'link', name: 'New', url: 'https://n.example/', size: '1x1' })",
      "removeItemById('l1')",
    ]) await S.runSettled(world, page, `runCommit(LithiumMutations.${code})`);

    const items = stored(world).items;
    expect(items.map((i) => i.id)).toEqual(['f1', 'n1']);
    expect(items[0].name).toBe('Renamed');
    expect(items[0].children.map((c) => c.id)).toEqual(['k2', 'k3']);
    // The mirror was re-assigned from the new (frozen) snapshot and is still editable.
    expect(page.run('Object.isFrozen(items) || Object.isFrozen(items[0].children)')).toBe(false);
  });

  it('rename, add and delete through the page UI persist', async () => {
    const world = seededWorld();
    const page = await world.openPage();

    page.run("showEditModal(findItem(items, 'l1'))");
    page.document.getElementById('edit-name').value = 'LocalRenamed';
    page.document.getElementById('edit-form').dispatchEvent(new page.document.defaultView.Event('submit', { cancelable: true }));
    await world.clock.advance(200);
    page.run("openDeleteConfirm('k1'); confirmDelete()");
    await world.clock.advance(200);

    const items = stored(world).items;
    expect(items.find((i) => i.id === 'l1').name).toBe('LocalRenamed');
    expect(items.find((i) => i.id === 'f1').children.map((c) => c.id)).toEqual(['k2']);
  });

  // Q14: an empty stored list shows the default clock but never writes it back.
  it('empty stored clocks display the default clock without writing it back', async () => {
    const world = seededWorld({ clocks: [] });
    const page = await world.openPage();

    expect(page.run('clocks')).toEqual([]);
    expect(page.document.querySelectorAll('#clocks-wrap .clock-container')).toHaveLength(1);
    expect(clockNames(page)[0]).toContain(page.run("t('city.beijing')"));
    await world.clock.advance(S.DEBOUNCE_MS * 3);
    expect(keysWritten(world)).toEqual([]);
    expect(stored(world).clocks).toEqual([]);
  });

  it('clock panel opened over an empty clock list starts from the default clock and saves only on submit', async () => {
    const world = seededWorld({ clocks: [] });
    const page = await world.openPage();

    page.run('showClockSettings()');
    expect(page.run('tempClocks.map((c) => c.tz)')).toEqual(['Asia/Shanghai']);
    expect(page.document.querySelectorAll('#clock-list .clock-entry')).toHaveLength(1);
    // Opening and closing writes nothing and leaves the stored list empty.
    page.run('hideClockSettings()');
    expect(keysWritten(world)).toEqual([]);
    expect(page.run('clocks')).toEqual([]);

    page.run('showClockSettings()');
    page.document.getElementById('clock-settings-form').dispatchEvent(new page.document.defaultView.Event('submit', { cancelable: true }));
    await world.clock.advance(200);
    const clocks = stored(world).clocks;
    expect(clocks).toHaveLength(1);
    expect(clocks[0]).toMatchObject({ tz: 'Asia/Shanghai', key: 'beijing' });
  });

  it('adding and selecting an engine commit through LithiumStore, one lithium_data write each', async () => {
    const world = seededWorld();
    const page = await world.openPage();
    const before = dataWrites(world).length;

    await S.runSettled(world, page, "runCommit(LithiumMutations.addEngine({ id: 'e1', name: 'E1', url: 'https://e1.example/?q=%s' }))");
    await S.runSettled(world, page, "selectEngine('e1')");

    const fresh = dataWrites(world).slice(before);
    expect(fresh).toHaveLength(2);
    expect(fresh.every((w) => w.file === 'store.js' && w.keys.includes('lithium_data'))).toBe(true);
    expect(stored(world)).toMatchObject({
      engines: [{ id: 'e1', name: 'E1', url: 'https://e1.example/?q=%s' }],
      selected_engine: 'e1',
    });
    expect(page.document.getElementById('engine-name').textContent).toBe('E1');
  });

  // Stage 2 Task 13: the commit is a new record cid, which is what makes the state dirty.
  it('grid columns are saved through the store as a new, unsynced record', async () => {
    const world = S.newWorld();
    world.storage.seed(seedStoreRecords(fieldsOf([...S.LOCAL_ITEMS, FOLDER]), { syncedCid: true }));
    const page = await world.openPage();
    expect(page.run('_isDirty()')).toBe(false);
    const cidBefore = world.storage.dump().lithium_data.cid;
    await S.runSettled(world, page, 'setMainGridColumns(10, true)');
    expect(stored(world).grid_columns).toBe(10);
    expect(page.run('mainGridColumns')).toBe(10);
    expect(world.storage.dump().lithium_data.cid).not.toBe(cidBefore);
    expect(page.run('_isDirty()')).toBe(true);
    expect(dataWrites(world).every((w) => w.file === 'store.js')).toBe(true);
  });

  it('wallpaper and its effects are read and written through the store prefs', async () => {
    const world = seededWorld({}, {
      startpage_wallpaper: 'data:image/png;base64,AAAA', startpage_wallpaper_blur: 7, startpage_wallpaper_dim: 200,
    });
    const page = await world.openPage();
    expect(page.run('wallpaper')).toBe('data:image/png;base64,AAAA');
    expect(page.run('wallpaperBlur')).toBe(7);
    expect(page.run('wallpaperDim')).toBe(80);

    // One slider at a time, as the UI does (each release commits its own key).
    page.run('wallpaperBlur = 3');
    await S.runSettled(world, page, "saveWallpaperEffect('blur')");
    page.run('wallpaperDim = 20');
    await S.runSettled(world, page, "saveWallpaperEffect('dim')");
    await S.runSettled(world, page, 'removeWallpaperAction()');
    expect(world.storage.dump()).toMatchObject({ startpage_wallpaper_blur: 3, startpage_wallpaper_dim: 20 });
    expect(world.storage.dump().startpage_wallpaper).toBeUndefined();
    expect(dataWrites(world).every((w) => w.file === 'store.js')).toBe(true);
  });

  // Review M1: a failed prefs write must not leave the UI claiming the wallpaper is gone.
  it('a failed wallpaper removal toasts write-failed and keeps the wallpaper applied', async () => {
    const world = seededWorld({}, { startpage_wallpaper: 'data:image/png;base64,AAAA' });
    const page = await world.openPage();
    expect(page.run('wallpaper')).toBe('data:image/png;base64,AAAA');
    world.storage.failNext('remove', new Error('quota'));

    await S.runSettled(world, page, 'removeWallpaperAction()');
    await world.clock.advance(100);

    expect(page.run('wallpaper')).toBe('data:image/png;base64,AAAA');
    expect(world.storage.dump().startpage_wallpaper).toBe('data:image/png;base64,AAAA');
    expect(page.document.getElementById('wallpaper-bg').style.backgroundImage).toContain('AAAA');
    expect(toastOf(page).textContent).toBe(page.run("t('store.toast.writeFailed')"));
    expect(toastOf(page).textContent).not.toBe('');
  });

  it('wallpaper preferences still load when the data read failed', async () => {
    const world = readFailedWorld({ startpage_wallpaper_blur: 5 });
    const page = await world.openPage();
    expect(page.run('LithiumStore.status().load')).toBe('read-failed');
    expect(page.run('wallpaperBlur')).toBe(5);
  });

  // Task 3's prompt becomes reachable now that loadAll() calls LithiumStore.load().
  it('a lossy stored dataset opens the quarantine prompt on a real page', async () => {
    const world = S.newWorld();
    world.storage.seed({
      ...S.localKeys([...S.LOCAL_ITEMS, { id: 'x', type: 'mystery', name: 'Future' }]),
    });
    const page = await world.openPage();

    expect(page.document.getElementById('store-quarantine-overlay').classList.contains('hidden')).toBe(false);
    expect(page.document.getElementById('store-quarantine-hint').classList.contains('hidden')).toBe(false);
    // The unknown entry was dropped from the view; the backup holds the original.
    expect(S.gridNames(page)).toEqual(['LocalAlpha']);
    const backups = Object.keys(world.storage.dump()).filter((k) => k.startsWith('lithium_backup_'));
    expect(backups).toHaveLength(1);
  });

  it('a lossy stored dataset is never re-persisted by a later app.js save', async () => {
    const world = S.newWorld();
    world.storage.seed({
      ...S.localKeys([...S.LOCAL_ITEMS, { id: 'x', type: 'mystery', name: 'Future' }]),
    });
    const page = await world.openPage();
    const backupKey = Object.keys(world.storage.dump()).find((k) => k.startsWith('lithium_backup_'));
    const backup = world.storage.dump()[backupKey];
    expect(backup.startpage_items.some((i) => i.id === 'x')).toBe(true);

    await S.runSettled(world, page, 'setMainGridColumns(10, true)');
    expect(world.storage.dump()[backupKey]).toEqual(backup);
  });
});

// Review I1: an unexpected throw while loading fails closed on a real page: read-failed, nothing is
// written, no startup pull, edits store nothing and the read-failed notice is shown.
describe('load fails closed on a real page (review I1)', () => {
  afterEach(() => S.assertWorldsClean());

  const withFixture = (after, fixture) => {
    const list = readNewtabScripts();
    list.splice(list.indexOf(after) + 1, 0, fixture);
    return list;
  };

  async function openSignedIn(scripts) {
    const world = S.newWorld();
    // An older baseline and a clean local state: a writable page's startup pull would GET and land.
    world.cloud.setDoc(S.UID, S.docFields(S.CLOUD_ITEMS));
    world.storage.seed({ ...S.signedInSeed({ baselineTime: S.STALE_UPDATE_TIME }), ...seedStoreRecords(fieldsOf(S.LOCAL_ITEMS), { baseline: S.STALE_UPDATE_TIME, baseUid: S.UID }) });
    const page = await world.openPage({ scripts });
    return { world, page };
  }

  // reason: 'read-failed' when the store failed itself, 'page-failed' when the page called
  // failClosed() (spec §17 row 28).
  async function expectFailedClosed(world, page, reason) {
    expect(page.run('LithiumStore.status()')).toEqual({
      load: 'read-failed', readOnly: true, readOnlyReason: reason, quarantined: false, pendingInit: null, canWrite: false,
    });
    expect(S.requestOps(world.cloud).filter(Boolean)).toEqual([]);
    expect(page.run('items')).toEqual([]);
    expect(S.gridNames(page)).toEqual([]);
    expect(page.document.getElementById('store-read-failed-hint').classList.contains('hidden')).toBe(false);
    expect(keysWritten(world)).toEqual([]);

    page.run('setMainGridColumns(10, true)');
    page.run('runCommit(LithiumMutations.addItem({ id: "n1", type: "link", name: "New", url: "https://n.example/", size: "1x1" }))');
    await world.clock.advance(S.DEBOUNCE_MS * 3);
    expect(keysWritten(world)).toEqual([]);
    expect(stored(world).items).toEqual(S.LOCAL_ITEMS);
    expect(S.requestOps(world.cloud).filter(Boolean)).toEqual([]);
  }

  it('a throwing normalize during load: read-failed, zero writes, no pull, edits write nothing', async () => {
    const { world, page } = await openSignedIn(withFixture('store-normalize.js', 'test/fixtures/normalize-throws.js'));
    await expectFailedClosed(world, page, 'read-failed');
  });

  it('a throwing snapshot mapping in loadAll: the page fails the store closed, no pull, edits write nothing', async () => {
    const { world, page } = await openSignedIn(withFixture('app.js', 'test/fixtures/deepclone-throws.js'));
    await expectFailedClosed(world, page, 'page-failed');
    expect(page.consoleLog.some((l) => l.includes('Failed to load data'))).toBe(true);
  });
});
