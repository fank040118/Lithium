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
//    this page's record cid, same account, baseline at or after the conflict's cloud version; e.g.
//    another page chose local or cloud) is dropped and its dialog closed.
vi.setConfig({ testTimeout: 30000 });

const L1 = { id: 'l1', type: 'link', name: 'One', url: 'https://one.example/', size: '1x1' };
const L2 = { id: 'l2', type: 'link', name: 'Two', url: 'https://two.example/', size: '1x1' };
const json = (page, code) => JSON.parse(page.run(`JSON.stringify(${code})`));
const editItem = (id, patch) => `runCommit(LithiumMutations.setItemFields(${JSON.stringify(id)}, ${JSON.stringify(patch)}))`;
const conflictOf = (page) => json(page, 'fbGetSyncConflict()');
const memBaseline = (page) => json(page, '_getCloudBaseline().baseline.raw');
const cloudNames = (world) => world.cloud.getDoc(S.UID).fields.items.map((i) => i.name);
const storedRecord = (world) => world.storage.dump().lithium_data;
const storedSync = (world) => world.storage.dump().lithium_sync;
const opsSince = (world, n) => world.cloud.requests.slice(n).map((r) => r.op);
const dialogOpen = (page) => !page.document.getElementById('sync-conflict-overlay').classList.contains('hidden');
const hintShown = (page) => !page.document.getElementById('sync-conflict-hint').classList.contains('hidden');

afterEach(() => S.assertWorldsClean());

// Stage 3b A1-5: refresh() also reports a changed sync view ({ type: 'sync', source: 'refresh' }),
// which the page adopts. The tests of a stale in-memory baseline hold that adoption back for the
// refresh, so the page takes in the other page's data record but its memory stays stale.
const REFRESH_DATA_ONLY = `(async () => {
  const real = _afterSyncEvent;
  _afterSyncEvent = async () => {};
  try { await LithiumStore.refresh(); } finally { _afterSyncEvent = real; }
})()`;

async function signedInPages(n) {
  const world = S.newWorld();
  const doc = world.cloud.setDoc(S.UID, S.docFields([L1, L2]));
  world.storage.seed({
    ...S.signedInSeed({ items: [L1, L2], baselineTime: doc.updateTime }),
    ...seedStoreRecords(S.docFields([L1, L2]), { syncedCid: true, baseline: doc.updateTime, baseUid: S.UID }),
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

// Real Firestore omits `fields` for a document without any; the cloud double sends `fields: {}`.
// While armed, a GET of a field-less document is answered without the key (spec §7.3 'empty').
function omitEmptyFields(world) {
  const orig = world.cloud.fetch;
  world.cloud.fetch = (url, options = {}) => {
    const p = orig(url, options);
    if (String(options.method || 'GET').toUpperCase() !== 'GET') return p;
    return Promise.resolve(p).then(async (res) => {
      if (res.status !== 200) return res;
      const body = await res.clone().json();
      if (!body.fields || Object.keys(body.fields).length > 0) return res;
      delete body.fields;
      return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
    });
  };
  return () => { world.cloud.fetch = orig; };
}

// Page `b` writes a sync view of this account over the stored one, under the sync lock: the baseline
// `raw` and, unless given, the synced cid moved onto the stored record.
async function writeView(world, b, { raw, syncedCid }) {
  const cid = syncedCid === undefined ? 'LithiumStore.snapshot().cid' : JSON.stringify(syncedCid);
  await S.runSettled(world, b, `LithiumStore.withSyncLock((syncGrant) => LithiumStore.updateSync((view) => ({ ...view, baseline: { kind: 'known', raw: ${JSON.stringify(raw)} }, baseUid: ${JSON.stringify(S.UID)}, syncedCid: ${cid} }), { sessionId: LithiumStore.readAuth().sessionId, syncGrant })).then((out) => out.value)`);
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

  // Stage 3b A3-1: the §8 re-read no longer sends a stale memory to a recovery pull; the upload's I4
  // read adopts the stored view by D5c and PATCHes against it, with no GET.
  it('stale in-memory baseline (sync events missed): D5c adopts the stored view and the PATCH succeeds', async () => {
    const { world, pages: [a, b] } = await signedInPages(2);
    // A misses B's storage events, so its memory keeps the old baseline and synced cid.
    world.storage.dropEvents(a.id, 1000);
    await S.runSettled(world, b, editItem('l2', { name: 'FromB' }));
    await world.clock.advance(S.DEBOUNCE_MS * 3);
    world.storage.dropEvents(a.id, 0);
    const t1 = world.cloud.getDoc(S.UID).updateTime;
    expect(memBaseline(a)).not.toBe(t1);
    const req0 = world.cloud.requests.length;

    await S.runSettled(world, a, REFRESH_DATA_ONLY);
    await S.runSettled(world, a, editItem('l1', { name: 'FromA' }));
    await world.clock.advance(S.DEBOUNCE_MS * 3);

    expect(conflictOf(a)).toBeNull();
    expect(opsSince(world, req0)).toEqual(['PATCH']);
    expect(cloudNames(world)).toEqual(['FromA', 'FromB']);
    expect(storedSync(world).syncedCid).toBe(storedRecord(world).cid);
  });

  // Stage 3b A2-1 (D16): another page can no longer upload while A's PATCH is in flight; its upload
  // waits for the sync lock A's task holds and follows A's (the former 400-and-fast-forward race).
  it('another page\'s upload waits for an upload in flight and lands on top of it', async () => {
    const { world, pages: [a, b] } = await signedInPages(2);
    const req0 = world.cloud.requests.length;
    const gate = gateNextPatch(world);

    await S.runSettled(world, a, editItem('l1', { name: 'FromA' }));
    await advanceUntil(world, () => gate.held); // A's PATCH is held, A's task keeps the sync lock
    await S.runSettled(world, b, editItem('l2', { name: 'FromB' }));
    await world.clock.advance(S.DEBOUNCE_MS * 3);
    // The held PATCH reaches the cloud double only once released: nothing else was sent (B waits).
    expect(opsSince(world, req0)).toEqual([]);
    expect(cloudNames(world)).toEqual(['One', 'Two']);

    gate.release();
    await world.clock.advance(S.DEBOUNCE_MS * 4);

    expect(opsSince(world, req0)).toEqual(['PATCH', 'PATCH']);
    expect(conflictOf(a)).toBeNull();
    expect(conflictOf(b)).toBeNull();
    expect(cloudNames(world)).toEqual(['FromA', 'FromB']);
    expect(storedSync(world).syncedCid).toBe(storedRecord(world).cid);
  });

  it('two pages never run sync task bodies concurrently', async () => {
    const { world, pages } = await signedInPages(2);
    const spans = [];
    for (const page of pages) {
      page.run(`(() => {
        globalThis.__spans = [];
        const wrap = (name) => {
          const orig = globalThis[name];
          globalThis[name] = async function (...args) {
            const span = { in: Date.now(), out: null };
            __spans.push(span);
            try { return await orig.apply(this, args); } finally { span.out = Date.now(); }
          };
        };
        wrap('_uploadTask');
        wrap('_pullCore');
      })()`);
    }
    // Both pages edit, upload and pull back and forth with their timers interleaved.
    for (let round = 0; round < 3; round += 1) {
      await S.runSettled(world, pages[0], editItem('l1', { name: `A${round}` }));
      await world.clock.advance(300);
      await S.runSettled(world, pages[1], editItem('l2', { name: `B${round}` }));
      await world.clock.advance(S.DEBOUNCE_MS - 200);
      pages[1].run("syncFromCloud().catch(() => {})");
      await world.clock.advance(S.DEBOUNCE_MS * 3);
    }
    for (const page of pages) spans.push(...json(page, '__spans').map((x) => ({ ...x, page: page.id })));
    expect(spans.filter((x) => x.page === pages[0].id).length).toBeGreaterThan(0);
    expect(spans.filter((x) => x.page === pages[1].id).length).toBeGreaterThan(0);
    for (const x of spans) expect(x.out).not.toBeNull();
    const other = (x) => spans.filter((y) => y.page !== x.page);
    for (const x of spans) {
      for (const y of other(x)) expect(x.out <= y.in || y.out <= x.in, JSON.stringify([x, y])).toBe(true);
    }
    expect(cloudNames(world)).toEqual(['A2', 'B2']);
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
  // the fast-forward. The pulls below (manual pull, choose-cloud) are explicit compares; a manual
  // upload is not (since stage 3b A3-1, see below).
  async function eligibleState() {
    const { world, pages: [a, b] } = await signedInPages(2);
    world.storage.dropEvents(a.id, 1000);
    await S.runSettled(world, b, editItem('l2', { name: 'FromB' }));
    await world.clock.advance(S.DEBOUNCE_MS * 3);
    world.storage.dropEvents(a.id, 0);
    await S.runSettled(world, a, REFRESH_DATA_ONLY);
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

  // Rule since stage 3b (A3-1 / n-2, Task 3 review ruling; replaces R-DC1's "manual upload still
  // compares"): a manual upload of a record that descends from the stored synced version is not an
  // explicit compare. It adopts the stored view by D5c and uploads against the stored baseline, as
  // with a current memory; only a rejected PATCH compares (compareWhenClean on its recovery pull).
  it('manual upload of a descendant record no longer compares: it adopts the stored view by D5c and uploads', async () => {
    const { world, a } = await eligibleState();
    const req0 = world.cloud.requests.length;
    await S.runSettled(world, a, 'syncToCloud({ force: true })');
    expect(conflictOf(a)).toBeNull();
    expect(opsSince(world, req0)).toEqual(['PATCH']);
    expect(cloudNames(world)).toEqual(['FromA', 'FromB']);
  });

  it('choose-cloud still lands the cloud side', async () => {
    const { world, a } = await eligibleState();
    await S.runSettled(world, a, "syncFromCloud({ mode: 'forced', trigger: 'manual-pull' })");
    expect(conflictOf(a)).not.toBeNull();
    await S.runSettled(world, a, "fbResolveSyncConflict('cloud')");
    expect(conflictOf(a)).toBeNull();
    expect(storedRecord(world).fields.items.map((i) => i.name)).toEqual(['One', 'FromB']);
  });

  it('auto pull in the eligible state fast-forwards (control for the gates below)', async () => {
    const { world, a } = await eligibleState();
    await S.runSettled(world, a, 'syncFromCloud()');
    expect(conflictOf(a)).toBeNull();
    expect(memBaseline(a)).toBe(world.cloud.getDoc(S.UID).updateTime);
  });

  it('no fast-forward while a conflict is pending (pending rules: the baseline does not move)', async () => {
    const { world, a } = await eligibleState();
    await S.runSettled(world, a, "syncFromCloud({ mode: 'forced', trigger: 'manual-pull' })");
    expect(conflictOf(a)).not.toBeNull();
    const before = memBaseline(a);
    expect(before).not.toBe(world.cloud.getDoc(S.UID).updateTime);
    await S.runSettled(world, a, 'syncFromCloud()');
    expect(conflictOf(a)).not.toBeNull();
    expect(memBaseline(a)).toBe(before);
  });

  it('no fast-forward while a fork is uncompared (D29)', async () => {
    const { world, a } = await eligibleState();
    // Stands in for the store's fork event (the counter its handler bumps).
    a.run('_forkSeq += 1');
    await S.runSettled(world, a, 'syncFromCloud()');
    expect(conflictOf(a)).not.toBeNull();
    expect(cloudNames(world)).toEqual(['One', 'FromB']);
  });

  it('stored baseUid != current uid: neither direction 2 nor the fast-forward applies', async () => {
    const { world, pages: [a, b] } = await signedInPages(2);
    world.storage.dropEvents(a.id, 1000);
    await S.runSettled(world, b, editItem('l2', { name: 'FromB' }));
    await world.clock.advance(S.DEBOUNCE_MS * 3);
    world.storage.dropEvents(a.id, 0);
    const stale = memBaseline(a);
    const t1 = world.cloud.getDoc(S.UID).updateTime;
    expect(stale).not.toBe(t1);
    // Another page's view now names another account; A gets this sync event.
    await S.runSettled(world, b, "LithiumStore.withSyncLock((syncGrant) => LithiumStore.updateSync((view) => ({ ...view, baseUid: 'other-uid' }), { sessionId: LithiumStore.readAuth().sessionId, syncGrant })).then((out) => out.value)");
    await world.clock.advance(200);
    expect(memBaseline(a)).toBe(stale); // direction 2 did not adopt it
    const req0 = world.cloud.requests.length;
    await S.runSettled(world, a, editItem('l1', { name: 'FromA' }));
    await world.clock.advance(S.DEBOUNCE_MS * 3);
    // Stage 3b A0-6 item 6: the upload task judges the switch from its in-lock storage read (the
    // stored view names another account): an automatic upload is switch-pending, sends nothing.
    expect(opsSince(world, req0)).toEqual([]);
    expect(conflictOf(a)).toBeNull();
    expect(cloudNames(world)).toEqual(['One', 'FromB']);
  });

  it('an account switch no other page completed still asks the user (no fast-forward)', async () => {
    const world = S.newWorld();
    const doc = world.cloud.setDoc(S.UID, S.docFields([{ ...L1, name: 'Remote' }, L2]));
    // The stored view is the cloud's very version, the record a dirty descendant of its synced cid,
    // but the baseline belongs to another account.
    world.storage.seed({
      ...S.signedInSeed({ items: [L1, L2], baselineTime: doc.updateTime, baselineUid: 'other-uid' }),
      ...seedStoreRecords(S.docFields([L1, L2]), { dirty: true, baseline: doc.updateTime, baseUid: 'other-uid' }),
    });
    const a = await world.openPage();
    await world.openPage();
    await world.clock.advance(S.DEBOUNCE_MS * 3);
    expect(conflictOf(a)).toMatchObject({ isAccountSwitch: true });
    expect(cloudNames(world)).toEqual(['Remote', 'Two']);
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

  it.each(['newer', 'equal'])('an account-switch conflict stays (stored baseline %s)', async (which) => {
    const world = S.newWorld();
    world.cloud.setDoc(S.UID, S.docFields([{ ...L1, name: 'Remote' }, L2]));
    world.storage.seed({
      ...S.signedInSeed({ items: [L1, L2], baselineTime: S.STALE_UPDATE_TIME, baselineUid: 'other-uid' }),
      ...seedStoreRecords(S.docFields([L1, L2]), { dirty: true, baseline: S.STALE_UPDATE_TIME, baseUid: 'other-uid' }),
    });
    const a = await world.openPage();
    const b = await world.openPage();
    await world.clock.advance(S.DEBOUNCE_MS * 3);
    expect(conflictOf(a)).toMatchObject({ isAccountSwitch: true });

    // At or after the conflict's cloud version, the synced cid moved onto A's record: every
    // other R-DC2 condition holds, so only the account-switch gate keeps the conflict. A view that
    // moves the baseline account to this one while A's memory still names the previous one is
    // another page resolving the switch (addendum B 0.9 R3-2, which drops the conflict; see
    // test/characterization/session.test.js): A's memory is put on this account first, as only a
    // backstop path could leave it, so that rule does not apply and the gate is reached alone.
    a.run(`_baselineUid = ${JSON.stringify(S.UID)}`);
    const raw = which === 'newer' ? '2099-01-01T00:00:00.000001Z' : conflictOf(a).cloudRaw;
    expect(typeof raw).toBe('string');
    await writeView(world, b, { raw });
    await world.clock.advance(S.DEBOUNCE_MS);

    expect(storedSync(world).syncedCid).toBe(storedRecord(world).cid);
    expect(conflictOf(a)).toMatchObject({ isAccountSwitch: true });
  });
  it('through the data event: the record catches up after the sync view arrived', async () => {
    const { world, a, b } = await bothInConflict();
    // B's next record reaches A late; B's upload of it (choose-local) arrives first.
    world.storage.delayEvents(a.id, 5000);
    await S.runSettled(world, b, editItem('l2', { name: 'FromB' }));
    world.storage.delayEvents(a.id, 0);
    await S.runSettled(world, b, "fbResolveSyncConflict('local')");
    await world.clock.advance(200);
    expect(storedSync(world).syncedCid).toBe(storedRecord(world).cid);
    expect(conflictOf(a)).not.toBeNull(); // A's record is not that one yet
    await world.clock.advance(5000);
    expect(conflictOf(a)).toBeNull();
    expect(dialogOpen(a)).toBe(false);
  });

  // Another page stored exactly the version this conflict saw, with this page's record as the synced
  // one: e.g. it chose cloud (a landing of that version). Every writer that stores a baseline together
  // with a synced cid asserts the cid is that version's content, so the conflict is settled.
  it('a stored baseline equal to the conflict\'s cloud version, synced on this record, clears the conflict', async () => {
    const { world, a, b } = await bothInConflict();
    await writeView(world, b, { raw: conflictOf(a).cloudRaw });
    await world.clock.advance(200);
    expect(storedSync(world).syncedCid).toBe(storedRecord(world).cid);
    expect(conflictOf(a)).toBeNull();
    expect(dialogOpen(a)).toBe(false);
  });

  it('a stored baseline older than the conflict\'s cloud version keeps the conflict', async () => {
    const { world, a, b } = await bothInConflict();
    await writeView(world, b, { raw: S.STALE_UPDATE_TIME });
    await world.clock.advance(200);
    expect(storedSync(world).syncedCid).toBe(storedRecord(world).cid);
    expect(conflictOf(a)).not.toBeNull();
    expect(dialogOpen(a)).toBe(true);
  });

  it('an equal baseline whose synced cid is not this page\'s record keeps the conflict', async () => {
    const { world, a, b } = await bothInConflict();
    const pending = conflictOf(a);
    await writeView(world, b, { raw: pending.cloudRaw, syncedCid: 'cid-elsewhere' });
    await world.clock.advance(200);
    expect(storedSync(world).baseline).toEqual({ kind: 'known', raw: pending.cloudRaw });
    expect(conflictOf(a)).not.toBeNull();
    expect(dialogOpen(a)).toBe(true);
  });

  it('A and B both in conflict, A chooses cloud: B\'s conflict clears and its dialog closes', async () => {
    const { world, a, b } = await bothInConflict();
    expect(dialogOpen(b)).toBe(true);
    const cloudTime = world.cloud.getDoc(S.UID).updateTime;
    const req0 = world.cloud.requests.length;
    await S.runSettled(world, a, "fbResolveSyncConflict('cloud')");
    await world.clock.advance(S.DEBOUNCE_MS);

    expect(conflictOf(a)).toBeNull();
    expect(cloudNames(world)).toEqual(['One', 'Remote']);
    expect(world.cloud.getDoc(S.UID).updateTime).toBe(cloudTime);
    expect(storedSync(world).syncedCid).toBe(storedRecord(world).cid);
    expect(conflictOf(b)).toBeNull();
    expect(dialogOpen(b)).toBe(false);
    expect(hintShown(b)).toBe(false);
    expect(memBaseline(b)).toBe(cloudTime);
    // B sends nothing for it, and its next edit uploads without a conflict.
    expect(opsSince(world, req0).filter((o) => o === 'PATCH')).toEqual([]);
    await S.runSettled(world, b, editItem('l1', { name: 'FromB' }));
    await world.clock.advance(S.DEBOUNCE_MS * 3);
    expect(conflictOf(b)).toBeNull();
    expect(conflictOf(a)).toBeNull();
    expect(cloudNames(world)).toEqual(['FromB', 'Remote']);
  });

  it('R-DC3: another page\'s cloudEmpty adoption (synced cid kept, newer baseline) keeps the conflict', async () => {
    const { world, pages: [a, b] } = await signedInPages(2);
    // A third device writes; B's manual upload (record clean: its cid is the synced one) conflicts.
    world.cloud.setDoc(S.UID, S.docFields([L1, { ...L2, name: 'Remote' }]));
    await S.runSettled(world, b, 'syncToCloud({ force: true })');
    const pending = conflictOf(b);
    expect(pending).not.toBeNull();
    expect(pending.syncedCidAtConflict).toBe(storedSync(world).syncedCid);
    expect(storedRecord(world).cid).toBe(storedSync(world).syncedCid);
    // The third device empties the document; A's automatic pull adopts it (cloudEmpty), writing a
    // newer baseline with the synced cid unchanged.
    world.cloud.setDoc(S.UID, {});
    const restore = omitEmptyFields(world);
    const syncedBefore = storedSync(world).syncedCid;
    await S.runSettled(world, a, 'syncFromCloud()');
    restore();
    await world.clock.advance(200);
    expect(json(a, '_getCloudBaseline().baseline.raw')).toBe(world.cloud.getDoc(S.UID).updateTime);
    expect(storedSync(world).syncedCid).toBe(syncedBefore);
    expect(conflictOf(b)).not.toBeNull();
    expect(dialogOpen(b)).toBe(true);
  });

  it('R-DC3: an equal baseline with the synced cid unchanged since the conflict keeps it', async () => {
    const { world, pages: [a, b] } = await signedInPages(2);
    world.cloud.setDoc(S.UID, S.docFields([L1, { ...L2, name: 'Remote' }]));
    await S.runSettled(world, b, 'syncToCloud({ force: true })');
    const pending = conflictOf(b);
    expect(pending).not.toBeNull();
    // B's record is the synced one, so only the "synced cid moved" condition fails.
    expect(storedRecord(world).cid).toBe(pending.syncedCidAtConflict);
    await writeView(world, a, { raw: pending.cloudRaw, syncedCid: pending.syncedCidAtConflict });
    await world.clock.advance(200);
    expect(storedSync(world).baseline).toEqual({ kind: 'known', raw: pending.cloudRaw });
    expect(conflictOf(b)).not.toBeNull();
    expect(dialogOpen(b)).toBe(true);
  });
});

// R-DC2's store gate: while this page's store is initializing, read-only or quarantined, a sync
// event never clears its conflict, even with every other R-DC2 condition met (a baseline of this
// account newer than or equal to the conflict's cloud version, whose synced cid moved onto this page's
// record). 'writable' is the
// control: the very same view does clear it.
describe('R-DC2: the store gate', () => {
  const states = {
    writable: async () => {},
    // A real pending initialization and every real read-only state show a null cid, which the
    // record check after this gate already refuses: the gate on its own is reached only through
    // the store status A's firebase reads (its global binding, as _readSyncView is swapped below).
    initializing: async (world, a) => {
      a.run('_storeStatus = ((orig) => () => ({ ...orig(), initializing: true }))(_storeStatus)');
      expect(json(a, '_storeInitializing()')).toBe(true);
    },
    'read-only': async (world, a) => {
      a.run('_storeStatus = ((orig) => () => ({ ...orig(), readOnly: true }))(_storeStatus)');
      expect(json(a, '_storeReadOnly()')).toBe(true);
    },
    quarantined: async (world, a, b) => {
      await S.runSettled(world, b, "chrome.storage.local.set({ lithium_quarantine: { origin: 'local', droppedCount: 1, backupKey: 'lithium_backup_9', consent: null, at: 1 } })");
      await world.clock.advance(200);
      expect(json(a, 'LithiumStore.status().quarantined')).toBe(true);
    },
  };

  const cases = Object.keys(states).flatMap((state) => [[state, 'newer'], [state, 'equal']]);
  it.each(cases)('a sync event does not clear a conflict while the store is %s, stored baseline %s (writable: it does)', async (state, which) => {
    const { world, pages: [a, b] } = await signedInPages(2);
    world.cloud.setDoc(S.UID, S.docFields([L1, { ...L2, name: 'Remote' }]));
    await S.runSettled(world, a, editItem('l1', { name: 'FromA' }));
    await world.clock.advance(S.DEBOUNCE_MS * 3);
    const pending = conflictOf(a);
    expect(pending).not.toBeNull();
    await states[state](world, a, b);

    const raw = which === 'newer' ? '2099-01-01T00:00:00.000001Z' : pending.cloudRaw;
    await writeView(world, b, { raw, syncedCid: storedRecord(world).cid });
    await world.clock.advance(200);

    expect(storedSync(world).syncedCid).toBe(storedRecord(world).cid);
    expect(storedSync(world).syncedCid).not.toBe(pending.syncedCidAtConflict);
    if (state === 'writable') {
      expect(conflictOf(a)).toBeNull();
    } else {
      expect(conflictOf(a)).not.toBeNull();
      expect(dialogOpen(a)).toBe(true);
    }
  });
});

describe('_syncViewSeq: an overlapped sync-view read', () => {
  it('a stale read does not overwrite a newer adoption', async () => {
    const { world, pages: [a, b] } = await signedInPages(2);
    const t0 = memBaseline(a);
    // A's next sync-view read is held after it resolved (with the T0 view). LithiumStore is frozen,
    // so the page's own wrapper (a global function binding, _readSyncViewResult since stage 3a Task 2)
    // is swapped for this one read.
    a.run(`(() => {
      const orig = _readSyncViewResult;
      _readSyncViewResult = function (...args) {
        _readSyncViewResult = orig;
        const p = orig.apply(this, args);
        return new Promise((resolve) => { globalThis.__releaseRead = () => resolve(p); });
      };
      globalThis.__heldEvent = _afterSyncEvent();
    })()`);
    await world.clock.advance(200);
    // B uploads: A's own sync event reads (unheld) and adopts the newer view.
    await S.runSettled(world, b, editItem('l2', { name: 'FromB' }));
    await world.clock.advance(S.DEBOUNCE_MS * 3);
    const t1 = world.cloud.getDoc(S.UID).updateTime;
    expect(t1).not.toBe(t0);
    expect(memBaseline(a)).toBe(t1);
    // The held, older read lands now.
    await S.runSettled(world, a, '(__releaseRead(), __heldEvent)');
    expect(memBaseline(a)).toBe(t1);
    expect(json(a, '_syncedCid')).toBe(storedSync(world).syncedCid);
  });
});

// _afterSyncEvent's re-read: a read overlapped by another write of the in-memory view (_syncViewSeq)
// is read once more; overlapped again, memory is left to those writers. The session (_authEpoch) is
// checked on every attempt. A's sync-view reads are scripted per call: 'overlap' bumps _syncViewSeq
// after the read (another writer meanwhile), 'session' bumps _authEpoch during it.
describe('_afterSyncEvent: the overlapped-read retry', () => {
  function scriptReads(page, plan) {
    page.run(`(() => {
      const orig = _readSyncViewResult;
      const plan = ${JSON.stringify(plan)};
      globalThis.__reads = 0;
      _readSyncViewResult = async function (...args) {
        const step = plan[globalThis.__reads];
        globalThis.__reads += 1;
        if (globalThis.__reads >= plan.length) _readSyncViewResult = orig;
        if (step === 'session') _authEpoch += 1;
        const view = await orig.apply(this, args);
        if (step === 'overlap') _syncViewSeq += 1;
        return view;
      };
    })()`);
  }
  const newer = '2099-01-01T00:00:00.000001Z';
  // B writes a newer baseline of this account; A's record is its synced one (direction 2 adopts it).
  const writeNewerView = (world, b, syncedCid) => S.runSettled(world, b, `LithiumStore.withSyncLock((syncGrant) => LithiumStore.updateSync((view) => ({ ...view, baseline: { kind: 'known', raw: ${JSON.stringify(newer)} }, baseUid: ${JSON.stringify(S.UID)}${syncedCid ? `, syncedCid: ${JSON.stringify(syncedCid)}` : ''} }), { sessionId: LithiumStore.readAuth().sessionId, syncGrant })).then((out) => out.value)`);

  it('an overlapped first read is retried and adopted', async () => {
    const { world, pages: [a, b] } = await signedInPages(2);
    scriptReads(a, ['overlap', 'plain']);
    await writeNewerView(world, b);
    await world.clock.advance(200);
    expect(json(a, '__reads')).toBe(2);
    expect(memBaseline(a)).toBe(newer);
  });

  it('two overlapped reads write nothing', async () => {
    const { world, pages: [a, b] } = await signedInPages(2);
    const before = memBaseline(a);
    scriptReads(a, ['overlap', 'overlap']);
    await writeNewerView(world, b, 'other-cid');
    await world.clock.advance(200);
    expect(json(a, '__reads')).toBe(2);
    expect(memBaseline(a)).toBe(before);
    expect(json(a, '_syncedCid')).toBe(storedRecord(world).cid); // not the stored 'other-cid'
  });

  it('a session change between attempts stops the adoption', async () => {
    const { world, pages: [a, b] } = await signedInPages(2);
    const before = memBaseline(a);
    scriptReads(a, ['overlap', 'session']);
    await writeNewerView(world, b, 'other-cid');
    await world.clock.advance(200);
    expect(json(a, '__reads')).toBe(2);
    expect(memBaseline(a)).toBe(before);
    expect(json(a, '_syncedCid')).toBe(storedRecord(world).cid); // not the stored 'other-cid'
  });
});

describe('R-DC1 direction 2: store gates', () => {
  it('a quarantined page does not adopt another page\'s sync view', async () => {
    const world = S.newWorld();
    const doc = world.cloud.setDoc(S.UID, S.docFields([L1, L2]));
    world.storage.seed({
      ...S.signedInSeed({ items: [L1, L2], baselineTime: doc.updateTime }),
      ...seedStoreRecords(S.docFields([L1, L2]), { syncedCid: true, baseline: doc.updateTime, baseUid: S.UID }),
      lithium_quarantine: { origin: 'local', droppedCount: 1, backupKey: 'lithium_backup_9', consent: null, at: 1 },
    });
    const a = await world.openPage();
    const b = await world.openPage();
    await world.clock.advance(S.DEBOUNCE_MS * 3);
    expect(json(a, 'LithiumStore.status().quarantined')).toBe(true);
    const before = memBaseline(a);
    // A newer view for this account whose synced cid is A's record (A would adopt it otherwise).
    const newer = '2026-06-01T00:00:00.000001Z';
    await S.runSettled(world, b, `LithiumStore.withSyncLock((syncGrant) => LithiumStore.updateSync((view) => ({ ...view, baseline: { kind: 'known', raw: ${JSON.stringify(newer)} }, baseUid: ${JSON.stringify(S.UID)} }), { sessionId: LithiumStore.readAuth().sessionId, syncGrant })).then((out) => out.value)`);
    await world.clock.advance(200);
    expect(storedSync(world).syncedCid).toBe(storedRecord(world).cid);
    expect(memBaseline(a)).toBe(before);
  });
});
