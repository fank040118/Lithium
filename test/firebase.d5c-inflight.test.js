import { describe, it, expect, afterEach, vi } from 'vitest';
import { seedStoreRecords } from './helpers/seedStoreRecords.js';
import * as S from './characterization/support.js';

// The adoption rule (another page's sync record is adopted only when there is no pending of this
// session, no hold and no quarantine, the baseline is valid and the record is the synced one or
// descends from it) judged on the upload's in-lock re-read right before its payload, and the
// persisted in-flight list lithium_sync.inflight = null | [{ uid, payloadHash, cidAtStart }] (at most
// three, appended before each PATCH, recognition only). Pages of one profile against the cloud double
// and the real broker, fake clock. Unit-level cases of the in-lock re-read run against the globals store
// double in test/firebase.d5c-i4.test.js.
vi.setConfig({ testTimeout: 30000 });

const FETCH_TIMEOUT_MS = 20000; // firebase.js FB_FETCH_TIMEOUT_MS
const L1 = { id: 'l1', type: 'link', name: 'One', url: 'https://one.example/', size: '1x1' };
const L2 = { id: 'l2', type: 'link', name: 'Two', url: 'https://two.example/', size: '1x1' };
const json = (page, code) => JSON.parse(page.run(`JSON.stringify(${code})`));
const editItem = (id, patch) => `runCommit(LithiumMutations.setItemFields(${JSON.stringify(id)}, ${JSON.stringify(patch)}))`;
const conflictOf = (page) => json(page, 'fbGetSyncConflict()');
const cloudNames = (world) => world.cloud.getDoc(S.UID).fields.items.map((i) => i.name);
const storedRecord = (world) => world.storage.dump().lithium_data;
const storedSync = (world) => world.storage.dump().lithium_sync;
const storedInflight = (world) => storedSync(world).inflight;
const opsSince = (world, n) => world.cloud.requests.slice(n).map((r) => r.op).filter((op) => op === 'GET' || op === 'PATCH');

afterEach(() => S.assertWorldsClean());

// refresh() reports a changed sync view, which the page adopts lock-free (_afterSyncEvent). The
// adoption-rule cases hold that adoption back so only the in-lock adoption can happen.
const REFRESH_DATA_ONLY = `(async () => {
  const real = _afterSyncEvent;
  _afterSyncEvent = async () => {};
  try { await LithiumStore.refresh(); } finally { _afterSyncEvent = real; }
})()`;

// Every page schedules an upload for dirty data, whoever wrote it, so page B would
// upload (and recognise) page A's edit on its own. The cross-page cases below hold B back until the
// step they test, so that the recognition happens there.
const HOLD_SCHEDULING = 'globalThis.__realSchedule = scheduleSyncToCloud; scheduleSyncToCloud = () => {};';
const RESUME_SCHEDULING = 'scheduleSyncToCloud = __realSchedule;';

async function signedInPages(n, { items = [L1, L2] } = {}) {
  const world = S.newWorld();
  const doc = world.cloud.setDoc(S.UID, S.docFields(items));
  world.storage.seed({
    ...S.signedInSeed({ items, baselineTime: doc.updateTime }),
    ...seedStoreRecords(S.docFields(items), { syncedCid: true, baseline: doc.updateTime, baseUid: S.UID }),
  });
  const pages = [];
  for (let i = 0; i < n; i += 1) pages.push(await world.openPage());
  await world.clock.advance(S.DEBOUNCE_MS * 3);
  return { world, pages };
}

// The page's edit is uploaded by its debounce; that PATCH is applied by the cloud but its response
// never arrives, so the page's request times out: an upload of unknown outcome that DID land.
async function editTimingOut(world, page, id, name, { apply = true } = {}) {
  world.cloud.hangNext('PATCH', { apply });
  await S.runSettled(world, page, editItem(id, { name }));
  await world.clock.advance(S.DEBOUNCE_MS + FETCH_TIMEOUT_MS + 1000);
}

// Holds every PATCH (whichever page sends it) until released by index; released ones reach the
// cloud double in the order released. restore() lets later PATCHes through directly.
function holdPatches(world) {
  const orig = world.cloud.fetch;
  const held = [];
  world.cloud.fetch = (url, options = {}) => {
    if (String(options.method || 'GET').toUpperCase() !== 'PATCH') return orig(url, options);
    let release;
    const gate = new Promise((r) => { release = r; });
    held.push({ release });
    return gate.then(() => orig(url, options));
  };
  return { held, restore: () => { world.cloud.fetch = orig; } };
}

describe('the persisted in-flight list: recognition across a rejection', () => {
  it('a PATCH that timed out and landed is recognised after the next PATCH is rejected', async () => {
    const { world, pages: [a] } = await signedInPages(1);
    await editTimingOut(world, a, 'l1', 'FromA');
    expect(cloudNames(world)).toEqual(['FromA', 'Two']);
    expect(storedInflight(world)).toHaveLength(1);
    const req0 = world.cloud.requests.length;

    await S.runSettled(world, a, editItem('l2', { name: 'FromA2' }));
    await world.clock.advance(S.DEBOUNCE_MS * 4);

    // P2 (precondition T0) rejected, the recovery GET finds P1's payload: our own write, adopted.
    expect(opsSince(world, req0)).toEqual(['PATCH', 'GET', 'PATCH']);
    expect(conflictOf(a)).toBeNull();
    expect(cloudNames(world)).toEqual(['FromA', 'FromA2']);
    expect(storedInflight(world)).toBeNull();
    expect(storedSync(world).syncedCid).toBe(storedRecord(world).cid);
  });

  it('a PATCH that timed out and landed is recognised after the next PATCH is rejected, on another page', async () => {
    const { world, pages: [a, b] } = await signedInPages(2);
    b.run(HOLD_SCHEDULING);
    await editTimingOut(world, a, 'l1', 'FromA');
    expect(storedInflight(world)).toHaveLength(1);
    a.close();
    b.run(RESUME_SCHEDULING);
    const req0 = world.cloud.requests.length;

    await S.runSettled(world, b, editItem('l2', { name: 'FromB' }));
    await world.clock.advance(S.DEBOUNCE_MS * 4);

    expect(opsSince(world, req0)).toEqual(['PATCH', 'GET', 'PATCH']);
    expect(conflictOf(b)).toBeNull();
    expect(cloudNames(world)).toEqual(['FromA', 'FromB']);
    expect(storedInflight(world)).toBeNull();
    expect(storedSync(world).syncedCid).toBe(storedRecord(world).cid);
  });

  it('in-flight snapshot written by page A is matched by page B\'s pull', async () => {
    const { world, pages: [a, b] } = await signedInPages(2);
    b.run(HOLD_SCHEDULING);
    await editTimingOut(world, a, 'l1', 'FromA');
    a.close();
    const landedCid = storedRecord(world).cid;

    const r = await S.runSettled(world, b, '_runPullTask()');

    expect(r).toMatchObject({ applied: true, outcome: 'adopted' });
    expect(conflictOf(b)).toBeNull();
    expect(storedSync(world)).toMatchObject({ syncedCid: landedCid, inflight: null });
    expect(storedSync(world).baseline.raw).toBe(world.cloud.getDoc(S.UID).updateTime);
  });

  it('an aborted PATCH that lands after the next PATCH is sent is still recognised', async () => {
    const { world, pages: [a] } = await signedInPages(1);
    const gate = holdPatches(world);
    await S.runSettled(world, a, editItem('l1', { name: 'First' }));
    await world.clock.advance(S.DEBOUNCE_MS + FETCH_TIMEOUT_MS + 1000); // P1 aborted by the page
    await S.runSettled(world, a, editItem('l2', { name: 'Second' }));
    await world.clock.advance(S.DEBOUNCE_MS + 500); // P2 sent, held
    expect(gate.held).toHaveLength(2);
    expect(storedInflight(world)).toHaveLength(2);
    // P1 lands late, then P2 reaches the cloud and fails its precondition.
    gate.restore();
    gate.held[0].release();
    await world.clock.advance(10);
    expect(cloudNames(world)).toEqual(['First', 'Two']);
    gate.held[1].release();
    await world.clock.advance(S.DEBOUNCE_MS * 4);

    expect(conflictOf(a)).toBeNull();
    expect(cloudNames(world)).toEqual(['First', 'Second']);
    expect(storedInflight(world)).toBeNull();
    expect(storedSync(world).syncedCid).toBe(storedRecord(world).cid);
  });

  it('two uploads of unknown outcome: the earlier one landing is still recognised', async () => {
    const { world, pages: [a] } = await signedInPages(1);
    await editTimingOut(world, a, 'l1', 'First'); // landed
    await editTimingOut(world, a, 'l2', 'Second', { apply: false }); // rejected-by-nobody, not landed
    expect(storedInflight(world)).toHaveLength(2);
    const req0 = world.cloud.requests.length;

    await S.runSettled(world, a, editItem('l2', { name: 'Third' }));
    await world.clock.advance(S.DEBOUNCE_MS * 4);

    expect(opsSince(world, req0)).toEqual(['PATCH', 'GET', 'PATCH']);
    expect(conflictOf(a)).toBeNull();
    expect(cloudNames(world)).toEqual(['First', 'Third']);
  });
});

describe('the in-flight list never blocks an upload', () => {
  it('an unresolved inflight adds no GET', async () => {
    const { world, pages: [a] } = await signedInPages(1);
    await editTimingOut(world, a, 'l1', 'Lost', { apply: false });
    expect(storedInflight(world)).toHaveLength(1);
    const req0 = world.cloud.requests.length;

    await S.runSettled(world, a, editItem('l2', { name: 'Next' }));
    await world.clock.advance(S.DEBOUNCE_MS * 4);

    expect(opsSince(world, req0)).toEqual(['PATCH']);
    expect(cloudNames(world)).toEqual(['Lost', 'Next']);
    expect(storedInflight(world)).toBeNull();
  });

  it('an unresolved import inflight over an Absent cloud does not stop the next import', async () => {
    const world = S.newWorld();
    world.storage.seed({
      ...S.signedInSeed({ items: [L1, L2], baselineTime: S.STALE_UPDATE_TIME }),
      ...seedStoreRecords(S.docFields([L1, L2]), { dirty: true, baseline: 'absent', baseUid: S.UID }),
    });
    world.cloud.hangNext('PATCH', { apply: false });
    const a = await world.openPage();
    await world.clock.advance(S.DEBOUNCE_MS + FETCH_TIMEOUT_MS + 1000);
    expect(world.cloud.getDoc(S.UID)).toBeNull();
    expect(storedInflight(world)).toHaveLength(1);
    const req0 = world.cloud.requests.length;

    await S.runSettled(world, a, editItem('l1', { name: 'Imported' }));
    await world.clock.advance(S.DEBOUNCE_MS * 4);

    expect(opsSince(world, req0)).toEqual(['PATCH']);
    expect(cloudNames(world)).toEqual(['Imported', 'Two']);
    expect(storedInflight(world)).toBeNull();
    expect(conflictOf(a)).toBeNull();
  });

  it('a manual upload over an unresolved, unlanded inflight PATCHes instead of raising a conflict', async () => {
    const { world, pages: [a] } = await signedInPages(1);
    await editTimingOut(world, a, 'l1', 'Lost', { apply: false });
    const req0 = world.cloud.requests.length;

    const r = await S.runSettled(world, a, 'syncToCloud({ force: true })');

    expect(r).toMatchObject({ ok: true, skipped: false });
    expect(opsSince(world, req0)).toEqual(['PATCH']);
    expect(conflictOf(a)).toBeNull();
    expect(cloudNames(world)).toEqual(['Lost', 'Two']);
  });

  it('an explicit rejection keeps the list', async () => {
    const { world, pages: [a] } = await signedInPages(1);
    await editTimingOut(world, a, 'l1', 'Lost', { apply: false });
    world.cloud.failNext({ op: 'PATCH', kind: 'http', status: 500 });
    await S.runSettled(world, a, editItem('l2', { name: 'Next' }));
    await world.clock.advance(S.DEBOUNCE_MS + 500);

    const list = storedInflight(world);
    expect(list).toHaveLength(2);
    expect(list.every((e) => e.uid === S.UID)).toBe(true);
    expect(list[1].cidAtStart).toBe(storedRecord(world).cid);
  });

  it('the list keeps at most three entries of this uid', async () => {
    const world = S.newWorld();
    const doc = world.cloud.setDoc(S.UID, S.docFields([L1, L2]));
    const foreign = { uid: 'other-uid', payloadHash: 'h-other', cidAtStart: 'c-other' };
    world.storage.seed({
      ...S.signedInSeed({ items: [L1, L2], baselineTime: doc.updateTime }),
      ...seedStoreRecords(S.docFields([L1, L2]), {
        syncedCid: true, baseline: doc.updateTime, baseUid: S.UID, sync: { inflight: [foreign] },
      }),
    });
    const a = await world.openPage();
    await world.clock.advance(S.DEBOUNCE_MS * 3);
    // Only the edits' own uploads, one per edit: the backoff retry after a timed-out upload (tested
    // in firebase.upload-retry.test.js) would send an extra, unhung PATCH that lands.
    a.run('_armUploadRetry = () => {}');
    const cids = [];
    for (const name of ['N1', 'N2', 'N3', 'N4']) {
      await editTimingOut(world, a, 'l1', name, { apply: false });
      cids.push(storedRecord(world).cid);
    }

    const list = storedInflight(world);
    expect(list.map((e) => e.cidAtStart)).toEqual(cids.slice(1));
    expect(list.every((e) => e.uid === S.UID)).toBe(true);
  });
});

describe('the adoption rule on the in-lock re-read', () => {
  // B misses A's sync events and its lock-free adoption is held back, so only the
  // in-lock adoption can take A's upload baseline.
  it('page B adopts page A\'s upload baseline through the adoption rule instead of a recovery pull', async () => {
    const { world, pages: [a, b] } = await signedInPages(2);
    world.storage.dropEvents(b.id, 1000);
    await S.runSettled(world, a, editItem('l1', { name: 'FromA' }));
    await world.clock.advance(S.DEBOUNCE_MS * 3);
    world.storage.dropEvents(b.id, 0);
    await S.runSettled(world, b, REFRESH_DATA_ONLY);
    expect(json(b, '_getCloudBaseline().baseline.raw')).not.toBe(world.cloud.getDoc(S.UID).updateTime);
    const req0 = world.cloud.requests.length;

    await S.runSettled(world, b, editItem('l2', { name: 'FromB' }));
    await world.clock.advance(S.DEBOUNCE_MS * 3);

    expect(opsSince(world, req0)).toEqual(['PATCH']);
    expect(conflictOf(b)).toBeNull();
    expect(cloudNames(world)).toEqual(['FromA', 'FromB']);
    expect(json(b, '_getCloudBaseline().baseline.raw')).toBe(world.cloud.getDoc(S.UID).updateTime);
    expect(storedSync(world).syncedCid).toBe(storedRecord(world).cid);
  });
});

describe('clear points of the persisted list', () => {
  it('a landing clears the persisted inflight, so a later identical cloud is compared instead of matched', async () => {
    const { world, pages: [a] } = await signedInPages(1);
    await editTimingOut(world, a, 'l1', 'Mine', { apply: false });
    expect(storedInflight(world)).toHaveLength(1);
    const sent = world.cloud.requests.filter((r) => r.op === 'PATCH').at(-1);
    // Another device writes X; the page (clean? no: dirty with Mine) lands it after the user's choice.
    world.cloud.setDoc(S.UID, S.docFields([{ ...L1, name: 'Other' }, L2]));
    await S.runSettled(world, a, '_runPullTask()');
    expect(conflictOf(a)).not.toBeNull();
    await S.runSettled(world, a, 'fbResolveSyncConflict("cloud")');
    expect(storedInflight(world)).toBeNull();
    // The cloud is then changed back to exactly the old payload: compared, not adopted as ours.
    const payload = JSON.parse(sent.body).fields;
    const decoded = Object.fromEntries(Object.entries(payload)
      .filter(([k]) => k !== 'updated_at' && k !== 'format_version')
      .map(([k, v]) => [k, json(a, `_fromFV(${JSON.stringify(v)})`)]));
    world.cloud.setDoc(S.UID, decoded);
    await S.runSettled(world, a, editItem('l2', { name: 'Edited' }));
    const r = await S.runSettled(world, a, '_runPullTask()');
    expect(r.outcome).toBe('conflict');
  });

  // The landing-after defence on the real store's ancestry (nextAnc), not the globals
  // double. The entry is put back after the landing cleared it ("left in storage"): its cidAtStart
  // is still on the chain, but the synced cid sits after it, so it never hits.
  it('an entry older than the last landing never hits, though its cid is still on the real chain', async () => {
    const { world, pages: [a] } = await signedInPages(1);
    await editTimingOut(world, a, 'l1', 'Mine', { apply: false });
    const [stale] = storedInflight(world);
    const sent = world.cloud.requests.filter((r) => r.op === 'PATCH').at(-1);
    world.cloud.setDoc(S.UID, S.docFields([{ ...L1, name: 'Other' }, L2]));
    await S.runSettled(world, a, '_runPullTask()');
    await S.runSettled(world, a, 'fbResolveSyncConflict("cloud")');
    expect(storedInflight(world)).toBeNull();
    await S.runSettled(world, a, editItem('l2', { name: 'Edited' }));
    world.storage.seed({ lithium_sync: { ...storedSync(world), inflight: [stale] } });
    const { anc } = storedRecord(world);
    const syncedAt = anc.indexOf(storedSync(world).syncedCid);
    expect(syncedAt).toBeGreaterThanOrEqual(0);
    expect(anc.indexOf(stale.cidAtStart)).toBeGreaterThan(syncedAt);
    // The cloud goes back to exactly the old payload.
    const decoded = Object.fromEntries(Object.entries(JSON.parse(sent.body).fields)
      .filter(([k]) => k !== 'updated_at' && k !== 'format_version')
      .map(([k, v]) => [k, json(a, `_fromFV(${JSON.stringify(v)})`)]));
    world.cloud.setDoc(S.UID, decoded);

    const r = await S.runSettled(world, a, '_runPullTask()');

    expect(r.outcome).toBe('conflict');
    expect(storedInflight(world)).toEqual([stale]);
  });

  it('start-blank clears inflight', async () => {
    const { world, pages: [a] } = await signedInPages(1);
    await editTimingOut(world, a, 'l1', 'Mine', { apply: false });
    expect(storedInflight(world)).toHaveLength(1);
    // resetToDefaults writes the full view, inflight null (store-cloud-writes.js resetLocked).
    const r = await S.runSettled(world, a, `(async () => {
      const read = await LithiumStore.readSyncView();
      return LithiumStore.withSyncLock((syncGrant) => LithiumStore.resetToDefaults({
        expectedCid: LithiumStore.snapshot().cid, expectedView: read.view, sessionId: _sessionId, uid: _uid,
        baseline: read.view.baseline, syncGrant,
      }));
    })()`);
    expect(r.value).toMatchObject({ status: 'ok' });
    expect(storedInflight(world)).toBeNull();
  });
});
