// BlindSwitchClient – ethernet.js: optional. A virtual Ethernet LAN on top of a room, for emulated PCs and other
// programs that speak Ethernet frames. It does not need the other modules and they do not need it: copy it only if
// the game has a network card.
//
// The browser is the switch: it learns from the frames that arrive which MAC address belongs to which member, sends a
// frame for a known address to that member only, and broadcasts (ARP, DHCP) and frames for unknown addresses to
// everybody. The frames travel as ordinary binary messages, so with a password they are sealed whole, MAC addresses
// included: the relay sees only which member gets how many bytes.
//
// DHCP and ARP of a virtual server are answered here, without the network: every browser gives its own machine an
// address from the member's number in the room, so the machines of a room never get the same one:
// <net>.<9 + num>/24, the virtual server is <net>.1 (default net 192.168.77).
//
// const lan = new Ethernet({ num, send: (to, frame) => …, deliver: frame => … });
//   send(to, frame)   puts a frame on the room: to = a member id from receive(), 0 = everybody else
//   deliver(frame)    hands a frame to the local machine (asynchronously, never inside lan.send)
//   num               the member's number in the room (1, 2, …; relay field num), sets the address
//   net               the first three bytes of the /24 network, '192.168.77'
//   dhcp              false: switch only, no DHCP and ARP answers
// lan.send(frame)          a frame from the local machine (Uint8Array)
// lan.receive(from, frame) a frame from a member; from is any id the game uses for members (peer, or a stable id)
// lan.keep(ids)            the members now in the room: forgets the addresses of all others
// lan.address, lan.addressText   the address DHCP gives, e.g. [192, 168, 77, 10] and '192.168.77.10'

export const SERVER_MAC = [0x02, 0x52, 0x54, 0x41, 0x00, 0x01];
const LEASE_SECONDS = 24 * 60 * 60;
const MAX_MACS = 256;
const macOf = (f, at) => Array.from(f.subarray(at, at + 6), b => b.toString(16).padStart(2, '0')).join(':');

export class Ethernet {
  constructor(o) {
    if (typeof o?.send !== 'function' || typeof o?.deliver !== 'function') throw new TypeError('Ethernet needs send and deliver');
    this.o = o;
    const net = String(o.net ?? '192.168.77').split('.').map(Number);
    if (net.length !== 3 || net.some(b => !Number.isInteger(b) || b < 0 || b > 255)) throw new TypeError('net must be like 192.168.77');
    this.server = [...net, 1];
    this.address = [...net, 9 + Math.min(245, Math.max(1, Number(o.num) || 1))];
    /** MAC address -> id of the member whose machine has it (learnt from frames that arrive). */
    this.macs = new Map();
    this.ownMac = '';
  }

  get addressText() { return this.address.join('.'); }

  send(frame) {
    if (!(frame instanceof Uint8Array) || frame.length < 14) return;
    if (!(frame[6] & 1)) this.ownMac = macOf(frame, 6);
    const reply = this.o.dhcp === false ? undefined : this.answerLocally(frame);
    if (reply !== undefined) {
      if (reply) setTimeout(() => this.o.deliver(reply), 0);
      return;
    }
    const to = frame[0] & 1 ? undefined : this.macs.get(macOf(frame, 0)); // group addresses: everybody
    this.o.send(to ?? 0, frame);
  }

  receive(from, frame) {
    if (!(frame instanceof Uint8Array) || frame.length < 14) return;
    if (!(frame[6] & 1)) {
      if (this.macs.size >= MAX_MACS) this.macs.clear();
      this.macs.set(macOf(frame, 6), from);
    }
    // A frame for another machine that came to everybody (its address was not known yet) is dropped, like a switch does.
    if (!(frame[0] & 1) && this.ownMac && macOf(frame, 0) !== this.ownMac) return;
    this.o.deliver(frame);
  }

  /** Somebody left: forget its machine; frames for it go to everybody until somebody answers from that address. */
  keep(ids) {
    const now = new Set(ids);
    for (const [mac, id] of this.macs) if (!now.has(id)) this.macs.delete(mac);
  }

  /** DHCP and ARP for the virtual server. Returns undefined for frames that go to the network, null for frames that
   *  end here without an answer, else the answer. */
  answerLocally(f) {
    const type = (f[12] << 8) | f[13];
    if (type === 0x0806 && f.length >= 42 && same(f.subarray(38, 42), this.server)) return this.arp(f);
    if (type !== 0x0800 || f.length < 42 || f[14] >> 4 !== 4 || f[23] !== 17) return undefined;
    const udp = 14 + (f[14] & 15) * 4;
    if (f.length < udp + 8 || ((f[udp + 2] << 8) | f[udp + 3]) !== 67) return undefined;
    return this.dhcp(f.subarray(udp + 8));
  }

  arp(f) {
    const a = f.subarray(14);
    if (((a[6] << 8) | a[7]) !== 1) return null; // only requests
    const out = new Uint8Array(42);
    out.set(a.subarray(8, 14), 0); // to the asking MAC
    out.set(SERVER_MAC, 6);
    out.set([0x08, 0x06], 12);
    const r = out.subarray(14);
    r.set(a.subarray(0, 6)); // hardware/protocol type and sizes
    r.set([0, 2], 6);
    r.set(SERVER_MAC, 8);
    r.set(this.server, 14);
    r.set(a.subarray(8, 18), 18); // sender MAC + IP become the target
    return out;
  }

  dhcp(b) {
    if (b.length < 240 || b[0] !== 1 || b[236] !== 0x63 || b[237] !== 0x82 || b[238] !== 0x53 || b[239] !== 0x63) return null;
    const opts = options(b.subarray(240));
    const type = opts.get(53)?.[0];
    const sid = opts.get(54);
    if (sid && !same(sid, this.server)) return null; // the machine chose another DHCP server
    if (type === 1) return this.dhcpReply(b, 2, true); // discover -> offer
    if (type === 3) { // request
      const want = opts.get(50) ?? b.subarray(12, 16);
      const unspecified = want.every(x => x === 0);
      return this.dhcpReply(b, unspecified || same(want, this.address) ? 5 : 6, true); // ack or nak
    }
    if (type === 8) return this.dhcpReply(b, 5, false); // inform
    return null; // release, decline: nothing to do
  }

  /** The DHCP answer as a whole Ethernet frame to the machine's MAC and the IP broadcast address. */
  dhcpReply(req, type, withAddress) {
    const d = [];
    const put = (...x) => d.push(...x);
    const zero = n => { for (let i = 0; i < n; i++) d.push(0); };
    put(2, 1, 6, 0, ...req.subarray(4, 8), 0, 0, ...req.subarray(10, 12));
    if (!withAddress) put(...req.subarray(12, 16)); else zero(4); // ciaddr
    if (withAddress && type !== 6) put(...this.address); else zero(4); // yiaddr
    put(...this.server);
    zero(4);
    put(...req.subarray(28, 44)); // client hardware address
    zero(192);
    put(0x63, 0x82, 0x53, 0x63);
    put(53, 1, type, 54, 4, ...this.server);
    if (type !== 6) {
      put(1, 4, 255, 255, 255, 0);
      if (withAddress) put(51, 4, (LEASE_SECONDS >>> 24) & 255, (LEASE_SECONDS >>> 16) & 255, (LEASE_SECONDS >>> 8) & 255, LEASE_SECONDS & 255);
    }
    put(255);
    while (d.length < 300) d.push(0); // BOOTP minimum size

    const frame = new Uint8Array(42 + d.length);
    frame.set(req.subarray(28, 34), 0);
    frame.set(SERVER_MAC, 6);
    frame.set([0x08, 0x00], 12);
    const ip = frame.subarray(14, 34);
    ip.set([0x45, 0, (20 + 8 + d.length) >> 8, (20 + 8 + d.length) & 255, 0, 0, 0, 0, 64, 17, 0, 0, ...this.server, 255, 255, 255, 255]);
    const sum = checksum(ip);
    ip[10] = sum >> 8;
    ip[11] = sum & 255;
    frame.set([0, 67, 0, 68, (8 + d.length) >> 8, (8 + d.length) & 255, 0, 0], 34); // UDP checksum 0: none
    frame.set(d, 42);
    return frame;
  }
}

function same(a, b) {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

function options(b) {
  const out = new Map();
  for (let i = 0; i < b.length;) {
    const code = b[i];
    if (code === 255) break;
    if (code === 0) { i++; continue; }
    if (i + 1 >= b.length || i + 2 + b[i + 1] > b.length) break;
    out.set(code, b.subarray(i + 2, i + 2 + b[i + 1]));
    i += 2 + b[i + 1];
  }
  return out;
}

function checksum(b) {
  let sum = 0;
  for (let i = 0; i + 1 < b.length; i += 2) sum += (b[i] << 8) | b[i + 1];
  while (sum > 0xffff) sum = (sum & 0xffff) + (sum >>> 16);
  return ~sum & 0xffff;
}
