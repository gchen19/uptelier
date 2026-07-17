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
  Linux)
    # Detect WSL2. Inside WSL `uname` is Linux, so the systemd user service works
    # and is installed below — but it only runs while a WSL session is alive. For
    # true "up at Windows logon" behaviour, the host needs the PowerShell installer
    # (a logon Scheduled Task that launches WSL). Point the user at it, then proceed.
    if grep -qiE 'microsoft|wsl' /proc/version 2>/dev/null; then
      echo "Detected WSL2."
      echo "This installs a systemd *user* service (runs while WSL is up)."
      echo "For auto-start at Windows logon, also run from Windows PowerShell:"
      echo "  powershell -ExecutionPolicy Bypass -File scripts\\install-service.ps1"
      echo
    fi
    bash "$SCRIPT_DIR/install-systemd.sh"
    ;;
  *)      echo "Unsupported platform: $(uname)"; exit 1 ;;
esac
