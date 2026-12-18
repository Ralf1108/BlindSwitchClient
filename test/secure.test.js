// End-to-end encryption (secure.js) with a fake relay: names, order, safety code, what the relay sees, replays,
// a member that left, and a relay that knows the password and sits in between (man in the middle).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { connect } from '../connect.js';
import { roomSecrets, sessionKeys, pairCipher, context, Cipher, safetyCommit } from '../secure.js';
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

// ---------- a relay that knows name and password and sits in between ----------
const hex = b => Array.from(b, v => v.toString(16).padStart(2, '0')).join('');
const fromHex = h => Uint8Array.from(h.match(/../g), x => parseInt(x, 16));
const b64 = b => Buffer.from(b).toString('base64'), unb64 = t => new Uint8Array(Buffer.from(t, 'base64'));
const enc = new TextEncoder(), dec = new TextDecoder();

// Swaps the public keys in the hellos for its own, re-wraps the sending keys, reads all data; with `rounds` it also
// plays the rounds of the safety code towards every player (it must commit before it sees the player's number).
async function mitm(password, rounds) {
  const secrets = await roomSecrets('Lan Party', password, ROUNDS), M = await sessionKeys();
  const players = new Map(), keys = new Map(), stats = { swapped: 0, stolen: 0, read: 0, unreadable: 0 };
  let relay = null;
  const unseal = async (from, b) => {
    const plain = await secrets.cipher.open(b.subarray(1), context('h', from));
    return { head: plain.slice(0, 20), session: hex(plain.subarray(4, 12)), data: JSON.parse(dec.decode(plain.subarray(20))) };
  };
  const reseal = async (from, head, data) => {
    const body = enc.encode(JSON.stringify(data)), plain = new Uint8Array(20 + body.length);
    plain.set(head); plain.set(body, 20);
    const s = await secrets.cipher.seal(plain, context('h', from)), out = new Uint8Array(1 + s.length);
    out[0] = 1; out.set(s, 1); return out;
  };
  const tap = {
    async down(victim, from, b) {
      const me = victim.c.peer;
      if (b[0] !== 1) {                                     // data: read it with the stolen key, pass it on
        const k = keys.get(from), seq = b.subarray(1, 9);
        try {
          const iv = new Uint8Array(12); iv[0] = 1; iv.set(seq, 4);
          await k.openAt(iv, b.subarray(9), context(b[0] === 2 ? 'm' : 'p', from, seq[0] & 0x80 ? me : 0));
          stats.read++;
        } catch { stats.unreadable++; }
        return b;
      }
      let u; try { u = await unseal(from, b); } catch { stats.unreadable++; return b; }
      if (u.data.s === 'hello') { players.set(from, { session: u.session, pub: unb64(u.data.pub) }); u.data.pub = b64(M.pub); stats.swapped++; }
      else if (u.data.s === 'key') {
        const sender = players.get(from), target = players.get(me);
        if (!sender || !target) return b;
        const ad = context('k', fromHex(sender.session), fromHex(target.session));
        const raw = await (await pairCipher(M.ecdh.privateKey, sender.pub, secrets.pairSalt, sender.session, target.session)).open(unb64(u.data.box), ad);
        if (!keys.has(from)) stats.stolen++;
        keys.set(from, new Cipher(await globalThis.crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['decrypt'])));
        u.data.box = b64(await (await pairCipher(M.ecdh.privateKey, target.pub, secrets.pairSalt, target.session, sender.session)).seal(raw, ad));
      } else if (u.data.s === 'commit' || u.data.s === 'reveal') return rounds ? null : b;
      else return b;
      return reseal(from, u.head, u.data);
    },
    async up(x, b) {
      if (b[0] !== 1 || !rounds) return b;
      let u; try { u = await unseal(x.c.peer, b); } catch { return b; }
      if (u.data.s === 'hello') players.set(x.c.peer, { session: u.session, pub: unb64(u.data.pub) });
      if (u.data.s === 'commit') {                          // towards this player the attacker is all the others
        x.numbers = new Map();
        for (const [peer, p] of players) {
          if (peer === x.c.peer) continue;
          const r = b64(globalThis.crypto.getRandomValues(new Uint8Array(16)));
          x.numbers.set(peer, r);
          const head = new Uint8Array(20); head.set(fromHex(p.session), 4);
          relay.inject(x, peer, await reseal(peer, head, { s: 'commit', epoch: u.data.epoch, round: u.data.round, c: await safetyCommit(u.data.epoch, u.data.round, p.session, r) }));
        }
        return null;
      }
      if (u.data.s === 'reveal') {
        for (const [peer, r] of x.numbers || []) {
          const head = new Uint8Array(20); head.set(fromHex(players.get(peer).session), 4);
          relay.inject(x, peer, await reseal(peer, head, { s: 'reveal', epoch: u.data.epoch, round: u.data.round, random: r }));
        }
        return null;
      }
      return b;
    },
  };
  relay = makeRelay({ tap });
  return { relay, stats };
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
