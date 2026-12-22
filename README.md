# RoboServer

## 1. About

RoboServer is a set of open-source TypeScript libraries for connecting remote control clients to robots. It adds a remote control and video path to a robot without becoming part of the robot itself.

A small **broker-server** introduces the two sides. After that, the robot and the controller talk to each other directly: video, audio, and JSON messages, peer to peer.

**Status:** prototype.

- Working: signaling, WebRTC media, the JSON data channel, broker-provided STUN/TURN servers, and optional security (authentication, access control, and session tokens the robot enforces). Browsers work on both sides, and a Node.js robot (e.g. a Raspberry Pi camera) streams video to browser controllers, adapting to each controller's connection.
- Not built yet: plugging in a specific CA or IAM is left to you (interfaces and development stand-ins are included), and the controller side in Node.js.

Requires Node.js 22.12 or newer.

More detail:

- [Signaling contract](docs/signaling.md): every method, event, and error, flow diagrams, and the library API.
- [Configuration file](docs/configuration.md): every setting, precedence, validation, and loading.
- [Security](docs/security.md): authentication, access control, session tokens, and how to plug in your CA and IAM.
- [Requirements](docs/requirements.md): requirements by module, with status.
- [Deploying the broker and TURN server](examples/broker/README.md).

## 2. Packages

| Package | Runs in | Description |
| --- | --- | --- |
| [`@roboserver/protocol`](packages/protocol) | anywhere | Message types, frames, error codes, request/response helper, shared defaults. No dependencies. |
| [`@roboserver/broker`](packages/broker) | Node.js | The broker-server: registration, discovery, presence, signaling relay, and handing out STUN/TURN servers. |
| [`@roboserver/client`](packages/client) | browsers (signaling also in Node.js 22+) | `RobotNode` and `ControlNode` (broker connection), `Session` (signaling), and `PeerLink` (the WebRTC connection). |
| [`@roboserver/config`](packages/config) | anywhere (file loading in Node.js) | Config file schema, validation, merging, and loading. |
| [`@roboserver/security`](packages/security) | anywhere (WebCrypto) | Security (off by default): interfaces for plugging in a CA (identity) and an IAM (access control), the permission vocabulary, and broker-signed session tokens that robots enforce. No CA or IAM is included; `@roboserver/security/utilities` has insecure development stand-ins. See [docs/security.md](docs/security.md). |

## 3. Architecture

```mermaid
flowchart LR
  subgraph Server["Server"]
    B["Broker-server<br/>(WebSocket)"]
    T["TURN server<br/>(also answers STUN)"]
  end
  R["Robot-node"]
  C["Control-node"]
  R -- "register, signaling" --> B
  C -- "register, discover, signaling" --> B
  R -. "STUN / TURN" .-> T
  C -. "STUN / TURN" .-> T
  R == "WebRTC: video, audio, JSON messages<br/>(direct when possible, else relayed by TURN)" ==> C
```

There are three roles:

| Role | What it is |
| --- | --- |
| **Broker-server** | The central server. It only brokers connections; video and messages never pass through it. |
| **Robot-node** | Runs on or beside the robot. It registers under a stable ID, accepts connections, and streams its media. |
| **Control-node** | A remote client, such as a web page. It finds a robot, connects, receives the stream, and sends controls. Several control-nodes can connect to one robot. |

### How it works

1. **Register.** Robot-nodes and control-nodes each open a WebSocket to the broker and register. In reply, the broker sends each one the STUN/TURN servers to use, and keeps track of who is online.
2. **Discover.** A control-node asks the broker for the robot list and gets live presence updates as robots come and go.
3. **Connect.** The control-node asks to connect to a robot. The broker asks the robot, which accepts or refuses, and on acceptance opens a **session** between the two.
4. **Signal.** Over that session, the broker relays WebRTC setup messages between the two sides:
   - the control-node's **offer**: which media it wants, plus a data channel
   - the robot's **answer**
   - **ICE candidates**: the network addresses each side can be reached at
5. **Connect directly.** The two sides test the candidates and connect peer to peer, or through the TURN server if no direct path works. Video, audio, and messages flow over that connection.
6. **Keep track.** The broker pings every connection. A dropped endpoint is shown as `disconnected` for a grace period. If it reconnects within that time, it keeps its sessions; otherwise it is removed.

### Connection flow

```mermaid
sequenceDiagram
  autonumber
  participant R as Robot-node
  participant B as Broker-server
  participant C as Control-node
  participant T as STUN/TURN server

  Note over R,C: Connection via the broker (WebSocket)
  R->>B: register {role: robot, id: "robot-1"}
  B-->>R: registered + iceServers
  C->>B: register {role: control}
  B-->>C: registered + iceServers
  C->>B: robots.list
  B-->>C: [robot-1 (live)]
  C->>B: session.connect {robotId: "robot-1"}
  B->>R: session.request
  R-->>B: accept
  B-->>C: session opened {sessionId}

  Note over R,C: WebRTC setup, relayed by the broker (session.signal)
  C->>B: offer (media wanted + data channel)
  B->>R: offer
  R->>B: answer (media attached)
  B->>C: answer
  par Each side finds its addresses
    R->>T: STUN: what's my public address?
    T-->>R: public address
  and
    C->>T: STUN: what's my public address?
    T-->>C: public address
  end
  R->>B: ICE candidates
  B->>C: ICE candidates
  C->>B: ICE candidates
  B->>R: ICE candidates

  Note over R,C: Peer-to-peer connection (broker no longer involved)
  R->>C: ICE connectivity checks (both directions)
  alt Direct path works
    R->>C: video + audio
    R-)C: data channel: JSON messages (both directions)
  else No direct path
    R->>T: media and messages
    T->>C: relayed
  end
```

The broker's part ends with the candidate exchange at step 22. Once the two sides connect, video, audio, and messages go directly between them, or through the TURN server as a fallback. The STUN and candidate exchange really happens alongside the offer and answer ("trickle ICE"), so the connection starts as soon as a working pair is found.

### Security

Security is **optional and off by default**. Without it, anyone who can reach the broker can register and connect, as in the examples. With it on, every step of the connection flow is checked:

```mermaid
flowchart LR
  subgraph yours["Yours: adapters, not part of RoboServer"]
    CA["CA / identity provider"]
    IAM["IAM / access control"]
  end
  R["Robot-node"] -- "1 prove identity" --> B["Broker-server"]
  C["Control-node"] -- "1 prove identity" --> B
  B -- "verify" --> CA
  B -- "2 decide" --> IAM
  B -. "3 signed session token" .-> R
  B -. "3 signed session token" .-> C
  C == "4 WebRTC: the robot enforces the token" ==> R
```

1. **Authenticate (CA).** Each endpoint proves its identity to the broker when it registers, normally by signing the broker's one-time challenge with the key of a certificate from your CA. A robot must register under its own identity, so nobody can pose as another robot.
2. **Authorize (IAM).** The broker asks your IAM what each identity may do: register, see a robot (robots it may not see are invisible), connect to it, and with which rights. Organizations are kept apart unless the IAM explicitly allows crossing.
3. **Issue a session token.** For each allowed session the broker signs a short-lived token (a JWT, 15 minutes by default) listing the rights: which video and audio tracks, and which data topics the controller may read (`data.read`) or write (`data.write`). The broker renews it while the IAM still allows the session, and ends the session if not.
4. **Enforce on the robot.** The robot verifies the token with the broker's public keys and enforces it on the peer-to-peer link: it sends only granted tracks, drops messages on topics the controller may not write, and closes the session if the token expires without renewal. The controller side doesn't need to be trusted.

RoboServer **contains no specific CA or IAM**. `@roboserver/security` defines small interfaces you implement for yours, the permission vocabulary, and the token format; the broker and robot do the rest. For development and testing, `@roboserver/security/utilities` has stand-ins: an identity check that believes whatever an endpoint claims (`insecureDev`), and a generic rule-file authorizer. WebRTC media and data are always encrypted between the peers; use `wss://` (TLS, e.g. through a reverse proxy) for the broker connection in production.

Full guide: [docs/security.md](docs/security.md). Protocol details: [docs/signaling.md, Authentication](docs/signaling.md#authentication-security-enabled).

### Technologies

| Technology | Role in RoboServer |
| --- | --- |
| **WebSocket** | The connection from each endpoint to the broker. It carries registration, discovery, presence events, and signaling as small JSON request/response/event messages. WebSocket rather than REST is used because the broker must push to endpoints: connection requests, presence changes, relayed signals. |
| **WebRTC** | The direct robot-to-controller connection, built into browsers. It carries the media tracks (video and audio) and one **data channel** for JSON messages. The data channel is ordered and reliable by default, and supports both one-way messages and requests with timeouts. |
| **ICE** | Interactive Connectivity Establishment, the part of WebRTC that finds a working network path. Each side gathers **candidates**: its local addresses, its public address (via STUN), and a relay address (via TURN). The two sides exchange candidates through the broker, test them in pairs, and use the best pair that works. |
| **STUN** | A device behind a home router doesn't know its own public address. It asks a STUN server, which replies with the address it sees. That address becomes a candidate other peers can try. STUN is cheap and only helps with discovery; no media passes through it. |
| **TURN** | When no direct path works, for example on mobile networks or strict firewalls, a TURN server relays the media between the two sides. This costs server bandwidth, so it requires credentials. Every TURN server also answers STUN. |

The broker hands out STUN/TURN servers as part of registration. That keeps the server list and the TURN credentials in one place, and it will later allow short-lived, per-endpoint TURN credentials tied to each authenticated identity. Clients can add servers of their own after the broker's.

### Protocol and API

The full reference, covering every method, event, error, and rule, is [docs/signaling.md](docs/signaling.md). The message types are defined in TypeScript in [packages/protocol/src/messages.ts](packages/protocol/src/messages.ts).

**Wire format.** Every message to or from the broker is one JSON text frame of one of three kinds:

```jsonc
{ "kind": "request",  "id": "7", "method": "session.connect", "params": { "robotId": "robot-1" } }
{ "kind": "response", "id": "7", "ok": true,  "result": { "sessionId": "session-…", "robotId": "robot-1", "controlId": "control-…" } }
{ "kind": "response", "id": "7", "ok": false, "error": { "code": "UNKNOWN_ROBOT", "message": "…" } }
{ "kind": "event", "event": "presence", "data": { "change": "live", "endpoint": { … } } }
```

Either side can send requests, and every request has a timeout.

**Broker methods and events:**

| Name | Kind | From → to | Purpose |
| --- | --- | --- | --- |
| `register` | request | endpoint → broker | Join with a role, ID, name, capabilities. Returns the endpoint info, any surviving sessions, timing settings, and `iceServers`. |
| `robots.list` | request | control → broker | List robots and their status (`live` or `disconnected`). |
| `session.connect` | request | control → broker | Ask to connect to a robot. Returns the session. |
| `session.request` | request | broker → robot | Ask the robot to accept a session. It answers `{ accepted: true }` or the error `REJECTED`. |
| `session.signal` | request | endpoint → broker | Relay any JSON to the other side of a session. |
| `session.close` | request | endpoint → broker | End a session. |
| `presence` | event | broker → controls | A robot became `live`, `disconnected`, or was `removed`. |
| `session.signal` | event | broker → endpoint | Data relayed from the other side. |
| `session.closed` | event | broker → endpoint | The session ended, with a reason. |

Errors carry a code such as `UNKNOWN_ROBOT`, `PEER_UNAVAILABLE`, `REJECTED`, or `TIMEOUT`.

**WebRTC setup messages** travel as the `data` of `session.signal`, so the broker needs no WebRTC knowledge:

```jsonc
{ "type": "webrtc.description", "description": { "type": "offer", "sdp": "…" } }   // or "answer"
{ "type": "webrtc.candidate",   "candidate": { "candidate": "candidate:…", "sdpMid": "0", "sdpMLineIndex": 0 } }
```

**Data channel messages** use the same frame format. `link.send(data, { topic })` sends a `message` event, and the other side receives `{ data, topic }`. Topics are free-form labels such as `drive/cmd` or `telemetry/battery` (default `default`). With security, read and write rights are granted per topic. `link.request(method, params)` sends a request that the other side answers through `onRequest`. What goes inside `data` is up to the application; the example pages use `{ "type": "message", "text": "…" }`.

**Library API.** A minimal sketch:

```ts
// Broker (Node.js)
import { startBroker } from '@roboserver/broker';
const broker = await startBroker({ port: 8080, iceServers: [{ urls: 'stun:stun.example.com:3478' }] });

// Robot-node (browser)
import { RobotNode, PeerLink } from '@roboserver/client';
const robot = new RobotNode({ brokerUrl: 'ws://broker:8080', id: 'robot-1', name: 'My robot' });
robot.on('session', (session) => {
  const link = PeerLink.open(session, { localStream: cameraStream });
  link.on('message', ({ data, topic }) => handleCommand(topic, data));
});
await robot.start();

// Control-node (browser)
import { ControlNode, PeerLink } from '@roboserver/client';
const control = new ControlNode({ brokerUrl: 'ws://broker:8080' });
await control.start();
const robots = await control.listRobots();
const link = PeerLink.open(await control.connect('robot-1'), { receive: { audio: true, video: true } });
video.srcObject = link.remoteStream;
await link.ready;
link.send({ type: 'message', text: 'hello' });
link.send({ speed: 0.5 }, { topic: 'drive/cmd' });
```

**Configuration schema.** Settings for the broker, robot-nodes, and control-nodes can live in one JSON file with `broker`, `client`, `robot`, and `control` sections. It's validated against [packages/config/schema/roboserver.config.schema.json](packages/config/schema/roboserver.config.schema.json). Point `$schema` at that file for editor autocomplete. Every setting is described in [docs/configuration.md](docs/configuration.md).

## 4. Provided Example

The example connects a PC's camera and microphone (the "robot") to a remote web page (the "controller"), through a deployed broker and TURN server. Each side also has a terminal for text messages.

Build everything first:

```sh
npm install
npm run build
```

### Broker

[examples/broker](examples/broker) holds the broker and its config, [roboserver.config.json](examples/broker/roboserver.config.json). The config sets the port, timeouts, logging, and the STUN/TURN servers handed to every endpoint (`broker.iceServers`).

**Run locally:**

```sh
npm run example:broker        # ws://localhost:8080
```

#### TURN server

The deployed example runs a TURN server next to the broker, on the same machine. It's [coturn](https://github.com/coturn/coturn), the standard open-source TURN server. coturn also answers STUN, so this one process provides both. It runs as a separate process from the broker, and the broker only tells endpoints where it is.

| Port | Protocol | Used by |
| --- | --- | --- |
| 8080 | TCP | Broker (WebSocket, `/health`, `/robots`) |
| 3478 | UDP and TCP | coturn: STUN and TURN |
| 49160–49200 | UDP | coturn: relay ports, one per relayed connection |

The TURN address and password are set in one place, the broker config's `broker.iceServers`:

```json
"iceServers": [
  { "urls": "stun:<server-ip>:3478" },
  {
    "urls": ["turn:<server-ip>:3478?transport=udp", "turn:<server-ip>:3478?transport=tcp"],
    "username": "roboserver",
    "credential": "change-me"
  }
]
```

The broker sends this list to every endpoint when it registers. [start.sh](examples/broker/start.sh) builds coturn's own config from the same entries, so the two never disagree.

**What [start.sh](examples/broker/start.sh) does:**

1. Checks that Node.js, coturn (`turnserver`), and the built broker are present.
2. Finds the machine's private IP (`hostname -I`) and its public IP (the host in the TURN URL, or `PUBLIC_IP`). On servers behind NAT, coturn must be told the public address it is reached at.
3. Generates a coturn config from `broker.iceServers`, using [src/turn-config.ts](examples/broker/src/turn-config.ts). The config:
   - sets the port, relay range, and username/password
   - refuses to relay into private networks, including the VM's own network and the cloud metadata server
   - caps the number of relayed sessions
4. Starts coturn and the broker in parallel, with their output prefixed `[turn]` and `[broker]`.
5. Stops both on Ctrl+C or SIGTERM, and stops the other if either one exits.

Optional settings, as environment variables:

| Variable | Default | Effect |
| --- | --- | --- |
| `BROKER_CONFIG` | `examples/broker/roboserver.config.json` | Config file to use, e.g. a copy outside git holding the real password |
| `PUBLIC_IP`, `PRIVATE_IP` | detected | Override the detected addresses |
| `TURN_MIN_PORT`, `TURN_MAX_PORT` | `49160`, `49200` | Relay port range; keep the firewall rule in step |

**Deploy to a server** (the steps use Google Cloud and Ubuntu/Debian):

1. Open the firewall ports in the table above:
   ```sh
   gcloud compute firewall-rules create roboserver-broker --direction=INGRESS --allow=tcp:8080 --source-ranges=0.0.0.0/0
   gcloud compute firewall-rules create roboserver-turn   --direction=INGRESS --allow=udp:3478,tcp:3478 --source-ranges=0.0.0.0/0
   gcloud compute firewall-rules create roboserver-relay  --direction=INGRESS --allow=udp:49160-49200 --source-ranges=0.0.0.0/0
   ```
2. Install coturn, and turn off the system service the package starts. Otherwise it holds port 3478 and `start.sh` can't use it:
   ```sh
   sudo apt install -y coturn
   sudo systemctl disable --now coturn
   ```
3. Clone the repo, then run `npm ci && npm run build`.
4. In the broker config, set `vars.host` to the server's public IP or domain name (the `stun:`/`turn:` URLs use it as `${host}`; a domain is looked up in DNS for coturn) and replace the `change-me` password. Anyone with the password can relay traffic through the server, and `start.sh` warns while the placeholder is still there.
5. Start both:
   ```sh
   chmod +x examples/broker/start.sh   # once, if needed
   ./examples/broker/start.sh
   ```
   To keep it running after logging out, run it in `tmux` or `screen`, or as a systemd service.
6. Check that `curl http://<server-ip>:8080/health` returns `{"status":"ok",...}`. The broker's startup log lists the STUN/TURN URLs it hands out; it never logs credentials.

**Check the TURN server:** open one of the pages below with `?relay`. All media then goes through TURN, and the controller's stats line should show `path: relay ↔ … (relayed)`. Use `?relay` on one page only.

More detail, including the security status: [examples/broker/README.md](examples/broker/README.md).

#### CA (identity)

The CA decides *who* an endpoint is ([Security](#security) step 1). RoboServer has no CA of its own, so the example uses an **insecure development stand-in**: the broker believes whatever identity an endpoint claims. The robot claims its ID (e.g. `pi-robot`), and the controller page claims `user:<name>` from its name field.

The example configs (broker, both robots, and the controller page) all turn security on with this stand-in:

```json
"security": { "enabled": true, "insecureDev": true }
```

The broker's config also names a rule file (see [IAM](#iam-access-control) below). To run the example without security, remove the `security` section from **all** of the config files.

- The broker logs a warning at startup. Anyone can claim any identity, so **never use this in production**.
- Session tokens are still really signed and verified. The broker makes a new signing key at each start, so sessions don't survive a broker restart.
- Mixing doesn't work, by design: a secured broker refuses unsecured endpoints, and a secured endpoint refuses an unsecured broker.
- With security on, the broker's `/robots` HTTP endpoint is closed (403).

**A real CA** plugs in as two small adapters from `@roboserver/security`: a `CredentialSource` on each endpoint (e.g. sign the challenge with the device's certificate key) and an `IdentityVerifier` on the broker (check the certificate chain against your CA root, then the signature). They are code, so start the broker from your own program with `startBroker({ security: { identity, authorizer, keys } })`. See [docs/security.md, Plugging in your CA and IAM](docs/security.md#plugging-in-your-ca-and-iam).

#### IAM (access control)

The IAM decides *what* each identity may do ([Security](#security) step 2). Without an IAM, the example uses RoboServer's generic **rule-file authorizer**, which the broker's config points at (relative to the config file):

```json
"security": { "enabled": true, "insecureDev": true, "rulesFile": "rules.json" }
```

[examples/broker/rules.json](examples/broker/rules.json) says:

- **Robots** (identity kind `device`) may register, as robots only.
- **People** (kind `user`) may connect to the broker, as controllers only.
- **`Controller`** (the controller page's default name) and **`Alice`** get full control of every robot.
- **`Bob`** may watch every robot's video, but not send it anything.
- **Anyone else** sees no robots at all.

To try it, change the **Name** field on the controller page before connecting to the broker:

| Name | Result |
| --- | --- |
| `Controller` or `Alice` | Sees the robots, gets video, and messages are echoed. The terminal shows `Granted: * robot:pi-robot/*`. |
| `Bob` | Sees the robots and gets video. Messages are dropped by the robot: the page warns, and the robot logs `dropped: no data.write on robot:pi-robot/data:default`. |
| anything else, e.g. `Carol` | The robot list stays empty. To Carol, the robots don't exist. |

Notes:
- Names are case-sensitive: `alice` is not `Alice`.
- After editing `rules.json`, restart the broker; it doesn't watch the file.
- With the stand-in identity, anyone can type "Alice". This shows that access control and robot-side enforcement work; stopping impostors is the CA's job.
- Without `rulesFile`, `insecureDev` **allows everything**: tokens are issued and enforced but never deny anything.

Deny rules win over allow rules, anything not allowed is denied, and a malformed file is refused at startup. The rule format is described in [docs/security.md, The rule-file authorizer](docs/security.md#the-rule-file-authorizer).

**A real IAM** plugs in as an `Authorizer` adapter: one `decide()` method that answers questions like "may `user:alice` do `robot.connect` on `robot:pi-7`, and with which rights?". The broker caches decisions, filters discovery in batches, renews session tokens through it, and re-checks all sessions when the IAM signals a policy change.

### Robot client

The robot examples live in [examples/robot](examples/robot), one folder per platform:

| Folder | What it is |
| --- | --- |
| [examples/robot/browser](examples/robot/browser) | [Browser](#browser): a web page sharing this PC's camera, microphone, or screen |
| [examples/robot/pi](examples/robot/pi) | [Raspberry Pi](#raspberry-pi): a Node.js robot streaming the Pi camera |

#### Browser

[examples/robot/browser](examples/robot/browser) is the orange **ROBOT** web page. It registers as a robot-node and shares this PC's camera and microphone, its screen, or nothing with each controller that connects.

```sh
npm run example:robot         # http://localhost:5173
```

1. In [public/roboserver.config.json](examples/robot/browser/public/roboserver.config.json), set `vars.host` to the broker's IP or domain name (`brokerUrl` is `ws://${host}:8080`), or to `localhost` for a local broker. The page reads the file when it loads, and the **Broker URL** field overrides it.
2. Open **http://localhost:5173**, choose what to share, and press **Start robot**. Allow camera access when asked.

The page shows a preview of what it sends, the connected controllers, and a terminal. A message typed there goes to every connected controller.

The page must be opened at `localhost`, because browsers only allow camera access on `localhost` or `https`.

| URL option | Effect |
| --- | --- |
| `?start` | Start right away |
| `?source=camera\|screen\|none` | What to share |
| `?send=text` | Send one message to each controller when it connects |
| `?relay` | Send media only through the TURN server |

#### Raspberry Pi

[examples/robot/pi](examples/robot/pi) is a robot-node that runs on a Raspberry Pi in Node.js. It streams a camera (video only, no audio) to every connected controller, and repeats back any message it receives. It finds the camera itself: a Raspberry Pi ribbon-cable camera through `rpicam-vid`, or a USB webcam through ffmpeg. The camera's raw frames go to WebRTC itself (libwebrtc, via `@roamhq/wrtc`), which encodes VP8 separately for each controller and adapts bitrate and frame rate to that controller's connection. The robot also moves each controller between full, half and quarter size, so a phone on a weak link gets a smaller image without affecting the others.

On the Pi (64-bit Raspberry Pi OS, camera connected, Node.js 22.12+):

```sh
npm ci && npm run build
# set vars.host in examples/robot/pi/roboserver.config.json, then:
npm run example:robot-pi
```

Then connect to "Pi camera robot" from the CONTROLLER page. To try it on a computer without a camera, add `-- --source test`, which uses an ffmpeg test pattern instead. Requirements, options, and troubleshooting: [examples/robot/pi/README.md](examples/robot/pi/README.md).

### Control client

The controller examples live in [examples/controller](examples/controller), one folder per platform:

| Folder | What it is |
| --- | --- |
| [examples/controller/browser](examples/controller/browser) | [Browser](#browser-1): a web page that lists robots, plays their video and audio, and sends messages |

#### Browser

[examples/controller/browser](examples/controller/browser) is the blue **CONTROLLER** web page. It registers as a control-node, lists robots, and connects to one. It works with both the browser robot and the Raspberry Pi robot.

```sh
npm run example:controller    # http://localhost:5174
```

1. In [public/roboserver.config.json](examples/controller/browser/public/roboserver.config.json), set `vars.host`, as for the robot page.
2. Open **http://localhost:5174**, press **Connect to broker**, then **Connect** next to the robot.

The page shows:

- the robot's video and audio (video only from the Raspberry Pi robot)
- a live stats line: state, resolution, frame rate, bitrate, round-trip time, and whether the path is direct or relayed
- a terminal for messages, with a **Clear** button
- after connecting, the STUN/TURN servers it received

**Refreshing the page** reconnects to the broker and robot it was connected to, and keeps the message log, with the reload noted in it. A new session is opened with the robot; the old one ended with the page. This is per browser tab, and pressing a disconnect button means it stays disconnected after a refresh.

**From another device:** the page is also served on your local network at `http://<this-PC's-IP>:5174`. A controller on a different network can use the deployed broker and TURN server too. It still needs somewhere to load the page from, though, because only this PC's dev server serves it for now.

| URL option | Effect |
| --- | --- |
| `?connect=robot-1` | Connect to the broker and that robot right away |
| `?send=text` | Send one message when the link opens |
| `?relay` | Send media only through the TURN server |
