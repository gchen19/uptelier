#!/bin/bash
# Detects the platform and runs the appropriate install script.
set -e
SCRIPT_DIR=$(cd "$(dirname "$0")" && pwd)

# Preflight: warn (don't block) if the terminal stack is broken — e.g. the
# ttyd/libwebsockets skew that renders terminals blank. Non-fatal because the
# rest of hearthbay (file browser, push) still works without ttyd.
if ! bash "$SCRIPT_DIR/doctor.sh"; then
  echo
  echo "WARNING: doctor.sh reported a problem (see above). Terminals may not work"
  echo "until it is fixed. Continuing with install."
  echo
fi

case "$(uname)" in
  Darwin) bash "$SCRIPT_DIR/install-launchagent.sh" ;;
  Linux)  bash "$SCRIPT_DIR/install-systemd.sh" ;;
  *)      echo "Unsupported platform: $(uname)"; exit 1 ;;
esac
