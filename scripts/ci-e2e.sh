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
# Three details keep the e2e's upload assertions (which check the uploaded path
# appears on the pane's last line) from failing on wrapping in the default
# 80-col pane — note tmux's `window-size manual` is NOT an option here, it
# crashes the server on any window op in the bell-watcher's *grouped* session:
#   - every window runs scripts/lib/fixture-shell.sh, whose PS1 is two
#     characters. This is what actually bounds the line. Inferring a short prompt
#     from a short cwd held on Linux but not on macOS, where /etc/bashrc's
#     default PS1 renders the hostname and spends 41 columns before the path is
#     printed at all (#125).
#   - WORK lives directly under /tmp with a short name, keeping UPLOAD_DIR short.
#   - the e2e process is launched from $HOME, so the throwaway windows it creates
#     (which inherit the launching process's cwd) start somewhere short.
#
# A single bootstrap shell window lets the test exercise the session-view /
# terminal / key-endpoint / upload paths instead of soft-skipping them. The
# suite is run once per terminal backend (native + ttyd; see BACKENDS below),
# restarting the server between them. Everything is torn down on exit.
#
# Usage: bash scripts/ci-e2e.sh           # both backends (ttyd auto-skipped if absent)
#        BACKENDS="native" bash scripts/ci-e2e.sh
# Exits with the e2e test's status code.
set -uo pipefail

# MUST be first: drop any inherited tmux client context.
unset TMUX TMUX_PANE

REPO_DIR="$(cd "$(dirname "$0")/.." && pwd)"
# Short path on purpose (see header) — keeps the upload path within 80 cols.
WORK="$(mktemp -d /tmp/h.XXXXXX)"

export TMUX_TMPDIR="$WORK/t"
export UPLOAD_DIR="$WORK/u"
# Window records, names and the launch-settings file stay in the sandbox too:
# the default folder is the one a live server on this machine reads.
export HEARTHBAY_AGENT_SESSIONS_DIR="$WORK/s"
# No tmux sessions on the machine running the suite (tmux mirror).
export HEARTHBAY_TMUX_MIRROR=0
# Ask the OS for free ports (bind :0, read the assigned port, release) so a stray
# hearthbay on the old fixed 7782/7790 can never collide with — and silently
# hijack — this run. Still overridable via env for debugging.
free_port() { node -e 'const s=require("net").createServer();s.listen(0,"127.0.0.1",()=>{const p=s.address().port;s.close(()=>console.log(p))})'; }
export TMUX_SESSIONS="claude-hub"
export PUSH_ENABLED="0"
export HEARTHBAY_USAGE="0"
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

echo "→ isolated test: socket $SOCK"

# Bootstrap one harmless shell window so the list/session-view tests have a card.
# The fixture shell, not the developer's login shell — see its header (#125).
tmux -S "$SOCK" new-session -d -c "$HOME" -s claude-hub -n hbshell "$REPO_DIR/scripts/lib/fixture-shell.sh"

# Safety assertion: the isolated server must contain only our bootstrap session,
# proving we are not pointed at the live server (which has many windows).
windows="$(tmux -S "$SOCK" list-windows -a -F '#S:#W' 2>/dev/null)"
if [ "$windows" != "claude-hub:hbshell" ]; then
  echo "✗ isolation check failed — isolated socket shows unexpected windows:" >&2
  echo "$windows" >&2
  exit 1
fi

# Backends to exercise. `native` is the first-party xterm.js + PTY-socket path
# (becoming the default); `ttyd` is the legacy proxied-iframe path. Both share
# this one isolated tmux/server harness — we just restart the server per backend
# on a fresh port. ttyd is skipped when its binary isn't installed. Override the
# set with e.g. BACKENDS="native".
BACKENDS="${BACKENDS:-native ttyd}"

# Start the throwaway server for one backend on a fresh free port, wait until it
# is ready (identity-checked: only our private-socket server reports `hbshell`,
# so a foreign hearthbay on the port can't silently hijack the run), then run the
# e2e smoke from $HOME (short prompt — see header). Returns the test's status.
run_suite() {
  local backend="$1"
  if [ "$backend" = "ttyd" ] && ! command -v ttyd >/dev/null 2>&1; then
    echo "→ skipping ttyd backend (ttyd binary not found)"
    return 0
  fi

  local port; port="$(free_port)"
  export HEARTHBAY_PORT="$port"
  export HEARTHBAY_TERM="$backend"
  if [ "$backend" = "ttyd" ]; then
    export TTYD_PORT_RANGE_START="$(free_port)"
  else
    unset TTYD_PORT_RANGE_START
  fi
  echo "→ backend: $backend  (port $port)"

  # Inherits TMUX unset + TMUX_TMPDIR set.
  node "$REPO_DIR/server.js" &
  SERVER_PID=$!

  # 127.0.0.1, not localhost: that is tried as ::1 first, where the port was not
  # checked to be free and some other program may listen.
  local url="http://127.0.0.1:$port" ready="" seen="$WORK/seen" rc
  for _ in $(seq 1 40); do
    if ! kill -0 "$SERVER_PID" 2>/dev/null; then
      echo "✗ server exited before becoming ready (could not bind port $port?)" >&2
      return 1
    fi
    curl -sS -m 10 -w '\nHTTP %{http_code} from %{remote_ip}\n' "$url/api/windows" >"$seen" 2>&1; rc=$?
    if grep -q '"hbshell"' "$seen"; then
      ready=1; break
    fi
    sleep 0.5
  done
  if [ -z "$ready" ]; then
    echo "✗ server did not become ready, or a foreign server holds port $port (no hbshell window seen)" >&2
    echo "  the last answer (curl $rc): $(head -c 600 "$seen")" >&2
    echo "  the windows tmux has: $(tmux -S "$SOCK" list-windows -a -F '#S:#W' 2>&1 | head -5 | tr '\n' ' ')" >&2
    kill "$SERVER_PID" 2>/dev/null; wait "$SERVER_PID" 2>/dev/null; SERVER_PID=""
    return 1
  fi

  ( cd "$HOME" && URL="$url" node "$REPO_DIR/scripts/e2e.js" )
  rc=$?

  kill "$SERVER_PID" 2>/dev/null
  wait "$SERVER_PID" 2>/dev/null
  SERVER_PID=""
  return $rc
}

overall=0
for backend in $BACKENDS; do
  run_suite "$backend" || overall=1
done
exit $overall
