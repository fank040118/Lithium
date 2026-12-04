// Lithium data-store normalization (pure, no storage, no DOM).
//
// Single authority for: the synced field list, default data, shape/size
// normalization of synced fields and pristine (never-edited defaults)
// detection. app.js keeps thin aliases of the helpers defined here.
//
// Classic script: mounted as globalThis.LithiumNormalize so that test loaders
// using indirect eval (where top-level const is not shared across evals) see
// it too. Everything else lives inside the IIFE so it cannot collide with the
// top-level names app.js still declares.
//
// Loads after i18n.js (getDefaultData resolves the default folder name through
// the global t() at call time).
(function () {
  'use strict';

  const SYNC_FIELDS = Object.freeze(['items', 'engines', 'selected_engine', 'clocks', 'grid_columns']);

  function deepFreeze(value) {
    if (value && typeof value === 'object' && !Object.isFrozen(value)) {
      Object.freeze(value);
      for (const key of Object.keys(value)) deepFreeze(value[key]);
    }
    return value;
  }

  const DEFAULT_ENGINES = deepFreeze([
    { id: 'google',     name: 'Google',     url: 'https://www.google.com/search?q=%s' },
    { id: 'bing',       name: 'Bing',       url: 'https://www.bing.com/search?q=%s' },
    { id: 'duckduckgo', name: 'DuckDuckGo', url: 'https://duckduckgo.com/?q=%s' },
  ]);

  const TIMEZONE_CITIES = deepFreeze([
    { tz: 'Asia/Shanghai', key: 'beijing' },
    { tz: 'Asia/Tokyo', key: 'tokyo' },
    { tz: 'Asia/Seoul', key: 'seoul' },
    { tz: 'Asia/Singapore', key: 'singapore' },
    { tz: 'Asia/Hong_Kong', key: 'hongKong' },
    { tz: 'Asia/Taipei', key: 'taipei' },
    { tz: 'Asia/Kolkata', key: 'mumbai' },
    { tz: 'Asia/Dubai', key: 'dubai' },
    { tz: 'Asia/Bangkok', key: 'bangkok' },
    { tz: 'Europe/London', key: 'london' },
    { tz: 'Europe/Paris', key: 'paris' },
    { tz: 'Europe/Berlin', key: 'berlin' },
    { tz: 'Europe/Moscow', key: 'moscow' },
    { tz: 'Europe/Rome', key: 'rome' },
    { tz: 'Europe/Madrid', key: 'madrid' },
    { tz: 'America/New_York', key: 'newYork' },
    { tz: 'America/Chicago', key: 'chicago' },
    { tz: 'America/Denver', key: 'denver' },
    { tz: 'America/Los_Angeles', key: 'losAngeles' },
    { tz: 'America/Sao_Paulo', key: 'saoPaulo' },
    { tz: 'America/Vancouver', key: 'vancouver' },
    { tz: 'America/Mexico_City', key: 'mexicoCity' },
    { tz: 'Pacific/Auckland', key: 'auckland' },
    { tz: 'Australia/Sydney', key: 'sydney' },
    { tz: 'Australia/Melbourne', key: 'melbourne' },
    { tz: 'Pacific/Honolulu', key: 'honolulu' },
    { tz: 'Africa/Cairo', key: 'cairo' },
    { tz: 'Africa/Johannesburg', key: 'johannesburg' },
  ]);

  const DEFAULT_CLOCKS = deepFreeze([
    { id: 'c1', tz: 'Asia/Shanghai', key: 'beijing' },
  ]);

  const SIZES = Object.freeze(['1x1', '1x2', '2x1', '2x2', '2x4', '4x2']);

  const DEFAULT_MAIN_GRID_COLUMNS = 8;
  const MIN_MAIN_GRID_COLUMNS = 6;
  const MAX_MAIN_GRID_COLUMNS = 12;

  const ITEM_TYPES = Object.freeze(['link', 'folder', 'weather']);
  const DEFAULT_SELECTED_ENGINE = 'google';

  function generateId() {
    return Math.random().toString(36).substring(2, 11);
  }

  function deepClone(obj) {
    return JSON.parse(JSON.stringify(obj));
  }

  // Built lazily so the folder name resolves through i18n at call time (after
  // i18n.js has registered dictionaries, and in the language active right now).
  function getDefaultData() {
    return [
      { id: '1', type: 'link', name: 'GitHub', url: 'https://github.com', icon: '', size: '1x1' },
      { id: '2', type: 'link', name: 'YouTube', url: 'https://youtube.com', icon: '', size: '1x1' },
      {
        id: '3', type: 'folder', name: t('defaults.folderName'), size: '1x1', children: [
          { id: '3-1', type: 'link', name: 'Figma', url: 'https://figma.com', icon: '', size: '1x1' },
          { id: '3-2', type: 'link', name: 'Dribbble', url: 'https://dribbble.com', icon: '', size: '1x1' },
        ],
      },
    ];
  }

  // Find the i18n key for a given IANA timezone string.
  function getCityKeyForTz(tz) {
    const found = TIMEZONE_CITIES.find(entry => entry.tz === tz);
    return found ? found.key : null;
  }

  // Migrate legacy clock entries shaped as { tz, city } into { tz, key, city? }.
  // If the tz matches a known TIMEZONE_CITIES row we drop the stale `city`
  // string; otherwise we keep `city` as a fallback so the user doesn't lose
  // their label for an unknown zone. Untouched entries are returned as-is
  // (same reference), which normalize() relies on to detect a reshape.
  function migrateClocks(list) {
    if (!Array.isArray(list)) return list;
    return list.map(entry => {
      if (!entry || typeof entry !== 'object') return entry;
      if (entry.key) return entry;
      const inferredKey = getCityKeyForTz(entry.tz);
      if (inferredKey) {
        const { city, ...rest } = entry;
        return { ...rest, key: inferredKey };
      }
      return entry;
    });
  }

  function clampMainGridColumns(value) {
    // Numbers are truncated directly: parseInt would stringify 1e21 to "1e+21".
    const parsed = Number.isFinite(value) ? Math.trunc(value) : parseInt(value, 10);
    if (Number.isNaN(parsed)) return DEFAULT_MAIN_GRID_COLUMNS;
    return Math.max(MIN_MAIN_GRID_COLUMNS, Math.min(MAX_MAIN_GRID_COLUMNS, parsed));
  }

  function getItemSize(item) {
    return SIZES.includes(item.size) ? item.size : '1x1';
  }

  // The single size authority: invalid sizes become 1x1, and everything inside
  // a folder is 1x1. Never mutates its input; returns { items, changed }.
  function normalizeFolderChildItemSizes(list, insideFolder = false) {
    let changed = false;
    const normalizedItems = list.map(item => {
      let nextItem = item;
      const normalizedSize = insideFolder ? '1x1' : getItemSize(item);

      if (item.size !== normalizedSize) {
        nextItem = { ...nextItem, size: normalizedSize };
        changed = true;
      }

      if (Array.isArray(item.children)) {
        const childResult = normalizeFolderChildItemSizes(item.children, true);
        if (childResult.changed) {
          nextItem = nextItem === item ? { ...nextItem } : nextItem;
          nextItem.children = childResult.items;
          changed = true;
        }
      }

      return nextItem;
    });

    return { items: normalizedItems, changed };
  }

  // Deterministic JSON for structural comparison: sort keys of plain objects
  // recursively, keep array order, then stringify. Same algorithm as
  // firebase.js _canonicalJson (which delegates here from stage 1 Task 5).
  function canonicalJson(v) {
    const canon = (x) => {
      if (Array.isArray(x)) return x.map(canon);
      if (x !== null && typeof x === 'object') {
        const out = {};
        for (const key of Object.keys(x).sort()) out[key] = canon(x[key]);
        return out;
      }
      return x;
    };
    return JSON.stringify(canon(v));
  }

  // SHA-256 (FIPS 180-4) of a byte array, as lowercase hex. Synchronous on purpose: an upload's
  // payloadHash is taken inside the I4 block's synchronous segment (addendum A3-2), which
  // crypto.subtle (always asynchronous) cannot be part of. Payloads are bounded (~90 KB).
  const SHA256_K = new Uint32Array([
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
  ]);

  function sha256Hex(bytes) {
    const bitLength = bytes.length * 8;
    const padded = new Uint8Array(((bytes.length + 9 + 63) >> 6) << 6);
    padded.set(bytes);
    padded[bytes.length] = 0x80;
    const view = new DataView(padded.buffer);
    view.setUint32(padded.length - 8, Math.floor(bitLength / 0x100000000));
    view.setUint32(padded.length - 4, bitLength >>> 0);
    const h = new Uint32Array([
      0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
    ]);
    const w = new Uint32Array(64);
    const rotr = (x, n) => (x >>> n) | (x << (32 - n));
    for (let off = 0; off < padded.length; off += 64) {
      for (let i = 0; i < 16; i += 1) w[i] = view.getUint32(off + i * 4);
      for (let i = 16; i < 64; i += 1) {
        const s0 = rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >>> 3);
        const s1 = rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >>> 10);
        w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
      }
      let [a, b, c, d, e, f, g, hh] = h;
      for (let i = 0; i < 64; i += 1) {
        const t1 = (hh + (rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25)) + ((e & f) ^ (~e & g)) + SHA256_K[i] + w[i]) >>> 0;
        const t2 = ((rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22)) + ((a & b) ^ (a & c) ^ (b & c))) >>> 0;
        hh = g; g = f; f = e; e = (d + t1) >>> 0;
        d = c; c = b; b = a; a = (t1 + t2) >>> 0;
      }
      h[0] += a; h[1] += b; h[2] += c; h[3] += d; h[4] += e; h[5] += f; h[6] += g; h[7] += hh;
    }
    return Array.from(h, (x) => x.toString(16).padStart(8, '0')).join('');
  }

  // SHA-256 (hex) of the UTF-8 canonicalJson(value) (addendum A3-3): the one digest of the D12
  // exception's two sides, a quarantine backup's rawHash (store.js) and an upload's payloadHash
  // (firebase.js). Synchronous (see sha256Hex).
  function sha256Canonical(value) {
    return sha256Hex(new TextEncoder().encode(canonicalJson(value)));
  }

  function isPlainObject(value) {
    return !!value && typeof value === 'object' && !Array.isArray(value);
  }

  function isNonEmptyString(value) {
    return typeof value === 'string' && value !== '';
  }

  // Bookkeeping shared by one normalize() call. `events` counts every
  // reshape or loss so callers can tell whether a sub-tree was touched.
  function createContext() {
    return { events: 0, changed: false, lossy: false, droppedCount: 0, notes: [] };
  }

  function reshape(ctx) {
    ctx.events += 1;
    ctx.changed = true;
  }

  // A lossy event: data that cannot be represented was dropped (or, for a
  // cloud payload, ignored as "no opinion"). Always implies `changed`.
  function lose(ctx, note) {
    ctx.events += 1;
    ctx.changed = true;
    ctx.lossy = true;
    ctx.droppedCount += 1;
    if (!ctx.notes.includes(note)) ctx.notes.push(note);
  }

  function hasFiniteCity(city) {
    return isPlainObject(city) && Number.isFinite(city.lat) && Number.isFinite(city.lon);
  }

  // Fresh id that collides with nothing already seen.
  function freshId(seen) {
    let id = generateId();
    while (seen.has(id)) id = generateId();
    return id;
  }

  // Returns the repaired entry, or null when it must be dropped. Never mutates
  // the entry: every repair copies first. `seen` holds every id kept so far in
  // document order (pre-order, whole tree), so only the later duplicate changes.
  function normalizeItemEntry(entry, ctx, seen) {
    if (!isPlainObject(entry)) {
      lose(ctx, 'items.non-object');
      return null;
    }

    let type = entry.type;
    // Stage-1 ruling (controller), to be recorded in spec §17: a null type
    // carries no content, so it is treated like a missing one.
    if (type === undefined || type === null) {
      type = 'link';
    } else if (!ITEM_TYPES.includes(type)) {
      // §9 stage 1: unknown types are not coerced; they are dropped and the
      // loss is surfaced to the caller (quarantine + ask).
      lose(ctx, 'items.unknown-type');
      return null;
    }

    if (type === 'weather' && !hasFiniteCity(entry.city)) {
      // §8.2: numeric validation comes first, a weather item without a usable
      // location cannot be fetched or rendered.
      lose(ctx, 'items.weather-city');
      return null;
    }

    let next = entry;
    const patch = (fields) => {
      next = { ...next, ...fields };
      reshape(ctx);
    };

    if (type !== entry.type) patch({ type });

    if (!isNonEmptyString(entry.id) || seen.has(entry.id)) {
      const id = freshId(seen);
      seen.add(id);
      patch({ id });
    } else {
      seen.add(entry.id);
    }

    if (typeof entry.name !== 'string') patch({ name: String(entry.name ?? '') });

    if (type === 'link') {
      // Links never carry children; drop a stray field so it cannot be
      // resurfaced by later renders or uploads.
      if (entry.children !== undefined) {
        next = { ...next };
        delete next.children;
        if (Array.isArray(entry.children) && entry.children.length > 0) {
          lose(ctx, 'items.link-children');
        } else {
          reshape(ctx);
        }
      }
    } else if (type === 'folder') {
      if (Array.isArray(entry.children)) {
        const before = ctx.events;
        const children = normalizeItemList(entry.children, ctx, seen);
        // Keep the original array when nothing underneath changed.
        if (ctx.events !== before) next = { ...next, children };
      } else {
        patch({ children: [] });
      }
    } else if (entry.children !== undefined) {
      // weather: a children field has no meaning.
      next = { ...next };
      delete next.children;
      reshape(ctx);
    }

    return next;
  }

  function normalizeItemList(list, ctx, seen) {
    const out = [];
    for (const entry of list) {
      const item = normalizeItemEntry(entry, ctx, seen);
      if (item !== null) out.push(item);
    }
    return out;
  }

  function normalizeItems(list, ctx) {
    const shaped = normalizeItemList(list, ctx, new Set());
    const sized = normalizeFolderChildItemSizes(shaped);
    if (sized.changed) reshape(ctx);
    return sized.items;
  }

  function normalizeEngines(list, ctx) {
    const seen = new Set();
    const out = [];
    for (const entry of list) {
      const valid = isPlainObject(entry)
        && isNonEmptyString(entry.id) && isNonEmptyString(entry.name) && isNonEmptyString(entry.url);
      if (!valid) {
        lose(ctx, 'engines.invalid-entry');
      } else if (seen.has(entry.id)) {
        lose(ctx, 'engines.duplicate-id');
      } else {
        seen.add(entry.id);
        out.push(entry);
      }
    }
    return out;
  }

  function normalizeClocks(list, ctx) {
    const valid = [];
    for (const entry of list) {
      if (isPlainObject(entry) && isNonEmptyString(entry.tz)) valid.push(entry);
      else lose(ctx, 'clocks.invalid-entry');
    }
    const migrated = migrateClocks(valid);
    return migrated.map((entry, i) => {
      let next = entry;
      if (next !== valid[i]) reshape(ctx);
      if (!isNonEmptyString(next.id)) {
        next = { ...next, id: generateId() };
        reshape(ctx);
      }
      return next;
    });
  }

  // Normalizes the five synced fields of `raw` for the given origin
  // ('local' | 'cloud' | 'migration') according to the lossy-classification
  // table (overview P1). Pure with respect to its input and to external state;
  // NOT deterministic: missing or duplicate ids are filled with random ones, so
  // two calls on the same raw may differ in those ids.
  //
  // Missing field (undefined or null): cloud -> undefined ("no opinion", caller keeps its local
  // value); local/migration -> the canonical default.
  // Wrong-typed array field: lossy; cloud -> undefined, otherwise [].
  function normalize(raw, origin) {
    // A stored/cloud null carries no content, so it is treated exactly like a
    // missing field (nothing is dropped, hence not lossy).
    const src = {};
    if (isPlainObject(raw)) {
      for (const name of SYNC_FIELDS) src[name] = raw[name] === null ? undefined : raw[name];
    }
    const cloud = origin === 'cloud';
    const ctx = createContext();
    const fields = {};

    function arrayField(name, normalizeList, makeDefault) {
      const value = src[name];
      if (value === undefined) {
        fields[name] = cloud ? undefined : makeDefault();
      } else if (!Array.isArray(value)) {
        lose(ctx, `${name}.not-array`);
        fields[name] = cloud ? undefined : [];
      } else {
        fields[name] = normalizeList(value, ctx);
      }
    }

    arrayField('items', normalizeItems, getDefaultData);
    arrayField('engines', normalizeEngines, () => []);

    if (src.selected_engine === undefined) {
      fields.selected_engine = cloud ? undefined : DEFAULT_SELECTED_ENGINE;
    } else if (!isNonEmptyString(src.selected_engine)) {
      // Stage-1 ruling (controller), to be recorded in spec §17: an invalid
      // cloud scalar is "no opinion" (undefined), changed but not lossy.
      fields.selected_engine = cloud ? undefined : DEFAULT_SELECTED_ENGINE;
      reshape(ctx);
    } else {
      fields.selected_engine = src.selected_engine;
    }

    arrayField('clocks', normalizeClocks, () => deepClone(DEFAULT_CLOCKS));

    if (src.grid_columns === undefined) {
      fields.grid_columns = cloud ? undefined : DEFAULT_MAIN_GRID_COLUMNS;
    } else {
      // Stage-1 ruling (controller), to be recorded in spec §17: numeric
      // strings are parsed like the old clampMainGridColumns (parseInt, then
      // clamp) and count as changed; anything still not finite is an invalid
      // scalar: cloud -> undefined ("no opinion"), otherwise the default 8.
      let value = src.grid_columns;
      if (typeof value === 'string') {
        value = parseInt(value, 10);
        reshape(ctx);
      }
      if (!Number.isFinite(value)) {
        fields.grid_columns = cloud ? undefined : DEFAULT_MAIN_GRID_COLUMNS;
        reshape(ctx);
      } else {
        const clamped = clampMainGridColumns(value);
        if (clamped !== value) reshape(ctx);
        fields.grid_columns = clamped;
      }
    }

    return {
      fields,
      changed: ctx.changed,
      lossy: ctx.lossy,
      droppedCount: ctx.droppedCount,
      notes: ctx.notes,
    };
  }

  // Overview P3: after normalization the content equals the factory defaults.
  // The default folder name is accepted in every registered language, so a
  // language switch never turns untouched defaults into "edited" data.
  // Stage-1 ruling (controller), to be recorded in spec §17: input whose
  // normalization is lossy is never pristine, so "pristine" can never license
  // silently overwriting data that held unrecognized entries.
  function isPristineContent(fields) {
    const normalized = normalize(fields, 'local');
    if (normalized.lossy) return false;
    const f = normalized.fields;

    const expectedItems = getDefaultData();
    const expectedFolder = expectedItems.find(item => item.id === '3');
    const actualFolder = Array.isArray(f.items) ? f.items.find(item => item && item.id === '3') : null;
    const folderNames = globalThis.I18N && typeof globalThis.I18N.translationsOf === 'function'
      ? globalThis.I18N.translationsOf('defaults.folderName')
      : [];
    if (expectedFolder && actualFolder && folderNames.includes(actualFolder.name)) {
      expectedFolder.name = actualFolder.name;
    }

    return canonicalJson(f.items) === canonicalJson(expectedItems)
      && canonicalJson(f.engines) === canonicalJson([])
      && f.selected_engine === DEFAULT_SELECTED_ENGINE
      && canonicalJson(f.clocks) === canonicalJson(migrateClocks(DEFAULT_CLOCKS))
      && f.grid_columns === DEFAULT_MAIN_GRID_COLUMNS;
  }

  globalThis.LithiumNormalize = Object.freeze({
    SYNC_FIELDS,
    DEFAULT_ENGINES,
    DEFAULT_CLOCKS,
    TIMEZONE_CITIES,
    SIZES,
    MIN_MAIN_GRID_COLUMNS,
    MAX_MAIN_GRID_COLUMNS,
    DEFAULT_MAIN_GRID_COLUMNS,
    getDefaultData,
    getCityKeyForTz,
    migrateClocks,
    clampMainGridColumns,
    getItemSize,
    normalizeFolderChildItemSizes,
    generateId,
    deepClone,
    normalize,
    canonicalJson,
    sha256Hex,
    sha256Canonical,
    isPristineContent,
  });
})();
