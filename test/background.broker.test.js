import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it, expect, afterEach } from 'vitest';
import { createWorld } from './helpers/world.js';

// Lock broker protocol, FIFO queues and lock order (spec §4.4, plan stage 2 Task 2), exercised
// through the real background.js in the stage-0 world with bare page ports.

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BACKGROUND_FILE = path.join(ROOT, 'background.js');

let world;

afterEach(() => {
  if (world) world.assertNoErrors();
  world = null;
});

function startWorld() {
  world = createWorld({ seed: 'broker' });
  world.startBackground();
  return world;
}

// A bare port standing in for a page's lock client: records every message the background sends.
function openPort(ctxId) {
  const port = world.runtime.pageApi(ctxId).connect({ name: 'lithium-lock' });
  const inbox = [];
  port.onMessage.addListener((m) => inbox.push(m));
  return {
    port,
    inbox,
    send(type, fields = {}) { port.postMessage({ type, ...fields }); },
    of(type) { return inbox.filter((m) => m.type === type); },
    grantFor(reqId) { return inbox.find((m) => m.type === 'grant' && m.reqId === reqId) || null; },
    denyFor(reqId) { return inbox.find((m) => m.type === 'deny' && m.reqId === reqId) || null; },
  };
}

async function hello(ctxId) {
  const p = openPort(ctxId);
  p.send('hello', { pageId: ctxId, unsettled: false, unsettledGrant: null });
  await world.clock.flush();
  return p;
}

function request(p, reqId, lock, holderId) {
  p.send('request', { reqId, lock, holderId, waitTimeout: 50000 });
}

function debugState() {
  return world.backgroundContext.lithiumLockBroker.debugState();
}

describe('background lock broker: protocol, FIFO and lock order', () => {
  it('grants each lock FIFO across ports', async () => {
    startWorld();
    const a = await hello('page-a');
    const b = await hello('page-b');
    const c = await hello('page-c');
    request(a, 'a1', 'data', 'ha');
    await world.clock.flush();
    request(b, 'b1', 'data', 'hb');
    await world.clock.flush();
    request(c, 'c1', 'data', 'hc');
    await world.clock.flush();

    expect(a.grantFor('a1')).not.toBeNull();
    expect(b.grantFor('b1')).toBeNull();
    expect(c.grantFor('c1')).toBeNull();
    expect(debugState().queues.data).toEqual(['b1', 'c1']);

    a.send('release', { grantId: a.grantFor('a1').grantId });
    await world.clock.flush();
    expect(b.grantFor('b1')).not.toBeNull();
    expect(c.grantFor('c1')).toBeNull();

    b.send('release', { grantId: b.grantFor('b1').grantId });
    await world.clock.flush();
    expect(c.grantFor('c1')).not.toBeNull();

    // The sync lock has its own queue: held data does not block another holder's sync request.
    request(a, 'a2', 'sync', 'ha2');
    await world.clock.flush();
    expect(a.grantFor('a2')).not.toBeNull();
  });

  it('release hands the lock to the next waiter', async () => {
    startWorld();
    const a = await hello('page-a');
    const b = await hello('page-b');
    request(a, 'a1', 'sync', 'ha');
    await world.clock.flush();
    request(b, 'b1', 'sync', 'hb');
    await world.clock.flush();
    const grantA = a.grantFor('a1');
    expect(debugState().holders.sync).toBe(grantA.grantId);
    expect(b.grantFor('b1')).toBeNull();

    a.send('release', { grantId: grantA.grantId });
    await world.clock.flush();
    const grantB = b.grantFor('b1');
    expect(grantB).not.toBeNull();
    expect(debugState().holders.sync).toBe(grantB.grantId);
    expect(debugState().queues.sync).toEqual([]);

    // A second release of the same grant (or an unknown grant) changes nothing.
    a.send('release', { grantId: grantA.grantId });
    a.send('release', { grantId: 'nope:1' });
    await world.clock.flush();
    expect(debugState().holders.sync).toBe(grantB.grantId);
  });

  it('cancel removes a queued request', async () => {
    startWorld();
    const a = await hello('page-a');
    const b = await hello('page-b');
    const c = await hello('page-c');
    request(a, 'a1', 'data', 'ha');
    request(b, 'b1', 'data', 'hb');
    request(c, 'c1', 'data', 'hc');
    await world.clock.flush();
    expect(debugState().queues.data).toEqual(['b1', 'c1']);

    b.send('cancel', { reqId: 'b1' });
    await world.clock.flush();
    expect(debugState().queues.data).toEqual(['c1']);

    a.send('release', { grantId: a.grantFor('a1').grantId });
    await world.clock.flush();
    expect(b.grantFor('b1')).toBeNull();
    expect(c.grantFor('c1')).not.toBeNull();
  });

  it('unknown cancel is ignored', async () => {
    startWorld();
    const a = await hello('page-a');
    const b = await hello('page-b');
    request(a, 'a1', 'data', 'ha');
    request(b, 'b1', 'data', 'hb');
    await world.clock.flush();

    b.send('cancel', { reqId: 'never-sent' });
    // Another port cannot cancel b's request by guessing its reqId.
    a.send('cancel', { reqId: 'b1' });
    // Cancelling a request that was already granted does not release the grant.
    a.send('cancel', { reqId: 'a1' });
    await world.clock.flush();

    expect(debugState().queues.data).toEqual(['b1']);
    expect(debugState().holders.data).toBe(a.grantFor('a1').grantId);
    expect(b.of('deny')).toEqual([]);
  });

  it('same holderId requesting sync while holding data is denied with order', async () => {
    startWorld();
    const a = await hello('page-a');
    request(a, 'a1', 'data', 'h1');
    await world.clock.flush();
    expect(a.grantFor('a1')).not.toBeNull();

    request(a, 'a2', 'sync', 'h1');
    await world.clock.flush();
    expect(a.denyFor('a2')).toEqual({ type: 'deny', reqId: 'a2', reason: 'order' });
    expect(a.grantFor('a2')).toBeNull();
    expect(debugState().queues.sync).toEqual([]);
    expect(debugState().holders.sync).toBeNull();

    // The allowed order (sync, then data) is granted.
    request(a, 'a3', 'sync', 'h2');
    await world.clock.flush();
    request(a, 'a4', 'data', 'h2');
    await world.clock.flush();
    expect(a.grantFor('a3')).not.toBeNull();
    expect(a.denyFor('a4')).toBeNull();
    expect(debugState().queues.data).toEqual(['a4']);
  });

  it('same holderId re-requesting a held lock is denied with order', async () => {
    startWorld();
    const a = await hello('page-a');
    request(a, 'a1', 'data', 'h1');
    request(a, 's1', 'sync', 'h2');
    await world.clock.flush();

    request(a, 'a2', 'data', 'h1');
    request(a, 's2', 'sync', 'h2');
    await world.clock.flush();
    expect(a.denyFor('a2')).toEqual({ type: 'deny', reqId: 'a2', reason: 'order' });
    expect(a.denyFor('s2')).toEqual({ type: 'deny', reqId: 's2', reason: 'order' });
    expect(debugState().queues).toEqual({ data: [], sync: [] });

    // After the release the same holderId may take the lock again.
    a.send('release', { grantId: a.grantFor('a1').grantId });
    await world.clock.flush();
    request(a, 'a3', 'data', 'h1');
    await world.clock.flush();
    expect(a.grantFor('a3')).not.toBeNull();
  });

  // Ruling R-T2a: one outstanding request per (port, holderId) besides "data while holding sync".
  it('same holderId with queued data requesting sync is denied with order', async () => {
    startWorld();
    const w = await hello('page-w');
    const a = await hello('page-a');
    request(w, 'w1', 'data', 'hw');
    request(a, 'a1', 'data', 'h1');
    await world.clock.flush();
    expect(debugState().queues.data).toEqual(['a1']);

    request(a, 'a2', 'sync', 'h1');
    await world.clock.flush();
    expect(a.denyFor('a2')).toEqual({ type: 'deny', reqId: 'a2', reason: 'order' });
    expect(debugState().queues.sync).toEqual([]);
    expect(debugState().holders.sync).toBeNull();
  });

  it('same holderId with queued sync requesting data is denied with order', async () => {
    startWorld();
    const z = await hello('page-z');
    const a = await hello('page-a');
    request(z, 'z1', 'sync', 'hz');
    request(a, 'a1', 'sync', 'h1');
    await world.clock.flush();
    expect(debugState().queues.sync).toEqual(['a1']);

    request(a, 'a2', 'data', 'h1');
    await world.clock.flush();
    expect(a.denyFor('a2')).toEqual({ type: 'deny', reqId: 'a2', reason: 'order' });
    expect(debugState().queues.data).toEqual([]);
    expect(debugState().holders.data).toBeNull();
  });

  it('a queued holder asking for the other lock cannot invert the lock order against another holder', async () => {
    startWorld();
    const w = await hello('page-w');
    const a = await hello('page-a');
    const z = await hello('page-z');
    request(w, 'w1', 'data', 'hw');
    request(a, 'a1', 'data', 'h1'); // queued behind W
    request(z, 'z1', 'sync', 'hz'); // Z holds sync
    await world.clock.flush();
    expect(z.grantFor('z1')).not.toBeNull();

    request(a, 'a2', 'sync', 'h1'); // would later hold data while waiting for Z's sync
    request(z, 'z2', 'data', 'hz'); // legal order: data while holding sync
    await world.clock.flush();
    expect(a.denyFor('a2')).toEqual({ type: 'deny', reqId: 'a2', reason: 'order' });
    expect(z.denyFor('z2')).toBeNull();
    expect(debugState().queues).toEqual({ data: ['a1', 'z2'], sync: [] });

    // W releases: h1 gets data and waits for nothing else; Z gets data once h1 releases.
    w.send('release', { grantId: w.grantFor('w1').grantId });
    await world.clock.flush();
    expect(a.grantFor('a1')).not.toBeNull();
    a.send('release', { grantId: a.grantFor('a1').grantId });
    await world.clock.flush();
    expect(z.grantFor('z2')).not.toBeNull();
    expect(debugState().holders).toEqual({ data: z.grantFor('z2').grantId, sync: z.grantFor('z1').grantId });
  });

  it('a reqId still outstanding on the port is not queued twice', async () => {
    startWorld();
    const w = await hello('page-w');
    const a = await hello('page-a');
    request(w, 'w1', 'data', 'hw');
    request(a, 'r1', 'data', 'h1');
    request(a, 'r1', 'data', 'h2');
    request(w, 'w1', 'sync', 'hw2'); // w1 is already granted on this port
    await world.clock.flush();
    expect(debugState().queues).toEqual({ data: ['r1'], sync: [] });
    expect(a.of('deny')).toEqual([]);
    expect(w.of('grant')).toHaveLength(1);
  });

  it("same holderId on a new port before the old port's disconnect is not denied", async () => {
    startWorld();
    const old = await hello('page-a');
    request(old, 'r1', 'data', 'h1');
    await world.clock.flush();
    expect(old.grantFor('r1')).not.toBeNull();
    const grantedAt = world.clock.now();

    // The page reconnects; its old port's disconnect reaches the background only later.
    world.runtime.delayDisconnect('page-a', 1000);
    old.port.disconnect();
    const fresh = await hello('page-a');
    // Keyed by holderId alone, the old port's held data would make this sync request an order
    // violation; then data under the held sync (the legal order) queues behind the old grant.
    request(fresh, 'r3', 'sync', 'h1');
    await world.clock.flush();
    request(fresh, 'r2', 'data', 'h1');
    await world.clock.flush();
    expect(fresh.denyFor('r2')).toBeNull();
    expect(fresh.denyFor('r3')).toBeNull();
    expect(debugState().queues.data).toEqual(['r2']);
    expect(fresh.grantFor('r3')).not.toBeNull();

    // The old grant was never released: it passes on at max(expiry, disconnect) + Q (Task 3 rule 5).
    const { L_MS, Q_MS } = world.backgroundContext.LITHIUM_LOCK_PARAMS;
    await world.clock.advance(grantedAt + L_MS + Q_MS - world.clock.now());
    expect(fresh.grantFor('r2')).not.toBeNull();
  });

  it('different holderIds on one page get data and sync concurrently', async () => {
    startWorld();
    const a = await hello('page-a');
    request(a, 'r1', 'data', 'edit-1');
    request(a, 'r2', 'sync', 'sync-1');
    await world.clock.flush();
    const data = a.grantFor('r1');
    const sync = a.grantFor('r2');
    expect(data).not.toBeNull();
    expect(sync).not.toBeNull();
    expect(data.grantId).not.toBe(sync.grantId);
    expect(a.of('deny')).toEqual([]);
    expect(debugState().holders).toEqual({ data: data.grantId, sync: sync.grantId });
  });

  it('ack lists every valid grant of the port, empty while only queued', async () => {
    startWorld();
    const a = await hello('page-a');
    const b = await hello('page-b');
    request(a, 'r1', 'data', 'h1');
    request(a, 'r2', 'sync', 'h2');
    request(b, 'q1', 'data', 'hb');
    await world.clock.flush();
    const ids = [a.grantFor('r1').grantId, a.grantFor('r2').grantId];

    // The page lists only one grant: the ack still carries all of the port's valid grants.
    a.send('heartbeat', { hbId: 1, grantIds: [ids[0]] });
    b.send('heartbeat', { hbId: 7, grantIds: [] });
    await world.clock.flush();
    const ackA = a.of('ack').at(-1);
    expect(ackA.hbId).toBe(1);
    expect(ackA.instanceId).toBe(debugState().instanceId);
    expect([...ackA.validGrantIds].sort()).toEqual([...ids].sort());
    expect(b.of('ack').at(-1)).toEqual({ type: 'ack', hbId: 7, instanceId: debugState().instanceId, validGrantIds: [] });

    a.send('release', { grantId: ids[0] });
    a.send('heartbeat', { hbId: 2, grantIds: [ids[1]] });
    await world.clock.flush();
    expect(a.of('ack').at(-1).validGrantIds).toEqual([ids[1]]);
  });

  it("disconnect drops the port's queued requests", async () => {
    startWorld();
    const a = await hello('page-a');
    const b = await hello('page-b');
    const c = await hello('page-c');
    request(a, 'a1', 'data', 'ha');
    request(b, 'b1', 'data', 'hb');
    request(b, 'b2', 'sync', 'hb2');
    request(c, 'c1', 'data', 'hc');
    await world.clock.flush();
    expect(b.grantFor('b2')).not.toBeNull();
    expect(debugState().queues.data).toEqual(['b1', 'c1']);

    b.port.disconnect();
    await world.clock.flush();
    expect(debugState().queues.data).toEqual(['c1']);
    expect(debugState().holders.sync).toBeNull();

    a.send('release', { grantId: a.grantFor('a1').grantId });
    await world.clock.flush();
    expect(c.grantFor('c1')).not.toBeNull();
  });

  it('each instance has a fresh instanceId and grantIds embed it', async () => {
    startWorld();
    const a = await hello('page-a');
    const first = a.of('welcome')[0].instanceId;
    expect(typeof first).toBe('string');
    expect(first.length).toBeGreaterThan(0);
    request(a, 'r1', 'data', 'h1');
    request(a, 'r2', 'sync', 'h2');
    await world.clock.flush();
    const g1 = a.grantFor('r1');
    const g2 = a.grantFor('r2');
    expect(g1.instanceId).toBe(first);
    expect(g1.grantId.startsWith(`${first}:`)).toBe(true);
    expect(g2.grantId.startsWith(`${first}:`)).toBe(true);
    expect(g1.grantId).not.toBe(g2.grantId);
    // Released first: an unreleased data lease would hold the next instance off until it ends (Task 4).
    a.send('release', { grantId: g1.grantId });
    await world.clock.flush();

    world.killBackground();
    world.startBackground();
    const b = await hello('page-b');
    const second = b.of('welcome')[0].instanceId;
    expect(second).not.toBe(first);
    request(b, 'r1', 'data', 'h1');
    await world.clock.flush();
    expect(b.grantFor('r1').instanceId).toBe(second);
    expect(b.grantFor('r1').grantId.startsWith(`${second}:`)).toBe(true);
  });

  // F18: MV3 only wakes a service worker for events whose listeners were registered synchronously in
  // the first run of the script; requests arriving before lithium_lock_state is read only queue.
  it('onConnect is registered synchronously before the session read resolves', async () => {
    world = createWorld({ seed: 'broker' });
    const shim = `
      globalThis.__trace = [];
      const __api = globalThis.browser ?? globalThis.chrome;
      const __addListener = __api.runtime.onConnect.addListener;
      __api.runtime.onConnect.addListener = (fn) => { __trace.push('onConnect.addListener'); __addListener(fn); };
      const __get = __api.storage.session.get;
      let __openGate;
      const __gate = new Promise((resolve) => { __openGate = resolve; });
      globalThis.__releaseSession = () => __openGate();
      __api.storage.session.get = (keys) => { __trace.push('session.get'); return __gate.then(() => __get(keys)); };
    `;
    const source = `${shim}\n${fs.readFileSync(BACKGROUND_FILE, 'utf8')}\n;__trace.push('script-end');`;
    const ctx = world.startBackground({ source, filename: BACKGROUND_FILE });
    const trace = ctx.__trace;
    expect(trace).toContain('onConnect.addListener');
    expect(trace.indexOf('onConnect.addListener')).toBeLessThan(trace.indexOf('script-end'));
    expect(trace.indexOf('onConnect.addListener')).toBeLessThan(trace.indexOf('session.get'));

    // While the read is pending, the connection is served but requests only queue.
    const a = await hello('page-a');
    expect(a.of('welcome')).toHaveLength(1);
    request(a, 'r1', 'data', 'h1');
    request(a, 'r2', 'sync', 'h2');
    await world.clock.flush();
    expect(a.of('grant')).toEqual([]);
    expect(debugState().queues).toEqual({ data: ['r1'], sync: ['r2'] });

    ctx.__releaseSession();
    await world.clock.flush();
    expect(a.grantFor('r1')).not.toBeNull();
    expect(a.grantFor('r2')).not.toBeNull();
  });
});

describe('page-query: whether a page has its port open', () => {
  it('answers live for a page whose port is open, not for a closed or unknown one', async () => {
    startWorld();
    const a = await hello('pa');
    const b = await hello('pb');
    const ask = async (reqId, pageId) => {
      a.send('page-query', { reqId, pageId });
      await world.clock.flush();
      return a.inbox.find((m) => m.type === 'page-answer' && m.reqId === reqId);
    };

    expect(await ask('q1', 'pb')).toEqual({ type: 'page-answer', reqId: 'q1', live: true });
    expect(await ask('q2', 'nobody')).toEqual({ type: 'page-answer', reqId: 'q2', live: false });
    b.port.disconnect();
    await world.clock.flush();
    expect(await ask('q3', 'pb')).toEqual({ type: 'page-answer', reqId: 'q3', live: false });
  });
});
