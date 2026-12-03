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

// `initial`: storage content. Options: `failures` swaps single storage methods ({ get, set, remove },
// each wrapping the real one), `lockClient` replaces the in-process client, `waitTimeout` for it.
// Returns a handle: { store, cs, client, setSpy, removeSpy, acquires, events, writes(), setKeys(i) }.
export function bootV2(initial = {}, { failures = {}, lockClient, waitTimeout } = {}) {
  const cs = createMockChromeStorage(initial);
  const local = cs.storage.local;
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
  const store = loadStoreModule({ storage: { local: area }, lockClient: client, loader: 'v2' });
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
  };
}

export async function sha256Hex(text) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}
