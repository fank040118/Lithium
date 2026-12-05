# Changelog

All notable changes to **Lithium (Custom Start Page)** will be documented here.

Format: [Keep a Changelog](https://keepachangelog.com/en/1.1.0/)
Versioning: [Semantic Versioning](https://semver.org/spec/v2.0.0.html)

---

## [Unreleased]

## [1.1.0] - 2026-12-05

### Added
- The conflict dialog can now be put off with "Decide later" (or Esc). It only closes the dialog: the conflict stays unresolved and automatic sync stays paused in every tab; click the "Sync conflict pending" notice at the bottom right or "Upload" in the sidebar to reopen it. When reopened, the local side shows your latest data
- Several tabs can now be used at once. Saves are coordinated through the extension's background script, so edits in different tabs no longer overwrite each other, and open tabs update live. An open edit dialog only saves the fields you changed; if the item was changed or removed in another tab you get a notice and the edit is not saved, and a folder deleted in another tab sends you back to the main page
- A sync conflict is now shared between tabs: only the tab where you made the edit opens the dialog, other tabs show a "Sync conflict pending" notice at the bottom right (next to the language button), and the notice and dialog close everywhere as soon as one tab decides
- Signing in or out in one tab now applies to all open tabs
- Signing in for the first time on a device, or switching to another account, when that account has nothing in the cloud yet: you are now asked "Import this device's shortcuts into this account?" and can choose "Import current shortcuts" or "Decide later" instead of the shortcuts being uploaded silently. Nothing syncs until you choose, and an "Import pending" notice at the bottom right reopens the question. If you switched accounts, the choices are "Bring current shortcuts" or "Start blank". Devices that still hold only the default shortcuts are not asked
- Data that could not be recognized (locally or in the cloud) is now backed up (there is currently no way to restore a backup from the interface, see Known limitations) instead of silently dropped, the page keeps showing what could be read, and cloud sync is paused until you choose "Continue syncing" or "Not now" in the "Some data was not recognized" dialog. Unrecognized cloud data is never overwritten without that choice
- If a save cannot be confirmed, a "Could not confirm the save" dialog offers "Save again" or "Ignore"; if the clocks were changed in another tab while you had the settings open, you are asked to "Overwrite" them or "Discard" your changes
- When local data cannot be read, the page now shows a lasting read-only notice; before, you got a single toast and later edits were silently dropped. The same applies when the extension's background is unavailable, or when the extension was updated or reloaded and an old page has to be reloaded before it can save
- Cloud data written by a newer version of Lithium is no longer read or overwritten: sync pauses and the sidebar asks you to update the extension; local data from a newer version likewise makes the page read-only
- The sidebar sync status shows "Nothing in the cloud yet" for an account without cloud data (instead of "Syncing…" forever), and "Waiting for another tab to finish syncing…" while another tab is syncing

### Fixed
- A long-open tab could silently overwrite newer cloud data written by another device; uploads now carry a Firestore precondition and fall back to conflict detection when the cloud has changed
- An upload could be sent while a pull was still in flight
- Choosing "Use local" and then hitting an upload error no longer resumes automatic uploads over the cloud copy
- Edits made while cloud data was being applied could be marked as synced and lost
- The main grid scrollbar was invisible on the dark background
- Menu dividers were invisible
- Search bar placeholder text looked the same as typed text
- Danger button text in the sidebar had too little contrast
- Some buttons fell back to the browser's default font
- The clock digits no longer shift in height when switching the interface language
- A visible, idle tab no longer stays on "sync failed" after a network error: automatic uploads are retried, first after 1 second and then at growing intervals up to every 30 seconds
- When the sign-in can no longer be refreshed (for example the account was deleted or its token was revoked), you are now signed out with a "Your session expired" message; previously automatic sync signed you out silently, and some of these cases left you signed in with sync failing

### Changed
- Cloud sync now only starts in tabs you can see, and automatic uploads and pulls are skipped in hidden tabs
- Local data, sign-in and sync state are now stored in new records that are shared safely between tabs; existing data is migrated automatically on first open
- Removed the faint top highlight on sidebar group cards
- All cloud operations now run through a single serial queue; cloud sync requests (Firestore reads and writes, token refresh) and account deletion time out after 20 seconds; sign-in, sign-up and email requests have no timeout
- Deleting the account is now queued on the same sync queue, and no uploads are started while the deletion runs
- When "Use local" fails, the conflict dialog stays open with an inline error so you can retry
- When the cloud data has been deleted or emptied, the conflict dialog now shows a matching explanation
- In the conflict dialog, "Use cloud" is greyed out and the cloud side shows as empty when the cloud has no data; "Use local" is greyed out when the local data is over the upload limit, with the reason shown as soon as the dialog opens
- The manual Upload button only reports "Uploaded" when the upload actually succeeded, says "Already up to date" when there was nothing to upload, and explains why otherwise
- A manual pull now explains why nothing was pulled (for example, the cloud has no data or local storage is unavailable)
- Refreshed the dark theme: sidebar groups, secondary buttons, inputs, the search bar border and card hover now use light overlays instead of black on black, so controls stand out from panels and dialogs
- Primary and danger buttons now darken on hover and press, keeping their text readable
- Keyboard focus on buttons and list items is shown with a blue ring; text inputs highlight their border with a glow instead
- Disabled controls look the same everywhere (half opacity, "not allowed" cursor)
- Dialog titles use a single size; the "drop here" hint is slightly smaller
- Text styles are now consistent: for example, the sidebar value chips use a medium font weight instead of semibold, and single-line labels and buttons no longer get extra line spacing
- The search bar has a fixed height of 56px, and the search input now fills the whole bar so clicking anywhere in it focuses it
- The engine dropdown and toast corners are now 12px
- Sidebar sliders show a halo around the thumb on hover and press
- The sync status chips in the sidebar are slightly taller (24px)
- The sign-in notice uses the same blur as menus
- Native dropdowns and scrollbars now follow the dark theme
- The "Delete account" button in the sidebar now matches the other sidebar danger button
- CSS transitions follow the system "reduce motion" setting

### Known limitations
- In rare cases (a brief stall in the extension's background causing one late write), a tab's save can overwrite an edit just made in another tab that has not been uploaded yet. The extension detects this and tells you to redo the change, but the overwritten edit cannot be recovered
- Backups of unrecognized data (local or cloud) and of the local data replaced when you choose "Start blank" are kept only in local storage, and there is currently no way to restore them from the interface. As a result, "Start blank" cannot be undone from the interface

### Notes
- Local data, sign-in and sync state moved from the old `startpage_*`, `_fb_*` and related keys to new `lithium_*` records; the migration runs automatically on the first open and most old keys are left in place for one release. Downgrading to 1.0.4 is possible, but changes made in this version are not visible in 1.0.4 and may show up as sync conflicts
- Uploads now include a `format_version` field in the cloud document. If you self-host the Firestore backend, publish rules that allow `format_version` (an integer of at least 1) before upgrading, otherwise every upload is rejected with 403 and sync shows as failed (no data is lost)
- The extension now ships a background script (service worker in Chrome, background script in Firefox) that coordinates tabs, and requires Chrome 102 or newer and Firefox 115 or newer

## [1.0.4] - 2026-10-18

### Added
- Sync conflict dialog: when this device has unsynced edits and the cloud data has also changed elsewhere, a window shows both copies side by side (last edit / last update time, shortcut and folder counts) and lets you choose "Use local" or "Use cloud"
- When the conflict is caused by signing in to a different account, the dialog warns about it and offers a "Sign out" exit in case you signed in to the wrong account
- The sidebar shows a "Conflict unresolved" status while a conflict is pending; automatic upload stays paused, and clicking "Upload" or "Pull" reopens the dialog
- If the upload fails after choosing "Use local", the dialog tells you so and suggests retrying from the sidebar
- Local data now records the time of your last edit (new local storage key `_fb_local_edit_ts`)

### Changed
- A sync conflict is no longer resolved silently: if you choose nothing, your local data is kept and syncing stays paused instead of being overwritten

## [1.0.3] - 2026-10-16

### Fixed
- Cross-account data leak: a queued upload or a pull after sign-in could write the previous account's local data into the newly signed-in account's cloud document
- A token refresh that landed after sign-out could revive the signed-out session and mis-record the account switch

### Changed
- Local edits are now tracked with a persisted revision counter (`_fb_edit_rev` / `_fb_synced_rev`) instead of comparing client and server timestamps; existing installations are migrated once automatically
- Signing in to a different account now treats that account's cloud snapshot as authoritative, and automatic uploads stay blocked until it has been pulled (or explicitly re-uploaded)
- Sign-out now resets the cloud sync state, and the device keeps a persisted sync baseline (`_fb_sync_baseline_uid`) to detect the next account switch

### Notes
- If you had unsynced edits before upgrading, click the manual "上传" (Upload) button once after signing in

## [1.0.2] - 2026-07-12

### Fixed
- Cloud sync race condition where an in-flight upload and a pull could interleave and clobber each other's data
- Startup data normalization/migration was incorrectly marked as a user edit, triggering spurious re-syncs
- Sync status display could get stuck on "syncing..." after a no-op sync on fresh page load

### Changed
- Sync now uses the server-provided `updateTime` instead of the client clock, and persists the cloud sync timestamp across service-worker restarts
- Hardened token refresh handling and disabled HTTP caching on sync requests to avoid stale reads
- Added localized sync status and error toast messages (`CloudSyncError`)

## [1.0.1] - 2026-06-26

### Added
- Lithium logo and shortened extension name across both Chrome and Firefox manifests
- Manual cropping step on custom icon upload (with switch to WebP encoding for smaller payloads)
- Inline folder rename directly from the folder header
- Weather data layer via Open-Meteo API (`weather.js`): current conditions, hourly/daily forecast, multi-city management

### Changed
- Aligned the engine-form-input control to the standard `.form-input` design tokens
- Unified `Escape` key to close all popups (folder, edit, clock, login, etc.)
- Set the Firefox add-on ID to `lithium-newtab@fank040118`
- Grid resize (via context menu) now animates displaced neighbours with the same FLIP transition used by drag-and-drop
- Corrected `2x4`/`4x2` size naming to consistently follow rows×cols convention

### Fixed
- Large-size folder with only one remaining icon after the normal slots now renders it full-size instead of as a mini thumbnail
- Letters with descenders (p, g, y, q) were clipped in grid item labels due to `line-height: 1`; increased to `1.2`
- Weather forecast cache is now persisted to `chrome.storage.local` so it survives service-worker restarts

### Security / Privacy
- `PRIVACY.md` now explicitly lists the favicon services (`google.com/s2/favicons`, `icon.horse`) that may receive shortcut hostnames when the browser-native favicon API isn't available

## [1.0.0] - 2026-05-17

Initial public release.

### Added

- Customizable new tab / homepage for Chrome (Manifest V3) and Firefox
- Multi-timezone clock display with custom labels
- Customizable search engines with quick switcher
- Draggable shortcut grid with folder support (FLIP animation)
- Custom wallpaper with adjustable blur overlay
- Optional cloud sync via Firebase Auth + Firestore
- Account registration with mandatory email verification flow
- Self-service account deletion (removes Firebase account + all cloud data)
- Per-user data isolation enforced by Firestore Security Rules
- Friendly Chinese error messages for auth failures

### Security

- Firebase Web API key is intentionally public (per Google's design); security is enforced server-side via:
  - Firestore Security Rules (uid isolation + email_verified check + 100KB per-document size limit)
  - Cloud Quotas (Identity Toolkit + Firestore rate limits)
  - Restricted API key (only Identity Toolkit, Token Service, Firestore)
  - Email Enumeration Protection enabled
- Email verification required before any cloud read/write
- Client-side guards in `syncToCloud` / `syncFromCloud` block sync attempts for unverified accounts (defense in depth on top of Firestore Rules)

[Unreleased]: https://github.com/fank040118/Lithium/compare/v1.1.0...HEAD
[1.1.0]: https://github.com/fank040118/Lithium/compare/v1.0.4...v1.1.0
[1.0.4]: https://github.com/fank040118/Lithium/compare/v1.0.3...v1.0.4
[1.0.3]: https://github.com/fank040118/Lithium/compare/v1.0.2...v1.0.3
[1.0.2]: https://github.com/fank040118/Lithium/compare/v1.0.1...v1.0.2
[1.0.1]: https://github.com/fank040118/Lithium/compare/v1.0.0...v1.0.1
[1.0.0]: https://github.com/fank040118/Lithium/releases/tag/v1.0.0
