import { describe, it, expect } from 'vitest';
import { loadFirebaseModule } from './loadFirebaseModule.js';

describe('loadFirebaseModule', () => {
  it('exposes firebase.js top-level functions', () => {
    const fb = loadFirebaseModule();
    expect(typeof fb._rfc3339ToMs).toBe('function');
    expect(fb._rfc3339ToMs('1970-01-01T00:00:00.042Z')).toBe(42);
  });

  it('gives each call fresh module state', () => {
    const fb1 = loadFirebaseModule();
    expect(fb1.fbIsSignedIn()).toBe(false);
  });
});
