// chrome.runtime port double (connect / onConnect / Port) shared by every simulated context.
// Imitates the real-browser behaviour that the store's lock and event handling rely on:
//  - messages are JSON-cloned and handed to the peer only through clock.deliver, so a frozen
//    context holds them ('port-message') and the disconnect event ('port-disconnect') in order;
//  - the side that calls disconnect() never receives its own onDisconnect;
//  - an end only becomes "disconnected" (postMessage throws) once it has been notified or has
//    disconnected itself, like Chrome.
// Connecting while no background is registered calls onWake once; the pending ports are
// established when the background registers onConnect.
// Listener exceptions are isolated per listener (like Chrome) and reported to clock.errors; they
// never abort the other listeners or reject clock.flush(). delayMessages / delayDisconnect accept
// Infinity: that lane never delivers again (order on a lane is kept, so nothing overtakes it).

const DEFAULT_URL = 'chrome-extension://lithium-test/newtab.html';
const EXTENSION_ID = 'lithium-test';

function clone(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

function createEvent() {
  const listeners = [];
  return {
    addListener(fn) { if (!listeners.includes(fn)) listeners.push(fn); },
    removeListener(fn) {
      const i = listeners.indexOf(fn);
      if (i >= 0) listeners.splice(i, 1);
    },
    hasListener: (fn) => listeners.includes(fn),
    // Internal: snapshot so a listener removing itself does not skip the next one.
    list: () => listeners.slice(),
    clear() { listeners.length = 0; },
  };
}

const DIRECTIONS = ['toPage', 'toBackground'];

// Calls every listener with its own try/catch: one throwing listener must not skip the next.
function callEach(clock, ctxId, source, fns, ...args) {
  for (const fn of fns) {
    try {
      fn(...args);
    } catch (err) {
      clock.reportError(ctxId, source, err);
    }
  }
}

function assertDirection(dir) {
  if (!DIRECTIONS.includes(dir)) throw new Error(`runtimeDouble: unknown direction ${dir}`);
}

export function createRuntime({ clock } = {}) {
  if (!clock) throw new Error('createRuntime: clock is required');

  const links = new Set(); // every live link: { pageCtx, bgCtx, state, ends, queued, name, ... }
  const bgConnect = createEvent();
  let bgCtx = null; // ctx that registered onConnect (null: no background)
  let waking = false; // onWake already fired for the current (dead) background
  const wakeCallbacks = [];

  const messageDelay = { toPage: 0, toBackground: 0 };
  const messageDrops = { toPage: 0, toBackground: 0 };
  const disconnectDelays = new Map(); // pageCtx -> ms (events toward the background)
  const invalidated = new Set();
  let connectError = null;
  const tabIds = new Map();

  function tabIdFor(ctxId) {
    if (!tabIds.has(ctxId)) tabIds.set(ctxId, tabIds.size + 1);
    return tabIds.get(ctxId);
  }

  // Runs fn after the direction's message delay (+ extra), never before anything already
  // scheduled on the same link and direction: a port preserves order between its messages
  // and its disconnect event, whatever delays were configured in between.
  function schedule(link, dir, extra, fn) {
    const lane = link.lanes[dir];
    const delay = Math.max(0, messageDelay[dir] + extra);
    const due = Math.max(clock.now() + delay, lane.lastDue);
    if (due === Infinity) {
      lane.lastDue = Infinity; // "never": this lane is closed for good
      return;
    }
    if (due <= clock.now() && lane.pending === 0) {
      fn();
      return;
    }
    lane.lastDue = due;
    lane.pending += 1;
    clock.setTimeout(() => {
      lane.pending -= 1;
      fn();
    }, due - clock.now());
  }

  function makeEnd(link, side, sender) {
    const end = {
      side, // 'page' | 'background'
      disconnected: false,
      onMessage: createEvent(),
      onDisconnect: createEvent(),
    };
    end.port = {
      name: link.name,
      sender,
      onMessage: {
        addListener: end.onMessage.addListener,
        removeListener: end.onMessage.removeListener,
        hasListener: end.onMessage.hasListener,
      },
      onDisconnect: {
        addListener: end.onDisconnect.addListener,
        removeListener: end.onDisconnect.removeListener,
        hasListener: end.onDisconnect.hasListener,
      },
      postMessage(message) {
        if (end.disconnected) throw new Error('Attempting to use a disconnected port object');
        post(link, end, message);
      },
      disconnect() {
        if (end.disconnected) return;
        end.disconnected = true;
        closeLink(link, end);
      },
    };
    return end;
  }

  function peerOf(link, end) {
    return end === link.ends.page ? link.ends.background : link.ends.page;
  }

  function ctxOf(link, end) {
    return end.side === 'page' ? link.pageCtx : link.bgCtx;
  }

  function post(link, from, message) {
    if (link.state === 'closed') return;
    const dir = from.side === 'page' ? 'toBackground' : 'toPage';
    const payload = clone(message);
    if (messageDrops[dir] > 0) {
      messageDrops[dir] -= 1;
      return;
    }
    if (link.state === 'pending') {
      link.queued.push({ dir, payload });
      return;
    }
    sendMessage(link, dir, payload);
  }

  function sendMessage(link, dir, payload) {
    const to = dir === 'toPage' ? link.ends.page : link.ends.background;
    schedule(link, dir, 0, () => {
      clock.deliver(ctxOf(link, to), 'port-message', () => {
        if (to.disconnected) return;
        callEach(clock, ctxOf(link, to), 'port-listener', to.onMessage.list(), clone(payload), to.port);
      });
    });
  }

  function deliverDisconnect(link, to) {
    const run = () => {
      clock.deliver(ctxOf(link, to), 'port-disconnect', () => {
        if (to.disconnected) return;
        to.disconnected = true;
        callEach(clock, ctxOf(link, to), 'port-listener', to.onDisconnect.list(), to.port);
      });
    };
    // delayDisconnect only postpones the page -> background direction, on top of message delay.
    const dir = to.side === 'background' ? 'toBackground' : 'toPage';
    schedule(link, dir, dir === 'toBackground' ? disconnectDelays.get(link.pageCtx) || 0 : 0, run);
  }

  function closeLink(link, initiator) {
    if (link.state === 'closed') return;
    const wasPending = link.state === 'pending';
    link.state = 'closed';
    links.delete(link);
    if (wasPending) return;
    deliverDisconnect(link, peerOf(link, initiator));
  }

  function establish(link) {
    link.bgCtx = bgCtx;
    link.state = 'open';
    link.ends.background = makeEnd(link, 'background', link.bgSender);
    const bgEnd = link.ends.background;
    clock.deliver(link.bgCtx, 'port-connect', () => {
      if (bgEnd.disconnected) return;
      callEach(clock, link.bgCtx, 'port-listener', bgConnect.list(), bgEnd.port);
    });
    for (const q of link.queued) sendMessage(link, q.dir, q.payload);
    link.queued = [];
  }

  function pageApi(ctxId, { incognito = false, url = DEFAULT_URL } = {}) {
    return {
      connect({ name } = {}) {
        if (connectError) throw connectError;
        if (invalidated.has(ctxId)) throw new Error('Extension context invalidated.');
        const link = {
          name: name ?? '',
          pageCtx: ctxId,
          bgCtx: null,
          state: 'pending',
          queued: [],
          ends: {},
          lanes: {
            toPage: { lastDue: 0, pending: 0 },
            toBackground: { lastDue: 0, pending: 0 },
          },
          bgSender: {
            id: EXTENSION_ID,
            url,
            tab: { id: tabIdFor(ctxId), incognito },
          },
        };
        link.ends.page = makeEnd(link, 'page', undefined);
        links.add(link);
        if (bgCtx !== null) {
          establish(link);
        } else if (!waking) {
          waking = true;
          for (const cb of wakeCallbacks.slice()) cb();
        }
        return link.ends.page.port;
      },
    };
  }

  function backgroundApi(ctxId) {
    return {
      onConnect: {
        addListener(fn) {
          bgConnect.addListener(fn);
          if (bgCtx === null) bgCtx = ctxId;
          for (const link of [...links]) {
            if (link.state === 'pending') establish(link);
          }
        },
        removeListener: bgConnect.removeListener,
        hasListener: bgConnect.hasListener,
      },
    };
  }

  return {
    pageApi,
    backgroundApi,

    onWake(cb) { wakeCallbacks.push(cb); },

    // Background context dies: pages learn through onDisconnect, the next connect wakes it again.
    killBackground() {
      for (const link of [...links]) {
        if (link.state !== 'open') continue;
        link.ends.background.disconnected = true;
        closeLink(link, link.ends.background);
      }
      bgConnect.clear();
      bgCtx = null;
      waking = false;
    },

    closePage(ctxId) {
      for (const link of [...links]) {
        if (link.pageCtx !== ctxId) continue;
        link.ends.page.disconnected = true;
        closeLink(link, link.ends.page);
      }
    },

    // The browser closes a page's ports itself (bfcache entry): the background is notified at once,
    // the page only gets its onDisconnect through clock.deliver (held while frozen, runs on thaw)
    // and its end stays usable until then, unlike closePage where the page is the initiator.
    evictPage(ctxId) {
      for (const link of [...links]) {
        if (link.pageCtx !== ctxId) continue;
        closeLink(link, link.ends.page); // notifies the background end only
        deliverDisconnect(link, link.ends.page);
      }
    },

    delayMessages(dir, ms) {
      assertDirection(dir);
      messageDelay[dir] = Number(ms) > 0 ? Number(ms) : 0;
    },
    dropNext(dir, n) {
      assertDirection(dir);
      messageDrops[dir] = n;
    },
    connectThrows(error) { connectError = error ?? null; },
    delayDisconnect(ctxId, ms) {
      if (Number(ms) > 0) disconnectDelays.set(ctxId, Number(ms));
      else disconnectDelays.delete(ctxId);
    },
    invalidateContext(ctxId) { invalidated.add(ctxId); },
  };
}
