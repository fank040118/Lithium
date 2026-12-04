import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it, expect, vi } from 'vitest';
import { createWorld } from './helpers/world.js';
import { createRng } from './helpers/seededRandom.js';
import { seedStoreRecords } from './helpers/seedStoreRecords.js';
import { STORE_SCRIPTS } from './helpers/loadStoreModule.js';
import { createCloudDouble } from './helpers/cloudDouble.js';
import { createLockLedger } from './helpers/lockLedger.js';
import { preconditionViolations } from './helpers/setupSignedInFirebase.js';
import * as S from './characterization/support.js';

// World-based tests boot whole pages; under a loaded machine the 5 s default flakes.
vi.setConfig({ testTimeout: 30000 });

// Stage 2 Task 15: randomized interleaving (spec §10.3 "随机交错"). 3–5 store pages against the real
// lock broker in the stage-0 world, 200 rounds of random operations: append-only commits (review
// I10: each adds one item `m-<page>-<n>`, never edits or deletes, so the verdict is unambiguous),
// freezes (sometimes past L, sometimes inside the page's own commit), thaws in a random delivery
// order, page close / reopen, event delays, background kill + restart (sometimes kept down, sometimes
// while a write is in flight), storage.session write failures, delayed sets in both T4 orders and
// delayed reads. Premise (§10.3): those landing delays are below Q, and the heartbeats follow rule 8
// (the shipped lock-params).
// Fault operations drive the failure branches the oracle judges (review fix round 1): a rejected
// set (write-failed), aborting / throwing mutators (aborted), a page frozen past L + Q on each of its
// three grants (lock-lost: A1 and both redos), a write resolved while its page is frozen past L + Q
// whose verdict re-read fails (write-unknown), and a set hung beyond L + Q (BEYOND the premise; the
// page stops renewing after L - delta, ruling R-T15a) that then lands late (a fork, D29) or is
// rejected. The last test asserts that the default seeds reach each of these between them.
// Two variants: store-only pages (fast, many seeds), and signed-in newtab pages (app.js +
// firebase.js) against a cloud double, so uploads and pulls interleave with everything above.
// Checked after every run (see check()): the item multiset is exactly default + ok + some of the
// write-unknown / never-settled (page closed meanwhile) commits, except ok items a late landing's
// fork overwrote; no other result's item is stored; forks (events or in the stored chain) only
// where a late landing is one side; every store write issued under a valid grant, judged at issue
// by an independent ledger rebuilt from the port traffic (this page's grant, not lost, proven less
// than L - delta ago on both clocks; test/helpers/lockLedger.js) and by the live broker (its current
// data holder; a new instance holds none yet); no lock-order deny; every local write by the store
// (or an allowed module); storage ends in a valid, canonical record; every live page converged on
// it, can write, and a probe commit on it is ok after the quiesce (liveness). Sync variant: the
// cloud never loses an item between versions (no older snapshot PATCHed over a newer version), only
// ever holds items some stored record had, and every PATCH carried a precondition.
//
// Stage 3b Task 6 (sync variant only; the store variant's operations and seeds are unchanged): a
// manual upload, another device rewriting the cloud (Cloud.setDoc appending an `x-<n>` item), a
// page hidden for a while and shown again, and a page closed right after its commit (before its own
// upload). Checked on top: no non-descendant upload (each PATCH over a Known cloud version, sent
// while its page holds a valid sync grant, uploads a record that is or descends from the stored
// synced cid: a non-descendant is compared first, D7 / K3); another device's items may be missing
// from storage only while a page holds a conflict; and unless a page ends with a pending conflict,
// the dirty record is
// eventually uploaded by some visible page (the stored record is the synced one, the cloud holds
// exactly its items), the closed page's edits included. The default sync seeds must reach each new
// operation, and a run that closed a page with an unuploaded edit and still ended synced.
//
// Reproduce: a failure prints its seed; `SEED=<seed> npx vitest run test/multipage.random.test.js`
// runs that seed alone (`-t "store seed <n>:"` / `-t "sync seed <n>:"` picks the variant). `SOAK=<n>` runs n more seeds
// (SOAK_BASE, SOAK_BASE + 1, ...; default base 1000), `ROUNDS=<n>` changes the run length,
// `RANDOM_SUMMARY=1` prints each run's outcome tally, `RANDOM_TRACE=<file>` writes the full trace
// and the live pages' console logs of the (last) run to a file.

const DEFAULT_SEEDS = [1, 2, 3, 4, 5, 6, 7, 8];
const DEFAULT_SYNC_SEEDS = [1, 2, 3, 4, 5, 6, 7, 9];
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
const STORE_FILE = /^store(-[a-z]+)*\.js$/;
const OTHER_WRITERS = /^(firebase|iconCache|weather)\.js$/;

// Outcomes the default store seeds must reach between them (review: the phantom-write oracle is
// only meaningful if these occur). Filled by the store runs, checked by the last test.
const MUST_REACH = ['lock-lost', 'write-unknown', 'write-failed', 'aborted', 'late-fork'];
const aggregate = { runs: 0, counts: {} };
// The same for the sync seeds (Task 6): every new operation, a descent check that ran, and a run
// that closed a page holding an unuploaded edit and still ended with that edit in the cloud.
const SYNC_MUST_REACH = ['manualUpload', 'otherDevice', 'offChain', 'offChainCompared', 'hide', 'closedDirty', 'descentChecked', 'closedDirtyThenSynced'];
// The context of a stage-2 page's raw sync view write (offChain): allowed by the writer check.
const LEGACY_WRITER = 'legacy-page';
const syncAggregate = { runs: 0, counts: {} };

// The repo file whose code issued a storage call (the innermost repo-root script on the stack).
const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
function issuingFile() {
  const prev = Error.stackTraceLimit;
  Error.stackTraceLimit = 50;
  const stack = new Error().stack || '';
  Error.stackTraceLimit = prev;
  for (const line of stack.split('\n').slice(1)) {
    const m = line.match(/\(?([^()\s]+\.js):\d+:\d+\)?$/);
    if (m && path.dirname(m[1]) === ROOT_DIR) return path.basename(m[1]);
  }
  return null;
}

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
      ...seedStoreRecords(S.docFields([DEFAULT_ITEM]), { syncedCid: true, baseline: doc.updateTime, baseUid: S.UID }),
    });
  } else {
    storage.seed(seedStoreRecords({ items: [DEFAULT_ITEM] }));
  }
  world.startBackground();
  const thawLabels = sync ? SYNC_THAW_LABELS : THAW_LABELS;

  clockRef = clock;
  const violations = [];
  const violate = (msg) => { violations.push(`t=${clock.now()} ${msg}`); note(`VIOLATION ${msg}`); };

  const live = []; // { page, frozenUntil, failGetOnThaw }
  const results = new Map(); // item id -> result | null (pending)
  const forks = [];
  let L = 0;
  let Q = 0;
  let DELTA = 0;
  let commitSeq = 0;
  // starve: pages frozen the moment they receive a grant, a given number of times.
  const starving = new Map(); // pageId -> grants left to freeze on
  const ledger = createLockLedger({
    clock,
    onReceive(pageId, msg) {
      if (msg.type !== 'grant' || !starving.get(pageId)) return;
      starving.set(pageId, starving.get(pageId) - 1);
      const entry = live.find((e) => e.page.id === pageId);
      if (entry && entry.frozenUntil === null) freezeFor(entry, L + Q + 1000);
    },
  });

  // The set faults in the order they were armed: the storage double hands each to the next set
  // call, whoever makes it, so the issue hook below takes them off in the same order.
  const setFaults = []; // { kind: 'delay' | 'fail' | 'hang', handle?, holdMs?, outcome? }
  const hangs = []; // hung sets waiting to land late: { handle, dueAt, outcome, pageId }
  const lateCids = new Set(); // records written by a hung set (beyond the premise: may fork)
  const lateForks = []; // { cid, lost: item ids the overwritten record had and the late one lacks }
  const failGetPages = new Set(); // pages whose next storage.local.get rejects
  const issuedBy = new Map(); // pageId -> number of lithium_data sets issued
  const freezeOnIssue = new Set(); // unknownVerdict: freeze the page as its next lithium_data set is issued

  // Every store write, checked the moment it is issued, against two independent views:
  //  - the ledger rebuilt from the port traffic (rule 1): the grant is this page's, not lost, proven
  //    less than L - delta ago on both clocks (a lithium_data record names its grant; any other
  //    store write needs some such data grant of the page);
  //  - the live broker: the grant is its current data holder when it is the same instance, and a
  //    newer instance holds no data grant yet (it waits out the persisted lease). A dead broker
  //    cannot be asked; the ledger and the chain check below cover that time.
  let issued = 0;
  function checkGrant(pageId, grantId, instanceId) {
    const reason = ledger.invalidReason(grantId, pageId, { L, delta: DELTA });
    if (reason) violate(`${pageId} wrote under an invalid grant: ${reason}`);
    const ctx = world.backgroundContext;
    if (!ctx) return;
    const broker = ctx.lithiumLockBroker.debugState();
    if (broker.instanceId === instanceId) {
      if (broker.holders.data !== grantId) violate(`${pageId} wrote under ${grantId} while the broker's data holder is ${broker.holders.data}`);
    } else if (broker.holders.data !== null) {
      violate(`${pageId} wrote under old-instance ${grantId} while new instance granted ${broker.holders.data}`);
    }
  }

  function onIssue(pageId, items) {
    const fault = setFaults.shift() || null;
    const keys = Object.keys(items || {});
    const rec = items && items.lithium_data;
    const file = issuingFile();
    note(`${pageId} issues set ${keys.join(',')} from ${file}${rec ? ` cid=${rec.cid} base=${rec.base} grant=${rec.grant && rec.grant.grantId}` : ''}${fault ? ` [${fault.kind}]` : ''}`);
    if (fault && fault.kind === 'hang') {
      hangs.push({ handle: fault.handle, dueAt: clock.now() + fault.holdMs, outcome: fault.outcome, pageId });
      if (rec) lateCids.add(rec.cid);
    }
    if (rec) {
      issued += 1;
      issuedBy.set(pageId, (issuedBy.get(pageId) || 0) + 1);
      if (freezeOnIssue.delete(pageId)) {
        // Before the set settles: its resolve waits on the frozen page.
        const entry = live.find((e) => e.page.id === pageId);
        entry.failGetOnThaw = true;
        note(`unknownVerdict: ${pageId} frozen as it issues`);
        freezeFor(entry, L + Q + rng.int(500, 5000));
      }
    }
    if (!STORE_FILE.test(file || '')) return; // auth / cache writes take no lock (checked in check())
    if (rec) {
      if (!rec.grant) { violate(`${pageId} wrote lithium_data without a grant`); return; }
      checkGrant(pageId, rec.grant.grantId, rec.grant.instanceId);
      return;
    }
    const valid = ledger.validDataGrants(pageId, { L, delta: DELTA });
    if (!valid.length) { violate(`${pageId} wrote ${keys.join(',')} holding no valid data grant`); return; }
    const ctx = world.backgroundContext;
    const broker = ctx ? ctx.lithiumLockBroker.debugState() : null;
    const current = broker && valid.find((g) => g.instanceId === broker.instanceId);
    checkGrant(pageId, (current || valid[0]).grantId, (current || valid[0]).instanceId);
  }

  // The storage chain, as an always-listening observer context sees it (D29 at the storage level):
  // every new record chains on the one it replaced; no cid is ever written twice.
  const seenCids = new Set([storage.dump().lithium_data.cid]);
  // Every record's ancestry as stored (the descent oracle below judges from these, not the page).
  const ancOf = new Map([[storage.dump().lithium_data.cid, storage.dump().lithium_data.anc]]);
  // Every items list a record ever held (what an upload may legitimately carry).
  const storedItems = new Set([canonical(storage.dump().lithium_data.fields.items)]);
  storage.api('observer').local.onChanged.addListener((changes) => {
    const ch = changes.lithium_data;
    if (!ch) return;
    const { oldValue, newValue } = ch;
    if (!newValue) { violate('lithium_data removed'); return; }
    if (seenCids.has(newValue.cid)) violate(`cid ${newValue.cid} written twice`);
    seenCids.add(newValue.cid);
    ancOf.set(newValue.cid, Array.isArray(newValue.anc) ? newValue.anc : []);
    if (newValue.fields) storedItems.add(canonical(newValue.fields.items));
    if (oldValue && typeof oldValue.cid === 'string' && newValue.base !== oldValue.cid) {
      // Caused by a late landing: the late record itself, or the write that was in flight under a
      // valid grant when the late one landed (its base is the record the late one replaced).
      if (!lateCids.has(newValue.cid) && !lateCids.has(oldValue.cid)) {
        violate(`storage fork: ${newValue.cid} (base ${newValue.base}) replaced ${oldValue.cid}`);
        return;
      }
      // Beyond the premise: the edits only the overwritten record had are lost, which the oracle
      // accepts because this fork is surfaced (D29).
      const kept = new Set((newValue.fields.items || []).map((i) => i.id));
      const lost = (oldValue.fields && oldValue.fields.items ? oldValue.fields.items : []).map((i) => i.id).filter((id) => !kept.has(id));
      lateForks.push({ cid: newValue.cid, lost });
      note(`late landing ${newValue.cid} forked over ${oldValue.cid}, lost ${lost.join(',') || 'nothing'}`);
    }
  });

  // No non-descendant upload (plan Task 6; D7, K3): a PATCH over a Known cloud version uploads the
  // record its in-flight entry names (cidAtStart, persisted in the same task right before the PATCH,
  // A3-2), and that record must be the stored synced one or descend from it; a record that does not
  // is compared with the cloud first (a landing or an adoption then makes the synced cid one of its
  // ancestors). Judged only while the page holds a valid sync grant: after a lost lease another
  // page may move the synced cid, and the precondition is what stops that PATCH (multipage.sync).
  const descent = { checked: 0 };
  function checkDescent(pageId) {
    // A PATCH sent after its page lost the sync grant is exempt: another page may have moved the
    // synced cid meanwhile, and that PATCH is stopped by its precondition (multipage.sync, "A's
    // PATCH outlives its lease ...").
    if (!ledger.validGrants(pageId, 'sync', { L, delta: DELTA }).length) return;
    const dump = storage.dump();
    const view = dump.lithium_sync || {};
    const entries = Array.isArray(view.inflight) ? view.inflight.filter((e) => e && e.uid === S.UID) : [];
    const entry = entries[entries.length - 1];
    if (!entry) { violate(`${pageId} PATCHes with no in-flight entry`); return; }
    descent.checked += 1;
    const { cidAtStart } = entry;
    const { syncedCid } = view;
    // The committed record itself first: its storage event may still be delayed (delaySet).
    const anc = dump.lithium_data && dump.lithium_data.cid === cidAtStart ? dump.lithium_data.anc : ancOf.get(cidAtStart);
    const descends = syncedCid !== null && syncedCid !== undefined
      && (cidAtStart === syncedCid || (anc || []).includes(syncedCid));
    if (!descends) violate(`${pageId} uploads ${cidAtStart}, not a descendant of the synced ${syncedCid}, without a compare`);
  }

  // Hooks installed before the page's first script: the ledger on its ports, the issue check on
  // its storage.local.set, and a one-shot injected failure of its next storage.local.get.
  function instrument(window, pageId) {
    ledger.attach(window, pageId);
    if (sync) {
      const realFetch = window.fetch;
      window.fetch = (url, options = {}) => {
        const method = String(options.method || 'GET').toUpperCase();
        if (method === 'PATCH' && String(url).includes('currentDocument.updateTime')) checkDescent(pageId);
        // After an off-chain write, the next cloud request any page sends must be the compare GET
        // (counted, so the default seeds show the guarded situation is reached), not a PATCH (which
        // the descent check above would judge).
        if (offChainPending && String(url).includes('firestore.googleapis.com')) {
          offChainPending = false;
          if (method === 'GET') tally.offChainCompared += 1;
        }
        return realFetch(url, options);
      };
    }
    const local = window.chrome.storage.local;
    const realSet = local.set;
    const realGet = local.get;
    local.set = (items) => {
      if (!L) readParams(window.LITHIUM_LOCK_PARAMS); // a write during the first page's own boot
      onIssue(pageId, items);
      return realSet(items);
    };
    local.get = (keys) => {
      if (failGetPages.delete(pageId)) {
        note(`${pageId} get fails (injected)`);
        return Promise.reject(new Error('storage.local.get: injected failure'));
      }
      return realGet(keys);
    };
  }

  function readParams(p) {
    ({ L_MS: L, Q_MS: Q, DELTA_MS: DELTA } = p);
  }

  async function openPage() {
    const opts = { beforeScripts: instrument };
    const page = sync ? await world.openPage(opts) : await world.openPage({ ...opts, scripts: [...STORE_SCRIPTS] });
    if (!sync) page.run("I18N.setLang('zh-CN');");
    if (!L) readParams(page.window.LITHIUM_LOCK_PARAMS);
    page.window.__report = (id, json) => {
      results.set(id, JSON.parse(json));
      note(`${page.id} ${id} -> ${json}`);
    };
    page.window.__fork = (json) => { forks.push(`${page.id} ${json}`); note(`${page.id} FORK ${json}`); };
    page.run("LithiumStore.subscribe((e) => { if (e.type === 'fork') __fork(JSON.stringify(e)); });");
    if (!sync) page.run('LithiumStore.load();'); // a newtab page loads in its own init()
    live.push({ page, frozenUntil: null, failGetOnThaw: false, hiddenUntil: null });
    note(`open ${page.id}`);
    return page;
  }

  const active = () => live.filter((p) => p.frozenUntil === null);

  async function thaw(entry) {
    const order = rng.shuffle(thawLabels);
    entry.frozenUntil = null;
    if (entry.failGetOnThaw) {
      entry.failGetOnThaw = false;
      failGetPages.add(entry.page.id);
    }
    note(`thaw ${entry.page.id} order=${order.join(',')}`);
    await entry.page.thaw({ order });
  }

  async function thawDue() {
    for (const entry of [...live]) {
      if (entry.frozenUntil !== null && clock.now() >= entry.frozenUntil) await thaw(entry);
    }
  }

  // A hidden page is shown again when its time is up (and it is not frozen: a frozen document runs
  // no handler), or at the quiesce (`all`).
  function showDue(all = false) {
    for (const entry of live) {
      if (entry.hiddenUntil === null || entry.frozenUntil !== null) continue;
      if (!all && clock.now() < entry.hiddenUntil) continue;
      entry.hiddenUntil = null;
      note(`show ${entry.page.id}`);
      entry.page.show();
    }
  }
  // The stored record is not the synced one (an edit no page uploaded yet).
  const storedDirty = () => {
    const dump = storage.dump();
    return !dump.lithium_sync || dump.lithium_sync.syncedCid !== dump.lithium_data.cid;
  };
  const tally = {
    manualUpload: 0, otherDevice: 0, offChain: 0, offChainCompared: 0, hide: 0, closedDirty: 0, finalClosedDirty: 0,
  };
  let offChainPending = false; // an off-chain write no page has sent a cloud request after yet
  let otherSeq = 0;
  let offChainSeq = 0;

  // A hung set lands (or fails) when its time comes: past L + Q, so another page may have written
  // in between (a late landing, A3 / R-LOCK8), or its commit sees a lost grant and a rejection.
  function settleHangs(all = false) {
    for (const h of [...hangs]) {
      if (!all && clock.now() < h.dueAt) continue;
      hangs.splice(hangs.indexOf(h), 1);
      note(`hung set of ${h.pageId} ${h.outcome === 'resolve' ? 'lands' : 'is rejected'}`);
      if (h.outcome === 'resolve') h.handle.resolve();
      else h.handle.reject(new Error('storage.local.set: injected failure after hang'));
    }
  }

  // One step without moving time: queued deliveries plus timers due now (port messages ride 0 ms
  // timers of the runtime double).
  async function step() {
    await clock.drainDeliveries();
    await clock.advance(0);
  }

  // Steps until `page` issued a new lithium_data set (true), or gives up.
  async function untilIssued(page, rounds = 12) {
    const before = issuedBy.get(page.id) || 0;
    for (let i = 0; i < rounds; i += 1) {
      if ((issuedBy.get(page.id) || 0) > before) return true;
      await step();
    }
    return (issuedBy.get(page.id) || 0) > before;
  }

  function freezeFor(entry, ms) {
    entry.frozenUntil = clock.now() + ms;
    entry.page.freeze();
    note(`freeze ${entry.page.id} for ${ms}`);
  }

  // Sometimes longer than the lease (A1, revoke + Q), sometimes short.
  const freezeMs = () => (rng.chance(0.5) ? rng.int(L, L + 15000) : rng.int(200, L - 1));

  const actions = {
    // `ending`: '' (a plain append), 'abort' (the mutator answers { abort }) or 'throw'; `chosen`:
    // the page entry, else a random active one.
    commit(ending = '', chosen = null) {
      const entries = active();
      if (!entries.length) return null;
      const entry = chosen || rng.pick(entries);
      const { page } = entry;
      commitSeq += 1;
      const id = `m-${page.id}-${commitSeq}`;
      results.set(id, null);
      note(`${page.id} commit ${id}${ending ? ` (${ending})` : ''}`);
      const item = JSON.stringify({ id, type: 'link', name: id, url: `https://m.test/${commitSeq}`, size: '1x1' });
      const tail = { '': '', abort: "return { abort: 'test' };", throw: "throw new Error('test mutator');" }[ending];
      page.run(`LithiumStore.commit((d) => { d.items.push(${item}); ${tail} })
        .then((r) => __report('${id}', JSON.stringify(r)), (e) => __report('${id}', JSON.stringify({ status: 'threw', error: String(e) })));`);
      return entry;
    },
    abortCommit() {
      actions.commit(rng.chance(0.5) ? 'abort' : 'throw');
    },
    // The next set is rejected (write-failed under a valid grant).
    failSet() {
      storage.failNext('set');
      setFaults.push({ kind: 'fail' });
      note('failNext set');
      actions.commit();
    },
    // Beyond the premise: the next set hangs, longer than L + Q (the page stops renewing its grant
    // after L - delta, ruling R-T15a), then lands (a late landing: a fork if another page wrote
    // meanwhile) or is rejected (write-failed after a lost grant).
    lateSet() {
      const handle = storage.hangNext('set');
      const holdMs = rng.int(L + Q + 500, L + Q + 20000);
      const outcome = rng.chance(0.65) ? 'resolve' : 'reject';
      setFaults.push({ kind: 'hang', handle, holdMs, outcome });
      note(`hangNext set for ${holdMs} then ${outcome}`);
      actions.commit();
    },
    // The write is issued and resolves while its page is frozen past L + Q; on thaw the grant is
    // lost, so the verdict re-reads, and that read fails: write-unknown (§4.4 verdict).
    // No other random action runs until the set is issued (or the commit ends without one).
    async unknownVerdict() {
      const entry = actions.commit();
      if (!entry) return;
      const id = `m-${entry.page.id}-${commitSeq}`;
      freezeOnIssue.add(entry.page.id);
      for (let waited = 0; freezeOnIssue.has(entry.page.id) && results.get(id) === null && waited < 60000; waited += 100) {
        await clock.advance(100);
        await thawDue();
        settleHangs();
      }
      freezeOnIssue.delete(entry.page.id);
    },
    // A1 three times in a row: the page is frozen past L + Q the moment it receives its grant, on
    // the first try and on both redos (COMMIT_REDO_MAX), so every grant has been revoked before the
    // write: lock-lost, nothing written. No other random action runs until that commit settled
    // (a background kill in between re-sends the request and breaks the pattern).
    async starve() {
      // A page with no commit in flight, so the next requests it posts are this commit's.
      const busy = (id) => [...results].some(([k, r]) => r === null && k.startsWith(`m-${id}-`));
      const entries = active().filter((e) => !busy(e.page.id) && !starving.get(e.page.id));
      if (!entries.length) return;
      const entry = rng.pick(entries);
      starving.set(entry.page.id, 3);
      note(`starve ${entry.page.id}`);
      actions.commit('', entry);
      const id = `m-${entry.page.id}-${commitSeq}`;
      for (let waited = 0; results.get(id) === null && live.includes(entry) && waited < 150000; waited += 500) {
        await clock.advance(500);
        await thawDue();
        settleHangs();
      }
      starving.delete(entry.page.id);
    },
    // storage.session writes fail (the broker withholds grants and acks, rule "写入顺序").
    sessionFail() {
      const n = rng.int(1, 3);
      world.session.failWrites(n);
      note(`session failWrites ${n}`);
    },
    // The background dies while a (slow, below Q) write is in flight: unsettled hello, settled (rule 6).
    async killDuringWrite() {
      const commitMs = rng.int(500, Q - 500);
      storage.delayNext('set', { commitMs });
      setFaults.push({ kind: 'delay' });
      note(`delayNext set commitMs=${commitMs} (kill during write)`);
      const entry = actions.commit();
      if (entry) await untilIssued(entry.page);
      await actions.killBackground();
    },
    // A freeze inside the page's own commit: after a random number of delivery rounds (request,
    // grant, locked read, write issue ...), so the cut lands at every step of the write frame.
    async commitAndFreeze() {
      const entry = actions.commit();
      if (!entry) return;
      const steps = rng.int(0, 8);
      for (let i = 0; i < steps; i += 1) await step();
      note(`(${steps} steps)`);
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
      if (sync && storedDirty()) tally.closedDirty += 1;
      note(`close ${page.id}`);
      page.close();
    },
    // Sync variant (Task 6). A manual upload on a visible page (its result is the page's own
    // business: refused, compared or sent, the oracle judges what reaches the cloud).
    manualUpload() {
      const entries = active().filter((e) => e.hiddenUntil === null);
      if (!entries.length) return;
      const { page } = rng.pick(entries);
      tally.manualUpload += 1;
      note(`${page.id} manual upload`);
      page.run('syncToCloud({ force: true }).catch(() => {})');
    },
    // Another device rewrites the cloud: the current document plus one item.
    otherDevice() {
      const doc = world.cloud.getDoc(S.UID);
      if (!doc) return;
      otherSeq += 1;
      const id = `x-${otherSeq}`;
      const items = [...(Array.isArray(doc.fields.items) ? doc.fields.items : []),
        { id, type: 'link', name: id, url: `https://x.test/${otherSeq}`, size: '1x1' }];
      const { format_version: _fv, ...fields } = doc.fields;
      const next = world.cloud.setDoc(S.UID, { ...fields, items });
      cloudVersions.push({ updateTime: next.updateTime, items, by: 'other' });
      tally.otherDevice += 1;
      note(`other device writes ${id} (${next.updateTime})`);
    },
    // A stage-2 page (no store, no lock) rewrites the sync view with a synced cid that is not on the
    // stored record's chain (D7: partial write, shell rebuild): the record is now a dirty
    // non-descendant, which the next upload must compare first. Only while no page is in a sync
    // task (a raw write racing the store's own would lose its update) and no set fault is armed
    // (the storage double hands it to the next set, whoever issues it).
    offChain() {
      if (setFaults.length || live.some(({ page }) => page.run('_getSyncDebugState().syncBusy'))) return;
      const { lithium_sync: view } = storage.dump();
      offChainSeq += 1;
      tally.offChain += 1;
      offChainPending = true;
      note(`legacy page moves the synced cid off the chain (off-chain-${offChainSeq})`);
      storage.api(LEGACY_WRITER).local.set({ lithium_sync: { ...view, seq: view.seq + 1, syncedCid: `off-chain-${offChainSeq}` } });
    },
    // A page hidden for a while (sometimes past a lease, sometimes briefly).
    hide() {
      const entries = active().filter((e) => e.hiddenUntil === null);
      if (!entries.length) return;
      const entry = rng.pick(entries);
      const ms = rng.chance(0.5) ? rng.int(500, 5000) : rng.int(20000, 90000);
      entry.hiddenUntil = clock.now() + ms;
      tally.hide += 1;
      note(`hide ${entry.page.id} for ${ms}`);
      entry.page.hide();
    },
    // A commit, then the page closes a few steps later: before its own upload debounce, so another
    // visible page has to upload the edit (A4-3).
    async commitAndClose() {
      if (live.length <= MIN_PAGES) await openPage();
      const entry = actions.commit();
      if (!entry) return;
      const steps = rng.int(0, 6);
      for (let i = 0; i < steps; i += 1) await step();
      const i = live.indexOf(entry);
      if (i < 0 || live.length <= MIN_PAGES) return;
      live.splice(i, 1);
      if (storedDirty()) tally.closedDirty += 1;
      note(`close ${entry.page.id} after its commit (${steps} steps)`);
      entry.page.close();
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
        setFaults.push({ kind: 'delay' });
        note(`delayNext set commitMs=${commitMs} settleMs=+${lag} (event first)`);
      } else {
        storage.delayNext('set', { commitMs, eventMs: lag });
        setFaults.push({ kind: 'delay' });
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
  const BASE_WEIGHTS = {
    commit: 30, commitAndFreeze: 8, advance: 18, freeze: 4, close: 3, open: 4, delayEvents: 4, delaySet: 6,
    delayGet: 3, killBackground: 2, abortCommit: 2, failSet: 2, lateSet: 2, unknownVerdict: 2, starve: 1,
    sessionFail: 1, killDuringWrite: 2,
  };
  // Another device's write meets a dirty record almost always, and 3b has no periodic pull, so the
  // run then ends with conflicts (correctly: each page compares on its own, S6); so does an edit
  // after an off-chain write. Only some runs have these, so that the others can show the dirty
  // record ending uploaded.
  const otherDevices = sync && (typeof seed === 'number' ? seed % 2 === 0 : rng.chance(0.5)); // even seeds
  const WEIGHTS = sync
    ? { ...BASE_WEIGHTS, manualUpload: 3, otherDevice: otherDevices ? 1 : 0, offChain: otherDevices ? 2 : 0, hide: 4, commitAndClose: 3 }
    : BASE_WEIGHTS;

  const pages = rng.int(3, 5);
  for (let i = 0; i < pages; i += 1) await openPage();
  await clock.advance(100);

  for (let round = 0; round < rounds; round += 1) {
    const name = rng.weighted(WEIGHTS);
    await actions[name]();
    await clock.advance(rng.int(0, 400));
    await thawDue();
    showDue();
    settleHangs();
  }

  // Quiesce: the background may start again, every page thaws, every wait (waitTimeout, U, backoff)
  // runs out.
  note('quiesce');
  starving.clear();
  world.unblockBackgroundStart();
  for (const entry of [...live]) if (entry.frozenUntil !== null) await thaw(entry);
  showDue(true);
  settleHangs(true);
  // Hangs armed but not yet taken by a set: let them pass straight through.
  for (const f of setFaults) if (f.kind === 'hang') f.handle.resolve();
  await clock.advance(120000);
  settleHangs(true);
  failGetPages.clear();
  // Sync variant: one last edit whose page closes as soon as it is saved, before its own upload
  // debounce, with no edit after it: only another visible page can upload it (A4-3).
  if (sync) {
    if (live.length <= MIN_PAGES) await openPage();
    const entry = actions.commit('', rng.pick(live));
    const id = `m-${entry.page.id}-${commitSeq}`;
    for (let waited = 0; results.get(id) === null && waited < 1500; waited += 50) await clock.advance(50);
    live.splice(live.indexOf(entry), 1);
    if (storedDirty()) tally.finalClosedDirty += 1;
    note(`close ${entry.page.id} right after its last edit (${JSON.stringify(results.get(id))})`);
    entry.page.close();
    await clock.advance(120000);
  }
  // Sync variant: the state right after the quiesce, before the liveness probes below commit and
  // upload on every live page (which would carry a closed page's unuploaded edit along).
  const quiesced = sync ? {
    dump: storage.dump(),
    cloudItems: world.cloud.getDoc(S.UID).fields.items,
    conflicts: live.filter(({ page }) => page.run('fbGetSyncConflict() !== null')).length,
  } : null;

  // Liveness: after the quiesce every live page saves. failNext faults still armed (their commit
  // never got to write) each take one probe, so a write-failed probe is retried that often.
  const probes = [];
  let leftoverFails = setFaults.filter((f) => f.kind === 'fail').length;
  for (const { page } of live) {
    let r = null;
    for (let attempt = 0; attempt === 0 || (r && r.status === 'write-failed' && leftoverFails-- > 0); attempt += 1) {
      const id = `m-probe-${page.id}-${attempt}`;
      results.set(id, null);
      note(`${page.id} probe ${id}`);
      page.run(`LithiumStore.commit((d) => { d.items.push({ id: '${id}', type: 'link', name: 'P', url: 'https://probe.test/', size: '1x1' }); })
        .then((r) => __report('${id}', JSON.stringify(r)));`);
      for (let waited = 0; results.get(id) === null && waited < 60000; waited += 250) await clock.advance(250);
      r = results.get(id);
    }
    probes.push({ pageId: page.id, result: r });
  }
  await clock.advance(60000); // leftover delayed reads (up to L + 5 s) and event delays run out

  return {
    world, trace, violations, results, forks, issued: () => issued, live: live.map((e) => e.page),
    sync, cloudVersions, storedItems, lateCids, lateForks, probes, ledger, tally, descent, quiesced, otherDevices,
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
    if (id !== DEFAULT_ITEM.id && !id.startsWith('m-') && !(run.sync && id.startsWith('x-'))) problems.push(`unexpected item id ${id}`);
  }
  if (!counts.has(DEFAULT_ITEM.id)) problems.push('default item lost');
  const okCids = [];
  const lostToFork = new Set(run.lateForks.flatMap((f) => f.lost));
  for (const [id, r] of results) {
    const present = counts.has(id);
    if (r && r.status === 'ok') {
      okCids.push(r.cid);
      if (!present && !lostToFork.has(id)) problems.push(`ok commit ${id} (cid ${r.cid}) lost without a fork`);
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
  // Fork events only for late landings (beyond the premise), never otherwise.
  for (const f of forks) {
    const e = JSON.parse(f.slice(f.indexOf(' ') + 1));
    if (!run.lateCids.has(e.cid) && !run.lateCids.has(e.overwrittenCid)) problems.push(`fork event not caused by a late landing: ${f}`);
  }
  for (const { pageId, result } of run.probes) {
    if (!result || result.status !== 'ok') problems.push(`liveness probe on ${pageId}: ${JSON.stringify(result)}`);
  }
  const orderDenies = run.ledger.denies.filter((d) => d.reason === 'order');
  if (orderDenies.length) problems.push(`lock-order denies: ${JSON.stringify(orderDenies)}`);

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
    if (run.sync && w.ctxId === LEGACY_WRITER && w.keys.join() === 'lithium_sync') continue; // offChain
    if (!w.ctxId.startsWith('page-') || !allowed) problems.push(`local write outside the store: ${JSON.stringify(w)}`);
  }
  const dataWrites = localWrites.filter((w) => w.keys.includes('lithium_data')).length;
  if (dataWrites !== run.issued()) problems.push(`${dataWrites} lithium_data writes logged, ${run.issued()} checked at issue`);
  if (run.sync) problems.push(...checkCloud(run, counts, lostToFork));
  if (world.errors.length) problems.push(`world errors: ${world.errors.map((e) => `${e.ctxId} ${e.error}`).join('; ')}`);
  return problems;
}

// The cloud (sync variant). This device is the only writer and only ever appends, so a newer cloud
// version never lacks an item of an older one: a shrink is an older snapshot PATCHed over a newer
// cloud version (no compare). Every version is the items of some record this device stored (no
// phantom upload); the cloud never holds an item storage lacks; every PATCH had a precondition.
// Items a late landing's fork took out of storage (surfaced, D29) are exempt from both item checks:
// they may have been uploaded before the fork, and a later upload no longer carries them.
function checkCloud(run, localCounts, lostToFork) {
  const problems = [];
  if (preconditionViolations.length) {
    problems.push(`PATCH without a precondition: ${preconditionViolations.splice(0).map((v) => v.url).join(', ')}`);
  }
  const ids = (items) => (Array.isArray(items) ? items.map((i) => i.id) : []);
  run.cloudVersions.forEach((v, i) => {
    if (i > 0 && v.by !== 'other' && !run.storedItems.has(canonical(v.items))) problems.push(`cloud version ${v.updateTime} holds items no record had`);
    if (i === 0) return;
    const now = new Set(ids(v.items));
    const dropped = ids(run.cloudVersions[i - 1].items).filter((id) => !now.has(id) && !lostToFork.has(id));
    if (dropped.length) problems.push(`cloud version ${v.updateTime} dropped ${dropped.join(', ')} (older snapshot over a newer version)`);
  });
  const last = run.cloudVersions[run.cloudVersions.length - 1];
  const conflicts = run.live.filter((page) => page.run('fbGetSyncConflict() !== null')).length;
  for (const id of ids(last.items)) {
    // Another device's item stays out of storage while the differing cloud waits as a conflict.
    if (id.startsWith('x-') && conflicts) continue;
    if (!localCounts.has(id) && !lostToFork.has(id)) problems.push(`cloud item ${id} is not in storage`);
  }
  // Task 6: with no conflict pending, the dirty record was uploaded by some visible page (a page
  // closed before its own upload included): storage is synced and the cloud holds exactly its items.
  // Judged right after the quiesce (before the probes upload on every page) and at the end.
  const synced = (dump, cloudItems, when) => {
    const localIds = ids(dump.lithium_data.fields.items).sort();
    if (!dump.lithium_sync || dump.lithium_sync.syncedCid !== dump.lithium_data.cid) {
      problems.push(`${when}: no conflict pending, yet the stored record ${dump.lithium_data.cid} is unuploaded (synced ${dump.lithium_sync && dump.lithium_sync.syncedCid})`);
      return false;
    }
    if (canonical(ids(cloudItems).sort()) !== canonical(localIds)) {
      problems.push(`${when}: no conflict pending, yet the cloud holds ${ids(cloudItems).join(',')} and storage ${localIds.join(',')}`);
      return false;
    }
    return true;
  };
  const atQuiesce = !run.quiesced.conflicts && synced(run.quiesced.dump, run.quiesced.cloudItems, 'after the quiesce');
  const atEnd = !conflicts && synced(run.world.storage.dump(), last.items, 'at the end');
  run.endedSynced = atQuiesce && atEnd;
  return problems;
}

function summary(run) {
  const tally = {};
  for (const r of run.results.values()) {
    const key = r ? r.status : 'pending';
    tally[key] = (tally[key] || 0) + 1;
  }
  if (run.lateForks.length) tally['late-fork'] = run.lateForks.length;
  if (run.sync) {
    const ops = run.world.cloud.requests.map((r) => r.op);
    tally.cloud = {
      GET: ops.filter((o) => o === 'GET').length,
      PATCH: ops.filter((o) => o === 'PATCH').length,
      versions: run.cloudVersions.length,
      conflicts: run.live.filter((p) => p.run('fbGetSyncConflict() !== null')).length,
    };
    Object.assign(tally, run.tally, { descentChecked: run.descent.checked });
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
    const filter = `${opts.sync ? 'sync' : 'store'} seed ${seed}:`;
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
      const tally = summary(run);
      expect(tally.ok).toBeGreaterThan(0);
      if (DEFAULT_SEEDS.includes(seed)) {
        aggregate.runs += 1;
        for (const [k, n] of Object.entries(tally)) if (typeof n === 'number') aggregate.counts[k] = (aggregate.counts[k] || 0) + n;
      }
    }, 60000);
  }

  // Between them the default seeds drive every failure branch the oracle judges (phantom writes on
  // lock-lost / write-failed / aborted, the write-unknown subset, a late landing's fork). Skipped
  // when not every default seed ran (SEED= or a -t filter).
  it('the default seeds together reach every outcome the oracle judges', (ctx) => {
    if (aggregate.runs < DEFAULT_SEEDS.length) ctx.skip();
    if (process.env.RANDOM_SUMMARY) console.log(`default store seeds: ${JSON.stringify(aggregate.counts)}`);
    const missing = MUST_REACH.filter((k) => !aggregate.counts[k]);
    expect(missing, `outcomes over the default seeds: ${JSON.stringify(aggregate.counts)}`).toEqual([]);
  });
});

describe('randomized multi-page interleaving, signed-in newtab pages with uploads (spec §10.3; stage 2 Task 15)', () => {
  for (const seed of seedList(DEFAULT_SYNC_SEEDS)) {
    it(`sync seed ${seed}: the store invariants hold and the cloud never goes back`, async () => {
      const run = await runAndCheck(seed, { sync: true });
      expect(summary(run).ok).toBeGreaterThan(0);
      // Uploads did happen; with other devices or an off-chain write a run may turn to conflicts
      // early (correctly), so there only cloud traffic is required.
      if (run.otherDevices) expect(run.world.cloud.requests.filter((r) => r.op === 'GET' || r.op === 'PATCH').length).toBeGreaterThan(0);
      else expect(run.cloudVersions.length).toBeGreaterThan(1);
      if (DEFAULT_SYNC_SEEDS.includes(seed)) {
        syncAggregate.runs += 1;
        const counts = { ...run.tally, descentChecked: run.descent.checked };
        if (run.tally.finalClosedDirty && run.endedSynced) counts.closedDirtyThenSynced = 1;
        for (const [k, n] of Object.entries(counts)) syncAggregate.counts[k] = (syncAggregate.counts[k] || 0) + n;
      }
    }, 60000);
  }

  // Task 6: between them the default sync seeds run every new operation, check the descent of real
  // uploads, and end synced after closing a page that held an unuploaded edit. Skipped when not
  // every default seed ran.
  it('the default sync seeds together reach every operation and outcome Task 6 adds', (ctx) => {
    if (syncAggregate.runs < DEFAULT_SYNC_SEEDS.length) ctx.skip();
    if (process.env.RANDOM_SUMMARY) console.log(`default sync seeds: ${JSON.stringify(syncAggregate.counts)}`);
    const missing = SYNC_MUST_REACH.filter((k) => !syncAggregate.counts[k]);
    expect(missing, `over the default sync seeds: ${JSON.stringify(syncAggregate.counts)}`).toEqual([]);
  });
});
