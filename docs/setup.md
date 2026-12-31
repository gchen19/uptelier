# Setup

Install Uptelier, reach it from your other devices, and start agents into it. On Windows, start with [windows.md](windows.md).

## Requirements

- macOS, Linux (Ubuntu/Debian), or Windows — natively or via **WSL2** (see [Windows](windows.md))
- [Node.js](https://nodejs.org/) 18+, or 22.13+ for the messages view of Antigravity CLI and OpenCode (on Linux plus `make`/`g++`/`python`, so that installing can build node-pty's native addon; macOS and Windows get a finished one)
- A terminal engine: [tmux](https://github.com/tmux/tmux) on macOS/Linux/WSL. Native Windows needs none — it runs Uptelier's own `native` engine (see [Native Windows engines](windows.md#native-windows-engines))
- [Tailscale](https://tailscale.com/) (for remote/phone access)
- [ttyd](https://github.com/tsl0922/ttyd) — **optional**, only for the `UPTELIER_TERM=ttyd` fallback backend

### Installing dependencies

**macOS:**
```bash
brew install tmux node tailscale
brew install ttyd   # optional — only for the ttyd fallback backend
```

**Ubuntu/Debian:**
```bash
sudo apt install tmux build-essential python3
curl -fsSL https://deb.nodesource.com/setup_lts.x | sudo -E bash -
sudo apt install -y nodejs
curl -fsSL https://tailscale.com/install.sh | sh
sudo apt install ttyd   # optional — only for the ttyd fallback backend
```

**Windows:** two supported paths — see [Windows](windows.md) for the full picture.
- *Native* (what the reference Windows deployment runs): install Node (`winget install OpenJS.NodeJS.LTS`) and Git, and install the service with `scripts\install-service.ps1 -Native`.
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

4. **Let your devices in.** Uptelier itself listens only on the computer it runs on. Once it is [set up](#setup), run this there (without `sudo` on Windows):
   ```bash
   sudo tailscale serve --bg http://localhost:7682
   ```
   It prints the address to open on your phone, `https://<computer>.<tailnet>.ts.net`. The first time, Tailscale may ask you to turn on HTTPS certificates.

Both devices must be signed into the same Tailscale account. No port forwarding or firewall rules needed, and the certificate is Tailscale's.

**Another VPN** works too: set `UPTELIER_HOST` to this computer's address on it, and open `http://<that address>:7682`. Everyone on that VPN can then open your terminals, because the check of who you are (`UPTELIER_REQUIRE_TS_USER`) needs `tailscale serve`.

## Setup

```bash
git clone git@github.com:gchen19/uptelier.git
cd uptelier
npm run setup
```

This installs dependencies and installs a service for auto-start on login (LaunchAgent on macOS, systemd user service on Linux). On **Windows**, use `scripts\install-service.ps1` instead — natively with `-Native`, or run setup inside WSL first for the in-distro path — see [Windows](windows.md).

Or step by step:

```bash
npm install
bash scripts/install-service.sh  # auto-detects macOS vs Linux
```

On macOS, Linux and in WSL this also adds a hook to Claude Code's settings (`~/.claude/settings.json`; the old file is kept as `settings.json.bak`). It tells Uptelier which worktree an agent is working in, for the [file browser](files.md#file-browser-). `npm run install-claude-hook` adds only that.

### Starting the service

**macOS:**
```bash
launchctl load ~/Library/LaunchAgents/com.uptelier.plist
```

**Linux:**
```bash
systemctl --user start uptelier
```

Restarting the service leaves your terminals running. If you installed it before that was so, run `npm run install-systemd` once more before the next restart.

**Windows (native or WSL2):** from PowerShell on the host —
```powershell
Start-ScheduledTask -TaskName Uptelier
```

If something doesn't start, `npm run doctor` (macOS, Linux, WSL) checks for tmux, node, node-pty and the rest, and says what is missing. For the log on Windows see [Windows runner](deployment.md#windows-runner-deploy-win).

After an update on the `native` engine, `uptel upgrade` moves the terminal service (upteld) to the new version. It waits until every terminal is closed; `--now` ends them.

## Usage

```bash
uptelier-start    # start the dashboard
uptelier-stop     # stop it
uptelier-restart  # restart
```

These come from the shell helpers below: copy them from `bashrc.example` (on Linux, uncomment its Linux lines and remove the macOS ones), or load the PowerShell profile.

Then open `http://localhost:7682`, or the `tailscale serve` address from a phone (see [Setting up Tailscale](#setting-up-tailscale)).

### Bash helpers

See [`bashrc.example`](../bashrc.example) for a complete set of shell functions that wrap `claude`, `agy`, `opencode`, `gemini`, and `copilot` to run inside tmux hub sessions, with `uptelier-start`/`uptelier-stop`/`uptelier-restart` helpers for both macOS and Linux. `claude-ls` and `claude-attach` (and the same for the others) list and open what runs there, `ai-code-ls` lists all of it. Copy what you need into your `~/.bashrc`.

On the `native` engine the terminals are not tmux's: set `UPTELIER_DIR` to your checkout before the last section of that file, and the same names go through [`uptel run`](#how-the-wrappers-work) instead, whichever engine Uptelier uses.

### PowerShell (native Windows)

[`profile.example.ps1`](../profile.example.ps1) does the same for `claude`, `agy`, `codex`, `copilot`, `opencode`, `gemini`, `qwen` and `crush`: started at your PowerShell prompt, an agent opens in an Uptelier terminal, attached where you typed it, and is on your phone too. It also has `uptel`, `uptelier-start`/`uptelier-stop`/`uptelier-restart` and `ai-code-ls`. Load it from your profile (`notepad $PROFILE`); the live checkout keeps it current:

```powershell
. "$HOME\uptelier-live\profile.example.ps1"
```

With `UPTELIER_ENGINE=tmux` set `UPTELIER_TMUX` to the same `tmux.exe` in your `$PROFILE` and the service's `.env`; the wrappers then drive that.

### Command Prompt

[`profile.example.cmd`](../profile.example.cmd) does it for `cmd.exe`, with macros. Run it in an open Command Prompt, or start one with it, for example as the command line of a Windows Terminal profile:

```bat
cmd /k "%USERPROFILE%\uptelier-live\profile.example.cmd"
```

### How the wrappers work

They call `uptel run claude …`. It opens a window in the folder you are in, with the shell and the environment you typed it in, starts the agent there, and attaches. On the `native` engine it starts Uptelier's terminal service (upteld) first if it isn't running; on `tmux` the window is a tmux one with tmux's own shell and environment. Ctrl-B d detaches and the agent keeps running; `uptel attach claude-hub:0` goes back to it. When the agent ends you are in that window's shell: `exit` closes it.

The window goes to the agent's own hub session (`claude-hub`, `agy-hub`, …) if `TMUX_SESSIONS` has one, else to the first session there: by default `codex`, `qwen` and `crush` are in `claude-hub`. `uptel run -d claude` opens it without attaching. On the `native` engine `--shell PROGRAM` picks the shell.

An agent runs right where you typed it, as without a wrapper, when a terminal of its own makes no sense: it prints and ends (`claude -p "…"`, `claude mcp list`), something is piped in or out, you are in VS Code's terminal, in tmux or in an Uptelier terminal already, or no window can be opened. `UPTELIER_RUN=0` turns the wrappers off for a shell.

You don't need this for the dashboard itself — tapping **+** in the web app creates and launches agents server-side regardless. It only matters for surfacing agents you start from your own terminal.

## Default workspace

Sessions and windows you create from the web app (the **+** button, or `POST /api/session/:session`) open in a configurable working directory instead of dropping you at the root of your home folder. `$HOME` is a cluttered, somewhat unsafe place to land an agent — a dedicated workspace is a friendlier, safer starting point.

Set `UPTELIER_SESSION_CWD` to the directory new sessions should start in:

```bash
# .env
UPTELIER_SESSION_CWD=/home/you/workspace
```

New terminals begin there, on every engine. The New terminal sheet lets you pick another folder, and starts with the one that device used last; the default is the first of its suggestions. Without `UPTELIER_SESSION_CWD` that is your home folder (`/` if there is none) — existing setups behave exactly as before until you opt in. This affects only **new** sessions started through uptelier; attaching to an already-running window leaves its directory untouched.

## Coming from Hearthbay

Uptelier used to be called Hearthbay, with a `hearth` command and a `hearthd` daemon. An install from then needs no changes:

| Before | Now | What happens to the old one |
|---|---|---|
| `hearth` | `uptel` | Still works |
| `hearthd` | `upteld` | One that is running stays in use, with its terminals, until `uptel upgrade` |
| `HEARTHBAY_*`, `HEARTHD_*`, `HEARTH_WINDOW` | `UPTELIER_*`, `UPTELD_*`, `UPTEL_WINDOW` | Still read, in `.env` and in the environment. If both are set, the new one wins |
| `~/.hearthbay` | `~/.uptelier` | Used as long as it is there, also next to a `~/.uptelier`, unless it is a link to that. Where the docs say `~/.uptelier`, read `~/.hearthbay` |
| `hearth-start`, `-stop`, `-restart` | `uptelier-start`, `-stop`, `-restart` | PowerShell has both. In bash and zsh you keep the ones you copied until you copy the new [`bashrc.example`](../bashrc.example) |
| `hearthbay_floorplan` | `uptelier_floorplan` | Still works, and files it wrote still open |

Themes, macros and other choices saved in the browser are copied the first time the new page loads.

The folders and the service keep their old names on a machine that has them, and deploys find them there. To move a machine over:

1. Stop Uptelier and, on the native engine, its daemon: `uptel stop` ends the terminals in it.
2. Rename the folders: `~/hearthbay-live` to `~/uptelier-live`, `~/.hearthbay` to `~/.uptelier`, and your own checkout. A checkout with worktrees needs `git worktree repair <each worktree>` afterwards. Whatever still asks for an old path, such as an agent that is running, can have a link there: `ln -s uptelier-live ~/hearthbay-live`.
3. Run the installer of [your system](#starting-the-service) from the renamed folder. It replaces the old service (`hearthbay.service`, `com.hearthbay` or the `Hearthbay` task) with `uptelier.service`, `com.uptelier` or `Uptelier`.
4. In `.env`, `HEARTHBAY_` can become `UPTELIER_`. Do this only where nothing from before the rename will run: an older version does not know the new names, and without `HEARTHBAY_REQUIRE_TS_USER` and `HEARTHBAY_HOST` it lets everybody in.

A linked `~/.hearthbay` has the same catch: a version from before the rename hides only the old name in its file browser. Give it `FILEBROWSER_DENY=.uptelier`.

Still under their old names: the `Hearthd` task, `%ProgramFiles%\Hearthbay` (administrator terminals), and the names in the daemon's protocol and record files.

## Install on iPhone as a PWA (optional)

iOS Safari can install Uptelier to your home screen as a standalone app — no URL bar, themed status bar, its own icon in the app switcher. It uses the manifest + service worker that ship with the dashboard; nothing extra to enable on the server side.

The one prerequisite is **HTTPS**. iOS will not install a PWA served over plain HTTP, even on the LAN. The easiest path is `tailscale serve`, which fronts your local port with a valid Tailscale-issued TLS cert that iOS already trusts. No reverse proxy, no Let's Encrypt, no domain.

1. **Enable HTTPS in your tailnet** (one-time): visit the [DNS page in the Tailscale admin](https://login.tailscale.com/admin/dns) and toggle *HTTPS Certificates* on if it isn't already.

2. **Reverse-proxy Uptelier over HTTPS:**
   ```bash
   sudo tailscale serve --bg http://localhost:7682
   ```
   This binds 443 on your device and forwards to the local Uptelier server. The resulting URL is your device's MagicDNS name on `*.ts.net` — e.g. `https://your-host.tailXXXX.ts.net`. Find it with `tailscale status --json | grep DNSName`. The site is only reachable from devices on your tailnet, not the public internet.

3. **Open in Safari on your iPhone** — **must be Safari**, not Brave or Chrome. Apple only exposes the install affordance through Safari; the others can browse PWAs but can't install them.

4. **Add to Home Screen:**
   - Tap **Share** (square with up arrow, bottom toolbar)
   - Scroll past the contacts row → **Add to Home Screen**
   - Confirm the name (Uptelier) and tap **Add**

5. **Launch from the home screen.** The icon opens in standalone mode.

To undo the HTTPS serve:
```bash
sudo tailscale serve --https=443 off
```

**Notes:**

- iOS treats the installed PWA as a separate browser context from Safari — cookies and localStorage don't sync. (Uptelier has no login flow today, so this doesn't affect anything yet.)
- If the top of the installed app looks blurred, or there is an empty strip below it (iOS 26 and later), it was added while Uptelier still drew under the status bar, and iOS keeps to that. Remove it from the home screen and add it again from a new Safari tab; **Settings** in such an app says so at the top. That resets what the app remembers on the phone: appearance, drafts, notifications. Terminals are not affected.
- After an update the installed app reloads when you come back to it. While you are writing something, a dialog is open or a picture is being sent, it waits until that is done.
- **Settings** names the version at the top, and at the bottom the machine, folder, branch and port it runs from. An app that shows an older version than you expect, or none, is opened at the address of another copy.
- iOS keyboard handling in standalone mode is subtly different from a Safari tab. If the keybar position regresses in standalone mode, that's the cause and it's solvable.
- The service worker uses `skipWaiting` + `clients.claim`, so the installed app picks up a changed one on its next launch. It keeps no copy of the app: the page is checked with the server each time it is opened. No app-store updates.
- Push notifications need iOS 16.4+ *and* require the PWA to be installed. They are off until you set `PUSH_ENABLED=1` in `.env`; then turn them on in the installed app under **Settings → Notifications**. More in [notifications.md](notifications.md), the design in [push.md](../push.md).

The PWA scaffolding lives in `public/manifest.webmanifest`, `public/sw.js`, `public/offline.html`, and `public/icons/`. The icons are drawn from [`brand/`](../brand/README.md) by `node scripts/generate-icons.js`. Design rationale and trade-offs in [pwa.md](../pwa.md).

### A color for each computer

With Uptelier on several computers, their apps look the same on the phone. Give each its own icon color: open that computer's Uptelier, then **Settings → Icon color**. There are ten. The color shows on the app's icon, the browser tab, notifications, and the mark above the list, on every device that opens that computer.

Choose the color before you add the app to an iPhone or iPad. They keep the icon from that moment, so a later change needs the app added again. The newly added app starts fresh: turn on notifications in it again and set the theme, then remove the old one. Android and computers take the new icon by themselves; Chrome looks about once a day and may ask first.

The choice is in `icon-color.json` in `~/.uptelier`.
