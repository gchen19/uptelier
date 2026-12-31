# Agents

## Antigravity, OpenCode and Gemini

- **Antigravity CLI** (`agy`) and **OpenCode** 2 have a button under **+** and a
  messages view. Both keep their conversations in a database, which the server
  can read with Node 22.13 or newer; with an older one their screen is shown.
- **Typed at a shell prompt** they are recognised as well, by the command and by
  the process, and the page switches as it does for a button. The messages show
  once the first one is sent, because the conversation is only made then.
- **OpenCode** asks for permission with a row of buttons that has no numbers.
  "Allow once" on the phone can't turn into "Always allow": the keys for each
  are chosen from what the screen says (`opencodePrompt` in `public/agents.js`).
- **Antigravity's first start** can be done on the phone: signing in (a button
  opens Google's page; the code it gives you goes into the message field), the
  colors, and the terms with the question about sharing data. Those are yours
  to answer: the card shows the whole text and both links, ticks nothing, and
  offers "Done" only once the end of the page was on the screen.
- **Gemini CLI** has no button any more. Google closed it to personal accounts
  on 18 June 2026 and points them to Antigravity; it goes on for Code Assist
  Standard and Enterprise and for paid API keys. It is still recognised and
  shown as before. To have the button back:
  `UPTELIER_TOOLS={"gemini":{"label":"Gemini","cmd":"gemini"}}`.

## What is left of the plan

In the New terminal sheet each agent's button is a bar: the strong part is what
is left, the faded part is used up, and the number says it. With several limits
it is the one you reach first; from 25% down it also says when that limit
resets. Holding the mouse over the button lists every limit. "Sign in" and "Not
installed" are said there too, and the button still opens the agent.

| Agent | What is asked | What counts |
|---|---|---|
| Claude Code, 2.1.200 or newer | `claude -p /usage` | 5 hours and week. A week for one model only is in the list, not in the bar |
| Codex | `codex app-server` | the plan's 5 hours and week, or your spending limit |
| Copilot CLI | `copilot --headless` | the month's premium requests |
| Antigravity CLI, 1.5.22 or newer | `agy usage --json` | the week, of the group of models with the most left. Asked only once it has held a conversation on this computer: before that it may open its sign-in page |
| OpenCode | nothing | only whether it is installed |

- The agent's own program is asked, and it asks its maker with your sign-in.
  Uptelier reads no credentials. No prompt is sent, so asking uses nothing up,
  and your Claude hooks and MCP servers are not started for it.
- It is asked when the sheet opens, and not again for five minutes (half an hour
  for a plan without a limit). On Windows a missing agent gets no "Not installed".
- Nothing is shown for an API key (it has no plan), for an agent in a WSL shell,
  with `UPTELIER_ENGINE=wsl`, or when `UPTELIER_TOOLS` starts it with something in front (`env … claude`):
  those may use another account.
- `UPTELIER_USAGE=0` turns it off.

## Custom agents

The phone chat view knows Claude Code, Antigravity CLI, Gemini CLI, Copilot CLI,
Codex, OpenCode, Qwen Code and Crush. What it can't turn into buttons (a help page, a settings
list) is shown as it is, with large keys to drive it. Any other terminal AI
coding CLI can be added in `~/.uptelier/agents.json` (`~/.hearthbay/agents.json`
if [that folder](setup.md#coming-from-hearthbay) has not been moved), with
no code changes and no restart (the file is re-read when it changes). The
CLI then gets the linked composer (your typing goes into its input line),
its slash commands as suggestions, its numbered choices as tap-to-answer
cards, its busy line as status, and a button in the New terminal sheet.

```json
{
  "aider": {
    "label": "Aider",
    "cmd": "aider",
    "prompt": ">",
    "box": "line",
    "choice": "enter",
    "commands": ["/add  Add files to the chat", "/drop  Remove files", "/undo  Undo the last commit", "/help  Help"]
  }
}
```

| Key | Default | Meaning |
|---|---|---|
| `label` | the id | Display name |
| `cmd` | none | Launch command; adds a button to the New terminal sheet |
| `process` | `cmd`'s program, else the id | How it shows in the process list: a program name or `"/regex/"`. Lets a hand-started copy be recognised (macOS/Linux) |
| `prompt` | `❯›>` | Glyph(s) its input line starts with |
| `box` | `rule round square half` | How the input line is drawn: `rule` (─── above and below), `round` (╭╮╰╯), `square` (┌┐└┘), `half` (▀▄), `line` (a bare prompt row), or `any` |
| `screen` | none | `"/regex/"` for text only it shows: lets the screen alone identify it (Windows, or started under another name) |
| `working` | an "esc to interrupt/cancel" line | `"/regex/"` for its busy line |
| `mode` | none | `"/regex/"`; the first group is shown as its mode |
| `footer` | none | `"/regex/"` for rows under the input that are never suggestions |
| `commands` | none | Slash commands: `"/name  description"` strings or `{ "name", "desc" }` |
| `choice` | `key` | Answering a numbered choice: `key` (the digit, as full-screen TUIs take it) or `enter` (digit and Enter, for line-based CLIs) |

Ids are lowercase (`a-z`, `0-9`, `-`, `_`), start with a letter and have at most
32 characters; there can be 32 agents. The built-in ones (`claude`, `agy`,
`gemini`, `copilot`, `codex`, `opencode`) can't be redefined, and `generic`,
`shell` and `auto` are taken. Mistakes are logged by the
server as `[agents] ...` and that entry is skipped. Custom agents have no
conversation (bubble) view: the chat view shows their screen. The browser
receives the patterns but never the launch commands.

## Where the messages come from

The messages view shows the conversation the agent itself keeps on the
computer; nothing is copied. How Uptelier learns which one belongs to a
terminal depends on the agent:

- **Claude Code and Gemini CLI** are started with an extra settings file whose
  hooks report it. Your own settings and hooks stay as they are.
- **Copilot CLI and OpenCode** 2 are started with a session ID Uptelier chose.
- **Codex and Antigravity** are not asked: Uptelier finds the conversation they
  began in that folder. On Linux it sees which one Antigravity has open.

An agent you started by hand is linked once it has written something, or you
pick its conversation from a list. If its files are not in the usual place
(`CLAUDE_CONFIG_DIR`, `CODEX_HOME`, `GEMINI_CLI_HOME`, `XDG_STATE_HOME` for
Copilot, `XDG_DATA_HOME` and `XDG_CONFIG_HOME` for OpenCode), set the same
variable for the server. `UPTELIER_CHAT_TRANSCRIPT=0` starts Claude Code and
Gemini CLI without the extra settings file.

## Started with arguments

What an agent is started with decides what the chat view shows. The rules are
one table, `SPEC` in `public/agent-start.js`, used by the page (the line you
type) and by the server (the process list).

| Started so that it… | Examples | The chat view |
|---|---|---|
| opens a list of earlier conversations | `claude --resume`, `codex resume`, `codex fork`, `qwen -r`, `copilot --resume` | shows them as rows to tap, page by page; **Screen** shows the terminal instead |
| goes on with one | `claude -c`, `claude -r <id>`, `codex resume --last`, `gemini -r`, `agy -c`, `opencode -c`, `crush -C` | waits for the conversation instead of saying it is ready for a first message |
| has its first message already | `claude "fix it"`, `gemini -i "…"`, `agy -i "…"`, `opencode --prompt "…"` | the same |
| prints an answer and ends | `claude -p`, `gemini -p`, `agy -p`, `copilot -p`, `qwen "…"`, `codex exec`, `opencode run`, `crush run` | stays a shell: it is a command with output, there is nobody to chat with |

- The same letter means different things: `-p` prints in Claude, Gemini, Copilot,
  Antigravity and Qwen, and names a profile in Codex. `-c` continues in Claude,
  Antigravity, Qwen and OpenCode, sets an option in Codex and a folder in Crush.
- A list is read off the screen (`parseSessions`), so it also works for one
  opened from inside the agent, and a title is as long as the agent draws it.
- A tap moves the agent's own marker first, and Enter is only sent once the
  screen shows the marker on that row. Qwen opens the wrong conversation when
  arrows and Enter arrive together.
- A new agent, or a changed option, is a change to `SPEC` plus a line in
  `lib/agent-start.test.js`; a new list layout is a captured screen in
  `lib/fixtures/pickers`.
