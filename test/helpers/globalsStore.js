// A LithiumStore double for firebase.js unit tests (stage 2 Tasks 11, 13). In these tests the app's
// mirror globals (items, customEngines, selectedEngineId, clocks, mainGridColumns) ARE the local
// state: tests edit them directly, as a page's committed edits would. The double exposes exactly
// what firebase.js uses over them:
//  - snapshot(): { fields, cid, anc, pristine: false, editTs (store.editTs) } of the globals now; the cid is their
//    content, so a test that changes the globals makes the state dirty (cid vs syncedCid, Task 13)
//    and, between a pull's snapshot and its landing, gets local-changed (D10). `anc` is
//    [cid, syncedCid]: every edit descends from the synced record (the B2 non-descendant cases run
//    against the real store);
//  - replace(fields, { expectedCid, sync, syntheticCloud, quarantine }): local-changed when the
//    globals moved, else writes `lithium_data` ({ cid, fields }) and the sync view in one set to
//    chrome.storage.local and assigns the globals, then calls the page hooks the app's data event
//    would (render, applyMainGridColumns, #engine-name); a rejected set is 'write-failed' with
//    nothing assigned;
//  - readSyncView / updateSync: the sync view in storage, through the store's own mapping
//    (LithiumMigrate.syncViewFromRead / syncViewWrites: the v1 baseline keys, the baseline uid and
//    lithium_sync_transit), so baseline seeds and assertions on those keys see the real shape;
//  - markSynced(): records the current globals as the synced record (syncedCid = cid), what a
//    test's "clean" starting point is; setupSignedInFirebase calls it once by default;
//  - emit(event): delivers a store event to the subscribers (subscribe);
//  - status(): writable, nothing quarantined, unless setStatus(patch) overrode fields. No
//    quarantine API (as without a store before);
//  - nextReplaceResult: a result object the next replace() returns instead of writing (tests of
//    firebase.js's mapping of every non-ok status).
// The real store's replace semantics are covered by test/store.replace.test.js and the world tests
// (test/app.commit-entries.test.js, test/characterization/*); test/firebase.sync-download.test.js
// and test/firebase.cid-dirty.test.js run firebase.js against the real store.

const N = () => globalThis.LithiumNormalize;

function globalsFields() {
  return {
    items: globalThis.items,
    engines: globalThis.customEngines,
    selected_engine: globalThis.selectedEngineId,
    clocks: globalThis.clocks,
    grid_columns: globalThis.mainGridColumns,
  };
}

const cidOf = (fields) => `g:${N().canonicalJson(fields)}`;

const M = () => globalThis.LithiumMigrate;
const local = () => globalThis.chrome.storage.local;

async function readView() {
  const read = (await local().get([...M().SYNC_VIEW_KEYS, '_fb_refresh'])) || {};
  return { view: M().syncViewFromRead(read), authPresent: !!read._fb_refresh, transit: read.lithium_sync_transit };
}

export function installGlobalsStore() {
  const calls = { replace: [], updateSync: [] };
  const listeners = new Set();
  let statusPatch = {};
  // The last syncedCid this double read or wrote, for snapshot().anc (synchronous).
  let lastSyncedCid = null;
  const store = {
    calls,
    status: () => ({ load: 'ok', readOnly: false, readOnlyReason: null, quarantined: false, pendingInit: null, canWrite: true, ...statusPatch }),
    // Overrides status() fields (e.g. { pendingInit: 'lossy' }); emit({ type: 'status' }) to announce it.
    setStatus(patch) {
      statusPatch = { ...statusPatch, ...patch };
    },
    snapshot() {
      const fields = N().deepClone(globalsFields());
      const cid = cidOf(fields);
      return { fields, cid, anc: lastSyncedCid && lastSyncedCid !== cid ? [cid, lastSyncedCid] : [cid], pristine: false, editTs: store.editTs };
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    emit(event) {
      for (const listener of [...listeners]) listener(event);
    },
    async markSynced() {
      const { transit } = await readView();
      const syncedCid = cidOf(globalsFields());
      // Only the synced cid: the baseline keys stay as the test seeded them.
      await local().set({ lithium_sync_transit: { ...(transit || {}), schema: 1, syncedCid, baselineInvalid: !!(transit && transit.baselineInvalid) } });
      lastSyncedCid = syncedCid;
    },
    nextReplaceResult: null,
    // The record's editTs as snapshot() reports it (a test sets it, as a commit would stamp it).
    editTs: 0,
    async replace(fields, { expectedCid, sync, syntheticCloud = false, quarantine = null } = {}) {
      calls.replace.push({ fields, expectedCid, syntheticCloud, quarantine });
      if (store.nextReplaceResult) {
        const forced = store.nextReplaceResult;
        store.nextReplaceResult = null;
        return forced;
      }
      if (cidOf(globalsFields()) !== expectedCid) return { status: 'local-changed', cid: cidOf(globalsFields()) };
      const landed = N().normalize(fields, 'local').fields;
      const cid = cidOf(landed);
      const syncedCid = syntheticCloud ? `synthetic:${cid}` : cid;
      try {
        const { view, transit } = await readView();
        await local().set({ ...M().syncViewWrites({ ...sync(view), syncedCid }, transit), lithium_data: { cid, fields: landed } });
      } catch {
        return { status: 'write-failed' };
      }
      lastSyncedCid = syncedCid;
      globalThis.items = N().deepClone(landed.items);
      globalThis.customEngines = N().deepClone(landed.engines);
      globalThis.selectedEngineId = landed.selected_engine;
      globalThis.clocks = N().deepClone(landed.clocks);
      globalThis.mainGridColumns = landed.grid_columns;
      // What app.js does on the store's data event.
      if (typeof globalThis.applyMainGridColumns === 'function') globalThis.applyMainGridColumns();
      if (typeof globalThis.render === 'function') globalThis.render();
      const engineName = typeof document !== 'undefined' ? document.getElementById('engine-name') : null;
      if (engineName && typeof globalThis.getSelectedEngine === 'function') engineName.textContent = globalThis.getSelectedEngine().name;
      return { status: 'ok', cid };
    },
    async updateSync(mutator) {
      calls.updateSync.push(mutator);
      let set;
      try {
        const { view: prev, transit } = await readView();
        set = M().syncViewWrites(mutator(prev), transit);
        await local().set(set);
      } catch {
        return { status: 'write-failed' };
      }
      const view = M().syncViewFromRead({ ...set });
      lastSyncedCid = view.syncedCid;
      return { status: 'ok', view };
    },
    async readSyncView() {
      const { view, authPresent } = await readView();
      lastSyncedCid = view.syncedCid;
      return { view, authPresent };
    },
    async refresh() {},
  };
  globalThis.LithiumStore = store;
  return store;
}
