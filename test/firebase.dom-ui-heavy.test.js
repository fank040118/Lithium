import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { loadFirebaseModule } from './helpers/loadFirebaseModule.js';
import { canonLink } from './helpers/canonicalItems.js';
import { createMockChromeStorage } from './helpers/mockChromeStorage.js';
import { createRoutedFetch, jsonResponse } from './helpers/mockFetch.js';
import { mountAuthDom } from './helpers/authDomFixture.js';
import { installUiMocks } from './helpers/uiMocks.js';
import { cleanupFbInitIntercepts, installFbInitEventTracking } from './helpers/fbInitIntercepts.js';
import { setupSignedInFirebase, firestorePatchRoute, storedBaseUid } from './helpers/setupSignedInFirebase.js';
import { authRecord, syncRecord } from './helpers/seedStoreRecords.js';
import { installGlobalsStore } from './helpers/globalsStore.js';

afterEach(() => {
  document.body.innerHTML = '';
  localStorage.clear();
  delete globalThis.t;
  delete globalThis.showToast;
  delete globalThis.fbIsSignedIn;
  delete globalThis.fbIsEmailVerified;
  delete globalThis.syncToCloud;
  delete globalThis.syncFromCloud;
  delete globalThis._runPullTask;
  delete globalThis._pullAfterSignIn;
  delete globalThis._updateSyncUI;
  delete globalThis._handleSyncBtn;
  delete globalThis.chrome;
  vi.useRealTimers();
});

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('_updateSyncUI', () => {
  it('shows the login section and hides the logged section when not signed in', () => {
    installUiMocks();
    const fb = loadFirebaseModule();
    mountAuthDom();
    globalThis.fbIsSignedIn = vi.fn(() => false);

    fb._updateSyncUI();

    const loginSection = document.getElementById('sync-login-section');
    const loggedSection = document.getElementById('sync-logged-section');
    expect(loginSection.classList.contains('hidden')).toBe(false);
    expect(loggedSection.classList.contains('hidden')).toBe(true);
    expect(document.getElementById('sync-status-text').textContent).toBe('');
  });

  it('shows notVerified status when signed in but email is not verified', () => {
    installUiMocks();
    const fb = loadFirebaseModule();
    mountAuthDom();
    globalThis.fbIsSignedIn = vi.fn(() => true);
    globalThis.fbIsEmailVerified = vi.fn(() => false);

    fb._updateSyncUI();

    const loginSection = document.getElementById('sync-login-section');
    const loggedSection = document.getElementById('sync-logged-section');
    expect(loginSection.classList.contains('hidden')).toBe(true);
    expect(loggedSection.classList.contains('hidden')).toBe(false);
    expect(document.getElementById('sync-status-text').textContent).toBe('sidebar.sync.status.notVerified');
  });

  it('shows syncedAt with the local HH:MM when signed in, verified, idle and ts is provided', () => {
    installUiMocks();
    const fb = loadFirebaseModule();
    mountAuthDom();
    globalThis.fbIsSignedIn = vi.fn(() => true);
    globalThis.fbIsEmailVerified = vi.fn(() => true);

    fb._updateSyncUI(1700000000000);

    expect(document.getElementById('sync-status-text').textContent).toBe('sidebar.sync.status.syncedAt');
  });

  it('passes {time: HH:MM} vars to t when displaying syncedAt', () => {
    installUiMocks();
    const fb = loadFirebaseModule();
    mountAuthDom();
    globalThis.fbIsSignedIn = vi.fn(() => true);
    globalThis.fbIsEmailVerified = vi.fn(() => true);
    const d = new Date(1700000000000);
    const hh = String(d.getHours()).padStart(2, '0');
    const mm = String(d.getMinutes()).padStart(2, '0');
    const expectedTime = `${hh}:${mm}`;
    globalThis.t = vi.fn((key, vars) => key + '|' + (vars ? JSON.stringify(vars) : ''));

    fb._updateSyncUI(1700000000000);

    expect(globalThis.t).toHaveBeenCalledWith('sidebar.sync.status.syncedAt', { time: expectedTime });
  });

  it('shows syncing status when signed in, verified, idle and no ts is provided', () => {
    installUiMocks();
    const fb = loadFirebaseModule();
    mountAuthDom();
    globalThis.fbIsSignedIn = vi.fn(() => true);
    globalThis.fbIsEmailVerified = vi.fn(() => true);

    fb._updateSyncUI();

    expect(document.getElementById('sync-status-text').textContent).toBe('sidebar.sync.status.syncing');
  });

  it('does not throw when the fixture is absent', () => {
    installUiMocks();
    const fb = loadFirebaseModule();
    globalThis.fbIsSignedIn = vi.fn(() => true);

    expect(() => fb._updateSyncUI()).not.toThrow();
  });

  // uploading / downloading / error branches depend on closure-private
  // _syncState being non-idle during an in-flight sync and are left for
  // indirect coverage.
});

describe('_bindSyncActionButtons', () => {
  it('marks both buttons as bound after calling', () => {
    const fb = loadFirebaseModule();
    mountAuthDom();

    fb._bindSyncActionButtons();

    expect(document.getElementById('sync-upload-btn').dataset.bound).toBe('true');
    expect(document.getElementById('sync-download-btn').dataset.bound).toBe('true');
  });

  it('calls _handleSyncBtn with upload when the upload button is clicked', () => {
    const fb = loadFirebaseModule();
    mountAuthDom();
    globalThis._handleSyncBtn = vi.fn();

    fb._bindSyncActionButtons();
    document.getElementById('sync-upload-btn').click();

    expect(globalThis._handleSyncBtn).toHaveBeenCalledTimes(1);
    expect(globalThis._handleSyncBtn).toHaveBeenCalledWith('upload');
  });

  it('calls _handleSyncBtn with download when the download button is clicked', () => {
    const fb = loadFirebaseModule();
    mountAuthDom();
    globalThis._handleSyncBtn = vi.fn();

    fb._bindSyncActionButtons();
    document.getElementById('sync-download-btn').click();

    expect(globalThis._handleSyncBtn).toHaveBeenCalledTimes(1);
    expect(globalThis._handleSyncBtn).toHaveBeenCalledWith('download');
  });

  it('does not bind the same listener twice', () => {
    const fb = loadFirebaseModule();
    mountAuthDom();
    globalThis._handleSyncBtn = vi.fn();

    fb._bindSyncActionButtons();
    fb._bindSyncActionButtons();
    document.getElementById('sync-upload-btn').click();

    expect(globalThis._handleSyncBtn).toHaveBeenCalledTimes(1);
  });
});

describe('_handleSyncBtn', () => {
  it('shows an error toast and returns early when email is not verified', () => {
    const { showToast } = installUiMocks();
    const fb = loadFirebaseModule();
    mountAuthDom();
    globalThis.fbIsEmailVerified = vi.fn(() => false);
    globalThis.syncToCloud = vi.fn();
    globalThis.syncFromCloud = vi.fn();

    fb._handleSyncBtn('upload');

    expect(showToast).toHaveBeenCalledTimes(1);
    expect(showToast).toHaveBeenCalledWith('toast.syncMustVerifyEmail', 'error');
    expect(globalThis.syncToCloud).not.toHaveBeenCalled();
    expect(globalThis.syncFromCloud).not.toHaveBeenCalled();
    expect(document.getElementById('sync-upload-btn').disabled).toBe(false);
    expect(document.getElementById('sync-download-btn').disabled).toBe(false);
  });

  it('disables buttons during upload, toasts success, updates UI, then re-enables', async () => {
    const { showToast } = installUiMocks();
    const fb = loadFirebaseModule();
    mountAuthDom();
    globalThis.fbIsEmailVerified = vi.fn(() => true);
    globalThis._updateSyncUI = vi.fn();
    const { promise, resolve } = deferred();
    globalThis.syncToCloud = vi.fn(() => promise);
    globalThis.syncFromCloud = vi.fn();

    const callPromise = fb._handleSyncBtn('upload');
    expect(document.getElementById('sync-upload-btn').disabled).toBe(true);
    expect(document.getElementById('sync-download-btn').disabled).toBe(true);

    resolve({ ok: true, skipped: false, ts: 1 });
    await callPromise;

    expect(globalThis.syncToCloud).toHaveBeenCalledTimes(1);
    expect(globalThis.syncToCloud).toHaveBeenCalledWith({ force: true });
    expect(showToast).toHaveBeenCalledWith('toast.syncUploaded', 'default');
    expect(globalThis._updateSyncUI).toHaveBeenCalled();
    expect(document.getElementById('sync-upload-btn').disabled).toBe(false);
    expect(document.getElementById('sync-download-btn').disabled).toBe(false);
  });

  it('toasts downloaded and updates UI when the pull applies', async () => {
    const { showToast } = installUiMocks();
    const fb = loadFirebaseModule();
    mountAuthDom();
    globalThis.fbIsEmailVerified = vi.fn(() => true);
    globalThis._updateSyncUI = vi.fn();
    const { promise, resolve } = deferred();
    globalThis._runPullTask = vi.fn(() => promise);
    globalThis.syncFromCloud = vi.fn();
    globalThis.syncToCloud = vi.fn();

    const callPromise = fb._handleSyncBtn('download');
    expect(document.getElementById('sync-upload-btn').disabled).toBe(true);
    expect(document.getElementById('sync-download-btn').disabled).toBe(true);

    resolve({ applied: true, outcome: 'applied' });
    await callPromise;

    expect(globalThis._runPullTask).toHaveBeenCalledTimes(1);
    expect(globalThis._runPullTask).toHaveBeenCalledWith({ mode: 'forced', trigger: 'manual-pull', manual: true });
    expect(globalThis.syncFromCloud).not.toHaveBeenCalled();
    expect(showToast).toHaveBeenCalledWith('toast.syncDownloaded', 'default');
    expect(globalThis._updateSyncUI).toHaveBeenCalled();
    expect(document.getElementById('sync-upload-btn').disabled).toBe(false);
    expect(document.getElementById('sync-download-btn').disabled).toBe(false);
  });

  it('toasts noCloudData when the pull finds an empty cloud', async () => {
    const { showToast } = installUiMocks();
    const fb = loadFirebaseModule();
    mountAuthDom();
    globalThis.fbIsEmailVerified = vi.fn(() => true);
    globalThis._updateSyncUI = vi.fn();
    globalThis._runPullTask = vi.fn(() => Promise.resolve({ applied: false, outcome: 'cloud-empty', cloud: 'not-found' }));
    globalThis.syncToCloud = vi.fn();

    await fb._handleSyncBtn('download');

    expect(showToast).toHaveBeenCalledWith('toast.syncNoCloudData', 'default');
    expect(globalThis._updateSyncUI).toHaveBeenCalled();
  });

  it('toasts auth failure when syncToCloud rejects with code auth', async () => {
    const { showToast } = installUiMocks();
    const fb = loadFirebaseModule();
    mountAuthDom();
    globalThis.fbIsEmailVerified = vi.fn(() => true);
    globalThis._updateSyncUI = vi.fn();
    globalThis.syncToCloud = vi.fn(() => Promise.reject({ code: 'auth' }));
    globalThis.syncFromCloud = vi.fn();

    await fb._handleSyncBtn('upload');

    expect(showToast).toHaveBeenCalledWith('toast.syncAuthFailed', 'error');
    expect(globalThis._updateSyncUI).toHaveBeenCalled();
  });

  it('toasts network failure when syncToCloud rejects with code network', async () => {
    const { showToast } = installUiMocks();
    const fb = loadFirebaseModule();
    mountAuthDom();
    globalThis.fbIsEmailVerified = vi.fn(() => true);
    globalThis._updateSyncUI = vi.fn();
    globalThis.syncToCloud = vi.fn(() => Promise.reject({ code: 'network' }));
    globalThis.syncFromCloud = vi.fn();

    await fb._handleSyncBtn('upload');

    expect(showToast).toHaveBeenCalledWith('toast.syncNetworkFailed', 'error');
    expect(globalThis._updateSyncUI).toHaveBeenCalled();
  });

  it('toasts quota failure when syncToCloud rejects with code quota', async () => {
    const { showToast } = installUiMocks();
    const fb = loadFirebaseModule();
    mountAuthDom();
    globalThis.fbIsEmailVerified = vi.fn(() => true);
    globalThis._updateSyncUI = vi.fn();
    globalThis.syncToCloud = vi.fn(() => Promise.reject({ code: 'quota' }));
    globalThis.syncFromCloud = vi.fn();

    await fb._handleSyncBtn('upload');

    expect(showToast).toHaveBeenCalledWith('toast.syncQuotaFailed', 'error');
    expect(globalThis._updateSyncUI).toHaveBeenCalled();
  });

  it('toasts payloadTooLarge and keeps the session when the upload exceeds the precheck limit', async () => {
    const { showToast } = installUiMocks();
    const fb = loadFirebaseModule();
    // The PATCH route would answer with the rules rejection (403), but the
    // size pre-check must stop the upload before any request reaches it.
    let patchCalls = 0;
    await setupSignedInFirebase(fb, {
      extraRoutes: [firestorePatchRoute(async () => {
        patchCalls += 1;
        return jsonResponse(403, {
          error: { status: 'PERMISSION_DENIED', message: 'Missing or insufficient permissions.' },
        });
      })],
    });
    mountAuthDom();
    globalThis._updateSyncUI = vi.fn();
    globalThis.items = [{ id: 'huge', type: 'link', name: 'x'.repeat(100000), url: 'https://example.com', size: '1x1' }];

    await fb._handleSyncBtn('upload');

    expect(showToast).toHaveBeenCalledWith('toast.syncPayloadTooLarge', 'error');
    expect(fb.fbIsSignedIn()).toBe(true);
    expect(patchCalls).toBe(0);
  });

  it('blocks a manual upload with a read-only toast while the storage load firewall is up', async () => {
    const { showToast } = installUiMocks();
    const fb = loadFirebaseModule();
    let patchCalls = 0;
    await setupSignedInFirebase(fb, {
      extraRoutes: [firestorePatchRoute(async () => {
        patchCalls += 1;
        return jsonResponse(200, { updateTime: '2024-01-01T00:00:00.000000000Z' });
      })],
    });
    mountAuthDom();
    globalThis._updateSyncUI = vi.fn();
    // Stage 1 Task 5: the firewall signal is LithiumStore.status().readOnly (spec §4.6).
    globalThis.LithiumStore = {
      status: () => ({ load: 'read-failed', readOnly: true, readOnlyReason: 'read-failed', quarantined: false }),
    };
    try {
      await fb._handleSyncBtn('upload');

      // The user gets the read-only explanation instead of the forced upload.
      expect(showToast).toHaveBeenCalledTimes(1);
      expect(showToast).toHaveBeenCalledWith('toast.syncStorageReadOnly', 'error');
      expect(patchCalls).toBe(0);
      // The finally block still restores the button state on this early return.
      expect(document.getElementById('sync-upload-btn').disabled).toBe(false);
      expect(document.getElementById('sync-download-btn').disabled).toBe(false);
    } finally {
      delete globalThis.LithiumStore;
    }
  });

  it('toasts generic sync failure when syncToCloud rejects without a code', async () => {
    const { showToast } = installUiMocks();
    const fb = loadFirebaseModule();
    mountAuthDom();
    globalThis.fbIsEmailVerified = vi.fn(() => true);
    globalThis._updateSyncUI = vi.fn();
    globalThis.syncToCloud = vi.fn(() => Promise.reject({}));

    await fb._handleSyncBtn('upload');

    expect(showToast).toHaveBeenCalledWith('toast.syncFailed', 'error');
    expect(globalThis._updateSyncUI).toHaveBeenCalled();
  });

  it('toasts generic sync failure when syncToCloud rejects with a plain Error', async () => {
    const { showToast } = installUiMocks();
    const fb = loadFirebaseModule();
    mountAuthDom();
    globalThis.fbIsEmailVerified = vi.fn(() => true);
    globalThis._updateSyncUI = vi.fn();
    globalThis.syncToCloud = vi.fn(() => Promise.reject(new Error('boom')));

    await fb._handleSyncBtn('upload');

    expect(showToast).toHaveBeenCalledWith('toast.syncFailed', 'error');
    expect(globalThis._updateSyncUI).toHaveBeenCalled();
  });
});

describe('_handleSyncBtn result mapping (spec §5.4)', () => {
  function arrange() {
    const { showToast } = installUiMocks();
    const fb = loadFirebaseModule();
    mountAuthDom();
    globalThis.fbIsEmailVerified = vi.fn(() => true);
    globalThis._updateSyncUI = vi.fn();
    return { fb, showToast };
  }
  const skipped = (reason) => ({ ok: true, skipped: true, reason });

  it.each([
    [{ ok: true, skipped: false, ts: 5 }, 'toast.syncUploaded', 'default'],
    [skipped('up-to-date'), 'toast.syncUpToDate', 'default'],
    [skipped('storage-read-only'), 'toast.syncStorageReadOnly', 'error'],
    [skipped('storage-unavailable'), 'toast.syncStorageUnavailable', 'error'],
    [skipped('baseline-cleared'), 'toast.syncBaselineCleared', 'error'],
    [skipped('retry-exhausted'), 'toast.syncRetryExhausted', 'error'],
    [skipped('some-future-reason'), 'toast.syncFailed', 'error'],
  ])('manual upload result %j toasts %s', async (result, key, kind) => {
    const { fb, showToast } = arrange();
    globalThis.syncToCloud = vi.fn(async () => result);

    await fb._handleSyncBtn('upload');

    expect(showToast).toHaveBeenCalledTimes(1);
    expect(showToast).toHaveBeenCalledWith(key, kind);
  });

  it.each([undefined, null, {}, { ok: true }])('an unrecognised upload result %j is never reported as uploaded', async (result) => {
    const { fb, showToast } = arrange();
    globalThis.syncToCloud = vi.fn(async () => result);

    await fb._handleSyncBtn('upload');

    expect(showToast).not.toHaveBeenCalledWith('toast.syncUploaded', expect.anything());
  });

  it.each(['conflict', 'conflict-pending', 'session-changed', 'account-deleting', 'not-signed-in'])(
    'manual upload skipped with %s shows no toast and never claims "uploaded"', async (reason) => {
      const { fb, showToast } = arrange();
      globalThis.syncToCloud = vi.fn(async () => skipped(reason));

      await fb._handleSyncBtn('upload');

      expect(showToast).not.toHaveBeenCalled();
      expect(globalThis._updateSyncUI).toHaveBeenCalled();
      expect(document.getElementById('sync-upload-btn').disabled).toBe(false);
    });

  it.each([
    [{ applied: true, outcome: 'applied' }, 'toast.syncDownloaded', 'default'],
    [{ applied: true, outcome: 'unchanged' }, 'toast.syncDownloaded', 'default'],
    [{ applied: true, outcome: 'adopted' }, 'toast.syncDownloaded', 'default'],
    [{ applied: false, outcome: 'cloud-empty', cloud: 'empty' }, 'toast.syncNoCloudData', 'default'],
    [{ applied: false, outcome: 'storage-unavailable' }, 'toast.syncStorageUnavailable', 'error'],
    [{ applied: false, outcome: 'baseline-cleared' }, 'toast.syncBaselineCleared', 'error'],
    [{ applied: false, outcome: 'some-future-outcome' }, 'toast.syncFailed', 'error'],
  ])('manual pull result %j toasts %s', async (pull, key, kind) => {
    const { fb, showToast } = arrange();
    globalThis._runPullTask = vi.fn(async () => pull);

    await fb._handleSyncBtn('download');

    expect(showToast).toHaveBeenCalledTimes(1);
    expect(showToast).toHaveBeenCalledWith(key, kind);
  });

  it.each(['conflict', 'session-changed', 'not-signed-in'])(
    'manual pull ending in %s shows no toast', async (outcome) => {
      const { fb, showToast } = arrange();
      globalThis._runPullTask = vi.fn(async () => ({ applied: false, outcome }));

      await fb._handleSyncBtn('download');

      expect(showToast).not.toHaveBeenCalled();
      expect(document.getElementById('sync-download-btn').disabled).toBe(false);
    });

  it('manual pull rejection maps through the error code', async () => {
    const { fb, showToast } = arrange();
    globalThis._runPullTask = vi.fn(() => Promise.reject({ code: 'network' }));

    await fb._handleSyncBtn('download');

    expect(showToast).toHaveBeenCalledWith('toast.syncNetworkFailed', 'error');
  });
});

describe('automatic upload feedback', () => {
  it('toasts payloadTooLarge once for consecutive oversized automatic uploads', async () => {
    vi.useFakeTimers();
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const { showToast } = installUiMocks();
      const fb = loadFirebaseModule();
      await setupSignedInFirebase(fb, {
        extraRoutes: [firestorePatchRoute(async () =>
          jsonResponse(200, { updateTime: '2024-01-01T00:00:00.000000000Z' }))],
      });
      globalThis._updateSyncUI = vi.fn();
      globalThis.items = [{ id: 'huge', type: 'link', name: 'x'.repeat(100000), url: 'https://example.com', size: '1x1' }];

      fb.scheduleSyncToCloud();          // edit 1 → automatic upload 1
      await vi.advanceTimersByTimeAsync(2000);
      expect(showToast).toHaveBeenCalledWith('toast.syncPayloadTooLarge', 'error');
      expect(showToast).toHaveBeenCalledTimes(1);

      fb.scheduleSyncToCloud();          // edit 2 → automatic upload 2, same code
      await vi.advanceTimersByTimeAsync(2000);
      expect(showToast).toHaveBeenCalledTimes(1);    // the repeated code must not toast again
    } finally {
      consoleError.mockRestore();
      vi.useRealTimers();
    }
  });
});

function cleanupAuthIntercepts() {
  delete globalThis.fbSignIn;
  delete globalThis.fbSignUp;
  delete globalThis.fbIsEmailVerified;
  delete globalThis.syncFromCloud;
  delete globalThis._runPullTask;
  delete globalThis._pullAfterSignIn;
  delete globalThis.scheduleSyncToCloud;
  delete globalThis._updateSyncUI;
  delete globalThis._showAuthMode;
  delete globalThis._hideLoginOverlay;
  delete globalThis._updateVerifyEmailDisplay;
  delete globalThis._hasLoginConsent;
  delete globalThis._showLoginOverlay;
  delete globalThis._showLoginConsentOverlay;
}

describe('_showAuthMode', () => {
  afterEach(() => {
    cleanupAuthIntercepts();
  });

  it("activates the signup pane and tab", () => {
    installUiMocks();
    const fb = loadFirebaseModule();
    mountAuthDom();

    fb._showAuthMode('signup');

    document.querySelectorAll('.auth-pane').forEach(el => {
      const expectedHidden = el.id !== 'auth-pane-signup';
      expect(el.classList.contains('hidden')).toBe(expectedHidden);
    });
    document.querySelectorAll('.auth-tab').forEach(el => {
      const expectedActive = el.dataset.mode === 'signup';
      expect(el.classList.contains('active')).toBe(expectedActive);
    });
  });

  it("activates the login pane and tab", () => {
    installUiMocks();
    const fb = loadFirebaseModule();
    mountAuthDom();

    fb._showAuthMode('login');

    document.querySelectorAll('.auth-pane').forEach(el => {
      const expectedHidden = el.id !== 'auth-pane-login';
      expect(el.classList.contains('hidden')).toBe(expectedHidden);
    });
    document.querySelectorAll('.auth-tab').forEach(el => {
      const expectedActive = el.dataset.mode === 'login';
      expect(el.classList.contains('active')).toBe(expectedActive);
    });
  });
});

describe('_handleSyncLoginClick', () => {
  afterEach(() => {
    cleanupAuthIntercepts();
  });

  it('opens login overlay directly when consent has already been granted', () => {
    installUiMocks();
    const fb = loadFirebaseModule();
    mountAuthDom();
    globalThis._hasLoginConsent = vi.fn(() => true);
    globalThis._showAuthMode = vi.fn();
    globalThis._showLoginOverlay = vi.fn();
    globalThis._showLoginConsentOverlay = vi.fn();

    fb._handleSyncLoginClick();

    expect(globalThis._showAuthMode).toHaveBeenCalledTimes(1);
    expect(globalThis._showAuthMode).toHaveBeenCalledWith('login');
    expect(globalThis._showLoginOverlay).toHaveBeenCalledTimes(1);
    expect(globalThis._showLoginConsentOverlay).not.toHaveBeenCalled();
  });

  it('shows the consent overlay when consent has not been granted', () => {
    installUiMocks();
    const fb = loadFirebaseModule();
    mountAuthDom();
    globalThis._hasLoginConsent = vi.fn(() => false);
    globalThis._showAuthMode = vi.fn();
    globalThis._showLoginOverlay = vi.fn();
    globalThis._showLoginConsentOverlay = vi.fn();

    fb._handleSyncLoginClick();

    expect(globalThis._showLoginConsentOverlay).toHaveBeenCalledTimes(1);
    expect(globalThis._showAuthMode).not.toHaveBeenCalled();
    expect(globalThis._showLoginOverlay).not.toHaveBeenCalled();
  });
});

describe('_handleLogin', () => {
  afterEach(() => {
    cleanupAuthIntercepts();
  });

  it('returns early when email or password is empty', async () => {
    installUiMocks();
    const fb = loadFirebaseModule();
    mountAuthDom();
    globalThis.fbSignIn = vi.fn();

    await fb._handleLogin();

    expect(globalThis.fbSignIn).not.toHaveBeenCalled();
  });

  it('hides the overlay and delegates the post-login pull without scheduling a duplicate upload', async () => {
    installUiMocks();
    const fb = loadFirebaseModule();
    mountAuthDom();
    document.getElementById('login-email').value = 'user@example.com';
    document.getElementById('login-password').value = 'password123';
    const storage = createMockChromeStorage({});
    globalThis.chrome = storage;
    installGlobalsStore();
    await fb._loadAuth();
    // Emulate the real fbSignIn(): the new uid appears before _handleLogin
    // resumes. Switch detection (baseline vs. uid) now lives inside
    // _pullAfterSignIn, so the caller no longer captures a previous uid.
    globalThis.fbSignIn = vi.fn(async () => {
      storage._data.lithium_auth = authRecord({ uid: 'user-uid' });
      await fb._loadAuth();
    });
    globalThis.fbIsEmailVerified = vi.fn(() => true);
    globalThis._pullAfterSignIn = vi.fn(async () => {});
    globalThis.syncFromCloud = vi.fn();
    globalThis._runPullTask = vi.fn();
    globalThis.scheduleSyncToCloud = vi.fn();
    globalThis._hideLoginOverlay = vi.fn();
    globalThis._updateSyncUI = vi.fn();

    await fb._handleLogin();

    expect(globalThis.fbSignIn).toHaveBeenCalledTimes(1);
    expect(globalThis.fbSignIn).toHaveBeenCalledWith('user@example.com', 'password123');
    expect(globalThis._hideLoginOverlay).toHaveBeenCalledTimes(1);
    expect(globalThis._updateSyncUI).toHaveBeenCalled();
    // First login ever: no persisted baseline → _pullAfterSignIn decides on
    // its own; _handleLogin must not force or pass any uid.
    expect(globalThis._pullAfterSignIn).toHaveBeenCalledTimes(1);
    expect(globalThis._pullAfterSignIn).toHaveBeenCalledWith({ trigger: 'sign-in' });
    expect(globalThis.syncFromCloud).not.toHaveBeenCalled();
    expect(globalThis._runPullTask).not.toHaveBeenCalled();
    expect(globalThis.scheduleSyncToCloud).not.toHaveBeenCalled();
    const btn = document.getElementById('login-submit-btn');
    expect(btn.disabled).toBe(false);
    expect(btn.textContent).toBe('dialog.login.submitLogin');
  });

  it('delegates the switch decision to _pullAfterSignIn even for a different account', async () => {
    installUiMocks();
    const fb = loadFirebaseModule();
    mountAuthDom();
    document.getElementById('login-email').value = 'other@example.com';
    document.getElementById('login-password').value = 'password123';
    const storage = createMockChromeStorage({
      lithium_auth: authRecord({ refresh: 'seed-refresh', uid: 'account-a', email: 'a@example.com' }),
      _fb_sync_baseline_uid: 'account-a',
    });
    globalThis.chrome = storage;
    installGlobalsStore();
    await fb._loadAuth();
    // Emulate the real fbSignIn(): the signed-in uid becomes the new account,
    // while the persisted baseline still points at the old one.
    globalThis.fbSignIn = vi.fn(async () => {
      storage._data.lithium_auth = authRecord({ uid: 'account-b', sessionId: 'session-b' });
      await fb._loadAuth();
    });
    globalThis.fbIsEmailVerified = vi.fn(() => true);
    globalThis._pullAfterSignIn = vi.fn(async () => {});
    globalThis.syncFromCloud = vi.fn();
    globalThis._runPullTask = vi.fn();
    globalThis.scheduleSyncToCloud = vi.fn();
    globalThis._hideLoginOverlay = vi.fn();
    globalThis._updateSyncUI = vi.fn();

    await fb._handleLogin();

    expect(globalThis._pullAfterSignIn).toHaveBeenCalledTimes(1);
    // 切号强制拉取的判定在 _pullAfterSignIn 内部（基线≠uid），调用点只传 trigger
    expect(globalThis._pullAfterSignIn).toHaveBeenCalledWith({ trigger: 'sign-in' });
    expect(globalThis.syncFromCloud).not.toHaveBeenCalled();
    expect(globalThis._runPullTask).not.toHaveBeenCalled();
  });

  it('switches to verify pane when signed in but email is not verified', async () => {
    installUiMocks();
    const fb = loadFirebaseModule();
    mountAuthDom();
    document.getElementById('login-email').value = 'user@example.com';
    document.getElementById('login-password').value = 'password123';
    globalThis.fbSignIn = vi.fn(async () => {});
    globalThis.fbIsEmailVerified = vi.fn(() => false);
    globalThis._updateVerifyEmailDisplay = vi.fn();
    globalThis._showAuthMode = vi.fn();
    globalThis._updateSyncUI = vi.fn();
    globalThis._hideLoginOverlay = vi.fn();
    globalThis.syncFromCloud = vi.fn();
    globalThis._runPullTask = vi.fn();

    await fb._handleLogin();

    expect(globalThis._updateVerifyEmailDisplay).toHaveBeenCalledTimes(1);
    expect(globalThis._updateVerifyEmailDisplay).toHaveBeenCalledWith('user@example.com');
    expect(globalThis._showAuthMode).toHaveBeenCalledTimes(1);
    expect(globalThis._showAuthMode).toHaveBeenCalledWith('verify');
    expect(globalThis._updateSyncUI).toHaveBeenCalled();
    expect(globalThis._hideLoginOverlay).not.toHaveBeenCalled();
    expect(globalThis.syncFromCloud).not.toHaveBeenCalled();
    expect(globalThis._runPullTask).not.toHaveBeenCalled();
    const btn = document.getElementById('login-submit-btn');
    expect(btn.disabled).toBe(false);
    expect(btn.textContent).toBe('dialog.login.submitLogin');
  });

  it('shows friendly error and resets button when fbSignIn rejects', async () => {
    installUiMocks();
    const fb = loadFirebaseModule();
    mountAuthDom();
    document.getElementById('login-email').value = 'user@example.com';
    document.getElementById('login-password').value = 'password123';
    globalThis.fbSignIn = vi.fn(async () => {
      throw new Error('EMAIL_NOT_FOUND');
    });

    await fb._handleLogin();

    expect(document.getElementById('login-error').textContent).toBe('error.emailNotFound');
    const btn = document.getElementById('login-submit-btn');
    expect(btn.disabled).toBe(false);
    expect(btn.textContent).toBe('dialog.login.submitLogin');
  });
});

describe('_handleSignUp', () => {
  afterEach(() => {
    cleanupAuthIntercepts();
  });

  it('returns early when email or password is empty', async () => {
    installUiMocks();
    const fb = loadFirebaseModule();
    mountAuthDom();
    globalThis.fbSignUp = vi.fn();

    await fb._handleSignUp();

    expect(globalThis.fbSignUp).not.toHaveBeenCalled();
  });

  it('shows mismatch error when passwords do not match', async () => {
    installUiMocks();
    const fb = loadFirebaseModule();
    mountAuthDom();
    document.getElementById('signup-email').value = 'user@example.com';
    document.getElementById('signup-password').value = 'Abcdefg1';
    document.getElementById('signup-password-confirm').value = 'Abcdefg2';
    globalThis.fbSignUp = vi.fn();

    await fb._handleSignUp();

    expect(document.getElementById('signup-error').textContent).toBe('auth.signupPasswordMismatch');
    expect(globalThis.fbSignUp).not.toHaveBeenCalled();
  });

  it('shows too-short error for passwords shorter than 8 characters', async () => {
    installUiMocks();
    const fb = loadFirebaseModule();
    mountAuthDom();
    document.getElementById('signup-email').value = 'user@example.com';
    document.getElementById('signup-password').value = 'Aa1';
    document.getElementById('signup-password-confirm').value = 'Aa1';
    globalThis.fbSignUp = vi.fn();

    await fb._handleSignUp();

    expect(document.getElementById('signup-error').textContent).toBe('auth.signupPasswordTooShort');
    expect(globalThis.fbSignUp).not.toHaveBeenCalled();
  });

  it('shows too-long error for passwords longer than 128 characters', async () => {
    installUiMocks();
    const fb = loadFirebaseModule();
    mountAuthDom();
    document.getElementById('signup-email').value = 'user@example.com';
    const longPassword = 'Abcdefg1' + 'a'.repeat(121);
    document.getElementById('signup-password').value = longPassword;
    document.getElementById('signup-password-confirm').value = longPassword;
    globalThis.fbSignUp = vi.fn();

    await fb._handleSignUp();

    expect(document.getElementById('signup-error').textContent).toBe('auth.signupPasswordTooLong');
    expect(globalThis.fbSignUp).not.toHaveBeenCalled();
  });

  it('shows needs-upper error when password has no uppercase letter', async () => {
    installUiMocks();
    const fb = loadFirebaseModule();
    mountAuthDom();
    document.getElementById('signup-email').value = 'user@example.com';
    document.getElementById('signup-password').value = 'abcdefg1';
    document.getElementById('signup-password-confirm').value = 'abcdefg1';
    globalThis.fbSignUp = vi.fn();

    await fb._handleSignUp();

    expect(document.getElementById('signup-error').textContent).toBe('auth.signupPasswordNeedsUpper');
    expect(globalThis.fbSignUp).not.toHaveBeenCalled();
  });

  it('shows needs-lower error when password has no lowercase letter', async () => {
    installUiMocks();
    const fb = loadFirebaseModule();
    mountAuthDom();
    document.getElementById('signup-email').value = 'user@example.com';
    document.getElementById('signup-password').value = 'ABCDEFG1';
    document.getElementById('signup-password-confirm').value = 'ABCDEFG1';
    globalThis.fbSignUp = vi.fn();

    await fb._handleSignUp();

    expect(document.getElementById('signup-error').textContent).toBe('auth.signupPasswordNeedsLower');
    expect(globalThis.fbSignUp).not.toHaveBeenCalled();
  });

  it('shows needs-digit error when password has no digit', async () => {
    installUiMocks();
    const fb = loadFirebaseModule();
    mountAuthDom();
    document.getElementById('signup-email').value = 'user@example.com';
    document.getElementById('signup-password').value = 'Abcdefgh';
    document.getElementById('signup-password-confirm').value = 'Abcdefgh';
    globalThis.fbSignUp = vi.fn();

    await fb._handleSignUp();

    expect(document.getElementById('signup-error').textContent).toBe('auth.signupPasswordNeedsDigit');
    expect(globalThis.fbSignUp).not.toHaveBeenCalled();
  });

  it('shows invalid-char error when password contains a non-whitelisted character', async () => {
    installUiMocks();
    const fb = loadFirebaseModule();
    mountAuthDom();
    document.getElementById('signup-email').value = 'user@example.com';
    document.getElementById('signup-password').value = 'Abcdefg1^';
    document.getElementById('signup-password-confirm').value = 'Abcdefg1^';
    globalThis.fbSignUp = vi.fn();

    await fb._handleSignUp();

    expect(document.getElementById('signup-error').textContent).toBe('auth.signupPasswordInvalidChar');
    expect(globalThis.fbSignUp).not.toHaveBeenCalled();
  });

  it('creates account and switches to verify pane on valid input', async () => {
    installUiMocks();
    const fb = loadFirebaseModule();
    mountAuthDom();
    document.getElementById('signup-email').value = 'user@example.com';
    document.getElementById('signup-password').value = 'Abcdefg1';
    document.getElementById('signup-password-confirm').value = 'Abcdefg1';
    globalThis.fbSignUp = vi.fn(async () => {});
    globalThis._updateVerifyEmailDisplay = vi.fn();
    globalThis._showAuthMode = vi.fn();
    globalThis._updateSyncUI = vi.fn();

    await fb._handleSignUp();

    expect(globalThis.fbSignUp).toHaveBeenCalledTimes(1);
    expect(globalThis.fbSignUp).toHaveBeenCalledWith('user@example.com', 'Abcdefg1');
    expect(globalThis._updateVerifyEmailDisplay).toHaveBeenCalledTimes(1);
    expect(globalThis._updateVerifyEmailDisplay).toHaveBeenCalledWith('user@example.com');
    expect(globalThis._showAuthMode).toHaveBeenCalledTimes(1);
    expect(globalThis._showAuthMode).toHaveBeenCalledWith('verify');
    expect(globalThis._updateSyncUI).toHaveBeenCalled();
    const btn = document.getElementById('signup-submit-btn');
    expect(btn.disabled).toBe(false);
    expect(btn.textContent).toBe('dialog.login.submitSignup');
  });

  it('shows friendly error and resets button when fbSignUp rejects', async () => {
    installUiMocks();
    const fb = loadFirebaseModule();
    mountAuthDom();
    document.getElementById('signup-email').value = 'user@example.com';
    document.getElementById('signup-password').value = 'Abcdefg1';
    document.getElementById('signup-password-confirm').value = 'Abcdefg1';
    globalThis.fbSignUp = vi.fn(async () => {
      throw new Error('EMAIL_EXISTS');
    });

    await fb._handleSignUp();

    expect(document.getElementById('signup-error').textContent).toBe('error.emailExists');
    const btn = document.getElementById('signup-submit-btn');
    expect(btn.disabled).toBe(false);
    expect(btn.textContent).toBe('dialog.login.submitSignup');
  });
});

function cleanupVerifyIntercepts() {
  delete globalThis.fbSendEmailVerification;
  delete globalThis.fbSendPasswordReset;
  delete globalThis.fbRefreshEmailVerifiedStatus;
  delete globalThis.syncFromCloud;
  delete globalThis._runPullTask;
  delete globalThis._pullAfterSignIn;
  delete globalThis.scheduleSyncToCloud;
  delete globalThis._hideLoginOverlay;
  delete globalThis._updateSyncUI;
}

describe('_handleResendVerification', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    cleanupVerifyIntercepts();
    vi.useRealTimers();
  });

  it('sets pending status, then success, and re-enables the button after 30s', async () => {
    installUiMocks();
    const fb = loadFirebaseModule();
    mountAuthDom();
    const { promise, resolve } = deferred();
    globalThis.fbSendEmailVerification = vi.fn(() => promise);

    const callPromise = fb._handleResendVerification();
    const statusEl = document.getElementById('verify-status');
    const btn = document.getElementById('verify-resend-btn');
    expect(statusEl.textContent).toBe('auth.verifyResendPending');
    expect(btn.disabled).toBe(true);

    resolve();
    await callPromise;
    expect(statusEl.textContent).toBe('auth.verifyResendSuccess');
    expect(btn.disabled).toBe(true);

    await vi.advanceTimersByTimeAsync(30000);
    expect(btn.disabled).toBe(false);
  });

  it('shows error status when fbSendEmailVerification rejects', async () => {
    installUiMocks();
    const fb = loadFirebaseModule();
    mountAuthDom();
    globalThis.fbSendEmailVerification = vi.fn(async () => {
      throw new Error('OPERATION_NOT_ALLOWED');
    });

    await fb._handleResendVerification();

    expect(document.getElementById('verify-status').textContent).toBe('auth.verifyResendError');
  });
});

describe('_handleForgotPassword', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    cleanupVerifyIntercepts();
    vi.useRealTimers();
  });

  it('returns early when the button is already disabled', async () => {
    installUiMocks();
    const fb = loadFirebaseModule();
    mountAuthDom();
    globalThis.fbSendPasswordReset = vi.fn(async () => {});
    const btn = document.getElementById('forgot-password-btn');
    btn.disabled = true;

    await fb._handleForgotPassword();

    expect(globalThis.fbSendPasswordReset).not.toHaveBeenCalled();
    expect(btn.disabled).toBe(true);
  });

  it('toasts an error and does not call reset when the email input is empty', async () => {
    const { showToast } = installUiMocks();
    const fb = loadFirebaseModule();
    mountAuthDom();
    document.getElementById('login-email').value = '';
    globalThis.fbSendPasswordReset = vi.fn(async () => {});
    const btn = document.getElementById('forgot-password-btn');

    await fb._handleForgotPassword();

    expect(globalThis.fbSendPasswordReset).not.toHaveBeenCalled();
    expect(showToast).toHaveBeenCalledTimes(1);
    expect(showToast).toHaveBeenCalledWith('auth.passwordResetEmptyEmail', 'error');
    expect(btn.disabled).toBe(false);
  });

  it('sends reset, toasts success and locks the button for 30s', async () => {
    const { showToast } = installUiMocks();
    const fb = loadFirebaseModule();
    mountAuthDom();
    document.getElementById('login-email').value = 'user@example.com';
    globalThis.fbSendPasswordReset = vi.fn(async () => {});
    const btn = document.getElementById('forgot-password-btn');

    await fb._handleForgotPassword();

    expect(globalThis.fbSendPasswordReset).toHaveBeenCalledTimes(1);
    expect(globalThis.fbSendPasswordReset).toHaveBeenCalledWith('user@example.com');
    expect(showToast).toHaveBeenCalledWith('auth.passwordResetSent', 'default');
    expect(btn.disabled).toBe(true);

    await vi.advanceTimersByTimeAsync(30000);
    expect(btn.disabled).toBe(false);
  });

  it('toasts an error and immediately re-enables the button when reset fails', async () => {
    const { showToast } = installUiMocks();
    const fb = loadFirebaseModule();
    mountAuthDom();
    document.getElementById('login-email').value = 'user@example.com';
    globalThis.fbSendPasswordReset = vi.fn(async () => {
      throw new Error('INVALID_EMAIL');
    });
    const btn = document.getElementById('forgot-password-btn');

    await fb._handleForgotPassword();

    expect(showToast).toHaveBeenCalledWith('auth.passwordResetError', 'error');
    expect(btn.disabled).toBe(false);
  });
});

describe('_handleCheckVerified', () => {
  afterEach(() => {
    cleanupVerifyIntercepts();
  });

  it('hides overlay and delegates the post-verification pull without scheduling a duplicate upload', async () => {
    installUiMocks();
    const fb = loadFirebaseModule();
    mountAuthDom();
    const { promise, resolve } = deferred();
    globalThis.fbRefreshEmailVerifiedStatus = vi.fn(() => promise);
    globalThis._pullAfterSignIn = vi.fn(async () => {});
    globalThis.syncFromCloud = vi.fn();
    globalThis._runPullTask = vi.fn();
    globalThis.scheduleSyncToCloud = vi.fn();
    globalThis._hideLoginOverlay = vi.fn();
    globalThis._updateSyncUI = vi.fn();

    const callPromise = fb._handleCheckVerified();
    const statusEl = document.getElementById('verify-status');
    const btn = document.getElementById('verify-check-btn');
    expect(statusEl.textContent).toBe('auth.verifyChecking');
    expect(btn.disabled).toBe(true);

    resolve(true);
    await callPromise;
    expect(statusEl.textContent).toBe('');
    expect(globalThis._hideLoginOverlay).toHaveBeenCalledTimes(1);
    expect(globalThis._updateSyncUI).toHaveBeenCalled();
    expect(globalThis._pullAfterSignIn).toHaveBeenCalledTimes(1);
    expect(globalThis.syncFromCloud).not.toHaveBeenCalled();
    expect(globalThis._runPullTask).not.toHaveBeenCalled();
    expect(globalThis.scheduleSyncToCloud).not.toHaveBeenCalled();
    expect(btn.disabled).toBe(false);
  });

  it('requests a non-forced pull after verification (same account, not a switch)', async () => {
    installUiMocks();
    const fb = loadFirebaseModule();
    mountAuthDom();
    globalThis.fbRefreshEmailVerifiedStatus = vi.fn(async () => true);
    globalThis._pullAfterSignIn = vi.fn(async () => {});
    globalThis.syncFromCloud = vi.fn();
    globalThis._runPullTask = vi.fn();
    globalThis.scheduleSyncToCloud = vi.fn();
    globalThis._hideLoginOverlay = vi.fn();
    globalThis._updateSyncUI = vi.fn();

    await fb._handleCheckVerified();

    expect(document.getElementById('verify-status').textContent).toBe('');
    expect(globalThis._hideLoginOverlay).toHaveBeenCalledTimes(1);
    expect(globalThis._updateSyncUI).toHaveBeenCalled();
    expect(globalThis._pullAfterSignIn).toHaveBeenCalledTimes(1);
    expect(globalThis._pullAfterSignIn).toHaveBeenCalledWith({ trigger: 'sign-in' });
    expect(globalThis.syncFromCloud).not.toHaveBeenCalled();
    expect(globalThis._runPullTask).not.toHaveBeenCalled();
    expect(document.getElementById('verify-check-btn').disabled).toBe(false);
  });

  it('shows not-yet status and does not hide overlay when email is not verified', async () => {
    installUiMocks();
    const fb = loadFirebaseModule();
    mountAuthDom();
    globalThis.fbRefreshEmailVerifiedStatus = vi.fn(async () => false);
    globalThis.syncFromCloud = vi.fn();
    globalThis._runPullTask = vi.fn();
    globalThis._hideLoginOverlay = vi.fn();
    globalThis._updateSyncUI = vi.fn();

    await fb._handleCheckVerified();

    expect(document.getElementById('verify-status').textContent).toBe('auth.verifyNotYet');
    expect(globalThis._hideLoginOverlay).not.toHaveBeenCalled();
    expect(globalThis.syncFromCloud).not.toHaveBeenCalled();
    expect(globalThis._runPullTask).not.toHaveBeenCalled();
  });

  it('shows error status and re-enables the button when refresh throws', async () => {
    installUiMocks();
    const fb = loadFirebaseModule();
    mountAuthDom();
    globalThis.fbRefreshEmailVerifiedStatus = vi.fn(async () => {
      throw new Error('TOO_MANY_ATTEMPTS');
    });

    await fb._handleCheckVerified();

    expect(document.getElementById('verify-status').textContent).toBe('auth.verifyCheckError');
    expect(document.getElementById('verify-check-btn').disabled).toBe(false);
  });
});

// 账号切换端到端回归：复现 /tmp/opencode/repro-verify-path-cross-account.mjs
// （A 脏遗留 + 持久化基线=A → 登录未验证 B → 验证完成 → 拉取必须强制生效）。
describe('账号切换验证邮箱路径（C1 回归）', () => {
  afterEach(() => {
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
  });

  function base64urlEncode(payload) {
    return btoa(JSON.stringify(payload))
      .replace(/\+/g, '-')
      .replace(/\//g, '_')
      .replace(/=+$/, '');
  }

  it('applies the new account cloud data after verification instead of PATCHing the old leftovers', async () => {
    vi.useFakeTimers();
    try {
      installUiMocks();
      const fb = loadFirebaseModule();
      mountAuthDom();
      const engineName = document.createElement('div');
      engineName.id = 'engine-name';
      document.body.appendChild(engineName);

      const unverifiedToken = `h.${base64urlEncode({ email_verified: false })}.s`;
      const verifiedToken = `h.${base64urlEncode({ email_verified: true })}.s`;
      const cloudItems = [canonLink('B-cloud-data')];
      const patches = [];
      globalThis.fetch = createRoutedFetch([
        {
          match: (url) => url.includes('accounts:signInWithPassword'),
          respond: async () => jsonResponse(200, {
            idToken: unverifiedToken, expiresIn: '3600', refreshToken: 'b-refresh', localId: 'account-b',
          }),
        },
        {
          match: (url) => url.includes('accounts:lookup'),
          respond: async () => jsonResponse(200, { users: [{ emailVerified: true }] }),
        },
        {
          match: (url) => url.includes('securetoken.googleapis.com'),
          respond: async () => jsonResponse(200, {
            id_token: verifiedToken, expires_in: '3600', refresh_token: 'b-refresh', user_id: 'account-b',
          }),
        },
        {
          match: (url, options = {}) =>
            url.includes('/documents/users/') && (!options.method || options.method === 'GET'),
          respond: async () => jsonResponse(200, {
            updateTime: '2024-06-02T00:00:00.000000000Z',
            fields: { items: { stringValue: JSON.stringify(cloudItems) } },
          }),
        },
        {
          match: (url, options = {}) => url.includes('/documents/users/') && options.method === 'PATCH',
          respond: async (url, options) => {
            patches.push({ url, items: JSON.parse(JSON.parse(options.body).fields.items.stringValue) });
            return jsonResponse(200, { updateTime: '2024-06-03T00:00:00.000000000Z' });
          },
        },
      ]);

      const storage = createMockChromeStorage({
        lithium_auth: authRecord({ refresh: 'a-refresh', uid: 'account-a', emailVerified: true, email: 'a@example.com' }),
        _fb_cloud_sync_ts: new Date('2024-06-01T00:00:00.000Z').getTime(),
        _fb_sync_baseline_uid: 'account-a',
      });
      globalThis.chrome = storage;
      globalThis.items = [{ id: 'A-secret-leftover' }];
      globalThis.customEngines = [];
      globalThis.selectedEngineId = 'google';
      globalThis.clocks = [];
      globalThis.mainGridColumns = 4;
      globalThis.applyWallpaper = () => {};
      globalThis.applyMainGridColumns = () => {};
      globalThis.render = () => {};
      globalThis.getSelectedEngine = () => ({ name: 'Google' });

      await fb._loadAuth();
      await fb._loadCloudBaseline();   // ms key only: pre-1.0.5 migration state

      // 切出 A、登录未验证的 B，再从验证面板完成验证
      await fb.fbSignOut();
      document.getElementById('login-email').value = 'b@example.com';
      document.getElementById('login-password').value = 'password123';
      await fb._handleLogin();
      expect(fb.fbIsSignedIn()).toBe(true);
      expect(fb.fbIsEmailVerified()).toBe(false);

      await fb._handleCheckVerified();

      expect(fb.fbIsEmailVerified()).toBe(true);
      // B 云端与 A 遗留本地冲突：items 保持 A 遗留，不得 PATCH 进 B，未决等待用户解决
      expect(fb.fbGetSyncConflict()).not.toBeNull();
      expect(globalThis.items).toEqual([{ id: 'A-secret-leftover' }]);
      expect(storedBaseUid(storage)).toBe('account-a');
      await vi.advanceTimersByTimeAsync(2500);   // 让任何被误排的上传跑完
      expect(patches).toEqual([]);

      // resolve tail：选「用云端」落地 B 快照、baseline 跟进到 B、零 PATCH
      await fb.fbResolveSyncConflict('cloud');
      expect(globalThis.items).toEqual(cloudItems);
      expect(storedBaseUid(storage)).toBe('account-b');
      expect(fb.fbGetSyncConflict()).toBeNull();
      expect(patches).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });
});

function cleanupDeleteAccountIntercepts() {
  delete globalThis._showDeleteAccountConfirm;
  delete globalThis.fbDeleteAccount;
  delete globalThis.fbIsSignedIn;
  delete globalThis._updateSyncUI;
}

describe('_renderDeleteAccountConfirmBtn', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('renders the confirm button in its initial enabled state', () => {
    installUiMocks();
    const fb = loadFirebaseModule();
    mountAuthDom();

    fb._renderDeleteAccountConfirmBtn();

    const btn = document.getElementById('delete-account-confirm');
    expect(btn.disabled).toBe(false);
    expect(btn.textContent).toBe('dialog.deleteAccount.confirm');
  });

  it('renders the countdown state after _showDeleteAccountConfirm starts the timer', () => {
    installUiMocks();
    const fb = loadFirebaseModule();
    mountAuthDom();

    fb._showDeleteAccountConfirm();
    const btn = document.getElementById('delete-account-confirm');
    expect(btn.disabled).toBe(true);
    expect(btn.textContent).toBe('dialog.deleteAccount.confirmCountdown');

    fb._closeDeleteAccountModal(false);
  });

  it('does not throw when the confirm button is absent', () => {
    installUiMocks();
    const fb = loadFirebaseModule();

    expect(() => fb._renderDeleteAccountConfirmBtn()).not.toThrow();
  });
});

describe('_showDeleteAccountConfirm', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('unhides the overlay and starts the 5-second countdown', () => {
    installUiMocks();
    const fb = loadFirebaseModule();
    mountAuthDom();

    const promise = fb._showDeleteAccountConfirm();
    const overlay = document.getElementById('delete-account-overlay');
    const btn = document.getElementById('delete-account-confirm');
    expect(promise).toBeInstanceOf(Promise);
    expect(overlay.classList.contains('hidden')).toBe(false);
    expect(btn.disabled).toBe(true);
    expect(btn.textContent).toBe('dialog.deleteAccount.confirmCountdown');

    fb._closeDeleteAccountModal(false);
  });

  it('counts down to 0 and re-enables the confirm button', async () => {
    installUiMocks();
    const fb = loadFirebaseModule();
    mountAuthDom();

    fb._showDeleteAccountConfirm();
    const btn = document.getElementById('delete-account-confirm');

    await vi.advanceTimersByTimeAsync(1000);
    await vi.advanceTimersByTimeAsync(1000);
    await vi.advanceTimersByTimeAsync(1000);
    await vi.advanceTimersByTimeAsync(1000);
    await vi.advanceTimersByTimeAsync(1000);

    expect(btn.disabled).toBe(false);
    expect(btn.textContent).toBe('dialog.deleteAccount.confirm');

    fb._closeDeleteAccountModal(false);
  });

  it('resolves to false when the overlay is absent', async () => {
    installUiMocks();
    const fb = loadFirebaseModule();

    const result = await fb._showDeleteAccountConfirm();
    expect(result).toBe(false);
  });

  it('cancels a prior pending dialog before opening a new one', async () => {
    installUiMocks();
    const fb = loadFirebaseModule();
    mountAuthDom();

    const first = fb._showDeleteAccountConfirm();
    const second = fb._showDeleteAccountConfirm();

    expect(second).toBeInstanceOf(Promise);
    expect(document.getElementById('delete-account-overlay').classList.contains('hidden')).toBe(false);

    const firstResult = await first;
    expect(firstResult).toBe(false);

    fb._closeDeleteAccountModal(false);
  });
});

describe('_closeDeleteAccountModal', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('resolves the pending promise with true and hides the overlay', async () => {
    installUiMocks();
    const fb = loadFirebaseModule();
    mountAuthDom();

    const promise = fb._showDeleteAccountConfirm();
    fb._closeDeleteAccountModal(true);

    expect(await promise).toBe(true);
    expect(document.getElementById('delete-account-overlay').classList.contains('hidden')).toBe(true);
  });

  it('resolves the pending promise with false and clears the interval', async () => {
    installUiMocks();
    const fb = loadFirebaseModule();
    mountAuthDom();

    const promise = fb._showDeleteAccountConfirm();
    fb._closeDeleteAccountModal(false);

    expect(await promise).toBe(false);

    const btn = document.getElementById('delete-account-confirm');
    const disabledAfterClose = btn.disabled;
    const textAfterClose = btn.textContent;
    await vi.advanceTimersByTimeAsync(5000);
    expect(btn.disabled).toBe(disabledAfterClose);
    expect(btn.textContent).toBe(textAfterClose);
  });
});

describe('_handleDeleteAccount', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    cleanupDeleteAccountIntercepts();
    vi.useRealTimers();
  });

  it('returns early when the user is not signed in', async () => {
    const { showToast } = installUiMocks();
    const fb = loadFirebaseModule();
    mountAuthDom();
    globalThis.fbIsSignedIn = vi.fn(() => false);
    globalThis._showDeleteAccountConfirm = vi.fn(async () => true);
    globalThis.fbDeleteAccount = vi.fn();
    globalThis._updateSyncUI = vi.fn();

    await fb._handleDeleteAccount();

    expect(globalThis._showDeleteAccountConfirm).not.toHaveBeenCalled();
    expect(globalThis.fbDeleteAccount).not.toHaveBeenCalled();
    expect(showToast).not.toHaveBeenCalled();
  });

  it('returns without deleting when the user cancels', async () => {
    const { showToast } = installUiMocks();
    const fb = loadFirebaseModule();
    mountAuthDom();
    globalThis.fbIsSignedIn = vi.fn(() => true);
    globalThis._showDeleteAccountConfirm = vi.fn(async () => false);
    globalThis.fbDeleteAccount = vi.fn();
    globalThis._updateSyncUI = vi.fn();

    await fb._handleDeleteAccount();

    expect(globalThis._showDeleteAccountConfirm).toHaveBeenCalledTimes(1);
    expect(globalThis.fbDeleteAccount).not.toHaveBeenCalled();
    expect(showToast).not.toHaveBeenCalled();
    expect(globalThis._updateSyncUI).not.toHaveBeenCalled();
  });

  it('toasts success, updates UI and shows pending state when deletion succeeds', async () => {
    const { showToast } = installUiMocks();
    const fb = loadFirebaseModule();
    mountAuthDom();
    globalThis.fbIsSignedIn = vi.fn(() => true);
    globalThis._showDeleteAccountConfirm = vi.fn(async () => true);
    globalThis.fbDeleteAccount = vi.fn(async () => {});
    globalThis._updateSyncUI = vi.fn();

    await fb._handleDeleteAccount();

    expect(globalThis.fbDeleteAccount).toHaveBeenCalledTimes(1);
    expect(showToast).toHaveBeenCalledTimes(1);
    expect(showToast).toHaveBeenCalledWith('toast.accountDeleted', 'default');
    expect(globalThis._updateSyncUI).toHaveBeenCalledTimes(1);
    const btn = document.getElementById('sync-delete-account-btn');
    expect(btn.disabled).toBe(true);
    expect(btn.textContent).toBe('auth.deleteAccountPending');
  });

  it('toasts an error and resets the button when deletion fails', async () => {
    const { showToast } = installUiMocks();
    const fb = loadFirebaseModule();
    mountAuthDom();
    globalThis.fbIsSignedIn = vi.fn(() => true);
    globalThis._showDeleteAccountConfirm = vi.fn(async () => true);
    globalThis.fbDeleteAccount = vi.fn(async () => {
      throw new Error('CREDENTIAL_TOO_OLD_LOGIN_AGAIN');
    });
    globalThis._updateSyncUI = vi.fn();

    await fb._handleDeleteAccount();

    expect(globalThis.fbDeleteAccount).toHaveBeenCalledTimes(1);
    expect(showToast).toHaveBeenCalledWith('auth.deleteAccountError', 'error');
    expect(globalThis._updateSyncUI).not.toHaveBeenCalled();
    const btn = document.getElementById('sync-delete-account-btn');
    expect(btn.disabled).toBe(false);
    expect(btn.textContent).toBe('sidebar.sync.deleteAccount');
  });
});

describe('fbInit', () => {
  afterEach(() => {
    cleanupFbInitIntercepts();
  });

  function setupFbInit() {
    installUiMocks();
    const fb = loadFirebaseModule();
    mountAuthDom();
    installFbInitEventTracking();

    const _loadAuth = vi.fn(async () => {});
    const _loadCloudBaseline = vi.fn(async () => {});
    const _updateSyncUI = vi.fn();
    const _bindSyncActionButtons = vi.fn();
    const _showAuthMode = vi.fn();
    const _showLoginOverlay = vi.fn();
    const _updateVerifyEmailDisplay = vi.fn();
    const _handleLogin = vi.fn();
    const _handleSyncLoginClick = vi.fn();
    const _closeDeleteAccountModal = vi.fn();
    const fbGetEmail = vi.fn(() => 'user@example.com');
    const fbRefreshEmailVerifiedStatus = vi.fn(async () => false);
    const syncFromCloud = vi.fn(async () => false);
    const _runPullTask = vi.fn(async () => ({ applied: false, outcome: 'cloud-empty' }));
    const _pullAfterSignIn = vi.fn(async () => {});
    const scheduleSyncToCloud = vi.fn();
    const fbSignOut = vi.fn(async () => {});
    const fbIsSignedIn = vi.fn(() => false);
    const fbIsEmailVerified = vi.fn(() => false);
    const showSigninNotice = vi.fn();

    globalThis._loadAuth = _loadAuth;
    globalThis._loadCloudBaseline = _loadCloudBaseline;
    globalThis._updateSyncUI = _updateSyncUI;
    globalThis._bindSyncActionButtons = _bindSyncActionButtons;
    globalThis._showAuthMode = _showAuthMode;
    globalThis._showLoginOverlay = _showLoginOverlay;
    globalThis._updateVerifyEmailDisplay = _updateVerifyEmailDisplay;
    globalThis._handleLogin = _handleLogin;
    globalThis._handleSyncLoginClick = _handleSyncLoginClick;
    globalThis._closeDeleteAccountModal = _closeDeleteAccountModal;
    globalThis.fbGetEmail = fbGetEmail;
    globalThis.fbRefreshEmailVerifiedStatus = fbRefreshEmailVerifiedStatus;
    globalThis.syncFromCloud = syncFromCloud;
    globalThis._runPullTask = _runPullTask;
    globalThis._pullAfterSignIn = _pullAfterSignIn;
    globalThis.scheduleSyncToCloud = scheduleSyncToCloud;
    globalThis.fbSignOut = fbSignOut;
    globalThis.fbIsSignedIn = fbIsSignedIn;
    globalThis.fbIsEmailVerified = fbIsEmailVerified;
    window.showSigninNotice = showSigninNotice;

    return { fb, _loadAuth, _loadCloudBaseline, _updateSyncUI, _bindSyncActionButtons, _showAuthMode, _showLoginOverlay, _updateVerifyEmailDisplay, _handleLogin, _handleSyncLoginClick, _closeDeleteAccountModal, fbGetEmail, fbRefreshEmailVerifiedStatus, syncFromCloud, _runPullTask, _pullAfterSignIn, scheduleSyncToCloud, fbSignOut, fbIsSignedIn, fbIsEmailVerified, showSigninNotice };
  }

  it('shows signin notice and binds sync action buttons when not signed in', async () => {
    const { fb, _updateSyncUI, _bindSyncActionButtons, _pullAfterSignIn, showSigninNotice } = setupFbInit();

    await fb.fbInit();

    expect(showSigninNotice).toHaveBeenCalledTimes(1);
    expect(_updateSyncUI).toHaveBeenCalled();
    expect(_bindSyncActionButtons).toHaveBeenCalledTimes(1);
    expect(_pullAfterSignIn).not.toHaveBeenCalled();
  });

  it('switches to verify overlay when signed in but email is still not verified', async () => {
    const { fb, _updateSyncUI, _showAuthMode, _showLoginOverlay, _updateVerifyEmailDisplay, fbGetEmail, fbRefreshEmailVerifiedStatus, _pullAfterSignIn, showSigninNotice, fbIsSignedIn, fbIsEmailVerified } = setupFbInit();
    fbIsSignedIn.mockReturnValue(true);
    fbIsEmailVerified.mockReturnValue(false);

    await fb.fbInit();

    expect(fbRefreshEmailVerifiedStatus).toHaveBeenCalledTimes(1);
    expect(_updateSyncUI).toHaveBeenCalled();
    expect(_updateVerifyEmailDisplay).toHaveBeenCalledTimes(1);
    expect(_updateVerifyEmailDisplay).toHaveBeenCalledWith(fbGetEmail());
    expect(_showAuthMode).toHaveBeenCalledTimes(1);
    expect(_showAuthMode).toHaveBeenCalledWith('verify');
    expect(_showLoginOverlay).toHaveBeenCalledTimes(1);
    expect(_pullAfterSignIn).not.toHaveBeenCalled();
    expect(showSigninNotice).not.toHaveBeenCalled();
  });

  it('delegates the startup pull to _pullAfterSignIn and does not schedule an upload itself', async () => {
    const { fb, _pullAfterSignIn, syncFromCloud, _runPullTask, scheduleSyncToCloud, fbIsSignedIn, fbIsEmailVerified } = setupFbInit();
    fbIsSignedIn.mockReturnValue(true);
    fbIsEmailVerified.mockReturnValue(true);

    await fb.fbInit();

    expect(_pullAfterSignIn).toHaveBeenCalledTimes(1);
    // fbInit must not talk to the sync layer directly anymore; the pull and
    // the "no cloud data → upload" fallback both live inside _pullAfterSignIn.
    expect(syncFromCloud).not.toHaveBeenCalled();
    expect(_runPullTask).not.toHaveBeenCalled();
    expect(scheduleSyncToCloud).not.toHaveBeenCalled();
  });

  it('starts a non-forced startup pull (never forces cloud over local data)', async () => {
    const { fb, _pullAfterSignIn, fbIsSignedIn, fbIsEmailVerified } = setupFbInit();
    fbIsSignedIn.mockReturnValue(true);
    fbIsEmailVerified.mockReturnValue(true);

    await fb.fbInit();

    expect(_pullAfterSignIn).toHaveBeenCalledTimes(1);
    expect(_pullAfterSignIn).toHaveBeenCalledWith({ trigger: 'startup' });
  });

  it('wires representative auth button event listeners', async () => {
    const { fb, _handleLogin, _handleSyncLoginClick, _closeDeleteAccountModal, _showAuthMode } = setupFbInit();

    // The fixture does not include the sidebar login trigger; add it so the
    // listener can bind without touching the shared fixture helper.
    const syncLoginBtn = document.createElement('button');
    syncLoginBtn.id = 'sync-login-btn';
    document.body.appendChild(syncLoginBtn);

    await fb.fbInit();

    document.getElementById('login-submit-btn').click();
    expect(_handleLogin).toHaveBeenCalledTimes(1);

    syncLoginBtn.click();
    expect(_handleSyncLoginClick).toHaveBeenCalledTimes(1);

    document.getElementById('delete-account-cancel').click();
    expect(_closeDeleteAccountModal).toHaveBeenCalledTimes(1);
    expect(_closeDeleteAccountModal).toHaveBeenCalledWith(false);

    const loginTab = document.querySelector('.auth-tab[data-mode="login"]');
    loginTab.click();
    expect(_showAuthMode).toHaveBeenCalledWith('login');
  });

  it('re-renders dynamic text on lithium:langchange', async () => {
    installUiMocks();
    const fb = loadFirebaseModule();
    mountAuthDom();
    installFbInitEventTracking();

    // Drive the closure-private _pendingVerifyEmail through its public setter.
    fb._updateVerifyEmailDisplay('x@y.com');
    expect(document.getElementById('verify-email-target').textContent).toBe('x@y.com');

    const _updateSyncUI = vi.fn();
    globalThis._updateSyncUI = _updateSyncUI;
    globalThis._loadAuth = vi.fn(async () => {});
    globalThis._loadCloudBaseline = vi.fn(async () => {});
    globalThis._bindSyncActionButtons = vi.fn();
    globalThis._showAuthMode = vi.fn();
    globalThis._showLoginOverlay = vi.fn();
    globalThis._handleLogin = vi.fn();
    globalThis._handleSyncLoginClick = vi.fn();
    globalThis._closeDeleteAccountModal = vi.fn();
    globalThis.fbRefreshEmailVerifiedStatus = vi.fn(async () => false);
    globalThis.syncFromCloud = vi.fn(async () => true);
    globalThis._pullAfterSignIn = vi.fn(async () => {});
    globalThis.scheduleSyncToCloud = vi.fn();
    globalThis.fbSignOut = vi.fn(async () => {});
    globalThis.fbIsSignedIn = vi.fn(() => true);
    globalThis.fbIsEmailVerified = vi.fn(() => true);
    globalThis.fbGetEmail = vi.fn(() => 'user@example.com');
    window.showSigninNotice = vi.fn();

    await fb.fbInit();
    _updateSyncUI.mockClear();

    window.dispatchEvent(new Event('lithium:langchange'));

    expect(_updateSyncUI).toHaveBeenCalledTimes(1);
    expect(document.getElementById('verify-email-target').textContent).toBe('x@y.com');
  });
});

describe('_updateSyncUI conflict state', () => {
  function setup({ verified = true, conflict = { isAccountSwitch: false } } = {}) {
    installUiMocks();
    const fb = loadFirebaseModule();
    mountAuthDom();
    globalThis.fbIsSignedIn = vi.fn(() => true);
    globalThis.fbIsEmailVerified = vi.fn(() => verified);
    globalThis.fbGetSyncConflict = vi.fn(() => conflict);
    return fb;
  }
  const statusEl = () => document.getElementById('sync-status-text');
  const hintEl = () => document.getElementById('sync-conflict-hint');

  it('shows the conflict chip and hint while a conflict is pending', () => {
    const fb = setup();

    fb._updateSyncUI(1700000000000);

    expect(statusEl().textContent).toBe('sidebar.sync.status.conflict');
    expect(statusEl().classList.contains('is-conflict')).toBe(true);
    expect(hintEl().classList.contains('hidden')).toBe(false);
  });

  it('keeps notVerified ahead of the conflict branch', () => {
    const fb = setup({ verified: false });

    fb._updateSyncUI();

    expect(statusEl().textContent).toBe('sidebar.sync.status.notVerified');
    expect(statusEl().classList.contains('is-conflict')).toBe(false);
    expect(hintEl().classList.contains('hidden')).toBe(true);
  });

  it('prefers the conflict status over a transient downloading state', async () => {
    const fb = setup();
    const { promise, resolve } = deferred();
    // The dequeue guard reads storage first (spec §7.3 step 3): it needs a
    // readable store that still holds this page's signed-in auth record. The
    // baseline account is this one: the empty document that ends the GET is
    // adopted (stage 4 S3: with none it would be the import ask).
    globalThis.chrome = createMockChromeStorage({ lithium_auth: authRecord(), lithium_sync: syncRecord({ baseUid: authRecord().uid }) });
    installGlobalsStore();
    await fb._loadAuth();
    // Real syncFromCloud sets _syncState = 'downloading' before awaiting the GET.
    globalThis._fsGet = vi.fn(() => promise);

    const call = fb.syncFromCloud({ mode: 'forced' });
    await vi.waitFor(() => expect(globalThis._fsGet).toHaveBeenCalled());
    expect(statusEl().textContent).toBe('sidebar.sync.status.conflict');

    resolve({ updateTime: '2024-06-02T00:00:00.000000Z' });   // empty document
    await call;
  });

  it('returns to the normal status and hides the hint once the conflict is cleared', () => {
    const fb = setup();
    fb._updateSyncUI();
    globalThis.fbGetSyncConflict = vi.fn(() => null);

    fb._updateSyncUI(1700000000000);

    expect(statusEl().textContent).toBe('sidebar.sync.status.syncedAt');
    expect(statusEl().classList.contains('is-conflict')).toBe(false);
    expect(hintEl().classList.contains('hidden')).toBe(true);

  });

  it('keeps the hint hidden when signed out', () => {
    const fb = setup();
    globalThis.fbIsSignedIn = vi.fn(() => false);

    fb._updateSyncUI();

    expect(statusEl().textContent).toBe('');
    expect(statusEl().classList.contains('is-conflict')).toBe(false);
    expect(hintEl().classList.contains('hidden')).toBe(true);
  });

  // Stage 4 Task 2 (A2-7): the import ask and 「暂不同步」 have their own status line, hint and badge
  // label; the badge follows the hint's visibility rule (Task 1 review ruling).
  const badgeEl = () => document.getElementById('sync-alert-badge');
  it.each([
    ['a conflict', { kind: 'conflict', isAccountSwitch: false },
      'sidebar.sync.status.conflict', 'sidebar.sync.conflictHint', 'sidebar.sync.alertBadgeAria'],
    ['an import ask', { kind: 'import', isAccountSwitch: false },
      'sidebar.sync.status.importPending', 'sidebar.sync.importHint', 'sidebar.sync.alertBadgeAriaImport'],
    ['an account switch\'s import ask', { kind: 'import', isAccountSwitch: true },
      'sidebar.sync.status.importPending', 'sidebar.sync.importHint', 'sidebar.sync.alertBadgeAriaImport'],
    ['a declined import ask', { kind: 'import', isAccountSwitch: false, declined: true },
      'sidebar.sync.status.declined', 'sidebar.sync.declinedHint', 'sidebar.sync.alertBadgeAriaDeclined'],
  ])('%s shows its own status line, hint and badge label', (_n, conflict, status, hint, aria) => {
    const fb = setup({ conflict });

    fb._updateSyncUI(1700000000000);

    expect(statusEl().textContent).toBe(status);
    expect(statusEl().classList.contains('is-conflict')).toBe(true);
    expect(hintEl().classList.contains('hidden')).toBe(false);
    expect(hintEl().textContent).toBe(hint);
    expect(hintEl().dataset.i18n).toBe(hint);
    expect(badgeEl().classList.contains('hidden')).toBe(false);
    expect(badgeEl().getAttribute('aria-label')).toBe(aria);
    // A language change re-applies the kind's own label, as the hint's.
    expect(badgeEl().dataset.i18nAriaLabel).toBe(aria);
  });

  it('the static badge markup carries its i18n aria key in the page and the app fixture', async () => {
    const fs = await import('node:fs');
    const { installAppDomFixture } = await import('./helpers/appDomFixture.js');
    const html = fs.readFileSync(`${process.cwd()}/newtab.html`, 'utf8');
    const pageBadge = new DOMParser().parseFromString(html, 'text/html').getElementById('sync-alert-badge');
    expect(pageBadge.dataset.i18nAriaLabel).toBe('sidebar.sync.alertBadgeAria');
    installAppDomFixture();
    expect(badgeEl().dataset.i18nAriaLabel).toBe('sidebar.sync.alertBadgeAria');
  });

  it('an unverified email hides the badge with the hint', () => {
    const fb = setup({ verified: false, conflict: { kind: 'import', isAccountSwitch: false, declined: true } });

    fb._updateSyncUI();

    expect(hintEl().classList.contains('hidden')).toBe(true);
    expect(badgeEl().classList.contains('hidden')).toBe(true);
  });
});
