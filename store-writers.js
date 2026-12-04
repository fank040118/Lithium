// Lithium data store: the write frame and the record writers (spec §4.3, §4.4 commit verdict; D2–D4,
// D10, D14, D17; stage 2 Task 8). Split out of store.js (ruling R-T8a / R-T11b, Task 11c).
//
// Every write entry runs the same frame (review I5, review #2 I1, check #4):
//   status().canWrite gate (prefs.set excepted, P-L3) -> acquire the data lock, outermost only,
//   with a fresh holderId (or the sync grant's, lock order sync -> data) -> ensureInitializedLocked
//   under that grant -> one locked read -> lithium_data record check (entries writing data or
//   sync) -> the entry's logic -> one guardedWrite -> release -> the initialization's events,
//   then the entry's own (D17).
// This file holds the frame (withWriteLock, writeLocked and their settling helpers, also used by
// the quarantine API and prefs.set in store.js and by the other writers below) and the entries
// commit and rebuild. The sync view's entries live in store-sync.js (ctx.sync), the landings and
// the reset, which write the data and the sync view in one set, in store-cloud-writes.js
// (ctx.cloudWrites); both build on the frame exported here. Every storage call goes through
// ctx.getArea() (store.js).
//
// Classic script, mounted as globalThis.LithiumStoreWriters. Creates nothing by itself: store.js
// calls create(ctx) once with its shared context (see store.js "context"). Loads before store.js.
(function (root) {
  'use strict';

  // ctx: the store's shared context. Reads ctx.load (ensureInitializedLocked, reload) and
  // ctx.events (hold, release, refreshRecords) only at call time.
  function create(ctx) {
    const {
      KEYS, state, getArea, getLockClient, isLockError, recordOptions,
      status, emitAll, ownCids, forkedCids, isPlainObject, adoptRecord, recordProblem,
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
      const read = (await area.get([KEYS.data, ...LithiumMigrate.SYNC_VIEW_KEYS])) || {};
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

    // D8 (addendum A3-1, D row 13): the caller's sessionId is required, a non-empty string or null
    // (no usable lithium_auth when the caller's session began).
    function checkSessionId(name, sessionId) {
      if (!(sessionId === null || (typeof sessionId === 'string' && sessionId !== ''))) {
        throw new TypeError(`LithiumStore.${name}: sessionId must be a non-empty string or null`);
      }
    }

    // Stage 3b A2-4 (D15, D16): a sync view write is made inside a sync task, holding its sync lock
    // grant; one without it is a programming error, not an outcome (no write, no lock request).
    function checkSyncGrant(name, syncGrant) {
      if (!syncGrant || typeof syncGrant !== 'object') {
        throw new TypeError(`LithiumStore.${name}: syncGrant (the sync task's sync lock grant) is required`);
      }
    }

    // The sessionId of the lithium_auth read in the lock; a missing or unusable value is null.
    function lockedSessionId(raw) {
      const auth = LithiumRecords.usableAuthRecord(raw);
      return auth ? auth.sessionId : null;
    }

    return Object.freeze({
      commit, rebuild,
      withWriteLock, writeLocked, settleUncertain, allLanded, writeStatus, chainGrants,
      readOnlyResult, abortForRecord, finishWrite, writeRecordLocked, checkSessionId, checkSyncGrant, lockedSessionId,
    });
  }

  root.LithiumStoreWriters = Object.freeze({ create });
})(globalThis);
