import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const read = (name) => readFileSync(path.join(ROOT, name), 'utf8');

// Loads the real classic scripts the store needs into the current global
// (indirect eval, like the page) with `storage` as chrome.storage, and returns
// LithiumStore. Each call re-evaluates store.js, so state starts fresh.
export function loadStoreModule({ storage }) {
  delete globalThis.browser;
  globalThis.chrome = { storage };
  for (const file of ['i18n.js', 'i18n.zh.js', 'i18n.en.js', 'lock-params.js', 'store-normalize.js', 'store-records.js', 'store-lock-client.js', 'store.js']) {
    (0, eval)(read(file));
  }
  globalThis.I18N.setLang('zh-CN');
  return globalThis.LithiumStore;
}

export function unloadStoreModule() {
  delete globalThis.LithiumStore;
  delete globalThis.LithiumNormalize;
  delete globalThis.LithiumRecords;
  delete globalThis.LithiumLockClient;
  delete globalThis.LITHIUM_LOCK_PARAMS;
  delete globalThis.validateLockParams;
  delete globalThis.I18N;
  delete globalThis.t;
  delete globalThis.chrome;
}
