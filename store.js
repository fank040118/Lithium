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
// The stage-2 write entry points (Task 8: commit, rebuild, replace, updateSync,
// readSyncView, the quarantine API and prefs.set) all hold the data lock; the v2
// change events, refresh() and read-only recovery follow them (Task 9). Until
// Task 11 switches load() to v2 and deletes it, the stage-1 saveFields still
// writes the legacy keys without a lock.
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
    snapshot: null, // freezeSnapshot(null), right after its definition
    // v2: the lithium_data record the snapshot was read from or written as (null when none).
    record: null,
    // v2, lock-timeout during the load (review B1): which initialization is still owed, and the
    // plan whose view is on display (its generated ids are reused, review #2 m11).
    pendingInit: null,
    pendingPlan: null,
  };
  const listeners = new Set();
  let loading = null;
  // Bumped on every adoption of a lithium_data record / a quarantine view, so an unlocked read
  // that started before a newer adoption does not overwrite it (refreshRecords).
  let recordGen = 0;
  let quarantineGen = 0;
  let lastBackupMs = 0;

  function deepFreeze(value) {
    if (value && typeof value === 'object' && !Object.isFrozen(value)) {
      Object.freeze(value);
      for (const key of Object.keys(value)) deepFreeze(value[key]);
    }
    return value;
  }

  // snapshot() = { fields, inc, rev, cid, anc, pristine, editTs }, deep-frozen. `fields` is the
  // normalized view on display; the version fields come from the lithium_data record it was read
  // from or written as, and are null when there is none (v1 loader, read-only, pending init).
  function freezeSnapshot(fields, record = null) {
    const R = LithiumRecords;
    const rec = record && R.isValidDataRecord(record) ? record : null;
    return deepFreeze({
      fields: fields === null ? null : LithiumNormalize.deepClone(fields),
      inc: rec ? rec.inc : null,
      rev: rec ? rec.rev : null,
      cid: rec ? rec.cid : null,
      anc: rec ? [...rec.anc] : null,
      pristine: rec ? rec.pristine === true : null,
      editTs: rec && Number.isFinite(rec.editTs) ? rec.editTs : null,
    });
  }
  state.snapshot = freezeSnapshot(null);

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

  function adoptQuarantine(record) {
    quarantineGen += 1;
    state.quarantineRecord = record;
    state.quarantined = record !== null && record.consent === null;
  }

  // Lock statuses of the quarantine API, which has no 'aborted' (its holderIds are fresh, so
  // 'lock-order' cannot happen; a sync grant passed in out of order is reported unavailable).
  function quarantineStatus(out) {
    return out.status === 'aborted' ? 'lock-unavailable' : out.status;
  }

  // All writes hold the data lock (addendum A "隔离 API 进入数据锁"); they skip the lithium_data
  // record check and never return 'aborted' (review I5).
  const quarantine = Object.freeze({
    get() {
      return state.quarantineRecord;
    },

    // 'continue' writes the consent credential and lifts the quarantine; 'not-now' takes no lock,
    // writes nothing and only notifies (the UI hides its prompt; quarantine and sync pause stay).
    // `prompted`: the record quarantine.get() returned when the prompt was shown. If the locked
    // re-read differs from it in at, backupKey or cloudBackupKeys, nothing is written and
    // 'record-changed' tells the UI to ask again (spec §17 row 31). Omitted: no comparison.
    // Resolves 'ok' | 'record-changed' | 'read-only' | 'lock-unavailable' | 'lock-timeout'
    //   | 'lock-lost' | 'write-failed'.
    async resolve(choice, { prompted } = {}) {
      if (choice !== 'continue' && choice !== 'not-now') {
        throw new TypeError("LithiumStore.quarantine.resolve: choice must be 'continue' or 'not-now'");
      }
      if (!status().canWrite) return 'read-only';
      if (choice === 'not-now') {
        const record = state.quarantineRecord;
        if (record && record.consent === null) emit({ type: 'quarantine' });
        return 'ok';
      }
      const out = await withWriteLock({}, (grant, area) => resolveContinueLocked(grant, area, prompted));
      return quarantineStatus(out);
    },

    // Stage 1 cloud landing (firebase.js), deleted in Task 11 once landings go through replace():
    // back up the cloud's raw document, then record a cloud-origin quarantine, both under the
    // data lock. A pending quarantine (consent === null) is kept as it is; the cloud raw is still
    // backed up.
    async recordCloudLossy({ droppedCount, raw } = {}) {
      if (!status().canWrite) return 'read-only';
      const out = await withWriteLock({}, (grant, area) => recordCloudLossyLocked(grant, area, droppedCount, raw));
      return quarantineStatus(out);
    },

    // Conflict path (firebase.js): a lossy cloud that is not landed is still backed up (§6.7),
    // with no quarantine record (the local data is intact). `syncGrant` as for replace().
    // Resolves { status: 'ok', backupKey } | { status: 'read-only' | 'lock-unavailable'
    //   | 'lock-timeout' | 'lock-lost' | 'write-failed' }.
    async backupCloudRaw(raw, { syncGrant = null } = {}) {
      if (!status().canWrite) return { status: 'read-only' };
      const out = await withWriteLock({ syncGrant }, async (grant, area) => {
        const { key } = await allocBackupKeyLocked(area);
        const value = raw === undefined ? null : raw;
        const w = await settleUncertain(
          await writeLocked(chainGrants(grant, syncGrant), () => area.set({ [key]: value })), area, { [key]: value });
        return w === 'ok' ? { status: 'ok', backupKey: key } : writeStatus(w);
      });
      return out.status === 'ok' ? { status: 'ok', backupKey: out.backupKey } : { status: quarantineStatus(out) };
    },
  });

  // The record the prompt showed differs from the locked re-read (spec §17 row 31): compared by
  // content, since an append at the cap of 3 keeps the length.
  function changedSincePrompt(record, prompted) {
    const N = LithiumNormalize;
    const keys = Array.isArray(prompted.cloudBackupKeys) ? prompted.cloudBackupKeys : [];
    return record.at !== prompted.at || record.backupKey !== prompted.backupKey
      || N.canonicalJson(record.cloudBackupKeys) !== N.canonicalJson(keys);
  }

  async function resolveContinueLocked(grant, area, prompted) {
    const read = await area.get([KEYS.quarantine]);
    const record = parseQuarantine(read ? read[KEYS.quarantine] : undefined);
    const events = adoptQuarantineRead(record);
    if (!record || record.consent !== null) return { status: 'ok', events }; // nothing pending
    if (isPlainObject(prompted) && changedSincePrompt(record, prompted)) return { status: 'record-changed', events };
    // rawHash: of the stored backup, whatever its shape (spec §17 row 30); null for a record
    // without a backup key (row 29).
    let rawHash = null;
    if (record.backupKey !== null) {
      const stored = await area.get([record.backupKey]);
      if (!stored || stored[record.backupKey] === undefined) {
        console.warn('[Lithium] Quarantine backup missing, consent not written:', record.backupKey);
        return { status: 'write-failed', events };
      }
      rawHash = await rawHashOf(stored[record.backupKey]);
    }
    const next = { ...record, consent: { at: Date.now(), rawHash } };
    const w = await settleUncertain(
      await writeLocked([grant], () => area.set({ [KEYS.quarantine]: next })), area, { [KEYS.quarantine]: next });
    if (w !== 'ok') return { ...writeStatus(w), events };
    return { status: 'ok', events: [...events, ...adoptQuarantineRead(parseQuarantine(next))] };
  }

  async function recordCloudLossyLocked(grant, area, droppedCount, raw) {
    const read = await area.get([KEYS.quarantine]);
    const existing = parseQuarantine(read ? read[KEYS.quarantine] : undefined);
    const { key, ms } = await allocBackupKeyLocked(area);
    let w = await writeLocked([grant], () => area.set({ [key]: raw === undefined ? null : raw }));
    if (w !== 'ok' && w !== 'uncertain') return writeStatus(w);
    if (existing && existing.consent === null) return { status: 'ok' };
    const record = {
      origin: 'cloud', droppedCount: Number.isFinite(droppedCount) ? droppedCount : 0, backupKey: key, consent: null, at: ms,
    };
    w = await writeLocked([grant], () => area.set({ [KEYS.quarantine]: record }));
    if (w !== 'ok' && w !== 'uncertain') return writeStatus(w);
    return { status: 'ok', events: adoptQuarantineRead(parseQuarantine(record)) };
  }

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
    const N = LithiumNormalize;
    // The same read-only state again (e.g. a recovery load that failed again): no status event.
    const same = state.readOnly && state.load === load && state.readOnlyReason === reason
      && N.canonicalJson(state.snapshot.fields) === N.canonicalJson(fields === undefined ? null : fields);
    clearPendingInit();
    state.load = load;
    state.readOnly = true;
    state.readOnlyReason = reason;
    state.snapshot = freezeSnapshot(fields);
    state.record = null;
    adoptQuarantine(null);
    if (wasQuarantined) return [{ type: 'status' }, { type: 'quarantine' }];
    return same ? [] : [{ type: 'status' }];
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
    const opts = recordOptions(grant);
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
    ownCids.add(write.record.cid); // its event is this page's own (Task 9), registered before the set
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
  // lithium_data event, is in dataEvents (ruling F5).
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
    recordGen += 1;
    state.record = outcome.record || null;
    state.snapshot = freezeSnapshot(outcome.fields, state.record);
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
    startListening();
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
        .finally(() => {
          loading = null;
          afterLoad();
        });
    }
    return loading;
  }

  // Ruling F2: the loader behind load(). Internal reloads (Tasks 8, 9) call reload() too, so they
  // follow the switch Task 11 makes (v2 becomes the default there).
  const activeLoader = BOOT.loader === 'v2' ? loadV2 : loadV1;
  function reload() {
    return activeLoader();
  }

  // ---- v2 writes (spec §4.3, §4.4 commit verdict; D2–D4, D10, D14, D17; stage 2 Task 8) ------
  //
  // Every write entry runs the same frame (review I5, review #2 I1, check #4):
  //   status().canWrite gate (prefs.set excepted, P-L3) -> acquire the data lock, outermost only,
  //   with a fresh holderId (or the sync grant's, lock order sync -> data) -> ensureInitializedLocked
  //   under that grant -> one locked read -> lithium_data record check (entries writing data or
  //   sync) -> the entry's logic -> one guardedWrite -> release -> the initialization's events,
  //   then the entry's own (D17).

  // Cids this page wrote (review I10, T4): registered BEFORE the `set` is issued, since its
  // storage event may arrive before the `set` resolves. Read by the event classification (Task 9).
  const ownCids = new Set();
  // Own cids a fork event reported overwritten (D29). The onChanged listener fills it (Task 9);
  // the verdict of a write whose grant was lost after it was issued reads it.
  const forkedCids = new Set();

  function isOwnCid(cid) {
    return ownCids.has(cid);
  }

  function readOnlyResult() {
    return { status: 'read-only', readOnlyReason: state.readOnlyReason };
  }

  function recordOptions(grant) {
    return { pageId: PAGE_ID, grant, params: LITHIUM_LOCK_PARAMS, wallNow: () => Date.now() };
  }

  // Every grant of the write's call chain (rule 1): the sync grant first when one is held.
  function chainGrants(grant, syncGrant) {
    return syncGrant ? [syncGrant, grant] : [grant];
  }

  // I3: a write never runs over a record it cannot chain on (D11: no mutator over defaults); the
  // entry returns aborted with zero writes and the store reloads after the release.
  function recordProblem(raw) {
    if (!LithiumRecords.isValidDataRecord(raw)) return 'record-invalid';
    if (raw.schema > LithiumRecords.SCHEMA) return 'record-unsupported';
    return null;
  }

  function abortForRecord(problem) {
    return { status: 'aborted', reason: problem, reloadAfter: true };
  }

  async function acquireForWrite(syncGrant) {
    const holderId = syncGrant ? syncGrant.holderId : LithiumRecords.newId();
    try {
      return { grant: await getLockClient().acquire('data', { holderId }) };
    } catch (err) {
      if (!isLockError(err)) throw err;
      if (err.code === 'lock-timeout') return { status: 'lock-timeout' };
      if (err.code === 'lock-order') return { status: 'aborted', reason: 'lock-order' }; // a programming error (review I5)
      return { status: 'lock-unavailable' }; // 'lock-unavailable', or 'aborted' by a disposed client
    }
  }

  // The frame. `body(grant, area)` resolves an internal result { status, ..., events? }; anything
  // it throws is write-failed. `gated` false (prefs.set): an in-lock initialization ending
  // read-only does not stop the body (review #3 m3). A gated entry whose in-lock initialization
  // did not complete (pendingInit still set: the grant was lost before its write was issued) is
  // lock-lost without running the body, so commit / rebuild redo instead of finding no record
  // (Task 8 review I1). A lost grant is given back only once its writes settled (rule 2) before
  // this resolves, so a caller may redo right away.
  async function withWriteLock({ syncGrant = null, gated = true }, body) {
    const got = await acquireForWrite(syncGrant);
    if (!got.grant) return got;
    const { grant } = got;
    let initEvents = [];
    let out;
    holdStorageEvents();
    try {
      try {
        initEvents = await ensureInitializedLocked(grant);
        if (gated && !status().canWrite) out = readOnlyResult();
        else if (gated && state.pendingInit !== null) out = { status: 'lock-lost' };
        else out = await body(grant, getArea());
      } catch (err) {
        console.error('[Lithium] Store write failed unexpectedly:', err);
        out = { status: 'write-failed' };
      } finally {
        grant.release();
      }
      if (out.status === 'lock-lost') await grant.whenSettled();
      emitAll([...initEvents, ...(out.events || [])]);
    } finally {
      releaseStorageEvents(); // what arrived meanwhile comes after the frame's own events (D17)
    }
    return out;
  }

  // One guardedWrite over the chain's grants (R-T5a: the only write-validity authority). Resolves
  //  'ok'; 'uncertain' (issued and resolved, but a grant was lost meanwhile: the caller decides,
  //  §4.4); 'lock-lost' (nothing issued); 'read-only' (gated: the store turned read-only, e.g.
  //  failClosed, before the issue); 'write-failed' (the write rejected).
  async function writeLocked(grants, fn, { gated = true } = {}) {
    let issued = false;
    let refused = false;
    try {
      await getLockClient().guardedWrite(grants, () => {
        if (gated && !status().canWrite) {
          refused = true;
          return undefined;
        }
        issued = true;
        return fn();
      });
    } catch (err) {
      if (!issued && isLockError(err, 'lock-lost')) return 'lock-lost';
      console.warn('[Lithium] Store write failed:', err);
      return 'write-failed';
    }
    if (refused) return 'read-only';
    return grants.every((g) => g.isValid()) ? 'ok' : 'uncertain';
  }

  // After an 'uncertain' write (issued and resolved, grant lost meanwhile): does a re-read show
  // what was written? `expected` maps key -> value, undefined meaning removed. Same rule as
  // updateSync; a failed re-read counts as not shown.
  async function shownByReread(area, expected) {
    const N = LithiumNormalize;
    try {
      const read = (await area.get(Object.keys(expected))) || {};
      return Object.entries(expected).every(([key, value]) => (value === undefined
        ? read[key] === undefined
        : N.canonicalJson(read[key]) === N.canonicalJson(value)));
    } catch (err) {
      console.warn('[Lithium] Failed to re-read after a lost grant:', err);
      return false;
    }
  }

  // 'ok', or for 'uncertain' 'ok' only when a re-read shows the write, else 'write-failed' (these
  // entries have no write-unknown status); any other result unchanged.
  async function settleUncertain(w, area, expected) {
    if (w !== 'uncertain') return w;
    return (await shownByReread(area, expected)) ? 'ok' : 'write-failed';
  }

  // Settles once EVERY promise has settled, then rejects with the first rejection. Unlike
  // Promise.all it never reports a multi-op write settled while one op is still in flight, so
  // the lock client keeps the grant until everything landed (rule 2, release after settle).
  async function allLanded(promises) {
    const results = await Promise.allSettled(promises);
    const failed = results.find((r) => r.status === 'rejected');
    if (failed) throw failed.reason;
    return results.map((r) => r.value);
  }

  function writeStatus(w) {
    return w === 'read-only' ? readOnlyResult() : { status: w };
  }

  function dataSelfEvent(record, kind) {
    return { type: 'data', source: 'self', kind, cid: record.cid };
  }

  // Makes `record` the cache and its normalized fields the snapshot; true when the fields on
  // display changed.
  function adoptRecord(record, fields = LithiumNormalize.normalize(record.fields, 'local').fields) {
    const N = LithiumNormalize;
    const shown = state.snapshot.fields;
    recordGen += 1;
    state.record = record;
    state.snapshot = freezeSnapshot(fields, record);
    return N.canonicalJson(shown) !== N.canonicalJson(state.snapshot.fields);
  }

  // A written record becomes the snapshot, unless the store turned read-only meanwhile; then
  // no data event is dispatched either (nothing the page could apply changed).
  function adoptWritten(record, kind) {
    if (state.readOnly) return [];
    adoptRecord(record, record.fields);
    return [dataSelfEvent(record, kind)];
  }

  // A locked (or refreshed) re-read of lithium_quarantine; the event when the view changed.
  function adoptQuarantineRead(record) {
    const N = LithiumNormalize;
    if (state.readOnly) return [];
    if (N.canonicalJson(record) === N.canonicalJson(state.quarantineRecord)) return [];
    adoptQuarantine(record);
    return [{ type: 'quarantine' }];
  }

  // Writes `set` holding `record` as lithium_data. `onWritten()` returns extra events once the
  // write is known to have landed under valid grants.
  async function writeRecordLocked(grants, area, set, record, kind, onWritten = () => []) {
    ownCids.add(record.cid);
    const w = await writeLocked(grants, () => area.set(set));
    // The verdict's refresh re-reads the quarantine itself, so onWritten() is not carried there.
    if (w === 'uncertain') return { status: 'uncertain', record, kind };
    if (w !== 'ok') return writeStatus(w);
    return { status: 'ok', cid: record.cid, rev: record.rev, events: [...adoptWritten(record, kind), ...onWritten()] };
  }

  // Re-reads lithium_data and lithium_quarantine without the lock and adopts them (D9: the result
  // is accepted) while the store is writable and initialized. Resolves { record (null when not a
  // usable record), events }. Task 9's public refresh() builds on this.
  // A record adopted meanwhile (an own write, an event) is newer than this read and is kept.
  async function refreshRecords() {
    const gen = recordGen;
    const qGen = quarantineGen;
    const read = (await getArea().get([KEYS.data, KEYS.quarantine])) || {};
    const raw = read[KEYS.data];
    const record = recordProblem(raw) === null ? raw : null;
    const events = [];
    if (status().canWrite && state.pendingInit === null) {
      if (record && gen === recordGen && (!state.record || state.record.cid !== record.cid)) {
        if (adoptRecord(record)) events.push({ type: 'data', source: 'refresh' });
      }
      if (qGen === quarantineGen) events.push(...adoptQuarantineRead(parseQuarantine(read[KEYS.quarantine])));
    }
    return { record, events };
  }

  // §4.4 "授权失效后的 commit 判定" (R4-I1, R5-m3, R5-n4): the write was issued and resolved but a
  // grant was lost meanwhile. Let queued storage events run first (one macrotask), refresh, then:
  // own cid in the current anc -> ok; else a fork observed for it -> write-unknown, forked; the
  // cid only pushed out of the ancestor window (same inc, rev >= own rev + anc length) -> ok;
  // otherwise write-unknown.
  async function verdictAfterLostGrant({ record, kind }) {
    await new Promise((resolve) => setTimeout(resolve, 0));
    let current = null;
    let events = [];
    try {
      ({ record: current, events } = await refreshRecords());
    } catch (err) {
      console.warn('[Lithium] Failed to re-read after a lost grant:', err);
    }
    const ids = { cid: record.cid, rev: record.rev };
    let result;
    if (current && current.anc.includes(record.cid)) result = { status: 'ok', ...ids };
    else if (forkedCids.has(record.cid)) result = { status: 'write-unknown', forked: true, ...ids };
    else if (current && current.inc === record.inc && current.rev >= record.rev + current.anc.length) result = { status: 'ok', ...ids };
    else result = { status: 'write-unknown', ...ids };
    // One coherent data event (Task 8 hand-off): the refresh already adopted the current record
    // (an ok verdict needs that re-read); when it is this write, its self event replaces the
    // refresh event, and when a later write is on display, the refresh event stands.
    if (result.status === 'ok' && !state.readOnly && state.record && state.record.cid === record.cid) {
      events = [...events.filter((e) => e.type !== 'data'), dataSelfEvent(record, kind)];
    }
    emitAll(events);
    return result;
  }

  // Internal result -> public result, after the release: reload once a record check aborted.
  async function finishWrite(out) {
    if (out.reloadAfter) reload();
    if (out.status === 'uncertain') return verdictAfterLostGrant(out);
    const { events, reloadAfter, ...result } = out;
    return result;
  }

  // commit / rebuild. `produce(fields, ctx)` returns { fields } or { abort }. A grant lost before
  // the write was issued: redo from the start at the queue tail, with a fresh holderId, at most
  // COMMIT_REDO_MAX times (§4.4).
  async function runCommit(kind, produce, expectRev) {
    for (let attempt = 0; ; attempt += 1) {
      if (!status().canWrite) return readOnlyResult();
      const out = await withWriteLock({}, (grant, area) => commitLocked(grant, area, kind, produce, expectRev));
      if (out.status === 'lock-lost' && attempt < LITHIUM_LOCK_PARAMS.COMMIT_REDO_MAX) continue;
      return finishWrite(out);
    }
  }

  async function commitLocked(grant, area, kind, produce, expectRev) {
    const N = LithiumNormalize;
    const read = (await area.get([KEYS.data, KEYS.transit])) || {};
    const prev = read[KEYS.data];
    const problem = recordProblem(prev);
    if (problem) return abortForRecord(problem);
    if (expectRev !== undefined && prev.rev !== expectRev) return { status: 'stale', cid: prev.cid, rev: prev.rev };
    let produced;
    try {
      produced = produce(N.deepClone(prev.fields), { rev: prev.rev, cid: prev.cid });
    } catch (err) {
      console.warn('[Lithium] Commit mutator threw, nothing written:', err);
      return { status: 'aborted', reason: 'mutator-threw' }; // D14
    }
    if (produced.abort !== undefined) return { status: 'aborted', reason: String(produced.abort) };
    const n = N.normalize(produced.fields, 'local');
    if (n.lossy) return { status: 'quarantined-lossy' }; // overview P12
    if (N.canonicalJson(n.fields) === N.canonicalJson(prev.fields)) return { status: 'unchanged', cid: prev.cid, rev: prev.rev }; // D3
    const { record } = LithiumRecords.nextDataRecord(prev, {
      ...recordOptions(grant), kind, fields: n.fields,
      syncedCid: LithiumMigrate.syncViewFromRead(read).syncedCid,
    });
    return writeRecordLocked([grant], area, { [KEYS.data]: record }, record, kind);
  }

  // mutator(draft, { rev, cid }) edits a deep copy of the fields read under the lock; returning
  // { abort: reason } aborts, throwing is aborted('mutator-threw'). Resolves a CommitResult:
  // { status: 'ok' | 'read-only' | 'lock-unavailable' | 'lock-timeout' | 'lock-lost' | 'aborted'
  //   | 'unchanged' | 'stale' | 'write-failed' | 'write-unknown' | 'quarantined-lossy',
  //   reason?, cid?, rev?, forked?, readOnlyReason? }.
  async function commit(mutator, { kind = 'edit', expectRev } = {}) {
    if (typeof mutator !== 'function') throw new TypeError('LithiumStore.commit: mutator must be a function');
    if (kind !== 'edit') throw new TypeError(`LithiumStore.commit: kind must be 'edit', got ${kind}`);
    return runCommit(kind, (draft, ctx) => {
      const verdict = mutator(draft, ctx);
      if (isPlainObject(verdict) && verdict.abort !== undefined) return { abort: verdict.abort };
      return { fields: draft };
    }, expectRev);
  }

  // A new ancestor chain over `fields` (D5a): no sync representation is written. Unchanged
  // content writes nothing (D3). `reason` is for the diagnostics log only.
  async function rebuild(fields, { reason } = {}) {
    if (!isPlainObject(fields)) throw new TypeError('LithiumStore.rebuild: fields must be an object');
    console.debug('[Lithium] rebuild:', reason);
    return runCommit('rebuild', () => ({ fields: LithiumNormalize.deepClone(fields) }), undefined);
  }

  // A cloud lossy landing's quarantine record (spec §17 rows 24, 31): over a pending record
  // (consent null) only the new cloud backup reference is appended, the last 3 kept; otherwise
  // a new cloud-origin record.
  function cloudLossyQuarantine(existing, backupKey, at, droppedCount) {
    if (existing && existing.consent === null) {
      return {
        origin: existing.origin, droppedCount: existing.droppedCount, backupKey: existing.backupKey, consent: null,
        at: existing.at, cloudBackupKeys: [...existing.cloudBackupKeys, backupKey].slice(-MAX_CLOUD_BACKUP_KEYS),
      };
    }
    return {
      origin: 'cloud', droppedCount: Number.isFinite(droppedCount) ? droppedCount : 0, backupKey, consent: null, at,
      cloudBackupKeys: [],
    };
  }

  async function replaceLocked(grant, area, fields, { expectedCid, sync, syntheticCloud, cloudLossy, syncGrant }) {
    const R = LithiumRecords;
    const M = LithiumMigrate;
    const read = (await area.get([KEYS.data, KEYS.quarantine, ...M.SYNC_VIEW_KEYS])) || {};
    const prev = read[KEYS.data];
    const problem = recordProblem(prev);
    if (problem) return abortForRecord(problem);
    if (prev.cid !== expectedCid) return { status: 'local-changed', cid: prev.cid }; // D10
    const prevView = M.syncViewFromRead(read);
    const { record, syntheticCid } = R.nextDataRecord(prev, {
      ...recordOptions(grant), kind: 'landing', fields: LithiumNormalize.normalize(fields, 'local').fields,
      syncedCid: prevView.syncedCid, syntheticCloud,
    });
    let set;
    try {
      const next = sync(deepFreeze(LithiumNormalize.deepClone(prevView)));
      // §4.6 落地行: syncedCid is the new cid, or the synthetic one (a dirty descendant).
      set = M.syncViewWrites({ ...next, syncedCid: syntheticCid || record.cid }, read[KEYS.transit]);
    } catch (err) {
      console.warn('[Lithium] replace: the sync view callback failed, nothing written:', err);
      return { status: 'aborted', reason: 'sync-view-invalid' };
    }
    set[KEYS.data] = record;
    noteOwnSyncWrites(set);
    let quarantineRecord = null;
    if (cloudLossy) {
      // Addendum A rows 1–2: backup, quarantine record and landing in ONE set, key made here.
      const { key, ms } = await allocBackupKeyLocked(area);
      set[key] = cloudLossy.raw === undefined ? null : cloudLossy.raw;
      set[KEYS.quarantine] = cloudLossyQuarantine(parseQuarantine(read[KEYS.quarantine]), key, ms, cloudLossy.droppedCount);
      quarantineRecord = parseQuarantine(set[KEYS.quarantine]);
    }
    return writeRecordLocked(chainGrants(grant, syncGrant), area, set, record, 'landing',
      () => (quarantineRecord ? adoptQuarantineRead(quarantineRecord) : []));
  }

  // A landing (D5a, D10): lithium_data (kind 'landing') and the sync view in one `set`, only while
  // the cid read under the lock is `expectedCid`. `sync(prevView) -> nextView`; the store sets its
  // syncedCid. `quarantine`: { droppedCount, raw } for a cloud lossy landing. `syncGrant`: the
  // caller's sync lock grant (review I7), optional until 3b. `sessionId` is not checked until 3a
  // (spec §9 stage 2: replace has no session CAS yet).
  // Resolves { status: 'ok' | 'local-changed' | 'session-changed' | 'aborted' | 'read-only'
  //   | 'lock-unavailable' | 'lock-timeout' | 'lock-lost' | 'write-failed' | 'write-unknown', reason?, cid? }.
  async function replace(fields, {
    expectedCid, sync, sessionId, syntheticCloud = false, quarantine: cloudLossy = null, syncGrant = null,
  } = {}) {
    void sessionId;
    if (!isPlainObject(fields)) throw new TypeError('LithiumStore.replace: fields must be an object');
    if (typeof sync !== 'function') throw new TypeError('LithiumStore.replace: sync must be a function');
    if (!status().canWrite) return readOnlyResult();
    const out = await withWriteLock({ syncGrant }, (grant, area) => replaceLocked(grant, area, fields, {
      expectedCid, sync, syntheticCloud: syntheticCloud === true, cloudLossy, syncGrant,
    }));
    const result = await finishWrite(out);
    delete result.rev;
    return result;
  }

  async function updateSyncLocked(grant, area, mutator, syncGrant) {
    const M = LithiumMigrate;
    const read = (await area.get([KEYS.data, ...M.SYNC_VIEW_KEYS])) || {};
    const problem = recordProblem(read[KEYS.data]);
    if (problem) return abortForRecord(problem);
    let next;
    try {
      next = mutator(deepFreeze(LithiumNormalize.deepClone(M.syncViewFromRead(read))));
    } catch (err) {
      console.warn('[Lithium] updateSync mutator threw, nothing written:', err);
      return { status: 'aborted', reason: 'mutator-threw' };
    }
    let set;
    try {
      set = M.syncViewWrites(next, read[KEYS.transit]);
    } catch (err) {
      console.warn('[Lithium] updateSync: invalid sync view, nothing written:', err);
      return { status: 'aborted', reason: 'sync-view-invalid' };
    }
    const view = M.syncViewFromRead({ ...read, ...set });
    noteOwnSyncWrites(set);
    const w = await writeLocked(chainGrants(grant, syncGrant), () => area.set(set));
    if (w === 'ok') return { status: 'ok', view };
    if (w === 'uncertain') return { status: 'uncertain-sync', view };
    return writeStatus(w);
  }

  // Writes the sync representation (stage 2: the two v1 baseline keys, the baseline uid and
  // lithium_sync_transit) in ONE `set` under the data lock: `mutator(prevView) -> nextView`
  // (SyncView, see LithiumMigrate.syncViewFromRead). An Unknown baseline is written as
  // transit.baselineInvalid (spec §17 row 10). 3b moves it to lithium_sync under the sync lock.
  // Resolves { status: 'ok' | 'session-changed' | 'aborted' | 'read-only' | 'lock-unavailable'
  //   | 'lock-timeout' | 'lock-lost' | 'write-failed' | 'write-unknown', reason?, view? }.
  async function updateSync(mutator, { sessionId, syncGrant = null } = {}) {
    void sessionId;
    if (typeof mutator !== 'function') throw new TypeError('LithiumStore.updateSync: mutator must be a function');
    if (!status().canWrite) return readOnlyResult();
    const out = await withWriteLock({ syncGrant }, (grant, area) => updateSyncLocked(grant, area, mutator, syncGrant));
    if (out.status === 'uncertain-sync') {
      // Grant lost after the issue: the view is ok only if a re-read still shows it.
      let now = null;
      try {
        now = (await readSyncView()).view;
      } catch { /* unknown */ }
      const N = LithiumNormalize;
      return now && N.canonicalJson(now) === N.canonicalJson(out.view)
        ? { status: 'ok', view: out.view }
        : { status: 'write-unknown' };
    }
    return finishWrite(out);
  }

  // The sync representation and whether auth is present (stage 2: `_fb_refresh`; 3a: a signed-in
  // lithium_auth, review I6), in ONE `get`, no lock, never from a cache. Rejects when the read does.
  async function readSyncView() {
    const read = (await getArea().get([...LithiumMigrate.SYNC_VIEW_KEYS, '_fb_refresh'])) || {};
    return { view: LithiumMigrate.syncViewFromRead(read), authPresent: !!read._fb_refresh };
  }

  // ---- v2 events (spec §4.4 "通知", §6.2; D9, D17, D21, D29; R5-I2, R5-m5; stage 2 Task 9) -----
  //
  // One storage listener, local area only (R5-m5): the background's storage.session writes never
  // reach subscribers. Per batch, in this order: lithium_data (fork first, then the ordering step),
  // lithium_quarantine, the sync keys, the wallpaper keys. A batch arriving while this page holds the
  // data lock in a write frame waits for the frame's own events (D17).

  const SYNC_EVENT_KEYS = LithiumMigrate.SYNC_VIEW_KEYS;
  const PREF_KEYS = Object.freeze([WALLPAPER_KEY, BLUR_KEY, DIM_KEY]);

  let listening = false;
  let framesHeld = 0;
  const heldBatches = [];
  let resyncAfterLoad = false;
  // The last value this page wrote to each sync key, to tell its own sync events from others'.
  const ownSyncValues = new Map();

  function noteOwnSyncWrites(set) {
    for (const key of SYNC_EVENT_KEYS) {
      if (key in set) ownSyncValues.set(key, LithiumNormalize.canonicalJson(set[key]));
    }
  }

  // Whether a change of `key` to `newValue` is this page's own write. The entry is used up by the
  // first change seen for the key, matching or not, so a later identical value written by another
  // page (or a removal of a key this page never wrote) is not taken as own.
  function consumeOwnSync(key, newValue) {
    if (!ownSyncValues.has(key)) return false;
    const own = ownSyncValues.get(key) === LithiumNormalize.canonicalJson(newValue);
    ownSyncValues.delete(key);
    return own;
  }

  function holdStorageEvents() {
    framesHeld += 1;
  }

  function releaseStorageEvents() {
    framesHeld -= 1;
    while (framesHeld === 0 && heldBatches.length > 0) handleChanges(heldBatches.shift());
  }

  // Registered by the first v2 load (production: once per page). Without a storage event API
  // (page opened outside the extension) nothing is heard and the page relies on refresh().
  function startListening() {
    if (listening) return;
    listening = true;
    const storage = (globalThis.browser ?? globalThis.chrome)?.storage;
    if (storage?.onChanged) {
      storage.onChanged.addListener((changes, areaName) => {
        if (areaName === 'local') onStorageChanged(changes);
      });
    } else if (storage?.local?.onChanged) {
      storage.local.onChanged.addListener((changes) => onStorageChanged(changes));
    }
    // 'lock-unavailable' is waited out: the client back at 'ready' starts a new load (§6.2).
    getLockClient().onStateChange((next) => {
      if (next === 'ready' && state.readOnlyReason === 'lock-unavailable') reload();
    });
    // Spec §4.4 末条 (T8): on becoming visible or leaving the bfcache, check the grants (the port
    // may have died meanwhile), then refresh.
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'visible') onShown();
      });
    }
    if (typeof globalThis.addEventListener === 'function') {
      globalThis.addEventListener('pageshow', (ev) => {
        if (ev && ev.persisted) onShown();
      });
    }
  }

  // R-T5a: checkAll() only refreshes the client's own view; no write is gated on it here.
  function onShown() {
    getLockClient().checkAll();
    refresh().catch((err) => console.error('[Lithium] Refresh on show failed:', err));
  }

  function onStorageChanged(changes) {
    if (framesHeld > 0) heldBatches.push(changes);
    else handleChanges(changes);
  }

  function handleChanges(changes) {
    try {
      emitAll(eventsOf(changes));
    } catch (err) {
      console.error('[Lithium] Storage event handling failed:', err);
    }
  }

  function eventsOf(changes) {
    const events = [];
    // Spec §17 rows 7, 28: read-failed (never page-failed) recovers on any local event; the
    // recovery load keeps the read-only state until its result is in.
    if (state.readOnlyReason === 'read-failed') resync();
    if (KEYS.data in changes) events.push(...dataEvents(changes[KEYS.data]));
    if (KEYS.quarantine in changes) events.push(...quarantineEvents(changes[KEYS.quarantine]));
    const syncKeys = SYNC_EVENT_KEYS.filter((key) => key in changes);
    if (syncKeys.length > 0) {
      // Evaluate every key: each one consumes its entry.
      const own = syncKeys.map((key) => consumeOwnSync(key, changes[key].newValue)).every(Boolean);
      events.push({ type: 'sync', source: own ? 'self' : 'other-page' });
    }
    if (PREF_KEYS.some((key) => key in changes)) events.push({ type: 'prefs' });
    return events;
  }

  // The store only follows events while writable and settled (initial load done, no pending
  // initialization); a load in flight is followed by one refresh instead.
  function following() {
    if (loading) {
      // A read-failed page's resync() already arranged the next load.
      if (state.readOnlyReason !== 'read-failed') resyncAfterLoad = true;
      return false;
    }
    return status().canWrite && state.pendingInit === null;
  }

  // R5-I2 / D29 (Task 6 review: fork first, then the action; never return on 'drop' before it).
  function dataEvents({ oldValue, newValue }) {
    const c = LithiumRecords.classifyDataEvent(oldValue, newValue, {
      cache: state.record, knownCids: new Set(state.record ? state.record.anc : []), ownCids,
    });
    const events = [];
    if (c.fork) events.push(forkEvent(oldValue, newValue));
    if (c.drop || c.source === 'self') return events; // D17: own writes are reported by their entry
    if (state.pendingInit !== null) {
      // Ruling F5: another page's write is the moment the pending initialization may succeed.
      retryPendingInit().catch((err) => console.error('[Lithium] Pending initialization retry failed:', err));
      return events;
    }
    if (!following()) return events;
    if (c.action === 'accept' && recordProblem(newValue) === null) {
      adoptRecord(newValue);
      events.push({ type: 'data', source: 'other-page', cid: newValue.cid });
    } else if (c.action !== 'drop') {
      // 'refresh', or an 'accept' of a record this code cannot use (schema > SCHEMA): the refresh
      // applies the same check as every read.
      refresh().catch((err) => console.error('[Lithium] Refresh after a storage event failed:', err));
    }
    return events;
  }

  // D29: the overwritten value had a cid and the new write did not chain on it. Logged; an own
  // overwritten cid is remembered for the verdict of a write whose grant was lost (§4.4).
  function forkEvent(oldValue, newValue) {
    const mine = oldValue.writer === PAGE_ID;
    if (mine || ownCids.has(oldValue.cid)) forkedCids.add(oldValue.cid);
    console.warn('[Lithium] Data fork: write', newValue.cid, 'overwrote', oldValue.cid, 'by', oldValue.writer, mine ? '(this page)' : '');
    return { type: 'fork', cid: newValue.cid, overwrittenCid: oldValue.cid, overwrittenWriter: oldValue.writer, mine };
  }

  // Addendum m7 row: another page's quarantine record is taken in before the event; a read-only
  // page takes nothing (its recovery load reads the record, review m3), nor does a pending one
  // (its initialization reads it under the lock).
  function quarantineEvents({ newValue }) {
    if (!following()) return [];
    return adoptQuarantineRead(parseQuarantine(newValue));
  }

  // After a load: follow what happened while it ran (a read-failed result recovers again).
  function afterLoad() {
    if (!resyncAfterLoad) return;
    resyncAfterLoad = false;
    resync();
  }

  function resync() {
    if (loading) {
      resyncAfterLoad = true;
      return;
    }
    refresh().catch((err) => console.error('[Lithium] Store resync failed:', err));
  }

  // Re-reads lithium_data and lithium_quarantine and accepts the result (D9, D21); a data event
  // with source 'refresh' when the fields on display changed. read-failed: a new load instead
  // (recovery, spec §17 row 7); page-failed, unsupported-schema, lock-unavailable and a pending
  // initialization: nothing (§17 row 28). Never rejects.
  async function refresh() {
    if (loading) await loading;
    if (state.readOnlyReason === 'read-failed') {
      await reload();
      return;
    }
    if (!status().canWrite || state.pendingInit !== null) return;
    try {
      emitAll((await refreshRecords()).events);
    } catch (err) {
      console.warn('[Lithium] Refresh failed, keeping the current snapshot:', err);
    }
  }

  // ---- v1 writes (stage 1; deleted in Task 11) -----------------------------------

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
    // { wallpaper, blur, dim, readFailed }: a failed read shows 0 / null but says so, so the page
    // can keep its sliders from committing the zeros (addendum C prefs row).
    async get() {
      const out = { wallpaper: null, blur: 0, dim: 0, readFailed: false };
      try {
        const data = await getArea().get([WALLPAPER_KEY, BLUR_KEY, DIM_KEY]);
        if (typeof data[WALLPAPER_KEY] === 'string' && data[WALLPAPER_KEY] !== '') out.wallpaper = data[WALLPAPER_KEY];
        if (typeof data[BLUR_KEY] === 'number') out.blur = clampPref(data[BLUR_KEY], MAX_BLUR);
        if (typeof data[DIM_KEY] === 'number') out.dim = clampPref(data[DIM_KEY], MAX_DIM);
      } catch (err) {
        console.warn('[Lithium] Failed to read preferences:', err);
        return { wallpaper: null, blur: 0, dim: 0, readFailed: true };
      }
      return out;
    },

    // Writes only the keys present in `partial`, under the data lock through guardedWrite. Not
    // gated on the data status (P-L3; addendum A "unified predicate"): a read-only page can still
    // change its wallpaper. Resolves 'ok' | 'lock-unavailable' | 'lock-timeout' | 'lock-lost'
    // | 'write-failed'.
    async set(partial) {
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
      if (Object.keys(writes).length === 0 && !removeWallpaper) return 'ok';
      const out = await withWriteLock({ gated: false }, async (grant, area) => {
        // The set and the removal touch disjoint keys and are issued together under one lease
        // check, so a lost grant cannot split them (Task 8 review Minor 3).
        const ops = [];
        if (Object.keys(writes).length > 0) ops.push(() => area.set(writes));
        if (removeWallpaper) ops.push(() => area.remove(WALLPAPER_KEY));
        const expected = { ...writes, ...(removeWallpaper ? { [WALLPAPER_KEY]: undefined } : {}) };
        const w = await settleUncertain(
          await writeLocked([grant], () => allLanded(ops.map((op) => op())), { gated: false }), area, expected);
        return { status: w };
      });
      return out.status === 'aborted' ? 'lock-unavailable' : out.status;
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
    commit,
    rebuild,
    replace,
    updateSync,
    readSyncView,
    isOwnCid,
    refresh,
    saveFields,
    prefs,
    quarantine,
    subscribe,
  });
})();
