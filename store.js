// Lithium data store, stage-1 skeleton (spec §4.3, §8.1; D19, P-L3).
//
// Owns reading the legacy `startpage_*` keys, the load status, the wallpaper
// preferences and the field-scoped write entry point. There are no locks and
// no new data keys yet (`lithium_data` / `lithium_sync` / `lithium_auth` come
// in later stages); the only extra key read is `lithium_quarantine`.
//
// Classic script, mounted as globalThis.LithiumStore (frozen) so loaders that
// use indirect eval see it. Loads after store-normalize.js, before firebase.js.
(function () {
  'use strict';

  // Legacy key of each synced field.
  const FIELD_KEYS = Object.freeze({
    items: 'startpage_items',
    engines: 'startpage_engines',
    selected_engine: 'startpage_selected_engine',
    clocks: 'startpage_clocks',
    grid_columns: 'startpage_grid_columns',
  });
  const WEATHER_CITIES_KEY = 'startpage_weather_cities';
  const WALLPAPER_KEY = 'startpage_wallpaper';
  const BLUR_KEY = 'startpage_wallpaper_blur';
  const DIM_KEY = 'startpage_wallpaper_dim';
  const QUARANTINE_KEY = 'lithium_quarantine';
  // Read only to tell "fresh install" from "existing user"; never written here.
  const FRESH_PROBE_KEYS = Object.freeze(['_fb_refresh', '_fb_edit_rev']);
  // What the old app.js migrateLegacyLocalStorage() moved out of localStorage.
  const LEGACY_LOCAL_STORAGE_KEYS = Object.freeze([
    ...Object.values(FIELD_KEYS), WALLPAPER_KEY, WEATHER_CITIES_KEY,
  ]);

  const MAX_BLUR = 20;
  const MAX_DIM = 80;

  // ---- storage area adapter -------------------------------------------------

  // Extension storage when available; otherwise (page opened outside the
  // extension) the `sp_`-prefixed localStorage adapter the old app.js had.
  function extensionArea() {
    const api = globalThis.browser ?? globalThis.chrome;
    return api?.storage?.local ?? null;
  }

  function localStorageOrNull() {
    try {
      return typeof localStorage === 'undefined' ? null : localStorage;
    } catch {
      return null;
    }
  }

  function readLegacyLocalStorage(keys) {
    const ls = localStorageOrNull();
    const result = {};
    if (!ls) return result;
    for (const k of keys) {
      let v = null;
      try { v = ls.getItem('sp_' + k); } catch { /* unreadable: treat as absent */ }
      if (v === null) continue;
      try { result[k] = JSON.parse(v); } catch { result[k] = v; }
    }
    return result;
  }

  function removeLegacyLocalStorage(keys) {
    const ls = localStorageOrNull();
    if (!ls) return;
    for (const k of keys) {
      try { ls.removeItem('sp_' + k); } catch { /* best effort */ }
    }
  }

  function getArea() {
    const area = extensionArea();
    if (area) {
      return {
        get: (keys) => area.get(keys),
        set: (obj) => area.set(obj),
        remove: (keys) => area.remove(keys),
      };
    }
    return {
      async get(keys) { return readLegacyLocalStorage(Array.isArray(keys) ? keys : [keys]); },
      async set(obj) {
        const ls = localStorageOrNull();
        if (!ls) throw new Error('storage unavailable');
        for (const [k, v] of Object.entries(obj)) ls.setItem('sp_' + k, JSON.stringify(v));
      },
      async remove(keys) { removeLegacyLocalStorage(Array.isArray(keys) ? keys : [keys]); },
    };
  }

  // ---- state ------------------------------------------------------------------

  const state = {
    load: 'loading',
    readOnly: false,
    readOnlyReason: null,
    quarantined: false,
    snapshot: Object.freeze({ fields: null }),
  };
  const listeners = new Set();
  let loading = null;

  function deepFreeze(value) {
    if (value && typeof value === 'object' && !Object.isFrozen(value)) {
      Object.freeze(value);
      for (const key of Object.keys(value)) deepFreeze(value[key]);
    }
    return value;
  }

  function freezeSnapshot(fields) {
    return Object.freeze({ fields: fields === null ? null : deepFreeze(LithiumNormalize.deepClone(fields)) });
  }

  function emit(event) {
    for (const listener of [...listeners]) {
      try { listener(event); } catch (err) { console.error('[Lithium] store listener failed:', err); }
    }
  }

  function status() {
    return {
      load: state.load,
      readOnly: state.readOnly,
      readOnlyReason: state.readOnlyReason,
      quarantined: state.quarantined,
    };
  }

  function snapshot() {
    return state.snapshot;
  }

  function subscribe(listener) {
    if (typeof listener !== 'function') throw new TypeError('LithiumStore.subscribe: listener must be a function');
    listeners.add(listener);
    return () => { listeners.delete(listener); };
  }

  // ---- load -------------------------------------------------------------------

  function isPlainObject(v) {
    return !!v && typeof v === 'object' && !Array.isArray(v);
  }

  // Port of app.js migrateLegacyLocalStorage (§8.1): move `sp_*` values into
  // extension storage only where the extension has none, and remove the
  // localStorage copies only after the write succeeded. Best effort (controller
  // ruling): an unreadable localStorage or a rejected migration write leaves the
  // sp_* copies untouched and the load continues; the next load retries. Only
  // the extension-storage get (the same storage as the main read) may throw out
  // of here, and the caller then treats it as a failed read.
  async function migrateLegacyLocalStorage(area) {
    if (!extensionArea() || !localStorageOrNull()) return;
    let legacyData;
    try {
      legacyData = readLegacyLocalStorage(LEGACY_LOCAL_STORAGE_KEYS);
    } catch (err) {
      console.warn('[Lithium] Failed to read legacy localStorage, skipping migration:', err);
      return;
    }
    const legacyKeys = Object.keys(legacyData);
    if (legacyKeys.length === 0) return;

    const current = await area.get(legacyKeys);
    const migrated = {};
    for (const key of legacyKeys) {
      if (typeof current[key] === 'undefined') migrated[key] = legacyData[key];
    }
    try {
      if (Object.keys(migrated).length > 0) await area.set(migrated);
    } catch (err) {
      console.warn('[Lithium] Legacy localStorage migration failed, keeping sp_ keys:', err);
      return;
    }
    removeLegacyLocalStorage(legacyKeys);
  }

  function hasNearbyWeatherCity(list, lat, lon) {
    for (const item of list) {
      if (item.type === 'weather' && item.city
        && Math.abs(item.city.lat - lat) < 0.0001 && Math.abs(item.city.lon - lon) < 0.0001) return true;
      if (Array.isArray(item.children) && hasNearbyWeatherCity(item.children, lat, lon)) return true;
    }
    return false;
  }

  // Port of the loadAll() weather-cities merge. Cities go through the same
  // numeric validation as weather items (§8.2): an unusable one is dropped and
  // reported (lossy) instead of being turned into a broken item.
  function mergeLegacyWeatherCities(items, cities) {
    const out = { items, added: false, dropped: 0 };
    for (const c of cities) {
      if (!isPlainObject(c) || !Number.isFinite(c.lat) || !Number.isFinite(c.lon)) {
        out.dropped += 1;
        continue;
      }
      if (hasNearbyWeatherCity(out.items, c.lat, c.lon)) continue;
      out.items = [...out.items, {
        id: LithiumNormalize.generateId(),
        type: 'weather',
        name: String(c.name ?? ''),
        size: '1x2',
        city: {
          name: c.name,
          lat: c.lat,
          lon: c.lon,
          tz: c.tz || 'auto',
          country: c.country || '',
          admin1: c.admin1 || '',
        },
      }];
      out.added = true;
    }
    return out;
  }

  function setReadFailed() {
    state.load = 'read-failed';
    state.readOnly = true;
    state.readOnlyReason = 'read-failed';
    state.snapshot = freezeSnapshot(null);
  }

  async function doLoad() {
    const area = getArea();
    let raw;
    try {
      await migrateLegacyLocalStorage(area);
      raw = await area.get([
        ...Object.values(FIELD_KEYS), WEATHER_CITIES_KEY, QUARANTINE_KEY, ...FRESH_PROBE_KEYS,
      ]);
    } catch (err) {
      console.warn('[Lithium] Failed to read storage, store is read-only:', err);
      setReadFailed();
      emit({ type: 'status' });
      return status();
    }
    raw = raw || {};

    const N = LithiumNormalize;
    const present = (key) => raw[key] !== undefined;
    const isFresh = !Object.values(FIELD_KEYS).some(present)
      && !present(WEATHER_CITIES_KEY) && !present(QUARANTINE_KEY)
      && !FRESH_PROBE_KEYS.some(present);

    const wasQuarantined = state.quarantined;
    state.readOnly = false;
    state.readOnlyReason = null;
    state.quarantined = present(QUARANTINE_KEY) && raw[QUARANTINE_KEY] !== null;

    if (isFresh) {
      state.load = 'fresh';
      state.snapshot = freezeSnapshot(N.normalize({}, 'local').fields);
    } else {
      state.load = 'ok';
      const input = {};
      for (const [name, key] of Object.entries(FIELD_KEYS)) input[name] = raw[key];
      const result = N.normalize(input, 'local');
      let fields = result.fields;
      let lossy = result.lossy;

      const legacyCities = Array.isArray(raw[WEATHER_CITIES_KEY]) ? raw[WEATHER_CITIES_KEY] : [];
      if (present(WEATHER_CITIES_KEY) && raw[WEATHER_CITIES_KEY] !== null && !Array.isArray(raw[WEATHER_CITIES_KEY])) {
        lossy = true;
      }
      const merge = mergeLegacyWeatherCities(fields.items, legacyCities);
      if (merge.dropped > 0) lossy = true;
      fields = { ...fields, items: merge.items };

      // Task 3 adds backup + quarantine. Until then a lossy normalization is
      // kept in memory only: persisting it would silently drop user data.
      if (!lossy) {
        const writes = {};
        for (const [name, key] of Object.entries(FIELD_KEYS)) {
          if (raw[key] === undefined) continue; // never materialize a missing key
          if (N.canonicalJson(raw[key]) !== N.canonicalJson(fields[name])) writes[key] = fields[name];
        }
        if (merge.added) writes[FIELD_KEYS.items] = fields.items;
        try {
          if (Object.keys(writes).length > 0) await area.set(writes);
          if (legacyCities.length > 0) await area.remove([WEATHER_CITIES_KEY]);
        } catch (err) {
          // Not fatal: the normalized view is still correct, the next load
          // repeats the write-back.
          console.warn('[Lithium] Failed to write back normalized data:', err);
        }
      }
      state.snapshot = freezeSnapshot(fields);
    }

    emit({ type: 'status' });
    if (state.quarantined !== wasQuarantined) emit({ type: 'quarantine' });
    return status();
  }

  function load() {
    if (!loading) {
      loading = doLoad().finally(() => { loading = null; });
    }
    return loading;
  }

  // ---- writes -----------------------------------------------------------------

  // Stage 1 only; stage 2 replaces this with mutations. Normalizes just the
  // fields present in `partial` and writes just their legacy keys, so a save
  // never rewrites fields the caller did not touch (review m11).
  async function saveFields(partial) {
    if (state.readOnly || (state.load !== 'ok' && state.load !== 'fresh')) return 'read-only';
    const N = LithiumNormalize;
    const input = {};
    const names = [];
    if (isPlainObject(partial)) {
      for (const name of N.SYNC_FIELDS) {
        if (partial[name] !== undefined) {
          input[name] = partial[name];
          names.push(name);
        }
      }
    }
    if (names.length === 0) return 'ok';

    const normalized = N.normalize(input, 'local').fields;
    const writes = {};
    for (const name of names) writes[FIELD_KEYS[name]] = normalized[name];
    try {
      await getArea().set(writes);
    } catch (err) {
      console.warn('[Lithium] Failed to save fields:', err);
      return 'write-failed';
    }
    const next = { ...state.snapshot.fields };
    for (const name of names) next[name] = normalized[name];
    state.snapshot = freezeSnapshot(next);
    return 'ok';
  }

  // ---- prefs (P-L3): independent of the data status ----------------------------

  function clampPref(value, max) {
    return Number.isFinite(value) ? Math.max(0, Math.min(max, value)) : 0;
  }

  const prefs = Object.freeze({
    async get() {
      const out = { wallpaper: null, blur: 0, dim: 0 };
      try {
        const data = await getArea().get([WALLPAPER_KEY, BLUR_KEY, DIM_KEY]);
        if (typeof data[WALLPAPER_KEY] === 'string' && data[WALLPAPER_KEY] !== '') out.wallpaper = data[WALLPAPER_KEY];
        if (typeof data[BLUR_KEY] === 'number') out.blur = clampPref(data[BLUR_KEY], MAX_BLUR);
        if (typeof data[DIM_KEY] === 'number') out.dim = clampPref(data[DIM_KEY], MAX_DIM);
      } catch (err) {
        console.warn('[Lithium] Failed to read preferences:', err);
        return { wallpaper: null, blur: 0, dim: 0 };
      }
      return out;
    },

    async set(partial) {
      const area = getArea();
      const writes = {};
      let removeWallpaper = false;
      if (isPlainObject(partial)) {
        if (partial.wallpaper !== undefined) {
          if (partial.wallpaper) writes[WALLPAPER_KEY] = partial.wallpaper;
          else removeWallpaper = true;
        }
        if (partial.blur !== undefined) writes[BLUR_KEY] = clampPref(partial.blur, MAX_BLUR);
        if (partial.dim !== undefined) writes[DIM_KEY] = clampPref(partial.dim, MAX_DIM);
      }
      try {
        if (Object.keys(writes).length > 0) await area.set(writes);
        if (removeWallpaper) await area.remove(WALLPAPER_KEY);
      } catch (err) {
        console.warn('[Lithium] Failed to save preferences:', err);
        return 'write-failed';
      }
      return 'ok';
    },
  });

  globalThis.LithiumStore = Object.freeze({
    load,
    status,
    snapshot,
    saveFields,
    prefs,
    subscribe,
  });
})();
