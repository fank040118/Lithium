// Lock-proxy parameters (spec 4.4 rule 8), shared by background.js and the page-side lock client.
// Values confirmed by the stage-0 probe (spec section 16), results in
// ~/projectNotes/lithium/docs/2026-12-02-stage0-probe/results/ (chrome, firefox; exported 2026-12-02).
// H 5s, L 20s, delta 3s, Q 3s, U 20s (= L), W 5s, M 3. To change any value, re-run the probe first.
(function (root) {
  'use strict';

  const H_MS = 5000;      // heartbeat interval
  const L_MS = 20000;     // lease length
  const DELTA_MS = 3000;  // page-side margin
  const Q_MS = 3000;      // quiet period before re-granting
  const U_MS = 20000;     // max wait for `settled` after an `unsettled` report
  const W_MS = 5000;      // welcome timeout (service worker cold start)

  const params = Object.freeze({
    H_MS,
    L_MS,
    DELTA_MS,
    Q_MS,
    U_MS,
    W_MS,
    M_MISSES: 3,                                  // consecutive missing acks before the page gives up the lease
    WAIT_TIMEOUT_MS: L_MS + Q_MS + U_MS + W_MS + 2000,
    WRITE_ESTIMATE_MS: 500,                       // rule 3 "expected write time"
    CHECK_WALL_CLOCK: true,                       // n2: page lease check also compares wall clock
    COMMIT_REDO_MAX: 2,
    ANC_K: 16,                                    // ancestor window length
    ANC_MAX: 256,
    SESSION_FAIL_LIMIT: 3,
    RECONNECT_BACKOFF_MS: Object.freeze([1000, 2000, 5000, 10000, 30000]),
  });

  // Returns the violations of spec 4.4 rule 8 as strings; an empty array means the params are valid.
  function validateLockParams(p) {
    const problems = [];
    if (!(p.H_MS <= (p.L_MS - p.DELTA_MS) / 3)) {
      problems.push(`H_MS (${p.H_MS}) must be <= (L_MS - DELTA_MS) / 3 (${(p.L_MS - p.DELTA_MS) / 3})`);
    }
    if (!(p.H_MS < 30000)) {
      problems.push(`H_MS (${p.H_MS}) must be < 30000 (service worker idle termination)`);
    }
    if (!(p.DELTA_MS >= 2000)) {
      problems.push(`DELTA_MS (${p.DELTA_MS}) must be >= 2000`);
    }
    const floor = p.L_MS + p.Q_MS + p.U_MS + p.W_MS;
    if (!(p.WAIT_TIMEOUT_MS > floor)) {
      problems.push(`WAIT_TIMEOUT_MS (${p.WAIT_TIMEOUT_MS}) must be > L_MS + Q_MS + U_MS + W_MS (${floor})`);
    }
    return problems;
  }

  root.LITHIUM_LOCK_PARAMS = params;
  root.validateLockParams = validateLockParams;
})(globalThis);
