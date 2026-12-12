#!/usr/bin/env bash
# Start/stop the Cline browser-output watcher without systemd.
#
#   cline-watcher.sh start|stop|restart|status
#
# The systemd user unit (cline-browser-output.service) does the same at login;
# this script is for manual runs and for systems without a user systemd.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
WATCHER="$SCRIPT_DIR/cline-watcher.cjs"
CACHE="$HOME/.cache/cline-browser-output"
PID_FILE="$CACHE/watcher.pid"
LOG_FILE="$CACHE/watcher.log"
NODE="$(command -v node || echo /usr/local/bin/node)"

is_running() {
  [ -f "$PID_FILE" ] || return 1
  local pid
  pid="$(cat "$PID_FILE" 2>/dev/null || true)"
  [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null
}

case "${1:-}" in
  start)
    if is_running; then
      echo "already running (pid $(cat "$PID_FILE"))"
      exit 0
    fi
    mkdir -p "$CACHE"
    nohup "$NODE" "$WATCHER" >>"$CACHE/stdout.log" 2>&1 &
    echo "started (pid $!)"
    ;;
  stop)
    if is_running; then
      kill "$(cat "$PID_FILE")"
      echo "stopped"
    else
      echo "not running"
    fi
    rm -f "$PID_FILE"
    ;;
  restart)
    "$0" stop
    sleep 1
    "$0" start
    ;;
  status)
    if is_running; then
      echo "running (pid $(cat "$PID_FILE"))"
    else
      echo "not running"
      exit 1
    fi
    tail -3 "$LOG_FILE" 2>/dev/null || true
    ;;
  *)
    echo "usage: $0 start|stop|restart|status" >&2
    exit 2
    ;;
esac