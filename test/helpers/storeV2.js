import { vi } from 'vitest';
import { createMockChromeStorage } from './mockChromeStorage.js';
import { createInProcessLockClient } from './inProcessLockClient.js';
import { loadStoreModule } from './loadStoreModule.js';

// Shared setup of the stage-2 store write tests (Task 8): the store with the v2 loader on a mock
// storage whose `set` / `remove` calls are observable spies, and an in-process lock client whose
// acquire calls are recorded.

export const NOW = 1_800_000_000_000;
export const link = (over = {}) => ({ id: 'l1', type: 'link', name: 'L', url: 'https://a.test', icon: '', size: '1x1', ...over });
export const defaults = () => globalThis.LithiumNormalize.normalize({}, 'local').fields;
export const record = (over = {}) => ({
  schema: 1, inc: 'inc0', rev: 3, cid: 'c3', base: 'c2', anc: ['c3', 'c2'], pristine: false, editTs: 5,
  writer: 'p', grant: { instanceId: 'i', grantId: 'i:1' }, fields: { ...defaults(), items: [link()] }, ...over,
});

// The lithium_migration marker of a store at the current migration level (stage 3b: 3), so a valid
// record loads on the 'ok' row with zero writes (below the level it completes lithium_auth and
// lithium_sync first).
export const LEVEL = Object.freeze({ from: 'v1', to: 3, at: 1 });

// `initial` with the current-level marker added when it seeds a lithium_data value and no
// lithium_migration of its own (a seed without lithium_data keeps its fresh / migration row).
export function atLevel(initial) {
  return 'lithium_data' in initial && !('lithium_migration' in initial) ? { lithium_migration: LEVEL, ...initial } : initial;
}

// A storage.onChanged double for the mock storage (Task 9): writes through the mock's set / remove
// announce their changes to the listeners (areaName 'local'), after the write committed and before
// its promise resolves to the caller; `fire(changes, areaName)` delivers a hand-made batch.
// `sameValue`: 'chrome' drops unchanged keys from a batch, 'firefox' keeps them (T2).
function attachChangeHub(local, { sameValue = 'chrome' } = {}) {
  // storage.onChanged (every area) and storage.local.onChanged (local only), counted apart so a
  // test can tell how many listeners the store registered.
  const listeners = new Set();
  const localListeners = new Set();
  const eventOf = (set) => ({
    addListener: (fn) => { set.add(fn); },
    removeListener: (fn) => { set.delete(fn); },
    hasListener: (fn) => set.has(fn),
  });
  const fire = (changes, areaName = 'local') => {
    for (const fn of [...listeners]) fn(JSON.parse(JSON.stringify(changes)), areaName);
    if (areaName === 'local') for (const fn of [...localListeners]) fn(JSON.parse(JSON.stringify(changes)));
  };
  const announce = (before, after) => {
    const changes = {};
    for (const key of Object.keys(before)) {
      const oldValue = before[key];
      const newValue = after[key];
      if (sameValue === 'chrome' && JSON.stringify(oldValue) === JSON.stringify(newValue)) continue;
      changes[key] = { oldValue, newValue };
    }
    if (Object.keys(changes).length > 0) queueMicrotask(() => fire(changes));
  };
  const realSet = local.set;
  const realRemove = local.remove;
  local.set = async (values) => {
    const before = await local.get(Object.keys(values));
    const keyed = Object.fromEntries(Object.keys(values).map((k) => [k, before[k]]));
    await realSet(values);
    announce(keyed, await local.get(Object.keys(values)));
  };
  local.remove = async (keys) => {
    const list = Array.isArray(keys) ? keys : [keys];
    const before = await local.get(list);
    await realRemove(keys);
    announce(Object.fromEntries(Object.keys(before).map((k) => [k, before[k]])), {});
  };
  return {
    event: eventOf(listeners), localEvent: eventOf(localListeners), fire,
    listenerCount: () => listeners.size + localListeners.size,
  };
}

// `initial`: storage content. Options: `failures` swaps single storage methods ({ get, set, remove },
// each wrapping the real one), `lockClient` replaces the in-process client, `waitTimeout` for it,
// `onChanged` ('chrome' | 'firefox') gives the storage an onChanged event (attachChangeHub).
// Returns a handle: { store, cs, client, setSpy, removeSpy, acquires, events, writes(), setKeys(i),
// hub (with onChanged) }.
export function bootV2(initial = {}, { failures = {}, lockClient, waitTimeout, onChanged } = {}) {
  const cs = createMockChromeStorage(initial);
  const local = cs.storage.local;
  const hub = onChanged ? attachChangeHub(local, { sameValue: onChanged }) : null;
  const setSpy = vi.fn(failures.set ? (obj) => failures.set(obj, local.set) : local.set);
  const removeSpy = vi.fn(failures.remove ? (keys) => failures.remove(keys, local.remove) : local.remove);
  const getImpl = failures.get ? (keys) => failures.get(keys, (k) => local.get(k)) : (keys) => local.get(keys);
  const area = { get: (keys) => getImpl(keys), set: setSpy, remove: removeSpy };
  const client = lockClient ?? createInProcessLockClient(waitTimeout ? { waitTimeout } : {});
  const acquires = [];
  const realAcquire = client.acquire.bind(client);
  client.acquire = (lock, opts) => {
    acquires.push({ lock, holderId: opts && opts.holderId });
    return realAcquire(lock, opts);
  };
  const storage = hub ? { local: { ...area, onChanged: hub.localEvent }, onChanged: hub.event } : { local: area };
  const store = loadStoreModule({ storage, lockClient: client });
  const events = [];
  store.subscribe((e) => events.push(e));
  return {
    store,
    cs,
    client,
    setSpy,
    removeSpy,
    acquires,
    events,
    // Event names as 'type' or 'type:source'.
    eventNames: () => events.map((e) => (e.source ? `${e.type}:${e.source}` : e.type)),
    writes: () => setSpy.mock.calls.length + removeSpy.mock.calls.length,
    setKeys: (i = 0) => Object.keys(setSpy.mock.calls[i][0]).sort(),
    hub,
  };
}

export async function sha256Hex(text) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}
