import { describe, it, expect, afterEach, vi } from 'vitest';
import { seedStoreRecords } from './helpers/seedStoreRecords.js';
import * as S from './characterization/support.js';

// Stage 4 Task 1 (plan addendum A1, rulings S1 / S2): one conflict / import pending per profile,
// stored in the sync record and mirrored by every page, against the cloud double and the real lock
// broker in the stage-0 world, fake clock.
//  - it is written once, inside the sync lock, by the page whose task found it (its initiator); every
//    other page's upload stops at its dequeue guard with no request;
//  - only the initiator page opens the dialog on its own (A1-7); a manual trigger elsewhere re-opens
//    it there;
//  - a choice on any page clears it in the same write as its landing, and every page's dialog follows;
//    an open dialog re-renders when another page records a newer version;
//  - every choice re-checks the id it captured inside the sync lock: a page that resolves late (its
//    mirror not yet caught up, or behind a frozen predecessor's write) gets no-conflict and writes
//    nothing.
vi.setConfig({ testTimeout: 60000 });

const L1 = { id: 'l1', type: 'link', name: 'One', url: 'https://one.example/', size: '1x1' };
const L2 = { id: 'l2', type: 'link', name: 'Two', url: 'https://two.example/', size: '1x1' };
const L3 = { id: 'l3', type: 'link', name: 'Three', url: 'https://three.example/', size: '1x1' };
const json = (page, code) => JSON.parse(page.run(`JSON.stringify(${code})`));
const editItem = (id, patch) => `runCommit(LithiumMutations.setItemFields(${JSON.stringify(id)}, ${JSON.stringify(patch)}))`;
const conflictOf = (page) => json(page, 'fbGetSyncConflict()');
const debugOf = (page) => json(page, '_getSyncDebugState()');
const stored = (world) => world.storage.dump();
const storedSync = (world) => stored(world).lithium_sync;
const dialogOpen = (page) => !page.document.getElementById('sync-conflict-overlay').classList.contains('hidden');
const pageIdOf = (page) => page.run('LithiumStore.pageId()');
const cloudOps = (world, since) => world.cloud.requests.slice(since).map((r) => r.op).filter((op) => op === 'GET' || op === 'PATCH');
const syncWritesBy = (world, page, since) => world.storage.writes.slice(since)
  .filter((w) => w.ctxId === page.id && w.area === 'local' && w.keys.some((k) => k === 'lithium_data' || k === 'lithium_sync'));

afterEach(() => S.assertWorldsClean());

async function advanceUntil(world, cond, { stepMs = 10, maxMs = 120000 } = {}) {
  for (let waited = 0; !cond() && waited < maxMs; waited += stepMs) await world.clock.advance(stepMs);
  if (!cond()) throw new Error('advanceUntil: condition not reached');
}
const idle = (world, pages) => advanceUntil(world, () => pages.every((p) => !debugOf(p).syncBusy), { stepMs: 50 });

// Starts `code` on the page; returns a getter of its settled result (null while pending).
function start(page, code) {
  page.run(`globalThis.__result = undefined; Promise.resolve(${code}).then((r) => { globalThis.__result = { r }; });`);
  return () => json(page, 'globalThis.__result === undefined ? null : __result');
}

// `n` signed-in pages over a clean, synced record of [L1, L2] (the cloud holds the same).
async function signedInPages(n) {
  const world = S.newWorld();
  const doc = world.cloud.setDoc(S.UID, S.docFields([L1, L2]));
  world.storage.seed({
    ...S.signedInSeed({ items: [L1, L2], baselineTime: doc.updateTime }),
    ...seedStoreRecords(S.docFields([L1, L2]), { syncedCid: true, baseline: doc.updateTime, baseUid: S.UID }),
  });
  const pages = [];
  for (let i = 0; i < n; i += 1) pages.push(await world.openPage());
  await world.clock.advance(S.DEBOUNCE_MS * 3);
  return { world, pages };
}

// Another device wrote the cloud, then pages[0] edits: whichever page's upload runs first records
// the pending, and its initiator (`opener`) is the editing page, pages[0], either way. Returns it and
// the other pages.
async function sharedConflict(n) {
  const { world, pages } = await signedInPages(n);
  world.cloud.setDoc(S.UID, S.docFields([L1, L2, L3]));
  const req0 = world.cloud.requests.length;
  await S.runSettled(world, pages[0], editItem('l1', { name: 'Local' }));
  await world.clock.advance(S.DEBOUNCE_MS * 3);
  await idle(world, pages);
  const pending = storedSync(world).pending;
  expect(pending).not.toBeNull();
  expect(pending.initiator).toBe(pageIdOf(pages[0]));
  const opener = pages[0];
  return { world, pages, opener, others: pages.filter((p) => p !== opener), pending, req0 };
}

describe('one pending for the profile (A1-3, A1-7)', () => {
  it('three visible pages: one PATCH, one GET, one stored pending, one dialog (the initiator\'s)', async () => {
    const { world, pages, opener, pending, req0 } = await sharedConflict(3);

    expect(cloudOps(world, req0)).toEqual(['PATCH', 'GET']);
    expect(pending).toMatchObject({ kind: 'conflict', uid: S.UID, sessionId: stored(world).lithium_auth.sessionId });
    for (const page of pages) expect(conflictOf(page)).toMatchObject({ id: pending.id, kind: 'conflict' });
    expect(pages.filter(dialogOpen)).toEqual([opener]);
  });

  it('a queued upload on another page skips without a request while the pending is stored', async () => {
    const { world, others: [b] } = await sharedConflict(2);
    const req0 = world.cloud.requests.length;
    const w0 = world.storage.writes.length;

    await S.runSettled(world, b, editItem('l2', { name: 'FromB' }));
    await world.clock.advance(S.DEBOUNCE_MS * 3);
    await idle(world, [b]);

    expect(cloudOps(world, req0)).toEqual([]);
    expect(syncWritesBy(world, b, w0).filter((w) => w.keys.includes('lithium_sync'))).toEqual([]);
  });

  it('another page\'s pull on the same cloud version keeps the pending\'s id and initiator', async () => {
    const { world, others: [b], pending } = await sharedConflict(2);
    const req0 = world.cloud.requests.length;

    await S.runSettled(world, b, "syncFromCloud({ mode: 'forced' })");

    expect(cloudOps(world, req0)).toEqual(['GET']);
    expect(storedSync(world).pending).toEqual(pending);
    expect(conflictOf(b)).toMatchObject({ id: pending.id });
  });
});

describe('a choice on one page settles every page (A1-5, A1-6)', () => {
  it('a choice on another page closes the initiator\'s dialog', async () => {
    const { world, opener, others: [b] } = await sharedConflict(2);
    expect(dialogOpen(opener)).toBe(true);

    expect(await S.runSettled(world, b, "fbResolveSyncConflict('cloud')")).toEqual({ ok: true });
    await world.clock.advance(200);

    expect(storedSync(world).pending).toBeNull();
    for (const page of [opener, b]) {
      expect(conflictOf(page)).toBeNull();
      expect(dialogOpen(page)).toBe(false);
    }
  });

  it('an open dialog on another page re-renders when a newer cloud version is recorded', async () => {
    const { world, opener, others: [b], pending } = await sharedConflict(2);
    await S.runSettled(world, b, 'syncToCloud({ force: true })'); // a manual trigger opens B's dialog
    expect(dialogOpen(b)).toBe(true);
    expect(json(b, '_conflictInfo.id')).toBe(pending.id);

    world.cloud.setDoc(S.UID, S.docFields([L1, L2, L3, { ...L3, id: 'l4', name: 'Four' }]));
    await S.runSettled(world, opener, "syncFromCloud({ mode: 'forced', trigger: 'manual-pull' })");
    await world.clock.advance(200);

    const next = storedSync(world).pending;
    expect(next.id).not.toBe(pending.id);
    expect(dialogOpen(b)).toBe(true);
    expect(json(b, '_conflictInfo')).toMatchObject({ id: next.id, cloudShortcutCount: 4 });
  });

  it('the second resolver gets no-conflict and writes nothing', async () => {
    const { world, opener, others: [b], pending } = await sharedConflict(2);
    // B hears nothing of A's choice yet: its mirror still holds the pending it would resolve.
    world.storage.delayEvents(b.id, 10000);
    expect(await S.runSettled(world, opener, "fbResolveSyncConflict('cloud')")).toEqual({ ok: true });
    expect(storedSync(world).pending).toBeNull();
    expect(conflictOf(b)).toMatchObject({ id: pending.id });
    const req0 = world.cloud.requests.length;
    const w0 = world.storage.writes.length;

    const result = start(b, "fbResolveSyncConflict('local')");
    await advanceUntil(world, () => result() !== null);

    expect(result().r).toEqual({ ok: false, code: 'no-conflict' });
    expect(cloudOps(world, req0)).toEqual([]);
    expect(syncWritesBy(world, b, w0)).toEqual([]);
    world.storage.delayEvents(b.id, 0);
    await world.clock.advance(10000);
    expect(conflictOf(b)).toBeNull();
  });

  it('a resolver queued behind a frozen predecessor whose landing was in flight gets no-conflict', async () => {
    const { world, opener: a, others: [b], pending } = await sharedConflict(2);
    const { L_MS, Q_MS } = json(a, 'LITHIUM_LOCK_PARAMS');
    // A's landing set (lithium_data + lithium_sync, clearing the pending) commits late; A freezes
    // with it in flight and the broker revokes A's lease, waits Q, then grants B.
    world.storage.delayNext('set', { commitMs: Math.floor(Q_MS / 2) });
    const w0 = world.storage.writes.length;
    const aResult = start(a, "fbResolveSyncConflict('cloud')");
    await advanceUntil(world, () => world.storage.writes.slice(w0)
      .some((w) => w.ctxId === a.id && w.keys.includes('lithium_data')), { stepMs: 1 });
    a.freeze();
    expect(conflictOf(b)).toMatchObject({ id: pending.id });
    const req0 = world.cloud.requests.length;
    const w1 = world.storage.writes.length;

    const bResult = start(b, "fbResolveSyncConflict('local')");
    await advanceUntil(world, () => bResult() !== null, { stepMs: 50, maxMs: L_MS + Q_MS + 30000 });

    expect(bResult().r).toEqual({ ok: false, code: 'no-conflict' });
    expect(storedSync(world).pending).toBeNull();
    expect(cloudOps(world, req0)).toEqual([]);
    expect(syncWritesBy(world, b, w1)).toEqual([]);
    await a.thaw();
    await advanceUntil(world, () => aResult() !== null);
  });
});

describe('the sign-in page and a follower (A1-3 kept, A1-7)', () => {
  it('the sign-in page opens the dialog when a follower recorded the pending first', async () => {
    const accounts = { 'y@example.com': { password: 'pw', uid: 'uid-y' } };
    const world = S.newWorld({ accounts });
    // This device's data belongs to uid-x; uid-y's cloud is empty: an account-switch import pending.
    world.storage.seed(seedStoreRecords(S.docFields([L1, L2]), { dirty: true, baseUid: 'uid-x' }));
    const a = await world.openPage();
    const b = await world.openPage();
    // B signs in hidden: its sign-in task waits for the page to be shown, so A's follow pull records
    // the pending first.
    b.hide();
    await S.signInThroughForm(world, b, 'y@example.com');
    await world.clock.advance(S.DEBOUNCE_MS * 4);
    const pending = storedSync(world).pending;
    expect(pending).toMatchObject({ kind: 'import', initiator: pageIdOf(a), info: { trigger: 'follow' } });
    expect(dialogOpen(a)).toBe(true);
    expect(dialogOpen(b)).toBe(false);

    b.show();
    await world.clock.advance(S.DEBOUNCE_MS * 4);
    await idle(world, [a, b]);

    expect(storedSync(world).pending).toEqual(pending); // kept: same id, same initiator
    expect(dialogOpen(b)).toBe(true); // the 'sign-in' trigger re-opens it on B
    expect(json(b, '_conflictInfo.id')).toBe(pending.id);
  });
});

// A1-6 temporary UI: the badge in the collapsed sidebar's visible strip, on every page mirroring
// the pending; it and the sidebar's Upload button open the dialog at once (no task, no request, no
// lock), after the dequeue guard's checks. Clipping, stacking and colour are for the real browser
// check of the stage 4 acceptance; here only visibility, the click and its not reaching the sidebar.
describe('the pending badge and the direct open (A1-6)', () => {
  const badge = (page) => page.document.getElementById('sync-alert-badge');
  const badgeShown = (page) => !badge(page).classList.contains('hidden');
  const sidebarOpen = (page) => page.document.getElementById('left-sidebar').classList.contains('is-open');
  const handleExpanded = (page) => page.document.getElementById('left-sidebar-handle').getAttribute('aria-expanded');
  function watchToasts(page) {
    page.run(`globalThis.__toasts = [];
      (() => { const show = showToast; showToast = (m, v) => { __toasts.push([m, v]); return show(m, v); }; })();`);
  }

  it('shows on every page while the pending is stored, with the kind\'s label, and goes when it is resolved', async () => {
    const { world, pages, opener } = await sharedConflict(2);
    for (const page of pages) {
      expect(badgeShown(page)).toBe(true);
      expect(badge(page).getAttribute('aria-label')).toBe(page.run("t('sidebar.sync.alertBadgeAria')"));
    }
    expect(await S.runSettled(world, opener, "fbResolveSyncConflict('cloud')")).toEqual({ ok: true });
    await world.clock.advance(200);
    for (const page of pages) expect(badgeShown(page)).toBe(false);
  });

  it('a click on another page opens the dialog without a task or request and leaves the sidebar collapsed', async () => {
    const { world, others: [b], pending } = await sharedConflict(2);
    expect(dialogOpen(b)).toBe(false);
    const req0 = world.cloud.requests.length;
    let bubbled = 0;
    b.document.getElementById('left-sidebar').addEventListener('click', () => { bubbled += 1; });

    badge(b).click();

    expect(dialogOpen(b)).toBe(true); // synchronously: nothing queued, no lock waited for
    expect(json(b, '_conflictInfo.id')).toBe(pending.id);
    expect(debugOf(b).syncBusy).toBe(false);
    expect(bubbled).toBe(0);
    expect(sidebarOpen(b)).toBe(false);
    expect(handleExpanded(b)).toBe('false');
    await world.clock.advance(200);
    expect(cloudOps(world, req0)).toEqual([]);
  });

  it('the sidebar\'s Upload button on another page opens the dialog directly, with no request', async () => {
    const { world, opener, others: [b] } = await sharedConflict(2);
    // The initiator holds the sync lock: an upload queued on B (the guard's re-open) would wait for
    // it and open nothing yet; the direct open does not wait.
    opener.run(`globalThis.__syncHeld = false;
      LithiumStore.withSyncLock(() => new Promise((resolve) => { globalThis.__syncHeld = true; globalThis.__releaseSync = resolve; }));`);
    await advanceUntil(world, () => opener.run('__syncHeld'));
    const req0 = world.cloud.requests.length;
    const w0 = world.storage.writes.length;
    b.run('globalThis.__uploads = 0; (() => { const orig = syncToCloud; syncToCloud = (...a) => { __uploads += 1; return orig(...a); }; })();');

    b.document.getElementById('sync-upload-btn').click();
    await world.clock.advance(200);

    expect(dialogOpen(b)).toBe(true);
    expect(b.run('__uploads')).toBe(0);
    expect(debugOf(b).syncBusy).toBe(false);
    expect(cloudOps(world, req0)).toEqual([]);
    expect(syncWritesBy(world, b, w0)).toEqual([]);
    opener.run('__releaseSync()');
    await world.clock.advance(200);
  });

  it('on a quarantined page the click asks the quarantine question again instead', async () => {
    const { world, others: [b] } = await sharedConflict(2);
    await S.runSettled(world, b, "chrome.storage.local.set({ lithium_quarantine: { origin: 'local', droppedCount: 1, backupKey: 'lithium_backup_9', consent: null, at: 1 } })");
    await world.clock.advance(200);
    expect(json(b, 'LithiumStore.status().quarantined')).toBe(true);
    b.run('globalThis.__asked = 0; showQuarantinePrompt = () => { __asked += 1; };');

    badge(b).click();

    expect(b.run('__asked')).toBe(1);
    expect(dialogOpen(b)).toBe(false);
  });

  // Stage 4 Task 2 (A2-7, Task 1 review ruling): the badge follows the sidebar hint, which the pause
  // notice replaces; a click that still reaches it (the pause began meanwhile) and the sidebar's
  // Upload button say so instead of opening.
  it('while the cloud format is too new the badge hides, and a click says so instead', async () => {
    const { world, others: [b] } = await sharedConflict(2);
    watchToasts(b);
    b.run('_cloudFormatTooNew = true; _updateSyncUI();');
    expect(badgeShown(b)).toBe(false);

    badge(b).click();
    b.document.getElementById('sync-upload-btn').click();
    await world.clock.advance(200);

    expect(dialogOpen(b)).toBe(false);
    const toast = [b.run("t('store.toast.cloudFormatTooNew')"), 'error'];
    expect(json(b, '__toasts')).toEqual([toast, toast]);
  });

  it('an import pending labels the badge as such', async () => {
    const accounts = { 'y@example.com': { password: 'pw', uid: 'uid-y' } };
    const world = S.newWorld({ accounts });
    world.storage.seed(seedStoreRecords(S.docFields([L1, L2]), { dirty: true, baseUid: 'uid-x' }));
    const a = await world.openPage();
    await S.signInThroughForm(world, a, 'y@example.com');
    await world.clock.advance(S.DEBOUNCE_MS * 4);
    expect(storedSync(world).pending).toMatchObject({ kind: 'import' });
    expect(badgeShown(a)).toBe(true);
    expect(badge(a).getAttribute('aria-label')).toBe(a.run("t('sidebar.sync.alertBadgeAriaImport')"));
  });
});

// Stage 4 Task 2 (plan addendum A2, S3 / S4): a first sign-in's import ask and 「暂不同步」 across
// pages.
describe('the first sign-in import ask across pages (A2-4, A2-7, A2-8)', () => {
  const badge = (page) => page.document.getElementById('sync-alert-badge');
  const badgeShown = (page) => !badge(page).classList.contains('hidden');
  const statusText = (page) => page.document.getElementById('sync-status-text').textContent;
  const accounts = { 'y@example.com': { password: 'pw', uid: 'uid-y' } };

  // Two pages of a device that never synced, with local edits; `a` signs in to uid-y (empty cloud).
  async function firstSignIn({ hideB = false } = {}) {
    const world = S.newWorld({ accounts });
    world.storage.seed(seedStoreRecords(S.docFields([L1, L2]), { dirty: true }));
    const a = await world.openPage();
    const b = await world.openPage();
    if (hideB) b.hide();
    await S.signInThroughForm(world, a, 'y@example.com');
    await world.clock.advance(S.DEBOUNCE_MS * 4);
    await idle(world, [a, b]);
    return { world, a, b };
  }

  it('the sign-in page opens the ask even when a follower page wrote it first', async () => {
    const world = S.newWorld({ accounts });
    world.storage.seed(seedStoreRecords(S.docFields([L1, L2]), { dirty: true }));
    const a = await world.openPage();
    const b = await world.openPage();
    // B signs in hidden: its sign-in task waits for the page to be shown, so A's follow pull records
    // the ask first.
    b.hide();
    await S.signInThroughForm(world, b, 'y@example.com');
    await world.clock.advance(S.DEBOUNCE_MS * 4);
    const pending = storedSync(world).pending;
    expect(pending).toMatchObject({ kind: 'import', initiator: pageIdOf(a), info: { isAccountSwitch: false, trigger: 'follow' } });
    expect(dialogOpen(a)).toBe(true);

    b.show();
    await world.clock.advance(S.DEBOUNCE_MS * 4);
    await idle(world, [a, b]);

    expect(storedSync(world).pending).toEqual(pending); // kept: same id, same initiator
    expect(dialogOpen(b)).toBe(true);
    expect(json(b, '_conflictInfo.id')).toBe(pending.id);
    expect(storedSync(world).baseUid).toBeNull();
    expect(world.cloud.getDoc('uid-y')).toBeFalsy();
  });

  it('「暂不同步」 marks the ask declined, keeps its id and closes the open ask on every page', async () => {
    const { world, a, b } = await firstSignIn();
    const ask = storedSync(world).pending;
    expect(dialogOpen(a)).toBe(true);
    badge(b).click(); // B shows the same ask
    expect(dialogOpen(b)).toBe(true);
    expect(b.document.getElementById('sync-conflict-decline').classList.contains('hidden')).toBe(false);

    a.document.getElementById('sync-conflict-decline').click();
    await advanceUntil(world, () => !a.run('_conflictResolving'));
    await world.clock.advance(200);

    expect(storedSync(world).pending).toEqual({ ...ask, info: { ...ask.info, declined: true } });
    expect(storedSync(world).hold).toBeNull();
    for (const page of [a, b]) {
      expect(dialogOpen(page)).toBe(false);
      expect(badgeShown(page)).toBe(true);
      expect(badge(page).getAttribute('aria-label')).toBe(page.run("t('sidebar.sync.alertBadgeAriaDeclined')"));
      expect(statusText(page)).toBe(page.run("t('sidebar.sync.status.declined')"));
    }
  });

  // The decline keeps the id, so the flag the dialog rendered is checked with it: an import queued
  // behind another page's decline imports nothing, and that dialog closes like every other page's.
  it('an import clicked while another page\'s 「暂不同步」 holds the lock is refused and its dialog closes', async () => {
    const { world, a, b } = await firstSignIn();
    const ask = storedSync(world).pending;
    badge(b).click();
    expect(dialogOpen(b)).toBe(true);
    const req0 = world.cloud.requests.length;

    a.document.getElementById('sync-conflict-decline').click();
    b.document.getElementById('sync-conflict-use-local').click();
    expect(b.run('_conflictResolving')).toBe(true);
    await advanceUntil(world, () => !a.run('_conflictResolving') && !b.run('_conflictResolving'));
    await world.clock.advance(200);

    expect(storedSync(world).pending).toEqual({ ...ask, info: { ...ask.info, declined: true } });
    expect(storedSync(world).baseUid).toBeNull();
    expect(cloudOps(world, req0)).toEqual([]);
    expect(world.cloud.getDoc('uid-y')).toBeFalsy();
    for (const page of [a, b]) {
      expect(dialogOpen(page)).toBe(false);
      expect(badgeShown(page)).toBe(true);
    }
    expect(b.document.getElementById('sync-conflict-error').classList.contains('hidden')).toBe(true);
  });

  it('while declined no page uploads; the badge and Upload ask again on any page', async () => {
    const { world, a, b } = await firstSignIn();
    expect(await S.runSettled(world, a, `fbResolveSyncConflict('not-now', { pendingId: ${JSON.stringify(storedSync(world).pending.id)} })`)).toEqual({ ok: true });
    await world.clock.advance(200);
    const req0 = world.cloud.requests.length;

    await S.runSettled(world, b, editItem('l2', { name: 'FromB' }));
    await S.runSettled(world, a, editItem('l1', { name: 'FromA' }));
    await world.clock.advance(S.DEBOUNCE_MS * 4);
    await idle(world, [a, b]);
    expect(cloudOps(world, req0)).toEqual([]);
    expect(storedSync(world).pending.info.declined).toBe(true);

    badge(b).click();
    expect(dialogOpen(b)).toBe(true);
    expect(b.document.getElementById('sync-conflict-decline').classList.contains('hidden')).toBe(false);
    a.document.getElementById('sync-upload-btn').click();
    await world.clock.advance(200);
    expect(dialogOpen(a)).toBe(true);
    expect(cloudOps(world, req0)).toEqual([]);
  });

  it.each([
    ['a sign-out on the other page', false, async (world, a, b) => { await S.runSettled(world, b, 'fbSignOut()'); }],
    ['a new session on the other page', true, async (world, a, b) => {
      await S.runSettled(world, b, 'fbSignOut()');
      await S.signInThroughForm(world, b, 'y@example.com');
    }],
  ])('%s clears the declined ask on every page', async (_n, newSession, change) => {
    const { world, a, b } = await firstSignIn();
    expect(await S.runSettled(world, a, `fbResolveSyncConflict('not-now', { pendingId: ${JSON.stringify(storedSync(world).pending.id)} })`)).toEqual({ ok: true });
    await world.clock.advance(200);
    const declinedId = storedSync(world).pending.id;

    await change(world, a, b);
    await world.clock.advance(S.DEBOUNCE_MS * 4);
    await idle(world, [a, b]);

    // A new session asks afresh (a new id, not declined); a sign-out leaves nothing.
    const pending = storedSync(world).pending;
    if (newSession) {
      expect(pending).toMatchObject({ kind: 'import', info: { isAccountSwitch: false } });
      expect(pending.id).not.toBe(declinedId);
      expect(pending.info).not.toHaveProperty('declined');
    } else {
      expect(pending).toBeNull();
    }
    for (const page of [a, b]) {
      const mirrored = json(page, 'fbGetSyncConflict()');
      expect(mirrored ? mirrored.declined : undefined).toBeUndefined();
    }
  });

  // The consent's pull runs on the page whose own consent lifted the quarantine, so the ask opens
  // where the user consented (as the sign-in page's); every other page only mirrors it and shows the
  // badge.
  it.each([
    ['the first page', 0],
    ['the second page', 1],
  ])('after the quarantine consent on %s the ask opens there and only there', async (_n, consenting) => {
    const world = S.newWorld({ accounts });
    world.storage.seed(seedStoreRecords(S.docFields([L1, L2, { id: 'x', type: 'mystery', name: 'Future' }]), { dirty: true }));
    const a = await world.openPage();
    const b = await world.openPage();
    expect(a.run('LithiumStore.status().quarantined')).toBe(true);
    await S.signInThroughForm(world, a, 'y@example.com');
    await world.clock.advance(S.DEBOUNCE_MS * 4);
    await idle(world, [a, b]);
    expect(storedSync(world).pending).toBeNull();
    const r0 = world.cloud.requests.length;
    const page = [a, b][consenting];
    const other = [a, b][1 - consenting];

    await S.runSettled(world, page, "handleQuarantineChoice('continue')");
    await world.clock.advance(S.DEBOUNCE_MS * 4);
    await idle(world, [a, b]);

    const pending = storedSync(world).pending;
    expect(pending).toMatchObject({ kind: 'import', info: { isAccountSwitch: false, trigger: 'consent' } });
    expect([a, b].map(dialogOpen)).toEqual([consenting === 0, consenting === 1]);
    expect(pending.initiator).toBe(pageIdOf(page));
    expect(badgeShown(other)).toBe(true);
    expect(world.cloud.requests.slice(r0).filter((r) => r.op === 'GET')).toHaveLength(1);
    expect(world.cloud.requests.slice(r0).filter((r) => r.op === 'PATCH')).toHaveLength(0);
  });
});

// The single-page cases of firebase.pending-shared.test.js again, with the real sync lock of the
// broker and a second page: the hidden requeue, and a choose-local whose PATCH landed while its
// answer was lost.
describe('the real sync lock across pages', () => {
  const FETCH_TIMEOUT_MS = 20000; // firebase.js FB_FETCH_TIMEOUT_MS
  const badgeShown = (page) => !page.document.getElementById('sync-alert-badge').classList.contains('hidden');
  // `page` takes the sync lock as a sync task would and keeps it until __releaseSync().
  async function holdSyncLockOn(world, page) {
    page.run(`globalThis.__syncHeld = false;
      LithiumStore.withSyncLock(() => new Promise((resolve) => { globalThis.__syncHeld = true; globalThis.__releaseSync = resolve; }));`);
    await advanceUntil(world, () => page.run('__syncHeld'));
  }

  it('a pull granted the lock after its page turned hidden gives it back unused and runs once shown', async () => {
    const { world, pages: [a, b] } = await signedInPages(2);
    world.cloud.setDoc(S.UID, S.docFields([L1, L2, L3]));
    await holdSyncLockOn(world, b);
    const result = start(a, "syncFromCloud({ mode: 'forced', trigger: 'manual-pull' })");
    await world.clock.advance(500);
    expect(debugOf(a).syncLockWaiting).toBe(true);
    const req0 = world.cloud.requests.length;

    a.hide();
    b.run('__releaseSync()');
    await world.clock.advance(2000);

    // Granted on a hidden page: back to the queue head, unrun, and the lock is free for others.
    expect(cloudOps(world, req0)).toEqual([]);
    expect(result()).toBeNull();
    expect(debugOf(a)).toMatchObject({ syncBusy: true, syncLockWaiting: false });
    await holdSyncLockOn(world, b);
    b.run('__releaseSync()');

    a.show();
    await advanceUntil(world, () => result() !== null);
    await idle(world, [a, b]);

    expect(cloudOps(world, req0)).toEqual(['GET']);
    expect(json(a, 'items.map((i) => i.id)')).toEqual(['l1', 'l2', 'l3']);
    expect(storedSync(world).pending).toBeNull();
  });

  it('a choose-local whose PATCH landed with its answer lost is recognised by another page\'s pull, which settles every page', async () => {
    const { world, opener: a, others: [b], pending } = await sharedConflict(2);
    expect(dialogOpen(a)).toBe(true);
    world.cloud.hangNext('PATCH', { apply: true });
    const req0 = world.cloud.requests.length;
    const inflight0 = (storedSync(world).inflight || []).length;

    const choice = start(a, `fbResolveSyncConflict('local', { pendingId: ${JSON.stringify(pending.id)} })`);
    await world.clock.advance(FETCH_TIMEOUT_MS + 1000);
    await advanceUntil(world, () => choice() !== null);

    // The cloud holds A's content; A never heard so: the pending stays, with the in-flight entry.
    expect(choice().r.ok).toBe(false);
    expect(cloudOps(world, req0)).toEqual(['PATCH']);
    expect(world.cloud.getDoc(S.UID).fields.items.map((i) => i.name)).toEqual(['Local', 'Two']);
    expect(storedSync(world).pending).toMatchObject({ id: pending.id });
    expect(storedSync(world).inflight).toHaveLength(inflight0 + 1);
    // A later edit: the local record no longer equals what landed, so only the in-flight entry
    // tells B's pull that the cloud holds this profile's own write. Its upload waits on the pending.
    await S.runSettled(world, b, editItem('l2', { name: 'FromB' }));
    await world.clock.advance(S.DEBOUNCE_MS * 3);
    await idle(world, [a, b]);
    expect(cloudOps(world, req0)).toEqual(['PATCH']);
    const req1 = world.cloud.requests.length;

    await S.runSettled(world, b, "syncFromCloud({ mode: 'forced', trigger: 'manual-pull' })");
    await world.clock.advance(S.DEBOUNCE_MS * 3);
    await idle(world, [a, b]);

    // B's GET finds A's own payload: adopted with the pending and the in-flight list cleared, then
    // the later edit uploads over it.
    expect(cloudOps(world, req1)).toEqual(['GET', 'PATCH']);
    expect(world.cloud.getDoc(S.UID).fields.items.map((i) => i.name)).toEqual(['Local', 'FromB']);
    expect(storedSync(world)).toMatchObject({
      pending: null, inflight: null, baseline: { kind: 'known', raw: world.cloud.getDoc(S.UID).updateTime },
    });
    for (const page of [a, b]) {
      expect(conflictOf(page)).toBeNull();
      expect(dialogOpen(page)).toBe(false);
      expect(badgeShown(page)).toBe(false);
    }
  });
});

// The real-browser case (Brave): every page schedules the upload of an edit (so one closed within
// the debounce is still uploaded), and the page that wins the sync lock is often not the one that
// edited. A pending recorded by an automatic upload's rejected PATCH goes to the page that wrote
// the local record (lithium_data.writer): that page opens the dialog when it follows the stored
// pending, the winner shows only the badge. Pull and manual tasks keep their own page.
describe('the dialog opens on the editing page whichever page uploads', () => {
  const badgeShown = (page) => !page.document.getElementById('sync-alert-badge').classList.contains('hidden');
  // Counts the conflict hook's calls (each one is a dialog opened, or re-rendered, on its own).
  const countOpens = (page) => page.run(`globalThis.__opens = [];
    (() => { const open = onSyncConflict; onSyncConflict = (info) => { __opens.push(info.id); return open(info); }; })();`);
  const opens = (page) => json(page, '__opens');

  // Another device wrote the cloud; A edits and its own debounced upload is cancelled, so B's upload
  // of A's edit (scheduled by B's data event) is the one that meets the 412 and records the pending.
  async function editOnAUploadOnB(n, { hideA = false, closeA = false, prepareA = null } = {}) {
    const { world, pages } = await signedInPages(n);
    for (const page of pages) countOpens(page);
    world.cloud.setDoc(S.UID, S.docFields([L1, L2, L3]));
    const [a, b] = pages;
    const w0 = world.storage.writes.length;
    await S.runSettled(world, a, editItem('l1', { name: 'Local' }));
    a.run('clearTimeout(_syncTimer); _syncTimer = null;');
    if (prepareA) a.run(prepareA);
    if (hideA) a.hide();
    if (closeA) a.close();
    await world.clock.advance(S.DEBOUNCE_MS * 3);
    await idle(world, closeA ? pages.slice(1) : pages);
    const pending = storedSync(world).pending;
    expect(pending).toMatchObject({ kind: 'conflict', info: { trigger: 'upload-precondition' } });
    // B wrote it.
    expect(syncWritesBy(world, b, w0).some((w) => w.keys.includes('lithium_sync'))).toBe(true);
    return { world, pages, a, b, pending };
  }

  it('B wins the upload race: the dialog opens on A, the editing page; B shows only the badge', async () => {
    const { a, b, pending } = await editOnAUploadOnB(2);

    expect(pending.initiator).toBe(pageIdOf(a));
    expect(dialogOpen(a)).toBe(true);
    expect(opens(a)).toEqual([pending.id]);
    expect(dialogOpen(b)).toBe(false);
    expect(opens(b)).toEqual([]);
    expect(badgeShown(b)).toBe(true);
  });

  it('A hidden when the pending is recorded: A opens it once shown, B never', async () => {
    const { world, a, b, pending } = await editOnAUploadOnB(2, { hideA: true });

    expect(pending.initiator).toBe(pageIdOf(a));
    expect(dialogOpen(a)).toBe(false);
    expect(opens(a)).toEqual([]);
    a.show();
    await world.clock.advance(200);
    await idle(world, [a, b]);

    expect(dialogOpen(a)).toBe(true);
    expect(opens(a)).toEqual([pending.id]);
    expect(dialogOpen(b)).toBe(false);
    expect(opens(b)).toEqual([]);
  });

  it('A hidden, and the pending replaced before A is shown: the deferred open is dropped', async () => {
    const { world, a, b, pending } = await editOnAUploadOnB(2, { hideA: true });
    // A newer cloud version, recorded by B's manual pull (B's own: it opens there).
    world.cloud.setDoc(S.UID, S.docFields([L1, L2, L3, { ...L3, id: 'l4', name: 'Four' }]));
    await S.runSettled(world, b, "syncFromCloud({ mode: 'forced', trigger: 'manual-pull', manual: true })");
    await world.clock.advance(200);
    const next = storedSync(world).pending;
    expect(next.id).not.toBe(pending.id);
    expect(next.initiator).toBe(pageIdOf(b));

    a.show();
    await world.clock.advance(200);
    await idle(world, [a, b]);

    expect(opens(a)).toEqual([]);
    expect(dialogOpen(a)).toBe(false);
    expect(opens(b)).toEqual([next.id]);
  });

  it('A wins the race itself: its task opens the dialog once, and no later follow opens it again', async () => {
    const { world, pages } = await signedInPages(2);
    for (const page of pages) countOpens(page);
    const [a, b] = pages;
    world.cloud.setDoc(S.UID, S.docFields([L1, L2, L3]));
    await S.runSettled(world, a, editItem('l1', { name: 'Local' }));
    b.run('clearTimeout(_syncTimer); _syncTimer = null;'); // only A's upload runs
    await world.clock.advance(S.DEBOUNCE_MS * 3);
    await idle(world, pages);
    const pending = storedSync(world).pending;
    expect(pending).toMatchObject({ initiator: pageIdOf(a), info: { trigger: 'upload-precondition' } });
    expect(opens(a)).toEqual([pending.id]);

    a.document.getElementById('sync-conflict-defer').click();
    await S.runSettled(world, b, editItem('l2', { name: 'FromB' }));
    await world.clock.advance(200);
    await idle(world, pages);

    expect(opens(a)).toEqual([pending.id]);
    expect(dialogOpen(a)).toBe(false);
    expect(opens(b)).toEqual([]);
  });

  // The automatic upload's other internal pulls record a pending for the edit too. B runs them
  // (A's own upload is cancelled): B's memory stands in for an Unknown baseline (a failed startup
  // pull) or a fork event heard, so B's upload pulls before its PATCH.
  it.each([
    ['baseline', "_cloudBaseline = { kind: 'unknown' };"],
    ['upload-compare', '_forkSeq += 1;'],
  ])('B\'s upload pulls first (%s): the pending is A\'s and opens on A', async (trigger, prepareB) => {
    const { world, pages } = await signedInPages(2);
    for (const page of pages) countOpens(page);
    const [a, b] = pages;
    world.cloud.setDoc(S.UID, S.docFields([L1, L2, L3]));
    b.run(prepareB);
    const req0 = world.cloud.requests.length;
    await S.runSettled(world, a, editItem('l1', { name: 'Local' }));
    a.run('clearTimeout(_syncTimer); _syncTimer = null;');
    await world.clock.advance(S.DEBOUNCE_MS * 3);
    await idle(world, pages);

    expect(cloudOps(world, req0)).toEqual(['GET']);
    const pending = storedSync(world).pending;
    expect(pending).toMatchObject({ kind: 'conflict', initiator: pageIdOf(a), info: { trigger } });
    expect(opens(a)).toEqual([pending.id]);
    expect(dialogOpen(a)).toBe(true);
    expect(opens(b)).toEqual([]);
    expect(badgeShown(b)).toBe(true);
  });

  // A's own state only (the stand-ins are set on A alone, so B's upload still runs): the same
  // gates as a task's own notice and the badge.
  it.each([
    ['A is paused by a newer cloud format (the sidebar shows no pending)', '_cloudFormatTooNew = true;'],
    ['A reads its store as quarantined (the quarantine is asked first)', '_storeQuarantined = () => true;'],
    ['a choice is in flight on A', '_conflictResolving = true;'],
  ])('no open on A while %s', async (_name, prepareA) => {
    const { a, b, pending } = await editOnAUploadOnB(2, { prepareA });

    expect(pending.initiator).toBe(pageIdOf(a));
    expect(opens(a)).toEqual([]);
    expect(dialogOpen(a)).toBe(false);
    expect(opens(b)).toEqual([]);
  });

  it('the editing page closed before the upload: the uploading page takes the pending and opens it, the others show the badge', async () => {
    const { a, pages: [, b, c], pending } = await editOnAUploadOnB(3, { closeA: true });

    // The broker has no port of A any more: the writer is not live, so B is the initiator.
    expect(pending.initiator).not.toBe(pageIdOf(a));
    expect(pending.initiator).toBe(pageIdOf(b));
    expect(opens(b)).toEqual([pending.id]);
    expect(dialogOpen(b)).toBe(true);
    expect(opens(c)).toEqual([]);
    expect(dialogOpen(c)).toBe(false);
    expect(badgeShown(c)).toBe(true);
  });

  // The writer is alive but its port is gone, so the broker cannot vouch for it: the uploading page
  // keeps the pending and opens it (the pre-fix behaviour), rather than nobody opening it.
  it.each([
    ['the background was killed (A has not reconnected)', (world) => world.killBackground(), null],
    ['A was put in the bfcache', (world, a) => a.bfcacheLeave(), (a) => a.bfcacheRestore()],
  ])('the writer reads as not live when %s: the dialog opens on the uploading page', async (_name, drop, restore) => {
    const { world, pages } = await signedInPages(2);
    for (const page of pages) countOpens(page);
    const [a, b] = pages;
    world.cloud.setDoc(S.UID, S.docFields([L1, L2, L3]));
    await S.runSettled(world, a, editItem('l1', { name: 'Local' }));
    a.run('clearTimeout(_syncTimer); _syncTimer = null;');
    drop(world, a);
    await world.clock.advance(S.DEBOUNCE_MS * 3);
    await idle(world, [b]);

    const pending = storedSync(world).pending;
    expect(stored(world).lithium_data.writer).toBe(pageIdOf(a));
    expect(pending).toMatchObject({ initiator: pageIdOf(b), info: { trigger: 'upload-precondition' } });
    expect(opens(b)).toEqual([pending.id]);
    expect(dialogOpen(b)).toBe(true);
    if (restore) await restore(a);
    await world.clock.advance(500);
    expect(opens(a)).toEqual([]);
  });

  it('a single tab reloaded within the debounce: the reloaded page meets the 412 and opens the dialog', async () => {
    const { world, pages: [old] } = await signedInPages(1);
    const oldId = pageIdOf(old);
    await S.runSettled(world, old, editItem('l1', { name: 'Local' }));
    old.close(); // reloaded before its debounced upload ran
    const page = await world.openPage();
    countOpens(page);
    // The new page's startup pull found the cloud unchanged; another device writes before its PATCH.
    world.cloud.setDoc(S.UID, S.docFields([L1, L2, L3]));
    const req0 = world.cloud.requests.length;
    await world.clock.advance(S.DEBOUNCE_MS * 3);
    await idle(world, [page]);

    expect(cloudOps(world, req0)).toEqual(['PATCH', 'GET']);
    const pending = storedSync(world).pending;
    expect(stored(world).lithium_data.writer).toBe(oldId); // the record is still the old page's write
    expect(pending).toMatchObject({ initiator: pageIdOf(page), info: { trigger: 'upload-precondition' } });
    expect(opens(page)).toEqual([pending.id]);
    expect(dialogOpen(page)).toBe(true);
  });

  it('the writer is the page that wrote the record at the 412, not at the task\'s first pull', async () => {
    const { world, pages } = await signedInPages(3);
    for (const page of pages) countOpens(page);
    const [a, b, c] = pages;
    // B's memory stands in for an Unknown baseline, so its upload pulls first (the cloud is still
    // the synced version: nothing to record). Between that pull and the PATCH, C edits and another
    // device writes: the PATCH carries C's record and meets the 412.
    b.run("_cloudBaseline = { kind: 'unknown' };");
    b.window.__beforePatch = () => {
      world.cloud.setDoc(S.UID, S.docFields([L1, L2, L3]));
      c.run(editItem('l2', { name: 'FromC' }));
      c.run('clearTimeout(_syncTimer); _syncTimer = null;');
    };
    b.run(`(() => { const push = _pushCore; let once = false;
      _pushCore = async (...args) => {
        if (!once) { once = true; __beforePatch(); await new Promise((r) => setTimeout(r, 500)); }
        return push(...args);
      }; })();`);
    const req0 = world.cloud.requests.length;
    await S.runSettled(world, a, editItem('l1', { name: 'Local' }));
    a.run('clearTimeout(_syncTimer); _syncTimer = null;');
    await world.clock.advance(S.DEBOUNCE_MS * 3);
    c.run('clearTimeout(_syncTimer); _syncTimer = null;');
    await idle(world, pages);

    expect(cloudOps(world, req0)).toEqual(['GET', 'PATCH', 'GET']);
    expect(stored(world).lithium_data.writer).toBe(pageIdOf(c));
    const pending = storedSync(world).pending;
    expect(pending).toMatchObject({ initiator: pageIdOf(c), info: { trigger: 'upload-precondition' } });
    expect(opens(c)).toEqual([pending.id]);
    expect(opens(a)).toEqual([]);
    expect(opens(b)).toEqual([]);
  });

  it('A\'s own task mirrors the pending before A\'s follow reads it: the follow still opens it', async () => {
    const { world, pages } = await signedInPages(2);
    for (const page of pages) countOpens(page);
    const [a, b] = pages;
    world.cloud.setDoc(S.UID, S.docFields([L1, L2, L3]));
    // A's event-driven view reads wait until released (a slow read); its upload task's in-lock
    // read is not one of them and mirrors the pending first.
    a.run(`globalThis.__holdView = false; (() => { const read = _readSyncViewResult;
      _readSyncViewResult = async (...args) => {
        while (__holdView) await new Promise((r) => setTimeout(r, 50));
        return read(...args);
      }; })();`);
    await S.runSettled(world, a, editItem('l1', { name: 'Local' }));
    a.run('clearTimeout(_syncTimer); _syncTimer = null; __holdView = true;');
    await world.clock.advance(S.DEBOUNCE_MS * 3);
    await idle(world, [b]);
    const pending = storedSync(world).pending;
    expect(pending).toMatchObject({ initiator: pageIdOf(a) });
    expect(opens(a)).toEqual([]);

    expect(await S.runSettled(world, a, 'syncToCloud()')).toMatchObject({ skipped: true, reason: 'conflict-pending' });
    expect(conflictOf(a)).toMatchObject({ id: pending.id }); // mirrored by the task's read
    expect(opens(a)).toEqual([]);
    a.run('__holdView = false;');
    await world.clock.advance(500);

    expect(opens(a)).toEqual([pending.id]);
    expect(dialogOpen(a)).toBe(true);
  });

  it.each([
    ['A\'s own follow', false],
    ['A\'s own task', true],
  ])('a deferred open (%s) checks the gates again at \'shown\'', async (_name, ownTask) => {
    const { world, pages } = await signedInPages(2);
    for (const page of pages) countOpens(page);
    const [a, b] = pages;
    world.cloud.setDoc(S.UID, S.docFields([L1, L2, L3]));
    await S.runSettled(world, a, editItem('l1', { name: 'Local' }));
    (ownTask ? b : a).run('clearTimeout(_syncTimer); _syncTimer = null;');
    if (ownTask) {
      // A's task is past its hidden check when A turns hidden: its notice waits for 'shown'.
      a.run(`(() => { const push = _pushCore; let once = false;
        _pushCore = async (...args) => { if (!once) { once = true; document.__hide(); } return push(...args); }; })();`);
      a.document.__hide = () => a.hide();
    } else {
      a.hide();
    }
    await world.clock.advance(S.DEBOUNCE_MS * 3);
    await idle(world, [b]);
    const pending = storedSync(world).pending;
    expect(pending).toMatchObject({ initiator: pageIdOf(a) });
    expect(opens(a)).toEqual([]);

    a.run('_cloudFormatTooNew = true;'); // a newer cloud format seen while hidden
    a.show();
    await world.clock.advance(500);

    expect(opens(a)).toEqual([]);
    expect(dialogOpen(a)).toBe(false);
  });

  it.each([
    ['manual pull', "syncFromCloud({ mode: 'forced', trigger: 'manual-pull', manual: true })", 'manual-pull'],
    ['manual upload', 'syncToCloud({ force: true })', 'upload-precondition'],
  ])('a %s on B over A\'s edit records the pending as B\'s, and opens it on B', async (_name, code, trigger) => {
    const { world, pages } = await signedInPages(2);
    for (const page of pages) countOpens(page);
    const [a, b] = pages;
    world.cloud.setDoc(S.UID, S.docFields([L1, L2, L3]));
    await S.runSettled(world, a, editItem('l1', { name: 'Local' }));
    a.run('clearTimeout(_syncTimer); _syncTimer = null;');

    await S.runSettled(world, b, code);
    await world.clock.advance(S.DEBOUNCE_MS * 3);
    await idle(world, pages);

    const pending = storedSync(world).pending;
    expect(pending).toMatchObject({ kind: 'conflict', initiator: pageIdOf(b), info: { trigger } });
    expect(opens(b)).toEqual([pending.id]);
    expect(opens(a)).toEqual([]);
    expect(dialogOpen(a)).toBe(false);
  });

  it('an automatic pull on B records its pending as B\'s', async () => {
    const { world, pages } = await signedInPages(2);
    for (const page of pages) countOpens(page);
    const [a, b] = pages;
    world.cloud.setDoc(S.UID, S.docFields([L1, L2, L3]));
    await S.runSettled(world, a, editItem('l1', { name: 'Local' }));
    a.run('clearTimeout(_syncTimer); _syncTimer = null;');

    await S.runSettled(world, b, "syncFromCloud({ mode: 'forced', trigger: 'shown' })");
    await world.clock.advance(S.DEBOUNCE_MS * 3);
    await idle(world, pages);

    const pending = storedSync(world).pending;
    expect(pending).toMatchObject({ kind: 'conflict', initiator: pageIdOf(b), info: { trigger: 'shown' } });
    expect(opens(b)).toEqual([pending.id]);
    expect(opens(a)).toEqual([]);
  });

  it('no second open on A: its own upload, a manual pull and a sign-in pull find the pending A already shows', async () => {
    const { world, a, b, pending } = await editOnAUploadOnB(2);
    expect(opens(a)).toEqual([pending.id]);
    const req0 = world.cloud.requests.length;

    // A's own automatic upload stops at its guard (the pending is stored).
    expect(await S.runSettled(world, a, 'syncToCloud()')).toMatchObject({ skipped: true, reason: 'conflict-pending' });
    // A manual and a sign-in pull find the same version ('kept') while A's dialog shows it.
    await S.runSettled(world, a, "syncFromCloud({ mode: 'forced', trigger: 'manual-pull', manual: true })");
    await S.runSettled(world, a, "syncFromCloud({ mode: 'forced', trigger: 'sign-in' })");
    // Another follow of the same stored pending (a data event re-reads the view).
    await S.runSettled(world, b, editItem('l2', { name: 'FromB' }));
    await world.clock.advance(S.DEBOUNCE_MS * 3);
    await idle(world, [a, b]);

    expect(cloudOps(world, req0)).toEqual(['GET', 'GET']);
    expect(storedSync(world).pending).toMatchObject({ id: pending.id });
    expect(opens(a)).toEqual([pending.id]);
    expect(opens(b)).toEqual([]);

    // After 「稍后处理」 a later follow of the same pending does not open it again (once per id)…
    a.document.getElementById('sync-conflict-defer').click();
    expect(dialogOpen(a)).toBe(false);
    await S.runSettled(world, b, editItem('l2', { name: 'FromB again' }));
    await world.clock.advance(200);
    expect(opens(a)).toEqual([pending.id]);
    // …but the user's own manual pull does.
    await S.runSettled(world, a, "syncFromCloud({ mode: 'forced', trigger: 'manual-pull', manual: true })");
    expect(opens(a)).toEqual([pending.id, pending.id]);
    expect(dialogOpen(a)).toBe(true);
  });
});
