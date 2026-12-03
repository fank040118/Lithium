// Canonical (already normalized) item shapes for sync fixtures. Since stage 1 Task 5
// firebase.js compares and lands cloud data through LithiumNormalize (spec §4.6, D12)
// instead of an identity fallback when app.js is not loaded, so a sparse `{ id }` fixture
// would be reshaped on landing and re-uploaded. These shapes normalize to themselves.
export const canonLink = (id, over = {}) => ({ id, type: 'link', name: '', size: '1x1', ...over });
