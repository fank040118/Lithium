// Pure data helpers (defaults, normalization, size authority) live in
// store-normalize.js (LithiumNormalize); the names below are thin aliases so
// existing call sites keep working.
const DEFAULT_ENGINES = LithiumNormalize.DEFAULT_ENGINES;
const TIMEZONE_CITIES = LithiumNormalize.TIMEZONE_CITIES;
const DEFAULT_CLOCKS = LithiumNormalize.DEFAULT_CLOCKS;
const DEFAULT_MAIN_GRID_COLUMNS = LithiumNormalize.DEFAULT_MAIN_GRID_COLUMNS;
const MIN_MAIN_GRID_COLUMNS = LithiumNormalize.MIN_MAIN_GRID_COLUMNS;
const MAX_MAIN_GRID_COLUMNS = LithiumNormalize.MAX_MAIN_GRID_COLUMNS;

function getDefaultData() {
  return LithiumNormalize.getDefaultData();
}

// Helper: resolve a clock entry's localized display name. Prefers the i18n
// `key` field; falls back to legacy `city` string for entries that haven't
// been migrated (e.g. raw cloud payloads or external imports).
function getClockCityName(entry) {
  if (!entry) return '';
  if (entry.key) return t('city.' + entry.key);
  return entry.city || '';
}

function getCityKeyForTz(tz) {
  return LithiumNormalize.getCityKeyForTz(tz);
}

function migrateClocks(list) {
  return LithiumNormalize.migrateClocks(list);
}

const MAIN_GRID_TRACK_SIZE = 80;
const MAIN_GRID_GAP = 16;
const MAIN_CONTENT_SIDE_PADDING = 48;
const WALLPAPER_MAX_WIDTH = 2560;
const WALLPAPER_MAX_HEIGHT = 1440;

const ICON_STYLE = 'width:100%;height:100%;display:block;object-fit:cover;pointer-events:none';

let items = [];
let customEngines = [];
let selectedEngineId = 'google';
let wallpaper = null;
let wallpaperBlur = 0;
let wallpaperDim = 0;
let clocks = [];
let mainGridColumns = DEFAULT_MAIN_GRID_COLUMNS;
let currentFolderId = null;
let dragState = null;
// UI state about items holds ids only (spec §4.7): the item is resolved from the mirror when it is
// needed, and a write names the id, so another page's edits to other items are never carried back.
let editingItemId = null;   // the item the edit modal edits; null while adding one
// What the edit modal showed for that item when it opened ({ type, name, url, icon }); the form's
// DOM is the draft, and a save commits only the fields that differ from this (spec §4.7).
let editingShown = null;
let editingParentId = null; // the folder an add opened inside a folder goes to (fixed at open, Q10)
let itemToDeleteId = null;
let contextTargetId = null;
let pendingIcon = '';
let tempClocks = [];
let toastTimer = null;

// Data persistence goes through LithiumStore only (D1: the store is the single
// writer of the synced fields and the wallpaper prefs). The data globals below
// (items, customEngines, selectedEngineId, clocks, mainGridColumns) are a
// mirror of the store snapshot (D9), assigned by applySnapshot() from the
// store's events. Write entries submit a LithiumMutations mutator through
// runCommit(); what the page then shows comes back as a `data` event. No
// entry edits the mirror in place: items are changed by id (spec §4.7, D13).

// Read-only notices already shown in the current outage (one per notice key):
// repeated blocked edits must not spam the user. Re-armed once the store can
// write again (rearmReadOnlyNotices), so a later outage is announced too
// (ruling R-FIN6).
const _readOnlyNoticesShown = new Set();

// The store took a write, or says it can write again: the next refusal is a
// new outage.
function rearmReadOnlyNotices() {
  _readOnlyNoticesShown.clear();
}

// Commits `mutator` (LithiumMutations) through the store; every result but
// 'ok' is reported. The sync layer follows the store's own data event (the new
// record's cid is what makes the state dirty, stage 2 Task 13).
// `hooks.onPreconditionFailed(result)`: the entry's own answer to an
// aborted('precondition-failed') (the clock panel's overwrite / discard
// question). Resolves the CommitResult.
async function runCommit(mutator, opts, hooks = {}) {
  const result = await LithiumStore.commit(mutator, opts);
  if (result.status === 'ok') {
    rearmReadOnlyNotices();
  } else {
    reportCommitResult(result, {
      // "Save again" re-runs the same mutator (a fresh commit at the queue tail), only for a mutator
      // declared idempotent (ruling R-T11h): a whole-field replay would revert other tabs' edits.
      onRetry: mutator.idempotent === true ? () => runCommit(mutator, opts, hooks) : null,
      onPreconditionFailed: hooks.onPreconditionFailed,
    });
  }
  return result;
}

// Aborts the user caused by acting on something another page changed (spec §4.4).
const TARGET_MISSING_REASONS = Object.freeze(['target-missing', 'parent-missing']);

// The notice for a page that refuses writes, by why it is read-only (Task 11
// read-only reason table). A lock client that can never reconnect (the
// extension was reloaded or updated) needs a page reload whatever the reason.
// null: no reason yet (the first load is still running), nothing to say.
// `status`: the refused write's status. A lock-unavailable result on a page that
// is not (yet) read-only (the broker went away after the load) still gets the
// lock-unavailable notice.
function readOnlyNoticeKey(status) {
  const lockState = typeof LithiumStore.lockState === 'function' ? LithiumStore.lockState() : null;
  if (lockState === 'terminal') return 'store.toast.reloadRequired';
  switch (LithiumStore.status().readOnlyReason) {
    case 'read-failed':
    case 'page-failed':
      return 'toast.syncStorageReadOnly';
    case 'lock-unavailable': return 'store.toast.lockUnavailable';
    case 'unsupported-schema': return 'store.toast.updateRequired';
    default: return status === 'lock-unavailable' ? 'store.toast.lockUnavailable' : null;
  }
}

// Once per page and notice key.
function showReadOnlyNotice(status) {
  const key = readOnlyNoticeKey(status);
  if (!key) {
    console.warn('[Lithium] Write skipped: the store has not finished loading.');
    return;
  }
  console.warn(status === 'lock-unavailable'
    ? '[Lithium] Storage write skipped: the lock broker is unavailable.'
    : '[Lithium] Storage write skipped: the store is read-only, not overwriting stored data.');
  if (_readOnlyNoticesShown.has(key)) return;
  _readOnlyNoticesShown.add(key);
  showToast(t(key), 'error');
}

// Tells the user about a non-ok write result (ruling F22) and puts the page
// back on what the store holds: what an entry showed ahead of the commit (a
// slider value, a dropped item) must not stay on screen when the write did not
// land. Accepts a status string (prefs.set) or
// a result object. `onRetry`: re-runs the write (offered for write-unknown);
// `onPreconditionFailed`: see runCommit.
function reportCommitResult(result, { onRetry = null, onPreconditionFailed = null } = {}) {
  const r = typeof result === 'string' ? { status: result } : (result || { status: 'write-failed' });
  if (r.status === 'ok') return;
  resyncFromStore({ force: true });
  switch (r.status) {
    case 'stale':
    case 'unchanged':
      return;
    case 'lock-timeout':
    case 'lock-lost':
      showToast(t('store.toast.busy'), 'error');
      return;
    case 'read-only':
    case 'lock-unavailable':
      showReadOnlyNotice(r.status);
      return;
    case 'write-unknown':
      console.warn('[Lithium] Write outcome unknown:', r.cid || '', r.forked ? '(forked)' : '');
      showWriteUnknownDialog(r, onRetry);
      return;
    case 'aborted':
      if (TARGET_MISSING_REASONS.includes(r.reason)) {
        showToast(t('store.toast.targetMissing'), 'error');
        return;
      }
      if (r.reason === 'precondition-failed' && typeof onPreconditionFailed === 'function') {
        onPreconditionFailed(r);
        return;
      }
      break;
    case 'write-failed':
      showToast(t('store.toast.writeFailed'), 'error');
      return;
    default:
      break;
  }
  console.warn('[Lithium] Write not saved:', r.status, r.reason || '');
  showToast(t('store.toast.writeFailed'), 'error');
}

// ---- Focus rule F (stage 4 Task 3; firebase.js has the same pair) ----
// The store dialog and the quarantine prompt return focus on close like the
// sync-conflict dialog (firebase.js `_isFocusReturnTarget` /
// `_restoreFocusAfterDialog`). Two copies with different names on purpose:
// both files are classic scripts sharing the global scope, and each test loader
// loads only one of them (todos/firebase-js-split.md, shared UI helpers).

// An element focus can go back to: still in the document, enabled and not
// inside a hidden subtree. Never the body.
function isFocusReturnTarget(el) {
  if (!el || el === document.body || el === document.documentElement) return false;
  if (!el.isConnected || el.disabled) return false;
  return !el.closest('.hidden, [hidden]');
}

// After a dialog has hidden: only when the focus was inside it (`wasInside`,
// taken before hiding) or is lost, it goes back to `returnTo`; when that is not
// a return target or focus() did not take, to the sidebar handle, which stays
// focusable while the sidebar is collapsed. A focus the user put on another
// element is left alone.
function restoreFocusAfterDialog(returnTo, wasInside) {
  const active = document.activeElement;
  const focusLost = !active || active === document.body || active === document.documentElement;
  if (!wasInside && !focusLost) return;
  if (isFocusReturnTarget(returnTo)) returnTo.focus();
  if (returnTo && document.activeElement === returnTo) return;
  document.getElementById('left-sidebar-handle')?.focus();
}

// ---- Store dialog (Penpot 04 Dialogs, row · store: `dialog / delete` without icon) ----
// One alert dialog for the store's questions (write outcome unknown, clocks
// changed elsewhere): the static #store-dialog-overlay with a secondary button
// (always) and a primary one (optional). A new question replaces the one on
// display. `key` identifies what it is about.
let _storeDialog = null; // { key, spec } while shown
let _storeDialogReturnTo = null; // focus before the dialog opened (focus rule F)

// Bound once (I3): a click runs the action of the question shown at that moment,
// so a question replacing another never leaves two handlers on a button.
function bindStoreDialogButtons() {
  for (const role of ['secondary', 'primary']) {
    const btn = document.getElementById(`store-dialog-${role}`);
    if (!btn || btn.dataset.bound === 'true') continue;
    btn.dataset.bound = 'true';
    btn.addEventListener('click', () => {
      const action = _storeDialog && _storeDialog.spec[role];
      if (!action) return;
      const onClick = action.onClick;
      hideStoreDialog();
      if (typeof onClick === 'function') onClick();
    });
  }
}

// secondary: { id, labelKey, onClick? } (always shown, focused on open);
// primary: { id, labelKey, onClick } or null. Every action closes the dialog first.
function showStoreDialog(spec) {
  const overlay = document.getElementById('store-dialog-overlay');
  if (!overlay) return null;
  const { key = null, titleKey, bodyKey, bodyParams, secondary, primary = null } = spec;
  bindStoreDialogButtons();
  document.getElementById('store-dialog-title').textContent = t(titleKey);
  document.getElementById('store-dialog-body').textContent = t(bodyKey, bodyParams);
  const secondaryBtn = document.getElementById('store-dialog-secondary');
  secondaryBtn.dataset.action = secondary.id;
  secondaryBtn.textContent = t(secondary.labelKey);
  const primaryBtn = document.getElementById('store-dialog-primary');
  if (primary) {
    primaryBtn.dataset.action = primary.id;
    primaryBtn.textContent = t(primary.labelKey);
    primaryBtn.classList.remove('hidden');
  } else {
    // No stale action left for a `[data-action]` lookup to find on the hidden button.
    delete primaryBtn.dataset.action;
    primaryBtn.textContent = '';
    primaryBtn.classList.add('hidden');
  }
  _storeDialog = { key, spec: { key, titleKey, bodyKey, bodyParams, secondary, primary } };
  // Only the hidden -> visible change takes the focus; a question replacing
  // another (or a re-render) leaves it where it is.
  if (overlay.classList.contains('hidden')) {
    _storeDialogReturnTo = document.activeElement;
    overlay.classList.remove('hidden');
    secondaryBtn.focus();
  }
  return _storeDialog;
}

// Escape: the same as the secondary button.
function dismissStoreDialog() {
  document.getElementById('store-dialog-secondary')?.click();
}

// Language change: the open question is rendered again in the new language.
function rerenderStoreDialog() {
  if (_storeDialog) showStoreDialog(_storeDialog.spec);
}

function hideStoreDialog() {
  const overlay = document.getElementById('store-dialog-overlay');
  if (!overlay || overlay.classList.contains('hidden')) return;
  const wasInside = overlay.contains(document.activeElement);
  const returnTo = _storeDialogReturnTo;
  overlay.classList.add('hidden');
  _storeDialog = null;
  _storeDialogReturnTo = null;
  restoreFocusAfterDialog(returnTo, wasInside);
}

// ---- Write outcome unknown and data forks (spec §4.4 commit verdict, D29; R5-n4) ----
// cids this page already asked about, and writes it already told of a fork of: one notice each.
const _writeUnknownCids = new Set();
const _forkNoticeCids = new Set();

const writeUnknownKey = (cid) => `write-unknown:${cid}`;

function showWriteUnknownDialog(result, onRetry) {
  const cid = result.cid || null;
  if (cid !== null) {
    // One notice per write (spec §4.4): asked already, or its fork already told.
    if (_writeUnknownCids.has(cid) || _forkNoticeCids.has(cid)) return;
    _writeUnknownCids.add(cid);
  }
  const primary = typeof onRetry === 'function'
    ? {
      id: 'resave',
      labelKey: 'store.dialog.writeUnknown.resave',
      onClick: () => { Promise.resolve(onRetry()).catch((err) => console.warn('[Lithium] Save again failed:', err)); },
    }
    : null;
  showStoreDialog({
    key: cid === null ? null : writeUnknownKey(cid),
    titleKey: 'store.dialog.writeUnknown.title',
    bodyKey: result.forked ? 'store.dialog.writeUnknown.forkedBody' : 'store.dialog.writeUnknown.body',
    secondary: { id: 'ignore', labelKey: 'store.dialog.writeUnknown.ignore' },
    primary,
  });
}

// A write of this page was overwritten by another one (fork, D29). The open
// question about that write switches to the fork copy; otherwise one toast per
// overwritten write. A read-only page says nothing (ruling R-T11a): it cannot
// act on it and already shows its read-only notice.
function handleForkEvent(event) {
  if (!event.mine || LithiumStore.status().readOnly) return;
  const cid = event.overwrittenCid;
  if (_storeDialog && _storeDialog.key === writeUnknownKey(cid)) {
    _storeDialog.spec.bodyKey = 'store.dialog.writeUnknown.forkedBody';
    document.getElementById('store-dialog-body').textContent = t('store.dialog.writeUnknown.forkedBody');
    return;
  }
  if (_writeUnknownCids.has(cid) || _forkNoticeCids.has(cid)) return; // already asked / told
  _forkNoticeCids.add(cid);
  showToast(t('store.toast.forked'), 'error');
}

const $ = (sel) => document.querySelector(sel);
const $$ = (sel) => document.querySelectorAll(sel);

let _faviconApiSupported = null;
function hasFaviconApi() {
  if (_faviconApiSupported !== null) return _faviconApiSupported;
  try {
    const runtime = (globalThis.browser && globalThis.browser.runtime)
      || (globalThis.chrome && globalThis.chrome.runtime)
      || null;
    const manifest = runtime && typeof runtime.getManifest === 'function' ? runtime.getManifest() : null;
    const perms = manifest && Array.isArray(manifest.permissions) ? manifest.permissions : [];
    _faviconApiSupported = !!(runtime && typeof runtime.getURL === 'function' && perms.includes('favicon'));
  } catch {
    _faviconApiSupported = false;
  }
  return _faviconApiSupported;
}

function getFavicon(url) {
  if (!url) return '';
  try {
    const hostname = new URL(url).hostname;
    if (hasFaviconApi()) {
      const runtime = (globalThis.browser && globalThis.browser.runtime)
        || (globalThis.chrome && globalThis.chrome.runtime);
      return runtime.getURL(`_favicon/?pageUrl=${encodeURIComponent(url)}&size=64`);
    }
    return window.iconCache && window.iconCache.getRemoteFaviconUrl
      ? window.iconCache.getRemoteFaviconUrl(hostname, 64)
      : '';
  } catch { return ''; }
}

function getFaviconFallback(url) {
  if (!url) return '';
  try {
    const hostname = new URL(url).hostname;
    return window.iconCache && window.iconCache.getRemoteFallbackFaviconUrl
      ? window.iconCache.getRemoteFallbackFaviconUrl(hostname)
      : '';
  } catch { return ''; }
}

function buildManagedImageTag({ src, style = '', fallbackSrc = '', errorMode = 'hide' }) {
  const attrs = [
    `src="${escapeAttr(src)}"`,
    'alt=""',
    'data-managed-img="true"',
    `data-error-mode="${escapeAttr(errorMode)}"`,
  ];
  if (style) attrs.push(`style="${escapeAttr(style)}"`);
  if (fallbackSrc) attrs.push(`data-fallback-src="${escapeAttr(fallbackSrc)}"`);
  return `<img ${attrs.join(' ')}>`;
}

function handleManagedImageError(img) {
  const fallbackSrc = img.dataset.fallbackSrc;
  if (fallbackSrc && img.dataset.fallbackApplied !== 'true') {
    img.dataset.fallbackApplied = 'true';
    img.src = fallbackSrc;
    return;
  }

  if (img.dataset.errorMode === 'remove') {
    img.remove();
    return;
  }

  img.style.display = 'none';
  if (img.dataset.errorMode === 'show-sibling') {
    img.nextElementSibling?.style.setProperty('display', '');
  }
}

function generateId() {
  return LithiumNormalize.generateId();
}

function deepClone(obj) {
  return LithiumNormalize.deepClone(obj);
}

function escapeHtml(s) {
  const el = document.createElement('span');
  el.textContent = s;
  return el.innerHTML;
}

function escapeAttr(s) {
  return String(s).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/'/g, '&#39;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function escapeCssUrl(s) {
  return String(s).replace(/["\\()]/g, '\\$&');
}

// Escape a value for use inside a double-quoted CSS attribute selector such
// as [data-id="..."]. Only the two characters that can break out of that
// quoted string need escaping; CSS.escape is avoided because jsdom does not
// implement it.
function escapeSelectorValue(s) {
  return String(s).replace(/["\\]/g, '\\$&');
}

function clampMainGridColumns(value) {
  return LithiumNormalize.clampMainGridColumns(value);
}

function getMainGridMaxWidth(columns = mainGridColumns) {
  return columns * MAIN_GRID_TRACK_SIZE + (columns - 1) * MAIN_GRID_GAP;
}

function updateGridColumnsControls(columns = mainGridColumns) {
  const slider = $('#grid-columns-range');
  const value = $('#grid-columns-value');
  if (slider) slider.value = String(columns);
  if (value) value.textContent = `${columns}`;
}

// `columns`: a preview value while the slider is dragged; the stored value otherwise.
function applyMainGridColumns(columns = mainGridColumns) {
  const root = document.documentElement;
  const gridWidth = getMainGridMaxWidth(columns);
  // The configured column count is treated as an upper bound: it caps the
  // grid container's max-width while auto-fill in CSS picks the actual track
  // count based on available width (see .grid-area > div in style.css).
  root.style.setProperty('--rt-main-grid-max-width', `${gridWidth}px`);
  root.style.setProperty('--rt-main-content-max-width', `${gridWidth + MAIN_CONTENT_SIDE_PADDING}px`);
  updateGridColumnsControls(columns);
}

// The grid slider's value while it is being dragged (null otherwise): a data
// event during the drag re-renders around it instead of snapping it back.
let _gridColumnsPreview = null;

// persist=false: the slider is still moving (`input`), only the preview changes
// (the mirror keeps the stored value). persist=true: the drag ended (`change`):
// commits the value once (spec §4.4 "continuous controls commit when the
// operation ends"); the page follows the store's data event.
// A drag that ends without a `change` event (the value went back to where it
// started, e.g. 8 -> 11 -> 8) still ends: on pointerup / pointercancel / blur,
// checked after the gesture's own `change` could have run, the page goes back
// to following the store.
function endGridColumnsDrag() {
  setTimeout(() => {
    if (_gridColumnsPreview === null) return;
    _gridColumnsPreview = null;
    applyMainGridColumns();
    updateGridItemSizes();
  }, 0);
}

function setMainGridColumns(value, persist = false) {
  const nextValue = clampMainGridColumns(value);
  if (!persist) {
    _gridColumnsPreview = nextValue;
    applyMainGridColumns(nextValue);
    updateGridItemSizes();
    return Promise.resolve(null);
  }
  _gridColumnsPreview = null;
  return runCommit(LithiumMutations.setGridColumns(nextValue));
}

const SIZES = LithiumNormalize.SIZES;
const SIZE_LABELS = { '1x1': '1×1', '1x2': '1×2', '2x1': '2×1', '2x2': '2×2', '2x4': '2×4', '4x2': '4×2' };
function getItemSize(item) {
  return LithiumNormalize.getItemSize(item);
}

function normalizeFolderChildItemSizes(list, insideFolder = false) {
  return LithiumNormalize.normalizeFolderChildItemSizes(list, insideFolder);
}

// Slot layout for folder preview on large-size cards.
// Each size maps to { cols, rows } where cols×rows = total slots.
// All slots except the last show one normal icon; the last slot shows a 2×2 mini-group.
// Sizes are CSS grid-span dimensions: e.g. "1x2" = 2 CSS cols wide, 1 CSS row tall.
const FOLDER_SLOT_LAYOUTS = {
  '1x2': { cols: 2, rows: 1 },
  '2x1': { cols: 1, rows: 2 },
  '2x2': { cols: 2, rows: 2 },
  '2x4': { cols: 4, rows: 2 },
  '4x2': { cols: 2, rows: 4 },
};

// Tree helpers live in mutations.js (LithiumMutations); these are thin aliases.
function findItem(list, id) {
  return LithiumMutations.findItem(list, id);
}

function removeItem(list, id) {
  return LithiumMutations.removeItem(list, id);
}

function insertOrCombineItem(list, targetId, action, itemObj) {
  return LithiumMutations.insertOrCombineItem(list, targetId, action, itemObj);
}

function clearDataGlobals() {
  items = [];
  customEngines = [];
  selectedEngineId = 'google';
  clocks = [];
  mainGridColumns = DEFAULT_MAIN_GRID_COLUMNS;
}

// Page-side fail-closed (spec §17 row 28, review I1): the page could not adopt
// the stored data, so the store goes read-only (page-failed) and the mirror is
// emptied: nothing is written or synced from globals that do not hold the real
// data. The caller re-renders when it needs to.
function failPageClosed() {
  LithiumStore.failClosed();
  clearDataGlobals();
}

// The snapshot the mirror was last assigned from (identity), so a status event
// that changed nothing is not re-rendered.
let _appliedSnapshot = null;

// Maps the store's frozen snapshot onto the mirror globals (the only place they
// are assigned). The snapshot is deep-frozen but this file mutates
// items/engines/clocks in place (non-strict mode would silently ignore writes
// to frozen objects, `push`/`splice` throw), so everything is deep-cloned
// (review I4). No data (read-only after a failed read) empties the globals: no
// default fallback (spec §9 stage 1), the page is read-only (D11).
function applySnapshot(snapshot) {
  const fields = snapshot ? snapshot.fields : null;
  if (fields === null) {
    clearDataGlobals();
  } else {
    items = deepClone(fields.items);
    customEngines = deepClone(fields.engines);
    selectedEngineId = fields.selected_engine;
    clocks = deepClone(fields.clocks);
    mainGridColumns = clampMainGridColumns(fields.grid_columns);
  }
  _appliedSnapshot = snapshot;
}

async function loadAll() {
  await LithiumStore.load();
  applySnapshot(LithiumStore.snapshot());
}

// Everything on the page that shows the synced fields (D9: the values the store read).
function renderDataViews() {
  applyMainGridColumns(_gridColumnsPreview ?? mainGridColumns);
  render();
  const engineName = $('#engine-name');
  if (engineName) engineName.textContent = getSelectedEngine().name;
  if (!$('#engine-dropdown')?.classList.contains('hidden')) renderEngineDropdown();
  updateClock();
}

// Re-assigns the mirror from the store's current snapshot and re-renders. Page-
// side fail-closed (spec §17 row 28): a mapping that throws turns the store
// read-only (page-failed) and the page empty, so nothing is written or synced
// from globals that do not hold the real data. `force`: also when the snapshot
// is the one already applied (the mirror may have been edited in place).
function resyncFromStore({ force = false } = {}) {
  const snapshot = LithiumStore.snapshot();
  if (!force && snapshot === _appliedSnapshot) return;
  try {
    applySnapshot(snapshot);
  } catch (err) {
    console.error('[Lithium] Failed to apply the stored data, page is read-only:', err);
    failPageClosed();
    renderDataViews();
    return;
  }
  closeUiOnMissingTargets();
  renderDataViews();
}

// Q10 (spec §4.7, §6.2): what is open on an item that is gone from the mirror
// (removed by another page) closes with a notice, its edit discarded; an open
// folder that is gone returns the page to the main grid. Only over data the
// store holds: a page emptied by a failed read is read-only, nothing was removed.
function closeUiOnMissingTargets() {
  if (!LithiumStore.snapshot()?.fields) return;
  const gone = (id) => id !== null && !findItem(items, id);
  let targetGone = false;
  if (gone(editingItemId) || gone(editingParentId)) { hideEditModal(); targetGone = true; }
  if (gone(itemToDeleteId)) { hideDeleteConfirm(); targetGone = true; }
  if (gone(contextTargetId)) { hideContextMenu(); targetGone = true; }
  if (currentFolderId !== null && findItem(items, currentFolderId)?.type !== 'folder') {
    currentFolderId = null;
    _folderRename = null; // its input goes with the folder; a late blur must not commit it
    showToast(t('store.toast.folderDeleted'), 'error');
  } else if (targetGone) {
    showToast(t('store.toast.targetMissing'), 'error');
  }
}

// Store events (spec §4.4 "通知"): `data` from any source and `status` (a
// recovery load or a read-only transition may change the snapshot without a
// data event) re-sync the page; `prefs` re-reads the wallpaper (cross-page).
// Another page's change (or a refresh) during a drag cancels the drag (§6.2):
// the drop would be planned on a grid the user no longer sees.
function handleStoreEvent(event) {
  if (event.type === 'fork') handleForkEvent(event);
  if (event.type === 'data' && dragState && (event.source === 'other-page' || event.source === 'refresh')) handleDragEnd();
  if (event.type === 'data' || event.type === 'status') resyncFromStore();
  if (event.type === 'status') {
    syncReadFailedNotice();
    if (LithiumStore.status().canWrite) rearmReadOnlyNotices();
  }
  if (event.type === 'prefs') {
    refreshPrefsFromStore().catch((err) => console.warn('[Lithium] Failed to apply preferences:', err));
  }
}

// Wallpaper and its blur/dim effects are preferences, independent of the data
// status (P-L3): they load even when the data read failed.
// A failed preference read shows 0 / no wallpaper but says so (addendum C
// prefs row): the effect sliders are then disabled so they cannot commit the
// zeros over the stored values.
let _prefsReadFailed = false;
// The effect slider being dragged ('blur' | 'dim' | null): a prefs event during
// the drag keeps its value.
let _effectDragging = null;

function updateEffectSlidersEnabled() {
  for (const id of ['#wallpaper-blur-range', '#wallpaper-dim-range']) {
    const range = $(id);
    if (range) range.disabled = _prefsReadFailed;
  }
}

// As endGridColumnsDrag, for the effect sliders.
function endEffectDrag() {
  setTimeout(() => {
    if (_effectDragging === null) return;
    _effectDragging = null;
    refreshPrefsFromStore().catch((err) => console.warn('[Lithium] Failed to apply preferences:', err));
  }, 0);
}

async function loadPrefs() {
  const prefs = await LithiumStore.prefs.get();
  _prefsReadFailed = prefs.readFailed === true;
  wallpaper = prefs.wallpaper;
  wallpaperBlur = prefs.blur;
  wallpaperDim = prefs.dim;
  updateEffectSlidersEnabled();
}

// A wallpaper changed by another page (or by this one) is applied without a
// reload (review m14). A failed read keeps what the page shows.
async function refreshPrefsFromStore() {
  const prefs = await LithiumStore.prefs.get();
  if (prefs.readFailed) return;
  _prefsReadFailed = false;
  wallpaper = prefs.wallpaper;
  if (_effectDragging !== 'blur') wallpaperBlur = prefs.blur;
  if (_effectDragging !== 'dim') wallpaperDim = prefs.dim;
  updateEffectSlidersEnabled();
  applyWallpaper();
  applyWallpaperEffects();
}

// Writes the wallpaper preference. Never throws (addendum C, review m9):
// resolves prefs.set's status, the callers report it and roll back.
function saveWallpaper() {
  return LithiumStore.prefs.set({ wallpaper });
}

// Commits only the effect whose slider was released (`key`: 'blur' | 'dim';
// addendum C prefs row): a slider never writes the other value. Nothing is
// committed after a failed preference read. Resolves the status ('read-failed'
// when nothing was committed for that reason).
async function saveWallpaperEffect(key) {
  if (_prefsReadFailed) return 'read-failed';
  const value = key === 'blur' ? wallpaperBlur : wallpaperDim;
  const result = await LithiumStore.prefs.set({ [key]: value });
  if (result !== 'ok') reportCommitResult(result);
  return result;
}

function applyWallpaperEffects() {
  const bg = $('#wallpaper-bg');
  const dim = $('#wallpaper-dim');
  if (bg) bg.style.filter = wallpaperBlur > 0 ? `blur(${wallpaperBlur}px)` : '';
  if (dim) {
    // 底色在 CSS（--color-wallpaper-dim = 黑 85%），这里只写不透明度：滑块值 / 85，合成结果等于 rgba(0,0,0,滑块值/100)
    if (wallpaperDim > 0) dim.style.setProperty('--rt-wallpaper-dim-opacity', String(wallpaperDim / 85));
    else dim.style.removeProperty('--rt-wallpaper-dim-opacity');
  }

  const blurRange = $('#wallpaper-blur-range');
  const dimRange = $('#wallpaper-dim-range');
  const blurVal = $('#wallpaper-blur-value');
  const dimVal = $('#wallpaper-dim-value');
  if (blurRange) blurRange.value = String(wallpaperBlur);
  if (dimRange) dimRange.value = String(wallpaperDim);
  if (blurVal) blurVal.textContent = String(wallpaperBlur);
  if (dimVal) dimVal.textContent = `${wallpaperDim}%`;
}

function bindCityToItem(item, location) {
  item.city = {
    name: location.name,
    lat: location.latitude,
    lon: location.longitude,
    tz: location.timezone || 'auto',
    country: location.country || '',
    admin1: location.admin1 || '',
  };
}

async function pruneWeatherCache() {
  const cities = getWeatherCitiesFromItems(items);
  if (typeof LithiumWeather !== 'undefined' && LithiumWeather.pruneCache) {
    LithiumWeather.pruneCache(cities);
  }
}

function getWeatherCitiesFromItems(list) {
  const cities = [];
  const seen = new Set();
  function walk(items) {
    for (const item of items || []) {
      if (item.type === 'weather' && item.city) {
        const key = item.city.lat.toFixed(4) + '|' + item.city.lon.toFixed(4) + '|' + (item.city.tz || 'auto');
        if (!seen.has(key)) {
          seen.add(key);
          cities.push(item.city);
        }
      }
      if (item.children && item.children.length) walk(item.children);
    }
  }
  walk(list);
  return cities;
}

async function fetchWeatherForAllCities() {
  const cities = getWeatherCitiesFromItems(items);
  if (cities.length === 0) return [];
  if (typeof LithiumWeather === 'undefined') {
    console.warn('[Lithium] LithiumWeather module not loaded');
    return [];
  }
  try {
    return await LithiumWeather.getForecastForCities(cities);
  } catch (err) {
    console.warn('[Lithium] Weather fetch failed:', err);
    return [];
  }
}

globalThis.fetchWeatherForAllCities = fetchWeatherForAllCities;
globalThis.pruneWeatherCache = pruneWeatherCache;
globalThis.clampMainGridColumns = clampMainGridColumns;

function getAllEngines() {
  return [...DEFAULT_ENGINES, ...customEngines];
}

function getSelectedEngine() {
  return getAllEngines().find(e => e.id === selectedEngineId) || DEFAULT_ENGINES[0];
}

function selectEngine(id) {
  hideEngineDropdown();
  return runCommit(LithiumMutations.selectEngine(id));
}

function isValidUrl(url) {
  try {
    const u = new URL(url);
    return u.protocol === 'http:' || u.protocol === 'https:';
  } catch { return false; }
}

function renderEngineDropdown() {
  const engines = getAllEngines();
  const list = $('#engine-list');
  list.innerHTML = engines.map(e => `
    <div class="engine-item ${e.id === selectedEngineId ? 'selected' : ''}" data-engine-id="${escapeAttr(e.id)}">
      <span>${escapeHtml(e.name)}</span>
      ${!DEFAULT_ENGINES.some(d => d.id === e.id) ? `<button class="engine-delete-btn" data-action="delete-engine" data-engine-id="${escapeAttr(e.id)}" title="${escapeAttr(t('search.engine.deleteTitle'))}">
        <svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>
      </button>` : ''}
    </div>
  `).join('');
}

function toggleEngineDropdown() {
  const dd = $('#engine-dropdown');
  if (dd.classList.contains('hidden')) {
    renderEngineDropdown();
    dd.classList.remove('hidden');
    $('#add-engine-form').classList.add('hidden');
  } else {
    hideEngineDropdown();
  }
}

function hideEngineDropdown() {
  $('#engine-dropdown').classList.add('hidden');
}

// Deleting the selected engine falls back to the first one (in the mutator).
function deleteEngine(id) {
  return runCommit(LithiumMutations.deleteEngine(id));
}

function addEngine() {
  const nameInput = $('#new-engine-name');
  const urlInput = $('#new-engine-url');
  const name = nameInput.value.trim();
  const url = urlInput.value.trim();

  nameInput.classList.remove('is-invalid');
  urlInput.classList.remove('is-invalid');

  if (!name) {
    nameInput.classList.add('is-invalid');
    nameInput.focus();
    return;
  }
  if (!url) {
    urlInput.classList.add('is-invalid');
    urlInput.focus();
    return;
  }
  if (!url.includes('%s')) {
    urlInput.classList.add('is-invalid');
    urlInput.focus();
    return;
  }

  const pending = runCommit(LithiumMutations.addEngine({ id: generateId(), name, url }));
  nameInput.value = '';
  urlInput.value = '';
  $('#add-engine-form').classList.add('hidden');
  return pending;
}

// Q14: an empty stored list is a real state the store keeps as-is; only the
// display (and the settings panel's starting point) falls back to the default
// clock. `clocks` itself is never assigned from here, so nothing is written back.
function getDisplayClocks() {
  return clocks.length === 0 ? DEFAULT_CLOCKS : clocks;
}

function updateClock() {
  const now = new Date();
  const wrap = $('#clocks-wrap');
  if (!wrap) return;
  const displayClocks = getDisplayClocks();
  const count = displayClocks.length;
  wrap.setAttribute('data-count', count);

  const existingContainers = wrap.querySelectorAll('.clock-container');
  if (existingContainers.length !== count) {
    let html = '';
    for (let i = 0; i < count; i++) {
      // The time digits do not depend on the interface language, but browsers
      // resolve system and generic font families by the element's language, so
      // inheriting the page language (zh/en) picks different fonts and the
      // digits change height when the language is switched. Pinning lang="en"
      // keeps the font resolution identical. The date and timezone label below
      // change with the language, so they keep inheriting the page language.
      html += `<div class="clock-container">
        <h1 class="clock-text" lang="en" data-clock-idx="${i}"></h1>
        <p class="date-text" data-clock-idx="${i}"></p>
        <p class="tz-label" data-clock-idx="${i}"></p>
      </div>`;
    }
    wrap.innerHTML = html;
  }

  for (let i = 0; i < count; i++) {
    const c = displayClocks[i];
    const timeEl = wrap.querySelector(`.clock-text[data-clock-idx="${i}"]`);
    const dateEl = wrap.querySelector(`.date-text[data-clock-idx="${i}"]`);
    const tzEl = wrap.querySelector(`.tz-label[data-clock-idx="${i}"]`);
    if (!timeEl) continue;

    const opts = { timeZone: c.tz };
    const locale = (window.I18N && window.I18N.getLang()) || 'zh-CN';
    timeEl.textContent = now.toLocaleTimeString(locale, { ...opts, hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false });
    dateEl.textContent = now.toLocaleDateString(locale, { ...opts, weekday: 'long', month: 'long', day: 'numeric' });
    tzEl.textContent = getClockCityName(c) + ' · UTC' + getTimezoneOffset(c.tz, now);
  }
}

function getTimezoneOffset(tz, date) {
  try {
    const str = date.toLocaleString('en-US', { timeZone: tz, timeZoneName: 'shortOffset' });
    const match = str.match(/GMT([+-]\d+:?\d*)/);
    return match ? match[1] : '';
  } catch {
    return '';
  }
}

function updateSidebarWallpaperPreview() {
  const preview = $('#sidebar-wallpaper-preview');
  const label = $('#sidebar-wallpaper-preview-label');
  const clearBtn = $('#sidebar-wallpaper-clear-btn');
  if (!preview) return;

  const hasWallpaper = !!wallpaper;
  preview.dataset.empty = hasWallpaper ? 'false' : 'true';
  preview.style.backgroundImage = hasWallpaper ? `url("${escapeCssUrl(wallpaper)}")` : '';
  preview.setAttribute('aria-label', hasWallpaper ? t('sidebar.wallpaper.previewCurrentAria') : t('sidebar.wallpaper.previewAria'));

  if (label) {
    label.textContent = hasWallpaper ? t('sidebar.wallpaper.previewCurrentLabel') : t('sidebar.wallpaper.previewLabel');
  }

  if (clearBtn) {
    clearBtn.disabled = !hasWallpaper;
    clearBtn.setAttribute('aria-disabled', hasWallpaper ? 'false' : 'true');
  }
}

function applyWallpaper() {
  const blobs = document.querySelectorAll('.blob');
  const bg = $('#wallpaper-bg');
  if (wallpaper) {
    if (bg) bg.style.backgroundImage = `url("${escapeCssUrl(wallpaper)}")`;
    document.body.style.backgroundImage = '';
    blobs.forEach(b => b.style.display = 'none');
  } else {
    if (bg) bg.style.backgroundImage = '';
    document.body.style.backgroundImage = '';
    blobs.forEach(b => b.style.display = '');
  }
  updateSidebarWallpaperPreview();
}

function showToast(message, variant = 'default') {
  const toast = $('#app-toast');
  if (!toast) return;

  if (toastTimer) {
    clearTimeout(toastTimer);
    toastTimer = null;
  }

  toast.textContent = message;
  toast.dataset.variant = variant;
  toast.classList.remove('hidden');
  requestAnimationFrame(() => {
    toast.classList.add('is-visible');
  });

  toastTimer = window.setTimeout(() => {
    toast.classList.remove('is-visible');
    window.setTimeout(() => {
      toast.classList.add('hidden');
      toast.textContent = '';
      delete toast.dataset.variant;
    }, 180);
    toastTimer = null;
  }, 3200);
}

// Sign-in notice — passive "you are not signed in, data is local-only" card
// that flies in from the top-right on first new-tab of a browser session when
// the user is unsigned. Auto-dismisses after the hold window; no interaction.
// De-duped per session so opening many tabs in a row doesn't spam.
let _signinNoticeTimer = null;
const _SIGNIN_NOTICE_SESSION_KEY = 'lithium.notice.signin.shown';

function showSigninNotice() {
  const notice = $('#signin-notice');
  if (!notice) return;
  try {
    if (sessionStorage.getItem(_SIGNIN_NOTICE_SESSION_KEY) === '1') return;
    sessionStorage.setItem(_SIGNIN_NOTICE_SESSION_KEY, '1');
  } catch { /* sessionStorage may be disabled — show anyway */ }

  if (_signinNoticeTimer) clearTimeout(_signinNoticeTimer);

  requestAnimationFrame(() => {
    notice.classList.add('is-visible');
  });

  _signinNoticeTimer = window.setTimeout(() => {
    notice.classList.remove('is-visible');
    _signinNoticeTimer = null;
  }, 5000);
}
window.showSigninNotice = showSigninNotice;

function getWallpaperUploadErrorMessage(err) {
  const rawMessage = String(err?.message || err || '').toLowerCase();
  if (rawMessage.includes('quota') || rawMessage.includes('storage') || rawMessage.includes('space')) {
    return t('toast.wallpaperSaveFailedQuota');
  }
  return t('toast.wallpaperSaveFailedGeneric');
}

function processWallpaper(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error('Failed to read file'));
    reader.onload = (ev) => {
      const img = new Image();
      img.onerror = () => reject(new Error('Failed to load image'));
      img.onload = () => {
        const screenW = window.screen.width * window.devicePixelRatio;
        const screenH = window.screen.height * window.devicePixelRatio;
        const imgRatio = img.width / img.height;
        const screenRatio = screenW / screenH;

        let cropW, cropH, cropX, cropY;
        if (imgRatio > screenRatio) {
          cropH = img.height;
          cropW = img.height * screenRatio;
          cropX = (img.width - cropW) / 2;
          cropY = 0;
        } else {
          cropW = img.width;
          cropH = img.width / screenRatio;
          cropX = 0;
          cropY = (img.height - cropH) / 2;
        }

        const canvas = document.createElement('canvas');
        const scale = Math.min(
          1,
          WALLPAPER_MAX_WIDTH / cropW,
          WALLPAPER_MAX_HEIGHT / cropH
        );
        canvas.width = Math.max(1, Math.round(cropW * scale));
        canvas.height = Math.max(1, Math.round(cropH * scale));
        const ctx = canvas.getContext('2d');
        ctx.drawImage(img, cropX, cropY, cropW, cropH, 0, 0, canvas.width, canvas.height);
        resolve(canvas.toDataURL('image/png'));
      };
      img.src = ev.target.result;
    };
    reader.readAsDataURL(file);
  });
}

// Minimum side length of the crop rect in *source-image* pixels. Anything
// smaller produces a useless mush after downscaling to 128px.
const ICON_CROP_MIN_SOURCE_PX = 32;
const ICON_OUTPUT_SIZE = 128;

// Loads `file` into an Image, hands it to the interactive cropper, then
// rasterizes the user's selection to a 128×128 PNG dataURL. Resolves with
// `null` if the user cancels (so callers can quietly bail without erroring).
function processIconFile(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error('Failed to read file'));
    reader.onload = (ev) => {
      const img = new Image();
      img.onerror = () => reject(new Error('Failed to load image'));
      img.onload = () => {
        openIconCropper(img).then((sel) => {
          if (!sel) { resolve(null); return; }
          const { sx, sy, ss } = sel;
          const canvas = document.createElement('canvas');
          canvas.width = ICON_OUTPUT_SIZE;
          canvas.height = ICON_OUTPUT_SIZE;
          const ctx = canvas.getContext('2d');
          ctx.drawImage(img, sx, sy, ss, ss, 0, 0, ICON_OUTPUT_SIZE, ICON_OUTPUT_SIZE);
          resolve(canvas.toDataURL('image/webp', 0.9));
        }, reject);
      };
      img.src = ev.target.result;
    };
    reader.readAsDataURL(file);
  });
}

// Escape handler reaches in here to dismiss the cropper without having to
// know about its internal pointer state.
let _iconCropCancel = null;

// Opens the crop overlay and resolves with {sx, sy, ss} in *source-image*
// pixel coordinates (square selection), or null if the user cancels.
//
// The selection lives in source coords throughout — display ↔ source is one
// shared `scale` factor since the image is rendered with object-fit:contain
// preserving aspect ratio. Display layout is recomputed on window resize so
// the box tracks the image instead of detaching.
function openIconCropper(img) {
  return new Promise((resolve) => {
    const overlay = $('#icon-crop-overlay');
    const stage = $('#icon-crop-stage');
    const imgEl = $('#icon-crop-image');
    const boxEl = $('#icon-crop-box');
    const resetBtn = $('#icon-crop-reset');
    const cancelBtn = $('#icon-crop-cancel');
    const confirmBtn = $('#icon-crop-confirm');

    const imgW = img.naturalWidth;
    const imgH = img.naturalHeight;
    // Pathological tiny images (<32px) can't honor the source-px floor; back
    // off so the box never tries to exceed the image itself.
    const minSize = Math.min(ICON_CROP_MIN_SOURCE_PX, imgW, imgH);
    imgEl.src = img.src;
    overlay.classList.remove('hidden');

    let cropX = 0, cropY = 0, cropSize = 0;
    let layout = null;

    function relayout() {
      const sw = stage.clientWidth;
      const sh = stage.clientHeight;
      if (!sw || !sh) return;
      const stageR = sw / sh;
      const imgR = imgW / imgH;
      let dispW, dispH;
      if (imgR > stageR) { dispW = sw; dispH = sw / imgR; }
      else { dispH = sh; dispW = sh * imgR; }
      const left = (sw - dispW) / 2;
      const top = (sh - dispH) / 2;
      imgEl.style.left = left + 'px';
      imgEl.style.top = top + 'px';
      imgEl.style.width = dispW + 'px';
      imgEl.style.height = dispH + 'px';
      layout = { left, top, scale: dispW / imgW };
      applyBox();
    }

    function applyBox() {
      cropSize = Math.max(minSize, Math.min(cropSize, imgW, imgH));
      cropX = Math.max(0, Math.min(cropX, imgW - cropSize));
      cropY = Math.max(0, Math.min(cropY, imgH - cropSize));
      if (!layout) return;
      const { left, top, scale } = layout;
      boxEl.style.left = (left + cropX * scale) + 'px';
      boxEl.style.top = (top + cropY * scale) + 'px';
      boxEl.style.width = (cropSize * scale) + 'px';
      boxEl.style.height = (cropSize * scale) + 'px';
    }

    function resetCrop() {
      const minSide = Math.min(imgW, imgH);
      cropSize = Math.max(minSize, Math.floor(minSide * 0.8));
      cropX = Math.floor((imgW - cropSize) / 2);
      cropY = Math.floor((imgH - cropSize) / 2);
      applyBox();
    }

    resetCrop();
    // Defer until after first paint — clientWidth is 0 while overlay is
    // still transitioning from hidden to laid out.
    requestAnimationFrame(relayout);

    const onWinResize = () => relayout();
    window.addEventListener('resize', onWinResize);

    let drag = null;
    function toSourceCoords(e) {
      const r = stage.getBoundingClientRect();
      return {
        x: (e.clientX - r.left - layout.left) / layout.scale,
        y: (e.clientY - r.top - layout.top) / layout.scale,
      };
    }

    function onPointerDown(e) {
      if (e.button !== undefined && e.button !== 0) return;
      if (!layout) return;
      const handle = e.target?.dataset?.handle;
      if (handle) {
        let anchorX, anchorY, dirX, dirY;
        if (handle === 'nw') { anchorX = cropX + cropSize; anchorY = cropY + cropSize; dirX = -1; dirY = -1; }
        else if (handle === 'ne') { anchorX = cropX; anchorY = cropY + cropSize; dirX = 1; dirY = -1; }
        else if (handle === 'sw') { anchorX = cropX + cropSize; anchorY = cropY; dirX = -1; dirY = 1; }
        else { anchorX = cropX; anchorY = cropY; dirX = 1; dirY = 1; }
        drag = { mode: 'resize', anchorX, anchorY, dirX, dirY };
      } else if (boxEl.contains(e.target) || e.target === boxEl) {
        const { x, y } = toSourceCoords(e);
        drag = { mode: 'move', startX: x, startY: y, origCX: cropX, origCY: cropY };
      } else {
        return;
      }
      e.preventDefault();
      window.addEventListener('pointermove', onPointerMove);
      window.addEventListener('pointerup', onPointerUp);
    }

    function onPointerMove(e) {
      if (!drag || !layout) return;
      const { x, y } = toSourceCoords(e);
      if (drag.mode === 'move') {
        cropX = drag.origCX + (x - drag.startX);
        cropY = drag.origCY + (y - drag.startY);
      } else {
        const { anchorX, anchorY, dirX, dirY } = drag;
        const extentX = (x - anchorX) * dirX;
        const extentY = (y - anchorY) * dirY;
        const maxX = dirX > 0 ? (imgW - anchorX) : anchorX;
        const maxY = dirY > 0 ? (imgH - anchorY) : anchorY;
        const newSize = Math.max(
          minSize,
          Math.min(Math.max(extentX, extentY), maxX, maxY)
        );
        cropSize = newSize;
        cropX = dirX > 0 ? anchorX : anchorX - newSize;
        cropY = dirY > 0 ? anchorY : anchorY - newSize;
      }
      applyBox();
    }

    function onPointerUp() {
      drag = null;
      window.removeEventListener('pointermove', onPointerMove);
      window.removeEventListener('pointerup', onPointerUp);
    }

    stage.addEventListener('pointerdown', onPointerDown);

    function cleanup(result) {
      overlay.classList.add('hidden');
      stage.removeEventListener('pointerdown', onPointerDown);
      window.removeEventListener('pointermove', onPointerMove);
      window.removeEventListener('pointerup', onPointerUp);
      window.removeEventListener('resize', onWinResize);
      resetBtn.removeEventListener('click', onReset);
      cancelBtn.removeEventListener('click', onCancel);
      confirmBtn.removeEventListener('click', onConfirm);
      imgEl.removeAttribute('src');
      _iconCropCancel = null;
      resolve(result);
    }
    function onReset() { resetCrop(); }
    function onCancel() { cleanup(null); }
    function onConfirm() {
      cleanup({
        sx: Math.round(cropX),
        sy: Math.round(cropY),
        ss: Math.round(cropSize),
      });
    }

    resetBtn.addEventListener('click', onReset);
    cancelBtn.addEventListener('click', onCancel);
    confirmBtn.addEventListener('click', onConfirm);
    _iconCropCancel = onCancel;
  });
}

async function handleWallpaperUpload(e) {
  const file = e.target.files[0];
  if (!file) return;
  const previous = wallpaper;
  e.target.value = '';
  let processed;
  try {
    processed = await processWallpaper(file);
  } catch (err) {
    // Only the image processing step reports through getWallpaperUploadErrorMessage().
    console.error('Wallpaper upload failed:', err);
    showToast(getWallpaperUploadErrorMessage(err), 'error');
    return;
  }
  wallpaper = processed;
  const result = await saveWallpaper();
  if (result !== 'ok') {
    // Not persisted: show what is stored (another tab may have saved one meanwhile).
    wallpaper = previous;
    await refreshPrefsFromStore().catch((err) => console.warn('[Lithium] Failed to re-read preferences:', err));
    // A failed write of a large image is almost always the quota (addendum C, review m3).
    if (result === 'write-failed') showToast(t('toast.wallpaperSaveFailedQuota'), 'error');
    else reportCommitResult(result);
  }
  applyWallpaper();
}

async function removeWallpaperAction() {
  const previous = wallpaper;
  wallpaper = null;
  const result = await saveWallpaper();
  if (result !== 'ok') {
    // Not persisted: keep memory and view consistent with what is stored.
    console.warn('[Lithium] Failed to remove the wallpaper:', result);
    wallpaper = previous;
    await refreshPrefsFromStore().catch((err) => console.warn('[Lithium] Failed to re-read preferences:', err));
    reportCommitResult(result); // write-failed -> store.toast.writeFailed
  }
  applyWallpaper();
}

function updateIconPreview(dataUrl) {
  const preview = $('#icon-preview');
  const clearBtn = $('#icon-clear-btn');
  if (dataUrl) {
    preview.innerHTML = `<img src="${escapeAttr(dataUrl)}" style="width:100%;height:100%;object-fit:contain">`;
    clearBtn.classList.remove('hidden');
  } else {
    preview.innerHTML = `<span class="icon-preview-placeholder">${escapeHtml(t('dialog.edit.iconNone'))}</span>`;
    clearBtn.classList.add('hidden');
  }
}

const ICON_FALLBACK_STYLE = 'display:none;pointer-events:none';
const ICON_FALLBACK_STYLE_SM = 'display:none;pointer-events:none';
const FOLDER_PREVIEW_ICON = '<svg class="folder-slot-folder-icon" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"></path></svg>';
const FOLDER_PREVIEW_ICON_MINI = '<svg class="folder-mini-folder-icon" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"></path></svg>';

// Renders a single normal slot (1 child icon) in the large-folder slot grid.
function renderFolderNormalSlot(child) {
  if (!child) return `<div class="folder-slot-normal folder-slot-empty"></div>`;
  if (child.type === 'folder') {
    return `<div class="folder-slot-normal folder-slot-folder">${FOLDER_PREVIEW_ICON}</div>`;
  }
  const previewAttr = child.type === 'link' ? ` data-preview-child-id="${escapeAttr(child.id)}"` : '';
  const ch = escapeHtml(child.name.charAt(0));
  if (child.icon) {
    return `<div class="folder-slot-normal"${previewAttr}>${buildManagedImageTag({ src: child.icon, errorMode: 'show-sibling' })}<span class="folder-slot-letter" style="display:none">${ch}</span></div>`;
  }
  const cached = (window.iconCache && typeof window.iconCache.getCachedIcon === 'function')
    ? window.iconCache.getCachedIcon(child.url)
    : '';
  if (cached) {
    return `<div class="folder-slot-normal"${previewAttr}>${buildManagedImageTag({ src: cached, errorMode: 'show-sibling' })}<span class="folder-slot-letter" style="display:none">${ch}</span></div>`;
  }
  const fav = getFavicon(child.url);
  if (fav) {
    return `<div class="folder-slot-normal"${previewAttr}>${buildManagedImageTag({ src: fav, fallbackSrc: getFaviconFallback(child.url), errorMode: 'show-sibling' })}<span class="folder-slot-letter" style="display:none">${ch}</span></div>`;
  }
  return `<div class="folder-slot-normal"${previewAttr}><span class="folder-slot-letter">${ch}</span></div>`;
}

// Renders the last slot as a 2×2 mini-group of up to 4 icons.
function renderFolderMiniSlot(miniChildren) {
  let iconsHtml = '';
  for (const child of miniChildren) {
    if (!child) {
      iconsHtml += `<div class="folder-mini-icon folder-mini-icon-empty"></div>`;
      continue;
    }
    if (child.type === 'folder') {
      iconsHtml += `<div class="folder-mini-icon folder-mini-folder-slot">${FOLDER_PREVIEW_ICON_MINI}</div>`;
      continue;
    }
    const ch = escapeHtml(child.name.charAt(0));
    if (child.icon) {
      iconsHtml += `<div class="folder-mini-icon">${buildManagedImageTag({ src: child.icon, errorMode: 'show-sibling' })}<span class="folder-mini-letter" style="display:none">${ch}</span></div>`;
      continue;
    }
    const cached = (window.iconCache && typeof window.iconCache.getCachedIcon === 'function')
      ? window.iconCache.getCachedIcon(child.url)
      : '';
    if (cached) {
      iconsHtml += `<div class="folder-mini-icon">${buildManagedImageTag({ src: cached, errorMode: 'show-sibling' })}<span class="folder-mini-letter" style="display:none">${ch}</span></div>`;
      continue;
    }
    const fav = getFavicon(child.url);
    if (fav) {
      iconsHtml += `<div class="folder-mini-icon">${buildManagedImageTag({ src: fav, fallbackSrc: getFaviconFallback(child.url), errorMode: 'show-sibling' })}<span class="folder-mini-letter" style="display:none">${ch}</span></div>`;
    } else {
      iconsHtml += `<div class="folder-mini-icon"><span class="folder-mini-letter">${ch}</span></div>`;
    }
  }
  return `<div class="folder-slot-mini-group">${iconsHtml}</div>`;
}

function renderIcon(item) {
  // Tolerate items whose children field is missing or malformed: cloud and
  // migrated-local payloads can contain weather/link items without children.
  const children = Array.isArray(item.children) ? item.children : [];
  const ch = escapeHtml(item.name.charAt(0));
  const isExpandedLink = item.type === 'link' && getItemSize(item) !== '1x1';
  if (item.type === 'link') {
    if (item.icon) {
      const content = `${buildManagedImageTag({ src: item.icon, style: ICON_STYLE, errorMode: 'show-sibling' })}<span class="icon-letter" style="${ICON_FALLBACK_STYLE}">${ch}</span>`;
      return isExpandedLink ? `<div class="grid-item-link-preview">${content}</div>` : content;
    }
    const cached = (window.iconCache && typeof window.iconCache.getCachedIcon === 'function')
      ? window.iconCache.getCachedIcon(item.url)
      : '';
    if (cached) {
      const content = `${buildManagedImageTag({ src: cached, style: ICON_STYLE, errorMode: 'show-sibling' })}<span class="icon-letter" style="${ICON_FALLBACK_STYLE}">${ch}</span>`;
      return isExpandedLink ? `<div class="grid-item-link-preview">${content}</div>` : content;
    }
    const favicon = getFavicon(item.url);
    if (favicon) {
      const content = `${buildManagedImageTag({ src: favicon, style: ICON_STYLE, fallbackSrc: getFaviconFallback(item.url), errorMode: 'show-sibling' })}<span class="icon-letter" style="${ICON_FALLBACK_STYLE}">${ch}</span>`;
      return isExpandedLink ? `<div class="grid-item-link-preview">${content}</div>` : content;
    }
    const content = `<span class="icon-letter" style="pointer-events:none">${ch}</span>`;
    return isExpandedLink ? `<div class="grid-item-link-preview">${content}</div>` : content;
  }

  if (item.icon) {
    return `${buildManagedImageTag({ src: item.icon, style: ICON_STYLE, errorMode: 'show-sibling' })}<span class="icon-letter" style="${ICON_FALLBACK_STYLE}">${ch}</span>`;
  }

  if (children.length === 0) {
    return `<svg class="grid-folder-icon" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"></path></svg>`;
  }

  const sz = getItemSize(item);
  const layout = FOLDER_SLOT_LAYOUTS[sz];

  if (!layout) {
    // 1x1: existing 2×2 mini-grid preview
    const previews = children.slice(0, 4);
    const empties = 4 - previews.length;
    let cells = previews.map(c => {
      const cch = escapeHtml(c.name.charAt(0));
      if (c.icon) {
        return `<div class="folder-preview-cell">${buildManagedImageTag({ src: c.icon, errorMode: 'show-sibling' })}<span class="icon-letter-sm" style="${ICON_FALLBACK_STYLE_SM}">${cch}</span></div>`;
      }
      const cached = (window.iconCache && typeof window.iconCache.getCachedIcon === 'function')
        ? window.iconCache.getCachedIcon(c.url)
        : '';
      if (cached) {
        return `<div class="folder-preview-cell">${buildManagedImageTag({ src: cached, errorMode: 'show-sibling' })}<span class="icon-letter-sm" style="${ICON_FALLBACK_STYLE_SM}">${cch}</span></div>`;
      }
      const fav = getFavicon(c.url);
      if (fav) return `<div class="folder-preview-cell">${buildManagedImageTag({ src: fav, fallbackSrc: getFaviconFallback(c.url), errorMode: 'show-sibling' })}<span class="icon-letter-sm" style="${ICON_FALLBACK_STYLE_SM}">${cch}</span></div>`;
      return `<div class="folder-preview-cell"><span class="icon-letter-sm" style="pointer-events:none">${cch}</span></div>`;
    }).join('');
    for (let i = 0; i < empties; i++) {
      cells += `<div class="folder-preview-cell empty"></div>`;
    }
    return `<div class="folder-preview-grid">${cells}</div>`;
  }

  // Large sizes: slot-based layout.
  // (cols * rows - 1) normal icon slots + 1 last slot.
  // The last slot is a mini-group (2×2 thumbnails) only when 2+ icons remain after the
  // normal slots; if only 0 or 1 icon remains, show it as a full-size normal slot.
  const { cols, rows } = layout;
  const totalSlots = cols * rows;
  const normalCount = totalSlots - 1;
  let slotsHtml = '';
  for (let i = 0; i < normalCount; i++) {
    slotsHtml += renderFolderNormalSlot(children[i] || null);
  }
  if (children.length <= normalCount + 1) {
    slotsHtml += renderFolderNormalSlot(children[normalCount] || null);
  } else {
    const miniChildren = [];
    for (let i = normalCount; i < normalCount + 4; i++) {
      miniChildren.push(children[i] || null);
    }
    slotsHtml += renderFolderMiniSlot(miniChildren);
  }
  return `<div class="folder-slot-grid" style="grid-template-columns:repeat(${cols},var(--rt-base-card-size));grid-template-rows:repeat(${rows},var(--rt-base-card-size))">${slotsHtml}</div>`;
}

function createGridItemHTML(item) {
  const sz = getItemSize(item);
  return `
    <div class="grid-item-wrap" data-id="${escapeAttr(item.id)}" data-size="${sz}">
      <div class="grid-item-action-area">
        <div class="grid-item-card" data-action="click-item" data-item-type="${escapeAttr(item.type)}" draggable="true">
          ${renderIcon(item)}
        </div>
      </div>
      <span class="grid-item-name">${escapeHtml(item.name)}</span>
    </div>`;
}

function renderGrid(container, itemsList, options = {}) {
  const { showAddCard = true } = options;
  let html = '<div>';
  for (const item of itemsList) {
    html += createGridItemHTML(item);
  }
  if (showAddCard) {
    html += `
      <div class="grid-item-wrap add-wrap">
        <div class="grid-item-action-area">
          <div class="add-card" data-action="add">
            <svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><line x1="12" y1="5" x2="12" y2="19"/><line x1="5" y1="12" x2="19" y2="12"/></svg>
          </div>
        </div>
      </div>`;
  }
  html += '</div>';
  container.innerHTML = html;
}

function getGridItemMetrics(size, colWidth, gap) {
  const baseCard = Math.min(colWidth, 64);
  const layout = FOLDER_SLOT_LAYOUTS[size];
  if (!layout) {
    return { wrapHeight: null, cardWidth: baseCard, cardHeight: baseCard };
  }

  return {
    wrapHeight: layout.rows * colWidth + (layout.rows - 1) * gap,
    cardWidth: (layout.cols - 1) * (colWidth + gap) + baseCard,
    cardHeight: (layout.rows - 1) * (colWidth + gap) + baseCard,
  };
}

function updateGridItemSizes() {
  document.querySelectorAll('.grid-area > div, .modal-body > div').forEach(gridEl => {
    const cs = getComputedStyle(gridEl);
    const colStr = cs.getPropertyValue('grid-template-columns');
    const firstTrack = colStr.split(' ').find(Boolean);
    const colWidth = parseFloat(firstTrack);
    if (!colWidth || isNaN(colWidth)) return;

    const gap = parseFloat(cs.getPropertyValue('gap')) ||
                parseFloat(cs.getPropertyValue('column-gap')) || 16;

    gridEl.querySelectorAll('.grid-item-wrap[data-size]').forEach(wrap => {
      const size = wrap.dataset.size;
      const baseCard = Math.min(colWidth, 64);
      const { wrapHeight, cardWidth, cardHeight } = getGridItemMetrics(size, colWidth, gap);
      const miniGap = 2;
      const miniCell = Math.max(1, (baseCard - miniGap) / 2);
      const miniRadius = Math.max(1, Math.min(Math.floor(miniCell / 2), Math.round(miniCell * 0.25)));

      wrap.style.setProperty('--rt-base-card-size', Math.round(baseCard) + 'px');
      wrap.style.setProperty('--rt-card-w', Math.round(cardWidth) + 'px');
      wrap.style.setProperty('--rt-card-h', Math.round(cardHeight) + 'px');
      wrap.style.setProperty('--rt-preview-icon-size', Math.max(20, Math.round(baseCard * 0.625)) + 'px');
      wrap.style.setProperty('--rt-preview-letter-size', Math.max(14, Math.round(baseCard * 0.46875)) + 'px');
      wrap.style.setProperty('--rt-folder-mini-gap', miniGap + 'px');
      wrap.style.setProperty('--rt-folder-mini-radius', miniRadius + 'px');
      wrap.style.setProperty('--rt-folder-mini-letter-size', Math.max(8, Math.round(baseCard * 0.125)) + 'px');
      wrap.style.height = wrapHeight ? Math.round(wrapHeight) + 'px' : '';
    });
  });
}

function render() {
  renderGrid($('#grid-container'), items, { showAddCard: true });

  if (currentFolderId) {
    const folder = findItem(items, currentFolderId);
    if (folder && folder.type === 'folder') {
      const overlay = $('#folder-overlay');
      const wasHidden = overlay.classList.contains('hidden');
      overlay.classList.remove('hidden');
      // A rename in progress keeps its input and typing (ruling R-T12b); the title is rendered
      // again when it ends. A title replaced for any other reason abandons the rename.
      const keepTitle = !wasHidden && _folderRename !== null && _folderRename.folderId === folder.id && _folderRename.input.isConnected;
      if (!keepTitle) _folderRename = null;
      if (!keepTitle) $('#folder-title').innerHTML = `
        <div class="folder-title-icon">
          <svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"></path></svg>
        </div>
        <span class="folder-name-display">${escapeHtml(folder.name)}</span>
        <button type="button" class="folder-rename-btn" data-action="rename-folder" title="${escapeAttr(t('folder.renameTitle'))}" aria-label="${escapeAttr(t('folder.renameTitle'))}">
          <svg xmlns="http://www.w3.org/2000/svg" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"></path><path d="M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z"></path></svg>
        </button>`;
      renderGrid($('#folder-grid'), folder.children, { showAddCard: false });
      if (wasHidden) {
        const modal = $('#folder-modal');
        modal.classList.remove('folder-opening', 'folder-closing');
        overlay.classList.remove('overlay-opening', 'overlay-closing');
        modal.getBoundingClientRect(); // force reflow
        modal.classList.add('folder-opening');
        overlay.classList.add('overlay-opening');
        modal.addEventListener('animationend', () => {
          modal.classList.remove('folder-opening');
        }, { once: true });
        overlay.addEventListener('animationend', () => {
          overlay.classList.remove('overlay-opening');
        }, { once: true });
      }
    }
  } else {
    $('#folder-overlay').classList.add('hidden');
  }

  updateGridItemSizes();
}

function closeFolderWithAnimation() {
  const overlay = $('#folder-overlay');
  const modal = $('#folder-modal');
  if (!modal || overlay.classList.contains('hidden')) {
    currentFolderId = null;
    render();
    return;
  }
  modal.classList.remove('folder-opening');
  modal.classList.add('folder-closing');
  overlay.classList.remove('overlay-opening');
  overlay.classList.add('overlay-closing');
  let done = false;
  const finish = () => {
    if (done) return;
    done = true;
    modal.classList.remove('folder-closing');
    overlay.classList.remove('overlay-closing');
    currentFolderId = null;
    render();
  };
  overlay.addEventListener('animationend', finish, { once: true });
  setTimeout(finish, 320);
}

// Folder inline rename. Swaps the display span for an input; commit on
// Enter or blur, cancel on Escape. The 50-char cap prevents pathological
// strings from breaking the header layout — display itself ellipsises via
// max-width on .folder-name-display, but capping at the source is safer.
//
// The `!input.isConnected` guard inside commit/cancel matters: after we
// re-render the title we wipe the input from the DOM, but the queued blur
// event still fires synchronously afterwards and would re-enter commit
// (and incorrectly save the user's typed value when they pressed Escape).
// Checking `isConnected` lets the second invocation no-op cleanly.
const FOLDER_NAME_MAX_LEN = 50;

// The folder rename in progress ({ folderId, input }) or null: while it lasts, render() leaves the
// folder title alone, so another page's write does not wipe the typing (ruling R-T12b).
let _folderRename = null;

function enterFolderRenameMode() {
  if (!currentFolderId) return;
  const folder = findItem(items, currentFolderId);
  if (!folder) return;
  const folderId = folder.id;
  const originalName = folder.name;
  const display = $('#folder-title .folder-name-display');
  const renameBtn = $('#folder-title .folder-rename-btn');
  if (!display || !renameBtn) return;

  const input = document.createElement('input');
  input.type = 'text';
  input.className = 'folder-name-input';
  input.value = originalName;
  input.maxLength = FOLDER_NAME_MAX_LEN;
  input.setAttribute('aria-label', t('folder.renameTitle'));

  display.replaceWith(input);
  renameBtn.style.display = 'none';
  const rename = { folderId, input };
  _folderRename = rename;
  // Only the rename this input belongs to may end it (an abandoned one's late blur does nothing).
  const end = () => {
    if (!input.isConnected || _folderRename !== rename) return false;
    _folderRename = null;
    return true;
  };
  input.focus();
  input.select();

  const commit = () => {
    if (!end()) return;
    const next = input.value.trim().slice(0, FOLDER_NAME_MAX_LEN);
    // By id (spec §6.2): applied to the folder as stored; one removed meanwhile aborts (Q10).
    if (next && next !== originalName) runCommit(LithiumMutations.setItemFields(folderId, { name: next }));
    render();   // restores display span + rename button from the store; the data event shows the new name
  };
  const cancel = () => {
    if (!end()) return;
    render();
  };
  const restoreFocus = () => {
    // After render() the rename button is a fresh DOM node, so requery.
    $('#folder-title .folder-rename-btn')?.focus();
  };

  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); commit(); restoreFocus(); }
    else if (e.key === 'Escape') { e.preventDefault(); cancel(); restoreFocus(); }
  });
  // Blur (click-outside): commit silently without grabbing focus back — the
  // user explicitly moved focus elsewhere, so don't fight them.
  input.addEventListener('blur', commit);
}

function setUrlFieldVisible(visible) {
  const wrap = $('#url-field-wrap');
  if (wrap) wrap.style.display = visible ? '' : 'none';
}

function showEditModal(item, isInsideFolder) {
  editingItemId = item ? item.id : null;
  editingShown = item ? { type: item.type, name: item.name || '', url: item.url || '', icon: item.icon || '' } : null;
  editingParentId = !item && isInsideFolder ? currentFolderId : null;
  pendingIcon = '';
  const overlay = $('#edit-overlay');
  overlay.classList.remove('hidden');

  $('#edit-title').textContent = item ? t('dialog.edit.edit') : t('dialog.edit.add');
  $('#edit-name').value = item?.name || '';
  $('#edit-url').value = item?.url || '';

  const icon = item?.icon || '';
  updateIconPreview(icon);
  if (icon) {
    pendingIcon = icon;
    $('#icon-upload-btn').textContent = t('dialog.edit.iconUploadDone');
  } else {
    $('#icon-upload-btn').textContent = t('dialog.edit.iconUpload');
  }

  const typeToggle = $('#type-toggle');
  if (item || isInsideFolder) {
    // Edit mode (or add inside a folder where only links are allowed):
    // hide the type tabs and let the item's actual type drive field visibility.
    typeToggle.style.display = 'none';
    setUrlFieldVisible(item?.type !== 'folder');
  } else {
    typeToggle.style.display = 'flex';
    setActiveType(item?.type || 'link');
  }

  $('#edit-name').focus();
}

function hideEditModal() {
  // The icon cropper is only opened from this modal: it closes with it (cancelled), so a later
  // confirm cannot set pendingIcon on a hidden modal (Q10, ruling R-FIN6).
  _iconCropCancel?.();
  editingItemId = null;
  editingShown = null;
  editingParentId = null;
  pendingIcon = '';
  $('#edit-overlay').classList.add('hidden');
  resetTypeToggle();
}

function resetTypeToggle() {
  $('#type-toggle').style.display = '';
  setUrlFieldVisible(true);
  $$('.type-btn').forEach(btn => {
    if (btn.dataset.type === 'link') {
      btn.classList.add('type-btn-active');
    } else {
      btn.classList.remove('type-btn-active');
    }
  });
}

function setActiveType(type) {
  $$('.type-btn').forEach(btn => {
    if (btn.dataset.type === type) {
      btn.classList.add('type-btn-active');
    } else {
      btn.classList.remove('type-btn-active');
    }
  });
  setUrlFieldVisible(type === 'link');
}

function getCurrentType() {
  const active = document.querySelector('.type-btn.type-btn-active');
  return active ? active.dataset.type : 'link';
}

// ---- Store quarantine prompt (overview P9, spec §6.7; Penpot 04 Dialogs `Quarantine`) ----
// Driven by LithiumStore's `quarantine` events. 「暂不同步」 secondary, 「继续同步」 primary.
let quarantinePromptDismissedAt = null; // `at` of the record the user chose "not now" for
// The record the prompt shows (spec §17 row 31): a choice is made about THIS record, so resolve()
// gets it as `prompted` and answers 'record-changed' if the stored one moved on since.
let quarantinePromptRecord = null;
let quarantineUiBound = false;
let quarantinePromptReturnTo = null; // focus before the prompt opened (focus rule F)

function getQuarantineStore() {
  const store = globalThis.LithiumStore;
  return store && store.quarantine ? store : null;
}

// With cloud backups referenced (cloudBackupKeys, M-2) the prompt says the cloud
// has unrecognized content too: one "continue" covers both (user ruling 2026-12-03).
function renderQuarantinePromptText(q) {
  const body = $('#store-quarantine-body');
  if (!body) return;
  const cloudLossy = !!q && Array.isArray(q.cloudBackupKeys) && q.cloudBackupKeys.length > 0;
  body.textContent = t(cloudLossy ? 'store.quarantine.bodyWithCloud' : 'store.quarantine.body', { count: q ? q.droppedCount : 0 });
}

function showQuarantinePrompt(q) {
  const overlay = $('#store-quarantine-overlay');
  if (!overlay) return;
  // Every quarantine event shows it again: the record and the text always follow
  // `q` (a choice is about the record shown), the focus only on hidden -> visible.
  quarantinePromptRecord = q;
  renderQuarantinePromptText(q);
  if (!overlay.classList.contains('hidden')) return;
  quarantinePromptReturnTo = document.activeElement;
  overlay.classList.remove('hidden');
  $('#store-quarantine-not-now')?.focus();
}

// Hidden already (start-up, every quarantine event without a question, the
// second hide of 'not-now'): nothing to do, the focus included.
function hideQuarantinePrompt() {
  const overlay = $('#store-quarantine-overlay');
  if (!overlay || overlay.classList.contains('hidden')) return;
  const wasInside = overlay.contains(document.activeElement);
  const returnTo = quarantinePromptReturnTo;
  overlay.classList.add('hidden');
  quarantinePromptReturnTo = null;
  restoreFocusAfterDialog(returnTo, wasInside);
}

// Re-derives the prompt and the sidebar hint from the store's quarantine state.
function syncQuarantineUi() {
  const store = getQuarantineStore();
  if (!store) return;
  const q = store.quarantine.get();
  const active = !!q && q.consent === null;
  $('#store-quarantine-hint')?.classList.toggle('hidden', !active);
  if (!active) {
    hideQuarantinePrompt();
    return;
  }
  if (quarantinePromptDismissedAt === q.at) hideQuarantinePrompt();
  else showQuarantinePrompt(q);
}

async function handleQuarantineChoice(choice) {
  const store = getQuarantineStore();
  if (!store) return;
  const prompted = quarantinePromptRecord;
  if (choice === 'not-now') {
    if (prompted) quarantinePromptDismissedAt = prompted.at;
    hideQuarantinePrompt();
  }
  const result = await store.quarantine.resolve(choice, { prompted });
  // The stored record moved on since the prompt was shown (a cloud backup was appended, another
  // page replaced it): ask again about the current one, nothing was written.
  if (result === 'record-changed') {
    const current = store.quarantine.get();
    if (current && current.consent === null) showQuarantinePrompt(current);
    else syncQuarantineUi();
    return;
  }
  // 'not-now' saves nothing, so it has nothing to report as failed (ledger T3).
  if (result !== 'ok' && choice === 'continue') {
    showToast(t('store.quarantine.writeFailed'), 'error');
    return;
  }
  syncQuarantineUi();
}

// Safe to call before the store has loaded (nothing is shown until a
// quarantine record exists) and again after it has: the subscription catches
// later changes, the immediate sync catches a load that already finished.
function setupQuarantineUi() {
  const store = getQuarantineStore();
  if (!store || quarantineUiBound) return;
  quarantineUiBound = true;
  $('#store-quarantine-continue')?.addEventListener('click', () => { handleQuarantineChoice('continue'); });
  $('#store-quarantine-not-now')?.addEventListener('click', () => { handleQuarantineChoice('not-now'); });
  store.subscribe((event) => {
    if (event.type === 'quarantine') syncQuarantineUi();
  });
  syncQuarantineUi();
}

function openDeleteConfirm(id) {
  itemToDeleteId = id;
  $('#delete-overlay').classList.remove('hidden');
}

// Modals whose Escape is handled by firebase.js, so the central handler must
// stay out: on the sync-conflict dialog Escape means "Decide later" (it only
// hides the dialog; see _handleFirebaseDialogsEscape there).
function isEscapeBlockedByModal() {
  const el = document.getElementById('sync-conflict-overlay');
  return !!el && !el.classList.contains('hidden');
}

function hideDeleteConfirm() {
  itemToDeleteId = null;
  $('#delete-overlay').classList.add('hidden');
}

// Resolves the CommitResult (undefined when nothing was to delete). A target
// already removed elsewhere aborts as target-missing (Q10).
function confirmDelete() {
  if (!itemToDeleteId) return undefined;
  const pending = runCommit(LithiumMutations.removeItemById(itemToDeleteId));
  hideDeleteConfirm();
  return pending.then((result) => {
    // The data event has re-assigned the mirror by now: prune against what is stored.
    if (result.status === 'ok' && window.iconCache) window.iconCache.pruneOrphans(items).catch(() => {});
    return result;
  });
}

function handleSaveItem(e) {
  e.preventDefault();
  const name = $('#edit-name').value.trim();
  if (!name) return undefined;

  const isExisting = editingItemId !== null;
  const isInsideFolder = !isExisting && editingParentId !== null;
  const type = isExisting ? editingShown.type : (isInsideFolder ? 'link' : getCurrentType());
  const url = type === 'link' ? $('#edit-url').value.trim() : undefined;
  const icon = pendingIcon || '';

  if (type === 'link' && (!url || !isValidUrl(url))) return undefined;

  // An edit names the item's id and only the fields the user changed (spec §4.7): other items, and
  // other fields of this one, changed elsewhere survive; a target removed meanwhile aborts as
  // target-missing (Q10). A new item gets its id here (an add re-run never adds a second copy) and
  // goes to the folder the modal was opened in; a folder removed meanwhile aborts as parent-missing.
  let pending;
  if (isExisting) {
    const changed = {};
    if (name !== editingShown.name) changed.name = name;
    if (type === 'link' && url !== editingShown.url) changed.url = url;
    if (icon !== editingShown.icon) changed.icon = icon;
    pending = Object.keys(changed).length > 0
      ? runCommit(LithiumMutations.setItemFields(editingItemId, changed))
      : Promise.resolve({ status: 'unchanged' });
  } else {
    pending = runCommit(LithiumMutations.addItem(
      { id: generateId(), type, name, url, icon, size: '1x1', ...(type === 'folder' ? { children: [] } : {}) },
      isInsideFolder ? { parentId: editingParentId } : {},
    ));
  }
  hideEditModal();

  // For links without a user-uploaded custom icon, fetch the favicon. On edit
  // we force a re-fetch so the user can use "edit → save" to refresh a stale
  // icon for that single shortcut.
  if (type === 'link' && url && !icon && window.iconCache) {
    Promise.resolve().then(async () => {
      try {
        const dataURL = await window.iconCache.ensureIconForUrl(url, { force: isExisting });
        if (dataURL) render();
      } catch {}
    });
  }
  return pending;
}

// --- FLIP drag animation helpers ---

function captureGridPositions() {
  const map = {};
  document.querySelectorAll('.grid-item-wrap[data-id]').forEach(el => {
    const rect = el.getBoundingClientRect();
    map[el.dataset.id] = { x: rect.left, y: rect.top };
  });
  return map;
}

function animateGridFlip(oldPositions) {
  const DURATION = 260;
  const EASING = 'cubic-bezier(0.25, 0.46, 0.45, 0.94)';
  document.querySelectorAll('.grid-item-wrap[data-id]').forEach(el => {
    const old = oldPositions[el.dataset.id];
    if (!old) return;
    const newRect = el.getBoundingClientRect();
    const dx = old.x - newRect.left;
    const dy = old.y - newRect.top;
    if (Math.abs(dx) < 0.5 && Math.abs(dy) < 0.5) return;
    el.style.transform = `translate(${dx}px,${dy}px)`;
    el.style.transition = 'none';
    el.getBoundingClientRect(); // force reflow
    el.style.transition = `transform ${DURATION}ms ${EASING}`;
    el.style.transform = '';
    let cleaned = false;
    const cleanup = () => {
      if (cleaned) return;
      cleaned = true;
      el.style.transform = '';
      el.style.transition = '';
    };
    el.addEventListener('transitionend', cleanup, { once: true });
    setTimeout(cleanup, DURATION + 60);
  });
}

// Commits a mutator that moves grid items and, once it lands (its data event has
// re-rendered the grid), animates the moves from the positions before. Resolves
// the CommitResult.
async function commitWithFlip(mutator, opts) {
  const flipSnap = captureGridPositions();
  const result = await runCommit(mutator, opts);
  if (result.status === 'ok') animateGridFlip(flipSnap);
  return result;
}

function clearDragVisuals() {
  document.querySelectorAll('.grid-item-dragging').forEach(el => el.classList.remove('grid-item-dragging'));
  document.querySelectorAll('.grid-item-combine').forEach(el => el.classList.remove('grid-item-combine'));
  document.querySelectorAll('.drag-indicator').forEach(el => el.remove());
  document.querySelectorAll('.drag-over-folder-bg').forEach(el => el.classList.remove('drag-over-folder-bg'));
  document.querySelectorAll('.move-to-main-hint').forEach(el => el.remove());
}

function applyDragVisuals() {
  clearDragVisuals();
  if (!dragState) return;

  const activeEl = document.querySelector(`.grid-item-wrap[data-id="${escapeSelectorValue(dragState.activeId)}"] .grid-item-action-area`);
  if (activeEl) activeEl.classList.add('grid-item-dragging');

  if (!dragState.overId) return;

  if (dragState.overId === 'main-bg') {
    const overlay = $('#folder-overlay');
    overlay.classList.add('drag-over-folder-bg');
    const hint = document.createElement('div');
    hint.className = 'move-to-main-hint';
    hint.textContent = t('drag.moveToHomeHint');
    overlay.appendChild(hint);
    return;
  }

  const targetWrap = document.querySelector(`.grid-item-wrap[data-id="${escapeSelectorValue(dragState.overId)}"]`);
  if (!targetWrap) return;
  const targetArea = targetWrap.querySelector('.grid-item-action-area');

  if (dragState.action === 'combine' && targetArea) {
    targetArea.classList.add('grid-item-combine');
  } else if (dragState.action === 'before' || dragState.action === 'after') {
    const ind = document.createElement('div');
    ind.className = `drag-indicator ${dragState.action === 'before' ? 'left' : 'right'}`;
    targetWrap.appendChild(ind);
  }
}

// The drag records the rev it started on: the drop commits with it as expectRev
// (spec §4.7), so a drop planned on a grid changed since writes nothing (stale).
function handleDragStart(e, id) {
  // The rev of the snapshot on display (not a newer one whose event has not been applied yet).
  dragState = { activeId: id, overId: null, action: null, rev: _appliedSnapshot?.rev };
  e.dataTransfer.setData('text/plain', id);
  e.dataTransfer.effectAllowed = 'move';
  requestAnimationFrame(() => applyDragVisuals());
}

function updateDragStateForTarget(targetId, rect, clientX, clientY, allowCombine = true) {
  if (!dragState || dragState.activeId === targetId) return;

  const x = clientX - rect.left;
  const ratio = rect.width ? x / rect.width : 0.5;

  const activeItem = findItem(items, dragState.activeId);
  const isInsideFolder = !!currentFolderId;
  const preventCombine = isInsideFolder || activeItem?.type === 'folder' || !allowCombine;

  const thresholdLeft = preventCombine ? 0.5 : 0.3;
  const thresholdRight = preventCombine ? 0.5 : 0.7;

  let action;
  if (preventCombine && clientY < rect.top) action = 'before';
  else if (preventCombine && clientY > rect.bottom) action = 'after';
  else if (ratio < thresholdLeft) action = 'before';
  else if (ratio >= thresholdRight) action = 'after';
  else action = 'combine';

  if (dragState.overId === targetId && dragState.action === action) return;
  dragState = { ...dragState, overId: targetId, action };
  applyDragVisuals();
}

function handleDragOver(e, targetId, targetEl, allowCombine = true) {
  e.preventDefault();
  updateDragStateForTarget(targetId, targetEl.getBoundingClientRect(), e.clientX, e.clientY, allowCombine);
}

function getGridDropTargetAtPoint(target, clientX, clientY) {
  if (!dragState) return null;

  const gridHost = target.closest('.grid-area, .modal-body');
  if (!gridHost) return null;

  const gridEl = gridHost.firstElementChild;
  if (!gridEl) return null;

  const candidates = Array.from(gridEl.querySelectorAll('.grid-item-wrap[data-id]'))
    .filter(wrap => wrap.dataset.id !== dragState.activeId);
  if (!candidates.length) return null;

  let closest = null;
  let closestDistance = Infinity;

  candidates.forEach(wrap => {
    const rect = wrap.getBoundingClientRect();
    const dx = clientX < rect.left ? rect.left - clientX : clientX > rect.right ? clientX - rect.right : 0;
    const dy = clientY < rect.top ? rect.top - clientY : clientY > rect.bottom ? clientY - rect.bottom : 0;
    const distance = Math.hypot(dx, dy);
    if (distance < closestDistance) {
      closest = { wrap, rect };
      closestDistance = distance;
    }
  });

  return closest;
}

// Where a drop over an item puts the dragged one (updateDragStateForTarget).
const DROP_ACTIONS = Object.freeze(['before', 'after', 'combine']);

// Resolves the CommitResult (undefined when nothing was dropped).
function handleDrop(e, targetId) {
  e.preventDefault();
  e.stopPropagation();
  const resolvedTargetId = targetId || dragState?.overId;
  if (!dragState || !resolvedTargetId || dragState.activeId === resolvedTargetId) {
    dragState = null;
    clearDragVisuals();
    return undefined;
  }

  const { activeId, action, rev } = dragState;
  dragState = null;
  clearDragVisuals();
  if (!DROP_ACTIONS.includes(action)) return undefined;

  return commitWithFlip(LithiumMutations.moveItem(activeId, resolvedTargetId, action), { expectRev: rev });
}

function handleDragEnd() {
  dragState = null;
  clearDragVisuals();
  const overlay = $('#folder-overlay');
  if (overlay) {
    overlay.classList.remove('drag-over-folder-bg');
    overlay.querySelectorAll('.move-to-main-hint').forEach(el => el.remove());
  }
}

function handleDragOverFolderBg(e) {
  e.preventDefault();
  if (dragState && currentFolderId) {
    if (dragState.action !== 'move-to-main') {
      dragState = { ...dragState, overId: 'main-bg', action: 'move-to-main' };
      applyDragVisuals();
    }
  }
}

// Resolves the CommitResult (undefined when nothing was dropped).
function handleDropFolderBg(e) {
  e.preventDefault();
  if (!dragState || dragState.action !== 'move-to-main') return undefined;
  const { activeId, rev } = dragState;
  dragState = null;
  clearDragVisuals();
  return commitWithFlip(LithiumMutations.moveItemToMain(activeId), { expectRev: rev });
}

// Continent grouping for the timezone picker. Order = the order optgroups
// appear in the dropdown; Asia first because the default clock is Shanghai.
const CONTINENT_ORDER = ['asia', 'europe', 'americas', 'oceania', 'africa'];

function getContinentForTz(tz) {
  if (tz.startsWith('Asia/')) return 'asia';
  if (tz.startsWith('Europe/')) return 'europe';
  if (tz.startsWith('America/')) return 'americas';
  if (tz.startsWith('Australia/') || tz.startsWith('Pacific/')) return 'oceania';
  if (tz.startsWith('Africa/')) return 'africa';
  return 'other';
}

// "+8" / "+5:30" / "-5" → signed minutes for sorting.
function parseUtcOffsetMinutes(str) {
  const m = String(str).match(/^([+-])(\d+)(?::(\d+))?$/);
  if (!m) return 0;
  const sign = m[1] === '-' ? -1 : 1;
  return sign * (parseInt(m[2], 10) * 60 + (m[3] ? parseInt(m[3], 10) : 0));
}

function renderClockSettings() {
  const list = $('#clock-list');
  const now = new Date();

  const removeTitle = escapeAttr(t('dialog.clockSettings.removeTitle'));
  const MAX_CLOCKS = 2;

  // Annotate every entry with its current offset + continent once, then group
  // by continent and sort each group ascending by UTC offset.
  const annotated = TIMEZONE_CITIES.map(entry => {
    const offset = getTimezoneOffset(entry.tz, now);
    return {
      ...entry,
      offset,
      offsetMin: parseUtcOffsetMinutes(offset),
      continent: getContinentForTz(entry.tz),
    };
  });
  const groups = CONTINENT_ORDER
    .map(cont => ({
      cont,
      items: annotated
        .filter(a => a.continent === cont)
        .sort((a, b) => a.offsetMin - b.offsetMin),
    }))
    .filter(g => g.items.length);

  list.innerHTML = tempClocks.map((c, i) => {
    const tzOptions = groups.map(g => {
      const opts = g.items.map(item => {
        const selected = item.tz === c.tz ? ' selected' : '';
        const cityName = t('city.' + item.key);
        return `<option value="${item.tz}" data-key="${escapeAttr(item.key)}"${selected}>${escapeHtml(cityName)} (UTC${item.offset})</option>`;
      }).join('');
      return `<optgroup label="${escapeAttr(t('continent.' + g.cont))}">${opts}</optgroup>`;
    }).join('');

    return `
    <div class="clock-entry" data-clock-idx="${i}">
      <span class="clock-entry-index">${i + 1}</span>
      <select class="clock-tz-select">
        ${tzOptions}
      </select>
      <button type="button" class="clock-remove-btn" data-action="remove-clock" title="${removeTitle}">
        <svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>
      </button>
    </div>`;
  }).join('') +
  (tempClocks.length < MAX_CLOCKS
    ? `<button type="button" class="clock-add-entry" data-action="add-clock">
        <svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><line x1="12" y1="5" x2="12" y2="19"/><line x1="5" y1="12" x2="19" y2="12"/></svg>
        ${escapeHtml(t('dialog.clockSettings.add'))}
      </button>`
    : `<p class="clock-limit-msg">${escapeHtml(t('dialog.clockSettings.atLimit', { max: MAX_CLOCKS }))}</p>`);
}

// The stored clocks the open panel started from (Q5): a submit commits only
// while the store still holds them.
let clockPanelExpected = null;

function showClockSettings() {
  clockPanelExpected = deepClone(clocks);
  tempClocks = deepClone(getDisplayClocks());
  renderClockSettings();
  $('#clock-overlay').classList.remove('hidden');
}

function hideClockSettings() {
  tempClocks = [];
  $('#clock-overlay').classList.add('hidden');
}

function saveClockSettings() {
  const selects = $$('#clock-list .clock-tz-select');
  const newClocks = [];
  selects.forEach(sel => {
    const opt = sel.options[sel.selectedIndex];
    newClocks.push({
      id: generateId(),
      tz: sel.value,
      key: opt.dataset.key || getCityKeyForTz(sel.value) || null,
    });
  });
  const expectedPrev = clockPanelExpected ?? deepClone(clocks);
  hideClockSettings();
  clockPanelExpected = null;
  return commitClocks(expectedPrev, newClocks);
}

// Commits the clock list while the store still holds `expectedPrev`. If another
// page changed the clocks since the panel opened, the user is asked (Q5):
// overwrite re-submits against the clocks stored now, discard keeps theirs.
function commitClocks(expectedPrev, next) {
  return runCommit(LithiumMutations.setClocks(expectedPrev, next), undefined, {
    onPreconditionFailed: () => askClocksOverwrite(next),
  });
}

function askClocksOverwrite(next) {
  showStoreDialog({
    key: 'clocks-changed',
    titleKey: 'store.dialog.clocksChanged.title',
    bodyKey: 'store.dialog.clocksChanged.body',
    secondary: { id: 'discard', labelKey: 'store.dialog.clocksChanged.discard' },
    primary: {
      id: 'overwrite',
      labelKey: 'store.dialog.clocksChanged.overwrite',
      onClick: () => {
        // A page that became read-only meanwhile still submits: runCommit reports why it cannot.
        const current = LithiumStore.snapshot().fields;
        commitClocks(current ? current.clocks : [], next);
      },
    },
  });
}

const SVG_EXTERNAL_LINK = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/><polyline points="15 3 21 3 21 9"/><line x1="10" y1="14" x2="21" y2="3"/></svg>';
const SVG_EDIT = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"/><path d="M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z"/></svg>';
const SVG_TRASH = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="3 6 5 6 21 6"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/></svg>';
const SVG_PLUS = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><line x1="12" y1="5" x2="12" y2="19"/><line x1="5" y1="12" x2="19" y2="12"/></svg>';
const SVG_IMAGE = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="18" height="18" rx="2" ry="2"/><circle cx="8.5" cy="8.5" r="1.5"/><polyline points="21 15 16 10 5 21"/></svg>';
const SVG_X_CIRCLE = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><line x1="15" y1="9" x2="9" y2="15"/><line x1="9" y1="9" x2="15" y2="15"/></svg>';

function showContextMenu(e) {
  e.preventDefault();

  if (e.target.closest('#search-form, #edit-overlay, #delete-overlay, #engine-dropdown, .context-menu, #clock-overlay')) return;

  const menu = $('#context-menu');
  const gridCard = e.target.closest('.grid-item-card');
  const gridItem = gridCard?.closest('.grid-item-wrap');
  const clockArea = e.target.closest('.clocks-wrap, .clock-container');
  let html = '';

  if (clockArea) {
    contextTargetId = null;
    html += `<div class="ctx-item" data-ctx="clock-settings">${SVG_EDIT} ${escapeHtml(t('contextMenu.clockSettings'))}</div>`;
  } else if (gridItem) {
    const id = gridItem.dataset.id;
    const item = currentFolderId
      ? findItem(findItem(items, currentFolderId)?.children || [], id)
      : findItem(items, id);
    if (!item) return;

    contextTargetId = item.id;

    if (item.type === 'link') {
      html += `<div class="ctx-item" data-ctx="open-new-tab">${SVG_EXTERNAL_LINK} ${escapeHtml(t('contextMenu.openInNewTab'))}</div>`;
    }
    html += `<div class="ctx-item" data-ctx="edit">${SVG_EDIT} ${escapeHtml(t('contextMenu.edit'))}</div>`;
    if (!currentFolderId) {
      html += `<div class="ctx-sep"></div>`;
      html += `<div class="ctx-size-grid">`;
      for (const sz of SIZES) {
        const active = getItemSize(item) === sz ? ' size-active' : '';
        html += `<div class="ctx-size-btn${active}" data-ctx="size-${sz}">${SIZE_LABELS[sz]}</div>`;
      }
      html += `</div>`;
    }
    html += `<div class="ctx-sep"></div>`;
    html += `<div class="ctx-item ctx-danger" data-ctx="delete">${SVG_TRASH} ${escapeHtml(t('contextMenu.delete'))}</div>`;
  } else {
    if (currentFolderId) return;
    contextTargetId = null;
    html += `<div class="ctx-item" data-ctx="add">${SVG_PLUS} ${escapeHtml(t('contextMenu.addShortcut'))}</div>`;
    html += `<div class="ctx-item" data-ctx="wallpaper">${SVG_IMAGE} ${escapeHtml(t('contextMenu.changeWallpaper'))}</div>`;
    if (wallpaper) {
      html += `<div class="ctx-item ctx-danger" data-ctx="remove-wallpaper">${SVG_X_CIRCLE} ${escapeHtml(t('contextMenu.removeWallpaper'))}</div>`;
    }
  }

  menu.innerHTML = html;
  menu.classList.remove('hidden');

  requestAnimationFrame(() => {
    let x = e.clientX;
    let y = e.clientY;
    const mRect = menu.getBoundingClientRect();
    if (x + mRect.width > window.innerWidth) x = window.innerWidth - mRect.width - 8;
    if (y + mRect.height > window.innerHeight) y = window.innerHeight - mRect.height - 8;
    if (x < 0) x = 8;
    if (y < 0) y = 8;
    menu.style.left = x + 'px';
    menu.style.top = y + 'px';
  });
}

function hideContextMenu() {
  $('#context-menu').classList.add('hidden');
  contextTargetId = null;
}

// Resolves the CommitResult of a size change (undefined for the other actions).
function handleContextAction(action) {
  const id = contextTargetId;
  hideContextMenu();
  const item = id === null ? null : findItem(items, id);

  if (action.startsWith('size-')) {
    const newSize = action.slice(5);
    if (currentFolderId || !SIZES.includes(newSize) || !item) return undefined;
    return commitWithFlip(LithiumMutations.setItemSize(item.id, newSize));
  }

  switch (action) {
    case 'open-new-tab':
      if (item?.type === 'link' && isValidUrl(item.url)) window.open(item.url, '_blank');
      break;
    case 'edit':
      if (item) showEditModal(item, !!currentFolderId);
      break;
    case 'delete':
      if (item) openDeleteConfirm(item.id);
      break;
    case 'add':
      if (!currentFolderId) showEditModal(null, false);
      break;
    case 'wallpaper':
      $('#wallpaper-input').click();
      break;
    case 'remove-wallpaper':
      removeWallpaperAction();
      break;
    case 'clock-settings':
      showClockSettings();
      break;
  }
}

function setupEventListeners() {
  setInterval(updateClock, 1000);
  updateClock();

  $('#search-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const query = $('#search-input').value.trim();
    if (query) {
      const engine = getSelectedEngine();
      const targetUrl = engine.url.replace('%s', encodeURIComponent(query));
      if (isValidUrl(targetUrl)) window.location.href = targetUrl;
    }
  });

  $('#engine-trigger').addEventListener('click', (e) => {
    e.preventDefault();
    toggleEngineDropdown();
  });

  $('#engine-list').addEventListener('click', (e) => {
    const delBtn = e.target.closest('[data-action="delete-engine"]');
    if (delBtn) {
      e.stopPropagation();
      deleteEngine(delBtn.dataset.engineId);
      return;
    }
    const engineItem = e.target.closest('.engine-item');
    if (engineItem) {
      selectEngine(engineItem.dataset.engineId);
    }
  });

  $('#add-engine-btn').addEventListener('click', () => {
    const form = $('#add-engine-form');
    form.classList.toggle('hidden');
    if (!form.classList.contains('hidden')) {
      $('#new-engine-name').focus();
    }
  });

  $('#save-engine-btn').addEventListener('click', addEngine);
  $('#cancel-engine-btn').addEventListener('click', () => {
    $('#add-engine-form').classList.add('hidden');
    $('#new-engine-name').value = '';
    $('#new-engine-url').value = '';
  });

  document.addEventListener('click', (e) => {
    if (!$('#engine-dropdown').contains(e.target) && e.target !== $('#engine-trigger') && !$('#engine-trigger').contains(e.target)) {
      hideEngineDropdown();
    }
  });

  document.addEventListener('click', (e) => {
    const sidebar = $('#left-sidebar');
    const sidebarHandle = $('#left-sidebar-handle');
    if (!sidebar || !sidebar.classList.contains('is-open')) return;
    if (!sidebar.contains(e.target)) {
      sidebar.classList.remove('is-open');
      sidebarHandle?.setAttribute('aria-expanded', 'false');
    }
  });

  document.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-action]');
    if (!btn) return;
    const action = btn.dataset.action;
    if (action === 'delete-engine') return;

    const wrap = btn.closest('.grid-item-wrap');
    const id = wrap?.dataset.id;

    e.stopPropagation();

    switch (action) {
      case 'click-item': {
        if (dragState?.activeId) return;
        const item = currentFolderId
          ? findItem(findItem(items, currentFolderId)?.children || [], id)
          : findItem(items, id);
        if (!item) return;
        if (item.type === 'folder' && getItemSize(item) !== '1x1') {
          const previewSlot = e.target.closest('.folder-slot-normal[data-preview-child-id]');
          if (previewSlot) {
            const child = item.children.find(c => c.id === previewSlot.dataset.previewChildId);
            if (child?.type === 'link' && isValidUrl(child.url)) {
              window.location.href = child.url;
              return;
            }
          }
        }
        if (item.type === 'link' && isValidUrl(item.url)) window.location.href = item.url;
        else currentFolderId = item.id;
        render();
        break;
      }
      case 'add': {
        showEditModal(null, !!currentFolderId);
        break;
      }
    }
  });

  document.addEventListener('contextmenu', showContextMenu);

  $('#context-menu').addEventListener('click', (e) => {
    const ctxItem = e.target.closest('[data-ctx]');
    if (!ctxItem) return;
    e.stopPropagation();
    handleContextAction(ctxItem.dataset.ctx);
  });

  document.addEventListener('click', (e) => {
    if (!e.target.closest('.context-menu')) {
      hideContextMenu();
    }
  });

  document.addEventListener('dragstart', (e) => {
    const card = e.target.closest('.grid-item-card');
    if (!card) return;
    const wrap = card.closest('.grid-item-wrap');
    if (!wrap || !wrap.dataset.id) return;
    handleDragStart(e, wrap.dataset.id);
  });

  document.addEventListener('dragover', (e) => {
    const actionArea = e.target.closest('.grid-item-action-area');
    if (actionArea) {
      const wrap = actionArea.closest('.grid-item-wrap[data-id]');
      if (wrap && wrap.dataset.id) handleDragOver(e, wrap.dataset.id, actionArea, true);
      return;
    }

    const wrap = e.target.closest('.grid-item-wrap[data-id]');
    if (wrap && wrap.dataset.id) {
      handleDragOver(e, wrap.dataset.id, wrap, false);
      return;
    }

    const gapTarget = getGridDropTargetAtPoint(e.target, e.clientX, e.clientY);
    if (gapTarget) {
      e.preventDefault();
      updateDragStateForTarget(gapTarget.wrap.dataset.id, gapTarget.rect, e.clientX, e.clientY, false);
    }
  });

  document.addEventListener('drop', (e) => {
    const actionArea = e.target.closest('.grid-item-action-area');
    if (actionArea) {
      const wrap = actionArea.closest('.grid-item-wrap[data-id]');
      if (wrap && wrap.dataset.id) handleDrop(e, wrap.dataset.id);
      return;
    }

    const wrap = e.target.closest('.grid-item-wrap[data-id]');
    if (wrap && wrap.dataset.id) {
      updateDragStateForTarget(wrap.dataset.id, wrap.getBoundingClientRect(), e.clientX, e.clientY, false);
      handleDrop(e, wrap.dataset.id);
      return;
    }

    const gapTarget = getGridDropTargetAtPoint(e.target, e.clientX, e.clientY);
    if (gapTarget) {
      updateDragStateForTarget(gapTarget.wrap.dataset.id, gapTarget.rect, e.clientX, e.clientY, false);
      handleDrop(e, gapTarget.wrap.dataset.id);
    }
  });

  document.addEventListener('dragend', handleDragEnd);

  $('#folder-overlay').addEventListener('click', (e) => {
    if (e.target === $('#folder-overlay')) {
      closeFolderWithAnimation();
    }
  });
  $('#folder-overlay').addEventListener('dragover', (e) => {
    if (e.target === $('#folder-overlay')) handleDragOverFolderBg(e);
  });
  $('#folder-overlay').addEventListener('drop', (e) => {
    if (e.target === $('#folder-overlay')) handleDropFolderBg(e);
  });

  $('#folder-close').addEventListener('click', () => {
    closeFolderWithAnimation();
  });

  // Folder inline rename — click the pencil icon to swap the display span
  // for an input, type new name, then commit on Enter/blur or cancel on Esc.
  $('#folder-title').addEventListener('click', (e) => {
    if (e.target.closest('[data-action="rename-folder"]')) {
      enterFolderRenameMode();
    }
  });

  $('#delete-cancel').addEventListener('click', hideDeleteConfirm);
  $('#delete-confirm').addEventListener('click', confirmDelete);

  $('#edit-close').addEventListener('click', hideEditModal);
  $('#edit-form').addEventListener('submit', handleSaveItem);

  $$('.type-btn').forEach(btn => {
    btn.addEventListener('click', () => setActiveType(btn.dataset.type));
  });

  $('#wallpaper-input').addEventListener('change', handleWallpaperUpload);
  $('#sidebar-wallpaper-upload-btn')?.addEventListener('click', () => {
    $('#wallpaper-input').click();
  });
  $('#sidebar-wallpaper-clear-btn')?.addEventListener('click', () => {
    if (!wallpaper) return;
    removeWallpaperAction();
  });

  $('#refresh-icons-btn')?.addEventListener('click', handleRefreshAllIcons);

  $('#lang-toggle')?.addEventListener('click', () => {
    if (window.I18N) window.I18N.setLang(window.I18N.getNextLang());
  });

  const blurRange = $('#wallpaper-blur-range');
  const dimRange = $('#wallpaper-dim-range');
  if (blurRange) {
    blurRange.addEventListener('input', (e) => {
      _effectDragging = 'blur';
      wallpaperBlur = parseInt(e.target.value, 10);
      applyWallpaperEffects();
    });
    blurRange.addEventListener('change', () => {
      _effectDragging = null;
      saveWallpaperEffect('blur');
    });
    for (const type of ['pointerup', 'pointercancel', 'blur']) blurRange.addEventListener(type, endEffectDrag);
  }
  if (dimRange) {
    dimRange.addEventListener('input', (e) => {
      _effectDragging = 'dim';
      wallpaperDim = parseInt(e.target.value, 10);
      applyWallpaperEffects();
    });
    dimRange.addEventListener('change', () => {
      _effectDragging = null;
      saveWallpaperEffect('dim');
    });
    for (const type of ['pointerup', 'pointercancel', 'blur']) dimRange.addEventListener(type, endEffectDrag);
  }

  $('#icon-upload-btn').addEventListener('click', () => {
    $('#edit-icon-file').click();
  });

  $('#icon-clear-btn').addEventListener('click', () => {
    pendingIcon = '';
    updateIconPreview('');
    $('#icon-upload-btn').textContent = t('dialog.edit.iconUpload');
  });

  $('#edit-icon-file').addEventListener('change', async (e) => {
    const file = e.target.files[0];
    if (!file) return;
    try {
      const result = await processIconFile(file);
      if (result == null) { e.target.value = ''; return; }   // user cancelled cropper
      pendingIcon = result;
      updateIconPreview(pendingIcon);
      $('#icon-upload-btn').textContent = file.name;
    } catch (err) {
      console.error('Icon upload failed:', err);
    }
    e.target.value = '';
  });

  $('#clock-settings-form').addEventListener('submit', (e) => {
    e.preventDefault();
    saveClockSettings();
  });
  $('#clock-settings-close').addEventListener('click', hideClockSettings);
  $('#clock-list').addEventListener('click', (e) => {
    const addBtn = e.target.closest('[data-action="add-clock"]');
    if (addBtn) {
      if (tempClocks.length >= 2) return;
      const defaultTz = TIMEZONE_CITIES.find(entry => entry.tz === 'America/New_York') || TIMEZONE_CITIES[0];
      tempClocks.push({ id: generateId(), tz: defaultTz.tz, key: defaultTz.key });
      renderClockSettings();
      return;
    }
    const btn = e.target.closest('[data-action="remove-clock"]');
    if (!btn) return;
    const entry = btn.closest('.clock-entry');
    const idx = parseInt(entry?.dataset.clockIdx);
    if (isNaN(idx)) return;
    tempClocks.splice(idx, 1);
    if (tempClocks.length === 0) tempClocks = deepClone(DEFAULT_CLOCKS);
    renderClockSettings();
  });

  const sidebar = $('#left-sidebar');
  const sidebarHandle = $('#left-sidebar-handle');
  const gridColumnsRange = $('#grid-columns-range');
  if (sidebar && sidebarHandle) {
    const toggleSidebar = (forceOpen = null) => {
      const nextOpen = typeof forceOpen === 'boolean' ? forceOpen : !sidebar.classList.contains('is-open');
      sidebar.classList.toggle('is-open', nextOpen);
      sidebarHandle.setAttribute('aria-expanded', nextOpen ? 'true' : 'false');
    };

    sidebarHandle.addEventListener('click', (e) => {
      e.stopPropagation();
      toggleSidebar();
    });

    sidebarHandle.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        toggleSidebar();
      } else if (e.key === 'Escape') {
        toggleSidebar(false);
      }
    });
  }

  if (gridColumnsRange) {
    gridColumnsRange.addEventListener('input', (e) => {
      setMainGridColumns(e.target.value, false);
    });
    gridColumnsRange.addEventListener('change', (e) => {
      setMainGridColumns(e.target.value, true);
    });
    for (const type of ['pointerup', 'pointercancel', 'blur']) gridColumnsRange.addEventListener(type, endGridColumnsDrag);
  }

  // Centralized Escape handler. Walks dialogs top-down (highest z-index
  // first); the first open one is closed and we stop. Sidebar is the
  // lowest-priority fallback. The sync-conflict dialog and the
  // delete-account modal are handled by firebase.js's own Esc dispatcher
  // (conflict first, then delete-account), so we skip both here to avoid
  // double-firing.
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    if (isEscapeBlockedByModal()) return;

    // Folder rename input has its own Esc semantics (cancel rename, don't
    // close the folder). If it's focused, let its onkeydown handler take it.
    if (document.activeElement?.classList.contains('folder-name-input')) return;

    const isOpen = (id) => {
      const el = document.getElementById(id);
      return el && !el.classList.contains('hidden');
    };

    if (isOpen('delete-account-overlay')) return;            // firebase.js handles this one
    // The last overlay-mid in the page, so on top within its layer: Escape is its secondary button.
    if (isOpen('store-dialog-overlay')) { dismissStoreDialog(); return; }
    if (isOpen('store-quarantine-overlay')) { handleQuarantineChoice('not-now'); return; }
    if (isOpen('delete-overlay')) { hideDeleteConfirm(); return; }
    if (isOpen('login-consent-overlay')) { _hideLoginConsentOverlayIfPresent(); return; }
    if (isOpen('icon-crop-overlay')) { _iconCropCancel?.(); return; }
    if (isOpen('edit-overlay')) { hideEditModal(); return; }
    if (isOpen('clock-overlay')) { hideClockSettings(); return; }
    if (isOpen('login-overlay')) { _hideLoginOverlayIfPresent(); return; }
    if (isOpen('folder-overlay')) { closeFolderWithAnimation(); return; }

    const sidebar = $('#left-sidebar');
    const sidebarHandle = $('#left-sidebar-handle');
    if (sidebar?.classList.contains('is-open')) {
      sidebar.classList.remove('is-open');
      sidebarHandle?.setAttribute('aria-expanded', 'false');
    }
  });

  // Tiny shims so this file doesn't depend on firebase.js being loaded
  // (which it always is in production, but tests / partial builds may differ).
  function _hideLoginOverlayIfPresent() {
    document.getElementById('login-overlay')?.classList.add('hidden');
  }
  function _hideLoginConsentOverlayIfPresent() {
    document.getElementById('login-consent-overlay')?.classList.add('hidden');
  }

  document.addEventListener('error', (e) => {
    const img = e.target;
    if (!(img instanceof HTMLImageElement) || img.dataset.managedImg !== 'true') return;
    handleManagedImageError(img);
  }, true);

  window.addEventListener('resize', updateGridItemSizes);
}

// Persistent read-failed notice at the sync hint's position (the status hint
// row of `layout / sidebar`). Not a toast: a toast fades while the page stays empty and
// read-only (review m11).
// Only for a failed read of the data (read-failed) or a page that could not
// adopt it (page-failed); a pending initialization, lock-unavailable and
// unsupported-schema are not "could not read" (addendum A, third round I4).
function syncReadFailedNotice() {
  const { readOnlyReason } = LithiumStore.status();
  const failed = readOnlyReason === 'read-failed' || readOnlyReason === 'page-failed';
  $('#store-read-failed-hint')?.classList.toggle('hidden', !failed);
}

async function init() {
  try {
    await loadAll();
  } catch (err) {
    // The store never rejects, so this is the page failing to adopt the data.
    // Fail closed (review I1): the store goes page-failed, so nothing is
    // written, fbInit skips its pull and the notice below explains the empty
    // page. No default fallback (spec 9 stage 1).
    console.error('[Lithium] Failed to load data:', err);
    failPageClosed();
  }
  // From here on the page follows the store's events (D9).
  LithiumStore.subscribe(handleStoreEvent);
  try {
    await loadPrefs();
  } catch (err) {
    console.warn('[Lithium] Failed to load preferences:', err);
  }
  syncReadFailedNotice();
  // Preload favicon cache before first render so renderIcon can look it up synchronously.
  try {
    if (window.iconCache) await window.iconCache.loadCache();
  } catch {}
  applyWallpaper();
  applyWallpaperEffects();
  applyMainGridColumns();
  updateClock();
  $('#engine-name').textContent = getSelectedEngine().name;
  setupEventListeners();
  setupQuarantineUi();
  render();
  fbInit();
  scheduleIconCacheRefresh();
  // Kick off weather data fetch in background (fire-and-forget).
  // Results are cached in-memory by LithiumWeather; UI rendering layer
  // reads from cache when it needs them.
  if (getWeatherCitiesFromItems(items).length > 0) fetchWeatherForAllCities();
}

function scheduleIconCacheRefresh() {
  if (!window.iconCache) return;
  // Fire-and-forget; refreshes stale/missing entries then re-renders if anything changed.
  Promise.resolve().then(async () => {
    try {
      const updated = await window.iconCache.refreshAll(items, { staleOnly: true });
      if (updated > 0) render();
    } catch {}
  });
}

let _iconRefreshInFlight = false;
async function handleRefreshAllIcons() {
  if (_iconRefreshInFlight) return;
  if (!window.iconCache) {
    showToast(t('toast.iconCacheUnavailable'), 'error');
    return;
  }
  const btn = $('#refresh-icons-btn');
  const status = $('#icon-refresh-status');
  _iconRefreshInFlight = true;
  if (btn) btn.disabled = true;
  if (status) status.textContent = t('toast.iconRefreshing');
  try {
    const updated = await window.iconCache.refreshAll(items, {
      force: true,
      skipHostsWithCustomIcon: true,
    });
    render();
    if (status) status.textContent = '';
    showToast(updated > 0 ? t('toast.iconRefreshedCount', { count: updated }) : t('toast.iconAlreadyFresh'), 'default');
  } catch {
    if (status) status.textContent = '';
    showToast(t('toast.iconRefreshFailed'), 'error');
  } finally {
    _iconRefreshInFlight = false;
    if (btn) btn.disabled = false;
  }
}

// Re-render dynamic JS-built UI on language change. Static markup with
// `data-i18n*` attributes is handled by i18n.js's applyDom() automatically.
window.addEventListener('lithium:langchange', () => {
  // Clocks: city labels are read from t() inside updateClock().
  updateClock();

  // Sidebar wallpaper preview: aria-label + label text are localized.
  updateSidebarWallpaperPreview();

  // Context menu: items are built on-open and don't track language. Hiding
  // is cheaper and clearer than reconstructing the menu in place.
  hideContextMenu();

  // Engine dropdown (delete button title) — re-render only if currently visible.
  const engineDropdown = $('#engine-dropdown');
  if (engineDropdown && !engineDropdown.classList.contains('hidden')) {
    renderEngineDropdown();
  }

  // Engine name display (only re-render for built-in engines whose name is
  // not localized today, but call this to keep it consistent if we ever
  // localize default engine names).
  const engineNameEl = $('#engine-name');
  if (engineNameEl) engineNameEl.textContent = getSelectedEngine().name;

  // Clock settings dialog list (if open).
  const clockOverlay = $('#clock-overlay');
  if (clockOverlay && !clockOverlay.classList.contains('hidden')) {
    renderClockSettings();
  }

  // Edit dialog (if open): refresh title + icon-upload button label.
  const editOverlay = $('#edit-overlay');
  if (editOverlay && !editOverlay.classList.contains('hidden')) {
    const titleEl = $('#edit-title');
    if (titleEl) titleEl.textContent = editingItemId !== null ? t('dialog.edit.edit') : t('dialog.edit.add');
    const iconBtn = $('#icon-upload-btn');
    if (iconBtn) {
      iconBtn.textContent = pendingIcon ? t('dialog.edit.iconUploadDone') : t('dialog.edit.iconUpload');
    }
    // Refresh icon-preview placeholder if showing the "none" state.
    if (!pendingIcon) updateIconPreview('');
  }

  // Quarantine prompt (if open): the body text carries the localized count.
  const quarantineOverlay = $('#store-quarantine-overlay');
  if (quarantineOverlay && !quarantineOverlay.classList.contains('hidden')) {
    renderQuarantinePromptText(quarantinePromptRecord ?? getQuarantineStore()?.quarantine.get() ?? null);
  }

  // Store dialog (if open): its question in the new language.
  rerenderStoreDialog();

  // Toast: in-flight messages already committed are intentionally left as-is.
});

init();
