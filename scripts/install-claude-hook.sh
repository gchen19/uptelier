#!/bin/bash
# Registers the Tier 3 worktree-notify Claude Code hook in the user-level
# ~/.claude/settings.json, so the file browser can label a worktree "this agent"
# the instant an agent enters/exits it (see file-browser.md -> "Tier 3 hook").
#
# Idempotent and non-destructive: it MERGES into any existing settings (backing
# them up first), never clobbers unrelated keys, and never duplicates the hook —
# re-running just refreshes the command path. No jq required; the JSON merge is a
# small Node step, matching the project's node-only, minimal-deps posture.
#
# Safe to run standalone (`npm run install-claude-hook`); install-launchagent.sh
# and install-systemd.sh also call it as part of `npm run setup`.

set -e

REPO_ROOT=$(cd "$(dirname "$0")/.." && pwd)
HOOK_JS="$REPO_ROOT/scripts/hooks/worktree-notify.js"
MERGE_JS="$REPO_ROOT/scripts/lib/merge-claude-hook.js"
SETTINGS_DIR="$HOME/.claude"
SETTINGS="$SETTINGS_DIR/settings.json"
NODE_BIN=$(command -v node || true)

if [ -z "$NODE_BIN" ]; then
  echo "worktree-notify hook: node not found on PATH; skipping registration."
  exit 0
fi
if [ ! -f "$HOOK_JS" ]; then
  echo "worktree-notify hook: $HOOK_JS not found; skipping registration."
  exit 0
fi

# Absolute node + absolute hook path, mirroring the install scripts — robust
# regardless of the PATH a hook runs under.
HOOK_CMD="$NODE_BIN $HOOK_JS"

mkdir -p "$SETTINGS_DIR"
# Back settings up once, before touching them, so a bad merge is recoverable.
if [ -f "$SETTINGS" ]; then
  cp "$SETTINGS" "$SETTINGS.bak"
fi

set +e
status=$("$NODE_BIN" "$MERGE_JS" "$SETTINGS" "$HOOK_CMD")
rc=$?
set -e

if [ "$rc" -ne 0 ]; then
  echo "worktree-notify hook: could not update $SETTINGS (see message above); skipping."
  exit 0
fi

case "$status" in
  created) echo "worktree-notify hook: registered in new $SETTINGS" ;;
  added)   echo "worktree-notify hook: added to $SETTINGS (backup: $SETTINGS.bak)" ;;
  updated) echo "worktree-notify hook: refreshed existing entry in $SETTINGS (backup: $SETTINGS.bak)" ;;
  *)       echo "worktree-notify hook: registered in $SETTINGS" ;;
esac
echo "  Command: $HOOK_CMD"
echo "  Fires on: PostToolUse matcher EnterWorktree|ExitWorktree"
