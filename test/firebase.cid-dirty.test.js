import { describe, it, expect, vi, afterEach } from 'vitest';
import { loadFirebaseModule } from './helpers/loadFirebaseModule.js';
import { jsonResponse } from './helpers/mockFetch.js';
import {
  setupSignedInFirebase, firestoreGetRoute, firestorePatchRoute, preconditionOf, tokenRoute, SEED_UPDATE_TIME, TEST_UID,
  storeBaseline,
} from './helpers/setupSignedInFirebase.js';
import { canonLink } from './helpers/canonicalItems.js';
import { realSetTimeout, realClearTimeout, assignSeed } from './helpers/firebaseRealStore.js';
import { loadStoreModule, unloadStoreModule } from './helpers/loadStoreModule.js';
import { createInProcessLockClient } from './helpers/inProcessLockClient.js';
import { seedStoreRecords } from './helpers/seedStoreRecords.js';

// Stage 2 Task 13a (spec §4.6, D7, D16, review B2 / I9, ruling R-T11g): dirtiness is the store
// record's cid against the sync view's syncedCid, uploads move syncedCid to the uploaded record's
// cid, a pristine record is never dirty, and a dirty record that does not descend from the synced
// one is compared before any PATCH. Every case runs firebase.js against the REAL store.

const CLOUD_TIME = '2024-06-02T00:00:00.000000000Z';
const NEWER_TIME = '2024-06-05T00:00:00.000000000Z';
const PATCH_TIME = '2024-07-01T00:00:00.000000000Z';
const LOCAL_ITEMS = [canonLink('local')];
const CLOUD_ITEMS = [canonLink('cloud')];
const fields = (items, extra = {}) => ({ items, engines: [], selected_engine: 'google', clocks: [], grid_columns: 8, ...extra });

function firestoreDoc(fb, docFields, updateTime = CLOUD_TIME) {
  const enc = {};
  for (const [k, v] of Object.entries(docFields)) enc[k] = fb._toFV(typeof v === 'string' || typeof v === 'number' ? v : JSON.stringify(v));
  return { updateTime, fields: enc };
}

// The cloud double: `doc` is what a GET returns (null: 404); a PATCH whose updateTime precondition
// is not the doc's time is rejected (400 FAILED_PRECONDITION), else it becomes the doc. `log`
// records 'GET' / 'PATCH' in order. `beforeGet`: runs (awaited, once) inside the next GET, before
// it answers.
function cloud(fb) {
  const net = { doc: null, log: [], patches: [], failPatch: null, beforeGet: null };
  net.routes = [
    firestoreGetRoute(async () => {
      net.log.push('GET');
      if (net.beforeGet) {
        const run = net.beforeGet;
        net.beforeGet = null;
        await run();
      }
      return net.doc ? jsonResponse(200, net.doc) : jsonResponse(404, {});
    }),
    firestorePatchRoute(async (url, options) => {
      net.log.push('PATCH');
      const body = JSON.parse(options.body);
      net.patches.push(body);
      if (net.failPatch) return net.failPatch(url, options);
      const pre = preconditionOf(url);
      const current = net.doc ? net.doc.updateTime : null;
      const ok = pre.exists === 'false' ? current === null : fb._sameUpdateTime(pre.updateTime, current);
      if (!ok) return jsonResponse(400, { error: { status: 'FAILED_PRECONDITION', message: 'FAILED_PRECONDITION' } });
      net.doc = { updateTime: PATCH_TIME, fields: body.fields };
      return jsonResponse(200, { updateTime: PATCH_TIME });
    }),
  ];
  return net;
}

// Signed in (baseline SEED_UPDATE_TIME unless given; null: none) with the extra storage keys `seed`
// (e.g. seedStoreRecords(...), or v1 keys), then the real store loaded over that storage (the lock
// double on real timers, so a test on fake timers only drives firebase.js's debounce), the sync view
// read into fb and fb following the store's events (fbInit's _subscribeStore).
// `onToken`: runs (awaited) inside the next token refresh, i.e. inside an upload's token await
// right before its payload is taken (I4). `lockOptions`: extra options for the lock double (e.g. a
// short waitTimeout). `armableToken`: every token request refreshes (the token expires at once),
// and `armToken(fn, { skip })` runs `fn` (awaited) inside the refresh after the next `skip` ones.
async function boot({ seed, baseline = SEED_UPDATE_TIME, onToken = null, lockOptions = {}, armableToken = false } = {}) {
  const fb = loadFirebaseModule();
  const net = cloud(fb);
  const routes = [...net.routes];
  let armed = null;
  const armToken = (fn, { skip = 0 } = {}) => { armed = { fn, skip }; };
  if (armableToken) {
    routes.unshift({
      match: tokenRoute().match,
      respond: async () => {
        if (armed && armed.skip > 0) armed.skip -= 1;
        else if (armed) {
          const run = armed.fn;
          armed = null;
          await run();
        }
        return jsonResponse(200, { id_token: 'short-id-token', expires_in: '1', refresh_token: 'r', user_id: TEST_UID });
      },
    });
  }
  if (onToken) {
    const token = tokenRoute();
    let hook = onToken;
    routes.unshift({
      match: token.match,
      respond: async (...args) => {
        const run = hook;
        hook = null;
        if (run) await run();
        return token.respond(...args);
      },
    });
  }
  const { storage } = await setupSignedInFirebase(fb, { store: false, baseline, extraRoutes: routes });
  assignSeed(storage._data, seed, { keepSignedInBaseline: true });
  const lockClient = createInProcessLockClient({ setTimeout: realSetTimeout, clearTimeout: realClearTimeout, ...lockOptions });
  const store = loadStoreModule({ storage: storage.storage, lockClient });
  await store.load();
  await fb._loadAuth();
  await fb._loadCloudBaseline();
  fb._subscribeStore();
  return { fb, net, storage, store, lockClient, armToken };
}

// Waits (real time: the store's lock hand-offs run on real macrotasks) until `cond()` holds.
async function until(cond, what = 'condition') {
  for (let i = 0; i < 400; i += 1) {
    if (cond()) return;
    await new Promise((resolve) => { realSetTimeout(resolve, 2); });
    if (vi.isFakeTimers()) await vi.advanceTimersByTimeAsync(0);
  }
  throw new Error(`timed out waiting for ${what}`);
}

// Runs every debounced upload to completion: fires the debounce timer whenever it is armed and waits
// (real time) until the sync queue is idle and stays so for a few real ticks (a store data event can
// follow its write's lock release).
async function runDebounced(fb) {
  let idleTicks = 0;
  for (let i = 0; i < 1000 && idleTicks < 5; i += 1) {
    await new Promise((resolve) => { realSetTimeout(resolve, 2); });
    const state = fb._getSyncDebugState();
    if (state.uploadScheduled) await vi.advanceTimersByTimeAsync(2100);
    else await vi.advanceTimersByTimeAsync(0);
    idleTicks = state.syncBusy || state.uploadScheduled ? 0 : idleTicks + 1;
  }
  if (idleTicks < 5) throw new Error('runDebounced: the sync queue did not go idle');
}

const synced = (storage) => storage._data.lithium_sync?.syncedCid ?? null;
// firebase.js's debounced upload timer is armed.
const scheduled = (fb) => fb._getSyncDebugState().uploadScheduled;

afterEach(() => {
  if (typeof globalThis._resetSession === 'function') globalThis._resetSession();
  vi.useRealTimers();
  vi.restoreAllMocks();
  unloadStoreModule();
  for (const name of ['LithiumStore', 'chrome', 'fetch', 'items', 'customEngines', 'selectedEngineId', 'clocks',
    'mainGridColumns', 'applyWallpaper', 'applyMainGridColumns', 'render', 'getSelectedEngine', 'onSyncConflict',
    'showQuarantinePrompt', 'showToast', 't']) {
    delete globalThis[name];
  }
  document.body.innerHTML = '';
});


// The store's readConsistent with the stored record's cid replaced by `cid` (the I4 block's payload
// read, stage 3b A2-7).
function withConsistentCid(cid, real = globalThis.LithiumStore) {
  globalThis.LithiumStore = {
    ...real,
    readConsistent: async () => {
      const c = await real.readConsistent();
      return { ...c, data: { ...c.data, cid } };
    },
  };
}

describe('dirtiness is cid vs syncedCid', () => {
  it('edit makes the state dirty via a new cid and schedules one upload', async () => {
    vi.useFakeTimers();
    const { fb, net, storage, store } = await boot({ seed: seedStoreRecords(fields(LOCAL_ITEMS), { syncedCid: true }) });
    net.doc = firestoreDoc(fb, fields(LOCAL_ITEMS), SEED_UPDATE_TIME);
    expect(fb._isDirty()).toBe(false);

    expect((await store.commit((d) => { d.grid_columns = 10; })).status).toBe('ok');

    expect(fb._isDirty()).toBe(true);
    await until(() => scheduled(fb), 'the upload to be scheduled');
    await runDebounced(fb);
    expect(net.log).toEqual(['PATCH']);
    expect(synced(storage)).toBe(store.snapshot().cid);
    expect(fb._isDirty()).toBe(false);
  });

  // Stage 3b A4-3: an upload is scheduled for dirty data whatever wrote it (stage 2 left another
  // page's edit to that page, which may close before its debounce).
  it('other-page edit that leaves the record dirty schedules an upload', async () => {
    vi.useFakeTimers();
    const { fb, storage, store } = await boot({ seed: seedStoreRecords(fields(LOCAL_ITEMS), { syncedCid: true }) });
    // Another tab's commit, as this page hears of it (the store re-read, then the event it relays).
    storage._data.lithium_data = seedStoreRecords(fields(LOCAL_ITEMS, { grid_columns: 11 }), { record: { cid: 'other-cid', anc: ['other-cid'] } }).lithium_data;
    await store.refresh();
    fb._onStoreEvent({ type: 'data', source: 'other-page', cid: 'other-cid' });

    expect(fb._isDirty()).toBe(true);
    expect(scheduled(fb)).toBe(true);
  });

  it('edit during an in-flight PATCH stays dirty after success (cidAtStart)', async () => {
    vi.useFakeTimers();
    const { fb, net, storage, store } = await boot({ seed: seedStoreRecords(fields(LOCAL_ITEMS), { dirty: true }) });
    net.doc = firestoreDoc(fb, fields(LOCAL_ITEMS), SEED_UPDATE_TIME);
    const startCid = store.snapshot().cid;
    let edited = null;
    net.failPatch = null;
    const realPatch = net.routes[1].respond;
    net.routes[1].respond = async (url, options) => {
      if (!edited) edited = store.commit((d) => { d.grid_columns = 11; });
      await edited;
      return realPatch(url, options);
    };

    await expect(fb.syncToCloud()).resolves.toMatchObject({ ok: true, skipped: false });

    expect(synced(storage)).toBe(startCid);
    expect(store.snapshot().cid).not.toBe(startCid);
    expect(fb._isDirty()).toBe(true);
    await runDebounced(fb);
    expect(net.log).toEqual(['PATCH', 'PATCH']);
    expect(fb._isDirty()).toBe(false);
  });
});

describe('in-flight snapshot (D16)', () => {
  it('in-flight snapshot hit adopts and is clean only when cid is unchanged', async () => {
    const { fb, net, storage, store } = await boot({ seed: seedStoreRecords(fields(LOCAL_ITEMS), { dirty: true }) });
    net.doc = firestoreDoc(fb, fields(LOCAL_ITEMS), SEED_UPDATE_TIME);
    const startCid = store.snapshot().cid;
    net.failPatch = async () => { throw new TypeError('Failed to fetch'); };
    await expect(fb.syncToCloud()).rejects.toMatchObject({ code: 'network' });
    // Stage 3b A3-2b: the persisted in-flight list.
    expect(storage._data.lithium_sync.inflight).toMatchObject([{ cidAtStart: startCid }]);

    // The PATCH did land: the cloud holds exactly its payload.
    net.doc = { updateTime: NEWER_TIME, fields: net.patches[0].fields };
    expect(await fb._runPullTask()).toEqual({ applied: true, outcome: 'adopted' });
    expect(synced(storage)).toBe(startCid);
    expect(fb._isDirty()).toBe(false);

    // Again, with an edit made after the failed PATCH: adopted, but still dirty.
    expect((await store.commit((d) => { d.grid_columns = 11; })).status).toBe('ok');
    const editedCid = store.snapshot().cid;
    expect((await store.commit((d) => { d.grid_columns = 12; })).status).toBe('ok');
    net.doc = firestoreDoc(fb, fields(LOCAL_ITEMS, { grid_columns: 12 }), NEWER_TIME);
    // Make the next PATCH (grid 12) fail on the network, then edit once more.
    await expect(fb.syncToCloud()).rejects.toMatchObject({ code: 'network' });
    const second = storage._data.lithium_sync.inflight.at(-1);
    expect(second.cidAtStart).not.toBe(editedCid);
    expect((await store.commit((d) => { d.grid_columns = 9; })).status).toBe('ok');
    net.doc = { updateTime: '2024-06-06T00:00:00.000000000Z', fields: net.patches[1].fields };
    expect(await fb._runPullTask()).toEqual({ applied: true, outcome: 'adopted' });
    expect(synced(storage)).toBe(second.cidAtStart);
    expect(fb._isDirty()).toBe(true);
  });
});

describe('D7: pristine', () => {
  it('pristine data is never auto-uploaded and lands cloud data silently', async () => {
    vi.useFakeTimers();
    const hook = vi.fn();
    globalThis.onSyncConflict = hook;
    const { fb, net, store } = await boot({ seed: seedStoreRecords({}, { pristine: true }), baseline: null });
    net.doc = firestoreDoc(fb, fields(CLOUD_ITEMS));
    expect(store.snapshot().pristine).toBe(true);
    expect(fb._isDirty()).toBe(false);

    await expect(fb.syncToCloud()).resolves.toEqual({ ok: true, skipped: true, reason: 'clean' });
    expect(net.log).toEqual([]);

    await fb._pullAfterSignIn({ trigger: 'startup' });
    expect(store.snapshot().fields.items).toEqual(CLOUD_ITEMS);
    expect(hook).not.toHaveBeenCalled();
    expect(fb.fbGetSyncConflict()).toBeNull();
    await runDebounced(fb);
    expect(net.log).toEqual(['GET']);
  });

  // Addendum D7 (old behavior 2): a new device's first edit used to upload the defaults plus that
  // edit over the account's cloud data. The edited record has no synced ancestor: compared first.
  it('a new device\'s first edit is compared before upload, never PATCHed over the cloud', async () => {
    vi.useFakeTimers();
    const { fb, net, store } = await boot({ seed: seedStoreRecords({}, { pristine: true }), baseline: null });
    net.doc = firestoreDoc(fb, fields(CLOUD_ITEMS));

    expect((await store.commit((d) => { d.grid_columns = 10; })).status).toBe('ok');
    expect(store.snapshot().pristine).toBe(false);
    await runDebounced(fb);

    expect(net.log).toEqual(['GET']);
    expect(fb.fbGetSyncConflict()).not.toBeNull();
    expect(net.doc.fields.items.stringValue).toBe(JSON.stringify(CLOUD_ITEMS));
  });
});

describe('review B2: a dirty non-descendant is compared before any PATCH', () => {
  // A shell row (lithium_migration present, lithium_data gone) rebuilds the defaults as a new chain
  // with a pending quarantine; the sync view still names the old synced record.
  async function bootShell() {
    const old = seedStoreRecords(fields(CLOUD_ITEMS), { syncedCid: true });
    const booted = await boot({ seed: { lithium_migration: old.lithium_migration, lithium_sync: old.lithium_sync } });
    booted.net.doc = firestoreDoc(booted.fb, fields(CLOUD_ITEMS), SEED_UPDATE_TIME);
    return booted;
  }

  it('after a shell rebuild and continue-sync, the next edit triggers a compare and a conflict instead of a PATCH', async () => {
    vi.useFakeTimers();
    const { fb, net, store } = await bootShell();
    expect(store.status().quarantined).toBe(true);
    expect(fb._isDirty()).toBe(true);

    expect(await store.quarantine.resolve('continue')).toBe('ok');
    expect(store.status().quarantined).toBe(false);
    expect((await store.commit((d) => { d.grid_columns = 10; })).status).toBe('ok');
    await runDebounced(fb);

    // The cloud is unchanged since the baseline, so a direct PATCH would have succeeded.
    expect(net.log).toEqual(['GET']);
    expect(fb.fbGetSyncConflict()).not.toBeNull();
    expect(net.patches).toEqual([]);
  });

  it('choose-local after a shell rebuild completes the upload without another compare', async () => {
    vi.useFakeTimers();
    const { fb, net, store } = await bootShell();
    await store.quarantine.resolve('continue');
    await runDebounced(fb);
    expect(fb.fbGetSyncConflict()).not.toBeNull();
    net.log.length = 0;

    await expect(fb.fbResolveSyncConflict('local')).resolves.toEqual({ ok: true });

    expect(net.log).toEqual(['PATCH']);
    expect(fb._isDirty()).toBe(false);
  });

  it('first upload after an untrusted migration compares before patching', async () => {
    vi.useFakeTimers();
    // v1 keys of a device with no baseline (signed out when it updated): an untrusted migration,
    // syncedCid null.
    const { fb, net, storage } = await boot({
      baseline: null,
      seed: {
        startpage_items: LOCAL_ITEMS, startpage_engines: [], startpage_selected_engine: 'google',
        startpage_clocks: [], startpage_grid_columns: 8, _fb_edit_rev: 1, _fb_synced_rev: 1,
      },
    });
    // The device then got a Known baseline equal to the cloud's version (a direct PATCH would pass
    // its precondition and overwrite the cloud).
    storeBaseline(storage, SEED_UPDATE_TIME);
    await fb._loadCloudBaseline();
    net.doc = firestoreDoc(fb, fields(CLOUD_ITEMS), SEED_UPDATE_TIME);
    expect(synced(storage)).toBeNull();
    expect(fb._isDirty()).toBe(true);

    await expect(fb.syncToCloud()).resolves.toEqual({ ok: true, skipped: true, reason: 'conflict' });

    expect(net.log).toEqual(['GET']);
    expect(net.patches).toEqual([]);
  });

  // E17: a migration `set` that wrote lithium_data but not the transit: no synced cid at all.
  it('a migration set that wrote only lithium_data is non-descendant and compared before upload', async () => {
    const seed = seedStoreRecords(fields(CLOUD_ITEMS));
    const { fb, net, storage, store } = await boot({ seed });
    net.doc = firestoreDoc(fb, fields(CLOUD_ITEMS), SEED_UPDATE_TIME);
    expect(synced(storage)).toBeNull();

    // Same content: adopted and clean, nothing uploaded.
    await expect(fb.syncToCloud()).resolves.toEqual({ ok: true, skipped: true, reason: 'up-to-date' });

    expect(net.log).toEqual(['GET']);
    expect(synced(storage)).toBe(store.snapshot().cid);
    expect(fb._isDirty()).toBe(false);
  });

  // Review #2 m2: a landing `set` that wrote lithium_data only leaves the old sync view; the landed
  // record's anc still holds the old syncedCid, so it is a dirty descendant: uploaded directly, the
  // old baseline fails the precondition, and the recovery pull finds the same content.
  it('a landing set that wrote only lithium_data is a dirty descendant whose upload gets 400 and recovers by adopting', async () => {
    const seed = seedStoreRecords(fields(CLOUD_ITEMS), { dirty: true });
    const { fb, net, storage, store } = await boot({ seed });
    net.doc = firestoreDoc(fb, fields(CLOUD_ITEMS), NEWER_TIME);

    await expect(fb.syncToCloud()).resolves.toEqual({ ok: true, skipped: true, reason: 'up-to-date' });

    expect(net.log).toEqual(['PATCH', 'GET']);
    expect(synced(storage)).toBe(store.snapshot().cid);
    expect(fb._getCloudBaseline().baseline).toMatchObject({ raw: NEWER_TIME });
  });

  // Addendum D7 (old behavior 1): a partly customized device without a synced record (here a custom
  // grid over the default items) used to upload its default items over the account's cloud data.
  it('a partly customized device with no synced record does not upload its default items over the cloud', async () => {
    vi.useFakeTimers();
    const seed = seedStoreRecords({ grid_columns: 10 });
    const { fb, net } = await boot({ seed });
    net.doc = firestoreDoc(fb, fields(CLOUD_ITEMS), SEED_UPDATE_TIME);
    expect(fb._isDirty()).toBe(true);

    fb.scheduleSyncToCloud();
    await runDebounced(fb);

    expect(net.patches).toEqual([]);
    expect(fb.fbGetSyncConflict()).not.toBeNull();
    expect(net.doc.fields.items.stringValue).toBe(JSON.stringify(CLOUD_ITEMS));
  });

  it('a dirty non-descendant does not take the unchanged fast path of an auto pull', async () => {
    const seed = seedStoreRecords(fields(LOCAL_ITEMS), { syncedCid: 'some-older-cid' });
    const { fb, net } = await boot({ seed });
    net.doc = firestoreDoc(fb, fields(CLOUD_ITEMS), SEED_UPDATE_TIME);

    expect(await fb._runPullTask()).toEqual({ applied: false, outcome: 'conflict' });
    expect(net.log).toEqual(['GET']);
  });
});

// Ruling R-T13d: the B2 / fork condition is judged again on the record the payload is taken from
// (I4, after the token await), so a record that moved meanwhile is compared, never PATCHed blindly.
describe('B2 re-checked at the payload (R-T13d)', () => {
  it('a record that leaves its synced ancestry during the token await is compared, not PATCHed', async () => {
    let booted;
    booted = await boot({
      seed: seedStoreRecords(fields(LOCAL_ITEMS), { dirty: true }),
      onToken: async () => {
        // Another page rebuilt the record: a new chain without the synced cid in its anc.
        booted.storage._data.lithium_data = seedStoreRecords(fields(LOCAL_ITEMS, { grid_columns: 11 }), { record: { cid: 'rebuilt', anc: ['rebuilt'] } }).lithium_data;
        await booted.store.refresh();
      },
    });
    const { fb, net, store } = booted;
    net.doc = firestoreDoc(fb, fields(CLOUD_ITEMS), SEED_UPDATE_TIME);

    await expect(fb.syncToCloud()).resolves.toEqual({ ok: true, skipped: true, reason: 'conflict' });

    expect(store.snapshot().cid).toBe('rebuilt');
    expect(net.log).toEqual(['GET']);
    expect(net.patches).toEqual([]);
  });

  it('a fork event during the token await makes the upload compare first', async () => {
    let booted;
    booted = await boot({
      seed: seedStoreRecords(fields(LOCAL_ITEMS), { dirty: true }),
      onToken: () => { booted.fb._onStoreEvent({ type: 'fork', cid: 'c', overwrittenCid: 'o', overwrittenWriter: 'w', mine: false }); },
    });
    const { fb, net } = booted;
    net.doc = firestoreDoc(fb, fields(LOCAL_ITEMS), SEED_UPDATE_TIME);

    // The same content: the compare adopts it, nothing is uploaded.
    await expect(fb.syncToCloud()).resolves.toEqual({ ok: true, skipped: true, reason: 'up-to-date' });

    expect(net.log).toEqual(['GET']);
    expect(fb._isDirty()).toBe(false);
  });
});

// Ruling R-T13e: the payload re-check is unconditional, and what counts as judged is what the
// internal pull itself judged (not a snapshot read after it returned); a fork seen after the pull's
// snapshot is not covered by its compare.
describe('B2 after an internal pull (R-T13e)', () => {
  // A dirty record whose content equals the cloud except for clocks, which the cloud has no opinion
  // on: the baseline pull (Unknown baseline) compares it equal and lands it as a dirty descendant,
  // so the upload goes on to PATCH. `duringAdopt` runs once, right after that landing's write, while
  // the pull's bookkeeping re-reads the sync view.
  async function bootLanding(duringAdopt) {
    const local = fields(LOCAL_ITEMS, { clocks: [{ id: 'c1', tz: 'Asia/Tokyo', key: 'tokyo' }] });
    const booted = await boot({ seed: seedStoreRecords(local, { dirty: true }), baseline: null });
    const cloudFields = fields(LOCAL_ITEMS);
    delete cloudFields.clocks;
    booted.net.doc = firestoreDoc(booted.fb, cloudFields, SEED_UPDATE_TIME);
    const storageLocal = booted.storage.storage.local;
    const realSet = storageLocal.set;
    const realGet = storageLocal.get;
    let armed = false;
    let fired = false;
    storageLocal.set = async (values) => {
      await realSet(values);
      if (!fired && values && 'lithium_data' in values && values.lithium_data.anc.length === 2) armed = true;
    };
    storageLocal.get = async (keys) => {
      const read = await realGet(keys);
      if (armed && Array.isArray(keys) && keys.includes('lithium_sync') && !keys.includes('lithium_data')) {
        armed = false;
        fired = true;
        await duringAdopt(booted);
      }
      return read;
    };
    return booted;
  }

  it('another page\'s rebuild adopted while the landing\'s bookkeeping runs is compared, not PATCHed', async () => {
    const { fb, net, store } = await bootLanding(async ({ storage, store: s }) => {
      // Another page rebuilt the record right after our landing (a new chain, not a fork).
      storage._data.lithium_data = seedStoreRecords(fields(LOCAL_ITEMS, { grid_columns: 11 }), { record: { cid: 'rebuilt', anc: ['rebuilt'] } }).lithium_data;
      await s.refresh();
    });

    await expect(fb.syncToCloud()).resolves.toEqual({ ok: true, skipped: true, reason: 'conflict' });

    expect(store.snapshot().cid).toBe('rebuilt');
    expect(net.log).toEqual(['GET', 'GET']);
    expect(net.patches).toEqual([]);
  });

  // The first fork makes the baseline pull a compare; a second one arrives after that pull took its
  // snapshot, so the pull does not cover it.
  it('a fork event arriving during the internal pull makes the upload compare again first', async () => {
    const fork = (page) => page._onStoreEvent({ type: 'fork', cid: 'c', overwrittenCid: 'o', overwrittenWriter: 'w', mine: false });
    const { fb, net } = await bootLanding(({ fb: page }) => { fork(page); });
    fork(fb);

    await expect(fb.syncToCloud()).resolves.toMatchObject({ ok: true, skipped: false });
    expect(net.log).toEqual(['GET', 'GET', 'PATCH']);
  });
});

// Ruling R-FIN4 (final review sync I-1): the store state the task's start guards relied on is
// judged again on the payload snapshot. A reload that finishes inside the upload's token await can
// leave the store initializing, read-only, quarantined, or on a fresh pristine record; none of
// them is ever PATCHed.
describe('store state re-checked at the payload (R-FIN4)', () => {
  it('a reload into a pending initialization (cid null) is not PATCHed', async () => {
    let booted;
    booted = await boot({
      seed: seedStoreRecords(fields(LOCAL_ITEMS), { dirty: true }),
      lockOptions: { waitTimeout: 20 },
      onToken: async () => {
        // The record is gone and the reload's data lock times out behind a hung holder.
        const held = await booted.lockClient.acquire('data', { holderId: 'hung-holder' });
        delete booted.storage._data.lithium_data;
        await booted.store.load();
        booted.release = () => held.release();
      },
    });
    const { fb, net, store } = booted;
    net.doc = firestoreDoc(fb, fields(CLOUD_ITEMS), SEED_UPDATE_TIME);

    const result = await fb.syncToCloud({ force: true });
    booted.release();

    expect(store.status().pendingInit).not.toBeNull();
    expect(store.snapshot().cid).toBeNull();
    expect(result).toEqual({ ok: true, skipped: true, reason: 'store-initializing' });
    expect(net.patches).toEqual([]);
  });

  it('a reload onto a fresh pristine record is not PATCHed by an automatic upload', async () => {
    let booted;
    booted = await boot({
      seed: seedStoreRecords(fields(LOCAL_ITEMS), { dirty: true }),
      onToken: async () => {
        // Storage cleared (no record, no migration marker): the reload initializes fresh defaults.
        delete booted.storage._data.lithium_data;
        delete booted.storage._data.lithium_migration;
        await booted.store.load();
      },
    });
    const { fb, net, store } = booted;
    net.doc = firestoreDoc(fb, fields(CLOUD_ITEMS), SEED_UPDATE_TIME);

    await expect(fb.syncToCloud()).resolves.toEqual({ ok: true, skipped: true, reason: 'clean' });

    expect(store.snapshot().pristine).toBe(true);
    expect(net.patches).toEqual([]);
  });

  it('a reload into unsupported-schema read-only is not PATCHed', async () => {
    let booted;
    booted = await boot({
      seed: seedStoreRecords(fields(LOCAL_ITEMS), { dirty: true }),
      onToken: async () => {
        booted.storage._data.lithium_data = { ...booted.storage._data.lithium_data, schema: 2 };
        await booted.store.load();
      },
    });
    const { fb, net, store } = booted;
    net.doc = firestoreDoc(fb, fields(CLOUD_ITEMS), SEED_UPDATE_TIME);

    await expect(fb.syncToCloud({ force: true })).resolves.toEqual({ ok: true, skipped: true, reason: 'storage-read-only' });

    expect(store.status()).toMatchObject({ readOnly: true, readOnlyReason: 'unsupported-schema' });
    expect(store.snapshot().fields).not.toBeNull();
    expect(net.patches).toEqual([]);
  });

  // The reloaded lossy record is a rebuilt chain, so the payload check asks for a compare; the
  // compare finds no cloud document (importable), and the retry is where the quarantine refuses.
  it('a reload into a quarantine is not PATCHed, not even as an import into an empty cloud', async () => {
    let booted;
    booted = await boot({
      seed: seedStoreRecords(fields(LOCAL_ITEMS), { dirty: true }),
      onToken: async () => {
        booted.storage._data.lithium_data = seedStoreRecords(fields([...LOCAL_ITEMS, { id: 'x', type: 'mystery', name: 'Future' }])).lithium_data;
        await booted.store.load();
      },
    });
    const { fb, net, store } = booted;
    net.doc = null;

    const result = await fb.syncToCloud({ force: true });

    expect(store.status().quarantined).toBe(true);
    expect(result).toEqual({ ok: true, skipped: true, reason: 'quarantined' });
    expect(net.patches).toEqual([]);
  });

  // Defensive: a writable, settled store whose payload record has no cid is never uploaded (the
  // payload is the I4 block's readConsistent, stage 3b A2-7).
  it('a payload snapshot without a string cid is not PATCHed', async () => {
    let booted;
    booted = await boot({
      seed: seedStoreRecords(fields(LOCAL_ITEMS), { dirty: true }),
      onToken: () => { withConsistentCid(null); },
    });
    const { fb, net } = booted;
    net.doc = firestoreDoc(fb, fields(CLOUD_ITEMS), SEED_UPDATE_TIME);

    await expect(fb.syncToCloud({ force: true })).resolves.toEqual({ ok: true, skipped: true, reason: 'storage-read-only' });

    expect(net.patches).toEqual([]);
  });

  // The store state is judged before the record's shape: a pending initialization whose view has
  // no fields is reported as initializing (its toast), not as read-only.
  it('a pending-init snapshot without fields is refused as store-initializing', async () => {
    let booted;
    booted = await boot({
      seed: seedStoreRecords(fields(LOCAL_ITEMS), { dirty: true }),
      onToken: () => {
        const real = globalThis.LithiumStore;
        globalThis.LithiumStore = {
          ...real,
          snapshot: () => ({ ...real.snapshot(), fields: null, cid: null }),
          status: () => ({ ...real.status(), pendingInit: 'migration' }),
        };
      },
    });
    const { fb, net } = booted;
    net.doc = firestoreDoc(fb, fields(CLOUD_ITEMS), SEED_UPDATE_TIME);

    await expect(fb.syncToCloud({ force: true })).resolves.toEqual({ ok: true, skipped: true, reason: 'store-initializing' });

    expect(net.patches).toEqual([]);
  });
});

// Task (f) of the stage-2 final fixes: choose-local and choose-cloud's import check the store state
// only at their start, then await (storage re-read, token, choose-local's recovery pull). A reload
// finishing inside those awaits into a pending initialization (cid null, lossy or default fields)
// or an unsupported-schema read-only view (non-null fields) must not be PATCHed over the cloud
// (D11 / D12): _pushCore re-checks the store state on its payload snapshot for every caller. Once
// the store recovers, a retry uploads.
describe('store state re-checked at the payload for choose-local and the import (task f)', () => {
  // A dirty local record and a different cloud version: the pull ends in a pending conflict.
  async function bootConflict(extra = {}) {
    const booted = await boot({ seed: seedStoreRecords(fields(LOCAL_ITEMS), { dirty: true }), armableToken: true, ...extra });
    booted.net.doc = firestoreDoc(booted.fb, fields(CLOUD_ITEMS), NEWER_TIME);
    await booted.fb.syncFromCloud();
    expect(booted.fb.fbGetSyncConflict()).not.toBeNull();
    booted.net.log.length = 0;
    return booted;
  }

  // The reloads, each returning a `recover()` that puts the original record back and reloads.
  const reloads = {
    // The record is gone and the reload's data lock times out behind a hung holder.
    'pending initialization': async (booted) => {
      const original = booted.storage._data.lithium_data;
      const held = await booted.lockClient.acquire('data', { holderId: 'hung-holder' });
      delete booted.storage._data.lithium_data;
      await booted.store.load();
      expect(booted.store.status().pendingInit).not.toBeNull();
      expect(booted.store.snapshot().fields).not.toBeNull();
      return async () => {
        booted.storage._data.lithium_data = original;
        held.release();
        await booted.store.load();
      };
    },
    'unsupported-schema read-only': async (booted) => {
      const original = booted.storage._data.lithium_data;
      booted.storage._data.lithium_data = { ...original, schema: 2 };
      await booted.store.load();
      expect(booted.store.status()).toMatchObject({ readOnly: true, readOnlyReason: 'unsupported-schema' });
      expect(booted.store.snapshot().fields).not.toBeNull();
      return async () => {
        booted.storage._data.lithium_data = original;
        await booted.store.load();
      };
    },
  };
  const reasons = { 'pending initialization': 'store-initializing', 'unsupported-schema read-only': 'storage-read-only' };
  const settled = (store) => store.status().pendingInit == null && !store.status().readOnly && !store.status().quarantined;

  it.each(Object.keys(reloads))('choose-local: a reload into a %s during the token await is not PATCHed; a retry uploads', async (kind) => {
    const booted = await bootConflict({ lockOptions: { waitTimeout: 20 } });
    const { fb, net, store } = booted;
    let recover;
    booted.armToken(async () => { recover = await reloads[kind](booted); });

    await expect(fb.fbResolveSyncConflict('local')).resolves.toEqual({ ok: false, code: reasons[kind] });

    expect(net.patches).toEqual([]);
    // The conflict stays pending, so the user can choose again.
    expect(fb.fbGetSyncConflict()).not.toBeNull();
    expect(fb._getSyncDebugState().syncBusy).toBe(false);

    await recover();
    await until(() => settled(store), 'the store to recover');
    await expect(fb.fbResolveSyncConflict('local')).resolves.toEqual({ ok: true });
    expect(net.patches).toHaveLength(1);
    expect(fb.fbGetSyncConflict()).toBeNull();
    expect(fb._isDirty()).toBe(false);
  });

  it.each(Object.keys(reloads))('choose-cloud import: a reload into a %s during the token await is not PATCHed; a retry uploads', async (kind) => {
    const booted = await bootConflict({ lockOptions: { waitTimeout: 20 } });
    const { fb, net, store } = booted;
    // The cloud document is gone: choose-cloud's pull finds it empty and imports the local state.
    net.doc = null;
    let recover;
    // The first refresh is the pull's GET; the second is the import's PATCH.
    booted.armToken(async () => { recover = await reloads[kind](booted); }, { skip: 1 });

    await expect(fb.fbResolveSyncConflict('cloud')).resolves.toEqual({ ok: false, code: reasons[kind] });

    expect(net.log).toEqual(['GET']);
    expect(net.patches).toEqual([]);
    // The pull resolved the conflict (cloud empty); the local state stays dirty for a later upload.
    expect(fb.fbGetSyncConflict()).toBeNull();
    expect(fb._getSyncDebugState().syncBusy).toBe(false);

    await recover();
    await until(() => settled(store), 'the store to recover');
    expect(fb._isDirty()).toBe(true);
    await expect(fb.syncToCloud({ force: true })).resolves.toMatchObject({ ok: true, skipped: false });
    expect(net.patches).toHaveLength(1);
    expect(fb._isDirty()).toBe(false);
  });

  // The cloud document was deleted since the conflict: choose-local's PATCH (on the captured
  // version) is rejected, and its recovery pull's GET (the window of up to its fetch timeout) is
  // where the reload finishes. Stage 4 (plan addendum A1-3 step 3): the pull's write of the
  // cloud-absent mark is refused by the reloading store, so nothing is recorded and nothing is sent
  // (storage-unavailable; before stage 4 the mark lived in memory and the retry was refused on its
  // payload snapshot). The stored pending is still the one the dialog showed; once the store has
  // recovered, the same choice is rejected on that version, marks the cloud absent and imports.
  it.each(Object.keys(reloads))('choose-local reload during the precondition recovery pull window (%s)', async (kind) => {
    const booted = await bootConflict({ lockOptions: { waitTimeout: 20 } });
    const { fb, net, store } = booted;
    net.doc = null;
    let recover;
    net.beforeGet = async () => {
      recover = await reloads[kind](booted);
      net.patches.length = 0; // the rejected first PATCH came before the reload
    };
    const before = fb.fbGetSyncConflict();

    await expect(fb.fbResolveSyncConflict('local')).resolves.toEqual({ ok: false, code: 'storage-unavailable' });

    expect(net.log).toEqual(['PATCH', 'GET']);
    expect(net.patches).toEqual([]);
    expect(fb.fbGetSyncConflict()).toEqual(before);
    expect(fb._getSyncDebugState().syncBusy).toBe(false);

    await recover();
    await until(() => settled(store), 'the store to recover');
    await expect(fb.fbResolveSyncConflict('local')).resolves.toEqual({ ok: true });
    expect(net.log.slice(2)).toEqual(['PATCH', 'GET', 'PATCH']); // rejected, marked absent, imported
    expect(net.patches).toHaveLength(2);
    expect(fb.fbGetSyncConflict()).toBeNull();
  });

  // Addendum A row 14: the payload re-check reports quarantined, and the dialog's handler asks the
  // quarantine question again; the conflict stays pending for after the answer.
  it('choose-local reload into quarantine re-asks the quarantine prompt', async () => {
    const booted = await bootConflict();
    const { fb, net, store } = booted;
    globalThis.t = (key) => key;
    globalThis.showToast = vi.fn();
    globalThis.showQuarantinePrompt = vi.fn();
    booted.armToken(async () => {
      booted.storage._data.lithium_data = seedStoreRecords(fields([...LOCAL_ITEMS, { id: 'x', type: 'mystery', name: 'Future' }])).lithium_data;
      await store.load();
    });

    await fb._handleConflictChoice('local');

    expect(store.status().quarantined).toBe(true);
    expect(net.patches).toEqual([]);
    expect(globalThis.showQuarantinePrompt).toHaveBeenCalledTimes(1);
    expect(globalThis.showQuarantinePrompt.mock.calls[0][0]).toMatchObject({ origin: 'local' });
    expect(globalThis.showToast).not.toHaveBeenCalled();
    expect(fb.fbGetSyncConflict()).not.toBeNull();
  });

  it('a non-string cid is refused', async () => {
    const booted = await bootConflict();
    const { fb, net } = booted;
    const real = globalThis.LithiumStore;
    booted.armToken(() => { withConsistentCid(42, real); });

    await expect(fb.fbResolveSyncConflict('local')).resolves.toEqual({ ok: false, code: 'storage-read-only' });

    expect(net.patches).toEqual([]);
    expect(fb.fbGetSyncConflict()).not.toBeNull();
  });
});

describe('D29: a fork event forces a compare', () => {
  it('fork event forces a compare before the next upload', async () => {
    vi.useFakeTimers();
    const { fb, net, store } = await boot({ seed: seedStoreRecords(fields(LOCAL_ITEMS), { syncedCid: true }) });
    net.doc = firestoreDoc(fb, fields(LOCAL_ITEMS, { grid_columns: 10 }), SEED_UPDATE_TIME);
    expect((await store.commit((d) => { d.grid_columns = 10; })).status).toBe('ok');
    fb._onStoreEvent({ type: 'fork', cid: store.snapshot().cid, overwrittenCid: 'x', overwrittenWriter: 'other', mine: false });

    await runDebounced(fb);
    // The same content: adopted by the compare, nothing uploaded.
    expect(net.log).toEqual(['GET']);
    expect(fb._isDirty()).toBe(false);

    // The flag is spent: the next edit uploads directly.
    expect((await store.commit((d) => { d.grid_columns = 11; })).status).toBe('ok');
    await runDebounced(fb);
    expect(net.log).toEqual(['GET', 'PATCH']);
  });
});

describe('ruling F9: an Unknown baseline (stage 3b: lithium_sync)', () => {
  it('a stored Unknown baseline of the account is read as Unknown and triggers a baseline pull', async () => {
    const seed = seedStoreRecords(fields(LOCAL_ITEMS), { dirty: true, baseUid: TEST_UID });
    const { fb, net } = await boot({ seed });
    net.doc = firestoreDoc(fb, fields(LOCAL_ITEMS), SEED_UPDATE_TIME);
    expect(fb._getCloudBaseline().baseline).toEqual({ kind: 'unknown' });

    await fb.syncToCloud();

    expect(net.log[0]).toBe('GET');
  });
});

describe('review I9: synthetic-cloud landing and quarantine consent each schedule one upload', () => {
  it('a synthetic-cloud landing schedules one upload', async () => {
    vi.useFakeTimers();
    // A reshaped cloud lands as a dirty descendant (syntheticCloud): one upload.
    const a = await boot({ seed: seedStoreRecords(fields(LOCAL_ITEMS), { syncedCid: true }) });
    a.net.doc = firestoreDoc(a.fb, fields([{ id: 'cloud', type: 'link', name: 'C', url: 'https://c.test' }]));
    expect(await a.fb._runPullTask({ mode: 'forced' })).toMatchObject({ applied: true });
    expect(scheduled(a.fb)).toBe(true);
    await runDebounced(a.fb);
    expect(a.net.log).toEqual(['GET', 'PATCH']);
  });

  // A local lossy record is a rebuilt chain (a dirty non-descendant): its one upload compares first;
  // with no cloud document the compare ends cloud-empty and the upload imports the normalized form.
  it('local-origin lossy consent schedules exactly one upload', async () => {
    vi.useFakeTimers();
    const seed = seedStoreRecords(fields([...LOCAL_ITEMS, { id: 'x', type: 'mystery', name: 'Future' }]), { dirty: true });
    const { fb, net, store } = await boot({ seed, baseline: 'absent' });
    expect(store.status().quarantined).toBe(true);
    expect(scheduled(fb)).toBe(false);

    expect(await store.quarantine.resolve('continue')).toBe('ok');

    await until(() => scheduled(fb), 'the upload to be scheduled');
    await runDebounced(fb);
    expect(net.log).toEqual(['GET', 'PATCH']);
    expect(JSON.parse(net.patches[0].fields.items.stringValue)).toEqual(LOCAL_ITEMS);
    expect(fb._isDirty()).toBe(false);
  });

  // Ruling R-FIN6 (13a m2): an unlocked refresh adopting the consent record before the consenting
  // page's own adoption still leaves that page the one upload.
  it('consent adopted first by an unlocked refresh still schedules the upload', async () => {
    vi.useFakeTimers();
    const seed = seedStoreRecords(fields([...LOCAL_ITEMS, { id: 'x', type: 'mystery', name: 'Future' }]), { dirty: true });
    const { fb, net, store, storage } = await boot({ seed, baseline: 'absent' });
    expect(store.status().quarantined).toBe(true);
    const local = storage.storage.local;
    const realSet = local.set;
    local.set = async (values) => {
      await realSet(values);
      if (values && 'lithium_quarantine' in values) await store.refresh();
    };

    expect(await store.quarantine.resolve('continue')).toBe('ok');
    local.set = realSet;

    await until(() => scheduled(fb), 'the upload to be scheduled');
    await runDebounced(fb);
    expect(net.log).toEqual(['GET', 'PATCH']);
    expect(fb._isDirty()).toBe(false);
  });

  // Ruling R-T13c: a cloud lossy landing is the synced record (no resync before consent, spec §17
  // row 27). Consent re-lands it as a dirty descendant so its normalized form is uploaded once and
  // the cloud no longer keeps the entries this version cannot read.
  it('cloud-origin lossy consent uploads the normalized data exactly once', async () => {
    vi.useFakeTimers();
    const { fb, net, store } = await boot({ seed: seedStoreRecords(fields(LOCAL_ITEMS), { syncedCid: true }) });
    const lossy = [...CLOUD_ITEMS, { id: 'x', type: 'mystery', name: 'Future' }];
    net.doc = firestoreDoc(fb, fields(lossy));
    expect(await fb._runPullTask({ mode: 'forced' })).toMatchObject({ applied: true });
    expect(store.status().quarantined).toBe(true);
    expect(store.quarantine.get()).toMatchObject({ origin: 'cloud', consent: null });
    expect(fb._isDirty()).toBe(false);
    await runDebounced(fb);
    expect(net.log).toEqual(['GET']);

    expect(await store.quarantine.resolve('continue')).toBe('ok');

    await until(() => scheduled(fb), 'the upload to be scheduled');
    await runDebounced(fb);
    expect(net.log).toEqual(['GET', 'PATCH']);
    expect(JSON.parse(net.doc.fields.items.stringValue)).toEqual(CLOUD_ITEMS);
    expect(fb._isDirty()).toBe(false);
    expect(store.snapshot().fields.items).toEqual(CLOUD_ITEMS);
  });
});
