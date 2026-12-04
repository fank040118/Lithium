import { describe, it, expect, vi, afterEach } from 'vitest';
import { loadFirebaseModule } from './helpers/loadFirebaseModule.js';
import { createMockChromeStorage } from './helpers/mockChromeStorage.js';
import { installGlobalsStore } from './helpers/globalsStore.js';
import { authRecord } from './helpers/seedStoreRecords.js';

afterEach(() => {
  delete globalThis.chrome;
  delete globalThis.LithiumStore;
});

// Signs `fb` in via _loadAuth() against a fresh mock storage holding lithium_auth,
// without touching fetch/network — scheduleSyncToCloud only needs the
// in-memory auth state (_refreshToken/_emailVerified), never the network.
async function signIn(fb, { verified = true } = {}) {
  const storage = createMockChromeStorage({
    lithium_auth: authRecord({ refresh: 'seed-refresh-token', uid: 'test-uid', emailVerified: verified, email: 'user@example.com' }),
  });
  globalThis.chrome = storage;
  // The store's readAuth (stage 3a Task 2); a test may install its own double over it afterwards.
  if (!globalThis.LithiumStore) installGlobalsStore();
  await fb._loadAuth();
  return storage;
}

describe('scheduleSyncToCloud', () => {
  it('does not schedule a timer when not signed in', () => {
    vi.useFakeTimers();
    try {
      const fb = loadFirebaseModule();

      fb.scheduleSyncToCloud();

      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not schedule a timer when signed in but the email is not verified', async () => {
    vi.useFakeTimers();
    try {
      const fb = loadFirebaseModule();
      await signIn(fb, { verified: false });

      fb.scheduleSyncToCloud();

      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('schedules exactly one timer when signed in and verified, debouncing repeated calls', async () => {
    vi.useFakeTimers();
    try {
      const fb = loadFirebaseModule();
      await signIn(fb, { verified: true });

      fb.scheduleSyncToCloud();
      fb.scheduleSyncToCloud();
      fb.scheduleSyncToCloud();

      expect(vi.getTimerCount()).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('calls syncToCloud exactly once after the 2000ms debounce window elapses', async () => {
    vi.useFakeTimers();
    try {
      const fb = loadFirebaseModule();
      await signIn(fb, { verified: true });
      const syncToCloudMock = vi.fn().mockResolvedValue({ ok: true });
      globalThis.syncToCloud = syncToCloudMock;

      fb.scheduleSyncToCloud();
      await vi.advanceTimersByTimeAsync(2000);

      expect(syncToCloudMock).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('logs via console.error and does not throw when the scheduled syncToCloud rejects', async () => {
    vi.useFakeTimers();
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const fb = loadFirebaseModule();
      await signIn(fb, { verified: true });
      globalThis.syncToCloud = vi.fn().mockRejectedValue(new Error('boom'));

      fb.scheduleSyncToCloud();
      await vi.advanceTimersByTimeAsync(2000);

      expect(errorSpy).toHaveBeenCalledTimes(1);
      expect(errorSpy.mock.calls[0][0]).toContain('scheduled upload failed');
      expect(errorSpy.mock.calls[0][1]).toBeInstanceOf(Error);
    } finally {
      errorSpy.mockRestore();
      vi.useRealTimers();
    }
  });
});

// Stage 2 Task 13 (review I9): uploads are scheduled from the store's own data event, not by a call
// from app.js. The real-store cases are in test/firebase.cid-dirty.test.js.
describe('store events schedule uploads', () => {
  async function signedInWithStore(fb) {
    const storage = await signIn(fb, { verified: true });
    globalThis.items = [];
    globalThis.customEngines = [];
    globalThis.selectedEngineId = 'google';
    globalThis.clocks = [];
    globalThis.mainGridColumns = 4;
    const store = installGlobalsStore();
    await store.markSynced();
    await fb._loadCloudBaseline();
    return storage;
  }

  it('this page\'s edit that makes the state dirty schedules one upload', async () => {
    vi.useFakeTimers();
    try {
      const fb = loadFirebaseModule();
      await signedInWithStore(fb);
      globalThis.items = [{ id: 'e' }];

      fb._onStoreEvent({ type: 'data', source: 'self', kind: 'edit', cid: 'x' });

      expect(vi.getTimerCount()).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('a clean state schedules nothing', async () => {
    vi.useFakeTimers();
    try {
      const fb = loadFirebaseModule();
      await signedInWithStore(fb);

      fb._onStoreEvent({ type: 'data', source: 'self', kind: 'edit', cid: 'x' });
      fb._onStoreEvent({ type: 'data', source: 'other-page', cid: 'x' });
      fb._onStoreEvent({ type: 'data', source: 'self', kind: 'landing', cid: 'x' });

      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  // Stage 3b A4-3: whatever wrote the dirty data (another page, a landing, a refresh), one
  // debounced upload is scheduled.
  it('dirty data from another page, a landing or a refresh schedules one upload', async () => {
    vi.useFakeTimers();
    try {
      const fb = loadFirebaseModule();
      await signedInWithStore(fb);
      globalThis.items = [{ id: 'e' }];

      fb._onStoreEvent({ type: 'data', source: 'other-page', cid: 'x' });
      fb._onStoreEvent({ type: 'data', source: 'self', kind: 'landing', cid: 'x' });
      fb._onStoreEvent({ type: 'data', source: 'refresh', cid: 'x' });

      expect(vi.getTimerCount()).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not schedule when not signed in', async () => {
    vi.useFakeTimers();
    try {
      const fb = loadFirebaseModule();
      globalThis.chrome = createMockChromeStorage({});
      globalThis.items = [{ id: 'e' }];
      installGlobalsStore();

      fb._onStoreEvent({ type: 'data', source: 'self', kind: 'edit', cid: 'x' });

      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});
