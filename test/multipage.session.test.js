import { describe, it, expect, afterEach, vi } from 'vitest';
import { createWorld } from './helpers/world.js';
import { seedStoreRecords } from './helpers/seedStoreRecords.js';
import { STORE_SCRIPTS } from './helpers/loadStoreModule.js';
import * as S from './characterization/support.js';

// Stage 3a: the auth record across pages, against the real lock broker (stage-0 world, store
// scripts only). Task 1 (addendum A1 tests, review m6): two pages completing the auth level at
// once converge on one sessionId. Stage 3b Task 1 (A1 tests): two pages completing level 3 at once
// converge on one lithium_sync.

vi.setConfig({ testTimeout: 30000 });

let worlds = [];
afterEach(() => {
  for (const world of worlds.splice(0)) world.assertNoErrors();
  S.assertWorldsClean();
});

async function storePage(world) {
  const page = await world.openPage({ scripts: [...STORE_SCRIPTS] });
  page.run("I18N.setLang('zh-CN');");
  return page;
}

const json = (page, code) => JSON.parse(page.run(`JSON.stringify(${code})`));

describe('the auth level completion on two pages (A1-2, m6)', () => {
  it('two pages completing the auth level at once converge on one sessionId', async () => {
    const world = createWorld({ seed: 'two-page-auth-level' });
    worlds.push(world);
    world.startBackground();
    const seed = seedStoreRecords();
    seed.lithium_migration = { from: 'v1', to: 1, at: 0 };
    world.storage.seed({
      ...seed, _fb_refresh: 'fake-refresh', _fb_uid: 'u1', _fb_email: 'a@example.test', _fb_email_verified: true,
    });
    const a = await storePage(world);
    const b = await storePage(world);
    a.run('LithiumStore.load().then((s) => { globalThis.S = s; })');
    b.run('LithiumStore.load().then((s) => { globalThis.S = s; })');
    await world.clock.advance(5000);

    expect(json(a, 'S')).toMatchObject({ load: 'ok', pendingInit: null, canWrite: true });
    expect(json(b, 'S')).toMatchObject({ load: 'ok', pendingInit: null, canWrite: true });
    const authWrites = world.storage.writes.filter((w) => w.area === 'local' && w.op === 'set' && w.keys.includes('lithium_auth'));
    expect(authWrites).toHaveLength(1);
    const stored = world.storage.dump().lithium_auth;
    expect(stored).toMatchObject({ uid: 'u1', seq: 1 });
    expect(world.storage.dump().lithium_migration).toMatchObject({ to: 3 });
    expect(a.run('LithiumStore.readAuth().sessionId')).toBe(stored.sessionId);
    expect(b.run('LithiumStore.readAuth().sessionId')).toBe(stored.sessionId);
  });
});

describe('the level-3 completion on two pages (stage 3b A0-2, A1-1b)', () => {
  it('two pages completing level 3 at once converge on one lithium_sync', async () => {
    const world = createWorld({ seed: 'two-page-sync-level' });
    worlds.push(world);
    world.startBackground();
    const raw = '2024-05-01T10:00:00.123456Z';
    const seed = seedStoreRecords({}, { auth: { uid: 'u1', sessionId: 's1' } });
    seed.lithium_migration = { from: 'v1', to: 2, at: 0 };
    world.storage.seed({
      ...seed,
      _fb_cloud_update_time: raw, _fb_cloud_sync_ts: Date.parse('2024-05-01T10:00:00.123Z'), _fb_sync_baseline_uid: 'u1',
      lithium_sync_transit: { schema: 1, syncedCid: 'synced-1', baselineInvalid: false },
    });
    const a = await storePage(world);
    const b = await storePage(world);
    a.run('LithiumStore.load().then((s) => { globalThis.S = s; })');
    b.run('LithiumStore.load().then((s) => { globalThis.S = s; })');
    await world.clock.advance(5000);

    expect(json(a, 'S')).toMatchObject({ load: 'ok', pendingInit: null, canWrite: true });
    expect(json(b, 'S')).toMatchObject({ load: 'ok', pendingInit: null, canWrite: true });
    const syncWrites = world.storage.writes.filter((w) => w.area === 'local' && w.op === 'set' && w.keys.includes('lithium_sync'));
    expect(syncWrites).toHaveLength(1);
    expect(syncWrites[0].keys.sort()).toEqual(['lithium_migration', 'lithium_sync']);
    const view = { baseline: { kind: 'known', raw }, baseUid: 'u1', syncedCid: 'synced-1', pending: null, hold: null, inflight: null };
    expect(world.storage.dump().lithium_sync).toMatchObject({ seq: 1, ...view });
    expect(world.storage.dump().lithium_migration).toMatchObject({ to: 3 });
    for (const page of [a, b]) {
      page.run('LithiumStore.readSyncView().then((r) => { globalThis.V = r.view; })');
      await world.clock.advance(100);
      expect(json(page, 'V')).toEqual(view);
    }
  });
});

// Stage 3a Task 3 (spec §10.3 "等锁期间切号", D8; addendum A3-1): a page's sync task waits for the
// data lock while another page signs out or switches the account. The other page's auth write is
// queued ahead of the task's write; once the task gets the lock, replace's sessionId CAS fails and
// it writes nothing. A commit takes no session and lands as usual. Full newtab pages (firebase.js on
// the real store); a third holder keeps the data lock busy until both writes are queued.

const L1 = { id: 'l1', type: 'link', name: 'One', url: 'https://one.example/', size: '1x1' };
const $ = (page, id) => page.document.getElementById(id);
const stored = (world) => world.storage.dump();

async function signedInNewtabPages(n, { accounts } = {}) {
  const world = S.newWorld(accounts ? { accounts } : {});
  const doc = world.cloud.setDoc(S.UID, S.docFields([L1]));
  world.storage.seed(S.signedInSeed({ items: [L1], baselineTime: doc.updateTime }));
  const pages = [];
  for (let i = 0; i < n; i += 1) pages.push(await world.openPage());
  await world.clock.advance(S.DEBOUNCE_MS * 3);
  return { world, pages };
}

// Another holder (its own lock client on `page`) takes the data lock and keeps it (heartbeating).
async function holdDataLock(world, page) {
  page.run(`globalThis.__holder = LithiumLockClient.create({
    runtime: chrome.runtime, params: LITHIUM_LOCK_PARAMS, pageId: 'holder-page', now: () => performance.now(),
    wallNow: () => Date.now(), setTimeout: (f, ms) => setTimeout(f, ms), clearTimeout: (id) => clearTimeout(id), log: () => {},
  });
  __holder.acquire('data', { holderId: 'busy' }).then((g) => { globalThis.__busy = g; });`);
  await world.clock.advance(200);
  expect(page.run('!!globalThis.__busy')).toBe(true);
  return () => page.run('__busy.release()');
}

// lithium_sync (stage 3b) and the frozen stage-2 keys, which nothing writes past level 3.
const SYNC_KEYS = ['lithium_data', 'lithium_sync', 'lithium_sync_transit', '_fb_cloud_update_time', '_fb_cloud_sync_ts', '_fb_sync_baseline_uid'];
const syncWritesBy = (world, page, from) => world.storage.writes.slice(from)
  .filter((w) => w.area === 'local' && w.ctxId === page.id && w.keys.some((k) => SYNC_KEYS.includes(k)));

describe('waiting for the data lock while the session changes (Task 3, §10.3)', () => {
  afterEach(() => S.assertWorldsClean());

  it.each([
    ['a sign-out', (b) => { $(b, 'sync-logout-btn').click(); }, { signedOut: true }],
    ['an account switch', (b) => { b.run("fbSignIn('b@example.com', 'pw')"); }, { uid: 'uid-b' }],
  ])('sync task whose epoch changes while waiting for the lock exits with zero writes after acquiring it (%s)', async (_, change, authAfter) => {
    const accounts = { 'b@example.com': { password: 'pw', uid: 'uid-b' } };
    const { world, pages: [a, b, holder] } = await signedInNewtabPages(3, { accounts });
    const cloud = world.cloud.setDoc(S.UID, S.docFields(S.CLOUD_ITEMS)); // A's pull would land this
    const release = await holdDataLock(world, holder);
    const sessionBefore = a.run('_sessionId');

    change(b); // B's auth write queues on the data lock first
    await world.clock.advance(300);
    a.run("_runPullTask({ mode: 'forced', trigger: 'manual-pull' }).then((r) => { globalThis.__pull = r; })");
    await world.clock.advance(300); // A's GET is answered; its landing now waits for the lock
    expect(S.requestsOf(world.cloud, 'GET').length).toBeGreaterThan(0);
    expect(a.run('globalThis.__pull')).toBeUndefined();
    const dataBefore = stored(world).lithium_data;
    const from = world.storage.writes.length;

    release();
    await world.clock.advance(S.DEBOUNCE_MS * 3);

    expect(stored(world).lithium_auth).toMatchObject(authAfter);
    expect(a.run('_sessionId')).not.toBe(sessionBefore);
    expect(json(a, 'globalThis.__pull')).toEqual({ applied: false, outcome: 'session-changed' });
    expect(syncWritesBy(world, a, from)).toEqual([]);
    expect(stored(world).lithium_data).toEqual(dataBefore);
    expect(stored(world).lithium_data.fields.items).not.toEqual(S.docFields(S.CLOUD_ITEMS).items);
    expect(cloud.updateTime).toBe(world.cloud.getDoc(S.UID).updateTime);
    expect(S.requestsOf(world.cloud, 'PATCH')).toHaveLength(0);
  });

  it('commit waiting for the data lock is unaffected by a sign-out on another page', async () => {
    const { world, pages: [a, b, holder] } = await signedInNewtabPages(3);
    const release = await holdDataLock(world, holder);

    $(b, 'sync-logout-btn').click(); // queued first
    await world.clock.advance(100);
    a.run('setMainGridColumns(9, true)'); // A's commit queues behind the sign-out
    await world.clock.advance(100);
    expect(stored(world).lithium_data.fields.grid_columns).toBe(8);

    release();
    await world.clock.advance(S.DEBOUNCE_MS * 3);

    expect(stored(world).lithium_auth).toMatchObject({ signedOut: true });
    expect(stored(world).lithium_data.fields.grid_columns).toBe(9);
    for (const page of [a, b]) expect(page.run('fbIsSignedIn()')).toBe(false);
    expect(S.requestsOf(world.cloud, 'PATCH')).toHaveLength(0);
  });
});
