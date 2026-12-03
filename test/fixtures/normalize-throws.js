// Test fixture (review I1): loaded on the page right after store-normalize.js, so the store's
// post-read processing hits an unexpected throw.
globalThis.LithiumNormalize = Object.freeze({
  ...globalThis.LithiumNormalize,
  normalize() { throw new Error('normalize bug (test fixture)'); },
});
