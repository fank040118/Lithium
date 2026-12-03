import { describe, it, expect, afterEach, vi } from 'vitest';
import { seedStoreRecords } from './helpers/seedStoreRecords.js';
import * as S from './characterization/support.js';

// Rulings R-DC1 / R-DC2 (bug "drag in A, then drag in B -> 本地与云端数据不一致"): two signed-in
// newtab pages of one profile against the cloud double and the real broker, fake clock.
//  - R-DC1: an upload whose page holds a stale in-memory baseline (another page of this profile
//    uploaded since) fast-forwards when the cloud is exactly the stored synced version and the local
//    record descends from it, instead of comparing contents and raising a false conflict. A real
//    third-device change and the explicit compares (manual pull / upload, choose-cloud) still compare.
//  - R-DC2: a pending conflict whose local data another page has since uploaded (stored syncedCid ===
//    this page's record cid, same account) is dropped and its dialog closed.
vi.setConfig({ testTimeout: 30000 });

const L1 = { id: 'l1', type: 'link', name: 'One', url: 'https://one.example/', size: '1x1' };
const L2 = { id: 'l2', type: 'link', name: 'Two', url: 'https://two.example/', size: '1x1' };
const json = (page, code) => JSON.parse(page.run(`JSON.stringify(${code})`));
const editItem = (id, patch) => `runCommit(LithiumMutations.setItemFields(${JSON.stringify(id)}, ${JSON.stringify(patch)}))`;
const conflictOf = (page) => json(page, 'fbGetSyncConflict()');
const memBaseline = (page) => json(page, '_getCloudBaseline().baseline.raw');
const cloudNames = (world) => world.cloud.getDoc(S.UID).fields.items.map((i) => i.name);
const storedRecord = (world) => world.storage.dump().lithium_data;
const storedSync = (world) => world.storage.dump().lithium_sync_transit;
const opsSince = (world, n) => world.cloud.requests.slice(n).map((r) => r.op);
const dialogOpen = (page) => !page.document.getElementById('sync-conflict-overlay').classList.contains('hidden');
const hintShown = (page) => !page.document.getElementById('sync-conflict-hint').classList.contains('hidden');

afterEach(() => S.assertWorldsClean());

async function signedInPages(n) {
  const world = S.newWorld();
  const doc = world.cloud.setDoc(S.UID, S.docFields([L1, L2]));
  world.storage.seed({
    ...S.signedInSeed({ items: [L1, L2], baselineTime: doc.updateTime }),
    ...seedStoreRecords(S.docFields([L1, L2]), { syncedCid: true }),
  });
  const pages = [];
  for (let i = 0; i < n; i += 1) pages.push(await world.openPage());
  await world.clock.advance(S.DEBOUNCE_MS * 3);
  return { world, pages };
}

// Holds the next PATCH (whichever page sends it) until release(): the request is only processed by
// the cloud then, so another page's upload can land in between.
function gateNextPatch(world) {
  const orig = world.cloud.fetch;
  let release;
  const gate = new Promise((r) => { release = r; });
  const state = { held: false, release: () => release() };
  world.cloud.fetch = (url, options = {}) => {
    if (String(options.method || 'GET').toUpperCase() === 'PATCH' && !state.held) {
      state.held = true;
      world.cloud.fetch = orig;
      return gate.then(() => orig(url, options));
    }
    return orig(url, options);
  };
  return state;
}

async function advanceUntil(world, cond, { stepMs = 10, maxMs = 20000 } = {}) {
  for (let waited = 0; !cond() && waited < maxMs; waited += stepMs) await world.clock.advance(stepMs);
  if (!cond()) throw new Error('advanceUntil: condition not reached');
}

describe('R-DC1: cross-page descendant fast-forward', () => {
  // The user's report: an earlier round ended with B uploading, so A's in-memory baseline is stale;
  // then A drags, B drags shortly after, A's debounced upload runs first.
  it.each([300, 1000, 1500, 2500])('B uploaded last, A edits, B edits %i ms later: no conflict, both edits uploaded', async (gap) => {
    const { world, pages: [a, b] } = await signedInPages(2);
    await S.runSettled(world, b, editItem('l2', { name: 'Earlier' }));
    await world.clock.advance(S.DEBOUNCE_MS * 3);
    const req0 = world.cloud.requests.length;

    await S.runSettled(world, a, editItem('l1', { name: 'FromA' }));
    await world.clock.advance(gap);
    await S.runSettled(world, b, editItem('l2', { name: 'FromB' }));
    await world.clock.advance(S.DEBOUNCE_MS * 4);

    expect(conflictOf(a)).toBeNull();
    expect(conflictOf(b)).toBeNull();
    expect(cloudNames(world)).toEqual(['FromA', 'FromB']);
    expect(storedSync(world).syncedCid).toBe(storedRecord(world).cid);
    const ops = opsSince(world, req0);
    // At most one GET (A's recovery pull) and one PATCH per edit; nothing rejected.
    expect(ops.filter((o) => o === 'GET').length).toBeLessThanOrEqual(1);
    expect(ops.filter((o) => o === 'PATCH').length).toBeGreaterThanOrEqual(1);
    expect(ops.filter((o) => o === 'PATCH').length).toBeLessThanOrEqual(2);
    expect(memBaseline(a)).toBe(world.cloud.getDoc(S.UID).updateTime);
    expect(memBaseline(b)).toBe(world.cloud.getDoc(S.UID).updateTime);
  });

  it.each([2000, 3000, 5000])('A uploads, B edits %i ms later: no conflict, B\'s edit uploaded', async (gap) => {
    const { world, pages: [a, b] } = await signedInPages(2);
    await S.runSettled(world, a, editItem('l1', { name: 'FromA' }));
    await world.clock.advance(S.DEBOUNCE_MS * 3); // A's upload done
    await world.clock.advance(gap);
    await S.runSettled(world, b, editItem('l2', { name: 'FromB' }));
    await world.clock.advance(S.DEBOUNCE_MS * 4);

    expect(conflictOf(a)).toBeNull();
    expect(conflictOf(b)).toBeNull();
    expect(cloudNames(world)).toEqual(['FromA', 'FromB']);
    expect(storedSync(world).syncedCid).toBe(storedRecord(world).cid);
  });

  it('stale in-memory baseline (sync events missed): the recovery pull fast-forwards and the PATCH succeeds', async () => {
    const { world, pages: [a, b] } = await signedInPages(2);
    // A misses B's storage events, so its memory keeps the old baseline and synced cid.
    world.storage.dropEvents(a.id, 1000);
    await S.runSettled(world, b, editItem('l2', { name: 'FromB' }));
    await world.clock.advance(S.DEBOUNCE_MS * 3);
    world.storage.dropEvents(a.id, 0);
    const t1 = world.cloud.getDoc(S.UID).updateTime;
    expect(memBaseline(a)).not.toBe(t1);
    const req0 = world.cloud.requests.length;

    await S.runSettled(world, a, 'LithiumStore.refresh()');
    await S.runSettled(world, a, editItem('l1', { name: 'FromA' }));
    await world.clock.advance(S.DEBOUNCE_MS * 3);

    expect(conflictOf(a)).toBeNull();
    expect(opsSince(world, req0)).toEqual(['GET', 'PATCH']);
    expect(cloudNames(world)).toEqual(['FromA', 'FromB']);
    expect(storedSync(world).syncedCid).toBe(storedRecord(world).cid);
  });

  it('400 FAILED_PRECONDITION after another page uploaded mid-flight: fast-forwards, the re-PATCH succeeds', async () => {
    const { world, pages: [a, b] } = await signedInPages(2);
    const req0 = world.cloud.requests.length;
    const gate = gateNextPatch(world);

    await S.runSettled(world, a, editItem('l1', { name: 'FromA' }));
    await advanceUntil(world, () => gate.held); // A's PATCH (precondition T0) is held
    // B edits on top and uploads (its baseline is current): cloud and stored view move to B's record.
    await S.runSettled(world, b, editItem('l2', { name: 'FromB' }));
    await world.clock.advance(S.DEBOUNCE_MS * 3);
    expect(cloudNames(world)).toEqual(['FromA', 'FromB']);
    // A edits again: its record is a dirty descendant of B's uploaded one.
    await S.runSettled(world, a, editItem('l1', { name: 'FromA2' }));
    gate.release();
    await world.clock.advance(S.DEBOUNCE_MS * 4);

    expect(conflictOf(a)).toBeNull();
    expect(conflictOf(b)).toBeNull();
    expect(cloudNames(world)).toEqual(['FromA2', 'FromB']);
    expect(storedSync(world).syncedCid).toBe(storedRecord(world).cid);
    const patches = world.cloud.requests.slice(req0).filter((r) => r.op === 'PATCH');
    expect(patches.length).toBe(3); // A's rejected one, B's, A's retry
  });

  it('a third device changed the cloud (GET time != stored baseline): still a conflict', async () => {
    const { world, pages: [a, b] } = await signedInPages(2);
    // A's memory goes stale (B uploads), then a third device writes.
    await S.runSettled(world, b, editItem('l2', { name: 'Earlier' }));
    await world.clock.advance(S.DEBOUNCE_MS * 3);
    world.storage.dropEvents(a.id, 0);
    world.cloud.setDoc(S.UID, S.docFields([{ ...L1, name: 'Remote' }, { ...L2, name: 'Earlier' }]));

    await S.runSettled(world, a, editItem('l1', { name: 'FromA' }));
    await world.clock.advance(S.DEBOUNCE_MS * 3);

    expect(conflictOf(a)).not.toBeNull();
    expect(cloudNames(world)).toEqual(['Remote', 'Earlier']);
  });

  it('a third device changed the cloud while memory is current: the 400 path still compares', async () => {
    const { world, pages: [a] } = await signedInPages(2);
    world.cloud.setDoc(S.UID, S.docFields([{ ...L1, name: 'Remote' }, L2]));
    await S.runSettled(world, a, editItem('l1', { name: 'FromA' }));
    await world.clock.advance(S.DEBOUNCE_MS * 3);
    expect(conflictOf(a)).toMatchObject({ trigger: 'upload-precondition' });
    expect(cloudNames(world)).toEqual(['Remote', 'Two']);
  });

  // A dirty descendant of the stored synced version, cloud == that version, stale memory: eligible for
  // the fast-forward, but these paths are explicit compares.
  async function eligibleState() {
    const { world, pages: [a, b] } = await signedInPages(2);
    world.storage.dropEvents(a.id, 1000);
    await S.runSettled(world, b, editItem('l2', { name: 'FromB' }));
    await world.clock.advance(S.DEBOUNCE_MS * 3);
    world.storage.dropEvents(a.id, 0);
    await S.runSettled(world, a, 'LithiumStore.refresh()');
    // The explicit action below runs before A's own debounced upload of this edit would.
    await S.runSettled(world, a, editItem('l1', { name: 'FromA' }));
    expect(memBaseline(a)).not.toBe(world.cloud.getDoc(S.UID).updateTime);
    return { world, a, b };
  }

  it('manual pull still compares (conflict)', async () => {
    const { world, a } = await eligibleState();
    await S.runSettled(world, a, "syncFromCloud({ mode: 'forced', trigger: 'manual-pull' })");
    expect(conflictOf(a)).toMatchObject({ trigger: 'manual-pull' });
    expect(cloudNames(world)).toEqual(['One', 'FromB']);
  });

  it('manual upload still compares (conflict)', async () => {
    const { world, a } = await eligibleState();
    await S.runSettled(world, a, 'syncToCloud({ force: true })');
    expect(conflictOf(a)).not.toBeNull();
    expect(cloudNames(world)).toEqual(['One', 'FromB']);
  });

  it('choose-cloud still lands the cloud side', async () => {
    const { world, a } = await eligibleState();
    await S.runSettled(world, a, "syncFromCloud({ mode: 'forced', trigger: 'manual-pull' })");
    expect(conflictOf(a)).not.toBeNull();
    await S.runSettled(world, a, "fbResolveSyncConflict('cloud')");
    expect(conflictOf(a)).toBeNull();
    expect(storedRecord(world).fields.items.map((i) => i.name)).toEqual(['One', 'FromB']);
  });
});

describe('R-DC2: a stale pending conflict is dropped', () => {
  // A third device moved the cloud; A's upload and B's manual upload both end in a conflict.
  async function bothInConflict() {
    const { world, pages: [a, b] } = await signedInPages(2);
    world.cloud.setDoc(S.UID, S.docFields([L1, { ...L2, name: 'Remote' }]));
    await S.runSettled(world, a, editItem('l1', { name: 'FromA' }));
    await world.clock.advance(S.DEBOUNCE_MS * 3);
    expect(conflictOf(a)).not.toBeNull();
    expect(dialogOpen(a)).toBe(true);
    expect(hintShown(a)).toBe(true);
    await S.runSettled(world, b, 'syncToCloud({ force: true })');
    expect(conflictOf(b)).not.toBeNull();
    return { world, a, b };
  }

  it('B chooses local (uploads the same record): A\'s pending conflict is cleared and its dialog closed', async () => {
    const { world, a, b } = await bothInConflict();
    await S.runSettled(world, b, "fbResolveSyncConflict('local')");
    await world.clock.advance(S.DEBOUNCE_MS);

    expect(conflictOf(b)).toBeNull();
    expect(cloudNames(world)).toEqual(['FromA', 'Two']);
    expect(conflictOf(a)).toBeNull();
    expect(dialogOpen(a)).toBe(false);
    expect(hintShown(a)).toBe(false);
    expect(memBaseline(a)).toBe(world.cloud.getDoc(S.UID).updateTime);
    // Auto-sync resumes on A: its next edit uploads without a conflict.
    await S.runSettled(world, a, editItem('l2', { name: 'Later' }));
    await world.clock.advance(S.DEBOUNCE_MS * 3);
    expect(conflictOf(a)).toBeNull();
    expect(cloudNames(world)).toEqual(['FromA', 'Later']);
  });

  it('B uploads a record A has moved past: A\'s conflict stays', async () => {
    const { world, a, b } = await bothInConflict();
    const gate = gateNextPatch(world);
    const resolving = Promise.resolve(b.run("fbResolveSyncConflict('local')"));
    await advanceUntil(world, () => gate.held); // B's payload is taken
    await S.runSettled(world, a, editItem('l1', { name: 'FromA2' }));
    gate.release();
    let done = false;
    resolving.then(() => { done = true; });
    await advanceUntil(world, () => done);
    // Short of B's follow-up upload of A's newer record (its debounce), which would make it current.
    await world.clock.advance(300);

    expect(storedSync(world).syncedCid).not.toBe(storedRecord(world).cid);
    expect(conflictOf(a)).not.toBeNull();
    expect(dialogOpen(a)).toBe(true);
  });

  it('an account-switch conflict stays', async () => {
    const world = S.newWorld();
    world.cloud.setDoc(S.UID, S.docFields([{ ...L1, name: 'Remote' }, L2]));
    world.storage.seed({
      ...S.signedInSeed({ items: [L1, L2], baselineTime: S.STALE_UPDATE_TIME, baselineUid: 'other-uid' }),
      ...seedStoreRecords(S.docFields([L1, L2]), { dirty: true }),
    });
    const a = await world.openPage();
    const b = await world.openPage();
    await world.clock.advance(S.DEBOUNCE_MS * 3);
    expect(conflictOf(a)).toMatchObject({ isAccountSwitch: true });

    const t = world.cloud.getDoc(S.UID).updateTime;
    await S.runSettled(world, b, `LithiumStore.updateSync((view) => ({ ...view, baseline: { kind: 'known', raw: ${JSON.stringify(t)} }, baseUid: ${JSON.stringify(S.UID)}, syncedCid: LithiumStore.snapshot().cid }))`);
    await world.clock.advance(S.DEBOUNCE_MS);

    expect(conflictOf(a)).toMatchObject({ isAccountSwitch: true });
  });
});
