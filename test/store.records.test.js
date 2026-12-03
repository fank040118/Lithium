import { describe, it, expect, beforeAll } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

// Stage 2 Task 6: LithiumRecords — record shape, cid / inc / rev rules (n5, D21), the ancestor
// window (spec 4.6) and the onChanged classification of data events (spec 4.4 通知, D29, R5-I2).
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

let R;
let P;

beforeAll(() => {
  delete globalThis.LithiumRecords;
  // Indirect eval = classic script in global scope, like the page.
  (0, eval)(readFileSync(path.join(ROOT, 'lock-params.js'), 'utf8'));
  (0, eval)(readFileSync(path.join(ROOT, 'store-records.js'), 'utf8'));
  R = globalThis.LithiumRecords;
  P = globalThis.LITHIUM_LOCK_PARAMS;
});

const GRANT = { instanceId: 'inst-1', grantId: 'inst-1:7' };
const FIELDS = { items: [], engines: [], selected_engine: 'google', clocks: [], grid_columns: 6 };

function record(over = {}) {
  return {
    schema: 1, inc: 'inc-a', rev: 5, cid: 'c5', base: 'c4', anc: ['c5', 'c4', 'c3'],
    pristine: false, editTs: 1000, writer: 'page-x', grant: { instanceId: 'i0', grantId: 'i0:1' },
    fields: { ...FIELDS },
    ...over,
  };
}

function opts(over = {}) {
  return {
    fields: FIELDS, kind: 'edit', pageId: 'page-1', grant: GRANT, syncedCid: null,
    params: P, wallNow: () => 4242,
    ...over,
  };
}

function classify(oldValue, newValue, { cache = null, known = [], own = [] } = {}) {
  return R.classifyDataEvent(oldValue, newValue, {
    cache, knownCids: new Set(known), ownCids: new Set(own),
  });
}

describe('constants and ids', () => {
  it('exposes the schema and storage keys', () => {
    expect(R.SCHEMA).toBe(1);
    expect(R.KEYS).toEqual({
      data: 'lithium_data', sync: 'lithium_sync', auth: 'lithium_auth',
      transit: 'lithium_sync_transit', quarantine: 'lithium_quarantine',
      migration: 'lithium_migration', backupPrefix: 'lithium_backup_',
    });
    expect(Object.isFrozen(R)).toBe(true);
    expect(Object.isFrozen(R.KEYS)).toBe(true);
  });

  it('newId returns distinct non-empty strings, with and without crypto.randomUUID', () => {
    const a = R.newId();
    const b = R.newId();
    expect(typeof a).toBe('string');
    expect(a).not.toBe('');
    expect(a).not.toBe(b);
    const saved = Object.getOwnPropertyDescriptor(globalThis, 'crypto');
    Object.defineProperty(globalThis, 'crypto', { value: undefined, configurable: true, writable: true });
    try {
      const c = R.newId();
      const d = R.newId();
      expect(typeof c).toBe('string');
      expect(c.length).toBeGreaterThan(8);
      expect(c).not.toBe(d);
    } finally {
      Object.defineProperty(globalThis, 'crypto', saved);
    }
  });
});

describe('isValidDataRecord (shell check)', () => {
  it('accepts a well-formed record (base may be null, schema may be higher)', () => {
    expect(R.isValidDataRecord(record())).toBe(true);
    expect(R.isValidDataRecord(record({ base: null }))).toBe(true);
    expect(R.isValidDataRecord(record({ schema: 2 }))).toBe(true);
  });

  it('rejects non-objects', () => {
    for (const raw of [null, undefined, 'x', 1, [], true]) expect(R.isValidDataRecord(raw)).toBe(false);
  });

  it.each([
    ['schema missing', { schema: undefined }],
    ['schema zero', { schema: 0 }],
    ['schema fractional', { schema: 1.5 }],
    ['schema string', { schema: '1' }],
    ['inc empty', { inc: '' }],
    ['inc not a string', { inc: 3 }],
    ['rev negative', { rev: -1 }],
    ['rev fractional', { rev: 1.5 }],
    ['rev string', { rev: '5' }],
    ['cid empty', { cid: '' }],
    ['cid not a string', { cid: null }],
    ['base undefined', { base: undefined }],
    ['base number', { base: 4 }],
    ['anc not an array', { anc: 'c5' }],
    ['anc empty', { anc: [] }],
    ['anc[0] is not cid', { anc: ['c4', 'c5'] }],
    ['anc has a non-string', { anc: ['c5', 4] }],
    ['fields missing', { fields: undefined }],
    ['fields null', { fields: null }],
    ['fields an array', { fields: [] }],
  ])('rejects %s', (_name, over) => {
    expect(R.isValidDataRecord(record(over))).toBe(false);
  });

  it('hasValidCid only asks for a string cid (n5)', () => {
    expect(R.hasValidCid({ cid: 'x' })).toBe(true);
    expect(R.hasValidCid({ cid: 'x', inc: 3, anc: 'broken' })).toBe(true);
    expect(R.hasValidCid({ cid: 1 })).toBe(false);
    expect(R.hasValidCid({})).toBe(false);
    expect(R.hasValidCid(null)).toBe(false);
    expect(R.hasValidCid('x')).toBe(false);
  });
});

describe('ancestor window (spec 4.6)', () => {
  const W = { K: 2, MAX: 8 };

  it('keeps everything up to syncedCid plus K', () => {
    const prev = ['c5', 'c4', 'c3', 'c2', 'c1', 'c0'];
    // [c6, c5, c4, c3, c2, c1, c0]: syncedCid c4 at index 2 -> keep to index 4.
    expect(R.nextAnc(prev, 'c6', 'c4', W)).toEqual(['c6', 'c5', 'c4', 'c3', 'c2']);
    expect(R.nextAnc(prev, 'c6', 'c1', W)).toEqual(['c6', 'c5', 'c4', 'c3', 'c2', 'c1', 'c0']);
  });

  it('caps at MAX', () => {
    const prev = Array.from({ length: 20 }, (_, i) => `c${19 - i}`);
    const anc = R.nextAnc(prev, 'c20', 'c5', W);
    expect(anc).toHaveLength(8);
    expect(anc[0]).toBe('c20');
    expect(anc).not.toContain('c5');
    expect(R.descends(anc, 'c5')).toBe(false);
  });

  it('without syncedCid keeps K + 1', () => {
    const prev = ['c5', 'c4', 'c3', 'c2'];
    expect(R.nextAnc(prev, 'c6', null, W)).toEqual(['c6', 'c5', 'c4']);
    expect(R.nextAnc(prev, 'c6', 'unknown', W)).toEqual(['c6', 'c5', 'c4']);
    expect(R.nextAnc([], 'c0', null, W)).toEqual(['c0']);
  });

  it('rejects a malformed window size', () => {
    expect(() => R.nextAnc([], 'c', null, { K: -1, MAX: 8 })).toThrow(RangeError);
    expect(() => R.nextAnc([], 'c', null, { K: 2, MAX: 0 })).toThrow(RangeError);
    expect(() => R.nextAnc([], 'c', null, undefined)).toThrow(RangeError);
  });

  it('descends iff syncedCid is in anc', () => {
    expect(R.descends(['c2', 'c1'], 'c1')).toBe(true);
    expect(R.descends(['c2', 'c1'], 'c0')).toBe(false);
    expect(R.descends(['c2', 'c1'], null)).toBe(false);
    expect(R.descends(null, 'c1')).toBe(false);
  });

  it('landing with synthetic cloud cid yields [cid, synthetic]', () => {
    const { record: rec, syntheticCid } = R.nextDataRecord(record(), opts({ kind: 'landing', syntheticCloud: true }));
    expect(typeof syntheticCid).toBe('string');
    expect(syntheticCid).not.toBe(rec.cid);
    expect(rec.anc).toEqual([rec.cid, syntheticCid]);
    expect(rec.base).toBe('c5');
    expect(R.isValidDataRecord(rec)).toBe(true);
  });

  it('landing without synthetic cloud continues the window', () => {
    const { record: rec, syntheticCid } = R.nextDataRecord(record(), opts({ kind: 'landing', syncedCid: 'c4' }));
    expect(syntheticCid).toBeNull();
    expect(rec.anc).toEqual([rec.cid, 'c5', 'c4', 'c3']);
  });
});

describe('nextDataRecord', () => {
  it('missing prev gets a new inc, base null, rev 1', () => {
    const { record: rec, syntheticCid } = R.nextDataRecord(null, opts({ kind: 'fresh' }));
    expect(syntheticCid).toBeNull();
    expect(rec).toEqual({
      schema: 1, inc: expect.any(String), rev: 1, cid: expect.any(String), base: null,
      anc: [rec.cid], pristine: true, editTs: 0, writer: 'page-1',
      grant: { instanceId: 'inst-1', grantId: 'inst-1:7' }, fields: FIELDS,
    });
    expect(rec.inc).not.toBe(rec.cid);
    expect(R.isValidDataRecord(rec)).toBe(true);
  });

  // Addendum B 0.9 (R3-6): "start blank" chains on the read record (base, anc, inc kept: no fork
  // for other pages, D29 / n5) with default fields, pristine, editTs now.
  it('reset chains on the read record, pristine, editTs now', () => {
    const prev = record({ pristine: false, editTs: 7 });
    const { record: rec, syntheticCid } = R.nextDataRecord(prev, opts({ kind: 'reset', syncedCid: 'c4' }));
    expect(syntheticCid).toBeNull();
    expect(rec).toMatchObject({ inc: 'inc-a', rev: 6, base: 'c5', pristine: true, editTs: 4242 });
    expect(rec.anc).toEqual([rec.cid, 'c5', 'c4', 'c3']);
    expect(R.KINDS).toContain('reset');
    expect(() => R.nextDataRecord(prev, opts({ kind: 'reset', pristine: false }))).toThrow(TypeError);
  });

  it('edit sets editTs and clears pristine', () => {
    const prev = record({ pristine: true, editTs: 7 });
    const { record: rec } = R.nextDataRecord(prev, opts({ kind: 'edit', syncedCid: 'c4' }));
    expect(rec.editTs).toBe(4242);
    expect(rec.pristine).toBe(false);
    expect(rec.inc).toBe('inc-a');
    expect(rec.rev).toBe(6);
    expect(rec.base).toBe('c5');
    expect(rec.cid).not.toBe('c5');
    expect(rec.anc).toEqual([rec.cid, 'c5', 'c4', 'c3']);
  });

  it('non-edit kinds keep prev editTs (0 when absent)', () => {
    expect(R.nextDataRecord(record({ editTs: 77 }), opts({ kind: 'landing' })).record.editTs).toBe(77);
    expect(R.nextDataRecord(record({ editTs: undefined }), opts({ kind: 'rebuild' })).record.editTs).toBe(0);
  });

  it('rebuild over a valid record keeps base = old cid, inc, rev + 1 and opens a new anc (n5, D5a)', () => {
    const prev = record();
    const { record: rec } = R.nextDataRecord(prev, opts({ kind: 'rebuild' }));
    expect(rec).toMatchObject({ inc: 'inc-a', rev: 6, base: 'c5', pristine: false });
    expect(rec.anc).toEqual([rec.cid]);
  });

  it('rebuild over a broken shell with a string cid still chains (n5)', () => {
    const prev = { cid: 'cx', inc: 42, rev: 'nope', anc: 'junk' };
    const { record: rec } = R.nextDataRecord(prev, opts({ kind: 'rebuild' }));
    expect(rec.base).toBe('cx');
    expect(R.isValidDataRecord(rec)).toBe(true);
    expect(rec.inc).not.toBe(42);
    expect(rec.rev).toBe(1);
  });

  it('prev without a valid cid starts a new incarnation', () => {
    const { record: rec } = R.nextDataRecord({ inc: 'inc-a', rev: 9 }, opts({ kind: 'rebuild' }));
    expect(rec.base).toBeNull();
    expect(rec.inc).not.toBe('inc-a');
    expect(rec.anc).toEqual([rec.cid]);
  });

  it('writer and grant come from the caller; grant is copied', () => {
    const grant = { instanceId: 'i9', grantId: 'i9:3', extra: 'no' };
    const { record: rec } = R.nextDataRecord(record(), opts({ grant, pageId: 'p9' }));
    expect(rec.writer).toBe('p9');
    expect(rec.grant).toEqual({ instanceId: 'i9', grantId: 'i9:3' });
    expect(rec.grant).not.toBe(grant);
  });

  describe('migration (F1, spec 8.2)', () => {
    it('without a valid prev takes the legacy rev / editTs overrides and opens a new anc', () => {
      const { record: rec, syntheticCid } = R.nextDataRecord(null, opts({
        kind: 'migration', pristine: false, rev: 13, editTs: 1700000000000,
      }));
      expect(syntheticCid).toBeNull();
      expect(rec).toMatchObject({ rev: 13, editTs: 1700000000000, base: null, pristine: false });
      expect(rec.anc).toEqual([rec.cid]);
      expect(R.isValidDataRecord(rec)).toBe(true);
    });

    it('with synthetic cloud yields anc [cid, synthetic]', () => {
      const { record: rec, syntheticCid } = R.nextDataRecord(null, opts({
        kind: 'migration', pristine: false, rev: 4, editTs: 9, syntheticCloud: true,
      }));
      expect(typeof syntheticCid).toBe('string');
      expect(rec.anc).toEqual([rec.cid, syntheticCid]);
    });

    it('over a valid prev follows n5 and refuses a rev override', () => {
      const prev = record();
      const { record: rec } = R.nextDataRecord(prev, opts({ kind: 'migration', pristine: true, editTs: 55 }));
      expect(rec).toMatchObject({ inc: 'inc-a', rev: 6, base: 'c5', pristine: true, editTs: 55 });
      expect(rec.anc).toEqual([rec.cid]);
      expect(() => R.nextDataRecord(prev, opts({ kind: 'migration', pristine: true, rev: 13 }))).toThrow(RangeError);
    });

    it('requires an explicit pristine', () => {
      expect(() => R.nextDataRecord(null, opts({ kind: 'migration' }))).toThrow(TypeError);
    });
  });

  it('rejects options outside their kind', () => {
    expect(() => R.nextDataRecord(null, opts({ kind: 'bogus' }))).toThrow(TypeError);
    expect(() => R.nextDataRecord(record(), opts({ kind: 'edit', syntheticCloud: true }))).toThrow(TypeError);
    expect(() => R.nextDataRecord(record(), opts({ kind: 'edit', rev: 3 }))).toThrow(TypeError);
    expect(() => R.nextDataRecord(record(), opts({ kind: 'landing', editTs: 3 }))).toThrow(TypeError);
    expect(() => R.nextDataRecord(record(), opts({ kind: 'edit', pristine: true }))).toThrow(TypeError);
    expect(() => R.nextDataRecord(null, opts({ kind: 'migration', pristine: false, rev: -1 }))).toThrow(RangeError);
    expect(() => R.nextDataRecord(null, opts({ kind: 'migration', pristine: false, editTs: NaN }))).toThrow(RangeError);
    expect(() => R.nextDataRecord(null, opts({ kind: 'fresh', fields: null }))).toThrow(TypeError);
  });
});

describe('classifyDataEvent: same value and fork (spec 4.4 通知 steps 1-2, D29, R5-I2)', () => {
  it('old invalid and new inc is not a fork', () => {
    const neu = record({ inc: 'inc-b', rev: 1, cid: 'n1', base: null, anc: ['n1'] });
    expect(classify({ broken: true }, neu).fork).toBe(false);
    expect(classify(undefined, neu).fork).toBe(false);
  });

  it('old valid, different inc, base discontinuous is a fork', () => {
    const old = record();
    const neu = record({ inc: 'inc-b', rev: 1, cid: 'n1', base: null, anc: ['n1'] });
    const r = classify(old, neu, { cache: { inc: 'inc-a', rev: 5, cid: 'c5' } });
    expect(r.fork).toBe(true);
    expect(r.drop).toBe(false);
    expect(r.action).toBe('refresh'); // fork detection still runs step 3
  });

  it('old valid, same inc, base discontinuous is a fork', () => {
    const old = record({ rev: 6, cid: 'c6', base: 'c5', anc: ['c6', 'c5'] });
    const late = record({ rev: 6, cid: 'c6x', base: 'c5', anc: ['c6x', 'c5'] });
    const r = classify(old, late, { cache: { inc: 'inc-a', rev: 6, cid: 'c6' } });
    expect(r.fork).toBe(true);
    expect(r.action).toBe('refresh');
  });

  it('same-value write (firefox) is dropped before the fork check', () => {
    const old = record();
    const r = classify(old, { ...old }, { cache: { inc: 'inc-a', rev: 5, cid: 'c5' } });
    expect(r).toEqual({ drop: true, fork: false, action: 'drop', source: 'other-page' });
  });

  it('rebuild over a valid record keeps base = old cid and is not a fork', () => {
    const old = record();
    const { record: rebuilt } = R.nextDataRecord(old, opts({ kind: 'rebuild' }));
    const r = classify(old, rebuilt, { cache: { inc: 'inc-a', rev: 5, cid: 'c5' } });
    expect(r.fork).toBe(false);
    expect(r.action).toBe('accept');
  });

  it('a chained write is not a fork', () => {
    const old = record();
    const neu = record({ rev: 6, cid: 'c6', base: 'c5', anc: ['c6', 'c5'] });
    expect(classify(old, neu).fork).toBe(false);
  });

  it('own writes are reported as self', () => {
    const old = record();
    const neu = record({ rev: 6, cid: 'c6', base: 'c5', anc: ['c6', 'c5'] });
    const r = classify(old, neu, { cache: { inc: 'inc-a', rev: 5, cid: 'c5' }, own: ['c6'] });
    expect(r).toEqual({ drop: false, fork: false, action: 'accept', source: 'self' });
    expect(classify(old, neu, { cache: { inc: 'inc-a', rev: 5, cid: 'c5' } }).source).toBe('other-page');
  });

  it('a removed or malformed new value is refreshed, never a fork', () => {
    expect(classify(record(), undefined)).toEqual({ drop: false, fork: false, action: 'refresh', source: 'other-page' });
    expect(classify(record(), { cid: 'z' })).toEqual({ drop: false, fork: false, action: 'refresh', source: 'other-page' });
  });
});

describe('classifyDataEvent: ordering (spec 4.4 通知 step 3)', () => {
  const cache = { inc: 'inc-a', rev: 5, cid: 'c5' };
  const old = record({ cid: 'o', rev: 5, anc: ['o'] }); // keep the fork check out of the way
  const ev = (over) => record({ base: 'o', ...over });

  it('same inc and greater rev is accepted', () => {
    expect(classify(old, ev({ rev: 6, cid: 'c6', anc: ['c6'] }), { cache }).action).toBe('accept');
  });

  it('different inc is refreshed', () => {
    expect(classify(old, ev({ inc: 'inc-b', rev: 9, cid: 'n9', anc: ['n9'] }), { cache }).action).toBe('refresh');
  });

  it('same rev with a different cid is refreshed', () => {
    expect(classify(old, ev({ rev: 5, cid: 'c5x', anc: ['c5x'] }), { cache }).action).toBe('refresh');
  });

  it('smaller rev with an unknown cid is refreshed', () => {
    expect(classify(old, ev({ rev: 3, cid: 'c3x', anc: ['c3x'] }), { cache, known: ['c3'] }).action).toBe('refresh');
  });

  it('smaller rev with a known ancestor cid is dropped', () => {
    const r = classify(old, ev({ rev: 3, cid: 'c3', anc: ['c3'] }), { cache, known: ['c3', 'c4'] });
    expect(r.action).toBe('drop');
    expect(r.drop).toBe(false);
  });

  it('same rev and same cid as the cache is dropped (already applied)', () => {
    expect(classify(old, ev({ rev: 5, cid: 'c5', anc: ['c5'] }), { cache }).action).toBe('drop');
  });

  it('no cache is refreshed', () => {
    expect(classify(old, ev({ rev: 6, cid: 'c6', anc: ['c6'] }), { cache: null }).action).toBe('refresh');
  });
});
