#!/bin/bash
# Generates and installs a systemd user service for hearthbay.
# Run this after cloning the repo on a Linux system.

set -e

NODE_PATH=$(which node)
SCRIPT_DIR=$(cd "$(dirname "$0")/.." && pwd)
SERVICE_DIR="$HOME/.config/systemd/user"
SERVICE_FILE="$SERVICE_DIR/hearthbay.service"

mkdir -p "$SERVICE_DIR"

cat > "$SERVICE_FILE" <<EOF
[Unit]
Description=Hearthbay — tmux dashboard for AI coding sessions
After=network.target

[Service]
Type=simple
ExecStart=${NODE_PATH} ${SCRIPT_DIR}/server.js
WorkingDirectory=${SCRIPT_DIR}
Restart=on-failure
RestartSec=5
# Stop only the server itself. The terminals live in processes it may have
# started (hearthd, a tmux server); systemd would otherwise kill them with it.
KillMode=process
# One of them killed for want of memory is no reason to stop the server.
OOMPolicy=continue
Environment=PATH=/usr/local/bin:/usr/bin:/bin:/snap/bin

[Install]
WantedBy=default.target
EOF

systemctl --user daemon-reload
systemctl --user enable hearthbay.service

echo "Installed systemd user service to: $SERVICE_FILE"
echo "  Node: $NODE_PATH"
echo "  Script: $SCRIPT_DIR/server.js"
echo ""

# Register the Tier 3 worktree-notify Claude Code hook (idempotent, non-fatal).
bash "$SCRIPT_DIR/scripts/install-claude-hook.sh" || true
echo ""

echo "To start now:  systemctl --user start hearthbay"
echo "To stop:       systemctl --user stop hearthbay"
echo "To view logs:  journalctl --user -u hearthbay -f"
