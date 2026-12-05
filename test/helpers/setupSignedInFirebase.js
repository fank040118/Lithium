import { createMockChromeStorage } from './mockChromeStorage.js';
import { createRoutedFetch, jsonResponse } from './mockFetch.js';
import { installGlobalsStore } from './globalsStore.js';
import { authRecord, syncRecord } from './seedStoreRecords.js';
import { granted } from './syncLockWrites.js';

export const TEST_UID = 'test-uid';
const FIRESTORE_DOC_URL_PART = `/documents/users/${TEST_UID}/data/settings`;

export function tokenRoute() {
  return {
    match: (url) => url.includes('securetoken.googleapis.com'),
    respond: async () => jsonResponse(200, {
      id_token: 'fresh-id-token',
      expires_in: '3600',
      refresh_token: 'refreshed-refresh-token',
      user_id: TEST_UID,
    }),
  };
}

export function firestoreGetRoute(responder) {
  return {
    match: (url, options = {}) =>
      url.includes(FIRESTORE_DOC_URL_PART) && (!options.method || options.method === 'GET'),
    respond: (url, options) => responder(url, options),
  };
}

// I3 guard (spec §3.1): every PATCH must carry a Firestore precondition. A
// violation is recorded rather than thrown — a throw inside the fetch double
// would surface as a `network` error and be swallowed by the sync paths — and
// asserted by the global afterEach in test/setup/preconditionGuard.js.
export const preconditionViolations = [];

export function assertNoPreconditionViolations() {
  const found = preconditionViolations.splice(0);
  if (found.length > 0) {
    throw new Error(`PATCH without a precondition: ${found.map((v) => v.url).join(', ')}`);
  }
}

// The precondition query parameters of a PATCH url (absent ones are omitted).
export function preconditionOf(url) {
  const params = new URL(url).searchParams;
  const pre = {};
  if (params.has('currentDocument.updateTime')) pre.updateTime = params.get('currentDocument.updateTime');
  if (params.has('currentDocument.exists')) pre.exists = params.get('currentDocument.exists');
  return pre;
}

export function firestorePatchRoute(responder, { requirePrecondition = true } = {}) {
  return {
    match: (url, options = {}) =>
      url.includes(FIRESTORE_DOC_URL_PART) && options.method === 'PATCH',
    respond: (url, options) => {
      if (requirePrecondition) {
        const pre = preconditionOf(url);
        if (pre.updateTime === undefined && pre.exists === undefined) {
          preconditionViolations.push({ url });
        }
      }
      return responder(url, options);
    },
  };
}

// Default persisted cloud baseline: a Known raw updateTime (with its derived
// ms key) that predates every cloud fixture, so pulls are never "unchanged"
// unless a test opts into it.
export const SEED_UPDATE_TIME = '2024-01-01T00:00:00.000000Z';
export const SEED_UPDATE_MS = Date.parse('2024-01-01T00:00:00Z');

// The sync record (stage 3b: lithium_sync) of the baseline account TEST_UID.
function baselineSeed(baseline) {
  let kind = { kind: 'unknown' };
  if (baseline === 'absent') kind = { kind: 'absent' };
  else if (baseline !== null) kind = { kind: 'known', raw: baseline };
  return { lithium_sync: syncRecord({ baseline: kind, baseUid: TEST_UID }) };
}

// baseline: raw updateTime string (Known), 'absent', or null (Unknown).
// store: installs the LithiumStore double over the app globals (globalsStore.js), which the
// landing needs since stage 2 Task 11; pass false when the test brings its own store.
// synced (with the double): the initial globals are the synced record (syncedCid = their cid), the
// clean starting point; a test then makes the state dirty by changing the globals (Task 13).
// gridColumns: the initial mainGridColumns (part of the synced record).
export async function setupSignedInFirebase(fb, { extraRoutes = [], baseline = SEED_UPDATE_TIME, store = true, synced = true, gridColumns = 4 } = {}) {
  const storage = createMockChromeStorage({
    // Stage 3a Task 2: the auth record the store migrated the legacy keys into.
    lithium_auth: authRecord({ uid: TEST_UID }),
    // The sync record of a signed-in install (baseline account TEST_UID; the stage-2 migration seeds
    // it from _fb_uid, review I7; _loadAuth no longer does, stage 2 Task 14).
    ...baselineSeed(baseline),
  });
  globalThis.chrome = storage;
  // extraRoutes are matched first so a test can override the default token
  // route (e.g. simulate a rejected refresh); tokenRoute() stays as fallback.
  globalThis.fetch = createRoutedFetch([...extraRoutes, tokenRoute()]);
  globalThis.items = [];
  globalThis.customEngines = [];
  globalThis.selectedEngineId = 'google';
  globalThis.clocks = [];
  globalThis.mainGridColumns = gridColumns;
  globalThis.applyWallpaper = () => {};
  globalThis.applyMainGridColumns = () => {};
  globalThis.render = () => {};
  globalThis.getSelectedEngine = () => ({ name: 'Google' });
  document.body.innerHTML = '<div id="engine-name"></div>';
  if (store) {
    const double = installGlobalsStore();
    if (synced) await double.markSynced();
  }

  await fb._loadAuth();
  if (fb._loadCloudBaseline) await fb._loadCloudBaseline();
  return { storage, uid: TEST_UID };
}

// Stage 2 Task 13 (dirtiness is cid vs syncedCid): the synced cid in storage, and whether it is the
// current record's (the globals store double's cid of the globals).
export const storedSyncedCid = (storage) => storage._data.lithium_sync?.syncedCid ?? null;
export const isSyncedNow = (storage) => storedSyncedCid(storage) === globalThis.LithiumStore.snapshot().cid;

// A local edit as a page's commit makes it: the globals change (a new cid, dirty) and the upload is
// scheduled (what firebase.js does on the store's own data event).
export function localEdit(fb, item) {
  globalThis.items = [...(globalThis.items || []), item];
  fb.scheduleSyncToCloud();
}

// Records the current globals as the synced record (the globals store double) and re-reads the sync
// view into fb's memory, as the store's sync event would on the page.
export async function markSynced(fb) {
  await globalThis.LithiumStore.markSynced();
  await fb._loadCloudBaseline();
}

// Sets the persisted cloud baseline to the Known `raw` through the store's sync view (stage 2 ruling
// F8; replaces the removed _setCloudBaseline) and loads it into fb's memory.
export async function setBaseline(fb, raw) {
  const store = globalThis.LithiumStore;
  // As a sync task would: under the sync lock, with its grant (stage 3b A2-4).
  const r = await granted(store).updateSync((view) => ({ ...view, baseline: { kind: 'known', raw } }), { sessionId: store.readAuth().sessionId });
  if (r.status !== 'ok') throw new Error(`setBaseline: ${r.status}`);
  await fb._loadCloudBaseline();
}

// ---- the stored sync record (stage 3b: lithium_sync replaces the v1 baseline keys and the transit
// record) as the tests read and patch it directly ----------------------------------------------------

export const storedSync = (storage) => storage._data.lithium_sync;
export const storedBaseUid = (storage) => storage._data.lithium_sync?.baseUid ?? null;

// The stored baseline in the v1 key's form: the Known raw, 'absent', or undefined (Unknown).
export function storedBaselineRaw(storage) {
  const b = storage._data.lithium_sync?.baseline;
  if (!b || b.kind === 'unknown') return undefined;
  return b.kind === 'absent' ? 'absent' : b.raw;
}

// Patches the stored sync record in place, as another page's write would (a later seq of its inc;
// no storage event).
export function patchStoredSync(storage, patch) {
  const prev = storage._data.lithium_sync || syncRecord();
  storage._data.lithium_sync = { ...prev, seq: prev.seq + 1, ...patch };
}

// A pending of the stage 4 shape (plan addendum A1-2, B-1) of the stored lithium_auth's session, as
// another page would record it; `over` replaces fields.
export function storedSessionPending(storage, over = {}) {
  const auth = storage._data.lithium_auth || {};
  return {
    id: 'pending-1', kind: 'conflict', uid: auth.uid, sessionId: auth.sessionId, initiator: 'other-page', at: 1, info: {}, ...over,
  };
}

// Sets the stored baseline: a raw (Known), 'absent', or null (Unknown).
export function storeBaseline(storage, raw) {
  let baseline = { kind: 'known', raw };
  if (raw === null) baseline = { kind: 'unknown' };
  else if (raw === 'absent') baseline = { kind: 'absent' };
  patchStoredSync(storage, { baseline });
}
