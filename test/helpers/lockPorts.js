// Bare page ports talking to the real background lock broker in the stage-0 world (stage 2
// Tasks 3-4). `getWorld` returns the current test's world, so one kit serves a whole test file.
// Every message a port receives is stamped with the fake monotonic time it arrived at.
export function lockPortKit(getWorld) {
  const w = () => getWorld();

  function params() {
    return w().backgroundContext.LITHIUM_LOCK_PARAMS;
  }

  function openPort(ctxId) {
    const port = w().runtime.pageApi(ctxId).connect({ name: 'lithium-lock' });
    const inbox = [];
    port.onMessage.addListener((m) => inbox.push({ ...m, at: w().clock.now() }));
    return {
      port,
      inbox,
      send(type, fields = {}) { port.postMessage({ type, ...fields }); },
      of(type) { return inbox.filter((m) => m.type === type); },
      grantFor(reqId) { return inbox.find((m) => m.type === 'grant' && m.reqId === reqId) || null; },
      denyFor(reqId) { return inbox.find((m) => m.type === 'deny' && m.reqId === reqId) || null; },
    };
  }

  async function hello(ctxId, { unsettledGrant = null, unsettled = unsettledGrant !== null } = {}) {
    const p = openPort(ctxId);
    const fields = { pageId: ctxId, unsettled };
    if (unsettledGrant !== null) fields.unsettledGrant = unsettledGrant;
    p.send('hello', fields);
    await w().clock.flush();
    return p;
  }

  async function request(p, reqId, lock, holderId) {
    p.send('request', { reqId, lock, holderId, waitTimeout: 50000 });
    await w().clock.flush();
  }

  async function heartbeat(p, hbId, grantIds) {
    p.send('heartbeat', { hbId, grantIds });
    await w().clock.flush();
    return p.of('ack').find((m) => m.hbId === hbId);
  }

  // Advances the fake clock to an absolute monotonic time.
  async function advanceTo(t) {
    const ms = t - w().clock.now();
    if (ms < 0) throw new Error(`advanceTo: ${t} is in the past (now ${w().clock.now()})`);
    await w().clock.advance(ms);
  }

  function holders() {
    return w().backgroundContext.lithiumLockBroker.debugState().holders;
  }

  function logged(fragment) {
    return w().backgroundLog.some((line) => line.includes(fragment));
  }

  return { params, openPort, hello, request, heartbeat, advanceTo, holders, logged };
}
