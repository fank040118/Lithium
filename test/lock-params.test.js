import { describe, it, expect, beforeAll } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

let P;
let validate;

beforeAll(() => {
  delete globalThis.LITHIUM_LOCK_PARAMS;
  delete globalThis.validateLockParams;
  (0, eval)(readFileSync(path.join(ROOT, 'lock-params.js'), 'utf8'));
  P = globalThis.LITHIUM_LOCK_PARAMS;
  validate = globalThis.validateLockParams;
});

describe('lock params (spec 4.4 rule 8)', () => {
  it('current params satisfy every rule-8 constraint', () => {
    expect(validate(P)).toEqual([]);
    expect(P.H_MS).toBeLessThanOrEqual((P.L_MS - P.DELTA_MS) / 3);
    expect(P.H_MS).toBeLessThan(30000);
    expect(P.DELTA_MS).toBeGreaterThanOrEqual(2000);
    expect(P.WAIT_TIMEOUT_MS).toBeGreaterThan(P.L_MS + P.Q_MS + P.U_MS + P.W_MS);
  });

  it('carries the probe-confirmed values and the fixed constants', () => {
    expect(P).toMatchObject({
      H_MS: 5000, L_MS: 20000, DELTA_MS: 3000, Q_MS: 3000, U_MS: 20000, W_MS: 5000,
      M_MISSES: 3, WAIT_TIMEOUT_MS: 20000 + 3000 + 20000 + 5000 + 2000,
      WRITE_ESTIMATE_MS: 500, CHECK_WALL_CLOCK: true, COMMIT_REDO_MAX: 2,
      ANC_K: 16, ANC_MAX: 256, SESSION_FAIL_LIMIT: 3,
    });
    expect(P.RECONNECT_BACKOFF_MS).toEqual([1000, 2000, 5000, 10000, 30000]);
  });

  it('validateLockParams reports H too large for L and delta', () => {
    const bad = { ...P, H_MS: 6000 }; // > (20000 - 3000) / 3
    const problems = validate(bad);
    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatch(/H/);
  });

  it('validateLockParams reports H at the SW idle threshold, small delta and short wait timeout', () => {
    expect(validate({ ...P, L_MS: 200000, H_MS: 30000 }).some((s) => /30000/.test(s))).toBe(true);
    expect(validate({ ...P, DELTA_MS: 1999 }).some((s) => /DELTA/.test(s))).toBe(true);
    const sum = P.L_MS + P.Q_MS + P.U_MS + P.W_MS;
    expect(validate({ ...P, WAIT_TIMEOUT_MS: sum }).some((s) => /WAIT_TIMEOUT/.test(s))).toBe(true);
    expect(validate({ ...P, WAIT_TIMEOUT_MS: sum + 1 })).toEqual([]);
  });

  // Ruling R-FIN3 (final review lock m6): the H rule is NaN-safe like the other rules.
  it('validateLockParams reports the H rule for a missing or non-numeric H, L or delta', () => {
    const hRule = (p) => validate(p).some((s) => /must be <= \(L_MS - DELTA_MS\) \/ 3/.test(s));
    expect(hRule(P)).toBe(false);
    expect(hRule({ ...P, H_MS: NaN })).toBe(true);
    expect(hRule({ ...P, H_MS: undefined })).toBe(true);
    expect(hRule({ ...P, L_MS: undefined })).toBe(true);
    expect(hRule({ ...P, DELTA_MS: 'x' })).toBe(true);
  });

  it('params object is frozen', () => {
    expect(Object.isFrozen(P)).toBe(true);
    expect(Object.isFrozen(P.RECONNECT_BACKOFF_MS)).toBe(true);
    expect(() => { 'use strict'; P.H_MS = 1; }).toThrow();
  });
});
