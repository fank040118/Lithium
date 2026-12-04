import { preconditionOf, preconditionViolations } from './setupSignedInFirebase.js';

// Cloud double (spec §10.1): Firebase Auth REST + Firestore REST for ONE settings document per uid
// (users/{uid}/data/settings), shared by every simulated page through a single instance. It enforces
// the same write-precondition semantics as real Firestore (currentDocument.exists / .updateTime) and
// keeps its documents as Firestore typed values, so the bytes a page sends are what gets stored.
//
// Request shapes it answers (taken from firebase.js, kept in sync by hand; the production file is not
// loaded here):
//   POST securetoken.googleapis.com/v1/token            {grant_type:'refresh_token', refresh_token}
//   POST identitytoolkit.googleapis.com/v1/accounts:signInWithPassword|signUp|lookup|delete|sendOobCode
//   GET|PATCH|DELETE firestore.googleapis.com/v1/projects/*/databases/(default)/documents/users/{uid}/data/settings
//     PATCH query: ?currentDocument.updateTime=<raw RFC 3339> | ?currentDocument.exists=false
//     PATCH body : {fields:{items,engines,clocks:stringValue(JSON), selected_engine:stringValue,
//                           grid_columns,updated_at,format_version:integerValue}}, no updateMask.

export const FAIL_OPS = ['GET', 'PATCH', 'DELETE', 'token', 'signIn', 'signUp', 'lookup', 'deleteAccount', 'sendOobCode'];

// Fields firebase.js stores as JSON strings (spec appendix A); decoded by getDoc.
const JSON_FIELDS = new Set(['items', 'engines', 'clocks']);
const DOC_PATH = /\/documents\/(users\/([^/]+)\/data\/settings)$/;
const DEFAULT_STATUS = {
  400: 'INVALID_ARGUMENT', 401: 'UNAUTHENTICATED', 403: 'PERMISSION_DENIED', 404: 'NOT_FOUND',
  409: 'ABORTED', 429: 'RESOURCE_EXHAUSTED', 500: 'INTERNAL', 503: 'UNAVAILABLE',
};
const EXPIRES_IN = '3600';

// Mirrors firebase.js _toFV: null, integer and string map to their typed value; anything else is a JSON string.
function encodeValue(val) {
  if (val === null || val === undefined) return { nullValue: null };
  if (typeof val === 'number' && Number.isInteger(val)) return { integerValue: String(val) };
  if (typeof val === 'string') return { stringValue: val };
  return { stringValue: JSON.stringify(val) };
}

function decodeValue(name, fv) {
  if (!fv || 'nullValue' in fv) return null;
  if ('integerValue' in fv) return parseInt(fv.integerValue, 10);
  if ('stringValue' in fv) {
    if (!JSON_FIELDS.has(name)) return fv.stringValue;
    try { return JSON.parse(fv.stringValue); } catch { return fv.stringValue; }
  }
  return null;
}

function stableStringify(v) {
  if (Array.isArray(v)) return `[${v.map(stableStringify).join(',')}]`;
  if (v && typeof v === 'object') {
    return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${stableStringify(v[k])}`).join(',')}}`;
  }
  return JSON.stringify(v);
}

// RFC 3339 (up to 9 fractional digits) -> nanoseconds since the epoch, or null when malformed.
function timestampToNanos(raw) {
  const m = /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)(?:\.(\d{1,9}))?Z$/.exec(raw);
  if (!m) return null;
  const sec = Date.parse(`${m[1]}Z`);
  if (Number.isNaN(sec)) return null;
  return BigInt(sec / 1000) * 1000000000n + BigInt((m[2] || '').padEnd(9, '0'));
}

function formatMicros(micros) {
  const ms = Math.floor(micros / 1000);
  const rem = String(micros - ms * 1000).padStart(3, '0');
  return new Date(ms).toISOString().replace(/Z$/, `${rem}Z`);
}

const b64url = (obj) => Buffer.from(JSON.stringify(obj)).toString('base64url');

export function createCloudDouble({
  clock,
  uid = 'test-uid',
  accounts = { 'user@example.com': { password: 'pw', uid: 'test-uid' } },
} = {}) {
  const requests = [];
  const docs = new Map(); // uid -> { fields (typed values), createTime, updateTime }
  const idTokens = new Map(); // id token -> uid
  const refreshTokens = new Map(); // issued refresh token -> uid
  const deletedUids = new Set();
  const failures = new Map(); // op -> [spec]
  const hangs = new Map(); // op -> [{ apply }]
  const acct = new Map(Object.entries(accounts).map(([email, a]) => [email, {
    password: a.password, uid: a.uid ?? uid, emailVerified: a.emailVerified ?? true,
  }]));
  let tokenSeq = 0;
  let signUpSeq = 0;
  let lastMicros = 0;

  const wallMs = () => (clock ? clock.wall() : Date.now());
  // Backend-side tracking: clock.track holds the work one real-I/O hop past settlement, so flush()
  // cannot return between `await fetch()` and `await res.json()`. The page-visible settlement
  // (clock.deliver 'fetch-resolve', held while a page is frozen) is added by world.js per context.
  const track = (p) => {
    if (clock) clock.track(p);
    return p;
  };

  // ── responses ──
  // Reading a body settles through real I/O hops, so json()/text() are clock-tracked too: otherwise
  // flush() returns between `await fetch(...)` and `await res.json()` and cuts the chain short.
  const respond = (status, body) => {
    const res = new Response(JSON.stringify(body ?? {}), {
      status, headers: { 'Content-Type': 'application/json' },
    });
    for (const name of ['json', 'text']) {
      const read = res[name].bind(res);
      res[name] = () => track(read());
    }
    return res;
  };
  const errBody = (status, message, errStatus) => ({
    error: { code: status, message, ...(errStatus ? { status: errStatus } : {}) },
  });
  const fsError = (status, errStatus, message = errStatus) => respond(status, errBody(status, message, errStatus));
  const authError = (message, status = 400) => respond(status, errBody(status, message));

  // ── documents ──
  // Strictly increasing, 6-digit microsecond RFC 3339 (Firestore's update_time granularity).
  function nextUpdateTime() {
    lastMicros = Math.max(wallMs() * 1000, lastMicros) + 1;
    return formatMicros(lastMicros);
  }

  // Whole-document replace. An identical write is a no-op that keeps updateTime (cloud-sync T7).
  function writeDoc(forUid, fields) {
    const cur = docs.get(forUid);
    if (cur && stableStringify(cur.fields) === stableStringify(fields)) return cur;
    const updateTime = nextUpdateTime();
    const next = { fields, createTime: cur ? cur.createTime : updateTime, updateTime };
    docs.set(forUid, next);
    return next;
  }

  const docView = (forUid, d) => ({
    name: `projects/p/databases/(default)/documents/users/${forUid}/data/settings`,
    fields: d.fields,
    createTime: d.createTime,
    updateTime: d.updateTime,
  });

  function checkPrecondition(forUid, url) {
    const params = new URL(url).searchParams;
    const hasT = params.has('currentDocument.updateTime');
    const hasE = params.has('currentDocument.exists');
    if (!hasT && !hasE) {
      preconditionViolations.push({ url }); // I3: asserted by the global guard
      return null;
    }
    if (hasT && hasE) return fsError(400, 'INVALID_ARGUMENT', 'Only one precondition may be set.');
    const cur = docs.get(forUid);
    const pre = preconditionOf(url);
    if (hasE) {
      if (pre.exists !== 'true' && pre.exists !== 'false') return fsError(400, 'INVALID_ARGUMENT');
      const wantExists = pre.exists === 'true';
      if (wantExists && !cur) return fsError(404, 'NOT_FOUND', 'No document to update.');
      if (!wantExists && cur) return fsError(409, 'ALREADY_EXISTS', 'Document already exists.');
      return null;
    }
    const want = timestampToNanos(pre.updateTime);
    if (want === null) return fsError(400, 'INVALID_ARGUMENT', 'Invalid updateTime.');
    if (!cur) return fsError(404, 'NOT_FOUND', 'No document to update.');
    if (timestampToNanos(cur.updateTime) !== want) {
      return fsError(400, 'FAILED_PRECONDITION', 'The requested precondition does not match the document.');
    }
    return null;
  }

  function bearerUid(options) {
    const h = options.headers || {};
    const key = Object.keys(h).find((k) => k.toLowerCase() === 'authorization');
    const m = key && /^Bearer (.+)$/.exec(String(h[key]));
    return m ? idTokens.get(m[1]) ?? null : null;
  }

  function firestore(method, url, options, urlUid) {
    const tokenUid = bearerUid(options);
    if (!tokenUid) return fsError(401, 'UNAUTHENTICATED', 'Missing or invalid credentials.');
    if (tokenUid !== urlUid) return fsError(403, 'PERMISSION_DENIED', 'Missing or insufficient permissions.');
    if (method === 'GET') {
      const d = docs.get(urlUid);
      return d ? respond(200, docView(urlUid, d)) : fsError(404, 'NOT_FOUND', 'Document not found.');
    }
    if (method === 'DELETE') {
      docs.delete(urlUid);
      return respond(200, {});
    }
    // PATCH
    const rejected = checkPrecondition(urlUid, url);
    if (rejected) return rejected;
    let body;
    try { body = JSON.parse(options.body); } catch { return fsError(400, 'INVALID_ARGUMENT', 'Invalid JSON body.'); }
    if (!body || typeof body.fields !== 'object' || body.fields === null) {
      return fsError(400, 'INVALID_ARGUMENT', 'Missing fields.');
    }
    return respond(200, docView(urlUid, writeDoc(urlUid, body.fields)));
  }

  // ── auth ──
  function issueTokens(forUid, email, emailVerified) {
    tokenSeq += 1;
    // JWT-shaped so firebase.js can read email_verified from the payload; the value stays opaque.
    const idToken = `id-token-${forUid}-${tokenSeq}.${b64url({ user_id: forUid, email, email_verified: emailVerified })}.sig`;
    idTokens.set(idToken, forUid);
    return idToken;
  }

  function signInResponse(email, a) {
    const idToken = issueTokens(a.uid, email, a.emailVerified);
    const refreshToken = `refresh-token-${a.uid}-${tokenSeq}`;
    refreshTokens.set(refreshToken, a.uid);
    return respond(200, {
      kind: 'identitytoolkit#VerifyPasswordResponse', registered: true,
      localId: a.uid, email, idToken, refreshToken, expiresIn: EXPIRES_IN,
    });
  }

  const accountByUid = (u) => [...acct].find(([, a]) => a.uid === u);

  function identity(op, body) {
    if (op === 'signIn') {
      const a = acct.get(body.email);
      if (!a || a.password !== body.password) return authError('INVALID_LOGIN_CREDENTIALS');
      return signInResponse(body.email, a);
    }
    if (op === 'signUp') {
      if (acct.has(body.email)) return authError('EMAIL_EXISTS');
      if (typeof body.password !== 'string' || body.password.length < 6) return authError('WEAK_PASSWORD');
      signUpSeq += 1;
      const a = { password: body.password, uid: `signup-uid-${signUpSeq}`, emailVerified: false };
      acct.set(body.email, a);
      return signInResponse(body.email, a);
    }
    if (op === 'sendOobCode') {
      if (body.requestType === 'PASSWORD_RESET') {
        return acct.has(body.email) ? respond(200, { email: body.email }) : authError('EMAIL_NOT_FOUND');
      }
      if (body.requestType === 'VERIFY_EMAIL') {
        const u = idTokens.get(body.idToken);
        const found = u && accountByUid(u);
        return found ? respond(200, { email: found[0] }) : authError('INVALID_ID_TOKEN');
      }
      return authError('INVALID_REQ_TYPE');
    }
    const u = idTokens.get(body.idToken);
    const found = u && accountByUid(u);
    if (!found) return authError('INVALID_ID_TOKEN');
    if (op === 'lookup') {
      return respond(200, { kind: 'identitytoolkit#GetAccountInfoResponse', users: [{
        localId: u, email: found[0], emailVerified: found[1].emailVerified,
      }] });
    }
    // deleteAccount
    acct.delete(found[0]);
    deletedUids.add(u);
    for (const [t, tu] of idTokens) if (tu === u) idTokens.delete(t);
    return respond(200, { kind: 'identitytoolkit#DeleteAccountResponse' });
  }

  // securetoken is strict: only a refresh token this cloud issued (sign-in / sign-up) or that a test
  // seeded via seedRefreshToken is accepted; unknown or revoked ones get 400 INVALID_REFRESH_TOKEN.
  function refresh(body) {
    if (body.grant_type !== 'refresh_token' || typeof body.refresh_token !== 'string') {
      return authError('INVALID_REFRESH_TOKEN');
    }
    const u = refreshTokens.get(body.refresh_token);
    if (u === undefined) return authError('INVALID_REFRESH_TOKEN');
    if (deletedUids.has(u)) return authError('USER_NOT_FOUND');
    const found = accountByUid(u);
    return respond(200, {
      id_token: issueTokens(u, found ? found[0] : undefined, found ? found[1].emailVerified : true),
      refresh_token: body.refresh_token,
      expires_in: EXPIRES_IN,
      user_id: u,
    });
  }

  // ── routing ──
  const IDENTITY_OPS = {
    'accounts:signInWithPassword': 'signIn', 'accounts:signUp': 'signUp', 'accounts:lookup': 'lookup',
    'accounts:delete': 'deleteAccount', 'accounts:sendOobCode': 'sendOobCode',
  };

  function route(method, url) {
    let u;
    try { u = new URL(url); } catch { return null; }
    if (u.hostname === 'securetoken.googleapis.com' && u.pathname === '/v1/token' && method === 'POST') {
      return { op: 'token', handle: (body) => refresh(body) };
    }
    if (u.hostname === 'identitytoolkit.googleapis.com' && method === 'POST') {
      const op = IDENTITY_OPS[u.pathname.replace(/^\/v1\//, '')];
      if (op) return { op, handle: (body) => identity(op, body) };
    }
    const m = u.hostname === 'firestore.googleapis.com' && DOC_PATH.exec(u.pathname);
    if (m && ['GET', 'PATCH', 'DELETE'].includes(method)) {
      return { op: method, firestore: decodeURIComponent(m[2]) };
    }
    return null;
  }

  function injected(spec) {
    if (spec.kind === 'network') return Promise.reject(new TypeError('Failed to fetch'));
    const status = spec.status ?? 500;
    const errStatus = spec.errorStatus ?? DEFAULT_STATUS[status];
    return Promise.resolve(respond(status, errBody(status, spec.errorStatus ?? errStatus ?? 'Injected failure', errStatus)));
  }

  function fetch(url, options = {}) {
    const method = String(options.method || 'GET').toUpperCase();
    const target = route(method, url);
    requests.push({ method, url, body: options.body, op: target ? target.op : null });
    if (!target) return track(Promise.resolve(fsError(404, 'NOT_FOUND', `No route for ${method} ${url}`)));
    const hungQueue = hangs.get(target.op);
    if (hungQueue && hungQueue.length > 0) {
      const { apply } = hungQueue.shift();
      // apply: the server processes the request (state change, preconditions, violation recording)
      // and only the response is lost, i.e. a timeout with an unknown outcome.
      if (apply) processed(target, method, url, options);
      // Never settles, and is deliberately not tracked: flush() must not wait on it.
      return new Promise(() => {});
    }
    const queue = failures.get(target.op);
    if (queue && queue.length > 0) return track(injected(queue.shift()));
    return track(Promise.resolve(processed(target, method, url, options)));
  }

  // Runs a routed request against the server state and returns the Response.
  function processed(target, method, url, options) {
    if (target.firestore !== undefined) return firestore(method, url, options, target.firestore);
    let body = {};
    try { body = options.body ? JSON.parse(options.body) : {}; } catch { return authError('INVALID_JSON_PAYLOAD'); }
    return target.handle(body || {});
  }

  function assertOp(op) {
    if (!FAIL_OPS.includes(op)) throw new Error(`cloudDouble: unknown op "${op}" (one of ${FAIL_OPS.join(', ')})`);
  }

  function getDoc(forUid) {
    const d = docs.get(forUid);
    if (!d) return null;
    return {
      fields: Object.fromEntries(Object.entries(d.fields).map(([k, v]) => [k, decodeValue(k, v)])),
      updateTime: d.updateTime,
    };
  }

  return {
    fetch,
    requests,
    // Every settling response is clock-tracked here (hung requests deliberately are not); world.js
    // must not track fetch() again.
    tracksOwnRequests: true,

    // fields: plain decoded values (arrays/objects become JSON strings, like firebase.js); null removes the doc.
    setDoc(forUid, fields, { formatVersion } = {}) {
      if (fields === null) {
        docs.delete(forUid);
        return null;
      }
      const typed = Object.fromEntries(Object.entries(fields).map(([k, v]) => [k, encodeValue(v)]));
      if (formatVersion !== undefined) typed.format_version = encodeValue(formatVersion);
      const d = writeDoc(forUid, typed);
      return getDoc(forUid);
    },

    getDoc,

    // One-shot, per op, FIFO. network: fetch rejects TypeError('Failed to fetch'); http: error response.
    // The failed request changes no state.
    failNext({ op, kind = 'network', status, errorStatus }) {
      assertOp(op);
      if (kind !== 'network' && kind !== 'http') throw new Error(`cloudDouble: unknown failure kind "${kind}"`);
      if (!failures.has(op)) failures.set(op, []);
      failures.get(op).push({ kind, status, errorStatus });
    },

    // The next request of `op` never settles (and is not clock-tracked). Default: the request is NOT
    // applied. With { apply: true } the server processes it first (write applied, response lost).
    hangNext(op, { apply = false } = {}) {
      assertOp(op);
      if (!hangs.has(op)) hangs.set(op, []);
      hangs.get(op).push({ apply });
    },

    // Registers a refresh token (e.g. one preloaded into storage as _fb_refresh) for `forUid`.
    seedRefreshToken(token, forUid = uid) {
      refreshTokens.set(token, forUid);
    },

    // Makes a refresh token unusable (sign-out / session switch scenarios).
    revokeRefreshToken(token) {
      refreshTokens.delete(token);
    },

    // The user follows the verification mail: the account's email is verified from now on (later
    // sign-ins and token refreshes carry email_verified true).
    verifyEmail(email) {
      const a = acct.get(email);
      if (!a) throw new Error(`cloudDouble.verifyEmail: no account ${email}`);
      a.emailVerified = true;
    },
  };
}
