import { describe, it, expect, afterEach, vi } from 'vitest';
import { SEED_UPDATE_TIME, TEST_UID } from './helpers/setupSignedInFirebase.js';
import { canonLink } from './helpers/canonicalItems.js';
import { seedStoreRecords } from './helpers/seedStoreRecords.js';
import {
  LOCAL_ITEMS, fields, firestoreDoc, bootLocked, disposeLockedBoot, until, tick,
} from './helpers/firebaseLockedBoot.js';
import * as S from './characterization/support.js';

// World-based tests boot whole pages; under a loaded machine the 5 s default flakes.
vi.setConfig({ testTimeout: 30000 });

// Stage 3b A2-5 (S4): the re-landing after a cloud quarantine's consent (ruling R-T13c) is the
// automatic 'reland' sync task, decided by any signed-in page from storage, and marked done by
// cloudRelandAt in the same write as the re-landing (or an upload that sent the content).

const consentedCloud = (over = {}) => ({
  origin: 'cloud', droppedCount: 1, backupKey: null, consent: { at: 5, rawHash: null }, at: 4, cloudBackupKeys: [], ...over,
});

// The device after a cloud lossy landing and the consent: the record is the synced one (clean),
// the stored baseline `baseline` (default: this account's Known version) and `quarantine`.
function consentedSeed({ baseline = SEED_UPDATE_TIME, quarantine = consentedCloud(), dirty = false } = {}) {
  const seed = dirty
    ? seedStoreRecords(fields(LOCAL_ITEMS), { dirty: true, baseline, baseUid: TEST_UID })
    : seedStoreRecords(fields(LOCAL_ITEMS), { syncedCid: true, baseline, baseUid: TEST_UID });
  return { ...seed, lithium_quarantine: quarantine };
}

const idle = (b) => until(() => !b.fb._getSyncDebugState().syncBusy, 'the sync queue to go idle');

describe('the reland task (single page, real store)', () => {
  afterEach(disposeLockedBoot);

  it('quarantine consent re-lands inside a sync task', async () => {
    const seed = consentedSeed();
    const before = seed.lithium_data.cid;
    const b = await bootLocked({ seed }); // fbInit ready is a decision point
    await tick(20);
    await idle(b);

    const record = b.storage._data.lithium_data;
    expect(record.cid).not.toBe(before);
    // A dirty descendant of a synthetic synced version (syntheticCloud).
    expect(record.anc).toEqual([record.cid, b.storage._data.lithium_sync.syncedCid]);
    expect(b.storage._data.lithium_quarantine.cloudRelandAt).toEqual(expect.any(Number));
    expect(globalThis.LithiumStore.quarantine.get().cloudRelandAt).toEqual(expect.any(Number));
    // The replace's data lock was requested under the task's sync lock holder.
    const sync = b.acquires.find((x) => x.lock === 'sync');
    expect(b.acquires.some((x) => x.lock === 'data' && x.holderId === sync.holderId)).toBe(true);
    // A dirty descendant of the synced version: the upload is scheduled.
    expect(b.fb._isDirty()).toBe(true);
    expect(b.fb._getSyncDebugState().uploadScheduled).toBe(true);
  });

  it('a relanded record is not re-landed after its upload', async () => {
    const b = await bootLocked({ seed: consentedSeed() });
    b.net.doc = firestoreDoc(b.fb, fields(LOCAL_ITEMS), SEED_UPDATE_TIME);
    await tick(20);
    await idle(b);
    expect(await b.fb.syncToCloud()).toMatchObject({ ok: true, skipped: false });
    const cid = b.storage._data.lithium_data.cid;
    const setSpy = vi.spyOn(b.storage.storage.local, 'set');

    await globalThis._maybeReland();
    await b.fb._loadCloudBaseline();
    await tick(20);
    await idle(b);

    expect(b.storage._data.lithium_data.cid).toBe(cid);
    expect(setSpy.mock.calls.filter(([v]) => 'lithium_data' in v)).toEqual([]);
    expect(b.net.patches).toHaveLength(1);
  });

  it('an ordinary upload after the consent marks it and no reland follows', async () => {
    // A dirty record (an edit after the consent): the reland task finds it not clean.
    const b = await bootLocked({ seed: consentedSeed({ dirty: true }) });
    b.net.doc = firestoreDoc(b.fb, fields([canonLink('cloud')]), SEED_UPDATE_TIME);
    await tick(20);
    await idle(b);
    expect(b.storage._data.lithium_quarantine).not.toHaveProperty('cloudRelandAt');

    expect(await b.fb.syncToCloud()).toMatchObject({ ok: true, skipped: false });
    expect(b.storage._data.lithium_quarantine.cloudRelandAt).toEqual(expect.any(Number));
    const cid = b.storage._data.lithium_data.cid;

    await globalThis._maybeReland();
    await tick(20);
    await idle(b);
    expect(b.storage._data.lithium_data.cid).toBe(cid);
    expect(b.net.patches).toHaveLength(1);
  });

  it('a consent given while signed out is not re-landed against an Unknown baseline after sign-in', async () => {
    const seed = consentedSeed({ baseline: undefined });
    seed.lithium_sync = { ...seed.lithium_sync, baseline: { kind: 'unknown' } };
    const b = await bootLocked({ seed, baseline: null });
    const cid = b.storage._data.lithium_data.cid;
    await tick(20);
    await idle(b);
    expect(b.storage._data.lithium_data.cid).toBe(cid); // fbInit: the Unknown baseline, a no-op

    // The sign-in's first pull lands the cloud's lossy content again: asked once more.
    b.net.doc = firestoreDoc(b.fb, fields([canonLink('cloud'), { id: 'x', type: 'mystery', name: 'Future' }]));
    await b.fb._pullAfterSignIn({ trigger: 'sign-in' });
    await tick(20);
    await idle(b);

    expect(globalThis.LithiumStore.status().quarantined).toBe(true);
    expect(b.storage._data.lithium_quarantine).toMatchObject({ origin: 'cloud', consent: null });
    expect(b.storage._data.lithium_quarantine).not.toHaveProperty('cloudRelandAt');
    expect(b.net.patches).toEqual([]);
  });

  it('sign-in completion is a reland decision point', async () => {
    // Consent while the stored baseline was Unknown: fbInit's decision is a no-op.
    const seed = consentedSeed({ baseline: undefined });
    seed.lithium_sync = { ...seed.lithium_sync, baseline: { kind: 'unknown' } };
    const b = await bootLocked({ seed, baseline: null });
    const cid = b.storage._data.lithium_data.cid;
    await tick(20);
    await idle(b);
    expect(b.storage._data.lithium_data.cid).toBe(cid);

    // The cloud holds the content already (normalized): the first pull adopts it as Known.
    b.net.doc = firestoreDoc(b.fb, fields(LOCAL_ITEMS));
    await b.fb._pullAfterSignIn({ trigger: 'sign-in' });
    await tick(20);
    await idle(b);

    expect(b.storage._data.lithium_data.cid).not.toBe(cid);
    expect(b.storage._data.lithium_quarantine.cloudRelandAt).toEqual(expect.any(Number));
  });

  it('a local-origin consent queues no reland', async () => {
    // The local lossy record is a dirty rebuilt chain already: uploaded as an edit (any page doing
    // so is stage 3b Task 4, A4-3), never re-landed.
    const b = await bootLocked({ seed: consentedSeed({ quarantine: consentedCloud({ origin: 'local' }), dirty: true }) });
    const cid = b.storage._data.lithium_data.cid;
    await globalThis._maybeReland();
    await tick(20);
    await idle(b);
    expect(b.storage._data.lithium_data.cid).toBe(cid);
    expect(b.storage._data.lithium_quarantine).not.toHaveProperty('cloudRelandAt');
  });
});

describe('the reland task across pages (world)', () => {
  afterEach(() => S.assertWorldsClean());

  async function consentedWorld() {
    const world = S.newWorld();
    const doc = world.cloud.setDoc(S.UID, S.docFields(S.LOCAL_ITEMS));
    world.storage.seed({
      ...S.signedInSeed({ baselineTime: doc.updateTime }),
      ...seedStoreRecords(S.docFields(S.LOCAL_ITEMS), { syncedCid: true, baseline: doc.updateTime, baseUid: S.UID }),
    });
    const a = await world.openPage();
    const b = await world.openPage();
    await world.clock.advance(S.DEBOUNCE_MS * 3);
    // A lands a lossy cloud version: both pages are quarantined, nothing is uploaded.
    world.cloud.setDoc(S.UID, S.docFields([...S.CLOUD_ITEMS, { id: 'x', type: 'mystery', name: 'Future' }]));
    expect(await S.runSettled(world, a, "syncFromCloud({ mode: 'forced' })")).toBe(true);
    await world.clock.advance(S.DEBOUNCE_MS * 3);
    expect(b.run('LithiumStore.status().quarantined')).toBe(true);
    return { world, a, b };
  }
  const landings = (world, from) => world.storage.writes.slice(from)
    .filter((w) => w.area === 'local' && w.keys.includes('lithium_data') && w.file === 'store.js');

  it('a consent whose page closes before the reland is re-landed by another visible page', async () => {
    const { world, a, b } = await consentedWorld();
    // A closes right after its consent, before its own re-landing is queued.
    a.run('_afterQuarantineLifted = () => Promise.resolve()');
    const writesBefore = world.storage.writes.length;
    expect(await S.runSettled(world, a, "LithiumStore.quarantine.resolve('continue')")).toBe('ok');
    a.close();
    await world.clock.advance(S.DEBOUNCE_MS * 4);

    expect(landings(world, writesBefore)).toHaveLength(1);
    expect(world.storage.dump().lithium_quarantine.cloudRelandAt).toEqual(expect.any(Number));
    expect(S.requestsOf(world.cloud, 'PATCH')).toHaveLength(1);
    expect(world.cloud.getDoc(S.UID).fields.items).toEqual(S.CLOUD_ITEMS);
    expect(b.run('fbGetSyncConflict()')).toBeNull();
  });

  it('two pages deciding to reland write once', async () => {
    const { world, a, b } = await consentedWorld();
    const writesBefore = world.storage.writes.length;
    // A decides on its own consent event, B on A's quarantine event; B also decides once more.
    expect(await S.runSettled(world, a, "LithiumStore.quarantine.resolve('continue')")).toBe('ok');
    b.run('_maybeReland()');
    await world.clock.advance(S.DEBOUNCE_MS * 4);
    b.run('_maybeReland()');
    await world.clock.advance(S.DEBOUNCE_MS * 4);

    expect(landings(world, writesBefore)).toHaveLength(1);
    expect(S.requestsOf(world.cloud, 'PATCH')).toHaveLength(1);
    expect(world.cloud.getDoc(S.UID).fields.items).toEqual(S.CLOUD_ITEMS);
    for (const page of [a, b]) expect(page.run('fbGetSyncConflict()')).toBeNull();
  });
});

describe('the reland retry (review 1 m3)', () => {
  afterEach(disposeLockedBoot);

  it('busy re-landings arm one backoff timer, cleared by a session reset', async () => {
    const b = await bootLocked({ seed: consentedSeed(), lockOptions: { waitTimeout: 30 } });
    await tick(20);
    await idle(b); // fbInit's re-landing ran
    // That re-landing leaves a dirty descendant with the real-time upload debounce armed; under load
    // the debounced upload would fire mid-test and re-land on its own (review m1). Upload it now.
    await b.fb.syncToCloud();
    await idle(b);
    expect(b.fb._isDirty()).toBe(false);
    // Hold the lock before the mark goes, so every re-landing attempt (the refresh's quarantine event
    // included) finds it busy; then take the mark away again to owe one.
    const other = await b.lockClient.acquire('sync', { holderId: 'other-page-task' });
    const q = { ...b.storage._data.lithium_quarantine };
    delete q.cloudRelandAt;
    b.storage._data.lithium_quarantine = q;
    await globalThis.LithiumStore.refresh();
    // Three decision points merge into one task: one timer.
    await Promise.all([globalThis._maybeReland(), globalThis._maybeReland(), globalThis._maybeReland()]);
    expect(b.fb._getSyncDebugState().relandRetryArmed).toBe(true);
    b.fb._resetSession();
    expect(b.fb._getSyncDebugState().relandRetryArmed).toBe(false);
    other.release();
  });
});
