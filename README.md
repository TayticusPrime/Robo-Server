# RoboServer

Libraries for connecting control clients to robots. A small broker-server handles registration, discovery, and connection setup. Endpoints then talk to each other directly over WebRTC for audio, video, and JSON messages.

**Status:** prototype. Signaling, WebRTC media, and the JSON data channel work between browsers. A Node.js robot (node-datachannel) is not built yet.

## Packages

| Package | Description |
| --- | --- |
| [`@roboserver/protocol`](packages/protocol) | Message types, frames, error codes, request/response helper, shared defaults. No dependencies. |
| [`@roboserver/broker`](packages/broker) | The broker-server (Node.js). |
| [`@roboserver/client`](packages/client) | `RobotNode`, `ControlNode`, `Session`, and `PeerLink` (WebRTC) for browsers; signaling also works in Node.js 22+. |
| [`@roboserver/config`](packages/config) | Config file schema, validation, and loading. |

## Quick start

Requires Node.js 22.12 or newer.

```sh
npm install
npm run build

# In three terminals:
npm run example:broker        # broker on ws://localhost:8080
npm run example:robot         # robot page on http://localhost:5173
npm run example:controller    # controller page on http://localhost:5174
```

1. Open **http://localhost:5173**, the orange **ROBOT** page. Choose what to share (camera and microphone, screen, or nothing) and press **Start robot**. Allow camera access when asked.
2. Open **http://localhost:5174**, the blue **CONTROLLER** page. Press **Connect to broker**, then **Connect** next to the robot.
3. The robot's video and audio appear on the controller page. Type in either page's message box; messages show up in the other page's terminal.

Each page has a large colored banner saying which one it is.

### From another device on your network

The controller page is served on your network too. On a phone or second computer, open `http://<this-PC's-IP>:5174`. The broker URL field fills itself in from that address. Windows Firewall may ask to allow Node.js the first time.

The robot page must stay on this PC at `localhost`, because browsers only allow camera access on `localhost` or `https`.

### Handy URL options

| Page | Option | Effect |
| --- | --- | --- |
| Robot | `?start` | Start right away |
| Robot | `?source=camera\|screen\|none` | What to share |
| Robot | `?send=text` | Send one message to each controller when it connects |
| Controller | `?connect=robot-1` | Connect to the broker and that robot right away |
| Controller | `?send=text` | Send one message when the link opens |

## Examples

| Folder | What it is |
| --- | --- |
| [examples/broker](examples/broker) | The broker, configured by [roboserver.config.json](examples/broker/roboserver.config.json). |
| [examples/robot](examples/robot) | Robot web page: shares this PC's camera, microphone, or screen, and has a message terminal. |
| [examples/controller](examples/controller) | Controller web page: robot list, video and audio, connection stats, and a message terminal. |

The pages read defaults from their own `public/roboserver.config.json`. The form fields on each page override them.

## Documentation

- [Signaling contract](docs/signaling.md): components, flow diagrams, every method, event, and error, the WebRTC peer link, and the library API.
- [Configuration file](docs/configuration.md): every setting, precedence, validation, and loading in Node and browsers.
- [Requirements](docs/requirements.md): requirements by module, with status.
