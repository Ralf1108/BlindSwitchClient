// End-to-end encryption (secure.js) with a fake relay: names, order, safety code, what the relay sees, replays,
// a member that left, and a relay that knows the password and sits in between (man in the middle).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { connect } from '../connect.js';
import { roomSecrets, sessionKeys, pairCipher, context, Cipher, safetyCommit } from '../secure.js';
import { makeAttacker } from './attacker.js';
import { makeRelay, makeRTC, sleep } from './fakes.js';

const ROUNDS = 1000;                                        // fast keys for tests; the default is 600 000
const until = async (f, ms = 3000) => { for (const end = Date.now() + ms; Date.now() < end; await sleep(10)) if (f()) return true; return false; };

function player(relay, name, extra = {}) {
  const p = { got: [], codes: [], members: [] };
  p.c = connect({
    connect: relay.connect, RTC: null, room: 'Lan Party', password: 'pw-1', rounds: ROUNDS, name, ...extra,
    members: list => { p.members = list.map(m => m.name).sort(); },
    msg: (from, d) => p.got.push(d.i !== undefined ? 'm' + d.i : d),
    bin: (from, b) => p.got.push('b' + b[0]),
    safety: code => p.codes.push(code),
  });
  return p;
}
const seen = (p, n) => until(() => p.c.members.length === n);
const hex = b => Array.from(b, v => v.toString(16).padStart(2, '0')).join('');
const fromHex = h => Uint8Array.from(h.match(/../g), x => parseInt(x, 16));
const b64 = b => Buffer.from(b).toString('base64'), unb64 = t => new Uint8Array(Buffer.from(t, 'base64'));

test('names stay sealed, data arrives in order, one safety code', async () => {
  const relay = makeRelay();
  const a = player(relay, 'Alice'), b = player(relay, 'Bob');
  assert.ok(await seen(a, 2) && await seen(b, 2), 'both see each other');
  assert.deepEqual(a.members, ['Alice', 'Bob']);
  assert.deepEqual(b.members, ['Alice', 'Bob']);
  for (let i = 0; i < 50; i++) { a.c.send({ i }); a.c.sendBin(new Uint8Array([i, 9, 9])); }
  assert.ok(await until(() => b.got.length === 100));
  assert.deepEqual(b.got, Array.from({ length: 50 }, (_, i) => ['m' + i, 'b' + i]).flat());
  assert.ok(await until(() => a.c.safetyCode && a.c.safetyCode === b.c.safetyCode), 'the same safety code');
  assert.match(a.c.safetyCode, /^\d{4} \d{4} \d{4}$/);
  assert.equal(a.c.room, 'Lan Party');
  // The relay: a room id instead of name and password, "Player" instead of the names, no plain text on the wire
  const { roomId } = await roomSecrets('lan  PARTY', 'pw-1', ROUNDS);
  assert.deepEqual([...relay.rooms()], [roomId], 'case and spaces of the room name do not matter');
  const wire = relay.wire.map(b => Buffer.from(b).toString('latin1')).join('');
  for (const secret of ['Alice', 'Bob', 'Lan', '"i"']) assert.ok(!wire.includes(secret), `"${secret}" is not on the wire`);
  a.c.close(); b.c.close();
});

test('direct links carry the sealed data as well', async () => {
  const relay = makeRelay();
  const RTC = makeRTC();
  const a = player(relay, 'Alice', { RTC, stun: [] }), b = player(relay, 'Bob', { RTC, stun: [] });
  assert.ok(await seen(a, 2) && await seen(b, 2));
  for (let i = 0; i < 60; i++) { a.c.send({ i }); await sleep(2); }
  assert.ok(await until(() => b.got.length === 60));
  assert.deepEqual(b.got, Array.from({ length: 60 }, (_, i) => 'm' + i));
  assert.equal(a.c.direct(b.c.peer), true);
  a.c.close(); b.c.close();
});

test('another password is another room', async () => {
  const relay = makeRelay();
  const a = player(relay, 'Alice'), b = player(relay, 'Bob', { password: 'pw-2' });
  await sleep(300);
  assert.equal(relay.rooms().size, 2);
  assert.equal(a.c.members.length, 1);
  assert.equal(b.c.members.length, 1);
  a.c.close(); b.c.close();
});

test('the relay cannot replay data', async () => {
  const relay = makeRelay();
  const a = player(relay, 'Alice'), b = player(relay, 'Bob');
  assert.ok(await seen(b, 2));
  const start = relay.wire.length;
  for (let i = 0; i < 5; i++) a.c.send({ i });
  assert.ok(await until(() => b.got.length === 5));
  const sent = relay.wire.slice(start);
  // Played back once more: nothing new arrives
  const before = b.c.replayed;
  for (const bytes of sent) relay.inject(relay.member(b.c.peer), a.c.peer, bytes);
  await sleep(200);
  assert.equal(b.got.length, 5);
  assert.ok(b.c.replayed >= 5, 'recognised as replays');
  a.c.close(); b.c.close();
});

test('who left cannot read on: new sending keys', async () => {
  const relay = makeRelay();
  const a = player(relay, 'Alice'), b = player(relay, 'Bob'), e = player(relay, 'Eve');
  assert.ok(await seen(a, 3) && await seen(b, 3) && await seen(e, 3));
  a.c.send({ i: 1 });
  assert.ok(await until(() => e.got.length === 1), 'Eve reads while she is in the room');
  const code3 = a.c.safetyCode;
  relay.hide(e.c.peer);                                     // Eve "leaves", but the relay lets her listen on
  assert.ok(await seen(a, 2) && await seen(b, 2));
  await sleep(200);                                         // the new keys are out
  for (let i = 2; i < 6; i++) a.c.send({ i });
  assert.ok(await until(() => b.got.length === 5));
  await sleep(200);
  assert.deepEqual(e.got, ['m1'], 'Eve cannot open anything sent after she left');
  const ok = await until(() => a.c.safetyCode && a.c.safetyCode === b.c.safetyCode && a.c.safetyCode !== code3);
  assert.ok(ok, `a new code for the two (${code3} / ${a.c.safetyCode} / ${b.c.safetyCode} / ${a.codes} / ${b.codes})`);
  a.c.close(); b.c.close(); e.c.close();
});

// A member made by hand from the parts of secure.js: it takes part in the handshake like a player and keeps the sending
// keys it is given, so a test can try them on a recording (a real player never hands them out).
async function handMade(relay, password) {
  const secrets = await roomSecrets('Lan Party', password, ROUNDS), mine = await sessionKeys();
  const session = globalThis.crypto.getRandomValues(new Uint8Array(8)), sessionHex = hex(session);
  const others = new Map(), keys = new Map(); let seq = 0;
  const hs = async (data, to = 0) => {
    const body = new TextEncoder().encode(JSON.stringify(data)), full = new Uint8Array(20 + body.length), v = new DataView(full.buffer);
    v.setUint32(0, to); full.set(session, 4); v.setBigUint64(12, BigInt(++seq)); full.set(body, 20);
    const sealed = await secrets.cipher.seal(full, context('h', m.peer)), out = new Uint8Array(1 + sealed.length);
    out[0] = 1; out.set(sealed, 1); m.sendBin(out, to);
  };
  const m = relay.connect({ room: secrets.roomId, bin: async (from, bytes) => {
    if (bytes[0] !== 1) return;
    let plain; try { plain = await secrets.cipher.open(bytes.subarray(1), context('h', from)); } catch { return; }
    const sess = hex(plain.subarray(4, 12)), d = JSON.parse(new TextDecoder().decode(plain.subarray(20)));
    if (d.s === 'hello') {
      if (!others.has(from)) {
        others.set(from, { sess, pair: await pairCipher(mine.ecdh.privateKey, unb64(d.pub), secrets.pairSalt, sessionHex, sess) });
        await hs({ s: 'hello', name: 'Eve', pub: b64(mine.pub), know: [...others.values()].map(o => o.sess) });
      }
      const o = others.get(from);
      if (!o.keyed && Array.isArray(d.know) && d.know.includes(sessionHex)) {   // our own sending key, then the name
        o.keyed = true;
        const name = new TextEncoder().encode('Eve'), raw = new Uint8Array(32 + name.length);
        raw.set(mine.send.raw); raw.set(name, 32);
        await hs({ s: 'key', box: b64(await o.pair.seal(raw, context('k', session, fromHex(o.sess)))) }, from);
      }
    } else if (d.s === 'key' && others.has(from)) {
      const o = others.get(from);
      const raw = await o.pair.open(unb64(d.box), context('k', fromHex(o.sess), session));
      keys.set(from, [...(keys.get(from) || []), new Cipher(await globalThis.crypto.subtle.importKey('raw', raw.subarray(0, 32), 'AES-GCM', false, ['decrypt']))]);
    }
  } });
  return { m, keys, close: () => m.close() };
}
// Opens recorded data (tag 2, unpacked) of `from` with a key: the JSON, or null.
async function openRecorded(cipher, from, w) {
  const iv = new Uint8Array(12); iv[0] = 1; iv.set(w.subarray(1, 9), 4);
  try { return JSON.parse(new TextDecoder().decode(await cipher.openAt(iv, w.subarray(9), context('m', from, 0)))); } catch { return null; }
}

test('who joins later cannot read what was sent before: new sending keys', async () => {
  const relay = makeRelay();
  const a = player(relay, 'Alice'), b = player(relay, 'Bob');
  assert.ok(await seen(a, 2) && await seen(b, 2));
  const from = relay.wire.length;
  for (let i = 0; i < 4; i++) a.c.send({ i });               // the relay records this
  assert.ok(await until(() => b.got.length === 4));
  const recorded = relay.wire.slice(from).filter(w => w[0] === 2);
  assert.equal(recorded.length, 4);
  const e = await handMade(relay, 'pw-1');                  // Eve joins later and gets Alice's sending key
  assert.ok(await seen(a, 3), 'Alice takes Eve in');
  assert.ok(await until(() => e.keys.has(a.c.peer)), 'Eve got a key from Alice');
  a.c.send({ i: 9 });
  await sleep(100);
  const now = relay.wire.slice(-8).filter(w => w[0] === 2).pop();
  const keysOfAlice = e.keys.get(a.c.peer);
  assert.deepEqual(await openRecorded(keysOfAlice.at(-1), a.c.peer, now), { i: 9 }, 'Eve reads what comes after');
  for (const k of keysOfAlice) for (const w of recorded) assert.equal(await openRecorded(k, a.c.peer, w), null, 'Eve cannot open the recording');
  assert.ok(await until(() => b.got.length === 5), 'Bob still gets everything');
  a.c.close(); b.c.close(); e.close();
});

test('player names travel only under the pair keys (forward secrecy for names too)', async () => {
  const relay = makeRelay();
  const a = player(relay, 'Alice'), b = player(relay, 'Bob');
  assert.ok(await seen(a, 2) && await seen(b, 2));
  assert.deepEqual(a.members, ['Alice', 'Bob']);
  // Somebody who recorded everything and later learns name and password opens every handshake message:
  const { cipher } = await roomSecrets('Lan Party', 'pw-1', ROUNDS);
  let opened = 0;
  for (const w of relay.wire.filter(x => x[0] === 1)) {
    for (const peer of [a.c.peer, b.c.peer]) {
      try {
        const plain = await cipher.open(w.subarray(1), context('h', peer));
        const text = new TextDecoder().decode(plain.subarray(20));
        opened++;
        assert.ok(!/Alice|Bob/.test(text), 'no name in a handshake: ' + text);
      } catch (err) { if (err.code === 'ERR_ASSERTION') throw err; }
    }
  }
  assert.ok(opened > 4, 'the handshake messages open with the password');
  a.c.close(); b.c.close();
});

// ---------- a relay that knows name and password and sits in between ----------
async function mitm(password, rounds) {
  const attacker = await makeAttacker({ password, rounds, keyRounds: ROUNDS });
  const relay = makeRelay({ tap: attacker.tap });
  attacker.inject = relay.inject;
  return { relay, stats: attacker.stats };
}

async function attacked(password, rounds) {
  const { relay, stats } = await mitm(password, rounds);
  const a = player(relay, 'Alice'), b = player(relay, 'Bob');
  assert.ok(await seen(a, 2) && await seen(b, 2), 'the game works');
  for (let i = 0; i < 10; i++) a.c.send({ i });
  assert.ok(await until(() => b.got.length === 10), 'data arrives');
  await sleep(rounds ? 600 : 400);
  a.c.close(); b.c.close();
  return { stats, codes: [a.c.safetyCode, b.c.safetyCode] };
}

test('relay knows the password and plays the rounds: it reads, but the safety codes differ', async () => {
  const { stats, codes } = await attacked('pw-1', true);
  assert.equal(stats.stolen, 2);
  assert.ok(stats.read >= 10, 'it reads along');
  assert.ok(codes[0] && codes[1] && codes[0] !== codes[1], `different codes: ${codes.join(' / ')}`);
});

test('relay knows the password and does not play the rounds: no safety code at all', async () => {
  const { codes } = await attacked('pw-1', false);
  assert.deepEqual(codes, ['', '']);
});

test('relay does not know the password: it reads nothing, one safety code', async () => {
  const { stats, codes } = await attacked('wrong guess', true);
  assert.equal(stats.stolen + stats.read + stats.swapped, 0);
  assert.ok(codes[0] && codes[0] === codes[1]);
});

test('without a password nothing changes', async () => {
  const relay = makeRelay();
  const got = [];
  const a = connect({ connect: relay.connect, RTC: null, room: 'x' });
  const b = connect({ connect: relay.connect, RTC: null, room: 'x', msg: (f, d) => got.push(d) });
  await sleep(60);
  a.send({ hi: 1 });
  await sleep(60);
  assert.deepEqual(got, [{ hi: 1 }]);
  assert.equal(a.encrypted, undefined);
  a.close(); b.close();
});

test('long messages go in parts, packed when that helps', async () => {
  const relay = makeRelay();
  const a = player(relay, 'Alice'), b = player(relay, 'Bob');
  assert.ok(await seen(b, 2));
  const state = { i: 'big', rows: Array.from({ length: 3000 }, (_, i) => ({ id: i, hp: 100, name: 'unit' + i })) };   // ~90 kB of JSON
  const noise = globalThis.crypto.getRandomValues(new Uint8Array(40000));                                            // does not shrink
  a.c.send(state); a.c.sendBin(noise); a.c.send({ i: 'after' });
  assert.ok(await until(() => b.got.length === 3));
  assert.deepEqual(b.got[0], 'mbig');
  assert.equal(b.got[1], 'b' + noise[0]);
  assert.equal(b.got[2], 'mafter');
  assert.ok(relay.wire.every(w => w.length <= 16000), 'every message under the relay limit');
  a.c.close(); b.c.close();
});

test('names: 32 characters, an emoji is never cut in half', async () => {
  const relay = makeRelay(), long = 'x'.repeat(31) + '🎮🎮';
  const a = player(relay, long), b = player(relay, 'Bob');
  assert.ok(await seen(a, 2) && await seen(b, 2));
  assert.deepEqual(b.members, ['Bob', 'x'.repeat(31) + '🎮']);
  a.c.close(); b.c.close();
});

test('an error in the callback of the game is reported and not counted as a forged message', async () => {
  const relay = makeRelay(), err = console.error, errors = [];
  console.error = e => errors.push(e.message);
  try {
    const a = player(relay, 'Alice'), b = player(relay, 'Bob');
    const push = b.got.push;
    b.got.push = x => { if (x === 'm1') throw new Error('bug in the game'); return push.call(b.got, x); };
    assert.ok(await seen(a, 2) && await seen(b, 2));
    a.c.send({ i: 1 }); a.c.send({ i: 2 });
    assert.ok(await until(() => b.got.length === 1));
    assert.equal(b.c.rejected, 0);
    a.c.close(); b.c.close();
  } finally { console.error = err; }
  assert.deepEqual(errors, ['bug in the game']);
});
