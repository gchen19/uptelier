#!/usr/bin/env bash
# scripts/doctor.sh — preflight that hearthbay's terminal stack actually works,
# not just that the binaries exist. Native (first-party xterm.js + node-pty +
# WebSocket) is the default backend, so the required checks target it: node-pty
# must load and the vendored xterm assets must be present.
#
# ttyd is now the legacy fallback (HEARTHBAY_TERM=ttyd) — it's optional. When
# ttyd IS installed we still run the high-value functional probe: spawn a real
# ttyd against a throwaway tmux session and confirm it serves a page. That
# catches the ttyd/libwebsockets ABI skew (a `brew upgrade libwebsockets` that
# leaves the ttyd bottle unable to load its evlib_uv event-loop plugin) which
# otherwise shows up only as a blank terminal in the ttyd fallback. When ttyd is
# absent the probe is skipped, not failed. Run manually with `npm run doctor`;
# install-service.sh runs it too.
#
# Exit 0 = all good, 1 = a check failed.
set -u

fail=0
ok()   { printf 'OK    %s\n' "$*"; }
warn() { printf 'WARN  %s\n' "$*"; }
bad()  { printf 'FAIL  %s\n' "$*"; fail=1; }
note() { printf '      %s\n' "$*"; }

# Resolve the repo root so asset checks work regardless of cwd.
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

echo "hearthbay doctor"
echo "----------------"

# 1. Required binaries on PATH (ttyd is optional — checked separately below).
for bin in tmux node curl; do
  if command -v "$bin" >/dev/null 2>&1; then
    ok "$bin -> $(command -v "$bin")"
  else
    bad "$bin not found in PATH"
  fi
done
# 1b. WSL2 guard: WSL appends the Windows PATH, so a Windows node/npm/tmux under
#     /mnt/c can shadow (or stand in for) the Linux-native binary. Run against
#     Linux paths it misbehaves — npm builds node-pty's native addon wrong, tmux
#     can't drive real ptys. Require the in-distro package instead.
if grep -qiE 'microsoft|wsl' /proc/version 2>/dev/null; then
  for bin in tmux node npm; do
    p="$(command -v "$bin" 2>/dev/null)" || continue
    case "$p" in
      /mnt/*)
        bad "$bin resolves to a Windows binary inside WSL ($p)"
        note "Install the Linux-native $bin in the distro (see the README"
        note "'Windows (WSL2)' section); a /mnt/c binary breaks the native build."
        ;;
    esac
  done
fi

if [ "$fail" -ne 0 ]; then
  echo
  echo "doctor: missing dependencies — install them and re-run."
  exit 1
fi

# 2. Native backend dependencies (the default). node-pty must load and the
#    vendored xterm client assets must exist.
if node -e "require('node-pty')" >/dev/null 2>&1; then
  ok "node-pty loads (native backend dependency)"
else
  bad "node-pty failed to load — the native backend can't run"
  note "Fix:   npm ci   (rebuilds node-pty's native addon; needs make/g++/python)"
fi

XTERM_JS="$ROOT/public/vendor/xterm/xterm.js"
if [ -f "$XTERM_JS" ]; then
  ok "vendored xterm assets present ($XTERM_JS)"
else
  bad "vendored xterm assets missing ($XTERM_JS)"
  note "The native backend serves xterm.js from public/vendor/xterm/."
fi

# 3. ttyd is the legacy fallback (HEARTHBAY_TERM=ttyd) — optional.
if command -v ttyd >/dev/null 2>&1; then
  ok "ttyd -> $(command -v ttyd)  (fallback backend)"
  ttyd --version 2>&1 | head -1 | sed 's/^/      ttyd: /'
  TTYD_PRESENT=1
else
  warn "ttyd not found in PATH — only needed for the HEARTHBAY_TERM=ttyd fallback"
  TTYD_PRESENT=0
fi

# 4. Functional ttyd probe (fallback-only): spawn it against a throwaway tmux
#    session on a free port and confirm an HTTP 200. Skipped when ttyd is absent
#    — its absence is a warning, not a failure, since native is the default.
SESS="hb-doctor-$$"
LOG="$(mktemp -t hb-doctor.XXXXXX)"
PORT="$(node -e 'const s=require("net").createServer();s.listen(0,"127.0.0.1",()=>{console.log(s.address().port);s.close();});' 2>/dev/null)"
TPID=""

cleanup() {
  [ -n "$TPID" ] && kill "$TPID" 2>/dev/null
  tmux kill-session -t "$SESS" 2>/dev/null
  rm -f "$LOG"
}
trap cleanup EXIT

if [ "$TTYD_PRESENT" -eq 0 ]; then
  note "skipping the functional ttyd probe (ttyd not installed)"
elif [ -z "$PORT" ]; then
  bad "could not allocate a free port for the ttyd check"
else
  tmux new-session -d -s "$SESS" -n doctor 2>/dev/null
  ttyd -W -i 127.0.0.1 -p "$PORT" -b "/term/$PORT" tmux attach-session -t "$SESS:0" >"$LOG" 2>&1 &
  TPID=$!

  served=0
  for _ in $(seq 1 30); do
    kill -0 "$TPID" 2>/dev/null || break   # ttyd died — stop polling
    code="$(curl -s -o /dev/null -w '%{http_code}' "http://127.0.0.1:$PORT/term/$PORT/" 2>/dev/null)"
    [ "$code" = "200" ] && { served=1; break; }
    sleep 0.2
  done

  if [ "$served" -eq 1 ]; then
    ok "ttyd served a terminal page (HTTP 200 on port $PORT)"
  else
    bad "ttyd did not serve a terminal page"
    note "ttyd output:"
    sed 's/^/        /' "$LOG"
    if grep -qiE 'failed to load evlib|libwebsockets context creation failed' "$LOG"; then
      note ""
      note "Cause: ttyd/libwebsockets version skew — ttyd cannot load its"
      note "event-loop plugin against the installed libwebsockets."
      case "$(uname)" in
        Darwin) note "Fix:   brew upgrade ttyd   (or: brew reinstall --build-from-source ttyd)" ;;
        Linux)  note "Fix:   reinstall ttyd so it matches the installed libwebsockets" ;;
        *)      note "Fix:   reinstall ttyd so it matches the installed libwebsockets" ;;
      esac
    fi
  fi
fi

echo
if [ "$fail" -ne 0 ]; then
  echo "doctor: FAILED"
  exit 1
fi
echo "doctor: all checks passed"
exit 0
