# claude-dash

Mobile-friendly web dashboard for managing Claude Code tmux sessions. Monitor multiple sessions, see bell alerts, and respond from your phone.

Built for accessing [Claude Code](https://docs.anthropic.com/en/docs/claude-code) tmux sessions remotely over [Tailscale](https://tailscale.com/).

## Features

- **Session list** — shows all `claude-hub` and `claude-yolo-hub` tmux windows, auto-refreshes every 3s
- **Bell alerts** — windows with pending bells are highlighted red (pulsing)
- **Terminal access** — tap a session to open a full terminal via [ttyd](https://github.com/nicedining/ttyd)
- **Create sessions** — tap + to create a new named session, with the option to start claude immediately or drop into bash first
- **Kill sessions** — swipe left on a session card to reveal a kill button
- **Touch scrolling** — swipe to scroll through terminal history (enters tmux copy-mode automatically, tap to exit)
- **Mobile-optimized** — large touch targets, dark theme, no Ctrl keys needed, pinch/zoom disabled
- **Scroll buttons** — hold-to-repeat up/down buttons as a fallback
- **Cross-platform** — macOS (launchctl) and Linux (systemd)

## Architecture

```
┌─────────────────────────────────────────┐
│  Express server (:7682)                 │
│  ├── GET  /                   Dashboard │
│  ├── GET  /api/windows        List tmux │
│  ├── POST /api/terminal/:s/:i Spawn     │
│  ├── POST /api/action/:s/:i/… Scroll    │
│  └── /term/:port/*            Proxy ──────► ttyd (:7690+, localhost only)
│                                         │     └── tmux attach-session
└─────────────────────────────────────────┘
```

- Per-session ttyd instances are spawned on demand (ports 7690+) and proxied through the main server — single port exposure
- Touch overlay on the dashboard intercepts swipe gestures and sends scroll commands via the tmux API
- Tap passes through to the terminal iframe for keyboard input

## Requirements

- macOS or Linux (Ubuntu/Debian)
- [Node.js](https://nodejs.org/) 18+
- [tmux](https://github.com/tmux/tmux)
- [ttyd](https://github.com/nicedining/ttyd)
- [Tailscale](https://tailscale.com/) (for remote/phone access)

### Installing dependencies

**macOS:**
```bash
brew install tmux ttyd node tailscale
```

**Ubuntu/Debian:**
```bash
sudo apt install tmux ttyd
curl -fsSL https://deb.nodesource.com/setup_lts.x | sudo -E bash -
sudo apt install -y nodejs
curl -fsSL https://tailscale.com/install.sh | sh
```

### Setting up Tailscale

Tailscale creates a private network between your devices so you can access the dashboard from your phone without exposing it to the internet.

1. **Create an account** at [tailscale.com](https://tailscale.com/) (free for personal use)

2. **Start and authenticate on your server (macOS or Linux):**
   ```bash
   sudo tailscale up
   ```
   This opens a browser to log in. Once authenticated, note your Tailscale IP:
   ```bash
   tailscale ip -4
   ```

3. **Install on your phone:**
   - iOS: [Tailscale on App Store](https://apps.apple.com/app/tailscale/id1470499037)
   - Android: [Tailscale on Play Store](https://play.google.com/store/apps/details?id=com.tailscale.ipn)

   Log in with the same account.

4. **Access the dashboard** from your phone at `http://<tailscale-ip>:7682`

Both devices must be signed into the same Tailscale account. No port forwarding, firewall rules, or SSL certificates needed — Tailscale handles it all.

## Setup

```bash
git clone git@github.com:gchen19/claude-dash.git
cd claude-dash
npm run setup
```

This installs dependencies, builds the custom ttyd page (with touch-scroll support), and installs a service for auto-start on login (LaunchAgent on macOS, systemd user service on Linux).

Or step by step:

```bash
npm install
npm run build-ttyd
bash scripts/install-service.sh  # auto-detects macOS vs Linux
```

### Starting the service

**macOS:**
```bash
launchctl load ~/Library/LaunchAgents/com.claude-dash.plist
```

**Linux:**
```bash
systemctl --user start claude-dash
```

## Usage

```bash
dash-start    # start the dashboard
dash-stop     # stop it
dash-restart  # restart
```

Then open `http://localhost:7682` (or your Tailscale IP from a phone).

### Bash helpers

Add to your `.bashrc`:

**macOS:**
```bash
dash-start() { launchctl load ~/Library/LaunchAgents/com.claude-dash.plist 2>/dev/null && echo "claude-dash started on port 7682"; }
dash-stop() { launchctl unload ~/Library/LaunchAgents/com.claude-dash.plist 2>/dev/null && echo "claude-dash stopped"; }
dash-restart() { dash-stop; sleep 1; dash-start; }
```

**Linux:**
```bash
dash-start() { systemctl --user start claude-dash && echo "claude-dash started on port 7682"; }
dash-stop() { systemctl --user stop claude-dash && echo "claude-dash stopped"; }
dash-restart() { systemctl --user restart claude-dash && echo "claude-dash restarted"; }
dash-logs() { journalctl --user -u claude-dash -f; }
```

## Bell alerts

For the red pulsing bell alerts to work, Claude Code must be configured to send a terminal bell character when it's waiting for permission:

```bash
claude config set preferredNotifChannel terminal_bell
```

Or manually add to `~/.claude.json`:

```json
{
  "preferredNotifChannel": "terminal_bell"
}
```

No restart needed — running Claude sessions pick this up immediately.

**How it works:** On headless Linux servers, tmux doesn't track bell flags without an attached client. claude-dash automatically creates a hidden sentinel tmux session (grouped with each monitored session) and attaches a background client to it. This ensures `window_bell_flag` is set on all real windows when a bell fires.

## Configuration

Copy `.env.example` to `.env` and adjust as needed. All values have sensible defaults.

| Variable | Default | Description |
|---|---|---|
| `CLAUDE_DASH_PORT` | `7682` | Dashboard server port |
| `TTYD_PATH` | auto-detected | Path to ttyd binary |
| `TMUX_SESSIONS` | `claude-hub,claude-yolo-hub` | Comma-separated tmux session names to monitor |
| `TTYD_PORT_RANGE_START` | `7690` | First port for per-session ttyd instances |
| `TTYD_FONT_SIZE` | `14` | Terminal font size (tune for your phone) |
| `TTYD_CUSTOM_INDEX` | `./ttyd-touch.html` | Custom ttyd HTML with touch support |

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

## License

ISC
