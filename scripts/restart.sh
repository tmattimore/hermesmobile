#!/bin/bash
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
LOG_FILE="${HERMESMOBILE_LOG:-$HOME/.hermes/logs/hermesmobile.log}"
NODE_BIN="${NODE_BIN:-$(command -v node || echo /opt/homebrew/bin/node)}"
PORT="${LISTEN_PORT:-8444}"
UID_NUM="$(id -u)"

mkdir -p "$(dirname "$LOG_FILE")"

# Prefer launchd if ai.hermes.mobile-pwa is loaded; otherwise fall back to nohup
if launchctl print "gui/${UID_NUM}/ai.hermes.mobile-pwa" >/dev/null 2>&1; then
  launchctl kickstart -k "gui/${UID_NUM}/ai.hermes.mobile-pwa"
else
  PID="$(lsof -t -iTCP@127.0.0.1:"$PORT" -sTCP:LISTEN 2>/dev/null || true)"
  if [ -n "$PID" ]; then
    kill $PID 2>/dev/null || true
    sleep 0.5
  fi
  cd "$ROOT"
  nohup "$NODE_BIN" "$ROOT/server/index.mjs" >> "$LOG_FILE" 2>&1 </dev/null &
fi

curl -fsS --retry 10 --retry-connrefused --retry-delay 1 "http://127.0.0.1:${PORT}/healthz"
echo ""
