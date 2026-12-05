import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FIREBASE_SRC = readFileSync(path.join(__dirname, '../../firebase.js'), 'utf8');
// Loaded first, as on the page (newtab.html); firebase.js delegates to it.
const NORMALIZE_SRC = readFileSync(path.join(__dirname, '../../store-normalize.js'), 'utf8');
// Also loaded before firebase.js on the page: the record helpers (descends) and the
// sync view mapping the globals store double reads and writes through (globalsStore.js).
const RECORDS_SRC = readFileSync(path.join(__dirname, '../../store-records.js'), 'utf8');
const MIGRATE_SRC = readFileSync(path.join(__dirname, '../../store-migrate.js'), 'utf8');

const EXPORTED_NAMES = [
  '_countSyncItems',
  '_rfc3339ToMs',
  '_isDirty',
  '_isDirtyAgainst',
  '_onStoreEvent',
  '_subscribeStore',
  '_parseUpdateTimeNs',
  '_updateTimeToMs',
  '_sameUpdateTime',
  '_knownBaseline',
  '_loadCloudBaseline',
  '_getCloudBaseline',
  '_getSyncDebugState',
  '_loadAuth',
  '_followAuth',
  '_checkStorageForWrite',
  '_clearAuth',
  'fbIsSignedIn',
  'fbIsEmailVerified',
  '_enqueueSync',
  '_resetSession',
  '_pullCore',
  '_pushCore',
  '_runPullTask',
  '_decideUploadStorage',
  '_readSyncStorage',
  '_buildSyncSnapshot',
  '_cloudSnapshotFromFields',
  '_canonicalJson',
  '_compareSnapshots',
  'syncToCloud',
  'syncFromCloud',
  '_pullAfterSignIn',
  '_adoptCloudVersion',
  '_needsSwitchPull',
  'scheduleSyncToCloud',
  'fbGetSyncConflict',
  'fbResolveSyncConflict',
  '_toFV',
  '_fromFV',
  '_payloadHashOf',
  '_appendInflight',
  '_getToken',
  '_parseEmailVerifiedFromToken',
  'fbGetEmail',
  'fbSignIn',
  'fbSignUp',
  'fbSendPasswordReset',
  'fbSendEmailVerification',
  '_fsGet',
  '_fsSet',
  '_docUrl',
  '_preconditionFromBaseline',
  '_preconditionQuery',
  '_buildUploadBody',
  '_isPayloadTooLarge',
  '_localPayloadTooLarge',
  '_isPreconditionError',
  '_timedFetch',
  '_parseFirestoreError',
  'fbRefreshEmailVerifiedStatus',
  'fbSignOut',
  'fbDeleteAccount',
  '_showLoginOverlay',
  '_hideLoginOverlay',
  '_hasLoginConsent',
  '_persistLoginConsent',
  '_showLoginConsentOverlay',
  '_hideLoginConsentOverlay',
  '_friendlyAuthError',
  '_updateVerifyEmailDisplay',
  '_updateSyncUI',
  '_bindSyncActionButtons',
  '_handleSyncBtn',
  '_syncErrorToastKey',
  '_manualUploadToast',
  '_conflictErrorKey',
  '_handleConflictChoice',
  '_showAuthMode',
  '_handleSyncLoginClick',
  '_handleLogin',
  '_handleSignUp',
  '_handleResendVerification',
  '_handleForgotPassword',
  '_handleCheckVerified',
  '_renderDeleteAccountConfirmBtn',
  '_closeDeleteAccountModal',
  '_showDeleteAccountConfirm',
  '_handleDeleteAccount',
  '_formatConflictTime',
  '_renderSyncConflictDialog',
  '_openSyncConflictDialog',
  '_closeSyncConflictDialog',
  '_setConflictError',
  '_bindSyncConflictButtons',
  '_refreshSyncConflictDialogOnLangChange',
  '_applyConflictControls',
  '_deferSyncConflictDialog',
  '_handleFirebaseDialogsEscape',
  // Follows a stored pending outside a task (the passive close of the pill / dialog tests).
  '_followStoredPending',
  'fbInit',
  // The filter that keeps only the pending / hold of the current (uid, sessionId), and its readers
  // (the mirror, and the check that another page's sync record may be adopted).
  '_ownPending',
  '_mirrorOwnPending',
  '_d5cHolds',
];

// firebase.js is a classic (non-module) script: its top-level `function`
// declarations attach to the global object, same as multiple <script> tags
// sharing one global lexical environment in a browser. Indirect eval runs
// in global scope for the same reason, so re-running it here re-defines
// every function fresh (own closure over reset module state) — giving each
// test full isolation without touching the production file.
export function loadFirebaseModule() {
  (0, eval)(NORMALIZE_SRC);
  (0, eval)(RECORDS_SRC);
  (0, eval)(MIGRATE_SRC);
  (0, eval)(FIREBASE_SRC);
  const mod = {};
  for (const name of EXPORTED_NAMES) {
    mod[name] = globalThis[name];
  }
  return mod;
}
