// Lithium data store: the write frame and the data writers (spec §4.3, §4.4 commit verdict; D2–D4,
// D10, D14, D17; stage 2 Task 8). Split out of store.js (ruling R-T8a / R-T11b, Task 11c).
//
// Every write entry runs the same frame (review I5, review #2 I1, check #4):
//   status().canWrite gate (prefs.set excepted, P-L3) -> acquire the data lock, outermost only,
//   with a fresh holderId (or the sync grant's, lock order sync -> data) -> ensureInitializedLocked
//   under that grant -> one locked read -> lithium_data record check (entries writing data or
//   sync) -> the entry's logic -> one guardedWrite -> release -> the initialization's events,
//   then the entry's own (D17).
// This file holds the frame (withWriteLock, writeLocked and their settling helpers, also used by
// the quarantine API and prefs.set in store.js) and the entries commit, rebuild, replace and
// updateSync, plus readSyncView. Every storage call goes through ctx.getArea() (store.js).
//
// Classic script, mounted as globalThis.LithiumStoreWriters. Creates nothing by itself: store.js
// calls create(ctx) once with its shared context (see store.js "context"). Loads before store.js.
(function (root) {
  'use strict';

  // ctx: the store's shared context. Reads ctx.load (ensureInitializedLocked, reload) and
  // ctx.events (hold, release, noteOwnSyncWrites, refreshRecords) only at call time.
  function create(ctx) {
    const {
      KEYS, state, MAX_CLOUD_BACKUP_KEYS, getArea, getLockClient, isLockError, recordOptions,
      status, emitAll, ownCids, forkedCids, deepFreeze, isPlainObject, adoptRecord, recordProblem,
      parseQuarantine, adoptQuarantineRead, allocBackupKeyLocked,
    } = ctx;

    function readOnlyResult() {
      return { status: 'read-only', readOnlyReason: state.readOnlyReason };
    }

    // Every grant of the write's call chain (rule 1): the sync grant first when one is held.
    function chainGrants(grant, syncGrant) {
      return syncGrant ? [syncGrant, grant] : [grant];
    }

    function abortForRecord(problem) {
      return { status: 'aborted', reason: problem, reloadAfter: true };
    }

    async function acquireForWrite(syncGrant) {
      const holderId = syncGrant ? syncGrant.holderId : LithiumRecords.newId();
      try {
        return { grant: await getLockClient().acquire('data', { holderId }) };
      } catch (err) {
        if (!isLockError(err)) throw err;
        if (err.code === 'lock-timeout') return { status: 'lock-timeout' };
        if (err.code === 'lock-order') return { status: 'aborted', reason: 'lock-order' }; // a programming error (review I5)
        return { status: 'lock-unavailable' }; // 'lock-unavailable', or 'aborted' by a disposed client
      }
    }

    // The frame. `body(grant, area)` resolves an internal result { status, ..., events? }; anything
    // it throws is write-failed. `gated` false (prefs.set): an in-lock initialization ending
    // read-only does not stop the body (review #3 m3). A gated entry whose in-lock initialization
    // did not complete (pendingInit still set: the grant was lost before its write was issued) is
    // lock-lost without running the body, so commit / rebuild redo instead of finding no record
    // (Task 8 review I1). A lost grant is given back only once its writes settled (rule 2) before
    // this resolves, so a caller may redo right away.
    async function withWriteLock({ syncGrant = null, gated = true }, body) {
      const got = await acquireForWrite(syncGrant);
      if (!got.grant) return got;
      const { grant } = got;
      let initEvents = [];
      let out;
      ctx.events.hold();
      try {
        try {
          initEvents = await ctx.load.ensureInitializedLocked(grant);
          if (gated && !status().canWrite) out = readOnlyResult();
          else if (gated && state.pendingInit !== null) out = { status: 'lock-lost' };
          else out = await body(grant, getArea());
        } catch (err) {
          console.error('[Lithium] Store write failed unexpectedly:', err);
          out = { status: 'write-failed' };
        } finally {
          grant.release();
        }
        if (out.status === 'lock-lost') await grant.whenSettled();
        emitAll([...initEvents, ...(out.events || [])]);
      } finally {
        ctx.events.release(); // what arrived meanwhile comes after the frame's own events (D17)
      }
      return out;
    }

    // One guardedWrite over the chain's grants (R-T5a: the only write-validity authority). Resolves
    //  'ok'; 'uncertain' (issued and resolved, but a grant was lost meanwhile: the caller decides,
    //  §4.4); 'lock-lost' (nothing issued); 'read-only' (gated: the store turned read-only, e.g.
    //  failClosed, before the issue); 'write-failed' (the write rejected).
    async function writeLocked(grants, fn, { gated = true } = {}) {
      let issued = false;
      let refused = false;
      try {
        await getLockClient().guardedWrite(grants, () => {
          if (gated && !status().canWrite) {
            refused = true;
            return undefined;
          }
          issued = true;
          return fn();
        });
      } catch (err) {
        if (!issued && isLockError(err, 'lock-lost')) return 'lock-lost';
        console.warn('[Lithium] Store write failed:', err);
        return 'write-failed';
      }
      if (refused) return 'read-only';
      return grants.every((g) => g.isValid()) ? 'ok' : 'uncertain';
    }

    // After an 'uncertain' write (issued and resolved, grant lost meanwhile): does a re-read show
    // what was written? `expected` maps key -> value, undefined meaning removed. Same rule as
    // updateSync; a failed re-read counts as not shown.
    async function shownByReread(area, expected) {
      const N = LithiumNormalize;
      try {
        const read = (await area.get(Object.keys(expected))) || {};
        return Object.entries(expected).every(([key, value]) => (value === undefined
          ? read[key] === undefined
          : N.canonicalJson(read[key]) === N.canonicalJson(value)));
      } catch (err) {
        console.warn('[Lithium] Failed to re-read after a lost grant:', err);
        return false;
      }
    }

    // 'ok', or for 'uncertain' 'ok' only when a re-read shows the write, else 'write-failed' (these
    // entries have no write-unknown status); any other result unchanged.
    async function settleUncertain(w, area, expected) {
      if (w !== 'uncertain') return w;
      return (await shownByReread(area, expected)) ? 'ok' : 'write-failed';
    }

    // Settles once EVERY promise has settled, then rejects with the first rejection. Unlike
    // Promise.all it never reports a multi-op write settled while one op is still in flight, so
    // the lock client keeps the grant until everything landed (rule 2, release after settle).
    async function allLanded(promises) {
      const results = await Promise.allSettled(promises);
      const failed = results.find((r) => r.status === 'rejected');
      if (failed) throw failed.reason;
      return results.map((r) => r.value);
    }

    function writeStatus(w) {
      return w === 'read-only' ? readOnlyResult() : { status: w };
    }

    function dataSelfEvent(record, kind) {
      return { type: 'data', source: 'self', kind, cid: record.cid };
    }

    // A written record becomes the snapshot, unless the store turned read-only meanwhile; then
    // no data event is dispatched either (nothing the page could apply changed).
    function adoptWritten(record, kind) {
      if (state.readOnly) return [];
      adoptRecord(record, record.fields);
      return [dataSelfEvent(record, kind)];
    }

    // Writes `set` holding `record` as lithium_data. `onWritten()` returns extra events once the
    // write is known to have landed under valid grants.
    async function writeRecordLocked(grants, area, set, record, kind, onWritten = () => []) {
      ownCids.add(record.cid);
      const w = await writeLocked(grants, () => area.set(set));
      // The verdict's refresh re-reads the quarantine itself, so onWritten() is not carried there.
      if (w === 'uncertain') return { status: 'uncertain', record, kind };
      if (w !== 'ok') return writeStatus(w);
      return { status: 'ok', cid: record.cid, rev: record.rev, events: [...adoptWritten(record, kind), ...onWritten()] };
    }

    // §4.4 "授权失效后的 commit 判定" (R4-I1, R5-m3, R5-n4): the write was issued and resolved but a
    // grant was lost meanwhile. Let queued storage events run first (one macrotask), refresh, then:
    // own cid in the current anc -> ok; else a fork observed for it -> write-unknown, forked; the
    // cid only pushed out of the ancestor window (same inc, rev >= own rev + anc length) -> ok;
    // otherwise write-unknown.
    async function verdictAfterLostGrant({ record, kind }) {
      await new Promise((resolve) => setTimeout(resolve, 0));
      let current = null;
      let events = [];
      try {
        ({ record: current, events } = await ctx.events.refreshRecords());
      } catch (err) {
        console.warn('[Lithium] Failed to re-read after a lost grant:', err);
      }
      const ids = { cid: record.cid, rev: record.rev };
      let result;
      if (current && current.anc.includes(record.cid)) result = { status: 'ok', ...ids };
      else if (forkedCids.has(record.cid)) result = { status: 'write-unknown', forked: true, ...ids };
      else if (current && current.inc === record.inc && current.rev >= record.rev + current.anc.length) result = { status: 'ok', ...ids };
      else result = { status: 'write-unknown', ...ids };
      // One coherent data event (Task 8 hand-off): the refresh already adopted the current record
      // (an ok verdict needs that re-read); when it is this write, its self event replaces the
      // refresh event, and when a later write is on display, the refresh event stands.
      if (result.status === 'ok' && !state.readOnly && state.record && state.record.cid === record.cid) {
        events = [...events.filter((e) => e.type !== 'data'), dataSelfEvent(record, kind)];
      }
      emitAll(events);
      return result;
    }

    // Internal result -> public result, after the release: reload once a record check aborted.
    async function finishWrite(out) {
      if (out.reloadAfter) ctx.load.reload();
      if (out.status === 'uncertain') return verdictAfterLostGrant(out);
      const { events, reloadAfter, ...result } = out;
      return result;
    }

    // commit / rebuild. `produce(fields, ctx)` returns { fields } or { abort }. A grant lost before
    // the write was issued: redo from the start at the queue tail, with a fresh holderId, at most
    // COMMIT_REDO_MAX times (§4.4).
    async function runCommit(kind, produce, expectRev) {
      for (let attempt = 0; ; attempt += 1) {
        if (!status().canWrite) return readOnlyResult();
        const out = await withWriteLock({}, (grant, area) => commitLocked(grant, area, kind, produce, expectRev));
        if (out.status === 'lock-lost' && attempt < LITHIUM_LOCK_PARAMS.COMMIT_REDO_MAX) continue;
        return finishWrite(out);
      }
    }

    async function commitLocked(grant, area, kind, produce, expectRev) {
      const N = LithiumNormalize;
      const read = (await area.get([KEYS.data, KEYS.transit])) || {};
      const prev = read[KEYS.data];
      const problem = recordProblem(prev);
      if (problem) return abortForRecord(problem);
      if (expectRev !== undefined && prev.rev !== expectRev) return { status: 'stale', cid: prev.cid, rev: prev.rev };
      let produced;
      try {
        produced = produce(N.deepClone(prev.fields), { rev: prev.rev, cid: prev.cid });
      } catch (err) {
        console.warn('[Lithium] Commit mutator threw, nothing written:', err);
        return { status: 'aborted', reason: 'mutator-threw' }; // D14
      }
      if (produced.abort !== undefined) return { status: 'aborted', reason: String(produced.abort) };
      const n = N.normalize(produced.fields, 'local');
      if (n.lossy) return { status: 'quarantined-lossy' }; // overview P12
      if (N.canonicalJson(n.fields) === N.canonicalJson(prev.fields)) return { status: 'unchanged', cid: prev.cid, rev: prev.rev }; // D3
      const { record } = LithiumRecords.nextDataRecord(prev, {
        ...recordOptions(grant), kind, fields: n.fields,
        syncedCid: LithiumMigrate.syncViewFromRead(read).syncedCid,
      });
      return writeRecordLocked([grant], area, { [KEYS.data]: record }, record, kind);
    }

    // mutator(draft, { rev, cid }) edits a deep copy of the fields read under the lock; returning
    // { abort: reason } aborts, throwing is aborted('mutator-threw'). Resolves a CommitResult:
    // { status: 'ok' | 'read-only' | 'lock-unavailable' | 'lock-timeout' | 'lock-lost' | 'aborted'
    //   | 'unchanged' | 'stale' | 'write-failed' | 'write-unknown' | 'quarantined-lossy',
    //   reason?, cid?, rev?, forked?, readOnlyReason? }.
    async function commit(mutator, { kind = 'edit', expectRev } = {}) {
      if (typeof mutator !== 'function') throw new TypeError('LithiumStore.commit: mutator must be a function');
      if (kind !== 'edit') throw new TypeError(`LithiumStore.commit: kind must be 'edit', got ${kind}`);
      return runCommit(kind, (draft, versions) => {
        const verdict = mutator(draft, versions);
        if (isPlainObject(verdict) && verdict.abort !== undefined) return { abort: verdict.abort };
        return { fields: draft };
      }, expectRev);
    }

    // A new ancestor chain over `fields` (D5a): no sync representation is written. Unchanged
    // content writes nothing (D3). `reason` is for the diagnostics log only.
    async function rebuild(fields, { reason } = {}) {
      if (!isPlainObject(fields)) throw new TypeError('LithiumStore.rebuild: fields must be an object');
      console.debug('[Lithium] rebuild:', reason);
      return runCommit('rebuild', () => ({ fields: LithiumNormalize.deepClone(fields) }), undefined);
    }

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

    // D8 (addendum A3-1, D row 13): the caller's sessionId is required, a non-empty string or null
    // (no usable lithium_auth when the caller's session began).
    function checkSessionId(name, sessionId) {
      if (!(sessionId === null || (typeof sessionId === 'string' && sessionId !== ''))) {
        throw new TypeError(`LithiumStore.${name}: sessionId must be a non-empty string or null`);
      }
    }

    // The sessionId of the lithium_auth read in the lock; a missing or unusable value is null.
    function lockedSessionId(raw) {
      const auth = LithiumRecords.usableAuthRecord(raw);
      return auth ? auth.sessionId : null;
    }

    async function replaceLocked(grant, area, fields, { expectedCid, sync, sessionId, syntheticCloud, cloudLossy, syncGrant }) {
      const R = LithiumRecords;
      const M = LithiumMigrate;
      const read = (await area.get([KEYS.data, KEYS.quarantine, ...M.SYNC_VIEW_KEYS, KEYS.auth])) || {};
      const prev = read[KEYS.data];
      const problem = recordProblem(prev);
      if (problem) return abortForRecord(problem);
      if (lockedSessionId(read[KEYS.auth]) !== sessionId) return { status: 'session-changed' }; // D8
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
        set = M.syncViewWrites({ ...next, syncedCid: syntheticCid || record.cid }, read[KEYS.transit]);
      } catch (err) {
        console.warn('[Lithium] replace: the sync view callback failed, nothing written:', err);
        return { status: 'aborted', reason: 'sync-view-invalid' };
      }
      set[KEYS.data] = record;
      ctx.events.noteOwnSyncWrites(set);
      let quarantineRecord = null;
      if (cloudLossy) {
        // Addendum A rows 1–2: backup, quarantine record and landing in ONE set, key made here.
        const { key, ms } = await allocBackupKeyLocked(area);
        set[key] = cloudLossy.raw === undefined ? null : cloudLossy.raw;
        set[KEYS.quarantine] = cloudLossyQuarantine(parseQuarantine(read[KEYS.quarantine]), key, ms, cloudLossy.droppedCount);
        quarantineRecord = parseQuarantine(set[KEYS.quarantine]);
      }
      return writeRecordLocked(chainGrants(grant, syncGrant), area, set, record, 'landing',
        () => (quarantineRecord ? adoptQuarantineRead(quarantineRecord) : []));
    }

    // A landing (D5a, D10): lithium_data (kind 'landing') and the sync view in one `set`, only while
    // the cid read under the lock is `expectedCid` and the sessionId of the lithium_auth read there
    // is `sessionId` (D8, A3-1; required: the session the caller's task began in, or null).
    // `sync(prevView) -> nextView`; the store sets its syncedCid. `quarantine`: { droppedCount, raw }
    // for a cloud lossy landing. `syncGrant`: the caller's sync lock grant (review I7), optional
    // until 3b. Checks in the lock, each with zero writes: record, session, cid.
    // Resolves { status: 'ok' | 'local-changed' | 'session-changed' | 'aborted' | 'read-only'
    //   | 'lock-unavailable' | 'lock-timeout' | 'lock-lost' | 'write-failed' | 'write-unknown', reason?, cid? }.
    async function replace(fields, {
      expectedCid, sync, sessionId, syntheticCloud = false, quarantine: cloudLossy = null, syncGrant = null,
    } = {}) {
      if (!isPlainObject(fields)) throw new TypeError('LithiumStore.replace: fields must be an object');
      if (typeof sync !== 'function') throw new TypeError('LithiumStore.replace: sync must be a function');
      checkSessionId('replace', sessionId);
      if (!status().canWrite) return readOnlyResult();
      const out = await withWriteLock({ syncGrant }, (grant, area) => replaceLocked(grant, area, fields, {
        expectedCid, sync, sessionId, syntheticCloud: syntheticCloud === true, cloudLossy, syncGrant,
      }));
      const result = await finishWrite(out);
      delete result.rev;
      return result;
    }

    async function updateSyncLocked(grant, area, mutator, sessionId, syncGrant) {
      const M = LithiumMigrate;
      const read = (await area.get([KEYS.data, ...M.SYNC_VIEW_KEYS, KEYS.auth])) || {};
      const problem = recordProblem(read[KEYS.data]);
      if (problem) return abortForRecord(problem);
      if (lockedSessionId(read[KEYS.auth]) !== sessionId) return { status: 'session-changed' }; // D8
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
      const w = await writeLocked(chainGrants(grant, syncGrant), () => area.set(set));
      if (w === 'ok') return { status: 'ok', view };
      if (w === 'uncertain') return { status: 'uncertain-sync', view };
      return writeStatus(w);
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
      checkSessionId('updateSync', sessionId);
      if (!status().canWrite) return readOnlyResult();
      const out = await withWriteLock({ syncGrant }, (grant, area) => updateSyncLocked(grant, area, mutator, sessionId, syncGrant));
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
      return finishWrite(out);
    }

    // Addendum B 0.9 ("start blank", R3-1 .. R3-10): checks in the lock, in this order, each
    // with zero writes: the session (the locked lithium_auth signed in as `uid` in the caller's
    // `sessionId`, R4-1, A3-1b), the record, the cid (local-changed), the sync view against
    // `expectedView`, compared as SyncViews (view-changed: another page wrote it meanwhile,
    // R4-5). Then ONE set: the read record whole as a backup (no quarantine reference; no upload
    // reads it), a pristine default record that chains on it (kind 'reset'), the sync view
    // { baseline, baseUid: uid, syncedCid: null } and lithium_quarantine null (what it asked about
    // is discarded; earlier backups stay, Q13).
    async function resetLocked(grant, area, { expectedCid, expectedView, sessionId, uid, baseline, syncGrant }) {
      const R = LithiumRecords;
      const M = LithiumMigrate;
      const N = LithiumNormalize;
      const read = (await area.get([KEYS.data, ...M.SYNC_VIEW_KEYS, KEYS.auth])) || {};
      // R4-1, A3-1b: signed in as `uid` in the caller's session per the locked lithium_auth (the
      // legacy auth keys are never read past the migration).
      const auth = R.usableAuthRecord(read[KEYS.auth]);
      if (!auth || auth.signedOut === true || auth.uid !== uid || auth.sessionId !== sessionId) {
        return { status: 'session-changed' };
      }
      const prev = read[KEYS.data];
      const problem = recordProblem(prev);
      if (problem) return abortForRecord(problem);
      if (prev.cid !== expectedCid) return { status: 'local-changed', cid: prev.cid };
      const prevView = M.syncViewFromRead(read);
      if (N.canonicalJson(prevView) !== N.canonicalJson(expectedView)) return { status: 'view-changed' };
      const { record } = R.nextDataRecord(prev, {
        ...recordOptions(grant), kind: 'reset', fields: N.normalize({}, 'local').fields, syncedCid: prevView.syncedCid,
      });
      const set = M.syncViewWrites({ baseline, baseUid: uid, syncedCid: null }, read[KEYS.transit]);
      const { key } = await allocBackupKeyLocked(area);
      set[key] = prev;
      set[KEYS.data] = record;
      set[KEYS.quarantine] = null;
      const view = M.syncViewFromRead({ ...read, ...set });
      ctx.events.noteOwnSyncWrites(set);
      const out = await writeRecordLocked(chainGrants(grant, syncGrant), area, set, record, 'reset',
        () => adoptQuarantineRead(null));
      return { ...out, view };
    }

    // { expectedCid, expectedView, sessionId, uid, baseline, syncGrant } -> { status: 'ok', view }
    // | { status: 'local-changed', cid } | { status: 'view-changed' | 'session-changed' | 'aborted'
    // | 'read-only' | 'lock-unavailable' | 'lock-timeout' | 'lock-lost' | 'write-failed'
    // | 'write-unknown', reason?, readOnlyReason? }. `baseline`: the empty cloud's Absent or Known
    // baseline. A grant lost after the issue is judged like a commit (verdictAfterLostGrant).
    // `sessionId`: required, as for replace (addendum A3-1b).
    async function resetToDefaults({ expectedCid, expectedView, sessionId, uid, baseline, syncGrant = null } = {}) {
      checkSessionId('resetToDefaults', sessionId);
      if (typeof expectedCid !== 'string' || expectedCid === '') throw new TypeError('LithiumStore.resetToDefaults: expectedCid must be a non-empty string');
      if (!isPlainObject(expectedView)) throw new TypeError('LithiumStore.resetToDefaults: expectedView must be a sync view');
      if (typeof uid !== 'string' || uid === '') throw new TypeError('LithiumStore.resetToDefaults: uid must be a non-empty string');
      if (!isPlainObject(baseline) || (baseline.kind !== 'absent' && baseline.kind !== 'known')) {
        throw new TypeError('LithiumStore.resetToDefaults: baseline must be Absent or Known');
      }
      if (!status().canWrite) return readOnlyResult();
      let view = null;
      const out = await withWriteLock({ syncGrant }, async (grant, area) => {
        const r = await resetLocked(grant, area, { expectedCid, expectedView, sessionId, uid, baseline, syncGrant });
        if (r.view) view = r.view;
        const { view: _ignored, ...rest } = r;
        return rest;
      });
      const result = await finishWrite(out);
      if (result.status === 'ok') return { status: 'ok', view };
      delete result.rev;
      if (result.status !== 'local-changed') delete result.cid;
      return result;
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

    return Object.freeze({
      commit, rebuild, replace, updateSync, resetToDefaults, readSyncView,
      withWriteLock, writeLocked, settleUncertain, allLanded, writeStatus, chainGrants,
    });
  }

  root.LithiumStoreWriters = Object.freeze({ create });
})(globalThis);
