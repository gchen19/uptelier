# Hearthbay

*A bay for tending many hearths.*

[![CI/CD](https://github.com/gchen19/hearthbay/actions/workflows/ci-cd.yml/badge.svg?branch=main)](https://github.com/gchen19/hearthbay/actions/workflows/ci-cd.yml)

Hearthbay is a self-hosted dashboard for observing and reaching into multiple concurrent AI coding sessions, on macOS, Linux and Windows. One operator, many active fires — [Claude Code](https://docs.anthropic.com/en/docs/claude-code), [Gemini CLI](https://github.com/google-gemini/gemini-cli), [GitHub Copilot CLI](https://github.com/github/gh-copilot), and others working in parallel, all visible from one place, accessible from anywhere over your network (via [Tailscale](https://tailscale.com/)).

## The name

In a smithy, a hearth is a single fire-containing work area — focused, hot, productive. A master smith working a busy shop doesn't stand at one hearth; they walk a *bay*, the operational space from which several hearths can be tended at once. Each session you start is a hearth. Hearthbay is where you stand to watch them.

The name also signals what Hearthbay is not: it's not an AI assistant, not affiliated with any model provider, not trying to be the fire itself. It's the operator's position — observation and intervention, nothing more.

## Features

- **Session list** — shows all `claude-hub`, `gemini-hub`, and `copilot-hub` tmux windows, auto-refreshes every 3s
- **Bell alerts** — windows with pending bells are highlighted red (pulsing)
- **Terminal access** — tap a session to open a full terminal: a first-party [xterm.js](https://xtermjs.org/) client streamed over a node-pty WebSocket bridge (no iframe, no ttyd in the loop). A legacy [ttyd](https://github.com/nicedining/ttyd) fallback is available via `HEARTHBAY_TERM=ttyd`
- **New terminals** — tap +, name it, pick the folder and the shell (PowerShell, PowerShell 7, cmd, Git Bash, a WSL distro; zsh, bash, fish…) and start an agent or a plain shell. It opens right away. In a window under 80 columns, PowerShell lists folders and processes in a narrow layout: its own leaves the names out
- **Administrator terminals** (Windows, opt-in) — an elevated PowerShell from the phone, behind a passphrase — see [Administrator terminals](#administrator-terminals-windows)
- **Phone and desk** — every terminal can be opened at the computer or on another device, and a Claude conversation started at the desk can be continued on the phone — see [Moving between devices](#moving-between-devices)
- **Kill sessions** — swipe left on a session card to reveal a kill button
- **Touch scrolling** — swipe to scroll through terminal history (enters tmux copy-mode automatically, tap to exit)
- **Mobile keybar** — floating bar exposes the keys mobile soft keyboards don't have: Esc, Tab, arrows, Ctrl/Shift modifiers, Esc², Home/End/Del, and the readline chords Claude/Gemini/Copilot TUIs rely on
- **Snippet macros** — one-tap inserts of `/plan`, `/clear`, `/compact`, `/think`, plus custom snippets you save yourself (e.g. `think hard about ` as a prefix)
- **Image upload** — 📎 button opens the native picker (camera + gallery on mobile), uploads the file, and drops its absolute path on the prompt for Claude/Gemini/Copilot to read
- **File browser** — 📁 button opens a read-only browser rooted at the agent's working directory, with a button for the files that **changed last**. When the agent is working in a **git worktree**, a root switcher lets you browse it too, labelled with which window's agent owns it — see [File browser](#file-browser-) below
- **File viewers** — tap a file to look at it on the phone, nothing is uploaded anywhere: meshes, STEP and FreeCAD models, DXF drawings, G-code, KiCad and Gerber, chip layouts, waveforms, netlists, S-parameters, PDFs, Office files, tables, Markdown, notebooks, video. The table is [below](#what-opens)
- **Ask the agent about what you see** — every viewer has an **Ask** button: draw on a picture of the view, write "make this 5 mm longer", and it goes to the agent with the file's path and what was on screen. When the file changes, the open view updates and stays where it was
- **Files an agent mentions** — a file or folder named in a message or in the terminal is a link: tap it and see the part, the board or the page — see [Files an agent mentions](#files-an-agent-mentions)
- **Git review** — when that directory is a git repo, a branch button in the file browser shows how many files changed; tap it for the changed-file list, tap a file for its **colored diff**. Review what an agent actually did from a phone instead of dropping into the terminal. Read-only — no staging, committing or discarding
- **Turn the phone sideways for a viewer** — the app is portrait-locked because a soft keyboard plus the keybar leave no room for a *terminal*, but a file-browser viewer has neither: the image, source, page and git-diff overlays and all the viewers take landscape, so a board, schematic or wide diff line gets the aspect it's drawn for instead of a letterboxed strip
- **Customizable layout** — settings drawer hides any keys you don't use; preferences save **per session** so claude/gemini/copilot can each have their own layout
- **Keyboard-aware layout** — keybar auto-pins above the soft keyboard via the iframe's own `visualViewport` (reported up via `postMessage`), with parent-side `visualViewport` and `keydown` fallbacks; terminal auto-shrinks so the TUI prompt stays visible above the bar; manual "pin high" toggle as an escape hatch when auto-tracking misbehaves
- **Haptic feedback** — each keybar tap vibrates briefly on Android (no-op on iOS)
- **Mobile-optimized** — large touch targets, dark theme, pinch/zoom disabled
- **Scroll buttons** — hold-to-repeat up/down buttons in the header as a fallback
- **Install as a PWA** — Safari's *Add to Home Screen* turns Hearthbay into a standalone app (no URL bar, themed status bar, own icon) — see [Install on iPhone as a PWA](#install-on-iphone-as-a-pwa-optional)
- **Cross-platform** — macOS (launchctl), Linux (systemd), and Windows (logon Scheduled Task) either natively on Hearthbay's own `native` engine or via WSL2 — see [Windows](#windows)

## Architecture

```
┌─────────────────────────────────────────┐
│  Express server (:7682)                 │
│  ├── GET  /                   Dashboard │
│  ├── GET  /api/windows        List tmux │
│  ├── POST /api/terminal/:s/:i Spawn     │
│  ├── POST /api/action/:s/:i/… Key/Scroll│
│  ├── POST /api/key/:s/:i      Chord seq │
│  ├── POST /api/macro/:s/:i    Literal   │
│  ├── POST /api/upload/:s/:i   Image up  │
│  ├── GET  /api/files/:s/:i    File list │
│  ├── GET  /api/files/:s/:i/raw File read│
│  ├── GET  /api/git/status/:s/:i Changed │
│  ├── GET  /api/git/diff/:s/:i   Diff    │
│  ├── GET  /api/reload-events  Dev SSE   │
│  ├── WS   /ws/term/:s/:i      Native ────► node-pty ──► tmux attach-session
│  └── /term/:port/*            Proxy ──────► ttyd (:7690+, localhost, fallback)
│                                         │     └── tmux attach-session
└─────────────────────────────────────────┘
```

- **Native backend (default)** — the dashboard opens a WebSocket to `/ws/term/:session/:index`; the server bridges it to a `node-pty` running the engine's attach client (`tmux attach-session`; under `HEARTHBAY_ENGINE=native` the server connects to the hearthd daemon directly), and a first-party xterm.js client renders it in-page. No iframe, no ttyd, no per-session ports
- **ttyd fallback** (`HEARTHBAY_TERM=ttyd`) — per-session ttyd instances are spawned on demand (ports 7690+) and proxied through the main server in an iframe — single port exposure
- Touch overlay on the dashboard intercepts swipe gestures and sends scroll commands via the tmux API
- The keybar routes taps to one of three endpoints: `/api/action/:s/:i/key-*` (single keys, allowlisted), `/api/key/:s/:i` (chord sequences like `S-Tab`, `C-r`, `Escape Escape` — token-allowlisted), or `/api/macro/:s/:i` (literal text via `tmux send-keys -l`, length-capped, control chars rejected)
- In the ttyd fallback, the proxy injects `touch-scroll.js` into ttyd's HTML response at runtime — no build step, edits to the script apply on server restart


### Moving between devices

A terminal lives on the computer, not in the browser, so any number of devices can have it open at once. The one you typed on last sets its size.

- **From the phone to the computer.** Tap the terminal's title, then **Open somewhere else…**. It shows the command to paste into any terminal on the computer, for the engine in use: `tmux attach -t claude-hub:3`, `hearth attach claude-hub:3`, or `wsl -e tmux attach …`. Ctrl-B d leaves; the terminal keeps running.
- **To another browser.** The same sheet has a link and a QR code that open that very terminal. (A page opened as `localhost` can't be reached from elsewhere; the link then uses the machine's tailnet name, or `HEARTHBAY_PUBLIC_URL`.)
- **From the computer to the phone.** Claude Code conversations started in any terminal or editor on the computer are listed under **+ → Continue a Claude conversation…** for 30 days. Picking one runs `claude --resume` in its own folder, in a new Hearthbay terminal. If it is still open at the computer the app says so first: two copies would write to one history.
- **Start at the computer, in Hearthbay.** `hearth new -a -- claude` opens a terminal the phone sees too. `hearth ls`, `attach`, `new`, `kill`, `screen` and `log` work the same on the native and tmux engines. Run `npm link` in the checkout to have `hearth` on your PATH.

### Several devices, one tmux session

On the tmux engine each browser gets its own *view* of the session (a grouped session named `zz-hearthbay-view-…`, gone when the page closes). Picking a window on one device never switches another, there is no tmux status bar or prefix key in the way, and your own `tmux attach` and `~/.tmux.conf` are untouched.

Two things come from tmux itself and do not happen on the `native` engine:

- When a terminal gets wider (from the phone to the desk) and its prompt was long enough to wrap on the phone, bash redraws the prompt over the last line or lines of output above it. tmux joins the wrapped rows before bash knows of the new width. A short prompt avoids it, and `HEARTHBAY_ENGINE=native` does not have it.
- With the ttyd terminal type (`HEARTHBAY_TERM=ttyd`) all devices look at the terminal through one view, so they share its size.

### Reaching the same terminals from tmux (tmux mirror)

With `HEARTHBAY_ENGINE=tmux` (the default on macOS/Linux) every terminal in the app is a tmux window already: `tmux attach -t claude-hub`.

With `HEARTHBAY_ENGINE=native` Hearthbay runs the terminals itself (hearthd) and tmux knows nothing about them. If tmux is installed, the server then keeps a **mirror**: one tmux session per Hearthbay session, named `hearth-<session>` (`hearth-<namespace>-<session>` outside the default namespace), with one window per terminal, numbered and named as in the app.

```
tmux attach -t hearth-claude-hub
```

- Each mirror window is a second view of the same terminal (`hearth attach --passive --no-prefix <target>`), not a copy. Closing the mirror, or tmux itself, ends no terminal; the mirror is rebuilt within seconds.
- Looking at a terminal from tmux does not resize it under the phone. Typing there does, and typing on the phone takes the size back.
- Terminals opened, renamed or closed in the app follow in tmux. Windows you add to a mirror session yourself are left alone, but a window created in tmux is a tmux window, not a Hearthbay terminal: create terminals in the app or with `hearth new`.
- `HEARTHBAY_TMUX_MIRROR=0` turns it off; `=1` logs why when it cannot run (no tmux, or a hearthd older than the checkout: `hearth upgrade`). `HEARTHBAY_TMUX_BIN` names the tmux binary. Not available on Windows.

Without tmux, `hearth ls` and `hearth attach <target>` do the same job one terminal at a time.

### How many terminals

More than you will have agents for: memory for the agents themselves runs out first. Measured on a 4-core Linux machine with 16 GB, and for Windows on a Windows 11 PC:

| | Memory per idle shell | With a full history | Tried |
|---|---|---|---|
| Linux, `tmux` | about 1 MB | about 4 MB | 200 that print all the time, 300 with a full history, 800 idle: typing stays under a tenth of a second |
| Linux, `native` | about 1.3 MB | about 11 MB | 200 that print all the time, 300 with a full history, 800 idle: typing stays under 20 ms. At 1,600 it broke down |
| Windows, `native` | about 77 MB (PowerShell) | about 100 MB | 100 |

A Claude Code process takes roughly 300 MB on top, so 16 GB holds about 40 of them. `node scripts/stress-terminals.js` measures your own machine: it starts a server of its own and leaves your terminals alone.

## Requirements

- macOS, Linux (Ubuntu/Debian), or Windows — natively or via **WSL2** (see [Windows](#windows))
- [Node.js](https://nodejs.org/) 18+ (plus `make`/`g++`/`python` so `npm ci` can build node-pty's native addon)
- A terminal engine: [tmux](https://github.com/tmux/tmux) on macOS/Linux/WSL. Native Windows needs none — it runs Hearthbay's own `native` engine (see [Native Windows engines](#native-windows-engines))
- [Tailscale](https://tailscale.com/) (for remote/phone access)
- [ttyd](https://github.com/nicedining/ttyd) — **optional**, only for the `HEARTHBAY_TERM=ttyd` fallback backend

### Installing dependencies

**macOS:**
```bash
brew install tmux node tailscale
brew install ttyd   # optional — only for the ttyd fallback backend
```

**Ubuntu/Debian:**
```bash
sudo apt install tmux
curl -fsSL https://deb.nodesource.com/setup_lts.x | sudo -E bash -
sudo apt install -y nodejs
curl -fsSL https://tailscale.com/install.sh | sh
sudo apt install ttyd   # optional — only for the ttyd fallback backend
```

**Windows:** two supported paths — see [Windows](#windows) for the full picture.
- *Native* (what the reference Windows deployment runs): install Node (`winget install OpenJS.NodeJS.LTS`) and Git, set `HEARTHBAY_ENGINE=native` in the checkout's `.env`, and install the service with `scripts\install-service.ps1 -Native`.
- *WSL2*: run the whole app unchanged *inside* a WSL2 Linux distro (install WSL2 with `wsl --install` in an elevated PowerShell, then follow the **Ubuntu/Debian** steps above inside the distro) while Tailscale runs on the Windows host.

### Setting up Tailscale

Tailscale creates a private network between your devices so you can access the dashboard from your phone without exposing it to the internet.

1. **Create an account** at [tailscale.com](https://tailscale.com/) (free for personal use)

2. **Start and authenticate on your server (macOS or Linux):**
   ```bash
   sudo tailscale up
   ```
   This opens a browser to log in.

3. **Install on your phone:**
   - iOS: [Tailscale on App Store](https://apps.apple.com/app/tailscale/id1470499037)
   - Android: [Tailscale on Play Store](https://play.google.com/store/apps/details?id=com.tailscale.ipn)

   Log in with the same account.

4. **Let your devices in.** Hearthbay itself listens only on the computer it runs on. Once it is [set up](#setup), run this there (without `sudo` on Windows):
   ```bash
   sudo tailscale serve --bg http://localhost:7682
   ```
   It prints the address to open on your phone, `https://<computer>.<tailnet>.ts.net`. The first time, Tailscale may ask you to turn on HTTPS certificates.

Both devices must be signed into the same Tailscale account. No port forwarding or firewall rules needed, and the certificate is Tailscale's.

**Another VPN** works too: set `HEARTHBAY_HOST` to this computer's address on it, and open `http://<that address>:7682`. Everyone on that VPN can then open your terminals, because the check of who you are (`HEARTHBAY_REQUIRE_TS_USER`) needs `tailscale serve`.

## Setup

```bash
git clone git@github.com:gchen19/hearthbay.git
cd hearthbay
npm run setup
```

This installs dependencies and installs a service for auto-start on login (LaunchAgent on macOS, systemd user service on Linux). On **Windows**, use `scripts\install-service.ps1` instead — natively with `-Native`, or run setup inside WSL first for the in-distro path — see [Windows](#windows).

Or step by step:

```bash
npm install
bash scripts/install-service.sh  # auto-detects macOS vs Linux
```

### Starting the service

**macOS:**
```bash
launchctl load ~/Library/LaunchAgents/com.hearthbay.plist
```

**Linux:**
```bash
systemctl --user start hearthbay
```

Restarting the service leaves your terminals running. If you installed it before that was so, run `npm run install-systemd` once more before the next restart.

**Windows (native or WSL2):** from PowerShell on the host —
```powershell
Start-ScheduledTask -TaskName Hearthbay
```

## Usage

```bash
hearth-start    # start the dashboard
hearth-stop     # stop it
hearth-restart  # restart
```

Then open `http://localhost:7682`, or the `tailscale serve` address from a phone (see [Setting up Tailscale](#setting-up-tailscale)).

### Bash helpers

See [`bashrc.example`](bashrc.example) for a complete set of shell functions that wrap `claude`, `gemini`, and `copilot` to run inside tmux hub sessions, with `hearth-start`/`hearth-stop`/`hearth-restart` helpers for both macOS and Linux. Copy what you need into your `~/.bashrc`.

### PowerShell helpers (native Windows)

[`profile.example.ps1`](profile.example.ps1) is the Windows-native counterpart: it wraps `claude`, `gemini`, and `copilot` so that starting one from your PowerShell prompt runs it inside the same hub the dashboard monitors — so a session you launch locally shows up on your phone. It also provides `hearth-start`/`hearth-stop`/`hearth-restart`. Dot-source it from your `$PROFILE` (sourcing the deploy-managed live checkout keeps it current):

```powershell
. "$HOME\hearthbay-live\profile.example.ps1"
```

The wrappers drive tmux: the shell's `tmux` must be the **same binary and socket** the service uses, so set `HEARTHBAY_TMUX` to the same `tmux.exe` in both your `$PROFILE` and the service's `.env`. On the `native` engine use the [`hearth` CLI](bin/hearth) instead — `hearth new -s claude-hub -a -- claude` opens a window in the hub and attaches (Ctrl-B d detaches).

You don't need this for the dashboard itself — tapping **+** in the web app creates and launches agents server-side regardless. It only matters for surfacing agents you start from your own terminal.

## Windows

Windows has two supported paths; both end with Tailscale serving the dashboard from the host:

- **Native** — `node server.js` runs directly on Windows, driving sessions on Hearthbay's own `native` engine (the hearthd session daemon). No WSL distro to keep alive and no multiplexer to install; agents run as ordinary Windows processes in PowerShell panes. This is what the `deploy-win` CI job deploys and what the reference Windows deployment runs. See [Native Windows engines](#native-windows-engines) below and [Windows runner (`deploy-win`)](#windows-runner-deploy-win) for a full walkthrough; the short version:
  ```powershell
  winget install OpenJS.NodeJS.LTS Git.Git
  git clone git@github.com:gchen19/hearthbay.git $env:USERPROFILE\hearthbay
  cd $env:USERPROFILE\hearthbay; npm ci
  Copy-Item .env.example .env                    # then port/host/gate, see Configuration
  powershell -ExecutionPolicy Bypass -File scripts\install-service.ps1 -Native
  ```
- **WSL2** — the whole app runs unchanged *inside* a Linux distro (real tmux, the longest-soaked configuration), auto-started from the host by the same installer. See [Windows via WSL2](#windows-via-wsl2) below.

Either way the service is the `Hearthbay` logon Scheduled Task; `install-service.ps1` registers it and `-Native` picks which flavor (they replace each other, so a host runs one or the other).

### Native Windows engines

The server's whole terminal layer sits behind one seam (`HEARTHBAY_ENGINE`), so a native-Windows install can pick its engine:

- **`native`** (alias `hearthd`; the default on Windows) — Hearthbay's own session daemon, `hearthd` (`lib/hearthd/`): one ConPTY plus a headless xterm per window, behind a per-user named pipe. It **passes the application's byte stream straight through**, so the browser terminal sees the agent's real alternate screen, mouse reporting and bracketed paste, keeps its own scrollback (swipes in a plain shell scroll the browser's buffer; in an agent TUI they become mouse-wheel events the agent handles itself), and bells latch in the daemon while nobody is attached. Windows survive server restarts — they live in the daemon (run from a staged copy outside the checkout), which the server autostarts through WMI on first window creation (or run `hearth install-task`). The same windows are reachable from any terminal with the [`hearth` CLI](bin/hearth) (`hearth ls`, `hearth attach hub:0`, Ctrl-B d to detach). Panes run `HEARTHBAY_HEARTHD_SHELL` (default: PowerShell). The file browser and relative paths follow `cd`: on Windows the shell says where it is in its prompt (PowerShell, Command Prompt and Git Bash; a WSL shell keeps the folder it was opened in). Requires `HEARTHBAY_TERM=native` (the default).
- **`wsl`** — the server stays native on Windows, but every tmux command runs inside your WSL2 distro (`wsl -e tmux …`), i.e. a real Linux tmux. Claude runs on the Linux side; paths are translated at the boundary (`C:\…` ↔ `/mnt/c/…`, distro paths surface as `\\wsl.localhost\…`), so the file browser and worktree attribution keep working. Needs tmux + your agents installed in the distro (`HEARTHBAY_WSL_DISTRO` picks one). A middle ground when you want a native server but tmux semantics.
- **`tmux`** — tmux-windows over ConPTY, used only when you ask for it (`HEARTHBAY_ENGINE=tmux`, or an existing `HEARTHBAY_TMUX`). Fine for plain shells; **crashes on Claude's TUI** (#102), so don't pick it for agent work.

### Shells

A new terminal can run any shell found on the machine. On Windows that is Windows PowerShell, PowerShell 7, Command Prompt, Git Bash and every installed WSL distro. A distro that isn't running is listed with a note and starts only when you open it, so a native install never needs WSL. `HEARTHBAY_SHELLS` adds, changes or hides entries. Agents are started with the right syntax for the shell you pick.

### Administrator terminals (Windows)

Off until you set it up. From an **elevated** PowerShell in the checkout:

```powershell
node bin\hearth admin install
```

It asks for a new passphrase (at least 8 characters), copies the terminal service to `C:\Program Files\Hearthbay\Admin\<user>`, where an ordinary program can't change it, and registers a Scheduled Task that runs it elevated at logon. After that:

- **+ → Run as administrator** opens an elevated terminal. The first time on a device it asks for the passphrase; after 15 minutes without use it locks again everywhere. Wrong guesses are slowed down.
- A device that hasn't unlocked them sees that such terminals exist, not what is in them. The header carries an orange bar while one is open.
- `hearth --admin attach administrator:0` reaches the same terminal at the desk.
- `hearth admin status`, `passphrase` and `uninstall` do what they say. `HEARTHBAY_ADMIN=0` hides them from the app.

**What this trades away:** anyone who has both a way into your tailnet and the passphrase has full control of the computer, and while a terminal is unlocked a program running as you could type into it. Windows itself doesn't treat elevation within one account as a security boundary. Leave it off on a machine where that matters. The WSL and tmux engines don't offer it.

### Windows via WSL2

**Keep the checkout in the WSL filesystem** (e.g. `~/hearthbay`), **not** under `/mnt/c/...`. node-pty's native addon and the file browser's I/O are dramatically faster on the ext4 side, and `/mnt/c` has POSIX-permission quirks that break the native build.

1. **Install WSL2** (once), from an elevated PowerShell, then reboot:
   ```powershell
   wsl --install
   ```
2. **Inside WSL**, install the [Ubuntu/Debian dependencies](#installing-dependencies), clone the repo into the Linux home, and run setup — this installs the in-distro systemd user service (which runs while a WSL session is alive):
   ```bash
   git clone git@github.com:gchen19/hearthbay.git ~/hearthbay
   cd ~/hearthbay
   npm run setup
   ```
   > **Install a Linux-native Node inside the distro.** WSL appends the Windows `PATH`, so if Node is installed on Windows its `node`/`npm` under `/mnt/c/Program Files/nodejs` can shadow (or masquerade as) the Linux binary. Run against Linux paths it builds node-pty's native addon wrong and the native backend won't start. `which node` must resolve to a Linux path (e.g. `/usr/bin/node`), **not** `/mnt/c/...`. `npm run setup` runs `scripts/doctor.sh`, which now fails loudly if it catches a `/mnt/c` Node/npm/tmux.
3. **On the Windows host**, register logon auto-start (a Scheduled Task that launches the WSL server at login and keeps it up):
   ```powershell
   powershell -ExecutionPolicy Bypass -File scripts\install-service.ps1
   ```
   Flags: `-Distro <name>` (defaults to your default distro), `-User <name>`, `-RepoPath <wsl-path>` (default `~/hearthbay`), `-Port <n>`, `-NoStart`, and `-Uninstall` to remove it. The installer writes an inspectable `~/.hearthbay/run.sh` inside WSL and points the task at it (restart-on-failure, mirroring systemd/launchd). Logs land at `~/.hearthbay/logs/hearthbay.log`.

   Add `-Native` to run the server directly on Windows instead of inside WSL (requires the engine binary for the checkout's `HEARTHBAY_ENGINE` — see [Native Windows engines](#native-windows-engines)). Both modes register the same `Hearthbay` task, so installing one replaces the other.

Control the host task from PowerShell:
```powershell
Start-ScheduledTask   -TaskName Hearthbay
Stop-ScheduledTask    -TaskName Hearthbay
Get-Content \\wsl.localhost\Ubuntu\home\<you>\.hearthbay\logs\hearthbay.log -Wait -Tail 50
```
Optional `hearth-start`/`hearth-stop`/`hearth-restart` PowerShell functions are printed by the installer to paste into your `$PROFILE`.

### Networking (Tailscale on the host)

Run **Tailscale on Windows, not inside WSL.** WSL2 forwards the host's `localhost` into the distro, so the server listening on `localhost:7682` inside WSL is reachable from the host — and you front it the same way as everywhere else, from a host PowerShell:

```powershell
tailscale serve --bg http://localhost:7682
```

That gives you the HTTPS `*.ts.net` URL for [phone/PWA access](#install-on-iphone-as-a-pwa-optional) with no extra config. Notes:

- **`localhost` forwarding** is on by default (`localhostForwarding=true` in `.wslconfig`). If a host→WSL `localhost` connection fails, either restart WSL (`wsl --shutdown`) or, on Windows 11 23H2+, switch to **mirrored networking** (`[wsl2] networkingMode=mirrored` in `%USERPROFILE%\.wslconfig`), which makes host and WSL share one network stack so `localhost` is seamless.
- Leave **`HEARTHBAY_HOST`** unset in the WSL-side `.env`: the server then binds loopback and is reachable only via `tailscale serve` — see [Security](#security). (Binding the Tailscale IP directly from inside WSL won't work; the tailnet address lives on the host.)
- The console-flash the logon task can cause, and the `conhost.exe --headless` mitigation, are documented inline at the bottom of `scripts/install-service.ps1`.

## Install on iPhone as a PWA (optional)

iOS Safari can install Hearthbay to your home screen as a standalone app — no URL bar, themed status bar, its own icon in the app switcher. It uses the manifest + service worker that ship with the dashboard; nothing extra to enable on the server side.

The one prerequisite is **HTTPS**. iOS will not install a PWA served over plain HTTP, even on the LAN. The easiest path is `tailscale serve`, which fronts your local port with a valid Tailscale-issued TLS cert that iOS already trusts. No reverse proxy, no Let's Encrypt, no domain.

1. **Enable HTTPS in your tailnet** (one-time): visit the [DNS page in the Tailscale admin](https://login.tailscale.com/admin/dns) and toggle *HTTPS Certificates* on if it isn't already.

2. **Reverse-proxy Hearthbay over HTTPS:**
   ```bash
   sudo tailscale serve --bg http://localhost:7682
   ```
   This binds 443 on your device and forwards to the local Hearthbay server. The resulting URL is your device's MagicDNS name on `*.ts.net` — e.g. `https://your-host.tailXXXX.ts.net`. Find it with `tailscale status --json | grep DNSName`. The site is only reachable from devices on your tailnet, not the public internet.

3. **Open in Safari on your iPhone** — **must be Safari**, not Brave or Chrome. Apple only exposes the install affordance through Safari; the others can browse PWAs but can't install them.

4. **Add to Home Screen:**
   - Tap **Share** (square with up arrow, bottom toolbar)
   - Scroll past the contacts row → **Add to Home Screen**
   - Confirm the name (Hearthbay) and tap **Add**

5. **Launch from the home screen.** The icon opens in standalone mode.

To undo the HTTPS serve:
```bash
sudo tailscale serve --https=443 off
```

**Notes:**

- iOS treats the installed PWA as a separate browser context from Safari — cookies and localStorage don't sync. (Hearthbay has no login flow today, so this doesn't affect anything yet.)
- If the top of the installed app looks blurred, or there is an empty strip below it (iOS 26 and later), it was added while Hearthbay still drew under the status bar, and iOS keeps to that. Remove it from the home screen and add it again. That resets what the app remembers on the phone: appearance, drafts, notifications. Terminals are not affected.
- After an update the installed app reloads when you come back to it, unless you are writing something.
- **Settings** names the version at the top, and at the bottom the machine, folder, branch and port it runs from. An app that shows an older version than you expect, or none, is opened at the address of another copy.
- iOS keyboard handling in standalone mode is subtly different from a Safari tab. If the keybar position regresses in standalone mode, that's the cause and it's solvable.
- The service worker uses `skipWaiting` + `clients.claim`, so a server-side change triggers the live-reload event → the installed app picks up the new SW on next launch. No app-store updates.
- Push notifications need iOS 16.4+ *and* require the PWA to be installed; once it is, the rest of the push pipeline is a separate piece of work. Design and architecture in [push.md](push.md).

The PWA scaffolding lives in `public/manifest.webmanifest`, `public/sw.js`, `public/offline.html`, and `public/icons/`. Regenerate icons via `node scripts/generate-icons.js`. Design rationale and trade-offs in [pwa.md](pwa.md).

## Bell alerts

For the red pulsing bell alerts (and push notifications, if you've enabled them) to fire when a Claude session needs attention, Claude Code must emit a terminal bell character at the right moments. The modern path is two hooks in `~/.claude/settings.json` — one for permission prompts, one for turn completion.

### The /dev/tty gotcha

Claude Code spawns hook subprocesses **without a controlling terminal**, so the obvious `printf '\a' > /dev/tty` from a hook fails with `Device not configured` and the bell never reaches tmux. Workaround: read the inherited `$TMUX_PANE` env var, ask tmux for that pane's pty path, and write the bell character directly there — tmux's master end picks it up as pane output and sets `window_bell_flag`.

### Setup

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

`Notification` fires when Claude asks for permission; `Stop` fires when a Claude response is complete. Both ring the bell — tmux sets `window_bell_flag` — the dashboard red-pulses — and (if push is on) your phone buzzes within ~5 seconds.

**Already-running Claude sessions don't pick up the new hooks** — `settings.json` is read at process start. Restart any long-lived `claude` you want to be notified about, or just open new sessions going forward.

Verify by tailing the log:
```bash
tail -f /tmp/claude-hooks.log
```

A line like `2026-05-17 22:48 stop pane=%37 pty=/dev/ttys000` means the bell reached tmux. A `fallback (TMUX_PANE=unset)` line means the hook fired but the env wasn't propagated to the subprocess — different problem to dig into.

### How sentinel windows work (Linux only)

On headless Linux servers, tmux doesn't track bell flags without an attached client. Hearthbay automatically creates a hidden sentinel tmux session (grouped with each monitored session) and attaches a background client to it. This ensures `window_bell_flag` is set on all real windows when a bell fires. macOS skips this — the assumption is you already have an interactive client attached somewhere.

## Default workspace

Sessions and windows you create from the web app (the **+** button, or `POST /api/session/:session`) open in a configurable working directory instead of dropping you at the root of your home folder. `$HOME` is a cluttered, somewhat unsafe place to land an agent — a dedicated workspace is a friendlier, safer starting point.

Set `HEARTHBAY_SESSION_CWD` to the directory new sessions should start in:

```bash
# .env
HEARTHBAY_SESSION_CWD=/home/you/workspace
```

Both `tmux new-session` and `tmux new-window` are launched with `-c "$HEARTHBAY_SESSION_CWD"`, so every fresh hub window begins there. It falls back to `$HOME`, then `/`, when unset — existing setups behave exactly as before until you opt in. This affects only **new** sessions started through hearthbay; attaching to an already-running tmux window leaves its directory untouched.

## Configuration

Copy `.env.example` to `.env` and adjust as needed. All values have sensible defaults.

| Variable | Default | Description |
|---|---|---|
| `HEARTHBAY_PORT` | `7682` | Dashboard server port |
| `HEARTHBAY_TERM` | `native` | Terminal backend: `native` (first-party xterm.js + node-pty WebSocket) or `ttyd` (legacy proxied-iframe fallback) |
| `HEARTHBAY_ENGINE` | `native` on Windows, else `tmux` | Terminal engine: `tmux`, `native` (alias `hearthd`; Hearthbay's own pass-through session daemon, on any OS — see [Native Windows engines](#native-windows-engines)), or `wsl` (native Windows server driving a real Linux tmux inside WSL2). `zellij` was removed: the server refuses to start with it |
| `HEARTHBAY_SHELLS` | — | JSON merged over the shells found on the machine: `{"id": {"label", "cmd", "args"}}` adds or changes one, `{"cmd": {"cmd": null}}` hides one. See [Shells](#shells) |
| `HEARTHBAY_ADMIN` | on when installed | `0` hides administrator terminals from the app. See [Administrator terminals](#administrator-terminals-windows) |
| `HEARTHBAY_PUBLIC_URL` | — | The address other devices use, for links and QR codes when the page itself is open as `localhost` |
| `HEARTHBAY_HEARTHD_SHELL` | `powershell.exe`, or `$SHELL` | Default program a new window runs under `HEARTHBAY_ENGINE=native`, e.g. `powershell`, `pwsh`, `cmd.exe` or a full path. PowerShell gets `-NoLogo` |
| `HEARTHBAY_HEARTHD_NS` | `HEARTHD_NS`, else `default` | hearthd namespace (one daemon and pipe per namespace). Give a staging server its own so it never shares windows with production; set `HEARTHD_NS` to the same value for the `hearth` CLI |
| `HEARTHBAY_HEARTHD_SCROLLBACK` | `5000` | Lines of history hearthd keeps per terminal (about 2 MB per 1000 lines once full). Applies when the daemon next starts |
| `HEARTHBAY_HEARTHD_ATTACH_SCROLLBACK` | `1000` | Lines of history a browser gets when it attaches under `HEARTHBAY_ENGINE=native`, so it can scroll back past the screen it opened on |
| `HEARTHBAY_WSL_DISTRO` | WSL default | Distro for `HEARTHBAY_ENGINE=wsl` (e.g. `Ubuntu`) |
| `HEARTHBAY_CONPTY_DLL` | by program (Windows) | Which Windows console (ConPTY) terminals run on. Unset: shells on the system's, which draws the screen again after a resize; a program started directly (`hearth new claude`) on the one node-pty ships (`conpty.dll` + `OpenConsole.exe`), which passes on what the program sets before its first text. `0`: the system's for everything. `1`: the shipped one for everything. Applies when the daemon next starts. Ignored off Windows |
| `TMUX_SESSIONS` | `claude-hub,gemini-hub,copilot-hub` | Comma-separated hub session names to monitor (any engine) |
| `TTYD_PATH` | auto-detected | Path to ttyd binary (ttyd fallback only) |
| `TTYD_PORT_RANGE_START` | `7690` | First port for per-session ttyd instances (ttyd fallback only) |
| `TTYD_FONT_SIZE` | `14` | Terminal font size, tune for your phone (ttyd fallback only) |
| `HEARTHBAY_SESSION_CWD` | `$HOME` | Working directory new sessions/windows start in — see [Default workspace](#default-workspace) |
| `HEARTHBAY_HOST` | `127.0.0.1` | Bind interface. The default = only this computer, and other devices via `tailscale serve` (recommended); `tailscale` = bind the Tailscale IP; an address = that network; `0.0.0.0` = every network, LAN and Wi-Fi included. See [Security](#security) |
| `HEARTHBAY_REQUIRE_TS_USER` | (empty) | Require this tailnet login's `Tailscale-User-Login` header on every request + the terminal WS. See [Security](#security) |
| `HEARTHBAY_ALLOWED_HOSTS` | (auto) | Extra Host/Origin allowlist entries (CSV): `name`, `name:port` or a full origin; `*` disables validation. See [Security](#security) |
| `HEARTHBAY_AGENTS_FILE` | `~/.hearthbay/agents.json` | Custom AI coding CLIs for the phone chat view — see [Custom agents](#custom-agents) |
| `HEARTHBAY_AGENTS` | (empty) | The same, as inline JSON, merged over the file |
| `UPLOAD_DIR` | `~/.hearthbay/uploads` | Where uploaded images are written |
| `UPLOAD_MAX_BYTES` | `10485760` (10 MB) | Reject larger uploads with `413` |
| `UPLOAD_RETENTION_DAYS` | `7` | Files older than this are swept on startup and every 6h |
| `UPLOAD_ALLOWED_TYPES` | `image/png,image/jpeg,image/webp,image/gif,image/heic,image/heif` | MIME allowlist (others get `415`) |
| `FILEBROWSER_ENABLED` | `1` | Set `0` to disable the file browser (`/api/files` → `503`) |
| `FILEBROWSER_INLINE_MAX` | `1048576` (1 MiB) | Text inline-view cap; larger files return `413` (download instead) |
| `FILEBROWSER_IMAGE_MAX` | `26214400` (25 MiB) | Image lightbox cap; larger images download only |
| `FILEBROWSER_MODEL_MAX` | `52428800` (50 MiB) | 3D model viewer cap (`.stl`/`.obj`/`.ply`/`.3mf`/`.glb`/`.gltf`); larger models download only |
| `FILEBROWSER_ECAD_MAX` | `20971520` (20 MiB) | KiCad viewer cap (`.kicad_pcb`/`.kicad_sch`/`.kicad_pro`/`.kicad_wks`) |
| `FILEBROWSER_VIEW_MAX` | `104857600` (100 MiB) | Cap for every other viewer (CAD, Gerber, layouts, waveforms, PDF, Office, …). Video and audio stream and have none |
| `FILEBROWSER_LIST_MAX` | `2000` | Max directory entries returned per listing |
| `FILEBROWSER_DENY` | (empty) | Extra deny-list globs (CSV), merged with built-in secret patterns |
| `HEARTHBAY_PREVIEW_NETWORK` | `0` | `1` lets previewed HTML pages use the network. By default they reach only their own files and the common library CDNs |
| `FILEBROWSER_GIT` | `1` | Set `0` to disable the git review surface (`/api/git/*` → `503`) |
| `FILEBROWSER_DIFF_MAX` | `1048576` (1 MiB) | Per-file diff cap; larger diffs come back clipped on a line boundary and flagged `truncated` |
| `FILEBROWSER_WORKTREES` | `1` | Offer the repo's git worktrees as extra browse roots; `0` confines to the terminal cwd |

## Custom agents

The phone chat view knows Claude Code, Gemini CLI, Copilot CLI, Codex, OpenCode,
Qwen Code and Crush. What it can't turn into buttons (a help page, a settings
list) is shown as it is, with large keys to drive it. Any other terminal AI
coding CLI can be added in `~/.hearthbay/agents.json`, with
no code changes and no restart (the file is re-read when it changes). The
CLI then gets the linked composer (your typing goes into its input line),
its slash commands as suggestions, its numbered choices as tap-to-answer
cards, its busy line as status, and a button in the New window picker.

```json
{
  "aider": {
    "label": "Aider",
    "cmd": "aider",
    "prompt": ">",
    "box": "line",
    "choice": "enter",
    "commands": ["/add  Add files to the chat", "/drop  Remove files", "/undo  Undo the last commit", "/help  Help"]
  }
}
```

| Key | Default | Meaning |
|---|---|---|
| `label` | the id | Display name |
| `cmd` | none | Launch command; adds a New window button |
| `process` | `cmd`'s program | How it shows in the process list: a program name or `"/regex/"`. Lets a hand-started copy be recognised (macOS/Linux) |
| `prompt` | `❯›>` | Glyph(s) its input line starts with |
| `box` | `rule round square half` | How the input line is drawn: `rule` (─── above and below), `round` (╭╮╰╯), `square` (┌┐└┘), `half` (▀▄), `line` (a bare prompt row), or `any` |
| `screen` | none | `"/regex/"` for text only it shows: lets the screen alone identify it (Windows, or started under another name) |
| `working` | an "esc to interrupt/cancel" line | `"/regex/"` for its busy line |
| `mode` | none | `"/regex/"`; the first group is shown as its mode |
| `footer` | none | `"/regex/"` for rows under the input that are never suggestions |
| `commands` | none | Slash commands: `"/name  description"` strings or `{ "name", "desc" }` |
| `choice` | `key` | Answering a numbered choice: `key` (the digit, as full-screen TUIs take it) or `enter` (digit and Enter, for line-based CLIs) |

Ids are lowercase (`a-z`, `0-9`, `-`, `_`); the built-in ones (`claude`,
`gemini`, `copilot`, `codex`) can't be redefined. Mistakes are logged by the
server as `[agents] ...` and that entry is skipped. Custom agents have no
conversation (bubble) view: the chat view shows their screen. The browser
receives the patterns but never the launch commands.

## Security

Hearthbay is, by function, a **remote shell**: anyone who can reach the port owns the account it runs as. There is no app-level login — the network is the gate. So by default it listens only on the computer it runs on, and `tailscale serve` is the way in from your other devices (full threat model and roadmap in [security.md](security.md)). Two settings decide who gets that far:

| `.env` on each deployed instance | What it does |
|---|---|
| `HEARTHBAY_HOST` (default `127.0.0.1`) | Bind loopback only, so the dashboard is reachable **only** through `tailscale serve` — not on your LAN/Wi-Fi address. `0.0.0.0` opens it to both: anyone there gets a terminal, without a password. |
| `HEARTHBAY_REQUIRE_TS_USER=<your-tailnet-login>` | Require the `Tailscale-User-Login` header `tailscale serve` injects, on every route **and** the terminal WebSocket — pinning access to *you*, not any device on the tailnet. Only sound behind the `127.0.0.1` bind (so serve is the sole path in and the header can't be forged). |

On by default, no config needed: a **Host/Origin allowlist** on every request and WebSocket upgrade (DNS-rebinding defense), auto-built from this machine's names and self-healing; extend it with `HEARTHBAY_ALLOWED_HOSTS` if a legitimate name is missing.

Notes:

- **Updating from a version before this default** (it was `0.0.0.0`): if you open Hearthbay by the computer's IP address, or by its name with `:7682`, and `HEARTHBAY_HOST` is not set, that stops working. Run `tailscale serve` as above, or set `HEARTHBAY_HOST=tailscale`. Nothing changes if you already use `tailscale serve`.
- Put these in **each instance's `.env`** — the Linux, macOS *and* Windows runners all ([Continuous deployment](#continuous-deployment-optional) below). `.env` is gitignored, so it survives each deploy's `git reset --hard`.
- Find your tailnet login with `tailscale status` (the `user@…` column) — e.g. a GitHub login looks like `you@github`, a Sign-in-with-Apple one like `abc123@privaterelay.appleid.com`.
- The CI deploy health check treats the gate's `403` (an unauthenticated loopback probe) as "service is up", so enabling the gate doesn't fail deploys.

## Continuous deployment (optional)

`.github/workflows/ci-cd.yml` runs the e2e smoke test on every push and PR, and — on pushes to `main` — deploys to one or more [self-hosted runners](https://docs.github.com/en/actions/hosting-your-own-runners). Each deploy job refreshes a live checkout to `origin/main`, installs production dependencies, and restarts the service. All deploy jobs are gated on `test` passing and run in parallel, so a Linux box, a Mac, and a Windows host stay in sync from the same merge.

Before a job changes or stops anything, it asks the new version whether it would start with the live checkout's `.env` (`scripts/check-settings.js`: an engine that was removed, a port that is none). If not, the job fails, names the setting and where it is set, and the server that runs is left as it is. If a server doesn't come back after an update, the job shows the last lines of its log. It also has to be the new version that answers (`scripts/check-serving.js`): an older process, or another copy that holds the port, fails the job, which names the version it found.

The Windows suites (`test-win`) run on the `hearthbay-win` runner too, on every push and PR, next to the live install: each uses its own daemon namespace and temp folders. The one that installs administrator terminals for real (`test-win-admin`) only runs by hand, on a GitHub-hosted machine.

### Linux runner (`deploy`)

Runs on a runner labeled `hearthbay` and restarts a `systemctl --user` unit. The target is **not hardcoded** — it reads two optional [repository variables](https://docs.github.com/en/actions/learn-github-actions/variables) (Settings → Secrets and variables → Actions → Variables), each with a sensible default so it works out of the box:

| Variable | Default | Description |
|---|---|---|
| `DEPLOY_DIR` | `$HOME/hearthbay-live` | Live checkout the runner updates and serves from |
| `SERVICE_NAME` | `hearthbay` | `systemctl --user` unit the deploy restarts |

To run your own: register a self-hosted runner with the label `hearthbay`, create the deploy checkout (default `$HOME/hearthbay-live`) with its own `.env`, install the service via `scripts/install-service.sh`, and set the variables above if your paths differ.

### macOS runner (`deploy-macos`)

macOS has no `systemctl`, so the Mac gets its own job on a runner labeled `hearthbay-mac`. It refreshes `$HOME/hearthbay-live` and restarts the LaunchAgent with `launchctl kickstart -k gui/$(id -u)/com.hearthbay`. The deploy dir is resolved `$HOME`-relative **on the runner**, and the `DEPLOY_DIR` / `SERVICE_NAME` variables above are intentionally ignored — they target the Linux box, and a single repo variable can't send two machines to different paths.

The Mac serves a **single** instance. Rather than running a second copy alongside your dev tree (which would double up terminal backends and push notifications against the same tmux), point the existing `com.hearthbay` LaunchAgent at the live checkout. Edits then live in your dev clone while the service runs from `~/hearthbay-live`, and each deploy `git reset --hard`s the live checkout without touching dev work. VAPID keys and push subscriptions live in `~/.hearthbay/`, so the cutover doesn't disturb them.

To run your own:

1. Register a self-hosted runner labeled `hearthbay-mac` and install it as a service: `./svc.sh install && ./svc.sh start`.
2. Create `~/hearthbay-live` — a clone with its own `.env`; copy any untracked assets it references (e.g. a custom ttyd index, if you run the ttyd fallback).
3. Repoint the LaunchAgent at it: run `scripts/install-launchagent.sh` from inside `~/hearthbay-live`, then `launchctl unload`/`load` `~/Library/LaunchAgents/com.hearthbay.plist`.

> **The macOS runner is a LaunchAgent**, so it only picks up jobs while you're logged into the GUI session — which is also what lets it `kickstart` the GUI-domain `com.hearthbay`. If a merge doesn't deploy to the Mac, confirm you're logged in and the runner is up: `cd ~/actions-runner && ./svc.sh status`.

### Windows runner (`deploy-win`)

Windows has neither `systemctl` nor `launchctl`, so it gets its own job on a runner labeled `hearthbay-win`. It refreshes `%USERPROFILE%\hearthbay-live` and restarts the `Hearthbay` **logon Scheduled Task** via `scripts/restart-service.ps1`. As on the Mac, the deploy dir is resolved profile-relative **on the runner**, and `DEPLOY_DIR` / `SERVICE_NAME` are intentionally ignored.

> **Restart the service with `scripts/restart-service.ps1`, never a bare `Stop-ScheduledTask`.** The task's process is `cmd.exe`, and node is its *child* — so stopping the task reaps the shell and leaves the server running. The orphan holds the port (a health check would pass against the stale process, so a deploy looks successful while changing nothing) and holds the log file open, which makes the relaunched instance die on its own redirect with nothing logged. The script stops the task, reaps whatever still holds the port, restarts, and waits for a real response.

This deploys the **native** Windows backend — `node server.js` on Windows driving the engine in the live checkout's `.env` (`HEARTHBAY_ENGINE=native`) — not the WSL2 path from [Windows](#windows). One script installs both; `-Native` picks the Windows one. They register the same task name, so a host runs one or the other, not both.

To run your own:

1. Install the prereqs on the host: Git and Node.js 20+. `HEARTHBAY_ENGINE=native` (recommended, see [Native Windows engines](#native-windows-engines)) needs nothing else; the tmux engine also needs `winget install arndawg.tmux-windows`. The installer resolves the engine from `HEARTHBAY_ENGINE` (env or the checkout's `.env`); for the tmux engine it needs the binary either **on PATH** or named by `HEARTHBAY_TMUX`, and refuses to register the task if neither resolves. If you rely on PATH, note winget adds it to your user PATH but **already-open shells keep their old environment** — start a fresh terminal first, or the check fails even though the binary is installed.
2. Register a self-hosted runner labeled `hearthbay-win` — **without** `--runasservice` (see the caveat below). Grab a token from Settings → Actions → Runners, or straight from the CLI so it never touches your clipboard:
   ```powershell
   $tok = gh api -X POST repos/<owner>/hearthbay/actions/runners/registration-token --jq .token
   .\config.cmd --url https://github.com/<owner>/hearthbay --token $tok `
     --name hearthbay-win --labels hearthbay-win --work _work --unattended
   ```
3. Start the runner from your logon session with a Scheduled Task, so it returns at every login. This is the runner-side mirror of the `Hearthbay` task itself, and needs no stored password:
   ```powershell
   $dir = 'C:\actions-runner-hearthbay'
   Register-ScheduledTask -TaskName 'Hearthbay Runner (interactive)' `
     -Action (New-ScheduledTaskAction -Execute 'cmd.exe' -Argument "/c `"$dir\run.cmd`"" -WorkingDirectory $dir) `
     -Trigger (New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME) `
     -Settings (New-ScheduledTaskSettingsSet -ExecutionTimeLimit ([TimeSpan]::Zero) `
       -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1) -MultipleInstances IgnoreNew) `
     -Principal (New-ScheduledTaskPrincipal -UserId "$env:USERDOMAIN\$env:USERNAME" `
       -LogonType Interactive -RunLevel Limited)
   Start-ScheduledTask -TaskName 'Hearthbay Runner (interactive)'
   ```
4. Create `%USERPROFILE%\hearthbay-live` — a clone with its own `.env`. Give it its **own `HEARTHBAY_PORT`** if you also run a dev instance on the same host, or the two will fight over the port. Close both [Security](#security) holes here too: `HEARTHBAY_HOST=127.0.0.1` (**not** `tailscale` — that binds the tailnet IP only, and every deploy health check probes loopback) plus `HEARTHBAY_REQUIRE_TS_USER`.
5. Install the service pointing at it — run the installer *from inside* the live checkout, which is where it defaults its repo path:
   ```
   cd $env:USERPROFILE\hearthbay-live
   powershell -ExecutionPolicy Bypass -File scripts\install-service.ps1 -Native
   ```

Logs land in `%USERPROFILE%\.hearthbay\logs\hearthbay.log`, and the generated launcher (`%USERPROFILE%\.hearthbay\run.cmd`) is plain batch — run it by hand to debug a service that won't come up. If the task keeps reporting `LastTaskResult: 1` with nothing in the log, suspect an orphan holding the log file: `Get-ScheduledTaskInfo -TaskName Hearthbay` plus `Get-NetTCPConnection -LocalPort <port> -State Listen` will show it.

> **Don't install the Windows runner as a service.** `--runasservice` puts it in session 0 as `NETWORK SERVICE`, where it can neither see nor start a per-user logon Scheduled Task — the deploy's restart step would fail even though the runner shows online. (`--windowslogonaccount` would fix the session but requires storing your Windows password; the logon task above achieves the same thing without one.) The trade-off is the one the macOS LaunchAgent already makes: **it only picks up jobs while that user is logged in.** If a merge doesn't deploy to Windows, confirm you're logged in and the task is up: `Get-ScheduledTask -TaskName 'Hearthbay Runner (interactive)'`.

> **Push changes via a pull request, not straight to `main`.** Server-side branch protection isn't available on a free private repo, so the `test` check gates merges by convention only — a direct push to `main` skips the gate and, if it breaks the e2e, silently blocks deploys (the CI badge goes red). Land work through a PR and let `test` pass first.

## Mobile touch controls

### List view
- **Tap** a session card — opens the terminal
- **Swipe left** on a card — reveals kill button
- **+** button — create a new named session (claude or bash)

### Terminal view
- **Swipe up/down** — scrolls terminal history (auto-enters tmux copy-mode)
- **Tap** — exits copy-mode and focuses terminal for typing
- **Hold scroll buttons** — continuous scrolling as fallback
- **Pinch/double-tap zoom** — disabled

### Mobile keybar

A floating bar inside each session view exposes keys the OS soft keyboard doesn't have. A ⌨ FAB sits in the bottom-right by default; tap to expand. It also auto-expands when you tap inside the terminal (keyboard is about to open).

```
Row 1: Esc | Tab | ↵ | Esc² | Ctrl | Shift
Row 2: ↑ | ↓ | ← | → | ^C | ⋯ | / | 📎 | ×
Row 3 (⋯ toggles):  Home | End | Del | ⌃W | ⌃U | ⌃K
Row 4 (/ toggles):  /plan | /clear | /compact | /think | think | + | …custom
```

- **`Esc²`** sends two Escape keys back-to-back — Claude's conversation rewind menu
- **`^C`** is `Ctrl+C` (orange to flag it)
- **`Ctrl` / `Shift`** are sticky-key toggles: tap once to **arm** (applies to the next key, then disarms), tap twice to **lock** until tapped again. Combined with another key on the bar, they send the chord (e.g. `Shift` armed + `Tab` → `S-Tab` cycles plan mode in Claude)
- **Arrows** have hold-to-repeat — useful for paging through pickers (initial 250ms, then 80ms per repeat)
- **`⋯`** reveals the text-editing row (Home / End / Del / ⌃W del-word / ⌃U clear / ⌃K kill-to-eol)
- **`/`** reveals the macros row (see below); the edit and macros rows are mutually exclusive — opening one closes the other
- **`📎`** opens the native file picker to upload an image and drop its absolute path on the prompt — see [Image upload](#image-upload-) below
- **`×`** dismisses the bar back to the FAB. Long-press it to open the settings drawer.
- Modifier state, palette state, and keyboard position are all reflected in the terminal's height — the iframe shrinks so the TUI prompt stays visible just above the bar

### Snippet macros

Tap a macro to drop its text on the prompt. **Nothing auto-submits** — you review what landed and then press `↵` yourself.

- Defaults: `/plan`, `/clear`, `/compact`, `/think`, and a `think` prefix (`"think hard about "`) you can finish typing
- Custom macros: tap the **`+`** at the end of the row → enter a label (≤14 chars) → enter the text (≤200 chars). Stored in `localStorage`; up to 10 per session.
- Delete: **long-press** a custom macro (the green-tinted ones, 700ms) and confirm. Defaults can't be deleted.

### Image upload (📎)

Tap **📎** in the keybar (row 2, next to `/`) to open the native file picker — on iOS and Android this includes a "Take photo" entry alongside the gallery. After selecting/capturing, the dashboard uploads the file to the server (`~/.hearthbay/uploads/<timestamp>-<hex>.<ext>` by default), then drops the **absolute path followed by a space** into the active pane via `tmux send-keys -l` (literal mode — no key interpretation, so a malicious filename can't inject `Enter` or `C-c`). Nothing auto-submits; you finish typing surrounding text and press `↵` yourself.

A toast at the top of the screen shows the uploaded path; **tap the toast to copy it** to the clipboard. Failures (size, MIME, disk) surface in the same place.

Defaults: 10 MB cap, `image/png|jpeg|webp|gif|heic|heif` allowlist, 7-day retention (sweep at startup and every 6 h). Tunable via the env vars in the [Configuration](#configuration) table.

**Privacy note:** uploads are saved **as-is**, with original EXIF intact (GPS coordinates, device model, timestamps). Rationale: the user explicitly chose to share the image with an agent that will likely forward it to a third party (Anthropic/Google/GitHub); stripping EXIF silently would be paternalistic and might surprise users who want location metadata available. If you want EXIF stripped, strip it before upload.

### File browser (📁)

Tap **📁** in the session header to retrieve files the agent generated. The browser is **rooted at that window's working directory** (the path tmux reports as `pane_current_path`) — so it shows *what this agent just made*, not your whole filesystem. Tap a folder to descend; the breadcrumb jumps to any ancestor, and the **back arrow (←) walks up one folder at a time** — only once you're at the root does another tap return you to the terminal (you can't navigate above the root). Tap a file to look at it. The **clock button** lists the files under this folder that changed last, newest first, whatever folder they are in: after "make the bracket 5 mm longer" the file that was just written is on top. (Hidden folders and dependencies such as `node_modules` are left out; on a very large tree it stops after a moment and says so.)

#### What opens

| For | Files | What you can do |
|---|---|---|
| Parts and assemblies | `.stl` `.obj` `.ply` `.3mf` `.glb` `.gltf`, `.step` `.stp` `.iges` `.igs` `.brep` `.FCStd` | Turn, standard views, section cut, measure, sizes, edges, x-ray; a parts list for assemblies |
| Drawings | `.dxf` | Layers, layouts, measure |
| CNC and 3D print | `.gcode` `.gco` `.nc` `.ngc` `.tap` `.cnc` | The toolpath, with a slider through the layers or the program |
| Schematics and boards | `.kicad_sch` `.kicad_pcb` `.kicad_pro` `.kicad_wks` (KiCad 6 and later) | Sheets, layers, nets, footprints, properties |
| PCB fabrication | Gerber (`.gbr`, `.gtl` … `.gko`, `.gm1`–`.gm3`, `.g1`–`.g8`, `.art`, `.pho`, …), drill files (`.drl` `.xln` `.exc` `.drd`), a `.zip` of them | One layer, or the whole board from the files next to it; finished look, both sides, measure. Any other `.zip` shows its listing |
| Chip layout | `.gds` `.oas` `.lef` `.def`, also packed (`.gds.gz`) | Layers, cells, labels, measure; uses a `.lyp` next to it for the colours |
| Rule check (DRC) | `.lyrdb` | KLayout's report on the layout next to it: errors by rule, each one marked and measured. Opening the layout offers them too |
| Waveforms | `.vcd` `.fst` | Pick signals, cursors, hex or analog |
| Netlists | Yosys JSON (`.yosys`, or a `.json` that is one) | The schematic; follow a net from a port or a cell |
| FPGA floorplans | A netlist `nextpnr --write` made after place and route (`.json`); `.floorplan` from Vivado, see below | Where every cell is, by kind or by block; the slowest paths drawn on the chip; find a cell and what it is connected to |
| Curves | Touchstone `.s1p`–`.s4p`, SPICE `.raw` | Markers, dB, phase, Smith chart, group delay |
| Tool reports | `.rpt` `.twr` `.par` | Timing and use at the top, the worst paths, the full text |
| Tool logs | `.log` `.vds` `.vdi` | How the run went, the first error, messages by kind, the full text. Vivado, Vitis HLS, Yosys, nextpnr, OpenROAD, Quartus, Verilator, Icarus Verilog, GHDL, Questa, cocotb, UVM, Netgen and ngspice; any other `.log` opens as text |
| Documents | `.pdf` `.docx` `.pptx` `.md` `.ipynb` | Search, contents, notes; links in Markdown open the file they point to |
| Tables | `.csv` `.tsv` `.xlsx` | Sort, filter, a quick chart |
| Pictures and media | `.png` `.jpg` `.webp` `.gif` …, `.svg`, `.mp4` `.webm` `.mov` `.mp3` `.wav` … | Zoom; media streams |
| Pages and code | `.html`, and any text or source file | A page runs in a sandbox at phone or desktop width. Code has colours; a link such as `a.ts:12` opens at its line. Anything else shows as text or hex |

For an FPGA floorplan:

- **nextpnr**: add `--write routed.json --report timing.json`. The report in the same folder gives the slowest paths; one of another run is noticed and not used.
- **Vivado**: with a placed or routed design open, `source <hearthbay>/scripts/vivado-floorplan.tcl`, then `hearthbay_floorplan`. It only reads the design and writes `<top>.floorplan` with the places and the 50 slowest paths. In a build script it goes after `route_design`. What is connected to a cell is not in that file.

All of it is read and drawn **on the device**, by code that ships with Hearthbay. **Source** shows the text or a hex dump, **Download** hands the file to an app on the phone.

**Live update.** An open file is checked every two seconds. When the agent has finished writing it, the view changes in place and keeps its camera, page, layers or scroll position. A file caught half-written says so and comes back, at the same place, with the next version. A previewed web page reloads from its top, and only when the page's own file changes, not its CSS or scripts.

**Ask.** The Ask button takes a picture of the view. Mark something on it if you like, write what should change, and send. The agent gets your words, the path of the file, the picture and what was on screen ("sheet Power", "layers metal1, via1", "lines 40–72 of 310"). It goes to an agent only: right before typing, the server checks that this agent is in front in that window and not waiting for an answer, and refuses otherwise. It is never typed into a shell.

**Limits.** Sizes: meshes 50 MiB, KiCad 20 MiB, pictures 25 MiB, text 1 MiB, everything else 100 MiB (see [Configuration](#configuration)); above that there is Download. A `.gltf` that keeps its data in separate files, or uses Draco, meshopt or KTX2 compression, is refused with the reason: export a plain `.glb`. The colours of an `.obj` (`.mtl`) are not loaded. Files of KiCad 5 and older open as text. Sub-sheets of a schematic are found when they are in the same folder. A FreeCAD file shows the shapes saved in it; nothing is recomputed.

**Looked at and left out**, and what to ask the agent for instead:

| Not shown | Why | Instead |
|---|---|---|
| DWG | No open reader that is good enough to rely on | Export DXF |
| SolidWorks, Inventor, Fusion files | Closed formats | Export STEP |
| Parasolid, JT | Need a licensed kernel or toolkit | Export STEP |
| Altium, Eagle projects | Proprietary, or tied to one program's versions | Export Gerber, or import into KiCad |
| IFC (buildings) | A reader of its own, several MB, for one format | Export GLB |
| VTK and FEA results | Too many variants, and the picture depends on the question | Have the agent render a PNG, or export GLB |
| HDF5, MAT | Containers; what to plot is not in the file | Have the agent export CSV or a PNG |
| Old `.doc` `.xls` `.ppt` | Binary formats without a good reader in a browser | Save as `.docx` `.xlsx` `.pptx`, or PDF |

**Worktree roots.** If the agent's directory is a git repo with worktrees (e.g. the throwaway worktree an agent builds in), a **root switcher** appears in the header. The terminal's directory is the default; each worktree is listed by branch and tagged with which window owns it — *this agent*, another window, or unclaimed. Ownership is figured out server-side by matching each window's process-tree working directories (via `/proc`) against the worktree paths; the optional Tier 3 hook (`scripts/hooks/worktree-notify.js`, wired to `PostToolUse` on `EnterWorktree`/`ExitWorktree` in `~/.claude/settings.json`) makes it exact and instant. Picking a worktree only ever selects from a server-computed allowlist — the client can never point the browser at an arbitrary path. Disable the whole feature with `FILEBROWSER_WORKTREES=0`.

**Git review.** If the selected root is a git repository, a **branch button** appears in the header with the number of changed files. Tap it for the changed-file list — status letter, path, `+`/`−` counts, renames showing their origin — and tap a file for its **colored diff**: added/removed lines tinted in the active theme, line numbers, sticky hunk headers, long lines wrapped by default (a Wrap/Scroll toggle switches). Deleted, untracked and renamed files all diff correctly; a binary file says so; a diff over `FILEBROWSER_DIFF_MAX` comes back clipped on a line boundary rather than failing. Combined with the worktree switcher, this is the "review what the agent did on its branch, from the couch" path. There is no staging, committing, discarding or checkout — no endpoint exists that could mutate a repo, and every `git` call carries `--no-optional-locks` so even the index stat-cache isn't rewritten. Disable it with `FILEBROWSER_GIT=0`.

It is strictly **read-only**. Because hearthbay has no auth (it relies on Tailscale), the browser is hardened against path traversal: every request is resolved with `realpath` and confined to the selected root's subtree (`..` and escaping symlinks are rejected; the one exception is a single file outside that you said "Open" to), and a deny-list hard-blocks secrets (`.env`, `.ssh`, `*.pem`/`*.key`, `~/.hearthbay`, …) regardless of how they're reached. See [file-browser.md](file-browser.md) for the full design and security model. Tunable via the `FILEBROWSER_*` env vars in the [Configuration](#configuration) table.

### Files an agent mentions

"Wrote `cad/bracket v2.step`, the drawings are in `exports/`": both are links. Tap one and it opens in its viewer, a folder in the file browser; Back returns to the same place in the chat. Hold it for more: its changes, its folder, putting it in your next message.

- **What is a link.** Whatever exists: files and folders, names with spaces and in any script, `file://` addresses, Markdown links, line numbers (`src/a.ts:12-30`). The server is asked first; what isn't there stays plain text and is looked for again after a while.
- **Relative names.** An agent rarely works where its terminal is. A name is tried in the folder the agent was in when it wrote the message, the terminal's folder now, the project and its worktrees, the folders its commands touched in that turn, and last by its ending in the whole project (`plate.step` finds `hw/cad/plate.step`). If several places fit equally, you choose from their full paths; also when the agent has just worked on another file of that name, or a build folder has a copy. The viewer's title names the folder.
- **Outside the project** (`/tmp/out/b.stl`): you see the full path and are asked first. *Open* allows that one file, not its folder, in this window, until it has not been used for 30 minutes. Logins and keys never open.
- **In the terminal view** too: a click on a computer, Ctrl+click (Cmd on a Mac) while a program there uses the mouse; on a touch screen links are underlined and a tap opens them. Links that programs print as such (OSC 8) work as well.
- **Cards.** Under an agent's message that names something to look at (models, boards, drawings, waveforms, slides, documents, images; not source code) there is a row of them, with thumbnails for images.

On Windows the terminal's folder is known when the shell reports it in its prompt; Hearthbay adds that to PowerShell, cmd and Git Bash without touching your profile. In a WSL window there it stays the folder the window was opened in.

### Settings drawer (long-press `×`)

A bottom-sheet drawer for tailoring the bar to your hub. Hidden keys vanish from the visible layout entirely (the underlying endpoint still works if you re-enable them later).

- **Hideable:** Esc, Tab, ↵ Enter, Esc² (rewind), Arrows (grouped), ^C, Home/End/Del, ⌃W/⌃U/⌃K
- **Not hideable:** Ctrl, Shift, ⋯, /, ×, FAB — these are access points; hiding them would brick the UI
- **Keyboard tracking:** a single checkbox to manually pin the keybar above the keyboard (320 px floor on `--kb-bottom`). Use it as an escape hatch when auto-tracking misbehaves on your device.
- **Per-session storage:** preferences save to `hearthbay:hidden-keys:<session>`, `hearthbay:macros:<session>`, `hearthbay:pin-height:<session>`. Each hub keeps its own layout.
- **Reset to defaults** clears the current session's hide list back to "everything visible."

## Development

```bash
npm run screenshot     # capture iPhone-emulated PNGs of every keybar state → screenshots/
npm run e2e            # smoke + key-endpoint assertions (Playwright)
npm run e2e:viewers    # every file viewer: open, change the file, Ask the agent
npm run monkey -- --seed=7 --profile=desk   # random taps, typing and outages, everything checked after each step (options: e2e/monkey.js)
```

The e2e suite (~80 assertions) covers the UI (list view, swipe-to-delete, session view), the create-session modal (+ button → modal → POST → tmux window exists), the kill flow (swipe → Kill → confirm modal → Cancel preserves / Confirm deletes, plus a synthetic-`TouchEvent` regression that catches iOS WebKit's tap-on-revealed-Kill-button silently dropping the click), PWA install criteria (manifest reachable + correct `application/manifest+json` MIME + required fields, service worker becomes active with scope `/`, offline page reachable), every `key-*` endpoint, the chord-endpoint allowlist (including malicious-input rejection), the macro endpoint (length + control-char rejection), the image upload endpoint (happy path, adversarial filename sanitization, MIME rejection, 10 MB cap, HEIC byte-for-byte round-trip), the file browser endpoints (listing with secret/symlink exclusion, path-traversal and symlink-escape rejection, deny-list enforcement, image/SVG content-type safety, per-format model byte round-trip + download-fallback, the lazily imported three.js model-viewer module loading in-browser and parsing a generated unit-cube fixture in each supported format to a correct bounding box — plus refusing an external-reference `.gltf`, a Draco `.glb` and a `.step` with an explicit message — inline size cap, session/index validation), and round-trips for `Ctrl+C` / `Ctrl+R` / `Ctrl+W` / `/plan-test-xyz` against a throwaway tmux window that's killed on exit.

Every throwaway tmux window the suite creates runs `scripts/lib/fixture-shell.sh` rather than your login shell: `env -i` + `bash --noprofile --norc`, a two-character `PS1`, and completion disabled via `scripts/lib/fixture.inputrc`. The pane's contents *are* the assertion surface here, so it has to be the same pane on every machine — inheriting the developer's bash left the suite with a 7-failure floor on macOS (a hostname prompt that wrapped upload paths at 80 columns, and readline 5.2 turning an S-Tab into a blocking "Display all 2528 possibilities?"), which made it useless as a local pre-push gate (#125).

When the server is running, any save under `public/` is fanned out to connected browsers as an SSE event — they reload automatically. No bundler.

In the ttyd fallback backend, `touch-scroll.js` is injected into ttyd's HTML at runtime by the proxy (no build step). Edits apply on server restart. (The native backend renders its own xterm.js client and doesn't use this injection.)

The full design history — the four phases the keybar shipped in (essentials → modifiers → editing → polish) and what shipped in the Phase 4 backlog (iframe bootstrap, snippet macros, custom user macros, settings drawer, per-session prefs, manual pin-high, hold-to-repeat tuning) — lives in [phases.md](phases.md).

## License

[MIT](LICENSE)
