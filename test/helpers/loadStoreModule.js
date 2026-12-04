import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { createInProcessLockClient } from './inProcessLockClient.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const read = (name) => readFileSync(path.join(ROOT, name), 'utf8');

// Same order as newtab.html (stage 2 Global Constraints).
export const STORE_SCRIPTS = Object.freeze([
  'i18n.js', 'i18n.zh.js', 'i18n.en.js', 'lock-params.js', 'store-normalize.js', 'store-records.js',
  'store-lock-client.js', 'store-migrate.js', 'store-load.js', 'store-events.js', 'store-writers.js', 'store-sync.js', 'store-cloud-writes.js', 'store-auth.js', 'store.js',
]);

// Loads the real classic scripts the store needs into the current global
// (indirect eval, like the page) with `storage` as chrome.storage, and returns
// LithiumStore. Each call re-evaluates store.js, so state starts fresh.
// Options (spec 10.4):
//  - lockClient: the store's lock client; default an in-process double (createInProcessLockClient).
export function loadStoreModule({ storage, lockClient = createInProcessLockClient() } = {}) {
  delete globalThis.browser;
  globalThis.chrome = { storage };
  for (const file of STORE_SCRIPTS) {
    if (file === 'store.js') globalThis.LithiumStoreBootConfig = { lockClient };
    (0, eval)(read(file));
  }
  globalThis.I18N.setLang('zh-CN');
  return globalThis.LithiumStore;
}

export function unloadStoreModule() {
  delete globalThis.LithiumStore;
  delete globalThis.LithiumStoreBootConfig;
  delete globalThis.LithiumNormalize;
  delete globalThis.LithiumRecords;
  delete globalThis.LithiumLockClient;
  delete globalThis.LithiumMigrate;
  delete globalThis.LithiumStoreLoad;
  delete globalThis.LithiumStoreEvents;
  delete globalThis.LithiumStoreWriters;
  delete globalThis.LithiumStoreSync;
  delete globalThis.LithiumStoreCloudWrites;
  delete globalThis.LithiumStoreAuth;
  delete globalThis.LITHIUM_LOCK_PARAMS;
  delete globalThis.validateLockParams;
  delete globalThis.I18N;
  delete globalThis.t;
  delete globalThis.chrome;
}
