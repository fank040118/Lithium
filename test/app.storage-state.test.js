import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { loadAppModule } from './helpers/loadAppModule.js';
import { loadStoreModule } from './helpers/loadStoreModule.js';
import { createMockChromeStorage } from './helpers/mockChromeStorage.js';
import { seedStoreRecords } from './helpers/seedStoreRecords.js';
import { installAppDomFixture } from './helpers/appDomFixture.js';

// Batch 2, Task 1: storage/state — markSyncedDataChanged, loadAll, save*.
//
// Closure-private `let` state (items/customEngines/...) cannot be set
// externally, so loadAll() is the state-populator: we mock
// chrome.storage.local BEFORE loadAppModule() (which also re-evaluates the
// real store.js, so every call starts with a fresh LithiumStore; the store
// reads chrome.storage lazily), then `await app.loadAll()` to drive state, and
// observe via save* probes or the batch-1 no-arg probe getMainGridMaxWidth().
// Stage 1 Task 4: app.js persists through LithiumStore only (spec §9 stage 1).
// Stage 2 Task 11: the store loads lithium_data (seeded with seedStoreRecords; legacy startpage_*
// keys are migrated once and then only read, D20), the data globals are a read-only mirror of the
// snapshot, and the write entries commit LithiumMutations mutators (runCommit).

describe('app.js storage/state (batch 2, task 1)', () => {
  let app;
  let cs;

  beforeEach(() => {
    // i18n stub: getDefaultData() resolves the folder name through t().
    globalThis.t = vi.fn((key) => key);
    cs = createMockChromeStorage({});
    globalThis.chrome = { storage: { local: cs.storage.local } };
    // A non-ok write re-renders the page from the store (reportCommitResult), so the page DOM exists.
    installAppDomFixture();
    app = loadAppModule();
  });

  afterEach(() => {
    delete globalThis.chrome;
    delete globalThis.markLocalCloudDataChanged;
    delete globalThis.LithiumWeather;
    delete globalThis.t;
    localStorage.clear();
    document.body.innerHTML = '';
    vi.restoreAllMocks();
  });

  describe('markSyncedDataChanged', () => {
    it('no-op when globalThis.markLocalCloudDataChanged is not a function', async () => {
      // No mock installed; should resolve without throwing or calling anything.
      await expect(app.markSyncedDataChanged()).resolves.toBeUndefined();
      expect(globalThis.markLocalCloudDataChanged).toBeUndefined();
    });

    it('delegates to globalThis.markLocalCloudDataChanged with options', async () => {
      const mock = vi.fn().mockResolvedValue();
      globalThis.markLocalCloudDataChanged = mock;

      await app.markSyncedDataChanged({ reason: 'edit' });

      expect(mock).toHaveBeenCalledTimes(1);
      expect(mock).toHaveBeenCalledWith({ reason: 'edit' });
    });

    // §9 stage 1 / D11: the check is the store's read-only status now, not the old storageLoadFailed flag.
    it('returns early without marking when the store is read-only (failed read)', async () => {
      vi.spyOn(cs.storage.local, 'get').mockRejectedValue(new Error('read failed'));
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      const mock = vi.fn().mockResolvedValue();
      globalThis.markLocalCloudDataChanged = mock;
      await app.loadAll();

      await app.markSyncedDataChanged({ reason: 'edit' });

      expect(mock).not.toHaveBeenCalled();
    });

    it('propagates rejection from markLocalCloudDataChanged', async () => {
      const mock = vi.fn().mockRejectedValue(new Error('sync failed'));
      globalThis.markLocalCloudDataChanged = mock;

      await expect(app.markSyncedDataChanged()).rejects.toThrow('sync failed');
      expect(mock).toHaveBeenCalledTimes(1);
    });
  });

  // migrateLegacyLocalStorage moved into LithiumStore.load() (stage 1 Task 4, spec §8.1); its cases (migrate
  // when absent, never overwrite, weather-cities key, removal after a successful write, no-op without extension
  // storage) are covered in test/store.load.test.js ("sp_ localStorage migration (§8.1)").

  const seed = (fields) => Object.assign(cs._data, seedStoreRecords(fields));
  const stored = () => cs._data.lithium_data.fields;

  describe('loadAll', () => {
    it('empty storage -> defaults: 3 default engines, selectedEngineId="google", mainGridColumns=8, one fresh record write', async () => {
      const setSpy = vi.spyOn(cs.storage.local, 'set');

      await app.loadAll();

      // The fresh row writes its record (and lithium_migration) once, under the data lock.
      expect(setSpy).toHaveBeenCalledTimes(1);
      expect(Object.keys(setSpy.mock.calls[0][0])).toEqual(expect.arrayContaining(['lithium_data', 'lithium_migration']));
      expect(app.getAllEngines()).toHaveLength(3);
      expect(app.getSelectedEngine().id).toBe('google');
      // mainGridColumns=8 -> 8*80 + 7*16 = 752.
      expect(app.getMainGridMaxWidth()).toBe(752);
    });

    it('a legacy item with an invalid size is migrated as 1x1', async () => {
      cs._data.startpage_items = [{ id: '1', type: 'link', size: '9x9' }];

      await app.loadAll();

      // The shape normalization also fills a string `name` (renderIcon reads name.charAt(0)).
      expect(stored().items).toEqual([{ id: '1', type: 'link', name: '', size: '1x1' }]);
      // The legacy key is only read (D20).
      expect(cs._data.startpage_items).toEqual([{ id: '1', type: 'link', size: '9x9' }]);
    });

    it('loads custom engines + selectedEngineId from the record', async () => {
      seed({ engines: [{ id: 'ddg', name: 'DuckDuckGo', url: 'u' }], selected_engine: 'ddg' });

      await app.loadAll();

      expect(app.getAllEngines()).toHaveLength(4);
      expect(app.getSelectedEngine().id).toBe('ddg');
    });

    it('falls back to DEFAULT_ENGINES[0] when selectedEngineId is invalid', async () => {
      cs._data.startpage_selected_engine = 'nope';

      await app.loadAll();

      expect(app.getSelectedEngine().id).toBe('google');
    });

    // Wallpaper is a preference now (P-L3): loaded by loadPrefs(), not by loadAll(); a stored string only.
    it('loads the wallpaper through loadPrefs and saveWallpaper persists it', async () => {
      cs._data.startpage_wallpaper = 'data:image/png;base64,abc';

      await app.loadAll();
      await app.loadPrefs();
      await app.saveWallpaper();

      expect(cs._data.startpage_wallpaper).toBe('data:image/png;base64,abc');
    });

    it('loadPrefs clamps blur/dim and ignores a non-string wallpaper', async () => {
      cs._data.startpage_wallpaper = { data: 'abc' };
      cs._data.startpage_wallpaper_blur = 99;
      cs._data.startpage_wallpaper_dim = 'x';

      await app.loadPrefs();

      await app.saveWallpaperEffect('blur');
      await app.saveWallpaperEffect('dim');
      expect(cs._data.startpage_wallpaper_blur).toBe(20);
      expect(cs._data.startpage_wallpaper_dim).toBe(0);
    });

    // The store's normalization (overview P1: legacy `{ tz, city }` is a shape-only change, a missing id is
    // generated) produces the migrated shape, so the clock carries an id.
    it('migrates legacy clock entries (strips city, infers key, adds an id)', async () => {
      cs._data.startpage_clocks = [{ tz: 'Asia/Shanghai', city: '上海' }];

      await app.loadAll();

      expect(stored().clocks).toEqual([{ id: expect.any(String), tz: 'Asia/Shanghai', key: 'beijing' }]);
    });

    it('mainGridColumns=10 -> getMainGridMaxWidth===944', async () => {
      seed({ grid_columns: 10 });

      await app.loadAll();

      expect(app.getMainGridMaxWidth()).toBe(944);
    });

    it('mainGridColumns=99 -> clamped to 12 -> getMainGridMaxWidth===1136', async () => {
      cs._data.startpage_grid_columns = 99;

      await app.loadAll();

      expect(app.getMainGridMaxWidth()).toBe(1136);
    });

    it('migrates legacy weather cities into items (the legacy key is left alone, D20)', async () => {
      cs._data.startpage_weather_cities = [
        { name: '北京', lat: 39.9, lon: 116.4, tz: 'Asia/Shanghai', country: 'CN', admin1: 'Beijing' },
      ];

      await app.loadAll();

      expect(stored().items.some(i => i.type === 'weather' && i.city.lat === 39.9 && i.city.lon === 116.4)).toBe(true);
      expect(cs._data.startpage_weather_cities).toHaveLength(1);
    });

    it('does not re-push a weather city whose coords already exist in items', async () => {
      cs._data.startpage_items = [
        { id: 'w1', type: 'weather', name: '北京', size: '1x2', city: { name: '北京', lat: 39.9, lon: 116.4, tz: 'Asia/Shanghai', country: 'CN', admin1: 'Beijing' } },
      ];
      cs._data.startpage_weather_cities = [
        { name: '北京', lat: 39.9, lon: 116.4, tz: 'Asia/Shanghai', country: 'CN', admin1: 'Beijing' },
      ];

      await app.loadAll();

      expect(stored().items.filter(i => i.type === 'weather')).toHaveLength(1);
    });
  });

  // ---- save* persistence (stage 2 Task 11: commits through runCommit) ----
  // Closure state is populated via loadAll() (see file header note). saveWallpaper and
  // saveWallpaperEffect deliberately do NOT call markSyncedDataChanged.

  describe('item commits', () => {
    it('an item edit that changes nothing commits nothing and marks nothing (D3)', async () => {
      seed({ items: [{ id: '1', type: 'link', name: '', size: '1x1' }] });
      const markMock = vi.fn().mockResolvedValue();
      globalThis.markLocalCloudDataChanged = markMock;
      await app.loadAll();
      const setSpy = vi.spyOn(cs.storage.local, 'set');

      expect((await app.runCommit(globalThis.LithiumMutations.setItemFields('1', { name: '' }))).status).toBe('unchanged');

      expect(setSpy).not.toHaveBeenCalled();
      expect(markMock).not.toHaveBeenCalled();
    });
  });

  describe('runCommit', () => {
    it('commits a mutator and marks the sync change once on ok (ruling F10)', async () => {
      seed({ engines: [{ id: 'x', name: 'X', url: 'u' }] });
      const markMock = vi.fn().mockResolvedValue();
      globalThis.markLocalCloudDataChanged = markMock;
      await app.loadAll();

      expect((await app.runCommit(globalThis.LithiumMutations.selectEngine('x'))).status).toBe('ok');

      expect(stored().selected_engine).toBe('x');
      expect(stored().engines).toEqual([{ id: 'x', name: 'X', url: 'u' }]);
      expect(markMock).toHaveBeenCalledTimes(1);
    });

    it('a mutator aborted with target-missing toasts store.toast.targetMissing and marks nothing', async () => {
      seed({});
      const markMock = vi.fn().mockResolvedValue();
      globalThis.markLocalCloudDataChanged = markMock;
      const toastSpy = vi.spyOn(globalThis, 'showToast').mockImplementation(() => {});
      await app.loadAll();

      const result = await app.runCommit(globalThis.LithiumMutations.deleteEngine('gone'));

      expect(result).toMatchObject({ status: 'aborted', reason: 'target-missing' });
      expect(toastSpy).toHaveBeenCalledWith('store.toast.targetMissing', 'error');
      expect(markMock).not.toHaveBeenCalled();
    });
  });

  describe('reportCommitResult (ruling F22)', () => {
    let toastSpy;
    beforeEach(async () => {
      seed({});
      await app.loadAll();
      toastSpy = vi.spyOn(globalThis, 'showToast').mockImplementation(() => {});
      vi.spyOn(console, 'warn').mockImplementation(() => {});
    });

    it.each([
      ['stale', null], ['unchanged', null],
      ['lock-timeout', 'store.toast.busy'], ['lock-lost', 'store.toast.busy'],
      ['write-failed', 'store.toast.writeFailed'],
      ['quarantined-lossy', 'store.toast.writeFailed'],
    ])('%s -> %s', (status, key) => {
      app.reportCommitResult({ status });
      if (key) expect(toastSpy).toHaveBeenCalledWith(key, 'error');
      else expect(toastSpy).not.toHaveBeenCalled();
    });

    it.each([
      ['target-missing', 'store.toast.targetMissing'], ['parent-missing', 'store.toast.targetMissing'],
      ['precondition-failed', 'store.toast.writeFailed'], ['mutator-threw', 'store.toast.writeFailed'],
    ])('aborted %s -> %s', (reason, key) => {
      app.reportCommitResult({ status: 'aborted', reason });
      expect(toastSpy).toHaveBeenCalledWith(key, 'error');
    });

    it('write-unknown asks in the store dialog instead of a toast (Task 11b)', () => {
      app.reportCommitResult({ status: 'write-unknown', cid: 'c-unknown' });
      expect(toastSpy).not.toHaveBeenCalled();
      expect(document.getElementById('store-dialog-overlay').classList.contains('hidden')).toBe(false);
    });

    it('accepts a bare status string (prefs.set)', () => {
      app.reportCommitResult('lock-timeout');
      expect(toastSpy).toHaveBeenCalledWith('store.toast.busy', 'error');
    });
  });

  describe('saveWallpaper', () => {
    it('when wallpaper is truthy, persists it and does NOT call markSyncedDataChanged', async () => {
      cs._data.startpage_wallpaper = 'data:image/png;base64,abc';
      const markMock = vi.fn().mockResolvedValue();
      globalThis.markLocalCloudDataChanged = markMock;

      await app.loadAll();
      await app.loadPrefs();
      await app.saveWallpaper();

      expect(cs._data.startpage_wallpaper).toBe('data:image/png;base64,abc');
      expect(markMock).not.toHaveBeenCalled();
    });

    it('when wallpaper is null, removes the startpage_wallpaper key', async () => {
      // Empty storage -> loadAll leaves wallpaper null.
      const removeSpy = vi.spyOn(cs.storage.local, 'remove');
      const markMock = vi.fn().mockResolvedValue();
      globalThis.markLocalCloudDataChanged = markMock;

      await app.loadAll();
      await app.saveWallpaper();

      expect(removeSpy).toHaveBeenCalledWith('startpage_wallpaper');
      expect(cs._data.startpage_wallpaper).toBeUndefined();
      expect(markMock).not.toHaveBeenCalled();
    });
  });

  describe('saveWallpaperEffect', () => {
    // Known limitation: wallpaperBlur/wallpaperDim are closure-private with no
    // public setter, so only the default {0, 0} state is testable here.
    it('persists only the given key (blur=0), does NOT call markSyncedDataChanged', async () => {
      const markMock = vi.fn().mockResolvedValue();
      globalThis.markLocalCloudDataChanged = markMock;

      await app.loadAll();
      await app.saveWallpaperEffect('blur');

      expect(cs._data.startpage_wallpaper_blur).toBe(0);
      expect(cs._data).not.toHaveProperty('startpage_wallpaper_dim');
      expect(markMock).not.toHaveBeenCalled();
    });
  });

  describe('getAllEngines', () => {
    it('default (empty storage) -> 3 defaults (google/bing/duckduckgo), not same ref as DEFAULT_ENGINES', async () => {
      await app.loadAll();

      const engines = app.getAllEngines();
      expect(engines).toHaveLength(3);
      expect(engines.map(e => e.id)).toEqual(['google', 'bing', 'duckduckgo']);
      // Spread copy: not the same array reference as the closure's DEFAULT_ENGINES.
      // Two calls return distinct array instances.
      expect(app.getAllEngines()).not.toBe(engines);
    });

    it('with custom engines -> defaults + custom appended', async () => {
      seed({ engines: [{ id: 'x', name: 'X', url: 'u' }] });

      await app.loadAll();

      const engines = app.getAllEngines();
      expect(engines).toHaveLength(4);
      expect(engines[3]).toEqual({ id: 'x', name: 'X', url: 'u' });
    });
  });

  describe('getSelectedEngine', () => {
    it('default -> DEFAULT_ENGINES[0] (google)', async () => {
      await app.loadAll();

      expect(app.getSelectedEngine().id).toBe('google');
    });

    it('selected custom engine -> returns that engine', async () => {
      seed({ engines: [{ id: 'x', name: 'X', url: 'u' }], selected_engine: 'x' });

      await app.loadAll();

      expect(app.getSelectedEngine()).toEqual({ id: 'x', name: 'X', url: 'u' });
    });

    it('invalid selectedEngineId -> falls back to DEFAULT_ENGINES[0]', async () => {
      cs._data.startpage_selected_engine = 'nope';

      await app.loadAll();

      expect(app.getSelectedEngine().id).toBe('google');
    });
  });

  // ---- Batch 2, Task 3: weather cross-module + grid-columns coordinator ----
  // pruneWeatherCache / fetchWeatherForAllCities reach out to a free var
  // `LithiumWeather` (resolved against globalThis). updateGridColumnsControls
  // touches light-DOM controls. setMainGridColumns previews through
  // applyMainGridColumns / updateGridItemSizes or commits; because app.js is
  // loaded via sloppy indirect eval, those function declarations attach to
  // globalThis, so reassigning globalThis.<name> = vi.fn() AFTER loadAppModule
  // intercepts the internal calls. Closure mainGridColumns is observed via the
  // no-arg probe getMainGridMaxWidth() (8->752, 10->944, 12->1136).

  describe('pruneWeatherCache', () => {
    it('no-op (no throw) when LithiumWeather is undefined and items empty', async () => {
      expect(globalThis.LithiumWeather).toBeUndefined();
      await app.loadAll();

      await expect(app.pruneWeatherCache()).resolves.toBeUndefined();
    });

    it('calls LithiumWeather.pruneCache with the city array derived from weather items', async () => {
      const pruneCache = vi.fn();
      globalThis.LithiumWeather = { pruneCache };
      cs._data.startpage_items = [
        { id: 'w', type: 'weather', size: '1x1', city: { name: '北京', lat: 39.9, lon: 116.4, tz: 'Asia/Shanghai' } },
      ];

      await app.loadAll();
      await app.pruneWeatherCache();

      expect(pruneCache).toHaveBeenCalledTimes(1);
      expect(pruneCache).toHaveBeenCalledWith([
        { name: '北京', lat: 39.9, lon: 116.4, tz: 'Asia/Shanghai' },
      ]);
    });

    it('calls pruneCache with an empty array when items contain no weather item', async () => {
      const pruneCache = vi.fn();
      globalThis.LithiumWeather = { pruneCache };
      cs._data.startpage_items = [{ id: 'l', type: 'link', size: '1x1' }];

      await app.loadAll();
      await app.pruneWeatherCache();

      expect(pruneCache).toHaveBeenCalledTimes(1);
      expect(pruneCache).toHaveBeenCalledWith([]);
    });
  });

  describe('fetchWeatherForAllCities', () => {
    it('empty items -> returns [] and does not touch LithiumWeather', async () => {
      const getForecastForCities = vi.fn();
      globalThis.LithiumWeather = { getForecastForCities };

      await app.loadAll();
      const result = await app.fetchWeatherForAllCities();

      expect(result).toEqual([]);
      expect(getForecastForCities).not.toHaveBeenCalled();
    });

    it('LithiumWeather undefined + weather item -> returns [] and warns without throwing', async () => {
      expect(globalThis.LithiumWeather).toBeUndefined();
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      cs._data.startpage_items = [
        { id: 'w', type: 'weather', size: '1x1', city: { name: 'x', lat: 1, lon: 2, tz: 'auto' } },
      ];

      await app.loadAll();
      const result = await app.fetchWeatherForAllCities();

      expect(result).toEqual([]);
      expect(warnSpy).toHaveBeenCalledTimes(1);
    });

    it('LithiumWeather.getForecastForCities resolves -> returns its result, called once with cities', async () => {
      const getForecastForCities = vi.fn().mockResolvedValue(['forecast1', 'forecast2']);
      globalThis.LithiumWeather = { getForecastForCities };
      cs._data.startpage_items = [
        { id: 'w', type: 'weather', size: '1x1', city: { name: '北京', lat: 39.9, lon: 116.4, tz: 'Asia/Shanghai' } },
      ];

      await app.loadAll();
      const result = await app.fetchWeatherForAllCities();

      expect(result).toEqual(['forecast1', 'forecast2']);
      expect(getForecastForCities).toHaveBeenCalledTimes(1);
      expect(getForecastForCities).toHaveBeenCalledWith([
        { name: '北京', lat: 39.9, lon: 116.4, tz: 'Asia/Shanghai' },
      ]);
    });

    it('getForecastForCities rejects -> catch returns [] and warns without throwing', async () => {
      const getForecastForCities = vi.fn().mockRejectedValue(new Error('boom'));
      globalThis.LithiumWeather = { getForecastForCities };
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      cs._data.startpage_items = [
        { id: 'w', type: 'weather', size: '1x1', city: { name: 'x', lat: 1, lon: 2, tz: 'auto' } },
      ];

      await app.loadAll();
      const result = await app.fetchWeatherForAllCities();

      expect(result).toEqual([]);
      expect(warnSpy).toHaveBeenCalledTimes(1);
    });
  });

  describe('updateGridColumnsControls', () => {
    it('writes mainGridColumns into the slider value and text label', async () => {
      document.body.innerHTML = '<input id="grid-columns-range"><span id="grid-columns-value"></span>';
      cs._data.startpage_grid_columns = 10;

      await app.loadAll();
      app.updateGridColumnsControls();

      expect(document.querySelector('#grid-columns-range').value).toBe('10');
      expect(document.querySelector('#grid-columns-value').textContent).toBe('10');
    });

    it('empty body (controls absent) -> no throw (if-null guards)', async () => {
      document.body.innerHTML = '';
      await app.loadAll();

      expect(() => app.updateGridColumnsControls()).not.toThrow();
    });
  });

  describe('setMainGridColumns', () => {
    // Stage 2 Task 11: persist=false only previews (the mirror keeps the stored value, spec §4.4
    // "continuous controls commit when the operation ends"); persist=true commits the value and the
    // page follows the store's data event.
    let applyMainGridColumns, updateGridItemSizes;

    beforeEach(async () => {
      seed({ grid_columns: 8 });
      await app.loadAll();
      applyMainGridColumns = vi.fn();
      updateGridItemSizes = vi.fn();
      globalThis.applyMainGridColumns = applyMainGridColumns;
      globalThis.updateGridItemSizes = updateGridItemSizes;
    });

    afterEach(() => {
      delete globalThis.applyMainGridColumns;
      delete globalThis.updateGridItemSizes;
    });

    it('value=10, persist=false: previews 10, commits nothing, the mirror keeps 8', async () => {
      const setSpy = vi.spyOn(cs.storage.local, 'set');
      await app.setMainGridColumns(10, false);

      expect(applyMainGridColumns).toHaveBeenCalledWith(10);
      expect(updateGridItemSizes).toHaveBeenCalledTimes(1);
      expect(setSpy).not.toHaveBeenCalled();
      expect(app.getMainGridMaxWidth()).toBe(752);
    });

    it('value=8 (= stored), persist=false: the preview shows the stored value, nothing is committed', async () => {
      const setSpy = vi.spyOn(cs.storage.local, 'set');
      await app.setMainGridColumns(8, false);

      expect(applyMainGridColumns).toHaveBeenCalledWith(8);
      expect(setSpy).not.toHaveBeenCalled();
      expect(app.getMainGridMaxWidth()).toBe(752);
    });

    it("value='15', persist=false: the preview is clamped to 12", async () => {
      await app.setMainGridColumns('15', false);
      expect(applyMainGridColumns).toHaveBeenCalledWith(12);
    });

    it('value=10, persist=true: commits grid_columns 10 and marks the sync change', async () => {
      const markMock = vi.fn().mockResolvedValue();
      globalThis.markLocalCloudDataChanged = markMock;

      expect((await app.setMainGridColumns(10, true)).status).toBe('ok');

      expect(stored().grid_columns).toBe(10);
      expect(markMock).toHaveBeenCalledTimes(1);
    });

    it("value='abc', persist=true: clamped to the default 8, an unchanged commit writes nothing", async () => {
      const setSpy = vi.spyOn(cs.storage.local, 'set');
      expect((await app.setMainGridColumns('abc', true)).status).toBe('unchanged');
      expect(setSpy).not.toHaveBeenCalled();
    });
  });

  // ---- Storage failure firewall, rewritten for stage 1 (spec §9 stage 1, §10.4, D11) ----
  // P2 Task 3 used to raise `storageLoadFailed` in loadAll(), rethrow the error and let init() fall back
  // to in-memory defaults. Stage 1 removes both the flag and the fallback: LithiumStore.load() never
  // rejects, a failed read leaves the store read-only (§4.3 read-failed), loadAll() resolves with the
  // globals left empty (no default shortcuts), and every save is refused with a once-per-page toast.
  // A read-only page is never lifted by firebase.js (D11); stage 1 Task 5 removed the
  // isStorageLoadFailed / markStorageLoadRecovered hooks, firebase.js reads LithiumStore.status().

  describe('storage failure firewall (stage 1: read-failed)', () => {
    it('loadAll resolves with empty globals and no defaults after a failed read', async () => {
      vi.spyOn(cs.storage.local, 'get').mockRejectedValue(new Error('read failed'));
      vi.spyOn(console, 'warn').mockImplementation(() => {});

      await expect(app.loadAll()).resolves.toBeUndefined();

      expect(globalThis.LithiumStore.status()).toMatchObject({ load: 'read-failed', readOnly: true });
      expect(app.getAllEngines()).toHaveLength(3); // only the built-in engines
      expect(app.getMainGridMaxWidth()).toBe(752); // default column count, nothing taken from storage
      expect(app.getDisplayClocks()).toHaveLength(1); // Q14: display-time default only; the page tests cover items
    });

    it('blocks storage writes and sync marking after a failed loadAll()', async () => {
      vi.spyOn(cs.storage.local, 'get').mockRejectedValue(new Error('read failed'));
      const setSpy = vi.spyOn(cs.storage.local, 'set');
      const markMock = vi.fn().mockResolvedValue();
      globalThis.markLocalCloudDataChanged = markMock;
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      vi.spyOn(globalThis, 'showToast').mockImplementation(() => {});

      await app.loadAll();

      await app.runCommit(globalThis.LithiumMutations.setItemFields('1', { name: 'x' }));
      await app.setMainGridColumns(10, true);
      await app.markSyncedDataChanged({ reason: 'edit' });

      expect(setSpy).not.toHaveBeenCalled();
      expect(markMock).not.toHaveBeenCalled();
    });

    it('a later loadAll() whose read succeeds makes the store writable again', async () => {
      seed({ grid_columns: 8 });
      vi.spyOn(cs.storage.local, 'get').mockRejectedValueOnce(new Error('read failed'));
      const setSpy = vi.spyOn(cs.storage.local, 'set');
      const markMock = vi.fn().mockResolvedValue();
      globalThis.markLocalCloudDataChanged = markMock;
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      vi.spyOn(globalThis, 'showToast').mockImplementation(() => {});

      await app.loadAll();

      // Still blocked right after the failed load.
      await app.setMainGridColumns(10, true);
      expect(setSpy).not.toHaveBeenCalled();
      expect(markMock).not.toHaveBeenCalled();

      // The once-mock is consumed; this load falls through to the real mock implementation.
      await expect(app.loadAll()).resolves.toBeUndefined();
      await app.setMainGridColumns(10, true);

      expect(setSpy).toHaveBeenCalledTimes(1);
      expect(markMock).toHaveBeenCalledTimes(1);
      expect(stored().grid_columns).toBe(10);
    });

    it('reports the firewall state, warns, and toasts read-only once across repeated blocked writes', async () => {
      vi.spyOn(cs.storage.local, 'get').mockRejectedValue(new Error('read failed'));
      const setSpy = vi.spyOn(cs.storage.local, 'set');
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const toastSpy = vi.spyOn(globalThis, 'showToast').mockImplementation(() => {});

      await app.loadAll();

      // The state firebase.js reads to gate every sync task (stage 1 Task 5: status().readOnly).
      expect(globalThis.LithiumStore.status().readOnly).toBe(true);

      await app.runCommit(globalThis.LithiumMutations.setItemFields('1', { name: 'x' }));
      await app.runCommit(globalThis.LithiumMutations.setItemFields('1', { name: 'x' }));

      expect(setSpy).not.toHaveBeenCalled();
      expect(warnSpy).toHaveBeenCalledWith(
        '[Lithium] Storage write skipped: the store is read-only, not overwriting stored data.',
      );
      // The user-visible warning fires once; a second blocked write stays quiet.
      expect(toastSpy).toHaveBeenCalledTimes(1);
      expect(toastSpy).toHaveBeenCalledWith('toast.syncStorageReadOnly', 'error');
    });

    // D11: the old hook lifted the firewall after a cloud landing. A read-only page never lands, and
    // stage 1 Task 5 removed both hooks: nothing outside a reload lifts read-only.
    it('the firewall hooks are gone and nothing lifts read-only', async () => {
      vi.spyOn(cs.storage.local, 'get').mockRejectedValue(new Error('read failed'));
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      vi.spyOn(globalThis, 'showToast').mockImplementation(() => {});

      await app.loadAll();
      expect(globalThis.LithiumStore.status().readOnly).toBe(true);

      expect(globalThis.markStorageLoadRecovered).toBeUndefined();
      expect(globalThis.isStorageLoadFailed).toBeUndefined();

      expect(globalThis.LithiumStore.status().readOnly).toBe(true);
      const setSpy = vi.spyOn(cs.storage.local, 'set');
      await app.runCommit(globalThis.LithiumMutations.setItemFields('1', { name: 'x' }));
      expect(setSpy).not.toHaveBeenCalled();
    });

    it('a rejected write toasts store.toast.writeFailed and does not mark a sync change', async () => {
      seed({ grid_columns: 8 });
      const markMock = vi.fn().mockResolvedValue();
      globalThis.markLocalCloudDataChanged = markMock;
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      vi.spyOn(console, 'error').mockImplementation(() => {});
      const toastSpy = vi.spyOn(globalThis, 'showToast').mockImplementation(() => {});
      await app.loadAll();
      vi.spyOn(cs.storage.local, 'set').mockRejectedValue(new Error('quota'));

      await app.setMainGridColumns(10, true);

      expect(toastSpy).toHaveBeenCalledWith('store.toast.writeFailed', 'error');
      expect(markMock).not.toHaveBeenCalled();
    });

    describe('localStorage branch (no chrome.storage)', () => {
      let appNoChrome;
      beforeEach(() => {
        delete globalThis.chrome;
        appNoChrome = loadAppModule();
      });

      // Original P2 Task 3 safety test, adapted to the store: an unreadable localStorage is read-failed (§4.3)
      // and later edits never reach setItem.
      it('blocks localStorage writes after a failed loadAll()', async () => {
        // jsdom's localStorage is a Proxy: spying on the instance does not
        // intercept, so target the shared Storage prototype instead.
        vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
          throw new Error('legacy read failed');
        });
        const setItemSpy = vi.spyOn(Storage.prototype, 'setItem');
        vi.spyOn(console, 'warn').mockImplementation(() => {});
        vi.spyOn(globalThis, 'showToast').mockImplementation(() => {});

        await appNoChrome.loadAll();
        expect(globalThis.LithiumStore.status()).toMatchObject({ load: 'read-failed', readOnly: true });

        await appNoChrome.runCommit(globalThis.LithiumMutations.setItemFields('1', { name: 'x' }));

        expect(setItemSpy).not.toHaveBeenCalled();
      });

      // Stage 2 (Task 7 hand-off): a page outside the extension (e.g. opened as file://) has no
      // lock broker, so the store is lock-unavailable: data is shown, nothing is ever written.
      it('without the extension the page is read-only (lock-unavailable) and writes nothing', async () => {
        // The production lock client (no test double): without a runtime there is no broker.
        loadStoreModule({ storage: undefined, lockClient: null });
        delete globalThis.chrome;
        appNoChrome = loadAppModule({ keepStore: true });
        const markMock = vi.fn().mockResolvedValue();
        globalThis.markLocalCloudDataChanged = markMock;
        vi.spyOn(console, 'warn').mockImplementation(() => {});
        vi.spyOn(console, 'debug').mockImplementation(() => {});
        const toastSpy = vi.spyOn(globalThis, 'showToast').mockImplementation(() => {});
        const setItemSpy = vi.spyOn(Storage.prototype, 'setItem');

        await appNoChrome.loadAll();
        expect(globalThis.LithiumStore.status()).toMatchObject({ readOnly: true, readOnlyReason: 'lock-unavailable' });
        expect(appNoChrome.getAllEngines()).toHaveLength(3); // the defaults are shown

        await appNoChrome.setMainGridColumns(10, true);

        expect(setItemSpy).not.toHaveBeenCalled();
        // The read-only reason table (Task 11b): lock-unavailable has its own copy.
        expect(toastSpy).toHaveBeenCalledWith(globalThis.t('store.toast.lockUnavailable'), 'error');
        expect(markMock).not.toHaveBeenCalled();
      });
    });
  });
});
