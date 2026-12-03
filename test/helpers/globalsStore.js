// A LithiumStore double for firebase.js unit tests (stage 2 Task 11). In these tests the app's
// mirror globals (items, customEngines, selectedEngineId, clocks, mainGridColumns) ARE the local
// state: tests edit them directly, as a page's committed edits would. The double exposes exactly
// what firebase.js's landing path uses over them:
//  - snapshot(): { fields, cid } of the globals now; the cid is their content, so a test that
//    changes the globals between a pull's snapshot and its landing gets local-changed (D10);
//  - replace(fields, { expectedCid, sync, syntheticCloud, quarantine }): local-changed when the
//    globals moved, else writes `lithium_data` ({ cid, fields }) to chrome.storage.local and assigns
//    the globals, then calls the page hooks the app's data event would (render,
//    applyMainGridColumns, #engine-name); a rejected set is 'write-failed' with nothing assigned;
//  - readSyncView / updateSync: the sync view last written (syncedCid = the landed cid); refresh()
//    is a no-op (the globals are always current);
//  - status(): writable, nothing quarantined. No quarantine API (as without a store before);
//  - nextReplaceResult: a result object the next replace() returns instead of writing (tests of
//    firebase.js's mapping of every non-ok status).
// The real store's replace semantics are covered by test/store.replace.test.js and the world tests
// (test/app.commit-entries.test.js, test/characterization/*); test/firebase.sync-download.test.js
// runs firebase.js against the real store.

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

export function installGlobalsStore() {
  let view = { baseline: { kind: 'unknown' }, baseUid: null, syncedCid: null };
  const calls = { replace: [], updateSync: [] };
  const store = {
    calls,
    status: () => ({ load: 'ok', readOnly: false, readOnlyReason: null, quarantined: false, pendingInit: null, canWrite: true }),
    snapshot() {
      const fields = N().deepClone(globalsFields());
      return { fields, cid: cidOf(fields) };
    },
    nextReplaceResult: null,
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
      const next = { ...sync(view), syncedCid: syntheticCloud ? `synthetic:${cid}` : cid };
      try {
        await globalThis.chrome.storage.local.set({ lithium_data: { cid, fields: landed } });
      } catch {
        return { status: 'write-failed' };
      }
      view = next;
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
      view = mutator(view);
      return { status: 'ok', view };
    },
    async readSyncView() {
      return { view, authPresent: true };
    },
    async refresh() {},
  };
  globalThis.LithiumStore = store;
  return store;
}
