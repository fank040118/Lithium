// Lithium data store (spec §4.3, §8.1; D19, P-L3).
//
// Owns the load status, the wallpaper preferences, the quarantine and the
// data write entry points. Two loaders live here until stage 2 Task 11:
//  - v1 (stage 1, still the default): reads the legacy `startpage_*` keys
//    without locks; the only extra keys are `lithium_quarantine` and the
//    `lithium_backup_<ms>` copies written before lossy data is rewritten (§6.7);
//  - v2 (stage 2 Task 7, `loadV2`): the `lithium_data` state matrix (§4.3),
//    every write under the data lock through the lock client's guardedWrite,
//    v1 data migrated by the plan of store-migrate.js (§8).
//
// Classic script, mounted as globalThis.LithiumStore (frozen) so loaders that
// use indirect eval see it. Loads after store-normalize.js, store-records.js,
// store-lock-client.js and store-migrate.js, before firebase.js.
(function () {
  'use strict';

  // Test loaders only (test/helpers/loadStoreModule.js, ruling F2): the lock
  // client double and which loader load() runs. Undefined in production.
  const BOOT = globalThis.LithiumStoreBootConfig || {};

  // Legacy key of each synced field.
  const { FIELD_KEYS, WEATHER_CITIES_KEY } = LithiumMigrate;
  const KEYS = LithiumRecords.KEYS;
  const WALLPAPER_KEY = 'startpage_wallpaper';
  const BLUR_KEY = 'startpage_wallpaper_blur';
  const DIM_KEY = 'startpage_wallpaper_dim';
  const QUARANTINE_KEY = 'lithium_quarantine';
  const BACKUP_PREFIX = 'lithium_backup_';
  // Read only to tell "fresh install" from "existing user"; never written here.
  const FRESH_PROBE_KEYS = Object.freeze(['_fb_refresh', '_fb_edit_rev']);
  // What the old app.js migrateLegacyLocalStorage() moved out of localStorage.
  const LEGACY_LOCAL_STORAGE_KEYS = LithiumMigrate.LOCAL_STORAGE_KEYS;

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
    // v2: the lithium_data record the snapshot was read from or written as (null when none).
    record: null,
    // v2, lock-timeout during the load (review B1): which initialization is still owed, and the
    // plan whose view is on display (its generated ids are reused, review #2 m11).
    pendingInit: null,
    pendingPlan: null,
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

  // Loads during which the write entry points may run (addendum A "unified predicate"):
  // 'initializing' too, because they complete the pending initialization under their lock.
  const WRITABLE_LOADS = Object.freeze(['fresh', 'ok', 'initializing']);

  // load: 'loading' | 'initializing' | 'fresh' | 'ok' | 'read-failed' | 'lock-unavailable'
  //   | 'unsupported-schema'. 'fresh' is the load-time classification (ruling F4): it does NOT
  //   flip to 'ok' after the first commit, only a new load() changes it.
  // readOnlyReason: null | 'read-failed' | 'page-failed' | 'lock-unavailable' | 'unsupported-schema'
  //   ('page-failed' with load 'read-failed', see failClosed; spec §17 row 28).
  // pendingInit: null | 'fresh' | 'migration' | 'lossy' | 'shell' — set while the load's
  //   initialization waits for the data lock (lock-timeout); not read-only (review B1, D26).
  // canWrite: derived, !readOnly && load is fresh / ok / initializing.
  function status() {
    return {
      load: state.load,
      readOnly: state.readOnly,
      readOnlyReason: state.readOnlyReason,
      quarantined: state.quarantined,
      pendingInit: state.pendingInit,
      canWrite: !state.readOnly && WRITABLE_LOADS.includes(state.load),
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

  // ---- quarantine (§6.7, D12; overview P11) -----------------------------------

  const MAX_CLOUD_BACKUP_KEYS = 3;

  // Reads a stored `lithium_quarantine` value into the public record shape.
  // Fail closed: a malformed record still quarantines (consent stays null)
  // instead of silently lifting the pause. A consent with rawHash null is
  // only accepted for a record without a backup key (spec §17 row 29), so a
  // broken record can still be resolved. cloudBackupKeys (spec §17 row 31):
  // non-array -> [], non-strings dropped, the last 3 kept.
  function parseQuarantine(value) {
    if (value === undefined || value === null) return null;
    const src = isPlainObject(value) ? value : {};
    const backupKey = typeof src.backupKey === 'string' ? src.backupKey : null;
    const c = src.consent;
    const consent = isPlainObject(c) && (typeof c.rawHash === 'string' || (c.rawHash === null && backupKey === null))
      ? { at: c.at, rawHash: c.rawHash }
      : null;
    const cloudBackupKeys = Array.isArray(src.cloudBackupKeys)
      ? src.cloudBackupKeys.filter((k) => typeof k === 'string').slice(-MAX_CLOUD_BACKUP_KEYS)
      : [];
    return deepFreeze({
      origin: src.origin === 'cloud' ? 'cloud' : 'local',
      droppedCount: Number.isFinite(src.droppedCount) ? src.droppedCount : 0,
      backupKey,
      consent,
      at: Number.isFinite(src.at) ? src.at : 0,
      cloudBackupKeys,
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

  function emitAll(events) {
    for (const event of events) emit(event);
  }

  // D11: a read-only state, showing `fields` (null: no data) and no pending
  // quarantine view (review m3: a quarantine prompt on a read-only page only
  // has dead buttons). Stops a pending initialization. Returns the events to
  // dispatch; a page-failed store is never changed by anything but a reload.
  function enterReadOnly(load, reason, fields) {
    if (state.readOnlyReason === 'page-failed') return [];
    const wasQuarantined = state.quarantined;
    clearPendingInit();
    state.load = load;
    state.readOnly = true;
    state.readOnlyReason = reason;
    state.snapshot = freezeSnapshot(fields);
    state.record = null;
    adoptQuarantine(null);
    return wasQuarantined ? [{ type: 'status' }, { type: 'quarantine' }] : [{ type: 'status' }];
  }

  function setReadFailed() {
    emitAll(enterReadOnly('read-failed', 'read-failed', null));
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
    const merge = LithiumMigrate.mergeLegacyWeatherCities(fields.items, legacyCities);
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

  function loadV1() {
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


  // ---- v2: lithium_data load (spec §4.3 state matrix, §8; stage 2 Task 7) ------

  const PAGE_ID = LithiumRecords.newId();
  let lockClient = BOOT.lockClient || null;

  // Production builds the real client on first use from the page's runtime
  // (ruling F3); tests inject a double through the loader. Without a runtime
  // (page opened outside the extension) the client reports lock-unavailable.
  function getLockClient() {
    if (!lockClient) {
      const api = globalThis.browser ?? globalThis.chrome;
      lockClient = LithiumLockClient.create({
        runtime: api?.runtime,
        params: LITHIUM_LOCK_PARAMS,
        pageId: PAGE_ID,
        now: () => performance.now(),
        wallNow: () => Date.now(),
        setTimeout: (fn, ms) => setTimeout(fn, ms),
        clearTimeout: (id) => clearTimeout(id),
        log: (...args) => console.debug('[Lithium] lock:', ...args),
      });
    }
    return lockClient;
  }

  function acquireDataLock() {
    return getLockClient().acquire('data', { holderId: LithiumRecords.newId() });
  }

  function isLockError(err, code) {
    return !!err && err.name === 'LockError' && (code === undefined || err.code === code);
  }

  function present(value) {
    return value !== undefined && value !== null;
  }

  function defaultFields() {
    return LithiumNormalize.normalize({}, 'local').fields;
  }

  // Everything a load decides on, in one read; plus the sp_ localStorage
  // copies (only inside the extension, §17 row 21). Absent or unparsable sp_
  // values are skipped / kept raw as before; a getItem that throws sets
  // `spFailed` (ruling R-T7b), see planLoad.
  async function readForLoad(area) {
    const read = await area.get([
      ...LithiumMigrate.READ_KEYS, KEYS.data, KEYS.migration, KEYS.transit, KEYS.auth, KEYS.quarantine,
    ]);
    let sp = {};
    let spFailed = false;
    if (extensionArea()) {
      try {
        sp = readLegacyLocalStorage(LEGACY_LOCAL_STORAGE_KEYS, { strict: true });
      } catch (err) {
        console.warn('[Lithium] Failed to read legacy localStorage:', err);
        spFailed = true;
      }
    }
    return { ...(read || {}), sp, spFailed };
  }

  // Pure classification of one read (§4.3; review #2 I1; addendum A Task 7 row), in this order:
  //  - lithium_data a valid record: schema > 1 -> 'unsupported-schema'; lossy fields -> 'lossy';
  //    else 'ok' (nothing is written, not even a changed-but-lossless normalization);
  //  - lithium_migration present -> 'shell' (the only row that rebuilds with defaults);
  //  - otherwise anything at all (v1 keys, sp_ data, a broken lithium_data, transit or auth)
  //    -> 'migration'; nothing -> 'fresh'.
  // `fields` is what the page shows until (or instead of) the write; `rawKey` identifies the
  // source the fields were computed from, so a pending view's generated ids can be reused.
  function planLoad(read) {
    const N = LithiumNormalize;
    const R = LithiumRecords;
    const data = read[KEYS.data];
    const quarantineRecord = parseQuarantine(read[KEYS.quarantine]);
    if (R.isValidDataRecord(data)) {
      const n = N.normalize(data.fields, 'local');
      if (data.schema > R.SCHEMA) return { row: 'unsupported-schema', fields: n.fields, quarantineRecord };
      if (n.lossy) {
        return { row: 'lossy', fields: n.fields, rawKey: N.canonicalJson(data), droppedCount: n.droppedCount, backup: data, quarantineRecord };
      }
      return { row: 'ok', fields: n.fields, record: data, quarantineRecord };
    }
    if (present(read[KEYS.migration])) {
      // With lithium_data missing there is nothing to back up: the record gets backupKey null
      // (resolve then writes rawHash null, spec §17 row 29).
      return {
        row: 'shell',
        fields: defaultFields(),
        rawKey: N.canonicalJson(data === undefined ? null : data),
        droppedCount: present(data) ? 1 : 0,
        backup: data,
        hasBackup: data !== undefined,
        quarantineRecord,
      };
    }
    // Ruling R-T7b: fresh / migration would write lithium_migration, after which sp_ is never
    // read again. A genuine sp_ read error therefore writes nothing: read-failed, retried by the
    // next load (spec §17 row 21 "失败保留重试"). Rows above never use sp_.
    if (read.spFailed) return { row: 'read-failed' };
    if (present(data) || present(read[KEYS.transit]) || present(read[KEYS.auth]) || LithiumMigrate.hasLegacyData(read)) {
      const view = LithiumMigrate.legacyView(read);
      return { row: 'migration', fields: view.fields, rawKey: view.rawKey, view, quarantineRecord };
    }
    return { row: 'fresh', fields: defaultFields(), rawKey: '', quarantineRecord };
  }

  // F16: the one allocator of backup keys. Call only while holding the data lock: the key
  // `lithium_backup_<ms>` is checked against storage in the same lock and moved one ms on
  // while taken (another page may have used the same ms, review m10 / m14).
  async function allocBackupKeyLocked(area) {
    let ms = nextBackupStamp();
    for (;;) {
      const key = BACKUP_PREFIX + ms;
      const found = await area.get([key]);
      if (!found || found[key] === undefined) {
        lastBackupMs = Math.max(lastBackupMs, ms);
        return { key, ms };
      }
      ms += 1;
    }
  }

  // Ruling R-T7a (spec §17 row 31): a new local record replacing a PENDING one (consent null)
  // keeps every cloud backup reference the user has not consented to yet: the old
  // cloudBackupKeys, plus the old record's own backupKey when it was a cloud record; the last 3
  // are kept. An old LOCAL backupKey has no field to go to and its reference is dropped (the
  // backup stays in storage, Q13). A consented record is replaced outright.
  function inheritedCloudBackupKeys(old) {
    if (!old || old.consent !== null) return [];
    const keys = [...old.cloudBackupKeys];
    if (old.origin === 'cloud' && old.backupKey !== null) keys.push(old.backupKey);
    return keys.slice(-MAX_CLOUD_BACKUP_KEYS);
  }

  // The write of an initialization row, built from the locked read: the record, and for a lossy
  // result the backup and the quarantine record, all in ONE `set` (addendum C: no orphan backup).
  async function buildInitWrite(area, read, plan, grant) {
    const R = LithiumRecords;
    const opts = { pageId: PAGE_ID, grant, params: LITHIUM_LOCK_PARAMS, wallNow: () => Date.now() };
    const prev = read[KEYS.data];
    let set;
    let quarantine = null; // { droppedCount, backup }
    let spRemove = [];
    if (plan.row === 'migration') {
      const p = LithiumMigrate.planFromLegacy(read, { ...opts, view: plan.view });
      set = p.set;
      spRemove = p.spRemove;
      if (p.status === 'quarantined') quarantine = { droppedCount: p.droppedCount, backup: p.backup, hasBackup: true };
    } else if (plan.row === 'fresh') {
      const view = LithiumMigrate.legacyView(read); // only its sp_ copies (e.g. a wallpaper)
      const { record } = R.nextDataRecord(prev, { ...opts, kind: 'fresh', fields: plan.fields });
      set = { ...view.spWrites, [KEYS.data]: record, [KEYS.migration]: { from: 'fresh', to: R.SCHEMA, at: Date.now() } };
      spRemove = view.spRemove;
    } else {
      // 'lossy' / 'shell': a new chain from the normalized (or default) fields.
      const { record } = R.nextDataRecord(prev, { ...opts, kind: 'rebuild', fields: plan.fields });
      set = { [KEYS.data]: record };
      quarantine = { droppedCount: plan.droppedCount, backup: plan.backup, hasBackup: plan.row === 'lossy' || plan.hasBackup };
    }
    let quarantineRecord = plan.quarantineRecord;
    if (quarantine) {
      let backupKey = null;
      let at;
      if (quarantine.hasBackup) {
        const { key, ms } = await allocBackupKeyLocked(area);
        set[key] = quarantine.backup;
        backupKey = key;
        at = ms;
      } else {
        at = nextBackupStamp();
      }
      const stored = {
        origin: 'local', droppedCount: quarantine.droppedCount, backupKey, consent: null, at,
        cloudBackupKeys: inheritedCloudBackupKeys(plan.quarantineRecord),
      };
      set[KEYS.quarantine] = stored;
      quarantineRecord = parseQuarantine(stored);
    }
    return { set, record: set[KEYS.data], quarantineRecord, newQuarantine: quarantine !== null, spRemove };
  }

  // The private, lock-holding initialization: re-read under the lock, re-decide, write.
  // `reuse`: a pending plan whose fields stay valid while row and rawKey are unchanged.
  // Resolves an outcome { kind: 'ok' | 'fresh' | 'read-failed' | 'unsupported-schema' |
  // 'lock-lost' | 'page-failed', ... }; only 'ok' / 'fresh' may have written.
  async function initLocked(grant, reuse) {
    const area = getArea();
    let read;
    try {
      read = await readForLoad(area);
    } catch (err) {
      console.warn('[Lithium] Failed to read storage under the data lock, store is read-only:', err);
      return { kind: 'read-failed' };
    }
    let plan = planLoad(read);
    if (plan.row === 'read-failed') return { kind: 'read-failed' };
    if (reuse && reuse.row === plan.row && reuse.rawKey === plan.rawKey) {
      plan = { ...plan, fields: reuse.fields, view: reuse.view };
    }
    if (plan.row === 'unsupported-schema') return { kind: plan.row, fields: plan.fields };
    if (plan.row === 'ok') {
      return { kind: 'ok', fields: plan.fields, record: plan.record, quarantineRecord: plan.quarantineRecord, newQuarantine: false };
    }
    const write = await buildInitWrite(area, read, plan, grant);
    // The page failed closed while this ran (review Minor 1): a page-failed store writes nothing.
    if (state.readOnlyReason === 'page-failed') return { kind: 'page-failed' };
    try {
      await getLockClient().guardedWrite([grant], () => area.set(write.set));
    } catch (err) {
      if (isLockError(err, 'lock-lost')) return { kind: 'lock-lost' };
      console.warn('[Lithium] Failed to write the initial data record, store is read-only:', err);
      return { kind: 'read-failed' };
    }
    // §8.1: the sp_ copies go only after the write that holds them succeeded.
    removeLegacyLocalStorage(write.spRemove);
    return {
      kind: plan.row === 'fresh' ? 'fresh' : 'ok',
      fields: write.record.fields,
      record: write.record,
      quarantineRecord: write.quarantineRecord,
      newQuarantine: write.newQuarantine,
    };
  }

  let retryTimer = null;
  let retryIndex = 0;
  let retryInFlight = null;

  function clearPendingInit() {
    if (retryTimer !== null) clearTimeout(retryTimer);
    retryTimer = null;
    retryIndex = 0;
    state.pendingInit = null;
    state.pendingPlan = null;
  }

  // Backoff retry of a pending initialization (review B1). The other trigger, another page's
  // lithium_data event, is wired with the event listener in Task 9 (ruling F5).
  function scheduleInitRetry() {
    if (retryTimer !== null || state.pendingInit === null) return;
    const delays = LITHIUM_LOCK_PARAMS.RECONNECT_BACKOFF_MS;
    const ms = delays[Math.min(retryIndex, delays.length - 1)];
    retryIndex += 1;
    retryTimer = setTimeout(() => {
      retryTimer = null;
      retryPendingInit().catch((err) => console.error('[Lithium] Pending initialization retry failed:', err));
    }, ms);
  }

  // Lock-timeout: not read-only (D26). Shows the plan's view, writes nothing, retries later.
  function enterPending(plan) {
    if (state.readOnlyReason === 'page-failed') return [];
    const wasQuarantined = state.quarantined;
    state.load = 'initializing';
    state.readOnly = false;
    state.readOnlyReason = null;
    state.pendingInit = plan.row;
    state.pendingPlan = plan;
    state.snapshot = freezeSnapshot(plan.fields);
    state.record = null;
    adoptQuarantine(plan.quarantineRecord);
    scheduleInitRetry();
    const events = [{ type: 'status' }];
    if (state.quarantined !== wasQuarantined) events.push({ type: 'quarantine' });
    return events;
  }

  // A writable loaded state. After a pending initialization the view on display may differ
  // from what was written (another page initialized first, or the legacy raw changed): then a
  // `data` refresh event tells the page to apply the snapshot again (review #3 m2).
  function applyLoaded(outcome) {
    if (state.readOnlyReason === 'page-failed') return [];
    const wasPending = state.pendingInit !== null;
    const wasQuarantined = state.quarantined;
    const shown = state.snapshot.fields;
    clearPendingInit();
    state.load = outcome.kind;
    state.readOnly = false;
    state.readOnlyReason = null;
    state.snapshot = freezeSnapshot(outcome.fields);
    state.record = outcome.record || null;
    adoptQuarantine(outcome.quarantineRecord);
    const events = [{ type: 'status' }];
    const N = LithiumNormalize;
    if (wasPending && N.canonicalJson(shown) !== N.canonicalJson(state.snapshot.fields)) {
      events.push({ type: 'data', source: 'refresh' });
    }
    if (outcome.newQuarantine || state.quarantined !== wasQuarantined) events.push({ type: 'quarantine' });
    return events;
  }

  // Applies an initialization outcome; `plan` is what to show if it has to wait again.
  function settleOutcome(outcome, plan) {
    switch (outcome.kind) {
      case 'read-failed':
        return enterReadOnly('read-failed', 'read-failed', null);
      case 'unsupported-schema':
        return enterReadOnly('unsupported-schema', 'unsupported-schema', outcome.fields);
      case 'page-failed':
        return [];
      case 'lock-lost':
        // Nothing was written; wait and retry like a lock-timeout.
        if (state.pendingInit !== null) {
          scheduleInitRetry();
          return [];
        }
        return enterPending(plan);
      default:
        return applyLoaded(outcome);
    }
  }

  // Shared first step of every write entry that holds the data lock (review #2 I1; Task 8 wires
  // the entries): completes a pending initialization under the caller's grant, without waiting
  // for (or joining) a separate retry. Resolves the events to dispatch AFTER the caller released
  // the lock, before its own `data` event (check #4). If the store ends read-only, the caller
  // returns { status: 'read-only', readOnlyReason } from status() (review #3 m1).
  async function ensureInitializedLocked(grant) {
    if (state.pendingInit === null) return [];
    const plan = state.pendingPlan;
    let outcome;
    try {
      outcome = await initLocked(grant, plan);
    } catch (err) {
      // Fail closed (addendum A "store fail-closed"): anything unexpected is read-failed.
      console.error('[Lithium] Pending initialization failed, store is read-only:', err);
      outcome = { kind: 'read-failed' };
    }
    if (state.pendingInit === null) return []; // completed elsewhere or failed closed meanwhile
    return settleOutcome(outcome, plan);
  }

  // Single-flight (review #2 I1, #3 I1): at most one separately acquired retry in flight; other
  // retry triggers share it. A write entry already holding the lock never waits for it.
  function retryPendingInit() {
    if (!retryInFlight) {
      retryInFlight = runInitRetry().finally(() => { retryInFlight = null; });
    }
    return retryInFlight;
  }

  async function runInitRetry() {
    if (state.pendingInit === null) return;
    let grant;
    try {
      grant = await acquireDataLock();
    } catch (err) {
      if (state.pendingInit === null) return;
      if (isLockError(err, 'lock-timeout')) {
        scheduleInitRetry();
        return;
      }
      emitAll(isLockError(err)
        ? enterReadOnly('lock-unavailable', 'lock-unavailable', state.snapshot.fields)
        : enterReadOnly('read-failed', 'read-failed', null));
      return;
    }
    let events = [];
    try {
      // Initialized meanwhile (e.g. by a write entry): release at once, zero writes.
      if (state.pendingInit !== null) events = await ensureInitializedLocked(grant);
    } finally {
      grant.release();
    }
    emitAll(events);
  }

  // Initial load whose row needs a write: take the data lock, then decide again on the locked
  // re-read (review I3). Events go out after the release (D17).
  async function initUnderLock(plan) {
    let grant;
    try {
      grant = await acquireDataLock();
    } catch (err) {
      if (isLockError(err, 'lock-timeout')) return enterPending(plan);
      if (isLockError(err)) return enterReadOnly('lock-unavailable', 'lock-unavailable', plan.fields);
      throw err;
    }
    try {
      return settleOutcome(await initLocked(grant, null), plan);
    } finally {
      grant.release();
    }
  }

  async function doLoadV2() {
    let read;
    try {
      read = await readForLoad(getArea());
    } catch (err) {
      console.warn('[Lithium] Failed to read storage, store is read-only:', err);
      return enterReadOnly('read-failed', 'read-failed', null);
    }
    // The read outside the lock only decides whether the lock is needed.
    const plan = planLoad(read);
    if (plan.row === 'read-failed') return enterReadOnly('read-failed', 'read-failed', null);
    if (plan.row === 'unsupported-schema') return enterReadOnly('unsupported-schema', 'unsupported-schema', plan.fields);
    if (plan.row === 'ok') {
      return applyLoaded({ kind: 'ok', fields: plan.fields, record: plan.record, quarantineRecord: plan.quarantineRecord });
    }
    return initUnderLock(plan);
  }

  function loadV2() {
    if (state.readOnlyReason === 'page-failed') return Promise.resolve(status());
    if (!loading) {
      // Never rejects; anything unexpected after the read is read-failed (addendum A,
      // "store fail-closed"; spec §17 row 26).
      loading = doLoadV2()
        .catch((err) => {
          console.error('[Lithium] Store load failed, store is read-only:', err);
          return enterReadOnly('read-failed', 'read-failed', null);
        })
        .then((events) => {
          emitAll(events);
          return status();
        })
        .finally(() => { loading = null; });
    }
    return loading;
  }

  // Ruling F2: the loader behind load(). Internal reloads (Tasks 8, 9) call reload() too, so they
  // follow the switch Task 11 makes (v2 becomes the default there).
  const activeLoader = BOOT.loader === 'v2' ? loadV2 : loadV1;
  function reload() {
    return activeLoader();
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

  // Review I1, page-side backstop (spec §17 row 28): the page could not adopt
  // the loaded data (its mapping threw), so the store must not accept writes
  // or let sync run against globals that do not hold the real data.
  // load 'read-failed' with reason 'page-failed', read-only until reload (no
  // automatic recovery). An earlier read-failed / lock-unavailable is upgraded;
  // unsupported-schema is kept (it is frozen and never recovers either).
  function failClosed() {
    if (state.readOnlyReason === 'page-failed' || state.load === 'unsupported-schema') return status();
    emitAll(enterReadOnly('read-failed', 'page-failed', null));
    return status();
  }

  globalThis.LithiumStore = Object.freeze({
    load: reload,
    failClosed,
    status,
    snapshot,
    saveFields,
    prefs,
    quarantine,
    subscribe,
  });
})();
