// An independent record of every lock grant, rebuilt from the port traffic between the pages and
// the broker (spec §4.4 rules 1-2), for oracles that judge a storage write at the moment it is
// issued. It never looks inside the lock client: it watches what the page sends (request,
// heartbeat) and receives (grant, ack, disconnect) on its 'lithium-lock' ports, and keeps for each
// grant its page, lock, instance, the send time of the message that last proved it (the request,
// then each acked heartbeat that listed it) and whether the page must already treat it as lost
// (released, port disconnected, or an ack that left out a grant its heartbeat listed). Lost is
// one-way.
//
// attach(window, pageId) must run before the page's first script (world.openPage beforeScripts).
// A grant the ledger never saw is reported as unknown, never as valid. `onReceive(pageId, msg)` is
// called for each message a page receives, before the lock client handles it (a test may freeze
// the page right there: the client still handles this message, later deliveries wait).

export function createLockLedger({ clock, onReceive = () => {} }) {
  const grants = new Map(); // grantId -> { pageId, lock, instanceId, proof: { mono, wall }, lost }
  const requests = new Map(); // `${pageId}:${reqId}` -> { lock, mono, wall }
  const heartbeats = new Map(); // `${pageId}:${hbId}` -> { mono, wall, grantIds }
  const denies = []; // { pageId, reason }

  const stamp = () => ({ mono: clock.now(), wall: clock.wall() });

  function onOut(pageId, msg) {
    if (!msg || typeof msg !== 'object') return;
    if (msg.type === 'request') requests.set(`${pageId}:${msg.reqId}`, { lock: msg.lock, ...stamp() });
    if (msg.type === 'heartbeat') heartbeats.set(`${pageId}:${msg.hbId}`, { ...stamp(), grantIds: [...msg.grantIds] });
    // Released: no further write may use it (rule 2 sends release only after its writes settled).
    if (msg.type === 'release' && grants.has(msg.grantId)) grants.get(msg.grantId).lost = true;
  }

  function onIn(pageId, portGrants, msg) {
    if (!msg || typeof msg !== 'object') return;
    if (msg.type === 'grant') {
      const req = requests.get(`${pageId}:${msg.reqId}`);
      if (!req) return;
      grants.set(msg.grantId, {
        pageId, lock: req.lock, instanceId: msg.instanceId, proof: { mono: req.mono, wall: req.wall }, lost: false,
      });
      portGrants.add(msg.grantId);
    } else if (msg.type === 'ack') {
      const hb = heartbeats.get(`${pageId}:${msg.hbId}`);
      if (!hb) return;
      for (const id of hb.grantIds) {
        const g = grants.get(id);
        if (!g || g.lost) continue;
        if (g.instanceId !== msg.instanceId || !msg.validGrantIds.includes(id)) g.lost = true;
        else if (hb.mono > g.proof.mono) g.proof = { mono: hb.mono, wall: hb.wall };
      }
    } else if (msg.type === 'deny') {
      denies.push({ pageId, reason: msg.reason });
    }
  }

  function attach(window, pageId) {
    const runtime = window.chrome.runtime;
    const connect = runtime.connect.bind(runtime);
    runtime.connect = (...args) => {
      const port = connect(...args);
      const portGrants = new Set();
      const post = port.postMessage.bind(port);
      port.postMessage = (msg) => { onOut(pageId, msg); return post(msg); };
      // Registered before the lock client's own listeners, so the ledger is current when it acts.
      port.onMessage.addListener((msg) => {
        onIn(pageId, portGrants, msg);
        onReceive(pageId, msg);
      });
      port.onDisconnect.addListener(() => {
        for (const id of portGrants) grants.get(id).lost = true;
      });
      return port;
    };
  }

  // Rule 1 as the page must apply it at `now`: the grant is this page's, not lost, and proven less
  // than L - delta ago on both clocks. Returns null when valid, else the reason.
  function invalidReason(grantId, pageId, { L, delta }) {
    const g = grants.get(grantId);
    if (!g) return `unknown grant ${grantId}`;
    if (g.pageId !== pageId) return `grant ${grantId} belongs to ${g.pageId}`;
    if (g.lost) return `grant ${grantId} was already lost`;
    const age = Math.max(clock.now() - g.proof.mono, clock.wall() - g.proof.wall);
    if (age >= L - delta) return `grant ${grantId} proven ${age} ms ago (>= L - delta)`;
    return null;
  }

  // The page's grants of `lock` the ledger still holds valid at `now`.
  function validGrants(pageId, lock, limits) {
    return [...grants.entries()]
      .filter(([id, g]) => g.pageId === pageId && g.lock === lock && invalidReason(id, pageId, limits) === null)
      .map(([id, g]) => ({ grantId: id, instanceId: g.instanceId }));
  }
  const validDataGrants = (pageId, limits) => validGrants(pageId, 'data', limits);

  return {
    attach, invalidReason, validGrants, validDataGrants, denies,
    owner: (grantId) => (grants.get(grantId) ? grants.get(grantId).pageId : null),
  };
}
