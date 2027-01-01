# Development

```bash
npm test               # unit and integration tests (node --test)
npm run doctor         # is everything here that the server needs? (macOS, Linux)
npm run screenshot     # capture iPhone-emulated PNGs of every keybar state → screenshots/
npm run e2e            # smoke + key-endpoint assertions (Playwright)
npm run e2e:chat       # the chat view, with stand-in agents
npm run e2e:terminals  # new terminals, administrator unlock, moving between devices
node e2e/speech-e2e.js # speaking a message, with a stand-in microphone and model
npm run e2e:midturn    # what is sent while the real claude (and opencode, if installed) works; stand-ins for the model
npm run e2e:viewers    # every file viewer: open, change the file, Ask the agent
npm run monkey -- --seed=7 --profile=desk   # random taps, typing and outages, everything checked after each step (options: e2e/monkey.js; not on Windows)
npm run visual         # compare pictures of the app in six themes with the kept ones
npm run visual:docker  # the same in Docker, exactly as CI does (-- --update makes the pictures anew)
npm run stress         # how many terminals this computer can take
npm run soak:upteld    # upteld under load for 20 minutes (--minutes=)
```

The browser suites need Playwright's Chromium: `npx playwright install chromium`.

`screenshot` and `e2e` use a server that is already running (`URL`, default `http://localhost:7682`), and `e2e` opens and closes windows in its `claude-hub`. `bash scripts/ci-e2e.sh` runs `e2e` against servers of its own instead, once for each terminal backend, as CI does. The other suites start their own server and leave yours alone. The kept pictures (`tests/visual/baseline/`) were drawn in Playwright's Docker image; your own fonts can differ from them, so make new ones with `npm run visual:docker -- --update`.

What the tests don't cover, and what nobody has tried yet, is in [limitations.md](limitations.md). A change that adds to it or takes from it updates that page.

The e2e suite covers the UI (list view, swipe-to-delete, session view), the create-session modal (+ button → modal → POST → tmux window exists), the kill flow (swipe → Close → confirm modal → Cancel preserves / Confirm deletes, plus a synthetic-`TouchEvent` regression that catches iOS WebKit's tap-on-revealed-button silently dropping the click), PWA install criteria (manifest reachable + correct `application/manifest+json` MIME + required fields, service worker becomes active with scope `/`, offline page reachable), every `key-*` endpoint, the chord-endpoint allowlist (including malicious-input rejection), the macro endpoint (length + control-char rejection), the image upload endpoint (happy path, adversarial filename sanitization, MIME rejection, 10 MB cap, HEIC byte-for-byte round-trip), the file browser endpoints (listing with secret/symlink exclusion, path-traversal and symlink-escape rejection, deny-list enforcement, image/SVG content-type safety, per-format model byte round-trip + download-fallback, the lazily imported three.js model-viewer module loading in-browser and parsing a generated unit-cube fixture in each supported format to a correct bounding box — plus refusing an external-reference `.gltf`, a Draco `.glb` and a `.step` with an explicit message — inline size cap, session/index validation), the git review (endpoints and overlays), Back in every overlay, accessibility (focus, touch targets, reduced motion), viewers in landscape, copying and scrolling in the terminal, the icon color, and round-trips for `Ctrl+C` / `Ctrl+R` / `Ctrl+W` / `/plan-test-xyz` against a throwaway tmux window that's killed on exit.

Every throwaway tmux window the suite creates runs `scripts/lib/fixture-shell.sh` rather than your login shell: `env -i` + `bash --noprofile --norc`, a two-character `PS1`, and completion disabled via `scripts/lib/fixture.inputrc`. The pane's contents *are* the assertion surface here, so it has to be the same pane on every machine — inheriting the developer's bash left the suite with a 7-failure floor on macOS (a hostname prompt that wrapped upload paths at 80 columns, and readline 5.2 turning an S-Tab into a blocking "Display all 2528 possibilities?"), which made it useless as a local pre-push gate (#125).

When the server is running, a save of `public/index.html`, or of a script or style sheet it names with `?v=auto`, is announced to connected browsers as an SSE event — they reload by themselves, unless you are writing something there. No bundler. The server puts a hash of each file in the place of `auto` (`lib/page.js`), so there is no number to raise when you change one.

In the ttyd fallback backend, `touch-scroll.js` is injected into ttyd's HTML at runtime by the proxy (no build step). Edits apply on server restart. (The native backend renders its own xterm.js client and doesn't use this injection.)

The full design history — the four phases the keybar shipped in (essentials → modifiers → editing → polish) and what shipped in the Phase 4 backlog (iframe bootstrap, snippet macros, custom user macros, settings drawer, per-session prefs, manual pin-high, hold-to-repeat tuning) — lives in [phases.md](../phases.md).

## CI

`.github/workflows/ci.yml` runs for every pull request and every push to `main`, on GitHub's machines: the unit and integration tests on Linux, macOS and Windows, the browser suites on Linux, and the pictures. When all of it has passed on `main`, the branch `edge` moves there, and [copies that follow it](updating.md) update themselves. Where a picture differs, the new one is kept with the run for a week, as `visual-diff`.

`.github/workflows/speech.yml` tries [speaking](speech.md) with the real engine and a real model on all three systems. It runs only for pull requests that change that code, or by hand.

**Looking for vulnerabilities**, all free for a public repository:

| What | Where | When |
|---|---|---|
| Faults in our own code | CodeQL, a repository setting | pull requests, `main`, weekly |
| Keys and passwords in commits | secret scanning and push protection, settings | every push |
| Known vulnerabilities in npm packages | Dependabot, a setting: it opens a pull request with the fix | when one becomes known |
| A pull request that adds such a package | `.github/workflows/security.yml` | pull requests |
| Libraries copied into `public/vendor` | `node scripts/check-vendored.js`, in the same file | pull requests, weekly |

Newer versions come as a pull request each week (`.github/dependabot.yml`), a week after their release at the earliest. A library in `public/vendor` needs a `VERSION.txt` that starts with its npm name and version. What is found is listed under Security in the repository, for its maintainers only.

**Never register a runner of your own on a public repository.** A pull request would run its author's programs on your computer.

The test that installs administrator terminals for real (`test-win-admin`) is started by hand. On your own computer it uses a folder of its own beside a real install. From an elevated PowerShell in a checkout, after `npm ci`:

```powershell
$env:UPTELD_TEST_ADMIN = '1'; node --test lib/upteld/admin-install.test.js
```

It says at the start what stays behind if it is cut off: end the `node.exe` that runs from that folder, then remove the task and the folder. Don't use `uptel admin uninstall` for it.

Whether the terminal service really starts without administrator rights can only be seen where UAC is on, from an elevated PowerShell (or over SSH) while you are signed in at the computer. It uses a namespace and a folder of its own:

```powershell
$env:UPTELD_TEST_ELEVATED = '1'; node --test --test-name-pattern "elevated" lib/upteld/autostart.test.js
```

## Releasing

A release is a tag. Installed copies are git checkouts, so there are no packages to build.

1. In a pull request: `npm version 1.2.3 --no-git-tag-version`. Merge it.
2. Wait until its run on `main` has passed. That moves the branch `edge` to it.
3. Tag that commit and push the tag:

```bash
git fetch origin
git tag v1.2.3 origin/edge
git push origin v1.2.3
```

`.github/workflows/release.yml` checks that the tag is the version in `package.json` and that the commit is on `edge`, publishes a GitHub release with notes made from the merged pull requests, and moves `stable`, which [installed copies](updating.md) follow. A tag like `v1.2.3-rc.1` becomes a pre-release and leaves `stable` alone.

`edge` and `stable` only move forward. To take a release back, revert the change on `main` and release that.

## Recording the demos

```bash
FFMPEG=/path/to/ffmpeg node scripts/demos/record.js              # all of them, into docs/demos/
FFMPEG=/path/to/ffmpeg node scripts/demos/record.js part-review  # one
```

Each run starts a server of its own, with its own home folder, project and session daemon in a temp folder, and drives the page in an emulated phone. Your terminals and settings are not touched. The agent is `scripts/demos/agent.js`, which follows a script and needs no account; everything else on screen is the app. The computer's name is replaced by "workshop". To change what a demo shows, edit `scripts/demos/stories.js`. It needs Playwright's Chromium and an ffmpeg with libx264, and doubles as a check: a step that no longer works stops the recording.

### Tools behind the demos

**To record**, you need Node.js, the Playwright Chromium (`npx playwright install chromium`) and an ffmpeg with libx264. None of the design tools: what the agent "makes" is kept in `scripts/demos/files/`. The recordings here were made on Linux with Node 24.22, Playwright 1.62 and ffmpeg 6.1. The fonts are those of the machine that records.

**To make the design files again**, from `scripts/demos/sources/`:

| Demo | Files | Tools |
|---|---|---|
| CAD part | `jaw.step`, `jaw-longer.step` | FreeCAD 1.1.0, running `jaw.py` |
| Schematic and board | `sensor.kicad_sch`, `sensor.kicad_pcb`, `sensor-moved.kicad_pcb` | Python 3 and KiCad 10.0.9 (its libraries and `kicad-cli`) |
| FPGA | `fir*.json.gz`, `fir*-timing.json`, `fir*.rpt` | Yosys 0.33 and nextpnr-ice40 0.6 |
| Silicon | `pwm_chip.gds.gz`, `pwm_chip-small.gds.gz` | LibreLane 3.0.4 (its Docker image, which brings OpenROAD, Magic, KLayout and Netgen) and the open sky130A PDK, version `8afc8346a57fe1ab7934ba5a6056ea8b43078e71` |
| Slides | `review.pptx`, `review-loss.pptx` | Python 3 and python-pptx 1.0.2 |
| Fabrication zip ([files.md](files.md#before-you-order-a-board)) | `e2e/fixtures/viewers/blinky-fab.zip` | `pcb-fixtures.py` next to it |

```bash
# CAD part, without a window. For jaw-longer.step, set REACH to 36 in a copy of jaw.py.
QT_QPA_PLATFORM=offscreen OUT=../files/jaw.step freecad jaw.py

# Schematic and board. Stops if KiCad's rule checks (ERC, DRC) find an error.
KICAD_SHARE=/usr/share/kicad python3 board.py ../files

# FPGA: the same for fir-piped.v. Run it in this folder: the path ends up in the names of signals.
yosys -p "read_verilog fir.v; synth_ice40 -top fir -json synth.json"
nextpnr-ice40 --hx8k --package ct256 --freq 100 --seed 3 --timing-allow-fail \
  --json synth.json --write routed.json --report timing.json --log fir.rpt

# Silicon: the same for pwm_chip-small.json. The kept file is runs/<tag>/final/klayout_gds, packed with gzip.
librelane --pdk sky130A pwm_chip.json

# Slides
python3 deck.py ../files
```

The parts, the board, the FPGA builds and the slides come out the same each time (a STEP file can list its colours in another order). `sky130.lyp` has the layer colours of the chip demo. Another version of Yosys, nextpnr or LibreLane places things differently: the numbers in the agent's messages (`stories.js`) and in the captions must then be changed to match.
