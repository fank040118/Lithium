import { describe, it, expect, vi, afterEach } from 'vitest';
import { loadFirebaseModule } from './helpers/loadFirebaseModule.js';
import { jsonResponse } from './helpers/mockFetch.js';
import { installUiMocks } from './helpers/uiMocks.js';
import {
  TEST_UID, setupSignedInFirebase as setupBase, firestoreGetRoute, firestorePatchRoute, preconditionOf,
  storedSync, patchStoredSync, localEdit,
} from './helpers/setupSignedInFirebase.js';
import { canonLink } from './helpers/canonicalItems.js';

// Stage 4 Task 2 (plan addendum A2, rulings S3 / S4): "the cloud has no data and the local one is
// not pristine" asks instead of importing whenever the stored baseline account is not this one
// (a first sign-in, baseUid null, as well as an account switch): an import pending (kind 'import')
// in the one stored slot. Nothing is asked or adopted under a quarantine; the consent pulls at once
// and asks. "暂不同步" ('not-now', first sign-in only) marks that pending declined. One page against
// the globals store double; the cross-page cases are in test/multipage.pending.test.js.

const CLOUD_TS = '2024-06-02T00:00:00.000000000Z';
const PATCH_TS = '2024-06-03T00:00:00.000000000Z';
const PREV_UID = 'uid-previous';

function cloudDoc(fb, items, updateTime = CLOUD_TS) {
  return {
    updateTime,
    fields: {
      items: fb._toFV(JSON.stringify(items)),
      engines: fb._toFV(JSON.stringify([])),
      selected_engine: fb._toFV('google'),
      clocks: fb._toFV(JSON.stringify([])),
      grid_columns: fb._toFV(8),
    },
  };
}
// A document without fields (Known, empty: §7.3's 'empty').
const EMPTY_DOC = { updateTime: CLOUD_TS };

let visibility = 'visible';
afterEach(() => {
  for (const name of ['chrome', 'fetch', 'items', 'customEngines', 'selectedEngineId', 'clocks', 'mainGridColumns',
    'applyWallpaper', 'applyMainGridColumns', 'render', 'getSelectedEngine', 'onSyncConflict', 'LithiumStore', 't',
    'showToast', 'showQuarantinePrompt']) delete globalThis[name];
  delete document.visibilityState;
  visibility = 'visible';
  document.body.innerHTML = '';
  vi.useRealTimers();
  vi.restoreAllMocks();
});

// A signed-in page whose cloud is `cloud.doc` at each GET (null: 404); every PATCH answers ok at
// PATCH_TS and the cloud then holds a document (as Firestore would). The stored baseline account is
// `baseUid` (null: a device that never synced; PREV_UID: an account switch) with an Unknown
// baseline and no synced cid: the local record (the globals) is dirty and not pristine.
async function signedIn(fb, { baseUid = null, doc = null } = {}) {
  const cloud = { doc };
  const net = { gets: 0, patches: [] };
  const routes = [
    firestoreGetRoute(async () => {
      net.gets += 1;
      return cloud.doc ? jsonResponse(200, cloud.doc) : jsonResponse(404, { error: { code: 404, status: 'NOT_FOUND' } });
    }),
    firestorePatchRoute(async (url, options) => {
      net.patches.push({ url, body: JSON.parse(options.body) });
      cloud.doc = { updateTime: PATCH_TS, fields: JSON.parse(options.body).fields };
      return jsonResponse(200, { updateTime: PATCH_TS });
    }),
  ];
  const conflictHook = vi.fn();
  globalThis.onSyncConflict = conflictHook;
  const { storage } = await setupBase(fb, { gridColumns: 8, extraRoutes: routes });
  globalThis.items = [canonLink('local-only')];
  if (baseUid !== TEST_UID) {
    patchStoredSync(storage, { baseUid, baseline: { kind: 'unknown' }, syncedCid: null });
    await fb._loadCloudBaseline();
  }
  return { storage, net, cloud, conflictHook, store: globalThis.LithiumStore };
}

const VARIANTS = [
  ['a first sign-in (no baseline account)', null, false],
  ['an account switch', PREV_UID, true],
];
const EMPTY_CLOUDS = [
  ['404', null, 'not-found'],
  ['an empty document', EMPTY_DOC, 'empty'],
];

const manualPull = (fb) => fb._runPullTask({ mode: 'forced', trigger: 'manual-pull', manual: true });
const firstPull = async (fb, options = { trigger: 'sign-in' }) => {
  await fb._pullAfterSignIn(options);
  await vi.advanceTimersByTimeAsync(5000);
};

describe('§7.1: an empty cloud asks when the baseline account is not this one (A2-1, A2-6, S3)', () => {
  describe.each(VARIANTS)('%s', (_name, baseUid, isSwitch) => {
    it.each(EMPTY_CLOUDS)('the first pull over %s records an import pending and uploads nothing', async (_c, doc, cloudState) => {
      vi.useFakeTimers();
      const fb = loadFirebaseModule();
      const { storage, net, conflictHook } = await signedIn(fb, { baseUid, doc });

      await firstPull(fb);

      expect(storedSync(storage).pending).toMatchObject({
        kind: 'import', uid: TEST_UID, info: { isAccountSwitch: isSwitch, cloudState, trigger: 'sign-in' },
      });
      // The baseline account is not written while asking (§7.1 row 2; D18).
      expect(storedSync(storage)).toMatchObject({ baseUid, baseline: { kind: 'unknown' } });
      expect(net.patches).toEqual([]);
      expect(conflictHook).toHaveBeenCalledTimes(1);
      expect(conflictHook.mock.calls[0][0]).toMatchObject({ kind: 'import', isAccountSwitch: isSwitch });
      expect(storedSync(storage).hold).toBeNull();
    });

    it('a manual upload\'s baseline pull over an empty cloud asks', async () => {
      vi.useFakeTimers();
      const fb = loadFirebaseModule();
      const { storage, net } = await signedIn(fb, { baseUid });

      expect(await fb.syncToCloud({ force: true })).toMatchObject({ skipped: true, reason: 'conflict' });

      expect(storedSync(storage).pending).toMatchObject({ kind: 'import', info: { isAccountSwitch: isSwitch } });
      expect(net.gets).toBe(1);
      expect(net.patches).toEqual([]);
    });

    it('choose-cloud over a cloud emptied since the conflict asks instead of importing', async () => {
      vi.useFakeTimers();
      const fb = loadFirebaseModule();
      const { storage, net, cloud } = await signedIn(fb, { baseUid, doc: cloudDoc(fb, [canonLink('cloud')]) });
      await manualPull(fb);
      expect(storedSync(storage).pending).toMatchObject({ kind: 'conflict' });
      cloud.doc = null;

      expect(await fb.fbResolveSyncConflict('cloud')).toEqual({ ok: false, code: 'cloud-changed' });

      expect(storedSync(storage).pending).toMatchObject({ kind: 'import', info: { isAccountSwitch: isSwitch, cloudState: 'not-found' } });
      expect(storedSync(storage).baseUid).toBe(baseUid);
      expect(net.patches).toEqual([]);
    });

    // A2-6 ⑤ (review 2 n6): the one slot; the conflict becomes the import ask.
    it('a conflict pending whose cloud turns empty becomes an import ask', async () => {
      vi.useFakeTimers();
      const fb = loadFirebaseModule();
      const { storage, cloud } = await signedIn(fb, { baseUid, doc: cloudDoc(fb, [canonLink('cloud')]) });
      await manualPull(fb);
      const conflict = storedSync(storage).pending;
      expect(conflict).toMatchObject({ kind: 'conflict' });
      cloud.doc = null;

      expect(await manualPull(fb)).toMatchObject({ outcome: 'conflict', cloud: 'not-found' });

      const pending = storedSync(storage).pending;
      expect(pending).toMatchObject({ kind: 'import', info: { cloudState: 'not-found', isAccountSwitch: isSwitch } });
      expect(pending.id).not.toBe(conflict.id);
    });

    it.each(EMPTY_CLOUDS)('choose-local imports over %s with its precondition, re-checked under the sync lock', async (_c, doc, cloudState) => {
      vi.useFakeTimers();
      const fb = loadFirebaseModule();
      const { storage, net } = await signedIn(fb, { baseUid, doc });
      await firstPull(fb);
      expect(storedSync(storage).pending).toMatchObject({ kind: 'import', info: { cloudState } });

      expect(await fb.fbResolveSyncConflict('local')).toEqual({ ok: true });

      expect(net.patches).toHaveLength(1);
      expect(preconditionOf(net.patches[0].url)).toEqual(doc ? { updateTime: CLOUD_TS } : { exists: 'false' });
      expect(storedSync(storage)).toMatchObject({ pending: null, baseUid: TEST_UID, baseline: { kind: 'known', raw: PATCH_TS } });
    });

    it('choose-local refused under the sync lock once another page answered the ask', async () => {
      vi.useFakeTimers();
      const fb = loadFirebaseModule();
      const { storage, net } = await signedIn(fb, { baseUid });
      await firstPull(fb);
      patchStoredSync(storage, { pending: null }); // another page's import; its event not heard yet

      expect(await fb.fbResolveSyncConflict('local')).toEqual({ ok: false, code: 'no-conflict' });
      expect(net.patches).toEqual([]);
    });

    // §7.1 condition ② / Q2 / D7: defaults never edited have nothing to bring along.
    it('a pristine local record adopts the empty cloud and asks nothing', async () => {
      vi.useFakeTimers();
      const fb = loadFirebaseModule();
      const { storage, net, conflictHook, store } = await signedIn(fb, { baseUid });
      store.pristine = true;

      await firstPull(fb);

      expect(storedSync(storage)).toMatchObject({ pending: null, baseUid: TEST_UID, baseline: { kind: 'absent' }, syncedCid: null });
      expect(conflictHook).not.toHaveBeenCalled();
      expect(net.patches).toEqual([]);
    });

    // A2-5 (review 1 m11): the page's snapshot may lag another page's committed edit.
    it('pristine is judged on the in-lock read, not the page snapshot', async () => {
      vi.useFakeTimers();
      const fb = loadFirebaseModule();
      const { storage, net, store } = await signedIn(fb, { baseUid });
      store.pristine = true; // this page still shows the defaults
      const readConsistent = store.readConsistent.bind(store);
      store.readConsistent = async () => {
        const c = await readConsistent();
        // Another page committed an edit: storage holds a record that is not pristine.
        return { ...c, data: { ...c.data, pristine: false, cid: 'edited-elsewhere' }, clean: false };
      };

      await firstPull(fb);

      expect(storedSync(storage).pending).toMatchObject({ kind: 'import' });
      expect(storedSync(storage).baseUid).toBe(baseUid);
      expect(net.patches).toEqual([]);
    });

    // §7.1 condition ④ (review 2 n1): under a quarantine nothing is asked and nothing adopted, in
    // every mode (a forced switch first pull and a manual pull included).
    it.each([
      ['the forced first pull', (fb) => firstPull(fb, { trigger: 'startup', force: true })],
      ['a manual pull', (fb) => manualPull(fb)],
    ])('under a quarantine %s asks nothing and writes nothing', async (_p, run) => {
      vi.useFakeTimers();
      installUiMocks();
      const fb = loadFirebaseModule();
      const { storage, net, conflictHook, store } = await signedIn(fb, { baseUid });
      store.setStatus({ quarantined: true });
      const before = storedSync(storage);

      await run(fb);

      expect(net.gets).toBe(1);
      expect(storedSync(storage)).toEqual(before);
      expect(conflictHook).not.toHaveBeenCalled();
      expect(fb._getSyncDebugState().firstPullRetryArmed).toBe(false);
    });

    // Review (Task 2) m1: the in-lock read is the guard for a page whose memory has not heard
    // another page's quarantine write yet; with only this page's status() a first sign-in's pull
    // would pass and adopt or ask.
    it('a quarantine only the in-lock read sees stops the pull too', async () => {
      vi.useFakeTimers();
      installUiMocks();
      const fb = loadFirebaseModule();
      const { storage, net, conflictHook, store } = await signedIn(fb, { baseUid });
      const readConsistent = store.readConsistent.bind(store);
      store.readConsistent = async () => ({ ...(await readConsistent()), quarantined: true });
      expect(store.status().quarantined).toBe(false);
      const before = storedSync(storage);

      await firstPull(fb, { trigger: 'startup', force: true });

      expect(net.gets).toBe(1);
      expect(storedSync(storage)).toEqual(before);
      expect(conflictHook).not.toHaveBeenCalled();
      expect(net.patches).toEqual([]);
    });

    // Review (Task 2) m3: the quarantine is judged before the pristine check. A pristine record
    // under a quarantine is probably unreachable with the real store (a lossy record reads
    // pristine null, a cloud-origin landing is not pristine); the order is pinned regardless.
    it('a quarantine stops the pull before a pristine record would adopt the empty cloud', async () => {
      vi.useFakeTimers();
      installUiMocks();
      const fb = loadFirebaseModule();
      const { storage, net, conflictHook, store } = await signedIn(fb, { baseUid });
      store.pristine = true;
      store.setStatus({ quarantined: true });
      const before = storedSync(storage);

      await firstPull(fb, { trigger: 'startup', force: true });

      expect(net.gets).toBe(1);
      expect(storedSync(storage)).toEqual(before);
      expect(conflictHook).not.toHaveBeenCalled();
      expect(net.patches).toEqual([]);
    });

    it('a manual pull under a quarantine asks the quarantine question again', async () => {
      vi.useFakeTimers();
      installUiMocks();
      const fb = loadFirebaseModule();
      const { store } = await signedIn(fb, { baseUid });
      store.setStatus({ quarantined: true });
      document.body.innerHTML = '<button id="sync-upload-btn"></button><button id="sync-download-btn"></button>';
      const prompt = vi.fn();
      globalThis.showQuarantinePrompt = prompt;

      await fb._handleSyncBtn('download');

      expect(prompt).toHaveBeenCalledTimes(1);
      expect(globalThis.showToast).not.toHaveBeenCalled();
    });

    // Review 1 m2: no wait for the next load or upload (a switch's automatic upload stops at
    // switch-pending and sends no pull).
    it('consent to the quarantine pulls at once and asks', async () => {
      vi.useFakeTimers();
      const fb = loadFirebaseModule();
      const { storage, net, conflictHook, store } = await signedIn(fb, { baseUid });
      fb._subscribeStore();
      store.setStatus({ quarantined: true });
      await firstPull(fb, { trigger: 'startup', force: isSwitch });
      expect(storedSync(storage).pending).toBeNull();
      const gets = net.gets;

      store.setStatus({ quarantined: false });
      store.emit({ type: 'quarantine', source: 'self' });
      await vi.advanceTimersByTimeAsync(5000);

      expect(net.gets).toBe(gets + 1);
      expect(storedSync(storage).pending).toMatchObject({ kind: 'import', info: { isAccountSwitch: isSwitch, trigger: 'consent' } });
      expect(conflictHook).toHaveBeenCalledTimes(1);
      expect(net.patches).toEqual([]);
    });

    // The ask opens on the page where the user consented: another page's consent only lifts the
    // pause here (that page pulls and asks), and this page's own consent re-opens an ask it finds
    // stored already (as the sign-in page's pull does).
    it('another page\'s consent pulls nothing here; this page\'s own consent re-opens an ask stored already', async () => {
      vi.useFakeTimers();
      const fb = loadFirebaseModule();
      const { storage, net, conflictHook, store } = await signedIn(fb, { baseUid });
      fb._subscribeStore();
      store.setStatus({ quarantined: true });
      await firstPull(fb, { trigger: 'startup', force: isSwitch });
      const gets = net.gets;

      store.setStatus({ quarantined: false });
      store.emit({ type: 'quarantine' });
      // Before the upload debounce: the consent pull would have run at once.
      await vi.advanceTimersByTimeAsync(0);
      expect(net.gets).toBe(gets);
      expect(fb._getSyncDebugState().syncBusy).toBe(false);

      // Another page recorded the ask meanwhile; this page's own consent event comes after.
      await firstPull(fb, { trigger: 'startup', force: true });
      const ask = storedSync(storage).pending;
      expect(ask).toMatchObject({ kind: 'import' });
      patchStoredSync(storage, { pending: { ...ask, initiator: 'other-page' } });
      conflictHook.mockClear();

      store.emit({ type: 'quarantine', source: 'self' });
      await vi.advanceTimersByTimeAsync(5000);

      expect(storedSync(storage).pending).toMatchObject({ id: ask.id, initiator: 'other-page' });
      expect(conflictHook).toHaveBeenCalledTimes(1);
      expect(conflictHook.mock.calls[0][0]).toMatchObject({ id: ask.id, trigger: 'consent' });
      expect(net.patches).toEqual([]);
    });
  });

  it('an automatic upload\'s baseline pull over an empty cloud with no baseline account asks once', async () => {
    vi.useFakeTimers();
    const fb = loadFirebaseModule();
    const { storage, net, conflictHook } = await signedIn(fb);

    localEdit(fb, canonLink('edited'));
    await vi.advanceTimersByTimeAsync(10000);

    expect(storedSync(storage).pending).toMatchObject({ kind: 'import', info: { isAccountSwitch: false, trigger: 'baseline' } });
    expect(conflictHook).toHaveBeenCalledTimes(1);
    expect(net.patches).toEqual([]);
    expect(storedSync(storage).baseUid).toBeNull();
  });

  // §7.1 condition ③: this account's own empty cloud is no import ask (Q3).
  it('with this account as the baseline account an empty cloud is adopted and the dirty record imported', async () => {
    vi.useFakeTimers();
    const fb = loadFirebaseModule();
    const { storage, net, conflictHook } = await signedIn(fb, { baseUid: TEST_UID });
    patchStoredSync(storage, { baseline: { kind: 'unknown' }, syncedCid: null });
    await fb._loadCloudBaseline();

    await firstPull(fb);

    expect(conflictHook).not.toHaveBeenCalled();
    expect(net.patches).toHaveLength(1);
    expect(preconditionOf(net.patches[0].url)).toEqual({ exists: 'false' });
    expect(storedSync(storage).pending).toBeNull();
  });

  it('choose-cloud over an emptied cloud with this account as the baseline account imports', async () => {
    vi.useFakeTimers();
    const fb = loadFirebaseModule();
    const { storage, net, cloud } = await signedIn(fb, { baseUid: TEST_UID, doc: cloudDoc(fb, [canonLink('cloud')]) });
    await manualPull(fb);
    expect(storedSync(storage).pending).toMatchObject({ kind: 'conflict' });
    cloud.doc = null;

    expect(await fb.fbResolveSyncConflict('cloud')).toEqual({ ok: true, code: 'no-cloud-data' });

    expect(net.patches).toHaveLength(1);
    expect(preconditionOf(net.patches[0].url)).toEqual({ exists: 'false' });
    expect(storedSync(storage).pending).toBeNull();
  });

  // §7.1 "恢复拉取 404" (Q3): an upload whose document vanished rebuilds it.
  it('an upload\'s recovery pull that finds 404 with this account as the baseline account rebuilds without asking', async () => {
    vi.useFakeTimers();
    const fb = loadFirebaseModule();
    const { storage, net, cloud, conflictHook } = await signedIn(fb, { baseUid: TEST_UID });
    patchStoredSync(storage, { baseline: { kind: 'known', raw: CLOUD_TS } });
    await fb._loadCloudBaseline();
    cloud.doc = null; // deleted elsewhere: the PATCH's updateTime precondition fails (404)
    let first = true;
    const fetchWith = globalThis.fetch;
    globalThis.fetch = async (url, options = {}) => {
      if (first && options.method === 'PATCH') {
        first = false;
        net.patches.push({ url, body: JSON.parse(options.body) });
        return jsonResponse(404, { error: { code: 404, status: 'NOT_FOUND' } });
      }
      return fetchWith(url, options);
    };

    expect(await fb.syncToCloud({ force: true })).toMatchObject({ skipped: false });

    expect(conflictHook).not.toHaveBeenCalled();
    expect(net.patches.map((p) => preconditionOf(p.url))).toEqual([{ updateTime: CLOUD_TS }, { exists: 'false' }]);
    expect(storedSync(storage).pending).toBeNull();
  });

  // §7.1 condition ④: a read-only page runs no task.
  it('a read-only page asks nothing', async () => {
    vi.useFakeTimers();
    const fb = loadFirebaseModule();
    const { storage, net, store } = await signedIn(fb);
    store.setStatus({ readOnly: true, readOnlyReason: 'read-failed', canWrite: false, load: 'read-failed' });

    expect(await manualPull(fb)).toMatchObject({ outcome: 'storage-read-only' });
    expect(net.gets).toBe(0);
    expect(storedSync(storage).pending).toBeNull();
  });

  // §7.1 condition ①: a hidden page runs no task; the ask comes once it is shown.
  it('a hidden page asks nothing until it is shown', async () => {
    vi.useFakeTimers();
    Object.defineProperty(document, 'visibilityState', { get: () => visibility, configurable: true });
    const fb = loadFirebaseModule();
    const { storage, net, conflictHook, store } = await signedIn(fb);
    fb._subscribeStore();
    visibility = 'hidden';

    await firstPull(fb);
    expect(net.gets).toBe(0);
    expect(storedSync(storage).pending).toBeNull();

    visibility = 'visible';
    store.emit({ type: 'shown' });
    await vi.advanceTimersByTimeAsync(5000);
    expect(storedSync(storage).pending).toMatchObject({ kind: 'import' });
    expect(conflictHook).toHaveBeenCalledTimes(1);
  });

  // §7.1 condition ①: a pull whose session ended writes nothing.
  it('a pull of a session that ended asks nothing', async () => {
    vi.useFakeTimers();
    const fb = loadFirebaseModule();
    const { storage } = await signedIn(fb);
    const pull = manualPull(fb);
    fb._resetSession();

    expect(await pull).toMatchObject({ outcome: 'session-changed' });
    expect(storedSync(storage).pending).toBeNull();
  });

  it('an import pending and a conflict pending never coexist: the cloud filling turns the ask into a compare', async () => {
    vi.useFakeTimers();
    const fb = loadFirebaseModule();
    const { storage, cloud } = await signedIn(fb);
    await firstPull(fb);
    const ask = storedSync(storage).pending;
    expect(ask).toMatchObject({ kind: 'import' });
    cloud.doc = cloudDoc(fb, [canonLink('cloud')]);

    await manualPull(fb);

    const pending = storedSync(storage).pending;
    expect(pending).toMatchObject({ kind: 'conflict', info: { cloudState: 'doc' } });
    expect(pending.id).not.toBe(ask.id);
  });
});

// A first sign-in's import pending, answered "暂不同步".
async function declined(fb, options = {}) {
  const env = await signedIn(fb, options);
  await firstPull(fb);
  const ask = storedSync(env.storage).pending;
  expect(ask).toMatchObject({ kind: 'import', info: { isAccountSwitch: false } });
  expect(await fb.fbResolveSyncConflict('not-now', { pendingId: ask.id })).toEqual({ ok: true });
  env.conflictHook.mockClear();
  return { ...env, ask };
}

describe('「暂不同步」 marks the first sign-in\'s import pending declined (A2-4, S4)', () => {
  it('keeps the pending\'s id and initiator and writes nothing else', async () => {
    vi.useFakeTimers();
    const fb = loadFirebaseModule();
    const { storage, ask, net } = await declined(fb);

    expect(storedSync(storage).pending).toEqual({ ...ask, info: { ...ask.info, declined: true } });
    expect(storedSync(storage)).toMatchObject({ baseUid: null, hold: null });
    expect(fb.fbGetSyncConflict()).toMatchObject({ id: ask.id, kind: 'import', declined: true });
    expect(net.patches).toEqual([]);
  });

  it('is refused for the account switch\'s ask', async () => {
    vi.useFakeTimers();
    const fb = loadFirebaseModule();
    const { storage } = await signedIn(fb, { baseUid: PREV_UID });
    await firstPull(fb);
    const before = storedSync(storage);

    expect(await fb.fbResolveSyncConflict('not-now')).toEqual({ ok: false, code: 'invalid-choice' });
    expect(storedSync(storage)).toEqual(before);
  });

  it('is refused for a conflict', async () => {
    vi.useFakeTimers();
    const fb = loadFirebaseModule();
    const { storage } = await signedIn(fb, { doc: cloudDoc(fb, [canonLink('cloud')]) });
    await manualPull(fb);

    expect(await fb.fbResolveSyncConflict('not-now')).toEqual({ ok: false, code: 'invalid-choice' });
    expect(storedSync(storage).pending.info).not.toHaveProperty('declined');
  });

  it('re-checks the rendered id under the sync lock: another pending since is conflict, none is no-conflict', async () => {
    vi.useFakeTimers();
    const fb = loadFirebaseModule();
    const { storage } = await signedIn(fb);
    await firstPull(fb);
    const ask = storedSync(storage).pending;

    expect(await fb.fbResolveSyncConflict('not-now', { pendingId: 'older-id' })).toEqual({ ok: false, code: 'cloud-changed' });
    expect(storedSync(storage).pending).toEqual(ask);
    patchStoredSync(storage, { pending: null });
    expect(await fb.fbResolveSyncConflict('not-now', { pendingId: ask.id })).toEqual({ ok: false, code: 'no-conflict' });
    expect(storedSync(storage).pending).toBeNull();
  });

  // A choice queued on another page before this decline landed: the id is kept by the decline, so
  // the flag the dialog rendered is checked with it under the sync lock.
  it.each([
    ['the rendered flag', { pendingDeclined: false }],
    ['the mirror\'s flag at click time', {}],
  ])('an import captured before another page\'s decline is refused (%s)', async (_n, options) => {
    vi.useFakeTimers();
    const fb = loadFirebaseModule();
    const { storage, net } = await signedIn(fb);
    await firstPull(fb);
    const ask = storedSync(storage).pending;
    // The other page's decline is stored; this page has not followed it yet.
    patchStoredSync(storage, { pending: { ...ask, info: { ...ask.info, declined: true } } });

    expect(await fb.fbResolveSyncConflict('local', { pendingId: ask.id, ...options }))
      .toEqual({ ok: false, code: 'cloud-changed' });

    expect(net.patches).toEqual([]);
    expect(storedSync(storage)).toMatchObject({ baseUid: null, pending: { id: ask.id, info: { declined: true } } });
    expect(fb.fbGetSyncConflict()).toMatchObject({ id: ask.id, declined: true });
  });

  it('an open ask whose import is in flight stays open through another page\'s decline, then closes without a word', async () => {
    vi.useFakeTimers();
    const { showToast } = installUiMocks();
    const fb = loadFirebaseModule();
    const { storage, net, store } = await signedIn(fb);
    const { mountAuthDom } = await import('./helpers/authDomFixture.js');
    mountAuthDom();
    fb._subscribeStore();
    await firstPull(fb);
    const ask = storedSync(storage).pending;
    fb._openSyncConflictDialog(fb.fbGetSyncConflict());
    const hidden = (id) => document.getElementById(id).classList.contains('hidden');
    // Another page holds the sync lock while it declines.
    const withSyncLock = store.withSyncLock.bind(store);
    let release;
    const held = new Promise((resolve) => { release = resolve; });
    store.withSyncLock = async (body, options) => {
      await held;
      store.withSyncLock = withSyncLock;
      return withSyncLock(body, options);
    };

    const choice = fb._handleConflictChoice('local');
    patchStoredSync(storage, { pending: { ...ask, info: { ...ask.info, declined: true } } });
    store.emit({ type: 'sync', source: 'other' });
    await vi.advanceTimersByTimeAsync(0);
    expect(fb.fbGetSyncConflict()).toMatchObject({ id: ask.id, declined: true });
    expect(hidden('sync-conflict-overlay')).toBe(false);

    release();
    await choice;

    expect(net.patches).toEqual([]);
    expect(hidden('sync-conflict-overlay')).toBe(true);
    expect(hidden('sync-conflict-error')).toBe(true);
    expect(showToast).not.toHaveBeenCalled();
    expect(storedSync(storage).pending).toMatchObject({ id: ask.id, info: { declined: true } });
  });

  it('a decline captured before another page\'s decline is answered as it is', async () => {
    vi.useFakeTimers();
    const fb = loadFirebaseModule();
    const { storage } = await signedIn(fb);
    await firstPull(fb);
    const ask = storedSync(storage).pending;
    const declinedAsk = { ...ask, info: { ...ask.info, declined: true } };
    patchStoredSync(storage, { pending: declinedAsk });

    expect(await fb.fbResolveSyncConflict('not-now', { pendingId: ask.id, pendingDeclined: false }))
      .toEqual({ ok: true });
    expect(storedSync(storage).pending).toEqual(declinedAsk);
  });

  it('skips automatic uploads silently while editing goes on', async () => {
    vi.useFakeTimers();
    const { showToast } = installUiMocks();
    const fb = loadFirebaseModule();
    const { storage, net, conflictHook } = await declined(fb);

    localEdit(fb, canonLink('edited-after'));
    await vi.advanceTimersByTimeAsync(10000);
    expect(await fb.syncToCloud()).toMatchObject({ skipped: true, reason: 'conflict-pending' });

    expect(net.patches).toEqual([]);
    expect(showToast).not.toHaveBeenCalled();
    expect(conflictHook).not.toHaveBeenCalled();
    expect(storedSync(storage).pending.info.declined).toBe(true);
  });

  it('an automatic pull over the same empty cloud writes nothing and asks nothing', async () => {
    vi.useFakeTimers();
    const fb = loadFirebaseModule();
    const { storage, conflictHook } = await declined(fb);
    const before = storedSync(storage);

    await firstPull(fb, { trigger: 'startup' });

    expect(storedSync(storage)).toEqual(before);
    expect(conflictHook).not.toHaveBeenCalled();
  });

  it.each([
    ['the same content lands and clears the pending', true],
    ['another content is a conflict with a new id and no flag', false],
  ])('a pull that finds cloud data compares: %s', async (_n, same) => {
    vi.useFakeTimers();
    const fb = loadFirebaseModule();
    const { storage, ask, cloud, conflictHook } = await declined(fb);
    cloud.doc = cloudDoc(fb, same ? globalThis.items : [canonLink('cloud')]);

    await firstPull(fb, { trigger: 'startup' });

    if (same) {
      expect(storedSync(storage)).toMatchObject({ pending: null, baseUid: TEST_UID });
      expect(conflictHook).not.toHaveBeenCalled();
    } else {
      const pending = storedSync(storage).pending;
      expect(pending).toMatchObject({ kind: 'conflict' });
      expect(pending.id).not.toBe(ask.id);
      expect(pending.info).not.toHaveProperty('declined');
      expect(conflictHook).toHaveBeenCalledTimes(1);
    }
  });

  it.each([
    ['a manual upload', (fb) => fb.syncToCloud({ force: true })],
    ['a manual pull', (fb) => manualPull(fb)],
  ])('%s asks again without rewriting the pending', async (_n, run) => {
    vi.useFakeTimers();
    const fb = loadFirebaseModule();
    const { storage, conflictHook, net } = await declined(fb);
    const before = storedSync(storage);

    await run(fb);

    expect(conflictHook).toHaveBeenCalledTimes(1);
    expect(conflictHook.mock.calls[0][0]).toMatchObject({ kind: 'import', declined: true });
    expect(storedSync(storage).pending).toEqual(before.pending);
    expect(net.patches).toEqual([]);
  });

  it('choose-local from the re-asked dialog imports and clears the flag with the pending', async () => {
    vi.useFakeTimers();
    const fb = loadFirebaseModule();
    const { storage, net, ask } = await declined(fb);

    expect(await fb.fbResolveSyncConflict('local', { pendingId: ask.id })).toEqual({ ok: true });
    expect(net.patches).toHaveLength(1);
    expect(storedSync(storage)).toMatchObject({ pending: null, baseUid: TEST_UID });
  });

  it.each([
    ['a sign-out', async (fb) => { await fb.fbSignOut(); }],
    ['a new session of the same account', async (fb, store) => {
      const auth = store.readAuth();
      await store.updateAuth({ uid: TEST_UID, refresh: 'another-refresh', email: auth.email, emailVerified: true },
        { expectSessionId: auth.sessionId, newSession: true });
    }],
  ])('%s clears the declined pending', async (_n, change) => {
    vi.useFakeTimers();
    installUiMocks();
    const fb = loadFirebaseModule();
    const { storage, store } = await declined(fb);

    await change(fb, store);

    expect(storedSync(storage).pending).toBeNull();
  });
});
