// The same as the other tests, but against a real BlindSwitch relay (real room ids, proof of work, limits, order).
// Skipped unless RELAY is set, e.g. with a relay of the BlindSwitch repository running locally:
//   go run ./cmd/blindswitch -config config.dev.json          (in the BlindSwitch checkout)
//   RELAY=ws://localhost:8090 node --test test/live.test.js     (PowerShell: $env:RELAY='ws://localhost:8090'; npm run test:live)
// Node has no WebRTC, so everything goes via the relay; the attacker sits on the wire between player and relay.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { connect, relay } from '../connect.js';
import { makeAttacker, tapped } from './attacker.js';
import { sleep } from './fakes.js';

const RELAY = process.env.RELAY || '';
const skip = RELAY ? false : 'RELAY not set (address of a running BlindSwitch relay)';
const KEYS = 2000;                                          // fast keys for tests; the default is 600 000
const until = async (f, ms = 10000) => { for (const end = Date.now() + ms; Date.now() < end; await sleep(20)) if (f()) return true; return false; };
const newRoom = () => 'Live ' + Math.random().toString(36).slice(2);

// Everything that goes over the WebSockets, to check what the relay sees.
const wire = [];
const Real = globalThis.WebSocket;
if (Real) globalThis.WebSocket = class extends Real {
  constructor(...a) { super(...a); this.addEventListener('message', e => wire.push(e.data)); }
  send(d) { wire.push(d); super.send(d); }
};
const wireText = () => wire.map(d => (typeof d === 'string' ? d : Buffer.from(d.buffer ? new Uint8Array(d.buffer, d.byteOffset, d.byteLength) : d).toString('latin1'))).join('\n');

function player(room, name, extra = {}) {
  const p = { got: [], members: [] };
  p.c = connect({
    url: RELAY, room, password: 'pw-1', rounds: KEYS, name, RTC: null, ...extra,
    members: list => { p.members = list.map(m => m.name).sort(); },
    msg: (from, d) => p.got.push(d.i !== undefined ? 'm' + d.i : d),
    bin: (from, b) => p.got.push('b' + b[0]),
    closed: why => { p.closed = why; },
  });
  return p;
}
const both = async (ps, n) => {
  const all = () => ps.every(p => p.c.members.length === n);
  await until(() => all() || ps.some(p => p.closed));       // closed (no relay there, refused): say so at once
  if (all()) return true;
  const why = ps.map(p => p.closed ? `${p.closed.code}: ${p.closed.message}` : `${p.c.members.length} members`).join(' | ');
  assert.fail(`not all in the room: ${why}`);
};
const codesMatch = ps => until(() => ps[0].c.safetyCode && ps.every(p => p.c.safetyCode === ps[0].c.safetyCode));

test('real relay: names sealed, order kept, one safety code, nothing in plain text', { skip }, async () => {
  const room = newRoom();
  const a = player(room, 'Alice'), b = player(room, 'Bob');
  assert.ok(await both([a, b], 2), 'both see each other');
  assert.deepEqual(a.members, ['Alice', 'Bob']);
  for (let i = 0; i < 100; i++) { a.c.send({ i }); a.c.sendBin(new Uint8Array([i, 1, 2])); }
  assert.ok(await until(() => b.got.length === 200), `200 arrive (${b.got.length})`);
  assert.equal(b.got.join(), Array.from({ length: 100 }, (_, i) => `m${i},b${i}`).join());
  assert.ok(await codesMatch([a, b]), `one code: ${a.c.safetyCode} / ${b.c.safetyCode}`);
  const seen = wireText();
  assert.ok(!/Alice|Bob|pw-1|"i":/.test(seen) && !seen.includes(room) && !seen.includes(room.toUpperCase()), 'no name, room or data in plain text');
  assert.equal(a.c.rejected + b.c.rejected, 0);
  a.c.close(); b.c.close();
});

test('real relay: wrong password is another room; who leaves gets new keys for the rest', { skip }, async () => {
  const room = newRoom();
  const a = player(room, 'Alice'), b = player(room, 'Bob'), c = player(room, 'Carol');
  assert.ok(await both([a, b, c], 3));
  assert.ok(await codesMatch([a, b, c]));
  const code3 = a.c.safetyCode;
  const w = player(room, 'Mallory', { password: 'wrong' });
  await sleep(1500);
  assert.equal(w.c.members.length, 1, 'alone in another room');
  assert.equal(a.c.members.length, 3);
  w.c.close();
  c.c.close();
  assert.ok(await both([a, b], 2), 'Carol left');
  assert.ok(await until(() => a.c.safetyCode && a.c.safetyCode === b.c.safetyCode && a.c.safetyCode !== code3), 'a new code for the two');
  b.got.length = 0;
  for (let i = 0; i < 5; i++) a.c.send({ i });
  assert.ok(await until(() => b.got.length === 5), 'data arrives with the new keys');
  a.c.close(); b.c.close();
});

test('real relay: long messages go in parts under its size limit', { skip }, async () => {
  const room = newRoom();
  const a = player(room, 'Alice'), b = player(room, 'Bob');
  assert.ok(await both([a, b], 2));
  const state = { i: 'big', rows: Array.from({ length: 3000 }, (_, i) => ({ id: i, hp: 100, name: 'unit' + i })) };
  const noise = globalThis.crypto.getRandomValues(new Uint8Array(40000));
  a.c.send(state); a.c.sendBin(noise); a.c.send({ i: 'after' });
  assert.ok(await until(() => b.got.length === 3), 'all three arrive');
  assert.deepEqual(b.got, ['mbig', 'b' + noise[0], 'mafter']);
  a.c.close(); b.c.close();
});

test('real relay without a password: plain, as before', { skip }, async () => {
  const room = newRoom(), got = [];
  const a = connect({ url: RELAY, room, RTC: null });
  const b = connect({ url: RELAY, room, RTC: null, msg: (f, d) => got.push(d) });
  assert.ok(await until(() => a.members.length === 2 && b.members.length === 2));
  a.send({ hi: 1 });
  assert.ok(await until(() => got.length === 1));
  assert.deepEqual(got, [{ hi: 1 }]);
  a.close(); b.close();
});

// ---------- an attacker between the players and the real relay ----------
test('real relay: the game limits its room (maxMembers), one more gets full; the relay allows no more than its own limit', { skip }, async () => {
  for (const extra of [{ retry: true }, { password: undefined, room: 'plain' }]) {
    const room = newRoom(), a = player(room, 'Alice', { ...extra, room, maxMembers: 2 });
    assert.ok(await until(() => a.c.peer));
    const b = player(room, 'Bob', { ...extra, room, maxMembers: 5 });             // too late to change it
    await both([a, b], 2);
    assert.deepEqual([a.c.maxMembers, b.c.maxMembers], [2, 2]);
    const x = player(room, 'Carol', { ...extra, room, maxMembers: 5 });
    assert.ok(await until(() => x.closed));
    assert.equal(x.closed.code, 'full');
    a.c.close(); b.c.close();
  }
  const a = player(newRoom(), 'Alice', { maxMembers: 1000 });
  assert.ok(await until(() => a.c.peer));
  assert.ok(a.c.maxMembers >= 2 && a.c.maxMembers < 1000, `the relay's own limit: ${a.c.maxMembers}`);
  a.c.close();
});

async function attacked(password, rounds) {
  const room = newRoom();
  const attacker = await makeAttacker({ room, password, rounds, keyRounds: KEYS });
  const via = tapped(relay, attacker);
  const a = player(room, 'Alice', { connect: via }), b = player(room, 'Bob', { connect: via });
  await both([a, b], 2);
  for (let i = 0; i < 10; i++) a.c.send({ i });
  assert.ok(await until(() => b.got.length === 10), 'data arrives');
  await sleep(rounds ? 2500 : 1500);
  a.c.close(); b.c.close();
  return { stats: attacker.stats, codes: [a.c.safetyCode, b.c.safetyCode] };
}

test('real relay, attacker knows the password and plays the rounds: it reads, but the codes differ', { skip }, async () => {
  const { stats, codes } = await attacked('pw-1', true);
  assert.equal(stats.stolen, 2);
  assert.ok(stats.read >= 10, 'it reads along');
  assert.ok(codes[0] && codes[1] && codes[0] !== codes[1], `different codes: ${codes.join(' / ')}`);
});

test('real relay, attacker knows the password and does not play the rounds: no code', { skip }, async () => {
  const { codes } = await attacked('pw-1', false);
  assert.deepEqual(codes, ['', '']);
});

test('real relay, attacker does not know the password: reads nothing, one code', { skip }, async () => {
  const { stats, codes } = await attacked('wrong guess', true);
  assert.equal(stats.stolen + stats.read + stats.swapped, 0);
  assert.ok(codes[0] && codes[0] === codes[1], `one code: ${codes.join(' / ')}`);
});
