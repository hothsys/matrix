#!/usr/bin/env bash
# Start, stop, and check on the Matrix server. Part of the org-wide ./server.sh
# launch convention (hothsys/.github#57).
#
#   ./server.sh start [port]  run in the background and open the browser
#   ./server.sh stop           shut it down
#   ./server.sh restart [port]
#   ./server.sh status
#   ./server.sh logs           follow this run's log

set -euo pipefail

APP_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PID_FILE="$APP_DIR/.server.pid"
PORT_FILE="$APP_DIR/.server.port"
LOG_FILE="$APP_DIR/.server.log"
DEFAULT_PORT=8765
APP_TITLE="Matrix"
LAUNCH_LABEL="com.matrix.travel"

running_pid() {
  [[ -f "$PID_FILE" ]] || return 1
  local pid
  pid="$(cat "$PID_FILE")"
  if [[ -n "$pid" ]] && kill -0 "$pid" 2>/dev/null; then
    echo "$pid"
    return 0
  fi
  # Stale PID file from a crash or reboot
  rm -f "$PID_FILE" "$PORT_FILE"
  return 1
}

launchd_loaded() {
  # True when the LaunchAgent (docs/background-service.md) is loaded. Then
  # launchd owns the process and .server.pid is never written, so the PID file
  # alone cannot see the server (#104).
  command -v launchctl >/dev/null 2>&1 || return 1
  launchctl print "gui/$(id -u)/$LAUNCH_LABEL" >/dev/null 2>&1
}

stray_serve_pid() {
  # PID of a listener on the port that is our own serve.py, or nothing. Only a
  # process whose command line is this repo's serve.py counts: never kill a
  # stranger's program for holding the port.
  command -v lsof >/dev/null 2>&1 || return 1
  local pid
  pid="$(lsof -nP -iTCP:"$1" -sTCP:LISTEN -t 2>/dev/null | head -n 1 || true)"
  [[ -n "$pid" ]] || return 1
  local cmd
  cmd="$(ps -p "$pid" -o command= 2>/dev/null)"
  # Glob match, not a grep pipeline: grep -q closing early would SIGPIPE ps and
  # pipefail would misread a match as failure.
  [[ "$cmd" == *"$APP_DIR/serve.py"* ]] || return 1
  echo "$pid"
}

kill_pid() {
  kill "$1" 2>/dev/null || true
  for _ in $(seq 1 20); do
    kill -0 "$1" 2>/dev/null || break
    sleep 0.25
  done
  kill -0 "$1" 2>/dev/null && kill -9 "$1" 2>/dev/null
  return 0
}

port_in_use() {
  # Python is already a requirement, so use it instead of lsof (not always installed on Linux)
  python3 -c 'import socket, sys; sys.exit(socket.socket().connect_ex(("127.0.0.1", int(sys.argv[1]))) != 0)' "$1"
}

open_browser() {
  if command -v xdg-open >/dev/null 2>&1; then
    xdg-open "$1" >/dev/null 2>&1 || true
  else
    open "$1" 2>/dev/null || true
  fi
}


start() {
  local port="${1:-$DEFAULT_PORT}"
  local pid
  if pid="$(running_pid)"; then
    echo "$APP_TITLE is already running (PID $pid) at http://localhost:$(cat "$PORT_FILE")"
    open_browser "http://localhost:$(cat "$PORT_FILE")"
    return 0
  fi
  if launchd_loaded; then
    if port_in_use "$port"; then
      echo "$APP_TITLE is running under launchd ($LAUNCH_LABEL) at http://localhost:$port"
      open_browser "http://localhost:$port"
    else
      echo "Starting $APP_TITLE via launchd ($LAUNCH_LABEL)..."
      launchctl kickstart -k "gui/$(id -u)/$LAUNCH_LABEL"
    fi
    return 0
  fi
  if port_in_use "$port"; then
    if pid="$(stray_serve_pid "$port")"; then
      echo "Found a stray $APP_TITLE process (PID $pid) holding port $port with no PID file; stopping it first."
      kill_pid "$pid"
    else
      echo "Port $port is already in use by another program. Try: $0 start <port>" >&2
      return 1
    fi
  fi


  echo "Starting $APP_TITLE on port $port (log: ${LOG_FILE#"$APP_DIR"/})..."
  nohup python3 -u "$APP_DIR/serve.py" "$port" >"$LOG_FILE" 2>&1 &
  echo $! >"$PID_FILE"
  echo "$port" >"$PORT_FILE"

  # Wait for the server to start listening (up to 10 minutes; the first run
  # may install dependencies first)
  local started=$SECONDS
  for _ in $(seq 1 2400); do
    if port_in_use "$port"; then
      echo "$APP_TITLE started in $((SECONDS - started)) s (PID $(cat "$PID_FILE")) at http://localhost:$port"
      return 0
    fi
    if ! running_pid >/dev/null; then
      tail -n 30 "$LOG_FILE" | sed 's/^/  /' >&2
      echo "$APP_TITLE failed to start; the log lines above say why (full log: $0 logs)." >&2
      return 1
    fi
    sleep 0.25
  done
  echo "$APP_TITLE is running but not yet listening on port $port; check: $0 logs" >&2
  return 1
}

stop() {
  local pid
  if pid="$(running_pid)"; then
    echo "Stopping $APP_TITLE (PID $pid)..."
    kill_pid "$pid"
    rm -f "$PID_FILE" "$PORT_FILE"
    echo "$APP_TITLE stopped."
    return 0
  fi
  if launchd_loaded; then
    echo "Stopping $APP_TITLE via launchd ($LAUNCH_LABEL)..."
    launchctl bootout "gui/$(id -u)/$LAUNCH_LABEL" 2>/dev/null || true
    rm -f "$PID_FILE" "$PORT_FILE"
    echo "$APP_TITLE stopped."
    return 0
  fi
  local port="$DEFAULT_PORT"
  [[ -f "$PORT_FILE" ]] && port="$(cat "$PORT_FILE")"
  if pid="$(stray_serve_pid "$port")"; then
    echo "Stopping a stray $APP_TITLE process (PID $pid) holding port $port..."
    kill_pid "$pid"
    echo "$APP_TITLE stopped."
    return 0
  fi
  echo "$APP_TITLE is not running."
  return 0
}

status() {
  local pid
  if pid="$(running_pid)"; then
    echo "$APP_TITLE is running (PID $pid) at http://localhost:$(cat "$PORT_FILE")"
  else
    echo "$APP_TITLE is not running."
    return 1
  fi
}

case "${1:-}" in
  start)   start "${2:-}" ;;
  stop)    stop ;;
  restart)
    # Under launchd, restart in place: a bootout here would unload the job and
    # the following start would take over outside launchd.
    if launchd_loaded && ! running_pid >/dev/null; then
      echo "Restarting $APP_TITLE via launchd ($LAUNCH_LABEL)..."
      launchctl kickstart -k "gui/$(id -u)/$LAUNCH_LABEL"
    else
      stop; start "${2:-}"
    fi
    ;;
  status)  status ;;
  logs)    touch "$LOG_FILE"; tail -n 50 -f "$LOG_FILE" ;;
  *)
    echo "Usage: $0 {start [port]|stop|restart [port]|status|logs}" >&2
    exit 1
    ;;
esac
