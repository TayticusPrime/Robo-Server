# Raspberry Pi robot

A robot-node that runs on a Raspberry Pi in Node.js:

- It streams a camera to every connected controller over WebRTC. Video only, no audio. The camera can be a Raspberry Pi ribbon-cable camera or a USB webcam.
- It repeats back any message it receives.

Use it with the blue CONTROLLER page ([examples/controller/browser](../../controller/browser)).

## How it works

```
capture command ──H.264──► H264FrameSplitter ──frames──► NodePeerLink (one per controller) ──WebRTC──► browser
```

The capture command depends on the camera. With the default `--source auto`, the robot uses a ribbon-cable camera if `rpicam-vid` lists one, otherwise the first USB webcam.

| Camera | Capture command | Encoding |
| --- | --- | --- |
| Raspberry Pi camera (ribbon cable) | `rpicam-vid` (or `libcamera-vid` on older systems) | The Pi's hardware encoder; in software on a Pi 5 |
| USB webcam that outputs H.264 itself | `ffmpeg` | None: the camera's H.264 is passed through |
| Other USB webcam (MJPEG or raw) | `ffmpeg` | `libx264` in software on the Pi (fast, low-latency settings) |

- **`rpicam-vid` only supports Raspberry Pi cameras.** It ignores USB webcams and reports "no cameras available", even though libcamera lists them. USB webcams go through ffmpeg instead.
- **For a USB webcam**, the robot asks ffmpeg which formats the camera offers and logs them. It prefers H.264, then MJPEG, then raw frames, and picks the requested size or the closest smaller one the camera offers.
- **The robot sends the H.264 frames as they are.** Nothing is re-encoded in Node. (Earlier attempts that decoded with ffmpeg and re-encoded in Node were slow and fragile.)
- **One camera process serves every controller.** It starts when the first controller connects and stops 10 seconds after the last one leaves.
- **A keyframe every second, with the stream headers repeated.** A controller joining at any moment starts seeing video within a second. For a USB webcam's own H.264, the camera decides how often keyframes come; the stream headers are still repeated.
- **If the camera fails to start, the robot retries with increasing delays** (2 s, then 4 s). After 3 failures in a row, it waits for the next controller to connect before trying again.
- **WebRTC comes from [`@roboserver/client-node`](../../../packages/client-node)** (node-datachannel). It speaks the same protocol as the browser pages, and uses the STUN/TURN servers the broker hands out.

## Requirements

- **A Raspberry Pi running 64-bit Raspberry Pi OS** (Bookworm or later), with a camera connected:
  - Pi 3, 4, 5, and Zero 2 W can all run the 64-bit OS.
  - node-datachannel ships ready-made binaries for 64-bit ARM only. On 32-bit Pi OS it would have to be compiled from source.
- **For a Raspberry Pi camera:** `rpicam-hello --list-cameras` lists it. Install the tools with `sudo apt install rpicam-apps` if needed.
- **For a USB webcam:** ffmpeg, from `sudo apt install ffmpeg`. Check the camera with `ffmpeg -hide_banner -f v4l2 -list_formats all -i /dev/video0`.
- **Node.js 22.12 or newer.** Check with `node --version`. Raspberry Pi OS's own `nodejs` package is older, so install it from NodeSource:
  ```sh
  curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
  sudo apt install -y nodejs
  ```
- **The Pi 5 has no hardware H.264 encoder.** There, video is encoded in software unless a USB webcam supplies H.264 itself. If it struggles, try `--width 640 --height 480 --fps 15`.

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
| `--source` | `auto` | `auto` finds the camera. `csi` forces the Raspberry Pi camera, and `usb` forces a USB webcam. `test` uses an ffmpeg test pattern, to try it on any computer with ffmpeg installed. |
| `--device` | first USB webcam | USB webcam device, e.g. `/dev/video2` |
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
| `Node.js 22.12 or newer is required`, or `No WebSocket implementation` | Upgrade Node.js (see Requirements), then run `npm ci` and `npm run build` again |
| `no cameras available` from `rpicam-vid`, with a USB webcam | `rpicam-vid` doesn't support USB webcams. Use `--source auto` (the default) or `--source usb`, and install ffmpeg. |
| `USB cameras need ffmpeg` | `sudo apt install ffmpeg` |
| ffmpeg errors in the `[ffmpeg]` lines for a USB webcam | Check the formats and sizes it offers (see Requirements), then pick one with `--width`/`--height`/`--fps`. Another program may also be using the camera. |
| `Neither rpicam-vid nor libcamera-vid was found` | `sudo apt install rpicam-apps` (for Raspberry Pi cameras) |
| Camera errors in the `[rpicam-vid]` lines | `rpicam-hello --list-cameras`; check the ribbon cable; on older OS releases, enable the camera in `raspi-config` |
| Controller connects but no video | The controller's browser needs H.264 (Edge, Chrome, Safari, and Firefox all have it; Firefox may download it on first use). The robot logs a warning if the offer had no usable H.264. |
| Video only works on the same network | The broker config needs a reachable TURN server; see [examples/broker/README.md](../../broker/README.md) |
| `Cannot find module ... node-datachannel` on the Pi | Use 64-bit Raspberry Pi OS (`uname -m` should print `aarch64`), then `npm ci` again |
