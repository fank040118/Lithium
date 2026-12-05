import { describe, it, expect } from 'vitest';
import { assignSeed } from './firebaseRealStore.js';
import { syncRecord } from './seedStoreRecords.js';

// assignSeed writes the seed as given; keeping the signed-in baseline over a seeded lithium_sync
// without a baseline account is an explicit option (stage 4 Task 0, plan addendum B-6;
// store-s3b-minors.md item 5).
const SIGNED_IN_SYNC = Object.freeze(syncRecord({ baseUid: 'test-uid', baseline: { kind: 'known', raw: '2024-01-01T00:00:00.000000Z' } }));

describe('assignSeed', () => {
  it('writes a seeded lithium_sync with baseUid null as given', () => {
    const data = { lithium_sync: SIGNED_IN_SYNC };
    const seeded = syncRecord({ syncedCid: 'c1' });
    assignSeed(data, { lithium_sync: seeded });
    expect(data.lithium_sync).toEqual(seeded);
  });

  it('keepSignedInBaseline keeps the signed-in baseline and its account', () => {
    const data = { lithium_sync: SIGNED_IN_SYNC };
    assignSeed(data, { lithium_sync: syncRecord({ syncedCid: 'c1' }) }, { keepSignedInBaseline: true });
    expect(data.lithium_sync).toEqual(syncRecord({ syncedCid: 'c1', baseUid: 'test-uid', baseline: SIGNED_IN_SYNC.baseline }));
  });
});
