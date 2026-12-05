import { describe, it, expect, afterEach, vi } from 'vitest';
import { seedStoreRecords } from './helpers/seedStoreRecords.js';
import * as S from './characterization/support.js';

// Stage 3b Task 5 (spec D25, §6.5 row "云端 format_version 更高", §8.3, §8.4, appendix A; addendum A5-1,
// A5-2): the upload body carries format_version 1; a cloud document without it is version 1; a higher
// one is neither landed nor overwritten, and pauses this session's sync with a notice (memory only, judged
// again after a session change or a reload). Plus the synthesized-cid echo-back (stage 2, A5-1) end to end
// on the sync record. Pages of one profile against the cloud double, real store and broker, fake clock.
vi.setConfig({ testTimeout: 30000 });

const L1 = { id: 'l1', type: 'link', name: 'One', url: 'https://one.example/', size: '1x1' };
const L2 = { id: 'l2', type: 'link', name: 'Two', url: 'https://two.example/', size: '1x1' };
const L3 = { id: 'l3', type: 'link', name: 'Three', url: 'https://three.example/', size: '1x1' };
const json = (page, code) => JSON.parse(page.run(`JSON.stringify(${code})`));
const editItem = (id, patch) => `runCommit(LithiumMutations.setItemFields(${JSON.stringify(id)}, ${JSON.stringify(patch)}))`;
const conflictOf = (page) => json(page, 'fbGetSyncConflict()');
const debugOf = (page) => json(page, '_getSyncDebugState()');
const cloudNames = (world) => world.cloud.getDoc(S.UID).fields.items.map((i) => i.name);
const storedRecord = (world) => world.storage.dump().lithium_data;
const storedSync = (world) => world.storage.dump().lithium_sync;
const localNames = (world) => storedRecord(world).fields.items.map((i) => i.name);
const opsSince = (world, n) => world.cloud.requests.slice(n).map((r) => r.op).filter((op) => op === 'GET' || op === 'PATCH');
const patchesSince = (world, n) => world.cloud.requests.slice(n).filter((r) => r.op === 'PATCH');
const statusText = (page) => page.document.getElementById('sync-status-text').textContent;

afterEach(() => S.assertWorldsClean());

async function signedInPages(n, { items = [L1, L2], formatVersion } = {}) {
  const world = S.newWorld();
  const doc = world.cloud.setDoc(S.UID, S.docFields(items), { formatVersion });
  world.storage.seed({
    ...S.signedInSeed({ items, baselineTime: doc.updateTime }),
    ...seedStoreRecords(S.docFields(items), { syncedCid: true, baseline: doc.updateTime, baseUid: S.UID }),
  });
  const pages = [];
  for (let i = 0; i < n; i += 1) pages.push(await world.openPage());
  await world.clock.advance(S.DEBOUNCE_MS * 3);
  return { world, pages };
}

// Another device's write (a newer build when formatVersion > 1; 1.0.4 when it is left out).
const otherDeviceWrites = (world, items, opts) => world.cloud.setDoc(S.UID, S.docFields(items), opts);

describe('format_version in the upload body (D25, §8.4)', () => {
  it('upload body carries format_version 1', async () => {
    const { world, pages: [a] } = await signedInPages(1);
    const req0 = world.cloud.requests.length;

    await S.runSettled(world, a, editItem('l1', { name: 'Edited' }));
    await world.clock.advance(S.DEBOUNCE_MS * 3);

    const patches = patchesSince(world, req0);
    expect(patches).toHaveLength(1);
    expect(JSON.parse(patches[0].body).fields.format_version).toEqual({ integerValue: '1' });
    expect(world.cloud.getDoc(S.UID).fields.format_version).toBe(1);
    expect(cloudNames(world)).toEqual(['Edited', 'Two']);
  });
});

describe('a cloud document without format_version is version 1 (D25, §8.3)', () => {
  it('cloud without format_version is treated as 1', async () => {
    const { world, pages: [a] } = await signedInPages(1);
    otherDeviceWrites(world, [L1, L2, L3]);

    const r = await S.runSettled(world, a, '_runPullTask()');

    expect(r).toMatchObject({ applied: true });
    expect(localNames(world)).toEqual(['One', 'Two', 'Three']);
    expect(debugOf(a).cloudFormatTooNew).toBe(false);
  });

  it('a cloud at format_version 1 lands as before', async () => {
    const { world, pages: [a] } = await signedInPages(1);
    otherDeviceWrites(world, [L1, L2, L3], { formatVersion: 1 });

    const r = await S.runSettled(world, a, '_runPullTask()');

    expect(r).toMatchObject({ applied: true });
    expect(localNames(world)).toEqual(['One', 'Two', 'Three']);
  });

  it('a doc rewritten by 1.0.4 without format_version lands normally', async () => {
    const { world, pages: [a] } = await signedInPages(1);
    await S.runSettled(world, a, editItem('l1', { name: 'New' }));
    await world.clock.advance(S.DEBOUNCE_MS * 3);
    expect(world.cloud.getDoc(S.UID).fields.format_version).toBe(1);
    // 1.0.4 rewrites the whole document with its own field set: format_version is gone.
    const doc = otherDeviceWrites(world, [{ ...L1, name: 'Old' }, L2, L3]);
    expect(doc.fields).not.toHaveProperty('format_version');

    const r = await S.runSettled(world, a, '_runPullTask()');

    expect(r).toMatchObject({ applied: true });
    expect(localNames(world)).toEqual(['Old', 'Two', 'Three']);
    expect(storedSync(world)).toMatchObject({ baseline: { kind: 'known', raw: doc.updateTime }, syncedCid: storedRecord(world).cid });
    expect(conflictOf(a)).toBeNull();

    // The next upload writes the field back.
    const req0 = world.cloud.requests.length;
    await S.runSettled(world, a, editItem('l3', { name: 'Again' }));
    await world.clock.advance(S.DEBOUNCE_MS * 3);
    expect(opsSince(world, req0)).toEqual(['PATCH']);
    expect(world.cloud.getDoc(S.UID).fields.format_version).toBe(1);
  });
});

describe('a cloud format_version higher than this build pauses sync (D25, §6.5)', () => {
  it('cloud format_version 2 pauses sync without landing, uploading or a conflict', async () => {
    const { world, pages: [a] } = await signedInPages(1);
    const syncBefore = storedSync(world);
    const recordBefore = storedRecord(world);
    otherDeviceWrites(world, [L1, L2, L3], { formatVersion: 2 });

    const r = await S.runSettled(world, a, "_runPullTask({ mode: 'forced', trigger: 'manual-pull', manual: true })");

    expect(r).toEqual({ applied: false, outcome: 'format-too-new' });
    expect(storedRecord(world)).toEqual(recordBefore); // not landed
    expect(storedSync(world)).toEqual(syncBefore); // no baseline adopted
    expect(conflictOf(a)).toBeNull();
    expect(debugOf(a).cloudFormatTooNew).toBe(true);
    expect(statusText(a)).toBe(a.run("t('sidebar.sync.status.formatTooNew')"));
    expect(a.run("_manualPullToast({ applied: false, outcome: 'format-too-new' })"))
      .toEqual({ key: 'store.toast.cloudFormatTooNew', kind: 'error' });

    // Paused: an edit schedules nothing and sends nothing, an automatic pull does not GET.
    const req0 = world.cloud.requests.length;
    await S.runSettled(world, a, editItem('l1', { name: 'Local' }));
    expect(debugOf(a).uploadScheduled).toBe(false);
    await world.clock.advance(S.DEBOUNCE_MS * 3);
    expect(await S.runSettled(world, a, '_runPullTask()')).toEqual({ applied: false, outcome: 'format-too-new' });
    expect(opsSince(world, req0)).toEqual([]);
    expect(cloudNames(world)).toEqual(['One', 'Two', 'Three']);
    expect(world.cloud.getDoc(S.UID).fields.format_version).toBe(2);
  });

  it('a manual upload is refused while paused, with the update notice', async () => {
    const { world, pages: [a] } = await signedInPages(1);
    otherDeviceWrites(world, [L1, L2, L3], { formatVersion: 2 });
    await S.runSettled(world, a, '_runPullTask()');
    await S.runSettled(world, a, editItem('l1', { name: 'Local' }));
    const req0 = world.cloud.requests.length;

    const r = await S.runSettled(world, a, 'syncToCloud({ force: true })');

    expect(r).toMatchObject({ skipped: true, reason: 'format-too-new' });
    expect(opsSince(world, req0)).toEqual([]);
    expect(a.run('_manualUploadToast({ skipped: true, reason: "format-too-new" })'))
      .toEqual({ key: 'store.toast.cloudFormatTooNew', kind: 'error' });
    // The upload's own refusal, not only the dequeue guard's (A5-2): _pushCore checks the flag too.
    expect(await S.runSettled(world, a, `(async () => {
      const ctx = { alive: () => true, sessionId: _sessionId, epoch: _authEpoch };
      return _pushCore(ctx, { precondition: { exists: false } });
    })()`)).toEqual({ uploaded: false, reason: 'format-too-new' });
    expect(opsSince(world, req0)).toEqual([]);
  });

  it('an upload rejected by a newer build\'s write pauses at the recovery pull, without a conflict', async () => {
    const { world, pages: [a] } = await signedInPages(1);
    otherDeviceWrites(world, [L1, L2, L3], { formatVersion: 2 });
    const req0 = world.cloud.requests.length;

    await S.runSettled(world, a, editItem('l1', { name: 'Local' }));
    await world.clock.advance(S.DEBOUNCE_MS * 3);

    expect(opsSince(world, req0)).toEqual(['PATCH', 'GET']);
    expect(conflictOf(a)).toBeNull();
    expect(debugOf(a).cloudFormatTooNew).toBe(true);
    expect(localNames(world)).toEqual(['Local', 'Two']);
    expect(cloudNames(world)).toEqual(['One', 'Two', 'Three']);

    // The next edit sends nothing.
    const req1 = world.cloud.requests.length;
    await S.runSettled(world, a, editItem('l2', { name: 'Local2' }));
    await world.clock.advance(S.DEBOUNCE_MS * 3);
    expect(opsSince(world, req1)).toEqual([]);
  });

  it('a version-2 document without data fields is not an empty cloud to import into', async () => {
    const world = S.newWorld();
    world.storage.seed({
      ...S.signedInSeed({ items: [L1], baselineTime: S.STALE_UPDATE_TIME }),
      ...seedStoreRecords(S.docFields([L1]), { dirty: true, baseline: 'absent', baseUid: S.UID }),
    });
    world.cloud.setDoc(S.UID, {}, { formatVersion: 2 });
    const a = await world.openPage();
    const req0 = world.cloud.requests.length;

    const r = await S.runSettled(world, a, "_runPullTask({ mode: 'forced', trigger: 'manual-pull', manual: true })");
    await world.clock.advance(S.DEBOUNCE_MS * 3);

    expect(r).toEqual({ applied: false, outcome: 'format-too-new' });
    expect(opsSince(world, req0)).toEqual(['GET']);
    expect(world.cloud.getDoc(S.UID).fields).toEqual({ format_version: 2 });
    expect(storedSync(world).baseline).toEqual({ kind: 'absent' });
  });

  it('choose-cloud does not land a newer-format cloud', async () => {
    const { world, pages: [a] } = await signedInPages(1);
    // A conflict: the cloud changed on another device while this page edited.
    otherDeviceWrites(world, [L1, L2, L3]);
    await S.runSettled(world, a, editItem('l1', { name: 'Local' }));
    await world.clock.advance(S.DEBOUNCE_MS * 3);
    expect(conflictOf(a)).not.toBeNull();
    // Then a newer build writes the cloud.
    otherDeviceWrites(world, [{ ...L1, name: 'Newer' }], { formatVersion: 2 });
    const recordBefore = storedRecord(world);

    const r = await S.runSettled(world, a, "fbResolveSyncConflict('cloud')");

    expect(r).toEqual({ ok: false, code: 'format-too-new' });
    expect(storedRecord(world)).toEqual(recordBefore);
    expect(debugOf(a).cloudFormatTooNew).toBe(true);
    // Choose-local is refused as an upload.
    const req0 = world.cloud.requests.length;
    expect(await S.runSettled(world, a, "fbResolveSyncConflict('local')")).toEqual({ ok: false, code: 'format-too-new' });
    expect(opsSince(world, req0)).toEqual([]);
    expect(cloudNames(world)).toEqual(['Newer']);
  });

  // Task 5 review m1: Upload is refused while paused, so the conflict hint ("click Upload to choose
  // again") and its styling would point at an action that cannot run; the pause notice shows instead.
  it('a pending conflict shows the pause notice, without the conflict hint or styling, while paused', async () => {
    const { world, pages: [a] } = await signedInPages(1);
    otherDeviceWrites(world, [L1, L2, L3]);
    await S.runSettled(world, a, editItem('l1', { name: 'Local' }));
    await world.clock.advance(S.DEBOUNCE_MS * 3);
    expect(conflictOf(a)).not.toBeNull();
    const statusEl = a.document.getElementById('sync-status-text');
    const hint = a.document.getElementById('sync-conflict-hint');
    expect(statusEl.classList.contains('is-conflict')).toBe(true);
    expect(hint.classList.contains('hidden')).toBe(false);

    otherDeviceWrites(world, [L1], { formatVersion: 2 });
    await S.runSettled(world, a, "_runPullTask({ mode: 'forced', trigger: 'manual-pull', manual: true })");

    expect(debugOf(a).cloudFormatTooNew).toBe(true);
    expect(conflictOf(a)).not.toBeNull(); // still pending: choose-cloud is judged again once resumed
    expect(statusText(a)).toBe(a.run("t('sidebar.sync.status.formatTooNew')"));
    expect(statusEl.classList.contains('is-conflict')).toBe(false);
    expect(hint.classList.contains('hidden')).toBe(true);
    // Stage 4 Task 2 (A2-7, Task 1 review ruling): the pill follows the hint.
    expect(a.document.getElementById('sync-pending-pill').classList.contains('hidden')).toBe(true);

    // Lifted (a supported version read again): the conflict shows as before.
    otherDeviceWrites(world, [L1, L2, L3]);
    await S.runSettled(world, a, "_runPullTask({ mode: 'forced', trigger: 'manual-pull', manual: true })");
    expect(debugOf(a).cloudFormatTooNew).toBe(false);
    expect(conflictOf(a)).not.toBeNull();
    expect(statusText(a)).toBe(a.run("t('sidebar.sync.status.conflict')"));
    expect(statusEl.classList.contains('is-conflict')).toBe(true);
    expect(hint.classList.contains('hidden')).toBe(false);
    expect(a.document.getElementById('sync-pending-pill').classList.contains('hidden')).toBe(false);
  });

  // Task 5 review m2: the pause is lifted only by a read that shows a supported version or no document.
  it('a 404 lifts the pause', async () => {
    const { world, pages: [a] } = await signedInPages(1);
    otherDeviceWrites(world, [L1, L2, L3], { formatVersion: 2 });
    await S.runSettled(world, a, '_runPullTask()');
    expect(debugOf(a).cloudFormatTooNew).toBe(true);
    world.cloud.setDoc(S.UID, null); // the document is gone (another device deleted it)

    await S.runSettled(world, a, "_runPullTask({ mode: 'forced', trigger: 'manual-pull', manual: true })");

    expect(debugOf(a).cloudFormatTooNew).toBe(false);
    expect(statusText(a)).not.toBe(a.run("t('sidebar.sync.status.formatTooNew')"));
  });

  it('a failed GET (403) keeps the pause', async () => {
    const { world, pages: [a] } = await signedInPages(1);
    otherDeviceWrites(world, [L1, L2, L3], { formatVersion: 2 });
    await S.runSettled(world, a, '_runPullTask()');
    expect(debugOf(a).cloudFormatTooNew).toBe(true);
    otherDeviceWrites(world, [L1, L3]); // supported again, but this read never sees it
    world.cloud.failNext({ op: 'GET', kind: 'http', status: 403 });
    const recordBefore = storedRecord(world);

    const r = await S.runSettled(world, a, `_runPullTask({ mode: 'forced', trigger: 'manual-pull', manual: true })
      .then((v) => v, (e) => ({ threw: e && e.code }))`);

    expect(r).not.toMatchObject({ applied: true });
    expect(debugOf(a).cloudFormatTooNew).toBe(true);
    expect(storedRecord(world)).toEqual(recordBefore);
    expect(statusText(a)).toBe(a.run("t('sidebar.sync.status.formatTooNew')"));
  });

  // The precondition choose-local sends comes from a conflict recorded against an earlier, supported
  // document, so it cannot match a newer build's later write: the PATCH is rejected and the recovery
  // read pauses. Nothing is overwritten.
  it('choose-local right after a newer build\'s write, before the pause is set, leaves the cloud intact', async () => {
    const { world, pages: [a] } = await signedInPages(1);
    otherDeviceWrites(world, [L1, L2, L3]);
    await S.runSettled(world, a, editItem('l1', { name: 'Local' }));
    await world.clock.advance(S.DEBOUNCE_MS * 3);
    expect(conflictOf(a)).not.toBeNull();
    otherDeviceWrites(world, [{ ...L1, name: 'Newer' }], { formatVersion: 2 });
    expect(debugOf(a).cloudFormatTooNew).toBe(false);
    const req0 = world.cloud.requests.length;

    const r = await S.runSettled(world, a, "fbResolveSyncConflict('local')");

    expect(r).not.toMatchObject({ ok: true });
    expect(opsSince(world, req0)[0]).toBe('PATCH');
    expect(world.cloud.getDoc(S.UID).fields.format_version).toBe(2);
    expect(cloudNames(world)).toEqual(['Newer']);
    expect(debugOf(a).cloudFormatTooNew).toBe(true);
    expect(localNames(world)).toEqual(['Local', 'Two']);
  });

  it('shown queues no first pull while paused', async () => {
    const { world, pages: [a] } = await signedInPages(1);
    otherDeviceWrites(world, [L1, L2, L3], { formatVersion: 2 });
    await S.runSettled(world, a, '_runPullTask()');
    expect(debugOf(a).cloudFormatTooNew).toBe(true);
    // The memory baseline Unknown: the case in which 'shown' would otherwise queue a first pull.
    a.run("_cloudBaseline = { kind: 'unknown' }");
    const enqueued = [];
    a.run('globalThis.__realEnqueue = _enqueueSync');
    a.window.__noteEnqueue = (kind) => enqueued.push(kind);
    a.run('_enqueueSync = (task) => { __noteEnqueue(task.kind); return __realEnqueue(task); }');
    const req0 = world.cloud.requests.length;

    try {
      await S.runSettled(world, a, '_maybeFirstPullOnShown()');
    } finally {
      a.run('_enqueueSync = __realEnqueue');
    }

    expect(enqueued).toEqual([]);
    expect(opsSince(world, req0)).toEqual([]);
  });

  it('the pause lives in memory only: sign-out clears it, and the next sign-in judges the cloud again', async () => {
    const { world, pages: [a] } = await signedInPages(1);
    otherDeviceWrites(world, [L1, L2, L3], { formatVersion: 2 });
    await S.runSettled(world, a, '_runPullTask()');
    expect(debugOf(a).cloudFormatTooNew).toBe(true);
    expect(world.storage.dump()).not.toHaveProperty('_fb_cloud_format_too_new');

    await S.runSettled(world, a, 'fbSignOut()');
    expect(debugOf(a).cloudFormatTooNew).toBe(false);

    // The cloud is back at a version this build reads (e.g. written by 1.0.4): a sign-in lands it.
    otherDeviceWrites(world, [L1, L3]);
    await S.signInThroughForm(world, a, 'user@example.com');
    await world.clock.advance(S.DEBOUNCE_MS * 3);
    expect(debugOf(a).cloudFormatTooNew).toBe(false);
    expect(conflictOf(a)).toBeNull();
    expect(localNames(world)).toEqual(['One', 'Three']);
  });

  it('a reloaded page judges again: a newer cloud pauses it at its startup pull', async () => {
    const { world, pages: [a] } = await signedInPages(1);
    a.close();
    otherDeviceWrites(world, [L1, L2, L3], { formatVersion: 3 });
    const recordBefore = storedRecord(world);

    const b = await world.openPage();
    await world.clock.advance(S.DEBOUNCE_MS * 3);

    expect(debugOf(b).cloudFormatTooNew).toBe(true);
    expect(storedRecord(world)).toEqual(recordBefore);
    expect(statusText(b)).toBe(b.run("t('sidebar.sync.status.formatTooNew')"));
  });

  it('a manual pull that finds a supported version again lifts the pause', async () => {
    const { world, pages: [a] } = await signedInPages(1);
    otherDeviceWrites(world, [L1, L2, L3], { formatVersion: 2 });
    await S.runSettled(world, a, '_runPullTask()');
    expect(debugOf(a).cloudFormatTooNew).toBe(true);
    otherDeviceWrites(world, [L1, L3]);

    const r = await S.runSettled(world, a, "_runPullTask({ mode: 'forced', trigger: 'manual-pull', manual: true })");

    expect(r).toMatchObject({ applied: true });
    expect(debugOf(a).cloudFormatTooNew).toBe(false);
    expect(localNames(world)).toEqual(['One', 'Three']);
  });

  it('an unreadable format_version is not landed either (fail closed)', async () => {
    const { world, pages: [a] } = await signedInPages(1);
    otherDeviceWrites(world, [L1, L2, L3], { formatVersion: 'x' });
    const recordBefore = storedRecord(world);

    const r = await S.runSettled(world, a, "_runPullTask({ mode: 'forced', trigger: 'manual-pull', manual: true })");

    expect(r).toEqual({ applied: false, outcome: 'format-too-new' });
    expect(storedRecord(world)).toEqual(recordBefore);
  });
});

describe('synthesized-cid echo-back (A5-1, spec §17 row 27): end to end on the sync record', () => {
  it('normalized landing becomes a dirty descendant and uploads the canonical form once', async () => {
    const { world, pages: [a] } = await signedInPages(1);
    // A lossless reshape: the cloud item lacks size (normalizes to 1x1), and an out-of-range column count.
    const doc = world.cloud.setDoc(S.UID, S.docFields([{ id: 'l9', type: 'link', name: 'Nine', url: 'https://nine.example/' }], { columns: 99 }));
    const req0 = world.cloud.requests.length;

    const r = await S.runSettled(world, a, '_runPullTask()');
    expect(r).toMatchObject({ applied: true });
    const landed = storedRecord(world);
    const synced = storedSync(world);
    // Landed as a dirty descendant of a synthesized cloud cid.
    expect(synced.baseline).toEqual({ kind: 'known', raw: doc.updateTime });
    expect(synced.syncedCid).not.toBe(landed.cid);
    expect(landed.anc.slice(0, 2)).toEqual([landed.cid, synced.syncedCid]);

    await world.clock.advance(S.DEBOUNCE_MS * 3);

    // One PATCH of the canonical form, against the landed version; then clean.
    expect(opsSince(world, req0)).toEqual(['GET', 'PATCH']);
    const sent = JSON.parse(patchesSince(world, req0)[0].body).fields;
    expect(JSON.parse(sent.items.stringValue)).toEqual(landed.fields.items);
    expect(sent.grid_columns).toEqual({ integerValue: String(landed.fields.grid_columns) });
    expect(sent.format_version).toEqual({ integerValue: '1' });
    expect(patchesSince(world, req0)[0].url).toContain(`currentDocument.updateTime=${encodeURIComponent(doc.updateTime)}`);
    expect(storedSync(world).syncedCid).toBe(storedRecord(world).cid);
    expect(storedSync(world).baseline.raw).toBe(world.cloud.getDoc(S.UID).updateTime);

    // Nothing more: a later pull finds its own canonical form.
    const req1 = world.cloud.requests.length;
    await world.clock.advance(S.DEBOUNCE_MS * 3);
    expect(await S.runSettled(world, a, '_runPullTask()')).toMatchObject({ applied: true, outcome: 'unchanged' });
    expect(opsSince(world, req1)).toEqual(['GET']);
  });
});
