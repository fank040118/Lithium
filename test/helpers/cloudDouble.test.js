import { describe, it, expect, vi } from 'vitest';
import { createFakeClock } from './fakeClock.js';
import { createCloudDouble } from './cloudDouble.js';
import { preconditionViolations } from './setupSignedInFirebase.js';
import { createWorld } from './world.js';

// World-based tests boot whole pages; under a loaded machine the 5 s default flakes.
vi.setConfig({ testTimeout: 30000 });

const KEY = 'k';
const AUTH = 'https://identitytoolkit.googleapis.com/v1/accounts';
const TOKEN_URL = `https://securetoken.googleapis.com/v1/token?key=${KEY}`;
const docUrl = (uid = 'test-uid', query = '') =>
  `https://firestore.googleapis.com/v1/projects/p/databases/(default)/documents/users/${uid}/data/settings${query}`;

function setup(opts = {}) {
  const clock = createFakeClock();
  const cloud = createCloudDouble({ clock, ...opts });
  const json = (url, body, init = {}) => cloud.fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    ...init,
  });
  const signIn = async () => {
    const res = await json(`${AUTH}:signInWithPassword?key=${KEY}`,
      { email: 'user@example.com', password: 'pw', returnSecureToken: true });
    return res.json();
  };
  // Authorized Firestore call: sign in once, send the bearer token.
  const fs = async (method, query = '', fields) => {
    const { idToken } = await signIn();
    const res = await cloud.fetch(docUrl('test-uid', query), {
      method,
      headers: { Authorization: `Bearer ${idToken}` },
      ...(fields ? { body: JSON.stringify({ fields }) } : {}),
    });
    return { res, body: await res.json() };
  };
  return { clock, cloud, json, signIn, fs };
}

const sv = (s) => ({ stringValue: s });
const iv = (n) => ({ integerValue: String(n) });
const settings = (over = {}) => ({
  items: sv('[]'), engines: sv('[]'), selected_engine: sv('google'),
  clocks: sv('[]'), grid_columns: iv(4), updated_at: iv(1), ...over,
});

describe('cloud double: Firestore preconditions', () => {
  it('exists=false on an existing doc returns 409 ALREADY_EXISTS', async () => {
    const { cloud, fs } = setup();
    cloud.setDoc('test-uid', { items: [], grid_columns: 4 });
    const { res, body } = await fs('PATCH', '?currentDocument.exists=false', settings());
    expect(res.status).toBe(409);
    expect(body.error.status).toBe('ALREADY_EXISTS');
  });

  it('exists=false on a missing doc creates it and returns an updateTime', async () => {
    const { cloud, fs } = setup();
    const { res, body } = await fs('PATCH', '?currentDocument.exists=false', settings());
    expect(res.status).toBe(200);
    expect(body.updateTime).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{6}Z$/);
    expect(cloud.getDoc('test-uid').updateTime).toBe(body.updateTime);
  });

  it('stale updateTime returns 400 FAILED_PRECONDITION and leaves the doc untouched', async () => {
    const { cloud, fs } = setup();
    cloud.setDoc('test-uid', { items: [1] });
    const before = cloud.getDoc('test-uid');
    const stale = '2020-01-01T00:00:00.000000Z';
    const { res, body } = await fs('PATCH',
      `?currentDocument.updateTime=${encodeURIComponent(stale)}`, settings({ items: sv('[2]') }));
    expect(res.status).toBe(400);
    expect(body.error.status).toBe('FAILED_PRECONDITION');
    expect(cloud.getDoc('test-uid')).toEqual(before);
  });

  it('matching updateTime replaces the whole document and advances updateTime', async () => {
    const { cloud, fs } = setup();
    cloud.setDoc('test-uid', { items: [1], engines: [], clocks: [] });
    const { updateTime } = cloud.getDoc('test-uid');
    const { res, body } = await fs('PATCH',
      `?currentDocument.updateTime=${encodeURIComponent(updateTime)}`,
      { items: sv('[2]'), grid_columns: iv(3) });
    expect(res.status).toBe(200);
    expect(body.updateTime > updateTime).toBe(true);
    // No updateMask: fields not sent are gone.
    expect(cloud.getDoc('test-uid').fields).toEqual({ items: [2], grid_columns: 3 });
  });

  it('updateTime precondition on a missing doc returns 404', async () => {
    const { fs } = setup();
    const { res, body } = await fs('PATCH',
      `?currentDocument.updateTime=${encodeURIComponent('2020-01-01T00:00:00.000000Z')}`, settings());
    expect(res.status).toBe(404);
    expect(body.error.status).toBe('NOT_FOUND');
  });

  it('identical content PATCH keeps updateTime', async () => {
    const { cloud, clock, fs } = setup();
    cloud.setDoc('test-uid', { items: [1], grid_columns: 4 });
    const { updateTime } = cloud.getDoc('test-uid');
    clock.jumpWall(5000);
    const { res, body } = await fs('PATCH',
      `?currentDocument.updateTime=${encodeURIComponent(updateTime)}`,
      { items: sv('[1]'), grid_columns: iv(4) });
    expect(res.status).toBe(200);
    expect(body.updateTime).toBe(updateTime);
    expect(cloud.getDoc('test-uid').updateTime).toBe(updateTime);
  });

  it('updateTime is strictly increasing even when the clock does not move', async () => {
    const { cloud } = setup();
    const seen = [];
    for (let i = 0; i < 5; i += 1) {
      cloud.setDoc('test-uid', { items: [i] });
      seen.push(cloud.getDoc('test-uid').updateTime);
    }
    expect(seen).toEqual([...seen].sort());
    expect(new Set(seen).size).toBe(5);
    expect(seen[0]).toBe('2026-01-01T00:00:00.000001Z');
  });

  it('compares updateTime as a timestamp, not as a string', async () => {
    const { cloud, fs } = setup();
    cloud.setDoc('test-uid', { items: [1] });
    const padded = `${cloud.getDoc('test-uid').updateTime.slice(0, -1)}000Z`; // 9 fractional digits, same instant
    const { res } = await fs('PATCH',
      `?currentDocument.updateTime=${encodeURIComponent(padded)}`, { items: sv('[3]') });
    expect(res.status).toBe(200);
  });

  it('patch without precondition is recorded as violation', async () => {
    const { cloud, fs } = setup();
    const { res } = await fs('PATCH', '', settings());
    expect(res.status).toBe(200); // like real Firestore, the write itself goes through
    expect(preconditionViolations).toHaveLength(1);
    expect(preconditionViolations[0].url).toContain('/users/test-uid/data/settings');
    expect(cloud.getDoc('test-uid')).not.toBeNull();
    preconditionViolations.splice(0); // keep the global precondition guard quiet
  });

  it('GET returns the document with fields and updateTime, 404 when missing', async () => {
    const { cloud, fs } = setup();
    expect((await fs('GET')).res.status).toBe(404);
    cloud.setDoc('test-uid', { items: [{ id: 'a' }], grid_columns: 4, selected_engine: 'google' });
    const { res, body } = await fs('GET');
    expect(res.status).toBe(200);
    expect(body.fields.items).toEqual({ stringValue: '[{"id":"a"}]' });
    expect(body.fields.grid_columns).toEqual({ integerValue: '4' });
    expect(body.fields.selected_engine).toEqual({ stringValue: 'google' });
    expect(body.updateTime).toBe(cloud.getDoc('test-uid').updateTime);
  });

  it('DELETE removes the document', async () => {
    const { cloud, fs } = setup();
    cloud.setDoc('test-uid', { items: [] });
    const { res } = await fs('DELETE');
    expect(res.status).toBe(200);
    expect(cloud.getDoc('test-uid')).toBeNull();
  });

  it('rejects Firestore calls without a valid bearer token with 401', async () => {
    const { cloud } = setup();
    cloud.setDoc('test-uid', { items: [] });
    const res = await cloud.fetch(docUrl(), { headers: { Authorization: 'Bearer nope' } });
    expect(res.status).toBe(401);
    expect((await res.json()).error.status).toBe('UNAUTHENTICATED');
  });
});

describe('cloud double: setDoc / getDoc', () => {
  it('format_version is stored and returned', async () => {
    const { cloud, fs } = setup();
    cloud.setDoc('test-uid', { items: [] }, { formatVersion: 2 });
    expect(cloud.getDoc('test-uid').fields.format_version).toBe(2);
    const { body } = await fs('GET');
    expect(body.fields.format_version).toEqual({ integerValue: '2' });
  });

  it('decodes JSON string fields and integers, and setDoc(null) removes the doc', () => {
    const { cloud } = setup();
    cloud.setDoc('u1', { items: [{ a: 1 }], engines: [], selected_engine: 'google', clocks: [], grid_columns: 4, updated_at: 7 });
    expect(cloud.getDoc('u1').fields).toEqual({
      items: [{ a: 1 }], engines: [], selected_engine: 'google', clocks: [], grid_columns: 4, updated_at: 7,
    });
    cloud.setDoc('u1', null);
    expect(cloud.getDoc('u1')).toBeNull();
    expect(cloud.getDoc('never')).toBeNull();
  });
});

describe('cloud double: auth', () => {
  it('signInWithPassword returns idToken, refreshToken, localId', async () => {
    const { signIn } = setup();
    const d = await signIn();
    expect(d.idToken).toEqual(expect.any(String));
    expect(d.refreshToken).toEqual(expect.any(String));
    expect(d.localId).toBe('test-uid');
    expect(Number(d.expiresIn)).toBeGreaterThan(0);
  });

  it('signInWithPassword with a wrong password returns 400', async () => {
    const { json } = setup();
    const res = await json(`${AUTH}:signInWithPassword?key=${KEY}`, { email: 'user@example.com', password: 'bad' });
    expect(res.status).toBe(400);
    expect((await res.json()).error.message).toBe('INVALID_LOGIN_CREDENTIALS');
  });

  it('securetoken refresh returns a fresh id_token for the account', async () => {
    const { json, signIn } = setup();
    const { refreshToken } = await signIn();
    const res = await json(TOKEN_URL, { grant_type: 'refresh_token', refresh_token: refreshToken });
    const d = await res.json();
    expect(res.status).toBe(200);
    expect(d.user_id).toBe('test-uid');
    expect(d.refresh_token).toEqual(expect.any(String));
    expect(d.expires_in).toBe('3600');
  });

  it('a refreshed id_token is accepted by the same cloud', async () => {
    const { cloud, json, signIn } = setup();
    const { refreshToken } = await signIn();
    const d = await (await json(TOKEN_URL, { grant_type: 'refresh_token', refresh_token: refreshToken })).json();
    const res = await cloud.fetch(docUrl(), { headers: { Authorization: `Bearer ${d.id_token}` } });
    expect(res.status).toBe(404); // authorized, document absent
  });

  it('refresh rejects an unknown refresh token with 400 INVALID_REFRESH_TOKEN', async () => {
    const { json } = setup();
    const res = await json(TOKEN_URL, { grant_type: 'refresh_token', refresh_token: 'seed-refresh-token' });
    expect(res.status).toBe(400);
    expect((await res.json()).error.message).toBe('INVALID_REFRESH_TOKEN');
  });

  it('refresh accepts a seeded token for its uid', async () => {
    const { cloud, json } = setup();
    cloud.seedRefreshToken('seed-refresh-token', 'other-uid');
    const d = await (await json(TOKEN_URL, { grant_type: 'refresh_token', refresh_token: 'seed-refresh-token' })).json();
    expect(d.user_id).toBe('other-uid');
    cloud.seedRefreshToken('default-seed');
    const d2 = await (await json(TOKEN_URL, { grant_type: 'refresh_token', refresh_token: 'default-seed' })).json();
    expect(d2.user_id).toBe('test-uid');
  });

  it('refresh rejects a revoked token (issued or seeded)', async () => {
    const { cloud, json, signIn } = setup();
    const { refreshToken } = await signIn();
    cloud.seedRefreshToken('seeded');
    for (const t of [refreshToken, 'seeded']) {
      cloud.revokeRefreshToken(t);
      const res = await json(TOKEN_URL, { grant_type: 'refresh_token', refresh_token: t });
      expect(res.status).toBe(400);
      expect((await res.json()).error.message).toBe('INVALID_REFRESH_TOKEN');
    }
  });

  it('signUp creates an account that can sign in; duplicate email is rejected', async () => {
    const { json } = setup();
    const up = await json(`${AUTH}:signUp?key=${KEY}`, { email: 'new@example.com', password: 'secret1', returnSecureToken: true });
    const d = await up.json();
    expect(up.status).toBe(200);
    expect(d.localId).toEqual(expect.any(String));
    expect(d.localId).not.toBe('test-uid');
    const again = await json(`${AUTH}:signUp?key=${KEY}`, { email: 'new@example.com', password: 'secret1' });
    expect(again.status).toBe(400);
    expect((await again.json()).error.message).toBe('EMAIL_EXISTS');
    const inn = await json(`${AUTH}:signInWithPassword?key=${KEY}`, { email: 'new@example.com', password: 'secret1' });
    expect((await inn.json()).localId).toBe(d.localId);
  });

  it('lookup reports emailVerified; delete removes the account', async () => {
    const { json, signIn } = setup();
    const { idToken } = await signIn();
    const look = await (await json(`${AUTH}:lookup?key=${KEY}`, { idToken })).json();
    expect(look.users[0]).toMatchObject({ localId: 'test-uid', email: 'user@example.com', emailVerified: true });
    const del = await json(`${AUTH}:delete?key=${KEY}`, { idToken });
    expect(del.status).toBe(200);
    const again = await json(`${AUTH}:signInWithPassword?key=${KEY}`, { email: 'user@example.com', password: 'pw' });
    expect(again.status).toBe(400);
  });

  it('sendOobCode succeeds for known emails and tokens', async () => {
    const { json, signIn } = setup();
    expect((await json(`${AUTH}:sendOobCode?key=${KEY}`, { requestType: 'PASSWORD_RESET', email: 'user@example.com' })).status).toBe(200);
    const { idToken } = await signIn();
    expect((await json(`${AUTH}:sendOobCode?key=${KEY}`, { requestType: 'VERIFY_EMAIL', idToken })).status).toBe(200);
    expect((await json(`${AUTH}:sendOobCode?key=${KEY}`, { requestType: 'PASSWORD_RESET', email: 'x@y.z' })).status).toBe(400);
  });

  it('honors the accounts option', async () => {
    const { json } = setup({ accounts: { 'a@b.c': { password: 'p', uid: 'u-a', emailVerified: false } } });
    const d = await (await json(`${AUTH}:signInWithPassword?key=${KEY}`, { email: 'a@b.c', password: 'p' })).json();
    expect(d.localId).toBe('u-a');
  });
});

describe('cloud double: requests, failures, hangs', () => {
  it('records every request and 404s unknown routes', async () => {
    const { cloud, fs } = setup();
    await fs('GET');
    const res = await cloud.fetch('https://example.com/nope', { method: 'POST', body: '{}' });
    expect(res.status).toBe(404);
    expect(cloud.requests.at(-1)).toMatchObject({ method: 'POST', url: 'https://example.com/nope', body: '{}' });
    expect(cloud.requests.map((r) => r.method)).toEqual(['POST', 'GET', 'POST']);
    expect(cloud.requests[1].url).toBe(docUrl());
  });

  it('failNext network rejects once with TypeError and changes nothing', async () => {
    const { cloud, signIn } = setup();
    const { idToken } = await signIn();
    cloud.failNext({ op: 'PATCH', kind: 'network' });
    const patch = () => cloud.fetch(docUrl('test-uid', '?currentDocument.exists=false'), {
      method: 'PATCH', headers: { Authorization: `Bearer ${idToken}` }, body: JSON.stringify({ fields: settings() }),
    });
    await expect(patch()).rejects.toThrow(new TypeError('Failed to fetch'));
    expect(cloud.getDoc('test-uid')).toBeNull();
    expect((await patch()).status).toBe(200); // one-shot
  });

  it('failNext http responds with status and errorStatus; one-shot per op', async () => {
    const { cloud, fs } = setup();
    cloud.failNext({ op: 'GET', kind: 'http', status: 503, errorStatus: 'UNAVAILABLE' });
    const first = await fs('GET');
    expect(first.res.status).toBe(503);
    expect(first.body.error).toMatchObject({ code: 503, status: 'UNAVAILABLE' });
    expect((await fs('GET')).res.status).toBe(404);
  });

  it('failNext token / signIn target the auth endpoints', async () => {
    const { cloud, json } = setup();
    cloud.failNext({ op: 'token', kind: 'http', status: 400, errorStatus: 'INVALID_GRANT' });
    const r = await json(TOKEN_URL, { grant_type: 'refresh_token', refresh_token: 'x' });
    expect(r.status).toBe(400);
    expect((await r.json()).error.message).toBe('INVALID_GRANT');
    cloud.failNext({ op: 'signIn', kind: 'network' });
    await expect(json(`${AUTH}:signInWithPassword?key=${KEY}`, { email: 'user@example.com', password: 'pw' }))
      .rejects.toBeInstanceOf(TypeError);
  });

  it('failNext queues in FIFO order', async () => {
    const { cloud, fs } = setup();
    cloud.failNext({ op: 'GET', kind: 'http', status: 500 });
    cloud.failNext({ op: 'GET', kind: 'http', status: 429, errorStatus: 'RESOURCE_EXHAUSTED' });
    expect((await fs('GET')).res.status).toBe(500);
    expect((await fs('GET')).res.status).toBe(429);
    expect((await fs('GET')).res.status).toBe(404);
  });

  it('flush waits for a fetch -> res.json() -> next step chain started outside any timer', async () => {
    const { clock, cloud } = setup();
    const steps = [];
    (async () => {
      const res = await cloud.fetch(docUrl(), { method: 'GET', headers: { Authorization: 'Bearer none' } });
      steps.push('fetched');
      const body = await res.json();
      steps.push('read');
      await cloud.fetch(docUrl(), { method: 'GET', headers: { Authorization: 'Bearer none' } });
      steps.push(`next:${body.error.code}`);
    })();
    await clock.flush();
    expect(steps).toEqual(['fetched', 'read', 'next:401']);
  });

  it('flush waits for res.text() as well', async () => {
    const { clock, cloud } = setup();
    let text = null;
    (async () => {
      const res = await cloud.fetch(docUrl(), { method: 'GET', headers: { Authorization: 'Bearer none' } });
      text = await res.text();
    })();
    await clock.flush();
    expect(JSON.parse(text).error.code).toBe(401);
  });

  it('hangNext never settles for one request and does not block clock.flush', async () => {
    const { cloud, clock, fs } = setup();
    cloud.hangNext('GET');
    let settled = false;
    const p = cloud.fetch(docUrl(), { headers: { Authorization: 'Bearer x' } });
    p.then(() => { settled = true; }, () => { settled = true; });
    await clock.flush(); // would hang if the pending promise were tracked
    expect(settled).toBe(false);
    expect(cloud.requests.at(-1).method).toBe('GET');
    expect((await fs('GET')).res.status).toBe(404); // next one is normal
  });

  it('hangNext does not apply the request by default', async () => {
    const { cloud, signIn } = setup();
    const { idToken } = await signIn();
    cloud.hangNext('PATCH');
    void cloud.fetch(docUrl('test-uid', '?currentDocument.exists=false'), {
      method: 'PATCH', headers: { Authorization: `Bearer ${idToken}` }, body: JSON.stringify({ fields: settings() }),
    });
    expect(cloud.getDoc('test-uid')).toBeNull();
  });

  it('hangNext({ apply: true }) applies the write, checks preconditions, then never settles', async () => {
    const { cloud, clock, signIn } = setup();
    const { idToken } = await signIn();
    const patch = (query) => cloud.fetch(docUrl('test-uid', query), {
      method: 'PATCH', headers: { Authorization: `Bearer ${idToken}` }, body: JSON.stringify({ fields: settings() }),
    });
    cloud.hangNext('PATCH', { apply: true });
    let settled = false;
    patch('?currentDocument.exists=false').then(() => { settled = true; }, () => { settled = true; });
    await clock.flush();
    expect(settled).toBe(false);
    expect(cloud.getDoc('test-uid')).not.toBeNull(); // write applied, response lost
    // a precondition failure on an applied-hang changes nothing
    cloud.hangNext('PATCH', { apply: true });
    const before = cloud.getDoc('test-uid');
    void patch('?currentDocument.exists=false'); // already exists -> rejected server-side
    expect(cloud.getDoc('test-uid')).toEqual(before);
    // and a precondition-less one is still recorded as a violation
    cloud.hangNext('PATCH', { apply: true });
    void patch('');
    expect(preconditionViolations).toHaveLength(1);
    preconditionViolations.splice(0);
  });

  it('is shared by several pages of a world', async () => {
    // createWorld owns the clock, so it accepts a cloud factory that receives it.
    const world = createWorld({ cloud: (clock) => createCloudDouble({ clock }) });
    expect(world.cloud.fetch).toEqual(expect.any(Function));
    const a = await world.openPage({ scripts: [] });
    const b = await world.openPage({ scripts: [] });
    world.cloud.setDoc('test-uid', { items: [1] });
    const login = async (page) => (await page.window.fetch(`${AUTH}:signInWithPassword?key=${KEY}`, {
      method: 'POST', body: JSON.stringify({ email: 'user@example.com', password: 'pw' }),
    })).json();
    const { idToken } = await login(a);
    const res = await b.window.fetch(docUrl(), { headers: { Authorization: `Bearer ${idToken}` } });
    expect(res.status).toBe(200);
  });
});
