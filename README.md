# RoboServer

Libraries for connecting control clients to robots. A small broker-server handles registration, discovery, and connection setup. Endpoints then talk to each other directly over WebRTC for audio, video, and JSON data.

**Status:** prototype. Signaling (registration, discovery, sessions, and relay) works. WebRTC media and data are not built yet.

## Packages

| Package | Description |
| --- | --- |
| [`@roboserver/protocol`](packages/protocol) | Message types, frames, error codes, request/response helper, shared defaults. No dependencies. |
| [`@roboserver/broker`](packages/broker) | The broker-server (Node.js). |
| [`@roboserver/client`](packages/client) | `RobotNode` and `ControlNode` for browsers and Node.js 22+. |
| [`@roboserver/config`](packages/config) | Config file schema, validation, and loading. |

## Quick start

Requires Node.js 22 or newer.

```sh
npm install
npm run build

# In three terminals:
npm run example:broker
npm run example:robot            # optional: -- robot-2
npm run example:controller       # optional: -- robot-2
```

The controller lists robots, connects to the first live one, sends `hello`, prints the robot's reply, and exits. Registered robots are also visible at http://localhost:8080/robots.

All three read [examples/basic/roboserver.config.json](examples/basic/roboserver.config.json). Edit it to change the port, broker URL, timeouts, or robot identity.

## Documentation

- [Signaling contract](docs/signaling.md): components, flow diagrams, every method, event, and error, and the library API.
- [Configuration file](docs/configuration.md): every setting, precedence, validation, and loading in Node and browsers.
- [Requirements](docs/requirements.md): requirements by module, with status.
