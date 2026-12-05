// Firebase REST API integration — no SDK required.
//
// The FB_API_KEY below is a public Web API key. Per Google's design, Web
// apiKeys are project identifiers, NOT secrets — they ship in every Firebase
// Web app's JS bundle. Real security is enforced server-side via:
//   - Firestore Security Rules (per-uid isolation + email_verified check)
//   - Cloud Quotas (daily caps on Identity Toolkit & Firestore)
//   - Email verification (required before any read/write)
//
// Fork users wanting to self-host: replace both constants below with values
// from your own Firebase project (Console → Project settings → General).

const FB_API_KEY = 'AIzaSyBtwj6EF347eJQS6W1WBdnXOB3LellcT1A';
const FB_PROJECT_ID = 'mainpage-ext';
// The cloud baseline (the raw Firestore updateTime the local state is based
// on, spec §3.1), the baseline account and the synced cid are the store's sync
// view: firebase.js reads them only through LithiumStore.readSyncView and
// writes them only through LithiumStore.updateSync / replace (stage 2 Task 14).
// The baseline account is written after every successful pull/upload and kept
// across sign-out so the next sign-in can tell whether the local data belongs
// to a previous account.
// Conservative pre-check against Firestore's 100KB per-document rule limit.
// Measured in UTF-16 code units (body.length) per plan ruling R3: CJK-heavy
// payloads may under-count bytes and then fall through to the server's 403,
// which keeps the session and shows the dedicated toast as a backstop.
const FB_PAYLOAD_MAX_BYTES = 90000;
// The cloud document format this build writes and reads (spec §8.4, D25). A
// document without the field is version 1 (1.0.4 writes it back without it, §8.3).
const FB_FORMAT_VERSION = 1;
// Upper bound for one cloud request, measured until the response body has
// been read. A hung request would otherwise block every later sync step.
const FB_FETCH_TIMEOUT_MS = 20000;

// ── Auth state ──────────────────────────────────────────────

let _idToken = null;
let _tokenExpiry = 0;
let _refreshToken = null;
let _uid = null;
let _emailVerified = false;
let _email = null;
// The stored session this page's auth memory belongs to (lithium_auth.sessionId, D8), taken only
// from LithiumStore.readAuth() or an updateAuth result: the CAS value of every auth write and of
// the §8 re-read (addendum A2-2). null: no usable auth record.
let _sessionId = null;
let _baselineUid = null; // baseline account, from the store's sync view (baseUid)
// Monotonic identity counter. Bumped on every sign-out and sign-in so late
// responses (token refresh, queued upload) from a previous session can be
// detected and dropped instead of touching the new session's state. The page's
// own liveness mark, next to the stored _sessionId (A2-2): it changes on every
// reset of this page, the sessionId only with the stored session.
let _authEpoch = 0;

// Categorized sync error so callers can show different feedback per error type.
class CloudSyncError extends Error {
  constructor(code, status = 0, original = null) {
    super(original?.message || code);
    this.name = 'CloudSyncError';
    // 'network' | 'auth' | 'quota' | 'firestore' | 'not-signed-in' | 'payload-too-large'
    // | 'precondition-failed' | 'already-exists' | 'not-found' (see _isPreconditionError)
    this.code = code;
    this.status = status;
    this.original = original;
  }
}

// Runs one cloud request and reads its JSON body under a single deadline.
// Resolves to { res, data } with data = null when the body is not valid JSON.
// A timeout or a fetch failure rejects with a `network` CloudSyncError. The
// deadline is raced instead of relying on the abort alone, because a response
// body (or a test double) that ignores the signal must not hang the caller.
async function _timedFetch(url, options = {}) {
  const controller = new AbortController();
  let timer = null;
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => {
      reject(new Error(`Request timed out after ${FB_FETCH_TIMEOUT_MS}ms`));
      controller.abort();
    }, FB_FETCH_TIMEOUT_MS);
  });
  const request = (async () => {
    const res = await fetch(url, { ...options, signal: controller.signal });
    let data = null;
    try { data = await res.json(); } catch {}
    return { res, data };
  })();

  try {
    return await Promise.race([request, deadline]);
  } catch (err) {
    throw new CloudSyncError('network', 0, err);
  } finally {
    clearTimeout(timer);
  }
}

// ── Auth record (stage 3a Task 2; spec §4.5, §6.5, D8, D9) ──
// The auth state lives in the store's lithium_auth: memory mirrors
// LithiumStore.readAuth() and every write goes through LithiumStore.updateAuth
// (under the data lock, CAS on the sessionId). This file never touches the
// storage area itself.

function _authStore() {
  const store = globalThis.LithiumStore;
  return store && typeof store.readAuth === 'function' && typeof store.updateAuth === 'function' ? store : null;
}

// Mirrors an AuthView into memory. The id token survives only an unchanged
// session and account (another page's token refresh).
function _adoptAuthView(view) {
  const signedIn = !!view && view.state === 'signed-in';
  if (!signedIn || view.sessionId !== _sessionId || view.uid !== _uid) {
    _idToken = null;
    _tokenExpiry = 0;
  }
  _sessionId = view ? view.sessionId : null;
  _refreshToken = signedIn ? view.refresh : null;
  _uid = signedIn ? view.uid : null;
  _email = signedIn ? view.email : null;
  _emailVerified = signedIn && view.emailVerified === true;
}

async function _loadAuth() {
  const store = _authStore();
  if (store) _adoptAuthView(store.readAuth());
  // The baseline account comes with the sync view (_loadCloudBaseline).
}

// The lock statuses an auth write redoes, at most COMMIT_REDO_MAX more times (§4.4).
const _AUTH_REDO_STATUSES = new Set(['lock-timeout', 'lock-lost']);

function _authRedoMax() {
  const max = globalThis.LITHIUM_LOCK_PARAMS?.COMMIT_REDO_MAX;
  return Number.isInteger(max) ? max : 2;
}

// LithiumStore.updateAuth with the lock redo. A missing store is
// lock-unavailable; a throwing call is logged and write-failed.
async function _writeAuth(next, options) {
  const store = _authStore();
  if (!store) return { status: 'lock-unavailable' };
  for (let attempt = 0; ; attempt += 1) {
    let r;
    try {
      r = await store.updateAuth(next, options);
    } catch (err) {
      console.warn('[firebase] auth write failed', err);
      return { status: 'write-failed' };
    }
    if (!_AUTH_REDO_STATUSES.has(r.status) || attempt >= _authRedoMax()) return r;
  }
}

// The store's unlocked re-read (A1-8: it re-reads lithium_auth whatever the
// data's state). A failure keeps the cached view.
async function _refreshStoreAuth() {
  const store = globalThis.LithiumStore;
  if (!store || typeof store.refresh !== 'function') return;
  try {
    await store.refresh();
  } catch (err) {
    console.warn('[firebase] store refresh failed', err);
  }
}

// Sign-in and sign-up after the network call succeeded (addendum A2-3). The
// previous session is reset first, so its queued work is dropped during the
// lock wait; the new auth is written with a CAS on the session this page had,
// and adopted only once the write is confirmed, as a new session: the epoch is
// bumped once more (A2-2), so a task queued during the wait (it carries the old
// sessionId) never runs against the new account.
// Throws 'session-changed' (another page signed in or out meanwhile: its
// session is followed), 'storage-read-only', or SIGN_IN_NOT_SAVED (lock or
// write failure, the store's status on `status`); the page then keeps the session it had.
async function _adoptSignIn(d, email, emailVerified) {
  if (_signOutPending) throw new Error('SIGN_OUT_PENDING');
  const expect = _sessionId;
  _resetSession();
  const r = await _writeAuth(
    { uid: d.localId, refresh: d.refreshToken, email, emailVerified },
    { expectSessionId: expect, newSession: true },
  );
  if (r.status === 'ok') {
    _resetSession();
    _sessionId = r.sessionId;
    _idToken = d.idToken;
    _tokenExpiry = Date.now() + Number(d.expiresIn) * 1000;
    _refreshToken = d.refreshToken;
    _uid = d.localId;
    _email = email;
    _emailVerified = emailVerified;
    // Final review I1: the sync view as the auth write left it (same set, under the lock), so
    // the switch decision (_needsSwitchPull) holds the stored baseline account, not a memory a
    // follower may have missed (a skipped sync event: Absent baseline, quarantine). An unread
    // view leaves the page not ready: the pull waits for the retry's read (m16).
    // Another page's sign-in or sign-out during that read was followed (final fix 2): this
    // sign-in is over, and the caller must not go on as if it held the session.
    const epoch = _authEpoch;
    _syncViewReady = false;
    await _ensureSyncViewReady();
    if (epoch !== _authEpoch) throw new Error('session-changed');
    return;
  }
  if (r.status === 'session-changed') {
    await _refreshStoreAuth();
    _followAuth(_authStore()?.readAuth());
    throw new Error('session-changed');
  }
  await _restoreAuthFromStore();
  if (r.status === 'read-only') throw new Error('storage-read-only');
  // The status stays on the error: the form words a lock refusal differently from a write failure.
  throw Object.assign(new Error('SIGN_IN_NOT_SAVED'), { status: r.status });
}

// Memory back to what the store holds after an auth write that did not land
// (a failed sign-in or sign-out): the auth, then the sync view (the reset
// dropped the in-memory baseline). Dirty edits are scheduled by the caller.
async function _restoreAuthFromStore() {
  const store = _authStore();
  if (store) _adoptAuthView(store.readAuth());
  const epoch = _authEpoch;
  const seq = _syncViewSeq;
  const r = await _readSyncViewResult();
  if (r.ok && r.view) {
    const overlapped = seq !== _syncViewSeq;
    _adoptSyncView(r.view, epoch);
    // The reset dropped the mirror: the pending still stored for the restored
    // session shows again. A write of the
    // in-memory view during the read is newer than it: the pending is read
    // and followed afresh, with _afterSyncEvent's own overlap check.
    if (!overlapped) _followStoredPending(r.view, r.authSessionId, epoch);
    else if (epoch === _authEpoch) await _afterSyncEvent();
  }
  _updateSyncUI();
}

// This page's sign-out while its auth write is pending (a Promise resolving
// whether the page ended signed out), else null. Meanwhile the page shows
// "signing out", guards closing (beforeunload), refuses sign-in and skips auth
// events (addendum A2-8, A2-7).
let _signOutPending = null;

function _guardUnloadDuringSignOut(event) {
  event.preventDefault();
  event.returnValue = '';
}

// Sign-out and the end of an account deletion (addendum A2-8). The session
// reset stays the first, synchronous step (_clearAuth also runs inside a sync
// task, ruling R-FIN5 (i)): late responses of the old session become no-ops,
// queued tasks, the debounce and the pending conflict are dropped. Memory holds
// no credentials from then on, but the page shows "signing out" until the
// store confirms the write: ONE updateAuth writes the signed-out record and
// the Unknown baseline under the data lock (CAS on expectSessionId), then
// removes the legacy auth keys. Results:
//  - ok: signed out;
//  - session-changed: another page signed in or out first; its state is
//    followed;
//  - read-only / lock-unavailable (nothing was written): restored;
//  - write-failed, write-unknown, the lock redo exhausted: the store re-reads
//    the auth record (review I3): signed out there counts as done, otherwise
//    restored;
//  - in either failure row, a stored signed-in session other than
//    expectSessionId (another page signed in meanwhile) is followed like
//    session-changed, never restored.
// A restore re-adopts the stored session (storage still says signed in, so a
// reload revives nothing that memory had not) and re-schedules dirty edits
// (review m10). What the user is told: _signOutToast.
// reason 'expired': the automatic sign-out of a fatal token refresh (A2-5),
// which the user never asked for (final review m3).
// Resolves whether the page ended signed out. A second call while one is
// pending joins it.
function _clearAuth({ expectSessionId = _sessionId, reason = 'user' } = {}) {
  if (_signOutPending) return _signOutPending;
  _resetSession();
  // A signed-out page has no sync view read to retry; the next
  // sign-in reads it again (_adoptSignIn, _afterFollowedSignIn), and a restored
  // sign-out does so below.
  _clearSyncViewRetry();
  _idToken = null;
  _tokenExpiry = 0;
  _refreshToken = null;
  _uid = null;
  _emailVerified = false;
  _email = null;
  _clearVerifyPane();
  // The sync baseline account and the synced cid are kept across sign-out
  // (_needsSwitchPull tells the next sign-in that the local data belongs to
  // this account); the store flags the stored baseline Unknown with the auth.
  _lastSyncDisplayTs = 0;
  let restored = false;
  const pending = (async () => {
    const out = await _signOutWrite(expectSessionId);
    _signOutToast(out, { expired: reason === 'expired' });
    restored = out.restored;
    return out.signedOut;
  })();
  _signOutPending = pending.finally(() => {
    _signOutPending = null;
    globalThis.removeEventListener?.('beforeunload', _guardUnloadDuringSignOut);
    // Auth events were skipped while pending: one that landed between this
    // page's write and now (another page's sign-in after an ok sign-out) is
    // followed here; the same session is a no-op.
    _followAuth(_authStore()?.readAuth());
    _updateSyncUI();
    // Only edits of the restored session (never another page's new one).
    if (restored && fbIsSignedIn() && _sessionId === expectSessionId) {
      if (!_syncViewReady) _ensureSyncViewReady();
      if (_isDirty()) scheduleSyncToCloud();
    }
  });
  globalThis.addEventListener?.('beforeunload', _guardUnloadDuringSignOut);
  // R-FIN5 (i), revised by A2-8: refreshed before the lock wait, as "signing out".
  _updateSyncUI();
  return _signOutPending;
}

// The pending verification address belongs to the session being torn down:
// drop it and blank the pane so a later language re-render cannot revive it.
function _clearVerifyPane() {
  _pendingVerifyEmail = '';
  const verifyTargetEl = document.getElementById('verify-email-target');
  if (verifyTargetEl) verifyTargetEl.textContent = '';
}

// Resolves { signedOut, restored, followed } (followed: another page's state
// was followed, see _clearAuth's rows). Tells the user nothing (_signOutToast).
async function _signOutWrite(expectSessionId) {
  const r = await _writeAuth({ signedOut: true }, { expectSessionId, newSession: true });
  if (r.status === 'ok') {
    _sessionId = r.sessionId;
    return { signedOut: true, restored: false, followed: false };
  }
  const store = _authStore();
  if (r.status === 'session-changed') return _signOutFollowOther(store);
  if (r.status !== 'read-only' && r.status !== 'lock-unavailable') {
    await _refreshStoreAuth();
    const view = store?.readAuth();
    if (view && view.state === 'signed-out') {
      _adoptAuthView(view);
      return { signedOut: true, restored: false, followed: false };
    }
  }
  // Another page signed in meanwhile (its event was skipped while pending):
  // never "restore" into its session; follow it as session-changed.
  const stored = store?.readAuth();
  if (stored && stored.state === 'signed-in' && stored.sessionId !== expectSessionId) {
    return _signOutFollowOther(store, { refreshed: true });
  }
  console.warn('[firebase] sign-out was not written:', r.status);
  await _restoreAuthFromStore();
  // The restore re-adopts what storage holds, which may already be signed out
  // (another page's sign-out, its event skipped while pending): not restored.
  return { signedOut: !fbIsSignedIn(), restored: fbIsSignedIn(), followed: false };
}

// The sign-out met another page's session: follow it (not a restore).
async function _signOutFollowOther(store, { refreshed = false } = {}) {
  if (!refreshed) await _refreshStoreAuth();
  _followAuth(store?.readAuth(), { force: true });
  return { signedOut: !fbIsSignedIn(), restored: false, followed: true };
}

// What a settled sign-out tells the user (final review m2, m3), by how it
// ended:
//  - the user's sign-out: another page's state followed -> sessionChanged;
//    restored (still signed in) -> signOutFailed; signed out -> nothing;
//  - an expired session (fatal refresh, never asked for): signed out, however
//    -> sessionExpired; restored -> syncAuthFailed (the session is dead, sign
//    in again); another page's signed-in session followed -> nothing (an
//    ordinary D9 follow).
function _signOutToast({ signedOut, restored, followed }, { expired }) {
  if (expired) {
    if (signedOut) _toast('store.toast.sessionExpired', 'error');
    else if (restored) _toast('toast.syncAuthFailed', 'error');
    return;
  }
  if (followed) _toast('store.toast.sessionChanged', 'error');
  else if (restored) _toast('store.toast.signOutFailed', 'error');
}

function _toast(key, kind) {
  if (typeof showToast === 'function') showToast(t(key), kind);
}

// D9 (addendum A2-7): follows the stored auth after another page's write (or
// the store's re-read after a load or recovery), synchronously:
//  - the same session: only the cached credentials and the display (another
//    page's token refresh or verification);
//  - signed out or another session: this page's session ends first
//    (_resetSession, as _clearAuth), the conflict dialog closes, the verify
//    pane is cleared, then the stored state is adopted; a new session pulls
//    once the page is visible (the full first-pull rules are stage 3b's).
// Skipped while this page's own sign-out is pending: _signOutWrite settles it
// (`force` is that settling call).
function _followAuth(view, { force = false } = {}) {
  if (!view || (_signOutPending && !force)) return;
  const signedIn = view.state === 'signed-in';
  if (signedIn && fbIsSignedIn() && view.sessionId === _sessionId && view.uid === _uid) {
    const verifiedChanged = (view.emailVerified === true) !== _emailVerified;
    _adoptAuthView(view);
    if (verifiedChanged) _updateSyncUI();
    return;
  }
  if (!signedIn && !fbIsSignedIn()) {
    _sessionId = view.sessionId;
    return;
  }
  _resetSession();
  _adoptAuthView(view);
  _clearVerifyPane();
  _lastSyncDisplayTs = 0;
  _updateSyncUI();
  if (signedIn) {
    _afterFollowedSignIn(_authEpoch).catch((err) => console.error('[firebase] following a sign-in failed', err));
  }
}

// The followed session's sync view, read as _adoptSignIn does (final fix 2): the page is not
// ready until a read succeeds (m16), so a failed read never leaves a pull deciding the switch
// from this page's memory; the pull then waits as a pending pull for the retry's read. The
// read shows the adopted baseline's time (_loadCloudBaseline).
// A hidden page goes on to _pullAfterSignIn too: it records the
// pull as pending, and the page pulls once it is shown.
async function _afterFollowedSignIn(epoch) {
  _syncViewReady = false;
  await _ensureSyncViewReady();
  if (epoch !== _authEpoch) return;
  if (!fbIsEmailVerified()) return;
  await _pullAfterSignIn({ trigger: 'follow' });
}

// ── Token management ─────────────────────────────────────────

// In-flight refresh request (Promise | null). Concurrent _getToken() callers
// share this promise instead of racing: two parallel refreshes would both
// write _idToken/_refreshToken, and the later response could overwrite the
// newer token with a stale one.
let _tokenInFlight = null;

// The refresh failures that end the session (addendum A2-5; Firebase Auth REST
// "Exchange a refresh token for an ID token" error codes, checked 2026-12-03,
// plus INVALID_GRANT). Matched exactly against the code that leads the error
// message: INVALID_GRANT_TYPE (a malformed request) does not sign out.
const FB_REFRESH_FATAL_CODES = new Set([
  'TOKEN_EXPIRED', 'USER_DISABLED', 'USER_NOT_FOUND', 'INVALID_REFRESH_TOKEN', 'INVALID_GRANT',
]);

function _refreshErrorCode(msg) {
  const m = /^[A-Z_]+/.exec(typeof msg === 'string' ? msg : '');
  return m ? m[0] : '';
}

// Runs the actual refresh request. Callers must go through _getToken(), which
// deduplicates concurrent calls.
async function _doRefreshToken() {
  // Capture the identity this refresh belongs to. A response that lands after
  // a sign-out/sign-in must never touch the new session's state — otherwise a
  // late refresh would revive the signed-out account (and its uid). Both the
  // page's epoch and the stored session it was started under (A2-2, A2-4).
  const epoch = _authEpoch;
  const sessionId = _sessionId;
  const sent = _refreshToken;
  const current = () => epoch === _authEpoch && sessionId === _sessionId;

  // A timeout rejects with `network` before any auth state is touched, so a
  // hung refresh never signs the user out.
  const { res, data: body } = await _timedFetch(
    `https://securetoken.googleapis.com/v1/token?key=${FB_API_KEY}`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ grant_type: 'refresh_token', refresh_token: _refreshToken }),
      cache: 'no-store',
    }
  );
  const data = body || {};

  if (!res.ok) {
    const msg = data.error?.message || '';
    const fatal = res.status === 400 && FB_REFRESH_FATAL_CODES.has(_refreshErrorCode(msg));
    if (fatal || res.status === 401 || res.status === 403) {
      // The identity already changed: this failure belongs to the previous
      // session, so leave the new session's auth state untouched.
      if (!current()) return null;
      await _clearAuth({ expectSessionId: sessionId, reason: 'expired' });
      throw new CloudSyncError('auth', res.status, new Error(msg));
    }
    if (res.status === 429) {
      throw new CloudSyncError('quota', res.status, new Error(msg));
    }
    if (res.status >= 500) {
      throw new CloudSyncError('network', res.status, new Error(msg));
    }
    throw new CloudSyncError('auth', res.status, new Error(msg));
  }

  if (!current()) return null;
  const uid = data.user_id || _uid;
  const adopt = () => {
    _idToken = data.id_token;
    _tokenExpiry = Date.now() + (Number(data.expires_in) || 3600) * 1000;
    _refreshToken = data.refresh_token;
    _uid = uid;
    return _idToken;
  };
  // A2-4: the usual response keeps the refresh token (an in-memory equality,
  // nothing is logged or stored): no store write, so no data lock that would
  // hold every sync for up to a lock wait. The id token is taken only while
  // the stored session is still the one this refresh started under.
  if (data.refresh_token === sent && uid === _uid) {
    // Without an auth store (firebase.js loaded alone) there is no stored
    // session to compare.
    const stored = _authStore();
    if (stored && stored.readAuth().sessionId !== sessionId) return null;
    return adopt();
  }
  // A rotated token is written with a CAS on that session (D8): another page's
  // sign-out or sign-in meanwhile discards it (the cross-tab revival, K4).
  const r = await _writeAuth(
    // emailVerified omitted: the stored flag is kept (a verification another page stored that
    // this page has not followed yet is not reset; final review m5).
    { uid, refresh: data.refresh_token, email: _email },
    { expectSessionId: sessionId, newSession: false },
  );
  if (!current() || r.status === 'session-changed') return null;
  // ok / unchanged: stored. read-only or a lock / write failure: memory only
  // (the next refresh, or this page's next auth write, stores it).
  if (r.status !== 'ok' && r.status !== 'unchanged') console.warn('[firebase] refreshed token kept in memory only:', r.status);
  return adopt();
}

async function _getToken() {
  if (_idToken && Date.now() < _tokenExpiry - 60000) return _idToken;
  if (!_refreshToken) return null;
  if (_tokenInFlight) return _tokenInFlight;

  // Cleared once the shared request settles, success or failure: a rejected
  // refresh must not poison later attempts.
  _tokenInFlight = _doRefreshToken().finally(() => { _tokenInFlight = null; });
  return _tokenInFlight;
}

// ── Public auth ──────────────────────────────────────────────

function _parseEmailVerifiedFromToken(jwt) {
  try {
    const payload = jwt.split('.')[1];
    const decoded = JSON.parse(atob(payload.replace(/-/g, '+').replace(/_/g, '/')));
    return !!decoded.email_verified;
  } catch { return false; }
}

async function fbSignIn(email, password) {
  const res = await fetch(
    `https://identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=${FB_API_KEY}`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, password, returnSecureToken: true }),
    }
  );
  const d = await res.json();
  if (!res.ok) throw new Error(d.error?.message || 'LOGIN_FAILED');
  // A new identity invalidates in-flight and queued work from the previous
  // session (_adoptSignIn).
  await _adoptSignIn(d, email, _parseEmailVerifiedFromToken(d.idToken));
}

async function fbSignUp(email, password) {
  const res = await fetch(
    `https://identitytoolkit.googleapis.com/v1/accounts:signUp?key=${FB_API_KEY}`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, password, returnSecureToken: true }),
    }
  );
  const d = await res.json();
  if (!res.ok) throw new Error(d.error?.message || 'SIGNUP_FAILED');
  await _adoptSignIn(d, email, false);
  await fbSendEmailVerification();
}

// Firebase Auth ships a complete password-reset flow: we just trigger the
// email via sendOobCode (PASSWORD_RESET), and Firebase hosts the landing
// page where the user enters a new password + verifies the token. No
// custom backend or reset page needed on our side.
async function fbSendPasswordReset(email) {
  const res = await fetch(
    `https://identitytoolkit.googleapis.com/v1/accounts:sendOobCode?key=${FB_API_KEY}`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ requestType: 'PASSWORD_RESET', email }),
    }
  );
  const d = await res.json();
  if (!res.ok) throw new Error(d.error?.message || 'SEND_PASSWORD_RESET_FAILED');
}

async function fbSendEmailVerification() {
  const token = await _getToken();
  if (!token) throw new Error('NOT_SIGNED_IN');
  const res = await fetch(
    `https://identitytoolkit.googleapis.com/v1/accounts:sendOobCode?key=${FB_API_KEY}`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ requestType: 'VERIFY_EMAIL', idToken: token }),
    }
  );
  const d = await res.json();
  if (!res.ok) throw new Error(d.error?.message || 'SEND_VERIFICATION_FAILED');
}

// Polls Firebase for the latest email_verified flag. Returns true if verified.
// Also forces a fresh idToken so subsequent Firestore requests carry the new claim.
async function fbRefreshEmailVerifiedStatus() {
  const token = await _getToken();
  if (!token) return false;
  const res = await fetch(
    `https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=${FB_API_KEY}`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ idToken: token }),
    }
  );
  if (!res.ok) return _emailVerified;
  const d = await res.json();
  const verified = !!d.users?.[0]?.emailVerified;
  if (verified !== _emailVerified) {
    // Stored in the same session (A2-9); another page's sign-out or sign-in
    // meanwhile drops the answer.
    const epoch = _authEpoch;
    const sessionId = _sessionId;
    const r = await _writeAuth(
      { uid: _uid, refresh: _refreshToken, email: _email, emailVerified: verified },
      { expectSessionId: sessionId, newSession: false },
    );
    if (epoch !== _authEpoch || sessionId !== _sessionId || r.status === 'session-changed') return false;
    if (r.status !== 'ok' && r.status !== 'unchanged') console.warn('[firebase] email verification kept in memory only:', r.status);
    _emailVerified = verified;
  }
  if (verified) {
    // Refresh token so the JWT carries email_verified=true for Firestore rules
    _idToken = null;
    _tokenExpiry = 0;
    await _getToken();
  }
  return verified;
}

async function fbSignOut() {
  await _clearAuth();
  _updateSyncUI();
}

// Delete the user's cloud data and Firebase account permanently, as an
// executor task (spec §5.1). Queueing it drops every not-started task
// (session-changed) and sets the deleting flag; while the flag is set no task
// may upload, above all no exists=false import that would recreate the
// document before it is deleted (the dequeue guard, step 2, and _pushCore's
// I4 block). Any task result other than a completed run rejects.
async function fbDeleteAccount() {
  // From the signed-in check to setting the flag is one synchronous block
  // (no await): a signed-out caller never sets the flag or queues anything.
  if (!fbIsSignedIn()) throw new Error('NOT_SIGNED_IN');
  // Addendum A delete-account row (review I7, ruling F12): a read-only page (any stage-2 reason:
  // read-failed, page-failed, lock-unavailable, unsupported-schema) is refused before the queue is
  // touched or the flag is set. A load whose initialization is still pending is refused the
  // same way, checked first (stage 2 Task 13b; _handleDeleteAccount maps both reasons).
  if (_storeInitializing()) throw new Error('store-initializing');
  if (_storeReadOnly()) throw new Error('storage-read-only');
  _accountDeleting = true;
  _dropQueuedSyncTasks('session-changed');
  clearTimeout(_syncTimer);
  _syncTimer = null;
  try {
    const r = await _enqueueSync({ kind: 'delete-account', auto: false, manual: true, run: _deleteAccountTask });
    if (r?.reason) throw new Error(r.reason === 'session-changed' ? 'DELETE_ACCOUNT_FAILED' : r.reason);
  } finally {
    // Cleared on success and on failure. The guaranteed property: while the
    // flag is set, no PATCH is sent and nothing is imported. Whether a task
    // queued during a failed deletion is still dequeued under the flag
    // depends on microtask order and is not relied on: once the flag is
    // cleared it runs through the normal guards, and any PATCH it sends
    // still carries a precondition. After a partial failure (document
    // deleted, account kept) that is the import along the normal Absent path
    // the spec allows (§5.1): the data comes back, the safe direction.
    _accountDeleting = false;
  }
}

// Deletion task body. Firestore side is best-effort: a missing document,
// rejecting rules (e.g. unverified email) or a timeout only warn, and the
// auth account is deleted anyway. Continuing after a DELETE timeout can at
// worst leave an orphaned document behind; it never overwrites any data.
// Resolves {} on success; errors reject (the UI shows the message).
async function _deleteAccountTask(ctx) {
  const token = await _getToken();
  if (!ctx.alive()) return { reason: 'session-changed' };
  if (!token) throw new Error('NOT_SIGNED_IN');

  // 1. Delete Firestore data (best-effort)
  if (_uid) {
    try {
      await _timedFetch(_docUrl(), {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${token}` },
      });
    } catch (e) {
      console.warn('Firestore data deletion failed (continuing):', e);
    }
  }

  // 2. Delete the Auth account; the body is read inside the request's
  // timeout (a timeout rejects with `network`).
  const { res, data } = await _timedFetch(
    `https://identitytoolkit.googleapis.com/v1/accounts:delete?key=${FB_API_KEY}`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ idToken: token }),
    }
  );
  if (!res.ok) throw new Error(data?.error?.message || 'DELETE_ACCOUNT_FAILED');

  // 3. Clear local auth state, unless the session already ended meanwhile
  // (a sign-out, or a sign-in this must not tear down).
  if (ctx.alive()) await _clearAuth({ expectSessionId: ctx.sessionId });
  return {};
}

function fbIsSignedIn() { return !!_refreshToken; }
function fbIsEmailVerified() { return !!_emailVerified; }
function fbGetEmail() { return _email; }

function _rfc3339ToMs(value) {
  if (!value || typeof value !== 'string') return 0;
  const trimmed = value.replace(/\.(\d{3})\d*Z$/, '.$1Z');
  const d = new Date(trimmed);
  return Number.isFinite(d.getTime()) ? d.getTime() : 0;
}

// ── Cloud baseline (spec §3.1) ──────────────────────────────
//
// Baseline = { kind: 'unknown' } | { kind: 'absent' }
//          | { kind: 'known', raw: string, ns: bigint }
// The raw string is kept verbatim (it is what a precondition sends); all
// comparisons go through its nanosecond value as a BigInt.

const UPDATE_TIME_RE = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d{1,9}))?Z$/;

// Nanoseconds since the epoch for a Firestore updateTime, or null when the
// value is not a Z-offset RFC 3339 timestamp with at most 9 fractional digits.
function _parseUpdateTimeNs(raw) {
  if (typeof raw !== 'string') return null;
  const m = UPDATE_TIME_RE.exec(raw);
  if (!m) return null;
  const secondsMs = Date.parse(`${m[1]}Z`);
  if (!Number.isFinite(secondsMs)) return null;
  const fraction = (m[2] || '').padEnd(9, '0');
  return BigInt(secondsMs) * 1000000n + BigInt(fraction);
}

// Milliseconds for a raw updateTime (display and the ms key); 0 if unparsable.
function _updateTimeToMs(raw) {
  const ns = _parseUpdateTimeNs(raw);
  return ns === null ? 0 : Number(ns / 1000000n);
}

// Same instant in nanoseconds; an unparsable side never compares equal.
function _sameUpdateTime(a, b) {
  const na = _parseUpdateTimeNs(a);
  const nb = _parseUpdateTimeNs(b);
  return na !== null && nb !== null && na === nb;
}

function _knownBaseline(raw) {
  const ns = _parseUpdateTimeNs(raw);
  return ns === null ? null : { kind: 'known', raw, ns };
}

// The in-memory baseline for a store sync view's baseline (ruling F9: the
// store already reads a flagged or ms-only baseline as Unknown; this side only
// looks at the kind). A Known raw string that does not parse is Unknown too.
function _baselineFromView(viewBaseline) {
  if (viewBaseline && viewBaseline.kind === 'absent') return { kind: 'absent' };
  if (viewBaseline && viewBaseline.kind === 'known') return _knownBaseline(viewBaseline.raw) || { kind: 'unknown' };
  return { kind: 'unknown' };
}

// The store's sync view in the shape a store write expects.
function _baselineToView(baseline) {
  return baseline.kind === 'known' ? { kind: 'known', raw: baseline.raw } : { kind: baseline.kind };
}

// Mirrors a sync view read from (or written through) the store into memory:
// the baseline, its ms, the baseline account and the synced cid. A session
// reset since `epoch` keeps the new session's Unknown baseline in memory
// instead of the previous account's (the store write itself went through).
function _adoptSyncView(view, epoch = _authEpoch) {
  if (epoch !== _authEpoch) return;
  _syncViewSeq += 1;
  _cloudBaseline = _baselineFromView(view.baseline);
  _lastCloudTs = _cloudBaseline.kind === 'known' ? _updateTimeToMs(_cloudBaseline.raw) : 0;
  _baselineUid = view.baseUid || null;
  _syncedCid = view.syncedCid || null;
}

// The store's sync view (stage 2 ruling F8): the baseline, the baseline
// account and the synced cid, read fresh, with the sessionId of the auth
// record in the same read (A2-6). Resolves { ok: true, view, authSessionId },
// { ok: false } when the read failed, or { ok: true, view: null } without a
// store (unit tests of firebase.js alone).
async function _readSyncViewResult() {
  const store = globalThis.LithiumStore;
  if (!store || typeof store.readSyncView !== 'function') return { ok: true, view: null, authSessionId: null };
  try {
    const read = await store.readSyncView();
    return { ok: true, view: read.view, authSessionId: read.authSessionId ?? null };
  } catch (err) {
    return { ok: false, err };
  }
}

// The view, or null (no store, or the read failed: callers keep what they had).
async function _readSyncView() {
  const r = await _readSyncViewResult();
  return r.ok ? r.view : null;
}

// A2-6: a view read under the session this page holds (an R-DC adoption
// without the lock never takes a view another page wrote for a session this
// page has not followed yet).
function _readUnderOwnSession(r) {
  return !!r && r.ok && !!r.view && r.authSessionId === _sessionId;
}

// fbInit's baseline load, through the store's sync view (ruling F8).
// Readiness gate (S-L5, review m16): until this read succeeds no sync task
// runs (_dequeueGuard: storage-unavailable) and the store's data / sync events
// are only noted (_rejudgeAfterReady), then judged once it does. A read that
// throws leaves the page not ready; it is retried (ruling R-T13f) on the
// store's next status event, on a deferred data / sync event, before a manual
// sync or pull, and on a bounded backoff timer (_ensureSyncViewReady). Without
// a store the page is ready with the in-memory defaults.
// A read in flight across a session change may show the previous session's
// baseline: it is dropped and the view read again, at most
// FB_SYNC_VIEW_READ_ATTEMPTS reads in all; a read overtaken every time counts
// as a failed read.
// A sync event that arrived while the page was not ready (another page's write
// during this read) is judged once the read succeeds.
const FB_SYNC_VIEW_READ_ATTEMPTS = 3;

async function _loadCloudBaseline() {
  let r = { ok: false, err: new Error('the session changed during every sync view read') };
  for (let attempt = 0; attempt < FB_SYNC_VIEW_READ_ATTEMPTS; attempt += 1) {
    const epoch = _authEpoch;
    const read = await _readSyncViewResult();
    if (epoch === _authEpoch) {
      r = read;
      break;
    }
  }
  if (!r.ok) {
    console.warn('[firebase] the sync view could not be read; sync waits for it:', r.err);
    _syncViewReady = false;
    _armSyncViewRetry();
    return _cloudBaseline;
  }
  if (r.view) {
    _adoptSyncView(r.view);
    // A pending stored for this session shows at once (the sidebar and the
    // pill; no dialog opens: only the page whose task wrote it opens one).
    _followStoredPending(r.view, r.authSessionId, _authEpoch);
  }
  _syncViewReady = true;
  _clearSyncViewRetry();
  _showAdoptedSyncTime();
  if (_syncEventWhileNotReady) {
    _syncEventWhileNotReady = false;
    _afterSyncEvent().catch((err) => console.error('[firebase] sync view handling failed', err));
  }
  if (_rejudgeAfterReady) {
    _rejudgeAfterReady = false;
    if (_isDirty()) scheduleSyncToCloud();
  }
  // fbInit being ready is a re-landing decision point.
  _maybeReland();
  return _cloudBaseline;
}

// The time a page shows for a sync view it adopted without a sync of its own (startup, a
// followed sign-in, another page's upload or landing): the adopted Known baseline's, as a
// reload shows (fbInit). The display only moves to a Known time: an Unknown baseline keeps
// what is shown, and a page that followed a new session shows "syncing" until one is adopted
// (final fix 2: a follower whose pull was skipped, deferred or found nothing to do otherwise
// showed "syncing" until reloaded).
// Only the signed-in account's baseline has a time to show: another account's Known
// baseline (reachable only over frozen data) keeps what is shown.
function _showAdoptedSyncTime() {
  const ts = _adoptedSyncTime();
  _updateSyncUI(ts > 0 ? ts : undefined);
}

// The time of the adopted baseline when it is this account's, else 0.
function _adoptedSyncTime() {
  return _lastCloudTs > 0 && !!_uid && _baselineUid === _uid ? _lastCloudTs : 0;
}

// Single-flight retry of a failed sync view read (rulings R-T13f): resolves
// true once ready. A success runs what the gate held back (_afterSyncReady).
let _syncViewReading = null;

function _ensureSyncViewReady() {
  if (_syncViewReady) return Promise.resolve(true);
  if (!_syncViewReading) {
    _syncViewReading = _loadCloudBaseline()
      .then(() => {
        if (_syncViewReady) _afterSyncReady();
        // Not ready although this read succeeded: readiness was dropped (a followed sign-in, a
        // sign-in's re-read) after the read resolved but before this hop ran, and the success
        // cleared the retry timer. Re-arm it so the page never waits without one (final fix 3, N2).
        else _armSyncViewRetry();
        return _syncViewReady;
      })
      .catch((err) => {
        console.error('[firebase] sync view retry failed', err);
        return false;
      })
      .finally(() => { _syncViewReading = null; });
  }
  return _syncViewReading;
}

// Bounded backoff for that retry: 2 s doubling to 60 s, until ready.
const FB_SYNC_VIEW_RETRY_MS = [2000, 4000, 8000, 16000, 32000, 60000];
let _syncViewRetryTimer = null;
let _syncViewRetryIndex = 0;
let _syncViewRetryMs = 0;

function _armSyncViewRetry() {
  if (_syncViewRetryTimer !== null) return;
  const ms = FB_SYNC_VIEW_RETRY_MS[Math.min(_syncViewRetryIndex, FB_SYNC_VIEW_RETRY_MS.length - 1)];
  _syncViewRetryIndex += 1;
  _syncViewRetryMs = ms;
  _syncViewRetryTimer = setTimeout(() => {
    _syncViewRetryTimer = null;
    _ensureSyncViewReady();
  }, ms);
}

function _clearSyncViewRetry() {
  if (_syncViewRetryTimer !== null) clearTimeout(_syncViewRetryTimer);
  _syncViewRetryTimer = null;
  _syncViewRetryIndex = 0;
}

// Bumped by every write of the in-memory sync view (_adoptSyncView, and the
// synced cid of _refreshSyncView). An adoption driven by a store event without
// the sync lock (ruling R-DC1 direction 2, the pending's mirror) reads the view first and
// gives up when anything else wrote memory meanwhile: its read may be older.
let _syncViewSeq = 0;

// Re-reads the sync view and its synced cid into memory (after a store write
// that set it, or a sync event). Resolves the fresh view, or null when
// unreadable. A failed read keeps this page's last known copy: nulling it
// would make every later scheduling check dirty until the next sync event.
// _refreshSyncViewRead resolves the whole read (_readSyncViewResult) or null.
async function _refreshSyncViewRead() {
  const epoch = _authEpoch;
  const r = await _readSyncViewResult();
  if (!r.ok || !r.view) return null;
  if (epoch === _authEpoch) {
    _syncedCid = r.view.syncedCid || null;
    _syncViewSeq += 1;
  }
  return r;
}

// The fresh synced cid (see _refreshSyncViewRead); null when unreadable, which
// the caller judges dirty.
async function _refreshSyncedCid() {
  const r = await _refreshSyncViewRead();
  return r ? r.view.syncedCid || null : null;
}

// Ruling R-DC1: the stored sync view is a Known baseline of the
// signed-in account with a synced cid. `raw`, when given, must be that very
// version (a GET's updateTime, string-equal). The pair is not always exact:
// _adoptCloudVersion without a syncedCid (the auto "unchanged" path,
// cloudEmpty) keeps the stored synced cid, and a cross-page race can store a
// newer cid with an older baseline. Such a mismatched pair's baseline is
// always OLDER than the cloud version, so it is caught either way: a PATCH on
// it fails its precondition, and a pull sees GET != stored baseline and
// compares. R-DC1 also sits after the !doc.fields branch (an empty cloud is
// never fast-forwarded).
function _viewDescribesCloud(view, raw) {
  if (!view || !view.baseline || view.baseline.kind !== 'known') return false;
  if (!_uid || view.baseUid !== _uid) return false;
  if (typeof view.syncedCid !== 'string' || !view.syncedCid) return false;
  if (!_knownBaseline(view.baseline.raw)) return false;
  return raw === undefined || view.baseline.raw === raw;
}

// The record is the stored synced one or a descendant of it.
function _isOrDescends(record, syncedCid) {
  return !!record && typeof record.cid === 'string'
    && (record.cid === syncedCid || LithiumRecords.descends(record.anc, syncedCid));
}

// Read-only view of the in-memory baseline (tests and diagnostics).
function _getCloudBaseline() {
  return { baseline: { ..._cloudBaseline }, lastCloudTs: _lastCloudTs };
}

// ── Storage re-read (spec §8) ──
// Another tab of this extension shares the extension's local storage: it may have
// signed out or switched account (lithium_auth, stored baseline Unknown) or uploaded (new
// baseline written) since this page loaded its baseline into memory.

// StorageRead = { ok: false }
//             | { ok: true, view, consistent, authCleared, sessionChanged, baselinePresent, stored }
// One fresh LithiumStore.readConsistent (one storage get, no cache; never
// readAuth()'s cache), also handed over whole as
// `consistent`: authCleared from its authPresent,
// sessionChanged when its authSessionId is not the session of `ctx` (the task
// reading it; this page's _sessionId outside a task, A2-6); stored is the
// view's baseline. The store reads a
// missing, flagged or I1-failing baseline as Unknown (ruling F9), so
// baselinePresent is "stored is not Unknown": another page's sign-out while
// memory still holds a baseline is baseline-cleared. Deliberate merge (spec
// §17 row 10, ruling F15): the old "keys present but invalid → recovery-pull"
// row reads as Unknown too and joins baseline-cleared (stop, the safer side).
async function _readSyncStorage(ctx = null) {
  const store = globalThis.LithiumStore;
  if (!store || typeof store.readConsistent !== 'function') return { ok: false };
  let c;
  try {
    c = await store.readConsistent();
  } catch {
    return { ok: false };
  }
  const stored = _baselineFromView(c.sync.baseline);
  return {
    ok: true,
    view: c.sync,
    consistent: c,
    authCleared: !c.authPresent,
    sessionChanged: !c.sessionOk(ctx ? ctx.sessionId : _sessionId),
    baselinePresent: stored.kind !== 'unknown',
    stored,
  };
}

// Absent and Absent, or Known and Known at the same nanosecond.
function _sameBaseline(a, b) {
  if (a.kind === 'absent' && b.kind === 'absent') return true;
  return a.kind === 'known' && b.kind === 'known' && a.ns === b.ns;
}

// This page's memory holds the stored sync view `view`: the
// same baseline (Unknown included), baseline account and synced cid. The
// in-flight list is not compared: another page's append of an
// unknown outcome is no baseline change.
function _memoryHoldsView(view) {
  const stored = _baselineFromView(view.baseline);
  const sameBaseline = stored.kind === 'unknown'
    ? _cloudBaseline.kind === 'unknown'
    : _sameBaseline(stored, _cloudBaseline);
  return sameBaseline && (view.baseUid || null) === _baselineUid && (view.syncedCid || null) === _syncedCid;
}

// D5c: the stored sync view of the readConsistent `c` may be
// adopted for this upload of the task's session `sessionId`: no pending of
// this session in that read (D19: another session's does not exist for this
// page), no hold (any non-null one blocks; nothing writes one yet), nothing
// quarantined, a valid baseline of the signed-in account, and the record is
// the synced one or descends from it. (The session is the caller's check on
// the same read.)
function _d5cHolds(c, sessionId) {
  return !_ownPending(c.sync, sessionId, c.authSessionId) && c.sync.hold === null && !c.quarantined
    && c.baselineValid && (c.clean || c.descends);
}

// The first rows of the §8 table, which every task checks before it lands or
// writes keys back, in this order (A2-6). Returns the skip reason, or null.
function _checkStorageForWrite(read) {
  if (!read.ok) return 'storage-unavailable';
  if (read.authCleared) return 'baseline-cleared';
  if (read.sessionChanged) return 'session-changed';
  return null;
}

// Spec §17 row 72: inside a sync task the account
// switch is judged from the task's own storage read, never from this page's
// memory: the stored baseline account is another one. The latest read of the
// task wins.
function _noteSwitching(ctx, c) {
  if (!c || !c.sync) return;
  ctx.switching = !!c.sync.baseUid && c.sync.baseUid !== _uid;
  ctx.baseUid = c.sync.baseUid || null;
}

// The task's switch judgment; outside a task (or before its first read) the
// memory one, which only decides what to schedule.
function _ctxSwitching(ctx) {
  return ctx && typeof ctx.switching === 'boolean' ? ctx.switching : _needsSwitchPull();
}

// §7.1 condition ③: the stored baseline account is not the signed-in one
// (none at all, a device that never synced, or another account), per the
// task's latest in-lock read (_noteSwitching). Its only callers (_pullCore,
// _writePending) run after that read, so there is no memory fallback; a read
// with no sync view leaves it undefined, which counts as not this account (the
// safe side: ask). An
// empty cloud then asks before anything local goes into this account.
function _ctxBaselineNotOwn(ctx) {
  return ctx.baseUid !== _uid;
}

// The record of a readConsistent result in the shape of LithiumStore.snapshot()
// (fields normalized as the store shows them), or a record with no fields when
// the stored lithium_data is not usable (the callers then refuse, as for a
// read-only one). `lossy`: the stored fields lose content when normalized (a
// record this page's store has not quarantined yet): never sent or judged.
function _recordOfConsistent(c) {
  const data = c && c.data;
  if (!data) return { fields: null, cid: null, anc: null, pristine: null, editTs: null, lossy: false };
  const n = LithiumNormalize.normalize(data.fields, 'local');
  if (n.lossy) return { fields: null, cid: data.cid, anc: data.anc, pristine: null, editTs: null, lossy: true };
  return {
    lossy: false,
    fields: n.fields,
    cid: data.cid,
    anc: data.anc,
    pristine: data.pristine === true,
    editTs: Number.isFinite(data.editTs) ? data.editTs : null,
  };
}

// The §8 table for an upload body, top to bottom, first match wins. Pure.
// mem: the in-memory baseline. exemptValueDiff (choose-local and the import
// of choose-cloud): only the cleared rows apply.
// A stored baseline that differs from memory no
// longer calls for a recovery pull here: with the sync lock held such a
// difference comes from another page's upload, which the upload's I4 block
// adopts by D5c (or sends to the recovery pull when D5c does not hold).
// Deviation (plan, preflight D3): with exemptValueDiff an Unknown in-memory
// baseline returns 'proceed' instead of 'baseline-pull' — choose-local sends
// the raw string it captured at enqueue time, so the spec's "cannot happen"
// cell is left to its caller (which then runs the baseline pull itself when
// it has no captured precondition) rather than decided here.
function _decideUploadStorage(read, mem, { exemptValueDiff = false } = {}) {
  const cleared = _checkStorageForWrite(read);
  if (cleared) return cleared;
  if (mem.kind === 'unknown') return exemptValueDiff ? 'proceed' : 'baseline-pull';
  // Baseline keys gone while memory still holds one: another tab signed out.
  // Pulling would write the keys back, so stop without any request.
  if (!read.baselinePresent) return 'baseline-cleared';
  return 'proceed';
}

// §4: the cloud is unchanged only when the GET time equals the Known baseline
// in nanoseconds. (The pre-1.0.5 ms-only state is Unknown since stage 2: the
// store's sync view reads it so, ruling F9.)
function _isCloudUnchanged(raw) {
  return _cloudBaseline.kind === 'known' && _sameUpdateTime(_cloudBaseline.raw, raw);
}

// ── Firestore helpers ────────────────────────────────────────

// Store everything as JSON strings to avoid Firestore's typed-value complexity
function _toFV(val) {
  if (val === null || val === undefined) return { nullValue: null };
  if (typeof val === 'number' && Number.isInteger(val)) return { integerValue: String(val) };
  if (typeof val === 'string') return { stringValue: val };
  return { stringValue: JSON.stringify(val) };
}

function _fromFV(fv) {
  if (!fv) return null;
  if ('nullValue' in fv) return null;
  if ('integerValue' in fv) return parseInt(fv.integerValue, 10);
  if ('stringValue' in fv) {
    const s = fv.stringValue;
    try { return JSON.parse(s); } catch { return s; }
  }
  return null;
}

function _docUrl(uid = _uid) {
  return `https://firestore.googleapis.com/v1/projects/${FB_PROJECT_ID}/databases/(default)/documents/users/${uid}/data/settings`;
}

// ── Upload preconditions (spec §3.1 I3, §5.2) ──

// The Firestore precondition for a PATCH based on `baseline`. An Unknown
// baseline has no precondition: callers establish it first (§5.3), so reaching
// this with Unknown is a programming error.
function _preconditionFromBaseline(b) {
  if (b.kind === 'known') return { updateTime: b.raw };
  if (b.kind === 'absent') return { exists: false };
  throw new Error('precondition requested for unknown baseline');
}

// Query string carrying a precondition; the raw updateTime is sent verbatim.
// Only the two well-formed shapes are accepted: anything else (no updateTime,
// undefined, a non-string or empty value) is a programming error and must
// never silently become exists=false or the literal "undefined".
function _preconditionQuery(pre) {
  if (pre && 'updateTime' in pre) {
    if (typeof pre.updateTime !== 'string' || pre.updateTime === '') {
      throw new Error('invalid precondition updateTime');
    }
    return '?currentDocument.updateTime=' + encodeURIComponent(pre.updateTime);
  }
  if (pre && pre.exists === false) return '?currentDocument.exists=false';
  throw new Error('invalid precondition');
}

// Choose-local's precondition (spec §5.2, §7.3): the cloud version recorded in
// the pending conflict, captured when the choice was queued. A 404 sends
// exists=false; an existing document (with or without fields) its raw string.
function _preconditionFromPending({ cloudState, cloudRaw }) {
  return cloudState === 'not-found' ? { exists: false } : { updateTime: cloudRaw };
}

// PATCH body for a sync snapshot (whole-document replace, no updateMask).
function _buildUploadBody(snap, now) {
  const data = {
    items: JSON.stringify(snap.items),
    engines: JSON.stringify(snap.engines),
    selected_engine: snap.selected_engine,
    clocks: JSON.stringify(snap.clocks),
    grid_columns: snap.grid_columns,
    updated_at: now, // 兼容旧客户端/UI 显示，不作为冲突判断依据
    format_version: FB_FORMAT_VERSION, // spec §8.4, D25; the Firestore rules must allow it (appendix A)
  };
  const fields = Object.fromEntries(Object.entries(data).map(([k, v]) => [k, _toFV(v)]));
  return JSON.stringify({ fields });
}

// Pure size check of an upload body, shared by _pushCore (before any request)
// and the conflict dialog's early warning. Counts characters, not bytes, with
// the same limit the push has always used.
function _isPayloadTooLarge(body) {
  return body.length > FB_PAYLOAD_MAX_BYTES;
}

// Codes of a PATCH rejected by its precondition (spec §6.1).
function _isPreconditionError(code) {
  return code === 'precondition-failed' || code === 'already-exists' || code === 'not-found';
}

async function _fsGet() {
  const token = await _getToken();
  if (!token) throw new CloudSyncError('not-signed-in', 0);

  const { res, data } = await _timedFetch(_docUrl(), {
    headers: {
      Authorization: `Bearer ${token}`,
      'Cache-Control': 'no-cache, no-store, must-revalidate',
      Pragma: 'no-cache',
    },
    cache: 'no-store',
  });

  if (res.status === 404) return null;

  if (!res.ok) {
    const { code, status } = await _parseFirestoreError(res, data, { op: 'get' });
    throw new CloudSyncError(code, status);
  }
  // A 200 whose body cannot be parsed says nothing about the document; it
  // must never be mistaken for "document absent" (null).
  if (data === null) throw new CloudSyncError('firestore', res.status);
  return data;
}

// Sends one prepared PATCH. The caller supplies the url (document plus
// precondition query), the token and the body, all taken in its I4 block
// (spec §3.1), so nothing here awaits before the request goes out.
async function _fsSet({ url, token, body }) {
  if (!token) throw new CloudSyncError('not-signed-in', 0);

  const { res, data: doc } = await _timedFetch(url, {
    method: 'PATCH',
    cache: 'no-store',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      'Cache-Control': 'no-cache, no-store, must-revalidate',
      Pragma: 'no-cache',
    },
    body,
  });

  if (!res.ok) {
    const { code, status } = await _parseFirestoreError(res, doc, { op: 'patch' });
    throw new CloudSyncError(code, status);
  }

  return doc?.updateTime || null;
}

// `body` is the already-read error body (null when unparsable): reading it is
// part of the request's timed window, see _timedFetch. `op` is the failed
// request ('get' | 'patch'): only a PATCH's NOT_FOUND is a precondition error.
async function _parseFirestoreError(res, body, { op } = {}) {
  const data = body || {};
  const msg = data.error?.message || '';
  const errStatus = data.error?.status || '';
  const status = res.status;

  if (status === 401 || status === 403 ||
      errStatus === 'UNAUTHENTICATED' ||
      errStatus === 'PERMISSION_DENIED' ||
      msg.includes('UNAUTHENTICATED') ||
      msg.includes('PERMISSION_DENIED')) {
    // The request was rejected. Force a token refresh before deciding: a
    // refresh that still succeeds means the credentials are fine and the
    // write was refused by the rules (e.g. the 100KB document limit) — the
    // session must survive that. Only a refresh that itself fails (or that
    // has no refresh token left) proves the login is dead.
    _idToken = null;
    _tokenExpiry = 0;
    try {
      const token = await _getToken();
      if (!token) {
        // _getToken returns null when there is no refresh token at all (signed
        // out already: nothing to clear) or when the refresh lost its identity
        // race (a new session has taken over).
        return { code: 'auth', status };
      }
      return { code: 'firestore', status };
    } catch (e) {
      // _getToken clears auth itself for fatal refresh failures. Keep the
      // failure kind (network is retryable, quota has its own toast) and fall
      // back to auth for everything else.
      return { code: e?.code || 'auth', status };
    }
  }
  if (status === 429 ||
      errStatus === 'RESOURCE_EXHAUSTED' ||
      msg.includes('QUOTA_EXCEEDED') ||
      msg.includes('RESOURCE_EXHAUSTED')) {
    return { code: 'quota', status };
  }
  // Precondition failures (spec §6.1) are told apart by error.status only:
  // HTTP 400 is also INVALID_ARGUMENT, and 409 is also ABORTED.
  if (errStatus === 'FAILED_PRECONDITION') return { code: 'precondition-failed', status };
  if (errStatus === 'ALREADY_EXISTS') return { code: 'already-exists', status };
  if (op === 'patch' && errStatus === 'NOT_FOUND') return { code: 'not-found', status };
  return { code: 'firestore', status };
}

// ── Sync ────────────────────────────────────────────────────

let _syncTimer = null;
let _syncQueue = [];      // not-started sync tasks, in run order
let _syncCurrent = null;  // the running sync task, or null
let _cloudBaseline = { kind: 'unknown' }; // see _adoptSyncView
// Ms of the Known baseline; 0 for Absent/Unknown.
let _lastCloudTs = 0;
// The sync view's syncedCid as last read or written by this page (spec §4.6):
// the cid of the record the cloud is known to hold. Dirtiness is the current
// record's cid against it (_isDirty). Decisions that land over the local state
// re-read it fresh (_refreshSyncedCid); this copy serves the synchronous
// scheduling checks and follows the store's sync events.
let _syncedCid = null;
// D29 fork events: _forkSeq counts those seen; _forkComparedSeq is the count as
// of the snapshot of the last pull that compared (or found the cloud empty).
// A fork not yet covered (_forkSeq !== _forkComparedSeq) makes uploads compare.
let _forkSeq = 0;
let _forkComparedSeq = 0;
// _syncState and _lastSyncError are consumed by _updateSyncUI in Task 3.
let _syncState = 'idle';  // 'idle' | 'uploading' | 'downloading' | 'error'
let _lastSyncError = null;
// Code of the last failed automatic upload, used to suppress a repeated
// payload-too-large toast while the user keeps editing. Reset on success.
let _lastAutoUploadErrorCode = null;
// Conflict state: set when a pull detects that the local (dirty) state differs
// from the signed-in account's cloud snapshot. While set, automatic uploads are
// paused so the stale local state is never PATCHed over the cloud until the
// user resolves the conflict (Tasks 4/5).
let _conflictPending = null;
// True while an account deletion runs: no upload may (re)create the document.
// Set and cleared by fbDeleteAccount; checked by the dequeue guard
// (_dequeueGuard, spec §7.3 step 2) and again in _pushCore's I4 block, since
// a deletion can start while an upload task is already running.
let _accountDeleting = false;
// True once this session's pull read a cloud document of a format_version
// higher than this build's (or an unreadable one): sync is paused, nothing is
// landed or uploaded (spec §6.5, D25). Memory only: cleared by
// _resetSession, judged again after a reload; a pull that reads a supported
// version again lifts it.
let _cloudFormatTooNew = false;
// In-flight list (spec §3.2, §6.3, D16): lithium_sync.inflight =
// null | [{ uid, payloadHash, cidAtStart }], at most LithiumRecords.INFLIGHT_MAX entries, oldest
// first. Every upload appends its entry in the write right before its PATCH (_pushCore segment 1),
// so a PATCH whose outcome stays unknown (timeout, network failure, malformed response) — or whose
// bookkeeping after success could not be written — is still on record, on every page of the
// profile and across a reload. A later pull that finds exactly such a payload in the cloud adopts
// it as our own write instead of comparing it (_inflightHit). Recognition only: the list never
// blocks, delays or redirects an upload and never adds a GET. Cleared as a whole, in the same write,
// by an upload's success, a hit, a landing, an _afterLocalChanged adoption, "start blank" and a
// sign-out; a definite rejection leaves it as it is. More than three uploads
// of unknown outcome in a row drop the oldest entry: if that one lands late it is compared as
// another device's write (a conflict, never an overwrite).

// Dirty (spec §4.6, D7): the record `snap` is not the one the cloud holds.
// A pristine record (defaults never edited) is never dirty: it is not uploaded
// automatically and a cloud landing replaces it silently. No record yet (the
// load's initialization is pending) reads clean (D12 is enforced in 13b).
function _isDirtyAgainst(snap, syncedCid) {
  if (!snap || snap.fields === null || typeof snap.cid !== 'string') return false;
  if (snap.pristine === true) return false;
  return snap.cid !== syncedCid;
}

// The store's current snapshot (null without a store).
function _storeSnapshot() {
  const store = globalThis.LithiumStore;
  return store && typeof store.snapshot === 'function' ? store.snapshot() : null;
}

// Dirty against this page's copy of the synced cid (scheduling checks).
function _isDirty() { return _isDirtyAgainst(_storeSnapshot(), _syncedCid); }

// ── Store gate (stage 1; spec §9 stage 1, §4.6, §6.7, D11, D12) ──
// newtab.html loads store.js before firebase.js, so LithiumStore is always
// there on the page; unit tests that load firebase.js alone run without it,
// which reads as a writable store with nothing quarantined.
// Stage 2 (addendum A "统一谓词"): read-only is `readOnly`, or `canWrite` false
// (a first load still running counts too); a double without `canWrite` is
// judged by `readOnly` alone. Initializing is a pending load initialization
// (`pendingInit`, missing reads as none). Every caller checks initializing
// first, then read-only.
function _storeStatus() {
  const store = globalThis.LithiumStore;
  const status = store && typeof store.status === 'function' ? store.status() : null;
  return {
    readOnly: status?.readOnly === true || status?.canWrite === false,
    readOnlyReason: status?.readOnlyReason ?? null,
    quarantined: !!status?.quarantined,
    initializing: status?.pendingInit != null,
  };
}

// D11 / S-L6: a read-only page holds no real data (or not yet). It never
// syncs; only a reload or the store's recovery lifts it.
function _storeReadOnly() {
  return _storeStatus().readOnly;
}

// The store's load is waiting to write its initialization (pendingInit, D26):
// what is shown is not stored yet (D12: a lossy one must never be uploaded), so
// no sync task runs (stage 2 Task 13b, review #2 I1 / #3 I2).
function _storeInitializing() {
  return _storeStatus().initializing;
}

// §6.7: a pending quarantine pauses automatic sync until the user consents.
function _storeQuarantined() {
  return _storeStatus().quarantined;
}

// D12: the cloud fields through the store's normalize. Fields the cloud has no
// opinion on (missing, wrong type, invalid scalar) come back undefined.
function _normalizeCloudSnapshot(cloudSnap) {
  return LithiumNormalize.normalize(cloudSnap, 'cloud');
}

// The cloud raw a backup keeps: the decoded fields the document has.
function _cloudRawOf(cloudSnap) {
  const raw = {};
  for (const [name, value] of Object.entries(cloudSnap)) {
    if (value !== undefined) raw[name] = value;
  }
  return raw;
}

// §6.7 cloud-lossy row, conflict: the lossy cloud is not landed but is still
// backed up, so choose-local never overwrites entries this version cannot read
// without a copy on disk. A pending conflict on the same cloud version keeps
// its backup instead of writing another one per pull. Resolves the backup key,
// or null when there is none (no store, or the write failed): choose-local then
// refuses to upload (_lossyCloudUnbacked).
// Inside a sync task: the task's sync grant goes along (a backup key is no
// sync view write, so the store does not require it).
async function _backupLossyCloudRaw(ctx, cloudSnap, cloudRaw) {
  const pending = _pendingInfo(_conflictPending);
  if (pending?.cloudLossy && pending.cloudRaw === cloudRaw && pending.cloudBackupKey) {
    return pending.cloudBackupKey;
  }
  const quarantine = globalThis.LithiumStore?.quarantine;
  if (!quarantine || typeof quarantine.backupCloudRaw !== 'function') return null;
  const result = await quarantine.backupCloudRaw(_cloudRawOf(cloudSnap), { syncGrant: ctx.syncGrant });
  return result?.status === 'ok' && typeof result.backupKey === 'string' ? result.backupKey : null;
}

// True when the pending conflict's cloud is lossy and its raw is not backed up:
// nothing may PATCH over it (§6.7, D12).
function _lossyCloudUnbacked() {
  const pending = _pendingInfo(_conflictPending);
  return !!pending?.cloudLossy && !pending.cloudBackupKey;
}

// True while the local state is still based on a different account's cloud
// snapshot, i.e. an account switch has not been fully resolved yet.
//
// Product semantics (intentionally kept from before this mechanism existed):
// with no baseline at all — a fresh device, first ever sign-in — a dirty local
// state still wins over an existing cloud document in syncFromCloud's conflict
// branch. Only when a baseline exists AND points at another uid does the
// signed-in account's cloud snapshot become authoritative.
function _needsSwitchPull() {
  return !!_baselineUid && _baselineUid !== _uid;
}

// The synced fields of the store's current record (D16): what an upload sends.
// Deep-frozen by the store, so later edits never change a payload in flight.
function _buildSyncSnapshot() {
  return LithiumStore.snapshot().fields;
}

// Wall-clock of the record's last edit (display only; 0 = unknown).
function _localEditTime() {
  const snap = _storeSnapshot();
  return snap && Number.isFinite(snap.editTs) ? snap.editTs : 0;
}

// payloadHash: SHA-256 of the canonical JSON of a Firestore `fields` map,
// decoded field by field, without updated_at and format_version. The same digest for the body a
// PATCH sends and the fields a GET returns, and the one a quarantine's rawHash uses
// (LithiumNormalize.sha256Canonical).
function _payloadHashOf(fields) {
  const decoded = {};
  for (const [name, fv] of Object.entries(fields || {})) {
    if (name === 'updated_at' || name === 'format_version') continue;
    decoded[name] = _fromFV(fv);
  }
  return LithiumNormalize.sha256Canonical(decoded);
}

// The in-flight list after appending `entry`: entries of another account dropped,
// the oldest dropped beyond INFLIGHT_MAX.
function _appendInflight(list, entry) {
  const kept = Array.isArray(list) ? list.filter((e) => e && e.uid === entry.uid) : [];
  return [...kept, entry].slice(-LithiumRecords.INFLIGHT_MAX);
}

// The in-flight entry the cloud document `fields` is the payload of, or null.
// `c`: a readConsistent result (the record the pull judges, the stored list, the quarantine).
// The newest entry of this account whose payloadHash equals the cloud's and that is not older than
// the last landing: its cidAtStart is the local record or one of its ancestors, and the synced cid
// is not after it on that chain (a synced cid not on the chain — null after an import, or pushed
// out of the window — counts as not after it). D12: a lossy cloud is never our own
// write (our payloads are normalized), unless a consented cloud quarantine's rawHash is exactly this
// cloud's raw (spec §17 rows 29, 30; a local-origin record or a null rawHash never).
function _inflightHit(c, fields, cloudSnap) {
  const list = c && c.sync && Array.isArray(c.sync.inflight) ? c.sync.inflight : [];
  const data = c && c.data;
  if (!_uid || !data || !Array.isArray(data.anc) || !list.some((e) => e.uid === _uid)) return null;
  if (_normalizeCloudSnapshot(cloudSnap).lossy) {
    const q = c.quarantine;
    const rawHash = q && q.origin === 'cloud' && q.consent && typeof q.consent.rawHash === 'string'
      ? q.consent.rawHash : null;
    if (!rawHash || rawHash !== LithiumNormalize.sha256Canonical(_cloudRawOf(cloudSnap))) return null;
  }
  const hash = _payloadHashOf(fields);
  const syncedAt = c.sync.syncedCid ? data.anc.indexOf(c.sync.syncedCid) : -1;
  for (let i = list.length - 1; i >= 0; i -= 1) {
    const e = list[i];
    if (e.uid !== _uid || e.payloadHash !== hash) continue;
    const at = data.anc.indexOf(e.cidAtStart);
    if (at < 0) continue;
    if (syncedAt >= 0 && syncedAt < at) continue;
    return e;
  }
  return null;
}

// Recursively count shortcuts and folders in a sync snapshot's items for the
// conflict dialog. Folders count as folders (not shortcuts) and are descended
// into; weather widgets are ignored; any other object (link, missing or unknown
// type, matching sanitizeList's coercion to link) is one shortcut. Non-object
// entries and non-array input are ignored.
function _countSyncItems(items) {
  const counts = { shortcuts: 0, folders: 0 };
  const walk = (list) => {
    if (!Array.isArray(list)) return;
    for (const it of list) {
      if (!it || typeof it !== 'object' || Array.isArray(it)) continue;
      if (it.type === 'folder') {
        counts.folders += 1;
        walk(it.children);
      } else if (it.type !== 'weather') {
        counts.shortcuts += 1;
      }
    }
  };
  walk(items);
  return counts;
}

// Whether a cloud document's format_version is one this build cannot read
// (spec §6.5, D25): missing means 1 (§8.3); a value that is not an integer
// fails closed, as a newer format would.
function _cloudFormatUnsupported(fields) {
  const fv = fields && fields.format_version;
  if (fv === undefined) return false;
  if (!fv || typeof fv !== 'object' || !('integerValue' in fv)) return true;
  const n = Number(fv.integerValue);
  return !Number.isInteger(n) || n > FB_FORMAT_VERSION;
}

// Convert a Firestore `fields` map into the same snapshot shape. A missing key
// maps to `undefined`; an explicitly present field (including a Firestore
// `nullValue`, which `_fromFV` decodes to `null`) maps to its decoded value.
// This lets callers distinguish "absent" (undefined) from "explicit null".
function _cloudSnapshotFromFields(fields) {
  const f = fields || {};
  return {
    items: f.items === undefined ? undefined : _fromFV(f.items),
    engines: f.engines === undefined ? undefined : _fromFV(f.engines),
    selected_engine: f.selected_engine === undefined ? undefined : _fromFV(f.selected_engine),
    clocks: f.clocks === undefined ? undefined : _fromFV(f.clocks),
    grid_columns: f.grid_columns === undefined ? undefined : _fromFV(f.grid_columns),
  };
}

// Deterministic JSON for structural comparison: sort keys of plain objects
// recursively, keep array order, then stringify (spec §4.6: the store's).
function _canonicalJson(v) {
  return LithiumNormalize.canonicalJson(v);
}

// Compare a local snapshot against a cloud snapshot. A field the cloud side has
// "no opinion" on (missing, or of the wrong type) is skipped rather than
// counted as a difference. A lossy cloud (D12) never compares equal.
// Returns { equal, skippedFields }.
function _compareSnapshots(local, cloud) {
  const skippedFields = [];
  const sameJson = (a, b) => _canonicalJson(a) === _canonicalJson(b);
  const cloudNormalized = _normalizeCloudSnapshot(cloud);
  const cloudLossy = cloudNormalized.lossy;

  // items: must be an array; both sides normalized like a landing (D12).
  let itemsEqual = true;
  if (!Array.isArray(cloud.items)) {
    skippedFields.push('items');
  } else {
    const normalizeItems = (list) => LithiumNormalize.normalize({ items: list }, 'local').fields.items;
    // Note: normalize assigns a fresh id to any item missing one, so a cloud
    // item without an id compares unequal — the safe direction.
    itemsEqual = sameJson(normalizeItems(local.items), normalizeItems(cloud.items));
  }

  // engines: compared raw, deliberately never sanitized.
  let enginesEqual = true;
  if (!Array.isArray(cloud.engines)) {
    skippedFields.push('engines');
  } else {
    enginesEqual = sameJson(local.engines, cloud.engines);
  }

  // selected_engine: must be a non-empty string.
  let engineEqual = true;
  if (typeof cloud.selected_engine !== 'string' || cloud.selected_engine === '') {
    skippedFields.push('selected_engine');
  } else {
    engineEqual = local.selected_engine === cloud.selected_engine;
  }

  // clocks: must be an array (an empty array is a real opinion).
  let clocksEqual = true;
  if (!Array.isArray(cloud.clocks)) {
    skippedFields.push('clocks');
  } else {
    clocksEqual = sameJson(local.clocks, cloud.clocks);
  }

  // grid_columns: the value a landing would adopt (review m1), i.e. the cloud
  // through normalize (a numeric string is parsed, then clamped); undefined is
  // "no opinion". Comparing anything else could call a differing value equal
  // and let the landing overwrite an un-uploaded local change.
  let columnsEqual = true;
  const cloudColumns = cloudNormalized.fields.grid_columns;
  if (cloudColumns === undefined) {
    skippedFields.push('grid_columns');
  } else {
    columnsEqual = LithiumNormalize.clampMainGridColumns(local.grid_columns) === cloudColumns;
  }

  return {
    equal: !cloudLossy && itemsEqual && enginesEqual && engineEqual && clocksEqual && columnsEqual,
    skippedFields,
  };
}

// ── The shared pending (one per profile, kept in storage; spec §6.4, Q4, D19) ──
// lithium_sync.pending = null | { id, kind, uid, sessionId, initiator, at, info }, one slot for this
// profile, owned by an account and a login session. Written only under the sync lock: by a pull
// that did not land a cloud version (_writePending), cleared in the same set as every adoption of a
// cloud version (_adoptCloudVersion, a landing's syncedView, _afterLocalChanged; the store's
// resetToDefaults and sign-out), and by the store itself at a session boundary (a new session
// starts with none).
//   id: new for every new pending or cloud version; every choice captures the one its dialog
//     rendered and is refused once it is gone or another.
//   kind: 'import' for an empty cloud (cloudState 'not-found' / 'empty') while the stored baseline
//     account is not this one (an account switch, the switch-empty dialog, or a first sign-in, the
//     import ask: local data enters an account only by the user's choice), else 'conflict'. One
//     slot: a conflict whose cloud empties becomes the import ask.
//   initiator: the LithiumStore.pageId() of the page that opens the dialog by itself (one dialog
//     for the profile; _pendingInitiator): the writing page, or for an automatic upload's internal
//     pull the page that made the edit while it is still open; every page shows the sidebar's
//     state and the pill.
//   info: { isAccountSwitch, localShortcutCount, localFolderCount, cloudShortcutCount,
//     cloudFolderCount, localEditTime (ms, 0 = unknown), cloudUpdateTime (ms, 0 = none), cloudRaw,
//     cloudState, cloudLossy, cloudBackupKey, trigger } (_conflictInfoFor). The local
//     side is as recorded; the dialog recounts it when it renders.
//       cloudLossy: the cloud document could not be represented without loss (D12, §6.7); the
//         dialog does not show it yet.
//       cloudBackupKey: the backup of that lossy cloud's raw; null when it is not lossy or the
//         backup failed (choose-local then refuses to upload).
//       cloudState: 'doc' (a document with fields; how a conflict first appears), 'empty' (a
//         document without fields) or 'not-found' (GET 404): the latter two are the cloud-absent
//         marks of spec §7.3.
//       cloudRaw: that GET's raw updateTime; null for 'not-found'.
// Any change of this shape must raise SYNC_SCHEMA (store-migrate.js, recordView).
// Exception (stage 4 Task 3): dropping the optional info.declined did not raise it: the new shape
// is a subset of the old one, and recordView strips a stored declined on read.
//
// _conflictPending is this page's mirror of the stored pending of its own session, or null. It is
// set from storage only: a task's in-lock read (_dequeueGuard, _pullCore), a write of this page
// that returned ok, a read under this page's session outside a task (_afterSyncEvent,
// _loadCloudBaseline, _restoreAuthFromStore); it is dropped without storage only when the session
// ends (_resetSession). Decisions inside a task are the in-lock read's.

// D19: the pending of `view` when it is this page's: of the signed-in uid and of `sessionId` (the
// task's, or this page's outside a task), read under that very session (`authSessionId`, the
// stored session of the same read). Anything else does not exist for this page. Every reader of a
// stored pending goes through here.
function _ownPending(view, sessionId, authSessionId) {
  const p = view ? view.pending : null;
  if (!p || !_uid || typeof sessionId !== 'string' || authSessionId !== sessionId) return null;
  return p.uid === _uid && p.sessionId === sessionId ? p : null;
}

// The mirror becomes `p` (a stored pending of this session, or null), unless the session changed
// since `epoch`. Bumps _syncViewSeq: an _afterSyncEvent read overlapped by this is older.
function _setPendingMirror(p, epoch = _authEpoch) {
  if (epoch !== _authEpoch) return;
  _conflictPending = p || null;
  _syncViewSeq += 1;
}

// The mirror of a read of `view` under `sessionId` (authSessionId: the read's stored session).
// Returns the pending mirrored.
function _mirrorOwnPending(view, sessionId, authSessionId, epoch = _authEpoch) {
  const p = _ownPending(view, sessionId, authSessionId);
  _setPendingMirror(p, epoch);
  return p;
}

// What the page shows of a pending (the pill, the sidebar, the dialog's variant): its id; null
// for none. Two equal keys show the same.
function _pendingShown(p) {
  return p ? p.id : null;
}

// What a caller sees of a stored pending: its info with its id and kind (a copy; never the owner
// fields).
function _pendingInfo(p) {
  return p ? { ...p.info, id: p.id, kind: p.kind } : null;
}

// The pending's info for a cloud version a pull saw at `cloudRaw` / `cloudState` and did not land.
// The local side is counted from the current state (display only).
function _conflictInfoFor(ctx, {
  cloudCounts, cloudUpdateTime, cloudRaw, cloudState, cloudLossy = false, cloudBackupKey = null, trigger,
}) {
  const localCounts = _countSyncItems(items);
  return {
    isAccountSwitch: _ctxSwitching(ctx),
    localShortcutCount: localCounts.shortcuts,
    localFolderCount: localCounts.folders,
    cloudShortcutCount: cloudCounts.shortcuts,
    cloudFolderCount: cloudCounts.folders,
    localEditTime: _localEditTime(),
    cloudUpdateTime,
    cloudRaw,
    cloudState,
    cloudLossy,
    cloudBackupKey,
    trigger,
  };
}

// The task is the user's own (a manual pull or upload, a choice), the sign-in page's first pull or
// the consenting page's pull (only that page runs it, _afterQuarantineLifted): a pending it finds
// already stored opens the dialog again on this page, so the ask shows where the user acted.
function _reopensKeptPending(ctx, info) {
  return ctx.manual === true || info.trigger === 'sign-in' || info.trigger === 'consent';
}

// The page that opens a new pending's dialog by itself. Every page schedules the upload of any
// edit (so an edit is still uploaded when its page closes within the debounce), so an automatic
// upload often runs on another page than the one the user edits on, whichever page the sync lock
// was granted to first. A pending one of its internal pulls records (its baseline pull, its
// compare pull, the recovery pull after a rejected PATCH) belongs to the user's edit: its
// initiator is the page that wrote the local record (ctx.localWriter, that pull's in-lock read),
// which opens it when it follows the stored pending, provided the lock broker still has that
// page's port open (LithiumStore.pageLive). A writer that is gone (closed, or this very tab before
// a reload) or not known to be live leaves the pending to this page, which opens it, as before.
// Every other pending (a standalone pull's, or of the user's own action on this page) is this
// page's.
const _UPLOAD_PULL_TRIGGERS = new Set(['baseline', 'upload-compare', 'upload-precondition']);

async function _pendingInitiator(ctx, info) {
  const self = LithiumStore.pageId();
  const writer = ctx.localWriter;
  const fromEdit = ctx.kind === 'upload' && !ctx.manual && _UPLOAD_PULL_TRIGGERS.has(info.trigger);
  if (!fromEdit || typeof writer !== 'string' || writer === self) return self;
  const live = typeof LithiumStore.pageLive === 'function' ? await LithiumStore.pageLive(writer) : null;
  return live === true ? writer : self;
}

// Records the pending for a cloud version a pull did not land (its markCloudAbsent and
// recordDifferent; inside a task, under the sync lock, the mirror refreshed by the pull's in-lock
// read). Automatic uploads stop at once (the timer is cleared). Resolves:
//  - 'kept': the stored pending is of the same kind on the same cloud version (cloudState,
//    cloudRaw), with a backup key unless this one has none: nothing is written and its id and
//    initiator stay (another page's pull never takes the dialog over). The one rewrite: a stored
//    pending without a backup key gets this pull's key (so choose-local can upload over the lossy
//    cloud), its id and initiator kept. The counts are not merged (the mirror only follows
//    storage).
//  - 'written': a new pending, its initiator per _pendingInitiator, in one updateSync of the
//    task's session and grant.
// The executor opens the dialog (ctx.notifyConflict) after 'written' when this page is the
// initiator (another initiator opens it as it follows the stored pending, _openAsInitiator), and
// after 'kept' only when _reopensKeptPending. A write not made records nothing, opens nothing and
// lands nothing: session-changed resolves null (the caller stops), anything else throws
// storage-unavailable (an automatic task backs off and the next pull detects it again; never
// 'conflict', which a choice's retry would take for the stale mirror's cloud version).
async function _writePending(ctx, info) {
  clearTimeout(_syncTimer);
  _syncTimer = null;
  const kind = _isConflictCloudAbsent(info) && _ctxBaselineNotOwn(ctx) ? 'import' : 'conflict';
  const stored = _conflictPending;
  const sameVersion = !!stored && stored.kind === kind
    && stored.info.cloudState === info.cloudState && stored.info.cloudRaw === info.cloudRaw;
  let next = null;
  if (!sameVersion) {
    const initiator = await _pendingInitiator(ctx, info);
    if (!ctx.alive()) return null;
    next = {
      id: LithiumRecords.newId(), kind, uid: _uid, sessionId: ctx.sessionId, initiator, at: Date.now(), info,
    };
  } else if (!stored.info.cloudBackupKey && info.cloudBackupKey) {
    next = { ...stored, info: { ...stored.info, cloudBackupKey: info.cloudBackupKey } };
  }
  if (next) {
    const r = await LithiumStore.updateSync((view) => ({ ...view, pending: next }), {
      sessionId: ctx.sessionId, syncGrant: ctx.syncGrant,
    });
    if (!ctx.alive() || r.status === 'session-changed') return null;
    if (r.status !== 'ok') {
      _syncState = 'idle';
      _updateSyncUI();
      throw new CloudSyncError('storage-unavailable', 0, new Error(`Pending not written: ${r.status}`));
    }
    _mirrorOwnPending(r.view, ctx.sessionId, ctx.sessionId, ctx.epoch);
  }
  const outcome = sameVersion ? 'kept' : 'written';
  if (outcome === 'written') {
    if (next.initiator === LithiumStore.pageId()) {
      ctx.notifyConflict = true;
      // This task's notice opens it; the follow must not open it again. The writing page's own
      // storage.onChanged may arrive before or after its set resolves (the order is not fixed
      // across browsers): when it comes after the executor's notice and the user has already
      // closed the dialog with 「稍后处理」, only this mark keeps that follow from re-opening it.
      _initiatorOpenedId = next.id;
    }
  } else if (_reopensKeptPending(ctx, info)) {
    ctx.notifyConflict = true;
    ctx.notifyTrigger = info.trigger;
  }
  _syncState = 'idle';
  _updateSyncUI();
  return outcome;
}

// The account switch's empty-cloud conflict (its own dialog variant, "bring
// the current shortcuts" / "start blank"): kind 'import' with isAccountSwitch.
function _isSwitchEmptyConflict(info) {
  return !!info && !!info.isAccountSwitch && _isConflictCloudAbsent(info);
}

// A first sign-in's import ask (kind 'import' without an account switch;
// `info` as fbGetSyncConflict gives it): its own dialog variant ("import the
// current shortcuts" / "decide later").
function _isFirstSignInImport(info) {
  return !!info && info.kind === 'import' && !info.isAccountSwitch;
}

// The pending of this page's session as its dialog shows it ({ ...info, id,
// kind }, a copy), or null.
function fbGetSyncConflict() {
  return _pendingInfo(_conflictPending);
}

// Surface a detected conflict to the host page. The hook is optional; without
// it we log once and move on. A throwing hook must never interrupt the sync
// flow — the pending is already stored (and mirrored) regardless.
function _notifySyncConflict(info) {
  try {
    if (typeof globalThis.onSyncConflict === 'function') {
      globalThis.onSyncConflict({ ...info });
    } else {
      console.warn('[firebase] sync conflict detected', info);
    }
  } catch {
    // ignore hook errors; the pending is already stored
  }
}

// Resolve a pending sync conflict by explicit user choice:
//   'cloud' — apply the cloud snapshot unconditionally (drops local edits).
//   'local' — upload the local state over the cloud version the user saw.
//   'blank' — only for the account switch's empty-cloud conflict: back up the
//     local record and start the new account from the default data,
//     uploading nothing until the first edit.
// All are executor tasks (spec §5.1); this entry point only validates and
// queues. Returns { ok: boolean, code?: string } so the host can react to each
// failure mode. Every branch is fail-safe: a failure never silently picks a
// winner.
// options.keepLocalCid: the local cid the switch-empty dialog showed when it
// offered "bring the current shortcuts" (R4-3); that choice then uploads only
// that very record (_keepLocalRefusal). Ordinary conflicts pass none.
// options.pendingId: the id of the pending the dialog rendered (not the
// mirror at click time, which may have moved since); without one, the
// mirror's. Every choice
// is refused under the sync lock once the stored pending is gone
// (no-conflict) or another one (cloud-changed).
async function fbResolveSyncConflict(choice, { keepLocalCid = null, pendingId = null } = {}) {
  // From here to _enqueueSync is one synchronous block (no await): the pending
  // conflict choose-local captures is the one these checks saw. These checks
  // read the mirror; the dequeue guard judges again on the in-lock read.
  if (!fbIsSignedIn() || !fbIsEmailVerified()) {
    return { ok: false, code: 'not-signed-in' };
  }
  const pending = _pendingInfo(_conflictPending);
  if (!pending) {
    return { ok: false, code: 'no-conflict' };
  }
  if (choice !== 'cloud' && choice !== 'local' && choice !== 'blank') {
    return { ok: false, code: 'invalid-choice' };
  }
  // R3-5: "start blank" answers only the switch-empty conflict; a pending one
  // re-recorded since the dialog rendered (e.g. the cloud filled meanwhile) is
  // not turned into another choice.
  if (choice === 'blank' && !_isSwitchEmptyConflict(pending)) {
    return { ok: false, code: 'invalid-choice' };
  }
  const id = typeof pendingId === 'string' && pendingId ? pendingId : pending.id;

  let task;
  if (choice === 'local') {
    // The cloud version the user compared against; checked again at dequeue.
    const captured = { id, cloudState: pending.cloudState, cloudRaw: pending.cloudRaw };
    task = _enqueueSync({
      kind: 'resolve-local', auto: false, manual: true, captured,
      run: (ctx) => {
        ctx.keepLocalCid = typeof keepLocalCid === 'string' ? keepLocalCid : null;
        return _resolveLocalTask(ctx, captured).catch(_markSyncErrorAndThrow);
      },
    });
  } else if (choice === 'blank') {
    // As choose-local, the empty-cloud mark the user saw is checked at dequeue;
    // the record replaced is the one on display now (D10, as choose-cloud).
    const captured = { id, cloudState: pending.cloudState, cloudRaw: pending.cloudRaw };
    const expectedCid = globalThis.LithiumStore.snapshot().cid;
    task = _enqueueSync({
      kind: 'resolve-blank', auto: false, manual: true, captured,
      run: (ctx) => _resolveBlankTask(ctx, expectedCid).catch(_markSyncErrorAndThrow),
    });
  } else {
    // D10: the landing replaces the local state the user saw when choosing,
    // not a later edit (that one makes the landing local-changed).
    // The pending it answers is captured too: a cloud written again
    // since the dialog rendered is never landed unseen.
    const expectedLocal = globalThis.LithiumStore.snapshot();
    task = _enqueueSync({
      kind: 'resolve-cloud', auto: false, manual: true, captured: { id },
      run: (ctx) => _resolveCloudTask(ctx, expectedLocal).catch(_markSyncErrorAndThrow),
    });
  }

  let r;
  try {
    r = await task;
  } catch (e) {
    // Errors keep the conflict pending (choose-local §6.4; a failed choose-cloud
    // GET), except a failed choose-cloud import, whose pull already resolved it.
    return { ok: false, code: e?.code || 'firestore' };
  }
  if (r.resolved) return r.code ? { ok: true, code: r.code } : { ok: true };
  // §5.4: a pull that ended in (or updated) the conflict is "cloud changed" to
  // the dialog; every other reason is its own code.
  return { ok: false, code: r.reason === 'conflict' ? 'cloud-changed' : r.reason };
}

// Choose-local task body (spec §5.1, §5.2, §6.2, §6.4, §7.3), after the
// dequeue guards (which already re-checked the pending conflict against
// `captured`). Exempt from switch-pending, the clean skip and the §8 "stored
// value differs" row; not from the firewall, deletion, epoch or a cleared
// storage. Every failure keeps the conflict pending; only a successful upload
// (an import included) clears it.
// Resolves { resolved: true } | { resolved: false, reason }; other errors reject.
async function _resolveLocalTask(ctx, captured) {
  const stop = (reason) => ({ resolved: false, reason });
  if (_storeInitializing()) return stop('store-initializing');
  if (_storeReadOnly()) return stop('storage-read-only');
  // §6.7: never PATCH over a lossy cloud whose raw is not backed up.
  if (_lossyCloudUnbacked()) return stop('cloud-backup-missing');
  // §8 re-read right before the request; only the cleared rows apply.
  const read = await _readSyncStorage(ctx);
  if (!ctx.alive()) return stop('session-changed');
  ctx.storageRead = read;
  const decision = _decideUploadStorage(read, _cloudBaseline, { exemptValueDiff: true });
  if (decision !== 'proceed') return stop(decision);

  const r = await _pushWithRecovery(ctx, {
    precondition: _preconditionFromPending(captured),
    compareWhenClean: true,
    afterRecoveryPull: _resolveLocalAfterPull,
  });
  // up-to-date: the recovery pull found the same content and resolved it.
  if (r.uploaded || r.reason === 'up-to-date') return { resolved: true };
  return stop(r.reason);
}

// Choose-local's step after a recovery pull. A cloud-absent mark (404 or
// empty document, still pending) retries against the new mark: the import,
// which clears the pending only once it succeeds (§6.2). Everything else
// follows the upload rules: a still-different cloud stops with conflict, a
// landing that resolved the conflict stops with up-to-date.
function _resolveLocalAfterPull(pull) {
  // The recovery pull may have refreshed the pending conflict to a lossy cloud
  // whose backup failed (§6.7): stop instead of retrying over it.
  if (_lossyCloudUnbacked()) return { stop: { uploaded: false, reason: 'cloud-backup-missing' } };
  const pending = _pendingInfo(_conflictPending);
  if (pull.outcome === 'conflict' && pull.cloud && pending) {
    return { precondition: _preconditionFromPending(pending) };
  }
  return _uploadAfterPull(pull);
}

// Choose-cloud task body (spec §5.1, §7.3), after the dequeue guards (which
// already re-checked that a conflict is pending). Lands the cloud side
// unconditionally — the landing is not limited by the firewall (it lifts it).
// A cloud with no data resolves the conflict and imports the local state in
// this same hold.
// Resolves { resolved: true, code? } | { resolved: false, reason }; a failed
// GET or import rejects.
async function _resolveCloudTask(ctx, expectedLocal = null) {
  // Taken before the pull, whose empty-cloud adoption moves the baseline account
  // (the dequeue guard's in-lock read).
  const switching = _ctxSwitching(ctx);
  _syncState = 'downloading';
  _lastSyncError = null;
  _updateSyncUI();
  const pull = await _pullCore(ctx, { mode: 'resolve-cloud', trigger: 'resolve-cloud', expectedLocal });
  // While the baseline account is not this one (an account switch, a first
  // sign-in) an empty cloud never imports the local
  // data: a pristine record adopted it (resolved), a quarantine stopped it,
  // anything else was recorded as the import pending and is asked again (its
  // dialog; this choice ends cloud-changed). Only this account's own emptied
  // cloud is imported here (Q3).
  if (pull.outcome === 'switch-adopted-empty') return { resolved: true };
  if (pull.outcome === 'cloud-empty') return _resolveCloudImport(ctx, { switching });
  if (!pull.applied) return { resolved: false, reason: pull.outcome };
  return { resolved: true };
}

// The import of choose-cloud when the cloud has no data. The pull has cleared
// the pending conflict and set the baseline (I2). The import is guarded like
// choose-local (firewall, deletion, §8 cleared rows) and sent once with the
// precondition of that baseline; a failure is reported, not recovered —
// except a refusal while the store initializes or is read-only (addendum B
// 0.5): the cloud would stay empty, unseen, until the next edit, so the upload
// is re-armed once the store is writable (_afterSyncReady), as for a skipped
// automatic upload. Not when the task began on an account switch (D18: the
// user picks a side; `switching`, taken before the pull moved the baseline).
async function _resolveCloudImport(ctx, { switching = false } = {}) {
  const stop = (reason) => {
    if (!switching && (reason === 'store-initializing' || reason === 'storage-read-only') && ctx.alive()) {
      _uploadDeferredForInit = true;
    }
    return { resolved: false, reason };
  };
  // The firewall: a read-only page holds no real data to import (D11).
  if (_storeInitializing()) return stop('store-initializing');
  if (_storeReadOnly()) return stop('storage-read-only');
  // A quarantined local state is not uploaded before consent (D12, §6.7).
  if (_storeQuarantined()) return stop('quarantined');
  if (_accountDeleting) return stop('account-deleting');
  const read = await _readSyncStorage(ctx);
  if (!ctx.alive()) return stop('session-changed');
  ctx.storageRead = read;
  const decision = _decideUploadStorage(read, _cloudBaseline, { exemptValueDiff: true });
  if (decision !== 'proceed') return stop(decision);
  _syncState = 'uploading';
  _updateSyncUI();
  const r = await _pushCore(ctx);
  if (!r.uploaded) return stop(r.reason);
  return { resolved: true, code: 'no-cloud-data' };
}

// After a write-unknown "start blank": the stored sync view when the reset is
// what storage holds (the view names `uid` with no synced cid, the record is
// pristine and chains on `expectedCid`), else null (unreadable included).
async function _blankResetLanded(uid, expectedCid, sessionId) {
  let c;
  try {
    c = await LithiumStore.readConsistent();
  } catch {
    return null;
  }
  const data = c.data;
  const reset = !!data && data.pristine === true && data.cid !== expectedCid && data.anc.includes(expectedCid);
  // A view read under another session is never adopted.
  return reset && c.sessionOk(sessionId) && c.sync.baseUid === uid && c.sync.syncedCid === null ? c.sync : null;
}

// "Start blank" task body (addendum B 0.9, R3-1 .. R3-5, R4-2, R4-5), after
// the dequeue guards (the switch-empty mark captured at click time is still
// the pending one). The cloud is judged again (mode 'blank'): data there now
// re-asks as an ordinary switch conflict (a lossy cloud backed up first), the
// same content lands as usual, still empty is blank-ready. Then
// LithiumStore.resetToDefaults replaces the record the user saw (expectedCid)
// under the sync view that pull read: the local record is backed up, a
// pristine default record and the new account's empty baseline (no synced
// cid) are written, and nothing is uploaded until the first edit (D7).
// local-changed / view-changed (and write-unknown, after a refresh): while the
// switch-empty conflict is still pending the cloud is judged once more and the
// dialog re-rendered for another click (nothing written automatically);
// otherwise another page resolved it and this ends silently.
// Resolves { resolved: true } | { resolved: false, reason }; a failed GET rejects.
async function _resolveBlankTask(ctx, expectedCid) {
  const stop = (reason) => {
    _syncState = 'idle';
    _updateSyncUI();
    return { resolved: false, reason };
  };
  const uid = _uid;
  _syncState = 'downloading';
  _lastSyncError = null;
  _updateSyncUI();
  const pull = await _pullCore(ctx, { mode: 'blank', trigger: 'resolve-blank' });
  // The cloud held this very content after all: it landed as usual (a
  // download, not a blank start; Task 0 Minor 1).
  if (pull.applied) return { resolved: true, code: 'landed' };
  if (pull.outcome !== 'blank-ready') return stop(pull.outcome);
  const r = await LithiumStore.resetToDefaults({
    expectedCid, expectedView: pull.view, sessionId: ctx.sessionId, uid, baseline: _baselineToView(pull.baseline),
    syncGrant: ctx.syncGrant,
  });
  if (!ctx.alive() || r.status === 'session-changed') return stop('session-changed');
  if (r.status === 'ok') {
    // The reset wrote pending: null with the new view (resetToDefaults).
    _adoptSyncView(r.view, ctx.epoch);
    _mirrorOwnPending(r.view, ctx.sessionId, ctx.sessionId, ctx.epoch);
    _syncState = 'idle';
    _updateSyncUI();
    return { resolved: true };
  }
  if (r.status === 'write-unknown') {
    await LithiumStore.refresh();
    if (!ctx.alive()) return stop('session-changed');
    // The reset landed after
    // all. Its own sync write is never reported back to this page, so the
    // stored view (this account) and the record on display (the pristine
    // reset record, chained on the one replaced) are adopted here instead of
    // asking again.
    const landed = await _blankResetLanded(uid, expectedCid, ctx.sessionId);
    if (!ctx.alive()) return stop('session-changed');
    if (landed) {
      _adoptSyncView(landed, ctx.epoch);
      _mirrorOwnPending(landed, ctx.sessionId, ctx.sessionId, ctx.epoch);
      _syncState = 'idle';
      _updateSyncUI();
      return { resolved: true };
    }
  }
  if (r.status === 'local-changed' || r.status === 'view-changed' || r.status === 'write-unknown') {
    if (!ctx.alive()) return stop('session-changed');
    if (!_isSwitchEmptyConflict(_pendingInfo(_conflictPending))) return stop('no-conflict');
    const again = await _pullCore(ctx, { mode: 'blank', trigger: 'resolve-blank' });
    if (again.applied) return { resolved: true, code: 'landed' };
    return stop(again.outcome === 'blank-ready' ? 'local-changed' : again.outcome);
  }
  if (r.status === 'read-only') return stop('storage-read-only');
  if (r.status === 'aborted') return stop('write-failed');
  // lock-unavailable, lock-timeout, lock-lost, write-failed: the dialog stays.
  return stop(r.status);
}

// Sets the sync error state for a failing task body before it settles, so the
// next task's own state is never overwritten by this one's failure.
function _markSyncError(err) {
  _syncState = 'error';
  _lastSyncError = err;
  _updateSyncUI();
}

function _markSyncErrorAndThrow(err) {
  _markSyncError(err);
  throw err;
}

// ── Sync executor ──
// Every cloud operation (pull, upload, and later the conflict resolutions)
// runs as a task in this single serial queue, one at a time (spec §7.1).
//
// Self-wait rule: a task body (run(ctx) and everything it calls) must never
// call a public entry point (syncToCloud, syncFromCloud, fbResolveSyncConflict,
// _pullAfterSignIn) or _enqueueSync, and never await another queued task: it
// would wait for its own queue slot forever. Follow-up work inside a task
// calls the lock-free cores (_pullCore, _pushCore, _uploadTask) directly;
// scheduleSyncToCloud() only arms a timer and is allowed.

// Aborted by _resetSession, so a task of the ending session
// stops waiting for the sync lock at once (a grant already held is never
// touched: the task body ends, and gives it back, on its own). Replaced by a
// fresh controller on every reset (an aborted signal would abort every later
// wait at once).
let _sessionAbort = new AbortController();

// Push a task and return its result promise. An auto task merges into a
// not-yet-started auto task of the same kind and epoch (spec §7.2); it never
// merges into the running task, whose guards have already been evaluated.
// spec.manual: the user's own action (the sync buttons, the conflict choices,
// the account deletion): it is queued ahead of every automatic
// task (manual ones keep their order among themselves), and an automatic task
// still waiting for the sync lock gives way (it ends as 'preempted' and is
// re-armed), so a manual action never waits behind automatic work.
// spec.mergeKey: auto tasks of one kind merge only when their keys are equal
// (undefined for most). A first pull that may skip its GET (a sign-in or
// follow pull, _runFirstPullTask) carries its own key: any other auto pull
// (startup, shown, an upload's or a retry's) must never fold into it and end
// up with no GET, nor the reverse.
function _enqueueSync(spec) {
  if (spec.auto === true) {
    const queued = _syncQueue.find((t) =>
      t.auto === true && t.kind === spec.kind && t.mergeKey === spec.mergeKey
      && t.epoch === _authEpoch && t.sessionId === _sessionId);
    if (queued) return queued.promise;
  }
  // The stored session it was queued under (A2-2): a task queued during a
  // sign-in's lock wait dies once the new session is adopted.
  const task = { ...spec, epoch: _authEpoch, sessionId: _sessionId, lockWait: null };
  task.promise = new Promise((resolve, reject) => {
    task.resolve = resolve;
    task.reject = reject;
  });
  if (task.manual === true) {
    const at = _syncQueue.findIndex((t) => t.manual !== true);
    if (at < 0) _syncQueue.push(task);
    else _syncQueue.splice(at, 0, task);
    if (_syncCurrent && _syncCurrent.manual !== true && _syncCurrent.lockWait) _syncCurrent.lockWait.abort();
  } else {
    _syncQueue.push(task);
  }
  _drainSyncQueue();
  return task.promise;
}

// Run queued tasks strictly one at a time. A task whose session ended while it
// waited settles with { reason: 'session-changed' } (the public wrappers map
// that to their own shapes). A failing task only rejects its own promise.
// Each task body runs holding the background sync lock
// (_runUnderSyncLock), so tasks of all pages of this profile are serial too;
// the checks that need no storage run first, outside the lock.
// Spec §4.4 rule 8: a hidden page starts no task; the queue waits,
// unsettled, until the page is shown ('shown' drains it). A task whose sync
// lock was granted after the page turned hidden goes back to the queue head,
// unrun (its dialog would open on a page no one sees); a task already past
// that check goes on when the page is hidden,
// and its dialog waits for 'shown' (_deferConflictNotice).
async function _drainSyncQueue() {
  if (_syncCurrent) return;
  while (_syncQueue.length > 0) {
    if (!_pageVisible()) break;
    const task = _syncQueue.shift();
    _syncCurrent = task;
    if (task.epoch !== _authEpoch || task.sessionId !== _sessionId) {
      task.resolve(_skipResult(task.kind, 'session-changed'));
      continue;
    }
    const ctx = {
      kind: task.kind,
      epoch: task.epoch,
      // The CAS value of the task's store writes and §8 re-reads (A2-2, A2-6).
      sessionId: task.sessionId,
      // The user's own action (a pending it finds re-opens the dialog).
      manual: task.manual === true,
      alive: () => task.epoch === _authEpoch && task.sessionId === _sessionId,
      budget: { baselineGet: 1, recoveryGet: 1, patch: 2 },
      // Set by a task (or its guard) that recorded or re-surfaces the pending
      // conflict; notifyTrigger optionally relabels the hook call only.
      notifyConflict: false,
      notifyTrigger: null,
      storageRead: null,
      // The task's sync lock grant, passed to every store write it makes.
      syncGrant: null,
      // An account switch per the task's own storage reads: set by
      // the dequeue guard's read, re-derived by _pullCore's.
      switching: undefined,
      // The stored baseline account of that same read (_ctxBaselineNotOwn).
      baseUid: undefined,
      // The page that wrote the local record, per the latest pull's in-lock read (_pendingInitiator).
      localWriter: null,
    };
    let settle;
    try {
      const result = _lockFreeGuard(task) || (await _runUnderSyncLock(task, ctx));
      if (result === _REQUEUE_HIDDEN) {
        // Back to the head of the queue as it was queued; 'shown' drains it.
        // A page shown again since the lock was granted had its 'shown'
        // drain return at once (this task was still current), so the loop
        // goes on itself rather than leave the queue stalled.
        task.lockWait = null;
        _syncQueue.unshift(task);
        if (_pageVisible()) continue;
        break;
      }
      settle = () => task.resolve(result);
    } catch (err) {
      settle = () => task.reject(err);
    }
    // The conflict hook is the task's last step, before it settles: fired,
    // never awaited, and nothing writes after it (spec §7.1). Task bodies
    // never call the hook themselves. A page hidden by now opens it on
    // 'shown' (a dialog no one sees would be answered by no one).
    if (ctx.notifyConflict && ctx.alive() && _conflictPending) {
      const info = _pendingInfo(_conflictPending);
      const notice = { ...info, trigger: ctx.notifyTrigger || info.trigger };
      if (_pageVisible()) _openPendingNotice(notice);
      else _deferConflictNotice(notice, ctx);
    }
    settle();
  }
  _syncCurrent = null;
}

// _runUnderSyncLock's result for a task granted the sync lock on a hidden
// page: _drainSyncQueue puts it back at the queue head.
const _REQUEUE_HIDDEN = Object.freeze({ requeue: 'hidden' });

// A dialog notice of a task that ended on a hidden page, or of a pending
// this page follows as its initiator (_openAsInitiator): opened on 'shown'
// only while the mirror still holds that very pending (resolved or moved
// meanwhile: nothing opens), the session is the same, and the page may still
// show it (_mayOpenPendingNow: what turned true while it was hidden, a
// quarantine, a newer cloud format, an unverified email, drops it; the pill
// stays). The pending
// is in storage, so nothing is lost by waiting.
let _deferredConflictNotice = null;

function _deferConflictNotice(notice, ctx) {
  _deferredConflictNotice = { notice, epoch: ctx.epoch, sessionId: ctx.sessionId };
}

function _maybeDeferredConflictNotice() {
  const deferred = _deferredConflictNotice;
  if (!deferred || !_pageVisible()) return;
  _deferredConflictNotice = null;
  if (deferred.epoch !== _authEpoch || deferred.sessionId !== _sessionId) return;
  if (!_conflictPending || _conflictPending.id !== deferred.notice.id) return;
  if (!_mayOpenPendingNow()) return;
  _openPendingNotice(deferred.notice);
}

// A pending's dialog may open on its own now: the sidebar shows the pending
// (_shownPendingKind: not signing out, unverified or paused by a newer cloud
// format) and the store is not quarantined (the quarantine is asked first).
function _mayOpenPendingNow() {
  return !!_shownPendingKind() && !_storeQuarantined();
}

// A task's or the initiator's notice opens the dialog (the conflict hook), unless it already
// shows that very pending: a second notice (a 'kept' re-open on top of the initiator's open)
// would only re-render the same content (an open dialog keeps its focus either way, rule F).
function _openPendingNotice(notice) {
  const shown = _conflictDialogOpen() && _conflictInfo;
  if (shown && shown.id === notice.id) return;
  _notifySyncConflict(notice);
}

// Whether network sync may start on this page: it is visible.
// Without a document (firebase.js loaded alone) there is nothing to hide.
function _pageVisible() {
  return typeof document === 'undefined' || document.visibilityState === 'visible';
}

// The skip result of a task that does not run, in its kind's result shape:
// a PullResult for pulls, a resolve result for the conflict choices, a
// PushResult otherwise (uploads, and the account deletion, which only reads
// `reason`).
function _skipResult(kind, reason) {
  if (kind === 'pull') return { applied: false, outcome: reason };
  if (_RESOLVE_TASK_KINDS.has(kind)) return { resolved: false, reason };
  return { uploaded: false, reason };
}

// The conflict choices' tasks (fbResolveSyncConflict): each needs the pending
// its dialog rendered (_dequeueGuard).
const _RESOLVE_TASK_KINDS = new Set(['resolve-local', 'resolve-cloud', 'resolve-blank']);

const _UPLOAD_TASK_KINDS = new Set(['upload', 'resolve-local']);

// How long a task waits for the sync lock before the sidebar says another tab
// is syncing (a quick hand-off shows nothing).
const FB_SYNC_BUSY_HINT_MS = 1000;
let _syncBusyHintTimer = null;
let _syncLockWaiting = false;

function _armSyncBusyHint() {
  _clearSyncBusyHint();
  _syncBusyHintTimer = setTimeout(() => {
    _syncBusyHintTimer = null;
    _syncLockWaiting = true;
    _updateSyncUI();
  }, FB_SYNC_BUSY_HINT_MS);
}

function _clearSyncBusyHint() {
  if (_syncBusyHintTimer !== null) clearTimeout(_syncBusyHintTimer);
  _syncBusyHintTimer = null;
  if (_syncLockWaiting) {
    _syncLockWaiting = false;
    _updateSyncUI();
  }
}

// D16: `task` with its guards and body inside the background
// sync lock (LithiumStore.withSyncLock). The wait is aborted by
// a session reset (session-changed) or by a manual task queued meanwhile
// (preempted, automatic tasks only); waiting past the lock's wait timeout is
// sync-busy. Once the lock is held, the session and the lock-free checks are
// judged again (the wait may have lasted up to WAIT_TIMEOUT_MS),
// then the dequeue guard and the body run with ctx.syncGrant. Without a store
// (firebase.js loaded alone) nothing runs: storage-unavailable, as its storage
// read would be (fail closed).
async function _runUnderSyncLock(task, ctx) {
  const skip = (reason) => _skipResult(task.kind, reason);
  const store = globalThis.LithiumStore;
  if (!store || typeof store.withSyncLock !== 'function') return skip('storage-unavailable');
  const session = _sessionAbort.signal;
  const wait = new AbortController();
  const onSessionAbort = () => wait.abort();
  session.addEventListener('abort', onSessionAbort);
  const stopWaiting = () => {
    task.lockWait = null;
    session.removeEventListener('abort', onSessionAbort);
    _clearSyncBusyHint();
  };
  task.lockWait = wait;
  _armSyncBusyHint();
  let out;
  try {
    out = await store.withSyncLock(async (syncGrant) => {
      stopWaiting();
      ctx.syncGrant = syncGrant;
      if (!ctx.alive()) return skip('session-changed');
      // Granted while the page was hidden: give the lock back unused.
      if (!_pageVisible()) return _REQUEUE_HIDDEN;
      return _lockFreeGuard(task) || (await _dequeueGuard(task, ctx)) || (await task.run(ctx));
    }, { signal: wait.signal });
  } finally {
    stopWaiting();
  }
  if (out.status === 'ok') return out.value;
  if (out.status === 'lock-timeout') return skip('sync-busy');
  if (out.status === 'aborted') {
    if (session.aborted || !ctx.alive()) return skip('session-changed');
    if (wait.signal.aborted) return skip('preempted');
  }
  return skip('storage-unavailable'); // lock-unavailable (existing mapping)
}

// The guards of spec §7.3 that read no storage, in their order (the epoch
// check, step 1, runs before this in _drainSyncQueue): judged before the sync
// lock is requested (a task they skip never queues for it) and once more
// after it is held. Returns the skip result, or null.
function _lockFreeGuard(task) {
  const skip = (reason) => _skipResult(task.kind, reason);
  const isUpload = _UPLOAD_TASK_KINDS.has(task.kind);
  // 2. An account deletion in progress: nothing may (re)create the document.
  // Pulls and choose-cloud (which may import) are dropped as session-changed:
  // their session is ending, and they must neither write back nor import.
  if (_accountDeleting && task.kind !== 'delete-account') {
    return skip(isUpload ? 'account-deleting' : 'session-changed');
  }
  // Stage 2 Task 13b: while the load's initialization is pending, no task runs
  // (D12: a lossy pending view is never uploaded); _isDirty is not consulted.
  // An automatic upload is re-armed once it completes (_afterStoreStatus); a
  // startup / sign-in pull is recorded by _pullAfterSignIn; manual actions are
  // told to retry (store.toast.initializing).
  if (_storeInitializing()) {
    if (task.kind === 'upload' && task.auto) _uploadDeferredForInit = true;
    return skip('store-initializing');
  }
  // D11 / S-L6: a read-only page never syncs. Every task kind is skipped, so
  // no pull lands over it and no conflict is raised.
  if (_storeReadOnly()) return skip('storage-read-only');
  // m16: the sync view could not be read yet (fbInit's read threw): nothing
  // runs until it is (retried on the store's next status event).
  if (!_syncViewReady) {
    // Judged again once the read succeeds (review 13b m2).
    if (task.kind === 'upload' && task.auto) _rejudgeAfterReady = true;
    _ensureSyncViewReady();
    return skip('storage-unavailable');
  }
  return null;
}

// The dequeue guards that read storage, from spec §7.3 step 3 on, run holding
// the sync lock. Returns the skip result to settle the task with, or null to
// run it; throws not-signed-in for upload-class tasks. Step 5 (switch, clean,
// firewall, Unknown baseline, §8 comparison) belongs to the task bodies
// (_uploadTask, _resolveLocalTask, _resolveCloudImport).
async function _dequeueGuard(task, ctx) {
  const skip = (reason) => _skipResult(task.kind, reason);
  const isUpload = _UPLOAD_TASK_KINDS.has(task.kind);
  // 3. Storage and auth, for every task: each one ends up writing keys back.
  // One readConsistent under the sync lock: its session check
  // is the D16 mapping, and its sync view says whether this is an account
  // switch.
  const read = await _readSyncStorage(ctx);
  if (!ctx.alive()) return skip('session-changed');
  const cleared = _checkStorageForWrite(read);
  if (cleared) return skip(cleared);
  ctx.storageRead = read;
  _noteSwitching(ctx, read.consistent);
  // The mirror follows this in-lock read; step 4 below decides on it.
  // The pill, the sidebar and an open dialog follow a mirror it moved at once
  // (the task body may show nothing of its own).
  const shownBefore = _pendingShown(_conflictPending);
  const pending = _mirrorOwnPending(read.view, ctx.sessionId, read.consistent.authSessionId, ctx.epoch);
  if (_pendingShown(pending) !== shownBefore) _updateSyncUI();
  // Second line of defence: the public entry points already reject a
  // signed-out caller before queueing (preflight C3).
  // Deleting an account does not need a verified email (its Firestore DELETE
  // is best-effort for exactly that case).
  const verified = task.kind === 'delete-account' || fbIsEmailVerified();
  if (!fbIsSignedIn() || !verified) {
    if (isUpload) throw new CloudSyncError('not-signed-in', 0);
    return skip('not-signed-in');
  }
  // §6.7 / D12: a quarantine pauses automatic sync, and no upload may send the
  // lossy result before consent. A manual upload is re-asked by the UI
  // (_handleSyncBtn); a manual pull and choose-cloud still run.
  if (_storeQuarantined()
      && (_UPLOAD_TASK_KINDS.has(task.kind) || (task.kind === 'pull' && task.auto))) {
    return skip('quarantined');
  }
  // §6.5 / D25: a cloud of a newer format pauses sync: no upload, no
  // automatic pull. A manual pull and choose-cloud still run (each judges the
  // cloud again, _pullCore).
  if (_cloudFormatTooNew
      && (_UPLOAD_TASK_KINDS.has(task.kind) || (task.kind === 'pull' && task.auto))) {
    return skip('format-too-new');
  }
  // 4. Pending conflict, of this in-lock read. A pull is not intercepted (its
  // landing is constrained instead, see _pullCore).
  if (task.kind === 'upload' && pending) {
    // An auto upload must not run over it; a manual one re-surfaces the
    // dialog (fired by the executor, labelled manual-upload) without a request.
    if (!task.auto) {
      ctx.notifyConflict = true;
      ctx.notifyTrigger = 'manual-upload';
    }
    return skip('conflict-pending');
  }
  // The conflict choices need the very pending their dialog rendered:
  // gone (another page's choice came first) is no-conflict, another
  // id (a newer cloud version) is conflict. Choose-local and start-blank also
  // need the cloud version they captured at enqueue (their precondition).
  // Start-blank is no upload: a pending quarantine does not skip it (it
  // clears the quarantine, R3-7); an account deletion drops it as
  // session-changed, as choose-cloud.
  if (_RESOLVE_TASK_KINDS.has(task.kind)) {
    if (!pending) return skip('no-conflict');
    if (pending.id !== task.captured.id) return skip('conflict');
    if ((task.kind === 'resolve-local' || task.kind === 'resolve-blank')
        && (pending.info.cloudState !== task.captured.cloudState
          || pending.info.cloudRaw !== task.captured.cloudRaw)) {
      return skip('conflict');
    }
  }
  return null;
}

// Settle every not-yet-started task with its skip result and empty the queue.
function _dropQueuedSyncTasks(reason) {
  const dropped = _syncQueue;
  _syncQueue = [];
  for (const task of dropped) task.resolve(_skipResult(task.kind, reason));
}

// Unified session reset for sign-out, sign-in and sign-up (spec §7.4).
// Synchronous on purpose: it runs inside tasks (via _clearAuth) and must never
// wait for the queue or the running task — the running task notices the epoch
// change after its current await and exits with zero writes.
function _resetSession() {
  _authEpoch += 1;
  // A task of this session waiting for the sync lock stops waiting; a
  // grant already held stays with its task body until that ends.
  _sessionAbort.abort();
  _sessionAbort = new AbortController();
  _clearFirstPullRetry();
  _clearRelandRetry();
  _clearUploadRetry();
  _dropQueuedSyncTasks('session-changed');
  clearTimeout(_syncTimer);
  _syncTimer = null;
  // The mirror of the session being torn down (memory only: the store clears
  // the stored pending in the same set as the new session), its deferred
  // dialog and its re-check.
  _setPendingMirror(null);
  _deferredConflictNotice = null;
  _clearPendingRecheck();
  // And the work deferred while the store initialized (Task 13b).
  _pendingPullAfterInit = null;
  _uploadDeferredForInit = false;
  // A sync event noted while the previous session's view read was not done
  // is that session's: the next read judges the view afresh.
  _syncEventWhileNotReady = false;
  // A newer cloud format pauses this session only: the next one judges again.
  _cloudFormatTooNew = false;
  // The cloud baseline belongs to the previous session: the new one must
  // re-establish it with a pull. Persisted keys are only removed by _clearAuth.
  _cloudBaseline = { kind: 'unknown' };
  _lastCloudTs = 0;
}

// Records that the local state is now based on the cloud version `baseline`
// (spec §7.4): the baseline, the baseline account and, when given, the synced
// cid, in ONE store write (LithiumStore.updateSync, stage 2 ruling F8). Shared
// by every adoption and upload success. syncedCid must have been captured by
// the caller in the same synchronous block as the payload or adopt decision it
// describes (spec §6.5, D16); omitted, the synced cid stays as it is — unless
// the view read in the lock names another account (or none, a first sign-in):
// that synced cid describes no version of this account's cloud, so it is
// cleared (D6; addendum B 0.9).
// Returns false when the session changed (stop, no more writes); a write the
// store did not make throws storage-unavailable.
// markCloudReland: this version holds the content a
// consented cloud quarantine asked to send (an upload's success, an in-flight
// hit): the store marks that record re-landed in the same write.
// clearInflight: the in-flight list is cleared in the same
// write (an upload's success, an in-flight hit; not cloudEmpty, importEmpty
// or an ordinary adoption, as the in-memory record before it).
// The stored pending is always cleared in the same write:
// every caller adopts a version of this account's cloud, after which no
// pending may stay (an upload's success, an in-flight hit, cloudEmpty, a
// pristine switch, the automatic "unchanged" path); no caller has to ask.
async function _adoptCloudVersion(ctx, baseline, { syncedCid, markCloudReland = false, clearInflight = false } = {}) {
  const epoch = _authEpoch;
  const uid = _uid;
  const r = await LithiumStore.updateSync((view) => {
    let synced = {};
    if (syncedCid !== undefined) synced = { syncedCid };
    else if (view.baseUid !== uid) synced = { syncedCid: null };
    const inflight = clearInflight ? { inflight: null } : {};
    return { ...view, baseline: _baselineToView(baseline), baseUid: uid, ...synced, ...inflight, pending: null };
  }, { sessionId: ctx.sessionId, syncGrant: ctx.syncGrant, markCloudReland });
  if (!ctx.alive() || r.status === 'session-changed') return false;
  if (r.status !== 'ok') {
    throw new CloudSyncError('storage-unavailable', 0, new Error(`Sync view not written: ${r.status}`));
  }
  _adoptSyncView(r.view, epoch);
  _mirrorOwnPending(r.view, ctx.sessionId, ctx.sessionId, epoch);
  return true;
}

// Upload task body, after the dequeue guards (_dequeueGuard, spec §7.3 steps
// 1–4): the step-5 guards, the §8 storage re-read, a baseline or compare
// pull when it calls for one, then the PATCH with its recovery pull and retry
// (_pushWithRecovery; D5c on its I4 read).
// manual: explicit user upload (the manual button), which bypasses the
// switch-pending and clean guards on purpose; the firewall still applies.
// (Choose-local has its own body, _resolveLocalTask.)
async function _uploadTask(ctx, { manual }) {
  if (!ctx.alive()) return { uploaded: false, reason: 'session-changed' };

  // While an account switch is unresolved, automatic uploads must not run: the
  // local state still contains the previous account's data and would be
  // PATCHed into the signed-in account's document. Judged from the task's
  // in-lock storage read.
  if (!manual && _ctxSwitching(ctx)) return { uploaded: false, reason: 'switch-pending' };

  // One read for the clean skip and the descent check (review B2): the synced
  // cid fresh, the record taken in the same synchronous block after it.
  const syncedCid = await _refreshSyncedCid();
  if (!ctx.alive()) return { uploaded: false, reason: 'session-changed' };
  const record = _storeSnapshot();
  const dirty = _isDirtyAgainst(record, syncedCid);
  if (!manual && !dirty) return { uploaded: false, reason: 'clean' };
  // D7 / review B2: a dirty record that does not descend from the synced one
  // (shell rebuild with continue-sync, untrusted migration, partial write) is
  // never PATCHed directly: a forced pull compares it with the cloud first
  // (same content: adopted and clean; different: a conflict). So is the first
  // upload after a fork event (D29). Choose-local and choose-cloud's import
  // are exempt: they are the user's decision after a comparison.
  const compareFirst = _needsCompare(record, syncedCid);
  // The record an internal pull found the cloud empty for (importable, R-T13e).
  ctx.importCid = null;

  // A read-only page (failed storage read) holds no real data; uploading it
  // would overwrite the real cloud document — an unrecoverable direction.
  // Every upload path is blocked, including the forced manual one (D11).
  if (_storeInitializing()) return { uploaded: false, reason: 'store-initializing' };
  if (_storeReadOnly()) return { uploaded: false, reason: 'storage-read-only' };

  // §8: re-read storage right before any request. The dequeue read cannot be
  // reused — other awaits may separate it from the PATCH. Internal pulls of
  // this task reuse this read (ctx.storageRead).
  const read = await _readSyncStorage(ctx);
  if (!ctx.alive()) return { uploaded: false, reason: 'session-changed' };
  ctx.storageRead = read;
  // The stored record is the synced one (or pristine): nothing to upload, whatever this page's
  // snapshot shows. A snapshot never holds an edit storage lacks (commits are written first), so a
  // dirty-looking snapshot here only lags another page's write (its events schedule an upload);
  // comparing it would GET and land the same content again.
  if (!manual && read.ok && read.consistent.clean) return { uploaded: false, reason: 'clean' };
  const decision = _decideUploadStorage(read, _cloudBaseline);

  if (decision === 'baseline-pull') {
    // An Unknown baseline has no precondition to send: establish it first with
    // a baseline pull in this same hold (spec §5.3). A failure rejects with the
    // baseline still Unknown and the local state dirty; no automatic retry.
    // This also covers a failed startup pull: the next upload pulls first.
    ctx.budget.baselineGet -= 1;
    const pull = await _pullCore(ctx, {
      mode: 'forced', trigger: 'baseline', compareWhenClean: manual || compareFirst, reuseStorageRead: true,
      fastForward: true,
    });
    _noteJudged(ctx, pull);
    const stop = _uploadStopAfterPull(pull);
    if (stop) return stop;
  } else if (decision !== 'proceed') {
    return { uploaded: false, reason: decision };
  } else if (compareFirst) {
    ctx.budget.baselineGet -= 1;
    const pull = await _pullCore(ctx, {
      mode: 'forced', trigger: 'upload-compare', compareWhenClean: true, reuseStorageRead: true,
    });
    _noteJudged(ctx, pull);
    const stop = _uploadStopAfterPull(pull);
    if (stop) return stop;
  }

  const r = await _pushWithRecovery(ctx, { compareWhenClean: manual, requireDescent: true, manual });
  if (r.reason !== 'compare-needed') return r;
  // Ruling R-T13d: the record left its synced ancestry (or a fork event came)
  // between the check above and the payload capture: compare now, once, with
  // the recovery budget; the pull re-reads storage itself.
  if (ctx.budget.recoveryGet <= 0) return { uploaded: false, reason: 'retry-exhausted' };
  ctx.budget.recoveryGet -= 1;
  const pull = await _pullCore(ctx, { mode: 'forced', trigger: 'upload-compare', compareWhenClean: true });
  _noteJudged(ctx, pull);
  const stop = _uploadStopAfterPull(pull);
  if (stop) return stop;
  const retry = await _pushWithRecovery(ctx, { compareWhenClean: manual, requireDescent: true, manual });
  // Moved again: give up this round (the record's own data event schedules the next one).
  return retry.reason === 'compare-needed' ? { uploaded: false, reason: 'local-changed' } : retry;
}

// D7 / review B2: a dirty record that does not descend from the synced one, or
// any upload after a fork event (D29), is compared with the cloud before a PATCH.
// After an upload task's internal pull (ruling R-T13e): only a cloud-empty
// result makes a record importable as it is (there is nothing in the cloud a
// non-descendant could overwrite), and only the one that pull saw the empty
// cloud for (ctx.emptyCloudCid, set by _pullCore itself, never a snapshot read
// afterwards). Any other record must descend from the synced cid.
function _noteJudged(ctx, pull) {
  ctx.importCid = pull && pull.outcome === 'cloud-empty' ? ctx.emptyCloudCid : null;
}

// A pull compared a snapshot taken when _forkSeq was `seq`: forks up to then are covered.
function _noteForkCompared(seq) {
  if (seq > _forkComparedSeq) _forkComparedSeq = seq;
}

function _forkUncompared() {
  return _forkSeq !== _forkComparedSeq;
}

// A dirty record that does not descend from the synced one.
function _nonDescendant(record, syncedCid) {
  return _isDirtyAgainst(record, syncedCid) && !LithiumRecords.descends(record.anc, syncedCid);
}

function _needsCompare(record, syncedCid) {
  return _forkUncompared() || _nonDescendant(record, syncedCid);
}

// What an upload does after one of its internal pulls (baseline or recovery).
// Returns a PushResult skip to stop with, or null to go on and PATCH.
//   cloud-empty: the pull set the Absent / empty-document baseline; the PATCH
//     that follows is the import, whether or not the local state is dirty
//     (spec §5.3, §6.2). Only for this account's own cloud, or a first
//     sign-in's pristine record (Q2): while the baseline account is not this
//     one the pull asks instead (the import pending,
//     'conflict') or, over a switch's pristine record, adopts the empty cloud
//     (switch-adopted-empty: up-to-date).
//   conflict / any non-landing outcome: stop with that reason.
//   landed or adopted: only edits the pull did not cover are left to upload.
function _uploadStopAfterPull(pull) {
  if (pull.outcome === 'cloud-empty') return null;
  // Addendum B 0.9 (R3-8): a pristine record adopted an account switch's empty
  // cloud; there is nothing to upload until the first edit.
  if (pull.outcome === 'switch-adopted-empty') return { uploaded: false, reason: 'up-to-date' };
  if (pull.outcome === 'conflict') return { uploaded: false, reason: 'conflict' };
  if (pull.outcome !== 'applied' && pull.outcome !== 'unchanged' && pull.outcome !== 'adopted') {
    return { uploaded: false, reason: pull.outcome };
  }
  if (_conflictPending) return { uploaded: false, reason: 'conflict' };
  if (!_isDirty()) return { uploaded: false, reason: 'up-to-date' };
  return null;
}

// _pushWithRecovery's default step after its recovery pull: stop as
// _uploadStopAfterPull says, or retry against the baseline that pull wrote.
function _uploadAfterPull(pull) {
  const stop = _uploadStopAfterPull(pull);
  return stop ? { stop } : { precondition: undefined };
}

// PATCH with recovery (spec §6.2, §7.5), shared by every task that uploads.
// A precondition-class rejection is handled here, never thrown and never
// toasted — and so is a D5c refusal on the I4 read (_pushCore's
// recovery-needed, which spends the same recoveryGet budget):
// one forced recovery pull in this same hold, then, when its outcome
// still calls for an upload, one retry PATCH against the baseline that pull
// wrote. Each step is bounded by ctx.budget; running out returns
// retry-exhausted with the local state left dirty. Other errors propagate.
// precondition: explicit precondition for the first PATCH (undefined: the
// stored baseline of the I4 block's readConsistent, see _pushCore).
// compareWhenClean: passed to the recovery pull (manual upload, choose-local).
// afterRecoveryPull(pull): what follows the recovery pull — { stop: PushResult }
// to stop, or { precondition } for the retry (undefined: the baseline that
// pull wrote). Choose-local retries a cloud-absent mark from its pending
// conflict instead, since a pull never moves the baseline while one is
// pending (spec §7.3).
// requireDescent: an automatic or manual upload (not choose-local / choose-cloud's
// import): _pushCore re-checks the B2 condition on the payload it takes (the
// store state it re-checks for every caller). manual: the upload is the manual button's (passed through
// to that re-check: only it may send a clean or pristine record).
async function _pushWithRecovery(ctx, {
  precondition, compareWhenClean = false, afterRecoveryPull = _uploadAfterPull, requireDescent = false,
  manual = false,
} = {}) {
  const stopIdle = (reason) => {
    _syncState = 'idle';
    _updateSyncUI();
    return { uploaded: false, reason };
  };
  let pre = precondition;
  for (;;) {
    if (ctx.budget.patch <= 0) return stopIdle('retry-exhausted');
    _syncState = 'uploading';
    _lastSyncError = null;
    _updateSyncUI();
    try {
      // D5c only for the upload task's PATCHes.
      const r = await _pushCore(ctx, { precondition: pre, requireDescent, manual, d5c: requireDescent });
      if (r.reason !== 'recovery-needed') return r;
    } catch (err) {
      if (!_isPreconditionError(err?.code)) throw err;
    }
    // The rejected PATCH may have landed after a session change: the recovery
    // pull would then read (and write for) the new account.
    if (!ctx.alive()) return stopIdle('session-changed');
    if (ctx.budget.recoveryGet <= 0) return stopIdle('retry-exhausted');
    ctx.budget.recoveryGet -= 1;
    _syncState = 'downloading';
    _updateSyncUI();
    // A whole PATCH round trip separates this pull from the body's §8 re-read
    // (another tab may have signed out meanwhile), so it re-reads storage
    // itself before landing or writing keys back.
    // R-DC1: fast-forward allowed; compareWhenClean (manual upload,
    // choose-local) and a pending conflict exclude it inside _pullCore.
    const pull = await _pullCore(ctx, {
      mode: 'forced', trigger: 'upload-precondition', compareWhenClean, fastForward: true,
    });
    _noteJudged(ctx, pull);
    const next = afterRecoveryPull(pull);
    if (next.stop) return next.stop;
    pre = next.precondition;
  }
}

// Rulings R-FIN4 and stage-2 final fix (f): why the payload snapshot `record`
// must not be PATCHed by ANY caller, judged on the store state, in the order of
// the task's start guards; null to go on. A reload finishing during a task's
// awaits can leave the store initializing (a pending-init view with lossy or
// default fields and no cid), read-only (an unsupported-schema view keeps its
// fields) or quarantined; none of them is real stored data to upload (D11, D12).
// Choose-local and choose-cloud's import are stopped by a pending quarantine at
// their start too (dequeue guard / start guard, Addendum A row 14), so no caller
// is exempt.
function _storeStateRefusal(record) {
  if (_storeInitializing()) return 'store-initializing';
  if (_storeReadOnly()) return 'storage-read-only';
  if (_storeQuarantined()) return 'quarantined';
  if (typeof record.cid !== 'string') return 'storage-read-only';
  return null;
}

// Addendum B 0.9 (R4-4): "bring the current shortcuts" from the switch-empty
// dialog (ctx.keepLocalCid, set by that choice only) uploads the very record
// the dialog showed: a record changed since (another page's edit, or its
// "start blank" landing a pristine record) is refused as local-changed and
// the dialog asks again. Not part of _storeStateRefusal: a first sign-in's
// pristine empty-cloud import (§17 row 47) is not affected.
function _keepLocalRefusal(ctx, record) {
  if (!ctx.keepLocalCid) return null;
  return record.cid !== ctx.keepLocalCid || record.pristine === true ? 'local-changed' : null;
}

// Ruling R-T13d / R-T13e: why an upload task's (requireDescent) payload snapshot
// `record` must not be PATCHed (a skip reason), or null to send it: the record
// itself, after _storeStateRefusal. An internal pull's empty-cloud import
// (record.cid === ctx.importCid) is exempt from the clean and descent checks, as
// at the task's start. Clean and descent are the readConsistent `c` the record
// was taken from.
function _descentRefusal(ctx, record, manual, c) {
  const imported = record.cid === ctx.importCid;
  if (!manual && !imported && c.clean) return 'clean';
  if (_forkUncompared() || (!c.clean && !c.descends && !imported)) return 'compare-needed';
  return null;
}

// One PATCH of the current local state plus the success bookkeeping. No
// guards: callers (task bodies) decide whether an upload may run. The §8
// re-read and decision belong to the calling body (_uploadTask,
// _resolveLocalTask and _resolveCloudImport, whose exemptValueDiff a check
// here would override). Its I4 block follows that re-read and the token
// await, and takes the payload from its own readConsistent;
// it appends the upload's in-flight entry before the PATCH under the task's
// sync grant and sends nothing when that write is not made
// (lock-lost: the grant is gone).
// d5c (the upload task's PATCHes only, d5c = requireDescent):
// a stored sync view other than this page's memory (another page uploaded or
// landed) is adopted on this same read when D5c holds (_d5cHolds), and the
// PATCH goes out against it; otherwise { uploaded: false, reason:
// 'recovery-needed' }, which _pushWithRecovery answers with its recovery pull.
// Choose-local and choose-cloud's import never judge D5c: their explicit or
// captured precondition is the server's to judge.
// precondition: explicit { updateTime } | { exists: false }; defaults to the
// stored baseline of the I4 block's readConsistent (never memory alone).
// requireDescent (rulings R-T13d, R-T13e): the B2 / fork condition is judged
// again, unconditionally, on the record the payload is taken from, in the I4
// block. A dirty non-descendant (unless an internal pull of this task found the
// cloud empty for exactly that record: the import) or a fork event no compare
// has covered is never PATCHed: { uploaded: false, reason: 'compare-needed' }.
// For every caller (choose-local and choose-cloud's import included) the store
// state the task's start guards relied on is judged again on the same snapshot
// (rulings R-FIN4, final fix f): a reload during the task's awaits may have
// left the store initializing, read-only (unsupported schema included) or
// quarantined, or the record without a cid; none of them is PATCHed
// (_storeStateRefusal). With requireDescent a clean / pristine record is not
// PATCHed either (_descentRefusal). manual: the manual button's upload, which
// may send a clean or pristine record.
async function _pushCore(ctx, { precondition, requireDescent = false, manual = false, d5c = false } = {}) {
  const token = await _getToken();
  const stopIdle = (reason) => {
    _syncState = 'idle';
    _updateSyncUI();
    return { uploaded: false, reason };
  };
  if (!ctx.alive()) return stopIdle('session-changed');
  if (_accountDeleting) return stopIdle('account-deleting');
  // §6.5 / D25: never overwrite a cloud of a newer format (every caller; the
  // dequeue guard already stops upload tasks).
  if (_cloudFormatTooNew) return stopIdle('format-too-new');
  if (!token) throw new CloudSyncError('not-signed-in', 0);
  // The payload, cidAtStart and the clean / descent judgment come
  // from ONE readConsistent taken after the token (storage, not this page's
  // cache); a failed read fails closed.
  let c;
  try {
    c = await LithiumStore.readConsistent();
  } catch (err) {
    _syncState = 'idle';
    _updateSyncUI();
    throw new CloudSyncError('storage-unavailable', 0, err);
  }

  // I4 (spec §3.1), segment 1: from here to the in-flight write is one
  // synchronous block — no await. The epoch, the stored session, the
  // precondition, uid, cidAtStart, the payload and its hash all describe the
  // same read, so a sign-out/sign-in or an edit during the token await cannot
  // slip between them.
  if (!ctx.alive() || !c.sessionOk(ctx.sessionId)) return stopIdle('session-changed');
  if (_accountDeleting) return stopIdle('account-deleting');
  // The default precondition is the stored baseline of the same read;
  // an Unknown one (another page's sign-out flags it, the session check above
  // already catches that) is never sent.
  const storedBaseline = _baselineFromView(c.sync.baseline);
  if (!precondition && storedBaseline.kind === 'unknown') return stopIdle('baseline-cleared');
  if (d5c && !_memoryHoldsView(c.sync)) {
    if (!_d5cHolds(c, ctx.sessionId)) return stopIdle('recovery-needed');
    // D5c: the record descends from the stored synced version (or is it):
    // adopt that view; the PATCH below is sent against its baseline. A clean
    // record then ends as clean (_descentRefusal), sending nothing.
    _adoptSyncView(c.sync, ctx.epoch);
  }
  const pre = precondition ?? _preconditionFromBaseline(storedBaseline);
  const uid = _uid;
  // Edits made after this point (while the request is in flight) get a new
  // cid, stay dirty and are picked up by a follow-up upload. The body (from
  // snap) and cidAtStart also make this upload's in-flight entry (spec §6.3,
  // D16).
  const record = _recordOfConsistent(c);
  // The store state first: a pending initialization without fields is
  // reported as initializing, not read-only (its own toast).
  const refusal = _storeStateRefusal(record)
    ?? (c.quarantined || record.lossy ? 'quarantined' : null)
    ?? (record.fields === null ? 'storage-read-only' : null)
    ?? _keepLocalRefusal(ctx, record)
    ?? (requireDescent ? _descentRefusal(ctx, record, manual, c) : null);
  if (refusal) return stopIdle(refusal);
  const cidAtStart = record.cid;
  const snap = record.fields;
  const body = _buildUploadBody(snap, Date.now());
  // Oversized uploads are rejected before any network request so the user
  // gets the actionable toast instead of the server's generic rule 403.
  if (_isPayloadTooLarge(body)) {
    throw new CloudSyncError('payload-too-large', 413);
  }
  // The end of segment 1 appends this upload's in-flight entry
  // in one updateSync. That write goes through guardedWrite with the sync
  // grant: it is also the rule-3 pre-check of that grant (never
  // isValid(): a long-queued grant would be judged lost before its first
  // heartbeat, spec §17 row 34 ③). Not ok: no PATCH. session-changed ends
  // silently (no error shown); lock-lost is re-armed.
  const entry = { uid, payloadHash: _payloadHashOf(JSON.parse(body).fields), cidAtStart };
  const w = await LithiumStore.updateSync((view) => ({ ...view, inflight: _appendInflight(view.inflight, entry) }), {
    sessionId: ctx.sessionId, syncGrant: ctx.syncGrant,
  });
  if (w.status === 'session-changed') return stopIdle('session-changed');
  if (w.status === 'lock-lost') return stopIdle('lock-lost');
  if (w.status !== 'ok') {
    _syncState = 'idle';
    _updateSyncUI();
    throw new CloudSyncError('storage-unavailable', 0, new Error(`Pre-PATCH sync write not made: ${w.status}`));
  }
  // Segment 2 (synchronous, up to the request): the session, the deletion and
  // the grant are judged once more. invalidated is a one-way flag, no lease
  // computation; it also covers an updateSync that settled 'ok' by a re-read
  // after its grant was lost. An edit meanwhile is only a new
  // cid, uploaded by a later task.
  if (!ctx.alive()) return stopIdle('session-changed');
  if (_accountDeleting) return stopIdle('account-deleting');
  if (ctx.syncGrant && ctx.syncGrant.invalidated) return stopIdle('lock-lost');
  ctx.budget.patch -= 1;
  // Whatever happens to this PATCH, its entry is on record already: an
  // outcome left unknown (network failure or timeout: _timedFetch's network
  // with status 0; a 2xx without a usable updateTime) and a definite
  // rejection (precondition, rules, any other HTTP error, a 401/403 whose
  // token refresh then failed) alike leave the list as it is; a later pull recognises the payload if it is what the cloud holds.
  // The baseline is left as it was and the local state stays dirty.
  const cloudUpdateTime = await _fsSet({ url: _docUrl(uid) + _preconditionQuery(pre), token, body });

  // The response landed after the identity changed (sign-out/sign-in while the
  // request was in flight). This upload belongs to the previous session: drop
  // it with zero bookkeeping writes — persisting its server time or syncing
  // the baseline against a null/other uid would destroy the persisted switch
  // signal and let the old account's local items be uploaded to the new one.
  if (!ctx.alive()) return { uploaded: false, reason: 'session-changed' };

  // A 2xx without a usable updateTime: the write probably happened, but there
  // is no version to base on.
  const cloudBaseline = cloudUpdateTime ? _knownBaseline(cloudUpdateTime) : null;
  if (!cloudBaseline) {
    throw new CloudSyncError('firestore', 0, new Error(cloudUpdateTime
      ? 'Invalid updateTime from server' : 'No updateTime in response'));
  }
  const serverMs = _updateTimeToMs(cloudUpdateTime);
  // The cloud now holds the record cidAtStart, so it becomes the sync baseline
  // and the synced cid (an edit made meanwhile has another cid: still dirty).
  // The outcome is known: the in-flight list is cleared in that same write.
  // A session change during the bookkeeping stops it with the
  // local state still dirty — the safe direction (spec §7.4); so does a lost
  // grant, the list then keeping this upload's entry for a later pull.
  // A consented cloud quarantine's content is in the cloud now: no re-landing
  // needed.
  if (!(await _adoptCloudVersion(ctx, cloudBaseline, {
    syncedCid: cidAtStart, markCloudReland: true, clearInflight: true,
  }))) {
    return { uploaded: false, reason: 'session-changed' };
  }
  // A successful upload resolved any pending: that write cleared it (the
  // cloud now holds the local state this upload carried).

  _syncState = 'idle';
  _updateSyncUI(serverMs);
  if (_isDirty()) scheduleSyncToCloud();
  return { uploaded: true, ts: serverMs };
}

// options.force: manual upload (not mergeable, bypasses the switch-pending
// and clean guards; a pending conflict re-surfaces the dialog instead and
// skips with conflict-pending). Otherwise an auto upload that merges with a
// queued auto upload.
// Resolves { ok: true, skipped, reason?, ts? }; rejects with CloudSyncError.
function syncToCloud(options = {}) {
  const { force = false } = options;
  // Checked before queueing (not only at dequeue) so a signed-out caller gets
  // an immediate rejection instead of waiting behind other tasks.
  if (!fbIsSignedIn() || !fbIsEmailVerified()) {
    const err = new CloudSyncError('not-signed-in', 0);
    _markSyncError(err);
    return Promise.reject(err);
  }
  const manual = !!force;
  return _enqueueSync({
    kind: 'upload',
    auto: !manual,
    manual,
    run: (ctx) => _uploadTask(ctx, { manual }).catch(_markSyncErrorAndThrow),
  }).then((r) => (r.uploaded
    ? { ok: true, skipped: false, ts: r.ts }
    : { ok: true, skipped: true, reason: r.reason }));
}

// Pull core: GET the cloud document and run the pull decision tree. No lock:
// callable from any task body. A session change after any await exits with
// zero further writes. A detected conflict sets the pending record and
// ctx.notifyConflict; the executor fires the hook after the task's last step.
// While a conflict is pending (any mode but resolve-cloud) the pending rules
// of spec §7.3 apply: see pendingRules below.
// Returns PullResult { applied, outcome, cloud? }; cloud ('not-found' |
// 'empty') comes with cloud-empty, and with a conflict that marked the
// pending cloud-absent.
// compareWhenClean: compare contents even when the local state is clean, so a
// difference becomes a pending conflict instead of a silent landing (manual
// upload's baseline pull, spec §5.1).
// reuseStorageRead: an internal pull of an upload task, which has just done
// the full §8 re-read (ctx.storageRead); a standalone pull re-reads storage
// after its GET instead.
// expectedLocal: choose-cloud's store snapshot captured at click time (D10);
// otherwise the pull takes the current one. relanded: this is the one re-pull
// after a local-changed landing (_afterLocalChanged).
// fastForward (ruling R-DC1): the caller allows the descendant fast-forward
// below — an automatic pull, and an automatic upload's baseline / recovery
// pulls and its pull after a rejected precondition. Never for choose-cloud,
// the manual pull or a comparing pull (compareWhenClean: manual upload,
// choose-local, the D7 / D29 upload-compare), whose purpose is the compare.
// The landing goes through LithiumStore.replace (stage 2 Task 11), so a store
// is required; the page re-renders from the store's data event.
async function _pullCore(ctx, {
  mode, trigger, compareWhenClean = false, reuseStorageRead = false, expectedLocal = null, relanded = false,
  fastForward = false,
}) {
  // ctx.emptyCloudCid (ruling R-T13e): the record this pull saw an empty cloud
  // for (cloudEmpty); null otherwise. The upload task's import candidate.
  ctx.emptyCloudCid = null;
  const sessionChanged = () => {
    _syncState = 'idle';
    _updateSyncUI();
    return { applied: false, outcome: 'session-changed' };
  };
  const doc = await _fsGet();

  // The GET response landed after the identity changed (sign-out/sign-in
  // while it was in flight). Drop it with zero bookkeeping writes.
  if (!ctx.alive()) return sessionChanged();

  // §8 / §7.3 step 3 before any landing or key write: storage must be
  // readable and the auth key still present (another tab may have signed out
  // during the GET). Only these two rows; the baseline value is not compared.
  const read = reuseStorageRead && ctx.storageRead ? ctx.storageRead : await _readSyncStorage(ctx);
  if (!ctx.alive()) return sessionChanged();
  const cleared = _checkStorageForWrite(read);
  if (cleared) {
    _syncState = 'idle';
    _updateSyncUI();
    return { applied: false, outcome: cleared };
  }
  // A real account switch (a previous baseline account other
  // than this one), from this read; and whether the baseline account is not
  // this one at all (none included): see importEmpty below.
  _noteSwitching(ctx, read.consistent);
  ctx.localWriter = read.consistent.writer;
  const switching = _ctxSwitching(ctx);
  const baselineNotOwn = _ctxBaselineNotOwn(ctx);
  // The mirror follows this in-lock read: every decision below on the
  // pending (the pending rules, "start blank", the lossy backup's reuse,
  // _writePending's kept / written) is this read's.
  _mirrorOwnPending(read.view, ctx.sessionId, read.consistent.authSessionId, ctx.epoch);

  // Addendum B 0.9 (R4-5): "start blank" answers only its switch-empty
  // conflict; resolved meanwhile (another page's choice), this pull ends
  // without touching anything.
  if (mode === 'blank' && !_isSwitchEmptyConflict(_pendingInfo(_conflictPending))) {
    _syncState = 'idle';
    _updateSyncUI();
    return { applied: false, outcome: 'no-conflict' };
  }

  // While a conflict is pending, every pull but choose-cloud's follows the
  // pending rules (spec §7.3): it never lands a different cloud, never moves
  // the baseline and never marks the local state clean; only the same content
  // resolves the conflict (through the ordinary landing below).
  const pendingRules = !!_conflictPending && mode !== 'resolve-cloud';

  // Pending + cloud without data: mark the pending cloud-absent (404 and an
  // empty document kept apart, choose-local needs either precondition) and
  // refresh the dialog. Choose-local's import resolves it later (§6.2).
  const markCloudAbsent = async (cloudState, cloudRaw, cloudUpdateTime) => {
    const written = await _writePending(ctx, _conflictInfoFor(ctx, {
      cloudCounts: { shortcuts: 0, folders: 0 }, cloudUpdateTime, cloudRaw, cloudState, trigger,
    }));
    if (!written) return sessionChanged();
    return { applied: false, outcome: 'conflict', cloud: cloudState };
  };

  // Nothing to pull: the signed-in account's state is now considered the
  // baseline, so subsequent automatic uploads are allowed again. A 404
  // (Absent) and an existing document without fields (Known) are distinct
  // baselines (I2).
  // emptyCloudCid: the record on display when the empty cloud was seen (an upload
  // task may import exactly that one); a fork seen by then is covered too, as
  // there is nothing in the cloud to overwrite (ruling R-T13e).
  // The display follows the adoption: "cloud empty" shows at once.
  const cloudEmpty = async (baseline, cloud) => {
    const judged = _storeSnapshot();
    const forkSeq = _forkSeq;
    _syncState = 'idle';
    if (!(await _adoptCloudVersion(ctx, baseline))) return sessionChanged();
    _updateSyncUI();
    _noteForkCompared(forkSeq);
    ctx.emptyCloudCid = judged && typeof judged.cid === 'string' ? judged.cid : null;
    return { applied: false, outcome: 'cloud-empty', cloud };
  };

  // §7.1 (D18, Q1): while the stored
  // baseline account is not this one (an account switch, or a device that never
  // synced: baseUid null), an empty cloud is never cloudEmpty's "adopt, upload,
  // importable" in any mode: the local data goes into this account only through
  // the user's choice (the import ask).
  //  - "start blank" re-judging its own switch-empty conflict (mode 'blank',
  //    R4-2): blank-ready with this baseline and the sync view this pull read
  //    (the resetToDefaults CAS), whatever the local record;
  //  - a quarantine (§7.1 condition ④): nothing is asked and
  //    nothing adopted, the forced switch first pull included ('quarantined');
  //    the consenting page pulls again at once (_afterQuarantineLifted);
  //  - a pristine local record (condition ②, Q2, D7), judged on this pull's
  //    in-lock read (the page snapshot may lag another
  //    page's committed edit): nothing to bring along; the empty baseline is
  //    adopted with no synced cid and nothing is uploaded until the first edit
  //    (a switch: switch-adopted-empty, R3-8; a first sign-in: cloudEmpty, as
  //    before);
  //  - otherwise the import pending (markCloudAbsent's shape, kind 'import',
  //    _writePending) and its dialog: the switch-empty variant, or the first
  //    sign-in's ask. A conflict pending meanwhile becomes it (one slot).
  // ctx.emptyCloudCid stays null: no internal pull makes an import candidate.
  const importEmpty = async (baseline, cloudState, cloudRaw, cloudUpdateTime) => {
    if (mode === 'blank' && _isSwitchEmptyConflict(_pendingInfo(_conflictPending))) {
      _syncState = 'idle';
      _updateSyncUI();
      return { applied: false, outcome: 'blank-ready', baseline, view: read.view };
    }
    // Before the pristine check (pinned by a test): under a quarantine nothing
    // is adopted either, pristine or not. Both halves: this page's memory may
    // not have heard another page's quarantine write yet (the in-lock read).
    if (_storeQuarantined() || read.consistent.quarantined) {
      _syncState = 'idle';
      _updateSyncUI();
      return { applied: false, outcome: 'quarantined' };
    }
    const local = _recordOfConsistent(read.consistent);
    if (local.pristine === true && local.fields !== null && typeof local.cid === 'string') {
      if (!switching) return cloudEmpty(baseline, cloudState);
      _syncState = 'idle';
      _updateSyncUI();
      if (!(await _adoptCloudVersion(ctx, baseline, { syncedCid: null }))) return sessionChanged();
      _updateSyncUI();
      return { applied: false, outcome: 'switch-adopted-empty', cloud: cloudState };
    }
    return markCloudAbsent(cloudState, cloudRaw, cloudUpdateTime);
  };

  // An in-flight hit: adopt the GET's raw string as the baseline without
  // landing anything (the cloud content is our own payload). The cloud holds
  // the record cidAtStart, which becomes the synced cid (D16): the state is
  // clean when no edit was made since that upload started, otherwise dirty
  // with a follow-up upload. The in-flight list and a pending conflict
  // (resolved silently, §7.3) are cleared in the same write.
  const adoptInflight = async (baseline, cidAtStart) => {
    _syncState = 'idle';
    _updateSyncUI();
    // A hit: the cloud holds our normalized payload, so a consented cloud
    // quarantine needs no re-landing.
    if (!(await _adoptCloudVersion(ctx, baseline, {
      syncedCid: cidAtStart, markCloudReland: true, clearInflight: true,
    }))) {
      return sessionChanged();
    }
    _updateSyncUI(_updateTimeToMs(baseline.raw));
    // After the pending is cleared: scheduleSyncToCloud is a no-op while one is.
    if (_isDirty()) scheduleSyncToCloud();
    return { applied: true, outcome: 'adopted' };
  };

  if (!doc) {
    // No document, so no newer format either (D25): a pause is lifted.
    _cloudFormatTooNew = false;
    if (baselineNotOwn) return importEmpty({ kind: 'absent' }, 'not-found', null, 0);
    return pendingRules ? markCloudAbsent('not-found', null, 0) : cloudEmpty({ kind: 'absent' }, 'not-found');
  }

  // An existing document always carries an updateTime; without a usable one
  // there is no version to base later uploads on, so treat it as a server
  // error rather than landing or adopting anything.
  const cloudUpdateTime = doc.updateTime;
  const cloudBaseline = _knownBaseline(cloudUpdateTime);
  if (!cloudBaseline) {
    throw new CloudSyncError('firestore', 0, new Error('Invalid updateTime from server'));
  }
  const cloudTsMs = _updateTimeToMs(cloudUpdateTime);

  // §6.5 / D25: a newer cloud format is neither landed, adopted nor
  // compared, in every mode (choose-cloud and an upload's internal pulls
  // included): sync pauses with a notice. Before the empty-document branch, so
  // a newer document is never taken for an empty cloud to import into. A
  // supported version (re)read here lifts the pause.
  if (_cloudFormatUnsupported(doc.fields)) {
    _cloudFormatTooNew = true;
    _syncState = 'idle';
    _updateSyncUI();
    return { applied: false, outcome: 'format-too-new' };
  }
  _cloudFormatTooNew = false;

  if (!doc.fields) {
    if (baselineNotOwn) return importEmpty(cloudBaseline, 'empty', cloudUpdateTime, cloudTsMs);
    return pendingRules
      ? markCloudAbsent('empty', cloudUpdateTime, cloudTsMs)
      : cloudEmpty(cloudBaseline, 'empty');
  }

  // The cloud holds exactly the payload of one of our uploads of unknown
  // outcome (spec §6.3): that write succeeded. Checked before the
  // fast path and, while a conflict is pending, before the content comparison
  // (a hit counts as "same content", §7.3). Not for choose-cloud, which lands
  // unconditionally. Judged on this pull's storage read (an upload task's internal pull reuses its §8 read: the sync lock is held
  // and the local record only moves forward, so the ancestry still holds).
  if (mode !== 'resolve-cloud') {
    const hit = _inflightHit(read.consistent, doc.fields, _cloudSnapshotFromFields(doc.fields));
    if (hit) return adoptInflight(cloudBaseline, hit.cidAtStart);
  }

  // The local state this pull judges and lands over (review I2, D10): its cid
  // is the landing's expectedCid, and the fields the cloud has no opinion on
  // keep its values. Choose-cloud passes the snapshot captured when the user
  // clicked (expectedLocal). Ruling R-T11g:
  // the record, the synced cid, dirty and descent all come from ONE
  // readConsistent (storage, so a write this page has not heard of yet is
  // judged too), taken in one synchronous block after it; another page's
  // commit is a record with a new cid, dirty the moment it lands, and one
  // landing after this read makes the replace below local-changed (D10). A
  // failed read fails closed.
  const store = globalThis.LithiumStore;
  let c = null;
  if (!expectedLocal) {
    try {
      c = await store.readConsistent();
    } catch (err) {
      _syncState = 'idle';
      _updateSyncUI();
      throw new CloudSyncError('storage-unavailable', 0, err);
    }
    if (!ctx.alive()) return sessionChanged();
    // Memory follows the synced cid just read, as every fresh read of the view.
    _syncedCid = c.sync.syncedCid || null;
    _syncViewSeq += 1;
    _noteSwitching(ctx, c);
  }
  const viewNow = c ? c.sync : null;
  const local = expectedLocal || _recordOfConsistent(c);
  // A fork seen after this read is not covered by the compare below (R-T13e).
  const forkSeqAtSnapshot = _forkSeq;
  const dirty = !expectedLocal && !!c.data && !c.clean;
  // D7 / review B2: a dirty record that does not descend from the synced one
  // (shell rebuild, untrusted migration, partial write) is compared first.
  const nonDescendant = dirty && !c.descends;

  // Cloud unchanged since the baseline (spec §4): skip, adopting the GET's raw
  // string as the baseline. The local state is not marked clean: dirty edits
  // are re-queued for upload. Not taken while a conflict is pending, nor for a
  // dirty non-descendant (review B2); the content comparison below decides.
  if (mode === 'auto' && !pendingRules && !nonDescendant && _isCloudUnchanged(cloudUpdateTime)) {
    _syncState = 'idle';
    _updateSyncUI();
    if (!(await _adoptCloudVersion(ctx, cloudBaseline))) return sessionChanged();
    // A failed upload can leave local edits dirty with no timer pending, so
    // re-queue them here instead of waiting for the next user edit.
    if (_isDirty()) scheduleSyncToCloud();
    return { applied: true, outcome: 'unchanged' };
  }

  // Ruling R-DC1 (descendant fast-forward; a narrow D5c ahead of stage 3b):
  // another page of this profile uploaded (or landed) since this page last
  // adopted the sync view, so the in-memory baseline is stale while the stored
  // view is current. When the GET returned exactly the stored version and the
  // local record is that synced record or a descendant of it (D7: a dirty
  // descendant uploads normally), the cloud holds our own ancestor: adopt the
  // stored view into memory and skip the compare, which would turn the other
  // page's upload plus this page's edit into a false conflict. The caller then
  // PATCHes with the adopted precondition (a clean record needs no PATCH). A
  // third device's write (GET time != stored baseline) still goes to the
  // compare below, as does anything not fully covered here: a pending
  // conflict, an uncompared fork (D29), a quarantined store, or a caller whose
  // purpose is the compare (see fastForward above). Taken synchronously after
  // the R-T11g reads, so the view and the snapshot are the ones just read.
  // After the auto "unchanged" path above, which keeps its own behaviour when
  // memory is current.
  if (fastForward && mode !== 'resolve-cloud' && !expectedLocal && !pendingRules && !compareWhenClean
      && !_forkUncompared() && !_storeQuarantined() && !c.quarantined && local.fields !== null
      && c.authSessionId === _sessionId
      && _viewDescribesCloud(viewNow, cloudUpdateTime) && _isOrDescends(local, viewNow.syncedCid)) {
    _adoptSyncView(viewNow);
    _syncState = 'idle';
    _updateSyncUI(cloudTsMs);
    // A standalone automatic pull has no upload of its own to follow.
    if (mode === 'auto' && _isDirty()) scheduleSyncToCloud();
    return { applied: true, outcome: 'unchanged', fastForward: true };
  }

  const f = doc.fields;
  const cloudSnap = _cloudSnapshotFromFields(f);
  const cloudNorm = _normalizeCloudSnapshot(cloudSnap);
  // Captured before any await below: the sync view written with the landing
  // names the account this pull ran for.
  const uid = _uid;
  // A landing or an _afterLocalChanged adoption of this cloud version clears
  // the in-flight list in the same write: an entry left behind would
  // still descend into the landed record's ancestry. And the pending:
  // the same content resolved it (Q1's compare, the landing side).
  const syncedView = (view) => ({
    ...view, baseline: { kind: 'known', raw: cloudBaseline.raw }, baseUid: uid, inflight: null, pending: null,
  });

  // Records (or keeps) the pending conflict for this cloud document and
  // pauses automatic uploads until the user resolves it (_writePending). §6.7:
  // a lossy cloud is backed up before the conflict is recorded and shown; a
  // failed backup still records the conflict (nothing was written locally)
  // and choose-local then refuses to upload over it.
  const recordDifferent = async () => {
    let cloudBackupKey = null;
    if (cloudNorm.lossy) {
      cloudBackupKey = await _backupLossyCloudRaw(ctx, cloudSnap, cloudUpdateTime);
      if (!ctx.alive()) return sessionChanged();
    }
    const written = await _writePending(ctx, _conflictInfoFor(ctx, {
      cloudCounts: _countSyncItems(cloudSnap.items),
      cloudUpdateTime: cloudTsMs,
      cloudRaw: cloudUpdateTime,
      cloudState: 'doc',
      cloudLossy: cloudNorm.lossy,
      cloudBackupKey,
      trigger,
    }));
    if (!written) return sessionChanged();
    return { applied: false, outcome: 'conflict' };
  };

  if (local.fields === null) return _landingNotWritten('read-only', sessionChanged);

  // Memory follows a store write of this cloud version (replace / updateSync
  // wrote the baseline, the account and the synced cid with it).
  const adoptWritten = async () => {
    const view = await _readSyncView();
    if (!ctx.alive()) return false;
    _adoptSyncView(syncedView({ syncedCid: view ? view.syncedCid : _syncedCid }));
    return true;
  };

  // Conflict detection: when the local state is dirty (or compareWhenClean is
  // set, or a conflict is pending) and differs from the cloud snapshot, do not
  // silently pick a winner. A pending conflict is compared even over a clean
  // local state: only choose-cloud may land a different cloud. resolve-cloud
  // skips detection entirely (it applies the cloud side by explicit user choice).
  let skippedFields = [];
  if (mode !== 'resolve-cloud' && (pendingRules || dirty || compareWhenClean)) {
    const { equal, skippedFields: skipped } = _compareSnapshots(local.fields, cloudSnap);
    _noteForkCompared(forkSeqAtSnapshot);
    if (!equal) return recordDifferent();
    // Same content: land it as usual, which clears the pending conflict and
    // closes the dialog; the landed record is the synced one (spec §6.5).
    skippedFields = skipped;
  }

  // 真正要应用云端数据时，取消尚未执行的自动上传，防止本地过期状态覆盖刚拉取的数据
  clearTimeout(_syncTimer);
  _syncTimer = null;

  // The cloud fields as the store's normalize gives them (D12). A field the
  // cloud has no opinion on (missing, wrong type, invalid scalar) is undefined
  // and keeps the local value. An empty clocks array is a real cloud state
  // (every clock was deleted on another device), so it lands as-is.
  const landed = cloudNorm.fields;
  const fields = {};
  for (const name of LithiumNormalize.SYNC_FIELDS) {
    fields[name] = landed[name] !== undefined ? landed[name] : local.fields[name];
  }
  // A lossless reshape (repaired shape, clamped columns, ...) is re-uploaded so
  // other devices converge on the canonical form; so is a local value kept for
  // a field the cloud skipped (I8). A lossy result is not: it is never uploaded
  // before the user consents (D12, §6.7). The landed record is then a dirty
  // descendant of the cloud version (syntheticCloud, D5a).
  const shouldResyncCloud = (cloudNorm.changed && !cloudNorm.lossy) || skippedFields.length > 0;

  // The landing (D10, spec §17 row 23): lithium_data, the sync view and, for a
  // lossy cloud, its backup and quarantine record in ONE set, only while the
  // stored cid is still the one judged above. The page re-renders from the
  // store's data event.
  const result = await store.replace(fields, {
    expectedCid: local.cid,
    sessionId: ctx.sessionId,
    syncGrant: ctx.syncGrant,
    sync: syncedView,
    syntheticCloud: shouldResyncCloud,
    quarantine: cloudNorm.lossy ? { droppedCount: cloudNorm.droppedCount, raw: _cloudRawOf(cloudSnap) } : null,
  });
  if (!ctx.alive()) return sessionChanged();
  if (result.status === 'local-changed') {
    return _afterLocalChanged(ctx, {
      store, cloudSnap, cloudChanged: cloudNorm.changed, cloudTsMs, syncedView, adoptWritten, recordDifferent, sessionChanged,
      repull: () => (relanded
        ? null
        : _pullCore(ctx, { mode, trigger, compareWhenClean, relanded: true, fastForward })),
    });
  }
  if (result.status !== 'ok') return _landingNotWritten(result.status, sessionChanged);
  if (!(await adoptWritten())) return sessionChanged();
  // The landing wrote pending: null (syncedView).
  _setPendingMirror(null, ctx.epoch);

  _syncState = 'idle';
  _updateSyncUI(cloudTsMs);
  // A resynced landing is a dirty descendant of this cloud version (its synced
  // cid is the synthetic one), so the canonical form is re-uploaded for other
  // devices. An edit landed after it is dirty too; its own schedule may have
  // been suppressed (e.g. a conflict was still pending), so re-queue here.
  if (_isDirty()) scheduleSyncToCloud();
  _afterCloudDataChanged();
  return { applied: true, outcome: 'applied' };
}

// Caches keyed by the synced items follow a landing (the page's mirror was
// updated by the store's data event before replace() resolved).
function _afterCloudDataChanged() {
  if (typeof globalThis.scheduleIconCacheRefresh === 'function') {
    globalThis.scheduleIconCacheRefresh();
  }
  if (typeof globalThis.pruneWeatherCache === 'function') {
    globalThis.pruneWeatherCache();
  }
  if (typeof globalThis.fetchWeatherForAllCities === 'function') {
    globalThis.fetchWeatherForAllCities();
  }
}

// A landing write that did not happen (addendum A row 1): nothing was written
// and the baseline is not adopted. Read-only pages end quietly; every other
// failure (write-failed, lock-timeout, lock-lost, aborted) ends as
// storage-unavailable. write-unknown too: the next pull re-judges by cid.
function _landingNotWritten(status, sessionChanged) {
  if (status === 'session-changed') return sessionChanged();
  _syncState = 'idle';
  _updateSyncUI();
  if (status === 'read-only' || status === 'lock-unavailable') {
    return { applied: false, outcome: 'storage-read-only' };
  }
  throw new CloudSyncError('storage-unavailable', 0, new Error(`Cloud landing not written: ${status}`));
}

// Another page changed lithium_data between this pull's snapshot and its
// landing (replace -> local-changed, D10). Re-judged on the snapshot now on
// display (review #2 m8, #3 m6):
//  - the same content as the cloud: adopt this cloud version without landing
//    (two pages landing the same cloud content raise no conflict);
//  - a clean local state: pull again in this task, at most once (`repull`
//    returns null the second time, and the task then skips as local-changed);
//  - dirty and different: a conflict (the other page's edit survives).
// Clean (ruling R-T11g): the record on display is the synced one, against a
// fresh read of the synced cid after the store refresh.
async function _afterLocalChanged(ctx, {
  store, cloudSnap, cloudChanged, cloudTsMs, syncedView, adoptWritten, recordDifferent, sessionChanged, repull,
}) {
  // The page may not have heard of the other page's write yet: re-read it first.
  await store.refresh();
  const syncedCid = await _refreshSyncedCid();
  if (!ctx.alive()) return sessionChanged();
  const now = store.snapshot();
  if (now.fields === null) return _landingNotWritten('read-only', sessionChanged);
  const forkSeq = _forkSeq;
  const { equal, skippedFields } = _compareSnapshots(now.fields, cloudSnap);
  _noteForkCompared(forkSeq);
  if (equal) {
    // Exact: every field compared and the cloud already in canonical form: the record on display
    // is marked synced with this cloud version. Otherwise the local form must be re-uploaded (a
    // skipped field's local value, I8; a lossless reshape's canonical form): the record is landed
    // again as a dirty descendant of this cloud version (syntheticCloud, D5a), as after a landing.
    const exact = skippedFields.length === 0 && !cloudChanged;
    const r = exact
      ? await store.updateSync((view) => ({ ...syncedView(view), syncedCid: now.cid }), {
        sessionId: ctx.sessionId, syncGrant: ctx.syncGrant,
      })
      : await store.replace(now.fields, {
        expectedCid: now.cid, sessionId: ctx.sessionId, syncGrant: ctx.syncGrant, sync: syncedView, syntheticCloud: true,
      });
    if (!ctx.alive()) return sessionChanged();
    if (r.status === 'local-changed') {
      // Yet another write: nothing adopted, the next pull re-judges it.
      _syncState = 'idle';
      _updateSyncUI();
      return { applied: false, outcome: 'local-changed' };
    }
    if (r.status !== 'ok') return _landingNotWritten(r.status, sessionChanged);
    if (!(await adoptWritten())) return sessionChanged();
    // Written with pending: null (syncedView).
    _setPendingMirror(null, ctx.epoch);
    _syncState = 'idle';
    _updateSyncUI(cloudTsMs);
    if (_isDirty()) scheduleSyncToCloud();
    return { applied: true, outcome: 'adopted' };
  }
  if (_isDirtyAgainst(now, syncedCid)) return recordDifferent();
  const again = repull();
  if (again) return again;
  _syncState = 'idle';
  _updateSyncUI();
  return { applied: false, outcome: 'local-changed' };
}

// Returns true if cloud data was found and applied.
// mode: 'auto' (default) | 'forced' | 'resolve-cloud'
//   - 'auto': skip when the cloud has not changed; detect conflicts when dirty.
//     Merges with a queued auto pull.
//   - 'forced': bypass the "cloud unchanged" skip, but still detect conflicts.
//   - 'resolve-cloud': apply cloud data unconditionally (no conflict detection).
// trigger: provenance label carried into the conflict info object.
// A queued pull dropped by a session change resolves false.
async function syncFromCloud(options = {}) {
  const r = await _runPullTask(options);
  return !!r.applied;
}

// Queue one pull task and resolve its PullResult (same options as
// syncFromCloud). For callers that must tell the outcomes apart — "cloud is
// empty" is not the same as "dropped by a session change" or "blocked by the
// storage check". A signed-out caller resolves not-signed-in without queueing.
function _runPullTask(options = {}) {
  // manual: the user's pull (the download button), queued ahead of automatic
  // tasks.
  const { mode = 'auto', trigger = 'auto', manual = false } = options;
  if (!fbIsSignedIn() || !fbIsEmailVerified()) {
    return Promise.resolve({ applied: false, outcome: 'not-signed-in' });
  }

  return _enqueueSync({
    kind: 'pull',
    auto: mode === 'auto',
    manual: manual === true,
    run: async (ctx) => {
      _syncState = 'downloading';
      _lastSyncError = null;
      _updateSyncUI();
      // R-DC1: only an automatic pull may fast-forward; a forced one (manual
      // pull, account-switch pull) compares as before.
      return _pullCore(ctx, { mode, trigger, fastForward: mode === 'auto' }).catch(_markSyncErrorAndThrow);
    },
  });
}

// The skip reasons after which an automatic task is tried again.
const _AUTO_RETRY_REASONS = new Set(['sync-busy', 'preempted', 'lock-lost']);

function scheduleSyncToCloud() {
  if (!fbIsSignedIn() || !fbIsEmailVerified()) return;
  // While a conflict is pending, do not queue an automatic upload: the local
  // state is known to disagree with the cloud and must not overwrite it before
  // the user resolves the conflict (Tasks 4/5).
  if (_conflictPending) return;
  // A newer cloud format pauses sync (§6.5): the upload would only be refused.
  if (_cloudFormatTooNew) return;
  // The timer belongs to the session that armed it: if the session changed
  // before it fires, drop it instead of queueing an upload (spec §7.4).
  const epoch = _authEpoch;
  clearTimeout(_syncTimer);
  _syncTimer = setTimeout(() => {
    _syncTimer = null;
    if (epoch !== _authEpoch) return;
    syncToCloud()
      .then((r) => {
        _lastAutoUploadErrorCode = null;
        _clearUploadRetry();
        // Another tab held the sync lock past the wait, a manual task took
        // the turn, or the grant was lost before the PATCH: armed once more
        // while there is still something to upload.
        if (r && r.skipped && _AUTO_RETRY_REASONS.has(r.reason) && epoch === _authEpoch && _isDirty()) {
          scheduleSyncToCloud();
        }
      })
      .catch((err) => {
        // Automatic failures are logged and surfaced in the status bar only —
        // except an oversized payload: it cannot recover on its own and would
        // otherwise fail silently on every edit. Same consecutive code only
        // toasts once so repeated edits do not spam the user.
        console.error('[firebase] scheduled upload failed', err);
        const code = err?.code || null;
        if (code === 'payload-too-large' && _lastAutoUploadErrorCode !== code) {
          showToast(t('toast.syncPayloadTooLarge'), 'error');
        }
        _lastAutoUploadErrorCode = code;
        if (_UPLOAD_RETRY_CODES.has(code) && epoch === _authEpoch && _isDirty()
          && _pageVisible() && !_cloudFormatTooNew) {
          _armUploadRetry();
        }
      });
  }, 2000);
}

// The retry of an automatic upload that failed on the network or on storage:
// without it a single idle visible tab would show "同步失败" until the next
// edit, tab switch or reload. On the first-pull backoff steps; one timer per
// page (a failure while it is armed adds none), belonging to the session that
// armed it, cleared by _resetSession and by any upload that settles. Not armed
// for a clean record, a hidden page ('shown' uploads dirty data) or a newer
// cloud format (the upload would only be refused).
const _UPLOAD_RETRY_CODES = new Set(['network', 'storage-unavailable']);
let _uploadRetryTimer = null;
let _uploadRetryIndex = 0;
let _uploadRetryMs = 0;

function _armUploadRetry() {
  if (_uploadRetryTimer !== null) return;
  const ms = FB_FIRST_PULL_RETRY_MS[Math.min(_uploadRetryIndex, FB_FIRST_PULL_RETRY_MS.length - 1)];
  _uploadRetryIndex += 1;
  _uploadRetryMs = ms;
  const epoch = _authEpoch;
  _uploadRetryTimer = setTimeout(() => {
    _uploadRetryTimer = null;
    if (epoch === _authEpoch && _isDirty()) scheduleSyncToCloud();
  }, ms);
}

function _clearUploadRetry() {
  if (_uploadRetryTimer !== null) clearTimeout(_uploadRetryTimer);
  _uploadRetryTimer = null;
  _uploadRetryIndex = 0;
}

// The store events this layer follows (stage 2 Task 13; spec §9 stage 2,
// review I9):
//  - data, from any source (this page, another page, a refresh): an upload
//    when dirty. Debounced into one, and only queued on a
//    hidden page; another page that edits and closes before its debounce is
//    uploaded here;
//  - sync: another page uploaded or landed: re-read the sync view
//    (_afterSyncEvent: the synced cid, the stored pending; R-DC1 direction 2);
//  - data while a pending is mirrored: the view is read again, so a mirror whose
//    clearing event was missed is corrected;
//  - quarantine: a consent lifted the pause: the re-landing decision and the
//    upload it was holding back (_afterQuarantineLifted), on this page's own
//    event and on another page's (that page may
//    close first);
//  - fork: the next upload compares first (D29);
//  - shown: the page became visible again: _afterShown.
function _onStoreEvent(event) {
  const type = event && event.type;
  // m16: before the sync view is read, a data or sync event is only noted;
  // _loadCloudBaseline judges once when it succeeds (a sync event by reading
  // the view again).
  if (!_syncViewReady && (type === 'data' || type === 'sync')) {
    _rejudgeAfterReady = true;
    if (type === 'sync') _syncEventWhileNotReady = true;
    _ensureSyncViewReady(); // R-T13f: a page with no status event still retries
    return;
  }
  switch (type) {
    case 'status':
      // The sign-out button follows the lock broker's availability (A1-6).
      _updateSyncUI();
      _afterStoreStatus().catch((err) => console.error('[firebase] status handling failed', err));
      break;
    case 'auth':
      // D9 (A2-7): another page's auth write, or the store's re-read ('load',
      // 'refresh'); this page's own writes are adopted by their writers.
      if (event.source !== 'self') _followAuth(_authStore()?.readAuth());
      break;
    case 'data':
      if (_isDirty()) scheduleSyncToCloud();
      if (_conflictPending) _afterSyncEvent().catch((err) => console.error('[firebase] sync view handling failed', err));
      break;
    case 'sync':
      _afterSyncEvent().catch((err) => console.error('[firebase] sync view handling failed', err));
      break;
    case 'quarantine': {
      // The store sends this page's own consent event once per consent write (ruling R-FIN6):
      // an unlocked refresh may have adopted the consent first and sent its own, untagged event.
      // Another page's consent is decided here too (that page may
      // close before it re-lands or uploads): a cloud-origin record is re-landed, a local-origin
      // one is dirty already and uploaded. Both pages may queue the work; the sync lock serializes
      // it, and the second finds nothing left (the re-landing mark, a clean record).
      if (!_storeQuarantined()) _afterQuarantineLifted({ ownConsent: event.source === 'self' });
      break;
    }
    case 'fork':
      _forkSeq += 1;
      break;
    case 'shown':
      _afterShown();
      break;
    default:
      break;
  }
}

// A sync event (or, while a pending is mirrored, a data event): re-read the
// stored sync view. Only a read that nothing else's write of the in-memory
// view overlapped (_syncViewSeq) is used. Read under this page's session
// (R4-7: never a view another page wrote for a session this page has
// not followed yet; it follows the auth event first):
//  - the stored pending is followed (_followStoredPending): gone
//    closes this page's dialog and sidebar state and resumes uploading,
//    another one re-renders an open dialog. Another page's choice (or its
//    import, its "start blank", a landing for this account) that resolved this
//    page's account switch leaves a view naming this account, which memory
//    does not yet: it is adopted.
//  - R-DC1 direction 2: with no pending, the store not quarantined (D5c; as
//    R-DC1), a view describing this account's cloud version and the local
//    record the synced one or a descendant, the stored baseline is adopted
//    into memory with the synced cid, so this page's next upload proceeds
//    instead of a recovery pull. Without the sync lock this may race another
//    write; the cloud side is still guarded by the PATCH precondition, and a
//    412 goes through the recovery pull's fast-forward (R-DC1).
// A read that fails while a pending is mirrored is tried again on a backoff
// (_armPendingRecheck), so a page that missed the clearing event is corrected.
async function _afterSyncEvent() {
  // A read overlapped by another write of the in-memory view may be older
  // than what that write put there: read once more; if it is overlapped again
  // leave memory to those writers (each wrote from its own fresh read).
  let epoch;
  let read;
  let untouched = false;
  for (let attempt = 0; attempt < 2 && !untouched; attempt += 1) {
    epoch = _authEpoch;
    const seq = _syncViewSeq;
    read = await _readSyncViewResult();
    if (epoch !== _authEpoch) return;
    if (!read.ok) {
      if (_conflictPending) _armPendingRecheck();
      return;
    }
    if (!read.view) return;
    untouched = seq === _syncViewSeq;
  }
  if (!untouched) {
    // Overlapped twice: memory is left to those writers, but a mirrored
    // pending is checked again later (it may be one they never read).
    if (_conflictPending) _armPendingRecheck();
    else _clearPendingRecheck();
    return;
  }
  _clearPendingRecheck();
  const view = read.view;
  const ownSession = _readUnderOwnSession(read);
  if (ownSession) {
    const prev = _conflictPending;
    _followStoredPending(view, read.authSessionId, epoch);
    if (prev && !_conflictPending && prev.info.isAccountSwitch && _uid
        && view.baseUid === _uid && view.baseUid !== _baselineUid) {
      _adoptSyncView(view, epoch);
      _showAdoptedSyncTime();
      return;
    }
  }
  _syncedCid = view.syncedCid || null;
  _syncViewSeq += 1;
  if (!ownSession || !_viewDescribesCloud(view)) return;
  if (_conflictPending || _storeQuarantined()) return;
  const record = _storeSnapshot();
  if (!record || record.fields === null) return;
  if (_isOrDescends(record, view.syncedCid)) {
    _adoptSyncView(view, epoch);
    _showAdoptedSyncTime();
  }
}

// This page follows the pending stored for its session (it never infers one), read
// outside a task (a sync or data event, the load's read, a restored
// sign-out): the mirror becomes it (D19 filter), and
//  - none: the sidebar state and an open dialog close (_updateSyncUI); a
//    pending dropped here resumes the dirty record's upload;
//  - another pending (a new id) while this page's dialog is open: it is
//    re-rendered. A choice in flight keeps its result line and focus
//    (_openSyncConflictDialog);
//  - a new pending whose initiator is this page while another page's task
//    recorded it: opened here (_openAsInitiator). Every other page shows
//    the pill.
function _followStoredPending(view, authSessionId, epoch) {
  if (epoch !== _authEpoch) return;
  const prev = _conflictPending;
  const next = _mirrorOwnPending(view, _sessionId, authSessionId, epoch);
  if (!next) {
    _updateSyncUI();
    if (prev && _isDirty()) scheduleSyncToCloud();
    return;
  }
  if (_conflictDialogOpen() && (!prev || prev.id !== next.id)) {
    _openSyncConflictDialog(_pendingInfo(next));
  }
  _updateSyncUI();
  _openAsInitiator(next, epoch);
}

// The id of the last pending this page opened by itself as its initiator (or was told to by its
// own task, _writePending): each one opens at most once, whichever of the follows that read it
// comes first.
let _initiatorOpenedId = null;

// A pending another page's task recorded for this page (_pendingInitiator: the upload of this
// page's edit ran there) opens here as the task's own notice would: once per id, not over a dialog
// already showing it (_openPendingNotice; an open one of another id the follow has just
// re-rendered) or a choice in flight, and only where the sidebar shows the pending
// (_shownPendingKind: not signing out, unverified or paused by a newer cloud format) and the
// store is not quarantined (the quarantine is asked first; the pill re-asks it). A hidden
// page opens it on 'shown', while that pending is still the stored one.
function _openAsInitiator(p, epoch) {
  if (p.initiator !== globalThis.LithiumStore?.pageId?.() || p.id === _initiatorOpenedId) return;
  _initiatorOpenedId = p.id;
  if (_conflictResolving) return;
  if (!_mayOpenPendingNow()) return;
  const notice = _pendingInfo(p);
  if (_pageVisible()) _openPendingNotice(notice);
  else _deferConflictNotice(notice, { epoch, sessionId: _sessionId });
}

// The re-check of a mirrored pending after a failed view read (a read that
// failed must not leave a stale mirror for good): one timer per page, on the
// first-pull backoff steps (1, 2, 5, 10,
// then every 30 s), belonging to the session that armed it. It only runs
// _afterSyncEvent again, which arms it once more on another failure; a read
// that succeeds, a mirror that emptied meanwhile and _resetSession stop it.
// (_armSyncViewRetry would not do: on a ready page it reads nothing.)
let _pendingRecheckTimer = null;
let _pendingRecheckIndex = 0;
let _pendingRecheckMs = 0;

function _armPendingRecheck() {
  if (_pendingRecheckTimer !== null) return;
  const ms = FB_FIRST_PULL_RETRY_MS[Math.min(_pendingRecheckIndex, FB_FIRST_PULL_RETRY_MS.length - 1)];
  _pendingRecheckIndex += 1;
  _pendingRecheckMs = ms;
  const epoch = _authEpoch;
  _pendingRecheckTimer = setTimeout(() => {
    _pendingRecheckTimer = null;
    if (epoch !== _authEpoch || !_conflictPending) {
      _pendingRecheckIndex = 0;
      return;
    }
    _afterSyncEvent().catch((err) => console.error('[firebase] sync view handling failed', err));
  }, ms);
}

function _clearPendingRecheck() {
  if (_pendingRecheckTimer !== null) clearTimeout(_pendingRecheckTimer);
  _pendingRecheckTimer = null;
  _pendingRecheckIndex = 0;
}

let _storeSubscribed = false;
// m16 readiness (see _loadCloudBaseline): fbInit clears it before its first
// read of the sync view; a page that never ran fbInit (unit tests) is ready.
let _syncViewReady = true;
let _rejudgeAfterReady = false;
let _syncEventWhileNotReady = false;

// The store has checked its grants and refreshed after the
// page became visible (or left the bfcache); in that order, whatever the
// listeners' registration order. What waited while it was hidden runs now:
// the queued tasks, the pending pull, a first pull still owed, the
// re-landing decision and an upload of dirty data.
function _afterShown() {
  _drainSyncQueue();
  _maybeDeferredConflictNotice();
  _maybeRunPendingPull();
  _maybeFirstPullOnShown();
  _maybeReland();
  if (_isDirty()) scheduleSyncToCloud();
}

// A visible signed-in page still without a baseline (its first pull failed in
// a way the backoff does not retry, e.g. a rule 403) pulls when it is shown
// ("becoming visible with an Unknown baseline"). Not while a pull is
// pending, queued or running, a retry is armed, or a conflict is pending (the
// user decides that one); the pull always GETs (trigger 'shown').
function _maybeFirstPullOnShown() {
  if (!fbIsSignedIn() || !fbIsEmailVerified() || !_syncViewReady) return;
  if (_cloudBaseline.kind !== 'unknown' || _conflictPending || _pendingPullAfterInit || _cloudFormatTooNew) return;
  if (_firstPullRetryTimer !== null) return;
  if ((_syncCurrent && _syncCurrent.kind === 'pull') || _syncQueue.some((t) => t.kind === 'pull')) return;
  _pullAfterSignIn({ trigger: 'shown' }).catch((err) => console.error('[firebase] pull on shown failed', err));
}

function _subscribeStore() {
  const store = globalThis.LithiumStore;
  if (_storeSubscribed || !store || typeof store.subscribe !== 'function') return;
  _storeSubscribed = true;
  store.subscribe(_onStoreEvent);
}

// §6.7: consent lifted the sync pause; schedule the upload it was holding back.
// A local lossy record is already dirty (a rebuilt chain): it is uploaded. A
// cloud lossy record was landed as the synced one (no resync before consent,
// spec §17 row 27), so it reads clean: ruling R-T13c re-lands it (_maybeReland).
// And, on the page whose own consent this was (ownConsent: the store's
// source 'self' event), the empty-cloud ask the quarantine held back
// (_pullAfterConsent): the ask opens where the user consented, and every other
// page only mirrors it (one GET, one dialog).
// Resolves once the re-landing it queued (if any) settled.
function _afterQuarantineLifted({ ownConsent = false } = {}) {
  const relanding = _maybeReland();
  if (_isDirty()) scheduleSyncToCloud();
  if (ownConsent) _pullAfterConsent();
  return relanding;
}

// Under a quarantine an empty cloud was neither asked
// about nor adopted while the baseline account is not this one (importEmpty's
// 'quarantined'). Once consented, a forced first pull (it always GETs) judges
// it again at once and asks, instead of waiting for the next load: on an
// account switch no automatic upload would pull (switch-pending).
function _pullAfterConsent() {
  if (!fbIsSignedIn() || !fbIsEmailVerified() || !_uid || _baselineUid === _uid) return;
  _pullAfterSignIn({ trigger: 'consent', force: true })
    .catch((err) => console.error('[firebase] pull after consent failed', err));
}

// Whether a consented cloud quarantine still asks for its re-landing: a
// cloud-origin record with consent and no cloudRelandAt mark. Only
// the quarantine record (this page's copy before a task, the in-lock read
// inside one); the rest of the condition is the task's (_relandTask).
function _relandOwed(record) {
  return !!record && record.origin === 'cloud' && !!record.consent && !Number.isFinite(record.cloudRelandAt);
}

// A re-landing decision point (this page's consent, fbInit ready, another
// page's quarantine event, a sign-in / follow whose first pull settled, the
// page becoming visible). Any signed-in, verified
// page queues the automatic 'reland' task when its copy of the quarantine
// record still owes one; the task judges again from storage, and the
// replace's expectedCid with the mark written in the same set lets one page
// succeed only. An upload the re-landing leaves dirty is scheduled after it.
// Resolves once the queued task settled (at once when none was queued).
function _maybeReland() {
  const store = globalThis.LithiumStore;
  if (!store || !store.quarantine || typeof store.quarantine.get !== 'function') return Promise.resolve();
  if (!fbIsSignedIn() || !fbIsEmailVerified() || _storeQuarantined()) return Promise.resolve();
  if (!_relandOwed(store.quarantine.get())) return Promise.resolve();
  return _enqueueSync({ kind: 'reland', auto: true, run: _relandTask })
    .then((r) => {
      if (r && _AUTO_RETRY_REASONS.has(r.reason)) {
        // As any automatic task, tried again (decided anew: once more
        // while still owed), by the backoff.
        _armRelandRetry();
        return;
      }
      if (r && r.reason !== 'session-changed') _relandRetryIndex = 0;
      if (_isDirty()) scheduleSyncToCloud();
    })
    .catch((err) => console.error('[firebase] re-landing after consent failed', err));
}

// The re-landing's retry after a busy / pre-empted / lock-lost task: one
// timer per page (merged callers of the same task arm it
// once), the session that armed it only, on the first-pull backoff steps;
// cleared by _resetSession.
let _relandRetryTimer = null;
let _relandRetryIndex = 0;

function _armRelandRetry() {
  if (_relandRetryTimer !== null) return;
  const ms = FB_FIRST_PULL_RETRY_MS[Math.min(_relandRetryIndex, FB_FIRST_PULL_RETRY_MS.length - 1)];
  _relandRetryIndex += 1;
  const epoch = _authEpoch;
  _relandRetryTimer = setTimeout(() => {
    _relandRetryTimer = null;
    if (epoch === _authEpoch) _maybeReland();
  }, ms);
}

function _clearRelandRetry() {
  if (_relandRetryTimer !== null) clearTimeout(_relandRetryTimer);
  _relandRetryTimer = null;
  _relandRetryIndex = 0;
}

// The 'reland' task body (ruling R-T13c), after the dequeue guards: the
// in-lock readConsistent decides (the quarantine record still owes the
// re-landing, the store is not quarantined, the stored baseline is a Known one
// of this account — over an Unknown or another account's
// baseline the re-landed record would only meet the lossy cloud as a conflict
// — and the record is clean against the synced cid); otherwise a no-op. The
// re-landing is a syntheticCloud replace (a dirty descendant of the cloud
// version, uploaded as the normalized form, removing the unreadable entries
// from the cloud as the consent prompt says) that writes the cloudRelandAt
// mark in the same set.
async function _relandTask(ctx) {
  const c = ctx.storageRead && ctx.storageRead.consistent;
  const record = _recordOfConsistent(c);
  if (!c || !_relandOwed(c.quarantine) || c.quarantined || _storeQuarantined()
      || c.sync.baseUid !== _uid || c.sync.baseline.kind !== 'known'
      || !c.clean || record.fields === null || typeof record.cid !== 'string') {
    return { uploaded: false, reason: 'no-op' };
  }
  const r = await LithiumStore.replace(record.fields, {
    expectedCid: record.cid, sessionId: ctx.sessionId, syncGrant: ctx.syncGrant, sync: (view) => view,
    syntheticCloud: true, markCloudReland: true,
  });
  if (r.status === 'session-changed') {
    // The new session's next decision point
    // asks again (a same-account session finds the mark still unwritten).
    console.info('[firebase] re-landing after consent dropped: the session changed');
    return { uploaded: false, reason: 'session-changed' };
  }
  if (r.status === 'ok') {
    await _refreshSyncedCid();
    return { uploaded: false, reason: 'relanded' };
  }
  if (r.status !== 'local-changed') console.warn('[firebase] re-landing after consent not written:', r.status);
  return { uploaded: false, reason: r.status };
}

// Shared "pull after sign-in" entry point for interactive login, email
// verification, a followed sign-in, startup restore and a page shown without a
// baseline (the first pull's duty, spec §4.5): pull the cloud snapshot and,
// only when the pull reports that the cloud has no data (cloud-empty), queue
// an upload of the local state. Every other result — a session change, a
// storage-check skip, a conflict — queues nothing (spec §10.2), except a
// skipped GET over dirty data (below).
// The task decides from its in-lock storage read
// (_firstPullTask): an account switch per storage forces the pull, and a
// sign-in / follow pull whose baseline another page already established in
// this session sends no GET. Memory (_needsSwitchPull) only picks how the task
// is queued.
// A hidden page or one not ready to sync records the pull as pending: it runs
// once the page is shown and ready (_maybeRunPendingPull).
// options: { trigger = 'startup', force = false }
//   - trigger: 'startup' | 'sign-in' | 'follow' | 'shown' | 'consent' (forced,
//     after a quarantine consent: _pullAfterConsent) (and test labels);
//     carried into the conflict info object. The default is 'startup', the
//     pull that always GETs: a caller that forgets the trigger never skips the
//     GET by accident (only an explicit 'sign-in' / 'follow' may).
//   - force: explicit override for tests/tools.
async function _pullAfterSignIn({ trigger = 'startup', force = false } = {}) {
  if (!fbIsSignedIn() || !_uid) return;
  // Not ready to sync yet, or hidden: run this pull once
  // the sync view is read and the page shown. _recordPendingPull checks at
  // once; its consumer (_maybeRunPendingPull) holds the same gates, so this
  // never recurses.
  if (!_syncViewReady || !_pageVisible()) {
    _recordPendingPull(trigger, force);
    return;
  }
  const forced = force || _needsSwitchPull();
  // The continuation belongs to the session that started the pull: one that
  // settles after a sign-out or switch neither schedules nor clears anything
  // of the next session.
  const epoch = _authEpoch;
  let pull;
  try {
    pull = await _runFirstPullTask({ trigger, force, forced });
  } catch (err) {
    // Fail-safe: a failed pull says nothing about the cloud state, so it must
    // not be treated as "no cloud data". Never queue an upload here — after an
    // account switch a dirty local state could be PATCHed into the new
    // account's document. Keep it dirty; a network or storage failure is
    // retried by the backoff, any other waits for the next
    // trigger (an edit's upload pulls first, the page being shown, a reload).
    console.error('[firebase] initial pull failed', err);
    if (epoch === _authEpoch && _FIRST_PULL_RETRY_CODES.has(err && err.code)) _armFirstPullRetry(trigger, force);
    return;
  }
  if (epoch !== _authEpoch) return;
  // Skipped while the store initializes: redo it, with this whole function's
  // semantics, once the initialization completed (review #3 I2).
  if (pull.outcome === 'store-initializing') {
    _recordPendingPull(trigger, force);
    return;
  }
  // Another tab held the sync lock past the wait, or a manual task took
  // the turn, or the storage read failed: retried by the backoff only (not
  // _recordPendingPull, which would run it again at once).
  if (_FIRST_PULL_RETRY_OUTCOMES.has(pull.outcome)) {
    _armFirstPullRetry(trigger, force);
    return;
  }
  _clearFirstPullRetry();
  if (pull.outcome === 'cloud-empty') scheduleSyncToCloud();
  // A skipped GET: dirty data is uploaded as after cloud-empty,
  // or a sign-in page that closed before its debounce leaves its import to no one.
  else if (pull.outcome === 'baseline-shared' && !_conflictPending && _isDirty()) scheduleSyncToCloud();
  // The first pull settled, so the baseline the
  // re-landing judgment needs is the signed-in account's now.
  _maybeReland();
}

// The pull task of _pullAfterSignIn: queued as an automatic pull, or a forced
// one when memory says this is an account switch (`forced`; a forced pull is
// not skipped while quarantined, as before). Its body: _firstPullTask.
function _runFirstPullTask({ trigger, force, forced }) {
  if (!fbIsSignedIn() || !fbIsEmailVerified()) {
    return Promise.resolve({ applied: false, outcome: 'not-signed-in' });
  }
  return _enqueueSync({
    kind: 'pull',
    auto: !forced,
    mergeKey: _firstPullMaySkipGet(trigger, force) ? 'first-pull-may-skip-get' : undefined,
    run: (ctx) => _firstPullTask(ctx, { trigger, force }),
  });
}

// Whether a first pull may skip its GET at all (the rest is judged in-lock):
// only an unforced sign-in or follow pull; a startup or shown one never does.
// Also its merge key (_runFirstPullTask), so no other pull folds into it.
function _firstPullMaySkipGet(trigger, force) {
  return !force && (trigger === 'sign-in' || trigger === 'follow');
}

// The first pull's body, after the dequeue guards:
// memory adopts the sync view of the guard's in-lock readConsistent, and the
// account switch is judged from it (ctx.switching), never from memory; a
// switch forces the pull and never skips its GET. A
// sign-in or follow pull skips the GET (outcome 'baseline-shared') when that
// read shows this session's stored auth, no switch, this account's baseline
// and a Known or Absent baseline. The stored invariant this rests on: a
// sign-in from signed out or to another uid writes the baseline Unknown in
// the same set as the new session (store-auth.js), so a valid baseline of this
// account under this session was established by a pull or landing after this
// sign-in (a same-account sign-in while signed in keeps it: then too it came
// from a GET of this profile). A startup pull always GETs: another device's
// changes reach this one only that way.
async function _firstPullTask(ctx, { trigger, force }) {
  const c = ctx.storageRead.consistent;
  _adoptSyncView(c.sync, ctx.epoch);
  const switching = ctx.switching === true;
  if (_firstPullMaySkipGet(trigger, force) && !switching
      && c.sessionOk(ctx.sessionId) && !!_uid && c.sync.baseUid === _uid
      && (c.sync.baseline.kind === 'known' || c.sync.baseline.kind === 'absent')) {
    _showAdoptedSyncTime();
    return { applied: false, outcome: 'baseline-shared' };
  }
  const mode = force || switching ? 'forced' : 'auto';
  _syncState = 'downloading';
  _lastSyncError = null;
  _updateSyncUI();
  // R-DC1: only an automatic pull may fast-forward.
  return _pullCore(ctx, { mode, trigger, fastForward: mode === 'auto' }).catch(_markSyncErrorAndThrow);
}

// The backoff of a pull after sign-in / startup / follow that could not run:
// only the retryable outcomes — the sync lock
// busy or taken (sync-busy, preempted, lock-lost), storage unavailable, a
// network failure — on 1 s, 2 s, 5 s, 10 s, then every 30 s. A rule 403,
// auth, quota or not-signed-in waits for the next trigger point. One timer
// per page, belonging to the session that armed it; cleared by _resetSession
// (so by a sign-out too) and by a pull that ran.
const FB_FIRST_PULL_RETRY_MS = [1000, 2000, 5000, 10000, 30000];
const _FIRST_PULL_RETRY_OUTCOMES = new Set([..._AUTO_RETRY_REASONS, 'storage-unavailable']);
const _FIRST_PULL_RETRY_CODES = new Set(['network', 'storage-unavailable']);
let _firstPullRetryTimer = null;
let _firstPullRetryIndex = 0;
let _firstPullRetryMs = 0;

function _armFirstPullRetry(trigger, force) {
  if (_firstPullRetryTimer !== null) clearTimeout(_firstPullRetryTimer);
  const ms = FB_FIRST_PULL_RETRY_MS[Math.min(_firstPullRetryIndex, FB_FIRST_PULL_RETRY_MS.length - 1)];
  _firstPullRetryIndex += 1;
  _firstPullRetryMs = ms;
  const epoch = _authEpoch;
  _firstPullRetryTimer = setTimeout(() => {
    _firstPullRetryTimer = null;
    if (epoch !== _authEpoch) return;
    _pullAfterSignIn({ trigger, force }).catch((err) => console.error('[firebase] retried pull failed', err));
  }, ms);
}

function _clearFirstPullRetry() {
  if (_firstPullRetryTimer !== null) clearTimeout(_firstPullRetryTimer);
  _firstPullRetryTimer = null;
  _firstPullRetryIndex = 0;
}

// The pull _pullAfterSignIn could not run yet (store initializing, sync view
// not read): one per page; a later `force` is or-ed in, the latest trigger
// kept. Checked again at once, since the status event that would consume it
// may already have passed (check #4).
let _pendingPullAfterInit = null;

function _recordPendingPull(trigger, force) {
  const prev = _pendingPullAfterInit;
  _pendingPullAfterInit = { trigger, force: !!(force || (prev && prev.force)) };
  _maybeRunPendingPull();
}

// Consumed only when the store is done initializing, not read-only, the sync
// view is read (check #4: an initialization that ended read-failed keeps it
// until the store recovers) and the page is visible ('shown' consumes it; the gate is here, as _recordPendingPull calls this at
// once). Cleared synchronously, then redone in full: the forced-pull decision
// (_needsSwitchPull) is made again then.
function _maybeRunPendingPull() {
  const pending = _pendingPullAfterInit;
  if (!pending || !_syncViewReady || !_pageVisible()) return;
  const st = _storeStatus();
  if (st.initializing || st.readOnly || st.readOnlyReason !== null) return;
  _pendingPullAfterInit = null;
  _pullAfterSignIn({ trigger: pending.trigger, force: pending.force });
}

// An automatic upload skipped while the store initialized (_dequeueGuard), or
// choose-cloud's import refused while it initialized or was read-only
// (_resolveCloudImport). Cleared by _resetSession.
let _uploadDeferredForInit = false;

// The store's status changed (load, initialization, read-only, recovery): retry
// a sync view read that failed, then run what initialization held back.
async function _afterStoreStatus() {
  if (!_syncViewReady) {
    await _ensureSyncViewReady(); // runs _afterSyncReady itself on success
    return;
  }
  _afterSyncReady();
}

// What the gates held back, once the page is ready and the store writable: the
// pending pull, and an automatic upload skipped meanwhile. Not over an account
// switch or a pending conflict (the user decides those; D18).
function _afterSyncReady() {
  _maybeRunPendingPull();
  const st = _storeStatus();
  if (_uploadDeferredForInit && !st.initializing && !st.readOnly) {
    _uploadDeferredForInit = false;
    if (!_needsSwitchPull() && !_conflictPending && _isDirty()) scheduleSyncToCloud();
  }
}

// ── UI ──────────────────────────────────────────────────────

// Error code / skip reason -> toast i18n key, shared by the sidebar sync
// buttons and (through _conflictErrorKey) the conflict dialog. `cloud-changed`
// is dialog-only and has no toast.
function _syncErrorToastKey(code) {
  switch (code) {
    case 'auth': return 'toast.syncAuthFailed';
    case 'network': return 'toast.syncNetworkFailed';
    case 'quota': return 'toast.syncQuotaFailed';
    case 'payload-too-large': return 'toast.syncPayloadTooLarge';
    case 'storage-read-only': return 'toast.syncStorageReadOnly';
    // The load's initialization is still pending (stage 2 Task 13b; stage 4 rewords it, P9).
    case 'store-initializing': return 'store.toast.initializing';
    // Another tab changed the data while this pull ran (it skipped instead of landing).
    case 'local-changed': return 'store.toast.busy';
    case 'quarantined': return 'store.toast.quarantined';
    case 'cloud-backup-missing': return 'store.toast.cloudBackupFailed';
    case 'storage-unavailable': return 'toast.syncStorageUnavailable';
    // Another tab held the sync lock past the wait.
    case 'sync-busy': return 'store.toast.syncBusy';
    case 'baseline-cleared': return 'toast.syncBaselineCleared';
    case 'retry-exhausted': return 'toast.syncRetryExhausted';
    // §6.5 / D25: the cloud was written by a newer Lithium.
    case 'format-too-new': return 'store.toast.cloudFormatTooNew';
    default: return 'toast.syncFailed';
  }
}

// What a manual upload tells the user for a syncToCloud result (spec §5.4).
// Returns { key, kind } or null for "say nothing": a conflict, a re-surfaced
// conflict dialog, a session change, a deletion in progress and a sign-out all
// have their own UI (or are not the user's business). Only an upload that
// really PATCHed is reported as uploaded.
function _manualUploadToast(r) {
  if (r?.skipped === false) return { key: 'toast.syncUploaded', kind: 'default' };
  switch (r?.reason) {
    case 'up-to-date': return { key: 'toast.syncUpToDate', kind: 'default' };
    case 'conflict':
    case 'conflict-pending':
    case 'session-changed':
    case 'account-deleting':
    case 'not-signed-in':
      return null;
    default: return { key: _syncErrorToastKey(r?.reason), kind: 'error' };
  }
}

// What a manual pull tells the user for a PullResult. Same shape as
// _manualUploadToast. An unknown outcome is reported as a failure, never as
// success.
function _manualPullToast(pull) {
  if (pull?.applied) return { key: 'toast.syncDownloaded', kind: 'default' };
  switch (pull?.outcome) {
    case 'cloud-empty':
    case 'switch-adopted-empty':
      return { key: 'toast.syncNoCloudData', kind: 'default' };
    case 'conflict':
    case 'session-changed':
    case 'not-signed-in':
      return null;
    default: return { key: _syncErrorToastKey(pull?.outcome), kind: 'error' };
  }
}

// §6.7 "手动上传时再次询问": re-opens app.js's quarantine prompt. Returns false
// when the host page has no prompt (the caller then toasts instead).
function _reaskQuarantine() {
  if (typeof globalThis.showQuarantinePrompt !== 'function') return false;
  globalThis.showQuarantinePrompt(globalThis.LithiumStore?.quarantine?.get?.() ?? null);
  return true;
}

// The pending's dialog opened at once from the pill or the Upload
// button: no task, no request, no wait for the sync lock (the dialog's choice
// is re-checked in the lock as always). In the dequeue guard's order: an
// unverified email, a quarantined store (asked again), a newer cloud format
// (paused) say so instead. Returns false when this page mirrors no pending.
function _openPendingDialogDirect() {
  const info = fbGetSyncConflict();
  if (!info) return false;
  if (!fbIsEmailVerified()) {
    showToast(t('toast.syncMustVerifyEmail'), 'error');
    return true;
  }
  if (_storeQuarantined()) {
    if (!_reaskQuarantine()) showToast(t(_syncErrorToastKey('quarantined')), 'error');
    return true;
  }
  if (_cloudFormatTooNew) {
    showToast(t(_syncErrorToastKey('format-too-new')), 'error');
    return true;
  }
  _notifySyncConflict({ ...info, trigger: 'manual-upload' });
  return true;
}

// What the sidebar and the pill show of this page's mirrored pending:
// 'conflict', 'import' (an import ask, either variant), or null for nothing. One rule for both
// (they never disagree), in _updateSyncUI's order: signing out, an unverified
// email and a newer cloud format (the pause notice; Upload would be refused)
// come first and show no pending.
function _shownPendingKind() {
  if (_signOutPending || !fbIsSignedIn() || !fbIsEmailVerified() || _cloudFormatTooNew) return null;
  const info = fbGetSyncConflict();
  if (!info) return null;
  if (info.kind !== 'import') return 'conflict';
  return 'import';
}

// The i18n keys of each kind _shownPendingKind names.
const _PENDING_SIDEBAR_KEYS = Object.freeze({
  conflict: { status: 'sidebar.sync.status.conflict', hint: 'sidebar.sync.conflictHint', pill: 'sidebar.sync.pill.conflict' },
  import: { status: 'sidebar.sync.status.importPending', hint: 'sidebar.sync.importHint', pill: 'sidebar.sync.pill.import' },
});

// The pending pill at the bottom right, left of the language toggle (Penpot
// `control / sync-pending-pill`): shown with the sidebar's pending state
// (_shownPendingKind) on every page mirroring it, the initiator included, so
// a collapsed sidebar still tells; a click opens the pending's dialog. Its
// visible label names the kind and is its accessible name (no aria-label).
// A pill that hides while it has the focus hands it to the sidebar handle
// (focus rule F), so the focus never falls to the body.
function _updateSyncPendingPill() {
  const pill = document.getElementById('sync-pending-pill');
  if (!pill) return;
  const kind = _shownPendingKind();
  if (!kind) {
    const hadFocus = document.activeElement === pill;
    pill.classList.add('hidden');
    if (hadFocus) document.getElementById('left-sidebar-handle')?.focus();
    return;
  }
  pill.classList.remove('hidden');
  const label = document.getElementById('sync-pending-pill-label');
  if (!label) return;
  // The key too, so a language change re-applies this kind's label (as the hint's data-i18n).
  label.dataset.i18n = _PENDING_SIDEBAR_KEYS[kind].pill;
  label.textContent = t(_PENDING_SIDEBAR_KEYS[kind].pill);
}

async function _handleSyncBtn(direction) {
  if (!fbIsEmailVerified()) {
    showToast(t('toast.syncMustVerifyEmail'), 'error');
    return;
  }
  const uploadBtn = document.getElementById('sync-upload-btn');
  const downloadBtn = document.getElementById('sync-download-btn');
  if (uploadBtn) uploadBtn.disabled = true;
  if (downloadBtn) downloadBtn.disabled = true;

  try {
    // R-T13f: a page whose sync view read failed tries it again first; only a
    // still failing read ends as the storage-unavailable toast (dequeue guard).
    await _ensureSyncViewReady();
    if (direction === 'upload' && _openPendingDialogDirect()) {
      // A pending's dialog opens directly, without queueing an upload.
    } else if (direction === 'upload') {
      // Every outcome, the storage firewall and a pending conflict (which
      // re-surfaces the dialog) included, comes back as a skip reason.
      const r = await syncToCloud({ force: true });
      // §6.7: a quarantined page asks again instead of uploading.
      if (r?.reason === 'quarantined' && _reaskQuarantine()) return;
      const outcome = _manualUploadToast(r);
      if (outcome) showToast(t(outcome.key), outcome.kind);
    } else {
      // 关键：手动拉取前取消尚未执行的自动上传；正在执行的任务由同步队列串行等待
      clearTimeout(_syncTimer);
      _syncTimer = null;

      // A detected conflict (outcome 'conflict') is left to the dialog.
      const pull = await _runPullTask({ mode: 'forced', trigger: 'manual-pull', manual: true });
      // An empty cloud judged under a quarantine asks the quarantine again.
      if (pull?.outcome === 'quarantined' && _reaskQuarantine()) return;
      const outcome = _manualPullToast(pull);
      if (outcome) showToast(t(outcome.key), outcome.kind);
    }
  } catch (e) {
    showToast(t(_syncErrorToastKey(e?.code)), 'error');
  } finally {
    _syncState = 'idle';
    _updateSyncUI();
    if (uploadBtn) uploadBtn.disabled = false;
    if (downloadBtn) downloadBtn.disabled = false;
  }
}

function _bindSyncActionButtons() {
  const uploadBtn = document.getElementById('sync-upload-btn');
  const downloadBtn = document.getElementById('sync-download-btn');
  const pendingPill = document.getElementById('sync-pending-pill');

  if (pendingPill && pendingPill.dataset.bound !== 'true') {
    pendingPill.dataset.bound = 'true';
    // Outside the sidebar, but a click reaching the document would let app.js's
    // "click outside the sidebar" handler collapse an open sidebar: the click
    // neither expands nor collapses it. A <button>, so Enter / Space click it too.
    pendingPill.addEventListener('click', (e) => {
      e.stopPropagation();
      _openPendingDialogDirect();
    });
  }

  if (uploadBtn && uploadBtn.dataset.bound !== 'true') {
    uploadBtn.dataset.bound = 'true';
    uploadBtn.addEventListener('click', async () => {
      await _handleSyncBtn('upload');
    });
  }

  if (downloadBtn && downloadBtn.dataset.bound !== 'true') {
    downloadBtn.dataset.bound = 'true';
    downloadBtn.addEventListener('click', async () => {
      await _handleSyncBtn('download');
    });
  }
}

let _lastSyncDisplayTs = 0;

// Read-only snapshot of internal sync flags that tests cannot reach otherwise
// (top-level `let` bindings are not visible through the test loader).
function _getSyncDebugState() {
  return {
    lastSyncDisplayTs: _lastSyncDisplayTs,
    accountDeleting: _accountDeleting,
    uploadScheduled: _syncTimer !== null,
    uploadDeferredForInit: _uploadDeferredForInit,
    syncBusy: _syncCurrent !== null || _syncQueue.length > 0,
    // The running task waits for the sync lock (not the same as syncBusy).
    syncLockWaiting: !!(_syncCurrent && _syncCurrent.lockWait),
    relandRetryArmed: _relandRetryTimer !== null,
    // The backoff retry of a failed automatic upload, and the step it armed.
    uploadRetryArmed: _uploadRetryTimer !== null,
    uploadRetryMs: _uploadRetryTimer !== null ? _uploadRetryMs : 0,
    // The pull waiting for the page to be ready / shown, the
    // first pull's backoff (and the step it armed), the sync view readiness.
    pendingPull: _pendingPullAfterInit !== null,
    firstPullRetryArmed: _firstPullRetryTimer !== null,
    firstPullRetryMs: _firstPullRetryTimer !== null ? _firstPullRetryMs : 0,
    syncViewReady: _syncViewReady,
    cloudFormatTooNew: _cloudFormatTooNew,
    syncViewRetryArmed: _syncViewRetryTimer !== null,
    syncViewRetryMs: _syncViewRetryTimer !== null ? _syncViewRetryMs : 0,
    // The re-check of a mirrored pending after a failed view read, and its step.
    pendingRecheckArmed: _pendingRecheckTimer !== null,
    pendingRecheckMs: _pendingRecheckTimer !== null ? _pendingRecheckMs : 0,
  };
}

function _updateSyncUI(ts) {
  if (typeof ts === 'number') _lastSyncDisplayTs = ts;
  else if (ts === undefined) ts = _lastSyncDisplayTs || undefined;
  const statusEl = document.getElementById('sync-status-text');
  const loginSection = document.getElementById('sync-login-section');
  const loggedSection = document.getElementById('sync-logged-section');
  // A pending conflict cleared elsewhere (sign-out, pull convergence) must not
  // leave the choice dialog stranded. Runs before the statusEl guard so it
  // works regardless of sidebar DOM.
  if (!fbGetSyncConflict()
    && !document.getElementById('sync-conflict-overlay')?.classList.contains('hidden')) {
    _closeSyncConflictDialog();
  }
  _applySignOutLocks();
  _updateSyncPendingPill();
  if (!statusEl) return;
  if (_signOutPending) {
    // A2-8 (review I2): until the store confirms the sign-out, neither the
    // final signed-out state nor the old account (or its verify hint).
    statusEl.classList.remove('is-conflict');
    document.getElementById('sync-conflict-hint')?.classList.add('hidden');
    loginSection?.classList.add('hidden');
    loggedSection?.classList.add('hidden');
    statusEl.textContent = t('sidebar.sync.signingOut');
    return;
  }
  const signedIn = fbIsSignedIn();
  // Paused by a newer cloud format (§6.5): Upload is refused, so a pending's
  // hint ("click Upload ...") and styling stay off; the pause notice shows
  // instead. The pill follows the same rule (_shownPendingKind).
  const pendingKind = _shownPendingKind();
  const pendingKeys = pendingKind ? _PENDING_SIDEBAR_KEYS[pendingKind] : null;
  statusEl.classList.toggle('is-conflict', !!pendingKind);
  const hintEl = document.getElementById('sync-conflict-hint');
  if (hintEl) {
    hintEl.classList.toggle('hidden', !pendingKind);
    if (pendingKeys) {
      hintEl.dataset.i18n = pendingKeys.hint;
      hintEl.textContent = t(pendingKeys.hint);
    }
  }
  if (signedIn) {
    loginSection?.classList.add('hidden');
    loggedSection?.classList.remove('hidden');
    if (!fbIsEmailVerified()) {
      statusEl.textContent = t('sidebar.sync.status.notVerified');
    } else if (_cloudFormatTooNew) {
      // §6.5 / D25: paused until the extension is updated (ahead of a conflict,
      // which cannot be resolved while paused).
      statusEl.textContent = t('sidebar.sync.status.formatTooNew');
    } else if (pendingKeys) {
      // Conflict or import ask.
      statusEl.textContent = t(pendingKeys.status);
    } else if (_syncLockWaiting) {
      // A task waits for the sync lock another tab holds (its own line, not
      // the toast's wording: the wait may be long and needs no action).
      statusEl.textContent = t('sidebar.sync.status.syncBusy');
    } else if (_syncState === 'uploading') {
      statusEl.textContent = t('sidebar.sync.status.uploading');
    } else if (_syncState === 'downloading') {
      statusEl.textContent = t('sidebar.sync.status.downloading');
    } else if (_syncState === 'error') {
      statusEl.textContent = t('sidebar.sync.status.error');
    } else if (_cloudBaseline.kind === 'absent' && _baselineUid === _uid) {
      // This account's cloud holds no document (start blank, a pristine switch, an import not yet
      // made): no cloud version, so no time to show; not "syncing" either (final fix 3). Ahead of
      // the time, which could only be stale here; the first upload makes the baseline Known.
      statusEl.textContent = t('sidebar.sync.status.cloudEmpty');
    } else if (ts) {
      const d = new Date(ts);
      const hh = String(d.getHours()).padStart(2, '0');
      const mm = String(d.getMinutes()).padStart(2, '0');
      statusEl.textContent = t('sidebar.sync.status.syncedAt', { time: `${hh}:${mm}` });
    } else {
      statusEl.textContent = t('sidebar.sync.status.syncing');
    }
  } else {
    loginSection?.classList.remove('hidden');
    loggedSection?.classList.add('hidden');
    statusEl.textContent = '';
  }
}

// Whether the store would refuse a sign-out outright (A1-6, m7): the lock
// broker is unavailable, or the auth record is of a newer version. The button
// is disabled then; the store's read-only notice says why.
function _signOutBlocked() {
  const store = globalThis.LithiumStore;
  if (!store) return false;
  const st = typeof store.status === 'function' ? store.status() : null;
  if (st && st.readOnlyReason === 'lock-unavailable') return true;
  const broker = typeof store.lockState === 'function' ? store.lockState() : null;
  if (broker === 'unavailable' || broker === 'terminal') return true;
  return !!(typeof store.readAuth === 'function' && store.readAuth().unsupported);
}

// The controls a pending sign-out locks (A2-3, review 2 N7: a sign-in would
// capture the session the sign-out is about to replace), and the sign-out
// button's own gate. The login / sign-up buttons are only unlocked here when
// this lock set them, so a sign-in in progress keeps its own disabled state.
function _applySignOutLocks() {
  for (const id of ['login-submit-btn', 'signup-submit-btn']) {
    const el = document.getElementById(id);
    if (!el) continue;
    if (_signOutPending) {
      el.disabled = true;
      el.dataset.signOutLock = 'true';
    } else if (el.dataset.signOutLock === 'true') {
      el.disabled = false;
      delete el.dataset.signOutLock;
    }
  }
  const logoutBtn = document.getElementById('sync-logout-btn');
  if (logoutBtn) logoutBtn.disabled = !!_signOutPending || _signOutBlocked();
}

// The message key for a sign-in the store refused to write: a lock that stayed busy or was
// lost is another tab's doing, an absent lock proxy is its own case, anything else a write failure.
function _signInNotSavedKey(status) {
  if (status === 'lock-timeout' || status === 'lock-lost') return 'store.toast.busy';
  if (status === 'lock-unavailable') return 'store.toast.lockUnavailable';
  return 'store.toast.writeFailed';
}

// A sign-in that ended following another page's session (the form was typed into a page that
// has since been signed in elsewhere): a verified account has nothing left to do here, so the
// overlay closes; an unverified one still has the verify step, which the overlay must keep.
// Following a sign-out leaves the page signed out and the overlay as it was.
function _settleLoginOverlayAfterFollow() {
  if (!fbIsSignedIn()) return;
  if (fbIsEmailVerified()) {
    _hideLoginOverlay();
    return;
  }
  _updateVerifyEmailDisplay(fbGetEmail() || document.getElementById('login-email')?.value?.trim());
  _showAuthMode('verify');
}

// What a failed sign-in / sign-up tells the user (A2-3): the store's outcomes
// as toasts, everything else on the form's error line.
function _showSignInError(e, errEl) {
  const msg = e?.message;
  if (msg === 'session-changed') {
    _toast('store.toast.sessionChanged', 'error');
    _settleLoginOverlayAfterFollow();
  } else if (msg === 'storage-read-only') {
    _toast('store.toast.readOnlyAction', 'error');
  } else if (msg === 'SIGN_IN_NOT_SAVED') {
    errEl.textContent = t(_signInNotSavedKey(e.status));
  } else if (msg === 'SIGN_OUT_PENDING') {
    errEl.textContent = t('sidebar.sync.signingOut');
  } else {
    errEl.textContent = _friendlyAuthError(msg);
  }
}

function _showLoginOverlay() {
  document.getElementById('login-overlay')?.classList.remove('hidden');
}

function _hideLoginOverlay() {
  document.getElementById('login-overlay')?.classList.add('hidden');
}

// Per-browser one-time consent gate for the login/sync flow — Figma node 191:447.
// First time the user clicks the sidebar "登录" button on a given browser we
// show what gets collected and require explicit agreement before the auth UI
// opens. Cancel = no flag persisted = re-shown next time. After agreement
// future clicks skip straight to the login overlay.
const _LOGIN_CONSENT_STORAGE_KEY = 'lithium.cloud.consent';

function _hasLoginConsent() {
  try { return localStorage.getItem(_LOGIN_CONSENT_STORAGE_KEY) === '1'; }
  catch { return false; }
}

function _persistLoginConsent() {
  try { localStorage.setItem(_LOGIN_CONSENT_STORAGE_KEY, '1'); }
  catch { /* localStorage may be disabled — consent treated as ephemeral */ }
}

function _showLoginConsentOverlay() {
  document.getElementById('login-consent-overlay')?.classList.remove('hidden');
}

function _hideLoginConsentOverlay() {
  document.getElementById('login-consent-overlay')?.classList.add('hidden');
}

function _handleSyncLoginClick() {
  if (_hasLoginConsent()) {
    _showAuthMode('login');
    _showLoginOverlay();
    return;
  }
  _showLoginConsentOverlay();
}

// msg: the error message; code: the CloudSyncError code when there is one. A
// network failure's message is the browser's own text, so it is told apart by
// code. The two storage reasons are what a failed account deletion throws
// (its task result's reason becomes the message).
function _friendlyAuthError(msg, code) {
  if (code === 'network') return t('toast.syncNetworkFailed');
  if (!msg) return t('error.unknown');
  if (msg === 'baseline-cleared') return t('toast.syncBaselineCleared');
  if (msg === 'storage-unavailable') return t('toast.syncStorageUnavailable');
  if (msg.includes('EMAIL_NOT_FOUND')) return t('error.emailNotFound');
  if (msg.includes('INVALID_LOGIN_CREDENTIALS') || msg.includes('INVALID_PASSWORD')) return t('error.invalidLoginCredentials');
  if (msg.includes('EMAIL_EXISTS')) return t('error.emailExists');
  if (msg.includes('WEAK_PASSWORD')) return t('error.weakPassword');
  if (msg.includes('INVALID_EMAIL')) return t('error.invalidEmail');
  if (msg.includes('MISSING_PASSWORD')) return t('error.missingPassword');
  if (msg.includes('MISSING_EMAIL')) return t('error.missingEmail');
  if (msg.includes('TOO_MANY_ATTEMPTS')) return t('error.tooManyAttempts');
  if (msg.includes('USER_DISABLED')) return t('error.userDisabled');
  if (msg.includes('OPERATION_NOT_ALLOWED')) return t('error.operationNotAllowed');
  if (msg.includes('QUOTA_EXCEEDED') || msg.includes('PROJECT_QUOTA_EXCEEDED')) return t('error.quotaExceeded');
  if (msg.includes('NOT_SIGNED_IN')) return t('error.notSignedIn');
  return t('error.generic', { detail: msg });
}

function _showAuthMode(mode) {
  document.querySelectorAll('.auth-pane').forEach(el => el.classList.add('hidden'));
  document.getElementById(`auth-pane-${mode}`)?.classList.remove('hidden');
  document.querySelectorAll('.auth-tab').forEach(el => {
    el.classList.toggle('active', el.dataset.mode === mode);
  });
}

let _pendingVerifyEmail = '';

function _updateVerifyEmailDisplay(email) {
  _pendingVerifyEmail = email || '';
  const el = document.getElementById('verify-email-target');
  if (el) el.textContent = _pendingVerifyEmail;
}

async function _handleLogin() {
  const emailEl = document.getElementById('login-email');
  const passwordEl = document.getElementById('login-password');
  const btn = document.getElementById('login-submit-btn');
  const errEl = document.getElementById('login-error');
  const email = emailEl?.value?.trim();
  const password = passwordEl?.value;
  if (!email || !password) return;
  if (_signOutPending) return;

  btn.disabled = true;
  btn.textContent = t('auth.loginPending');
  errEl.textContent = '';

  try {
    await fbSignIn(email, password);
    if (!fbIsEmailVerified()) {
      _updateVerifyEmailDisplay(email);
      _showAuthMode('verify');
      _updateSyncUI();
      return;
    }
    _hideLoginOverlay();
    _updateSyncUI();
    // Whether this is an account switch is decided inside _pullAfterSignIn
    // from the persisted sync baseline, so no uid needs to be captured here.
    await _pullAfterSignIn({ trigger: 'sign-in' });
  } catch (e) {
    _showSignInError(e, errEl);
  } finally {
    btn.disabled = false;
    btn.textContent = t('dialog.login.submitLogin');
  }
}

// Password policy — kept in sync with Firebase Console (Authentication →
// Settings → Password policy) so client validation matches what the backend
// enforces. The character whitelist is the one piece Firebase can't enforce,
// so it's only checked here on signup; users who go through password reset
// can theoretically set passwords outside this whitelist but Firebase's
// length + character-class rules still apply.
const PW_MIN_LEN = 8;
const PW_MAX_LEN = 128;
const PW_ALLOWED_CHARS = /^[a-zA-Z0-9 !@#$%&*+\-_=?]+$/;
const PW_HAS_UPPER = /[A-Z]/;
const PW_HAS_LOWER = /[a-z]/;
const PW_HAS_DIGIT = /[0-9]/;

async function _handleSignUp() {
  const emailEl = document.getElementById('signup-email');
  const passwordEl = document.getElementById('signup-password');
  const password2El = document.getElementById('signup-password-confirm');
  const btn = document.getElementById('signup-submit-btn');
  const errEl = document.getElementById('signup-error');
  const email = emailEl?.value?.trim();
  const password = passwordEl?.value;
  const password2 = password2El?.value;
  if (!email || !password) return;
  if (password !== password2) {
    errEl.textContent = t('auth.signupPasswordMismatch');
    return;
  }
  if (password.length < PW_MIN_LEN) {
    errEl.textContent = t('auth.signupPasswordTooShort');
    return;
  }
  if (password.length > PW_MAX_LEN) {
    errEl.textContent = t('auth.signupPasswordTooLong');
    return;
  }
  if (!PW_HAS_UPPER.test(password)) {
    errEl.textContent = t('auth.signupPasswordNeedsUpper');
    return;
  }
  if (!PW_HAS_LOWER.test(password)) {
    errEl.textContent = t('auth.signupPasswordNeedsLower');
    return;
  }
  if (!PW_HAS_DIGIT.test(password)) {
    errEl.textContent = t('auth.signupPasswordNeedsDigit');
    return;
  }
  if (!PW_ALLOWED_CHARS.test(password)) {
    errEl.textContent = t('auth.signupPasswordInvalidChar');
    return;
  }

  if (_signOutPending) return;
  btn.disabled = true;
  btn.textContent = t('auth.signupPending');
  errEl.textContent = '';

  try {
    await fbSignUp(email, password);
    _updateVerifyEmailDisplay(email);
    _showAuthMode('verify');
    _updateSyncUI();
  } catch (e) {
    _showSignInError(e, errEl);
  } finally {
    btn.disabled = false;
    btn.textContent = t('dialog.login.submitSignup');
  }
}

async function _handleResendVerification() {
  const btn = document.getElementById('verify-resend-btn');
  const statusEl = document.getElementById('verify-status');
  if (btn) btn.disabled = true;
  if (statusEl) statusEl.textContent = t('auth.verifyResendPending');
  try {
    await fbSendEmailVerification();
    if (statusEl) statusEl.textContent = t('auth.verifyResendSuccess');
  } catch (e) {
    if (statusEl) statusEl.textContent = t('auth.verifyResendError', { detail: _friendlyAuthError(e.message) });
  } finally {
    if (btn) setTimeout(() => { btn.disabled = false; }, 30000);
  }
}

// Forgot-password click on the login pane.
// Reads the email already typed in the email input. Empty → red error toast
// "请先输入邮箱地址". Filled → fire-and-forget reset email via Firebase, show
// success toast "请检查邮箱", lock the link for 30s to avoid spam. Errors
// (e.g. malformed email) surface via an error toast and the lock is lifted
// immediately so the user can correct + retry.
async function _handleForgotPassword() {
  const btn = document.getElementById('forgot-password-btn');
  if (btn?.disabled) return;

  const email = (document.getElementById('login-email')?.value || '').trim();
  if (!email) {
    if (typeof showToast === 'function') showToast(t('auth.passwordResetEmptyEmail'), 'error');
    return;
  }

  if (btn) btn.disabled = true;
  try {
    await fbSendPasswordReset(email);
    if (typeof showToast === 'function') showToast(t('auth.passwordResetSent'), 'default');
    // 30s lock is UX-level only (it resets on page refresh / new tab).
    // Real abuse prevention is Firebase's server-side rate limiting on
    // sendOobCode + the recommended Email Enumeration Protection toggle in
    // the console. Don't lean on this for security.
    if (btn) setTimeout(() => { btn.disabled = false; }, 30000);
  } catch (e) {
    if (typeof showToast === 'function') {
      showToast(t('auth.passwordResetError', { detail: _friendlyAuthError(e.message) }), 'error');
    }
    if (btn) btn.disabled = false;
  }
}

// State for the delete-account confirmation modal — Figma node 160:392.
// `_deleteAccountResolve` is set while the modal is open; the cancel/confirm
// buttons (and Escape) resolve the pending promise. `_deleteAccountSeconds`
// drives the countdown so re-renders (e.g. on language change) can rebuild
// the button label without resetting the timer.
let _deleteAccountResolve = null;
let _deleteAccountSeconds = 0;
let _deleteAccountTimer = null;

function _renderDeleteAccountConfirmBtn() {
  const btn = document.getElementById('delete-account-confirm');
  if (!btn) return;
  if (_deleteAccountSeconds > 0) {
    btn.disabled = true;
    btn.textContent = t('dialog.deleteAccount.confirmCountdown', { seconds: _deleteAccountSeconds });
  } else {
    btn.disabled = false;
    btn.textContent = t('dialog.deleteAccount.confirm');
  }
}

function _closeDeleteAccountModal(result) {
  if (_deleteAccountTimer) {
    clearInterval(_deleteAccountTimer);
    _deleteAccountTimer = null;
  }
  const overlay = document.getElementById('delete-account-overlay');
  if (overlay) overlay.classList.add('hidden');
  const resolve = _deleteAccountResolve;
  _deleteAccountResolve = null;
  _deleteAccountSeconds = 0;
  if (resolve) resolve(result);
}

function _showDeleteAccountConfirm() {
  const overlay = document.getElementById('delete-account-overlay');
  if (!overlay) return Promise.resolve(false);
  // Cancel any prior pending dialog before opening a new one.
  if (_deleteAccountResolve) _closeDeleteAccountModal(false);

  overlay.classList.remove('hidden');
  _deleteAccountSeconds = 5;
  _renderDeleteAccountConfirmBtn();
  _deleteAccountTimer = setInterval(() => {
    _deleteAccountSeconds -= 1;
    _renderDeleteAccountConfirmBtn();
    if (_deleteAccountSeconds <= 0) {
      clearInterval(_deleteAccountTimer);
      _deleteAccountTimer = null;
    }
  }, 1000);

  return new Promise((resolve) => { _deleteAccountResolve = resolve; });
}

// ── Sync-conflict choice dialog ─────────────────────────────
// Opened through the `onSyncConflict` hook (installed by fbInit). The user
// picks a side, signs out (account switch only), or puts the choice off with
// "Decide later" / Escape: that only hides the dialog — the conflict stays
// pending, automatic uploads stay paused, and the next conflict notification
// (e.g. the sidebar Upload button) shows the dialog again. There is no
// "deferred" flag on purpose.
// `_conflictInfo` is remembered so language changes can re-render in place.
// The inputs of _applyConflictControls are module state only, so every render
// recomputes the controls from them: `_conflictResolving` (a choice is being
// applied), `_conflictSigningOut` (the dialog's sign-out link is running), the
// cloud-absent state of `_conflictInfo` (nothing to take from the cloud) and
// `_conflictLocalTooLarge` (the local data cannot be uploaded; recomputed by
// every render, display only — choose-local still checks for itself).
let _conflictInfo = null;
// What the dialog's choice buttons send, fixed when it renders (R3-5 / R4-3):
// the switch-empty variant sends "bring the current shortcuts" with the local
// cid it showed and "start blank"; the first sign-in ask "import the current
// shortcuts" with that cid; every other conflict sends plain
// 'local' / 'cloud' and captures no cid.
let _conflictChoices = {
  local: { choice: 'local', options: {} }, cloud: { choice: 'cloud', options: {} },
};
let _conflictResolving = false;
let _conflictSigningOut = false;
let _conflictLocalTooLarge = false;
let _conflictErrorCode = null;
// Element focused when the dialog went from hidden to visible (D7); null when
// it was not worth returning to (body, or a control disabled at that moment).
let _conflictReturnFocus = null;
// Whether the focus was inside the dialog when a choice or the dialog's
// sign-out started (taken before their buttons turn disabled, which drops the
// focus in a real browser): the close then returns the focus even if the page
// moved it out meanwhile (focus rule F). Cleared on open and on close.
let _conflictFocusWasInDialog = false;

function _formatConflictTime(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return t('dialog.syncConflict.unknownTime');
  const d = new Date(ms);
  const pad = (n) => String(n).padStart(2, '0');
  return t('dialog.syncConflict.timeFormat', {
    month: pad(d.getMonth() + 1),
    day: pad(d.getDate()),
    time: `${pad(d.getHours())}:${pad(d.getMinutes())}`,
  });
}

function _renderSyncConflictSide(sideId, labelKey, timeLabelKey, ms, shortcuts, folders) {
  const side = document.getElementById(sideId);
  if (!side) return;
  const set = (name, text) => {
    const el = side.querySelector(`[data-field="${name}"]`);
    if (el) el.textContent = text;
  };
  set('label', t(labelKey));
  set('timeLabel', t(timeLabelKey));
  set('time', _formatConflictTime(ms));
  set('shortcuts', t('dialog.syncConflict.shortcuts', { count: shortcuts }));
  set('folders', t('dialog.syncConflict.folders', { count: folders }));
}

// The local side of the dialog, recounted from the current state on every
// render (the user may have edited while the dialog was put off). Display
// only: the pending record keeps what it was recorded with. Falls back to the
// recorded values when the local state cannot be read.
function _currentLocalConflictSide(info) {
  const recorded = {
    shortcuts: info.localShortcutCount,
    folders: info.localFolderCount,
    editTime: info.localEditTime,
  };
  try {
    if (typeof items === 'undefined') return recorded;
    const counts = _countSyncItems(items);
    return { shortcuts: counts.shortcuts, folders: counts.folders, editTime: _localEditTime() };
  } catch {
    return recorded;
  }
}

// The pending conflict was re-marked cloud-absent: the cloud document was
// deleted or emptied since the conflict first appeared (spec §7.3).
function _isConflictCloudAbsent(info) {
  return info?.cloudState === 'not-found' || info?.cloudState === 'empty';
}

// Would uploading the current in-memory state be refused for its size? Reads
// the snapshot only, never the network. Any failure reads as "not too large"
// so the dialog still opens (choose-local then reports the real outcome).
function _localPayloadTooLarge() {
  try {
    return _isPayloadTooLarge(_buildUploadBody(_buildSyncSnapshot(), Date.now()));
  } catch {
    return false;
  }
}

// The dialog's choice button `id` reads `key` (its data-i18n too, so a page
// re-translation keeps the variant's label).
function _setConflictChoiceLabel(id, key) {
  const el = document.getElementById(id);
  if (!el) return;
  el.dataset.i18n = key;
  el.textContent = t(key);
}

function _renderSyncConflictDialog(info) {
  if (!info) return;
  const isSwitch = !!info.isAccountSwitch;
  const cloudAbsent = _isConflictCloudAbsent(info);
  // Addendum B 0.9: an account switch to an empty cloud is a new account with
  // nothing in it yet, not a cloud "deleted or cleared".
  const switchEmpty = _isSwitchEmptyConflict(info);
  // A first sign-in's import ask (its own title, text and controls).
  const importAsk = _isFirstSignInImport(info);
  _conflictLocalTooLarge = _localPayloadTooLarge();
  _setConflictChoiceLabel('sync-conflict-title-text',
    importAsk ? 'dialog.syncConflict.importAsk.title' : 'dialog.syncConflict.title');
  const textEl = document.getElementById('sync-conflict-text');
  if (textEl) {
    // Cloud absent: the usual "the other copy will be overwritten" text no
    // longer holds, so this text replaces it instead of being appended to it.
    // With the local data too large as well, one text explains both (the
    // separate limit note stays hidden).
    let key = isSwitch ? 'dialog.syncConflict.textSwitch' : 'dialog.syncConflict.text';
    if (switchEmpty) {
      key = _conflictLocalTooLarge
        ? 'dialog.syncConflict.switchEmpty.textTooLarge'
        : 'dialog.syncConflict.switchEmpty.text';
    } else if (importAsk) {
      key = _conflictLocalTooLarge
        ? 'dialog.syncConflict.importAsk.textTooLarge'
        : 'dialog.syncConflict.importAsk.text';
    } else if (cloudAbsent) {
      key = _conflictLocalTooLarge
        ? 'dialog.syncConflict.cloudAbsentTooLarge'
        : 'dialog.syncConflict.cloudAbsent';
    }
    textEl.textContent = t(key);
  }
  let localKey = 'dialog.syncConflict.useLocal';
  if (switchEmpty) localKey = 'dialog.syncConflict.switchEmpty.keepLocal';
  else if (importAsk) localKey = 'dialog.syncConflict.importAsk.keepLocal';
  _setConflictChoiceLabel('sync-conflict-use-local', localKey);
  _setConflictChoiceLabel('sync-conflict-use-cloud',
    switchEmpty ? 'dialog.syncConflict.switchEmpty.startBlank' : 'dialog.syncConflict.useCloud');
  if (switchEmpty || importAsk) {
    // Both imports upload only the record the dialog showed (R4-3).
    const snap = _storeSnapshot();
    const localCid = snap && typeof snap.cid === 'string' ? snap.cid : null;
    _conflictChoices = {
      local: { choice: 'local', options: { keepLocalCid: localCid } },
      cloud: switchEmpty ? { choice: 'blank', options: {} } : { choice: 'cloud', options: {} },
    };
  } else {
    _conflictChoices = { local: { choice: 'local', options: {} }, cloud: { choice: 'cloud', options: {} } };
  }

  const warnEl = document.getElementById('sync-conflict-account-warn');
  if (warnEl) {
    warnEl.classList.toggle('hidden', !isSwitch);
    if (isSwitch) {
      const email = fbGetEmail();
      warnEl.textContent = email
        ? t('dialog.syncConflict.accountWarn', { email })
        : t('dialog.syncConflict.accountWarnNoEmail');
    } else {
      warnEl.textContent = '';
    }
  }
  document.getElementById('sync-conflict-signout-row')?.classList.toggle('hidden', !isSwitch);

  const local = _currentLocalConflictSide(info);
  _renderSyncConflictSide('sync-conflict-local', 'dialog.syncConflict.localLabel',
    'dialog.syncConflict.localTimeLabel', local.editTime,
    local.shortcuts, local.folders);
  _renderSyncConflictSide('sync-conflict-cloud',
    isSwitch ? 'dialog.syncConflict.cloudLabelCurrent' : 'dialog.syncConflict.cloudLabel',
    'dialog.syncConflict.cloudTimeLabel', info.cloudUpdateTime,
    info.cloudShortcutCount, info.cloudFolderCount);
  // Cloud absent: the cloud card shows an empty state instead of its time and
  // counts (hidden by .is-empty).
  document.getElementById('sync-conflict-cloud')?.classList.toggle('is-empty', cloudAbsent);
  const emptyEl = document.getElementById('sync-conflict-cloud-empty');
  if (emptyEl) {
    emptyEl.textContent = cloudAbsent ? t('dialog.syncConflict.cloudEmpty') : '';
    emptyEl.classList.toggle('hidden', !cloudAbsent);
  }
  // Persistent size note (not an alert; separate from the inline error line).
  const showLimit = _conflictLocalTooLarge && !cloudAbsent;
  const limitEl = document.getElementById('sync-conflict-limit');
  if (limitEl) {
    limitEl.textContent = showLimit ? t('dialog.syncConflict.payloadTooLarge') : '';
    limitEl.classList.toggle('hidden', !showLimit);
  }

  _applyConflictControls();
}

// Recomputes which dialog controls are usable from module state only. Safe
// with no conflict info and with any control missing from the DOM.
// A choice the dialog state rules out (cloud absent, local too large) is also
// marked aria-disabled and described by the element that says why; a choice
// only busy-disabled (a choice or sign-out in flight) is just disabled.
function _applyConflictControls() {
  const busy = _conflictResolving || _conflictSigningOut;
  const cloudAbsent = _isConflictCloudAbsent(_conflictInfo);
  // The switch-empty variant's "start blank" needs nothing from the cloud.
  const switchEmpty = _isSwitchEmptyConflict(_conflictInfo);
  // The first sign-in ask offers only the import (primary, alone in its row) and "Decide later".
  const importAsk = _isFirstSignInImport(_conflictInfo);
  const tooLarge = !!_conflictInfo && _conflictLocalTooLarge;
  const set = (id, disabled) => {
    const el = document.getElementById(id);
    if (el) el.disabled = disabled;
  };
  const setChoice = (id, stateReason) => {
    const el = document.getElementById(id);
    if (!el) return;
    el.disabled = busy || !!stateReason;
    if (stateReason) {
      el.setAttribute('aria-disabled', 'true');
      el.setAttribute('aria-describedby', stateReason);
    } else {
      el.removeAttribute('aria-disabled');
      el.removeAttribute('aria-describedby');
    }
  };
  // With both states the limit note is hidden and the body text explains.
  setChoice('sync-conflict-use-local',
    tooLarge ? (cloudAbsent ? 'sync-conflict-text' : 'sync-conflict-limit') : null);
  setChoice('sync-conflict-use-cloud', cloudAbsent && !switchEmpty ? 'sync-conflict-cloud-empty' : null);
  document.getElementById('sync-conflict-use-cloud')?.classList.toggle('hidden', importAsk);
  // The import is the only button of the ask, so it is the primary; every other variant keeps
  // both buttons secondary (one class at a time, so no stale one stays).
  const useLocal = document.getElementById('sync-conflict-use-local');
  useLocal?.classList.toggle('btn-primary', importAsk);
  useLocal?.classList.toggle('btn-secondary', !importAsk);
  set('sync-conflict-signout', busy);
  set('sync-conflict-defer', _conflictResolving);
}

// Focus the first usable choice (a control the variant hides is none); without
// one, the defer link; with neither (a choice is in flight), leave focus alone.
function _focusFirstConflictControl() {
  for (const id of ['sync-conflict-use-local', 'sync-conflict-use-cloud', 'sync-conflict-defer']) {
    const el = document.getElementById(id);
    if (el && !el.disabled && !el.classList.contains('hidden')) {
      el.focus();
      return;
    }
  }
}

// An element focus can go back to: still in the document, enabled and not
// inside a hidden subtree. Never the body.
function _isFocusReturnTarget(el) {
  if (!el || el === document.body || el === document.documentElement) return false;
  if (!el.isConnected || el.disabled) return false;
  return !el.closest('.hidden, [hidden]');
}

// The focus is nowhere in particular: on the body (or the root), or none.
function _isFocusLost() {
  const active = document.activeElement;
  return !active || active === document.body || active === document.documentElement;
}

// Focus rule F, after a dialog has hidden: only when the focus was inside it
// (taken before hiding) or is lost, it goes back to `returnTo`; when that is
// not a return target or focus() did not take (a control in the collapsed
// sidebar's hidden content), to the sidebar handle, which stays focusable while
// collapsed. A focus the user put on another element is left alone.
function _restoreFocusAfterDialog(returnTo, wasInside) {
  if (!wasInside && !_isFocusLost()) return;
  if (_isFocusReturnTarget(returnTo)) returnTo.focus();
  if (returnTo && document.activeElement === returnTo) return;
  document.getElementById('left-sidebar-handle')?.focus();
}

// Idempotent: a second notification while open only re-renders the content,
// leaving the focus where it is (focus rule F); only the hidden -> visible
// change remembers the return target and focuses the first control.
function _openSyncConflictDialog(info) {
  const overlay = document.getElementById('sync-conflict-overlay');
  if (!overlay || !info) return;
  const wasVisible = !overlay.classList.contains('hidden');
  if (!wasVisible) {
    // Remember where focus was before the dialog takes it. A control disabled
    // at this moment (the sidebar Upload button disables itself while it
    // runs) is not remembered: the browser has already dropped its focus.
    const active = document.activeElement;
    _conflictReturnFocus = _isFocusReturnTarget(active) ? active : null;
    _conflictFocusWasInDialog = false;
  }
  _conflictInfo = info;
  _renderSyncConflictDialog(info);
  overlay.classList.remove('hidden');
  // While a choice is in flight, keep its result line and the focus as they
  // are; the controls were already recomputed by the render.
  if (_conflictResolving) return;
  _setConflictError(null);
  if (!wasVisible) _focusFirstConflictControl();
}

// "Decide later" / Escape: hide the dialog and nothing else. The conflict stays
// pending and auto-upload stays paused; no sync function is called. Refused
// while a choice is in flight (its result lands as the user's choice). The
// close returns the focus (a focus already fallen to the body included).
function _deferSyncConflictDialog() {
  if (_conflictResolving) return;
  _closeSyncConflictDialog();
}

// Document-level Escape for the dialogs owned by this file, topmost first:
// the conflict dialog (deferred; the key goes no further), then the
// delete-account dialog. app.js's central handler steps aside for both.
function _handleFirebaseDialogsEscape(e) {
  if (e.key !== 'Escape') return;
  const conflictOverlay = document.getElementById('sync-conflict-overlay');
  if (conflictOverlay && !conflictOverlay.classList.contains('hidden')) {
    _deferSyncConflictDialog();
    e.stopImmediatePropagation();
    return;
  }
  if (_deleteAccountResolve) _closeDeleteAccountModal(false);
}

// Error code -> i18n key of the dialog's inline error line. Two codes only
// make sense inside the dialog: the cloud changed again while choosing local,
// and a local state too large to upload (permanent for this choice, so it
// points at the way out). Everything else reads like the matching toast.
function _conflictErrorKey(code) {
  switch (code) {
    case 'cloud-changed': return 'dialog.syncConflict.cloudChanged';
    case 'payload-too-large': return 'dialog.syncConflict.payloadTooLarge';
    // Addendum B 0.9: the switch-empty choices found the local record changed
    // since the dialog showed it (re-rendered with the current one).
    case 'local-changed': return 'dialog.syncConflict.switchEmpty.localChanged';
    // "Start blank" could not take the data lock, or its write failed.
    case 'lock-timeout':
    case 'lock-lost':
      return 'store.toast.busy';
    case 'write-failed': return 'store.toast.writeFailed';
    default: return _syncErrorToastKey(code);
  }
}

// Shows (or clears, with null) the inline error line. The code is remembered
// so a language change can re-render the line in the new language.
function _setConflictError(code) {
  _conflictErrorCode = code || null;
  const errEl = document.getElementById('sync-conflict-error');
  if (!errEl) return;
  errEl.textContent = code ? t(_conflictErrorKey(code)) : '';
  errEl.classList.toggle('hidden', !code);
}

// Applies the user's choice. Result rules (in order): success -> close + toast;
// cloud had no data (local imported) -> close + notice; no-conflict, session
// change or signed-out -> close silently; conflict already cleared (only a
// failed import after "cloud is empty" leaves that state) -> close + error
// toast; otherwise keep the dialog open with an inline error — a failed
// choose-local always lands here, since it keeps the conflict pending (§6.4).
// The toast of a choice that resolved the conflict.
const _CONFLICT_CHOICE_TOAST = Object.freeze({
  local: 'toast.syncUploaded', cloud: 'toast.syncDownloaded', blank: 'toast.syncStartedBlank',
});

async function _handleConflictChoice(choice, options = {}) {
  if (_conflictResolving) return;
  // Second line of defence behind the disabled buttons: no choice while the
  // dialog's sign-out is running.
  if (_conflictSigningOut) return;
  try {
    _conflictFocusWasInDialog = _conflictFocusInDialog();
    _conflictResolving = true;
    _applyConflictControls();
    let r;
    try {
      // The pending this dialog rendered, not the mirror now (it may have moved).
      r = await fbResolveSyncConflict(choice, { ...options, pendingId: _conflictInfo?.id ?? null });
    } catch (e) {
      console.error('[firebase] resolve conflict failed', e);
      r = { ok: false, code: 'firestore' };
    }
    if (r?.ok && !r.code) {
      _closeSyncConflictDialog();
      showToast(t(_CONFLICT_CHOICE_TOAST[choice] ?? 'toast.syncUploaded'), 'default');
    } else if (r?.ok && r.code === 'landed') {
      _closeSyncConflictDialog();
      showToast(t('toast.syncDownloaded'), 'default');
    } else if (r?.ok && r.code === 'no-cloud-data') {
      _closeSyncConflictDialog();
      showToast(t('toast.syncConflictCloudGone'), 'default');
    } else if (r?.code === 'no-conflict' || r?.code === 'session-changed' || !fbIsSignedIn()
      // Addendum B 0.9: a switch-empty choice whose local record changed because
      // another page resolved the switch (its conflict is gone): nothing failed.
      || (r?.code === 'local-changed' && !fbGetSyncConflict())) {
      _closeSyncConflictDialog();
    } else if (r?.code === 'sync-busy' && fbGetSyncConflict()) {
      // Another tab is syncing; the dialog stays for another click.
      showToast(t('store.toast.syncBusy'), 'error');
    } else if (r?.code === 'quarantined' && _reaskQuarantine()) {
      // Addendum A row 14 (§17 row 22): a pending quarantine stops choose-local and
      // choose-cloud's import; the quarantine prompt asks again. The conflict
      // dialog stays for after the answer, unless the pull already resolved it.
      if (!fbGetSyncConflict()) _closeSyncConflictDialog();
    } else if (!fbGetSyncConflict()) {
      _closeSyncConflictDialog();
      showToast(t(_syncErrorToastKey(r?.code)), 'error');
    } else if (r?.code === 'cloud-changed') {
      // The stored pending moved to another cloud version since this dialog
      // rendered: show that one, and say why nothing happened.
      _conflictInfo = fbGetSyncConflict();
      _renderSyncConflictDialog(_conflictInfo);
      _setConflictError(r.code);
    } else if (r?.code === 'local-changed' && _conflictInfo) {
      // Addendum B 0.9 (R4-3): re-render from the pending conflict and the
      // current local record (its counts, and the cid the next click sends).
      _conflictInfo = fbGetSyncConflict() || _conflictInfo;
      _renderSyncConflictDialog(_conflictInfo);
      _setConflictError(r.code);
    } else if (r?.code === 'payload-too-large' && _conflictInfo) {
      // The local data grew past the limit after the dialog opened (D6
      // fallback). Re-render so the size is rechecked: when it now reads too
      // large, the persistent note explains and use-local turns disabled;
      // otherwise the inline error does, so the failure is never silent.
      _renderSyncConflictDialog(_conflictInfo);
      _setConflictError(_conflictLocalTooLarge ? null : r.code);
    } else {
      _setConflictError(r?.code);
    }
  } finally {
    // Controls are recomputed only after the flag is cleared (re-enabling them
    // in the branch above would still see it set).
    _conflictResolving = false;
    _updateSyncUI();
    _applyConflictControls();
    _refocusConflictDialogIfLost();
    _clearConflictFocusFlagIfOpen();
  }
}

// The flag only bridges a choice that is still running (the buttons disabled
// under the focus) to the close it ends with. A failure that keeps the dialog
// open must not leave it behind: a later passive close would otherwise pull
// back a focus the user has since put elsewhere (focus rule F).
function _clearConflictFocusFlagIfOpen() {
  if (_conflictDialogOpen()) _conflictFocusWasInDialog = false;
}

// After a failed choice the dialog stays open, but the focused control may
// have just been disabled (or the browser dropped focus to the body while the
// buttons were busy): hand focus to the first usable control again. Leaves
// focus alone when it is on a usable element or the dialog is closed.
function _refocusConflictDialogIfLost() {
  const overlay = document.getElementById('sync-conflict-overlay');
  if (!overlay || overlay.classList.contains('hidden')) return;
  const active = document.activeElement;
  if (active && active !== document.body && !active.disabled) return;
  _focusFirstConflictControl();
}

function _bindSyncConflictButtons() {
  const bind = (id, handler) => {
    const el = document.getElementById(id);
    if (!el || el.dataset.bound === 'true') return;
    el.dataset.bound = 'true';
    el.addEventListener('click', handler);
  };
  // What each button sends was fixed when the dialog rendered (_conflictChoices).
  bind('sync-conflict-use-local', () => _handleConflictChoice(_conflictChoices.local.choice, _conflictChoices.local.options));
  bind('sync-conflict-use-cloud', () => _handleConflictChoice(_conflictChoices.cloud.choice, _conflictChoices.cloud.options));
  bind('sync-conflict-signout', async () => {
    if (_conflictResolving || _conflictSigningOut) return;
    try {
      _conflictFocusWasInDialog = _conflictFocusInDialog();
      _conflictSigningOut = true;
      _applyConflictControls();
      await fbSignOut();
    } catch (e) {
      console.warn('[firebase] sign out from conflict dialog failed', e);
      showToast(t('toast.syncFailed'), 'error');
    } finally {
      _conflictSigningOut = false;
      _applyConflictControls();
      _clearConflictFocusFlagIfOpen();
    }
  });
  bind('sync-conflict-defer', () => _deferSyncConflictDialog());
}

// Whether the conflict dialog is showing on this page.
function _conflictDialogOpen() {
  const overlay = document.getElementById('sync-conflict-overlay');
  return !!overlay && !overlay.classList.contains('hidden');
}

// Whether the focus is inside the conflict dialog.
function _conflictFocusInDialog() {
  const overlay = document.getElementById('sync-conflict-overlay');
  return !!overlay && overlay.contains(document.activeElement);
}

// Every close goes through here (decide later, Escape, this page's or another
// page's choice, a session change, the sign-out). Only the visible -> hidden
// change acts (a choice that succeeds closes it twice: _updateSyncUI, then the
// choice's handler); it hands the focus back per focus rule F.
function _closeSyncConflictDialog() {
  const overlay = document.getElementById('sync-conflict-overlay');
  if (!overlay || overlay.classList.contains('hidden')) return;
  const wasInside = overlay.contains(document.activeElement) || _conflictFocusWasInDialog;
  overlay.classList.add('hidden');
  _conflictInfo = null;
  _conflictLocalTooLarge = false;
  _setConflictError(null);
  const returnTo = _conflictReturnFocus;
  _conflictReturnFocus = null;
  _conflictFocusWasInDialog = false;
  _restoreFocusAfterDialog(returnTo, wasInside);
}

function _refreshSyncConflictDialogOnLangChange() {
  const overlay = document.getElementById('sync-conflict-overlay');
  if (!overlay || overlay.classList.contains('hidden') || !_conflictInfo) return;
  _renderSyncConflictDialog(_conflictInfo);
  if (_conflictErrorCode) _setConflictError(_conflictErrorCode);
}

async function _handleDeleteAccount() {
  if (!fbIsSignedIn()) return;
  // A pending initialization, then D11: a read-only page runs no sync task,
  // account deletion included; say why instead of asking for a confirmation
  // that would only fail.
  if (_storeInitializing()) {
    if (typeof showToast === 'function') showToast(t('store.toast.initializing'), 'error');
    return;
  }
  if (_storeReadOnly()) {
    if (typeof showToast === 'function') showToast(t('store.toast.readOnlyAction'), 'error');
    return;
  }

  const confirmed = await _showDeleteAccountConfirm();
  if (!confirmed) return;

  const btn = document.getElementById('sync-delete-account-btn');
  if (btn) {
    btn.disabled = true;
    btn.textContent = t('auth.deleteAccountPending');
  }

  try {
    await fbDeleteAccount();
    if (typeof showToast === 'function') showToast(t('toast.accountDeleted'), 'default');
    _updateSyncUI();
  } catch (e) {
    if (typeof showToast === 'function') {
      // The page became initializing / read-only after the check above (D11).
      if (e?.message === 'store-initializing') showToast(t('store.toast.initializing'), 'error');
      else if (e?.message === 'storage-read-only') showToast(t('store.toast.readOnlyAction'), 'error');
      else if (e?.message === 'sync-busy') showToast(t('store.toast.syncBusy'), 'error'); // another tab is syncing
      else showToast(t('auth.deleteAccountError', { detail: _friendlyAuthError(e.message, e.code) }), 'error');
    }
    if (btn) {
      btn.disabled = false;
      btn.textContent = t('sidebar.sync.deleteAccount');
    }
  }
}

async function _handleCheckVerified() {
  const btn = document.getElementById('verify-check-btn');
  const statusEl = document.getElementById('verify-status');
  if (btn) btn.disabled = true;
  if (statusEl) statusEl.textContent = t('auth.verifyChecking');
  try {
    const ok = await fbRefreshEmailVerifiedStatus();
    if (ok) {
      if (statusEl) statusEl.textContent = '';
      _hideLoginOverlay();
      _updateSyncUI();
      await _pullAfterSignIn({ trigger: 'sign-in' });
    } else {
      if (statusEl) statusEl.textContent = t('auth.verifyNotYet');
    }
  } catch (e) {
    if (statusEl) statusEl.textContent = t('auth.verifyCheckError', { detail: _friendlyAuthError(e.message) });
  } finally {
    if (btn) btn.disabled = false;
  }
}

// ── Init ────────────────────────────────────────────────────

async function fbInit() {
  // Must be in place before any startup sync detection can raise a conflict.
  // A preset hook (e.g. from a test) is left alone.
  if (typeof globalThis.onSyncConflict !== 'function') globalThis.onSyncConflict = _openSyncConflictDialog;
  await _loadAuth();
  // Subscribed before the sync view is read, so no event is lost; until the
  // read succeeds the page is not ready to sync (m16).
  _subscribeStore();
  _syncViewReady = false;
  // Through the single flight: a retry already reading joins.
  // A successful read has seeded the displayed sync time from the persisted
  // cloud timestamp (_loadCloudBaseline -> _showAdoptedSyncTime; only this
  // account's baseline has one), so a fresh page load shows "synced
  // at HH:MM" at once instead of "syncing..." while nothing has changed.
  await _ensureSyncViewReady();
  _updateSyncUI();

  // Auth mode tabs (login / signup)
  document.querySelectorAll('.auth-tab').forEach(el => {
    el.addEventListener('click', () => _showAuthMode(el.dataset.mode));
  });

  // Login pane
  document.getElementById('login-submit-btn')?.addEventListener('click', _handleLogin);
  document.getElementById('login-email')?.addEventListener('keydown', e => {
    if (e.key === 'Enter') document.getElementById('login-password')?.focus();
  });
  document.getElementById('login-password')?.addEventListener('keydown', e => {
    if (e.key === 'Enter') _handleLogin();
  });

  // Sign-up pane
  document.getElementById('signup-submit-btn')?.addEventListener('click', _handleSignUp);
  document.getElementById('signup-email')?.addEventListener('keydown', e => {
    if (e.key === 'Enter') document.getElementById('signup-password')?.focus();
  });
  document.getElementById('signup-password')?.addEventListener('keydown', e => {
    if (e.key === 'Enter') document.getElementById('signup-password-confirm')?.focus();
  });
  document.getElementById('signup-password-confirm')?.addEventListener('keydown', e => {
    if (e.key === 'Enter') _handleSignUp();
  });

  // Verify pane
  document.getElementById('verify-resend-btn')?.addEventListener('click', _handleResendVerification);
  document.getElementById('verify-check-btn')?.addEventListener('click', _handleCheckVerified);

  // Common
  document.getElementById('login-skip-btn')?.addEventListener('click', _hideLoginOverlay);
  document.getElementById('sync-login-btn')?.addEventListener('click', _handleSyncLoginClick);
  document.getElementById('login-consent-cancel')?.addEventListener('click', _hideLoginConsentOverlay);
  document.getElementById('login-consent-agree')?.addEventListener('click', () => {
    _persistLoginConsent();
    _hideLoginConsentOverlay();
    _showAuthMode('login');
    _showLoginOverlay();
  });
  document.getElementById('sync-logout-btn')?.addEventListener('click', async () => {
    await fbSignOut();
  });
  document.getElementById('forgot-password-btn')?.addEventListener('click', _handleForgotPassword);
  document.getElementById('sync-delete-account-btn')?.addEventListener('click', _handleDeleteAccount);
  document.getElementById('delete-account-cancel')?.addEventListener('click', () => _closeDeleteAccountModal(false));
  document.getElementById('delete-account-confirm')?.addEventListener('click', () => {
    if (_deleteAccountSeconds > 0) return;
    _closeDeleteAccountModal(true);
  });
  document.addEventListener('keydown', (e) => _handleFirebaseDialogsEscape(e));
  _bindSyncActionButtons();
  _bindSyncConflictButtons();

  // Re-render dynamic text on language change.
  // Note: error / verify status messages are intentionally NOT re-rendered,
  // because they're produced dynamically and re-rendering would show stale text.
  window.addEventListener('lithium:langchange', () => {
    // Verify-email target span (innerHTML reset by data-i18n-html wipes it)
    if (_pendingVerifyEmail) {
      const el = document.getElementById('verify-email-target');
      if (el) el.textContent = _pendingVerifyEmail;
    }
    // Buttons (only when not in a pending/disabled state)
    const loginBtn = document.getElementById('login-submit-btn');
    if (loginBtn && !loginBtn.disabled) loginBtn.textContent = t('dialog.login.submitLogin');
    const signupBtn = document.getElementById('signup-submit-btn');
    if (signupBtn && !signupBtn.disabled) signupBtn.textContent = t('dialog.login.submitSignup');
    const delBtn = document.getElementById('sync-delete-account-btn');
    if (delBtn && !delBtn.disabled) delBtn.textContent = t('sidebar.sync.deleteAccount');
    // If the delete-account modal is open, refresh its dynamic button label.
    if (_deleteAccountResolve) _renderDeleteAccountConfirmBtn();
    // Re-render sync status text in the new language
    _updateSyncUI();
    _refreshSyncConflictDialogOnLangChange();
  });

  if (!fbIsSignedIn()) {
    // Per UX: do not auto-open the login dialog on a fresh browser. The home
    // page just renders normally; users opt in via the sidebar "登录" button,
    // which goes through the consent gate (Figma 191:447) first.
    // Instead, a passive top-right notice (Figma 285:487) is shown once per
    // browser session as a soft reminder that data is local-only.
    if (typeof window.showSigninNotice === 'function') window.showSigninNotice();
    return;
  }

  if (!fbIsEmailVerified()) {
    // Try a silent server check — user may have verified meanwhile
    await fbRefreshEmailVerifiedStatus().catch((err) => {
      console.warn('[firebase] email verification refresh failed', err);
    });
    _updateSyncUI();
  }

  if (!fbIsEmailVerified()) {
    _updateVerifyEmailDisplay(fbGetEmail());
    _showAuthMode('verify');
    _showLoginOverlay();
    return;
  }

  // D11 / S-L6: a read-only page never syncs. Ruling R-T13g: its startup pull
  // is recorded and runs once the store recovers to writable (Task 9 recovery
  // emits a status event). A pending initialization is not read-only: the
  // startup pull is recorded by _pullAfterSignIn and runs once it completes.
  if (!_storeInitializing() && _storeReadOnly()) {
    _recordPendingPull('startup', false);
    return;
  }

  await _pullAfterSignIn({ trigger: 'startup' });
}
