// Lithium data store: the sync view's entries (spec §4.2 sync representation, §4.3; D8, A3-1;
// stage 2 Task 8). Split out of store-writers.js (stage 3b Task 0, a pure relocation).
//
// updateSync writes the sync representation in one `set` under the data lock (and the caller's
// sync grant, when it passes one); readSyncView reads it without a lock. Both build on the write
// frame of store-writers.js (ctx.writers), reached at call time.
//
// Classic script, mounted as globalThis.LithiumStoreSync. Creates nothing by itself: store.js
// calls create(ctx) once with its shared context (see store.js "context"). Loads before store.js.
(function (root) {
  'use strict';

  // ctx: the store's shared context. Reads ctx.writers (the write frame and its helpers) and
  // ctx.events (noteOwnSyncWrites) only at call time.
  function create(ctx) {
    const {
      KEYS, getArea, status, deepFreeze, recordProblem,
    } = ctx;

    async function updateSyncLocked(grant, area, mutator, sessionId, syncGrant) {
      const M = LithiumMigrate;
      const read = (await area.get([KEYS.data, ...M.SYNC_VIEW_KEYS, KEYS.auth])) || {};
      const problem = recordProblem(read[KEYS.data]);
      if (problem) return ctx.writers.abortForRecord(problem);
      if (ctx.writers.lockedSessionId(read[KEYS.auth]) !== sessionId) return { status: 'session-changed' }; // D8
      let next;
      try {
        next = mutator(deepFreeze(LithiumNormalize.deepClone(M.syncViewFromRead(read))));
      } catch (err) {
        console.warn('[Lithium] updateSync mutator threw, nothing written:', err);
        return { status: 'aborted', reason: 'mutator-threw' };
      }
      let set;
      try {
        set = M.syncViewWrites(next, read[KEYS.transit]);
      } catch (err) {
        console.warn('[Lithium] updateSync: invalid sync view, nothing written:', err);
        return { status: 'aborted', reason: 'sync-view-invalid' };
      }
      const view = M.syncViewFromRead({ ...read, ...set });
      ctx.events.noteOwnSyncWrites(set);
      const w = await ctx.writers.writeLocked(ctx.writers.chainGrants(grant, syncGrant), () => area.set(set));
      if (w === 'ok') return { status: 'ok', view };
      if (w === 'uncertain') return { status: 'uncertain-sync', view };
      return ctx.writers.writeStatus(w);
    }

    // Writes the sync representation (stage 2: the two v1 baseline keys, the baseline uid and
    // lithium_sync_transit) in ONE `set` under the data lock: `mutator(prevView) -> nextView`
    // (SyncView, see LithiumMigrate.syncViewFromRead). An Unknown baseline is written as
    // transit.baselineInvalid (spec §17 row 10). 3b moves it to lithium_sync under the sync lock.
    // `sessionId` (required, D8, A3-1): written only while the lithium_auth read in the lock has
    // that sessionId, else session-changed with zero writes (the mutator is not called).
    // Resolves { status: 'ok' | 'session-changed' | 'aborted' | 'read-only' | 'lock-unavailable'
    //   | 'lock-timeout' | 'lock-lost' | 'write-failed' | 'write-unknown', reason?, view? }.
    async function updateSync(mutator, { sessionId, syncGrant = null } = {}) {
      if (typeof mutator !== 'function') throw new TypeError('LithiumStore.updateSync: mutator must be a function');
      ctx.writers.checkSessionId('updateSync', sessionId);
      if (!status().canWrite) return ctx.writers.readOnlyResult();
      const out = await ctx.writers.withWriteLock({ syncGrant }, (grant, area) => updateSyncLocked(grant, area, mutator, sessionId, syncGrant));
      if (out.status === 'uncertain-sync') {
        // Grant lost after the issue: the view is ok only if a re-read still shows it.
        let now = null;
        try {
          now = (await readSyncView()).view;
        } catch { /* unknown */ }
        const N = LithiumNormalize;
        return now && N.canonicalJson(now) === N.canonicalJson(out.view)
          ? { status: 'ok', view: out.view }
          : { status: 'write-unknown' };
      }
      return ctx.writers.finishWrite(out);
    }

    // The sync representation, whether auth is present and the sessionId of a usable lithium_auth
    // (null when none), in ONE `get`, no lock, never from a cache (review I6, A1-7). Rejects when
    // the read does. authPresent: a usable lithium_auth of the signed-in shape (a higher schema or
    // an invalid value reads as signed out, A1-5); the legacy auth keys are never read here.
    async function readSyncView() {
      const read = (await getArea().get([...LithiumMigrate.SYNC_VIEW_KEYS, KEYS.auth])) || {};
      const auth = LithiumRecords.usableAuthRecord(read[KEYS.auth]);
      return {
        view: LithiumMigrate.syncViewFromRead(read),
        authPresent: !!auth && auth.signedOut !== true,
        authSessionId: auth ? auth.sessionId : null,
      };
    }

    return Object.freeze({ updateSync, readSyncView });
  }

  root.LithiumStoreSync = Object.freeze({ create });
})(globalThis);
