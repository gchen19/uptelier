#!/usr/bin/env bash
# scripts/doctor.sh — preflight that hearthbay's terminal stack actually works,
# not just that the binaries exist. The high-value check is functional: it
# spawns a real ttyd against a throwaway tmux session and confirms it serves a
# page. That catches the ttyd/libwebsockets ABI skew (a `brew upgrade
# libwebsockets` that leaves the ttyd bottle unable to load its evlib_uv
# event-loop plugin) which otherwise shows up only as a blank terminal in the
# PWA. Run manually with `npm run doctor`; install-service.sh runs it too.
#
# Exit 0 = all good, 1 = a check failed.
set -u

fail=0
ok()  { printf 'OK    %s\n' "$*"; }
bad() { printf 'FAIL  %s\n' "$*"; fail=1; }
note() { printf '      %s\n' "$*"; }

echo "hearthbay doctor"
echo "----------------"

# 1. Required binaries on PATH.
for bin in tmux ttyd node curl; do
  if command -v "$bin" >/dev/null 2>&1; then
    ok "$bin -> $(command -v "$bin")"
  else
    bad "$bin not found in PATH"
  fi
done
if [ "$fail" -ne 0 ]; then
  echo
  echo "doctor: missing dependencies — install them and re-run."
  exit 1
fi

ttyd --version 2>&1 | head -1 | sed 's/^/      ttyd: /'

# 2. Functional ttyd check: spawn it against a throwaway tmux session on a free
#    port and confirm an HTTP 200 — the same readiness the server's /api/terminal
#    health check enforces at runtime.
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

if [ -z "$PORT" ]; then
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
    if grep -qiE 'evlib|libwebsockets context creation failed' "$LOG"; then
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
