# Contributing to Uptelier

Bug reports, fixes, new file viewers and support for more agents are welcome.

**Found a security problem?** Don't open an issue. Report it privately: [security policy](.github/SECURITY.md).

## Before you start

For a small fix, open a pull request. For anything larger, open an issue first and say what you want to do, so that you don't build something that won't be merged. Uptelier is kept narrow on purpose:

- **One person, their own computer.** No accounts, roles or hosted version.
- **It shows and relays; it doesn't automate.** No scheduling, re-prompting or approving on the user's behalf.
- **The real terminal is the source of truth.** Uptelier attaches to an agent's terminal and doesn't wrap the agent.
- **Files and git are read-only** in the browser.
- **Nothing leaves the network.** No telemetry, no CDN, no viewing service.

Good places to start: [what has not been tested yet](docs/limitations.md#not-tested-yet), an agent that isn't supported ([agents.md](docs/agents.md)), or a file format that doesn't open ([files.md](docs/files.md)).

## Set up

You need git, Node.js (24 is what it is developed on; 18 is the oldest supported) and, on macOS and Linux, tmux. On Linux, node-pty is compiled during the install, which takes `make`, `g++` and Python.

```bash
git clone https://github.com/gchen19/uptelier.git
cd uptelier
npm ci
npx playwright install chromium     # for the browser tests
UPTELIER_PORT=7790 npm start        # http://localhost:7790
```

`npm start` runs it from this folder. `npm run setup` installs it as a service instead; you don't need that to work on it. If you also use Uptelier on this computer, give this copy its own port, terminals and records, or both work on the same ones. In this folder's `.env`:

```bash
UPTELIER_PORT=7790
# Terminals of its own, on the native engine and on tmux
UPTELIER_UPTELD_NS=dev
TMUX_SESSIONS=dev-hub
# Records of the terminals
UPTELIER_AGENT_SESSIONS_DIR=/tmp/uptelier-dev
```

There is no build step. The page is plain JavaScript in `public/`, the server is `server.js` and `lib/`, and the native terminal engine is `lib/upteld/`. An open page reloads when you save. More in [development.md](docs/development.md).

## Tests

The suites start servers, terminals and temp folders of their own, and leave a running Uptelier and your tmux alone.

| You changed | Run |
|---|---|
| Anything | `node --test` |
| The page, the key bar or an endpoint | `bash scripts/ci-e2e.sh` |
| Starting terminals, the list, moving between devices | `npm run e2e:terminals` |
| The messages view | `npm run e2e:chat` |
| Notifications | `npm run e2e:notify` |
| A file viewer | `npm run e2e:viewers` |
| Speaking | `node e2e/speech-e2e.js` |
| Colors or layout | `npm run visual:docker` (needs Docker) |

- `npm run e2e` alone tests a server that is already running, the one you use included. Use `scripts/ci-e2e.sh`, which starts its own.
- The visual test compares pixels with pictures made in a Docker image, the one CI uses. If the look changed on purpose, `npm run visual:docker -- --update` makes new ones: look at them, and commit them with the change. Without Docker, say so in the pull request.
- A fix comes with a test that fails without it, where that is possible.
- Say what you tried by hand, with the device and versions. "Not tried on an iPhone" is useful too.

## Rules for the code

- **Treat what is shown as hostile.** Files, repositories, transcripts and terminal output can come from anybody. Escape or sanitize them, keep the Content-Security-Policy, start programs with `execFile` and a list of arguments, and start git through `lib/git-safe.js`. The reasons are in [security.md](security.md).
- **Every new route and WebSocket** goes through the network guard, and through the administrator check if it names a window.
- **Runtime dependencies** need a good reason. Say it in the pull request.
- **Code copied into `public/vendor/`** comes with its license, version and source, and a note of any change made to it. It must be compatible with MIT distribution.
- **Test files must be made up, or free to share.** No real names, hosts, tokens or paths in recordings of terminals, and no reports or designs from work.
- **Three systems.** Uptelier runs on macOS, Linux and Windows. If you could only try one, say which.
- **Docs change with the code**, including [limitations.md](docs/limitations.md) if you leave something out or untested.

## Pull requests

- One subject per pull request, from a branch of your fork, against `main`.
- The title says what changes for the user, in plain words: "Tables keep their words whole, and wide ones scroll sideways".
- For a change you can see, add a screenshot, at phone width too.
- A maintainer has to start the checks for a first contribution.

**Using an AI agent is fine**; most of Uptelier was written with one. You answer for what you send: read it, run it, and be able to explain it.

## License

Uptelier is under the [MIT license](LICENSE). By contributing you agree that your work is distributed under it, and confirm that you have the right to give it. There is no separate agreement to sign.
