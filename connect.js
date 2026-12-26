// BlindSwitchClient – connect.js: the facade. One call, the best way is chosen automatically:
//   1. direct within the same network (WebRTC, local addresses)
//   2. direct over the internet (WebRTC, the address seen from outside comes from a STUN server)
//   3. via the BlindSwitch relay (always works; also used to meet and to set up 1 and 2)
// Messages flow via the relay at once; as soon as a direct link stands, they switch over without losing or reordering anything.
//
// connect(o): o = { url, room, name, status, joined, members, msg, bin, closed } (see relay.js), plus optional
//   direct: false  relay only        stun: [...]  own STUN list, [] = direct only within the same network
//   connect: fn    another relay connection with the interface of relay.js (tests, other transports)
//   password: '…'  end-to-end encryption (secure.js): room name and password make the room, the relay reads nothing;
//                  callback safety(code) and c.safetyCode: the safety code the players can compare
//   retry: true    keeps trying to enter the room and comes back after a lost connection (below: connectRetry);
//                  callback lost(why) when it is lost, joined(c, true) when it is back, closed(why) only when it is over
// Result c: { peer, host, members, sent, received, send(data, to), sendBin(bytes, to), close(), direct(peer), lan(peer), paths(), info(peer),
//   way(peer): 'lan' | 'internet' | 'relay', ways(): { way, lan, internet, relay } for everybody }

import { connect as relay, roomId, sha256, checkProof, solveProof, callGame } from './relay.js';
import { connectDirect, STUN } from './direct.js';
import { connectSecure, roomSecrets, cleanRoomName, ROUNDS } from './secure.js';

export const VERSION = '1.9.0';
export { roomId, sha256, checkProof, solveProof, STUN, relay, connectDirect, connectSecure, roomSecrets, cleanRoomName, ROUNDS };

export function connect(o) {
  return withWays(o.retry ? connectRetry(o, once) : once(o));
}
// How the messages travel, as fixed values a game only has to translate.
function withWays(c) {
  c.way = peer => (c.lan(peer) ? 'lan' : c.direct(peer) ? 'internet' : 'relay');
  c.ways = () => {                                                        // way: '' alone or not connected, 'mixed' if not all travel the same way
    const p = c.paths(), n = { lan: p.lan, internet: p.direct - p.lan, relay: p.relay };
    const used = Object.keys(n).filter(k => n[k]);
    return { way: used.length > 1 ? 'mixed' : used[0] || '', ...n };
  };
  return c;
}
const once = o => (o.password ? connectSecure(o, plain) : plain(o));

// ---------- Connecting again (option retry) ----------
// o.retry: true, or { first, again, waits, idle } with
//   first: ms to try to enter for the first time (default 150000: a sleeping relay may refuse connections for a while)
//   again: ms to try to come back after a lost connection (default 600000; Infinity: for ever)
//   waits: ms before each attempt, the last one repeats (default 1, 2, 4, 8, 15, 30 s; at most 5 s before the first time in the room); up to a second is added at
//          random, so that not all players come at the same moment after a restart of the relay
//   patience: ms to wait for the first word of the relay before trying anew, at once (default 10000, 5000 more each time
//          in a row up to 30000). A connection that begins while the relay wakes up can hang for ever, and a browser
//          opens only one WebSocket at a time to an address, so it would hold up all others.
//   idle:  false: a room the relay closed because nobody used it (code idle) stays closed
// The result stays the same object over all attempts. While there is no connection peer is 0, members is empty and
// send() drops the message, like a network that is down. The relay gives a new peer id to who comes back.
const FIRST = ['connect', 'lost', 'restart'];                             // worth another try before the first time in the room
const SLOW = ['full', 'busy', 'rate-limited', 'banned'];                  // these take a while: 30 s at least
const BACK = [...FIRST, ...SLOW, 'idle', 'expired'];                      // worth another try after it; anything else is a bug
const FIRST_WAIT = 5000, SLOW_WAIT = 30000, ENTERING = 60000, STABLE = 10000;

function connectRetry(o, open) {
  const { first = 150000, again = 600000, waits = [1000, 2000, 4000, 8000, 15000, 30000], patience = 10000, idle = true } = o.retry === true ? {} : o.retry;
  let cur = null, attempt = 0, closed = false, been = false, inside = false, since = 0;
  let tries = 0, silent = 0, until = Date.now() + first, waitTimer = 0, endTimer = 0, sent = 0, received = 0;
  let last = { code: 'connect', message: 'Could not reach the multiplayer server' };
  const up = () => (inside && cur ? cur : null);
  const relayed = () => ({ direct: 0, relay: 0, lan: 0 });

  const c = {
    get peer() { return up() ? cur.peer : 0; }, get host() { return up() ? cur.host : 0; }, get num() { return up() ? cur.num : 0; },
    get maxMembers() { return (up() && cur.maxMembers) || 0; },
    get members() { return up() ? cur.members : []; },
    get sent() { return sent + (cur ? cur.sent : 0); }, get received() { return received + (cur ? cur.received : 0); },
    get safetyCode() { return (up() && cur.safetyCode) || ''; }, get encrypted() { return !!o.password; },
    get room() { return o.password ? cleanRoomName(o.room) : o.room; },
    get rejected() { return (cur && cur.rejected) || 0; }, get replayed() { return (cur && cur.replayed) || 0; },
    /** true: the connection was lost and comes back by itself, if it can */
    get retrying() { return been && !inside && !closed; },
    send: (data, to) => { if (up()) cur.send(data, to); },
    sendBin: (bytes, to) => { if (up()) cur.sendBin(bytes, to); },
    direct: peer => !!up() && cur.direct(peer),
    lan: peer => !!up() && cur.lan(peer),
    paths: () => (up() ? cur.paths() : relayed()),
    info: peer => (up() ? cur.info(peer) : Promise.resolve({ state: 'relay', why: 'not connected' })),
    ready: peer => !!up() && (cur.ready ? cur.ready(peer) : cur.members.some(m => m.peer === peer)),
    close: () => { if (!closed) stop(); },
  };

  const wake = () => { if (waitTimer) start(); };                         // the device is online again: do not wait any longer
  if (globalThis.addEventListener) globalThis.addEventListener('online', wake);

  function drop() {                                                       // forget this attempt, nothing of it counts any more
    attempt++; inside = false;
    const old = cur; cur = null;
    if (old) { sent += old.sent; received += old.received; }
    return old;
  }
  function stop() {
    closed = true;
    clearTimeout(waitTimer); clearTimeout(endTimer);
    if (globalThis.removeEventListener) globalThis.removeEventListener('online', wake);
    const old = drop(); if (old) old.close();
  }
  function finish(why) { stop(); if (o.closed) o.closed(why); }
  function limit(ms) {                                                    // ends the attempts, also one that hangs
    clearTimeout(endTimer);
    if (ms < 2 ** 31) endTimer = setTimeout(() => finish(last), Math.max(0, ms));   // longer (Infinity): never
  }

  function start() {
    clearTimeout(waitTimer); waitTimer = 0;
    const n = ++attempt, mine = () => n === attempt && !closed;
    const inner = open({
      ...o, retry: undefined, patience: Math.min(patience + silent * patience / 2, Math.max(patience, 30000)),
      status: (code, ...more) => {
        if (!mine()) return;
        if (code === 'enter') { silent = 0; limit(Math.max(until - Date.now(), ENTERING)); }   // the relay answered: time for its puzzle
        if (o.status) o.status(code, ...more);
      },
      joined: () => {
        if (!mine()) return;
        const back = been;
        clearTimeout(endTimer);
        inside = been = true; since = Date.now();
        if (o.joined) o.joined(c, back);
      },
      members: (list, host) => { if (mine() && o.members) o.members(list, host); },
      msg: (from, data) => { if (mine() && o.msg) o.msg(from, data); },
      bin: (from, bytes) => { if (mine() && o.bin) o.bin(from, bytes); },
      safety: code => { if (mine() && o.safety) o.safety(code); },
      closed: why => { if (mine()) ended(why); },
    });
    if (mine()) cur = inner; else inner.close();                          // closed by the game in a callback meanwhile
  }

  function ended(why) {
    const was = inside;
    drop();
    if (!(been ? BACK : FIRST).includes(why.code) || (why.code === 'idle' && !idle)) { finish(why); return; }
    last = why;
    if (was) {
      if (Date.now() - since > STABLE) tries = 0;                         // a connection that breaks at once does not start over
      until = Date.now() + again;
      limit(again);
    }
    if (why.silent) { silent++; waitTimer = setTimeout(start, 0); return; }   // it waited long enough
    let ms = waits[Math.min(tries++, waits.length - 1)];
    if (!been) ms = Math.min(ms, FIRST_WAIT);                             // somebody sits there and waits for the relay to wake up
    ms += Math.random() * Math.min(1000, ms);
    if (SLOW.includes(why.code)) ms = Math.max(ms, SLOW_WAIT);
    if (Date.now() + ms > until) { finish(why); return; }
    limit(until - Date.now());
    waitTimer = setTimeout(start, ms);
    if (was) callGame(o.lost, why);
  }

  limit(first);
  start();
  return c;
}

// Without encryption: relay only, or relay plus direct links.
function plain(o) {
  const base = o.connect || relay;
  const rtc = o.RTC === undefined ? globalThis.RTCPeerConnection : o.RTC;
  if (o.direct === false || !rtc) {                         // no WebRTC: plain relay, with the same extras
    const c = base(o);
    c.direct = () => false;
    c.lan = () => false;
    c.info = async () => ({ state: 'relay', why: o.direct === false ? 'direct: false' : 'no WebRTC in this browser' });
    c.paths = () => { const n = c.members.filter(m => m.peer && m.peer !== c.peer).length; return { direct: 0, relay: n, lan: 0 }; };
    return c;
  }
  return connectDirect({ ...o, connect: base });
}
