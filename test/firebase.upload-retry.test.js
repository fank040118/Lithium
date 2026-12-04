import { describe, it, expect, vi, afterEach } from 'vitest';
import { SEED_UPDATE_TIME } from './helpers/setupSignedInFirebase.js';
import { seedStoreRecords } from './helpers/seedStoreRecords.js';
import {
  LOCAL_ITEMS, PATCH_TIME, fields, firestoreDoc, bootLocked, disposeLockedBoot, until,
} from './helpers/firebaseLockedBoot.js';

// An automatic upload that failed on the network (or on storage) is tried again by a backoff on the
// first-pull steps (1 s, 2 s, 5 s, 10 s, then every 30 s), so a single idle visible tab does not stay
// "同步失败" until the next edit, tab switch or reload. One timer per page, belonging to the session
// that armed it, armed only while the record is dirty and the page visible and not format-paused.

const DEBOUNCE = 2000;
const netDown = () => { throw new TypeError('Failed to fetch'); };
const debug = (b) => b.fb._getSyncDebugState();
const patches = (b) => b.net.log.filter((op) => op === 'PATCH').length;
const idle = (b) => until(() => !debug(b).syncBusy, 'the sync queue to go idle');

let visibility = 'visible';
function setHidden(hidden) {
  visibility = hidden ? 'hidden' : 'visible';
  Object.defineProperty(document, 'visibilityState', { get: () => visibility, configurable: true });
}

// Signed in, a dirty record on a synced parent, the cloud at the stored baseline; the module's own
// timers (debounce, backoff) on fake setTimeout, the lock double on real ones.
async function boot(opts) {
  const b = await bootLocked(opts);
  b.net.doc = firestoreDoc(b.fb, fields([]), SEED_UPDATE_TIME);
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  return b;
}

// Runs the debounced automatic upload that is scheduled now, to its end.
async function runScheduledUpload(b) {
  await vi.advanceTimersByTimeAsync(DEBOUNCE + 100);
  await idle(b);
}

afterEach(() => {
  setHidden(false);
  globalThis._resetSession?.();
  disposeLockedBoot();
});

describe('backoff retry after a failed automatic upload', () => {
  it('a network-failed upload is retried by the backoff and lands', async () => {
    const b = await boot();
    let failures = 1;
    b.net.onPatch = async () => { if (failures-- > 0) netDown(); };

    b.fb.scheduleSyncToCloud();
    await runScheduledUpload(b);
    expect(patches(b)).toBe(1);
    expect(debug(b)).toMatchObject({ uploadRetryArmed: true, uploadRetryMs: 1000 });
    expect(b.fb._isDirty()).toBe(true);

    await vi.advanceTimersByTimeAsync(1000);
    await runScheduledUpload(b);
    expect(patches(b)).toBe(2);
    expect(b.net.doc.updateTime).toBe(PATCH_TIME);
    expect(b.fb._isDirty()).toBe(false);
    expect(debug(b)).toMatchObject({ uploadRetryArmed: false, uploadScheduled: false });
  });

  it('the backoff steps 1 s, 2 s, 5 s, 10 s, then 30 s, one PATCH per step, and resets once an upload settles', async () => {
    const b = await boot();
    let down = true;
    b.net.onPatch = async () => { if (down) netDown(); };

    b.fb.scheduleSyncToCloud();
    await runScheduledUpload(b);
    const steps = [];
    for (let i = 0; i < 6; i += 1) {
      const { uploadRetryArmed, uploadRetryMs } = debug(b);
      expect(uploadRetryArmed).toBe(true);
      steps.push(uploadRetryMs);
      // Short of the step: nothing is sent yet.
      await vi.advanceTimersByTimeAsync(uploadRetryMs - 10);
      expect(patches(b)).toBe(i + 1);
      await vi.advanceTimersByTimeAsync(10);
      await runScheduledUpload(b);
      expect(patches(b)).toBe(i + 2);
    }
    expect(steps).toEqual([1000, 2000, 5000, 10000, 30000, 30000]);

    // The network is back: the armed retry lands, and the next failure starts from the first step.
    down = false;
    await vi.advanceTimersByTimeAsync(debug(b).uploadRetryMs);
    await runScheduledUpload(b);
    expect(b.fb._isDirty()).toBe(false);
    expect(debug(b).uploadRetryArmed).toBe(false);
    down = true;
    await globalThis.LithiumStore.commit((d) => { d.grid_columns = 6; });
    expect(b.fb._isDirty()).toBe(true);
    await runScheduledUpload(b);
    expect(debug(b)).toMatchObject({ uploadRetryArmed: true, uploadRetryMs: 1000 });
  });

  it('no retry after sign-out: the armed timer is cleared, and a failure settling after it arms none', async () => {
    const b = await boot();
    b.net.onPatch = async () => netDown();
    b.fb.scheduleSyncToCloud();
    await runScheduledUpload(b);
    expect(debug(b).uploadRetryArmed).toBe(true);

    b.fb._resetSession();
    expect(debug(b).uploadRetryArmed).toBe(false);
    await vi.advanceTimersByTimeAsync(60000);
    expect(patches(b)).toBe(1);
  });

  it('a failure that settles after the session changed arms no retry', async () => {
    const b = await boot();
    b.net.onPatch = async () => { b.fb._resetSession(); netDown(); };
    b.fb.scheduleSyncToCloud();
    await runScheduledUpload(b);
    expect(patches(b)).toBe(1);
    expect(debug(b).uploadRetryArmed).toBe(false);
    await vi.advanceTimersByTimeAsync(60000);
    expect(patches(b)).toBe(1);
  });

  it('no retry when the record is clean', async () => {
    const b = await boot({ seed: seedStoreRecords(fields(LOCAL_ITEMS), { syncedCid: true }) });
    expect(b.fb._isDirty()).toBe(false);
    // The upload is the module's global binding: a failure on a clean record (e.g. a forced re-send).
    globalThis.syncToCloud = vi.fn(() => Promise.reject(Object.assign(new Error('network'), { code: 'network' })));
    b.fb.scheduleSyncToCloud();
    await vi.advanceTimersByTimeAsync(DEBOUNCE + 100);
    expect(globalThis.syncToCloud).toHaveBeenCalledTimes(1);
    expect(debug(b).uploadRetryArmed).toBe(false);
  });

  it.each(['auth', 'payload-too-large', 'rule-denied'])('no retry after a %s failure', async (code) => {
    const b = await boot();
    globalThis.syncToCloud = vi.fn(() => Promise.reject(Object.assign(new Error(code), { code })));
    b.fb.scheduleSyncToCloud();
    await vi.advanceTimersByTimeAsync(DEBOUNCE + 100);
    expect(globalThis.syncToCloud).toHaveBeenCalledTimes(1);
    expect(debug(b).uploadRetryArmed).toBe(false);
  });

  it('a storage-unavailable failure is retried too', async () => {
    const b = await boot();
    globalThis.syncToCloud = vi.fn(() => Promise.reject(Object.assign(new Error('storage'), { code: 'storage-unavailable' })));
    b.fb.scheduleSyncToCloud();
    await vi.advanceTimersByTimeAsync(DEBOUNCE + 100);
    expect(debug(b)).toMatchObject({ uploadRetryArmed: true, uploadRetryMs: 1000 });
  });

  it('no retry while the page is hidden ("shown" retries instead)', async () => {
    const b = await boot();
    let down = true;
    b.net.onPatch = async () => { if (down) { setHidden(true); netDown(); } };
    b.fb.scheduleSyncToCloud();
    await runScheduledUpload(b);
    expect(patches(b)).toBe(1);
    expect(debug(b).uploadRetryArmed).toBe(false);
    await vi.advanceTimersByTimeAsync(60000);
    expect(patches(b)).toBe(1);

    down = false;
    setHidden(false);
    b.fb._onStoreEvent({ type: 'shown' });
    await runScheduledUpload(b);
    expect(patches(b)).toBe(2);
    expect(b.fb._isDirty()).toBe(false);
  });

  it('repeated failures keep a single timer: an upload failing while one is armed does not add another', async () => {
    const b = await boot();
    b.net.onPatch = async () => netDown();
    b.fb.scheduleSyncToCloud();
    await runScheduledUpload(b);
    // Walk the backoff up to its 30 s step.
    for (const ms of [1000, 2000, 5000, 10000]) {
      expect(debug(b).uploadRetryMs).toBe(ms);
      await vi.advanceTimersByTimeAsync(ms);
      await runScheduledUpload(b);
    }
    expect(debug(b)).toMatchObject({ uploadRetryArmed: true, uploadRetryMs: 30000 });
    expect(vi.getTimerCount()).toBe(1);
    const sent = patches(b);

    // An edit's upload fails while the retry is armed: still the one timer, at the same step.
    b.fb.scheduleSyncToCloud();
    await runScheduledUpload(b);
    expect(patches(b)).toBe(sent + 1);
    expect(vi.getTimerCount()).toBe(1);
    expect(debug(b).uploadRetryMs).toBe(30000);

    // The retry armed before the edit fires on its own schedule.
    await vi.advanceTimersByTimeAsync(30000);
    await idle(b);
    expect(patches(b)).toBe(sent + 2);
    // Then exactly one PATCH per 30 s step plus its debounce: never a tight loop.
    for (let i = 1; i <= 2; i += 1) {
      await vi.advanceTimersByTimeAsync(30000 + DEBOUNCE - 10);
      await idle(b);
      expect(patches(b)).toBe(sent + 1 + i);
      await vi.advanceTimersByTimeAsync(10);
      await idle(b);
      expect(patches(b)).toBe(sent + 2 + i);
      expect(vi.getTimerCount()).toBe(1);
    }
  });
});
