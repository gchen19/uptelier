#!/bin/bash
# Generates and installs a systemd user service for uptelier.
# Run this after cloning the repo on a Linux system.

set -e

NODE_PATH=$(which node)
SCRIPT_DIR=$(cd "$(dirname "$0")/.." && pwd)
SERVICE_DIR="$HOME/.config/systemd/user"
SERVICE_FILE="$SERVICE_DIR/uptelier.service"
OLD_FILE="$SERVICE_DIR/hearthbay.service" # its name before Uptelier

mkdir -p "$SERVICE_DIR"
RUNNING=

# The two would fight over the port. The old name stays as another one for the
# new unit. (Stopping leaves the terminals running where the unit says so; one
# from before KillMode=process is given that first.)
if [ -f "$OLD_FILE" ] && [ ! -L "$OLD_FILE" ]; then
  mkdir -p "$OLD_FILE.d"
  printf '[Service]\nKillMode=process\n' > "$OLD_FILE.d/keep-terminals.conf"
  systemctl --user daemon-reload
  RUNNING=$(systemctl --user is-active hearthbay.service || true)
  systemctl --user disable --now hearthbay.service || true
  rm -rf "$OLD_FILE" "$OLD_FILE.d"
  ln -s uptelier.service "$OLD_FILE"
  echo "Stopped hearthbay.service: it is called uptelier.service now."
fi

cat > "$SERVICE_FILE" <<EOF
[Unit]
Description=Uptelier — tmux dashboard for AI coding sessions
After=network.target

[Service]
Type=simple
ExecStart=${NODE_PATH} ${SCRIPT_DIR}/server.js
WorkingDirectory=${SCRIPT_DIR}
Restart=on-failure
RestartSec=5
# Stop only the server itself. The terminals live in processes it may have
# started (upteld, a tmux server); systemd would otherwise kill them with it.
KillMode=process
# One of them killed for want of memory is no reason to stop the server.
OOMPolicy=continue
Environment=PATH=/usr/local/bin:/usr/bin:/bin:/snap/bin

[Install]
WantedBy=default.target
EOF

systemctl --user daemon-reload
systemctl --user enable uptelier.service
if [ "$RUNNING" = active ]; then systemctl --user start uptelier.service; fi

echo "Installed systemd user service to: $SERVICE_FILE"
echo "  Node: $NODE_PATH"
echo "  Script: $SCRIPT_DIR/server.js"
echo ""

# Register the Tier 3 worktree-notify Claude Code hook (idempotent, non-fatal).
bash "$SCRIPT_DIR/scripts/install-claude-hook.sh" || true
echo ""

echo "To start now:  systemctl --user start uptelier"
echo "To stop:       systemctl --user stop uptelier"
echo "To view logs:  journalctl --user -u uptelier -f"
