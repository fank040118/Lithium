import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import vm from 'node:vm';
import { seedStoreRecords, defaultFields, storedFields } from './seedStoreRecords.js';

// Ruling F11: the seed must be a record the store loads on its 'ok' row.
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const records = () => {
  const context = vm.createContext({ console, crypto: globalThis.crypto });
  context.globalThis = context;
  vm.runInContext(readFileSync(path.join(ROOT, 'store-records.js'), 'utf8'), context);
  return context.LithiumRecords;
};

describe('seedStoreRecords', () => {
  it('yields a valid lithium_data record over the defaults merged with the given fields', () => {
    const seed = seedStoreRecords({ grid_columns: 10 });
    expect(records().isValidDataRecord(seed.lithium_data)).toBe(true);
    expect(seed.lithium_data.fields).toEqual({ ...defaultFields(), grid_columns: 10 });
    expect(seed.lithium_migration).toMatchObject({ to: 3 });
    expect(seed).not.toHaveProperty('lithium_sync'); // level 3 without one: the default view
    expect(seed).not.toHaveProperty('lithium_sync_transit');
    expect(storedFields(seed)).toBe(seed.lithium_data.fields);
  });

  it('gives each seed its own cid; syncedCid: true marks the record itself synced', () => {
    const a = seedStoreRecords();
    const b = seedStoreRecords({}, { syncedCid: true });
    expect(a.lithium_data.cid).not.toBe(b.lithium_data.cid);
    expect(records().isValidSyncRecord(b.lithium_sync)).toBe(true);
    expect(b.lithium_sync).toMatchObject({ syncedCid: b.lithium_data.cid, baseline: { kind: 'unknown' }, baseUid: null });
  });

  it('sync: fields of the lithium_sync record over the other options (stage 3b A1-6)', () => {
    const entry = { uid: 'u', payloadHash: 'h', cidAtStart: 'c' };
    const seed = seedStoreRecords({}, { syncedCid: 'p', baseUid: 'u', sync: { inflight: [entry], seq: 7 } });
    expect(records().isValidSyncRecord(seed.lithium_sync)).toBe(true);
    expect(seed.lithium_sync).toMatchObject({ syncedCid: 'p', baseUid: 'u', inflight: [entry], seq: 7 });
  });

  it('dirty: a valid dirty descendant of a synced parent; pristine and baseline options', () => {
    const R = records();
    const seed = seedStoreRecords({}, { dirty: true, pristine: true, baseline: '2024-01-01T00:00:00.123456Z', baseUid: 'u' });
    expect(R.isValidDataRecord(seed.lithium_data)).toBe(true);
    const parent = seed.lithium_sync.syncedCid;
    expect(parent).not.toBe(seed.lithium_data.cid);
    expect(R.descends(seed.lithium_data.anc, parent)).toBe(true);
    expect(seed.lithium_data.pristine).toBe(true);
    expect(seed.lithium_sync).toMatchObject({ baseline: { kind: 'known', raw: '2024-01-01T00:00:00.123456Z' }, baseUid: 'u' });
  });

  it('dirty refuses an explicit syncedCid, follows a record cid override, and seeds an Absent baseline', () => {
    const R = records();
    expect(() => seedStoreRecords({}, { dirty: true, syncedCid: true })).toThrow(TypeError);
    expect(() => seedStoreRecords({}, { dirty: true, record: { anc: ['x'] } })).toThrow(TypeError);
    const seed = seedStoreRecords({}, { dirty: true, record: { cid: 'mine' }, baseline: 'absent' });
    expect(seed.lithium_data.anc).toEqual(['mine', 'mine-parent']);
    expect(R.isValidDataRecord(seed.lithium_data)).toBe(true);
    expect(seed.lithium_sync.syncedCid).toBe('mine-parent');
    expect(seed.lithium_sync.baseline).toEqual({ kind: 'absent' });
  });
});
