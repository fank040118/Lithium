// Lithium data store: the event pipeline. Split out of store.js.
//
// One storage listener, local area only: the background's storage.session writes never reach
// subscribers. Per batch, in this order: lithium_auth (the session first, so a page follows it
// before it looks at the sync view), lithium_data (fork first, then the ordering step),
// lithium_quarantine, lithium_sync (ordered by (inc, seq) in store-sync.js), the wallpaper keys.
// A batch arriving while this page holds the data lock in a write frame waits for the frame's own
// events (they are dispatched once, after the lock is released): the frame brackets itself with
// hold() / release(). Also owns refresh() (the unlocked re-read that read-only recovery,
// visibility and the write verdict use).
//
// Classic script, mounted as globalThis.LithiumStoreEvents. Creates nothing by itself: store.js
// calls create(ctx) once with its shared context (see store.js "context"). Loads before store.js.
(function (root) {
  'use strict';

  // ctx: the store's shared context. Reads ctx.load (inFlight, reload, retryPendingInit) and ctx.sync
  // (onEvent, adoptRefreshed, currentGeneration) only at call time, so those parts may be attached
  // after this one is created.
  function create(ctx) {
    const {
      KEYS, state, PAGE_ID, PREF_KEYS, status, emitAll, getArea, listenLocalChanges, getLockClient,
      ownCids, forkedCids, adoptRecord, adoptQuarantineRead, parseQuarantine, recordProblem, generations,
      takeOwnQuarantineWrite, adoptCloudRelandMark,
    } = ctx;

    let listening = false;
    let framesHeld = 0;
    const heldBatches = [];
    let resyncAfterLoad = false;
    let authAfterLoad = false;

    function holdStorageEvents() {
      framesHeld += 1;
    }

    function releaseStorageEvents() {
      framesHeld -= 1;
      while (framesHeld === 0 && heldBatches.length > 0) handleChanges(heldBatches.shift());
    }

    // Registered by the first v2 load (production: once per page). Without a storage event API
    // (page opened outside the extension) nothing is heard and the page relies on refresh().
    function startListening() {
      if (listening) return;
      listening = true;
      listenLocalChanges(onStorageChanged);
      // 'lock-unavailable' is waited out: the client back at 'ready' starts a new load.
      getLockClient().onStateChange((next) => {
        if (next === 'ready' && state.readOnlyReason === 'lock-unavailable') ctx.load.reload();
      });
      // On becoming visible or leaving the bfcache, check the grants (the port may have died
      // meanwhile), then refresh.
      if (typeof document !== 'undefined') {
        document.addEventListener('visibilitychange', () => {
          if (document.visibilityState === 'visible') onShown();
        });
      }
      if (typeof globalThis.addEventListener === 'function') {
        globalThis.addEventListener('pageshow', (ev) => {
          if (ev && ev.persisted) onShown();
        });
      }
    }

    // checkAll() only refreshes the client's own view; no write is gated on it here (a write is
    // judged by guardedWrite alone). Then { type: 'shown' }, after the refresh's own events and in
    // `finally` (so even a failed refresh sends it): the grants were checked, and what the page held
    // back while hidden (queued sync tasks, a pending pull, an upload) must not wait for the next
    // time it is shown.
    function onShown() {
      getLockClient().checkAll();
      refresh()
        .catch((err) => console.error('[Lithium] Refresh on show failed:', err))
        .finally(() => emitAll([{ type: 'shown' }]));
    }

    function onStorageChanged(changes) {
      if (framesHeld > 0) heldBatches.push(changes);
      else handleChanges(changes);
    }

    function handleChanges(changes) {
      try {
        emitAll(eventsOf(changes));
      } catch (err) {
        console.error('[Lithium] Storage event handling failed:', err);
      }
    }

    function eventsOf(changes) {
      const events = [];
      // read-failed (never page-failed) recovers on any local event; the recovery load keeps the
      // read-only state until its result is in.
      if (state.readOnlyReason === 'read-failed') resync();
      if (KEYS.auth in changes) events.push(...authEvents(changes[KEYS.auth]));
      if (KEYS.data in changes) events.push(...dataEvents(changes[KEYS.data]));
      if (KEYS.quarantine in changes) events.push(...quarantineEvents(changes[KEYS.quarantine]));
      if (KEYS.sync in changes) events.push(...syncEvents(changes[KEYS.sync]));
      if (PREF_KEYS.some((key) => key in changes)) events.push({ type: 'prefs' });
      return events;
    }

    // The store only follows events while writable and settled (initial load done, no pending
    // initialization); a load in flight is followed by one refresh instead.
    function following() {
      if (ctx.load.inFlight()) {
        // A read-failed page's resync() already arranged the next load.
        if (state.readOnlyReason !== 'read-failed') resyncAfterLoad = true;
        return false;
      }
      return status().canWrite && state.pendingInit === null;
    }

    // lithium_sync events (store-sync.js onEvent). While an initialization is pending,
    // another page's sync write may be its completion (a level-3 completion writes only lithium_sync
    // and lithium_migration), the moment the pending initialization may succeed (handled like a
    // data event).
    function syncEvents(change) {
      const events = ctx.sync.onEvent(change);
      if (state.pendingInit !== null && events.some((e) => e.source === 'other-page')) {
        ctx.load.retryPendingInit().catch((err) => console.error('[Lithium] Pending initialization retry failed:', err));
      }
      return events;
    }

    // The fork is reported first, then the action is taken: a record the ordering step drops (for
    // example an older one, already known) can still be a fork, so never return on 'drop' before it.
    function dataEvents({ oldValue, newValue }) {
      const c = LithiumRecords.classifyDataEvent(oldValue, newValue, {
        cache: state.record, knownCids: new Set(state.record ? state.record.anc : []), ownCids,
      });
      const events = [];
      if (c.fork) events.push(forkEvent(oldValue, newValue));
      if (c.drop || c.source === 'self') return events; // own writes are reported by their entry
      if (state.pendingInit !== null) {
        // Another page's write is the moment the pending initialization may succeed.
        ctx.load.retryPendingInit().catch((err) => console.error('[Lithium] Pending initialization retry failed:', err));
        return events;
      }
      if (!following()) return events;
      if (c.action === 'accept' && recordProblem(newValue) === null) {
        adoptRecord(newValue);
        events.push({ type: 'data', source: 'other-page', cid: newValue.cid });
      } else if (c.action !== 'drop') {
        // 'refresh', or an 'accept' of a record this code cannot use (schema > SCHEMA): the refresh
        // applies the same check as every read.
        refresh().catch((err) => console.error('[Lithium] Refresh after a storage event failed:', err));
      }
      return events;
    }

    // Auth changes are followed whatever the data's read-only state (events are only hints; the
    // re-read value is what counts). Ordered by inc / seq (LithiumRecords.classifyAuthEvent): a
    // later seq of the cached inc is taken in, anything else re-reads the key. Own writes are
    // reported by updateAuth. While an initialization is pending, another page's auth write may
    // mean it can complete now (handled like a data event); during a load, the key is re-read once
    // the load is done.
    function authEvents({ oldValue, newValue }) {
      const auth = ctx.auth;
      const c = LithiumRecords.classifyAuthEvent(oldValue, newValue, { cache: auth.cachedRecord(), ownKeys: auth.ownKeys });
      if (c.drop || c.source === 'self') return [];
      if (state.pendingInit !== null) {
        ctx.load.retryPendingInit().catch((err) => console.error('[Lithium] Pending initialization retry failed:', err));
        return [];
      }
      if (ctx.load.inFlight()) {
        authAfterLoad = true;
        return [];
      }
      if (c.action === 'accept') return auth.adopt(newValue, 'other-page');
      refreshAuthQuietly();
      return [];
    }

    function refreshAuthQuietly() {
      ctx.auth.refreshAuth()
        .then(emitAll)
        .catch((err) => console.warn('[Lithium] Auth re-read failed, keeping the cached auth:', err));
    }

    // The overwritten value had a cid and the new write did not chain on it: a fork. A late write
    // may have overwritten another page's edit; this is detected (reported as a fork event, logged,
    // and the next sync compares first), not undone. An own overwritten cid is remembered for the
    // verdict of a write whose grant was lost.
    function forkEvent(oldValue, newValue) {
      const mine = oldValue.writer === PAGE_ID;
      if (mine || ownCids.has(oldValue.cid)) forkedCids.add(oldValue.cid);
      console.warn('[Lithium] Data fork: write', newValue.cid, 'overwrote', oldValue.cid, 'by', oldValue.writer, mine ? '(this page)' : '');
      return { type: 'fork', cid: newValue.cid, overwrittenCid: oldValue.cid, overwrittenWriter: oldValue.writer, mine };
    }

    // Another page's quarantine record is taken in before the event; a read-only page takes
    // nothing (its recovery load reads the record), nor does a pending one (its initialization
    // reads it under the lock).
    function quarantineEvents({ newValue }) {
      if (!following()) return [];
      // This page's own re-land mark (registered as its own sync writes are): taken in, no event.
      if (takeOwnQuarantineWrite(newValue)) {
        adoptCloudRelandMark(newValue);
        return [];
      }
      return adoptQuarantineRead(parseQuarantine(newValue));
    }

    // After a load: follow what happened while it ran (a read-failed result recovers again).
    function afterLoad() {
      if (authAfterLoad) {
        authAfterLoad = false;
        refreshAuthQuietly();
      }
      if (!resyncAfterLoad) return;
      resyncAfterLoad = false;
      resync();
    }

    function resync() {
      if (ctx.load.inFlight()) {
        resyncAfterLoad = true;
        return;
      }
      refresh().catch((err) => console.error('[Lithium] Store resync failed:', err));
    }

    // Re-reads lithium_data, lithium_quarantine and the sync view in one get without
    // the lock and adopts them (the result is accepted as read) while the store is writable and
    // initialized; a changed sync view is reported as { type: 'sync', source: 'refresh' }. Resolves
    // { record (null when not a usable record), events }. refresh() and the write verdict build on
    // this. A value adopted meanwhile (an own write, an event) is newer than this read and is kept.
    async function refreshRecords() {
      const gen = generations();
      const syncGen = ctx.sync.currentGeneration();
      const read = (await getArea().get([KEYS.data, KEYS.quarantine, ...LithiumMigrate.SYNC_VIEW_KEYS])) || {};
      const raw = read[KEYS.data];
      const record = recordProblem(raw) === null ? raw : null;
      const events = [];
      if (status().canWrite && state.pendingInit === null) {
        if (record && gen.record === generations().record && (!state.record || state.record.cid !== record.cid)) {
          if (adoptRecord(record)) events.push({ type: 'data', source: 'refresh' });
        }
        if (gen.quarantine === generations().quarantine) {
          events.push(...adoptQuarantineRead(parseQuarantine(read[KEYS.quarantine])));
        }
        events.push(...ctx.sync.adoptRefreshed(read, syncGen));
      }
      return { record, events };
    }

    // Re-reads lithium_data, lithium_quarantine and lithium_sync and accepts the result as read; a
    // data / sync event with source 'refresh' when the fields / sync view on display changed.
    // read-failed: a new load instead (recovery); page-failed, unsupported-schema, lock-unavailable
    // and a pending initialization: nothing. Before that gate, lithium_auth is re-read whatever the
    // data's state (but not while an initialization is pending). Never rejects.
    async function refresh() {
      const inFlight = ctx.load.inFlight();
      if (inFlight) await inFlight;
      if (state.readOnlyReason === 'read-failed') {
        await ctx.load.reload();
        return;
      }
      try {
        emitAll(await ctx.auth.refreshAuth());
      } catch (err) {
        console.warn('[Lithium] Auth re-read failed, keeping the cached auth:', err);
      }
      if (!status().canWrite || state.pendingInit !== null) return;
      try {
        emitAll((await refreshRecords()).events);
      } catch (err) {
        console.warn('[Lithium] Refresh failed, keeping the current snapshot:', err);
      }
    }

    return Object.freeze({
      startListening, afterLoad, hold: holdStorageEvents, release: releaseStorageEvents,
      refresh, refreshRecords,
    });
  }

  root.LithiumStoreEvents = Object.freeze({ create });
})(globalThis);
