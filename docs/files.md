# Files and viewers

Everything about looking at what an agent made. The design and its security model are in [file-browser.md](../file-browser.md).

## File browser (📁)

Tap **📁** in the session header to retrieve files the agent generated. The browser is **rooted at that window's working directory** (the folder its terminal is in) — so it shows *what this agent just made*, not your whole filesystem. Tap a folder to descend; the breadcrumb jumps to any ancestor (on a phone, **…** stands for the folders in the middle of a long path), and the **back arrow (←) walks up one folder at a time** — only once you're at the root does another tap return you to the terminal (you can't navigate above the root). Tap a file to look at it. The **clock button** lists the files under this folder that changed last, newest first, whatever folder they are in: after "make the bracket 5 mm longer" the file that was just written is on top. (Hidden folders and dependencies such as `node_modules` are left out; on a very large tree it stops after a moment and says so.)

**⋯** on a row, holding the row or right-clicking it shows the full path, with **Send to terminal** and **Copy path**. In an open file, **⎘** does the same.

### What opens

| For | Files | What you can do |
|---|---|---|
| Parts and assemblies | `.stl` `.obj` `.ply` `.3mf` `.glb` `.gltf`, `.step` `.stp` `.iges` `.igs` `.brep` `.brp` `.FCStd` | Turn, standard views, section cut, measure, sizes (with the volume of a closed solid), edges, x-ray, wireframe; hide, show or isolate the parts of an assembly |
| Drawings | `.dxf` | Layers, layouts, measure |
| CNC and 3D print | `.gcode` `.gco` `.nc` `.ngc` `.tap` `.cnc` | The toolpath, with a slider through the layers or the program, or played; rapid and travel moves on or off |
| Schematics and boards | `.kicad_sch` `.kicad_pcb` `.kicad_pro` `.kicad_wks` (KiCad 6 and later) | Sheets, layers, nets, footprints, properties |
| PCB fabrication | Gerber (`.gbr`, `.gtl` … `.gko`, `.gm1`–`.gm3`, `.g1`–`.g8`, `.art`, `.pho`, …), drill files (`.drl` `.xln` `.exc` `.drd`), a `.zip` of them | One layer, or the whole board from the files next to it; finished look, both sides, measure. Any other `.zip` shows its listing |
| Chip layout | `.gds` `.gdsii` `.oas` `.oasis` `.lef` `.def`, also packed (`.gds.gz`) | Layers, cells, labels, measure; uses a `.lyp` next to it for the colours |
| Rule check (DRC) | `.lyrdb` | KLayout's report on the layout next to it, or in the same LibreLane run: errors by rule, each one marked and measured. Opening the layout offers them too |
| Waveforms | `.vcd` `.fst` | Pick and order signals, cursors, analog curves; numbers as hex, decimal, signed, binary or ASCII |
| Netlists | Yosys JSON (`.yosys`, or a `.json` that is one) | The schematic; find a cell, net or port, follow a net from a port or a cell |
| FPGA floorplans | A netlist `nextpnr --write` made after place and route (`.json`); `.floorplan` from Vivado or Quartus, see below | Where every cell is, by kind or by block; the slowest paths drawn on the chip; find a cell and what it is connected to |
| Curves | Touchstone `.s1p`–`.s4p`, SPICE `.raw` | Pick the curves, cursors, dB, phase, Smith chart, group delay, logarithmic axes; for SPICE also the analysis and the run |
| Tool reports | `.rpt` `.twr` `.par` `.summary` | Timing and use at the top, the worst paths, the full text. Vivado, Vitis HLS, Quartus, nextpnr, Yosys, OpenSTA, LibreLane, Magic and others |
| Tool logs | `.log` `.vds` `.vdi` | How the run went, the first error, messages by kind, the full text. Vivado, Vitis HLS, Yosys, nextpnr, OpenROAD, LibreLane, Quartus, Verilator, Icarus Verilog, GHDL, ModelSim, Questa, Xilinx ISE, cocotb, UVM, Magic, KLayout, Netgen and ngspice; any other `.log` opens as text |
| A LibreLane run | its folder, or `flow.log` | One page for the whole run: numbers, checks, corners, the chip, every step. Each check opens the file behind it. The folder shows it as **Run summary**; it follows a run that is still going |
| Documents | `.pdf` `.docx` `.pptx` `.md` `.ipynb` | Search and contents; a PDF's password; comments and tracked changes in Word; speaker notes, thumbnails and full screen for slides; links in Markdown open the file they point to |
| Tables | `.csv` `.tsv` `.xlsx` | Sort, search, filter a column (`>5`, `=exact`, `!not`, `empty`), its lowest, mean and highest value, a quick chart |
| Pictures and media | `.png` `.jpg` `.webp` `.gif` …, `.svg`, `.mp4` `.webm` `.mov` `.mp3` `.wav` … | Zoom; media streams |
| Pages and code | `.html`, and any text or source file | A page shows its code, and **Preview** runs it in a sandbox at phone or desktop width; a link to it in a message goes straight there. **⎘** in the preview offers to open it in a new tab or to show its source. Code has colours; a link such as `a.ts:12` opens at its line. Anything else shows as text or hex |

For an FPGA floorplan:

- **nextpnr**: add `--write routed.json --report timing.json`. The report in the same folder gives the slowest paths; one of another run is noticed and not used.
- **Vivado**: with a placed or routed design open, `source <uptelier>/scripts/vivado-floorplan.tcl`, then `uptelier_floorplan`. It only reads the design and writes `<top>.floorplan` with the places and the 50 slowest paths. In a build script it goes after `route_design`. What is connected to a cell is not in that file.
- **Quartus**: in the project's folder, after a compile, `quartus_sta -t <uptelier>/scripts/quartus-floorplan.tcl <project>`. It writes `<revision>.floorplan` with the places and the 50 slowest paths, each step with its delay, under the slowest of the conditions Quartus checks. It is made and checked with MAX 10, whose chips show their full outline and their columns of memory and DSP. Other families are read the same way, untested, with an outline around the part in use.

All of it is read and drawn **on the device**, by code that ships with Uptelier. **Source** shows the text or a hex dump, **Download** hands the file to an app on the phone.

**Wrap.** Wherever plain text is shown, **Wrap** switches between breaking long lines at the edge of the screen and scrolling sideways: text and source files (also those opened with Source or as a fallback), the full text of a log or report, and diffs. It is one setting for all of them, kept on this device. Until you choose, everything is wrapped except the text of tool reports (`.rpt` and the like), which is mostly tables. The line at the top stays there when you switch or turn the phone, and copied text has no added line breaks. There is no Wrap in Hex and in rendered views such as Markdown, notebooks and tables.

**Tables in a text.** In Markdown files, notebooks and agents' messages a table keeps its words whole and gives columns of sentences some width. What doesn't fit scrolls sideways: in tables of four or more columns a short first column stays in view. In browsers that can (from iOS 26 and Chrome 115) the edge fades while there is more.

**Live update.** An open file is checked every two seconds. When the agent has finished writing it, the view changes in place and keeps its camera, page, layers or scroll position. A file caught half-written says so and comes back, at the same place, with the next version. A previewed web page reloads from its top, and only when the page's own file changes, not its CSS or scripts.

**When a file can't be shown**, the view says why: it is not there, it is outside the folders this terminal shows, its name is on the list of keys and logins, the server does not answer. Under that are the ways on, such as *Try again* and *Show folder*. When the reason goes away, for example because the agent writes the file after all or the phone has a connection again, the file appears by itself. A large file on a slow connection shows how much of it has arrived.

**Ask.** The Ask button takes a picture of the view. Mark something on it if you like, with a pen or an arrow in four colours (two fingers zoom in), write what should change, choose the agent if there are several, and send. **Remove** leaves the picture out; text files and web pages have none. The agent gets your words, the path of the file, the picture and what was on screen ("sheet Power", "layers metal1, via1", "lines 40–72 of 310"). It goes to an agent only: right before typing, the server checks that this agent is in front in that window and not waiting for an answer, and refuses otherwise. It is never typed into a shell: with no agent running you can only copy the message. What you wrote and drew and didn't send is kept for the last five files while the app stays open; after a reload only the words are left.

It need not be a change: "why does it drop at 3 A?" on a slide gets you an answer in the messages.

**Limits.** Sizes: meshes 50 MiB, KiCad 20 MiB, pictures 25 MiB, text 1 MiB, everything else 100 MiB (see [Configuration](configuration.md)), a few kinds [less](limitations.md#size-limits); above that there is Download. Video and sound have no limit. A `.gltf` that keeps its data in separate files, or uses Draco, meshopt or KTX2 compression, is refused with the reason: export a plain `.glb`. The colours of an `.obj` (`.mtl`) are not loaded. Files of KiCad 5 and older open as text. Sub-sheets of a schematic are found in its folder and the folders below it, up to about 24. A FreeCAD file shows the shapes saved in it; nothing is recomputed.

**Looked at and left out**, and what to ask the agent for instead:

| Not shown | Why | Instead |
|---|---|---|
| DWG | No open reader that is good enough to rely on | Export DXF |
| SolidWorks, Inventor, Fusion files | Closed formats | Export STEP |
| Parasolid, JT | Need a licensed kernel or toolkit | Export STEP |
| Altium, Eagle projects | Proprietary, or tied to one program's versions | Export Gerber, or import into KiCad |
| IFC (buildings) | A reader of its own, several MB, for one format | Export GLB |
| VTK and FEA results | Too many variants, and the picture depends on the question | Have the agent render a PNG, or export GLB |
| HDF5, MAT | Containers; what to plot is not in the file | Have the agent export CSV or a PNG |
| Old `.doc` `.xls` `.ppt` | Binary formats without a good reader in a browser | Save as `.docx` `.xlsx` `.pptx`, or PDF |

**Worktree roots.** If the agent's directory is a git repo with worktrees (e.g. the throwaway worktree an agent builds in), a **root switcher** appears in the header. The terminal's directory is the default; each worktree is listed by branch and tagged with which window owns it — *this agent*, or the name of another window; one that nobody works in has no tag. Ownership is figured out server-side by matching each window's process-tree working directories (via `/proc`, on Linux; elsewhere at best the terminal's own folder) against the worktree paths; the optional Tier 3 hook, for Claude Code in tmux (`scripts/hooks/worktree-notify.js`, wired to `PostToolUse` on `EnterWorktree`/`ExitWorktree` in `~/.claude/settings.json`) makes it exact and instant. Picking a worktree only ever selects from a server-computed allowlist — the client can never point the browser at an arbitrary path. Disable the whole feature with `FILEBROWSER_WORKTREES=0`.

**Git review.** If the selected root is a git repository, a **branch button** appears in the header with the number of changed files. Tap it for the changed-file list — status letter, path, `+`/`−` counts, renames showing their origin — and tap a file for its **colored diff** (**File** there opens the whole file): added/removed lines tinted in the active theme, line numbers, sticky hunk headers, long lines wrapped until you switch **Wrap** off. Deleted, untracked and renamed files all diff correctly; a binary file says so; a diff over `FILEBROWSER_DIFF_MAX` comes back clipped on a line boundary rather than failing. In the messages, a tap on the file of an agent's edit goes straight to its diff, or to the file if nothing is uncommitted. Combined with the worktree switcher, this is the "review what the agent did on its branch, from the couch" path. There is no staging, committing, discarding or checkout — no endpoint exists that could mutate a repo, and every `git` call carries `--no-optional-locks` so even the index stat-cache isn't rewritten. Disable it with `FILEBROWSER_GIT=0`.

It is strictly **read-only**. Because uptelier has no auth (it relies on Tailscale), the browser is hardened against path traversal: every request is resolved with `realpath` and confined to the selected root's subtree (`..` and escaping symlinks are rejected; the one exception is a single file outside that you said "Open" to), and a deny-list hard-blocks secrets (`.env`, `.ssh`, `*.pem`/`*.key`, `~/.uptelier`, …) regardless of how they're reached. See [file-browser.md](../file-browser.md) for the full design and security model. Tunable via the `FILEBROWSER_*` env vars in the [Configuration](configuration.md) table.

### Before you order a board

Open the fabrication zip the way the factory will see it, both sides. Then read what changed since the last commit, line by line.

[![A Gerber zip shown as a finished board, top and bottom, followed by the colored diff of a firmware file](demos/before-you-order.gif)](demos/before-you-order.mp4)

## Files an agent mentions

"Wrote `cad/bracket v2.step`, the drawings are in `exports/`": both are links. Tap one and it opens in its viewer, a folder in the file browser; Back returns to the same place in the chat. Hold it for more: its changes, its folder, putting it in your next message.

- **What is a link.** Whatever exists: files and folders, names with spaces and in any script, `file://` addresses, Markdown links, line numbers (`src/a.ts:12-30`). The server is asked first; what isn't there stays plain text and is looked for again after a while.
- **Relative names.** An agent rarely works where its terminal is. A name is tried in the folder the agent was in when it wrote the message, the terminal's folder now, the project and its worktrees, the folders its commands touched in that turn, and last by its ending in the whole project (`plate.step` finds `hw/cad/plate.step`). If several places fit equally, you choose from their full paths; also when the agent has just worked on another file of that name, or a build folder has a copy. The viewer's title names the folder.
- **Outside the project** (`/tmp/out/b.stl`): you see the full path and are asked first. *Open* allows that one file, not its folder, in this window, until it has not been used for 30 minutes. Logins and keys never open.
- **In the terminal view** too: a click on a computer, Ctrl+click (Cmd on a Mac) while a program there uses the mouse; on a touch screen links are underlined and a tap opens them. Links that programs print as such (OSC 8) work as well.
- **Cards.** Under an agent's message that names something to look at (models, boards, drawings, waveforms, slides, documents, images; not source code) there is a row of them, with thumbnails for images.

On Windows the terminal's folder is known when the shell reports it in its prompt; Uptelier adds that to PowerShell, cmd and Git Bash without touching your profile. In a WSL window there it stays the folder the window was opened in.

## Web links

Web addresses in the messages and in the terminal are links too, and open in a new tab.

- **Broken over several rows.** A long address, such as the page of a sign-in, is often cut into rows by the program or by a narrow screen. Every row of it opens the whole address. If one of the rows is a web address by itself (`…?next=` / `https://example.com/x`), that row and those under it open that one.
- **Not joined when in doubt.** An address whose site name itself is cut (`https://login.exam` / `ple.com/x`) is no link on any of its rows: a wrong guess would lead to another site. The [other cases](limitations.md#terminals) are rare.
- **On the computer itself** (`localhost`, `127.0.0.1`): a phone can't open these, so a tap says so instead. Hold one in the messages to copy it.
- **Sign-in pages** get [a card of their own](phone.md#signing-in-to-other-services).
