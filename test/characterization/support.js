import { createWorld } from '../helpers/world.js';
import { createCloudDouble } from '../helpers/cloudDouble.js';
import { authRecord } from '../helpers/seedStoreRecords.js';

// Since stage 2 Task 11 the page loads and writes lithium_data (the startpage_* seeds below are
// migrated on load and then only read, D20): the synced fields a storage dump holds.
export { storedFields } from '../helpers/seedStoreRecords.js';

// Shared fixtures for the stage-0 characterization tests (spec §10.2): a multi-page world on the real
// newtab scripts, one cloud double on the world's clock, and a "signed-in device" storage seed.

export const UID = 'test-uid';
export const REFRESH = 'seed-refresh-token';
export const DEBOUNCE_MS = 2000; // scheduleSyncToCloud's timer in firebase.js

export const LOCAL_ITEMS = [
  { id: 'l1', type: 'link', name: 'LocalAlpha', url: 'https://local-alpha.example/', size: '1x1' },
];
export const CLOUD_ITEMS = [
  { id: 'c1', type: 'link', name: 'CloudBeta', url: 'https://cloud-beta.example/', size: '1x1' },
  { id: 'c2', type: 'link', name: 'CloudGamma', url: 'https://cloud-gamma.example/', size: '1x1' },
];
export const CLOCKS = [{ id: 'c1', tz: 'Asia/Shanghai', key: 'beijing' }];

// Cloud document fields (decoded view) / the matching local startpage_* keys.
export function docFields(items, { columns = 8 } = {}) {
  return { items, engines: [], selected_engine: 'google', clocks: CLOCKS, grid_columns: columns };
}

export function localKeys(items, { columns = 8 } = {}) {
  return {
    startpage_items: items,
    startpage_engines: [],
    startpage_selected_engine: 'google',
    startpage_clocks: CLOCKS,
    startpage_grid_columns: columns,
  };
}

// The persisted ms key is the raw updateTime truncated (not rounded) to milliseconds.
export function baselineKeys(updateTime) {
  const ms = Date.parse(updateTime.replace(/\.(\d{1,3})\d*Z$/, (_, d) => `.${d.padEnd(3, '0')}Z`));
  return { _fb_cloud_update_time: updateTime, _fb_cloud_sync_ts: ms };
}

// The baseline account and the baseline of a storage dump (stage 3b: the sync record lithium_sync;
// the v1 keys above are only what a v1 device holds before its migration). The baseline in the v1
// key's form: the Known raw, 'absent', or undefined (Unknown).
export const syncBaseUid = (dump) => dump.lithium_sync?.baseUid ?? null;
export function syncBaselineRaw(dump) {
  const b = dump.lithium_sync?.baseline;
  if (!b || b.kind === 'unknown') return undefined;
  return b.kind === 'absent' ? 'absent' : b.raw;
}

// A signed-in device: the legacy auth keys (what a v1 migration reads for its trust check) and the
// lithium_auth record the auth migration made from them (stage 3a; the migration keeps the keys,
// D20, so a migrated device holds both). A store seeded at the current level (seedStoreRecords)
// reads only lithium_auth.
export function authKeys({ uid = UID, refresh = REFRESH } = {}) {
  return {
    _fb_refresh: refresh, _fb_uid: uid, _fb_email_verified: true, _fb_email: 'user@example.com',
    lithium_auth: authRecord({ uid, refresh }),
  };
}

// Every world made by newWorld() in the current test; assertWorldsClean() (afterEach) checks and forgets them.
const liveWorlds = [];

export function newWorld({ accounts } = {}) {
  const world = createWorld({ cloud: (clock) => createCloudDouble({ clock, uid: UID, ...(accounts ? { accounts } : {}) }) });
  world.cloud.seedRefreshToken(REFRESH, UID);
  liveWorlds.push(world);
  return world;
}

// One error policy (timers, storage/port listeners, deliveries, page scripts): no test may pass while
// an exception was swallowed somewhere in its world.
export function assertWorldsClean() {
  const worlds = liveWorlds.splice(0);
  for (const world of worlds) world.assertNoErrors();
}

export const gridNames = (page) => [...page.document.querySelectorAll('#grid-container .grid-item-name')]
  .map((el) => el.textContent);

export const requestOps = (cloud) => cloud.requests.map((r) => r.op);
export const requestsOf = (cloud, op) => cloud.requests.filter((r) => r.op === op);

// A device that is signed in as UID with a clean local state: local keys == `items`, a Known baseline
// at `baselineTime`, rev counters as given. Returns the seed so a test can extend it.
export function signedInSeed({
  items = LOCAL_ITEMS, columns = 8, baselineTime, editRev = 0, syncedRev = 0, baselineUid = UID, extra = {},
}) {
  return {
    ...localKeys(items, { columns }),
    ...authKeys(),
    ...baselineKeys(baselineTime),
    _fb_edit_rev: editRev,
    _fb_synced_rev: syncedRev,
    _fb_sync_baseline_uid: baselineUid,
    ...extra,
  };
}

// An updateTime older than any the cloud double generates (it starts at 2026-01-01T00:00:00.000001Z).
export const STALE_UPDATE_TIME = '2024-01-01T00:00:00.000000Z';

// Fills the login form and presses the button, like a user (drives _handleLogin end to end).
export async function signInThroughForm(world, page, email, password = 'pw') {
  page.document.getElementById('login-email').value = email;
  page.document.getElementById('login-password').value = password;
  page.document.getElementById('login-submit-btn').click();
  await world.clock.flush();
}

// Runs `code` on the page and advances the world clock in small steps until the promise it returns
// settles. Store writes hold the data lock (stage 2 Task 8), and the lock round trip to the
// background runs on the world clock, so awaiting page.run() alone would never settle.
// Hazard: every step advances the whole world clock, so unrelated timers (e.g. the upload debounce)
// may fire before the caller's assertions; assert final state, not "nothing else ran yet".
export async function runSettled(world, page, code, { stepMs = 10, maxMs = 10000 } = {}) {
  let settled = false;
  let value;
  let error;
  Promise.resolve(page.run(code)).then(
    (v) => { settled = true; value = v; },
    (e) => { settled = true; error = e; },
  );
  for (let waited = 0; !settled && waited < maxMs; waited += stepMs) await world.clock.advance(stepMs);
  if (!settled) throw new Error(`runSettled: ${code} did not settle within ${maxMs} ms`);
  if (error) throw error;
  return value;
}
