import { describe, it, expect, vi, afterEach } from 'vitest';
import { jsonResponse } from './helpers/mockFetch.js';
import { SEED_UPDATE_TIME, TEST_UID } from './helpers/setupSignedInFirebase.js';
import { canonLink } from './helpers/canonicalItems.js';
import { seedStoreRecords } from './helpers/seedStoreRecords.js';
import { loadFirebaseModule } from './helpers/loadFirebaseModule.js';
import { installUiMocks } from './helpers/uiMocks.js';
import {
  CLOUD_ITEMS, LOCAL_ITEMS, fields, firestoreDoc, bootLocked as boot, disposeLockedBoot, until, tick,
} from './helpers/firebaseLockedBoot.js';

// Stage 3b Task 2: sync tasks hold the background sync lock (spec §4.4, §4.6, D5b, D15, D16;
// addendum A0-5, A0-6, A2-1 .. A2-11). firebase.js runs against the REAL store with the in-process
// lock double, so the sync and data locks are real queues.

// What the page shows for store.toast.syncBusy (the module loads the real zh strings).
const BUSY = '另一标签页正在同步，请稍候。';

afterEach(disposeLockedBoot);

const sessionId = () => globalThis.LithiumStore.readAuth().sessionId;
const syncAcquires = (b) => b.acquires.filter((a) => a.lock === 'sync');

// Holds the sync lock as another page's task would (another holderId on the same queue).
async function holdSyncLock(b) {
  return b.lockClient.acquire('sync', { holderId: 'other-page-task' });
}

describe('the executor holds the sync lock (A0-5, A2-1)', () => {
  it('sync task writes hold both grants and request them in sync-then-data order', async () => {
    const b = await boot();
    const r = await b.fb.syncToCloud({ force: true });
    expect(r).toMatchObject({ ok: true, skipped: false });
    const [first, ...rest] = b.acquires;
    expect(first.lock).toBe('sync');
    expect(first.holderId).toMatch(/^sync-/);
    // Every data lock of the task's sync view writes is requested under the task's holderId.
    const dataUnderTask = rest.filter((a) => a.lock === 'data' && a.holderId === first.holderId);
    expect(dataUnderTask.length).toBeGreaterThanOrEqual(1);
    expect(rest.filter((a) => a.lock === 'sync')).toEqual([]);
    await tick();
    expect(b.lockClient.grants()).toEqual([]);
  });

  it('checks that need no storage skip before the sync lock is requested', async () => {
    const b = await boot();
    const real = globalThis.LithiumStore;
    globalThis.LithiumStore = { ...real, status: () => ({ ...real.status(), pendingInit: 'lossy' }) };
    expect(await b.fb.syncToCloud({ force: true })).toEqual({ ok: true, skipped: true, reason: 'store-initializing' });
    globalThis.LithiumStore = { ...real, status: () => ({ ...real.status(), readOnly: true, canWrite: false }) };
    expect(await b.fb._runPullTask({ mode: 'forced', trigger: 'manual-pull' })).toEqual({ applied: false, outcome: 'storage-read-only' });
    globalThis.LithiumStore = real;
    expect(syncAcquires(b)).toEqual([]);
    expect(b.net.log).toEqual([]);
  });

  it('waiting longer than waitTimeout for the sync lock skips with sync-busy', async () => {
    const b = await boot({ lockOptions: { waitTimeout: 30 } });
    const other = await holdSyncLock(b);
    expect(await b.fb.syncToCloud({ force: true })).toEqual({ ok: true, skipped: true, reason: 'sync-busy' });
    expect(b.net.log).toEqual([]);
    other.release();
  });

  it('auto task hitting sync-busy is silent, manual task shows the toast', async () => {
    const b = await boot({ lockOptions: { waitTimeout: 30 } });
    const other = await holdSyncLock(b);
    await b.fb._handleSyncBtn('upload');
    expect(b.ui.showToast).toHaveBeenCalledWith(BUSY, 'error');
    await b.fb._handleSyncBtn('download');
    expect(b.ui.showToast).toHaveBeenLastCalledWith(BUSY, 'error');
    b.ui.showToast.mockClear();
    expect(await b.fb.syncToCloud()).toEqual({ ok: true, skipped: true, reason: 'sync-busy' });
    expect(b.ui.showToast).not.toHaveBeenCalled();
    other.release();
  });

  // Stage 4 Task 2 (A2-7, store-s3b-minors item 10): the lock wait has its own status line, not
  // the toast's wording.
  it('a task waiting for another page\'s sync lock shows the sync-busy status line', async () => {
    const b = await boot();
    document.body.insertAdjacentHTML('beforeend', '<div id="sync-status-text"></div>'
      + '<div id="sync-login-section"></div><div id="sync-logged-section"></div>');
    const other = await holdSyncLock(b);
    const task = b.fb.syncToCloud({ force: true });
    await until(() => b.fb._getSyncDebugState().syncLockWaiting, 'the lock wait');
    await tick(1200); // past FB_SYNC_BUSY_HINT_MS

    expect(document.getElementById('sync-status-text').textContent).toBe('等待其他标签页完成同步…');
    other.release();
    await task;
  });

  it('an auto upload hitting sync-busy is re-armed once while dirty', async () => {
    const b = await boot({ lockOptions: { waitTimeout: 30 } });
    const other = await holdSyncLock(b);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    b.fb.scheduleSyncToCloud();
    await vi.advanceTimersByTimeAsync(2100);
    await until(() => !b.fb._getSyncDebugState().syncBusy, 'the busy auto upload');
    expect(b.fb._getSyncDebugState().uploadScheduled).toBe(true);
    expect(b.net.log).toEqual([]);
    other.release();
    await vi.advanceTimersByTimeAsync(2100);
    await until(() => b.net.log.includes('PATCH'), 'the re-armed upload');
    await until(() => !b.fb._getSyncDebugState().syncBusy, 'idle');
    // Clean now: nothing more is armed.
    expect(b.fb._getSyncDebugState().uploadScheduled).toBe(false);
  });

  it('an auto pull hitting sync-busy is retried by the first-pull backoff', async () => {
    const b = await boot({ lockOptions: { waitTimeout: 30 } });
    b.net.doc = firestoreDoc(b.fb, fields(LOCAL_ITEMS));
    const other = await holdSyncLock(b);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    await b.fb._pullAfterSignIn({ trigger: 'startup' });
    // A2-3: not run again at once (no _recordPendingPull), but by the backoff.
    expect(b.net.log).toEqual([]);
    other.release();
    await tick();
    expect(b.net.log).toEqual([]);
    await vi.advanceTimersByTimeAsync(1000);
    await until(() => b.net.log.includes('GET'), 'the retried pull');
  });

  it('choose-local hitting sync-busy keeps the dialog and shows the busy toast', async () => {
    const b = await boot({ lockOptions: { waitTimeout: 30 } });
    b.net.doc = firestoreDoc(b.fb, fields(CLOUD_ITEMS));
    await b.fb._runPullTask({ mode: 'forced', trigger: 'manual-pull' });
    expect(b.fb.fbGetSyncConflict()).not.toBeNull();
    const other = await holdSyncLock(b);
    await b.fb._handleConflictChoice('local');
    expect(b.fb.fbGetSyncConflict()).not.toBeNull();
    expect(b.ui.showToast).toHaveBeenCalledWith(BUSY, 'error');
    expect(b.net.patches).toEqual([]);
    other.release();
  });

  it('a manual upload pre-empts an auto task still waiting for the sync lock', async () => {
    const b = await boot();
    b.net.doc = firestoreDoc(b.fb, fields([]), SEED_UPDATE_TIME);
    const other = await holdSyncLock(b);
    const auto = b.fb.syncToCloud();
    await tick();
    const manual = b.fb.syncToCloud({ force: true });
    expect(await auto).toEqual({ ok: true, skipped: true, reason: 'preempted' });
    other.release();
    expect(await manual).toMatchObject({ ok: true, skipped: false });
    expect(b.net.log.filter((x) => x === 'PATCH')).toHaveLength(1);
  });

  it('an aborted auto wait is re-armed, not dropped', async () => {
    const b = await boot();
    const other = await holdSyncLock(b);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    b.fb.scheduleSyncToCloud();
    await vi.advanceTimersByTimeAsync(2100);
    await until(() => b.fb._getSyncDebugState().syncLockWaiting, 'the auto upload waiting');
    // A manual pull pre-empts it; the auto upload comes back after it.
    const pull = b.fb._runPullTask({ mode: 'forced', trigger: 'manual-pull', manual: true });
    await until(() => b.fb._getSyncDebugState().uploadScheduled, 'the re-armed upload');
    other.release();
    await pull;
    await vi.advanceTimersByTimeAsync(2100);
    await until(() => b.net.log.includes('PATCH'), 'the re-armed upload runs');
  });

  it('manual tasks go ahead of queued auto tasks, in their own order', async () => {
    const b = await boot();
    const other = await holdSyncLock(b);
    const order = [];
    const enqueue = (kind, auto, manual) => b.fb._enqueueSync({
      kind, auto, manual, run: async () => { order.push(kind); return { uploaded: false, reason: 'x' }; },
    });
    const waiting = enqueue('pull', true, false); // the current task, waiting
    await tick();
    const queued = [enqueue('upload', true, false), enqueue('m1', false, true), enqueue('m2', false, true)];
    other.release();
    await Promise.all([waiting, ...queued]);
    expect(order).toEqual(['m1', 'm2', 'upload']);
  });
});

describe('session changes and the sync lock (A2-2, A2-10)', () => {
  it('an aborted wait settles session-changed and the queue moves on', async () => {
    const b = await boot();
    const other = await holdSyncLock(b);
    const first = b.fb.syncToCloud({ force: true });
    await tick();
    b.fb._resetSession();
    expect(await first).toEqual({ ok: true, skipped: true, reason: 'session-changed' });
    // The next session's task waits for the lock (the session signal was renewed, m2).
    const next = b.fb.syncToCloud({ force: true });
    await tick();
    expect(b.fb._getSyncDebugState().syncLockWaiting).toBe(true);
    other.release();
    expect(await next).toMatchObject({ ok: true, skipped: false });
  });

  it('a held sync grant survives _resetSession until the task body ends', async () => {
    let releasePatch;
    const b = await boot();
    b.net.onPatch = () => new Promise((resolve) => { releasePatch = resolve; }).then(() => undefined);
    const upload = b.fb.syncToCloud({ force: true });
    await until(() => b.net.log.includes('PATCH'), 'the PATCH in flight');
    const held = b.lockClient.grants().find((g) => g.lock === 'sync');
    b.fb._resetSession();
    await tick();
    expect(held.isValid()).toBe(true);
    expect(b.lockClient.grants()).toContain(held);
    releasePatch();
    expect(await upload).toEqual({ ok: true, skipped: true, reason: 'session-changed' });
    await tick();
    expect(b.lockClient.grants()).toEqual([]);
  });

  for (const [name, setup] of [
    ['sign-out', (b) => b.fb._clearAuth()],
    ['an account switch', async (b) => {
      // Another page signed in as another account; this page follows it (its own follow-up pull
      // is a task of the new session, which this page's stale storage read ends at once).
      b.fb._followAuth({
        state: 'signed-in', sessionId: 'other-session', uid: 'other-uid', refresh: 'other-refresh',
        email: 'other@example.test', emailVerified: true,
      });
    }],
  ]) {
    it(`${name} while an upload waits for the sync lock: zero writes, no request`, async () => {
      const b = await boot();
      const other = await holdSyncLock(b);
      const before = JSON.stringify(b.storage._data.lithium_sync);
      const upload = b.fb.syncToCloud({ force: true });
      await tick();
      await setup(b);
      expect((await upload).reason).toBe('session-changed');
      other.release();
      await tick(20);
      expect(b.net.log).toEqual([]);
      if (name === 'an account switch') expect(JSON.stringify(b.storage._data.lithium_sync)).toBe(before);
    });
  }

  it('a sign-out while a task with an expired token waits for the lock sends no token refresh', async () => {
    const b = await boot();
    const other = await holdSyncLock(b);
    const upload = b.fb.syncToCloud({ force: true });
    await tick();
    await b.fb._clearAuth();
    expect((await upload).reason).toBe('session-changed');
    other.release();
    await tick(20);
    expect(b.net.log).toEqual([]);
  });

  it("a sign-out while start-blank waits for the lock: zero writes, no request", async () => {
    // A switch-empty conflict: the local data of another account, an empty cloud.
    const b = await boot({ seed: seedStoreRecords(fields(LOCAL_ITEMS), { syncedCid: true, baseUid: 'old-uid', baseline: 'absent' }) });
    await b.fb._runPullTask({ mode: 'forced', trigger: 'sign-in' });
    expect(b.fb.fbGetSyncConflict()).toMatchObject({ isAccountSwitch: true, cloudState: 'not-found' });
    b.net.log.length = 0;
    const other = await holdSyncLock(b);
    const dataBefore = JSON.stringify(b.storage._data.lithium_data);
    const blank = b.fb.fbResolveSyncConflict('blank');
    await tick();
    await b.fb._clearAuth();
    expect(await blank).toEqual({ ok: false, code: 'session-changed' });
    other.release();
    await tick(20);
    expect(b.net.log).toEqual([]);
    expect(JSON.stringify(b.storage._data.lithium_data)).toBe(dataBefore);
  });
});

describe('the sync grant on every in-task write (A2-4, A2-10)', () => {
  it("a task's store write without its sync grant is a TypeError", async () => {
    const b = await boot();
    const store = globalThis.LithiumStore;
    const sid = sessionId();
    await expect(store.updateSync((v) => v, { sessionId: sid })).rejects.toThrow(TypeError);
    await expect(store.replace(store.snapshot().fields, { expectedCid: store.snapshot().cid, sessionId: sid, sync: (v) => v }))
      .rejects.toThrow(TypeError);
    const view = (await store.readSyncView()).view;
    await expect(store.resetToDefaults({
      expectedCid: store.snapshot().cid, expectedView: view, sessionId: sid, uid: TEST_UID, baseline: { kind: 'absent' },
    })).rejects.toThrow(TypeError);
    expect(b.net.log).toEqual([]);
  });

  it('a task whose sync grant was lost writes nothing through replace, updateSync or resetToDefaults', async () => {
    const b = await boot();
    const store = globalThis.LithiumStore;
    const sid = sessionId();
    const before = JSON.stringify(b.storage._data);
    const out = await store.withSyncLock(async (syncGrant) => {
      b.lockClient.forceInvalidate(syncGrant.grantId);
      const view = (await store.readSyncView()).view;
      const snap = store.snapshot();
      return [
        await store.updateSync((v) => ({ ...v, syncedCid: snap.cid }), { sessionId: sid, syncGrant }),
        await store.replace(snap.fields, { expectedCid: snap.cid, sessionId: sid, sync: (v) => v, syncGrant }),
        await store.resetToDefaults({
          expectedCid: snap.cid, expectedView: view, sessionId: sid, uid: TEST_UID, baseline: { kind: 'absent' }, syncGrant,
        }),
      ];
    });
    expect(out.value.map((r) => r.status)).toEqual(['lock-lost', 'lock-lost', 'lock-lost']);
    expect(JSON.stringify(b.storage._data)).toBe(before);
  });

  it('fbInit performs no updateSync outside a sync task', async () => {
    const b = await boot();
    const real = globalThis.LithiumStore;
    const calls = [];
    globalThis.LithiumStore = {
      ...real,
      updateSync: (m, o) => { calls.push(o); return real.updateSync(m, o); },
      replace: (f, o) => { calls.push(o); return real.replace(f, o); },
    };
    b.net.doc = firestoreDoc(b.fb, fields(LOCAL_ITEMS));
    await b.fb._pullAfterSignIn({ trigger: 'startup' });
    await until(() => !b.fb._getSyncDebugState().syncBusy, 'idle');
    expect(calls.length).toBeGreaterThan(0);
    for (const o of calls) expect(o.syncGrant && o.syncGrant.lock).toBe('sync');
  });
});

describe('the I4 block reads readConsistent and rechecks the grant (A2-7, A2-8, A2-9)', () => {
  it('I4 block uses the last readConsistent result and rechecks the grant', async () => {
    let b;
    const edited = [canonLink('edited-elsewhere')];
    b = await boot({
      onToken: async () => {
        // Another page's edit lands during the token await, unheard by this page's cache.
        const prev = b.storage._data.lithium_data;
        b.storage._data.lithium_data = {
          ...prev, rev: prev.rev + 1, cid: 'c-elsewhere', base: prev.cid, anc: ['c-elsewhere', ...prev.anc],
          fields: { ...prev.fields, items: edited },
        };
      },
    });
    const r = await b.fb.syncToCloud({ force: true });
    expect(r).toMatchObject({ ok: true, skipped: false });
    expect(JSON.parse(b.net.patches[0].fields.items.stringValue)).toEqual(edited);
    expect(b.storage._data.lithium_sync.syncedCid).toBe('c-elsewhere');
  });

  it('sync lease lost before PATCH aborts with zero writes', async () => {
    let b;
    b = await boot({
      onToken: async () => {
        const g = b.lockClient.grants().find((x) => x.lock === 'sync');
        b.lockClient.forceInvalidate(g.grantId);
      },
    });
    const before = JSON.stringify(b.storage._data.lithium_sync);
    expect(await b.fb.syncToCloud({ force: true })).toEqual({ ok: true, skipped: true, reason: 'lock-lost' });
    expect(b.net.patches).toEqual([]);
    expect(JSON.stringify(b.storage._data.lithium_sync)).toBe(before);
  });

  // Stage 3b A2-9 / A3-2b (W2): the entry appended before the PATCH is the record of its unknown
  // outcome; nothing is kept in memory and nothing is written after the PATCH.
  it('sync lease lost after PATCH leaves the persisted in-flight entry, written before the PATCH', async () => {
    const b = await boot();
    b.net.onPatch = async () => {
      const g = b.lockClient.grants().find((x) => x.lock === 'sync');
      b.lockClient.forceInvalidate(g.grantId);
      throw new TypeError('Failed to fetch');
    };
    const before = JSON.stringify(b.storage._data.lithium_sync);
    await expect(b.fb.syncToCloud({ force: true })).rejects.toMatchObject({ code: 'network' });
    expect(b.fb._getSyncDebugState()).not.toHaveProperty('inflightUpload');
    // The in-flight append before the PATCH is the only sync write; nothing after it.
    expect(b.storage._data.lithium_sync.inflight).toEqual([{
      uid: TEST_UID, cidAtStart: globalThis.LithiumStore.snapshot().cid,
      payloadHash: b.fb._payloadHashOf(b.net.patches[0].fields),
    }]);
    expect(JSON.parse(JSON.stringify(b.storage._data.lithium_sync)).seq).toBe(JSON.parse(before).seq + 1);
  });

  it('a grant lost after the PATCH succeeded keeps the entry for a later pull to recognise (W2)', async () => {
    const b = await boot();
    b.net.doc = firestoreDoc(b.fb, fields(CLOUD_ITEMS), SEED_UPDATE_TIME);
    const synced0 = b.storage._data.lithium_sync.syncedCid;
    b.net.onPatch = async () => {
      const g = b.lockClient.grants().find((x) => x.lock === 'sync');
      b.lockClient.forceInvalidate(g.grantId);
      return undefined; // the PATCH lands
    };
    await expect(b.fb.syncToCloud({ force: true })).rejects.toBeTruthy();
    // The success bookkeeping could not be written: the baseline and synced cid are the old ones.
    expect(b.storage._data.lithium_sync.syncedCid).toBe(synced0);
    expect(b.storage._data.lithium_sync.inflight).toHaveLength(1);
    b.net.onPatch = null;
    expect(await b.fb._runPullTask()).toEqual({ applied: true, outcome: 'adopted' });
    expect(b.storage._data.lithium_sync.inflight).toBeNull();
    expect(b.storage._data.lithium_sync.syncedCid).toBe(globalThis.LithiumStore.snapshot().cid);
  });

  // A2-8 / review 2 m-e: the pre-PATCH write may settle 'ok' by its re-read after the grant was lost
  // (uncertain-sync); segment 2's invalidated check is then the only guard (review 1 I1).
  it('a pre-PATCH write that settles ok after the grant was lost sends no PATCH', async () => {
    const b = await boot();
    const real = globalThis.LithiumStore;
    let preWrites = 0;
    globalThis.LithiumStore = {
      ...real,
      updateSync: async (mutator, options) => {
        const r = await real.updateSync(mutator, options);
        preWrites += 1;
        b.lockClient.forceInvalidate(options.syncGrant.grantId);
        expect(options.syncGrant.invalidated).toBe(true);
        return r;
      },
    };
    expect(await b.fb.syncToCloud({ force: true })).toEqual({ ok: true, skipped: true, reason: 'lock-lost' });
    expect(preWrites).toBe(1);
    expect(b.net.patches).toEqual([]);
    expect(b.net.log).not.toContain('PATCH');
  });

  // A2-7: the payload is the stored record normalized (review 1: a lossless, non-canonical stored
  // item is sent in its canonical form, not as stored and not refused).
  it('a non-canonical but lossless stored item is uploaded normalized', async () => {
    const b = await boot({ seed: seedStoreRecords(fields([{ id: 'sparse', type: 'link', name: 'Sparse' }]), { dirty: true }) });
    expect(b.storage._data.lithium_data.fields.items).toEqual([{ id: 'sparse', type: 'link', name: 'Sparse' }]);
    b.net.doc = firestoreDoc(b.fb, fields([]), SEED_UPDATE_TIME);
    expect(await b.fb.syncToCloud({ force: true })).toMatchObject({ ok: true, skipped: false });
    expect(JSON.parse(b.net.patches[0].fields.items.stringValue)).toEqual([canonLink('sparse', { name: 'Sparse' })]);
  });

  it('a long-queued sync grant is not judged lost before PATCH', async () => {
    const b = await boot();
    // A grant whose bare rule-1 check fails (a request older than L - delta), while guardedWrite's
    // rule-3 heartbeat would keep it: firebase.js must not consult isValid().
    const realAcquire = b.lockClient.acquire;
    const facades = new Map();
    b.lockClient.acquire = async (lock, opts) => {
      const g = await realAcquire(lock, opts);
      if (lock !== 'sync') return g;
      const proxy = Object.freeze({
        lock: g.lock, grantId: g.grantId, instanceId: g.instanceId, holderId: g.holderId,
        get invalidated() { return g.invalidated; },
        isValid: () => false,
        release: () => g.release(),
        whenSettled: () => g.whenSettled(),
      });
      facades.set(proxy, g);
      return proxy;
    };
    b.net.doc = firestoreDoc(b.fb, fields([]), SEED_UPDATE_TIME);
    const realGuarded = b.lockClient.guardedWrite;
    b.lockClient.guardedWrite = (grants, fn) => realGuarded(grants.map((g) => facades.get(g) || g), fn);
    expect(await b.fb.syncToCloud({ force: true })).toMatchObject({ ok: true, skipped: false });
    expect(b.net.patches).toHaveLength(1);
  });
});

describe('the landing reads one readConsistent (A2-6)', () => {
  it('the landing judges dirty, cid and kept fields from one readConsistent', async () => {
    const b = await boot({ seed: seedStoreRecords(fields(LOCAL_ITEMS), { syncedCid: true }) });
    b.net.doc = firestoreDoc(b.fb, fields(CLOUD_ITEMS));
    const real = globalThis.LithiumStore;
    const reads = [];
    globalThis.LithiumStore = {
      ...real,
      readConsistent: () => { reads.push('readConsistent'); return real.readConsistent(); },
      readSyncView: () => { reads.push('readSyncView'); return real.readSyncView(); },
      refresh: () => { reads.push('refresh'); return real.refresh(); },
    };
    b.net.onGet = async () => { reads.push('GET'); };
    const pull = await b.fb._runPullTask({ mode: 'forced', trigger: 'manual-pull' });
    expect(pull).toEqual({ applied: true, outcome: 'applied' });
    const afterGet = reads.slice(reads.indexOf('GET') + 1);
    // One storage read for the §8 rows, one for the landing; no refresh, no separate view read
    // before the landing (the one view read left is memory following the landing's own write).
    expect(afterGet.filter((x) => x === 'refresh')).toEqual([]);
    expect(afterGet.filter((x) => x === 'readSyncView')).toEqual(['readSyncView']);
    expect(afterGet.lastIndexOf('readSyncView')).toBeGreaterThan(afterGet.lastIndexOf('readConsistent'));
    expect(afterGet.filter((x) => x === 'readConsistent').length).toBeLessThanOrEqual(2);
    expect(b.storage._data.lithium_data.fields.items).toEqual(CLOUD_ITEMS);
  });
});

describe('A2-11', () => {
  it('a start-blank reset that landed despite write-unknown is adopted, not asked again', async () => {
    const b = await boot({ seed: seedStoreRecords(fields(LOCAL_ITEMS), { syncedCid: true, baseUid: 'old-uid', baseline: 'absent' }) });
    await b.fb._runPullTask({ mode: 'forced', trigger: 'sign-in' });
    expect(b.fb.fbGetSyncConflict()).toMatchObject({ isAccountSwitch: true, cloudState: 'not-found' });
    const before = b.storage._data.lithium_data.cid;
    // The reset is written, but its result is unknown to this page.
    const real = globalThis.LithiumStore;
    globalThis.LithiumStore = {
      ...real,
      resetToDefaults: async (o) => {
        const r = await real.resetToDefaults(o);
        expect(r.status).toBe('ok');
        return { status: 'write-unknown' };
      },
    };
    const setSpy = vi.spyOn(b.storage.storage.local, 'set');

    expect(await b.fb.fbResolveSyncConflict('blank')).toEqual({ ok: true });

    expect(b.fb.fbGetSyncConflict()).toBeNull();
    // One reset written, no second one, no backup key.
    expect(setSpy.mock.calls.filter(([v]) => 'lithium_data' in v)).toHaveLength(1);
    expect(b.storage._data.lithium_data).toMatchObject({ pristine: true });
    expect(b.storage._data.lithium_data.anc).toContain(before);
    expect(b.storage._data.lithium_sync).toMatchObject({ baseUid: TEST_UID, syncedCid: null });
    expect(b.net.patches).toEqual([]);
  });

  it('the unchanged-token path without an auth store adopts the token', async () => {
    const fb = loadFirebaseModule();
    installUiMocks();
    globalThis.fetch = vi.fn(async () => jsonResponse(200, {
      id_token: 'id-1', expires_in: '3600', refresh_token: 'same-refresh', user_id: TEST_UID,
    }));
    delete globalThis.LithiumStore;
    globalThis.chrome = { storage: { local: { get: async () => ({}), set: async () => {} } } };
    // Memory signed in without a store (a harness of firebase.js alone).
    fb._followAuth({ state: 'signed-in', sessionId: 's-x', uid: TEST_UID, refresh: 'same-refresh', email: 'a@b.c', emailVerified: true });
    expect(await fb._getToken()).toBe('id-1');
  });
});
