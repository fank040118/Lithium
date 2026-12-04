// Lithium data store: the v2 load (spec §4.3 state matrix, §8; review B1, D26; stage 2 Task 7).
// Split out of store.js (ruling R-T8a / R-T11b, Task 11c).
//
// load() reads everything a load decides on in one read, classifies it (planLoad) and, when the
// row needs a write (fresh, migration, lossy, shell), takes the data lock and decides again on the
// locked re-read (initLocked). A lock-timeout leaves the page writable with a pending
// initialization (state.pendingInit), retried with backoff, on another page's lithium_data event,
// or completed by the next write entry under its own grant (ensureInitializedLocked). Owns the
// load-in-flight promise and the read-only transition (enterReadOnly).
//
// Stage 3a Task 1 (addendum A1-2, A1-4), stage 3b Task 1 (addendum A0-2): a store below
// LithiumRecords.MIGRATION_LEVEL completes lithium_auth from the legacy auth keys
// (LithiumMigrate.planAuthFromLegacy) and lithium_sync from the transit keys
// (LithiumMigrate.planSyncCompletion): a valid data record gets the 'complete' row (writes the
// missing lithium_auth / lithium_sync and lithium_migration only, in one `set`), the other write rows
// take the completion into their own `set` (D20). Every load outcome hands the auth value it read
// or planned to ctx.auth (store-auth.js), which reports a changed view as { type: 'auth', source:
// 'load' }, and the sync view it read or wrote to ctx.sync (no event: the first view a page sees).
//
// Classic script, mounted as globalThis.LithiumStoreLoad. Creates nothing by itself: store.js
// calls create(ctx) once with its shared context (see store.js "context"). Loads before store.js.
(function (root) {
  'use strict';

  // ctx: the store's shared context. Reads ctx.events (startListening, afterLoad) only at call
  // time, so the event part may be attached after this one is created.
  function create(ctx) {
    const {
      KEYS, state, PAGE_ID, LEGACY_LOCAL_STORAGE_KEYS, MAX_CLOUD_BACKUP_KEYS,
      getArea, hasExtensionArea, readLegacyLocalStorage, removeLegacyLocalStorage,
      getLockClient, acquireDataLock, isLockError, recordOptions,
      status, emitAll, ownCids, freezeSnapshot, setRecord,
      parseQuarantine, adoptQuarantine, allocBackupKeyLocked, nextBackupStamp,
    } = ctx;

    let loading = null;

    function present(value) {
      return value !== undefined && value !== null;
    }

    function defaultFields() {
      return LithiumNormalize.normalize({}, 'local').fields;
    }

    // The lithium_migration value of a write that completes the level (the 'complete' row, and the
    // lossy / shell rows below the level): the original `from` is kept.
    function levelMarker(read) {
      const m = read[KEYS.migration];
      const from = m && typeof m === 'object' && typeof m.from === 'string' ? m.from : 'v1';
      return { from, to: LithiumRecords.MIGRATION_LEVEL, at: Date.now() };
    }

    // The auth value a plan shows (A1-4: a pending plan shows the record it will write).
    function shownAuth(read, auth) {
      return auth && auth.record ? auth.record : read[KEYS.auth];
    }

    // Everything a load decides on, in one read; plus the sp_ localStorage
    // copies (only inside the extension, §17 row 21). Absent or unparsable sp_
    // values are skipped / kept raw as before; a getItem that throws sets
    // `spFailed` (ruling R-T7b), see planLoad.
    async function readForLoad(area) {
      const read = await area.get([
        ...LithiumMigrate.READ_KEYS, KEYS.data, KEYS.migration, KEYS.transit, KEYS.auth, KEYS.quarantine, KEYS.sync,
      ]);
      let sp = {};
      let spFailed = false;
      if (hasExtensionArea()) {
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
    // Below MIGRATION_LEVEL (A1-2, 3b A0-2): 'ok' becomes 'complete' (its rawKey is the auth
    // plan's), and lossy / shell carry `auth`, the planAuthFromLegacy result, and `syncSet`, the
    // planSyncCompletion result, their write includes; migration carries `auth` (its plan writes
    // lithium_sync itself). Fresh writes neither (A1-5, m6: level 3 without lithium_sync reads the
    // default view) and unsupported-schema writes nothing. `authRaw` is the auth value the page
    // shows. `previous`: the pending plan, whose auth session is kept while the legacy auth keys
    // still describe the same account (A1-4).
    const COMPLETING_ROWS = Object.freeze(['complete', 'lossy', 'shell', 'migration']);

    function planLoad(read, previous = null) {
      const below = LithiumRecords.migrationLevel(read) < LithiumRecords.MIGRATION_LEVEL;
      const auth = below ? LithiumMigrate.planAuthFromLegacy(read, { pageId: PAGE_ID, planned: previous && previous.auth }) : null;
      const plan = classifyLoad(read, auth);
      const completing = COMPLETING_ROWS.includes(plan.row);
      const planned = completing ? auth : null;
      const syncSet = below && completing && plan.row !== 'migration' ? LithiumMigrate.planSyncCompletion(read, { pageId: PAGE_ID }) : null;
      return { ...plan, auth: planned, syncSet, authRaw: shownAuth(read, planned), syncRead: read };
    }

    function classifyLoad(read, auth) {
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
        if (auth) return { row: 'complete', fields: n.fields, record: data, rawKey: auth.rawKey, quarantineRecord };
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
      if (plan.row === 'complete') {
        // A1-2, 3b A0-2: the data record stays as read; only the missing auth and sync records and
        // the level are written, in one `set`.
        return {
          set: { ...plan.auth.set, ...plan.syncSet, [KEYS.migration]: levelMarker(read) },
          record: prev, dataWritten: false, quarantineRecord: plan.quarantineRecord, newQuarantine: false, spRemove,
        };
      }
      if (plan.row === 'migration') {
        const p = LithiumMigrate.planFromLegacy(read, { ...opts, view: plan.view });
        set = p.set;
        spRemove = p.spRemove;
        if (p.status === 'quarantined') quarantine = { droppedCount: p.droppedCount, backup: p.backup, hasBackup: true };
      } else if (plan.row === 'fresh') {
        const view = LithiumMigrate.legacyView(read); // only its sp_ copies (e.g. a wallpaper)
        const { record } = R.nextDataRecord(prev, { ...opts, kind: 'fresh', fields: plan.fields });
        set = { ...view.spWrites, [KEYS.data]: record, [KEYS.migration]: { from: 'fresh', to: R.MIGRATION_LEVEL, at: Date.now() } };
        spRemove = view.spRemove;
      } else {
        // 'lossy' / 'shell': a new chain from the normalized (or default) fields.
        const { record } = R.nextDataRecord(prev, { ...opts, kind: 'rebuild', fields: plan.fields });
        set = { [KEYS.data]: record };
        quarantine = { droppedCount: plan.droppedCount, backup: plan.backup, hasBackup: plan.row === 'lossy' || plan.hasBackup };
      }
      // A1-2, 3b A0-2 / D20: below the level, the auth and sync completion and the new level join
      // the same `set`.
      if (plan.auth) {
        Object.assign(set, plan.auth.set, plan.syncSet || {}, { [KEYS.migration]: set[KEYS.migration] || levelMarker(read) });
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
      return { set, record: set[KEYS.data], dataWritten: true, quarantineRecord, newQuarantine: quarantine !== null, spRemove };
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
      let plan = planLoad(read, reuse);
      if (plan.row === 'read-failed') return { kind: 'read-failed' };
      // The 'complete' row's rawKey is the auth plan's, kept by planLoad; its fields are always re-read.
      if (reuse && plan.row !== 'complete' && reuse.row === plan.row && reuse.rawKey === plan.rawKey) {
        plan = { ...plan, fields: reuse.fields, view: reuse.view };
      }
      if (plan.row === 'unsupported-schema') return { kind: plan.row, fields: plan.fields, authRaw: plan.authRaw };
      if (plan.row === 'ok') {
        return {
          kind: 'ok', fields: plan.fields, record: plan.record, quarantineRecord: plan.quarantineRecord, newQuarantine: false,
          authRaw: plan.authRaw, syncRead: read,
        };
      }
      const write = await buildInitWrite(area, read, plan, grant);
      // Its events are this page's own (Task 9; A1-8, 3b A1-5), registered before the set.
      if (write.dataWritten) ownCids.add(write.record.cid);
      const ownAuth = write.set[KEYS.auth] !== undefined ? ctx.auth.noteOwnWrite(write.set[KEYS.auth]) : null;
      const ownSync = ctx.sync.noteOwnWrite(write.set);
      const revokeOwn = () => {
        if (ownAuth) ownAuth.revoke();
        ownSync.revoke();
      };
      // The page failed closed while this ran (review Minor 1; A1-9: checked where the write is
      // issued, inside guardedWrite): a page-failed store writes nothing.
      let failed = false;
      try {
        await getLockClient().guardedWrite([grant], () => {
          if (state.readOnlyReason === 'page-failed') {
            failed = true;
            return undefined;
          }
          return area.set(write.set);
        });
      } catch (err) {
        revokeOwn();
        if (isLockError(err, 'lock-lost')) return { kind: 'lock-lost' };
        console.warn('[Lithium] Failed to write the initial data record, store is read-only:', err);
        return { kind: 'read-failed' };
      }
      if (failed) {
        revokeOwn();
        return { kind: 'page-failed' };
      }
      // §8.1: the sp_ copies go only after the write that holds them succeeded.
      removeLegacyLocalStorage(write.spRemove);
      return {
        kind: plan.row === 'fresh' ? 'fresh' : 'ok',
        fields: write.dataWritten ? write.record.fields : plan.fields,
        record: write.record,
        quarantineRecord: write.quarantineRecord,
        newQuarantine: write.newQuarantine,
        authRaw: write.set[KEYS.auth] !== undefined ? write.set[KEYS.auth] : read[KEYS.auth],
        syncRead: { ...read, ...write.set },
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
      ctx.sync.adoptLoaded(plan.syncRead);
      scheduleInitRetry();
      const events = [{ type: 'status' }];
      if (state.quarantined !== wasQuarantined) events.push({ type: 'quarantine' });
      events.push(...ctx.auth.adopt(plan.authRaw, 'load'));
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
      setRecord(outcome.record || null, outcome.fields);
      adoptQuarantine(outcome.quarantineRecord);
      ctx.sync.adoptLoaded(outcome.syncRead);
      const events = [{ type: 'status' }];
      const N = LithiumNormalize;
      if (wasPending && N.canonicalJson(shown) !== N.canonicalJson(state.snapshot.fields)) {
        events.push({ type: 'data', source: 'refresh' });
      }
      if (outcome.newQuarantine || state.quarantined !== wasQuarantined) events.push({ type: 'quarantine' });
      events.push(...ctx.auth.adopt(outcome.authRaw, 'load'));
      return events;
    }

    // Applies an initialization outcome; `plan` is what to show if it has to wait again.
    function settleOutcome(outcome, plan) {
      switch (outcome.kind) {
        case 'read-failed':
          return enterReadOnly('read-failed', 'read-failed', null);
        case 'unsupported-schema':
          return enterReadOnly('unsupported-schema', 'unsupported-schema', outcome.fields, outcome.authRaw);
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
        if (isLockError(err)) return enterReadOnly('lock-unavailable', 'lock-unavailable', plan.fields, plan.authRaw);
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
      if (plan.row === 'unsupported-schema') return enterReadOnly('unsupported-schema', 'unsupported-schema', plan.fields, plan.authRaw);
      if (plan.row === 'ok') {
        return applyLoaded({
          kind: 'ok', fields: plan.fields, record: plan.record, quarantineRecord: plan.quarantineRecord, authRaw: plan.authRaw,
          syncRead: read,
        });
      }
      return initUnderLock(plan);
    }

    function loadV2() {
      try {
        ctx.events.startListening();
      } catch (err) {
        // Never throws either (load() never rejects): a page without a usable storage event API
        // just hears nothing and relies on refresh(); its read below decides the load.
        console.warn('[Lithium] Could not listen to storage changes:', err);
      }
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
            ctx.events.afterLoad();
          });
      }
      return loading;
    }

    // load() and every internal reload (read-only recovery, aborted writes) run the v2 loader.
    function reload() {
      return loadV2();
    }

    // D11: a read-only state, showing `fields` (null: no data) and no pending
    // quarantine view (review m3: a quarantine prompt on a read-only page only
    // has dead buttons). Stops a pending initialization. Returns the events to
    // dispatch; a page-failed store is never changed by anything but a reload.
    // `authRaw`: the auth value the read showed; undefined (no read, e.g. read-failed, or a
    // page failing closed) keeps the cached one. A page failing closed while an initialization
    // was still owed remembers it (state.initAbandoned): its sign-out is refused (A1-6, m7).
    function enterReadOnly(load, reason, fields, authRaw) {
      if (state.readOnlyReason === 'page-failed') return [];
      if (reason === 'page-failed' && state.pendingInit !== null) state.initAbandoned = true;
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
      const authEvents = authRaw === undefined ? [] : ctx.auth.adopt(authRaw, 'load');
      if (wasQuarantined) return [{ type: 'status' }, { type: 'quarantine' }, ...authEvents];
      return [...(same ? [] : [{ type: 'status' }]), ...authEvents];
    }

    return Object.freeze({
      reload, inFlight: () => loading, ensureInitializedLocked, retryPendingInit, enterReadOnly,
    });
  }

  root.LithiumStoreLoad = Object.freeze({ create });
})(globalThis);
