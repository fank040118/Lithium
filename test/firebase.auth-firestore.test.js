import { describe, it, expect, afterEach, vi } from 'vitest';
import { loadFirebaseModule } from './helpers/loadFirebaseModule.js';
import { createMockChromeStorage } from './helpers/mockChromeStorage.js';
import { createRoutedFetch, jsonResponse } from './helpers/mockFetch.js';
import { setupSignedInFirebase, firestoreGetRoute, firestorePatchRoute, tokenRoute, storedBaseUid } from './helpers/setupSignedInFirebase.js';
import { mountAuthDom } from './helpers/authDomFixture.js';
import { installGlobalsStore } from './helpers/globalsStore.js';
import { authRecord, syncRecord } from './helpers/seedStoreRecords.js';
import { installUiMocks } from './helpers/uiMocks.js';

// Stage 3a Task 2: auth lives in lithium_auth, read through the store (here the globals store
// double's readAuth / updateAuth). A mock storage holding that record, installed with the double.
function authStorage(auth = {}, extra = {}) {
  const storage = createMockChromeStorage({ lithium_auth: authRecord({ uid: 'user-1', ...auth }), ...extra });
  globalThis.chrome = storage;
  installGlobalsStore();
  return storage;
}

afterEach(() => {
  delete globalThis.chrome;
  delete globalThis.fetch;
  delete globalThis.items;
  delete globalThis.customEngines;
  delete globalThis.selectedEngineId;
  delete globalThis.clocks;
  delete globalThis.mainGridColumns;
  delete globalThis.applyWallpaper;
  delete globalThis.applyMainGridColumns;
  delete globalThis.render;
  delete globalThis.getSelectedEngine;
  delete globalThis.normalizeFolderChildItemSizes;
  delete globalThis.onSyncConflict;
  delete globalThis.LithiumStore;
  document.body.innerHTML = '';
});

function base64urlEncode(payload) {
  return btoa(JSON.stringify(payload))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
}

function makeJwt(payload) {
  return `header.${base64urlEncode(payload)}.sig`;
}

describe('_toFV', () => {
  it('serializes null and undefined as nullValue', () => {
    const fb = loadFirebaseModule();
    expect(fb._toFV(null)).toEqual({ nullValue: null });
    expect(fb._toFV(undefined)).toEqual({ nullValue: null });
  });

  it('serializes integers as string integerValue', () => {
    const fb = loadFirebaseModule();
    expect(fb._toFV(123)).toEqual({ integerValue: '123' });
    expect(fb._toFV(-7)).toEqual({ integerValue: '-7' });
    expect(fb._toFV(0)).toEqual({ integerValue: '0' });
  });

  it('serializes strings as stringValue', () => {
    const fb = loadFirebaseModule();
    expect(fb._toFV('hello')).toEqual({ stringValue: 'hello' });
    expect(fb._toFV('')).toEqual({ stringValue: '' });
  });

  it('serializes objects and arrays as JSON stringValue', () => {
    const fb = loadFirebaseModule();
    expect(fb._toFV({ a: 1 })).toEqual({ stringValue: JSON.stringify({ a: 1 }) });
    expect(fb._toFV([1, 2, 3])).toEqual({ stringValue: JSON.stringify([1, 2, 3]) });
  });
});

describe('_fromFV', () => {
  it('returns null for null/falsy input', () => {
    const fb = loadFirebaseModule();
    expect(fb._fromFV(null)).toBeNull();
    expect(fb._fromFV(undefined)).toBeNull();
    expect(fb._fromFV(false)).toBeNull();
  });

  it('returns null for nullValue fields', () => {
    const fb = loadFirebaseModule();
    expect(fb._fromFV({ nullValue: null })).toBeNull();
  });

  it('parses integerValue as an integer', () => {
    const fb = loadFirebaseModule();
    expect(fb._fromFV({ integerValue: '42' })).toBe(42);
    expect(fb._fromFV({ integerValue: '-7' })).toBe(-7);
  });

  it('deserializes JSON stringValue', () => {
    const fb = loadFirebaseModule();
    expect(fb._fromFV({ stringValue: JSON.stringify({ a: 1 }) })).toEqual({ a: 1 });
    expect(fb._fromFV({ stringValue: JSON.stringify([1, 2, 3]) })).toEqual([1, 2, 3]);
  });

  it('returns the raw string when stringValue is not valid JSON', () => {
    const fb = loadFirebaseModule();
    expect(fb._fromFV({ stringValue: 'plain text' })).toBe('plain text');
  });

  it('returns null for unknown field shapes', () => {
    const fb = loadFirebaseModule();
    expect(fb._fromFV({ booleanValue: true })).toBeNull();
    expect(fb._fromFV({})).toBeNull();
  });
});

describe('_parseEmailVerifiedFromToken', () => {
  it('returns true when the JWT payload claims email_verified=true', () => {
    const fb = loadFirebaseModule();
    const jwt = makeJwt({ email_verified: true });
    expect(fb._parseEmailVerifiedFromToken(jwt)).toBe(true);
  });

  it('returns false when the JWT payload claims email_verified=false', () => {
    const fb = loadFirebaseModule();
    const jwt = makeJwt({ email_verified: false });
    expect(fb._parseEmailVerifiedFromToken(jwt)).toBe(false);
  });

  it('returns false for an invalid JWT', () => {
    const fb = loadFirebaseModule();
    expect(fb._parseEmailVerifiedFromToken('not.a.jwt')).toBe(false);
    expect(fb._parseEmailVerifiedFromToken('')).toBe(false);
    expect(fb._parseEmailVerifiedFromToken('only-one-part')).toBe(false);
  });
});

describe('auth state readers', () => {
  it('report not signed in when storage is empty', async () => {
    const fb = loadFirebaseModule();
    globalThis.chrome = createMockChromeStorage({});
    await fb._loadAuth();

    expect(fb.fbIsSignedIn()).toBe(false);
    expect(fb.fbIsEmailVerified()).toBe(false);
    expect(fb.fbGetEmail()).toBeNull();
  });

  it('reflect seeded auth state after _loadAuth', async () => {
    const fb = loadFirebaseModule();
    authStorage({ uid: 'seed-uid', refresh: 'seed-refresh', email: 'seed@example.com' });
    await fb._loadAuth();

    expect(fb.fbIsSignedIn()).toBe(true);
    expect(fb.fbIsEmailVerified()).toBe(true);
    expect(fb.fbGetEmail()).toBe('seed@example.com');
  });
});

describe('_loadAuth', () => {
  it('reads the store\'s auth record into internal state', async () => {
    const fb = loadFirebaseModule();
    authStorage({ uid: 'user-uid', refresh: 'refresh-token', email: 'user@example.com' });

    await fb._loadAuth();

    expect(fb.fbIsSignedIn()).toBe(true);
    expect(fb.fbIsEmailVerified()).toBe(true);
    expect(fb.fbGetEmail()).toBe('user@example.com');
  });

  // Global Constraints (D20): past the migration nothing reads the legacy auth keys.
  it('ignores the legacy auth keys', async () => {
    const fb = loadFirebaseModule();
    globalThis.chrome = createMockChromeStorage({
      _fb_refresh: 'refresh-token', _fb_uid: 'user-uid', _fb_email_verified: true, _fb_email: 'user@example.com',
    });
    installGlobalsStore();

    await fb._loadAuth();

    expect(fb.fbIsSignedIn()).toBe(false);
  });

  it('a signed-out record or no store reads as signed out', async () => {
    const fb = loadFirebaseModule();
    authStorage({ signedOut: true });
    await fb._loadAuth();
    expect(fb.fbIsSignedIn()).toBe(false);

    delete globalThis.LithiumStore;
    globalThis.chrome = undefined;
    await expect(fb._loadAuth()).resolves.toBeUndefined();
    expect(fb.fbIsSignedIn()).toBe(false);
    expect(fb.fbGetEmail()).toBeNull();
  });

  it('writes nothing to storage', async () => {
    const fb = loadFirebaseModule();
    const storage = authStorage({ uid: 'account-a' });
    const setSpy = vi.spyOn(storage.storage.local, 'set');

    await fb._loadAuth();

    expect(setSpy).not.toHaveBeenCalled();
    expect(storage._data).not.toHaveProperty('_fb_sync_baseline_uid');
  });

  it('the baseline account comes from the store\'s sync view, not from _loadAuth', async () => {
    const fb = loadFirebaseModule();
    const storage = authStorage({ uid: 'account-a' }, { lithium_sync: syncRecord({ baseUid: 'account-x' }) });

    await fb._loadAuth();
    expect(fb._needsSwitchPull()).toBe(false);
    await fb._loadCloudBaseline();

    expect(storedBaseUid(storage)).toBe('account-x');
    expect(fb._needsSwitchPull()).toBe(true);
  });
});

describe('_clearAuth', () => {
  // Stage 3a Task 2 (A2-8): one updateAuth writes the signed-out record with the Unknown baseline
  // (CAS on the session), then the legacy keys are removed; firebase.js touches no storage.
  it('signs out through updateAuth with a CAS on the session and marks the stored baseline Unknown', async () => {
    const fb = loadFirebaseModule();
    const mock = authStorage({ uid: 'user-uid', sessionId: 's1' }, {
      _fb_refresh: 'refresh-token',
      _fb_cloud_sync_ts: 123456789,
      _fb_cloud_update_time: '1970-01-02T10:17:36.789Z',
    });

    await fb._loadAuth();
    expect(fb.fbIsSignedIn()).toBe(true);

    await expect(fb._clearAuth()).resolves.toBe(true);

    expect(fb.fbIsSignedIn()).toBe(false);
    expect(fb.fbIsEmailVerified()).toBe(false);
    expect(fb.fbGetEmail()).toBeNull();
    expect(globalThis.LithiumStore.calls.updateAuth).toEqual([
      { next: { signedOut: true }, expectSessionId: 's1', newSession: true },
    ]);
    expect(mock._data.lithium_auth).toMatchObject({ signedOut: true });
    expect(mock._data.lithium_auth.sessionId).not.toBe('s1');
    expect(mock._data).not.toHaveProperty('_fb_refresh');
    expect(mock._data.lithium_sync).toMatchObject({ baseline: { kind: 'unknown' } });
    expect((await globalThis.LithiumStore.readSyncView()).view.baseline).toEqual({ kind: 'unknown' });
  });

  it('without a store nothing is written and the page reads as signed out', async () => {
    const fb = loadFirebaseModule();
    globalThis.chrome = undefined;

    await fb._clearAuth();

    expect(fb.fbIsSignedIn()).toBe(false);
    expect(fb.fbIsEmailVerified()).toBe(false);
    expect(fb.fbGetEmail()).toBeNull();
  });
});

describe('sign-out verify-email cleanup', () => {
  it('clears the pending verify email on sign-out and does not revive it on langchange', async () => {
    globalThis.t = vi.fn((key) => key);
    try {
      const fb = loadFirebaseModule();
      mountAuthDom();
      authStorage({ uid: 'user-uid', refresh: 'seed-refresh-token', emailVerified: false, email: 'a@b.com' });
      globalThis.fetch = createRoutedFetch([
        tokenRoute(),
        {
          match: (url) => url.includes('accounts:lookup'),
          respond: async () => jsonResponse(200, { users: [{ emailVerified: false }] }),
        },
      ]);

      // fbInit registers the lithium:langchange listener; the startup path for
      // an unverified account lands on the verify pane (no network pull).
      await fb.fbInit();
      fb._updateVerifyEmailDisplay('a@b.com');
      expect(document.getElementById('verify-email-target').textContent).toBe('a@b.com');

      await fb.fbSignOut();

      // The address belonged to the session that just ended.
      expect(document.getElementById('verify-email-target').textContent).toBe('');

      window.dispatchEvent(new Event('lithium:langchange'));

      expect(document.getElementById('verify-email-target').textContent).toBe('');
    } finally {
      delete globalThis.t;
    }
  });
});

describe('_getToken', () => {
  it('returns a cached idToken without making a second fetch when still valid', async () => {
    const fb = loadFirebaseModule();
    const storage = authStorage({ refresh: 'seed-refresh' });
    globalThis.chrome = storage;
    let calls = 0;
    globalThis.fetch = createRoutedFetch([{
      match: (url) => url.includes('securetoken.googleapis.com'),
      respond: async () => {
        calls++;
        return jsonResponse(200, {
          id_token: 'cached-token',
          expires_in: '3600',
          refresh_token: 'new-refresh',
          user_id: 'uid-1',
        });
      },
    }]);

    await fb._loadAuth();
    const first = await fb._getToken();
    expect(first).toBe('cached-token');
    expect(calls).toBe(1);

    const second = await fb._getToken();
    expect(second).toBe('cached-token');
    expect(calls).toBe(1);
  });

  it('returns null and does not fetch when no refresh token is loaded', async () => {
    const fb = loadFirebaseModule();
    const storage = createMockChromeStorage({});
    globalThis.chrome = storage;
    installGlobalsStore();
    let calls = 0;
    globalThis.fetch = createRoutedFetch([{
      match: (url) => url.includes('securetoken.googleapis.com'),
      respond: async () => {
        calls++;
        return jsonResponse(200, {
          id_token: 'should-not-reach',
          expires_in: '3600',
          refresh_token: 'refresh',
          user_id: 'uid-2',
        });
      },
    }]);

    await fb._loadAuth();
    const result = await fb._getToken();
    expect(result).toBeNull();
    expect(calls).toBe(0);
  });

  it('shares a single in-flight refresh between concurrent callers and caches the result', async () => {
    const fb = loadFirebaseModule();
    const storage = authStorage({ refresh: 'seed-refresh' });
    globalThis.chrome = storage;
    let calls = 0;
    let releaseToken;
    const tokenGate = new Promise((resolve) => { releaseToken = resolve; });
    globalThis.fetch = createRoutedFetch([{
      match: (url) => url.includes('securetoken.googleapis.com'),
      respond: async () => {
        calls++;
        await tokenGate;
        return jsonResponse(200, {
          id_token: 'shared-id-token',
          expires_in: '3600',
          refresh_token: 'shared-refresh',
          user_id: 'user-1',
        });
      },
    }]);

    await fb._loadAuth();

    // Both calls start while the refresh is still gated: they must join the
    // same in-flight request instead of each firing their own.
    const first = fb._getToken();
    const second = fb._getToken();
    expect(calls).toBe(1);

    releaseToken();
    const [a, b] = await Promise.all([first, second]);
    expect(a).toBe('shared-id-token');
    expect(b).toBe('shared-id-token');
    expect(calls).toBe(1);

    // The refresh updated the cache, so the next call needs no request.
    expect(await fb._getToken()).toBe('shared-id-token');
    expect(calls).toBe(1);
  });

  it('refreshes the token, updates internal state and persists the new refresh token', async () => {
    const fb = loadFirebaseModule();
    const storage = authStorage({ refresh: 'seed-refresh' });
    globalThis.chrome = storage;
    globalThis.fetch = createRoutedFetch([{
      match: (url) => url.includes('securetoken.googleapis.com'),
      respond: async () => jsonResponse(200, {
        id_token: 'fresh-id-token',
        expires_in: '3600',
        refresh_token: 'refreshed-refresh-token',
        user_id: 'user-1',
      }),
    }]);

    await fb._loadAuth();
    const result = await fb._getToken();
    expect(result).toBe('fresh-id-token');
    // A rotated refresh token is stored in the same session (A2-4).
    expect(storage._data.lithium_auth).toMatchObject({ refresh: 'refreshed-refresh-token', sessionId: 'seed-session', seq: 2 });
  });

  it('throws a network CloudSyncError when fetch throws', async () => {
    const fb = loadFirebaseModule();
    const storage = authStorage({ refresh: 'seed-refresh' });
    globalThis.chrome = storage;
    globalThis.fetch = async () => { throw new Error('net down'); };

    await fb._loadAuth();
    await expect(fb._getToken()).rejects.toMatchObject({ code: 'network' });
    expect(fb.fbIsSignedIn()).toBe(true);
  });

  it('fires a fresh refresh on the next call after a failed attempt', async () => {
    const fb = loadFirebaseModule();
    const storage = authStorage({ refresh: 'seed-refresh' });
    globalThis.chrome = storage;
    let calls = 0;
    globalThis.fetch = createRoutedFetch([{
      match: (url) => url.includes('securetoken.googleapis.com'),
      respond: async () => {
        calls++;
        if (calls === 1) return jsonResponse(503, { error: { message: 'server down' } });
        return jsonResponse(200, {
          id_token: 'recovered-token',
          expires_in: '3600',
          refresh_token: 'recovered-refresh',
          user_id: 'user-1',
        });
      },
    }]);

    await fb._loadAuth();
    await expect(fb._getToken()).rejects.toMatchObject({ code: 'network' });

    // The rejected refresh must clear the in-flight slot: the next call has to
    // issue a fresh request instead of reusing the settled promise.
    const token = await fb._getToken();
    expect(token).toBe('recovered-token');
    expect(calls).toBe(2);
  });

  it.each([
    ['INVALID_GRANT'],
    ['USER_DISABLED'],
    ['TOKEN_EXPIRED'],
  ])('throws an auth CloudSyncError and clears auth on fatal 400 (%s)', async (message) => {
    const fb = loadFirebaseModule();
    const storage = authStorage({ refresh: 'seed-refresh' });
    globalThis.chrome = storage;
    globalThis.fetch = createRoutedFetch([{
      match: (url) => url.includes('securetoken.googleapis.com'),
      respond: async () => jsonResponse(400, { error: { message } }),
    }]);

    await fb._loadAuth();
    expect(fb.fbIsSignedIn()).toBe(true);
    await expect(fb._getToken()).rejects.toMatchObject({ code: 'auth', status: 400 });
    expect(fb.fbIsSignedIn()).toBe(false);
  });

  // A2-5 (todos/refresh-token-fatal-codes.md): the code leading the message, matched exactly.
  it.each([
    ['revoked refresh token signs out', 'INVALID_REFRESH_TOKEN', false],
    ['USER_NOT_FOUND signs out', 'USER_NOT_FOUND', false],
    ['a code with a detail suffix signs out', 'TOKEN_EXPIRED : The user\'s credential is no longer valid.', false],
    ['INVALID_GRANT_TYPE does not sign out', 'INVALID_GRANT_TYPE', true],
    ['MISSING_REFRESH_TOKEN does not sign out', 'MISSING_REFRESH_TOKEN', true],
  ])('%s', async (_, message, staysSignedIn) => {
    const fb = loadFirebaseModule();
    const storage = authStorage({ refresh: 'seed-refresh', sessionId: 's1' });
    globalThis.fetch = createRoutedFetch([{
      match: (url) => url.includes('securetoken.googleapis.com'),
      respond: async () => jsonResponse(400, { error: { message } }),
    }]);

    await fb._loadAuth();
    await expect(fb._getToken()).rejects.toMatchObject({ code: 'auth', status: 400 });
    expect(fb.fbIsSignedIn()).toBe(staysSignedIn);
    if (staysSignedIn) {
      expect(storage._data.lithium_auth).toMatchObject({ sessionId: 's1', uid: 'user-1' });
    } else {
      expect(storage._data.lithium_auth).toMatchObject({ signedOut: true });
      expect(globalThis.LithiumStore.calls.updateAuth).toEqual([{ next: { signedOut: true }, expectSessionId: 's1', newSession: true }]);
    }
  });

  it('throws an auth CloudSyncError and clears auth on 401', async () => {
    const fb = loadFirebaseModule();
    const storage = authStorage({ refresh: 'seed-refresh' });
    globalThis.chrome = storage;
    globalThis.fetch = createRoutedFetch([{
      match: (url) => url.includes('securetoken.googleapis.com'),
      respond: async () => jsonResponse(401, { error: { message: 'TOKEN_INVALID' } }),
    }]);

    await fb._loadAuth();
    expect(fb.fbIsSignedIn()).toBe(true);
    await expect(fb._getToken()).rejects.toMatchObject({ code: 'auth', status: 401 });
    expect(fb.fbIsSignedIn()).toBe(false);
  });

  it('throws an auth CloudSyncError and clears auth on 403', async () => {
    const fb = loadFirebaseModule();
    const storage = authStorage({ refresh: 'seed-refresh' });
    globalThis.chrome = storage;
    globalThis.fetch = createRoutedFetch([{
      match: (url) => url.includes('securetoken.googleapis.com'),
      respond: async () => jsonResponse(403, { error: { message: 'FORBIDDEN' } }),
    }]);

    await fb._loadAuth();
    expect(fb.fbIsSignedIn()).toBe(true);
    await expect(fb._getToken()).rejects.toMatchObject({ code: 'auth', status: 403 });
    expect(fb.fbIsSignedIn()).toBe(false);
  });

  it('throws a quota CloudSyncError on 429 without clearing auth', async () => {
    const fb = loadFirebaseModule();
    const storage = authStorage({ refresh: 'seed-refresh' });
    globalThis.chrome = storage;
    globalThis.fetch = createRoutedFetch([{
      match: (url) => url.includes('securetoken.googleapis.com'),
      respond: async () => jsonResponse(429, { error: { message: 'rate limited' } }),
    }]);

    await fb._loadAuth();
    expect(fb.fbIsSignedIn()).toBe(true);
    await expect(fb._getToken()).rejects.toMatchObject({ code: 'quota', status: 429 });
    expect(fb.fbIsSignedIn()).toBe(true);
  });

  it('throws a network CloudSyncError on 5xx without clearing auth', async () => {
    const fb = loadFirebaseModule();
    const storage = authStorage({ refresh: 'seed-refresh' });
    globalThis.chrome = storage;
    globalThis.fetch = createRoutedFetch([{
      match: (url) => url.includes('securetoken.googleapis.com'),
      respond: async () => jsonResponse(503, { error: { message: 'server down' } }),
    }]);

    await fb._loadAuth();
    expect(fb.fbIsSignedIn()).toBe(true);
    await expect(fb._getToken()).rejects.toMatchObject({ code: 'network', status: 503 });
    expect(fb.fbIsSignedIn()).toBe(true);
  });

  it('throws an auth CloudSyncError on other non-ok responses without clearing auth', async () => {
    const fb = loadFirebaseModule();
    const storage = authStorage({ refresh: 'seed-refresh' });
    globalThis.chrome = storage;
    globalThis.fetch = createRoutedFetch([{
      match: (url) => url.includes('securetoken.googleapis.com'),
      respond: async () => jsonResponse(404, { error: { message: 'not found' } }),
    }]);

    await fb._loadAuth();
    expect(fb.fbIsSignedIn()).toBe(true);
    await expect(fb._getToken()).rejects.toMatchObject({ code: 'auth', status: 404 });
    expect(fb.fbIsSignedIn()).toBe(true);
  });

  it('discards a refresh response that lands after sign-out instead of reviving the session', async () => {
    const fb = loadFirebaseModule();
    const storage = authStorage({ refresh: 'seed-refresh' });
    globalThis.chrome = storage;
    let releaseToken;
    const tokenGate = new Promise((resolve) => { releaseToken = resolve; });
    globalThis.fetch = createRoutedFetch([{
      match: (url) => url.includes('securetoken.googleapis.com'),
      respond: async () => {
        await tokenGate;
        return jsonResponse(200, {
          id_token: 'revived-token',
          expires_in: '3600',
          refresh_token: 'revived-refresh',
          user_id: 'user-1',
        });
      },
    }]);

    await fb._loadAuth();
    const tokenPromise = fb._getToken();   // 刷新请求挂起在网关上

    await fb.fbSignOut();                  // 登出后刷新响应才落地
    releaseToken();
    const token = await tokenPromise;

    expect(token).toBeNull();
    expect(fb.fbIsSignedIn()).toBe(false);
    expect(storage._data.lithium_auth).toMatchObject({ signedOut: true });
  });
});

describe('_parseFirestoreError', () => {
  it('returns firestore and keeps the session on status 401 when the token can still be refreshed', async () => {
    const fb = loadFirebaseModule();
    await setupSignedInFirebase(fb);
    expect(fb.fbIsSignedIn()).toBe(true);

    const body = { error: { message: 'UNAUTHENTICATED' } };

    const result = await fb._parseFirestoreError(jsonResponse(401, body), body);

    expect(result).toEqual({ code: 'firestore', status: 401 });
    expect(fb.fbIsSignedIn()).toBe(true);
  });

  it('returns firestore and keeps the session on status 403 when the token can still be refreshed', async () => {
    const fb = loadFirebaseModule();
    await setupSignedInFirebase(fb);
    expect(fb.fbIsSignedIn()).toBe(true);

    const body = { error: { status: 'PERMISSION_DENIED' } };

    const result = await fb._parseFirestoreError(jsonResponse(403, body), body);

    expect(result).toEqual({ code: 'firestore', status: 403 });
    expect(fb.fbIsSignedIn()).toBe(true);
  });

  it('returns firestore and keeps the session when errStatus is UNAUTHENTICATED and the token can still be refreshed', async () => {
    const fb = loadFirebaseModule();
    await setupSignedInFirebase(fb);
    expect(fb.fbIsSignedIn()).toBe(true);

    const body = { error: { status: 'UNAUTHENTICATED', message: 'nope' } };

    const result = await fb._parseFirestoreError(jsonResponse(200, body), body);

    expect(result).toEqual({ code: 'firestore', status: 200 });
    expect(fb.fbIsSignedIn()).toBe(true);
  });

  it('returns firestore and keeps the session when message contains PERMISSION_DENIED and the token can still be refreshed', async () => {
    const fb = loadFirebaseModule();
    await setupSignedInFirebase(fb);
    expect(fb.fbIsSignedIn()).toBe(true);

    const body = { error: { message: '... PERMISSION_DENIED ...' } };

    const result = await fb._parseFirestoreError(jsonResponse(400, body), body);

    expect(result).toEqual({ code: 'firestore', status: 400 });
    expect(fb.fbIsSignedIn()).toBe(true);
  });

  it('returns auth and clears auth when the token refresh itself is rejected', async () => {
    const fb = loadFirebaseModule();
    await setupSignedInFirebase(fb, {
      extraRoutes: [{
        match: (url) => url.includes('securetoken.googleapis.com'),
        respond: async () => jsonResponse(400, { error: { message: 'INVALID_GRANT' } }),
      }],
    });
    expect(fb.fbIsSignedIn()).toBe(true);

    const body = { error: { status: 'PERMISSION_DENIED' } };

    const result = await fb._parseFirestoreError(jsonResponse(403, body), body);

    expect(result).toEqual({ code: 'auth', status: 403 });
    expect(fb.fbIsSignedIn()).toBe(false);
  });

  it('returns auth and clears auth when no refresh token is left to revive the session', async () => {
    const fb = loadFirebaseModule();
    const { storage } = await setupSignedInFirebase(fb);
    storage._data.lithium_auth = authRecord({ signedOut: true });
    await fb._loadAuth();
    expect(fb.fbIsSignedIn()).toBe(false);

    const body = { error: { status: 'PERMISSION_DENIED' } };

    const result = await fb._parseFirestoreError(jsonResponse(403, body), body);

    expect(result).toEqual({ code: 'auth', status: 403 });
    expect(fb.fbIsSignedIn()).toBe(false);
  });

  it('does not clear a session that replaced the old one while the token refresh was in flight', async () => {
    const fb = loadFirebaseModule();
    let releaseRefresh;
    const refreshGate = new Promise((resolve) => { releaseRefresh = resolve; });
    let markRefreshStarted;
    const refreshStarted = new Promise((resolve) => { markRefreshStarted = resolve; });

    await setupSignedInFirebase(fb, {
      extraRoutes: [
        {
          match: (url) => url.includes('securetoken.googleapis.com'),
          respond: async () => {
            markRefreshStarted();
            await refreshGate;
            // Old refresh token rejected: the losing refresh must return null
            // without touching auth state.
            return jsonResponse(400, { error: { message: 'INVALID_GRANT' } });
          },
        },
        {
          match: (url) => url.includes('accounts:signInWithPassword'),
          respond: async () => jsonResponse(200, {
            idToken: 'new.id.token', expiresIn: '3600',
            refreshToken: 'new-refresh-token', localId: 'new-uid',
          }),
        },
      ],
    });

    const body = { error: { status: 'PERMISSION_DENIED' } };

    const parsePromise = fb._parseFirestoreError(jsonResponse(403, body), body);
    await refreshStarted;                                  // the refresh captured the old epoch
    await fb.fbSignOut();                                  // old session ends
    await fb.fbSignIn('new@example.com', 'password123');   // new session takes over
    releaseRefresh();

    const result = await parsePromise;

    expect(result).toEqual({ code: 'auth', status: 403 });
    // The falsy token result came from the identity race, not from a missing
    // refresh token: the freshly established session must survive.
    expect(fb.fbIsSignedIn()).toBe(true);
    expect(fb.fbGetEmail()).toBe('new@example.com');
  });

  it('returns quota and keeps auth on status 429', async () => {
    const fb = loadFirebaseModule();
    await setupSignedInFirebase(fb);
    expect(fb.fbIsSignedIn()).toBe(true);

    const body = { error: { message: 'rate limited' } };

    const result = await fb._parseFirestoreError(jsonResponse(429, body), body);

    expect(result).toEqual({ code: 'quota', status: 429 });
    expect(fb.fbIsSignedIn()).toBe(true);
  });

  it('returns quota and keeps auth when errStatus is RESOURCE_EXHAUSTED', async () => {
    const fb = loadFirebaseModule();
    await setupSignedInFirebase(fb);
    expect(fb.fbIsSignedIn()).toBe(true);

    const body = { error: { status: 'RESOURCE_EXHAUSTED' } };

    const result = await fb._parseFirestoreError(jsonResponse(400, body), body);

    expect(result).toEqual({ code: 'quota', status: 400 });
    expect(fb.fbIsSignedIn()).toBe(true);
  });

  it('returns quota and keeps auth when message contains QUOTA_EXCEEDED', async () => {
    const fb = loadFirebaseModule();
    await setupSignedInFirebase(fb);
    expect(fb.fbIsSignedIn()).toBe(true);

    const body = { error: { message: 'QUOTA_EXCEEDED' } };

    const result = await fb._parseFirestoreError(jsonResponse(400, body), body);

    expect(result).toEqual({ code: 'quota', status: 400 });
    expect(fb.fbIsSignedIn()).toBe(true);
  });

  it('returns firestore and keeps auth on other error statuses', async () => {
    const fb = loadFirebaseModule();
    await setupSignedInFirebase(fb);
    expect(fb.fbIsSignedIn()).toBe(true);

    const body = {};

    const result = await fb._parseFirestoreError(jsonResponse(500, body), body);

    expect(result).toEqual({ code: 'firestore', status: 500 });
    expect(fb.fbIsSignedIn()).toBe(true);
  });
});

describe('_fsGet', () => {
  it('returns null when the document does not exist (404)', async () => {
    const fb = loadFirebaseModule();
    await setupSignedInFirebase(fb, {
      extraRoutes: [firestoreGetRoute(async () => jsonResponse(404, {}))],
    });

    const result = await fb._fsGet();

    expect(result).toBeNull();
  });

  it('returns the document json on 200', async () => {
    const fb = loadFirebaseModule();
    const doc = { fields: { x: { stringValue: 'y' } } };
    await setupSignedInFirebase(fb, {
      extraRoutes: [firestoreGetRoute(async () => jsonResponse(200, doc))],
    });

    const result = await fb._fsGet();

    expect(result).toEqual(doc);
  });

  it('throws a firestore CloudSyncError and keeps auth on 401 when the token can still be refreshed', async () => {
    const fb = loadFirebaseModule();
    await setupSignedInFirebase(fb, {
      extraRoutes: [firestoreGetRoute(async () => jsonResponse(401, { error: { message: 'UNAUTHENTICATED' } }))],
    });
    expect(fb.fbIsSignedIn()).toBe(true);

    await expect(fb._fsGet()).rejects.toMatchObject({ code: 'firestore', status: 401 });
    expect(fb.fbIsSignedIn()).toBe(true);
  });

  it('throws a firestore CloudSyncError and keeps auth on 403 when the token can still be refreshed', async () => {
    const fb = loadFirebaseModule();
    await setupSignedInFirebase(fb, {
      extraRoutes: [firestoreGetRoute(async () => jsonResponse(403, { error: { message: 'PERMISSION_DENIED' } }))],
    });
    expect(fb.fbIsSignedIn()).toBe(true);

    await expect(fb._fsGet()).rejects.toMatchObject({ code: 'firestore', status: 403 });
    expect(fb.fbIsSignedIn()).toBe(true);
  });

  it('throws a network CloudSyncError when fetch throws', async () => {
    const fb = loadFirebaseModule();
    await setupSignedInFirebase(fb, {
      extraRoutes: [firestoreGetRoute(async () => { throw new Error('net'); })],
    });
    expect(fb.fbIsSignedIn()).toBe(true);

    await expect(fb._fsGet()).rejects.toMatchObject({ code: 'network' });
    expect(fb.fbIsSignedIn()).toBe(true);
  });

  it('throws not-signed-in and does not fetch when no token', async () => {
    const fb = loadFirebaseModule();
    globalThis.chrome = createMockChromeStorage({});
    let fetchCalls = 0;
    globalThis.fetch = async () => {
      fetchCalls++;
      throw new Error('should not be called');
    };

    await fb._loadAuth();
    expect(fb.fbIsSignedIn()).toBe(false);
    await expect(fb._fsGet()).rejects.toMatchObject({ code: 'not-signed-in' });
    expect(fetchCalls).toBe(0);
  });
});

// _fsSet sends one prepared PATCH: the caller passes the url (with its
// precondition), the token and the body (see _pushCore's I4 block).
function fsSetArgs(fb, body = '{"fields":{}}') {
  return {
    url: fb._docUrl() + fb._preconditionQuery({ updateTime: '2023-12-31T00:00:00.000000Z' }),
    token: 'id-token',
    body,
  };
}

describe('_fsSet', () => {
  it('returns updateTime on 200 with updateTime', async () => {
    const fb = loadFirebaseModule();
    await setupSignedInFirebase(fb, {
      extraRoutes: [firestorePatchRoute(async () =>
        jsonResponse(200, { updateTime: '2024-01-01T00:00:00.000000000Z' })
      )],
    });

    const result = await fb._fsSet(fsSetArgs(fb));

    expect(result).toBe('2024-01-01T00:00:00.000000000Z');
  });

  it('returns null when response body has no updateTime', async () => {
    const fb = loadFirebaseModule();
    await setupSignedInFirebase(fb, {
      extraRoutes: [firestorePatchRoute(async () => jsonResponse(200, {}))],
    });

    const result = await fb._fsSet(fsSetArgs(fb));

    expect(result).toBeNull();
  });

  it('returns null when response body cannot be parsed', async () => {
    const fb = loadFirebaseModule();
    await setupSignedInFirebase(fb, {
      extraRoutes: [firestorePatchRoute(async () => ({
        ok: true,
        status: 200,
        json: async () => { throw new Error('no body'); },
      }))],
    });

    const result = await fb._fsSet(fsSetArgs(fb));

    expect(result).toBeNull();
  });

  it('throws a firestore CloudSyncError and keeps auth on 401 when the token can still be refreshed', async () => {
    const fb = loadFirebaseModule();
    await setupSignedInFirebase(fb, {
      extraRoutes: [firestorePatchRoute(async () =>
        jsonResponse(401, { error: { message: 'UNAUTHENTICATED' } })
      )],
    });
    expect(fb.fbIsSignedIn()).toBe(true);

    await expect(fb._fsSet(fsSetArgs(fb))).rejects.toMatchObject({ code: 'firestore', status: 401 });
    expect(fb.fbIsSignedIn()).toBe(true);
  });

  it('throws a network CloudSyncError when fetch throws', async () => {
    const fb = loadFirebaseModule();
    await setupSignedInFirebase(fb, {
      extraRoutes: [firestorePatchRoute(async () => { throw new Error('net'); })],
    });
    expect(fb.fbIsSignedIn()).toBe(true);

    await expect(fb._fsSet(fsSetArgs(fb))).rejects.toMatchObject({ code: 'network' });
    expect(fb.fbIsSignedIn()).toBe(true);
  });

  it('throws not-signed-in and does not fetch when no token', async () => {
    const fb = loadFirebaseModule();
    globalThis.chrome = createMockChromeStorage({});
    let fetchCalls = 0;
    globalThis.fetch = async () => {
      fetchCalls++;
      throw new Error('should not be called');
    };

    await fb._loadAuth();
    expect(fb.fbIsSignedIn()).toBe(false);
    // Signed out: _getToken has no token to give, and _fsSet refuses it.
    const token = await fb._getToken();
    expect(token).toBeNull();
    await expect(fb._fsSet({ ...fsSetArgs(fb), token })).rejects.toMatchObject({ code: 'not-signed-in' });
    expect(fetchCalls).toBe(0);
  });

  it('a signed-out upload rejects not-signed-in without fetching', async () => {
    const fb = loadFirebaseModule();
    globalThis.chrome = createMockChromeStorage({});
    // The §8 re-read goes through the store's sync view (stage 2 Task 14).
    installGlobalsStore();
    let fetchCalls = 0;
    globalThis.fetch = async () => {
      fetchCalls++;
      throw new Error('should not be called');
    };
    await fb._loadAuth();

    // _pushCore itself (no queue): no token → not-signed-in, no request.
    const ctx = {
      epoch: 0, alive: () => true, budget: { baselineGet: 1, recoveryGet: 1, patch: 2 },
      notifyConflict: false, storageRead: null,
    };
    await expect(fb._pushCore(ctx, { precondition: { exists: false } }))
      .rejects.toMatchObject({ code: 'not-signed-in' });

    // Queued, the dequeue guard stops it first: the empty store has no auth
    // key, which spec §7.3 step 3 reports before the sign-in state.
    const run = fb._enqueueSync({
      kind: 'upload',
      auto: false,
      run: (c) => fb._pushCore(c, { precondition: { exists: false } }),
    });
    await expect(run).resolves.toEqual({ uploaded: false, reason: 'baseline-cleared' });
    expect(fetchCalls).toBe(0);
  });

  it('sends the body verbatim, with every upload field encoded by _toFV', async () => {
    const fb = loadFirebaseModule();
    let capturedBody;
    await setupSignedInFirebase(fb, {
      extraRoutes: [firestorePatchRoute(async (url, options) => {
        capturedBody = options.body;
        return jsonResponse(200, { updateTime: '2024-02-02T00:00:00.000000000Z' });
      })],
    });
    const snap = {
      items: [{ id: 'a' }],
      engines: [{ id: 'e' }],
      selected_engine: 'google',
      clocks: [],
      grid_columns: 5,
    };
    const body = fb._buildUploadBody(snap, 123);

    await fb._fsSet(fsSetArgs(fb, body));

    expect(capturedBody).toBe(body);
    expect(JSON.parse(capturedBody).fields).toEqual({
      items: fb._toFV(JSON.stringify(snap.items)),
      engines: fb._toFV(JSON.stringify(snap.engines)),
      selected_engine: fb._toFV('google'),
      clocks: fb._toFV(JSON.stringify(snap.clocks)),
      grid_columns: fb._toFV(5),
      updated_at: fb._toFV(123),
      // Stage 3b Task 5 (D25, §8.4): an integer, so the rules' `is int` check passes (appendix A).
      format_version: { integerValue: '1' },
    });
  });
});

describe('fbSignIn', () => {
  it('sets auth state and persists it on successful sign in', async () => {
    const fb = loadFirebaseModule();
    const storage = createMockChromeStorage({});
    globalThis.chrome = storage;
    installGlobalsStore();
    globalThis.fetch = createRoutedFetch([{
      match: (url) => url.includes('identitytoolkit.googleapis.com') && url.includes('signInWithPassword'),
      respond: async () => jsonResponse(200, {
        idToken: makeJwt({ email_verified: true }),
        expiresIn: '3600',
        refreshToken: 'rt-123',
        localId: 'uid-1',
      }),
    }]);

    await fb.fbSignIn('user@example.com', 'pw');

    expect(fb.fbIsSignedIn()).toBe(true);
    expect(fb.fbGetEmail()).toBe('user@example.com');
    expect(fb.fbIsEmailVerified()).toBe(true);
    // Stage 3a Task 2: a new session in lithium_auth, CAS on "no session" (A2-3).
    expect(globalThis.LithiumStore.calls.updateAuth).toEqual([{
      next: { uid: 'uid-1', refresh: 'rt-123', email: 'user@example.com', emailVerified: true },
      expectSessionId: null, newSession: true,
    }]);
    expect(storage._data.lithium_auth).toMatchObject({ uid: 'uid-1', refresh: 'rt-123', email: 'user@example.com', emailVerified: true });
    expect(storage._data).not.toHaveProperty('_fb_refresh');
  });

  // A2-3: a sign-in whose auth write is refused keeps the session the page had and says why.
  it.each([
    ['session-changed', 'session-changed'],
    ['read-only', 'storage-read-only'],
    ['write-failed', 'SIGN_IN_NOT_SAVED'],
    ['lock-timeout', 'SIGN_IN_NOT_SAVED'],
  ])('a sign-in whose auth write ends %s is not adopted', async (status, message) => {
    const fb = loadFirebaseModule();
    globalThis.chrome = createMockChromeStorage({ lithium_auth: authRecord({ signedOut: true, sessionId: 's0' }) });
    const store = installGlobalsStore();
    store.nextAuthResults = [{ status }, { status }, { status }];
    globalThis.fetch = createRoutedFetch([{
      match: (url) => url.includes('signInWithPassword'),
      respond: async () => jsonResponse(200, { idToken: makeJwt({ email_verified: true }), expiresIn: '3600', refreshToken: 'rt-123', localId: 'uid-1' }),
    }]);
    await fb._loadAuth();

    await expect(fb.fbSignIn('user@example.com', 'pw')).rejects.toThrow(message);

    expect(fb.fbIsSignedIn()).toBe(false);
    expect(globalThis.chrome._data.lithium_auth).toMatchObject({ signedOut: true, sessionId: 's0' });
    // lock-timeout is redone COMMIT_REDO_MAX (2) more times; the others are final.
    expect(store.calls.updateAuth).toHaveLength(status === 'lock-timeout' ? 3 : 1);
  });

  // The login form: a sign-in the store refused for a lock reason says so on the error line,
  // not the generic "not saved" (s3a m6); a sign-in that ends following another page's session
  // closes the overlay it was typed into, unless the followed account still has to verify (m7).
  describe('the login form after a refused sign-in write', () => {
    async function openLoginForm(initialAuth) {
      const fb = loadFirebaseModule();
      const storage = createMockChromeStorage({ lithium_auth: initialAuth });
      globalThis.chrome = storage;
      const store = installGlobalsStore();
      globalThis.fetch = createRoutedFetch([{
        match: (url) => url.includes('signInWithPassword'),
        respond: async () => jsonResponse(200, { idToken: makeJwt({ email_verified: true }), expiresIn: '3600', refreshToken: 'rt-123', localId: 'uid-1' }),
      }]);
      const ui = installUiMocks();
      mountAuthDom();
      document.getElementById('login-overlay').classList.remove('hidden');
      document.getElementById('login-email').value = 'user@example.com';
      document.getElementById('login-password').value = 'pw';
      await fb._loadAuth();
      return { fb, store, ui, storage };
    }

    // This page loaded signed out; another page then signed an account in.
    async function followOtherPageSignIn({ emailVerified }) {
      const opened = await openLoginForm(authRecord({ signedOut: true, sessionId: 's0' }));
      opened.storage._data.lithium_auth = authRecord({ uid: 'uid-c', email: 'c@example.com', emailVerified, sessionId: 'page-c' });
      return opened;
    }

    it.each([
      ['lock-timeout', 'store.toast.busy'],
      ['lock-lost', 'store.toast.busy'],
      ['lock-unavailable', 'store.toast.lockUnavailable'],
      ['write-failed', 'store.toast.writeFailed'],
    ])('a sign-in whose auth write ends %s says %s on the error line', async (status, key) => {
      const { fb, store, ui } = await openLoginForm(authRecord({ signedOut: true, sessionId: 's0' }));
      store.nextAuthResults = [{ status }, { status }, { status }];

      await fb._handleLogin();

      expect(document.getElementById('login-error').textContent).toBe(ui.t(key));
      expect(fb.fbIsSignedIn()).toBe(false);
      expect(document.getElementById('login-overlay').classList.contains('hidden')).toBe(false);
    });

    it('a sign-in that ends following another page\'s sign-in closes the login overlay', async () => {
      const { fb, storage, ui } = await followOtherPageSignIn({ emailVerified: true });

      await fb._handleLogin();

      expect(fb.fbIsSignedIn()).toBe(true);
      expect(fb.fbIsEmailVerified()).toBe(true);
      expect(ui.showToast).toHaveBeenCalledWith('store.toast.sessionChanged', 'error');
      expect(document.getElementById('login-overlay').classList.contains('hidden')).toBe(true);
      expect(storage._data.lithium_auth).toMatchObject({ uid: 'uid-c', sessionId: 'page-c' });
    });

    // Closing the overlay would hide the verification step the followed account must complete.
    it('a sign-in that ends following another page\'s sign-in of an unverified account shows the verify pane', async () => {
      const { fb, ui } = await followOtherPageSignIn({ emailVerified: false });

      await fb._handleLogin();

      expect(fb.fbIsSignedIn()).toBe(true);
      expect(fb.fbIsEmailVerified()).toBe(false);
      expect(ui.showToast).toHaveBeenCalledWith('store.toast.sessionChanged', 'error');
      expect(document.getElementById('login-overlay').classList.contains('hidden')).toBe(false);
      expect(document.getElementById('auth-pane-verify').classList.contains('hidden')).toBe(false);
      expect(document.getElementById('auth-pane-login').classList.contains('hidden')).toBe(true);
      expect(document.getElementById('auth-pane-signup').classList.contains('hidden')).toBe(true);
      // The followed account's address, not the one typed into the form.
      expect(document.getElementById('verify-email-target').textContent).toBe('c@example.com');
    });

    it('a sign-in that ends following another page\'s sign-out keeps the login overlay', async () => {
      const { fb, storage, ui } = await openLoginForm(authRecord({ email: 'c@example.com', sessionId: 'page-c' }));
      // Another page signs out between this page's load and its sign-in.
      storage._data.lithium_auth = authRecord({ signedOut: true, sessionId: 'page-d' });

      await fb._handleLogin();

      expect(fb.fbIsSignedIn()).toBe(false);
      expect(ui.showToast).toHaveBeenCalledWith('store.toast.sessionChanged', 'error');
      expect(document.getElementById('login-overlay').classList.contains('hidden')).toBe(false);
      // Still the login form: a signed-out page has no verify step to show.
      expect(document.getElementById('auth-pane-login').classList.contains('hidden')).toBe(false);
      expect(document.getElementById('auth-pane-verify').classList.contains('hidden')).toBe(true);
    });
  });

  it('parses email_verified=false from the idToken', async () => {
    const fb = loadFirebaseModule();
    const storage = createMockChromeStorage({});
    globalThis.chrome = storage;
    installGlobalsStore();
    globalThis.fetch = createRoutedFetch([{
      match: (url) => url.includes('identitytoolkit.googleapis.com') && url.includes('signInWithPassword'),
      respond: async () => jsonResponse(200, {
        idToken: makeJwt({ email_verified: false }),
        expiresIn: '3600',
        refreshToken: 'rt-123',
        localId: 'uid-1',
      }),
    }]);

    await fb.fbSignIn('user@example.com', 'pw');

    expect(fb.fbIsEmailVerified()).toBe(false);
  });

  it('throws the server error message on non-ok response', async () => {
    const fb = loadFirebaseModule();
    globalThis.chrome = createMockChromeStorage({});
    globalThis.fetch = createRoutedFetch([{
      match: (url) => url.includes('identitytoolkit.googleapis.com') && url.includes('signInWithPassword'),
      respond: async () => jsonResponse(400, { error: { message: 'EMAIL_NOT_FOUND' } }),
    }]);

    await expect(fb.fbSignIn('user@example.com', 'pw')).rejects.toThrow('EMAIL_NOT_FOUND');
  });

  it('throws LOGIN_FAILED when no error message is provided', async () => {
    const fb = loadFirebaseModule();
    globalThis.chrome = createMockChromeStorage({});
    globalThis.fetch = createRoutedFetch([{
      match: (url) => url.includes('identitytoolkit.googleapis.com') && url.includes('signInWithPassword'),
      respond: async () => jsonResponse(400, {}),
    }]);

    await expect(fb.fbSignIn('user@example.com', 'pw')).rejects.toThrow('LOGIN_FAILED');
  });
});

describe('fbSendPasswordReset', () => {
  it('sends a password reset email on success', async () => {
    const fb = loadFirebaseModule();
    globalThis.chrome = createMockChromeStorage({});
    globalThis.fetch = createRoutedFetch([{
      match: (url) => url.includes('identitytoolkit.googleapis.com') && url.includes('sendOobCode'),
      respond: async () => jsonResponse(200, {}),
    }]);

    await expect(fb.fbSendPasswordReset('user@example.com')).resolves.toBeUndefined();
  });

  it('throws the server error message on non-ok response', async () => {
    const fb = loadFirebaseModule();
    globalThis.chrome = createMockChromeStorage({});
    globalThis.fetch = createRoutedFetch([{
      match: (url) => url.includes('identitytoolkit.googleapis.com') && url.includes('sendOobCode'),
      respond: async () => jsonResponse(400, { error: { message: 'EMAIL_NOT_FOUND' } }),
    }]);

    await expect(fb.fbSendPasswordReset('user@example.com')).rejects.toThrow('EMAIL_NOT_FOUND');
  });

  it('throws SEND_PASSWORD_RESET_FAILED when no error message is provided', async () => {
    const fb = loadFirebaseModule();
    globalThis.chrome = createMockChromeStorage({});
    globalThis.fetch = createRoutedFetch([{
      match: (url) => url.includes('identitytoolkit.googleapis.com') && url.includes('sendOobCode'),
      respond: async () => jsonResponse(400, {}),
    }]);

    await expect(fb.fbSendPasswordReset('user@example.com')).rejects.toThrow('SEND_PASSWORD_RESET_FAILED');
  });
});

describe('fbSendEmailVerification', () => {
  it('throws NOT_SIGNED_IN and does not fetch when no token is available', async () => {
    const fb = loadFirebaseModule();
    globalThis.chrome = createMockChromeStorage({});
    let fetchCalls = 0;
    globalThis.fetch = async () => {
      fetchCalls++;
      throw new Error('should not be called');
    };

    await fb._loadAuth();
    await expect(fb.fbSendEmailVerification()).rejects.toThrow('NOT_SIGNED_IN');
    expect(fetchCalls).toBe(0);
  });

  it('sends a verification email when signed in', async () => {
    const fb = loadFirebaseModule();
    authStorage({ uid: 'uid-1', refresh: 'seed-refresh-token' });
    let sendOobBody;
    globalThis.fetch = createRoutedFetch([
      {
        match: (url) => url.includes('securetoken.googleapis.com'),
        respond: async () => jsonResponse(200, {
          id_token: 'fresh-id-token',
          expires_in: '3600',
          refresh_token: 'refreshed-refresh-token',
          user_id: 'uid-1',
        }),
      },
      {
        match: (url) => url.includes('identitytoolkit.googleapis.com') && url.includes('sendOobCode'),
        respond: async (url, options) => {
          sendOobBody = JSON.parse(options.body);
          return jsonResponse(200, {});
        },
      },
    ]);

    await fb._loadAuth();
    await expect(fb.fbSendEmailVerification()).resolves.toBeUndefined();
    expect(sendOobBody).toMatchObject({
      requestType: 'VERIFY_EMAIL',
      idToken: 'fresh-id-token',
    });
  });
});

describe('fbSignUp', () => {
  it('sets auth state, persists it, and sends verification email on success', async () => {
    const fb = loadFirebaseModule();
    const storage = createMockChromeStorage({});
    let sendOobCalls = 0;
    globalThis.chrome = storage;
    installGlobalsStore();
    globalThis.fetch = createRoutedFetch([
      {
        match: (url) => url.includes('identitytoolkit.googleapis.com') && url.includes('signUp'),
        respond: async () => jsonResponse(200, {
          idToken: makeJwt({ email_verified: true }),
          expiresIn: '3600',
          refreshToken: 'rt-new',
          localId: 'uid-new',
        }),
      },
      {
        match: (url) => url.includes('identitytoolkit.googleapis.com') && url.includes('sendOobCode'),
        respond: async (url, options) => {
          sendOobCalls++;
          const body = JSON.parse(options.body);
          expect(body.requestType).toBe('VERIFY_EMAIL');
          return jsonResponse(200, {});
        },
      },
    ]);

    await fb.fbSignUp('new@example.com', 'pw');

    expect(fb.fbIsSignedIn()).toBe(true);
    expect(fb.fbGetEmail()).toBe('new@example.com');
    expect(fb.fbIsEmailVerified()).toBe(false);
    expect(storage._data.lithium_auth).toMatchObject({ uid: 'uid-new', refresh: 'rt-new', emailVerified: false });
    expect(sendOobCalls).toBe(1);
  });

  it('throws the server error message and does not send verification email on non-ok', async () => {
    const fb = loadFirebaseModule();
    const storage = createMockChromeStorage({});
    let sendOobCalls = 0;
    globalThis.chrome = storage;
    installGlobalsStore();
    globalThis.fetch = createRoutedFetch([
      {
        match: (url) => url.includes('identitytoolkit.googleapis.com') && url.includes('signUp'),
        respond: async () => jsonResponse(400, { error: { message: 'EMAIL_EXISTS' } }),
      },
      {
        match: (url) => url.includes('identitytoolkit.googleapis.com') && url.includes('sendOobCode'),
        respond: async () => {
          sendOobCalls++;
          return jsonResponse(200, {});
        },
      },
    ]);

    await expect(fb.fbSignUp('new@example.com', 'pw')).rejects.toThrow('EMAIL_EXISTS');
    expect(sendOobCalls).toBe(0);
  });

  it('throws SIGNUP_FAILED when no error message is provided and does not send verification email', async () => {
    const fb = loadFirebaseModule();
    globalThis.chrome = createMockChromeStorage({});
    let sendOobCalls = 0;
    globalThis.fetch = createRoutedFetch([
      {
        match: (url) => url.includes('identitytoolkit.googleapis.com') && url.includes('signUp'),
        respond: async () => jsonResponse(400, {}),
      },
      {
        match: (url) => url.includes('identitytoolkit.googleapis.com') && url.includes('sendOobCode'),
        respond: async () => {
          sendOobCalls++;
          return jsonResponse(200, {});
        },
      },
    ]);

    await expect(fb.fbSignUp('new@example.com', 'pw')).rejects.toThrow('SIGNUP_FAILED');
    expect(sendOobCalls).toBe(0);
  });
});
