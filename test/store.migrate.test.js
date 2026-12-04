import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { createMockChromeStorage } from './helpers/mockChromeStorage.js';
import { loadStoreModule, unloadStoreModule } from './helpers/loadStoreModule.js';

// Stage 2 Task 7: LithiumMigrate.planFromLegacy (spec 8.2, "trust v1"; review I7, m3; Review Focus 1).

const link = (over = {}) => ({ id: 'l1', type: 'link', name: 'L', url: 'https://a.test', icon: '', size: '1x1', ...over });
const city = (over = {}) => ({ name: 'Paris', lat: 48.85, lon: 2.35, tz: 'Europe/Paris', country: 'FR', admin1: 'IDF', ...over });
const RAW_TIME = '2026-11-01T10:00:00.123456Z';
const RAW_MS = Date.parse('2026-11-01T10:00:00.123Z');
const GRANT = { instanceId: 'inst', grantId: 'inst:1' };
const NOW = 1_800_000_000_000;

let M;
let P;
beforeEach(() => {
  loadStoreModule({ storage: createMockChromeStorage({}).storage });
  M = globalThis.LithiumMigrate;
  P = globalThis.LITHIUM_LOCK_PARAMS;
});
afterEach(() => unloadStoreModule());

const plan = (read, opts = {}) => M.planFromLegacy(read, { pageId: 'page', grant: GRANT, params: P, wallNow: () => NOW, ...opts });

// A signed-in v1 user whose baseline is Known for the same account.
const signedIn = (over = {}) => ({
  startpage_items: [link()],
  _fb_refresh: 'tok',
  _fb_uid: 'u1',
  _fb_sync_baseline_uid: 'u1',
  _fb_cloud_update_time: RAW_TIME,
  _fb_cloud_sync_ts: RAW_MS,
  _fb_edit_rev: 4,
  _fb_synced_rev: 4,
  _fb_local_edit_ts: 1234,
  ...over,
});

describe('planFromLegacy: record shape (spec 8.2, F1)', () => {
  it('takes rev from _fb_edit_rev + 1 and editTs from _fb_local_edit_ts, new inc and anc = [cid]', () => {
    const p = plan(signedIn({ _fb_synced_rev: 1 }));
    const rec = p.set.lithium_data;
    expect(rec).toMatchObject({ schema: 1, rev: 5, editTs: 1234, base: null, writer: 'page', grant: GRANT });
    expect(typeof rec.inc).toBe('string');
    expect(globalThis.LithiumRecords.isValidDataRecord(rec)).toBe(true);
    expect(p.set.lithium_migration).toEqual({ from: 'v1', to: globalThis.LithiumRecords.MIGRATION_LEVEL, at: NOW });
    expect(p.fields.items).toEqual([link()]);
    expect(rec.fields).toEqual(p.fields);
  });

  it('a missing or garbage _fb_edit_rev counts as 0, a garbage edit ts as 0', () => {
    expect(plan({ startpage_items: [link()] }).set.lithium_data).toMatchObject({ rev: 1, editTs: 0 });
    expect(plan({ startpage_items: [link()], _fb_edit_rev: 'x', _fb_local_edit_ts: -5 }).set.lithium_data)
      .toMatchObject({ rev: 1, editTs: 0 });
  });

  it('over a broken lithium_data that still has a cid, chains by n5 and backs the old value up', () => {
    const broken = { cid: 'old', rev: 7, inc: 'i0', anc: 'nope' };
    const p = plan({ ...signedIn(), lithium_data: broken });
    expect(p.set.lithium_data).toMatchObject({ rev: 8, base: 'old', inc: 'i0' });
    expect(p.status).toBe('quarantined');
    expect(p.backup.lithium_data).toEqual(broken);
    expect(p.backup.startpage_items).toEqual([link()]);
  });
});

describe('planFromLegacy: trust v1 (spec 8.2)', () => {
  it('clean v1 whose content the migration did not change: syncedCid is the new cid', () => {
    const p = plan(signedIn());
    expect(p.syncedCid).toBe(p.set.lithium_data.cid);
    expect(p.set.lithium_data.anc).toEqual([p.syncedCid]);
    // Stage 3b (A0-2): the sync record at level 3 in the same set, not the transit record.
    expect(p.set.lithium_sync).toEqual({
      schema: 1, inc: expect.any(String), seq: 1, baseUid: 'u1', baseline: { kind: 'known', raw: RAW_TIME }, syncedCid: p.syncedCid,
      pending: null, hold: null, inflight: null, writer: 'page',
    });
    expect(p.set.lithium_migration.to).toBe(3);
  });

  it('dirty v1: a synthetic syncedCid that is the new record\'s parent', () => {
    const p = plan(signedIn({ _fb_synced_rev: 3 }));
    const rec = p.set.lithium_data;
    expect(p.syncedCid).not.toBe(rec.cid);
    expect(rec.anc).toEqual([rec.cid, p.syncedCid]);
    expect(p.set.lithium_sync.syncedCid).toBe(p.syncedCid);
  });

  it.each([
    ['synced ahead of edit', { _fb_synced_rev: 5 }],
    ['baseline uid of another account', { _fb_sync_baseline_uid: 'u2' }],
    ['no baseline uid', { _fb_sync_baseline_uid: undefined }],
    ['unknown baseline (no keys)', { _fb_cloud_update_time: undefined, _fb_cloud_sync_ts: undefined }],
    ['baseline failing the I1 check', { _fb_cloud_sync_ts: RAW_MS + 1 }],
  ])('premise broken (%s): syncedCid is null', (_name, over) => {
    const p = plan(signedIn(over));
    expect(p.syncedCid).toBeNull();
    expect(p.set.lithium_data.anc).toEqual([p.set.lithium_data.cid]);
    expect(p.set.lithium_sync.syncedCid).toBeNull();
  });

  it('an absent baseline is trusted like a known one', () => {
    const p = plan(signedIn({ _fb_cloud_update_time: 'absent', _fb_cloud_sync_ts: 0 }));
    expect(p.syncedCid).toBe(p.set.lithium_data.cid);
  });

  it('ms-only baseline migrates to an Unknown baseline', () => {
    const p = plan(signedIn({ _fb_cloud_update_time: undefined }));
    expect(p.set.lithium_sync).toMatchObject({ baseline: { kind: 'unknown' }, syncedCid: null });
    // The legacy baseline keys are left alone (a set cannot delete them).
    expect(Object.keys(p.set)).not.toContain('_fb_cloud_sync_ts');
  });

  it('weather cities merge counts as a content change and yields a synthetic syncedCid', () => {
    const p = plan(signedIn({ startpage_weather_cities: [city()] }));
    const rec = p.set.lithium_data;
    expect(rec.fields.items.map((i) => i.type)).toEqual(['link', 'weather']);
    expect(p.syncedCid).not.toBe(rec.cid);
    expect(rec.anc).toEqual([rec.cid, p.syncedCid]);
  });

  it('a pre-rev install is dirty when its legacy local ts is newer than the cloud ts', () => {
    const base = signedIn({ _fb_edit_rev: undefined, _fb_synced_rev: undefined });
    const clean = plan({ ...base, _fb_local_sync_ts: RAW_MS - 1 });
    expect(clean.syncedCid).toBe(clean.set.lithium_data.cid);
    const dirty = plan({ ...base, _fb_local_sync_ts: RAW_MS + 1 });
    expect(dirty.set.lithium_data.anc).toEqual([dirty.set.lithium_data.cid, dirty.syncedCid]);
    // v1 mapped that dirtiness to editRev 1: rev 2, and default content is not pristine.
    expect(dirty.set.lithium_data.rev).toBe(2);
    const defaults = globalThis.LithiumNormalize.normalize({}, 'local').fields;
    expect(plan({ ...base, startpage_items: defaults.items, _fb_local_sync_ts: RAW_MS + 1 }).set.lithium_data.pristine).toBe(false);
  });
});

describe('planFromLegacy: pristine (overview P3)', () => {
  const defaults = () => globalThis.LithiumNormalize.normalize({}, 'local').fields;

  it('pristine requires zero edit rev and default content', () => {
    expect(plan({ _fb_refresh: 'tok' }).set.lithium_data.pristine).toBe(true);
    expect(plan({ startpage_items: defaults().items, _fb_edit_rev: 0 }).set.lithium_data.pristine).toBe(true);
    expect(plan({ startpage_items: defaults().items, _fb_edit_rev: 2 }).set.lithium_data.pristine).toBe(false);
    expect(plan({ startpage_items: [link()] }).set.lithium_data.pristine).toBe(false);
  });

  it('lossy legacy data is never pristine, even when what is left equals the defaults', () => {
    const p = plan({ startpage_items: [...defaults().items, { type: 'bogus' }] });
    expect(p.status).toBe('quarantined');
    expect(p.set.lithium_data.pristine).toBe(false);
  });
});

describe('planFromLegacy: what it writes', () => {
  it('migration never deletes legacy keys', () => {
    const read = { ...signedIn({ startpage_weather_cities: [city()] }), startpage_clocks: [{ tz: 'Asia/Tokyo' }] };
    const p = plan(read);
    const legacy = Object.keys(read);
    // Only the three records go into the set: no legacy key is rewritten, nothing is removed.
    expect(Object.keys(p.set).filter((k) => legacy.includes(k))).toEqual([]);
    expect(Object.keys(p.set).sort()).toEqual(['lithium_data', 'lithium_migration', 'lithium_sync']);
    expect(p).not.toHaveProperty('remove');
  });

  it('lossy legacy data: quarantined, with the raw legacy data keys as the backup', () => {
    const read = signedIn({ startpage_items: [link(), { type: 'bogus' }], startpage_weather_cities: [city({ lat: 'x' })] });
    const p = plan(read);
    expect(p.status).toBe('quarantined');
    expect(p.droppedCount).toBe(2);
    expect(p.backup).toEqual({ startpage_items: read.startpage_items, startpage_weather_cities: read.startpage_weather_cities });
    expect(p.fields.items).toEqual([link()]);
  });

  it('baseline uid seed is planned into lithium_sync.baseUid when _fb_uid exists without a baseline uid (review I7, A0-2)', () => {
    const p = plan(signedIn({ _fb_sync_baseline_uid: undefined }));
    expect(p.set.lithium_sync.baseUid).toBe('u1');
    expect(p.set).not.toHaveProperty('_fb_sync_baseline_uid');
    expect(plan(signedIn()).set.lithium_sync.baseUid).toBe('u1');
    expect(plan({ startpage_items: [link()] }).set.lithium_sync.baseUid).toBeNull();
    // An existing lithium_auth: no seed (the stored auth decides, as in stage 2).
    expect(plan({ ...signedIn({ _fb_sync_baseline_uid: undefined }), lithium_auth: { schema: 1 } }).set.lithium_sync.baseUid).toBeNull();
  });

  it('keeps an existing sync or auth record: only missing records are added', () => {
    const sync = { schema: 1, junk: true };
    const p = plan({ ...signedIn({ _fb_sync_baseline_uid: undefined }), lithium_sync: sync, lithium_auth: { schema: 1 } });
    expect(p.set).not.toHaveProperty('lithium_sync');
    expect(p.set).not.toHaveProperty('lithium_auth');
    expect(p.set).not.toHaveProperty('_fb_sync_baseline_uid');
    expect(p.set.lithium_data.fields.items).toEqual([link()]);
  });

  it('a transit record (stage 2) is the sync record\'s source, as in the level-3 completion', () => {
    const transit = { schema: 1, syncedCid: 'x', baselineInvalid: true };
    const p = plan({ ...signedIn(), lithium_sync_transit: transit });
    expect(p.set).not.toHaveProperty('lithium_sync_transit');
    expect(p.set.lithium_sync).toMatchObject({ baseline: { kind: 'unknown' }, baseUid: 'u1', syncedCid: 'x' });
  });

  it('sp_ values join only where extension storage lacks the key, and are listed for removal', () => {
    const p = plan({
      startpage_items: [link()],
      sp: { startpage_items: [link({ id: 'sp' })], startpage_grid_columns: 7, startpage_wallpaper: 'data:x' },
    });
    expect(p.fields.items).toEqual([link()]);
    expect(p.fields.grid_columns).toBe(7);
    expect(p.set.startpage_grid_columns).toBe(7);
    expect(p.set.startpage_wallpaper).toBe('data:x');
    expect(p.set).not.toHaveProperty('startpage_items');
    expect(p.spRemove.sort()).toEqual(['startpage_grid_columns', 'startpage_items', 'startpage_wallpaper']);
  });

  it('reuses a given view (its generated ids) instead of normalizing again', () => {
    const read = { startpage_items: [link({ id: undefined })] };
    const view = M.legacyView(read);
    const id = view.fields.items[0].id;
    expect(plan(read, { view }).set.lithium_data.fields.items[0].id).toBe(id);
    expect(M.legacyRawKey(read)).toBe(view.rawKey);
  });
});

describe('Review Focus 1: half-present v1 keys', () => {
  it('migrates half-present v1 keys without loss', () => {
    // startpage_items without _fb_edit_rev: items kept, rev 1, trust decided on the baseline.
    const a = plan({ startpage_items: [link()], _fb_uid: 'u1', _fb_sync_baseline_uid: 'u1', _fb_cloud_update_time: RAW_TIME, _fb_cloud_sync_ts: RAW_MS });
    expect(a.fields.items).toEqual([link()]);
    expect(a.set.lithium_data.rev).toBe(1);
    expect(a.syncedCid).toBe(a.set.lithium_data.cid);

    // _fb_cloud_sync_ts without the raw string: baseline invalid, syncedCid null, fields intact.
    const b = plan(signedIn({ _fb_cloud_update_time: undefined, startpage_engines: [{ id: 'e', name: 'E', url: 'https://e.test/?q=%s' }] }));
    expect(b.fields.items).toEqual([link()]);
    expect(b.fields.engines).toEqual([{ id: 'e', name: 'E', url: 'https://e.test/?q=%s' }]);
    expect(b.syncedCid).toBeNull();
    expect(b.set.lithium_sync.baseline).toEqual({ kind: 'unknown' });

    // _fb_uid without _fb_refresh: data kept, still trusted on the baseline (uid matches).
    const c = plan(signedIn({ _fb_refresh: undefined, startpage_selected_engine: 'bing', startpage_grid_columns: 6 }));
    expect(c.fields).toMatchObject({ items: [link()], selected_engine: 'bing', grid_columns: 6 });
    expect(c.syncedCid).toBe(c.set.lithium_data.cid);
  });
});
