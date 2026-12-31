# Handing files over

`bin/handoff` passes files from an agent session on one machine to a session on another, through a git remote both can reach. No download and upload by hand. (To open the same *terminal* on another device, see [Moving between devices](terminals.md#moving-between-devices).)

## Use

Tell the agent that has the file:

> Hand off `bundle.zip` to my session "eval-box". It should run the evaluation and stop before anything that costs more than a dollar.

The agent runs `send`, which prints a code:

```bash
node bin/handoff send bundle.zip
```

The other session is told the code, by a message or by you pasting it, and runs:

```bash
node bin/handoff receive bundle-7f3a
```

The files are in `handoff/bundle-7f3a/`, which git ignores. They are checked against the sums the sender wrote down, and a zip or tar is unpacked next to itself. Nothing in them is run.

| | |
|---|---|
| `send <file>...` | `--name` starts the code with another word, `--note` adds text for the receiver, `--keep` is for several receivers. Zip a folder first |
| `receive <code>` | `--to` another folder, `--no-unpack`, `--keep` |
| `ls` / `drop <code>` | What is waiting / delete one unread |
| `id` | The session ID of the agent that runs it |

All but `id` take `--remote <name>` for a remote other than `origin`. `--json` makes `send`, `receive`, `ls` and `id` print JSON.

It needs git and Node, not `npm install`. To use it in other repositories, run `npm link` here and type `handoff` there: it works with the remote of the repository you are in.

## How it works

The files are one commit on a branch of its own, `claude/handoff-<code>`, without history. The receiver deletes the branch. Your working tree, index, branches and commits are not touched on either side, and the branch starts no CI here, which runs for `main` and pull requests.

- **Whoever can read the repository can read the files** while they wait, and GitHub can keep a deleted commit for a while for those who know its hash. Don't send keys or passwords, and don't send private files through a public repository.
- GitHub takes no file over 100 MB. `send` says so before it pushes.
- The name starts with `claude/` because Claude's cloud machines may refuse to push to other branches. They do refuse to delete one: a receiver there gets the files, and prints the command that deletes the branch from another machine.

## Which session?

In Uptelier, tap a terminal's title (or ⋯ on its row) for **Name and details**. An agent's **Session ID** is there with a Copy button.

Claude Code has two:

- **Session ID**, like `11111111-2222-…`: names the conversation on its own computer, for `claude --resume`. Sessions on other machines can't use it.
- **For messages from other Claude sessions**, like `session_01…`: the one to give to a Claude on another machine. A cloud session always has it. One on your computer has it while Remote Control is on: type `/remote-control` in it.

`node bin/handoff id` prints the same from inside a session.

## Other agents

`send` and `receive` are plain commands, so any agent with a shell can use them, also with Claude on the other side. [AGENTS.md](../AGENTS.md) tells them how. What differs is how the other session hears of it:

| | Session ID in Uptelier | `handoff id` | Told by a message |
|---|---|---|---|
| Claude Code | yes | yes | yes, with the ID for messages |
| Codex | yes, once found | yes, in recent versions | no: paste the code |
| OpenCode 2 | yes | yes, in recent versions | no: paste the code |
| Copilot, Antigravity, Gemini | yes, if Uptelier knows the conversation | in an Uptelier terminal | no: paste the code |
