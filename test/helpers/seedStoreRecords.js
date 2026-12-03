import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import vm from 'node:vm';

// Ruling F11: storage seeds in the stage-2 shape. Returns the keys to spread into a storage seed so
// the store loads them on its 'ok' row (spec §4.3): a valid lithium_data record over `fields` and a
// lithium_migration marker. `fields` are merged over the defaults as given, NOT normalized, so a
// test can seed lossy content on purpose.
//
// Options: `record` overrides record fields (cid, rev, anc, ...); `syncedCid` adds a
// lithium_sync_transit with that syncedCid (true: the record's own cid, i.e. clean; null: none, a
// record with no synced ancestor). Task 13 (ruling F11):
//  - `dirty: true`: a dirty descendant of a synced parent (anc [cid, parent], syncedCid = parent),
//    i.e. an edit made on top of the synced record not uploaded yet; it sets syncedCid and anc
//    itself, so passing `syncedCid` or `record.anc` too throws;
//  - `pristine`: the record's pristine flag (D7: defaults never edited);
//  - `baseline`: the persisted cloud baseline keys (raw updateTime, 'absent'; ms key derived), plus
//    `baseUid` for the baseline account;
//  - `auth`: a lithium_auth record (authRecord options, or true for the default signed-in one).

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
let defaultsCache = null;

// The store's own defaults (zh-CN, as loadStoreModule and world pages boot), from the real scripts
// evaluated in a private context (the test's global may not have them, e.g. before a page boots).
export function defaultFields() {
  if (!defaultsCache) {
    // Just enough of a page for i18n.js to boot headless.
    const context = vm.createContext({
      console,
      navigator: { languages: ['zh-CN'], language: 'zh-CN' },
      localStorage: { getItem: () => null, setItem() {} },
      document: { readyState: 'complete', documentElement: null, querySelectorAll: () => [], addEventListener() {} },
      CustomEvent: class { constructor(type, init) { this.type = type; this.detail = init && init.detail; } },
      dispatchEvent() {},
      addEventListener() {},
    });
    context.globalThis = context;
    context.window = context;
    for (const file of ['i18n.js', 'i18n.zh.js', 'i18n.en.js', 'store-normalize.js']) {
      vm.runInContext(readFileSync(path.join(ROOT, file), 'utf8'), context);
    }
    context.I18N.setLang('zh-CN');
    defaultsCache = JSON.stringify(context.LithiumNormalize.normalize({}, 'local').fields);
  }
  return JSON.parse(defaultsCache);
}

let seq = 0;

// A lithium_auth record (spec §4.2; stage 3a Task 2): signed in as `uid` by default, or the
// signed-out shape. Fixed inc / seq / sessionId unless given, so a test can name the session.
export function authRecord({
  uid = 'test-uid', refresh = 'seed-refresh-token', email = 'user@example.com', emailVerified = true,
  sessionId = 'seed-session', inc = 'seed-auth-inc', seq: authSeq = 1, signedOut = false,
} = {}) {
  const head = { schema: 1, inc, seq: authSeq, sessionId };
  if (signedOut) return { ...head, signedOut: true };
  return { ...head, uid, refresh, email, emailVerified, writer: 'seed' };
}

export function seedStoreRecords(fields = {}, { record = {}, syncedCid = null, dirty = false, pristine, baseline, baseUid, auth } = {}) {
  if (dirty && syncedCid !== null) throw new TypeError('seedStoreRecords: `dirty` sets the syncedCid itself');
  if (dirty && record.anc !== undefined) throw new TypeError('seedStoreRecords: `dirty` sets the anc itself');
  seq += 1;
  const cid = typeof record.cid === 'string' ? record.cid : `seed-cid-${seq}`;
  const seed = {
    lithium_data: {
      schema: 1,
      inc: `seed-inc-${seq}`,
      rev: 1,
      cid,
      base: null,
      anc: [cid],
      pristine: false,
      editTs: 0,
      writer: 'seed',
      grant: { instanceId: 'seed', grantId: 'seed:1' },
      fields: { ...defaultFields(), ...JSON.parse(JSON.stringify(fields)) },
      ...(dirty ? { base: `${cid}-parent`, anc: [cid, `${cid}-parent`] } : {}),
      ...(pristine !== undefined ? { pristine } : {}),
      ...record,
    },
    lithium_migration: { from: 'seed', to: 2, at: 0 },
  };
  if (auth) seed.lithium_auth = authRecord(auth === true ? {} : auth);
  if (dirty) syncedCid = `${cid}-parent`;
  if (syncedCid !== null) seed.lithium_sync_transit = { schema: 1, syncedCid: syncedCid === true ? seed.lithium_data.cid : syncedCid, baselineInvalid: false };
  if (baseline === 'absent') Object.assign(seed, { _fb_cloud_update_time: 'absent', _fb_cloud_sync_ts: 0 });
  else if (typeof baseline === 'string') {
    const ms = Date.parse(baseline.replace(/\.(\d{1,3})\d*Z$/, (_, d) => `.${d.padEnd(3, '0')}Z`));
    Object.assign(seed, { _fb_cloud_update_time: baseline, _fb_cloud_sync_ts: ms });
  }
  if (baseUid !== undefined) seed._fb_sync_baseline_uid = baseUid;
  return seed;
}

// The fields of the lithium_data record in a storage dump (or null when there is none).
export function storedFields(dump) {
  const data = dump && dump.lithium_data;
  return data && typeof data === 'object' ? data.fields : null;
}
