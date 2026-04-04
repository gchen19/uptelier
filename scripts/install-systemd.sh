#!/bin/bash
# Generates and installs a systemd user service for claude-dash.
# Run this after cloning the repo on a Linux system.

set -e

NODE_PATH=$(which node)
SCRIPT_DIR=$(cd "$(dirname "$0")/.." && pwd)
SERVICE_DIR="$HOME/.config/systemd/user"
SERVICE_FILE="$SERVICE_DIR/claude-dash.service"

mkdir -p "$SERVICE_DIR"

cat > "$SERVICE_FILE" <<EOF
[Unit]
Description=Claude Code tmux session dashboard
After=network.target

[Service]
Type=simple
ExecStart=${NODE_PATH} ${SCRIPT_DIR}/server.js
WorkingDirectory=${SCRIPT_DIR}
Restart=on-failure
RestartSec=5
Environment=PATH=/usr/local/bin:/usr/bin:/bin:/snap/bin

[Install]
WantedBy=default.target
EOF

systemctl --user daemon-reload
systemctl --user enable claude-dash.service

echo "Installed systemd user service to: $SERVICE_FILE"
echo "  Node: $NODE_PATH"
echo "  Script: $SCRIPT_DIR/server.js"
echo ""
echo "To start now:  systemctl --user start claude-dash"
echo "To stop:       systemctl --user stop claude-dash"
echo "To view logs:  journalctl --user -u claude-dash -f"
