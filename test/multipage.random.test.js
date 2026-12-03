import fs from 'node:fs';
import { describe, it, expect } from 'vitest';
import { createWorld } from './helpers/world.js';
import { createRng } from './helpers/seededRandom.js';
import { seedStoreRecords } from './helpers/seedStoreRecords.js';
import { STORE_SCRIPTS } from './helpers/loadStoreModule.js';
import { createCloudDouble } from './helpers/cloudDouble.js';
import { preconditionViolations } from './helpers/setupSignedInFirebase.js';
import * as S from './characterization/support.js';

// Stage 2 Task 15: randomized interleaving (spec §10.3 "随机交错"). 3–5 store pages against the real
// lock broker in the stage-0 world, 200 rounds of random operations: append-only commits (review
// I10: each adds one item `m-<page>-<n>`, never edits or deletes, so the verdict is unambiguous),
// freezes (sometimes past L), thaws in a random delivery order, page close / reopen, event delays,
// background kill + restart (sometimes kept down for a while), and delayed sets in both T4 orders.
// Premise (§10.3): every injected landing delay is below Q, and the heartbeats follow rule 8 (the
// shipped lock-params). Landings later than Q are A3 (test/multipage.data.test.js).
// Two variants: store-only pages (fast, many seeds), and signed-in newtab pages (app.js +
// firebase.js) against a cloud double, so uploads and pulls interleave with everything above.
// Checked after every run (see check()): the item multiset is exactly default + ok + some of the
// write-unknown / never-settled (page closed meanwhile) commits; no other result's item is stored;
// no fork, neither as an event nor in the stored chain; every lithium_data write issued under the
// live broker's current data grant; every local write by the store (or an allowed module);
// storage ends in a valid, canonical record; every live page converged on it and can write. Sync
// variant: the cloud never loses an item between versions (no older snapshot PATCHed over a newer
// version), only ever holds items some stored record had, and every PATCH carried a precondition.
//
// Reproduce: a failure prints its seed; `SEED=<seed> npx vitest run test/multipage.random.test.js`
// runs that seed alone (`-t "store seed"` / `-t "sync seed"` picks the variant). `SOAK=<n>` runs n more seeds
// (SOAK_BASE, SOAK_BASE + 1, ...; default base 1000), `ROUNDS=<n>` changes the run length,
// `RANDOM_SUMMARY=1` prints each run's outcome tally, `RANDOM_TRACE=<file>` writes the full trace
// and the live pages' console logs of the (last) run to a file.

const DEFAULT_SEEDS = [1, 2, 3, 4, 5, 6, 7, 8];
const DEFAULT_SYNC_SEEDS = [1, 2, 3];
const ROUNDS = Number(process.env.ROUNDS) || 200;
const MAX_PAGES = 5;
const MIN_PAGES = 2;
const DEFAULT_ITEM = { id: 'l1', type: 'link', name: 'Base', url: 'https://base.test/', size: '1x1' };
// Results whose item must not be in storage (§4.4; Task 8: lock-lost means the write was never issued).
const NOT_WRITTEN = new Set([
  'lock-lost', 'write-failed', 'aborted', 'lock-timeout', 'lock-unavailable', 'read-only', 'stale',
  'unchanged', 'quarantined-lossy',
]);
const THAW_LABELS = ['timer', 'storage', 'storage-resolve', 'port-message', 'port-disconnect'];
const SYNC_THAW_LABELS = [...THAW_LABELS, 'fetch-resolve', 'crypto-resolve'];
// Who may write which local keys (D1 writer funnel; stage 2 Global Constraints): the store owns
// lithium_* and the sync view; in the sync variant firebase.js writes its auth keys and the cache
// modules their caches, nothing else.
const STORE_FILE = /^store(-[a-z]+)?\.js$/;
const OTHER_WRITERS = /^(firebase|iconCache|weather)\.js$/;

function seedList(defaults) {
  // A numeric seed stays a number so `SEED=<n>` replays exactly the run a seed list printed.
  if (process.env.SEED) return [/^\d+$/.test(process.env.SEED) ? Number(process.env.SEED) : process.env.SEED];
  const soak = Number(process.env.SOAK) || 0;
  const base = Number(process.env.SOAK_BASE) || 1000;
  return [...defaults, ...Array.from({ length: soak }, (_, i) => base + i)];
}

const canonical = (v) => JSON.stringify(v, (k, val) => (val && typeof val === 'object' && !Array.isArray(val)
  ? Object.fromEntries(Object.keys(val).sort().map((key) => [key, val[key]]))
  : val));

// The cloud double of the sync variant, with every version the document goes through: requests
// are processed synchronously inside fetch(), so the document right after the call is the result
// of that request.
function recordingCloud(clock, versions, note) {
  const cloud = createCloudDouble({ clock, uid: S.UID });
  const realFetch = cloud.fetch;
  cloud.fetch = (url, options) => {
    const out = realFetch(url, options);
    const req = cloud.requests[cloud.requests.length - 1];
    if (req && (req.op === 'GET' || req.op === 'PATCH')) note(`cloud ${req.op} ${req.url.split('?')[1] || ''}`);
    const doc = cloud.getDoc(S.UID);
    const last = versions[versions.length - 1];
    if (doc && (!last || last.updateTime !== doc.updateTime)) {
      versions.push({ updateTime: doc.updateTime, items: doc.fields.items });
    }
    return out;
  };
  return cloud;
}

// One randomized run. Returns { trace, violations, results, ... } for the assertions.
// `sync`: full newtab pages (app.js + firebase.js) signed in against a cloud double, so uploads and
// pulls interleave with the commits; otherwise store-only pages.
async function runRandom(seed, { rounds = ROUNDS, sync = false } = {}) {
  const rng = createRng(seed);
  const cloudVersions = [];
  const trace = [];
  let clockRef = null;
  const note = (msg) => trace.push(`t=${clockRef ? clockRef.now() : 0} ${msg}`);
  const world = createWorld({
    seed: `random-${seed}`,
    cloud: sync ? (clock) => recordingCloud(clock, cloudVersions, (msg) => note(msg)) : null,
  });
  const { clock, storage } = world;
  if (sync) {
    world.cloud.seedRefreshToken(S.REFRESH, S.UID);
    const doc = world.cloud.setDoc(S.UID, S.docFields([DEFAULT_ITEM]));
    cloudVersions.push({ updateTime: doc.updateTime, items: doc.fields.items });
    storage.seed({
      ...S.signedInSeed({ items: [DEFAULT_ITEM], baselineTime: doc.updateTime }),
      ...seedStoreRecords(S.docFields([DEFAULT_ITEM]), { syncedCid: true }),
    });
  } else {
    storage.seed(seedStoreRecords({ items: [DEFAULT_ITEM] }));
  }
  world.startBackground();
  const thawLabels = sync ? SYNC_THAW_LABELS : THAW_LABELS;

  clockRef = clock;
  const violations = [];
  const violate = (msg) => { violations.push(`t=${clock.now()} ${msg}`); note(`VIOLATION ${msg}`); };

  const live = []; // { page, frozenUntil }
  const results = new Map(); // item id -> result | null (pending)
  const forks = [];
  let L = 0;
  let Q = 0;
  let commitSeq = 0;

  // Every lithium_data write, checked the moment it is issued: the writer's grant must be the data
  // holder of a live broker of the same instance; a newer broker instance must hold no data grant
  // yet (it waits out the persisted lease). A dead broker cannot be asked: the persisted-lease rule
  // and the chain check below cover it.
  let issued = 0;
  function onIssue(pageId, items) {
    if (items && !('lithium_data' in items)) note(`${pageId} issues set ${Object.keys(items).join(',')}`);
    if (!items || !('lithium_data' in items)) return;
    issued += 1;
    const rec = items.lithium_data;
    const grant = rec && rec.grant;
    const ctx = world.backgroundContext;
    note(`${pageId} issues lithium_data cid=${rec && rec.cid} base=${rec && rec.base} grant=${grant && grant.grantId}`);
    if (!grant) { violate(`${pageId} wrote lithium_data without a grant`); return; }
    if (!ctx) return;
    const broker = ctx.lithiumLockBroker.debugState();
    if (broker.instanceId === grant.instanceId) {
      if (broker.holders.data !== grant.grantId) {
        violate(`${pageId} wrote under ${grant.grantId} while the broker's data holder is ${broker.holders.data}`);
      }
    } else if (broker.holders.data !== null) {
      violate(`${pageId} wrote under old-instance ${grant.grantId} while new instance granted ${broker.holders.data}`);
    }
  }

  // The storage chain, as an always-listening observer context sees it (D29 at the storage level):
  // every new record chains on the one it replaced; no cid is ever written twice.
  const seenCids = new Set([storage.dump().lithium_data.cid]);
  // Every items list a record ever held (what an upload may legitimately carry).
  const storedItems = new Set([canonical(storage.dump().lithium_data.fields.items)]);
  storage.api('observer').local.onChanged.addListener((changes) => {
    const ch = changes.lithium_data;
    if (!ch) return;
    const { oldValue, newValue } = ch;
    if (!newValue) { violate('lithium_data removed'); return; }
    if (seenCids.has(newValue.cid)) violate(`cid ${newValue.cid} written twice`);
    seenCids.add(newValue.cid);
    if (newValue.fields) storedItems.add(canonical(newValue.fields.items));
    if (oldValue && typeof oldValue.cid === 'string' && newValue.base !== oldValue.cid) {
      violate(`storage fork: ${newValue.cid} (base ${newValue.base}) replaced ${oldValue.cid}`);
    }
  });

  async function openPage() {
    const page = sync ? await world.openPage() : await world.openPage({ scripts: [...STORE_SCRIPTS] });
    if (!sync) page.run("I18N.setLang('zh-CN');");
    if (!L) {
      L = page.run('LITHIUM_LOCK_PARAMS.L_MS');
      Q = page.run('LITHIUM_LOCK_PARAMS.Q_MS');
    }
    const local = page.window.chrome.storage.local;
    const realSet = local.set;
    local.set = (items) => { onIssue(page.id, items); return realSet(items); };
    page.window.__report = (id, json) => {
      results.set(id, JSON.parse(json));
      note(`${page.id} ${id} -> ${json}`);
    };
    page.window.__fork = (json) => { forks.push(`${page.id} ${json}`); note(`${page.id} FORK ${json}`); };
    page.run("LithiumStore.subscribe((e) => { if (e.type === 'fork') __fork(JSON.stringify(e)); });");
    if (!sync) page.run('LithiumStore.load();'); // a newtab page loads in its own init()
    live.push({ page, frozenUntil: null });
    note(`open ${page.id}`);
    return page;
  }

  const active = () => live.filter((p) => p.frozenUntil === null);

  async function thaw(entry) {
    const order = rng.shuffle(thawLabels);
    entry.frozenUntil = null;
    note(`thaw ${entry.page.id} order=${order.join(',')}`);
    await entry.page.thaw({ order });
  }

  async function thawDue() {
    for (const entry of [...live]) {
      if (entry.frozenUntil !== null && clock.now() >= entry.frozenUntil) await thaw(entry);
    }
  }

  function freezeFor(entry, ms) {
    entry.frozenUntil = clock.now() + ms;
    entry.page.freeze();
    note(`freeze ${entry.page.id} for ${ms}`);
  }

  // Sometimes longer than the lease (A1, revoke + Q), sometimes short.
  const freezeMs = () => (rng.chance(0.5) ? rng.int(L, L + 15000) : rng.int(200, L - 1));

  const actions = {
    commit() {
      const entries = active();
      if (!entries.length) return null;
      const entry = rng.pick(entries);
      const { page } = entry;
      commitSeq += 1;
      const id = `m-${page.id}-${commitSeq}`;
      results.set(id, null);
      note(`${page.id} commit ${id}`);
      const item = JSON.stringify({ id, type: 'link', name: id, url: `https://m.test/${commitSeq}`, size: '1x1' });
      page.run(`LithiumStore.commit((d) => { d.items.push(${item}); })
        .then((r) => __report('${id}', JSON.stringify(r)), (e) => __report('${id}', JSON.stringify({ status: 'threw', error: String(e) })));`);
      return entry;
    },
    // A freeze inside the page's own commit: after a random number of delivery rounds (request,
    // grant, locked read, write issue ...), so the cut lands at every step of the write frame.
    async commitAndFreeze() {
      const entry = actions.commit();
      if (!entry) return;
      const steps = rng.int(0, 8);
      for (let i = 0; i < steps; i += 1) await clock.drainDeliveries();
      note(`(${steps} delivery rounds)`);
      freezeFor(entry, freezeMs());
    },
    // Reads are not writes: a slow locked read may outlast the lease (A1), no premise bounds it.
    delayGet() {
      const settleMs = rng.chance(0.5) ? rng.int(0, 3000) : rng.int(L - 5000, L + 5000);
      storage.delayNext('get', { settleMs });
      note(`delayNext get settleMs=${settleMs}`);
    },
    async advance() {
      const ms = rng.int(10, 3000);
      note(`advance ${ms}`);
      await clock.advance(ms);
    },
    freeze() {
      const entries = active();
      if (!entries.length) return;
      freezeFor(rng.pick(entries), freezeMs());
    },
    close() {
      if (live.length <= MIN_PAGES) return;
      const i = rng.int(0, live.length - 1);
      const [{ page }] = live.splice(i, 1);
      note(`close ${page.id}`);
      page.close();
    },
    async open() {
      if (live.length >= MAX_PAGES) return;
      await openPage();
    },
    delayEvents() {
      const { page } = rng.pick(live);
      const ms = rng.chance(0.3) ? 0 : rng.int(1, 2500);
      note(`delayEvents ${page.id} ${ms}`);
      storage.delayEvents(page.id, ms);
    },
    delaySet() {
      // Below Q (premise); the two T4 orders: event before resolve, resolve before event.
      const commitMs = rng.int(0, Q - 500);
      const lag = rng.int(1, 2000);
      if (rng.chance(0.5)) {
        storage.delayNext('set', { commitMs, settleMs: commitMs + lag });
        note(`delayNext set commitMs=${commitMs} settleMs=+${lag} (event first)`);
      } else {
        storage.delayNext('set', { commitMs, eventMs: lag });
        note(`delayNext set commitMs=${commitMs} eventMs=${lag} (resolve first)`);
      }
    },
    async killBackground() {
      const downMs = rng.chance(0.5) ? 0 : rng.int(1000, 15000);
      note(`killBackground down=${downMs}`);
      if (downMs > 0) world.blockBackgroundStart();
      world.killBackground();
      if (downMs > 0) {
        await clock.advance(downMs);
        note('unblock background');
        world.unblockBackgroundStart();
      }
    },
  };
  const WEIGHTS = {
    commit: 32, commitAndFreeze: 10, advance: 18, freeze: 4, close: 3, open: 4, delayEvents: 4, delaySet: 6,
    delayGet: 3, killBackground: 2,
  };

  const pages = rng.int(3, 5);
  for (let i = 0; i < pages; i += 1) await openPage();
  await clock.advance(100);

  for (let round = 0; round < rounds; round += 1) {
    const name = rng.weighted(WEIGHTS);
    await actions[name]();
    await clock.advance(rng.int(0, 400));
    await thawDue();
  }

  // Quiesce: the background may start again, every page thaws, every wait (waitTimeout, U, backoff)
  // runs out.
  note('quiesce');
  world.unblockBackgroundStart();
  for (const entry of [...live]) if (entry.frozenUntil !== null) await thaw(entry);
  await clock.advance(120000);

  return {
    world, trace, violations, results, forks, issued: () => issued, live: live.map((e) => e.page),
    sync, cloudVersions, storedItems,
  };
}

function check(run) {
  const { world, violations, results, forks, live } = run;
  const stored = world.storage.dump().lithium_data;
  const problems = [...violations];

  const check1 = live[0].run(`(() => {
    const rec = ${JSON.stringify(stored)};
    const n = LithiumNormalize.normalize(rec.fields, 'local');
    return { valid: LithiumRecords.isValidDataRecord(rec), lossy: n.lossy,
      canonical: LithiumNormalize.canonicalJson(n.fields) === LithiumNormalize.canonicalJson(rec.fields) };
  })()`);
  if (!check1.valid || check1.lossy || !check1.canonical) problems.push(`storage record invalid: ${JSON.stringify(check1)}`);

  // Items: the default item, every ok item, and some of the write-unknown / never-settled ones
  // (a page closed while its commit was in flight never reports), each exactly once.
  const ids = stored.fields.items.map((i) => i.id);
  const counts = new Map();
  for (const id of ids) counts.set(id, (counts.get(id) || 0) + 1);
  for (const [id, n] of counts) {
    if (n !== 1) problems.push(`item ${id} appears ${n} times`);
    if (id !== DEFAULT_ITEM.id && !id.startsWith('m-')) problems.push(`unexpected item id ${id}`);
  }
  if (!counts.has(DEFAULT_ITEM.id)) problems.push('default item lost');
  const okCids = [];
  for (const [id, r] of results) {
    const present = counts.has(id);
    if (r && r.status === 'ok') {
      okCids.push(r.cid);
      if (!present) problems.push(`ok commit ${id} (cid ${r.cid}) lost`);
    } else if (r && NOT_WRITTEN.has(r.status)) {
      if (present) problems.push(`${r.status} commit ${id} is in storage (phantom write)`);
    } else if (r && r.status !== 'write-unknown') {
      problems.push(`commit ${id} returned unexpected ${JSON.stringify(r)}`);
    } else if (!r && live.some((page) => id.startsWith(`m-${page.id}-`))) {
      problems.push(`commit ${id} on a live page never settled`);
    }
  }
  for (const id of counts.keys()) {
    if (id.startsWith('m-') && !results.has(id)) problems.push(`item ${id} was never committed`);
  }
  if (new Set(okCids).size !== okCids.length) problems.push('duplicate cid among ok commits');
  if (forks.length) problems.push(`fork events: ${forks.join('; ')}`);

  // Every live page converged on storage and can write.
  for (const page of live) {
    const snap = page.run('JSON.stringify({ cid: LithiumStore.snapshot().cid, fields: LithiumStore.snapshot().fields, status: LithiumStore.status() })');
    const { cid, fields, status } = JSON.parse(snap);
    if (cid !== stored.cid || canonical(fields) !== canonical(stored.fields)) {
      problems.push(`${page.id} snapshot ${cid} differs from storage ${stored.cid}`);
    }
    if (!status.canWrite) problems.push(`${page.id} ended not writable: ${JSON.stringify(status)}`);
  }
  // Write log: every local write is a store write of a page, and every lithium_data write went
  // through the issue check above (nothing bypassed the page's storage area).
  const localWrites = world.storage.writes.filter((w) => w.area === 'local');
  const storeKeys = new Set(live[0].run('[...Object.values(LithiumRecords.KEYS), ...LithiumMigrate.SYNC_VIEW_KEYS]'));
  for (const w of localWrites) {
    const byStore = STORE_FILE.test(w.file || '');
    const allowed = byStore || (run.sync && OTHER_WRITERS.test(w.file || '') && !w.keys.some((k) => storeKeys.has(k) || k.startsWith('lithium_')));
    if (!w.ctxId.startsWith('page-') || !allowed) problems.push(`local write outside the store: ${JSON.stringify(w)}`);
  }
  const dataWrites = localWrites.filter((w) => w.keys.includes('lithium_data')).length;
  if (dataWrites !== run.issued()) problems.push(`${dataWrites} lithium_data writes logged, ${run.issued()} checked at issue`);
  if (run.sync) problems.push(...checkCloud(run, counts));
  if (world.errors.length) problems.push(`world errors: ${world.errors.map((e) => `${e.ctxId} ${e.error}`).join('; ')}`);
  return problems;
}

// The cloud (sync variant). This device is the only writer and only ever appends, so a newer cloud
// version never lacks an item of an older one: a shrink is an older snapshot PATCHed over a newer
// cloud version (no compare). Every version is the items of some record this device stored (no
// phantom upload); the cloud never holds an item storage lacks; every PATCH had a precondition.
function checkCloud(run, localCounts) {
  const problems = [];
  if (preconditionViolations.length) {
    problems.push(`PATCH without a precondition: ${preconditionViolations.splice(0).map((v) => v.url).join(', ')}`);
  }
  const ids = (items) => (Array.isArray(items) ? items.map((i) => i.id) : []);
  run.cloudVersions.forEach((v, i) => {
    if (i > 0 && !run.storedItems.has(canonical(v.items))) problems.push(`cloud version ${v.updateTime} holds items no record had`);
    if (i === 0) return;
    const now = new Set(ids(v.items));
    const dropped = ids(run.cloudVersions[i - 1].items).filter((id) => !now.has(id));
    if (dropped.length) problems.push(`cloud version ${v.updateTime} dropped ${dropped.join(', ')} (older snapshot over a newer version)`);
  });
  const last = run.cloudVersions[run.cloudVersions.length - 1];
  for (const id of ids(last.items)) if (!localCounts.has(id)) problems.push(`cloud item ${id} is not in storage`);
  return problems;
}

function summary(run) {
  const tally = {};
  for (const r of run.results.values()) {
    const key = r ? r.status : 'pending';
    tally[key] = (tally[key] || 0) + 1;
  }
  if (run.sync) {
    const ops = run.world.cloud.requests.map((r) => r.op);
    tally.cloud = {
      GET: ops.filter((o) => o === 'GET').length,
      PATCH: ops.filter((o) => o === 'PATCH').length,
      versions: run.cloudVersions.length,
      conflicts: run.live.filter((p) => p.run('fbGetSyncConflict() !== null')).length,
    };
  }
  return tally;
}

async function runAndCheck(seed, opts) {
  const run = await runRandom(seed, opts);
  const problems = check(run);
  if (process.env.RANDOM_TRACE) {
    const logs = run.live.map((page) => `--- ${page.id} conflict ${run.sync ? page.run('JSON.stringify(fbGetSyncConflict())') : '-'}\n${page.consoleLog.join('\n')}`);
    fs.writeFileSync(process.env.RANDOM_TRACE, [...run.trace, ...logs].join('\n'));
  }
  if (process.env.RANDOM_SUMMARY) console.log(`seed ${seed}${opts.sync ? ' (sync)' : ''}: ${JSON.stringify(summary(run))}`);
  if (problems.length) {
    const tail = run.trace.slice(-80).join('\n');
    const filter = opts.sync ? 'sync seed' : 'store seed';
    throw new Error(`randomized run failed (seed ${seed}; reproduce: SEED=${seed} npx vitest run test/multipage.random.test.js -t "${filter}")\n`
      + `${problems.join('\n')}\n--- results: ${JSON.stringify(summary(run))}\n--- last trace lines:\n${tail}`);
  }
  return run;
}

describe('randomized multi-page interleaving, store pages (spec §10.3; stage 2 Task 15)', () => {
  for (const seed of seedList(DEFAULT_SEEDS)) {
    it(`store seed ${seed}: committed edits survive, no fork, every write under the holder's grant`, async () => {
      const run = await runAndCheck(seed, {});
      // The run must have exercised what it claims to check (a schedule may freeze or close most
      // pages most of the time, so only "something was saved" is required).
      expect(summary(run).ok).toBeGreaterThan(0);
    }, 60000);
  }
});

describe('randomized multi-page interleaving, signed-in newtab pages with uploads (spec §10.3; stage 2 Task 15)', () => {
  for (const seed of seedList(DEFAULT_SYNC_SEEDS)) {
    it(`sync seed ${seed}: the store invariants hold and the cloud never goes back`, async () => {
      const run = await runAndCheck(seed, { sync: true });
      expect(summary(run).ok).toBeGreaterThan(0);
      expect(run.cloudVersions.length).toBeGreaterThan(1); // uploads did happen
    }, 60000);
  }
});
