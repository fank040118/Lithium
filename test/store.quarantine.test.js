import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createMockChromeStorage } from './helpers/mockChromeStorage.js';
import { loadStoreModule, unloadStoreModule } from './helpers/loadStoreModule.js';
import { loadAppModule } from './helpers/loadAppModule.js';
import { installAppDomFixture } from './helpers/appDomFixture.js';

// Stage 1 Task 3: backup before quarantine, quarantine record + normalized keys in one
// write, resolve('continue' | 'not-now'), recordCloudLossy (spec §4.3 lossy row, §6.7, D5a,
// D12; overview P9, P11) and the temporary prompt UI in app.js.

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

describe('lossy load: backup, then quarantine', () => {
  it('lossy local data is backed up before the quarantine write', async () => {
    boot(lossyData());
    const original = JSON.parse(JSON.stringify(cs._data));
    await store.load();
    expect(calls[0]).toEqual(['set', [BACKUP_KEY]]);
    expect(setSpy.mock.calls[0][0][BACKUP_KEY]).toEqual(original);
    expect(cs._data[BACKUP_KEY]).toEqual(original);
  });

  it('quarantine record and normalized keys land in one set', async () => {
    boot(lossyData());
    const status = await store.load();
    expect(calls).toHaveLength(2);
    const [, keys] = calls[1];
    expect(keys.sort()).toEqual(['lithium_quarantine', 'startpage_items'].sort());
    expect(cs._data.lithium_quarantine).toEqual({
      origin: 'local', droppedCount: 1, backupKey: BACKUP_KEY, consent: null, at: NOW,
    });
    expect(cs._data.startpage_items).toEqual([link()]);
    expect(cs._data.startpage_grid_columns).toBe(9); // untouched field not rewritten
    expect(status.quarantined).toBe(true);
    expect(store.quarantine.get()).toEqual({ ...cs._data.lithium_quarantine, cloudBackupKeys: [] });
    expect(store.snapshot().fields.items).toEqual([link()]);
  });

  it('emits a quarantine event on a lossy load', async () => {
    boot(lossyData());
    const events = [];
    store.subscribe((e) => events.push(e.type));
    await store.load();
    expect(events).toEqual(['status', 'quarantine']);
  });

  it('a non-lossy load writes no backup and no quarantine', async () => {
    boot({ startpage_items: [link()], startpage_grid_columns: '10' });
    await store.load();
    expect(Object.keys(cs._data).filter((k) => k.startsWith('lithium_'))).toEqual([]);
    expect(store.quarantine.get()).toBeNull();
  });

  it('backup write failure leaves storage untouched and status read-failed', async () => {
    boot(lossyData(), { failSet: () => true });
    const before = JSON.parse(JSON.stringify(cs._data));
    const status = await store.load();
    expect(status).toEqual({ load: 'read-failed', readOnly: true, readOnlyReason: 'read-failed', quarantined: false, pendingInit: null, canWrite: false });
    expect(calls).toEqual([['set', [BACKUP_KEY]]]); // only the backup was attempted
    expect(cs._data).toEqual(before);
    expect(store.snapshot().fields).toBeNull();
    expect(await store.saveFields({ grid_columns: 7 })).toBe('read-only');
    expect(calls).toHaveLength(1);
  });

  it('quarantine write failure is read-only too: the raw keys stay intact, only the backup exists', async () => {
    boot(lossyData(), { failSet: (obj) => 'lithium_quarantine' in obj });
    const original = JSON.parse(JSON.stringify(cs._data));
    const status = await store.load();
    expect(status.load).toBe('read-failed');
    expect(status.readOnly).toBe(true);
    expect(cs._data.startpage_items).toEqual(original.startpage_items);
    expect(cs._data).not.toHaveProperty('lithium_quarantine');
    expect(cs._data[BACKUP_KEY]).toEqual(original);
    expect(await store.saveFields({ grid_columns: 7 })).toBe('read-only');
  });

  it('a later saveFields only follows a backup that is already on disk', async () => {
    boot(lossyData());
    await store.load();
    expect(await store.saveFields({ grid_columns: 7 })).toBe('ok');
    const firstSaveWrite = calls.findIndex(([, keys], i) => i >= 2 && keys.includes('startpage_grid_columns'));
    expect(firstSaveWrite).toBeGreaterThan(0);
    expect(calls[0][1]).toEqual([BACKUP_KEY]);
    expect(cs._data[BACKUP_KEY].startpage_items).toHaveLength(2); // the dropped item is still recoverable
  });

  it('a lossy load of a weather-city list moves the cities into items and empties the legacy key atomically', async () => {
    const city = { name: 'Paris', lat: 48.85, lon: 2.35, tz: 'Europe/Paris', country: 'FR', admin1: '' };
    boot({ startpage_items: [link()], startpage_weather_cities: [city, { name: 'Bad', lat: 'x', lon: 1 }] });
    await store.load();
    expect(calls[1][1]).toContain('startpage_weather_cities');
    expect(calls[1][1]).toContain('lithium_quarantine');
    expect(cs._data).not.toHaveProperty('startpage_weather_cities'); // removed after the set
    expect(cs._data[BACKUP_KEY].startpage_weather_cities).toHaveLength(2);
    expect(cs._data.startpage_items.map((i) => i.type)).toEqual(['link', 'weather']);
  });

  it('signed-out user still gets backup and quarantine', async () => {
    boot(lossyData()); // no _fb_* keys at all
    expect(cs._data).not.toHaveProperty('_fb_refresh');
    await store.load();
    expect(cs._data[BACKUP_KEY]).toBeDefined();
    expect(store.status().quarantined).toBe(true);
  });

  it('a reload after quarantine is clean: no new backup, still quarantined until consent', async () => {
    boot(lossyData());
    await store.load();
    const stored = JSON.parse(JSON.stringify(cs._data));
    unloadStoreModule();
    boot(stored);
    const status = await store.load();
    expect(calls).toEqual([]);
    expect(status.quarantined).toBe(true);
    expect(store.quarantine.get().backupKey).toBe(BACKUP_KEY);
  });

  it('a malformed quarantine record fails closed (still quarantined)', async () => {
    boot({ startpage_items: [link()], lithium_quarantine: 'garbage' });
    const status = await store.load();
    expect(status.quarantined).toBe(true);
    expect(store.quarantine.get().consent).toBeNull();
  });

  it('a record without consent object is quarantined, consent null is explicit', async () => {
    boot({ startpage_items: [link()], lithium_quarantine: { origin: 'local', droppedCount: 2, backupKey: 'lithium_backup_1', at: 1 } });
    await store.load();
    expect(store.quarantine.get()).toEqual({ origin: 'local', droppedCount: 2, backupKey: 'lithium_backup_1', consent: null, at: 1, cloudBackupKeys: [] });
  });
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
    boot({ startpage_items: [link()] });
    await store.load();
    expect(await store.quarantine.resolve('continue')).toBe('ok');
    expect(calls).toEqual([]);
    await expect(store.quarantine.resolve('later')).rejects.toThrow(TypeError);
  });
});

describe('quarantine.recordCloudLossy', () => {
  it('backs up the cloud raw document, then records a cloud-origin quarantine', async () => {
    boot({ startpage_items: [link()] });
    await store.load();
    const raw = { items: [link(), mystery()], format_version: 1 };
    const events = [];
    store.subscribe((e) => events.push(e.type));

    expect(await store.quarantine.recordCloudLossy({ droppedCount: 2, raw })).toBe('ok');

    expect(calls).toEqual([['set', [BACKUP_KEY]], ['set', ['lithium_quarantine']]]);
    expect(cs._data[BACKUP_KEY]).toEqual(raw);
    expect(cs._data.lithium_quarantine).toEqual({
      origin: 'cloud', droppedCount: 2, backupKey: BACKUP_KEY, consent: null, at: NOW,
    });
    expect(store.status().quarantined).toBe(true);
    expect(events).toEqual(['quarantine']);
    // The consent for it hashes the cloud backup.
    expect(await store.quarantine.resolve('continue')).toBe('ok');
    expect(cs._data.lithium_quarantine.consent.rawHash)
      .toBe(await sha256Hex(globalThis.LithiumNormalize.canonicalJson(raw)));
  });

  it('never reuses a backup key within the page', async () => {
    boot({ startpage_items: [link()] });
    await store.load();
    await store.quarantine.recordCloudLossy({ droppedCount: 1, raw: { a: 1 } });
    await store.quarantine.recordCloudLossy({ droppedCount: 1, raw: { a: 2 } });
    expect(cs._data[BACKUP_KEY]).toEqual({ a: 1 });
    expect(cs._data[`lithium_backup_${NOW + 1}`]).toEqual({ a: 2 });
  });

  it('a failed backup writes no quarantine record', async () => {
    boot({ startpage_items: [link()] }, { failSet: () => true });
    await store.load();
    expect(await store.quarantine.recordCloudLossy({ droppedCount: 1, raw: {} })).toBe('write-failed');
    expect(store.status().quarantined).toBe(false);
    expect(cs._data).not.toHaveProperty('lithium_quarantine');
  });

  // Stage 1 Task 5: a cloud landing must not replace a pending local quarantine (its backup and
  // the user's pending choice stay authoritative); the cloud raw is still backed up first.
  it('keeps a pending local quarantine record and still backs up the cloud raw', async () => {
    boot(lossyData());
    await store.load();
    const localRecord = cs._data.lithium_quarantine;
    expect(localRecord).toMatchObject({ origin: 'local', consent: null });
    calls.length = 0;
    const raw = { items: [mystery({ id: 'y' })] };

    expect(await store.quarantine.recordCloudLossy({ droppedCount: 1, raw })).toBe('ok');

    expect(calls).toEqual([['set', [`lithium_backup_${NOW + 1}`]]]);
    expect(cs._data[`lithium_backup_${NOW + 1}`]).toEqual(raw);
    expect(cs._data.lithium_quarantine).toEqual(localRecord);
    expect(store.quarantine.get()).toMatchObject({ origin: 'local', backupKey: BACKUP_KEY, consent: null });
    expect(store.status().quarantined).toBe(true);
  });

  it('replaces a consented record with the new cloud quarantine', async () => {
    boot(lossyData());
    await store.load();
    expect(await store.quarantine.resolve('continue')).toBe('ok');

    expect(await store.quarantine.recordCloudLossy({ droppedCount: 3, raw: { a: 1 } })).toBe('ok');

    expect(store.quarantine.get()).toMatchObject({ origin: 'cloud', droppedCount: 3, consent: null });
    expect(store.status().quarantined).toBe(true);
  });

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
    boot({ startpage_items: [link()] }, { failSet: () => true });
    expect(await store.quarantine.backupCloudRaw({})).toEqual({ status: 'read-only' }); // not loaded yet
    await store.load();
    expect(await store.quarantine.backupCloudRaw({})).toEqual({ status: 'write-failed' });
  });

  it('read-only store resolves read-only', async () => {
    boot();
    expect(await store.quarantine.recordCloudLossy({ droppedCount: 1, raw: {} })).toBe('read-only'); // not loaded yet
    expect(calls).toEqual([]);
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

  // Stage 1 Task 5 (§6.7): consent lifts the sync pause, so the page schedules an upload.
  it('continue schedules an upload through markSyncedDataChanged', async () => {
    const mark = vi.fn(async () => {});
    globalThis.markLocalCloudDataChanged = mark;
    try {
      bootApp(lossyData());
      app.setupQuarantineUi();
      await store.load();
      expect(mark).not.toHaveBeenCalled();
      document.getElementById('store-quarantine-continue').click();
      await vi.waitFor(() => expect(mark).toHaveBeenCalledTimes(1));
      expect(cs._data.lithium_quarantine.consent).not.toBeNull();
    } finally {
      delete globalThis.markLocalCloudDataChanged;
    }
  });

  it('not now schedules no upload', async () => {
    const mark = vi.fn(async () => {});
    globalThis.markLocalCloudDataChanged = mark;
    try {
      bootApp(lossyData());
      app.setupQuarantineUi();
      await store.load();
      await app.handleQuarantineChoice('not-now');
      expect(mark).not.toHaveBeenCalled();
    } finally {
      delete globalThis.markLocalCloudDataChanged;
    }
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
});
