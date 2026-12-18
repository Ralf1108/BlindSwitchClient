// The classic script (blindswitchClient.classic.js) works like the modules: load it the way a page would and connect.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { VERSION } from '../connect.js';
import { makeRelay, sleep } from './fakes.js';

test('blindswitchClient.classic.js sets BlindSwitch with the same functions and version', () => {
  const g = { TextEncoder, TextDecoder, setTimeout, clearTimeout, console };
  g.globalThis = g;
  vm.runInNewContext(fs.readFileSync(new URL('../blindswitchClient.classic.js', import.meta.url), 'utf8'), g);
  const B = g.BlindSwitch;
  assert.equal(B.VERSION, VERSION);
  for (const k of ['connect', 'relay', 'connectDirect', 'roomId', 'sha256', 'solveProof']) assert.equal(typeof B[k], 'function', k);
  assert.equal(B.roomId('a', 'b').length, 32);
  assert.equal(new B.Ethernet({ num: 2, send() {}, deliver() {} }).addressText, '192.168.77.11');
  // without WebRTC the facade falls back to the given relay connection
  const c = B.connect({ connect: () => ({ peer: 1, members: [], send() {}, sendBin() {}, close() {} }) });
  assert.equal(c.direct(2), false);
  assert.deepEqual({ ...c.paths() }, { direct: 0, relay: 0, lan: 0 });
});

test('the classic script encrypts as well', async () => {
  const g = { TextEncoder, TextDecoder, setTimeout, clearTimeout, setInterval, clearInterval, console, crypto: globalThis.crypto, btoa, atob };
  g.globalThis = g;
  vm.runInNewContext(fs.readFileSync(new URL('../blindswitchClient.classic.js', import.meta.url), 'utf8'), g);
  const B = g.BlindSwitch, relay = makeRelay(), got = [];
  for (const k of ['connectSecure', 'roomSecrets', 'cleanRoomName']) assert.equal(typeof B[k], 'function', k);
  const o = { connect: relay.connect, RTC: null, room: 'r', password: 'p', rounds: 1000 };
  const a = B.connect({ ...o, name: 'A' }), b = B.connect({ ...o, name: 'B', msg: (f, d) => got.push(d.x) });
  for (let i = 0; i < 300 && b.members.length < 2; i++) await sleep(10);
  a.send({ x: 7 });
  for (let i = 0; i < 100 && !got.length; i++) await sleep(10);
  assert.deepEqual(got, [7]);
  assert.deepEqual(b.members.map(m => m.name).sort(), ['A', 'B']);
  a.close(); b.close();
});
