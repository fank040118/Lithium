import { describe, it, expect, afterEach, vi } from 'vitest';
import { createWorld } from './helpers/world.js';

// World-based tests boot whole pages; under a loaded machine the 5 s default flakes.
vi.setConfig({ testTimeout: 30000 });

// Page-side lock client (spec 4.4 lease rules 1-3 and 6, 降级, n2, n3, n7; plan stage 2 Task 5),
// loaded into stage-0 world pages next to lock-params.js and talking to the real background.js on
// the fake clock. Each page wraps chrome.runtime so the test sees every message the client sends
// (T.sent) and can hold back acks (T.holdAcks) to cross them with grants.

let world;

afterEach(() => {
  if (world) world.assertNoErrors();
  world = null;
});

const SETUP = `
  globalThis.T = { sent: [], connects: 0, holdAcks: false, held: [], states: [], calls: [], logs: [] };
  globalThis.G = {};
  globalThis.R = {};
  globalThis.F = {};
  const realRuntime = chrome.runtime;
  const spyRuntime = {
    connect(opts) {
      T.connects += 1;
      const conn = T.connects;
      const port = realRuntime.connect(opts);
      return {
        name: port.name,
        onMessage: {
          addListener(fn) {
            port.onMessage.addListener((m) => {
              if (T.holdAcks && m.type === 'ack') { T.held.push(() => fn(m)); return; }
              fn(m);
            });
          },
        },
        onDisconnect: port.onDisconnect,
        postMessage(m) {
          port.postMessage(m);
          T.sent.push({ ...JSON.parse(JSON.stringify(m)), at: performance.now(), conn });
        },
        disconnect() { port.disconnect(); },
      };
    },
  };
  T.releaseHeld = () => { for (const deliver of T.held.splice(0)) deliver(); };
  globalThis.client = LithiumLockClient.create({
    runtime: spyRuntime,
    params: LITHIUM_LOCK_PARAMS,
    pageId: 'PAGE',
    now: () => performance.now(),
    wallNow: () => Date.now(),
    setTimeout: (fn, ms) => setTimeout(fn, ms),
    clearTimeout: (id) => clearTimeout(id),
    log: (...a) => T.logs.push(a.join(' ')),
  });
  client.onStateChange((s) => T.states.push(s));
  globalThis.acq = (name, lock, holderId, opts = {}) => {
    R[name] = { status: 'pending' };
    client.acquire(lock, { holderId, ...opts }).then(
      (g) => { G[name] = g; R[name] = { status: 'granted', grantId: g.grantId, instanceId: g.instanceId, at: performance.now() }; },
      (e) => { R[name] = { status: 'rejected', code: e.code, at: performance.now() }; },
    );
  };
  // A write under the named grants; it stays in flight until F[name]() is called.
  globalThis.W = (name, grantNames) => {
    R[name] = { status: 'pending' };
    client.guardedWrite(grantNames.map((n) => G[n]), () => {
      T.calls.push({ name, at: performance.now() });
      return new Promise((resolve) => { F[name] = resolve; });
    }).then(
      () => { R[name] = { status: 'done' }; },
      (e) => { R[name] = { status: 'rejected', code: e.code }; },
    );
  };
`;

function startWorld(seed) {
  world = createWorld({ seed });
  world.startBackground();
  return world;
}

async function openClientPage() {
  const page = await world.openPage({ scripts: ['lock-params.js', 'store-lock-client.js'] });
  page.run(SETUP);
  return page;
}

// Page-realm values, copied out as plain JSON.
function get(page, expr) {
  return JSON.parse(page.run(`JSON.stringify(${expr})`) ?? 'null');
}

const sent = (page, type) => get(page, 'T.sent').filter((m) => m.type === type);
const result = (page, name) => get(page, `R[${JSON.stringify(name)}]`);
const calls = (page) => get(page, 'T.calls').map((c) => c.name);
const params = () => world.backgroundContext.LITHIUM_LOCK_PARAMS;
const holders = () => world.backgroundContext.lithiumLockBroker.debugState().holders;
const flush = () => world.clock.flush();

async function advanceTo(t) {
  const ms = t - world.clock.now();
  if (ms < 0) throw new Error(`advanceTo: ${t} is in the past (now ${world.clock.now()})`);
  await world.clock.advance(ms);
}

async function acquire(page, name, lock, holderId, opts) {
  page.run(`acq(${JSON.stringify(name)}, ${JSON.stringify(lock)}, ${JSON.stringify(holderId)}${opts ? `, ${opts}` : ''})`);
  await flush();
  return result(page, name);
}

async function write(page, name, grantNames) {
  page.run(`W(${JSON.stringify(name)}, ${JSON.stringify(grantNames)})`);
  await flush();
  return result(page, name);
}

async function finish(page, name) {
  page.run(`F[${JSON.stringify(name)}]()`);
  await flush();
}

describe('A1: no write after the lease ran out', () => {
  for (const [label, order] of [
    ['A (get callback first)', ['storage-resolve', 'port-disconnect']],
    ['B (onDisconnect first)', ['port-disconnect', 'storage-resolve']],
  ]) {
    it(`A1: frozen past L, get callback before onDisconnect, guardedWrite does not call fn and throws lock-lost — order ${label}`, async () => {
      startWorld('a1');
      const { L_MS, Q_MS } = params();
      const a = await openClientPage();
      const b = await openClientPage();
      expect((await acquire(a, 'g', 'data', 'ha')).status).toBe('granted');
      const grantId = result(a, 'g').grantId;

      // A reads, and is frozen before the read comes back; then its port is closed under it.
      a.run(`chrome.storage.local.get('k').then(() => W('w', ['g']))`);
      a.freeze();
      world.runtime.evictPage(a.id);
      await acquire(b, 'gb', 'data', 'hb');
      await world.clock.advance(L_MS + Q_MS + 1000);
      expect(result(b, 'gb').status).toBe('granted');
      expect(holders().data).toBe(result(b, 'gb').grantId);

      await a.thaw({ order });
      await flush();
      expect(result(a, 'w')).toEqual({ status: 'rejected', code: 'lock-lost' });
      expect(calls(a)).toEqual([]);
      expect(get(a, 'G.g.invalidated')).toBe(true);
      expect(world.storage.writes.filter((w) => w.ctxId === a.id && w.area === 'local')).toEqual([]);
      // The broker never heard of a write: B still holds the lock.
      expect(holders().data).toBe(result(b, 'gb').grantId);
      // Lost with its port: nothing to release on a new one.
      expect(sent(a, 'release').map((m) => m.grantId)).not.toContain(grantId);
    });
  }
});

describe('lease bookkeeping (rule 1)', () => {
  it('grant sets lastSentAt to the request send time', async () => {
    startWorld('sent-time');
    const { L_MS, DELTA_MS } = params();
    const a = await openClientPage();
    const b = await openClientPage();
    await acquire(b, 'gb', 'data', 'hb');
    const t0 = world.clock.now();
    await acquire(a, 'g', 'data', 'ha');
    expect(sent(a, 'request').map((m) => m.at)).toEqual([t0]);

    // B holds on (its heartbeats keep the lease) and releases just before A's request is L - delta old.
    await advanceTo(t0 + L_MS - DELTA_MS - 100);
    expect(result(a, 'g').status).toBe('pending');
    b.run('G.gb.release()');
    await flush();
    expect(result(a, 'g')).toMatchObject({ status: 'granted', at: t0 + L_MS - DELTA_MS - 100 });
    expect(a.run('G.g.isValid()')).toBe(true);

    // Counted from the request, not from the grant: 100 ms later the page no longer vouches for it,
    // although the broker's lease (from the grant) has most of L left.
    await advanceTo(t0 + L_MS - DELTA_MS);
    expect(a.run('G.g.isValid()')).toBe(false);
    expect(a.run('G.g.invalidated')).toBe(true);
    await flush();
    expect(sent(a, 'release').map((m) => m.grantId)).toEqual([result(a, 'g').grantId]);
  });

  it('I1: ack for a heartbeat sent while queued does not invalidate a later grant', async () => {
    startWorld('i1-cross');
    const { H_MS } = params();
    const a = await openClientPage();
    const b = await openClientPage();
    await acquire(b, 'gb', 'data', 'hb');
    const t0 = world.clock.now();
    await acquire(a, 'g', 'data', 'ha');

    // A's heartbeat goes out while it is still queued; its ack (validGrantIds: []) is held back
    // until after the grant has arrived.
    a.run('T.holdAcks = true');
    await advanceTo(t0 + H_MS);
    const queuedHb = sent(a, 'heartbeat').at(-1);
    expect(queuedHb).toMatchObject({ at: t0 + H_MS, grantIds: [] });
    expect(get(a, 'T.held.length')).toBe(1);
    b.run('G.gb.release()');
    await flush();
    expect(result(a, 'g').status).toBe('granted');
    a.run('T.holdAcks = false; T.releaseHeld()');
    await flush();

    expect(a.run('G.g.invalidated')).toBe(false);
    expect(a.run('G.g.isValid()')).toBe(true);
    expect(await write(a, 'w', ['g'])).toEqual({ status: 'pending' });
    expect(calls(a)).toEqual(['w']);
    await finish(a, 'w');
    expect(result(a, 'w').status).toBe('done');
    // The next heartbeat lists the grant.
    await advanceTo(t0 + 2 * H_MS);
    expect(sent(a, 'heartbeat').at(-1).grantIds).toEqual([result(a, 'g').grantId]);
  });

  it('I1: invalidation is one-way, a late ack listing the grant does not revive it, grant leaves heartbeats and is released after settle', async () => {
    startWorld('i1-oneway');
    const { H_MS, L_MS, DELTA_MS } = params();
    const a = await openClientPage();
    const t0 = world.clock.now();
    await acquire(a, 'g', 'data', 'ha');
    const grantId = result(a, 'g').grantId;
    await write(a, 'w', ['g']); // in flight until finish()

    // Acks are held back, so lastSentAt stays at the request: the local check fails at L - delta.
    a.run('T.holdAcks = true');
    await advanceTo(t0 + 3 * H_MS);
    expect(sent(a, 'heartbeat').map((m) => m.grantIds)).toEqual([[grantId], [grantId], [grantId]]);
    await advanceTo(t0 + L_MS - DELTA_MS);
    a.run('client.checkAll()');
    expect(a.run('G.g.invalidated')).toBe(true);

    // The held acks all list the grant as valid (the broker never revoked it): no revival.
    a.run('T.holdAcks = false; T.releaseHeld()');
    await flush();
    expect(a.run('G.g.invalidated')).toBe(true);
    expect(a.run('G.g.isValid()')).toBe(false);
    expect(a.run('client.state()')).toBe('ready');

    // Left out of the next heartbeat (another holder's sync grant keeps heartbeats going); not
    // released while its write is in flight.
    await acquire(a, 'o', 'sync', 'other');
    await advanceTo(t0 + 4 * H_MS);
    expect(sent(a, 'heartbeat').at(-1)).toMatchObject({ at: t0 + 4 * H_MS, grantIds: [result(a, 'o').grantId] });
    expect(sent(a, 'release')).toEqual([]);
    expect(holders().data).toBe(grantId);
    await finish(a, 'w');
    expect(sent(a, 'release').map((m) => m.grantId)).toEqual([grantId]);
    expect(holders().data).toBeNull();

    // No self-deadlock: a fresh holder gets the lock at once.
    expect((await acquire(a, 'g2', 'data', 'ha2')).status).toBe('granted');
  });

  it('n2: system suspend advancing only the wall clock invalidates the lease', async () => {
    startWorld('n2');
    const a = await openClientPage();
    await acquire(a, 'g', 'data', 'ha');
    world.clock.suspendSystem(30000); // performance.now() does not move
    expect(a.run('G.g.isValid()')).toBe(false);
    expect(a.run('G.g.invalidated')).toBe(true);
    expect(await write(a, 'w', ['g'])).toEqual({ status: 'rejected', code: 'lock-lost' });
    expect(calls(a)).toEqual([]);

    // Same suspend through checkAll (what the page runs on visibility / pageshow).
    await acquire(a, 'g2', 'data', 'ha2');
    expect(a.run('G.g2.isValid()')).toBe(true);
    world.clock.suspendSystem(30000);
    a.run('client.checkAll()');
    expect(a.run('G.g2.invalidated')).toBe(true);
  });

  it('pre-write heartbeat is sent when the lease is close to expiry', async () => {
    startWorld('prewrite');
    const { L_MS, DELTA_MS, WRITE_ESTIMATE_MS } = params();
    const a = await openClientPage();
    const b = await openClientPage();

    // Well inside the lease: no extra heartbeat, the write goes out at once.
    await acquire(a, 'g0', 'data', 'h0');
    await write(a, 'w0', ['g0']);
    expect(calls(a)).toEqual(['w0']);
    expect(sent(a, 'heartbeat')).toEqual([]);
    await finish(a, 'w0');
    a.run('G.g0.release()');
    await flush();

    // A long wait in the queue: the grant arrives with the request already L - delta - estimate old.
    await acquire(b, 'gb', 'data', 'hb');
    const t0 = world.clock.now();
    await acquire(a, 'g', 'data', 'ha');
    const grantAt = t0 + L_MS - DELTA_MS - WRITE_ESTIMATE_MS + 100;
    await advanceTo(grantAt);
    b.run('G.gb.release()');
    await flush();
    expect(result(a, 'g').status).toBe('granted');

    world.runtime.delayMessages('toPage', 200);
    const before = sent(a, 'heartbeat').length;
    a.run(`W('w', ['g'])`);
    await flush();
    const hb = sent(a, 'heartbeat');
    expect(hb).toHaveLength(before + 1);
    expect(hb.at(-1)).toMatchObject({ at: grantAt, grantIds: [result(a, 'g').grantId] });
    expect(calls(a)).toEqual(['w0']); // waits for the ack
    await world.clock.advance(200);
    expect(calls(a)).toEqual(['w0', 'w']);
    expect(get(a, 'T.calls').at(-1).at).toBe(grantAt + 200);
    world.runtime.delayMessages('toPage', 0);
    await finish(a, 'w');
    expect(result(a, 'w').status).toBe('done');
  });
});

describe('degradation (spec 4.4 降级)', () => {
  it('n7: M consecutive missing acks make the client unavailable', async () => {
    startWorld('n7');
    const { H_MS, M_MISSES } = params();
    expect(M_MISSES).toBe(3);
    const a = await openClientPage();
    const t0 = world.clock.now();
    await acquire(a, 'g', 'data', 'ha');

    // Two acks lost, then one arrives: the count starts over.
    world.runtime.dropNext('toPage', 2);
    await advanceTo(t0 + 4 * H_MS);
    expect(a.run('client.state()')).toBe('ready');
    expect(a.run('G.g.isValid()')).toBe(true);

    // M in a row: unavailable when the M-th miss is counted, at the heartbeat after the M-th lost ack.
    world.runtime.dropNext('toPage', M_MISSES);
    const lastAckedAt = t0 + 4 * H_MS;
    await advanceTo(lastAckedAt + M_MISSES * H_MS - 1);
    expect(a.run('client.state()')).toBe('ready');
    await advanceTo(lastAckedAt + (M_MISSES + 1) * H_MS);
    expect(a.run('client.state()')).toBe('unavailable');
    expect(a.run('G.g.invalidated')).toBe(true);
    expect(await write(a, 'w', ['g'])).toEqual({ status: 'rejected', code: 'lock-lost' });
    expect(calls(a)).toEqual([]);
    expect((await acquire(a, 'g2', 'data', 'h2')).code).toBe('lock-unavailable');

    // Nothing in flight: the reconnect waits for the backoff.
    const downAt = lastAckedAt + (M_MISSES + 1) * H_MS;
    const { RECONNECT_BACKOFF_MS } = params();
    const hellos = () => sent(a, 'hello').map((m) => m.at);
    expect(hellos()).toEqual([t0]);
    await advanceTo(downAt + RECONNECT_BACKOFF_MS[0]);
    expect(hellos()).toEqual([t0, downAt + RECONNECT_BACKOFF_MS[0]]);
    expect(a.run('client.state()')).toBe('ready');
  });

  it('unavailable with a write in flight reconnects at once and reports it, the broker waits for settled', async () => {
    startWorld('n7-unsettled');
    const { H_MS, M_MISSES, L_MS, Q_MS } = params();
    const a = await openClientPage();
    const b = await openClientPage();
    const t0 = world.clock.now();
    await acquire(a, 'd', 'data', 'ha');
    const grantId = result(a, 'd').grantId;

    // M acks lost: unavailable at the heartbeat after the M-th miss window; the client closes its
    // own port and, because a write is in flight, says hello again in the same instant. The write
    // goes out at 2H, so it is younger than L - delta at downAt (an older one would already have
    // taken its grant out of the heartbeats, R-T15a, and no miss would be counted).
    world.runtime.dropNext('toPage', M_MISSES);
    await advanceTo(t0 + 2 * H_MS);
    await write(a, 'w', ['d']); // in flight
    expect(calls(a)).toEqual(['w']);
    const downAt = t0 + (M_MISSES + 1) * H_MS;
    await advanceTo(downAt);
    expect(get(a, 'T.states')).toContain('unavailable');
    const hello = sent(a, 'hello').at(-1);
    expect(hello).toMatchObject({
      at: downAt, unsettled: true, unsettledGrant: { instanceId: result(a, 'd').instanceId, grantId },
    });
    expect(a.run('client.state()')).toBe('ready'); // the broker is alive and welcomed it

    // The broker holds the data lock past the lease's quiet period until `settled`.
    await acquire(b, 'gb', 'data', 'hb');
    const lastListed = t0 + M_MISSES * H_MS; // the last heartbeat reached the broker; its ack was lost
    await advanceTo(lastListed + L_MS + Q_MS + 1000);
    expect(result(b, 'gb').status).toBe('pending');
    const settledAt = world.clock.now();
    await finish(a, 'w');
    expect(sent(a, 'settled').map((m) => [m.at, m.conn])).toEqual([[settledAt, hello.conn]]);
    expect(result(b, 'gb')).toMatchObject({ status: 'granted', at: settledAt });
  });

  it('no welcome within W is unavailable; deny unavailable is unavailable', async () => {
    world = createWorld({ seed: 'no-welcome' });
    world.blockBackgroundStart();
    const a = await openClientPage();
    const { W_MS, RECONNECT_BACKOFF_MS } = a.window.LITHIUM_LOCK_PARAMS; // no background yet
    const t0 = world.clock.now();
    await acquire(a, 'g', 'data', 'ha');
    expect(a.run('client.state()')).toBe('connecting');
    await advanceTo(t0 + W_MS - 1);
    expect(result(a, 'g').status).toBe('pending');
    await advanceTo(t0 + W_MS);
    expect(result(a, 'g')).toMatchObject({ status: 'rejected', code: 'lock-unavailable' });
    expect(a.run('client.state()')).toBe('unavailable');
    expect((await acquire(a, 'g1', 'data', 'h1')).code).toBe('lock-unavailable');

    // Backoff reconnect: once the background can start, the next attempt gets a welcome.
    world.unblockBackgroundStart();
    await advanceTo(t0 + W_MS + RECONNECT_BACKOFF_MS[0]);
    await flush();
    expect(a.run('client.state()')).toBe('ready');
    expect(get(a, 'T.states')).toEqual(['connecting', 'unavailable', 'ready']);

    // The broker cannot persist its lease: it denies with 'unavailable', which is lock-unavailable.
    world.session.failWrites();
    const t1 = world.clock.now();
    await acquire(a, 'g2', 'data', 'h2');
    await advanceTo(t1 + RECONNECT_BACKOFF_MS[0] + RECONNECT_BACKOFF_MS[1]);
    expect(result(a, 'g2')).toMatchObject({ status: 'rejected', code: 'lock-unavailable' });
    expect(a.run('client.state()')).toBe('unavailable');
    world.session.failWrites(0);
    await world.clock.advance(RECONNECT_BACKOFF_MS[0] + W_MS);
    expect(a.run('client.state()')).toBe('ready');
    expect((await acquire(a, 'g3', 'data', 'h3')).status).toBe('granted');
  });

  it('context invalidated is terminal and never retried', async () => {
    startWorld('terminal');
    const a = await openClientPage();
    world.runtime.invalidateContext(a.id);
    expect((await acquire(a, 'g', 'data', 'ha')).code).toBe('lock-unavailable');
    expect(a.run('client.state()')).toBe('terminal');
    await world.clock.advance(120000);
    expect(get(a, 'T.connects')).toBe(1);
    expect((await acquire(a, 'g2', 'data', 'h2')).code).toBe('lock-unavailable');
    expect(get(a, 'T.connects')).toBe(1);

    // Any other connect error is unavailable and retried with backoff.
    const b = await openClientPage();
    const { RECONNECT_BACKOFF_MS } = params();
    world.runtime.connectThrows(new Error('Could not establish connection.'));
    const t0 = world.clock.now();
    expect((await acquire(b, 'g', 'data', 'hb')).code).toBe('lock-unavailable');
    expect(b.run('client.state()')).toBe('unavailable');
    await advanceTo(t0 + RECONNECT_BACKOFF_MS[0] + RECONNECT_BACKOFF_MS[1]);
    expect(get(b, 'T.connects')).toBe(3);
    world.runtime.connectThrows(null);
    await world.clock.advance(RECONNECT_BACKOFF_MS[2]);
    expect(b.run('client.state()')).toBe('ready');
  });

  it('waiting past waitTimeout while the broker is alive is lock-timeout, not unavailable', async () => {
    startWorld('timeout');
    const a = await openClientPage();
    const b = await openClientPage();
    await acquire(b, 'gb', 'data', 'hb');
    const t0 = world.clock.now();
    await acquire(a, 'g', 'data', 'ha', '{ waitTimeout: 30000 }');
    await advanceTo(t0 + 30000 - 1);
    expect(result(a, 'g').status).toBe('pending');
    await advanceTo(t0 + 30000);
    expect(result(a, 'g')).toMatchObject({ status: 'rejected', code: 'lock-timeout' });
    expect(a.run('client.state()')).toBe('ready');
    expect(sent(a, 'cancel').map((m) => m.reqId)).toEqual(sent(a, 'request').map((m) => m.reqId));
    // Withdrawn: B's release does not hand A the lock.
    b.run('G.gb.release()');
    await flush();
    expect(holders().data).toBeNull();
  });

  it('throttled heartbeats (every 60s while hidden) stop writes after the lease expires', async () => {
    startWorld('throttle');
    const { L_MS, Q_MS } = params();
    const a = await openClientPage();
    const b = await openClientPage();
    // The sync path holds both locks under one holderId.
    await acquire(a, 's', 'sync', 'ha');
    await acquire(a, 'd', 'data', 'ha');
    await write(a, 'w0', ['s', 'd']);
    expect(calls(a)).toEqual(['w0']);
    await finish(a, 'w0');

    // Hidden: timers fire at most once a minute (modelled as a page frozen between those runs).
    a.hide();
    a.run(`chrome.storage.local.get('k').then(() => W('w1', ['s', 'd']))`);
    a.freeze();
    await acquire(b, 'gb', 'data', 'hb');
    await world.clock.advance(60000);
    expect(result(b, 'gb').status).toBe('granted'); // after L + Q, A's lease was revoked
    expect(result(b, 'gb').at).toBeGreaterThanOrEqual(L_MS + Q_MS);
    await a.thaw({ order: ['storage-resolve'] });
    await flush();
    expect(result(a, 'w1')).toEqual({ status: 'rejected', code: 'lock-lost' });
    expect(calls(a)).toEqual(['w0']);
    expect(a.run('G.s.invalidated && G.d.invalidated')).toBe(true);
    expect(holders().data).toBe(result(b, 'gb').grantId);
  });
});

describe('rule 3: guardedWrite decides after the pre-write heartbeat (ruling R-T5a)', () => {
  // A grant whose request waited in the queue longer than L - delta arrives already past the local
  // lease; guardedWrite asks the broker before deciding.
  async function longQueuedGrant(seed) {
    startWorld(seed);
    const { L_MS, DELTA_MS } = params();
    const a = await openClientPage();
    const b = await openClientPage();
    await acquire(b, 'gb', 'data', 'hb');
    const t0 = world.clock.now();
    await acquire(a, 'g', 'data', 'ha');
    const grantAt = t0 + L_MS - DELTA_MS + 1000;
    await advanceTo(grantAt);
    b.run('G.gb.release()');
    await flush();
    expect(result(a, 'g')).toMatchObject({ status: 'granted', at: grantAt });
    return { a, b, t0, grantAt };
  }

  it('queued longer than L - delta: the ack lists the grant, the write proceeds', async () => {
    const { a, grantAt } = await longQueuedGrant('r3-ok');
    await write(a, 'w', ['g']);
    const hb = sent(a, 'heartbeat').at(-1);
    expect(hb).toMatchObject({ at: grantAt, grantIds: [result(a, 'g').grantId] });
    expect(get(a, 'T.calls')).toEqual([{ name: 'w', at: grantAt }]);
    await finish(a, 'w');
    expect(result(a, 'w').status).toBe('done');
    expect(a.run('G.g.isValid()')).toBe(true); // lastSentAt moved to the heartbeat
  });

  it('wall clock only advanced past L - delta: the ack lists the grant, the write proceeds', async () => {
    startWorld('r3-wall');
    const a = await openClientPage();
    await acquire(a, 'g', 'data', 'ha');
    world.clock.suspendSystem(30000); // same live broker instance; its monotonic clock stalled too
    const at = world.clock.now();
    await write(a, 'w', ['g']);
    expect(sent(a, 'heartbeat').at(-1)).toMatchObject({ at, grantIds: [result(a, 'g').grantId] });
    expect(calls(a)).toEqual(['w']);
    await finish(a, 'w');
    expect(result(a, 'w').status).toBe('done');
  });

  it('queued longer than L - delta: the ack does not list the grant, lock-lost and no write', async () => {
    const { a, b } = await longQueuedGrant('r3-revoked');
    const { L_MS, Q_MS } = params();
    // A reads and freezes before the write; the broker revokes the untouched lease after L.
    a.run(`chrome.storage.local.get('k').then(() => W('w', ['g']))`);
    a.freeze();
    await acquire(b, 'gb2', 'data', 'hb2');
    await world.clock.advance(L_MS + Q_MS + 1000);
    expect(result(b, 'gb2').status).toBe('granted');
    await a.thaw({ order: ['storage-resolve'] });
    await flush();
    const hb = sent(a, 'heartbeat').at(-1);
    expect(hb.grantIds).toEqual([result(a, 'g').grantId]);
    expect(result(a, 'w')).toEqual({ status: 'rejected', code: 'lock-lost' });
    expect(calls(a)).toEqual([]);
    expect(holders().data).toBe(result(b, 'gb2').grantId);
  });

  it('queued longer than L - delta: no ack before the deadline, lock-lost and no write', async () => {
    const { a, grantAt } = await longQueuedGrant('r3-silent');
    const { L_MS, DELTA_MS } = params();
    a.run('T.holdAcks = true');
    a.run(`W('w', ['g'])`);
    await flush();
    expect(sent(a, 'heartbeat').at(-1).at).toBe(grantAt);
    await advanceTo(grantAt + L_MS - DELTA_MS - 1);
    expect(result(a, 'w').status).toBe('pending');
    await advanceTo(grantAt + L_MS - DELTA_MS);
    expect(result(a, 'w')).toEqual({ status: 'rejected', code: 'lock-lost' });
    expect(calls(a)).toEqual([]);
    // Acks that come back after the deadline change nothing.
    a.run('T.holdAcks = false; T.releaseHeld()');
    await flush();
    expect(a.run('G.g.isValid()')).toBe(false);
    expect(calls(a)).toEqual([]);
  });
});

describe('unsettled writes (rule 6, n3)', () => {
  it('disconnect with an unsettled write reconnects at once and reports unsettledGrant, then settled', async () => {
    startWorld('unsettled');
    const a = await openClientPage();
    await acquire(a, 's', 'sync', 'ha');
    await acquire(a, 'd', 'data', 'ha');
    const oldInstance = result(a, 'd').instanceId;
    await write(a, 'w', ['s', 'd']);
    world.storage.writes.length = 0;

    const killedAt = world.clock.now();
    world.killBackground();
    await flush();
    const hellos = sent(a, 'hello');
    expect(hellos).toHaveLength(2);
    // The data grant is named even though the write also holds the sync grant (m5).
    expect(hellos[1]).toMatchObject({
      at: killedAt,
      unsettled: true,
      unsettledGrant: { instanceId: oldInstance, grantId: result(a, 'd').grantId },
    });
    expect(hellos[0].unsettled).toBe(false);
    expect(a.run('G.d.invalidated && G.s.invalidated')).toBe(true);
    expect(sent(a, 'settled')).toEqual([]);

    await world.clock.advance(1000);
    await finish(a, 'w');
    expect(sent(a, 'settled')).toHaveLength(1);
    expect(sent(a, 'settled')[0].conn).toBe(hellos[1].conn);
    expect(a.run('client.state()')).toBe('ready');
    // Lost grants of the old port are not released on the new one.
    expect(sent(a, 'release')).toEqual([]);
  });

  it('bfcache restore under the same instance reports an unsettled write', async () => {
    startWorld('bfcache');
    const { Q_MS, L_MS, U_MS } = params();
    const a = await openClientPage();
    const b = await openClientPage();
    const t0 = world.clock.now();
    await acquire(a, 'd', 'data', 'ha');
    await write(a, 'w', ['d']);
    const instanceId = result(a, 'd').instanceId;

    // Leaves into bfcache with the write in flight; the broker hears of the disconnect at once.
    await world.clock.advance(1000);
    a.bfcacheLeave();
    await flush();
    await acquire(b, 'gb', 'data', 'hb');
    const restoredAt = t0 + 10000;
    await advanceTo(restoredAt);
    await a.bfcacheRestore();
    await flush();
    const hello = sent(a, 'hello').at(-1);
    expect(hello).toMatchObject({
      at: restoredAt, unsettled: true, unsettledGrant: { instanceId, grantId: result(a, 'd').grantId },
    });

    // The broker now waits for `settled` beyond the lease's quiet period (L + Q from the grant).
    await advanceTo(t0 + L_MS + Q_MS + 1000);
    expect(result(b, 'gb').status).toBe('pending');
    const settledAt = t0 + L_MS + Q_MS + 2000;
    expect(settledAt).toBeLessThan(restoredAt + U_MS);
    await advanceTo(settledAt);
    await finish(a, 'w');
    expect(sent(a, 'settled').map((m) => m.at)).toEqual([settledAt]);
    expect(result(b, 'gb')).toMatchObject({ status: 'granted', at: settledAt });
  });
});

describe('R-LOCK8: a write in flight past L - delta stops renewing its grants (ruling R-T15a)', () => {
  it('the grant leaves the heartbeats at L - delta of the write, the broker hands the lock on after L + Q, release waits for the write', async () => {
    startWorld('rlock8-stop');
    const { H_MS, L_MS, DELTA_MS, Q_MS } = params();
    const a = await openClientPage();
    const b = await openClientPage();
    const t0 = world.clock.now();
    await acquire(a, 'g', 'data', 'ha');
    const grantId = result(a, 'g').grantId;
    await write(a, 'w', ['g']); // hangs until finish()
    const issuedAt = get(a, 'T.calls')[0].at;
    await acquire(b, 'gb', 'data', 'hb');

    // Renewed while the write is younger than L - delta (the page is alive and acked).
    await advanceTo(issuedAt + L_MS - DELTA_MS - 1);
    expect(a.run('G.g.invalidated')).toBe(false);
    const listing = sent(a, 'heartbeat').filter((m) => m.grantIds.includes(grantId));
    expect(listing.map((m) => m.at)).toEqual([t0 + H_MS, t0 + 2 * H_MS, t0 + 3 * H_MS]);

    // At L - delta it is lost locally: no further write goes out on it.
    await advanceTo(issuedAt + L_MS - DELTA_MS);
    expect(a.run('G.g.invalidated')).toBe(true);
    expect(await write(a, 'w2', ['g'])).toEqual({ status: 'rejected', code: 'lock-lost' });
    expect(calls(a)).toEqual(['w']);

    // No heartbeat lists it again; the broker's lease runs out L after the last one that did and
    // the lock goes to B Q later, while A's write is still in flight.
    const lastListed = listing.at(-1).at;
    await advanceTo(lastListed + L_MS + Q_MS - 1);
    expect(result(b, 'gb').status).toBe('pending');
    await advanceTo(lastListed + L_MS + Q_MS);
    expect(result(b, 'gb')).toMatchObject({ status: 'granted', at: lastListed + L_MS + Q_MS });
    expect(sent(a, 'heartbeat').filter((m) => m.grantIds.includes(grantId))).toHaveLength(3);
    expect(sent(a, 'release')).toEqual([]);

    // The write lands; only now is the grant given back (the broker ignores it).
    await finish(a, 'w');
    expect(result(a, 'w')).toEqual({ status: 'done' });
    expect(sent(a, 'release').map((m) => m.grantId)).toEqual([grantId]);
    expect(holders().data).toBe(result(b, 'gb').grantId);
  });

  it('a slow write that settles before L - delta keeps its grant renewed', async () => {
    startWorld('rlock8-slow-ok');
    const { H_MS, L_MS, DELTA_MS } = params();
    const a = await openClientPage();
    const t0 = world.clock.now();
    await acquire(a, 'g', 'data', 'ha');
    const grantId = result(a, 'g').grantId;
    await write(a, 'w', ['g']);
    const issuedAt = get(a, 'T.calls')[0].at;

    await advanceTo(issuedAt + L_MS - DELTA_MS - 1000);
    await finish(a, 'w');
    expect(result(a, 'w')).toEqual({ status: 'done' });
    expect(a.run('G.g.isValid()')).toBe(true);

    // Long after the write's L - delta, the grant is still renewed and usable.
    await advanceTo(t0 + 2 * L_MS);
    expect(a.run('G.g.isValid()')).toBe(true);
    expect(sent(a, 'heartbeat').at(-1)).toMatchObject({ at: t0 + 8 * H_MS, grantIds: [grantId] });
    expect(await write(a, 'w2', ['g'])).toEqual({ status: 'pending' });
    await finish(a, 'w2');
    expect(result(a, 'w2')).toEqual({ status: 'done' });
    expect(sent(a, 'release')).toEqual([]);
    expect(holders().data).toBe(grantId);
  });

  it('a write overdue past L - delta is still reported unsettled on a reconnect, then settled', async () => {
    startWorld('rlock8-unsettled');
    const { L_MS, DELTA_MS } = params();
    const a = await openClientPage();
    await acquire(a, 'd', 'data', 'ha');
    const { grantId, instanceId } = result(a, 'd');
    await write(a, 'w', ['d']);
    const issuedAt = get(a, 'T.calls')[0].at;
    await advanceTo(issuedAt + L_MS - DELTA_MS);
    expect(a.run('G.d.invalidated')).toBe(true);

    const killedAt = world.clock.now();
    world.killBackground();
    await flush();
    const hellos = sent(a, 'hello');
    expect(hellos).toHaveLength(2);
    expect(hellos[1]).toMatchObject({ at: killedAt, unsettled: true, unsettledGrant: { instanceId, grantId } });
    expect(sent(a, 'settled')).toEqual([]);

    await finish(a, 'w');
    expect(sent(a, 'settled')).toHaveLength(1);
    expect(sent(a, 'settled')[0].conn).toBe(hellos[1].conn);
  });
});

describe('lock order and cancellation', () => {
  it('local lock-order assertion rejects without messaging the broker', async () => {
    startWorld('order');
    const a = await openClientPage();
    const b = await openClientPage();
    await acquire(a, 'd', 'data', 'h1');
    const requests = () => sent(a, 'request').length;
    const before = requests();
    // Holding data, the same holder asks for sync, or for data again.
    expect((await acquire(a, 'x1', 'sync', 'h1')).code).toBe('lock-order');
    expect((await acquire(a, 'x2', 'data', 'h1')).code).toBe('lock-order');
    expect(requests()).toBe(before);

    // Queued (not held) sync: the same holder may not ask for data yet (R-T2a), nor for sync again.
    await acquire(b, 'sb', 'sync', 'hb');
    await acquire(a, 's2', 'sync', 'h2');
    expect(result(a, 's2').status).toBe('pending');
    const before2 = requests();
    expect((await acquire(a, 'x3', 'data', 'h2')).code).toBe('lock-order');
    expect((await acquire(a, 'x4', 'sync', 'h2')).code).toBe('lock-order');
    expect(requests()).toBe(before2);

    // Holding sync, the same holder may take data: the one legal pair.
    b.run('G.sb.release()');
    await flush();
    expect(result(a, 's2').status).toBe('granted');
    a.run('G.d.release()');
    await flush();
    expect((await acquire(a, 'd2', 'data', 'h2')).status).toBe('granted');
    // A different holderId on the same page is unaffected.
    expect((await acquire(a, 's3', 'sync', 'h3')).status).toBe('pending');
  });

  it('grant arriving after cancel is released immediately', async () => {
    startWorld('late-grant');
    const a = await openClientPage();
    const b = await openClientPage();
    await acquire(b, 'gb', 'data', 'hb');
    const t0 = world.clock.now();
    await acquire(a, 'g', 'data', 'ha', '{ waitTimeout: 8000 }');

    // B releases 10 ms before A gives up; the grant reaches A 50 ms later, after its cancel.
    await advanceTo(t0 + 8000 - 10);
    world.runtime.delayMessages('toPage', 50);
    b.run('G.gb.release()');
    await flush();
    expect(holders().data).not.toBeNull();
    const lateGrantId = holders().data;
    await advanceTo(t0 + 8000 + 100);
    expect(result(a, 'g')).toMatchObject({ status: 'rejected', code: 'lock-timeout' });
    expect(sent(a, 'cancel')).toHaveLength(1);
    expect(sent(a, 'release').map((m) => m.grantId)).toEqual([lateGrantId]);
    expect(holders().data).toBeNull();
  });

  it('guardedWrite checks every grant in the list', async () => {
    startWorld('every-grant');
    const { L_MS } = params();
    const a = await openClientPage();
    // The sync grant is lost while the page is frozen (broker revokes it after L without heartbeats).
    await acquire(a, 's', 'sync', 'ha');
    a.freeze();
    await world.clock.advance(L_MS + 1000);
    await a.thaw();
    await flush();
    expect(a.run('G.s.invalidated')).toBe(true);
    // Then the data grant is taken under the same holder.
    expect((await acquire(a, 'd', 'data', 'ha')).status).toBe('granted');
    expect(a.run('G.d.isValid()')).toBe(true);

    expect(await write(a, 'w1', ['s', 'd'])).toEqual({ status: 'rejected', code: 'lock-lost' });
    expect(await write(a, 'w2', ['d', 's'])).toEqual({ status: 'rejected', code: 'lock-lost' });
    expect(calls(a)).toEqual([]);
    await write(a, 'w3', ['d']);
    expect(calls(a)).toEqual(['w3']);
    await finish(a, 'w3');
  });
});

describe('queryPage', () => {
  it('is null without a welcomed port (opens none for it), then the broker\'s answer', async () => {
    startWorld('query-page');
    const a = await openClientPage();
    a.run('client.queryPage("PAGE").then((v) => { R.before = v; });');
    await flush();
    expect(result(a, 'before')).toBeNull();
    expect(get(a, 'T.connects')).toBe(0);

    expect((await acquire(a, 'g', 'sync', 'ha')).status).toBe('granted');
    a.run('client.queryPage("PAGE").then((v) => { R.self = v; }); client.queryPage("nobody").then((v) => { R.none = v; });');
    await flush();
    expect(result(a, 'self')).toBe(true);
    expect(result(a, 'none')).toBe(false);
    expect(sent(a, 'page-query').map((m) => m.pageId)).toEqual(['PAGE', 'nobody']);
  });

  it('a query the broker never answers settles null after 1 s, and leaves nothing waiting', async () => {
    startWorld('query-page-timeout');
    const a = await openClientPage();
    expect((await acquire(a, 'g', 'sync', 'ha')).status).toBe('granted');
    expect(get(a, 'client.state()')).toBe('ready');
    world.runtime.dropNext('toBackground', 1);
    a.run('R.q = "pending"; client.queryPage("PAGE").then((v) => { R.q = v; });');
    await flush();
    expect(sent(a, 'page-query')).toHaveLength(1);

    await world.clock.advance(999);
    expect(result(a, 'q')).toBe('pending');
    await world.clock.advance(1);
    expect(result(a, 'q')).toBeNull();
    // Settled once: nothing of it is left to answer later, and the next query is answered as usual.
    a.run('client.queryPage("PAGE").then((v) => { R.next = v; });');
    await flush();
    expect(result(a, 'next')).toBe(true);
    expect(result(a, 'q')).toBeNull();
    expect(get(a, 'client.state()')).toBe('ready');
  });
});
