#!/bin/bash
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
LOG_FILE="${HERMESMOBILE_LOG:-$HOME/.hermes/logs/hermesmobile.log}"
NODE_BIN="${NODE_BIN:-$(command -v node || echo /opt/homebrew/bin/node)}"
PORT="${LISTEN_PORT:-8444}"

mkdir -p "$(dirname "$LOG_FILE")"
PID="$(lsof -t -iTCP:"$PORT" -sTCP:LISTEN 2>/dev/null || true)"
if [ -n "$PID" ]; then
  kill $PID 2>/dev/null || true
  sleep 0.5
fi
cd "$ROOT"
nohup "$NODE_BIN" "$ROOT/server/index.mjs" >> "$LOG_FILE" 2>&1 </dev/null &
sleep 1
curl -fsS "http://127.0.0.1:${PORT}/healthz"
echo ""
