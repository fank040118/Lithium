import { describe, it, expect, afterEach } from 'vitest';
import * as S from './characterization/support.js';
import { seedStoreRecords } from './helpers/seedStoreRecords.js';

// Stage 2 Task 12: the item write entries commit by item id (spec §4.7, D13), Q10 (a target gone
// elsewhere closes what is open on it, with a notice), and drag-and-drop carries expectRev. Multi-page
// cases run in the stage-0 world (real newtab scripts, real lock broker, shared storage double).

const ITEMS = [
  { id: 'l1', type: 'link', name: 'One', url: 'https://one.example/', size: '1x1' },
  { id: 'l2', type: 'link', name: 'Two', url: 'https://two.example/', size: '1x1' },
  {
    id: 'f1', type: 'folder', name: 'Folder', size: '1x1',
    children: [{ id: 'k1', type: 'link', name: 'Kid', url: 'https://kid.example/', size: '1x1' }],
  },
];

const stored = (world) => S.storedFields(world.storage.dump());
const storedItem = (world, id) => {
  const find = (list) => {
    for (const item of list) {
      if (item.id === id) return item;
      const inner = item.children ? find(item.children) : null;
      if (inner) return inner;
    }
    return null;
  };
  return find(stored(world).items);
};
const B_EDIT = "runCommit(LithiumMutations.setItemFields('l2', { name: 'EditedOnB' }))";

async function twoPages() {
  const world = S.newWorld();
  world.storage.seed(seedStoreRecords(S.docFields(ITEMS)));
  const a = await world.openPage();
  const b = await world.openPage();
  return { world, a, b };
}

// Page B's commit `code` lands right before page A's next commit reads under the lock, while A's
// mirror has not heard of it yet: the window in which a whole-list write would overwrite B's edit.
function landOnBBeforeACommits(a, b, code) {
  const real = a.window.LithiumStore;
  let armed = true;
  a.window.LithiumStore = {
    ...real,
    commit: (mutator, opts) => {
      if (!armed) return real.commit(mutator, opts);
      armed = false;
      return Promise.resolve(b.run(code)).then(() => real.commit(mutator, opts));
    },
  };
}

// Runs a UI entry on page `page` and lets every commit it started (and the events) settle.
async function settle(world, page, code) {
  await S.runSettled(world, page, code);
  await world.clock.advance(500);
}

const dragEvent = "({ preventDefault() {}, stopPropagation() {}, dataTransfer: { setData() {} }, clientX: 90, clientY: 25 })";
const RECT = '{ left: 0, top: 0, right: 100, bottom: 50, width: 100 }';
const isHidden = (page, id) => page.document.getElementById(id).classList.contains('hidden');
const toastText = (page) => page.document.getElementById('app-toast')?.textContent || '';

function openFolder(page, id) {
  page.run(`currentFolderId = '${id}'; render();`);
}

describe('item write entries keep a concurrent change to another item made on page B (spec §4.7)', () => {
  afterEach(() => S.assertWorldsClean());

  it('edit save does not overwrite a concurrent change to another item made on page B', async () => {
    const { world, a, b } = await twoPages();
    a.run("showEditModal(findItem(items, 'l1'), false); document.getElementById('edit-name').value = 'EditedOnA'");
    landOnBBeforeACommits(a, b, B_EDIT);

    await settle(world, a, 'handleSaveItem({ preventDefault() {} })');

    expect(storedItem(world, 'l1').name).toBe('EditedOnA');
    expect(storedItem(world, 'l2').name).toBe('EditedOnB');
    expect(a.run('editingItemId')).toBeNull();
  });

  it('new item does not overwrite a concurrent change to another item made on page B', async () => {
    const { world, a, b } = await twoPages();
    a.run("showEditModal(null, false); document.getElementById('edit-name').value = 'Fresh'; document.getElementById('edit-url').value = 'https://fresh.example/'");
    landOnBBeforeACommits(a, b, B_EDIT);

    await settle(world, a, 'handleSaveItem({ preventDefault() {} })');

    expect(stored(world).items.map((i) => i.name)).toEqual(['One', 'EditedOnB', 'Folder', 'Fresh']);
  });

  it('new item inside a folder does not overwrite a concurrent change to another item made on page B', async () => {
    const { world, a, b } = await twoPages();
    openFolder(a, 'f1');
    a.run("showEditModal(null, true); document.getElementById('edit-name').value = 'Kid2'; document.getElementById('edit-url').value = 'https://kid2.example/'");
    landOnBBeforeACommits(a, b, B_EDIT);

    await settle(world, a, 'handleSaveItem({ preventDefault() {} })');

    expect(storedItem(world, 'f1').children.map((i) => i.name)).toEqual(['Kid', 'Kid2']);
    expect(storedItem(world, 'l2').name).toBe('EditedOnB');
  });

  it('delete does not overwrite a concurrent change to another item made on page B', async () => {
    const { world, a, b } = await twoPages();
    a.run("openDeleteConfirm('l1')");
    landOnBBeforeACommits(a, b, B_EDIT);

    await settle(world, a, 'confirmDelete()');

    expect(stored(world).items.map((i) => i.id)).toEqual(['l2', 'f1']);
    expect(storedItem(world, 'l2').name).toBe('EditedOnB');
    expect(a.run('itemToDeleteId')).toBeNull();
  });

  it('folder rename does not overwrite a concurrent change to another item made on page B', async () => {
    const { world, a, b } = await twoPages();
    openFolder(a, 'f1');
    a.run('enterFolderRenameMode()');
    landOnBBeforeACommits(a, b, B_EDIT);

    a.run(`
      const input = document.querySelector('#folder-title .folder-name-input');
      input.value = 'Renamed';
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }));
    `);
    await world.clock.advance(1000);

    expect(storedItem(world, 'f1').name).toBe('Renamed');
    expect(storedItem(world, 'l2').name).toBe('EditedOnB');
    expect(a.document.querySelector('#folder-title .folder-name-display').textContent).toBe('Renamed');
  });

  it('size change does not overwrite a concurrent change to another item made on page B', async () => {
    const { world, a, b } = await twoPages();
    a.run("showContextMenu({ preventDefault() {}, target: document.querySelector('.grid-item-wrap[data-id=\"l1\"] .grid-item-card'), clientX: 0, clientY: 0 })");
    expect(a.run('contextTargetId')).toBe('l1');
    landOnBBeforeACommits(a, b, B_EDIT);

    await settle(world, a, "handleContextAction('size-2x2')");

    expect(storedItem(world, 'l1').size).toBe('2x2');
    expect(storedItem(world, 'l2').name).toBe('EditedOnB');
    expect(a.run('contextTargetId')).toBeNull();
  });

  it('drop onto an item does not overwrite a concurrent change to another item made on page B', async () => {
    const { world, a, b } = await twoPages();
    a.run(`handleDragStart(${dragEvent}, 'l1'); updateDragStateForTarget('l2', ${RECT}, 90, 25)`);
    landOnBBeforeACommits(a, b, B_EDIT);

    await settle(world, a, `handleDrop(${dragEvent})`);

    // The drop was planned on the rev before B's edit: stale, nothing moved, B's edit kept.
    expect(stored(world).items.map((i) => i.id)).toEqual(['l1', 'l2', 'f1']);
    expect(storedItem(world, 'l2').name).toBe('EditedOnB');
  });

  it('drop out of a folder does not overwrite a concurrent change to another item made on page B', async () => {
    const { world, a, b } = await twoPages();
    openFolder(a, 'f1');
    a.run(`handleDragStart(${dragEvent}, 'k1'); handleDragOverFolderBg(${dragEvent})`);
    landOnBBeforeACommits(a, b, B_EDIT);

    await settle(world, a, `handleDropFolderBg(${dragEvent})`);

    expect(storedItem(world, 'f1').children.map((i) => i.id)).toEqual(['k1']);
    expect(storedItem(world, 'l2').name).toBe('EditedOnB');
  });

  it('drops without a remote change move the item (the expectRev is the current rev)', async () => {
    const { world, a } = await twoPages();
    a.run(`handleDragStart(${dragEvent}, 'l1'); updateDragStateForTarget('l2', ${RECT}, 90, 25)`);
    await settle(world, a, `handleDrop(${dragEvent})`);
    expect(stored(world).items.map((i) => i.id)).toEqual(['l2', 'l1', 'f1']);

    openFolder(a, 'f1');
    a.run(`handleDragStart(${dragEvent}, 'k1'); handleDragOverFolderBg(${dragEvent})`);
    await settle(world, a, `handleDropFolderBg(${dragEvent})`);
    expect(stored(world).items.map((i) => i.id)).toEqual(['l2', 'l1', 'f1', 'k1']);
    expect(storedItem(world, 'f1').children).toEqual([]);
  });
});

describe('Q10: a target gone elsewhere (spec §4.7, §6.2)', () => {
  afterEach(() => S.assertWorldsClean());

  // Review Focus 4.
  it('save after remote delete aborts with target-missing and closes modal', async () => {
    const { world, a, b } = await twoPages();
    a.run("showEditModal(findItem(items, 'l1'), false); document.getElementById('edit-name').value = 'EditedOnA'");
    landOnBBeforeACommits(a, b, "runCommit(LithiumMutations.removeItemById('l1'))");

    const result = await S.runSettled(world, a, 'handleSaveItem({ preventDefault() {} })');
    await world.clock.advance(100);

    expect(result).toMatchObject({ status: 'aborted', reason: 'target-missing' });
    expect(storedItem(world, 'l1')).toBeNull();
    expect(stored(world).items.map((i) => i.id)).toEqual(['l2', 'f1']); // the edit is discarded, nothing re-created
    expect(isHidden(a, 'edit-overlay')).toBe(true);
    expect(a.run('editingItemId')).toBeNull();
    expect(toastText(a)).toBe(a.run("t('store.toast.targetMissing')"));
  });

  it('edit modal closes with a notice when the target is deleted elsewhere', async () => {
    const { world, a, b } = await twoPages();
    a.run("showEditModal(findItem(items, 'l1'), false)");

    await settle(world, b, "runCommit(LithiumMutations.removeItemById('l1'))");

    expect(isHidden(a, 'edit-overlay')).toBe(true);
    expect(a.run('editingItemId')).toBeNull();
    expect(toastText(a)).toBe(a.run("t('store.toast.targetMissing')"));
  });

  it('edit modal stays open when another item changes elsewhere', async () => {
    const { world, a, b } = await twoPages();
    a.run("showEditModal(findItem(items, 'l1'), false)");

    await settle(world, b, B_EDIT);

    expect(isHidden(a, 'edit-overlay')).toBe(false);
    expect(a.run('editingItemId')).toBe('l1');
    expect(toastText(a)).toBe('');
  });

  it('current folder deleted elsewhere returns to the main grid with a notice', async () => {
    const { world, a, b } = await twoPages();
    openFolder(a, 'f1');
    expect(isHidden(a, 'folder-overlay')).toBe(false);

    await settle(world, b, "runCommit(LithiumMutations.removeItemById('f1'))");

    expect(a.run('currentFolderId')).toBeNull();
    expect(isHidden(a, 'folder-overlay')).toBe(true);
    expect(toastText(a)).toBe(a.run("t('store.toast.folderDeleted')"));
  });

  it('context menu and delete confirm close when their target disappears', async () => {
    const { world, a, b } = await twoPages();
    a.run("showContextMenu({ preventDefault() {}, target: document.querySelector('.grid-item-wrap[data-id=\"l1\"] .grid-item-card'), clientX: 0, clientY: 0 })");
    expect(isHidden(a, 'context-menu')).toBe(false);

    await settle(world, b, "runCommit(LithiumMutations.removeItemById('l1'))");

    expect(isHidden(a, 'context-menu')).toBe(true);
    expect(a.run('contextTargetId')).toBeNull();
    expect(toastText(a)).toBe(a.run("t('store.toast.targetMissing')"));

    a.run("openDeleteConfirm('l2')");
    expect(isHidden(a, 'delete-overlay')).toBe(false);

    await settle(world, b, "runCommit(LithiumMutations.removeItemById('l2'))");

    expect(isHidden(a, 'delete-overlay')).toBe(true);
    expect(a.run('itemToDeleteId')).toBeNull();
  });

  it('delete confirmed after a remote delete reports target-missing and writes nothing', async () => {
    const { world, a, b } = await twoPages();
    a.run("openDeleteConfirm('l1')");
    landOnBBeforeACommits(a, b, "runCommit(LithiumMutations.removeItemById('l1'))");

    const result = await S.runSettled(world, a, 'confirmDelete()');

    expect(result).toMatchObject({ status: 'aborted', reason: 'target-missing' });
    expect(isHidden(a, 'delete-overlay')).toBe(true);
    expect(stored(world).items.map((i) => i.id)).toEqual(['l2', 'f1']);
  });
});

describe('drag and drop under remote changes (spec §4.7, §6.2)', () => {
  afterEach(() => S.assertWorldsClean());

  it('remote change during drag cancels the drag', async () => {
    const { world, a, b } = await twoPages();
    a.run(`handleDragStart(${dragEvent}, 'l1'); updateDragStateForTarget('l2', ${RECT}, 90, 25)`);
    expect(a.run('dragState')).not.toBeNull();

    await settle(world, b, B_EDIT);

    expect(a.run('dragState')).toBeNull();
    // The drop that follows the cancelled drag does nothing.
    await settle(world, a, `handleDrop(${dragEvent})`);
    expect(stored(world).items.map((i) => i.id)).toEqual(['l1', 'l2', 'f1']);
  });

  it('drop after a remote change is stale and changes nothing', async () => {
    const { world, a, b } = await twoPages();
    a.run(`handleDragStart(${dragEvent}, 'l1'); updateDragStateForTarget('l2', ${RECT}, 90, 25)`);
    landOnBBeforeACommits(a, b, B_EDIT);
    const recordBefore = () => world.storage.dump().lithium_data;

    const result = await S.runSettled(world, a, `handleDrop(${dragEvent})`);
    const after = recordBefore();
    await world.clock.advance(100);

    expect(result).toMatchObject({ status: 'stale' });
    expect(stored(world).items.map((i) => i.id)).toEqual(['l1', 'l2', 'f1']);
    expect(world.storage.dump().lithium_data).toEqual(after); // A wrote nothing after B
    expect(toastText(a)).toBe(''); // silent (ruling F22)
    expect(S.gridNames(a)).toEqual(['One', 'EditedOnB', 'Folder']); // re-rendered on what the store holds
  });
});

describe('no item entry edits the mirror in place', () => {
  afterEach(() => S.assertWorldsClean());

  // Each entry runs against a deep-frozen mirror: an in-place edit would throw (splice / push) or be
  // silently dropped, so the stored result proves the change went through a per-id mutator.
  it('every item entry commits through the store while the mirror stays frozen', async () => {
    const { world, a } = await twoPages();
    const freeze = () => a.run(`items = (function f(o) {
      Object.freeze(o);
      Object.values(o).forEach((v) => { if (v && typeof v === 'object') f(v); });
      return o;
    })(deepClone(items))`);
    const ids = () => stored(world).items.map((i) => i.id);

    freeze();
    a.run("showEditModal(findItem(items, 'l1'), false); document.getElementById('edit-name').value = 'Edited'");
    await settle(world, a, 'handleSaveItem({ preventDefault() {} })');
    expect(storedItem(world, 'l1').name).toBe('Edited');

    freeze();
    a.run("showContextMenu({ preventDefault() {}, target: document.querySelector('.grid-item-wrap[data-id=\"l1\"] .grid-item-card'), clientX: 0, clientY: 0 })");
    await settle(world, a, "handleContextAction('size-2x2')");
    expect(storedItem(world, 'l1').size).toBe('2x2');

    freeze();
    a.run(`handleDragStart(${dragEvent}, 'l1'); updateDragStateForTarget('l2', ${RECT}, 90, 25)`);
    await settle(world, a, `handleDrop(${dragEvent})`);
    expect(ids()).toEqual(['l2', 'l1', 'f1']);

    freeze();
    openFolder(a, 'f1');
    a.run("showEditModal(null, true); document.getElementById('edit-name').value = 'Kid2'; document.getElementById('edit-url').value = 'https://kid2.example/'");
    await settle(world, a, 'handleSaveItem({ preventDefault() {} })');
    expect(storedItem(world, 'f1').children.map((i) => i.name)).toEqual(['Kid', 'Kid2']);

    freeze();
    a.run(`handleDragStart(${dragEvent}, 'k1'); handleDragOverFolderBg(${dragEvent})`);
    await settle(world, a, `handleDropFolderBg(${dragEvent})`);
    expect(ids()).toEqual(['l2', 'l1', 'f1', 'k1']);

    freeze();
    a.run("openDeleteConfirm('l2')");
    await settle(world, a, 'confirmDelete()');
    expect(ids()).toEqual(['l1', 'f1', 'k1']);
  });
});
