import { describe, it, expect, vi, afterEach } from 'vitest';
import { loadFirebaseModule } from './helpers/loadFirebaseModule.js';
import { jsonResponse } from './helpers/mockFetch.js';
import { setupSignedInFirebase as setupSignedInFirebaseBase, firestoreGetRoute, firestorePatchRoute } from './helpers/setupSignedInFirebase.js';
import { canonLink } from './helpers/canonicalItems.js';

// Spec §6.5: syncFromCloud must capture revAtApply in the same synchronous
// block that assigns the in-memory state. An edit made while the landing is
// awaiting storage writes must stay dirty and be re-uploaded, never be marked
// clean by a late `_syncedRev = _editRev`.

const CLOUD_TS = '2024-06-02T00:00:00.000000000Z';
const PATCH_TS = '2024-06-03T00:00:00.000000000Z';

// Canonical fixtures (canonLink items, grid 8 on both sides): since stage 1 Task 5 firebase.js
// lands through LithiumNormalize (spec §4.6), so a reshaped value would be re-uploaded.
async function setupSignedInFirebase(fb, options) {
  const result = await setupSignedInFirebaseBase(fb, options);
  globalThis.mainGridColumns = 8;
  return result;
}

function cloudDoc(fb, items, updateTime = CLOUD_TS) {
  return {
    updateTime,
    fields: {
      items: fb._toFV(JSON.stringify(items)),
      engines: fb._toFV(JSON.stringify([])),
      selected_engine: fb._toFV('google'),
      clocks: fb._toFV(JSON.stringify([])),
      grid_columns: fb._toFV(8),
    },
  };
}

function deferred() {
  let resolve;
  const promise = new Promise((r) => { resolve = r; });
  return { promise, resolve };
}

// Suspend the landing after its data write: the first write of the baseline
// key (the landing's bookkeeping, after replace() assigned the cloud items).
// Since stage 2 Task 11 an edit cannot interleave with the data write itself
// (both hold the data lock), so "an edit during the landing" is one made while
// the landing's remaining awaits run. `reached` resolves once the landing is
// parked there; `release()` lets it finish. Every other write passes through.
function holdLandingWrite(storage) {
  const realSet = storage.storage.local.set;
  const reached = deferred();
  const gate = deferred();
  let held = false;
  storage.storage.local.set = async (values) => {
    if (!held && values && '_fb_cloud_update_time' in values) {
      held = true;
      reached.resolve();
      await gate.promise;
    }
    return realSet(values);
  };
  return { reached: reached.promise, release: () => gate.resolve() };
}

async function editDuringLanding(fb, hold) {
  await hold.reached;
  globalThis.items = [...globalThis.items, { id: 'edit-during-landing' }];
  await fb.markLocalCloudDataChanged();
  hold.release();
}

function patchRecorder() {
  const patches = [];
  const route = firestorePatchRoute(async (url, options) => {
    const body = JSON.parse(options.body);
    patches.push({ items: JSON.parse(body.fields.items.stringValue) });
    return jsonResponse(200, { updateTime: PATCH_TS });
  });
  return { patches, route };
}

afterEach(() => {
  vi.useRealTimers();
  delete globalThis.chrome;
  delete globalThis.fetch;
  delete globalThis.items;
  delete globalThis.customEngines;
  delete globalThis.selectedEngineId;
  delete globalThis.clocks;
  delete globalThis.mainGridColumns;
  delete globalThis.applyWallpaper;
  delete globalThis.applyMainGridColumns;
  delete globalThis.render;
  delete globalThis.getSelectedEngine;
  document.body.innerHTML = '';
});

describe('syncFromCloud revAtApply capture', () => {
  it("edit during a forced pull's landing stays dirty and is re-uploaded", async () => {
    vi.useFakeTimers();
    const fb = loadFirebaseModule();
    const { patches, route } = patchRecorder();
    const { storage } = await setupSignedInFirebase(fb, {
      extraRoutes: [
        firestoreGetRoute(async () => jsonResponse(200, cloudDoc(fb, [canonLink('cloud')]))),
        route,
      ],
    });
    const hold = holdLandingWrite(storage);

    const pull = fb.syncFromCloud({ mode: 'forced' });
    await editDuringLanding(fb, hold);
    await expect(pull).resolves.toBe(true);

    expect(fb._isDirty()).toBe(true);

    await vi.advanceTimersByTimeAsync(2000);
    expect(patches).toHaveLength(1);
    expect(patches[0].items).toEqual([canonLink('cloud'), { id: 'edit-during-landing' }]);
    expect(fb._isDirty()).toBe(false);
  });

  it('edit during resolve-cloud landing stays dirty', async () => {
    vi.useFakeTimers();
    const fb = loadFirebaseModule();
    const { patches, route } = patchRecorder();
    const { storage } = await setupSignedInFirebase(fb, {
      extraRoutes: [
        firestoreGetRoute(async () => jsonResponse(200, cloudDoc(fb, [canonLink('cloud')]))),
        route,
      ],
    });
    // Build a pending conflict: dirty local state that differs from the cloud.
    globalThis.items = [{ id: 'local-only' }];
    await fb.markLocalCloudDataChanged();
    vi.clearAllTimers();
    await fb.syncFromCloud();
    expect(fb.fbGetSyncConflict()).not.toBeNull();

    const hold = holdLandingWrite(storage);
    const resolve = fb.fbResolveSyncConflict('cloud');
    await editDuringLanding(fb, hold);

    await expect(resolve).resolves.toEqual({ ok: true });
    expect(fb._isDirty()).toBe(true);
    expect(fb.fbGetSyncConflict()).toBeNull();

    // The edit was made while the conflict was still pending, so its own
    // schedule was suppressed; the landing must re-queue the upload.
    await vi.advanceTimersByTimeAsync(2000);
    expect(patches).toHaveLength(1);
    expect(patches[0].items).toEqual([canonLink('cloud'), { id: 'edit-during-landing' }]);
  });

  // The cloud item is sparse on purpose: LithiumNormalize reshapes it (changed, not lossy),
  // which triggers the canonical re-upload (stage 1 Task 5: no injected sanitizer any more).
  describe('normalization resync bumps from revAtApply', () => {

    it('without an edit: synced = revAtApply, edit = revAtApply + 1', async () => {
      vi.useFakeTimers();
      const fb = loadFirebaseModule();
        const { patches, route } = patchRecorder();
      const { storage } = await setupSignedInFirebase(fb, {
        extraRoutes: [
          firestoreGetRoute(async () => jsonResponse(200, cloudDoc(fb, [{ id: 'cloud' }]))),
          route,
        ],
      });
      await fb._saveRevState();
      const revAtApply = storage._data._fb_edit_rev;

      await expect(fb.syncFromCloud({ mode: 'forced' })).resolves.toBe(true);

      expect(storage._data._fb_synced_rev).toBe(revAtApply);
      expect(storage._data._fb_edit_rev).toBe(revAtApply + 1);
      await vi.advanceTimersByTimeAsync(2000);
      expect(patches).toHaveLength(1);
      expect(patches[0].items).toEqual([canonLink('cloud')]);
    });

    it('with an edit during landing: no extra bump, exactly one PATCH', async () => {
      vi.useFakeTimers();
      const fb = loadFirebaseModule();
        const { patches, route } = patchRecorder();
      const { storage } = await setupSignedInFirebase(fb, {
        extraRoutes: [
          firestoreGetRoute(async () => jsonResponse(200, cloudDoc(fb, [{ id: 'cloud' }]))),
          route,
        ],
      });
      await fb._saveRevState();
      const revAtApply = storage._data._fb_edit_rev;
      const hold = holdLandingWrite(storage);

      const pull = fb.syncFromCloud({ mode: 'forced' });
      await editDuringLanding(fb, hold);
      await expect(pull).resolves.toBe(true);

      // The edit already made the state dirty past revAtApply; the canonical
      // re-upload rides on it instead of adding a second bump.
      expect(storage._data._fb_synced_rev).toBe(revAtApply);
      expect(storage._data._fb_edit_rev).toBe(revAtApply + 1);
      expect(fb._isDirty()).toBe(true);

      await vi.advanceTimersByTimeAsync(10000);
      expect(patches).toHaveLength(1);
      expect(patches[0].items).toEqual([
        canonLink('cloud'),
        { id: 'edit-during-landing' },
      ]);
      expect(fb._isDirty()).toBe(false);
    });
  });

  it('no edit during landing → clean', async () => {
    vi.useFakeTimers();
    const fb = loadFirebaseModule();
    const { patches, route } = patchRecorder();
    await setupSignedInFirebase(fb, {
      extraRoutes: [
        firestoreGetRoute(async () => jsonResponse(200, cloudDoc(fb, [canonLink('cloud')]))),
        route,
      ],
    });

    await expect(fb.syncFromCloud({ mode: 'forced' })).resolves.toBe(true);

    expect(fb._isDirty()).toBe(false);
    await vi.advanceTimersByTimeAsync(10000);
    expect(patches).toHaveLength(0);
  });
});

describe('recovery pull (internal pull inside an upload task) revAtApply capture', () => {
  it('edit during the recovery landing stays dirty and is re-uploaded', async () => {
    vi.useFakeTimers();
    const fb = loadFirebaseModule();
    const patches = [];
    let patchCalls = 0;
    const patchRoute = firestorePatchRoute(async (url, options) => {
      patchCalls += 1;
      if (patchCalls === 1) {
        return jsonResponse(400, { error: { status: 'FAILED_PRECONDITION' } });
      }
      patches.push({ items: JSON.parse(JSON.parse(options.body).fields.items.stringValue) });
      return jsonResponse(200, { updateTime: PATCH_TS });
    });
    const { storage } = await setupSignedInFirebase(fb, {
      extraRoutes: [
        // Same content as the local state: the recovery pull lands it.
        firestoreGetRoute(async () => jsonResponse(200, cloudDoc(fb, [canonLink('local')]))),
        patchRoute,
      ],
    });
    globalThis.items = [canonLink('local')];
    storage._data._fb_edit_rev = 3;
    storage._data._fb_synced_rev = 2;
    await fb._loadRevState();
    const hold = holdLandingWrite(storage);

    const upload = fb.syncToCloud();
    await editDuringLanding(fb, hold);
    await expect(upload).resolves.toMatchObject({ ok: true, skipped: false });

    // The landing did not mark the edit clean: the retry PATCH in the same
    // hold carried it.
    expect(patches).toHaveLength(1);
    expect(patches[0].items).toEqual([canonLink('local'), { id: 'edit-during-landing' }]);
    expect(fb._isDirty()).toBe(false);
    await vi.advanceTimersByTimeAsync(10000);
    expect(patches).toHaveLength(1);
  });
});
