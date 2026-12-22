# Signaling contract

How robot-nodes, control-nodes, and the broker-server find each other and set up a direct connection. This covers registration, discovery, connection requests, the relay that carries the WebRTC offer, answer, and ICE candidates, and the peer link that runs once they're exchanged.

Requirements are tracked separately in [requirements.md](requirements.md), and each section here references the requirement IDs it implements.

## Contents

- [Components](#components)
- [Why WebSocket and not REST](#why-websocket-and-not-rest)
- [Overall flow](#overall-flow)
- [Wire format](#wire-format)
- [Broker methods](#broker-methods)
- [Authentication (security enabled)](#authentication-security-enabled)
- [Broker to robot methods](#broker-to-robot-methods)
- [Events](#events)
- [Errors](#errors)
- [Presence and reconnection](#presence-and-reconnection)
- [HTTP endpoints](#http-endpoints)
- [Library API](#library-api)
- [Peer link (WebRTC)](#peer-link-webrtc)
- [Configuration defaults](#configuration-defaults)

## Components

| Package | Runs in | Role |
| --- | --- | --- |
| `@roboserver/protocol` | anywhere | Message types, frame format, error codes, and the request/response helper. No dependencies. |
| `@roboserver/broker` | Node.js | The broker-server: WebSocket server holding the registry, presence, sessions, and the signal relay. |
| `@roboserver/client` | browser, Node.js 22+ | `RobotNode` and `ControlNode` classes, `Session`, and `PeerLink`. Uses the standard `WebSocket` and `RTCPeerConnection`, so it has no dependencies. `PeerLink` needs a browser for now. |
| `@roboserver/config` | anywhere (file loading: Node) | Config file schema, validation, and loading. See [configuration.md](configuration.md). |

```mermaid
flowchart LR
  subgraph Control side
    C["ControlNode<br/>(browser or Node)"]
  end
  subgraph Broker
    B["broker-server<br/>registry · presence · sessions · relay"]
  end
  subgraph Robot side
    R["RobotNode<br/>(browser today; Node later)"]
  end
  C <-- "WebSocket<br/>JSON frames" --> B
  R <-- "WebSocket<br/>JSON frames" --> B
  C <-. "WebRTC peer-to-peer<br/>audio · video · JSON data channel" .-> R
```

The broker never carries media or application data. The session relay carries only the setup messages; media and data go peer-to-peer.

## Why WebSocket and not REST

REST works for one part of this: asking "which robots are online?". It falls short for the rest:

1. **The broker must reach the robot first.** When a controller asks to connect, the broker has to tell the robot. Robots are usually behind NAT or firewalls, so the broker can't open an HTTP request to them. With REST the robot would have to poll, which adds delay and load.
2. **Signaling is a back-and-forth between two parties.** WebRTC setup sends an offer, an answer, and a stream of ICE candidates in both directions, often within milliseconds. Over REST each side would poll for the other's messages.
3. **Presence needs fast disconnect detection.** A WebSocket closing, or missing a ping, tells the broker immediately that an endpoint is gone. REST would need heartbeat calls and timeouts to infer it.
4. **Controllers need updates pushed to them.** Presence changes ("robot-1 went offline") arrive as events without polling.

**Decision:** all signaling goes over one WebSocket per endpoint. The broker also offers two read-only HTTP endpoints (`GET /robots`, `GET /health`) for dashboards, scripts, and debugging. They are a convenience, not part of the protocol.

## Overall flow

```mermaid
sequenceDiagram
  autonumber
  participant R as RobotNode
  participant B as Broker
  participant C as ControlNode

  Note over R,B: Registration
  R->>B: request register {role: robot, id, name, capabilities, meta}
  B-->>R: response {endpoint, sessions: [], heartbeatIntervalMs, graceMs}
  B--)C: event presence {change: live, endpoint: robot}

  Note over C,B: Discovery
  C->>B: request register {role: control}
  B-->>C: response {endpoint, sessions: []}
  C->>B: request robots.list
  B-->>C: response {robots: [...]}

  Note over C,R: Connection request
  C->>B: request session.connect {robotId, meta}
  B->>R: request session.request {session, control, meta}
  alt robot accepts
    R-->>B: response {accepted: true}
    B-->>C: response {sessionId, robotId, controlId}
  else robot rejects or does not answer
    R-->>B: error REJECTED (or no answer within 10 s)
    B-->>C: error REJECTED / TIMEOUT
  end

  Note over C,R: Signal relay (carries the WebRTC offer, answer, and ICE candidates; see Peer link)
  C->>B: request session.signal {sessionId, data}
  B--)R: event session.signal {sessionId, from, data}
  B-->>C: response {}
  R->>B: request session.signal {sessionId, data}
  B--)C: event session.signal {sessionId, from, data}
  B-->>R: response {}

  Note over C,R: Close
  C->>B: request session.close {sessionId, reason}
  B--)R: event session.closed {sessionId, reason, by}
  B-->>C: response {}
```

Solid arrows are requests, dashed arrows with an open head are events (no reply), and dashed arrows with a filled head are responses.

## Wire format

Implements: PRO-01 to PRO-06.

Every WebSocket message is one JSON text frame. Binary messages are ignored. There are three frame kinds:

```jsonc
// Request: expects exactly one response with the same id.
{ "kind": "request", "id": "7", "method": "session.connect", "params": { "robotId": "robot-1" } }

// Successful response.
{ "kind": "response", "id": "7", "ok": true, "result": { "sessionId": "session-…", "robotId": "robot-1", "controlId": "control-…" } }

// Error response.
{ "kind": "response", "id": "7", "ok": false, "error": { "code": "UNKNOWN_ROBOT", "message": "No robot 'robot-9' is registered" } }

// Event: one-way, no response.
{ "kind": "event", "event": "presence", "data": { "change": "live", "endpoint": { … } } }
```

- Request IDs are chosen by the sender and only need to be unique on that connection.
- Both sides can send requests. The broker sends `session.request` to robots.
- Every request has a timeout on the sender's side. Pending requests fail with `CONNECTION_CLOSED` when the socket closes.

## Broker methods

Requests an endpoint sends to the broker. Every method except `register` returns `NOT_REGISTERED` until the connection has registered.

### `register`

Implements: BRK-REG-01 to BRK-REG-07.

Available to: both roles. Must be the first request on a connection.

| Param | Type | Notes |
| --- | --- | --- |
| `role` | `"robot"` \| `"control"` | Required. |
| `id` | string | Required for robots: a stable ID that stays the same across restarts. Optional for controls; the broker generates one if missing. 1-128 characters of letters, digits, `.`, `_`, `:` and `-`. |
| `name` | string | Display name, 1-200 characters. Defaults to the ID. |
| `capabilities` | string[] | Free-form tags such as `video`, `audio`, `control`. Up to 64. |
| `meta` | object | Free-form application data. |
| `credential` | object | Required when the broker has security enabled: `{ "type": "…", … }`, answering the nonce from `auth.hello`. See [Authentication](#authentication-security-enabled). |

Result:

```jsonc
{
  "endpoint": { "id": "robot-1", "role": "robot", "name": "…", "capabilities": ["video"], "meta": {}, "status": "live" },
  "sessions": [],            // sessions the broker still holds for this ID (after a reconnect inside the grace period)
  "heartbeatIntervalMs": 10000,
  "graceMs": 30000,
  "iceServers": [            // default STUN/TURN servers for this endpoint's peer connections; [] if none
    { "urls": "stun:turn.example.com:3478" },
    { "urls": "turn:turn.example.com:3478", "username": "…", "credential": "…" }
  ]
}
```

Rules:
- If the ID is already registered **with the same role**, the newest connection wins. The broker closes the old socket with close code `4001` (Replaced), and that client stops instead of reconnecting.
- If the ID is registered **with a different role**: `ID_CONFLICT`.
- Calling `register` twice on one connection: `ALREADY_REGISTERED`.
- `iceServers` comes from the broker's `iceServers` option: a fixed list, or a function called for each registration so the broker can issue per-endpoint TURN credentials (BRK-ICE). With security, the function also receives the endpoint's principal. Endpoints use it for their peer connections and can add their own servers after it (CLI-11).
- With security enabled, the result also has `"security": { "principal": { "id", "kind", "org"?, "name"?, "expiresAt"? }, "brokerId": "…", "tokenKeys": [JWK, …] }`, and the takeover rule above only applies within one identity (see below).

### `robots.list`

Implements: BRK-DISC-01, BRK-DISC-02.

Available to: control-nodes only (`ROLE_NOT_ALLOWED` otherwise). No params.

Result: `{ "robots": EndpointInfo[] }`, sorted by ID. Includes robots inside their grace period, with `status: "disconnected"`.

With security, only robots the caller may `robot.discover` are listed, and `EndpointInfo` carries the robot's `org`.

### `robot.sessions`

Available to: control-nodes only. Params: `{ "robotId": "…" }`.

Result: `{ "sessions": [{ "sessionId", "controlId", "controlName", "principal"? }] }`, the robot's active sessions. With security, needs `session.observe` on the robot (`FORBIDDEN` otherwise), and `principal` is the controller's identity.

### `session.connect`

Implements: BRK-SES-01 to BRK-SES-05.

Available to: control-nodes only.

| Param | Type | Notes |
| --- | --- | --- |
| `robotId` | string | Required. |
| `meta` | object | Passed to the robot's accept handler. |
| `requested` | `Grant[]` | Security only: the session rights wanted (`{ permission, resource, constraints? }`, up to 64). Omit for whatever the IAM allows. |

The broker forwards a `session.request` to the robot and waits up to 10 s. Result: `{ sessionId, robotId, controlId }`, plus with security `grants` (the rights granted, after any narrowing by the robot), `token` (the signed session token) and `tokenExpiresAt`.

Errors: `UNKNOWN_ROBOT` (also when the caller may not see the robot), `FORBIDDEN` (security: not allowed to connect), `ROBOT_UNAVAILABLE` (robot disconnected), `REJECTED` (with the robot's reason), `TIMEOUT` (the robot didn't answer).

A control-node may hold several sessions, and a robot may accept sessions from several control-nodes.

### `session.signal`

Implements: BRK-SES-06 to BRK-SES-08.

Available to: either party of the session.

| Param | Type | Notes |
| --- | --- | --- |
| `sessionId` | string | Required. |
| `data` | any JSON | Required. Relayed unchanged. The broker does not read it. |

The broker delivers `data` to the other party as a `session.signal` event, then answers `{}`. Messages between the same two parties arrive in the order they were sent.

Errors: `SESSION_NOT_FOUND` (no such session, or the caller isn't part of it), `SESSION_NOT_ACTIVE` (not accepted yet), `PEER_UNAVAILABLE` (the other party is disconnected).

### `session.close`

Implements: BRK-SES-09.

Available to: either party. Params: `{ sessionId, reason? }`. Result: `{}`. The other party receives `session.closed`.

## Authentication (security enabled)

Implements: SEC-09. Only when the broker is started with `security`; otherwise `auth.hello` answers `{ "security": false }` and nothing below applies. Background and decisions: [security.md](security.md).

```mermaid
sequenceDiagram
  participant E as Endpoint
  participant B as Broker
  participant V as IdentityVerifier (CA adapter)
  participant A as Authorizer (IAM adapter)
  E->>B: auth.hello {}
  B-->>E: { security: true, challenge: { nonce, credentialTypes, brokerId }, tokenKeys, requireTls }
  Note over E: credential = sign nonce with the endpoint's key, plus its certificate (adapter-specific)
  E->>B: register { role, id, …, credential }
  B->>V: verify(credential, challenge)
  V-->>B: principal { id, kind, org, attributes, expiresAt }
  B->>A: decide(principal, endpoint.register, endpoint:<id>)
  A-->>B: allow / deny
  B-->>E: register result + security { principal, brokerId, tokenKeys }
  Note over E,B: before expiresAt: auth.hello, then auth.refresh { credential }
```

**`auth.hello`**: available before and after registration. No params. Result `{ "security": false }`, or `{ "security": true, "challenge": { "nonce", "credentialTypes", "brokerId" }, "tokenKeys": [...], "requireTls": bool }`. Each call replaces the connection's challenge; the nonce is single-use and valid for 60 s.

**`register` with security** checks, in order:

1. **A credential and an open challenge**, else `AUTH_REQUIRED`. The challenge is used up whether or not verification succeeds.
2. **The identity adapter verifies the credential** against the challenge; failure gives `AUTH_FAILED`, with details in the broker log only. A credential that's already expired also gives `AUTH_FAILED`.
3. **Robots must register with their identity as ID** (`id` = principal ID), so nobody can pose as another robot: `FORBIDDEN` otherwise. Control-nodes keep a per-connection ID; their principal travels alongside it.
4. **The IAM adapter decides `endpoint.register`** on `endpoint:<id>`; a denial gives `FORBIDDEN`. Without an authorizer, everything is denied.
5. **An ID held by a different identity** (live or within its grace period) can't be taken over: `ID_CONFLICT`. The same identity may replace its own registration as before (old socket closed with `4001`).

**`auth.refresh`** `{ "credential" }`: registered connections only, after a fresh `auth.hello`. It must prove the same principal, else `AUTH_FAILED`. Result `{ "principal" }` with the new `expiresAt`. Clients refresh automatically 60 s before expiry; if no refresh succeeds, the broker closes the socket at expiry with `4003`, and the client reconnects and authenticates afresh.

**Other rules:**

- **Register in time:** a connection must register within 30 s (`registerTimeoutMs`), or it's closed with `4004`.
- **`requireTls`:** connections that aren't TLS are closed with `4005`, and clients don't retry. TLS means the broker's own TLS, or a reverse proxy's, recognized by `X-Forwarded-Proto: https`; only rely on that header if the broker port is reachable solely through the proxy. A client with `requireTls` refuses `ws://` URLs itself.
- **Downgrade protection:** a client configured with security refuses a broker that answers `auth.hello` with `security: false`, or registers it without a `security` result.
- **HTTP `/robots`** answers `403` when security is enabled, because who may see which robot depends on the identity.

## Broker to robot methods

### `session.request`

Implements: ROB-02, ROB-03.

The broker asks a robot to accept a session. Params:

```jsonc
{
  "session": { "sessionId": "session-…", "robotId": "robot-1", "controlId": "control-…" },
  "control": { /* EndpointInfo of the requesting control-node */ },
  "meta": { /* from session.connect */ },
  "principal": { "id", "kind", "org"?, "name"? },   // security only: the controller's identity
  "grants": [ /* security only: the session's rights */ ],
  "token": "eyJ…"                                    // security only: the signed session token
}
```

To accept, the robot answers `{ "accepted": true }`. With security, the robot first verifies `token` (signature with the broker's keys, issuer, audience `robot:<its id>`, session, controller, expiry) and refuses with `TOKEN_INVALID` if it fails; it enforces the token's grants, not the plain `grants` field. It may narrow the rights by answering `{ "accepted": true, "grants": [...] }`; the broker keeps only grants the token covers and sends the robot a matching token with `session.token`. To reject, it answers with error code `REJECTED`; the message is passed to the control-node.

## Events

Implements: BRK-PRES-01 to BRK-PRES-03, BRK-SES-07, BRK-SES-09.

| Event | Sent to | Data |
| --- | --- | --- |
| `presence` | all control-nodes (with security: those that may `robot.discover` the robot) | `{ change: "live" \| "disconnected" \| "removed", endpoint: EndpointInfo }`, for robot-nodes only |
| `session.signal` | the other party | `{ sessionId, from, data }` |
| `session.closed` | the other party | `{ sessionId, reason, by }`. `by` is an endpoint ID or `"broker"`. |
| `session.token` | both parties (security) | `{ sessionId, token, expiresAt, grants }`: a renewed session token. Also sent after a re-registration for each resumed session. |

Session close reasons set by the library: `closed` (default), `stopped` (the client stopped), `expired` (one side no longer knows the session after a reconnect), `peer-removed` (the other party's grace period ran out), and with security `revoked` (the IAM no longer allows the session) and `token-expired` (the robot's token ran out without renewal).

## Errors

Implements: PRO-05.

| Code | Meaning |
| --- | --- |
| `BAD_REQUEST` | Malformed request or invalid parameters. |
| `UNKNOWN_METHOD` | The receiver doesn't implement the method. |
| `NOT_REGISTERED` | Call `register` first. |
| `ALREADY_REGISTERED` | This connection already registered. |
| `ID_CONFLICT` | The ID is in use by another role, or this client was replaced. |
| `ROLE_NOT_ALLOWED` | The caller's role can't use this method. |
| `UNKNOWN_ROBOT` | No robot with that ID. |
| `ROBOT_UNAVAILABLE` | The robot is registered but disconnected. |
| `SESSION_NOT_FOUND` | No such session for this endpoint. |
| `SESSION_NOT_ACTIVE` | The session hasn't been accepted yet. |
| `PEER_UNAVAILABLE` | The other party is disconnected. |
| `REJECTED` | The robot declined. |
| `TIMEOUT` | No answer in time. |
| `CONNECTION_CLOSED` | The connection closed, or isn't open. |
| `INTERNAL` | Unexpected failure on the remote side. |

These cover connections only. Application errors belong in the data the application sends.

WebSocket close codes the broker uses: `1001` (broker shutting down), `4001` (replaced by a newer registration with the same ID), and with security `4003` (credential expired; reconnect), `4004` (didn't register in time), and `4005` (TLS required; don't retry). A client that closes with `1000` is treated as stopping on purpose.

Security error codes: `AUTH_REQUIRED` (no credential or challenge), `AUTH_FAILED` (credential rejected), `FORBIDDEN` (authenticated but not allowed), `TOKEN_INVALID` and `TOKEN_EXPIRED` (session tokens). Clients don't retry registration after `AUTH_REQUIRED`, `AUTH_FAILED` or `FORBIDDEN`.

## Presence and reconnection

Implements: BRK-PRES-01 to BRK-PRES-05, BRK-SES-10 to BRK-SES-12, CLI-03 to CLI-07.

How the broker tracks each endpoint:

```mermaid
stateDiagram-v2
  [*] --> live: register
  live --> disconnected: socket lost or missed heartbeat
  disconnected --> live: register again with the same ID (sessions kept)
  disconnected --> removed: grace period expires (sessions closed, reason peer-removed)
  live --> removed: client stops on purpose (close code 1000)
  live --> live: same ID registers from a new socket (old socket closed with 4001)
  removed --> [*]
```

- The broker pings every connection every `heartbeatIntervalMs`. A connection that misses one full interval is dropped.
- A dropped endpoint stays listed as `disconnected` for `graceMs`, then is removed. Control-nodes get a `presence` event at each step.
- Sessions survive a reconnect inside the grace period. Signals to a disconnected party fail with `PEER_UNAVAILABLE` instead of being queued.
- On every registration the broker returns the sessions it still holds. The client drops local sessions the broker no longer has, and closes sessions the broker has but the client doesn't know about.

How the client library manages its connection:

```mermaid
stateDiagram-v2
  [*] --> idle
  idle --> connecting: start()
  connecting --> registered: register accepted
  connecting --> reconnecting: socket closed or register failed
  registered --> reconnecting: socket closed
  reconnecting --> registered: register accepted (resumed)
  reconnecting --> stopped: retries exhausted
  connecting --> stopped: register refused (BAD_REQUEST, ID_CONFLICT)
  registered --> stopped: stop() or replaced (4001)
  reconnecting --> stopped: stop()
  stopped --> connecting: start()
```

Reconnect uses exponential backoff with jitter: 500 ms, doubling up to 10 s, unlimited attempts by default.

Drop and resume, end to end:

```mermaid
sequenceDiagram
  participant R as RobotNode
  participant B as Broker
  participant C as ControlNode
  Note over R,C: Session s1 is active
  R--xB: connection lost
  B--)C: event presence {change: disconnected}
  C->>B: session.signal {s1}
  B-->>C: error PEER_UNAVAILABLE
  Note over R: backoff, then reconnect
  R->>B: register {id: robot-1}
  B-->>R: response {sessions: [s1]}
  B--)C: event presence {change: live}
  C->>B: session.signal {s1}
  B--)R: event session.signal {s1}
```

## HTTP endpoints

Implements: BRK-HTTP-01, BRK-HTTP-02.

Read-only conveniences on the same port as the WebSocket. Both send `Access-Control-Allow-Origin: *`.

| Path | Response |
| --- | --- |
| `GET /robots` | `{ "robots": EndpointInfo[] }`, the same data as `robots.list` |
| `GET /health` | `{ "status": "ok", "endpoints": n, "sessions": n }` |

## Library API

### Broker

```ts
import { startBroker } from '@roboserver/broker';

const broker = await startBroker({
  port: 8080,
  // Handed to every endpoint at registration. Can also be (endpoint) => IceServer[].
  iceServers: [{ urls: 'stun:turn.example.com:3478' }, { urls: 'turn:turn.example.com:3478', username: 'u', credential: 'p' }],
});
broker.url;            // 'ws://localhost:8080'
broker.listRobots();   // EndpointInfo[]
broker.listSessions(); // SessionInfo[]
await broker.close();
```

Command line: `roboserver-broker [--config file.json] [--port 8080] [--host 0.0.0.0] [--grace-ms 30000] [--heartbeat-ms 10000] [--log-level info]`. Flags override the config file.

### RobotNode

```ts
import { RobotNode } from '@roboserver/client';

const robot = new RobotNode({
  brokerUrl: 'ws://localhost:8080',
  id: 'robot-1',                       // stable across restarts
  name: 'Warehouse bot',
  capabilities: ['video', 'audio', 'control'],
  meta: { model: 'x1' },
  acceptSession: (req) => true,        // or false, or { accept: false, reason: 'busy' }; may be async
});

robot.on('session', (session) => {
  session.on('signal', (data) => { /* … */ });
  session.on('closed', ({ reason, by }) => { /* … */ });
});

await robot.start();   // resolves when registered; keeps retrying until then
await robot.stop();
```

### ControlNode

```ts
import { ControlNode } from '@roboserver/client';

const control = new ControlNode({ brokerUrl: 'ws://localhost:8080', name: 'Operator' });
control.on('presence', ({ change, endpoint }) => { /* … */ });

await control.start();
const robots = await control.listRobots();
const session = await control.connect('robot-1', { meta: { purpose: 'teleop' } });
// with security: session.grants; control.connect(id, { requested: [...] }); control.robotSessions(id)
session.on('signal', (data) => { /* … */ });
await session.signal({ type: 'hello' });
await session.close();
await control.stop();
```

### Shared

Both node classes have:

| Member | Description |
| --- | --- |
| `start(): Promise<EndpointInfo>` | Connect and register. |
| `stop(): Promise<void>` | Close sessions, disconnect, stop reconnecting. |
| `state` | `idle`, `connecting`, `registered`, `reconnecting`, or `stopped` |
| `endpoint` | This endpoint as the broker last reported it. |
| `listSessions(): Session[]` | Open sessions. |
| `iceServers` | STUN/TURN servers for peer connections: the broker's, then the local `iceServers` option. |
| `on(event, fn)` | Returns an unsubscribe function. Events: `state`, `registered`, `disconnected`, `error`. |

`Session` has `id`, `robotId`, `controlId`, `peerId`, `state`, `iceServers` (the node's list when the session opened), `signal(data)`, `close(reason?)`, and the events `signal` and `closed`. Signals that arrive before a `signal` listener is attached are held and delivered to the first listener.

Options common to both classes: `requestTimeoutMs` (default 10 s), `reconnect` (`enabled`, `initialDelayMs`, `maxDelayMs`, `maxAttempts`), `iceServers` (added after the broker's), `useBrokerIceServers` (default true), and `WebSocket` (to supply an implementation where there's no global one).

## Peer link (WebRTC)

Implements: PEER-01 to PEER-12.

`PeerLink` turns a session into a direct WebRTC connection with media tracks and one JSON data channel. It uses the session's relay (`session.signal`) for setup and nothing else, so the broker needs no WebRTC knowledge.

### Setup rules

- **The controller always makes the offer**; the robot always answers. Only one side ever offers, so offers never collide ("glare").
- **The controller decides which media can flow.** Its offer asks to receive audio and video (configurable with `receive`). The robot puts its tracks on the matching slots in its answer. A robot track of a kind the controller didn't ask for isn't sent, and a warning is logged.
- **One data channel, agreed in advance** on both sides (label `roboserver`, id 0, ordered and reliable). It needs no extra setup messages.
- **ICE candidates trickle**: each side sends candidates as it finds them. Candidates that arrive before the offer or answer are held, then applied.

### Signal messages

Sent as the `data` of `session.signal`. Any other `data` is left to the application.

```jsonc
{ "type": "webrtc.description", "description": { "type": "offer", "sdp": "v=0…" } }   // and "answer"
{ "type": "webrtc.candidate", "candidate": { "candidate": "candidate:…", "sdpMid": "0", "sdpMLineIndex": 0 } }
```

```mermaid
sequenceDiagram
  participant CP as Controller PeerLink
  participant B as Broker (relay)
  participant RP as Robot PeerLink
  Note over CP: PeerLink.open(session, { receive: audio + video })
  Note over RP: PeerLink.open(session, { localStream })
  CP->>B: session.signal {webrtc.description: offer}
  B--)RP: offer
  Note over RP: attach local tracks to the offered slots
  RP->>B: session.signal {webrtc.description: answer}
  B--)CP: answer
  par both directions
    CP->>B: webrtc.candidate …
    B--)RP: candidate
  and
    RP->>B: webrtc.candidate …
    B--)CP: candidate
  end
  CP-->RP: ICE + DTLS: direct connection
  Note over CP,RP: data channel opens (ready resolves) · tracks arrive · broker no longer involved
```

### Data channel messages

The data channel uses the same frame format as the broker connection ([Wire format](#wire-format)):

- `link.send(data, { topic })` sends an event frame `{ "kind": "event", "event": "message", "data": …, "topic": "drive/cmd" }`. The other side gets a `message` event with `{ data, topic }`.
- `link.request(method, params, { timeoutMs })` sends a request and waits for the other side's `onRequest` handler to answer. Default timeout 10 s.

The library doesn't define what's inside `data`. The example pages use `{ "type": "message", "text": "…" }`.

**Topics** label messages so that access can be granted per topic later (read telemetry, but write only to `drive/*`):

- **Free-form:** applications make up whatever topics they need. Segments are separated by `/`, made of letters, digits and `. _ - :`, up to 256 characters. No `*`: that is the wildcard in permissions.
- **Default topic `default`.** It is used when none is given, and is left out of the frame.
- **Reserved:** `rpc/<method>` names requests, and `sys/` carries the library's own messages. `send()` refuses both, and messages on `sys/` are never delivered to the application.

### API

```ts
// Controller
const session = await control.connect('robot-1');
const link = PeerLink.open(session, { receive: { audio: true, video: true } });
video.srcObject = link.remoteStream;
link.on('message', ({ data, topic }) => { /* … */ });
await link.ready;              // data channel open
link.send({ type: 'message', text: 'hello' });
link.send({ speed: 0.5 }, { topic: 'drive/cmd' });

// Robot: open the link as soon as the session arrives, so it sees the offer
robot.on('session', (session) => {
  const link = PeerLink.open(session, { localStream: cameraStream });
  link.on('message', ({ data, topic }) => { /* … */ });
});
```

| Member | Description |
| --- | --- |
| `PeerLink.open(session, options?)` | Start the connection. Create it right away on both sides. |
| `ready: Promise<void>` | Resolves when the data channel opens. Rejects on timeout (default 15 s), failure, or close. |
| `state` | `connecting`, `connected`, `disconnected`, `failed`, or `closed`. |
| `remoteStream: MediaStream` | Every track received from the other side. Attach it to a `<video>` element. |
| `isOpen` | True while the data channel is open. |
| `send(data, { topic }?)` | Send any JSON value. Throws if the channel isn't open. Returns false without sending when the robot's session doesn't let the controller read the topic (security). |
| `replaceLocalTrack(track)` | Robot side: send this track instead of the current one of its kind (e.g. another resolution), respecting the session's rights. |
| `guard` | Robot side, security: the `SessionGuard` the link enforces with. |
| `request(method, params?, { timeoutMs }?)` | Ask the other side and await its answer. |
| `onRequest(handler)` | Answer the other side's requests. |
| `getStats()` | The connection's `RTCStatsReport`: bitrate, frame rate, round-trip time, and the chosen path. |
| `connection` | The underlying `RTCPeerConnection`. |
| `close(reason?)` | Close the link and its session. |
| Events | `state`, `open`, `track`, `message`, `denied` (robot side, security: something was dropped or held back), `closed` |

With security, the robot's link enforces the session token: see [security.md, Enforcement on the robot](security.md#enforcement-on-the-robot).

Options: `localStream`, `receive` (controller only), `iceServers` (default `session.iceServers`, i.e. the broker's servers plus local additions; a list here replaces that), `iceTransportPolicy` (`"relay"` forces TURN, handy for testing a TURN server), `connectTimeoutMs`, `requestTimeoutMs`, and `RTCPeerConnection` and `MediaStream` (to supply implementations where there are no global ones).

#### In Node.js with libwebrtc

`PeerLink` also runs in Node.js with a WebRTC library that follows the browser API, such as [`@roamhq/wrtc`](https://github.com/WonderInventions/node-webrtc) (Google's libwebrtc). Pass its classes:

```ts
import wrtc from '@roamhq/wrtc';
import { PeerLink } from '@roboserver/client';

const source = new wrtc.nonstandard.RTCVideoSource(); // feed it raw I420 frames with source.onFrame(...)
robot.on('session', (session) => {
  const link = PeerLink.open(session, {
    localStream: new wrtc.MediaStream([source.createTrack()]),
    RTCPeerConnection: wrtc.RTCPeerConnection,
    MediaStream: wrtc.MediaStream,
  });
});
```

libwebrtc encodes the frames for each connection (VP8, VP9 or AV1; this build has no H.264), and adapts bitrate and frame rate to the connection, as a browser does. wrtc's video source doesn't lower the resolution on its own; [examples/robot/pi](../examples/robot/pi) shows one way to do it. This is how the Raspberry Pi example works.

Closing either side closes the session too, and the session closing closes the link. If the direct connection drops, the link reports `disconnected` or `failed`; automatic recovery (ICE restart) isn't built yet.

## Configuration defaults

All of these can be set in code or in a config file; see [configuration.md](configuration.md).

| Setting | Default | Where |
| --- | --- | --- |
| Request timeout | 10 s | client, broker |
| Robot accept timeout | 10 s | broker (`sessionRequestTimeoutMs`) |
| `connect()` timeout | 15 s | client; longer than the broker's, so the broker's `TIMEOUT` arrives first |
| Heartbeat interval | 10 s | broker |
| Grace period | 30 s | broker |
| Max message size | 1 MiB | broker |
| Reconnect backoff | 500 ms to 10 s, unlimited | client |
