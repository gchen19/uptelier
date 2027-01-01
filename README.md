<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="brand/logo-on-dark.svg">
    <img src="brand/logo-on-light.svg" alt="Uptelier" height="96">
  </picture>
</p>

# Uptelier

**See and steer your AI coding agents from any screen, including the parts, boards and files they make.**

[![CI](https://github.com/gchen19/uptelier/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/gchen19/uptelier/actions/workflows/ci.yml)

[Website](https://www.uptelier.com/) · [Install](#get-started) · [Every feature](docs/features.md) · [What it can't do yet](docs/limitations.md)

Uptelier is a self-hosted web app for people who run AI coding agents. It runs on your own computer and puts every agent working there on one page: Claude Code, Codex, Antigravity CLI, OpenCode, Copilot CLI and others, on macOS, Linux and Windows. Open it on your phone and you are in the same live terminals. You can read, answer, type, and look at what was just made.

[![A STEP model opened from an agent's message, marked up on the phone, and updated in place when the agent rewrites it](docs/demos/part-review.gif)](docs/demos/part-review.mp4)

## Who it is for

One person with several agents running, who is often away from the desk. It fits best if your agents make things you have to **look at**: a mechanical part, a schematic and its board, an FPGA design, a chip layout, a slide deck. A chat window can't show you those. Uptelier opens them on the phone, lets you draw on what you see, and sends that back to the agent.

Three ideas shape it:

- **The real terminal is the source of truth.** Your agents run in ordinary terminals on your machine. Uptelier attaches to them; it doesn't wrap the agent or replace it. Close the page and nothing stops.
- **Look at the work, not just the words.** STEP, KiCad, Gerber, G-code, FPGA floorplans, GDS, waveforms, PowerPoint and [many more](docs/files.md#what-opens) are drawn on your device. Nothing is uploaded to a viewing service.
- **You decide.** Uptelier shows and relays. It doesn't re-prompt, schedule or approve anything for you.

## Look, ask, see it change

The demo above is the whole idea. The agent names a file and you open it. You mark what is wrong and say what you want. The agent changes the file, and the view you have open follows. It works the same for every kind of file:

### Schematics and board layouts

Review the KiCad files themselves, not only what goes to the factory. Here the schematic says that C3 belongs to U2, the layout has it at the other end of the board, and one arrow gets it moved. When you are ready to order, the [Gerber zip opens as the finished board](docs/files.md#before-you-order-a-board).

[![A KiCad schematic, then the board layout; an arrow asks for capacitor C3 to go next to U2, and the open layout updates](docs/demos/board-review.gif)](docs/demos/board-review.mp4)

### FPGA designs

The timing report says the design is too slow, and the floorplan shows where: the slowest path, drawn on the chip. Ask for a pipeline, and the same view shows the new build with time to spare. Waveforms, netlists and the reports of Vivado, Quartus and Yosys [open too](docs/files.md#what-opens).

[![A timing report at 57 of 100 MHz, the slowest path drawn on the FPGA floorplan, and the same view at 107.9 MHz after the agent adds a pipeline](docs/demos/fpga-timing.gif)](docs/demos/fpga-timing.mp4)

### Silicon

Open the GDS of a chip and zoom from the whole die down to single wires. This one is mostly filler, so the agent is asked for a smaller die. The results of a rule check (DRC) can be shown on the layout, and a LibreLane run has a page of its own.

[![A chip layout, zoomed in to the wires; after a request for a smaller die the same view shows it in 41% of the area](docs/demos/chip-layout.gif)](docs/demos/chip-layout.mp4)

### Slides

A question is as good as a change. Ask what is behind a number on a PowerPoint slide, read the answer, then have it put on the slide.

[![A PowerPoint slide shows efficiency dropping at 3 A; the agent explains the loss, then adds the breakdown to the slide](docs/demos/question-a-slide.gif)](docs/demos/question-a-slide.mp4)

## Keep up with your agents

### Unblock one from anywhere

You are reading one agent when another stops to ask permission. A banner says which one and what it wants to run. Answer it there and it carries on. With [notifications](docs/notifications.md) set up, your phone tells you even when the app is closed.

[![A banner shows that the firmware agent needs permission; the answer sheet shows the command, and Yes lets it finish](docs/demos/unblock-agent.gif)](docs/demos/unblock-agent.mp4)

### Start at the desk, carry on from the sofa

One terminal can be open on several devices at once. Ask at the computer, reply from the phone, and both follow along. A Claude conversation you began in any other terminal can be [picked up too](docs/terminals.md#moving-between-devices).

[![The same conversation on a computer and a phone, each showing what the other sent](docs/demos/desk-to-phone.gif)](docs/demos/desk-to-phone.mp4)

<sub>Click a demo for the sharper video. They film the real app with [Playwright](https://playwright.dev/) and [ffmpeg](https://ffmpeg.org/); the agent in them follows a script, with its files made beforehand.</sub>

<sub>**Made with:** CAD part, [FreeCAD](https://www.freecad.org/) · schematic and board, [KiCad](https://www.kicad.org/) 10 · FPGA, [Yosys](https://github.com/YosysHQ/yosys) and [nextpnr](https://github.com/YosysHQ/nextpnr) for a Lattice iCE40 · silicon, [LibreLane](https://github.com/librelane/librelane) on the open sky130 process · slides, [python-pptx](https://github.com/scanny/python-pptx). Versions, sources and commands to reproduce them: [Tools behind the demos](docs/development.md#tools-behind-the-demos).</sub>

## How it compares

[Codeman](https://github.com/Ark0N/Codeman) and [CloudCLI](https://github.com/siteboon/claudecodeui) are good projects in the same space, with different aims. From their documentation and source in December 2026:

| | Uptelier | Codeman | CloudCLI |
|---|---|---|---|
| Built for | Watching and steering, by hand | Keeping agents busy unattended | A web IDE and chat, self-hosted or as a paid cloud |
| Claude runs in | A real terminal, shared live | A real terminal, shared live | The Agent SDK for chat, or a shell beside it |
| CAD, schematic, PCB, FPGA and chip viewers | Yes | No | No |
| Windows without WSL | Yes | No | Yes |
| Automation | None, on purpose | Schedules, auto-resume, agents driving agents | Scheduled messages, more through plugins |
| Editing files and committing in the browser | No, viewing only | Some editing | Yes |
| More than one user | No | Yes | In the cloud version |

If you want agents that keep going overnight, use Codeman. If you want an IDE in the browser, use CloudCLI.

## Get started

On macOS or Linux you need [Node.js](https://nodejs.org/) 18+, [tmux](https://github.com/tmux/tmux), and [Tailscale](https://tailscale.com/) on the computer and the phone.

```bash
git clone https://github.com/gchen19/uptelier.git
cd uptelier
npm run setup                                       # installs it, to start at every login
sudo tailscale serve --bg http://localhost:7682     # lets your own devices in
```

Start it now, without logging in again:

```bash
launchctl load ~/Library/LaunchAgents/com.uptelier.plist      # macOS
systemctl --user start uptelier                               # Linux
```

Open `http://localhost:7682` on the computer, or the `https://….ts.net` address that `tailscale serve` prints on your phone. Tap **+** to start an agent.

- **Windows** runs it natively, without WSL or tmux: [docs/windows.md](docs/windows.md)
- **Put it on your home screen**, which notifications on an iPhone need: [docs/setup.md](docs/setup.md#install-on-iphone-as-a-pwa-optional)
- **Agents you start in your own terminal** can show up too: [docs/setup.md](docs/setup.md#bash-helpers)

### It doesn't open on another device

`tailscale serve` lets in your whole tailnet, so if one device can't open the address and others can, look at that device first. What it shows tells you where to look:

| What you see | Likely cause | What to do |
|---|---|---|
| The address can't be found ("Could not resolve host") | Tailscale is off on that device, or doesn't handle its DNS | Connect Tailscale and turn on **Use Tailscale DNS settings** in the app, or run `tailscale set --accept-dns=true` |
| It loads until it times out | Your tailnet's access rules don't let that device reach port 443 | Allow it in the [Tailscale admin](https://login.tailscale.com/admin/acls) |
| `Tailscale identity required` | `UPTELIER_REQUIRE_TS_USER` is set, and the device is signed in as somebody else or is [tagged](https://tailscale.com/kb/1068/tags). A tagged device belongs to no user, so `tailscale serve` sends no login for it | Sign in on it with your own account, without a tag |
| `Host "…" not allowed` | You opened a name that Uptelier doesn't know as this computer's | Use the address from `tailscale serve status`, or add the name to `UPTELIER_ALLOWED_HOSTS` |
| 502 | Uptelier isn't running on the computer | Start it as above; `npm run doctor` says what is missing |

To tell DNS from the rest, run this on the device that fails. If it prints `200` while the plain address doesn't open, the cause is DNS:

```bash
curl -so /dev/null -w '%{http_code}\n' --resolve <computer>.<tailnet>.ts.net:443:<its Tailscale IP> https://<computer>.<tailnet>.ts.net/
```

`tailscale ip -4` on the computer prints its IP. If the Mac app's `tailscale` command isn't found, it is `/Applications/Tailscale.app/Contents/MacOS/Tailscale`.

### Notifications won't turn on

- **`Registration failed - push service error` in Brave.** Brave blocks Google's push service by default. Open `brave://settings/privacy`, turn on **Use Google services for push messaging**, and quit and relaunch Brave completely. On macOS, also make sure Brave is allowed in **System Settings → Notifications**. More in [docs/notifications.md](docs/notifications.md#if-turning-them-on-fails).

## What it does

- **Agents at a glance.** Each terminal shows whether its agent is working, done, stopped or waiting for you, and what it is asking.
- **Messages or raw terminal.** Read a conversation as chat, with questions as buttons, or switch to the terminal itself, with the keys a phone keyboard lacks.
- **Sign in from the phone.** When `aws login`, `gh` or an agent waits for a browser, a card has the page, the code and [what to do next](docs/phone.md#signing-in-to-other-services).
- **Speak instead of typing.** Optional: your own computer [writes down what you say](docs/speech.md), and you check it before it is sent.
- **Files that open with a tap.** Any file an agent names is a link. An open view follows the file as it changes.
- **Ask about what you see.** Draw on a view, ask a question or say what should change, and the agent gets the picture, the path and your words.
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
| [On the phone](docs/phone.md) | The messages view, the key bar, uploads, sign-ins, settings |
| [Speaking](docs/speech.md) | Messages by voice, written down by your own computer |
| [Files and viewers](docs/files.md) | Every format, live update, Ask, links |
| [Terminals and devices](docs/terminals.md) | How it works, sharing a terminal, tmux, capacity |
| [Notifications](docs/notifications.md) | Alerts when an agent needs you |
| [Handing files over](docs/handoff.md) | Files from one agent session to another, on another machine; session IDs |
| [Custom agents](docs/agents.md) | Adding another CLI |
| [Configuration](docs/configuration.md) | Every setting |
| [Updating](docs/updating.md) | By hand or by itself, and back if it fails |
| [Development](docs/development.md) | Tests, live reload, demos |
| [Known limitations](docs/limitations.md) | What it does not do, and what has not been tested |

## The name

**Up**link + **tel**net + a**telier**. An uplink, because you reach your computer from wherever you are. Telnet, for the old idea of sitting at a terminal that runs somewhere else (the idea only: nothing here uses the telnet protocol). And an atelier, the workshop where many people work side by side on the same piece: here, your agents around one design.

It is not an AI assistant and is not affiliated with any model provider.

## Contributing

Bug reports, fixes, file viewers and more agents are welcome: [CONTRIBUTING.md](CONTRIBUTING.md). Please report security problems [privately](.github/SECURITY.md).

## License

[MIT](LICENSE)
