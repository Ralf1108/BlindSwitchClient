// BlindSwitchClient – direct.js: direct WebRTC links next to the relay. Knows nothing about any game.
//
// The relay stays the meeting point and the fallback: through it the devices find each other and exchange what WebRTC
// needs to connect. Then every pair in the room opens a direct link (one data channel, reliable and ordered, just like
// the relay). Once it stands, messages between those two go direct, otherwise via the relay as before. In the same WiFi
// they never leave the house. connectDirect() has the same interface as connect() in relay.js.
//
// o: like relay.js connect(), plus
//   connect  the relay connection, required (normally connect from relay.js)
//   stun     list of STUN servers (default STUN, [] = direct only within the same network)
//   RTC      RTCPeerConnection (default: the browser's; without it everything goes via the relay)
//   wait     ms a partner gets to confirm the switch to the direct link (default 4000)
// Result: like relay.js connect(), plus direct(peer) (is this partner direct?), lan(peer) (direct inside the local network?)
// and paths() ({ direct, relay, lan }: partners per way; lan counts the direct ones that stay inside the local network).
//
// Order during the switch: once the channel is open, each side sends "go" via the relay and holds back further messages
// to that partner. When "go" arrives, the partner has handled everything sent before it via the relay and answers "ok" on
// the new channel. Only then the held-back messages go out directly. So no message overtakes an older one.
// If the link breaks, it continues via the relay (no new attempt for that pair).

export const STUN = ['stun:stun.l.google.com:19302', 'stun:stun.cloudflare.com:3478'];
const TAG = '$rtc';                                         // marks this module's own messages on the relay

export function connectDirect(o) {
  const RTC = o.RTC === undefined ? globalThis.RTCPeerConnection : o.RTC;
  const stun = o.stun || STUN, wait = o.wait || 4000;
  const links = new Map();                                  // partner -> { pc, dc, state: 'relay' | 'wait' | 'direct', queue, ice, okDue, timer, dead }
  let closed = false, extraSent = 0, extraRecv = 0;

  const r = o.connect({
    ...o,
    joined: () => { sync(r.members); if (o.joined) o.joined(c); },
    members: (list, host) => { sync(list); if (o.members) o.members(list, host); },
    msg: (from, data) => {
      if (data && typeof data === 'object' && data[TAG]) { signal(from, data[TAG]); return; }
      if (o.msg) o.msg(from, data);
    },
    closed: why => { closeAll(); if (o.closed) o.closed(why); },
  });

  const sig = (peer, m) => r.send({ [TAG]: m }, peer);

  // ---------- setup ----------
  function sync(list) {
    if (!RTC || closed || !r.peer) return;
    const now = new Set(list.map(m => m.peer).filter(p => p && p !== r.peer));
    for (const [peer, L] of links) if (!now.has(peer)) drop(L);
    for (const peer of now) if (!links.has(peer) && r.peer < peer) offer(make(peer));   // the lower peer number calls
  }

  function make(peer) {
    let pc;
    try { pc = new RTC({ iceServers: stun.length ? [{ urls: stun }] : [] }); } catch { return null; }
    const L = { peer, pc, dc: null, state: 'relay', queue: [], ice: [], okDue: false, timer: 0, dead: false };
    pc.onicecandidate = e => { if (e.candidate) sig(peer, { ice: e.candidate.toJSON ? e.candidate.toJSON() : e.candidate }); };
    pc.onconnectionstatechange = () => { if (pc.connectionState === 'failed' || pc.connectionState === 'closed') fallback(L); };
    pc.ondatachannel = e => wire(L, e.channel);
    links.set(peer, L);
    return L;
  }

  async function offer(L) {
    if (!L) return;
    try {
      wire(L, L.pc.createDataChannel('data'));
      await L.pc.setLocalDescription(await L.pc.createOffer());
      sig(L.peer, { sdp: desc(L.pc.localDescription) });
    } catch { fallback(L); }
  }

  const desc = d => ({ type: d.type, sdp: d.sdp });

  async function signal(from, m) {
    let L = links.get(from);
    if (!L && m.sdp && m.sdp.type === 'offer' && RTC && !closed) L = make(from);
    if (!L || L.dead) return;
    try {
      if (m.sdp) {
        await L.pc.setRemoteDescription(m.sdp);
        if (m.sdp.type === 'offer') { await L.pc.setLocalDescription(await L.pc.createAnswer()); sig(from, { sdp: desc(L.pc.localDescription) }); }
        for (const c of L.ice.splice(0)) await L.pc.addIceCandidate(c);
      } else if (m.ice) {
        if (L.pc.remoteDescription) await L.pc.addIceCandidate(m.ice); else L.ice.push(m.ice);
      } else if (m.go) {                                    // everything the partner sent before via the relay has arrived
        if (L.dc && L.dc.readyState === 'open') say(L, { ok: 1 }); else L.okDue = true;
      }
    } catch { /* a candidate does not fit: the others usually suffice */ }
  }

  // Which way did the direct link take? A local candidate of type 'host' means the packets stay inside the local
  // network (Wi-Fi/LAN); 'srflx'/'prflx' means they cross the internet (the address came from STUN).
  async function classify(L, tries = 3) {
    if (!L.pc || typeof L.pc.getStats !== 'function') return;
    try {
      const st = await L.pc.getStats(), all = [...st.values()];
      const tr = all.find(s => s.type === 'transport' && s.selectedCandidatePairId);
      const pair = tr ? st.get(tr.selectedCandidatePairId) : all.find(s => s.type === 'candidate-pair' && (s.selected || (s.nominated && s.state === 'succeeded')));
      const loc = pair && st.get(pair.localCandidateId);
      if (loc && loc.candidateType) { L.lan = loc.candidateType === 'host'; return; }
    } catch { /* no stats: unknown */ }
    if (tries > 1 && !L.dead && !closed) setTimeout(() => classify(L, tries - 1), 1000);
  }
  function wire(L, dc) {
    L.dc = dc;
    dc.binaryType = 'arraybuffer';
    dc.onopen = () => {
      if (L.dead || closed) return;
      L.state = 'wait';
      sig(L.peer, { go: 1 });
      if (L.okDue) { L.okDue = false; say(L, { ok: 1 }); }
      L.timer = setTimeout(() => { if (L.state === 'wait') fallback(L); }, wait);
    };
    dc.onclose = () => fallback(L);
    dc.onmessage = e => {
      if (typeof e.data === 'string') {
        extraRecv += e.data.length;
        let m; try { m = JSON.parse(e.data); } catch { return; }
        if (m && typeof m === 'object' && m[TAG]) {
          if (m[TAG].ok && L.state === 'wait') { clearTimeout(L.timer); L.state = 'direct'; flush(L); classify(L); }
          return;
        }
        if (o.msg) o.msg(L.peer, m);
      } else {
        const b = new Uint8Array(e.data);
        extraRecv += b.length;
        if (o.bin) o.bin(L.peer, b);
      }
    };
  }

  const say = (L, m) => { try { L.dc.send(JSON.stringify({ [TAG]: m })); } catch { /* channel already closed */ } };

  // ---------- sending ----------
  function out(L, item) {                                   // item: { data } or { bytes }
    if (L.state === 'wait') { L.queue.push(item); return; }
    if (L.state === 'direct') {
      try {
        if (item.bytes) { L.dc.send(item.bytes); extraSent += item.bytes.length; }
        else { const s = JSON.stringify(item.data); L.dc.send(s); extraSent += s.length; }
        return;
      } catch { fallback(L); }
    }
    viaRelay(item, L.peer);
  }
  const viaRelay = (item, to) => { if (item.bytes) r.sendBin(item.bytes, to); else r.send(item.data, to); };
  function flush(L) { for (const item of L.queue.splice(0)) out(L, item); }

  function fallback(L) {
    if (L.dead) return;
    L.dead = true; clearTimeout(L.timer);
    L.state = 'relay';
    flush(L);
    try { L.pc.close(); } catch { /* already closed */ }
  }
  function drop(L) { fallback(L); links.delete(L.peer); }
  function closeAll() { closed = true; for (const L of [...links.values()]) drop(L); }

  const others = () => r.members.map(m => m.peer).filter(p => p && p !== r.peer);
  // To everybody: as long as nobody is direct, one message to the relay is enough. Otherwise one per partner.
  function each(item, to) {
    if (to) { const L = links.get(to); if (L) out(L, item); else viaRelay(item, to); return; }
    const all = others();
    if (!all.some(p => { const L = links.get(p); return L && L.state !== 'relay'; })) { viaRelay(item, 0); return; }
    for (const p of all) { const L = links.get(p); if (L) out(L, item); else viaRelay(item, p); }
  }

  const c = {
    get peer() { return r.peer; }, get host() { return r.host; }, get members() { return r.members; },
    get sent() { return r.sent + extraSent; }, get received() { return r.received + extraRecv; },
    send: (data, to) => each({ data }, to),
    sendBin: (bytes, to) => each({ bytes }, to),
    close: () => { closeAll(); r.close(); },
    direct: peer => (links.get(peer) || {}).state === 'direct',
    lan: peer => c.direct(peer) && links.get(peer).lan === true,
    paths: () => { const all = others(), direct = all.filter(p => c.direct(p)).length; return { direct, relay: all.length - direct, lan: all.filter(p => c.lan(p)).length }; },
  };
  return c;
}
