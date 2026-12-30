<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="brand/logo-on-dark.svg">
    <img src="brand/logo-on-light.svg" alt="Uptelier" height="96">
  </picture>
</p>

# Uptelier

**See and steer your AI coding agents from any screen, including the parts, boards and files they make.**

[![CI/CD](https://github.com/gchen19/hearthbay/actions/workflows/ci-cd.yml/badge.svg?branch=main)](https://github.com/gchen19/hearthbay/actions/workflows/ci-cd.yml)

Uptelier runs on your own computer and puts every agent working there on one page: Claude Code, Codex, Antigravity CLI, OpenCode, Copilot CLI and others, on macOS, Linux and Windows. Open it on your phone and you are in the same live terminals. You can read, answer, type, and look at what was just made.

[![A STEP model opened from an agent's message, marked up on the phone, and updated in place when the agent rewrites it](docs/demos/part-review.gif)](docs/demos/part-review.mp4)

## Who it is for

One person with several agents running, who is often away from the desk. It fits best if your agents make **physical things**: a mechanical part, a circuit board, a toolpath, a chip layout. A chat window can't show you those. Uptelier opens them on the phone, lets you draw on what you see, and sends that back to the agent.

Three ideas shape it:

- **The real terminal is the source of truth.** Your agents run in ordinary terminals on your machine. Uptelier attaches to them; it doesn't wrap the agent or replace it. Close the page and nothing stops.
- **Look at the work, not just the words.** STEP, KiCad, Gerber, G-code, DXF, GDS, waveforms and [many more](docs/files.md#what-opens) are drawn on your device. Nothing is uploaded to a viewing service.
- **You decide.** Uptelier shows and relays. It doesn't re-prompt, schedule or approve anything for you.

## What people use it for

### Unblock an agent from anywhere

You are reading one agent when another stops to ask permission. A banner says which one and what it wants to run. Answer it there and it carries on. With [notifications](docs/notifications.md) set up, your phone tells you even when the app is closed.

[![A banner shows that the firmware agent needs permission; the answer sheet shows the command, and Yes lets it finish](docs/demos/unblock-agent.gif)](docs/demos/unblock-agent.mp4)

### Check the board before you order it

Open the fabrication zip the way the factory will see it, both sides. Then read what changed since the last commit, line by line.

[![A Gerber zip shown as a finished board, top and bottom, followed by the colored diff of a firmware file](docs/demos/before-you-order.gif)](docs/demos/before-you-order.mp4)

### Start at the desk, carry on from the sofa

One terminal can be open on several devices at once. Ask at the computer, reply from the phone, and both follow along. A Claude conversation you began in any other terminal can be [picked up too](docs/terminals.md#moving-between-devices).

[![The same conversation on a computer and a phone, each showing what the other sent](docs/demos/desk-to-phone.gif)](docs/demos/desk-to-phone.mp4)

<sub>Click a demo for the sharper video. They film the real app; the agent in them follows a script, so that anyone can record them again ([how](docs/development.md#recording-the-demos)).</sub>

## How it compares

[Codeman](https://github.com/Ark0N/Codeman) and [CloudCLI](https://github.com/siteboon/claudecodeui) are good projects in the same space, with different aims. From their documentation and source in December 2026:

| | Uptelier | Codeman | CloudCLI |
|---|---|---|---|
| Built for | Watching and steering, by hand | Keeping agents busy unattended | A web IDE and chat, self-hosted or as a paid cloud |
| Claude runs in | A real terminal, shared live | A real terminal, shared live | The Agent SDK for chat, or a shell beside it |
| CAD, PCB, G-code and chip viewers | Yes | No | No |
| Windows without WSL | Yes | No | Yes |
| Automation | None, on purpose | Schedules, auto-resume, agents driving agents | Scheduled messages, more through plugins |
| Editing files and committing in the browser | No, viewing only | Some editing | Yes |
| More than one user | No | Yes | In the cloud version |

If you want agents that keep going overnight, use Codeman. If you want an IDE in the browser, use CloudCLI.

## Get started

On macOS or Linux you need [Node.js](https://nodejs.org/) 18+, [tmux](https://github.com/tmux/tmux), and [Tailscale](https://tailscale.com/) on the computer and the phone.

```bash
git clone git@github.com:gchen19/hearthbay.git
cd hearthbay
npm run setup                                       # installs it, to start at every login
sudo tailscale serve --bg http://localhost:7682     # lets your own devices in
```

Start it now, without logging in again:

```bash
launchctl load ~/Library/LaunchAgents/com.hearthbay.plist     # macOS
systemctl --user start hearthbay                              # Linux
```

Open `http://localhost:7682` on the computer, or the `https://….ts.net` address that `tailscale serve` prints on your phone. Tap **+** to start an agent.

- **Windows** runs it natively, without WSL or tmux: [docs/windows.md](docs/windows.md)
- **Put it on your home screen**, which notifications on an iPhone need: [docs/setup.md](docs/setup.md#install-on-iphone-as-a-pwa-optional)
- **Agents you start in your own terminal** can show up too: [docs/setup.md](docs/setup.md#bash-helpers)

## What it does

- **Agents at a glance.** Each terminal shows whether its agent is working, done, stopped or waiting for you, and what it is asking.
- **Messages or raw terminal.** Read a conversation as chat, with questions as buttons, or switch to the terminal itself, with the keys a phone keyboard lacks.
- **Sign in from the phone.** When `aws login`, `gh` or an agent waits for a browser, a card has the page, the code and [what to do next](docs/phone.md#signing-in-to-other-services).
- **Files that open with a tap.** Any file an agent names is a link. An open view follows the file as it changes.
- **Ask about what you see.** Draw on a view, say what should change, and the agent gets the picture, the path and your words.
- **Read-only git review.** Changed files and colored diffs, across the worktrees your agents use.
- **Your agents, too.** Add any terminal coding CLI with [a few lines of JSON](docs/agents.md).

The full list is in [docs/features.md](docs/features.md).

## Security

Uptelier is, by function, a **remote shell**: anyone who can reach the port owns the account it runs as. There is no app-level login — the network is the gate. So by default it listens only on the computer it runs on, and `tailscale serve` is the way in from your other devices. Two settings in `.env` decide who gets that far:

| Setting | What it does |
|---|---|
| `UPTELIER_HOST` (default `127.0.0.1`) | Bind loopback only, so the dashboard is reachable **only** through `tailscale serve` — not on your LAN/Wi-Fi address. `0.0.0.0` opens it to both: anyone there gets a terminal, without a password. |
| `UPTELIER_REQUIRE_TS_USER=<your-tailnet-login>` | Require the `Tailscale-User-Login` header `tailscale serve` injects, on every route **and** the terminal WebSocket — pinning access to *you*, not any device on the tailnet. Only sound behind the `127.0.0.1` bind (so serve is the sole path in and the header can't be forged). Find your login with `tailscale status`. |

A Host/Origin allowlist on every request is on by default. The threat model and what is still open are in [security.md](security.md).

## Documentation

| | |
|---|---|
| [Setup](docs/setup.md) | Requirements, Tailscale, the service, iPhone install |
| [Windows](docs/windows.md) | Native and WSL2 installs, shells, administrator terminals |
| [On the phone](docs/phone.md) | The key bar, snippets, uploads |
| [Speaking](docs/speech.md) | Messages by voice, written down by your own computer |
| [Files and viewers](docs/files.md) | Every format, live update, Ask, links |
| [Terminals and devices](docs/terminals.md) | How it works, sharing a terminal, tmux, capacity |
| [Notifications](docs/notifications.md) | Alerts when an agent needs you |
| [Handing files over](docs/handoff.md) | Files from one agent session to another, on another machine; session IDs |
| [Custom agents](docs/agents.md) | Adding another CLI |
| [Configuration](docs/configuration.md) | Every setting |
| [Deployment](docs/deployment.md) | Updating your machines from `main` |
| [Development](docs/development.md) | Tests, live reload, demos |
| [Known limitations](docs/limitations.md) | What it does not do, and what has not been tested |

## The name

**Up**link + **tel**net + a**telier**. An uplink, because you reach your computer from wherever you are. Telnet, for the old idea of sitting at a terminal that runs somewhere else (the idea only: nothing here uses the telnet protocol). And an atelier, the workshop where many people work side by side on the same piece: here, your agents around one design.

It was called Hearthbay before. The repository and the service names still carry that name, and an installed copy keeps working as it is: the old settings, folder and `hearth` command are still understood. See [Coming from Hearthbay](docs/setup.md#coming-from-hearthbay).

It is not an AI assistant and is not affiliated with any model provider.

## License

[MIT](LICENSE)
