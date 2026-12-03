// Lithium data-record layer (pure: no storage, no DOM, no locks). Stage 2 Task 6.
//
// Single authority for:
//  - the storage keys of the record store and the data-record shape (spec 4.2);
//  - how the next data record is derived from the one read under the lock: inc / rev / base by
//    n5 and D21, the ancestor window by spec 4.6, new anc for rebuild and migration (D5a), the
//    synthetic cloud cid for landing and migration (spec 4.6 落地行, 8.2 信任 v1);
//  - the classification of a lithium_data onChanged event (spec 4.4 通知, D29, R5-I2).
// Callers (store-migrate.js, store.js) normalize the fields and own every storage access.
//
// Classic script, mounted as globalThis.LithiumRecords. Loads after lock-params.js; only reads
// it through the params callers pass in.
(function (root) {
  'use strict';

  const SCHEMA = 1;
  const KEYS = Object.freeze({
    data: 'lithium_data',
    sync: 'lithium_sync',
    auth: 'lithium_auth',
    transit: 'lithium_sync_transit',
    quarantine: 'lithium_quarantine',
    migration: 'lithium_migration',
    backupPrefix: 'lithium_backup_',
  });
  // 'reset' (addendum B 0.9, "start blank" on a switch to an empty cloud): default fields as a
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

  // n5 (spec 17 row 14): an old value is "valid" for chaining and fork detection iff it has a
  // string cid; every write based on it takes base = that cid.
  function hasValidCid(raw) {
    return isObject(raw) && typeof raw.cid === 'string';
  }

  // Spec 4.6: keep from the new cid back to syncedCid (inclusive) plus K more; without syncedCid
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

  // Derives the record to write from `prev`, the value read under the data lock (spec 4.3: base is
  // the cid read in the lock, rev is the read rev + 1). Returns the record and, when
  // syntheticCloud, the synthetic cid the caller stores as syncedCid.
  //   kind 'migration' (F1): `pristine` is required (overview P3). `rev` / `editTs` carry the
  //   legacy _fb_edit_rev + 1 / _fb_local_edit_ts (spec 8.2); `rev` is only accepted when prev has
  //   no valid cid, since otherwise n5 fixes it at prev.rev + 1.
  function nextDataRecord(prev, options) {
    const {
      fields, kind, pageId, grant, syncedCid = null, params, wallNow,
      syntheticCloud = false, pristine, rev: revOverride, editTs: editTsOverride,
    } = options;
    checkKindOptions(kind, { fields, syntheticCloud, pristine, rev: revOverride, editTs: editTsOverride });

    const chained = hasValidCid(prev);
    if (chained && revOverride !== undefined) {
      throw new RangeError('rev override is not allowed over a record with a valid cid (n5: rev = read rev + 1)');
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

  // Spec 4.4 通知, in this order (R5-I2):
  //  1. same value (Firefox fires for unchanged writes) -> drop, before anything else;
  //  2. fork: the overwritten value had a cid and the new write neither repeats nor chains on it
  //     (D29; inc is not compared). Detection does not stop step 3;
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

  root.LithiumRecords = Object.freeze({
    SCHEMA,
    KEYS,
    KINDS,
    newId,
    isValidDataRecord,
    hasValidCid,
    nextAnc,
    descends,
    nextDataRecord,
    classifyDataEvent,
  });
})(globalThis);
