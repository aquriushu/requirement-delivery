#!/bin/sh
set -eu
ROOT=$(CDPATH= cd -- "$(dirname "$0")/.." && pwd)
PIDFILE="$ROOT/.run/app.pid"
LOG="$ROOT/.run/app.log"
PORT=18480

open_page() {
  if [ "$(uname -s)" = "Darwin" ]; then
    open "http://localhost:$PORT"
  elif command -v xdg-open >/dev/null 2>&1; then
    xdg-open "http://localhost:$PORT"
  fi
}

running_pid() {
  if [ -f "$PIDFILE" ]; then
    pid=$(cat "$PIDFILE" 2>/dev/null || echo "")
    if [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null; then
      printf '%s' "$pid"
      return 0
    fi
  fi
  return 1
}

start_service() {
  pid=$(running_pid || true)
  if [ -n "${pid:-}" ]; then
    open_page
    return 0
  fi

  sh "$ROOT/scripts/setup-tools.sh"
  export PATH="$ROOT/.tools/node/bin:$PATH"
  mkdir -p "$ROOT/.run"

  rm -rf "$ROOT/backend/node_modules" "$ROOT/frontend/node_modules"

  if [ ! -d "$ROOT/node_modules" ]; then
    echo "正在安装依赖（只做一次）..."
    (cd "$ROOT" && npm install --silent) >>"$LOG" 2>&1
  fi

  if [ ! -f "$ROOT/frontend/dist/index.html" ]; then
    echo "正在构建前端页面（只做一次）..."
    (cd "$ROOT" && npm run build) >>"$LOG" 2>&1
  fi

  cd "$ROOT/backend"
  PORT="$PORT" nohup node --experimental-strip-types src/server.ts >>"$LOG" 2>&1 &
  echo $! >"$PIDFILE"

  i=0
  while [ "$i" -lt 40 ]; do
    if curl -fsS -m 1 "http://localhost:$PORT/api/runtime" >/dev/null 2>&1; then
      open_page
      return 0
    fi
    i=$((i + 1))
    sleep 0.5
  done
  echo "启动没有成功，日志在 $LOG" >&2
  exit 1
}

stop_service() {
  pid=$(running_pid || true)
  if [ -z "${pid:-}" ]; then
    rm -f "$PIDFILE"
    return 0
  fi
  kill "$pid" 2>/dev/null || true
  i=0
  while [ "$i" -lt 20 ]; do
    kill -0 "$pid" 2>/dev/null || break
    i=$((i + 1))
    sleep 0.25
  done
  kill -9 "$pid" 2>/dev/null || true
  rm -f "$PIDFILE"
}

case "${1:-start}" in
  start) start_service ;;
  stop) stop_service ;;
  *)
    echo "用法: $0 start|stop" >&2
    exit 1
    ;;
esac
