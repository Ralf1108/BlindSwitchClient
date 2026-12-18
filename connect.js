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
// Result c: { peer, host, members, sent, received, send(data, to), sendBin(bytes, to), close(), direct(peer), lan(peer), paths(), info(peer) }

import { connect as relay, roomId, sha256, checkProof, solveProof } from './relay.js';
import { connectDirect, STUN } from './direct.js';
import { connectSecure, roomSecrets, cleanRoomName, ROUNDS } from './secure.js';

export const VERSION = '1.6.0';
export { roomId, sha256, checkProof, solveProof, STUN, relay, connectDirect, connectSecure, roomSecrets, cleanRoomName, ROUNDS };

export function connect(o) {
  return o.password ? connectSecure(o, plain) : plain(o);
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
