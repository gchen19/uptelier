# Windows

Windows has two supported paths; both end with Tailscale serving the dashboard from the host:

- **Native** — `node server.js` runs directly on Windows, driving sessions on Uptelier's own `native` engine (the upteld session daemon). No WSL distro to keep alive and no multiplexer to install; agents run as ordinary Windows processes in PowerShell panes. See [Native Windows engines](#native-windows-engines) below. To install it:
  ```powershell
  winget install OpenJS.NodeJS.LTS Git.Git
  git clone https://github.com/gchen19/uptelier.git $env:USERPROFILE\uptelier
  cd $env:USERPROFILE\uptelier; npm ci
  Copy-Item .env.example .env                    # then port/host/gate, see Configuration
  powershell -ExecutionPolicy Bypass -File scripts\install-service.ps1 -Native
  ```
- **WSL2** — the whole app runs unchanged *inside* a Linux distro (real tmux, the longest-soaked configuration), auto-started from the host by the same installer. See [Windows via WSL2](#windows-via-wsl2) below.

Either way the service is the `Uptelier` logon Scheduled Task; `install-service.ps1` registers it and `-Native` picks which flavor (they replace each other, so a host runs one or the other).

## Native Windows engines

The server's whole terminal layer sits behind one seam (`UPTELIER_ENGINE`), so a native-Windows install can pick its engine:

- **`native`** (alias `upteld`; the default on Windows) — Uptelier's own session daemon, `upteld` (`lib/upteld/`): one ConPTY plus a headless xterm per window, behind a per-user named pipe. It **passes the application's byte stream straight through**, so the browser terminal sees the agent's real alternate screen, mouse reporting and bracketed paste, keeps its own scrollback (swipes in a plain shell scroll the browser's buffer; in an agent TUI they become mouse-wheel events the agent handles itself), and bells latch in the daemon while nobody is attached. Windows survive server restarts — they live in the daemon (run from a staged copy outside the checkout), which the server autostarts through WMI on first window creation (or run `uptel install-task`). The same windows are reachable from any terminal with the [`uptel` command](terminals.md#the-uptel-command) (`uptel ls`, `uptel attach hub:0`, Ctrl-B d to detach). Panes run `UPTELIER_UPTELD_SHELL` (default: PowerShell). The file browser and relative paths follow `cd`: on Windows the shell says where it is in its prompt (PowerShell, Command Prompt and Git Bash; a WSL shell keeps the folder it was opened in). Requires `UPTELIER_TERM=native` (the default).
- **`wsl`** — the server stays native on Windows, but every tmux command runs inside your WSL2 distro (`wsl -e tmux …`), i.e. a real Linux tmux. Claude runs on the Linux side; paths are translated at the boundary (`C:\…` ↔ `/mnt/c/…`, distro paths surface as `\\wsl.localhost\…`), so the file browser and worktree attribution keep working. Needs tmux + your agents installed in the distro (`UPTELIER_WSL_DISTRO` picks one; `UPTELIER_WSL` and `UPTELIER_WSL_TMUX` name another `wsl.exe` or tmux). A middle ground when you want a native server but tmux semantics.
- **`tmux`** — tmux-windows over ConPTY, used only when you ask for it (`UPTELIER_ENGINE=tmux`, or an existing `UPTELIER_TMUX`). Fine for plain shells; **crashes on Claude's TUI** (#102), so don't pick it for agent work.

## When it doesn't start

The server writes to `%USERPROFILE%\.uptelier\logs\uptelier.log`. What starts it, `%USERPROFILE%\.uptelier\run.cmd`, is plain batch: run it by hand to see what is wrong.

**Restart with `scripts\restart-service.ps1`, not with `Stop-ScheduledTask` alone.** The task's process is `cmd.exe` and the server is its child, so stopping the task leaves the server running. It keeps the port and the log file, and the next one ends at once with nothing in the log (`LastTaskResult: 1`). The script ends what is left, starts the task and waits for an answer.

**"The terminal service was started as administrator"**: Uptelier runs without administrator rights, and Windows keeps it away from a service that has them. End that service, and the terminals in it, from an elevated PowerShell in Uptelier's folder with `node bin\uptel shutdown`. The next terminal you open starts a new one. Current versions start it without those rights, also from an elevated prompt or over SSH; for that, you have to be signed in at the computer.

## Shells

A new terminal can run any shell found on the machine. On Windows that is Windows PowerShell, PowerShell 7, Command Prompt, Git Bash and every installed WSL distro. A distro that isn't running is listed with a note and starts only when you open it, so a native install never needs WSL. On macOS and Linux it is your login shell first, then those of zsh, bash, fish, Nushell and PowerShell that are installed. With the `wsl` engine it is the chosen distro, PowerShell and Command Prompt. `UPTELIER_SHELLS` adds, changes or hides entries. Agents are started with the right syntax for the shell you pick.

## Administrator terminals (Windows)

Off until you set it up. From an **elevated** PowerShell in the checkout:

```powershell
node bin\uptel admin install
```

It asks for a new passphrase (at least 8 characters), copies the terminal service to `C:\Program Files\Uptelier\Admin\<user>`, where an ordinary program can't change it, and registers a Scheduled Task that runs it elevated at logon. Then restart Uptelier with `scripts\restart-service.ps1`, because it looks for the administrator service only when it starts. After that:

- **+**, then tick **Run as administrator**, opens an elevated terminal. The first time on a device it asks for the passphrase; after 15 minutes without typing it locks again everywhere. **Lock administrator terminals**, in **Name and details** of one, locks them at once. After three wrong guesses each further one has to wait longer, up to 5 minutes.
- A device that hasn't unlocked them sees that such terminals exist, not what is in them. The header carries an orange bar while one is open.
- `uptel --admin attach administrator:0` reaches the same terminal at the desk.
- `uptel admin status` says whether it is set up, `passphrase` sets a new one and `uninstall` removes it. The last two need an elevated prompt too. `UPTELIER_ADMIN=0` hides them from the app.

**What this trades away:** anyone who has both a way into your tailnet and the passphrase has full control of the computer, and while a terminal is unlocked a program running as you could type into it. Windows itself doesn't treat elevation within one account as a security boundary. Leave it off on a machine where that matters. The WSL and tmux engines don't offer it.

## Windows via WSL2

**Keep the checkout in the WSL filesystem** (e.g. `~/uptelier`), **not** under `/mnt/c/...`. node-pty's native addon and the file browser's I/O are dramatically faster on the ext4 side, and `/mnt/c` has POSIX-permission quirks that break the native build.

1. **Install WSL2** (once), from an elevated PowerShell, then reboot:
   ```powershell
   wsl --install
   ```
2. **Inside WSL**, install the [Ubuntu/Debian dependencies](setup.md#installing-dependencies), clone the repo into the Linux home, and run setup — this installs the in-distro systemd user service (which runs while a WSL session is alive):
   ```bash
   git clone https://github.com/gchen19/uptelier.git ~/uptelier
   cd ~/uptelier
   npm run setup
   ```
   > **Install a Linux-native Node inside the distro.** WSL appends the Windows `PATH`, so if Node is installed on Windows its `node`/`npm` under `/mnt/c/Program Files/nodejs` can shadow (or masquerade as) the Linux binary. Run against Linux paths it builds node-pty's native addon wrong and the native backend won't start. `which node` must resolve to a Linux path (e.g. `/usr/bin/node`), **not** `/mnt/c/...`. `npm run setup` runs `scripts/doctor.sh`, which now fails loudly if it catches a `/mnt/c` Node/npm/tmux.
3. **On the Windows host**, register logon auto-start (a Scheduled Task that launches the WSL server at login and keeps it up):
   ```powershell
   powershell -ExecutionPolicy Bypass -File scripts\install-service.ps1
   ```
   Flags: `-Distro <name>` (defaults to your default distro), `-User <name>`, `-RepoPath <wsl-path>` (default `~/uptelier`), `-Port <n>`, `-NoStart`, and `-Uninstall` to remove it. The installer writes an inspectable `~/.uptelier/run.sh` inside WSL and points the task at it (restart-on-failure, mirroring systemd/launchd). Logs land at `~/.uptelier/logs/uptelier.log`.

   Add `-Native` to run the server directly on Windows instead of inside WSL (requires the engine binary for the checkout's `UPTELIER_ENGINE` — see [Native Windows engines](#native-windows-engines)). Both modes register the same `Uptelier` task, so installing one replaces the other.

Control the host task from PowerShell:
```powershell
Start-ScheduledTask   -TaskName Uptelier
Stop-ScheduledTask    -TaskName Uptelier
Get-Content \\wsl.localhost\Ubuntu\home\<you>\.uptelier\logs\uptelier.log -Wait -Tail 50
```
Optional `uptelier-start`/`uptelier-stop`/`uptelier-restart` PowerShell functions are printed by the installer to paste into your `$PROFILE`.

**With `-Native`, stopping the task leaves the server running**, also with `uptelier-stop`: the task only started it. Use the script, which ends the server as well, starts it again and waits until it answers. Before a restart it checks the settings, and leaves the running server alone if they are wrong.

```powershell
powershell -ExecutionPolicy Bypass -File scripts\restart-service.ps1            # restart
powershell -ExecutionPolicy Bypass -File scripts\restart-service.ps1 -StopOnly  # stop
```

## Networking (Tailscale on the host)

Run **Tailscale on Windows, not inside WSL.** WSL2 forwards the host's `localhost` into the distro, so the server listening on `localhost:7682` inside WSL is reachable from the host — and you front it the same way as everywhere else, from a host PowerShell:

```powershell
tailscale serve --bg http://localhost:7682
```

That gives you the HTTPS `*.ts.net` URL for [phone/PWA access](setup.md#install-on-iphone-as-a-pwa-optional) with no extra config. Notes:

- **`localhost` forwarding** is on by default (`localhostForwarding=true` in `.wslconfig`). If a host→WSL `localhost` connection fails, either restart WSL (`wsl --shutdown`) or, on Windows 11 23H2+, switch to **mirrored networking** (`[wsl2] networkingMode=mirrored` in `%USERPROFILE%\.wslconfig`), which makes host and WSL share one network stack so `localhost` is seamless.
- Leave **`UPTELIER_HOST`** unset in the WSL-side `.env`: the server then binds loopback and is reachable only via `tailscale serve` — see [Security](../README.md#security). (Binding the Tailscale IP directly from inside WSL won't work; the tailnet address lives on the host.)
- **If the page answers 403** with `Host … not allowed`, the server inside WSL does not know the address Tailscale on the host gave it. Put that address in `UPTELIER_PUBLIC_URL` (or its name in `UPTELIER_ALLOWED_HOSTS`) in the WSL-side `.env` and restart.
- The console-flash the logon task can cause, and the `conhost.exe --headless` mitigation, are documented inline at the bottom of `scripts/install-service.ps1`.
