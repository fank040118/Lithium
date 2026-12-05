// A LithiumStore double for firebase.js unit tests (stage 2 Tasks 11, 13). In these tests the app's
// mirror globals (items, customEngines, selectedEngineId, clocks, mainGridColumns) ARE the local
// state: tests edit them directly, as a page's committed edits would. The double exposes exactly
// what firebase.js uses over them:
//  - snapshot(): { fields, cid, anc, pristine (store.pristine, default false), editTs (store.editTs) } of the
//    globals now (a test sets store.pristine for a record of defaults never edited, D7); the cid is their
//    content, so a test that changes the globals makes the state dirty (cid vs syncedCid, Task 13)
//    and, between a pull's snapshot and its landing, gets local-changed (D10). `anc` is the chain
//    of the cids snapshot() has shown, newest first (stage 3b Task 3: an in-flight hit needs the
//    upload's cidAtStart among the record's ancestors), plus the last synced cid when not among
//    them: every edit descends from the synced record (the B2 non-descendant cases run against the
//    real store). Content changed back to an earlier one moves that cid to the front;
//  - replace(fields, { expectedCid, sessionId, sync, syntheticCloud, quarantine }): like the store
//    (stage 3a Task 3, D8), sessionId is required (a non-empty string or null; anything else
//    throws) and session-changed with nothing written when the stored lithium_auth has another
//    sessionId; then local-changed when the globals moved, else writes `lithium_data`
//    ({ cid, fields }) and the sync view in one set to chrome.storage.local and assigns the globals, then calls the page hooks the app's data event
//    would (render, applyMainGridColumns, #engine-name); a sync callback result that is not a plain
//    object (or a view the mapping refuses) is aborted / sync-view-invalid, a rejected set 'write-failed', both with
//    nothing assigned;
//  - readSyncView / updateSync(mutator, { sessionId }): the sync view in storage (updateSync with the
//    same sessionId CAS as replace), through the store's own mapping
//    (LithiumMigrate.syncViewFromRead / syncViewWrites): lithium_sync, read below migration level 3
//    from the v1 baseline keys, the baseline uid and lithium_sync_transit (stage 3b A1-1b), so
//    baseline seeds of either shape and assertions on lithium_sync see the real shape. As the store,
//    the result of updateSync's mutator and of replace's `sync` callback merges over the read view
//    (LithiumMigrate.mergeSyncView: a field left out or undefined keeps its value, only null
//    clears), and a pending of another session than the stored lithium_auth's is written as null
//    (LithiumMigrate.withOwnPending; stage 4 B-3, B-6);
//  - pageId(): a fixed id ('globals-store'), the writer of the double's sync records;
//  - readConsistent(): the store's I4 read (stage 3b A1-3) over the globals and the stored sync
//    view, lithium_auth and statusPatch.quarantined (quarantine: store.quarantineRecord, null);
//  - withSyncLock(body, { signal }) (stage 3b A0-5): a pass-through with a grant that never
//    expires (`syncGrants` lists them; a test may set `invalidated` on one); an aborted signal is
//    'aborted', `nextSyncLockResults` are returned instead of running the body, in order;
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
//
// Known gaps against the real store (store-s3a-test-gaps.md, store-s3b-minors.md; tests needing these
// use the real store): no data lock and no sync grant (syncGrant is ignored, never lock-lost / lock-timeout);
// markCloudReland is accepted and ignored (no quarantine record); no read-only refusal for a
// later-schema lithium_sync in updateSync / replace (updateAuth does freeze on one);
// no migration level check (updateSync / replace below level 3 write anyway); no recordProblem
// check (the globals are always a usable record); no quarantine record or lossy landing (quarantine
// is only recorded in calls.replace); no storage events (emit() delivers them by hand); readAuth()
// has no cache (it reads the storage double directly); readConsistent().data is the globals'
// snapshot, never null.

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

const R = () => globalThis.LithiumRecords;

async function readView() {
  const read = (await local().get([...M().SYNC_VIEW_KEYS, 'lithium_auth'])) || {};
  const auth = R().usableAuthRecord(read.lithium_auth);
  return {
    view: M().syncViewFromRead(read),
    authPresent: !!auth && auth.signedOut !== true,
    authSessionId: auth ? auth.sessionId : null,
    authUid: auth && auth.signedOut !== true ? auth.uid : null,
    authRaw: read.lithium_auth,
    prevSync: read.lithium_sync,
  };
}

const PAGE_ID = 'globals-store';
const syncWrites = (view, prevSync) => M().syncViewWrites(view, prevSync, { pageId: PAGE_ID });

// The store's AuthView of a stored lithium_auth value (store-auth.js viewOf).
function authViewOf(raw) {
  if (R().isUnsupportedAuthRecord(raw)) return Object.freeze({ state: 'signed-out', sessionId: null, unsupported: true });
  const record = R().usableAuthRecord(raw);
  if (!record) return Object.freeze({ state: 'signed-out', sessionId: null, unsupported: false });
  if (record.signedOut === true) return Object.freeze({ state: 'signed-out', sessionId: record.sessionId, unsupported: false });
  const { sessionId, uid, refresh, email, emailVerified } = record;
  return Object.freeze({ state: 'signed-in', sessionId, uid, refresh, email, emailVerified, unsupported: false });
}

const LEGACY_AUTH_KEYS = ['_fb_refresh', '_fb_uid', '_fb_email_verified', '_fb_email'];

// The store's sessionId argument rule and the sessionId of the stored lithium_auth (null when none).
// As the store (stage 3b A2-4): a sync view write without the sync task's grant is a TypeError.
function checkSyncGrant(name, syncGrant) {
  if (!syncGrant || typeof syncGrant !== 'object') {
    throw new TypeError(`LithiumStore.${name}: syncGrant (the sync task's sync lock grant) is required`);
  }
}

function checkSessionId(name, sessionId) {
  if (!(sessionId === null || (typeof sessionId === 'string' && sessionId !== ''))) {
    throw new TypeError(`globalsStore.${name}: sessionId must be a non-empty string or null`);
  }
}
async function storedSessionId() {
  const read = (await local().get(['lithium_auth'])) || {};
  const auth = R().usableAuthRecord(read.lithium_auth);
  return auth ? auth.sessionId : null;
}

export function installGlobalsStore() {
  // calls.updateSync: { mutator, sessionId } per call.
  const calls = { replace: [], updateSync: [], updateAuth: [] };
  const listeners = new Set();
  let statusPatch = {};
  // The last syncedCid this double read or wrote, for snapshot().anc (synchronous).
  let lastSyncedCid = null;
  // The cids snapshot() has shown, newest first (snapshot().anc).
  let chain = [];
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
      if (chain[0] !== cid) chain = [cid, ...chain.filter((c) => c !== cid)].slice(0, 20);
      const anc = lastSyncedCid && !chain.includes(lastSyncedCid) ? [...chain, lastSyncedCid] : [...chain];
      return { fields, cid, anc, pristine: store.pristine === true, editTs: store.editTs };
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    emit(event) {
      for (const listener of [...listeners]) listener(event);
    },
    async markSynced() {
      const { view, prevSync } = await readView();
      const syncedCid = cidOf(globalsFields());
      // Only the synced cid: the baseline stays as the test seeded it.
      await local().set(syncWrites({ ...view, syncedCid }, prevSync));
      lastSyncedCid = syncedCid;
      if (chain[0] !== syncedCid) chain = [syncedCid, ...chain.filter((c) => c !== syncedCid)].slice(0, 20);
    },
    nextReplaceResult: null,
    // The record's editTs as snapshot() reports it (a test sets it, as a commit would stamp it).
    editTs: 0,
    async replace(fields, { expectedCid, sessionId, sync, syntheticCloud = false, quarantine = null, syncGrant } = {}) {
      checkSyncGrant('replace', syncGrant);
      checkSessionId('replace', sessionId);
      calls.replace.push({ fields, expectedCid, sessionId, syntheticCloud, quarantine });
      if (store.nextReplaceResult) {
        const forced = store.nextReplaceResult;
        store.nextReplaceResult = null;
        return forced;
      }
      if ((await storedSessionId()) !== sessionId) return { status: 'session-changed' };
      if (cidOf(globalsFields()) !== expectedCid) return { status: 'local-changed', cid: cidOf(globalsFields()) };
      const landed = N().normalize(fields, 'local').fields;
      const cid = cidOf(landed);
      const syncedCid = syntheticCloud ? `synthetic:${cid}` : cid;
      let read;
      try {
        read = await readView();
      } catch {
        return { status: 'write-failed' };
      }
      let set;
      try {
        const { view, prevSync, authRaw } = read;
        // As the store: a result that is not a plain object comes back from the merge as is, for
        // syncViewWrites to refuse (aborted, nothing written).
        const result = sync(view);
        const merged = M().mergeSyncView(view, result);
        const next = merged === result ? result : { ...merged, syncedCid };
        set = { ...syncWrites(M().withOwnPending(next, authRaw), prevSync), lithium_data: { cid, fields: landed } };
      } catch {
        return { status: 'aborted', reason: 'sync-view-invalid' };
      }
      try {
        await local().set(set);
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
    async updateSync(mutator, { sessionId, syncGrant } = {}) {
      checkSessionId('updateSync', sessionId);
      checkSyncGrant('updateSync', syncGrant);
      calls.updateSync.push({ mutator, sessionId });
      if ((await storedSessionId()) !== sessionId) return { status: 'session-changed' };
      let set;
      try {
        const { view: prev, prevSync, authRaw } = await readView();
        set = syncWrites(M().withOwnPending(M().mergeSyncView(prev, mutator(prev)), authRaw), prevSync);
        await local().set(set);
      } catch {
        return { status: 'write-failed' };
      }
      const view = M().syncViewFromRead({ ...set });
      lastSyncedCid = view.syncedCid;
      return { status: 'ok', view };
    },
    pageId: () => PAGE_ID,
    async readSyncView() {
      const { view, authPresent, authSessionId } = await readView();
      lastSyncedCid = view.syncedCid;
      return { view, authPresent, authSessionId };
    },
    syncGrants: [],
    nextSyncLockResults: [],
    async withSyncLock(body, { signal } = {}) {
      if (store.nextSyncLockResults.length > 0) return store.nextSyncLockResults.shift();
      if (signal && signal.aborted) return { status: 'aborted' };
      const grant = { lock: 'sync', holderId: `sync-globals-${store.syncGrants.length + 1}`, invalidated: false, released: false };
      grant.isValid = () => !grant.invalidated && !grant.released;
      grant.release = () => { grant.released = true; };
      grant.whenSettled = () => Promise.resolve();
      store.syncGrants.push(grant);
      try {
        return { status: 'ok', value: await body(grant) };
      } finally {
        grant.release();
      }
    },
    quarantineRecord: null,
    async readConsistent() {
      const { view: sync, authPresent, authSessionId, authUid } = await readView();
      const data = store.snapshot();
      return {
        data,
        writer: typeof data.writer === 'string' ? data.writer : null,
        sync,
        quarantine: store.quarantineRecord,
        auth: { state: authPresent ? 'signed-in' : 'signed-out', uid: authUid, sessionId: authSessionId },
        authPresent,
        authSessionId,
        quarantined: store.status().quarantined === true,
        // As the real store (D7): pristine data is clean too.
        clean: data.pristine === true || (sync.syncedCid !== null && data.cid === sync.syncedCid),
        descends: sync.syncedCid !== null && data.anc.includes(sync.syncedCid),
        baselineValid: authPresent && sync.baseUid === authUid && sync.baseline.kind !== 'unknown',
        sessionOk: (sessionId) => sessionId === authSessionId,
      };
    },
    // The auth record (stage 3a Task 2): readAuth() is the stored lithium_auth as the store's view
    // (the double has no cache: it reads the storage double's data directly). updateAuth follows the
    // store's rules that firebase.js relies on: CAS on the sessionId (session-changed, nothing
    // written), equal content apart from seq / writer is 'unchanged' (nothing written), a sign-out
    // or a uid change flags the baseline Unknown and clears pending in the same set (a sign-out also
    // clears hold and inflight; stage 3b A1-4, stage 4 B-4), a same-uid new session clears a stored
    // pending only, unless the stored lithium_data or lithium_sync has a newer schema (frozen: the
    // auth record only), a sign-out then removes the legacy auth keys. `nextAuthResults`:
    // results the next calls return instead of writing, in order (a test of firebase.js's mapping
    // of every non-ok status).
    readAuth() {
      return authViewOf(globalThis.chrome?._data?.lithium_auth);
    },
    nextAuthResults: [],
    async updateAuth(next, { expectSessionId, newSession } = {}) {
      calls.updateAuth.push({ next, expectSessionId, newSession });
      if (store.nextAuthResults.length > 0) return store.nextAuthResults.shift();
      const read = (await local().get(['lithium_auth', 'lithium_data', ...M().SYNC_VIEW_KEYS])) || {};
      const prev = R().usableAuthRecord(read.lithium_auth);
      const current = prev ? prev.sessionId : null;
      if (current !== expectSessionId) return { status: 'session-changed', sessionId: current };
      const record = R().nextAuthRecord(prev, next, { newSession, pageId: PAGE_ID });
      const strip = ({ seq, writer, ...rest }) => N().canonicalJson(rest);
      if (prev && strip(prev) === strip(record)) return { status: 'unchanged', sessionId: current };
      const set = { lithium_auth: record };
      const signedOut = next.signedOut === true;
      const data = read.lithium_data;
      const frozen = (!!data && Number.isSafeInteger(data.schema) && data.schema > R().SCHEMA)
        || R().isUnsupportedSyncRecord(read.lithium_sync);
      const uidChanged = !signedOut && (!prev || prev.signedOut === true || prev.uid !== record.uid);
      const view = M().syncViewFromRead(read);
      let nextView = null;
      if (signedOut) nextView = { ...view, baseline: { kind: 'unknown' }, pending: null, hold: null, inflight: null };
      else if (uidChanged) nextView = { ...view, baseline: { kind: 'unknown' }, pending: null };
      else if (record.sessionId !== current && view.pending !== null) nextView = { ...view, pending: null };
      if (nextView && !frozen) Object.assign(set, syncWrites(nextView, read.lithium_sync));
      try {
        await local().set(set);
      } catch {
        return { status: 'write-failed' };
      }
      if (signedOut) await local().remove(LEGACY_AUTH_KEYS);
      return { status: 'ok', sessionId: record.sessionId };
    },
    async refresh() {},
  };
  globalThis.LithiumStore = store;
  return store;
}
