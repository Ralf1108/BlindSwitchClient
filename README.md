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
- **Modules or not:** ES modules, or one classic script for pages that must also run from `file://`.

Used by [CouchFight](https://github.com/Ralf1108/CouchFight) and [Sandbox War](https://github.com/Ralf1108/SandboxWar) for their online multiplayer.

## Who talks to whom

```mermaid
flowchart LR
    subgraph home["Same WiFi"]
        A["Phone A<br/>game"]
        B["Laptop B<br/>game"]
    end
    C["Phone C<br/>game, mobile network"]
    R[("BlindSwitch relay")]
    S["STUN server<br/>tells each device its public address"]

    A <-->|"1 · direct, same network"| B
    A <-->|"2 · direct over the internet"| C
    B <-.->|"3 · via the relay, if direct is blocked"| R
    R <-.-> C
    A -.-|"meet and exchange addresses"| R
    C -.-|"own public address?"| S
```

## What happens when a game connects

```mermaid
flowchart TD
    start(["Game calls connect()"]) --> join["Join the room on the BlindSwitch relay"]
    join --> flow["Messages flow via the relay right away"]
    join --> meet["For each partner: exchange addresses via the relay"]
    meet --> same{"Same network?"}
    same -->|yes| s1["Stage 1: direct link in the WiFi"]
    same -->|no| net{"Direct link over the internet possible?"}
    net -->|yes| s2["Stage 2: direct link over the internet"]
    net -->|no| s3["Stage 3: stay on the relay"]
    s1 --> sw["Switch over: held-back messages go out directly,<br/>nothing lost, nothing out of order"]
    s2 --> sw
    sw -->|"link breaks"| s3
```

## The three stages

| Stage | When | Where the data goes | Helper |
|---|---|---|---|
| 1. Direct, same network | both devices in the same WiFi | device → router → device | WebRTC with local addresses |
| 2. Direct, over the internet | different networks (e.g. WiFi and mobile) | device → internet → device, no server in between | WebRTC; a STUN server only tells each device its public address |
| 3. Relay | when 1 and 2 do not work | device → BlindSwitch → device | the relay forwards everything |

The relay is always needed to meet: the devices exchange their addresses through it. Messages flow via the relay
right away; as soon as a direct link stands (usually under a second), they switch over without losing or reordering
anything. If a direct link breaks, messages continue via the relay.

No dependencies, no build step: plain ES modules. Server, relay and room protocol: BlindSwitch protocol **v1** (path `/v1`),
tested with BlindSwitch 1.0.5.

## Which stage is in use?

`c.paths()` counts the other members by the way their messages take, `c.direct(peer)` and `c.lan(peer)` answer per member:

| Stage | `direct(peer)` | `lan(peer)` | counted in `paths()` as |
|---|---|---|---|
| 1. Direct, same network | `true` | `true` | `direct` and `lan` |
| 2. Direct, over the internet | `true` | `false` | `direct` only |
| 3. Relay | `false` | `false` | `relay` |

So stage 2 is `direct - lan`. A link starts on the relay and moves to stage 1 or 2 within about a second; `lan` is
known a moment after `direct` (it is read from the WebRTC statistics). Poll `paths()` once a second to show it, for
example in a lobby:

```js
function connectionLabel(c) {
  const p = c.paths(), wifi = p.lan, web = p.direct - p.lan;
  const parts = [[wifi, 'WiFi'], [web, 'internet, direct'], [p.relay, 'via the server']].filter(x => x[0]);
  if (!parts.length) return '';                        // alone in the room
  if (parts.length > 1) return 'Connection: mixed – ' + parts.map(x => `${x[0]} ${x[1]}`).join(', ');
  return wifi ? 'Connection: WiFi (direct)' : web ? 'Connection: internet (direct)' : 'Connection: internet (via the server)';
}
```

## Use

Copy `connect.js`, `relay.js` and `direct.js` into your game (keep them together) and import the facade:

```js
import { connect, roomId } from './net/connect.js';

const c = connect({
  url: 'wss://your-relay.example',            // BlindSwitch address
  room: roomId('MyGame v1', 'password'),      // room id from name and password
  name: 'Player',
  status: s => {},                            // 'enter': relay reached; 'proof': new room, solving the puzzle
  joined: c => console.log('I am', c.peer),
  members: (list, host) => {},                // [{ peer, … }], host = longest member
  msg: (from, data) => {},                    // JSON messages
  bin: (from, bytes) => {},                   // Uint8Array
  closed: why => {},                          // { code, message }
});

c.send({ hello: 1 });                         // to everybody else; c.send(data, peer) to one
c.sendBin(new Uint8Array([1, 2, 3]));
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
- `closed(why)` is called once; `why.message` is English text that can be shown to the player:

| `why.code` | Meaning | What the game can do |
|---|---|---|
| `connect` | the relay could not be reached | check the address, try again later |
| `lost` | the connection broke (network) | connect again |
| `full` | the room has 8 members | another room |
| `busy`, `rate-limited` | the relay or this address opened too many rooms or attempts | wait a minute |
| `banned` | this address is banned for a while; the message says until when | wait |
| `idle` | nothing went through the relay for 15 minutes (see [Limits](#limits)); since 1.5.0 only when signs of life are off (`alive: 0`) | connect again |
| `expired` | the room is older than 12 hours | connect again: the room is created anew |
| `restart` | the relay restarts (an update) | connect again after a moment |
| `proof-of-work`, `protocol` | a bug in the client | report it |

#### Without ES modules: `blindswitch.classic.js`

A page that cannot use modules (for example a game that must also run from `file://`) copies the single file
`blindswitch.classic.js` and loads it with a plain `<script>`. It sets `window.BlindSwitch` with the same functions:
`BlindSwitch.connect(o)`, `BlindSwitch.connectDirect(o)`, `BlindSwitch.roomId(…)`, `BlindSwitch.STUN`, `BlindSwitch.VERSION`.
The file is generated from the three modules (`npm run classic`); `npm test` fails if it is out of date.

### Packing on the relay

On the relay every message costs: delay, the relay's data limits, and traffic on the server. So `relay.js` packs:

- A text message (JSON) of at least `packMin` characters, or a binary one of at least `packMin` bytes, is packed with
  Deflate (`CompressionStream('deflate-raw')`). The packed form is sent only if it is smaller; otherwise the message goes as it is.
- A packed message over 15 000 bytes goes in parts (up to 32) and is put together again on arrival. That keeps even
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
| `direct` | `true` | `false`: relay only (stage 3), like a plain relay client |
| `stun` | `STUN` (Google, Cloudflare) | STUN servers for stage 2; `[]`: direct only within the same network |
| `wait` | `4000` | ms a partner gets to confirm the switch to a direct link, then it stays on the relay |
| `RTC` | browser's `RTCPeerConnection` | another implementation (tests); without one, everything goes via the relay |
| `connect` | `relay.js` | another relay connection with the same interface (tests) |
| `pack` | `true` | `false`: never pack on the relay |
| `packMin` | `90` | messages shorter than this (characters or bytes) are not packed |
| `alive` | `240000` | ms without anything sent over the relay after which a 6-byte sign of life goes to the room, so the relay does not close it while all partners talk directly; `0`: never |
| `part` | `16000` | over a direct link, longer text messages go in parts of this many characters |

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

## Privacy

- **Nothing is encrypted by this library.** On the relay, messages go as they are (packed, not sealed): whoever runs the
  relay can read them. `wss://` only protects the way to the relay. A game that needs secrecy must encrypt its own data
  before `send` (BlindSwitch is built for that: it treats all data as opaque bytes).
- **Direct links are encrypted** by WebRTC itself (DTLS): nobody in between can read them.
- **The room name** is a hash of room name and password (`roomId`); the relay never sees either.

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
  - 16 kB per message (packing and parts handle that, see above), 8 members per room;
  - per member 600 messages a second and 64 kB a second, counted as delivered: a message to everybody in a room of
    8 counts 7 times. Over that, data is dropped, not delayed;
  - per address (all players behind one router together) 200 MB an hour, or the address is banned. A game state at
    30 frames a second to 7 players reaches that quickly: keep relay traffic small, it is only the fallback.
  - Details: [BlindSwitch: Protection against abuse](https://github.com/Ralf1108/Blindswitch/blob/main/docs/protection.md).
- Binary messages are not split over a direct link; keep them under 64 kB. On the relay, a message that cannot be
  packed (`pack: false`, or no `CompressionStream`) must stay under 16 kB.
- Firefox on Android does not resolve the `.local` names of other devices, as far as known; between such devices a link in
  the same WiFi takes stage 2 (with STUN) or stays on the relay (without).
- `lan` means "the link uses a local address", not strictly "the same WiFi": a VPN or two browser windows on one
  machine also count as `lan`. Without statistics (old browsers) a direct link counts as stage 2.
- Tested with a fake relay and fake WebRTC (`npm test`) and with real browser windows on one machine over a local relay;
  not yet between real devices.

## Test

```
npm test     # node --test, no browser and no relay needed
```

## Versions

| Version | Change |
|---|---|
| 1.5.0 | Sign of life over the relay (option `alive`, default 4 minutes): a room where all partners talk directly is no longer closed after 15 minutes. Wire format compatible with 1.4.x (a new tag that 1.4.x drops) |
| 1.4.0 | Packing on the relay (Deflate, parts over 15 kB, options `pack` and `packMin`); text and binary keep their order; `num` from the relay. Changes the wire format: binary messages carry a tag byte |
| 1.3.0 | `blindswitch.classic.js` for pages without modules; long messages in parts over a direct link; `num` and other relay fields show through |
| 1.2.0 | `info(peer)` for troubleshooting: candidates by type, the pair in use, why a link fell back |
| 1.1.0 | `lan(peer)` and `paths().lan`: tell stage 1 (same network) from stage 2 (over the internet) |
| 1.0.0 | First version: facade `connect()`, relay client, direct WebRTC links with fallback |

The version of a copy is `VERSION` in its `connect.js`.

## License

MIT, see [LICENSE](LICENSE).
