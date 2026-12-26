// BlindSwitchClient – secure.js: optional end-to-end encryption on top of the connection (relay and direct links).
// On when connect() gets a password. The relay then sees neither room name, password nor player names, and only sealed
// bytes: it cannot read, change, redirect or replay anything. Needs the Web Crypto API (https, localhost, file:// or Node).
//
// Keys (all with Web Crypto):
//   secret   = PBKDF2-SHA256(password, PBKDF2-SHA256(ROOM NAME, LABEL, rounds), rounds)   room name: spaces collapsed,
//              upper case; rounds: 600 000 by default (option `rounds`, all players must use the same)
//   room id  = HKDF(secret, "room id"), 16 bytes as hex: the room the relay sees; another password is another room
//   room key = HKDF(secret, "packets"): AES-256-GCM, seals only the handshake below
//   pair salt= HKDF(secret, "pair salt"): salt of the ECDH pair keys, so they need the password as well
// Every connection makes a fresh ECDH key pair (P-256), a random session (8 bytes) and a random sending key. Handshake,
// sealed with the room key: hello {s:'hello', pub, know} introduces a player's public key; with it both sides derive a
// pair key (ECDH + HKDF) and hand over their sending key and their real name {s:'key', box} (box: the pair key seals the
// 32 bytes of the key, then the name). All game data is sealed with the sender's sending key. Forward secrecy: the
// sending keys and names only travel under pair keys, so a recording stays closed even when the password becomes known
// later. When a member leaves or joins, everybody makes a new sending key: who left cannot read on, and who joins
// cannot open what was sent before (a recording the relay kept).
//
// A member shows up in `members` only once its key and ours are exchanged, so the game can send to it right away.
// Safety code: 12 digits made in a round of commit and reveal (like ZRTP). The same code for everybody means that nobody
// (a relay that guessed name and password) sits in between; compare it aloud or in a chat.
//
// On the wire (binary messages of the connection below, never packed):
//   [1][12 nonce][sealed: 4 to, 8 session, 8 seq, JSON]   handshake, room key, additional data 'h' + sender
//   [2][8 seq][sealed JSON]   message      sending key, nonce = seq, additional data 'm' + sender + receiver
//   [3][8 seq][sealed bytes]  binary       sending key, additional data 'p' + sender + receiver
//   [4], [5]: like 2 and 3, packed with Deflate before sealing (additional data 'M', 'P'): only when smaller
//   [6][2 id][index][count][piece]   a part of a longer one: sealed messages over 15 000 bytes go in parts, so they pass
//   the relay's 16 kB limit (the relay below cannot pack or split what is sealed)
// seq counts per connection (top bit: for one member only); a receiver takes only higher numbers (replay protection).

import { deflate, inflate, canPack, callGame } from './relay.js';

export const ROUNDS = 600000;              // OWASP recommendation for PBKDF2-SHA256; every guess costs twice that
const LABEL = 'BlindSwitchClient secure v1';
const NONCE = 12, OVERHEAD = NONCE + 16, SEQ = 8, HEAD = 20;
const HS = 1, MSG = 2, BIN = 3, ZMSG = 4, ZBIN = 5, PART = 6, PART_SIZE = 15000, MAX_PARTS = 64;
const DIRECT = 1n << 63n;
const enc = new TextEncoder(), dec = new TextDecoder();
const subtle = () => globalThis.crypto && globalThis.crypto.subtle;
const random = n => globalThis.crypto.getRandomValues(new Uint8Array(n));
const hex = b => Array.from(new Uint8Array(b), v => v.toString(16).padStart(2, '0')).join('');
const fromHex = h => Uint8Array.from(h.match(/../g) || [], x => parseInt(x, 16));
const b64 = b => { let s = ''; for (let i = 0; i < b.length; i += 0x8000) s += String.fromCharCode(...b.subarray(i, i + 0x8000)); return btoa(s); };
const unb64 = t => { const s = atob(t), out = new Uint8Array(s.length); for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i); return out; };

// At most 32 characters (whole ones, not halves of an emoji), as on the relay
const cleanName = name => [...String(name || '').trim()].slice(0, 32).join('') || 'Player';

/** The room name as it is compared: printable, spaces collapsed (case is ignored as well). */
export const cleanRoomName = name => String(name || '').replace(/[\u0000-\u001f\u007f]/g, '').trim().replace(/\s+/g, ' ');

// ---------- keys ----------
/** AES-GCM with one key: the room key, a pair key or a sending key. */
export class Cipher {
  constructor(key) { this.key = key; }
  async seal(plain, ad) {                                    // random nonce in front
    const iv = random(NONCE), ct = new Uint8Array(await subtle().encrypt({ name: 'AES-GCM', iv, additionalData: ad }, this.key, plain));
    const out = new Uint8Array(NONCE + ct.length); out.set(iv); out.set(ct, NONCE); return out;
  }
  async open(sealed, ad) {
    if (sealed.length < OVERHEAD) throw new Error('too short');
    return new Uint8Array(await subtle().decrypt({ name: 'AES-GCM', iv: sealed.subarray(0, NONCE), additionalData: ad }, this.key, sealed.subarray(NONCE)));
  }
  async sealAt(iv, plain, ad) { return new Uint8Array(await subtle().encrypt({ name: 'AES-GCM', iv, additionalData: ad }, this.key, plain)); }
  async openAt(iv, sealed, ad) { return new Uint8Array(await subtle().decrypt({ name: 'AES-GCM', iv, additionalData: ad }, this.key, sealed)); }
}

async function pbkdf2(secret, salt, rounds) {
  const base = await subtle().importKey('raw', secret, 'PBKDF2', false, ['deriveBits']);
  return new Uint8Array(await subtle().deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations: rounds }, base, 256));
}
const hkdfParams = info => ({ name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(32), info: enc.encode(`${LABEL} ${info}`) });
async function hkdfBytes(base, info, n) { return new Uint8Array(await subtle().deriveBits(hkdfParams(info), base, n * 8)); }

const cache = new Map();
/**
 * What the relay gets (the room id) and the keys of the room. Slow on purpose (2 × `rounds` PBKDF2, about 0.2 s on a PC,
 * a second or two on a phone): every guess of name and password costs as much. Kept per page, so a reconnect is instant.
 * @returns {Promise<{ roomId: string, cipher: Cipher, pairSalt: Uint8Array }>}
 */
export function roomSecrets(room, password, rounds = ROUNDS) {
  const key = rounds + '\n' + cleanRoomName(room).toUpperCase() + '\n' + password;
  if (!cache.has(key)) {
    const p = (async () => {
      if (!subtle()) throw new Error('Encryption needs a secure page (https, localhost or a file)');
      if (!password) throw new Error('Encryption needs a password');
      const nameBits = await pbkdf2(enc.encode(cleanRoomName(room).toUpperCase()), enc.encode(LABEL), rounds);
      const secret = await pbkdf2(enc.encode(password), nameBits, rounds);
      const base = await subtle().importKey('raw', secret, 'HKDF', false, ['deriveBits', 'deriveKey']);
      const roomKey = await subtle().deriveKey(hkdfParams('packets'), base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
      return { roomId: hex(await hkdfBytes(base, 'room id', 16)), cipher: new Cipher(roomKey), pairSalt: await hkdfBytes(base, 'pair salt', 32) };
    })();
    p.catch(() => cache.delete(key));
    cache.set(key, p);
  }
  return cache.get(key);
}

const importAes = raw => subtle().importKey('raw', raw, 'AES-GCM', false, ['encrypt', 'decrypt']);
/** A new random sending key (made again whenever a member leaves or joins). */
export async function sendingKey() { const raw = random(32); return { raw, cipher: new Cipher(await importAes(raw)) }; }
/** The keys of one connection: ECDH key pair (the private key cannot be exported) and a sending key. */
export async function sessionKeys() {
  const ecdh = await subtle().generateKey({ name: 'ECDH', namedCurve: 'P-256' }, false, ['deriveBits']);
  return { ecdh, pub: new Uint8Array(await subtle().exportKey('raw', ecdh.publicKey)), send: await sendingKey() };
}
/** The key of two players: ECDH, then HKDF with the pair salt and both sessions (any order). */
export async function pairCipher(privateKey, otherPub, pairSalt, a, b) {
  const pub = await subtle().importKey('raw', otherPub, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const shared = new Uint8Array(await subtle().deriveBits({ name: 'ECDH', public: pub }, privateKey, 256));
  const base = await subtle().importKey('raw', shared, 'HKDF', false, ['deriveKey']);
  const key = await subtle().deriveKey({ name: 'HKDF', hash: 'SHA-256', salt: pairSalt, info: enc.encode(`${LABEL} pair ${[a, b].sort().join(' ')}`) },
    base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
  return new Cipher(key);
}

/** Additional data: a kind letter, then 32-bit numbers or bytes. */
export function context(kind, ...parts) {
  const out = [kind.charCodeAt(0)];
  for (const p of parts) {
    if (typeof p === 'number') out.push(p >>> 24, (p >>> 16) & 255, (p >>> 8) & 255, p & 255);
    else out.push(...p);
  }
  return new Uint8Array(out);
}
const nonceOf = seq8 => { const iv = new Uint8Array(NONCE); iv[0] = 1; iv.set(seq8, 4); return iv; };

// ---------- safety code ----------
const sha = async text => hex(await subtle().digest('SHA-256', enc.encode(`${LABEL} ${text}`)));
/** Who is in a round: all sessions and public keys a player exchanges data with. */
export const safetyEpoch = keys => sha('epoch ' + keys.map(k => `${k.session}:${b64(k.pub)}`).sort().join(' | '));
export const safetyCommit = (epoch, round, session, rnd) => sha(`commit ${epoch} ${round} ${session} ${rnd}`);
export async function safetyCode(epoch, round, numbers) {
  const h = fromHex(await sha(`code ${epoch} ${round} ` + numbers.map(n => `${n.session}:${n.random}`).sort().join(' | ')));
  let n = 0;
  for (let i = 0; i < 5; i++) n = n * 256 + h[i];
  return String(n % 1e12).padStart(12, '0').replace(/(\d{4})(?=\d)/g, '$1 ');
}

// ---------- the connection ----------
// o: like connect(), plus password (required here), rounds, safety(code). `base` opens the connection below (relay and
// direct links) with the same interface. Result: like connect(), plus safetyCode, room (cleaned name), ready(peer),
// and the counters rejected (could not be opened) and replayed (opened but old, sent again or from an unknown session).
export function connectSecure(o, base) {
  const name = cleanName(o.name), nameBytes = enc.encode(name);
  const pack = o.pack !== false && canPack, packMin = o.packMin || 90;
  let partId = 0; const parts = {};
  const session = random(SEQ), sessionHex = hex(session);
  let inner = null, closed = false, secrets = null, keys = null, seq = 0;
  let relayMembers = [], host = 0, shown = '';
  const senders = new Map(), gone = new Set(), askedAt = new Map();
  let tx = Promise.resolve(), rx = Promise.resolve(), rekeying = Promise.resolve(), sasChain = Promise.resolve();
  let sas = null, sasTimer = 0; const sasPending = new Map(), lastRound = new Map();
  const live = () => !closed && inner && inner.peer;
  const isMember = peer => relayMembers.some(m => m.peer === peer);

  const c = {
    get peer() { return inner ? inner.peer : 0; }, get host() { return host; }, get num() { return inner ? inner.num : 0; },
    get maxMembers() { return (inner && inner.maxMembers) || 0; },
    get sent() { return inner ? inner.sent : 0; }, get received() { return inner ? inner.received : 0; },
    members: [], safetyCode: '', room: cleanRoomName(o.room), encrypted: true, rejected: 0, replayed: 0,
    send: (data, to) => { if (live()) sendData(false, to, enc.encode(JSON.stringify(data))); },
    sendBin: (bytes, to) => { if (live()) sendData(true, to, bytes.slice()); },
    close: () => { if (closed) return; closed = true; clearTimeout(sasTimer); if (inner) inner.close(); },
    direct: peer => !!(inner && inner.direct && inner.direct(peer)),
    lan: peer => !!(inner && inner.lan && inner.lan(peer)),
    paths: () => (inner && inner.paths ? inner.paths() : { direct: 0, relay: 0, lan: 0 }),
    info: peer => (inner && inner.info ? inner.info(peer) : Promise.resolve({ state: 'relay', why: 'not connected' })),
    ready: peer => { const s = senders.get(peer); return !!(s && s.ready && s.keyed); },
  };

  (async () => {
    if (o.status) o.status('keys');
    secrets = await roomSecrets(o.room, o.password, o.rounds || ROUNDS);
    keys = await sessionKeys();
    if (closed) return;
    inner = base({
      ...o, password: undefined, room: secrets.roomId, name: 'Player', pack: false,   // sealed bytes do not shrink
      joined: () => { if (!closed && o.joined) o.joined(c); },
      members: (list, h) => { if (!closed) receiveMembers(list, h); },
      msg: () => {},                                         // everything of ours is binary; plain text is not from a member
      bin: (from, bytes) => { if (!closed) receive(from, bytes); },
      closed: why => { if (closed) return; closed = true; clearTimeout(sasTimer); if (o.closed) o.closed(why); },
    });
  })().catch(err => {
    if (closed) return;
    closed = true;
    if (o.closed) o.closed({ code: 'crypto', message: err.message || 'Encryption failed' });
  });

  // ---------- sending ----------
  // Sealing runs in parallel, the connection gets the results in the order of the calls. Long ones go in parts.
  function inTurn(sealed, to) {
    tx = tx.then(() => sealed).then(b => {
      if (!live()) return;
      if (b.length <= PART_SIZE) { inner.sendBin(b, to); return; }
      const n = Math.ceil(b.length / PART_SIZE), id = ++partId & 65535;
      if (n > MAX_PARTS) { console.warn(`BlindSwitchClient: message too long, not sent (${b.length} bytes sealed, at most ${PART_SIZE * MAX_PARTS})`); return; }
      for (let i = 0; i < n; i++) {
        const piece = b.subarray(i * PART_SIZE, (i + 1) * PART_SIZE), out = new Uint8Array(5 + piece.length);
        out[0] = PART; out[1] = id >> 8; out[2] = id & 255; out[3] = i; out[4] = n; out.set(piece, 5);
        inner.sendBin(out, to);
      }
    }).catch(() => {});
  }
  // Packed first when that makes it smaller (the kind letter in the additional data says so, nobody can flip it).
  function sendData(binary, to, plain) {
    const head = new Uint8Array(1 + SEQ);
    new DataView(head.buffer).setBigUint64(1, BigInt(++seq) | (to ? DIRECT : 0n));
    const from = inner.peer, cipher = keys.send.cipher;
    const packed = pack && plain.length >= packMin ? deflate(plain).then(z => (z.length < plain.length ? z : null), () => null) : Promise.resolve(null);
    inTurn(packed.then(z => {
      head[0] = binary ? (z ? ZBIN : BIN) : (z ? ZMSG : MSG);
      const kind = binary ? (z ? 'P' : 'p') : (z ? 'M' : 'm');
      return cipher.sealAt(nonceOf(head.subarray(1)), z || plain, context(kind, from, to || 0));
    }).then(ct => {
      const out = new Uint8Array(head.length + ct.length); out.set(head); out.set(ct, head.length); return out;
    }), to);
  }
  function sendHandshake(to, data) {
    if (!live()) return;
    const body = enc.encode(JSON.stringify(data)), full = new Uint8Array(HEAD + body.length), v = new DataView(full.buffer);
    v.setUint32(0, to || 0); full.set(session, 4); v.setBigUint64(12, BigInt(++seq)); full.set(body, HEAD);
    inTurn(secrets.cipher.seal(full, context('h', inner.peer)).then(s => { const out = new Uint8Array(1 + s.length); out[0] = HS; out.set(s, 1); return out; }), to);
  }
  const sendHello = to => sendHandshake(to, { s: 'hello', pub: b64(keys.pub), know: [...senders.values()].map(s => s.session) });
  // What a key message carries, sealed with the pair key: the sending key, then the name.
  const keyAndName = raw => { const out = new Uint8Array(32 + nameBytes.length); out.set(raw); out.set(nameBytes, 32); return out; };

  // ---------- members ----------
  function receiveMembers(list, h) {
    const before = new Set(relayMembers.map(m => m.peer));
    relayMembers = list; host = h;
    const now = new Set(list.map(m => m.peer));
    // A session that left never counts again on this connection: the relay cannot list it once more and play it back.
    for (const [peer, s] of senders) if (!now.has(peer)) { gone.add(s.session); senders.delete(peer); }
    for (const [peer, s] of senders) offerKey(peer, s);
    // Who left cannot read on; who joins cannot open what was sent before (not on our own first list: our key is new).
    if ([...before].some(p => !now.has(p)) || (before.size && list.some(m => !before.has(m.peer)))) rekey();
    if (list.some(m => !before.has(m.peer))) sendHello();    // somebody new: introduce ourselves
    update();
  }
  // The members the game sees: itself, and everybody whose key and ours are exchanged.
  function update() {
    if (!inner) return;
    c.members = relayMembers.filter(m => m.peer === inner.peer || c.ready(m.peer))
      .map(m => ({ ...m, name: m.peer === inner.peer ? name : senders.get(m.peer).name }));
    const sig = host + '|' + c.members.map(m => m.peer + ':' + m.name).join(',');
    if (sig !== shown) { shown = sig; callGame(o.members, c.members, host); }
    updateSafetyCode();
  }

  // Our sending key goes only to a member the relay lists whose hello knows our session: never to a session that only
  // sent a hello. Otherwise a relay that knows the password could invent a member, collect our key and read along.
  function offerKey(peer, s) {
    if (s.keyed || !s.live || !s.pair || !isMember(peer)) return;
    s.keyed = true;
    sendKey(peer, s);
    update();
  }
  async function sendKey(peer, s) {
    await rekeying;                                          // a member that just joined gets the key made for it
    let raw, box;
    do {                                                     // a rekey meanwhile: seal the new one
      raw = keys.send.raw;
      box = await s.pair.seal(keyAndName(raw), context('k', fromHex(sessionHex), fromHex(s.session)));
      if (closed || senders.get(peer) !== s) return;
    } while (raw !== keys.send.raw);
    sendHandshake(peer, { s: 'key', box: b64(box) });
  }
  // A new sending key for those in the room; the key messages go out before anything sealed with it.
  function rekey() {
    rekeying = rekeying.then(async () => {
      if (closed) return;
      const fresh = await sendingKey();
      const targets = [...senders].filter(([, s]) => s.keyed);
      const boxes = await Promise.all(targets.map(([, s]) => s.pair.seal(keyAndName(fresh.raw), context('k', fromHex(sessionHex), fromHex(s.session)))));
      if (closed) return;
      keys.send = fresh;
      targets.forEach(([peer, s], i) => { if (senders.get(peer) === s) sendHandshake(peer, { s: 'key', box: b64(boxes[i]) }); });
      for (const [peer, s] of senders) if (s.keyed && !targets.some(([, t]) => t === s)) sendKey(peer, s);
    }).catch(() => {});
  }
  // Repairs of lost handshake messages (the relay drops data over its limits): at most every 3 s per member and kind.
  function allowRepair(peer, what) {
    const k = peer + ' ' + what;
    if (Date.now() - (askedAt.get(k) || 0) < 3000) return false;
    if (askedAt.size > 256) askedAt.clear();
    askedAt.set(k, Date.now());
    return true;
  }
  const askAgain = (peer, what) => { if (allowRepair(peer, what)) sendHandshake(peer, { s: what }); };
  const helloAgain = peer => { if (allowRepair(peer, 'hello')) sendHello(peer); };

  // ---------- receiving ----------
  function receive(from, bytes) {
    if (bytes.length < 2) return;
    const tag = bytes[0], body = bytes.subarray(1);
    if (tag === PART) {                                      // a part: [id 2][index][count][piece]
      if (body.length < 5) return;
      const id = body[0] << 8 | body[1], i = body[2], n = body[3], key = from + ':' + id;
      if (n > MAX_PARTS || i >= n) return;
      const a = parts[key] || (parts[key] = { n, got: 0, s: [], len: 0 });
      if (a.s[i] === undefined) { a.s[i] = body.slice(4); a.got++; a.len += body.length - 4; }
      if (a.got === a.n) {
        delete parts[key];
        const whole = new Uint8Array(a.len); let p = 0;
        for (const x of a.s) { whole.set(x, p); p += x.length; }
        receive(from, whole);
      }
      const keys = Object.keys(parts); if (keys.length > 16) delete parts[keys[0]];
      return;
    }
    const json = plain => { let d; try { d = JSON.parse(dec.decode(plain)); } catch { return; } callGame(o.msg, from, d); };
    const bin = plain => callGame(o.bin, from, plain);
    if (tag === HS) inOrder(() => openHandshake(from, body));
    else if (tag === MSG) inOrder(() => openFromSender(from, 'm', body, json));
    else if (tag === BIN) inOrder(() => openFromSender(from, 'p', body, bin));
    else if (tag === ZMSG) inOrder(() => openFromSender(from, 'M', body, p => inflate(p).then(json)));
    else if (tag === ZBIN) inOrder(() => openFromSender(from, 'P', body, p => inflate(p).then(bin)));
  }
  // One after the other: keys arrive before the data sealed with them.
  function inOrder(job) { rx = rx.then(() => (closed ? null : job())).catch(() => { c.rejected++; }); }

  async function openFromSender(from, kind, sealed, deliver) {
    const s = senders.get(from);
    if (!s || !s.ready) {
      c.replayed++;
      // Data from a member we cannot read: its hello or key got lost. Ask for what is missing.
      if (isMember(from)) { if (!s) askAgain(from, 'hello?'); else if (!s.live) helloAgain(from); else if (!s.cipher) askAgain(from, 'key?'); }
      return;
    }
    if (sealed.length < SEQ + 16) return;
    const number = new DataView(sealed.buffer, sealed.byteOffset).getBigUint64(0);
    let plain;
    try {
      plain = await s.cipher.openAt(nonceOf(sealed.subarray(0, SEQ)), sealed.subarray(SEQ), context(kind, from, number & DIRECT ? inner.peer : 0));
    } catch {
      c.rejected++;
      if (++s.fails >= 8) askAgain(from, 'key?');            // many in a row: we probably missed a new sending key
      return;
    }
    s.fails = 0;
    const n = number & ~DIRECT;
    if (s.ready && n > s.seq) { s.seq = n; await deliver(plain); } else c.replayed++;
  }

  async function openHandshake(from, sealed) {
    const plain = await secrets.cipher.open(sealed, context('h', from));
    if (plain.length < HEAD) return;
    const v = new DataView(plain.buffer, plain.byteOffset), to = v.getUint32(0);
    if (to !== 0 && to !== inner.peer) return;               // meant for somebody else
    const sess = hex(plain.subarray(4, 12)), n = v.getBigUint64(12);
    let d; try { d = JSON.parse(dec.decode(plain.subarray(HEAD))); } catch { return; }
    if (!d || typeof d !== 'object') return;
    if (d.s === 'hello') await receiveHello(from, sess, n, d);
    else if (d.s === 'key') await receiveKey(from, sess, n, d);
    else if (d.s === 'commit') receiveCommit(sess, d);
    else if (d.s === 'reveal') receiveReveal(sess, d);
    else if (d.s === 'key?' || d.s === 'hello?') {
      const s = senders.get(from);
      if (!s || s.session !== sess || n <= s.seq || Date.now() - s.answered < 2000) {
        if (!s && d.s === 'hello?' && isMember(from)) helloAgain(from);   // it does not know us either
        return;
      }
      s.seq = n; s.answered = Date.now();
      if (d.s === 'hello?' || !s.live) sendHello(from); else if (s.keyed) await sendKey(from, s);
    }
  }

  async function receiveHello(from, sess, n, d) {
    if (gone.has(sess) || !isMember(from)) { c.replayed++; return; }   // only listed members, never a session that left
    let s = senders.get(from);
    if (s && s.live && s.session !== sess) { c.replayed++; return; }   // an old hello of a live member
    const isNew = !s || s.session !== sess;
    if (isNew) {
      let pub; try { pub = unb64(String(d.pub || '')); } catch { return; }
      if (pub.length !== 65) return;
      s = { session: sess, seq: 0n, live: false, name: 'Player', pub, pair: null, cipher: null, ready: false, keyed: false, fails: 0, answered: 0 };
      try { s.pair = await pairCipher(keys.ecdh.privateKey, pub, secrets.pairSalt, sessionHex, sess); } catch { return; }
      if (gone.has(sess) || !isMember(from)) return;          // it left while the key was derived
    } else if (n <= s.seq) { c.replayed++; return; }
    s.seq = n;
    // Live once its hello lists our own fresh session: a recording of an older session cannot.
    s.live = Array.isArray(d.know) && d.know.includes(sessionHex);
    senders.set(from, s);
    if (isNew) sendHello();                                  // tell the new session that we know it
    offerKey(from, s);
    checkReady(s);
  }

  async function receiveKey(from, sess, n, d) {
    const s = senders.get(from);
    if (!s || s.session !== sess || n <= s.seq) { c.replayed++; return; }
    s.seq = n;
    const plain = await s.pair.open(unb64(String(d.box || '')), context('k', fromHex(sess), fromHex(sessionHex)));
    if (plain.length < 32) return;
    s.cipher = new Cipher(await importAes(plain.subarray(0, 32)));
    s.name = cleanName(dec.decode(plain.subarray(32)));
    s.fails = 0;
    checkReady(s);
  }

  function checkReady(s) {
    s.ready = s.live && !!s.cipher && [...senders.values()].includes(s);
    update();
  }

  // ---------- safety code: one round of commit and reveal for every set of members ----------
  function sasNext(job) { sasChain = sasChain.then(() => (closed ? null : job())).catch(() => {}); }
  function showCode(code) {
    if (code === c.safetyCode) return;
    c.safetyCode = code;
    callGame(o.safety, code);
  }
  function updateSafetyCode() {
    sasNext(async () => {
      // Everybody who holds our sending key or whose data we take is in the round.
      const list = [{ session: sessionHex, pub: keys.pub }];
      for (const s of senders.values()) if (s.keyed || s.ready) list.push({ session: s.session, pub: s.pub });
      if (list.length < 2) { sas = null; clearTimeout(sasTimer); showCode(''); return; }
      const epoch = await safetyEpoch(list);
      if (closed || (sas && sas.epoch === epoch)) return;
      // The same members as before (somebody came and left again) are the same epoch: go on with the next round
      // number, so that commits of the earlier rounds do not count.
      const r = (lastRound.get(epoch) || 0) + 1;
      await startRound(epoch, r, r, list.slice(1).map(k => k.session));
    });
  }
  // A fresh random number and its commit to everybody; commits that came early count; a higher round of the others is
  // taken over; a round that does not finish within 5 s starts again (up to 3 more times).
  async function startRound(epoch, first, round, others) {
    clearTimeout(sasTimer);
    for (const k of sasPending.keys()) { const [e, r] = k.split('/'); if (e === epoch) round = Math.max(round, Number(r)); }
    const early = sasPending.get(`${epoch}/${round}`) || new Map();
    for (const k of [...sasPending.keys()]) if (k.startsWith(epoch + '/')) sasPending.delete(k);
    const me = { epoch, round, random: b64(random(16)), others: new Set(others), commits: new Map(), reveals: new Map(), revealed: false };
    for (const [sess, cm] of early) if (me.others.has(sess)) me.commits.set(sess, cm);
    sas = me;
    lastRound.set(epoch, Math.max(round, lastRound.get(epoch) || 0));
    if (lastRound.size > 64) lastRound.delete(lastRound.keys().next().value);
    showCode('');
    const cm = await safetyCommit(epoch, round, sessionHex, me.random);
    if (closed || sas !== me) return;
    sendHandshake(0, { s: 'commit', epoch, round, c: cm });
    if (round < first + 3) sasTimer = setTimeout(() => sasNext(() => (sas === me && !c.safetyCode ? startRound(epoch, first, round + 1, others) : null)), 5000);
    await safetyStep();
  }
  async function safetyStep() {
    const me = sas;
    if (!me) return;
    const all = map => [...me.others].every(s => map.has(s));
    if (!me.revealed && all(me.commits)) { me.revealed = true; sendHandshake(0, { s: 'reveal', epoch: me.epoch, round: me.round, random: me.random }); }
    if (!me.revealed || !all(me.reveals) || c.safetyCode) return;
    const code = await safetyCode(me.epoch, me.round, [{ session: sessionHex, random: me.random }, ...[...me.reveals].map(([session, r]) => ({ session, random: r }))]);
    if (closed || sas !== me) return;
    clearTimeout(sasTimer);
    showCode(code);
  }
  function receiveCommit(sess, d) {
    const epoch = String(d.epoch || ''), round = Number(d.round), cm = String(d.c || '');
    if (!/^[0-9a-f]{64}$/.test(epoch) || !/^[0-9a-f]{64}$/.test(cm) || !(round >= 1 && round <= 64)) return;
    sasNext(async () => {
      if (sas && sas.epoch === epoch && round === sas.round) {
        if (!sas.others.has(sess) || sas.commits.has(sess)) return;   // the first commit counts
        sas.commits.set(sess, cm);
        await safetyStep();
        return;
      }
      if (sas && sas.epoch === epoch && round < sas.round) return;
      const k = `${epoch}/${round}`;                       // a round or epoch we are not in yet: keep it for startRound
      if (!sasPending.has(k)) { if (sasPending.size >= 32) sasPending.delete(sasPending.keys().next().value); sasPending.set(k, new Map()); }
      const early = sasPending.get(k);
      if (early.size < 16 && !early.has(sess)) early.set(sess, cm);
      if (sas && sas.epoch === epoch) await startRound(epoch, round, round, [...sas.others]);
    });
  }
  function receiveReveal(sess, d) {
    const rnd = String(d.random || '').slice(0, 64);
    sasNext(async () => {
      const me = sas;
      if (!me || d.epoch !== me.epoch || Number(d.round) !== me.round) return;
      if (!me.others.has(sess) || !me.commits.has(sess) || me.reveals.has(sess)) return;
      if (await safetyCommit(me.epoch, me.round, sess, rnd) !== me.commits.get(sess)) return;   // not the number it committed to
      if (sas !== me) return;
      me.reveals.set(sess, rnd);
      await safetyStep();
    });
  }

  return c;
}
