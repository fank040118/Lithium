import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { createInProcessLockClient } from './inProcessLockClient.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const APP_SRC = readFileSync(path.join(__dirname, '../../app.js'), 'utf8');
// app.js aliases LithiumNormalize at load, so it must be evaluated first (the
// page loads store-normalize.js before app.js, see newtab.html).
const NORMALIZE_SRC = readFileSync(path.join(__dirname, '../../store-normalize.js'), 'utf8');
// Lock parameters, the record layer, the page lock client and the migration planner load before store.js, like newtab.html (stage 2 F3).
const LOCK_PARAMS_SRC = readFileSync(path.join(__dirname, '../../lock-params.js'), 'utf8');
const RECORDS_SRC = readFileSync(path.join(__dirname, '../../store-records.js'), 'utf8');
const LOCK_CLIENT_SRC = readFileSync(path.join(__dirname, '../../store-lock-client.js'), 'utf8');
const MIGRATE_SRC = readFileSync(path.join(__dirname, '../../store-migrate.js'), 'utf8');
// app.js reads and writes through LithiumStore (stage 1 Task 4); store.js loads
// right after store-normalize.js, like newtab.html.
const STORE_SRC = readFileSync(path.join(__dirname, '../../store.js'), 'utf8');
// The store's parts (stage 2 Task 11c) load right before store.js, like newtab.html.
const STORE_PART_SRCS = ['store-load.js', 'store-events.js', 'store-writers.js', 'store-sync.js', 'store-cloud-writes.js', 'store-auth.js']
  .map((name) => readFileSync(path.join(__dirname, '../../', name), 'utf8'));
// The app-domain mutators (and the tree helpers app.js aliases) load right after store.js, like newtab.html (stage 2 Task 10).
const MUTATIONS_SRC = readFileSync(path.join(__dirname, '../../mutations.js'), 'utf8');

// Strip the trailing auto-invoked init() so loading in tests does not
// kick off the startup chain (migrate→loadAll→render→fbInit...).
const APP_SRC_NO_INIT = APP_SRC.replace(/\ninit\(\);\s*$/, '\n');

// Function names exposed on globalThis after eval, accumulated across test
// batches (see per-batch section comments below). Each batch's full list is
// added up front so no task within that batch needs to modify this helper.
const EXPORTED_NAMES = [
  'getDefaultData', 'getClockCityName', 'getCityKeyForTz', 'migrateClocks',
  'generateId', 'deepClone', 'escapeHtml', 'escapeAttr', 'escapeCssUrl',
  'clampMainGridColumns', 'getMainGridMaxWidth', 'getItemSize',
  'normalizeFolderChildItemSizes', 'findItem', 'removeItem', 'insertOrCombineItem',
  'isValidUrl', 'getContinentForTz', 'parseUtcOffsetMinutes', 'getTimezoneOffset',
  'getWeatherCitiesFromItems', 'bindCityToItem', 'getGridItemMetrics',
  'buildManagedImageTag', 'getWallpaperUploadErrorMessage',
  'getFavicon', 'getFaviconFallback', 'hasFaviconApi',
  // Batch 2: storage/state functions. (markSyncedDataChanged was removed in
  // stage 2 Task 13: firebase.js follows the store's data event.)
  'loadAll', 'loadPrefs', 'getDisplayClocks',
  'saveWallpaper', 'saveWallpaperEffect', 'pruneWeatherCache',
  'fetchWeatherForAllCities', 'getAllEngines', 'getSelectedEngine',
  'updateGridColumnsControls', 'setMainGridColumns',
  // Batch 3: render/dom-light functions (41 total across Tasks 1-5), added
  // up front so no later task in this batch needs to touch this file.
  //
  // Task 1 (12) — confirmed against app.js with full behavior specs in
  // task-1-brief.md; each is exercised by test/app.render-dom-light.test.js:
  'isEscapeBlockedByModal', 'getCurrentType', 'hideEngineDropdown', 'hideContextMenu', 'openDeleteConfirm',
  'hideDeleteConfirm', 'hideClockSettings', 'setUrlFieldVisible',
  'applyWallpaperEffects', 'updateSidebarWallpaperPreview',
  'handleManagedImageError', 'updateGridItemSizes', 'applyMainGridColumns',
  // Tasks 2-5 (29), sourced verbatim from the batch-3 plan's Global
  // Constraint 4 (docs/superpowers/plans/2026-07-02-app-batch3-render-dom-light.md).
  // Task 2 (9): engine dropdown + wallpaper apply + toast/signin
  'renderEngineDropdown', 'toggleEngineDropdown', 'selectEngine', 'deleteEngine',
  'addEngine', 'applyWallpaper', 'removeWallpaperAction', 'showToast',
  'showSigninNotice',
  // Task 3 (9): clock settings + edit modal type toggle
  'updateClock', 'renderClockSettings', 'showClockSettings', 'saveClockSettings',
  'resetTypeToggle', 'setActiveType', 'updateIconPreview', 'showEditModal',
  'hideEditModal',
  // Task 4 (7): icon/grid render family
  'renderFolderNormalSlot', 'renderFolderMiniSlot', 'renderIcon',
  'createGridItemHTML', 'renderGrid', 'render', 'closeFolderWithAnimation',
  // Task 5 (4): delete confirm + form save + context menu
  'confirmDelete', 'handleSaveItem', 'showContextMenu', 'handleContextAction',
  // Batch 4: drag/dom-heavy layer (13). Task 1 tests the first 7
  // (captureGridPositions, animateGridFlip, clearDragVisuals,
  // applyDragVisuals, handleDragStart, updateDragStateForTarget,
  // handleDragOver); Task 2/3 use the rest — listed up front so neither
  // task needs to modify this helper.
  'captureGridPositions', 'animateGridFlip', 'clearDragVisuals',
  'applyDragVisuals', 'handleDragStart', 'updateDragStateForTarget',
  'handleDragOver', 'getGridDropTargetAtPoint', 'handleDrop',
  'handleDragEnd', 'handleDragOverFolderBg', 'handleDropFolderBg',
  'enterFolderRenameMode',
  // Batch 5: canvas/file layer (4). Task 1 tests the first 2
  // (processWallpaper, processIconFile); Task 2/3 use openIconCropper and
  // handleWallpaperUpload — listed up front so neither task needs to modify
  // this helper.
  'processWallpaper', 'processIconFile', 'openIconCropper',
  'handleWallpaperUpload',
  // Batch 6: data-hardening layer. The drag-selector escaper (the item-shape
  // sanitizer was removed in stage 2 Task 11; normalization is the store's).
  'escapeSelectorValue',
  // Stage 1 Task 3: temporary quarantine prompt (store.quarantine.* events).
  'showQuarantinePrompt', 'hideQuarantinePrompt', 'syncQuarantineUi', 'setupQuarantineUi',
  'handleQuarantineChoice',
  // Stage 1 Task 4: read-failed notice.
  'syncReadFailedNotice',
  // Stage 2 Task 11: the store mirror and the commit entry.
  'applySnapshot', 'resyncFromStore', 'handleStoreEvent', 'renderDataViews', 'refreshPrefsFromStore',
  'runCommit', 'reportCommitResult',
  // Stage 2 Task 11b: store dialog, write-unknown / fork notices, clocks question.
  'showStoreDialog', 'hideStoreDialog', 'showWriteUnknownDialog', 'handleForkEvent', 'commitClocks',
  // Stage 4 Task 3: the static store dialog (Escape, language re-render).
  'dismissStoreDialog', 'rerenderStoreDialog',
];

// app.js is a classic (non-module) script: its top-level `function`
// declarations attach to the global object, same as multiple <script> tags
// sharing one global lexical environment in a browser. Indirect eval runs
// in global scope for the same reason, so re-running it here re-defines
// every function fresh (own closure over reset module state) — giving each
// test full isolation without touching the production file.
//
// Note: the `window.addEventListener('lithium:langchange', ...)` near the
// end of app.js registers a harmless listener at load time; tests must NOT
// dispatch that event.
//
// The store is re-evaluated too (fresh state per call) unless the test already
// booted one on its own storage double: pass { keepStore: true } to reuse it.
// lockClient: the store's lock double (default: a fresh in-process one).
export function loadAppModule({ keepStore = false, lockClient = null } = {}) {
  (0, eval)(LOCK_PARAMS_SRC);
  (0, eval)(NORMALIZE_SRC);
  (0, eval)(RECORDS_SRC);
  (0, eval)(LOCK_CLIENT_SRC);
  (0, eval)(MIGRATE_SRC);
  if (!keepStore) {
    // The store's write entry points hold the data lock (stage 2 Task 8); app tests have no
    // background, so the store gets the in-process lock double (like loadStoreModule).
    globalThis.LithiumStoreBootConfig = { lockClient: lockClient || createInProcessLockClient() };
    try {
      for (const src of STORE_PART_SRCS) (0, eval)(src);
      (0, eval)(STORE_SRC);
    } finally {
      delete globalThis.LithiumStoreBootConfig;
    }
  }
  (0, eval)(MUTATIONS_SRC);
  (0, eval)(APP_SRC_NO_INIT);
  const mod = {};
  for (const name of EXPORTED_NAMES) {
    mod[name] = globalThis[name];
  }
  return mod;
}