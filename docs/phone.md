# On the phone

The list, [the messages view](#the-messages-view), [the phone on its side](#on-its-side), the key bar, snippets, uploads, what gestures do, [settings](#settings), and [signing in to other services](#signing-in-to-other-services). Files have [a page of their own](files.md), and so do [notifications](notifications.md).

## List view
- **☰** brings the list over the terminal. Its badge counts the other terminals that need you
- **Tap** a session card — opens the terminal
- **What a row says** — whether its agent is working, done, stopped or idle, or needs a permission or a choice, with the question. A shell is running or idle, or rang the bell
- **Swipe left** on a card — reveals **Close**. It asks first: whatever runs in the terminal stops
- **Swipe right** on a card — reveals a bell, once this device gets notifications. Tap it to mute that terminal, hold it to mute its whole session. A muted one is still heard when it needs you
- **Tap a section's name** — collapses or opens that project
- **⋯** on a card, or a tap on the open terminal's title — **Name and details**: its name, a note on what it is for, its status and folder, **Open somewhere else…**, an agent's session ID, and **Close terminal**. For a shell also **Tell me when it goes quiet**
- **+** button — a new terminal with an agent or a plain shell. A name is optional. You choose the folder, and the shell where the computer has several. **Continue a Claude conversation…** is there too ([more](terminals.md#moving-between-devices))
- **When another terminal needs you**, a banner says which one and what it wants. Tap it to go there. For a question with one choice to pick, **Answer** shows the choices as buttons, without leaving the terminal you are in

## Terminal view
The terminal itself. A phone shows [the messages](#the-messages-view) first; the button beside the title switches between the two, and the device remembers your choice.

- **Swipe up/down** — scrolls the terminal's history. A program that takes the mouse, as many agents do, gets the swipe and scrolls itself. A plain shell in tmux enters copy-mode
- **Tap** — focuses the terminal for typing, and leaves copy-mode. On a link it opens the link
- **Hold a finger on the text** — opens **Copy or send text**, also in the ⋮ menu, and ⧉ in the messages. Tap a line and drag the handles, then copy, or **Send to session** to paste it into another terminal. It opens with about the last 1,500 lines, and with nothing selected it takes all of those; **∞** loads the full history
- **⋮ → Scroll up**, **Scroll down** — hold for continuous scrolling, as a fallback
- **⋮ → Jump to live**, or **↓ Latest** in the messages — back to the end, also in an agent that scrolls by itself (full screen)
- **Pinch/double-tap zoom** — disabled. In the messages, two fingers change the size of the text

## The messages view

An agent's conversation as chat, or a shell's output as text that wraps, with a message box below. It is what a touch device shows first. Agents whose conversation Uptelier can't read (Qwen Code, Crush, [custom ones](agents.md#custom-agents)) show their screen here.

- **Above the box** it says where your text goes: a shell, an agent, or another program. Tap that to correct it, for example when a shell runs inside `ssh`
- **Suggestions** — `/` lists an agent's commands, `@` its files. Tap one to put it in the box
- **Enter** sends, **Shift+Enter** starts a new line. A message you sent shows whether it was delivered
- **A draft stays with its terminal** while you look at another. If the program it was written for has ended, it is not sent to whatever is there now until you say so
- **Run in the shell after** — while a program runs, this keeps a command and runs it when the program ends
- **A password prompt** turns the box into a hidden field. What you type there is not kept
- **Stop**, beside the agent's status, interrupts it
- **The row of keys** — Esc, ⇧Tab (changes Claude's mode), arrows, ^C, Tab. **Screen** shows the agent's own screen under the messages
- **Paperclip** — attaches [an image](#image-upload-). The microphone is explained in [Speaking](speech.md)
- **Tool calls** are folded up; tap one for what it did. A file in it opens, and one the agent edited opens as its diff

## An agent's question
- A question with choices shows as buttons under the messages. **Tick boxes:** tap to tick or untick, then **Submit** (**Next** or **Done** where the agent calls it that)
- **Show more options** — the agent shows only part of a long list; this fetches the rest
- **An answer of your own** — write it in the message box and Send, or tap the "Type something" row first. With tick boxes it is ticked with the others; Submit sends them all. When Claude asks leave for something, what you write goes with **No**, as what to do instead
- A long question of Claude's shows whole, with all its options, also where its screen has room for one
- **You were writing a message** when Claude asked: tap an option and the message stays in the box, unsent. Send makes it the answer; a question that comes up just as you tap Send leaves the message where it is
- **A dashed tick box** is one that Claude's screen hasn't shown since you opened the terminal: **Show more options** looks
- Tried with Claude Code, Gemini CLI, Qwen Code and OpenCode. In OpenCode an answer of your own to a question with tick boxes is typed in the terminal
- **Settings an agent lets you pick from** (`/effort`, `/model`, `/config`, `/permissions`, OpenCode's `/models`, `/agents`, `/themes`) show the same way, for Claude Code, OpenCode and Antigravity (`/model`, `/config`) alike: tap one, a long list can be searched. In Claude Code a button then says for how long: **Save as default** or **This session only**. `/model` also has the **Ultracode** switch of `/effort`: it is set once you have confirmed the model, and always for this session only. In Antigravity's `/config` a tap opens a setting: mark a value, then **Save**, or **Back** to the list. A message typed meanwhile is kept until you have picked or cancelled
- **Setting up an agent on the phone:** the first pages of Claude Code and Antigravity (signing in, colors, terms) are buttons too; a sign-in code is pasted into the message field

## On its side

Turn the phone for what is wide: a table, or an agent's settings and numbers, which it cuts off at the width of an upright phone.

- The keys and the message box are one row. Swipe the keys sideways for the rest of them
- `/config` and `/model` show two settings in a row, with the search and the buttons above them
- An agent's own page (**Screen**) is higher than the phone then. Swipe to see all of it
- While you type, the header is away, and so is the word that another terminal needs you. Close the keyboard to have them back
- What you were reading stays at the top when you turn the phone
- It follows the phone's own rotation lock. On an iPhone that is in the Control Center

## Signing in to other services

A program in a terminal wants you to sign in: `aws login`, `gh auth login`, an agent. With nobody at the computer, whether that works from the phone depends on what happens after you approve.

| Style | After you approve | From a phone |
|---|---|---|
| **A code to paste** | The page shows a code, and the terminal asks for it | Made for it: any device will do |
| **A code to type** (device code) | You typed the terminal's code on the page, and the program notices by itself | Made for it: any device will do |
| **Back to the computer** | The page goes on to `http://127.0.0.1:<port>/…`, where the program listens | Not without the last step below |

`127.0.0.1` always means "this device". The program listens on your computer, but the page is open on the phone, so the phone looks for it on the phone and finds nothing. The approval has worked; only its answer is stuck.

### The sign-in card

While a program waits for a sign-in, a card shows the site's real address with **Open page** and **Copy link**, in the messages and over the terminal. Nothing opens by itself. Then, by style:

- **A code to paste:** paste it into the card, **Send**. It is typed into the terminal only if it looks like a code and the program still asks for one. It isn't sent when a shell is in front, and into an agent only for that agent's own sign-in page. If the card won't send it and the program still asks, paste it in the terminal itself.
- **A code to type:** the code in large type, and **Copy code and open page**. Only go on if you started this sign-in yourself: whoever gave you the code gets in with your account.
- **Back to the computer:** a field for the address the page ended on, and where one is known, a command that needs no such step.

**Where there is no room for all of it**, with the keyboard up or while an agent asks something, the card is one line: the site's address and **Show**. Tap that for the rest, and **Less** for the line again.

**×** puts the card away. The card goes by what is on the screen: it can miss a sign-in, a program can print a false one, and sometimes it shows one from [a text that was there before](limitations.md#signing-in-from-the-phone). Read the address before you open it, and compare a code with the one your program shows.

### Finishing one that goes back to the computer

1. **Open page**, sign in and approve.
2. The browser says that the page can't be reached. That is expected.
3. Copy the **whole** address of that page. In Chrome on Android, tap the address bar, then the two squares next to the address. (The bar goes empty when you tap it; the address is not lost.) If the page opened in a window with an × at the top left, hold the address instead. Use the browser's own copy button: holding the text selects only a piece of it. On an iPhone this step has not been tried yet.
4. Switch back to Uptelier, paste it into the card, **Pass on**.

Uptelier requests that address once, on the computer. "Passed on" means the program has it; whether you are signed in, the terminal says. These codes don't last long, so do it in one go. If the card says that the address is from an earlier attempt, open the page again from the card.

Sometimes it asks before it sends anything. For a sign-in page Uptelier doesn't know, or one that leads back to an unusual path, it names the program that would get the answer: "node listens on port 3987 in this terminal. Pass the answer on to /callback there?" (The name is often that of the language a tool is written in, such as `node` or `python3`.) Say yes only if you started this sign-in and that is the program you started: a text on the screen can also name another server of yours. The yes is for that program: if another one listens there by the time you tap it, nothing is sent and you are asked about that one. After about a minute the question is withdrawn. On macOS and Windows it always asks, and only names the port and the path, because it can't see there which program listens. What else it checks: [security.md](../security.md#passing-on-a-sign-in).

### Commands that work from another device

Shorter, where there is one. The card offers those marked ●: a tap puts the command into the message box, or copies it, and never runs it. Stop the waiting program (`^C`) first.

| Service | Command | Style | Tried |
|---|---|---|---|
| Claude Code | `claude` | paste a code | first screen (2.1.358) |
| AWS | `aws login --remote` ● | paste a code | up to its question for the code (2.36.33) |
| AWS | `aws login` | back to the computer | up to passing on a made-up code, which AWS refused (2.36.33) |
| AWS SSO | `aws sso login --use-device-code` ● | type a code | no; the option is in the help of 2.36.33 |
| GitHub | `gh auth login`, with a web browser | type a code, then Enter in the terminal | up to showing the code (2.45.0) |
| Copilot CLI | `copilot login` | type a code | up to showing the code (1.0.24) |
| Google Cloud | `gcloud auth login --no-launch-browser` ●, also `gcloud auth application-default login --no-launch-browser` ● | paste a code | no |
| Azure | `az login --use-device-code` ● | type a code | no |
| Cloudflare | `wrangler login --device` ●, from 4.119.0 | type a code | no |
| Codex | `codex login --device-auth` ●, if your workspace allows it | type a code | no; the option is in the help of 0.180.0. `codex login` up to its page |

**None of these has been completed with a real account from a phone yet**, and "no" means the command comes from the maker's documentation. See [what has not been tried](limitations.md#sign-ins).

### Without the card

For a program the card doesn't recognize, or to do it by hand on macOS, Linux or WSL. Leave the program waiting, copy the address as above, and open a **second terminal on the same computer**. Run this, paste the address when it waits, press Enter:

```bash
read -r address; printf 'url = "%s"\n' "$address" | curl --noproxy '*' -gK -
```

**The address holds a one-time code**, and this line keeps it to itself. `read` keeps it out of the shell's history, and `curl` reads it from the pipe (`-K -`), because every user of the computer can see the arguments of a command that runs. `--noproxy '*'` is there because `curl` would otherwise send the whole address to your proxy, if `http_proxy` or `all_proxy` is set, and the program would hear nothing. `-g` leaves brackets in the address alone. Tried in `bash` on Linux. Only request an address from the attempt that waits now: a wrong one can end the sign-in (`aws login` 2.36.33 does that).

## What Claude runs in the background

- **N in background**, above the message box, lists the commands and agents that Claude Code has running. The messages stay in view, and so does what you were writing
- **Tap one** for its command, run time and latest output. **Stop** asks once more, then stops it
- **Close** ends the list; so does sending a message
- The list is Claude's own (`/tasks`): opened with the arrow keys or at the computer, it looks the same here

## Mobile keybar

A floating bar in the terminal view exposes keys the OS soft keyboard doesn't have. (The messages have [a row of their own](#the-messages-view).) A ⌨ FAB sits in the bottom-right by default; tap to expand. It also auto-expands when you tap inside the terminal (keyboard is about to open).

```
The bar (swipe it sideways):  Esc | Tab | ↑ | ↓ | ↵ | ^C | Ctrl | Shift | ← | → | Esc² | 📎     fixed at the end: ⋯ | ×
⋯ opens, over the terminal:   Home | End | ⌫ | Del | ⌃W | ⌃U | ⌃K
                              /plan | /clear | /compact | /think | think | + | …custom
```

- The bar is **one row**, so the terminal keeps its height. In a row that scrolls a key is sent as you let go of it, and a swipe sends nothing
- **`Esc²`** sends two Escape keys back-to-back — Claude's conversation rewind menu
- **`^C`** is `Ctrl+C` (orange to flag it)
- **`Ctrl` / `Shift`** are sticky-key toggles: tap once to **arm** (applies to the next key, then disarms), tap twice to **lock** until tapped again. Combined with another key on the bar, they send the chord (e.g. `Shift` armed + `Tab` → `S-Tab` cycles plan mode in Claude). One that is on stays in sight however far the bar is swiped
- **Arrows, ⌫ and Del** have hold-to-repeat — useful for paging through pickers (initial 250ms, then 80ms per repeat)
- **`⋯`** opens the text-editing keys (Home / End / ⌫ / Del / ⌃W del-word / ⌃U clear / ⌃K kill-to-eol) and the macros (see below). They float over the terminal, which keeps its size; its picture moves up so the line you are typing on stays in sight. A tap anywhere else closes them, and so does sending a macro
- **`📎`** opens the native file picker to upload an image and drop its absolute path on the prompt — see [Image upload](#image-upload-) below
- **`×`** dismisses the bar back to the FAB. Long-press it to open the settings drawer.
- The terminal ends just above the bar, and above the keyboard when it is up, so the prompt stays visible

## Snippet macros

Tap a macro to drop its text on the prompt. **Nothing auto-submits** — you review what landed and then press `↵` yourself.

- Defaults: `/plan`, `/clear`, `/compact`, `/think`, and a `think` prefix (`"think hard about "`) you can finish typing
- Custom macros: tap the **`+`** at the end of the row → enter a label (≤14 chars) → enter the text (≤200 chars). Stored in `localStorage`; up to 10 per session.
- Delete: **long-press** a custom macro (the green-tinted ones, 700ms), let go, and confirm. Defaults can't be deleted.
- Reorder: long-press a custom macro and drag it onto another.

## Image upload (📎)

Tap **📎** in the keybar (at the end of the row), the paperclip in the message box, or **⋮ → Attach image** to open the native file picker — on iOS and Android this includes a "Take photo" entry alongside the gallery. After selecting/capturing, the dashboard uploads the file to the server (`~/.uptelier/uploads/<timestamp>-<hex>.<ext>` by default), then drops the **absolute path followed by a space** into the active terminal as literal text (`tmux send-keys -l` on the tmux engine; no key interpretation, so a malicious filename can't inject `Enter` or `C-c`). Nothing auto-submits; you finish typing surrounding text and press `↵` yourself.

A toast at the top of the screen shows the uploaded path; **tap the toast to copy it** to the clipboard. Failures (size, MIME, disk) surface in the same place.

Defaults: 10 MB cap, `image/png|jpeg|webp|gif|heic|heif` allowlist, 7-day retention (sweep at startup and every 6 h). Tunable via the env vars in the [Configuration](configuration.md) table.

**Privacy note:** uploads are saved **as-is**, with original EXIF intact (GPS coordinates, device model, timestamps). Rationale: the user explicitly chose to share the image with an agent that will likely forward it to a third party (Anthropic/Google/GitHub); stripping EXIF silently would be paternalistic and might surprise users who want location metadata available. If you want EXIF stripped, strip it before upload.

## Settings drawer (long-press `×`)

A bottom-sheet drawer for tailoring the bar to your hub. Hidden keys vanish from the visible layout entirely (the underlying endpoint still works if you re-enable them later).

- **Hideable:** Esc, Tab, ↵ Enter, Esc² (rewind), Arrows (grouped), ^C, Home/End/Del, ⌫, ⌃W/⌃U/⌃K
- **Not hideable:** Ctrl, Shift, 📎, ⋯, ×, FAB — these are access points; hiding them would brick the UI
- **Keyboard tracking:** a single checkbox to manually pin the keybar above the keyboard (320 px floor on `--kb-bottom`). Use it as an escape hatch when auto-tracking misbehaves on your device. It ends when the keyboard closes; a tap on the pin in the bar ends it sooner.
- **Terminal theme and accent:** colors for this window only, instead of those in [Settings](#settings)
- **Per-session storage:** preferences save to `uptelier:hidden-keys:<session>`, `uptelier:macros:<session>`, `uptelier:pin-height:<session>`. Each hub keeps its own layout.
- **Reset to defaults** clears the current session's hide list back to "everything visible."

## Settings

The gear above the list. These are kept on the device you set them on, except the icon color and what is under Speaking: those belong to the computer.

- **Terminals:** the order of the list, and whether the app opens the last terminal when it starts (it does unless you turn it off)
- **Notifications:** turn them on or off for this device, choose [which ones it gets](notifications.md#what-each-device-gets), and send a test. They have to be on in the server first (`PUSH_ENABLED=1`, see [Configuration](configuration.md))
- **Speaking** and **Icon color:** see [Speaking](speech.md) and [A color for each computer](setup.md#a-color-for-each-computer)
- **Theme:** five dark ones and three light ones, or **Auto** to follow the device
- **Text:** font and size for shells and for messages separately, and the size of the app's own text
- **Terminal theme** and **Terminal accent:** other colors for terminals than the app has, also for each agent
- **Version:** which version this is and where it runs from
