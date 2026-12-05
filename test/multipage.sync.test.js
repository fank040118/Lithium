import { describe, it, expect, afterEach, vi } from 'vitest';
import { seedStoreRecords } from './helpers/seedStoreRecords.js';
import { createLockLedger } from './helpers/lockLedger.js';
import * as S from './characterization/support.js';

// Stage 3b Task 6: two-page sync scenarios (spec §9 stage 3b row, §10.3; plan Task 6, addendum A6).
// Signed-in newtab pages of one profile (app.js + firebase.js) against the cloud double and the real
// lock broker in the stage-0 world, fake clock. Every page's cloud requests are tapped (tapRequests),
// so a scenario can tell which page sent what and whether two PATCHes were ever in flight at once.
vi.setConfig({ testTimeout: 60000 });

const L1 = { id: 'l1', type: 'link', name: 'One', url: 'https://one.example/', size: '1x1' };
const L2 = { id: 'l2', type: 'link', name: 'Two', url: 'https://two.example/', size: '1x1' };
const L3 = { id: 'l3', type: 'link', name: 'Three', url: 'https://three.example/', size: '1x1' };
const json = (page, code) => JSON.parse(page.run(`JSON.stringify(${code})`));
const editItem = (id, patch) => `runCommit(LithiumMutations.setItemFields(${JSON.stringify(id)}, ${JSON.stringify(patch)}))`;
const conflictOf = (page) => json(page, 'fbGetSyncConflict()');
const debugOf = (page) => json(page, '_getSyncDebugState()');
const cloudNames = (world, uid = S.UID) => world.cloud.getDoc(uid).fields.items.map((i) => i.name);
const stored = (world) => world.storage.dump();
const storedRecord = (world) => stored(world).lithium_data;
const storedSync = (world) => stored(world).lithium_sync;
const localNames = (world) => storedRecord(world).fields.items.map((i) => i.name);
const isClean = (world) => storedSync(world).syncedCid === storedRecord(world).cid;

afterEach(() => S.assertWorldsClean());

// Each page's cloud requests: { page, op, status, t }, op GET | PATCH | DELETE | token | auth. The
// cloud double answers inside fetch(), so a request is "in flight" from the call until the page sees
// its response; maxConcurrentPatches is the most PATCHes of any pages in flight at one time.
function tapRequests(world) {
  const log = [];
  const state = { log, inFlightPatches: 0, maxConcurrentPatches: 0 };
  const opOf = (url, options = {}) => {
    const method = String(options.method || 'GET').toUpperCase();
    if (String(url).includes('firestore.googleapis.com')) return method;
    if (String(url).includes('securetoken.googleapis.com')) return 'token';
    return 'auth';
  };
  state.attach = (page) => {
    const orig = page.window.fetch;
    page.window.fetch = (url, options) => {
      const op = opOf(url, options);
      const entry = { page: page.id, op, status: null, t: world.clock.now(), url: String(url) };
      log.push(entry);
      if (op === 'PATCH') {
        state.inFlightPatches += 1;
        state.maxConcurrentPatches = Math.max(state.maxConcurrentPatches, state.inFlightPatches);
      }
      const done = () => { if (op === 'PATCH') state.inFlightPatches -= 1; };
      return orig(url, options).then((res) => { entry.status = res.status; done(); return res; }, (err) => { done(); throw err; });
    };
  };
  state.ops = (pageId, since = 0) => log.slice(since).filter((e) => !pageId || e.page === pageId)
    .map((e) => e.op).filter((op) => op === 'GET' || op === 'PATCH');
  return state;
}

// `n` signed-in pages over a clean, synced record of [L1, L2] (the cloud holds the same). Every page
// is tapped from its first script on; `ledger: true` also attaches a lock ledger to each.
async function signedInPages(n, { items = [L1, L2], ledger: withLedger = false, accounts } = {}) {
  const world = S.newWorld(accounts ? { accounts } : {});
  const doc = world.cloud.setDoc(S.UID, S.docFields(items));
  world.storage.seed({
    ...S.signedInSeed({ items, baselineTime: doc.updateTime }),
    ...seedStoreRecords(S.docFields(items), { syncedCid: true, baseline: doc.updateTime, baseUid: S.UID }),
  });
  const net = tapRequests(world);
  const ledger = withLedger ? createLockLedger({ clock: world.clock }) : null;
  const pages = [];
  for (let i = 0; i < n; i += 1) pages.push(await openTapped(world, net, ledger));
  await world.clock.advance(S.DEBOUNCE_MS * 3);
  return { world, pages, net, ledger };
}

async function openTapped(world, net, ledger = null) {
  return world.openPage({
    beforeScripts: (window, id) => {
      if (ledger) ledger.attach(window, id);
      net.attach({ id, window });
    },
  });
}

// Holds the next PATCH any page sends (before the cloud processes it) until release().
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

async function advanceUntil(world, cond, { stepMs = 10, maxMs = 120000 } = {}) {
  for (let waited = 0; !cond() && waited < maxMs; waited += stepMs) await world.clock.advance(stepMs);
  if (!cond()) throw new Error('advanceUntil: condition not reached');
}

const idle = (world, pages) => advanceUntil(world, () => pages.every((p) => !debugOf(p).syncBusy), { stepMs: 50 });

describe('K5: edits on two pages upload without a conflict (§9 stage 3b)', () => {
  it('A edits, then B edits: both uploads go through, no conflict, never two PATCHes at once', async () => {
    const { world, pages: [a, b], net } = await signedInPages(2);
    const n0 = net.log.length;

    await S.runSettled(world, a, editItem('l1', { name: 'FromA' }));
    await world.clock.advance(S.DEBOUNCE_MS * 3);
    await S.runSettled(world, b, editItem('l2', { name: 'FromB' }));
    await world.clock.advance(S.DEBOUNCE_MS * 3);
    await idle(world, [a, b]);

    expect(conflictOf(a)).toBeNull();
    expect(conflictOf(b)).toBeNull();
    expect(cloudNames(world)).toEqual(['FromA', 'FromB']);
    expect(isClean(world)).toBe(true);
    // One PATCH per edit and no compare: each upload's in-lock read saw a descendant of the synced cid.
    expect(net.ops(null, n0)).toEqual(['PATCH', 'PATCH']);
    expect(net.maxConcurrentPatches).toBe(1);
  });
});

describe('a concurrent PATCH only after a lost lease, caught by the precondition (R5-m6, Task 2 m5)', () => {
  // A's PATCH is held on the wire while A is frozen past its lease, so the broker hands the sync
  // lock to B (after L + Q = 23 s), whose upload lands first; then A's held PATCH reaches the cloud
  // and its precondition rejects it (400, server side). A never sees that 400: its 20 s request
  // timeout (FB_FETCH_TIMEOUT_MS) is due before the broker can re-grant, and it fires at the thaw
  // whichever of the timer and the response is delivered first (reading the response body is a new
  // delivery, behind the held timer). So A's upload fails as a network error.
  // Not covered: a 400 that reaches a page whose grant was lost. With the lease L = 20 s equal to the
  // request timeout, only a broker restart or a port disconnect could re-grant early enough, and
  // that depends on heartbeat and `unsettled` timing.
  async function lostLeaseRace(thawFirst) {
    const { world, pages: [a, b], net } = await signedInPages(2);
    const { L_MS: L, Q_MS: Q } = a.window.LITHIUM_LOCK_PARAMS;
    const n0 = net.log.length;
    const gate = gateNextPatch(world);

    // B hidden: it runs no sync task, so A's upload is the one on the wire (A4-3 would let B take it).
    b.hide();
    await S.runSettled(world, a, editItem('l1', { name: 'FromA' }));
    await advanceUntil(world, () => gate.held);
    expect(net.log.slice(n0).filter((e) => e.op === 'PATCH').map((e) => e.page)).toEqual([a.id]);
    a.freeze();
    b.show();
    await S.runSettled(world, b, editItem('l2', { name: 'FromB' }));
    await world.clock.advance(L + Q + 5000);
    await advanceUntil(world, () => net.ops(b.id, n0).includes('PATCH'), { stepMs: 100 });
    expect(cloudNames(world)).toEqual(['FromA', 'FromB']); // B's record chains on A's edit
    const afterB = world.cloud.getDoc(S.UID).updateTime;

    // Two PATCHes were in flight at once, the case the lease loss allows; the precondition catches it.
    expect(net.maxConcurrentPatches).toBe(2);
    gate.release();
    await world.clock.advance(10);
    expect(world.cloud.getDoc(S.UID).updateTime).toBe(afterB); // rejected by its precondition

    const others = ['timer', 'fetch-resolve', 'storage', 'storage-resolve', 'port-message', 'port-disconnect', 'crypto-resolve']
      .filter((l) => l !== thawFirst);
    await a.thaw({ order: [thawFirst, ...others] });
    await world.clock.advance(S.DEBOUNCE_MS * 3);
    await idle(world, [a, b]);
    return { world, a, b, net, n0, afterB };
  }

  // A edits again (B hidden, so A uploads it): A goes on from B's version, the cross-page
  // fast-forward (the view A adopted from B's sync event, or D5c on the I4 read, A3-1): one PATCH
  // whose precondition is B's version, no GET, no compare dialog.
  async function nextEditFastForwards({ world, a, b, net, afterB }) {
    b.hide();
    const n1 = net.log.length;
    await S.runSettled(world, a, editItem('l1', { name: 'FromA2' }));
    await world.clock.advance(S.DEBOUNCE_MS * 3);
    await idle(world, [a]);
    b.show();
    await idle(world, [a, b]);
    expect(net.log.slice(n1).map((e) => [e.page, e.op, e.status])).toEqual([[a.id, 'PATCH', 200]]);
    expect(net.log[n1].url).toContain(`currentDocument.updateTime=${encodeURIComponent(afterB)}`);
    expect(conflictOf(a)).toBeNull();
    expect(conflictOf(b)).toBeNull();
    expect(cloudNames(world)).toEqual(['FromA2', 'FromB']);
    expect(isClean(world)).toBe(true);
  }

  it.each([
    ['its timeout timer', 'timer'],
    ['the held response', 'fetch-resolve'],
  ])('A\'s PATCH outlives its lease while B uploads: the cloud rejects it, A shows a sync failure (thaw delivers %s first), and A\'s next edit fast-forwards', async (_, first) => {
    const r = await lostLeaseRace(first);
    const { a, b, net, n0, world } = r;
    // What A shows: the upload failed (a network error), no conflict, no dialog, no recovery GET;
    // B's upload carried A's edit, so the stored record is clean and nothing is lost.
    expect(net.ops(a.id, n0)).toEqual(['PATCH']);
    expect(a.document.getElementById('sync-status-text').textContent).toBe(a.run("t('sidebar.sync.status.error')"));
    expect(a.consoleLog.some((l) => l.includes('scheduled upload failed') && l.includes('"code":"network"'))).toBe(true);
    expect(conflictOf(a)).toBeNull();
    expect(a.document.getElementById('sync-conflict-overlay').classList.contains('hidden')).toBe(true);
    expect(conflictOf(b)).toBeNull();
    expect(isClean(world)).toBe(true);

    await nextEditFastForwards(r);
    expect(a.document.getElementById('sync-status-text').textContent).not.toBe(a.run("t('sidebar.sync.status.error')"));
  });
});

// K3 (§9 stage 3b): the upload judges from one in-lock read whether the stored record is the synced
// one (nothing to send) and whether it descends from it; a record that does not is compared with
// the cloud before any PATCH. (The fork version, with differing content, is multipage.data A3.)
describe('K3: the fast path judges the synced cid from one read, a non-descendant compares first', () => {
  it('a page that missed the other page\'s upload sends nothing: the stored record is the synced one', async () => {
    const { world, pages: [a, b], net } = await signedInPages(2);
    // A misses every storage event of B's edit and upload (so it schedules nothing either).
    world.storage.dropEvents(a.id, 1000);
    await S.runSettled(world, b, editItem('l2', { name: 'FromB' }));
    await world.clock.advance(S.DEBOUNCE_MS * 3);
    await idle(world, [b]);
    world.storage.dropEvents(a.id, 0);
    expect(isClean(world)).toBe(true);
    expect(json(a, 'LithiumStore.snapshot().cid')).not.toBe(storedRecord(world).cid); // A's memory is stale
    const n0 = net.log.length;

    expect(await S.runSettled(world, a, 'syncToCloud()')).toMatchObject({ skipped: true, reason: 'clean' });
    expect(net.log.slice(n0)).toEqual([]);
  });

  it('a record that does not descend from the synced cid is compared before any PATCH; equal content is adopted', async () => {
    const { world, pages: [a, b], net } = await signedInPages(2);
    b.hide();
    // A stage-2 page (no store) moves the synced cid off the chain of the stored record.
    await S.runSettled(world, a, `chrome.storage.local.get('lithium_sync').then(({ lithium_sync: s }) =>
      chrome.storage.local.set({ lithium_sync: { ...s, seq: s.seq + 1, syncedCid: 'cid-not-on-the-chain' } }))`);
    await world.clock.advance(10);
    expect(isClean(world)).toBe(false);
    const n0 = net.log.length;

    await S.runSettled(world, a, 'syncToCloud()');
    await idle(world, [a]);

    expect(net.ops(null, n0)).toEqual(['GET']); // compared, not PATCHed
    expect(conflictOf(a)).toBeNull();
    expect(isClean(world)).toBe(true); // the equal cloud was adopted as the synced version
    expect(cloudNames(world)).toEqual(['One', 'Two']);
  });
});

// Spec §9, D6 / S6, stage 4 (plan addendum A1): the pending is stored and shared by every page of
// the profile. Once one page has recorded it no page uploads (each one's upload stops at its dequeue
// guard, conflict-pending, with no request), and only the page that recorded it opened the dialog
// (A1-7). Before stage 4 (3b) the pending was per page: every visible page paid its own rejected
// PATCH and compare GET and held and showed its own conflict.
describe('the pending is shared by every page (S6, stage 4 A1)', () => {
  it('a pending recorded on page A stops page B\'s upload without a request', async () => {
    const { world, pages: [a, b], net } = await signedInPages(2);
    b.hide();
    world.cloud.setDoc(S.UID, S.docFields([L1, L2, L3])); // another device
    const cloudBefore = world.cloud.getDoc(S.UID);
    await S.runSettled(world, a, editItem('l1', { name: 'FromA' }));
    await world.clock.advance(S.DEBOUNCE_MS * 3);
    await idle(world, [a]);
    const pending = conflictOf(a);
    expect(pending).toMatchObject({ trigger: 'upload-precondition' });
    expect(storedSync(world).pending).toMatchObject({ id: pending.id, initiator: expect.any(String) });
    expect(conflictOf(b)).toEqual(pending); // mirrored while hidden
    const n0 = net.log.length;

    b.show();
    await S.runSettled(world, b, editItem('l2', { name: 'FromB' }));
    await world.clock.advance(S.DEBOUNCE_MS * 3);
    await idle(world, [a, b]);

    expect(world.cloud.getDoc(S.UID)).toEqual(cloudBefore);
    expect(net.log.slice(n0).filter((e) => e.op === 'PATCH' || e.op === 'GET')).toEqual([]);
    expect(conflictOf(b)).toEqual(pending);
    expect(localNames(world)).toEqual(['FromA', 'FromB']);
  });

  it('after another device\'s write, the visible pages pay one PATCH, one GET and one dialog; a hidden page mirrors it', async () => {
    const { world, pages: [a, b, c], net } = await signedInPages(3);
    c.hide();
    world.cloud.setDoc(S.UID, S.docFields([L1, L2, L3]));
    const cloudBefore = world.cloud.getDoc(S.UID);
    const n0 = net.log.length;

    await S.runSettled(world, a, editItem('l1', { name: 'FromA' }));
    await world.clock.advance(S.DEBOUNCE_MS * 3);
    await idle(world, [a, b]);

    const ops = net.log.slice(n0).filter((e) => e.op === 'PATCH' || e.op === 'GET');
    expect(ops.map((e) => e.op)).toEqual(['PATCH', 'GET']);
    expect(ops[0].page).toBe(ops[1].page);
    const pending = conflictOf(a);
    expect(pending).toMatchObject({ trigger: 'upload-precondition' });
    for (const page of [b, c]) expect(conflictOf(page)).toEqual(pending);
    const opened = [a, b, c].filter((page) => !page.document.getElementById('sync-conflict-overlay').classList.contains('hidden'));
    // On the editing page, whichever page's upload met the 412.
    expect(opened.map((page) => page.id)).toEqual([a.id]);
    expect(net.maxConcurrentPatches).toBe(1);

    c.show();
    await world.clock.advance(S.DEBOUNCE_MS * 3);
    await idle(world, [a, b, c]);
    expect(net.log.slice(n0).filter((e) => e.op === 'PATCH' || e.op === 'GET')).toHaveLength(2);
    expect(conflictOf(c)).toEqual(pending);
    expect(world.cloud.getDoc(S.UID)).toEqual(cloudBefore);
  });
});

// §9 stage 3b: after the migration only a device whose v1 state is not trusted compares. A trusted
// dirty v1 device (edit rev past the synced rev, this account's valid baseline) becomes a dirty
// descendant of a synthesized synced cid and uploads over its baseline; an untrusted one (here: the
// raw baseline is missing, only its ms survives) has no synced cid and compares first.
describe('after the migration only an untrusted device compares (§9 stage 3b)', () => {
  const LOCAL = [{ ...L1, name: 'LocalEdit' }, L2];
  async function v1Pages(extra) {
    const world = S.newWorld();
    const doc = world.cloud.setDoc(S.UID, S.docFields([L1, L2]));
    world.storage.seed(S.signedInSeed({ items: LOCAL, baselineTime: doc.updateTime, editRev: 2, syncedRev: 1, extra }));
    const net = tapRequests(world);
    const pages = [await openTapped(world, net), await openTapped(world, net)];
    await world.clock.advance(S.DEBOUNCE_MS * 3);
    await idle(world, pages);
    return { world, pages, net, doc };
  }

  it('a trusted dirty v1 device uploads its edit over its baseline, without a compare conflict', async () => {
    const { world, pages, net, doc } = await v1Pages({});
    expect(stored(world).lithium_migration.to).toBe(3);
    const patches = net.log.filter((e) => e.op === 'PATCH');
    expect(patches).toHaveLength(1);
    expect(patches[0].url).toContain(`currentDocument.updateTime=${encodeURIComponent(doc.updateTime)}`);
    expect(cloudNames(world)).toEqual(['LocalEdit', 'Two']);
    for (const page of pages) expect(conflictOf(page)).toBeNull();
    expect(isClean(world)).toBe(true);
  });

  it('an untrusted v1 device compares first: the differing cloud becomes a conflict, nothing is PATCHed', async () => {
    const { world, pages, net } = await v1Pages({ _fb_cloud_update_time: null });
    expect(stored(world).lithium_migration.to).toBe(3);
    expect(storedSync(world).syncedCid).toBeNull();
    expect(net.log.filter((e) => e.op === 'PATCH')).toEqual([]);
    expect(net.log.some((e) => e.op === 'GET')).toBe(true);
    expect(pages.some((page) => conflictOf(page) !== null)).toBe(true);
    expect(cloudNames(world)).toEqual(['One', 'Two']);
  });
});

// §10.3 "等锁期间切号" across pages (addendum A2-10, A6; the single-page versions are in
// firebase.sync-lock.test.js): page B holds the real sync lock (through the broker) while page A's
// task waits for it; the session changes on B, A follows, and A's task ends session-changed once it
// would get the lock, with no request and no write of its own.
describe('§10.3: the session changes on another page while a task waits for the sync lock', () => {
  // B takes the sync lock as a sync task would and keeps it until window.__releaseSync().
  async function holdSyncLockOn(world, page) {
    page.run(`globalThis.__syncHeld = false;
      LithiumStore.withSyncLock(() => new Promise((resolve) => { globalThis.__syncHeld = true; globalThis.__releaseSync = resolve; }));`);
    await advanceUntil(world, () => page.run('__syncHeld'));
  }
  // Starts `code` on the page; returns a getter of its settled result (undefined while pending).
  function start(page, code) {
    page.run(`globalThis.__result = undefined; Promise.resolve(${code}).then((r) => { globalThis.__result = { r }; });`);
    return () => json(page, 'globalThis.__result === undefined ? null : __result');
  }
  const writesBy = (world, page, since) => world.storage.writes.slice(since).filter((w) => w.ctxId === page.id && w.area === 'local');

  it.each([
    ['sign-out', async (world, b) => { await S.runSettled(world, b, 'fbSignOut()'); }],
    ['an account switch', async (world, b) => {
      await S.runSettled(world, b, 'fbSignOut()');
      await S.signInThroughForm(world, b, 'b@example.com');
    }],
  ])('%s on page B while page A\'s upload waits for the sync lock: A ends session-changed, no request, no write', async (name, change) => {
    const accounts = { 'user@example.com': { password: 'pw', uid: S.UID }, 'b@example.com': { password: 'pw', uid: 'uid-b' } };
    const { world, pages: [a, b], net } = await signedInPages(2, { accounts });
    await S.runSettled(world, a, editItem('l1', { name: 'FromA' }));
    await holdSyncLockOn(world, b);
    const result = start(a, 'syncToCloud({ force: true })');
    await world.clock.advance(500);
    expect(debugOf(a).syncLockWaiting).toBe(true);
    const n0 = net.log.length;
    const w0 = world.storage.writes.length;
    const cloudBefore = world.cloud.getDoc(S.UID);

    await change(world, b);
    await advanceUntil(world, () => result() !== null);
    b.run('__releaseSync()');
    await world.clock.advance(S.DEBOUNCE_MS * 3);

    expect(result().r).toMatchObject({ skipped: true, reason: 'session-changed' });
    expect(net.log.slice(n0).filter((e) => e.page === a.id && e.op === 'PATCH')).toEqual([]);
    expect(writesBy(world, a, w0).filter((w) => w.keys.includes('lithium_data'))).toEqual([]);
    // Stage 4: the old session's task wrote nothing. Every lithium_sync write of A comes after the
    // last auth write (B's sign-out, or its sign-in to uid-b): after the switch, A's follow pull of
    // the new session records the switch pending in the sync record (A1-3; before stage 4 it lived
    // in A's memory); after a sign-out A has no session to write for.
    const after = world.storage.writes.slice(w0);
    const lastAuth = after.findLastIndex((w) => w.area === 'local' && w.keys.includes('lithium_auth'));
    expect(lastAuth).toBeGreaterThanOrEqual(0);
    const syncWriteAt = after.flatMap((w, i) => (w.ctxId === a.id && w.area === 'local' && w.keys.includes('lithium_sync') ? [i] : []));
    expect(syncWriteAt.every((i) => i > lastAuth)).toBe(true);
    if (name === 'sign-out') {
      expect(syncWriteAt).toEqual([]);
      expect(storedSync(world).pending).toBeNull();
    } else {
      expect(syncWriteAt.length).toBeGreaterThan(0);
      expect(storedSync(world).pending).toMatchObject({
        uid: 'uid-b', sessionId: stored(world).lithium_auth.sessionId, info: { isAccountSwitch: true },
      });
    }
    expect(world.cloud.getDoc(S.UID)).toEqual(cloudBefore);
  });

  it('a sign-out on page B while page A\'s task with an expired token waits: A sends no token refresh', async () => {
    const { world, pages: [a, b], net } = await signedInPages(2);
    // Positive control: with the id token expired and the lock free, A's task refreshes it first.
    b.hide(); // A uploads its own edit
    await S.runSettled(world, a, editItem('l1', { name: 'Control' }));
    a.run('_tokenExpiry = 0');
    const c0 = net.log.length;
    await S.runSettled(world, a, 'syncToCloud({ force: true })');
    expect(net.log.slice(c0).filter((e) => e.page === a.id).map((e) => e.op)).toEqual(['token', 'PATCH']);
    b.show();
    await idle(world, [a, b]);

    await S.runSettled(world, a, editItem('l1', { name: 'FromA' }));
    a.run('_tokenExpiry = 0'); // A's id token has expired again: its task would refresh it first
    await holdSyncLockOn(world, b);
    const result = start(a, 'syncToCloud({ force: true })');
    await world.clock.advance(500);
    const n0 = net.log.length;

    await S.runSettled(world, b, 'fbSignOut()');
    await advanceUntil(world, () => result() !== null);
    b.run('__releaseSync()');
    await world.clock.advance(S.DEBOUNCE_MS * 3);

    expect(result().r).toMatchObject({ skipped: true, reason: 'session-changed' });
    expect(net.log.slice(n0).filter((e) => e.page === a.id)).toEqual([]);
  });

  it('a sign-out on page B while page A\'s start blank waits: A ends session-changed, zero writes', async () => {
    const accounts = { 'b@example.com': { password: 'pw', uid: 'uid-b' } };
    const world = S.newWorld({ accounts });
    world.storage.seed(seedStoreRecords(S.docFields(S.LOCAL_ITEMS), { dirty: true, baseUid: 'uid-a' }));
    const net = tapRequests(world);
    const a = await openTapped(world, net);
    const b = await openTapped(world, net);
    await S.signInThroughForm(world, a, 'b@example.com');
    await world.clock.advance(S.DEBOUNCE_MS * 3);
    await idle(world, [a, b]);
    expect(conflictOf(a)).toMatchObject({ isAccountSwitch: true, cloudState: 'not-found' });
    await holdSyncLockOn(world, b);
    const dataBefore = storedRecord(world);
    const result = start(a, "fbResolveSyncConflict('blank')");
    await world.clock.advance(500);
    const n0 = net.log.length;
    const w0 = world.storage.writes.length;

    await S.runSettled(world, b, 'fbSignOut()');
    await advanceUntil(world, () => result() !== null);
    b.run('__releaseSync()');
    await world.clock.advance(S.DEBOUNCE_MS * 3);

    expect(result().r).toEqual({ ok: false, code: 'session-changed' });
    expect(net.log.slice(n0).filter((e) => e.page === a.id)).toEqual([]);
    expect(writesBy(world, a, w0)).toEqual([]);
    expect(storedRecord(world)).toEqual(dataBefore);
    expect(world.cloud.getDoc('uid-b')).toBeNull();
  });
});

// The switch to an empty cloud, "start blank", end to end under the real sync lock (todo
// store-s3b-sync-lock-carry, acceptance 2): A's reset is written while A's task holds the broker's
// sync lock; the other page follows; the first edit after it imports once into the new account.
describe('start blank on a switch to an empty cloud, under the sync lock (two pages)', () => {
  it('the reset is written under the page\'s sync grant, both pages follow, and the first edit imports once', async () => {
    const accounts = { 'b@example.com': { password: 'pw', uid: 'uid-b' } };
    const world = S.newWorld({ accounts });
    world.storage.seed(seedStoreRecords(S.docFields(S.LOCAL_ITEMS), { dirty: true, baseUid: 'uid-a' }));
    const net = tapRequests(world);
    const ledger = createLockLedger({ clock: world.clock });
    const resets = []; // { page, syncHolderOwner } for every pristine lithium_data set
    const open = () => world.openPage({
      beforeScripts: (window, id) => {
        ledger.attach(window, id);
        net.attach({ id, window });
        const local = window.chrome.storage.local;
        const set = local.set;
        local.set = (items) => {
          if (items && items.lithium_data && items.lithium_data.pristine) {
            const broker = world.backgroundContext && world.backgroundContext.lithiumLockBroker.debugState();
            resets.push({ page: id, syncHolderOwner: broker && broker.holders.sync ? ledger.owner(broker.holders.sync) : null });
          }
          return set(items);
        };
      },
    });
    const a = await open();
    const b = await open();
    await S.signInThroughForm(world, a, 'b@example.com');
    await world.clock.advance(S.DEBOUNCE_MS * 3);
    await idle(world, [a, b]);
    expect(conflictOf(a)).toMatchObject({ isAccountSwitch: true, cloudState: 'not-found' });
    const before = storedRecord(world);

    expect(await S.runSettled(world, a, "fbResolveSyncConflict('blank')")).toEqual({ ok: true });
    await world.clock.advance(S.DEBOUNCE_MS * 3);
    await idle(world, [a, b]);

    expect(resets).toEqual([{ page: a.id, syncHolderOwner: a.id }]);
    expect(storedRecord(world).pristine).toBe(true);
    expect(storedRecord(world).base).toBe(before.cid);
    expect(storedSync(world)).toMatchObject({ baseUid: 'uid-b', baseline: { kind: 'absent' }, syncedCid: null });
    expect(Object.keys(stored(world)).some((k) => k.startsWith('lithium_backup_'))).toBe(true);
    for (const page of [a, b]) {
      expect(conflictOf(page)).toBeNull();
      expect(page.run('LithiumStore.snapshot().pristine')).toBe(true);
    }
    expect(net.log.filter((e) => e.op === 'PATCH')).toEqual([]);
    expect(world.cloud.getDoc('uid-b')).toBeNull();

    // The first edit, on the other page, imports once into the new account.
    await S.runSettled(world, b, 'setMainGridColumns(10, true)');
    await world.clock.advance(S.DEBOUNCE_MS * 3);
    await idle(world, [a, b]);
    const patches = net.log.filter((e) => e.op === 'PATCH');
    expect(patches).toHaveLength(1);
    expect(patches[0].url).toContain('currentDocument.exists=false');
    expect(world.cloud.getDoc('uid-b').fields.grid_columns).toBe(10);
    expect(isClean(world)).toBe(true);
  });
});

// Review Focus / §10.5 on the fake clock: one page hidden for 10 minutes while the other edits. The
// hidden page starts no network sync; once shown it only catches up (no request for data the
// visible page already uploaded), and no two PATCHes are ever in flight at once.
describe('a page hidden for 10 minutes, then shown (fake clock)', () => {
  it('sends nothing while hidden, catches up when shown, and never PATCHes concurrently', async () => {
    const { world, pages: [a, b], net } = await signedInPages(2);
    // A edits and is hidden before its debounce: the visible page uploads A's edit (A4-3).
    await S.runSettled(world, a, editItem('l1', { name: 'A-before-hide' }));
    a.hide();
    const hiddenAt = net.log.length;
    for (let minute = 1; minute <= 10; minute += 1) {
      if (minute % 2 === 0) await S.runSettled(world, b, editItem('l2', { name: `B-${minute}` }));
      await world.clock.advance(60000);
    }
    expect(net.log.slice(hiddenAt).filter((e) => e.page === a.id)).toEqual([]);
    expect(cloudNames(world)).toEqual(['A-before-hide', 'B-10']);
    expect(isClean(world)).toBe(true);
    const shownAt = net.log.length;

    a.show();
    await world.clock.advance(S.DEBOUNCE_MS * 3);
    await idle(world, [a, b]);
    expect(net.ops(a.id, shownAt)).toEqual([]); // nothing left to upload, a Known baseline: no pull
    expect(json(a, 'LithiumStore.snapshot().cid')).toBe(storedRecord(world).cid);

    // Both edit at once right after: one upload after the other.
    await Promise.all([
      S.runSettled(world, a, editItem('l1', { name: 'A-after' })),
      S.runSettled(world, b, editItem('l2', { name: 'B-after' })),
    ]);
    await world.clock.advance(S.DEBOUNCE_MS * 3);
    await idle(world, [a, b]);

    expect(cloudNames(world)).toEqual(['A-after', 'B-after']);
    expect(conflictOf(a)).toBeNull();
    expect(conflictOf(b)).toBeNull();
    expect(net.maxConcurrentPatches).toBe(1);
    expect(isClean(world)).toBe(true);
  });
});
