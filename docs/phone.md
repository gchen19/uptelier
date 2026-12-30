# On the phone

The key bar, snippets, uploads and what gestures do. Files have [a page of their own](files.md).

## List view
- **Tap** a session card — opens the terminal
- **Swipe left** on a card — reveals kill button
- **Tap a section's name** — collapses or opens that project
- **⋯** on a card — name and details
- **+** button — create a new named session (claude or bash)

## Terminal view
- **Swipe up/down** — scrolls terminal history (auto-enters tmux copy-mode)
- **Tap** — exits copy-mode and focuses terminal for typing
- **Hold scroll buttons** — continuous scrolling as fallback
- **⋮ → Jump to live**, or **↓ Latest** in the messages — back to the end, also in an agent that scrolls by itself (full screen)
- **Pinch/double-tap zoom** — disabled

## An agent's question
- A question with choices shows as buttons under the messages. **Tick boxes:** tap to tick or untick, then **Submit** (**Next** or **Done** where the agent calls it that)
- **Show more options** — the agent shows only part of a long list; this fetches the rest
- **An answer of your own** — write it in the message box and Send, or tap the "Type something" row first. With tick boxes it is ticked with the others; Submit sends them all. When Claude asks leave for something, what you write goes with **No**, as what to do instead
- A long question of Claude's shows whole, with all its options, also where its screen has room for one
- **You were writing a message** when Claude asked: tap an option and the message stays in the box, unsent. Send makes it the answer; a question that comes up just as you tap Send leaves the message where it is
- **A dashed tick box** is one that Claude's screen hasn't shown since you opened the terminal: **Show more options** looks
- Tried with Claude Code, Gemini CLI, Qwen Code and OpenCode. In OpenCode an answer of your own to a question with tick boxes is typed in the terminal
- **Setting up an agent on the phone:** the first pages of Claude Code and Antigravity (signing in, colors, terms) are buttons too; a sign-in code is pasted into the message field

## What Claude runs in the background

- **N in background**, above the message box, lists the commands and agents that Claude Code has running. The messages stay in view, and so does what you were writing
- **Tap one** for its command, run time and latest output. **Stop** asks once more, then stops it
- **Close** ends the list; so does sending a message
- The list is Claude's own (`/tasks`): opened with the arrow keys or at the computer, it looks the same here

## Mobile keybar

A floating bar inside each session view exposes keys the OS soft keyboard doesn't have. A ⌨ FAB sits in the bottom-right by default; tap to expand. It also auto-expands when you tap inside the terminal (keyboard is about to open).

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
- Delete: **long-press** a custom macro (the green-tinted ones, 700ms) and confirm. Defaults can't be deleted.

## Image upload (📎)

Tap **📎** in the keybar (at the end of the row) to open the native file picker — on iOS and Android this includes a "Take photo" entry alongside the gallery. After selecting/capturing, the dashboard uploads the file to the server (`~/.hearthbay/uploads/<timestamp>-<hex>.<ext>` by default), then drops the **absolute path followed by a space** into the active pane via `tmux send-keys -l` (literal mode — no key interpretation, so a malicious filename can't inject `Enter` or `C-c`). Nothing auto-submits; you finish typing surrounding text and press `↵` yourself.

A toast at the top of the screen shows the uploaded path; **tap the toast to copy it** to the clipboard. Failures (size, MIME, disk) surface in the same place.

Defaults: 10 MB cap, `image/png|jpeg|webp|gif|heic|heif` allowlist, 7-day retention (sweep at startup and every 6 h). Tunable via the env vars in the [Configuration](configuration.md) table.

**Privacy note:** uploads are saved **as-is**, with original EXIF intact (GPS coordinates, device model, timestamps). Rationale: the user explicitly chose to share the image with an agent that will likely forward it to a third party (Anthropic/Google/GitHub); stripping EXIF silently would be paternalistic and might surprise users who want location metadata available. If you want EXIF stripped, strip it before upload.

## Settings drawer (long-press `×`)

A bottom-sheet drawer for tailoring the bar to your hub. Hidden keys vanish from the visible layout entirely (the underlying endpoint still works if you re-enable them later).

- **Hideable:** Esc, Tab, ↵ Enter, Esc² (rewind), Arrows (grouped), ^C, Home/End/Del, ⌃W/⌃U/⌃K
- **Not hideable:** Ctrl, Shift, ⋯, /, ×, FAB — these are access points; hiding them would brick the UI
- **Keyboard tracking:** a single checkbox to manually pin the keybar above the keyboard (320 px floor on `--kb-bottom`). Use it as an escape hatch when auto-tracking misbehaves on your device.
- **Per-session storage:** preferences save to `hearthbay:hidden-keys:<session>`, `hearthbay:macros:<session>`, `hearthbay:pin-height:<session>`. Each hub keeps its own layout.
- **Reset to defaults** clears the current session's hide list back to "everything visible."
