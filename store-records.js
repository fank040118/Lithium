// Lithium data-record layer (pure: no storage, no DOM, no locks).
//
// Single authority for:
//  - the storage keys of the record store and the data-record shape;
//  - how the next data record is derived from the one read under the lock: inc / rev / base
//    continue the read value (same inc, rev + 1, base = its cid), the ancestor window, a new anc
//    for rebuild and migration, the synthetic cloud cid for landing and migration;
//  - the classification of a lithium_data onChanged event (drop, fork detection, ordering);
//  - the auth record (lithium_auth): its two shells, how the next one is derived (inc / seq
//    continue the read value, sessionId changes on sign-in, sign-up and sign-out) and the ordering
//    of its onChanged events;
//  - the sync record (lithium_sync): its shell, how the next one is
//    derived from a sync view (inc / seq as the auth record) and the ordering of its events.
// Callers (store-migrate.js, store.js and its parts) normalize the fields and own every storage
// access.
//
// Classic script, mounted as globalThis.LithiumRecords. Loads after lock-params.js; only reads
// it through the params callers pass in.
(function (root) {
  'use strict';

  const SCHEMA = 1;
  // The migration level written to lithium_migration.to: a separate number from SCHEMA (the shape
  // version of lithium_data): the level counts completed migration steps, the schema changes only
  // when the record shape does.
  // 2 = the auth record exists; 3 = lithium_sync is written, or not needed (a fresh store).
  const MIGRATION_LEVEL = 3;
  // The lithium_auth schema this code reads and writes; a higher one is 'unsupported'.
  const AUTH_SCHEMA = 1;
  // The lithium_sync schema this code reads and writes; a later or non-integer one is unsupported,
  // any other value an invalid sync record.
  const SYNC_SCHEMA = 1;
  // The most entries lithium_sync.inflight holds.
  const INFLIGHT_MAX = 3;
  const KEYS = Object.freeze({
    data: 'lithium_data',
    sync: 'lithium_sync',
    auth: 'lithium_auth',
    transit: 'lithium_sync_transit',
    quarantine: 'lithium_quarantine',
    migration: 'lithium_migration',
    backupPrefix: 'lithium_backup_',
  });
  // 'reset' ("start blank" on a switch to an empty cloud): default fields as a
  // pristine record that chains on the one read under the lock (no fork for other pages).
  const KINDS = Object.freeze(['edit', 'rebuild', 'landing', 'migration', 'fresh', 'reset']);

  function newId() {
    const c = root.crypto;
    if (c && typeof c.randomUUID === 'function') return c.randomUUID();
    return Date.now().toString(36) + Math.random().toString(36).slice(2) + Math.random().toString(36).slice(2);
  }

  function isObject(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
  }

  function isNonEmptyString(value) {
    return typeof value === 'string' && value !== '';
  }

  function isNonNegativeInteger(value) {
    return Number.isSafeInteger(value) && value >= 0;
  }

  // Shell check only: field contents are LithiumNormalize's business, schema > SCHEMA is the
  // caller's 'unsupported-schema' check.
  function isValidDataRecord(raw) {
    if (!isObject(raw)) return false;
    if (!(Number.isSafeInteger(raw.schema) && raw.schema > 0)) return false;
    if (!isNonEmptyString(raw.inc)) return false;
    if (!isNonNegativeInteger(raw.rev)) return false;
    if (!isNonEmptyString(raw.cid)) return false;
    if (!(typeof raw.base === 'string' || raw.base === null)) return false;
    if (!Array.isArray(raw.anc) || raw.anc[0] !== raw.cid) return false;
    if (!raw.anc.every(c => typeof c === 'string')) return false;
    return isObject(raw.fields);
  }

  // An old value is "valid" for chaining and fork detection iff it has a
  // string cid; every write based on it takes base = that cid.
  function hasValidCid(raw) {
    return isObject(raw) && typeof raw.cid === 'string';
  }

  // Ancestor window: keep from the new cid back to syncedCid (inclusive) plus K more; without syncedCid
  // in the window keep K + 1; never more than MAX. A syncedCid pushed out reads as not-descended.
  function nextAnc(prevAnc, newCid, syncedCid, window) {
    const K = window && window.K;
    const MAX = window && window.MAX;
    if (!isNonNegativeInteger(K)) throw new RangeError(`ancestor window K must be a non-negative integer, got ${K}`);
    if (!(Number.isSafeInteger(MAX) && MAX > 0)) throw new RangeError(`ancestor window MAX must be a positive integer, got ${MAX}`);
    const all = [newCid, ...(Array.isArray(prevAnc) ? prevAnc : [])];
    const i = syncedCid == null ? -1 : all.indexOf(syncedCid);
    const keep = i >= 0 ? i + K + 1 : K + 1;
    return all.slice(0, Math.min(keep, MAX));
  }

  function descends(anc, syncedCid) {
    return isNonEmptyString(syncedCid) && Array.isArray(anc) && anc.includes(syncedCid);
  }

  function checkKindOptions(kind, { fields, syntheticCloud, pristine, rev, editTs }) {
    if (!KINDS.includes(kind)) throw new TypeError(`unknown data record kind: ${kind}`);
    if (!isObject(fields)) throw new TypeError('data record fields must be an object');
    if (syntheticCloud && kind !== 'landing' && kind !== 'migration') {
      throw new TypeError(`syntheticCloud only applies to landing and migration, not ${kind}`);
    }
    if (kind === 'migration') {
      if (typeof pristine !== 'boolean') throw new TypeError('migration must pass pristine explicitly');
      if (rev !== undefined && !isNonNegativeInteger(rev)) throw new RangeError(`migration rev must be a non-negative integer, got ${rev}`);
      if (editTs !== undefined && !(Number.isFinite(editTs) && editTs >= 0)) {
        throw new RangeError(`migration editTs must be a finite non-negative number, got ${editTs}`);
      }
      return;
    }
    if (pristine !== undefined) throw new TypeError(`pristine is fixed for ${kind}`);
    if (rev !== undefined || editTs !== undefined) throw new TypeError(`rev / editTs overrides only apply to migration, not ${kind}`);
  }

  const FIXED_PRISTINE = Object.freeze({ fresh: true, reset: true, edit: false, landing: false, rebuild: false });

  // Derives the record to write from `prev`, the value read under the data lock (base is
  // the cid read in the lock, rev is the read rev + 1). Returns the record and, when
  // syntheticCloud, the synthetic cid the caller stores as syncedCid.
  //   kind 'migration': `pristine` is required. `rev` / `editTs` carry the legacy
  //   _fb_edit_rev + 1 / _fb_local_edit_ts; `rev` is only accepted when prev has no valid cid,
  //   since otherwise it is fixed at prev.rev + 1.
  function nextDataRecord(prev, options) {
    const {
      fields, kind, pageId, grant, syncedCid = null, params, wallNow,
      syntheticCloud = false, pristine, rev: revOverride, editTs: editTsOverride,
    } = options;
    checkKindOptions(kind, { fields, syntheticCloud, pristine, rev: revOverride, editTs: editTsOverride });

    const chained = hasValidCid(prev);
    if (chained && revOverride !== undefined) {
      throw new RangeError('rev override is not allowed over a record with a valid cid (rev = read rev + 1)');
    }
    const prevRev = chained && isNonNegativeInteger(prev.rev) ? prev.rev : null;
    const cid = newId();
    const syntheticCid = syntheticCloud ? newId() : null;

    let anc;
    if (syntheticCid) anc = [cid, syntheticCid];
    else if (kind === 'rebuild' || kind === 'migration') anc = [cid];
    else anc = nextAnc(chained ? prev.anc : [], cid, syncedCid, { K: params && params.ANC_K, MAX: params && params.ANC_MAX });

    let editTs;
    if (kind === 'edit' || kind === 'reset') editTs = wallNow();
    else if (editTsOverride !== undefined) editTs = editTsOverride;
    else editTs = prev && Number.isFinite(prev.editTs) ? prev.editTs : 0;

    const record = {
      schema: SCHEMA,
      inc: chained && isNonEmptyString(prev.inc) ? prev.inc : newId(),
      rev: revOverride !== undefined ? revOverride : (prevRev === null ? 1 : prevRev + 1),
      cid,
      base: chained ? prev.cid : null,
      anc,
      pristine: kind === 'migration' ? pristine : FIXED_PRISTINE[kind],
      editTs,
      writer: pageId,
      grant: { instanceId: grant.instanceId, grantId: grant.grantId },
      fields,
    };
    return { record, syntheticCid };
  }

  // Classification of a lithium_data onChanged event, in this order:
  //  1. same value (Firefox fires for unchanged writes) -> drop, before anything else;
  //  2. fork: the overwritten value had a cid and the new write neither repeats nor chains on it
  //     (this is how a late write over another page's value is detected; inc is not compared).
  //     Detection does not stop step 3;
  //  3. ordering against the cache.
  // `drop` marks step 1 only; `action` is what to do with the cache. A removed or malformed new
  // value is never a fork and is resolved by refresh. Own cids report source 'self'.
  function classifyDataEvent(oldValue, newValue, { cache, knownCids, ownCids }) {
    const newCid = isObject(newValue) ? newValue.cid : undefined;
    const source = newCid !== undefined && ownCids.has(newCid) ? 'self' : 'other-page';
    const oldCid = isObject(oldValue) ? oldValue.cid : undefined;
    if (oldCid === newCid) return { drop: true, fork: false, action: 'drop', source };
    if (!isValidDataRecord(newValue)) return { drop: false, fork: false, action: 'refresh', source };

    const fork = hasValidCid(oldValue) && newValue.base !== oldValue.cid;
    return { drop: false, fork, action: order(newValue, cache, knownCids), source };
  }

  function order(next, cache, knownCids) {
    if (!cache || next.inc !== cache.inc) return 'refresh';
    if (next.rev > cache.rev) return 'accept';
    if (next.rev === cache.rev) return next.cid === cache.cid ? 'drop' : 'refresh';
    return knownCids.has(next.cid) ? 'drop' : 'refresh';
  }

  // A record's schema this build cannot have written and must not overwrite: a later integer, or
  // a value that is not an integer at all (e.g. 1.5 or "2"). A missing or null schema is not a
  // version, only a broken shell: that record is invalid and recoverable, not unsupported.
  function isUnsupportedSchema(schema, current) {
    if (schema === undefined || schema === null) return false;
    return !Number.isSafeInteger(schema) || schema > current;
  }

  // ---- the auth record (lithium_auth) ---------------------------------------------

  // A stored value whose schema this code does not know (read as signed out, never
  // written). Checked before the shell, whose shape a newer schema may have changed.
  function isUnsupportedAuthRecord(raw) {
    return isObject(raw) && isUnsupportedSchema(raw.schema, AUTH_SCHEMA);
  }

  // Shell check of the two shapes: signed in { schema, inc, seq, sessionId, uid, refresh, email,
  // emailVerified, writer } and signed out { schema, inc, seq, sessionId, signedOut: true }. A
  // supported schema is the caller's check (isUnsupportedAuthRecord). `writer` is diagnostics only.
  function isValidAuthRecord(raw) {
    if (!isObject(raw)) return false;
    if (!(Number.isSafeInteger(raw.schema) && raw.schema > 0)) return false;
    if (!isNonEmptyString(raw.inc)) return false;
    if (!(Number.isSafeInteger(raw.seq) && raw.seq > 0)) return false;
    if (!isNonEmptyString(raw.sessionId)) return false;
    if (raw.signedOut === true) return true;
    if (raw.signedOut !== undefined) return false;
    return isSignedInFields(raw);
  }

  function isSignedInFields(v) {
    return isNonEmptyString(v.uid) && isNonEmptyString(v.refresh)
      && (typeof v.email === 'string' || v.email === null) && typeof v.emailVerified === 'boolean';
  }

  // A usable stored record: a valid shell of a supported schema (else null).
  function usableAuthRecord(raw) {
    return isValidAuthRecord(raw) && !isUnsupportedAuthRecord(raw) ? raw : null;
  }

  // Derives the auth record to write from `prev`, the value read under the data lock. `next` is
  // { uid, refresh, email, emailVerified } (signed in) or { signedOut: true }. seq is the read
  // seq + 1 on the read inc; without a usable prev, a new inc and seq 1. `newSession` (sign-in,
  // sign-up, sign-out) takes a new sessionId; otherwise (token refresh, emailVerified) the read one
  // is kept, and a new one only when there is none. A same-session write may omit emailVerified
  // (a token refresh): the stored flag of the same account is kept, false without
  // one; a new session must state it. Throws TypeError for a malformed `next`.
  function nextAuthRecord(prev, given, { newSession, pageId } = {}) {
    if (typeof newSession !== 'boolean') throw new TypeError('auth record: newSession must be a boolean');
    if (!isObject(given)) throw new TypeError('auth record: next must be an object');
    const signedOut = given.signedOut === true;
    const base = usableAuthRecord(prev);
    let next = given;
    if (!signedOut && !newSession && given.emailVerified === undefined) {
      const kept = !!base && base.signedOut !== true && base.uid === given.uid && base.emailVerified === true;
      next = { ...given, emailVerified: kept };
    }
    if (!signedOut && !isSignedInFields(next)) {
      throw new TypeError('auth record: next must be { signedOut: true } or { uid, refresh, email, emailVerified }');
    }
    const head = {
      schema: AUTH_SCHEMA,
      inc: base ? base.inc : newId(),
      seq: base ? base.seq + 1 : 1,
      sessionId: newSession || !base ? newId() : base.sessionId,
    };
    if (signedOut) return { ...head, signedOut: true };
    return {
      ...head, uid: next.uid, refresh: next.refresh, email: next.email, emailVerified: next.emailVerified, writer: pageId,
    };
  }

  // Ordering of a lithium_auth onChanged event against the cached record:
  //  - the same (inc, seq) as the overwritten value (Firefox fires for unchanged writes) -> drop;
  //  - same inc as the cache and a larger seq -> accept (a usable record only);
  //  - anything else (another inc, an equal or older seq, a removed, malformed or unsupported value)
  //    -> refresh: re-read the auth key, whose result is accepted as is (an event is only a hint).
  // `ownKeys` holds `${inc}:${seq}` of this page's writes: source 'self'.
  function classifyAuthEvent(oldValue, newValue, { cache, ownKeys }) {
    const sameSession = isObject(oldValue) && isObject(newValue) && oldValue.sessionId === newValue.sessionId;
    return classifySeqEvent(oldValue, newValue, { cache, ownKeys, usable: usableAuthRecord, same: sameSession });
  }

  // The (inc, seq) ordering shared by the auth and the sync record. `same`: whatever else must match
  // for an event with the overwritten value's (inc, seq) to be an unchanged write.
  function classifySeqEvent(oldValue, newValue, { cache, ownKeys, usable, same = true }) {
    const key = isObject(newValue) ? `${newValue.inc}:${newValue.seq}` : null;
    const source = key !== null && ownKeys.has(key) ? 'self' : 'other-page';
    if (isObject(oldValue) && isObject(newValue) && oldValue.inc === newValue.inc && oldValue.seq === newValue.seq && same) {
      return { drop: true, action: 'drop', source };
    }
    const next = usable(newValue);
    const current = usable(cache);
    if (next && current && next.inc === current.inc && next.seq > current.seq) return { drop: false, action: 'accept', source };
    return { drop: false, action: 'refresh', source };
  }

  // ---- the sync record (lithium_sync) ----------------------------------------------

  function isValidBaseline(b) {
    if (!isObject(b)) return false;
    if (b.kind === 'unknown' || b.kind === 'absent') return true;
    return b.kind === 'known' && isNonEmptyString(b.raw);
  }

  function isInflightEntry(e) {
    return isObject(e) && isNonEmptyString(e.uid) && isNonEmptyString(e.payloadHash) && isNonEmptyString(e.cidAtStart);
  }

  // The kinds of a stored pending (one slot, so a conflict and an import exclude each other).
  const PENDING_KINDS = Object.freeze(['conflict', 'import']);

  // A pending of the current shape (firebase.js, "The shared pending"): { id, kind, uid, sessionId,
  // initiator, at, info }, the four ids non-empty strings, kind one of PENDING_KINDS, at a finite number, info an
  // object whose `declined`, when present, is a boolean. `declined` was written by older builds (a
  // first sign-in's import ask answered "not now"); it is still accepted so such a pending reads as
  // an ordinary one, and recordView (store-migrate.js) strips it on read. Nothing writes it now.
  function isValidPending(p) {
    return isObject(p) && isNonEmptyString(p.id) && PENDING_KINDS.includes(p.kind) && isNonEmptyString(p.uid)
      && isNonEmptyString(p.sessionId) && isNonEmptyString(p.initiator) && Number.isFinite(p.at) && isObject(p.info)
      && (p.info.declined === undefined || typeof p.info.declined === 'boolean');
  }

  // The view fields of a sync record other than pending: baseUid / syncedCid a non-empty string or
  // null; hold null or an object (nothing writes one yet); inflight null or a list of at most
  // INFLIGHT_MAX { uid, payloadHash, cidAtStart } (an empty list is written as null). A Known
  // baseline's raw is only checked to be a string here; whether it parses is LithiumMigrate's (an
  // unparsable one reads as Unknown). The pending is not part of a record's validity: a malformed
  // one reads as null (LithiumMigrate's read mapping), so one bad field never costs the baseline.
  function isValidSyncShell(v) {
    if (!isValidBaseline(v.baseline)) return false;
    if (!(v.baseUid === null || isNonEmptyString(v.baseUid))) return false;
    if (!(v.syncedCid === null || isNonEmptyString(v.syncedCid))) return false;
    if (!(v.hold === null || isObject(v.hold))) return false;
    if (v.inflight === null) return true;
    return Array.isArray(v.inflight) && v.inflight.length <= INFLIGHT_MAX && v.inflight.every(isInflightEntry);
  }

  // The view fields as written: the shell, and a pending that is null or of the current shape.
  function isValidSyncFields(v) {
    return isValidSyncShell(v) && (v.pending === null || isValidPending(v.pending));
  }

  // A copy of the view fields of `v` (a SyncView or a record): the Known baseline's raw kept, an empty
  // inflight list as null, pending and hold cloned (JSON values).
  function cloneSyncFields(v) {
    const clone = (value) => (value === null ? null : JSON.parse(JSON.stringify(value)));
    return {
      baseline: v.baseline.kind === 'known' ? { kind: 'known', raw: v.baseline.raw } : { kind: v.baseline.kind },
      baseUid: v.baseUid,
      syncedCid: v.syncedCid,
      pending: clone(v.pending),
      hold: clone(v.hold),
      inflight: v.inflight === null || v.inflight.length === 0
        ? null : v.inflight.map(({ uid, payloadHash, cidAtStart }) => ({ uid, payloadHash, cidAtStart })),
    };
  }

  // Shell check of { schema, inc, seq, baseUid, baseline, syncedCid, pending, hold, inflight, writer }
  // (`writer` is diagnostics only; the pending's shape is the read mapping's, isValidSyncShell). Any
  // schema other than SYNC_SCHEMA is invalid: it reads as an
  // Unknown baseline with no syncedCid; an unsupported one
  // (isUnsupportedSyncRecord) is in addition never rewritten.
  function isValidSyncRecord(raw) {
    if (!isObject(raw)) return false;
    if (raw.schema !== SYNC_SCHEMA) return false;
    if (!isNonEmptyString(raw.inc)) return false;
    if (!(Number.isSafeInteger(raw.seq) && raw.seq > 0)) return false;
    return isValidSyncShell(raw);
  }

  // A lithium_sync of a schema this build does not know (isUnsupportedSchema; as for the data
  // and auth records): read as the default view, never rewritten: the sync writes are read-only and
  // updateAuth writes lithium_auth only.
  function isUnsupportedSyncRecord(raw) {
    return isObject(raw) && isUnsupportedSchema(raw.schema, SYNC_SCHEMA);
  }

  function usableSyncRecord(raw) {
    return isValidSyncRecord(raw) ? raw : null;
  }

  // Derives the sync record to write from `prev`, the value read under the data lock, and `view`, a
  // SyncView. As nextAuthRecord: seq is the read seq + 1 on the read inc; without a usable prev,
  // a new inc and seq 1. Throws TypeError for a view of another shape (a malformed pending included).
  function nextSyncRecord(prev, view, { pageId } = {}) {
    if (!isObject(view) || !isValidSyncFields(view)) throw new TypeError('sync record: invalid sync view');
    const base = usableSyncRecord(prev);
    return {
      schema: SYNC_SCHEMA,
      inc: base ? base.inc : newId(),
      seq: base ? base.seq + 1 : 1,
      ...cloneSyncFields(view),
      writer: pageId,
    };
  }

  // Ordering of a lithium_sync onChanged event against the cached record, as classifyAuthEvent:
  // drop an unchanged write, accept a later seq of the cached inc, else refresh.
  // `ownKeys` holds `${inc}:${seq}` of this page's sync writes: source 'self'.
  function classifySyncEvent(oldValue, newValue, { cache, ownKeys }) {
    return classifySeqEvent(oldValue, newValue, { cache, ownKeys, usable: usableSyncRecord });
  }

  // The migration level a read is at: lithium_migration.to, 0 when missing or malformed.
  function migrationLevel(read) {
    const m = read[KEYS.migration];
    return m && typeof m === 'object' && Number.isSafeInteger(m.to) ? m.to : 0;
  }

  root.LithiumRecords = Object.freeze({
    SCHEMA,
    MIGRATION_LEVEL,
    migrationLevel,
    AUTH_SCHEMA,
    KEYS,
    KINDS,
    newId,
    isValidDataRecord,
    hasValidCid,
    nextAnc,
    descends,
    nextDataRecord,
    classifyDataEvent,
    isValidAuthRecord,
    isUnsupportedAuthRecord,
    usableAuthRecord,
    nextAuthRecord,
    classifyAuthEvent,
    SYNC_SCHEMA,
    INFLIGHT_MAX,
    isValidSyncRecord,
    isUnsupportedSyncRecord,
    usableSyncRecord,
    isValidSyncFields,
    isValidPending,
    cloneSyncFields,
    nextSyncRecord,
    classifySyncEvent,
  });
})(globalThis);
