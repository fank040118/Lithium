import { describe, it, expect } from 'vitest';
import { loadFirebaseModule } from './helpers/loadFirebaseModule.js';
import { createMockChromeStorage } from './helpers/mockChromeStorage.js';
import { installGlobalsStore } from './helpers/globalsStore.js';

describe('_normalizeTs', () => {
  it('returns the number for a positive finite value', () => {
    const fb = loadFirebaseModule();
    expect(fb._normalizeTs(500)).toBe(500);
  });

  it('returns 0 for zero', () => {
    const fb = loadFirebaseModule();
    expect(fb._normalizeTs(0)).toBe(0);
  });

  it('returns 0 for a negative value', () => {
    const fb = loadFirebaseModule();
    expect(fb._normalizeTs(-1)).toBe(0);
  });

  it('returns 0 for NaN', () => {
    const fb = loadFirebaseModule();
    expect(fb._normalizeTs(NaN)).toBe(0);
  });

  it('returns 0 for Infinity', () => {
    const fb = loadFirebaseModule();
    expect(fb._normalizeTs(Infinity)).toBe(0);
  });

  it('coerces numeric strings', () => {
    const fb = loadFirebaseModule();
    expect(fb._normalizeTs('123')).toBe(123);
  });

  it('returns 0 for undefined', () => {
    const fb = loadFirebaseModule();
    expect(fb._normalizeTs(undefined)).toBe(0);
  });
});

describe('_rfc3339ToMs', () => {
  it('parses a full RFC3339 timestamp with nanosecond precision', () => {
    const fb = loadFirebaseModule();
    const ms = fb._rfc3339ToMs('2024-01-01T00:00:00.123456789Z');
    expect(ms).toBe(new Date('2024-01-01T00:00:00.123Z').getTime());
  });

  it('parses a timestamp with no fractional seconds', () => {
    const fb = loadFirebaseModule();
    const ms = fb._rfc3339ToMs('2024-01-01T00:00:00Z');
    expect(ms).toBe(new Date('2024-01-01T00:00:00Z').getTime());
  });

  it('returns 0 for null', () => {
    const fb = loadFirebaseModule();
    expect(fb._rfc3339ToMs(null)).toBe(0);
  });

  it('returns 0 for undefined', () => {
    const fb = loadFirebaseModule();
    expect(fb._rfc3339ToMs(undefined)).toBe(0);
  });

  it('returns 0 for a non-string value', () => {
    const fb = loadFirebaseModule();
    expect(fb._rfc3339ToMs(1700000000000)).toBe(0);
  });

  it('returns 0 for a malformed date string', () => {
    const fb = loadFirebaseModule();
    expect(fb._rfc3339ToMs('not-a-date')).toBe(0);
  });
});

describe('sync timestamp persistence', () => {
  // Stage 2 ruling F8: the baseline is read through the store's sync view (here the globals store
  // double over the same mock storage, which maps the keys with the store's own LithiumMigrate).
  it('_loadCloudBaseline reads the raw updateTime and its ms through the sync view', async () => {
    const raw = '2023-11-14T22:13:20.123456Z';
    globalThis.chrome = createMockChromeStorage({ _fb_cloud_update_time: raw, _fb_cloud_sync_ts: Date.parse('2023-11-14T22:13:20.123Z') });
    installGlobalsStore();

    const fb = loadFirebaseModule();
    const loaded = await fb._loadCloudBaseline();

    expect(loaded).toEqual({ kind: 'known', raw, ns: fb._parseUpdateTimeNs(raw) });
    expect(fb._getCloudBaseline().lastCloudTs).toBe(Date.parse('2023-11-14T22:13:20.123Z'));
  });

  // Ruling F9: a ms-only (pre-1.0.5) baseline or a transit flagged baselineInvalid is Unknown in the
  // store's view; firebase.js only reads the kind.
  it.each([
    ['a ms-only baseline', { _fb_cloud_sync_ts: 1600000000000 }],
    ['a transit flagged baselineInvalid', {
      _fb_cloud_update_time: '2023-11-14T22:13:20.123456Z', _fb_cloud_sync_ts: Date.parse('2023-11-14T22:13:20.123Z'),
      lithium_sync_transit: { schema: 1, syncedCid: null, baselineInvalid: true },
    }],
  ])('%s loads as Unknown with no ms', async (_label, seed) => {
    globalThis.chrome = createMockChromeStorage(seed);
    installGlobalsStore();

    const fb = loadFirebaseModule();

    expect(await fb._loadCloudBaseline()).toEqual({ kind: 'unknown' });
    expect(fb._getCloudBaseline().lastCloudTs).toBe(0);
  });
});
