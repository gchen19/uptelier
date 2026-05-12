# claude-dash

Mobile-friendly web dashboard for managing Claude Code tmux sessions. Monitor multiple sessions, see bell alerts, and respond from your phone.

Built for accessing [Claude Code](https://docs.anthropic.com/en/docs/claude-code) tmux sessions remotely over [Tailscale](https://tailscale.com/).

## Features

- **Session list** — shows all `claude-hub`, `claude-yolo-hub`, `gemini-hub`, and `copilot-hub` tmux windows, auto-refreshes every 3s
- **Bell alerts** — windows with pending bells are highlighted red (pulsing)
- **Terminal access** — tap a session to open a full terminal via [ttyd](https://github.com/nicedining/ttyd)
- **Create sessions** — tap + to create a new named session, with the option to start claude immediately or drop into bash first
- **Kill sessions** — swipe left on a session card to reveal a kill button
- **Touch scrolling** — swipe to scroll through terminal history (enters tmux copy-mode automatically, tap to exit)
- **Mobile keybar** — floating bar exposes the keys mobile soft keyboards don't have: Esc, Tab, arrows, Ctrl/Shift modifiers, Esc², Home/End/Del, and the readline chords Claude/Gemini/Copilot TUIs rely on
- **Keyboard-aware layout** — keybar auto-pins above the soft keyboard via `visualViewport`, with a `blur`/`focus` fallback for browsers where the signal isn't reliable; terminal auto-shrinks so the TUI prompt stays visible above the bar
- **Haptic feedback** — each keybar tap vibrates briefly on Android (no-op on iOS)
- **Mobile-optimized** — large touch targets, dark theme, pinch/zoom disabled
- **Scroll buttons** — hold-to-repeat up/down buttons in the header as a fallback
- **Cross-platform** — macOS (launchctl) and Linux (systemd)

## Architecture

```
┌─────────────────────────────────────────┐
│  Express server (:7682)                 │
│  ├── GET  /                   Dashboard │
│  ├── GET  /api/windows        List tmux │
│  ├── POST /api/terminal/:s/:i Spawn     │
│  ├── POST /api/action/:s/:i/… Key/Scroll│
│  ├── POST /api/key/:s/:i      Chord seq │
│  ├── GET  /api/reload-events  Dev SSE   │
│  └── /term/:port/*            Proxy ──────► ttyd (:7690+, localhost only)
│                                         │     └── tmux attach-session
└─────────────────────────────────────────┘
```

- Per-session ttyd instances are spawned on demand (ports 7690+) and proxied through the main server — single port exposure
- Touch overlay on the dashboard intercepts swipe gestures and sends scroll commands via the tmux API
- The keybar routes taps to either `/api/action/:s/:i/key-*` (single keys via `ALLOWED_ACTIONS`) or `/api/key/:s/:i` (chord sequences like `S-Tab`, `C-r`, `Escape Escape` — token-allowlisted)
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

See [`bashrc.example`](bashrc.example) for a complete set of shell functions that wrap `claude`, `gemini`, and `copilot` to run inside tmux hub sessions, with `dash-start`/`dash-stop`/`dash-restart` helpers for both macOS and Linux. Copy what you need into your `~/.bashrc`.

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
| `TMUX_SESSIONS` | `claude-hub,claude-yolo-hub,gemini-hub,copilot-hub` | Comma-separated tmux session names to monitor |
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

### Mobile keybar

A floating bar inside each session view exposes keys the OS soft keyboard doesn't have. A ⌨ FAB sits in the bottom-right by default; tap to expand. It also auto-expands when you tap inside the terminal (keyboard is about to open).

```
Row 1: Esc | Tab | ↵ | Esc² | Ctrl | Shift
Row 2: ↑ | ↓ | ← | → | ^C | ⋯ | ×
Row 3 (⋯ toggles):  Home | End | Del | ⌃W | ⌃U | ⌃K
```

- **`Esc²`** sends two Escape keys back-to-back — Claude's conversation rewind menu
- **`^C`** is `Ctrl+C` (orange to flag it)
- **`Ctrl` / `Shift`** are sticky-key toggles: tap once to **arm** (applies to the next key, then disarms), tap twice to **lock** until tapped again. Combined with another key on the bar, they send the chord (e.g. `Shift` armed + `Tab` → `S-Tab` cycles plan mode in Claude)
- **Arrows** have hold-to-repeat — useful for paging through pickers
- **`⋯`** reveals the text-editing row (Home / End / Del / ⌃W del-word / ⌃U clear / ⌃K kill-to-eol)
- **`×`** dismisses the bar back to the FAB
- Modifier state, edit-palette state, and keyboard position are all reflected in the terminal's height — the iframe shrinks so the TUI prompt stays visible just above the bar

## Development

```bash
npm run screenshot     # capture iPhone-emulated PNGs of every keybar state → screenshots/
npm run e2e            # smoke + key-endpoint assertions (Playwright)
```

The e2e suite covers the UI (list view, swipe-to-delete, session view), every `key-*` endpoint, the chord-endpoint allowlist (including malicious-input rejection), and round-trips for `Ctrl+C` / `Ctrl+R` / `Ctrl+W` against a throwaway tmux window that's killed on exit.

When the server is running, any save under `public/` is fanned out to connected browsers as an SSE event — they reload automatically. No bundler.

The full design history — the four phases the keybar shipped in, what's currently in the Phase 4 backlog (iframe bootstrap, snippet macros, customizable layout, per-session prefs) — lives in [phases.md](phases.md).

## License

[MIT](LICENSE)
