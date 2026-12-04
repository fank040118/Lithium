import { describe, it, expect, vi, afterEach } from 'vitest';
import * as S from './characterization/support.js';
import { seedStoreRecords, authRecord } from './helpers/seedStoreRecords.js';
import { loadFirebaseModule } from './helpers/loadFirebaseModule.js';
import { createMockChromeStorage } from './helpers/mockChromeStorage.js';
import { createRoutedFetch, jsonResponse, deferred } from './helpers/mockFetch.js';
import {
  setupSignedInFirebase, firestoreGetRoute, firestorePatchRoute, preconditionOf, SEED_UPDATE_TIME, TEST_UID,
} from './helpers/setupSignedInFirebase.js';
import { installGlobalsStore } from './helpers/globalsStore.js';
import { mountAuthDom } from './helpers/authDomFixture.js';
import { installUiMocks } from './helpers/uiMocks.js';
import { canonLink } from './helpers/canonicalItems.js';

// World-based tests boot whole pages; under a loaded machine the 5 s default flakes.
vi.setConfig({ testTimeout: 30000 });

// Stage 3a Task 2: firebase.js's auth goes through the store (lithium_auth, sessionId CAS; spec §4.5,
// §6.5, D8), and every page follows another page's sign-in, sign-out, account switch and token
// refresh (D9; K4, S-H1, S-M3). Addendum A2-2 .. A2-10. Cross-page cases run in the stage-0 world on
// the real store; single-page cases use the globals store double (its updateAuth keeps the CAS).
// Token values are fakes.

// ── shared ───────────────────────────────────────────────────────────────────────────────────────

const L1 = { id: 'l1', type: 'link', name: 'One', url: 'https://one.example/', size: '1x1' };
const json = (page, code) => JSON.parse(page.run(`JSON.stringify(${code})`));
const stored = (world) => world.storage.dump();
const patches = (world) => S.requestsOf(world.cloud, 'PATCH');
const $ = (page, id) => page.document.getElementById(id);
const dialogOpen = (page) => !$(page, 'sync-conflict-overlay').classList.contains('hidden');

function watchToasts(page) {
  page.run(`globalThis.__toasts = [];
    (() => { const show = showToast; showToast = (m, v) => { __toasts.push(m); return show(m, v); }; })();`);
}
const toasts = (page) => json(page, '__toasts');
const tr = (page, key) => page.run(`t(${JSON.stringify(key)})`);

// Holds the next securetoken response of any page until release(); `rotateTo` replaces the refresh
// token in it (the cloud double echoes the one sent, as Firebase usually does).
function holdNextToken(world, { rotateTo = null } = {}) {
  const orig = world.cloud.fetch;
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const state = { held: false, release: () => release() };
  world.cloud.fetch = (url, options = {}) => {
    if (!String(url).includes('securetoken.googleapis.com') || state.held) return orig(url, options);
    state.held = true;
    world.cloud.fetch = orig;
    return gate.then(() => orig(url, options)).then(async (res) => {
      if (!rotateTo || res.status !== 200) return res;
      const body = await res.clone().json();
      world.cloud.seedRefreshToken(rotateTo, body.user_id);
      return new Response(JSON.stringify({ ...body, refresh_token: rotateTo }), { status: 200, headers: { 'content-type': 'application/json' } });
    });
  };
  return state;
}

// Starts a token refresh on `page` (its id token dropped first); the outcome lands in __tok.
function startRefresh(page) {
  page.run(`_idToken = null; _tokenExpiry = 0; globalThis.__tok = 'pending';
    _getToken().then((t) => { globalThis.__tok = t; }, (e) => { globalThis.__tok = 'error:' + (e && e.code); });`);
}

async function signedInPages(n, { seed = {}, accounts } = {}) {
  const world = S.newWorld(accounts ? { accounts } : {});
  const doc = world.cloud.setDoc(S.UID, S.docFields([L1]));
  world.storage.seed({ ...S.signedInSeed({ items: [L1], baselineTime: doc.updateTime }), ...seed });
  const pages = [];
  for (let i = 0; i < n; i += 1) pages.push(await world.openPage());
  await world.clock.advance(S.DEBOUNCE_MS * 3);
  return { world, pages, doc };
}

const logout = async (world, page) => {
  $(page, 'sync-logout-btn').click();
  await world.clock.flush();
};

// ── cross-page (D9) ──────────────────────────────────────────────────────────────────────────────

describe('following another page (D9)', () => {
  afterEach(() => S.assertWorldsClean());

  // Review Focus (todos/cross-tab-signout-revival.md): the refresh's answer arrives after another
  // page's sign-out; it is dropped, nothing is written, and the page ends signed out.
  it('late token refresh after another page signed out writes nothing', async () => {
    const { world, pages: [a, b] } = await signedInPages(2);
    const hold = holdNextToken(world, { rotateTo: 'rotated-refresh' });
    startRefresh(b);
    await world.clock.advance(50);
    expect(hold.held).toBe(true);

    await logout(world, a);
    const signedOut = stored(world).lithium_auth;
    expect(signedOut).toMatchObject({ signedOut: true });
    expect(b.run('fbIsSignedIn()')).toBe(false);

    hold.release();
    await world.clock.advance(500);
    expect(b.run('globalThis.__tok')).toBeNull();
    expect(stored(world).lithium_auth).toEqual(signedOut);
    expect(b.run('fbIsSignedIn()')).toBe(false);
    expect(b.errors).toEqual([]);
  });

  it('sign-out on page A signs page B out without a reload and B uploads nothing', async () => {
    const { world, pages: [a, b] } = await signedInPages(2);
    // B has an edit waiting for its debounced upload when A signs out.
    await S.runSettled(world, b, 'setMainGridColumns(9, true)');
    expect(b.run('_syncTimer !== null')).toBe(true);

    await logout(world, a);

    expect(b.run('fbIsSignedIn()')).toBe(false);
    expect(b.run('_syncTimer')).toBeNull();
    expect($(b, 'sync-login-section').classList.contains('hidden')).toBe(false);
    await S.runSettled(world, b, 'setMainGridColumns(10, true)');
    await world.clock.advance(S.DEBOUNCE_MS * 3);
    expect(patches(world)).toHaveLength(0);
    expect(stored(world).lithium_auth).toMatchObject({ signedOut: true });
  });

  it('sign-in to another account on page A resets page B\'s session and drops its queued tasks', async () => {
    const accounts = { 'b@example.com': { password: 'pw', uid: 'uid-b' } };
    const { world, pages: [a, b] } = await signedInPages(2, { accounts });
    world.cloud.setDoc('uid-b', S.docFields(S.CLOUD_ITEMS));
    await S.runSettled(world, b, 'setMainGridColumns(9, true)');
    const epochB = b.run('_authEpoch');
    expect(b.run('_syncTimer !== null')).toBe(true);

    await S.runSettled(world, a, "fbSignIn('b@example.com', 'pw')");

    expect(b.run('_syncTimer')).toBeNull();
    expect(b.run('_authEpoch')).toBeGreaterThan(epochB);
    expect(b.run('fbGetEmail()')).toBe('b@example.com');
    expect(b.run('_sessionId')).toBe(stored(world).lithium_auth.sessionId);
    await world.clock.advance(S.DEBOUNCE_MS * 3);
    // B's dirty edit belongs to uid-a's data: the followed switch asks, it never uploads into uid-b.
    expect(patches(world)).toHaveLength(0);
    expect(world.cloud.getDoc('uid-b').fields.items).toEqual(S.CLOUD_ITEMS);
  });

  it('token refresh on page A only updates page B\'s cache', async () => {
    const { world, pages: [a, b] } = await signedInPages(2);
    const sessionBefore = stored(world).lithium_auth.sessionId;
    const epochB = b.run('_authEpoch');
    const hold = holdNextToken(world, { rotateTo: 'rotated-refresh' });
    startRefresh(a);
    hold.release();
    await world.clock.advance(500);

    expect(a.run('globalThis.__tok')).toEqual(expect.any(String));
    expect(stored(world).lithium_auth).toMatchObject({ sessionId: sessionBefore, refresh: 'rotated-refresh', seq: 2 });
    expect(b.run('_authEpoch')).toBe(epochB);
    expect(b.run('_sessionId')).toBe(sessionBefore);
    expect(b.run('_refreshToken')).toBe('rotated-refresh');
    expect(b.run('fbIsSignedIn()')).toBe(true);
  });

  // Final review m5: another page stored emailVerified: true; this page has not followed it yet when
  // its rotated token is written. The write keeps the stored flag instead of resetting it.
  it('a rotated refresh token write keeps a stored emailVerified this page has not followed', async () => {
    const { world, pages: [a] } = await signedInPages(1);
    const before = stored(world).lithium_auth;
    expect(before.emailVerified).toBe(true);
    a.run('_emailVerified = false'); // memory before the event of the verification write arrives
    const hold = holdNextToken(world, { rotateTo: 'rotated-refresh' });
    startRefresh(a);
    hold.release();
    await world.clock.advance(500);

    expect(a.run('globalThis.__tok')).toEqual(expect.any(String));
    expect(stored(world).lithium_auth).toMatchObject({ sessionId: before.sessionId, refresh: 'rotated-refresh', emailVerified: true });
  });

  // S-M3 (A2-9): the switch happens through the login form shown in the verify pane.
  it('switching account in the verify pane does not reuse the old baseline', async () => {
    const accounts = { 'b@example.com': { password: 'pw', uid: 'uid-b' } };
    const world = S.newWorld({ accounts });
    const docB = world.cloud.setDoc('uid-b', S.docFields(S.CLOUD_ITEMS));
    // Signed in to the default account, unverified (the verify pane is up), on data synced with it
    // at a baseline whose updateTime equals uid-b's document: reusing it would skip the pull.
    world.storage.seed({
      ...seedStoreRecords(S.docFields(S.LOCAL_ITEMS), { syncedCid: true, baseline: docB.updateTime, baseUid: S.UID }),
      lithium_auth: authRecord({ uid: S.UID, emailVerified: false }),
    });
    const page = await world.openPage();
    expect($(page, 'auth-pane-verify').classList.contains('hidden')).toBe(false);

    await S.signInThroughForm(world, page, 'b@example.com');
    await world.clock.advance(S.DEBOUNCE_MS * 3);

    expect(stored(world).lithium_auth.uid).toBe('uid-b');
    expect(S.storedFields(stored(world)).items).toEqual(S.CLOUD_ITEMS);
    expect(stored(world).lithium_sync?.baseUid).toBe('uid-b');
    expect(page.run('fbGetSyncConflict()')).toBeNull();
    expect(patches(world)).toHaveLength(0);
  });

  it('delete account writes signed-out with CAS and other pages follow', async () => {
    const accounts = { 'user@example.com': { password: 'pw', uid: S.UID } };
    const { world, pages: [a, b] } = await signedInPages(2, { accounts });
    // The account's own refresh token: sign in once through the form so the cloud knows the account.
    await S.signInThroughForm(world, a, 'user@example.com');
    await world.clock.advance(S.DEBOUNCE_MS * 3);
    const before = stored(world).lithium_auth;
    expect(b.run('_sessionId')).toBe(before.sessionId);

    await S.runSettled(world, a, 'fbDeleteAccount()');

    const after = stored(world).lithium_auth;
    expect(after).toMatchObject({ signedOut: true, inc: before.inc, seq: before.seq + 1 });
    expect(after.sessionId).not.toBe(before.sessionId);
    expect(a.run('fbIsSignedIn()')).toBe(false);
    expect(b.run('fbIsSignedIn()')).toBe(false);
    expect(b.run('_sessionId')).toBe(after.sessionId);
    expect(stored(world)).not.toHaveProperty('_fb_refresh');
  });

  // Review I6: authCleared comes from lithium_auth, so a migrated device that signs in uploads.
  it('after the v1 migration (level 3), sign-in then an edit uploads', async () => {
    const accounts = { 'user@example.com': { password: 'pw', uid: S.UID } };
    const world = S.newWorld({ accounts });
    world.cloud.setDoc(S.UID, S.docFields(S.LOCAL_ITEMS));
    // A v1 device, signed out: the load migrates it (lithium_auth signed out at level 3).
    world.storage.seed({ ...S.localKeys(S.LOCAL_ITEMS), _fb_edit_rev: 1, _fb_synced_rev: 1 });
    const page = await world.openPage();
    expect(stored(world).lithium_migration.to).toBe(3);
    expect(stored(world)).not.toHaveProperty('_fb_refresh');

    await S.signInThroughForm(world, page, 'user@example.com');
    await world.clock.advance(S.DEBOUNCE_MS * 3);
    expect(patches(world)).toHaveLength(0);
    await S.runSettled(world, page, 'setMainGridColumns(10, true)');
    await world.clock.advance(S.DEBOUNCE_MS * 3);

    expect(patches(world)).toHaveLength(1);
    expect(world.cloud.getDoc(S.UID).fields.grid_columns).toBe(10);
  });

  it('a follow on a page with a pending conflict closes the dialog', async () => {
    const world = S.newWorld();
    world.cloud.setDoc(S.UID, S.docFields(S.CLOUD_ITEMS));
    world.storage.seed(S.signedInSeed({ baselineTime: S.STALE_UPDATE_TIME, editRev: 2, syncedRev: 1 }));
    const a = await world.openPage();
    const b = await world.openPage();
    await world.clock.advance(S.DEBOUNCE_MS * 3);
    // Stage 4 (A1-7): one stored pending, both pages mirror it, only the page whose task wrote it
    // opened the dialog (before stage 4 each page held and showed its own).
    expect(b.run('fbGetSyncConflict()')).not.toBeNull();
    expect(a.run('fbGetSyncConflict()')).toEqual(b.run('fbGetSyncConflict()'));
    expect([a, b].filter(dialogOpen)).toHaveLength(1);

    await logout(world, a);

    for (const p of [a, b]) {
      expect(p.run('fbGetSyncConflict()')).toBeNull();
      expect(dialogOpen(p)).toBe(false);
      expect(p.run('fbIsSignedIn()')).toBe(false);
    }
  });

  // A1-6, A1-8: frozen (unsupported-schema) data still signs out, and the other page follows.
  it('an auth event on an unsupported-schema page signs it out', async () => {
    const { world, pages: [a, b] } = await signedInPages(2, {
      seed: seedStoreRecords(S.docFields([L1]), { record: { schema: 2 }, auth: { uid: S.UID } }),
    });
    expect(b.run('LithiumStore.status().load')).toBe('unsupported-schema');
    expect(b.run('fbIsSignedIn()')).toBe(true);

    await logout(world, a);

    expect(stored(world).lithium_auth).toMatchObject({ signedOut: true });
    expect(stored(world).lithium_data.schema).toBe(2);
    expect(b.run('fbIsSignedIn()')).toBe(false);
  });

  // C1 cross-page (addendum B 0.9, R3-2): A switches to uid-b whose cloud is empty; B follows, asks
  // too, and A's choice clears B's conflict: nothing of B's reaches uid-b.
  it.each([
    ['sync-conflict-use-local', 1],
    ['sync-conflict-use-cloud', 0],
  ])('a switch to an empty-cloud account on page A uploads nothing from page A or the following page B (%s)', async (choice, imports) => {
    const accounts = { 'b@example.com': { password: 'pw', uid: 'uid-b' } };
    const world = S.newWorld({ accounts });
    world.storage.seed(seedStoreRecords(S.docFields(S.LOCAL_ITEMS), { dirty: true, baseUid: 'uid-a' }));
    const a = await world.openPage();
    const b = await world.openPage();

    await S.signInThroughForm(world, a, 'b@example.com');
    await world.clock.advance(S.DEBOUNCE_MS * 3);
    expect(b.run('fbGetEmail()')).toBe('b@example.com');
    for (const page of [a, b]) expect(json(page, 'fbGetSyncConflict()')).toMatchObject({ isAccountSwitch: true, cloudState: 'not-found' });
    expect(patches(world)).toHaveLength(0);

    $(a, choice).click();
    await world.clock.advance(S.DEBOUNCE_MS * 3);

    expect(a.run('fbGetSyncConflict()')).toBeNull();
    expect(b.run('fbGetSyncConflict()')).toBeNull();
    expect(dialogOpen(b)).toBe(false);
    await world.clock.advance(S.DEBOUNCE_MS * 3);
    // Only A's keep-local import (exists=false) ever reached uid-b; B sent nothing of its own.
    expect(patches(world)).toHaveLength(imports);
    expect(patches(world).every((r) => r.url.includes('currentDocument.exists=false'))).toBe(true);
  });

  // A2-10: the quarantine describes the local record, not the account.
  it('quarantine survives sign-out and an account switch and still pauses auto upload', async () => {
    const accounts = { 'b@example.com': { password: 'pw', uid: 'uid-b' } };
    const world = S.newWorld({ accounts });
    world.cloud.setDoc(S.UID, S.docFields([L1]));
    world.storage.seed({
      ...seedStoreRecords({ ...S.docFields([L1, { id: 'x', type: 'mystery', name: 'Future' }]) }, { syncedCid: true, baseUid: S.UID }),
      ...S.authKeys(),
    });
    const page = await world.openPage();
    await world.clock.advance(S.DEBOUNCE_MS * 3);
    expect(page.run('LithiumStore.status().quarantined')).toBe(true);

    await logout(world, page);
    expect(page.run('LithiumStore.status().quarantined')).toBe(true);
    await S.signInThroughForm(world, page, 'b@example.com');
    await world.clock.advance(S.DEBOUNCE_MS * 3);
    expect(page.run('LithiumStore.status().quarantined')).toBe(true);
    await S.runSettled(world, page, 'setMainGridColumns(10, true)');
    await world.clock.advance(S.DEBOUNCE_MS * 3);

    expect(patches(world)).toHaveLength(0);
    expect(page.run('LithiumStore.status().quarantined')).toBe(true);
  });
});

// Final review I1: the switch decision follows the stored baseline account, not only this page's
// memory of it. A follower page can miss the stored baseUid (hidden, its sync event skipped for an
// Absent baseline or a quarantine); its own later sign-in to another account must still ask.
describe('the switch decision after a missed baseline account (final review I1, world)', () => {
  afterEach(() => S.assertWorldsClean());

  const ACCOUNTS = {
    'x@example.com': { password: 'pw', uid: 'uid-x' },
    'y@example.com': { password: 'pw', uid: 'uid-y' },
  };

  it('a hidden follower that missed the stored baseUid gets the switch dialog on its own sign-in', async () => {
    const world = S.newWorld({ accounts: ACCOUNTS });
    // A device that never signed in, still on its defaults (stage 4 S3: with local edits its first
    // sign-in would ask and write no baseline account; defaults adopt the empty cloud, Q2).
    world.storage.seed(seedStoreRecords({}, { pristine: true }));
    const p = await world.openPage();
    const q = await world.openPage();
    p.hide();
    // uid-x's cloud is empty and Q's import never reaches it: the stored view names uid-x with an
    // Absent baseline and no synced cid, which P's sync event does not adopt. In this window Q's
    // first edit sends the import and its first backoff retry (1 s step plus the debounce); both
    // fail.
    await S.signInThroughForm(world, q, 'x@example.com');
    await world.clock.advance(S.DEBOUNCE_MS * 3);
    world.cloud.failNext({ op: 'PATCH', kind: 'network' });
    world.cloud.failNext({ op: 'PATCH', kind: 'network' });
    await S.runSettled(world, q, 'setMainGridColumns(10, true)');
    await world.clock.advance(S.DEBOUNCE_MS * 3);
    expect(stored(world).lithium_sync?.baseUid).toBe('uid-x');
    expect(world.cloud.getDoc('uid-x')).toBeFalsy();
    expect(patches(world)).toHaveLength(2); // both failures used up: none is left queued
    expect(p.run('fbGetEmail()')).toBe('x@example.com');
    expect(p.run('_baselineUid')).toBeNull(); // the missed baseline account

    await logout(world, q);
    expect(p.run('fbIsSignedIn()')).toBe(false);

    p.show();
    await S.signInThroughForm(world, p, 'y@example.com');
    await world.clock.advance(S.DEBOUNCE_MS * 3);

    expect(json(p, 'fbGetSyncConflict()')).toMatchObject({ isAccountSwitch: true, cloudState: 'not-found' });
    expect(dialogOpen(p)).toBe(true);
    expect(world.cloud.getDoc('uid-y')).toBeFalsy();
    expect(patches(world).filter((r) => r.url.includes('uid-y'))).toHaveLength(0);
  });

  // Stage 4 S3: replaces "a device that never signed in still uploads its local data on its first
  // sign-in" (§17 row 68's "unchanged" is revised): it asks with the first sign-in variant, not the
  // switch one, and uploads only after the import is chosen.
  it('a device that never signed in asks with the first sign-in variant before uploading its local data', async () => {
    const world = S.newWorld({ accounts: ACCOUNTS });
    world.storage.seed(seedStoreRecords(S.docFields(S.LOCAL_ITEMS), { dirty: true }));
    const page = await world.openPage();

    await S.signInThroughForm(world, page, 'x@example.com');
    await world.clock.advance(S.DEBOUNCE_MS * 3);

    expect(json(page, 'fbGetSyncConflict()')).toMatchObject({ kind: 'import', isAccountSwitch: false });
    expect(patches(world)).toHaveLength(0);
    expect(stored(world).lithium_sync?.baseUid).toBeNull();

    expect(await S.runSettled(world, page, "fbResolveSyncConflict('local')")).toEqual({ ok: true });
    expect(patches(world)).toHaveLength(1);
    expect(world.cloud.getDoc('uid-x').fields.items).toEqual(S.docFields(S.LOCAL_ITEMS).items);
    expect(stored(world).lithium_sync?.baseUid).toBe('uid-x');
  });
});

// Final fix 2 (smoke test): page B follows page A's sign-in (D9). B shows the time of the sync it
// adopted, as a reload would, never "Syncing..." forever; its sync view read fails closed (it waits
// for a read before pulling); A's sign-in stops when another page changes the session during its
// view read.
describe('a followed sign-in settles the follower (final fix 2, world)', () => {
  afterEach(() => S.assertWorldsClean());

  const syncing = (page) => tr(page, 'sidebar.sync.status.syncing');
  const status = (page) => $(page, 'sync-status-text').textContent;
  const settledShowsSynced = (page) => {
    expect(page.run('_syncState')).toBe('idle');
    expect(status(page)).not.toBe(syncing(page));
    expect(page.run('_lastSyncDisplayTs')).toBeGreaterThan(0);
    expect(page.run('_lastSyncDisplayTs')).toBe(page.run('_lastCloudTs'));
  };

  it('a hidden follower shows the synced time once it is shown, not "Syncing..."', async () => {
    const world = S.newWorld();
    world.cloud.setDoc(S.UID, S.docFields([L1]));
    world.storage.seed(seedStoreRecords(S.docFields([L1]), { syncedCid: true }));
    const a = await world.openPage();
    const b = await world.openPage();
    b.hide();

    await S.signInThroughForm(world, a, 'user@example.com');
    await world.clock.advance(S.DEBOUNCE_MS * 3);
    b.show();
    await world.clock.advance(S.DEBOUNCE_MS * 3);

    expect(b.run('fbIsSignedIn()')).toBe(true);
    settledShowsSynced(a);
    settledShowsSynced(b);
  });

  it('a visible follower whose own pull found the cloud empty shows the time of the other page\'s import', async () => {
    const world = S.newWorld();
    world.storage.seed(seedStoreRecords(S.docFields(S.LOCAL_ITEMS), { dirty: true }));
    const a = await world.openPage();
    const b = await world.openPage();

    await S.signInThroughForm(world, a, 'user@example.com');
    await world.clock.advance(S.DEBOUNCE_MS * 5);
    // Stage 4 S3: a device that never synced asks before importing; the import is A's choice.
    expect(json(a, 'fbGetSyncConflict()')).toMatchObject({ kind: 'import', isAccountSwitch: false });
    expect(patches(world)).toHaveLength(0);
    expect(await S.runSettled(world, a, "fbResolveSyncConflict('local')")).toEqual({ ok: true });
    await world.clock.advance(S.DEBOUNCE_MS * 5);

    expect(patches(world)).toHaveLength(1);
    expect(world.cloud.getDoc(S.UID).fields.items).toEqual(S.docFields(S.LOCAL_ITEMS).items);
    settledShowsSynced(a);
    settledShowsSynced(b);
  });

  // The not-ready wait ends with the time of the view it read, not "Syncing...": the other page's
  // sync happened while this page was not ready (its sync events only noted).
  it('a follower whose view read failed shows the synced time once the retry read succeeds', async () => {
    const world = S.newWorld();
    world.cloud.setDoc(S.UID, S.docFields([L1]));
    world.storage.seed(seedStoreRecords(S.docFields([L1]), { syncedCid: true }));
    const a = await world.openPage();
    const b = await world.openPage();
    b.run(`globalThis.__failRead = false;
      _readSyncViewResult = ((real) => () => (__failRead
        ? Promise.resolve({ ok: false, err: new Error('read failed') }) : real()))(_readSyncViewResult);
      _followAuth = ((real) => (...args) => {
        __failRead = true;
        try { return real(...args); } finally { __failRead = false; }
      })(_followAuth);`);

    await S.signInThroughForm(world, a, 'user@example.com');
    expect(b.run('__failRead')).toBe(false);
    await world.clock.advance(S.DEBOUNCE_MS * 3); // the retry read: A's sync event, or the 2 s timer

    expect(b.run('fbIsSignedIn()')).toBe(true);
    expect(b.run('_syncViewReady')).toBe(true);
    settledShowsSynced(a);
    settledShowsSynced(b);
  });

  // Re-review (out of scope, fixed here): the follower's view read failed and it pulled on a stale
  // memory of the baseline account; uid-y's empty cloud then took this device's uid-x data without
  // the switch dialog. Now it waits not-ready for a read, then decides from the stored account.
  it('a follower whose sync view read fails does not pull until a read succeeds (fail-closed)', async () => {
    const accounts = { 'y@example.com': { password: 'pw', uid: 'uid-y' } };
    const world = S.newWorld({ accounts });
    world.storage.seed(seedStoreRecords(S.docFields(S.LOCAL_ITEMS), { dirty: true, baseUid: 'uid-x' }));
    const p = await world.openPage();
    const q = await world.openPage();
    expect(p.run('_baselineUid')).toBe('uid-x');
    // P's memory missed the stored baseline account (as in I1), and its view reads fail from the
    // follow of a sign-in on until released below. (Stage 4: Q's sign-in writes its pending into
    // the sync record, and that sync event makes P read again at once; a failure limited to the
    // follow's own read would no longer keep P not ready.)
    p.run(`_baselineUid = null;
      globalThis.__failRead = false;
      _readSyncViewResult = ((real) => () => (__failRead
        ? Promise.resolve({ ok: false, err: new Error('read failed') }) : real()))(_readSyncViewResult);
      _followAuth = ((real) => (...args) => {
        __failRead = true;
        return real(...args);
      })(_followAuth);`);

    await S.signInThroughForm(world, q, 'y@example.com');
    await world.clock.advance(50);
    expect(p.run('fbGetEmail()')).toBe('y@example.com');
    expect(p.run('_syncViewReady')).toBe(false);
    expect(status(p)).toBe(syncing(p));
    p.run('__failRead = false');
    await world.clock.advance(S.DEBOUNCE_MS * 5); // the retry read (2 s) succeeds

    expect(p.run('_syncViewReady')).toBe(true);
    expect(p.run('_baselineUid')).toBe('uid-x');
    expect(json(p, 'fbGetSyncConflict()')).toMatchObject({ isAccountSwitch: true, cloudState: 'not-found' });
    expect(p.run('_syncState')).toBe('idle');
    expect(world.cloud.getDoc('uid-y')).toBeFalsy();
    expect(patches(world)).toHaveLength(0);
  });

  // Re-review minor: another page signs out while this page's sign-in reads its sync view. The
  // sign-in reports the session change instead of showing the verify pane on a signed-out page.
  it('a sign-in whose view read is overtaken by another page\'s sign-out reports the session change', async () => {
    const accounts = { 'n@example.com': { password: 'pw', uid: 'uid-n', emailVerified: false } };
    const world = S.newWorld({ accounts });
    world.storage.seed(seedStoreRecords(S.docFields([L1]), { syncedCid: true }));
    const a = await world.openPage();
    const b = await world.openPage();
    watchToasts(a);
    // A's sign-in holds its sync view read (the not-ready read _adoptSignIn starts) until __open().
    a.run(`(() => {
      globalThis.__gate = new Promise((resolve) => { globalThis.__open = resolve; });
      globalThis.__held = false;
      _readSyncViewResult = ((real) => async () => {
        if (!_syncViewReady && !__held) { __held = true; await __gate; }
        return real();
      })(_readSyncViewResult);
    })()`);

    await S.signInThroughForm(world, a, 'n@example.com');
    expect(a.run('__held')).toBe(true);
    expect(b.run('fbGetEmail()')).toBe('n@example.com');
    await logout(world, b);
    expect(a.run('fbIsSignedIn()')).toBe(false);
    a.run('__open()');
    await world.clock.advance(S.DEBOUNCE_MS);

    expect(a.run('fbIsSignedIn()')).toBe(false);
    expect($(a, 'auth-pane-verify').classList.contains('hidden')).toBe(true);
    expect(toasts(a)).toEqual([tr(a, 'store.toast.sessionChanged')]);
  });
});

// Final fix 3 (re-review N2): readiness dropped after a sync view read resolved but before its
// continuation ran (a follow or a sign-in's re-read joining a finished read) re-arms the retry
// timer, so the page never waits not-ready without one.
describe('a sync view read that ends with readiness dropped (final fix 3 N2, world)', () => {
  afterEach(() => S.assertWorldsClean());

  it('re-arms the retry timer and becomes ready on the retry', async () => {
    const { world, pages: [page] } = await signedInPages(1);
    page.run(`_loadCloudBaseline = ((real) => async () => {
      _loadCloudBaseline = real;
      const r = await real();
      _syncViewReady = false;
      return r;
    })(_loadCloudBaseline);
    _syncViewReady = false;
    globalThis.__ready = 'pending';
    _ensureSyncViewReady().then((v) => { globalThis.__ready = v; });`);
    await world.clock.advance(50);

    expect(page.run('globalThis.__ready')).toBe(false);
    expect(page.run('_syncViewReady')).toBe(false);
    expect(page.run('_syncViewRetryTimer !== null')).toBe(true);
    await world.clock.advance(2500); // the first backoff step (2 s)
    expect(page.run('_syncViewReady')).toBe(true);
    expect(page.run('_syncViewRetryTimer')).toBeNull();
  });
});

// R4-7 (addendum B 0.9, A2-6), stage 4 (A1-6, S2): this page follows a sync view only when it was
// read under this page's stored session; a view written under another session (this page has not
// followed it yet) is not adopted and leaves the mirrored switch pending as it was.
describe('a view of another session and the mirrored pending (R4-7, A1-6, world)', () => {
  afterEach(() => S.assertWorldsClean());

  it('a view of another session leaves the mirror and the baseline account', async () => {
    const accounts = { 'b@example.com': { password: 'pw', uid: 'uid-b' } };
    const world = S.newWorld({ accounts });
    world.storage.seed(seedStoreRecords(S.docFields(S.LOCAL_ITEMS), { dirty: true, baseUid: 'uid-a' }));
    const a = await world.openPage();
    const b = await world.openPage();
    await S.signInThroughForm(world, a, 'b@example.com');
    await world.clock.advance(S.DEBOUNCE_MS * 3);
    expect(json(b, 'fbGetSyncConflict()')).toMatchObject({ isAccountSwitch: true });
    const pendingId = json(b, 'fbGetSyncConflict()').id;
    const sessionB = b.run('_sessionId');

    // A new session for uid-b is stored (another sign-in); B has not followed its auth event yet.
    b.run('_followAuth = () => {}');
    await S.runSettled(world, a, `LithiumStore.updateAuth(
      { uid: 'uid-b', refresh: 'other-fake-refresh', email: 'b@example.com', emailVerified: true },
      { expectSessionId: ${JSON.stringify(sessionB)}, newSession: true })`);
    expect(stored(world).lithium_auth.sessionId).not.toBe(sessionB);
    // Then a view naming uid-b is written under that session.
    await S.runSettled(world, a, "LithiumStore.withSyncLock((syncGrant) => LithiumStore.updateSync((view) => ({ ...view, baseUid: 'uid-b' }), { sessionId: LithiumStore.readAuth().sessionId, syncGrant })).then((out) => out.value)");
    await world.clock.advance(200);

    expect(stored(world).lithium_sync?.baseUid).toBe('uid-b');
    // Stage 4: B mirrors A's stored pending (A opened the dialog, A1-7); a view of another session
    // (whose new session dropped that pending, B-4) leaves B's mirror as it was.
    expect(json(b, 'fbGetSyncConflict()')).toMatchObject({ isAccountSwitch: true, id: pendingId });
    expect(b.run('_baselineUid')).toBe('uid-a');
    await world.clock.advance(S.DEBOUNCE_MS * 3);
    expect(patches(world)).toHaveLength(0);
  });
});

describe('a sign-in on another page during this page\'s sign-out (A2-8, world)', () => {
  afterEach(() => S.assertWorldsClean());

  it('a sign-in on another page during this page\'s sign-out lock wait survives', async () => {
    const accounts = { 'b@example.com': { password: 'pw', uid: 'uid-b' } };
    const { world, pages: [a, b] } = await signedInPages(2, { accounts });
    world.cloud.setDoc('uid-b', S.docFields(S.CLOUD_ITEMS));
    watchToasts(a);
    // A's sign-out waits for its first lithium_auth read in the lock while B signs in to uid-b.
    a.run(`(() => {
      globalThis.__gate = new Promise((resolve) => { globalThis.__open = resolve; });
      _writeAuth = ((real) => async (...args) => { await __gate; _writeAuth = real; return real(...args); })(_writeAuth);
    })()`);
    $(a, 'sync-logout-btn').click();
    await world.clock.advance(50);
    expect($(a, 'sync-status-text').textContent).toBe(tr(a, 'sidebar.sync.signingOut'));

    await S.runSettled(world, b, "fbSignIn('b@example.com', 'pw')");
    const fresh = stored(world).lithium_auth;
    expect(fresh).toMatchObject({ uid: 'uid-b' });
    a.run('__open()');
    await world.clock.advance(S.DEBOUNCE_MS * 3);

    expect(stored(world).lithium_auth).toEqual(fresh);
    expect(a.run('fbGetEmail()')).toBe('b@example.com');
    expect(a.run('_sessionId')).toBe(fresh.sessionId);
    expect(toasts(a)).toEqual([tr(a, 'store.toast.sessionChanged')]);
  });
});

// ── single page (globals store double) ───────────────────────────────────────────────────────────

function sidebar() {
  globalThis.t = (key) => key;
  globalThis.showToast = vi.fn();
  mountAuthDom();
  document.body.insertAdjacentHTML('beforeend', '<button id="sync-logout-btn"></button>');
  return {
    status: () => document.getElementById('sync-status-text').textContent,
    loginShown: () => !document.getElementById('sync-login-section').classList.contains('hidden'),
    loggedShown: () => !document.getElementById('sync-logged-section').classList.contains('hidden'),
    toastKeys: () => globalThis.showToast.mock.calls.map(([m]) => m),
  };
}

// The double's updateAuth parks until open(); `result` (optional) is returned instead of writing.
function parkUpdateAuth(store, { result = null } = {}) {
  const real = store.updateAuth.bind(store);
  const gate = deferred();
  const entered = deferred();
  store.updateAuth = async (...args) => {
    store.updateAuth = real;
    entered.resolve();
    await gate.promise;
    if (result) {
      store.calls.updateAuth.push({ next: args[0], ...args[1] });
      return typeof result === 'function' ? result() : result;
    }
    return real(...args);
  };
  return { open: () => gate.resolve(), entered: entered.promise };
}

const beforeUnloadBlocked = () => {
  const event = new Event('beforeunload', { cancelable: true });
  window.dispatchEvent(event);
  return event.defaultPrevented;
};

function cleanGlobals() {
  for (const k of ['chrome', 'fetch', 'items', 'customEngines', 'selectedEngineId', 'clocks', 'mainGridColumns',
    'applyWallpaper', 'applyMainGridColumns', 'render', 'getSelectedEngine', 'LithiumStore', 't', 'showToast', 'onSyncConflict']) {
    delete globalThis[k];
  }
  document.body.innerHTML = '';
}

describe('this page\'s sign-out (A2-8)', () => {
  afterEach(() => {
    vi.useRealTimers();
    cleanGlobals();
  });

  it('sign-out shows signing-out, not signed-out, until the auth write is confirmed, and never the verify-email hint', async () => {
    const fb = loadFirebaseModule();
    const { storage } = await setupSignedInFirebase(fb);
    storage._data.lithium_auth = authRecord({ emailVerified: false });
    await fb._loadAuth();
    const ui = sidebar();
    fb._updateVerifyEmailDisplay('user@example.com');
    fb._updateSyncUI();
    expect(ui.status()).toBe('sidebar.sync.status.notVerified');
    const park = parkUpdateAuth(globalThis.LithiumStore);

    const signingOut = fb.fbSignOut();
    await park.entered;

    expect(ui.status()).toBe('sidebar.sync.signingOut');
    expect(ui.loginShown()).toBe(false);
    expect(ui.loggedShown()).toBe(false);
    expect(document.getElementById('verify-email-target').textContent).toBe('');
    expect(storage._data.lithium_auth).not.toHaveProperty('signedOut');
    fb._updateSyncUI(); // any refresh meanwhile keeps the pending state
    expect(ui.status()).toBe('sidebar.sync.signingOut');

    park.open();
    await signingOut;
    expect(storage._data.lithium_auth).toMatchObject({ signedOut: true });
    expect(ui.loginShown()).toBe(true);
    expect(ui.loggedShown()).toBe(false);
    expect(ui.status()).toBe('');
  });

  it.each([
    ['confirmed', null, false],
    ['failed', { status: 'write-failed' }, true],
  ])('closing is guarded while the sign-out write is pending (%s)', async (_, result, stillSignedIn) => {
    const fb = loadFirebaseModule();
    await setupSignedInFirebase(fb);
    sidebar();
    expect(beforeUnloadBlocked()).toBe(false);
    const park = parkUpdateAuth(globalThis.LithiumStore, { result });

    const signingOut = fb.fbSignOut();
    await park.entered;
    expect(beforeUnloadBlocked()).toBe(true);

    park.open();
    await signingOut;
    expect(beforeUnloadBlocked()).toBe(false);
    expect(fb.fbIsSignedIn()).toBe(stillSignedIn);
  });

  // Review I3: write-unknown (and an exhausted redo) is settled by the store's re-read.
  it.each([
    ['a sign-out whose write landed but could not be confirmed ends signed out after the refresh', true],
    ['a sign-out whose write did not land is restored after the refresh', false],
  ])('%s', async (_, landed) => {
    const fb = loadFirebaseModule();
    const { storage } = await setupSignedInFirebase(fb);
    const ui = sidebar();
    const store = globalThis.LithiumStore;
    const refresh = vi.spyOn(store, 'refresh');
    store.nextAuthResults = [{ status: 'write-unknown' }];
    if (landed) storage._data.lithium_auth = authRecord({ signedOut: true, sessionId: 'landed', seq: 2 });

    await fb.fbSignOut();

    expect(refresh).toHaveBeenCalledTimes(1);
    expect(fb.fbIsSignedIn()).toBe(!landed);
    expect(ui.toastKeys()).toEqual(landed ? [] : ['store.toast.signOutFailed']);
  });

  // m10: a refused sign-out leaves no in-between state: the session is back, and the edits made
  // before it and after it upload as descendants of the same account.
  it.each([
    ['read-only', [{ status: 'read-only', readOnlyReason: 'lock-unavailable' }], 1],
    ['lock-unavailable', [{ status: 'lock-unavailable' }], 1],
    ['lock-timeout', [{ status: 'lock-timeout' }, { status: 'lock-timeout' }, { status: 'lock-timeout' }], 3],
    ['lock-lost', [{ status: 'lock-lost' }, { status: 'lock-lost' }, { status: 'lock-lost' }], 3],
    ['write-failed', [{ status: 'write-failed' }], 1],
  ])('sign-out that fails as %s restores the session, and both the edits made before it and later edits upload as dirty descendants of the same account', async (_, results, attempts) => {
    vi.useFakeTimers();
    const fb = loadFirebaseModule();
    const sent = [];
    let n = 0;
    const { storage } = await setupSignedInFirebase(fb, {
      extraRoutes: [firestorePatchRoute(async (url, options) => {
        sent.push({ url, pre: preconditionOf(url), items: JSON.parse(JSON.parse(options.body).fields.items.stringValue) });
        n += 1;
        return jsonResponse(200, { updateTime: `2024-02-0${n}T00:00:00.000000Z` });
      })],
    });
    const ui = sidebar();
    const store = globalThis.LithiumStore;
    store.nextAuthResults = results;
    globalThis.items = [canonLink('before')];
    fb.scheduleSyncToCloud();

    await fb.fbSignOut();

    expect(store.calls.updateAuth).toHaveLength(attempts);
    expect(fb.fbIsSignedIn()).toBe(true);
    expect(storage._data.lithium_auth).toMatchObject({ sessionId: 'seed-session', uid: TEST_UID });
    expect(ui.toastKeys()).toEqual(['store.toast.signOutFailed']);
    expect(ui.loggedShown()).toBe(true);
    await vi.advanceTimersByTimeAsync(S.DEBOUNCE_MS + 100);
    expect(sent).toHaveLength(1);
    expect(sent[0].url).toContain(`/users/${TEST_UID}/`);
    expect(sent[0].pre).toEqual({ updateTime: SEED_UPDATE_TIME });
    expect(sent[0].items).toEqual([canonLink('before')]);

    globalThis.items = [canonLink('before'), canonLink('after')];
    fb.scheduleSyncToCloud();
    await vi.advanceTimersByTimeAsync(S.DEBOUNCE_MS + 100);
    expect(sent).toHaveLength(2);
    expect(sent[1].pre).toEqual({ updateTime: '2024-02-01T00:00:00.000000Z' });
  });

  // Review fix round 1 (Important 1): another page signed in while this page's sign-out failed.
  it.each([
    ['write-failed', [{ status: 'write-failed' }]],
    ['write-unknown', [{ status: 'write-unknown' }]],
    ['lock-timeout exhausted', [{ status: 'lock-timeout' }, { status: 'lock-timeout' }, { status: 'lock-timeout' }]],
    ['read-only', [{ status: 'read-only', readOnlyReason: 'lock-unavailable' }]],
  ])('a failed sign-out (%s) that finds another page\'s new session follows it, never restores into it', async (_, results) => {
    vi.useFakeTimers();
    const fb = loadFirebaseModule();
    const sent = [];
    const { storage } = await setupSignedInFirebase(fb, {
      extraRoutes: [firestorePatchRoute(async (url) => { sent.push(url); return jsonResponse(200, { updateTime: '2024-02-01T00:00:00.000000Z' }); })],
    });
    const ui = sidebar();
    const store = globalThis.LithiumStore;
    globalThis.items = [{ id: 'old-account-edit' }];
    fb.scheduleSyncToCloud();
    const park = parkUpdateAuth(store, { result: results[0] });
    store.nextAuthResults = results.slice(1);

    const signingOut = fb.fbSignOut();
    await park.entered;
    storage._data.lithium_auth = authRecord({ uid: 'uid-c', email: 'c@example.com', sessionId: 'page-c' });
    store.emit({ type: 'auth', source: 'other' }); // skipped while pending
    park.open();
    await signingOut;

    expect(fb.fbGetEmail()).toBe('c@example.com');
    expect(ui.toastKeys()).toEqual(['store.toast.sessionChanged']);
    expect(storage._data.lithium_auth).toMatchObject({ uid: 'uid-c', sessionId: 'page-c' });
    // The old account's dirty edit is not scheduled under the new session.
    await vi.advanceTimersByTimeAsync(S.DEBOUNCE_MS * 3);
    expect(sent).toEqual([]);
    // The page holds the followed session: its next auth write CASes on it.
    store.nextAuthResults = [{ status: 'write-failed' }];
    await fb.fbSignOut();
    expect(store.calls.updateAuth.at(-1)).toMatchObject({ expectSessionId: 'page-c' });
  });

  // Review fix round 1 (Minor): an event landing between an ok write and the settle is followed.
  it('another page\'s sign-in landing between an ok sign-out write and its settle is followed', async () => {
    const fb = loadFirebaseModule();
    const { storage } = await setupSignedInFirebase(fb);
    sidebar();
    const store = globalThis.LithiumStore;
    const real = store.updateAuth.bind(store);
    store.updateAuth = async (...args) => {
      store.updateAuth = real;
      const r = await real(...args);
      // Another page signs in right after this page's write; its event arrives while pending.
      storage._data.lithium_auth = authRecord({ uid: 'uid-c', email: 'c@example.com', sessionId: 'page-c', inc: 'other', seq: 1 });
      store.emit({ type: 'auth', source: 'other' });
      return r;
    };

    await fb.fbSignOut();

    expect(fb.fbIsSignedIn()).toBe(true);
    expect(fb.fbGetEmail()).toBe('c@example.com');
    store.nextAuthResults = [{ status: 'write-failed' }];
    await fb.fbSignOut();
    expect(store.calls.updateAuth.at(-1)).toMatchObject({ expectSessionId: 'page-c' });
  });

  it('sign-out that cannot be written restores the signed-in memory state and tells the user', async () => {
    const fb = loadFirebaseModule();
    await setupSignedInFirebase(fb);
    const ui = sidebar();
    globalThis.LithiumStore.nextAuthResults = [{ status: 'write-failed' }];

    await expect(fb.fbSignOut()).resolves.toBeUndefined();

    expect(fb.fbIsSignedIn()).toBe(true);
    expect(fb.fbGetEmail()).toBe('user@example.com');
    expect(ui.toastKeys()).toEqual(['store.toast.signOutFailed']);
  });

  // Final review m2: the refused row reads the cached auth, which another page's sign-out (its
  // event skipped while pending) already made signed out: the page ends signed out, so "you are
  // still signed in" would be wrong.
  it('a refused sign-out that ends signed out (another page signed out) does not say still signed in', async () => {
    const fb = loadFirebaseModule();
    const { storage } = await setupSignedInFirebase(fb);
    const ui = sidebar();
    globalThis.LithiumStore.nextAuthResults = [{ status: 'read-only', readOnlyReason: 'lock-unavailable' }];
    storage._data.lithium_auth = authRecord({ signedOut: true, sessionId: 'other-page', seq: 2 });

    await fb.fbSignOut();

    expect(fb.fbIsSignedIn()).toBe(false);
    expect(ui.toastKeys()).toEqual([]);
  });

  // Final review m3: a sign-out the user never asked for (a fatal refresh) says the session expired,
  // once, instead of the sign-out toasts.
  describe('the automatic sign-out of a fatal token refresh', () => {
    const fatalRefresh = {
      match: (url) => url.includes('securetoken.googleapis.com'),
      respond: async () => jsonResponse(400, { error: { message: 'INVALID_REFRESH_TOKEN' } }),
    };
    const refreshFails = async (fb) => {
      fb._idToken = null;
      await expect(fb._getToken()).rejects.toMatchObject({ code: 'auth' });
    };

    it('written: says the session expired', async () => {
      const fb = loadFirebaseModule();
      const { storage } = await setupSignedInFirebase(fb, { extraRoutes: [fatalRefresh] });
      const ui = sidebar();
      await fb._loadAuth();
      await refreshFails(fb);
      expect(storage._data.lithium_auth).toMatchObject({ signedOut: true });
      expect(fb.fbIsSignedIn()).toBe(false);
      expect(ui.toastKeys()).toEqual(['store.toast.sessionExpired']);
    });

    it('another page wrote the sign-out first (session-changed): says the session expired, not "another tab"', async () => {
      const fb = loadFirebaseModule();
      const { storage } = await setupSignedInFirebase(fb, { extraRoutes: [fatalRefresh] });
      const ui = sidebar();
      await fb._loadAuth();
      globalThis.LithiumStore.nextAuthResults = [{ status: 'session-changed', sessionId: 'other-page' }];
      storage._data.lithium_auth = authRecord({ signedOut: true, sessionId: 'other-page', seq: 2 });
      await refreshFails(fb);
      expect(fb.fbIsSignedIn()).toBe(false);
      expect(ui.toastKeys()).toEqual(['store.toast.sessionExpired']);
    });

    it('not written (restored): says the session expired, not "could not sign out"', async () => {
      const fb = loadFirebaseModule();
      await setupSignedInFirebase(fb, { extraRoutes: [fatalRefresh] });
      const ui = sidebar();
      await fb._loadAuth();
      globalThis.LithiumStore.nextAuthResults = [{ status: 'read-only', readOnlyReason: 'lock-unavailable' }];
      await refreshFails(fb);
      expect(fb.fbIsSignedIn()).toBe(true);
      expect(ui.toastKeys()).toEqual(['toast.syncAuthFailed']);
    });
  });

  // Review 2 N8: the auth events a pending sign-out sees (its own refresh's included) are skipped;
  // the sign-out settles once.
  it('a refresh during a failed sign-out is handled once', async () => {
    const fb = loadFirebaseModule();
    await setupSignedInFirebase(fb);
    fb._subscribeStore();
    const ui = sidebar();
    const store = globalThis.LithiumStore;
    const park = parkUpdateAuth(store, { result: { status: 'write-failed' } });
    const resets = vi.spyOn(globalThis, '_resetSession');

    const signingOut = fb.fbSignOut();
    await park.entered;
    store.emit({ type: 'auth', source: 'load' });
    store.emit({ type: 'auth', source: 'refresh' });
    park.open();
    await signingOut;

    expect(resets).toHaveBeenCalledTimes(1);
    expect(ui.toastKeys()).toEqual(['store.toast.signOutFailed']);
    expect(fb.fbIsSignedIn()).toBe(true);
  });

  // Review 2 N7.
  it('sign-in is disabled while this page\'s sign-out is pending', async () => {
    const fb = loadFirebaseModule();
    await setupSignedInFirebase(fb);
    sidebar();
    const signInCalls = [];
    const fetch = globalThis.fetch;
    globalThis.fetch = (url, options) => {
      if (String(url).includes('signInWithPassword')) signInCalls.push(url);
      return fetch(url, options);
    };
    const park = parkUpdateAuth(globalThis.LithiumStore);

    const signingOut = fb.fbSignOut();
    await park.entered;
    expect(document.getElementById('login-submit-btn').disabled).toBe(true);
    expect(document.getElementById('signup-submit-btn').disabled).toBe(true);
    document.getElementById('login-email').value = 'b@example.com';
    document.getElementById('login-password').value = 'pw';
    await fb._handleLogin();
    expect(signInCalls).toEqual([]);

    park.open();
    await signingOut;
    expect(document.getElementById('login-submit-btn').disabled).toBe(false);
    expect(document.getElementById('signup-submit-btn').disabled).toBe(false);
  });
});

describe('sign-in and token refresh against the stored session (A2-2 .. A2-4)', () => {
  afterEach(() => {
    vi.useRealTimers();
    cleanGlobals();
  });

  const signInRoute = (uid = 'uid-b') => ({
    match: (url) => url.includes('signInWithPassword'),
    respond: async () => jsonResponse(200, {
      idToken: `h.${btoa(JSON.stringify({ email_verified: true }))}.s`, expiresIn: '3600', refreshToken: `${uid}-refresh`, localId: uid,
    }),
  });

  it('a token refresh with an unchanged refresh token takes no lock', async () => {
    const fb = loadFirebaseModule();
    await setupSignedInFirebase(fb, {
      extraRoutes: [{
        match: (url) => url.includes('securetoken.googleapis.com'),
        respond: async () => jsonResponse(200, { id_token: 'same-session-id-token', expires_in: '3600', refresh_token: 'seed-refresh-token', user_id: TEST_UID }),
      }],
    });

    expect(await fb._getToken()).toBe('same-session-id-token');
    expect(globalThis.LithiumStore.calls.updateAuth).toEqual([]);
  });

  // The CAS half of the Review Focus case: another page's sign-out stored, its event not seen yet.
  it('a rotated refresh token is discarded when the stored session changed meanwhile', async () => {
    const fb = loadFirebaseModule();
    const gate = deferred();
    const { storage } = await setupSignedInFirebase(fb, {
      extraRoutes: [{
        match: (url) => url.includes('securetoken.googleapis.com'),
        respond: async () => {
          await gate.promise;
          return jsonResponse(200, { id_token: 'late', expires_in: '3600', refresh_token: 'rotated', user_id: TEST_UID });
        },
      }],
    });
    const token = fb._getToken();
    const other = authRecord({ signedOut: true, sessionId: 'other-page' });
    storage._data.lithium_auth = other;
    gate.resolve();

    expect(await token).toBeNull();
    expect(storage._data.lithium_auth).toEqual(other);
    expect(globalThis.LithiumStore.calls.updateAuth).toEqual([{
      // emailVerified omitted: the stored flag is kept (final review m5).
      next: { uid: TEST_UID, refresh: 'rotated', email: 'user@example.com' },
      expectSessionId: 'seed-session', newSession: false,
    }]);
  });

  it('an edit during the sign-in lock wait does not run a task against the new account', async () => {
    const fb = loadFirebaseModule();
    await setupSignedInFirebase(fb, { extraRoutes: [signInRoute()] });
    const park = parkUpdateAuth(globalThis.LithiumStore);
    const signingIn = fb.fbSignIn('b@example.com', 'pw');
    await park.entered;

    // A task occupies the queue; the upload queued behind it carries the old session.
    const blocker = deferred();
    const ran = [];
    const first = fb._enqueueSync({ kind: 'probe', run: async (ctx) => { await blocker.promise; ran.push(['first', ctx.alive(), fb.fbGetEmail()]); return {}; } });
    const second = fb._enqueueSync({ kind: 'upload', run: async () => { ran.push(['second', fb.fbGetEmail()]); return {}; } });

    park.open();
    await signingIn;
    expect(fb.fbGetEmail()).toBe('b@example.com');
    blocker.resolve();
    await first;

    expect(await second).toEqual({ uploaded: false, reason: 'session-changed' });
    expect(ran).toEqual([['first', false, 'b@example.com']]);
  });

  it('a token refresh during the sign-in lock wait is dropped once the new session is adopted', async () => {
    const fb = loadFirebaseModule();
    const tokenGate = deferred();
    const { storage } = await setupSignedInFirebase(fb, {
      extraRoutes: [signInRoute(), {
        match: (url) => url.includes('securetoken.googleapis.com'),
        respond: async () => {
          await tokenGate.promise;
          return jsonResponse(200, { id_token: 'old-session-token', expires_in: '3600', refresh_token: 'old-rotated', user_id: TEST_UID });
        },
      }],
    });
    const park = parkUpdateAuth(globalThis.LithiumStore);
    const signingIn = fb.fbSignIn('b@example.com', 'pw');
    await park.entered;
    const token = fb._getToken();

    park.open();
    await signingIn;
    const newSession = storage._data.lithium_auth;
    tokenGate.resolve();

    expect(await token).toBeNull();
    expect(storage._data.lithium_auth).toEqual(newSession);
    expect(fb.fbGetEmail()).toBe('b@example.com');
    expect(await fb._getToken()).not.toBe('old-session-token');
  });

  it('sign-in that finds another page\'s session follows it and says so', async () => {
    const fb = loadFirebaseModule();
    const { storage } = await setupSignedInFirebase(fb, { extraRoutes: [signInRoute()] });
    mountAuthDom();
    installUiMocks();
    const park = parkUpdateAuth(globalThis.LithiumStore);
    document.getElementById('login-email').value = 'b@example.com';
    document.getElementById('login-password').value = 'pw';

    const login = fb._handleLogin();
    await park.entered;
    storage._data.lithium_auth = authRecord({ uid: 'uid-c', email: 'c@example.com', sessionId: 'page-c' });
    park.open();
    await login;

    expect(fb.fbGetEmail()).toBe('c@example.com');
    expect(storage._data.lithium_auth).toMatchObject({ uid: 'uid-c', sessionId: 'page-c' });
    expect(globalThis.showToast).toHaveBeenCalledWith('store.toast.sessionChanged', 'error');
    expect(document.getElementById('login-error').textContent).toBe('');
  });

  // A2-6: the §8 re-read of a task compares the task's session, not the page's.
  it('a task whose stored session changed stops at the §8 re-read', async () => {
    const fb = loadFirebaseModule();
    const { storage } = await setupSignedInFirebase(fb, { extraRoutes: [firestoreGetRoute(async () => jsonResponse(200, {}))] });
    globalThis.items = [{ id: 'edit' }];
    storage._data.lithium_auth = authRecord({ sessionId: 'other-page' });

    await expect(fb.syncToCloud()).resolves.toMatchObject({ skipped: true, reason: 'session-changed' });
  });
});

describe('memory and the store agree', () => {
  afterEach(cleanGlobals);

  it('fbIsSignedIn mirrors readAuth after load, sign-in and sign-out', async () => {
    const fb = loadFirebaseModule();
    globalThis.chrome = createMockChromeStorage({});
    const store = installGlobalsStore();
    globalThis.fetch = createRoutedFetch([{
      match: (url) => url.includes('signInWithPassword'),
      respond: async () => jsonResponse(200, { idToken: 'h.e30.s', expiresIn: '3600', refreshToken: 'r', localId: 'u' }),
    }]);
    const agree = () => expect(fb.fbIsSignedIn()).toBe(store.readAuth().state === 'signed-in');

    await fb._loadAuth();
    agree();
    await fb.fbSignIn('u@example.com', 'pw');
    agree();
    expect(store.calls.updateAuth.at(-1)).toMatchObject({ expectSessionId: null, newSession: true });
    const signedInSession = store.readAuth().sessionId;
    await fb.fbSignOut();
    agree();
    // The sign-out's CAS used the session the sign-in stored.
    expect(store.calls.updateAuth.at(-1)).toMatchObject({ expectSessionId: signedInSession, newSession: true });
    expect(store.readAuth()).toMatchObject({ state: 'signed-out' });
  });
});
