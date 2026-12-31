# Terminals and devices

How terminals run, how several devices share one, and how many a machine takes.

```
┌─────────────────────────────────────────┐
│  Express server (:7682)                 │
│  ├── GET  /                   Dashboard │
│  ├── GET  /api/windows        Terminals │
│  ├── POST /api/terminal/:s/:i ttyd only │
│  ├── POST /api/action/:s/:i/… Key/Scroll│
│  ├── POST /api/key/:s/:i      Chord seq │
│  ├── POST /api/macro/:s/:i    Literal   │
│  ├── POST /api/upload/:s/:i   Image up  │
│  ├── GET  /api/chat/:s/:i     Messages  │
│  ├── GET  /api/files/:s/:i    File list │
│  ├── GET  /api/files/:s/:i/raw File read│
│  ├── GET  /api/git/status/:s/:i Changed │
│  ├── GET  /api/git/diff/:s/:i   Diff    │
│  ├── GET  /api/reload-events  Updates   │
│  ├── WS   /ws/term/:s/:i      Native ────► node-pty ──► tmux attach-session
│  └── /term/:port/*            Proxy ──────► ttyd (:7690+, localhost, fallback)
│                                         │     └── tmux attach-session
└─────────────────────────────────────────┘
```

These are the main routes; `server.js` has the rest.

- **Native backend (default)** — the dashboard opens a WebSocket to `/ws/term/:session/:index`; the server bridges it to a `node-pty` running the engine's attach client (`tmux attach-session`; under `UPTELIER_ENGINE=native` the server connects to the upteld daemon directly), and a first-party xterm.js client renders it in-page. No iframe, no ttyd, no per-session ports
- **ttyd fallback** (`UPTELIER_TERM=ttyd`) — per-session ttyd instances are spawned on demand (ports 7690+) and proxied through the main server in an iframe — single port exposure
- A swipe scrolls whatever the terminal shows. A program that takes the mouse (an agent on the full screen, `vim`) gets it as mouse-wheel steps. A plain shell scrolls back through its history: in the browser on the `native` engine, through tmux copy-mode (`/api/action/:s/:i/line-up`, `line-down`) on the tmux engines
- The keybar routes taps to one of three endpoints: `/api/action/:s/:i/key-*` (single keys, allowlisted), `/api/key/:s/:i` (chord sequences like `S-Tab`, `C-r`, `Escape Escape` — token-allowlisted), or `/api/macro/:s/:i` (literal text of up to 200 characters; most control characters are rejected)
- In the ttyd fallback, the proxy injects `touch-scroll.js` into ttyd's HTML response at runtime — no build step, edits to the script apply on server restart

## What a terminal is called

The list, the header, notifications and the tmux mirror all use the first of these there is:

1. **The name you gave it in Uptelier** (⋯ on its row, then **Name**). Leave it empty to go back to the topic.
2. **What Claude Code calls the session.** The same name as in the Claude desktop app, whether Claude chose it or you did with `/rename` or in the app. A rename shows here within seconds. It is read from the files Claude Code keeps on this computer; Uptelier does not write to them, so a name given in Uptelier stays in Uptelier. Older versions of Claude Code have no such name.
3. **The terminal's title**, for an agent without a name of its own: the pane title in tmux, the window title on Uptelier's `native` engine and on Windows. A title that says only which program runs, or in which folder, is passed over.
4. **The window's name** in the engine, e.g. in tmux.

A plain shell has no topic, so it goes by 1 or 4. **Name and details** (⋯) says where a topic comes from.

## How the list is sorted

Agents are in one section per project: the git repository their folder is in, or the folder itself outside of one. All worktrees of a repository share its section, and the row says which worktree or subfolder it is. Plain shells are in a section of their own at the end.

- **Needs you** puts what waits for you on top, whichever project it is in. **Recent** goes by what you opened last on this device, **A–Z** by name.
- Tap a section's header to collapse it. Each device remembers its own. A collapsed header shows a mark when a terminal in it needs you, and when the open terminal is in it.

## Moving between devices

A terminal lives on the computer, not in the browser, so any number of devices can have it open at once. The one you typed on last sets its size.

- **From the phone to the computer.** Tap the terminal's title, then **Open somewhere else…**. It shows the command to paste into any terminal on the computer, for the engine in use: `tmux attach -t claude-hub:3`, `uptel attach claude-hub:3` (spelled out with `node` and its path when `uptel` is not on the PATH), or `wsl -d <distro> -e tmux attach …`. Ctrl-B d leaves; the terminal keeps running.
- **To another browser.** The same sheet has a link and a QR code that open that very terminal. (A page opened as `localhost` can't be reached from elsewhere; the link then uses `UPTELIER_PUBLIC_URL`, or else the machine's tailnet name.)
- **From the computer to the phone.** Claude Code conversations started in any terminal or editor on the computer are listed under **+ → Continue a Claude conversation…**: the 40 newest of the last 30 days. Picking one runs `claude --resume` in its own folder, in a new Uptelier terminal. If something was written to it in the last two minutes the app warns first, because it may still be open at the computer: two copies would write to one history. Typing `claude --resume` yourself works too: the agent's own list, for the folder you are in, is shown as rows to tap (see [agents.md](agents.md#started-with-arguments)).
- **Start at the computer, in Uptelier.** With the wrappers for [bash](setup.md#bash-helpers), [PowerShell](setup.md#powershell-native-windows) or [Command Prompt](setup.md#command-prompt), typing `claude` opens it in a terminal the phone sees too. Without them: `uptel run claude`. See [The uptel command](#the-uptel-command).

## The uptel command

`uptel` works with the same terminals from a shell on the computer. Run `npm link` in the checkout to have it on your PATH, or use `node bin/uptel`. It reads the checkout's `.env`, so it finds the engine the server uses.

| Command | What it does |
|---|---|
| `uptel ls` | Lists the terminals. `--json` for programs |
| `uptel run claude` | Starts an agent in a terminal the app shows, in the folder you are in, and attaches. What follows the agent's name goes to the agent. `-d` before the name: don't attach. Inside tmux, VS Code's terminal or an Uptelier terminal, or if the agent isn't installed, it does nothing and ends with exit code 97, which tells a wrapper to start the agent right there. Not on the `wsl` engine |
| `uptel new -s claude-hub -a -- <command>` | Opens a terminal and attaches (`-a`). `-n` names it, `-c` picks the folder. Give a session the app lists (`TMUX_SESSIONS`): without `-s` it goes to `main`, which the app does not show unless you add it |
| `uptel attach [target]` | Shows a terminal here; without a target, the latest one |
| `uptel screen <target>`, `uptel log <target>` | Prints its screen, or its output |
| `uptel kill <target>` | Ends it |

A target is `claude-hub:3` or `claude-hub:name`. `claude-hub` alone is the newest terminal of that session for `attach`; for `kill`, `screen` and `log` give the number or the name, because on the tmux engine a session alone means its current window. While attached, Ctrl-B d leaves, Ctrl-B n and p go to the next and previous terminal, and Ctrl-B Ctrl-B sends a Ctrl-B.

These are about upteld, the service behind the `native` engine:

| Command | What it does |
|---|---|
| `uptel stats` | What the terminal service (upteld) is running |
| `uptel start` | Starts it, if it isn't running |
| `uptel shutdown` | Stops it, **and every terminal with it**. `--if-idle`: only when there are none |
| `uptel upgrade` | Restarts it on the checkout's version once all terminals are closed. `--no-wait` gives up if there are any; `--now` ends them |
| `uptel install-task`, `uninstall-task` | Windows: start it at logon |
| `uptel admin …`, `uptel --admin …` | See [Administrator terminals](windows.md#administrator-terminals-windows) |

## Copying at a computer

Drag over text in the terminal, then press Ctrl+C: it copies the text and lets go of the selection, and the next Ctrl+C stops the program as always. Ctrl+Shift+C only ever copies. On a Mac it is Cmd+C, and Ctrl+C always stops the program.

A program that takes the mouse for itself (an agent on the full screen, `vim`, `htop`) gets the drag instead of you. Hold Shift while dragging, or Option on a Mac.

## Keyboard shortcuts

- **Alt+Shift+↑** and **Alt+Shift+↓** go to the terminal above or below in the list, past those in a collapsed section.
- **Alt+Shift+N** starts a new one.
- In the list, the arrow keys move from row to row and Enter opens one.

## Several devices, one tmux session

On the tmux engine each browser gets its own *view* of the session (a grouped session named `zz-uptelier-view-…`, gone when the page closes). Picking a window on one device never switches another, there is no tmux status bar or prefix key in the way, and your own `tmux attach` and `~/.tmux.conf` are untouched.

Two things come from tmux itself and do not happen on the `native` engine:

- When a terminal gets wider (from the phone to the desk) and its prompt was long enough to wrap on the phone, bash redraws the prompt over the last line or lines of output above it. tmux joins the wrapped rows before bash knows of the new width. A short prompt avoids it, and `UPTELIER_ENGINE=native` does not have it.
- With the ttyd terminal type (`UPTELIER_TERM=ttyd`) all devices look at the terminal through one view, so they share its size.

## Reaching the same terminals from tmux (tmux mirror)

With `UPTELIER_ENGINE=tmux` (the default on macOS/Linux) every terminal in the app is a tmux window already: `tmux attach -t claude-hub`.

With `UPTELIER_ENGINE=native` Uptelier runs the terminals itself (upteld) and tmux knows nothing about them. If tmux is installed, the server then keeps a **mirror**: one tmux session per Uptelier session, named `uptel-<session>` (`uptel-<namespace>-<session>` outside the default namespace), with one window per terminal, numbered and named as in the app.

```
tmux attach -t uptel-claude-hub
```

- Each mirror window is a second view of the same terminal (`uptel attach --passive --no-prefix <target>`), not a copy. Closing the mirror, or tmux itself, ends no terminal; the mirror is rebuilt within seconds.
- Looking at a terminal from tmux does not resize it under the phone. Typing there does, and typing on the phone takes the size back.
- Terminals opened, renamed or closed in the app follow in tmux. Windows you add to a mirror session yourself are left alone, but a window created in tmux is a tmux window, not an Uptelier terminal: create terminals in the app, with `uptel run`, or with `uptel new -s <session>`.
- `UPTELIER_TMUX_MIRROR=0` turns it off; `=1` logs why when it cannot run (no tmux, or an upteld older than the checkout: `uptel upgrade`). `UPTELIER_TMUX_BIN` names the tmux binary. Not available on Windows.

Without tmux, `uptel ls` and `uptel attach <target>` do the same job one terminal at a time.

## How many terminals

More than you will have agents for: memory for the agents themselves runs out first. Measured on a 4-core Linux machine with 16 GB, and for Windows on a Windows 11 PC:

| | Memory per idle shell | With a full history | Tried |
|---|---|---|---|
| Linux, `tmux` | about 1 MB | about 4 MB | 200 that print all the time, 300 with a full history, 800 idle: typing stays under a tenth of a second |
| Linux, `native` | about 1.3 MB | about 11 MB | 200 that print all the time, 300 with a full history, 800 idle: typing stays under 20 ms. At 1,600 it broke down |
| Windows, `native` | about 77 MB (PowerShell) | about 100 MB | 100 |

A Claude Code process takes roughly 300 MB on top, so 16 GB holds about 40 of them. `node scripts/stress-terminals.js` measures your own machine: it starts a server of its own and leaves your terminals alone.
