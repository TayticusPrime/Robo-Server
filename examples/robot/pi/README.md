# Raspberry Pi robot

A robot-node that runs on a Raspberry Pi in Node.js:

- It streams a camera to every connected controller over WebRTC. Video only, no audio. The camera can be a Raspberry Pi ribbon-cable camera or a USB webcam.
- It repeats back any message it receives.

Use it with the blue CONTROLLER page ([examples/controller/browser](../../controller/browser)).

## How it works

```
capture command ──raw frames──► ladder (full, 1/2, 1/4 size) ──► PeerLink + libwebrtc (one per controller) ──WebRTC──► browser
```

The camera delivers raw, unencoded frames. WebRTC itself (Google's libwebrtc, via [`@roamhq/wrtc`](https://github.com/WonderInventions/node-webrtc)) encodes them, separately for each controller, in VP8. That gives each viewer the same adaptation a browser video call has:

- **Bitrate and frame rate follow the connection.** libwebrtc estimates each viewer's bandwidth from its feedback (congestion control), steers its encoder to match, and drops frames when needed. It also sends a fresh keyframe whenever a viewer loses one.
- **Resolution follows too.** wrtc's video source ignores libwebrtc's own requests to lower the resolution. So the robot offers the camera image at full, half and quarter size, and moves each viewer between them based on libwebrtc's bandwidth estimate and CPU load. A viewer starts at half size, moves up once the estimate allows, and moves down when the connection or the CPU can't keep up. The robot logs each change.
- **Viewers don't affect each other.** A phone on a weak link gets a small image without lowering the quality for a laptop on the same network.
- **Every browser can play it.** Every WebRTC browser supports VP8, including Firefox without the OpenH264 plugin.

The capture command depends on the camera. With the default `--source auto`, the robot uses a ribbon-cable camera if `rpicam-vid` lists one, otherwise the first USB webcam.

| Camera | Capture command | Camera format used |
| --- | --- | --- |
| Raspberry Pi camera (ribbon cable) | `rpicam-vid --codec yuv420` (or `libcamera-vid` on older systems) | Raw frames |
| USB webcam | `ffmpeg` (V4L2), converted to raw frames | MJPEG if offered, else raw, else the camera's H.264 (decoded) |

- **`rpicam-vid` only supports Raspberry Pi cameras.** It ignores USB webcams and reports "no cameras available", even though libcamera lists them. USB webcams go through ffmpeg instead.
- **For a USB webcam**, the robot asks ffmpeg which formats the camera offers and logs them. It picks the requested size or the closest smaller one the camera offers.
- **For a Raspberry Pi camera, the width is rounded down to a multiple of 64.** `rpicam-vid` pads each row to that alignment, and the robot reads fixed-size frames.
- **One camera process serves every controller.** It starts when the first controller connects and stops 10 seconds after the last one leaves. Smaller sizes are only computed while a viewer uses them.
- **If the camera fails to start, the robot retries with increasing delays** (2 s, then 4 s). After 3 failures in a row, it waits for the next controller to connect before trying again.
- **Signaling and the data channel use the same `PeerLink` as the browser pages,** and the STUN/TURN servers the broker hands out.
- **Encoding costs CPU on the Pi.** Each viewer has its own VP8 encoder. A Pi 5 handles 720p for a viewer or two. When the CPU can't keep up, libwebrtc reports it and the robot lowers that viewer's size. For many viewers, lower `--width`/`--height`/`--fps`.

## Requirements

- **A Raspberry Pi running 64-bit Raspberry Pi OS** (Bookworm or later), with a camera connected:
  - Pi 4 and Pi 5 are recommended, since video is encoded in software. Pi 3 and Zero 2 W can run the 64-bit OS, but expect small sizes only.
  - `@roamhq/wrtc` ships ready-made binaries for 64-bit ARM (and for Windows, macOS and x64 Linux), but not for 32-bit Pi OS.
- **For a Raspberry Pi camera:** `rpicam-hello --list-cameras` lists it. Install the tools with `sudo apt install rpicam-apps` if needed.
- **For a USB webcam:** ffmpeg, from `sudo apt install ffmpeg`. Check the camera with `ffmpeg -hide_banner -f v4l2 -list_formats all -i /dev/video0`.
- **Node.js 22.12 or newer.** Check with `node --version`. Raspberry Pi OS's own `nodejs` package is older, so install it from NodeSource:
  ```sh
  curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
  sudo apt install -y nodejs
  ```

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

Then open the CONTROLLER page, press **Connect to broker**, and **Connect** next to "Pi camera robot". Messages you send come straight back. The robot's console shows each controller connecting, the network route it took (e.g. `srflx ↔ relay (udp)`), each size change with the bandwidth estimate behind it (e.g. `down from 1280x720 to 640x360 (estimate 600 kbps)`), and each echoed message.

Options, passed after `--` (e.g. `npm start -- --width 640 --height 480`):

| Option | Default | Effect |
| --- | --- | --- |
| `--width`, `--height` | `1280`, `720` | Largest video size. Half and quarter of it are offered as well. |
| `--fps` | `30` | Camera frame rate. libwebrtc may send fewer frames to a viewer on a slow link. |
| `--source` | `auto` | `auto` finds the camera. `csi` forces the Raspberry Pi camera, and `usb` forces a USB webcam. `test` uses an ffmpeg test pattern, to try it on any computer with ffmpeg installed. |
| `--device` | first USB webcam | USB webcam device, e.g. `/dev/video2` |
| `--config`, `-c` | `roboserver.config.json` | Config file |

To keep it running after you log out, use `tmux`, `screen`, or a systemd service.

## Try it without a Pi

On any computer with Node.js and ffmpeg:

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
| Video is small or blurry on one viewer | That viewer's connection or the Pi's CPU is the limit. The robot's `[video]` lines show the size, the estimate, and `limited by bandwidth` or `limited by cpu`. On Wi-Fi, a relayed route (`relay` in the route) adds a detour through the TURN server. |
| Video only works on the same network | The broker config needs a reachable TURN server; see [examples/broker/README.md](../../broker/README.md) |
| `Cannot find module ... wrtc` or `wrtc-linux-...` on the Pi | Use 64-bit Raspberry Pi OS (`uname -m` should print `aarch64`), then `npm ci` again |
