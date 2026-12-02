#!/bin/bash
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
LOG_FILE="${HERMESMOBILE_LOG:-$HOME/.hermes/logs/hermesmobile.log}"
SERVE_LOG="${HERMES_SERVE_LOG:-$HOME/.hermes/logs/mobile-serve.log}"
NODE_BIN="${NODE_BIN:-$(command -v node || echo /opt/homebrew/bin/node)}"
HERMES_BIN="${HERMES_BIN:-$(command -v hermes || echo "$HOME/.local/bin/hermes")}"
TOKEN_FILE="${HERMES_TOKEN_FILE:-$HOME/.hermes/mobile-serve-token}"
PORT="${LISTEN_PORT:-8444}"
HERMES_PORT="${HERMES_PORT:-9119}"
UID_NUM="$(id -u)"

mkdir -p "$(dirname "$LOG_FILE")"

# 1. Ensure Hermes serve backend (:9119) is running
if ! lsof -t -iTCP@127.0.0.1:"$HERMES_PORT" -sTCP:LISTEN >/dev/null 2>&1; then
  if launchctl print "gui/${UID_NUM}/ai.hermes.mobile-serve" >/dev/null 2>&1; then
    launchctl kickstart -k "gui/${UID_NUM}/ai.hermes.mobile-serve"
  else
    HERMES_DASHBOARD_SESSION_TOKEN="file:${TOKEN_FILE}" \
      nohup "$HERMES_BIN" serve --host 127.0.0.1 --port "$HERMES_PORT" --skip-build \
      >> "$SERVE_LOG" 2>&1 </dev/null &
  fi
  curl -fsS --retry 15 --retry-connrefused --retry-delay 1 "http://127.0.0.1:${HERMES_PORT}/api/status" >/dev/null
fi

# 2. Restart Hermes Mobile proxy (:8444)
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
