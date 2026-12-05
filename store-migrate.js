// Lithium v1 -> lithium_data migration planning (pure: no storage, no locks). Stage 2 Task 7.
//
// Single authority for:
//  - the legacy (v1) keys and how they read as one view: the five startpage_* data keys, the
//    legacy weather cities merged into items (spec 8.2), and the `sp_*` localStorage copies that
//    join only where extension storage has no value (spec 8.1, 8.2 row 1);
//  - the migration plan (spec 8.2): the record to write (via LithiumRecords.nextDataRecord), the
//    "trust v1" syncedCid, the lithium_sync it writes (a ms-only baseline as Unknown, the
//    baseline-uid upgrade seed as baseUid), and what the caller must back up when the
//    legacy data is lossy;
//  - the sync view (SyncView) read from and written to lithium_sync, and below
//    migration level 3 read from the stage-2 representation it is completed from: the v1 baseline
//    keys and lithium_sync_transit (planSyncFromTransit);
//  - the auth record planned from the four legacy auth keys (planAuthFromLegacy, stage 3a Task 1),
//    which the load writes once with its initialization (D20: the legacy keys are read only there,
//    and removed only by a sign-out, LEGACY_AUTH_KEYS).
// The store (store.js) reads storage, allocates the backup key under the data lock and writes the
// plan in ONE `set` together with the backup and the quarantine record. Nothing here deletes a
// legacy key (D20); the `sp_*` copies are removed by the caller only after that `set` succeeded.
//
// Classic script, mounted as globalThis.LithiumMigrate. Loads after store-normalize.js and
// store-records.js, before store.js.
(function (root) {
  'use strict';

  const FIELD_KEYS = Object.freeze({
    items: 'startpage_items',
    engines: 'startpage_engines',
    selected_engine: 'startpage_selected_engine',
    clocks: 'startpage_clocks',
    grid_columns: 'startpage_grid_columns',
  });
  const WEATHER_CITIES_KEY = 'startpage_weather_cities';
  const WALLPAPER_KEY = 'startpage_wallpaper';
  const DATA_KEYS = Object.freeze([...Object.values(FIELD_KEYS), WEATHER_CITIES_KEY]);

  // v1 sync metadata (firebase.js constants of the same names).
  const META = Object.freeze({
    editRev: '_fb_edit_rev',
    syncedRev: '_fb_synced_rev',
    localEditTs: '_fb_local_edit_ts',
    // Pre-rev installs: no _fb_edit_rev, dirtiness came from this ms value (firebase _loadRevState).
    legacyLocalTs: '_fb_local_sync_ts',
    cloudUpdateTime: '_fb_cloud_update_time',
    cloudSyncTs: '_fb_cloud_sync_ts',
    baselineUid: '_fb_sync_baseline_uid',
    uid: '_fb_uid',
    refresh: '_fb_refresh',
    email: '_fb_email',
    emailVerified: '_fb_email_verified',
  });
  // The v1 auth keys (firebase.js): read once, by the auth migration (D20); removed on sign-out.
  const LEGACY_AUTH_KEYS = Object.freeze([META.refresh, META.uid, META.email, META.emailVerified]);
  const CLOUD_ABSENT = 'absent';
  const UPDATE_TIME_RE = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d{1,9}))?Z$/;

  // Keys whose presence marks an existing (v1) user, so the load is a migration and never fresh
  // (addendum A, Task 7 row; same set as stage 1's fresh check).
  const PROBE_KEYS = Object.freeze([...DATA_KEYS, 'lithium_quarantine', META.refresh, META.editRev]);
  // Everything a migration reads from extension storage.
  const READ_KEYS = Object.freeze([...new Set([...DATA_KEYS, ...PROBE_KEYS, ...Object.values(META)])]);
  // What the old app.js migrateLegacyLocalStorage() moved out of localStorage (`sp_` + key).
  const LOCAL_STORAGE_KEYS = Object.freeze([...Object.values(FIELD_KEYS), WALLPAPER_KEY, WEATHER_CITIES_KEY]);

  function N() { return root.LithiumNormalize; }
  function R() { return root.LithiumRecords; }

  function isPlainObject(v) {
    return !!v && typeof v === 'object' && !Array.isArray(v);
  }

  // v1 firebase.js _normalizeTs (removed in stage 2 Task 14): a finite positive number, else 0.
  function toTs(value) {
    const ts = Number(value);
    return Number.isFinite(ts) && ts > 0 ? ts : 0;
  }

  function toRev(value) {
    const rev = Math.floor(toTs(value));
    return Number.isSafeInteger(rev) ? rev : 0;
  }

  // ---- legacy weather cities (spec 8.2) -------------------------------------------------------

  function hasNearbyWeatherCity(list, lat, lon) {
    for (const item of list) {
      if (item.type === 'weather' && item.city
        && Math.abs(item.city.lat - lat) < 0.0001 && Math.abs(item.city.lon - lon) < 0.0001) return true;
      if (Array.isArray(item.children) && hasNearbyWeatherCity(item.children, lat, lon)) return true;
    }
    return false;
  }

  // Cities go through the same numeric validation as weather items: an unusable one is dropped
  // and reported (lossy) instead of being turned into a broken item.
  function mergeLegacyWeatherCities(items, cities) {
    const out = { items, added: false, dropped: 0 };
    for (const c of cities) {
      if (!isPlainObject(c) || !Number.isFinite(c.lat) || !Number.isFinite(c.lon)) {
        out.dropped += 1;
        continue;
      }
      if (hasNearbyWeatherCity(out.items, c.lat, c.lon)) continue;
      out.items = [...out.items, {
        id: N().generateId(),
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

  // ---- the v1 view ----------------------------------------------------------------------------

  // `read`: the extension-storage values of READ_KEYS (plus any v2 keys), and `read.sp`: the
  // parsed `sp_*` localStorage values by unprefixed key (absent or {} when there are none).
  // An `sp_` value joins only where extension storage has no value for that key.
  function mergeLocalStorage(read) {
    const sp = isPlainObject(read.sp) ? read.sp : {};
    const values = {};
    const spWrites = {};
    for (const key of LOCAL_STORAGE_KEYS) {
      if (read[key] !== undefined) values[key] = read[key];
      else if (sp[key] !== undefined) {
        values[key] = sp[key];
        spWrites[key] = sp[key];
      }
    }
    return { values, spWrites, spRemove: Object.keys(sp).filter((k) => LOCAL_STORAGE_KEYS.includes(k)) };
  }

  // True when the read holds anything of a v1 user (extension keys or merged sp_ data keys).
  function hasLegacyData(read) {
    const { values } = mergeLocalStorage(read);
    return PROBE_KEYS.some((key) => read[key] !== undefined) || DATA_KEYS.some((key) => values[key] !== undefined);
  }

  // The raw legacy data the view is computed from; a view can be reused while this is unchanged
  // (review #2 m11: ids generated for the view stay valid).
  function legacyRawKey(read) {
    const { values } = mergeLocalStorage(read);
    const out = {};
    for (const key of DATA_KEYS) if (values[key] !== undefined) out[key] = values[key];
    return N().canonicalJson(out);
  }

  // Normalizes the v1 data into fields. Not deterministic (generated ids), see legacyRawKey.
  // Resolves { fields, lossy, droppedCount, contentChanged, backup, spWrites, spRemove, rawKey }:
  //  - contentChanged: normalize changed something, or legacy weather cities were merged
  //    (spec 8.2: a merge counts as a content change);
  //  - backup: the raw legacy data keys (backup shape 1, spec 17 row 30), for a lossy view.
  function legacyView(read) {
    const { values, spWrites, spRemove } = mergeLocalStorage(read);
    const input = {};
    for (const [name, key] of Object.entries(FIELD_KEYS)) input[name] = values[key];
    const result = N().normalize(input, 'migration');
    let lossy = result.lossy;
    let droppedCount = result.droppedCount;

    const rawCities = values[WEATHER_CITIES_KEY];
    if (rawCities !== undefined && rawCities !== null && !Array.isArray(rawCities)) {
      lossy = true;
      droppedCount += 1;
    }
    const merge = mergeLegacyWeatherCities(result.fields.items, Array.isArray(rawCities) ? rawCities : []);
    if (merge.dropped > 0) {
      lossy = true;
      droppedCount += merge.dropped;
    }
    const backup = {};
    for (const key of DATA_KEYS) if (values[key] !== undefined) backup[key] = values[key];
    return {
      fields: { ...result.fields, items: merge.items },
      lossy,
      droppedCount,
      contentChanged: result.changed || lossy || merge.added,
      backup,
      spWrites,
      spRemove,
      rawKey: legacyRawKey(read),
    };
  }

  // ---- trust v1 (spec 8.2) --------------------------------------------------------------------

  function parseUpdateTimeNs(raw) {
    if (typeof raw !== 'string') return null;
    const m = UPDATE_TIME_RE.exec(raw);
    if (!m) return null;
    const secondsMs = Date.parse(`${m[1]}Z`);
    if (!Number.isFinite(secondsMs)) return null;
    return BigInt(secondsMs) * 1000000n + BigInt((m[2] || '').padEnd(9, '0'));
  }

  // The I1 check of v1 firebase.js _baselineFromStorage (removed in stage 2 Task 14; this is now
  // the only one): 'known' | 'absent' | 'unknown', the ms value v1 kept as lastCloudTs, and
  // whether this is the ms-only migration state.
  function v1Baseline(rawVal, msVal) {
    const ms = toTs(msVal);
    if (rawVal === CLOUD_ABSENT) return ms === 0 ? { kind: 'absent', ms: 0, msOnly: false } : { kind: 'unknown', ms: 0, msOnly: false };
    if (rawVal === undefined || rawVal === null) return { kind: 'unknown', ms, msOnly: ms > 0 };
    const ns = parseUpdateTimeNs(rawVal);
    if (ns === null || Number(ns / 1000000n) !== ms) return { kind: 'unknown', ms: 0, msOnly: false };
    return { kind: 'known', ms, msOnly: false };
  }

  // v1 dirtiness as firebase.js computed it: synced !== edit; before _fb_edit_rev existed, a
  // legacy local ts newer than the cloud ts.
  function v1State(read) {
    const baseline = v1Baseline(read[META.cloudUpdateTime], read[META.cloudSyncTs]);
    const hasEditRev = read[META.editRev] !== undefined && read[META.editRev] !== null;
    const synced = hasEditRev ? toRev(read[META.syncedRev]) : 0;
    // Pre-rev installs: v1 mapped "dirty" to editRev 1 (firebase _loadRevState), so such data is
    // neither clean nor pristine here either.
    const legacyDirty = !hasEditRev && toTs(read[META.legacyLocalTs]) > baseline.ms;
    const edit = hasEditRev ? toRev(read[META.editRev]) : (legacyDirty ? 1 : 0);
    const dirty = hasEditRev ? synced !== edit : legacyDirty;
    const uid = read[META.uid];
    const uidOk = typeof uid === 'string' && uid !== '' && read[META.baselineUid] === uid;
    return {
      edit,
      editTs: toTs(read[META.localEditTs]),
      baseline,
      dirty,
      trusted: synced <= edit && (baseline.kind === 'known' || baseline.kind === 'absent') && uidOk,
    };
  }

  // ---- the sync view ---------------------------------------------------------------------------

  // What a sync view is read from: lithium_sync and, below migration level 3, the
  // stage-2 representation it is completed from: the transit record (`{ schema, syncedCid,
  // baselineInvalid }`), the two v1 baseline keys and the baseline uid. lithium_migration says which
  // applies. The last four are only read, never written; stage 5 drops them with the transit key.
  const SYNC_VIEW_KEYS = Object.freeze([
    R().KEYS.sync, R().KEYS.migration, R().KEYS.transit, META.cloudUpdateTime, META.cloudSyncTs, META.baselineUid,
  ]);

  // SyncView = { baseline: { kind: 'unknown' } | { kind: 'absent' } | { kind: 'known', raw },
  //              baseUid: string | null, syncedCid: string | null,
  //              pending: object | null, hold: object | null,
  //              inflight: null | [{ uid, payloadHash, cidAtStart }] (at most 3) }.
  // pending: null or a pending of the current shape (LithiumRecords.isValidPending); hold stays
  // null (nothing writes one yet).
  function defaultSyncView() {
    return { baseline: { kind: 'unknown' }, baseUid: null, syncedCid: null, pending: null, hold: null, inflight: null };
  }

  function nonEmptyOrNull(v) {
    return typeof v === 'string' && v !== '' ? v : null;
  }

  // The SyncView baseline of a v1 baseline judgement (`v1`: v1Baseline's { kind }): Known keeps the
  // stored raw updateTime; anything else (a ms-only state included) is Unknown.
  function baselineFromV1(read, v1) {
    if (v1.kind === 'known') return { kind: 'known', raw: read[META.cloudUpdateTime] };
    if (v1.kind === 'absent') return { kind: 'absent' };
    return { kind: 'unknown' };
  }

  // The stage-2 view of the transit record and the v1 keys. The baseline keys go through the I1
  // check (v1Baseline); a ms-only migration state, or a transit flagged baselineInvalid (spec §17
  // row 10, ruling F9), reads as Unknown.
  function transitView(read) {
    const transit = isPlainObject(read[R().KEYS.transit]) ? read[R().KEYS.transit] : {};
    const baseline = transit.baselineInvalid === true
      ? { kind: 'unknown' } : baselineFromV1(read, v1Baseline(read[META.cloudUpdateTime], read[META.cloudSyncTs]));
    return { ...defaultSyncView(), baseline, baseUid: nonEmptyOrNull(read[META.baselineUid]), syncedCid: nonEmptyOrNull(transit.syncedCid) };
  }

  // The view of a usable lithium_sync record; a Known baseline whose raw does not parse reads as
  // Unknown (the I1 rule, as for the v1 keys), and a pending not of the current shape
  // (LithiumRecords.isValidPending) reads as null while the rest of the record stays valid (one bad
  // field never costs the baseline).
  // Any change to the shape of pending or hold MUST raise SYNC_SCHEMA (store-records.js): an older
  // page then reads the record as unsupported (read-only) instead of reading the new shape as "no
  // pending" here and uploading on.
  // Exception (stage 4 Task 3): dropping the optional info.declined did not raise it: the new shape
  // is a subset of the old one, and a stored declined (written by an older build) is stripped here
  // on read, so nothing above this layer sees it and the next write drops it from storage.
  function recordView(rec) {
    const baseline = rec.baseline.kind === 'known' && parseUpdateTimeNs(rec.baseline.raw) === null
      ? { kind: 'unknown' } : rec.baseline;
    let pending = R().isValidPending(rec.pending) ? rec.pending : null;
    if (pending && 'declined' in pending.info) {
      const info = { ...pending.info };
      delete info.declined;
      pending = { ...pending, info };
    }
    return R().cloneSyncFields({ ...rec, baseline, pending });
  }

  // The sync view of a read of SYNC_VIEW_KEYS:
  //  - a usable lithium_sync -> its view;
  //  - lithium_sync missing below migration level 3 (a level-2 or v1 store whose completion is not
  //    written yet, e.g. a load pending on lock-timeout) -> the view of the transit and v1
  //    keys, the same one the completion writes (planSyncFromTransit), so it does not change when
  //    the completion lands;
  //  - otherwise (missing at level 3: a fresh store; or an invalid / other-schema record, spec
  //    §4.3) -> the default view: Unknown baseline, no syncedCid. Never written back.
  function syncViewFromRead(read) {
    const raw = read[R().KEYS.sync];
    const rec = R().usableSyncRecord(raw);
    if (rec) return recordView(rec);
    // A stored null is absent too.
    if (raw == null && R().migrationLevel(read) < R().MIGRATION_LEVEL) return transitView(read);
    return defaultSyncView();
  }

  // The lithium_sync record completing a store below level 3 from the transit and v1 keys:
  // baselineInvalid becomes an Unknown baseline. A new inc, seq 1.
  function planSyncFromTransit(read, { pageId }) {
    return R().nextSyncRecord(null, transitView(read), { pageId });
  }

  // What the completion of a store below level 3 writes for the sync record: nothing when
  // lithium_sync is present (valid or not: a newer record is never overwritten), else (missing or
  // null) the record planned from the transit keys.
  function planSyncCompletion(read, { pageId }) {
    const K = R().KEYS;
    if (read[K.sync] != null) return {};
    return { [K.sync]: planSyncFromTransit(read, { pageId }) };
  }

  // A mutator's result merged over the view it was given: a field it leaves out, or sets to
  // undefined, keeps its value (so a stray undefined never drops a trusted synced cid or baseline
  // account); clearing takes an explicit null. A result that is not a plain object is returned as
  // is, for syncViewWrites to refuse.
  function mergeSyncView(prevView, next) {
    if (!isPlainObject(next)) return next;
    const merged = { ...prevView };
    for (const [key, value] of Object.entries(next)) if (value !== undefined) merged[key] = value;
    return merged;
  }

  // Defence in depth for D19 on the write side: a pending in `view` that does not
  // belong to the writing session is written as null. `authRaw`: the lithium_auth read under the
  // lock, whose sessionId the write's session CAS has just matched; the pending must name its uid and
  // sessionId (signed out or unusable: no pending belongs). A malformed pending is left for
  // syncViewWrites to refuse; a result that is not a plain object is returned as is.
  function withOwnPending(view, authRaw) {
    if (!isPlainObject(view) || !R().isValidPending(view.pending)) return view;
    const auth = R().usableAuthRecord(authRaw);
    const own = !!auth && auth.signedOut !== true && view.pending.uid === auth.uid && view.pending.sessionId === auth.sessionId;
    return own ? view : { ...view, pending: null };
  }

  // The keys to `set` for `view` in one write: lithium_sync derived from `prevSync`, the value read
  // under the data lock (inc / seq, LithiumRecords.nextSyncRecord). A view field left undefined is
  // null. Throws TypeError for a view of another shape (including a Known baseline whose raw does
  // not parse).
  function syncViewWrites(view, prevSync, { pageId }) {
    if (!isPlainObject(view) || !isPlainObject(view.baseline)) throw new TypeError('sync view must be an object with a baseline');
    const full = { ...defaultSyncView(), ...view };
    for (const key of Object.keys(full)) if (full[key] === undefined) full[key] = null;
    if (full.baseline.kind === 'known' && parseUpdateTimeNs(full.baseline.raw) === null) {
      throw new TypeError('known baseline needs a parsable raw updateTime');
    }
    if (!['unknown', 'absent', 'known'].includes(full.baseline.kind)) throw new TypeError(`unknown baseline kind: ${full.baseline.kind}`);
    return { [R().KEYS.sync]: R().nextSyncRecord(prevSync, full, { pageId }) };
  }

  // ---- the plan -------------------------------------------------------------------------------

  // The sync view a v1 migration writes (spec 8.2): the v1 baseline (a ms-only one,
  // spec 17 row 10, reads as Unknown), the trusted syncedCid and the stored baseline uid.
  function v1SyncView(read, v1, syncedCid) {
    return { ...defaultSyncView(), baseline: baselineFromV1(read, v1.baseline), baseUid: nonEmptyOrNull(read[META.baselineUid]), syncedCid };
  }

  // The baseline-uid upgrade seed: without a baseline uid and without lithium_auth, the
  // legacy _fb_uid is the baseline account. Written into lithium_sync.baseUid, no longer into
  // the baseline uid key.
  function withUidSeed(read, view) {
    if (view.baseUid !== null || read[R().KEYS.auth] !== undefined) return view;
    return { ...view, baseUid: nonEmptyOrNull(read[META.uid]) };
  }

  // `read`: the values read under the data lock (legacy keys, lithium_* keys, `sp`).
  // Options: pageId, grant, params, wallNow (as nextDataRecord); `view`: a legacyView of an
  // earlier read to reuse, valid only while its rawKey still matches (the caller checks).
  // Returns { set, fields, status: 'ok' | 'quarantined', backup, droppedCount, syncedCid, spRemove }.
  // When quarantined the caller adds the backup under a key it allocates in the lock and the
  // lithium_quarantine record to the same `set`.
  function planFromLegacy(read, { pageId, grant, params, wallNow, view = null }) {
    const v = view || legacyView(read);
    const prev = read[R().KEYS.data];
    let { lossy, droppedCount } = v;
    let backup = v.backup;
    // A lithium_data value that is not a valid record (and no lithium_migration) is overwritten
    // here; it goes into the backup so nothing is lost.
    if (prev !== undefined && prev !== null && !R().isValidDataRecord(prev)) {
      lossy = true;
      droppedCount += 1;
      backup = { ...backup, [R().KEYS.data]: prev };
    }

    const v1 = v1State(read);
    const contentChanged = v.contentChanged || lossy;
    const clean = v1.trusted && !v1.dirty && !contentChanged;
    const options = {
      fields: v.fields,
      kind: 'migration',
      pageId,
      grant,
      params,
      wallNow,
      syntheticCloud: v1.trusted && !clean,
      // Overview P3; never pristine when lossy (spec 17 row 20).
      pristine: !lossy && v1.edit === 0 && N().isPristineContent(v.fields),
      editTs: v1.editTs,
    };
    // F1: over a value with a valid cid, n5 fixes rev (read rev + 1); otherwise spec 8.2.
    if (!R().hasValidCid(prev)) options.rev = v1.edit + 1;
    const { record, syntheticCid } = R().nextDataRecord(prev, options);

    let syncedCid = null;
    if (v1.trusted) syncedCid = clean ? record.cid : syntheticCid;

    const K = R().KEYS;
    const set = {
      ...v.spWrites,
      [K.data]: record,
      [K.migration]: { from: 'v1', to: R().MIGRATION_LEVEL, at: wallNow() },
    };
    // Records already present are newer than the legacy keys: kept, never overwritten. A transit
    // record (a stage-2 store whose data record is missing or broken) is the sync view's source as
    // in the level-3 completion; otherwise the v1 keys with the trusted syncedCid.
    if (read[K.sync] == null) { // missing or null
      const syncView = read[K.transit] !== undefined ? transitView(read) : v1SyncView(read, v1, syncedCid);
      set[K.sync] = R().nextSyncRecord(null, withUidSeed(read, syncView), { pageId });
    }

    return {
      set,
      fields: v.fields,
      status: lossy ? 'quarantined' : 'ok',
      backup: lossy ? backup : null,
      droppedCount: lossy ? droppedCount : 0,
      syncedCid,
      spRemove: v.spRemove,
    };
  }

  // ---- the auth record from the legacy keys (stage 3a Task 1; addendum A1-3, A1-4) --------------

  // The account the legacy keys describe, as a reuse key for a pending plan: the uid and whether a
  // refresh token is present. The token itself is never compared (presence only).
  function legacyAuthKey(read) {
    const uid = read[META.uid];
    return N().canonicalJson({
      uid: typeof uid === 'string' ? uid : null,
      signedIn: typeof read[META.refresh] === 'string' && read[META.refresh] !== '',
    });
  }

  // The lithium_auth to write with an initialization (D20: in the same `set`), from the values read
  // under the data lock. Returns { set, record, rawKey }:
  //  - lithium_auth present, valid or not -> set {} and record null: it is kept (spec 17 row 7: an
  //    existing auth is never overwritten by the legacy keys; an invalid one reads as signed out
  //    and is not written back);
  //  - else _fb_refresh and _fb_uid non-empty strings -> the signed-in shell (email a string or
  //    null, emailVerified = _fb_email_verified === true); otherwise the signed-out shell. Both
  //    with a new sessionId, a new inc and seq 1.
  // `planned`: an earlier result of a pending initialization (A1-4). While its rawKey still
  // matches, its sessionId and inc are kept, so the session the page showed meanwhile is the one
  // written; the other values come from this read. No legacy key is deleted here (D20).
  function planAuthFromLegacy(read, { pageId, planned = null } = {}) {
    const K = R().KEYS;
    const rawKey = legacyAuthKey(read);
    if (read[K.auth] !== undefined) return { set: {}, record: null, rawKey };
    const refresh = read[META.refresh];
    const uid = read[META.uid];
    const next = typeof refresh === 'string' && refresh !== '' && typeof uid === 'string' && uid !== ''
      ? {
        uid,
        refresh,
        email: typeof read[META.email] === 'string' ? read[META.email] : null,
        emailVerified: read[META.emailVerified] === true,
      }
      : { signedOut: true };
    let record = R().nextAuthRecord(null, next, { newSession: true, pageId });
    if (planned && planned.record && planned.rawKey === rawKey) {
      record = { ...record, inc: planned.record.inc, sessionId: planned.record.sessionId };
    }
    return { set: { [K.auth]: record }, record, rawKey };
  }

  root.LithiumMigrate = Object.freeze({
    FIELD_KEYS,
    WEATHER_CITIES_KEY,
    PROBE_KEYS,
    READ_KEYS,
    LOCAL_STORAGE_KEYS,
    mergeLegacyWeatherCities,
    hasLegacyData,
    legacyRawKey,
    legacyView,
    planFromLegacy,
    SYNC_VIEW_KEYS,
    defaultSyncView,
    syncViewFromRead,
    syncViewWrites,
    mergeSyncView,
    withOwnPending,
    planSyncFromTransit,
    planSyncCompletion,
    LEGACY_AUTH_KEYS,
    planAuthFromLegacy,
  });
})(globalThis);
