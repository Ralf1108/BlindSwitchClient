# BlindSwitchClient

Browser client for the [BlindSwitch](https://github.com/Ralf1108/Blindswitch) relay, made for small multiplayer browser games.
One call connects; the library picks the best way by itself:

| Stage | When | Where the data goes | Helper |
|---|---|---|---|
| 1. Direct, same network | both devices in the same WiFi | device → router → device | WebRTC with local addresses |
| 2. Direct, over the internet | different networks (e.g. WiFi and mobile) | device → internet → device, no server in between | WebRTC; a STUN server only tells each device its public address |
| 3. Relay | when 1 and 2 do not work | device → BlindSwitch → device | the relay forwards everything |

The relay is always needed to meet: the devices exchange their addresses through it. Messages flow via the relay right
away; as soon as a direct link stands (usually under a second), they switch over without losing or reordering anything.
If a direct link breaks, messages continue via the relay.

No dependencies, no build step: plain ES modules. Server, relay and room protocol: BlindSwitch protocol **v1** (path `/v1`),
tested with BlindSwitch 1.0.5.

## Use

Copy `connect.js`, `relay.js` and `direct.js` into your game (keep them together) and import the facade:

```js
import { connect, roomId } from './net/connect.js';

const c = connect({
  url: 'wss://your-relay.example',            // BlindSwitch address
  room: roomId('MyGame v1', 'password'),      // room id from name and password
  name: 'Player',
  joined: c => console.log('I am', c.peer),
  members: (list, host) => {},                // [{ peer, … }], host = longest member
  msg: (from, data) => {},                    // JSON messages
  bin: (from, bytes) => {},                   // Uint8Array
  closed: why => {},                          // { code, message }
});

c.send({ hello: 1 });                         // to everybody else; c.send(data, peer) to one
c.sendBin(new Uint8Array([1, 2, 3]));
c.paths();                                    // { direct: 2, relay: 1 }: partners per way
c.direct(peer);                               // true if this partner is linked directly
```

`c.sent` and `c.received` count bytes on all ways together. `c.close()` leaves the room.

### Options

| Option | Default | Meaning |
|---|---|---|
| `direct` | `true` | `false`: relay only (stage 3), like a plain relay client |
| `stun` | `STUN` (Google, Cloudflare) | STUN servers for stage 2; `[]`: direct only within the same network |
| `wait` | `4000` | ms a partner gets to confirm the switch to a direct link, then it stays on the relay |
| `RTC` | browser's `RTCPeerConnection` | another implementation (tests); without one, everything goes via the relay |
| `connect` | `relay.js` | another relay connection with the same interface (tests) |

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
- **Fallback:** If a link cannot be set up (some company, hotel or guest networks isolate devices, some mobile networks block
  it) or breaks later, that pair continues via the relay, without a new attempt.

## Privacy

For stage 2 the browser asks public STUN servers (`stun.l.google.com:19302`, `stun.cloudflare.com:3478`) which address it
has on the internet. They see the device's public IP address, nothing else; no game data passes through them. Pass
`stun: []` to avoid them; then direct links only work within the same network. Browsers hide local addresses behind random
`.local` names, which resolve within the network by multicast DNS.

## Limits

- No TURN: where no direct link is possible, the BlindSwitch relay forwards the data instead.
- The relay's own limits still apply to everything that goes through it (BlindSwitch: 16 kB per message, 8 members per room).
- Tested with a fake relay and fake WebRTC (`npm test`) and with real browser windows on one machine over a local relay;
  not yet between real devices.

## Test

```
npm test     # node --test, no browser and no relay needed
```

## License

MIT, see [LICENSE](LICENSE).
