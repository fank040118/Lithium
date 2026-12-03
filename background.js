// Lithium background: service worker (Chrome) / event page (Firefox) hosting the lock broker.
// This file is a shell for now; the broker (onConnect, grants, leases) is built on top of it.
// Firefox loads lock-params.js through the manifest; the Chrome service worker imports it here.
if (typeof importScripts === 'function' && typeof LITHIUM_LOCK_PARAMS === 'undefined') importScripts('lock-params.js');

const LithiumLockBroker = (() => {
  'use strict';
  return {};
})();

globalThis.LithiumLockBroker = LithiumLockBroker;
