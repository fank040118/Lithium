import { describe, it, expect, afterEach, vi } from 'vitest';
import { createWorld } from './helpers/world.js';
import { seedStoreRecords } from './helpers/seedStoreRecords.js';
import { STORE_SCRIPTS } from './helpers/loadStoreModule.js';
import * as S from './characterization/support.js';

// Stage 3a: the auth record across pages, against the real lock broker (stage-0 world, store
// scripts only). Task 1 (addendum A1 tests, review m6): two pages completing the auth level at
// once converge on one sessionId.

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
    expect(world.storage.dump().lithium_migration).toMatchObject({ to: 2 });
    expect(a.run('LithiumStore.readAuth().sessionId')).toBe(stored.sessionId);
    expect(b.run('LithiumStore.readAuth().sessionId')).toBe(stored.sessionId);
  });
});
