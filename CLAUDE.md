# BlindSwitchClient

Browser client library for the BlindSwitch relay (server: `D:\Projects\Blindswitch`, Go, do not change it from here).
Facade `connect.js` picks the best way: direct in the same network, direct over the internet (WebRTC + STUN), or the relay.
Everything about use and behaviour is in [README.md](README.md).

| File | Content |
|---|---|
| `connect.js` | facade `connect(o)`, `VERSION`, re-exports |
| `relay.js` | WebSocket connection to BlindSwitch, room id, SHA-256, proof of work |
| `direct.js` | WebRTC links per pair, switch without overtaking, fallback to the relay, WiFi or internet (`lan`) |
| `test/` | `node --test` with a fake relay and a fake WebRTC |

## Rules

- Plain ES modules, no dependencies, no build step, no DOM. Must run in the browser and in Node (tests).
- English everywhere (code, comments, docs, commits), like BlindSwitch.
- Games copy the three files; keep their interface stable. On any change raise `VERSION` in `connect.js` and `package.json`
  (semver: interface change = major, new feature = minor) and add a line to the table "Versions" in the README.
- The relay protocol belongs to BlindSwitch (`SPECIFICATION.md` there). Nothing here may need a server change.
- Commit each topic on its own. Push only when Ralf says so. Repo: https://github.com/Ralf1108/BlindSwitchClient

## Users

- CouchFight (`D:\Projects\CouchFight`, copy in `src/net/blindswitch/`)
- Sandbox Wars still has its own older copy of the relay client.

## Test

```
npm test
```
