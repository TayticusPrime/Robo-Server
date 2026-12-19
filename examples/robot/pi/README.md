# Raspberry Pi robot

A robot-node that runs on a Raspberry Pi in Node.js:

- It streams the Pi camera to every connected controller over WebRTC. Video only, no audio.
- It repeats back any message it receives.

Use it with the blue CONTROLLER page ([examples/controller/browser](../../controller/browser)).

## How it works

```
rpicam-vid ──H.264──► H264FrameSplitter ──frames──► NodePeerLink (one per controller) ──WebRTC──► browser
```

- **`rpicam-vid`** (or `libcamera-vid` on older systems) encodes H.264 with the Pi's hardware encoder and writes it to stdout.
- **The robot sends those frames as they are.** No decoding or re-encoding happens on the Pi, so CPU use stays low. Earlier attempts that decoded with ffmpeg and re-encoded in Node were slow and fragile.
- **One camera process serves every controller.** It starts when the first controller connects and stops 10 seconds after the last one leaves.
- **A keyframe every second, with the stream headers repeated** (`--intra <fps> --inline`). A controller joining at any moment starts seeing video within a second.
- **WebRTC comes from [`@roboserver/client-node`](../../../packages/client-node)** (node-datachannel). It speaks the same protocol as the browser pages, and uses the STUN/TURN servers the broker hands out.

## Requirements

- **A Raspberry Pi running 64-bit Raspberry Pi OS** (Bookworm or later), with a camera module connected:
  - Pi 3, 4, 5, and Zero 2 W can all run the 64-bit OS.
  - node-datachannel ships ready-made binaries for 64-bit ARM only. On 32-bit Pi OS it would have to be compiled from source.
- **Camera working:** `rpicam-hello --list-cameras` lists it. Install the tools with `sudo apt install rpicam-apps` if needed.
- **Node.js 22.12 or newer**, from https://nodejs.org or NodeSource. Check with `node --version`.
- **The Pi 5 has no hardware H.264 encoder.** There, `rpicam-vid` encodes in software, which costs CPU. If it struggles, try `--width 640 --height 480 --fps 15`.

## Set up

On the Pi:

```sh
git clone <this repo> roboserver && cd roboserver
npm ci
npm run build
```

Edit [roboserver.config.json](roboserver.config.json):

```json
{
  "vars": { "host": "35.255.170.155" },
  "robot": { "id": "pi-robot", "name": "Pi camera robot", "brokerUrl": "ws://${host}:8080" }
}
```

- `vars.host`: the broker's IP or domain name.
- `robot.id`: must be unique among your robots. `robot.name` is what controllers see.

## Run

```sh
npm run example:robot-pi
# or, from this folder:
npm start
```

Then open the CONTROLLER page, press **Connect to broker**, and **Connect** next to "Pi camera robot". Messages you send come straight back. The robot's console shows each controller connecting, the network route it took (e.g. `srflx ↔ relay (UDP)`), and each echoed message.

Options, passed after `--` (e.g. `npm start -- --width 640 --height 480`):

| Option | Default | Effect |
| --- | --- | --- |
| `--width`, `--height` | `1280`, `720` | Video size |
| `--fps` | `30` | Frame rate (also the keyframe interval: one per second) |
| `--bitrate` | `2000000` | Target bitrate in bits per second |
| `--source` | `camera` | `test` uses an ffmpeg test pattern instead of the camera, to try it on any computer with ffmpeg installed |
| `--config`, `-c` | `roboserver.config.json` | Config file |

To keep it running after you log out, use `tmux`, `screen`, or a systemd service.

## Try it without a Pi

On any computer with Node.js and ffmpeg (with libx264):

```sh
npm run build
npm start -w examples/robot/pi -- --source test
```

## Troubleshooting

| Symptom | Check |
| --- | --- |
| `Neither rpicam-vid nor libcamera-vid was found` | `sudo apt install rpicam-apps` |
| Camera errors in the `[rpicam-vid]` lines | `rpicam-hello --list-cameras`; check the ribbon cable; on older OS releases, enable the camera in `raspi-config` |
| Controller connects but no video | The controller's browser needs H.264 (Edge, Chrome, Safari, and Firefox all have it; Firefox may download it on first use). The robot logs a warning if the offer had no usable H.264. |
| Video only works on the same network | The broker config needs a reachable TURN server; see [examples/broker/README.md](../../broker/README.md) |
| `Cannot find module ... node-datachannel` on the Pi | Use 64-bit Raspberry Pi OS (`uname -m` should print `aarch64`), then `npm ci` again |
