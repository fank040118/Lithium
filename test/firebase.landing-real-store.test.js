import { describe, it, expect, vi, afterEach } from 'vitest';
import { loadFirebaseModule } from './helpers/loadFirebaseModule.js';
import { jsonResponse } from './helpers/mockFetch.js';
import { setupSignedInFirebase, firestoreGetRoute, firestorePatchRoute, TEST_UID } from './helpers/setupSignedInFirebase.js';
import { canonLink } from './helpers/canonicalItems.js';
import { bootRealStore, realSetTimeout, realClearTimeout } from './helpers/firebaseRealStore.js';
import { unloadStoreModule } from './helpers/loadStoreModule.js';
import { seedStoreRecords, defaultFields } from './helpers/seedStoreRecords.js';
import { createInProcessLockClient } from './helpers/inProcessLockClient.js';

// firebase.js's landing against the REAL store (stage 2 Task 11a review, test Importants 1 and 3):
// the local-changed re-judge (_afterLocalChanged), the non-ok replace mapping (_landingNotWritten),
// the landing's single sync view write (R-T11d's dual baseline retired) and the dirty-descendant landing. "Another
// page" writes lithium_data (and its sync view) straight into the shared storage, as a commit or a
// landing on another tab would; this page only sees it through the store's locked re-read.

const CLOUD_TIME = '2024-06-02T00:00:00.000000000Z';
const CLOUD_ITEMS = [canonLink('cloud')];
const LOCAL_ITEMS = [canonLink('local')];
const fields = (items, extra = {}) => ({ items, engines: [], selected_engine: 'google', clocks: [], grid_columns: 8, ...extra });

function firestoreDoc(fb, docFields, updateTime = CLOUD_TIME) {
  const enc = {};
  for (const [k, v] of Object.entries(docFields)) enc[k] = fb._toFV(typeof v === 'string' || typeof v === 'number' ? v : JSON.stringify(v));
  return { updateTime, fields: enc };
}

let otherSeq = 0;
// Another tab's write: a new valid lithium_data record over `f`; `synced`: it was a landing, so the sync
// view marks it synced (else a commit, which leaves syncedCid alone).
function otherPageWrites(storage, f, { synced = false } = {}) {
  otherSeq += 1;
  const seed = seedStoreRecords({ ...defaultFields(), ...f }, { record: { cid: `other-${otherSeq}`, anc: [`other-${otherSeq}`], writer: 'other-page' } });
  storage._data.lithium_data = seed.lithium_data;
  if (synced) storage._data.lithium_sync_transit = { schema: 1, syncedCid: seed.lithium_data.cid, baselineInvalid: false };
  return seed.lithium_data.cid;
}

// Signed in, clean, the real store loaded over LOCAL_ITEMS (synced: syncedCid is its cid). `onGet(n)`
// runs before the n-th GET answers. `onDecide(n)` runs right after the n-th pull's fresh read of the
// sync view, i.e. after its store refresh and before its snapshot (stage 2 Task 13): a write made
// there is one this page has not seen when it judges, so its replace() is local-changed. Since Task 14
// the §8 re-read before the refresh is a sync view read too, so the hook waits for the first sync
// view read that follows the refresh's lithium_data read.
async function boot(fb, { docFields = fields(CLOUD_ITEMS), onGet = () => {}, onDecide = null, patch, lockClient } = {}) {
  const net = { gets: 0, patches: [] };
  let decideArmed = false;
  let refreshed = false;
  const { storage } = await setupSignedInFirebase(fb, {
    store: false,
    extraRoutes: [
      firestoreGetRoute(async () => {
        net.gets += 1;
        decideArmed = true;
        refreshed = false;
        await onGet(net.gets);
        return jsonResponse(200, firestoreDoc(fb, docFields));
      }),
      firestorePatchRoute(async (url, options) => {
        net.patches.push(JSON.parse(options.body));
        return patch ? patch(url, options) : jsonResponse(200, { updateTime: '2024-07-01T00:00:00.000000000Z' });
      }),
    ],
  });
  const store = await bootRealStore(storage, fields(LOCAL_ITEMS), { syncedCid: true }, { lockClient });
  await fb._loadCloudBaseline();
  if (onDecide) {
    const local = storage.storage.local;
    const realGet = local.get;
    local.get = async (keys) => {
      const read = await realGet(keys);
      const dataRead = Array.isArray(keys) ? keys.includes('lithium_data') : keys === 'lithium_data';
      const syncViewRead = Array.isArray(keys) && keys.includes('lithium_sync_transit') && !dataRead;
      if (decideArmed && dataRead) refreshed = true;
      if (decideArmed && refreshed && syncViewRead) {
        decideArmed = false;
        await onDecide(net.gets);
      }
      return read;
    };
  }
  return { storage, store, net };
}

afterEach(() => {
  // Drops a debounced upload a test left armed (it would fire after the store is unloaded).
  if (typeof globalThis._resetSession === 'function') globalThis._resetSession();
  vi.useRealTimers();
  vi.restoreAllMocks();
  unloadStoreModule();
  for (const name of ['LithiumStore', 'chrome', 'fetch', 'items', 'customEngines', 'selectedEngineId', 'clocks',
    'mainGridColumns', 'applyWallpaper', 'applyMainGridColumns', 'render', 'getSelectedEngine', 'onSyncConflict']) {
    delete globalThis[name];
  }
  document.body.innerHTML = '';
});

describe('local-changed re-judge (_afterLocalChanged; review #2 m8, #3 m6)', () => {
  it('another page landed the same cloud content: adopted, no second landing, no conflict', async () => {
    const fb = loadFirebaseModule();
    let otherCid;
    const { storage, net } = await boot(fb, { onDecide: () => { otherCid = otherPageWrites(storage, fields(CLOUD_ITEMS), { synced: true }); } });

    expect(await fb._runPullTask({ mode: 'forced' })).toEqual({ applied: true, outcome: 'adopted' });

    expect(storage._data.lithium_data.cid).toBe(otherCid);
    expect(storage._data.lithium_sync_transit.syncedCid).toBe(otherCid);
    expect(storage._data._fb_cloud_update_time).toBe(CLOUD_TIME);
    expect(fb.fbGetSyncConflict()).toBeNull();
    expect(net.gets).toBe(1);
    expect(globalThis.items).toEqual(CLOUD_ITEMS);
  });

  it('A->B->A on another page (same content, new cid, not synced) is dirty: a conflict, nothing landed', async () => {
    const fb = loadFirebaseModule();
    let otherCid;
    const { storage } = await boot(fb, { onGet: () => { otherCid = otherPageWrites(storage, fields(LOCAL_ITEMS)); } });

    expect(await fb._runPullTask({ mode: 'forced' })).toEqual({ applied: false, outcome: 'conflict' });

    expect(storage._data.lithium_data.cid).toBe(otherCid);
    expect(storage._data.lithium_data.fields.items).toEqual(LOCAL_ITEMS);
    expect(fb.fbGetSyncConflict()).not.toBeNull();
  });

  it('a clean local state pulls again once, and that pull lands', async () => {
    const fb = loadFirebaseModule();
    const older = [canonLink('older-cloud')];
    const { storage, net } = await boot(fb, { onDecide: (n) => { if (n === 1) otherPageWrites(storage, fields(older), { synced: true }); } });

    expect(await fb._runPullTask({ mode: 'forced' })).toEqual({ applied: true, outcome: 'applied' });

    expect(net.gets).toBe(2);
    expect(storage._data.lithium_data.fields.items).toEqual(CLOUD_ITEMS);
    expect(fb.fbGetSyncConflict()).toBeNull();
  });

  it('a second local-changed after the one re-pull skips the task as local-changed', async () => {
    const fb = loadFirebaseModule();
    let lastCid;
    const { storage, net } = await boot(fb, {
      onDecide: (n) => { lastCid = otherPageWrites(storage, fields([canonLink(`other-${n}`)]), { synced: true }); },
    });

    expect(await fb._runPullTask({ mode: 'forced' })).toEqual({ applied: false, outcome: 'local-changed' });

    expect(net.gets).toBe(2);
    expect(storage._data.lithium_data.cid).toBe(lastCid);
    expect(storage._data.lithium_data.fields.items).toEqual([canonLink('other-2')]);
    expect(fb.fbGetSyncConflict()).toBeNull();
    expect(fb._syncErrorToastKey('local-changed')).toBe('store.toast.busy');
  });

  // Stage 2 Task 13: the record on display is landed again as a dirty descendant of this cloud
  // version (syntheticCloud), so the local value is re-uploaded without a compare.
  it('equal but a field skipped by the cloud: adopted, the local value re-uploaded, not marked synced (I8)', async () => {
    const fb = loadFirebaseModule();
    const docFields = fields(CLOUD_ITEMS);
    delete docFields.clocks; // the cloud has no opinion on clocks
    const localClocks = [{ id: 'c1', tz: 'Asia/Tokyo', key: 'tokyo' }];
    let otherCid;
    const { storage } = await boot(fb, {
      docFields,
      onDecide: () => { otherCid = otherPageWrites(storage, fields(CLOUD_ITEMS, { clocks: localClocks })); },
    });

    expect(await fb._runPullTask({ mode: 'forced' })).toEqual({ applied: true, outcome: 'adopted' });

    const record = storage._data.lithium_data;
    expect(record.base).toBe(otherCid);
    expect(record.fields.clocks).toEqual(localClocks);
    expect(fb._isDirty()).toBe(true);
    const { syncedCid } = storage._data.lithium_sync_transit;
    expect(syncedCid).not.toBe(record.cid);
    expect(record.anc).toContain(syncedCid);
  });

  it('equal only after normalization (a lossless cloud reshape): the canonical form is re-uploaded (review Minor d)', async () => {
    const fb = loadFirebaseModule();
    let otherCid;
    const { storage } = await boot(fb, {
      docFields: fields([{ id: 'cloud' }]), // normalizes to canonLink('cloud'): changed, not lossy
      onDecide: () => { otherCid = otherPageWrites(storage, fields(CLOUD_ITEMS)); },
    });

    expect(await fb._runPullTask({ mode: 'forced' })).toEqual({ applied: true, outcome: 'adopted' });

    expect(fb._isDirty()).toBe(true);
    expect(storage._data.lithium_sync_transit.syncedCid).not.toBe(otherCid);
  });
});

describe('a landing that is not written (_landingNotWritten; addendum A row 1)', () => {
  it('lock-timeout: storage-unavailable, nothing written, baseline not adopted', async () => {
    const fb = loadFirebaseModule();
    const lockClient = createInProcessLockClient({ setTimeout: realSetTimeout, clearTimeout: realClearTimeout, waitTimeout: 30 });
    const { storage } = await boot(fb, {
      lockClient,
      onGet: async () => { await lockClient.acquire('data', { holderId: 'other-page' }); },
    });
    const before = storage._data.lithium_data;

    await expect(fb._runPullTask({ mode: 'forced' })).rejects.toMatchObject({ code: 'storage-unavailable' });

    expect(storage._data.lithium_data).toBe(before);
    expect(storage._data._fb_cloud_update_time).not.toBe(CLOUD_TIME);
  });

  it('lock-unavailable: storage-read-only, nothing written', async () => {
    const fb = loadFirebaseModule();
    const lockClient = createInProcessLockClient({ setTimeout: realSetTimeout, clearTimeout: realClearTimeout });
    const { storage } = await boot(fb, { lockClient, onGet: () => { lockClient.setUnavailable(true); } });
    const before = storage._data.lithium_data;

    expect(await fb._runPullTask({ mode: 'forced' })).toEqual({ applied: false, outcome: 'storage-read-only' });

    expect(storage._data.lithium_data).toBe(before);
    expect(storage._data._fb_cloud_update_time).not.toBe(CLOUD_TIME);
  });

  it('a page that failed closed during the GET: storage-read-only, nothing written', async () => {
    const fb = loadFirebaseModule();
    const { storage, store } = await boot(fb, { onGet: () => { store.failClosed(); } });
    const before = storage._data.lithium_data;

    expect(await fb._runPullTask({ mode: 'forced' })).toEqual({ applied: false, outcome: 'storage-read-only' });

    expect(storage._data.lithium_data).toBe(before);
  });

  // The statuses a real store produces only under rare interleavings, through the globals double.
  it.each([
    [{ status: 'read-only' }, { outcome: 'storage-read-only' }],
    [{ status: 'lock-unavailable' }, { outcome: 'storage-read-only' }],
    [{ status: 'write-failed' }, { code: 'storage-unavailable' }],
    [{ status: 'lock-timeout' }, { code: 'storage-unavailable' }],
    [{ status: 'lock-lost' }, { code: 'storage-unavailable' }],
    [{ status: 'write-unknown' }, { code: 'storage-unavailable' }],
    [{ status: 'aborted', reason: 'record-invalid' }, { code: 'storage-unavailable' }],
    [{ status: 'session-changed' }, { outcome: 'session-changed' }],
  ])('replace %j -> %j, baseline not adopted', async (result, expected) => {
    const fb = loadFirebaseModule();
    const { storage } = await setupSignedInFirebase(fb, {
      extraRoutes: [firestoreGetRoute(async () => jsonResponse(200, firestoreDoc(fb, fields(CLOUD_ITEMS))))],
    });
    globalThis.LithiumStore.nextReplaceResult = result;
    const baseline = storage._data._fb_cloud_update_time;

    const pull = fb._runPullTask({ mode: 'forced' });
    if (expected.code) await expect(pull).rejects.toMatchObject(expected);
    else expect(await pull).toEqual({ applied: false, ...expected });

    expect(storage._data._fb_cloud_update_time).toBe(baseline);
    expect(storage._data).not.toHaveProperty('lithium_data');
  });
});

describe('the landing write (R-T11d retired by Task 13 / F8, D5a)', () => {
  it('the sync view goes with the data in one set; no separate legacy baseline write', async () => {
    const fb = loadFirebaseModule();
    const { storage } = await boot(fb);
    const sets = [];
    const realSet = storage.storage.local.set;
    storage.storage.local.set = async (obj) => { sets.push(JSON.parse(JSON.stringify(obj))); return realSet(obj); };

    expect(await fb._runPullTask({ mode: 'forced' })).toMatchObject({ applied: true });

    const landing = sets.find((obj) => 'lithium_data' in obj);
    expect(landing).toMatchObject({ _fb_cloud_update_time: CLOUD_TIME, _fb_sync_baseline_uid: TEST_UID });
    expect(sets.filter((obj) => '_fb_cloud_update_time' in obj)).toEqual([landing]);
    expect(fb._getCloudBaseline().baseline).toMatchObject({ kind: 'known', raw: CLOUD_TIME });
    expect(landing.lithium_sync_transit).toMatchObject({ baselineInvalid: false, syncedCid: landing.lithium_data.cid });
  });

  it('a reshaped cloud lands as a dirty descendant and its canonical form is uploaded', async () => {
    vi.useFakeTimers();
    const fb = loadFirebaseModule();
    const { storage, net } = await boot(fb, {
      docFields: fields([{ id: 'cloud', type: 'link', name: 'CLOUD', url: 'https://cloud.test' }], { grid_columns: 99 }),
    });

    expect(await fb._runPullTask({ mode: 'forced' })).toMatchObject({ applied: true });

    const record = storage._data.lithium_data;
    const { syncedCid } = storage._data.lithium_sync_transit;
    expect(syncedCid).not.toBe(record.cid);
    expect(record.anc).toEqual([record.cid, syncedCid]);
    expect(fb._isDirty()).toBe(true);

    for (let i = 0; i < 50 && net.patches.length === 0; i += 1) await vi.advanceTimersByTimeAsync(100);
    expect(net.patches).toHaveLength(1);
    expect(JSON.parse(net.patches[0].fields.items.stringValue)).toEqual(record.fields.items);
    expect(Number(net.patches[0].fields.grid_columns.integerValue ?? net.patches[0].fields.grid_columns.stringValue)).toBe(12);
  });
});
