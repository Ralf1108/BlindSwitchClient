// BlindSwitchClient – relay.js: connection to the BlindSwitch relay server (https://github.com/Ralf1108/Blindswitch).
// The relay forwards messages between the members of a room and knows neither the game nor the password:
// a room is an id derived from room name and password. No DOM, runs in Node as well.

// ---------- SHA-256 (room id and the relay's proof of work) ----------
// Own implementation: the proof of work takes about 2^18 hashes; crypto.subtle is asynchronous per hash and too slow for that.
const K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da, 0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2]);
const W = new Uint32Array(64);

export function sha256(msg) { // Uint8Array -> Uint8Array(32)
  const l = msg.length, n = ((l + 9 + 63) >> 6) << 6, b = new Uint8Array(n);
  b.set(msg); b[l] = 0x80;
  const dv = new DataView(b.buffer);
  dv.setUint32(n - 8, Math.floor(l / 0x20000000)); dv.setUint32(n - 4, (l << 3) >>> 0);
  let h0 = 0x6a09e667, h1 = 0xbb67ae85, h2 = 0x3c6ef372, h3 = 0xa54ff53a, h4 = 0x510e527f, h5 = 0x9b05688c, h6 = 0x1f83d9ab, h7 = 0x5be0cd19;
  for (let o = 0; o < n; o += 64) {
    for (let i = 0; i < 16; i++) W[i] = dv.getUint32(o + i * 4);
    for (let i = 16; i < 64; i++) {
      const a = W[i - 15], c = W[i - 2];
      W[i] = (W[i - 16] + ((a >>> 7 | a << 25) ^ (a >>> 18 | a << 14) ^ (a >>> 3)) + W[i - 7] + ((c >>> 17 | c << 15) ^ (c >>> 19 | c << 13) ^ (c >>> 10))) | 0;
    }
    let a = h0, b2 = h1, c = h2, d = h3, e = h4, f = h5, g2 = h6, h = h7;
    for (let i = 0; i < 64; i++) {
      const t1 = (h + ((e >>> 6 | e << 26) ^ (e >>> 11 | e << 21) ^ (e >>> 25 | e << 7)) + ((e & f) ^ (~e & g2)) + K[i] + W[i]) | 0;
      const t2 = (((a >>> 2 | a << 30) ^ (a >>> 13 | a << 19) ^ (a >>> 22 | a << 10)) + ((a & b2) ^ (a & c) ^ (b2 & c))) | 0;
      h = g2; g2 = f; f = e; e = (d + t1) | 0; d = c; c = b2; b2 = a; a = (t1 + t2) | 0;
    }
    h0 = (h0 + a) | 0; h1 = (h1 + b2) | 0; h2 = (h2 + c) | 0; h3 = (h3 + d) | 0; h4 = (h4 + e) | 0; h5 = (h5 + f) | 0; h6 = (h6 + g2) | 0; h7 = (h7 + h) | 0;
  }
  const out = new Uint8Array(32), ov = new DataView(out.buffer);
  [h0, h1, h2, h3, h4, h5, h6, h7].forEach((v, i) => ov.setUint32(i * 4, v >>> 0));
  return out;
}

const hex = b => Array.from(b, v => v.toString(16).padStart(2, '0')).join('');

// Room id: 32 hex digits from room name and password (another password is simply another room)
export const roomId = (name, password) => hex(sha256(new TextEncoder().encode(name + '\n' + password))).slice(0, 32);

// Proof of work for a new room: find n so that SHA-256(challenge ‖ n as 8 bytes) starts with `bits` zero bits.
const zeroBits = (h, bits) => { let i = 0; for (; bits >= 8; bits -= 8) if (h[i++]) return false; return !bits || (h[i] >> (8 - bits)) === 0; };
function proofBuffer(challenge) {
  const buf = new Uint8Array(24);
  for (let i = 0; i < 16; i++) buf[i] = parseInt(challenge.substr(i * 2, 2), 16);
  return buf;
}
export function checkProof(challenge, bits, n) {
  const buf = proofBuffer(challenge), dv = new DataView(buf.buffer);
  dv.setUint32(16, Math.floor(n / 4294967296)); dv.setUint32(20, n >>> 0);
  return zeroBits(sha256(buf), bits);
}
// In small chunks so the page keeps running. alive(): returning false aborts.
export function solveProof(challenge, bits, done, alive) {
  const buf = proofBuffer(challenge), dv = new DataView(buf.buffer);
  let n = 0;
  const run = () => {
    if (alive && !alive()) return;
    for (let k = 0; k < 20000; k++, n++) {
      dv.setUint32(16, Math.floor(n / 4294967296)); dv.setUint32(20, n >>> 0);
      if (zeroBits(sha256(buf), bits)) return done(n);
    }
    setTimeout(run, 0);
  };
  run();
}

// ---------- Packing ----------
// Binary packets on the relay carry one tag byte before the payload. Long messages are packed with Deflate (RFC 1951,
// no header, CompressionStream: browsers and Node) when that makes them smaller; packed ones over PART bytes go in parts.
const T_BIN = 1, T_Z = 2, T_ZPART = 3, T_ZBIN = 4, T_ZBINPART = 5, T_ALIVE = 6;   // T_ALIVE: sign of life, receivers drop it
const PART = 15000, MAX_PARTS = 32;
const WHOLE = 16000;                       // over this a message must go in parts: the relay (16 kB) closes the connection otherwise
const MAX_INFLATED = 32 << 20;             // a few kB can unpack to gigabytes: nobody in the room may fill our memory
export const canPack = !!(globalThis.CompressionStream && globalThis.DecompressionStream && globalThis.Response);
const pipe = (bytes, Ctor) => {
  const st = new Ctor('deflate-raw'), w = st.writable.getWriter();
  w.write(bytes).catch(() => {}); w.close().catch(() => {});
  return st.readable;
};
export const deflate = bytes => new globalThis.Response(pipe(bytes, globalThis.CompressionStream)).arrayBuffer().then(b => new Uint8Array(b));
export async function inflate(bytes) {
  const r = pipe(bytes, globalThis.DecompressionStream).getReader(), chunks = [];
  let len = 0, p = 0;
  for (;;) {
    const { done, value } = await r.read();
    if (done) break;
    len += value.length;
    if (len > MAX_INFLATED) { r.cancel().catch(() => {}); throw new Error('unpacked message too long'); }
    chunks.push(value);
  }
  const out = new Uint8Array(len);
  for (const x of chunks) { out.set(x, p); p += x.length; }
  return out;
}

// Calls a callback of the game. An error in it shows up in the console and does not disturb the connection.
export const callGame = (f, ...args) => { if (f) try { f(...args); } catch (e) { console.error(e); } };

// ---------- Connection ----------
// o: { url, room, name, maxMembers, pack (default true), packMin (default 90), alive (default 240000), status(code, bits), joined(c),
//      members(list, host), msg(from, data), bin(from, Uint8Array), closed({ code, message }) }
// alive: ms without anything sent over the relay after which a 1-byte sign of life goes to the room. The relay closes a
// room after 15 minutes without traffic (rooms.idle), also when all partners talk over direct links. 0: never.
// maxMembers: how many members the room may have, if this client creates it (the relay takes at most its own limit;
// relays before 1.2.0 ignore it). c.maxMembers: what the room takes (0: the relay does not say).
// patience: ms to wait for the first word of the relay, then closed({ code: 'connect', silent: true }) (default 0: as long as
// the browser waits). Option retry in connect.js sets it.
// Result c: { peer, host, num, maxMembers, members, sent, received, send(data, to), sendBin(bytes, to), close() }
// to 0 or omitted: to everybody else in the room. Messages arrive in the order they were sent, text and binary alike.
export function connect(o) {
  let ws, closed = false, entered = false, seq = 0, lastOut = Date.now(), aliveTimer = 0, silentTimer = 0;
  const alive = o.alive === undefined ? 240000 : o.alive;
  const pack = o.pack !== false && canPack, packMin = o.packMin || 90;
  let outQ = Promise.resolve(), inQ = Promise.resolve();   // one queue each way keeps the order while packing runs
  const parts = {};
  const c = { peer: 0, host: 0, num: 0, maxMembers: 0, members: [], sent: 0, received: 0, send() {}, sendBin() {}, close() { closed = true; } };
  const end = why => {
    if (closed) return;
    closed = true;
    clearInterval(aliveTimer); clearTimeout(silentTimer);
    try { ws.close(); } catch { /* already closed */ }
    if (o.closed) o.closed(why);
  };
  try { ws = new WebSocket(o.url.replace(/\/+$/, '') + '/v1'); }
  catch { setTimeout(() => end({ code: 'connect', message: 'Could not reach the multiplayer server' }), 0); return c; }
  ws.binaryType = 'arraybuffer';
  if (o.patience > 0) silentTimer = setTimeout(() => end({ code: 'connect', message: 'The multiplayer server does not answer', silent: true }), o.patience);
  const raw = s => { c.sent += s.length; lastOut = Date.now(); ws.send(s); };
  const enter = pow => raw(JSON.stringify(Object.assign({ type: 'enter', room: o.room, name: o.name || 'Player' }, o.maxMembers > 0 ? { maxMembers: Math.floor(o.maxMembers) } : {}, pow === undefined ? {} : { pow })));
  const open = () => !closed && ws.readyState === 1;

  const later = f => { inQ = inQ.then(() => (closed ? null : f())).catch(() => {}); };
  const deliver = (from, tag, body) => {
    if (tag === T_BIN) later(() => callGame(o.bin, from, body));
    else if (tag === T_Z) later(() => inflate(body).then(b => { if (!closed) callGame(o.msg, from, JSON.parse(new TextDecoder().decode(b))); }));
    else if (tag === T_ZBIN) later(() => inflate(body).then(b => { if (!closed) callGame(o.bin, from, b); }));
  };
  ws.onmessage = ev => {
    if (closed) return;
    if (typeof ev.data !== 'string') {           // binary packet: 4 bytes sender, 1 byte tag, then the payload
      const b = new Uint8Array(ev.data);
      if (b.length < 6) return;
      c.received += b.length;
      const from = new DataView(b.buffer, b.byteOffset).getUint32(0), tag = b[4], body = b.subarray(5);
      if ((tag === T_ZPART || tag === T_ZBINPART) && body.length > 4) {   // part of a long packed message: id (2), index, count
        const id = body[0] << 8 | body[1], i = body[2], n = body[3], key = from + ':' + tag + ':' + id;
        if (n > MAX_PARTS || i >= n) return;
        const a = parts[key] || (parts[key] = { n, got: 0, s: [], len: 0 });
        if (a.s[i] === undefined) { a.s[i] = body.slice(4); a.got++; a.len += body.length - 4; }
        if (a.got === a.n) {
          delete parts[key];
          const z = new Uint8Array(a.len); let p = 0;
          for (const x of a.s) { z.set(x, p); p += x.length; }
          deliver(from, tag === T_ZPART ? T_Z : T_ZBIN, z);
        }
        const keys = Object.keys(parts); if (keys.length > 16) delete parts[keys[0]];
      } else deliver(from, tag, body);
      return;
    }
    let m;
    try { m = JSON.parse(ev.data); } catch { return; }
    c.received += ev.data.length;
    if (m.type === 'welcome') { clearTimeout(silentTimer); if (o.status) o.status('enter'); enter(); }
    else if (m.type === 'proof') {
      if (o.status) o.status('proof', m.bits);            // bits: 18 is about a second, each more doubles it
      solveProof(m.challenge, m.bits, n => { if (!closed) enter(n); }, () => !closed);
    }
    else if (m.type === 'joined') { c.peer = m.peer; c.host = m.host; c.num = m.num || 0; c.maxMembers = m.maxMembers || 0; entered = true; if (o.joined) o.joined(c); }
    else if (m.type === 'members') { c.host = m.host; c.members = m.members || []; if (o.members) o.members(c.members, m.host); }
    else if (m.type === 'msg') { const from = m.from, d = m.data; later(() => callGame(o.msg, from, d)); }   // after packed ones still unpacking
    else if (m.type === 'error' || m.type === 'bye') end({ code: m.code, message: m.message });
  };
  ws.onerror = () => {};
  ws.onclose = () => end(entered
    ? { code: 'lost', message: 'Connection to the multiplayer server lost' }
    : { code: 'connect', message: 'Could not reach the multiplayer server' });

  const tagged = (tag, bytes, to) => {
    const b = new Uint8Array(5 + bytes.length);
    new DataView(b.buffer).setUint32(0, to || 0);
    b[4] = tag; b.set(bytes, 5);
    c.sent += b.length;
    lastOut = Date.now();
    ws.send(b);
  };
  // Sign of life: only while in a room with others and nothing else went over the relay for `alive` ms
  if (alive > 0) {
    aliveTimer = setInterval(() => {
      if (!entered || !open() || Date.now() - lastOut < alive) return;
      if (!c.members.some(m => m.peer && m.peer !== c.peer)) return;
      tagged(T_ALIVE, new Uint8Array(1), 0);
    }, Math.max(10, Math.min(60000, alive / 4)));
    if (aliveTimer.unref) aliveTimer.unref();   // Node: do not keep the process alive
  }
  // A packed message, over PART bytes in parts
  const packed = (z, whole, part, to) => {
    if (z.length <= PART) { tagged(whole, z, to); return; }
    const n = Math.ceil(z.length / PART), id = ++seq & 65535;
    if (n > MAX_PARTS) { console.warn(`BlindSwitchClient: message too long, not sent (${z.length} bytes packed, at most ${PART * MAX_PARTS})`); return; }
    for (let i = 0; i < n; i++) {
      const p = z.subarray(i * PART, (i + 1) * PART), b = new Uint8Array(4 + p.length);
      b[0] = id >> 8; b[1] = id & 255; b[2] = i; b[3] = n; b.set(p, 4);
      tagged(part, b, to);
    }
  };
  const queue = f => { outQ = outQ.then(() => (open() ? f() : null)).catch(() => {}); };
  c.send = (data, to) => {
    if (!open()) return;
    const s = JSON.stringify(data), plain = () => raw(`{"type":"msg","to":${to || 0},"data":${s}}`);   // the text of now: the game may change data later
    const utf8 = s.length * 3 > WHOLE || (pack && s.length >= packMin) ? new TextEncoder().encode(s) : null, big = canPack && utf8 && utf8.length > WHOLE;
    if (!big && (!pack || s.length < packMin)) { queue(plain); return; }
    queue(() => deflate(utf8).then(z => { if (!open()) return; if (big || z.length + 5 < s.length + 30) packed(z, T_Z, T_ZPART, to); else plain(); }, plain));
  };
  c.sendBin = (bytes, to) => {
    if (!open()) return;
    const copy = bytes.slice(), big = canPack && copy.length > WHOLE;   // a copy: the caller may reuse its buffer while packing runs
    if (!big && (!pack || copy.length < packMin)) { queue(() => tagged(T_BIN, copy, to)); return; }
    queue(() => deflate(copy).then(z => { if (!open()) return; if (big || z.length < copy.length) packed(z, T_ZBIN, T_ZBINPART, to); else tagged(T_BIN, copy, to); }, () => tagged(T_BIN, copy, to)));
  };
  c.close = () => {
    if (closed) return;
    closed = true;
    clearInterval(aliveTimer); clearTimeout(silentTimer);
    try { if (ws.readyState === 1) ws.send(JSON.stringify({ type: 'leave' })); ws.close(); } catch { /* already closed */ }
  };
  return c;
}
