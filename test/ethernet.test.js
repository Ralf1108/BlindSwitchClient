// ethernet.js: the virtual LAN (switch by MAC address, DHCP and ARP answered in the browser), alone and over a room.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Ethernet, SERVER_MAC } from '../ethernet.js';
import { connect } from '../connect.js';
import { makeRelay, sleep } from './fakes.js';

const MAC = n => [0x52, 0x54, 0, 0, 0, n];
const BROADCAST = [255, 255, 255, 255, 255, 255];
const frame = (to, from, mark) => { const f = new Uint8Array(60); f.set([...to, ...from, 0x08, 0x00, mark]); return f; };
const until = async f => { for (let i = 0; i < 300 && !f(); i++) await sleep(10); return f(); };

// A DHCP packet of the given type (1 discover, 3 request, 8 inform) from MAC(n), with options after the type.
function dhcpFrame(n, type, extra = []) {
  const f = new Uint8Array(42 + 300);
  f.set(BROADCAST, 0); f.set(MAC(n), 6); f.set([0x08, 0x00], 12);
  f.set([0x45, 0, 1, 72, 0, 0, 0, 0, 64, 17, 0, 0, 0, 0, 0, 0, 255, 255, 255, 255], 14);
  f.set([0, 68, 0, 67, 1, 52, 0, 0], 34);
  const b = f.subarray(42);
  b.set([1, 1, 6, 0, 1, 2, 3, 4]);
  b.set(MAC(n), 28);
  b.set([0x63, 0x82, 0x53, 0x63, 53, 1, type, ...extra, 255], 236);
  return f;
}
const dhcpType = f => { const o = f.subarray(42 + 240); return o[0] === 53 ? o[2] : -1; };
const yiaddr = f => [...f.subarray(42 + 16, 42 + 20)].join('.');

function lan(o = {}) {
  const out = [], got = [];
  const l = new Ethernet({ num: 1, send: (to, f) => out.push([to, f]), deliver: f => got.push(f), ...o });
  return { l, out, got };
}

test('DHCP: offer and ack for the address from the number, answered locally', async () => {
  const { l, out, got } = lan({ num: 3 });
  assert.equal(l.addressText, '192.168.77.12');
  l.send(dhcpFrame(1, 1));
  assert.equal(got.length, 0, 'delivered later, not inside send');
  await until(() => got.length === 1);
  assert.equal(dhcpType(got[0]), 2);
  assert.equal(yiaddr(got[0]), '192.168.77.12');
  assert.deepEqual([...got[0].subarray(0, 6)], MAC(1));
  assert.deepEqual([...got[0].subarray(6, 12)], SERVER_MAC);
  l.send(dhcpFrame(1, 3, [50, 4, 192, 168, 77, 12, 54, 4, 192, 168, 77, 1]));
  await until(() => got.length === 2);
  assert.equal(dhcpType(got[1]), 5, 'ack');
  l.send(dhcpFrame(1, 3, [50, 4, 192, 168, 77, 99]));
  await until(() => got.length === 3);
  assert.equal(dhcpType(got[2]), 6, 'nak for another address');
  l.send(dhcpFrame(1, 3, [54, 4, 10, 0, 0, 1])); // meant for another DHCP server
  await sleep(20);
  assert.equal(got.length, 3);
  assert.equal(out.length, 0, 'nothing went to the room');
});

test('DHCP: the IP header checksum is right', async () => {
  const { l, got } = lan();
  l.send(dhcpFrame(1, 1));
  await until(() => got.length);
  let sum = 0;
  for (let i = 14; i < 34; i += 2) sum += (got[0][i] << 8) | got[0][i + 1];
  while (sum > 0xffff) sum = (sum & 0xffff) + (sum >>> 16);
  assert.equal(sum, 0xffff);
});

test('ARP for the virtual server is answered, other ARP goes to the room', async () => {
  const { l, out, got } = lan({ net: '10.0.5' });
  const arp = target => {
    const f = new Uint8Array(42);
    f.set([...BROADCAST, ...MAC(1), 0x08, 0x06, 0, 1, 0x08, 0, 6, 4, 0, 1, ...MAC(1), 10, 0, 5, 10, 0, 0, 0, 0, 0, 0, ...target]);
    return f;
  };
  l.send(arp([10, 0, 5, 1]));
  await until(() => got.length);
  assert.deepEqual([...got[0].subarray(14 + 14, 14 + 18)], [10, 0, 5, 1], 'the server says it is 10.0.5.1');
  assert.deepEqual([...got[0].subarray(14 + 8, 14 + 14)], SERVER_MAC);
  l.send(arp([10, 0, 5, 11]));
  assert.equal(out.length, 1);
  assert.equal(out[0][0], 0, 'to everybody');
});

test('switch: unknown and broadcast to everybody, learnt address to that member only, forgotten after keep', () => {
  const { l, out, got } = lan();
  l.send(frame(BROADCAST, MAC(1), 1));
  l.send(frame(MAC(2), MAC(1), 2));
  assert.deepEqual(out.map(x => x[0]), [0, 0]);
  l.receive(7, frame(MAC(1), MAC(2), 3)); // member 7 has MAC(2)
  assert.equal(got.length, 1);
  l.send(frame(MAC(2), MAC(1), 4));
  assert.equal(out[2][0], 7);
  l.keep([5]); // member 7 left
  l.send(frame(MAC(2), MAC(1), 5));
  assert.equal(out[3][0], 0);
});

test('switch: a frame for another machine that came to everybody is dropped, broadcasts are kept', () => {
  const { l, got } = lan();
  l.send(frame(BROADCAST, MAC(1), 1)); // the own MAC is MAC(1) now
  l.receive(2, frame(MAC(9), MAC(2), 2));
  l.receive(2, frame(BROADCAST, MAC(2), 3));
  l.receive(2, frame(MAC(1), MAC(2), 4));
  assert.deepEqual(got.map(f => f[14]), [3, 4]);
});

test('dhcp: false only switches', () => {
  const { l, out } = lan({ dhcp: false });
  l.send(dhcpFrame(1, 1));
  assert.equal(out.length, 1);
});

test('short frames and bad options are ignored or refused', () => {
  const { l, out, got } = lan();
  l.send(new Uint8Array(10));
  l.receive(1, new Uint8Array(10));
  assert.equal(out.length + got.length, 0);
  assert.throws(() => new Ethernet({ send() {} }), TypeError);
  assert.throws(() => new Ethernet({ send() {}, deliver() {}, net: '1.2' }), TypeError);
});

test('three machines over a room (encrypted): DHCP, broadcast, and a learnt address goes to one member only', async () => {
  const relay = makeRelay();
  const o = { connect: relay.connect, RTC: null, room: 'lan', password: 'p', rounds: 1000 };
  const nodes = [];
  for (let i = 1; i <= 3; i++) {
    const got = [];
    const n = { got, raw: 0 };
    n.c = connect({
      ...o, name: 'P' + i,
      bin: (from, bytes) => { n.raw++; n.l.receive(from, bytes); },
      members: list => n.l.keep(list.map(m => m.peer)),
    });
    n.l = new Ethernet({ num: i, send: (to, f) => n.c.sendBin(f, to), deliver: f => got.push(f) });
    nodes.push(n);
  }
  assert.ok(await until(() => nodes.every(n => n.c.members.length === 3)), 'all in the room');
  const [a, b, c] = nodes;
  a.l.send(dhcpFrame(1, 1));
  await until(() => a.got.length);
  assert.equal(yiaddr(a.got[0]), '192.168.77.10');
  a.got.length = 0;
  a.l.send(frame(BROADCAST, MAC(1), 1));
  assert.ok(await until(() => b.got.length === 1 && c.got.length === 1), 'a broadcast reaches both');
  b.l.send(frame(MAC(1), MAC(2), 2));
  assert.ok(await until(() => a.got.some(f => f[14] === 2)), 'the answer arrives');
  const before = c.raw;
  a.l.send(frame(MAC(2), MAC(1), 3));
  assert.ok(await until(() => b.got.some(f => f[14] === 3)), 'a frame for B arrives at B');
  await sleep(50);
  assert.equal(c.raw, before, 'C does not even get it');
  for (const n of nodes) n.c.close();
});
