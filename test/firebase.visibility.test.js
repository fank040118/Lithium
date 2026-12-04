import { describe, it, expect, afterEach, vi } from 'vitest';
import * as S from './characterization/support.js';
import { seedStoreRecords } from './helpers/seedStoreRecords.js';
import { SEED_UPDATE_TIME, TEST_UID } from './helpers/setupSignedInFirebase.js';
import { canonLink } from './helpers/canonicalItems.js';
import { mountAuthDom } from './helpers/authDomFixture.js';
import {
  LOCAL_ITEMS, CLOUD_ITEMS, fields, firestoreDoc, bootLocked, disposeLockedBoot, until, tick,
} from './helpers/firebaseLockedBoot.js';

// World-based tests boot whole pages; under a loaded machine the 5 s default flakes.
vi.setConfig({ testTimeout: 30000 });

// Stage 3b Task 4 (addendum A4): network sync starts only while the page is visible (§4.4 rule 8),
// the first pull's duty (§4.5; A4-4), what a page runs once it is shown again (A4-1), and an upload
// for dirty data whatever wrote it (A4-3). Single-page cases run on the real store with the
// in-process lock double; cross-page cases in the stage-0 world.

// firebase.js is evaluated with indirect eval: its functions are global (and replaceable), its
// `let` state is private to that evaluation (read through _getSyncDebugState).
const global = (code) => (0, eval)(code);
const failingWith = (code, status = 0) => `async () => { throw Object.assign(new Error('${code}'), { code: '${code}', status: ${status} }); }`;

// ── single page ──────────────────────────────────────────────────────────────────────────────────

let visibility = 'visible';
function setHidden(hidden) {
  visibility = hidden ? 'hidden' : 'visible';
  Object.defineProperty(document, 'visibilityState', { get: () => visibility, configurable: true });
}
// What the store sends once it has checked its grants and refreshed (A4-1).
const shown = (b) => {
  setHidden(false);
  b.fb._onStoreEvent({ type: 'shown' });
};
const gets = (b) => b.net.log.filter((op) => op === 'GET').length;
const syncAcquires = (b) => b.acquires.filter((a) => a.lock === 'sync').length;
const debug = (b) => b.fb._getSyncDebugState();
const idle = (b) => until(() => !debug(b).syncBusy, 'the sync queue to go idle');

const consentedCloud = () => ({
  origin: 'cloud', droppedCount: 1, backupKey: null, consent: { at: 5, rawHash: null }, at: 4, cloudBackupKeys: [],
});

// Drops the module's timers (the upload debounce, retries) before the next test loads a new one.
function dispose() {
  setHidden(false);
  globalThis._resetSession?.();
  disposeLockedBoot();
}

describe('visibility gates network sync (single page)', () => {
  afterEach(dispose);

  it("a hidden page's pull after sign-in records a pending pull and sends no GET, without recursion", async () => {
    const b = await bootLocked({ baseline: null });
    setHidden(true);

    // Resolves: _recordPendingPull -> _maybeRunPendingPull does not call back into the pull (I5).
    await b.fb._pullAfterSignIn({ trigger: 'sign-in' });
    await tick(20);
    expect(gets(b)).toBe(0);
    expect(syncAcquires(b)).toBe(0);
    expect(debug(b)).toMatchObject({ syncBusy: false, pendingPull: true });

    shown(b);
    await until(() => gets(b) === 1, 'the pending pull');
    await idle(b);
    expect(debug(b).pendingPull).toBe(false);
  });

  it('hidden pages stop dequeuing and resume on shown', async () => {
    const b = await bootLocked();
    b.net.doc = firestoreDoc(b.fb, fields([canonLink('cloud')]), SEED_UPDATE_TIME);
    setHidden(true);

    let settled = false;
    const upload = b.fb.syncToCloud().then((r) => { settled = true; return r; });
    await tick(30);
    expect(settled).toBe(false); // left in the queue, not settled
    expect(syncAcquires(b)).toBe(0);
    expect(b.net.log).toEqual([]);
    expect(debug(b).syncBusy).toBe(true);

    shown(b);
    expect(await upload).toMatchObject({ ok: true, skipped: false });
    expect(b.net.patches).toHaveLength(1);
  });

  it('a task that holds the sync lock keeps running after the page is hidden', async () => {
    // Hidden while it waits for its token, after the lock was granted (§4.4 rule 8).
    const b = await bootLocked({ onToken: () => setHidden(true) });
    b.net.doc = firestoreDoc(b.fb, fields([canonLink('cloud')]), SEED_UPDATE_TIME);

    expect(await b.fb.syncToCloud()).toMatchObject({ ok: true, skipped: false });
    expect(b.net.patches).toHaveLength(1);
  });

  it('a startup pull over this account\'s Known baseline still GETs', async () => {
    const b = await bootLocked();
    b.net.doc = firestoreDoc(b.fb, fields(LOCAL_ITEMS), SEED_UPDATE_TIME);
    await b.fb._pullAfterSignIn({ trigger: 'startup' });
    await idle(b);
    expect(gets(b)).toBe(1);
  });

  // Task 4 re-review ruling: a caller that forgets the trigger gets the pull that always GETs.
  it('a pull called without a trigger is a startup pull: it GETs over this account\'s Known baseline', async () => {
    const b = await bootLocked();
    b.net.doc = firestoreDoc(b.fb, fields(LOCAL_ITEMS), SEED_UPDATE_TIME);
    await b.fb._pullAfterSignIn();
    await idle(b);
    expect(gets(b)).toBe(1);
  });

  it.each([
    ['follow', 'a Known', SEED_UPDATE_TIME],
    ['follow', 'an Absent', 'absent'],
    ['sign-in', 'a Known', SEED_UPDATE_TIME],
    ['sign-in', 'an Absent', 'absent'],
  ])('a %s pull over %s baseline of this session sends no GET and still schedules the dirty record', async (trigger, _, baseline) => {
    const b = await bootLocked({ baseline });
    expect(b.fb._isDirty()).toBe(true);
    const r = await globalThis._runFirstPullTask({ trigger, force: false, forced: false });
    expect(r).toMatchObject({ applied: false, outcome: 'baseline-shared' });
    await b.fb._pullAfterSignIn({ trigger });
    await idle(b);

    expect(b.net.log).toEqual([]);
    expect(debug(b).uploadScheduled).toBe(true); // review 3 n-4
  });

  // Review 1 m3: a pull that must GET (startup, shown, any other automatic pull) never merges into
  // a queued sign-in / follow first pull, which may skip its GET, nor the reverse.
  it('a startup pull queued behind a follow pull is not merged into it and still GETs', async () => {
    const b = await bootLocked();
    b.net.doc = firestoreDoc(b.fb, fields(LOCAL_ITEMS), SEED_UPDATE_TIME);
    setHidden(true); // both stay queued
    const follow = globalThis._runFirstPullTask({ trigger: 'follow', force: false, forced: false });
    const startup = globalThis._runFirstPullTask({ trigger: 'startup', force: false, forced: false });
    const again = globalThis._runFirstPullTask({ trigger: 'sign-in', force: false, forced: false });
    expect(startup).not.toBe(follow);
    expect(again).toBe(follow); // two pulls that may skip still merge

    shown(b);
    expect(await follow).toMatchObject({ outcome: 'baseline-shared' });
    expect((await startup).outcome).not.toBe('baseline-shared');
    await idle(b);
    expect(gets(b)).toBe(1);
  });

  // Ruling on the plan test "a sign-in pull with a Known baseline left by an earlier session still
  // GETs" (option b): lithium_sync carries no session, so the stored session is the auth record's.
  // Under another stored session than this page's, the first pull neither skips as baseline-shared
  // nor GETs: the dequeue guard ends it as session-changed, before any request or adoption.
  it('a sign-in pull under a stored session other than this page\'s ends session-changed: no request, no adoption', async () => {
    const b = await bootLocked();
    const later = '2024-08-01T00:00:00.000000000Z';
    // Another page's sign-in and view this page has not heard of (no events).
    b.storage._data.lithium_auth = { ...b.storage._data.lithium_auth, sessionId: 'another-session' };
    b.storage._data.lithium_sync = { ...b.storage._data.lithium_sync, seq: 99, baseline: { kind: 'known', raw: later } };

    const r = await globalThis._runFirstPullTask({ trigger: 'sign-in', force: false, forced: false });
    expect(r).toMatchObject({ applied: false, outcome: 'session-changed' });
    await b.fb._pullAfterSignIn({ trigger: 'sign-in' });
    await idle(b);

    expect(b.net.log).toEqual([]);
    expect(b.fb._getCloudBaseline().baseline.raw).toBe(SEED_UPDATE_TIME); // the view was not adopted
  });

  it('the first pull judges switching from the in-lock readConsistent, not from memory', async () => {
    // The stored baseline names another account; this page's memory missed it (I1). The cloud of the
    // signed-in account carries the same updateTime, so an "unchanged" judgment from memory would
    // adopt it as this account's baseline and upload the other account's data into it.
    const b = await bootLocked();
    // Another page's write this page never heard of (a dropped event).
    b.storage._data.lithium_sync = { ...b.storage._data.lithium_sync, baseUid: 'uid-other' };
    expect(b.fb._needsSwitchPull()).toBe(false);
    b.net.doc = firestoreDoc(b.fb, fields(CLOUD_ITEMS), SEED_UPDATE_TIME);

    await b.fb._pullAfterSignIn({ trigger: 'startup' });
    await idle(b);
    await b.fb.syncToCloud();
    await idle(b);

    expect(b.fb.fbGetSyncConflict()).toMatchObject({ isAccountSwitch: true });
    expect(b.net.patches).toEqual([]);
    expect(b.fb._needsSwitchPull()).toBe(true); // memory adopted the in-lock view
  });

  // A1-1b, A4-4 item 3 (review 1 I1): below level 3 the sync view is read from the stage-2 keys
  // while the load waits for its completion (lock-timeout -> pendingInit). An unresolved switch (the
  // baseline names another account) must stay a switch: the empty cloud of the signed-in account
  // asks the user instead of importing the previous account's data.
  const LOAD_WAIT = 50;
  const transitRecord = { ...seedStoreRecords(fields(LOCAL_ITEMS)).lithium_data, cid: 'c-prev', anc: ['c-prev'] };
  const level2Seed = (data) => {
    delete data.lithium_sync;
    Object.assign(data, {
      lithium_migration: { from: 'v1', to: 2, at: 1 },
      lithium_data: transitRecord,
      _fb_cloud_update_time: SEED_UPDATE_TIME, _fb_sync_baseline_uid: 'previous-account',
      lithium_sync_transit: { schema: 1, syncedCid: 'c-prev', baselineInvalid: false },
    });
  };
  const v1Seed = (data) => {
    for (const key of ['lithium_sync', 'lithium_data', 'lithium_auth', 'lithium_migration']) delete data[key];
    Object.assign(data, {
      startpage_items: LOCAL_ITEMS, _fb_uid: TEST_UID, _fb_refresh: 'fake-refresh', _fb_email: 'a@example.test',
      _fb_email_verified: true, _fb_cloud_update_time: SEED_UPDATE_TIME, _fb_sync_baseline_uid: 'previous-account',
    });
  };
  it.each([
    ['a level-2 store (pendingInit complete)', 'complete', level2Seed],
    ['a v1 store (pendingInit migration)', 'migration', v1Seed],
  ])('a level-2 device with an unresolved switch that loads with lock-timeout still shows the switch dialog for an empty cloud: %s', async (_, row, seed) => {
    let other = null;
    const b = await bootLocked({
      lockOptions: { waitTimeout: LOAD_WAIT },
      beforeLoad: async ({ lockClient, storage }) => {
        seed(storage._data);
        other = await lockClient.acquire('data', { holderId: 'other-page' });
      },
    });
    expect(globalThis.LithiumStore.status()).toMatchObject({ load: 'initializing', pendingInit: row });
    expect(b.fb._needsSwitchPull()).toBe(true); // the view of the stage-2 keys
    b.net.doc = null; // the signed-in account's cloud is empty (404)

    const pull = b.fb._pullAfterSignIn({ trigger: 'startup' });
    await tick(20);
    other.release();
    await pull;
    await until(() => globalThis.LithiumStore.status().pendingInit === null, 'the level-3 completion');
    await until(() => b.fb.fbGetSyncConflict() !== null, 'the switch dialog');
    await idle(b);

    expect(b.fb.fbGetSyncConflict()).toMatchObject({ isAccountSwitch: true, cloudState: 'not-found' });
    expect(b.net.patches).toEqual([]);
    expect(b.storage._data.lithium_migration.to).toBe(3);
  });

  it('a 403 on the first pull is not retried by the backoff', async () => {
    const b = await bootLocked();
    global(`_fsGet = ${failingWith('firestore', 403)}`);
    await b.fb._pullAfterSignIn({ trigger: 'startup' });
    await idle(b);
    expect(debug(b).firstPullRetryArmed).toBe(false);
  });

  it('failed first pull retries with backoff (network, storage-unavailable): 1 s, 2 s, 5 s, 10 s, then 30 s', async () => {
    const b = await bootLocked();
    global(`_fsGet = ${failingWith('network')}`);
    const steps = [];
    for (let i = 0; i < 6; i += 1) {
      await b.fb._pullAfterSignIn({ trigger: 'startup' });
      await idle(b);
      expect(debug(b).firstPullRetryArmed).toBe(true);
      steps.push(debug(b).firstPullRetryMs);
    }
    expect(steps).toEqual([1000, 2000, 5000, 10000, 30000, 30000]);

    // A storage read that fails in the lock is retried too.
    global('_readSyncStorage = async () => ({ ok: false })');
    b.fb._resetSession();
    expect(debug(b).firstPullRetryArmed).toBe(false);
    await b.fb._pullAfterSignIn({ trigger: 'startup' });
    await idle(b);
    expect(debug(b)).toMatchObject({ firstPullRetryArmed: true, firstPullRetryMs: 1000 });

    // Sign-out clears it (13b m1).
    await b.fb.fbSignOut();
    expect(debug(b).firstPullRetryArmed).toBe(false);
  });

  it('a retried first pull runs on its timer', async () => {
    const b = await bootLocked();
    b.net.doc = firestoreDoc(b.fb, fields(LOCAL_ITEMS), SEED_UPDATE_TIME);
    let fail = true;
    global('globalThis.__realFsGet = _fsGet');
    globalThis.__failGet = () => fail;
    global("_fsGet = async () => { if (__failGet()) throw Object.assign(new Error('network'), { code: 'network' }); return __realFsGet(); }");
    await b.fb._pullAfterSignIn({ trigger: 'startup' });
    await idle(b);
    expect(debug(b).firstPullRetryArmed).toBe(true);
    fail = false;

    await tick(1100);
    await idle(b);
    expect(gets(b)).toBe(1);
    expect(debug(b).firstPullRetryArmed).toBe(false);
  });

  it("'shown' is a re-landing decision point", async () => {
    setHidden(true);
    const seed = { ...seedStoreRecords(fields(LOCAL_ITEMS), { syncedCid: true, baseline: SEED_UPDATE_TIME, baseUid: TEST_UID }), lithium_quarantine: consentedCloud() };
    const b = await bootLocked({ seed }); // fbInit's re-landing is queued, not started
    const cid = b.storage._data.lithium_data.cid;
    global("_dropQueuedSyncTasks('session-changed')"); // dropped: only 'shown' decides now
    await tick(20);
    expect(b.storage._data.lithium_data.cid).toBe(cid);

    shown(b);
    await until(() => b.storage._data.lithium_data.cid !== cid, 'the re-landing');
    await idle(b);
    expect(b.storage._data.lithium_quarantine.cloudRelandAt).toEqual(expect.any(Number));
  });

  it('a follow pull that skips its GET is a re-landing decision point', async () => {
    setHidden(true);
    const seed = { ...seedStoreRecords(fields(LOCAL_ITEMS), { syncedCid: true, baseline: SEED_UPDATE_TIME, baseUid: TEST_UID }), lithium_quarantine: consentedCloud() };
    const b = await bootLocked({ seed });
    const cid = b.storage._data.lithium_data.cid;
    global("_dropQueuedSyncTasks('session-changed')");
    setHidden(false);

    await b.fb._pullAfterSignIn({ trigger: 'follow' });
    await until(() => b.storage._data.lithium_data.cid !== cid, 'the re-landing');
    await idle(b);
    expect(gets(b)).toBe(0);
    expect(b.storage._data.lithium_quarantine.cloudRelandAt).toEqual(expect.any(Number));
  });

  it('a visible page with an Unknown baseline pulls on shown', async () => {
    const b = await bootLocked({ baseline: null });
    // The startup pull hit a rule 403: not retried; the next trigger point is the page being shown.
    global('globalThis.__realFsGet = _fsGet');
    global(`_fsGet = ${failingWith('firestore', 403)}`);
    await b.fb._pullAfterSignIn({ trigger: 'startup' });
    await idle(b);
    expect(debug(b).firstPullRetryArmed).toBe(false);
    global('_fsGet = __realFsGet');
    b.net.doc = firestoreDoc(b.fb, fields(LOCAL_ITEMS), SEED_UPDATE_TIME);

    shown(b);
    await until(() => gets(b) === 1, 'the pull on shown');
    await idle(b);
    expect(b.fb._getCloudBaseline().baseline.kind).toBe('known');

    shown(b); // a Known baseline now: nothing more
    await tick(20);
    await idle(b);
    expect(gets(b)).toBe(1);
  });

  it('pristine page never auto-uploads even when visible and signed in', async () => {
    const b = await bootLocked({
      baseline: null, seed: seedStoreRecords(fields(LOCAL_ITEMS), { syncedCid: null, pristine: true }),
    });
    await b.fb._pullAfterSignIn({ trigger: 'startup' }); // cloud empty (404)
    await idle(b);
    shown(b);
    b.fb._onStoreEvent({ type: 'data', source: 'other-page', kind: 'edit' });
    await tick(20);
    await idle(b);
    expect(await b.fb.syncToCloud()).toMatchObject({ skipped: true });
    expect(b.net.patches).toEqual([]);
  });

  // A4-3 lets any data event schedule an upload, including another page's landing that this page
  // has heard of only partly (its storage events lag). Under the lock the stored record is the
  // synced one: there is nothing to upload, so the lagging snapshot starts no compare pull (a GET
  // and a landing of the same content, which made lagging pages re-land each other's landings
  // without end in the randomized run, sync seed 2).
  it('an automatic upload over a clean stored record that this page has not heard of yet sends nothing', async () => {
    const b = await bootLocked({ seed: seedStoreRecords(fields(LOCAL_ITEMS), { syncedCid: true }) });
    const mine = globalThis.LithiumStore.snapshot();
    // Another page landed a record on top of this one; its storage events never reached this page.
    const landed = { ...b.storage._data.lithium_data, cid: 'landed-by-other', base: mine.cid, rev: mine.rev + 1, anc: ['landed-by-other', ...mine.anc] };
    b.storage._data.lithium_data = landed;
    b.storage._data.lithium_sync = { ...b.storage._data.lithium_sync, seq: 99, syncedCid: 'landed-by-other' };

    const r = await b.fb.syncToCloud();

    expect(r).toMatchObject({ skipped: true, reason: 'clean' });
    expect(b.net.log).toEqual([]);
    expect(b.storage._data.lithium_data.cid).toBe('landed-by-other');
  });

  it('refresh() after dropped events adopts the other page\'s view (Task 1 m7)', async () => {
    const b = await bootLocked({ seed: seedStoreRecords(fields(LOCAL_ITEMS), { syncedCid: true }) });
    const later = '2024-08-01T00:00:00.000000000Z';
    // Another page uploaded; its storage events never reached this page.
    b.storage._data.lithium_sync = { ...b.storage._data.lithium_sync, seq: 99, baseline: { kind: 'known', raw: later } };
    expect(b.fb._getCloudBaseline().baseline.raw).toBe(SEED_UPDATE_TIME);

    await globalThis.LithiumStore.refresh();
    await until(() => b.fb._getCloudBaseline().baseline.raw === later, 'the adoption');
  });
});

// ── display (A4-5: O1, O3) and the readiness retry (A4-6) ─────────────────────────────────────────

describe('a first pull settling after the session changed', () => {
  afterEach(dispose);

  it.each(['cloud-empty', 'baseline-shared'])('its %s result schedules no upload and clears nothing of the new session', async (outcome) => {
    const b = await bootLocked();
    let settle;
    globalThis._runFirstPullTask = () => new Promise((resolve) => { settle = resolve; });
    const pulling = b.fb._pullAfterSignIn({ trigger: 'startup' });
    await tick();
    expect(typeof settle).toBe('function');
    b.fb._resetSession();
    // The new session armed its own first-pull retry meanwhile.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    global("_armFirstPullRetry('startup', false)");
    expect(debug(b).firstPullRetryArmed).toBe(true);
    expect(b.fb._isDirty()).toBe(true);

    settle({ applied: false, outcome });
    await pulling;
    expect(debug(b).uploadScheduled).toBe(false);
    expect(debug(b).firstPullRetryArmed).toBe(true);
  });
});

describe('follower display (A4-5)', () => {
  afterEach(() => {
    dispose();
    document.body.innerHTML = '';
  });

  it('a Known baseline of another uid shows no sync time (O1)', async () => {
    const b = await bootLocked({
      seed: seedStoreRecords(fields(LOCAL_ITEMS), { syncedCid: true, baseline: SEED_UPDATE_TIME, baseUid: 'uid-other' }),
    });
    mountAuthDom();
    b.fb._updateSyncUI(0);
    await b.fb._loadCloudBaseline();
    expect(debug(b).lastSyncDisplayTs).toBe(0);

    // This account's: shown.
    b.storage._data.lithium_sync = { ...b.storage._data.lithium_sync, baseUid: TEST_UID };
    await b.fb._loadCloudBaseline();
    expect(debug(b).lastSyncDisplayTs).toBeGreaterThan(0);
  });

  it('a same-account empty cloud shows cloud-empty right after the adoption (O3)', async () => {
    const b = await bootLocked({ baseline: null, seed: seedStoreRecords(fields(LOCAL_ITEMS), { syncedCid: true }) });
    mountAuthDom();
    let textAtSettle = null;
    const pull = b.fb._runPullTask({ trigger: 'test' }).then((r) => {
      textAtSettle = document.getElementById('sync-status-text').textContent;
      return r;
    });
    expect(await pull).toMatchObject({ outcome: 'cloud-empty' });
    expect(textAtSettle).toBe(globalThis.t('sidebar.sync.status.cloudEmpty'));
  });
});

describe('the sync view read (A4-6)', () => {
  afterEach(() => {
    global('_clearSyncViewRetry()');
    dispose();
  });

  // Replaces the page's sync view read (a global function) with `fn(real)`.
  function wrapRead(fn) {
    const real = globalThis._readSyncViewResult;
    globalThis._readSyncViewResult = fn(real);
  }
  const failedRead = () => async () => ({ ok: false, err: new Error('read failed') });

  it('a read overtaken by a session change three times counts as a failed read', async () => {
    const b = await bootLocked();
    let reads = 0;
    wrapRead((real) => async () => {
      reads += 1;
      const r = await real();
      if (reads <= 5) b.fb._resetSession();
      return r;
    });
    await b.fb._loadCloudBaseline();
    expect(reads).toBe(3);
    expect(debug(b)).toMatchObject({ syncViewReady: false, syncViewRetryArmed: true });
  });

  it('fbInit reads the sync view through the single flight (13b m2)', async () => {
    const b = await bootLocked();
    b.net.doc = firestoreDoc(b.fb, fields(LOCAL_ITEMS), SEED_UPDATE_TIME);
    const real = globalThis._readSyncViewResult;
    wrapRead(failedRead);
    await b.fb._loadCloudBaseline(); // not ready, a retry armed
    let reads = 0;
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    globalThis._readSyncViewResult = async () => {
      reads += 1;
      await gate;
      return real();
    };
    const retry = global('_ensureSyncViewReady()'); // the retry's read, in flight
    const init = b.fb.fbInit();
    await tick(10);
    release();
    await retry;
    await init;
    await idle(b);
    delete globalThis.onSyncConflict;
    expect(reads).toBe(1);
    expect(debug(b).syncViewReady).toBe(true);
  });

  // Review 1 m2: the bounded backoff of a failed view read (R-T13f).
  it('a failing sync view read is retried at 2, 4, 8, 16, 32 s, then every 60 s', async () => {
    const b = await bootLocked();
    let reads = 0;
    wrapRead(() => async () => { reads += 1; return { ok: false, err: new Error('read failed') }; });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    await b.fb._loadCloudBaseline();
    const steps = [];
    for (let i = 0; i < 7; i += 1) {
      steps.push(debug(b).syncViewRetryMs);
      await vi.advanceTimersByTimeAsync(steps[i]);
    }
    expect(steps).toEqual([2000, 4000, 8000, 16000, 32000, 60000, 60000]);
    expect(reads).toBe(8);
  });

  // Review 1 m1: a sync event noted while the view was not read belongs to that session.
  it('a session reset drops a sync event noted before the view was read (N1)', async () => {
    const b = await bootLocked();
    const real = globalThis._readSyncViewResult;
    wrapRead(failedRead);
    await b.fb._loadCloudBaseline(); // not ready
    b.fb._onStoreEvent({ type: 'sync', source: 'other-page' }); // noted for the replay
    b.fb._resetSession();
    let judged = 0;
    globalThis._afterSyncEvent = ((orig) => async () => { judged += 1; return orig(); })(globalThis._afterSyncEvent);
    globalThis._readSyncViewResult = real;

    await b.fb._loadCloudBaseline();
    expect(debug(b).syncViewReady).toBe(true);
    expect(judged).toBe(0);
  });

  it('sign-out clears the sync view retry timer (13b m1)', async () => {
    const b = await bootLocked();
    wrapRead(failedRead);
    await b.fb._loadCloudBaseline();
    expect(debug(b).syncViewRetryArmed).toBe(true);
    await b.fb.fbSignOut();
    expect(debug(b).syncViewRetryArmed).toBe(false);
  });
});

// ── cross-page (world) ───────────────────────────────────────────────────────────────────────────

const L1 = { id: 'l1', type: 'link', name: 'One', url: 'https://one.example/', size: '1x1' };
const json = (page, code) => JSON.parse(page.run(`JSON.stringify(${code})`));
const patches = (world) => S.requestsOf(world.cloud, 'PATCH');
const gets$ = (world) => S.requestsOf(world.cloud, 'GET');
const $ = (page, id) => page.document.getElementById(id);
const dialogOpen = (page) => !$(page, 'sync-conflict-overlay').classList.contains('hidden');
const item = (name) => ({ id: name, type: 'link', name, url: `https://${name}.example/`, size: '1x1' });
const cloudNames = (world) => JSON.stringify(world.cloud.getDoc(S.UID).fields.items);

// Counts the Firestore requests a page sends itself.
function countRequests(page) {
  page.run(`globalThis.__net = [];
    _fsGet = ((real) => (...a) => { __net.push('GET'); return real(...a); })(_fsGet);
    _fsSet = ((real) => (...a) => { __net.push('PATCH'); return real(...a); })(_fsSet);`);
  return () => json(page, '__net');
}

async function syncedPages(n) {
  const world = S.newWorld();
  const doc = world.cloud.setDoc(S.UID, S.docFields([L1]));
  world.storage.seed(S.signedInSeed({ items: [L1], baselineTime: doc.updateTime }));
  const pages = [];
  for (let i = 0; i < n; i += 1) pages.push(await world.openPage());
  await world.clock.advance(S.DEBOUNCE_MS * 3);
  return { world, pages };
}

describe('visibility across pages (world)', () => {
  afterEach(() => S.assertWorldsClean());

  it("hidden page never starts network sync and the visible page uploads both pages' edits", async () => {
    const { world, pages: [a, b] } = await syncedPages(2);
    b.hide();
    const bRequests = countRequests(b);

    await S.runSettled(world, b, `runCommit(LithiumMutations.addItem(${JSON.stringify(item('fromb'))}))`);
    await S.runSettled(world, a, `runCommit(LithiumMutations.addItem(${JSON.stringify(item('froma'))}))`);
    await world.clock.advance(S.DEBOUNCE_MS * 4);

    expect(bRequests()).toEqual([]);
    expect(cloudNames(world)).toContain('fromb');
    expect(cloudNames(world)).toContain('froma');
    for (const page of [a, b]) expect(page.run('fbGetSyncConflict()')).toBeNull();

    // Shown again: B's queued upload finds the record clean; still no request, no conflict (K5).
    b.show();
    await world.clock.advance(S.DEBOUNCE_MS * 4);
    expect(bRequests()).toEqual([]);
    expect(b.run('fbGetSyncConflict()')).toBeNull();
    expect(b.run('_isDirty()')).toBe(false);
  });

  it('a task queued while hidden starts once the page becomes visible', async () => {
    const { world, pages: [a] } = await syncedPages(1);
    a.hide();
    await S.runSettled(world, a, `runCommit(LithiumMutations.addItem(${JSON.stringify(item('later'))}))`);
    await world.clock.advance(S.DEBOUNCE_MS * 4);
    expect(patches(world)).toHaveLength(0);
    expect(a.run('_getSyncDebugState().syncBusy')).toBe(true); // the debounced upload, queued

    a.show(); // the store checks grants, refreshes, then sends 'shown'
    await world.clock.advance(S.DEBOUNCE_MS * 4);
    expect(patches(world)).toHaveLength(1);
    expect(cloudNames(world)).toContain('later');
  });

  it('bfcache restore checks grants, refreshes, then reschedules a dirty upload', async () => {
    const { world, pages: [a, b] } = await syncedPages(2);
    a.run(`globalThis.__order = [];
      _afterShown = ((real) => () => { __order.push('shown'); return real(); })(_afterShown);
      scheduleSyncToCloud = ((real) => () => { __order.push('schedule'); return real(); })(scheduleSyncToCloud);`);
    a.bfcacheLeave();
    // B edits and closes before its debounce: only A can upload it.
    await S.runSettled(world, b, `runCommit(LithiumMutations.addItem(${JSON.stringify(item('closed'))}))`);
    b.close();
    await world.clock.advance(S.DEBOUNCE_MS * 2);
    expect(patches(world)).toHaveLength(0);

    await a.bfcacheRestore();
    await world.clock.advance(S.DEBOUNCE_MS * 4);
    // The store's checkAll -> refresh -> 'shown' order is store.events' test; here 'shown' arrives
    // after the restore and reschedules the dirty record itself.
    const order = json(a, '__order');
    expect(order.slice(order.indexOf('shown'))).toEqual(['shown', 'schedule']);
    expect(patches(world)).toHaveLength(1);
    expect(cloudNames(world)).toContain('closed');
  });

  // A4-4 item 3b (review 3 n-3): the only sign-in that does not write the baseline Unknown is a
  // same-account sign-in while signed in, reachable while the email is unverified. No pull runs
  // before verification, so the baseline is still the Unknown of the first sign-in: the sign-in
  // pull that follows verification GETs instead of skipping as baseline-shared. The device last
  // synced this very account before signing out, so the account check alone would not stop a skip.
  it('a same-account re-sign-in while unverified leaves the baseline Unknown, so the next sign-in pull GETs', async () => {
    const email = 'unverified@example.com';
    const world = S.newWorld({ accounts: { [email]: { password: 'pw', uid: S.UID, emailVerified: false } } });
    const doc = world.cloud.setDoc(S.UID, S.docFields([L1]));
    world.storage.seed(seedStoreRecords(S.docFields([L1]), {
      syncedCid: true, baseline: doc.updateTime, baseUid: S.UID, auth: { signedOut: true },
    }));
    const a = await world.openPage();
    await S.signInThroughForm(world, a, email);
    await world.clock.advance(S.DEBOUNCE_MS);
    const first = world.storage.dump();
    expect(first.lithium_auth).toMatchObject({ uid: S.UID, emailVerified: false });
    expect(first.lithium_sync).toMatchObject({ baseUid: S.UID, baseline: { kind: 'unknown' } });

    await S.runSettled(world, a, `fbSignIn(${JSON.stringify(email)}, 'pw')`);
    const again = world.storage.dump();
    expect(again.lithium_auth.sessionId).not.toBe(first.lithium_auth.sessionId);
    expect(again.lithium_sync).toMatchObject({ baseUid: S.UID, baseline: { kind: 'unknown' } });
    expect(gets$(world)).toHaveLength(0);

    world.cloud.verifyEmail(email);
    await S.runSettled(world, a, '_handleCheckVerified()');
    await world.clock.advance(S.DEBOUNCE_MS);
    expect(gets$(world)).toHaveLength(1);
    expect(world.storage.dump().lithium_sync).toMatchObject({ baseUid: S.UID, baseline: { kind: 'known' } });
  });

  it('first pull is done by exactly one visible page', async () => {
    const world = S.newWorld();
    world.cloud.setDoc(S.UID, S.docFields([L1]));
    world.storage.seed(seedStoreRecords(S.docFields([L1]), { syncedCid: true }));
    const a = await world.openPage();
    const b = await world.openPage();
    const c = await world.openPage();
    c.hide();

    await S.signInThroughForm(world, a, 'user@example.com');
    await world.clock.advance(S.DEBOUNCE_MS * 4);
    expect(gets$(world)).toHaveLength(1);
    for (const page of [a, b, c]) expect(page.run('fbIsSignedIn()')).toBe(true);

    c.show(); // its pending follow pull finds the baseline A established
    await world.clock.advance(S.DEBOUNCE_MS * 4);
    expect(gets$(world)).toHaveLength(1);
    for (const page of [a, b, c]) {
      expect(page.run('fbGetSyncConflict()')).toBeNull();
      expect(page.run('_lastSyncDisplayTs')).toBeGreaterThan(0);
    }
  });

  // Stage 4 (A1-6, A1-7): the switch pending A's sign-in recorded is stored, so hidden B mirrors it
  // at once (no pull of its own needed to know it, and never switch-pending); the dialog is A's,
  // the initiator's. Once visible, B's follow pull reads the same cloud version and keeps that
  // pending (same id, no write) and opens nothing. Before stage 4 B had no pending until its own
  // pull on becoming visible, which recorded and showed its own switch dialog.
  it('a hidden follower mirrors the stored switch pending; becoming visible it pulls and keeps it', async () => {
    const accounts = { 'y@example.com': { password: 'pw', uid: 'uid-y' } };
    const world = S.newWorld({ accounts });
    // This device's data belongs to uid-x (signed out since); uid-y's cloud is empty.
    world.storage.seed(seedStoreRecords(S.docFields(S.LOCAL_ITEMS), { syncedCid: true, baseline: S.STALE_UPDATE_TIME, baseUid: 'uid-x' }));
    const a = await world.openPage();
    const b = await world.openPage();
    b.hide();

    await S.signInThroughForm(world, a, 'y@example.com');
    await world.clock.advance(S.DEBOUNCE_MS * 4);
    expect(b.run('fbIsSignedIn()')).toBe(true);
    const shown = json(a, 'fbGetSyncConflict()');
    expect(shown).toMatchObject({ isAccountSwitch: true, cloudState: 'not-found', kind: 'import' });
    expect(json(b, 'fbGetSyncConflict()')).toEqual(shown);
    expect(dialogOpen(a)).toBe(true);
    expect(dialogOpen(b)).toBe(false);
    const getsBefore = gets$(world).length;
    expect(getsBefore).toBe(1); // A's only

    b.show();
    await world.clock.advance(S.DEBOUNCE_MS * 4);
    expect(gets$(world).length).toBe(getsBefore + 1);
    expect(json(b, 'fbGetSyncConflict()')).toEqual(shown);
    expect(world.storage.dump().lithium_sync.pending.id).toBe(shown.id);
    expect(dialogOpen(b)).toBe(false);
    expect(patches(world)).toHaveLength(0);
  });

  it("a sync event during the follower's view read is judged after it (N1)", async () => {
    const world = S.newWorld();
    world.cloud.setDoc(S.UID, S.docFields([L1]));
    world.storage.seed(seedStoreRecords(S.docFields([L1]), { syncedCid: true }));
    const a = await world.openPage();
    const b = await world.openPage();
    b.hide();
    // B's view read of the followed sign-in is held until the test releases it: it returns what it
    // read before A's first pull wrote the Known baseline.
    b.run(`globalThis.__arm = false; globalThis.__release = null;
      _readSyncViewResult = ((real) => () => {
        if (!__arm) return real();
        __arm = false;
        return real().then((r) => new Promise((resolve) => { globalThis.__release = () => resolve(r); }));
      })(_readSyncViewResult);
      _followAuth = ((real) => (...args) => { __arm = true; return real(...args); })(_followAuth);`);

    await S.signInThroughForm(world, a, 'user@example.com');
    await world.clock.advance(S.DEBOUNCE_MS * 3);
    expect(a.run('_lastSyncDisplayTs')).toBeGreaterThan(0);
    expect(b.run('typeof __release')).toBe('function');
    expect(b.run('_syncViewReady')).toBe(false);

    b.run('__release()');
    await world.clock.advance(S.DEBOUNCE_MS);
    expect(b.run('_syncViewReady')).toBe(true);
    expect(b.run('_lastSyncDisplayTs')).toBeGreaterThan(0);
    expect(b.run('_lastSyncDisplayTs')).toBe(b.run('_lastCloudTs'));
  });

  it('a Known baseline of another uid shows no sync time on load (O1, fbInit)', async () => {
    const world = S.newWorld();
    world.storage.seed({
      ...S.authKeys(),
      ...seedStoreRecords(S.docFields([L1]), { syncedCid: true, baseline: S.STALE_UPDATE_TIME, baseUid: 'uid-other' }),
    });
    world.cloud.hangNext('GET'); // the startup pull never answers
    const a = await world.openPage();
    await world.clock.advance(100);
    expect(a.run('_lastCloudTs')).toBeGreaterThan(0);
    expect(a.run('_lastSyncDisplayTs')).toBe(0);
  });

  it('an edit made on page A is uploaded by page B after A closes before the debounce', async () => {
    const { world, pages: [a, b] } = await syncedPages(2);
    await S.runSettled(world, a, `runCommit(LithiumMutations.addItem(${JSON.stringify(item('orphan'))}))`);
    a.close();
    await world.clock.advance(S.DEBOUNCE_MS * 4);

    expect(patches(world)).toHaveLength(1);
    expect(cloudNames(world)).toContain('orphan');
    expect(b.run('_isDirty()')).toBe(false);
  });

  it('a local-origin consent is uploaded by another visible page without a reland', async () => {
    const world = S.newWorld();
    const doc = world.cloud.setDoc(S.UID, S.docFields([L1]));
    world.storage.seed({
      ...S.signedInSeed({ items: [L1, { id: 'x', type: 'mystery', name: 'Future' }], baselineTime: doc.updateTime }),
    });
    const a = await world.openPage();
    const b = await world.openPage();
    await world.clock.advance(S.DEBOUNCE_MS * 3);
    expect(b.run('LithiumStore.status().quarantined')).toBe(true);
    expect(json(b, 'LithiumStore.quarantine.get()')).toMatchObject({ origin: 'local' });
    expect(patches(world)).toHaveLength(0);

    // A consents and closes before it uploads.
    a.run('_afterQuarantineLifted = () => Promise.resolve()');
    const writesBefore = world.storage.writes.length;
    expect(await S.runSettled(world, a, "LithiumStore.quarantine.resolve('continue')")).toBe('ok');
    a.close();
    await world.clock.advance(S.DEBOUNCE_MS * 4);

    expect(patches(world)).toHaveLength(1);
    expect(cloudNames(world)).not.toContain('mystery');
    expect(world.storage.dump().lithium_quarantine).not.toHaveProperty('cloudRelandAt');
    const landings = world.storage.writes.slice(writesBefore)
      .filter((w) => w.area === 'local' && w.keys.includes('lithium_data') && w.file === 'store.js');
    expect(landings).toEqual([]); // no re-landing: the record was dirty already
    expect(b.run('fbGetSyncConflict()')).toBeNull();
  });

  it('a hidden follower switched while quarantined records the switch conflict and imports nothing (s3a-test-gaps 1)', async () => {
    const accounts = {
      'x@example.com': { password: 'pw', uid: 'uid-x' },
      'y@example.com': { password: 'pw', uid: 'uid-y' },
    };
    const world = S.newWorld({ accounts });
    // A device that never signed in, with clean local data; uid-x's cloud holds a lossy version.
    world.storage.seed(seedStoreRecords(S.docFields(S.LOCAL_ITEMS), { syncedCid: true }));
    world.cloud.setDoc('uid-x', S.docFields([...S.CLOUD_ITEMS, { id: 'x', type: 'mystery', name: 'Future' }]));
    const p = await world.openPage();
    const q = await world.openPage();
    p.hide();

    await S.signInThroughForm(world, q, 'x@example.com');
    await world.clock.advance(S.DEBOUNCE_MS * 3);
    expect(q.run('LithiumStore.status().quarantined')).toBe(true); // Q landed the lossy cloud
    expect(world.storage.dump().lithium_sync.baseUid).toBe('uid-x');
    expect(p.run('_baselineUid')).toBeNull(); // P missed it

    $(q, 'sync-logout-btn').click();
    await world.clock.flush();
    await world.clock.advance(S.DEBOUNCE_MS);
    expect(p.run('fbIsSignedIn()')).toBe(false);

    p.show();
    await S.signInThroughForm(world, p, 'y@example.com');
    await world.clock.advance(S.DEBOUNCE_MS * 3);
    expect(await S.runSettled(world, p, "LithiumStore.quarantine.resolve('continue')")).toBe('ok');
    await world.clock.advance(S.DEBOUNCE_MS * 4);

    expect(json(p, 'fbGetSyncConflict()')).toMatchObject({ isAccountSwitch: true, cloudState: 'not-found' });
    expect(world.cloud.getDoc('uid-y')).toBeFalsy();
    expect(patches(world).filter((r) => r.url.includes('uid-y'))).toHaveLength(0);
  });

  // s3a-test-gaps item 1, scenario 2: the other page's account had an empty cloud (an Absent
  // baseline) and its import never happened before it signed out. The hidden follower, signed in to
  // another account with an empty cloud too, must ask (the switch dialog), not import.
  it('a hidden follower switched over an Absent baseline whose import never ran records the switch conflict and imports nothing (s3a-test-gaps 1)', async () => {
    const accounts = {
      'x@example.com': { password: 'pw', uid: 'uid-x' },
      'y@example.com': { password: 'pw', uid: 'uid-y' },
    };
    const world = S.newWorld({ accounts });
    // Still on its defaults: Q's first sign-in adopts the empty cloud (Q2). With local data it would
    // ask (stage 4 S3) and write no baseline account at all.
    world.storage.seed(seedStoreRecords({}, { pristine: true }));
    const p = await world.openPage();
    const q = await world.openPage();
    p.hide();

    await S.signInThroughForm(world, q, 'x@example.com');
    await world.clock.advance(S.DEBOUNCE_MS * 3);
    world.cloud.failNext({ op: 'PATCH', kind: 'http', status: 403 }); // the import of Q's edit does not land
    await S.runSettled(world, q, 'setMainGridColumns(10, true)');
    await world.clock.advance(S.DEBOUNCE_MS * 3);
    expect(world.storage.dump().lithium_sync).toMatchObject({ baseUid: 'uid-x', baseline: { kind: 'absent' } });
    expect(world.cloud.getDoc('uid-x')).toBeFalsy();
    expect(p.run('_baselineUid')).toBeNull(); // P missed it

    $(q, 'sync-logout-btn').click();
    await world.clock.flush();
    await world.clock.advance(S.DEBOUNCE_MS);
    expect(p.run('fbIsSignedIn()')).toBe(false);

    p.show();
    await S.signInThroughForm(world, p, 'y@example.com');
    await world.clock.advance(S.DEBOUNCE_MS * 4);

    expect(json(p, 'fbGetSyncConflict()')).toMatchObject({ isAccountSwitch: true, cloudState: 'not-found' });
    expect(world.cloud.getDoc('uid-y')).toBeFalsy();
    expect(patches(world).filter((r) => r.url.includes('uid-y'))).toHaveLength(0);
  });
});
