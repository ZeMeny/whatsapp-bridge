#!/bin/sh
# Restart loop for the box. There is no systemd. Run this inside tmux session "wab".
# A second start exits without launching another process. The lock is released when this shell exits.
set -eu
if [ -z "${WAB_DATA_DIR:-}" ]; then
  echo "WAB_DATA_DIR is required" >&2
  exit 1
fi
ROOT=$(CDPATH= cd -- "$(dirname "$0")/.." && pwd)
cd "$ROOT"
DATA_DIR=$WAB_DATA_DIR
mkdir -p "$DATA_DIR"
chmod 700 "$DATA_DIR" 2>/dev/null || true
LOCK="$DATA_DIR/bridge.lock"
PIDFILE="$DATA_DIR/bridge.pid"
DELAY=${WAB_RESTART_DELAY:-5}
STABLE=${WAB_STABLE_SEC:-30}
CHILD=${WAB_CHILD_CMD:-node dist/main.js}
export WAB_DATA_DIR="$DATA_DIR"
export WAB_ALLOW_REAL_SOCKET=${WAB_ALLOW_REAL_SOCKET:-1}

exec 9>"$LOCK"
if ! flock -n 9; then
  echo "whatsapp-bridge is already running" >&2
  exit 0
fi
echo $$ >"$PIDFILE"
backoff=$DELAY
while true; do
  started=$(date +%s)
  set +e
  # shellcheck disable=SC2086
  $CHILD
  status=$?
  set -e
  now=$(date +%s)
  uptime=$((now - started))
  # A clean stop after a stable run returns to the base delay.
  # A crash backs off even when the process stayed up, so a liveness exit cannot spin every 5s.
  if [ "$status" -eq 0 ] && [ "$uptime" -ge "$STABLE" ]; then
    backoff=$DELAY
  fi
  sleep "$backoff"
  if [ "$status" -ne 0 ] || [ "$uptime" -lt "$STABLE" ]; then
    if [ "$backoff" -lt 30 ]; then
      backoff=$((backoff * 2))
      if [ "$backoff" -gt 30 ]; then
        backoff=30
      fi
    fi
  fi
done
