// Direct links with a fake relay and a fake WebRTC: order during the switch, fallback, the facade.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { connect } from '../connect.js';

const sleep = ms => new Promise(r => setTimeout(r, ms));

// Relay: everything arrives after `delay` ms, in order
function makeRelay(delay = 15) {
  const all = []; let next = 0, relayed = 0;
  const later = f => setTimeout(f, delay);
  const members = () => all.filter(x => !x.gone).map(x => ({ peer: x.c.peer }));
  const tell = () => { const m = members(); for (const x of all) if (!x.gone) later(() => { x.c.members = m; if (x.o.members) x.o.members(m, m[0].peer); }); };
  const connect = o => {
    const x = { o, gone: false };
    const to = (t, f) => { relayed++; for (const y of all) if (!y.gone && y !== x && (!t || y.c.peer === t)) later(() => f(y)); };
    x.c = { peer: ++next, host: 0, members: [], sent: 0, received: 0,
      send: (data, t) => to(t, y => y.o.msg && y.o.msg(x.c.peer, JSON.parse(JSON.stringify(data)))),
      sendBin: (b, t) => to(t, y => y.o.bin && y.o.bin(x.c.peer, b.slice())),
      close: () => { x.gone = true; tell(); } };
    all.push(x);
    later(() => { if (o.joined) o.joined(x.c); tell(); });
    return x.c;
  };
  return { connect, count: () => relayed };
}

// WebRTC: two ends find each other by the number in "sdp", the channels open shortly after the answer
function makeRTC(opts = {}) {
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

async function pair(RTC, relay) {
  const got = { a: [], b: [] };
  const a = connect({ connect: relay.connect, RTC, stun: [], msg: (f, d) => got.a.push(d.i), bin: (f, b) => got.a.push(b[0]) });
  const b = connect({ connect: relay.connect, RTC, stun: [], msg: (f, d) => got.b.push(d.i), bin: (f, b) => got.b.push(b[0]) });
  await sleep(40);
  return { a, b, got };
}

test('switches to the direct link, no message overtakes an older one', async () => {
  const relay = makeRelay();
  const { a, b, got } = await pair(makeRTC(), relay);
  for (let i = 0; i < 120; i++) {                           // keeps running during the whole switch
    if (i % 3) a.send({ i }); else a.sendBin(new Uint8Array([i]));
    b.send({ i });
    await sleep(2);
  }
  await sleep(200);
  const all = Array.from({ length: 120 }, (_, i) => i);
  assert.deepEqual(got.b, all);
  assert.deepEqual(got.a, all);
  assert.equal(a.direct(b.peer), true);
  assert.deepEqual(a.paths(), { direct: 1, relay: 0, lan: 0 });
  const before = relay.count();
  for (let i = 0; i < 10; i++) a.send({ i });
  await sleep(50);
  assert.equal(relay.count(), before, 'after the switch nothing goes via the relay');
});

test('without WebRTC, and when the link never stands, everything goes via the relay', async () => {
  for (const RTC of [null, makeRTC({ never: true })]) {
    const { a, b, got } = await pair(RTC, makeRelay());
    for (let i = 0; i < 30; i++) a.send({ i });
    await sleep(80);
    assert.deepEqual(got.b, Array.from({ length: 30 }, (_, i) => i));
    assert.equal(a.direct(b.peer), false);
  }
});

test('when the link breaks, it continues via the relay', async () => {
  const RTC = makeRTC();
  const { a, b, got } = await pair(RTC, makeRelay());
  await sleep(150);
  assert.equal(a.direct(b.peer), true);
  for (const pc of RTC.reg.values()) if (pc.dc) pc.dc.close();   // WiFi gone
  assert.equal(a.direct(b.peer), false);
  for (let i = 0; i < 10; i++) a.send({ i });
  await sleep(60);
  assert.deepEqual(got.b, Array.from({ length: 10 }, (_, i) => i));
});

test('direct: false keeps everything on the relay and still offers direct() and paths()', async () => {
  const relay = makeRelay(), got = [];
  const a = connect({ connect: relay.connect, RTC: makeRTC(), direct: false });
  const b = connect({ connect: relay.connect, RTC: makeRTC(), direct: false, msg: (f, d) => got.push(d.i) });
  await sleep(40);
  for (let i = 0; i < 5; i++) a.send({ i });
  await sleep(40);
  assert.deepEqual(got, [0, 1, 2, 3, 4]);
  assert.equal(a.direct(b.peer), false);
  assert.deepEqual(a.paths(), { direct: 0, relay: 1, lan: 0 });
});

test('lan() tells a direct link inside the local network from one across the internet', async () => {
  for (const [way, lan] of [['host', 1], ['srflx', 0]]) {
    const relay = makeRelay(), RTC = makeRTC({ way });
    const a = connect({ connect: relay.connect, RTC }), b = connect({ connect: relay.connect, RTC });
    await sleep(300);
    assert.equal(a.direct(b.peer), true, way);
    assert.equal(a.lan(b.peer), lan === 1, way);
    assert.deepEqual(a.paths(), { direct: 1, relay: 0, lan }, way);
    a.close(); b.close();
  }
});

test('info() describes a link for troubleshooting', async () => {
  const relay = makeRelay(), RTC = makeRTC({ way: 'srflx' });
  const a = connect({ connect: relay.connect, RTC }), b = connect({ connect: relay.connect, RTC });
  await sleep(300);
  const i = await a.info(b.peer);
  assert.equal(i.state, 'direct');
  assert.equal(i.lan, false);
  assert.deepEqual(i.mine, { host: 1, mdns: 1 });
  assert.deepEqual(i.theirs, { host: 1, mdns: 1 });
  assert.deepEqual(i.pair.local, { type: 'srflx', protocol: 'udp', address: '' });
  assert.equal(i.pair.rtt, 0.004);
  const off = connect({ connect: makeRelay().connect, RTC, direct: false });
  assert.equal((await off.info(1)).why, 'direct: false');
  a.close(); b.close(); off.close();
});

test('a long message goes over the direct channel in parts and arrives whole, in order', async () => {
  const relay = makeRelay(), RTC = makeRTC(), got = [];
  const a = connect({ connect: relay.connect, RTC, part: 1000 });
  const b = connect({ connect: relay.connect, RTC, msg: (f, d) => got.push(d) });
  await sleep(300);
  assert.equal(a.direct(b.peer), true);
  const before = relay.count(), big = { k: 'w', s: 'x'.repeat(5500) };
  a.send({ k: 1 }); a.send(big); a.send({ k: 2 });
  await sleep(100);
  assert.deepEqual(got, [{ k: 1 }, big, { k: 2 }]);
  assert.equal(relay.count(), before);
  a.close(); b.close();
});

test('extra fields of the relay connection, like num, show through', async () => {
  const relay = makeRelay();
  const base = o => Object.assign(relay.connect(o), { num: 7 });
  const a = connect({ connect: base, RTC: makeRTC() });
  assert.equal(a.num, 7);
  a.close();
});
