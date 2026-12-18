// An attacker that knows room name and password and sits between the players and the relay (man in the middle).
// It swaps the public keys in the hellos for its own, re-wraps the sending keys and reads all data; with `rounds` it
// also plays the rounds of the safety code towards every player (it must commit before it sees the player's number).
// Its tap works on the binary messages of each player: up(x, bytes, to) on the way to the relay, down(x, from, bytes)
// on the way back; both return the bytes to pass on, other bytes, or null. The fake relay (fakes.js) calls the tap
// itself; tapped() puts it on the wire of the real relay client (relay.js).
import { roomSecrets, sessionKeys, pairCipher, context, Cipher, safetyCommit } from '../secure.js';

const hex = b => Array.from(b, v => v.toString(16).padStart(2, '0')).join('');
const fromHex = h => Uint8Array.from(h.match(/../g), x => parseInt(x, 16));
const b64 = b => Buffer.from(b).toString('base64'), unb64 = t => new Uint8Array(Buffer.from(t, 'base64'));
const enc = new TextEncoder(), dec = new TextDecoder();

export async function makeAttacker({ room = 'Lan Party', password, rounds, keyRounds }) {
  const secrets = await roomSecrets(room, password, keyRounds), M = await sessionKeys();
  const players = new Map(), keys = new Map(), stats = { swapped: 0, stolen: 0, read: 0, unreadable: 0 };
  const attacker = { stats, inject: null };   // inject(x, from, bytes): set by the relay it sits on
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
        keys.set(from, new Cipher(await globalThis.crypto.subtle.importKey('raw', raw.subarray(0, 32), 'AES-GCM', false, ['decrypt'])));   // then the name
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
          attacker.inject(x, peer, await reseal(peer, head, { s: 'commit', epoch: u.data.epoch, round: u.data.round, c: await safetyCommit(u.data.epoch, u.data.round, p.session, r) }));
        }
        return null;
      }
      if (u.data.s === 'reveal') {
        for (const [peer, r] of x.numbers || []) {
          const head = new Uint8Array(20); head.set(fromHex(players.get(peer).session), 4);
          attacker.inject(x, peer, await reseal(peer, head, { s: 'reveal', epoch: u.data.epoch, round: u.data.round, random: r }));
        }
        return null;
      }
      return b;
    },
  };
  attacker.tap = tap;
  return attacker;
}

// Puts the tap of an attacker between a relay connection (the interface of relay.js) and the player: everything binary
// in both directions goes through it, in order per player. Returns a function for connect({ connect }).
export function tapped(base, attacker) {
  return o => {
    const x = { up: Promise.resolve(), down: Promise.resolve() };
    const give = (from, b) => { if (!x.gone && o.bin) o.bin(from, b); };
    x.c = base({ ...o, bin: (from, b) => {
      const copy = b.slice();
      x.down = x.down.then(() => attacker.tap.down(x, from, copy)).then(r => { if (r) give(from, r); }).catch(() => {});
    } });
    const send = x.c.sendBin.bind(x.c), close = x.c.close.bind(x.c);
    x.c.sendBin = (b, to) => {
      const copy = b.slice();
      x.up = x.up.then(() => attacker.tap.up(x, copy, to)).then(r => { if (r) send(r, to); }).catch(() => {});
    };
    x.c.close = () => { x.gone = true; close(); };
    attacker.inject = (y, from, b) => { y.down = y.down.then(() => { if (!y.gone && y.o) y.o.bin(from, b); }); };
    x.o = o;
    return x.c;
  };
}
