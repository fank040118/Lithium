// Lithium data store: the sync record lithium_sync (its views, readConsistent, updateSync and the
// handling of an invalid sync record). Split out of store-writers.js.
//
// updateSync writes lithium_sync in one `set` under the data lock and the calling sync task's sync
// grant (required: a TypeError without it); readSyncView and readConsistent read it without a lock, never from a cache.
// Below migration level 3 the view is read from the transit keys (LithiumMigrate.syncViewFromRead).
// Also owns the page's own-sync-write bookkeeping ((inc, seq), as the auth record's) and the last
// sync view this page saw, which the storage events (store-events.js) and refresh() compare
// against. Builds on the write frame of store-writers.js (ctx.writers), reached at call time.
//
// Classic script, mounted as globalThis.LithiumStoreSync. Creates nothing by itself: store.js
// calls create(ctx) once with its shared context (see store.js "context"). Loads before store.js.
(function (root) {
  'use strict';

  // ctx: the store's shared context. Reads ctx.writers (the write frame and its helpers) only at
  // call time.
  function create(ctx) {
    const {
      KEYS, PAGE_ID, getArea, status, deepFreeze, recordProblem, parseQuarantine, cloudRelandMark, adoptCloudRelandMark,
      noteOwnQuarantineWrite,
    } = ctx;

    // ---- the page's view of lithium_sync ----------------------------------------------------------

    // The lithium_sync value last seen (load, own write, event, refresh): the cache the event
    // ordering compares against; and the canonical JSON of the view it showed, which refresh()
    // compares against. `generation` is bumped on every adoption, so an unlocked re-read that
    // started earlier never overwrites a newer one.
    let cachedRaw;
    let viewKey = null;
    let generation = 0;
    // `${inc}:${seq}` of this page's sync writes: their storage events are reported as 'self'. Kept only
    // while the write is ok or may still be; used up by its event.
    const ownKeys = new Set();

    function keyOf(view) {
      return LithiumNormalize.canonicalJson(view);
    }

    // Takes in a read of the sync view keys (or one merged with a write's `set`); true when the view
    // changed.
    function adoptRead(read) {
      generation += 1;
      cachedRaw = read[KEYS.sync];
      const next = keyOf(LithiumMigrate.syncViewFromRead(read));
      const changed = next !== viewKey;
      viewKey = next;
      return changed;
    }

    // The load's read (or its read merged with its initialization write): the first view, no event.
    function adoptLoaded(read) {
      if (read) adoptRead(read);
    }

    // Registers the sync record in `set` (if any) as this page's own, before the `set` is issued
    // (its storage event may arrive first). revoke() when the write is not known to have landed, so
    // a late landing is followed like another page's write.
    function noteOwnWrite(set) {
      const record = set[KEYS.sync];
      if (!record || typeof record !== 'object') return { revoke() {} };
      const key = `${record.inc}:${record.seq}`;
      ownKeys.add(key);
      return { revoke: () => ownKeys.delete(key) };
    }

    // A lithium_sync onChanged event: dropped when unchanged (LithiumRecords.classifySyncEvent),
    // else reported as { type: 'sync', source } ('self' for an own write). The cache follows a later
    // seq of its inc; anything else re-reads the keys (the event is only a hint: the page accepts
    // what the re-read returns; the event above already told the page).
    function onEvent({ oldValue, newValue }) {
      const c = LithiumRecords.classifySyncEvent(oldValue, newValue, { cache: cachedRaw, ownKeys });
      if (c.drop) return [];
      if (c.source === 'self') ownKeys.delete(`${newValue.inc}:${newValue.seq}`);
      if (c.action === 'accept') adoptRead({ [KEYS.sync]: newValue, [KEYS.migration]: { to: LithiumRecords.MIGRATION_LEVEL } });
      else rereadQuietly();
      return [{ type: 'sync', source: c.source }];
    }

    function rereadQuietly() {
      const gen = generation;
      Promise.resolve()
        .then(() => getArea().get([...LithiumMigrate.SYNC_VIEW_KEYS]))
        .then((read) => {
          if (gen === generation) adoptRead(read || {});
        })
        .catch((err) => console.warn('[Lithium] Sync record re-read failed, keeping the cached view:', err));
    }

    // refresh() (store-events.js refreshRecords): `read` holds the sync view keys, read without the
    // lock after `gen` (currentGeneration()). The refresh event when the view changed; a view
    // adopted meanwhile is newer and kept.
    function adoptRefreshed(read, gen) {
      if (gen !== generation) return [];
      return adoptRead(read) ? [{ type: 'sync', source: 'refresh' }] : [];
    }

    function currentGeneration() {
      return generation;
    }

    // ---- updateSync --------------------------------------------------------------------------------

    async function updateSyncLocked(grant, area, mutator, { sessionId, syncGrant, markCloudReland }) {
      const M = LithiumMigrate;
      const R = LithiumRecords;
      const read = (await area.get([KEYS.data, ...M.SYNC_VIEW_KEYS, KEYS.auth, KEYS.quarantine])) || {};
      // Below level 3 the completion has not run on this storage; zero writes.
      if (R.migrationLevel(read) < R.MIGRATION_LEVEL) return ctx.writers.readOnlyResult();
      // A later-schema sync record is never rewritten; zero writes.
      if (R.isUnsupportedSyncRecord(read[KEYS.sync])) return ctx.writers.readOnlyResult();
      const problem = recordProblem(read[KEYS.data]);
      if (problem) return ctx.writers.abortForRecord(problem);
      if (ctx.writers.lockedSessionId(read[KEYS.auth]) !== sessionId) return { status: 'session-changed' }; // the session changed: zero writes
      let next;
      const prevView = M.syncViewFromRead(read);
      try {
        next = mutator(deepFreeze(LithiumNormalize.deepClone(prevView)));
      } catch (err) {
        console.warn('[Lithium] updateSync mutator threw, nothing written:', err);
        return { status: 'aborted', reason: 'mutator-threw' };
      }
      let set;
      try {
        set = M.syncViewWrites(M.withOwnPending(M.mergeSyncView(prevView, next), read[KEYS.auth]), read[KEYS.sync], { pageId: PAGE_ID });
      } catch (err) {
        console.warn('[Lithium] updateSync: invalid sync view, nothing written:', err);
        return { status: 'aborted', reason: 'sync-view-invalid' };
      }
      // The consented cloud quarantine's re-land mark, in the same set.
      const mark = markCloudReland ? cloudRelandMark(read[KEYS.quarantine]) : null;
      if (mark) set[KEYS.quarantine] = mark;
      const written = { ...read, ...set };
      const view = M.syncViewFromRead(written);
      const own = noteOwnWrite(set);
      const ownMark = mark ? noteOwnQuarantineWrite(mark) : { revoke() {} };
      const w = await ctx.writers.writeLocked(ctx.writers.chainGrants(grant, syncGrant), () => area.set(set));
      if (w === 'ok') {
        adoptRead(written);
        if (mark) adoptCloudRelandMark(mark);
        return { status: 'ok', view };
      }
      if (w === 'uncertain') return { status: 'uncertain-sync', view, written, own, mark, ownMark };
      own.revoke();
      ownMark.revoke();
      return ctx.writers.writeStatus(w);
    }

    // Writes lithium_sync in ONE `set` under the data lock: `mutator(prevView) -> nextView`
    // (SyncView, see LithiumMigrate.syncViewFromRead), merged over prevView: a field left out keeps
    // its value, clearing one takes an explicit null. A pending of another session (uid or sessionId
    // other than the locked lithium_auth's) is written as null (LithiumMigrate.withOwnPending); a
    // malformed one is refused (aborted / sync-view-invalid). The record is derived from the
    // one read in the lock (inc / seq, LithiumRecords.nextSyncRecord).
    // Checks in the lock, each with zero writes: the migration level (below 3: read-only), a
    // later-schema sync record (read-only), the record, the session (`sessionId`,
    // required; on a mismatch the mutator is not called). `syncGrant`: the calling sync task's sync lock
    // grant, required (a TypeError without it).
    // `markCloudReland`: when the lithium_quarantine read in the lock is a
    // consented cloud record without cloudRelandAt, the mark is written in the same set (else the
    // sync view alone; no error).
    // Resolves { status: 'ok' | 'session-changed' | 'aborted' | 'read-only' | 'lock-unavailable'
    //   | 'lock-timeout' | 'lock-lost' | 'write-failed' | 'write-unknown', reason?, view? }.
    async function updateSync(mutator, { sessionId, syncGrant = null, markCloudReland = false } = {}) {
      if (typeof mutator !== 'function') throw new TypeError('LithiumStore.updateSync: mutator must be a function');
      ctx.writers.checkSessionId('updateSync', sessionId);
      ctx.writers.checkSyncGrant('updateSync', syncGrant);
      if (!status().canWrite) return ctx.writers.readOnlyResult();
      const out = await ctx.writers.withWriteLock({ syncGrant }, (grant, area) => updateSyncLocked(grant, area, mutator, {
        sessionId, syncGrant, markCloudReland: markCloudReland === true,
      }));
      if (out.status === 'uncertain-sync') {
        // Grant lost after the issue: the view is ok only if a re-read still shows it.
        let now = null;
        try {
          now = (await readSyncView()).view;
        } catch { /* unknown */ }
        const N = LithiumNormalize;
        if (now && N.canonicalJson(now) === N.canonicalJson(out.view)) {
          adoptRead(out.written);
          if (out.mark) adoptCloudRelandMark(out.mark); // as the ok path
          return { status: 'ok', view: out.view };
        }
        out.own.revoke();
        out.ownMark.revoke();
        return { status: 'write-unknown' };
      }
      return ctx.writers.finishWrite(out);
    }

    // ---- unlocked reads ----------------------------------------------------------------------------

    function authOf(raw) {
      const auth = LithiumRecords.usableAuthRecord(raw);
      return {
        authPresent: !!auth && auth.signedOut !== true,
        authSessionId: auth ? auth.sessionId : null,
        uid: auth && auth.signedOut !== true ? auth.uid : null,
      };
    }

    // The sync view, whether auth is present and the sessionId of a usable lithium_auth (null when
    // none), in ONE `get`, no lock, never from a cache. Rejects when the read
    // does. authPresent: a usable lithium_auth of the signed-in shape (a higher schema or an
    // invalid value reads as signed out); the legacy auth keys are never read here.
    async function readSyncView() {
      const read = (await getArea().get([...LithiumMigrate.SYNC_VIEW_KEYS, KEYS.auth])) || {};
      const { authPresent, authSessionId } = authOf(read[KEYS.auth]);
      return { view: LithiumMigrate.syncViewFromRead(read), authPresent, authSessionId };
    }

    // The single source of data for a sync (upload) decision: lithium_data, lithium_sync,
    // lithium_auth and lithium_quarantine in ONE `get` (with the transit keys a store below level 3
    // reads its view from), no lock, never from a cache; it updates no cache and dispatches
    // no event. Rejects when the read does (callers fail closed). Resolves (frozen):
    //   data: the lithium_data record, null when unusable (recordProblem);
    //   writer: the pageId of the page that wrote that record (its last commit, landing or reset),
    //   null when the record is unusable or names none;
    //   sync: the SyncView;
    //   auth: { state: 'signed-in' | 'signed-out', uid, sessionId } (no token);
    //   authPresent, authSessionId: as readSyncView;
    //   quarantined: a lithium_quarantine record without consent;
    //   clean: data.cid === sync.syncedCid, or pristine data;
    //   descends: data.anc holds sync.syncedCid;
    //   baselineValid: signed in as sync.baseUid with a baseline other than Unknown;
    //   sessionOk(sessionId): the lithium_auth read has that sessionId (null: none), the store
    //   writes' session compare-and-swap;
    //   quarantine: the lithium_quarantine record as quarantine.get() shows it (null: none; for
    //   the re-land decision).
    async function readConsistent() {
      const R = LithiumRecords;
      const read = (await getArea().get([KEYS.data, KEYS.auth, KEYS.quarantine, ...LithiumMigrate.SYNC_VIEW_KEYS])) || {};
      const raw = read[KEYS.data];
      const data = recordProblem(raw) === null ? LithiumNormalize.deepClone(raw) : null;
      const sync = LithiumMigrate.syncViewFromRead(read);
      const { authPresent, authSessionId, uid } = authOf(read[KEYS.auth]);
      const quarantine = parseQuarantine(read[KEYS.quarantine]);
      const clean = !!data && (data.pristine === true || (sync.syncedCid !== null && data.cid === sync.syncedCid));
      return deepFreeze({
        data,
        writer: data && typeof data.writer === 'string' ? data.writer : null,
        sync,
        auth: { state: authPresent ? 'signed-in' : 'signed-out', uid, sessionId: authSessionId },
        authPresent,
        authSessionId,
        quarantine,
        quarantined: quarantine !== null && quarantine.consent === null,
        clean,
        descends: !!data && R.descends(data.anc, sync.syncedCid),
        baselineValid: authPresent && sync.baseUid === uid && sync.baseline.kind !== 'unknown',
        sessionOk: (sessionId) => sessionId === authSessionId,
      });
    }

    return Object.freeze({
      updateSync, readSyncView, readConsistent,
      noteOwnWrite, adoptRead, adoptLoaded, adoptRefreshed, currentGeneration, onEvent,
    });
  }

  root.LithiumStoreSync = Object.freeze({ create });
})(globalThis);
