import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as S from './characterization/support.js';
import { seedStoreRecords } from './helpers/seedStoreRecords.js';
import { loadAppModule } from './helpers/loadAppModule.js';
import { installAppDomFixture } from './helpers/appDomFixture.js';
import { createMockChromeStorage } from './helpers/mockChromeStorage.js';
import { createInProcessLockClient } from './helpers/inProcessLockClient.js';

// World-based tests boot whole pages; under a loaded machine the 5 s default flakes.
vi.setConfig({ testTimeout: 30000 });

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

    await runConcurrently(world, [[a, "selectEngine('x')"], [b, `runCommit(LithiumMutations.setClocks(clocks, [${JSON.stringify(CLOCK_B)}]))`]]);
    expect(stored(world)).toMatchObject({ selected_engine: 'x', clocks: [CLOCK_B] });

    await runConcurrently(world, [
      [a, "runCommit(LithiumMutations.addEngine({ id: 'y', name: 'Y', url: 'https://y.example/?q=%s' }))"],
      [b, `runCommit(LithiumMutations.setClocks(clocks, [${JSON.stringify(CLOCK_A)}]))`],
    ]);
    expect(stored(world).engines.map((e) => e.id)).toEqual(['x', 'y']);
    expect(stored(world).clocks).toEqual([CLOCK_A]);

    await runConcurrently(world, [[a, "deleteEngine('x')"], [b, `runCommit(LithiumMutations.setClocks(clocks, [${JSON.stringify(CLOCK_B)}]))`]]);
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

    await runConcurrently(world, [[a, "saveWallpaperEffect('blur')"], [b, 'setMainGridColumns(11, true)']]);

    expect(world.storage.dump().startpage_wallpaper_blur).toBe(4);
    expect(stored(world).grid_columns).toBe(11);
  });
});

describe('the page follows the store (D9)', () => {
  afterEach(() => S.assertWorldsClean());

  it('remote change re-renders without a reload', async () => {
    const { world, a, b } = await twoPages();
    const newItem = { id: 'n1', type: 'link', name: 'RemoteNew', url: 'https://n.example/', size: '1x1' };

    await S.runSettled(world, a, `runCommit(LithiumMutations.addItem(${JSON.stringify(newItem)}))`);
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
    await S.runSettled(world, a, "saveWallpaperEffect('dim')");
    await world.clock.advance(100);

    expect(b.run('wallpaper')).toBe('data:image/png;base64,BBBB');
    expect(b.run('wallpaperDim')).toBe(30);
    expect(b.document.getElementById('wallpaper-bg').style.backgroundImage).toContain('BBBB');
  });

  it('edits after a remote data event take effect (the mirror is a copy of the frozen snapshot)', async () => {
    const { world, a, b } = await twoPages();
    // A remote data event re-assigns the mirror from a new (deep-frozen) snapshot.
    await S.runSettled(world, b, 'setMainGridColumns(9, true)');
    await world.clock.advance(100);
    expect(a.run('Object.isFrozen(items) || Object.isFrozen(items[0]) || Object.isFrozen(customEngines) || Object.isFrozen(clocks)')).toBe(false);

    await S.runSettled(world, a, "runCommit(LithiumMutations.setItemFields('l1', { name: 'EditedInPlace' }))");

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
    await S.runSettled(world, a, "runCommit(LithiumMutations.addItem({ id: 'z', type: 'link', name: 'Z', url: 'https://z.example/', size: '1x1' }))");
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
      ...seedStoreRecords(S.docFields(S.LOCAL_ITEMS), { syncedCid: true, baseline: doc.updateTime, baseUid: S.UID }),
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
    expect(landing[0].keys).toEqual(expect.arrayContaining(['lithium_data', 'lithium_sync']));
    expect(world.storage.writes.slice(before).some((w) => w.keys.some((k) => k.startsWith('startpage_')))).toBe(false);
    expect(stored(world).items).toEqual(S.CLOUD_ITEMS);
    expect(S.gridNames(page)).toEqual(['CloudBeta', 'CloudGamma']);
    expect(page.run('items.map((i) => i.id)')).toEqual(['c1', 'c2']);
  });

  // Review I2 / ruling R-T11g (stage 2 Task 13): B's commit is a record with a new cid, dirty against
  // the synced cid the moment it lands; A judges its pull on the record and the synced cid read fresh.
  // B's edit is never landed over: the pull ends in a conflict.
  it('another page committing during the GET: its edit survives as a conflict, never landed over', async () => {
    const { world, pages: [a, b] } = await syncedWorld({ pages: 2 });
    world.cloud.setDoc(S.UID, S.docFields(S.CLOUD_ITEMS));
    const realFetch = a.window.fetch;
    let armed = true;
    a.window.fetch = (url, options) => {
      if (armed && url.includes('/documents/users/') && (!options || !options.method || options.method === 'GET')) {
        armed = false;
        const edit = b.run("runCommit(LithiumMutations.setItemFields('l1', { name: 'EditedOnB' }))");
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
    await S.runSettled(world, b, "runCommit(LithiumMutations.setItemFields('l1', { name: 'EditedOnB' }))");
    await world.clock.advance(50);
    expect(a.run("findItem(items, 'l1').name")).toBe('EditedOnB');
    expect(a.run('_isDirty()')).toBe(true); // B's record is not the synced one (cid vs syncedCid)
    world.cloud.setDoc(S.UID, S.docFields(S.CLOUD_ITEMS));

    const landed = await S.runSettled(world, a, "syncFromCloud({ mode: 'forced' })");

    expect(landed).toBe(false);
    expect(stored(world).items.find((i) => i.id === 'l1').name).toBe('EditedOnB');
    expect(a.run('fbGetSyncConflict()')).not.toBeNull();
  });

  // Ruling R-T11g window (2): B's commit has landed, and nothing else of B's has run after it (no
  // marker of any kind was written: the store's commit alone, not runCommit). A pulls right away,
  // whether or not it has heard of the write: the record's cid alone makes it dirty.
  it('an edit committed but not yet marked by its page is not landed over (cid vs syncedCid)', async () => {
    const { world, pages: [a, b] } = await syncedWorld({ pages: 2 });
    world.cloud.setDoc(S.UID, S.docFields(S.CLOUD_ITEMS));
    const before = world.storage.dump();

    await S.runSettled(world, b, "LithiumStore.commit((d) => { d.items[0].name = 'EditedOnB'; })");
    const afterCommit = world.storage.dump();
    expect(afterCommit.lithium_data.cid).not.toBe(before.lithium_data.cid);
    expect(afterCommit.lithium_sync).toEqual(before.lithium_sync); // no marker written
    const landed = await S.runSettled(world, a, "syncFromCloud({ mode: 'forced' })");

    expect(landed).toBe(false);
    expect(stored(world).items.find((i) => i.id === 'l1').name).toBe('EditedOnB');
    expect(a.run('fbGetSyncConflict()')).not.toBeNull();
  });

  // Ruling R-T11g window (1): the old persisted rev pair was last-writer-wins across pages, so page C's
  // successful upload of an older snapshot wrote "clean" over page B's newer unsynced edit, and page
  // A then landed a cloud version over it. The synced cid names the uploaded record: B's record stays
  // dirty after C's upload, and A's pull compares it into a conflict.
  it('another page\'s upload of an older snapshot does not mark a newer edit synced', async () => {
    const { world, pages: [a, b, c] } = await syncedWorld({ pages: 3 });
    // C edits; while C's PATCH (built from that record) is in flight, B commits on top of it.
    await S.runSettled(world, c, "runCommit(LithiumMutations.setItemFields('l1', { name: 'EditedOnC' }))");
    const cidOfC = world.storage.dump().lithium_data.cid;
    const realFetch = c.window.fetch;
    let armed = true;
    c.window.fetch = (url, options) => {
      if (armed && options && options.method === 'PATCH') {
        armed = false;
        const edit = b.run('setMainGridColumns(10, true)');
        return Promise.resolve(edit).then(() => realFetch(url, options));
      }
      return realFetch(url, options);
    };
    await S.runSettled(world, c, 'syncToCloud()');

    const afterUpload = world.storage.dump();
    expect(world.cloud.getDoc(S.UID).fields.items.find((i) => i.id === 'l1').name).toBe('EditedOnC');
    expect(world.cloud.getDoc(S.UID).fields.grid_columns).toBe(8);
    expect(afterUpload.lithium_sync.syncedCid).toBe(cidOfC);
    expect(afterUpload.lithium_data.cid).not.toBe(cidOfC); // B's edit: still dirty
    expect(afterUpload.lithium_data.fields.grid_columns).toBe(10);

    // Another device writes the cloud before any follow-up upload; A pulls.
    world.cloud.setDoc(S.UID, S.docFields(S.CLOUD_ITEMS));
    const landed = await S.runSettled(world, a, "syncFromCloud({ mode: 'forced' })");

    expect(landed).toBe(false);
    expect(stored(world).grid_columns).toBe(10);
    expect(a.run('fbGetSyncConflict()')).not.toBeNull();
  });

  // Addendum A m7 (stage 2 Task 13b): the quarantine page A records reaches page B through the store's
  // quarantine event; B's dequeue guard reads it, so B's own edit is not uploaded before consent.
  it('quarantine recorded on page A pauses page B\'s auto upload', async () => {
    const { world, pages: [a, b] } = await syncedWorld({ pages: 2 });
    world.cloud.setDoc(S.UID, S.docFields([...S.CLOUD_ITEMS, { id: 'x', type: 'mystery', name: 'Future' }]));
    expect(await S.runSettled(world, a, "syncFromCloud({ mode: 'forced' })")).toBe(true);
    await world.clock.advance(50);
    expect(b.run('LithiumStore.status().quarantined')).toBe(true);

    await S.runSettled(world, b, 'setMainGridColumns(10, true)');
    expect(b.run('_isDirty()')).toBe(true);
    await world.clock.advance(S.DEBOUNCE_MS * 3);

    expect(S.requestsOf(world.cloud, 'PATCH')).toHaveLength(0);
    expect(S.storedFields(world.storage.dump()).grid_columns).toBe(10);
  });

  // Ruling R-T13e (R-T13c, review m1): consent on a cloud lossy landing uploads the normalized form
  // once, from the page that consented; the other page sees the quarantine lift and leaves it.
  it('consent on a cloud lossy landing uploads once, from the consenting page only', async () => {
    const { world, pages: [a, b] } = await syncedWorld({ pages: 2 });
    world.cloud.setDoc(S.UID, S.docFields([...S.CLOUD_ITEMS, { id: 'x', type: 'mystery', name: 'Future' }]));
    expect(await S.runSettled(world, a, "syncFromCloud({ mode: 'forced' })")).toBe(true);
    await world.clock.advance(S.DEBOUNCE_MS * 3);
    expect(a.run('LithiumStore.status().quarantined')).toBe(true);
    expect(b.run('LithiumStore.status().quarantined')).toBe(true);
    expect(S.requestsOf(world.cloud, 'PATCH')).toHaveLength(0);

    const opsBefore = S.requestOps(world.cloud).length;
    expect(await S.runSettled(world, a, "LithiumStore.quarantine.resolve('continue')")).toBe('ok');
    await world.clock.advance(S.DEBOUNCE_MS * 3);

    expect(b.run('LithiumStore.status().quarantined')).toBe(false);
    // One PATCH and nothing else: page B neither re-lands nor uploads (no rejected PATCH, no GET).
    expect(S.requestOps(world.cloud).slice(opsBefore).filter((op) => op === 'GET' || op === 'PATCH')).toEqual(['PATCH']);
    expect(S.requestsOf(world.cloud, 'PATCH')).toHaveLength(1);
    expect(world.cloud.getDoc(S.UID).fields.items).toEqual(S.CLOUD_ITEMS);
  });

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
    // Stage 3b A2-1 (D16): the two forced pulls no longer overlap (the sync lock); B's runs after A's
    // landing and, forced, lands the same content once more over A's record (no conflict).
    expect(world.storage.writes.filter((w) => w.area === 'local' && w.keys.includes('lithium_data') && w.file === 'store.js')).toHaveLength(2);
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
      ...seedStoreRecords(S.docFields(S.LOCAL_ITEMS), { baseline: S.STALE_UPDATE_TIME, baseUid: S.UID }),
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
        const edit = page.run("runCommit(LithiumMutations.setItemFields('l1', { name: 'EditedAfterClick' }))");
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

// ---- Task 11b: the UX on top of runCommit ----------------------------------------------------

// One page on the app module (no world): the store over a mock storage, the page subscribed like init().
async function bootUnit({ seed = seedStoreRecords({}), lockClient, failGet } = {}) {
  installAppDomFixture();
  globalThis.t = (key, params) => (params && params.count !== undefined ? `${key}:${params.count}` : key);
  const cs = createMockChromeStorage(seed);
  if (failGet) {
    const realGet = cs.storage.local.get;
    cs.storage.local.get = async (keys) => {
      const list = Array.isArray(keys) ? keys : [keys];
      if (failGet(list)) throw new Error('read failed');
      return realGet(keys);
    };
  }
  globalThis.chrome = { storage: { local: cs.storage.local } };
  const app = loadAppModule(lockClient ? { lockClient } : {});
  await app.loadAll();
  await app.loadPrefs();
  globalThis.LithiumStore.subscribe(app.handleStoreEvent);
  const toastSpy = vi.spyOn(globalThis, 'showToast').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  return { app, cs, toastSpy };
}

const dialog = () => document.getElementById('store-dialog-overlay');
const dialogOpen = () => !!dialog() && !dialog().classList.contains('hidden');
const dialogBody = () => document.getElementById('store-dialog-body').textContent;
const clickDialog = (action) => document.querySelector(`#store-dialog-actions [data-action="${action}"]`).click();
// A LithiumStore whose commit answers from `results` (then the real one), every call recorded.
function scriptedCommits(results) {
  const real = globalThis.LithiumStore;
  const calls = [];
  globalThis.LithiumStore = {
    ...real,
    commit: (mutator, opts) => {
      calls.push(mutator);
      return results.length > 0 ? Promise.resolve(results.shift()) : real.commit(mutator, opts);
    },
  };
  return calls;
}

describe('Task 11b: write-unknown and forks (spec §4.4 verdict, D29; R5-n4, R-T11a)', () => {
  afterEach(() => {
    document.body.innerHTML = '';
    delete globalThis.chrome;
    delete globalThis.t;
    vi.restoreAllMocks();
  });

  it('write-unknown dialog offers resave and dedups by cid', async () => {
    const { app } = await bootUnit();
    const calls = scriptedCommits([
      { status: 'write-unknown', cid: 'w1' },
      { status: 'write-unknown', cid: 'w1' },
    ]);
    const mutator = globalThis.LithiumMutations.setGridColumns(10);

    await app.runCommit(mutator);
    expect(dialogOpen()).toBe(true);
    expect(dialogBody()).toBe('store.dialog.writeUnknown.body');

    clickDialog('resave'); // re-runs the same mutator; the same cid is not asked about again
    await vi.waitFor(() => expect(calls).toHaveLength(2));
    expect(calls[1]).toBe(mutator);
    expect(dialogOpen()).toBe(false);

    await app.runCommit(mutator); // third call: the real store
    expect(calls[2]).toBe(mutator);
    expect(globalThis.LithiumStore.snapshot().fields.grid_columns).toBe(10);
    expect(dialogOpen()).toBe(false);
  });

  it('a forked write-unknown shows the fork copy; ignore closes it', async () => {
    const { app } = await bootUnit();
    scriptedCommits([{ status: 'write-unknown', cid: 'w2', forked: true }]);
    await app.runCommit(globalThis.LithiumMutations.setGridColumns(9));
    expect(dialogBody()).toBe('store.dialog.writeUnknown.forkedBody');
    clickDialog('ignore');
    expect(dialogOpen()).toBe(false);
  });

  it('a fork of the write an open write-unknown dialog asks about replaces its copy instead of a second notice', async () => {
    const { app, toastSpy } = await bootUnit();
    scriptedCommits([{ status: 'write-unknown', cid: 'w3' }]);
    await app.runCommit(globalThis.LithiumMutations.setGridColumns(9));

    app.handleStoreEvent({ type: 'fork', mine: true, overwrittenCid: 'w3', cid: 'x' });

    expect(dialogBody()).toBe('store.dialog.writeUnknown.forkedBody');
    expect(toastSpy).not.toHaveBeenCalled();
  });

  it('a fork of this page\'s write shows the forked toast once; others\' forks and read-only pages show none', async () => {
    const { app, toastSpy } = await bootUnit();
    app.handleStoreEvent({ type: 'fork', mine: false, overwrittenCid: 'o1', cid: 'x' });
    expect(toastSpy).not.toHaveBeenCalled();
    app.handleStoreEvent({ type: 'fork', mine: true, overwrittenCid: 'm1', cid: 'x' });
    app.handleStoreEvent({ type: 'fork', mine: true, overwrittenCid: 'm1', cid: 'x' });
    expect(toastSpy.mock.calls.filter(([key]) => key === 'store.toast.forked')).toHaveLength(1);

    globalThis.LithiumStore.failClosed();
    toastSpy.mockClear();
    app.handleStoreEvent({ type: 'fork', mine: true, overwrittenCid: 'm2', cid: 'x' });
    expect(toastSpy).not.toHaveBeenCalledWith('store.toast.forked', 'error');
  });
});

describe('Task 11b fix round: save again only for idempotent mutators (ruling R-T11h)', () => {
  afterEach(() => {
    document.body.innerHTML = '';
    delete globalThis.chrome;
    delete globalThis.t;
    vi.restoreAllMocks();
  });

  // The first write lands, but its outcome reaches the page as write-unknown.
  function landedButUnknown() {
    const real = globalThis.LithiumStore;
    let first = true;
    globalThis.LithiumStore = {
      ...real,
      commit: async (mutator, opts) => {
        const result = await real.commit(mutator, opts);
        if (!first) return result;
        first = false;
        return { status: 'write-unknown', cid: result.cid };
      },
    };
  }

  // Rulings R-T12a / R-FIN1: an add is not offered either (a re-run would bring back an item or
  // engine deleted elsewhere).
  it.each([
    ['setItemFields', () => globalThis.LithiumMutations.setItemFields('l1', { name: 'Renamed' })],
    ['addItem', () => globalThis.LithiumMutations.addItem({ id: 'n1', type: 'link', name: 'N', url: 'https://n.test/', size: '1x1' })],
    ['addEngine', () => globalThis.LithiumMutations.addEngine({ id: 'e1', name: 'E', url: 'https://e.test/?q=%s' })],
  ])('a non-idempotent write-unknown offers no Save again (%s)', async (_name, make) => {
    const { app } = await bootUnit({ seed: seedStoreRecords({ items: [{ id: 'l1', type: 'link', name: 'L', url: 'https://l.test/', size: '1x1' }] }) });
    landedButUnknown();
    await app.runCommit(make());
    expect(dialogOpen()).toBe(true);
    expect(document.querySelector('#store-dialog-actions [data-action="resave"]')).toBeNull();
    expect(document.getElementById('store-dialog-primary').classList.contains('hidden')).toBe(true);
    expect(document.querySelector('#store-dialog-actions [data-action="ignore"]')).not.toBeNull();
  });

  it.each([
    ['setGridColumns', () => globalThis.LithiumMutations.setGridColumns(10), (f) => f.grid_columns === 10],
    ['selectEngine', () => globalThis.LithiumMutations.selectEngine('bing'), (f) => f.selected_engine === 'bing'],
  ])('idempotent re-run after a landed first write changes nothing (%s)', async (_name, make, check) => {
    const { app, cs, toastSpy } = await bootUnit();
    landedButUnknown();
    await app.runCommit(make());
    expect(check(cs._data.lithium_data.fields)).toBe(true);
    const record = cs._data.lithium_data;
    const setSpy = vi.spyOn(cs.storage.local, 'set');

    clickDialog('resave');
    await vi.waitFor(() => expect(dialogOpen()).toBe(false));
    for (let i = 0; i < 20; i += 1) await new Promise((r) => setTimeout(r, 0));

    expect(setSpy).not.toHaveBeenCalled();
    expect(cs._data.lithium_data).toBe(record);
    expect(check(cs._data.lithium_data.fields)).toBe(true);
    // A quiet 'unchanged', not a refusal (e.g. normalize rejecting a duplicate id as lossy).
    expect(toastSpy).not.toHaveBeenCalled();
  });

  it('a write already told of as forked is not asked about again', async () => {
    const { app, toastSpy } = await bootUnit();
    app.handleStoreEvent({ type: 'fork', mine: true, overwrittenCid: 'w9', cid: 'x' });
    scriptedCommits([{ status: 'write-unknown', cid: 'w9', forked: true }]);
    await app.runCommit(globalThis.LithiumMutations.setGridColumns(9));
    expect(toastSpy.mock.calls.filter(([key]) => key === 'store.toast.forked')).toHaveLength(1);
    expect(dialogOpen()).toBe(false);
  });

  it('a lock-unavailable result on a loaded (writable) page shows the lockUnavailable notice', async () => {
    const lockClient = createInProcessLockClient();
    const { app, toastSpy } = await bootUnit({ lockClient });
    lockClient.setUnavailable(true);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    expect((await app.setMainGridColumns(10, true)).status).toBe('lock-unavailable');

    expect(toastSpy).toHaveBeenCalledWith('store.toast.lockUnavailable', 'error');
    expect(warn.mock.calls.some(([msg]) => String(msg).includes('not finished loading'))).toBe(false);
  });
});

describe('Task 11b: read-only notices by reason', () => {
  afterEach(() => {
    document.body.innerHTML = '';
    delete globalThis.chrome;
    delete globalThis.t;
    vi.restoreAllMocks();
  });

  it('unsupported-schema refuses edits with updateRequired, once per page', async () => {
    const seed = seedStoreRecords({}, { record: { schema: 2 } });
    const { app, toastSpy } = await bootUnit({ seed });
    expect(globalThis.LithiumStore.status().readOnlyReason).toBe('unsupported-schema');

    await app.setMainGridColumns(10, true);
    await app.setMainGridColumns(11, true);

    expect(toastSpy.mock.calls).toEqual([['store.toast.updateRequired', 'error']]);
    expect(document.getElementById('store-read-failed-hint').classList.contains('hidden')).toBe(true);
  });

  // Ruling R-FIN6 (final review app m2): a notice is shown once per outage, not once per page
  // lifetime, so a second outage is not a silent rollback.
  it('a read-only lock-unavailable page that recovers shows the notice again on the next outage', async () => {
    const lockClient = createInProcessLockClient();
    lockClient.setUnavailable(true);
    // Empty storage: the load needs the lock to initialize, so it ends read-only lock-unavailable.
    const { app, toastSpy } = await bootUnit({ seed: {}, lockClient });
    expect(globalThis.LithiumStore.status().readOnlyReason).toBe('lock-unavailable');
    await app.setMainGridColumns(10, true);
    await app.setMainGridColumns(10, true);
    expect(toastSpy.mock.calls).toEqual([['store.toast.lockUnavailable', 'error']]);

    lockClient.setUnavailable(false);
    await vi.waitFor(() => expect(globalThis.LithiumStore.status().canWrite).toBe(true));
    lockClient.setUnavailable(true);
    expect((await app.setMainGridColumns(11, true)).status).toBe('lock-unavailable');

    expect(toastSpy.mock.calls).toEqual([['store.toast.lockUnavailable', 'error'], ['store.toast.lockUnavailable', 'error']]);
  });

  it('a writable page whose writes went through again shows the notice again on the next outage', async () => {
    const lockClient = createInProcessLockClient();
    const { app, toastSpy } = await bootUnit({ lockClient });
    lockClient.setUnavailable(true);
    expect((await app.setMainGridColumns(10, true)).status).toBe('lock-unavailable');
    lockClient.setUnavailable(false);
    expect((await app.setMainGridColumns(10, true)).status).toBe('ok');
    lockClient.setUnavailable(true);
    expect((await app.setMainGridColumns(11, true)).status).toBe('lock-unavailable');

    expect(toastSpy.mock.calls).toEqual([['store.toast.lockUnavailable', 'error'], ['store.toast.lockUnavailable', 'error']]);
  });

  it('a terminal lock client asks for a reload', async () => {
    const client = createInProcessLockClient();
    client.setUnavailable(true);
    const terminal = { ...client, state: () => 'terminal' };
    const { app, toastSpy } = await bootUnit({ seed: {}, lockClient: terminal });
    expect(globalThis.LithiumStore.status().readOnlyReason).toBe('lock-unavailable');

    await app.setMainGridColumns(10, true);

    expect(toastSpy).toHaveBeenCalledWith('store.toast.reloadRequired', 'error');
  });
});

describe('Task 11b: clock panel question (Q5)', () => {
  afterEach(() => S.assertWorldsClean());

  async function changedElsewhere() {
    const { world, a, b } = await twoPages({ clocks: [CLOCK_A] });
    a.run('showClockSettings()');
    a.document.getElementById('clock-list').innerHTML = '<select class="clock-tz-select"><option value="Europe/London" data-key="london" selected></option></select>';
    await S.runSettled(world, b, `runCommit(LithiumMutations.setClocks(clocks, [${JSON.stringify(CLOCK_B)}]))`);
    await world.clock.advance(50);
    await S.runSettled(world, a, 'saveClockSettings()');
    const overlay = a.document.getElementById('store-dialog-overlay');
    expect(overlay.classList.contains('hidden')).toBe(false);
    expect(a.document.getElementById('store-dialog-body').textContent).toBe(a.run("t('store.dialog.clocksChanged.body')"));
    expect(stored(world).clocks).toEqual([CLOCK_B]); // nothing written yet
    return { world, a };
  }

  it('clock panel submit after a remote clock change asks overwrite or discard: overwrite', async () => {
    const { world, a } = await changedElsewhere();
    a.document.querySelector('#store-dialog-actions [data-action="overwrite"]').click();
    await world.clock.advance(500);
    expect(stored(world).clocks).toEqual([{ id: expect.any(String), tz: 'Europe/London', key: 'london' }]);
  });

  it('clock panel submit after a remote clock change asks overwrite or discard: discard', async () => {
    const { world, a } = await changedElsewhere();
    a.document.querySelector('#store-dialog-actions [data-action="discard"]').click();
    await world.clock.advance(500);
    expect(stored(world).clocks).toEqual([CLOCK_B]);
    expect(a.run('clocks')).toEqual([CLOCK_B]);
  });
});

describe('Task 11b: sliders (spec §4.4 continuous controls; addendum C prefs row)', () => {
  afterEach(() => S.assertWorldsClean());

  const slide = (page, id, value, type) => {
    const el = page.document.getElementById(id);
    el.value = String(value);
    el.dispatchEvent(new page.window.Event(type));
  };
  const dataWriteCount = (world) => world.storage.writes.filter((w) => w.area === 'local' && w.keys.includes('lithium_data')).length;

  it('grid slider commits once on change, not on input', async () => {
    const { world, a } = await twoPages();
    const before = dataWriteCount(world);
    for (const v of [9, 10, 11]) slide(a, 'grid-columns-range', v, 'input');
    await world.clock.advance(500);
    expect(dataWriteCount(world)).toBe(before);
    expect(a.document.documentElement.style.getPropertyValue('--rt-main-grid-max-width')).toBe('1040px');

    slide(a, 'grid-columns-range', 11, 'change');
    await world.clock.advance(500);
    expect(dataWriteCount(world)).toBe(before + 1);
    expect(stored(world).grid_columns).toBe(11);
  });

  it('a data event during a grid slider drag keeps the preview', async () => {
    const { world, a, b } = await twoPages();
    slide(a, 'grid-columns-range', 11, 'input');
    await S.runSettled(world, b, "selectEngine('bing')");
    await world.clock.advance(100);
    expect(a.run('selectedEngineId')).toBe('bing'); // the event was applied
    expect(a.document.getElementById('grid-columns-range').value).toBe('11');
    expect(a.document.documentElement.style.getPropertyValue('--rt-main-grid-max-width')).toBe('1040px');
  });

  it('a grid drag back to its start (no change event) ends on pointerup: the page follows the store again', async () => {
    const { world, a, b } = await twoPages();
    slide(a, 'grid-columns-range', 11, 'input');
    slide(a, 'grid-columns-range', 8, 'input');
    a.document.getElementById('grid-columns-range').dispatchEvent(new a.window.Event('pointerup'));
    await world.clock.advance(10);
    await S.runSettled(world, b, 'setMainGridColumns(10, true)');
    await world.clock.advance(100);
    expect(a.document.getElementById('grid-columns-range').value).toBe('10');
    expect(a.document.documentElement.style.getPropertyValue('--rt-main-grid-max-width')).toBe('944px');
  });

  it('an effect drag back to its start ends on blur: the page follows the store again', async () => {
    const { world, a, b } = await twoPages({}, { startpage_wallpaper_blur: 5 });
    slide(a, 'wallpaper-blur-range', 12, 'input');
    slide(a, 'wallpaper-blur-range', 5, 'input');
    a.document.getElementById('wallpaper-blur-range').dispatchEvent(new a.window.Event('blur'));
    await world.clock.advance(10);
    b.run('wallpaperBlur = 9');
    await S.runSettled(world, b, "saveWallpaperEffect('blur')");
    await world.clock.advance(100);
    expect(a.run('wallpaperBlur')).toBe(9);
  });

  it('wallpaper effect slider commits only its own key', async () => {
    const { world, a } = await twoPages({}, { startpage_wallpaper_blur: 5, startpage_wallpaper_dim: 40 });
    const before = world.storage.writes.length;
    slide(a, 'wallpaper-dim-range', 25, 'input');
    slide(a, 'wallpaper-dim-range', 25, 'change');
    await world.clock.advance(500);
    const prefsWrites = world.storage.writes.slice(before).filter((w) => w.keys.some((k) => k.startsWith('startpage_wallpaper')));
    expect(prefsWrites.map((w) => w.keys)).toEqual([['startpage_wallpaper_dim']]);
    expect(world.storage.dump()).toMatchObject({ startpage_wallpaper_blur: 5, startpage_wallpaper_dim: 25 });
  });

  it('a prefs event during an effect slider drag keeps the dragged value', async () => {
    const { world, a, b } = await twoPages({}, { startpage_wallpaper_blur: 5, startpage_wallpaper_dim: 40 });
    slide(a, 'wallpaper-blur-range', 12, 'input');
    b.run('wallpaperDim = 10');
    await S.runSettled(world, b, "saveWallpaperEffect('dim')");
    await world.clock.advance(100);
    expect(a.run('wallpaperDim')).toBe(10); // the other key follows the store
    expect(a.run('wallpaperBlur')).toBe(12); // the dragged one is kept
    expect(a.document.getElementById('wallpaper-blur-range').value).toBe('12');
  });
});

describe('Task 11b: wallpaper results (addendum C, review m3 / m9)', () => {
  afterEach(() => {
    document.body.innerHTML = '';
    delete globalThis.chrome;
    delete globalThis.t;
    delete globalThis.processWallpaper;
    vi.restoreAllMocks();
  });

  const upload = (app) => app.handleWallpaperUpload({ target: { files: [new Blob(['x'])], value: 'f' } });

  it('effect sliders do not commit when prefs read failed', async () => {
    const { app, cs } = await bootUnit({ failGet: (keys) => keys.includes('startpage_wallpaper_blur') });
    expect(document.getElementById('wallpaper-blur-range').disabled).toBe(true);
    expect(document.getElementById('wallpaper-dim-range').disabled).toBe(true);
    const setSpy = vi.spyOn(cs.storage.local, 'set');

    expect(await app.saveWallpaperEffect('blur')).toBe('read-failed');
    expect(setSpy).not.toHaveBeenCalled();
  });

  it('wallpaper write-failed shows the quota message', async () => {
    const { app, cs, toastSpy } = await bootUnit({ seed: { ...seedStoreRecords({}), startpage_wallpaper: 'data:old' } });
    globalThis.processWallpaper = async () => 'data:new';
    vi.spyOn(cs.storage.local, 'set').mockRejectedValue(new Error('QUOTA_BYTES quota exceeded'));
    vi.spyOn(console, 'error').mockImplementation(() => {});

    await upload(app);

    expect(toastSpy).toHaveBeenCalledWith('toast.wallpaperSaveFailedQuota', 'error');
    expect(cs._data.startpage_wallpaper).toBe('data:old');
    expect(document.getElementById('wallpaper-bg').style.backgroundImage).toContain('data:old');
  });

  it('wallpaper removal write-failed shows writeFailed and keeps the wallpaper', async () => {
    const { app, cs, toastSpy } = await bootUnit({ seed: { ...seedStoreRecords({}), startpage_wallpaper: 'data:old' } });
    vi.spyOn(cs.storage.local, 'remove').mockRejectedValue(new Error('quota'));
    vi.spyOn(console, 'error').mockImplementation(() => {});

    await app.removeWallpaperAction();

    expect(toastSpy).toHaveBeenCalledWith('store.toast.writeFailed', 'error');
    expect(cs._data.startpage_wallpaper).toBe('data:old');
    expect(document.getElementById('wallpaper-bg').style.backgroundImage).toContain('data:old');
  });

  it('wallpaper save during a busy lock shows the busy toast', async () => {
    const lockClient = createInProcessLockClient({ waitTimeout: 30 });
    const { app, cs, toastSpy } = await bootUnit({ seed: { ...seedStoreRecords({}), startpage_wallpaper: 'data:old' }, lockClient });
    globalThis.processWallpaper = async () => 'data:new';
    const held = await lockClient.acquire('data', { holderId: 'other-page' });

    await upload(app);

    expect(toastSpy).toHaveBeenCalledWith('store.toast.busy', 'error');
    expect(cs._data.startpage_wallpaper).toBe('data:old');
    held.release();
  });
});

describe('Task 11b: quarantine prompt (spec §17 row 31; addendum A quarantine API row, M-2)', () => {
  afterEach(() => {
    document.body.innerHTML = '';
    delete globalThis.chrome;
    delete globalThis.t;
    vi.restoreAllMocks();
  });

  const record = (over = {}) => ({ origin: 'local', droppedCount: 2, backupKey: 'lithium_backup_1', consent: null, at: 1, cloudBackupKeys: [], ...over });
  const body = () => document.getElementById('store-quarantine-body').textContent;
  const promptOpen = () => !document.getElementById('store-quarantine-overlay').classList.contains('hidden');

  // The real store's quarantine API with resolve / get scripted.
  function scriptedQuarantine({ resolve, get }) {
    const real = globalThis.LithiumStore;
    globalThis.LithiumStore = { ...real, quarantine: { ...real.quarantine, resolve, get } };
  }

  it('quarantine choice passes the record shown in the prompt', async () => {
    const { app } = await bootUnit();
    const shown = record();
    const resolve = vi.fn(async () => 'ok');
    scriptedQuarantine({ resolve, get: () => record({ at: 99 }) });
    app.showQuarantinePrompt(shown);

    await app.handleQuarantineChoice('continue');

    expect(resolve).toHaveBeenCalledWith('continue', { prompted: shown });
  });

  it('record-changed re-renders the quarantine prompt instead of a write-failed toast', async () => {
    const { app, toastSpy } = await bootUnit();
    const current = record({ at: 2, cloudBackupKeys: ['lithium_backup_9'] });
    const resolve = vi.fn(async () => 'record-changed');
    scriptedQuarantine({ resolve, get: () => current });
    app.showQuarantinePrompt(record());

    await app.handleQuarantineChoice('continue');

    expect(toastSpy).not.toHaveBeenCalled();
    expect(promptOpen()).toBe(true);
    expect(body()).toBe('store.quarantine.bodyWithCloud:2');
    // The next choice is about the record now shown.
    resolve.mockResolvedValue('ok');
    await app.handleQuarantineChoice('continue');
    expect(resolve).toHaveBeenLastCalledWith('continue', { prompted: current });
  });

  it('quarantine prompt mentions cloud lossy when cloudBackupKeys is non-empty', async () => {
    const { app } = await bootUnit();
    app.showQuarantinePrompt(record());
    expect(body()).toBe('store.quarantine.body:2');
    app.showQuarantinePrompt(record({ cloudBackupKeys: ['lithium_backup_7'] }));
    expect(body()).toBe('store.quarantine.bodyWithCloud:2');
  });
});

// ---- Stage 4 Task 3: the store dialog as `dialog / delete` (Penpot 04 Dialogs, row · store) ----
// Write Unknown 「忽略 / 重新保存」, Clocks Changed 「放弃 / 覆盖」: static markup, the secondary
// button first and focused, Escape = the secondary button, focus rule F on close.

const NEWTAB_BODY = /<body[^>]*>([\s\S]*)<\/body>/i.exec(readFileSync(resolve(dirname(fileURLToPath(import.meta.url)), '../newtab.html'), 'utf8'))[1];

describe('Stage 4 Task 3: the store dialog (Penpot row · store; focus rule F)', () => {
  afterEach(() => {
    document.body.innerHTML = '';
    delete globalThis.chrome;
    delete globalThis.t;
    vi.restoreAllMocks();
  });

  const byId = (id) => document.getElementById(id);
  const isHidden = (id) => byId(id).classList.contains('hidden');
  const writeUnknown = (app, cid, onRetry) => app.reportCommitResult({ status: 'write-unknown', cid }, { onRetry });
  const askClocks = () => globalThis.askClocksOverwrite([CLOCK_B]);
  function addProbe() {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.id = 'probe';
    document.body.appendChild(btn);
    return btn;
  }
  // The page's real Escape handler (setupEventListeners), captured without registering anything
  // on the shared document / window.
  function captureEscape() {
    let handler = null;
    const docAdd = vi.spyOn(document, 'addEventListener').mockImplementation((type, fn) => { if (type === 'keydown') handler = fn; });
    const winAdd = vi.spyOn(window, 'addEventListener').mockImplementation(() => {});
    globalThis.setupEventListeners();
    docAdd.mockRestore();
    winAdd.mockRestore();
    return () => handler(new KeyboardEvent('keydown', { key: 'Escape' }));
  }

  it('the store dialog is static markup with the dialog/delete structure', () => {
    const check = (root, where) => {
      const overlay = root.querySelector('#store-dialog-overlay');
      expect(overlay, where).not.toBeNull();
      expect(overlay.classList.contains('overlay') && overlay.classList.contains('overlay-mid'), where).toBe(true);
      expect(overlay.getAttribute('role'), where).toBe('alertdialog');
      expect(overlay.getAttribute('aria-modal'), where).toBe('true');
      expect(overlay.getAttribute('aria-labelledby'), where).toBe('store-dialog-title');
      expect(overlay.getAttribute('aria-describedby'), where).toBe('store-dialog-body');
      const actions = overlay.querySelector('.dialog-actions');
      const secondary = actions.querySelector('#store-dialog-secondary.btn-secondary');
      const primary = actions.querySelector('#store-dialog-primary.btn-primary');
      expect(secondary, where).not.toBeNull();
      expect(primary, where).not.toBeNull();
      expect([...actions.children].indexOf(secondary) < [...actions.children].indexOf(primary), where).toBe(true);
      expect(overlay.querySelector('svg'), where).toBeNull(); // no icon (Penpot: trash icon hidden)
    };
    const page = document.createElement('div');
    page.innerHTML = NEWTAB_BODY;
    check(page, 'newtab.html');
    installAppDomFixture();
    check(document, 'appDomFixture');
  });

  it('the store dialog is the last overlay in the page', () => {
    document.body.innerHTML = NEWTAB_BODY;
    expect([...document.querySelectorAll('.overlay')].at(-1).id).toBe('store-dialog-overlay');
    installAppDomFixture();
    expect([...document.querySelectorAll('.overlay')].at(-1).id).toBe('store-dialog-overlay');
  });

  it('write-unknown with a retry: ignore is secondary, resave is primary and focus starts on ignore', async () => {
    const { app } = await bootUnit();
    writeUnknown(app, 'w1', () => {});
    expect(document.querySelector('#store-dialog-actions [data-action="ignore"]')).toBe(byId('store-dialog-secondary'));
    expect(document.querySelector('#store-dialog-actions [data-action="resave"]')).toBe(byId('store-dialog-primary'));
    expect(isHidden('store-dialog-primary')).toBe(false);
    expect(byId('store-dialog-secondary').textContent).toBe('store.dialog.writeUnknown.ignore');
    expect(byId('store-dialog-primary').textContent).toBe('store.dialog.writeUnknown.resave');
    expect(document.activeElement.id).toBe('store-dialog-secondary');
  });

  it('write-unknown without a retry shows one button', async () => {
    const { app } = await bootUnit();
    writeUnknown(app, 'w1', null);
    expect(isHidden('store-dialog-overlay')).toBe(false);
    expect(isHidden('store-dialog-primary')).toBe(true);
    expect(byId('store-dialog-primary').hasAttribute('data-action')).toBe(false);
    expect(byId('store-dialog-secondary').dataset.action).toBe('ignore');
  });

  it('a missing store dialog markup is not created on the fly', async () => {
    const { app } = await bootUnit();
    byId('store-dialog-overlay').remove();
    expect(app.showStoreDialog({
      titleKey: 'store.dialog.clocksChanged.title',
      bodyKey: 'store.dialog.clocksChanged.body',
      secondary: { id: 'discard', labelKey: 'store.dialog.clocksChanged.discard' },
    })).toBeNull();
    expect(byId('store-dialog-overlay')).toBeNull();
  });

  it('Escape on the store dialog ignores it and leaves the dialog below open', async () => {
    await bootUnit();
    const esc = captureEscape();
    const commitSpy = vi.spyOn(globalThis, 'commitClocks');
    byId('clock-overlay').classList.remove('hidden'); // a dialog underneath, opened by hand (E-1)
    askClocks();
    expect(isHidden('store-dialog-overlay')).toBe(false);

    esc();

    expect(isHidden('store-dialog-overlay')).toBe(true);
    expect(isHidden('clock-overlay')).toBe(false);
    expect(commitSpy).not.toHaveBeenCalled();
  });

  it('a store dialog opened twice submits once', async () => {
    const { app } = await bootUnit();
    // The overwrite asks again at once (another page changed the clocks meanwhile): a second
    // handler left on the button would find that new question live and submit it too.
    const commitSpy = vi.spyOn(globalThis, 'commitClocks').mockImplementation(() => { askClocks(); return Promise.resolve(); });
    askClocks();
    askClocks();
    document.querySelector('#store-dialog-actions [data-action="overwrite"]').click();
    expect(commitSpy).toHaveBeenCalledTimes(1);

    const onRetry = vi.fn();
    writeUnknown(app, 'w1', onRetry);
    writeUnknown(app, 'w2', onRetry);
    document.querySelector('#store-dialog-actions [data-action="resave"]').click();
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it('a one-button store dialog leaves no stale primary action', async () => {
    const { app } = await bootUnit();
    askClocks();
    expect(byId('store-dialog-primary').dataset.action).toBe('overwrite');
    writeUnknown(app, 'w1', null);
    expect(document.querySelector('#store-dialog-actions [data-action="overwrite"]')).toBeNull();
    expect(byId('store-dialog-primary').hasAttribute('data-action')).toBe(false);
    expect(isHidden('store-dialog-primary')).toBe(true);
  });

  it('closing the store dialog returns focus to where it was', async () => {
    await bootUnit();
    vi.spyOn(globalThis, 'commitClocks').mockResolvedValue(undefined);
    const probe = addProbe();
    probe.focus();
    askClocks();
    expect(document.activeElement.id).toBe('store-dialog-secondary');
    document.querySelector('#store-dialog-actions [data-action="discard"]').click();
    expect(document.activeElement).toBe(probe);

    // The focus left the dialog for the body (a click on its backdrop): returned all the same.
    askClocks();
    document.activeElement.blur();
    expect(document.activeElement).toBe(document.body);
    document.querySelector('#store-dialog-actions [data-action="discard"]').click();
    expect(document.activeElement).toBe(probe);
  });

  it('a clocks-changed dialog from the real save falls back to the sidebar handle', async () => {
    await bootUnit();
    globalThis.showClockSettings();
    byId('clock-settings-save').focus();
    scriptedCommits([{ status: 'aborted', reason: 'precondition-failed' }]);
    await globalThis.saveClockSettings();
    expect(isHidden('clock-overlay')).toBe(true);
    expect(isHidden('store-dialog-overlay')).toBe(false);
    document.querySelector('#store-dialog-actions [data-action="discard"]').click();
    expect(document.activeElement.id).toBe('left-sidebar-handle');
  });

  it('when the return target is gone the store dialog hands focus to the sidebar handle', async () => {
    const { app } = await bootUnit();
    const probe = addProbe();
    probe.focus();
    writeUnknown(app, 'w1', null);
    probe.remove();
    document.querySelector('#store-dialog-actions [data-action="ignore"]').click();
    expect(document.activeElement.id).toBe('left-sidebar-handle');

    // focus() that does not take (a control in the collapsed sidebar): the handle too.
    const dud = addProbe();
    dud.focus();
    writeUnknown(app, 'w2', null);
    vi.spyOn(dud, 'focus').mockImplementation(() => {});
    document.querySelector('#store-dialog-actions [data-action="ignore"]').click();
    expect(document.activeElement.id).toBe('left-sidebar-handle');
  });

  it('a focus put on another element is not taken when the store dialog closes', async () => {
    const { app } = await bootUnit();
    const opener = addProbe();
    opener.focus();
    writeUnknown(app, 'w1', null);
    const other = addProbe();
    other.id = 'other';
    other.focus();
    app.hideStoreDialog();
    expect(document.activeElement).toBe(other);
  });

  it('hiding a store dialog that is already hidden leaves the focus alone', async () => {
    const { app } = await bootUnit();
    const handleFocus = vi.spyOn(byId('left-sidebar-handle'), 'focus');
    expect(document.activeElement).toBe(document.body);
    app.hideStoreDialog();
    expect(document.activeElement).toBe(document.body);
    expect(handleFocus).not.toHaveBeenCalled();
  });

  it('a second question while one is shown keeps the focus', async () => {
    const { app } = await bootUnit();
    askClocks();
    byId('store-dialog-primary').focus();
    writeUnknown(app, 'w1', () => {});
    expect(document.activeElement.id).toBe('store-dialog-primary');
    expect(byId('store-dialog-title').textContent).toBe('store.dialog.writeUnknown.title');
  });

  it('the store dialog re-renders in the new language', async () => {
    const { app } = await bootUnit();
    let lang = 'zh';
    globalThis.t = (key) => `${lang}:${key}`;
    askClocks();
    byId('store-dialog-primary').focus();
    lang = 'en';
    app.rerenderStoreDialog();
    expect(byId('store-dialog-title').textContent).toBe('en:store.dialog.clocksChanged.title');
    expect(byId('store-dialog-body').textContent).toBe('en:store.dialog.clocksChanged.body');
    expect(byId('store-dialog-secondary').textContent).toBe('en:store.dialog.clocksChanged.discard');
    expect(byId('store-dialog-primary').textContent).toBe('en:store.dialog.clocksChanged.overwrite');
    expect(isHidden('store-dialog-overlay')).toBe(false);
    expect(isHidden('store-dialog-primary')).toBe(false);
    expect(document.activeElement.id).toBe('store-dialog-primary');
  });
});
