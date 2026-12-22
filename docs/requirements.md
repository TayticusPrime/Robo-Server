# Requirements

Requirements for the interactions between components, grouped by module so each can be read, changed, and tested on its own. IDs are stable: when a requirement changes, edit it in place; when one is dropped, mark it **Dropped** rather than reusing its ID.

**Status:** **Done** = implemented and checked by running the examples, the signaling edge cases, and a headless two-browser test of the robot and controller pages. **Planned** = agreed but not built. **Backlog** = deferred; see `ai/backlog.md`.

The protocol is described in [signaling.md](signaling.md).

## PRO: Protocol and framing

| ID | Requirement | Status |
| --- | --- | --- |
| PRO-01 | All signaling uses one WebSocket per endpoint, carrying JSON text frames. Binary frames are ignored. | Done |
| PRO-02 | A frame is a `request`, a `response`, or an `event`. Frames that don't match are dropped and logged. | Done |
| PRO-03 | Every request gets exactly one response with the same `id`. Either side may send requests. | Done |
| PRO-04 | Every request has a sender-side timeout (default 10 s). When the connection closes, pending requests fail with `CONNECTION_CLOSED`. | Done |
| PRO-05 | The library defines a fixed set of connection-level error codes. Application errors are not part of the protocol. | Done |
| PRO-06 | The protocol package has no runtime dependencies and runs in browsers and Node. | Done |
| PRO-07 | Protocol versioning and negotiation. | Backlog |

## BRK-REG: Broker registration

| ID | Requirement | Status |
| --- | --- | --- |
| BRK-REG-01 | An endpoint must `register` before any other method; otherwise `NOT_REGISTERED`. | Done |
| BRK-REG-02 | Registration declares a role: `robot` or `control`. | Done |
| BRK-REG-03 | Robots must supply a stable ID. Controls may supply one; otherwise the broker generates it. | Done |
| BRK-REG-04 | Registration carries a name, capability tags, and free-form metadata, validated for type and size. | Done |
| BRK-REG-05 | When an ID registers again with the same role, the newest connection wins and the old one is closed with code 4001. | Done |
| BRK-REG-06 | An ID already registered with a different role is refused with `ID_CONFLICT`. | Done |
| BRK-REG-07 | The registration result includes the sessions the broker still holds for that ID. | Done |
| BRK-REG-08 | Authentication of endpoints at registration. | Backlog |

## BRK-DISC: Broker discovery

| ID | Requirement | Status |
| --- | --- | --- |
| BRK-DISC-01 | Control-nodes can list all registered robot-nodes with their name, capabilities, metadata, and status. | Done |
| BRK-DISC-02 | Robot-nodes cannot list robots (`ROLE_NOT_ALLOWED`). | Done |
| BRK-DISC-03 | Discovery filtering by permissions or query. | Backlog |

## BRK-PRES: Broker presence

| ID | Requirement | Status |
| --- | --- | --- |
| BRK-PRES-01 | The broker pings every connection and drops any that miss a full heartbeat interval. | Done |
| BRK-PRES-02 | A dropped endpoint is shown as `disconnected` for a grace period, then removed. | Done |
| BRK-PRES-03 | Control-nodes receive a `presence` event when a robot becomes live, disconnected, or removed. | Done |
| BRK-PRES-04 | An endpoint that closes its connection normally (code 1000) is removed immediately, with no grace period. | Done |
| BRK-PRES-05 | The broker does not try to re-establish connections. Endpoints reconnect themselves. | Done |

## BRK-SES: Broker sessions and relay

| ID | Requirement | Status |
| --- | --- | --- |
| BRK-SES-01 | Only control-nodes can request a session (`session.connect`). | Done |
| BRK-SES-02 | The broker asks the robot to accept, and returns the robot's decision to the control-node. | Done |
| BRK-SES-03 | A robot that doesn't answer within the accept timeout (default 10 s) produces `TIMEOUT`. | Done |
| BRK-SES-04 | Connecting to an unknown robot gives `UNKNOWN_ROBOT`; to a disconnected one, `ROBOT_UNAVAILABLE`. | Done |
| BRK-SES-05 | Many control-nodes may hold sessions with one robot at the same time. | Done |
| BRK-SES-06 | Only the two parties of a session can signal on it or close it. | Done |
| BRK-SES-07 | Signal data is relayed unchanged and in order. The broker doesn't read it. | Done |
| BRK-SES-08 | Signaling to a disconnected party fails with `PEER_UNAVAILABLE`; nothing is queued. | Done |
| BRK-SES-09 | Closing a session notifies the other party with the reason and who closed it. | Done |
| BRK-SES-10 | Sessions survive a party's reconnect inside the grace period. | Done |
| BRK-SES-11 | When a party is removed, its sessions close with reason `peer-removed`. | Done |
| BRK-SES-12 | Signals are refused until the robot has accepted the session (`SESSION_NOT_ACTIVE`). | Done |
| BRK-SES-13 | Authorization: who may connect to which robot. | Backlog |
| BRK-SES-14 | Rate limiting of signaling and presence. | Backlog |

## BRK-HTTP: Broker HTTP surface

| ID | Requirement | Status |
| --- | --- | --- |
| BRK-HTTP-01 | `GET /robots` returns the same list as `robots.list`. | Done |
| BRK-HTTP-02 | `GET /health` returns status and counts. | Done |
| BRK-HTTP-03 | HTTP endpoints are read-only; all changes go over WebSocket. | Done |

## BRK-OPS: Broker operations

| ID | Requirement | Status |
| --- | --- | --- |
| BRK-OPS-01 | The broker runs as a single Node process, as a library (`startBroker`) or from the command line. | Done |
| BRK-OPS-02 | Timeouts, heartbeat, grace period, and message size are configurable in code or the config file (CFG). | Done |
| BRK-OPS-03 | Logging goes through a replaceable logger, with a minimum level (`logLevel`), and can be turned off. | Done |
| BRK-OPS-04 | The broker serves as the STUN server. | Replaced by BRK-ICE: a TURN server (coturn) runs beside the broker and also answers STUN |
| BRK-OPS-05 | State kept behind an interface so Redis can be added. | Backlog |

## BRK-ICE: STUN/TURN distribution

| ID | Requirement | Status |
| --- | --- | --- |
| BRK-ICE-01 | The broker hands default STUN/TURN servers (`iceServers`) to every endpoint in the `register` result. Empty when none are configured. | Done |
| BRK-ICE-02 | The list is a fixed list (code or config file) or a function called per registration, so the broker can issue per-endpoint TURN credentials. | Done |
| BRK-ICE-03 | A failing `iceServers` function doesn't block registration: the endpoint gets an empty list and the error is logged. | Done |
| BRK-ICE-04 | The broker logs the configured STUN/TURN URLs at startup, never the credentials. | Done |
| BRK-ICE-05 | Time-limited TURN credentials tied to authentication (TURN REST API / shared secret). | Backlog (with auth) |

## CLI: Shared client connection (RobotNode and ControlNode)

| ID | Requirement | Status |
| --- | --- | --- |
| CLI-01 | The client runs in browsers and Node 22+ using the standard `WebSocket`, with no dependencies. A different implementation can be supplied. | Done |
| CLI-02 | `start()` resolves on the first successful registration. | Done |
| CLI-03 | After losing the broker, the client reconnects with exponential backoff and jitter, and re-registers with the same ID. | Done |
| CLI-04 | Reconnect limits are configurable; default is unlimited. | Done |
| CLI-05 | A client replaced by another connection with the same ID stops and does not reconnect. | Done |
| CLI-06 | A refused registration (`BAD_REQUEST`, `ID_CONFLICT`) stops the client rather than retrying. | Done |
| CLI-07 | After each registration the client reconciles sessions with the broker: drop sessions the broker lost, close ones only the broker holds. | Done |
| CLI-08 | Connection state is observable (`state` property and `state` event). | Done |
| CLI-09 | `stop()` closes all sessions, then closes the connection normally. | Done |
| CLI-10 | Errors thrown by application event listeners don't break the library. | Done |
| CLI-11 | The client uses the broker's STUN/TURN servers by default, followed by locally configured ones. `useBrokerIceServers: false` uses only the local list. Malformed entries from the broker are dropped. | Done |
| CLI-12 | Each session carries the ICE server list in effect when it opened. | Done |

## ROB: Robot-node

| ID | Requirement | Status |
| --- | --- | --- |
| ROB-01 | A robot-node registers with a stable ID, name, capabilities, and metadata. | Done |
| ROB-02 | A robot-node decides whether to accept each session request; the default is to accept. The decision may be async. | Done |
| ROB-03 | A rejection carries a reason that reaches the control-node. | Done |
| ROB-04 | The application receives a `session` event only after the acceptance has reached the broker, so it can signal straight away. | Done |
| ROB-05 | A robot-node reconnects to the broker indefinitely by default. | Done |
| ROB-06 | Identity and state recovery after a hard reboot. | Backlog |

## CTL: Control-node

| ID | Requirement | Status |
| --- | --- | --- |
| CTL-01 | A control-node lists available robot-nodes. | Done |
| CTL-02 | A control-node receives presence events for robot-nodes. | Done |
| CTL-03 | `connect(robotId)` resolves with a `Session` once the robot accepts, and rejects with the broker's error otherwise. | Done |
| CTL-04 | A control-node keeps its ID across reconnects, generated once per instance if not supplied. | Done |
| CTL-05 | The control-node always initiates; robots never start a session. | Done |
| CTL-06 | Peer-to-peer reconnect according to configuration. | Planned (see PEER-14) |

## SES: Client session

| ID | Requirement | Status |
| --- | --- | --- |
| SES-01 | `signal(data)` resolves once the broker has relayed the data, and rejects if it couldn't. | Done |
| SES-02 | Incoming signals arrive as `signal` events. Signals that arrive before the first listener is attached are held and delivered to it. | Done |
| SES-03 | `close(reason)` is safe to call more than once and notifies the other party. | Done |
| SES-04 | A `closed` event reports the reason and who closed it. | Done |
| SES-05 | WebRTC offer, answer, and ICE exchange over the session (see PEER). | Done |

## PEER: Peer link (WebRTC)

| ID | Requirement | Status |
| --- | --- | --- |
| PEER-01 | A peer link is built on a session and uses only the session's signal relay for setup. The broker needs no WebRTC knowledge. | Done |
| PEER-02 | The control-node side always makes the offer; the robot-node side always answers. | Done |
| PEER-03 | The controller chooses which media kinds to receive (default audio and video). The robot sends its tracks on the matching slots and skips kinds that weren't asked for, with a warning. | Done |
| PEER-04 | Either side may also send its own media tracks. | Done |
| PEER-05 | One ordered, reliable JSON data channel, agreed in advance on both sides, opens with the connection. | Done |
| PEER-06 | `send(data)` delivers any JSON value as a `message` event on the other side. | Done |
| PEER-07 | `request()` over the data channel waits for the other side's answer, with a default timeout of 10 s. | Done |
| PEER-08 | ICE candidates trickle; candidates that arrive early are held until the offer or answer is applied. Setup messages are handled strictly in order. | Done |
| PEER-09 | `ready` resolves when the data channel opens and rejects on timeout (default 15 s), failure, or close. | Done |
| PEER-10 | Received tracks are collected in one `remoteStream` for display. | Done |
| PEER-11 | Closing the link closes its session, and the session closing closes the link. | Done |
| PEER-12 | Connection stats (bitrate, frame rate, resolution, round-trip time, chosen path) are available through `getStats()`. | Done |
| PEER-13 | ICE servers default to the session's list (broker plus local); a list passed to `PeerLink.open` replaces it. | Done |
| PEER-17 | `iceTransportPolicy: "relay"` forces all traffic through TURN, for testing a TURN server. | Done |
| PEER-14 | Automatic recovery of a dropped direct connection (ICE restart). | Planned |
| PEER-15 | Peer link for Node.js robot-nodes using node-datachannel (`@roboserver/client-node`, `NodePeerLink`), protocol-compatible with the browser `PeerLink`. | Removed (2026-12-22): `@roboserver/client-node` dropped; Node robots use `PeerLink` with libwebrtc (PEER-21) |
| PEER-18 | A Node.js robot sends already-encoded H.264 frames without re-encoding, answering with the controller's offered H.264 payload type (constrained baseline preferred, packetization-mode 1). Frames before the first keyframe are skipped. | Removed (2026-12-22): `@roboserver/client-node` dropped; Node robots use `PeerLink` with libwebrtc (PEER-21) |
| PEER-19 | Media sections a Node.js robot doesn't send are answered as inactive, so the controller doesn't wait for them (e.g. audio on a video-only robot). | Removed (2026-12-22): `@roboserver/client-node` dropped; Node robots use `PeerLink` with libwebrtc (PEER-21) |
| PEER-20 | Controller side of the peer link in Node.js. | Backlog |
| PEER-22 | Data-channel messages carry an optional free-form topic (`send(data, { topic })`, `message` event `{ data, topic }`). Default topic `default` stays off the wire; `rpc/` and `sys/` are reserved and refused by `send()`; `sys/` messages aren't delivered to applications. | Done |
| PEER-21 | `PeerLink` runs in Node.js with a browser-compatible WebRTC library (e.g. `@roamhq/wrtc`): `RTCPeerConnection` and `MediaStream` can be passed in, and signals are sent as plain objects (no `toJSON()` needed). | Done |
| PEER-16 | Robot can add a kind of media the controller didn't originally ask for (needs the controller to re-offer). | Backlog |

## CFG: Configuration file

| ID | Requirement | Status |
| --- | --- | --- |
| CFG-01 | Broker, robot-node, and control-node settings can be supplied in one JSON file with sections `broker`, `client`, `robot`, and `control`. | Done |
| CFG-02 | Every key is optional; missing keys use the library defaults. | Done |
| CFG-03 | Robot and control settings merge in the order: overrides, role section, `client`, defaults. `reconnect` merges key by key. | Done |
| CFG-04 | Validation reports every problem with its path, including unknown keys, wrong types, and out-of-range values. | Done |
| CFG-05 | Overrides from code or command-line flags are validated with the same rules, and unset overrides don't erase file values. | Done |
| CFG-06 | A JSON Schema is published for editor autocomplete, generated from the same spec as the validator. A check detects an out-of-date schema file. | Done |
| CFG-07 | Defaults in the schema come from the same constants the broker and client use. | Done |
| CFG-08 | Validation and merging run in browsers. File loading is a separate, Node-only entry point. | Done |
| CFG-09 | Node file lookup order: explicit path, then `ROBOSERVER_CONFIG`, then `./roboserver.config.json`, then no file. A named file that's missing is an error. | Done |
| CFG-10 | The broker command line accepts `--config`, and its flags override file values. | Done |
| CFG-12 | A top-level `vars` object defines named string values that any string in the same file can use as `${name}`. Undefined names are validation errors; `$${` gives a literal `${`. | Done |
| CFG-13 | A top-level `security` section (`enabled`, `insecureDev`, `requireTls`, `rulesFile`, `sessionTokenTtlSec`, `clockSkewSec`) is validated and resolved with defaults. Off by default. | Done |
| CFG-11 | `iceServers` can be set in the `broker` section (handed out) and in `client`/`robot`/`control` (local additions), with `useBrokerIceServers` to opt out. URLs are checked for `stun:`/`turn:` schemes. | Done |

## SEC: Security (`@roboserver/security`)

Design and decisions: `ai/security-design.md` (not in the repository).

| ID | Requirement | Status |
| --- | --- | --- |
| SEC-01 | Security is optional and off by default; with it off, behavior is unchanged. | Done (phase 1) |
| SEC-02 | No specific CA or IAM in the package: `IdentityVerifier`/`CredentialSource` (identity) and `Authorizer` (access) are interfaces for adapters. `CompositeIdentityVerifier` accepts several credential types. | Done (interfaces) |
| SEC-03 | Permission vocabulary: broker scope (`endpoint.register`, `robot.discover`, `robot.connect`, `session.observe`, `session.terminate`, `broker.admin`) and session scope (`video.receive`, `audio.receive`, `video.send`, `audio.send`, `data.read`, `data.write`). Custom permissions are namespaced; unknown ones are not granted. | Done |
| SEC-04 | Resource names (`robot:<id>`, `robot:<id>/video:<track>`, `robot:<id>/data:<topic>`, …) and one wildcard rule (`*` matches any run of characters) used everywhere. Linear-time matching. | Done |
| SEC-05 | `GrantSet` answers "allowed?" with default deny; grants with unknown constraints are ignored. | Done |
| SEC-06 | Broker-signed session tokens (JWT, ES256 or Ed25519, `typ: roboserver-session+jwt`) carry session, robot, controller, principal, org, and grants. Verifiers pin the algorithms, and check type, issuer, audience, subject, session, expiry with clock skew, and the format version. | Done |
| SEC-07 | Signing keys have IDs, can be rotated (old keys stay accepted), generated for development, or imported from and exported to JWK. | Done |
| SEC-08 | `AllowAllAuthorizer` and `DenyAllAuthorizer`; insecure development identity (`DevIdentityVerifier`, `DevCredentialSource`) in `@roboserver/security/utilities`. | Done |
| SEC-09 | Broker authentication: `auth.hello` challenge (single-use nonce, 60 s), credential on `register`, robots register with their principal ID, IAM decides `endpoint.register`, only the same principal takes over an ID, credential expiry (`4003`) and `auth.refresh`, register timeout (`4004`), optional TLS requirement (`4005`, client refuses `ws://`), downgrade protection, `/robots` closed. | Done (phase 2) |
| SEC-12 | Development mode without CA or IAM: `security.insecureDev` (broker: `devBrokerSecurity()`; endpoints: `endpointSecurityFromConfig()`), with a startup warning. Session-token keys are real. | Done |
| SEC-10 | Broker authorization: `robot.discover` filters `robots.list` and presence (batched, cached per `cacheTtlMs`, cleared on policy change and credential refresh); `robot.connect` decides and returns the session grants, optionally narrowed by `requested`; unseen robots look unknown; org isolation in the broker core (cross-org needs `crossOrg: true` from the IAM); the robot gets the controller's principal and grants; `robot.sessions` with `session.observe`. Generic `RuleAuthorizer` in `utilities`, from code or `security.rulesFile`. | Done (phase 3) |
| SEC-11 | Session tokens issued with `session.request` and the `connect` result, verified by the robot before `acceptSession` (`TOKEN_INVALID` otherwise); renewed at 75% of their lifetime after a fresh IAM decision (rights only narrow), revoked (`revoked`) when no longer allowed, re-checked at once on policy change, re-sent after re-registration; `acceptSession` can narrow grants; `PeerLink` enforces them on the robot (outgoing tracks, incoming media, `data.write` per topic and `rpc/<method>`, `data.read` per topic), re-applied on renewal; the robot closes at token expiry (`token-expired`). | Done (phase 4) |

## EX: Examples

| ID | Requirement | Status |
| --- | --- | --- |
| EX-01 | The broker example runs from its own folder and config file. | Done |
| EX-02 | A robot web page shares this PC's camera and microphone, or screen, or nothing, with each connected controller. | Done |
| EX-03 | A controller web page lists robots, connects to one, and plays its video and audio. | Done |
| EX-04 | Both pages have a terminal showing sent and received messages and connection events, and an input box that sends text as a message. | Done |
| EX-05 | Each page states clearly which role it is: colored banner, page title, and icon (robot orange, controller blue). | Done |
| EX-06 | The controller page shows live connection stats: state, resolution, frame rate, bitrate, round-trip time, and whether the path is direct. | Done |
| EX-07 | The controller page can be opened from another device on the network. | Built; not yet tried on a second device |
| EX-08 | The pages take URL options to start, connect, and send a message automatically, for quick checks. | Done |
| EX-09 | A Raspberry Pi robot example in Node.js (`examples/robot/pi`): streams the Pi camera (no audio) to every controller and repeats back any message. | Done with H.264 on a Pi 5 with a USB webcam, through the deployed broker, to Chrome. The libwebrtc version (EX-18) has only been tried on Windows with the test pattern. Ribbon-cable camera not yet tried. |
| EX-18 | The Pi robot sends raw camera frames to libwebrtc (`@roamhq/wrtc`), which encodes VP8 per controller and adapts bitrate and frame rate to each connection. | Done locally (test pattern, headless Edge: VP8 1280x720 at about 29 fps); not yet tried on a Pi |
| EX-19 | The Pi robot adapts resolution per controller: the camera image is offered at full, 1/2 and 1/4 size, and each viewer moves between them using libwebrtc's bandwidth estimate and its CPU-limit flag (start at 1/2; down after 2 bad checks, up after 3 good ones, checked every 2 s). Each change is logged. | Built; switching up checked end to end, switching down checked with scripted stats only |
| EX-14 | The Pi camera runs once for all controllers, starts with the first and stops 10 s after the last, and restarts if it exits while in use, with increasing delays, giving up after 3 failed starts in a row until the next controller connects. | Built |
| EX-16 | The Pi example supports USB webcams (V4L2) through ffmpeg, converted to raw frames (MJPEG preferred, then raw, then the camera's H.264, decoded). `--source auto` picks a ribbon-cable camera if `rpicam-vid` lists one, else the first USB webcam. | Built; MJPEG capture worked on a Pi 5 in the H.264 version |
| EX-15 | The Pi example can use an ffmpeg test pattern (`--source test`) to run on any computer. | Done |
| EX-13 | Examples are grouped by role, then platform: `examples/broker`, `examples/robot/<platform>`, `examples/controller/<platform>`. | Done |
| EX-10 | The example broker config lists the deployed STUN/TURN server; the pages show which ICE servers they use. | Done |
| EX-11 | A script starts the broker and a coturn TURN/STUN server side by side on Linux, generating coturn's config from the broker config. The TURN host may be an IP or a domain name (looked up in DNS). | Built; not yet run on the VM |
| EX-12 | The pages take `?relay` to force media through TURN. | Done |
| EX-20 | The controller page survives a refresh: it reconnects to the broker and robot it was connected to (with a new controller ID and a new session), keeps its message log, and logs leaving and reconnecting. Stored per tab in sessionStorage; disconnecting by hand is remembered too. The log has a Clear button. | Done (headless Edge) |
