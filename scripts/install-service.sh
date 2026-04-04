#!/bin/bash
# Detects the platform and runs the appropriate install script.
set -e
SCRIPT_DIR=$(cd "$(dirname "$0")" && pwd)

case "$(uname)" in
  Darwin) bash "$SCRIPT_DIR/install-launchagent.sh" ;;
  Linux)  bash "$SCRIPT_DIR/install-systemd.sh" ;;
  *)      echo "Unsupported platform: $(uname)"; exit 1 ;;
esac
