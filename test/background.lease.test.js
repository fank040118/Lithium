import { describe, it, expect, afterEach } from 'vitest';
import { createWorld } from './helpers/world.js';

// Lock broker leases (spec §4.4 rules 4–7, n3; plan stage 2 Task 3), exercised through the real
// background.js in the stage-0 world with bare page ports on the fake clock. Heartbeats are sent by
// hand, so a port that sends none stands in for a frozen page.

let world;

afterEach(() => {
  if (world) world.assertNoErrors();
  world = null;
});

function startWorld() {
  world = createWorld({ seed: 'lease' });
  world.startBackground();
  return world;
}

function params() {
  return world.backgroundContext.LITHIUM_LOCK_PARAMS;
}

// A bare port standing in for a page's lock client; every message is stamped with the fake
// monotonic time it arrived at.
function openPort(ctxId) {
  const port = world.runtime.pageApi(ctxId).connect({ name: 'lithium-lock' });
  const inbox = [];
  port.onMessage.addListener((m) => inbox.push({ ...m, at: world.clock.now() }));
  return {
    port,
    inbox,
    send(type, fields = {}) { port.postMessage({ type, ...fields }); },
    of(type) { return inbox.filter((m) => m.type === type); },
    grantFor(reqId) { return inbox.find((m) => m.type === 'grant' && m.reqId === reqId) || null; },
  };
}

async function hello(ctxId, { unsettledGrant = null } = {}) {
  const p = openPort(ctxId);
  p.send('hello', { pageId: ctxId, unsettled: unsettledGrant !== null, unsettledGrant });
  await world.clock.flush();
  return p;
}

async function request(p, reqId, lock, holderId) {
  p.send('request', { reqId, lock, holderId, waitTimeout: 50000 });
  await world.clock.flush();
}

async function heartbeat(p, hbId, grantIds) {
  p.send('heartbeat', { hbId, grantIds });
  await world.clock.flush();
  return p.of('ack').find((m) => m.hbId === hbId);
}

// Advances the fake clock to an absolute monotonic time.
async function advanceTo(t) {
  const ms = t - world.clock.now();
  if (ms < 0) throw new Error(`advanceTo: ${t} is in the past (now ${world.clock.now()})`);
  await world.clock.advance(ms);
}

function holders() {
  return world.backgroundContext.lithiumLockBroker.debugState().holders;
}

function logged(fragment) {
  return world.backgroundLog.some((line) => line.includes(fragment));
}

// Runs `scenario` once per lock: rules 4 and 5 treat the data and the sync lock alike.
async function expiryRegrantsAfterQ(lock) {
  startWorld();
  const { L_MS, Q_MS } = params();
  const a = await hello('page-a');
  const b = await hello('page-b');
  await request(a, 'a1', lock, 'ha');
  await request(b, 'b1', lock, 'hb');
  const grantA = a.grantFor('a1');
  const t0 = grantA.at;

  // A sends no heartbeat (frozen): its lease runs out at grant time + L.
  await advanceTo(t0 + L_MS - 1);
  expect(holders()[lock]).toBe(grantA.grantId);
  await advanceTo(t0 + L_MS);
  expect(holders()[lock]).toBeNull();
  expect((await heartbeat(a, 1, [grantA.grantId])).validGrantIds).toEqual([]);

  // Revoked, but handed on only after the quiet period Q.
  await advanceTo(t0 + L_MS + Q_MS - 1);
  expect(b.grantFor('b1')).toBeNull();
  await advanceTo(t0 + L_MS + Q_MS);
  expect(b.grantFor('b1')).not.toBeNull();
  expect(b.grantFor('b1').at).toBe(t0 + L_MS + Q_MS);

  // A release of the revoked grant is ignored: B keeps the lock.
  a.send('release', { grantId: grantA.grantId });
  await world.clock.flush();
  expect(holders()[lock]).toBe(b.grantFor('b1').grantId);
}

async function disconnectRegrantsAtExpiryPlusQ(lock) {
  startWorld();
  const { L_MS, Q_MS } = params();
  const a = await hello('page-a');
  const b = await hello('page-b');
  await request(a, 'a1', lock, 'ha');
  await request(b, 'b1', lock, 'hb');
  const grantA = a.grantFor('a1');
  const t0 = grantA.at;

  // A heartbeat listing the grant moves the expiry to its arrival + L.
  await advanceTo(t0 + 10000);
  await heartbeat(a, 1, [grantA.grantId]);
  const expiry = t0 + 10000 + L_MS;

  // Disconnected before the expiry, without release: re-granted at max(expiry, disconnect) + Q.
  await advanceTo(t0 + 12000);
  a.port.disconnect();
  await world.clock.flush();
  expect(holders()[lock]).toBeNull();
  await advanceTo(expiry + Q_MS - 1);
  expect(b.grantFor('b1')).toBeNull();
  await advanceTo(expiry + Q_MS);
  expect(b.grantFor('b1')).not.toBeNull();
  expect(b.grantFor('b1').at).toBe(expiry + Q_MS);
}

describe('background lock broker: leases and quiet period', () => {
  it('missing heartbeats revoke data lease after L and regrant only after Q', async () => {
    await expiryRegrantsAfterQ('data');
  });

  it('sync lease expiry regrants only after Q', async () => {
    await expiryRegrantsAfterQ('sync');
  });

  it('sync lock released normally regrants immediately', async () => {
    startWorld();
    const a = await hello('page-a');
    const b = await hello('page-b');
    await request(a, 'a1', 'sync', 'ha');
    await request(b, 'b1', 'sync', 'hb');
    await world.clock.advance(7000);
    const releasedAt = world.clock.now();
    a.send('release', { grantId: a.grantFor('a1').grantId });
    await world.clock.flush();
    expect(b.grantFor('b1')).not.toBeNull();
    expect(b.grantFor('b1').at).toBe(releasedAt);
  });

  it('sync lock disconnect without release regrants at max(expiry, disconnect) + Q', async () => {
    await disconnectRegrantsAtExpiryPlusQ('sync');
  });

  it("sync lock regrant waits for the previous holder's in-flight write (I2, bare ports)", async () => {
    startWorld();
    const { L_MS, Q_MS } = params();
    const commitMs = Q_MS - 500;
    expect(commitMs).toBeLessThan(Q_MS);

    // An observer page records when the write lands (its onChanged event fires on commit).
    const landed = [];
    world.storage.api('observer').onChanged.addListener((changes, area) => {
      if (area === 'local' && changes.i2_probe) landed.push(world.clock.now());
    });

    const a = await hello('page-a');
    const b = await hello('page-b');
    await request(a, 'a1', 'sync', 'ha');
    const grantA = a.grantFor('a1');
    const t0 = grantA.at;
    await advanceTo(t0 + 5000);
    await heartbeat(a, 1, [grantA.grantId]);
    const expiry = t0 + 5000 + L_MS;

    // B's sync task queues behind A.
    await request(b, 'b1', 'sync', 'hb');

    // Just before its lease runs out A sends a write that lands only after the expiry, then freezes
    // (no more heartbeats, no release).
    await advanceTo(expiry - 1000);
    world.storage.delayNext('set', { commitMs });
    world.storage.api('page-a').local.set({ i2_probe: 'A' });
    world.clock.freeze('page-a');
    const landsAt = expiry - 1000 + commitMs;
    expect(landsAt).toBeGreaterThan(expiry);

    await advanceTo(expiry + Q_MS);
    expect(landed).toEqual([landsAt]);
    const grantB = b.grantFor('b1');
    expect(grantB).not.toBeNull();
    // B's decision reads come after A's write: the grant is not earlier than the landing.
    expect(grantB.at).toBeGreaterThanOrEqual(landsAt);
  });

  it('disconnect without release regrants at max(expiry, disconnect) + Q', async () => {
    await disconnectRegrantsAtExpiryPlusQ('data');
  });

  it('disconnect after release regrants immediately', async () => {
    startWorld();
    const a = await hello('page-a');
    const b = await hello('page-b');
    await request(a, 'a1', 'data', 'ha');
    await request(b, 'b1', 'data', 'hb');
    await world.clock.advance(4000);
    const at = world.clock.now();
    a.send('release', { grantId: a.grantFor('a1').grantId });
    a.port.disconnect();
    await world.clock.flush();
    expect(b.grantFor('b1')).not.toBeNull();
    expect(b.grantFor('b1').at).toBe(at);
  });

  it('lease clock starts at grant time even after queueing longer than L', async () => {
    startWorld();
    const { L_MS, Q_MS } = params();
    const a = await hello('page-a');
    const b = await hello('page-b');
    await request(a, 'a1', 'data', 'ha');
    await request(b, 'b1', 'data', 'hb');
    const t0 = a.grantFor('a1').at;

    // A is frozen; B queues for L + Q, longer than a lease.
    await advanceTo(t0 + L_MS + Q_MS);
    const grantB = b.grantFor('b1');
    expect(grantB).not.toBeNull();
    expect(grantB.at - t0).toBeGreaterThan(L_MS);
    // Not revoked on arrival: B's lease runs a full L from the grant.
    expect(holders().data).toBe(grantB.grantId);
    expect((await heartbeat(b, 1, [])).validGrantIds).toEqual([grantB.grantId]);
    await advanceTo(grantB.at + L_MS - 1);
    expect(holders().data).toBe(grantB.grantId);
    await advanceTo(grantB.at + L_MS);
    expect(holders().data).toBeNull();
  });

  it('heartbeats sent while queued do not extend the later grant', async () => {
    startWorld();
    const { L_MS } = params();
    const a = await hello('page-a');
    const b = await hello('page-b');
    await request(a, 'a1', 'data', 'ha');
    await request(b, 'b1', 'data', 'hb');

    // While queued, B heartbeats (no grants to list).
    await world.clock.advance(2000);
    expect((await heartbeat(b, 1, [])).validGrantIds).toEqual([]);
    await world.clock.advance(2000);
    a.send('release', { grantId: a.grantFor('a1').grantId });
    await world.clock.flush();
    const grantB = b.grantFor('b1');
    expect(grantB).not.toBeNull();

    // A heartbeat composed while still queued arrives after the grant: it lists nothing, so it
    // does not count for the grant.
    await advanceTo(grantB.at + 5000);
    expect((await heartbeat(b, 2, [])).validGrantIds).toEqual([grantB.grantId]);
    await advanceTo(grantB.at + L_MS);
    expect(holders().data).toBeNull();
  });

  it('no revocation while the lease is still valid', async () => {
    startWorld();
    const { L_MS, H_MS } = params();
    const a = await hello('page-a');
    const b = await hello('page-b');
    await request(a, 'a1', 'data', 'ha');
    await request(b, 'b1', 'data', 'hb');
    const grantA = a.grantFor('a1');

    // A keeps heartbeating every H for three lease lengths: it is never revoked, B keeps waiting.
    for (let i = 1; i * H_MS <= 3 * L_MS; i += 1) {
      await world.clock.advance(H_MS);
      const ack = await heartbeat(a, i, [grantA.grantId]);
      expect(ack.validGrantIds).toEqual([grantA.grantId]);
    }
    expect(holders().data).toBe(grantA.grantId);
    expect(b.grantFor('b1')).toBeNull();

    // The lease runs a full L past the last listing heartbeat, not a moment less.
    const last = a.of('ack').at(-1).at;
    await advanceTo(last + L_MS - 1);
    expect(holders().data).toBe(grantA.grantId);
  });
});

describe('background lock broker: unsettled writes (same instance)', () => {
  // A holds the data lock and its port drops without release at t0 + 15000 (quiet until
  // t0 + L + Q); the page reconnects at once reporting the write still in flight under that grant.
  async function unsettledScenario() {
    startWorld();
    const a = await hello('page-a');
    const b = await hello('page-b');
    await request(a, 'a1', 'data', 'ha');
    await request(b, 'b1', 'data', 'hb');
    const grantA = a.grantFor('a1');
    const t0 = grantA.at;
    await advanceTo(t0 + 15000);
    a.port.disconnect();
    await world.clock.flush();
    const helloAt = world.clock.now();
    const a2 = await hello('page-a', {
      unsettledGrant: { instanceId: grantA.instanceId, grantId: grantA.grantId },
    });
    return { a2, b, t0, helloAt };
  }

  it('unsettled hello delays the next data grant until settled', async () => {
    const { a2, b, t0 } = await unsettledScenario();
    const { L_MS, Q_MS } = params();

    // Past the quiet period, B still waits for A's settled.
    await advanceTo(t0 + L_MS + Q_MS + 5000);
    expect(b.grantFor('b1')).toBeNull();

    // The sync lock does not wait for unsettled writes.
    const c = await hello('page-c');
    await request(c, 'c1', 'sync', 'hc');
    expect(c.grantFor('c1')).not.toBeNull();

    const settledAt = world.clock.now();
    a2.send('settled');
    await world.clock.flush();
    expect(b.grantFor('b1')).not.toBeNull();
    expect(b.grantFor('b1').at).toBe(settledAt);
  });

  it('unsettled wait is capped at U and logged', async () => {
    const { b, helloAt } = await unsettledScenario();
    const { U_MS } = params();
    await advanceTo(helloAt + U_MS - 1);
    expect(b.grantFor('b1')).toBeNull();
    expect(logged('unsettled wait reached U')).toBe(false);
    await advanceTo(helloAt + U_MS);
    expect(b.grantFor('b1')).not.toBeNull();
    expect(b.grantFor('b1').at).toBe(helloAt + U_MS);
    expect(logged('unsettled wait reached U')).toBe(true);
  });

  it('unsettled for a grant already regranted is only logged', async () => {
    startWorld();
    const { L_MS, Q_MS } = params();
    const a = await hello('page-a');
    const b = await hello('page-b');
    const c = await hello('page-c');
    await request(a, 'a1', 'data', 'ha');
    await request(b, 'b1', 'data', 'hb');
    const grantA = a.grantFor('a1');

    // A's lease runs out and the data lock passes to B before A's report arrives.
    await advanceTo(grantA.at + L_MS + Q_MS);
    expect(b.grantFor('b1')).not.toBeNull();
    a.port.disconnect();
    await world.clock.flush();
    await hello('page-a', { unsettledGrant: { instanceId: grantA.instanceId, grantId: grantA.grantId } });
    expect(logged('unsettled report after the data lock was regranted')).toBe(true);

    // No wait: once B releases, C gets the lock at once.
    await request(c, 'c1', 'data', 'hc');
    await world.clock.advance(1000);
    const at = world.clock.now();
    b.send('release', { grantId: b.grantFor('b1').grantId });
    await world.clock.flush();
    expect(c.grantFor('c1')).not.toBeNull();
    expect(c.grantFor('c1').at).toBe(at);
  });

  it('second disconnect during unsettled wait releases at disconnect + Q', async () => {
    const { a2, b, t0 } = await unsettledScenario();
    const { L_MS, Q_MS } = params();
    const disconnectAt = t0 + L_MS + Q_MS + 2000;
    await advanceTo(disconnectAt);
    a2.port.disconnect();
    await world.clock.flush();
    await advanceTo(disconnectAt + Q_MS - 1);
    expect(b.grantFor('b1')).toBeNull();
    await advanceTo(disconnectAt + Q_MS);
    expect(b.grantFor('b1')).not.toBeNull();
    expect(b.grantFor('b1').at).toBe(disconnectAt + Q_MS);
  });
});
