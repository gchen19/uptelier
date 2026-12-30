# Configuration

Copy `.env.example` to `.env` and adjust as needed. All values have sensible defaults.

| Variable | Default | Description |
|---|---|---|
| `HEARTHBAY_PORT` | `7682` | Dashboard server port |
| `HEARTHBAY_TERM` | `native` | Terminal backend: `native` (first-party xterm.js + node-pty WebSocket) or `ttyd` (legacy proxied-iframe fallback) |
| `HEARTHBAY_ENGINE` | `native` on Windows, else `tmux` | Terminal engine: `tmux`, `native` (alias `hearthd`; Hearthbay's own pass-through session daemon, on any OS — see [Native Windows engines](windows.md#native-windows-engines)), or `wsl` (native Windows server driving a real Linux tmux inside WSL2). `zellij` was removed: the server refuses to start with it |
| `HEARTHBAY_SHELLS` | — | JSON merged over the shells found on the machine: `{"id": {"label", "cmd", "args"}}` adds or changes one, `{"cmd": {"cmd": null}}` hides one. See [Shells](windows.md#shells) |
| `HEARTHBAY_ADMIN` | on when installed | `0` hides administrator terminals from the app. See [Administrator terminals](windows.md#administrator-terminals-windows) |
| `HEARTHBAY_BROWSER_HOOK` | (off) | `1` = in terminals opened from then on, a program that starts a browser also hands its sign-in page to the sign-in card. Not on Windows. See [Sign-in pages through `$BROWSER`](#sign-in-pages-through-browser) |
| `HEARTHBAY_PUBLIC_URL` | — | The address other devices use, for links and QR codes when the page itself is open as `localhost` |
| `HEARTHBAY_HEARTHD_SHELL` | `powershell.exe`, or `$SHELL` | Default program a new window runs under `HEARTHBAY_ENGINE=native`, e.g. `powershell`, `pwsh`, `cmd.exe` or a full path. PowerShell gets `-NoLogo` |
| `HEARTHBAY_HEARTHD_NS` | `HEARTHD_NS`, else `default` | hearthd namespace (one daemon and pipe per namespace). Give a staging server its own so it never shares windows with production; set `HEARTHD_NS` to the same value for the `hearth` CLI |
| `HEARTHBAY_HEARTHD_SCROLLBACK` | `5000` | Lines of history hearthd keeps per terminal (about 2 MB per 1000 lines once full). Applies when the daemon next starts |
| `HEARTHBAY_HEARTHD_ATTACH_SCROLLBACK` | `1000` | Lines of history a browser gets when it attaches under `HEARTHBAY_ENGINE=native`, so it can scroll back past the screen it opened on |
| `HEARTHBAY_WSL_DISTRO` | WSL default | Distro for `HEARTHBAY_ENGINE=wsl` (e.g. `Ubuntu`) |
| `HEARTHBAY_CONPTY_DLL` | by program (Windows) | Which Windows console (ConPTY) terminals run on. Unset: shells on the system's, which draws the screen again after a resize; a program started directly (`hearth new claude`) on the one node-pty ships (`conpty.dll` + `OpenConsole.exe`), which passes on what the program sets before its first text. `0`: the system's for everything. `1`: the shipped one for everything. Applies when the daemon next starts. Ignored off Windows |
| `TMUX_SESSIONS` | `claude-hub,agy-hub,gemini-hub,copilot-hub,opencode-hub` | Comma-separated hub session names to monitor (any engine) |
| `TTYD_PATH` | auto-detected | Path to ttyd binary (ttyd fallback only) |
| `TTYD_PORT_RANGE_START` | `7690` | First port for per-session ttyd instances (ttyd fallback only) |
| `TTYD_FONT_SIZE` | `14` | Terminal font size, tune for your phone (ttyd fallback only) |
| `HEARTHBAY_SESSION_CWD` | `$HOME` | Working directory new sessions/windows start in — see [Default workspace](setup.md#default-workspace) |
| `HEARTHBAY_HOST` | `127.0.0.1` | Bind interface. The default = only this computer, and other devices via `tailscale serve` (recommended); `tailscale` = bind the Tailscale IP; an address = that network; `0.0.0.0` = every network, LAN and Wi-Fi included. See [Security](../README.md#security) |
| `HEARTHBAY_REQUIRE_TS_USER` | (empty) | Require this tailnet login's `Tailscale-User-Login` header on every request + the terminal WS. See [Security](../README.md#security) |
| `HEARTHBAY_ALLOWED_HOSTS` | (auto) | Extra Host/Origin allowlist entries (CSV): `name`, `name:port` or a full origin; `*` disables validation. See [Security](../README.md#security) |
| `HEARTHBAY_RUN` | `1` | In a shell, not `.env`: `0` makes the [agent wrappers](setup.md#how-the-wrappers-work) start agents without a Hearthbay terminal |
| `HEARTHBAY_USAGE` | `1` | `0`: the New terminal sheet doesn't ask the agents how much of their plan is left — see [What is left of the plan](agents.md#what-is-left-of-the-plan) |
| `HEARTHBAY_SPEECH` | `1` | `0`: no [speaking of messages](speech.md): nothing about it in Settings, no microphone |
| `HEARTHBAY_AGENTS_FILE` | `~/.hearthbay/agents.json` | Custom AI coding CLIs for the phone chat view — see [Custom agents](agents.md) |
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
| `HEARTHBAY_PREVIEW_NETWORK` | `0` | `1` lets previewed HTML pages use the network. By default they reach only their own files and the common library CDNs (limits: [security.md](../security.md)) |
| `FILEBROWSER_GIT` | `1` | Set `0` to disable the git review surface (`/api/git/*` → `503`) |
| `FILEBROWSER_DIFF_MAX` | `1048576` (1 MiB) | Per-file diff cap; larger diffs come back clipped on a line boundary and flagged `truncated` |
| `FILEBROWSER_WORKTREES` | `1` | Offer the repo's git worktrees as extra browse roots; `0` confines to the terminal cwd |

## Sign-in pages through `$BROWSER`

The [sign-in card](phone.md#the-sign-in-card) reads the screen, and that can go wrong. Many programs also hand their page to the browser named in `$BROWSER`. With `HEARTHBAY_BROWSER_HOOK=1`, terminals opened from then on have a small script of Hearthbay there, and the card gets the exact address, also when nothing is printed. An address on the screen still goes first.

- **The browser at the desk opens as before:** the `$BROWSER` you had, else the system's opener if there is a display. That is so when you start the sign-in from the phone, too. One that fails is followed by the next, and in the end by the system's; a program that starts `$BROWSER` itself may so open a page twice, if your browser reports an error although it opened. If you press `^C` while your browser starts, the page may have opened already; it isn't opened a second time. What a browser prints is shown in the terminal, and nowhere if the program reads it. Text browsers (`w3m`, `lynx`) get the terminal; a script of your own around one gets no keys.
- **Without a browser the program is told so**, as it would be without this, and shows its address or another way. The card has the page all the same. Only a program that merely asks whether there is a browser (Python's `webbrowser.get()`) now finds one.
- **It also works while Hearthbay is stopped.** If the `node` that Hearthbay ran with is gone, after an update, your browser still opens, but there is no card until Hearthbay has been started again. An entry of `$BROWSER` that has options with quotes or backslashes is skipped then.
- **Only sign-in pages are kept**, one per terminal, in a file only you can read (`~/.hearthbay/agent-sessions/browser/`). It is not used after 10 minutes, and removed within a minute after that or when the terminal is closed, as long as Hearthbay runs; else at its next start. Nothing opens on the phone by itself.
- **On a computer you share** the address (not the code) is on a command line for a moment, which other users can read, as with any browser started that way. Leave the option off there; see [security.md](../security.md#passing-on-a-sign-in).
- **New terminals only.** Not terminals that are already open, windows you make in tmux yourself, agents started at the computer with `hearth run`, or administrator terminals. The same when you switch it off: terminals opened before keep the script, which goes on writing its file, but Hearthbay no longer shows it, only removes it. Your browser opens as ever.
- **Programs inside a tmux or `script` of their own:** one on another terminal inside the window counts as the window's. Where Hearthbay's terminals are tmux windows, a second tmux inside a window doesn't; its programs get no card this way.
- **A shell profile that sets `BROWSER` wins**; then this does nothing.
- **tmux** needs 3.0, and 3.2 for the first terminal of a session. With an older one the terminal opens without it.
- **Not on Windows.** The server's log says "Browser hook: off" and why; the same if the path of the command has a space or a colon in it.

Which programs call `$BROWSER`, tried on Linux without a display, with a script in place of the browser and without finishing a sign-in:

| Program | Calls it | What it gives |
|---|---|---|
| AWS CLI 2.36.33, `aws login` | yes | the address it prints |
| Claude Code 2.1.358, `claude auth login` | yes | another address than it prints: this one goes back to the computer |
| Codex 0.180.0, `codex login` | yes | the address it prints |
| GitHub CLI 2.45.0, `gh auth login` | after Enter | the page, without the code |
| Copilot CLI 1.0.24, `copilot login` | yes | the page, without the code |
| npm 11.19.1, `npm login` | yes | a page that is not recognized as a sign-in, so there is no card. The link on the screen is there |
| Gemini CLI 0.37.1 | no | |
| `gcloud`, `az`, `wrangler` | not tried | |

A page without its code gets a card only if the code can be read on the screen.
