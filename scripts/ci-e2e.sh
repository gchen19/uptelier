#!/usr/bin/env bash
# Runs the hearthbay e2e smoke test against a throwaway server instance that is
# fully isolated from any live hearthbay/tmux on this machine.
#
# Isolation, belt-and-suspenders:
#   - `unset TMUX TMUX_PANE` so that, even when this script runs from *inside* a
#     live tmux session, the ambient $TMUX socket cannot override our target.
#     (Without this, a bare `tmux` — including the server's own calls and the
#     test's cleanup `kill-server` — would hit the LIVE server. That is the one
#     way this script could destroy real sessions, so it must come first.)
#   - A private TMUX_TMPDIR gives the server's bare `tmux` calls and the test's
#     `tmux` calls a dedicated server; SOCK is that exact socket path, used
#     explicitly (`tmux -S "$SOCK"`) for every tmux command this script issues
#     so they can never resolve anywhere else.
#   - HEARTHBAY_PORT / TTYD_PORT_RANGE_START default to free ephemeral ports
#     the OS hands out (still env-overridable). This is deliberate: the old fixed
#     7782/7790 could collide with a stray hearthbay (e.g. a staging instance),
#     and a collision let the readiness curl silently hit that foreign server and
#     run the WHOLE suite against it. Free ports avoid the collision; readiness is
#     also identity-checked (see below) so a hijack can never pass unnoticed.
#   - UPLOAD_DIR is a temp dir; push is disabled.
#
# Two details keep the e2e's upload assertions (which check the uploaded path
# appears on the pane's last line) from failing on wrapping in the default
# 80-col pane — note tmux's `window-size manual` is NOT an option here, it
# crashes the server on any window op in the bell-watcher's *grouped* session:
#   - WORK lives directly under /tmp with a short name, keeping UPLOAD_DIR short.
#   - the e2e process is launched from $HOME, so the throwaway windows it creates
#     (which inherit the launching process's cwd) get a short "~" prompt instead
#     of the deep runner-checkout path.
#
# A single bootstrap shell window lets the test exercise the session-view /
# ttyd / key-endpoint / upload paths instead of soft-skipping them. Everything
# is torn down on exit.
#
# Usage: bash scripts/ci-e2e.sh
# Exits with the e2e test's status code.
set -uo pipefail

# MUST be first: drop any inherited tmux client context.
unset TMUX TMUX_PANE

REPO_DIR="$(cd "$(dirname "$0")/.." && pwd)"
# Short path on purpose (see header) — keeps the upload path within 80 cols.
WORK="$(mktemp -d /tmp/h.XXXXXX)"

export TMUX_TMPDIR="$WORK/t"
export UPLOAD_DIR="$WORK/u"
# Ask the OS for free ports (bind :0, read the assigned port, release) so a stray
# hearthbay on the old fixed 7782/7790 can never collide with — and silently
# hijack — this run. Still overridable via env for debugging.
free_port() { node -e 'const s=require("net").createServer();s.listen(0,"127.0.0.1",()=>{const p=s.address().port;s.close(()=>console.log(p))})'; }
export HEARTHBAY_PORT="${HEARTHBAY_PORT:-$(free_port)}"
export TTYD_PORT_RANGE_START="${TTYD_PORT_RANGE_START:-$(free_port)}"
export TMUX_SESSIONS="claude-hub"
export PUSH_ENABLED="0"
mkdir -p "$TMUX_TMPDIR" "$UPLOAD_DIR"

# The exact socket the server's bare `tmux` calls resolve to under TMUX_TMPDIR.
# Bare `tmux` auto-creates the tmux-$UID dir; an explicit `-S` path does not, so
# create it ourselves (mode 700, which is what tmux expects of that dir).
SOCK="$TMUX_TMPDIR/tmux-$(id -u)/default"
mkdir -p "$(dirname "$SOCK")"
chmod 700 "$(dirname "$SOCK")"

SERVER_PID=""
cleanup() {
  [ -n "$SERVER_PID" ] && kill "$SERVER_PID" 2>/dev/null
  # Explicit socket: can only ever reach the throwaway server.
  tmux -S "$SOCK" kill-server 2>/dev/null
  rm -rf "$WORK"
}
trap cleanup EXIT

echo "→ isolated test: port $HEARTHBAY_PORT, socket $SOCK"

# Bootstrap one harmless shell window so the list/session-view tests have a card.
tmux -S "$SOCK" new-session -d -c "$HOME" -s claude-hub -n hbshell

# Safety assertion: the isolated server must contain only our bootstrap session,
# proving we are not pointed at the live server (which has many windows).
windows="$(tmux -S "$SOCK" list-windows -a -F '#S:#W' 2>/dev/null)"
if [ "$windows" != "claude-hub:hbshell" ]; then
  echo "✗ isolation check failed — isolated socket shows unexpected windows:" >&2
  echo "$windows" >&2
  exit 1
fi

# Start the throwaway server (inherits TMUX unset + TMUX_TMPDIR set).
node "$REPO_DIR/server.js" &
SERVER_PID=$!

# Wait for *our* server to accept connections (up to ~20s), identity-checked.
# We require /api/windows to report the bootstrap `hbshell` window — only our
# throwaway server (pointed at the private socket above) can see it. If a foreign
# hearthbay holds this port, it won't show hbshell, so a port hijack fails loudly
# here instead of silently running the whole suite against the wrong server.
# Liveness is checked first, so a bind failure surfaces as a clear error not a hang.
ready=""
for _ in $(seq 1 40); do
  if ! kill -0 "$SERVER_PID" 2>/dev/null; then
    echo "✗ server exited before becoming ready (could not bind port $HEARTHBAY_PORT?)" >&2
    exit 1
  fi
  if curl -fs "http://localhost:$HEARTHBAY_PORT/api/windows" 2>/dev/null | grep -q '"hbshell"'; then
    ready=1; break
  fi
  sleep 0.5
done

if [ -z "$ready" ]; then
  echo "✗ server did not become ready, or a foreign server holds port $HEARTHBAY_PORT (no hbshell window seen)" >&2
  exit 1
fi

# Run the smoke test against the throwaway instance, from $HOME so the windows
# it creates get a short prompt (see header).
( cd "$HOME" && URL="http://localhost:$HEARTHBAY_PORT" node "$REPO_DIR/scripts/e2e.js" )
exit $?
