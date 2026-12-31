# Updating

```bash
node scripts/update.js --check     # is there something newer?
node scripts/update.js             # update now
```

Run it in the folder Uptelier is installed in. It needs git and the service from [Setup](setup.md); your terminals stay open.

## By itself

```bash
node scripts/update.js --install                  # follow releases
node scripts/update.js --install --channel=edge   # follow main
node scripts/update.js --uninstall                # stop that
```

The computer then looks every 5 minutes (a systemd user timer, a LaunchAgent or a Scheduled Task). It asks GitHub; nothing connects to it, and it needs no account or token once the repository is public.

| Channel | What it is |
|---|---|
| `stable` (default) | The last release |
| `edge` | The last commit of `main` that passed all tests |

Both are branches that only move forward. **Whoever can push to them can run programs on every computer that follows them.** That is so with any automatic update; if you don't want it, update by hand.

## What an update does

1. It fetches the channel. Nothing newer, and it ends there.
2. It asks the new version whether it would start with this folder's `.env`. If not, it names the setting and changes nothing.
3. It exchanges the files, and installs the packages if they changed. The old packages are kept aside.
4. It restarts the service and checks that the new version is what answers.
5. **If any of that fails, the old version is put back**, with its packages, and started. A version that did not start is left out until there is a newer one. One whose packages could not be installed is tried three times, since that may be the network. `--retry` tries again at once.

It does not touch a folder with changed files or commits of your own, and it looks after one folder: the one a service runs. For a service under another name, add `--service=<name>`; its updates get a schedule of their own.

What it did:

| | |
|---|---|
| Linux | `journalctl --user -u uptelier-update` |
| macOS | `/tmp/uptelier-update.log` |
| Windows | `%USERPROFILE%\.uptelier\logs\uptelier-update.log` (`.hearthbay` on a computer from before the new name) |

An update does not take back what a new version has written in `~/.uptelier`. The native engine keeps its old code until `uptel upgrade`.

## Coming from a deploy runner

A computer that a [runner](deployment.md) updates can change over, one at a time:

1. Add it to the repository variable `SELF_UPDATING` (Settings → Secrets and variables → Actions → Variables), for example `linux` or `linux,mac,windows`. Its deploy job is skipped from then on. **Do this first**: two updates at once in one folder would break it.
2. In the live folder, once `edge` exists: `node scripts/update.js --install --channel=edge`
3. After the next merge, look whether it arrived.

If `origin` is an SSH address, the key must work without a passphrase. For a public repository, `git remote set-url origin https://github.com/gchen19/uptelier.git` needs no key.

To go back, run `--uninstall` and take the computer out of the variable.
