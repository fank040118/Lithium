import { loadStoreModule } from './loadStoreModule.js';
import { seedStoreRecords } from './seedStoreRecords.js';
import { createInProcessLockClient } from './inProcessLockClient.js';

// Captured at import, before a test can install fake timers: the lock double's hand-offs then run
// on real macrotasks, so a test on fake timers neither has to drive them nor sees them counted.
const realSetTimeout = globalThis.setTimeout;
const realClearTimeout = globalThis.clearTimeout;

// firebase.js unit tests against the REAL store (stage 2 Task 11): seeds a lithium_data record over
// `fields` into the test's mock chrome storage (the one setupSignedInFirebase(fb, { store: false })
// installed), boots the store on that same storage with the in-process lock double, loads it, and
// mirrors its snapshot onto the app globals on every `data` event — what app.js's applySnapshot does
// on the page — so assertions on globalThis.items etc. see what the store landed.
// Call unloadStoreModule() in afterEach.
// `lockClient`: a lock double the test controls (default: an in-process one on real timers).
// `seedOptions.keepSignedInBaseline`: passed to assignSeed (not to seedStoreRecords).
// Writes the seed records over a signed-in storage, as given. With `keepSignedInBaseline`, a seeded
// lithium_sync (synced cid, inflight, ...) that names no baseline account keeps the signed-in
// baseline and its account (stage 3b: one record holds both, where the stage-2 seed wrote the
// transit record beside the v1 baseline keys); without it, a seeded baseUid null stays null (an
// Unknown baseline with no baseline account on a signed-in profile; stage 4 B-6).
export function assignSeed(data, seed, { keepSignedInBaseline = false } = {}) {
  const signedInSync = data.lithium_sync;
  Object.assign(data, seed);
  if (keepSignedInBaseline && seed?.lithium_sync && signedInSync && seed.lithium_sync.baseUid === null) {
    data.lithium_sync = { ...seed.lithium_sync, baseline: signedInSync.baseline, baseUid: signedInSync.baseUid };
  }
}

export async function bootRealStore(mockChrome, fields = {}, seedOptions = {}, { lockClient: given = null } = {}) {
  const { keepSignedInBaseline = false, ...recordOptions } = seedOptions;
  assignSeed(mockChrome._data, seedStoreRecords(fields, recordOptions), { keepSignedInBaseline });
  const lockClient = given || createInProcessLockClient({ setTimeout: realSetTimeout, clearTimeout: realClearTimeout });
  const store = loadStoreModule({ storage: mockChrome.storage, lockClient });
  await store.load();
  // Stage 3a Task 2: firebase.js's auth memory mirrors the loaded store's readAuth().
  if (typeof globalThis._loadAuth === 'function') await globalThis._loadAuth();
  const mirror = () => {
    const f = store.snapshot().fields;
    if (!f) return;
    const clone = (v) => JSON.parse(JSON.stringify(v));
    globalThis.items = clone(f.items);
    globalThis.customEngines = clone(f.engines);
    globalThis.selectedEngineId = f.selected_engine;
    globalThis.clocks = clone(f.clocks);
    globalThis.mainGridColumns = f.grid_columns;
    if (typeof globalThis.render === 'function') globalThis.render();
  };
  mirror();
  store.subscribe((event) => { if (event.type === 'data') mirror(); });
  return store;
}

export { realSetTimeout, realClearTimeout };
