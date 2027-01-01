# Notifications

Your phone or computer tells you when an agent asks something, has finished, or stopped on an error, also with the app closed. Tapping the notification opens that terminal. Claude needs no hooks for this.

## Turning them on

1. On the server, put `PUSH_ENABLED=1` in `.env` and restart Uptelier. It is off by default, and needs Node.js 20.19, 22.12 or newer on the server.
2. Open Uptelier over https, for example through `tailscale serve`. On an iPhone or iPad, [add it to the Home Screen](setup.md#install-on-iphone-as-a-pwa-optional) and open it from there.
3. On each device: **Settings → Notifications → Turn on**. The installed app also offers it in a banner. **Send a test** goes to every device that has them on, muted or not.

`VAPID_SUBJECT` is the contact address given to the push services. The default works; Apple refuses a made-up local one such as `me@localhost`.

### If turning them on fails

- **`Registration failed - push service error` in Brave.** Brave blocks Google's push service by default. Open `brave://settings/privacy`, turn on **Use Google services for push messaging**, and quit and relaunch Brave completely. On macOS, also make sure Brave is allowed in **System Settings → Notifications**.

## When you get one

Uptelier looks at every terminal about every two seconds. It sends nothing for a terminal that somebody has open in Uptelier's page, nor for what was already waiting when the server started. One you have open only in a desktop terminal (`uptel attach`, tmux) still counts as not looked at. The title is [the terminal's name](terminals.md#what-a-terminal-is-called).

| Tier | What happened | How it is sent |
|---|---|---|
| **Needs you** | An agent asks for permission (to run a command, to download something), offers a choice, ends its reply with a question, fails, or rings its bell. A shell you asked to be told about goes quiet. | At once, always with a sound, and kept for an hour for a phone that is out of reach. A permission or a choice still unanswered after 10 minutes is repeated, once (not when Uptelier was restarted in between). |
| **Finished** | An agent is done. | Held for 2 minutes. If you open the terminal or the agent goes on by itself, you hear nothing. Several that finish together are one notification. |
| **Everything else** | A turn has ended and a command it left in the background still runs. A shell rings its bell. | Held like the others. |

| Notification | Meaning |
|---|---|
| **Needs permission** | The agent wants to use a tool. It says which, and for what, where that is known. |
| **Needs a choice** | The agent asks a question. The answers are listed too, if there are no more than four. |
| **Stopped** | The turn ended in an error. |
| **Rang the bell** | A program in a plain shell rang [the terminal bell](#the-terminal-bell). |
| **Wants your attention** | An agent rang it, and Uptelier could not tell why. |

What they say at the end of a turn is [below](#what-they-say-when-a-turn-ends).

**A plain shell** can tell you as well: open **Name and details** (⋯ on its row) and tap **Tell me when it goes quiet**. You get one notification when its output stops, unless you are looking at it, and then it is off again. A restart of the server forgets it.

## The number on the icon

The installed app's icon shows how many terminals need you now: a permission, a choice, a question at the end of a reply, a failed turn, an agent's bell. A plain "Done" is not in it, and neither is a muted terminal on a device where muted means silent.

It goes down when the request is dealt with, wherever that was: in the app, in a browser on another computer, or in tmux. Looking at a permission without answering it changes nothing.

- **The app is open:** within a few seconds. The answered requests also leave the notification center.
- **The app is closed:** about 10 seconds after the answer, the server sends that device a silent notification that corrects the number, takes the answered request away and closes itself. Browsers don't allow a message that shows nothing, so it can be seen for a moment. It is only sent to a device whose number is too high.

| Device | What it shows |
|---|---|
| iPhone, iPad | The number, in the app on the Home Screen, with notifications on. **Badges** has to be on for it in the system's settings. |
| Windows, macOS | The number, in the installed app (Chrome, Edge, or Safari's *Add to Dock*), with notifications on |
| Android | A dot while there is an unread notification; Android has no number |

## What each device gets

Under **Settings → Notifications**, for each device on its own:

- **Needs me**: the first tier only.
- **+ Finished**: the first two. This is what a device starts with.
- **Everything**: all three.

**To mute**, on a touch screen, swipe a row to the right and tap the bell for that terminal, or hold it for the whole session. You no longer hear that it has finished, but still when it needs you. Switch off **Muted terminals still tell me when they need me** to hear nothing at all from them. This is per device, and only there on a device that has notifications on. With a mouse there is no way to mute single terminals.

The banner inside the app goes by the same choices. Nothing here can get past a phone's own Focus or Do Not Disturb.

## What they say when a turn ends

| Notification | Meaning |
|---|---|
| **Asks you** | The reply ends with a question. This is a guess from the text of its last two paragraphs. |
| **Done** | The agent has finished. |
| **Turn ended · a command is still running** | Claude has stopped, but a command it left in the background has not. It may go on by itself when that ends (a CI watch), or never (a dev server). If it ends and Claude does not go on, that is "Done". |
| *none* | Claude is still busy, or waits for a workflow it started. You hear from it when that is over, when it asks something in a prompt, or when its turn fails. |

For Claude this comes from its own note of what it is doing (`~/.claude/sessions/<pid>.json`), also for a session you started by hand. Other agents, and Claude versions that write no such note, are read off the screen: "Done" when the working line goes away. Only Claude's replies are looked at for a question.

A question Claude writes in its reply while a workflow is still running is not announced until the workflow is over.

## Seeing what was sent

The server's log has a line for each: `Notify: claude-hub:3 permission; to 2 device(s)`, and `dropped (went on)` or `dropped (opened)` for what was held and never sent. On Linux: `journalctl --user -u uptelier | grep Notify:`.

`npm run e2e:notify` runs a set of examples against a server, a stand-in for Claude and a push service of its own, and prints what each of three devices would get. `UPTELIER_NOTIFY_HOLD_MS` and `UPTELIER_NOTIFY_REMIND_MS` change the 2 and the 10 minutes, `UPTELIER_NOTIFY_SETTLE_MS` the 10 seconds. `settled` in the log is the message that corrects the number on the icon.

## The terminal bell

A program that rings the terminal bell gets a mark in the list, "Rang the bell" for a shell and "Wants your attention" for an agent, and a notification if they are on. That is useful at the end of a long command: `make; printf '\a'`. For an agent the bell only counts while Uptelier sees nothing better to say, so one that rings when it finishes does not notify you twice.

Claude Code does not need to ring it: Uptelier sees its prompts and the end of its turns by itself. The rest of this page is for those who want the bell from Claude anyway, for instance in their own tmux. It takes two hooks in `~/.claude/settings.json`, one for permission prompts and one for turn completion. The script finds the terminal through tmux, so it is for the tmux engine.

## The /dev/tty gotcha

Claude Code spawns hook subprocesses **without a controlling terminal**, so the obvious `printf '\a' > /dev/tty` from a hook fails with `Device not configured` and the bell never reaches tmux. Workaround: read the inherited `$TMUX_PANE` env var, ask tmux for that pane's pty path, and write the bell character directly there — tmux's master end picks it up as pane output, where Uptelier and tmux both see it.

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

`Notification` fires when Claude asks for permission; `Stop` fires when a Claude response is complete. Both ring the bell. One that comes with something Uptelier sees for itself (a prompt, a finished turn) adds no notification of its own; any other is sent as "Wants your attention". While Claude waits for a workflow, a `Stop` bell is ignored.

**Already-running Claude sessions don't pick up the new hooks** — `settings.json` is read at process start. Restart any long-lived `claude` you want to be notified about, or just open new sessions going forward.

Verify by tailing the log:
```bash
tail -f /tmp/claude-hooks.log
```

A line like `2026-05-17 22:48 stop pane=%37 pty=/dev/ttys000` means the bell reached tmux. A `fallback (TMUX_PANE=unset)` line means the hook fired but the env wasn't propagated to the subprocess — different problem to dig into.

## How the bell is noticed

- **tmux on macOS and Linux:** Uptelier reads what each terminal prints with `pipe-pane` and looks for a bell in it. The one that ends a title sequence doesn't count. This attaches no client and adds no session or window.
- **`native` engine:** upteld notices the bell itself, also while nobody is attached.
- **A server on Windows with the `tmux` or `wsl` engine:** it reads tmux's `window_bell_flag`. tmux sets that only for a window that is not the current one, so a session nobody is attached to is parked on a hidden window named `_bell-park`.
