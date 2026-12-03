// Lithium data store, stage-1 skeleton (spec §4.3, §8.1; D19, P-L3).
//
// Owns reading the legacy `startpage_*` keys, the load status, the wallpaper
// preferences and the field-scoped write entry point. There are no locks and
// no new data keys yet (`lithium_data` / `lithium_sync` / `lithium_auth` come
// in later stages); the only extra keys are `lithium_quarantine` and the
// `lithium_backup_<ms>` copies written before any lossy data is rewritten (§6.7).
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
  const BACKUP_PREFIX = 'lithium_backup_';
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

  // `strict` (the main read outside the extension, where sp_ keys ARE the storage):
  // a throwing getItem propagates so load() ends in read-failed (spec §4.3) instead of
  // looking like an empty install that the first edit would overwrite. The best-effort
  // migration path reads non-strict: an unreadable key is just not migrated.
  function readLegacyLocalStorage(keys, { strict = false } = {}) {
    const ls = localStorageOrNull();
    const result = {};
    if (!ls) return result;
    for (const k of keys) {
      let v = null;
      if (strict) {
        v = ls.getItem('sp_' + k);
      } else {
        try { v = ls.getItem('sp_' + k); } catch { /* unreadable: treat as absent */ }
      }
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
      async get(keys) { return readLegacyLocalStorage(Array.isArray(keys) ? keys : [keys], { strict: true }); },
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
    quarantineRecord: null,
    snapshot: Object.freeze({ fields: null }),
  };
  const listeners = new Set();
  let loading = null;
  let lastBackupMs = 0;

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

  // ---- quarantine (§6.7, D12; overview P11) -----------------------------------

  // Reads a stored `lithium_quarantine` value into the public record shape.
  // Fail closed: a malformed record still quarantines (consent stays null)
  // instead of silently lifting the pause.
  function parseQuarantine(value) {
    if (value === undefined || value === null) return null;
    const src = isPlainObject(value) ? value : {};
    const consent = isPlainObject(src.consent) && typeof src.consent.rawHash === 'string'
      ? { at: src.consent.at, rawHash: src.consent.rawHash }
      : null;
    return deepFreeze({
      origin: src.origin === 'cloud' ? 'cloud' : 'local',
      droppedCount: Number.isFinite(src.droppedCount) ? src.droppedCount : 0,
      backupKey: typeof src.backupKey === 'string' ? src.backupKey : null,
      consent,
      at: Number.isFinite(src.at) ? src.at : 0,
    });
  }

  // Backup keys are timestamped; never reuse one within this page.
  function nextBackupStamp() {
    lastBackupMs = Math.max(Date.now(), lastBackupMs + 1);
    return lastBackupMs;
  }

  // The part of a raw read that backups keep: the legacy data keys.
  function pickRawData(raw) {
    const out = {};
    for (const key of [...Object.values(FIELD_KEYS), WEATHER_CITIES_KEY]) {
      if (raw[key] !== undefined) out[key] = raw[key];
    }
    return out;
  }

  // SHA-256 hex of the canonical JSON of a backup's raw content (P11).
  async function rawHashOf(raw) {
    const bytes = new TextEncoder().encode(LithiumNormalize.canonicalJson(raw));
    const digest = await globalThis.crypto.subtle.digest('SHA-256', bytes);
    return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
  }

  function isWritable() {
    return !state.readOnly && (state.load === 'ok' || state.load === 'fresh');
  }

  // Writes `raw` under a fresh backup key; resolves the key, rejects on a
  // storage failure.
  async function writeBackup(raw) {
    const backupKey = BACKUP_PREFIX + nextBackupStamp();
    await getArea().set({ [backupKey]: raw === undefined ? null : raw });
    return backupKey;
  }

  function adoptQuarantine(record) {
    state.quarantineRecord = record;
    state.quarantined = record !== null && record.consent === null;
  }

  const quarantine = Object.freeze({
    get() {
      return state.quarantineRecord;
    },

    // 'continue' writes the consent credential and lifts the quarantine;
    // 'not-now' writes nothing and only notifies (the UI hides its prompt, the
    // quarantine and the sync pause stay in force).
    async resolve(choice) {
      if (choice !== 'continue' && choice !== 'not-now') {
        throw new TypeError("LithiumStore.quarantine.resolve: choice must be 'continue' or 'not-now'");
      }
      if (!isWritable()) return 'read-only';
      const record = state.quarantineRecord;
      if (!record || record.consent !== null) return 'ok';
      if (choice === 'not-now') {
        emit({ type: 'quarantine' });
        return 'ok';
      }

      let rawHash;
      try {
        if (record.backupKey === null) throw new Error('quarantine record has no backup');
        const stored = await getArea().get([record.backupKey]);
        if (!stored || stored[record.backupKey] === undefined) throw new Error('backup missing');
        rawHash = await rawHashOf(stored[record.backupKey]);
      } catch (err) {
        console.warn('[Lithium] Failed to hash the quarantine backup:', err);
        return 'write-failed';
      }
      if (state.quarantineRecord !== record) return 'write-failed'; // replaced while hashing; retry
      const next = { ...record, consent: { at: Date.now(), rawHash } };
      try {
        await getArea().set({ [QUARANTINE_KEY]: next });
      } catch (err) {
        console.warn('[Lithium] Failed to write quarantine consent:', err);
        return 'write-failed';
      }
      adoptQuarantine(parseQuarantine(next));
      emit({ type: 'quarantine' });
      return 'ok';
    },

    // Cloud landing (firebase.js, before its landing writes): back up the
    // cloud's raw document, then record a cloud-origin quarantine. Two writes
    // here; stage 2 folds this into the landing's single `set`.
    // A pending quarantine (consent === null) is kept as it is: its backup and
    // the user's open choice stay authoritative, and the sync pause already
    // holds. The cloud raw is still backed up, so the landing never drops
    // anything that is not on disk.
    async recordCloudLossy({ droppedCount, raw } = {}) {
      if (!isWritable()) return 'read-only';
      if (state.quarantined) {
        try {
          await writeBackup(raw);
        } catch (err) {
          console.warn('[Lithium] Failed to back up lossy cloud data:', err);
          return 'write-failed';
        }
        return 'ok';
      }
      const now = nextBackupStamp();
      const backupKey = BACKUP_PREFIX + now;
      const record = {
        origin: 'cloud',
        droppedCount: Number.isFinite(droppedCount) ? droppedCount : 0,
        backupKey,
        consent: null,
        at: now,
      };
      try {
        await getArea().set({ [backupKey]: raw === undefined ? null : raw });
        await getArea().set({ [QUARANTINE_KEY]: record });
      } catch (err) {
        console.warn('[Lithium] Failed to record cloud-lossy quarantine:', err);
        return 'write-failed';
      }
      adoptQuarantine(parseQuarantine(record));
      emit({ type: 'quarantine' });
      return 'ok';
    },

    // Conflict path (firebase.js): a lossy cloud that is not landed is still
    // backed up (§6.7), with no quarantine record (the local data is intact).
    // Resolves { status: 'ok', backupKey } | { status: 'read-only' | 'write-failed' }.
    async backupCloudRaw(raw) {
      if (!isWritable()) return { status: 'read-only' };
      try {
        return { status: 'ok', backupKey: await writeBackup(raw) };
      } catch (err) {
        console.warn('[Lithium] Failed to back up lossy cloud data:', err);
        return { status: 'write-failed' };
      }
    },
  });

  // D11: read-only until reload, with no data and no pending quarantine view
  // (review m3: a quarantine prompt on a read-only page only has dead buttons).
  function setReadFailed() {
    const wasQuarantined = state.quarantined;
    state.load = 'read-failed';
    state.readOnly = true;
    state.readOnlyReason = 'read-failed';
    state.snapshot = freezeSnapshot(null);
    adoptQuarantine(null);
    emit({ type: 'status' });
    if (wasQuarantined) emit({ type: 'quarantine' });
    return status();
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
      return setReadFailed();
    }

    // Review I1: everything after the read fails closed. The store becomes
    // writable only once the whole processing has succeeded; any unexpected
    // throw (normalize, merge, freeze) leaves it read-failed with no data.
    let outcome;
    try {
      outcome = await processRead(area, raw || {});
    } catch (err) {
      console.error('[Lithium] Failed to process stored data, store is read-only:', err);
      return setReadFailed();
    }
    if (outcome === null) return setReadFailed(); // a lossy backup/quarantine write failed

    const wasQuarantined = state.quarantined;
    state.readOnly = false;
    state.readOnlyReason = null;
    state.load = outcome.load;
    state.snapshot = outcome.snapshot;
    adoptQuarantine(outcome.quarantineRecord);
    emit({ type: 'status' });
    if (outcome.newQuarantine || state.quarantined !== wasQuarantined) emit({ type: 'quarantine' });
    return status();
  }

  // Normalizes the raw read and performs the load's write-back. Touches no
  // store state; the caller commits the result. Resolves
  // { load, snapshot, quarantineRecord, newQuarantine }, or null when a lossy
  // backup/quarantine write failed (the raw keys are then intact).
  async function processRead(area, raw) {
    const N = LithiumNormalize;
    const present = (key) => raw[key] !== undefined;
    const isFresh = !Object.values(FIELD_KEYS).some(present)
      && !present(WEATHER_CITIES_KEY) && !present(QUARANTINE_KEY)
      && !FRESH_PROBE_KEYS.some(present);
    let quarantineRecord = parseQuarantine(raw[QUARANTINE_KEY]);

    if (isFresh) {
      return {
        load: 'fresh',
        snapshot: freezeSnapshot(N.normalize({}, 'local').fields),
        quarantineRecord,
        newQuarantine: false,
      };
    }

    const input = {};
    for (const [name, key] of Object.entries(FIELD_KEYS)) input[name] = raw[key];
    const result = N.normalize(input, 'local');
    let fields = result.fields;
    let lossy = result.lossy;

    const legacyCities = Array.isArray(raw[WEATHER_CITIES_KEY]) ? raw[WEATHER_CITIES_KEY] : [];
    let droppedCount = result.droppedCount;
    if (present(WEATHER_CITIES_KEY) && raw[WEATHER_CITIES_KEY] !== null && !Array.isArray(raw[WEATHER_CITIES_KEY])) {
      lossy = true;
      droppedCount += 1;
    }
    const merge = mergeLegacyWeatherCities(fields.items, legacyCities);
    if (merge.dropped > 0) {
      lossy = true;
      droppedCount += merge.dropped;
    }
    fields = { ...fields, items: merge.items };

    const writes = {};
    for (const [name, key] of Object.entries(FIELD_KEYS)) {
      // Never materialize a missing key; null counts as missing (stage-1
      // ruling, review m2).
      if (raw[key] === undefined || raw[key] === null) continue;
      if (N.canonicalJson(raw[key]) !== N.canonicalJson(fields[name])) writes[key] = fields[name];
    }
    if (merge.added) writes[FIELD_KEYS.items] = fields.items;

    let newQuarantine = false;
    if (lossy) {
      // D5a / §6.7, stage-1 form: back up the raw read first (its own `set`,
      // so a failed backup writes nothing else), then record the quarantine
      // together with the normalized legacy keys in ONE `set`. No later write
      // can persist dropped data without a backup already on disk. A failure
      // of either write leaves the store read-only: the raw keys are intact.
      const now = nextBackupStamp();
      const backupKey = BACKUP_PREFIX + now;
      const record = { origin: 'local', droppedCount, backupKey, consent: null, at: now };
      const lossyWrites = { ...writes, [QUARANTINE_KEY]: record };
      // The legacy cities now live in items (or were dropped into the backup).
      if (raw[WEATHER_CITIES_KEY] !== undefined && raw[WEATHER_CITIES_KEY] !== null) lossyWrites[WEATHER_CITIES_KEY] = [];
      try {
        await area.set({ [backupKey]: pickRawData(raw) });
        await area.set(lossyWrites);
      } catch (err) {
        console.warn('[Lithium] Failed to back up or quarantine lossy data, store is read-only:', err);
        return null;
      }
      quarantineRecord = parseQuarantine(record);
      newQuarantine = true;
      if (legacyCities.length > 0) {
        try { await area.remove([WEATHER_CITIES_KEY]); } catch { /* best effort: emptied above */ }
      }
    } else {
      try {
        if (Object.keys(writes).length > 0) await area.set(writes);
        if (legacyCities.length > 0) await area.remove([WEATHER_CITIES_KEY]);
      } catch (err) {
        // Not fatal: the normalized view is still correct, the next load
        // repeats the write-back.
        console.warn('[Lithium] Failed to write back normalized data:', err);
      }
    }
    return { load: 'ok', snapshot: freezeSnapshot(fields), quarantineRecord, newQuarantine };
  }

  function load() {
    if (!loading) {
      // Never rejects (review I1): doLoad fails closed, this is the backstop.
      loading = doLoad()
        .catch((err) => {
          console.error('[Lithium] Store load failed, store is read-only:', err);
          return setReadFailed();
        })
        .finally(() => { loading = null; });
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

  // Review I1, page-side backstop: the page could not adopt the loaded data
  // (its mapping threw), so the store must not accept writes or let sync run
  // against globals that do not hold the real data. Read-only until reload.
  function failClosed() {
    if (state.load === 'read-failed') return status();
    return setReadFailed();
  }

  globalThis.LithiumStore = Object.freeze({
    load,
    failClosed,
    status,
    snapshot,
    saveFields,
    prefs,
    quarantine,
    subscribe,
  });
})();
