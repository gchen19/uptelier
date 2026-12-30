# Every feature

The full list. The [README](../README.md) has the short version.

- **Session list** — shows the windows of every hub (`claude-hub`, `agy-hub`, `gemini-hub`, `copilot-hub`, `opencode-hub`), auto-refreshes every 3s
- **What each agent is on** — a row is named by its topic: the name Claude Code and its desktop app show for the session, renames included, or else the terminal's own title — see [What a terminal is called](terminals.md#what-a-terminal-is-called)
- **Sections by project** — the list is split by repository, a repo's worktrees together. Tap a header to collapse it; it still shows when something in it needs you — see [How the list is sorted](terminals.md#how-the-list-is-sorted)
- **Bell alerts** — windows with pending bells are highlighted red (pulsing)
- **Terminal access** — tap a session to open a full terminal: a first-party [xterm.js](https://xtermjs.org/) client streamed over a node-pty WebSocket bridge (no iframe, no ttyd in the loop). A legacy [ttyd](https://github.com/nicedining/ttyd) fallback is available via `UPTELIER_TERM=ttyd`
- **New terminals** — tap +, name it, pick the folder and the shell (PowerShell, PowerShell 7, cmd, Git Bash, a WSL distro; zsh, bash, fish…) and start an agent or a plain shell. It opens right away. In a window under 80 columns, PowerShell lists folders and processes in a narrow layout: its own leaves the names out
- **Administrator terminals** (Windows, opt-in) — an elevated PowerShell from the phone, behind a passphrase — see [Administrator terminals](windows.md#administrator-terminals-windows)
- **Phone and desk** — every terminal can be opened at the computer or on another device, and a Claude conversation started at the desk can be continued on the phone — see [Moving between devices](terminals.md#moving-between-devices)
- **Files between sessions** — `node bin/handoff send` and `receive` pass files to an agent on another machine through the repository's remote, and **Name and details** shows the session ID to tell it — see [Handing files over](handoff.md)
- **Kill sessions** — swipe left on a session card to reveal a kill button
- **Touch scrolling** — swipe to scroll through terminal history (enters tmux copy-mode automatically, tap to exit)
- **Mobile keybar** — floating bar exposes the keys mobile soft keyboards don't have: Esc, Tab, arrows, Ctrl/Shift modifiers, Esc², Home/End/Del, and the readline chords Claude/Gemini/Copilot TUIs rely on
- **Snippet macros** — one-tap inserts of `/plan`, `/clear`, `/compact`, `/think`, plus custom snippets you save yourself (e.g. `think hard about ` as a prefix)
- **Speak a message** (optional) — a microphone beside Send, in Ask, and beside the names of terminals; your own computer writes down what you say, and you check it before it goes to the agent. Choose a speech model in Settings: each shows its download, its memory and how many words it got wrong — see [Speaking](speech.md)
- **Image upload** — 📎 button opens the native picker (camera + gallery on mobile), uploads the file, and drops its absolute path on the prompt for Claude/Gemini/Copilot to read
- **File browser** — 📁 button opens a read-only browser rooted at the agent's working directory, with a button for the files that **changed last**. When the agent is working in a **git worktree**, a root switcher lets you browse it too, labelled with which window's agent owns it — see [File browser](files.md#file-browser-) below
- **File viewers** — tap a file to look at it on the phone, nothing is uploaded anywhere: meshes, STEP and FreeCAD models, DXF drawings, G-code, KiCad and Gerber, chip layouts, waveforms, netlists, S-parameters, PDFs, Office files, tables, Markdown, notebooks, video. The table is [below](files.md#what-opens)
- **Ask the agent about what you see** — every viewer has an **Ask** button: draw on a picture of the view, write "make this 5 mm longer", and it goes to the agent with the file's path and what was on screen. When the file changes, the open view updates and stays where it was
- **Signing in to other services** — when a program such as `aws login` or `gh auth login` waits for a sign-in in a browser, a card shows the site, the code to type or a field for the one to paste. Where the page would go back to `127.0.0.1` on the computer, which a phone can't reach, you paste its address and Uptelier passes it on — see [Signing in to other services](phone.md#signing-in-to-other-services)
- **Files an agent mentions** — a file or folder named in a message or in the terminal is a link: tap it and see the part, the board or the page — see [Files an agent mentions](files.md#files-an-agent-mentions)
- **Git review** — when that directory is a git repo, a branch button in the file browser shows how many files changed; tap it for the changed-file list, tap a file for its **colored diff**. Review what an agent actually did from a phone instead of dropping into the terminal. Read-only — no staging, committing or discarding
- **Turn the phone sideways for a viewer** — the app is portrait-locked because a soft keyboard plus the keybar leave no room for a *terminal*, but a file-browser viewer has neither: the image, source, page and git-diff overlays and all the viewers take landscape, so a board, schematic or wide diff line gets the aspect it's drawn for instead of a letterboxed strip
- **Customizable layout** — settings drawer hides any keys you don't use; preferences save **per session** so claude/gemini/copilot can each have their own layout
- **Keyboard-aware layout** — keybar auto-pins above the soft keyboard via the iframe's own `visualViewport` (reported up via `postMessage`), with parent-side `visualViewport` and `keydown` fallbacks; terminal auto-shrinks so the TUI prompt stays visible above the bar; manual "pin high" toggle as an escape hatch when auto-tracking misbehaves
- **Haptic feedback** — each keybar tap vibrates briefly on Android (no-op on iOS)
- **Mobile-optimized** — large touch targets, dark theme, pinch/zoom disabled
- **Scroll buttons** — hold-to-repeat up/down buttons in the header as a fallback
- **Install as a PWA** — Safari's *Add to Home Screen* turns Uptelier into a standalone app (no URL bar, themed status bar, own icon) — see [Install on iPhone as a PWA](setup.md#install-on-iphone-as-a-pwa-optional)
- **A color for each computer** — with Uptelier on several, each gets its own icon color, in the app icon, the browser tab, notifications and the mark above the list — see [A color for each computer](setup.md#a-color-for-each-computer)
- **Cross-platform** — macOS (launchctl), Linux (systemd), and Windows (logon Scheduled Task) either natively on Uptelier's own `native` engine or via WSL2 — see [Windows](windows.md)
