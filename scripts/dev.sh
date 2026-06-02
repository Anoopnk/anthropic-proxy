#!/usr/bin/env bash
#
# dev.sh — start / stop / restart the anthropic-proxy as a background process,
# tracking it with a .pid file and capturing access logs to a file.
#
#   scripts/dev.sh start      start in the background (no-op if already running)
#   scripts/dev.sh stop       stop the running instance (graceful, then force)
#   scripts/dev.sh restart    stop then start
#   scripts/dev.sh status     show whether it's running and on what pid/port
#   scripts/dev.sh logs       tail -f the access log
#
# Config is read from .env (if present) the same way `node server.js` would.
# DEBUG is enabled by default so request access lines are logged.

set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
ENTRY="$ROOT/server.js"
PID_FILE="$ROOT/.proxy.pid"
LOG_DIR="$ROOT/logs"
LOG_FILE="$LOG_DIR/proxy.log"

load_env() {
  if [[ -f "$ROOT/.env" ]]; then
    set -a
    # shellcheck disable=SC1091
    source "$ROOT/.env"
    set +a
  fi
}

current_pid() {
  [[ -f "$PID_FILE" ]] && cat "$PID_FILE" 2>/dev/null || true
}

is_running() {
  local pid; pid="$(current_pid)"
  [[ -n "$pid" ]] && kill -0 "$pid" 2>/dev/null
}

start() {
  if is_running; then
    echo "already running (pid $(current_pid))"
    return 0
  fi
  rm -f "$PID_FILE"            # clear any stale pid file
  mkdir -p "$LOG_DIR"
  load_env
  : "${DEBUG:=1}"; export DEBUG   # access logging on in dev

  echo "starting anthropic-proxy..." | tee -a "$LOG_FILE"
  nohup node "$ENTRY" >>"$LOG_FILE" 2>&1 &
  local pid=$!
  echo "$pid" >"$PID_FILE"

  sleep 0.5
  if is_running; then
    echo "started (pid $pid) -> http://${HOST:-127.0.0.1}:${PORT:-9741}"
    echo "logs:   $LOG_FILE"
    echo "pidfile: $PID_FILE"
  else
    echo "failed to start; check $LOG_FILE" >&2
    rm -f "$PID_FILE"
    return 1
  fi
}

stop() {
  if ! is_running; then
    echo "not running"
    rm -f "$PID_FILE"
    return 0
  fi
  local pid; pid="$(current_pid)"
  echo "stopping pid $pid..."
  kill "$pid" 2>/dev/null || true
  for _ in $(seq 1 20); do                 # up to ~5s for graceful exit
    kill -0 "$pid" 2>/dev/null || break
    sleep 0.25
  done
  if kill -0 "$pid" 2>/dev/null; then
    echo "still alive, forcing (SIGKILL)..."
    kill -9 "$pid" 2>/dev/null || true
  fi
  rm -f "$PID_FILE"
  echo "stopped"
}

status() {
  if is_running; then
    local pid; pid="$(current_pid)"
    load_env
    echo "running (pid $pid) -> http://${HOST:-127.0.0.1}:${PORT:-9741}"
  else
    echo "stopped"
    [[ -f "$PID_FILE" ]] && echo "(stale pid file present: $PID_FILE)"
  fi
}

logs() {
  mkdir -p "$LOG_DIR"; touch "$LOG_FILE"
  echo "tailing $LOG_FILE (ctrl-c to stop)"
  tail -n 100 -f "$LOG_FILE"
}

case "${1:-}" in
  start)   start ;;
  stop)    stop ;;
  restart) stop; start ;;
  status)  status ;;
  logs)    logs ;;
  *)
    echo "usage: $0 {start|stop|restart|status|logs}" >&2
    exit 1 ;;
esac
