#!/usr/bin/env bash
# Starts the broker and a coturn TURN/STUN server together. Ctrl+C stops both.
# TURN address and credentials come from broker.iceServers in the broker config.
#
#   ./start.sh
#   BROKER_CONFIG=/path/config.json ./start.sh
#
# Optional: PUBLIC_IP, PRIVATE_IP, TURN_MIN_PORT, TURN_MAX_PORT.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
CONFIG="${BROKER_CONFIG:-$HERE/roboserver.config.json}"
TURN_MIN_PORT="${TURN_MIN_PORT:-49160}"
TURN_MAX_PORT="${TURN_MAX_PORT:-49200}"

die() { echo "[start] $*" >&2; exit 1; }

command -v node >/dev/null || die "node not found (Node 22.12 or later is required)"
command -v turnserver >/dev/null || die "turnserver not found: install coturn"
[ -f "$HERE/dist/broker.js" ] || die "broker not built: run 'npm ci && npm run build' in the repo root"
[ -f "$CONFIG" ] || die "config not found: $CONFIG"

# Public IP defaults to the TURN URL's host (looked up in DNS if it's a name).
PRIVATE_IP="${PRIVATE_IP:-$(hostname -I 2>/dev/null | awk '{print $1}')}"
PUBLIC_IP="${PUBLIC_IP:-}"

TURN_CONF="$(mktemp "${TMPDIR:-/tmp}/roboserver-turnserver.XXXXXX.conf")"
chmod 600 "$TURN_CONF"
node "$HERE/dist/turn-config.js" --config "$CONFIG" \
  --public-ip "$PUBLIC_IP" --private-ip "$PRIVATE_IP" \
  --min-port "$TURN_MIN_PORT" --max-port "$TURN_MAX_PORT" > "$TURN_CONF"

echo "[start] TURN: public ${PUBLIC_IP:-(from config)}, private ${PRIVATE_IP:-?}, relay ports $TURN_MIN_PORT-$TURN_MAX_PORT"

# Process substitution (not a pipe) so $! is the server's PID.
turnserver -c "$TURN_CONF" > >(sed -u 's/^/[turn] /') 2>&1 &
TURN_PID=$!
node "$HERE/dist/broker.js" --config "$CONFIG" > >(sed -u 's/^/[broker] /') 2>&1 &
BROKER_PID=$!

stop() {
  trap - INT TERM EXIT
  kill -TERM "$TURN_PID" "$BROKER_PID" 2>/dev/null || true
  wait "$TURN_PID" "$BROKER_PID" 2>/dev/null || true
  rm -f "$TURN_CONF"
}
trap 'stop; exit 0' INT TERM
trap stop EXIT

# If either process exits, stop the other.
set +e
wait -n "$TURN_PID" "$BROKER_PID"
STATUS=$?
set -e
echo "[start] a process exited (status $STATUS); stopping the other" >&2
exit "$STATUS"
