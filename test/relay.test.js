// relay.js without a server: SHA-256, room id and the proof of work.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { connect, roomId, sha256, checkProof, solveProof, VERSION } from '../connect.js';

test('SHA-256, room id and proof of work', async () => {
  assert.equal(Buffer.from(sha256(new TextEncoder().encode('abc'))).toString('hex'), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  assert.match(roomId('Game', 'x'), /^[0-9a-f]{32}$/);
  assert.notEqual(roomId('Game', 'x'), roomId('Game', 'y'));
  const n = await new Promise(res => solveProof('00112233445566778899aabbccddeeff', 10, res));
  assert.ok(checkProof('00112233445566778899aabbccddeeff', 10, n));
  assert.ok(!checkProof('00112233445566778899aabbccddeeff', 30, n));
  assert.match(VERSION, /^\d+\.\d+\.\d+$/);
});

// ---------- the connection against a fake BlindSwitch (WebSocket replaced) ----------
import { connect as relayConnect, canPack, deflate, inflate } from '../relay.js';

// A tiny BlindSwitch: one room, forwards text messages as { type: 'msg', from, data } and binary [to][payload] as [from][payload].
function fakeServer() {
  const socks = []; let next = 0, frames = 0, bytes = 0;
  class WS {
    constructor() { this.readyState = 0; this.peer = ++next; socks.push(this); setTimeout(() => { this.readyState = 1; this.in({ type: 'welcome' }); }, 1); }
    in(m) { const d = typeof m === 'string' || m instanceof ArrayBuffer ? m : JSON.stringify(m); setTimeout(() => this.readyState === 1 && this.onmessage && this.onmessage({ data: d }), 1); }
    send(x) {
      frames++; bytes += x.length || x.byteLength;
      if (typeof x === 'string') {
        const m = JSON.parse(x);
        if (m.type === 'enter') { this.in({ type: 'joined', peer: this.peer, host: socks[0].peer, num: this.peer }); for (const s of socks) s.in({ type: 'members', host: socks[0].peer, members: socks.map(k => ({ peer: k.peer })) }); }
        else if (m.type === 'msg') for (const s of socks) if (s !== this && (!m.to || m.to === s.peer)) s.in({ type: 'msg', from: this.peer, data: m.data });
        return;
      }
      if (x.length > 16384) throw new Error('relay: message too large');
      const to = new DataView(x.buffer, x.byteOffset).getUint32(0);
      for (const s of socks) if (s !== this && (!to || to === s.peer)) { const b = new Uint8Array(x.length); b.set(x); new DataView(b.buffer).setUint32(0, this.peer); s.in(b.buffer); }
    }
    close() { this.readyState = 3; }
  }
  return { WS, stats: () => ({ frames, bytes }) };
}
async function pair(opts = {}) {
  const srv = fakeServer(), saved = globalThis.WebSocket; globalThis.WebSocket = srv.WS;
  const got = { a: [], b: [] };
  const mk = k => relayConnect({ url: 'ws://x', room: 'r', ...opts, msg: (f, d) => got[k].push(['msg', d]), bin: (f, b) => got[k].push(['bin', [...b]]) });
  const a = mk('a'), b = mk('b');
  globalThis.WebSocket = saved;
  await sleep(30);
  return { a, b, got, srv };
}
const sleep = ms => new Promise(r => setTimeout(r, ms));

test('retry: a connection the relay never answers is given up and tried anew at once', async () => {
  const saved = globalThis.WebSocket;
  for (const password of [undefined, 'p']) {
    const srv = fakeServer(), opened = []; let hang = 3;
    globalThis.WebSocket = class {                          // the first ones open but stay silent, like behind a proxy while the relay wakes up
      constructor(url) {
        if (!hang) return new srv.WS(url);
        hang--; this.readyState = 0; opened.push(this);
        setTimeout(() => { if (this.readyState === 0) this.readyState = 1; }, 1);
      }
      send() {} close() { this.readyState = 3; }
    };
    const log = [], t = Date.now();
    const c = connect({ url: 'ws://x', room: 'r', password, rounds: 1000, direct: false, retry: { first: 3000, patience: 40, waits: [5000] },
      joined: () => log.push('joined'), lost: () => log.push('lost'), closed: () => log.push('closed') });
    while (!log.length && Date.now() - t < 3000) await sleep(5);
    assert.deepEqual(log, ['joined']);
    assert.ok(Date.now() - t < 2000, 'without the pause of `waits`');
    assert.deepEqual(opened.map(w => w.readyState), [3, 3, 3], 'the silent ones are closed: a browser opens only one at a time');
    await sleep(100);
    assert.deepEqual(log, ['joined'], 'the time limit is off once the relay has answered'); assert.ok(c.peer);
    c.close();
  }
  globalThis.WebSocket = saved;
});

test('relay: text and binary arrive in the order sent, packed or not', async () => {
  assert.equal(canPack, true, 'Node has CompressionStream');
  const { a, b, got } = await pair();
  const long = { k: 'w', s: 'abc'.repeat(200) }, bin = new Uint8Array(400).fill(7);
  a.send({ t: 'start' }); a.sendBin(bin); a.send(long); a.sendBin(new Uint8Array([1, 2, 3])); a.send({ t: 'end' });
  await sleep(100);
  assert.deepEqual(got.b, [['msg', { t: 'start' }], ['bin', [...bin]], ['msg', long], ['bin', [1, 2, 3]], ['msg', { t: 'end' }]]);
  assert.equal(a.num, 1); assert.equal(b.num, 2);
  a.close(); b.close();
});

test('relay: long messages are packed and split under the 16 kB limit', async () => {
  const { a, b, got, srv } = await pair();
  let x = 1; const noise = () => (x = (x * 1103515245 + 12345) % 2147483648) % 256;   // hardly compressible
  const big = { k: 'w', s: Array.from({ length: 60000 }, () => String.fromCharCode(97 + noise() % 26)).join('') };
  const before = srv.stats().bytes;
  a.send(big);
  const bin = new Uint8Array(30000).map((_, i) => i % 10);   // compresses well
  a.sendBin(bin);
  await sleep(300);
  assert.deepEqual(got.b[0], ['msg', big]);
  assert.deepEqual(got.b[1][1].length, 30000);
  assert.ok(srv.stats().bytes - before < 60000 + 2000, 'packed: less than the text itself');
  a.close(); b.close();
});

test('relay: pack: false sends everything as it is', async () => {
  const { a, b, got, srv } = await pair({ pack: false });
  const before = srv.stats().bytes, s = 'x'.repeat(2000);
  a.send({ s }); a.sendBin(new Uint8Array(500));
  await sleep(50);
  assert.deepEqual(got.b, [['msg', { s }], ['bin', [...new Uint8Array(500)]]]);
  assert.ok(srv.stats().bytes - before > 2500, 'not packed');
  a.close(); b.close();
});

test('relay: a sign of life keeps a quiet room open on the relay, receivers drop it', async () => {
  const { a, b, got, srv } = await pair({ alive: 40 });
  const before = srv.stats().frames;
  await sleep(200);
  assert.ok(srv.stats().frames - before >= 2, 'quiet room: signs of life went over the relay');
  assert.deepEqual(got.a, []); assert.deepEqual(got.b, []);
  a.close(); b.close();
});

test('relay: no sign of life while messages flow, alone, or with alive: 0', async () => {
  const busy = await pair({ alive: 60 });
  const t = setInterval(() => busy.a.send({ t: 1 }), 10);
  await sleep(200); clearInterval(t);
  assert.ok(busy.got.b.every(([k, d]) => k === 'msg' && d.t === 1));
  // b only received: it sends signs of life, a does not need to
  const off = await pair({ alive: 0 });
  const before = off.srv.stats().frames;
  await sleep(100);
  assert.equal(off.srv.stats().frames - before, 0, 'alive: 0 sends nothing');
  busy.a.close(); busy.b.close(); off.a.close(); off.b.close();

  const srv = fakeServer(), saved = globalThis.WebSocket; globalThis.WebSocket = srv.WS;
  const solo = relayConnect({ url: 'ws://x', room: 'r', alive: 20 });
  globalThis.WebSocket = saved;
  await sleep(30);
  const f0 = srv.stats().frames;
  await sleep(120);
  assert.equal(srv.stats().frames - f0, 0, 'alone in the room: nothing to keep alive');
  solo.close();
});

const random = n => { const b = new Uint8Array(n); for (let i = 0; i < n; i += 65536) crypto.getRandomValues(b.subarray(i, i + 65536)); return b; };

test('relay: what cannot be packed smaller still goes in parts when it is over the 16 kB limit', async () => {
  for (const pack of [true, false]) {
    const { a, b, got } = await pair({ pack });
    const bin = random(40000), text = { s: 'ä€'.repeat(5000) };   // 25 kB as UTF-8, only 10 000 characters
    a.sendBin(bin); a.send(text); a.send({ end: 1 });
    await sleep(200);
    assert.deepEqual(got.b, [['bin', [...bin]], ['msg', text], ['msg', { end: 1 }]], `pack: ${pack}`);
    a.close(); b.close();
  }
});

test('relay: a message is sent as it was at the call, the game may change the object right after', async () => {
  const { a, b, got } = await pair();
  const small = { x: 1 };
  a.send({ s: 'abc'.repeat(200) }); a.send(small); small.x = 2;
  await sleep(100);
  assert.deepEqual(got.b[1], ['msg', { x: 1 }]);
  a.close(); b.close();
});

test('relay: an error in the callback of the game is reported, later messages still arrive', async () => {
  const srv = fakeServer(), saved = globalThis.WebSocket, err = console.error, seen = [], got = [];
  globalThis.WebSocket = srv.WS; console.error = e => seen.push(e.message);
  try {
    const a = relayConnect({ url: 'ws://x', room: 'r' });
    const b = relayConnect({ url: 'ws://x', room: 'r', msg: (f, d) => { if (d.i === 1) throw new Error('bug in the game'); got.push(d.i); } });
    await sleep(30);
    a.send({ i: 1 }); a.send({ i: 2 });
    await sleep(50);
    a.close(); b.close();
  } finally { console.error = err; globalThis.WebSocket = saved; }
  assert.deepEqual(seen, ['bug in the game']);
  assert.deepEqual(got, [2]);
});

test('relay: a packed message that unpacks to a huge one is dropped', async () => {
  const bomb = await deflate(new Uint8Array(40 << 20));
  assert.ok(bomb.length < 100000);
  await assert.rejects(inflate(bomb), /too long/);
  assert.equal((await inflate(await deflate(new Uint8Array(1 << 20)))).length, 1 << 20);
});

test('maxMembers goes with every enter (the one with the proof makes the room), and is left out without the option', async () => {
  const saved = globalThis.WebSocket;
  const enters = async opts => {
    const sent = [];
    globalThis.WebSocket = class {
      constructor() { this.readyState = 0; setTimeout(() => { this.readyState = 1; this.in({ type: 'welcome' }); }, 1); }
      in(m) { this.onmessage({ data: JSON.stringify(m) }); }
      send(x) {
        sent.push(JSON.parse(x));
        if (sent.length === 1) this.in({ type: 'proof', challenge: '00112233445566778899aabbccddeeff', bits: 4 });
        else if (sent.length === 2) this.in({ type: 'joined', peer: 1, host: 1, num: 1, maxMembers: opts.answer });
      }
      close() { this.readyState = 3; }
    };
    const c = await new Promise(res => relayConnect({ url: 'ws://x', room: 'r', ...opts, joined: res }));
    c.close();
    return { wanted: sent.filter(m => m.type === 'enter').map(m => m.maxMembers), is: c.maxMembers };
  };
  try {
    assert.deepEqual(await enters({ maxMembers: 6, answer: 6 }), { wanted: [6, 6], is: 6 });
    assert.deepEqual(await enters({ answer: 8 }), { wanted: [undefined, undefined], is: 8 });
    assert.deepEqual(await enters({ maxMembers: 6 }), { wanted: [6, 6], is: 0 });          // an older relay does not say
  } finally { globalThis.WebSocket = saved; }
});
