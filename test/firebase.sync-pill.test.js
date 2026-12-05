// The pending pill at the bottom right, left of the language toggle, and the conflict dialog's
// focus return rule: handled once, when the dialog goes from visible to hidden. If the focus was in
// the dialog at that moment (or was recorded there earlier) or has been lost, it goes back to the
// element the dialog was opened from; a focus the user already moved elsewhere is left alone; an
// unusable target, or a focus() that does not take, falls back to the sidebar handle.
// The page mirror is installAppDomFixture (newtab.html's body); fbGetSyncConflict is a mutable
// stub, so clearing `current` and following a stored `pending: null` (_followStoredPending) runs
// the passive close (_updateSyncUI closes the dialog and hides the pill).
import { describe, it, expect, vi, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { loadFirebaseModule } from './helpers/loadFirebaseModule.js';
import { installUiMocks } from './helpers/uiMocks.js';
import { installGlobalsStore } from './helpers/globalsStore.js';
import { installAppDomFixture } from './helpers/appDomFixture.js';

const INFO = {
  id: 'pending-1',
  kind: 'conflict',
  isAccountSwitch: false,
  localShortcutCount: 2,
  localFolderCount: 0,
  cloudShortcutCount: 1,
  cloudFolderCount: 0,
  localEditTime: new Date(2026, 0, 5, 9, 7).getTime(),
  cloudUpdateTime: new Date(2026, 9, 18, 21, 30).getTime(),
  trigger: 'sign-in',
};

const $ = (id) => document.getElementById(id);
const pill = () => $('sync-pending-pill');
const label = () => $('sync-pending-pill-label');
const handle = () => $('left-sidebar-handle');
const pillShown = () => !pill().classList.contains('hidden');
const dialogOpen = () => !$('sync-conflict-overlay').classList.contains('hidden');

function setup({ conflict = { ...INFO }, verified = true, signedIn = true } = {}) {
  installUiMocks();
  const fb = loadFirebaseModule();
  installAppDomFixture();
  // The free variables the dialog's local recount and _buildSyncSnapshot read (app.js owns them).
  globalThis.items = [{ id: 's1', type: 'link' }, { id: 's2', type: 'link' }];
  globalThis.customEngines = [];
  globalThis.selectedEngineId = 'google';
  globalThis.clocks = [];
  globalThis.mainGridColumns = 4;
  installGlobalsStore();
  globalThis.fbGetEmail = vi.fn(() => 'user@example.com');
  globalThis.fbIsSignedIn = vi.fn(() => signedIn);
  globalThis.fbIsEmailVerified = vi.fn(() => verified);
  const state = { current: conflict };
  globalThis.fbGetSyncConflict = vi.fn(() => state.current);
  globalThis.onSyncConflict = fb._openSyncConflictDialog;
  fb._bindSyncActionButtons();
  fb._bindSyncConflictButtons();
  document.addEventListener('keydown', fb._handleFirebaseDialogsEscape);
  const probe = document.createElement('button');
  probe.type = 'button';
  probe.id = 'probe';
  document.body.appendChild(probe);
  fb._updateSyncUI();
  // Another page resolved it: the stored pending is gone and this page follows it (the session and
  // epoch are the fresh module's: no session change happened, so the epoch is still 0).
  const passiveClear = () => {
    state.current = null;
    fb._followStoredPending({ pending: null }, null, 0);
  };
  return { fb, state, probe, passiveClear, cleanup: () => document.removeEventListener('keydown', fb._handleFirebaseDialogsEscape) };
}

// A real browser drops the focus of a button that turns disabled; jsdom keeps it, and blur() on a
// disabled button is a no-op there, so the button is re-enabled for the blur.
function dropDisabledFocus() {
  const b = document.activeElement;
  const was = b.disabled;
  b.disabled = false;
  b.blur();
  b.disabled = was;
}

let current;
afterEach(() => {
  current?.cleanup();
  current = null;
  for (const k of ['onSyncConflict', 'fbGetEmail', 'fbGetSyncConflict', 'fbResolveSyncConflict', 'fbIsSignedIn',
    'fbIsEmailVerified', 'fbSignOut', 'items', 'customEngines', 'selectedEngineId', 'clocks', 'mainGridColumns',
    'LithiumStore']) {
    delete globalThis[k];
  }
  document.body.innerHTML = '';
  vi.restoreAllMocks();
});

const start = (opts) => {
  current = setup(opts);
  return current;
};

describe('the pending pill', () => {
  it.each([
    ['a conflict', { kind: 'conflict', isAccountSwitch: false }, 'sidebar.sync.pill.conflict', 'sidebar.sync.status.conflict'],
    ['an import ask', { kind: 'import', isAccountSwitch: false }, 'sidebar.sync.pill.import', 'sidebar.sync.status.importPending'],
    ['an account switch\'s import ask', { kind: 'import', isAccountSwitch: true }, 'sidebar.sync.pill.import', 'sidebar.sync.status.importPending'],
  ])('the pill shows the kind\'s label and hides with the pending: %s', (_n, conflict, key, status) => {
    const { passiveClear } = start({ conflict: { ...INFO, ...conflict } });

    expect(pillShown()).toBe(true);
    expect(label().dataset.i18n).toBe(key);
    expect(label().textContent).toBe(key); // t() is the identity mock
    // The visible text is the accessible name: no aria-label.
    expect(pill().hasAttribute('aria-label')).toBe(false);
    expect(pill().getAttribute('aria-haspopup')).toBe('dialog');
    expect(pill().querySelector('.sync-pending-pill-icon')).not.toBeNull();
    // The pill borrows the conflict styling for the sidebar status.
    expect($('sync-status-text').classList.contains('is-conflict')).toBe(true);
    expect($('sync-status-text').textContent).toBe(status);

    passiveClear();
    expect(pillShown()).toBe(false);
  });

  it.each([
    ['no pending', { conflict: null }],
    ['an unverified email', { verified: false }],
    ['signed out', { signedIn: false }],
  ])('the pill stays hidden with %s', (_n, opts) => {
    start(opts);
    expect(pillShown()).toBe(false);
  });

  it('the pill opens the pending\'s dialog directly', () => {
    const { fb } = start();
    expect(dialogOpen()).toBe(false);

    pill().click();

    expect(dialogOpen()).toBe(true);
    expect(fb._getSyncDebugState().syncBusy).toBe(false);
  });

  // app.js (the real outside-click handler) is not loaded here: the click must simply not reach
  // `document`. The real sidebar behaviour is covered by multipage.pending.test.js.
  it('a pill click does not bubble to the document', () => {
    start();
    const outside = vi.fn();
    document.addEventListener('click', outside);

    pill().click();

    document.removeEventListener('click', outside);
    expect(outside).not.toHaveBeenCalled();
  });

  it('the pill label follows a language change', () => {
    start();
    for (const f of ['i18n.js', 'i18n.zh.js', 'i18n.en.js']) {
      new Function(readFileSync(`${process.cwd()}/${f}`, 'utf8'))();
    }
    window.I18N.setLang('en');
    expect(label().textContent).toBe('Sync conflict pending');
    window.I18N.setLang('zh-CN');
    expect(label().textContent).toBe('同步冲突待处理');
  });

  it('the pill and the language toggle share one corner holder', () => {
    const check = (doc) => {
      const holder = doc.getElementById('corner-pills');
      expect(holder).not.toBeNull();
      expect(holder.parentElement).toBe(doc.body);
      expect(doc.getElementById('sync-pending-pill').parentElement).toBe(holder);
      expect(doc.getElementById('lang-toggle').parentElement).toBe(holder);
      expect([...holder.children].map((el) => el.id)).toEqual(['sync-pending-pill', 'lang-toggle']);
      const p = doc.getElementById('sync-pending-pill');
      expect(p.tagName).toBe('BUTTON');
      expect(p.getAttribute('type')).toBe('button');
      expect(p.classList.contains('sync-pending-pill')).toBe(true);
      expect(p.classList.contains('hidden')).toBe(true);
      expect(p.getAttribute('aria-haspopup')).toBe('dialog');
      expect(p.querySelector('svg.sync-pending-pill-icon').getAttribute('aria-hidden')).toBe('true');
      const l = doc.getElementById('sync-pending-pill-label');
      expect(l.parentElement).toBe(p);
      expect(l.dataset.i18n).toBe('sidebar.sync.pill.conflict');
      return holder.outerHTML.replace(/\s+/g, ' ');
    };
    const html = readFileSync(`${process.cwd()}/newtab.html`, 'utf8');
    const page = check(new DOMParser().parseFromString(html, 'text/html'));
    installAppDomFixture();
    expect(check(document)).toBe(page);
  });
});

describe('focus return after the dialog closes', () => {
  it('keyboard: the pill opens the dialog and gets the focus back on defer', () => {
    start();
    pill().focus();
    pill().click();
    expect(dialogOpen()).toBe(true);
    expect(document.activeElement).toBe($('sync-conflict-use-local'));

    $('sync-conflict-defer').click();

    expect(dialogOpen()).toBe(false);
    expect(document.activeElement).toBe(pill());
  });

  it('Escape after the focus fell to the body still returns it', () => {
    start();
    pill().focus();
    pill().click();
    document.activeElement.blur();
    expect(document.activeElement).toBe(document.body);

    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));

    expect(dialogOpen()).toBe(false);
    expect(document.activeElement).toBe(pill());
  });

  it('a choice that closes the dialog hands focus back, else to the sidebar handle', async () => {
    const { state } = start();
    pill().focus();
    pill().click();
    globalThis.fbResolveSyncConflict = vi.fn(async () => {
      dropDisabledFocus();
      state.current = null;
      return { ok: true };
    });

    $('sync-conflict-use-local').click();
    await vi.waitFor(() => expect(dialogOpen()).toBe(false));
    await Promise.resolve();

    // Back to the pill, which hid with the pending: on to the handle.
    expect(pillShown()).toBe(false);
    expect(document.activeElement).toBe(handle());
  });

  it('a choice that closes the dialog hands focus back to the element it was opened from', async () => {
    const { state, probe } = start();
    probe.focus();
    globalThis.onSyncConflict({ ...INFO });
    expect(document.activeElement).toBe($('sync-conflict-use-local'));
    globalThis.fbResolveSyncConflict = vi.fn(async () => {
      dropDisabledFocus();
      expect(document.activeElement).toBe(document.body);
      state.current = null;
      return { ok: true };
    });

    $('sync-conflict-use-local').click();
    await vi.waitFor(() => expect(dialogOpen()).toBe(false));

    expect(document.activeElement).toBe(probe);
  });

  it('the flag decides when the page moved focus out during the choice', async () => {
    const { state, probe } = start();
    probe.focus();
    globalThis.onSyncConflict({ ...INFO });
    globalThis.fbResolveSyncConflict = vi.fn(async () => {
      dropDisabledFocus();
      $('lang-toggle').focus();
      state.current = null;
      return { ok: true };
    });

    $('sync-conflict-use-local').click();
    await vi.waitFor(() => expect(dialogOpen()).toBe(false));

    expect(document.activeElement).toBe(probe);
  });

  it('the dialog\'s sign-out hands focus back', async () => {
    const { fb, state } = start();
    pill().focus();
    pill().click();
    $('sync-conflict-signout').focus();
    globalThis.fbSignOut = vi.fn(async () => {
      dropDisabledFocus();
      state.current = null;
      globalThis.fbIsSignedIn = vi.fn(() => false);
      fb._updateSyncUI();
    });

    $('sync-conflict-signout').click();
    await vi.waitFor(() => expect(globalThis.fbSignOut).toHaveBeenCalled());
    await vi.waitFor(() => expect(dialogOpen()).toBe(false));

    expect(document.activeElement).toBe(handle());
  });

  it('a return target whose focus() does nothing falls back to the sidebar handle', () => {
    const { probe } = start();
    probe.focus();
    globalThis.onSyncConflict({ ...INFO });
    vi.spyOn(probe, 'focus').mockImplementation(() => {});

    $('sync-conflict-defer').click();

    expect(dialogOpen()).toBe(false);
    expect(document.activeElement).toBe(handle());
  });

  it('closing a dialog that is already hidden leaves the focus alone', async () => {
    const { fb, state, probe } = start();
    expect(dialogOpen()).toBe(false);
    fb._closeSyncConflictDialog();
    expect(document.activeElement).toBe(document.body);
    probe.focus();
    fb._closeSyncConflictDialog();
    expect(document.activeElement).toBe(probe);

    // A choice that succeeds closes it twice (_updateSyncUI from the resolve, then the handler):
    // only the first close moves the focus.
    pill().focus();
    pill().click();
    const toHandle = vi.spyOn(handle(), 'focus');
    globalThis.fbResolveSyncConflict = vi.fn(async () => {
      dropDisabledFocus();
      state.current = null;
      fb._updateSyncUI();
      return { ok: true };
    });

    $('sync-conflict-use-local').click();
    await vi.waitFor(() => expect(globalThis.fbResolveSyncConflict).toHaveBeenCalled());
    await vi.waitFor(() => expect($('sync-conflict-use-local').disabled).toBe(false));

    expect(dialogOpen()).toBe(false);
    expect(document.activeElement).toBe(handle());
    expect(toHandle).toHaveBeenCalledTimes(1);
  });

  it('a flag left by a failed choice is cleared when the dialog opens again', async () => {
    const { probe, passiveClear } = start();
    probe.focus();
    globalThis.onSyncConflict({ ...INFO });
    globalThis.fbResolveSyncConflict = vi.fn(async () => ({ ok: false, code: 'sync-busy' }));
    $('sync-conflict-use-local').click();
    await vi.waitFor(() => expect($('sync-conflict-use-local').disabled).toBe(false));
    expect(dialogOpen()).toBe(true);

    $('sync-conflict-defer').click();
    probe.focus();
    globalThis.onSyncConflict({ ...INFO });
    probe.focus();
    passiveClear();

    expect(dialogOpen()).toBe(false);
    expect(document.activeElement).toBe(probe);
  });

  it('a failed choice that keeps the dialog open does not leave a flag that steals focus later', async () => {
    const { probe, passiveClear } = start();
    probe.focus();
    globalThis.onSyncConflict({ ...INFO });
    globalThis.fbResolveSyncConflict = vi.fn(async () => {
      dropDisabledFocus();
      return { ok: false, code: 'sync-busy' };
    });
    $('sync-conflict-use-local').click();
    await vi.waitFor(() => expect($('sync-conflict-use-local').disabled).toBe(false));
    expect(dialogOpen()).toBe(true);

    // The user moves on to another element; then another page resolves and the dialog closes.
    $('lang-toggle').focus();
    passiveClear();

    expect(dialogOpen()).toBe(false);
    expect(document.activeElement).toBe($('lang-toggle'));
  });

  it('a failed sign-out from the dialog does not leave a flag that steals focus later', async () => {
    const { probe, passiveClear } = start();
    probe.focus();
    globalThis.onSyncConflict({ ...INFO });
    globalThis.fbSignOut = vi.fn(async () => {
      dropDisabledFocus();
      throw new Error('sign-out failed');
    });
    $('sync-conflict-signout').click();
    await vi.waitFor(() => expect(globalThis.fbSignOut).toHaveBeenCalled());
    await vi.waitFor(() => expect($('sync-conflict-signout').disabled).toBe(false));
    expect(dialogOpen()).toBe(true);

    $('lang-toggle').focus();
    passiveClear();

    expect(dialogOpen()).toBe(false);
    expect(document.activeElement).toBe($('lang-toggle'));
  });

  it('a passive close does not steal focus from another element', () => {
    const { probe, passiveClear } = start();
    pill().focus();
    pill().click();
    probe.focus();

    passiveClear();

    expect(dialogOpen()).toBe(false);
    expect(document.activeElement).toBe(probe);
  });

  it('a passive close with the focus inside the dialog returns it', () => {
    const { passiveClear } = start();
    pill().focus();
    pill().click();
    expect(document.activeElement).toBe($('sync-conflict-use-local'));

    passiveClear();

    // Back to the pill, then (it hid) on to the handle.
    expect(dialogOpen()).toBe(false);
    expect(document.activeElement).toBe(handle());
  });

  it('a focused pill that hides hands focus to the sidebar handle', () => {
    const { passiveClear } = start();
    pill().focus();
    passiveClear();
    expect(pillShown()).toBe(false);
    expect(document.activeElement).toBe(handle());
  });

  it('a pill that hides while the focus is elsewhere leaves it there', () => {
    const { probe, passiveClear } = start();
    probe.focus();
    passiveClear();
    expect(pillShown()).toBe(false);
    expect(document.activeElement).toBe(probe);
  });

  it('a re-notification while the dialog is open keeps the focus', () => {
    const { fb } = start();
    pill().focus();
    pill().click();
    $('sync-conflict-defer').focus();

    fb._openSyncConflictDialog({ ...INFO, localShortcutCount: 9 });

    expect(dialogOpen()).toBe(true);
    expect(document.activeElement).toBe($('sync-conflict-defer'));
  });

  it('a pending of a new id re-renders the open dialog and keeps the focus', () => {
    const { fb, probe } = start();
    pill().focus();
    pill().click();
    probe.focus();
    expect($('sync-conflict-use-cloud').classList.contains('hidden')).toBe(false);

    // What _followStoredPending does for a new id while the dialog is open (another variant here,
    // so the re-render shows).
    fb._openSyncConflictDialog({ ...INFO, id: 'pending-2', kind: 'import' });

    expect(dialogOpen()).toBe(true);
    expect($('sync-conflict-use-cloud').classList.contains('hidden')).toBe(true);
    expect(document.activeElement).toBe(probe);
  });
});
