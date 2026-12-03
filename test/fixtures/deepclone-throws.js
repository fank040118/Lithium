// Test fixture (review I1): loaded on the page right after app.js. init() is still awaiting the
// store load, so loadAll's mapping of the snapshot onto the globals throws.
globalThis.deepClone = () => { throw new Error('deepClone bug (test fixture)'); };
