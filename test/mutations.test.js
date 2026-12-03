import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createMockChromeStorage } from './helpers/mockChromeStorage.js';
import { loadStoreModule, unloadStoreModule } from './helpers/loadStoreModule.js';
import { bootV2, link, record } from './helpers/storeV2.js';
import { readFileSync } from 'node:fs';
import path from 'node:path';

// Stage 2 Task 10: LithiumMutations, the app-domain mutators (spec §4.7, D13). Each builder returns
// mutator(draft, ctx): it finds its target by id, changes only the named fields, and answers
// { abort } when the target is gone. These tests exercise the pure functions on a plain draft
// ("preserves a concurrent change" simulates the other page's edit by editing the draft first,
// which is what a commit's locked read hands the mutator), plus one real commit round trip.

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const M = () => globalThis.LithiumMutations;

function load() {
  loadStoreModule({ storage: createMockChromeStorage().storage });
  (0, eval)(readFileSync(path.join(ROOT, 'mutations.js'), 'utf8'));
}

const folder = (id, children = [], over = {}) => ({ id, type: 'folder', name: id, size: '1x1', children, ...over });
const draftOf = (over = {}) => ({
  items: [link({ id: 'a' }), link({ id: 'b' }), folder('f', [link({ id: 'c' })])],
  engines: [{ id: 'e1', name: 'E1', url: 'https://e1.test/?q=%s' }],
  selected_engine: 'google',
  clocks: [{ id: 'k1', tz: 'Asia/Tokyo', key: 'tokyo' }],
  grid_columns: 6,
  ...over,
});
const apply = (mutator, draft) => ({ verdict: mutator(draft, { rev: 1, cid: 'c1' }), draft });
const ids = (list) => list.map((i) => i.id);

beforeEach(load);
afterEach(() => {
  delete globalThis.LithiumMutations;
  unloadStoreModule();
  vi.restoreAllMocks();
});

describe('tree helpers (moved from app.js)', () => {
  it('findItem searches nested children and returns null when absent', () => {
    const d = draftOf();
    expect(M().findItem(d.items, 'c').id).toBe('c');
    expect(M().findItem(d.items, 'nope')).toBeNull();
  });

  it('removeItem removes and returns the nested item, null when absent', () => {
    const d = draftOf();
    expect(M().removeItem(d.items, 'c').id).toBe('c');
    expect(d.items[2].children).toEqual([]);
    expect(M().removeItem(d.items, 'nope')).toBeNull();
  });

  it('insertOrCombineItem before / after / combine (folder target, link target, folder item)', () => {
    const d = draftOf();
    expect(M().insertOrCombineItem(d.items, 'b', 'before', link({ id: 'x' }))).toBe(true);
    expect(ids(d.items)).toEqual(['a', 'x', 'b', 'f']);
    expect(M().insertOrCombineItem(d.items, 'b', 'after', link({ id: 'y' }))).toBe(true);
    expect(ids(d.items)).toEqual(['a', 'x', 'b', 'y', 'f']);
    expect(M().insertOrCombineItem(d.items, 'f', 'combine', link({ id: 'z' }))).toBe(true);
    expect(ids(d.items[4].children)).toEqual(['c', 'z']);
    expect(M().insertOrCombineItem(d.items, 'a', 'combine', link({ id: 'w' }))).toBe(true);
    expect(d.items[0].type).toBe('folder');
    expect(ids(d.items[0].children)).toEqual(['a', 'w']);
    expect(M().insertOrCombineItem(d.items, 'b', 'combine', folder('g'))).toBe(true);
    expect(ids(d.items)).toContain('g');
    expect(M().insertOrCombineItem(d.items, 'nope', 'before', link({ id: 'q' }))).toBe(false);
  });
});

describe('setItemFields', () => {
  it('changes only the patched fields of the item with that id (also nested)', () => {
    const d = draftOf();
    const { verdict } = apply(M().setItemFields('c', { name: 'New', url: 'https://n.test' }), d);
    expect(verdict).toBeUndefined();
    expect(d.items[2].children[0]).toMatchObject({ id: 'c', name: 'New', url: 'https://n.test', size: '1x1' });
  });

  it('a patch value of undefined removes the field', () => {
    const d = draftOf({ items: [link({ id: 'a', icon: 'data:x' })] });
    apply(M().setItemFields('a', { icon: undefined }), d);
    expect('icon' in d.items[0]).toBe(false);
  });

  it('aborts target-missing when the id is gone', () => {
    const d = draftOf();
    const before = JSON.stringify(d);
    expect(apply(M().setItemFields('nope', { name: 'x' }), d).verdict).toEqual({ abort: 'target-missing' });
    expect(JSON.stringify(d)).toBe(before);
  });

  it('refuses a patch that would rewrite id or children (programming error)', () => {
    expect(() => M().setItemFields('a', { id: 'z' })).toThrow(TypeError);
    expect(() => M().setItemFields('a', { children: [] })).toThrow(TypeError);
    expect(() => M().setItemFields('a', null)).toThrow(TypeError);
  });

  it('preserves a concurrent change to another item or field', () => {
    const d = draftOf();
    d.items[1].name = 'renamed elsewhere'; // other page: another item
    d.items[0].size = '2x2'; // other page: another field of the same item
    d.selected_engine = 'bing'; // other page: another field of the data
    apply(M().setItemFields('a', { name: 'mine' }), d);
    expect(d.items[0]).toMatchObject({ name: 'mine', size: '2x2' });
    expect(d.items[1].name).toBe('renamed elsewhere');
    expect(d.selected_engine).toBe('bing');
  });
});

describe('addItem', () => {
  it('appends to the top level by default, copying the item', () => {
    const d = draftOf();
    const item = link({ id: 'n' });
    apply(M().addItem(item), d);
    expect(ids(d.items)).toEqual(['a', 'b', 'f', 'n']);
    expect(d.items[3]).not.toBe(item);
  });

  it('appends into the folder given by parentId', () => {
    const d = draftOf();
    apply(M().addItem(link({ id: 'n' }), { parentId: 'f' }), d);
    expect(ids(d.items[2].children)).toEqual(['c', 'n']);
  });

  it('parentId missing or not a folder aborts parent-missing', () => {
    expect(apply(M().addItem(link({ id: 'n' }), { parentId: 'nope' }), draftOf()).verdict).toEqual({ abort: 'parent-missing' });
    expect(apply(M().addItem(link({ id: 'n' }), { parentId: 'a' }), draftOf()).verdict).toEqual({ abort: 'parent-missing' });
  });

  it('inserts relative to targetId with before / after / combine', () => {
    const d = draftOf();
    apply(M().addItem(link({ id: 'n1' }), { targetId: 'b', action: 'before' }), d);
    apply(M().addItem(link({ id: 'n2' }), { targetId: 'b', action: 'after' }), d);
    apply(M().addItem(link({ id: 'n3' }), { targetId: 'f', action: 'combine' }), d);
    expect(ids(d.items)).toEqual(['a', 'n1', 'b', 'n2', 'f']);
    expect(ids(d.items[4].children)).toEqual(['c', 'n3']);
  });

  it('inserts relative to targetId inside the parent folder', () => {
    const d = draftOf();
    apply(M().addItem(link({ id: 'n' }), { parentId: 'f', targetId: 'c', action: 'before' }), d);
    expect(ids(d.items[2].children)).toEqual(['n', 'c']);
  });

  it('targetId missing aborts target-missing and leaves the draft as it was', () => {
    const d = draftOf();
    const before = JSON.stringify(d);
    expect(apply(M().addItem(link({ id: 'n' }), { targetId: 'nope', action: 'after' }), d).verdict).toEqual({ abort: 'target-missing' });
    expect(JSON.stringify(d)).toBe(before);
  });

  it('an unknown action is refused when building the mutator (it would drop the item)', () => {
    expect(() => M().addItem(link({ id: 'n' }), { targetId: 'a', action: 'sideways' })).toThrow(TypeError);
  });

  it('preserves a concurrent change to another item or field', () => {
    const d = draftOf();
    d.items[0].name = 'renamed elsewhere';
    d.grid_columns = 4;
    apply(M().addItem(link({ id: 'n' })), d);
    expect(d.items[0].name).toBe('renamed elsewhere');
    expect(d.grid_columns).toBe(4);
  });

  // Defence in depth (rulings R-T11h, R-T12a): a re-run after a landed first add must not add a second copy.
  it('is a no-op when an item with that id is already stored, at any depth and whatever its content', () => {
    for (const [id, opts] of [['b', {}], ['c', {}], ['c', { parentId: 'f' }], ['b', { targetId: 'a', action: 'after' }]]) {
      const d = draftOf();
      const before = JSON.stringify(d);
      expect(apply(M().addItem(link({ id, name: 'other content' }), opts), d).verdict).toBeUndefined();
      expect(JSON.stringify(d)).toBe(before);
    }
  });

  it('a re-run on the draft its first run produced changes nothing', () => {
    const mutator = M().addItem(link({ id: 'n' }), { parentId: 'f' });
    const d = draftOf();
    apply(mutator, d);
    const once = JSON.stringify(d);
    apply(mutator, d);
    expect(JSON.stringify(d)).toBe(once);
    expect(ids(d.items[2].children)).toEqual(['c', 'n']);
  });
});

describe('removeItemById', () => {
  it('removes the item (also nested, with its children)', () => {
    const d = draftOf();
    apply(M().removeItemById('c'), d);
    expect(d.items[2].children).toEqual([]);
    apply(M().removeItemById('f'), d);
    expect(ids(d.items)).toEqual(['a', 'b']);
  });

  it('aborts target-missing when already gone', () => {
    expect(apply(M().removeItemById('nope'), draftOf()).verdict).toEqual({ abort: 'target-missing' });
  });

  it('preserves a concurrent change to another item or field', () => {
    const d = draftOf();
    d.items[1].name = 'renamed elsewhere';
    d.clocks = [];
    apply(M().removeItemById('a'), d);
    expect(d.items[0]).toMatchObject({ id: 'b', name: 'renamed elsewhere' });
    expect(d.clocks).toEqual([]);
  });
});

describe('moveItem / moveItemToMain', () => {
  it('moves before / after / combine into a folder, nested to top level and back', () => {
    const d = draftOf();
    apply(M().moveItem('a', 'b', 'after'), d);
    expect(ids(d.items)).toEqual(['b', 'a', 'f']);
    apply(M().moveItem('c', 'b', 'before'), d);
    expect(ids(d.items)).toEqual(['c', 'b', 'a', 'f']);
    apply(M().moveItem('a', 'f', 'combine'), d);
    expect(ids(d.items)).toEqual(['c', 'b', 'f']);
    expect(ids(d.items[2].children)).toEqual(['a']);
  });

  it('active missing or target missing aborts target-missing without changing the draft', () => {
    for (const [active, target] of [['nope', 'b'], ['a', 'nope']]) {
      const d = draftOf();
      const before = JSON.stringify(d);
      expect(apply(M().moveItem(active, target, 'before'), d).verdict).toEqual({ abort: 'target-missing' });
      expect(JSON.stringify(d)).toBe(before);
    }
  });

  it('moving a folder next to its own descendant aborts and keeps the folder (no item lost)', () => {
    const d = draftOf();
    const before = JSON.stringify(d);
    expect(apply(M().moveItem('f', 'c', 'before'), d).verdict).toEqual({ abort: 'target-missing' });
    expect(JSON.stringify(d)).toBe(before);
  });

  it('an unknown action (including move-to-main, which has its own mutator) is refused when building', () => {
    expect(() => M().moveItem('a', 'b', 'sideways')).toThrow(TypeError);
    expect(() => M().moveItem('a', 'b', 'move-to-main')).toThrow(TypeError);
  });

  it('combine of two links makes a new folder holding the target then the moved link, no id lost', () => {
    const d = draftOf();
    apply(M().moveItem('a', 'b', 'combine'), d);
    expect(d.items).toHaveLength(2);
    const made = d.items[0];
    expect(made).toMatchObject({ type: 'folder', size: '1x1' });
    expect(made.id).not.toMatch(/^(a|b|f)$/);
    expect(ids(made.children)).toEqual(['b', 'a']);
    expect(ids(d.items)).toEqual([made.id, 'f']);
  });

  it('combine onto a missing target aborts and keeps the moved link', () => {
    const d = draftOf();
    const before = JSON.stringify(d);
    expect(apply(M().moveItem('a', 'nope', 'combine'), d).verdict).toEqual({ abort: 'target-missing' });
    expect(JSON.stringify(d)).toBe(before);
  });

  it('moving an item onto itself aborts target-missing', () => {
    const d = draftOf();
    const before = JSON.stringify(d);
    expect(apply(M().moveItem('a', 'a', 'before'), d).verdict).toEqual({ abort: 'target-missing' });
    expect(JSON.stringify(d)).toBe(before);
  });

  it('moveItemToMain appends the item to the top level', () => {
    const d = draftOf();
    apply(M().moveItemToMain('c'), d);
    expect(ids(d.items)).toEqual(['a', 'b', 'f', 'c']);
    expect(d.items[2].children).toEqual([]);
  });

  it('moveItemToMain aborts target-missing when gone', () => {
    expect(apply(M().moveItemToMain('nope'), draftOf()).verdict).toEqual({ abort: 'target-missing' });
  });

  it('preserves a concurrent change to another item or field', () => {
    const d = draftOf();
    d.items[1].name = 'renamed elsewhere';
    d.selected_engine = 'bing';
    apply(M().moveItem('a', 'f', 'combine'), d);
    expect(d.items[0]).toMatchObject({ id: 'b', name: 'renamed elsewhere' });
    expect(d.selected_engine).toBe('bing');
    const d2 = draftOf();
    d2.items[0].name = 'renamed elsewhere';
    apply(M().moveItemToMain('c'), d2);
    expect(d2.items[0].name).toBe('renamed elsewhere');
  });
});

describe('setItemSize', () => {
  it('sets only the size of that item', () => {
    const d = draftOf();
    apply(M().setItemSize('a', '2x2'), d);
    expect(d.items[0]).toMatchObject({ id: 'a', size: '2x2', name: 'L' });
    expect(d.items[1].size).toBe('1x1');
  });

  it('aborts target-missing when gone', () => {
    expect(apply(M().setItemSize('nope', '2x2'), draftOf()).verdict).toEqual({ abort: 'target-missing' });
  });

  it('preserves a concurrent change to another item or field', () => {
    const d = draftOf();
    d.items[0].name = 'renamed elsewhere'; // same item, other field
    d.items[1].size = '2x1';
    apply(M().setItemSize('a', '2x2'), d);
    expect(d.items[0]).toMatchObject({ name: 'renamed elsewhere', size: '2x2' });
    expect(d.items[1].size).toBe('2x1');
  });
});

describe('engines', () => {
  it('selectEngine sets selected_engine for default and custom engines', () => {
    const d = draftOf();
    apply(M().selectEngine('bing'), d);
    expect(d.selected_engine).toBe('bing');
    apply(M().selectEngine('e1'), d);
    expect(d.selected_engine).toBe('e1');
  });

  it('selectEngine aborts target-missing for an engine another page deleted', () => {
    const d = draftOf();
    expect(apply(M().selectEngine('gone'), d).verdict).toEqual({ abort: 'target-missing' });
    expect(d.selected_engine).toBe('google');
  });

  it('addEngine appends a copy to the custom engines', () => {
    const d = draftOf();
    const engine = { id: 'e2', name: 'E2', url: 'https://e2.test/?q=%s' };
    apply(M().addEngine(engine), d);
    expect(ids(d.engines)).toEqual(['e1', 'e2']);
    expect(d.engines[1]).not.toBe(engine);
  });

  it('addEngine id guard: an engine already stored with that id is left as it is', () => {
    const d = draftOf();
    const before = JSON.stringify(d.engines);
    apply(M().addEngine({ id: 'e1', name: 'Other', url: 'https://other.test/?q=%s' }), d);
    expect(JSON.stringify(d.engines)).toBe(before);
  });

  it('deleteEngine removes the engine and leaves the selection alone when another engine is selected', () => {
    const d = draftOf({ selected_engine: 'bing' });
    apply(M().deleteEngine('e1'), d);
    expect(d.engines).toEqual([]);
    expect(d.selected_engine).toBe('bing');
  });

  it('deleteEngine of the selected engine falls back to the first available engine', () => {
    const d = draftOf({ selected_engine: 'e1' });
    apply(M().deleteEngine('e1'), d);
    expect(d.selected_engine).toBe('google');
  });

  it('deleteEngine aborts target-missing when gone (also for built-in engines)', () => {
    expect(apply(M().deleteEngine('gone'), draftOf()).verdict).toEqual({ abort: 'target-missing' });
    expect(apply(M().deleteEngine('bing'), draftOf()).verdict).toEqual({ abort: 'target-missing' });
  });

  it('preserves a concurrent change to another item or field', () => {
    const d = draftOf();
    d.engines.push({ id: 'e9', name: 'E9', url: 'https://e9.test/?q=%s' }); // other page added an engine
    d.items[0].name = 'renamed elsewhere';
    d.grid_columns = 4;
    apply(M().addEngine({ id: 'e2', name: 'E2', url: 'https://e2.test/?q=%s' }), d);
    apply(M().deleteEngine('e1'), d);
    apply(M().selectEngine('e9'), d);
    expect(ids(d.engines)).toEqual(['e9', 'e2']);
    expect(d.selected_engine).toBe('e9');
    expect(d.items[0].name).toBe('renamed elsewhere');
    expect(d.grid_columns).toBe(4);
  });
});

describe('setClocks', () => {
  const next = [{ id: 'k2', tz: 'Europe/Paris', key: 'paris' }];

  it('replaces the clocks when the precondition holds (canonical compare, key order irrelevant)', () => {
    const d = draftOf();
    const expectedPrev = [{ key: 'tokyo', tz: 'Asia/Tokyo', id: 'k1' }];
    const { verdict } = apply(M().setClocks(expectedPrev, next), d);
    expect(verdict).toBeUndefined();
    expect(d.clocks).toEqual(next);
    expect(d.clocks).not.toBe(next);
  });

  it('aborts precondition-failed when another page changed the clocks', () => {
    const d = draftOf();
    d.clocks = [{ id: 'k9', tz: 'Asia/Seoul', key: 'seoul' }];
    const before = JSON.stringify(d);
    expect(apply(M().setClocks([{ id: 'k1', tz: 'Asia/Tokyo', key: 'tokyo' }], next), d).verdict).toEqual({ abort: 'precondition-failed' });
    expect(JSON.stringify(d)).toBe(before);
  });

  it('preserves a concurrent change to another item or field', () => {
    const d = draftOf();
    d.items[0].name = 'renamed elsewhere';
    d.selected_engine = 'bing';
    apply(M().setClocks([{ id: 'k1', tz: 'Asia/Tokyo', key: 'tokyo' }], next), d);
    expect(d.items[0].name).toBe('renamed elsewhere');
    expect(d.selected_engine).toBe('bing');
  });
});

describe('setGridColumns', () => {
  it('sets grid_columns', () => {
    const d = draftOf();
    apply(M().setGridColumns(8), d);
    expect(d.grid_columns).toBe(8);
  });

  it('preserves a concurrent change to another item or field', () => {
    const d = draftOf();
    d.items[0].name = 'renamed elsewhere';
    d.clocks = [];
    apply(M().setGridColumns(8), d);
    expect(d.items[0].name).toBe('renamed elsewhere');
    expect(d.clocks).toEqual([]);
  });
});

describe('through LithiumStore.commit', () => {
  let h;
  afterEach(() => { vi.useRealTimers(); });

  it('a mutator abort writes nothing and surfaces as aborted; a field edit lands in the record', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'debug').mockImplementation(() => {});
    h = bootV2({ lithium_data: record() });
    await h.store.load();
    const miss = await h.store.commit(M().setItemFields('nope', { name: 'x' }));
    expect(miss).toMatchObject({ status: 'aborted', reason: 'target-missing' });
    const ok = await h.store.commit(M().setItemFields('l1', { name: 'Renamed' }));
    expect(ok.status).toBe('ok');
    expect(h.cs._data.lithium_data.fields.items[0]).toMatchObject({ id: 'l1', name: 'Renamed' });
  });
});

// Ruling R-T11h: only mutators whose re-run on a fresh snapshot is harmless are marked idempotent
// (the page offers "save again" after a write of unknown outcome only for those).
describe('idempotent marks', () => {
  it('marks setGridColumns, selectEngine and setClocks; never addItem (R-T12a) or addEngine (R-FIN1), the last-writer-wins item edits, moves or deletes', () => {
    expect(M().setGridColumns(9).idempotent).toBe(true);
    expect(M().selectEngine('bing').idempotent).toBe(true);
    expect(M().addEngine({ id: 'e9', name: 'E', url: 'u' }).idempotent).toBeUndefined();
    expect(M().setClocks([], []).idempotent).toBe(true);
    expect(M().addItem(link()).idempotent).toBeUndefined();
    expect(M().deleteEngine('e1').idempotent).toBeUndefined();
    expect(M().setItemFields('a', { name: 'x' }).idempotent).toBeUndefined();
    expect(M().setItemSize('a', '2x2').idempotent).toBeUndefined();
    expect(M().moveItem('a', 'b', 'after').idempotent).toBeUndefined();
    expect(M().moveItemToMain('a').idempotent).toBeUndefined();
    expect(M().removeItemById('x').idempotent).toBeUndefined();
  });
});
