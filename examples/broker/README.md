# Example broker (with a TURN server)

The broker handles registration, discovery, and connection setup. When an endpoint registers, the broker also hands it the STUN/TURN servers listed under `broker.iceServers` in [roboserver.config.json](roboserver.config.json). Endpoints then use those for their direct WebRTC connections.

The TURN server is [coturn](https://github.com/coturn/coturn). It runs as a separate process next to the broker and answers STUN requests on the same port.

| Process | Port | What for |
| --- | --- | --- |
| Broker | TCP 8080 | Endpoints connect here (WebSocket), plus `GET /health` and `GET /robots` |
| coturn | UDP and TCP 3478 | STUN (finding public addresses) and TURN (relaying when a direct path fails) |
| coturn | UDP 49160-49200 | Relay ports, one per relayed connection |

## Run locally (broker only)

```sh
npm run example:broker
```

## Deploy on a Linux VM (broker and TURN)

These steps assume Ubuntu or Debian, and use Google Cloud for the firewall step.

### 1. Open the ports

```sh
gcloud compute firewall-rules create roboserver-broker --direction=INGRESS --allow=tcp:8080 --source-ranges=0.0.0.0/0
gcloud compute firewall-rules create roboserver-turn   --direction=INGRESS --allow=udp:3478,tcp:3478 --source-ranges=0.0.0.0/0
gcloud compute firewall-rules create roboserver-relay  --direction=INGRESS --allow=udp:49160-49200 --source-ranges=0.0.0.0/0
```

If the VM also runs its own firewall (`ufw`), open the same ports there.

### 2. Install Node.js and coturn

```sh
sudo apt update
sudo apt install -y coturn
# Node.js 22.12 or newer, e.g. from https://nodejs.org or NodeSource
node --version
```

Installing coturn may start its own system service on port 3478, which would clash with `start.sh`. Turn the service off:

```sh
sudo systemctl disable --now coturn
```

### 3. Get the code and build

```sh
git clone <this repo> roboserver && cd roboserver
npm ci
npm run build
```

### 4. Set the TURN address and password

Edit [roboserver.config.json](roboserver.config.json):

- Set `vars.host` to the server's **public** IP, or a domain name pointing at it. The `stun:` and `turn:` URLs use it as `${host}`. With a domain, `start.sh` looks up its IP for coturn automatically.
- Replace the `credential` value `change-me` with a password of your own. Anyone who has it can relay traffic through the server. `start.sh` prints a warning while the placeholder is still there.

This file is the only place to set them. `start.sh` builds coturn's config from it, so the broker and coturn always agree.

To keep the real password out of git, copy the file elsewhere and point the script at it: `BROKER_CONFIG=~/roboserver.config.json ./examples/broker/start.sh`.

### 5. Start both

```sh
chmod +x examples/broker/start.sh   # once, if git didn't keep the executable bit
./examples/broker/start.sh
```

Output from each process is prefixed with `[broker]` or `[turn]`. Ctrl+C stops both, and if either process exits, the script stops the other.

The script works out two addresses:

- The **private** IP (`hostname -I`).
- The **public** IP (the host in the TURN URL).

Many servers (most cloud VMs included) only see their private address, so coturn has to be told the public one. To set either by hand, use `PUBLIC_IP=… PRIVATE_IP=… ./examples/broker/start.sh`. `TURN_MIN_PORT` and `TURN_MAX_PORT` change the relay range; keep the firewall rule in step.

To keep it running after you log out, use `tmux`, `screen`, or a systemd service that runs `start.sh`.

### 6. Check it

```sh
curl http://<public-ip>:8080/health
```

The broker's startup log lists the ICE server URLs it hands out (credentials are never logged).

On the robot and controller pages, after connecting, the terminal shows `ICE servers: stun:…, turn:…`. To prove TURN works, open either page with `?relay` (for example `http://localhost:5174/?relay`). The controller's stats line should then show `path: relay ↔ … (relayed)`. Use `?relay` on one page only.

## Security status

This is a prototype setup:

- Security (authentication, access control, session tokens) is on, with development stand-ins: identities are taken on trust, and access follows [rules.json](rules.json). See the main [README, CA and IAM](../../README.md#ca-identity). Robots and controllers must use the same setting: their configs have `security` sections too.
- No TLS: endpoints connect over plain `ws://` (`security.requireTls` is off).
- The TURN password is one fixed, shared password.
- Connections use plain `turn:` (no TLS).

The broker can already create per-endpoint credentials: pass a function as `iceServers` to `startBroker`. Short-lived TURN credentials tied to each authenticated identity come later.

The generated coturn config refuses to relay into private address ranges, including the VM's own network and the cloud metadata server, and caps the total number of relayed sessions.
