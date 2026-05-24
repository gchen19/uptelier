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
#   - HEARTHBAY_PORT / TTYD_PORT_RANGE_START dodge the live 7682 / 7690 ports.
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
export HEARTHBAY_PORT="${HEARTHBAY_PORT:-7782}"
export TTYD_PORT_RANGE_START="${TTYD_PORT_RANGE_START:-7790}"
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

# Wait for the server to accept connections (up to ~20s).
ready=""
for _ in $(seq 1 40); do
  if curl -fs "http://localhost:$HEARTHBAY_PORT/" >/dev/null 2>&1; then
    ready=1; break
  fi
  if ! kill -0 "$SERVER_PID" 2>/dev/null; then
    echo "✗ server exited before becoming ready" >&2
    exit 1
  fi
  sleep 0.5
done

if [ -z "$ready" ]; then
  echo "✗ server did not become ready in time" >&2
  exit 1
fi

# Run the smoke test against the throwaway instance, from $HOME so the windows
# it creates get a short prompt (see header).
( cd "$HOME" && URL="http://localhost:$HEARTHBAY_PORT" node "$REPO_DIR/scripts/e2e.js" )
exit $?
