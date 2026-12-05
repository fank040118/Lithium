import { describe, it, expect, afterEach, vi } from 'vitest';
import { createWorld } from './helpers/world.js';
import { seedStoreRecords, authRecord } from './helpers/seedStoreRecords.js';
import { STORE_SCRIPTS } from './helpers/loadStoreModule.js';
import * as S from './characterization/support.js';

// Stage 2 Task 15: two- and three-page scenarios against the real lock broker (stage-0 world, real
// newtab scripts unless noted): K1 / K2 (spec §10.3 "双页场景", §4.7), P-M3, A3 (R4-I2), R4-I5,
// degradation (§4.4 降级: broker gone, lock busy) and R-LOCK8 (§11).
// Not repeated here (already covered elsewhere): K1 for the non-item entries (engines, clocks, grid,
// wallpaper effects) in test/app.commit-entries.test.js "non-item write entries keep another page's
// concurrent change"; the fork classification on one page in test/store.events.test.js "fork
// detection (D29)"; the broker's own data + sync concurrency on bare ports in
// test/background.broker.test.js; the lock client's degradation units in
// test/store.lock-client.test.js.

// The scenarios run tens of fake seconds each; leave headroom for a loaded machine.
vi.setConfig({ testTimeout: 30000 });

const L1 = { id: 'l1', type: 'link', name: 'One', url: 'https://one.example/', size: '1x1' };
const L2 = { id: 'l2', type: 'link', name: 'Two', url: 'https://two.example/', size: '1x1' };

const stored = (world) => world.storage.dump().lithium_data;
const item = (world, id) => stored(world).fields.items.find((i) => i.id === id);
const json = (page, code) => JSON.parse(page.run(`JSON.stringify(${code})`));
const params = (page) => json(page, 'LITHIUM_LOCK_PARAMS');
const localWritesOf = (world, from = 0) => world.storage.writes.slice(from).filter((w) => w.area === 'local');

// Advances the world clock in small steps until every promise settled; returns their values.
async function settle(world, promises, { stepMs = 10, maxMs = 120000 } = {}) {
  const out = promises.map(() => ({ done: false }));
  promises.forEach((p, i) => {
    Promise.resolve(p).then((value) => { out[i] = { done: true, value }; }, (error) => { out[i] = { done: true, error }; });
  });
  for (let waited = 0; out.some((r) => !r.done) && waited < maxMs; waited += stepMs) await world.clock.advance(stepMs);
  const stuck = out.findIndex((r) => !r.done);
  if (stuck >= 0) throw new Error(`settle: promise #${stuck} did not settle within ${maxMs} ms`);
  for (const r of out) if (r.error) throw r.error;
  return out.map((r) => r.value);
}

// Records the store's fork events and the toasts a page shows.
function watch(page) {
  page.run(`globalThis.__forks = [];
    globalThis.__toasts = [];
    LithiumStore.subscribe((e) => { if (e.type === 'fork') __forks.push(e); });
    (() => {
      const show = showToast;
      showToast = (message, variant) => { __toasts.push([message, variant]); return show(message, variant); };
    })();`);
  return page;
}

const editItem = (id, patch) => `runCommit(LithiumMutations.setItemFields(${JSON.stringify(id)}, ${JSON.stringify(patch)}))`;

let worlds = [];
afterEach(() => {
  for (const world of worlds.splice(0)) world.assertNoErrors();
  S.assertWorldsClean();
});

// Signed-out newtab pages over a valid record holding L1 and L2. `incognito`: one flag per page.
async function newtabPages({ storageMode = 'chrome', incognito = [false, false] } = {}) {
  const world = createWorld({ storageMode, seed: `multipage-${storageMode}` });
  worlds.push(world);
  world.storage.seed(seedStoreRecords({ ...S.docFields([L1, L2]) }));
  const pages = [];
  for (const flag of incognito) pages.push(watch(await world.openPage({ incognito: flag })));
  await world.clock.advance(100);
  return { world, pages };
}

describe.each([
  ['Chrome', 'chrome', [false, false]],
  // D27, R3-I6: a Firefox private page shares the broker and storage.local with a normal page.
  ['Firefox, the second page private', 'firefox', [false, true]],
])('K1: concurrent edits on two pages (%s; spec §4.7)', (_label, storageMode, incognito) => {
  // Each page hears the other's write only after it has committed its own (T4: event delivery is not
  // ordered with the lock), so the second committer's cached snapshot is stale: only the locked read
  // keeps the first edit.
  const slowEvents = (world, pages) => { for (const page of pages) world.storage.delayEvents(page.id, 1000); };

  it('different items, and different fields of one item: both edits kept', async () => {
    const { world, pages: [a, b] } = await newtabPages({ storageMode, incognito });
    if (incognito[1]) expect(b.window.browser.extension.inIncognitoContext).toBe(true);
    slowEvents(world, [a, b]);

    const first = await settle(world, [a.run(editItem('l1', { name: 'FromA' })), b.run(editItem('l2', { name: 'FromB' }))]);
    const second = await settle(world, [
      a.run(editItem('l1', { name: 'NameFromA' })),
      b.run(editItem('l1', { url: 'https://from-b.example/' })),
    ]);

    await world.clock.advance(1500);
    expect([...first, ...second].map((r) => r.status)).toEqual(['ok', 'ok', 'ok', 'ok']);
    expect(item(world, 'l1')).toMatchObject({ name: 'NameFromA', url: 'https://from-b.example/' });
    expect(item(world, 'l2')).toMatchObject({ name: 'FromB' });
    for (const page of [a, b]) {
      expect(json(page, 'LithiumStore.snapshot().cid')).toBe(stored(world).cid);
      expect(json(page, '__forks')).toEqual([]);
    }
  });

  it('the same field on both pages: the later commit wins, nothing is reported as a fork', async () => {
    const { world, pages: [a, b] } = await newtabPages({ storageMode, incognito });
    slowEvents(world, [a, b]);

    const [ra, rb] = await settle(world, [a.run(editItem('l1', { name: 'FromA' })), b.run(editItem('l1', { name: 'FromB' }))]);

    await world.clock.advance(1500);
    expect([ra.status, rb.status]).toEqual(['ok', 'ok']);
    expect(Math.abs(ra.rev - rb.rev)).toBe(1);
    const later = ra.rev > rb.rev ? 'FromA' : 'FromB';
    expect(item(world, 'l1').name).toBe(later);
    expect(stored(world).cid).toBe((ra.rev > rb.rev ? ra : rb).cid);
    for (const page of [a, b]) {
      expect(json(page, "items.find((i) => i.id === 'l1').name")).toBe(later); // the page follows the store
      expect(json(page, '__forks')).toEqual([]);
    }
  });
});

describe('K2 and P-M3: sequential edits on two pages', () => {
  it('K2: A then B: rev and base are continuous, no fork', async () => {
    const { world, pages: [a, b] } = await newtabPages();
    const seed = stored(world);

    const [ra] = await settle(world, [a.run(editItem('l1', { name: 'FromA' }))]);
    const afterA = stored(world);
    const [rb] = await settle(world, [b.run(editItem('l2', { name: 'FromB' }))]);
    const afterB = stored(world);

    expect([ra.status, rb.status]).toEqual(['ok', 'ok']);
    expect([afterA.rev, afterB.rev]).toEqual([seed.rev + 1, seed.rev + 2]);
    expect([afterA.base, afterB.base]).toEqual([seed.cid, afterA.cid]);
    expect(afterB.anc.slice(0, 3)).toEqual([afterB.cid, afterA.cid, seed.cid]);
    expect([afterA.writer, afterB.writer]).not.toContain(undefined);
    expect(afterA.writer).not.toBe(afterB.writer);
    for (const page of [a, b]) expect(json(page, '__forks')).toEqual([]);
  });

  it('P-M3: the data and its version information go in one set', async () => {
    const { world, pages: [a] } = await newtabPages();
    const before = world.storage.writes.length;

    const [r] = await settle(world, [a.run(editItem('l1', { name: 'FromA' }))]);

    const writes = localWritesOf(world, before);
    expect(r.status).toBe('ok');
    expect(writes).toEqual([expect.objectContaining({ ctxId: a.id, op: 'set', keys: ['lithium_data'] })]);
    expect(stored(world)).toMatchObject({ cid: r.cid, rev: r.rev, anc: expect.arrayContaining([r.cid]) });
    expect(item(world, 'l1').name).toBe('FromA');
  });
});

// A signed-in device whose stored baseline is the cloud's current version and whose record is
// synced (the startup pull takes the fast path); `n` signed-in newtab pages.
async function signedInPages(n) {
  const world = S.newWorld();
  const doc = world.cloud.setDoc(S.UID, S.docFields([L1, L2]));
  world.storage.seed({
    ...S.signedInSeed({ items: [L1, L2], baselineTime: doc.updateTime }),
    ...seedStoreRecords(S.docFields([L1, L2]), { syncedCid: true, baseline: doc.updateTime, baseUid: S.UID }),
  });
  const pages = [];
  for (let i = 0; i < n; i += 1) pages.push(watch(await world.openPage()));
  await world.clock.advance(S.DEBOUNCE_MS * 3);
  return { world, pages };
}

// Starts a commit on `page` and runs deliveries until its lithium_data set has been issued.
// Resolves { result } (the commit's promise, wrapped so awaiting this does not wait for it).
async function issueCommit(world, page, code) {
  const before = world.storage.writes.length;
  const result = page.run(code);
  for (let i = 0; i < 50; i += 1) {
    if (localWritesOf(world, before).some((w) => w.ctxId === page.id && w.keys.includes('lithium_data'))) return { result };
    await world.clock.drainDeliveries();
    await world.clock.advance(0);
  }
  throw new Error(`issueCommit: ${page.id} issued no lithium_data set`);
}

describe('A3: a write landing later than Q after the lease ran out (spec §10.3, R4-I2, D29)', () => {
  it('the third page gets a fork, the overwritten page is told, and the next upload compares first', async () => {
    const { world, pages: [a, b, c] } = await signedInPages(3);
    const { L_MS, Q_MS } = params(a);
    // A's set lands Q + 500 ms after its lease ran out at the broker (L after the grant): past
    // the quiet period, so after B was granted the lock and wrote.
    world.storage.delayNext('set', { commitMs: L_MS + Q_MS + 500 });
    const { result: late } = await issueCommit(world, a, editItem('l1', { name: 'FromA' }));
    a.freeze(); // no heartbeat, no release: the broker revokes after L and waits Q

    const [rb] = await settle(world, [b.run(editItem('l1', { name: 'FromB' }))], { stepMs: 250 });
    expect(rb.status).toBe('ok');
    expect(item(world, 'l1').name).toBe('FromB');
    const requestsAtFork = world.cloud.requests.length;
    await world.clock.advance(600); // A's late set lands over B's record

    expect(item(world, 'l1').name).toBe('FromA');
    expect(stored(world).base).not.toBe(rb.cid);
    const forkOnC = json(c, '__forks');
    expect(forkOnC).toEqual([expect.objectContaining({ overwrittenCid: rb.cid, mine: false })]);
    expect(json(b, '__forks')).toEqual([expect.objectContaining({ overwrittenCid: rb.cid, mine: true })]);
    // The overwritten page tells its user (D29, R5-n4); the third page says nothing.
    const forkedText = b.run("t('store.toast.forked')");
    expect(json(b, '__toasts')).toContainEqual([forkedText, 'error']);
    expect(json(c, '__toasts').some(([m]) => m === forkedText)).toBe(false);

    // B's upload (scheduled by its own commit) runs after the fork: it is compared with the cloud
    // (GET) instead of PATCHed, and the differing content goes to the user as a conflict (D7, D29).
    // Stage 3b A4-3: C schedules an upload of the dirty record too. Stage 4 (A1, S6): the first
    // compare records the pending in the sync record and the other page's upload then stops at its
    // dequeue guard (conflict-pending), so one GET in all (3b: one per page) and one shared pending.
    // Nothing is PATCHed.
    const cloudBefore = world.cloud.getDoc(S.UID);
    await world.clock.advance(S.DEBOUNCE_MS * 3);
    const ops = world.cloud.requests.slice(requestsAtFork).map((r) => r.op);
    expect(ops).toEqual(['GET']);
    expect(json(b, 'fbGetSyncConflict()')).toMatchObject({ trigger: 'upload-compare' });
    expect(json(c, 'fbGetSyncConflict()')).toEqual(json(b, 'fbGetSyncConflict()'));
    expect(world.cloud.getDoc(S.UID)).toEqual(cloudBefore);

    // A wakes up: its write did land (its cid is the current record), so its verdict is ok.
    await a.thaw();
    const [ra] = await settle(world, [late]);
    expect(ra).toMatchObject({ status: 'ok', cid: stored(world).cid });
  });
});

// A store page whose own lock client is captured (as __lockClient) before the store creates it, so a
// test can hold locks the way a sync task or a busy page does (stage 2 production code takes no sync
// lock yet). __portIn lists the type (and deny reason) of every message the client's port receives.
async function storePage(world) {
  const page = await world.openPage({
    scripts: [...STORE_SCRIPTS],
    beforeScripts(window) {
      window.__portIn = [];
      const runtime = window.chrome.runtime;
      const connect = runtime.connect.bind(runtime);
      runtime.connect = (...args) => {
        const port = connect(...args);
        port.onMessage.addListener((m) => window.__portIn.push(m.reason ? `${m.type}:${m.reason}` : m.type));
        return port;
      };
    },
  });
  page.run(`I18N.setLang('zh-CN');
    (() => {
      const real = LithiumLockClient;
      globalThis.LithiumLockClient = Object.freeze({ ...real, create: (opts) => (globalThis.__lockClient = real.create(opts)) });
    })();
    LithiumStore.load();`);
  return page;
}

describe('R4-I5: one page\'s commit and its sync task (different holderIds) run concurrently', () => {
  it('the sync chain\'s data request and a fresh commit are both granted, never denied', async () => {
    const world = createWorld({ seed: 'r4-i5' });
    worlds.push(world);
    world.storage.seed(seedStoreRecords({ ...S.docFields([L1]) }, { syncedCid: true }));
    world.startBackground();
    const a = await storePage(world);
    const b = await storePage(world);
    await world.clock.advance(100);
    const [syncGrant] = await settle(world, [a.run("__lockClient.acquire('sync', { holderId: 'sync-task' }).then((g) => { globalThis.__sync = g; return g.holderId; })")]);
    expect(syncGrant).toBe('sync-task');

    const results = await settle(world, [
      a.run('LithiumStore.updateSync((v) => ({ ...v, syncedCid: null }), { sessionId: LithiumStore.readAuth().sessionId, syncGrant: __sync })'),
      a.run("LithiumStore.commit((d) => { d.items.push({ id: 'a1', type: 'link', name: 'A1', url: 'https://a1.example/', size: '1x1' }); })"),
      b.run("LithiumStore.commit((d) => { d.items.push({ id: 'b1', type: 'link', name: 'B1', url: 'https://b1.example/', size: '1x1' }); })"),
    ]);
    a.run('__sync.release()');
    await world.clock.advance(100);

    expect(results.map((r) => r.status)).toEqual(['ok', 'ok', 'ok']);
    // Never denied: page A was granted sync, then data twice (sync chain + commit), B data once.
    for (const page of [a, b]) expect(json(page, '__portIn').filter((t) => t.startsWith('deny'))).toEqual([]);
    expect(json(a, '__portIn').filter((t) => t === 'grant')).toHaveLength(3);
    expect(json(b, '__portIn').filter((t) => t === 'grant')).toHaveLength(1);
    expect(stored(world).fields.items.map((i) => i.id).sort()).toEqual(['a1', 'b1', 'l1']);
    expect(world.storage.dump().lithium_sync.syncedCid).toBeNull();
  });
});

describe('degradation: the broker cannot start (spec §4.4 降级)', () => {
  it('loaded pages: edits return lock-unavailable with zero writes, and save again once it is back', async () => {
    const { world, pages: [a, b] } = await newtabPages();
    world.blockBackgroundStart();
    world.killBackground();
    const before = world.storage.writes.length;

    const refused = await settle(world, [a.run(editItem('l1', { name: 'FromA' })), b.run(editItem('l2', { name: 'FromB' }))]);

    expect(refused.map((r) => r.status)).toEqual(['lock-unavailable', 'lock-unavailable']);
    for (const page of [a, b]) expect(page.run('LithiumStore.lockState()')).toBe('unavailable');
    expect(localWritesOf(world, before)).toEqual([]);

    world.unblockBackgroundStart();
    await world.clock.advance(35000); // the clients' reconnect backoff
    for (const page of [a, b]) expect(page.run('LithiumStore.lockState()')).toBe('ready');
    const saved = await settle(world, [a.run(editItem('l1', { name: 'FromA' })), b.run(editItem('l2', { name: 'FromB' }))]);
    expect(saved.map((r) => r.status)).toEqual(['ok', 'ok']);
    expect([item(world, 'l1').name, item(world, 'l2').name]).toEqual(['FromA', 'FromB']);
  });

  it('pages loading without a broker are read-only lock-unavailable, write nothing, and load again on recovery', async () => {
    const world = createWorld({ seed: 'degraded-fresh' });
    worlds.push(world);
    world.startBackground();
    world.blockBackgroundStart();
    world.killBackground();
    // A fresh install: the load must write its first record, which needs the data lock.
    const a = watch(await world.openPage());
    const b = watch(await world.openPage());
    await world.clock.advance(15000);

    for (const page of [a, b]) {
      expect(json(page, 'LithiumStore.status()')).toMatchObject({ readOnly: true, readOnlyReason: 'lock-unavailable', canWrite: false });
    }
    const refused = await settle(world, [
      a.run(`runCommit(LithiumMutations.addItem(${JSON.stringify(L1)}))`),
      b.run('runCommit(LithiumMutations.setGridColumns(10))'),
    ]);
    expect(refused.map((r) => r.status)).toEqual(['read-only', 'read-only']);
    expect(localWritesOf(world)).toEqual([]);

    world.unblockBackgroundStart();
    await world.clock.advance(35000);
    for (const page of [a, b]) expect(json(page, 'LithiumStore.status()')).toMatchObject({ readOnly: false, canWrite: true });
    const firstRecord = localWritesOf(world).filter((w) => w.keys.includes('lithium_migration'));
    expect(firstRecord).toHaveLength(1); // one page initialized, the other found its record
    const saved = await settle(world, [b.run('runCommit(LithiumMutations.setGridColumns(10))')]);
    expect(saved[0].status).toBe('ok');
    expect(json(a, 'LithiumStore.snapshot().cid')).toBe(stored(world).cid);
  });
});

describe('degradation: the broker is alive but the lock stays taken (spec §4.4 降级, R4-I6)', () => {
  it('the waiting page gets lock-timeout and is not read-only; it saves once the lock is free', async () => {
    const world = createWorld({ seed: 'busy-lock' });
    worlds.push(world);
    world.storage.seed(seedStoreRecords({ ...S.docFields([L1]) }));
    world.startBackground();
    const a = await storePage(world);
    const b = await storePage(world);
    await world.clock.advance(100);
    // A holds the data lock and keeps heartbeating it, longer than B's waitTimeout.
    await settle(world, [a.run("__lockClient.acquire('data', { holderId: 'busy' }).then((g) => { globalThis.__busy = g; })")]);
    const before = world.storage.writes.length;

    const [r] = await settle(world, [b.run("LithiumStore.commit((d) => { d.grid_columns = 10; })")], { stepMs: 250 });

    expect(r.status).toBe('lock-timeout');
    expect(json(b, 'LithiumStore.status()')).toMatchObject({ readOnly: false, canWrite: true });
    expect(b.run('LithiumStore.lockState()')).toBe('ready');
    expect(localWritesOf(world, before)).toEqual([]);
    a.run('__busy.release()');
    const [again] = await settle(world, [b.run("LithiumStore.commit((d) => { d.grid_columns = 10; })")]);
    expect(again.status).toBe('ok');
    expect(stored(world).fields.grid_columns).toBe(10);
  });
});

describe('R-LOCK8: a set that never settles (spec §11)', () => {
  it('a frozen holder whose set hangs never releases; the next page writes after L + Q, the late landing is a fork', async () => {
    const { world, pages: [a, b] } = await newtabPages();
    const { L_MS, Q_MS } = params(a);
    const hung = world.storage.hangNext('set');
    await issueCommit(world, a, editItem('l1', { name: 'FromA' }));
    a.freeze();
    const start = world.clock.now();

    const [rb] = await settle(world, [b.run(editItem('l1', { name: 'FromB' }))], { stepMs: 250 });

    expect(rb.status).toBe('ok');
    expect(world.clock.now() - start).toBeGreaterThanOrEqual(L_MS + Q_MS);
    expect(item(world, 'l1').name).toBe('FromB');
    hung.commit(); // the hung write lands after all
    await world.clock.advance(10);
    expect(item(world, 'l1').name).toBe('FromA');
    expect(json(b, '__forks')).toEqual([expect.objectContaining({ overwrittenCid: rb.cid, mine: true })]);
  });

  // A LIVE holder keeps heartbeating, so its lease would never run out at the broker: once its set
  // has been in flight for L - delta the lock client stops renewing that grant (ruling R-T15a), the
  // broker expires it L after the last heartbeat that listed it (sent before L - delta) and hands
  // the lock on Q later.
  it('a live holder whose set hangs stops renewing; the next page writes after L + Q, the late landing is a fork', async () => {
    const { world, pages: [a, b] } = await newtabPages();
    const { L_MS, Q_MS, DELTA_MS } = params(a);
    const hung = world.storage.hangNext('set');
    const start = world.clock.now();
    const { result: late } = await issueCommit(world, a, editItem('l1', { name: 'FromA' }));

    const [rb] = await settle(world, [b.run(editItem('l1', { name: 'FromB' }))], { stepMs: 250 });

    expect(rb.status).toBe('ok');
    const waited = world.clock.now() - start;
    expect(waited).toBeGreaterThanOrEqual(L_MS + Q_MS);
    expect(waited).toBeLessThan(L_MS - DELTA_MS + L_MS + Q_MS);
    expect(item(world, 'l1').name).toBe('FromB');
    hung.commit(); // the hung write lands after all
    await world.clock.advance(10);
    expect(item(world, 'l1').name).toBe('FromA');
    expect(json(b, '__forks')).toEqual([expect.objectContaining({ overwrittenCid: rb.cid, mine: true })]);
    // When it finally resolves, A's commit (grant lost meanwhile) goes through the lost-grant
    // verdict: its record is the current one, so ok; B is the page told of the fork.
    hung.resolve();
    const [ra] = await settle(world, [late]);
    expect(ra.status).toBe('ok');
    expect(ra.cid).toEqual(expect.any(String));
    expect(stored(world).cid).toBe(ra.cid);
  });
});

// Addendum B 0.9 (R3-6): "start blank" writes a 'reset' record that chains on the cid it read (base,
// anc, inc kept), so the other page adopts it as an ordinary successor: no fork on either page.
describe('resetToDefaults across pages (addendum B 0.9)', () => {
  it('the reset record chains on the previous cid and other pages see no fork', async () => {
    const { world, pages: [a, b] } = await newtabPages();
    world.storage.seed({ lithium_auth: authRecord({ uid: 'new-uid' }) });
    const prev = stored(world);
    const [r] = await settle(world, [a.run(`LithiumStore.withSyncLock((syncGrant) => LithiumStore.readSyncView().then(({ view }) => LithiumStore.resetToDefaults({
      expectedCid: LithiumStore.snapshot().cid, expectedView: view, sessionId: 'seed-session', uid: 'new-uid', baseline: { kind: 'absent' }, syncGrant,
    }))).then((out) => out.value)`)]);
    await world.clock.advance(100);

    expect(r).toMatchObject({ status: 'ok' });
    const next = stored(world);
    expect(next).toMatchObject({ inc: prev.inc, rev: prev.rev + 1, base: prev.cid, pristine: true });
    expect(next.anc[1]).toBe(prev.cid);
    for (const page of [a, b]) {
      expect(json(page, '__forks')).toEqual([]);
      expect(json(page, 'LithiumStore.snapshot()')).toMatchObject({ cid: next.cid, pristine: true });
    }
  });
});
