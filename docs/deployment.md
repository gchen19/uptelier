# Continuous deployment

> A computer can also [update itself](updating.md), without a runner. Never register your own runner on a **public** repository that runs pull requests on it: that lets strangers run programs on your computer.

`.github/workflows/ci-cd.yml` runs the tests on every pull request and every push to `main`, and — on pushes to `main` — deploys to one or more [self-hosted runners](https://docs.github.com/en/actions/hosting-your-own-runners). Each deploy job refreshes a live checkout to `origin/main`, installs production dependencies, and restarts the service. All deploy jobs are gated on `test` passing and run in parallel, so a Linux box, a Mac, and a Windows host stay in sync from the same merge. The Windows one also waits for the Windows suites. The workflow can be started by hand too; on `main` that deploys as well.

The `test` job runs the e2e smoke test on both terminal backends, the unit and integration tests, the suites for terminals (on both engines), speaking, file viewers and a shared terminal, and compares pictures of the app with the kept ones. Where a picture differs, the new one is kept with the run for three days, as `visual-diff`.

A deploy restarts the server, not the terminals. On the `native` engine they also keep the terminal service (upteld) they run in: `uptel upgrade` moves that to the new version, once every terminal is closed (`--now` ends them, `--no-wait` gives up with exit code 3 if any is open).

Before a job changes or stops anything, it asks the new version whether it would start with the live checkout's `.env` (`scripts/check-settings.js`: an engine that was removed, a port that is none). If not, the job fails, names the setting and where it is set, and the server that runs is left as it is. If a server doesn't come back after an update, the job shows the last lines of its log. It also has to be the new version that answers (`scripts/check-serving.js`): an older process, or another copy that holds the port, fails the job, which names the version it found.

The Windows suites (`test-win`) run on the `uptelier-win` runner too, on every pull request and every push to `main`, next to the live install: each uses its own daemon namespace and temp folders. The one that installs administrator terminals for real (`test-win-admin`) only runs by hand, on a GitHub-hosted machine: it needs an elevated process, and the self-hosted runner must not be one, since it runs the code of every pull request. To run it on your own machine, in a folder of its own beside a real install, from an elevated PowerShell in a checkout after `npm ci`:

```powershell
$env:UPTELD_TEST_ADMIN = '1'; node --test lib/upteld/admin-install.test.js
```

It says at the start what stays behind if it is cut off: end the `node.exe` that runs from that folder, then remove the task and the folder. Don't use `uptel admin uninstall` for it.

The macOS suites (`test-mac`) also run by hand only, on the `uptelier-mac` runner. They need Homebrew's `node` and `tmux` there and install nothing. Start them from a branch: a run started by hand on `main` also deploys.

`.github/workflows/speech.yml` tries [speaking](speech.md) with the real engine and a real model on all three systems. It runs only for pull requests that change that code, or by hand, and holds up no deploy.

## Security settings

- **Updating from a version before this default** (it was `0.0.0.0`): if you open Uptelier by the computer's IP address, or by its name with `:7682`, and `UPTELIER_HOST` is not set, that stops working. Run [`tailscale serve`](setup.md#setting-up-tailscale), or set `UPTELIER_HOST=tailscale`. Nothing changes if you already use `tailscale serve`.
- Put the two [security settings](../README.md#security) in **each instance's `.env`** — the Linux, macOS *and* Windows runners all (below). `.env` is gitignored, so it survives each deploy's `git reset --hard`.
- Find your tailnet login with `tailscale status` (the `user@…` column) — e.g. a GitHub login looks like `you@github`, a Sign-in-with-Apple one like `abc123@privaterelay.appleid.com`.
- The CI deploy health check treats the gate's `403` (an unauthenticated loopback probe) as "service is up", so enabling the gate doesn't fail deploys.

## Linux runner (`deploy`)

Runs on a runner labeled `uptelier` and restarts a `systemctl --user` unit. The target is **not hardcoded** — it reads two optional [repository variables](https://docs.github.com/en/actions/learn-github-actions/variables) (Settings → Secrets and variables → Actions → Variables), each with a sensible default so it works out of the box:

| Variable | Default | Description |
|---|---|---|
| `DEPLOY_DIR` | `$HOME/uptelier-live` | Live checkout the runner updates and serves from |
| `SERVICE_NAME` | `uptelier` | `systemctl --user` unit the deploy restarts |

To run your own: register a self-hosted runner with the label `uptelier`, create the deploy checkout (default `$HOME/uptelier-live`) with its own `.env`, install the service via `scripts/install-service.sh`, and set the variables above if your paths differ.

A service installed by an older version ended the terminals with every restart. The job looks for that and, where needed, puts `KillMode=process` in a `keep-terminals.conf` beside the unit.

## macOS runner (`deploy-macos`)

macOS has no `systemctl`, so the Mac gets its own job on a runner labeled `uptelier-mac`. It refreshes `$HOME/uptelier-live` and restarts the LaunchAgent with `launchctl kickstart -k gui/$(id -u)/com.uptelier`. The deploy dir is resolved `$HOME`-relative **on the runner**, and the `DEPLOY_DIR` / `SERVICE_NAME` variables above are intentionally ignored — they target the Linux box, and a single repo variable can't send two machines to different paths. A Mac that still has `~/hearthbay-live` or `com.hearthbay` is deployed to under those names.

The Mac serves a **single** instance. Rather than running a second copy alongside your dev tree (which would double up terminal backends and push notifications against the same tmux), point the existing `com.uptelier` LaunchAgent at the live checkout. Edits then live in your dev clone while the service runs from `~/uptelier-live`, and each deploy `git reset --hard`s the live checkout without touching dev work. VAPID keys and push subscriptions live in `~/.uptelier/`, so the cutover doesn't disturb them.

To run your own:

1. Register a self-hosted runner labeled `uptelier-mac` and install it as a service: `./svc.sh install && ./svc.sh start`.
2. Create `~/uptelier-live` — a clone with its own `.env`; copy any untracked assets it references (e.g. a custom ttyd index, if you run the ttyd fallback).
3. Repoint the LaunchAgent at it: run `scripts/install-launchagent.sh` from inside `~/uptelier-live`, then `launchctl unload`/`load` `~/Library/LaunchAgents/com.uptelier.plist`.

> **The macOS runner is a LaunchAgent**, so it only picks up jobs while you're logged into the GUI session — which is also what lets it `kickstart` the GUI-domain `com.uptelier`. If a merge doesn't deploy to the Mac, confirm you're logged in and the runner is up: `cd ~/actions-runner && ./svc.sh status`.

## Windows runner (`deploy-win`)

Windows has neither `systemctl` nor `launchctl`, so it gets its own job on a runner labeled `uptelier-win`. It refreshes `%USERPROFILE%\uptelier-live` and restarts the `Uptelier` **logon Scheduled Task** via `scripts/restart-service.ps1`. As on the Mac, the deploy dir is resolved profile-relative **on the runner**, and `DEPLOY_DIR` / `SERVICE_NAME` are intentionally ignored.

> **Restart the service with `scripts/restart-service.ps1`, never a bare `Stop-ScheduledTask`.** The task's process is `cmd.exe`, and node is its *child* — so stopping the task reaps the shell and leaves the server running. The orphan holds the port (a health check would pass against the stale process, so a deploy looks successful while changing nothing) and holds the log file open, which makes the relaunched instance die on its own redirect with nothing logged. The script stops the task, reaps whatever still holds the port, restarts, and waits for a real response.

This deploys the **native** Windows backend — `node server.js` on Windows driving the engine in the live checkout's `.env` (`UPTELIER_ENGINE=native`) — not the WSL2 path from [Windows](windows.md). One script installs both; `-Native` picks the Windows one. They register the same task name, so a host runs one or the other, not both.

To run your own:

1. Install the prereqs on the host: Git and Node.js 20+. `UPTELIER_ENGINE=native` (recommended, see [Native Windows engines](windows.md#native-windows-engines)) needs nothing else; the tmux engine also needs `winget install arndawg.tmux-windows`. The installer resolves the engine from `UPTELIER_ENGINE` (env or the checkout's `.env`); for the tmux engine it needs the binary either **on PATH** or named by `UPTELIER_TMUX`, and refuses to register the task if neither resolves. If you rely on PATH, note winget adds it to your user PATH but **already-open shells keep their old environment** — start a fresh terminal first, or the check fails even though the binary is installed.
2. Register a self-hosted runner labeled `uptelier-win` — **without** `--runasservice` (see the caveat below). Grab a token from Settings → Actions → Runners, or straight from the CLI so it never touches your clipboard:
   ```powershell
   $tok = gh api -X POST repos/<owner>/uptelier/actions/runners/registration-token --jq .token
   .\config.cmd --url https://github.com/<owner>/uptelier --token $tok `
     --name uptelier-win --labels uptelier-win --work _work --unattended
   ```
3. Start the runner from your logon session with a Scheduled Task, so it returns at every login. This is the runner-side mirror of the `Uptelier` task itself, and needs no stored password:
   ```powershell
   $dir = 'C:\actions-runner-uptelier'
   Register-ScheduledTask -TaskName 'Uptelier Runner (interactive)' `
     -Action (New-ScheduledTaskAction -Execute 'cmd.exe' -Argument "/c `"$dir\run.cmd`"" -WorkingDirectory $dir) `
     -Trigger (New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME) `
     -Settings (New-ScheduledTaskSettingsSet -ExecutionTimeLimit ([TimeSpan]::Zero) `
       -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1) -MultipleInstances IgnoreNew) `
     -Principal (New-ScheduledTaskPrincipal -UserId "$env:USERDOMAIN\$env:USERNAME" `
       -LogonType Interactive -RunLevel Limited)
   Start-ScheduledTask -TaskName 'Uptelier Runner (interactive)'
   ```
4. Create `%USERPROFILE%\uptelier-live` — a clone with its own `.env`. Give it its **own `UPTELIER_PORT`** if you also run a dev instance on the same host, or the two will fight over the port. Close both [Security](../README.md#security) holes here too: `UPTELIER_HOST=127.0.0.1` (**not** `tailscale` — that binds the tailnet IP only, and every deploy health check probes loopback) plus `UPTELIER_REQUIRE_TS_USER`.
5. Install the service pointing at it — run the installer *from inside* the live checkout, which is where it defaults its repo path:
   ```
   cd $env:USERPROFILE\uptelier-live
   powershell -ExecutionPolicy Bypass -File scripts\install-service.ps1 -Native
   ```

Logs land in `%USERPROFILE%\.uptelier\logs\uptelier.log`, and the generated launcher (`%USERPROFILE%\.uptelier\run.cmd`) is plain batch — run it by hand to debug a service that won't come up. If the task keeps reporting `LastTaskResult: 1` with nothing in the log, suspect an orphan holding the log file: `Get-ScheduledTaskInfo -TaskName Uptelier` plus `Get-NetTCPConnection -LocalPort <port> -State Listen` will show it.

> **Don't install the Windows runner as a service.** `--runasservice` puts it in session 0 as `NETWORK SERVICE`, where it can neither see nor start a per-user logon Scheduled Task — the deploy's restart step would fail even though the runner shows online. (`--windowslogonaccount` would fix the session but requires storing your Windows password; the logon task above achieves the same thing without one.) The trade-off is the one the macOS LaunchAgent already makes: **it only picks up jobs while that user is logged in.** If a merge doesn't deploy to Windows, confirm you're logged in and the task is up: `Get-ScheduledTask -TaskName 'Uptelier Runner (interactive)'`.

> **Push changes via a pull request, not straight to `main`.** Server-side branch protection isn't available on a free private repo, so the `test` check gates merges by convention only — a direct push to `main` skips the gate and, if it breaks the e2e, silently blocks deploys (the CI badge goes red). Land work through a PR and let `test` pass first.
