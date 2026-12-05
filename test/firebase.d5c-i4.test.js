import { createHash } from 'node:crypto';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { loadFirebaseModule } from './helpers/loadFirebaseModule.js';
import { jsonResponse } from './helpers/mockFetch.js';
import {
  setupSignedInFirebase,
  firestoreGetRoute,
  firestorePatchRoute,
  tokenRoute,
  preconditionOf,
  patchStoredSync,
  storedSessionPending,
  storeBaseline,
  storedBaselineRaw,
  SEED_UPDATE_TIME,
  TEST_UID,
} from './helpers/setupSignedInFirebase.js';
import { canonLink } from './helpers/canonicalItems.js';

// Against the globals store double (single page, no storage events: this page never hears another
// page's sync write, i.e. the lock-free adoption on sync events is out of the picture):
//  - the adoption rule on the upload's in-lock re-read right before its payload is taken: a stored
//    sync view other than memory is adopted when the rule holds (no pending of this session, no
//    hold or quarantine, a valid baseline, the synced record or a descendant of it), else the
//    upload goes to its recovery pull (recovery-needed, recoveryGet budget);
//  - the in-flight append that ends the upload's pre-send part, and its failure modes;
//  - the hit rule of the persisted in-flight list (a lossy cloud hits it only with a cloud-origin
//    consent whose rawHash equals the cloud raw);
//  - the payloadHash digest;
//  - clear points written in the same set.
// The cross-page scenarios run in a world: test/firebase.d5c-inflight.test.js.

const OTHER_TS = '2024-05-01T00:00:00.000000Z';
const CLOUD_V1 = '2024-06-02T00:00:00.000000Z';
const PATCH_TS = '2024-06-03T00:00:00.000000Z';
const CLOUD_V2 = '2024-06-04T00:00:00.000000Z';
const LOCAL = [canonLink('local')];
const LOSSY = [canonLink('cloud'), { id: 'x', type: 'mystery', name: 'Future' }];

const okPatch = async () => jsonResponse(200, { updateTime: PATCH_TS });
const networkFail = async () => { throw new TypeError('Failed to fetch'); };

function cloudDoc(fb, items, updateTime = CLOUD_V2) {
  return {
    updateTime,
    fields: {
      items: fb._toFV(JSON.stringify(items)),
      engines: fb._toFV(JSON.stringify([])),
      selected_engine: fb._toFV('google'),
      clocks: fb._toFV(JSON.stringify([])),
      grid_columns: fb._toFV(4),
    },
  };
}

// GET / PATCH through replaceable responders; `onToken` runs (awaited) inside the next token refresh,
// i.e. between an upload's early guard re-read and its in-lock re-read right before the payload.
function network() {
  const net = { get: async () => jsonResponse(404, {}), patch: okPatch, log: [], patches: [], onToken: null };
  const token = tokenRoute();
  net.routes = [
    {
      match: token.match,
      respond: async (...args) => {
        const run = net.onToken;
        net.onToken = null;
        if (run) await run();
        return token.respond(...args);
      },
    },
    firestoreGetRoute(() => { net.log.push('GET'); return net.get(); }),
    firestorePatchRoute((url, options) => {
      net.log.push('PATCH');
      net.patches.push({ url, pre: preconditionOf(url), body: JSON.parse(options.body) });
      return net.patch(url, options);
    }),
  ];
  return net;
}

async function setup(options = {}) {
  const fb = loadFirebaseModule();
  const net = network();
  const { storage } = await setupSignedInFirebase(fb, { extraRoutes: net.routes, ...options });
  globalThis.items = structuredClone(LOCAL); // dirty against the synced (empty) record
  return { fb, net, storage, store: globalThis.LithiumStore };
}

const stored = (storage) => storage._data.lithium_sync;
const memRaw = (fb) => fb._getCloudBaseline().baseline.raw;
const cidNow = () => globalThis.LithiumStore.snapshot().cid;
// The cloud's decoded fields as a backup keeps them (firebase.js _cloudRawOf).
const cloudRaw = (fb, doc) => Object.fromEntries(Object.entries(fb._cloudSnapshotFromFields(doc.fields))
  .filter(([, v]) => v !== undefined));
// Wraps the store double's readConsistent: `patch(c)` returns the result a call sees.
function wrapConsistent(store, patch) {
  const real = store.readConsistent.bind(store);
  store.readConsistent = async () => patch(await real());
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
  for (const name of ['chrome', 'fetch', 'items', 'customEngines', 'selectedEngineId', 'clocks', 'mainGridColumns',
    'applyWallpaper', 'applyMainGridColumns', 'render', 'getSelectedEngine', 'onSyncConflict', 'showToast', 'LithiumStore']) {
    delete globalThis[name];
  }
  document.body.innerHTML = '';
});

describe('the adoption rule on the in-lock re-read', () => {
  it('the early guard re-read does not pre-empt the adoption rule with a recovery pull', async () => {
    const { fb, net, storage } = await setup();
    storeBaseline(storage, OTHER_TS); // another page uploaded; this page never heard of it
    expect(memRaw(fb)).toBe(SEED_UPDATE_TIME);

    await expect(fb.syncToCloud()).resolves.toMatchObject({ skipped: false });

    expect(net.log).toEqual(['PATCH']);
    expect(net.patches[0].pre).toEqual({ updateTime: OTHER_TS });
    expect(memRaw(fb)).toBe(PATCH_TS);
  });

  it('the adoption rule is judged on the in-lock re-read and a mismatch goes to the recovery pull', async () => {
    const { fb, net, storage } = await setup();
    // Between the early guard re-read and the in-lock re-read: another page's write the adoption rule refuses.
    net.onToken = () => patchStoredSync(storage, { baseline: { kind: 'known', raw: OTHER_TS }, pending: storedSessionPending(storage) });
    net.get = async () => jsonResponse(200, cloudDoc(fb, [canonLink('cloud')], CLOUD_V2));

    await fb.syncToCloud();

    expect(net.log[0]).toBe('GET');
  });

  const refusals = [
    ['a pending conflict recorded in the sync record', (storage) => patchStoredSync(storage, { pending: storedSessionPending(storage) })],
    ['a hold recorded in the sync record', (storage) => patchStoredSync(storage, { hold: { stage4: true } })],
    ['the baseline of another uid', (storage) => patchStoredSync(storage, { baseUid: 'other-uid' })],
    ['a record that does not descend from the stored synced cid', (storage) => patchStoredSync(storage, { syncedCid: 'elsewhere' })],
  ];
  it.each(refusals)('the adoption rule refuses %s: no PATCH before the recovery GET', async (_name, change) => {
    const { fb, net, storage } = await setup();
    net.onToken = () => {
      storeBaseline(storage, OTHER_TS);
      change(storage);
    };
    net.get = async () => jsonResponse(200, cloudDoc(fb, [canonLink('cloud')], CLOUD_V2));

    await fb.syncToCloud({ force: true }).catch(() => {});

    expect(net.log[0]).toBe('GET');
    expect(memRaw(fb)).not.toBe(OTHER_TS);
  });

  // A pending belongs to one (uid, sessionId): a pending of another uid or session does not exist
  // for this page, so it refuses nothing; the adoption goes ahead as without one.
  it.each([
    ['another session', { sessionId: 'old-session' }],
    ['another uid', { uid: 'other-uid' }],
  ])('a pending of %s does not refuse the adoption rule', async (_name, over) => {
    const { fb, net, storage } = await setup();
    net.onToken = () => patchStoredSync(storage, {
      baseline: { kind: 'known', raw: OTHER_TS }, pending: storedSessionPending(storage, over),
    });

    await expect(fb.syncToCloud()).resolves.toMatchObject({ skipped: false });

    expect(net.log).toEqual(['PATCH']);
    expect(net.patches[0].pre).toEqual({ updateTime: OTHER_TS });
  });

  it('the adoption rule refuses while the stored record is quarantined', async () => {
    const { fb, net, storage, store } = await setup();
    let quarantined = false;
    wrapConsistent(store, (c) => ({ ...c, quarantined: quarantined || c.quarantined }));
    net.onToken = () => {
      storeBaseline(storage, OTHER_TS);
      quarantined = true;
    };
    net.get = async () => jsonResponse(200, cloudDoc(fb, [canonLink('cloud')], CLOUD_V2));

    await fb.syncToCloud().catch(() => {});

    expect(net.log[0]).toBe('GET');
    expect(net.patches).toEqual([]);
  });

  it('a recovery after a refused adoption spends the recoveryGet budget', async () => {
    const { fb, net, store } = await setup();
    // Every read shows a stored view the adoption rule refuses (another page keeps moving it, with a
    // hold). An opaque `pending: { stage4: true }` would read as no pending (not of this session); a
    // pending of this session in every read would stop the task at its dequeue guard
    // (conflict-pending) before any adoption, so the hold (any non-null one refuses) stands in.
    wrapConsistent(store, (c) => ({
      ...c, sync: { ...c.sync, baseline: { kind: 'known', raw: OTHER_TS }, hold: { stage4: true } },
    }));

    await expect(fb.syncToCloud()).resolves.toEqual({ ok: true, skipped: true, reason: 'retry-exhausted' });

    // The one recovery GET (an empty cloud, so the upload goes on), then the budget is spent.
    expect(net.log).toEqual(['GET']);
  });

  it('a clean record after the adoption sends no PATCH', async () => {
    const { fb, net, storage } = await setup();
    // Another page uploaded exactly this record meanwhile.
    net.onToken = () => patchStoredSync(storage, { baseline: { kind: 'known', raw: OTHER_TS }, syncedCid: cidNow() });

    await expect(fb.syncToCloud()).resolves.toEqual({ ok: true, skipped: true, reason: 'clean' });

    expect(net.log).toEqual([]);
    expect(memRaw(fb)).toBe(OTHER_TS);
    expect(fb._isDirty()).toBe(false);
  });

  it('choose-local after another page\'s upload PATCHes with its captured precondition', async () => {
    const { fb, net, storage } = await setup();
    net.get = async () => jsonResponse(200, cloudDoc(fb, [canonLink('cloud')], CLOUD_V1));
    await fb.syncFromCloud({ mode: 'forced' });
    expect(fb.fbGetSyncConflict()).toMatchObject({ cloudRaw: CLOUD_V1 });
    storeBaseline(storage, OTHER_TS);
    net.log.length = 0;

    await expect(fb.fbResolveSyncConflict('local')).resolves.toEqual({ ok: true });

    expect(net.log).toEqual(['PATCH']);
    expect(net.patches[0].pre).toEqual({ updateTime: CLOUD_V1 });
  });

  it('choose-cloud\'s import is not stopped by a differing stored view', async () => {
    const { fb, net, storage } = await setup();
    net.get = async () => jsonResponse(200, cloudDoc(fb, [canonLink('cloud')], CLOUD_V1));
    await fb.syncFromCloud({ mode: 'forced' });
    expect(fb.fbGetSyncConflict()).not.toBeNull();
    net.get = async () => jsonResponse(404, {});
    storeBaseline(storage, OTHER_TS);
    net.log.length = 0;

    await fb.fbResolveSyncConflict('cloud');

    expect(net.log).toEqual(['GET', 'PATCH']);
    expect(net.patches[0].pre).toEqual({ exists: 'false' });
  });
});

describe('the in-flight append ends the pre-send part of an upload', () => {
  it('appends { uid, payloadHash, cidAtStart } of the payload before the PATCH', async () => {
    const { fb, net, storage } = await setup();
    let atPatch = null;
    net.patch = async () => { atPatch = structuredClone(stored(storage).inflight); return okPatch(); };

    await fb.syncToCloud();

    expect(atPatch).toEqual([{ uid: TEST_UID, cidAtStart: cidNow(), payloadHash: fb._payloadHashOf(net.patches[0].body.fields) }]);
  });

  it.each([
    ['write-failed', 'rejects storage-unavailable'],
    ['lock-lost', 'skips as lock-lost'],
  ])('an inflight write that fails (%s) sends no PATCH', async (status) => {
    const { fb, net, store } = await setup();
    const real = store.updateSync.bind(store);
    let appended = null;
    store.updateSync = async (mutator, opts) => {
      const next = mutator(structuredClone((await store.readSyncView()).view));
      if (Array.isArray(next.inflight) && appended === null) {
        appended = next.inflight;
        return { status };
      }
      return real(mutator, opts);
    };

    const r = await fb.syncToCloud().then((x) => x, (e) => e);

    expect(appended).toHaveLength(1);
    expect(net.log).toEqual([]);
    if (status === 'lock-lost') expect(r).toEqual({ ok: true, skipped: true, reason: 'lock-lost' });
    else expect(r).toMatchObject({ code: 'storage-unavailable' });
  });

  it('a session change between the inflight write and the PATCH sends nothing', async () => {
    const { fb, net, storage, store } = await setup();
    const real = store.updateSync.bind(store);
    store.updateSync = async (mutator, opts) => {
      const r = await real(mutator, opts);
      fb._resetSession();
      return r;
    };

    await expect(fb.syncToCloud()).resolves.toEqual({ ok: true, skipped: true, reason: 'session-changed' });

    expect(net.log).toEqual([]);
    expect(stored(storage).inflight).toHaveLength(1);
  });

  it('inflight is cleared in the same write that records the upload success', async () => {
    const { fb, net, storage } = await setup();
    net.patch = networkFail;
    await expect(fb.syncToCloud()).rejects.toMatchObject({ code: 'network' });
    expect(stored(storage).inflight).toHaveLength(1);
    const sets = [];
    const realSet = storage.storage.local.set;
    storage.storage.local.set = async (obj) => { sets.push(structuredClone(obj)); return realSet(obj); };
    net.patch = okPatch;

    await fb.syncToCloud();

    const success = sets.find((o) => o.lithium_sync?.baseline?.raw === PATCH_TS);
    expect(success.lithium_sync).toMatchObject({ syncedCid: cidNow(), inflight: null });
  });
});

describe('payloadHash', () => {
  const sha = (v) => createHash('sha256').update(globalThis.LithiumNormalize.canonicalJson(v), 'utf8').digest('hex');

  it('payloadHash and rawHash use the same canonical SHA-256', async () => {
    const { fb } = await setup();
    const doc = cloudDoc(fb, [canonLink('é中')]);
    const raw = cloudRaw(fb, doc);
    // rawHash (store.js) is LithiumNormalize.sha256Canonical of the backup raw; a cloud backup's raw
    // is the decoded fields: the same digest of the same object.
    expect(globalThis.LithiumNormalize.sha256Canonical(raw)).toBe(sha(raw));
    expect(fb._payloadHashOf(doc.fields)).toBe(sha(raw));
  });

  it('payloadHash ignores updated_at and format_version on both sides', async () => {
    const { fb } = await setup();
    const doc = cloudDoc(fb, LOCAL);
    const sent = { ...doc.fields, updated_at: fb._toFV(123), format_version: fb._toFV(1) };
    const got = { ...doc.fields, updated_at: fb._toFV(456) };
    expect(fb._payloadHashOf(sent)).toBe(fb._payloadHashOf(doc.fields));
    expect(fb._payloadHashOf(got)).toBe(fb._payloadHashOf(doc.fields));
    expect(fb._payloadHashOf({ ...doc.fields, grid_columns: fb._toFV(5) })).not.toBe(fb._payloadHashOf(doc.fields));
  });

  it('a near-identical cloud no longer matches the inflight upload', async () => {
    const { fb, net } = await setup();
    net.patch = networkFail;
    await expect(fb.syncToCloud()).rejects.toMatchObject({ code: 'network' });
    // The same content after normalization, but not the bytes sent (a link without its size).
    net.get = async () => jsonResponse(200, cloudDoc(fb, [{ id: 'local', type: 'link', name: '' }]));

    const r = await fb._runPullTask();

    // Not adopted as ours: an ordinary landing of another version (this record is clean).
    expect(r.outcome).toBe('applied');
  });
});

describe('the hit rule of the persisted in-flight list', () => {
  // A list entry of `uid` for `cidAtStart` whose payload is exactly `doc`.
  const entry = (fb, doc, cidAtStart, uid = TEST_UID) => ({ uid, cidAtStart, payloadHash: fb._payloadHashOf(doc.fields) });

  it('an import inflight is recognised when syncedCid is null', async () => {
    const { fb, net, storage } = await setup({ baseline: 'absent', synced: false });
    expect(stored(storage).syncedCid).toBeNull();
    net.patch = networkFail;
    await expect(fb.syncToCloud()).rejects.toMatchObject({ code: 'network' });
    expect(net.patches[0].pre).toEqual({ exists: 'false' });
    net.get = async () => jsonResponse(200, { updateTime: CLOUD_V2, fields: net.patches[0].body.fields });

    await expect(fb._runPullTask()).resolves.toMatchObject({ outcome: 'adopted' });

    expect(stored(storage)).toMatchObject({ syncedCid: cidNow(), inflight: null });
  });

  it('a synced cid pushed out of the ancestry does not count as after the entry', async () => {
    const { fb, net, storage } = await setup();
    const doc = cloudDoc(fb, LOCAL);
    patchStoredSync(storage, { syncedCid: 'pushed-out', inflight: [entry(fb, doc, cidNow())] });
    net.get = async () => jsonResponse(200, doc);

    await expect(fb._runPullTask()).resolves.toMatchObject({ outcome: 'adopted' });
  });

  it('an inflight older than the last landing never matches even if left in storage', async () => {
    const { fb, net, storage, store } = await setup();
    const old = [canonLink('old')];
    globalThis.items = structuredClone(old);
    const oldCid = cidNow();
    globalThis.items = [canonLink('landed')];
    await store.markSynced(); // the landing after the old upload started
    globalThis.items = structuredClone(LOCAL);
    expect(store.snapshot().anc.indexOf(stored(storage).syncedCid)).toBeLessThan(store.snapshot().anc.indexOf(oldCid));
    const doc = cloudDoc(fb, old);
    patchStoredSync(storage, { inflight: [entry(fb, doc, oldCid)] });
    net.get = async () => jsonResponse(200, doc);

    await expect(fb._runPullTask()).resolves.toMatchObject({ outcome: 'conflict' });
  });

  it.each([
    // With an entry of this uid for another payload, so the list is not skipped as a whole.
    ['another uid', (fb, doc) => [
      { uid: TEST_UID, cidAtStart: cidNow(), payloadHash: 'f'.repeat(64) }, entry(fb, doc, cidNow(), 'other-uid'),
    ]],
    ['a cid that is not this record nor an ancestor', (fb, doc) => [entry(fb, doc, 'not-on-the-chain')]],
  ])('an entry of %s never hits', async (_name, make) => {
    const { fb, net, storage } = await setup();
    const doc = cloudDoc(fb, LOCAL);
    patchStoredSync(storage, { inflight: make(fb, doc) });
    net.get = async () => jsonResponse(200, doc);

    const r = await fb._runPullTask();

    expect(r.outcome).toBe('applied');
  });

  describe('a lossy cloud hits the in-flight list only with a cloud-origin consent whose rawHash equals the cloud raw', () => {
    async function lossySetup(quarantineRecord) {
      const ctx = await setup();
      const doc = cloudDoc(ctx.fb, LOSSY);
      patchStoredSync(ctx.storage, { inflight: [entry(ctx.fb, doc, cidNow())] });
      ctx.store.quarantineRecord = quarantineRecord && quarantineRecord(ctx.fb, doc);
      ctx.net.get = async () => jsonResponse(200, doc);
      return ctx;
    }
    const consented = (origin, rawHash) => ({ origin, consent: { at: 1, rawHash }, droppedCount: 1, backupKey: 'k' });

    it('lossy cloud never matches inflight unless consent rawHash equals the cloud raw', async () => {
      const none = await lossySetup(null);
      expect((await none.fb._runPullTask()).outcome).toBe('conflict');

      const other = await lossySetup(() => consented('cloud', 'f'.repeat(64)));
      expect((await other.fb._runPullTask()).outcome).toBe('conflict');

      const same = await lossySetup((fb, doc) => consented('cloud', globalThis.LithiumNormalize.sha256Canonical(cloudRaw(fb, doc))));
      expect(await same.fb._runPullTask()).toMatchObject({ outcome: 'adopted' });
    });

    it('local-origin consent and null rawHash never match a lossy cloud', async () => {
      const local = await lossySetup((fb, doc) => consented('local', globalThis.LithiumNormalize.sha256Canonical(cloudRaw(fb, doc))));
      expect((await local.fb._runPullTask()).outcome).toBe('conflict');

      const nullHash = await lossySetup(() => ({ ...consented('cloud', null), backupKey: null }));
      expect((await nullHash.fb._runPullTask()).outcome).toBe('conflict');
    });
  });
});

describe('clear points', () => {
  it('_afterLocalChanged adoption clears inflight', async () => {
    const { fb, net, storage, store } = await setup();
    net.patch = networkFail;
    await expect(fb.syncToCloud()).rejects.toMatchObject({ code: 'network' });
    expect(stored(storage).inflight).toHaveLength(1);
    // The cloud holds other content; the local record has the same by the time the landing runs.
    const cloud = [canonLink('cloud')];
    globalThis.items = structuredClone(cloud);
    store.nextReplaceResult = { status: 'local-changed' };
    net.get = async () => jsonResponse(200, cloudDoc(fb, cloud));

    await expect(fb._runPullTask()).resolves.toMatchObject({ outcome: 'adopted' });

    // (Re-landed as a dirty descendant of the cloud version: the cloud's grid 4 is clamped.)
    expect(stored(storage).inflight).toBeNull();
    expect(storedBaselineRaw(storage)).toBe(CLOUD_V2);
  });

  it('a hit clears the list in the write that adopts it', async () => {
    const { fb, net, storage } = await setup();
    net.patch = networkFail;
    await expect(fb.syncToCloud()).rejects.toMatchObject({ code: 'network' });
    const sets = [];
    const realSet = storage.storage.local.set;
    storage.storage.local.set = async (obj) => { sets.push(structuredClone(obj)); return realSet(obj); };
    net.get = async () => jsonResponse(200, { updateTime: CLOUD_V2, fields: net.patches[0].body.fields });

    await expect(fb._runPullTask()).resolves.toMatchObject({ outcome: 'adopted' });

    expect(sets).toHaveLength(1);
    expect(sets[0].lithium_sync).toMatchObject({ baseline: { kind: 'known', raw: CLOUD_V2 }, syncedCid: cidNow(), inflight: null });
  });
});

// Another page's in-flight append is a sync event with no baseline
// change; the lock-free adoption must not treat it as one.
describe('a sync event that only changes the in-flight list', () => {
  const flush = async () => { for (let i = 0; i < 20; i += 1) await vi.advanceTimersByTimeAsync(0); };

  it('moves no baseline and keeps a pending conflict', async () => {
    const { fb, net, storage, store } = await setup();
    net.get = async () => jsonResponse(200, cloudDoc(fb, [canonLink('cloud')], CLOUD_V1));
    await fb.syncFromCloud({ mode: 'forced' });
    const conflict = fb.fbGetSyncConflict();
    expect(conflict).not.toBeNull();
    const before = fb._getCloudBaseline();

    patchStoredSync(storage, { inflight: [{ uid: TEST_UID, payloadHash: 'h', cidAtStart: cidNow() }] });
    store.emit({ type: 'sync', source: 'other' });
    await flush();

    expect(fb._getCloudBaseline()).toEqual(before);
    expect(fb.fbGetSyncConflict()).toEqual(conflict);
  });
});
