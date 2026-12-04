import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

// Stage 1 Task 1: LithiumNormalize is the single authority for normalizing
// synced fields, defaults and pristine detection. Each `normalize:` test below
// is one row of the lossy-classification table (overview P1, stage1 preamble).
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (name) => readFileSync(path.join(ROOT, name), 'utf8');

function deepFreeze(v) {
  if (v && typeof v === 'object' && !Object.isFrozen(v)) {
    Object.freeze(v);
    for (const key of Object.keys(v)) deepFreeze(v[key]);
  }
  return v;
}

let N;

beforeEach(() => {
  // Indirect eval = classic script in global scope, like the page.
  for (const file of ['i18n.js', 'i18n.zh.js', 'i18n.en.js', 'store-normalize.js']) {
    (0, eval)(read(file));
  }
  globalThis.I18N.setLang('zh-CN');
  N = globalThis.LithiumNormalize;
});

afterEach(() => {
  delete globalThis.LithiumNormalize;
  delete globalThis.I18N;
  delete globalThis.t;
});

const link = (over = {}) => ({ id: 'l1', type: 'link', name: 'L', url: 'https://a.test', icon: '', size: '1x1', ...over });
const folder = (over = {}) => ({ id: 'f1', type: 'folder', name: 'F', size: '1x1', children: [], ...over });
const weather = (over = {}) => ({
  id: 'w1', type: 'weather', name: 'W', size: '1x2',
  city: { name: 'X', lat: 1, lon: 2, tz: 'auto' }, ...over,
});

// Normalizes one `items` list as local data and returns the whole result.
const items = (list, origin = 'local') => N.normalize({ items: list }, origin);

describe('module surface', () => {
  it('is mounted frozen on globalThis with the documented members', () => {
    expect(Object.isFrozen(N)).toBe(true);
    for (const name of [
      'SYNC_FIELDS', 'DEFAULT_ENGINES', 'DEFAULT_CLOCKS', 'TIMEZONE_CITIES', 'SIZES',
      'MIN_MAIN_GRID_COLUMNS', 'MAX_MAIN_GRID_COLUMNS', 'DEFAULT_MAIN_GRID_COLUMNS',
      'getDefaultData', 'getCityKeyForTz', 'migrateClocks', 'clampMainGridColumns', 'getItemSize',
      'normalizeFolderChildItemSizes', 'generateId', 'deepClone', 'normalize', 'canonicalJson',
      'sha256Hex', 'sha256Canonical', 'isPristineContent',
    ]) {
      expect(N[name], name).toBeDefined();
    }
  });

  it('SYNC_FIELDS is the readonly list of five synced fields', () => {
    expect(N.SYNC_FIELDS).toEqual(['items', 'engines', 'selected_engine', 'clocks', 'grid_columns']);
    expect(Object.isFrozen(N.SYNC_FIELDS)).toBe(true);
  });

  it('grid column bounds are 6 / 12 / 8', () => {
    expect([N.MIN_MAIN_GRID_COLUMNS, N.MAX_MAIN_GRID_COLUMNS, N.DEFAULT_MAIN_GRID_COLUMNS]).toEqual([6, 12, 8]);
  });

  it('getDefaultData returns a fresh copy each call and resolves the folder name through t()', () => {
    const a = N.getDefaultData();
    const b = N.getDefaultData();
    expect(a).toEqual(b);
    expect(a).not.toBe(b);
    expect(a[2].name).toBe(globalThis.t('defaults.folderName'));
  });

  it('canonicalJson sorts object keys recursively and keeps array order', () => {
    expect(N.canonicalJson({ b: 1, a: { d: 2, c: [{ z: 1, y: 2 }, 3] } }))
      .toBe('{"a":{"c":[{"y":2,"z":1},3],"d":2},"b":1}');
    expect(N.canonicalJson({ a: 1, b: 2 })).toBe(N.canonicalJson({ b: 2, a: 1 }));
  });

  // Stage 3b A3-3: the one digest of a backup's rawHash and an upload's payloadHash; synchronous, so
  // the upload's I4 block hashes its payload without an await (A3-2).
  it('sha256Canonical is the SHA-256 hex of the UTF-8 canonicalJson, synchronously', () => {
    const ref = (v) => createHash('sha256').update(N.canonicalJson(v), 'utf8').digest('hex');
    // Lengths around the 55 / 56 / 64-byte padding boundaries, non-ASCII, and a payload-sized value.
    for (const v of [null, {}, 'x'.repeat(53), 'x'.repeat(54), 'x'.repeat(62), { b: ['中文', 'é'], a: 1 }, 'é'.repeat(50000)]) {
      expect(N.sha256Canonical(v)).toBe(ref(v));
    }
    expect(N.sha256Canonical({ a: 1, b: 2 })).toBe(N.sha256Canonical({ b: 2, a: 1 }));
    // A fixed vector: canonicalJson({}) is "{}".
    expect(N.sha256Canonical({})).toBe('44136fa355b3678a1146ad16f7e8649e94fb4fc21fe77e8310c060f61caaff8a');
  });

  // Review m6: known-answer vectors, independent of node (FIPS 180-2 appendix B; NIST CAVS).
  it('sha256Hex matches the published SHA-256 known-answer vectors', () => {
    const utf8 = (s) => new TextEncoder().encode(s);
    const vectors = [
      ['', 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855'],
      ['abc', 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad'],
      ['abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq', '248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1'],
      ['abcdefghbcdefghicdefghijdefghijkefghijklfghijklmghijklmnhijklmnoijklmnopjklmnopqklmnopqrlmnopqrsmnopqrstnopqrstu',
        'cf5b16a778af8380036ce59e7b0492370b249b11e8f07a51afac45037afee9d1'],
      ['a'.repeat(1000000), 'cdc76e5c9914fb9281a1c7e284d73e67f1809a48a497200e046d39ccc7112cd0'],
    ];
    for (const [input, digest] of vectors) expect(N.sha256Hex(utf8(input)), `${input.length} bytes`).toBe(digest);
  });

  it('sha256Canonical hashes multi-byte UTF-8, surrogate pairs included', () => {
    // Digests of the canonical JSON bytes ("\"é中😀\"", "{\"k\":\"𝄞\"}"), computed with coreutils sha256sum.
    expect(N.sha256Canonical('é中😀')).toBe('53a6f80d1698e3fd26110153d41dfab9d190ad14be744e2d10eaec25ded28f06');
    expect(N.sha256Canonical({ k: '𝄞' })).toBe('decda82ae588bfdb43a007098b71db644ffb413392f2d67eae5f8b98831d4731');
  });

  it('generateId returns distinct non-empty strings', () => {
    const a = N.generateId();
    expect(typeof a).toBe('string');
    expect(a.length).toBeGreaterThan(0);
    expect(N.generateId()).not.toBe(a);
  });

  it('deepClone detaches nested structures', () => {
    const src = { a: [{ b: 1 }] };
    const copy = N.deepClone(src);
    expect(copy).toEqual(src);
    expect(copy.a[0]).not.toBe(src.a[0]);
  });
});

describe('I18N.translationsOf', () => {
  it('lists the value of a key in every registered language', () => {
    const all = globalThis.I18N.translationsOf('defaults.folderName');
    expect(all.length).toBeGreaterThanOrEqual(2);
    expect(new Set(all).size).toBe(all.length);
    globalThis.I18N.setLang('en');
    expect(all).toContain(globalThis.t('defaults.folderName'));
    globalThis.I18N.setLang('zh-CN');
    expect(all).toContain(globalThis.t('defaults.folderName'));
  });

  it('returns [] for an unknown key and does not touch the active language', () => {
    expect(globalThis.I18N.translationsOf('no.such.key')).toEqual([]);
    expect(globalThis.I18N.getLang()).toBe('zh-CN');
  });
});

describe('normalize: missing fields', () => {
  it('normalize: any field missing is undefined for cloud origin and not counted', () => {
    const r = N.normalize({}, 'cloud');
    for (const f of N.SYNC_FIELDS) expect(r.fields[f], f).toBeUndefined();
    expect(r.lossy).toBe(false);
    expect(r.changed).toBe(false);
    expect(r.droppedCount).toBe(0);
  });

  it('cloud origin keeps missing fields undefined', () => {
    const r = N.normalize({ items: [] }, 'cloud');
    expect(r.fields.items).toEqual([]);
    expect(r.fields.engines).toBeUndefined();
    expect(r.fields.selected_engine).toBeUndefined();
    expect(r.fields.clocks).toBeUndefined();
    expect(r.fields.grid_columns).toBeUndefined();
  });

  it.each(['local', 'migration'])('local origin fills missing fields with canonical defaults, not lossy (%s)', (origin) => {
    const r = N.normalize({}, origin);
    expect(r.fields.items).toEqual(N.getDefaultData());
    expect(r.fields.engines).toEqual([]);
    expect(r.fields.selected_engine).toBe('google');
    expect(r.fields.clocks).toEqual(N.DEFAULT_CLOCKS);
    expect(r.fields.grid_columns).toBe(8);
    expect(r.lossy).toBe(false);
    expect(r.changed).toBe(false);
    expect(r.droppedCount).toBe(0);
  });

  it('defaults handed out are independent copies', () => {
    const a = N.normalize({}, 'local').fields;
    a.clocks[0].tz = 'mutated';
    a.items[0].name = 'mutated';
    expect(N.DEFAULT_CLOCKS[0].tz).toBe('Asia/Shanghai');
    expect(N.normalize({}, 'local').fields.items[0].name).toBe('GitHub');
  });

  it.each(['items', 'engines', 'clocks', 'selected_engine', 'grid_columns'])(
    'a null %s is treated like a missing field in both origins, not lossy', (name) => {
      const missing = N.normalize({}, 'local').fields[name];
      const local = N.normalize({ [name]: null }, 'local');
      expect(local.fields[name]).toEqual(missing);
      expect(local.lossy).toBe(false);
      expect(local.changed).toBe(false);
      expect(local.droppedCount).toBe(0);
      expect(local.notes).toEqual([]);
      const cloud = N.normalize({ [name]: null }, 'cloud');
      expect(cloud.fields[name]).toBeUndefined();
      expect(cloud.lossy).toBe(false);
      expect(cloud.changed).toBe(false);
      expect(cloud.droppedCount).toBe(0);
    },
  );

  it('non-object raw is treated as an empty record', () => {
    expect(N.normalize(null, 'cloud').fields.items).toBeUndefined();
    expect(N.normalize(undefined, 'local').fields.grid_columns).toBe(8);
  });
});

describe('normalize: items', () => {
  it('normalize: items not an array is lossy and becomes [] (local)', () => {
    const r = N.normalize({ items: 'x' }, 'local');
    expect(r.fields.items).toEqual([]);
    expect(r.lossy).toBe(true);
    expect(r.changed).toBe(true);
    expect(r.droppedCount).toBe(1);
    expect(r.notes).toContain('items.not-array');
  });

  it('cloud field of the wrong type is undefined (no opinion) but still lossy', () => {
    const r = N.normalize({ items: 'x' }, 'cloud');
    expect(r.fields.items).toBeUndefined();
    expect(r.lossy).toBe(true);
    expect(r.droppedCount).toBe(1);
  });

  it.each([['string', 'x'], ['object', { a: 1 }], ['number', 3]])(
    'normalize: items %s is lossy', (_label, bad) => {
      const r = items(bad);
      expect(r.fields.items).toEqual([]);
      expect(r.lossy).toBe(true);
      expect(r.droppedCount).toBe(1);
    },
  );

  it.each([['string', 'x'], ['null', null], ['array', []], ['number', 1]])(
    'normalize: items[*] non-object (%s) is lossy and dropped', (_label, bad) => {
      const r = items([link(), bad]);
      expect(r.fields.items).toEqual([link()]);
      expect(r.lossy).toBe(true);
      expect(r.changed).toBe(true);
      expect(r.droppedCount).toBe(1);
      expect(r.notes).toContain('items.non-object');
    },
  );

  // Ported from the tests of app.js's former items-shape wrapper (removed in stage 2 Task 11,
  // addendum B): the shape repair of a mixed list, as one case.
  it('normalize: a mixed list drops non-objects, generates a missing id and keeps the rest of the entry', () => {
    const input = [null, 'x', { name: 'no-id' }, { id: 'a', type: 'weather', name: 'W', city: { name: 'X', lat: 1, lon: 2, tz: 'auto' } }];
    const r = items(input);
    expect(r.fields.items).toHaveLength(2);
    const [noId, weather] = r.fields.items;
    expect(typeof noId.id).toBe('string');
    expect(noId.id).not.toBe('');
    expect(noId).toMatchObject({ type: 'link', name: 'no-id' });
    expect(weather).toMatchObject({ id: 'a', type: 'weather' });
    expect('children' in weather).toBe(false);
    expect(r.changed).toBe(true);
    expect(r.lossy).toBe(true);
    expect(r.droppedCount).toBe(2);
    expect(input).toHaveLength(4);
    expect('id' in input[2]).toBe(false);
  });

  it('normalize: items[*] missing type is changed (treated as link), not lossy', () => {
    const { type, ...noType } = link();
    const r = items([noType]);
    expect(r.fields.items).toEqual([link()]);
    expect(r.changed).toBe(true);
    expect(r.lossy).toBe(false);
    expect(r.droppedCount).toBe(0);
  });

  it.each(['banana', 5, ''])('normalize: items[*] unknown type %j is lossy and dropped', (bad) => {
    const r = items([link(), link({ id: 'x', type: bad })]);
    expect(r.fields.items).toEqual([link()]);
    expect(r.lossy).toBe(true);
    expect(r.changed).toBe(true);
    expect(r.droppedCount).toBe(1);
    expect(r.notes).toContain('items.unknown-type');
  });

  it('normalize: unknown type inside a folder is dropped from the folder, lossy', () => {
    const r = items([folder({ children: [link({ id: 'c1' }), { id: 'c2', type: 'banana' }] })]);
    expect(r.fields.items[0].children).toEqual([link({ id: 'c1' })]);
    expect(r.lossy).toBe(true);
    expect(r.droppedCount).toBe(1);
  });

  // Stage-1 ruling (controller), spec §17: null type == missing type.
  it('normalize: items[*] null type is changed (treated as link), not lossy', () => {
    const r = items([link({ type: null })]);
    expect(r.fields.items).toEqual([link()]);
    expect(r.changed).toBe(true);
    expect(r.lossy).toBe(false);
    expect(r.droppedCount).toBe(0);
  });

  it.each([['missing', undefined], ['number', 7], ['empty', '']])(
    'normalize: items[*] id %s is changed (regenerated), not lossy', (_label, badId) => {
      const entry = link();
      if (badId === undefined) delete entry.id; else entry.id = badId;
      const r = items([entry]);
      expect(typeof r.fields.items[0].id).toBe('string');
      expect(r.fields.items[0].id).not.toBe('');
      expect(r.changed).toBe(true);
      expect(r.lossy).toBe(false);
      expect(r.droppedCount).toBe(0);
    },
  );

  it('duplicate item ids are regenerated for the later occurrence only', () => {
    const r = items([link({ id: 'dup', name: 'first' }), link({ id: 'dup', name: 'second' })]);
    expect(r.fields.items[0].id).toBe('dup');
    expect(r.fields.items[1].id).not.toBe('dup');
    expect(r.fields.items[1].name).toBe('second');
    expect(r.changed).toBe(true);
    expect(r.lossy).toBe(false);
  });

  it('duplicate ids are detected across folder boundaries', () => {
    const r = items([link({ id: 'dup' }), folder({ children: [link({ id: 'dup' })] })]);
    expect(r.fields.items[0].id).toBe('dup');
    expect(r.fields.items[1].children[0].id).not.toBe('dup');
    const ids = [r.fields.items[0].id, r.fields.items[1].id, r.fields.items[1].children[0].id];
    expect(new Set(ids).size).toBe(3);
  });

  it('an unrelated dropped entry does not reserve its id', () => {
    const r = items([{ id: 'same', type: 'banana' }, link({ id: 'same' })]);
    expect(r.fields.items).toEqual([link({ id: 'same' })]);
  });

  it('generated ids are not deterministic across two normalizations (documented rule)', () => {
    const { id, ...noId } = link();
    const a = items([noId]).fields.items[0].id;
    const b = items([noId]).fields.items[0].id;
    expect(a).not.toBe(b);
  });

  it('normalize: items[*] name non-string is changed via String(name ?? "")', () => {
    const r = items([link({ name: 5 }), link({ id: 'l2', name: null }), link({ id: 'l3', name: undefined })]);
    expect(r.fields.items.map((i) => i.name)).toEqual(['5', '', '']);
    expect(r.changed).toBe(true);
    expect(r.lossy).toBe(false);
  });

  it('normalize: link with non-empty children is lossy and children are removed', () => {
    const r = items([link({ children: [link({ id: 'c' })] })]);
    expect('children' in r.fields.items[0]).toBe(false);
    expect(r.lossy).toBe(true);
    expect(r.changed).toBe(true);
    expect(r.droppedCount).toBe(1);
    expect(r.notes).toContain('items.link-children');
  });

  it.each([['empty array', []], ['non-array', 'oops']])(
    'normalize: link with %s children is changed, not lossy', (_label, children) => {
      const r = items([link({ children })]);
      expect('children' in r.fields.items[0]).toBe(false);
      expect(r.changed).toBe(true);
      expect(r.lossy).toBe(false);
      expect(r.droppedCount).toBe(0);
    },
  );

  it('normalize: folder with non-array children is changed to []', () => {
    const { children, ...bare } = folder();
    for (const entry of [bare, { ...bare, children: 'x' }, { ...bare, children: null }]) {
      const r = items([entry]);
      expect(r.fields.items[0].children).toEqual([]);
      expect(r.changed).toBe(true);
      expect(r.lossy).toBe(false);
    }
  });

  it('normalize: weather with non-finite lat/lon (or no city) is lossy and dropped', () => {
    const bad = [
      weather({ city: { name: 'X', lat: 'a', lon: 2 } }),
      weather({ city: { name: 'X', lat: 1, lon: NaN } }),
      weather({ city: { name: 'X', lat: Infinity, lon: 2 } }),
      weather({ city: { name: 'X', lat: 1 } }),
      weather({ city: null }),
      (() => { const w = weather(); delete w.city; return w; })(),
    ];
    for (const entry of bad) {
      const r = items([link(), entry]);
      expect(r.fields.items).toEqual([link()]);
      expect(r.lossy).toBe(true);
      expect(r.droppedCount).toBe(1);
      expect(r.notes).toContain('items.weather-city');
    }
  });

  it('normalize: valid weather is untouched', () => {
    const r = items([weather()]);
    expect(r.fields.items).toEqual([weather()]);
    expect(r.changed).toBe(false);
    expect(r.lossy).toBe(false);
  });

  it('normalize: weather children are removed, changed only', () => {
    for (const children of [[], [link({ id: 'c' })], 'x']) {
      const r = items([weather({ children })]);
      expect('children' in r.fields.items[0]).toBe(false);
      expect(r.changed).toBe(true);
      expect(r.lossy).toBe(false);
      expect(r.droppedCount).toBe(0);
    }
  });

  it('normalize: invalid size and non-1x1 folder children are changed via size authority', () => {
    const r = items([
      link({ size: '9x9' }),
      link({ id: 'l2', size: undefined }),
      folder({ children: [link({ id: 'c', size: '2x2' })] }),
    ]);
    expect(r.fields.items[0].size).toBe('1x1');
    expect(r.fields.items[1].size).toBe('1x1');
    expect(r.fields.items[2].children[0].size).toBe('1x1');
    expect(r.changed).toBe(true);
    expect(r.lossy).toBe(false);
  });

  it('normalize: valid large size at top level is untouched', () => {
    const r = items([link({ size: '2x2' })]);
    expect(r.fields.items[0].size).toBe('2x2');
    expect(r.changed).toBe(false);
  });

  it('normalize: unknown additional properties are kept and not counted', () => {
    const entry = link({ futureField: { deep: [1, 2] }, folder_hint: 'x' });
    const folderEntry = folder({ id: 'f', futureFolder: true, children: [link({ id: 'c', extra: 1 })] });
    const r = items([entry, folderEntry]);
    expect(r.fields.items).toEqual([entry, folderEntry]);
    expect(r.changed).toBe(false);
    expect(r.lossy).toBe(false);
  });

  it('clean default data is neither changed nor lossy', () => {
    const r = items(N.getDefaultData());
    expect(r.fields.items).toEqual(N.getDefaultData());
    expect(r.changed).toBe(false);
    expect(r.lossy).toBe(false);
    expect(r.droppedCount).toBe(0);
    expect(r.notes).toEqual([]);
  });

  it('normalize is stable on its own output', () => {
    const first = items([
      { type: 'link', name: 3, size: '9x9' },
      folder({ children: [link({ id: 'c', size: '2x4' })] }),
      { id: 'zz', type: 'banana' },
    ]);
    const second = N.normalize(first.fields, 'local');
    expect(second.changed).toBe(false);
    expect(second.lossy).toBe(false);
    expect(second.fields).toEqual(first.fields);
  });
});

describe('normalize: engines', () => {
  const eng = (over = {}) => ({ id: 'e1', name: 'E', url: 'https://e.test/?q=%s', ...over });

  it('normalize: engines not an array is lossy: [] locally, undefined from cloud', () => {
    const local = N.normalize({ engines: 'x' }, 'local');
    expect(local.fields.engines).toEqual([]);
    expect(local.lossy).toBe(true);
    expect(local.droppedCount).toBe(1);
    const cloud = N.normalize({ engines: { a: 1 } }, 'cloud');
    expect(cloud.fields.engines).toBeUndefined();
    expect(cloud.lossy).toBe(true);
    expect(cloud.droppedCount).toBe(1);
  });

  it('normalize: valid engines are untouched, unknown properties kept', () => {
    const list = [eng(), eng({ id: 'e2', custom: true })];
    const r = N.normalize({ engines: list }, 'local');
    expect(r.fields.engines).toEqual(list);
    expect(r.changed).toBe(false);
    expect(r.lossy).toBe(false);
  });

  it.each([
    ['non-object', 'x'],
    ['null', null],
    ['id missing', { name: 'E', url: 'u' }],
    ['id empty', eng({ id: '' })],
    ['name not a string', eng({ name: 4 })],
    ['name empty', eng({ name: '' })],
    ['url not a string', eng({ url: null })],
    ['url empty', eng({ url: '' })],
  ])('normalize: engines[*] %s is lossy and dropped', (_label, bad) => {
    const r = N.normalize({ engines: [eng(), bad] }, 'local');
    expect(r.fields.engines).toEqual([eng()]);
    expect(r.lossy).toBe(true);
    expect(r.changed).toBe(true);
    expect(r.droppedCount).toBe(1);
  });

  it('normalize: engines[*] duplicate id is lossy, the later one is dropped', () => {
    const r = N.normalize({ engines: [eng({ name: 'first' }), eng({ name: 'second' })] }, 'local');
    expect(r.fields.engines).toEqual([eng({ name: 'first' })]);
    expect(r.lossy).toBe(true);
    expect(r.droppedCount).toBe(1);
  });
});

describe('normalize: selected_engine', () => {
  it.each([['number', 3], ['empty string', ''], ['object', {}]])(
    'normalize: selected_engine %s is changed to google, not lossy', (_label, bad) => {
      const r = N.normalize({ selected_engine: bad }, 'local');
      expect(r.fields.selected_engine).toBe('google');
      expect(r.changed).toBe(true);
      expect(r.lossy).toBe(false);
    },
  );

  // Stage-1 ruling (controller), spec §17: invalid cloud scalars are "no opinion".
  it.each([['number', 3], ['empty string', ''], ['object', {}]])(
    'normalize: cloud selected_engine %s is undefined, changed but not lossy', (_label, bad) => {
      const r = N.normalize({ selected_engine: bad }, 'cloud');
      expect(r.fields.selected_engine).toBeUndefined();
      expect(r.changed).toBe(true);
      expect(r.lossy).toBe(false);
      expect(r.droppedCount).toBe(0);
    },
  );

  it('normalize: a valid selected_engine is untouched', () => {
    const r = N.normalize({ selected_engine: 'bing' }, 'local');
    expect(r.fields.selected_engine).toBe('bing');
    expect(r.changed).toBe(false);
  });
});

describe('normalize: clocks', () => {
  const clock = (over = {}) => ({ id: 'c1', tz: 'Asia/Tokyo', key: 'tokyo', ...over });

  it('normalize: clocks not an array is lossy: [] locally, undefined from cloud', () => {
    const local = N.normalize({ clocks: 'x' }, 'local');
    expect(local.fields.clocks).toEqual([]);
    expect(local.lossy).toBe(true);
    expect(local.droppedCount).toBe(1);
    const cloud = N.normalize({ clocks: 5 }, 'cloud');
    expect(cloud.fields.clocks).toBeUndefined();
    expect(cloud.lossy).toBe(true);
    expect(cloud.droppedCount).toBe(1);
  });

  it('normalize: clocks [] is untouched (P10: empty is a legal state)', () => {
    const r = N.normalize({ clocks: [] }, 'local');
    expect(r.fields.clocks).toEqual([]);
    expect(r.changed).toBe(false);
    expect(r.lossy).toBe(false);
  });

  it.each([
    ['non-object', 'x'],
    ['null', null],
    ['tz missing', { id: 'c2', key: 'tokyo' }],
    ['tz not a string', { id: 'c2', tz: 5 }],
    ['tz empty', { id: 'c2', tz: '' }],
  ])('normalize: clocks[*] %s is lossy and dropped', (_label, bad) => {
    const r = N.normalize({ clocks: [clock(), bad] }, 'local');
    expect(r.fields.clocks).toEqual([clock()]);
    expect(r.lossy).toBe(true);
    expect(r.changed).toBe(true);
    expect(r.droppedCount).toBe(1);
  });

  it('normalize: clocks[*] legacy { tz, city } shape is migrated, changed only', () => {
    const r = N.normalize({ clocks: [{ id: 'c1', tz: 'Asia/Tokyo', city: '东京' }] }, 'local');
    expect(r.fields.clocks).toEqual([{ id: 'c1', tz: 'Asia/Tokyo', key: 'tokyo' }]);
    expect(r.changed).toBe(true);
    expect(r.lossy).toBe(false);
  });

  it('normalize: legacy clock with an unknown tz keeps its city label untouched', () => {
    const entry = { id: 'c1', tz: 'Etc/Nowhere', city: 'Nowhere' };
    const r = N.normalize({ clocks: [entry] }, 'local');
    expect(r.fields.clocks).toEqual([entry]);
    expect(r.changed).toBe(false);
  });

  it('normalize: clocks[*] missing id is changed (generated)', () => {
    const { id, ...noId } = clock();
    const r = N.normalize({ clocks: [noId] }, 'local');
    expect(typeof r.fields.clocks[0].id).toBe('string');
    expect(r.fields.clocks[0].id).not.toBe('');
    expect(r.fields.clocks[0].tz).toBe('Asia/Tokyo');
    expect(r.changed).toBe(true);
    expect(r.lossy).toBe(false);
  });

  it('normalize: a valid clock with extra properties is untouched', () => {
    const entry = clock({ future: 1 });
    const r = N.normalize({ clocks: [entry] }, 'local');
    expect(r.fields.clocks).toEqual([entry]);
    expect(r.changed).toBe(false);
  });
});

describe('normalize: grid_columns', () => {
  it.each([['string', 'abc'], ['NaN', NaN], ['Infinity', Infinity], ['object', {}]])(
    'normalize: grid_columns %s is changed to 8, not lossy', (_label, bad) => {
      const r = N.normalize({ grid_columns: bad }, 'local');
      expect(r.fields.grid_columns).toBe(8);
      expect(r.changed).toBe(true);
      expect(r.lossy).toBe(false);
    },
  );

  it.each([[3, 6], [99, 12], [-5, 6], [8.7, 8]])(
    'normalize: grid_columns %s is changed (clamped) to %s', (input, expected) => {
      const r = N.normalize({ grid_columns: input }, 'local');
      expect(r.fields.grid_columns).toBe(expected);
      expect(r.changed).toBe(true);
      expect(r.lossy).toBe(false);
    },
  );

  // Stage-1 ruling (controller), spec §17: invalid cloud scalars are "no opinion".
  it.each([['string', 'abc'], ['NaN', NaN], ['Infinity', Infinity], ['object', {}], ['empty string', '']])(
    'normalize: cloud grid_columns %s is undefined, changed but not lossy', (_label, bad) => {
      const r = N.normalize({ grid_columns: bad }, 'cloud');
      expect(r.fields.grid_columns).toBeUndefined();
      expect(r.changed).toBe(true);
      expect(r.lossy).toBe(false);
      expect(r.droppedCount).toBe(0);
    },
  );

  it('normalize: cloud grid_columns out of range still clamps (changed)', () => {
    const r = N.normalize({ grid_columns: 99 }, 'cloud');
    expect(r.fields.grid_columns).toBe(12);
    expect(r.changed).toBe(true);
    expect(r.lossy).toBe(false);
  });

  // Stage-1 ruling (controller), spec §17: numeric strings parse like the old clamp.
  it.each([['9', 9], [' 10 ', 10], ['3', 6], ['99', 12], ['8', 8]])(
    'normalize: grid_columns string %j is parsed to %s and counts as changed', (input, expected) => {
      for (const origin of ['local', 'cloud']) {
        const r = N.normalize({ grid_columns: input }, origin);
        expect(r.fields.grid_columns).toBe(expected);
        expect(r.changed).toBe(true);
        expect(r.lossy).toBe(false);
      }
    },
  );

  it.each([6, 8, 9, 12])('normalize: grid_columns %s in range is untouched', (v) => {
    const r = N.normalize({ grid_columns: v }, 'cloud');
    expect(r.fields.grid_columns).toBe(v);
    expect(r.changed).toBe(false);
  });
});

describe('normalize: purity and bookkeeping', () => {
  it('normalize does not mutate its input', () => {
    const raw = deepFreeze({
      items: [
        { type: 'banana', id: 'b' },
        { name: 3, children: [{ id: 'x' }], size: '9x9' },
        { id: 'f', type: 'folder', children: [{ id: 'k', type: 'link', size: '2x2', children: [{ id: 'z' }] }] },
        { id: 'w', type: 'weather', children: [], city: { lat: 1, lon: 2 } },
        'junk',
      ],
      engines: [{ id: 'e', name: 'E', url: 'u' }, { id: 'e', name: 'dup', url: 'u' }, null],
      selected_engine: 7,
      clocks: [{ id: 'c', tz: 'Asia/Tokyo', city: 'x' }, { tz: 'Asia/Seoul' }, 'bad'],
      grid_columns: 99,
    });
    const before = JSON.stringify(raw);
    for (const origin of ['local', 'cloud', 'migration']) {
      expect(() => N.normalize(raw, origin)).not.toThrow();
    }
    expect(JSON.stringify(raw)).toBe(before);
  });

  it('droppedCount adds up across fields and lossy events', () => {
    const r = N.normalize({
      items: [link(), 'junk', { id: 'x', type: 'banana' }, link({ id: 'l2', children: [link({ id: 'c' })] })],
      engines: 'bad',
      clocks: [{ tz: '' }],
    }, 'local');
    expect(r.droppedCount).toBe(5);
    expect(r.lossy).toBe(true);
    expect(r.notes).toEqual(expect.arrayContaining([
      'items.non-object', 'items.unknown-type', 'items.link-children', 'engines.not-array', 'clocks.invalid-entry',
    ]));
  });

  it('a lossy cloud payload leaves untouched fields normal and clean', () => {
    const r = N.normalize({ items: 7, selected_engine: 'bing', grid_columns: 9 }, 'cloud');
    expect(r.fields.items).toBeUndefined();
    expect(r.fields.selected_engine).toBe('bing');
    expect(r.fields.grid_columns).toBe(9);
    expect(r.droppedCount).toBe(1);
  });
});

describe('pure helpers moved from app.js', () => {
  it('getItemSize falls back to 1x1', () => {
    expect(N.getItemSize({ size: '2x4' })).toBe('2x4');
    expect(N.getItemSize({ size: 'nope' })).toBe('1x1');
  });

  it('clampMainGridColumns clamps and defaults', () => {
    expect(N.clampMainGridColumns('9')).toBe(9);
    expect(N.clampMainGridColumns(1)).toBe(6);
    expect(N.clampMainGridColumns(100)).toBe(12);
    expect(N.clampMainGridColumns('x')).toBe(8);
  });

  it('getCityKeyForTz and migrateClocks keep their semantics', () => {
    expect(N.getCityKeyForTz('Asia/Tokyo')).toBe('tokyo');
    expect(N.getCityKeyForTz('Etc/None')).toBeNull();
    expect(N.migrateClocks('x')).toBe('x');
    expect(N.migrateClocks([{ tz: 'Asia/Tokyo', city: 'T' }])).toEqual([{ tz: 'Asia/Tokyo', key: 'tokyo' }]);
  });

  it('normalizeFolderChildItemSizes forces 1x1 inside folders and reports changes', () => {
    const r = N.normalizeFolderChildItemSizes([{ id: 'f', size: '2x2', children: [{ id: 'c', size: '2x2' }] }]);
    expect(r.items[0].size).toBe('2x2');
    expect(r.items[0].children[0].size).toBe('1x1');
    expect(r.changed).toBe(true);
  });
});

describe('isPristineContent', () => {
  const pristine = () => ({
    items: N.getDefaultData(),
    engines: [],
    selected_engine: 'google',
    clocks: N.deepClone(N.DEFAULT_CLOCKS),
    grid_columns: 8,
  });

  it('is true for the canonical defaults', () => {
    expect(N.isPristineContent(pristine())).toBe(true);
  });

  it('is true for a normalized empty local record', () => {
    expect(N.isPristineContent(N.normalize({}, 'local').fields)).toBe(true);
  });

  it('treats a missing grid_columns as the default', () => {
    const f = pristine();
    delete f.grid_columns;
    expect(N.isPristineContent(f)).toBe(true);
  });

  it('pristine content matches defaults in any locale', () => {
    globalThis.I18N.setLang('zh-CN');
    const zh = pristine();
    globalThis.I18N.setLang('en');
    expect(N.isPristineContent(zh)).toBe(true);
    const en = pristine();
    globalThis.I18N.setLang('zh-CN');
    expect(N.isPristineContent(en)).toBe(true);
    expect(zh.items[2].name).not.toBe(en.items[2].name);
  });

  it('pristine is false when the default folder has a name from no locale', () => {
    const f = pristine();
    f.items[2].name = 'My tools';
    expect(N.isPristineContent(f)).toBe(false);
  });

  it('pristine is false when grid_columns is 9 or one default link renamed', () => {
    const cols = pristine();
    cols.grid_columns = 9;
    expect(N.isPristineContent(cols)).toBe(false);

    const renamed = pristine();
    renamed.items[0].name = 'GitHub!';
    expect(N.isPristineContent(renamed)).toBe(false);

    const nested = pristine();
    nested.items[2].children[1].name = 'Dribble';
    expect(N.isPristineContent(nested)).toBe(false);
  });

  it.each([
    ['an extra item', (f) => f.items.push(N.deepClone(f.items[0]))],
    ['a removed item', (f) => f.items.pop()],
    ['a resized item', (f) => { f.items[0].size = '2x2'; }],
    ['a custom engine', (f) => f.engines.push({ id: 'e', name: 'E', url: 'u' })],
    ['another selected engine', (f) => { f.selected_engine = 'bing'; }],
    ['an extra clock', (f) => f.clocks.push({ id: 'c2', tz: 'Asia/Tokyo', key: 'tokyo' })],
    ['no clocks', (f) => { f.clocks = []; }],
  ])('pristine is false with %s', (_label, mutate) => {
    const f = pristine();
    mutate(f);
    expect(N.isPristineContent(f)).toBe(false);
  });

  it('judges legacy-shaped default clocks after migration', () => {
    const f = pristine();
    f.clocks = [{ id: 'c1', tz: 'Asia/Shanghai', city: '北京' }];
    expect(N.isPristineContent(f)).toBe(true);
  });

  // Stage-1 ruling (controller), spec §17: lossy input is never pristine.
  it('pristine is false when normalizing the input is lossy', () => {
    const withJunk = pristine();
    withJunk.items.push('junk'); // dropped entry: remainder still equals the defaults
    expect(N.isPristineContent(withJunk)).toBe(false);

    const badEngines = pristine();
    badEngines.engines = 'oops';
    expect(N.isPristineContent(badEngines)).toBe(false);

    const badClock = pristine();
    badClock.clocks.push({ tz: '' });
    expect(N.isPristineContent(badClock)).toBe(false);
  });

  it('does not mutate its input', () => {
    const f = deepFreeze(pristine());
    expect(() => N.isPristineContent(f)).not.toThrow();
  });
});
