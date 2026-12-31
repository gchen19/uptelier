#!/usr/bin/env bash
# Theme-matrix visual regression against a throwaway, isolated native server.
# Same isolation guarantees as scripts/ci-e2e.sh (read its header): TMUX dropped,
# private tmux socket + free port, identity-checked readiness, short /tmp paths.
# The server runs UPTELIER_TERM=native — the chrome we shoot is backend-agnostic,
# but native is what the fleet runs.
#
# Usage:
#   bash scripts/ci-visual.sh            # compare current chrome vs baselines
#   bash scripts/ci-visual.sh --update   # (re)generate baselines, then review+commit
#
# Exits with the visual test's status code.
set -uo pipefail

# MUST be first: drop any inherited tmux client context.
unset TMUX TMUX_PANE

REPO_DIR="$(cd "$(dirname "$0")/.." && pwd)"
WORK="$(mktemp -d /tmp/h.XXXXXX)"

export TMUX_TMPDIR="$WORK/t"
export TMUX_SESSIONS="claude-hub"
export PUSH_ENABLED="0"
export UPTELIER_USAGE="0"
export UPTELIER_TERM="native"
# The icon's color and other choices are kept in a folder. By default that is the
# one of the live server on this machine, and the pictures would change with it.
export UPTELIER_AGENT_SESSIONS_DIR="$WORK/s"
# The list says which folder a terminal is in: not the name of somebody's home.
mkdir -p "$TMUX_TMPDIR" "$WORK/project"

free_port() { node -e 'const s=require("net").createServer();s.listen(0,"127.0.0.1",()=>{const p=s.address().port;s.close(()=>console.log(p))})'; }
export UPTELIER_PORT="${UPTELIER_PORT:-$(free_port)}"

SOCK="$TMUX_TMPDIR/tmux-$(id -u)/default"
mkdir -p "$(dirname "$SOCK")"
chmod 700 "$(dirname "$SOCK")"

SERVER_PID=""
cleanup() {
  [ -n "$SERVER_PID" ] && kill "$SERVER_PID" 2>/dev/null
  tmux -S "$SOCK" kill-server 2>/dev/null
  rm -rf "$WORK"
}
trap cleanup EXIT

echo "→ isolated visual test: port $UPTELIER_PORT, socket $SOCK"

# One bootstrap window so list-view has a stable, deterministic card to shoot.
tmux -S "$SOCK" new-session -d -c "$WORK/project" -s claude-hub -n hbshell

windows="$(tmux -S "$SOCK" list-windows -a -F '#S:#W' 2>/dev/null)"
if [ "$windows" != "claude-hub:hbshell" ]; then
  echo "✗ isolation check failed — unexpected windows:" >&2
  echo "$windows" >&2
  exit 1
fi

node "$REPO_DIR/server.js" &
SERVER_PID=$!

ready=""
for _ in $(seq 1 40); do
  if ! kill -0 "$SERVER_PID" 2>/dev/null; then
    echo "✗ server exited before becoming ready (could not bind port $UPTELIER_PORT?)" >&2
    exit 1
  fi
  if curl -fs "http://localhost:$UPTELIER_PORT/api/windows" 2>/dev/null | grep -q '"hbshell"'; then
    ready=1; break
  fi
  sleep 0.5
done

if [ -z "$ready" ]; then
  echo "✗ server did not become ready, or a foreign server holds port $UPTELIER_PORT" >&2
  exit 1
fi

URL="http://localhost:$UPTELIER_PORT" node "$REPO_DIR/scripts/visual.js" "$@"
exit $?
