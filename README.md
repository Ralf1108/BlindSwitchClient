# BlindSwitchClient

**Multiplayer for browser games, as direct as possible.** A small JavaScript library that connects the players of a
browser game with each other: directly from device to device where the network allows it, and through the
[BlindSwitch](https://github.com/Ralf1108/Blindswitch) relay where it does not. The game calls one function and does not
have to care which way its messages take.

## What it is for

Browsers cannot simply open a connection to each other. A server always has to bring them together, and a plain
relay server then carries every message of the game. That works everywhere, but every message takes the detour through
the server: more delay, and more traffic on the server.

BlindSwitchClient keeps the relay for meeting and as a safety net, and moves the game traffic onto a direct link
(WebRTC) whenever one is possible:

- **Faster:** two phones on the same WiFi talk to each other through the router, not through a server somewhere else.
- **Less load on the relay:** once the players are linked directly, the relay only keeps them in the room.
- **Always works:** if a network blocks direct links (company or hotel WiFi, some mobile networks), the game simply keeps
  using the relay.
- **Nothing gets lost:** the switch from relay to direct link happens while the game runs, without losing or
  reordering a single message.
- **Smaller on the relay:** long messages are packed (Deflate) before they go through the relay, and messages over the
  relay's size limit are split and put together again. Over a direct link they go as they are.
- **Easy to check:** the game can show which way each link takes (WiFi, internet direct, via the server), and a
  troubleshooting call tells why.
- **Comes back by itself:** with the option `retry` it waits for a relay that wakes up and enters the room again after a
  lost connection ([Connecting again](#connecting-again-option-retry)).
- **Modules or not:** ES modules, or one classic script for pages that must also run from `file://`.
- **Encrypted if you want:** give a password and everything is end-to-end encrypted in the browser. The relay sees
  neither room name, password nor player names, and cannot read, change or replay anything
  ([Encryption](#encryption)).
- **A virtual LAN if you need one:** the optional `ethernet.js` makes the room a network switch for emulated PCs, with
  DHCP in the browser ([Virtual Ethernet](#virtual-ethernet-ethernetjs)).

Used by [CouchFight](https://github.com/Ralf1108/CouchFight) and [Sandbox War](https://github.com/Ralf1108/SandboxWar) for their online multiplayer,
and by [RunThemAll](https://github.com/Ralf1108/RunThemAll) for emulators in one room (also with `ethernet.js`). All three use encryption and `retry`.

## Who talks to whom

<a href="docs/how-it-works.svg"><picture><source media="(max-width: 600px)" srcset="docs/how-it-works-mobile.svg"><img src="docs/how-it-works.svg" width="720" alt="Phone A and laptop B in the same WiFi link up directly, phone C on mobile data directly over the internet; the BlindSwitch relay is the meeting point and the fallback"></picture></a>

## What happens when a game connects

<a href="docs/connect-flow.svg"><img src="docs/connect-flow.svg" width="720" alt="Flowchart: the game joins the relay, messages flow via the relay at once; per partner: same network gives stage 1, else a direct link over the internet gives stage 2, else stage 3 stays on the relay; after the switch nothing is lost, and a broken link falls back to the relay"></a>

## The three stages

| Stage | When | Where the data goes | Helper |
|---|---|---|---|
| 1. Direct, same network | both devices in the same WiFi | device → router → device | WebRTC with local addresses |
| 2. Direct, over the internet | different networks (e.g. WiFi and mobile) | device → internet → device, no server in between | WebRTC; a STUN server only tells each device its public address |
| 3. Relay | when 1 and 2 do not work | device → BlindSwitch → device | the relay forwards everything |

The relay is always needed to meet: the devices exchange their addresses through it. Messages flow via the relay
right away; as soon as a direct link stands (usually under a second), they switch over without losing or reordering
anything. If a direct link breaks, messages continue via the relay.

No dependencies, no build step: plain ES modules. Size: about 66 kB, 24 kB as the browser downloads it (gzip), not minified
(without encryption `secure.js` is still loaded, but does nothing).

**Versions:** BlindSwitchClient 1.9.0, tested with the relay BlindSwitch 1.2.0 (each the newest release, December 2026).
They have version numbers of their own; what must fit is the protocol, **v1** (path `/v1`).

## Which stage is in use?

`c.way(peer)` answers for one member, `c.ways()` for everybody. Both give fixed values, the game only translates them:

| Stage | `way(peer)` | counted in `ways()` as |
|---|---|---|
| 1. Direct, same network | `'lan'` | `lan` |
| 2. Direct, over the internet | `'internet'` | `internet` |
| 3. Relay | `'relay'` | `relay` |

`ways()` returns for example `{ way: 'mixed', lan: 1, internet: 0, relay: 1 }`. Its `way` is the value all members share,
`'mixed'` if they differ, and `''` if nobody else is there (or the connection is down).

A link starts on the relay and moves to stage 1 or 2 within about a second. A link in the same network can show as
`'internet'` for a moment, until the WebRTC statistics are read. Poll `ways()` once a second to show it, for example in a lobby:

```js
const LABEL = { lan: 'WiFi (direct)', internet: 'internet (direct)', relay: 'internet (via the server)' };
function connectionLabel(c) {
  const w = c.ways();
  if (!w.way) return '';                               // alone in the room
  if (w.way !== 'mixed') return 'Connection: ' + LABEL[w.way];
  return 'Connection: mixed – ' + Object.keys(LABEL).filter(k => w[k]).map(k => `${w[k]} ${LABEL[k]}`).join(', ');
}
```

The older `c.direct(peer)`, `c.lan(peer)` and `c.paths()` (`{ direct, relay, lan }`, where `direct` includes `lan`) stay.

## Use

Get the files from a [release](https://github.com/Ralf1108/BlindSwitchClient/releases) (`blindswitch-client-<version>.zip`,
with checksum), from the repository, or straight from a CDN, pinned to a version:

```js
import { connect } from 'https://cdn.jsdelivr.net/gh/Ralf1108/BlindSwitchClient@v1.9.0/connect.js';
```

There is no npm package (yet): no dependencies, no build step, so copying is all it takes.

Copy `connect.js`, `relay.js`, `direct.js` and `secure.js` into your game (keep them together) and import the facade
(`ethernet.js` only if you want a [virtual Ethernet LAN](#virtual-ethernet-ethernetjs)):

```js
import { connect, roomId } from './net/connect.js';

const c = connect({
  url: 'wss://your-relay.example',            // BlindSwitch address
  room: roomId('MyGame v1', 'password'),      // room id from name and password
  name: 'Player',
  maxMembers: 8,                              // optional: the room takes at most 8 (see Options)
  status: (s, bits) => {},                    // 'enter': relay reached; 'proof': new room, solving the puzzle (bits:
                                              // 18 about a second, each more doubles it); 'keys': deriving keys (with password)
  joined: c => console.log('I am', c.peer),
  members: (list, host) => {},                // [{ peer, … }], host = longest member
  msg: (from, data) => {},                    // JSON messages
  bin: (from, bytes) => {},                   // Uint8Array
  closed: why => {},                          // { code, message }
});

c.send({ hello: 1 });                         // to everybody else; c.send(data, peer) to one
c.sendBin(new Uint8Array([1, 2, 3]));
c.way(peer);                                  // 'lan', 'internet' or 'relay': how this partner is linked
c.ways();                                     // { way: 'mixed', lan: 1, internet: 1, relay: 1 }: everybody
c.paths();                                    // { direct: 2, relay: 1, lan: 1 }: partners per way
c.direct(peer);                               // true if this partner is linked directly
c.lan(peer);                                  // true if that direct link stays inside the local network
await c.info(peer);                           // troubleshooting, see below
```

`lan` comes from the WebRTC statistics: a direct link whose local candidate is of type `host` stays inside the
local network (stage 1); `srflx`/`prflx` means it crosses the internet with the help of STUN (stage 2). Without
statistics a direct link counts as not `lan`.

`c.sent` and `c.received` count bytes on all ways together. `c.close()` leaves the room.

#### Connecting and closing

- Until `status('enter')` the relay has not answered yet. A relay that sleeps when nobody uses it (Azure with
  0 instances) needs up to about 25 seconds for the first player: show "connecting…" and do not give up earlier.
- A new room costs a small computing puzzle (`status('proof')`): about a second on a PC, a few on a phone, more when
  the relay is busy. Joining an existing room costs nothing.
- With the option `retry` the library does the waiting and coming back itself, see [Connecting again](#connecting-again-option-retry).
- `closed(why)` is called once (with `retry` only when it is over); `why.message` is English text that can be shown to the player:

| `why.code` | Meaning | What the game can do |
|---|---|---|
| `connect` | the relay could not be reached | check the address, try again later |
| `lost` | the connection broke (network) | connect again |
| `full` | the room has as many members as it takes (`maxMembers`, or the relay's limit, 8 by default) | another room |
| `busy`, `rate-limited` | the relay or this address opened too many rooms or attempts | wait a minute |
| `banned` | this address is banned for a while; the message says until when | wait |
| `idle` | nothing went through the relay for 15 minutes (see [Limits](#limits)); since 1.5.0 only when signs of life are off (`alive: 0`) | connect again |
| `expired` | the room is older than 12 hours | connect again: the room is created anew |
| `restart` | the relay restarts (an update) | connect again after a moment |
| `crypto` | with a password: the page is not secure (https, localhost or a file), so the browser gives no Web Crypto API | open the page over https |
| `proof-of-work`, `protocol` | a bug in the client | report it |

#### Connecting again (option `retry`)

Off by default: then the first failure ends in `closed`. With `retry: true` the library keeps trying:

```js
const c = connect({
  url, room, password, name,
  retry: true,                                // or { first: 150000, again: 600000, waits: [1000, 2000, …], patience: 10000, idle: true }
  joined: (c, back) => {},                    // back: true when the connection was lost before
  lost: why => {},                            // show "connection lost, connecting again …"
  closed: why => {},                          // only when it is over: given up, or trying again makes no sense
});
c.retrying;                                   // true between lost() and the next joined()
```

| Field of `retry` | Default | Meaning |
|---|---|---|
| `first` | `150000` | ms to try to enter for the first time: a relay that wakes up may refuse connections or leave them without an answer for a while |
| `again` | `600000` | ms to try to come back after a lost connection; `Infinity`: for ever |
| `waits` | 1, 2, 4, 8, 15, 30 s | ms before each attempt, the last one repeats; at most 5 s until the player is in the room for the first time. Up to a second is added at random, so that not everybody comes at the same moment |
| `patience` | `10000` | ms to wait for the first word of the relay, then the next attempt starts at once. Each silent attempt in a row gets 5 s more, up to 30 s, for slow networks |
| `idle` | `true` | `false`: a room the relay closed because nobody used it stays closed. Saves a sleeping relay from forgotten tabs |

- **What is tried again:** the first time `connect`, `lost` and `restart`; once in the room also `idle`, `expired`, `full`,
  `busy`, `rate-limited` and `banned` (these four after at least 30 seconds). Anything else ends in `closed` at once.
- **Why `patience`:** a connection that begins while a sleeping relay wakes up can hang although the relay is long awake
  (seen on Azure Container Apps: 34 seconds). A browser opens only one WebSocket at a time to an address, so all other tabs
  wait behind it.
- When the relay has answered, an attempt gets up to a minute for the puzzle, also past `first` or `again`.
- When the device is online again, the next attempt starts at once.
- `c` stays the same object. While there is no connection `c.peer` is 0, `c.members` is empty and messages are dropped.
- **The relay gives a new peer id** to who comes back, and perhaps another `num`. Who a player was before is up to the
  game: remember it and tell the others after `joined(c, true)`.
- After a restart of the relay everybody is away for a moment, the host too, and the room is made anew.

#### Without ES modules: `blindswitchClient.classic.js`

A page that cannot use modules (for example a game that must also run from `file://`) copies the single file
`blindswitchClient.classic.js` and loads it with a plain `<script>`. It sets `window.BlindSwitch` with the same functions:
`BlindSwitch.connect(o)`, `BlindSwitch.connectDirect(o)`, `BlindSwitch.roomId(…)`, `BlindSwitch.STUN`, `BlindSwitch.VERSION`, for encryption `BlindSwitch.roomSecrets(…)`, `BlindSwitch.cleanRoomName(…)`, and
`BlindSwitch.Ethernet`. The file is generated from the five modules (`npm run classic`); `npm test` fails if it is out of date.

### Packing on the relay

On the relay every message costs: delay, the relay's data limits, and traffic on the server. So `relay.js` packs:

- A text message (JSON) of at least `packMin` characters, or a binary one of at least `packMin` bytes, is packed with
  Deflate (`CompressionStream('deflate-raw')`). The packed form is sent only if it is smaller; otherwise the message goes as it is. Over 16 000 bytes
  it is always sent packed and in parts, also with `pack: false`: the relay closes the connection on a message over 16 kB.
- A packed message over 15 000 bytes goes in parts (up to 32, with a password 64) and is put together again on arrival.
  A longer one is not sent (a warning in the console). That keeps even
  long messages under BlindSwitch's 16 kB limit, for example a whole game state for a player who joins.
- Text and binary messages share one queue each way, so a short message never overtakes a long one that is still being packed.
- Packing costs very little: measured on CouchFight's game states, about 35 µs per message. It saved 15–25 % on small
  binary game states and about 75 % on a 5 kB JSON state.
- Without `CompressionStream` (old browsers) messages simply go unpacked; every version can read both.
- Over a direct link nothing is packed: bandwidth is no bottleneck there, and no server counts it. Long text messages
  go in parts of 16 000 characters (option `part`).

All members of a room must use the same format: 1.4.0 adds a tag byte to binary messages on the relay, so it does not
meet 1.3.0 or older in one room (make the version part of the room name). 1.5.0 meets 1.4.x: its sign of life is a tag
that 1.4.x drops.

### Your own relay client

`connect({ connect: myRelayConnect, … })` puts the direct links on top of any relay client with the same shape
(`send(data, to)`, `sendBin(bytes, to)`, `close()`, `peer`, `host`, `members`, callbacks `joined`, `members`, `msg`, `bin`,
`closed`). Extra fields such as `num` show through.

## Options

| Option | Default | Meaning |
|---|---|---|
| `url` | (required) | address of one BlindSwitch relay. Only one: rooms live in that relay's memory, so all players of a room must use the same relay. There is no list and no spare relay; to offer several, let the game pick one and pass its address on with the room code |
| `maxMembers` | the relay's limit | how many members the room may have, a whole number. Counts only for who creates the room, so pass the same number always; it stays as long as the room exists. The relay checks it and takes at most its own limit (`rooms.maxMembers`, 8 by default). One more gets `closed` with `full`. Members are connections, not players: two players at one device are one. `c.maxMembers` tells what the room takes. Needs BlindSwitch 1.2.0; an older relay ignores it (`c.maxMembers` is then 0) |
| `direct` | `true` | `false`: relay only (stage 3), like a plain relay client |
| `stun` | `STUN` (Google, Cloudflare) | STUN servers for stage 2; `[]`: direct only within the same network |
| `wait` | `4000` | ms a partner gets to confirm the switch to a direct link, then it stays on the relay |
| `RTC` | browser's `RTCPeerConnection` | another implementation (tests); without one, everything goes via the relay |
| `connect` | `relay.js` | another relay connection with the same interface (tests) |
| `pack` | `true` | `false`: do not pack on the relay (only messages over its 16 kB limit still go packed, in parts) |
| `packMin` | `90` | messages shorter than this (characters or bytes) are not packed |
| `alive` | `240000` | ms without anything sent over the relay after which a 6-byte sign of life goes to the room, so the relay does not close it while all partners talk directly; `0`: never |
| `part` | `16000` | over a direct link, longer text messages go in parts of this many characters |
| `password` | none | end-to-end encryption, see [Encryption](#encryption); `room` is then the plain room name |
| `rounds` | `600000` | PBKDF2 rounds per key derivation (with `password`); all players must use the same |
| `retry` | off | keep trying to enter, and come back after a lost connection, see [Connecting again](#connecting-again-option-retry) |
| `safety` | none | callback `safety(code)`: the safety code changed (`''` = not confirmed yet) |

### Troubleshooting with `info(peer)`

`await c.info(peer)` tells why a link is where it is:

```js
{
  state: 'direct',                 // 'relay' | 'wait' (switching) | 'direct'
  lan: false,                      // direct inside the local network?
  why: '',                         // why it fell back to the relay, e.g. 'connection failed', 'no ok on the channel'
  ice: 'connected', conn: 'connected',            // RTCPeerConnection.iceConnectionState / connectionState
  mine:   { host: 2, mdns: 2, srflx: 1 },        // own candidates by type; mdns: host ones hidden behind a .local name
  theirs: { host: 1, mdns: 1, srflx: 1 },        // the partner's candidates as they arrived
  pair: { local: { type: 'srflx', protocol: 'udp', address: '…' }, remote: { … }, rtt: 0.004 },   // the way in use, rtt in s
}
```

Typical readings:

- `theirs.host` equals `theirs.mdns`, the pair uses `srflx` or `prflx` in the same WiFi: this browser cannot resolve the
  partner's `.local` name (multicast DNS), so the link goes via the router's public address and straight back
  (stage 2 although both are at home; still fast). Without STUN (`stun: []`) such a pair stays on the relay.
- `ice: 'failed'` and `why: 'connection failed'`: no candidate pair worked (isolated network, firewall).
- `mine.srflx` missing although STUN is set: the STUN servers are not reachable from this network.

#### Same WiFi, but "internet (direct)" instead of "WiFi"

Seen with Firefox on a Windows desktop and Firefox on Android behind a FRITZ!Box: the pair used `srflx → srflx`
(through the router's public address and straight back, about 0 ms), not `host`. Two hurdles, both on the desktop:

1. **Hidden addresses:** Firefox offers its local addresses only as random `.local` names, and neither side could
   resolve the other's name. Fix on one side is enough: in `about:config` set
   `media.peerconnection.ice.obfuscate_host_addresses` to `false` (then every web page can read that local address).
2. **Firewall:** With the real address offered, the phone's checks reached the desktop unasked, and the Windows firewall
   dropped them. Fix: network profile "Private", and Firefox allowed for private networks
   (Windows Security → Firewall → Allow an app through firewall).

After both, the pair became `host → prflx` (the phone's address learned from its packets) and `lan` turned `true`.
Worth it only for the label: the detour through the router is just as fast.

## How it works

- **Meeting:** All members connect to the relay as usual. When two are in the same room, the one with the lower peer
  number calls the other: offer, answer and network addresses go as messages `{ $rtc: … }` through the relay. The game
  never sees them. Every pair in the room links up (a mesh), not only with the host, so a new host is linked already.
- **One channel per pair:** reliable and ordered, like the relay. Text messages are JSON, binary messages stay binary.
- **Switch without overtaking:** Once the channel is open, each side sends "go" via the relay and holds back its next
  messages to that partner. When "go" arrives, the partner has handled everything sent before it via the relay and
  answers "ok" on the new channel. Only then the held-back messages go out directly.
- **To everybody:** While nobody is linked directly, a broadcast is one message to the relay. Otherwise each partner gets
  its own copy, directly or via the relay.
- **WiFi or internet:** When a link turns direct, `direct.js` reads the selected candidate pair from `getStats()`. If the
  local candidate is of type `host`, the packets stay inside the local network (stage 1); `srflx` or `prflx` means the
  address came from STUN and the packets cross the internet (stage 2). It tries up to three times, a second apart.
- **Fallback:** If a link cannot be set up (some company, hotel or guest networks isolate devices, some mobile networks block
  it) or breaks later, that pair continues via the relay, without a new attempt.

## Encryption

Give a password and the connection is end-to-end encrypted (`secure.js`, Web Crypto API, no library):

<a href="docs/encryption.svg"><picture><source media="(max-width: 600px)" srcset="docs/encryption-mobile.svg"><img src="docs/encryption.svg" width="720" alt="Alice's browser encrypts with BlindSwitchClient, the keys stay in the browser; the BlindSwitch relay only sees the room id, Player and sealed bytes and passes them on to Bob and Carol, whose browsers decrypt them"></picture></a>

```js
const c = connect({
  url: 'wss://your-relay.example',
  room: 'MyGame v1',                          // the plain room name: it never leaves the browser
  password: 'amber-otter-cloud-42',           // with the room name the key; a wrong one is simply another, empty room
  name: 'Anna',                               // goes to the others sealed; the relay only sees "Player"
  safety: code => show(code),                   // '1234 5678 9012', the same for all when nobody sits in between
  members: (list, host) => {},                  // [{ peer, name, num }]: only members whose keys are exchanged
  msg, bin, closed,
});
```

The interface stays the same. What changes:

- **What the relay gets:** a room id derived from room name and password (PBKDF2-SHA256, 2 × 600 000 rounds, then
  HKDF; case and spaces of the room name do not matter), `"Player"` as every name, and sealed bytes (AES-256-GCM).
- **Keys per connection:** every connection makes a fresh ECDH key pair and a random sending key; each pair of players
  hands over its sending keys under an ECDH pair key. A recording stays closed even when the password becomes known
  later (forward secrecy). When a member leaves or joins, everybody makes a new sending key: who left cannot read on,
  and who joins cannot open what was sent before, not even from a recording the relay kept.
- **Members** show up in `members` once the keys are exchanged both ways (a moment after the relay lists them), so data
  sent to them right away can be read. Their names travel with the sending keys, under the ECDH pair keys: like the
  data, a recording does not give them away even when the password becomes known later.
- **Replays:** every sender counts what it sends; old, repeated or changed data is dropped (`c.replayed`, `c.rejected`).
- **Safety code** (`c.safetyCode`, callback `safety`): 12 digits made in a round of commit and reveal (like ZRTP). If
  somebody who knows room name and password (a relay that guessed a weak one) puts its own keys in between, the
  players see different codes or none. Compare it aloud or in a chat; show "not confirmed yet" while it is `''`.
- **Packing** (`pack`) happens before sealing; sealed messages over 15 kB go in parts. Over a direct link the same
  sealed bytes go, inside WebRTC's own encryption.
- **Cost:** deriving the keys takes about 0.2 s on a PC and one or two seconds on a phone (once per page, room and
  password; a reconnect is instant). 9 bytes and a 16-byte tag per message.
- **Needs** a secure page (https, localhost or a file) for the Web Crypto API; otherwise `closed` is called with code
  `crypto`. All players of a room must use a version with encryption: the room id differs anyway.

Limits: a weak name and password can be guessed offline by the relay (every guess costs the 2 × 600 000 rounds), and
then it can sit in between unnoticed unless the players compare the safety code. Everybody in the room can read
everything. The relay still sees who is in a room, when and how much is sent. Tested with a fake relay that swaps keys
(`test/secure.test.js`) and against a real relay (`test/live.test.js`); the design comes from [RunThemAll](https://github.com/Ralf1108/RunThemAll/blob/main/docs/multiplayer-encryption.md).

## Virtual Ethernet (`ethernet.js`)

For emulated PCs (v86, QEMU in the browser, …) and anything else that speaks Ethernet frames: one room is one LAN.
Optional and on its own: the other modules do not load it, it does not load them.

```js
import { Ethernet } from './net/ethernet.js';

let lan;
const c = connect({
  url, room, password,                                  // with a password the frames are sealed whole
  joined: c => {
    lan = new Ethernet({
      num: c.num,                                       // number in the room: 1 gets 192.168.77.10, 2 gets .11, …
      send: (to, frame) => c.sendBin(frame, to),        // to: a member's peer, 0: everybody else
      deliver: frame => nic.receive(frame),             // to the emulated network card (always asynchronous)
    });
  },
  bin: (from, bytes) => lan?.receive(from, bytes),
  members: list => lan?.keep(list.map(m => m.peer)),  // forget the machines of members who left
});
nic.onSend = frame => lan?.send(frame);                 // every frame the emulated card sends
```

- **The browser is the switch.** It learns from arriving frames which MAC address belongs to which member, sends a
  frame for a known address to that member only, and broadcasts (ARP, DHCP) and unknown addresses to everybody.
  A frame for another machine that arrives as a broadcast is dropped, like a switch does.
- **DHCP and ARP are answered in the browser** for a virtual server `<net>.1` (MAC `02:52:54:41:00:01`). Every browser
  hands its own machine `<net>.<9 + num>/24`, so the machines of a room never get the same address and nobody has to
  be the master: whoever leaves, the others keep their addresses. Lease 24 h, subnet mask only (no router, no DNS).
- **The relay sees no MAC or IP address.** The frames are ordinary binary messages to one member or to everybody; with
  a password they are sealed whole. Over direct links they do not pass the relay at all.
- **Member ids are yours.** `receive(from, …)`, `send(to, …)` and `keep(ids)` take whatever id the game uses for a
  member: the peer, or a stable id of its own (RunThemAll keeps a player's first peer after a lost connection).
- Options: `net` (first three bytes of the /24, default `'192.168.77'`), `dhcp: false` (switch only, the machines
  bring their own addresses). `lan.addressText` is the address DHCP gives, for the game to show.
- Pass `pack: false` to `connect` for rooms that carry mostly frames: packing adds about 0.2 ms per frame (a ping
  between two PCs: 3.1 ms instead of 1.9 ms), and with a password the packed size tells the relay how regular the
  content is. Only very regular data (a ping) shrinks much; packed files and pictures hardly do. Measured in
  [RunThemAll](https://github.com/Ralf1108/RunThemAll/blob/main/docs/multiplayer-encryption.md).
- At most 256 MAC addresses are learnt; then the table starts again.

## Privacy

- **Without a password nothing is encrypted by this library.** On the relay, messages go as they are (packed, not
  sealed): whoever runs the relay can read them. `wss://` only protects the way to the relay. With a password, see
  [Encryption](#encryption).
- **Direct links are encrypted** by WebRTC itself (DTLS): nobody in between can read them.
- **The room name:** without a password `roomId(name, password)` is a SHA-256 hash; with `password` a slow key
  derivation. The relay never sees either.
- **Direct links show each player the IP address of the other.** With `direct: false` nothing but the relay is used.

For stage 2 the browser asks public STUN servers (`stun.l.google.com:19302`, `stun.cloudflare.com:3478`) which address it
has on the internet. They see the device's public IP address, nothing else; no game data passes through them. Pass
`stun: []` to avoid them; then direct links only work within the same network. Browsers hide local addresses behind random
`.local` names, which resolve within the network by multicast DNS.

## Limits

- **No TURN.** A TURN server forwards WebRTC traffic when no direct link works. It needs its own server with open UDP
  ports, login data that each page must get, and it carries all traffic of such pairs. BlindSwitch already does that
  job over a plain WebSocket on port 443, which passes nearly every firewall: where no direct link works, the pair
  simply stays on the relay (stage 3). The price: on the relay, a lost packet delays the ones after it a little (TCP),
  which TURN over UDP would not.
- **A room closes after 15 minutes without traffic through the relay** (BlindSwitch `rooms.idle`; `closed` with code
  `idle`). When every member is linked directly, nothing else goes through the relay, so since 1.5.0 each member sends
  a sign of life over it after 4 minutes of silence there (option `alive`). Rooms still end after 12 hours
  (`expired`).
- **The relay's limits** apply to everything that goes through it (BlindSwitch defaults):
  - 16 kB per message (packing and parts handle that, see above), 8 members per room (option `maxMembers` for fewer);
  - per member 600 messages a second and 64 kB a second, counted as delivered: a message to everybody in a room of
    8 counts 7 times. Over that, data is dropped, not delayed;
  - per address (all players behind one router together) 200 MB an hour, or the address is banned. A game state at
    30 frames a second to 7 players reaches that quickly: keep relay traffic small, it is only the fallback.
  - Details: [BlindSwitch: Protection against abuse](https://github.com/Ralf1108/Blindswitch/blob/main/docs/protection.md).
- Binary messages are not split over a direct link; keep them under 64 kB. On the relay, without
  `CompressionStream` (old browsers) and without a password, a message must stay under 16 kB.
- When a direct link breaks, messages that were on their way over it at that moment can be lost; the next ones go via
  the relay. A game that needs every message confirms them itself.
- A packed message that unpacks to more than 32 MB is dropped: nobody in the room can fill another one's memory.
- Firefox on Android does not resolve the `.local` names of other devices, as far as known; between such devices a link in
  the same WiFi takes stage 2 (with STUN) or stays on the relay (without).
- `lan` means "the link uses a local address", not strictly "the same WiFi": a VPN or two browser windows on one
  machine also count as `lan`. Without statistics (old browsers) a direct link counts as stage 2.
- Tested with a fake relay and fake WebRTC (`npm test`), against a real BlindSwitch relay (`test/live.test.js`, also on
  GitHub for every push), with browser windows on one machine (local relay and a relay on Azure), and between a Windows PC
  and an Android phone in the same WiFi; not yet between devices in different networks.

## Test

```
npm test     # node --test, no browser and no relay needed
```

`test/live.test.js` runs the same checks against a real BlindSwitch relay: two and three players, encryption, parts
under the relay's size limit, and an attacker on the wire between players and relay (`test/attacker.js`, the same as
in `test/secure.test.js`). Without `RELAY` it is skipped. With a checkout of
[BlindSwitch](https://github.com/Ralf1108/Blindswitch):

```
go run ./cmd/blindswitch -config ../BlindSwitchClient/test/relay.config.json   # in the BlindSwitch checkout: ws://localhost:8091
RELAY=ws://localhost:8091 npm test                                              # PowerShell: $env:RELAY='ws://localhost:8091'; npm test
```

`test/relay.config.json` raises the relay's limits per address (10 new rooms a minute by default), since all test
players come from one address. GitHub Actions (`.github/workflows/test.yml`) builds the relay from its repository and
runs all tests on every push and pull request.

## Versions

| Version | Change |
|---|---|
| 1.9.0 | Option `maxMembers`: the game limits how many members its room takes, the relay checks it (needs BlindSwitch 1.2.0, an older one ignores it); `c.maxMembers`. Nothing else changes: messages between the players as in 1.8.1 |
| 1.8.1 | Fix for `retry`: a connection the relay does not answer is given up after 10 seconds and tried anew at once (new field `patience`), instead of waiting for it. Nothing else changes: wire format as in 1.8.0 |
| 1.8.0 | Option `retry`: keeps trying to enter while the relay wakes up, and comes back by itself after a lost connection or a restart of the relay (callback `lost`, `joined(c, back)`, `c.retrying`). `way(peer)` and `ways()`: how the messages travel, as fixed values (`lan`, `internet`, `relay`, `mixed`). Without `retry` nothing else changes; wire format as in 1.7.1 |
| 1.7.1 | Fixes: data over 16 kB that does not pack well (or with `pack: false`) goes in parts instead of making the relay close the connection; an object or buffer changed right after `send`/`sendBin` no longer changes the message; names are cut at 32 whole characters; errors in the game's callbacks show in the console; packed messages that unpack to over 32 MB are dropped. Wire format and interface as in 1.7.0 |
| 1.7.0 | Optional `ethernet.js`: a virtual Ethernet LAN on top of a room (switch by MAC address in the browser, DHCP and ARP answered locally), moved here from RunThemAll; `BlindSwitch.Ethernet` in the classic script. Nothing else changes: wire format and interface as in 1.6.0 |
| 1.6.0 | End-to-end encryption with the option `password` (`secure.js`): sealed data, keys per connection, names under the ECDH pair keys, new keys when a member leaves or joins, safety code; `status('proof', bits)`. Without a password the wire format is that of 1.5.0; with one it is new (and so is the room id) |
| 1.5.0 | Sign of life over the relay (option `alive`, default 4 minutes): a room where all partners talk directly is no longer closed after 15 minutes. Wire format compatible with 1.4.x (a new tag that 1.4.x drops) |
| 1.4.0 | Packing on the relay (Deflate, parts over 15 kB, options `pack` and `packMin`); text and binary keep their order; `num` from the relay. Changes the wire format: binary messages carry a tag byte |
| 1.3.0 | `blindswitchClient.classic.js` for pages without modules; long messages in parts over a direct link; `num` and other relay fields show through |
| 1.2.0 | `info(peer)` for troubleshooting: candidates by type, the pair in use, why a link fell back |
| 1.1.0 | `lan(peer)` and `paths().lan`: tell stage 1 (same network) from stage 2 (over the internet) |
| 1.0.0 | First version: facade `connect()`, relay client, direct WebRTC links with fallback |

The version of a copy is `VERSION` in its `connect.js`.

## License

MIT, see [LICENSE](LICENSE).
