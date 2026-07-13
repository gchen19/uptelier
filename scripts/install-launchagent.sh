#!/bin/bash
# Generates and installs the hearthbay LaunchAgent plist.
# Run this after cloning the repo to set up auto-start on login.

set -e

NODE_PATH=$(which node)
SCRIPT_DIR=$(cd "$(dirname "$0")/.." && pwd)
PLIST_DEST="$HOME/Library/LaunchAgents/com.hearthbay.plist"

cat > "$PLIST_DEST" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
    <key>Label</key>
    <string>com.hearthbay</string>
    <key>ProgramArguments</key>
    <array>
        <string>${NODE_PATH}</string>
        <string>${SCRIPT_DIR}/server.js</string>
    </array>
    <key>RunAtLoad</key>
    <true/>
    <key>KeepAlive</key>
    <true/>
    <key>WorkingDirectory</key>
    <string>${SCRIPT_DIR}</string>
    <key>EnvironmentVariables</key>
    <dict>
        <key>PATH</key>
        <string>/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin</string>
    </dict>
    <key>StandardOutPath</key>
    <string>/tmp/hearthbay.log</string>
    <key>StandardErrorPath</key>
    <string>/tmp/hearthbay.err</string>
</dict>
</plist>
EOF

echo "Installed LaunchAgent to: $PLIST_DEST"
echo "  Node: $NODE_PATH"
echo "  Script: $SCRIPT_DIR/server.js"
echo ""

# Register the Tier 3 worktree-notify Claude Code hook (idempotent, non-fatal).
bash "$SCRIPT_DIR/scripts/install-claude-hook.sh" || true
echo ""

echo "To start now:  launchctl load $PLIST_DEST"
echo "To stop:       launchctl unload $PLIST_DEST"
