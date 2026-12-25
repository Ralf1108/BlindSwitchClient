// Direct links with a fake relay and a fake WebRTC: order during the switch, fallback, the facade.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { connect } from '../connect.js';

import { makeRelay, makeRTC, sleep } from './fakes.js';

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

test('way() and ways() name how the messages travel', async () => {
  for (const [opts, way] of [[{ way: 'host' }, 'lan'], [{ way: 'srflx' }, 'internet'], [{ never: true }, 'relay']]) {
    for (const extra of [{}, { retry: true }, { room: 'r', password: 'p', rounds: 1000 }]) {
      const relay = makeRelay(), RTC = makeRTC(opts), o = { connect: relay.connect, RTC, ...extra };
      const a = connect(o);
      await sleep(60);
      assert.deepEqual(a.ways(), { way: '', lan: 0, internet: 0, relay: 0 }, 'alone');
      const b = connect(o);
      await sleep(400);
      assert.equal(a.way(b.peer), way);
      assert.deepEqual(a.ways(), { way, lan: 0, internet: 0, relay: 0, [way]: 1 });
      if (way === 'lan' && !extra.password) {                             // a third one without WebRTC: only the relay reaches it
        const d = connect({ ...o, RTC: null });
        await sleep(60);
        assert.deepEqual(a.ways(), { way: 'mixed', lan: 1, internet: 0, relay: 1 });
        d.close();
      }
      a.close(); b.close();
      if (extra.retry) assert.equal(a.ways().way, '', 'closed');
    }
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

test('messages held back during the switch go out as they were at the call', async () => {
  const relay = makeRelay(), RTC = makeRTC(), got = [];
  const a = connect({ connect: relay.connect, RTC });
  const b = connect({ connect: relay.connect, RTC, msg: (f, d) => got.push(d.i), bin: (f, x) => got.push(x[0]) });
  const buf = new Uint8Array(1), state = { i: 0 }, want = [];
  await sleep(20);
  for (let i = 0; i < 100; i++) {                           // one buffer and one object, used again for every message
    buf[0] = i; a.sendBin(buf); buf[0] = 255;
    state.i = i; a.send(state); state.i = -1;
    want.push(i, i);
    await sleep(2);
  }
  await sleep(100);
  assert.equal(a.direct(b.peer), true);
  assert.deepEqual(got.slice(-150), want.slice(-150));
  assert.ok(!got.includes(255) && !got.includes(-1));
  a.close(); b.close();
});
