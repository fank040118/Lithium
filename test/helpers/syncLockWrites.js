// Stage 3b A2-4: the store's sync view writers (replace, updateSync, resetToDefaults) require the
// calling sync task's sync lock grant. Tests that call them directly, as the task they stand in for
// would, go through `granted(store)`: a call without a syncGrant runs under store.withSyncLock and
// passes its grant (a call that names one, null included, is passed through unchanged).
export function granted(store) {
  const wrap = (name, optionsAt) => async (...args) => {
    const options = args[optionsAt] || {};
    if (Object.prototype.hasOwnProperty.call(options, 'syncGrant')) return store[name](...args);
    const r = await store.withSyncLock((syncGrant) => {
      const withGrant = [...args];
      withGrant[optionsAt] = { ...options, syncGrant };
      return store[name](...withGrant);
    });
    if (r.status !== 'ok') throw new Error(`granted(store).${name}: sync lock ${r.status}`);
    return r.value;
  };
  return { replace: wrap('replace', 1), updateSync: wrap('updateSync', 1), resetToDefaults: wrap('resetToDefaults', 0) };
}

