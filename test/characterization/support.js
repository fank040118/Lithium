import { createWorld } from '../helpers/world.js';
import { createCloudDouble } from '../helpers/cloudDouble.js';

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

export function authKeys({ uid = UID, refresh = REFRESH } = {}) {
  return { _fb_refresh: refresh, _fb_uid: uid, _fb_email_verified: true, _fb_email: 'user@example.com' };
}

export function newWorld({ accounts } = {}) {
  const world = createWorld({ cloud: (clock) => createCloudDouble({ clock, uid: UID, ...(accounts ? { accounts } : {}) }) });
  world.cloud.seedRefreshToken(REFRESH, UID);
  return world;
}

export const gridNames = (page) => [...page.document.querySelectorAll('#grid-container .grid-item-name')]
  .map((el) => el.textContent);

export const requestOps = (cloud) => cloud.requests.map((r) => r.op);
export const requestsOf = (cloud, op) => cloud.requests.filter((r) => r.op === op);

// Local writes made by a given repo file (attributed from the call stack).
export const keysWrittenBy = (world, file) => world.storage.writes
  .filter((w) => w.area === 'local' && w.op !== 'get' && w.file === file)
  .flatMap((w) => w.keys);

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
  await settle(world);
}

// A response body (Response.json()) settles through real I/O hops the fake clock does not track, so one
// flush() can return mid-chain. Flush until neither the requests nor the storage writes move for a few rounds.
export async function settle(world, quietRounds = 4) {
  let quiet = 0;
  let last = '';
  while (quiet < quietRounds) {
    await world.clock.flush();
    const now = `${world.cloud ? world.cloud.requests.length : 0}/${world.storage.writes.length}`;
    quiet = now === last ? quiet + 1 : 0;
    last = now;
  }
}

export async function openSettled(world, opts) {
  const page = await world.openPage(opts);
  await settle(world);
  return page;
}

// Moves the clock and lets the chains started by timers finish.
export async function advanceSettled(world, ms) {
  await world.clock.advance(ms);
  await settle(world);
}
