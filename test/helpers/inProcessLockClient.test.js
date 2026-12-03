import { describe, it, expect } from 'vitest';
import { createInProcessLockClient } from './inProcessLockClient.js';

const macrotask = () => new Promise((resolve) => setTimeout(resolve, 0));
const microtasks = async () => {
  for (let i = 0; i < 10; i += 1) await Promise.resolve();
};

function track(promise) {
  const box = { status: 'pending', value: null, code: null };
  promise.then(
    (value) => { box.status = 'granted'; box.value = value; },
    (err) => { box.status = 'rejected'; box.code = err.code; },
  );
  return box;
}

describe('inProcessLockClient', () => {
  it('grants only after a macrotask', async () => {
    const client = createInProcessLockClient();
    const a = track(client.acquire('data', { holderId: 'h1' }));
    await microtasks();
    expect(a.status).toBe('pending');
    await macrotask();
    await microtasks();
    expect(a.status).toBe('granted');
    expect(a.value).toMatchObject({ lock: 'data', holderId: 'h1', invalidated: false });
    expect(a.value.isValid()).toBe(true);

    // The handoff after a release also waits for a macrotask.
    const b = track(client.acquire('data', { holderId: 'h2' }));
    await macrotask();
    expect(b.status).toBe('pending');
    a.value.release();
    await microtasks();
    expect(b.status).toBe('pending');
    await macrotask();
    await microtasks();
    expect(b.status).toBe('granted');
  });

  it('FIFO per lock', async () => {
    const client = createInProcessLockClient();
    const order = [];
    const boxes = ['h1', 'h2', 'h3'].map((holderId) => {
      const box = track(client.acquire('data', { holderId }));
      box.holderId = holderId;
      return box;
    });
    // The other lock is independent.
    const sync = track(client.acquire('sync', { holderId: 's1' }));
    for (let round = 0; round < 3; round += 1) {
      await macrotask();
      await microtasks();
      const granted = boxes.filter((b) => b.status === 'granted' && !order.includes(b.holderId));
      expect(granted).toHaveLength(1);
      order.push(granted[0].holderId);
      expect(client.grants().map((g) => g.holderId)).toContain(granted[0].holderId);
      granted[0].value.release();
    }
    expect(order).toEqual(['h1', 'h2', 'h3']);
    expect(sync.status).toBe('granted');
  });

  it('forceInvalidate makes guardedWrite throw lock-lost', async () => {
    const client = createInProcessLockClient();
    const a = track(client.acquire('data', { holderId: 'h1' }));
    await macrotask();
    await microtasks();
    const grant = a.value;
    expect(await client.guardedWrite([grant], async () => 'ok')).toBe('ok');

    // Invalidated during a slow write: the write in flight settles, nothing new is written, and the
    // lock passes on only after that write has settled.
    let finish;
    const slow = client.guardedWrite([grant], () => new Promise((resolve) => { finish = resolve; }));
    const next = track(client.acquire('data', { holderId: 'h2' }));
    client.forceInvalidate(grant.grantId);
    expect(grant.invalidated).toBe(true);
    expect(grant.isValid()).toBe(false);
    let called = false;
    await expect(client.guardedWrite([grant], () => { called = true; })).rejects.toMatchObject({ code: 'lock-lost' });
    expect(called).toBe(false);
    await macrotask();
    expect(next.status).toBe('pending');
    finish('done');
    expect(await slow).toBe('done');
    await grant.whenSettled();
    await macrotask();
    await microtasks();
    expect(next.status).toBe('granted');
  });

  it('mirrors the lock-order rule, timeouts and unavailability', async () => {
    const client = createInProcessLockClient();
    const sync = track(client.acquire('sync', { holderId: 'h1' }));
    await macrotask();
    await microtasks();
    // Holding sync, the same holder may take data; holding data it may not take sync.
    const data = track(client.acquire('data', { holderId: 'h1' }));
    await macrotask();
    await microtasks();
    expect(data.status).toBe('granted');
    await expect(client.acquire('sync', { holderId: 'h1' })).rejects.toMatchObject({ code: 'lock-order' });
    await expect(client.acquire('data', { holderId: 'h1' })).rejects.toMatchObject({ code: 'lock-order' });

    // Timeouts on an injected timer (no real sleep): the wait timer fires when the test says so.
    const waitTimers = [];
    const timed = createInProcessLockClient({
      setTimeout: (fn, ms) => (ms === 0 ? setTimeout(fn, 0) : waitTimers.push(fn)),
      clearTimeout: () => {},
    });
    const holder = track(timed.acquire('data', { holderId: 't1' }));
    await macrotask();
    await microtasks();
    expect(holder.status).toBe('granted');
    const waiting = track(timed.acquire('data', { holderId: 't2', waitTimeout: 5 }));
    await macrotask();
    await microtasks();
    expect(waiting.status).toBe('pending');
    waitTimers.at(-1)();
    await microtasks();
    expect(waiting.code).toBe('lock-timeout');

    const states = [];
    client.onStateChange((s) => states.push(s));
    const queued = track(client.acquire('data', { holderId: 'h3' }));
    client.setUnavailable(true);
    await microtasks();
    expect(queued.code).toBe('lock-unavailable');
    expect(sync.value.isValid()).toBe(false);
    await expect(client.acquire('data', { holderId: 'h4' })).rejects.toMatchObject({ code: 'lock-unavailable' });
    client.setUnavailable(false);
    expect(states).toEqual(['unavailable', 'ready']);
    expect(client.grants()).toEqual([]);
  });
});
