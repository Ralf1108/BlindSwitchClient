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

// ---------- Connection ----------
// o: { url, room, name, status(code), joined(c), members(list, host), msg(from, data), bin(from, Uint8Array), closed({ code, message }) }
// Result c: { peer, host, members, sent, received, send(data, to), sendBin(bytes, to), close() }
// to 0 or omitted: to everybody else in the room.
export function connect(o) {
  let ws, closed = false, entered = false;
  const c = { peer: 0, host: 0, members: [], sent: 0, received: 0, send() {}, sendBin() {}, close() { closed = true; } };
  const end = why => {
    if (closed) return;
    closed = true;
    try { ws.close(); } catch { /* already closed */ }
    if (o.closed) o.closed(why);
  };
  try { ws = new WebSocket(o.url.replace(/\/+$/, '') + '/v1'); }
  catch { setTimeout(() => end({ code: 'connect', message: 'Could not reach the multiplayer server' }), 0); return c; }
  ws.binaryType = 'arraybuffer';
  const raw = obj => { const s = JSON.stringify(obj); c.sent += s.length; ws.send(s); };
  const enter = pow => raw(Object.assign({ type: 'enter', room: o.room, name: o.name || 'Player' }, pow === undefined ? {} : { pow }));
  const open = () => !closed && ws.readyState === 1;

  ws.onmessage = ev => {
    if (closed) return;
    if (typeof ev.data !== 'string') {           // binary packet: 4 bytes sender, then the payload
      const b = new Uint8Array(ev.data);
      if (b.length < 5) return;
      c.received += b.length;
      if (o.bin) o.bin(new DataView(b.buffer, b.byteOffset).getUint32(0), b.subarray(4));
      return;
    }
    let m;
    try { m = JSON.parse(ev.data); } catch { return; }
    c.received += ev.data.length;
    if (m.type === 'welcome') { if (o.status) o.status('enter'); enter(); }
    else if (m.type === 'proof') {
      if (o.status) o.status('proof');
      solveProof(m.challenge, m.bits, n => { if (!closed) enter(n); }, () => !closed);
    }
    else if (m.type === 'joined') { c.peer = m.peer; c.host = m.host; entered = true; if (o.joined) o.joined(c); }
    else if (m.type === 'members') { c.host = m.host; c.members = m.members || []; if (o.members) o.members(c.members, m.host); }
    else if (m.type === 'msg') { if (o.msg) o.msg(m.from, m.data); }
    else if (m.type === 'error' || m.type === 'bye') end({ code: m.code, message: m.message });
  };
  ws.onerror = () => {};
  ws.onclose = () => end(entered
    ? { code: 'lost', message: 'Connection to the multiplayer server lost' }
    : { code: 'connect', message: 'Could not reach the multiplayer server' });

  c.send = (data, to) => { if (open()) raw({ type: 'msg', to: to || 0, data }); };
  c.sendBin = (bytes, to) => {
    if (!open()) return;
    const b = new Uint8Array(4 + bytes.length);
    new DataView(b.buffer).setUint32(0, to || 0);
    b.set(bytes, 4);
    c.sent += b.length;
    ws.send(b);
  };
  c.close = () => {
    if (closed) return;
    closed = true;
    try { if (ws.readyState === 1) ws.send(JSON.stringify({ type: 'leave' })); ws.close(); } catch { /* already closed */ }
  };
  return c;
}
