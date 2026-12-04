// Lithium data store: the writes that put lithium_data and the sync view into ONE `set` (spec §4.3
// landing and reset rows; D5a, D8, D10; stage 2 Task 8, stage 3a Task 0). Split out of
// store-writers.js; also owns the re-land mark of a consented cloud quarantine (markCloudReland)
// and settling this page's own sync writes.
//
// replace lands a cloud (or synthetic) record; resetToDefaults starts blank. Both check the
// session, the record and the cid in the lock, each with zero writes, and build on the write frame
// of store-writers.js (ctx.writers), reached at call time.
//
// Classic script, mounted as globalThis.LithiumStoreCloudWrites. Creates nothing by itself: store.js
// calls create(ctx) once with its shared context (see store.js "context"). Loads before store.js.
(function (root) {
  'use strict';

  // ctx: the store's shared context. Reads ctx.writers (the write frame and its helpers) and
  // ctx.sync (noteOwnWrite, adoptRead) only at call time.
  function create(ctx) {
    const {
      KEYS, PAGE_ID, MAX_CLOUD_BACKUP_KEYS, recordOptions, status, deepFreeze, isPlainObject, recordProblem,
      parseQuarantine, adoptQuarantineRead, allocBackupKeyLocked, cloudRelandMark, adoptCloudRelandMark,
      noteOwnQuarantineWrite,
    } = ctx;

    // A cloud lossy landing's quarantine record (spec §17 rows 24, 31): over a pending record
    // (consent null) only the new cloud backup reference is appended, the last 3 kept; otherwise
    // a new cloud-origin record.
    function cloudLossyQuarantine(existing, backupKey, at, droppedCount) {
      if (existing && existing.consent === null) {
        return {
          origin: existing.origin, droppedCount: existing.droppedCount, backupKey: existing.backupKey, consent: null,
          at: existing.at, cloudBackupKeys: [...existing.cloudBackupKeys, backupKey].slice(-MAX_CLOUD_BACKUP_KEYS),
        };
      }
      return {
        origin: 'cloud', droppedCount: Number.isFinite(droppedCount) ? droppedCount : 0, backupKey, consent: null, at,
        cloudBackupKeys: [],
      };
    }

    async function replaceLocked(grant, area, fields, {
      expectedCid, sync, sessionId, syntheticCloud, cloudLossy, syncGrant, markCloudReland,
    }) {
      const R = LithiumRecords;
      const M = LithiumMigrate;
      const read = (await area.get([KEYS.data, KEYS.quarantine, ...M.SYNC_VIEW_KEYS, KEYS.auth])) || {};
      // Addendum A0-2 (m6): below level 3 the completion has not run on this storage; zero writes.
      if (R.migrationLevel(read) < R.MIGRATION_LEVEL) return ctx.writers.readOnlyResult();
      if (R.isUnsupportedSyncRecord(read[KEYS.sync])) return ctx.writers.readOnlyResult(); // review 1 I1
      const prev = read[KEYS.data];
      const problem = recordProblem(prev);
      if (problem) return ctx.writers.abortForRecord(problem);
      if (ctx.writers.lockedSessionId(read[KEYS.auth]) !== sessionId) return { status: 'session-changed' }; // D8
      if (prev.cid !== expectedCid) return { status: 'local-changed', cid: prev.cid }; // D10
      const prevView = M.syncViewFromRead(read);
      const { record, syntheticCid } = R.nextDataRecord(prev, {
        ...recordOptions(grant), kind: 'landing', fields: LithiumNormalize.normalize(fields, 'local').fields,
        syncedCid: prevView.syncedCid, syntheticCloud,
      });
      let set;
      try {
        const next = sync(deepFreeze(LithiumNormalize.deepClone(prevView)));
        // §4.6 落地行: syncedCid is the new cid, or the synthetic one (a dirty descendant).
        // Merged over the read view: a field left out keeps its value (review 1 m3).
        // A result that is not a plain object comes back as is, for syncViewWrites to refuse.
        const merged = M.mergeSyncView(prevView, next);
        const view = merged === next ? next : { ...merged, syncedCid: syntheticCid || record.cid };
        set = M.syncViewWrites(view, read[KEYS.sync], { pageId: PAGE_ID });
      } catch (err) {
        console.warn('[Lithium] replace: the sync view callback failed, nothing written:', err);
        return { status: 'aborted', reason: 'sync-view-invalid' };
      }
      set[KEYS.data] = record;
      const ownSync = ctx.sync.noteOwnWrite(set);
      let quarantineRecord = null;
      let mark = null;
      if (cloudLossy) {
        // Addendum A rows 1–2: backup, quarantine record and landing in ONE set, key made here.
        const { key, ms } = await allocBackupKeyLocked(area);
        set[key] = cloudLossy.raw === undefined ? null : cloudLossy.raw;
        set[KEYS.quarantine] = cloudLossyQuarantine(parseQuarantine(read[KEYS.quarantine]), key, ms, cloudLossy.droppedCount);
        quarantineRecord = parseQuarantine(set[KEYS.quarantine]);
      } else if (markCloudReland) {
        // Stage 3b A2-5 (S4): the re-landing of consented cloud content marks its record.
        mark = cloudRelandMark(read[KEYS.quarantine]);
        if (mark) set[KEYS.quarantine] = mark;
      }
      const ownMark = mark ? noteOwnQuarantineWrite(mark) : { revoke() {} };
      const out = await ctx.writers.writeRecordLocked(ctx.writers.chainGrants(grant, syncGrant), area, set, record, 'landing',
        () => {
          if (mark) adoptCloudRelandMark(mark);
          return quarantineRecord ? adoptQuarantineRead(quarantineRecord) : [];
        });
      return settleOwnSync(out, ownSync, { ...read, ...set }, { mark, ownMark });
    }

    // After a write holding lithium_sync (A1-5): an ok write is the page's view now; a failed one
    // is not this page's; an uncertain one is settled by the caller after the verdict
    // (settleOwnSyncVerdict).
    // `mark` / `ownMark`: a re-land mark written in the same set and its own-write registration
    // (A2-5), settled alike.
    function settleOwnSync(out, ownSync, written, { mark = null, ownMark = { revoke() {} } } = {}) {
      if (out.status === 'ok') ctx.sync.adoptRead(written);
      else if (out.status === 'uncertain') return { ...out, ownSync, written, mark, ownMark };
      else {
        ownSync.revoke();
        ownMark.revoke();
      }
      return out;
    }

    function settleOwnSyncVerdict(out, result) {
      if (out.status !== 'uncertain') return;
      if (result.status === 'ok') {
        ctx.sync.adoptRead(out.written);
        if (out.mark) adoptCloudRelandMark(out.mark);
      } else {
        out.ownSync.revoke();
        out.ownMark.revoke();
      }
    }

    // A landing (D5a, D10): lithium_data (kind 'landing') and the sync view in one `set`, only while
    // the cid read under the lock is `expectedCid` and the sessionId of the lithium_auth read there
    // is `sessionId` (D8, A3-1; required: the session the caller's task began in, or null).
    // `sync(prevView) -> nextView`; the store sets its syncedCid. `quarantine`: { droppedCount, raw }
    // for a cloud lossy landing. `syncGrant`: the caller's sync lock grant (review I7), required
    // (stage 3b A2-4: a TypeError without it).
    // `markCloudReland` (stage 3b A2-5, S4): as updateSync's, not with `quarantine`.
    // Checks in the lock, each with zero writes: record, session, cid.
    // Resolves { status: 'ok' | 'local-changed' | 'session-changed' | 'aborted' | 'read-only'
    //   | 'lock-unavailable' | 'lock-timeout' | 'lock-lost' | 'write-failed' | 'write-unknown', reason?, cid? }.
    async function replace(fields, {
      expectedCid, sync, sessionId, syntheticCloud = false, quarantine: cloudLossy = null, syncGrant = null,
      markCloudReland = false,
    } = {}) {
      if (!isPlainObject(fields)) throw new TypeError('LithiumStore.replace: fields must be an object');
      if (typeof sync !== 'function') throw new TypeError('LithiumStore.replace: sync must be a function');
      ctx.writers.checkSessionId('replace', sessionId);
      ctx.writers.checkSyncGrant('replace', syncGrant);
      if (!status().canWrite) return ctx.writers.readOnlyResult();
      const out = await ctx.writers.withWriteLock({ syncGrant }, (grant, area) => replaceLocked(grant, area, fields, {
        expectedCid, sync, sessionId, syntheticCloud: syntheticCloud === true, cloudLossy, syncGrant,
        markCloudReland: markCloudReland === true,
      }));
      const result = await ctx.writers.finishWrite(out);
      settleOwnSyncVerdict(out, result);
      delete result.rev;
      return result;
    }

    // Addendum B 0.9 ("start blank", R3-1 .. R3-10): checks in the lock, in this order, each
    // with zero writes: the session (the locked lithium_auth signed in as `uid` in the caller's
    // `sessionId`, R4-1, A3-1b), the record, the cid (local-changed), the sync view against
    // `expectedView`, compared as SyncViews (view-changed: another page wrote it meanwhile,
    // R4-5). Then ONE set: the read record whole as a backup (no quarantine reference; no upload
    // reads it), a pristine default record that chains on it (kind 'reset'), the sync view
    // { baseline, baseUid: uid, syncedCid: null } and lithium_quarantine null (what it asked about
    // is discarded; earlier backups stay, Q13).
    // The order session -> record -> cid -> view differs on purpose from replace (record -> session
    // -> cid) and updateSync (record -> session; it has no cid check): addendum B 0.9 puts the
    // session check first. When both the record and the session changed, this reports
    // session-changed rather than aborted; both write nothing. All three refuse below migration
    // level 3 (read-only) before any of these checks (3b A0-2).
    async function resetLocked(grant, area, { expectedCid, expectedView, sessionId, uid, baseline, syncGrant }) {
      const R = LithiumRecords;
      const M = LithiumMigrate;
      const N = LithiumNormalize;
      const read = (await area.get([KEYS.data, ...M.SYNC_VIEW_KEYS, KEYS.auth])) || {};
      if (R.migrationLevel(read) < R.MIGRATION_LEVEL) return ctx.writers.readOnlyResult(); // 3b A0-2
      if (R.isUnsupportedSyncRecord(read[KEYS.sync])) return ctx.writers.readOnlyResult(); // review 1 I1
      // R4-1, A3-1b: signed in as `uid` in the caller's session per the locked lithium_auth (the
      // legacy auth keys are never read past the migration).
      const auth = R.usableAuthRecord(read[KEYS.auth]);
      if (!auth || auth.signedOut === true || auth.uid !== uid || auth.sessionId !== sessionId) {
        return { status: 'session-changed' };
      }
      const prev = read[KEYS.data];
      const problem = recordProblem(prev);
      if (problem) return ctx.writers.abortForRecord(problem);
      if (prev.cid !== expectedCid) return { status: 'local-changed', cid: prev.cid };
      const prevView = M.syncViewFromRead(read);
      if (N.canonicalJson(prevView) !== N.canonicalJson(expectedView)) return { status: 'view-changed' };
      const { record } = R.nextDataRecord(prev, {
        ...recordOptions(grant), kind: 'reset', fields: N.normalize({}, 'local').fields, syncedCid: prevView.syncedCid,
      });
      // A3-2b: a full view; pending, hold and inflight are cleared explicitly (review 1 m3).
      const set = M.syncViewWrites({
        baseline, baseUid: uid, syncedCid: null, pending: null, hold: null, inflight: null,
      }, read[KEYS.sync], { pageId: PAGE_ID });
      const { key } = await allocBackupKeyLocked(area);
      set[key] = prev;
      set[KEYS.data] = record;
      set[KEYS.quarantine] = null;
      const view = M.syncViewFromRead({ ...read, ...set });
      const ownSync = ctx.sync.noteOwnWrite(set);
      const out = await ctx.writers.writeRecordLocked(ctx.writers.chainGrants(grant, syncGrant), area, set, record, 'reset',
        () => adoptQuarantineRead(null));
      return { ...settleOwnSync(out, ownSync, { ...read, ...set }), view };
    }

    // { expectedCid, expectedView, sessionId, uid, baseline, syncGrant } -> { status: 'ok', view }
    // | { status: 'local-changed', cid } | { status: 'view-changed' | 'session-changed' | 'aborted'
    // | 'read-only' | 'lock-unavailable' | 'lock-timeout' | 'lock-lost' | 'write-failed'
    // | 'write-unknown', reason?, readOnlyReason? }. `baseline`: the empty cloud's Absent or Known
    // baseline. A grant lost after the issue is judged like a commit (verdictAfterLostGrant).
    // `sessionId`: required, as for replace (addendum A3-1b); so is `syncGrant` (stage 3b A2-4).
    async function resetToDefaults({ expectedCid, expectedView, sessionId, uid, baseline, syncGrant = null } = {}) {
      ctx.writers.checkSessionId('resetToDefaults', sessionId);
      ctx.writers.checkSyncGrant('resetToDefaults', syncGrant);
      if (typeof expectedCid !== 'string' || expectedCid === '') throw new TypeError('LithiumStore.resetToDefaults: expectedCid must be a non-empty string');
      if (!isPlainObject(expectedView)) throw new TypeError('LithiumStore.resetToDefaults: expectedView must be a sync view');
      if (typeof uid !== 'string' || uid === '') throw new TypeError('LithiumStore.resetToDefaults: uid must be a non-empty string');
      if (!isPlainObject(baseline) || (baseline.kind !== 'absent' && baseline.kind !== 'known')) {
        throw new TypeError('LithiumStore.resetToDefaults: baseline must be Absent or Known');
      }
      if (!status().canWrite) return ctx.writers.readOnlyResult();
      let view = null;
      const out = await ctx.writers.withWriteLock({ syncGrant }, async (grant, area) => {
        const r = await resetLocked(grant, area, { expectedCid, expectedView, sessionId, uid, baseline, syncGrant });
        if (r.view) view = r.view;
        const { view: _ignored, ...rest } = r;
        return rest;
      });
      const result = await ctx.writers.finishWrite(out);
      settleOwnSyncVerdict(out, result);
      if (result.status === 'ok') return { status: 'ok', view };
      delete result.rev;
      if (result.status !== 'local-changed') delete result.cid;
      return result;
    }

    return Object.freeze({ replace, resetToDefaults });
  }

  root.LithiumStoreCloudWrites = Object.freeze({ create });
})(globalThis);
