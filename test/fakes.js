// Test fakes: a relay and WebRTC, no network.

export const sleep = ms => new Promise(r => setTimeout(r, ms));

// Relay: everything arrives after `delay` ms, in order. Rooms by o.room (none: one room for all).
// tap (an attacking relay, binary messages only): up(x, bytes, to) and down(y, from, bytes) return the bytes to pass
// on, other bytes, or null to drop them; they may be async, the order per member stays. relay.inject(y, from, bytes)
// hands bytes to y as if `from` sent them. relay.hide(peer): the others stop seeing it as a member, but it still
// gets everything sent to the room (a relay that lets a member listen on after it "left").
export function makeRelay(opts = {}) {
  const delay = typeof opts === 'number' ? opts : opts.delay || 15, tap = opts.tap;
  const all = [], wire = []; let next = 0, relayed = 0;
  const later = f => setTimeout(f, delay);
  const inRoom = (x, room) => !x.gone && x.o.room === room;
  const members = room => all.filter(x => inRoom(x, room) && !x.hidden).map(x => ({ peer: x.c.peer, name: x.o.name || 'Player', num: x.num }));
  const tell = room => { const m = members(room); for (const x of all) if (inRoom(x, room) && !x.hidden) later(() => { x.c.members = m; if (x.o.members) x.o.members(m, m.length ? m[0].peer : 0); }); };
  const give = (y, from, b) => later(() => { if (!y.gone && y.o.bin) y.o.bin(from, b.slice()); });
  const connect = o => {
    const x = { o, gone: false, hidden: false, up: Promise.resolve(), down: Promise.resolve() };
    x.num = all.filter(y => y.o.room === o.room).length + 1;
    const others = t => all.filter(y => inRoom(y, o.room) && y !== x && (!t || y.c.peer === t));
    const to = (t, f) => { relayed++; for (const y of others(t)) later(() => f(y)); };
    const binTo = (b, t) => {
      relayed++;
      wire.push(b.slice());
      for (const y of others(t)) {
        if (!tap) { give(y, x.c.peer, b); continue; }
        y.down = y.down.then(() => tap.down(y, x.c.peer, b.slice())).then(r => { if (r) give(y, x.c.peer, r); }).catch(() => {});
      }
    };
    x.c = { peer: ++next, host: 0, num: x.num, members: [], sent: 0, received: 0,
      send: (data, t) => { const s = JSON.stringify(data); to(t, y => y.o.msg && y.o.msg(x.c.peer, JSON.parse(s))); },   // the state at the call, like relay.js
      sendBin: (b, t) => {
        const copy = b.slice();
        if (!tap) { binTo(copy, t); return; }
        x.up = x.up.then(() => tap.up(x, copy, t)).then(r => { if (r) binTo(r, t); }).catch(() => {});
      },
      close: () => { x.gone = true; tell(o.room); } };
    all.push(x);
    later(() => { if (o.joined) o.joined(x.c); tell(o.room); });
    return x.c;
  };
  const find = peer => all.find(x => x.c.peer === peer);
  return {
    connect, count: () => relayed, wire, rooms: () => new Set(all.map(x => x.o.room)), member: find,
    inject: (y, from, b) => { y.down = y.down.then(() => give(y, from, b)); },
    hide: peer => { const x = find(peer); x.hidden = true; tell(x.o.room); },
  };
}

// WebRTC: two ends find each other by the number in "sdp", the channels open shortly after the answer
export function makeRTC(opts = {}) {
  const reg = new Map(); let n = 0;
  class DC {
    constructor() { this.readyState = 'connecting'; }
    open() { this.readyState = 'open'; if (this.onopen) this.onopen(); }
    send(x) {
      if (this.readyState !== 'open') throw new Error('closed');
      const p = this.peer, d = typeof x === 'string' ? x : x.buffer.slice(x.byteOffset, x.byteOffset + x.byteLength);
      setTimeout(() => { if (p.readyState === 'open' && p.onmessage) p.onmessage({ data: d }); }, 1);
    }
    close() { for (const d of [this, this.peer]) if (d && d.readyState !== 'closed') { d.readyState = 'closed'; if (d.onclose) d.onclose(); } }
  }
  class PC {
    constructor() { this.id = ++n; reg.set(this.id, this); this.connectionState = 'new'; this.remoteDescription = null; }
    createDataChannel() { return (this.dc = new DC()); }
    async createOffer() { return { type: 'offer', sdp: 'pc' + this.id }; }
    async createAnswer() { return { type: 'answer', sdp: 'pc' + this.id }; }
    async setLocalDescription(d) { this.localDescription = d; setTimeout(() => this.onicecandidate && this.onicecandidate({ candidate: { candidate: `candidate:${this.id} 1 udp 1 ab12.local 5000 typ host` } }), 0); }
    async setRemoteDescription(d) {
      this.remoteDescription = d;
      if (d.type !== 'answer' || opts.never) return;
      const other = reg.get(+d.sdp.slice(2)), theirs = new DC();
      this.dc.peer = theirs; theirs.peer = this.dc; other.dc = theirs;
      other.ondatachannel({ channel: theirs });
      setTimeout(() => { this.dc.open(); theirs.open(); }, 30);
    }
    async addIceCandidate() {}
    async getStats() {   // opts.way: the type of the local candidate the link took ('host' = local network)
      if (!opts.way) throw new Error('no stats');
      return new Map([['t', { type: 'transport', selectedCandidatePairId: 'p' }], ['p', { type: 'candidate-pair', localCandidateId: 'l', remoteCandidateId: 'r', currentRoundTripTime: 0.004 }],
        ['l', { type: 'local-candidate', candidateType: opts.way, protocol: 'udp', address: '' }], ['r', { type: 'remote-candidate', candidateType: 'host', protocol: 'udp', address: '' }]]);
    }
    close() { this.connectionState = 'closed'; if (this.dc) this.dc.close(); }
  }
  PC.reg = reg;
  return PC;
}
