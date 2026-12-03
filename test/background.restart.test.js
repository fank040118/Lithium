import { describe, it, expect, afterEach } from 'vitest';
import { createWorld } from './helpers/world.js';
import { lockPortKit } from './helpers/lockPorts.js';

// Lock broker persistence and background restart (spec §4.4 "后台重启", D28, n1; plan stage 2
// Task 4; rulings F13, R-T3a, R-T4a). The real background.js runs in the stage-0 world: its
// storage.session survives killBackground(), and each startBackground() is a new instance.

let world;
const {
  params, openPort, hello, request, heartbeat, advanceTo, holders, logged,
} = lockPortKit(() => world);

afterEach(() => {
  if (world) world.assertNoErrors();
  world = null;
});

function startWorld({ before } = {}) {
  world = createWorld({ seed: 'restart' });
  if (before) before(world);
  world.startBackground();
  return world;
}

function lockState() {
  return world.session.dump().lithium_lock_state ?? null;
}

function sessionWrites() {
  return world.storage.writes.filter((w) => w.area === 'session').length;
}

function debugState() {
  return world.backgroundContext.lithiumLockBroker.debugState();
}

// A previous instance's lithium_lock_state whose lease runs out `msFromNow` after the current
// wall time (negative: already expired).
function seedLease(w, msFromNow) {
  w.session.seed({
    lithium_lock_state: {
      instanceId: 'old-instance',
      dataLease: { grantId: 'old-instance:7', expiresAtWall: w.clock.wall() + msFromNow },
    },
  });
}

describe('background lock broker: dataLease persistence', () => {
  it('grant is sent only after dataLease is persisted', async () => {
    startWorld();
    const { L_MS } = params();
    const a = await hello('page-a');
    const b = await hello('page-b');
    const atGrant = [];
    a.port.onMessage.addListener((m) => { if (m.type === 'grant') atGrant.push(lockState()); });

    world.session.delayNext('set', { commitMs: 700 });
    const reqAt = world.clock.now();
    const reqWall = world.clock.wall();
    await request(a, 'a1', 'data', 'ha');
    expect(a.grantFor('a1')).toBeNull();
    // While the lease is being written the lock is taken: B is not granted in between.
    await request(b, 'b1', 'data', 'hb');
    await world.clock.advance(699);
    expect(a.grantFor('a1')).toBeNull();
    expect(b.grantFor('b1')).toBeNull();

    await world.clock.advance(1);
    const grant = a.grantFor('a1');
    expect(grant.at).toBe(reqAt + 700);
    expect(atGrant).toEqual([{
      instanceId: grant.instanceId,
      dataLease: { grantId: grant.grantId, expiresAtWall: reqWall + L_MS },
    }]);
    expect(b.grantFor('b1')).toBeNull();

    // The sync lock is not persisted: granted without a session write.
    const writes = sessionWrites();
    const c = await hello('page-c');
    await request(c, 'c1', 'sync', 'hc');
    expect(c.grantFor('c1')).not.toBeNull();
    expect(sessionWrites()).toBe(writes);
  });

  it('grant is withheld when the lease write fails, and retried after a backoff', async () => {
    startWorld();
    const { RECONNECT_BACKOFF_MS } = params();
    const a = await hello('page-a');
    world.session.failWrites(1);
    const t0 = world.clock.now();
    await request(a, 'a1', 'data', 'ha');
    expect(a.grantFor('a1')).toBeNull();
    expect(lockState()).toBeNull();
    expect(debugState().unavailable).toBe(false);
    await advanceTo(t0 + RECONNECT_BACKOFF_MS[0] - 1);
    expect(a.grantFor('a1')).toBeNull();
    await advanceTo(t0 + RECONNECT_BACKOFF_MS[0]);
    expect(a.grantFor('a1').at).toBe(t0 + RECONNECT_BACKOFF_MS[0]);
    expect(lockState().dataLease.grantId).toBe(a.grantFor('a1').grantId);
  });

  it('a grant write that is the limit-th consecutive failure denies the request as unavailable', async () => {
    startWorld();
    const { RECONNECT_BACKOFF_MS, SESSION_FAIL_LIMIT } = params();
    expect(SESSION_FAIL_LIMIT).toBe(3);
    const a = await hello('page-a');
    world.session.failWrites();
    const t0 = world.clock.now();
    await request(a, 'a1', 'data', 'ha');
    const deniedAt = t0 + RECONNECT_BACKOFF_MS[0] + RECONNECT_BACKOFF_MS[1];
    await advanceTo(deniedAt - 1);
    expect(a.denyFor('a1')).toBeNull();
    await advanceTo(deniedAt);
    expect(a.denyFor('a1')).toMatchObject({ reason: 'unavailable', at: deniedAt });
    expect(a.grantFor('a1')).toBeNull();
    expect(debugState().unavailable).toBe(true);
  });

  it('a failed clear of the lease is retried after a backoff', async () => {
    startWorld();
    const { RECONNECT_BACKOFF_MS } = params();
    const a = await hello('page-a');
    await request(a, 'a1', 'data', 'ha');
    const { grantId } = a.grantFor('a1');
    world.session.failWrites(1);
    const t0 = world.clock.now();
    a.send('release', { grantId });
    await world.clock.flush();
    expect(lockState().dataLease.grantId).toBe(grantId);
    await advanceTo(t0 + RECONNECT_BACKOFF_MS[0] - 1);
    expect(lockState().dataLease).not.toBeNull();
    await advanceTo(t0 + RECONNECT_BACKOFF_MS[0]);
    expect(lockState().dataLease).toBeNull();
  });

  it('ack carrying a data grant is sent only after expiresAtWall moves to now + L', async () => {
    startWorld();
    const { L_MS } = params();
    const a = await hello('page-a');
    await request(a, 'a1', 'data', 'ha');
    const grantId = a.grantFor('a1').grantId;

    await world.clock.advance(5000);
    world.session.delayNext('set', { commitMs: 400 });
    const hbAt = world.clock.now();
    const hbWall = world.clock.wall();
    const atAck = [];
    a.port.onMessage.addListener((m) => { if (m.type === 'ack') atAck.push(lockState()); });
    a.send('heartbeat', { hbId: 1, grantIds: [grantId] });
    await world.clock.flush();
    expect(a.of('ack')).toEqual([]);

    await world.clock.advance(400);
    const ack = a.of('ack')[0];
    expect(ack.at).toBe(hbAt + 400);
    expect(ack.validGrantIds).toEqual([grantId]);
    expect(atAck).toEqual([{
      instanceId: ack.instanceId,
      dataLease: { grantId, expiresAtWall: hbWall + L_MS },
    }]);

    // A port holding only the sync lock is acked at once, without a session write.
    const c = await hello('page-c');
    await request(c, 'c1', 'sync', 'hc');
    const writes = sessionWrites();
    const syncAck = await heartbeat(c, 1, [c.grantFor('c1').grantId]);
    expect(syncAck.at).toBe(world.clock.now());
    expect(sessionWrites()).toBe(writes);
  });

  it('acks carrying a data grant within one macrotask share one session write', async () => {
    // Port messages of the world double arrive in separate tasks, so this drives create() directly
    // with a synchronous port.
    startWorld();
    const { LithiumLockBroker } = world.backgroundContext;
    const sets = [];
    let onConnect = null;
    const broker = LithiumLockBroker.create({
      runtime: { onConnect: { addListener: (fn) => { onConnect = fn; } } },
      session: { get: async () => ({}), set: async (items) => { sets.push(items); } },
      now: () => 0,
      wallNow: () => 1000,
      setTimeout: () => 0, // broker timers are intentionally inert: only the ack batching is under test
      clearTimeout: () => {},
      params: params(),
    });
    await broker.start();
    const posted = [];
    const listeners = [];
    onConnect({
      name: 'lithium-lock',
      postMessage: (m) => posted.push(m),
      onMessage: { addListener: (fn) => listeners.push(fn) },
      onDisconnect: { addListener() {} },
    });
    const send = (m) => listeners.forEach((fn) => fn(m));
    const nextTask = () => new Promise((resolve) => { setTimeout(resolve, 0); });

    send({ type: 'hello', pageId: 'p' });
    send({ type: 'request', reqId: 1, lock: 'data', holderId: 'h' });
    await nextTask();
    const { grantId } = posted.find((m) => m.type === 'grant');
    expect(sets).toHaveLength(1);

    send({ type: 'heartbeat', hbId: 1, grantIds: [grantId] });
    send({ type: 'heartbeat', hbId: 2, grantIds: [grantId] });
    expect(posted.filter((m) => m.type === 'ack')).toEqual([]);
    await nextTask();
    expect(sets).toHaveLength(2);
    expect(posted.filter((m) => m.type === 'ack').map((m) => m.hbId)).toEqual([1, 2]);
  });

  it('ack is withheld when the session write fails', async () => {
    startWorld();
    const { H_MS } = params();
    const a = await hello('page-a');
    await request(a, 'a1', 'data', 'ha');
    const grantId = a.grantFor('a1').grantId;
    const persisted = lockState();

    await world.clock.advance(H_MS);
    world.session.failWrites(1);
    expect(await heartbeat(a, 1, [grantId])).toBeUndefined();
    expect(lockState()).toEqual(persisted);
    expect(debugState().unavailable).toBe(false);

    // The next write succeeds: acked again.
    await world.clock.advance(H_MS);
    expect((await heartbeat(a, 2, [grantId])).validGrantIds).toEqual([grantId]);
  });

  it('session writes never reach page storage.local listeners (R5-m5)', async () => {
    startWorld();
    const localEvents = [];
    const areas = [];
    world.storage.api('page-x').local.onChanged.addListener((c) => localEvents.push(c));
    world.storage.api('page-x').onChanged.addListener((c, area) => areas.push(area));
    const a = await hello('page-a');
    await request(a, 'a1', 'data', 'ha');
    const grantId = a.grantFor('a1').grantId;
    await world.clock.advance(1000);
    await heartbeat(a, 1, [grantId]);
    a.send('release', { grantId });
    await world.clock.flush();
    expect(sessionWrites()).toBeGreaterThanOrEqual(3);
    expect(localEvents).toEqual([]);
    expect(new Set(areas)).toEqual(new Set(['session']));
  });

  it('port disconnecting while its grant is being persisted gets no grant and the lock moves on without waiting Q', async () => {
    startWorld();
    const a = await hello('page-a');
    const b = await hello('page-b');
    world.session.delayNext('set', { commitMs: 500 });
    const t0 = world.clock.now();
    await request(a, 'a1', 'data', 'ha');
    await request(b, 'b1', 'data', 'hb');
    await world.clock.advance(100);
    a.port.disconnect();
    await world.clock.flush();

    await advanceTo(t0 + 500);
    expect(a.grantFor('a1')).toBeNull();
    const grantB = b.grantFor('b1');
    expect(grantB).not.toBeNull();
    expect(grantB.at).toBe(t0 + 500);
    expect(lockState().dataLease.grantId).toBe(grantB.grantId);

    // Released with nobody waiting: the lease is cleared.
    b.send('release', { grantId: grantB.grantId });
    await world.clock.flush();
    expect(lockState().dataLease).toBeNull();
  });

  it('dataLease is cleared after revoke + Q with no waiter, next cold start does not wait', async () => {
    startWorld();
    const { L_MS, Q_MS } = params();
    const a = await hello('page-a');
    await request(a, 'a1', 'data', 'ha');
    const grant = a.grantFor('a1');

    // Frozen holder: revoked at grant + L, the lease stays until Q has passed with nobody waiting.
    await advanceTo(grant.at + L_MS);
    expect(holders().data).toBeNull();
    expect(lockState().dataLease.grantId).toBe(grant.grantId);
    await advanceTo(grant.at + L_MS + Q_MS - 1);
    expect(lockState().dataLease).not.toBeNull();
    await advanceTo(grant.at + L_MS + Q_MS);
    expect(lockState().dataLease).toBeNull();

    world.killBackground();
    world.startBackground();
    const b = await hello('page-b');
    const at = world.clock.now();
    await request(b, 'b1', 'data', 'hb');
    expect(b.grantFor('b1')).not.toBeNull();
    expect(b.grantFor('b1').at).toBe(at);
  });
});

describe('background lock broker: restart', () => {
  it('B1 persistence order: new instance first grant >= old page\'s last validity + Q', async () => {
    startWorld();
    const { H_MS, L_MS, Q_MS } = params();
    const a = await hello('page-a');
    // Page-side log: the page's lease runs L from the send time of the request, then of every
    // heartbeat whose ack lists the grant (rule 1; the page's own δ only shortens it).
    const reqSentAt = world.clock.now();
    await request(a, 'a1', 'data', 'ha');
    const { grantId } = a.grantFor('a1');
    let pageValidUntil = reqSentAt + L_MS;
    for (let i = 1; i <= 4; i += 1) {
      await world.clock.advance(H_MS);
      const sentAt = world.clock.now();
      const ack = await heartbeat(a, i, [grantId]);
      if (ack && ack.validGrantIds.includes(grantId)) pageValidUntil = sentAt + L_MS;
    }
    expect(pageValidUntil).toBe(reqSentAt + 4 * H_MS + L_MS);

    await world.clock.advance(2000);
    world.killBackground();
    world.startBackground();
    const b = await hello('page-b');
    await request(b, 'b1', 'data', 'hb');
    await advanceTo(pageValidUntil + Q_MS - 1);
    expect(b.grantFor('b1')).toBeNull();
    await advanceTo(pageValidUntil + Q_MS);
    const grantB = b.grantFor('b1');
    expect(grantB).not.toBeNull();
    expect(grantB.at).toBeGreaterThanOrEqual(pageValidUntil + Q_MS);
    expect(grantB.instanceId).not.toBe(a.grantFor('a1').instanceId);
  });

  it('restart with unexpired lease waits until expiresAtWall + Q', async () => {
    let startAt = 0;
    startWorld({ before: (w) => { startAt = w.clock.now(); seedLease(w, 10000); } });
    const { Q_MS } = params();
    const b = await hello('page-b');
    await request(b, 'b1', 'data', 'hb');
    await advanceTo(startAt + 10000 + Q_MS - 1);
    expect(b.grantFor('b1')).toBeNull();
    await advanceTo(startAt + 10000 + Q_MS);
    expect(b.grantFor('b1')).not.toBeNull();
    expect(b.grantFor('b1').at).toBe(startAt + 10000 + Q_MS);
  });

  it.each([
    ['no lock state', () => {}],
    ['a cleared dataLease', (w) => w.session.seed({ lithium_lock_state: { instanceId: 'old-instance', dataLease: null } })],
    ['a lease expired more than Q ago', (w) => seedLease(w, -10000)],
  ])('restart without lease grants immediately (%s)', async (_label, seed) => {
    startWorld({ before: seed });
    const b = await hello('page-b');
    const at = world.clock.now();
    await request(b, 'b1', 'data', 'hb');
    expect(b.grantFor('b1')).not.toBeNull();
    expect(b.grantFor('b1').at).toBe(at);
  });

  it('restart wait is capped at L + Q when the wall clock was set back (R-T4b)', async () => {
    let startAt = 0;
    startWorld({ before: (w) => { startAt = w.clock.now(); seedLease(w, 10 * 20000); } });
    const { L_MS, Q_MS } = params();
    const a = await hello('page-a');
    const c = await hello('page-c');
    await request(a, 'a1', 'data', 'ha');
    await request(c, 'c1', 'sync', 'hc');
    await advanceTo(startAt + L_MS + Q_MS - 1);
    expect(a.grantFor('a1')).toBeNull();
    expect(c.grantFor('c1')).toBeNull();
    await advanceTo(startAt + L_MS + Q_MS);
    expect(a.grantFor('a1').at).toBe(startAt + L_MS + Q_MS);
    expect(c.grantFor('c1').at).toBe(startAt + L_MS + Q_MS);
  });

  it.each([
    ['an array', []],
    ['an object without dataLease', {}],
    ['a string', 'x'],
    ['a dataLease without expiresAtWall', { instanceId: 'old-instance', dataLease: { grantId: 'g' } }],
  ])('malformed lock state (%s) waits L + Q', async (_label, state) => {
    let startAt = 0;
    startWorld({ before: (w) => { startAt = w.clock.now(); w.session.seed({ lithium_lock_state: state }); } });
    const { L_MS, Q_MS } = params();
    const a = await hello('page-a');
    await request(a, 'a1', 'data', 'ha');
    expect(logged('malformed')).toBe(true);
    await advanceTo(startAt + L_MS + Q_MS - 1);
    expect(a.grantFor('a1')).toBeNull();
    await advanceTo(startAt + L_MS + Q_MS);
    expect(a.grantFor('a1').at).toBe(startAt + L_MS + Q_MS);
  });

  it('restart with an unexpired dataLease withholds the sync lock until expiresAtWall + Q', async () => {
    let startAt = 0;
    startWorld({ before: (w) => { startAt = w.clock.now(); seedLease(w, 10000); } });
    const { Q_MS } = params();
    const c = await hello('page-c');
    await request(c, 'c1', 'sync', 'hc');
    await advanceTo(startAt + 10000 + Q_MS - 1);
    expect(c.grantFor('c1')).toBeNull();
    await advanceTo(startAt + 10000 + Q_MS);
    expect(c.grantFor('c1').at).toBe(startAt + 10000 + Q_MS);
  });

  it('restart without dataLease grants the sync lock immediately', async () => {
    startWorld();
    const c = await hello('page-c');
    const at = world.clock.now();
    await request(c, 'c1', 'sync', 'hc');
    expect(c.grantFor('c1').at).toBe(at);
  });

  it('requests before the session read are only queued', async () => {
    let startAt = 0;
    startWorld({
      before: (w) => { startAt = w.clock.now(); w.session.delayNext('get', { commitMs: 1000 }); },
    });
    const a = await hello('page-a');
    const c = await hello('page-c');
    await request(a, 'a1', 'data', 'ha');
    await request(c, 'c1', 'sync', 'hc');
    await advanceTo(startAt + 999);
    expect(a.grantFor('a1')).toBeNull();
    expect(c.grantFor('c1')).toBeNull();
    expect(debugState().queues).toEqual({ data: ['a1'], sync: ['c1'] });
    await advanceTo(startAt + 1000);
    expect(a.grantFor('a1').at).toBe(startAt + 1000);
    expect(c.grantFor('c1').at).toBe(startAt + 1000);
  });

  it('a rejected read of lithium_lock_state waits L + Q before granting either lock (R-T4a)', async () => {
    let startAt = 0;
    startWorld({ before: (w) => { startAt = w.clock.now(); w.session.failNext('get'); } });
    const { L_MS, Q_MS } = params();
    const a = await hello('page-a');
    const c = await hello('page-c');
    await request(a, 'a1', 'data', 'ha');
    await request(c, 'c1', 'sync', 'hc');
    expect(logged('reading lock state failed')).toBe(true);
    await advanceTo(startAt + L_MS + Q_MS - 1);
    expect(a.grantFor('a1')).toBeNull();
    expect(c.grantFor('c1')).toBeNull();
    await advanceTo(startAt + L_MS + Q_MS);
    expect(a.grantFor('a1').at).toBe(startAt + L_MS + Q_MS);
    expect(c.grantFor('c1').at).toBe(startAt + L_MS + Q_MS);
  });

  // Ruling R-FIN3 (final review lock m5): a session call that never settles is a failure after W.
  it('a start read that never settles counts as failed after W, then waits L + Q', async () => {
    let startAt = 0;
    startWorld({ before: (w) => { startAt = w.clock.now(); w.session.delayNext('get', { commitMs: Infinity }); } });
    const { L_MS, Q_MS, W_MS } = params();
    const a = await hello('page-a');
    await request(a, 'a1', 'data', 'ha');
    await advanceTo(startAt + W_MS - 1);
    expect(logged('reading lock state failed')).toBe(false);
    await advanceTo(startAt + W_MS);
    expect(logged('reading lock state failed')).toBe(true);
    await advanceTo(startAt + W_MS + L_MS + Q_MS - 1);
    expect(a.grantFor('a1')).toBeNull();
    await advanceTo(startAt + W_MS + L_MS + Q_MS);
    expect(a.grantFor('a1').at).toBe(startAt + W_MS + L_MS + Q_MS);
  });

  it('a lease write that never settles counts as failed after W: the grant is retried after a backoff', async () => {
    startWorld();
    const { RECONNECT_BACKOFF_MS, W_MS } = params();
    const a = await hello('page-a');
    world.session.delayNext('set', { commitMs: Infinity });
    const t0 = world.clock.now();
    await request(a, 'a1', 'data', 'ha');
    await advanceTo(t0 + W_MS - 1);
    expect(logged('writing lock state failed')).toBe(false);
    await advanceTo(t0 + W_MS);
    expect(logged('writing lock state failed')).toBe(true);
    expect(a.grantFor('a1')).toBeNull();
    expect(debugState().unavailable).toBe(false);
    await advanceTo(t0 + W_MS + RECONNECT_BACKOFF_MS[0]);
    expect(a.grantFor('a1').at).toBe(t0 + W_MS + RECONNECT_BACKOFF_MS[0]);
    expect(lockState().dataLease.grantId).toBe(a.grantFor('a1').grantId);
  });

  it('consecutive session failures deny with unavailable and suppress welcome, recovery resumes', async () => {
    startWorld();
    const { H_MS, SESSION_FAIL_LIMIT, RECONNECT_BACKOFF_MS } = params();
    const a = await hello('page-a');
    const b = await hello('page-b');
    await request(a, 'a1', 'data', 'ha');
    await request(b, 'b1', 'data', 'hb');
    const grantId = a.grantFor('a1').grantId;

    world.session.failWrites();
    for (let i = 1; i <= SESSION_FAIL_LIMIT; i += 1) {
      await world.clock.advance(H_MS);
      expect(await heartbeat(a, i, [grantId])).toBeUndefined();
      expect(debugState().unavailable).toBe(i === SESSION_FAIL_LIMIT);
    }
    const downAt = world.clock.now();
    expect(b.denyFor('b1')).toMatchObject({ reason: 'unavailable' });
    expect(debugState().queues).toEqual({ data: [], sync: [] });

    // New connections get no welcome; new requests, for either lock, are refused.
    const c = await hello('page-c');
    expect(c.of('welcome')).toEqual([]);
    await request(c, 'c1', 'sync', 'hc');
    expect(c.denyFor('c1')).toMatchObject({ reason: 'unavailable' });

    // Backoff: the first retry still fails, the second succeeds.
    await advanceTo(downAt + RECONNECT_BACKOFF_MS[0]);
    expect(debugState().unavailable).toBe(true);
    world.session.failWrites(0);
    const upAt = downAt + RECONNECT_BACKOFF_MS[0] + RECONNECT_BACKOFF_MS[1];
    await advanceTo(upAt - 1);
    expect(c.of('welcome')).toEqual([]);
    await advanceTo(upAt);
    expect(debugState().unavailable).toBe(false);
    expect(c.of('welcome').map((m) => m.at)).toEqual([upAt]);

    // Back to normal: a's lease is still held, extended again, and handed on at release.
    expect((await heartbeat(a, 99, [grantId])).validGrantIds).toEqual([grantId]);
    await request(c, 'c2', 'data', 'hc');
    a.send('release', { grantId });
    await world.clock.flush();
    expect(c.grantFor('c2')).not.toBeNull();
    expect(lockState().dataLease.grantId).toBe(c.grantFor('c2').grantId);
  });
});

describe('background lock broker: unsettled reports across a restart', () => {
  // A holds the data lock of the old instance (lease persisted at t0 + L); the background dies at
  // t0 + killAfter and A reconnects at once reporting its write still in flight. The hello reaches
  // the new instance before its read of lithium_lock_state has finished (it takes readMs).
  async function restartScenario(grantIdOf, { killAfter = 15000, readMs = 200 } = {}) {
    startWorld();
    const a = await hello('page-a');
    await request(a, 'a1', 'data', 'ha');
    const grantA = a.grantFor('a1');
    const t0 = grantA.at;
    await advanceTo(t0 + killAfter);
    world.killBackground();
    world.session.delayNext('get', { commitMs: readMs });
    world.startBackground();
    const helloAt = world.clock.now();
    const a2 = openPort('page-a');
    a2.send('hello', {
      pageId: 'page-a',
      unsettled: true,
      unsettledGrant: { instanceId: grantA.instanceId, grantId: grantIdOf(grantA) },
    });
    const b = await hello('page-b');
    await request(b, 'b1', 'data', 'hb');
    return { a2, b, t0, helloAt };
  }

  it('restart honours unsettled from a live page for the persisted grant', async () => {
    const { a2, b, t0, helloAt } = await restartScenario((g) => g.grantId);
    const { L_MS, Q_MS, U_MS } = params();
    expect(helloAt + U_MS).toBeGreaterThan(t0 + L_MS + Q_MS + 5000);

    // Past the persisted expiry + Q, B still waits for A's settled.
    await advanceTo(t0 + L_MS + Q_MS + 5000);
    expect(b.grantFor('b1')).toBeNull();
    const settledAt = world.clock.now();
    a2.send('settled');
    await world.clock.flush();
    expect(b.grantFor('b1').at).toBe(settledAt);
  });

  it('the U cap of a report received before the start read counts from the hello', async () => {
    // A slow read, still under W (ruling R-FIN3: a read that takes W counts as failed).
    const { b, t0, helloAt } = await restartScenario((g) => g.grantId, { readMs: 4000 });
    const { L_MS, Q_MS, U_MS } = params();
    expect(helloAt + U_MS).toBeGreaterThan(t0 + L_MS + Q_MS);
    await advanceTo(helloAt + U_MS - 1);
    expect(b.grantFor('b1')).toBeNull();
    await advanceTo(helloAt + U_MS);
    expect(b.grantFor('b1').at).toBe(helloAt + U_MS);
  });

  it('a page disconnecting before the start read still holds the data lock until disconnect + Q', async () => {
    // Killed 1s before the lease ends and the read takes 4s (under W), so the lease wait (t0 + L + Q)
    // is over before the read finishes; only the reporting page's disconnect + Q holds B back.
    const { a2, b, t0 } = await restartScenario((g) => g.grantId, { killAfter: 19000, readMs: 4000 });
    const { L_MS, Q_MS } = params();
    const disconnectAt = t0 + 22000;
    await advanceTo(disconnectAt);
    a2.port.disconnect();
    await world.clock.flush();
    expect(disconnectAt + Q_MS).toBeGreaterThan(t0 + 19000 + 4000);
    expect(disconnectAt + Q_MS).toBeGreaterThan(t0 + L_MS + Q_MS);
    await advanceTo(disconnectAt + Q_MS - 1);
    expect(b.grantFor('b1')).toBeNull();
    await advanceTo(disconnectAt + Q_MS);
    expect(b.grantFor('b1').at).toBe(disconnectAt + Q_MS);
  });

  it('unsettled for an old-instance grant after this instance granted data is only logged', async () => {
    startWorld();
    const b = await hello('page-b');
    const c = await hello('page-c');
    await request(b, 'b1', 'data', 'hb');
    const grantB = b.grantFor('b1');
    expect(grantB).not.toBeNull();
    await hello('page-a', { unsettledGrant: { instanceId: 'old-instance', grantId: 'old-instance:7' } });
    expect(logged('unsettled report after the data lock was regranted')).toBe(true);
    await request(c, 'c1', 'data', 'hc');
    const at = world.clock.now();
    b.send('release', { grantId: grantB.grantId });
    await world.clock.flush();
    expect(c.grantFor('c1').at).toBe(at);
  });

  it('unsettled for an old-instance grant waits up to U when the start read failed', async () => {
    let startAt = 0;
    startWorld({ before: (w) => { startAt = w.clock.now(); w.session.failNext('get'); } });
    const { L_MS, Q_MS, U_MS } = params();
    await advanceTo(startAt + 10000);
    const helloAt = world.clock.now();
    await hello('page-a', { unsettledGrant: { instanceId: 'old-instance', grantId: 'old-instance:7' } });
    const b = await hello('page-b');
    await request(b, 'b1', 'data', 'hb');
    expect(helloAt + U_MS).toBeGreaterThan(startAt + L_MS + Q_MS);
    await advanceTo(helloAt + U_MS - 1);
    expect(b.grantFor('b1')).toBeNull();
    await advanceTo(helloAt + U_MS);
    expect(b.grantFor('b1').at).toBe(helloAt + U_MS);
  });

  it('unsettled for another grant of the old instance is only logged', async () => {
    const { b, t0 } = await restartScenario((g) => `${g.grantId}-earlier`);
    const { L_MS, Q_MS } = params();
    await advanceTo(t0 + L_MS + Q_MS);
    expect(b.grantFor('b1').at).toBe(t0 + L_MS + Q_MS);
    expect(logged('unsettled report for a grant the previous instance had already handed on')).toBe(true);
  });

  it('unsettled hello without unsettledGrant waits up to U (R-T3a)', async () => {
    startWorld();
    const { U_MS } = params();
    const helloAt = world.clock.now();
    await hello('page-a', { unsettled: true });
    expect(logged('unsettled report without unsettledGrant')).toBe(true);
    const b = await hello('page-b');
    await request(b, 'b1', 'data', 'hb');
    await advanceTo(helloAt + U_MS - 1);
    expect(b.grantFor('b1')).toBeNull();
    await advanceTo(helloAt + U_MS);
    expect(b.grantFor('b1').at).toBe(helloAt + U_MS);
  });
});
