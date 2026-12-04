// Lithium data store: the auth record (spec §4.2 lithium_auth row, §4.3 updateAuth and the auth
// rows of the load matrix, §4.5; D8, D9, D17, D21, D22; stage 3a Task 1, addendum A1-1, A1-5,
// A1-6, A1-8).
//
// Holds the cached auth value (what the last load, event, refresh or own write showed) and
// derives readAuth() from it; owns updateAuth, the only writer of lithium_auth outside the load's
// initialization, and the own-write bookkeeping its storage events are told apart by. The value is
// followed regardless of the data's read-only state (A1-8): a read-only page still follows another
// page's sign-out or account switch.
//
// Never logs a refresh token: only its presence is ever reported.
//
// Classic script, mounted as globalThis.LithiumStoreAuth. Creates nothing by itself: store.js
// calls create(ctx) once with its shared context (see store.js "context"). Loads before store.js.
(function (root) {
  'use strict';

  // ctx: the store's shared context. Reads ctx.writers (withWriteLock, writeLocked, writeStatus)
  // and ctx.sync (noteOwnWrite, adoptRead) only at call time.
  function create(ctx) {
    const { KEYS, state, PAGE_ID, getArea, status, lockState, deepFreeze, isPlainObject } = ctx;

    // The stored (or, while an initialization is pending, planned) lithium_auth value; undefined
    // when none was read yet.
    let cached;
    let view = viewOf(undefined);
    let generation = 0;
    // `${inc}:${seq}` of this page's auth writes (A1-8): their storage events are 'self' (D17).
    const ownKeys = new Set();

    // AuthView = { state: 'signed-in' | 'signed-out', sessionId, uid?, refresh?, email?,
    // emailVerified?, unsupported } (deep-frozen). A higher schema reads as signed out and
    // unsupported (spec §4.3); a missing or invalid value as signed out with sessionId null (A1-5).
    function viewOf(raw) {
      const R = LithiumRecords;
      if (R.isUnsupportedAuthRecord(raw)) return deepFreeze({ state: 'signed-out', sessionId: null, unsupported: true });
      const record = R.usableAuthRecord(raw);
      if (!record) return deepFreeze({ state: 'signed-out', sessionId: null, unsupported: false });
      if (record.signedOut === true) return deepFreeze({ state: 'signed-out', sessionId: record.sessionId, unsupported: false });
      return deepFreeze({
        state: 'signed-in',
        sessionId: record.sessionId,
        uid: record.uid,
        refresh: record.refresh,
        email: record.email,
        emailVerified: record.emailVerified,
        unsupported: false,
      });
    }

    function authEvent(source) {
      return { type: 'auth', source, sessionId: view.sessionId, state: view.state };
    }

    function sameView(a, b) {
      return LithiumNormalize.canonicalJson(a) === LithiumNormalize.canonicalJson(b);
    }

    // Makes `raw` the cached value; the auth event when the view changed (`force`: always).
    function adopt(raw, source, { force = false } = {}) {
      const next = viewOf(raw);
      const changed = !sameView(view, next);
      generation += 1;
      cached = raw;
      view = next;
      pruneOwnKeys(raw);
      return changed || force ? [authEvent(source)] : [];
    }

    // Own keys are never used up by their events,
    // so those of the adopted inc below the adopted seq go (an older write's late event is then
    // classified other-page and re-read, which accepts what is stored).
    function pruneOwnKeys(raw) {
      if (!isPlainObject(raw) || typeof raw.inc !== 'string' || !Number.isSafeInteger(raw.seq)) return;
      for (const key of [...ownKeys]) {
        const cut = key.lastIndexOf(':');
        if (key.slice(0, cut) === raw.inc && Number(key.slice(cut + 1)) < raw.seq) ownKeys.delete(key);
      }
    }

    function readAuth() {
      return view;
    }

    function cachedRecord() {
      return cached;
    }

    // Registers an auth record this page is about to write (before the `set`: its storage event
    // may arrive first). revoke() when the write is not known to have landed, so a late landing
    // is followed like another page's write (A1-8, review I3).
    function noteOwnWrite(record) {
      const key = `${record.inc}:${record.seq}`;
      ownKeys.add(key);
      return { revoke: () => ownKeys.delete(key) };
    }

    // The unlocked re-read of lithium_auth (refresh(), a 'refresh' ordering verdict, D9: the
    // result is accepted). Skipped while an initialization is pending: the page shows the planned
    // record until the initialization settles (A1-4). A value adopted meanwhile is newer and kept.
    async function refreshAuth() {
      if (state.pendingInit !== null) return [];
      const gen = generation;
      const read = (await getArea().get([KEYS.auth])) || {};
      if (state.pendingInit !== null || gen !== generation) return [];
      return adopt(read[KEYS.auth], 'refresh');
    }

    // ---- updateAuth (A1-6) -----------------------------------------------------------------------

    function readOnlyResult() {
      return { status: 'read-only', readOnlyReason: state.readOnlyReason };
    }

    // Who may write (A1-6, user ruling 2026-12-03): sign-in, sign-up, token refresh and
    // emailVerified need a writable store; sign-out is refused only when the lock broker is
    // unavailable, the auth record is unsupported, or the page failed closed while its
    // initialization was still owed (m7). Read-failed, page-failed and unsupported-schema data
    // still sign out.
    function refusal(signedOut) {
      if (view.unsupported) return readOnlyResult();
      if (!signedOut) return status().canWrite ? null : readOnlyResult();
      const broker = lockState();
      if (state.readOnlyReason === 'lock-unavailable' || broker === 'unavailable' || broker === 'terminal') return readOnlyResult();
      if (state.readOnlyReason === 'page-failed' && state.initAbandoned) return readOnlyResult();
      return null;
    }

    // Equal apart from seq and writer: nothing to write ('unchanged').
    function sameContent(a, b) {
      const strip = ({ seq, writer, ...rest }) => rest;
      return sameView(strip(a), strip(b));
    }

    // After an 'uncertain' write (issued and resolved, grant lost meanwhile), decided here rather
    // than by settleUncertain, which has no write-unknown (A1-6, review I3): a re-read showing this
    // write (same inc, seq and sessionId) is ok, one showing something else write-failed, a failed
    // re-read write-unknown.
    async function settleUncertainAuth(area, record) {
      let read;
      try {
        read = (await area.get([KEYS.auth])) || {};
      } catch (err) {
        console.warn('[Lithium] Failed to re-read the auth record after a lost grant:', err);
        return 'write-unknown';
      }
      const now = read[KEYS.auth];
      return isPlainObject(now) && now.inc === record.inc && now.seq === record.seq && now.sessionId === record.sessionId
        ? 'ok' : 'write-failed';
    }

    async function updateAuthLocked(grant, area, next, { signedOut, expectSessionId, newSession }) {
      const R = LithiumRecords;
      const M = LithiumMigrate;
      const W = ctx.writers;
      // The in-lock initialization did not complete (its grant was lost before the write).
      if (state.pendingInit !== null) return { status: 'lock-lost' };
      const refused = refusal(signedOut);
      if (refused) return refused;
      const read = (await area.get([KEYS.auth, KEYS.data, KEYS.migration, ...M.SYNC_VIEW_KEYS])) || {};
      // Below the migration level (final review M1): the load's migration has not run on this
      // storage (a read-failed page, or no load yet). An auth record or sync view written now would
      // make that migration skip the v1 seeds (trusted syncedCid, baseline uid); zero writes.
      if (R.migrationLevel(read) < R.MIGRATION_LEVEL) return readOnlyResult();
      const raw = read[KEYS.auth];
      if (R.isUnsupportedAuthRecord(raw)) return { ...readOnlyResult(), events: adopt(raw, 'refresh') };
      const prev = R.usableAuthRecord(raw);
      const current = prev ? prev.sessionId : null;
      // D8: another page signed in or out since the caller read its session; zero writes.
      if (current !== expectSessionId) return { status: 'session-changed', sessionId: current };
      const record = R.nextAuthRecord(prev, next, { newSession, pageId: PAGE_ID });
      if (prev && sameContent(prev, record)) return { status: 'unchanged', sessionId: current };

      const set = { [KEYS.auth]: record };
      // D22, §4.5: in the same `set`, a sign-out flags the baseline Unknown and clears pending, hold
      // and inflight; a sign-in to another uid (from signed out included) flags the baseline Unknown
      // and clears pending (inflight entries keep their uid and never match another account); a new
      // session of the same uid, not signed out in between, clears pending only and keeps the
      // baseline (a re-login asks again rather than resume an old answer), and writes nothing more
      // when there is none. All keep
      // baseUid and syncedCid. This is the one write of pending outside the sync lock: the new
      // session's CAS turns any later write of an older session's task into session-changed. Frozen
      // (unsupported-schema) data, or a later-schema sync record, writes the auth record only.
      const data = read[KEYS.data];
      const dataFrozen = (R.isValidDataRecord(data) && data.schema > R.SCHEMA) || R.isUnsupportedSyncRecord(read[KEYS.sync]);
      const uidChanged = !signedOut && (!prev || prev.signedOut === true || prev.uid !== record.uid);
      const sessionChanged = record.sessionId !== current;
      const syncView = M.syncViewFromRead(read);
      let nextView = null;
      if (signedOut) nextView = { ...syncView, baseline: { kind: 'unknown' }, pending: null, hold: null, inflight: null };
      else if (uidChanged) nextView = { ...syncView, baseline: { kind: 'unknown' }, pending: null };
      else if (sessionChanged && syncView.pending !== null) nextView = { ...syncView, pending: null };
      if (nextView && !dataFrozen) Object.assign(set, M.syncViewWrites(nextView, read[KEYS.sync], { pageId: PAGE_ID }));

      const own = noteOwnWrite(record);
      const ownSync = ctx.sync.noteOwnWrite(set);
      let w = await W.writeLocked([grant], () => area.set(set), { gated: false });
      if (w === 'uncertain') w = await settleUncertainAuth(area, record);
      if (w !== 'ok') {
        own.revoke();
        ownSync.revoke();
        return W.writeStatus(w);
      }
      if (set[KEYS.sync]) ctx.sync.adoptRead({ ...read, ...set });
      // Its own event (D17), always sent: an unlocked refresh may have adopted the record already.
      const events = adopt(record, 'self', { force: true });
      if (signedOut) {
        // A second write under the same lock, through the same lease check (D28, review m4). A
        // failure is only logged (A1-6 ruling): past the migration level the keys are never read.
        const r = await W.writeLocked([grant], () => area.remove([...M.LEGACY_AUTH_KEYS]), { gated: false });
        if (r !== 'ok') console.warn('[Lithium] Could not remove the legacy auth keys after sign-out:', r);
      }
      return { status: 'ok', sessionId: record.sessionId, events };
    }

    function checkArgs(next, expectSessionId, newSession) {
      if (!isPlainObject(next)) throw new TypeError('LithiumStore.updateAuth: next must be an object');
      if (!(expectSessionId === null || (typeof expectSessionId === 'string' && expectSessionId !== ''))) {
        throw new TypeError('LithiumStore.updateAuth: expectSessionId must be a non-empty string or null');
      }
      // Validates `next` and newSession the way the locked write will build the record.
      LithiumRecords.nextAuthRecord(null, next, { newSession, pageId: PAGE_ID });
    }

    // next: { uid, refresh, email, emailVerified } | { signedOut: true }; emailVerified may be
    // omitted when !newSession (the stored flag is kept, LithiumRecords.nextAuthRecord). Holds the data lock
    // (the shared write frame, ungated: this entry judges its own gate, A1-6), completing a pending
    // initialization first. CAS on the sessionId read in the lock (D8). Resolves { status: 'ok'
    // | 'unchanged' | 'session-changed' | 'read-only' | 'lock-unavailable' | 'lock-timeout'
    // | 'lock-lost' | 'write-failed' | 'write-unknown', sessionId?, readOnlyReason? }: sessionId is
    // the written one for ok, the read one for unchanged and session-changed. lock-lost and
    // lock-timeout are the caller's to redo (COMMIT_REDO_MAX).
    async function updateAuth(next, { expectSessionId, newSession } = {}) {
      checkArgs(next, expectSessionId, newSession);
      // Never alongside a load in flight (Task 1 carry): its migration seeds the trusted
      // syncedCid / baseUid from the stored auth, and the refusal below reads the load's state.
      const loading = ctx.load && ctx.load.inFlight();
      if (loading) await Promise.resolve(loading).catch(() => {});
      const signedOut = next.signedOut === true;
      const refused = refusal(signedOut);
      if (refused) return refused;
      const out = await ctx.writers.withWriteLock({ gated: false },
        (grant, area) => updateAuthLocked(grant, area, next, { signedOut, expectSessionId, newSession }));
      const { events, ...result } = out;
      if (result.status === 'aborted') return { status: 'lock-unavailable' };
      return result;
    }

    return Object.freeze({
      readAuth, cachedRecord, adopt, noteOwnWrite, ownKeys, refreshAuth, updateAuth,
    });
  }

  root.LithiumStoreAuth = Object.freeze({ create });
})(globalThis);
