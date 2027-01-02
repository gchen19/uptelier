# Known limitations and what has not been tested

What Uptelier does not do, does only in part, or has not been tried with.
Checked against the code on December 27, 2026.

- [The ones to know first](#the-ones-to-know-first)
- **Limitations:** [access](#access-and-security) · [terminals](#terminals) · [phone and messages](#phone-and-messages) · [signing in](#signing-in-from-the-phone) · [agents](#agents) · [files and git](#files-and-git) · [viewers](#viewers) · [size limits](#size-limits) · [Windows and WSL](#windows-and-wsl) · [notifications and the installed app](#notifications-and-the-installed-app) · [install and update](#install-and-update)
- **Not tested yet:** [overview](#not-tested-yet) · [devices and browsers](#devices-and-browsers) · [systems](#systems) · [agents](#agents-1) · [viewers](#viewers-1) · [sign-ins](#sign-ins) · [open questions](#open-questions)
- [Keeping this page right](#keeping-this-page-right)

## The ones to know first

- **There is no login.** Whoever reaches the port has a terminal as your user. Keep it behind Tailscale or another private network.
- **Terminals end when the computer restarts.** They survive a restart of the server, not of the machine.
- **The file browser and git review only read.** Changes are made by the agent or in the terminal.
- **Only Claude Code, Antigravity CLI, Gemini CLI, Copilot CLI, Codex and OpenCode 2 have a messages view.** Other agents show their screen.
- **Automated browser tests in CI run in Chromium on Linux only.** Safari, iPhones and Macs are tried by hand, and not for every change. No test on a real Android phone is recorded.

# Limitations

## Access and security

The threat model and accepted risks are in [security.md](../security.md).

- No second factor such as a passkey. A lost or shared device that is still signed in to your tailnet has full access until you remove it there.
- Checking who you are (`UPTELIER_REQUIRE_TS_USER`) is off by default and works only behind `tailscale serve`. On another VPN, everyone on it can open your terminals.
- It is made for one person: no accounts, no separate permissions.
- By default it answers only on its own computer. A phone needs `tailscale serve`, or `UPTELIER_HOST` set.
- With `UPTELIER_HOST=tailscale`, `tailscale serve` can't reach the server, and the check after an automatic update fails. Use `127.0.0.1` with `tailscale serve`.
- Files that look like secrets are blocked by name and path. A hard link with another name is not recognized.
- Administrator terminals on Windows don't protect against a program that already runs as you: it can type into them while they are unlocked.

## Terminals

- A terminal has one size at a time, set by the device you typed on last. Others get that size and a tap to fit it to their screen.
- Only sessions named in `TMUX_SESSIONS` are listed (default `claude-hub`, `agy-hub`, `gemini-hub`, `copilot-hub`, `opencode-hub`). Add others there and restart the server.
- In a program that takes the mouse (a full-screen agent, vim, htop), hold Shift to select text, or Option on a Mac.
- A name you give a terminal stays in Uptelier. It does not rename the conversation in Claude Code; use `/rename` there.
- History ends where the engine stops keeping it: 5,000 lines on the native engine, tmux's own `history-limit` on tmux.
- **PowerShell on Linux or a Mac:** the folder shown for the terminal stays the one it was opened in, because PowerShell does not tell the system where `cd` went. Files and git review open there.
- **tmux:** when a terminal gets wider and its prompt was long enough to wrap, bash redraws the prompt over the last lines of output. A short prompt avoids it, and so does the native engine.
- **tmux older than 3.2:** a shared terminal has the size of the smallest device, and colors are rounded to 256. Clickable links that programs print need 3.4.
- **Web addresses broken over rows** are put together, but not when the site's name itself is cut, or in a drawn box. If one ends exactly at the edge, a single word right under it can be taken for its end, or its last piece be left out.
- **tmux, scrolled back:** an address that starts on the top row of the screen is no link, because tmux writes its position over that row. Scroll one row further.
- **tmux mirror:** needs tmux and does not exist on Windows. A window you create in tmux does not become an Uptelier terminal.
- **ttyd** (`UPTELIER_TERM=ttyd`): no chat view, one shared view for all devices, and not with the native engine.
- Memory for the agents runs out first: about 300 MB per Claude Code. The figures are under [How many terminals](terminals.md).

## Phone and messages

- What Claude Code and OpenCode open (`/config`, `/model`, `/themes`, a help page), and Antigravity's `/model` and `/config`, shows as a card to tap or to read. What can't be read as one, and the help pages and settings of other agents, are shown as they are, with large keys.
- **Ultracode on the `/model` card:** Claude's own dialog has no such switch, so the page sends `/effort ultracode on` or `off` after the model is set. If Claude's input box holds other text by then, the connection was lost or you opened another terminal, it is not sent and the page says so. That dialog doesn't say whether Ultracode can be had: where workflows are turned off, or for a model without it, you see that only after confirming.
- On a card for OpenCode nothing can be deleted: its delete key would take the highlighted row, not one you tapped. Use the terminal for that.
- **What runs in the background** is listed for Claude Code only, and read off its own list: a command or an output line is cut where Claude cuts it at the phone's width, and only the latest lines are there. What ended earlier in the session is not listed. For other agents, use their own command.
- A command that Claude runs at once while it works (`/effort high`) is not in its history. The messages view shows it until you leave the terminal, without what it answered; the screen has that.
- A long conversation starts with about its last 1.5 MB, and each tool call or result is cut at 4,000 characters. The terminal has the rest.
- A table is laid out for the phone in messages and Markdown files. On the terminal's own screen (**Screen**, a shell) it stays as the program drew it: rows wider than the terminal break onto the next line, and an agent fits its table to the few columns there are.
- In a Claude conversation, pictures show as "[image]" and the messages of sub-agents are left out.
- The attach button takes one picture at a time (PNG, JPEG, WebP, GIF, HEIC), not from the clipboard, and no other kind of file.
- **A phone on its side with the keyboard up** shows some five lines of the messages or the terminal.
- Uploaded photos keep their hidden data, including where they were taken.
- The path of an uploaded picture is typed at once, without checking that the agent is ready. While it is busy, look where the path landed before you send.
- [Speaking a message](speech.md) needs the https address, a computer with 5 GB of memory or more for the best model (4 GB for the small ones), and a download first. It can use an NPU only on Linux, and only AMD's XDNA 2. The dictation of the phone's keyboard works in the message field without any of that.
- An app on an iPhone's home screen keeps the icon it was added with. After [another icon color](setup.md#a-color-for-each-computer), add it again.
- An app on an iPhone's home screen asks for the microphone again each time it is started. That is Safari's doing.
- Spoken text appears when you are done, not while you speak. A recording ends by itself after 5 minutes.
- Snippets and the key bar layout are kept in one browser and don't follow you to another device.
- On an iPhone, typing straight into the terminal: holding backspace does not repeat, and a double space makes no full stop. Hold ⌫ on the key bar, or type in the message box.
- Browsers don't reliably say whether the keyboard is open, so the key bar can sit in the wrong place. Long-press × on it to pin it above the keyboard. After switching apps, the message box can stay too high until you touch the page.
- On tmux, a dialog opened at the desk within about 2 seconds of a size change can appear on the phone late: 3 seconds, or up to 30 if it is animated.
- Holding on scrolled-back text to copy it opens the copy screen at the newest output. When a computer has the terminal's size, the first hold on the phone can reflow the text.
- Key taps vibrate on Android only.

## Signing in from the phone

How it works is in [Signing in to other services](phone.md#signing-in-to-other-services).

- The card is found by reading the screen. A program that words its question in an unusual way, or a page that doesn't look like a sign-in (`npm login`), gets none. The address is still a link.
- **A card can show a sign-in that isn't your program's**, from a text that was on the screen before it: you displayed a file with a page and a code, and then started `gh auth login`. What the page itself saw there before the program started, it leaves out. It can't do that for a text that was displayed while the page was in the background or not open on that terminal, or before it was last loaded, for one that had scrolled off a short screen on tmux (with the keyboard up) and is back when there is room again, nor if the program starts within about a second and a half of the text or in one line with the command that showed it (`cat notes.md; gh auth login`). Then only the shell's prompt between the two tells, and these are not recognized:
  - a bare `❯`, `➜` or `>` with nothing in front of it on its line, also as the second line of a longer prompt
  - one that ends in another sign than `$`, `%`, `#`, `>`, `❯` or `➜`, such as `λ` or `»`
  - one with words that change from command to command and are not a user, folder, time or branch, such as how long the last command took

  On macOS and Windows, with such a prompt, it can also be the last program's own, if you start the next one within about a second and a half after that one ended.

  When you come back to the page, the last card stays until the server has said what runs now: a moment, or longer on a slow connection.

  Compare the code with the one your program shows.
- **No card although a program still waits:** after you stopped it with `^Z` or started it with `&` and brought it back with `fg`, and for shell code in the terminal itself (a function, a sourced script, a loop typed at the prompt) that waits with one command after another, such as `sleep 2` in a loop: each counts as another program, and the card goes after a few seconds. The code and the link are in the terminal.
- **Shells it can't recognize:** one on another computer (`ssh`), in a container, in a tmux inside the terminal or started inside another shell (`bash`), and those outside the usual ones (bash, zsh, fish, PowerShell, cmd and some more). There Uptelier sees a program, not a shell at its prompt, so what `cat` shows can get a card. A code from the card is then held back only by the text: something must ask for it on the last line.
- **Short of room** the card is one line, with the site's address and **Show**. Opened there it can cover the line you type on. With only a few rows left, over the terminal, not even the line is shown.
- No card: with ttyd, while you are scrolled back, in a full-screen program, once more than 15 lines have been printed under the address, and for an address over 2,048 characters, which is no link either. A card you put away is back when the page is loaded again.
- **Native engine, started in a wider terminal:** if you then open it on the phone, the line with the cursor is cut at the phone's width and the rest of it is lost. If that line is the question (for a code to paste, or `gh`'s "Press Enter to open github.com"), there is no card. The address is still a link, and the code is still in the terminal. A sign-in that goes back to `127.0.0.1` gets its card, and on tmux all of them do.
- If a program breaks the address over rows itself and the terminal then changes its width, the address is no longer put together. Start the sign-in again.

Going back to the computer (`127.0.0.1`) can't be finished from the phone when

- the sign-in has no `state`, a random value that ties the answer to it. The card says so.
- another sign-in for the same port has no `state` and is still in the terminal's text (the screen and 300 rows above), even if it is over. Clear the terminal and start again, or use [curl](phone.md#without-the-card).
- the answer comes as a form (`POST`) or after a `#`. The phone's address then doesn't hold it, or not in a form that can be passed on.
- the address to go back to is `https://`, or has no port.
- on Linux, **the program that listens is not one of the terminal's own**: in a container, started with `sudo`, or detached from the terminal. It is refused, and there is no "do it anyway". Use the tool's [other command](phone.md#commands-that-work-from-another-device) or [curl](phone.md#without-the-card).

On macOS and Windows Uptelier can't tell whose port it is. It names the port and the path and leaves it to you. On Linux it asks as well, with the program's name, when the sign-in page is of a service it doesn't know, or leads back to another path than that service's own tool uses. The name is that of the file that runs, so for many tools just `node` or `python3`. If another program has taken the port when you say yes, nothing is sent, and the card asks again, with that one's name.

- A code you paste for the program goes to it as typed text. If the program shows it, it stays in the terminal's history.
- The card doesn't send a code if there is a space in it or a character that such codes don't have, if a shell is in front, or if the question is no longer the last thing in the terminal. An agent gets one only for its own sign-in page. An installer that came through a pipe (`curl … | bash`) and asks for the code itself looks like a shell, so it is refused too. If the program does still ask for it, paste it in the terminal.
- The `$BROWSER` way (`UPTELIER_BROWSER_HOOK`) is off by default and has [limits of its own](configuration.md#sign-in-pages-through-browser). With it, a card can stay for up to 10 minutes after the sign-in, if nothing on the screen says that it is over. It sends no notification.

## Agents

- The **+** sheet offers a shell, Claude, Antigravity, Copilot and OpenCode. For others, type the command in a shell, or add a button with `UPTELIER_TOOLS` or [agents.json](agents.md).
- **Continue a Claude conversation** is for Claude only: the 40 newest of the last 30 days. For other agents, type their own resume command.
- Continuing a conversation that is still open at the computer makes two copies write to one history. The app warns only if it was active in the last two minutes.
- **Handing files over** (`bin/handoff`): both machines need a clone of the same repository, no file can be over 100 MB, and only Claude Code can tell another session by itself. For other agents you paste the code. Whoever can read the repository can read the files while they wait. A Claude cloud machine can't delete the branch after receiving; it prints the command for another machine.
- **The ID for messages** of a Claude session is read from a file Claude Code does not document. A new version can move it, and then only the session ID is shown.
- **Antigravity and OpenCode messages** need Node 22.13 or newer on the server, and OpenCode 2. Otherwise their screen is shown.
- **Another conversation opened inside OpenCode** (`/new`, `/sessions`, its tabs) isn't followed: the messages stay with the one the window started with. The same goes for `/clear` and `/resume` in Antigravity on macOS and Windows. **Screen** shows the right one.
- **Two agents of one kind in one folder:** which conversation is whose can be mixed up for Codex, for an OpenCode typed at a prompt, and for Antigravity on macOS and Windows. **Link transcript** corrects it.
- **OpenCode answers** show when a step is finished, not word by word.
- **Lists of earlier conversations** (`claude --resume` and the like): titles are as long as the agent draws them, and Codex cuts them very short on a phone. `claude --resume` lists the current folder; a button under the list opens the one for all folders.
- A run that prints and ends (`claude -p`, `codex exec`, `opencode run`) stays a shell and is not shown as a conversation.
- **Codex** does not say which conversation it opened, so the newest in the folder is taken. Two started in one folder at the same time can be mixed up, and a resumed one shows the terminal until something new is written.
- **Claude Code from before about March 2026**, started by yourself, shows its terminal until the next message is sent.
- Agents inside a WSL distribution or an administrator terminal don't get Uptelier's session hook, so their screen may show instead of their messages.
- **Link transcript** offers at most five conversations, from the same folder and the last 12 hours.
- Uptelier does no automation, on purpose: it schedules, resumes and approves nothing for you.

## Files and git

- Files that look like secrets (`.env`, `.git`, `.ssh`, `*.pem`, `*.key`, logins of tools) never open, and no setting allows them. Git review leaves them out without saying so.
- A linked file outside the project opens after you confirm it, only that one, until it has not been used for 30 minutes (12 hours at most).
- **Recently changed** shows at most 40 files and stops looking after 2.5 seconds, so a file deep in a big project can be missing.
- **Git review** compares with HEAD only: no history, no other branch. Diffs have no code colors or side-by-side view, and new files show no line counts.
- Which terminal works in which worktree is worked out from running processes on Linux only. Elsewhere it goes by the terminal's folder at best.
- The optional worktree hook works only for Claude Code inside tmux.
- **Ask** sends only to an agent that is in front and not waiting for an answer. Otherwise it is refused and your message is kept.
- **Page preview:** a page loads only files of its project and the common script and font libraries (`UPTELIER_PREVIEW_NETWORK=1` lifts this). It reloads by itself only when its own file changes, not its CSS or scripts.
- **Logs** of known chip and FPGA tools open as a summary; any other is plain text up to 1 MiB. One that is written to without a pause is followed live up to 2 MB.
- About 1 MB of colored code scrolls a little roughly on a phone, and switching word wrap there takes up to 2 seconds.

## Viewers

No viewer: DWG, SolidWorks, Inventor, Fusion, Parasolid, JT, Altium, Eagle projects, IFC, VTK and FEA results, HDF5, MAT, AMF, DAE, FBX, 3DS, TIFF. Have the agent export STEP, GLB, DXF, Gerber, CSV or PNG.

| Kind | What to know |
|---|---|
| Pictures | HEIC opens only where the browser can read it, such as Safari |
| glTF, GLB | Data in separate files, Draco, meshopt and KTX2 are refused. Export a plain `.glb` |
| OBJ | Drawn in gray: the colors in `.mtl` are not loaded |
| FreeCAD | Shapes saved in the file only, nothing is recomputed. No meshes, points or parts linked from other files; 5,000 objects at most |
| KiCad | Needs KiCad 6 or later. Single footprints and symbol libraries open as text. At most about 24 other sheets. Built on KiCanvas, which calls itself alpha software |
| DXF | 3D views on a sheet stay blank. Types it can't draw are named in the status line |
| G-code | No subprograms, variables, cutter compensation or true splines, and it says so. The first 2.5 million moves; no binary G-code |
| Gerber | RS-274X only. `.gml`, `.gba` and `.sol` don't open as board files. At most 80 layers |
| Chip layouts | At most 4,096 layers, 400,000 different cells and about 320 MB of shapes. DEF needs the `.lef` next to it for real cell sizes |
| Rule-check reports | 20,000 errors per rule and 200,000 in total can be browsed; the counts stay complete |
| LibreLane | XOR and routing checks open only their logs. `.odb` can only be downloaded |
| FPGA floorplans | Need an extra step in nextpnr, Vivado or Quartus ([how](files.md)). Connections are shown for nextpnr only. From Quartus, only MAX 10 has its full outline |
| Netlists | Over 260 cells a module opens as an overview; at most 900 cells are drawn at once |
| Waveforms | FST opens only once the simulator has closed it. VCD is cut after 30 million changes, and says so |
| Plots | At most 8 curves and 4 cursors |
| Office | No `.doc`, `.xls`, `.ppt`, `.xlsb` or files with a password. Sheets that are only a chart are not shown; EMF/WMF pictures and embedded objects are placeholders. A workbook is cut after 3 million cells |

## Size limits

Above these a file can only be downloaded. Settings are in [configuration.md](configuration.md).

| What | Limit | Setting |
|---|---|---|
| Text and code | 1 MiB | `FILEBROWSER_INLINE_MAX` |
| KiCad | 20 MiB | `FILEBROWSER_ECAD_MAX` |
| Pictures | 25 MiB | `FILEBROWSER_IMAGE_MAX` |
| 3D meshes | 50 MiB | `FILEBROWSER_MODEL_MAX` |
| Other viewers | 100 MiB | `FILEBROWSER_VIEW_MAX` |
| … of them Markdown / SVG / Yosys netlist / STEP, IGES, BREP, FreeCAD | 4 / 40 / 64 / 80 MB | none |
| Audio and video | no limit | |
| A page in the preview, and each file it loads | 50 MiB | none |

Other limits:

| What | Limit | Setting |
|---|---|---|
| Entries shown in a folder | 2,000 | `FILEBROWSER_LIST_MAX` |
| Diff of one file | 1 MiB | `FILEBROWSER_DIFF_MAX` |
| Changed files in git review | 2,000 | `FILEBROWSER_LIST_MAX` |
| Uploaded picture | 10 MB, kept 7 days | `UPLOAD_*` |
| Lines kept per terminal (native) | 5,000 | `UPTELIER_UPTELD_SCROLLBACK` |
| Lines a browser gets on opening (native) | 1,000 | `UPTELIER_UPTELD_ATTACH_SCROLLBACK` |
| Text sent to another terminal | 100 KB | none |
| Typed while offline, sent on reconnect | 64 KB | none |
| A snippet, or a file path sent to the terminal | 200 characters | none |
| Snippets of your own, per session group | 10 | none |

## Windows and WSL

- tmux on native Windows crashes when Claude Code draws its screen. Use the default native engine, or `wsl`.
- With `UPTELIER_ENGINE=wsl` only the chosen distribution, PowerShell and Command Prompt can be opened.
- A computer runs either the native or the WSL2 service, not both.
- The current folder is known only from the prompt of PowerShell, Command Prompt or Git Bash: not in a WSL shell, in a PowerShell started with its own arguments, or on a network folder.
- The hidden password field appears only when the prompt on the screen reads like a password question.
- PowerShell drops table columns that don't fit a phone. This is corrected for folder listings and the process list; pipe other tables to `Format-List`.
- A custom agent you started by hand is not recognized by its process. Give it a `screen` pattern or start it from **+**.
- A second, named Claude started inside the same terminal can give the terminal its name.
- An idle PowerShell takes about 77 MB, against about 1 MB for a shell on Linux.
- Administrator terminals need native Windows. On Linux and macOS, use `sudo`.
- Stopping the Scheduled Task leaves the old server running. Use `scripts/restart-service.ps1`.
- The install replaces node-pty's `conpty.node` with a newer one, because the stable one can crash and take every terminal with it. If the install warns that it could not, that can still happen.
- Inside WSL2, keep the checkout out of `/mnt/c` and use the Linux versions of Node, npm and tmux. Tailscale has to run on Windows.

## Notifications and the installed app

- Notifications are off until `PUSH_ENABLED=1` is in `.env`, and need an https address.
- On an iPhone or iPad they need iOS 16.4 and the app added to the home screen from Safari.
- One that can't be delivered within 60 seconds is dropped; one that needs you is kept for an hour.
- That a reply ends with a question is a guess from its text, and only made for Claude.
- The number on the icon, and its correction from another computer, have not been tried on an iPhone yet. There the silent notification that brings it may be seen or stay.
- If the server restarts while a question at the end of a reply or an error waits, it no longer counts in the number on the icon.
- If the server restarts while a request waits, its repeat after 10 minutes is lost.
- A device can stop getting them without a warning when its subscription expires. Opening the app normally renews it; if not, turn notifications off and on in Settings.
- They name the terminal by what its agent works on, and that can show on a lock screen.
- The installed app needs a connection to your computer; without one there is only an offline page.
- On iOS 26, an app added to the home screen before late December 2026 can stay blurred at the top or leave an empty strip at the bottom. Settings says so in such an app. Remove it and add it again from a new Safari tab; that resets drafts and notifications on that phone.

## Install and update

- In Command Prompt the agent wrappers are macros: they work for a line that starts with the agent's name, not after `&&` or in a script. An argument with a quotation mark inside it makes the agent start without an Uptelier terminal.
- The agent wrappers do not work with `UPTELIER_ENGINE=wsl`.
- The service starts when you log in, not when the computer boots. On a Linux server, run `loginctl enable-linger`.
- On Linux, node-pty is compiled during the install (`make`, `g++`, Python). The steps are written for Ubuntu and Debian, and the service needs systemd.
- There is no uninstall command on macOS and Linux.
- After an update, the native engine keeps its old code until `uptel upgrade`. That waits until every terminal is closed; `--now` ends them.
- A Linux service installed before December 2026 can end its terminals when it restarts. Run `npm run install-systemd` once.
- [Updates by themselves](updating.md) go back to the old version if the new one doesn't start, not if it starts and has a fault. They don't take back what it wrote in `~/.uptelier`.
- `scripts/update.js` has not run on a real macOS or Windows computer, nor from its schedule on any: its tests use stand-ins for the service manager and npm, on Linux.

# Not tested yet

"By hand" means somebody tried it at some point, not that it is repeated for each change.

| | Unit and engine tests | Browser tests | On the real thing |
|---|---|---|---|
| Linux | every change | every change, Chromium | in use |
| Windows 11 | part, every change | by hand | by hand, one build |
| macOS | every change | terminals, by hand | in use; Safari on a computer not tried |
| WSL2 | with Linux tmux in its place | none | last in July 2026 |
| iPhone | | Chromium at its size | by hand |
| Android | | none | emulator, June 2026 |
| Windows 10, tablets, Firefox | none | none | none |

## Devices and browsers

- No automated test uses a real phone, Safari or a real on-screen keyboard. The chat tests can be run in WebKit, only by hand.
- **Not tried on a real iPhone:** a notification that takes the place of an older one (its sound, and that the older one goes), word wrap and the "Try again" messages in files, the rule-check view, the FPGA floorplans, KiCad boards, and whether the installed app fills the whole screen on iOS 26.
- **Not tried on a real Android phone:** everything since the chat view, other keyboards than Gboard, the Back button, and keeping the installed app upright.
- Copying with Cmd+C and selecting with Option+drag were tried in a browser posing as a Mac.
- Checked by hand only: pinch zoom, saving to the phone's files, handing a download to a CAD app.
- No automated test sends a notification through Apple or Google; `npm run e2e:notify` has a push service of its own. Use the test button in Settings.

## Systems

- **CI runs part of the chat tests.** Only `sharedsize`, `notch` and `setup`; the rest (message box, questions, passwords, delivery, two phones) is started by hand. So are the random-tap test (`npm run monkey`) and the load test (`npm run stress`).
- **macOS:** CI has no browser tests there, and there are no capacity figures.
- **Windows:** CI runs the session daemon and 14 other test files, no browser tests, and none for the file browser, git review, links, notifications or agents. The sign-in scenarios of the chat tests and 18 others skip themselves there. Not tried: any other Windows version, PowerShell 7 at phone width, prompts such as oh-my-posh, a stopped WSL distribution, an ordinary network share.
- **Administrator terminals:** the install test is started by hand, from an elevated prompt, and has never been run in CI. It passed on one PC on 2026-12-28.
- `uptel install-task` has a test that no CI job turns on.
- **ttyd:** tested only where it is installed, otherwise skipped without failing. Never with the on-screen keyboard.
- **Node.js 18**, the oldest supported version, is not run by any CI job.
- The picture comparison covers three screens. Terminals, chat and viewers have none.
- Opening a file the server has no permission to read was not tested end to end.

## Agents

- **CI never starts a real agent.** It uses a stand-in that follows a script. No automated test holds a full conversation with a model.
- **Antigravity's first start** was tried with the real program up to the terms; accepting them, and signing in with a real code or a company address, was not. Its message box, command menu, `/model` and `/config` were read from the real 1.6.7, and opened, searched and closed there from a phone-sized page, settings opened and left again too; changing an effort, saving a setting, what its "other..." asks for, and trusting a folder were tried with a stand-in only or not at all. Its **permission questions and busy line** are written from its documentation. Its messages were checked against real conversations.
- **OpenCode 2.6** was tried on Linux with a full conversation, permission and tick-box questions included, against a local stand-in for the model. Not tried on Windows or macOS.
- **Codex, Copilot, Gemini, Qwen Code and Crush** were tried without an account. What follows after a message is sent, their permission questions included, was not seen. None was tried on Windows. Questions with tick boxes were tried in the real Claude Code, Gemini CLI and Qwen Code on Linux, against a local stand-in for the model.
- **Claude Code's list of background tasks, and questions longer than the screen,** were tried with the real Claude Code 2.1.358 on Linux at a phone's width, against a local stand-in for the model. Its list can also hold monitors, workflows and cloud sessions; those were not seen.
- **Sent while the agent works** (queued messages, slash commands, Stop) was tried with the real Claude Code 2.1.358 and, but for Stop, OpenCode 2.6 on Linux, against a local stand-in for the model, on an emulated iPhone. `npm run e2e:midturn` repeats it; CI does not. Not tried with other agents.
- **Settings as a list to tap** (`/effort` and `/model` in Claude Code; `/models`, `/agents`, `/variants`, `/themes`, `/connect` in OpenCode) are read from the screens of those two versions. Claude's other dialogs (`/config`, `/permissions`, `/theme`, `/memory`, `/plugin` and the like) are read by how they are laid out, from recordings of 2.1.358; only `/config` and `/permissions` were also tried on a phone-sized page with the real program. Antigravity's own lists were not seen (its terms come first); numbered ones show as a question.
- **Codex messages** were written from its public source and never seen with a real conversation. **Gemini** after 0.31 has a new file format, also written from source.
- **What is left of the plan** was tried with the real Claude Code (2.1.200 to 2.1.358), Codex 0.180 and Copilot CLI 1.0.129 on Linux, against a local stand-in for their makers' servers, not with an account. Antigravity's was written from one real answer, with one group of models and all of it left; what it says when signed out or used up was not seen.
- **Starting with arguments** was made for the versions below; others may differ.

| Agent | Version | Lists, and starting with arguments |
|---|---|---|
| Claude Code | 2.1.358 | tried: list, search, open, `--continue`, `-p` |
| Qwen Code | 0.32 | tried: list, open |
| Copilot CLI | 1.0.129 | tried without signing in: list, open |
| Codex | 0.180 | list and search tried; opening one could not be seen, its servers were blocked |
| Gemini CLI | 0.74 | from its help text |
| Antigravity CLI | 1.6 | from its help text; `-p` tried |
| OpenCode | 1.19, 2.6 | from its help text; `--session` tried |
| Crush | 1.2 | from its help text |

- Showing the messages of a Claude that was already running was tried with the real program on Linux only.
- That a conversation stays one after a font or width change was checked with a stand-in, on the native engine.

## Viewers

- **Quartus floorplan:** MAX 10 in Quartus 23.1 only. Other Intel families are untested.
- **Vivado floorplan:** one routed Artix-7 design in 2025.1. Other families, and colors by block on a real design, are untested. No automated test runs the script.
- **Vivado reports:** one small design in 2025.1. Not covered: other versions, `report_cdc` without `-details`, a design that failed to route.
- **Questa, UVM and Xilinx ISE logs:** single messages, no logs of real runs.
- **Rule-check view:** no report of a full-size chip.
- Speed, memory and 3D drawing on a real phone are not measured.

## Sign-ins

- **No sign-in was completed with a real account from a phone**, neither with a real phone nor to the end of any real tool. How far each command was tried is in [the table](phone.md#commands-that-work-from-another-device). `gcloud`, `az` and `wrangler` were not run at all, so whether the card recognizes them is an assumption.
- **Not tried on an iPhone or iPad**, neither Safari nor the installed app. It is not known whether the address of a page that can't be reached can be copied whole there. If it can't, use a command that needs no such step.
- **Android:** in Chrome 113 on an Android 14 emulator that address could be copied whole, also from the kind of window an installed app is expected to open, and the first page was still as it was left. The first page was a small test page, not Uptelier. Not tried: a real phone, a newer Chrome, Firefox, Samsung Internet, and Android closing Uptelier in the meantime.
- The card is tested in Chromium on Linux, at the size of a phone and of a computer, against a stand-in for the tool. Its question before passing on to a program behind an unknown page is tested against the real server on Linux. The form it has on macOS and Windows, with the port alone, was only tried with a made-up answer of the server. The card's tests are skipped on Windows.
- Passing on is tested on tmux and on the native engine, on Linux. With the real `aws login` 2.36.33, a wrong `state` was held back and the right one reached the program.
- `UPTELIER_BROWSER_HOOK` was not run on macOS, nor with a real tmux older than 3.2.
- The [`curl` line](phone.md#without-the-card) was run in `bash` on Linux with a stand-in for the tool, not in `zsh` and not on macOS.

## Open questions

- **`handoff` to a real computer:** not tried yet, nor on Windows or macOS. Sending from a Claude cloud machine through GitHub, and receiving on one, worked on 2026-12-29.

Seen, not explained:

- On Windows, a 28 KB paste through `uptel attach` once stopped 763 bytes short. 20 repeats passed.
- On Windows, two tests of the native engine failed now and then on a busy PC.

# Keeping this page right

A change that leaves something out, or untried, adds a line here. One that fixes or tests it removes the line. Say what was tried, with the version and the device; "tested" alone does not help the next person.
