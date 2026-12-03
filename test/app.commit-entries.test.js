import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as S from './characterization/support.js';
import { seedStoreRecords } from './helpers/seedStoreRecords.js';
import { loadAppModule } from './helpers/loadAppModule.js';
import { installAppDomFixture } from './helpers/appDomFixture.js';
import { createMockChromeStorage } from './helpers/mockChromeStorage.js';
import { createInProcessLockClient } from './helpers/inProcessLockClient.js';

// Stage 2 Task 11 (11a): the switch to lithium_data. The non-item write entries commit through
// LithiumMutations, the page is a mirror of the store snapshot re-rendered from its events (D9), and
// a cloud landing goes through LithiumStore.replace (D10, review I2). Multi-page cases run in the
// stage-0 world (real newtab scripts, real lock broker, shared storage double).

const stored = (world) => S.storedFields(world.storage.dump());
const CLOCK_A = { id: 'ca', tz: 'Asia/Shanghai', key: 'beijing' };
const CLOCK_B = { id: 'cb', tz: 'Asia/Tokyo', key: 'tokyo' };
const ENGINE_X = { id: 'x', name: 'X', url: 'https://x.example/?q=%s' };

// Starts every `code` on its page at once and advances the world clock until all have settled.
async function runConcurrently(world, runs, { stepMs = 10, maxMs = 20000 } = {}) {
  const results = runs.map(() => ({ done: false }));
  runs.forEach(([page, code], i) => {
    Promise.resolve(page.run(code)).then(
      (value) => { results[i] = { done: true, value }; },
      (error) => { results[i] = { done: true, error }; },
    );
  });
  for (let waited = 0; results.some((r) => !r.done) && waited < maxMs; waited += stepMs) await world.clock.advance(stepMs);
  const stuck = results.findIndex((r) => !r.done);
  if (stuck >= 0) throw new Error(`runConcurrently: ${runs[stuck][1]} did not settle`);
  for (const r of results) if (r.error) throw r.error;
  return results.map((r) => r.value);
}

async function twoPages(fields = {}, extra = {}) {
  const world = S.newWorld();
  world.storage.seed({ ...seedStoreRecords({ ...S.docFields(S.LOCAL_ITEMS), ...fields }), ...extra });
  const a = await world.openPage();
  const b = await world.openPage();
  return { world, a, b };
}

describe('non-item write entries keep another page\'s concurrent change (spec §4.7)', () => {
  afterEach(() => S.assertWorldsClean());

  it('select/add/delete engine on page A keeps page B\'s concurrent clock change', async () => {
    const { world, a, b } = await twoPages({ engines: [ENGINE_X], clocks: [CLOCK_A] });

    await runConcurrently(world, [[a, "selectEngine('x')"], [b, `runCommit(LithiumMutations.setWholeField('clocks', [${JSON.stringify(CLOCK_B)}]))`]]);
    expect(stored(world)).toMatchObject({ selected_engine: 'x', clocks: [CLOCK_B] });

    await runConcurrently(world, [
      [a, "runCommit(LithiumMutations.addEngine({ id: 'y', name: 'Y', url: 'https://y.example/?q=%s' }))"],
      [b, `runCommit(LithiumMutations.setWholeField('clocks', [${JSON.stringify(CLOCK_A)}]))`],
    ]);
    expect(stored(world).engines.map((e) => e.id)).toEqual(['x', 'y']);
    expect(stored(world).clocks).toEqual([CLOCK_A]);

    await runConcurrently(world, [[a, "deleteEngine('x')"], [b, `runCommit(LithiumMutations.setWholeField('clocks', [${JSON.stringify(CLOCK_B)}]))`]]);
    expect(stored(world)).toMatchObject({ selected_engine: 'google', clocks: [CLOCK_B] });
    expect(stored(world).engines.map((e) => e.id)).toEqual(['y']);

    // Both pages show what the store holds.
    await world.clock.advance(100);
    for (const page of [a, b]) {
      expect(page.run('clocks')).toEqual([CLOCK_B]);
      expect(page.run('customEngines.map((e) => e.id)')).toEqual(['y']);
      expect(page.run('selectedEngineId')).toBe('google');
    }
  });

  it('clock settings submitted on page A keep page B\'s concurrent engine change', async () => {
    const { world, a, b } = await twoPages({ clocks: [CLOCK_A] });
    a.run('showClockSettings()');
    a.document.getElementById('clock-list').innerHTML = '<select class="clock-tz-select"><option value="Asia/Tokyo" data-key="tokyo" selected></option></select>';

    await runConcurrently(world, [
      [a, 'saveClockSettings()'],
      [b, `runCommit(LithiumMutations.addEngine(${JSON.stringify(ENGINE_X)}))`],
    ]);

    expect(stored(world).clocks).toEqual([{ id: expect.any(String), tz: 'Asia/Tokyo', key: 'tokyo' }]);
    expect(stored(world).engines).toEqual([ENGINE_X]);
  });

  it('grid columns committed on page A keep page B\'s concurrent engine selection', async () => {
    const { world, a, b } = await twoPages();

    await runConcurrently(world, [[a, 'setMainGridColumns(10, true)'], [b, "selectEngine('bing')"]]);

    expect(stored(world)).toMatchObject({ grid_columns: 10, selected_engine: 'bing' });
    await world.clock.advance(100);
    expect(b.run('mainGridColumns')).toBe(10);
    expect(a.run('selectedEngineId')).toBe('bing');
  });

  it('wallpaper effects saved on page A keep page B\'s concurrent grid change', async () => {
    const { world, a, b } = await twoPages();
    a.run('wallpaperBlur = 4');

    await runConcurrently(world, [[a, 'saveWallpaperEffects()'], [b, 'setMainGridColumns(11, true)']]);

    expect(world.storage.dump().startpage_wallpaper_blur).toBe(4);
    expect(stored(world).grid_columns).toBe(11);
  });
});

describe('the page follows the store (D9)', () => {
  afterEach(() => S.assertWorldsClean());

  it('remote change re-renders without a reload', async () => {
    const { world, a, b } = await twoPages();
    const newItem = { id: 'n1', type: 'link', name: 'RemoteNew', url: 'https://n.example/', size: '1x1' };

    await S.runSettled(world, a, `runCommit(LithiumMutations.setWholeField('items', [...items, ${JSON.stringify(newItem)}]))`);
    await S.runSettled(world, a, "runCommit(LithiumMutations.addEngine({ id: 'e1', name: 'EngineOne', url: 'https://e.example/?q=%s' }))");
    await S.runSettled(world, a, "selectEngine('e1')");
    await S.runSettled(world, a, 'setMainGridColumns(10, true)');
    await world.clock.advance(100);

    expect(S.gridNames(b)).toContain('RemoteNew');
    expect(b.run('mainGridColumns')).toBe(10);
    expect(b.document.getElementById('engine-name').textContent).toBe('EngineOne');
    expect(b.document.documentElement.style.getPropertyValue('--rt-main-grid-max-width')).toBe('944px');
  });

  it('wallpaper changed on page A is applied on page B without a reload', async () => {
    const { world, a, b } = await twoPages();
    a.run("wallpaper = 'data:image/png;base64,BBBB'");
    await S.runSettled(world, a, 'saveWallpaper()');
    a.run('wallpaperDim = 30');
    await S.runSettled(world, a, 'saveWallpaperEffects()');
    await world.clock.advance(100);

    expect(b.run('wallpaper')).toBe('data:image/png;base64,BBBB');
    expect(b.run('wallpaperDim')).toBe(30);
    expect(b.document.getElementById('wallpaper-bg').style.backgroundImage).toContain('BBBB');
  });

  it('edits on globals mapped from a frozen snapshot take effect', async () => {
    const { world, a, b } = await twoPages();
    // A remote data event re-assigns the mirror from a new (deep-frozen) snapshot.
    await S.runSettled(world, b, 'setMainGridColumns(9, true)');
    await world.clock.advance(100);
    expect(a.run('Object.isFrozen(items) || Object.isFrozen(items[0]) || Object.isFrozen(customEngines) || Object.isFrozen(clocks)')).toBe(false);

    a.run("findItem(items, 'l1').name = 'EditedInPlace'");
    await S.runSettled(world, a, 'saveItems()');

    expect(stored(world).items.find((i) => i.id === 'l1').name).toBe('EditedInPlace');
    expect(stored(world).grid_columns).toBe(9);
  });

  it('applySnapshot throwing on a data event fails closed', async () => {
    const { world, a, b } = await twoPages();
    a.run("globalThis.deepClone = () => { throw new Error('deepClone bug (test)'); }");

    await S.runSettled(world, b, 'setMainGridColumns(10, true)');
    await world.clock.advance(100);

    expect(a.run('LithiumStore.status()')).toMatchObject({ readOnly: true, readOnlyReason: 'page-failed', canWrite: false });
    expect(a.run('items')).toEqual([]);
    expect(S.gridNames(a)).toEqual([]);
    expect(a.document.getElementById('store-read-failed-hint').classList.contains('hidden')).toBe(false);
    expect(a.consoleLog.some((l) => l.includes('Failed to apply the stored data'))).toBe(true);

    // The item entries of the failed page write nothing and queue no sync work.
    const before = JSON.stringify(world.storage.dump());
    await S.runSettled(world, a, "items.push({ id: 'z', type: 'link', name: 'Z', url: 'https://z.example/', size: '1x1' }); saveItems()");
    await world.clock.advance(S.DEBOUNCE_MS * 3);
    expect(JSON.stringify(world.storage.dump())).toBe(before);
    expect(S.requestOps(world.cloud).filter(Boolean)).toEqual([]);
  });
});

describe('cloud landing through replace (D10, review I2)', () => {
  afterEach(() => S.assertWorldsClean());

  // A signed-in device whose stored baseline is the cloud's current version (the startup pull takes the
  // fast path), with a clean lithium_data record (its syncedCid is its own cid).
  async function syncedWorld({ pages = 1 } = {}) {
    const world = S.newWorld();
    const doc = world.cloud.setDoc(S.UID, S.docFields(S.LOCAL_ITEMS));
    world.storage.seed({
      ...S.signedInSeed({ baselineTime: doc.updateTime }),
      ...seedStoreRecords(S.docFields(S.LOCAL_ITEMS), { syncedCid: true }),
    });
    const opened = [];
    for (let i = 0; i < pages; i += 1) opened.push(await world.openPage());
    await world.clock.advance(S.DEBOUNCE_MS * 3);
    return { world, pages: opened };
  }

  it('cloud landing goes through replace and the page renders from the event', async () => {
    const { world, pages: [page] } = await syncedWorld();
    world.cloud.setDoc(S.UID, S.docFields(S.CLOUD_ITEMS));
    const before = world.storage.writes.length;

    expect(await S.runSettled(world, page, "syncFromCloud({ mode: 'forced' })")).toBe(true);

    const landing = world.storage.writes.slice(before).filter((w) => w.area === 'local' && w.keys.includes('lithium_data'));
    expect(landing).toHaveLength(1);
    expect(landing[0].file).toBe('store.js');
    expect(landing[0].keys).toEqual(expect.arrayContaining(['lithium_data', '_fb_cloud_update_time', 'lithium_sync_transit']));
    expect(world.storage.writes.slice(before).some((w) => w.keys.some((k) => k.startsWith('startpage_')))).toBe(false);
    expect(stored(world).items).toEqual(S.CLOUD_ITEMS);
    expect(S.gridNames(page)).toEqual(['CloudBeta', 'CloudGamma']);
    expect(page.run('items.map((i) => i.id)')).toEqual(['c1', 'c2']);
  });

  // Review I2 / Task 11a review I-1, ruling R-T11f: page A's own rev counters cannot see page B's
  // edit, but B's commit persists the rev pair (runCommit -> markSyncedDataChanged), which A re-reads
  // before judging the pull. B's edit is never landed over: the pull ends in a conflict.
  it('another page committing during the GET: its edit survives as a conflict, never landed over', async () => {
    const { world, pages: [a, b] } = await syncedWorld({ pages: 2 });
    world.cloud.setDoc(S.UID, S.docFields(S.CLOUD_ITEMS));
    const realFetch = a.window.fetch;
    let armed = true;
    a.window.fetch = (url, options) => {
      if (armed && url.includes('/documents/users/') && (!options || !options.method || options.method === 'GET')) {
        armed = false;
        const edit = b.run("findItem(items, 'l1').name = 'EditedOnB'; saveItems()");
        return Promise.resolve(edit).then(() => realFetch(url, options));
      }
      return realFetch(url, options);
    };

    const landed = await S.runSettled(world, a, "syncFromCloud({ mode: 'forced' })");

    expect(landed).toBe(false);
    expect(stored(world).items.find((i) => i.id === 'l1').name).toBe('EditedOnB');
    expect(a.run('fbGetSyncConflict()')).not.toBeNull();
    expect(a.consoleLog.some((l) => l.includes('Data fork'))).toBe(false);
  });

  // The common timing: A has already applied B's data event when it pulls.
  it('another page\'s edit already applied on this page is not landed over by its pull', async () => {
    const { world, pages: [a, b] } = await syncedWorld({ pages: 2 });
    await S.runSettled(world, b, "findItem(items, 'l1').name = 'EditedOnB'; saveItems()");
    await world.clock.advance(50);
    expect(a.run("findItem(items, 'l1').name")).toBe('EditedOnB');
    expect(a.run('_isDirty()')).toBe(false); // A's own counters never saw the edit
    world.cloud.setDoc(S.UID, S.docFields(S.CLOUD_ITEMS));

    const landed = await S.runSettled(world, a, "syncFromCloud({ mode: 'forced' })");

    expect(landed).toBe(false);
    expect(stored(world).items.find((i) => i.id === 'l1').name).toBe('EditedOnB');
    expect(a.run('fbGetSyncConflict()')).not.toBeNull();
  });

  // Remaining Task 13 window (R-T11f): B's commit has landed and A has heard of it, but B's rev pair
  // is not persisted yet when A reads storage; only the cid vs syncedCid rule closes it.
  it.todo('Task 13: an edit committed but not yet marked by its page is not landed over (cid vs syncedCid)');

  it('two pages landing the same cloud content at once raise no conflict', async () => {
    const { world, pages: [a, b] } = await syncedWorld({ pages: 2 });
    world.cloud.setDoc(S.UID, S.docFields(S.CLOUD_ITEMS));
    const hooks = [];
    for (const page of [a, b]) page.window.onSyncConflict = (info) => hooks.push([page.id, info]);

    await runConcurrently(world, [[a, "syncFromCloud({ mode: 'forced' })"], [b, "syncFromCloud({ mode: 'forced' })"]]);

    expect(hooks).toEqual([]);
    expect(a.run('fbGetSyncConflict()')).toBeNull();
    expect(b.run('fbGetSyncConflict()')).toBeNull();
    expect(stored(world).items).toEqual(S.CLOUD_ITEMS);
    expect(world.storage.writes.filter((w) => w.area === 'local' && w.keys.includes('lithium_data') && w.file === 'store.js')).toHaveLength(1);
    await world.clock.advance(100);
    expect(S.gridNames(a)).toEqual(['CloudBeta', 'CloudGamma']);
    expect(S.gridNames(b)).toEqual(['CloudBeta', 'CloudGamma']);
  });

  it('choose-cloud uses the cid captured at click time', async () => {
    const world = S.newWorld();
    world.cloud.setDoc(S.UID, S.docFields(S.CLOUD_ITEMS));
    // Dirty local state against a newer cloud: the startup pull raises a conflict.
    world.storage.seed({
      ...S.signedInSeed({ baselineTime: S.STALE_UPDATE_TIME, editRev: 2, syncedRev: 1 }),
      ...seedStoreRecords(S.docFields(S.LOCAL_ITEMS)),
    });
    const page = await world.openPage();
    await world.clock.advance(S.DEBOUNCE_MS * 3);
    expect(page.run('fbGetSyncConflict()')).not.toBeNull();

    // The user chooses the cloud, then edits while the choice's GET is in flight (before its landing).
    const realFetch = page.window.fetch;
    let armed = true;
    page.window.fetch = (url, options) => {
      if (armed && url.includes('/documents/users/') && (!options || !options.method || options.method === 'GET')) {
        armed = false;
        const edit = page.run("findItem(items, 'l1').name = 'EditedAfterClick'; saveItems()");
        return Promise.resolve(edit).then(() => realFetch(url, options));
      }
      return realFetch(url, options);
    };
    const resolved = await S.runSettled(world, page, "fbResolveSyncConflict('cloud')");

    expect(resolved).toMatchObject({ ok: false });
    expect(stored(world).items.find((i) => i.id === 'l1').name).toBe('EditedAfterClick');
    expect(page.run('fbGetSyncConflict()')).not.toBeNull();
  });
});

describe('write results on the page (ruling F22)', () => {
  beforeEach(() => {
    globalThis.t = (key) => key; // i18n stub: loadAppModule does not load i18n.js
  });

  afterEach(() => {
    document.body.innerHTML = '';
    delete globalThis.chrome;
    delete globalThis.t;
    vi.restoreAllMocks();
  });

  it('busy lock shows the busy toast and does not enter read-only', async () => {
    installAppDomFixture();
    const lockClient = createInProcessLockClient({ waitTimeout: 30 });
    const cs = createMockChromeStorage(seedStoreRecords({}));
    globalThis.chrome = { storage: { local: cs.storage.local } };
    const app = loadAppModule({ lockClient });
    await app.loadAll();
    const toastSpy = vi.spyOn(globalThis, 'showToast').mockImplementation(() => {});
    // Another holder keeps the data lock past this page's wait.
    const held = await lockClient.acquire('data', { holderId: 'other-page' });

    const result = await app.setMainGridColumns(10, true);

    expect(result.status).toBe('lock-timeout');
    expect(toastSpy).toHaveBeenCalledWith('store.toast.busy', 'error');
    expect(globalThis.LithiumStore.status()).toMatchObject({ readOnly: false, canWrite: true });
    held.release();
    expect((await app.setMainGridColumns(10, true)).status).toBe('ok');
  });

  it('read-failed hint is hidden during pendingInit and lock-unavailable', async () => {
    installAppDomFixture();
    const hint = () => document.getElementById('store-read-failed-hint');

    // lock-unavailable: a fresh install needs the lock to initialize, and the broker is gone.
    let lockClient = createInProcessLockClient();
    lockClient.setUnavailable(true);
    globalThis.chrome = { storage: { local: createMockChromeStorage({}).storage.local } };
    let app = loadAppModule({ lockClient });
    await app.loadAll();
    expect(globalThis.LithiumStore.status()).toMatchObject({ readOnlyReason: 'lock-unavailable' });
    app.syncReadFailedNotice();
    expect(hint().classList.contains('hidden')).toBe(true);

    // pendingInit: another holder keeps the lock past the load's wait (lock-timeout, D26).
    lockClient = createInProcessLockClient({ waitTimeout: 30 });
    const held = await lockClient.acquire('data', { holderId: 'other-page' });
    globalThis.chrome = { storage: { local: createMockChromeStorage({}).storage.local } };
    app = loadAppModule({ lockClient });
    await app.loadAll();
    expect(globalThis.LithiumStore.status()).toMatchObject({ load: 'initializing', pendingInit: 'fresh' });
    app.syncReadFailedNotice();
    expect(hint().classList.contains('hidden')).toBe(true);
    held.release();

    // read-failed and page-failed do show it.
    globalThis.LithiumStore.failClosed();
    app.syncReadFailedNotice();
    expect(hint().classList.contains('hidden')).toBe(false);
  });
});
