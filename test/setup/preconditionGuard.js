import { afterEach } from 'vitest';
import { assertNoPreconditionViolations } from '../helpers/setupSignedInFirebase.js';

// Global guard: fails the test that sent a PATCH without a precondition.
afterEach(() => {
  assertNoPreconditionViolations();
});
