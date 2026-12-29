# Notifications

## What they say when a turn ends

| Notification | Meaning |
|---|---|
| **Done** | The agent has finished. |
| **Turn ended · a command is still running** | Claude has stopped, but a command it left in the background has not. It may go on by itself when that ends (a CI watch), or never (a dev server). |
| *none* | Claude is still busy, or waits for a workflow it started. You hear from it when that is over, when it asks something in a prompt, or when its turn fails. |

For Claude this comes from its own note of what it is doing (`~/.claude/sessions/<pid>.json`), also for a session you started by hand. Other agents, and Claude versions that write no such note, are read off the screen: "Done" when the working line goes away.

A question Claude writes in its reply while a workflow is still running is not announced until the workflow is over.

## The terminal bell

For the red pulsing bell alerts (and push notifications, if you've enabled them) to fire when a Claude session needs attention, Claude Code must emit a terminal bell character at the right moments. The modern path is two hooks in `~/.claude/settings.json` — one for permission prompts, one for turn completion.

## The /dev/tty gotcha

Claude Code spawns hook subprocesses **without a controlling terminal**, so the obvious `printf '\a' > /dev/tty` from a hook fails with `Device not configured` and the bell never reaches tmux. Workaround: read the inherited `$TMUX_PANE` env var, ask tmux for that pane's pty path, and write the bell character directly there — tmux's master end picks it up as pane output and sets `window_bell_flag`.

## Setup

Save this as `~/.claude/notify-bell.sh` and `chmod +x` it:

```bash
#!/bin/bash
# Emit a terminal bell that tmux can actually see.
# Claude Code hooks inherit env but not a controlling terminal, so
# /dev/tty is unavailable — write to pane_tty instead.

LOG=/tmp/claude-hooks.log
TS=$(date '+%F %T')
EVENT="${1:-bell}"
TMUX_BIN="${TMUX_BIN:-/opt/homebrew/bin/tmux}"   # Linux: /usr/bin/tmux

if [ -n "$TMUX_PANE" ] && [ -x "$TMUX_BIN" ]; then
  pty=$("$TMUX_BIN" display-message -p -t "$TMUX_PANE" '#{pane_tty}' 2>/dev/null)
  if [ -n "$pty" ] && [ -e "$pty" ]; then
    printf '\a' > "$pty" 2>>"$LOG"
    echo "$TS $EVENT pane=$TMUX_PANE pty=$pty" >> "$LOG"
    exit 0
  fi
fi

# Fallback for non-tmux contexts (e.g. VS Code integrated terminal).
printf '\a' > /dev/tty 2>>"$LOG"
echo "$TS $EVENT fallback (TMUX_PANE=${TMUX_PANE:-unset})" >> "$LOG"
```

Then add the hooks to `~/.claude/settings.json`:

```json
{
  "hooks": {
    "Notification": [
      {
        "matcher": "permission_prompt",
        "hooks": [
          { "type": "command", "command": "$HOME/.claude/notify-bell.sh notif" }
        ]
      }
    ],
    "Stop": [
      {
        "hooks": [
          { "type": "command", "command": "$HOME/.claude/notify-bell.sh stop" }
        ]
      }
    ]
  }
}
```

`Notification` fires when Claude asks for permission; `Stop` fires when a Claude response is complete. Both ring the bell — tmux sets `window_bell_flag` — the dashboard red-pulses — and (if push is on) your phone buzzes within ~5 seconds. While Claude waits for a workflow, a `Stop` bell is ignored.

**Already-running Claude sessions don't pick up the new hooks** — `settings.json` is read at process start. Restart any long-lived `claude` you want to be notified about, or just open new sessions going forward.

Verify by tailing the log:
```bash
tail -f /tmp/claude-hooks.log
```

A line like `2026-05-17 22:48 stop pane=%37 pty=/dev/ttys000` means the bell reached tmux. A `fallback (TMUX_PANE=unset)` line means the hook fired but the env wasn't propagated to the subprocess — different problem to dig into.

## How sentinel windows work (Linux only)

On headless Linux servers, tmux doesn't track bell flags without an attached client. Hearthbay automatically creates a hidden sentinel tmux session (grouped with each monitored session) and attaches a background client to it. This ensures `window_bell_flag` is set on all real windows when a bell fires. macOS skips this — the assumption is you already have an interactive client attached somewhere.
