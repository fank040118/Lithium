// Lithium data store (spec §4.3, §8; D19, P-L3).
//
// Owns the load status, the wallpaper preferences, the quarantine and the
// data write entry points. load() reads the `lithium_data` state matrix (§4.3);
// v1 data (`startpage_*`, sp_ localStorage) is migrated by the plan of
// store-migrate.js (§8) and is read-only afterwards (D20). Every write
// (commit, rebuild, replace, updateSync, the quarantine API, prefs.set) holds
// the data lock and goes through the lock client's guardedWrite; change
// events, refresh() and read-only recovery follow them.
//
// Pages without a lock broker (e.g. newtab.html opened as a file:// page
// outside the extension, no runtime to connect to) get a lock client that
// reports lock-unavailable, so they load read-only (readOnlyReason
// 'lock-unavailable'): data is shown but never written (stage 2 Task 7/11).
//
// Parts (Task 11c, ruling R-T8a): store-load.js (the v2 load and pending
// initialization), store-events.js (the storage listener, D17 hold, refresh),
// store-writers.js (the write frame, commit / rebuild), store-sync.js (the
// sync record: updateSync, readSyncView, readConsistent), store-cloud-writes.js (replace,
// resetToDefaults) and store-auth.js (the auth record: readAuth, updateAuth).
// This file keeps the storage area, the state, the quarantine
// API, prefs and the public API, and assembles the parts over one shared
// context (see "context" below).
//
// Classic script, mounted as globalThis.LithiumStore (frozen) so loaders that
// use indirect eval see it. Loads after store-normalize.js, store-records.js,
// store-lock-client.js, store-migrate.js and the six parts, before firebase.js.
(function () {
  'use strict';

  // Test loaders only (test/helpers/loadStoreModule.js): the lock client
  // double. Undefined in production.
  const BOOT = globalThis.LithiumStoreBootConfig || {};

  const KEYS = LithiumRecords.KEYS;
  const WALLPAPER_KEY = 'startpage_wallpaper';
  const BLUR_KEY = 'startpage_wallpaper_blur';
  const DIM_KEY = 'startpage_wallpaper_dim';
  const BACKUP_PREFIX = 'lithium_backup_';
  // What the old app.js migrateLegacyLocalStorage() moved out of localStorage (sp_ keys, §8.1).
  const LEGACY_LOCAL_STORAGE_KEYS = LithiumMigrate.LOCAL_STORAGE_KEYS;

  const PREF_KEYS = Object.freeze([WALLPAPER_KEY, BLUR_KEY, DIM_KEY]);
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

  // The local area's change events (store-events.js), from the same storage API as the area.
  // Without a storage event API (page opened outside the extension) nothing is registered.
  function listenLocalChanges(onChanges) {
    const storage = (globalThis.browser ?? globalThis.chrome)?.storage;
    if (storage?.onChanged) {
      storage.onChanged.addListener((changes, areaName) => {
        if (areaName === 'local') onChanges(changes);
      });
    } else if (storage?.local?.onChanged) {
      storage.local.onChanged.addListener((changes) => onChanges(changes));
    }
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
    // The page failed closed while an initialization was still owed (A1-6, m7): its sign-out is
    // refused, since that initialization will never be written.
    initAbandoned: false,
  };
  const listeners = new Set();
  // Bumped on every adoption of a lithium_data record / a quarantine view, so an unlocked read
  // that started before a newer adoption does not overwrite it (refreshRecords).
  let recordGen = 0;
  let quarantineGen = 0;
  let lastBackupMs = 0;

  // Adopts a lithium_data record (null: none) with the fields on display.
  function setRecord(record, fields) {
    recordGen += 1;
    state.record = record;
    state.snapshot = freezeSnapshot(fields, record);
  }

  // The adoption counters, read by an unlocked re-read (store-events.js refreshRecords).
  function generations() {
    return { record: recordGen, quarantine: quarantineGen };
  }

  function deepFreeze(value) {
    if (value && typeof value === 'object' && !Object.isFrozen(value)) {
      Object.freeze(value);
      for (const key of Object.keys(value)) deepFreeze(value[key]);
    }
    return value;
  }

  // snapshot() = { fields, inc, rev, cid, anc, pristine, editTs }, deep-frozen. `fields` is the
  // normalized view on display; the version fields come from the lithium_data record it was read
  // from or written as, and are null when there is none (read-only, pending init).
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
  // pendingInit: null | 'fresh' | 'migration' | 'lossy' | 'shell' | 'complete' — set while the load's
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

  // ---- helpers ------------------------------------------------------------------

  function isPlainObject(v) {
    return !!v && typeof v === 'object' && !Array.isArray(v);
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
      // When the consented cloud content was re-landed or uploaded; only on a
      // record that has it.
      ...(Number.isFinite(src.cloudRelandAt) ? { cloudRelandAt: src.cloudRelandAt } : {}),
    });
  }

  // The quarantine record a sync write marked as re-landed, or
  // null when the stored one is not a consented cloud record without the mark (then only the sync
  // view / record is written, no error). `raw`: the lithium_quarantine value read in the lock.
  function cloudRelandMark(raw) {
    const record = parseQuarantine(raw);
    if (!record || record.origin !== 'cloud' || record.consent === null || record.cloudRelandAt !== undefined) return null;
    return { ...record, cloudRelandAt: Date.now() };
  }

  // The mark written: this page's view of the record, without an event (nothing on display
  // changed).
  function adoptCloudRelandMark(next) {
    if (!state.readOnly) adoptQuarantine(parseQuarantine(next));
  }

  // A quarantine record this page writes (the re-land mark) is registered as its own
  // before the `set` is issued (its storage event may arrive first); the event that brings it is
  // then taken in silently (takeOwnQuarantineWrite), never reported as another page's. revoke()
  // when the write is not known to have landed, so a late landing is followed like another page's.
  const ownQuarantineKeys = new Set();
  const quarantineKey = (raw) => LithiumNormalize.canonicalJson(parseQuarantine(raw));

  function noteOwnQuarantineWrite(record) {
    const key = quarantineKey(record);
    ownQuarantineKeys.add(key);
    return { revoke: () => ownQuarantineKeys.delete(key) };
  }

  // True (and the registration spent) when `raw`, a lithium_quarantine storage event value, is one
  // of this page's own registered writes.
  function takeOwnQuarantineWrite(raw) {
    if (ownQuarantineKeys.size === 0) return false;
    return ownQuarantineKeys.delete(quarantineKey(raw));
  }

  // Backup keys are timestamped; never reuse one within this page.
  function nextBackupStamp() {
    lastBackupMs = Math.max(Date.now(), lastBackupMs + 1);
    return lastBackupMs;
  }

  // SHA-256 hex of the canonical JSON of a backup's raw content (P11; the digest firebase.js's
  // payloadHash shares).
  function rawHashOf(raw) {
    return LithiumNormalize.sha256Canonical(raw);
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
      const out = await storeWriters.withWriteLock({}, (grant, area) => resolveContinueLocked(grant, area, prompted));
      return quarantineStatus(out);
    },

    // Conflict path (firebase.js): a lossy cloud that is not landed is still backed up (§6.7),
    // with no quarantine record (the local data is intact). `syncGrant` as for replace().
    // Resolves { status: 'ok', backupKey } | { status: 'read-only' | 'lock-unavailable'
    //   | 'lock-timeout' | 'lock-lost' | 'write-failed' }.
    async backupCloudRaw(raw, { syncGrant = null } = {}) {
      if (!status().canWrite) return { status: 'read-only' };
      const out = await storeWriters.withWriteLock({ syncGrant }, async (grant, area) => {
        const { key } = await allocBackupKeyLocked(area);
        const value = raw === undefined ? null : raw;
        const w = await storeWriters.settleUncertain(
          await storeWriters.writeLocked(storeWriters.chainGrants(grant, syncGrant), () => area.set({ [key]: value })), area, { [key]: value });
        return w === 'ok' ? { status: 'ok', backupKey: key } : storeWriters.writeStatus(w);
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
    const w = await storeWriters.settleUncertain(
      await storeWriters.writeLocked([grant], () => area.set({ [KEYS.quarantine]: next })), area, { [KEYS.quarantine]: next });
    if (w !== 'ok') return { ...storeWriters.writeStatus(w), events };
    // source 'self': this page wrote the consent (firebase.js uploads what it held back only here,
    // ruling R-T13e; other pages adopt the same record through the storage listener). Always sent
    // (ruling R-FIN6): an unlocked refresh that ran while the write settled may have adopted the
    // record already, which leaves nothing to adopt here and its own event untagged.
    const consented = adoptQuarantineRead(parseQuarantine(next)).map((e) => ({ ...e, source: 'self' }));
    if (!consented.some((e) => e.type === 'quarantine')) consented.push({ type: 'quarantine', source: 'self' });
    return { status: 'ok', events: [...events, ...consented] };
  }

  function emitAll(events) {
    for (const event of events) emit(event);
  }

  // ---- lock client (ruling F3) --------------------------------------------------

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

  // The sync lock for one sync task (spec §4.4; the restricted form of §4.3
  // withLock: the data lock stays inside the store's write frame, D15). `body(syncGrant)` runs while
  // the grant is held, with a fresh holderId 'sync-' + id; the grant is given back once the body
  // ended (returned or threw) and every write issued under it has settled. `signal` aborts the
  // wait only, never a grant already held. Resolves { status: 'ok', value } (the body's value) |
  // { status: 'lock-timeout' | 'lock-unavailable' | 'aborted' } (the body did not run); a throwing
  // body rethrows after the release.
  async function withSyncLock(body, { signal } = {}) {
    if (typeof body !== 'function') throw new TypeError('LithiumStore.withSyncLock: body must be a function');
    let grant;
    try {
      grant = await getLockClient().acquire('sync', { holderId: 'sync-' + LithiumRecords.newId(), ...(signal ? { signal } : {}) });
    } catch (err) {
      if (!isLockError(err)) throw err;
      if (err.code === 'lock-timeout') return { status: 'lock-timeout' };
      if (err.code === 'aborted' && signal && signal.aborted) return { status: 'aborted' };
      return { status: 'lock-unavailable' }; // unavailable, or a disposed client
    }
    try {
      return { status: 'ok', value: await body(grant) };
    } finally {
      await grant.whenSettled();
      grant.release();
    }
  }

  function isLockError(err, code) {
    return !!err && err.name === 'LockError' && (code === undefined || err.code === code);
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

  // ---- records and cids shared by the parts --------------------------------------

  // Cids this page wrote (review I10, T4): registered BEFORE the `set` is issued, since its
  // storage event may arrive before the `set` resolves. Read by the event classification (Task 9).
  const ownCids = new Set();
  // Own cids a fork event reported overwritten (D29). The onChanged listener fills it (Task 9);
  // the verdict of a write whose grant was lost after it was issued reads it.
  const forkedCids = new Set();

  function isOwnCid(cid) {
    return ownCids.has(cid);
  }

  function recordOptions(grant) {
    return { pageId: PAGE_ID, grant, params: LITHIUM_LOCK_PARAMS, wallNow: () => Date.now() };
  }

  // I3: a write never runs over a record it cannot chain on (D11: no mutator over defaults); the
  // entry returns aborted with zero writes and the store reloads after the release.
  function recordProblem(raw) {
    if (!LithiumRecords.isValidDataRecord(raw)) return 'record-invalid';
    if (raw.schema > LithiumRecords.SCHEMA) return 'record-unsupported';
    return null;
  }

  // Makes `record` the cache and its normalized fields the snapshot; true when the fields on
  // display changed.
  function adoptRecord(record, fields = LithiumNormalize.normalize(record.fields, 'local').fields) {
    const N = LithiumNormalize;
    const shown = state.snapshot.fields;
    setRecord(record, fields);
    return N.canonicalJson(shown) !== N.canonicalJson(state.snapshot.fields);
  }

  // A locked (or refreshed) re-read of lithium_quarantine; the event when the view changed.
  function adoptQuarantineRead(record) {
    const N = LithiumNormalize;
    if (state.readOnly) return [];
    if (N.canonicalJson(record) === N.canonicalJson(state.quarantineRecord)) return [];
    adoptQuarantine(record);
    return [{ type: 'quarantine' }];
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
      const out = await storeWriters.withWriteLock({ gated: false }, async (grant, area) => {
        // The set and the removal touch disjoint keys and are issued together under one lease
        // check, so a lost grant cannot split them (Task 8 review Minor 3).
        const ops = [];
        if (Object.keys(writes).length > 0) ops.push(() => area.set(writes));
        if (removeWallpaper) ops.push(() => area.remove(WALLPAPER_KEY));
        const expected = { ...writes, ...(removeWallpaper ? { [WALLPAPER_KEY]: undefined } : {}) };
        const w = await storeWriters.settleUncertain(
          await storeWriters.writeLocked([grant], () => storeWriters.allLanded(ops.map((op) => op())), { gated: false }), area, expected);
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
    emitAll(storeLoad.enterReadOnly('read-failed', 'page-failed', null));
    return status();
  }

  // The lock client's state ('ready' | 'connecting' | 'unavailable' | 'terminal' | ...), for the
  // page's read-only notice: 'terminal' (the extension context is gone) needs a page reload.
  function lockState() {
    try {
      return getLockClient().state();
    } catch {
      return null;
    }
  }

  // Whether the page `pageId` of this profile is open now, as the lock broker sees its port (a
  // closed or reloaded page has dropped it): true / false, or null when that cannot be told (a
  // client without the query, no port, no answer in time, an error). Never rejects.
  async function pageLive(pageId) {
    try {
      const client = getLockClient();
      if (typeof client.queryPage !== 'function') return null;
      const live = await client.queryPage(pageId);
      return typeof live === 'boolean' ? live : null;
    } catch {
      return null;
    }
  }

  // ---- context ------------------------------------------------------------------
  //
  // What the store's parts share (Task 11c): the state, the storage area, the lock client, the
  // emitter and the record / quarantine helpers. The parts reach each other through it at call
  // time (ctx.load, ctx.events), so the order they are created in does not matter. Every
  // storage access stays in this file (getArea, listenLocalChanges), so the parts never touch the
  // storage API themselves (D1 writer funnel, test/store.writers.test.js).

  const ctx = {
    KEYS, state, PAGE_ID, PREF_KEYS, LEGACY_LOCAL_STORAGE_KEYS, MAX_CLOUD_BACKUP_KEYS,
    getArea, hasExtensionArea: () => !!extensionArea(), listenLocalChanges,
    readLegacyLocalStorage, removeLegacyLocalStorage,
    getLockClient, acquireDataLock, isLockError, recordOptions, lockState,
    status, emitAll, ownCids, forkedCids, deepFreeze, isPlainObject, freezeSnapshot, setRecord, adoptRecord, recordProblem, generations,
    parseQuarantine, adoptQuarantine, adoptQuarantineRead, allocBackupKeyLocked, nextBackupStamp,
    cloudRelandMark, adoptCloudRelandMark, noteOwnQuarantineWrite, takeOwnQuarantineWrite,
    load: null, // store-load.js
    events: null, // store-events.js
    writers: null, // store-writers.js
    sync: null, // store-sync.js
    cloudWrites: null, // store-cloud-writes.js
    auth: null, // store-auth.js
  };
  const storeLoad = LithiumStoreLoad.create(ctx);
  const storeEvents = LithiumStoreEvents.create(ctx);
  const storeWriters = LithiumStoreWriters.create(ctx);
  const storeSync = LithiumStoreSync.create(ctx);
  const storeCloudWrites = LithiumStoreCloudWrites.create(ctx);
  const storeAuth = LithiumStoreAuth.create(ctx);
  ctx.load = storeLoad;
  ctx.events = storeEvents;
  ctx.writers = storeWriters;
  ctx.sync = storeSync;
  ctx.cloudWrites = storeCloudWrites;
  ctx.auth = storeAuth;

  globalThis.LithiumStore = Object.freeze({
    load: storeLoad.reload,
    failClosed,
    status,
    lockState,
    snapshot,
    commit: storeWriters.commit,
    rebuild: storeWriters.rebuild,
    replace: storeCloudWrites.replace,
    updateSync: storeSync.updateSync,
    resetToDefaults: storeCloudWrites.resetToDefaults,
    readSyncView: storeSync.readSyncView,
    readConsistent: storeSync.readConsistent,
    withSyncLock,
    // This page's id, fresh for every page load: the writer of its records and the initiator of a
    // pending it writes.
    pageId: () => PAGE_ID,
    pageLive,
    readAuth: storeAuth.readAuth,
    updateAuth: storeAuth.updateAuth,
    isOwnCid,
    refresh: storeEvents.refresh,
    prefs,
    quarantine,
    subscribe,
  });
})();
