# Custom agents

The phone chat view knows Claude Code, Gemini CLI, Copilot CLI, Codex, OpenCode,
Qwen Code and Crush. What it can't turn into buttons (a help page, a settings
list) is shown as it is, with large keys to drive it. Any other terminal AI
coding CLI can be added in `~/.hearthbay/agents.json`, with
no code changes and no restart (the file is re-read when it changes). The
CLI then gets the linked composer (your typing goes into its input line),
its slash commands as suggestions, its numbered choices as tap-to-answer
cards, its busy line as status, and a button in the New window picker.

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
| `cmd` | none | Launch command; adds a New window button |
| `process` | `cmd`'s program | How it shows in the process list: a program name or `"/regex/"`. Lets a hand-started copy be recognised (macOS/Linux) |
| `prompt` | `❯›>` | Glyph(s) its input line starts with |
| `box` | `rule round square half` | How the input line is drawn: `rule` (─── above and below), `round` (╭╮╰╯), `square` (┌┐└┘), `half` (▀▄), `line` (a bare prompt row), or `any` |
| `screen` | none | `"/regex/"` for text only it shows: lets the screen alone identify it (Windows, or started under another name) |
| `working` | an "esc to interrupt/cancel" line | `"/regex/"` for its busy line |
| `mode` | none | `"/regex/"`; the first group is shown as its mode |
| `footer` | none | `"/regex/"` for rows under the input that are never suggestions |
| `commands` | none | Slash commands: `"/name  description"` strings or `{ "name", "desc" }` |
| `choice` | `key` | Answering a numbered choice: `key` (the digit, as full-screen TUIs take it) or `enter` (digit and Enter, for line-based CLIs) |

Ids are lowercase (`a-z`, `0-9`, `-`, `_`); the built-in ones (`claude`,
`gemini`, `copilot`, `codex`) can't be redefined. Mistakes are logged by the
server as `[agents] ...` and that entry is skipped. Custom agents have no
conversation (bubble) view: the chat view shows their screen. The browser
receives the patterns but never the launch commands.
