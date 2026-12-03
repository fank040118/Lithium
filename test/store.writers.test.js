import { describe, it, expect, afterEach } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import * as S from './characterization/support.js';

// D1 writer funnel (overview Global Constraints #5, review I8): after the store refactor only the
// store (and the two cache modules) may write chrome.storage.local. The guard has two halves:
//  - runtime: replay the lifecycle in the stage-0 multi-page world and check, from the call stack the
//    shared storage double records for every write, which repo file wrote;
//  - static (auxiliary): any reference to storage.local / _fbStore / extensionStorageArea outside the
//    allow-list is a bug, which also catches aliased writes such as `const s = _fbStore(); s.set(...)`.
//
// Stage-1 allow-list. Later stages shrink it: stage 2 Task 14 leaves only auth-key writes in
// firebase.js, 3a removes firebase.js, 3b ends with the store module and the two caches.
const ALLOWED = ['store.js', 'firebase.js', 'iconCache.js', 'weather.js'];

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const STORAGE_REF = /storage\s*\.\s*local|\b_fbStore\b|\bextensionStorageArea\b/;

function storageReferences(source) {
  return source.split('\n')
    .map((text, i) => ({ line: i + 1, text }))
    .filter(({ text }) => STORAGE_REF.test(text));
}

const localWrites = (world) => world.storage.writes.filter((w) => w.area === 'local' && w.op !== 'get');

describe('static helper', () => {
  it('flags direct, aliased and extension-area references', () => {
    expect(storageReferences('chrome.storage.local.set({a:1})')).toHaveLength(1);
    expect(storageReferences('const s = _fbStore();\ns.set({a:1});')).toEqual([{ line: 1, text: 'const s = _fbStore();' }]);
    expect(storageReferences('await extensionStorageArea.set(x)')).toHaveLength(1);
    expect(storageReferences('globalThis.browser.storage .local.get(k)')).toHaveLength(1);
    expect(storageReferences('const st = chrome.storage.session;')).toHaveLength(0);
  });
});

describe('storage.local writers (D1)', () => {
  afterEach(() => S.assertWorldsClean());

  it('static: references only appear in allow-listed files', () => {
    const files = readdirSync(ROOT).filter((f) => f.endsWith('.js') && f !== 'vitest.config.js');
    expect(files).toEqual(expect.arrayContaining(ALLOWED));
    const offenders = files
      .filter((f) => !ALLOWED.includes(f))
      .filter((f) => storageReferences(readFileSync(path.join(ROOT, f), 'utf8')).length > 0);
    expect(offenders).toEqual([]);
  });

  it('runtime: a full lifecycle writes storage.local only from allow-listed files', async () => {
    const writers = new Set();
    const record = (world) => { for (const w of localWrites(world)) writers.add(w.file); };

    // Fresh device: load, sign in (adopts the cloud), edit, debounced upload, sign out.
    {
      const world = S.newWorld();
      world.cloud.setDoc(S.UID, S.docFields(S.CLOUD_ITEMS));
      const page = await world.openPage();
      await S.signInThroughForm(world, page, 'user@example.com');
      page.run('setMainGridColumns(10, true)');
      await world.clock.advance(S.DEBOUNCE_MS + 100);
      expect(S.requestsOf(world.cloud, 'PATCH')).toHaveLength(1);
      page.document.getElementById('sync-logout-btn').click();
      await world.clock.flush();
      expect(page.run('fbIsSignedIn()')).toBe(false);
      record(world);
    }

    // Conflict, resolved with the cloud copy, then with the local copy.
    for (const choice of ['sync-conflict-use-cloud', 'sync-conflict-use-local']) {
      const world = S.newWorld();
      world.cloud.setDoc(S.UID, S.docFields(S.CLOUD_ITEMS));
      world.storage.seed(S.signedInSeed({ baselineTime: S.STALE_UPDATE_TIME, editRev: 2, syncedRev: 1 }));
      const page = await world.openPage();
      await world.clock.advance(S.DEBOUNCE_MS * 3);
      expect(page.run('fbGetSyncConflict()')).not.toBeNull();
      page.document.getElementById(choice).click();
      await world.clock.advance(S.DEBOUNCE_MS * 3);
      expect(page.run('fbGetSyncConflict()')).toBeNull();
      record(world);
    }

    // Guard sanity: the scenario really exercised the writers it is meant to watch.
    expect(writers).toContain('firebase.js');
    expect(writers.has(null)).toBe(false);
    const unexpected = [...writers].filter((f) => !ALLOWED.includes(f));
    expect(unexpected).toEqual([]);
  });

  // Stage 1 Task 4: app.js writes through LithiumStore only.
  it('app.js has zero storage.local / _fbStore / extensionStorageArea references', () => {
    const source = readFileSync(path.join(ROOT, 'app.js'), 'utf8');
    expect(storageReferences(source)).toEqual([]);
  });

  it('app.js performs zero storage.local writes in the lifecycle scenario', async () => {
    const world = S.newWorld();
    world.cloud.setDoc(S.UID, S.docFields(S.CLOUD_ITEMS));
    const page = await world.openPage();
    await S.signInThroughForm(world, page, 'user@example.com');
    // Every app.js save path: items, engines, clocks, grid columns, wallpaper prefs (stage 2
    // Task 11: commits under the data lock, so each is driven on the world clock).
    page.run("items.push({ id: 'w1', type: 'link', name: 'W', url: 'https://w.example/', size: '1x1' })");
    await S.runSettled(world, page, 'saveItems()');
    await S.runSettled(world, page, "runCommit(LithiumMutations.addEngine({ id: 'e1', name: 'E1', url: 'https://e1.example/?q=%s' }))");
    await S.runSettled(world, page, "selectEngine('e1')");
    await S.runSettled(world, page, "runCommit(LithiumMutations.setWholeField('clocks', [{ id: 'c9', tz: 'Asia/Tokyo', key: 'tokyo' }]))");
    await S.runSettled(world, page, 'setMainGridColumns(10, true)');
    page.run('wallpaperBlur = 4');
    await S.runSettled(world, page, "saveWallpaperEffect('blur')");
    await S.runSettled(world, page, 'removeWallpaperAction()');
    await world.clock.advance(S.DEBOUNCE_MS + 100);

    const writes = localWrites(world);
    expect(writes.length).toBeGreaterThan(0);
    expect(writes.filter((w) => w.file === 'app.js')).toEqual([]);
    expect(writes.some((w) => w.file === 'store.js')).toBe(true);
  });
});
