import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createMockChromeStorage } from './helpers/mockChromeStorage.js';
import { loadStoreModule, unloadStoreModule } from './helpers/loadStoreModule.js';
import { loadAppModule } from './helpers/loadAppModule.js';
import { installAppDomFixture } from './helpers/appDomFixture.js';
import { seedStoreRecords } from './helpers/seedStoreRecords.js';

// Stage 1 Task 3: resolve('continue' | 'not-now'), backupCloudRaw (spec §6.7, D12; overview
// P9, P11) and the temporary prompt UI in app.js. Quarantine creation by the load is covered by
// store.load-v2.test.js; the cloud lossy landing (now part of replace) by
// store.replace.test.js (stage 2 Task 11 retired both stage-1 groups here).

const NOW = 1_800_000_000_000;
const BACKUP_KEY = `lithium_backup_${NOW}`;

const link = (over = {}) => ({ id: 'l1', type: 'link', name: 'L', url: 'https://a.test', icon: '', size: '1x1', ...over });
const mystery = (over = {}) => ({ id: 'x', type: 'mystery', name: 'Future', ...over });
const lossyData = () => ({ startpage_items: [link(), mystery()], startpage_grid_columns: 9 });

let cs;
let store;
let setSpy;
let calls; // every write in order: ['set', keys] | ['remove', keys]

function boot(initial = {}, { failSet } = {}) {
  cs = createMockChromeStorage(initial);
  const local = cs.storage.local;
  calls = [];
  setSpy = vi.fn(async (obj) => {
    calls.push(['set', Object.keys(obj)]);
    if (failSet?.(obj, setSpy.mock.calls.length)) throw new Error('quota');
    return local.set(obj);
  });
  const area = {
    get: local.get,
    set: setSpy,
    remove: vi.fn(async (keys) => { calls.push(['remove', keys]); return local.remove(keys); }),
  };
  store = loadStoreModule({ storage: { local: area } });
}

async function sha256Hex(text) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

beforeEach(() => {
  localStorage.clear();
  vi.spyOn(Date, 'now').mockReturnValue(NOW);
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  unloadStoreModule();
  localStorage.clear();
  vi.restoreAllMocks();
});

describe('quarantine.resolve', () => {
  it('continue writes consent with rawHash and lifts quarantined', async () => {
    boot(lossyData());
    await store.load();
    const raw = cs._data[BACKUP_KEY];
    const events = [];
    store.subscribe((e) => events.push(e.type));
    const before = calls.length;

    expect(await store.quarantine.resolve('continue')).toBe('ok');

    const expectedHash = await sha256Hex(globalThis.LithiumNormalize.canonicalJson(raw));
    expect(cs._data.lithium_quarantine.consent).toEqual({ at: NOW, rawHash: expectedHash });
    expect(calls.slice(before)).toEqual([['set', ['lithium_quarantine']]]);
    expect(store.status().quarantined).toBe(false);
    expect(store.quarantine.get().consent.rawHash).toBe(expectedHash);
    expect(events).toEqual(['quarantine']);
  });

  it('a consented quarantine stays lifted after a reload', async () => {
    boot(lossyData());
    await store.load();
    await store.quarantine.resolve('continue');
    const stored = JSON.parse(JSON.stringify(cs._data));
    unloadStoreModule();
    boot(stored);
    expect((await store.load()).quarantined).toBe(false);
    expect(store.quarantine.get().consent).not.toBeNull();
    expect(calls).toEqual([]);
  });

  it('not-now keeps quarantined and writes nothing', async () => {
    boot(lossyData());
    await store.load();
    const events = [];
    store.subscribe((e) => events.push(e.type));
    const before = calls.length;
    expect(await store.quarantine.resolve('not-now')).toBe('ok');
    expect(calls.length).toBe(before);
    expect(store.status().quarantined).toBe(true);
    expect(store.quarantine.get().consent).toBeNull();
    expect(events).toEqual(['quarantine']);
  });

  it('write failure resolves write-failed and keeps the quarantine', async () => {
    boot(lossyData(), { failSet: (obj) => 'lithium_quarantine' in obj && obj.lithium_quarantine.consent !== null });
    await store.load();
    const events = [];
    store.subscribe((e) => events.push(e.type));
    expect(await store.quarantine.resolve('continue')).toBe('write-failed');
    expect(store.status().quarantined).toBe(true);
    expect(cs._data.lithium_quarantine.consent).toBeNull();
    expect(events).toEqual([]);
  });

  it('a missing backup resolves write-failed (the hash cannot be formed)', async () => {
    boot({ startpage_items: [link()], lithium_quarantine: { origin: 'local', droppedCount: 1, backupKey: 'lithium_backup_9', consent: null, at: 1 } });
    await store.load();
    expect(await store.quarantine.resolve('continue')).toBe('write-failed');
    expect(store.status().quarantined).toBe(true);
  });

  it('read-only store resolves read-only without writing', async () => {
    boot(lossyData(), { failSet: () => true });
    await store.load();
    expect(await store.quarantine.resolve('continue')).toBe('read-only');
    expect(await store.quarantine.resolve('not-now')).toBe('read-only');
    expect(calls).toHaveLength(1);
  });

  // Review m3: a lossy write that fails turns the store read-only; a pending record already on
  // disk must not leave a quarantine view behind (its prompt would only have dead buttons).
  it('a failed lossy write over a pending record leaves no quarantine view', async () => {
    const pending = { origin: 'local', droppedCount: 1, backupKey: 'lithium_backup_1', consent: null, at: 1 };
    boot({ ...lossyData(), lithium_backup_1: { startpage_items: [] }, lithium_quarantine: pending }, { failSet: () => true });
    expect(await store.load()).toEqual({ load: 'read-failed', readOnly: true, readOnlyReason: 'read-failed', quarantined: false, pendingInit: null, canWrite: false });
    expect(store.quarantine.get()).toBeNull();
    expect(cs._data.lithium_quarantine).toEqual(pending);
  });

  it('failClosed() on a quarantined store clears the view and notifies', async () => {
    boot(lossyData());
    await store.load();
    expect(store.status().quarantined).toBe(true);
    const events = [];
    store.subscribe((e) => events.push(e.type));
    store.failClosed();
    expect(store.status().quarantined).toBe(false);
    expect(store.quarantine.get()).toBeNull();
    expect(events).toEqual(['status', 'quarantine']);
  });

  it('with nothing quarantined resolve is a no-op ok; an unknown choice throws', async () => {
    boot(seedStoreRecords({ items: [link()] }));
    await store.load();
    expect(await store.quarantine.resolve('continue')).toBe('ok');
    expect(calls).toEqual([]);
    await expect(store.quarantine.resolve('later')).rejects.toThrow(TypeError);
  });
});

describe('quarantine.backupCloudRaw', () => {
  // Review I-1: the conflict path backs up a lossy cloud's raw without quarantining anything.
  it('backupCloudRaw writes only a backup and returns its key', async () => {
    boot({ startpage_items: [link()] });
    await store.load();
    calls.length = 0;
    const raw = { items: [mystery()] };
    expect(await store.quarantine.backupCloudRaw(raw)).toEqual({ status: 'ok', backupKey: BACKUP_KEY });
    expect(calls).toEqual([['set', [BACKUP_KEY]]]);
    expect(cs._data[BACKUP_KEY]).toEqual(raw);
    expect(store.status().quarantined).toBe(false);
    expect(cs._data).not.toHaveProperty('lithium_quarantine');
  });

  it('backupCloudRaw reports a failed write and a read-only store', async () => {
    boot(seedStoreRecords({ items: [link()] }), { failSet: () => true });
    expect(await store.quarantine.backupCloudRaw({})).toEqual({ status: 'read-only' }); // not loaded yet
    await store.load();
    expect(await store.quarantine.backupCloudRaw({})).toEqual({ status: 'write-failed' });
  });

});

describe('quarantine prompt (app.js, temporary UI)', () => {
  let app;
  const body = () => document.getElementById('store-quarantine-body').textContent;
  const overlay = () => document.getElementById('store-quarantine-overlay');
  const hint = () => document.getElementById('store-quarantine-hint');
  const visible = (el) => !el.classList.contains('hidden');
  const flush = async () => { for (let i = 0; i < 20; i += 1) await Promise.resolve(); await new Promise((r) => setTimeout(r, 0)); };

  beforeEach(() => {
    installAppDomFixture();
  });

  afterEach(() => {
    document.body.innerHTML = '';
  });

  function bootApp(initial, options) {
    boot(initial, options);
    app = loadAppModule({ keepStore: true }); // after the store: shares chrome.storage and the real i18n
  }

  it('quarantine prompt shows dropped count in both locales', async () => {
    bootApp(lossyData());
    globalThis.I18N.setLang('zh-CN');
    app.setupQuarantineUi();
    await store.load();
    expect(visible(overlay())).toBe(true);
    expect(body()).toContain('1');
    expect(body()).toContain('无法识别');

    globalThis.I18N.setLang('en'); // the open prompt re-renders on language change
    expect(body()).toContain('1 item(s)');
    expect(body()).toContain('backed up');

    app.showQuarantinePrompt({ droppedCount: 7 });
    expect(body()).toContain('7 item(s)');
  });

  it('signed-out user still gets the prompt and the sidebar hint', async () => {
    bootApp(lossyData()); // no _fb_* keys
    app.setupQuarantineUi();
    await store.load();
    expect(visible(overlay())).toBe(true);
    expect(visible(hint())).toBe(true);
  });

  it('an already finished load is picked up by the initial check', async () => {
    bootApp(lossyData());
    await store.load();
    expect(visible(overlay())).toBe(false); // UI not set up yet
    app.setupQuarantineUi();
    expect(visible(overlay())).toBe(true);
    expect(visible(hint())).toBe(true);
  });

  it('nothing is shown for a clean store', async () => {
    bootApp({ startpage_items: [link()] });
    app.setupQuarantineUi();
    await store.load();
    expect(visible(overlay())).toBe(false);
    expect(visible(hint())).toBe(false);
  });

  it('not now hides the prompt but keeps the sidebar hint, and writes nothing', async () => {
    bootApp(lossyData());
    app.setupQuarantineUi();
    await store.load();
    const before = calls.length;
    document.getElementById('store-quarantine-not-now').click();
    await flush();
    expect(visible(overlay())).toBe(false);
    expect(visible(hint())).toBe(true);
    expect(calls.length).toBe(before);
    expect(store.status().quarantined).toBe(true);
  });

  it('continue writes consent and hides both the prompt and the hint', async () => {
    bootApp(lossyData());
    app.setupQuarantineUi();
    await store.load();
    document.getElementById('store-quarantine-continue').click();
    // The hash goes through async WebCrypto: wait for the outcome instead of guessing ticks.
    await vi.waitFor(() => expect(visible(overlay())).toBe(false));
    expect(visible(hint())).toBe(false);
    expect(cs._data.lithium_quarantine.consent).not.toBeNull();
  });

  // §6.7: consent lifts the sync pause. Stage 2 Task 13 (review I9): firebase.js schedules the upload
  // it was holding back from the store's quarantine event (test/firebase.cid-dirty.test.js), so the
  // page only has to see that event with the quarantine lifted.
  it('continue lifts the quarantine with a quarantine event', async () => {
    bootApp(lossyData());
    app.setupQuarantineUi();
    await store.load();
    const events = [];
    store.subscribe((e) => events.push(e.type));
    document.getElementById('store-quarantine-continue').click();
    await vi.waitFor(() => expect(store.status().quarantined).toBe(false));
    expect(events).toContain('quarantine');
    expect(cs._data.lithium_quarantine.consent).not.toBeNull();
  });

  it('not now keeps the quarantine (and the sync pause)', async () => {
    bootApp(lossyData());
    app.setupQuarantineUi();
    await store.load();
    await app.handleQuarantineChoice('not-now');
    expect(store.status().quarantined).toBe(true);
  });

  it('a failed continue keeps the prompt and shows an error toast', async () => {
    boot(lossyData(), { failSet: (obj) => 'lithium_quarantine' in obj && obj.lithium_quarantine.consent !== null });
    app = loadAppModule({ keepStore: true });
    app.setupQuarantineUi();
    await store.load();
    document.getElementById('store-quarantine-continue').click();
    await vi.waitFor(() => expect(document.getElementById('app-toast').textContent).toContain('保存选择失败'));
    expect(visible(overlay())).toBe(true);
    expect(visible(hint())).toBe(true);
  });

  // Review m3: the store went read-only during the lossy load, so no prompt or hint appears.
  it('a lossy load whose writes fail shows no quarantine prompt or hint', async () => {
    const pending = { origin: 'local', droppedCount: 1, backupKey: 'lithium_backup_1', consent: null, at: 1 };
    bootApp({ ...lossyData(), lithium_backup_1: {}, lithium_quarantine: pending }, { failSet: () => true });
    app.setupQuarantineUi();
    await store.load();
    expect(store.status().load).toBe('read-failed');
    expect(visible(overlay())).toBe(false);
    expect(visible(hint())).toBe(false);
  });

  // Ledger T3: 'not-now' saves nothing, so it never reports a failed save, even on a read-only store.
  it('not now on a store that turned read-only shows no save-failed toast', async () => {
    bootApp(lossyData());
    app.setupQuarantineUi();
    await store.load();
    expect(visible(overlay())).toBe(true);
    store.failClosed();
    expect(visible(overlay())).toBe(false);
    await app.handleQuarantineChoice('not-now');
    await flush();
    expect(document.getElementById('app-toast').textContent).toBe('');
    expect(visible(overlay())).toBe(false);
  });

  it('a dismissed prompt stays hidden across re-syncs while the hint stays', async () => {
    bootApp(lossyData());
    app.setupQuarantineUi();
    await store.load();
    app.handleQuarantineChoice('not-now');
    await flush();
    expect(visible(overlay())).toBe(false);
    app.syncQuarantineUi(); // a later re-sync does not bring the dismissed prompt back
    expect(visible(overlay())).toBe(false);
    expect(visible(hint())).toBe(true);
  });

  // ---- Stage 4 Task 3: Penpot 04 Dialogs `Quarantine` (no icon; 「暂不同步」 secondary +
  // 「继续同步」 primary) and focus rule F. ----

  const handle = () => document.getElementById('left-sidebar-handle');
  function addProbe() {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.id = 'probe';
    document.body.appendChild(btn);
    return btn;
  }
  // The store with its subscribers recorded, so a test can deliver a quarantine event by hand.
  function recordSubscribers() {
    const real = globalThis.LithiumStore;
    const listeners = [];
    globalThis.LithiumStore = { ...real, subscribe: (fn) => { listeners.push(fn); return real.subscribe(fn); } };
    return { real, emit: (event) => listeners.forEach((fn) => fn(event)) };
  }

  it('the quarantine prompt: continue is primary and focus starts on not-now', async () => {
    bootApp(lossyData());
    app.setupQuarantineUi();
    await store.load();
    expect(visible(overlay())).toBe(true);
    expect(overlay().getAttribute('aria-describedby')).toBe('store-quarantine-body');
    const cont = document.getElementById('store-quarantine-continue');
    expect(cont.classList.contains('btn-primary')).toBe(true);
    expect(cont.classList.contains('btn-secondary')).toBe(false);
    expect(document.getElementById('store-quarantine-not-now').classList.contains('btn-secondary')).toBe(true);
    expect(overlay().querySelector('svg')).toBeNull();
    expect(document.activeElement.id).toBe('store-quarantine-not-now');
  });

  it('answering the quarantine prompt hands focus back', async () => {
    bootApp(lossyData());
    const probe = addProbe();
    probe.focus();
    app.setupQuarantineUi();
    await store.load();
    expect(document.activeElement.id).toBe('store-quarantine-not-now');
    document.getElementById('store-quarantine-not-now').click();
    await flush();
    expect(visible(overlay())).toBe(false);
    expect(document.activeElement).toBe(probe);
  });

  it('answering the quarantine prompt when the return target is gone hands focus to the sidebar handle', async () => {
    bootApp(lossyData());
    const probe = addProbe();
    probe.focus();
    app.setupQuarantineUi();
    await store.load();
    probe.remove();
    document.getElementById('store-quarantine-not-now').click();
    await flush();
    expect(document.activeElement).toBe(handle());
  });

  it('a quarantine event with nothing to ask leaves the focus alone', async () => {
    bootApp({ startpage_items: [link()] });
    const handleFocus = vi.spyOn(handle(), 'focus');
    const { emit } = recordSubscribers();
    expect(document.activeElement).toBe(document.body);
    app.setupQuarantineUi(); // the start-up sync hides the (hidden) prompt
    await store.load();
    emit({ type: 'quarantine' });
    expect(document.activeElement).toBe(document.body);
    expect(handleFocus).not.toHaveBeenCalled();
  });

  it('a quarantine event while the prompt is open keeps the focus', async () => {
    bootApp(lossyData());
    const { emit } = recordSubscribers();
    app.setupQuarantineUi();
    await store.load();
    const cont = document.getElementById('store-quarantine-continue');
    cont.focus();
    emit({ type: 'quarantine' });
    expect(visible(overlay())).toBe(true);
    expect(document.activeElement).toBe(cont);
  });

  it('a quarantine event with a changed record while the prompt is open still answers about the new record', async () => {
    bootApp(lossyData());
    const { real, emit } = recordSubscribers();
    app.setupQuarantineUi();
    await store.load();
    const cont = document.getElementById('store-quarantine-continue');
    cont.focus();
    expect(body()).not.toContain('云端也有');

    const r2 = { ...real.quarantine.get(), at: real.quarantine.get().at + 1, cloudBackupKeys: ['lithium_backup_9'] };
    const resolve = vi.fn(async () => 'ok');
    globalThis.LithiumStore = { ...globalThis.LithiumStore, quarantine: { ...real.quarantine, get: () => r2, resolve } };
    emit({ type: 'quarantine' });

    expect(document.activeElement).toBe(cont);
    expect(body()).toContain('云端也有无法识别的数据');
    cont.click();
    await flush();
    expect(resolve).toHaveBeenCalledWith('continue', { prompted: r2 });
  });

  it('「暂不同步」 hands focus back once', async () => {
    bootApp(lossyData());
    const probe = addProbe();
    probe.focus();
    app.setupQuarantineUi();
    await store.load();
    const probeFocus = vi.spyOn(probe, 'focus');
    const handleFocus = vi.spyOn(handle(), 'focus');
    document.getElementById('store-quarantine-not-now').click(); // hides it, then the re-sync hides it again
    await flush();
    expect(probeFocus.mock.calls.length + handleFocus.mock.calls.length).toBe(1);
    expect(document.activeElement).toBe(probe);
  });
});
